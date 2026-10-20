import { createHash } from 'crypto'
import { describe, expect, it } from 'vitest'
import { readZipParts, writeZipParts } from '../../src/main/ooxml-zip'
import { importWordFidelity, exportWordFidelity } from '../../src/main/word-fidelity'
import { canonicalModelHTML } from '../../src/main/canonical-model'

const W = 'http://schemas.openxmlformats.org/wordprocessingml/2006/main'
const RELS = 'http://schemas.openxmlformats.org/officeDocument/2006/relationships'
const PNG = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.from('integration-png')])
const PNG2 = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.from('replacement-png-bytes')])
const sha = (value: string | Buffer) => 'sha256:' + createHash('sha256').update(value).digest('hex')

interface Part { name: string; data: Buffer }
/** Real ZIP package with one-section document, optional relationships and extra parts. */
function buildPackage(body: string, options: { rels?: string; types?: string; extras?: Part[]; settings?: string; sectPr?: string } = {}): Buffer {
  const settingsRel = options.settings !== undefined
    ? `<Relationship Id="rIdSettings" Type="${RELS}/settings" Target="settings.xml"/>` : ''
  const parts: Part[] = [
    { name: 'word/document.xml', data: Buffer.from(
      `<w:document xmlns:w="${W}" xmlns:r="${RELS}"><w:body>${body}` +
      (options.sectPr ?? '<w:sectPr><w:pgSz w:w="12240"/></w:sectPr>') + '</w:body></w:document>') },
    { name: 'word/_rels/document.xml.rels', data: Buffer.from(
      `<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">${options.rels ?? ''}${settingsRel}</Relationships>`) },
    { name: '[Content_Types].xml', data: Buffer.from(
      '<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">' +
      '<Default Extension="xml" ContentType="application/xml"/><Default Extension="png" ContentType="image/png"/>' +
      (options.types ?? '') + '</Types>') },
    ...(options.settings !== undefined
      ? [{ name: 'word/settings.xml', data: Buffer.from(`<w:settings xmlns:w="${W}">${options.settings}</w:settings>`) }] : []),
    ...(options.extras ?? [])
  ]
  return writeZipParts(parts)
}
const part = (bytes: Buffer, name: string) => readZipParts(bytes).find(item => item.name === name)!.data
const clone = <T>(value: T): T => structuredClone(value)

// ─── Complex tables ───

const COMPLEX_TABLE =
  '<w:tbl><w:tblPr><w:tblW w:w="4320" w:type="dxa"/><w:tblLayout w:type="fixed"/></w:tblPr>' +
  '<w:tblGrid><w:gridCol w:w="2160"/><w:gridCol w:w="2160"/></w:tblGrid>' +
  '<w:tr><w:trPr><w:tblHeader/></w:trPr>' +
  '<w:tc><w:tcPr><w:tcW w:w="4320" w:type="dxa"/><w:gridSpan w:val="2"/></w:tcPr><w:p><w:r><w:t>Head</w:t></w:r></w:p></w:tc></w:tr>' +
  '<w:tr><w:tc><w:tcPr><w:tcW w:w="2160" w:type="dxa"/></w:tcPr><w:p><w:r><w:t>A1</w:t></w:r></w:p></w:tc>' +
  '<w:tc><w:tcPr><w:tcW w:w="2160" w:type="dxa"/><w:vMerge w:val="restart"/></w:tcPr><w:p><w:r><w:t>A2</w:t></w:r></w:p></w:tc></w:tr>' +
  '<w:tr><w:tc><w:tcPr><w:tcW w:w="2160" w:type="dxa"/></w:tcPr><w:p><w:r><w:t>B1</w:t></w:r></w:p></w:tc>' +
  '<w:tc><w:tcPr><w:tcW w:w="2160" w:type="dxa"/><w:vMerge/></w:tcPr><w:p/></w:tc></w:tr></w:tbl>'
const tablePackage = () => buildPackage(`<w:p><w:r><w:t>Before</w:t></w:r></w:p>${COMPLEX_TABLE}`)

