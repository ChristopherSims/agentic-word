/**
 * Ready-to-wire catalog bridge between the canonical annotation/field models
 * and verified package parts. This is the only entry point the document
 * coordinator needs once the central schema lock is released.
 *
 * Authority contract:
 * - `parts` must be the verified current package bytes; nothing here reads
 *   files or selects paths. Part identity is package-relative names only.
 * - The `before` catalogs are verified against a fresh import of the actual
 *   current XML (source ids, anchors, authors, instructions). A mismatch is a
 *   stale-model refusal, never a silent rebase. Canonical comment ids may
 *   differ from imported ids only when their `sourceId` mapping is exact and
 *   consistent — that is the stable proven identity path.
 * - Exact no-op: when `after` equals `before` (or both are absent), the
 *   returned parts array carries the original part buffers untouched and
 *   `changedParts` is empty.
 * - Implemented edits: comment text replacement, comment create/delete,
 *   source-bound single- and multi-block comment range moves (Unicode-aware,
 *   marker-preserving, cross-paragraph and table-spanning where provable, with
 *   the `w:commentReference` run relocated verbatim to follow the new end
 *   marker),
 *   run-level revision accept/reject, explicit field cache refresh (body and
 *   referenced story parts), and modern-comment resolve/reopen through
 *   `commentsExtended.xml` where the thread linkage was captured
 *   unambiguously. Author/date changes, instruction edits, reply-thread
 *   status changes, unknown/locked field writes and tracked-change authoring
 *   through the catalog refuse rather than flatten.
 *
 * Model/receipt contract (opaque-carrier rule): edits that change
 * `word/document.xml` or a story part change bytes behind the canonical body
 * model. The bridge never pretends otherwise: `receipt.bodyModelPreserved`
 * is true only for comment-definition-only edits (the body model stays
 * authoritative unchanged). Every other edit sets
 * `receipt.requiresModelReprojection` and reports `touchedBlockIds` with
 * stable canonical block identities plus `rebindOnly` when the change is a
 * field-cache/preserved-checksum refresh that alters bytes but not modeled
 * semantics. The parent must reproject the canonical model (or rebind the
 * preserved-block checksums) from the returned parts before acknowledging a
 * save receipt; it must not keep editing the old model against the new bytes.
 */
import type { OoxmlZipPart } from '../ooxml-zip'
import {
  addWordCommentRange, commentRangeTargetFromAnchors, commentReferenceOwnerBlockIndexes,
  editWordCommentText, importWordAnnotations,
  moveWordCommentRangeBlocks, publishCommentsPart, removeWordComment, resolveCommentsExtendedPartName,
  resolveCommentsPartName, resolveWordRevision, setWordCommentThreadDone
} from './annotations'
import { importWordStoryFields, updateFieldCache } from './fields'
import {
  isWordAnnotations, isWordFieldScope, isWordFields,
  type WordAnnotationAnchor, type WordAnnotations, type WordComment, type WordCommentStatus, type WordField,
  type WordFieldScope, type WordFields, type WordRevision
} from '../../shared/ooxml-annotations'

const OFFICE_REL = 'http://schemas.openxmlformats.org/officeDocument/2006/relationships'
const STRICT_OFFICE_REL = 'http://purl.oclc.org/ooxml/officeDocument/relationships'
const STRICT_WORD = 'http://purl.oclc.org/ooxml/wordprocessingml/main'

// ─── Public types ───

/** One referenced header/footer story's field catalog edit, bound to its part. */
export interface WordStoryFieldEdits {
  scope: WordFieldScope
  blockIds: string[]
  before: WordFields
  after: WordFields
}

export interface WordCatalogEditInput {
  /** Verified current package parts (immutable inputs; never mutated). */
  parts: readonly OoxmlZipPart[]
  /** Trusted physical block identities for the main document body, in block order. */
  blockIds: string[]
  beforeAnnotations?: WordAnnotations
  afterAnnotations?: WordAnnotations
  beforeFields?: WordFields
  afterFields?: WordFields
  storyFields?: WordStoryFieldEdits[]
}

