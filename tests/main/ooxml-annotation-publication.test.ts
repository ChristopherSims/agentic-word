import { describe, expect, it } from 'vitest'
import { applyWordCatalogEdits, type WordCatalogEditInput } from '../../src/main/ooxml/annotation-publication'
import { importWordAnnotations, resolveCommentsPartName } from '../../src/main/ooxml/annotations'
import { importWordFields, importWordStoryFields, authorStoryPageNumberField } from '../../src/main/ooxml/fields'
import type { WordAnnotations, WordFields } from '../../src/shared/ooxml-annotations'
import { OoxmlPackage } from '../../src/main/ooxml/package-store'
import { writeZipParts, type OoxmlZipPart } from '../../src/main/ooxml-zip'

const W = 'http://schemas.openxmlformats.org/wordprocessingml/2006/main'
const OFFICE = 'http://schemas.openxmlformats.org/officeDocument/2006/relationships'
const RELS = 'http://schemas.openxmlformats.org/package/2006/relationships'
const TYPES = 'http://schemas.openxmlformats.org/package/2006/content-types'

const DOCUMENT =
  `<w:document xmlns:w="${W}"><w:body>` +
  `<w:p><w:commentRangeStart w:id="0"/><w:r><w:t>alpha</w:t></w:r><w:commentRangeEnd w:id="0"/>` +
  `<w:r><w:commentReference w:id="0"/></w:r></w:p>` +
  `<w:p><w:ins w:id="7" w:author="Ada" w:date="2026-10-08T10:00:00Z"><w:r><w:t>new</w:t></w:r></w:ins>` +
  `<w:del w:id="8" w:author="Bob"><w:r><w:delText>old</w:delText></w:r></w:del></w:p>` +
  `<w:p><w:fldSimple w:instr=" PAGE "><w:r><w:t>2</w:t></w:r></w:fldSimple></w:p>` +
  `<w:p><w:r><w:fldChar w:fldCharType="begin"/></w:r><w:r><w:instrText> DDE payload </w:instrText></w:r>` +
  `<w:r><w:fldChar w:fldCharType="end"/></w:r></w:p>` +
  `</w:body></w:document>`
const COMMENTS =
  `<w:comments xmlns:w="${W}">` +
  `<w:comment w:id="0" w:author="Ada" w:date="2026-10-08T09:00:00Z"><w:p><w:r><w:t>First</w:t></w:r></w:p></w:comment>` +
  `</w:comments>`
const HEADER =
  `<w:hdr xmlns:w="${W}"><w:p><w:fldSimple w:instr=" NUMPAGES "><w:r><w:t>9</w:t></w:r></w:fldSimple></w:p></w:hdr>`

const BODY_IDS = ['body-1', 'body-2', 'body-3', 'body-4']
const HEADER_IDS = ['head-1']

function fixtureParts(): OoxmlZipPart[] {
  return [
    { name: 'word/document.xml', data: Buffer.from(DOCUMENT) },
    { name: 'word/comments.xml', data: Buffer.from(COMMENTS) },
    { name: 'word/header1.xml', data: Buffer.from(HEADER) },
    { name: 'word/_rels/document.xml.rels', data: Buffer.from(
      `<Relationships xmlns="${RELS}">` +
      `<Relationship Id="c1" Type="${OFFICE}/comments" Target="comments.xml"/>` +
      `<Relationship Id="h1" Type="${OFFICE}/header" Target="header1.xml"/>` +
      `</Relationships>`) },
    { name: '[Content_Types].xml', data: Buffer.from(
      `<Types xmlns="${TYPES}">` +
      `<Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/>` +
      `<Override PartName="/word/comments.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.comments+xml"/>` +
      `<Override PartName="/word/header1.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.header+xml"/>` +
      `</Types>`) }
  ]
}

function fixture() {
  const parts = fixtureParts()
  const annotations = importWordAnnotations(DOCUMENT, COMMENTS, BODY_IDS)
  const fields = importWordFields(DOCUMENT, BODY_IDS)
  const headerFields = importWordStoryFields(HEADER, HEADER_IDS)
  return { parts, annotations, fields, headerFields }
}

function input(overrides: Partial<WordCatalogEditInput>): WordCatalogEditInput {
  return { parts: overrides.parts ?? fixtureParts(), blockIds: BODY_IDS, ...overrides }
}