describe('complex table integration', () => {
  it('imports merged tables with layout/repeat-header metadata and round-trips a no-op exactly', () => {
    const bytes = tablePackage()
    const model = importWordFidelity(bytes) as any
    const table = model.content[1]
    expect(table.type).toBe('table')
    expect(table.attrs.wordTableLayout).toEqual({ version: 1, columns: [2160, 2160], layout: 'fixed', width: 4320 })
    expect(table.content[0].attrs.wordRepeatHeader).toBe(true)
    expect(table.content[0].content[0].attrs.colspan).toBe(2)
    expect(table.content[1].content[1].attrs.rowspan).toBe(2)
    expect(canonicalModelHTML(model)).toContain('data-word-table-layout')
    expect(exportWordFidelity(bytes, model, model)).toEqual(bytes)
  })

  it('edits merged-cell text with consecutive saves and keeps table properties byte-stable', () => {
    const bytes = tablePackage()
    const baseline = importWordFidelity(bytes) as any
    const next = clone(baseline)
    next.content[1].content[0].content[0].content[0].content[0].text = 'Head edited'
    const output = exportWordFidelity(bytes, baseline, next)
    const xml = part(output, 'word/document.xml').toString()
    expect(xml.replace(/<[^>]+>/g, '')).toContain('Head edited')
    expect(xml).toContain('<w:gridSpan w:val="2"/>')
    expect(xml).toContain('<w:tblLayout w:type="fixed"/>')
    const second = importWordFidelity(output) as any
    expect(second.content[1].content[0].content[0].content[0].content[0].text).toBe('Head edited')
    const third = clone(second)
    third.content[1].content[2].content[0].content[0].content[0].text = 'B1 edited'
    const output2 = exportWordFidelity(output, second, third)
    expect(part(output2, 'word/document.xml').toString().replace(/<[^>]+>/g, '')).toContain('B1 edited')
    expect((importWordFidelity(output2) as any).content[1].attrs.wordTableLayout).toEqual(second.content[1].attrs.wordTableLayout)
  })

  it('keeps historical opaque table baselines exportable alongside body edits', () => {
    const bytes = tablePackage()
    const model = importWordFidelity(bytes) as any
    // Simulate a historical sidecar captured before complex tables were modeled.
    const historical = clone(model)
    historical.content[1] = { type: 'wordPreservedBlock', attrs: {
      wordBlock: 1, blockId: 'historical-table', checksum: sha(COMPLEX_TABLE), label: 'HeadA1A2B1' } }
    const next = clone(historical)
    next.content[0].content[0].text = 'After'
    const output = exportWordFidelity(bytes, historical, next)
    expect(part(output, 'word/document.xml').toString()).toContain(COMPLEX_TABLE)
    expect(part(output, 'word/document.xml').toString()).toContain('After')
    expect(exportWordFidelity(bytes, historical, historical)).toEqual(bytes)
  })

  it('keeps historical plain tables on the legacy path without layout metadata', () => {
    const bytes = buildPackage('<w:p><w:r><w:t>x</w:t></w:r></w:p>' +
      '<w:tbl><w:tr><w:tc><w:p><w:r><w:t>Cell</w:t></w:r></w:p></w:tc></w:tr></w:tbl>')
    const model = importWordFidelity(bytes) as any
    expect(model.content[1].type).toBe('table')
    expect(model.content[1].attrs.wordTableLayout ?? null).toBeNull()
    expect(exportWordFidelity(bytes, model, model)).toEqual(bytes)
  })
})

// ─── Images ───

const INLINE_IMAGE =
  '<w:p><w:r><w:drawing><wp:inline xmlns:wp="http://schemas.openxmlformats.org/drawingml/2006/wordprocessingDrawing">' +
  '<wp:extent cx="952500" cy="476250"/><wp:docPr id="1" name="pic" descr="Caption"/>' +
  '<a:graphic xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main">' +
  '<a:graphicData uri="http://schemas.openxmlformats.org/drawingml/2006/picture">' +
  '<pic:pic xmlns:pic="http://schemas.openxmlformats.org/drawingml/2006/picture">' +
  '<pic:nvPicPr><pic:cNvPr id="0" name="image1.png"/><pic:cNvPicPr/></pic:nvPicPr>' +
  `<pic:blipFill><a:blip r:embed="rId10"/><a:stretch><a:fillRect/></a:stretch></pic:blipFill>` +
  '<pic:spPr><a:xfrm><a:off x="0" y="0"/><a:ext cx="952500" cy="476250"/></a:xfrm>' +
  '<a:prstGeom prst="rect"><a:avLst/></a:prstGeom></pic:spPr></pic:pic>' +
  '</a:graphicData></a:graphic></wp:inline></w:drawing></w:r></w:p>'
