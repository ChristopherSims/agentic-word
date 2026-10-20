/**
 * Authoritative source-bound preparation for story-field edits: the
 * prepare-before-review adapter the editor runs for the `storyField` domain.
 *
 * Trust boundaries (all verified before anything is planned):
 * - `sourceBytes` is the verified current package; `expectedPackageHash` is the
 *   raw ZIP digest and must match, otherwise the request is a stale-source
 *   refusal, never a silent rebase.
 * - `baselineModel` is the exact accepted canonical model; `expectedModelHash`
 *   is the digest of its JSON and must match, otherwise stale-model refusal.
 * - `stories` is the trusted source mapping: for every captured story part the
 *   caller holds, the scope, the physical block identities and the field
 *   catalog. The catalog is re-imported from the source bytes with those exact
 *   identities and must match, so a drifted or hand-built baseline refuses.
 * - `currentRevision` is the main-held live revision. A cache refresh whose
 *   `binding.revision` differs is refused; a caller cannot claim a derivation
 *   by echoing a string.
 *
 * Cache-refresh honesty. A cached field result is a *display projection of a
 * rendered revision*, so this module classifies every refresh:
 * - `derived` (REF, TOC): the value is recomputed from the captured package —
 *   the bookmark target text for REF, the heading label sequence for TOC — and
 *   the caller's proposed value must match it exactly. Unmodeled structures
 *   (NOTEREF, nested/instruction-bearing regions, hyperlinked results, heading
 *   mismatches) refuse instead of being normalized.
 * - `trusted-layout` (PAGE/NUMPAGES): only the measured layout bridge can
 *   supply a page number/total, so the value is taken from a validated
 *   `WordStoryFieldTrustedLayout` payload bound to the live revision and to a
 *   digest of the captured page geometry. The caller's own `cached` must equal
 *   the payload value. This is a trusted-payload claim, not a derivation
 *   performed here.
 * - `manual` (`story-field-cache-manual`): an operator-supplied value with no
 *   derivation, recorded as manual. It is never presented as verified.
 *
 * The operation is applied to CLONED parts through the owned story-field
 * helpers; the candidate package is round-tripped through real ZIP bytes and
 * the central read-only `importWordFidelity`, the untouched body must be
 * semantically identical (identities restored from the baseline), story
 * bindings advance checksums only, and the exact candidate model plus the
 * refreshed story/field catalogs are returned ready for review. Nothing is
 * published and no post-acknowledgement mutation is required.
 */
import { createHash } from 'crypto'
import { readZipParts, writeZipParts, type OoxmlZipPart } from '../ooxml-zip'
import { importWordFidelity } from '../word-fidelity'
import { canonicalModelJSON } from '../canonical-model'
import { sourceTocEntries, sourceTocHeadings, type WordTocHeadingSelection } from './heading-correspondence'
import { attribute, children, find, name, parseXml, text, type XmlNode } from './xml'
import { applyStoryFieldOperation, checkStoryBlockIds, type StoryFieldOperationReceipt } from './story-field-edit'
import { fieldInstructionHead, importWordStoryFields } from './fields'
import { isWordFields, type WordField, type WordFields } from '../../shared/ooxml-annotations'
import { type WordStories, type WordStory } from '../../shared/word-stories'
import { isWordRichStories } from '../../shared/word-story-rich'
import {
  isWordStoryFieldOperation, isWordStoryFieldRequest, isWordStoryTocStyleMappings, isWordStoryTocStyleName,
  storyFieldCacheRequiresTrustedLayout, WORD_STORY_FIELD_CASE_FORMATS,
  WORD_STORY_FIELD_NUMBER_FORMAT_MAP,
  WORD_STORY_FIELD_OPERATION_FORMAT, WORD_STORY_FIELD_OPERATION_VERSION,
  type WordStoryFieldCaseFormat, type WordStoryFieldOperation, type WordStoryFieldScope
} from '../../shared/word-story-fields'
import {
  isWordMeasuredLayout, WORD_MEASURED_LAYOUT_MAX_TOC_PAGES, type WordMeasuredLayout
} from '../../shared/word-measured-layout'
import { formatWordPageNumber, type WordPageNumberFormat } from '../../shared/ooxml-page-number'
import { effectiveStorySlots, isWordSections } from '../../shared/ooxml-sections'

const sha256 = (bytes: Buffer | string): string => createHash('sha256').update(bytes).digest('hex')
const HASH_RE = /^[a-f0-9]{64}$/
const IDENTITY_RE = /^[a-zA-Z0-9_-]{1,128}$/

/** Maximum number of package parts scanned for a bookmark target. */
const MAX_SCANNED_PARTS = 128
/** Maximum characters accepted in a derived cache projection. */
const MAX_DERIVED_CACHE = 20000
/** Maximum headings accepted in a TOC projection. */
const MAX_TOC_HEADINGS = 500

export const WORD_STORY_FIELD_PREPARATION_FORMAT = 'word-story-field-preparation'
export const WORD_STORY_FIELD_PREPARATION_VERSION = 1

const stableStringify = (value: unknown): string => {
  if (value === null || typeof value !== 'object') return JSON.stringify(value)
  if (Array.isArray(value)) return `[${value.map(stableStringify).join(',')}]`
  const entries = Object.entries(value as Record<string, unknown>)
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([key, entry]) => `${JSON.stringify(key)}:${stableStringify(entry)}`)
  return `{${entries.join(',')}}`
}

/**
 * Deterministic digest over the exact verified part list (names + bytes),
 * matching the annotation preparation contract so both domains can share one
 * "current parts" hash. Callers persist it and recompute after every save.
 */
export function wordStoryFieldPartsDigest(parts: readonly OoxmlZipPart[]): string {
  if (!Array.isArray(parts) || !parts.length ||
      parts.some(part => !part || typeof part.name !== 'string' || !Buffer.isBuffer(part.data))) {
    throw new Error('Invalid Word package parts')
  }
  if (new Set(parts.map(part => part.name)).size !== parts.length) throw new Error('Duplicate Word package part names')
  const entries = parts.map(part => `${part.name}\n${part.data.length}\n${sha256(part.data)}`).sort()
  return sha256(entries.join('\n'))
}

// ─── Trusted layout contract ───

/**
 * Parent-measured layout payload for a PAGE/NUMPAGES cache refresh. The
 * `sourceGeometryDigest` must equal `wordStoryFieldGeometryDigest(sourceBytes)`
 * and `revision` must equal the trusted live revision, so the measurement is
 * bound to this exact document state. `fields` carries the values the bridge
 * measured, keyed by catalog field id.
 */
export interface WordStoryFieldTrustedLayout {
  revision: string
  sourceGeometryDigest: string
  fields: Array<{ fieldId: string; cached: string }>
}

export const isWordStoryFieldTrustedLayout = (value: unknown): value is WordStoryFieldTrustedLayout => {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false
  const layout = value as Record<string, unknown>
  if (Object.keys(layout).some(key => !['revision', 'sourceGeometryDigest', 'fields'].includes(key))) return false
  if (typeof layout.revision !== 'string' || !/^[A-Za-z0-9_.:-]{1,128}$/.test(layout.revision)) return false
  if (typeof layout.sourceGeometryDigest !== 'string' || !/^sha256:[a-f0-9]{64}$/.test(layout.sourceGeometryDigest)) return false
  if (!Array.isArray(layout.fields) || layout.fields.length > 512) return false
  const ids = new Set<string>()
  return layout.fields.every(entry => {
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)) return false
    const record = entry as Record<string, unknown>
    if (Object.keys(record).some(key => !['fieldId', 'cached'].includes(key))) return false
    if (typeof record.fieldId !== 'string' || !/^field-[0-9]{1,4}$/.test(record.fieldId) || ids.has(record.fieldId)) return false
    if (typeof record.cached !== 'string' || !record.cached.length) return false
    ids.add(record.fieldId)
    return true
  })
}

/**
 * Deterministic digest of the captured page geometry: every `w:sectPr` in
 * `word/document.xml` in document order, each reduced to its modeled
 * `w:pgSz` (w/h/orient) and `w:pgMar` (top/right/bottom/left/header/footer/
 * gutter) attribute values (missing attributes are `null`). The measured
 * layout bridge must hash the same tuple list, which binds a page-count
 * measurement to the exact geometry it was taken at.
 */
