/**
 * Typed domain requests for reviewed native OOXML mutations.
 *
 * These contracts describe WHAT the caller wants (plain JSON, no raw package
 * bytes, no filesystem paths as authority). The main process owns the pinned
 * physical source, the accepted canonical model, the nonce/sequence journal
 * and the staged candidate bytes; renderer or tool callers only ever see the
 * result hashes. Every request is prepared against the exact accepted model
 * and verified source bytes, reviewed through the native canonical review
 * queue, and only then staged internally for a save to a NEW filename — the
 * original package is never mutated in place.
 */
import { isWordCatalogOperation, type WordCatalogOperation } from './ooxml-annotations'
import { isWordStyleEditPlan, type WordStyleEditOp } from './ooxml-style-edit'
import { isWordSections, type WordSections } from './ooxml-sections'
import type { WordStory } from './word-stories'
import { isWordStyleAuthoringPlan, type WordStyleAuthoringOp } from './ooxml-style-authoring'
import { isWordStoryFieldOperation, type WordStoryFieldOperation } from './word-story-fields'
import { isWordRichStoryOperation, type WordRichStoryOperation } from './word-story-rich-request'

export const OOXML_MUTATION_REQUEST_VERSION = 1

export type OoxmlMutationDomain = 'annotation' | 'section' | 'style' | 'styleAuthoring' | 'storyField' | 'storyRich'

/** Placement of a new story draft into the TARGET section catalog. */
export interface OoxmlStoryPlacementRequest {
  section: number
  kind: 'header' | 'footer'
  variant: 'default' | 'first' | 'even'
}

export interface OoxmlStoryDraftRequest {
  draftId: string
  /** Unbound story draft (no partName/relationshipId/checksum); blank models suppress. */
  story: WordStory
  placements: OoxmlStoryPlacementRequest[]
}

export interface OoxmlStructuralIntentsRequest {
  sections?: WordSections
  dropCarrierBlockIds?: string[]
  newStories?: OoxmlStoryDraftRequest[]
  activateEvenStories?: boolean
}

export type OoxmlMutationDomainRequest =
  | { version: typeof OOXML_MUTATION_REQUEST_VERSION; domain: 'annotation'; operation: WordCatalogOperation }
  | { version: typeof OOXML_MUTATION_REQUEST_VERSION; domain: 'section'; intents: OoxmlStructuralIntentsRequest }
  | { version: typeof OOXML_MUTATION_REQUEST_VERSION; domain: 'style'; ops: WordStyleEditOp[] }
  | { version: typeof OOXML_MUTATION_REQUEST_VERSION; domain: 'styleAuthoring'; ops: WordStyleAuthoringOp[] }
  | { version: typeof OOXML_MUTATION_REQUEST_VERSION; domain: 'storyField'; operation: WordStoryFieldOperation }
  | { version: typeof OOXML_MUTATION_REQUEST_VERSION; domain: 'storyRich'; operation: WordRichStoryOperation }

const SAFE_ID = /^[a-zA-Z0-9_-]{1,128}$/

const isStoryDraft = (value: unknown): value is OoxmlStoryDraftRequest => {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false
  const draft = value as Record<string, unknown>
  if (!SAFE_ID.test(String(draft.draftId))) return false
  const story = draft.story as Record<string, unknown> | undefined
  if (!story || typeof story !== 'object' || Array.isArray(story)) return false
  if (!['header', 'footer'].includes(String(story.kind)) ||
      !['default', 'first', 'even'].includes(String(story.variant))) return false
  // Drafts must be unbound; the main process allocates every binding.
  if (story.partName !== undefined || story.relationshipId !== undefined || story.checksum !== undefined) return false
  if (!story.model || typeof story.model !== 'object' || Array.isArray(story.model)) return false
  if (!Array.isArray(draft.placements) || !draft.placements.length || draft.placements.length > 256) return false
  return draft.placements.every((placement: unknown) => {
    if (!placement || typeof placement !== 'object' || Array.isArray(placement)) return false
    const slot = placement as Record<string, unknown>
    return Number.isInteger(slot.section) && (slot.section as number) >= 0 &&
      ['header', 'footer'].includes(String(slot.kind)) &&
      ['default', 'first', 'even'].includes(String(slot.variant))
  })
}

