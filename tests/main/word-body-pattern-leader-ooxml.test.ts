import { describe, expect, it } from 'vitest'
import { readZipParts, writeZipParts } from '../../src/main/ooxml-zip'
import { importWordFidelity, exportWordFidelity } from '../../src/main/word-fidelity'
import { exportCanonicalDocx } from '../../src/main/ooxml/canonical-export'
import { LeaderType } from 'docx'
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
const HYPHEN_TABS = '<w:pPr><w:tabs><w:tab w:val="left" w:pos="1440"/><w:tab w:val="right" w:pos="4680" w:leader="hyphen"/><w:tab w:val="center" w:pos="9360" w:leader="none"/></w:tabs></w:pPr>'
const HYPHEN_FORMAT = { version: 1,
  tabs: [{ position: 1440, alignment: 'left' }, { position: 4680, alignment: 'right', leader: 'hyphen' },
    { position: 9360, alignment: 'center', leader: 'none' }] }
const tabbed = (runs: string, pPr: string = HYPHEN_TABS) => `<w:p>${pPr}${runs}</w:p>`
const RUNS = '<w:r><w:t>A</w:t></w:r><w:r><w:tab/></w:r><w:r><w:t>B</w:t></w:r>'

interface Model { type: string; attrs?: Record<string, unknown>; text?: string; marks?: unknown[]; content?: Model[] }
const clone = (value: unknown): Model => structuredClone(value) as Model
const firstParagraph = (model: Model): Model => model.content![0]
const inlineTypes = (model: Model, block = 0) => (model.content![block].content ?? []).map(child => child.type)

