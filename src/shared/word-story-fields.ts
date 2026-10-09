/**
 * Story-owned field contract: the bounded, non-executable field model that may
 * live inside an authored header/footer story, plus the typed operation shapes
 * the main-process story editor accepts.
 *
 * Fields are data, never code. An authored field never carries a verbatim
 * instruction: the instruction is *derived* from typed parameters
 * (`wordStoryFieldInstruction`), so an unknown, DDE, macro or arbitrary
 * instruction can never be manufactured by the editor. Only four kinds are
 * authorable — PAGE, NUMPAGES, REF/NOTEREF and TOC — and each carries a
 * bounded parameter set:
 *
 * - `page` / `numPages`: no parameters (Word's native bare instructions).
 * - `ref`: one bookmark name (`[A-Za-z_][A-Za-z0-9_]{0,39}`) and an optional
 *   `\h` hyperlink switch. With `\h` Word wraps the cached result in a
 *   hyperlink, which is a structured cached region: cache refresh then fails
 *   closed instead of flattening it.
 * - `toc`: an optional heading-level window (`1-9`) and the optional `\h`
 *   switch. A TOC result with hyperlinked entries is likewise a structured
 *   cached region and refuses bounded cache refresh.
 *
 * Cached display text is a projection of a rendered revision/layout, never a
 * value this module invents: cache updates must carry a
 * `WordStoryFieldCacheBinding` naming the revision the caller read the value
 * from, and the derivation that produced it. `wordStoryFieldCachePolicy`
 * states, per kind, whether a bounded cache refresh is supported at all.
 */
export const WORD_STORY_FIELD_KINDS = ['page', 'numPages', 'ref', 'toc'] as const
export type WordStoryFieldKind = typeof WORD_STORY_FIELD_KINDS[number]
export const isWordStoryFieldKind = (value: unknown): value is WordStoryFieldKind =>
  typeof value === 'string' && (WORD_STORY_FIELD_KINDS as readonly string[]).includes(value)

export const WORD_STORY_FIELD_CACHE_LIMIT = 20000

const hasUnpairedSurrogates = (value: string): boolean =>
  /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/.test(value)

/** Tab and newline are allowed (Word instruction/result text); other controls and DEL are not. */
export function isWordStoryFieldCache(value: unknown): value is string {
  if (typeof value !== 'string' || value.length > WORD_STORY_FIELD_CACHE_LIMIT) return false
  if (hasUnpairedSurrogates(value)) return false
  for (const character of value) {
    const code = character.charCodeAt(0)
    if ((code < 32 && code !== 9 && code !== 10) || code === 127) return false
  }
  return true
}

/** Word bookmark identity: letter/underscore start, up to 40 characters. */
export const isWordStoryBookmark = (value: unknown): value is string =>
  typeof value === 'string' && /^[A-Za-z_][A-Za-z0-9_]{0,39}$/.test(value)

export interface WordStoryTocLevels {
  /** First heading level included (1-9). */
  from: number
  /** Last heading level included (from-9). */
  to: number
}

export const isWordStoryTocLevels = (value: unknown): value is WordStoryTocLevels => {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false
  const levels = value as Record<string, unknown>
  if (Object.keys(levels).some(key => !['from', 'to'].includes(key))) return false
  return Number.isInteger(levels.from) && Number.isInteger(levels.to) &&
    (levels.from as number) >= 1 && (levels.to as number) <= 9 && (levels.from as number) <= (levels.to as number)
}

export interface WordStoryFieldParams {
  kind: WordStoryFieldKind
  /** `ref` only. */
  bookmark?: string
  /** `toc` only. */
  levels?: WordStoryTocLevels
  /** `ref`/`toc` only: emit the `\h` hyperlink switch (structured cached result). */
  hyperlink?: boolean
}