const isStructuralIntents = (value: unknown): value is OoxmlStructuralIntentsRequest => {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false
  const intents = value as Record<string, unknown>
  if (Object.keys(intents).some(key => !['sections', 'dropCarrierBlockIds', 'newStories', 'activateEvenStories'].includes(key))) return false
  if (intents.sections !== undefined && !isWordSections(intents.sections)) return false
  if (intents.dropCarrierBlockIds !== undefined &&
      (!Array.isArray(intents.dropCarrierBlockIds) || intents.dropCarrierBlockIds.length > 100000 ||
       !intents.dropCarrierBlockIds.every(id => SAFE_ID.test(String(id))))) return false
  if (intents.newStories !== undefined &&
      (!Array.isArray(intents.newStories) || intents.newStories.length > 32 ||
       !intents.newStories.every(isStoryDraft))) return false
  if (intents.activateEvenStories !== undefined && intents.activateEvenStories !== true) return false
  return true
}

/** Fail-closed structural validation of a typed OOXML mutation request. */
export const isOoxmlMutationDomainRequest = (value: unknown): value is OoxmlMutationDomainRequest => {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false
  const request = value as Record<string, unknown>
  if (request.version !== OOXML_MUTATION_REQUEST_VERSION) return false
  switch (request.domain) {
    case 'annotation':
      return Object.keys(request).every(key => ['version', 'domain', 'operation'].includes(key)) &&
        isWordCatalogOperation(request.operation)
    case 'section':
      return Object.keys(request).every(key => ['version', 'domain', 'intents'].includes(key)) &&
        isStructuralIntents(request.intents)
    case 'style':
      return Object.keys(request).every(key => ['version', 'domain', 'ops'].includes(key)) &&
        Array.isArray(request.ops) && request.ops.length > 0 &&
        // Reuse the plan validator's per-op fail-closed checks.
        isWordStyleEditPlan({ version: 1, checksum: 'sha256:' + '0'.repeat(64), ops: request.ops })
    case 'styleAuthoring':
      return Object.keys(request).every(key => ['version', 'domain', 'ops'].includes(key)) &&
        Array.isArray(request.ops) && request.ops.length > 0 &&
        isWordStyleAuthoringPlan({ version: 1, checksum: 'sha256:' + '0'.repeat(64), ops: request.ops })
    case 'storyField':
      return Object.keys(request).every(key => ['version', 'domain', 'operation'].includes(key)) &&
        isWordStoryFieldOperation(request.operation)
    case 'storyRich':
      return Object.keys(request).every(key => ['version', 'domain', 'operation'].includes(key)) &&
        isWordRichStoryOperation(request.operation)
    default:
      return false
  }
}

/** Plain-JSON prepare outcome. Never carries bytes, paths or model content. */
export interface OoxmlMutationPrepareResult {
  status: 'prepared' | 'rejected' | 'stale' | 'cancelled' | 'failed'
  documentId: string
  domain: OoxmlMutationDomain
  /** Main-issued monotonic journal sequence (renderer never supplies it). */
  sequence?: number
  /** sha256 (hex) of the exact reviewed+accepted canonical target model JSON. */
  targetModelHash?: string
  /** sha256 (hex) of the staged candidate package bytes. */
  candidatePackageHash?: string
  /** Coverage runId of the native review that accepted the target. */
  runId?: string
  error?: string
}

export interface OoxmlMutationApplyResult {
  status: 'saved'
  documentId: string
  /** Durable publication receipt (plain JSON; hash-bound, path-free). */
  receipt?: unknown
}

export interface OoxmlMutationCancelResult {
  cancelled: boolean
  /**
   * Explicit staged-candidate outcome:
   * - `none`: nothing was pending or staged.
   * - `pending-aborted`: an in-flight preparation/review was aborted.
   * - `accepted-kept`: an accepted candidate is still staged (cancel only
   *   covers the pending review; accepted provenance is never dropped, so a
   *   later save keeps working).
   * - `accepted-cleared-reverted`: the live document was verified to be the
   *   exact pre-mutation model, so the stage was safely cleared.
   */
  stage?: 'none' | 'pending-aborted' | 'accepted-kept' | 'accepted-cleared-reverted'
}
