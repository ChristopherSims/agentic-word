/**
 * Document-owned Word annotation and field models: native comments, insert/delete
 * revisions and field instruction/cache records with stable identities.
 *
 * These records are plain data with fail-closed validators (like word-stories.ts).
 * They intentionally live outside the ProseMirror node tree until the integrator
 * registers dedicated document attributes; nothing here grants file access,
 * executes field instructions or fetches external resources.
 *
 * Boundaries:
 * - Only run-level `w:ins`/`w:del` revisions are modeled. Move ranges, property
 *   change records and other revision constructs stay preserved/read-only.
 * - Only PAGE/NUMPAGES fields are authorable. REF/TOC/citation fields are
 *   imported with their verbatim instruction and cached display text; unknown
 *   fields are preserved read-only and their instructions are never interpreted.
 * - Citation field display text is a cached render hint, never verification
 *   evidence. Evidence comes only from citation-verification.
 */

// ─── Shared primitives ───

export const WORD_ANNOTATIONS_VERSION = 1
export const WORD_FIELDS_VERSION = 1

/** Stable identities for annotations and fields (document-scoped). */
export const isWordAnnotationId = (value: unknown): value is string =>
  typeof value === 'string' && /^[a-zA-Z0-9_-]{1,64}$/.test(value)

/** Canonical block identity shape, duplicated to keep this module dependency-free. */
export const isAnnotationBlockId = (value: unknown): value is string =>
  typeof value === 'string' && /^[a-zA-Z0-9_-]{1,128}$/.test(value)


/** Lone surrogates can never be serialized to well-formed XML. */
export const hasUnpairedSurrogates = (value: string): boolean => {
  for (let index = 0; index < value.length; index++) {
    const code = value.charCodeAt(index)
    if (code >= 0xd800 && code <= 0xdbff) {
      const next = value.charCodeAt(index + 1)
      if (!(next >= 0xdc00 && next <= 0xdfff)) return true
      index++
    } else if (code >= 0xdc00 && code <= 0xdfff) return true
  }
  return false
}

export const hasNoControls = (value: string): boolean => {
  if (hasUnpairedSurrogates(value)) return false
  for (const ch of value) { const code = ch.charCodeAt(0); if (code < 32 || code === 127) return false }
  return true
}
/** Tab and newline are allowed; other C0 controls, DEL and lone surrogates are not. */
const hasForbiddenTextChars = (value: string): boolean => {
  if (hasUnpairedSurrogates(value)) return true
  for (const ch of value) { const code = ch.charCodeAt(0); if ((code < 32 && code !== 9 && code !== 10) || code === 127) return true }
  return false
}
export const ANNOTATION_AUTHOR_LIMIT = 256
export const isWordAnnotationAuthor = (value: unknown): value is string =>
  typeof value === 'string' && value.length >= 1 && value.length <= ANNOTATION_AUTHOR_LIMIT && hasNoControls(value)

/** ISO-8601 calendar date or timestamp, shape-checked but not timezone-interpreted. */
export const isWordAnnotationDate = (value: unknown): value is string =>
  typeof value === 'string' && value.length <= 64 &&
  /^\d{4}-\d{2}-\d{2}(?:T\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?(?:Z|[+-]\d{2}:?\d{2})?)?$/.test(value)

export const COMMENT_TEXT_LIMIT = 20000
export const isWordCommentText = (value: unknown): value is string =>
  typeof value === 'string' && value.length <= COMMENT_TEXT_LIMIT && !hasForbiddenTextChars(value)

/** Captured package identity (`w:id` decimal attribute), never a model identity. */
export const isWordAnnotationSourceId = (value: unknown): value is string =>
  typeof value === 'string' && /^\d{1,10}$/.test(value)

const isChecksum = (value: unknown): value is string =>
  typeof value === 'string' && /^sha256:[a-f0-9]{64}$/.test(value)

/**
 * Character range within a canonical block's concatenated plain text
 * (`w:t` descendants in document order). Ranges of distinct annotations may
 * overlap freely; start === end marks a zero-length insertion point.
 */
export interface WordAnnotationAnchor {
  blockId: string
  start: number
  end: number
}

export const ANNOTATION_OFFSET_LIMIT = 10_000_000
export const isWordAnnotationAnchor = (value: unknown): value is WordAnnotationAnchor => {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false
  const anchor = value as Record<string, unknown>
  if (Object.keys(anchor).some(key => !['blockId', 'start', 'end'].includes(key))) return false
  return isAnnotationBlockId(anchor.blockId) &&
    Number.isInteger(anchor.start) && Number.isInteger(anchor.end) &&
    (anchor.start as number) >= 0 && (anchor.end as number) >= (anchor.start as number) &&
    (anchor.end as number) <= ANNOTATION_OFFSET_LIMIT
}

const isAnchorList = (value: unknown, limit: number): value is WordAnnotationAnchor[] =>
  Array.isArray(value) && value.length <= limit && value.every(isWordAnnotationAnchor)

// ─── Comments ───

