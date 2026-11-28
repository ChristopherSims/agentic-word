export interface StoryCellBorder { style: 'single' | 'double' | 'dotted' | 'dashed' | 'nil' | 'none'; size: number; color: string; space?: number }
export interface StoryCellProperties {
  colSpan?: number
  verticalMerge?: 'restart' | 'continue'
  borders?: Partial<Record<'top' | 'left' | 'bottom' | 'right', StoryCellBorder>>
  shading?: { fill: string; color: string; pattern: 'clear' | 'nil' }
}
const object = (value: unknown): value is Record<string, unknown> => !!value && typeof value === 'object' && !Array.isArray(value)
export const isStoryCellColor = (value: unknown): value is string =>
  value === 'auto' || typeof value === 'string' && /^#[A-F0-9]{6}$/.test(value)
export function isStoryCellProperties(value: unknown): value is StoryCellProperties {
  if (!object(value) || Object.keys(value).some(key => !['colSpan', 'verticalMerge', 'borders', 'shading'].includes(key))) return false
  if (value.colSpan !== undefined && (!Number.isInteger(value.colSpan) || Number(value.colSpan) < 2 || Number(value.colSpan) > 16)) return false
  if (value.verticalMerge !== undefined && value.verticalMerge !== 'restart' && value.verticalMerge !== 'continue') return false
  if (value.shading !== undefined) {
    const shading = value.shading
    if (!object(shading) || Object.keys(shading).some(key => !['fill', 'color', 'pattern'].includes(key)) ||
      !isStoryCellColor(shading.fill) || !isStoryCellColor(shading.color) || !['clear', 'nil'].includes(shading.pattern as string)) return false
  }
  if (value.borders !== undefined) {
    if (!object(value.borders)) return false
    for (const [edge, border] of Object.entries(value.borders)) {
      if (!['top', 'left', 'bottom', 'right'].includes(edge) || !object(border) ||
        Object.keys(border).some(key => !['style', 'size', 'color', 'space'].includes(key)) ||
        !['single', 'double', 'dotted', 'dashed', 'nil', 'none'].includes(border.style as string) ||
        !Number.isInteger(border.size) || Number(border.size) < 0 || Number(border.size) > 96 || !isStoryCellColor(border.color) ||
        (border.space !== undefined && (!Number.isInteger(border.space) || Number(border.space) < 0 || Number(border.space) > 31))) return false
    }
  }
  return true
}
export type StoryCellNode = { type: string; attrs?: StoryCellProperties; content?: Array<Record<string, unknown>> }
export type StoryTableRows = Array<{ content: StoryCellNode[] }>
export const storyRowColumns = (cells: Array<{ attrs?: { colSpan?: number } }>): number =>
  cells.reduce((total, cell) => total + (cell.attrs?.colSpan ?? 1), 0)
/** Every continuation must match the exact starting column/span above it. */
export function isStoryTableGrid(rows: StoryTableRows): boolean {
  if (!rows.length) return false
  const columns = storyRowColumns(rows[0].content)
  if (columns < 1 || columns > 16) return false
  let previous = new Map<number, number>()
  for (const row of rows) {
    if (storyRowColumns(row.content) !== columns) return false
    const next = new Map<number, number>()
    let column = 0
    for (const cell of row.content) {
      const span = cell.attrs?.colSpan ?? 1
      if (cell.attrs?.verticalMerge === 'continue' && previous.get(column) !== span) return false
      if (cell.attrs?.verticalMerge) next.set(column, span)
      column += span
    }
    previous = next
  }
  return true
}
