/**
 * Derived, display-only proof of the *decimal* body tab alignment locale.
 *
 * A body paragraph may carry a `w:tab` stop whose `w:val` is `decimal`: the
 * text after that tab is aligned on its decimal separator. The separator is a
 * host regional setting (`sDecimal`), NOT document content, so the captured
 * source cannot prove it. `WordBodyTabDecimalProfile` is the verified host
 * profile and `WordBodyTabDecimalContext` binds one paragraph's active decimal
 * target to that profile plus the captured styles part it was resolved from.
 *
 * Scope is deliberately narrow: plain signed ASCII numbers with exactly one
 * verified separator and digits on both sides. Unknown hosts refuse instead of
 * guessing.
 *
 * The proof is derived display metadata, never source authority:
 *
 * - The profile is read once per package resolver (and independently fresh per
 *   export compile) from the trusted OS regional setting. A non-win32 host, a
 *   failed/timed-out read or a malformed/multi-character value yields `null`
 *   and every decimal target stays source-protected; existing left/right/
 *   center/default support is never poisoned by an unknown host.
 * - `w:decimalSymbol` in the settings part is a FIELD-CODE radix, not the tab
 *   locale authority, so it is never consulted (and never inferred from
 *   `w:lang`).
 * - The native compiler independently reproves the actual stops, the profile
 *   binding and the captured source on every compile and rejects a forged or
 *   stale context; the context never grants tab ownership by itself and is
 *   never compiled or flattened back into package XML.
 */

/** Host authority for the decimal profile: the OS regional settings. */
export const WORD_BODY_TAB_DECIMAL_PROFILE_AUTHORITY = 'system-regional'
/** Only Windows regional settings are verified today (Node Intl may differ). */
export const WORD_BODY_TAB_DECIMAL_PROFILE_PLATFORM = 'win32'
/** Verified decimal separators (exactly one, dot or comma). */
export const WORD_BODY_TAB_DECIMAL_SEPARATORS: readonly WordBodyTabDecimalSeparator[] = ['.', ',']

export type WordBodyTabDecimalSeparator = '.' | ','

export interface WordBodyTabDecimalProfile {
  version: 1
  authority: 'system-regional'
  platform: 'win32'
  separator: WordBodyTabDecimalSeparator
  /** `system-regional:v1:win32:dot` or `system-regional:v1:win32:comma`. */
  profileId: string
}

export interface WordBodyTabDecimalContext {
  version: 1
  /** The verified host profile id this paragraph's decimal target was proven against. */
  profileId: string
  /** `'sha256:' + 64 hex` of the bound styles part, or `null` when none exists. */
  stylesChecksum: string | null
  /** Direct `w:pStyle` reference; `null` means the default style selection. */
  paragraphStyleId: string | null
}

/**
 * Pure profile identity: `system-regional:v1:win32:dot` or
 * `system-regional:v1:win32:comma`.
 */
export const wordBodyTabDecimalProfileId = (platform: 'win32', separator: WordBodyTabDecimalSeparator): string =>
  `${WORD_BODY_TAB_DECIMAL_PROFILE_AUTHORITY}:v1:${platform}:${separator === '.' ? 'dot' : 'comma'}`

const PROFILE_ID = /^system-regional:v1:win32:(?:dot|comma)$/
const CHECKSUM = /^sha256:[a-f0-9]{64}$/
const SAFE_STYLE_ID = /^[^\u0000-\u001f\u007f]{1,128}$/

/**
 * Strict validator: unknown keys, a foreign authority/platform/separator or a
 * `profileId` that does not describe exactly this platform/separator pair all
 * fail closed.
 */
export const isWordBodyTabDecimalProfile = (value: unknown): value is WordBodyTabDecimalProfile => {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false
  const attrs = value as Record<string, unknown>
  if (Object.keys(attrs).some(key => !['version', 'authority', 'platform', 'separator', 'profileId'].includes(key))) return false
  if (attrs.version !== 1) return false
  if (attrs.authority !== WORD_BODY_TAB_DECIMAL_PROFILE_AUTHORITY) return false
  if (attrs.platform !== WORD_BODY_TAB_DECIMAL_PROFILE_PLATFORM) return false
  if (!WORD_BODY_TAB_DECIMAL_SEPARATORS.includes(attrs.separator as WordBodyTabDecimalSeparator)) return false
  if (typeof attrs.profileId !== 'string' || !PROFILE_ID.test(attrs.profileId)) return false
  return attrs.profileId === wordBodyTabDecimalProfileId(WORD_BODY_TAB_DECIMAL_PROFILE_PLATFORM,
    attrs.separator as WordBodyTabDecimalSeparator)
}

/**
 * Strict validator for the paragraph-level context: a verified profile id plus
 * the captured styles binding and the paragraph's direct style reference.
 */
export const isWordBodyTabDecimalContext = (value: unknown): value is WordBodyTabDecimalContext => {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false
  const attrs = value as Record<string, unknown>
  if (Object.keys(attrs).some(key => !['version', 'profileId', 'stylesChecksum', 'paragraphStyleId'].includes(key))) return false
  if (attrs.version !== 1) return false
  if (typeof attrs.profileId !== 'string' || !PROFILE_ID.test(attrs.profileId)) return false
  if (attrs.stylesChecksum !== null &&
    (typeof attrs.stylesChecksum !== 'string' || !CHECKSUM.test(attrs.stylesChecksum))) return false
  if (attrs.paragraphStyleId !== null &&
    (typeof attrs.paragraphStyleId !== 'string' || !SAFE_STYLE_ID.test(attrs.paragraphStyleId))) return false
  return true
}
