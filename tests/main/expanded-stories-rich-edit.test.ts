import { createHash } from 'crypto'
import { describe, expect, it } from 'vitest'
import type { OoxmlZipPart } from '../../src/main/ooxml-zip'
import { wordStoryRichContext } from '../../src/main/ooxml/story-rich-authoring'
import { applyRichWordStoryEdit, prepareRichWordStoryEdit } from '../../src/main/ooxml/story-rich-edit'
import {
  WORD_STORY_IMAGE_NODE, WORD_STORY_TABLE_CELL_NODE, WORD_STORY_TABLE_NODE, WORD_STORY_TABLE_ROW_NODE
} from '../../src/shared/word-story-rich'
import type { WordStory } from '../../src/shared/word-stories'

const W = 'http://schemas.openxmlformats.org/wordprocessingml/2006/main'
const R = 'http://schemas.openxmlformats.org/officeDocument/2006/relationships'
const RELS = 'http://schemas.openxmlformats.org/package/2006/relationships'
const CT = 'http://schemas.openxmlformats.org/package/2006/content-types'
const WP = 'http://schemas.openxmlformats.org/drawingml/2006/wordprocessingDrawing'
const A = 'http://schemas.openxmlformats.org/drawingml/2006/main'
const PIC = 'http://schemas.openxmlformats.org/drawingml/2006/picture'
const sha = (data: Buffer | string) => 'sha256:' + createHash('sha256').update(data).digest('hex')

const PNG = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.alloc(24, 7)])
const GIF = Buffer.concat([Buffer.from('GIF89a', 'ascii'), Buffer.alloc(16, 3)])

const CAPTURED_HEADER = `<w:hdr xmlns:w="${W}" xmlns:r="${R}" xmlns:wp="${WP}" xmlns:a="${A}" xmlns:pic="${PIC}">` +
  '<w:p><w:pPr><w:pStyle w:val="Heading1"/></w:pPr>' +
  '<w:r><w:t>Captured</w:t></w:r>' +
  '<w:r><w:drawing><wp:inline distT="0" distB="0" distL="0" distR="0">' +
  '<wp:extent cx="304800" cy="152400"/><wp:effectExtent l="0" t="0" r="0" b="0"/>' +
  '<wp:docPr id="1" name="Logo" descr="Logo"/>' +
  '<wp:cNvGraphicFramePr><a:graphicFrameLocks noChangeAspect="1"/></wp:cNvGraphicFramePr>' +
  `<a:graphic><a:graphicData uri="${PIC}"><pic:pic>` +
  '<pic:nvPicPr><pic:cNvPr id="0" name="Logo"/><pic:cNvPicPr/></pic:nvPicPr>' +
  '<pic:blipFill><a:blip r:embed="rIdImg"/><a:stretch><a:fillRect/></a:stretch></pic:blipFill>' +
  '<pic:spPr><a:xfrm><a:off x="0" y="0"/><a:ext cx="304800" cy="152400"/></a:xfrm>' +
  '<a:prstGeom prst="rect"><a:avLst/></a:prstGeom></pic:spPr>' +
  '</pic:pic></a:graphicData></a:graphic></wp:inline></w:drawing></w:r></w:p>' +
  '<w:p><w:r><w:t>Second</w:t></w:r></w:p>' +
  '</w:hdr>'