export function wordStoryFieldGeometryDigest(bytes: Buffer): string {
  if (!Buffer.isBuffer(bytes) || !bytes.length) throw new Error('Invalid Word source package bytes')
  const document = readZipParts(bytes).find(part => part.name === 'word/document.xml')
  if (!document) throw new Error('Word package part missing: word/document.xml')
  const xml = document.data.toString('utf8')
  const parsed = parseXml(xml)
  const geometry = find(parsed.children.find(node => node.type === 'tag')!, 'w:sectPr').map(section => ({
    pgSz: readGeometry(children(section).find(node => name(node) === 'w:pgSz'), ['w', 'h', 'orient']),
    pgMar: readGeometry(children(section).find(node => name(node) === 'w:pgMar'),
      ['top', 'right', 'bottom', 'left', 'header', 'footer', 'gutter'])
  }))
  return 'sha256:' + sha256(stableStringify(geometry))
}

const readGeometry = (element: XmlNode | undefined, keys: readonly string[]): Record<string, string | null> =>
  Object.fromEntries(keys.map(key => [key, element ? attribute(element, key) ?? null : null]))

// ─── Public types ───

/** One captured story's trusted baseline: scope, physical identities, catalog. */
export interface WordStoryFieldBaseline {
  scope: WordStoryFieldScope
  blockIds: string[]
  fields: WordFields
}

export interface WordStoryFieldPreparationInput {
  /** Document identity; stable across restarts, path-free. */
  documentId: string
  /** Monotonic journal sequence this preparation runs under. */
  sequence: number
  /** Unique caller nonce (8-64 chars) making same-input preparations distinct. */
  nonce: string
  /** Verified current package bytes; never mutated. */
  sourceBytes: Buffer
  /** sha256 of the raw source ZIP bytes (stale-source guard). */
  expectedPackageHash: string
  /** Exact accepted canonical model (stale-model guard). */
  baselineModel: Record<string, unknown>
  /** sha256 of `JSON.stringify(baselineModel)`. */
  expectedModelHash: string
  /** Trusted per-story source mapping. */
  stories: WordStoryFieldBaseline[]
  /** Main-held live revision; cache bindings must match it exactly. */
  currentRevision: string
  /** Parent-measured layout payload; required for PAGE/NUMPAGES refreshes. */
  layout?: WordStoryFieldTrustedLayout
  /**
   * Shared measured-layout contract (src/shared/word-measured-layout.ts),
   * assembled by main from the layout producer at the live revision and the
   * exact source geometry. When present it is authoritative: PAGE/NUMPAGES
   * measurements come from `measuredLayout.fields` (a legacy `layout` payload
   * present at the same time must agree, or the refresh refuses), and a TOC
   * cache carrying page numbers is verified against `measuredLayout.tocPages`
   * instead of being reported unverified. Never trusted from the renderer —
   * revision and geometry digest are re-verified here against main-held state.
   */
  measuredLayout?: WordMeasuredLayout
  /** Typed operation, or the full `storyField` request envelope. */
  operation: WordStoryFieldOperation
}

/** How a refreshed cache value was obtained. `derived` is the only proof level computed here. */
export type WordStoryFieldCacheProof =
  | { level: 'derived'; derivation: 'reference' | 'recalculation'; evidence: string; pageNumbersUnverified: boolean }
  | { level: 'trusted-layout'; derivation: 'layout'; evidence: string; revision: string; sourceGeometryDigest: string }
  | { level: 'manual'; derivation: null; reason: string }
  | { level: 'none'; derivation: null; reason: 'author' }

export interface WordStoryFieldPreparationPlan {
  format: typeof WORD_STORY_FIELD_PREPARATION_FORMAT
  version: typeof WORD_STORY_FIELD_PREPARATION_VERSION
  documentId: string
  sequence: number
  nonce: string
  sourcePackageHash: string
  sourcePartsDigest: string
  modelHash: string
  targetPackageHash: string
  targetPartsDigest: string
  targetModelHash: string
  /** Digest of the refreshed story bindings + derived story field catalogs. */
  storyFieldsDigest: string
  operation: WordStoryFieldOperation
  scope: WordStoryFieldScope
  fieldId: string
  instruction: string | null
  proof: WordStoryFieldCacheProof
  requiresTrustedLayout: boolean
  changedParts: string[]
  /** Story parts whose editable model became source-preserved (now carry a field). */
  storyModelPreserved: string[]
  /** sha256 over the stable serialization of the plan without this field. */
  digest: string
}

export interface WordStoryFieldPreparedChange {
  plan: WordStoryFieldPreparationPlan
  /** Exact canonical target model, ready to acknowledge verbatim. */
  model: Record<string, unknown>
  /** Candidate package bytes; persist only after the model is acknowledged. */
  bytes: Buffer
  /** Candidate package parts (unchanged entries share the source buffers). */
  parts: OoxmlZipPart[]
  /** Refreshed story catalog (bindings + advanced checksums). */
  stories: WordStories | undefined
  /** Refreshed derived field catalogs for every captured story part. */
  storyFields: WordStoryFieldBaseline[]
  receipt: StoryFieldOperationReceipt
  proof: WordStoryFieldCacheProof
  requiresTrustedLayout: boolean
}

// ─── Preparation ───

/**
 * Prepare one story-field operation against the verified source package and
 * the exact accepted model. Pure: `sourceBytes` and `baselineModel` are never
 * mutated and nothing is published.
 */