export const wordCommentStatuses = ['open', 'resolved'] as const
export type WordCommentStatus = typeof wordCommentStatuses[number]
export const isWordCommentStatus = (value: unknown): value is WordCommentStatus =>
  typeof value === 'string' && (wordCommentStatuses as readonly string[]).includes(value)

/**
 * Hex paragraph identity used by modern Word comment threading
 * (`w14:paraId` on the comment's first body paragraph, mirrored by
 * `w15:commentEx` in `commentsExtended.xml`).
 */
export const isWordCommentParaId = (value: unknown): value is string =>
  typeof value === 'string' && /^[0-9A-Fa-f]{8}$/.test(value)

/**
 * Captured modern-comments thread metadata for one comment. Captured only
 * when the comments-part ↔ commentsExtended linkage is unambiguous on both
 * sides; otherwise the part stays preserved verbatim and `thread` is absent.
 * `done` mirrors the native resolved flag (`w15:done`); `paraIdParent` marks
 * a reply in a captured thread (replies are never status-edited).
 */
export interface WordCommentThread {
  paraId: string
  paraIdParent: string | null
  done: boolean
}

export const isWordCommentThread = (value: unknown): value is WordCommentThread => {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false
  const thread = value as Record<string, unknown>
  if (Object.keys(thread).some(key => !['paraId', 'paraIdParent', 'done'].includes(key))) return false
  return isWordCommentParaId(thread.paraId) &&
    (thread.paraIdParent === null || isWordCommentParaId(thread.paraIdParent)) &&
    typeof thread.done === 'boolean'
}

export interface WordComment {
  /** Stable document-owned identity (e.g. `comment-<n>`), unique in the catalog. */
  id: string
  /** Captured `w:id` attribute for source-bound comments; null for unbound drafts. */
  sourceId: string | null
  author: string | null
  initials: string | null
  date: string | null
  status: WordCommentStatus
  /** Plain-text body. Bounded; multi-paragraph bodies use `\n` separators. */
  text: string
  /** False when the captured body XML is preserved-only (edit refuses, never flattens). */
  editableBody: boolean
  /** Fingerprint of the captured body XML when `editableBody` is false. */
  bodyChecksum: string | null
  /** Anchored text ranges; may be empty for orphan comment definitions. */
  anchors: WordAnnotationAnchor[]
  /**
   * Captured modern-comment thread metadata (commentsExtended linkage).
   * Absent or null when the document has no trustworthy thread capture
   * (classic comments, ambiguous linkage, or a load path without the
   * commentsExtended part); the source part is preserved verbatim either way.
   */
  thread?: WordCommentThread | null
}

export const MAX_WORD_COMMENTS = 1000
const commentKeys = ['id', 'sourceId', 'author', 'initials', 'date', 'status', 'text', 'editableBody', 'bodyChecksum', 'anchors', 'thread']
export const isWordComment = (value: unknown): value is WordComment => {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false
  const comment = value as Record<string, unknown>
  if (Object.keys(comment).some(key => !commentKeys.includes(key))) return false
  if (!isWordAnnotationId(comment.id)) return false
  if (comment.sourceId !== null && !isWordAnnotationSourceId(comment.sourceId)) return false
  if (comment.author !== null && !isWordAnnotationAuthor(comment.author)) return false
  if (comment.initials !== null &&
      !(typeof comment.initials === 'string' && comment.initials.length <= 16 && hasNoControls(comment.initials))) return false
  if (comment.date !== null && !isWordAnnotationDate(comment.date)) return false
  if (!isWordCommentStatus(comment.status) || !isWordCommentText(comment.text)) return false
  if (typeof comment.editableBody !== 'boolean') return false
  if (comment.bodyChecksum !== null && !isChecksum(comment.bodyChecksum)) return false
  if (comment.editableBody && comment.bodyChecksum !== null) return false
  if (comment.thread !== undefined && comment.thread !== null && !isWordCommentThread(comment.thread)) return false
  return isAnchorList(comment.anchors, 200)
}

// ─── Revisions ───

export const wordRevisionKinds = ['insert', 'delete'] as const
export type WordRevisionKind = typeof wordRevisionKinds[number]
export const isWordRevisionKind = (value: unknown): value is WordRevisionKind =>
  typeof value === 'string' && (wordRevisionKinds as readonly string[]).includes(value)

export const wordRevisionStates = ['pending', 'accepted', 'rejected'] as const
export type WordRevisionState = typeof wordRevisionStates[number]
export const isWordRevisionState = (value: unknown): value is WordRevisionState =>
  typeof value === 'string' && (wordRevisionStates as readonly string[]).includes(value)

/** A run-level tracked change. Elements sharing a captured `w:id` merge into one record. */
export interface WordRevision {
  id: string
  sourceId: string | null
  kind: WordRevisionKind
  author: string | null
  date: string | null
  state: WordRevisionState
  anchors: WordAnnotationAnchor[]
}

