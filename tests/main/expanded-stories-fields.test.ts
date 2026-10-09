import { createHash } from 'crypto'
import { describe, expect, it } from 'vitest'
import type { OoxmlZipPart } from '../../src/main/ooxml-zip'
import { authorWordStoryPart, proveWordStoryPart, renderWordStoryPart } from '../../src/main/ooxml/story-authoring'
import {
  applyStoryFieldOperation, authorRichStoryField, authorStoryField, readStoryFieldCatalog,
  refreshStoryFieldCache, refreshStoryFieldCacheBound
} from '../../src/main/ooxml/story-field-edit'
import { fieldCacheRegion } from '../../src/main/ooxml/fields'
import { importSections, renderSectionPr } from '../../src/main/ooxml/sections'
import { children, name, parseXml } from '../../src/main/ooxml/xml'
import { isWordSection, sameSectionSemantics, type WordSection } from '../../src/shared/ooxml-sections'
import type { WordStory } from '../../src/shared/word-stories'

const W = 'http://schemas.openxmlformats.org/wordprocessingml/2006/main'
const R = 'http://schemas.openxmlformats.org/officeDocument/2006/relationships'
const RELS = 'http://schemas.openxmlformats.org/package/2006/relationships'
const CT = 'http://schemas.openxmlformats.org/package/2006/content-types'
const PORTRAIT = { version: 1 as const, width: 12240, height: 15840, top: 1440, right: 1440, bottom: 1440,
  left: 1440, header: 720, footer: 720, gutter: 0 }
const sha = (data: Buffer | string) => 'sha256:' + createHash('sha256').update(data).digest('hex')

const richStory: WordStory = {
  kind: 'header', variant: 'default',
  model: { type: 'doc', content: [
    { type: 'paragraph', attrs: { blockId: 'h-1', textAlign: 'center' }, content: [
      { type: 'text', text: 'Page ', marks: [{ type: 'bold' }] },
      { type: 'wordField', attrs: { kind: 'page', cached: '1' } },
      { type: 'text', text: ' of ' },
      { type: 'wordField', attrs: { kind: 'numPages', cached: '9', form: 'simple' } },
      { type: 'text', text: ' title', marks: [{ type: 'italic' }, { type: 'textStyle', attrs: { color: '#FF0000', fontSize: '12pt' } }] }
    ] },
    { type: 'paragraph', attrs: { blockId: 'h-2', wordParagraphFormat: { version: 1, before: 120, keepLines: true } }, content: [
      { type: 'wordField', attrs: { kind: 'ref', bookmark: 'Target', cached: 'Chapter 1' } }
    ] },
    { type: 'paragraph', attrs: { blockId: 'h-3' }, content: [
      { type: 'wordField', attrs: { kind: 'toc', levels: { from: 1, to: 3 }, cached: 'Contents' } }
    ] }
  ] }
}

