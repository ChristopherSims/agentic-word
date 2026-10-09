/**
 * Complex OOXML table adapter: horizontal merges (gridSpan), vertical merges
 * (vMerge with generated continuation cells), nested tables, grid widths,
 * fixed/autofit layout, preferred width and repeat-header rows.
 *
 * Source-preserving rules:
 * - Unchanged rows are reused as raw XML; regenerated rows retain matched
 *   row/cell property elements; unmodeled properties stay in the package.
 * - Anything outside the modeled subset (fields, drawings, tracked changes,
 *   nonempty vMerge continuation properties/content, hMerge, section breaks,
 *   ambiguous grids) makes the whole table ineligible so the caller keeps it
 *   as an opaque preserved block.
 * - Block identities from the canonical model are the only edit authority;
 *   renderer-supplied offsets are never trusted.
 */
import { randomUUID } from 'crypto'
import { attribute, children, name, raw, escapeXml, parseXml, type XmlNode } from './xml'
import { isWordTableLayout, type WordTableLayout } from '../../shared/ooxml-complex-content'

export interface ModelNode {
  type: string; attrs?: Record<string, unknown>; text?: string
  marks?: unknown[]; content?: ModelNode[]
}

/** Paragraph helpers owned by the caller (word-fidelity), injected to avoid duplication. */
export interface ComplexTableAdapters {
  /** True when a w:p contains only plain modeled runs (text/line breaks). */
  editableParagraph(block: XmlNode): boolean
  importInline(block: XmlNode): ModelNode[]
  paragraphAttributes(block: XmlNode): Record<string, unknown>
  /** Render one paragraph (or pageBreak) against its captured source block. */
  renderParagraph(node: ModelNode, previous: ModelNode | undefined, block: XmlNode | undefined): string
}

const MAX_ROWS = 1000
const MAX_COLUMNS = 64
const MAX_CELLS = 10000

const isBlank = (node: XmlNode) => node.type === 'text' && !node.data.trim()
const elements = (node: XmlNode): XmlNode[] => children(node).filter(child => !isBlank(child))
const tagName = (node: XmlNode) => 'name' in node ? node.name : ''
const prefixOf = (node: XmlNode) => tagName(node).includes(':') ? tagName(node).split(':')[0] + ':' : ''
const text = (node: XmlNode): string => node.type === 'text' ? node.data : children(node).map(text).join('')

function mergeState(tc: XmlNode): { span: number; vertical: 'none' | 'restart' | 'continue' } | null {
  const tcPr = elements(tc).find(node => name(node) === 'w:tcPr')
  const props = tcPr ? elements(tcPr) : []
  if (props.some(node => name(node) === 'w:hMerge')) return null
  const spans = props.filter(node => name(node) === 'w:gridSpan')
  const merges = props.filter(node => name(node) === 'w:vMerge')
  if (spans.length > 1 || merges.length > 1) return null
  let span = 1
  if (spans.length) {
    const value = attribute(spans[0], 'val')
    if (!value || !/^\d+$/.test(value)) return null
    span = Number(value)
    if (span < 1 || span > MAX_COLUMNS) return null
  }
  let vertical: 'none' | 'restart' | 'continue' = 'none'
  if (merges.length) {
    const value = attribute(merges[0], 'val')
    if (value !== undefined && !['restart', 'continue'].includes(value)) return null
    vertical = value === 'restart' ? 'restart' : 'continue'
  }
  return { span, vertical }
}

/** Continuation cells must carry only vMerge/tcW properties and empty paragraphs. */
function continuationSimple(tc: XmlNode): boolean {
  const body = elements(tc).filter(node => name(node) !== 'w:tcPr')
  const tcPr = elements(tc).find(node => name(node) === 'w:tcPr')
  if (tcPr && elements(tcPr).some(node => !['w:vMerge', 'w:tcW', 'w:gridSpan'].includes(name(node)))) return false
  return body.length > 0 && body.every(node => name(node) === 'w:p' && elements(node).every(child =>
    name(child) === 'w:pPr' || (name(child) === 'w:r' && elements(child).every(grand =>
      name(grand) === 'w:rPr' || (name(grand) === 'w:t' && !text(grand))))))
}

