/**
 * Expanded complex-content authoring: source-free (authored) OOXML table
 * rendering for captured note bodies and new note parts.
 *
 * The complex-table adapter (`complex-tables.ts`) compiles a model against a
 * CAPTURED source block, preserving every unmodeled property byte-for-byte.
 * This module is the complementary path for content that has no source block
 * yet: a canonical `table` subtree is rendered to fresh OOXML, bounded to the
 * modeled subset (paragraph text/marks through the caller's paragraph
 * renderer, nested tables, horizontal/vertical merges, grid widths,
 * fixed/autofit layout, preferred width, alignment, repeat-header rows and
 * the extended row/cell properties).
 *
 * Safety:
 * - Everything outside the modeled subset refuses (style references, images,
 *   fields, annotations, unknown node types); nothing is flattened silently.
 * - Budgets mirror the captured-table adapter so a note body can never grow
 *   past the package limits.
 * - Pure: caller model nodes are never mutated.
 */
import { measureRows, placeRows, type ModelNode } from './complex-tables'
import {
  isWordTableLayout, isWordRowProperties, isWordCellProperties,
  type WordTableLayout, type WordRowProperties, type WordCellProperties
} from '../../shared/ooxml-complex-content'

const MAX_ROWS = 1000
const MAX_COLUMNS = 64
const MAX_CELLS = 10000
const MAX_NESTING = 4

/** Paragraph rendering hook owned by the caller (note-aware compiler). */
export interface AuthoredContentAdapters {
  /** Render one authored paragraph (no captured source block). */
  renderParagraph(node: ModelNode, previous: ModelNode | undefined, block: undefined): string
}

export interface AuthoredTableContext extends AuthoredContentAdapters {
  wordNamespace: string
  /** Remaining nested-table depth (internal). */
  depth?: number
}

const cellGeometry = (cell: ModelNode): { span: number; rowspan: number } => {
  const span = Number(cell.attrs?.colspan || 1)
  const rowspan = Number(cell.attrs?.rowspan || 1)
  if (!Number.isInteger(span) || span < 1 || span > MAX_COLUMNS ||
    !Number.isInteger(rowspan) || rowspan < 1 || rowspan > MAX_ROWS) {
    throw new Error('Authored Word table cell geometry is invalid')
  }
  return { span, rowspan }
}

function authoredRowProperties(row: ModelNode): string {
  const properties = row.attrs?.wordRowProperties as WordRowProperties | undefined
  const children: string[] = []
  if (properties !== undefined) {
    if (!isWordRowProperties(properties)) throw new Error('Invalid Word table row properties')
    if (properties.cantSplit === true) children.push('<w:cantSplit/>')
    if (properties.height) children.push(`<w:trHeight w:val="${properties.height.twips}" w:hRule="${properties.height.rule}"/>`)
  }
  if (row.attrs?.wordRepeatHeader === true) children.push('<w:tblHeader/>')
  return children.length ? `<w:trPr>${children.join('')}</w:trPr>` : ''
}

function authoredCellProperties(cell: ModelNode, column: number, span: number,
  columns: number[], merge: 'none' | 'restart' | 'continue'): string {
  const properties = cell.attrs?.wordCellProperties as WordCellProperties | undefined
  if (properties !== undefined && !isWordCellProperties(properties)) throw new Error('Invalid Word table cell properties')
  const width = columns.length
    ? `<w:tcW w:w="${columns.slice(column, column + span).reduce((sum, value) => sum + value, 0)}" w:type="dxa"/>` : ''
  return `<w:tcPr>${width}` +
    `${span > 1 ? `<w:gridSpan w:val="${span}"/>` : ''}` +
    `${merge === 'restart' ? '<w:vMerge w:val="restart"/>' : merge === 'continue' ? '<w:vMerge/>' : ''}` +
    `${properties?.shading ? `<w:shd w:val="clear" w:color="auto" w:fill="${properties.shading.slice(1)}"/>` : ''}` +
    `${properties?.noWrap === true ? '<w:noWrap/>' : ''}` +
    `${properties?.verticalAlign ? `<w:vAlign w:val="${properties.verticalAlign}"/>` : ''}</w:tcPr>`
}

function authoredCellBody(cell: ModelNode, ctx: AuthoredTableContext): string {
  const rendered: string[] = []
  for (const child of cell.content || []) {
    if (child.type === 'table') {
      rendered.push(renderAuthoredTable(child, ctx))
      continue
    }
    if (child.type !== 'paragraph' && child.type !== 'pageBreak') {
      throw new Error('Unsupported authored Word table cell content')
    }
    rendered.push(ctx.renderParagraph(child, undefined, undefined))
  }
  // Word requires at least one paragraph per cell; a trailing table keeps its
  // closing paragraph.
  return rendered.length ? rendered.join('') : '<w:p/>'
}