const imagePackage = () => buildPackage(`<w:p><w:r><w:t>Before</w:t></w:r></w:p>${INLINE_IMAGE}`, {
  rels: `<Relationship Id="rId10" Type="${RELS}/image" Target="media/image1.png"/>`,
  extras: [{ name: 'word/media/image1.png', data: PNG }]
})

describe('image integration', () => {
  it('imports a verified inline image with binding and round-trips a no-op exactly', () => {
    const bytes = imagePackage()
    const model = importWordFidelity(bytes) as any
    const image = model.content[1]
    expect(image.type).toBe('image')
    expect(image.attrs.wordBlock).toBe(1)
    expect(image.attrs.width).toBe(100)
    expect(image.attrs.height).toBe(50)
    expect(image.attrs.alt).toBe('Caption')
    expect(image.attrs.src).toMatch(/^data:image\/png;base64,/)
    expect(image.attrs.wordImage).toMatchObject({ version: 1, relationshipId: 'rId10',
      partName: 'word/media/image1.png', mediaType: 'image/png', widthEmu: 952500, heightEmu: 476250, alt: 'Caption' })
    expect(image.attrs.wordImage.checksum).toBe(sha(PNG))
    expect(canonicalModelHTML(model)).toContain('data-word-image')
    expect(exportWordFidelity(bytes, model, model)).toEqual(bytes)
  })

  it('edits alt text and dimensions with consecutive verified saves', () => {
    const bytes = imagePackage()
    const baseline = importWordFidelity(bytes) as any
    const next = clone(baseline)
    next.content[1].attrs.alt = 'Updated alt'
    next.content[1].attrs.width = 200
    next.content[1].attrs.height = 100
    const output = exportWordFidelity(bytes, baseline, next)
    const xml = part(output, 'word/document.xml').toString()
    expect(xml).toContain('descr="Updated alt"')
    expect(xml).toContain('cx="1905000"')
    expect(part(output, 'word/media/image1.png')).toEqual(PNG)
    const reimported = importWordFidelity(output) as any
    expect(reimported.content[1].attrs.alt).toBe('Updated alt')
    expect(reimported.content[1].attrs.wordImage.widthEmu).toBe(1905000)
    const third = clone(reimported)
    third.content[1].attrs.alt = 'Second alt'
    const output2 = exportWordFidelity(output, reimported, third)
    expect(part(output2, 'word/document.xml').toString()).toContain('descr="Second alt"')
  })

  it('replaces media bytes with verified data and derives a fresh checksum binding', () => {
    const bytes = imagePackage()
    const baseline = importWordFidelity(bytes) as any
    const next = clone(baseline)
    next.content[1].attrs.src = `data:image/png;base64,${PNG2.toString('base64')}`
    const output = exportWordFidelity(bytes, baseline, next)
    expect(part(output, 'word/media/image1.png')).toEqual(PNG2)
    const reimported = importWordFidelity(output) as any
    expect(reimported.content[1].attrs.wordImage.checksum).toBe(sha(PNG2))
    expect(reimported.content[1].attrs.src).toBe(`data:image/png;base64,${PNG2.toString('base64')}`)
  })

  it('inserts a new source image additively and refuses bound-image spoofing', () => {
    const bytes = buildPackage('<w:p><w:r><w:t>Before</w:t></w:r></w:p>')
    const baseline = importWordFidelity(bytes) as any
    const next = clone(baseline)
    next.content.push({ type: 'image', attrs: { blockId: 'new-image-1',
      src: `data:image/png;base64,${PNG.toString('base64')}`, alt: 'Inserted', width: 100, height: 50 } })
    const output = exportWordFidelity(bytes, baseline, next)
    const reimported = importWordFidelity(output) as any
    const inserted = reimported.content[1]
    expect(inserted.type).toBe('image')
    expect(inserted.attrs.alt).toBe('Inserted')
    expect(inserted.attrs.wordImage.relationshipId).toBe('lexicon-image-1')
    expect(part(output, 'word/media/lexicon-image-1.png')).toEqual(PNG)
    // A forged binding on an unbound block is refused.
    const spoofed = clone(baseline)
    spoofed.content.push({ type: 'image', attrs: { blockId: 'spoofed', wordBlock: 0,
      src: `data:image/png;base64,${PNG.toString('base64')}`, width: 100, height: 50 } })
    expect(() => exportWordFidelity(bytes, baseline, spoofed)).toThrow(/Unbound Word image/)
  })

  it('keeps anchored and mixed-drawing paragraphs opaque', () => {
    const anchored = INLINE_IMAGE.replace('wp:inline', 'wp:anchor').replace('</wp:inline>', '</wp:anchor>')
      .replace('<wp:extent', '<wp:anchor'.includes('x') ? '' : '<wp:extent') // keep extent inside anchor
    const bytes = buildPackage(anchored + '<w:p><w:r><w:t>Text</w:t></w:r><w:r><w:drawing/></w:r></w:p>', {
      rels: `<Relationship Id="rId10" Type="${RELS}/image" Target="media/image1.png"/>`,
      extras: [{ name: 'word/media/image1.png', data: PNG }]
    })
    const model = importWordFidelity(bytes) as any
    // Anchored standalone pictures now import as source-bound paragraphs
    // (one physical block : one model block, inline-only anchoredImage);
    // unparseable drawings stay opaque preserved blocks.
    expect(model.content.map((node: any) => node.type)).toEqual(['paragraph', 'wordPreservedBlock'])
    expect(model.content[0].attrs.wordAnchorStandalone).toBeDefined()
    expect(model.content[0].content.map((child: any) => child.type)).toEqual(['anchoredImage'])
    expect(exportWordFidelity(bytes, model, model)).toEqual(bytes)
  })
})