export const MAX_WORD_REVISIONS = 5000
const revisionKeys = ['id', 'sourceId', 'kind', 'author', 'date', 'state', 'anchors']
export const isWordRevision = (value: unknown): value is WordRevision => {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false
  const revision = value as Record<string, unknown>
  if (Object.keys(revision).some(key => !revisionKeys.includes(key))) return false
  if (!isWordAnnotationId(revision.id)) return false
  if (revision.sourceId !== null && !isWordAnnotationSourceId(revision.sourceId)) return false
  if (revision.author !== null && !isWordAnnotationAuthor(revision.author)) return false
  if (revision.date !== null && !isWordAnnotationDate(revision.date)) return false
  if (!isWordRevisionKind(revision.kind) || !isWordRevisionState(revision.state)) return false
  return isAnchorList(revision.anchors, 200)
}

// ─── Annotation catalog ───

export interface WordAnnotations {
  version: typeof WORD_ANNOTATIONS_VERSION
  comments: WordComment[]
  revisions: WordRevision[]
}

export const emptyWordAnnotations = (): WordAnnotations => ({
  version: WORD_ANNOTATIONS_VERSION, comments: [], revisions: []
})

export const isWordAnnotations = (value: unknown): value is WordAnnotations => {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false
  const root = value as Record<string, unknown>
  if (root.version !== WORD_ANNOTATIONS_VERSION ||
      Object.keys(root).some(key => !['version', 'comments', 'revisions'].includes(key))) return false
  if (!Array.isArray(root.comments) || root.comments.length > MAX_WORD_COMMENTS ||
      !Array.isArray(root.revisions) || root.revisions.length > MAX_WORD_REVISIONS) return false
  if (JSON.stringify(root).length > 4 * 1024 * 1024) return false
  const ids = new Set<string>()
  const commentSourceIds = new Set<string>()
  for (const comment of root.comments) {
    if (!isWordComment(comment)) return false
    if (ids.has(comment.id)) return false
    ids.add(comment.id)
    if (comment.sourceId !== null) {
      if (commentSourceIds.has(comment.sourceId)) return false
      commentSourceIds.add(comment.sourceId)
    }
  }
  const revisionSourceIds = new Set<string>()
  for (const revision of root.revisions) {
    if (!isWordRevision(revision)) return false
    if (ids.has(revision.id)) return false
    ids.add(revision.id)
    if (revision.sourceId !== null) {
      if (revisionSourceIds.has(revision.sourceId)) return false
      revisionSourceIds.add(revision.sourceId)
    }
  }
  return true
}

// ─── Fields ───

export const wordFieldKinds = ['page', 'numPages', 'ref', 'toc', 'citation', 'unknown'] as const
export type WordFieldKind = typeof wordFieldKinds[number]
export const isWordFieldKind = (value: unknown): value is WordFieldKind =>
  typeof value === 'string' && (wordFieldKinds as readonly string[]).includes(value)

export const wordFieldForms = ['simple', 'complex'] as const
export type WordFieldForm = typeof wordFieldForms[number]
export const isWordFieldForm = (value: unknown): value is WordFieldForm =>
  typeof value === 'string' && (wordFieldForms as readonly string[]).includes(value)

export const FIELD_INSTRUCTION_LIMIT = 2000
export const FIELD_CACHE_LIMIT = 20000
export const isWordFieldInstruction = (value: unknown): value is string => {
  if (typeof value !== 'string' || value.length < 1 || value.length > FIELD_INSTRUCTION_LIMIT) return false
  if (hasUnpairedSurrogates(value)) return false
  // Verbatim instructions may carry tab/LF/CR from `w:instrText`; other controls refuse.
  for (const ch of value) {
    const code = ch.charCodeAt(0)
    if ((code < 32 && code !== 9 && code !== 10 && code !== 13) || code === 127) return false
  }
  return true
}
export const isWordFieldCache = (value: unknown): value is string =>
  typeof value === 'string' && value.length <= FIELD_CACHE_LIMIT && !hasForbiddenTextChars(value)

/**
 * A field's verbatim instruction plus its last cached display result. The
 * instruction is data, never executable code: DDE, macro and unknown
 * instructions stay read-only and are never evaluated or fetched.
 */
export interface WordField {
  /** Deterministic document-owned identity (`field-<n>` in document order). */
  id: string
  kind: WordFieldKind
  form: WordFieldForm
  instruction: string
  /** Last cached result carried by the package; display only, refreshed explicitly. */
  cached: string | null
  /** Unknown, locked or otherwise unsupported fields are preserved read-only. */
  readOnly: boolean
  /** Zero-length anchor at the field's position in its enclosing top-level block. */
  anchor: WordAnnotationAnchor
}

export const MAX_WORD_FIELDS = 2000
const fieldKeys = ['id', 'kind', 'form', 'instruction', 'cached', 'readOnly', 'anchor']
export const isWordField = (value: unknown): value is WordField => {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false
  const field = value as Record<string, unknown>
  if (Object.keys(field).some(key => !fieldKeys.includes(key))) return false
  if (!isWordAnnotationId(field.id) || !isWordFieldKind(field.kind) || !isWordFieldForm(field.form)) return false
  if (!isWordFieldInstruction(field.instruction)) return false
  if (field.cached !== null && !isWordFieldCache(field.cached)) return false
  if (typeof field.readOnly !== 'boolean') return false
  return isWordAnnotationAnchor(field.anchor)
}