function importCellBlocks(tc: XmlNode, adapters: ComplexTableAdapters): ModelNode[] | null {
  const body = elements(tc).filter(node => name(node) !== 'w:tcPr')
  if (!body.length) return null
  const content: ModelNode[] = []
  for (const child of body) {
    if (name(child) === 'w:p') {
      if (!adapters.editableParagraph(child)) return null
      const inline = adapters.importInline(child)
      content.push({ type: 'paragraph', attrs: { blockId: randomUUID(), ...adapters.paragraphAttributes(child) },
        ...(inline.length ? { content: inline } : {}) })
      continue
    }
    if (name(child) === 'w:tbl') {
      const nested = importComplexTable(child, -1, adapters)
      if (!nested) return null
      delete nested.attrs!.wordBlock
      content.push(nested)
      continue
    }
    return null
  }
  return content
}

const twipsToPixels = (twips: number): number | null => {
  const pixels = twips / 15
  return Number.isInteger(pixels) && pixels > 0 && pixels <= 2112 ? pixels : null
}

/** Import a merged/nested table, or return null so the caller preserves it opaquely. */
export function importComplexTable(block: XmlNode, index: number, adapters: ComplexTableAdapters): ModelNode | null {
  try {
    if (name(block) !== 'w:tbl') return null
    if (elements(block).some(node => !['w:tblPr', 'w:tblGrid', 'w:tr'].includes(name(node)))) return null
    const tblPr = elements(block).find(node => name(node) === 'w:tblPr')
    const grid = elements(block).find(node => name(node) === 'w:tblGrid')
    const columns = grid ? elements(grid).map(node => {
      if (name(node) !== 'w:gridCol') throw new Error('grid')
      const value = attribute(node, 'w')
      if (!value || !/^\d+$/.test(value)) throw new Error('grid')
      const width = Number(value)
      if (width <= 0 || width > 31680) throw new Error('grid')
      return width
    }) : []
    if (columns.length > MAX_COLUMNS) return null
    const layout: WordTableLayout = { version: 1, columns }
    if (tblPr) {
      const props = elements(tblPr)
      if (props.filter(node => name(node) === 'w:tblLayout').length > 1 ||
        props.filter(node => name(node) === 'w:tblW').length > 1 ||
        props.filter(node => name(node) === 'w:tblStyle').length > 1) return null
      const tblLayout = props.find(node => name(node) === 'w:tblLayout')
      if (tblLayout) {
        const value = attribute(tblLayout, 'type')
        if (value !== undefined && !['fixed', 'autofit'].includes(value)) return null
        if (value) layout.layout = value as 'fixed' | 'autofit'
      }
      const tblW = props.find(node => name(node) === 'w:tblW')
      if (tblW) {
        const value = attribute(tblW, 'w'), type = attribute(tblW, 'type')
        // Only dxa widths are modeled; pct/auto/nil stay preserved in the package.
        if (value !== undefined && (type === undefined || type === 'dxa') && /^\d+$/.test(value) &&
          Number(value) > 0 && Number(value) <= 31680) layout.width = Number(value)
      }
      const style = props.find(node => name(node) === 'w:tblStyle')
      const styleId = style && attribute(style, 'val')
      if (styleId) layout.styleId = styleId
    }
    if (!isWordTableLayout(layout)) return null
    const rows = elements(block).filter(node => name(node) === 'w:tr')
    if (!rows.length || rows.length > MAX_ROWS) return null
    let columnCount = columns.length
    // Active vertical merges keyed by starting grid column.
    let open = new Map<number, { span: number; cell: ModelNode }>()
    const modelRows: ModelNode[] = []
    let cellTotal = 0
    for (const row of rows) {
      if (elements(row).some(node => !['w:trPr', 'w:tblPrEx', 'w:tc'].includes(name(node)))) return null
      const trPr = elements(row).find(node => name(node) === 'w:trPr')
      const header = !!(trPr && elements(trPr).some(node => name(node) === 'w:tblHeader' &&
        !['0', 'false', 'off'].includes(attribute(node, 'val') || '')))
      const cells = elements(row).filter(node => name(node) === 'w:tc')
      if (!cells.length) return null
      const modelCells: ModelNode[] = []
      let cursor = 0
      const carried = new Map<number, { span: number; cell: ModelNode }>()
      for (const tc of cells) {
        const state = mergeState(tc)
        if (!state) return null
        if (state.vertical === 'continue') {
          const origin = open.get(cursor)
          if (!origin || origin.span !== state.span || !continuationSimple(tc)) return null
          origin.cell.attrs = { ...origin.cell.attrs, rowspan: Number(origin.cell.attrs?.rowspan || 1) + 1 }
          carried.set(cursor, origin)
          cursor += state.span
          continue
        }
        if (open.has(cursor)) return null // physical cell overlapping a merge column
        const content = importCellBlocks(tc, adapters)
        if (!content || ++cellTotal > MAX_CELLS) return null
        const attrs: Record<string, unknown> = { blockId: randomUUID() }
        if (state.span > 1) attrs.colspan = state.span
        const cell: ModelNode = { type: header ? 'tableHeader' : 'tableCell', attrs, content }
        modelCells.push(cell)
        if (state.vertical === 'restart') {
          attrs.rowspan = 1
          carried.set(cursor, { span: state.span, cell })
        }
        cursor += state.span
      }
      // Every merge open from a previous row needs a continuation in this row.
      for (const key of Array.from(open.keys())) if (!carried.has(key)) return null
      if (columnCount && cursor !== columnCount) return null
      if (!columnCount) {
        if (carried.size) return null // merges require a declared grid to be unambiguous
        columnCount = cursor
      }
      open = carried
      modelRows.push({ type: 'tableRow',
        attrs: { blockId: randomUUID(), ...(header ? { wordRepeatHeader: true } : {}) }, content: modelCells })
    }
    // A merge still open after the last row simply ends there; rowspan counts
    // only actual continuations, so dangling restarts degrade gracefully.
    if (columns.length) {
      for (const row of modelRows) {
        let cursor = 0
        for (const cell of row.content!) {
          const span = Number(cell.attrs?.colspan || 1)
          const widths = columns.slice(cursor, cursor + span).map(twipsToPixels)
          if (widths.every((width): width is number => width !== null)) cell.attrs = { ...cell.attrs, colwidth: widths }
          cursor += span
        }
      }
    }
    return { type: 'table', attrs: { wordBlock: index, blockId: randomUUID(), wordTableLayout: layout }, content: modelRows }
  } catch {
    return null
  }
}