const clone = <T>(value: T): T => structuredClone(value)

describe('applyWordCatalogEdits authority', () => {
  it('exact no-op returns the original part bytes and an empty receipt', () => {
    const { parts, annotations, fields } = fixture()
    const result = applyWordCatalogEdits({ parts, blockIds: BODY_IDS,
      beforeAnnotations: annotations, afterAnnotations: clone(annotations),
      beforeFields: fields, afterFields: clone(fields) })
    expect(result.receipt.changedParts).toEqual([])
    expect(result.receipt.bodyChanged).toBe(false)
    expect(result.receipt.bodyModelPreserved).toBe(true)
    expect(result.receipt.requiresModelReprojection).toBe(false)
    result.parts.forEach((part, index) => expect(part.data).toBe(parts[index].data))
  })

  it('verifies the before model against actual XML and refuses stale author/anchor metadata', () => {
    const { annotations } = fixture()
    const stale = clone(annotations)
    stale.comments[0].author = 'Mallory'
    expect(() => applyWordCatalogEdits(input({ beforeAnnotations: stale, afterAnnotations: clone(stale) })))
      .toThrow(/Stale Word annotation catalog/)
    const shifted = clone(annotations)
    shifted.comments[0].anchors[0].end = 3
    expect(() => applyWordCatalogEdits(input({ beforeAnnotations: shifted, afterAnnotations: clone(shifted) })))
      .toThrow(/Stale/)
    const missing = clone(annotations)
    missing.comments = []
    expect(() => applyWordCatalogEdits(input({ beforeAnnotations: missing, afterAnnotations: clone(missing) })))
      .toThrow(/Stale/)
  })

  it('accepts stable canonical comment ids when the sourceId mapping is exact', () => {
    const { annotations } = fixture()
    const canonicalized: WordAnnotations = clone(annotations)
    canonicalized.comments[0].id = 'canonical-comment-1'
    const after = clone(canonicalized)
    after.comments[0].text = 'Updated'
    after.comments[0].body = null
    const result = applyWordCatalogEdits(input({ beforeAnnotations: canonicalized, afterAnnotations: after }))
    expect(result.receipt.commentTextEdits).toEqual(['canonical-comment-1'])
    const xml = result.parts.find(part => part.name === 'word/comments.xml')!.data.toString()
    expect(xml).toContain('>Updated<')
    expect(xml).toContain('w:author="Ada"')
  })

  it('requires both before and after models', () => {
    const { annotations } = fixture()
    expect(() => applyWordCatalogEdits(input({ beforeAnnotations: annotations }))).toThrow(/before and after/)
  })
})