describe('rich story part rendering and publication', () => {
  it('accepts inert shared paragraph schema defaults while refusing live unsupported style bindings', () => {
    const paragraph = { type: 'paragraph', attrs: {
      styleId: null, wordStyleId: null, wordNumbering: null, wordNumberingLabel: null, wordStyleDisplay: null,
      wordSectionId: null, wordImageRuns: null, wordAnchorStandalone: null,
      textAlign: null, pageBreakBefore: null, keepWithNext: null
    }, content: [{ type: 'text', text: 'Schema defaults' }] }
    const story = { ...richStory, model: { type: 'doc', content: [paragraph] } }
    expect(renderWordStoryPart(story, W).toString('utf8')).toContain('Schema defaults')
    expect(() => renderWordStoryPart({ ...story, model: { type: 'doc', content: [{
      ...paragraph, attrs: { ...paragraph.attrs, styleId: 'UnmodeledStyle' }
    }] } }, W)).toThrow(/Unsupported Word story paragraph property: styleId/)
  })
  it('serializes alignment, paragraph formatting, run marks and typed fields in schema order', () => {
    const xml = renderWordStoryPart(richStory, W).toString('utf8')
    expect(xml.startsWith(`<w:hdr xmlns:w="${W}">`)).toBe(true)
    expect(xml).toContain('<w:jc w:val="center"/>')
    expect(xml).toContain('<w:b/>')
    expect(xml).toContain('<w:i/><w:color w:val="FF0000"/><w:sz w:val="24"/>')
    // Paragraph properties follow CT_PPr order (keepLines before spacing).
    expect(xml.indexOf('<w:keepLines')).toBeLessThan(xml.indexOf('<w:spacing'))
    expect(xml).toContain('<w:spacing w:before="120"/>')
    // Complex PAGE plus simple NUMPAGES with their derived instructions.
    expect(xml).toContain('<w:instrText xml:space="preserve"> PAGE </w:instrText>')
    expect(xml).toContain('<w:fldSimple w:instr=" NUMPAGES ">')
    expect(xml).toContain(' REF Target ')
    expect(xml).toContain(' TOC \\o &quot;1-3&quot; \\z \\u ')
    // No verbatim instruction or executable field head is ever emitted.
    expect(xml).not.toContain('DDE')
    expect(xml).not.toContain('MACROBUTTON')
  })

  it('proves the rendered part: root, blocks, field catalog and text projection', () => {
    const bytes = renderWordStoryPart(richStory, W)
    const proof = proveWordStoryPart(bytes, 'header', ['h-1', 'h-2', 'h-3'])
    expect(proof.root).toBe('w:hdr')
    expect(proof.blocks).toBe(3)
    expect(proof.checksum).toBe(sha(bytes))
    expect(proof.blank).toBe(false)
    expect(proof.text).toBe('Page 1 of 9 title\nChapter 1\nContents')
    expect(proof.fields.fields.map(field => [field.kind, field.form, field.cached, field.readOnly])).toEqual([
      ['page', 'complex', '1', false],
      ['numPages', 'simple', '9', false],
      ['ref', 'complex', 'Chapter 1', false],
      ['toc', 'complex', 'Contents', false]
    ])
    expect(proof.fields.fields.map(field => field.instruction.trim())).toEqual([
      'PAGE', 'NUMPAGES', 'REF Target', 'TOC \\o "1-3" \\z \\u'
    ])
    expect(proof.fields.fields.map(field => field.anchor.blockId)).toEqual(['h-1', 'h-1', 'h-2', 'h-3'])
  })

  it('publishes the part through validated relationships and content types', () => {
    const parts: OoxmlZipPart[] = [
      { name: 'word/document.xml', data: Buffer.from(`<w:document xmlns:w="${W}" xmlns:r="${R}"><w:body><w:p><w:r><w:t>Body</w:t></w:r></w:p><w:sectPr/></w:body></w:document>`) },
      { name: 'word/_rels/document.xml.rels', data: Buffer.from(`<Relationships xmlns="${RELS}"/>`) },
      { name: '[Content_Types].xml', data: Buffer.from(`<Types xmlns="${CT}"><Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/></Types>`) }
    ]
    const authored = authorWordStoryPart(parts, richStory, W)
    expect(authored.relationshipId).toBe('lexicon-header-default-1')
    expect(authored.partName).toBe('word/lexicon-header-default-1.xml')
    expect(authored.checksum).toBe(sha(renderWordStoryPart(richStory, W)))
    expect(authored.reference).toContain('<w:headerReference')
    expect(authored.reference).toContain('w:type="default"')
    expect(authored.reference).toContain('r:id="lexicon-header-default-1"')
    const rels = parts.find(part => part.name === 'word/_rels/document.xml.rels')!.data.toString()
    expect(rels).toContain(`${R}/header`)
    expect(rels).toContain('Target="lexicon-header-default-1.xml"')
    const types = parts.find(part => part.name === '[Content_Types].xml')!.data.toString()
    expect(types).toContain('PartName="/word/lexicon-header-default-1.xml"')
    expect(authored.proof.fields.fields).toHaveLength(4)
    // Existing parts are untouched byte-for-byte.
    expect(parts.find(part => part.name === 'word/document.xml')!.data.toString()).toContain('Body')
  })

  it('fails closed on unsupported content instead of inventing semantics', () => {
    const draft = (content: unknown): WordStory => ({ kind: 'header', variant: 'first',
      model: { type: 'doc', content: content as never } })
    expect(() => renderWordStoryPart(draft([{ type: 'paragraph', attrs: { blockId: 'a', wordNumbering: { numId: 1 } }, content: [] }]), W))
      .toThrow(/paragraph property/)
    expect(() => renderWordStoryPart(draft([{ type: 'paragraph', attrs: { blockId: 'a' }, content: [{ type: 'table' }] }]), W))
      .toThrow(/Invalid Word story model/)
    expect(() => renderWordStoryPart(draft([{ type: 'paragraph', attrs: { blockId: 'a' }, content: [{ type: 'text', text: 'x', marks: [{ type: 'link' }] }] }]), W))
      .toThrow(/Invalid Word story model/)
    expect(() => renderWordStoryPart(draft([{ type: 'paragraph', attrs: { blockId: 'a' }, content: [{ type: 'wordField', attrs: { kind: 'page', cached: '1', instruction: ' DDE excel ' } }] }]), W))
      .toThrow(/Invalid Word story model/)
    expect(() => renderWordStoryPart(draft([{ type: 'paragraph', attrs: { blockId: 'a' }, content: [{ type: 'text', text: 'bad\u0000text' }] }]), W))
      .toThrow(/controls/)
    expect(() => renderWordStoryPart({ ...richStory, partName: 'word/header1.xml' }, W)).toThrow(/unbound/)
    expect(() => renderWordStoryPart({ kind: 'header', variant: 'default', model: null }, W)).toThrow(/Invalid Word story model/)
  })
})

