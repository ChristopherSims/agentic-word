import { describe, expect, it } from 'vitest'
import {
  importWordAnnotations, nextRevisionSourceId, resolveCommentsExtendedPartName
} from '../../src/main/ooxml/annotations'
import {
  acknowledgeWordCatalogPreparation, applyWordCatalogOperation, prepareWordCatalogChange,
  reprojectWordCatalogTarget, wordCatalogBaselineDigest, wordCatalogPartsDigest,
  type WordCatalogBaseline
} from '../../src/main/ooxml/annotation-preparation'
import { isWordCatalogOperation, isWordCatalogPreparationPlan } from '../../src/shared/ooxml-annotations'
import type { OoxmlZipPart } from '../../src/main/ooxml-zip'

const W = 'http://schemas.openxmlformats.org/wordprocessingml/2006/main'
const W15 = 'http://schemas.microsoft.com/office/word/2012/wordml'
const OFFICE = 'http://schemas.openxmlformats.org/officeDocument/2006/relationships'
/** The URI real MS Word writes for the modern-comments extension part. */
const WORD_2011_COMMENTS_EXTENDED = 'http://schemas.microsoft.com/office/2011/relationships/commentsExtended'
const RELS = 'http://schemas.openxmlformats.org/package/2006/relationships'
const TYPES = 'http://schemas.openxmlformats.org/package/2006/content-types'

const documentXml = (inner: string) =>
  `<w:document xmlns:w="${W}"><w:body>${inner}</w:body></w:document>`
const ids = (count: number) => Array.from({ length: count }, (_, index) => `block-${index + 1}`)

/**
 * Body with a bold multi-piece run and a hardbreak in block 1, an existing
 * anchored comment spanning all of block 2 (markers at exact boundaries), and
 * a plain block 3.
 */
const DOCUMENT = documentXml(
  `<w:p><w:r><w:rPr><w:b/></w:rPr><w:t>al</w:t><w:t>pha</w:t></w:r><w:r><w:br/></w:r></w:p>` +
  `<w:p><w:commentRangeStart w:id="0"/><w:r><w:t>beta</w:t></w:r><w:commentRangeEnd w:id="0"/>` +
  `<w:r><w:commentReference w:id="0"/></w:r></w:p>` +
  `<w:p><w:r><w:t>gamma</w:t></w:r></w:p>`)
const COMMENTS =
  `<w:comments xmlns:w="${W}">` +
  `<w:comment w:id="0" w:author="Ada"><w:p><w:r><w:t>Note</w:t></w:r></w:p></w:comment>` +
  `</w:comments>`
const EXTENDED = `<w15:commentsEx xmlns:w15="${W15}"/>`

function fixtureParts(): OoxmlZipPart[] {
  return [
    { name: 'word/document.xml', data: Buffer.from(DOCUMENT) },
    { name: 'word/comments.xml', data: Buffer.from(COMMENTS) },
    { name: 'word/commentsExtended.xml', data: Buffer.from(EXTENDED) },
    { name: 'word/_rels/document.xml.rels', data: Buffer.from(
      `<Relationships xmlns="${RELS}">` +
      `<Relationship Id="c1" Type="${OFFICE}/comments" Target="comments.xml"/>` +
      // Real MS Word namespace (office/2011), not the OPC-standard spelling.
      `<Relationship Id="ce1" Type="${WORD_2011_COMMENTS_EXTENDED}" Target="commentsExtended.xml"/>` +
      `</Relationships>`) },
    { name: '[Content_Types].xml', data: Buffer.from(
      `<Types xmlns="${TYPES}">` +
      `<Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/>` +
      `</Types>`) }
  ]
}

function baseline(): WordCatalogBaseline {
  return { annotations: importWordAnnotations(DOCUMENT, COMMENTS, ids(3)) }
}

const documentPart = (parts: readonly OoxmlZipPart[]): string =>
  parts.find(part => part.name === 'word/document.xml')!.data.toString('utf8')

