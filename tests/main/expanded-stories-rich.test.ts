import { createHash } from 'crypto'
import { describe, expect, it } from 'vitest'
import type { OoxmlZipPart } from '../../src/main/ooxml-zip'
import {
  authorRichWordStoryPart, importRichWordStoryPart, proveRichWordStoryPart, renderRichWordStoryPart,
  verifyRichStoryModelCorrespondence, wordStoryRichContext, type WordStoryRichContext
} from '../../src/main/ooxml/story-rich-authoring'
import { renderWordStoryPart } from '../../src/main/ooxml/story-authoring'
import { WORD_STORY_AUTHORED_TABLE_LOOK } from '../../src/main/ooxml/story-table-look'
import { publishStoryRelationshipsPart } from '../../src/main/ooxml/story-publication'
import {
  isWordRichStories, isWordStoryRichModel, richStoryModelBlockIds, WORD_STORY_IMAGE_NODE,
  WORD_STORY_TABLE_CELL_NODE, WORD_STORY_TABLE_NODE, WORD_STORY_TABLE_ROW_NODE
} from '../../src/shared/word-story-rich'
import type { WordStory } from '../../src/shared/word-stories'

const W = 'http://schemas.openxmlformats.org/wordprocessingml/2006/main'
const W_STRICT = 'http://purl.oclc.org/ooxml/wordprocessingml/main'
const R = 'http://schemas.openxmlformats.org/officeDocument/2006/relationships'
const RELS = 'http://schemas.openxmlformats.org/package/2006/relationships'
const CT = 'http://schemas.openxmlformats.org/package/2006/content-types'
const sha = (data: Buffer | string) => 'sha256:' + createHash('sha256').update(data).digest('hex')

// Minimal signature-valid PNG (the media verifier checks signature + budget).
const PNG = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.alloc(24, 7)])
const GIF = Buffer.concat([Buffer.from('GIF89a', 'ascii'), Buffer.alloc(16, 3)])

const STYLES = `<w:styles xmlns:w="${W}">` +
  '<w:style w:type="paragraph" w:styleId="Heading1"><w:name w:val="heading 1"/></w:style>' +
  '<w:style w:type="character" w:styleId="Emphasis"><w:name w:val="Emphasis"/><w:rPr><w:i/></w:rPr></w:style>' +
  '<w:style w:type="character" w:styleId="Strong"><w:name w:val="Strong"/><w:rPr><w:b/></w:rPr></w:style>' +
  '<w:style w:type="table" w:styleId="TableGrid"><w:name w:val="Table Grid"/></w:style>' +
  '</w:styles>'
const NUMBERING = `<w:numbering xmlns:w="${W}">` +
  '<w:abstractNum w:abstractNumId="0"><w:lvl w:ilvl="0"><w:start w:val="1"/>' +
  '<w:numFmt w:val="decimal"/><w:lvlText w:val="%1."/></w:lvl></w:abstractNum>' +
  '<w:num w:numId="1"><w:abstractNumId w:val="0"/></w:num>' +
  '</w:numbering>'

function fixture(): OoxmlZipPart[] {
  return [
    { name: 'word/document.xml', data: Buffer.from(`<w:document xmlns:w="${W}" xmlns:r="${R}">` +
      '<w:body><w:p><w:r><w:t>Body</w:t></w:r></w:p><w:sectPr/></w:body></w:document>') },
    { name: 'word/_rels/document.xml.rels', data: Buffer.from(`<Relationships xmlns="${RELS}">` +
      `<Relationship Id="rIdS" Type="${R}/styles" Target="styles.xml"/>` +
      `<Relationship Id="rIdN" Type="${R}/numbering" Target="numbering.xml"/>` +
      '</Relationships>') },
    { name: '[Content_Types].xml', data: Buffer.from(`<Types xmlns="${CT}">` +
      '<Default Extension="png" ContentType="image/png"/>' +
      '<Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/>' +
      '<Override PartName="/word/styles.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.styles+xml"/>' +
      '<Override PartName="/word/numbering.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.numbering+xml"/>' +
      '</Types>') },
    { name: 'word/styles.xml', data: Buffer.from(STYLES) },
    { name: 'word/numbering.xml', data: Buffer.from(NUMBERING) },
    { name: 'word/media/image1.png', data: PNG },
    // Undeclared media never enters the trusted catalog.
    { name: 'word/media/image9.gif', data: GIF },
    // Unrelated captured content that must survive byte-for-byte.
    { name: 'customXml/item1.xml', data: Buffer.from('<payload xmlns="urn:example">keep me</payload>') }
  ]
}