/**
 * Render one authored canonical table to fresh OOXML. Throws for anything
 * outside the modeled subset (never a partial or flattened table).
 */
export function renderAuthoredTable(node: ModelNode, ctx: AuthoredTableContext): string {
  if (node.type !== 'table') throw new Error('Authored Word tables require a table node')
  const depth = ctx.depth ?? 0
  if (depth > MAX_NESTING) throw new Error('Authored Word table nesting budget exceeded')
  const layout = node.attrs?.wordTableLayout as WordTableLayout | undefined
  if (layout !== undefined && !isWordTableLayout(layout)) throw new Error('Invalid Word table layout metadata')
  if (layout?.styleId !== undefined) throw new Error('Authored Word table styles require a style adapter')
  if (layout && layout.columns.length > MAX_COLUMNS) throw new Error('Authored Word table column budget exceeded')
  const rows = node.content || []
  if (!rows.length || rows.length > MAX_ROWS) throw new Error('Authored Word table row budget exceeded')
  if (rows.some(row => row.type !== 'tableRow')) throw new Error('Unsupported authored Word table content')
  const columns = layout?.columns ?? []
  const measured = measureRows(rows)
  const columnCount = columns.length || measured
  if (measured !== columnCount) throw new Error('Authored Word table does not match the declared grid')
  const placed = placeRows(rows, columnCount)
  let cellTotal = 0
  const body = placed.map((slots, rowIndex) => {
    const row = rows[rowIndex]
    const cells = slots.map(slot => {
      if (slot.continuation) {
        return `<w:tc>${authoredCellProperties(row, slot.column, slot.span, columns, 'continue')}<w:p/></w:tc>`
      }
      if (++cellTotal > MAX_CELLS) throw new Error('Authored Word table cell budget exceeded')
      const cell = slot.node!
      const { span, rowspan } = cellGeometry(cell)
      return `<w:tc>${authoredCellProperties(cell, slot.column, span, columns, rowspan > 1 ? 'restart' : 'none')}` +
        `${authoredCellBody(cell, { ...ctx, depth: depth + 1 })}</w:tc>`
    }).join('')
    return `<w:tr>${authoredRowProperties(row)}${cells}</w:tr>`
  }).join('')
  const properties = layout
    ? `${layout.width !== undefined ? `<w:tblW w:w="${layout.width}" w:type="dxa"/>` : ''}` +
      `${layout.alignment !== undefined ? `<w:jc w:val="${layout.alignment}"/>` : ''}` +
      `${layout.layout !== undefined ? `<w:tblLayout w:type="${layout.layout}"/>` : ''}`
    : ''
  const tblPr = properties ? `<w:tblPr>${properties}</w:tblPr>` : ''
  const grid = columns.length ? `<w:tblGrid>${columns.map(width => `<w:gridCol w:w="${width}"/>`).join('')}</w:tblGrid>` : ''
  return `<w:tbl>${tblPr}${grid}${body}</w:tbl>`
}

/**
 * Render a brand-new note body (paragraphs and tables in model order) as the
 * inner XML of a note element. The first rendered paragraph carries the
 * reference-mark run and the body must begin with a paragraph (OOXML note
 * requirement), so a leading table refuses.
 */
export function renderAuthoredNoteBody(kind: 'footnote' | 'endnote', blocks: ModelNode[],
  ctx: AuthoredTableContext): string {
  if (!blocks.length) throw new Error('Word notes require a body')
  const refStyle = kind === 'footnote' ? 'FootnoteReference' : 'EndnoteReference'
  const refTag = kind === 'footnote' ? 'w:footnoteRef' : 'w:endnoteRef'
  const rendered = blocks.map(block => {
    if (block.type === 'table') return renderAuthoredTable(block, ctx)
    if (block.type !== 'paragraph' && block.type !== 'pageBreak') {
      throw new Error('Unsupported authored Word note body content')
    }
    return ctx.renderParagraph(block, undefined, undefined)
  })
  const firstParagraph = rendered.findIndex(fragment => fragment.startsWith('<w:p'))
  if (firstParagraph < 0) throw new Error('Word notes require at least one paragraph')
  if (firstParagraph !== 0) throw new Error('Word notes must begin with a paragraph')
  rendered[firstParagraph] = rendered[firstParagraph].replace(/^<w:p(\s[^>]*)?>/, open =>
    `${open}<w:r><w:rPr><w:rStyle w:val="${refStyle}"/></w:rPr><${refTag}/></w:r>`)
  return rendered.join('')
}
