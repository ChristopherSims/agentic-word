import { createHash } from 'crypto'
import { describe, expect, it } from 'vitest'
import { readZipParts, writeZipParts, type OoxmlZipPart } from '../../src/main/ooxml-zip'
import { importWordFidelity, exportWordFidelity } from '../../src/main/word-fidelity'
import { resolveLinkedSettingsPartName, readBodyTabDefaultsSource } from '../../src/main/ooxml/body-tab-defaults'

const NS = 'http://schemas.openxmlformats.org/wordprocessingml/2006/main'
const STRICT_NS = 'http://purl.oclc.org/ooxml/wordprocessingml/main'
const REL_NS = 'http://schemas.openxmlformats.org/officeDocument/2006/relationships'
const STRICT_REL_NS = 'http://purl.oclc.org/ooxml/officeDocument/relationships'
const PKG_REL_NS = 'http://schemas.openxmlformats.org/package/2006/relationships'

const CONTENT_TYPES = '<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">' +
  '<Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>' +
  '<Default Extension="xml" ContentType="application/xml"/>' +
  '<Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/>' +
  '</Types>'
const sha = (bytes: Buffer) => 'sha256:' + createHash('sha256').update(bytes).digest('hex')

const styles = (inner: string, namespace = NS) => `<w:styles xmlns:w="${namespace}">${inner}</w:styles>`
const TABS = '<w:tabs><w:tab w:val="left" w:pos="1440"/></w:tabs>'
const bodyStyle = (tabs: string, namespace = NS) =>
  styles(`<w:style w:type="paragraph" w:styleId="Body"><w:pPr>${tabs}</w:pPr></w:style>`, namespace)
const settings = (inner: string, namespace = NS) => `<w:settings xmlns:w="${namespace}">${inner}</w:settings>`
const defaultTabStop = (value: string | null, namespace = NS) =>
  value === null ? '<w:defaultTabStop/>' : `<w:defaultTabStop w:val="${value}"/>`

const RUNS = '<w:r><w:t>A</w:t></w:r><w:r><w:tab/></w:r><w:r><w:t>B</w:t></w:r>'
const paragraph = (body: string, pPr = '') => `<w:p>${pPr}${body}</w:p>`

interface PackageOptions {
  body: string
  styles?: string
  stylesRel?: 'linked' | 'none' | 'unrelated' | 'external'
  settings?: string
  settingsRel?: 'linked' | 'none' | 'external' | 'ambiguous'
  settingsPart?: string
  settingsRelType?: string
  namespace?: string
}