export interface WordFields {
  version: typeof WORD_FIELDS_VERSION
  fields: WordField[]
}

export const emptyWordFields = (): WordFields => ({ version: WORD_FIELDS_VERSION, fields: [] })

export const isWordFields = (value: unknown): value is WordFields => {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false
  const root = value as Record<string, unknown>
  if (root.version !== WORD_FIELDS_VERSION || Object.keys(root).some(key => !['version', 'fields'].includes(key))) return false
  if (!Array.isArray(root.fields) || root.fields.length > MAX_WORD_FIELDS) return false
  if (JSON.stringify(root).length > 4 * 1024 * 1024) return false
  const ids = new Set<string>()
  return root.fields.every(field => {
    if (!isWordField(field) || ids.has(field.id)) return false
    ids.add(field.id)
    return true
  })
}

// ─── Field catalog scopes (typed story identity) ───

/**
 * Typed scope of a field catalog: the main body or one referenced
 * header/footer story part. The discriminant keeps body edits from leaking
 * into story parts (and story caches out of body history); `partName` is a
 * verified package part name, never a filesystem path.
 */
export type WordFieldScope =
  | { scope: 'body' }
  | { scope: 'story'; kind: 'header' | 'footer'; variant: 'default' | 'first' | 'even'; partName: string }

export const isWordFieldScope = (value: unknown): value is WordFieldScope => {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false
  const scope = value as Record<string, unknown>
  if (scope.scope === 'body') return Object.keys(scope).every(key => key === 'scope')
  if (scope.scope !== 'story') return false
  if (Object.keys(scope).some(key => !['scope', 'kind', 'variant', 'partName'].includes(key))) return false
  return ['header', 'footer'].includes(scope.kind as string) &&
    ['default', 'first', 'even'].includes(scope.variant as string) &&
    typeof scope.partName === 'string' && /^word\/[a-zA-Z0-9_./-]+\.xml$/.test(scope.partName) &&
    !scope.partName.split('/').some(piece => !piece || piece === '.' || piece === '..')
}

// ─── Citation field references (display only, never evidence) ───

/**
 * A CITATION/BIBLIOGRAPHY field's link to a bibliographic source key. The
 * `displayText` is the field's cached result — it is never verification
 * evidence and must not be merged into citation-verification records.
 */
export interface WordCitationFieldRef {
  fieldId: string
  /** Citation tag from the instruction; '' for BIBLIOGRAPHY fields. */
  sourceKey: string
  bibliography: boolean
  displayText: string | null
}

export const isCitationSourceKey = (value: unknown): value is string =>
  typeof value === 'string' && value.length <= 256 && /^[a-zA-Z0-9_:.-]*$/.test(value)

export const isWordCitationFieldRef = (value: unknown): value is WordCitationFieldRef => {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false
  const ref = value as Record<string, unknown>
  if (Object.keys(ref).some(key => !['fieldId', 'sourceKey', 'bibliography', 'displayText'].includes(key))) return false
  return isWordAnnotationId(ref.fieldId) && isCitationSourceKey(ref.sourceKey) &&
    typeof ref.bibliography === 'boolean' &&
    (ref.displayText === null || isWordFieldCache(ref.displayText))
}

// ─── Bibliographic source authoring (cached display is never evidence) ───

/**
 * A bibliographic source authored into the package's bibliography source-list
 * part. This is document metadata only: authoring a source never fetches,
 * resolves or verifies anything, and a CITATION field's cached display text
 * stays a render hint (never merged into citation-verification evidence).
 */
export const wordCitationSourceTypes = [
  'Book', 'BookSection', 'JournalArticle', 'ArticleInPeriodical', 'ConferenceProceedings',
  'Report', 'WebSite', 'DocumentFromInternetSite', 'Misc'
] as const
export type WordCitationSourceType = typeof wordCitationSourceTypes[number]
export const isWordCitationSourceType = (value: unknown): value is WordCitationSourceType =>
  typeof value === 'string' && (wordCitationSourceTypes as readonly string[]).includes(value)

export interface WordCitationSource {
  /** Citation tag (source key); unique within the package source list. */
  tag: string
  sourceType: WordCitationSourceType
  title: string
  /** Single display author (family name); null when unknown. */
  author: string | null
  /** Four-digit publication year; null when unknown. */
  year: string | null
}

const citationSourceKeys = ['tag', 'sourceType', 'title', 'author', 'year']
export const isWordCitationSource = (value: unknown): value is WordCitationSource => {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false
  const source = value as Record<string, unknown>
  if (Object.keys(source).some(key => !citationSourceKeys.includes(key))) return false
  if (!isCitationSourceKey(source.tag) || !(source.tag as string).length) return false
  if (!isWordCitationSourceType(source.sourceType)) return false
  if (typeof source.title !== 'string' || !source.title.length || source.title.length > 512 ||
      hasForbiddenTextChars(source.title)) return false
  if (source.author !== null &&
      !(typeof source.author === 'string' && source.author.length >= 1 && source.author.length <= 256 &&
        !hasForbiddenTextChars(source.author))) return false
  if (source.year !== null && !(typeof source.year === 'string' && /^\d{4}$/.test(source.year))) return false
  return true
}

