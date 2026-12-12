export interface WordParagraphFormat {
  version: 1
  before?: number; after?: number; line?: number
  lineRule?: 'auto' | 'exact' | 'atLeast'
  left?: number; right?: number; firstLine?: number; hanging?: number
  keepLines?: boolean; widowControl?: boolean; bidi?: boolean
  tabs?: Array<{ position: number; alignment: 'left' | 'right' | 'center' | 'decimal' | 'bar' | 'clear'; leader?: 'none' | 'dot' | 'hyphen' | 'underscore' | 'middleDot' | 'heavy' }>
}
export interface WordPageLayout {
  version: 1; width: number; height: number
  top: number; right: number; bottom: number; left: number
  header?: number; footer?: number; gutter?: number
}
export const DEFAULT_WORD_PAGE_LAYOUT: WordPageLayout = {
  version: 1, width: 12240, height: 15840, top: 1440, right: 1440, bottom: 1440, left: 1440, header: 720, footer: 720
}
export function isWordPageLayout(value: unknown): value is WordPageLayout {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false
  const attrs = value as Record<string, unknown>
  if (attrs.version !== 1 || Object.keys(attrs).some(key => !['version', 'width', 'height', 'top', 'right', 'bottom', 'left', 'header', 'footer', 'gutter'].includes(key))) return false
  for (const key of ['width', 'height', 'top', 'right', 'bottom', 'left', 'header', 'footer', 'gutter']) {
    const entry = attrs[key]
    if (entry === undefined && ['header', 'footer', 'gutter'].includes(key)) continue
    if (!Number.isInteger(entry) || (entry as number) < (['width', 'height'].includes(key) ? 1440 : 0) || (entry as number) > 31680) return false
  }
  return (attrs.left as number) + (attrs.right as number) + ((attrs.gutter || 0) as number) < (attrs.width as number) &&
    (attrs.top as number) + (attrs.bottom as number) < (attrs.height as number)
}
export function isWordStyleId(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0 && value.length <= 128 && !/[\u0000-\u001f\u007f]/.test(value)
}
export function isWordParagraphFormat(value: unknown): value is WordParagraphFormat {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false
  const attrs = value as Record<string, unknown>
  const numbers = ['before', 'after', 'line', 'left', 'right', 'firstLine', 'hanging']
  const flags = ['keepLines', 'widowControl', 'bidi']
  if (attrs.version !== 1 || Object.keys(attrs).some(key => !['version', ...numbers, ...flags, 'lineRule', 'tabs'].includes(key))) return false
  if (numbers.some(key => attrs[key] !== undefined && (!Number.isInteger(attrs[key]) || (attrs[key] as number) < 0 || (attrs[key] as number) > 31680))) return false
  if (flags.some(key => attrs[key] !== undefined && typeof attrs[key] !== 'boolean')) return false
  if (attrs.lineRule !== undefined && !['auto', 'exact', 'atLeast'].includes(String(attrs.lineRule))) return false
  if (attrs.firstLine !== undefined && attrs.hanging !== undefined) return false
  if (attrs.tabs !== undefined) {
    if (!Array.isArray(attrs.tabs) || attrs.tabs.length > 64) return false
    const positions = new Set<number>()
    for (const tab of attrs.tabs as Array<Record<string, unknown>>) {
      if (!tab || typeof tab !== 'object' || Object.keys(tab).some(key => !['position', 'alignment', 'leader'].includes(key)) ||
        !Number.isInteger(tab.position) || (tab.position as number) < 0 || (tab.position as number) > 31680 ||
        positions.has(tab.position as number) || !['left', 'right', 'center', 'decimal', 'bar', 'clear'].includes(String(tab.alignment)) ||
        (tab.leader !== undefined && !['none', 'dot', 'hyphen', 'underscore', 'middleDot', 'heavy'].includes(String(tab.leader)))) return false
      positions.add(tab.position as number)
    }
  }
  return true
}
/**
 * Signed first-line offset of a paragraph format, in twips: positive for an
 * explicit `firstLine` and NEGATIVE for `hanging`, which outdents the first
 * line from the block indent instead of indenting every following line. The
 * two attributes are mutually exclusive.
 */
export function wordFirstLineOffsetTwips(format: Pick<WordParagraphFormat, 'firstLine' | 'hanging'> | null | undefined): number {
  return (format?.firstLine ?? 0) - (format?.hanging ?? 0)
}
export function wordParagraphCss(format: WordParagraphFormat): string {
  const styles: string[] = []
  if (format.before !== undefined) styles.push(`margin-top:${format.before / 20}pt`)
  if (format.after !== undefined) styles.push(`margin-bottom:${format.after / 20}pt`)
  if (format.left !== undefined) styles.push(`margin-left:${format.left / 20}pt`)
  if (format.right !== undefined) styles.push(`margin-right:${format.right / 20}pt`)
  if (format.firstLine !== undefined || format.hanging !== undefined) {
    styles.push(`text-indent:${wordFirstLineOffsetTwips(format) / 20}pt`)
  }
  if (format.line !== undefined) styles.push(`line-height:${format.lineRule === 'auto' || format.lineRule === undefined ? format.line / 240 : format.line / 20 + 'pt'}`)
  if (format.bidi !== undefined) styles.push(`direction:${format.bidi ? 'rtl' : 'ltr'}`)
  if (format.keepLines === true) styles.push('break-inside:avoid')
  return styles.join(';')
}
