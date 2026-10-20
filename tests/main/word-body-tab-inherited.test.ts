import { describe, expect, it } from 'vitest'
import { readZipParts, writeZipParts } from '../../src/main/ooxml-zip'
import { importWordFidelity, exportWordFidelity } from '../../src/main/word-fidelity'
import { canonicalModelHTML, canonicalModelJSON } from '../../src/main/canonical-model'
import { parseTabStops } from '../../src/main/ooxml/body-tabs-source'
import { parseXml } from '../../src/main/ooxml/xml'
import { exportCanonicalDocx } from '../../src/main/ooxml/canonical-export'

const NS = 'http://schemas.openxmlformats.org/wordprocessingml/2006/main'
const STRICT_NS = 'http://purl.oclc.org/ooxml/wordprocessingml/main'
const REL_NS = 'http://schemas.openxmlformats.org/officeDocument/2006/relationships'
const PKG_REL_NS = 'http://schemas.openxmlformats.org/package/2006/relationships'
const CONTENT_TYPES = '<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">' +
  '<Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>' +
  '<Default Extension="xml" ContentType="application/xml"/>' +
  '<Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/>' +
  '<Override PartName="/word/styles.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.styles+xml"/></Types>'
const STYLES_RELS = `<Relationships xmlns="${PKG_REL_NS}">` +
  `<Relationship Id="rIdStyles" Type="${REL_NS}/styles" Target="styles.xml"/></Relationships>`
const UNRELATED_RELS = `<Relationships xmlns="${PKG_REL_NS}">` +
  `<Relationship Id="rIdStylesWithEffects" Type="${REL_NS}/stylesWithEffects" Target="styles.xml"/></Relationships>`
const styles = (inner: string, namespace = NS) => `<w:styles xmlns:w="${namespace}">${inner}</w:styles>`
/**
 * A package whose styles part is reached through a real internal document
 * relationship plus the matching content type (`rels: 'linked'`, the default).
 * `rels: 'none'` drops the relationships part and `rels: 'unrelated'` keeps a
 * relationships part without any styles relationship: both leave the
 * conventional `word/styles.xml` orphaned, which is never effective source.
 */
const document = (bodyXml: string, stylesXml?: string, namespace = NS, prefix = 'w',
  options: { rels?: 'linked' | 'none' | 'unrelated'; section?: string } = {}) => {
  const rels = options.rels ?? 'linked'
  return writeZipParts([
    { name: 'word/document.xml', data: Buffer.from(
      `<${prefix}:document xmlns:${prefix}="${namespace}"><${prefix}:body>${bodyXml}` +
      `<${prefix}:sectPr><${prefix}:pgSz ${prefix}:w="12240"/>${options.section ?? ''}</${prefix}:sectPr>` +
      `</${prefix}:body></${prefix}:document>`) },
    ...(stylesXml ? [{ name: 'word/styles.xml', data: Buffer.from(stylesXml) }] : []),
    ...(stylesXml && rels !== 'linked' ? [{ name: '[Content_Types].xml', data: Buffer.from(CONTENT_TYPES) }] : []),
    ...(stylesXml && rels === 'linked' ? [
      { name: '[Content_Types].xml', data: Buffer.from(CONTENT_TYPES) },
      { name: 'word/_rels/document.xml.rels', data: Buffer.from(STYLES_RELS) }
    ] : []),
    ...(stylesXml && rels === 'unrelated' ? [
      { name: 'word/_rels/document.xml.rels', data: Buffer.from(UNRELATED_RELS) }
    ] : [])
  ])
}
const body = (bytes: Buffer) => readZipParts(bytes).find(part => part.name === 'word/document.xml')!.data.toString()

interface Model { type: string; attrs?: Record<string, unknown>; text?: string; marks?: unknown[]; content?: Model[] }
const clone = (value: unknown): Model => structuredClone(value) as Model
const first = (model: Model): Model => model.content![0]
const inlineTypes = (model: Model, block = 0) => (model.content![block].content ?? []).map(child => child.type)
const contextOf = (model: Model, block = 0) =>
  (model.content![block].attrs?.wordStyleDisplay as { bodyTabs?: Record<string, unknown> } | undefined)?.bodyTabs
const defaultContextOf = (model: Model, block = 0) =>
  (model.content![block].attrs?.wordStyleDisplay as { bodyTabDefaults?: Record<string, unknown> } | undefined)?.bodyTabDefaults