export const isWordStoryFieldParams = (value: unknown): value is WordStoryFieldParams => {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false
  const params = value as Record<string, unknown>
  if (Object.keys(params).some(key => !['kind', 'bookmark', 'levels', 'hyperlink'].includes(key))) return false
  if (!isWordStoryFieldKind(params.kind)) return false
  if (params.hyperlink !== undefined && typeof params.hyperlink !== 'boolean') return false
  if (params.kind === 'ref') {
    if (!isWordStoryBookmark(params.bookmark)) return false
    if (params.levels !== undefined) return false
  } else if (params.kind === 'toc') {
    if (params.bookmark !== undefined) return false
    if (params.levels !== undefined && !isWordStoryTocLevels(params.levels)) return false
  } else if (params.bookmark !== undefined || params.levels !== undefined) return false
  return true
}

/**
 * Canonical instruction for typed parameters. This is the only instruction
 * source for authored story fields: callers can never supply the text, so
 * DDE/macro/unknown instructions are unrepresentable.
 */
export function wordStoryFieldInstruction(params: WordStoryFieldParams): string {
  if (!isWordStoryFieldParams(params)) throw new Error('Invalid Word story field parameters')
  switch (params.kind) {
    case 'page': return ' PAGE '
    case 'numPages': return ' NUMPAGES '
    case 'ref': return ` REF ${params.bookmark}${params.hyperlink ? ' \\h' : ''} `
    case 'toc': {
      const levels = params.levels ? ` \\o "${params.levels.from}-${params.levels.to}"` : ''
      return ` TOC${levels}${params.hyperlink ? ' \\h' : ''} \\z \\u `
    }
  }
}

/** Authored field inline node: typed parameters plus an explicit cached display. */
export interface WordStoryFieldNode {
  type: 'wordField'
  attrs: WordStoryFieldNodeAttrs
}

/**
 * Node attributes as they appear in an editor/model JSON payload. Optional
 * attributes are `null`-tolerant because editor schemas materialize an absent
 * attribute as `null`; `null` and absence are the same thing (absent), and
 * `wordStoryFieldNodeParams` normalizes them away before validation.
 */
export interface WordStoryFieldNodeAttrs {
  kind: WordStoryFieldKind
  bookmark?: string | null
  levels?: WordStoryTocLevels | null
  hyperlink?: boolean | null
  cached: string
  form?: 'simple' | 'complex' | null
}

export const isWordStoryFieldNode = (value: unknown): value is WordStoryFieldNode => {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false
  const node = value as Record<string, unknown>
  if (node.type !== 'wordField' || Object.keys(node).some(key => !['type', 'attrs'].includes(key))) return false
  const attrs = node.attrs
  if (!attrs || typeof attrs !== 'object' || Array.isArray(attrs)) return false
  const record = attrs as Record<string, unknown>
  if (Object.keys(record).some(key => !['kind', 'bookmark', 'levels', 'hyperlink', 'cached', 'form'].includes(key))) return false
  if (!isWordStoryFieldCache(record.cached)) return false
  // Editor schemas materialize an absent optional attribute as `null`; absence
  // and `null` mean the same thing here, so both are accepted and dropped.
  if (record.form !== undefined && record.form !== null && record.form !== 'simple' && record.form !== 'complex') {
    return false
  }
  return isWordStoryFieldParams(wordStoryFieldNodeParams(record as unknown as WordStoryFieldNodeAttrs))
}

/** Field representation of a node; complex (begin/separate/end) is the default. */
export const wordStoryFieldNodeForm = (attrs: WordStoryFieldNodeAttrs): 'simple' | 'complex' =>
  attrs.form === 'simple' ? 'simple' : 'complex'

export function wordStoryFieldNodeInstruction(node: WordStoryFieldNode): string {
  if (!isWordStoryFieldNode(node)) throw new Error('Invalid Word story field node')
  return wordStoryFieldInstruction(wordStoryFieldNodeParams(node.attrs))
}