// ─── Catalog preparation operations and plans (prepare/ack transaction) ───

const HASH_64 = /^[a-f0-9]{64}$/
const isHash64 = (value: unknown): value is string => typeof value === 'string' && HASH_64.test(value)

/**
 * Typed, self-contained catalog operations accepted by the authoritative
 * preparation API. Every operation names stable canonical identities and
 * carries all content needed to derive both the candidate canonical target
 * snapshot and the source publication plan; nothing implicit is read from
 * anywhere else.
 */
export type WordCatalogOperation =
  | { op: 'comment-create'; id: string; anchor: WordAnnotationAnchor;
      author: string | null; initials: string | null; date: string | null; text: string }
  | { op: 'comment-create-range'; id: string; startBlockId: string; startOffset: number;
      endBlockId: string; endOffset: number;
      author: string | null; initials: string | null; date: string | null; text: string }
  | { op: 'comment-delete'; id: string }
  | { op: 'comment-text'; id: string; text: string }
  | { op: 'comment-move'; id: string; anchor: WordAnnotationAnchor }
  | { op: 'comment-move-range'; id: string; startBlockId: string; startOffset: number;
      endBlockId: string; endOffset: number }
  | { op: 'comment-status'; id: string; status: WordCommentStatus }
  | { op: 'revision-insert'; id: string; blockId: string; offset: number; text: string;
      author: string | null; date: string | null }
  | { op: 'revision-delete-range'; id: string; startBlockId: string; startOffset: number;
      endBlockId: string; endOffset: number; author: string | null; date: string | null }
  | { op: 'revision-resolve'; id: string; action: 'accept' | 'reject' }
  | { op: 'field-cache'; scope: WordFieldScope; id: string; cached: string }
  | { op: 'citation-author'; blockId: string; source: WordCitationSource; displayText: string }

export const wordCatalogOperationKinds = [
  'comment-create', 'comment-create-range', 'comment-delete', 'comment-text',
  'comment-move', 'comment-move-range', 'comment-status',
  'revision-resolve', 'revision-insert', 'revision-delete-range',
  'field-cache', 'citation-author'
] as const

/** Range boundary offsets address UTF-16 code units over a block's `w:t` text. */
const isAnnotationOffset = (value: unknown): value is number =>
  Number.isInteger(value) && (value as number) >= 0 && (value as number) <= ANNOTATION_OFFSET_LIMIT

export const isWordCatalogOperation = (value: unknown): value is WordCatalogOperation => {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false
  const operation = value as Record<string, unknown>
  switch (operation.op) {
    case 'comment-create':
      return Object.keys(operation).every(key => ['op', 'id', 'anchor', 'author', 'initials', 'date', 'text'].includes(key)) &&
        isWordAnnotationId(operation.id) && isWordAnnotationAnchor(operation.anchor) &&
        (operation.author === null || isWordAnnotationAuthor(operation.author)) &&
        (operation.initials === null ||
          (typeof operation.initials === 'string' && operation.initials.length <= 16 && hasNoControls(operation.initials))) &&
        (operation.date === null || isWordAnnotationDate(operation.date)) &&
        isWordCommentText(operation.text)
    case 'comment-create-range':
      return Object.keys(operation).every(key =>
        ['op', 'id', 'startBlockId', 'startOffset', 'endBlockId', 'endOffset', 'author', 'initials', 'date', 'text'].includes(key)) &&
        isWordAnnotationId(operation.id) &&
        isAnnotationBlockId(operation.startBlockId) && isAnnotationBlockId(operation.endBlockId) &&
        isAnnotationOffset(operation.startOffset) && isAnnotationOffset(operation.endOffset) &&
        (operation.author === null || isWordAnnotationAuthor(operation.author)) &&
        (operation.initials === null ||
          (typeof operation.initials === 'string' && operation.initials.length <= 16 && hasNoControls(operation.initials))) &&
        (operation.date === null || isWordAnnotationDate(operation.date)) &&
        isWordCommentText(operation.text)
    case 'comment-delete':
      return Object.keys(operation).every(key => ['op', 'id'].includes(key)) && isWordAnnotationId(operation.id)
    case 'comment-text':
      return Object.keys(operation).every(key => ['op', 'id', 'text'].includes(key)) &&
        isWordAnnotationId(operation.id) && isWordCommentText(operation.text)
    case 'comment-move':
      return Object.keys(operation).every(key => ['op', 'id', 'anchor'].includes(key)) &&
        isWordAnnotationId(operation.id) && isWordAnnotationAnchor(operation.anchor)
    case 'comment-move-range':
      return Object.keys(operation).every(key =>
        ['op', 'id', 'startBlockId', 'startOffset', 'endBlockId', 'endOffset'].includes(key)) &&
        isWordAnnotationId(operation.id) &&
        isAnnotationBlockId(operation.startBlockId) && isAnnotationBlockId(operation.endBlockId) &&
        isAnnotationOffset(operation.startOffset) && isAnnotationOffset(operation.endOffset)
    case 'comment-status':
      return Object.keys(operation).every(key => ['op', 'id', 'status'].includes(key)) &&
        isWordAnnotationId(operation.id) && isWordCommentStatus(operation.status)
    case 'revision-resolve':
      return Object.keys(operation).every(key => ['op', 'id', 'action'].includes(key)) &&
        isWordAnnotationId(operation.id) && (operation.action === 'accept' || operation.action === 'reject')
    case 'revision-insert':
      return Object.keys(operation).every(key =>
        ['op', 'id', 'blockId', 'offset', 'text', 'author', 'date'].includes(key)) &&
        isWordAnnotationId(operation.id) && isAnnotationBlockId(operation.blockId) &&
        isAnnotationOffset(operation.offset) &&
        isWordCommentText(operation.text) && (operation.text as string).length >= 1 &&
        (operation.author === null || isWordAnnotationAuthor(operation.author)) &&
        (operation.date === null || isWordAnnotationDate(operation.date))
    case 'revision-delete-range':
      return Object.keys(operation).every(key =>
        ['op', 'id', 'startBlockId', 'startOffset', 'endBlockId', 'endOffset', 'author', 'date'].includes(key)) &&
        isWordAnnotationId(operation.id) &&
        isAnnotationBlockId(operation.startBlockId) && isAnnotationBlockId(operation.endBlockId) &&
        isAnnotationOffset(operation.startOffset) && isAnnotationOffset(operation.endOffset) &&
        (operation.author === null || isWordAnnotationAuthor(operation.author)) &&
        (operation.date === null || isWordAnnotationDate(operation.date))
    case 'field-cache':
      return Object.keys(operation).every(key => ['op', 'scope', 'id', 'cached'].includes(key)) &&
        isWordFieldScope(operation.scope) && isWordAnnotationId(operation.id) && isWordFieldCache(operation.cached)
    case 'citation-author':
      return Object.keys(operation).every(key => ['op', 'blockId', 'source', 'displayText'].includes(key)) &&
        isAnnotationBlockId(operation.blockId) && isWordCitationSource(operation.source) &&
        isWordFieldCache(operation.displayText) && (operation.displayText as string).length >= 1
    default:
      return false
  }
}