describe('revision authoring operations', () => {
  it('validates the operation shapes fail-closed', () => {
    expect(isWordCatalogOperation({
      op: 'revision-insert', id: 'rev-1', blockId: 'block-1', offset: 2, text: 'XX', author: null, date: null
    })).toBe(true)
    expect(isWordCatalogOperation({
      op: 'revision-delete-range', id: 'rev-2', startBlockId: 'block-1', startOffset: 0,
      endBlockId: 'block-2', endOffset: 4, author: 'Ada', date: '2026-10-09T09:00:00Z'
    })).toBe(true)
    expect(isWordCatalogOperation({
      op: 'revision-insert', id: 'rev-1', blockId: 'block-1', offset: 2, text: '', author: null, date: null
    })).toBe(false)
    expect(isWordCatalogOperation({
      op: 'revision-insert', id: 'rev-1', blockId: 'block-1', offset: -1, text: 'X', author: null, date: null
    })).toBe(false)
    expect(isWordCatalogOperation({
      op: 'revision-delete-range', id: 'rev 2', startBlockId: 'block-1', startOffset: 0,
      endBlockId: 'block-2', endOffset: 4, author: null, date: null
    })).toBe(false)
    expect(isWordCatalogOperation({
      op: 'revision-delete-range', id: 'rev-2', startBlockId: 'block-1', startOffset: 0,
      endBlockId: 'block-2', endOffset: 4, author: 'ok', date: null, extra: true
    })).toBe(false)
  })

  it('inserts tracked text at an offset with rPr-preserving splits and exact receipt/reprojection', () => {
    const parts = fixtureParts()
    const applied = applyWordCatalogOperation(parts, ids(3), baseline(), {
      op: 'revision-insert', id: 'rev-new', blockId: 'block-1', offset: 3, text: 'XX', author: 'Ada', date: null
    })
    expect(applied.receipt.createdRevisions).toEqual([{
      id: 'rev-new', sourceId: '0',
      anchors: [{ blockId: 'block-1', start: 3, end: 5 }]
    }])
    expect(applied.receipt.changedParts).toEqual(['word/document.xml'])
    expect(applied.receipt.bodyChanged).toBe(true)
    expect(applied.receipt.requiresModelReprojection).toBe(true)
    expect(applied.receipt.touchedBlockIds).toEqual(['block-1'])
    const next = documentPart(applied.parts)
    // The bold multi-piece run splits at the insertion offset; every piece
    // boundary keeps w:rPr, and the ins run lands exactly at offset 3.
    expect(next).toContain(
      `<w:r><w:rPr><w:b/></w:rPr><w:t xml:space="preserve">al</w:t></w:r>` +
      `<w:r><w:rPr><w:b/></w:rPr><w:t xml:space="preserve">p</w:t></w:r>` +
      `<w:ins w:id="0" w:author="Ada"><w:r><w:t xml:space="preserve">XX</w:t></w:r></w:ins>` +
      `<w:r><w:rPr><w:b/></w:rPr><w:t xml:space="preserve">ha</w:t></w:r>`)
    // Hardbreak and the untouched comment markup survive byte-for-byte.
    expect(next.match(/<w:br\/>/g)).toHaveLength(1)
    expect(next).toContain('<w:commentRangeStart w:id="0"/>')
    const target = reprojectWordCatalogTarget(applied.parts, ids(3), baseline(), applied.receipt)
    const revision = target.annotations.revisions.find(entry => entry.id === 'rev-new')!
    expect(revision).toMatchObject({ sourceId: '0', kind: 'insert', state: 'pending', author: 'Ada' })
    expect(revision.anchors).toEqual([{ blockId: 'block-1', start: 3, end: 5 }])
    // Untouched comment keeps its canonical identity and anchors.
    expect(target.annotations.comments).toEqual(baseline().annotations.comments)
  })

  it('allocates the lowest free revision identity, never reusing captured ones', () => {
    expect(nextRevisionSourceId(DOCUMENT)).toBe('0')
    const withDel = documentXml(
      `<w:p><w:del w:id="0"><w:r><w:delText>x</w:delText></w:r></w:del><w:ins w:id="2"><w:r><w:t>y</w:t></w:r></w:ins></w:p>`)
    expect(nextRevisionSourceId(withDel)).toBe('1')
  })

  it('marks a multi-block tracked deletion, preserving boundary comment markers and reimporting exactly', () => {
    const parts = fixtureParts()
    const applied = applyWordCatalogOperation(parts, ids(3), baseline(), {
      op: 'revision-delete-range', id: 'rev-cut',
      startBlockId: 'block-1', startOffset: 3, endBlockId: 'block-3', endOffset: 2,
      author: 'Bob', date: '2026-10-09T10:00:00Z'
    })
    expect(applied.receipt.createdRevisions).toEqual([{
      id: 'rev-cut', sourceId: '0',
      anchors: [
        { blockId: 'block-1', start: 3, end: 5 },
        { blockId: 'block-2', start: 0, end: 4 },
        { blockId: 'block-3', start: 0, end: 2 }
      ]
    }])
    expect(applied.receipt.touchedBlockIds).toEqual(['block-1', 'block-2', 'block-3'])
    const next = documentPart(applied.parts)
    // Boundary comment markers around the wholly deleted block survive verbatim.
    expect(next).toContain(
      `<w:commentRangeStart w:id="0"/>` +
      `<w:del w:id="0" w:author="Bob" w:date="2026-10-09T10:00:00Z">` +
      `<w:r><w:delText xml:space="preserve">beta</w:delText></w:r></w:del>` +
      `<w:commentRangeEnd w:id="0"/>`)
    expect(next).toContain('<w:t xml:space="preserve">mma</w:t>')
    expect(next.match(/<w:br\/>/g)).toHaveLength(1)
    const target = reprojectWordCatalogTarget(applied.parts, ids(3), baseline(), applied.receipt)
    const revision = target.annotations.revisions.find(entry => entry.id === 'rev-cut')!
    expect(revision.kind).toBe('delete')
    expect(revision.anchors).toEqual(applied.receipt.createdRevisions[0].anchors)
  })

  it('refuses unknown blocks, table intermediates and identity collisions', () => {
    expect(() => applyWordCatalogOperation(fixtureParts(), ids(3), baseline(), {
      op: 'revision-insert', id: 'rev-x', blockId: 'nope', offset: 0, text: 'X', author: null, date: null
    })).toThrow(/trusted block list/)
    const withTable = [
      { name: 'word/document.xml', data: Buffer.from(documentXml(
        `<w:p><w:r><w:t>alpha</w:t></w:r></w:p>` +
        `<w:tbl><w:tr><w:tc><w:p><w:r><w:t>cell</w:t></w:r></w:p></w:tc></w:tr></w:tbl>` +
        `<w:p><w:r><w:t>omega</w:t></w:r></w:p>`)) }
    ]
    expect(() => applyWordCatalogOperation(withTable, ids(3), {
      annotations: importWordAnnotations(documentPart(withTable), null, ids(3))
    }, {
      op: 'revision-delete-range', id: 'rev-t', startBlockId: 'block-1', startOffset: 0,
      endBlockId: 'block-3', endOffset: 5, author: null, date: null
    })).toThrow(/non-paragraph/)
    expect(() => applyWordCatalogOperation(fixtureParts(), ids(3), baseline(), {
      op: 'revision-insert', id: 'comment-0', blockId: 'block-1', offset: 0, text: 'X', author: null, date: null
    })).toThrow(/identity already exists/)
  })

  it('refuses stale sources and models before authoring anything', () => {
    const parts = fixtureParts()
    const base = baseline()
    const input = {
      documentId: 'doc-r', sequence: 3, nonce: 'nonce-rev-0001',
      sourcePackageHash: wordCatalogPartsDigest(parts),
      modelHash: wordCatalogBaselineDigest(base),
      parts, blockIds: ids(3), baseline: base,
      operation: {
        op: 'revision-insert', id: 'rev-p', blockId: 'block-2', offset: 1, text: 'Q', author: null, date: null
        } as const
    }
    expect(() => prepareWordCatalogChange({ ...input, sourcePackageHash: '0'.repeat(64) }))
      .toThrow(/Stale Word source package/)
    expect(() => prepareWordCatalogChange({ ...input, modelHash: '0'.repeat(64) }))
      .toThrow(/Stale Word canonical baseline/)
    const tamperedBaseline = baseline()
    tamperedBaseline.annotations.comments[0].text = 'forged'
    tamperedBaseline.annotations.comments[0].body = null
    expect(() => prepareWordCatalogChange({ ...input, baseline: tamperedBaseline,
      modelHash: wordCatalogBaselineDigest(tamperedBaseline) }))
      .toThrow(/Stale Word annotation catalog/)
  })

  it('seals a revision-insert plan with created identities and passes ack/replay guards', () => {
    const parts = fixtureParts()
    const base = baseline()
    const prepared = prepareWordCatalogChange({
      documentId: 'doc-r', sequence: 4, nonce: 'nonce-rev-0002',
      sourcePackageHash: wordCatalogPartsDigest(parts),
      modelHash: wordCatalogBaselineDigest(base),
      parts, blockIds: ids(3), baseline: base,
      operation: { op: 'revision-insert', id: 'rev-p', blockId: 'block-3', offset: 5, text: '!', author: 'Ada', date: null }
    })
    expect(isWordCatalogPreparationPlan(prepared.plan)).toBe(true)
    expect(prepared.plan.createdRevisions).toEqual([{ id: 'rev-p', sourceId: '0' }])
    expect(prepared.plan.changedParts).toEqual(['word/document.xml'])
    expect(prepared.plan.touchedBlockIds).toEqual(['block-3'])
    expect(prepared.target.annotations.revisions[0]).toMatchObject({
      id: 'rev-p', kind: 'insert', state: 'pending',
      anchors: [{ blockId: 'block-3', start: 5, end: 6 }]
    })
    const acked = acknowledgeWordCatalogPreparation(prepared.plan, {
      documentId: 'doc-r', currentPackageHash: prepared.plan.sourcePackageHash,
      currentModelHash: prepared.plan.modelHash,
      acknowledgedPackageHash: prepared.plan.targetPackageHash,
      acknowledgedModelHash: prepared.plan.targetModelHash,
      sequence: 4, lastAcceptedSequence: 3
    })
    expect(acked.createdRevisions).toEqual(prepared.plan.createdRevisions)
    // Replay and forged target both refuse.
    expect(() => acknowledgeWordCatalogPreparation(prepared.plan, {
      documentId: 'doc-r', currentPackageHash: prepared.plan.sourcePackageHash,
      currentModelHash: prepared.plan.modelHash,
      acknowledgedPackageHash: prepared.plan.targetPackageHash,
      acknowledgedModelHash: prepared.plan.targetModelHash,
      sequence: 4, lastAcceptedSequence: 4
    })).toThrow(/replayed/)
    expect(() => acknowledgeWordCatalogPreparation(prepared.plan, {
      documentId: 'doc-r', currentPackageHash: prepared.plan.sourcePackageHash,
      currentModelHash: prepared.plan.modelHash,
      acknowledgedPackageHash: 'f'.repeat(64),
      acknowledgedModelHash: prepared.plan.targetModelHash,
      sequence: 4, lastAcceptedSequence: 3
    })).toThrow(/does not match the prepared target/)
    // A forged plan field breaks the digest.
    const forged = { ...prepared.plan, touchedBlockIds: ['block-1'] }
    expect(() => acknowledgeWordCatalogPreparation(forged, {
      documentId: 'doc-r', currentPackageHash: prepared.plan.sourcePackageHash,
      currentModelHash: prepared.plan.modelHash,
      acknowledgedPackageHash: prepared.plan.targetPackageHash,
      acknowledgedModelHash: prepared.plan.targetModelHash,
      sequence: 4, lastAcceptedSequence: 3
    })).toThrow(/digest mismatch/)
  })
})

