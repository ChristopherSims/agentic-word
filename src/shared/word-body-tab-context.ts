/**
 * Derived, display-only proof of style-INHERITED body tab stops.
 *
 * A paragraph whose body tab characters advance through tab stops defined by
 * its paragraph style (`w:pStyle`), the document defaults (`w:docDefaults`) or
 * the paragraph style's `w:basedOn` chain may still be modeled. Because those
 * stops never appear as direct `w:tabs` on the paragraph, the captured styles
 * part must be bound: `WordBodyTabContext` carries the merged styles-only stop
 * set and the checksum of the styles part it was derived from.
 *
 * The context is derived display metadata, never source authority:
 *
 * - `inheritedStops` is the styles-only merged result (document defaults then
 *   `basedOn` root-to-leaf, later layers overriding earlier stops by position).
 *   It NEVER contains a paragraph's direct stops, and an empty list is legal
 *   for a proven styled/direct paragraph (the chain is provably tab-free).
 * - `stylesChecksum` is `'sha256:' + 64 hex` and must match the captured
 *   `wordStyles.checksum`; `paragraphStyleId` is the paragraph's direct
 *   `w:pStyle` reference (`null` = the document default style selection).
 * - The native compiler independently recomputes the proof from the captured
 *   source on every compile and rejects a forged, stale or mismatched context;
 *   the context never grants tab ownership by itself and is never compiled or
 *   flattened back into package XML.
 */
import type { WordParagraphFormat } from './word-formatting'

/**
 * Stop definitions this bounded subset can prove (clear is modeled separately).
 * Bars are nonconsuming rules and accept no patterned leader.
 *
 * `decimal` is a semantic tab token: the text after the tab aligns on its
 * decimal separator. The separator is a host regional setting, never document
 * content, so a decimal target is only modelable while the package resolver
 * carries a verified decimal profile (`word-body-tab-decimal`); the token
 * itself is independent of the number content that follows it.
 */
export type WordBodyTabStopAlignment = 'left' | 'right' | 'center' | 'decimal' | 'bar'
/** Leaders provable without changing stop geometry; heavy paints a solid rule. */
export type WordBodyTabStopLeader = 'none' | 'dot' | 'hyphen' | 'underscore' | 'middleDot' | 'heavy'

export interface WordBodyTabStop {
  position: number
  alignment: WordBodyTabStopAlignment
  leader?: WordBodyTabStopLeader
}

/** Clear removes the same-position inherited stop and never supplies a target. */
export interface WordBodyTabClear {
  position: number
  alignment: 'clear'
  leader?: 'none'
}

export type WordBodyTabDefinition = WordBodyTabStop | WordBodyTabClear

export interface WordBodyTabContext {
  version: 1
  /** `'sha256:' + 64 hex`; must equal the captured `wordStyles.checksum`. */
  stylesChecksum: string
  /** Direct `w:pStyle` reference; `null` means the default style selection. */
  paragraphStyleId: string | null
  /** Styles-only merged explicit stops (ascending, unique); never direct stops. */
  inheritedStops: WordBodyTabStop[]
}

export const WORD_BODY_TAB_STOP_LIMIT = 64
export const WORD_BODY_TAB_MAX_POSITION = 31680
export const WORD_BODY_TAB_ALIGNMENTS: readonly WordBodyTabStopAlignment[] = ['left', 'right', 'center', 'decimal', 'bar']
export const WORD_BODY_TAB_LEADERS: readonly WordBodyTabStopLeader[] = ['none', 'dot', 'hyphen', 'underscore', 'middleDot', 'heavy']

const STYLES_CHECKSUM = /^sha256:[a-f0-9]{64}$/
const SAFE_STYLE_ID = /^[^\u0000-\u001f\u007f]{1,128}$/

export const isWordBodyTabStop = (value: unknown): value is WordBodyTabStop => {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false
  const stop = value as Record<string, unknown>
  if (Object.keys(stop).some(key => !['position', 'alignment', 'leader'].includes(key))) return false
  if (!Number.isInteger(stop.position) || (stop.position as number) <= 0 || (stop.position as number) > WORD_BODY_TAB_MAX_POSITION) return false
  if (!WORD_BODY_TAB_ALIGNMENTS.includes(stop.alignment as WordBodyTabStopAlignment)) return false
  if (stop.alignment === 'bar' && stop.leader !== undefined && stop.leader !== 'none') return false
  if (stop.leader !== undefined && !WORD_BODY_TAB_LEADERS.includes(stop.leader as WordBodyTabStopLeader)) return false
  return true
}