/** Column count derived from modeled rows (used when the source has no tblGrid). */
function measureRows(rows: ModelNode[]): number {
  const open = new Map<number, { span: number; remaining: number }>()
  let count = 0
  for (const row of rows) {
    let cursor = 0
    const advance = () => {
      while (open.get(cursor)?.remaining) {
        const active = open.get(cursor)!
        active.remaining--
        cursor += active.span
      }
    }
    for (const cell of row.content || []) {
      advance()
      const span = Number(cell.attrs?.colspan || 1)
      const rowspan = Number(cell.attrs?.rowspan || 1)
      if (!Number.isInteger(span) || span < 1 || span > MAX_COLUMNS || !Number.isInteger(rowspan) || rowspan < 1) {
        throw new Error('Word table cell geometry is inconsistent')
      }
      if (rowspan > 1) open.set(cursor, { span, remaining: rowspan - 1 })
      cursor += span
    }
    advance()
    if (count && cursor !== count) throw new Error('Word table rows have inconsistent column counts')
    count = cursor
  }
  if (Array.from(open.values()).some(active => active.remaining > 0)) {
    throw new Error('Word table merge extends past the last row')
  }
  return count
}

interface PlacedCell {
  node: ModelNode | null // null marks a generated vMerge continuation slot
  column: number
  span: number
  continuation: boolean
}