const story = (model: unknown, variant: 'default' | 'first' | 'even' = 'default'): WordStory =>
  ({ kind: 'header', variant, model: model as Record<string, unknown> })

const RICH_MODEL = {
  type: 'doc',
  content: [
    { type: 'paragraph',
      attrs: { blockId: 'p-1', styleId: 'Heading1', wordNumbering: { numId: 1, ilvl: 0 }, textAlign: 'center' },
      content: [
        { type: 'text', text: 'Styled ', marks: [{ type: 'bold' }] },
        { type: WORD_STORY_IMAGE_NODE, attrs: { checksum: sha(PNG), mediaType: 'image/png', width: 32, height: 16, alt: 'Logo' } },
        { type: 'wordField', attrs: { kind: 'page', cached: '1' } }
      ] },
    { type: WORD_STORY_TABLE_NODE, attrs: { blockId: 't-1', styleId: 'TableGrid' }, content: [
      { type: WORD_STORY_TABLE_ROW_NODE, content: [
        { type: WORD_STORY_TABLE_CELL_NODE, content: [
          { type: 'paragraph', attrs: { blockId: 'c-1' }, content: [{ type: 'text', text: 'A' }] }] },
        { type: WORD_STORY_TABLE_CELL_NODE, content: [
          { type: 'paragraph', content: [{ type: 'text', text: 'B', marks: [{ type: 'italic' }] }] }] }
      ] },
      { type: WORD_STORY_TABLE_ROW_NODE, content: [
        { type: WORD_STORY_TABLE_CELL_NODE, content: [
          { type: 'paragraph', content: [{ type: 'text', text: 'C' }] }] },
        { type: WORD_STORY_TABLE_CELL_NODE, content: [{ type: 'paragraph', attrs: { blockId: 'c-4' } }] }
      ] }
    ] }
  ]
}