// ─── Source-bound field edits on captured story parts ───

const CAPTURED_HEADER =
  `<w:hdr xmlns:w="${W}">` +
  `<w:p><w:r><w:t>Page </w:t></w:r>` +
  `<w:r><w:fldChar w:fldCharType="begin"/></w:r>` +
  `<w:r><w:instrText xml:space="preserve"> PAGE </w:instrText></w:r>` +
  `<w:r><w:fldChar w:fldCharType="separate"/></w:r>` +
  `<w:r><w:t>1</w:t></w:r>` +
  `<w:r><w:fldChar w:fldCharType="end"/></w:r>` +
  `<w:r><w:t> of 12</w:t></w:r></w:p>` +
  `<w:p><w:r><w:rPr><w:b/></w:rPr><w:t>Bold</w:t></w:r></w:p>` +
  `<w:p><w:r><w:t>Plain</w:t></w:r></w:p>` +
  `</w:hdr>`

const storyOf = (header: string): WordStory => ({
  kind: 'header', variant: 'default', relationshipId: 'h1', partName: 'word/header1.xml', checksum: sha(header), model: null
})

function fixture(header: string): OoxmlZipPart[] {
  return [
    { name: 'word/document.xml', data: Buffer.from(`<w:document xmlns:w="${W}" xmlns:r="${R}"><w:body><w:p><w:r><w:t>Body</w:t></w:r></w:p><w:sectPr><w:headerReference w:type="default" r:id="h1"/></w:sectPr></w:body></w:document>`) },
    { name: 'word/_rels/document.xml.rels', data: Buffer.from(`<Relationships xmlns="${RELS}"><Relationship Id="h1" Type="${R}/header" Target="header1.xml"/></Relationships>`) },
    { name: 'word/header1.xml', data: Buffer.from(header) }
  ]
}
const headerXml = (parts: OoxmlZipPart[]) => parts.find(part => part.name === 'word/header1.xml')!.data.toString()