/** Typed parameters of a field node (drops the `cached` projection and any null). */
export function wordStoryFieldNodeParams(attrs: WordStoryFieldNodeAttrs): WordStoryFieldParams {
  const params: WordStoryFieldParams = { kind: attrs.kind }
  if (attrs.bookmark !== undefined && attrs.bookmark !== null) params.bookmark = attrs.bookmark
  if (attrs.levels !== undefined && attrs.levels !== null) params.levels = attrs.levels
  if (attrs.hyperlink !== undefined && attrs.hyperlink !== null) params.hyperlink = attrs.hyperlink
  return params
}

/** Deterministic story block labels used by the source-bound story field editor. */
export const storyFieldBlockIds = (count: number): string[] => {
  if (!Number.isInteger(count) || count < 0 || count > 10000) throw new Error('Invalid Word story block count')
  return Array.from({ length: count }, (_, index) => `story-block-${index + 1}`)
}

/**
 * Block-identity naming schemes in use for captured story parts. `story` is
 * the editor default (`story-block-<n>`); `annotation` is the annotation
 * catalog's per-story scheme (`story-<kind>-<variant>-block-<n>`). The
 * preparation adapter always takes the trusted identities from the caller's
 * baseline, so either scheme round-trips; this helper lets a caller derive the
 * other one when bridging catalogs, and both are index-aligned by construction.
 */
export type WordStoryFieldBlockIdScheme = 'story' | 'annotation'

export function storyFieldBlockIdsForScheme(
  count: number, scheme: WordStoryFieldBlockIdScheme,
  kind: 'header' | 'footer', variant: 'default' | 'first' | 'even'
): string[] {
  if (!Number.isInteger(count) || count < 0 || count > 10000) throw new Error('Invalid Word story block count')
  if (scheme === 'story') return storyFieldBlockIds(count)
  if (scheme !== 'annotation' || !['header', 'footer'].includes(kind) ||
    !['default', 'first', 'even'].includes(variant)) {
    throw new Error('Invalid Word story block identity scheme')
  }
  return Array.from({ length: count }, (_, index) => `story-${kind}-${variant}-block-${index + 1}`)
}

/**
 * Index-aligned translation between the two schemes. Refuses any input that is
 * not exactly one scheme's sequence, so a mixed or truncated identity list can
 * never be silently reinterpreted.
 */
export function bridgeStoryFieldBlockIds(
  blockIds: readonly string[], from: WordStoryFieldBlockIdScheme, to: WordStoryFieldBlockIdScheme,
  kind: 'header' | 'footer', variant: 'default' | 'first' | 'even'
): string[] {
  if (!Array.isArray(blockIds)) throw new Error('Invalid Word story block identities')
  const expected = storyFieldBlockIdsForScheme(blockIds.length, from, kind, variant)
  if (blockIds.length !== expected.length || blockIds.some((id, index) => id !== expected[index])) {
    throw new Error('Word story block identities do not match the source scheme')
  }
  return storyFieldBlockIdsForScheme(blockIds.length, to, kind, variant)
}

// ─── Bounded cache-refresh policy (dynamic, revision-bound) ───

export type WordStoryFieldCacheDerivation = 'layout' | 'reference' | 'recalculation'

export interface WordStoryFieldCachePolicy {
  refreshable: boolean
  /** How a valid cached value is derived; null when no bounded refresh exists. */
  derivation: WordStoryFieldCacheDerivation | null
  /** A bounded rewrite is only sound when the cached result is plain runs. */
  requiresPlainCacheRegion: boolean
  reason: 'supported' | 'unknown-instruction' | 'locked' | 'unmodeled-kind'
}

/**
 * Per-kind cache-refresh policy. PAGE/NUMPAGES are layout projections,
 * REF/NOTEREF are reference projections and TOC is a recalculation
 * projection; citations and unknown instructions are never refreshed through
 * this story path, and locked fields never are.
 */