function fixture(): OoxmlZipPart[] {
  return [
    { name: 'word/document.xml', data: Buffer.from(`<w:document xmlns:w="${W}" xmlns:r="${R}">` +
      '<w:body><w:p><w:r><w:t>Body</w:t></w:r></w:p>' +
      '<w:sectPr><w:headerReference w:type="default" r:id="h1"/></w:sectPr></w:body></w:document>') },
    { name: 'word/_rels/document.xml.rels', data: Buffer.from(`<Relationships xmlns="${RELS}">` +
      `<Relationship Id="rIdS" Type="${R}/styles" Target="styles.xml"/>` +
      `<Relationship Id="rIdN" Type="${R}/numbering" Target="numbering.xml"/>` +
      `<Relationship Id="h1" Type="${R}/header" Target="header1.xml"/>` +
      '</Relationships>') },
    { name: '[Content_Types].xml', data: Buffer.from(`<Types xmlns="${CT}">` +
      '<Default Extension="png" ContentType="image/png"/>' +
      '<Default Extension="gif" ContentType="image/gif"/>' +
      '<Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/>' +
      '<Override PartName="/word/styles.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.styles+xml"/>' +
      '<Override PartName="/word/numbering.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.numbering+xml"/>' +
      '</Types>') },
    { name: 'word/styles.xml', data: Buffer.from(`<w:styles xmlns:w="${W}">` +
      '<w:style w:type="paragraph" w:styleId="Heading1"><w:name w:val="heading 1"/></w:style>' +
      '<w:style w:type="table" w:styleId="TableGrid"><w:name w:val="Table Grid"/></w:style>' +
      '</w:styles>') },
    { name: 'word/numbering.xml', data: Buffer.from(`<w:numbering xmlns:w="${W}">` +
      '<w:abstractNum w:abstractNumId="0"><w:lvl w:ilvl="0"><w:start w:val="1"/>' +
      '<w:numFmt w:val="decimal"/><w:lvlText w:val="%1."/></w:lvl></w:abstractNum>' +
      '<w:num w:numId="1"><w:abstractNumId w:val="0"/></w:num></w:numbering>') },
    { name: 'word/header1.xml', data: Buffer.from(CAPTURED_HEADER) },
    { name: 'word/_rels/header1.xml.rels', data: Buffer.from(`<Relationships xmlns="${RELS}">` +
      `<Relationship Id="rIdImg" Type="${R}/image" Target="media/image1.png"/></Relationships>`) },
    { name: 'word/media/image1.png', data: PNG },
    { name: 'word/media/image2.gif', data: GIF }
  ]
}

const capturedStory = (): WordStory => ({
  kind: 'header', variant: 'default', relationshipId: 'h1', partName: 'word/header1.xml',
  checksum: sha(CAPTURED_HEADER), model: null
})

describe('captured rich story preparation', () => {
  it('reimports the captured part semantically with its bound media catalog', () => {
    const parts = fixture()
    const ctx = wordStoryRichContext(parts, W)
    const preparation = prepareRichWordStoryEdit(parts, capturedStory(), ctx)
    expect(preparation.partName).toBe('word/header1.xml')
    expect(preparation.relationshipsPart).toBe('word/_rels/header1.xml.rels')
    expect(preparation.media).toEqual([
      { relationshipId: 'rIdImg', target: 'media/image1.png', partName: 'word/media/image1.png',
        checksum: sha(PNG), mediaType: 'image/png' }
    ])
    expect(preparation.model).toEqual({ type: 'doc', content: [
      { type: 'paragraph', attrs: { blockId: 'story-block-1', styleId: 'Heading1' }, content: [
        { type: 'text', text: 'Captured' },
        { type: WORD_STORY_IMAGE_NODE,
          attrs: { checksum: sha(PNG), mediaType: 'image/png', width: 32, height: 16, alt: 'Logo' } }
      ] },
      { type: 'paragraph', attrs: { blockId: 'story-block-2' }, content: [{ type: 'text', text: 'Second' }] }
    ] })
    // Prepare is read-only: every part is untouched.
    expect(parts.find(part => part.name === 'word/header1.xml')!.data.toString('utf8')).toBe(CAPTURED_HEADER)
  })

  it('refuses stale checksums, unbound stories and unmodeled captured content', () => {
    const parts = fixture()
    const ctx = wordStoryRichContext(parts, W)
    expect(() => prepareRichWordStoryEdit(parts, { ...capturedStory(), checksum: sha('stale') }, ctx))
      .toThrow(/do not match the story checksum/)
    expect(() => prepareRichWordStoryEdit(parts, { kind: 'header', variant: 'default', model: null }, ctx))
      .toThrow(/bound captured story/)
    const foreign = fixture()
    foreign.find(part => part.name === 'word/header1.xml')!.data =
      Buffer.from(`<w:hdr xmlns:w="${W}"><w:sdt><w:p/></w:sdt></w:hdr>`)
    const foreignStory = { ...capturedStory(), checksum: sha(`<w:hdr xmlns:w="${W}"><w:sdt><w:p/></w:sdt></w:hdr>`) }
    expect(() => prepareRichWordStoryEdit(foreign, foreignStory, wordStoryRichContext(foreign, W)))
      .toThrow(/Unsupported rich Word story block/)
  })
})