const runs = '<w:r><w:t>A</w:t></w:r><w:r><w:tab/></w:r><w:r><w:t>B</w:t></w:r>'
const paragraph = (body: string, pPr = '') => `<w:p>${pPr}${body}</w:p>`
const bodyStyle = (tabs: string, extra = '') =>
  styles(`<w:style w:type="paragraph" w:styleId="Body"><w:pPr>${tabs}${extra}</w:pPr></w:style>`)
const TABS = '<w:tabs><w:tab w:val="left" w:pos="1440"/></w:tabs>'
const styledParagraph = (body: string, styleId = 'Body') => paragraph(body, `<w:pPr><w:pStyle w:val="${styleId}"/></w:pPr>`)
const defaultStyle = (tabs: string) =>
  styles(`<w:style w:type="paragraph" w:default="1" w:styleId="Normal"><w:pPr>${tabs}</w:pPr></w:style>`)
/** Document defaults carrying `TABS` plus one extra (unsafe) property. */
const defaults = (extra = '') =>
  styles(`<w:docDefaults><w:pPrDefault><w:pPr>${TABS}${extra}</w:pPr></w:pPrDefault></w:docDefaults>`)
const stopSet = (from: number, count: number) => '<w:tabs>' + Array.from({ length: count },
  (_, index) => `<w:tab w:val="left" w:pos="${from + index * 240}"/>`).join('') + '</w:tabs>'