export function prepareWordStoryFieldChange(input: WordStoryFieldPreparationInput): WordStoryFieldPreparedChange {
  if (!input || typeof input !== 'object') throw new Error('Invalid Word story field preparation input')
  if (typeof input.documentId !== 'string' || !IDENTITY_RE.test(input.documentId)) {
    throw new Error('Invalid Word document identity')
  }
  if (!Number.isSafeInteger(input.sequence) || input.sequence < 1) throw new Error('Invalid Word journal sequence')
  if (typeof input.nonce !== 'string' || !/^[a-zA-Z0-9_-]{8,64}$/.test(input.nonce)) {
    throw new Error('Invalid Word preparation nonce')
  }
  if (!Buffer.isBuffer(input.sourceBytes) || !input.sourceBytes.length) {
    throw new Error('Invalid Word source package bytes')
  }
  if (!HASH_RE.test(input.expectedPackageHash) || !HASH_RE.test(input.expectedModelHash)) {
    throw new Error('Invalid Word story field preparation hashes')
  }
  if (typeof input.currentRevision !== 'string' || !/^[A-Za-z0-9_.:-]{1,128}$/.test(input.currentRevision)) {
    throw new Error('Invalid Word trusted live revision')
  }
  if (input.layout !== undefined && !isWordStoryFieldTrustedLayout(input.layout)) {
    throw new Error('Invalid Word trusted layout payload')
  }
  if (input.measuredLayout !== undefined && !isWordMeasuredLayout(input.measuredLayout)) {
    throw new Error('Invalid Word measured layout payload')
  }
  if (!isWordStoryFieldOperation(input.operation)) throw new Error('Invalid Word story field operation')
  const operation = input.operation
  const baselineModel = requireBaselineModel(input.baselineModel, input.expectedModelHash, input.expectedPackageHash,
    input.sourceBytes)

  const sourceParts = readZipParts(input.sourceBytes)
  if (!sourceParts.some(part => part.name === 'word/document.xml')) {
    throw new Error('Word package part missing: word/document.xml')
  }
  const sourcePartsDigest = wordStoryFieldPartsDigest(sourceParts)

  // Trusted source mapping: the operation's scope must resolve to exactly one
  // baseline entry, whose catalog must equal a fresh import from these bytes.
  const baseline = resolveBaseline(input.stories, operation.scope)
  const story = resolveStory(baselineModel, operation.scope)
  const sourceStory = sourceParts.find(part => part.name === operation.scope.partName)
  if (!sourceStory) throw new Error('Word story part missing from the source package')
  const blockIds = checkStoryBlockIds(baseline.blockIds, countStoryBlocks(sourceStory.data))
  const trustedCatalog = importWordStoryFields(sourceStory.data.toString('utf8'), blockIds)
  if (!isWordFields(baseline.fields) ||
      stableStringify(baseline.fields) !== stableStringify(trustedCatalog)) {
    throw new Error('Word story field baseline does not match the source bytes')
  }

  const proof = deriveCacheProof({ operation, input, sourceParts, story, trustedCatalog, currentRevision: input.currentRevision })
  const requiresTrustedLayout = proof.level === 'trusted-layout'

  // Apply on cloned parts; the caller's buffers are never mutated.
  const candidateParts: OoxmlZipPart[] = sourceParts.map(part => ({ name: part.name, data: Buffer.from(part.data) }))
  const receipt = applyStoryFieldOperation(candidateParts, story, operation, blockIds)
  if (receipt.operation !== operation.op) throw new Error('Word story field operation was not applied')
  if (proof.level !== 'none' && proof.level !== 'manual' && receipt.manual) {
    throw new Error('Word story field operation applied as a manual refresh')
  }

  const candidateBytes = writeZipParts(candidateParts)
  const candidateModel = importWordFidelity(candidateBytes)
  const expectedStories = structuredClone((baselineModel.attrs as Record<string, unknown> | undefined)?.wordStories) as WordStories | undefined
  if (operation.op === 'story-field-cache' || operation.op === 'story-field-cache-manual') {
    const expected = expectedStories?.stories.find(entry => entry.partName === operation.scope.partName)
    const fieldIndex = trustedCatalog.fields.findIndex(field => field.id === operation.id)
    let ordinal = 0
    const update = (node: Record<string, any>): void => {
      if (node.type === 'wordField') {
        if (ordinal === fieldIndex) node.attrs = { ...node.attrs, cached: operation.cached }
        ordinal++
      }
      for (const child of node.content ?? []) update(child)
    }
    if (expected?.model) update(expected.model)
  } else if (operation.op === 'story-field-author') {
    const expected = expectedStories?.stories.find(entry => entry.partName === operation.scope.partName)
    const paragraph = (expected?.model?.content as Array<Record<string, any>> | undefined)?.[blockIds.indexOf(operation.blockId)]
    if (paragraph) paragraph.content = [...(paragraph.content ?? []), { type: 'wordField',
      attrs: { ...operation.params, cached: operation.cached ?? '', ...(operation.form === 'simple' ? { form: 'simple' } : {}) } }]
  }
  const stories = mergeStoryBindings(
    expectedStories,
    (candidateModel.attrs as Record<string, unknown> | undefined)?.wordStories as WordStories | undefined)
  const content = alignContent(baselineModel, candidateModel)
  const attrs = buildAttrs(baselineModel, candidateModel, stories)
  const model: Record<string, unknown> = canonicalModelJSON({ type: 'doc', attrs, content })

  const storyFields = deriveStoryFields(candidateParts, stories, input.stories)
  const storyFieldsDigest = sha256(stableStringify(storyFields))

  const changedParts = candidateParts
    .filter(part => {
      const original = sourceParts.find(entry => entry.name === part.name)
      return !original || !original.data.equals(part.data)
    })
    .map(part => part.name)

  const core: Omit<WordStoryFieldPreparationPlan, 'digest'> = {
    format: WORD_STORY_FIELD_PREPARATION_FORMAT,
    version: WORD_STORY_FIELD_PREPARATION_VERSION,
    documentId: input.documentId,
    sequence: input.sequence,
    nonce: input.nonce,
    sourcePackageHash: sha256(input.sourceBytes),
    sourcePartsDigest,
    modelHash: sha256(JSON.stringify(input.baselineModel)),
    targetPackageHash: sha256(candidateBytes),
    targetPartsDigest: wordStoryFieldPartsDigest(candidateParts),
    targetModelHash: sha256(JSON.stringify(model)),
    storyFieldsDigest,
    operation,
    scope: operation.scope,
    fieldId: receipt.fieldId,
    instruction: receipt.instruction,
    proof,
    requiresTrustedLayout,
    changedParts,
    storyModelPreserved: storiesChangedToPreserved(
      (baselineModel.attrs as Record<string, unknown> | undefined)?.wordStories as WordStories | undefined, stories)
  }
  return {
    plan: { ...core, digest: sha256(stableStringify(core)) },
    model, bytes: candidateBytes, parts: candidateParts, stories, storyFields, receipt, proof, requiresTrustedLayout
  }
}

/** Validate the raw ZIP hash, the model hash and the request envelope in one step. */
export function prepareWordStoryFieldRequest(
  envelope: unknown, input: Omit<WordStoryFieldPreparationInput, 'operation'>
): WordStoryFieldPreparedChange {
  if (!isWordStoryFieldRequest(envelope)) {
    throw new Error('Invalid Word story field request envelope')
  }
  return prepareWordStoryFieldChange({ ...input, operation: envelope.operation })
}

// ─── Guards and derivation helpers ───

function requireBaselineModel(
  baselineModel: unknown, expectedModelHash: string, expectedPackageHash: string, sourceBytes: Buffer
): Record<string, unknown> {
  if (!baselineModel || typeof baselineModel !== 'object' || Array.isArray(baselineModel) ||
      (baselineModel as Record<string, unknown>).type !== 'doc' ||
      !Array.isArray((baselineModel as Record<string, unknown>).content)) {
    throw new Error('Invalid Word story field baseline model')
  }
  if (sha256(sourceBytes) !== expectedPackageHash) throw new Error('Stale Word source package: hash mismatch')
  const json = JSON.stringify(baselineModel)
  if (sha256(json) !== expectedModelHash) throw new Error('Stale Word canonical model: hash mismatch')
  return JSON.parse(json) as Record<string, unknown>
}

function resolveBaseline(stories: unknown, scope: WordStoryFieldScope): WordStoryFieldBaseline {
  if (!Array.isArray(stories) || stories.length > 64) throw new Error('Invalid Word story field baselines')
  const matches = stories.filter(entry => entry && typeof entry === 'object' &&
    (entry as WordStoryFieldBaseline).scope?.scope === 'story' &&
    (entry as WordStoryFieldBaseline).scope.kind === scope.kind &&
    (entry as WordStoryFieldBaseline).scope.variant === scope.variant &&
    (entry as WordStoryFieldBaseline).scope.partName === scope.partName)
  if (matches.length !== 1) throw new Error('Word story field operation scope has no trusted baseline')
  return matches[0] as WordStoryFieldBaseline
}

/** Resolve the captured story binding the operation targets from the accepted model. */
function resolveStory(baselineModel: Record<string, unknown>, scope: WordStoryFieldScope): WordStory {
  const stories = (baselineModel.attrs as Record<string, unknown> | undefined)?.wordStories
  if (stories === undefined || stories === null) throw new Error('Word story field operation requires a story catalog')
  if (!isWordRichStories(stories)) throw new Error('Invalid Word story catalog in the accepted model')
  const matches = stories.stories.filter(story =>
    story.kind === scope.kind && story.variant === scope.variant && story.partName === scope.partName)
  if (matches.length !== 1) throw new Error('Word story field operation scope has no story binding')
  const story = matches[0]
  if (!story.relationshipId) throw new Error('Word story field edits require a captured, relationship-bound story')
  return story
}

function countStoryBlocks(data: Buffer): number {
  const roots = parseXml(data.toString('utf8')).children.filter(node => node.type === 'tag')
  if (roots.length !== 1) throw new Error('Invalid Word story part root')
  return children(roots[0]).filter(node => (name(node) || node.type === 'comment') && name(node) !== 'w:sectPr').length
}

interface DerivationContext {
  operation: WordStoryFieldOperation
  input: WordStoryFieldPreparationInput
  sourceParts: OoxmlZipPart[]
  story: WordStory
  trustedCatalog: WordFields
  currentRevision: string
}

function deriveCacheProof(context: DerivationContext): WordStoryFieldCacheProof {
  const { operation, trustedCatalog } = context
  if (operation.op === 'story-field-author') return { level: 'none', derivation: null, reason: 'author' }
  const field = trustedCatalog.fields.find(entry => entry.id === operation.id)
  if (!field) throw new Error('Word story field operation targets an unknown field')
  if (field.readOnly || field.kind === 'unknown') throw new Error('Word story field is preserved read-only')
  if (!operation.cached.length) throw new Error('Word story field cache refresh requires non-empty display text')
  if (operation.op === 'story-field-cache-manual') {
    return { level: 'manual', derivation: null, reason: operation.reason }
  }
  const binding = operation.binding
  if (binding.revision !== context.currentRevision) {
    throw new Error('Word story field cache binding revision does not match the trusted live revision')
  }
  switch (binding.derivation) {
    case 'reference': return referenceProof(field, operation.cached, context)
    case 'recalculation': return recalculationProof(field, operation.cached, context)
    case 'layout': return layoutProof(field, operation.cached, context)
    default: throw new Error('Unsupported Word story field cache derivation')
  }
}