describe('rich story rendering: styles, lists, images and tables', () => {
  it('serializes source-bound bindings in schema order with drawing namespaces', () => {
    const parts = fixture()
    const ctx = wordStoryRichContext(parts, W)
    const { bytes, images } = renderRichWordStoryPart(story(RICH_MODEL), ctx)
    const xml = bytes.toString('utf8')
    expect(xml.startsWith(`<w:hdr xmlns:w="${W}" xmlns:r="${R}"`)).toBe(true)
    expect(xml).toContain('xmlns:wp="http://schemas.openxmlformats.org/drawingml/2006/wordprocessingDrawing"')
    expect(xml).toContain('<w:pStyle w:val="Heading1"/>')
    expect(xml).toContain('<w:numPr><w:ilvl w:val="0"/><w:numId w:val="1"/></w:numPr>')
    // CT_PPr order: pStyle before numPr before jc.
    expect(xml.indexOf('<w:pStyle')).toBeLessThan(xml.indexOf('<w:numPr'))
    expect(xml.indexOf('<w:numPr')).toBeLessThan(xml.indexOf('<w:jc w:val="center"/>'))
    expect(xml).toContain('<a:blip r:embed="lexicon-story-image-1"/>')
    expect(xml).toContain('<wp:extent cx="304800" cy="152400"/>')
    expect(xml).toContain('descr="Logo"')
    expect(xml).toContain('<w:tblStyle w:val="TableGrid"/>')
    expect(xml.match(/<w:gridCol\/>/g)).toHaveLength(2)
    expect(images).toEqual([
      { relationshipId: 'lexicon-story-image-1', target: 'media/image1.png', partName: 'word/media/image1.png', checksum: sha(PNG) }
    ])
  })

  it('omits drawing namespaces when the model has no images and renders blank explicitly', () => {
    const ctx = wordStoryRichContext(fixture(), W)
    const plain = renderRichWordStoryPart(story({ type: 'doc', content: [
      { type: 'paragraph', attrs: { styleId: 'Heading1' }, content: [{ type: 'text', text: 'x' }] }
    ] }), ctx)
    expect(plain.images).toEqual([])
    expect(plain.bytes.toString('utf8')).not.toContain('xmlns:wp')
    expect(plain.bytes.toString('utf8')).toContain('<w:pStyle w:val="Heading1"/>')
    expect(renderRichWordStoryPart(story({ type: 'doc', content: [] }), ctx).bytes.toString('utf8'))
      .toBe(`<w:hdr xmlns:w="${W}"><w:p/></w:hdr>`)
  })

  it('supports the strict namespace variant with matching drawing namespaces', () => {
    const ctx = wordStoryRichContext(fixture(), W_STRICT)
    const { bytes } = renderRichWordStoryPart(story({ type: 'doc', content: [
      { type: 'paragraph', content: [
        { type: WORD_STORY_IMAGE_NODE, attrs: { checksum: sha(PNG), mediaType: 'image/png', width: 8, height: 8 } }] }
    ] }), ctx)
    const xml = bytes.toString('utf8')
    expect(xml).toContain(`xmlns:w="${W_STRICT}"`)
    expect(xml).toContain('xmlns:wp="http://purl.oclc.org/ooxml/drawingml/wordprocessingDrawing"')
    expect(xml).toContain('xmlns:r="http://purl.oclc.org/ooxml/officeDocument/relationships"')
  })

  it('fails closed on unresolvable or forged bindings instead of inventing semantics', () => {
    const parts = fixture()
    const ctx = wordStoryRichContext(parts, W)
    const paragraph = (attrs: Record<string, unknown>) =>
      story({ type: 'doc', content: [{ type: 'paragraph', attrs, content: [{ type: 'text', text: 'x' }] }] })
    expect(() => renderRichWordStoryPart(paragraph({ styleId: 'Nope' }), ctx)).toThrow(/Unknown Word story style/)
    expect(() => renderRichWordStoryPart(paragraph({ styleId: 'Emphasis' }), ctx)).toThrow(/not a paragraph style/)
    expect(() => renderRichWordStoryPart(paragraph({ styleId: 'TableGrid' }), ctx)).toThrow(/not a paragraph style/)
    expect(() => renderRichWordStoryPart(paragraph({ wordNumbering: { numId: 99, ilvl: 0 } }), ctx))
      .toThrow(/Unknown Word story numbering instance/)
    expect(() => renderRichWordStoryPart(paragraph({ wordNumbering: { numId: 1, ilvl: 5 } }), ctx))
      .toThrow(/Unknown Word story numbering level/)
    // No numbering catalog at all.
    const noNumbering = { ...ctx, numbering: null }
    expect(() => renderRichWordStoryPart(paragraph({ wordNumbering: { numId: 1, ilvl: 0 } }), noNumbering))
      .toThrow(/numbering catalog/)
    // Unknown media checksum and undeclared media never resolve.
    const image = (checksum: string, mediaType: string) => story({ type: 'doc', content: [
      { type: 'paragraph', content: [{ type: WORD_STORY_IMAGE_NODE, attrs: { checksum, mediaType, width: 4, height: 4 } }] }
    ] })
    expect(() => renderRichWordStoryPart(image(sha('nope'), 'image/png'), ctx)).toThrow(/not trusted package content/)
    expect(() => renderRichWordStoryPart(image(sha(GIF), 'image/gif'), ctx))
      .toThrow(/not trusted package content/)
    // A forged checksum against tampered bytes refuses on re-verification.
    const tampered = { ...ctx, media: [{ partName: 'word/media/image1.png', checksum: sha('forged'), mediaType: 'image/png' as const }] }
    expect(() => renderRichWordStoryPart(image(sha('forged'), 'image/png'), tampered))
      .toThrow(/checksum does not match the package bytes/)
    // Tables with ragged rows, nested tables or in-cell fields fail model validation.
    expect(isWordStoryRichModel({ type: 'doc', content: [{ type: WORD_STORY_TABLE_NODE, content: [
      { type: WORD_STORY_TABLE_ROW_NODE, content: [{ type: WORD_STORY_TABLE_CELL_NODE }] },
      { type: WORD_STORY_TABLE_ROW_NODE, content: [{ type: WORD_STORY_TABLE_CELL_NODE }, { type: WORD_STORY_TABLE_CELL_NODE }] }
    ] }] })).toBe(false)
    expect(isWordStoryRichModel({ type: 'doc', content: [{ type: WORD_STORY_TABLE_NODE, content: [
      { type: WORD_STORY_TABLE_ROW_NODE, content: [{ type: WORD_STORY_TABLE_CELL_NODE, content: [
        { type: 'paragraph', content: [{ type: 'wordField', attrs: { kind: 'page', cached: '1' } }] }] }] }
    ] }] })).toBe(false)
    // The plain model contract stays untouched: rich envelopes opt in explicitly.
    expect(isWordStoryRichModel(RICH_MODEL)).toBe(true)
    expect(isWordRichStories({ version: 1, stories: [story(RICH_MODEL)] })).toBe(true)
  })
})

