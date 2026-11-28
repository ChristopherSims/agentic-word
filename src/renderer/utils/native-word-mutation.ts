/**
 * Scoped renderer helpers for native Word mutation requests.
 *
 * These helpers are pure builders plus one thin submit wrapper. They never
 * touch raw package bytes, hashes, nonces or filesystem paths: they assemble
 * typed, structurally validated domain requests (`isOoxmlMutationDomainRequest`)
 * from conservative form input and hand them to `window.wordapp.ooxmlMutation`.
 * The main process owns preparation, the canonical review queue, staging and
 * publication; the renderer only ever sees the plain-JSON result. Unsupported
 * scopes, unsafe identifiers and invalid values refuse here first, before any
 * IPC call is made.
 */
import {
  isAnnotationBlockId, isWordAnnotationId, isWordCatalogOperation, wordCitationSourceTypes,
  type WordCatalogOperation
} from '../../shared/ooxml-annotations'
import { isOoxmlMutationDomainRequest, type OoxmlMutationDomainRequest, type OoxmlMutationPrepareResult } from '../../shared/ooxml-mutation'
import { isWordStyleEditPlan, type WordStyleEditOp } from '../../shared/ooxml-style-edit'
import { isWordStyleSummary, type WordStyleSummary } from '../../shared/ooxml-style-metadata'

const DUMMY_CHECKSUM = 'sha256:' + '0'.repeat(64)

/** Structural validation of a style ops batch (fail closed, main re-validates authoritatively). */
export function validateStyleOps(ops: WordStyleEditOp[]): WordStyleEditOp[] {
  if (!Array.isArray(ops) || !ops.length || ops.length > 64) throw new Error('Native style edits require 1-64 operations')
  if (!isWordStyleEditPlan({ version: 1, checksum: DUMMY_CHECKSUM, ops })) {
    throw new Error('Native style edit is invalid or unsupported')
  }
  return ops
}

/** Read the checksum-bound captured style catalog summary from a document's attributes. */
export function readWordStyleSummary(attrs: unknown): WordStyleSummary | null {
  const value = attrs && typeof attrs === 'object' ? (attrs as Record<string, unknown>).wordStyles : null
  return isWordStyleSummary(value) ? value : null
}

// ─── Style edit builders (typed controls only, never raw JSON) ──────────────

const STYLE_ID = /^[A-Za-z0-9_][A-Za-z0-9_ .-]{0,254}$/
const HEX_COLOR = /^#?[0-9a-fA-F]{6}$/

export interface NativeStyleDraft {
  styleId: string
  type: 'paragraph' | 'character' | 'table' | 'numbering'
  name: string
  basedOn?: string
  next?: string
  link?: string
  bold?: boolean
  italic?: boolean
  /** `#RRGGBB` or `RRGGBB`. */
  colorHex?: string
  /** Font size in points (1-1638). */
  fontSizePt?: number
  alignment?: 'left' | 'center' | 'right' | 'justify'
  /** Paragraph spacing in points (0-1584). */
  spacingBeforePt?: number
  spacingAfterPt?: number
}

const normalizeColor = (value: string): string => {
  if (!HEX_COLOR.test(value)) throw new Error('Color must be a 6-digit hex value (e.g. #1F4E79)')
  return value.replace('#', '').toUpperCase()
}

const halfPoints = (pt: number): number => {
  if (!Number.isFinite(pt) || pt < 1 || pt > 1638) throw new Error('Font size must be between 1 and 1638 points')
  return Math.round(pt * 2)
}

const twips = (pt: number): number => {
  if (!Number.isFinite(pt) || pt < 0 || pt > 1584) throw new Error('Spacing must be between 0 and 1584 points')
  return Math.round(pt * 20)
}