export function wordStoryFieldCachePolicy(field: { kind: string; readOnly: boolean }): WordStoryFieldCachePolicy {
  if (field.readOnly) {
    return { refreshable: false, derivation: null, requiresPlainCacheRegion: true, reason: 'locked' }
  }
  switch (field.kind) {
    case 'page':
    case 'numPages':
      return { refreshable: true, derivation: 'layout', requiresPlainCacheRegion: true, reason: 'supported' }
    case 'ref':
      return { refreshable: true, derivation: 'reference', requiresPlainCacheRegion: true, reason: 'supported' }
    case 'toc':
      return { refreshable: true, derivation: 'recalculation', requiresPlainCacheRegion: true, reason: 'supported' }
    case 'unknown':
      return { refreshable: false, derivation: null, requiresPlainCacheRegion: true, reason: 'unknown-instruction' }
    default:
      return { refreshable: false, derivation: null, requiresPlainCacheRegion: true, reason: 'unmodeled-kind' }
  }
}

/**
 * Provenance of an explicit cache refresh: the caller must name the rendered
 * revision/layout the value was projected from and the derivation used, so a
 * stale or invented value is refused instead of persisted.
 */
export interface WordStoryFieldCacheBinding {
  /** Caller revision token of the rendered layout/model the value came from. */
  revision: string
  derivation: WordStoryFieldCacheDerivation
}

export const isWordStoryFieldCacheBinding = (value: unknown): value is WordStoryFieldCacheBinding => {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false
  const binding = value as Record<string, unknown>
  if (Object.keys(binding).some(key => !['revision', 'derivation'].includes(key))) return false
  if (typeof binding.revision !== 'string' || !/^[A-Za-z0-9_.:-]{1,128}$/.test(binding.revision)) return false
  return ['layout', 'reference', 'recalculation'].includes(binding.derivation as string)
}

// ─── Typed story-field operations (annotation adapter contract) ───

/**
 * Story scope of a field operation: a verified package part plus the story
 * kind/variant it is referenced as. Structurally identical to the
 * `{ scope: 'story' }` member of the annotation catalog's `WordFieldScope`,
 * so catalog adapters can consume these operations without a translation
 * layer.
 */
export interface WordStoryFieldScope {
  scope: 'story'
  kind: 'header' | 'footer'
  variant: 'default' | 'first' | 'even'
  partName: string
}

export const isWordStoryFieldScope = (value: unknown): value is WordStoryFieldScope => {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false
  const scope = value as Record<string, unknown>
  if (Object.keys(scope).some(key => !['scope', 'kind', 'variant', 'partName'].includes(key))) return false
  return scope.scope === 'story' && ['header', 'footer'].includes(scope.kind as string) &&
    ['default', 'first', 'even'].includes(scope.variant as string) &&
    typeof scope.partName === 'string' && /^word\/[a-zA-Z0-9_./-]+\.xml$/.test(scope.partName) &&
    !scope.partName.split('/').some(piece => !piece || piece === '.' || piece === '..')
}

export const WORD_STORY_FIELD_OPERATION_FORMAT = 'word-story-field-operation'
export const WORD_STORY_FIELD_OPERATION_VERSION = 1

const isStoryFieldId = (value: unknown): value is string =>
  typeof value === 'string' && /^field-[0-9]{1,4}$/.test(value)
const isStoryBlockId = (value: unknown): value is string =>
  typeof value === 'string' && /^[a-zA-Z0-9_-]{1,128}$/.test(value)

/** Bounded, control-free operator note on a manual cache refresh. */
export const WORD_STORY_FIELD_REASON_LIMIT = 200
export const isWordStoryFieldReason = (value: unknown): value is string =>
  typeof value === 'string' && value.length >= 1 && value.length <= WORD_STORY_FIELD_REASON_LIMIT &&
  !/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/.test(value) && !hasUnpairedSurrogates(value)