export interface WordCatalogReceipt {
  /** Comment ids whose definition text was replaced (definition part only). */
  commentTextEdits: string[]
  /** Created comments with their allocated source identities and anchors. */
  createdComments: Array<{ id: string; sourceId: string; anchors: WordAnnotationAnchor[] }>
  removedComments: Array<{ id: string; sourceId: string }>
  /** Range moves with the comment's new (single- or multi-block) anchors. */
  movedComments: Array<{ id: string; sourceId: string; anchors: WordAnnotationAnchor[] }>
  /**
   * Modern-comment resolve/reopen transitions applied through
   * `commentsExtended.xml` (`w15:done`). Definition-part-only edits: the
   * canonical body model stays authoritative exactly as-is.
   */
  resolvedComments: Array<{ id: string; sourceId: string; status: WordCommentStatus }>
  /**
   * Tracked changes authored through the typed revision operations with
   * their allocated source identities and canonical anchors. Authored
   * revisions stay `pending` for explicit accept/reject later.
   */
  createdRevisions: Array<{ id: string; sourceId: string; anchors: WordAnnotationAnchor[] }>
  resolvedRevisions: Array<{ id: string; sourceId: string; action: 'accept' | 'reject' }>
  refreshedFields: Array<{ scope: WordFieldScope; id: string }>
  /** Package parts whose bytes changed (e.g. `word/document.xml`). */
  changedParts: string[]
  /** True when a body/story content part changed bytes. */
  bodyChanged: boolean
  /**
   * True when only the comment-definition part changed: the canonical body
   * model stays authoritative exactly as-is.
   */
  bodyModelPreserved: boolean
  /**
   * True when the parent must reproject the canonical model from the returned
   * parts before acknowledging the edit. Never silently save behind an
   * unchanged model.
   */
  requiresModelReprojection: boolean
  /**
   * True when the byte change is a field-cache/preserved-checksum refresh
   * only: modeled semantics are unchanged, but preserved-block checksums and
   * the package hash must be rebound.
   */
  rebindOnly: boolean
  /** Stable canonical block identities touched by body/story edits. */
  touchedBlockIds: string[]
}

export interface WordCatalogEditResult {
  /** Full part list; unchanged entries are the original buffer objects. */
  parts: OoxmlZipPart[]
  receipt: WordCatalogReceipt
}

// ─── Catalog verification ───

const stableStringify = (value: unknown): string => {
  if (value === null || typeof value !== 'object') return JSON.stringify(value)
  if (Array.isArray(value)) return `[${value.map(stableStringify).join(',')}]`
  const entries = Object.entries(value as Record<string, unknown>)
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([key, entry]) => `${JSON.stringify(key)}:${stableStringify(entry)}`)
  return `{${entries.join(',')}}`
}

const sameAnchors = (a: WordAnnotationAnchor[], b: WordAnnotationAnchor[]): boolean =>
  stableStringify(a) === stableStringify(b)

/**
 * Verify a caller-supplied `before` catalog against the catalog imported from
 * the actual current XML. Comments/revisions match by `sourceId`; a canonical
 * id differing from the imported `comment-<n>` id is accepted only when the
 * sourceId mapping is exact and unambiguous. Metadata (anchors, author, date,
 * text of editable bodies, kind) must match exactly.
 */