describe('captured rich story apply', () => {
  const editedModel = {
    type: 'doc',
    content: [
      { type: 'paragraph', attrs: { blockId: 'p-1', styleId: 'Heading1', wordNumbering: { numId: 1, ilvl: 0 } },
        content: [
          { type: 'text', text: 'Edited' },
          { type: WORD_STORY_IMAGE_NODE,
            attrs: { checksum: sha(PNG), mediaType: 'image/png', width: 32, height: 16, alt: 'Logo' } },
          { type: 'wordField', attrs: { kind: 'page', cached: '2' } }
        ] },
      { type: WORD_STORY_TABLE_NODE, attrs: { blockId: 't-1', styleId: 'TableGrid' }, content: [
        { type: WORD_STORY_TABLE_ROW_NODE, content: [
          { type: WORD_STORY_TABLE_CELL_NODE, content: [{ type: 'paragraph', content: [{ type: 'text', text: 'X' }] }] },
          { type: WORD_STORY_TABLE_CELL_NODE, content: [{ type: 'paragraph' }] }
        ] }
      ] }
    ]
  }

  it('rewrites only the story part with the existing relationship graph intact', () => {
    const parts = fixture()
    const before = new Map(parts.map(part => [part.name, part.data.toString('base64')]))
    const ctx = wordStoryRichContext(parts, W)
    const applied = applyRichWordStoryEdit(parts, capturedStory(), editedModel, ctx)
    expect(applied.partName).toBe('word/header1.xml')
    expect(applied.previousChecksum).toBe(sha(CAPTURED_HEADER))
    expect(applied.checksum).toBe(sha(applied.bytes))
    const xml = applied.bytes.toString('utf8')
    // The existing relationship id is reused — no graph mutation.
    expect(xml).toContain('<a:blip r:embed="rIdImg"/>')
    expect(xml).not.toContain('lexicon-story-image')
    expect(xml).toContain('<w:pStyle w:val="Heading1"/>')
    expect(xml).toContain('<w:numPr><w:ilvl w:val="0"/><w:numId w:val="1"/></w:numPr>')
    expect(xml).toContain('<w:tblStyle w:val="TableGrid"/>')
    expect(xml).toContain(' PAGE ')
    // Proof correspondence.
    expect(applied.proof.styles).toEqual(['Heading1'])
    expect(applied.proof.numbering).toEqual([{ numId: 1, ilvl: 0 }])
    expect(applied.proof.images).toEqual([{ relationshipId: 'rIdImg', target: 'media/image1.png' }])
    expect(applied.proof.tables).toEqual([{ rows: 1, columns: 2 }])
    expect(applied.proof.fields.fields.map(field => [field.kind, field.cached, field.anchor.blockId]))
      .toEqual([['page', '2', 'p-1']])
    // Only the story part changed; the graph, media and unrelated parts are byte-identical.
    for (const [partName, data] of before) {
      if (partName === 'word/header1.xml') continue
      expect(parts.find(part => part.name === partName)!.data.toString('base64'), partName).toBe(data)
    }
    expect(parts.find(part => part.name === 'word/header1.xml')!.data.equals(applied.bytes)).toBe(true)
    // The applied bytes reimport semantically (round-trip already enforced inside apply).
    const preparation = prepareRichWordStoryEdit(parts, { ...capturedStory(), checksum: applied.checksum },
      wordStoryRichContext(parts, W))
    expect(preparation.model.content).toHaveLength(2)
  })

  it('reuses verified package media outside the story graph while preserving existing relationships', () => {
    const parts = fixture()
    const ctx = wordStoryRichContext(parts, W)
    const withForeignImage = { type: 'doc', content: [
      { type: 'paragraph', content: [
        { type: WORD_STORY_IMAGE_NODE, attrs: { checksum: sha(GIF), mediaType: 'image/gif', width: 4, height: 4 } }
      ] }
    ] }
    applyRichWordStoryEdit(parts, capturedStory(), withForeignImage, ctx)
    const relationships = parts.find(part => part.name === 'word/_rels/header1.xml.rels')!.data.toString()
    expect(relationships).toContain(`Id="rIdImg" Type="${R}/image" Target="media/image1.png"`)
    expect(relationships).toContain('Target="media/image2.gif"')
    expect(parts.find(part => part.name === 'word/media/image2.gif')!.data).toEqual(GIF)
  })
  it('refuses unknown media and invalid/stale models without mutating', () => {
    const parts = fixture(), ctx = wordStoryRichContext(parts, W)
    const unknown = { type: 'doc', content: [{ type: 'paragraph', content: [{
      type: WORD_STORY_IMAGE_NODE, attrs: { checksum: sha('missing'), mediaType: 'image/gif', width: 4, height: 4 }
    }] }] }
    expect(() => applyRichWordStoryEdit(parts, capturedStory(), unknown, ctx)).toThrow()
    expect(() => applyRichWordStoryEdit(parts, capturedStory(), { type: 'doc', content: [{ type: 'sdt' }] }, ctx))
      .toThrow(/Invalid rich Word story model/)
    expect(() => applyRichWordStoryEdit(parts, { ...capturedStory(), checksum: sha('stale') }, editedModel, ctx))
      .toThrow(/do not match the story checksum/)
    // Nothing mutated on refusal.
    expect(parts.find(part => part.name === 'word/header1.xml')!.data.toString('utf8')).toBe(CAPTURED_HEADER)
  })
})