export const WORD_CATALOG_PREPARATION_FORMAT = 'word-catalog-preparation'
export const WORD_CATALOG_PREPARATION_VERSION = 1

/** Per-part checksum rebinding: before/after digests over verified bytes. */
export interface WordCatalogPartRebinding {
  name: string
  change: 'unchanged' | 'changed' | 'added'
  beforeHash: string | null
  afterHash: string | null
}

const isWordCatalogPartRebinding = (value: unknown): value is WordCatalogPartRebinding => {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false
  const entry = value as Record<string, unknown>
  if (Object.keys(entry).some(key => !['name', 'change', 'beforeHash', 'afterHash'].includes(key))) return false
  if (typeof entry.name !== 'string' || !entry.name.length || entry.name.length > 512 ||
      entry.name.includes('\\') || entry.name.split('/').some(piece => !piece || piece === '.' || piece === '..')) return false
  if (!['unchanged', 'changed', 'added'].includes(entry.change as string)) return false
  if (entry.beforeHash !== null && !isHash64(entry.beforeHash)) return false
  if (entry.afterHash !== null && !isHash64(entry.afterHash)) return false
  if (entry.change === 'added') return entry.beforeHash === null && entry.afterHash !== null
  if (entry.change === 'changed') return entry.beforeHash !== null && entry.afterHash !== null
  return entry.beforeHash !== null && entry.beforeHash === entry.afterHash
}

/**
 * Sealed preparation plan: the only artifact the editor may acknowledge
 * before package publication. The `digest` binds every field except `target`
 * (the candidate canonical snapshot, itself bound by `targetModelHash`), so a
 * torn, replayed or re-scoped plan fails verification. Shape-validated here;
 * digest/staleness/replay checks run in the main-process preparation module.
 */
export interface WordCatalogPreparationPlan {
  format: typeof WORD_CATALOG_PREPARATION_FORMAT
  version: typeof WORD_CATALOG_PREPARATION_VERSION
  documentId: string
  /** Monotonic journal sequence; must exceed the last accepted sequence. */
  sequence: number
  /** Caller nonce making same-input preparations distinct; replay-checked. */
  nonce: string
  sourcePackageHash: string
  modelHash: string
  targetPackageHash: string
  targetModelHash: string
  operation: WordCatalogOperation
  /** Stable identities allocated/touched by the operation. */
  createdComments: Array<{ id: string; sourceId: string }>
  removedComments: Array<{ id: string; sourceId: string }>
  movedComments: Array<{ id: string; sourceId: string }>
  /** Modern-comment resolve/reopen transitions applied via commentsExtended. */
  resolvedComments: Array<{ id: string; sourceId: string; status: WordCommentStatus }>
  /** Authored tracked changes with their allocated source identities. */
  createdRevisions: Array<{ id: string; sourceId: string }>
  resolvedRevisions: Array<{ id: string; sourceId: string; action: 'accept' | 'reject' }>
  refreshedFields: Array<{ scope: WordFieldScope; id: string }>
  authoredCitation: { sourceKey: string; sourcesPart: string; createdPart: boolean } | null
  touchedBlockIds: string[]
  changedParts: string[]
  rebindings: WordCatalogPartRebinding[]
  bodyChanged: boolean
  bodyModelPreserved: boolean
  requiresModelReprojection: boolean
  rebindOnly: boolean
  /** sha256 over the stable serialization of the plan without this field. */
  digest: string
}