function assertAnnotationsCurrent(before: WordAnnotations, current: WordAnnotations): void {
  const currentComments = new Map<string, WordComment>()
  for (const comment of current.comments) {
    if (comment.sourceId === null) throw new Error('Imported Word comment lacks a source identity')
    currentComments.set(comment.sourceId, comment)
  }
  const seen = new Set<string>()
  for (const comment of before.comments) {
    if (comment.sourceId === null) throw new Error('Stale Word annotation catalog: unbound comment in baseline')
    const actual = currentComments.get(comment.sourceId)
    if (!actual) throw new Error('Stale Word annotation catalog: comment missing from current package')
    if (seen.has(comment.sourceId)) throw new Error('Stale Word annotation catalog: duplicate source identity')
    seen.add(comment.sourceId)
    if (!sameAnchors(comment.anchors, actual.anchors) ||
        comment.author !== actual.author || comment.date !== actual.date ||
        comment.initials !== actual.initials || comment.editableBody !== actual.editableBody ||
        comment.status !== actual.status ||
        stableStringify(comment.thread ?? null) !== stableStringify(actual.thread ?? null) ||
        (comment.editableBody && comment.text !== actual.text)) {
      throw new Error('Stale Word annotation catalog: comment metadata changed')
    }
  }
  if (seen.size !== currentComments.size) throw new Error('Stale Word annotation catalog: unknown comments in package')
  const currentRevisions = new Map<string, WordRevision>()
  for (const revision of current.revisions) {
    if (revision.sourceId === null) throw new Error('Imported Word revision lacks a source identity')
    currentRevisions.set(revision.sourceId, revision)
  }
  const seenRevisions = new Set<string>()
  for (const revision of before.revisions) {
    if (revision.sourceId === null) throw new Error('Stale Word annotation catalog: unbound revision in baseline')
    const actual = currentRevisions.get(revision.sourceId)
    if (!actual) throw new Error('Stale Word annotation catalog: revision missing from current package')
    if (seenRevisions.has(revision.sourceId)) throw new Error('Stale Word annotation catalog: duplicate source identity')
    seenRevisions.add(revision.sourceId)
    if (revision.kind !== actual.kind || revision.author !== actual.author || revision.date !== actual.date ||
        !sameAnchors(revision.anchors, actual.anchors)) {
      throw new Error('Stale Word annotation catalog: revision metadata changed')
    }
  }
  if (seenRevisions.size !== currentRevisions.size) {
    throw new Error('Stale Word annotation catalog: unknown revisions in package')
  }
}

function assertFieldsCurrent(before: WordFields, current: WordFields): void {
  if (before.fields.length !== current.fields.length) {
    throw new Error('Stale Word field catalog: field count changed')
  }
  before.fields.forEach((field, index) => {
    const actual = current.fields[index]
    if (field.id !== actual.id || field.kind !== actual.kind || field.form !== actual.form ||
        field.instruction !== actual.instruction || field.readOnly !== actual.readOnly ||
        !sameAnchors([field.anchor], [actual.anchor]) || field.cached !== actual.cached) {
      throw new Error('Stale Word field catalog: field metadata changed')
    }
  })
}

// ─── Diff and application ───

interface PlannedEdits {
  commentText: Array<{ id: string; sourceId: string; text: string }>
  commentCreate: Array<{ id: string; comment: WordComment }>
  commentRemove: Array<{ id: string; sourceId: string }>
  commentMove: Array<{ id: string; sourceId: string; anchors: WordAnnotationAnchor[]; previous: WordAnnotationAnchor[] }>
  commentStatus: Array<{ id: string; sourceId: string; status: WordCommentStatus }>
  revisionResolve: Array<{ id: string; sourceId: string; action: 'accept' | 'reject' }>
}