/**
 * Self-contained operations the story field editor accepts. `story-field-author`
 * appends a derived-instruction field to a story paragraph; `story-field-cache`
 * refreshes one catalog field's cached projection with explicit revision
 * provenance; `story-field-cache-manual` is the honest escape hatch for a
 * refresh that has no bounded derivation (an operator-supplied display value,
 * never presented as a verified projection). All three name the story scope and
 * every value they need, so an adapter can validate and seal them without
 * reading the model.
 */
export type WordStoryFieldOperation =
  | { op: 'story-field-author'; scope: WordStoryFieldScope; blockId: string;
      params: WordStoryFieldParams; cached: string; form: 'simple' | 'complex' }
  | { op: 'story-field-cache'; scope: WordStoryFieldScope; id: string;
      cached: string; binding: WordStoryFieldCacheBinding }
  | { op: 'story-field-cache-manual'; scope: WordStoryFieldScope; id: string;
      cached: string; reason: string }

export const WORD_STORY_FIELD_OPERATION_KINDS = [
  'story-field-author', 'story-field-cache', 'story-field-cache-manual'
] as const

export const isWordStoryFieldOperation = (value: unknown): value is WordStoryFieldOperation => {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false
  const operation = value as Record<string, unknown>
  switch (operation.op) {
    case 'story-field-author':
      return Object.keys(operation).every(key =>
        ['op', 'scope', 'blockId', 'params', 'cached', 'form'].includes(key)) &&
        isWordStoryFieldScope(operation.scope) && isStoryBlockId(operation.blockId) &&
        isWordStoryFieldParams(operation.params) && isWordStoryFieldCache(operation.cached) &&
        ['simple', 'complex'].includes(operation.form as string)
    case 'story-field-cache':
      return Object.keys(operation).every(key =>
        ['op', 'scope', 'id', 'cached', 'binding'].includes(key)) &&
        isWordStoryFieldScope(operation.scope) && isStoryFieldId(operation.id) &&
        isWordStoryFieldCache(operation.cached) && isWordStoryFieldCacheBinding(operation.binding)
    case 'story-field-cache-manual':
      return Object.keys(operation).every(key =>
        ['op', 'scope', 'id', 'cached', 'reason'].includes(key)) &&
        isWordStoryFieldScope(operation.scope) && isStoryFieldId(operation.id) &&
        isWordStoryFieldCache(operation.cached) && isWordStoryFieldReason(operation.reason)
    default:
      return false
  }
}

// ─── Typed preparation request envelope (renderer → main) ───

export const WORD_STORY_FIELD_DOMAIN = 'storyField'
export const WORD_STORY_FIELD_REQUEST_VERSION = 1

/**
 * The single request shape the story-field preparation adapter accepts. The
 * `domain` discriminant keeps story-field edits from being routed into the
 * annotation catalog path (and vice versa), and `version` pins the envelope so
 * a future shape change cannot be silently interpreted as this one.
 */
export interface WordStoryFieldRequest {
  version: typeof WORD_STORY_FIELD_REQUEST_VERSION
  domain: typeof WORD_STORY_FIELD_DOMAIN
  operation: WordStoryFieldOperation
}

export const isWordStoryFieldRequest = (value: unknown): value is WordStoryFieldRequest => {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false
  const request = value as Record<string, unknown>
  return Object.keys(request).every(key => ['version', 'domain', 'operation'].includes(key)) &&
    request.version === WORD_STORY_FIELD_REQUEST_VERSION &&
    request.domain === WORD_STORY_FIELD_DOMAIN &&
    isWordStoryFieldOperation(request.operation)
}

/**
 * The explicit layout-payload requirement of a cache refresh. PAGE/NUMPAGES
 * are layout projections that only the measured layout bridge can supply; a
 * REF/TOC refresh is derivable from the captured package; every other kind
 * must use the honest manual operation.
 */
export function storyFieldCacheRequiresTrustedLayout(field: { kind: string; readOnly: boolean }): boolean {
  if (field.readOnly) return false
  return field.kind === 'page' || field.kind === 'numPages'
}