/**
 * Word's `\*` case formats, applied to plain text. Deterministic: `Upper`/
 * `Lower` map every letter (`toUpperCase`/`toLowerCase`), `FirstCap`
 * capitalizes the first ASCII letter, `Caps` capitalizes the first ASCII
 * letter of every whitespace-separated word; all other characters pass
 * through unchanged, so the transform never invents or drops text.
 */
export function applyWordFieldCaseFormat(text: string, format: WordStoryFieldCaseFormat): string {
  switch (format) {
    case 'Upper': return text.toUpperCase()
    case 'Lower': return text.toLowerCase()
    case 'FirstCap': return text.replace(/[A-Za-z]/, letter => letter.toUpperCase())
    case 'Caps': return text.replace(/(^|\s)([A-Za-z])/g, (_match, prefix: string, letter: string) => prefix + letter.toUpperCase())
  }
}

/**
 * The single effective `\*` display switch of a REF instruction: a case
 * format, a number format, a no-op (MERGEFORMAT/CHARFORMAT) or none. Two
 * effective switches are ambiguous and refuse; unmodeled tokens refuse.
 */
export function parseRefDisplaySwitch(instruction: string):
  { caseFormat: WordStoryFieldCaseFormat } | { numberFormat: WordPageNumberFormat } | null {
  const { switches } = parseReferenceInstruction(instruction)
  const effective = switches.filter(token => !FIELD_FORMAT_NO_OPS.includes(token))
  if (effective.length > 1) throw new Error('Ambiguous Word field display-format switch')
  if (!effective.length) return null
  const token = effective[0]
  if ((WORD_STORY_FIELD_CASE_FORMATS as readonly string[]).includes(token)) {
    return { caseFormat: token as WordStoryFieldCaseFormat }
  }
  const format = FIELD_FORMAT_SWITCHES[token]
  if (!format) throw new Error(`Unsupported Word field display-format switch: ${token}`)
  return { numberFormat: format }
}

/** REF/NOTEREF: the cached value must equal the captured bookmark target text (with its `\*` display switch applied). */
function referenceProof(field: WordField, cached: string, context: DerivationContext): WordStoryFieldCacheProof {
  if (field.kind !== 'ref') throw new Error('Word story field reference derivation requires a REF field')
  if (fieldInstructionHead(field.instruction) !== 'REF') {
    throw new Error('Word story field NOTEREF caches are not derivable from the captured package')
  }
  const { target } = parseReferenceInstruction(field.instruction)
  const display = parseRefDisplaySwitch(field.instruction)
  const derived = deriveBookmarkText(context.sourceParts, target)
  let expected = derived
  if (display && 'caseFormat' in display) {
    expected = applyWordFieldCaseFormat(derived, display.caseFormat)
  } else if (display && 'numberFormat' in display) {
    // A number format is provable only against a bounded integer target text;
    // anything else refuses rather than being trusted as the formatted string.
    if (!/^[0-9]{1,6}$/.test(derived)) {
      throw new Error('Word story field REF number format requires a numeric bookmark target')
    }
    expected = formatWordPageNumber(Number(derived), display.numberFormat)
  }
  if (expected !== cached) {
    throw new Error('Word story field reference cache does not match the captured bookmark text')
  }
  const star = display ? ` \\* ${'caseFormat' in display ? display.caseFormat : display.numberFormat}` : ''
  return { level: 'derived', derivation: 'reference', evidence: `bookmark:${target}${star}`, pageNumbersUnverified: false }
}

/** Verify the measured-layout payload is bound to this exact document state. */
function verifyMeasuredLayoutBinding(measured: WordMeasuredLayout, context: DerivationContext): void {
  if (measured.revision !== context.currentRevision) {
    throw new Error('Word measured layout revision does not match the trusted live revision')
  }
  if (measured.sourceGeometryDigest !== wordStoryFieldGeometryDigest(context.input.sourceBytes)) {
    throw new Error('Word measured layout payload does not match the captured source geometry')
  }
}

/**
 * TOC: the cached value must project exactly the captured heading labels. A
 * tab-separated page-number column is verified against the measured layout
 * payload when one is present (full independent verification); without it the
 * refresh stays honest and reports `pageNumbersUnverified: true`.
 */
function recalculationProof(field: WordField, cached: string, context: DerivationContext): WordStoryFieldCacheProof {
  if (field.kind !== 'toc') throw new Error('Word story field recalculation derivation requires a TOC field')
  const toc = parseTocInstruction(field.instruction)
  const entries = deriveTocEntries(context.sourceParts, tocHeadingSelection(toc))
  if (!entries.length) throw new Error('Word story field TOC cache has no captured headings to derive from')
  const labels = entries.map(entry => entry.label)
  const measured = context.input.measuredLayout
  const projection: WordTocProjectionOptions = {
    separator: toc.separator, pageNumbers: toc.pageNumbers, omitLevels: toc.omitLevels ?? null
  }
  if (!toc.pageNumbers) {
    // `\n` omits the page column entirely, so the cache is a pure structural
    // projection: the heading labels and nothing else. A supplied measurement
    // is still bound to this exact document state, but it cannot add a column.
    if (measured) verifyMeasuredLayoutBinding(measured, context)
    const { pageNumbersUnverified } = verifyTocStructuredProjection(cached, entries, projection)
    return { level: 'derived', derivation: 'recalculation',
      evidence: `headings:${labels.length} page-numbers:omitted`, pageNumbersUnverified }
  }
  if (measured && cached !== labels.join('')) {
    verifyMeasuredLayoutBinding(measured, context)
    verifyTocStructuredPageNumbers(cached, entries, measured.tocPages, projection)
    return { level: 'derived', derivation: 'recalculation',
      evidence: `headings:${labels.length} toc-pages:${measured.tocPages.length}`, pageNumbersUnverified: false }
  }
  const { pageNumbersUnverified } = verifyTocStructuredProjection(cached, entries, projection)
  if (!pageNumbersUnverified) {
    return { level: 'derived', derivation: 'recalculation', evidence: `headings:${labels.length}`,
      pageNumbersUnverified: false }
  }
  if (!measured) {
    return { level: 'derived', derivation: 'recalculation', evidence: `headings:${labels.length}`,
      pageNumbersUnverified: true }
  }
  verifyMeasuredLayoutBinding(measured, context)
  verifyTocStructuredPageNumbers(cached, entries, measured.tocPages, projection)
  return { level: 'derived', derivation: 'recalculation',
    evidence: `headings:${labels.length} toc-pages:${measured.tocPages.length}`, pageNumbersUnverified: false }
}

/** PAGE/NUMPAGES: the value must come from the parent-measured layout payload. */
function layoutProof(field: WordField, cached: string, context: DerivationContext): WordStoryFieldCacheProof {
  if (!storyFieldCacheRequiresTrustedLayout(field)) {
    throw new Error('Word story field layout derivation requires a PAGE/NUMPAGES field')
  }
  const layout = context.input.layout
  const measured = context.input.measuredLayout
  if (!layout && !measured) {
    throw new Error('Word story field PAGE/NUMPAGES cache requires a trusted layout payload or the manual operation')
  }
  const geometryDigest = wordStoryFieldGeometryDigest(context.input.sourceBytes)
  let expected: string | null = null
  let revision: string | null = null
  let raw: number | null = null
  if (measured) {
    verifyMeasuredLayoutBinding(measured, context)
    const entry = measured.fields.find(item => item.fieldId === field.id)
    if (!entry) throw new Error('Word measured layout payload has no measurement for this field')
    expected = entry.cached
    revision = measured.revision
    raw = entry.page ?? null
  }
  if (layout) {
    if (layout.revision !== context.currentRevision) {
      throw new Error('Word trusted layout revision does not match the trusted live revision')
    }
    if (layout.sourceGeometryDigest !== geometryDigest) {
      throw new Error('Word trusted layout payload does not match the captured source geometry')
    }
    const entry = layout.fields.find(item => item.fieldId === field.id)
    if (!entry) throw new Error('Word trusted layout payload has no measurement for this field')
    // Two payloads must never disagree about one field; a conflict refuses.
    if (expected !== null && entry.cached !== expected) {
      throw new Error('Word layout payloads conflict on the measured value of this field')
    }
    expected = entry.cached
    revision = layout.revision
  }
  if (expected === null || revision === null) throw new Error('Word layout measurement is unavailable')
  // A field's own `\*` number-format switch overrides the section display
  // format. It is provable only against the raw measured number, so a payload
  // that omits it (or that already carries a chapter-composite prefix) refuses
  // rather than being trusted as the formatted string.
  const fieldFormat = parseFieldNumberFormat(field.instruction)
  if (fieldFormat !== null) {
    // A chapter-composite page prefix is not re-derivable from the raw number,
    // so a format switch on such a section refuses instead of publishing a
    // label that silently drops the captured chapter.
    const sections = (context.input.baselineModel.attrs as Record<string, any> | undefined)?.wordSections
    const scope = context.operation.scope
    if (field.kind === 'page' && isWordSections(sections) &&
      sections.sections.some((section, index) => section.pageNumberingChapter &&
        effectiveStorySlots(sections, index).some(slot =>
          slot.kind === scope.kind && slot.variant === scope.variant && slot.target === scope.partName))) {
      throw new Error('Word field number-format switches are not modeled on chapter-composite pages')
    }
    if (raw === null) throw new Error('Word measured layout payload has no raw number for a format-switched field')
    if (formatWordPageNumber(raw, fieldFormat) !== expected) {
      throw new Error('Word measured field value does not match the field number-format switch')
    }
  }
  if (expected !== cached) {
    throw new Error('Word story field cache does not match the trusted layout measurement')
  }
  return { level: 'trusted-layout', derivation: 'layout', evidence: `layout:${revision}`,
    revision, sourceGeometryDigest: geometryDigest }
}