describe('body clear-stop definitions', () => {
  const inherited = bodyStyle('<w:tabs><w:tab w:val="left" w:pos="1440" w:leader="underscore"/>' +
    '<w:tab w:val="right" w:pos="4320" w:leader="dot"/></w:tabs>')
  const clear = '<w:pPr><w:pStyle w:val="Body"/><w:tabs><w:tab w:val="clear" w:pos="1440"/></w:tabs></w:pPr>'

  it('keeps direct clears separate on import, exact no-op, edit and re-import', () => {
    const bytes = document(paragraph(runs, clear), inherited)
    const model = importWordFidelity(bytes) as unknown as Model
    expect(inlineTypes(model)).toContain('wordTab')
    expect(first(model).attrs?.wordParagraphFormat).toEqual({ version: 1, tabs: [{ position: 1440, alignment: 'clear' }] })
    expect(contextOf(model)?.inheritedStops).toHaveLength(2)
    expect(exportWordFidelity(bytes, model as never, model as never)).toEqual(bytes)
    const changed = clone(model)
    first(changed).content![0].text = 'Changed'
    const output = exportWordFidelity(bytes, model as never, changed as never)
    expect(body(output)).toContain('<w:tab w:val="clear" w:pos="1440"/>')
    expect(body(output)).not.toContain('w:pos="4320"')
    expect(readZipParts(output).find(part => part.name === 'word/styles.xml')!.data)
      .toEqual(readZipParts(bytes).find(part => part.name === 'word/styles.xml')!.data)
    expect(first(importWordFidelity(output) as unknown as Model).attrs?.wordParagraphFormat)
      .toEqual(first(model).attrs?.wordParagraphFormat)
  })

  it.each([NS, STRICT_NS])('resolves layered clear and redefinition with namespace %s', namespace => {
    const sourceStyles = styles('<w:docDefaults><w:pPrDefault><w:pPr><w:tabs>' +
      '<w:tab w:val="left" w:pos="1440"/><w:tab w:val="right" w:pos="4320"/>' +
      '</w:tabs></w:pPr></w:pPrDefault></w:docDefaults>' +
      '<w:style w:type="paragraph" w:styleId="Base"><w:pPr><w:tabs><w:tab w:val="clear" w:pos="1440"/>' +
      '</w:tabs></w:pPr></w:style><w:style w:type="paragraph" w:styleId="Body"><w:basedOn w:val="Base"/>' +
      '<w:pPr><w:tabs><w:tab w:val="center" w:pos="1440" w:leader="middleDot"/></w:tabs></w:pPr></w:style>', namespace)
    const model = importWordFidelity(document(styledParagraph(runs), sourceStyles, namespace)) as unknown as Model
    expect(contextOf(model)?.inheritedStops).toEqual([
      { position: 1440, alignment: 'center', leader: 'middleDot' }, { position: 4320, alignment: 'right' }
    ])
    const removed = sourceStyles.replace('<w:tab w:val="center" w:pos="1440" w:leader="middleDot"/>', '')
    expect(contextOf(importWordFidelity(document(styledParagraph(runs), removed, namespace)) as unknown as Model)?.inheritedStops)
      .toEqual([{ position: 4320, alignment: 'right' }])
  })

  it('authors replacement of a clear while preserving the style-owned stop definitions', () => {
    const bytes = document(paragraph(runs, clear), inherited)
    const baseline = importWordFidelity(bytes) as unknown as Model
    const next = clone(baseline)
    first(next).attrs!.wordParagraphFormat = { version: 1, tabs: [{ position: 1440, alignment: 'left', leader: 'underscore' }] }
    const output = exportWordFidelity(bytes, baseline as never, next as never)
    expect(body(output)).not.toContain('w:val="clear"')
    expect(body(output)).not.toContain('w:pos="4320"')
    expect(first(importWordFidelity(output) as unknown as Model).attrs?.wordParagraphFormat)
      .toEqual(first(next).attrs?.wordParagraphFormat)
    expect(contextOf(importWordFidelity(output) as unknown as Model)).toEqual(contextOf(baseline))
  })

  it('falls back to the proven default interval after every inherited stop is cleared', () => {
    // The direct clear removes the only inherited stop. With a provable
    // package default interval (no settings relationship => spec 720 twips)
    // the paragraph is still modeled, advancing on the default grid rather
    // than staying source-preserved.
    const source = document(paragraph(runs, clear), bodyStyle(TABS))
    const model = importWordFidelity(source) as unknown as Model
    expect(first(model).type).toBe('paragraph')
    expect(inlineTypes(model)).toEqual(['text', 'wordTab', 'text'])
    expect(first(model).attrs?.wordParagraphFormat).toEqual({ version: 1, tabs: [{ position: 1440, alignment: 'clear' }] })
    expect(exportWordFidelity(source, model as never, model as never)).toEqual(source)
    // A fresh paragraph with the same clearing direct set still carries the
    // style chain and now also the default-interval context.
    const fresh = importWordFidelity(document(paragraph('<w:r><w:t>A</w:t></w:r>', clear), bodyStyle(TABS))) as unknown as Model
    expect(contextOf(fresh)?.inheritedStops).toEqual([{ position: 1440, alignment: 'left' }])
    expect(defaultContextOf(fresh)).toEqual({ version: 1, intervalTwips: 720, settingsChecksum: null,
      stylesChecksum: (fresh.attrs as { wordStyles: { checksum: string } }).wordStyles.checksum, paragraphStyleId: 'Body' })
  })

  it.each(['w:leader="dot"', 'w:leader="heavy"', 'x:leader="none" xmlns:x="urn:foreign"'])(
    'refuses unproven clear payload %s', extra => {
      const source = document(paragraph(runs, clear.replace('w:pos="1440"/>', `w:pos="1440" ${extra}/>`)), inherited)
      const model = importWordFidelity(source)
      expect(first(model as unknown as Model).type).toBe('wordPreservedBlock')
      expect(exportWordFidelity(source, model, model)).toEqual(source)
    })

  it('exports direct-only clear definitions without turning them into tab targets', async () => {
    const output = await exportCanonicalDocx({ type: 'doc', content: [{ type: 'paragraph',
      attrs: { wordParagraphFormat: { version: 1, tabs: [
        { position: 720, alignment: 'clear' }, { position: 1440, alignment: 'left' }
      ] } }, content: [{ type: 'text', text: 'A' }, { type: 'wordTab' }, { type: 'text', text: 'B' }] }] })
    expect(body(output)).toMatch(/w:val="clear"/)
    expect(inlineTypes(importWordFidelity(output) as unknown as Model)).toContain('wordTab')
  })
})