// ─── Notes ───

const FOOTNOTES =
  `<w:footnotes xmlns:w="${W}">` +
  '<w:footnote w:type="separator" w:id="-1"><w:p><w:r><w:separator/></w:r></w:p></w:footnote>' +
  '<w:footnote w:type="continuationSeparator" w:id="0"><w:p><w:r><w:continuationSeparator/></w:r></w:p></w:footnote>' +
  '<w:footnote w:id="1"><w:p><w:r><w:t>First note</w:t></w:r></w:p></w:footnote>' +
  '<w:footnote w:id="2"><w:p><w:r><w:t>Styled</w:t></w:r></w:p><w:tbl/></w:footnote>' +
  '</w:footnotes>'
const notesPackage = () => buildPackage(
  '<w:p><w:r><w:t>Body</w:t></w:r><w:r><w:footnoteReference w:id="1"/></w:r>' +
  '<w:r><w:footnoteReference w:id="2"/></w:r></w:p><w:p><w:r><w:t>Second</w:t></w:r></w:p>', {
    rels: `<Relationship Id="rId5" Type="${RELS}/footnotes" Target="footnotes.xml"/>`,
    types: '<Override PartName="/word/footnotes.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.footnotes+xml"/>',
    extras: [{ name: 'word/footnotes.xml', data: Buffer.from(FOOTNOTES) }]
  })