/** Captured story whose single table carries a non-authored `w:tblLook`. */
const TABLE_HEADER = `<w:hdr xmlns:w="${W}">` +
  '<w:p><w:r><w:t>Captured</w:t></w:r></w:p>' +
  '<w:tbl><w:tblPr><w:tblStyle w:val="TableGrid"/>' +
  '<w:tblLook w:firstRow="0" w:lastRow="1" w:firstColumn="0" w:lastColumn="0" w:noHBand="1" w:noVBand="1"/></w:tblPr>' +
  '<w:tblGrid><w:gridCol/><w:gridCol/></w:tblGrid>' +
  '<w:tr><w:tc><w:p><w:r><w:t>A</w:t></w:r></w:p></w:tc><w:tc><w:p><w:r><w:t>B</w:t></w:r></w:p></w:tc></w:tr>' +
  '<w:tr><w:tc><w:p><w:r><w:t>C</w:t></w:r></w:p></w:tc><w:tc><w:p><w:r><w:t>D</w:t></w:r></w:p></w:tc></w:tr>' +
  '</w:tbl></w:hdr>'

function tableFixture(header = TABLE_HEADER): OoxmlZipPart[] {
  return [
    { name: 'word/document.xml', data: Buffer.from(`<w:document xmlns:w="${W}" xmlns:r="${R}">` +
      '<w:body><w:p><w:r><w:t>Body</w:t></w:r></w:p>' +
      '<w:sectPr><w:headerReference w:type="default" r:id="h1"/></w:sectPr></w:body></w:document>') },
    { name: 'word/_rels/document.xml.rels', data: Buffer.from(`<Relationships xmlns="${RELS}">` +
      `<Relationship Id="rIdS" Type="${R}/styles" Target="styles.xml"/>` +
      `<Relationship Id="h1" Type="${R}/header" Target="header1.xml"/>` +
      '</Relationships>') },
    { name: '[Content_Types].xml', data: Buffer.from(`<Types xmlns="${CT}">` +
      '<Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/>' +
      '<Override PartName="/word/styles.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.styles+xml"/>' +
      '</Types>') },
    { name: 'word/styles.xml', data: Buffer.from(`<w:styles xmlns:w="${W}">` +
      '<w:style w:type="paragraph" w:styleId="Heading1"><w:name w:val="heading 1"/></w:style>' +
      '<w:style w:type="character" w:styleId="Emphasis"><w:name w:val="Emphasis"/><w:rPr><w:i/></w:rPr></w:style>' +
      '<w:style w:type="table" w:styleId="TableGrid"><w:name w:val="Table Grid"/></w:style>' +
      '</w:styles>') },
    { name: 'word/header1.xml', data: Buffer.from(header) }
  ]
}