describe('style-inherited body tab paragraphs', () => {
  it('imports a styled tab paragraph with the inherited stops modeled and bound', () => {
    const bytes = document(styledParagraph(runs), bodyStyle(TABS))
    const model = importWordFidelity(bytes) as unknown as Model
    expect(first(model).type).toBe('paragraph')
    expect(inlineTypes(model)).toEqual(['text', 'wordTab', 'text'])
    expect(first(model).attrs?.wordParagraphFormat).toBeNull()
    const context = contextOf(model)!
    expect(context).toEqual({ version: 1,
      stylesChecksum: (model.attrs as { wordStyles: { checksum: string } }).wordStyles.checksum,
      paragraphStyleId: 'Body', inheritedStops: [{ position: 1440, alignment: 'left' }] })
    // The inherited stops are never flattened into direct paragraph formatting.
    expect(JSON.stringify(first(model).attrs?.wordParagraphFormat ?? null)).not.toContain('1440')
  })

  it('returns the exact original archive for an unchanged inherited tab paragraph', () => {
    const bytes = document(styledParagraph(runs), bodyStyle(TABS))
    const model = importWordFidelity(bytes)
    expect(exportWordFidelity(bytes, model, model)).toEqual(bytes)
  })

  it('edits text around an inherited tab without writing a direct stop', () => {
    const bytes = document(styledParagraph(runs), bodyStyle(TABS))
    const baseline = importWordFidelity(bytes) as unknown as Model
    const next = clone(baseline)
    first(next).content![0].text = 'Changed'
    const output = exportWordFidelity(bytes, baseline as never, next as never)
    const xml = body(output)
    expect(xml).toContain('<w:tab/>')
    expect(xml).not.toContain('<w:tabs>')
    expect(xml).not.toContain('w:pos="1440"')
    const reparsed = importWordFidelity(output) as unknown as Model
    expect(inlineTypes(reparsed)).toEqual(['text', 'wordTab', 'text'])
    expect(contextOf(reparsed)).toEqual(contextOf(baseline))
  })

  it('authors insertion into an eligible styled paragraph that has no tab yet', () => {
    const bytes = document(styledParagraph('<w:r><w:t>AB</w:t></w:r>'), bodyStyle(TABS))
    const baseline = importWordFidelity(bytes) as unknown as Model
    expect(inlineTypes(baseline)).toEqual(['text'])
    expect(contextOf(baseline)?.inheritedStops).toEqual([{ position: 1440, alignment: 'left' }])
    const next = clone(baseline)
    first(next).content = [{ type: 'text', text: 'A' }, { type: 'wordTab' }, { type: 'text', text: 'B' }]
    const output = exportWordFidelity(bytes, baseline as never, next as never)
    expect((body(output).match(/<w:tab\/>/g) || []).length).toBe(1)
    expect(inlineTypes(importWordFidelity(output) as unknown as Model)).toEqual(['text', 'wordTab', 'text'])
  })

  it('authors removal of an inherited tab', () => {
    const bytes = document(styledParagraph(runs), bodyStyle(TABS))
    const baseline = importWordFidelity(bytes) as unknown as Model
    const next = clone(baseline)
    first(next).content = first(next).content!.filter((_, index) => index !== 1)
    const output = exportWordFidelity(bytes, baseline as never, next as never)
    expect(body(output)).not.toContain('<w:tab/>')
    // The two text runs become adjacent text after the tab is removed.
    expect(inlineTypes(importWordFidelity(output) as unknown as Model)).toEqual(['text'])
  })

  it('models mixed inherited leaders as context metadata', () => {
    const tabs = '<w:tabs>' +
      '<w:tab w:val="left" w:pos="1440" w:leader="dot"/>' +
      '<w:tab w:val="center" w:pos="4320" w:leader="hyphen"/>' +
      '<w:tab w:val="right" w:pos="7200" w:leader="underscore"/>' +
      '<w:tab w:val="left" w:pos="8640" w:leader="middleDot"/></w:tabs>'
    const bytes = document(styledParagraph(runs), bodyStyle(tabs))
    const model = importWordFidelity(bytes) as unknown as Model
    expect(inlineTypes(model)).toEqual(['text', 'wordTab', 'text'])
    expect(contextOf(model)?.inheritedStops).toEqual([
      { position: 1440, alignment: 'left', leader: 'dot' },
      { position: 4320, alignment: 'center', leader: 'hyphen' },
      { position: 7200, alignment: 'right', leader: 'underscore' },
      { position: 8640, alignment: 'left', leader: 'middleDot' }])
    expect(exportWordFidelity(bytes, model as never, model as never)).toEqual(bytes)
  })

  it('lets direct stops override inherited stops by position while preserving both', () => {
    // The style inherits a left stop at 1440; the paragraph's direct set
    // overrides it with a right stop and adds a left stop at 2880.
    const bytes = document(paragraph(runs, '<w:pPr><w:pStyle w:val="Body"/>' +
      '<w:tabs><w:tab w:val="right" w:pos="1440"/><w:tab w:val="left" w:pos="2880"/></w:tabs></w:pPr>'),
    bodyStyle('<w:tabs><w:tab w:val="left" w:pos="1440"/></w:tabs>'))
    const model = importWordFidelity(bytes) as unknown as Model
    expect(first(model).attrs?.wordParagraphFormat).toEqual({ version: 1,
      tabs: [{ position: 1440, alignment: 'right' }, { position: 2880, alignment: 'left' }] })
    // The inherited set stays separate in the derived context (never direct).
    expect(contextOf(model)?.inheritedStops).toEqual([{ position: 1440, alignment: 'left' }])
    expect(exportWordFidelity(bytes, model as never, model as never)).toEqual(bytes)
  })

  it('inherits stops from the default paragraph style when no pStyle is present', () => {
    const bytes = document(paragraph(runs),
      styles('<w:style w:type="paragraph" w:default="1" w:styleId="Normal"><w:pPr>' +
        '<w:tabs><w:tab w:val="center" w:pos="4320"/></w:tabs></w:pPr></w:style>'))
    const model = importWordFidelity(bytes) as unknown as Model
    expect(inlineTypes(model)).toEqual(['text', 'wordTab', 'text'])
    expect(contextOf(model)).toEqual({ version: 1,
      stylesChecksum: (model.attrs as { wordStyles: { checksum: string } }).wordStyles.checksum,
      paragraphStyleId: null, inheritedStops: [{ position: 4320, alignment: 'center' }] })
    expect(exportWordFidelity(bytes, model as never, model as never)).toEqual(bytes)
  })

  it('does not let an unrelated unused style poison a proven chain', () => {
    const bytes = document(paragraph(runs, '<w:pPr><w:tabs><w:tab w:val="left" w:pos="1440"/></w:tabs></w:pPr>'),
      styles('<w:style w:type="paragraph" w:styleId="Other"><w:pPr><w:tabs><w:tab w:val="decimal" w:pos="720"/></w:tabs></w:pPr></w:style>'))
    const model = importWordFidelity(bytes) as unknown as Model
    expect(first(model).type).toBe('paragraph')
    expect(contextOf(model)?.inheritedStops).toEqual([])
    expect(exportWordFidelity(bytes, model as never, model as never)).toEqual(bytes)
  })

  it('resolves inherited stops in the Strict namespace', () => {
    const bytes = document(styledParagraph(runs), bodyStyle(TABS, STRICT_NS), STRICT_NS)
    const model = importWordFidelity(bytes) as unknown as Model
    expect(inlineTypes(model)).toEqual(['text', 'wordTab', 'text'])
    expect(contextOf(model)?.inheritedStops).toEqual([{ position: 1440, alignment: 'left' }])
    const next = clone(model)
    first(next).content![0].text = 'Changed'
    const output = exportWordFidelity(bytes, model as never, next as never)
    expect(body(output)).toContain(STRICT_NS)
    expect(inlineTypes(importWordFidelity(output) as unknown as Model)).toEqual(['text', 'wordTab', 'text'])
  })

  it('keeps an unknown style chain source-preserved', () => {
    const bytes = document(styledParagraph(runs, 'Ghost'), bodyStyle(TABS))
    const model = importWordFidelity(bytes) as unknown as Model
    expect(first(model).type).toBe('wordPreservedBlock')
    expect(exportWordFidelity(bytes, model as never, model as never)).toEqual(bytes)
  })

  it('rejects a forged inherited stop set on compile', () => {
    const bytes = document(styledParagraph(runs), bodyStyle(TABS))
    const baseline = importWordFidelity(bytes) as unknown as Model
    const forged = clone(baseline)
    const context = contextOf(forged)!
    ;(context.inheritedStops as unknown) = [{ position: 5, alignment: 'left' }]
    expect(() => exportWordFidelity(bytes, baseline as never, forged as never)).toThrow(/body tab context|inherited/i)
  })

  it('rejects a stale styles checksum binding on compile', () => {
    const bytes = document(styledParagraph(runs), bodyStyle(TABS))
    const baseline = importWordFidelity(bytes) as unknown as Model
    const stale = clone(baseline)
    ;(contextOf(stale)!.stylesChecksum as unknown) = 'sha256:' + '0'.repeat(64)
    expect(() => exportWordFidelity(bytes, baseline as never, stale as never)).toThrow(/body tab context|stale|foreign/i)
  })

  it('rejects a context whose style binding changed on compile', () => {
    const bytes = document(styledParagraph(runs),
      styles('<w:style w:type="paragraph" w:styleId="Body"><w:pPr>' + TABS + '</w:pPr></w:style>' +
        '<w:style w:type="paragraph" w:styleId="Other"><w:pPr><w:tabs><w:tab w:val="left" w:pos="2880"/></w:tabs></w:pPr></w:style>'))
    const baseline = importWordFidelity(bytes) as unknown as Model
    const changed = clone(baseline)
    first(changed).attrs!.wordStyleId = 'Other'
    expect(() => exportWordFidelity(bytes, baseline as never, changed as never)).toThrow(/body tab context|style binding/i)
  })

  it('serializes the context through HTML and JSON without flattening it', () => {
    const bytes = document(styledParagraph(runs), bodyStyle(TABS))
    const model = importWordFidelity(bytes) as unknown as Model
    const html = canonicalModelHTML(model as never)
    expect(html).toContain('data-word-style-display')
    expect(html).toContain('&quot;bodyTabs&quot;')
    expect(html).toContain('&quot;inheritedStops&quot;')
    const json = canonicalModelJSON(model as never) as unknown as Model
    expect(contextOf(json)).toEqual(contextOf(model))
    // The wordTab atom stays attributeless: no measured width/stop on it.
    expect(json.content![0].content![1]).toEqual({ type: 'wordTab' })
  })
})