const isIdSourcePair = (value: unknown): boolean =>
  !!value && typeof value === 'object' && !Array.isArray(value) &&
  isWordAnnotationId((value as Record<string, unknown>).id) &&
  isWordAnnotationSourceId((value as Record<string, unknown>).sourceId)

export const isWordCatalogPreparationPlan = (value: unknown): value is WordCatalogPreparationPlan => {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false
  const plan = value as Record<string, unknown>
  const keys = ['format', 'version', 'documentId', 'sequence', 'nonce', 'sourcePackageHash', 'modelHash',
    'targetPackageHash', 'targetModelHash', 'operation', 'createdComments', 'removedComments', 'movedComments',
    'resolvedComments', 'createdRevisions', 'resolvedRevisions', 'refreshedFields', 'authoredCitation',
    'touchedBlockIds', 'changedParts',
    'rebindings', 'bodyChanged', 'bodyModelPreserved', 'requiresModelReprojection', 'rebindOnly', 'digest']
  if (Object.keys(plan).some(key => !keys.includes(key))) return false
  if (plan.format !== WORD_CATALOG_PREPARATION_FORMAT || plan.version !== WORD_CATALOG_PREPARATION_VERSION) return false
  for (const field of ['sourcePackageHash', 'modelHash', 'targetPackageHash', 'targetModelHash', 'digest'] as const) {
    if (!isHash64(plan[field])) return false
  }
  return isWordCatalogPlanTail(plan)
}

/** Shared tail validation for catalog preparation plans (shape only). */
const isWordCatalogPlanTail = (plan: Record<string, unknown>): boolean => {
  if (typeof plan.documentId !== 'string' || !/^[a-zA-Z0-9_-]{1,128}$/.test(plan.documentId)) return false
  if (!Number.isSafeInteger(plan.sequence) || (plan.sequence as number) < 1) return false
  if (typeof plan.nonce !== 'string' || !/^[a-zA-Z0-9_-]{8,64}$/.test(plan.nonce)) return false
  if (!isWordCatalogOperation(plan.operation)) return false
  const pairs = (list: unknown, limit: number): boolean =>
    Array.isArray(list) && list.length <= limit && list.every(isIdSourcePair)
  if (!pairs(plan.createdComments, MAX_WORD_COMMENTS) || !pairs(plan.removedComments, MAX_WORD_COMMENTS) ||
      !pairs(plan.movedComments, MAX_WORD_COMMENTS)) return false
  if (!Array.isArray(plan.resolvedComments) || plan.resolvedComments.length > MAX_WORD_COMMENTS ||
      !(plan.resolvedComments as unknown[]).every(entry =>
        isIdSourcePair(entry) && isWordCommentStatus((entry as Record<string, unknown>).status))) return false
  if (!pairs(plan.createdRevisions, MAX_WORD_REVISIONS)) return false
  if (!Array.isArray(plan.resolvedRevisions) || plan.resolvedRevisions.length > MAX_WORD_REVISIONS ||
      !(plan.resolvedRevisions as unknown[]).every(entry =>
        isIdSourcePair(entry) &&
        ['accept', 'reject'].includes((entry as Record<string, unknown>).action as string))) return false
  if (!Array.isArray(plan.refreshedFields) || plan.refreshedFields.length > MAX_WORD_FIELDS ||
      !(plan.refreshedFields as unknown[]).every(entry => {
        if (!entry || typeof entry !== 'object' || Array.isArray(entry)) return false
        const refresh = entry as Record<string, unknown>
        return Object.keys(refresh).every(key => ['scope', 'id'].includes(key)) &&
          isWordFieldScope(refresh.scope) && isWordAnnotationId(refresh.id)
      })) return false
  if (plan.authoredCitation !== null) {
    const citation = plan.authoredCitation as Record<string, unknown>
    if (!citation || typeof citation !== 'object' || Array.isArray(citation) ||
        Object.keys(citation).some(key => !['sourceKey', 'sourcesPart', 'createdPart'].includes(key)) ||
        !isCitationSourceKey(citation.sourceKey) || !(citation.sourceKey as string).length ||
        typeof citation.sourcesPart !== 'string' || !/^customXml\/[a-zA-Z0-9_.-]+\.xml$/.test(citation.sourcesPart) ||
        typeof citation.createdPart !== 'boolean') return false
  }
  if (!Array.isArray(plan.touchedBlockIds) || plan.touchedBlockIds.length > 10000 ||
      !(plan.touchedBlockIds as unknown[]).every(isAnnotationBlockId)) return false
  if (!Array.isArray(plan.changedParts) || plan.changedParts.length > 10000 ||
      !(plan.changedParts as unknown[]).every(name => typeof name === 'string' && name.length > 0 && name.length <= 512)) return false
  if (!Array.isArray(plan.rebindings) || plan.rebindings.length > 100000 ||
      !(plan.rebindings as unknown[]).every(isWordCatalogPartRebinding)) return false
  return typeof plan.bodyChanged === 'boolean' && typeof plan.bodyModelPreserved === 'boolean' &&
    typeof plan.requiresModelReprojection === 'boolean' && typeof plan.rebindOnly === 'boolean'
}