describe('note story integration', () => {
  it('imports references, bodies and bindings; round-trips a no-op exactly', () => {
    const bytes = notesPackage()
    const model = importWordFidelity(bytes) as any
    const paragraph = model.content[0]
    expect(paragraph.type).toBe('paragraph')
    expect(paragraph.content.map((node: any) => node.type)).toEqual(['text', 'footnoteReference', 'footnoteReference'])
    expect(paragraph.content[1].attrs).toMatchObject({ id: 'fn-word-footnote-1', number: 1 })
    const bodies = model.content.filter((node: any) => node.type === 'footnoteContent')
    expect(bodies.map((node: any) => node.attrs.id)).toEqual(['fn-word-footnote-1', 'fn-word-footnote-2'])
    expect(bodies[0].content[0].text).toBe('First note')
    expect(model.attrs.wordNotes.footnotes.notes).toEqual([
      { id: 'fn-word-footnote-1', noteId: 1 }, { id: 'fn-word-footnote-2', noteId: 2, readOnly: true }])
    expect(canonicalModelHTML(model)).toContain('footnote-reference')
    expect(exportWordFidelity(bytes, model, model)).toEqual(bytes)
  })

  it('edits note bodies and referencing paragraph text with consecutive saves', () => {
    const bytes = notesPackage()
    const baseline = importWordFidelity(bytes) as any
    const next = clone(baseline)
    next.content.find((node: any) => node.type === 'footnoteContent' && node.attrs.id === 'fn-word-footnote-1')
      .content = [{ type: 'text', text: 'Rewritten note' }]
    next.content[0].content[0].text = 'Body!'
    const output = exportWordFidelity(bytes, baseline, next)
    expect(part(output, 'word/footnotes.xml').toString().replace(/<[^>]+>/g, '')).toContain('Rewritten note')
    const documentXml = part(output, 'word/document.xml').toString()
    expect(documentXml.replace(/<[^>]+>/g, '')).toContain('Body!')
    expect(documentXml).toContain('<w:footnoteReference w:id="1"/>')
    const reimported = importWordFidelity(output) as any
    expect(reimported.content[0].content.map((node: any) => node.type)).toEqual(['text', 'footnoteReference', 'footnoteReference'])
    const again = clone(reimported)
    again.content.find((node: any) => node.type === 'footnoteContent' && node.attrs.id === 'fn-word-footnote-1')
      .content = [{ type: 'text', text: 'Second revision' }]
    const output2 = exportWordFidelity(output, reimported, again)
    expect(part(output2, 'word/footnotes.xml').toString().replace(/<[^>]+>/g, '')).toContain('Second revision')
  })

  it('adds a new note with allocated identity and reference rendering', () => {
    const bytes = notesPackage()
    const baseline = importWordFidelity(bytes) as any
    const next = clone(baseline)
    next.content[1].content.push({ type: 'footnoteReference', attrs: { id: 'fn-new-1', number: 3, content: '' } })
    next.content.push({ type: 'footnoteContent', attrs: { id: 'fn-new-1', number: 3 },
      content: [{ type: 'text', text: 'Brand new note' }] })
    next.attrs.wordNotes.footnotes.notes.push({ id: 'fn-new-1' })
    const output = exportWordFidelity(bytes, baseline, next)
    const footnotes = part(output, 'word/footnotes.xml').toString().replace(/<[^>]+>/g, '')
    expect(footnotes).toContain('Brand new note')
    // Consecutive saves rebind from the published package; a fresh import
    // regenerates scheme identities (fn-word-footnote-<noteId>) for the new note.
    const reimported = importWordFidelity(output) as any
    const binding = reimported.attrs.wordNotes.footnotes.notes.find((note: any) => note.noteId >= 3)
    expect(binding).toBeTruthy()
    expect(reimported.content[1].content.some((node: any) =>
      node.type === 'footnoteReference' && node.attrs.id === binding.id && node.attrs.number === binding.noteId)).toBe(true)
    const again = clone(reimported)
    again.content.find((node: any) => node.type === 'footnoteContent' && node.attrs.id === binding.id)
      .content = [{ type: 'text', text: 'Edited new note' }]
    const output2 = exportWordFidelity(output, reimported, again)
    expect(part(output2, 'word/footnotes.xml').toString().replace(/<[^>]+>/g, '')).toContain('Edited new note')
    expect(part(output2, 'word/footnotes.xml').toString()).toContain(`w:id="${binding.noteId}"`)
  })

  it('refuses read-only note edits and unbound references', () => {
    const bytes = notesPackage()
    const baseline = importWordFidelity(bytes) as any
    const edited = clone(baseline)
    edited.content.find((node: any) => node.type === 'footnoteContent' && node.attrs.id === 'fn-word-footnote-2')
      .content = [{ type: 'text', text: 'Hacked' }]
    expect(() => exportWordFidelity(bytes, baseline, edited)).toThrow(/Read-only Word notes/)
    const unbound = clone(baseline)
    unbound.content[1].content.push({ type: 'footnoteReference', attrs: { id: 'fn-ghost', number: 9, content: '' } })
    expect(() => exportWordFidelity(bytes, baseline, unbound)).toThrow(/note/)
  })
})