describe('style-inherited body tab source guards', () => {
  const preserved = (bytes: Buffer) => {
    const model = importWordFidelity(bytes) as unknown as Model
    expect(first(model).type).toBe('wordPreservedBlock')
    expect(contextOf(model)).toBeUndefined()
    expect(exportWordFidelity(bytes, model as never, model as never)).toEqual(bytes)
  }

  it('refuses inherited stops when the styles part is not referenced by the document', () => {
    // The styles part exists but no internal document relationship reaches it:
    // an orphan part is never effective Word source, so a paragraph whose
    // effective stops would come from it stays source-protected even when it
    // also carries a direct stop of its own.
    const orphan = document(styledParagraph(runs), bodyStyle(TABS), NS, 'w', { rels: 'none' })
    const directOverride = document(paragraph(runs, '<w:pPr><w:pStyle w:val="Body"/>' +
      '<w:tabs><w:tab w:val="left" w:pos="2880"/></w:tabs></w:pPr>'), bodyStyle(TABS), NS, 'w', { rels: 'none' })
    const unrelated = document(styledParagraph(runs), bodyStyle(TABS), NS, 'w', { rels: 'unrelated' })
    for (const bytes of [orphan, directOverride, unrelated]) preserved(bytes)
    // An external styles relationship is never resolved as source authority.
    const external = document(styledParagraph(runs), bodyStyle(TABS))
    const parts = readZipParts(external).map(part => part.name === 'word/_rels/document.xml.rels'
      ? { name: part.name, data: Buffer.from(`<Relationships xmlns="${PKG_REL_NS}">` +
        `<Relationship Id="rIdStyles" Type="${REL_NS}/styles" Target="https://example.invalid/s.xml" TargetMode="External"/>` +
        '</Relationships>') } : part)
    preserved(writeZipParts(parts))
  })

  it('reads inherited stops from the relationship-bound styles part wherever it lives', () => {
    // The relationship target is the captured actual styles part, so a linked
    // nonstandard location is honored (never the conventional name alone).
    const bytes = document(styledParagraph(runs), bodyStyle(TABS))
    const relocated = readZipParts(bytes).map(part => part.name === 'word/styles.xml'
      ? { ...part, name: 'word/custom/mystyles.xml' }
      : part.name === 'word/_rels/document.xml.rels'
        ? { name: part.name, data: Buffer.from(STYLES_RELS.replace('Target="styles.xml"', 'Target="custom/mystyles.xml"')) }
        : part.name === '[Content_Types].xml'
          ? { name: part.name, data: Buffer.from(part.data.toString().replace('/word/styles.xml', '/word/custom/mystyles.xml')) }
          : part)
    const model = importWordFidelity(writeZipParts(relocated)) as unknown as Model
    expect(first(model).type).toBe('paragraph')
    expect(contextOf(model)?.inheritedStops).toEqual([{ position: 1440, alignment: 'left' }])
  })

  it('keeps legacy direct-only admission when unreferenced styles carry no applicable stops', () => {
    // No styles relationship, and the orphan styles define no paragraph stops:
    // the historical direct-only proof applies unchanged.
    const bytes = document(paragraph(runs, '<w:pPr><w:tabs><w:tab w:val="left" w:pos="1440"/></w:tabs></w:pPr>'),
      styles('<w:style w:type="character" w:styleId="Em"><w:rPr><w:i/></w:rPr></w:style>'), NS, 'w', { rels: 'none' })
    const model = importWordFidelity(bytes) as unknown as Model
    expect(first(model).type).toBe('paragraph')
    expect(inlineTypes(model)).toEqual(['text', 'wordTab', 'text'])
    expect(contextOf(model)).toBeUndefined()
    expect(exportWordFidelity(bytes, model as never, model as never)).toEqual(bytes)
  })

  it('does not treat foreign relationship types or namespaces as style authority', () => {
    const original = document(paragraph(runs), defaultStyle(TABS))
    const parts = readZipParts(original)
    parts.find(part => part.name === 'word/_rels/document.xml.rels')!.data =
      Buffer.from(STYLES_RELS.replace(`${REL_NS}/styles`, 'https://example.invalid/styles'))
    preserved(writeZipParts(parts))
    for (const xml of [STYLES_RELS.replace(PKG_REL_NS, 'https://example.invalid/relationships'),
      STYLES_RELS.replace('Target="styles.xml"', 'Target="styles.xml" TargetMode="Unknown"')]) {
      const invalid = readZipParts(original)
      invalid.find(part => part.name === 'word/_rels/document.xml.rels')!.data = Buffer.from(xml)
      expect(() => importWordFidelity(writeZipParts(invalid))).toThrow(/relationship/)
    }
  })

  it('refuses duplicate paragraph properties, style references and direct stop sets', () => {
    const duplicateProperties = paragraph(runs, '<w:pPr><w:pStyle w:val="Body"/></w:pPr><w:pPr><w:pStyle w:val="Body"/></w:pPr>')
    const duplicateStyle = paragraph(runs, '<w:pPr><w:pStyle w:val="Body"/><w:pStyle w:val="Body"/></w:pPr>')
    const duplicateTabs = paragraph(runs, '<w:pPr><w:pStyle w:val="Body"/>' +
      '<w:tabs><w:tab w:val="left" w:pos="2880"/></w:tabs><w:tabs><w:tab w:val="left" w:pos="4320"/></w:tabs></w:pPr>')
    for (const bodyXml of [duplicateProperties, duplicateStyle, duplicateTabs]) {
      preserved(document(bodyXml, bodyStyle(TABS)))
    }
  })

  it('refuses a malformed or foreign direct style reference', () => {
    // Each reference would otherwise fall back to the default style selection.
    const malformed = [
      paragraph(runs, '<w:pPr><w:pStyle/></w:pPr>'),
      paragraph(runs, '<w:pPr><w:pStyle val="Body"/></w:pPr>'),
      paragraph(runs, '<w:pPr><w:pStyle w:val="Body"><w:rPr/></w:pStyle></w:pPr>')
    ]
    for (const bodyXml of malformed) preserved(document(bodyXml, defaultStyle(TABS)))
    // The default style's stops do apply to a pStyle-free paragraph.
    const bare = document(paragraph(runs), defaultStyle(TABS))
    expect(first(importWordFidelity(bare) as unknown as Model).type).toBe('paragraph')
  })

  it('refuses explicit direct outline levels and paragraph alignment', () => {
    const outline = paragraph(runs, '<w:pPr><w:pStyle w:val="Body"/><w:outlineLvl w:val="0"/></w:pPr>')
    const alignment = paragraph(runs, '<w:pPr><w:pStyle w:val="Body"/><w:jc w:val="center"/></w:pPr>')
    for (const bodyXml of [outline, alignment]) preserved(document(bodyXml, bodyStyle(TABS)))
  })

  it('keeps inherited floating frames and nonstandard text flow outside ordinary body support', () => {
    for (const extra of ['<w:framePr w:w="7200" w:h="1440" w:hAnchor="page" w:vAnchor="page"/>',
      '<w:textDirection w:val="tbRl"/>', '<w:textAlignment w:val="top"/>',
      '<w:textboxTightWrap w:val="allLines"/>', '<w:mirrorIndents/>', '<w:adjustRightInd/>']) {
      preserved(document(paragraph(runs), defaults(extra)))
      const fresh = importWordFidelity(document(paragraph('<w:r><w:t>Before</w:t></w:r>'), defaults(extra))) as unknown as Model
      expect(contextOf(fresh)).toBeUndefined()
    }
  })

  it('refuses inherited indents, numbering, outline levels and alignment from document defaults', () => {
    const paragraphWithoutDirect = paragraph(runs)
    for (const extra of ['<w:ind w:left="720"/>', '<w:numPr><w:numId w:val="1"/></w:numPr>',
      '<w:outlineLvl w:val="0"/>', '<w:jc w:val="center"/>']) {
      preserved(document(paragraphWithoutDirect, defaults(extra)))
    }
    // Positive control: the same fixture without the extra property inherits.
    const clean = document(paragraphWithoutDirect, defaults())
    const model = importWordFidelity(clean) as unknown as Model
    expect(first(model).type).toBe('paragraph')
    expect(contextOf(model)?.inheritedStops).toEqual([{ position: 1440, alignment: 'left' }])
  })

  it('refuses a merged direct plus inherited stop set beyond the bounded limit', () => {
    // 32 direct + 32 inherited stops is exactly the bound (admitted); one more
    // distinct stop in either layer refuses the merged set.
    const within = document(paragraph(runs, `<w:pPr><w:pStyle w:val="Body"/>${stopSet(8160, 32)}</w:pPr>`),
      bodyStyle(stopSet(240, 32)))
    expect(first(importWordFidelity(within) as unknown as Model).type).toBe('paragraph')
    const beyond = document(paragraph(runs, `<w:pPr><w:pStyle w:val="Body"/>${stopSet(8160, 33)}</w:pPr>`),
      bodyStyle(stopSet(240, 33)))
    preserved(beyond)
  })

  it('refuses inherited stops in a multi-column or custom-column section', () => {
    const multi = document(styledParagraph(runs), bodyStyle(TABS), NS, 'w', { section: '<w:cols w:num="2"/>' })
    const custom = document(styledParagraph(runs), bodyStyle(TABS), NS, 'w',
      { section: '<w:cols w:num="1"><w:col w:w="2880"/></w:cols>' })
    for (const bytes of [multi, custom]) preserved(bytes)
    // An explicit single-column section keeps the proof.
    const single = document(styledParagraph(runs), bodyStyle(TABS), NS, 'w', { section: '<w:cols w:num="1" w:space="720"/>' })
    const model = importWordFidelity(single) as unknown as Model
    expect(first(model).type).toBe('paragraph')
    expect(contextOf(model)?.inheritedStops).toEqual([{ position: 1440, alignment: 'left' }])
    expect(exportWordFidelity(single, model as never, model as never)).toEqual(single)
  })

  it('guards the paragraph\'s own section rather than the whole document', () => {
    // The tab paragraph ends a single-column section; the body-level final
    // section declares two columns. Only the second section is unprovable.
    const breakParagraph = '<w:p><w:pPr><w:sectPr><w:pgSz w:w="12240"/></w:sectPr></w:pPr>' +
      '<w:r><w:t>Break</w:t></w:r></w:p>'
    const bytes = document(styledParagraph(runs) + breakParagraph, bodyStyle(TABS), NS, 'w', { section: '<w:cols w:num="2"/>' })
    const model = importWordFidelity(bytes) as unknown as Model
    expect(first(model).type).toBe('paragraph')
    expect(inlineTypes(model)).toEqual(['text', 'wordTab', 'text'])
    expect(contextOf(model)?.inheritedStops).toEqual([{ position: 1440, alignment: 'left' }])
    expect(exportWordFidelity(bytes, model as never, model as never)).toEqual(bytes)
  })

  it('never treats a non-Word tab-stop payload as a stop definition', () => {
    // `name()` resolves the namespace, so a foreign `tabs` element is not a
    // stop set at all and a foreign `tab` child refuses the whole set.
    const foreignTabs = parseXml('<x:tabs xmlns:x="http://example.com/foreign">' +
      '<x:tab x:val="left" x:pos="1440"/></x:tabs>').children.find(node => node.type === 'tag')!
    expect(parseTabStops(foreignTabs)).toBeNull()
    const foreignStop = paragraph(runs, '<w:pPr><w:pStyle w:val="Body"/>' +
      '<w:tabs><x:tab xmlns:x="http://example.com/foreign" x:val="left" x:pos="1440"/></w:tabs></w:pPr>')
    preserved(document(foreignStop, bodyStyle(TABS)))
  })
})