const tableStory = (): WordStory => ({
  kind: 'header', variant: 'default', relationshipId: 'h1', partName: 'word/header1.xml',
  checksum: sha(TABLE_HEADER), model: null
})

/** Edited model mirroring the captured table, with optional extra paragraph bindings. */
function tableModel(paragraph: Record<string, unknown> = {}): Record<string, unknown> {
  const cells = ['A', 'B', 'C', 'D']
  return { type: 'doc', content: [
    { type: 'paragraph', attrs: { blockId: 'p-1', ...paragraph }, content: [{ type: 'text', text: 'Captured' }] },
    { type: WORD_STORY_TABLE_NODE, attrs: { blockId: 't-1', styleId: 'TableGrid' }, content: [0, 1].map(row => ({
      type: WORD_STORY_TABLE_ROW_NODE, content: [0, 1].map(column => ({
        type: WORD_STORY_TABLE_CELL_NODE,
        content: [{ type: 'paragraph', content: [{ type: 'text', text: cells[row * 2 + column] }] }]
      }))
    })) }
  ] }
}

describe('captured rich story table look and style preservation', () => {
  it('preserves the captured table look instead of substituting the authored look', () => {
    const parts = tableFixture()
    const ctx = wordStoryRichContext(parts, W)
    const applied = applyRichWordStoryEdit(parts, tableStory(), tableModel(), ctx)
    const xml = applied.bytes.toString('utf8')
    expect(xml).toContain('<w:tblLook w:firstRow="0" w:lastRow="1" w:firstColumn="0" w:lastColumn="0" w:noHBand="1" w:noVBand="1"/>')
    expect(applied.proof.tableLooks).toEqual([
      { firstRow: false, lastRow: true, firstColumn: false, lastColumn: false, noHBand: true, noVBand: true }
    ])
    // The captured graph and every other part stay intact.
    expect(parts.find(part => part.name === 'word/document.xml')!.data.toString('utf8')).toContain('Body')
  })

  it('keeps an absent captured table look absent', () => {
    const header = TABLE_HEADER.replace(/<w:tblLook[^/]*\/>/, '')
    const parts = tableFixture(header)
    const ctx = wordStoryRichContext(parts, W)
    const story = { ...tableStory(), checksum: sha(header) }
    const applied = applyRichWordStoryEdit(parts, story, tableModel(), ctx)
    expect(applied.bytes.toString('utf8')).not.toContain('<w:tblLook')
    expect(applied.proof.tableLooks).toEqual([null])
  })

  it('refuses to reattribute a table look when a grown table set changed the captured prefix geometry', () => {
    const parts = tableFixture()
    const ctx = wordStoryRichContext(parts, W)
    const model = tableModel()
    const rows = (model.content as Array<Record<string, unknown>>)
    const smallTable = { type: WORD_STORY_TABLE_NODE, attrs: { blockId: 't-2', styleId: 'TableGrid' }, content: [
      { type: WORD_STORY_TABLE_ROW_NODE, content: [
        { type: WORD_STORY_TABLE_CELL_NODE, content: [{ type: 'paragraph', content: [{ type: 'text', text: 'X' }] }] }
      ] }
    ] }
    const first = (rows[1] as { content: unknown[] })
    first.content = first.content.slice(0, 1)
    ;(first.content[0] as { content: unknown[] }).content = (first.content[0] as { content: unknown[] }).content.slice(0, 1)
    rows.push(smallTable)
    expect(() => applyRichWordStoryEdit(parts, tableStory(), model, ctx))
      .toThrow(/reattribute the table look/)
  })

  it('authors character-style runs and tab stops into a captured story part', () => {
    const parts = tableFixture()
    const ctx = wordStoryRichContext(parts, W)
    const model = tableModel({
      wordParagraphFormat: { version: 1, tabs: [{ position: 720, alignment: 'left' }] }
    })
    const paragraph = (model.content as Array<Record<string, unknown>>)[0] as { content: Array<Record<string, unknown>> }
    paragraph.content = [{ type: 'text', text: 'Captured',
      marks: [{ type: 'textStyle', attrs: { characterStyleId: 'Emphasis' } }] }]
    const applied = applyRichWordStoryEdit(parts, tableStory(), model, ctx)
    const xml = applied.bytes.toString('utf8')
    expect(xml).toContain('<w:rStyle w:val="Emphasis"/>')
    expect(xml).toContain('<w:tabs><w:tab w:pos="720" w:val="left"/></w:tabs>')
    expect(applied.proof.characterStyles).toEqual(['Emphasis'])
    expect(applied.proof.tabs[0]).toEqual([{ position: 720, alignment: 'left' }])
    const preparation = prepareRichWordStoryEdit(parts, { ...tableStory(), checksum: applied.checksum },
      wordStoryRichContext(parts, W))
    expect(preparation.model.content).toHaveLength(2)
    // Unknown character styles refuse instead of serializing a dangling reference.
    const unknown = tableModel()
    const unknownParagraph = (unknown.content as Array<Record<string, unknown>>)[0] as { content: Array<Record<string, unknown>> }
    unknownParagraph.content = [{ type: 'text', text: 'Captured',
      marks: [{ type: 'textStyle', attrs: { characterStyleId: 'Missing' } }] }]
    expect(() => applyRichWordStoryEdit(parts, { ...tableStory(), checksum: applied.checksum }, unknown, ctx))
      .toThrow(/Unknown Word story style/)
  })

  it('round-trips REF case/number switches, TOC omit/style/bookmark switches, and multi-line TOC field caches', () => {
    const parts = tableFixture()
    const ctx = wordStoryRichContext(parts, W)
    const model = tableModel()
    const paragraph = (model.content as Array<Record<string, unknown>>)[0] as { content: Array<Record<string, unknown>> }
    paragraph.content = [
      { type: 'wordField', attrs: { kind: 'ref', bookmark: 'Chap1', hyperlink: true,
        caseFormat: 'Upper', form: 'complex', cached: 'CHAPTER ONE' } },
      { type: 'text', text: ' ' },
      { type: 'wordField', attrs: { kind: 'toc', levels: { from: 1, to: 3 }, hyperlink: true,
        omitLevels: { from: 2, to: 2 }, styleMappings: [{ style: 'AppendixHeading', level: 1 }],
        scopeBookmark: 'PartA', form: 'complex', cached: '1. Intro\t1\n1.1 Scope\n2. Appendix\t5' } }
    ]
    const applied = applyRichWordStoryEdit(parts, tableStory(), model, ctx)
    const xml = applied.bytes.toString('utf8')
    expect(xml).toContain(' REF Chap1 \\h \\* Upper ')
    expect(xml).toContain(' TOC \\o &quot;1-3&quot; \\h \\n 2-2 \\t &quot;AppendixHeading,1&quot; \\b PartA \\z \\u ')
    expect(xml).toContain('<w:tab/>')
    expect(xml).toContain('<w:br/>')
    const reopened = prepareRichWordStoryEdit(parts, { ...tableStory(), checksum: applied.checksum },
      wordStoryRichContext(parts, W))
    const reopenedParagraph = (reopened.model.content as Array<Record<string, unknown>>)[0] as {
      content: Array<Record<string, unknown>>
    }
    expect(reopenedParagraph.content[0]).toMatchObject({
      type: 'wordField',
      attrs: { kind: 'ref', bookmark: 'Chap1', hyperlink: true,
        caseFormat: 'Upper', cached: 'CHAPTER ONE' }
    })
    expect(reopenedParagraph.content[2]).toMatchObject({
      type: 'wordField',
      attrs: { kind: 'toc', levels: { from: 1, to: 3 }, hyperlink: true,
        omitLevels: { from: 2, to: 2 }, styleMappings: [{ style: 'AppendixHeading', level: 1 }],
        scopeBookmark: 'PartA', cached: '1. Intro\t1\n1.1 Scope\n2. Appendix\t5' }
    })
  })
})