describe('comment catalog edits', () => {
  it('text edits touch only the comments part and preserve the body model exactly', () => {
    const { parts, annotations } = fixture()
    const after = clone(annotations)
    after.comments[0].text = 'Revised body'
    after.comments[0].body = null
    const result = applyWordCatalogEdits(input({ parts, beforeAnnotations: annotations, afterAnnotations: after }))
    expect(result.receipt.changedParts).toEqual(['word/comments.xml'])
    expect(result.receipt.bodyModelPreserved).toBe(true)
    expect(result.receipt.requiresModelReprojection).toBe(false)
    expect(result.receipt.touchedBlockIds).toEqual([])
    expect(result.parts.find(part => part.name === 'word/document.xml')!.data).toBe(parts[0].data)
    expect(result.parts.find(part => part.name === 'word/header1.xml')!.data).toBe(parts[2].data)
    const nextXml = result.parts.find(part => part.name === 'word/comments.xml')!.data.toString()
    expect(nextXml).toContain('>Revised body<')
  })

  it('creates a comment, returns its allocated identity and rebind hints, and validates as a real package', () => {
    const { parts, annotations } = fixture()
    const after: WordAnnotations = clone(annotations)
    after.comments.push({
      id: 'draft-1', sourceId: null, author: 'Cid', initials: null, date: '2026-10-08T11:00:00Z',
      status: 'open', text: 'New note', editableBody: true, bodyChecksum: null,
      anchors: [{ blockId: 'body-1', start: 1, end: 4 }]
    })
    const result = applyWordCatalogEdits(input({ beforeAnnotations: annotations, afterAnnotations: after }))
    expect(result.receipt.createdComments).toEqual([
      { id: 'draft-1', sourceId: '1', anchors: [{ blockId: 'body-1', start: 1, end: 4 }] }])
    expect(result.receipt.changedParts).toContain('word/document.xml')
    expect(result.receipt.changedParts).toContain('word/comments.xml')
    expect(result.receipt.bodyModelPreserved).toBe(false)
    expect(result.receipt.requiresModelReprojection).toBe(true)
    expect(result.receipt.touchedBlockIds).toEqual(['body-1'])
    // Real ZIP provenance: the candidate is a valid package with intact relationships.
    const pkg = new OoxmlPackage(writeZipParts(result.parts))
    const nextDoc = pkg.part('word/document.xml')!.toString()
    const nextComments = pkg.part('word/comments.xml')!.toString()
    const rebound = importWordAnnotations(nextDoc, nextComments, BODY_IDS)
    expect(rebound.comments.map(comment => comment.sourceId)).toEqual(['0', '1'])
    expect(rebound.comments[1]).toMatchObject({ author: 'Cid', text: 'New note' })
    // Repeated save with the pre-edit baseline refuses: the catalog moved on.
    expect(() => applyWordCatalogEdits({ ...input({}), parts: result.parts,
      beforeAnnotations: annotations, afterAnnotations: clone(after) })).toThrow(/Stale/)
    // A second edit rebound against the new catalog succeeds.
    const secondAfter = clone(rebound)
    secondAfter.comments[1].text = 'Revised again'
    secondAfter.comments[1].body = null
    const second = applyWordCatalogEdits({ parts: result.parts, blockIds: BODY_IDS,
      beforeAnnotations: rebound, afterAnnotations: secondAfter })
    expect(second.parts.find(part => part.name === 'word/comments.xml')!.data.toString()).toContain('>Revised again<')
  })

  it('creates the first comments part with relationship and content-type wiring', () => {
    const parts = fixtureParts().filter(part => part.name !== 'word/comments.xml')
    const rels = parts.find(part => part.name === 'word/_rels/document.xml.rels')!
    rels.data = Buffer.from(rels.data.toString().replace(`<Relationship Id="c1" Type="${OFFICE}/comments" Target="comments.xml"/>`, ''))
    const types = parts.find(part => part.name === '[Content_Types].xml')!
    types.data = Buffer.from(types.data.toString().replace(/<Override PartName="\/word\/comments.xml"[^/]*\/>/, ''))
    const document = `<w:document xmlns:w="${W}"><w:body><w:p><w:r><w:t>solo</w:t></w:r></w:p></w:body></w:document>`
    parts.find(part => part.name === 'word/document.xml')!.data = Buffer.from(document)
    const empty = importWordAnnotations(document, null, ['only'])
    const after: WordAnnotations = clone(empty)
    after.comments.push({
      id: 'draft-1', sourceId: null, author: null, initials: null, date: null,
      status: 'open', text: 'Hello', editableBody: true, bodyChecksum: null,
      anchors: [{ blockId: 'only', start: 0, end: 4 }]
    })
    const result = applyWordCatalogEdits({ parts, blockIds: ['only'], beforeAnnotations: empty, afterAnnotations: after })
    expect(result.receipt.changedParts).toEqual(
      ['word/document.xml', 'word/comments.xml', 'word/_rels/document.xml.rels', '[Content_Types].xml'])
    const pkg = new OoxmlPackage(writeZipParts(result.parts))
    expect(resolveCommentsPartName(pkg.names().map(name => ({ name, data: pkg.part(name)! })))).toBe('word/comments.xml')
    expect(pkg.part('word/comments.xml')!.toString()).toContain('>Hello<')
  })

  it('deletes comments, applies single-anchor range moves and refuses status changes and surrogate/controls in text', () => {
    const { annotations } = fixture()
    const after = clone(annotations)
    after.comments = []
    const result = applyWordCatalogEdits(input({ beforeAnnotations: annotations, afterAnnotations: after }))
    expect(result.receipt.removedComments).toEqual([{ id: 'comment-0', sourceId: '0' }])
    expect(result.parts.find(part => part.name === 'word/document.xml')!.data.toString()).not.toContain('commentRangeStart')

    const shifted = clone(annotations)
    shifted.comments[0].anchors[0].start = 1
    const moved = applyWordCatalogEdits(input({ beforeAnnotations: annotations, afterAnnotations: shifted }))
    expect(moved.receipt.movedComments).toEqual(
      [{ id: 'comment-0', sourceId: '0', anchors: [{ blockId: 'body-1', start: 1, end: 5 }] }])
    expect(moved.receipt.requiresModelReprojection).toBe(true)
    const reshaped = clone(annotations)
    reshaped.comments[0].anchors = [
      { blockId: 'body-1', start: 0, end: 2 }, { blockId: 'body-1', start: 3, end: 5 }
    ]
    expect(() => applyWordCatalogEdits(input({ beforeAnnotations: annotations, afterAnnotations: reshaped })))
      .toThrow(/exactly one anchor/)
    const resolved = clone(annotations)
    resolved.comments[0].status = 'resolved'
    expect(() => applyWordCatalogEdits(input({ beforeAnnotations: annotations, afterAnnotations: resolved })))
      .toThrow(/status/)

    const badCreate: WordAnnotations = clone(annotations)
    badCreate.comments.push({
      id: 'draft-bad', sourceId: null, author: null, initials: null, date: null, status: 'open',
      text: 'lone surrogate ' + String.fromCharCode(0xd800) + ' ok', editableBody: true, bodyChecksum: null,
      anchors: [{ blockId: 'body-1', start: 0, end: 1 }]
    })
    expect(() => applyWordCatalogEdits(input({ beforeAnnotations: annotations, afterAnnotations: badCreate })))
      .toThrow(/Invalid Word annotation catalog/)
    const controlCreate = clone(badCreate)
    controlCreate.comments[1].text = 'be' + String.fromCharCode(7) + 'll'
    expect(() => applyWordCatalogEdits(input({ beforeAnnotations: annotations, afterAnnotations: controlCreate })))
      .toThrow(/Invalid Word annotation catalog/)
  })
})