// ─── Annotations and fields ───

const COMMENT_BODY =
  '<w:p><w:commentRangeStart w:id="0"/><w:r><w:t>Marked</w:t></w:r><w:commentRangeEnd w:id="0"/>' +
  '<w:r><w:rPr><w:rStyle w:val="CommentReference"/></w:rPr><w:commentReference w:id="0"/></w:r></w:p>' +
  '<w:p><w:r><w:t>Plain</w:t></w:r></w:p>'
const COMMENTS =
  `<w:comments xmlns:w="${W}">` +
  '<w:comment w:id="0" w:author="Ada" w:date="2026-10-08T09:00:00Z"><w:p><w:r><w:t>First</w:t></w:r></w:p></w:comment>' +
  '</w:comments>'
const commentsPackage = () => buildPackage(COMMENT_BODY, {
  rels: `<Relationship Id="rId7" Type="${RELS}/comments" Target="comments.xml"/>`,
  types: '<Override PartName="/word/comments.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.comments+xml"/>',
  extras: [{ name: 'word/comments.xml', data: Buffer.from(COMMENTS) }]
})

describe('annotation catalog integration', () => {
  it('imports comments into the root catalog and round-trips a no-op exactly', () => {
    const bytes = commentsPackage()
    const model = importWordFidelity(bytes) as any
    expect(model.content[0].type).toBe('wordPreservedBlock') // anchored paragraphs stay opaque
    const comments = model.attrs.wordAnnotations.comments
    expect(comments).toHaveLength(1)
    expect(comments[0]).toMatchObject({ sourceId: '0', author: 'Ada', text: 'First', status: 'open', editableBody: true })
    expect(comments[0].anchors).toEqual([{ blockId: model.content[0].attrs.blockId, start: 0, end: 6 }])
    expect(exportWordFidelity(bytes, model, model)).toEqual(bytes)
  })

  it('applies comment text edits through the comments part only, preserving body bytes', () => {
    const bytes = commentsPackage()
    const baseline = importWordFidelity(bytes) as any
    const next = clone(baseline)
    next.attrs.wordAnnotations.comments[0].text = 'Rewritten comment'
    // Plain text edits drop the canonical body claim; publication recaptures it.
    delete next.attrs.wordAnnotations.comments[0].body
    const output = exportWordFidelity(bytes, baseline, next)
    expect(part(output, 'word/document.xml')).toEqual(part(bytes, 'word/document.xml'))
    expect(part(output, 'word/comments.xml').toString()).toContain('Rewritten comment')
    expect(part(output, 'word/comments.xml').toString()).not.toContain('>First<')
    const reimported = importWordFidelity(output) as any
    expect(reimported.attrs.wordAnnotations.comments[0].text).toBe('Rewritten comment')
    // Consecutive edit from the reimported baseline.
    const again = clone(reimported)
    again.attrs.wordAnnotations.comments[0].text = 'Second edit'
    delete again.attrs.wordAnnotations.comments[0].body
    const output2 = exportWordFidelity(output, reimported, again)
    expect(part(output2, 'word/comments.xml').toString()).toContain('Second edit')
  })

  it('refuses comment create/delete and revision resolution until reprojection authority is wired', () => {
    const bytes = commentsPackage()
    const baseline = importWordFidelity(bytes) as any
    const created = clone(baseline)
    created.attrs.wordAnnotations.comments.push({ id: 'comment-new', sourceId: null, author: 'Bo', initials: null,
      date: null, status: 'open', text: 'Draft', editableBody: true, bodyChecksum: null,
      anchors: [{ blockId: baseline.content[1].attrs.blockId, start: 0, end: 5 }] })
    expect(() => exportWordFidelity(bytes, baseline, created)).toThrow(/reprojection authority is not wired/)
    const removed = clone(baseline)
    removed.attrs.wordAnnotations.comments = []
    expect(() => exportWordFidelity(bytes, baseline, removed)).toThrow(/reprojection authority is not wired/)

    const revised = buildPackage('<w:p><w:r><w:t>Text</w:t></w:r><w:ins w:id="7" w:author="Ada"><w:r><w:t>!</w:t></w:r></w:ins></w:p>')
    const revisionBaseline = importWordFidelity(revised) as any
    expect(revisionBaseline.attrs.wordAnnotations.revisions).toHaveLength(1)
    const accepted = clone(revisionBaseline)
    accepted.attrs.wordAnnotations.revisions[0].state = 'accepted'
    expect(() => exportWordFidelity(revised, revisionBaseline, accepted)).toThrow(/reprojection authority is not wired/)
    expect(exportWordFidelity(revised, revisionBaseline, revisionBaseline)).toEqual(revised)
  })
})

