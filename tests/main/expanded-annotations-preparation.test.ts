import { createHash } from 'crypto'
import { describe, expect, it } from 'vitest'
import { applyWordCatalogEdits } from '../../src/main/ooxml/annotation-publication'
import {
  acknowledgeCanonicalWordCatalogPreparation, prepareCanonicalWordCatalogChange,
  prepareWordCatalogChange, wordCatalogBaselineDigest, wordCatalogPartsDigest,
  type WordCatalogBaseline
} from '../../src/main/ooxml/annotation-preparation'
import { importWordAnnotations } from '../../src/main/ooxml/annotations'
import { authorWordCitation } from '../../src/main/ooxml/citations'
import { importWordFields, updateFieldCache } from '../../src/main/ooxml/fields'
import { importWordFidelity } from '../../src/main/word-fidelity'
import { readZipParts, writeZipParts, type OoxmlZipPart } from '../../src/main/ooxml-zip'
import {
  isWordAnnotations, type WordAnnotationAnchor, type WordAnnotations, type WordCatalogOperation
} from '../../src/shared/ooxml-annotations'

const W = 'http://schemas.openxmlformats.org/wordprocessingml/2006/main'
const OFFICE = 'http://schemas.openxmlformats.org/officeDocument/2006/relationships'
const RELS = 'http://schemas.openxmlformats.org/package/2006/relationships'
const TYPES = 'http://schemas.openxmlformats.org/package/2006/content-types'

const DOCUMENT =
  `<w:document xmlns:w="${W}"><w:body>` +
  `<w:p><w:commentRangeStart w:id="0"/><w:r><w:t>alpha</w:t></w:r><w:commentRangeEnd w:id="0"/>` +
  `<w:r><w:commentReference w:id="0"/></w:r></w:p>` +
  `<w:p><w:r><w:t>beta</w:t></w:r></w:p>` +
  `<w:p><w:r><w:t>gamma</w:t></w:r></w:p>` +
  `</w:body></w:document>`
const COMMENTS =
  `<w:comments xmlns:w="${W}">` +
  `<w:comment w:id="0" w:author="Ada"><w:p><w:r><w:t>First</w:t></w:r></w:p></w:comment>` +
  `</w:comments>`
const BODY_IDS = ['b1', 'b2', 'b3']

function parts(): OoxmlZipPart[] {
  return [
    { name: 'word/document.xml', data: Buffer.from(DOCUMENT) },
    { name: 'word/comments.xml', data: Buffer.from(COMMENTS) },
    { name: '_rels/.rels', data: Buffer.from(
      `<Relationships xmlns="${RELS}"><Relationship Id="doc" Type="${OFFICE}/officeDocument" Target="word/document.xml"/></Relationships>`) },
    { name: 'word/_rels/document.xml.rels', data: Buffer.from(
      `<Relationships xmlns="${RELS}"><Relationship Id="c1" Type="${OFFICE}/comments" Target="comments.xml"/></Relationships>`) },
    { name: '[Content_Types].xml', data: Buffer.from(
      `<Types xmlns="${TYPES}">` +
      `<Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/>` +
      `<Override PartName="/word/comments.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.comments+xml"/>` +
      `</Types>`) }
  ]
}

const clone = <T>(value: T): T => structuredClone(value)
const stable = (value: unknown): string => JSON.stringify(value)
const sha256hex = (value: Buffer | string): string => createHash('sha256').update(value).digest('hex')

/** Deep clone with every `attrs.blockId` removed (identity-free model comparison). */
const stripBlockIds = (value: unknown): unknown => {
  if (value === null || typeof value !== 'object') return value
  if (Array.isArray(value)) return value.map(stripBlockIds)
  const out: Record<string, unknown> = {}
  for (const [key, entry] of Object.entries(value as Record<string, unknown>)) {
    if (key === 'blockId') continue
    out[key] = stripBlockIds(entry)
  }
  return out
}

function baselineFrom(source: OoxmlZipPart[]): WordCatalogBaseline {
  const part = (name: string) => source.find(entry => entry.name === name)!.data.toString('utf8')
  return {
    annotations: importWordAnnotations(part('word/document.xml'), part('word/comments.xml'), BODY_IDS),
    fields: importWordFields(part('word/document.xml'), BODY_IDS)
  }
}

const RANGE: WordAnnotationAnchor[] = [
  { blockId: 'b1', start: 2, end: 5 },
  { blockId: 'b2', start: 0, end: 4 },
  { blockId: 'b3', start: 0, end: 3 }
]