// ─── Bookmark derivation ───

const SCANNABLE_PART = /^word\/[A-Za-z0-9_.-]+\.xml$/

/**
 * Concatenated `w:t` text of the single bookmark named `target` across the
 * package's XML parts. Exactly one occurrence must exist and the region must
 * be plain runs: nested bookmarks are tracked, and instruction-bearing or
 * drawing content refuses as unmodeled rather than being flattened.
 */
export function deriveBookmarkText(parts: readonly OoxmlZipPart[], target: string): string {
  if (typeof target !== 'string' || !/^[A-Za-z_][A-Za-z0-9_]{0,39}$/.test(target)) {
    throw new Error('Invalid Word bookmark target')
  }
  const scannable = parts.filter(part => SCANNABLE_PART.test(part.name))
  if (scannable.length > MAX_SCANNED_PARTS) throw new Error('Word bookmark part scan budget exceeded')
  const found: string[] = []
  for (const part of scannable) {
    const xml = part.data.toString('utf8')
    const starts = find(parseXml(xml).children.find(node => node.type === 'tag')!, 'w:bookmarkStart')
      .filter(node => attribute(node, 'name') === target)
    if (!starts.length) continue
    if (starts.length > 1) throw new Error('Word bookmark target is ambiguous in the captured package')
    found.push(extractBookmarkText(xml, attribute(starts[0], 'id')))
  }
  if (found.length !== 1) {
    throw new Error(found.length ? 'Word bookmark target is ambiguous in the captured package'
      : 'Word bookmark target is not present in the captured package')
  }
  if (!found[0].length) throw new Error('Word bookmark target text is empty')
  if (found[0].length > MAX_DERIVED_CACHE) throw new Error('Word bookmark target text exceeds the derivation budget')
  return found[0]
}

const UNMODELED_REGION = ['w:instrText', 'w:fldSimple', 'w:fldChar', 'w:object', 'w:pict', 'w:drawing']

function extractBookmarkText(xml: string, id: string | undefined): string {
  if (id === undefined) throw new Error('Word bookmark target has no identity')
  let capturing = false
  let depth = 0
  let done = false
  let out = ''
  const walk = (node: XmlNode): void => {
    if (done) return
    const tag = name(node)
    if (tag === 'w:bookmarkStart') {
      if (capturing) depth++
      else if (attribute(node, 'id') === id) { capturing = true; depth = 0 }
      return
    }
    if (tag === 'w:bookmarkEnd') {
      if (!capturing) return
      if (depth > 0) { depth--; return }
      if (attribute(node, 'id') !== id) throw new Error('Word bookmark region is malformed')
      capturing = false
      done = true
      return
    }
    if (capturing) {
      if (UNMODELED_REGION.includes(tag)) {
        throw new Error('Word bookmark region carries unmodeled content')
      }
      if (tag === 'w:t') { out += text(node); return }
    }
    for (const child of children(node)) walk(child)
  }
  walk(parseXml(xml).children.find(node => node.type === 'tag')!)
  if (capturing) throw new Error('Word bookmark region is unterminated')
  return out
}

// ─── TOC derivation ───

/** Bounded, non-executable TOC instruction projection. */
export interface WordTocInstruction {
  /** First heading level included (1-9). */
  from: number
  /** Last heading level included (from-9). */
  to: number
  /** `\n`: Word omits the page-number column from the cached result. */
  pageNumbers: boolean
  /** `\n a-b`: page numbers are omitted only for entries inside this level window. */
  omitLevels?: { from: number; to: number }
  /** Entry/page separator; Word's default is a tab (`\p "sep"` overrides). */
  separator: string
  /** `\t "Style,level,…"`: custom style→level mappings, collected in addition to the window. */
  styleMappings?: Array<{ style: string; level: number }>
  /** `\b Name`: entry collection is restricted to the bookmark's captured body span. */
  scopeBookmark?: string
  preserveTabs?: true
  preserveLineBreaks?: true
}

/**
 * Bounded TOC switch parser. Supported switches: `\o "a-b"` (heading-level
 * window), `\h` (hyperlinked entries — the cached region is structured, so a
 * bounded refresh still refuses it), `\z`/`\u` (Word display flags that do not
 * change the cached text), `\n` (omit page numbers; optionally ranged,
 * `\n a-b`, omitting only that level window's page columns), `\p "sep"`
 * (bounded entry/page separator), `\t "Style,level,…"` (custom style→level
 * mappings), `\b Name` (bookmark-scoped entry collection), `\w`/`\x`
 * (preserve entry tabs/line breaks) and one text-neutral formatting modifier
 * (`\* MERGEFORMAT`/`CHARFORMAT`). Every other
 * switch — `\l`, `\d`, `\s`, `\f`, `\a`, `\c`, `\e`, numeric pictures — is
 * unmodeled and refuses; the instruction is never interpreted beyond these
 * structural projections.
 */
