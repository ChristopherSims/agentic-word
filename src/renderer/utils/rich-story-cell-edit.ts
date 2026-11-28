import { isWordStoryRichModel } from '../../shared/word-story-rich'
import type { StoryCellProperties } from '../../shared/word-story-cells'
type Cell = { type: string; attrs?: StoryCellProperties; content?: Array<Record<string, unknown>> }
type Table = { type: string; attrs?: Record<string, unknown>; content: Array<{ type: string; content: Cell[] }> }
const blank = (): Array<Record<string, unknown>> => [{ type: 'paragraph' }]
function editable(table: Table): void {
  if (table.attrs?.layout) throw new Error('Source-owned layout tables cannot be merged or split')
  if (!isWordStoryRichModel({ type: 'doc', content: [table] })) throw new Error('Invalid story table')
}
function formatting(cell: Cell): string {
  const attrs = { ...cell.attrs }; delete attrs.colSpan; delete attrs.verticalMerge
  // Compare each modeled formatting property independent of object key order.
  return JSON.stringify(attrs, Object.keys(attrs).sort().concat(['fill', 'color', 'pattern', 'top', 'left', 'bottom', 'right', 'style', 'size', 'space']))
}
export function mergeStoryCells(input: Record<string, unknown>, fromRow: number, fromColumn: number,
  toRow: number, toColumn: number): Record<string, unknown> {
  const table = structuredClone(input) as unknown as Table
  editable(table)
  if (![fromRow, fromColumn, toRow, toColumn].every(Number.isInteger) || fromRow < 0 || fromColumn < 0 ||
    toRow < fromRow || toColumn < fromColumn || toRow >= table.content.length ||
    (fromRow === toRow && fromColumn === toColumn)) throw new Error('Choose a rectangular range of at least two cells')
  const selected: Array<{ row: number; start: number; cells: Cell[] }> = []
  for (let row = fromRow; row <= toRow; row++) {
    let col = 0
    const indices: number[] = []
    table.content[row].content.forEach((cell, index) => {
      const end = col + (cell.attrs?.colSpan ?? 1)
      if (end > fromColumn && col <= toColumn) {
        if (cell.attrs?.colSpan || cell.attrs?.verticalMerge || col < fromColumn || end > toColumn + 1) {
          throw new Error('Split overlapping merged cells before merging another rectangle')
        }
        indices.push(index)
      }
      col = end
    })
    if (indices.length !== toColumn - fromColumn + 1) throw new Error('Rectangle exceeds the table grid')
    selected.push({ row, start: indices[0], cells: indices.map(index => table.content[row].content[index]) })
  }
  const first = selected[0].cells[0], format = formatting(first)
  if (selected.some(row => row.cells.some(cell => formatting(cell) !== format))) {
    throw new Error('Use matching borders and shading before merging cells')
  }
  const paragraphs = selected.flatMap(row => row.cells.flatMap(cell => cell.content?.length ? cell.content : blank()))
  for (const entry of selected) {
    const attrs: StoryCellProperties = { ...first.attrs,
      ...(toColumn > fromColumn ? { colSpan: toColumn - fromColumn + 1 } : {}),
      ...(toRow > fromRow ? { verticalMerge: entry.row === fromRow ? 'restart' : 'continue' } : {}) }
    const cell: Cell = { type: 'wordStoryTableCell', ...(Object.keys(attrs).length ? { attrs } : {}),
      content: entry.row === fromRow ? paragraphs : blank() }
    table.content[entry.row].content.splice(entry.start, entry.cells.length, cell)
  }
  if (!isWordStoryRichModel({ type: 'doc', content: [table] })) throw new Error('Merged grid is invalid')
  return table as unknown as Record<string, unknown>
}
export function splitStoryCell(input: Record<string, unknown>, rowIndex: number, cellIndex: number): Record<string, unknown> {
  const table = structuredClone(input) as unknown as Table
  editable(table)
  if (!Number.isInteger(rowIndex) || !Number.isInteger(cellIndex) || rowIndex < 0 || cellIndex < 0) throw new Error('Choose a merged cell')
  const row = table.content[rowIndex], cell = row?.content[cellIndex]
  if (!cell || !cell.attrs?.colSpan && !cell.attrs?.verticalMerge) throw new Error('Choose a merged cell')
  const column = row.content.slice(0, cellIndex).reduce((sum, item) => sum + (item.attrs?.colSpan ?? 1), 0)
  const atColumn = (index: number): number => {
    let col = 0
    return table.content[index].content.findIndex(item => { const found = col === column; col += item.attrs?.colSpan ?? 1; return found })
  }
  let start = rowIndex
  while (start > 0 && table.content[start].content[atColumn(start)]?.attrs?.verticalMerge === 'continue') start--
  const anchor = table.content[start].content[atColumn(start)]
  const span = anchor.attrs?.colSpan ?? 1
  let end = start
  if (anchor.attrs?.verticalMerge === 'restart') {
    while (end + 1 < table.content.length && table.content[end + 1].content[atColumn(end + 1)]?.attrs?.verticalMerge === 'continue') end++
  }
  for (let index = start; index <= end; index++) {
    const at = atColumn(index), current = table.content[index].content[at]
    const attrs = { ...current.attrs }; delete attrs.colSpan; delete attrs.verticalMerge
    table.content[index].content.splice(at, 1, ...Array.from({ length: span }, (_, column) => ({
      type: 'wordStoryTableCell', ...(Object.keys(attrs).length ? { attrs: structuredClone(attrs) } : {}),
      content: column === 0 ? current.content ?? blank() : blank()
    })))
  }
  return table as unknown as Record<string, unknown>
}