/** Build a `defineStyle` op from typed draft fields; invalid values refuse with a readable reason. */
export function buildDefineStyleOp(draft: NativeStyleDraft): WordStyleEditOp {
  if (!STYLE_ID.test(draft.styleId)) throw new Error('Style ID must start with a letter, digit or _ and stay under 255 characters')
  if (!draft.name.trim() || draft.name.length > 255) throw new Error('Style name is required (max 255 characters)')
  for (const ref of [draft.basedOn, draft.next, draft.link]) {
    if (ref !== undefined && !STYLE_ID.test(ref)) throw new Error('Style references must use existing style IDs')
  }
  const runProperties: Record<string, Record<string, string>> = {}
  const paragraphProperties: Record<string, Record<string, string>> = {}
  if (draft.bold) runProperties['w:b'] = {}
  if (draft.italic) runProperties['w:i'] = {}
  if (draft.colorHex !== undefined && draft.colorHex !== '') runProperties['w:color'] = { val: normalizeColor(draft.colorHex) }
  if (draft.fontSizePt !== undefined) runProperties['w:sz'] = { val: String(halfPoints(draft.fontSizePt)) }
  if (draft.alignment) paragraphProperties['w:jc'] = { val: draft.alignment === 'justify' ? 'both' : draft.alignment }
  const spacing: Record<string, string> = {}
  if (draft.spacingBeforePt !== undefined) spacing.before = String(twips(draft.spacingBeforePt))
  if (draft.spacingAfterPt !== undefined) spacing.after = String(twips(draft.spacingAfterPt))
  if (Object.keys(spacing).length) paragraphProperties['w:spacing'] = spacing
  const op: WordStyleEditOp = {
    op: 'defineStyle', styleId: draft.styleId, type: draft.type, name: draft.name.trim(),
    ...(draft.basedOn ? { basedOn: draft.basedOn } : {}),
    ...(draft.next ? { next: draft.next } : {}),
    ...(draft.link ? { link: draft.link } : {}),
    ...(Object.keys(runProperties).length ? { runProperties } : {}),
    ...(Object.keys(paragraphProperties).length ? { paragraphProperties } : {})
  }
  validateStyleOps([op])
  return op
}

/** Build a `setStyleMetadata` op (rename/re-parent/next/link; null removes a reference). */
export function buildStyleMetadataOp(styleId: string, metadata: {
  name?: string | null; basedOn?: string | null; next?: string | null; link?: string | null
}): WordStyleEditOp {
  if (!STYLE_ID.test(styleId)) throw new Error('Unknown style ID')
  if (metadata.name !== undefined && metadata.name !== null && (!metadata.name.trim() || metadata.name.length > 255)) {
    throw new Error('Style name is required (max 255 characters)')
  }
  for (const key of ['basedOn', 'next', 'link'] as const) {
    const value = metadata[key]
    if (value !== undefined && value !== null && !STYLE_ID.test(value)) throw new Error('Style references must use existing style IDs')
  }
  const op: WordStyleEditOp = { op: 'setStyleMetadata', styleId, ...metadata }
  validateStyleOps([op])
  return op
}

/** Build a default-flag toggle; the main adapter enforces per-type uniqueness. */
export function buildSetDefaultOp(styleId: string, isDefault: boolean): WordStyleEditOp {
  if (!STYLE_ID.test(styleId)) throw new Error('Unknown style ID')
  return { op: 'setStyleDefault', styleId, isDefault }
}

/** Build a document-default font size (points) edit. */
export function buildDocDefaultSizeOp(fontSizePt: number): WordStyleEditOp {
  const op: WordStyleEditOp = { op: 'setDocDefaultProperty', section: 'rPr', tag: 'w:sz', attributes: { val: String(halfPoints(fontSizePt)) } }
  validateStyleOps([op])
  return op
}

/** Build a document-default color edit. */
export function buildDocDefaultColorOp(colorHex: string): WordStyleEditOp {
  const op: WordStyleEditOp = { op: 'setDocDefaultProperty', section: 'rPr', tag: 'w:color', attributes: { val: normalizeColor(colorHex) } }
  validateStyleOps([op])
  return op
}

// ─── Annotation/field catalog operation builders ─────────────────────────────

const anchorFrom = (blockId: string, start: number, end: number) => {
  if (!isAnnotationBlockId(blockId)) throw new Error('A stable paragraph block ID is required')
  if (!Number.isInteger(start) || !Number.isInteger(end) || start < 0 || end < start || end > 10_000_000) {
    throw new Error('Anchor offsets must be integers with 0 ≤ start ≤ end')
  }
  return { blockId, start, end }
}