export function parseTocInstruction(instruction: string): WordTocInstruction {
  if (typeof instruction !== 'string') throw new Error('Unmodeled Word TOC heading-selection instruction')
  const head = /^\s*TOC\b([\s\S]*)$/i.exec(instruction)
  if (!head) throw new Error('Unmodeled Word TOC heading-selection instruction')
  let rest = head[1]
  let from = 1, to = 9, pageNumbers = true, separator = '\t'
  let omitLevels: { from: number; to: number } | undefined
  let styleMappings: Array<{ style: string; level: number }> | undefined
  let scopeBookmark: string | undefined
  let preserveTabs: true | undefined, preserveLineBreaks: true | undefined
  let sawLevels = false, sawSeparator = false, sawOmission = false, sawMappings = false, sawScope = false, sawFormat = false
  while (rest.trim().length) {
    rest = rest.replace(/^\s+/, '')
    const switchMatch = /^\\([a-zA-Z*])/.exec(rest)
    if (!switchMatch) throw new Error('Unmodeled Word TOC heading-selection instruction')
    const token = switchMatch[1]
    rest = rest.slice(switchMatch[0].length)
    const argument = /^\s*"([^"]*)"/.exec(rest)
    if (token === 'o') {
      if (sawLevels || !argument || !/^[1-9]-[1-9]$/.test(argument[1])) {
        throw new Error('Unmodeled Word TOC heading-selection instruction')
      }
      from = Number(argument[1][0]); to = Number(argument[1][2]); sawLevels = true
      if (from > to) throw new Error('Word TOC instruction carries an invalid level window')
      rest = rest.slice(argument[0].length)
    } else if (token === 'p') {
      // Word's separator is a bounded literal; controls, quotes and an empty
      // separator are refused rather than projected as an invented glyph.
      if (sawSeparator || !argument || !argument[1].length || argument[1].length > 8 ||
        /[\u0000-\u001F\u007F"]/.test(argument[1])) {
        throw new Error('Unmodeled Word TOC entry separator switch')
      }
      separator = argument[1]; sawSeparator = true
      rest = rest.slice(argument[0].length)
    } else if (token === 'n') {
      if (sawOmission) throw new Error('Unmodeled Word TOC heading-selection instruction')
      sawOmission = true
      if (argument) {
        // Quoted range form `\n "a-b"`.
        if (!/^[1-9]-[1-9]$/.test(argument[1])) throw new Error('Unmodeled Word TOC page omission window')
        omitLevels = { from: Number(argument[1][0]), to: Number(argument[1][2]) }
        rest = rest.slice(argument[0].length)
      } else {
        // Word writes the range unquoted: `\n a-b`. No argument omits the
        // page column entirely.
        const range = /^\s*([1-9])-([1-9])(?![0-9-])/.exec(rest)
        if (range) {
          omitLevels = { from: Number(range[1]), to: Number(range[2]) }
          rest = rest.slice(range[0].length)
        } else {
          pageNumbers = false
        }
      }
      if (omitLevels && (omitLevels.from > omitLevels.to || (pageNumbers === false))) {
        throw new Error('Word TOC instruction carries an invalid page omission window')
      }
    } else if (token === 't') {
      if (sawMappings || !argument || !argument[1].length) {
        throw new Error('Unmodeled Word TOC style mapping switch')
      }
      const pieces = argument[1].split(',')
      if (pieces.length % 2 || pieces.length / 2 > 32) throw new Error('Unmodeled Word TOC style mapping switch')
      styleMappings = []
      for (let index = 0; index < pieces.length; index += 2) {
        const level = pieces[index + 1]
        if (!isWordStoryTocStyleName(pieces[index]) || !/^[1-9]$/.test(level)) {
          throw new Error('Unmodeled Word TOC style mapping switch')
        }
        styleMappings.push({ style: pieces[index], level: Number(level) })
      }
      if (!isWordStoryTocStyleMappings(styleMappings)) throw new Error('Unmodeled Word TOC style mapping switch')
      sawMappings = true
      rest = rest.slice(argument[0].length)
    } else if (token === 'b') {
      if (sawScope) throw new Error('Unmodeled Word TOC scope switch')
      sawScope = true
      const quoted = argument && /^[A-Za-z_][A-Za-z0-9_]{0,39}$/.test(argument[1]) ? argument : null
      const bare = quoted ? null : /^\s*([A-Za-z_][A-Za-z0-9_]{0,39})(?![A-Za-z0-9_])/.exec(rest)
      if (!quoted && !bare) throw new Error('Unmodeled Word TOC scope switch')
      scopeBookmark = quoted ? quoted[1] : bare![1]
      rest = rest.slice((quoted ?? bare!)![0].length)
    } else if (token === '*') {
      const format = /^\s*(MERGEFORMAT|CHARFORMAT)(?=\s|$)/.exec(rest)
      if (sawFormat || !format) throw new Error('Unsupported Word TOC formatting switch')
      sawFormat = true
      rest = rest.slice(format[0].length)
    } else if (token === 'w' || token === 'x') {
      if (argument || (token === 'w' ? preserveTabs : preserveLineBreaks)) {
        throw new Error('Unmodeled Word TOC whitespace switch')
      }
      if (token === 'w') preserveTabs = true
      else preserveLineBreaks = true
    } else if (['h', 'z', 'u'].includes(token)) {
      if (argument) throw new Error('Unmodeled Word TOC heading-selection instruction')
    } else {
      throw new Error(`Unsupported Word TOC switch: \\${token}`)
    }
  }
  const result: WordTocInstruction = { from, to, pageNumbers, separator }
  if (omitLevels) result.omitLevels = omitLevels
  if (styleMappings) result.styleMappings = styleMappings
  if (scopeBookmark) result.scopeBookmark = scopeBookmark
  if (preserveTabs) result.preserveTabs = preserveTabs
  if (preserveLineBreaks) result.preserveLineBreaks = preserveLineBreaks
  return result
}

/** Heading-selection of a parsed TOC instruction for `sourceTocEntries`. */
export const tocHeadingSelection = (toc: WordTocInstruction): WordTocHeadingSelection => ({
  from: toc.from, to: toc.to,
  ...(toc.styleMappings ? { styleMappings: toc.styleMappings } : {}),
  ...(toc.scopeBookmark ? { scopeBookmark: toc.scopeBookmark } : {}),
  ...(toc.preserveTabs ? { preserveTabs: toc.preserveTabs } : {}),
  ...(toc.preserveLineBreaks ? { preserveLineBreaks: toc.preserveLineBreaks } : {})
})

export function parseTocLevels(instruction: string): { from: number; to: number } {
  const toc = parseTocInstruction(instruction)
  return { from: toc.from, to: toc.to }
}

/** Word `\*` number-format switches this editor can re-derive exactly. */
const FIELD_FORMAT_SWITCHES: Readonly<Record<string, WordPageNumberFormat>> = WORD_STORY_FIELD_NUMBER_FORMAT_MAP
/** `\*` switches that never change the display text; they are not formats. */
const FIELD_FORMAT_NO_OPS = ['MERGEFORMAT', 'CHARFORMAT']

/** Parse the complete bounded tail, never just fish recognized switches out
 * of an otherwise unmodeled instruction. Formatting modifiers do not change
 * text, but duplicate or conflicting modifiers still refuse. */
function displaySwitches(tail: string, allowHyperlink = false): string[] {
  const switches: string[] = []
  let hyperlink = false
  while (tail.trim()) {
    const link = /^\s*\\h(?=\s|$)/.exec(tail)
    if (link && allowHyperlink && !hyperlink) {
      hyperlink = true
      tail = tail.slice(link[0].length)
      continue
    }
    const match = /^\s*\\\*\s*([A-Za-z]+)(?=\s|$)/.exec(tail)
    if (!match) throw new Error('Unsupported Word field instruction switch or argument')
    if (switches.includes(match[1]) ||
      (FIELD_FORMAT_NO_OPS.includes(match[1]) && switches.some(token => FIELD_FORMAT_NO_OPS.includes(token)))) {
      throw new Error('Ambiguous Word field formatting switch')
    }
    switches.push(match[1])
    tail = tail.slice(match[0].length)
  }
  return switches
}

function parseReferenceInstruction(instruction: string): { target: string; switches: string[] } {
  if (typeof instruction !== 'string') throw new Error('Invalid Word field instruction')
  const bookmark = '[A-Za-z_][A-Za-z0-9_]{0,39}'
  const match = new RegExp(`^\\s*REF\\s+(?:"(${bookmark})"|(${bookmark}))(?=\\s|$)([\\s\\S]*)$`, 'i').exec(instruction)
  if (!match) throw new Error('Word story field REF instruction carries no bounded bookmark target')
  return { target: match[1] ?? match[2], switches: displaySwitches(match[3], true) }
}

/**
 * Bounded `\*` number-format switch of a field instruction (`PAGE \* ROMAN`).
 * Returns `null` for a field without a display-format switch (including the
 * common `\* MERGEFORMAT`/`\* CHARFORMAT`, optionally accompanying one
 * display format). Locale-dependent Ordinal/CardText/DollarText and unknown
 * formats refuse: the display value is never invented.
 */
export function parseFieldNumberFormat(instruction: string): WordPageNumberFormat | null {
  if (typeof instruction !== 'string') throw new Error('Invalid Word field instruction')
  const head = /^\s*(?:PAGE|NUMPAGES)\b([\s\S]*)$/i.exec(instruction)
  if (!head) throw new Error('Unsupported Word page-field instruction')
  const values = displaySwitches(head[1]).filter(token => !FIELD_FORMAT_NO_OPS.includes(token))
  if (values.length > 1) throw new Error('Ambiguous Word field number-format switch')
  if (!values.length) return null
  const value = values[0]
  const format = FIELD_FORMAT_SWITCHES[value]
  if (!format) throw new Error(`Unsupported Word field number-format switch: ${value}`)
  return format
}

/**
 * Heading labels of the captured document body inside the field's level
 * window, in document order. A heading is a paragraph whose `w:pStyle` is
 * `Heading<N>`/`heading <N>` or whose `w:outlineLvl` is `N-1`; a heading that
 * carries field or drawing content is unmodeled and refuses.
 */
export function deriveTocLabels(parts: readonly OoxmlZipPart[], levels: { from: number; to: number }): string[] {
  return sourceTocHeadings(parts, levels).map(heading => heading.label)
}

/** One TOC cache entry: the captured heading label and its effective level. */
export interface WordTocEntry {
  label: string
  level: number
}

/**
 * Entries of a structured TOC (`\o` window plus `\t` style mappings,
 * optionally `\b` bookmark-scoped), in document order, with each entry's
 * effective level so a ranged `\n a-b` omission is verifiable per entry.
 */