// ─── Full canonical-model preparation plan ───

export const WORD_CANONICAL_PREPARATION_FORMAT = 'word-canonical-catalog-preparation'
export const WORD_CANONICAL_PREPARATION_VERSION = 1

/**
 * Sealed plan for a full source-model reprojection. Hash fields are named
 * distinctly and never interchangeable: `*PackageHash` values are sha256 over
 * the raw ZIP bytes (byte-order sensitive), `*PartsDigest` values are the
 * deterministic sorted-parts digest, `*ModelHash` values are sha256 over the
 * exact canonical model JSON, and `*CatalogDigest` values cover only the
 * annotation/field catalog bundle.
 */
export interface WordCanonicalCatalogPlan {
  format: typeof WORD_CANONICAL_PREPARATION_FORMAT
  version: typeof WORD_CANONICAL_PREPARATION_VERSION
  documentId: string
  sequence: number
  nonce: string
  /** sha256 of the exact source package ZIP bytes. */
  sourcePackageHash: string
  /** Sorted-parts digest of the source package (order-independent). */
  sourcePartsDigest: string
  /** sha256 of the exact accepted baseline canonical model JSON. */
  modelHash: string
  /** Digest of the baseline annotation/field catalog bundle. */
  catalogDigest: string
  targetPackageHash: string
  targetPartsDigest: string
  targetModelHash: string
  targetCatalogDigest: string
  operation: WordCatalogOperation
  createdComments: Array<{ id: string; sourceId: string }>
  removedComments: Array<{ id: string; sourceId: string }>
  movedComments: Array<{ id: string; sourceId: string }>
  /** Modern-comment resolve/reopen transitions applied via commentsExtended. */
  resolvedComments: Array<{ id: string; sourceId: string; status: WordCommentStatus }>
  /** Authored tracked changes with their allocated source identities. */
  createdRevisions: Array<{ id: string; sourceId: string }>
  resolvedRevisions: Array<{ id: string; sourceId: string; action: 'accept' | 'reject' }>
  refreshedFields: Array<{ scope: WordFieldScope; id: string }>
  authoredCitation: { sourceKey: string; sourcesPart: string; createdPart: boolean } | null
  touchedBlockIds: string[]
  changedParts: string[]
  rebindings: WordCatalogPartRebinding[]
  /** Stable canonical node identities rebound onto the target model. */
  rekeyedNodeIds: string[]
  /** Identities allocated to genuinely new nodes only. */
  freshNodeIds: string[]
  bodyChanged: boolean
  bodyModelPreserved: boolean
  requiresModelReprojection: boolean
  rebindOnly: boolean
  /** sha256 over the stable serialization of the plan without this field. */
  digest: string
}

export const isWordCanonicalCatalogPlan = (value: unknown): value is WordCanonicalCatalogPlan => {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false
  const plan = value as Record<string, unknown>
  const keys = ['format', 'version', 'documentId', 'sequence', 'nonce', 'sourcePackageHash', 'sourcePartsDigest',
    'modelHash', 'catalogDigest', 'targetPackageHash', 'targetPartsDigest', 'targetModelHash', 'targetCatalogDigest',
    'operation', 'createdComments', 'removedComments', 'movedComments', 'resolvedComments', 'createdRevisions',
    'resolvedRevisions', 'refreshedFields', 'authoredCitation', 'touchedBlockIds', 'changedParts', 'rebindings',
    'rekeyedNodeIds', 'freshNodeIds',
    'bodyChanged', 'bodyModelPreserved', 'requiresModelReprojection', 'rebindOnly', 'digest']
  if (Object.keys(plan).some(key => !keys.includes(key))) return false
  if (plan.format !== WORD_CANONICAL_PREPARATION_FORMAT || plan.version !== WORD_CANONICAL_PREPARATION_VERSION) return false
  if (!isWordCatalogPlanTail(plan)) return false
  for (const field of ['sourcePackageHash', 'sourcePartsDigest', 'modelHash', 'catalogDigest',
    'targetPackageHash', 'targetPartsDigest', 'targetModelHash', 'targetCatalogDigest', 'digest'] as const) {
    if (!isHash64(plan[field])) return false
  }
  const idList = (list: unknown): boolean =>
    Array.isArray(list) && list.length <= 100000 && list.every(isAnnotationBlockId)
  return idList(plan.rekeyedNodeIds) && idList(plan.freshNodeIds)
}
