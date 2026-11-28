import { describe, expect, it } from 'vitest'
import { readZipParts, writeZipParts } from '../../src/main/ooxml-zip'
import { importWordFidelity, exportWordFidelity } from '../../src/main/word-fidelity'
import { exportCanonicalDocx } from '../../src/main/ooxml/canonical-export'
import { canonicalModelHTML } from '../../src/main/canonical-model'

const NS = 'http://schemas.openxmlformats.org/wordprocessingml/2006/main'
const STRICT_NS = 'http://purl.oclc.org/ooxml/wordprocessingml/main'
const document = (bodyXml: string, namespace: string = NS, prefix = 'w', extraParts: Array<{ name: string; data: Buffer }> = []) => writeZipParts([
  { name: 'word/document.xml', data: Buffer.from(
    `<${prefix}:document xmlns:${prefix}="${namespace}"><${prefix}:body>${bodyXml}` +
    `<${prefix}:sectPr><${prefix}:pgSz ${prefix}:w="12240"/></${prefix}:sectPr></${prefix}:body></${prefix}:document>`) },
  ...extraParts
])
const body = (bytes: Buffer) => readZipParts(bytes).find(part => part.name === 'word/document.xml')!.data.toString()
const TABS = '<w:pPr><w:tabs><w:tab w:val="left" w:pos="1440"/><w:tab w:val="left" w:pos="2880"/></w:tabs></w:pPr>'
const tabbed = (runs: string, pPr: string = TABS) => `<w:p>${pPr}${runs}</w:p>`
const REL_NS = 'http://schemas.openxmlformats.org/officeDocument/2006/relationships'
const PKG_REL_NS = 'http://schemas.openxmlformats.org/package/2006/relationships'
const CONTENT_TYPES = '<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">' +
  '<Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>' +
  '<Default Extension="xml" ContentType="application/xml"/>' +
  '<Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/>' +
  '<Override PartName="/word/styles.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.styles+xml"/></Types>'
/**
 * A styles part reached through a real internal `word/document.xml`
 * relationship plus its content-type override: only a referenced part is
 * effective Word source, so positive inherited fixtures must be linked.
 */
const linkedStyles = (inner: string) => [
  { name: 'word/styles.xml', data: Buffer.from(`<w:styles xmlns:w="${NS}">${inner}</w:styles>`) },
  { name: '[Content_Types].xml', data: Buffer.from(CONTENT_TYPES) },
  { name: 'word/_rels/document.xml.rels', data: Buffer.from(
    `<Relationships xmlns="${PKG_REL_NS}"><Relationship Id="rIdStyles" Type="${REL_NS}/styles" Target="styles.xml"/></Relationships>`) }
]

interface Model { type: string; attrs?: Record<string, unknown>; text?: string; marks?: unknown[]; content?: Model[] }
const clone = (value: unknown): Model => structuredClone(value) as Model
const firstParagraph = (model: Model): Model => model.content![0]
const inlineTypes = (model: Model, block = 0) => (model.content![block].content ?? []).map(child => child.type)

