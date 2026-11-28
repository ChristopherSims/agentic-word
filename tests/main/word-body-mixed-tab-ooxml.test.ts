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
const body = (bytes: Buffer) => readZipParts(bytes).find(part => part.name === 'word/document.xml')!.data.toString()
const MIXED_TABS = '<w:pPr><w:tabs><w:tab w:val="left" w:pos="1440"/><w:tab w:val="right" w:pos="4680"/><w:tab w:val="center" w:pos="9360"/></w:tabs></w:pPr>'
const MIXED_FORMAT = { version: 1,
  tabs: [{ position: 1440, alignment: 'left' }, { position: 4680, alignment: 'right' }, { position: 9360, alignment: 'center' }] }
const tabbed = (runs: string, pPr: string = MIXED_TABS) => `<w:p>${pPr}${runs}</w:p>`

interface Model { type: string; attrs?: Record<string, unknown>; text?: string; marks?: unknown[]; content?: Model[] }
const clone = (value: unknown): Model => structuredClone(value) as Model
const firstParagraph = (model: Model): Model => model.content![0]
const inlineTypes = (model: Model, block = 0) => (model.content![block].content ?? []).map(child => child.type)

describe('OOXML body tab paragraphs with proven explicit mixed left/right/center stops', () => {
  it('imports source tab characters as wordTab atoms with mixed stops modeled in any kind order', () => {
    const mixtures: Array<{ pPr: string; tabs: Array<{ position: number; alignment: string }> }> = [
      { pPr: MIXED_TABS, tabs: MIXED_FORMAT.tabs },
      { pPr: '<w:pPr><w:tabs><w:tab w:val="right" w:pos="1440"/><w:tab w:val="left" w:pos="2880"/></w:tabs></w:pPr>',
        tabs: [{ position: 1440, alignment: 'right' }, { position: 2880, alignment: 'left' }] },
      { pPr: '<w:pPr><w:tabs><w:tab w:val="center" w:pos="720"/><w:tab w:val="center" w:pos="2160"/><w:tab w:val="right" w:pos="9360"/></w:tabs></w:pPr>',
        tabs: [{ position: 720, alignment: 'center' }, { position: 2160, alignment: 'center' }, { position: 9360, alignment: 'right' }] },
      { pPr: '<w:pPr><w:tabs><w:tab w:val="right" w:pos="31680"/><w:tab w:val="center" w:pos="1440"/><w:tab w:val="left" w:pos="2880"/></w:tabs></w:pPr>',
        tabs: [{ position: 31680, alignment: 'right' }, { position: 1440, alignment: 'center' }, { position: 2880, alignment: 'left' }] }
    ]
    for (const mixture of mixtures) {
      const bytes = document(tabbed('<w:r><w:t>A</w:t></w:r><w:r><w:tab/></w:r><w:r><w:t>B</w:t></w:r>', mixture.pPr))
      const model = importWordFidelity(bytes) as unknown as Model
      expect(model.content![0].type).toBe('paragraph')
      expect(inlineTypes(model)).toEqual(['text', 'wordTab', 'text'])
      expect(model.content![0].attrs?.wordParagraphFormat).toEqual({ version: 1, tabs: mixture.tabs })
      expect(canonicalModelHTML(model as never)).toContain('<span data-word-tab="true">\t</span>')
      expect(exportWordFidelity(bytes, model as never, model as never)).toEqual(bytes)
    }
  })

  it('returns the exact original archive for unchanged mixed-tab paragraphs', () => {
    const bytes = document(tabbed('<w:r><w:rPr><w:b/></w:rPr><w:t>A</w:t></w:r><w:r><w:tab/></w:r><w:r><w:t>B</w:t></w:r>'))
    const model = importWordFidelity(bytes)
    expect(exportWordFidelity(bytes, model, model)).toEqual(bytes)
  })

  it('edits text around a tab preserving raw mixed stops, run properties and unrelated properties', () => {
    const bytes = document(tabbed('<w:r><w:rPr><w:sz w:val="26"/></w:rPr><w:t>Before</w:t></w:r>' +
      '<w:r><w:rPr><w:i/></w:rPr><w:tab/></w:r><w:r><w:t>After</w:t></w:r>',
      '<w:pPr><w:spacing w:after="240"/><w:tabs><w:tab w:val="center" w:pos="1440"/><w:tab w:val="left" w:pos="2880"/><w:tab w:val="right" w:pos="9360"/></w:tabs></w:pPr>'))
    const baseline = importWordFidelity(bytes) as unknown as Model
    expect(inlineTypes(baseline)).toEqual(['text', 'wordTab', 'text'])
    const next = clone(baseline)
    firstParagraph(next).content![0].text = 'Changed'
    const output = exportWordFidelity(bytes, baseline as never, next as never)
    const xml = body(output)
    expect(xml).toContain('<w:rPr><w:i/></w:rPr><w:tab/>')
    expect(xml).toContain('<w:tab w:val="center" w:pos="1440"/>')
    expect(xml).toContain('<w:tab w:val="left" w:pos="2880"/>')
    expect(xml).toContain('<w:tab w:val="right" w:pos="9360"/>')
    expect(xml).toContain('<w:spacing w:after="240"/>')
    expect(xml).toContain('Changed')
    const reparsed = importWordFidelity(output) as unknown as Model
    expect(inlineTypes(reparsed)).toEqual(['text', 'wordTab', 'text'])
    expect(firstParagraph(reparsed).content![1].marks).toEqual([{ type: 'italic' }])
    expect(reparsed.content![0].attrs?.wordParagraphFormat).toEqual({ version: 1, after: 240,
      tabs: [{ position: 1440, alignment: 'center' }, { position: 2880, alignment: 'left' }, { position: 9360, alignment: 'right' }] })
  })

  it('authors insertion and removal of tabs in a proven mixed-tab paragraph', () => {
    const bytes = document(tabbed('<w:r><w:t>A</w:t></w:r><w:r><w:tab/></w:r><w:r><w:t>B</w:t></w:r>'))
    const baseline = importWordFidelity(bytes) as unknown as Model
    const grown = clone(baseline)
    firstParagraph(grown).content = [
      { type: 'text', text: 'A' }, { type: 'wordTab' }, { type: 'wordTab' }, { type: 'text', text: 'B' }]
    const inserted = exportWordFidelity(bytes, baseline as never, grown as never)
    expect((body(inserted).match(/<w:tab\/>/g) || []).length).toBe(2)
    expect(inlineTypes(importWordFidelity(inserted) as unknown as Model)).toEqual(['text', 'wordTab', 'wordTab', 'text'])

    const shrunk = clone(grown)
    firstParagraph(shrunk).content = firstParagraph(grown).content!.filter((_, index) => index !== 2)
    const removed = exportWordFidelity(inserted, grown as never, shrunk as never)
    expect((body(removed).match(/<w:tab\/>/g) || []).length).toBe(1)
    expect(inlineTypes(importWordFidelity(removed) as unknown as Model)).toEqual(['text', 'wordTab', 'text'])
  })

  it('authors relocation of a tab within a mixed-tab paragraph', () => {
    const bytes = document(tabbed('<w:r><w:t>A</w:t></w:r><w:r><w:tab/></w:r><w:r><w:t>B</w:t></w:r>'))
    const baseline = importWordFidelity(bytes) as unknown as Model
    const next = clone(baseline)
    firstParagraph(next).content = [{ type: 'wordTab' }, { type: 'text', text: 'AB' }]
    const output = exportWordFidelity(bytes, baseline as never, next as never)
    const xml = body(output)
    expect(xml).toContain('<w:tab/>')
    expect(xml).toContain('<w:tab w:val="left" w:pos="1440"/>')
    const reparsed = importWordFidelity(output) as unknown as Model
    expect(inlineTypes(reparsed)).toEqual(['wordTab', 'text'])
    expect(firstParagraph(reparsed).content!.map(child => child.text ?? '').join('')).toBe('AB')
  })

  it('carries supported marks on mixed-tab atoms and authors combined edits', () => {
    const bytes = document(tabbed('<w:r><w:t>A</w:t></w:r><w:r><w:rPr><w:b/></w:rPr><w:tab/></w:r><w:r><w:t>B</w:t></w:r>'))
    const baseline = importWordFidelity(bytes) as unknown as Model
    expect(firstParagraph(baseline).content![1].marks).toEqual([{ type: 'bold' }])
    const next = clone(baseline)
    firstParagraph(next).content![2] = { type: 'text', text: 'Bolder', marks: [{ type: 'italic' }] }
    const output = exportWordFidelity(bytes, baseline as never, next as never)
    const xml = body(output)
    expect(xml).toContain('<w:rPr><w:b/></w:rPr><w:tab/>')
    expect(xml).toContain('<w:i w:val="1"/>')
    expect(firstParagraph(importWordFidelity(output) as unknown as Model).content![1].marks).toEqual([{ type: 'bold' }])
  })

  it('removes a mixed-stop paragraph\'s direct stops and lets its tab advance on the proven default grid', () => {
    const bytes = document(tabbed('<w:r><w:t>A</w:t></w:r><w:r><w:tab/></w:r><w:r><w:t>B</w:t></w:r>'))
    const baseline = importWordFidelity(bytes) as unknown as Model
    const next = clone(baseline)
    delete (firstParagraph(next).attrs!.wordParagraphFormat as { tabs?: unknown }).tabs
    const output = exportWordFidelity(bytes, baseline as never, next as never)
    // The custom targets are gone from the candidate source, but the tab still
    // advances provably on Word's default interval grid.
    expect(body(output)).not.toContain('<w:tabs>')
    const reopened = importWordFidelity(output) as unknown as Model
    expect(reopened.content![0].type).toBe('paragraph')
    expect(inlineTypes(reopened)).toEqual(['text', 'wordTab', 'text'])
    expect((reopened.content![0].attrs?.wordStyleDisplay as { bodyTabDefaults?: { intervalTwips?: number } } | undefined)
      ?.bodyTabDefaults?.intervalTwips).toBe(720)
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

  it('refuses unsupported kinds and malformed payloads inside mixed stop sets', () => {
    const runs = '<w:r><w:t>A</w:t></w:r><w:r><w:tab/></w:r><w:r><w:t>B</w:t></w:r>'
    const cases = [
      // Patterned bars, unproven clear leaders and absent-val stops refuse (a decimal stop
      // is a semantic token now; see the decimal-alignment suite).
      tabbed(runs, '<w:pPr><w:tabs><w:tab w:val="left" w:pos="1440"/><w:tab w:val="bar" w:pos="4680" w:leader="heavy"/></w:tabs></w:pPr>'),
      tabbed(runs, '<w:pPr><w:tabs><w:tab w:val="right" w:pos="4680"/><w:tab w:val="bar" w:pos="9360" w:leader="heavy"/></w:tabs></w:pPr>'),
      tabbed(runs, '<w:pPr><w:tabs><w:tab w:val="center" w:pos="1440"/><w:tab w:val="left" w:pos="2880"/><w:tab w:val="clear" w:pos="4680" w:leader="dot"/></w:tabs></w:pPr>'),
      tabbed(runs, '<w:pPr><w:tabs><w:tab w:val="left" w:pos="1440"/><w:tab w:pos="2880"/></w:tabs></w:pPr>'),
      // Other leaders, style chains, numbering, bidi and nonzero indents stay preserved.
      tabbed(runs, '<w:pPr><w:tabs><w:tab w:val="left" w:pos="1440"/><w:tab w:val="right" w:pos="4680" w:leader="unproven"/></w:tabs></w:pPr>'),
      tabbed(runs, '<w:pPr><w:pStyle w:val="Heading1"/><w:tabs><w:tab w:val="left" w:pos="1440"/><w:tab w:val="center" w:pos="4680"/></w:tabs></w:pPr>'),
      tabbed(runs, '<w:pPr><w:numPr><w:ilvl w:val="0"/><w:numId w:val="3"/></w:numPr><w:tabs><w:tab w:val="left" w:pos="1440"/><w:tab w:val="right" w:pos="4680"/></w:tabs></w:pPr>'),
      tabbed(runs, '<w:pPr><w:bidi/><w:tabs><w:tab w:val="left" w:pos="1440"/><w:tab w:val="center" w:pos="4680"/></w:tabs></w:pPr>'),
      tabbed(runs, '<w:pPr><w:ind w:left="720"/><w:tabs><w:tab w:val="left" w:pos="1440"/><w:tab w:val="right" w:pos="4680"/></w:tabs></w:pPr>'),
      tabbed(runs, '<w:pPr><w:ind w:hanging="360"/><w:tabs><w:tab w:val="left" w:pos="1440"/><w:tab w:val="center" w:pos="4680"/></w:tabs></w:pPr>'),
      // Duplicate, nonpositive and out-of-range positions stay unprovable.
      tabbed(runs, '<w:pPr><w:tabs><w:tab w:val="left" w:pos="4680"/><w:tab w:val="right" w:pos="4680"/></w:tabs></w:pPr>'),
      tabbed(runs, '<w:pPr><w:tabs><w:tab w:val="left" w:pos="0"/><w:tab w:val="center" w:pos="1440"/></w:tabs></w:pPr>'),
      tabbed(runs, '<w:pPr><w:tabs><w:tab w:val="left" w:pos="1440"/><w:tab w:val="right" w:pos="31681"/></w:tabs></w:pPr>'),
      // Malformed or foreign payloads refuse.
      tabbed('<w:r><w:t>A</w:t></w:r><w:r><w:tab w:val="left"/></w:r>'),
      tabbed('<w:r><w:t>A</w:t></w:r><w:r><w:tab><w:rtl/></w:tab></w:r>'),
      tabbed('<w:r><w:t>A</w:t></w:r><w:r><x:tab xmlns:x="http://example.com/foreign"/></w:r>')
    ]
    for (const paragraph of cases) {
      const bytes = document(paragraph)
      const model = importWordFidelity(bytes) as unknown as Model
      expect(model.content![0].type, paragraph).toBe('wordPreservedBlock')
      expect(exportWordFidelity(bytes, model as never, model as never)).toEqual(bytes)
    }
  })

  it('models a hyphen leader inside a mixed stop set as paragraph metadata (positive regression)', () => {
    const runs = '<w:r><w:t>A</w:t></w:r><w:r><w:tab/></w:r><w:r><w:t>B</w:t></w:r>'
    const bytes = document(tabbed(runs, '<w:pPr><w:tabs><w:tab w:val="left" w:pos="1440"/><w:tab w:val="right" w:pos="4680" w:leader="hyphen"/></w:tabs></w:pPr>'))
    const model = importWordFidelity(bytes) as unknown as Model
    expect(model.content![0].type).toBe('paragraph')
    expect(model.content![0].attrs?.wordParagraphFormat).toEqual({ version: 1,
      tabs: [{ position: 1440, alignment: 'left' }, { position: 4680, alignment: 'right', leader: 'hyphen' }] })
    expect(exportWordFidelity(bytes, model as never, model as never)).toEqual(bytes)
  })

  it('inherits proven mixed stops from docDefaults and does not let an unrelated style poison the chain', () => {
    const paragraph = tabbed('<w:r><w:t>A</w:t></w:r><w:r><w:tab/></w:r><w:r><w:t>B</w:t></w:r>')
    const docDefaults = document(paragraph, NS, 'w',
      linkedStyles(`<w:docDefaults><w:pPrDefault><w:pPr><w:tabs><w:tab w:val="left" w:pos="720"/></w:tabs></w:pPr></w:pPrDefault></w:docDefaults>`))
    const defaultsModel = importWordFidelity(docDefaults) as unknown as Model
    expect(defaultsModel.content![0].type).toBe('paragraph')
    expect((defaultsModel.content![0].attrs?.wordStyleDisplay as { bodyTabs: { inheritedStops: unknown } }).bodyTabs.inheritedStops)
      .toEqual([{ position: 720, alignment: 'left' }])
    expect(exportWordFidelity(docDefaults, defaultsModel as never, defaultsModel as never)).toEqual(docDefaults)
    // An unreferenced style never contributes stops: the direct stops alone
    // stay modeled and the exact archive is preserved.
    const styled = document(paragraph, NS, 'w',
      linkedStyles(`<w:style w:type="paragraph" w:styleId="Normal"><w:pPr><w:tabs><w:tab w:val="center" w:pos="720"/></w:tabs></w:pPr></w:style>`))
    const styledModel = importWordFidelity(styled) as unknown as Model
    expect(styledModel.content![0].type).toBe('paragraph')
    expect((styledModel.content![0].attrs?.wordStyleDisplay as { bodyTabs?: { inheritedStops?: unknown } } | undefined)?.bodyTabs?.inheritedStops ?? [])
      .toEqual([])
    expect(exportWordFidelity(styled, styledModel as never, styledModel as never)).toEqual(styled)
    // Character styles never contribute paragraph stops: still modeled.
    const character = document(paragraph, NS, 'w',
      linkedStyles(`<w:style w:type="character" w:styleId="Em"><w:rPr><w:i/></w:rPr></w:style>`))
    expect((importWordFidelity(character) as unknown as Model).content![0].type).toBe('paragraph')
  })

  it('refuses tab characters mixed with inline page breaks in one mixed-tab paragraph', () => {
    const bytes = document(tabbed('<w:r><w:t>A</w:t></w:r><w:r><w:tab/></w:r><w:r><w:br w:type="page"/></w:r><w:r><w:t>B</w:t></w:r>'))
    const model = importWordFidelity(bytes) as unknown as Model
    expect(model.content![0].type).toBe('wordPreservedBlock')
    expect(exportWordFidelity(bytes, model as never, model as never)).toEqual(bytes)
  })

  it('keeps table cell paragraphs with mixed stops source-preserved and export-protected', () => {
    const bytes = document('<w:tbl><w:tr><w:tc>' + tabbed('<w:r><w:t>Cell</w:t></w:r><w:r><w:tab/></w:r>') + '</w:tc></w:tr></w:tbl>')
    const model = importWordFidelity(bytes) as unknown as Model
    expect(model.content![0].type).toBe('wordPreservedBlock')
    expect(exportWordFidelity(bytes, model as never, model as never)).toEqual(bytes)
  })

  it('resolves the Strict namespace and alternate prefixes for mixed-tab import and edit', () => {
    const strict = document(tabbed('<w:r><w:t>A</w:t></w:r><w:r><w:tab/></w:r><w:r><w:t>B</w:t></w:r>'), STRICT_NS)
    const strictModel = importWordFidelity(strict) as unknown as Model
    expect(inlineTypes(strictModel)).toEqual(['text', 'wordTab', 'text'])
    const strictEdit = clone(strictModel)
    firstParagraph(strictEdit).content![0].text = 'Changed'
    const strictOut = body(exportWordFidelity(strict, strictModel as never, strictEdit as never))
    expect(strictOut).toContain(STRICT_NS)
    expect(strictOut).toContain('<w:tab/>')

    const alternate = document(
      '<wx:p><wx:pPr><wx:tabs><wx:tab wx:val="right" wx:pos="1440"/><wx:tab wx:val="left" wx:pos="2880"/><wx:tab wx:val="center" wx:pos="4680"/></wx:tabs></wx:pPr>' +
      '<wx:r><wx:t>A</wx:t></wx:r><wx:r><wx:tab/></wx:r><wx:r><wx:t>B</wx:t></wx:r></wx:p>', NS, 'wx')
    const altModel = importWordFidelity(alternate) as unknown as Model
    expect(inlineTypes(altModel)).toEqual(['text', 'wordTab', 'text'])
    const altEdit = clone(altModel)
    firstParagraph(altEdit).content![2].text = 'C'
    const altOutBytes = exportWordFidelity(alternate, altModel as never, altEdit as never)
    expect(body(altOutBytes)).toContain('<wx:p')
    expect(inlineTypes(importWordFidelity(altOutBytes) as unknown as Model)).toEqual(['text', 'wordTab', 'text'])
  })

  it('keeps uniform left-only, right-only and center-only paragraphs behaving exactly as before', () => {
    for (const alignment of ['left', 'right', 'center']) {
      const bytes = document(tabbed('<w:r><w:t>A</w:t></w:r><w:r><w:tab/></w:r><w:r><w:t>B</w:t></w:r>',
        `<w:pPr><w:tabs><w:tab w:val="${alignment}" w:pos="1440"/><w:tab w:val="${alignment}" w:pos="2880"/></w:tabs></w:pPr>`))
      const model = importWordFidelity(bytes) as unknown as Model
      expect(model.content![0].type).toBe('paragraph')
      expect(inlineTypes(model)).toEqual(['text', 'wordTab', 'text'])
      expect(model.content![0].attrs?.wordParagraphFormat).toEqual({ version: 1,
        tabs: [{ position: 1440, alignment }, { position: 2880, alignment }] })
      expect(exportWordFidelity(bytes, model as never, model as never)).toEqual(bytes)
    }
  })
})

describe('canonical DOCX export of authored mixed left/right/center word tabs', () => {
  const tabParagraph = (attrs: Record<string, unknown>, content: Model['content']) =>
    ({ type: 'paragraph', attrs, content })

  it('renders wordTab atoms with mixed stops in several kind orders, recaptured on reopen', async () => {
    const formats = [
      MIXED_FORMAT,
      { version: 1, tabs: [{ position: 9360, alignment: 'center' }, { position: 1440, alignment: 'left' }] },
      { version: 1, tabs: [{ position: 720, alignment: 'right' }, { position: 2160, alignment: 'right' }, { position: 4680, alignment: 'left' }, { position: 9360, alignment: 'center' }] }
    ]
    for (const format of formats) {
      const model = { type: 'doc', content: [tabParagraph({ wordParagraphFormat: format },
        [{ type: 'text', text: 'A' }, { type: 'wordTab', marks: [{ type: 'bold' }] }, { type: 'text', text: 'B' }])] }
      const output = await exportCanonicalDocx(model as never)
      const xml = body(output)
      expect(xml).toContain('<w:tab/>')
      for (const tab of format.tabs) {
        expect(xml).toContain(`w:val="${tab.alignment}"`)
        expect(xml).toContain(`w:pos="${tab.position}"`)
      }
      const reparsed = importWordFidelity(output) as unknown as Model
      expect(reparsed.content![0].type).toBe('paragraph')
      expect(inlineTypes(reparsed)).toEqual(['text', 'wordTab', 'text'])
      expect(firstParagraph(reparsed).content![1].marks).toEqual([{ type: 'bold' }])
      expect((reparsed.content![0].attrs?.wordParagraphFormat as { tabs?: unknown[] }).tabs)
        .toEqual(format.tabs)
    }
  })

  it('refuses invalid stop positions, duplicates and unsupported kinds in mixtures', async () => {
    const content: Model['content'] = [{ type: 'text', text: 'A' }, { type: 'wordTab' }, { type: 'text', text: 'B' }]
    // Bar poisons any mixture, and a decimal stop stays outside the standalone
    // writer (no captured source proof, no verified host profile).
    for (const alignment of ['decimal', 'bar']) {
      await expect(exportCanonicalDocx({ type: 'doc', content: [tabParagraph(
        { wordParagraphFormat: { version: 1, tabs: [{ position: 1440, alignment: 'left' }, { position: 4680, alignment }] } },
        content)] } as never)).rejects.toThrow(/tab stops/)
    }
    // Leaders stay unsupported.
    await expect(exportCanonicalDocx({ type: 'doc', content: [tabParagraph(
      { wordParagraphFormat: { version: 1, tabs: [{ position: 1440, alignment: 'left' }, { position: 4680, alignment: 'right', leader: 'unproven' }] } },
      content)] } as never)).rejects.toThrow(/tab stops|paragraph formatting/)
    // Nonpositive, fractional and out-of-range positions stay refused.
    await expect(exportCanonicalDocx({ type: 'doc', content: [tabParagraph(
      { wordParagraphFormat: { version: 1, tabs: [{ position: 0, alignment: 'left' }] } }, content)] } as never)).rejects.toThrow(/tab stops/)
    await expect(exportCanonicalDocx({ type: 'doc', content: [tabParagraph(
      { wordParagraphFormat: { version: 1, tabs: [{ position: 31681, alignment: 'right' }] } }, content)] } as never)).rejects.toThrow(/tab stops|paragraph formatting/)
    await expect(exportCanonicalDocx({ type: 'doc', content: [tabParagraph(
      { wordParagraphFormat: { version: 1, tabs: [{ position: 1440.5, alignment: 'center' }] } }, content)] } as never)).rejects.toThrow(/tab stops|paragraph formatting/)
    // Duplicate positions stay refused.
    await expect(exportCanonicalDocx({ type: 'doc', content: [tabParagraph(
      { wordParagraphFormat: { version: 1, tabs: [{ position: 1440, alignment: 'left' }, { position: 1440, alignment: 'right' }] } },
      content)] } as never)).rejects.toThrow(/tab stops|paragraph formatting/)
    // Bidi, nonzero indents, named styles and non-ordinary contexts stay refused.
    await expect(exportCanonicalDocx({ type: 'doc', content: [tabParagraph(
      { wordParagraphFormat: { ...MIXED_FORMAT, bidi: true } }, content)] } as never)).rejects.toThrow(/bidi|indents/)
    await expect(exportCanonicalDocx({ type: 'doc', content: [tabParagraph(
      { wordParagraphFormat: { ...MIXED_FORMAT, firstLine: 360 } }, content)] } as never)).rejects.toThrow(/bidi|indents/)
    await expect(exportCanonicalDocx({ type: 'doc', content: [tabParagraph(
      { wordParagraphFormat: MIXED_FORMAT, styleId: 'Heading1' }, content)] } as never)).rejects.toThrow(/named style/)
    await expect(exportCanonicalDocx({ type: 'doc', content: [{ type: 'bulletList', content: [{ type: 'listItem',
      content: [tabParagraph({ wordParagraphFormat: MIXED_FORMAT }, content)] }] }] } as never)).rejects.toThrow(/ordinary body paragraphs/)
    await expect(exportCanonicalDocx({ type: 'doc', content: [{ type: 'table', content: [{ type: 'tableRow', content:
      [{ type: 'tableCell', content: [tabParagraph({ wordParagraphFormat: MIXED_FORMAT }, content)] }] }] }] } as never)).rejects.toThrow(/ordinary body paragraphs/)
    await expect(exportCanonicalDocx({ type: 'doc', content: [tabParagraph({ wordParagraphFormat: MIXED_FORMAT },
      [{ type: 'text', text: 'A' }, { type: 'wordTab' }, { type: 'inlinePageBreak' }])] } as never)).rejects.toThrow(/mix/)
  })
})