function planAnnotationEdits(before: WordAnnotations, after: WordAnnotations): PlannedEdits {
  const plan: PlannedEdits = { commentText: [], commentCreate: [], commentRemove: [], commentMove: [], commentStatus: [], revisionResolve: [] }
  const beforeComments = new Map(before.comments.map(comment => [comment.id, comment]))
  const afterComments = new Map(after.comments.map(comment => [comment.id, comment]))
  if (beforeComments.size !== before.comments.length || afterComments.size !== after.comments.length) {
    throw new Error('Duplicate Word comment identities')
  }
  for (const [id, next] of Array.from(afterComments)) {
    const previous = beforeComments.get(id)
    if (!previous) {
      // Creation: unbound draft, open, editable text body, at least one anchor.
      if (next.sourceId !== null || next.status !== 'open' || !next.editableBody || next.bodyChecksum !== null ||
          next.thread != null) {
        throw new Error('Word comment creation requires an unbound editable draft')
      }
      if (!next.anchors.length) throw new Error('Word comment creation requires at least one anchor')
      plan.commentCreate.push({ id, comment: next })
      continue
    }
    if (previous.sourceId === null || next.sourceId !== previous.sourceId) {
      throw new Error('Word comment source identities cannot be reassigned')
    }
    if (previous.author !== next.author || previous.initials !== next.initials || previous.date !== next.date) {
      throw new Error('Word comment metadata edits are not implemented')
    }
    if (!sameAnchors(previous.anchors, next.anchors)) {
      // Native range move: the new anchors must form one canonical source-bound
      // range (single block, or a distinct ordered multi-block span). Reordered,
      // duplicated, cross-story or unbound anchors are refused by the range
      // validator against the trusted block list before any byte is written.
      if (!next.anchors.length) throw new Error('Word comment range move requires at least one anchor')
      plan.commentMove.push({ id, sourceId: previous.sourceId, anchors: next.anchors, previous: previous.anchors })
    }
    if (previous.status !== next.status) {
      // Modern-comment resolve/reopen: only through a captured unambiguous
      // commentsExtended thread, and the only thread change allowed alongside
      // is the mirrored `done` flag. Classic comments, replies and ambiguous
      // linkages stay preserved read-only.
      if (!previous.thread || !next.thread) {
        throw new Error('Word comment status requires a captured modern-comment thread')
      }
      const { done: _before, ...threadRest } = previous.thread
      const { done: nextDone, ...nextRest } = next.thread
      if (stableStringify(threadRest) !== stableStringify(nextRest) ||
          nextDone !== (next.status === 'resolved')) {
        throw new Error('Word comment thread metadata edits are not implemented')
      }
      plan.commentStatus.push({ id, sourceId: previous.sourceId, status: next.status })
    } else if (stableStringify(previous.thread ?? null) !== stableStringify(next.thread ?? null)) {
      throw new Error('Word comment thread metadata edits are not implemented')
    }
    if (previous.editableBody !== next.editableBody) throw new Error('Word comment body kind cannot change')
    if (previous.text !== next.text) {
      if (!previous.editableBody) throw new Error('Word comment body is preserved read-only')
      plan.commentText.push({ id, sourceId: previous.sourceId, text: next.text })
    }
  }
  for (const [id, previous] of Array.from(beforeComments)) {
    if (afterComments.has(id)) continue
    if (previous.sourceId === null) throw new Error('Unbound Word comment removal is not a package edit')
    plan.commentRemove.push({ id, sourceId: previous.sourceId })
  }
  const beforeRevisions = new Map(before.revisions.map(revision => [revision.id, revision]))
  const afterRevisions = new Map(after.revisions.map(revision => [revision.id, revision]))
  if (beforeRevisions.size !== before.revisions.length || afterRevisions.size !== after.revisions.length) {
    throw new Error('Duplicate Word revision identities')
  }
  for (const [id, next] of Array.from(afterRevisions)) {
    const previous = beforeRevisions.get(id)
    if (!previous) {
      throw new Error('Tracked-change authoring is not a catalog edit; use the revision authoring APIs')
    }
    if (previous.sourceId === null || next.sourceId !== previous.sourceId ||
        previous.kind !== next.kind || previous.author !== next.author || previous.date !== next.date ||
        !sameAnchors(previous.anchors, next.anchors)) {
      throw new Error('Word revision metadata edits are not implemented')
    }
    if (previous.state === next.state) continue
    if (previous.state !== 'pending') throw new Error('Word revision decisions are final')
    if (next.state === 'accepted') plan.revisionResolve.push({ id, sourceId: previous.sourceId, action: 'accept' })
    else if (next.state === 'rejected') plan.revisionResolve.push({ id, sourceId: previous.sourceId, action: 'reject' })
    else throw new Error('Word revision state cannot revert to pending')
  }
  for (const id of Array.from(beforeRevisions.keys())) {
    if (!afterRevisions.has(id)) throw new Error('Word revision removal is not implemented; accept or reject instead')
  }
  return plan
}