describe('revision catalog edits', () => {
  it('maps pending→accepted/rejected to real OOXML accept/reject semantics', () => {
    const { parts, annotations } = fixture()
    const accepted = clone(annotations)
    accepted.revisions.find(revision => revision.kind === 'insert')!.state = 'accepted'
    const result = applyWordCatalogEdits(input({ beforeAnnotations: annotations, afterAnnotations: accepted }))
    expect(result.receipt.resolvedRevisions).toEqual([{ id: 'revision-7', sourceId: '7', action: 'accept' }])
    const xml = result.parts.find(part => part.name === 'word/document.xml')!.data.toString()
    expect(xml).not.toContain('<w:ins ')
    expect(xml).toContain('<w:t>new</w:t>')
    expect(result.receipt.requiresModelReprojection).toBe(true)
    expect(result.receipt.touchedBlockIds).toEqual(['body-2'])

    const rejected = clone(annotations)
    rejected.revisions.find(revision => revision.kind === 'delete')!.state = 'rejected'
    const restored = applyWordCatalogEdits(input({ beforeAnnotations: annotations, afterAnnotations: rejected }))
    const restoredXml = restored.parts.find(part => part.name === 'word/document.xml')!.data.toString()
    expect(restoredXml).not.toContain('<w:del')
    expect(restoredXml).toContain('<w:t>old</w:t>')
    void parts
  })

  it('refuses state reverts, double resolution and revision authoring through the catalog', () => {
    const { annotations } = fixture()
    const revert = clone(annotations)
    revert.revisions[0].state = 'pending'
    annotations.revisions[0].state = 'accepted'
    expect(() => applyWordCatalogEdits(input({ beforeAnnotations: annotations, afterAnnotations: revert })))
      .toThrow(/Stale|final/)
    const { annotations: fresh } = fixture()
    const authored = clone(fresh)
    authored.revisions.push({ id: 'revision-new', sourceId: null, kind: 'insert', author: 'A', date: null,
      state: 'pending', anchors: [{ blockId: 'body-2', start: 0, end: 1 }] })
    expect(() => applyWordCatalogEdits(input({ beforeAnnotations: fresh, afterAnnotations: authored })))
      .toThrow(/authoring/)
  })
})