describe('rich story publication and proof', () => {
  it('ignores the inert shared structural-object default but refuses active or forged values', () => {
    for (const value of [null, true, false, 'true', {}]) {
      const parts = fixture()
      const before = parts.map(part => ({ name: part.name, data: Buffer.from(part.data) }))
      const model = { type: 'doc', content: [{ type: 'paragraph', attrs: { wordObjectStructural: value },
        content: [{ type: 'text', text: 'Plain header' }] }] }
      const publish = () => authorRichWordStoryPart(parts, story(model), wordStoryRichContext(parts, W))
      if (value === null) {
        expect(renderWordStoryPart(story(model), W).toString()).toContain('Plain header')
        const authored = publish()
        expect(authored.bytes.toString()).toContain('Plain header')
        expect(authored.bytes.toString()).not.toContain('wordObjectStructural')
      } else {
        expect(() => renderWordStoryPart(story(model), W)).toThrow()
        expect(publish).toThrow()
        expect(parts).toEqual(before)
      }
    }
  })

  it('publishes part, relationships and content types and proves the full model', () => {
    const parts = fixture()
    const before = new Map(parts.map(part => [part.name, part.data.toString('base64')]))
    const ctx = wordStoryRichContext(parts, W)
    const authored = authorRichWordStoryPart(parts, story(RICH_MODEL), ctx)
    expect(authored.relationshipId).toBe('lexicon-header-default-1')
    expect(authored.partName).toBe('word/lexicon-header-default-1.xml')
    expect(authored.relationshipsPart).toBe('word/_rels/lexicon-header-default-1.xml.rels')
    expect(authored.checksum).toBe(sha(authored.bytes))
    expect(authored.reference).toContain('<w:headerReference')
    const rels = parts.find(part => part.name === authored.relationshipsPart!)!.data.toString('utf8')
    expect(rels).toContain('Id="lexicon-story-image-1"')
    expect(rels).toContain(`Type="${R}/image"`)
    expect(rels).toContain('Target="media/image1.png"')
    expect(rels).not.toContain('TargetMode')
    const docRels = parts.find(part => part.name === 'word/_rels/document.xml.rels')!.data.toString('utf8')
    expect(docRels).toContain(`${R}/header`)
    const types = parts.find(part => part.name === '[Content_Types].xml')!.data.toString('utf8')
    expect(types).toContain('PartName="/word/lexicon-header-default-1.xml"')
    // Exact full-model candidate proof.
    expect(authored.proof.blockIds).toEqual(['p-1', 't-1'])
    expect(authored.proof.styles).toEqual(['Heading1'])
    expect(authored.proof.numbering).toEqual([{ numId: 1, ilvl: 0 }])
    expect(authored.proof.images).toEqual([{ relationshipId: 'lexicon-story-image-1', target: 'media/image1.png' }])
    expect(authored.proof.tables).toEqual([{ rows: 2, columns: 2 }])
    expect(authored.proof.fields.fields.map(field => [field.kind, field.cached, field.anchor.blockId]))
      .toEqual([['page', '1', 'p-1']])
    expect(authored.proof.text).toBe('Styled 1\nABC')
    expect(authored.proof.blank).toBe(false)
    // Unrelated story/body/media/package parts are preserved byte-for-byte.
    for (const [partName, data] of before) {
      if (partName === 'word/_rels/document.xml.rels' || partName === '[Content_Types].xml') continue
      expect(parts.find(part => part.name === partName)!.data.toString('base64')).toBe(data)
    }
    expect(parts.find(part => part.name === 'customXml/item1.xml')!.data.toString('utf8')).toContain('keep me')
    // Only additive changes in the two mutated parts.
    expect(docRels).toContain('Id="rIdS"')
    expect(types).toContain('PartName="/word/styles.xml"')
  })

  it('creates no relationships part for image-free stories and rejects context/package mismatch', () => {
    const parts = fixture()
    const ctx = wordStoryRichContext(parts, W)
    const authored = authorRichWordStoryPart(parts, story({ type: 'doc', content: [
      { type: 'paragraph', attrs: { styleId: 'Heading1' }, content: [{ type: 'text', text: 'plain' }] }
    ] }), ctx)
    expect(authored.relationshipsPart).toBeNull()
    expect(parts.some(part => part.name.endsWith('.rels') && part.name.includes('lexicon'))).toBe(false)
    const other = fixture()
    expect(() => authorRichWordStoryPart(other, story({ type: 'doc', content: [] }), ctx))
      .toThrow(/bound to the package under edit/)
  })

  it('fails the proof on block identity mismatch, dangling images and unknown blocks', () => {
    const parts = fixture()
    const ctx = wordStoryRichContext(parts, W)
    const { bytes } = renderRichWordStoryPart(story(RICH_MODEL), ctx)
    const rels = `<Relationships xmlns="${RELS}">` +
      `<Relationship Id="lexicon-story-image-1" Type="${R}/image" Target="media/image1.png"/></Relationships>`
    expect(() => proveRichWordStoryPart(bytes, 'header', ['p-1'], rels)).toThrow(/block identities/)
    expect(() => proveRichWordStoryPart(bytes, 'footer', richStoryModelBlockIds(RICH_MODEL as never), rels))
      .toThrow(/part root/)
    expect(() => proveRichWordStoryPart(bytes, 'header', richStoryModelBlockIds(RICH_MODEL as never), null))
      .toThrow(/no trusted relationship/)
    const dangling = `<Relationships xmlns="${RELS}">` +
      `<Relationship Id="other" Type="${R}/image" Target="media/image1.png"/></Relationships>`
    expect(() => proveRichWordStoryPart(bytes, 'header', richStoryModelBlockIds(RICH_MODEL as never), dangling))
      .toThrow(/dangling/)
    const external = `<Relationships xmlns="${RELS}">` +
      `<Relationship Id="lexicon-story-image-1" Type="${R}/image" Target="http://evil/x.png" TargetMode="External"/></Relationships>`
    expect(() => proveRichWordStoryPart(bytes, 'header', richStoryModelBlockIds(RICH_MODEL as never), external))
      .toThrow(/Invalid Word story relationship entry/)
    expect(() => proveRichWordStoryPart(Buffer.from(`<w:hdr xmlns:w="${W}"><w:sdt/></w:hdr>`), 'header', ['b-1'], null))
      .toThrow(/Unsupported rich Word story block/)
  })

  it('refuses to modify captured relationship graphs or unsafe targets', () => {
    const parts = fixture()
    parts.push({ name: 'word/header7.xml', data: Buffer.from(`<w:hdr xmlns:w="${W}"/>`) })
    parts.push({ name: 'word/_rels/header7.xml.rels', data: Buffer.from(`<Relationships xmlns="${RELS}"/>`) })
    const entry = { id: 'lexicon-story-image-1', type: `${R}/image`, target: 'media/image1.png' }
    expect(() => publishStoryRelationshipsPart(parts, 'word/header7.xml', [entry])).toThrow(/never modified/)
    expect(() => publishStoryRelationshipsPart(parts, 'word/nope.xml', [entry])).toThrow(/missing from the package/)
    expect(() => publishStoryRelationshipsPart(parts, 'word/header7.xml'.replace('header7', 'header7x'), [entry]))
      .toThrow(/missing from the package/)
    parts.push({ name: 'word/header8.xml', data: Buffer.from(`<w:hdr xmlns:w="${W}"/>`) })
    expect(() => publishStoryRelationshipsPart(parts, 'word/header8.xml', [{ ...entry, target: '../evil.png' }]))
      .toThrow(/Unsafe Word story relationship target/)
    expect(() => publishStoryRelationshipsPart(parts, 'word/header8.xml', [{ ...entry, target: 'http://evil/x.png' }]))
      .toThrow(/Unsafe Word story relationship target/)
    expect(() => publishStoryRelationshipsPart(parts, 'word/header8.xml', [{ ...entry, target: 'media/missing.png' }]))
      .toThrow(/missing from the package/)
    expect(() => publishStoryRelationshipsPart(parts, 'word/header8.xml', [{ ...entry, id: 'rId1' }]))
      .toThrow(/relationship id/)
    expect(() => publishStoryRelationshipsPart(parts, 'word/header8.xml', []))
      .toThrow(/at least one entry/)
    expect(publishStoryRelationshipsPart(parts, 'word/header8.xml', [entry])).toBe('word/_rels/header8.xml.rels')
  })
})