describe('source-bound rich story field authoring', () => {
  it('authors REF and TOC fields with derived instructions and verified catalogs', () => {
    const parts = fixture(CAPTURED_HEADER)
    const story = storyOf(CAPTURED_HEADER)
    const ref = authorRichStoryField(parts, story, 'story-block-3', { kind: 'ref', bookmark: 'Target' }, 'complex')
    expect(ref.instruction).toBe(' REF Target ')
    expect(headerXml(parts)).toContain(' REF Target ')
    const added = ref.fields.fields.find(field => field.id === ref.fieldId)!
    expect(added).toMatchObject({ kind: 'ref', form: 'complex', cached: '1', readOnly: false })
    expect(added.anchor.blockId).toBe('story-block-3')
    // The captured PAGE field is preserved byte-exactly.
    expect(ref.fields.fields[0]).toMatchObject({ instruction: 'PAGE', cached: '1' })
    expect(headerXml(parts)).toContain('<w:instrText xml:space="preserve"> PAGE </w:instrText>')

    const toc = authorRichStoryField(parts, story, 'story-block-3',
      { kind: 'toc', levels: { from: 1, to: 2 }, hyperlink: true }, 'simple')
    expect(headerXml(parts)).toContain('<w:fldSimple w:instr=" TOC \\o &quot;1-2&quot; \\h \\z \\u ">')
    const catalog = readStoryFieldCatalog(parts, story)
    expect(catalog.fields.map(field => field.kind)).toEqual(['page', 'ref', 'toc'])
    expect(catalog.fields[2].instruction).toBe(' TOC \\o "1-2" \\h \\z \\u ')
  })

  it('appends into formatted paragraphs and refuses unclosed field regions', () => {
    const parts = fixture(CAPTURED_HEADER)
    const story = storyOf(CAPTURED_HEADER)
    const result = authorStoryField(parts, story, 'story-block-2', 'numPages', 'complex')
    expect(headerXml(parts)).toContain('<w:rPr><w:b/></w:rPr><w:t>Bold</w:t>')
    expect(headerXml(parts)).toContain(' NUMPAGES ')
    expect(result.fields.fields.find(field => field.id === result.fieldId)!.anchor.blockId).toBe('story-block-2')

    const open = `<w:hdr xmlns:w="${W}"><w:p><w:r><w:fldChar w:fldCharType="begin"/></w:r></w:p></w:hdr>`
    const openParts = fixture(open)
    expect(() => authorRichStoryField(openParts, storyOf(open), 'story-block-1', { kind: 'page' }))
      .toThrow(/closed field regions/)
    expect(headerXml(openParts)).toBe(open)
  })

  it('applies typed story field operations with scope-checked receipts', () => {
    const parts = fixture(CAPTURED_HEADER)
    const story = storyOf(CAPTURED_HEADER)
    const scope = { scope: 'story' as const, kind: 'header' as const, variant: 'default' as const, partName: 'word/header1.xml' }
    const authored = applyStoryFieldOperation(parts, story, { op: 'story-field-author', scope, blockId: 'story-block-3',
      params: { kind: 'numPages' }, cached: '3', form: 'simple' })
    expect(authored.format).toBe('word-story-field-operation')
    expect(authored.version).toBe(1)
    expect(authored.operation).toBe('story-field-author')
    expect(authored.instruction).toBe(' NUMPAGES ')
    expect(authored.binding).toBeNull()
    expect(headerXml(parts)).toContain('<w:fldSimple w:instr=" NUMPAGES ">')
    const refreshed = applyStoryFieldOperation(parts, story, { op: 'story-field-cache', scope, id: authored.fieldId,
      cached: '42', binding: { revision: 'rev-2', derivation: 'layout' } })
    expect(refreshed.binding).toEqual({ revision: 'rev-2', derivation: 'layout' })
    expect(refreshed.fields.fields.find(field => field.id === authored.fieldId)!.cached).toBe('42')
    // Scope and derivation mismatches are refused before any mutation.
    expect(() => applyStoryFieldOperation(parts, story, { op: 'story-field-author',
      scope: { ...scope, variant: 'first' }, blockId: 'story-block-3',
      params: { kind: 'page' }, cached: '1', form: 'complex' })).toThrow(/scope does not match/)
    expect(() => applyStoryFieldOperation(parts, story, { op: 'story-field-cache', scope, id: authored.fieldId,
      cached: '1', binding: { revision: 'rev-2', derivation: 'recalculation' } })).toThrow(/derivation/)
    expect(() => applyStoryFieldOperation(parts, story, { op: 'field-cache', scope, id: authored.fieldId,
      cached: '1' } as never)).toThrow(/Invalid Word story field operation/)
  })

  it('refuses untyped, fabricated and non-paragraph authoring without mutating parts', () => {
    const parts = fixture(CAPTURED_HEADER)
    const story = storyOf(CAPTURED_HEADER)
    const before = headerXml(parts)
    for (const params of [
      { kind: 'citation' }, { kind: 'unknown' },
      { kind: 'page', instruction: ' DDE excel sheet ' },
      { kind: 'ref', bookmark: '1bad' }
    ]) {
      expect(() => authorRichStoryField(parts, story, 'story-block-3', params as never)).toThrow(/typed PAGE/)
    }
    expect(() => authorRichStoryField(parts, story, 'story-block-9', { kind: 'page' })).toThrow(/target block/)
    expect(headerXml(parts)).toBe(before)
  })
})