export function buildCommentCreateOp(input: { id: string; blockId: string; start: number; end: number; author: string; text: string }): WordCatalogOperation {
  if (!isWordAnnotationId(input.id)) throw new Error('Comment ID must be 1-64 letters, digits, _ or -')
  if (!input.text.trim()) throw new Error('Comment text is required')
  const op: WordCatalogOperation = {
    op: 'comment-create', id: input.id, anchor: anchorFrom(input.blockId, input.start, input.end),
    author: input.author.trim() || null, initials: null, date: null, text: input.text
  }
  if (!isWordCatalogOperation(op)) throw new Error('Invalid native comment')
  return op
}

export function buildCommentDeleteOp(id: string): WordCatalogOperation {
  if (!isWordAnnotationId(id)) throw new Error('Unknown comment ID')
  return { op: 'comment-delete', id }
}

/**
 * Reply authoring for any captured comment. A modern parent already carries
 * its exact paragraph identity in the model; a classic parent (no captured
 * thread) gains one through the deterministic `w14:paraId`/`commentsExtended`
 * bootstrap in the main process (a single-paragraph classic comment is
 * provable; anything richer refuses there). The reply carries no body
 * anchors: its identity is the allocated paragraph identity linked to the
 * parent thread entry.
 */
export function buildCommentReplyOp(input: {
  id: string; parentId: string; author: string; initials?: string | null; date?: string | null; text: string
}): WordCatalogOperation {
  if (!isWordAnnotationId(input.id)) throw new Error('Comment ID must be 1-64 letters, digits, _ or -')
  if (!isWordAnnotationId(input.parentId)) throw new Error('Unknown parent comment ID')
  if (input.id === input.parentId) throw new Error('A reply cannot be its own parent')
  if (!input.text.trim()) throw new Error('Reply text is required')
  const op: WordCatalogOperation = {
    op: 'comment-reply', id: input.id, parentId: input.parentId,
    author: input.author.trim() || null, initials: input.initials?.trim() || null,
    date: input.date || null, text: input.text
  }
  if (!isWordCatalogOperation(op)) throw new Error('Invalid native comment reply')
  return op
}

export function buildCommentMoveOp(id: string, blockId: string, start: number, end: number): WordCatalogOperation {
  if (!isWordAnnotationId(id)) throw new Error('Unknown comment ID')
  return { op: 'comment-move', id, anchor: anchorFrom(blockId, start, end) }
}

/**
 * Reply reanchoring for a comment whose captured modern-comment thread proves
 * it is a reply. Only the moved reply's captured `w15:paraIdParent` linkage
 * changes; a non-leaf reply carries its entire captured subtree along (its
 * replies keep pointing at it), so the new parent must not hang inside the
 * moved subtree, and uncaptured chains or cycles refuse in the main process.
 */
export function buildCommentReanchorOp(id: string, parentId: string): WordCatalogOperation {
  if (!isWordAnnotationId(id)) throw new Error('Unknown reply comment ID')
  if (!isWordAnnotationId(parentId)) throw new Error('Unknown parent comment ID')
  if (id === parentId) throw new Error('A reply cannot be its own parent')
  const op: WordCatalogOperation = { op: 'comment-reanchor', id, parentId }
  if (!isWordCatalogOperation(op)) throw new Error('Invalid native comment reanchor')
  return op
}

export function buildRevisionResolveOp(id: string, action: 'accept' | 'reject'): WordCatalogOperation {
  if (!isWordAnnotationId(id)) throw new Error('Unknown revision ID')
  return { op: 'revision-resolve', id, action }
}

/**
 * Field cache authoring for PAGE / NUMPAGES in the body scope only. Field
 * instructions are never executed; the cached value is display text. Story
 * scopes and other field kinds refuse clearly.
 */
export function buildFieldCacheOp(field: { id: string; kind: string }, cached: string): WordCatalogOperation {
  if (!['page', 'numPages'].includes(field.kind)) {
    throw new Error('Only PAGE and NUMPAGES field caches can be authored here; other fields stay read-only')
  }
  if (!cached.trim() || cached.length > 256) throw new Error('Cached field text is required (max 256 characters)')
  const op: WordCatalogOperation = { op: 'field-cache', scope: { scope: 'body' }, id: field.id, cached }
  if (!isWordCatalogOperation(op)) throw new Error('Invalid field cache value')
  return op
}

