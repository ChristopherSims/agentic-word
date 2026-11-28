/** Source-owned story table layout. These values are preserved, not UI-authored. */
export interface WordStoryTableWidth {
  type: 'auto' | 'dxa' | 'pct' | 'nil'
  value: string
}
export interface WordStoryRowProperties {
  height?: { value: string; rule?: 'auto' | 'exact' | 'atLeast' }
  cantSplit?: boolean
  header?: boolean
  hidden?: boolean
  alignment?: 'left' | 'center' | 'right'
  cellSpacing?: WordStoryTableWidth
}
export interface WordStoryTableLayout {
  algorithm?: 'fixed' | 'autofit'
  width?: WordStoryTableWidth
  grid?: Array<string | null>
  cells?: Array<Array<WordStoryTableWidth | null>>
  rows?: Array<WordStoryRowProperties | null>
}
const object = (value: unknown): value is Record<string, unknown> =>
  !!value && typeof value === 'object' && !Array.isArray(value)
const keys = (value: Record<string, unknown>, allowed: string[]): boolean =>
  Object.keys(value).every(key => allowed.includes(key))

/** Bounded nonnegative twips or Word universal measures; retain lexical values. */
export const isWordStoryLayoutMeasure = (value: unknown): value is string =>
  typeof value === 'string' && (
    (/^\d{1,10}$/.test(value) && Number(value) <= 2147483647) ||
    (/^\d{1,6}(?:\.\d{1,4})?(?:mm|cm|in|pt|pc|pi)$/.test(value) && parseFloat(value) <= 100000))

export function isWordStoryTableWidth(value: unknown): value is WordStoryTableWidth {
  if (!object(value) || !keys(value, ['type', 'value']) ||
    typeof value.type !== 'string' || !['auto', 'dxa', 'pct', 'nil'].includes(value.type)) return false
  if (value.type === 'pct') return typeof value.value === 'string' &&
    ((/^\d{1,6}$/.test(value.value) && Number(value.value) <= 100000) ||
      (/^\d{1,4}(?:\.\d{1,4})?%$/.test(value.value) && parseFloat(value.value) <= 2000))
  return isWordStoryLayoutMeasure(value.value)
}
export function isWordStoryRowProperties(value: unknown): value is WordStoryRowProperties {
  if (!object(value) || !Object.keys(value).length ||
    !keys(value, ['height', 'cantSplit', 'header', 'hidden', 'alignment', 'cellSpacing'])) return false
  if (value.height !== undefined && (!object(value.height) || !keys(value.height, ['value', 'rule']) ||
    !isWordStoryLayoutMeasure(value.height.value) ||
    (value.height.rule !== undefined && (typeof value.height.rule !== 'string' ||
      !['auto', 'exact', 'atLeast'].includes(value.height.rule))))) return false
  for (const key of ['cantSplit', 'header', 'hidden']) {
    if (value[key] !== undefined && typeof value[key] !== 'boolean') return false
  }
  return (value.alignment === undefined || (typeof value.alignment === 'string' &&
    ['left', 'center', 'right'].includes(value.alignment))) &&
    (value.cellSpacing === undefined || isWordStoryTableWidth(value.cellSpacing))
}
export function isWordStoryTableLayout(value: unknown, rows: number, columns: number): value is WordStoryTableLayout {
  if (!object(value) || !Object.keys(value).length || !keys(value, ['algorithm', 'width', 'grid', 'cells', 'rows'])) return false
  if (value.algorithm !== undefined && value.algorithm !== 'fixed' && value.algorithm !== 'autofit') return false
  if (value.width !== undefined && !isWordStoryTableWidth(value.width)) return false
  if (value.grid !== undefined && (!Array.isArray(value.grid) || value.grid.length !== columns ||
    !value.grid.every(width => width === null || isWordStoryLayoutMeasure(width)))) return false
  if (value.cells !== undefined && (!Array.isArray(value.cells) || value.cells.length !== rows ||
    !value.cells.every(row => Array.isArray(row) && row.length === columns &&
      row.every(width => width === null || isWordStoryTableWidth(width))))) return false
  return value.rows === undefined || (Array.isArray(value.rows) && value.rows.length === rows &&
    value.rows.every(row => row === null || isWordStoryRowProperties(row)))
}