describe('OOXML body tab paragraphs with proven explicit left stops', () => {
  it('imports source tab characters as wordTab atoms with their stops modeled', () => {
    const bytes = document(tabbed('<w:r><w:t>A</w:t></w:r><w:r><w:tab/></w:r><w:r><w:t>B</w:t></w:r>'))
    const model = importWordFidelity(bytes) as unknown as Model
    expect(model.content![0].type).toBe('paragraph')
    expect(inlineTypes(model)).toEqual(['text', 'wordTab', 'text'])
    expect(model.content![0].attrs?.wordParagraphFormat).toEqual({ version: 1,
      tabs: [{ position: 1440, alignment: 'left' }, { position: 2880, alignment: 'left' }] })
    expect(canonicalModelHTML(model as never)).toContain('<span data-word-tab="true">\t</span>')
  })

  it('returns the exact original archive for unchanged tab paragraphs', () => {
    const bytes = document(tabbed('<w:r><w:rPr><w:b/></w:rPr><w:t>A</w:t></w:r><w:r><w:tab/></w:r><w:r><w:t>B</w:t></w:r>'))
    const model = importWordFidelity(bytes)
    expect(exportWordFidelity(bytes, model, model)).toEqual(bytes)
  })

  it('edits text around a tab without rebuilding the tab run, stops or unrelated properties', () => {
    const bytes = document(tabbed('<w:r><w:rPr><w:sz w:val="26"/></w:rPr><w:t>Before</w:t></w:r>' +
      '<w:r><w:rPr><w:i/></w:rPr><w:tab/></w:r><w:r><w:t>After</w:t></w:r>',
      '<w:pPr><w:spacing w:after="240"/><w:tabs><w:tab w:val="left" w:pos="1440"/></w:tabs></w:pPr>'))
    const baseline = importWordFidelity(bytes) as unknown as Model
    expect(inlineTypes(baseline)).toEqual(['text', 'wordTab', 'text'])
    const next = clone(baseline)
    firstParagraph(next).content![0].text = 'Changed'
    const output = exportWordFidelity(bytes, baseline as never, next as never)
    const xml = body(output)
    expect(xml).toContain('<w:rPr><w:i/></w:rPr><w:tab/>')
    expect(xml).toContain('<w:tab w:val="left" w:pos="1440"/>')
    expect(xml).toContain('<w:spacing w:after="240"/>')
    expect(xml).toContain('Changed')
    const reparsed = importWordFidelity(output) as unknown as Model
    expect(inlineTypes(reparsed)).toEqual(['text', 'wordTab', 'text'])
  })

  it('authors insertion of an additional tab into a proven tab paragraph', () => {
    const bytes = document(tabbed('<w:r><w:t>A</w:t></w:r><w:r><w:tab/></w:r><w:r><w:t>B</w:t></w:r>'))
    const baseline = importWordFidelity(bytes) as unknown as Model
    const next = clone(baseline)
    firstParagraph(next).content = [
      { type: 'text', text: 'A' }, { type: 'wordTab' }, { type: 'wordTab' }, { type: 'text', text: 'B' }]
    const output = exportWordFidelity(bytes, baseline as never, next as never)
    expect((body(output).match(/<w:tab\/>/g) || []).length).toBe(2)
    const reparsed = importWordFidelity(output) as unknown as Model
    expect(inlineTypes(reparsed)).toEqual(['text', 'wordTab', 'wordTab', 'text'])
  })

  it('authors removal of a tab without disturbing the remaining text', () => {
    const bytes = document(tabbed('<w:r><w:t>A</w:t></w:r><w:r><w:tab/></w:r><w:r><w:tab/></w:r><w:r><w:t>B</w:t></w:r>'))
    const baseline = importWordFidelity(bytes) as unknown as Model
    expect(inlineTypes(baseline)).toEqual(['text', 'wordTab', 'wordTab', 'text'])
    const next = clone(baseline)
    firstParagraph(next).content = firstParagraph(next).content!.filter((_, index) => index !== 1)
    const output = exportWordFidelity(bytes, baseline as never, next as never)
    expect((body(output).match(/<w:tab\/>/g) || []).length).toBe(1)
    expect(inlineTypes(importWordFidelity(output) as unknown as Model)).toEqual(['text', 'wordTab', 'text'])
  })

  it('authors relocation of a tab within the paragraph', () => {
    const bytes = document(tabbed('<w:r><w:t>A</w:t></w:r><w:r><w:tab/></w:r><w:r><w:t>B</w:t></w:r>'))
    const baseline = importWordFidelity(bytes) as unknown as Model
    const next = clone(baseline)
    firstParagraph(next).content = [{ type: 'wordTab' }, { type: 'text', text: 'AB' }]
    const output = exportWordFidelity(bytes, baseline as never, next as never)
    const xml = body(output)
    // The compiler may split text at source-run boundaries; the recaptured
    // token order is the authoritative proof of the relocation.
    expect(xml).toContain('<w:tab/>')
    const reparsed = importWordFidelity(output) as unknown as Model
    expect(inlineTypes(reparsed)).toEqual(['wordTab', 'text'])
    expect(firstParagraph(reparsed).content!.map(child => child.text ?? '').join('')).toBe('AB')
  })

  it('carries supported marks on the atom and authors combined text+format edits', () => {
    const bytes = document(tabbed('<w:r><w:t>A</w:t></w:r><w:r><w:rPr><w:b/></w:rPr><w:tab/></w:r><w:r><w:t>B</w:t></w:r>'))
    const baseline = importWordFidelity(bytes) as unknown as Model
    expect(firstParagraph(baseline).content![1].marks).toEqual([{ type: 'bold' }])
    const next = clone(baseline)
    firstParagraph(next).content![2] = { type: 'text', text: 'Bolder', marks: [{ type: 'italic' }] }
    const output = exportWordFidelity(bytes, baseline as never, next as never)
    const xml = body(output)
    expect(xml).toContain('<w:rPr><w:b/></w:rPr><w:tab/>')
    expect(xml).toContain('<w:i w:val="1"/>')
    const reparsed = importWordFidelity(output) as unknown as Model
    expect(firstParagraph(reparsed).content![1].marks).toEqual([{ type: 'bold' }])
  })

  it('authors a tab into a paragraph with no explicit stops via the proven default interval', () => {
    // No styles or settings part: the spec default interval (720 twips) is
    // proven, so a paragraph with no explicit stops advances on the default
    // grid and a tab may be authored.
    const bytes = document('<w:p><w:r><w:t>AB</w:t></w:r></w:p>')
    const baseline = importWordFidelity(bytes) as unknown as Model
    expect((baseline.attrs as { wordBodyTabDefaults?: Record<string, unknown> }).wordBodyTabDefaults)
      .toEqual({ version: 1, intervalTwips: 720, settingsChecksum: null, stylesChecksum: null })
    const next = clone(baseline)
    firstParagraph(next).content = [{ type: 'text', text: 'A' }, { type: 'wordTab' }, { type: 'text', text: 'B' }]
    const output = exportWordFidelity(bytes, baseline as never, next as never)
    expect((body(output).match(/<w:tab\/>/g) || []).length).toBe(1)
    expect(inlineTypes(importWordFidelity(output) as unknown as Model)).toEqual(['text', 'wordTab', 'text'])
  })

  it('now models a left stop mixed with a right stop in one paragraph', () => {
    const bytes = document(tabbed('<w:r><w:t>A</w:t></w:r><w:r><w:tab/></w:r><w:r><w:t>B</w:t></w:r>',
      '<w:pPr><w:tabs><w:tab w:val="left" w:pos="1440"/><w:tab w:val="right" w:pos="9360"/></w:tabs></w:pPr>'))
    const model = importWordFidelity(bytes) as unknown as Model
    expect(model.content![0].type).toBe('paragraph')
    expect(inlineTypes(model)).toEqual(['text', 'wordTab', 'text'])
    expect(model.content![0].attrs?.wordParagraphFormat).toEqual({ version: 1,
      tabs: [{ position: 1440, alignment: 'left' }, { position: 9360, alignment: 'right' }] })
    expect(exportWordFidelity(bytes, model as never, model as never)).toEqual(bytes)
  })

  it('keeps tab-stop-only paragraphs without tab characters editable exactly as before', () => {
    const bytes = document(tabbed('<w:r><w:t>Plain</w:t></w:r>'))
    const model = importWordFidelity(bytes) as unknown as Model
    expect(model.content![0].type).toBe('paragraph')
    expect(inlineTypes(model)).toEqual(['text'])
    expect(exportWordFidelity(bytes, model as never, model as never)).toEqual(bytes)
  })

  it('does not accept private-use or literal-tab text as the captured tab node kind', () => {
    const bytes = document(tabbed('<w:r><w:t>A</w:t></w:r><w:r><w:tab/></w:r><w:r><w:t>B</w:t></w:r>'))
    for (const fake of ['\uE000', '\t']) {
      const forged = clone(importWordFidelity(bytes))
      firstParagraph(forged).content![1] = { ...firstParagraph(forged).content![1], type: 'text', text: fake }
      const next = clone(forged)
      firstParagraph(next).content![0].text = 'Changed'
      expect(() => exportWordFidelity(bytes, forged as never, next as never)).toThrow()
    }
  })

  it('keeps literal tab characters in run text as unsupported controls', () => {
    const bytes = document('<w:p><w:r><w:t>A\tB</w:t></w:r></w:p>')
    const model = importWordFidelity(bytes) as unknown as Model
    expect(inlineTypes(model)).toEqual(['text'])
    const next = clone(model)
    firstParagraph(next).content![0].text = 'A\tBC'
    expect(() => exportWordFidelity(bytes, model as never, next as never)).toThrow(/unsupported controls/i)
  })

  it('inherits proven explicit stops from docDefaults and the paragraph style chain', () => {
    const runs = '<w:r><w:t>A</w:t></w:r><w:r><w:tab/></w:r><w:r><w:t>B</w:t></w:r>'
    // docDefaults stops are inherited by every paragraph; a direct stop
    // overrides an inherited one by position.
    const docDefaults = document(tabbed(runs), NS, 'w',
      linkedStyles(`<w:docDefaults><w:pPrDefault><w:pPr><w:tabs><w:tab w:val="left" w:pos="720"/></w:tabs></w:pPr></w:pPrDefault></w:docDefaults>`))
    const docModel = importWordFidelity(docDefaults) as unknown as Model
    expect(docModel.content![0].type).toBe('paragraph')
    expect(inlineTypes(docModel)).toEqual(['text', 'wordTab', 'text'])
    expect((docModel.content![0].attrs?.wordStyleDisplay as { bodyTabs?: unknown }).bodyTabs).toEqual({
      version: 1, stylesChecksum: (docModel.attrs as { wordStyles: { checksum: string } }).wordStyles.checksum,
      paragraphStyleId: null, inheritedStops: [{ position: 720, alignment: 'left' }] })
    expect(exportWordFidelity(docDefaults, docModel as never, docModel as never)).toEqual(docDefaults)

    // A referenced paragraph style contributes its own stops merged with its
    // basedOn chain root-to-leaf.
    const styled = document(tabbed(runs, '<w:pPr><w:pStyle w:val="Body"/></w:pPr>'), NS, 'w',
      linkedStyles('<w:style w:type="paragraph" w:styleId="Base"><w:pPr><w:tabs><w:tab w:val="left" w:pos="720"/></w:tabs></w:pPr></w:style>' +
        '<w:style w:type="paragraph" w:styleId="Body"><w:basedOn w:val="Base"/><w:pPr><w:tabs><w:tab w:val="right" w:pos="9000"/></w:tabs></w:pPr></w:style>'))
    const styledModel = importWordFidelity(styled) as unknown as Model
    expect(styledModel.content![0].type).toBe('paragraph')
    expect(((styledModel.content![0].attrs?.wordStyleDisplay as { bodyTabs: { inheritedStops: unknown } }).bodyTabs).inheritedStops)
      .toEqual([{ position: 720, alignment: 'left' }, { position: 9000, alignment: 'right' }])
    expect(exportWordFidelity(styled, styledModel as never, styledModel as never)).toEqual(styled)
    // Character styles never contribute paragraph stops: still modeled.
    const character = document(tabbed(runs), NS, 'w',
      linkedStyles('<w:style w:type="character" w:styleId="Em"><w:rPr><w:i/></w:rPr></w:style>'))
    expect((importWordFidelity(character) as unknown as Model).content![0].type).toBe('paragraph')
  })

  it('refuses unprovable or unsafe inherited stop chains instead of widening', () => {
    const runs = '<w:r><w:t>A</w:t></w:r><w:r><w:tab/></w:r><w:r><w:t>B</w:t></w:r>'
    const styled = (inner: string, styleId = 'S') => document(tabbed(runs, `<w:pPr><w:pStyle w:val="${styleId}"/></w:pPr>`), NS, 'w', linkedStyles(inner))
    const cases = [
      // An inherited patterned bar is unsupported (a decimal stop
      // is a semantic token now; see the decimal-interval suite).
      styled('<w:style w:type="paragraph" w:styleId="S"><w:pPr><w:tabs><w:tab w:val="bar" w:pos="720" w:leader="heavy"/></w:tabs></w:pPr></w:style>'),
      // Inherited numbering shadows the stop set.
      styled('<w:style w:type="paragraph" w:styleId="S"><w:pPr><w:numPr><w:ilvl w:val="0"/><w:numId w:val="1"/></w:numPr><w:tabs><w:tab w:val="left" w:pos="720"/></w:tabs></w:pPr></w:style>'),
      // Inherited outline level / indent / bidi / alignment refuse.
      styled('<w:style w:type="paragraph" w:styleId="S"><w:pPr><w:outlineLvl w:val="0"/><w:tabs><w:tab w:val="left" w:pos="720"/></w:tabs></w:pPr></w:style>'),
      styled('<w:style w:type="paragraph" w:styleId="S"><w:pPr><w:ind w:left="360"/><w:tabs><w:tab w:val="left" w:pos="720"/></w:tabs></w:pPr></w:style>'),
      styled('<w:style w:type="paragraph" w:styleId="S"><w:pPr><w:bidi/><w:tabs><w:tab w:val="left" w:pos="720"/></w:tabs></w:pPr></w:style>'),
      styled('<w:style w:type="paragraph" w:styleId="S"><w:pPr><w:jc w:val="center"/><w:tabs><w:tab w:val="left" w:pos="720"/></w:tabs></w:pPr></w:style>'),
      // A non-paragraph or missing referenced style refuses.
      styled('<w:style w:type="character" w:styleId="S"><w:rPr><w:i/></w:rPr></w:style>'),
      styled('<w:style w:type="paragraph" w:styleId="Other"><w:pPr><w:tabs><w:tab w:val="left" w:pos="720"/></w:tabs></w:pPr></w:style>'),
      // A duplicate/foreign inherited layer stop refuses.
      styled('<w:style w:type="paragraph" w:styleId="S"><w:pPr><w:tabs><w:tab w:val="left" w:pos="720"/><w:tab w:val="left" w:pos="720"/></w:tabs></w:pPr></w:style>')
    ]
    for (const bytes of cases) {
      const model = importWordFidelity(bytes) as unknown as Model
      expect(model.content![0].type).toBe('wordPreservedBlock')
      expect(exportWordFidelity(bytes, model as never, model as never)).toEqual(bytes)
    }
  })

  it('refuses unknown leaders, patterned bars, unsafe styles, numbering, bidi and nonzero indents', () => {
    const runs = '<w:r><w:t>A</w:t></w:r><w:r><w:tab/></w:r><w:r><w:t>B</w:t></w:r>'
    const cases = [
      tabbed(runs, '<w:pPr><w:tabs><w:tab w:val="left" w:pos="1440" w:leader="unproven"/></w:tabs></w:pPr>'),
      tabbed(runs, '<w:pPr><w:tabs><w:tab w:val="bar" w:pos="1440" w:leader="heavy"/></w:tabs></w:pPr>'),
      tabbed(runs, '<w:pPr><w:pStyle w:val="Heading1"/><w:tabs><w:tab w:val="left" w:pos="1440"/></w:tabs></w:pPr>'),
      tabbed(runs, '<w:pPr><w:numPr><w:ilvl w:val="0"/><w:numId w:val="3"/></w:numPr><w:tabs><w:tab w:val="left" w:pos="1440"/></w:tabs></w:pPr>'),
      tabbed(runs, '<w:pPr><w:bidi/><w:tabs><w:tab w:val="left" w:pos="1440"/></w:tabs></w:pPr>'),
      tabbed(runs, '<w:pPr><w:ind w:left="720"/><w:tabs><w:tab w:val="left" w:pos="1440"/></w:tabs></w:pPr>'),
      tabbed(runs, '<w:pPr><w:ind w:firstLine="360"/><w:tabs><w:tab w:val="left" w:pos="1440"/></w:tabs></w:pPr>')
    ]
    for (const paragraph of cases) {
      const bytes = document(paragraph)
      const model = importWordFidelity(bytes) as unknown as Model
      expect(model.content![0].type).toBe('wordPreservedBlock')
      expect(exportWordFidelity(bytes, model as never, model as never)).toEqual(bytes)
    }
  })

  it('models a tab paragraph with no explicit stops on the proven default interval', () => {
    const runs = '<w:r><w:t>A</w:t></w:r><w:r><w:tab/></w:r><w:r><w:t>B</w:t></w:r>'
    // An empty direct stop set, no direct stop set, and a clear-only set that
    // removes no inherited stop all advance on the proven spec default grid.
    const cases = [
      tabbed(runs, '<w:pPr><w:tabs/></w:pPr>'),
      tabbed(runs, ''),
      tabbed(runs, '<w:pPr><w:tabs><w:tab w:val="clear" w:pos="1440"/></w:tabs></w:pPr>')
    ]
    for (const paragraph of cases) {
      const bytes = document(paragraph)
      const model = importWordFidelity(bytes) as unknown as Model
      expect(model.content![0].type).toBe('paragraph')
      expect(inlineTypes(model)).toEqual(['text', 'wordTab', 'text'])
      expect((model.attrs as { wordBodyTabDefaults?: unknown }).wordBodyTabDefaults)
        .toEqual({ version: 1, intervalTwips: 720, settingsChecksum: null, stylesChecksum: null })
      expect(exportWordFidelity(bytes, model as never, model as never)).toEqual(bytes)
    }
  })

  it('models a hyphen leader on a left stop as paragraph metadata (positive regression)', () => {
    const runs = '<w:r><w:t>A</w:t></w:r><w:r><w:tab/></w:r><w:r><w:t>B</w:t></w:r>'
    const bytes = document(tabbed(runs, '<w:pPr><w:tabs><w:tab w:val="left" w:pos="1440" w:leader="hyphen"/></w:tabs></w:pPr>'))
    const model = importWordFidelity(bytes) as unknown as Model
    expect(model.content![0].type).toBe('paragraph')
    expect(model.content![0].attrs?.wordParagraphFormat).toEqual({ version: 1,
      tabs: [{ position: 1440, alignment: 'left', leader: 'hyphen' }] })
    expect(exportWordFidelity(bytes, model as never, model as never)).toEqual(bytes)
  })

  it('refuses malformed or foreign tab payloads instead of flattening them', () => {
    const cases = [
      '<w:r><w:t>A</w:t></w:r><w:r><w:tab w:val="left"/></w:r>',
      '<w:r><w:t>A</w:t></w:r><w:r><w:tab><w:rtl/></w:tab></w:r>',
      '<w:r><w:t>A</w:t></w:r><w:r><x:tab xmlns:x="http://example.com/foreign"/></w:r>',
      '<w:r><w:t>A</w:t></w:r><w:ins w:author="A"><w:r><w:tab/></w:r></w:ins>'
    ]
    for (const runs of cases) {
      const bytes = document(tabbed(runs))
      const model = importWordFidelity(bytes) as unknown as Model
      expect(model.content![0].type).toBe('wordPreservedBlock')
      expect(exportWordFidelity(bytes, model as never, model as never)).toEqual(bytes)
    }
  })

  it('refuses tab characters mixed with inline page breaks in one paragraph', () => {
    const bytes = document(tabbed('<w:r><w:t>A</w:t></w:r><w:r><w:tab/></w:r><w:r><w:br w:type="page"/></w:r><w:r><w:t>B</w:t></w:r>'))
    const model = importWordFidelity(bytes) as unknown as Model
    expect(model.content![0].type).toBe('wordPreservedBlock')
    expect(exportWordFidelity(bytes, model as never, model as never)).toEqual(bytes)
  })

  it('keeps table cell paragraphs with tabs source-preserved and export-protected', () => {
    const bytes = document('<w:tbl><w:tr><w:tc>' + tabbed('<w:r><w:t>Cell</w:t></w:r><w:r><w:tab/></w:r>') + '</w:tc></w:tr></w:tbl>')
    const model = importWordFidelity(bytes) as unknown as Model
    expect(model.content![0].type).toBe('wordPreservedBlock')
    expect(exportWordFidelity(bytes, model as never, model as never)).toEqual(bytes)

    const plain = document('<w:tbl><w:tr><w:tc><w:p><w:r><w:t>Cell</w:t></w:r></w:p></w:tc></w:tr></w:tbl>')
    const table = importWordFidelity(plain) as unknown as Model
    expect(table.content![0].type).toBe('table')
    const tampered = clone(table)
    const cellParagraph = tampered.content![0].content![0].content![0].content![0]
    cellParagraph.content = [...(cellParagraph.content ?? []), { type: 'wordTab' }]
    expect(() => exportWordFidelity(plain, table as never, tampered as never)).toThrow()
  })

  it('resolves the Strict namespace and alternate prefixes for tab import and edit', () => {
    const strict = document(tabbed('<w:r><w:t>A</w:t></w:r><w:r><w:tab/></w:r><w:r><w:t>B</w:t></w:r>'), STRICT_NS)
    const strictModel = importWordFidelity(strict) as unknown as Model
    expect(inlineTypes(strictModel)).toEqual(['text', 'wordTab', 'text'])
    const strictEdit = clone(strictModel)
    firstParagraph(strictEdit).content![0].text = 'Changed'
    const strictOut = body(exportWordFidelity(strict, strictModel as never, strictEdit as never))
    expect(strictOut).toContain(STRICT_NS)
    expect(strictOut).toContain('<w:tab/>')

    const alternate = document(
      '<wx:p><wx:pPr><wx:tabs><wx:tab wx:val="left" wx:pos="1440"/></wx:tabs></wx:pPr>' +
      '<wx:r><wx:t>A</wx:t></wx:r><wx:r><wx:tab/></wx:r><wx:r><wx:t>B</wx:t></wx:r></wx:p>', NS, 'wx')
    const altModel = importWordFidelity(alternate) as unknown as Model
    expect(inlineTypes(altModel)).toEqual(['text', 'wordTab', 'text'])
    const altEdit = clone(altModel)
    firstParagraph(altEdit).content![2].text = 'C'
    const altOutBytes = exportWordFidelity(alternate, altModel as never, altEdit as never)
    expect(body(altOutBytes)).toContain('<wx:p')
    expect(inlineTypes(importWordFidelity(altOutBytes) as unknown as Model)).toEqual(['text', 'wordTab', 'text'])
  })
})

