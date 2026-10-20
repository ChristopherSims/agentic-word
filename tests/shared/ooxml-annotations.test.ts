/**
 * Contract tests for the shared annotation schemas: per-revision resolvable
 * action restrictions, compound-numbering pairing rules and the
 * `bootstrappedThreads` evidence carried by catalog preparation plans.
 */
import { describe, expect, it } from 'vitest'
import {
  isWordAnnotations, isWordCanonicalCatalogPlan, isWordCatalogPreparationPlan, isWordComment, isWordRevision,
  WORD_ANNOTATIONS_VERSION,
  WORD_CATALOG_PREPARATION_FORMAT, WORD_CATALOG_PREPARATION_VERSION,
  WORD_CANONICAL_PREPARATION_FORMAT, WORD_CANONICAL_PREPARATION_VERSION
} from '../../src/shared/ooxml-annotations'

const revision = (overrides: Record<string, unknown> = {}) => ({
  id: 'revision-1', sourceId: '1', kind: 'insert', author: null, date: null,
  state: 'pending', anchors: [], ...overrides
})

describe('WordComment canonical body claim', () => {
  const comment = (overrides: Record<string, unknown> = {}) => ({
    id: 'comment-1', sourceId: '1', author: null, initials: null, date: null,
    status: 'open', text: 'Hello', editableBody: true, bodyChecksum: null, anchors: [], ...overrides
  })
  const capturedBody = {
    version: 1, paragraphs: [{ kind: 'paragraph', attributes: null, inlines: [
      { kind: 'text', text: 'Hello', bold: false, italic: true, underline: false, strike: false, color: 'FF0000' }
    ] }]
  }

  it('accepts a captured body that matches the plain projection, and plain catalogs without one', () => {
    expect(isWordComment(comment())).toBe(true)
    expect(isWordComment(comment({ body: null }))).toBe(true)
    expect(isWordComment(comment({ body: capturedBody }))).toBe(true)
    // Formatting lives in the body claim, so identical text with a different
    // body is a different catalog entry.
    expect(isWordComment(comment({ body: capturedBody }))).toBe(true)
  })

  it('refuses a body that disagrees with the plain projection or the bounded shape', () => {
    expect(isWordComment(comment({ body: capturedBody, text: 'Other' }))).toBe(false)
    expect(isWordComment(comment({ body: { version: 1, paragraphs: [] } }))).toBe(false)
    expect(isWordComment(comment({ body: 'rich' }))).toBe(false)
    expect(isWordComment(comment({ body: capturedBody, junk: 1 }))).toBe(false)
  })
})

describe('WordRevision resolvableActions', () => {
  it('accepts a one-direction restriction on a resolvable revision', () => {
    expect(isWordRevision(revision({ readOnly: false, resolvableActions: ['accept'] }))).toBe(true)
    expect(isWordRevision(revision({ readOnly: false, resolvableActions: ['reject'] }))).toBe(true)
  })

  it('refuses an unrestricted pair, duplicates, junk and read-only restrictions', () => {
    expect(isWordRevision(revision({ readOnly: false, resolvableActions: ['accept', 'reject'] }))).toBe(false)
    expect(isWordRevision(revision({ readOnly: false, resolvableActions: ['accept', 'accept'] }))).toBe(false)
    expect(isWordRevision(revision({ readOnly: false, resolvableActions: [] }))).toBe(false)
    expect(isWordRevision(revision({ readOnly: false, resolvableActions: ['merge'] }))).toBe(false)
    expect(isWordRevision(revision({ readOnly: true, resolvableActions: ['accept'] }))).toBe(false)
  })
})

describe('compound numbering pairing in the catalog', () => {
  const pair = (overrides: Record<string, unknown> = {}) => ({
    version: WORD_ANNOTATIONS_VERSION,
    comments: [],
    revisions: [
      revision({ id: 'revision-5', sourceId: '5', kind: 'numbering', readOnly: false, pairedSourceId: '6' }),
      revision({ id: 'revision-6', sourceId: '6', kind: 'paragraph-format', readOnly: false, pairedSourceId: '5' }),
      ...((overrides.revisions as unknown[]) ?? [])
    ]
  })

  it('accepts a fully resolvable numbering/snapshot pair', () => {
    expect(isWordAnnotations(pair())).toBe(true)
  })

  it('refuses one-sided, mismatched, read-only or direction-restricted pairs', () => {
    const oneSided = pair()
    ;(oneSided.revisions[1] as Record<string, unknown>).pairedSourceId = undefined
    expect(isWordAnnotations(oneSided)).toBe(false)
    const mismatched = pair()
    ;(mismatched.revisions[1] as Record<string, unknown>).pairedSourceId = '9'
    expect(isWordAnnotations(mismatched)).toBe(false)
    const readOnlyPair = pair()
    ;(readOnlyPair.revisions[0] as Record<string, unknown>).readOnly = true
    expect(isWordAnnotations(readOnlyPair)).toBe(false)
    // A compound pair resolves in both directions; an accept-only restriction
    // on either half contradicts the pairing proof.
    const restricted = pair()
    ;(restricted.revisions[0] as Record<string, unknown>).resolvableActions = ['accept']
    expect(isWordAnnotations(restricted)).toBe(false)
  })

  it('keeps move pairing rules intact and refuses cross-kind move pairs', () => {
    const move = {
      version: WORD_ANNOTATIONS_VERSION,
      comments: [],
      revisions: [
        revision({ id: 'revision-1', sourceId: '1', kind: 'move-from', readOnly: false, pairedSourceId: '2' }),
        revision({ id: 'revision-2', sourceId: '2', kind: 'move-to', readOnly: false, pairedSourceId: '1' })
      ]
    }
    expect(isWordAnnotations(move)).toBe(true)
    const cross = {
      version: WORD_ANNOTATIONS_VERSION,
      comments: [],
      revisions: [
        revision({ id: 'revision-1', sourceId: '1', kind: 'move-from', readOnly: false, pairedSourceId: '2' }),
        revision({ id: 'revision-2', sourceId: '2', kind: 'numbering', readOnly: false, pairedSourceId: '1' })
      ]
    }
    expect(isWordAnnotations(cross)).toBe(false)
    expect(isWordAnnotations(pair({
      revisions: [revision({ id: 'revision-7', sourceId: '7', kind: 'delete', readOnly: false, pairedSourceId: '8' })]
    }))).toBe(false)
  })
})

