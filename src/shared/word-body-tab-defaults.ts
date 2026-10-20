/**
 * Derived, display-only proof of Word's *default* body tab interval
 * (`w:defaultTabStop` from the relationship-bound settings part).
 *
 * A body paragraph whose tab characters advance on Word's default interval
 * grid (no applicable explicit stop, or all explicit stops cleared) is only
 * modelable when the package's default interval is provable from the captured
 * settings part. `WordBodyTabDefaults` carries that interval plus the checksums
 * of the settings/styles parts it was derived from so a forged, stale or
 * foreign proof is rejected instead of trusted.
 *
 * The proof is derived display metadata, never source authority:
 *
 * - `intervalTwips` is a positive integer in `1..31680` (Word's bounded
 *   interval range). The spec default is 720 twips (0.5 in).
 * - `settingsChecksum` is `'sha256:' + 64 hex` of the relationship-bound
 *   settings part, or `null` when the document declares no settings
 *   relationship (the spec default then applies). An orphan conventional
 *   `word/settings.xml` is never authority.
 * - `stylesChecksum` is `'sha256:' + 64 hex` of the relationship-bound styles
 *   part, or `null` when the package has no styles part. It binds the proof to
 *   the same styles catalog the style-inherited context was derived from.
 * - The native compiler independently reproves the settings/styles bindings
 *   from the captured source on every compile and rejects a forged or stale
 *   proof; the proof never grants tab ownership by itself and is never
 *   compiled or flattened back into package XML.
 */

/** Word's spec default tab interval (`w:defaultTabStop` absent): 720 twips. */
export const WORD_BODY_TAB_DEFAULT_INTERVAL = 720
/** Smallest provable `w:defaultTabStop` value. */
export const WORD_BODY_TAB_MIN_INTERVAL = 1
/** Largest provable `w:defaultTabStop` value (the same bound as a stop position). */
export const WORD_BODY_TAB_MAX_INTERVAL = 31680

export interface WordBodyTabDefaults {
  version: 1
  /** Word's default tab interval in twips (`1..31680`). */
  intervalTwips: number
  /** `'sha256:' + 64 hex` of the bound settings part, or `null` when none is bound. */
  settingsChecksum: string | null
  /** `'sha256:' + 64 hex` of the bound styles part, or `null` when none exists. */
  stylesChecksum: string | null
}

export interface WordBodyTabDefaultContext extends WordBodyTabDefaults {
  /** Direct `w:pStyle` reference; `null` means the default style selection. */
  paragraphStyleId: string | null
}

const CHECKSUM = /^sha256:[a-f0-9]{64}$/
const SAFE_STYLE_ID = /^[^\u0000-\u001f\u007f]{1,128}$/

const isDefaultsCore = (value: Record<string, unknown>): boolean => {
  if (value.version !== 1) return false
  if (!Number.isInteger(value.intervalTwips) ||
    (value.intervalTwips as number) < WORD_BODY_TAB_MIN_INTERVAL ||
    (value.intervalTwips as number) > WORD_BODY_TAB_MAX_INTERVAL) return false
  for (const key of ['settingsChecksum', 'stylesChecksum']) {
    if (value[key] !== null && (typeof value[key] !== 'string' || !CHECKSUM.test(value[key] as string))) return false
  }
  return true
}

/**
 * Strict validator: unknown keys, malformed checksums and out-of-range
 * intervals all fail closed.
 */
export const isWordBodyTabDefaults = (value: unknown): value is WordBodyTabDefaults => {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false
  const attrs = value as Record<string, unknown>
  if (Object.keys(attrs).some(key => !['version', 'intervalTwips', 'settingsChecksum', 'stylesChecksum'].includes(key))) return false
  return isDefaultsCore(attrs)
}

/**
 * Strict validator for the paragraph-level context: the same core proof plus a
 * safe `paragraphStyleId` (`null` = the document default style selection).
 */
export const isWordBodyTabDefaultContext = (value: unknown): value is WordBodyTabDefaultContext => {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false
  const attrs = value as Record<string, unknown>
  if (Object.keys(attrs).some(key =>
    !['version', 'intervalTwips', 'settingsChecksum', 'stylesChecksum', 'paragraphStyleId'].includes(key))) return false
  if (!isDefaultsCore(attrs)) return false
  if (attrs.paragraphStyleId !== null &&
    (typeof attrs.paragraphStyleId !== 'string' || !SAFE_STYLE_ID.test(attrs.paragraphStyleId))) return false
  return true
}