describe('field catalog edits', () => {
  it('refreshes body field caches explicitly with a rebind-only receipt', () => {
    const { parts, fields } = fixture()
    const after: WordFields = clone(fields)
    after.fields[0].cached = '5'
    const result = applyWordCatalogEdits(input({ beforeFields: fields, afterFields: after }))
    expect(result.receipt.refreshedFields).toEqual([{ scope: { scope: 'body' }, id: 'field-1' }])
    expect(result.receipt.rebindOnly).toBe(true)
    expect(result.receipt.requiresModelReprojection).toBe(false)
    expect(result.receipt.changedParts).toEqual(['word/document.xml'])
    const xml = result.parts.find(part => part.name === 'word/document.xml')!.data.toString()
    expect(xml).toContain('<w:t xml:space="preserve">5</w:t>')
    expect(xml).toContain('w:instr=" PAGE "')
    expect(xml).toContain('DDE payload') // unknown field untouched
    void parts
  })

  it('refuses instruction edits, unknown-field writes and field authoring through the catalog', () => {
    const { fields } = fixture()
    const instructed = clone(fields)
    instructed.fields[0].instruction = ' NUMPAGES '
    expect(() => applyWordCatalogEdits(input({ beforeFields: fields, afterFields: instructed })))
      .toThrow(/instruction/)
    const unknown = clone(fields)
    unknown.fields[1].cached = 'hacked'
    expect(() => applyWordCatalogEdits(input({ beforeFields: fields, afterFields: unknown })))
      .toThrow(/read-only/)
    const grown = clone(fields)
    grown.fields.push({ ...clone(fields.fields[0]), id: 'field-3' })
    expect(() => applyWordCatalogEdits(input({ beforeFields: fields, afterFields: grown })))
      .toThrow(/authoring/)
  })

  it('refreshes referenced header/footer story fields under a typed story scope', () => {
    const { parts, headerFields } = fixture()
    const after = clone(headerFields)
    after.fields[0].cached = '11'
    const result = applyWordCatalogEdits(input({ parts, storyFields: [{
      scope: { scope: 'story', kind: 'header', variant: 'default', partName: 'word/header1.xml' },
      blockIds: HEADER_IDS, before: headerFields, after
    }] }))
    expect(result.receipt.changedParts).toEqual(['word/header1.xml'])
    expect(result.receipt.bodyChanged).toBe(true)
    expect(result.receipt.rebindOnly).toBe(true)
    expect(result.receipt.refreshedFields[0].scope).toEqual(
      { scope: 'story', kind: 'header', variant: 'default', partName: 'word/header1.xml' })
    const xml = result.parts.find(part => part.name === 'word/header1.xml')!.data.toString()
    expect(xml).toContain('<w:t xml:space="preserve">11</w:t>')
    expect(result.parts.find(part => part.name === 'word/document.xml')!.data).toBe(parts[0].data)
    // Typed scope refuses to target the main body part.
    expect(() => applyWordCatalogEdits(input({ storyFields: [{
      scope: { scope: 'story', kind: 'header', variant: 'default', partName: 'word/document.xml' },
      blockIds: BODY_IDS, before: headerFields, after
    }] }))).toThrow(/main body/)
  })

  it('authors source-bound page-number fields inside story parts', () => {
    const plainHeader = `<w:hdr xmlns:w="${W}"><w:p><w:r><w:t>Page </w:t></w:r></w:p></w:hdr>`
    const authored = authorStoryPageNumberField(plainHeader, 0, 'page')
    expect(authored).toContain('<w:fldSimple w:instr=" PAGE ">')
    const model = importWordStoryFields(authored, HEADER_IDS)
    expect(model.fields.map(field => [field.kind, field.instruction])).toEqual([['page', ' PAGE ']])
    // Authoring into a non-plain story paragraph refuses rather than flattening fields.
    expect(() => authorStoryPageNumberField(HEADER, 0, 'page')).toThrow(/plain/)
    // The authored part remains a valid story within a real package.
    const parts = fixtureParts()
    parts.find(part => part.name === 'word/header1.xml')!.data = Buffer.from(authored)
    const pkg = new OoxmlPackage(writeZipParts(parts))
    expect(pkg.part('word/header1.xml')!.toString()).toContain('w:instr=" PAGE "')
  })
})