describe('field catalog integration', () => {
  const fieldPackage = () => buildPackage(
    '<w:p><w:r><w:t>Page:</w:t></w:r></w:p><w:p><w:fldSimple w:instr=" PAGE "><w:r><w:t>3</w:t></w:r></w:fldSimple></w:p>')

  it('imports body fields as a read-only root catalog with trusted anchors', () => {
    const bytes = fieldPackage()
    const model = importWordFidelity(bytes) as any
    expect(model.content[1].type).toBe('wordPreservedBlock') // field paragraphs stay opaque
    expect(model.attrs.wordFields.fields).toHaveLength(1)
    expect(model.attrs.wordFields.fields[0]).toMatchObject({ id: 'field-1', kind: 'page', form: 'simple',
      instruction: ' PAGE ', cached: '3', readOnly: false })
    expect(model.attrs.wordFields.fields[0].anchor.blockId).toBe(model.content[1].attrs.blockId)
    expect(exportWordFidelity(bytes, model, model)).toEqual(bytes)
  })

  it('refuses field cache refreshes until rebind authority is wired', () => {
    const bytes = fieldPackage()
    const baseline = importWordFidelity(bytes) as any
    const next = clone(baseline)
    next.attrs.wordFields.fields[0].cached = '4'
    expect(() => exportWordFidelity(bytes, baseline, next)).toThrow(/reprojection authority is not wired/)
  })
})

// ─── evenAndOddHeaders activation ───

describe('even/odd story activation metadata', () => {
  const storyPackage = (settings?: string) => buildPackage('<w:p><w:r><w:t>Body</w:t></w:r></w:p>', {
    rels: `<Relationship Id="rId20" Type="${RELS}/header" Target="header2.xml"/>`,
    extras: [{ name: 'word/header2.xml', data: Buffer.from(`<w:hdr xmlns:w="${W}"><w:p><w:r><w:t>Even header</w:t></w:r></w:p></w:hdr>`) }],
    settings,
    sectPr: '<w:sectPr><w:headerReference w:type="even" r:id="rId20"/><w:pgSz w:w="12240"/></w:sectPr>'
  })

  it('reads activation from the resolved settings part, never from variant presence', () => {
    const active = importWordFidelity(storyPackage('<w:evenAndOddHeaders w:val="1"/>')) as any
    expect(active.attrs.wordStories.evenAndOddHeaders).toBe(true)
    const inactive = importWordFidelity(storyPackage('<w:zoom w:percent="100"/>')) as any
    expect(inactive.attrs.wordStories.evenAndOddHeaders).toBe(false)
    const unknown = importWordFidelity(storyPackage()) as any
    expect(unknown.attrs.wordStories.evenAndOddHeaders).toBeUndefined()
    expect(unknown.attrs.wordStories.stories[0].variant).toBe('even')
  })

  it('refuses direct activation edits and round-trips no-ops', () => {
    const bytes = storyPackage('<w:evenAndOddHeaders w:val="1"/>')
    const baseline = importWordFidelity(bytes) as any
    expect(exportWordFidelity(bytes, baseline, baseline)).toEqual(bytes)
    const toggled = clone(baseline)
    toggled.attrs.wordStories.evenAndOddHeaders = false
    expect(() => exportWordFidelity(bytes, baseline, toggled)).toThrow(/derived from package settings/)
  })
})