function pkg(options: PackageOptions): Buffer {
  const namespace = options.namespace ?? NS
  const prefix = 'w'
  const parts: OoxmlZipPart[] = [
    { name: '[Content_Types].xml', data: Buffer.from(CONTENT_TYPES) },
    { name: 'word/document.xml', data: Buffer.from(
      `<${prefix}:document xmlns:${prefix}="${namespace}"><${prefix}:body>${options.body}` +
      `<${prefix}:sectPr><${prefix}:pgSz ${prefix}:w="12240"/></${prefix}:sectPr></${prefix}:body></${prefix}:document>`) }
  ]
  const rels: string[] = []
  if (options.styles !== undefined) {
    parts.push({ name: 'word/styles.xml', data: Buffer.from(options.styles) })
    const stylesRel = options.stylesRel ?? 'linked'
    if (stylesRel === 'linked') rels.push(`<Relationship Id="rIdStyles" Type="${REL_NS}/styles" Target="styles.xml"/>`)
    else if (stylesRel === 'unrelated') rels.push(`<Relationship Id="rIdStyles" Type="${REL_NS}/stylesWithEffects" Target="styles.xml"/>`)
    else if (stylesRel === 'external') rels.push(`<Relationship Id="rIdStyles" Type="${REL_NS}/styles" Target="https://example.invalid/s.xml" TargetMode="External"/>`)
  }
  if (options.settings !== undefined) {
    const settingsPart = options.settingsPart ?? 'word/settings.xml'
    parts.push({ name: settingsPart, data: Buffer.from(options.settings) })
    const settingsRel = options.settingsRel ?? 'linked'
    const relType = options.settingsRelType ?? `${REL_NS}/settings`
    const target = settingsPart.replace(/^word\//, '')
    if (settingsRel === 'linked') rels.push(`<Relationship Id="rIdSettings" Type="${relType}" Target="${target}"/>`)
    else if (settingsRel === 'external') rels.push(`<Relationship Id="rIdSettings" Type="${relType}" Target="https://example.invalid/settings.xml" TargetMode="External"/>`)
    else if (settingsRel === 'ambiguous') {
      rels.push(`<Relationship Id="rIdSettings1" Type="${relType}" Target="${target}"/>` +
        `<Relationship Id="rIdSettings2" Type="${relType}" Target="${target}"/>`)
    }
  }
  if (rels.length) parts.push({ name: 'word/_rels/document.xml.rels',
    data: Buffer.from(`<Relationships xmlns="${PKG_REL_NS}">${rels.join('')}</Relationships>`) })
  return writeZipParts(parts)
}

interface Model { type: string; attrs?: Record<string, unknown>; text?: string; marks?: unknown[]; content?: Model[] }
const clone = (value: unknown): Model => structuredClone(value) as Model
const first = (model: Model): Model => model.content![0]
const inlineTypes = (model: Model, block = 0) => (model.content![block].content ?? []).map(child => child.type)
const displayOf = (model: Model, block = 0) => model.content![block].attrs?.wordStyleDisplay as
  { bodyTabs?: Record<string, unknown>; bodyTabDefaults?: Record<string, unknown> } | undefined
const defaultsOf = (model: Model, block = 0) => displayOf(model, block)?.bodyTabDefaults
const collectDefaults = (root: Model): Array<Record<string, unknown>> => {
  const found: Array<Record<string, unknown>> = []
  const walk = (node: Model) => {
    const value = (node.attrs?.wordStyleDisplay as { bodyTabDefaults?: Record<string, unknown> } | undefined)?.bodyTabDefaults
    if (value) found.push(value)
    node.content?.forEach(walk)
  }
  walk(root)
  return found
}
const rootDefaults = (model: Model) => model.attrs?.wordBodyTabDefaults
const body = (bytes: Buffer) => readZipParts(bytes).find(part => part.name === 'word/document.xml')!.data.toString()
const partOf = (bytes: Buffer, name: string) => readZipParts(bytes).find(part => part.name === name)!.data

describe('relationship-bound settings default interval', () => {
  it.each(['Heading1', 'Heading9', 'Title', 'Subtitle'])('keeps %s without an outline level outside ordinary-body defaults', styleId => {
    const xml = styles(`<w:style w:type="paragraph" w:styleId="${styleId}"><w:name w:val="${styleId}"/></w:style>`)
    const pPr = `<w:pPr><w:pStyle w:val="${styleId}"/></w:pPr>`
    const fresh = pkg({ body: paragraph('<w:r><w:t>A</w:t></w:r>', pPr), styles: xml })
    const model = importWordFidelity(fresh) as unknown as Model
    expect(defaultsOf(model)).toBeUndefined()
    expect(displayOf(model)?.bodyTabs).toBeUndefined()
    expect(exportWordFidelity(fresh, model as never, model as never)).toEqual(fresh)
    const tabbed = pkg({ body: paragraph(RUNS, pPr), styles: xml })
    expect(first(importWordFidelity(tabbed) as unknown as Model).type).toBe('wordPreservedBlock')
  })
  it('keeps an aliased heading base without an outline level outside body defaults', () => {
    const xml = styles('<w:style w:type="paragraph" w:styleId="Base"><w:name w:val="heading 2"/></w:style>' +
      '<w:style w:type="paragraph" w:styleId="Custom"><w:basedOn w:val="Base"/></w:style>')
    const bytes = pkg({ body: paragraph(RUNS, '<w:pPr><w:pStyle w:val="Custom"/></w:pPr>'), styles: xml })
    const model = importWordFidelity(bytes) as unknown as Model
    expect(first(model).type).toBe('wordPreservedBlock')
    expect(exportWordFidelity(bytes, model as never, model as never)).toEqual(bytes)
  })
  it('reads the bound settings part through the actual internal relationship', () => {
    const xml = settings(defaultTabStop('1440'))
    const bytes = pkg({ body: paragraph(RUNS), settings: xml })
    expect(resolveLinkedSettingsPartName(readZipParts(bytes))).toBe('word/settings.xml')
    expect(readBodyTabDefaultsSource(readZipParts(bytes)))
      .toEqual({ settingsChecksum: sha(Buffer.from(xml)), intervalTwips: 1440 })
  })

  it('returns the spec default with a null checksum when no settings relationship exists', () => {
    expect(resolveLinkedSettingsPartName(readZipParts(pkg({ body: paragraph(RUNS) })))).toBeNull()
    expect(readBodyTabDefaultsSource(readZipParts(pkg({ body: paragraph(RUNS) }))))
      .toEqual({ settingsChecksum: null, intervalTwips: 720 })
  })

  it('honors a relocated settings part and the Strict relationship type', () => {
    const xml = settings(defaultTabStop('2880'))
    const relocated = pkg({ body: paragraph(RUNS), settings: xml, settingsPart: 'word/custom/mysettings.xml' })
    expect(resolveLinkedSettingsPartName(readZipParts(relocated))).toBe('word/custom/mysettings.xml')
    expect(readBodyTabDefaultsSource(readZipParts(relocated)))
      .toEqual({ settingsChecksum: sha(Buffer.from(xml)), intervalTwips: 2880 })
    const strict = pkg({ body: paragraph(RUNS), settings: settings(defaultTabStop('1440'), STRICT_NS),
      settingsRelType: `${STRICT_REL_NS}/settings`, namespace: STRICT_NS })
    expect(readBodyTabDefaultsSource(readZipParts(strict)))
      .toEqual({ settingsChecksum: sha(Buffer.from(settings(defaultTabStop('1440'), STRICT_NS))), intervalTwips: 1440 })
  })

  it('ignores an orphan conventional settings part that no relationship reaches', () => {
    const bytes = pkg({ body: paragraph(RUNS), settings: settings(defaultTabStop('1440')), settingsRel: 'none' })
    expect(resolveLinkedSettingsPartName(readZipParts(bytes))).toBeNull()
    expect(readBodyTabDefaultsSource(readZipParts(bytes))).toEqual({ settingsChecksum: null, intervalTwips: 720 })
  })

  it('uses the spec default but keeps the bound checksum when the part declares no interval', () => {
    const xml = settings('<w:zoom w:percent="100"/>')
    expect(readBodyTabDefaultsSource(readZipParts(pkg({ body: paragraph(RUNS), settings: xml }))))
      .toEqual({ settingsChecksum: sha(Buffer.from(xml)), intervalTwips: 720 })
  })

  it('refuses external, ambiguous, malformed and out-of-range settings instead of assuming 720', () => {
    const cases: PackageOptions[] = [
      { body: paragraph(RUNS), settings: settings(defaultTabStop('1440')), settingsRel: 'external' },
      { body: paragraph(RUNS), settings: settings(defaultTabStop('1440')), settingsRel: 'ambiguous' },
      { body: paragraph(RUNS), settings: settings(defaultTabStop('0')) },
      { body: paragraph(RUNS), settings: settings(defaultTabStop('31681')) },
      { body: paragraph(RUNS), settings: settings(defaultTabStop('abc')) },
      { body: paragraph(RUNS), settings: settings(defaultTabStop(null)) },
      { body: paragraph(RUNS), settings: settings('<w:defaultTabStop x:val="1440" xmlns:x="urn:foreign"/>') },
      { body: paragraph(RUNS), settings: settings('<w:defaultTabStop><w:rtl/></w:defaultTabStop>') },
      { body: paragraph(RUNS), settings: settings(defaultTabStop('1440') + defaultTabStop('2880')) },
      { body: paragraph(RUNS), settings: `<w:notSettings xmlns:w="${NS}">${defaultTabStop('1440')}</w:notSettings>` }
    ]
    for (const options of cases) {
      expect(() => readBodyTabDefaultsSource(readZipParts(pkg(options)))).toThrow()
      const model = importWordFidelity(pkg(options)) as unknown as Model
      // Defaults are unprovable, so a paragraph with no explicit stops stays
      // source-preserved and no root default interval is emitted.
      expect(first(model).type).toBe('wordPreservedBlock')
      expect(rootDefaults(model)).toBeNull()
      expect(exportWordFidelity(pkg(options), model as never, model as never)).toEqual(pkg(options))
    }
  })
})

describe('imported default-interval contexts', () => {
  it('models a paragraph with no explicit stops on the spec default with no styles part', () => {
    const bytes = pkg({ body: paragraph(RUNS) })
    const model = importWordFidelity(bytes) as unknown as Model
    expect(first(model).type).toBe('paragraph')
    expect(inlineTypes(model)).toEqual(['text', 'wordTab', 'text'])
    expect(rootDefaults(model)).toEqual({ version: 1, intervalTwips: 720, settingsChecksum: null, stylesChecksum: null })
    expect(defaultsOf(model)).toEqual({ version: 1, intervalTwips: 720, settingsChecksum: null,
      stylesChecksum: null, paragraphStyleId: null })
    expect(displayOf(model)?.bodyTabs).toBeUndefined()
    expect(exportWordFidelity(bytes, model as never, model as never)).toEqual(bytes)
  })

  it('binds the interval and the styles checksum for a linked styles catalog', () => {
    const stylesXml = bodyStyle(TABS)
    const bytes = pkg({ body: paragraph(RUNS, '<w:pPr><w:pStyle w:val="Body"/></w:pPr>'), styles: stylesXml,
      settings: settings(defaultTabStop('1440')) })
    const model = importWordFidelity(bytes) as unknown as Model
    const checksum = (model.attrs as { wordStyles: { checksum: string } }).wordStyles.checksum
    expect(rootDefaults(model)).toEqual({ version: 1, intervalTwips: 1440,
      settingsChecksum: sha(Buffer.from(settings(defaultTabStop('1440')))), stylesChecksum: checksum })
    expect(defaultsOf(model)).toEqual({ version: 1, intervalTwips: 1440,
      settingsChecksum: sha(Buffer.from(settings(defaultTabStop('1440')))), stylesChecksum: checksum, paragraphStyleId: 'Body' })
    // The style-inherited stop context stays separate and unchanged.
    expect(displayOf(model)?.bodyTabs).toMatchObject({ inheritedStops: [{ position: 1440, alignment: 'left' }] })
    expect(exportWordFidelity(bytes, model as never, model as never)).toEqual(bytes)
  })

  it('emits the styles-only context even with no stops when defaults are proven', () => {
    // Body style with no stops at all: the styles chain is proven tab-free, so
    // both contexts are emitted and the paragraph advances on the default grid.
    const bytes = pkg({ body: paragraph(RUNS, '<w:pPr><w:pStyle w:val="Body"/></w:pPr>'), styles: bodyStyle('') })
    const model = importWordFidelity(bytes) as unknown as Model
    expect(first(model).type).toBe('paragraph')
    expect(displayOf(model)?.bodyTabs).toEqual({ version: 1,
      stylesChecksum: (model.attrs as { wordStyles: { checksum: string } }).wordStyles.checksum,
      paragraphStyleId: 'Body', inheritedStops: [] })
    expect(defaultsOf(model)?.intervalTwips).toBe(720)
    expect(exportWordFidelity(bytes, model as never, model as never)).toEqual(bytes)
  })

  it('gives no default context to numbered, bidi, indented, styled-without-a-chain or table paragraphs', () => {
    const numbered = paragraph(RUNS, '<w:pPr><w:numPr><w:ilvl w:val="0"/><w:numId w:val="3"/></w:numPr></w:pPr>')
    const bidi = paragraph(RUNS, '<w:pPr><w:bidi/></w:pPr>')
    const indented = paragraph(RUNS, '<w:pPr><w:ind w:left="720"/></w:pPr>')
    const missingStyle = paragraph(RUNS, '<w:pPr><w:pStyle w:val="Ghost"/></w:pPr>')
    for (const bodyXml of [numbered, bidi, indented, missingStyle]) {
      const model = importWordFidelity(pkg({ body: bodyXml })) as unknown as Model
      expect(first(model).type).toBe('wordPreservedBlock')
      expect(collectDefaults(model)).toEqual([])
    }
    const table = `<w:tbl><w:tr><w:tc>${paragraph(RUNS)}</w:tc></w:tr></w:tbl>`
    const model = importWordFidelity(pkg({ body: table })) as unknown as Model
    // Defaults are a top-level body-paragraph context only: a table cell
    // paragraph never carries one.
    expect(collectDefaults(model)).toEqual([])
  })

  it('gives no default context to a note body while the referencing body paragraph still binds one', () => {
    const noteTypes = CONTENT_TYPES.replace('</Types>',
      '<Override PartName="/word/footnotes.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.footnotes+xml"/></Types>')
    const bytes = writeZipParts([
      { name: '[Content_Types].xml', data: Buffer.from(noteTypes) },
      { name: 'word/document.xml', data: Buffer.from(
        `<w:document xmlns:w="${NS}"><w:body><w:p><w:r><w:t>Body</w:t></w:r>` +
        '<w:r><w:footnoteReference w:id="1"/></w:r></w:p>' +
        `<w:sectPr><w:pgSz w:w="12240"/></w:sectPr></w:body></w:document>`) },
      { name: 'word/_rels/document.xml.rels', data: Buffer.from(`<Relationships xmlns="${PKG_REL_NS}">` +
        `<Relationship Id="notes" Type="${REL_NS}/footnotes" Target="footnotes.xml"/></Relationships>`) },
      { name: 'word/footnotes.xml', data: Buffer.from(`<w:footnotes xmlns:w="${NS}">` +
        '<w:footnote w:id="-1" w:type="separator"/><w:footnote w:id="0" w:type="continuationSeparator"/>' +
        `<w:footnote w:id="1">${paragraph(RUNS)}</w:footnote></w:footnotes>`) }
    ])
    const model = importWordFidelity(bytes) as unknown as Model
    // The spec default interval is proven, so the ordinary body paragraph binds
    // the default grid...
    expect(rootDefaults(model)).not.toBeNull()
    expect(first(model).type).toBe('paragraph')
    expect(defaultsOf(model)).toBeDefined()
    // ...while a note body is never a top-level body block and never carries a
    // default-interval context.
    const note = model.content!.find(node => node.type === 'footnoteContent')
    expect(note).toBeDefined()
    expect(collectDefaults(note!)).toEqual([])
    expect(exportWordFidelity(bytes, model as never, model as never)).toEqual(bytes)
  })

  it('keeps legacy explicit-only support when the settings interval is unprovable', () => {
    const direct = paragraph(RUNS, '<w:pPr><w:pStyle w:val="Body"/><w:tabs><w:tab w:val="left" w:pos="2880"/></w:tabs></w:pPr>')
    const bytes = pkg({ body: direct, styles: bodyStyle(TABS), settings: settings(defaultTabStop('0')) })
    const model = importWordFidelity(bytes) as unknown as Model
    expect(first(model).type).toBe('paragraph')
    expect(rootDefaults(model)).toBeNull()
    expect(defaultsOf(model)).toBeUndefined()
    expect(exportWordFidelity(bytes, model as never, model as never)).toEqual(bytes)
  })

  it('keeps legacy direct-only admission with an orphan styles part and unprovable defaults', () => {
    const direct = paragraph(RUNS, '<w:pPr><w:tabs><w:tab w:val="left" w:pos="1440"/></w:tabs></w:pPr>')
    const bytes = pkg({ body: direct, styles: bodyStyle(TABS), stylesRel: 'none' })
    const model = importWordFidelity(bytes) as unknown as Model
    expect(first(model).type).toBe('paragraph')
    expect(rootDefaults(model)).toBeNull()
    expect(defaultsOf(model)).toBeUndefined()
    expect(exportWordFidelity(bytes, model as never, model as never)).toEqual(bytes)
    // With defaults unprovable, a paragraph with no explicit stops stays
    // source-preserved instead of assuming an interval.
    const noStops = pkg({ body: paragraph(RUNS), styles: bodyStyle(TABS), stylesRel: 'none' })
    const preserved = importWordFidelity(noStops) as unknown as Model
    expect(first(preserved).type).toBe('wordPreservedBlock')
    expect(rootDefaults(preserved)).toBeNull()
  })

  it('refuses every tab proof when the styles catalog itself is unprovable', () => {
    const direct = paragraph(RUNS, '<w:pPr><w:tabs><w:tab w:val="left" w:pos="1440"/></w:tabs></w:pPr>')
    const bytes = pkg({ body: direct,
      styles: styles('<w:style w:type="paragraph" w:styleId="A"/><w:style w:type="paragraph" w:styleId="A"/>') })
    const model = importWordFidelity(bytes) as unknown as Model
    expect(first(model).type).toBe('wordPreservedBlock')
    expect(rootDefaults(model)).toBeNull()
    expect(collectDefaults(model)).toEqual([])
  })
})

describe('default-interval compilation and immutability', () => {
  const source = () => pkg({ body: paragraph(RUNS), styles: bodyStyle(TABS), settings: settings(defaultTabStop('1440')) })

  it('authors a tab into a fresh paragraph with no stops and preserves the settings/styles parts', () => {
    const bytes = pkg({ body: paragraph('<w:r><w:t>AB</w:t></w:r>'), settings: settings(defaultTabStop('1440')) })
    const baseline = importWordFidelity(bytes) as unknown as Model
    expect(defaultsOf(baseline)).toMatchObject({ intervalTwips: 1440, paragraphStyleId: null })
    const next = clone(baseline)
    first(next).content = [{ type: 'text', text: 'A' }, { type: 'wordTab' }, { type: 'text', text: 'B' }]
    const output = exportWordFidelity(bytes, baseline as never, next as never)
    expect((body(output).match(/<w:tab\/>/g) || []).length).toBe(1)
    expect(inlineTypes(importWordFidelity(output) as unknown as Model)).toEqual(['text', 'wordTab', 'text'])
    expect(partOf(output, 'word/settings.xml')).toEqual(partOf(bytes, 'word/settings.xml'))
    expect(partOf(output, 'word/_rels/document.xml.rels')).toEqual(partOf(bytes, 'word/_rels/document.xml.rels'))
  })

  it('edits text around a default-grid tab without flattening the interval into the paragraph', () => {
    const bytes = pkg({ body: paragraph(RUNS), settings: settings(defaultTabStop('1440')) })
    const baseline = importWordFidelity(bytes) as unknown as Model
    const next = clone(baseline)
    first(next).content![0].text = 'Changed'
    const output = exportWordFidelity(bytes, baseline as never, next as never)
    const xml = body(output)
    expect(xml).toContain('<w:tab/>')
    expect(xml).not.toContain('w:pos="1440"')
    expect(partOf(output, 'word/settings.xml')).toEqual(partOf(bytes, 'word/settings.xml'))
    const reparsed = importWordFidelity(output) as unknown as Model
    expect(inlineTypes(reparsed)).toEqual(['text', 'wordTab', 'text'])
    expect(defaultsOf(reparsed)).toEqual(defaultsOf(baseline))
    expect(rootDefaults(reparsed)).toEqual(rootDefaults(baseline))
  })

  it('returns the exact original archive for an unchanged default-grid paragraph', () => {
    const bytes = source()
    const model = importWordFidelity(bytes)
    expect(exportWordFidelity(bytes, model, model)).toEqual(bytes)
  })

  it('rejects an edited root default interval as derived source metadata', () => {
    const bytes = source()
    const baseline = importWordFidelity(bytes) as unknown as Model
    const forged = clone(baseline)
    ;(forged.attrs as Record<string, unknown>).wordBodyTabDefaults =
      { version: 1, intervalTwips: 2880, settingsChecksum: null, stylesChecksum: null }
    expect(() => exportWordFidelity(bytes, baseline as never, forged as never)).toThrow(/derived/)
  })

  it('rejects forged or stale paragraph default contexts on compile', () => {
    const bytes = source()
    const baseline = importWordFidelity(bytes) as unknown as Model
    const forge = (mutate: (context: Record<string, unknown>) => void) => {
      const forged = clone(baseline)
      const context = defaultsOf(forged)!
      mutate(context)
      return forged
    }
    expect(() => exportWordFidelity(bytes, baseline as never, forge(context => { context.intervalTwips = 2880 }) as never))
      .toThrow(/default context/)
    expect(() => exportWordFidelity(bytes, baseline as never,
      forge(context => { context.settingsChecksum = 'sha256:' + '0'.repeat(64) }) as never))
      .toThrow(/default context/)
    expect(() => exportWordFidelity(bytes, baseline as never,
      forge(context => { context.stylesChecksum = 'sha256:' + '0'.repeat(64) }) as never))
      .toThrow(/default context/)
    expect(() => exportWordFidelity(bytes, baseline as never, forge(context => { context.paragraphStyleId = 'Other' }) as never))
      .toThrow(/style binding/)
    // A structurally invalid context is refused by canonical validation.
    expect(() => exportWordFidelity(bytes, baseline as never, forge(context => { context.intervalTwips = 0 }) as never))
      .toThrow(/style display|body tab/i)
  })

  it('refuses an all-cleared paragraph when the default interval becomes unprovable', () => {
    const clear = '<w:pPr><w:pStyle w:val="Body"/><w:tabs><w:tab w:val="clear" w:pos="1440"/></w:tabs></w:pPr>'
    const bytes = pkg({ body: paragraph(RUNS, clear), styles: bodyStyle(TABS) })
    const baseline = importWordFidelity(bytes) as unknown as Model
    // The valid source (no settings => 720) models the paragraph; removing the
    // default proof leaves the same paragraph source-preserved.
    expect(first(baseline).type).toBe('paragraph')
    const malformed = pkg({ body: paragraph(RUNS, clear), styles: bodyStyle(TABS), settings: settings(defaultTabStop('0')) })
    expect(first(importWordFidelity(malformed) as unknown as Model).type).toBe('wordPreservedBlock')
  })
})