/** Block-identity-free, mark-order-insensitive projection for semantic round-trip comparison. */
function projection(model: unknown): unknown {
  const stripped = JSON.parse(JSON.stringify(model, (key, value) => {
    if (key === 'blockId') return undefined
    if (key === 'marks' && Array.isArray(value)) {
      return [...value].sort((a, b) => String(a.type).localeCompare(String(b.type)))
    }
    return value
  }))
  const clean = (node: unknown): void => {
    if (!node || typeof node !== 'object') return
    if (Array.isArray(node)) return node.forEach(clean)
    const record = node as Record<string, unknown>
    if (record.attrs && typeof record.attrs === 'object' && !Object.keys(record.attrs as object).length) {
      delete record.attrs
    }
    Object.values(record).forEach(clean)
  }
  clean(stripped)
  return stripped
}

describe('rich story semantic reimport', () => {
  it('reimports rendered parts semantically (styles, lists, images, tables, fields, marks)', () => {
    const parts = fixture()
    const ctx = wordStoryRichContext(parts, W)
    const authored = authorRichWordStoryPart(parts, story(RICH_MODEL), ctx)
    const relsXml = parts.find(part => part.name === authored.relationshipsPart!)!.data.toString('utf8')
    const reimported = importRichWordStoryPart(authored.bytes, relsXml, ctx)
    expect(isWordStoryRichModel(reimported)).toBe(true)
    expect(projection(reimported)).toEqual(projection(RICH_MODEL))
  })

  it('round-trips run marks and paragraph formatting through the canonical adapters', () => {
    const parts = fixture()
    const ctx = wordStoryRichContext(parts, W)
    const model = { type: 'doc', content: [
      { type: 'paragraph', attrs: { wordParagraphFormat: { version: 1, before: 120, after: 60, keepLines: true },
        keepWithNext: true, pageBreakBefore: false },
        content: [
          { type: 'text', text: 'fmt', marks: [
            { type: 'underline' }, { type: 'strike' },
            { type: 'textStyle', attrs: { color: '#00FF00', fontSize: '10pt' } },
            { type: 'highlight', attrs: { color: 'yellow' } },
            { type: 'wordLanguage', attrs: { latin: 'en-US' } }
          ] },
          { type: 'hardBreak' },
          { type: 'wordField', attrs: { kind: 'toc', levels: { from: 1, to: 3 }, cached: 'Contents' } },
          { type: 'wordField', attrs: { kind: 'ref', bookmark: 'Chapter1', hyperlink: true, cached: 'Ch 1', form: 'simple' } }
        ] }
    ] }
    const authored = authorRichWordStoryPart(parts, story(model), ctx)
    const reimported = importRichWordStoryPart(authored.bytes, null, ctx)
    expect(projection(reimported)).toEqual(projection(model))
  })

  it('refuses unmodeled content instead of flattening or inventing semantics', () => {
    const parts = fixture()
    const ctx = wordStoryRichContext(parts, W)
    const blank = `<Relationships xmlns="${RELS}"/>`
    // Unknown run property (smallCaps) is never silently dropped.
    expect(() => importRichWordStoryPart(Buffer.from(
      `<w:hdr xmlns:w="${W}"><w:p><w:r><w:rPr><w:smallCaps/></w:rPr><w:t>x</w:t></w:r></w:p></w:hdr>`), blank, ctx))
      .toThrow(/Unsupported Word story run property/)
    // Fields inside table cells are unrepresentable.
    expect(() => importRichWordStoryPart(Buffer.from(
      `<w:hdr xmlns:w="${W}"><w:tbl><w:tr><w:tc><w:p>` +
      '<w:r><w:fldChar w:fldCharType="begin"/></w:r>' +
      '<w:r><w:instrText xml:space="preserve"> PAGE </w:instrText></w:r>' +
      '<w:r><w:fldChar w:fldCharType="separate"/></w:r><w:r><w:t>1</w:t></w:r>' +
      '<w:r><w:fldChar w:fldCharType="end"/></w:r>' +
      '</w:p></w:tc></w:tr></w:tbl></w:hdr>'), blank, ctx))
      .toThrow(/field position|Unsupported/)
    // Arbitrary instructions never reimport as typed fields.
    expect(() => importRichWordStoryPart(Buffer.from(
      `<w:hdr xmlns:w="${W}"><w:p>` +
      '<w:r><w:fldChar w:fldCharType="begin"/></w:r>' +
      '<w:r><w:instrText xml:space="preserve"> DDE excel </w:instrText></w:r>' +
      '<w:r><w:fldChar w:fldCharType="separate"/></w:r><w:r><w:t>x</w:t></w:r>' +
      '<w:r><w:fldChar w:fldCharType="end"/></w:r>' +
      `</w:p></w:hdr>`), blank, ctx))
      .toThrow(/Unsupported Word story field instruction/)
    // Dangling image references and untrusted media refuse.
    const drawing = `<w:hdr xmlns:w="${W}" xmlns:r="${R}" xmlns:wp="http://schemas.openxmlformats.org/drawingml/2006/wordprocessingDrawing" xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main" xmlns:pic="http://schemas.openxmlformats.org/drawingml/2006/picture">` +
      '<w:p><w:r><w:drawing><wp:inline><wp:extent cx="9525" cy="9525"/><wp:docPr id="1" name="x"/>' +
      '<a:graphic><a:graphicData uri="http://schemas.openxmlformats.org/drawingml/2006/picture">' +
      '<pic:pic><pic:blipFill><a:blip r:embed="lexicon-story-image-1"/></pic:blipFill></pic:pic>' +
      '</a:graphicData></a:graphic></wp:inline></w:drawing></w:r></w:p></w:hdr>'
    expect(() => importRichWordStoryPart(Buffer.from(drawing), blank, ctx)).toThrow(/no trusted relationship/)
  })
})