describe('catalog-level multi-block comment edits', () => {
  it('creates a multi-block comment, reimports the exact ordered anchors and reports the endpoint blocks', () => {
    const source = parts()
    const before = baselineFrom(source).annotations
    const after: WordAnnotations = clone(before)
    after.comments.push({
      id: 'draft-1', sourceId: null, author: 'Cid', initials: null, date: null,
      status: 'open', text: 'Span', editableBody: true, bodyChecksum: null, anchors: RANGE
    })
    const result = applyWordCatalogEdits({ parts: source, blockIds: BODY_IDS, beforeAnnotations: before, afterAnnotations: after })
    expect(result.receipt.createdComments).toEqual([{ id: 'draft-1', sourceId: '1', anchors: RANGE }])
    expect(result.receipt.touchedBlockIds).toEqual(['b1', 'b3'])
    expect(result.receipt.bodyModelPreserved).toBe(false)
    expect(result.receipt.requiresModelReprojection).toBe(true)
    const document = result.parts.find(part => part.name === 'word/document.xml')!.data.toString()
    const comments = result.parts.find(part => part.name === 'word/comments.xml')!.data.toString()
    const reimported = importWordAnnotations(document, comments, BODY_IDS)
    expect(reimported.comments.find(comment => comment.sourceId === '1')!.anchors).toEqual(RANGE)
  })

  it('moves an existing comment to a multi-block range and round-trips it', () => {
    const source = parts()
    const before = baselineFrom(source).annotations
    const after: WordAnnotations = clone(before)
    after.comments[0].anchors = [
      { blockId: 'b1', start: 0, end: 5 }, { blockId: 'b2', start: 0, end: 4 }
    ]
    const result = applyWordCatalogEdits({ parts: source, blockIds: BODY_IDS, beforeAnnotations: before, afterAnnotations: after })
    expect(result.receipt.movedComments).toEqual([
      { id: 'comment-0', sourceId: '0', anchors: [
        { blockId: 'b1', start: 0, end: 5 }, { blockId: 'b2', start: 0, end: 4 }] }
    ])
    expect(result.receipt.touchedBlockIds).toEqual(expect.arrayContaining(['b1', 'b2']))
    const document = result.parts.find(part => part.name === 'word/document.xml')!.data.toString()
    const comments = result.parts.find(part => part.name === 'word/comments.xml')!.data.toString()
    expect(importWordAnnotations(document, comments, BODY_IDS).comments[0].anchors).toEqual([
      { blockId: 'b1', start: 0, end: 5 }, { blockId: 'b2', start: 0, end: 4 }
    ])
  })

  it('accepts arbitrary canonical comment ids bound by an exact sourceId mapping', () => {
    const source = parts()
    const canonical: WordAnnotations = clone(baselineFrom(source).annotations)
    canonical.comments[0].id = 'arbitrary-captured-binding'
    const after = clone(canonical)
    after.comments[0].anchors = [
      { blockId: 'b1', start: 0, end: 5 }, { blockId: 'b2', start: 0, end: 4 }
    ]
    const result = applyWordCatalogEdits({ parts: source, blockIds: BODY_IDS, beforeAnnotations: canonical, afterAnnotations: after })
    expect(result.receipt.movedComments.map(move => move.id)).toEqual(['arbitrary-captured-binding'])
  })

  it('refuses non-canonical move shapes and cross-story anchors without writing bytes', () => {
    const source = parts()
    const before = baselineFrom(source).annotations
    const duplicated = clone(before)
    duplicated.comments[0].anchors = [
      { blockId: 'b1', start: 0, end: 2 }, { blockId: 'b1', start: 3, end: 5 }
    ]
    expect(() => applyWordCatalogEdits({ parts: source, blockIds: BODY_IDS, beforeAnnotations: before, afterAnnotations: duplicated }))
      .toThrow(/exactly one anchor/)
    const crossStory = clone(before)
    crossStory.comments[0].anchors = [
      { blockId: 'b1', start: 0, end: 5 }, { blockId: 'header-block', start: 0, end: 4 }
    ]
    expect(() => applyWordCatalogEdits({ parts: source, blockIds: BODY_IDS, beforeAnnotations: before, afterAnnotations: crossStory }))
      .toThrow(/trusted block list/)
    const outOfText = clone(before)
    outOfText.comments[0].anchors = [{ blockId: 'b1', start: 0, end: 99 }]
    expect(() => applyWordCatalogEdits({ parts: source, blockIds: BODY_IDS, beforeAnnotations: before, afterAnnotations: outOfText }))
      .toThrow(/outside the block text/)
    // A baseline whose anchors no longer match the live XML is stale.
    const stale = clone(before)
    stale.comments[0].anchors = [{ blockId: 'b1', start: 1, end: 5 }]
    expect(() => applyWordCatalogEdits({ parts: source, blockIds: BODY_IDS, beforeAnnotations: stale, afterAnnotations: clone(stale) }))
      .toThrow(/Stale Word annotation catalog/)
  })

  it('reports the detached reference owner block when a comment is deleted', () => {
    const document =
      `<w:document xmlns:w="${W}"><w:body>` +
      `<w:p><w:commentRangeStart w:id="0"/><w:r><w:t>alpha</w:t></w:r><w:commentRangeEnd w:id="0"/></w:p>` +
      `<w:p><w:r><w:t>beta</w:t></w:r><w:r><w:commentReference w:id="0"/></w:r></w:p>` +
      `</w:body></w:document>`
    const comments = `<w:comments xmlns:w="${W}"><w:comment w:id="0"><w:p><w:r><w:t>Note</w:t></w:r></w:p></w:comment></w:comments>`
    const source: OoxmlZipPart[] = [
      { name: 'word/document.xml', data: Buffer.from(document) },
      { name: 'word/comments.xml', data: Buffer.from(comments) },
      { name: 'word/_rels/document.xml.rels', data: Buffer.from(
        `<Relationships xmlns="${RELS}"><Relationship Id="c1" Type="${OFFICE}/comments" Target="comments.xml"/></Relationships>`) },
      { name: '[Content_Types].xml', data: Buffer.from(
        `<Types xmlns="${TYPES}"><Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/>` +
        `<Override PartName="/word/comments.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.comments+xml"/></Types>`) }
    ]
    const before = importWordAnnotations(document, comments, ['b1', 'b2'])
    const after: WordAnnotations = clone(before)
    after.comments = []
    const result = applyWordCatalogEdits({ parts: source, blockIds: ['b1', 'b2'], beforeAnnotations: before, afterAnnotations: after })
    expect(result.receipt.removedComments).toEqual([{ id: 'comment-0', sourceId: '0' }])
    // b1 carried the markers, b2 carried the detached reference run: both reported.
    expect([...result.receipt.touchedBlockIds].sort()).toEqual(['b1', 'b2'])
  })
})