describe('OOXML body tab paragraphs with hyphen leaders on proven explicit stops', () => {
  it('imports hyphen leaders on left, right, center and mixed stops as metadata only', () => {
    const mixtures: Array<{ pPr: string; tabs: Array<Record<string, unknown>> }> = [
      { pPr: '<w:pPr><w:tabs><w:tab w:val="left" w:pos="1440" w:leader="hyphen"/></w:tabs></w:pPr>',
        tabs: [{ position: 1440, alignment: 'left', leader: 'hyphen' }] },
      { pPr: '<w:pPr><w:tabs><w:tab w:val="right" w:pos="4680" w:leader="hyphen"/></w:tabs></w:pPr>',
        tabs: [{ position: 4680, alignment: 'right', leader: 'hyphen' }] },
      { pPr: '<w:pPr><w:tabs><w:tab w:val="center" w:pos="9360" w:leader="hyphen"/></w:tabs></w:pPr>',
        tabs: [{ position: 9360, alignment: 'center', leader: 'hyphen' }] },
      // Hyphen leaders coexist with leaderless, explicit-none and dot stops in
      // any known-kind mixture, in source (unsorted) order.
      { pPr: HYPHEN_TABS, tabs: HYPHEN_FORMAT.tabs },
      { pPr: '<w:pPr><w:tabs><w:tab w:val="center" w:pos="31680" w:leader="hyphen"/><w:tab w:val="left" w:pos="720" w:leader="dot"/></w:tabs></w:pPr>',
        tabs: [{ position: 31680, alignment: 'center', leader: 'hyphen' }, { position: 720, alignment: 'left', leader: 'dot' }] },
      // Middle-dot leaders on every known alignment, and a mixture carrying
      // every known leader kind (hyphen/dot/middleDot/none) plus an absent one.
      { pPr: '<w:pPr><w:tabs><w:tab w:val="left" w:pos="1440" w:leader="middleDot"/></w:tabs></w:pPr>',
        tabs: [{ position: 1440, alignment: 'left', leader: 'middleDot' }] },
      { pPr: '<w:pPr><w:tabs><w:tab w:val="right" w:pos="4680" w:leader="middleDot"/></w:tabs></w:pPr>',
        tabs: [{ position: 4680, alignment: 'right', leader: 'middleDot' }] },
      { pPr: '<w:pPr><w:tabs><w:tab w:val="center" w:pos="9360" w:leader="middleDot"/></w:tabs></w:pPr>',
        tabs: [{ position: 9360, alignment: 'center', leader: 'middleDot' }] },
      { pPr: '<w:pPr><w:tabs><w:tab w:val="left" w:pos="720"/><w:tab w:val="right" w:pos="4680" w:leader="middleDot"/>' +
          '<w:tab w:val="center" w:pos="9360" w:leader="hyphen"/><w:tab w:val="left" w:pos="11520" w:leader="dot"/>' +
          '<w:tab w:val="right" w:pos="14400" w:leader="none"/></w:tabs></w:pPr>',
        tabs: [{ position: 720, alignment: 'left' }, { position: 4680, alignment: 'right', leader: 'middleDot' },
          { position: 9360, alignment: 'center', leader: 'hyphen' }, { position: 11520, alignment: 'left', leader: 'dot' },
          { position: 14400, alignment: 'right', leader: 'none' }] }
    ]
    for (const mixture of mixtures) {
      const bytes = document(tabbed(RUNS, mixture.pPr))
      const model = importWordFidelity(bytes) as unknown as Model
      expect(model.content![0].type).toBe('paragraph')
      expect(inlineTypes(model)).toEqual(['text', 'wordTab', 'text'])
      // The wordTab atom stays attributeless; the leader lives in paragraph
      // format metadata and never becomes canonical text.
      expect(firstParagraph(model).content![1]).toEqual({ type: 'wordTab' })
      expect(model.content![0].attrs?.wordParagraphFormat).toEqual({ version: 1, tabs: mixture.tabs })
      const html = canonicalModelHTML(model as never)
      expect(html).toContain('<span data-word-tab="true">\t</span>')
      expect(html).not.toContain('----')
      expect(exportWordFidelity(bytes, model as never, model as never)).toEqual(bytes)
    }
  })

  it('returns the exact original archive for unchanged hyphen-leader tab paragraphs', () => {
    const bytes = document(tabbed('<w:r><w:rPr><w:b/></w:rPr><w:t>A</w:t></w:r><w:r><w:tab/></w:r><w:r><w:t>B</w:t></w:r>'))
    const model = importWordFidelity(bytes)
    expect(exportWordFidelity(bytes, model, model)).toEqual(bytes)
  })

  it('returns the exact original archive for unchanged middleDot-leader tab paragraphs', () => {
    const bytes = document(tabbed(RUNS, '<w:pPr><w:tabs><w:tab w:val="left" w:pos="1440" w:leader="middleDot"/>' +
      '<w:tab w:val="right" w:pos="4680" w:leader="hyphen"/></w:tabs></w:pPr>'))
    const model = importWordFidelity(bytes) as unknown as Model
    expect(model.content![0].type).toBe('paragraph')
    expect(exportWordFidelity(bytes, model as never, model as never)).toEqual(bytes)
  })

  it('edits text and marks around a tab preserving raw hyphen-leader stops and run properties', () => {
    const bytes = document(tabbed('<w:r><w:rPr><w:sz w:val="26"/></w:rPr><w:t>Before</w:t></w:r>' +
      '<w:r><w:rPr><w:i/></w:rPr><w:tab/></w:r><w:r><w:t>After</w:t></w:r>',
      '<w:pPr><w:spacing w:after="240"/><w:tabs><w:tab w:val="left" w:pos="1440" w:leader="hyphen"/><w:tab w:val="right" w:pos="4680" w:leader="dot"/><w:tab w:val="center" w:pos="9360" w:leader="middleDot"/></w:tabs></w:pPr>'))
    const baseline = importWordFidelity(bytes) as unknown as Model
    expect(inlineTypes(baseline)).toEqual(['text', 'wordTab', 'text'])
    const next = clone(baseline)
    firstParagraph(next).content![0].text = 'Changed'
    firstParagraph(next).content![2] = { type: 'text', text: 'After', marks: [{ type: 'bold' }] }
    const output = exportWordFidelity(bytes, baseline as never, next as never)
    const xml = body(output)
    expect(xml).toContain('<w:tab w:val="left" w:pos="1440" w:leader="hyphen"/>')
    expect(xml).toContain('<w:tab w:val="right" w:pos="4680" w:leader="dot"/>')
    expect(xml).toContain('<w:tab w:val="center" w:pos="9360" w:leader="middleDot"/>')
    expect(xml).toContain('<w:rPr><w:i/></w:rPr><w:tab/>')
    expect(xml).toContain('<w:spacing w:after="240"/>')
    expect(xml).toContain('Changed')
    const reparsed = importWordFidelity(output) as unknown as Model
    expect(inlineTypes(reparsed)).toEqual(['text', 'wordTab', 'text'])
    expect(firstParagraph(reparsed).content![1].marks).toEqual([{ type: 'italic' }])
    expect(reparsed.content![0].attrs?.wordParagraphFormat).toEqual({ version: 1, after: 240,
      tabs: [{ position: 1440, alignment: 'left', leader: 'hyphen' }, { position: 4680, alignment: 'right', leader: 'dot' },
        { position: 9360, alignment: 'center', leader: 'middleDot' }] })
  })

  it('authors insertion, removal and relocation of tabs in a hyphen-leader paragraph', () => {
    const bytes = document(tabbed(RUNS))
    const baseline = importWordFidelity(bytes) as unknown as Model
    const grown = clone(baseline)
    firstParagraph(grown).content = [
      { type: 'text', text: 'A' }, { type: 'wordTab' }, { type: 'wordTab' }, { type: 'text', text: 'B' }]
    const inserted = exportWordFidelity(bytes, baseline as never, grown as never)
    expect((body(inserted).match(/<w:tab\/>/g) || []).length).toBe(2)
    expect(body(inserted)).toContain('w:leader="hyphen"')
    expect(inlineTypes(importWordFidelity(inserted) as unknown as Model)).toEqual(['text', 'wordTab', 'wordTab', 'text'])

    const shrunk = clone(grown)
    firstParagraph(shrunk).content = firstParagraph(grown).content!.filter((_, index) => index !== 2)
    const removed = exportWordFidelity(inserted, grown as never, shrunk as never)
    expect((body(removed).match(/<w:tab\/>/g) || []).length).toBe(1)
    expect(inlineTypes(importWordFidelity(removed) as unknown as Model)).toEqual(['text', 'wordTab', 'text'])

    const moved = clone(baseline)
    firstParagraph(moved).content = [{ type: 'wordTab' }, { type: 'text', text: 'AB' }]
    const relocated = exportWordFidelity(bytes, baseline as never, moved as never)
    expect(body(relocated)).toContain('<w:tab/>')
    expect(body(relocated)).toContain('<w:tab w:val="right" w:pos="4680" w:leader="hyphen"/>')
    expect(inlineTypes(importWordFidelity(relocated) as unknown as Model)).toEqual(['wordTab', 'text'])
  })

  it('authors hyphen, middleDot, dot and none leader transitions within the source scope', () => {
    const bytes = document(tabbed(RUNS, '<w:pPr><w:tabs><w:tab w:val="left" w:pos="1440" w:leader="hyphen"/><w:tab w:val="right" w:pos="4680" w:leader="dot"/></w:tabs></w:pPr>'))
    const baseline = importWordFidelity(bytes) as unknown as Model
    expect(firstParagraph(baseline).attrs?.wordParagraphFormat).toEqual({ version: 1,
      tabs: [{ position: 1440, alignment: 'left', leader: 'hyphen' }, { position: 4680, alignment: 'right', leader: 'dot' }] })
    // Hyphen to none: compiles a native stop without w:leader.
    const cleared = clone(baseline)
    firstParagraph(cleared).attrs!.wordParagraphFormat = { version: 1,
      tabs: [{ position: 1440, alignment: 'left' }, { position: 4680, alignment: 'right', leader: 'dot' }] }
    const clearedOut = exportWordFidelity(bytes, baseline as never, cleared as never)
    const clearedXml = body(clearedOut)
    expect(clearedXml).toContain('<w:tab w:pos="1440" w:val="left"/>')
    expect(clearedXml).not.toContain('w:leader="hyphen"')
    expect((importWordFidelity(clearedOut) as unknown as Model).content![0].attrs?.wordParagraphFormat)
      .toEqual({ version: 1, tabs: [{ position: 1440, alignment: 'left' }, { position: 4680, alignment: 'right', leader: 'dot' }] })
    // Dot to hyphen and none to hyphen compile native w:leader="hyphen" stops.
    const swapped = clone(cleared)
    firstParagraph(swapped).attrs!.wordParagraphFormat = { version: 1,
      tabs: [{ position: 1440, alignment: 'left', leader: 'hyphen' }, { position: 4680, alignment: 'right', leader: 'hyphen' }] }
    const swappedOut = exportWordFidelity(clearedOut, cleared as never, swapped as never)
    const swappedXml = body(swappedOut)
    expect(swappedXml).toContain('<w:tab w:pos="1440" w:val="left" w:leader="hyphen"/>')
    expect(swappedXml).toContain('<w:tab w:pos="4680" w:val="right" w:leader="hyphen"/>')
    expect(swappedXml).not.toContain('w:leader="dot"')
    const reparsed = importWordFidelity(swappedOut) as unknown as Model
    expect(inlineTypes(reparsed)).toEqual(['text', 'wordTab', 'text'])
    expect(reparsed.content![0].attrs?.wordParagraphFormat).toEqual({ version: 1,
      tabs: [{ position: 1440, alignment: 'left', leader: 'hyphen' }, { position: 4680, alignment: 'right', leader: 'hyphen' }] })
    // Hyphen to middleDot and hyphen to none compile natively as well.
    const middled = clone(swapped)
    firstParagraph(middled).attrs!.wordParagraphFormat = { version: 1,
      tabs: [{ position: 1440, alignment: 'left', leader: 'middleDot' }, { position: 4680, alignment: 'right' }] }
    const middledOut = exportWordFidelity(swappedOut, swapped as never, middled as never)
    const middledXml = body(middledOut)
    expect(middledXml).toContain('<w:tab w:pos="1440" w:val="left" w:leader="middleDot"/>')
    expect(middledXml).toContain('<w:tab w:pos="4680" w:val="right"/>')
    expect(middledXml).not.toContain('w:leader="hyphen"')
    const reparsedMiddle = importWordFidelity(middledOut) as unknown as Model
    expect(inlineTypes(reparsedMiddle)).toEqual(['text', 'wordTab', 'text'])
    expect(reparsedMiddle.content![0].attrs?.wordParagraphFormat).toEqual({ version: 1,
      tabs: [{ position: 1440, alignment: 'left', leader: 'middleDot' }, { position: 4680, alignment: 'right' }] })
    // MiddleDot back to dot completes the round trip across known kinds.
    const dotted = clone(middled)
    firstParagraph(dotted).attrs!.wordParagraphFormat = { version: 1,
      tabs: [{ position: 1440, alignment: 'left', leader: 'dot' }, { position: 4680, alignment: 'right' }] }
    const dottedOut = exportWordFidelity(middledOut, middled as never, dotted as never)
    const dottedXml = body(dottedOut)
    expect(dottedXml).toContain('<w:tab w:pos="1440" w:val="left" w:leader="dot"/>')
    expect(dottedXml).not.toContain('w:leader="middleDot"')
    expect((importWordFidelity(dottedOut) as unknown as Model).content![0].attrs?.wordParagraphFormat)
      .toEqual({ version: 1, tabs: [{ position: 1440, alignment: 'left', leader: 'dot' }, { position: 4680, alignment: 'right' }] })
  })

  it('refuses other leader kinds, malformed stops and foreign payloads with hyphens nearby', () => {
    const cases = [
      // Every leader beyond none/dot/hyphen/underscore/middleDot stays preservation-only.
      tabbed(RUNS, '<w:pPr><w:tabs><w:tab w:val="left" w:pos="1440" w:leader="dash"/></w:tabs></w:pPr>'),
      tabbed(RUNS, '<w:pPr><w:tabs><w:tab w:val="right" w:pos="4680" w:leader="unproven"/></w:tabs></w:pPr>'),
      tabbed(RUNS, '<w:pPr><w:tabs><w:tab w:val="center" w:pos="9360" w:leader="unproven"/></w:tabs></w:pPr>'),
      tabbed(RUNS, '<w:pPr><w:tabs><w:tab w:val="left" w:pos="1440" w:leader="wave"/></w:tabs></w:pPr>'),
      tabbed(RUNS, '<w:pPr><w:tabs><w:tab w:val="left" w:pos="1440" w:leader=""/></w:tabs></w:pPr>'),
      // One bad leader poisons the whole set even beside valid hyphen stops.
      tabbed(RUNS, '<w:pPr><w:tabs><w:tab w:val="left" w:pos="1440" w:leader="hyphen"/><w:tab w:val="right" w:pos="4680" w:leader="dash"/></w:tabs></w:pPr>'),
      tabbed(RUNS, '<w:pPr><w:tabs><w:tab w:val="left" w:pos="1440" w:leader="hyphen"/><w:tab w:val="right" w:pos="4680" w:leader="wave"/></w:tabs></w:pPr>'),
      // Foreign-namespace or unbound leader/val/pos attributes stay unprovable.
      tabbed(RUNS, '<w:pPr><w:tabs><w:tab w:val="left" w:pos="1440" x:leader="hyphen" xmlns:x="http://example.com/foreign"/></w:tabs></w:pPr>'),
      tabbed(RUNS, '<w:pPr><w:tabs><w:tab w:val="left" w:pos="1440" leader="hyphen"/></w:tabs></w:pPr>'),
      // Patterned bars/clears or absent-val stops still poison the mixture (a decimal stop
      // is a semantic token now; see the decimal-alignment suite).
      tabbed(RUNS, '<w:pPr><w:tabs><w:tab w:val="left" w:pos="1440" w:leader="hyphen"/><w:tab w:val="bar" w:pos="4680" w:leader="heavy"/></w:tabs></w:pPr>'),
      tabbed(RUNS, '<w:pPr><w:tabs><w:tab w:val="left" w:pos="1440" w:leader="hyphen"/><w:tab w:val="clear" w:pos="2880" w:leader="hyphen"/></w:tabs></w:pPr>'),
      tabbed(RUNS, '<w:pPr><w:tabs><w:tab w:val="left" w:pos="1440" w:leader="hyphen"/><w:tab w:pos="2880"/></w:tabs></w:pPr>'),
      // Style chains, numbering, bidi and nonzero indents stay preserved.
      tabbed(RUNS, '<w:pPr><w:pStyle w:val="Heading1"/><w:tabs><w:tab w:val="left" w:pos="1440" w:leader="hyphen"/></w:tabs></w:pPr>'),
      tabbed(RUNS, '<w:pPr><w:numPr><w:ilvl w:val="0"/><w:numId w:val="3"/></w:numPr><w:tabs><w:tab w:val="left" w:pos="1440" w:leader="hyphen"/></w:tabs></w:pPr>'),
      tabbed(RUNS, '<w:pPr><w:bidi/><w:tabs><w:tab w:val="left" w:pos="1440" w:leader="hyphen"/></w:tabs></w:pPr>'),
      tabbed(RUNS, '<w:pPr><w:ind w:left="720"/><w:tabs><w:tab w:val="left" w:pos="1440" w:leader="hyphen"/></w:tabs></w:pPr>'),
      // Duplicate, nonpositive and out-of-range positions stay unprovable.
      tabbed(RUNS, '<w:pPr><w:tabs><w:tab w:val="left" w:pos="1440" w:leader="hyphen"/><w:tab w:val="right" w:pos="1440"/></w:tabs></w:pPr>'),
      tabbed(RUNS, '<w:pPr><w:tabs><w:tab w:val="left" w:pos="0" w:leader="hyphen"/></w:tabs></w:pPr>'),
      tabbed(RUNS, '<w:pPr><w:tabs><w:tab w:val="left" w:pos="31681" w:leader="hyphen"/></w:tabs></w:pPr>'),
      // Malformed run-level tab payloads and foreign elements refuse.
      tabbed('<w:r><w:t>A</w:t></w:r><w:r><w:tab w:val="left"/></w:r>'),
      tabbed('<w:r><w:t>A</w:t></w:r><w:r><w:tab><w:rtl/></w:tab></w:r>'),
      tabbed('<w:r><w:t>A</w:t></w:r><w:r><x:tab xmlns:x="http://example.com/foreign"/></w:r>'),
      // Tab characters still never mix with inline page breaks.
      tabbed('<w:r><w:t>A</w:t></w:r><w:r><w:tab/></w:r><w:r><w:br w:type="page"/></w:r>')
    ]
    for (const paragraph of cases) {
      const bytes = document(paragraph)
      const model = importWordFidelity(bytes) as unknown as Model
      expect(model.content![0].type).toBe('wordPreservedBlock')
      expect(exportWordFidelity(bytes, model as never, model as never)).toEqual(bytes)
    }
  })

  it('inherits proven hyphen-leader stops from docDefaults and does not let an unrelated style poison the chain', () => {
    const paragraph = tabbed(RUNS)
    const docDefaults = document(paragraph, NS, 'w',
      linkedStyles(`<w:docDefaults><w:pPrDefault><w:pPr><w:tabs><w:tab w:val="left" w:pos="720" w:leader="hyphen"/></w:tabs></w:pPr></w:pPrDefault></w:docDefaults>`))
    const defaultsModel = importWordFidelity(docDefaults) as unknown as Model
    expect(defaultsModel.content![0].type).toBe('paragraph')
    expect((defaultsModel.content![0].attrs?.wordStyleDisplay as { bodyTabs: { inheritedStops: unknown } }).bodyTabs.inheritedStops)
      .toEqual([{ position: 720, alignment: 'left', leader: 'hyphen' }])
    expect(exportWordFidelity(docDefaults, defaultsModel as never, defaultsModel as never)).toEqual(docDefaults)
    // An unreferenced style never contributes stops: the direct stops alone
    // stay modeled and the exact archive is preserved.
    const styled = document(paragraph, NS, 'w',
      linkedStyles(`<w:style w:type="paragraph" w:styleId="Normal"><w:pPr><w:tabs><w:tab w:val="center" w:pos="720" w:leader="hyphen"/></w:tabs></w:pPr></w:style>`))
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

  it('keeps table cell paragraphs with hyphen-leader stops source-preserved', () => {
    const bytes = document('<w:tbl><w:tr><w:tc>' + tabbed('<w:r><w:t>Cell</w:t></w:r><w:r><w:tab/></w:r>') + '</w:tc></w:tr></w:tbl>')
    const model = importWordFidelity(bytes) as unknown as Model
    expect(model.content![0].type).toBe('wordPreservedBlock')
    expect(exportWordFidelity(bytes, model as never, model as never)).toEqual(bytes)
  })

  it('resolves the Strict namespace and alternate prefixes for hyphen-leader tabs', () => {
    const strict = document(tabbed(RUNS), STRICT_NS)
    const strictModel = importWordFidelity(strict) as unknown as Model
    expect(inlineTypes(strictModel)).toEqual(['text', 'wordTab', 'text'])
    expect(strictModel.content![0].attrs?.wordParagraphFormat).toEqual(HYPHEN_FORMAT)
    const strictEdit = clone(strictModel)
    firstParagraph(strictEdit).content![0].text = 'Changed'
    const strictOut = body(exportWordFidelity(strict, strictModel as never, strictEdit as never))
    expect(strictOut).toContain(STRICT_NS)
    expect(strictOut).toContain('w:leader="hyphen"')

    const alternate = document(
      '<wx:p><wx:pPr><wx:tabs><wx:tab wx:val="right" wx:pos="4680" wx:leader="hyphen"/></wx:tabs></wx:pPr>' +
      '<wx:r><wx:t>A</wx:t></wx:r><wx:r><wx:tab/></wx:r><wx:r><wx:t>B</wx:t></wx:r></wx:p>', NS, 'wx')
    const altModel = importWordFidelity(alternate) as unknown as Model
    expect(inlineTypes(altModel)).toEqual(['text', 'wordTab', 'text'])
    expect(altModel.content![0].attrs?.wordParagraphFormat).toEqual({ version: 1,
      tabs: [{ position: 4680, alignment: 'right', leader: 'hyphen' }] })
  })

  it('does not accept private-use, literal-tab or leader-glyph text as the captured tab node kind', () => {
    const bytes = document(tabbed(RUNS))
    // Literal '-' and U+00B7 runs are ordinary text: they never forge a
    // structural wordTab atom, and a wordTab atom can never be retyped into
    // leader-looking text.
    for (const fake of ['\uE000', '\t', '-', '\u00B7']) {
      const forged = clone(importWordFidelity(bytes))
      firstParagraph(forged).content![1] = { ...firstParagraph(forged).content![1], type: 'text', text: fake }
      const next = clone(forged)
      firstParagraph(next).content![0].text = 'Changed'
      expect(() => exportWordFidelity(bytes, forged as never, next as never)).toThrow()
    }
    // Literal leader glyphs import as plain text, never as tab structure.
    const literal = document(tabbed('<w:r><w:t>A-B·C</w:t></w:r>'))
    const literalModel = importWordFidelity(literal) as unknown as Model
    expect(inlineTypes(literalModel)).toEqual(['text'])
    expect(exportWordFidelity(literal, literalModel as never, literalModel as never)).toEqual(literal)
  })
})

describe('canonical DOCX export of authored hyphen-leader word tabs', () => {
  const tabParagraph = (attrs: Record<string, unknown>, content: Model['content']) =>
    ({ type: 'paragraph', attrs, content })
  const content: Model['content'] = [{ type: 'text', text: 'A' }, { type: 'wordTab' }, { type: 'text', text: 'B' }]

  it('renders native hyphen and middleDot leader stop properties and reopens them as metadata only', async () => {
    // The docx enum genuinely carries the OOXML middleDot token: the emitter
    // must write exactly w:leader="middleDot", not an approximation.
    expect(LeaderType.MIDDLE_DOT).toBe('middleDot')
    expect(LeaderType.HYPHEN).toBe('hyphen')
    const formats = [
      { version: 1, tabs: [{ position: 1440, alignment: 'left', leader: 'hyphen' }] },
      { version: 1, tabs: [{ position: 4680, alignment: 'right', leader: 'hyphen' }] },
      { version: 1, tabs: [{ position: 9360, alignment: 'center', leader: 'hyphen' }] },
      { version: 1, tabs: [{ position: 1440, alignment: 'left', leader: 'middleDot' }] },
      { version: 1, tabs: [{ position: 4680, alignment: 'right', leader: 'middleDot' }] },
      { version: 1, tabs: [{ position: 9360, alignment: 'center', leader: 'middleDot' }] },
      { version: 1, tabs: [{ position: 1440, alignment: 'left' }, { position: 4680, alignment: 'right', leader: 'hyphen' },
        { position: 9360, alignment: 'center', leader: 'none' }] },
      { version: 1, tabs: [{ position: 1440, alignment: 'left', leader: 'dot' }, { position: 4680, alignment: 'right', leader: 'hyphen' }] },
      { version: 1, tabs: [{ position: 720, alignment: 'left', leader: 'middleDot' }, { position: 4680, alignment: 'right', leader: 'dot' },
        { position: 9360, alignment: 'center', leader: 'hyphen' }, { position: 14400, alignment: 'right', leader: 'none' }] }
    ]
    for (const format of formats) {
      const model = { type: 'doc', content: [tabParagraph({ wordParagraphFormat: format }, content)] }
      const output = await exportCanonicalDocx(model as never)
      const xml = body(output)
      expect(xml).toContain('<w:tab/>')
      for (const tab of format.tabs) {
        expect(xml).toContain(`w:val="${tab.alignment}"`)
        expect(xml).toContain(`w:pos="${tab.position}"`)
        if ('leader' in tab && tab.leader !== 'none') expect(xml).toContain(`w:leader="${tab.leader}"`)
      }
      const reparsed = importWordFidelity(output) as unknown as Model
      expect(reparsed.content![0].type).toBe('paragraph')
      expect(inlineTypes(reparsed)).toEqual(['text', 'wordTab', 'text'])
      // No leader hyphens or middle dots leak into canonical text; the atom
      // stays attributeless.
      expect(firstParagraph(reparsed).content![1]).toEqual({ type: 'wordTab' })
      expect(firstParagraph(reparsed).content!.map(child => child.text ?? '').join('')).toBe('AB')
      expect((reparsed.content![0].attrs?.wordParagraphFormat as { tabs?: unknown[] }).tabs)
        .toEqual(format.tabs.map(tab => 'leader' in tab && tab.leader === 'none' ? { position: tab.position, alignment: tab.alignment, leader: 'none' } : tab))
    }
  })

  it('refuses other leaders and invalid stop payloads on canonical authoring', async () => {
    // Leaders beyond none/dot/hyphen/underscore/middleDot stay refused on every known kind.
    for (const leader of ['unproven', 'wave', 'dash']) {
      await expect(exportCanonicalDocx({ type: 'doc', content: [tabParagraph(
        { wordParagraphFormat: { version: 1, tabs: [{ position: 1440, alignment: 'left', leader }] } },
        content)] } as never)).rejects.toThrow(/tab stops|paragraph formatting/)
    }
    // One bad leader poisons a mixture that also carries valid hyphen stops.
    await expect(exportCanonicalDocx({ type: 'doc', content: [tabParagraph(
      { wordParagraphFormat: { version: 1, tabs: [{ position: 1440, alignment: 'left', leader: 'hyphen' },
        { position: 4680, alignment: 'right', leader: 'dash' }] } },
      content)] } as never)).rejects.toThrow(/tab stops|paragraph formatting/)
    // Unsupported kinds, bad positions and duplicates stay refused with hyphens.
    await expect(exportCanonicalDocx({ type: 'doc', content: [tabParagraph(
      { wordParagraphFormat: { version: 1, tabs: [{ position: 1440, alignment: 'decimal', leader: 'hyphen' }] } },
      content)] } as never)).rejects.toThrow(/tab stops/)
    await expect(exportCanonicalDocx({ type: 'doc', content: [tabParagraph(
      { wordParagraphFormat: { version: 1, tabs: [{ position: 0, alignment: 'left', leader: 'hyphen' }] } },
      content)] } as never)).rejects.toThrow(/tab stops/)
    await expect(exportCanonicalDocx({ type: 'doc', content: [tabParagraph(
      { wordParagraphFormat: { version: 1, tabs: [{ position: 31681, alignment: 'right', leader: 'hyphen' }] } },
      content)] } as never)).rejects.toThrow(/tab stops|paragraph formatting/)
    await expect(exportCanonicalDocx({ type: 'doc', content: [tabParagraph(
      { wordParagraphFormat: { version: 1, tabs: [{ position: 1440, alignment: 'left', leader: 'hyphen' },
        { position: 1440, alignment: 'right' }] } },
      content)] } as never)).rejects.toThrow(/tab stops|paragraph formatting/)
    // Context bounds stay enforced with hyphen leaders present.
    await expect(exportCanonicalDocx({ type: 'doc', content: [tabParagraph(
      { wordParagraphFormat: { version: 1, tabs: [{ position: 1440, alignment: 'left', leader: 'hyphen' }], bidi: true } },
      content)] } as never)).rejects.toThrow(/bidi|indents/)
    await expect(exportCanonicalDocx({ type: 'doc', content: [tabParagraph(
      { wordParagraphFormat: { version: 1, tabs: [{ position: 1440, alignment: 'left', leader: 'hyphen' }], firstLine: 360 } },
      content)] } as never)).rejects.toThrow(/bidi|indents/)
    await expect(exportCanonicalDocx({ type: 'doc', content: [tabParagraph(
      { wordParagraphFormat: { version: 1, tabs: [{ position: 1440, alignment: 'left', leader: 'hyphen' }] } },
      [{ type: 'text', text: 'A' }, { type: 'wordTab' }, { type: 'inlinePageBreak' }])] } as never)).rejects.toThrow(/mix/)
  })
})
