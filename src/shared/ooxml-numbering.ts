/**
 * Canonical numbering metadata: source-bound paragraph numbering references.
 *
 * `wordNumbering` is authoritative only as a reference into the captured
 * numbering part (numId + ilvl); label text is derived display metadata and is
 * never compiled back into a package. `numId: 0` is the explicit suppression
 * marker (w:numId w:val="0") used to cancel numbering inherited from a style.
 */
export interface WordNumbering {
  version: 1
  /** w:numId; 0 suppresses inherited style numbering. */
  numId: number
  /** w:ilvl, 0-8. */
  ilvl: number
}

export const isWordNumbering = (value: unknown): value is WordNumbering => {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false
  const attrs = value as Record<string, unknown>
  if (attrs.version !== 1 || Object.keys(attrs).some(key => !['version', 'numId', 'ilvl'].includes(key))) return false
  return Number.isInteger(attrs.numId) && (attrs.numId as number) >= 0 && (attrs.numId as number) <= 32767 &&
    Number.isInteger(attrs.ilvl) && (attrs.ilvl as number) >= 0 && (attrs.ilvl as number) <= 8
}

/** Derived list label (e.g. "1.", "a)"); display-only, never authoritative. */
export const isWordNumberingLabel = (value: unknown): value is string =>
  typeof value === 'string' && value.length <= 64 && !/[\u0000-\u001f\u007f]/.test(value)

/** Stable data-attribute encoding for renderer projections. */
export const wordNumberingDataAttr = (value: WordNumbering): string => `${value.numId}:${value.ilvl}`

export const parseWordNumberingDataAttr = (value: string | null): WordNumbering | null => {
  const match = value && value.match(/^(\d{1,5}):(\d)$/)
  if (!match) return null
  const parsed = { version: 1 as const, numId: Number(match[1]), ilvl: Number(match[2]) }
  return isWordNumbering(parsed) ? parsed : null
}