describe('multi-block comment operations through preparation', () => {
  function prepare(operation: WordCatalogOperation) {
    const source = parts()
    const baseline = baselineFrom(source)
    return prepareWordCatalogChange({
      documentId: 'doc-range', sequence: 3, nonce: 'nonce-range-1',
      sourcePackageHash: wordCatalogPartsDigest(source),
      modelHash: wordCatalogBaselineDigest(baseline),
      parts: source, blockIds: BODY_IDS, baseline, operation
    })
  }

  it('creates a multi-block comment with an allocated source identity and a reprojected target', () => {
    const { plan, target, parts: candidate } = prepare({
      op: 'comment-create-range', id: 'comment-range-1', startBlockId: 'b1', startOffset: 2,
      endBlockId: 'b3', endOffset: 3, author: 'Cid', initials: null, date: null, text: 'Span'
    })
    expect(plan.createdComments).toHaveLength(1)
    const sourceId = plan.createdComments[0].sourceId
    const created = target.annotations.comments.find(comment => comment.id === 'comment-range-1')!
    expect(created.sourceId).toBe(sourceId)
    expect(created.anchors).toEqual(RANGE)
    expect(plan.touchedBlockIds).toEqual(['b1', 'b3'])
    // Real-ZIP round-trip: the republished candidate hashes to the sealed target.
    expect(wordCatalogPartsDigest(readZipParts(writeZipParts(candidate)))).toBe(plan.targetPackageHash)
  })

  it('moves an existing comment to a multi-block range with exact reprojection', () => {
    const { plan, target } = prepare({
      op: 'comment-move-range', id: 'comment-0', startBlockId: 'b1', startOffset: 0, endBlockId: 'b2', endOffset: 4
    })
    expect(plan.movedComments).toEqual([{ id: 'comment-0', sourceId: '0' }])
    expect(target.annotations.comments[0].anchors).toEqual([
      { blockId: 'b1', start: 0, end: 5 }, { blockId: 'b2', start: 0, end: 4 }
    ])
  })

  it('refuses malformed multi-block operations and stale anchors', () => {
    expect(() => prepare({ op: 'comment-create-range', id: 'comment-x',
      startBlockId: 'b1', startOffset: 0, endBlockId: 'b3', endOffset: 3 } as never))
      .toThrow(/Invalid Word catalog operation/)
    expect(() => prepare({ op: 'comment-move-range', id: 'comment-0',
      startBlockId: 'b1', startOffset: 0, endBlockId: 'ghost', endOffset: 4 }))
      .toThrow(/trusted block list/)
    expect(() => prepare({ op: 'comment-move-range', id: 'comment-0',
      startBlockId: 'b3', startOffset: 0, endBlockId: 'b1', endOffset: 4 }))
      .toThrow(/inverted/)
    expect(() => prepare({ op: 'comment-move-range', id: 'comment-0',
      startBlockId: 'b1', startOffset: 0, endBlockId: 'b3', endOffset: 99 }))
      .toThrow(/outside the block text/)
  })
})