/** Citation source authoring (source list + CITATION field cache only; nothing is fetched or verified). */
export function buildCitationAuthorOp(input: {
  blockId: string; tag: string; sourceType: string; title: string; author: string; year: string; displayText: string
}): WordCatalogOperation {
  if (!isAnnotationBlockId(input.blockId)) throw new Error('A stable paragraph block ID is required')
  if (!input.tag.trim()) throw new Error('A citation tag (source key) is required')
  if (!wordCitationSourceTypes.includes(input.sourceType as never)) throw new Error('Unsupported citation source type')
  if (!input.title.trim()) throw new Error('A source title is required')
  if (input.year && !/^\d{4}$/.test(input.year)) throw new Error('Year must be four digits')
  if (!input.displayText.trim()) throw new Error('Cached display text is required (never treated as verified evidence)')
  const op: WordCatalogOperation = {
    op: 'citation-author', blockId: input.blockId,
    source: {
      tag: input.tag.trim(), sourceType: input.sourceType as never, title: input.title.trim(),
      author: input.author.trim() || null, year: input.year || null
    },
    displayText: input.displayText
  }
  if (!isWordCatalogOperation(op)) throw new Error('Invalid citation source')
  return op
}

// ─── Submit wrapper (typed request, document guard, truthful result) ─────────

export interface NativeMutationGuard { documentId: string }

export type NativeMutationOutcome =
  | { status: 'discarded' }
  | { status: 'unavailable' }
  | { status: OoxmlMutationPrepareResult['status']; result: OoxmlMutationPrepareResult }

/**
 * Submit a typed domain request. The caller MUST have closed this dialog and
 * the print preview BEFORE calling, so the native review UI stays reachable.
 * The document is re-checked after the async call: a stale result for a
 * switched-away document is discarded, never applied or reported as success.
 */
export async function submitNativeMutation(request: OoxmlMutationDomainRequest, guard: NativeMutationGuard, deps: {
  activeDocumentId: () => string
  prepare?: (request: OoxmlMutationDomainRequest) => Promise<OoxmlMutationPrepareResult>
}): Promise<NativeMutationOutcome> {
  if (!isOoxmlMutationDomainRequest(request)) throw new Error('Invalid native Word operation request')
  if (deps.activeDocumentId() !== guard.documentId) return { status: 'discarded' }
  const prepare = deps.prepare ?? window.wordapp?.ooxmlMutation?.prepare?.bind(window.wordapp.ooxmlMutation)
  if (!prepare) return { status: 'unavailable' }
  const result = await prepare(request)
  if (deps.activeDocumentId() !== guard.documentId) return { status: 'discarded' }
  if (!result || !['prepared', 'rejected', 'stale', 'cancelled', 'failed'].includes(result.status)) {
    // IPC exceptions use the shared { success: false, error } envelope, not
    // the domain result shape. Do not silently lose the main-side refusal.
    throw new Error(typeof result?.error === 'string' ? result.error : 'Invalid native Word preparation response')
  }
  return { status: result.status, result }
}

/** Toast text for a prepare outcome; publication is always a later Save As. */
export function nativeMutationToast(outcome: NativeMutationOutcome): { type: 'success' | 'error' | 'warning' | 'info'; message: string } | null {
  switch (outcome.status) {
    case 'prepared':
      return { type: 'success', message: 'Native Word change prepared and queued for review. Nothing is written to disk yet — publish with Save As after accepting the review.' }
    case 'rejected':
      return { type: 'error', message: `Native Word change rejected: ${outcome.result.error || 'unsupported or unsafe operation'}` }
    case 'stale':
      return { type: 'warning', message: 'The document changed since this dialog captured it. Reopen and try again.' }
    case 'cancelled':
      return { type: 'info', message: 'Native Word change was cancelled.' }
    case 'failed':
      return { type: 'error', message: `Native Word change failed: ${outcome.result.error || 'unknown error'}` }
    case 'unavailable':
      return { type: 'error', message: 'Native Word review is not available in this build.' }
    case 'discarded':
      return null
  }
}