export const isWordBodyTabDefinition = (value: unknown): value is WordBodyTabDefinition => {
  if (isWordBodyTabStop(value)) return true
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false
  const entry = value as Record<string, unknown>
  return Object.keys(entry).every(key => ['position', 'alignment', 'leader'].includes(key)) &&
    entry.alignment === 'clear' && Number.isInteger(entry.position) &&
    (entry.position as number) > 0 && (entry.position as number) <= WORD_BODY_TAB_MAX_POSITION &&
    (entry.leader === undefined || entry.leader === 'none')
}

/**
 * Strict validator: unknown keys, malformed checksums, unsafe style ids,
 * out-of-range/duplicate/unsorted stops or unsupported kinds all fail closed.
 */
export const isWordBodyTabContext = (value: unknown): value is WordBodyTabContext => {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false
  const context = value as Record<string, unknown>
  if (Object.keys(context).some(key => !['version', 'stylesChecksum', 'paragraphStyleId', 'inheritedStops'].includes(key))) return false
  if (context.version !== 1) return false
  if (typeof context.stylesChecksum !== 'string' || !STYLES_CHECKSUM.test(context.stylesChecksum)) return false
  if (context.paragraphStyleId !== null &&
    (typeof context.paragraphStyleId !== 'string' || !SAFE_STYLE_ID.test(context.paragraphStyleId))) return false
  if (!Array.isArray(context.inheritedStops) || context.inheritedStops.length > WORD_BODY_TAB_STOP_LIMIT) return false
  let previous = 0
  for (const stop of context.inheritedStops) {
    if (!isWordBodyTabStop(stop) || stop.position <= previous) return false
    previous = stop.position
  }
  return true
}

/** A known effective stop: bounded, positive, LEFT/RIGHT/CENTER, allowed leader. */
const knownStop = (value: unknown): WordBodyTabStop | null => {
  if (!isWordBodyTabStop(value)) return null
  const stop = value as WordBodyTabStop
  return { position: stop.position, alignment: stop.alignment, ...(stop.leader !== undefined ? { leader: stop.leader } : {}) }
}

/**
 * Pure effective-format merge for the renderer: merge the styles-only
 * `context.inheritedStops` with the paragraph's direct `direct.tabs` by
 * position, with direct stops winning a position collision. Non-tab direct
 * fields are preserved; the result is bounded to
 * {@link WORD_BODY_TAB_STOP_LIMIT} stops. Clear definitions remove matching
 * inherited definitions, including bars. Binding-dependent decimal/bar
 * eligibility belongs to the caller; unknown leaders and duplicates refuse.
 * Without context or clears, the legacy direct format is unchanged.
 */
export function effectiveWordBodyTabFormat(
  direct: WordParagraphFormat | null | undefined,
  context: WordBodyTabContext | null | undefined
): WordParagraphFormat | null {
  // Legacy direct-only formats remain untouched unless a clear needs resolving.
  if (!context && !direct?.tabs?.some(stop => stop.alignment === 'clear')) return direct ?? null
  if (context && !isWordBodyTabContext(context)) return null
  const merged = new Map<number, WordBodyTabStop>()
  for (const stop of context?.inheritedStops ?? []) {
    const known = knownStop(stop)
    if (known) merged.set(known.position, known)
  }
  const directStops = direct?.tabs ?? []
  if (directStops.length > WORD_BODY_TAB_STOP_LIMIT) return null
  const seen = new Set<number>()
  for (const stop of directStops) {
    if (!isWordBodyTabDefinition(stop) || seen.has(stop.position)) return null
    seen.add(stop.position)
    if (stop.alignment === 'clear') merged.delete(stop.position)
    else merged.set(stop.position, { ...stop })
  }
  if (merged.size > WORD_BODY_TAB_STOP_LIMIT) return null
  const tabs = Array.from(merged.values()).sort((a, b) => a.position - b.position)
  const result: WordParagraphFormat = { ...(direct ?? { version: 1 }) }
  if (tabs.length) result.tabs = tabs
  else delete result.tabs
  return result
}