describe('canonical source-model reprojection for multi-block ranges', () => {
  const TABLE =
    `<w:tbl><w:tblPr/><w:tblGrid><w:gridCol w:w="5000"/></w:tblGrid>` +
    `<w:tr><w:tc><w:p><w:r><w:t>cell</w:t></w:r></w:p></w:tc></w:tr></w:tbl>`
  const SPAN_DOC =
    `<w:document xmlns:w="${W}"><w:body>` +
    `<w:p><w:r><w:t>alpha</w:t></w:r></w:p>` + TABLE + `<w:p><w:r><w:t>gamma</w:t></w:r></w:p>` +
    `</w:body></w:document>`

  function spanParts(): OoxmlZipPart[] {
    return [
      { name: 'word/document.xml', data: Buffer.from(SPAN_DOC) },
      { name: 'word/comments.xml', data: Buffer.from(`<w:comments xmlns:w="${W}"></w:comments>`) },
      { name: '_rels/.rels', data: Buffer.from(
        `<Relationships xmlns="${RELS}"><Relationship Id="doc" Type="${OFFICE}/officeDocument" Target="word/document.xml"/></Relationships>`) },
      { name: 'word/_rels/document.xml.rels', data: Buffer.from(
        `<Relationships xmlns="${RELS}"><Relationship Id="c1" Type="${OFFICE}/comments" Target="comments.xml"/></Relationships>`) },
      { name: '[Content_Types].xml', data: Buffer.from(
        `<Types xmlns="${TYPES}">` +
        `<Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/>` +
        `<Override PartName="/word/comments.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.comments+xml"/>` +
        `</Types>`) }
    ]
  }

  type CanonNode = { type: string; attrs?: Record<string, unknown>; content?: CanonNode[] }

  const nodeIds = (model: Record<string, unknown>): string[] => {
    const found: string[] = []
    const walk = (node: CanonNode) => {
      if (typeof node.attrs?.blockId === 'string') found.push(node.attrs.blockId)
      ;(node.content ?? []).forEach(walk)
    }
    ;((model.content ?? []) as CanonNode[]).forEach(walk)
    return found
  }

  function spanInput(operation: WordCatalogOperation, modelOverride?: Record<string, unknown>) {
    const sourceBytes = writeZipParts(spanParts())
    const imported = importWordFidelity(sourceBytes)
    const baselineModel = modelOverride ?? imported
    const physical = (baselineModel.content ?? []) as CanonNode[]
    const blockIds = physical.map(node => String(node.attrs?.blockId))
    return {
      sourceBytes, imported, baselineModel, blockIds,
      input: {
        documentId: 'doc-span', sequence: 2, nonce: 'main-nonce-span',
        sourceBytes, baselineModel,
        expectedPackageHash: sha256hex(sourceBytes),
        expectedModelHash: sha256hex(JSON.stringify(baselineModel)),
        operation
      }
    }
  }

  it('rekeys nested table identities, keeps stable ids and seals distinct digest domains', () => {
    const { imported, blockIds, input } = spanInput({ op: 'comment-delete', id: 'unused' } as never)
    const physical = (imported.content ?? []) as CanonNode[]
    const anchors: WordAnnotationAnchor[] = [
      { blockId: blockIds[0], start: 0, end: 5 },
      { blockId: blockIds[1], start: 0, end: 4 },
      { blockId: blockIds[2], start: 0, end: 5 }
    ]
    const prepared = prepareCanonicalWordCatalogChange({
      ...input,
      operation: {
        op: 'comment-create-range', id: 'comment-span',
        startBlockId: blockIds[0], startOffset: 0, endBlockId: blockIds[2], endOffset: 5,
        author: 'Ada', initials: null, date: null, text: 'Across table'
      }
    })
    const { plan, targetModel, candidateBytes } = prepared
    // Distinct digest domains: raw ZIP vs sorted parts vs model vs catalog.
    expect(new Set([
      plan.sourcePackageHash, plan.sourcePartsDigest, plan.modelHash, plan.catalogDigest,
      plan.targetPackageHash, plan.targetPartsDigest, plan.targetModelHash, plan.targetCatalogDigest
    ]).size).toBe(8)
    expect(plan.targetPackageHash).toBe(sha256hex(candidateBytes))
    expect(plan.targetModelHash).toBe(sha256hex(JSON.stringify(targetModel)))
    // Stable identities rebound, including the untouched table's nested ids.
    expect(plan.freshNodeIds).toEqual([])
    const baselineIds = nodeIds(imported)
    expect(nodeIds(targetModel).sort()).toEqual(baselineIds.sort())
    expect(plan.rekeyedNodeIds).toContain(blockIds[1])
    expect(plan.touchedBlockIds).toEqual([blockIds[0], blockIds[2]])
    const annotations = (targetModel.attrs as Record<string, unknown>).wordAnnotations as WordAnnotations
    const created = annotations.comments.find(comment => comment.id === 'comment-span')!
    expect(created.anchors).toEqual(anchors)
    expect(isWordAnnotations(annotations)).toBe(true)
    expect(plan.createdComments).toEqual([{ id: 'comment-span', sourceId: created.sourceId }])
    // Candidate is a real, re-readable package whose comment anchors round-trip.
    const reimported = importWordFidelity(candidateBytes)
    const reimportedCatalog = (reimported.attrs as Record<string, unknown>).wordAnnotations as WordAnnotations
    expect(reimportedCatalog.comments.find(comment => comment.sourceId === created.sourceId)!.anchors
      .map(anchor => [anchor.start, anchor.end])).toEqual([[0, 5], [0, 4], [0, 5]])
    expect(physical).toHaveLength(3)
    expect(acknowledgeCanonicalWordCatalogPreparation(plan, {
      documentId: 'doc-span', currentPackageHash: plan.sourcePackageHash, currentModelHash: plan.modelHash,
      acknowledgedPackageHash: plan.targetPackageHash, acknowledgedModelHash: plan.targetModelHash,
      sequence: plan.sequence, lastAcceptedSequence: plan.sequence - 1, expectedNonce: plan.nonce
    })).toBe(plan)
  })

  it('normalizes schema-defaulted null catalog attrs and absent catalogs (unsaved-edit normalization)', () => {
    const { sourceBytes, imported, blockIds } = spanInput({ op: 'comment-delete', id: 'unused' } as never)
    // Simulate an unsaved editor model that dropped/blanked the catalog attrs.
    const normalized = clone(imported) as Record<string, unknown>
    const attrs = { ...((normalized.attrs ?? {}) as Record<string, unknown>) }
    attrs.wordAnnotations = null
    attrs.wordFields = null
    normalized.attrs = attrs
    const prepared = prepareCanonicalWordCatalogChange({
      documentId: 'doc-span', sequence: 4, nonce: 'main-nonce-norm',
      sourceBytes, baselineModel: normalized,
      expectedPackageHash: sha256hex(sourceBytes),
      expectedModelHash: sha256hex(JSON.stringify(normalized)),
      operation: {
        op: 'comment-create-range', id: 'comment-norm',
        startBlockId: blockIds[0], startOffset: 0, endBlockId: blockIds[2], endOffset: 5,
        author: null, initials: null, date: null, text: 'Normalized'
      }
    })
    const annotations = (prepared.targetModel.attrs as Record<string, unknown>).wordAnnotations as WordAnnotations
    expect(annotations.comments.map(comment => comment.id)).toEqual(['comment-norm'])
    expect(prepared.plan.createdComments).toHaveLength(1)
  })

  it('resolves a revision inside a spanned intermediate block while keeping comment identity stable', () => {
    const revisionDoc =
      `<w:document xmlns:w="${W}"><w:body>` +
      `<w:p><w:r><w:t>alpha</w:t></w:r></w:p>` +
      `<w:p><w:ins w:id="7" w:author="Ada"><w:r><w:t>new</w:t></w:r></w:ins></w:p>` +
      `<w:p><w:r><w:t>gamma</w:t></w:r></w:p>` +
      `</w:body></w:document>`
    const sourceBytes = writeZipParts([
      { name: 'word/document.xml', data: Buffer.from(revisionDoc) },
      { name: 'word/comments.xml', data: Buffer.from(`<w:comments xmlns:w="${W}"></w:comments>`) },
      { name: '_rels/.rels', data: Buffer.from(
        `<Relationships xmlns="${RELS}"><Relationship Id="doc" Type="${OFFICE}/officeDocument" Target="word/document.xml"/></Relationships>`) },
      { name: 'word/_rels/document.xml.rels', data: Buffer.from(
        `<Relationships xmlns="${RELS}"><Relationship Id="c1" Type="${OFFICE}/comments" Target="comments.xml"/></Relationships>`) },
      { name: '[Content_Types].xml', data: Buffer.from(
        `<Types xmlns="${TYPES}"><Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/>` +
        `<Override PartName="/word/comments.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.comments+xml"/></Types>`) }
    ])
    const imported = importWordFidelity(sourceBytes)
    const blockIds = ((imported.content ?? []) as CanonNode[]).map(node => String(node.attrs?.blockId))
    const first = prepareCanonicalWordCatalogChange({
      documentId: 'doc-rev', sequence: 1, nonce: 'main-nonce-rev1',
      sourceBytes, baselineModel: imported,
      expectedPackageHash: sha256hex(sourceBytes),
      expectedModelHash: sha256hex(JSON.stringify(imported)),
      operation: {
        op: 'comment-create-range', id: 'comment-over-rev',
        startBlockId: blockIds[0], startOffset: 0, endBlockId: blockIds[2], endOffset: 5,
        author: 'Ada', initials: null, date: null, text: 'Over revision'
      }
    })
    const firstCatalog = (first.targetModel.attrs as Record<string, unknown>).wordAnnotations as WordAnnotations
    const commentId = firstCatalog.comments[0].id
    const revisionId = firstCatalog.revisions[0].id
    // Accept the revision on the acknowledged target; the comment identity and
    // its (unchanged) anchors must survive the second reprojection.
    const second = prepareCanonicalWordCatalogChange({
      documentId: 'doc-rev', sequence: 2, nonce: 'main-nonce-rev2',
      sourceBytes: first.candidateBytes, baselineModel: first.targetModel,
      expectedPackageHash: sha256hex(first.candidateBytes),
      expectedModelHash: sha256hex(JSON.stringify(first.targetModel)),
      operation: { op: 'revision-resolve', id: revisionId, action: 'accept' }
    })
    const secondCatalog = (second.targetModel.attrs as Record<string, unknown>).wordAnnotations as WordAnnotations
    expect(secondCatalog.revisions).toEqual([])
    const survivor = secondCatalog.comments.find(comment => comment.id === commentId)!
    expect(survivor.anchors).toEqual([
      { blockId: blockIds[0], start: 0, end: 5 },
      { blockId: blockIds[1], start: 0, end: 3 },
      { blockId: blockIds[2], start: 0, end: 5 }
    ])
    expect(second.candidateParts.find(part => part.name === 'word/document.xml')!.data.toString()).not.toContain('<w:ins ')
  })

  it('authors a citation into a block carrying a multi-block comment marker without disturbing it', () => {
    const source = parts()
    const before = baselineFrom(source).annotations
    const after: WordAnnotations = clone(before)
    after.comments.push({
      id: 'draft-cite', sourceId: null, author: null, initials: null, date: null,
      status: 'open', text: 'Cite block', editableBody: true, bodyChecksum: null,
      anchors: [{ blockId: 'b2', start: 0, end: 4 }, { blockId: 'b3', start: 0, end: 3 }]
    })
    const annotated = applyWordCatalogEdits({ parts: source, blockIds: BODY_IDS, beforeAnnotations: before, afterAnnotations: after })
    const authored = authorWordCitation(annotated.parts, { blockIndex: 1 },
      { tag: 'Doe2020', sourceType: 'Book', title: 'A Title', author: 'Doe', year: '2020' }, '(Doe, 2020)')
    const document = authored.parts.find(part => part.name === 'word/document.xml')!.data.toString()
    // The comment's markers survive the citation field authoring verbatim.
    expect(document).toContain('commentRangeStart')
    expect(document).toContain('commentRangeEnd')
    expect(document).toContain('CITATION Doe2020')
    const comments = authored.parts.find(part => part.name === 'word/comments.xml')!.data.toString()
    const model = importWordAnnotations(document, comments, BODY_IDS)
    // The start block now also carries the authored field text, so the comment's
    // start anchor correctly reaches the new end of its block; the end anchor is
    // untouched and the comment identity is stable.
    expect(model.comments.find(comment => comment.id === 'comment-1')!.anchors).toEqual([
      { blockId: 'b2', start: 0, end: 'beta(Doe, 2020)'.length }, { blockId: 'b3', start: 0, end: 3 }
    ])
  })

  it('relocates the reference across paragraphs and reports every rewritten block as touched', () => {
    const STYLED_REF = `<w:r><w:rPr><w:b/><w:color w:val="FF0000"/></w:rPr><w:commentReference w:id="0"/></w:r>`
    // b0 untouched; old range b1..b2; reference owner b3; new range b4..b5.
    const moveDoc =
      `<w:document xmlns:w="${W}"><w:body>` +
      `<w:p><w:r><w:t>alpha</w:t></w:r></w:p>` +
      `<w:p><w:commentRangeStart w:id="0"/><w:r><w:t>beta</w:t></w:r></w:p>` +
      `<w:p><w:r><w:t>gamma</w:t></w:r><w:commentRangeEnd w:id="0"/></w:p>` +
      `<w:p><w:r><w:t>delta</w:t></w:r>${STYLED_REF}</w:p>` +
      `<w:p><w:r><w:t>epsilon</w:t></w:r></w:p>` +
      `<w:p><w:r><w:t>zeta</w:t></w:r></w:p>` +
      `</w:body></w:document>`
    const moveParts: OoxmlZipPart[] = [
      { name: 'word/document.xml', data: Buffer.from(moveDoc) },
      { name: 'word/comments.xml', data: Buffer.from(
        `<w:comments xmlns:w="${W}"><w:comment w:id="0" w:author="Ada">` +
        `<w:p><w:r><w:t>First</w:t></w:r></w:p></w:comment></w:comments>`) },
      { name: '_rels/.rels', data: Buffer.from(
        `<Relationships xmlns="${RELS}"><Relationship Id="doc" Type="${OFFICE}/officeDocument" Target="word/document.xml"/></Relationships>`) },
      { name: 'word/_rels/document.xml.rels', data: Buffer.from(
        `<Relationships xmlns="${RELS}"><Relationship Id="c1" Type="${OFFICE}/comments" Target="comments.xml"/></Relationships>`) },
      { name: '[Content_Types].xml', data: Buffer.from(
        `<Types xmlns="${TYPES}"><Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/>` +
        `<Override PartName="/word/comments.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.comments+xml"/></Types>`) }
    ]
    const sourceBytes = writeZipParts(moveParts)
    const baselineModel = importWordFidelity(sourceBytes)
    const blocks = (baselineModel.content ?? []) as CanonNode[]
    expect(blocks).toHaveLength(6)
    const blockIds = blocks.map(node => String(node.attrs!.blockId))
    const prepared = prepareCanonicalWordCatalogChange({
      documentId: 'doc-move', sequence: 1, nonce: 'main-nonce-move',
      sourceBytes, baselineModel,
      expectedPackageHash: sha256hex(sourceBytes),
      expectedModelHash: sha256hex(JSON.stringify(baselineModel)),
      operation: {
        op: 'comment-move-range', id: 'comment-0',
        startBlockId: blockIds[4], startOffset: 0, endBlockId: blockIds[5], endOffset: 4
      }
    })
    // Every rewritten block is reported: old start/end, the reference owner
    // (neither an old nor a new endpoint) and the new endpoints. b0 is untouched.
    expect([...prepared.plan.touchedBlockIds].sort()).toEqual(
      [blockIds[1], blockIds[2], blockIds[3], blockIds[4], blockIds[5]].sort())
    expect(prepared.plan.touchedBlockIds).toContain(blockIds[3])
    expect(prepared.plan.rekeyedNodeIds).toEqual(expect.arrayContaining(
      [blockIds[1], blockIds[2], blockIds[3], blockIds[4], blockIds[5]]))
    expect(prepared.plan.freshNodeIds).toEqual([])
    // The untouched leading block keeps its exact baseline bytes and identity.
    const afterBlocks = (prepared.targetModel.content ?? []) as CanonNode[]
    expect(afterBlocks[0].attrs?.blockId).toBe(blockIds[0])
    expect(JSON.stringify(afterBlocks[0])).toBe(JSON.stringify(blocks[0]))
    // Rewritten blocks advanced their opaque checksums under stable identities.
    for (const index of [1, 2, 3]) {
      expect(afterBlocks[index].attrs?.blockId).toBe(blockIds[index])
      expect(afterBlocks[index].attrs?.checksum).not.toBe(blocks[index].attrs?.checksum)
    }
    // The styled reference run now follows the new end marker in the new end block.
    const documentXml = prepared.candidateParts.find(part => part.name === 'word/document.xml')!.data.toString()
    expect(documentXml).toContain(`<w:commentRangeEnd w:id="0"/>${STYLED_REF}`)
    expect(documentXml).toContain('<w:p><w:r><w:t>delta</w:t></w:r></w:p>')
    expect(documentXml.match(/commentReference/g)).toHaveLength(1)
    // Reimported anchors are exactly the new endpoints.
    const reimported = importWordFidelity(prepared.candidateBytes)
    const reimportedIds = ((reimported.content ?? []) as CanonNode[]).map(node => String(node.attrs!.blockId))
    const catalog = (reimported.attrs as Record<string, unknown>).wordAnnotations as WordAnnotations
    expect(catalog.comments[0].anchors).toEqual([
      { blockId: reimportedIds[4], start: 0, end: 7 },
      { blockId: reimportedIds[5], start: 0, end: 4 }
    ])
    // The full normalized canonical target matches the actual ZIP bytes.
    expect(stripBlockIds(prepared.targetModel)).toEqual(stripBlockIds(reimported))
  })
})

