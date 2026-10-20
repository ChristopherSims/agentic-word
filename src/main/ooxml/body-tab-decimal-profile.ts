/**
 * Verified host decimal-separator profile for decimal body tab stops.
 *
 * Word's decimal tab alignment depends on the *host* regional decimal
 * separator, which is never document content. This module reads the current
 * user's regional override from the trusted OS registry:
 *
 *   reg.exe query "HKCU\Control Panel\International" /v sDecimal
 *
 * Only an exact `REG_SZ` value of `.` or `,` is accepted. Everything else
 * fails closed to `null` (a non-win32 host, a missing SystemRoot, a failed or
 * timed-out read, a malformed/foreign type, a multi-character value, or an
 * empty value), and every decimal tab target then stays source-protected
 * without poisoning existing left/right/center/default support.
 *
 * Deliberately narrow and read-only:
 * - Only this one key and value are queried; no other key is scanned.
 * - Registry data is never printed, logged or embedded in error messages.
 * - The settings part's `w:decimalSymbol` is a FIELD-CODE radix, not the tab
 *   locale authority, and is never consulted (nor is `w:lang`).
 * - Node's `Intl` is not used to guess the separator: per-process overrides
 *   may differ from the registry authority this module verifies.
 */
import { execFileSync } from 'child_process'
import { isAbsolute, join } from 'path'
import {
  WORD_BODY_TAB_DECIMAL_PROFILE_AUTHORITY, WORD_BODY_TAB_DECIMAL_PROFILE_PLATFORM,
  wordBodyTabDecimalProfileId, type WordBodyTabDecimalProfile, type WordBodyTabDecimalSeparator
} from '../../shared/word-body-tab-decimal'

/** The single registry key and value this module is allowed to read. */
const REGISTRY_KEY = 'HKCU\\Control Panel\\International'
const REGISTRY_VALUE = 'sDecimal'
/** Bounded wall-clock budget for the child process (never unbounded). */
const REGISTRY_TIMEOUT_MS = 4000
/** Bounded stdout budget (the expected output is a single short line). */
const REGISTRY_MAX_OUTPUT = 16 * 1024

/** Build the verified profile for an accepted separator. */
export const createWordBodyTabDecimalProfile = (separator: WordBodyTabDecimalSeparator): WordBodyTabDecimalProfile => ({
  version: 1,
  authority: WORD_BODY_TAB_DECIMAL_PROFILE_AUTHORITY,
  platform: WORD_BODY_TAB_DECIMAL_PROFILE_PLATFORM,
  separator,
  profileId: wordBodyTabDecimalProfileId(WORD_BODY_TAB_DECIMAL_PROFILE_PLATFORM, separator)
})

/**
 * Parse `reg.exe query … /v sDecimal` output into an accepted separator.
 * Exactly one `sDecimal REG_SZ <value>` line must be present and its value
 * must be exactly `.` or `,`; anything else (no line, several lines, another
 * type, an empty or multi-character value) yields `null`.
 */
export function parseBodyTabDecimalRegistryOutput(stdout: string): WordBodyTabDecimalSeparator | null {
  // reg.exe separates the type and raw data with exactly four spaces. Do not
  // trim the data: ". ", " ." and ".\n" are not single-character separators.
  // Prove the complete query output so extra value lines cannot be ignored.
  const match = /^(?:\r?\n)?HKEY_CURRENT_USER\\Control Panel\\International\r?\n {4}sDecimal {4}REG_SZ {4}([.,])\r?\n\r?\n$/.exec(stdout)
  const separator = match?.[1]
  return separator === '.' || separator === ',' ? separator : null
}

/**
 * The current user's verified decimal profile, or `null` when it cannot be
 * proven (non-win32 host, untrusted/missing reg.exe, failed or timed-out read,
 * or an unaccepted value). Never throws: an unknown host refuses downstream
 * instead of guessing.
 */
export function readVerifiedBodyTabDecimalProfile(): WordBodyTabDecimalProfile | null {
  if (process.platform !== 'win32') return null
  const systemRoot = process.env.SystemRoot
  // Only an absolute, trusted SystemRoot is used: a relative or missing value
  // must never resolve an attacker-controlled reg.exe from PATH.
  if (!systemRoot || !isAbsolute(systemRoot)) return null
  let stdout: string
  try {
    stdout = execFileSync(join(systemRoot, 'System32', 'reg.exe'), ['query', REGISTRY_KEY, '/v', REGISTRY_VALUE], {
      encoding: 'utf8', timeout: REGISTRY_TIMEOUT_MS, maxBuffer: REGISTRY_MAX_OUTPUT, windowsHide: true
    })
  } catch { return null /* Missing reg.exe, nonzero exit, or timeout: fail closed. */ }
  const separator = parseBodyTabDecimalRegistryOutput(stdout)
  return separator === null ? null : createWordBodyTabDecimalProfile(separator)
}