function planFieldEdits(before: WordFields, after: WordFields): Array<{ id: string; cached: string }> {
  if (before.fields.length !== after.fields.length) {
    throw new Error('Word field authoring/removal is not a catalog edit; use the page-number authoring APIs')
  }
  const edits: Array<{ id: string; cached: string }> = []
  before.fields.forEach((field: WordField, index: number) => {
    const next = after.fields[index]
    if (field.id !== next.id || field.kind !== next.kind || field.form !== next.form ||
        !sameAnchors([field.anchor], [next.anchor])) {
      throw new Error('Word field identities cannot be reassigned')
    }
    if (field.instruction !== next.instruction) throw new Error('Word field instruction edits are not implemented')
    if (field.readOnly !== next.readOnly) throw new Error('Word field lock changes are not implemented')
    if (field.cached === next.cached) return
    if (field.readOnly || field.kind === 'unknown') throw new Error('Word field is preserved read-only')
    if (next.cached === null) throw new Error('Word field cache removal is not implemented')
    edits.push({ id: field.id, cached: next.cached })
  })
  return edits
}

function replacePart(parts: readonly OoxmlZipPart[], name: string, data: Buffer): OoxmlZipPart[] {
  return parts.map(part => part.name === name ? { name, data } : part)
}

function partBytes(parts: readonly OoxmlZipPart[], name: string): Buffer {
  const part = parts.find(entry => entry.name === name)
  if (!part) throw new Error(`Word package part missing: ${name}`)
  return part.data
}

function relationshipNamespace(documentXml: string): string {
  return documentXml.includes(`"${STRICT_WORD}"`) ? STRICT_OFFICE_REL : OFFICE_REL
}

/**
 * Apply validated annotation/field catalog edits to verified package parts.
 * See the module header for the authority and model/receipt contract.
 */