describe('annotation / field interoperability', () => {
  const FIELD_DOCUMENT =
    `<w:document xmlns:w="${W}"><w:body>` +
    `<w:p><w:r><w:t>alpha</w:t></w:r></w:p>` +
    `<w:p><w:fldSimple w:instr=" PAGE "><w:r><w:t>2</w:t></w:r></w:fldSimple></w:p>` +
    `<w:p><w:r><w:t>gamma</w:t></w:r></w:p>` +
    `</w:body></w:document>`

  function fieldParts(): OoxmlZipPart[] {
    return [
      { name: 'word/document.xml', data: Buffer.from(FIELD_DOCUMENT) },
      { name: 'word/comments.xml', data: Buffer.from(`<w:comments xmlns:w="${W}"></w:comments>`) },
      { name: '_rels/.rels', data: Buffer.from(
        `<Relationships xmlns="${RELS}"><Relationship Id="doc" Type="${OFFICE}/officeDocument" Target="word/document.xml"/></Relationships>`) },
      { name: 'word/_rels/document.xml.rels', data: Buffer.from(
        `<Relationships xmlns="${RELS}"><Relationship Id="c1" Type="${OFFICE}/comments" Target="comments.xml"/></Relationships>`) },
      { name: '[Content_Types].xml', data: Buffer.from(
        `<Types xmlns="${TYPES}"><Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/>` +
        `<Override PartName="/word/comments.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.comments+xml"/></Types>`) }
    ]
  }

  it('refreshes a field cache inside a spanned intermediate block without disturbing the comment range', () => {
    const source = fieldParts()
    const before = importWordAnnotations(FIELD_DOCUMENT, `<w:comments xmlns:w="${W}"></w:comments>`, BODY_IDS)
    const after: WordAnnotations = clone(before)
    after.comments.push({
      id: 'draft-field', sourceId: null, author: null, initials: null, date: null,
      status: 'open', text: 'Over field', editableBody: true, bodyChecksum: null,
      anchors: [
        { blockId: 'b1', start: 0, end: 5 },
        { blockId: 'b2', start: 0, end: 1 },
        { blockId: 'b3', start: 0, end: 5 }
      ]
    })
    const annotated = applyWordCatalogEdits({ parts: source, blockIds: BODY_IDS, beforeAnnotations: before, afterAnnotations: after })
    const document = annotated.parts.find(part => part.name === 'word/document.xml')!.data.toString()
    // Same-length cache refresh: the spanned block's text length is unchanged.
    const fields = importWordFields(document, BODY_IDS)
    const refreshed = updateFieldCache(document, fields.fields[0].id, '5')
    expect(refreshed).toContain('<w:t xml:space="preserve">5</w:t>')
    expect(refreshed).toContain('commentRangeStart')
    expect(refreshed).toContain('commentRangeEnd')
    const comments = annotated.parts.find(part => part.name === 'word/comments.xml')!.data.toString()
    expect(importWordAnnotations(refreshed, comments, BODY_IDS).comments[0].anchors).toEqual([
      { blockId: 'b1', start: 0, end: 5 },
      { blockId: 'b2', start: 0, end: 1 },
      { blockId: 'b3', start: 0, end: 5 }
    ])
  })
})

describe('expanded annotations stability', () => {
  it('is deterministic: identical multi-block preparations seal identical plan JSON', () => {
    const source = parts()
    const baseline = baselineFrom(source)
    const build = () => prepareWordCatalogChange({
      documentId: 'doc-range', sequence: 9, nonce: 'nonce-stable-1',
      sourcePackageHash: wordCatalogPartsDigest(source),
      modelHash: wordCatalogBaselineDigest(baseline),
      parts: source, blockIds: BODY_IDS, baseline,
      operation: { op: 'comment-create-range', id: 'comment-stable',
        startBlockId: 'b1', startOffset: 2, endBlockId: 'b3', endOffset: 3,
        author: null, initials: null, date: null, text: 'S' }
    })
    expect(stable(build().plan)).toBe(stable(build().plan))
    void stable
  })
})