export function deriveTocEntries(parts: readonly OoxmlZipPart[], selection: WordTocHeadingSelection): WordTocEntry[] {
  return sourceTocEntries(parts, selection).map(heading => ({ label: heading.label, level: heading.level }))
}

/** Structural projection options of a TOC cache (from `parseTocInstruction`). */
export interface WordTocProjectionOptions {
  /** Entry/page separator; Word's default is a tab. */
  separator?: string
  /** false when the instruction's `\n` switch omits page numbers entirely. */
  pageNumbers?: boolean
  /** Level window whose entries omit the page column (`\n a-b`). */
  omitLevels?: { from: number; to: number } | null
}

/**
 * Verify that `cached` projects exactly the heading labels in order: each
 * label must appear, optionally followed by the entry/page separator and
 * digits (the page-number column, which is NOT verified here and is reported
 * as such). Anything left over — extra text, a reordered or missing label —
 * refuses. With `pageNumbers: false` (`\n`) a page column is itself unmodeled
 * and refuses.
 */
export function verifyTocProjection(cached: string, labels: readonly string[],
  options?: WordTocProjectionOptions): { pageNumbersUnverified: boolean } {
  return verifyTocStructuredProjection(cached, labels.map(label => ({ label, level: null })), options)
}

/** True when the entry's cache line carries a page column under `options`. */
const tocEntryNeedsPageColumn = (entry: WordTocStructuredEntry, options?: WordTocProjectionOptions): boolean => {
  if (options?.pageNumbers === false) return false
  const omit = options?.omitLevels
  return !(omit && entry.level !== null && entry.level >= omit.from && entry.level <= omit.to)
}

/** A TOC entry whose level is known (structured derivation) or unknown (null: legacy label-only callers). */
export interface WordTocStructuredEntry { label: string; level: number | null }

/**
 * Structured form of `verifyTocProjection`: each entry carries its effective
 * level, so a ranged `\n a-b` omission is verified per entry — an omitted
 * entry must NOT carry a separator+page column and every other entry's
 * optional column is reported as unverified digits. Entries may be separated
 * by a single newline (a multi-line `w:br`-mirrored cache), which is consumed
 * between entries; anything else left over refuses.
 */
export function verifyTocStructuredProjection(cached: string, entries: readonly WordTocStructuredEntry[],
  options?: WordTocProjectionOptions): { pageNumbersUnverified: boolean } {
  if (cached.length > MAX_DERIVED_CACHE) throw new Error('Word TOC cache exceeds the derivation budget')
  const separator = options?.separator ?? '\t'
  let cursor = 0
  let pageNumbersUnverified = false
  let ordinal = 0
  for (const entry of entries) {
    if (!entry.label) continue
    ordinal++
    // A multi-line cache separates entries with one modeled newline (`w:br`).
    if (ordinal > 1 && cached[cursor] === '\n') cursor++
    if (!cached.startsWith(entry.label, cursor)) {
      throw new Error('Word TOC cache does not match the captured heading labels')
    }
    cursor += entry.label.length
    if (cached.startsWith(separator, cursor)) {
      if (!tocEntryNeedsPageColumn(entry, options)) {
        throw new Error('Word TOC cache carries page numbers but the instruction omits them')
      }
      let index = cursor + separator.length
      let digits = 0
      while (index < cached.length && cached[index] >= '0' && cached[index] <= '9') { index++; digits++ }
      if (digits) { pageNumbersUnverified = true; cursor = index }
    }
  }
  if (cursor !== cached.length) {
    throw new Error('Word TOC cache does not match the captured heading labels')
  }
  return { pageNumbersUnverified }
}

/**
 * Independent verification of a TOC cache's page-number column against the
 * measured layout payload: `pages` must resolve every heading ordinal
 * 1..labels.length exactly once, and each label's separator-delimited page
 * column must equal the measured page (formatted projection). A payload that
 * covers a different heading set, a missing column, or any mismatch refuses —
 * the proof never degrades silently back to "unverified" once a measurement
 * was supplied. A page-number-less TOC (`\n`) has no column to verify, so the
 * structural projection alone decides and the payload is not required.
 */
export function verifyTocPageNumbers(
  cached: string, labels: readonly string[], pages: readonly { heading: number; page: number; displayNumber?: string; level?: number }[],
  options?: WordTocProjectionOptions
): void {
  verifyTocStructuredPageNumbers(cached, labels.map(label => ({ label, level: null })), pages, options)
}

/**
 * Structured form of `verifyTocPageNumbers`. The measured payload must cover
 * exactly the captured entries (heading ordinals 1..n, once each); when a
 * payload entry carries a `level` it must equal the derived entry level, so a
 * payload measured against a different selection refuses. Only entries whose
 * level is outside a ranged `\n a-b` omission must carry a separator+page
 * column matching the measured display label; omitted entries must not carry
 * one. Entries may be separated by one newline (a multi-line cache). The
 * proof never degrades silently back to "unverified" once a measurement was
 * supplied.
 */
export function verifyTocStructuredPageNumbers(
  cached: string, entries: readonly WordTocStructuredEntry[],
  pages: readonly { heading: number; page: number; displayNumber?: string; level?: number }[],
  options?: WordTocProjectionOptions
): void {
  const separator = options?.separator ?? '\t'
  if (options?.pageNumbers === false) {
    verifyTocStructuredProjection(cached, entries, options)
    return
  }
  if (!Array.isArray(pages) || pages.length > WORD_MEASURED_LAYOUT_MAX_TOC_PAGES) {
    throw new Error('Invalid Word measured TOC pages')
  }
  const labeled = entries.filter(entry => entry.label)
  const measured = new Map<number, string>()
  for (const entry of pages) {
    if (!entry || !Number.isInteger(entry.heading) || entry.heading < 1 || entry.heading > labeled.length ||
        !Number.isInteger(entry.page) || entry.page < 0 || entry.page > 1_000_000 || measured.has(entry.heading)) {
      throw new Error('Invalid Word measured TOC pages')
    }
    const derivedLevel = labeled[entry.heading - 1].level
    if (entry.level !== undefined && derivedLevel !== null && entry.level !== derivedLevel) {
      throw new Error('Word measured TOC page level does not match the captured heading selection')
    }
    const display = entry.displayNumber ?? String(entry.page)
    if (!display.length || display.length > 72 || /[\u0000-\u001F\u007F]/.test(display)) throw new Error('Invalid Word measured TOC display label')
    measured.set(entry.heading, display)
  }
  if (measured.size !== labeled.length) {
    throw new Error('Word measured TOC pages do not cover the captured headings')
  }
  let cursor = 0
  let ordinal = 0
  for (const entry of entries) {
    if (!entry.label) continue
    ordinal++
    // A multi-line cache separates entries with one modeled newline (`w:br`).
    if (ordinal > 1 && cached[cursor] === '\n') cursor++
    if (!cached.startsWith(entry.label, cursor)) {
      throw new Error('Word TOC cache does not match the captured heading labels')
    }
    cursor += entry.label.length
    if (!tocEntryNeedsPageColumn(entry, options)) {
      if (cached.startsWith(separator, cursor)) {
        throw new Error('Word TOC cache carries page numbers but the instruction omits them')
      }
      continue
    }
    if (!cached.startsWith(separator, cursor)) {
      throw new Error('Word TOC cache page column does not match the measured layout')
    }
    const display = measured.get(ordinal)!
    if (!cached.startsWith(display, cursor + separator.length)) {
      throw new Error('Word TOC cache page number does not match the measured layout')
    }
    cursor += separator.length + display.length
  }
  if (cursor !== cached.length) {
    throw new Error('Word TOC cache does not match the captured heading labels')
  }
}

// ─── Candidate model construction ───

const stripNodeIds = (value: unknown): unknown => {
  if (value === null || typeof value !== 'object') return value
  if (Array.isArray(value)) return value.map(stripNodeIds)
  const out: Record<string, unknown> = {}
  for (const [key, entry] of Object.entries(value as Record<string, unknown>)) {
    if (key === 'blockId') continue
    out[key] = stripNodeIds(entry)
  }
  return out
}

const CATALOG_ATTRS = ['wordStories', 'wordAnnotations', 'wordFields', 'wordStoryFields'] as const

/**
 * The body must be untouched by a story-field edit: identical modulo node
 * identities and the catalog attrs, with baseline identities restored so
 * downstream consumers keep their stable ids.
 */
