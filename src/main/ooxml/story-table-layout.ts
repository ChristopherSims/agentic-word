import { attribute, children, escapeXml, name, namespace, type XmlNode } from './xml'
import {
  isWordStoryTableLayout, type WordStoryRowProperties, type WordStoryTableLayout, type WordStoryTableWidth
} from '../../shared/word-story-table-layout'

function attributes(node: XmlNode, allowed: string[], wordNamespace: string): void {
  const seen = new Set<string>()
  if ('attribs' in node && Object.keys(node.attribs).some(key => {
    if (key === 'xmlns' || key.startsWith('xmlns:')) return false
    const pieces = key.split(':')
    if (pieces.length !== 2 || !allowed.includes(pieces[1]) ||
      namespace(node, pieces[0]) !== wordNamespace || seen.has(pieces[1])) return true
    seen.add(pieces[1])
    return false
  })) throw new Error('Unsupported Word story layout attributes')
}
const elements = (node: XmlNode): XmlNode[] => children(node).filter(child => child.type !== 'text' || child.data.trim())
function one(node: XmlNode, tag: string): XmlNode | undefined {
  const found = elements(node).filter(child => name(child) === tag)
  if (found.length > 1) throw new Error('Duplicate Word story layout property')
  return found[0]
}
function width(node: XmlNode, wordNamespace: string): WordStoryTableWidth | null {
  attributes(node, ['w', 'type'], wordNamespace)
  if (elements(node).length) throw new Error('Unsupported Word story width content')
  const result = { type: attribute(node, 'type') ?? 'dxa', value: attribute(node, 'w') ?? '0' } as WordStoryTableWidth
  // The authored automatic width is the default, not source-specific layout.
  return result.type === 'auto' && result.value === '0' ? null : result
}
export function importWordStoryTableLayout(table: XmlNode, wordNamespace: string,
  rowCount: number, columns: number): WordStoryTableLayout | undefined {
  const layout: WordStoryTableLayout = {}
  const pr = one(table, 'w:tblPr')
  if (pr) attributes(pr, [], wordNamespace)
  const algorithm = pr && one(pr, 'w:tblLayout')
  if (algorithm) {
    attributes(algorithm, ['type'], wordNamespace)
    if (elements(algorithm).length) throw new Error('Unsupported Word story table algorithm')
    const type = attribute(algorithm, 'type')
    if (type !== 'fixed' && type !== 'autofit') throw new Error('Unsupported Word story table algorithm')
    layout.algorithm = type
  }
  const tableWidth = pr && one(pr, 'w:tblW')
  if (tableWidth) {
    const value = width(tableWidth, wordNamespace)
    if (value) layout.width = value
  }
  const grid = one(table, 'w:tblGrid')
  if (grid) {
    attributes(grid, [], wordNamespace)
    const cols = elements(grid)
    if (cols.length !== columns) throw new Error('Unsupported Word story table grid')
    const widths = cols.map(col => {
      if (name(col) !== 'w:gridCol' || elements(col).length) throw new Error('Unsupported Word story table grid')
      attributes(col, ['w'], wordNamespace)
      return attribute(col, 'w') ?? null
    })
    if (widths.some(value => value !== null)) layout.grid = widths
  }
  const rows = elements(table).filter(node => name(node) === 'w:tr')
  const cellWidths = rows.map(row => elements(row).filter(node => name(node) === 'w:tc').flatMap(cell => {
    const cellPr = one(cell, 'w:tcPr')
    if (cellPr) attributes(cellPr, [], wordNamespace)
    const cellWidth = cellPr && one(cellPr, 'w:tcW')
    const gridSpan = cellPr && one(cellPr, 'w:gridSpan')
    const span = Number(gridSpan ? attribute(gridSpan, 'val') : 1)
    if (!Number.isInteger(span) || span < 1 || span > 16) throw new Error('Invalid story cell span')
    return [cellWidth ? width(cellWidth, wordNamespace) : null, ...Array.from({ length: span - 1 }, () => null)]
  }))
  if (cellWidths.some(row => row.some(value => value !== null))) layout.cells = cellWidths
  const properties = rows.map(row => {
    const rowPr = one(row, 'w:trPr')
    if (!rowPr) return null
    attributes(rowPr, [], wordNamespace)
    const result: WordStoryRowProperties = {}
    const seen = new Set<string>()
    for (const child of elements(rowPr)) {
      const tag = name(child)
      if (seen.has(tag)) throw new Error('Duplicate Word story row property')
      seen.add(tag)
      if (elements(child).length) throw new Error('Unsupported Word story row property content')
      if (tag === 'w:trHeight') {
        attributes(child, ['val', 'hRule'], wordNamespace)
        const rule = attribute(child, 'hRule')
        result.height = { value: attribute(child, 'val')!, ...(rule !== undefined ?
          { rule: rule as 'auto' | 'exact' | 'atLeast' } : {}) }
      } else if (['w:cantSplit', 'w:tblHeader', 'w:hidden'].includes(tag)) {
        attributes(child, ['val'], wordNamespace)
        const value = attribute(child, 'val') ?? '1'
        if (!['0', '1', 'true', 'false', 'on', 'off'].includes(value)) throw new Error('Unsupported Word story row flag')
        const key = tag === 'w:cantSplit' ? 'cantSplit' : tag === 'w:tblHeader' ? 'header' : 'hidden'
        result[key] = ['1', 'true', 'on'].includes(value)
      } else if (tag === 'w:jc') {
        attributes(child, ['val'], wordNamespace)
        result.alignment = attribute(child, 'val') as 'left' | 'center' | 'right'
        if (!result.alignment) throw new Error('Missing Word story row alignment')
      } else if (tag === 'w:tblCellSpacing') {
        result.cellSpacing = width(child, wordNamespace) ?? { type: 'auto', value: '0' }
      } else throw new Error(`Unsupported Word story row property: ${tag}`)
    }
    return Object.keys(result).length ? result : null
  })
  if (properties.some(value => value !== null)) layout.rows = properties
  if (!Object.keys(layout).length) return undefined
  if (!isWordStoryTableLayout(layout, rowCount, columns)) throw new Error('Unsupported Word story table layout')
  return layout
}

export const storyTableWidthXml = (tag: string, value: WordStoryTableWidth): string =>
  `<${tag} w:w="${escapeXml(value.value)}" w:type="${value.type}"/>`
export function storyRowPropertiesXml(value: WordStoryRowProperties | null | undefined): string {
  if (!value) return ''
  let xml = value.alignment ? `<w:jc w:val="${value.alignment}"/>` : ''
  if (value.cellSpacing) xml += storyTableWidthXml('w:tblCellSpacing', value.cellSpacing)
  if (value.cantSplit !== undefined) xml += `<w:cantSplit w:val="${value.cantSplit ? '1' : '0'}"/>`
  if (value.height) xml += `<w:trHeight w:val="${escapeXml(value.height.value)}"${value.height.rule ? ` w:hRule="${value.height.rule}"` : ''}/>`
  if (value.header !== undefined) xml += `<w:tblHeader w:val="${value.header ? '1' : '0'}"/>`
  if (value.hidden !== undefined) xml += `<w:hidden w:val="${value.hidden ? '1' : '0'}"/>`
  return `<w:trPr>${xml}</w:trPr>`
}