describe('canonical DOCX export of authored word tabs', () => {
  const tabParagraph = (attrs: Record<string, unknown>, content: Model['content']) =>
    ({ type: 'paragraph', attrs, content })
  const format = { version: 1, tabs: [{ position: 1440, alignment: 'left' }] }

  it('renders wordTab atoms with preserved marks and explicit stops, recaptured on reopen', async () => {
    const model = { type: 'doc', content: [tabParagraph({ wordParagraphFormat: format },
      [{ type: 'text', text: 'A' }, { type: 'wordTab', marks: [{ type: 'bold' }] }, { type: 'text', text: 'B' }])] }
    const output = await exportCanonicalDocx(model as never)
    const xml = body(output)
    expect(xml).toContain('<w:tab/>')
    expect(xml).toContain('w:pos="1440"')
    const reparsed = importWordFidelity(output) as unknown as Model
    expect(reparsed.content![0].type).toBe('paragraph')
    expect(inlineTypes(reparsed)).toEqual(['text', 'wordTab', 'text'])
    expect(firstParagraph(reparsed).content![1].marks).toEqual([{ type: 'bold' }])
    expect((reparsed.content![0].attrs?.wordParagraphFormat as { tabs?: unknown[] }).tabs)
      .toEqual([{ position: 1440, alignment: 'left' }])
  })

  it('refuses tab shapes that would lose claims on reopen', async () => {
    const content: Model['content'] = [{ type: 'text', text: 'A' }, { type: 'wordTab' }, { type: 'text', text: 'B' }]
    // No explicit stops: the advance would be a guessed default interval.
    await expect(exportCanonicalDocx({ type: 'doc', content: [tabParagraph({}, content)] } as never)).rejects.toThrow(/tab stops/)
    // Refused leaders and non-left/right/center stops stay unsupported. A
    // decimal stop is a supported semantic token for captured packages, but the
    // standalone writer has no captured source proof (and no verified host
    // profile) for one, so it stays outside this path.
    await expect(exportCanonicalDocx({ type: 'doc', content: [tabParagraph(
      { wordParagraphFormat: { version: 1, tabs: [{ position: 1440, alignment: 'left', leader: 'unproven' }] } }, content)] } as never)).rejects.toThrow(/tab stops|paragraph formatting/)
    await expect(exportCanonicalDocx({ type: 'doc', content: [tabParagraph(
      { wordParagraphFormat: { version: 1, tabs: [{ position: 1440, alignment: 'decimal' }] } }, content)] } as never)).rejects.toThrow(/tab stops/)
    await expect(exportCanonicalDocx({ type: 'doc', content: [tabParagraph(
      { wordParagraphFormat: { version: 1, tabs: [{ position: 1440, alignment: 'bar' }] } }, content)] } as never)).rejects.toThrow(/tab stops/)
    // A mixture carrying any unsupported kind stays refused even alongside
    // known left/right/center stops.
    await expect(exportCanonicalDocx({ type: 'doc', content: [tabParagraph(
      { wordParagraphFormat: { version: 1, tabs: [{ position: 1440, alignment: 'left' }, { position: 2880, alignment: 'decimal' }] } }, content)] } as never)).rejects.toThrow(/tab stops/)
    await expect(exportCanonicalDocx({ type: 'doc', content: [tabParagraph(
      { wordParagraphFormat: { version: 1, tabs: [{ position: 1440, alignment: 'left' }, { position: 2880, alignment: 'center' }, { position: 3600, alignment: 'clear', leader: 'dot' }] } }, content)] } as never)).rejects.toThrow(/tab stops/)
    // Duplicate, nonpositive and out-of-range positions stay refused.
    await expect(exportCanonicalDocx({ type: 'doc', content: [tabParagraph(
      { wordParagraphFormat: { version: 1, tabs: [{ position: 1440, alignment: 'left' }, { position: 1440, alignment: 'left' }] } }, content)] } as never)).rejects.toThrow(/tab stops|paragraph formatting/)
    await expect(exportCanonicalDocx({ type: 'doc', content: [tabParagraph(
      { wordParagraphFormat: { version: 1, tabs: [{ position: 0, alignment: 'left' }] } }, content)] } as never)).rejects.toThrow(/tab stops/)
    await expect(exportCanonicalDocx({ type: 'doc', content: [tabParagraph(
      { wordParagraphFormat: { version: 1, tabs: [{ position: 31681, alignment: 'left' }] } }, content)] } as never)).rejects.toThrow(/tab stops|paragraph formatting/)
    // Bidi and nonzero indents stay source-only.
    await expect(exportCanonicalDocx({ type: 'doc', content: [tabParagraph(
      { wordParagraphFormat: { ...format, bidi: true } }, content)] } as never)).rejects.toThrow(/bidi|indents/)
    await expect(exportCanonicalDocx({ type: 'doc', content: [tabParagraph(
      { wordParagraphFormat: { ...format, left: 720 } }, content)] } as never)).rejects.toThrow(/bidi|indents/)
    // Mixed inline-page-break combinations stay unsupported.
    await expect(exportCanonicalDocx({ type: 'doc', content: [tabParagraph({ wordParagraphFormat: format },
      [{ type: 'text', text: 'A' }, { type: 'wordTab' }, { type: 'inlinePageBreak' }])] } as never)).rejects.toThrow(/mix/)
    // Lists, tables and headings never carry authored tabs yet.
    await expect(exportCanonicalDocx({ type: 'doc', content: [{ type: 'bulletList', content: [{ type: 'listItem',
      content: [tabParagraph({ wordParagraphFormat: format }, content)] }] }] } as never)).rejects.toThrow(/ordinary body paragraphs/)
    await expect(exportCanonicalDocx({ type: 'doc', content: [{ type: 'table', content: [{ type: 'tableRow', content:
      [{ type: 'tableCell', content: [tabParagraph({ wordParagraphFormat: format }, content)] }] }] }] } as never)).rejects.toThrow(/ordinary body paragraphs/)
    await expect(exportCanonicalDocx({ type: 'doc', content: [{ type: 'heading', attrs: { level: 1, wordParagraphFormat: format },
      content }] } as never)).rejects.toThrow(/ordinary body paragraphs/)
  })
})