describe('rich story character styles and tab stops', () => {
  it('authors character-style runs through the package catalog and reimports them', () => {
    const parts = fixture()
    const ctx = wordStoryRichContext(parts, W)
    const model = { type: 'doc', content: [
      { type: 'paragraph', attrs: { blockId: 'p-1' }, content: [
        { type: 'text', text: 'Styled',
          marks: [{ type: 'textStyle', attrs: { characterStyleId: 'Emphasis', color: '#00FF00' } }] }
      ] }
    ] }
    const authored = authorRichWordStoryPart(parts, story(model), ctx)
    const xml = authored.bytes.toString('utf8')
    // CT_RPr order: rStyle precedes the direct run properties.
    expect(xml).toContain('<w:rStyle w:val="Emphasis"/>')
    expect(xml.indexOf('<w:rStyle')).toBeLessThan(xml.indexOf('<w:color'))
    expect(authored.proof.characterStyles).toEqual(['Emphasis'])
    expect(projection(importRichWordStoryPart(authored.bytes, null, ctx))).toEqual(projection(model))
  })

  it('refuses unknown, mistyped, malformed or conflicting character style references', () => {
    const parts = fixture()
    const ctx = wordStoryRichContext(parts, W)
    const paragraph = (marks: Array<Record<string, unknown>>) => story({ type: 'doc', content: [
      { type: 'paragraph', content: [{ type: 'text', text: 'x', marks }] }
    ] })
    expect(() => renderRichWordStoryPart(paragraph([{ type: 'textStyle', attrs: { characterStyleId: 'Missing' } }]), ctx))
      .toThrow(/Unknown Word story style/)
    expect(() => renderRichWordStoryPart(paragraph([{ type: 'textStyle', attrs: { characterStyleId: 'Heading1' } }]), ctx))
      .toThrow(/not a character style/)
    expect(() => renderRichWordStoryPart(paragraph([{ type: 'textStyle', attrs: { characterStyleId: 'Bad!' } }]), ctx))
      .toThrow(/Invalid Word story character style reference/)
    expect(() => renderRichWordStoryPart(paragraph([
      { type: 'textStyle', attrs: { characterStyleId: 'Emphasis' } },
      { type: 'textStyle', attrs: { characterStyleId: 'Strong' } }
    ]), ctx)).toThrow(/Conflicting Word story character style references/)
    // The plain (non-rich) renderer never silently drops a character style.
    expect(() => renderWordStoryPart(paragraph([{ type: 'textStyle', attrs: { characterStyleId: 'Emphasis' } }]), W))
      .toThrow(/source-bound story renderer/)
  })

  it('authors custom tab stops, proves them and refuses unmodeled tab stops', () => {
    const parts = fixture()
    const ctx = wordStoryRichContext(parts, W)
    const model = { type: 'doc', content: [
      { type: 'paragraph', attrs: { blockId: 'p-1',
        wordParagraphFormat: { version: 1, tabs: [
          { position: 720, alignment: 'left' }, { position: 1440, alignment: 'right', leader: 'dot' }
        ] } },
        content: [{ type: 'text', text: 'ab' }] }
    ] }
    const authored = authorRichWordStoryPart(parts, story(model), ctx)
    expect(authored.bytes.toString('utf8')).toContain(
      '<w:tabs><w:tab w:pos="720" w:val="left"/><w:tab w:pos="1440" w:val="right" w:leader="dot"/></w:tabs>')
    expect(authored.proof.tabs).toEqual([[
      { position: 720, alignment: 'left' }, { position: 1440, alignment: 'right', leader: 'dot' }
    ]])
    expect(projection(importRichWordStoryPart(authored.bytes, null, ctx))).toEqual(projection(model))
    // A tab stop the modeled paragraph format cannot carry refuses instead of disappearing.
    expect(() => importRichWordStoryPart(Buffer.from(
      `<w:hdr xmlns:w="${W}"><w:p><w:pPr><w:tabs><w:tab/></w:tabs></w:pPr><w:r><w:t>x</w:t></w:r></w:p></w:hdr>`),
    null, ctx)).toThrow(/Unsupported Word story tab stops/)
  })

  it('records the authored table look and the paragraph tab sequence in the proof', () => {
    const parts = fixture()
    const ctx = wordStoryRichContext(parts, W)
    const authored = authorRichWordStoryPart(parts, story(RICH_MODEL), ctx)
    expect(authored.proof.tableLooks).toEqual([WORD_STORY_AUTHORED_TABLE_LOOK])
    expect(authored.proof.characterStyles).toEqual([])
    // One entry per paragraph in document order (top-level and table cells).
    expect(authored.proof.tabs).toEqual([null, null, null, null, null])
  })

  it('serializes modeled tab characters as w:tab elements and proves them per paragraph', () => {
    const parts = fixture()
    const ctx = wordStoryRichContext(parts, W)
    const model = { type: 'doc', content: [
      { type: 'paragraph', attrs: { blockId: 'p-1', wordParagraphFormat: { version: 1, tabs: [
        { position: 1440, alignment: 'left' }, { position: 4320, alignment: 'right', leader: 'dot' }
      ] } }, content: [{ type: 'text', text: 'Left\tMid\tRight' }] },
      { type: 'paragraph', attrs: { blockId: 'p-2' }, content: [{ type: 'text', text: 'Plain' }] }
    ] }
    const authored = authorRichWordStoryPart(parts, story(model), ctx)
    const xml = authored.bytes.toString('utf8')
    // Word's own tab element, never a literal tab inside w:t.
    expect(xml).toContain('<w:t>Left</w:t><w:tab/><w:t>Mid</w:t><w:tab/><w:t>Right</w:t>')
    expect(xml).not.toContain('\t')
    expect(xml).toContain('<w:tabs><w:tab w:pos="1440" w:val="left"/><w:tab w:pos="4320" w:val="right" w:leader="dot"/></w:tabs>')
    // The proof counts tab characters per paragraph in document order, so a
    // part that dropped or duplicated a tab cannot pass correspondence.
    expect(authored.proof.tabCharacters).toEqual([2, 0])
    expect(projection(importRichWordStoryPart(authored.bytes, null, ctx))).toEqual(projection(model))
    const untabbed = structuredClone(model)
    untabbed.content[0].content[0].text = 'Left Mid Right'
    const plainParts = fixture()
    const dropped = authorRichWordStoryPart(plainParts, story(untabbed), wordStoryRichContext(plainParts, W))
    expect(dropped.proof.tabCharacters).toEqual([0, 0])
    expect(() => verifyRichStoryModelCorrespondence(model, dropped.proof, []))
      .toThrow(/tab characters do not match/)
    // A tab inside a field cache is modeled (Word writes tabs in TOC results):
    // the rich import maps the source `w:tab` back into the cached text.
    const cachedPart = importRichWordStoryPart(Buffer.from(`<w:hdr xmlns:w="${W}"><w:p>` +
      '<w:r><w:fldChar w:fldCharType="begin"/></w:r><w:r><w:instrText>PAGE</w:instrText></w:r>' +
      '<w:r><w:fldChar w:fldCharType="separate"/></w:r><w:r><w:t>1</w:t></w:r><w:r><w:tab/></w:r>' +
      '<w:r><w:t>2</w:t></w:r><w:r><w:fldChar w:fldCharType="end"/></w:r></w:p></w:hdr>'), null, ctx) as {
      content: Array<{ content: Array<{ attrs: { cached: string } }> }> }
    expect(cachedPart.content[0].content[0].attrs.cached).toBe('1\t2')
  })
})