/** Grid placement of modeled cells, including generated vertical continuations. */
function placeRows(rows: ModelNode[], columns: number): PlacedCell[][] {
  const open = new Map<number, { span: number; remaining: number }>()
  return rows.map(row => {
    const placed: PlacedCell[] = []
    let cursor = 0
    const advance = () => {
      while (open.get(cursor)?.remaining) {
        const active = open.get(cursor)!
        placed.push({ node: null, column: cursor, span: active.span, continuation: true })
        active.remaining--
        cursor += active.span
      }
    }
    for (const cell of row.content || []) {
      advance()
      const span = Number(cell.attrs?.colspan || 1)
      const rowspan = Number(cell.attrs?.rowspan || 1)
      if (!Number.isInteger(span) || span < 1 || cursor + span > columns || !Number.isInteger(rowspan) || rowspan < 1) {
        throw new Error('Word table cell geometry is inconsistent with the grid')
      }
      placed.push({ node: cell, column: cursor, span, continuation: false })
      if (rowspan > 1) open.set(cursor, { span, remaining: rowspan - 1 })
      cursor += span
    }
    advance()
    if (cursor !== columns) throw new Error('Word table row does not match the declared grid')
    return placed
  })
}

interface PropertyEdit { tag: string; xml?: string; remove?: boolean; after?: string }

/**
 * Rebuild a property container in one pass against original offsets.
 * `tag` is the resolved w:-name; generated elements adopt the container prefix.
 */
function editProperties(xml: string, container: XmlNode, edits: PropertyEdit[]): string {
  const containerXml = raw(xml, container)
  const kids = elements(container).map(child => ({ tag: name(child), xml: raw(xml, child) }))
  const prefix = prefixOf(container)
  const opening = containerXml.match(/^<[^>]+>/)![0]
  const openTag = opening.endsWith('/>') ? opening.slice(0, -2) + '>' : opening
  for (const edit of edits) {
    const local = edit.tag.split(':').pop()!
    const matches = kids.filter(kid => kid.tag === edit.tag)
    if (matches.length > 1) throw new Error('Duplicate Word table property')
    const generated = edit.xml ?? `<${prefix}${local} w:val="${escapeXml(edit.tag === 'w:tblHeader' ? '1' : '')}"/>`
    if (matches.length) {
      const index = kids.indexOf(matches[0])
      if (edit.remove) kids.splice(index, 1)
      else kids[index] = { tag: edit.tag, xml: generated }
    } else if (!edit.remove) {
      const anchor = edit.after ? kids.findIndex(kid => kid.tag === edit.after) : -1
      kids.splice(anchor >= 0 ? anchor + 1 : 0, 0, { tag: edit.tag, xml: generated })
    }
  }
  return `${openTag}${kids.map(kid => kid.xml).join('')}</${tagName(container)}>`
}

interface SourceCell { node: XmlNode; tcPr?: XmlNode; body: XmlNode[] }
interface SourceRow { node: XmlNode; trPr?: XmlNode; cells: SourceCell[] }

function sourceRows(block: XmlNode): SourceRow[] {
  return elements(block).filter(node => name(node) === 'w:tr').map(row => ({
    node: row,
    trPr: elements(row).find(item => name(item) === 'w:trPr'),
    cells: elements(row).filter(item => name(item) === 'w:tc').map(tc => ({
      node: tc,
      tcPr: elements(tc).find(item => name(item) === 'w:tcPr'),
      body: elements(tc).filter(item => ['w:p', 'w:tbl'].includes(name(item)))
    }))
  }))
}

/** Source cells in document order excluding vMerge continuations (matching model order). */
function modeledSourceCells(row: SourceRow): SourceCell[] {
  return row.cells.filter(cell => {
    if (!cell.tcPr) return true
    const merge = elements(cell.tcPr).find(node => name(node) === 'w:vMerge')
    return !merge || attribute(merge, 'val') === 'restart'
  })
}