describe('real MS Word commentsExtended namespace interop', () => {
  it('resolves the extension part through the actual office/2011 relationship URI', () => {
    expect(resolveCommentsExtendedPartName(fixtureParts())).toBe('word/commentsExtended.xml')
  })

  it('captures and toggles threads in a package using the real Word namespace end-to-end', () => {
    // Same package, but the comment carries a w14:paraId and the extension
    // entry a w15:done flag, all related through the real Word 2011 URI.
    const threadedDocument = documentXml(
      `<w:p><w:commentRangeStart w:id="0"/><w:r><w:t>alpha</w:t></w:r><w:commentRangeEnd w:id="0"/>` +
      `<w:r><w:commentReference w:id="0"/></w:r></w:p>`)
    const threadedComments =
      `<w:comments xmlns:w="${W}" xmlns:w14="http://schemas.microsoft.com/office/word/2010/wordml">` +
      `<w:comment w:id="0" w:author="Ada"><w:p w14:paraId="0A1B2C3D"><w:r><w:t>Note</w:t></w:r></w:p></w:comment>` +
      `</w:comments>`
    const threadedExtended = `<w15:commentsEx xmlns:w15="${W15}"><w15:commentEx w15:paraId="0A1B2C3D" w15:done="0"/></w15:commentsEx>`
    const parts: OoxmlZipPart[] = [
      { name: 'word/document.xml', data: Buffer.from(threadedDocument) },
      { name: 'word/comments.xml', data: Buffer.from(threadedComments) },
      { name: 'word/commentsExtended.xml', data: Buffer.from(threadedExtended) },
      { name: 'word/_rels/document.xml.rels', data: Buffer.from(
        `<Relationships xmlns="${RELS}">` +
        `<Relationship Id="c1" Type="${OFFICE}/comments" Target="comments.xml"/>` +
        `<Relationship Id="ce1" Type="${WORD_2011_COMMENTS_EXTENDED}" Target="commentsExtended.xml"/>` +
        `</Relationships>`) },
      { name: '[Content_Types].xml', data: Buffer.from(
        `<Types xmlns="${TYPES}"></Types>`) }
    ]
    const base: WordCatalogBaseline = {
      annotations: importWordAnnotations(threadedDocument, threadedComments, ['block-1'], threadedExtended)
    }
    expect(base.annotations.comments[0].thread).toEqual({ paraId: '0A1B2C3D', paraIdParent: null, done: false })
    const applied = applyWordCatalogOperation(parts, ['block-1'], base, {
      op: 'comment-status', id: 'comment-0', status: 'resolved'
    })
    const extended = applied.parts.find(part => part.name === 'word/commentsExtended.xml')!.data.toString('utf8')
    expect(extended).toContain('w15:done="1"')
    const target = reprojectWordCatalogTarget(applied.parts, ['block-1'], base, applied.receipt)
    expect(target.annotations.comments[0].status).toBe('resolved')
  })
})
