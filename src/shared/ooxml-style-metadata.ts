/**
 * Captured style/theme metadata for canonical documents.
 *
 * `wordStyles` (document level) is a derived, checksum-bound summary of the
 * captured styles part: it lets the renderer enumerate captured style names
 * without package access. `wordStyleDisplay` (paragraph level) is derived
 * display-only resolution of *inherited* style/theme formatting (bold, color,
 * font, size, alignment) — never authoritative, never compiled back, and never
 * flattening or replacing direct formatting marks.
 */

import { isWordBodyTabContext, type WordBodyTabContext } from './word-body-tab-context'
import { isWordBodyTabDefaultContext, type WordBodyTabDefaultContext } from './word-body-tab-defaults'
import { isWordBodyTabDecimalContext, type WordBodyTabDecimalContext } from './word-body-tab-decimal'

export interface WordStyleDisplay {
  version: 1
  bold?: boolean
  italic?: boolean
  /** Uppercase hex RGB without '#', theme references already resolved. */
  color?: string
  fontFamily?: string
  /** Half-points, as captured in w:sz. */
  fontSize?: number
  alignment?: 'left' | 'right' | 'center' | 'justify'
  /**
   * Derived styles-only inherited body tab stop proof, bound to the captured
   * styles part checksum. Never authoritative and never compiled back.
   */
  bodyTabs?: WordBodyTabContext
  /**
   * Derived default-interval proof for this paragraph, bound to the captured
   * settings and styles part checksums. Never authoritative and never
   * compiled back; the native compiler reproves the bindings every compile.
   */
  bodyTabDefaults?: WordBodyTabDefaultContext
  /**
   * Derived decimal-alignment proof for this paragraph: the verified host
   * decimal profile id plus the captured styles binding and the paragraph's
   * direct style reference. Emitted only when the captured paragraph has an
   * active (post-clear) decimal target. Never authoritative and never compiled
   * back; the native compiler reproves the actual stops, the profile and the
   * captured source every compile.
   */
  bodyTabDecimal?: WordBodyTabDecimalContext
}

const isSafeText = (value: unknown, limit: number): value is string =>
  typeof value === 'string' && value.length > 0 && value.length <= limit && !/[\u0000-\u001f\u007f;{}<>]/.test(value)

export const isWordStyleDisplay = (value: unknown): value is WordStyleDisplay => {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false
  const attrs = value as Record<string, unknown>
  if (attrs.version !== 1 ||
    Object.keys(attrs).some(key => !['version', 'bold', 'italic', 'color', 'fontFamily', 'fontSize', 'alignment', 'bodyTabs', 'bodyTabDefaults', 'bodyTabDecimal'].includes(key))) return false
  if (attrs.bold !== undefined && typeof attrs.bold !== 'boolean') return false
  if (attrs.italic !== undefined && typeof attrs.italic !== 'boolean') return false
  if (attrs.color !== undefined && (typeof attrs.color !== 'string' || !/^[a-f0-9]{6}$/i.test(attrs.color))) return false
  if (attrs.fontFamily !== undefined && !isSafeText(attrs.fontFamily, 256)) return false
  if (attrs.fontSize !== undefined &&
    (!Number.isInteger(attrs.fontSize) || (attrs.fontSize as number) < 2 || (attrs.fontSize as number) > 2000)) return false
  if (attrs.alignment !== undefined && !['left', 'right', 'center', 'justify'].includes(String(attrs.alignment))) return false
  if (attrs.bodyTabs !== undefined && !isWordBodyTabContext(attrs.bodyTabs)) return false
  if (attrs.bodyTabDefaults !== undefined && !isWordBodyTabDefaultContext(attrs.bodyTabDefaults)) return false
  if (attrs.bodyTabDecimal !== undefined && !isWordBodyTabDecimalContext(attrs.bodyTabDecimal)) return false
  return true
}

export interface WordStyleSummaryEntry {
  styleId: string
  type: string
  name: string | null
  basedOn: string | null
  next: string | null
  link: string | null
  isDefault: boolean
}

export interface WordStyleSummary {
  version: 1
  /** sha256 of the captured styles part this summary was derived from. */
  checksum: string
  defaultParagraphStyleId: string | null
  defaultCharacterStyleId: string | null
  styles: WordStyleSummaryEntry[]
}

const isStyleId = (value: unknown): value is string =>
  typeof value === 'string' && value.length > 0 && value.length <= 255 && !/[\u0000-\u001f\u007f]/.test(value)

export const isWordStyleSummary = (value: unknown): value is WordStyleSummary => {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false
  const attrs = value as Record<string, unknown>
  if (attrs.version !== 1 ||
    Object.keys(attrs).some(key => !['version', 'checksum', 'defaultParagraphStyleId', 'defaultCharacterStyleId', 'styles'].includes(key))) return false
  if (typeof attrs.checksum !== 'string' || !/^sha256:[a-f0-9]{64}$/.test(attrs.checksum)) return false
  for (const key of ['defaultParagraphStyleId', 'defaultCharacterStyleId']) {
    if (attrs[key] !== null && !isStyleId(attrs[key])) return false
  }
  if (!Array.isArray(attrs.styles) || attrs.styles.length > 4096) return false
  return (attrs.styles as Array<Record<string, unknown>>).every(style =>
    style && typeof style === 'object' && !Array.isArray(style) &&
    Object.keys(style).every(key => ['styleId', 'type', 'name', 'basedOn', 'next', 'link', 'isDefault'].includes(key)) &&
    isStyleId(style.styleId) && typeof style.type === 'string' && style.type.length <= 32 &&
    ['name', 'basedOn', 'next', 'link'].every(key => style[key] === null || isSafeText(style[key], 255)) &&
    typeof style.isDefault === 'boolean')
}

/** Display-only CSS for inherited style formatting; direct formatting still wins in the renderer. */
export function wordStyleDisplayCss(display: WordStyleDisplay): string {
  const styles: string[] = []
  if (display.bold !== undefined) styles.push(`font-weight:${display.bold ? 'bold' : 'normal'}`)
  if (display.italic !== undefined) styles.push(`font-style:${display.italic ? 'italic' : 'normal'}`)
  if (display.color) styles.push(`color:#${display.color.toLowerCase()}`)
  if (display.fontFamily) styles.push(`font-family:'${display.fontFamily.replace(/'/g, '')}'`)
  if (display.fontSize !== undefined) styles.push(`font-size:${display.fontSize / 2}pt`)
  if (display.alignment) styles.push(`text-align:${display.alignment}`)
  return styles.join(';')
}