function compileCell(cell: ModelNode, source: SourceCell | undefined, previousCell: ModelNode | undefined,
  columns: number[], column: number, prefix: string, ctx: { xml: string; wordNamespace: string }, adapters: ComplexTableAdapters): string {
  const span = Number(cell.attrs?.colspan || 1)
  const rowspan = Number(cell.attrs?.rowspan || 1)
  if (!['tableCell', 'tableHeader'].includes(cell.type)) throw new Error('Unsupported Word table cell type')
  let tcPrXml: string
  if (source?.tcPr) {
    const edits: PropertyEdit[] = [
      { tag: 'w:gridSpan', remove: span <= 1, xml: span > 1 ? `<${prefix}gridSpan w:val="${span}"/>` : undefined, after: 'w:tcW' },
      { tag: 'w:vMerge', remove: rowspan <= 1, xml: rowspan > 1 ? `<${prefix}vMerge w:val="restart"/>` : undefined, after: 'w:gridSpan' }
    ]
    if (columns.length) {
      const existing = elements(source.tcPr).find(node => name(node) === 'w:tcW')
      const type = existing ? attribute(existing, 'type') : undefined
      const width = columns.slice(column, column + span).reduce((sum, value) => sum + value, 0)
      // Percentage/auto cell widths are preserved; only dxa widths are rewritten.
      if (!existing || type === undefined || type === 'dxa') {
        edits.push({ tag: 'w:tcW', xml: `<${prefix}tcW w:w="${width}" w:type="dxa"/>` })
      }
    }
    tcPrXml = editProperties(ctx.xml, source.tcPr, edits)
  } else {
    const width = columns.length
      ? `<${prefix}tcW w:w="${columns.slice(column, column + span).reduce((sum, value) => sum + value, 0)}" w:type="dxa"/>` : ''
    tcPrXml = `<${prefix}tcPr>${width}${span > 1 ? `<${prefix}gridSpan w:val="${span}"/>` : ''}${rowspan > 1 ? `<${prefix}vMerge w:val="restart"/>` : ''}</${prefix}tcPr>`
  }
  const previousContent = previousCell?.content || []
  const used = new Set<ModelNode>()
  const rendered = (cell.content || []).map(child => {
    const previousChild = previousContent.find(candidate => !used.has(candidate) &&
      candidate.attrs?.blockId === child.attrs?.blockId && candidate.type === child.type)
    if (previousChild) used.add(previousChild)
    const sourceBlock = previousChild && source ? source.body[previousContent.indexOf(previousChild)] : undefined
    if (child.type === 'table') {
      if (!previousChild || !sourceBlock || name(sourceBlock) !== 'w:tbl') {
        throw new Error('New nested Word tables require a structural adapter')
      }
      return compileComplexTable(child, previousChild, sourceBlock, ctx, adapters)
    }
    if (child.type !== 'paragraph' && child.type !== 'pageBreak') throw new Error('Unsupported Word table cell content')
    if (previousChild && (!sourceBlock || name(sourceBlock) !== 'w:p')) throw new Error('Word table cell paragraph binding mismatch')
    return adapters.renderParagraph(child, previousChild, previousChild ? sourceBlock : undefined)
  })
  // Word requires at least one paragraph; a trailing table keeps its closing paragraph.
  const body = rendered.length ? rendered.join('') : `<${prefix}p/>`
  const opening = source ? raw(ctx.xml, source.node).match(/^<[^>]+>/)![0].replace(/\/>$/, '>') : `<${prefix}tc>`
  return `${opening}${tcPrXml}${body}</${source ? tagName(source.node) : prefix + 'tc'}>`
}

/**
 * Compile an edited complex table against its captured source block.
 * Returns replacement XML for the source table's exact byte range.
 * Throws whenever a requested change is outside the modeled subset.
 */