describe('catalog plan bootstrappedThreads evidence', () => {
  const hash = 'a'.repeat(64)
  const base = {
    format: WORD_CATALOG_PREPARATION_FORMAT, version: WORD_CATALOG_PREPARATION_VERSION,
    documentId: 'doc-1', sequence: 1, nonce: 'nonce-1234',
    sourcePackageHash: hash, modelHash: hash, targetPackageHash: hash, targetModelHash: hash,
    operation: { op: 'comment-reply', id: 'comment-9', parentId: 'comment-0', author: null, initials: null, date: null, text: 'x' },
    createdComments: [{
      id: 'comment-9', sourceId: '1',
      thread: { paraId: '00000002', paraIdParent: '00000001', done: false }
    }],
    removedComments: [], movedComments: [], resolvedComments: [],
    createdRevisions: [], resolvedRevisions: [], refreshedFields: [],
    authoredCitation: null, touchedBlockIds: [], changedParts: [],
    rebindings: [], bodyChanged: false, bodyModelPreserved: true,
    requiresModelReprojection: false, rebindOnly: false, digest: hash
  }

  it('accepts exactly one bootstrap entry on a reply plan and omits it otherwise', () => {
    expect(isWordCatalogPreparationPlan(base)).toBe(true)
    expect(isWordCatalogPreparationPlan({
      ...base,
      bootstrappedThreads: [{ id: 'comment-0', sourceId: '0', paraId: '00000001' }]
    })).toBe(true)
    // Absent evidence never asserts a bootstrap (legacy plans).
    const legacy = { ...base } as Record<string, unknown>
    delete legacy.bootstrappedThreads
    expect(isWordCatalogPreparationPlan(legacy)).toBe(true)
  })

  it('refuses bootstrap evidence on other operations, duplicates and malformed entries', () => {
    expect(isWordCatalogPreparationPlan({
      ...base,
      operation: { op: 'comment-text', id: 'comment-0', text: 'x' },
      bootstrappedThreads: [{ id: 'comment-0', sourceId: '0', paraId: '00000001' }]
    })).toBe(false)
    expect(isWordCatalogPreparationPlan({
      ...base,
      bootstrappedThreads: [
        { id: 'comment-0', sourceId: '0', paraId: '00000001' },
        { id: 'comment-1', sourceId: '1', paraId: '00000002' }
      ]
    })).toBe(false)
    expect(isWordCatalogPreparationPlan({
      ...base,
      bootstrappedThreads: [{ id: 'comment-0', sourceId: '0', paraId: 'nope' }]
    })).toBe(false)
    expect(isWordCatalogPreparationPlan({
      ...base,
      bootstrappedThreads: [{ id: 'comment-0', sourceId: '0', paraId: '00000001', extra: true }]
    })).toBe(false)
  })

  it('validates the same evidence on canonical plans', () => {
    const canonical = {
      ...base,
      format: WORD_CANONICAL_PREPARATION_FORMAT, version: WORD_CANONICAL_PREPARATION_VERSION,
      sourcePartsDigest: hash, catalogDigest: hash, targetPartsDigest: hash, targetCatalogDigest: hash,
      rekeyedNodeIds: [], freshNodeIds: [],
      bootstrappedThreads: [{ id: 'comment-0', sourceId: '0', paraId: '00000001' }]
    }
    expect(isWordCanonicalCatalogPlan(canonical)).toBe(true)
    expect(isWordCanonicalCatalogPlan({ ...canonical, bootstrappedThreads: [] })).toBe(true)
    expect(isWordCanonicalCatalogPlan({
      ...canonical,
      bootstrappedThreads: [{ id: 'comment-0', sourceId: '0', paraId: '00000001' }],
      operation: { op: 'comment-delete', id: 'comment-0' }
    })).toBe(false)
    expect(isWordCanonicalCatalogPlan({
      ...canonical,
      bootstrappedThreads: [{ id: 'comment-0', sourceId: '0' }]
    })).toBe(false)
  })
})
