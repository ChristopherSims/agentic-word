/**
 * Reviewed rich story operation requests (track 2 reachability).
 *
 * The renderer dialog (`NativeRichWordStoryDialog`) builds these typed
 * requests from conservative controls; the parent integrates the union into
 * its store/pipeline/tool layer. Identity bindings never expose arbitrary
 * part names or relationship ids: media bind by content checksum, styles and
 * numbering by their captured catalog identities, and every model passes
 * `isWordStoryRichModel` before a request is admissible.
 */
import { isWordStoryRichModel, WORD_STORY_IMAGE_MEDIA_TYPES, type WordStoryImageMediaType } from './word-story-rich'

/** Minimal read-only catalogs the parent projects onto the source root/bridge. */
export interface WordRichStoryCatalogStyle {
  styleId: string
  type: 'paragraph' | 'character' | 'table' | 'numbering'
  name?: string
}
export interface WordRichStoryCatalogList {
  numId: number
  /** Number of levels defined by the instance's abstract numbering (1-9). */
  levels: number
}
/**
 * Trusted media entry for selection: the checksum is the binding identity
 * (it is verified against live package bytes at apply time), `label` is a
 * human-facing caption. Part names and relationship ids stay main-side.
 */
export interface WordRichStoryCatalogMedia {
  checksum: string
  mediaType: WordStoryImageMediaType
  label: string
}
export interface WordRichStoryCatalogs {
  styles: WordRichStoryCatalogStyle[]
  numbering: WordRichStoryCatalogList[]
  media: WordRichStoryCatalogMedia[]
}

export const isWordRichStoryCatalogs = (value: unknown): value is WordRichStoryCatalogs => {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false
  const catalogs = value as Record<string, unknown>
  if (Object.keys(catalogs).some(key => !['styles', 'numbering', 'media'].includes(key))) return false
  const { styles, numbering, media } = catalogs
  return Array.isArray(styles) && styles.length <= 1000 && styles.every(style =>
      !!style && typeof style === 'object' && !Array.isArray(style) &&
      Object.keys(style).every(key => ['styleId', 'type', 'name'].includes(key)) &&
      typeof (style as WordRichStoryCatalogStyle).styleId === 'string' &&
      ['paragraph', 'character', 'table', 'numbering'].includes((style as WordRichStoryCatalogStyle).type) &&
      ((style as WordRichStoryCatalogStyle).name === undefined ||
        typeof (style as WordRichStoryCatalogStyle).name === 'string')) &&
    Array.isArray(numbering) && numbering.length <= 1000 && numbering.every(list =>
      !!list && typeof list === 'object' && !Array.isArray(list) &&
      Object.keys(list).every(key => ['numId', 'levels'].includes(key)) &&
      Number.isInteger((list as WordRichStoryCatalogList).numId) &&
      (list as WordRichStoryCatalogList).numId >= 1 && (list as WordRichStoryCatalogList).numId <= 32767 &&
      Number.isInteger((list as WordRichStoryCatalogList).levels) &&
      (list as WordRichStoryCatalogList).levels >= 1 && (list as WordRichStoryCatalogList).levels <= 9) &&
    Array.isArray(media) && media.length <= 1000 && media.every(item =>
      !!item && typeof item === 'object' && !Array.isArray(item) &&
      Object.keys(item).every(key => ['checksum', 'mediaType', 'label'].includes(key)) &&
      typeof (item as WordRichStoryCatalogMedia).checksum === 'string' &&
      /^sha256:[a-f0-9]{64}$/.test((item as WordRichStoryCatalogMedia).checksum) &&
      WORD_STORY_IMAGE_MEDIA_TYPES.includes((item as WordRichStoryCatalogMedia).mediaType) &&
      typeof (item as WordRichStoryCatalogMedia).label === 'string' &&
      (item as WordRichStoryCatalogMedia).label.length <= 200)
}

/**
 * `create` authors a new story slot (`section` absent keeps the legacy global
 * behavior; present writes only that section's explicit placement); `update`
 * rewrites a bound captured story in place (optionally section-scoped);
 * `link`/`unlink` manage one section's inheritance; `suppress` publishes an
 * explicit blank over an inherited nonblank story; `isolate` clones a shared
 * captured source into one section without touching other explicit owners.
 * Every non-authoring operation is kind/variant/section only — no model and no
 * raw part/relationship bindings.
 */
export type WordRichStoryOperation =
  | { op: 'create'; kind: 'header' | 'footer'; variant: 'default' | 'first' | 'even'; model: Record<string, unknown>; section?: number }
  | { op: 'update'; kind: 'header' | 'footer'; variant: 'default' | 'first' | 'even'; model: Record<string, unknown>; section?: number }
  | { op: 'link' | 'unlink' | 'suppress' | 'isolate'; kind: 'header' | 'footer'; variant: 'default' | 'first' | 'even'; section: number }

export interface WordRichStoryRequest {
  type: 'wordRichStory'
  operation: WordRichStoryOperation
}
export const WORD_RICH_STORY_REQUEST_TYPE = 'wordRichStory' as const

export const isWordRichStoryOperation = (value: unknown): value is WordRichStoryOperation => {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false
  const operation = value as Record<string, unknown>
  if (!['header', 'footer'].includes(operation.kind as string) ||
    !['default', 'first', 'even'].includes(operation.variant as string)) return false
  const sectionValid = Number.isInteger(operation.section) && (operation.section as number) >= 0 &&
    (operation.section as number) < 256
  if (operation.op === 'link' || operation.op === 'unlink' ||
    operation.op === 'suppress' || operation.op === 'isolate') {
    // Section-scoped operations carry no model and no raw part/relationship
    // bindings; the section index is the only addressing surface. Semantic
    // preconditions (e.g. suppression after the first section) fail closed in
    // the main-side preparation.
    return sectionValid && Object.keys(operation).every(key => ['op', 'kind', 'variant', 'section'].includes(key))
  }
  if (Object.keys(operation).some(key => !['op', 'kind', 'variant', 'model', 'section'].includes(key))) return false
  if (operation.section !== undefined &&
    ((operation.op !== 'create' && operation.op !== 'update') || !sectionValid)) return false
  return (operation.op === 'create' || operation.op === 'update') &&
    ['header', 'footer'].includes(operation.kind as string) &&
    ['default', 'first', 'even'].includes(operation.variant as string) &&
    isWordStoryRichModel(operation.model)
}

export const isWordRichStoryRequest = (value: unknown): value is WordRichStoryRequest =>
  !!value && typeof value === 'object' && !Array.isArray(value) &&
  Object.keys(value as object).every(key => ['type', 'operation'].includes(key)) &&
  (value as WordRichStoryRequest).type === WORD_RICH_STORY_REQUEST_TYPE &&
  isWordRichStoryOperation((value as WordRichStoryRequest).operation)

export function buildWordRichStoryRequest(operation: WordRichStoryOperation): WordRichStoryRequest {
  const request = { type: WORD_RICH_STORY_REQUEST_TYPE, operation }
  if (!isWordRichStoryRequest(request)) throw new Error('Invalid rich Word story operation')
  return request
}