export function compileComplexTable(node: ModelNode, previous: ModelNode, block: XmlNode,
  ctx: { xml: string; wordNamespace: string }, adapters: ComplexTableAdapters): string {
  if (node.type !== 'table' || previous.type !== 'table' || name(block) !== 'w:tbl') {
    throw new Error('Word table source binding mismatch')
  }
  if (JSON.stringify(node) === JSON.stringify(previous)) return raw(ctx.xml, block)
  const layout = node.attrs?.wordTableLayout
  const before = previous.attrs?.wordTableLayout
  if (!isWordTableLayout(layout) || !isWordTableLayout(before)) throw new Error('Invalid Word table layout metadata')
  if ((layout.styleId ?? null) !== (before.styleId ?? null)) throw new Error('Word table style changes require a style adapter')
  if (layout.columns.length > MAX_COLUMNS) throw new Error('Word table column budget exceeded')
  const rows = node.content || []
  const previousRows = previous.content || []
  if (!rows.length || rows.length > MAX_ROWS) throw new Error('Word table row budget exceeded')
  if (rows.some(row => row.type !== 'tableRow')) throw new Error('Unsupported Word table content')
  const columnCount = layout.columns.length || before.columns.length || measureRows(previousRows)
  if (layout.columns.length !== before.columns.length) throw new Error('Word table grid column-count changes require a structural adapter')
  if (measureRows(rows) !== columnCount) throw new Error('Edited Word table does not match the declared grid')
  const merged = [...rows, ...previousRows].some(row => (row.content || []).some(cell => Number(cell.attrs?.rowspan || 1) > 1))
  if (merged && JSON.stringify(rows.map(row => row.attrs?.blockId)) !==
    JSON.stringify(previousRows.filter(row => rows.some(candidate => candidate.attrs?.blockId === row.attrs?.blockId)).map(row => row.attrs?.blockId))) {
    throw new Error('Vertically merged Word table rows cannot be reordered')
  }
  const placed = placeRows(rows, columnCount)
  const columns = layout.columns
  const columnsChanged = JSON.stringify(columns) !== JSON.stringify(before.columns)
  // Declared grid and modeled cell widths must agree so output stays consistent.
  if (columns.length) {
    for (const slot of placed.flat()) {
      if (slot.continuation || !slot.node) continue
      const widths = columns.slice(slot.column, slot.column + slot.span).map(twipsToPixels)
      const modeled = (slot.node.attrs?.colwidth as number[] | undefined) || []
      if (widths.every(width => width !== null) && JSON.stringify(widths) !== JSON.stringify(modeled)) {
        throw new Error('Word table column metadata mismatch')
      }
    }
  }
  const sources = sourceRows(block)
  if (sources.length !== previousRows.length) throw new Error('Word table baseline does not match source rows')
  const identities = new Set<unknown>()
  const collect = (items: ModelNode[]) => items.forEach(item => {
    const id = item.attrs?.blockId
    if (!id || identities.has(id)) throw new Error('Word table identity conflict')
    identities.add(id)
    if (item.content && item.type !== 'paragraph') collect(item.content)
  })
  collect(rows)
  const prefix = prefixOf(block)
  const previousById = new Map(previousRows.map(row => [row.attrs?.blockId, row]))
  const generated = rows.map((row, rowIndex) => {
    const previousRow = previousById.get(row.attrs?.blockId)
    const previousIndex = previousRow ? previousRows.indexOf(previousRow) : -1
    if (previousRow && JSON.stringify(row) === JSON.stringify(previousRow) && !columnsChanged) {
      return raw(ctx.xml, sources[previousIndex].node)
    }
    const source = previousRow ? sources[previousIndex] : undefined
    const header = row.attrs?.wordRepeatHeader === true
    if (header !== row.content!.every(cell => cell.type === 'tableHeader')) {
      throw new Error('Word table header cells and the repeat-header flag must change together')
    }
    let trPrXml = ''
    if (source?.trPr) {
      const hasFlag = elements(source.trPr).some(item => name(item) === 'w:tblHeader' &&
        !['0', 'false', 'off'].includes(attribute(item, 'val') || ''))
      trPrXml = hasFlag === header ? raw(ctx.xml, source.trPr) : editProperties(ctx.xml, source.trPr,
        [{ tag: 'w:tblHeader', remove: !header, xml: `<${prefix}tblHeader/>` }])
    } else if (header) {
      trPrXml = `<${prefix}trPr><${prefix}tblHeader/></${prefix}trPr>`
    }
    const previousCells = previousRow?.content || []
    // Same-shape rows must retain positional cell identities; merges/splits
    // change the cell count and legitimately introduce unbound cells.
    if (previousRow && previousCells.length === row.content!.length) {
      row.content!.forEach((cell, cellIndex) => {
        if (cell.attrs?.blockId !== previousCells[cellIndex].attrs?.blockId) {
          throw new Error('Word table cell identities changed')
        }
      })
    }
    const used = new Set<ModelNode>()
    const sourceCells = source ? modeledSourceCells(source) : []
    const cellsXml = placed[rowIndex].map(slot => {
      if (slot.continuation) {
        const width = columns.length
          ? `<${prefix}tcW w:w="${columns.slice(slot.column, slot.column + slot.span).reduce((sum, value) => sum + value, 0)}" w:type="dxa"/>` : ''
        return `<${prefix}tc><${prefix}tcPr>${width}${slot.span > 1 ? `<${prefix}gridSpan w:val="${slot.span}"/>` : ''}<${prefix}vMerge/></${prefix}tcPr><${prefix}p/></${prefix}tc>`
      }
      const cell = slot.node!
      const previousCell = previousCells.find(candidate => !used.has(candidate) && candidate.attrs?.blockId === cell.attrs?.blockId)
      if (previousCell) used.add(previousCell)
      const sourceCell = previousCell && source ? sourceCells[previousCells.indexOf(previousCell)] : undefined
      if (previousCell && !sourceCell) throw new Error('Word table cell binding mismatch')
      return compileCell(cell, sourceCell, previousCell, columns, slot.column, prefix, ctx, adapters)
    }).join('')
    const opening = source ? raw(ctx.xml, source.node).match(/^<[^>]+>/)![0].replace(/\/>$/, '>') : `<${prefix}tr>`
    return `${opening}${trPrXml}${cellsXml}</${source ? tagName(source.node) : prefix + 'tr'}>`
  })
  let tblPrXml = ''
  const tblPr = elements(block).find(item => name(item) === 'w:tblPr')
  const edits: PropertyEdit[] = []
  if ((layout.layout ?? null) !== (before.layout ?? null)) {
    edits.push({ tag: 'w:tblLayout', xml: layout.layout ? `<${prefix}tblLayout w:type="${layout.layout}"/>` : undefined,
      remove: !layout.layout, after: 'w:tblW' })
  }
  if ((layout.width ?? null) !== (before.width ?? null)) {
    const existing = tblPr && elements(tblPr).find(item => name(item) === 'w:tblW')
    const type = existing ? attribute(existing, 'type') : undefined
    if (existing && type !== undefined && type !== 'dxa') {
      throw new Error('Percentage Word table widths are preserved, not editable')
    }
    edits.push({ tag: 'w:tblW', remove: layout.width === undefined,
      xml: layout.width === undefined ? undefined : `<${prefix}tblW w:w="${layout.width}" w:type="dxa"/>` })
  }
  if (tblPr) {
    tblPrXml = edits.length ? editProperties(ctx.xml, tblPr, edits) : raw(ctx.xml, tblPr)
  } else if (edits.length) {
    throw new Error('Adding Word table properties requires an existing tblPr')
  }
  const grid = elements(block).find(item => name(item) === 'w:tblGrid')
  let gridXml = ''
  if (columnsChanged) {
    if (!grid || !columns.length) throw new Error('Word table grid changes require a declared grid')
    gridXml = `<${prefix}tblGrid>${columns.map(width => `<${prefix}gridCol w:w="${width}"/>`).join('')}</${prefix}tblGrid>`
  } else if (grid) {
    gridXml = raw(ctx.xml, grid)
  }
  const opening = raw(ctx.xml, block).match(/^<[^>]+>/)![0].replace(/\/>$/, '>')
  const boundOpening = prefix || opening.includes('xmlns:w=') ? opening :
    opening.replace(/>$/, ` xmlns:w="${escapeXml(ctx.wordNamespace)}">`)
  return `${boundOpening}${tblPrXml}${gridXml}${generated.join('')}</${tagName(block)}>`
}

/** Parse a standalone table fragment for verification (namespaces bound on the wrapper). */
export function parseTableFragment(xml: string, wordNamespace: string): XmlNode {
  const wrapped = `<w:document xmlns:w="${wordNamespace}"><w:body>${xml}</w:body></w:document>`
  const parsed = parseXml(wrapped)
  const document = parsed.children.find(node => name(node) === 'w:document')!
  const body = children(document).find(node => name(node) === 'w:body')!
  const tables = elements(body).filter(node => name(node) === 'w:tbl')
  if (tables.length !== 1 || elements(body).length !== 1) throw new Error('Word table fragment is not a single table')
  return tables[0]
}