export function applyWordCatalogEdits(input: WordCatalogEditInput): WordCatalogEditResult {
  const { parts, blockIds } = input
  if (!Array.isArray(parts) || !parts.length ||
      parts.some(part => !part || typeof part.name !== 'string' || !Buffer.isBuffer(part.data))) {
    throw new Error('Invalid Word catalog package parts')
  }
  const documentXml = partBytes(parts, 'word/document.xml').toString('utf8')
  const commentsPartName = resolveCommentsPartName(parts)
  const commentsXml = commentsPartName ? partBytes(parts, commentsPartName).toString('utf8') : null
  const extendedPartName = resolveCommentsExtendedPartName(parts)
  const extendedXml = extendedPartName ? partBytes(parts, extendedPartName).toString('utf8') : null

  // Verify baselines against the actual current XML before planning anything.
  const hasAnnotationEdits = input.beforeAnnotations !== undefined || input.afterAnnotations !== undefined
  const hasFieldEdits = input.beforeFields !== undefined || input.afterFields !== undefined
  if (hasAnnotationEdits && (!input.beforeAnnotations || !input.afterAnnotations)) {
    throw new Error('Word annotation catalog edits require both before and after models')
  }
  if (hasFieldEdits && (!input.beforeFields || !input.afterFields)) {
    throw new Error('Word field catalog edits require both before and after models')
  }
  const receipt: WordCatalogReceipt = {
    commentTextEdits: [], createdComments: [], removedComments: [], movedComments: [], resolvedComments: [],
    createdRevisions: [], resolvedRevisions: [], refreshedFields: [],
    changedParts: [], bodyChanged: false, bodyModelPreserved: true,
    requiresModelReprojection: false, rebindOnly: false, touchedBlockIds: []
  }

  let nextDocument = documentXml
  let nextComments = commentsXml
  let nextExtended = extendedXml
  const touched = new Set<string>()

  if (hasAnnotationEdits) {
    const before = input.beforeAnnotations!
    const after = input.afterAnnotations!
    if (!isWordAnnotations(before) || !isWordAnnotations(after)) throw new Error('Invalid Word annotation catalog')
    const current = importWordAnnotations(documentXml, commentsXml, blockIds, extendedXml)
    assertAnnotationsCurrent(before, current)
    if (stableStringify(before) === stableStringify(after)) {
      // exact no-op; fall through with no edits
    } else {
      const plan = planAnnotationEdits(before, after)
      for (const edit of plan.commentText) {
        if (nextComments === null) throw new Error('Word comments part is missing')
        nextComments = editWordCommentText(nextComments, edit.sourceId, edit.text)
        receipt.commentTextEdits.push(edit.id)
      }
      for (const creation of plan.commentCreate) {
        const anchors = creation.comment.anchors
        const target = commentRangeTargetFromAnchors(nextDocument, blockIds, anchors)
        const result = addWordCommentRange(nextDocument, nextComments, target,
          { author: creation.comment.author, initials: creation.comment.initials,
            date: creation.comment.date, text: creation.comment.text })
        nextDocument = result.documentXml
        nextComments = result.commentsXml
        receipt.createdComments.push({ id: creation.id, sourceId: result.sourceId, anchors })
        touched.add(anchors[0].blockId)
        touched.add(anchors[anchors.length - 1].blockId)
      }
      for (const removal of plan.commentRemove) {
        if (nextComments === null) throw new Error('Word comments part is missing')
        const before_comment = before.comments.find(comment => comment.id === removal.id)!
        // The reference run is removed wherever it lives: report its owner
        // block(s) too, or canonical reprojection would see an unreported
        // node change.
        for (const ownerIndex of commentReferenceOwnerBlockIndexes(nextDocument, removal.sourceId)) {
          const ownerId = blockIds[ownerIndex]
          if (ownerId) touched.add(ownerId)
        }
        const result = removeWordComment(nextDocument, nextComments, removal.sourceId)
        nextDocument = result.documentXml
        nextComments = result.commentsXml
        receipt.removedComments.push(removal)
        before_comment.anchors.forEach(anchor => touched.add(anchor.blockId))
      }
      for (const move of plan.commentMove) {
        const target = commentRangeTargetFromAnchors(nextDocument, blockIds, move.anchors)
        const moved = moveWordCommentRangeBlocks(nextDocument, move.sourceId, target)
        nextDocument = moved.documentXml
        receipt.movedComments.push({ id: move.id, sourceId: move.sourceId, anchors: move.anchors })
        // Both boundary sets plus the relocated reference owner are rewritten:
        // every one of them must be reported as touched.
        move.anchors.forEach(anchor => touched.add(anchor.blockId))
        move.previous.forEach(anchor => touched.add(anchor.blockId))
        if (moved.referenceOwnerBlockIndex !== null) {
          const ownerId = blockIds[moved.referenceOwnerBlockIndex]
          if (ownerId) touched.add(ownerId)
        }
      }
      for (const statusEdit of plan.commentStatus) {
        // Byte-precise w15:done toggle in the existing extension part; the
        // body and comments definition are untouched, so no blocks are
        // touched and the body model stays authoritative.
        if (nextExtended === null || extendedPartName === null) {
          throw new Error('Word commentsExtended part is missing')
        }
        const comment = before.comments.find(entry => entry.id === statusEdit.id)!
        nextExtended = setWordCommentThreadDone(nextExtended, comment.thread!.paraId, statusEdit.status === 'resolved')
        receipt.resolvedComments.push(statusEdit)
      }
      for (const resolution of plan.revisionResolve) {
        nextDocument = resolveWordRevision(nextDocument, resolution.sourceId, resolution.action)
        receipt.resolvedRevisions.push(resolution)
        const revision = before.revisions.find(entry => entry.id === resolution.id)!
        revision.anchors.forEach(anchor => touched.add(anchor.blockId))
      }
    }
  }

  if (hasFieldEdits) {
    const before = input.beforeFields!
    const after = input.afterFields!
    if (!isWordFields(before) || !isWordFields(after)) throw new Error('Invalid Word field catalog')
    assertFieldsCurrent(before, importWordStoryFields(documentXml, blockIds))
    for (const edit of planFieldEdits(before, after)) {
      nextDocument = updateFieldCache(nextDocument, edit.id, edit.cached)
      const field = before.fields.find(entry => entry.id === edit.id)!
      receipt.refreshedFields.push({ scope: { scope: 'body' }, id: edit.id })
      touched.add(field.anchor.blockId)
    }
  }

  const storyResults: Array<{ name: string; data: Buffer }> = []
  for (const story of input.storyFields ?? []) {
    if (!isWordFieldScope(story.scope) || story.scope.scope !== 'story' ||
        !isWordFields(story.before) || !isWordFields(story.after)) {
      throw new Error('Invalid Word story field catalog')
    }
    if (story.scope.partName === 'word/document.xml') throw new Error('Story scope cannot target the main body part')
    const storyXml = partBytes(parts, story.scope.partName).toString('utf8')
    assertFieldsCurrent(story.before, importWordStoryFields(storyXml, story.blockIds))
    let nextStory = storyXml
    for (const edit of planFieldEdits(story.before, story.after)) {
      nextStory = updateFieldCache(nextStory, edit.id, edit.cached)
      const field = story.before.fields.find(entry => entry.id === edit.id)!
      receipt.refreshedFields.push({ scope: story.scope, id: edit.id })
      touched.add(field.anchor.blockId)
    }
    if (nextStory !== storyXml) storyResults.push({ name: story.scope.partName, data: Buffer.from(nextStory) })
  }

  // Assemble changed parts; unchanged parts keep their original buffers.
  let nextParts: OoxmlZipPart[] = parts.map(part => ({ name: part.name, data: part.data }))
  if (nextDocument !== documentXml) {
    nextParts = replacePart(nextParts, 'word/document.xml', Buffer.from(nextDocument))
    receipt.changedParts.push('word/document.xml')
    receipt.bodyChanged = true
  }
  if (nextComments !== commentsXml && nextComments !== null) {
    if (commentsPartName) {
      nextParts = replacePart(nextParts, commentsPartName, Buffer.from(nextComments))
      receipt.changedParts.push(commentsPartName)
    } else {
      const mutable = nextParts.map(part => ({ name: part.name, data: Buffer.from(part.data) }))
      const created = publishCommentsPart(mutable, nextComments, relationshipNamespace(documentXml))
      nextParts = mutable
      receipt.changedParts.push(created, 'word/_rels/document.xml.rels', '[Content_Types].xml')
    }
  }
  if (nextExtended !== extendedXml && nextExtended !== null && extendedPartName !== null) {
    nextParts = replacePart(nextParts, extendedPartName, Buffer.from(nextExtended))
    receipt.changedParts.push(extendedPartName)
  }
  for (const story of storyResults) {
    nextParts = replacePart(nextParts, story.name, story.data)
    receipt.changedParts.push(story.name)
    receipt.bodyChanged = true
  }

  receipt.bodyModelPreserved = !receipt.bodyChanged
  // Field-cache-only edits change bytes but not modeled semantics: the parent
  // rebinds preserved-block checksums/package hash instead of reprojecting.
  receipt.rebindOnly = receipt.refreshedFields.length > 0 &&
    !receipt.createdComments.length && !receipt.removedComments.length && !receipt.movedComments.length &&
    !receipt.resolvedComments.length && !receipt.createdRevisions.length && !receipt.resolvedRevisions.length
  receipt.requiresModelReprojection = receipt.bodyChanged && !receipt.rebindOnly
  receipt.touchedBlockIds = Array.from(touched)
  return { parts: nextParts, receipt }
}