describe('bounded dynamic field cache refresh', () => {
  const REF_HEADER =
    `<w:hdr xmlns:w="${W}"><w:p>` +
    `<w:r><w:fldChar w:fldCharType="begin"/></w:r>` +
    `<w:r><w:instrText xml:space="preserve"> REF Target </w:instrText></w:r>` +
    `<w:r><w:fldChar w:fldCharType="separate"/></w:r>` +
    `<w:r><w:rPr><w:i/></w:rPr><w:t>Old</w:t></w:r>` +
    `<w:r><w:fldChar w:fldCharType="end"/></w:r></w:p></w:hdr>`
  const TOC_HEADER =
    `<w:hdr xmlns:w="${W}"><w:p>` +
    `<w:r><w:fldChar w:fldCharType="begin"/></w:r>` +
    `<w:r><w:instrText xml:space="preserve"> TOC \\h \\z \\u </w:instrText></w:r>` +
    `<w:r><w:fldChar w:fldCharType="separate"/></w:r>` +
    `<w:hyperlink><w:r><w:t>Entry</w:t></w:r></w:hyperlink>` +
    `<w:r><w:fldChar w:fldCharType="end"/></w:r></w:p></w:hdr>`
  const CITATION_HEADER =
    `<w:hdr xmlns:w="${W}"><w:p><w:fldSimple w:instr=" CITATION Doe2024 \\l 1033 "><w:r><w:t>(Doe, 2024)</w:t></w:r></w:fldSimple></w:p></w:hdr>`
  const LOCKED_HEADER =
    `<w:hdr xmlns:w="${W}"><w:p><w:fldSimple w:instr=" DDE excel sheet " w:fldLock="true"><w:r><w:t>x</w:t></w:r></w:fldSimple></w:p></w:hdr>`

  it('refreshes supported kinds with a revision/derivation binding and echoes it', () => {
    const parts = fixture(REF_HEADER)
    const story = storyOf(REF_HEADER)
    expect(fieldCacheRegion(parts[2].data.toString(), 'field-1')).toBe('plain-runs')
    const result = refreshStoryFieldCacheBound(parts, story, 'field-1', 'New',
      { revision: 'rev-7', derivation: 'reference' })
    expect(result.binding).toEqual({ revision: 'rev-7', derivation: 'reference' })
    expect(headerXml(parts)).toContain('<w:rPr><w:i/></w:rPr><w:t xml:space="preserve">New</w:t>')
    expect(headerXml(parts)).toContain(' REF Target ')
    expect(result.fields.fields[0]).toMatchObject({ kind: 'ref', cached: 'New', instruction: 'REF Target' })
    // The unbound refresh path stays available for supported kinds.
    const unbound = refreshStoryFieldCache(parts, story, 'field-1', 'Again')
    expect(unbound.fields.fields[0].cached).toBe('Again')
  })

  it('refuses a mismatched derivation, malformed binding and stale identity', () => {
    const parts = fixture(REF_HEADER)
    const story = storyOf(REF_HEADER)
    expect(() => refreshStoryFieldCacheBound(parts, story, 'field-1', 'New',
      { revision: 'rev-7', derivation: 'layout' })).toThrow(/derivation/)
    expect(() => refreshStoryFieldCacheBound(parts, story, 'field-1', 'New',
      { revision: '', derivation: 'reference' })).toThrow(/binding/)
    expect(() => refreshStoryFieldCacheBound(parts, story, 'field-9', 'New',
      { revision: 'rev-7', derivation: 'reference' })).toThrow(/not found/)
    expect(headerXml(parts)).toBe(REF_HEADER)
  })

  it('refuses structured cached results instead of flattening hyperlinked or nested content', () => {
    const parts = fixture(TOC_HEADER)
    const story = storyOf(TOC_HEADER)
    expect(fieldCacheRegion(parts[2].data.toString(), 'field-1')).toBe('unsupported')
    expect(() => refreshStoryFieldCacheBound(parts, story, 'field-1', 'Rebuilt',
      { revision: 'rev-1', derivation: 'recalculation' })).toThrow(/structured and preserved/)
    expect(() => refreshStoryFieldCache(parts, story, 'field-1', 'Rebuilt')).toThrow(/structured and preserved/)
    expect(headerXml(parts)).toBe(TOC_HEADER)
  })

  it('never refreshes citations, unknown or locked instructions', () => {
    const citation = fixture(CITATION_HEADER)
    expect(() => refreshStoryFieldCache(citation, storyOf(CITATION_HEADER), 'field-1', 'Forged')).toThrow(/not supported/)
    expect(headerXml(citation)).toBe(CITATION_HEADER)
    const locked = fixture(LOCKED_HEADER)
    expect(() => refreshStoryFieldCache(locked, storyOf(LOCKED_HEADER), 'field-1', 'Forged')).toThrow(/read-only/)
    expect(headerXml(locked)).toBe(LOCKED_HEADER)
    // Simple results are the other bounded region shape.
    expect(fieldCacheRegion(LOCKED_HEADER, 'field-1')).toBe('unsupported')
    expect(fieldCacheRegion(CAPTURED_HEADER, 'field-1')).toBe('plain-runs')
  })
})