function alignContent(
  baselineModel: Record<string, unknown>, candidateModel: Record<string, unknown>
): Array<Record<string, unknown>> {
  const strip = (model: Record<string, unknown>): unknown => {
    const attrs = Object.fromEntries(Object.entries((model.attrs ?? {}) as Record<string, unknown>)
      .filter(([key, value]) => value !== null && !(CATALOG_ATTRS as readonly string[]).includes(key)))
    return stripNodeIds({ ...model, attrs })
  }
  if (stableStringify(strip(baselineModel)) !== stableStringify(strip(candidateModel))) {
    throw new Error('Word story field preparation changed the document body')
  }
  const baselineContent = (baselineModel.content ?? []) as Array<Record<string, unknown>>
  const candidateContent = (candidateModel.content ?? []) as Array<Record<string, unknown>>
  if (baselineContent.length !== candidateContent.length) {
    throw new Error('Word story field preparation changed the body block count')
  }
  return candidateContent.map((node, index) => copyIds(baselineContent[index], node))
}

function copyIds(baseline: Record<string, unknown>, candidate: Record<string, unknown>): Record<string, unknown> {
  if (baseline.type !== candidate.type) throw new Error('Word story field preparation changed the body structure')
  const out: Record<string, unknown> = { ...candidate }
  const baselineId = (baseline.attrs as Record<string, unknown> | undefined)?.blockId
  if (baselineId !== undefined || candidate.attrs) {
    const nextAttrs: Record<string, unknown> = { ...(candidate.attrs as Record<string, unknown> | undefined) }
    if (typeof baselineId === 'string') nextAttrs.blockId = baselineId
    out.attrs = nextAttrs
  }
  const baselineChildren = (baseline.content ?? []) as Array<Record<string, unknown>>
  const candidateChildren = (candidate.content ?? []) as Array<Record<string, unknown>>
  if (baselineChildren.length !== candidateChildren.length) {
    throw new Error('Word story field preparation changed the body structure')
  }
  if (candidateChildren.length) {
    out.content = candidateChildren.map((child, index) => copyIds(baselineChildren[index], child))
  }
  return out
}

/** Root attrs: derived metadata must be unchanged; catalogs come from the baseline + merge. */
function buildAttrs(
  baselineModel: Record<string, unknown>, candidateModel: Record<string, unknown>, stories: WordStories | undefined
): Record<string, unknown> {
  const baselineAttrs = (baselineModel.attrs ?? {}) as Record<string, unknown>
  const idMap = new Map<string, string>()
  const pair = (before: Record<string, unknown>, after: Record<string, unknown>): void => {
    const beforeId = (before.attrs as Record<string, unknown> | undefined)?.blockId
    const afterId = (after.attrs as Record<string, unknown> | undefined)?.blockId
    if (typeof beforeId === 'string' && typeof afterId === 'string') idMap.set(afterId, beforeId)
    const previous = (before.content ?? []) as Array<Record<string, unknown>>
    const fresh = (after.content ?? []) as Array<Record<string, unknown>>
    if (previous.length !== fresh.length) throw new Error('Word story field preparation changed body identity coverage')
    fresh.forEach((child, index) => pair(previous[index], child))
  }
  pair(baselineModel, candidateModel)
  const rebind = (value: unknown): unknown => {
    if (Array.isArray(value)) return value.map(rebind)
    if (!value || typeof value !== 'object') return value
    return Object.fromEntries(Object.entries(value).map(([key, entry]) =>
      [key, key === 'blockId' && typeof entry === 'string' ? idMap.get(entry) ?? entry : rebind(entry)]))
  }
  const candidateAttrs = rebind(candidateModel.attrs ?? {}) as Record<string, unknown>
  for (const key of ['wordPageLayout', 'wordSections', 'wordStyles', 'wordBodyTabDefaults', 'wordBodyTabDecimalProfile', 'wordNotes'] as const) {
    if (stableStringify(baselineAttrs[key] ?? null) !== stableStringify(candidateAttrs[key] ?? null)) {
      throw new Error(`Word story field preparation changed root metadata: ${key}`)
    }
  }
  for (const key of ['wordAnnotations', 'wordFields'] as const) {
    if (stableStringify(baselineAttrs[key] ?? null) !== stableStringify(candidateAttrs[key] ?? null)) {
      throw new Error(`Word story field preparation changed the body catalog: ${key}`)
    }
  }
  const attrs: Record<string, unknown> = { ...candidateAttrs }
  delete attrs.wordStories
  if (stories) attrs.wordStories = stories
  return attrs
}

/**
 * Story bindings advance checksums only. Captured bindings keep their identity
 * and order; an editable model may legitimately become source-preserved when
 * the edit introduces a field the plain model cannot represent.
 */
function mergeStoryBindings(baseline: WordStories | undefined, candidate: WordStories | undefined): WordStories | undefined {
  if (!baseline && !candidate) return undefined
  if (!baseline || !candidate || baseline.version !== candidate.version ||
      baseline.evenAndOddHeaders !== candidate.evenAndOddHeaders ||
      baseline.stories.length !== candidate.stories.length) {
    throw new Error('Word story bindings changed during story field preparation')
  }
  const stories: WordStory[] = baseline.stories.map((story, index) => {
    const fresh = candidate.stories[index]
    if (!story.partName) {
      if (stableStringify(story) !== stableStringify(fresh)) {
        throw new Error('Authored Word story binding changed during story field preparation')
      }
      return structuredClone(story)
    }
    if (fresh.partName !== story.partName || fresh.kind !== story.kind || fresh.variant !== story.variant ||
        fresh.relationshipId !== story.relationshipId) {
      throw new Error('Word story identity changed during story field preparation')
    }
    if (!fresh.checksum || !/^sha256:[a-f0-9]{64}$/.test(fresh.checksum)) {
      throw new Error('Word story checksum is unavailable after story field preparation')
    }
    if (story.model === null) {
      if (fresh.model !== null) throw new Error('Preserved Word story gained a model during story field preparation')
      return { ...fresh }
    }
    if (fresh.model === null) return { ...fresh }
    if (stableStringify(stripNodeIds(canonicalModelJSON(story.model))) !== stableStringify(stripNodeIds(canonicalModelJSON(fresh.model)))) {
      throw new Error('Word story model changed during story field preparation')
    }
    const beforeParagraphs = (story.model.content ?? []) as Array<Record<string, unknown>>
    const afterParagraphs = (fresh.model.content ?? []) as Array<Record<string, unknown>>
    if (beforeParagraphs.length !== afterParagraphs.length) {
      throw new Error('Word story model structure changed during story field preparation')
    }
    return { ...fresh, model: { ...fresh.model,
      content: afterParagraphs.map((paragraph, position) => copyIds(beforeParagraphs[position], paragraph)) } }
  })
  return { ...candidate, stories }
}

/** Story parts whose editable model became source-preserved. */
function storiesChangedToPreserved(baseline: WordStories | undefined, candidate: WordStories | undefined): string[] {
  if (!baseline || !candidate) return []
  return baseline.stories.flatMap((story, index) => {
    const fresh = candidate.stories[index]
    return story.model !== null && fresh && fresh.model === null && fresh.partName ? [fresh.partName] : []
  })
}

/** Re-import the derived field catalog of every captured story part. */
function deriveStoryFields(
  parts: readonly OoxmlZipPart[], stories: WordStories | undefined, baselines: readonly WordStoryFieldBaseline[]
): WordStoryFieldBaseline[] {
  const result: WordStoryFieldBaseline[] = []
  for (const story of stories?.stories ?? []) {
    if (!story.partName || !story.relationshipId) continue
    const part = parts.find(entry => entry.name === story.partName)
    if (!part) throw new Error(`Word story part missing after preparation: ${story.partName}`)
    const scope: WordStoryFieldScope = { scope: 'story', kind: story.kind, variant: story.variant, partName: story.partName }
    const known = baselines.find(entry => entry.scope.kind === scope.kind &&
      entry.scope.variant === scope.variant && entry.scope.partName === scope.partName)
    const count = countStoryBlocks(part.data)
    const blockIds = known ? checkStoryBlockIds(known.blockIds, count)
      : Array.from({ length: count }, (_, index) => `story-block-${index + 1}`)
    result.push({ scope, blockIds, fields: importWordStoryFields(part.data.toString('utf8'), blockIds) })
  }
  return result
}

export { WORD_STORY_FIELD_OPERATION_FORMAT, WORD_STORY_FIELD_OPERATION_VERSION }