// ─── Chapter-composite page numbering capture ───

describe('chapter-composite page numbering capture', () => {
  const bodyOf = (xml: string) => {
    const document = parseXml(xml).children.find(node => name(node) === 'w:document')!
    return children(document).find(node => name(node) === 'w:body')!
  }
  const GEOMETRY = '<w:pgSz w:w="12240" w:h="15840"/><w:pgMar w:top="1440" w:right="1440" w:bottom="1440" w:left="1440" w:header="720" w:footer="720" w:gutter="0"/>'
  const document = (sectPrContent: string) =>
    `<w:document xmlns:w="${W}"><w:body><w:p><w:r><w:t>Body</w:t></w:r></w:p><w:sectPr>${GEOMETRY}${sectPrContent}</w:sectPr></w:body></w:document>`
  const imported = (sectPrContent: string) => {
    const xml = document(sectPrContent)
    return { xml, result: importSections({ body: bodyOf(xml), xml, parts: [] }) }
  }

  it('captures bounded chapter metadata while display stays fail-closed', () => {
    const { result } = imported('<w:pgNumType w:start="2" w:fmt="lowerRoman" w:chapStyle="1" w:chapSep="hyphen"/>')
    const section = result.sections!.sections[0]
    expect(section.pageNumbering).toEqual({ start: 2, format: 'lowerRoman' })
    expect(section.pageNumberingChapter).toEqual({ style: 1, separator: 'hyphen' })
    expect(section.pageNumberingOpaque).toBe(true)
    // An unmodeled separator token is reported as null and stays raw.
    expect(imported('<w:pgNumType w:start="1" w:chapStyle="2" w:chapSep="0"/>').result.sections!.sections[0].pageNumberingChapter)
      .toEqual({ style: 2, separator: null })
    // A non-bounded style is not captured at all.
    expect(imported('<w:pgNumType w:chapStyle="12"/>').result.sections!.sections[0].pageNumberingChapter).toBeUndefined()
    expect(imported('').result.sections!.sections[0].pageNumberingChapter).toBeUndefined()
  })

  it('renders captured chapter composites byte-preserving and refuses forged or authored metadata', () => {
    const { xml, result } = imported('<w:pgNumType w:start="2" w:fmt="lowerRoman" w:chapStyle="1" w:chapSep="hyphen"/>')
    const section = result.sections!.sections[0]
    const rendered = renderSectionPr({ ...section, pageNumbering: { start: 6 } }, result.nodes[0], xml, W)
    expect(rendered).toContain('w:chapStyle="1"')
    expect(rendered).toContain('w:chapSep="hyphen"')
    expect(rendered).toContain('w:start="6"')
    expect(() => renderSectionPr({ ...section, pageNumberingChapter: { style: 2, separator: 'hyphen' } },
      result.nodes[0], xml, W)).toThrow(/matching captured source/)
    expect(() => renderSectionPr({ version: 1, layout: PORTRAIT, anchor: -1, pageNumberingChapter: { style: 1, separator: 'hyphen' } },
      undefined, '', W)).toThrow(/matching captured source/)
  })

  it('validates the chapter contract and includes it in section semantics', () => {
    const base: WordSection = { version: 1, layout: PORTRAIT, anchor: -1 }
    expect(isWordSection({ ...base, pageNumberingChapter: { style: 1, separator: 'hyphen' } })).toBe(true)
    expect(isWordSection({ ...base, pageNumberingChapter: { style: 1, separator: '0' } })).toBe(false)
    expect(isWordSection({ ...base, pageNumberingChapter: { style: 10, separator: null } })).toBe(false)
    expect(sameSectionSemantics(base, { ...base, pageNumberingChapter: { style: 1, separator: null } })).toBe(false)
    expect(sameSectionSemantics({ ...base, pageNumberingChapter: { style: 1, separator: null } },
      { ...base, pageNumberingChapter: { style: 1, separator: null } })).toBe(true)
  })
})
