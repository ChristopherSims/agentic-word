import { Extension } from '@tiptap/core'
import { Plugin, PluginKey } from '@tiptap/pm/state'
import { Decoration, DecorationSet } from '@tiptap/pm/view'
import type { EditorView } from '@tiptap/pm/view'
import type { Node as ProseMirrorNode } from '@tiptap/pm/model'
import {
  editorTableRowPage,
  planEditorPageFlow,
  type EditorPageBreak,
  type EditorPageFlowPlan,
  type EditorPageFragment,
  type EditorPageGeometry,
  type EditorPageTableRow,
  type EditorPageTableRowSlice
} from '../utils/editor-page-layout'
import { resolveEditorPageSections, type EditorPageSectionResolution } from '../utils/editor-pagination-sections'
import {
  notePageReservations, sameNoteReservations,
  type EditorPageNote, type EditorPageNoteReference
} from '../utils/editor-note-reservation'
import {
  INLINE_PAGE_BREAK_NODE, inlinePageBreakSplits, mergeInlineBreakLineStarts
} from '../utils/inline-page-break-layout'
import { measureWordBodyTabDecorations } from './word-body-tab'
import { isWordNotes } from '../../shared/ooxml-complex-content'

export const editorPaginationKey = new PluginKey<DecorationSet>('editorPagination')

/** Smallest body area a page keeps below its reserved note area. */
const MIN_BODY_PX = 96
/** Bounded fixed-point passes for measured note reservations. */
const NOTE_REFLOW_PASSES = 3
/** Inline atoms whose measured rect can exceed their line box. */
const INLINE_OBJECT_TYPES = new Set(['image', 'inlineImage', 'anchoredImage'])

/** Measured editing flow. Positions are editing positions, never document nodes. */
interface MeasuredFlow {
  fragments: EditorPageFragment[]
  notes: EditorPageNote[]
  /** Note id -> measured flow position whose line owns its reference. */
  referenceFragments: Map<string, EditorPageNoteReference>
  limitations: string[]
}

/**
 * Measured row index owning `pos` inside a table fragment. Rows are measured in
 * document order, and a vertically merged group is measured as its first row,
 * so the last row starting at or before `pos` is the row the reference sits in.
 */
function tableRowAt(rows: ReadonlyArray<EditorPageTableRow>, pos: number): number | undefined {
  let lo = 0, hi = rows.length - 1, found = -1
  while (lo <= hi) {
    const mid = (lo + hi) >> 1
    if (rows[mid].pos <= pos) { found = mid; lo = mid + 1 } else hi = mid - 1
  }
  return found < 0 ? undefined : found
}

/**
 * Measure the unfragmented editable flow: text lines (union of the caret rect
 * and any inline drawing it owns), table rows as safe break boundaries, atomic
 * objects and container blocks. Source-owned section geometry and note
 * bindings come from the canonical doc attrs; nothing is inferred from DOM
 * structure that the model does not prove.
 */
function measureFlow(view: EditorView, resolution: EditorPageSectionResolution): MeasuredFlow {
  const origin = view.dom.getBoundingClientRect().top
  const fragments: EditorPageFragment[] = []
  const limitations = new Set<string>()
  const sectionFor = (index: number): number => resolution.blockSections[index] ?? 0
  let forced = false

  const rectOf = (dom: Node | null): { top: number; bottom: number } | null => {
    if (!(dom instanceof HTMLElement)) return null
    const rect = dom.getBoundingClientRect()
    return { top: rect.top - origin, bottom: rect.bottom - origin }
  }

  const columned = resolution.sections.map(section => (section.columns?.count ?? 1) > 1)

  const measureTextblock = (node: ProseMirrorNode, pos: number, section: number,
    blockFrom: number, blockTo: number, before: boolean, inNote = false): void => {
    const keepWithNext = node.attrs.keepWithNext === true
    const keepLines = node.attrs.wordParagraphFormat?.keepLines === true
    const end = pos + node.nodeSize - 1
    // Inline manual page breaks: positions right after each atom, where the
    // following content must start a new page. Honored only where the flow
    // can prove the split; every refused context is disclosed, never silently
    // degraded to a line break.
    const breakSplits = inlinePageBreakSplits(node, pos)
    const honorBreaks = breakSplits.length > 0 && !inNote && !columned[section]
    if (breakSplits.length) {
      if (inNote) limitations.add('inlinePageBreakInNoteUnsupported')
      else if (columned[section]) limitations.add('inlinePageBreakInColumnsUnsupported')
      else if (keepLines) limitations.add('inlinePageBreakKeepLinesOverridden')
    }
    // A columned block is measured as one unit: the browser flows the CSS
    // columns and the vertical line walk (which assumes monotonic tops) is
    // not valid inside them. Mid-block column splits stay unprovable.
    if (columned[section] || (keepLines && !honorBreaks)) {
      const rect = rectOf(view.nodeDOM(pos))
      if (rect) {
        fragments.push({
          pos, top: rect.top, bottom: rect.bottom, blockFrom, blockTo, breakBefore: before,
          ...(keepLines ? { keepLines: true } : {}),
          ...(keepWithNext ? { keepWithNext: true } : {}), section
        })
      } else limitations.add('blockMeasurementUnavailable')
      return
    }
    const inlineRects: Array<{ from: number; to: number; rect: { top: number; bottom: number } }> = []
    node.descendants((child, childPos) => {
      if (!child.isInline || !child.isAtom || !INLINE_OBJECT_TYPES.has(child.type.name)) return true
      const rect = rectOf(view.nodeDOM(pos + childPos))
      if (rect) inlineRects.push({ from: pos + childPos, to: pos + childPos + child.nodeSize, rect })
      return true
    })
    const lineStarts: number[] = []
    let cursor = pos + 1
    lineStarts.push(cursor)
    while (cursor < end) {
      const rect = view.coordsAtPos(cursor, 1)
      // Find the next visual line without measuring every character.
      let lo = cursor + 1, hi = end
      while (lo < hi) {
        const mid = Math.floor((lo + hi) / 2)
        if (view.coordsAtPos(mid, 1).top > rect.top + 0.5) hi = mid
        else lo = mid + 1
      }
      if (lo >= end) break
      cursor = lo
      lineStarts.push(cursor)
    }
    // The atom renders as a line-ending <br>, so the position after it is a
    // natural line start; the merge only adds it defensively and marks which
    // fragments force a page. A trailing break moves the NEXT block.
    const naturalStarts = new Set(lineStarts)
    const inlineBreaks = honorBreaks
      ? mergeInlineBreakLineStarts(lineStarts, breakSplits, end)
      : { lineStarts, forcedBreaks: new Set<number>(), trailingBreak: false }
    if (inlineBreaks.trailingBreak) forced = true
    const measuredStarts = inlineBreaks.lineStarts
    measuredStarts.forEach((start, index) => {
      const next = measuredStarts[index + 1] ?? end
      const rect = view.coordsAtPos(start, 1)
      let top = rect.top - origin, bottom = rect.bottom - origin
      for (const inline of inlineRects) {
        if (inline.to <= start || inline.from >= next) continue
        top = Math.min(top, inline.rect.top)
        bottom = Math.max(bottom, inline.rect.bottom)
      }
      const forcedBreak = inlineBreaks.forcedBreaks.has(start)
      if (forcedBreak && !naturalStarts.has(start) && index > 0) {
        // Defensive: a split that did not land on a natural line start is
        // anchored to the bottom of the line the atom truncates, so the
        // planned gap starts exactly below it.
        const previous = fragments[fragments.length - 1]
        if (previous && previous.blockFrom === blockFrom) { top = previous.bottom; bottom = previous.bottom }
      }
      fragments.push({
        pos: start, top, bottom, blockFrom, blockTo,
        ...((index === 0 && before) || forcedBreak ? { breakBefore: true } : {}),
        ...(index === 0 && keepWithNext ? { keepWithNext: true } : {}),
        section
      })
    })
  }

  const measureRowSlices = (
    row: ProseMirrorNode,
    rowPos: number,
    rowTop: number,
    rowBottom: number
  ): EditorPageTableRowSlice[] | undefined => {
    const perCell: Array<Array<{ pos: number; top: number; bottom: number }>> = []
    row.forEach((cell, cellOffset) => {
      const cellPos = rowPos + 1 + cellOffset
      const slices: Array<{ pos: number; top: number; bottom: number }> = []
      cell.forEach((block, blockOffset) => {
        const blockPos = cellPos + 1 + blockOffset
        if (block.isTextblock) {
          const start = blockPos + 1
          const end = blockPos + block.nodeSize - 1
          if (start >= end) {
            const rect = view.coordsAtPos(start, 1)
            slices.push({ pos: blockPos, top: rect.top - origin, bottom: rect.bottom - origin })
            return
          }
          const firstRect = view.coordsAtPos(start, 1)
          const lastRect = view.coordsAtPos(end, -1)
          if (Math.abs(lastRect.top - firstRect.top) <= 0.5) {
            slices.push({
              pos: start,
              top: firstRect.top - origin,
              bottom: Math.max(firstRect.bottom, lastRect.bottom) - origin
            })
            return
          }
          const lineStarts: number[] = [start]
          let cursor = start
          while (cursor < end) {
            const rect = view.coordsAtPos(cursor, 1)
            let lo = cursor + 1, hi = end
            while (lo < hi) {
              const mid = Math.floor((lo + hi) / 2)
              if (view.coordsAtPos(mid, 1).top > rect.top + 0.5) hi = mid
              else lo = mid + 1
            }
            if (lo >= end) break
            cursor = lo
            lineStarts.push(cursor)
          }
          lineStarts.forEach(lineStart => {
            const rect = view.coordsAtPos(lineStart, 1)
            slices.push({ pos: lineStart, top: rect.top - origin, bottom: rect.bottom - origin })
          })
          return
        }
        const rect = rectOf(view.nodeDOM(blockPos))
        if (rect) slices.push({ pos: blockPos, top: rect.top, bottom: rect.bottom })
      })
      if (slices.length) perCell.push(slices)
    })
    if (!perCell.length) return undefined
    let primaryIndex = 0
    for (let index = 1; index < perCell.length; index++) {
      if (perCell[index].length > perCell[primaryIndex].length) primaryIndex = index
    }
    const primary = perCell[primaryIndex]
    if (primary.length <= 1) return undefined
    const siblings = perCell.filter((_, index) => index !== primaryIndex)
    return primary.map((slice, index) => {
      const cells: Array<{ pos: number; top: number }> = [{ pos: slice.pos, top: slice.top }]
      if (index > 0) {
        for (const sibling of siblings) {
          const match = sibling.find(candidate => candidate.top >= slice.top - 4) ??
            (index < sibling.length ? sibling[index] : undefined)
          if (match) cells.push({ pos: match.pos, top: match.top })
        }
      }
      return {
        pos: slice.pos,
        top: index === 0 ? Math.min(rowTop, slice.top) : slice.top,
        bottom: index === primary.length - 1 ? Math.max(rowBottom, slice.bottom) : slice.bottom,
        ...(cells.length > 1 ? { cells } : {})
      }
    })
  }

  const measureTable = (node: ProseMirrorNode, pos: number, section: number,
    blockFrom: number, blockTo: number, before: boolean): void => {
    // An inline page break inside a cell cannot be honored by row-boundary
    // pagination; it is disclosed, never silently treated as a line break.
    let cellBreak = false
    node.descendants(child => {
      if (child.type.name === INLINE_PAGE_BREAK_NODE) cellBreak = true
      return !cellBreak
    })
    if (cellBreak) limitations.add('inlinePageBreakInTableUnsupported')
    // The resizable table node view renders `div.tableWrapper > table > tbody`.
    const dom = view.nodeDOM(pos)
    const tableElement = dom instanceof HTMLTableElement ? dom
      : dom instanceof HTMLElement ? dom.querySelector(':scope > table') : null
    const rect = rectOf(tableElement ?? dom)
    const firstRow = node.firstChild
    if (!tableElement || !rect || !firstRow) {
      limitations.add('tableRowMeasurementUnavailable')
      if (rect) fragments.push({ pos, top: rect.top, bottom: rect.bottom, blockFrom, blockTo, breakBefore: before, section })
      return
    }
    const rows = Array.from(tableElement.querySelectorAll(':scope > tbody > tr, :scope > thead > tr, :scope > tfoot > tr, :scope > tr'))
      .filter(row => !row.hasAttribute('data-editor-page-gap'))
    if (rows.length !== node.childCount) {
      limitations.add('tableRowMeasurementUnavailable')
      fragments.push({ pos, top: rect.top, bottom: rect.bottom, blockFrom, blockTo, breakBefore: before, section })
      return
    }
    if (columned[section]) {
      // A table inside a multi-column section cannot be split into columns by
      // the display; it stays a full-width measured flow.
      limitations.add('sectionColumnsTableUnsupported')
    }
    const sectionGeometry = (resolution.sections[section] ?? resolution.sections[0])?.geometry
    const sectionBody = sectionGeometry ? sectionGeometry.height - sectionGeometry.top - sectionGeometry.bottom : MIN_BODY_PX
    const measured: EditorPageTableRow[] = []
    let headerRows = 0
    let columns = 1
    let rowPos = pos + 1
    let groupUntil = 0
    node.forEach((row, _offset, rowIndex) => {
      if (row.attrs.wordRepeatHeader === true) {
        // `w:tblHeader` is only repeatable as a leading run of rows.
        if (rowIndex === headerRows) headerRows += 1
        else limitations.add('tableHeaderMisplaced')
      }
      let width = 0
      let spanUntil = rowIndex + 1
      row.forEach(cell => {
        width += Math.max(1, Number(cell.attrs.colspan) || 1)
        spanUntil = Math.max(spanUntil, rowIndex + Math.max(1, Number(cell.attrs.rowspan) || 1))
      })
      columns = Math.max(columns, width)
      const rowRect = rows[rowIndex]?.getBoundingClientRect()
      const top = rowRect ? rowRect.top - origin : rect.top
      const bottom = rowRect ? rowRect.bottom - origin : rect.bottom
      const cantSplit = row.attrs.cantSplit === true || row.attrs.wordCantSplit === true
      const merged = rowIndex < groupUntil || spanUntil > rowIndex + 1
      // A decoration row must never bisect a vertically merged cell.
      if (rowIndex < groupUntil) {
        measured[measured.length - 1].bottom = bottom
        delete measured[measured.length - 1].slices
      } else {
        const slices = !cantSplit && !merged && bottom - top > sectionBody
          ? measureRowSlices(row, rowPos, top, bottom)
          : undefined
        measured.push({
          pos: rowPos, top, bottom,
          ...(cantSplit ? { cantSplit: true } : {}),
          ...(slices ? { slices } : {})
        })
      }
      groupUntil = Math.max(groupUntil, spanUntil)
      rowPos += row.nodeSize
    })
    fragments.push({
      pos, top: rect.top, bottom: rect.bottom, blockFrom, blockTo, breakBefore: before, section,
      table: { rows: measured, columns, ...(headerRows ? { headerRows } : {}) }
    })
  }

  const visitBlock = (node: ProseMirrorNode, pos: number, section: number, pending: boolean,
    blockFrom: number, blockTo: number, inNote = false): void => {
    const before = pending || node.attrs.pageBreakBefore === true
    if (node.type.name === 'pageBreak') { forced = true; return }
    if (node.type.name === 'sectionBreak') {
      if ((node.attrs.sectionType ?? 'nextPage') === 'nextPage') forced = true
      if (node.attrs.orientation === 'landscape') limitations.add('sectionBreakOrientationUnsupported')
      return
    }
    // Note bodies reserve a measured page-bottom area; a page break inside a
    // note is meaningless there and is disclosed, never honored.
    const childInNote = inNote || node.type.name === 'footnoteContent' || node.type.name === 'wordNoteBody'
    if (node.type.name === 'table') { measureTable(node, pos, section, blockFrom, blockTo, before); return }
    if (node.isTextblock) { measureTextblock(node, pos, section, blockFrom, blockTo, before, inNote); return }
    if (node.isAtom) {
      const rect = rectOf(view.nodeDOM(pos))
      if (rect) {
        fragments.push({
          pos, top: rect.top, bottom: rect.bottom, blockFrom, blockTo, breakBefore: before,
          ...(node.attrs.keepWithNext === true ? { keepWithNext: true } : {}), section
        })
      } else limitations.add('blockMeasurementUnavailable')
      return
    }
    let first = true
    node.forEach((child, offset) => {
      const childPending = forced || (first ? before : false)
      forced = false
      visitBlock(child, pos + 1 + offset, section, childPending, blockFrom, blockTo, childInNote)
      first = false
    })
  }

  let blockIndex = -1
  view.state.doc.forEach((node, offset) => {
    blockIndex += 1
    const pending = forced
    forced = false
    visitBlock(node, offset, sectionFor(blockIndex), pending, offset, offset + node.nodeSize)
  })
  if (forced) {
    const last = fragments[fragments.length - 1]
    fragments.push({
      pos: view.state.doc.content.size, top: last?.bottom ?? 0, bottom: last?.bottom ?? 0,
      breakBefore: true, section: sectionFor(blockIndex)
    })
  }

  const noteHeights = new Map<string, number>()
  const referencePositions: Array<{ id: string; pos: number }> = []
  view.state.doc.descendants((node, pos) => {
    if (node.type.name === 'footnoteReference' && typeof node.attrs.id === 'string') {
      referencePositions.push({ id: node.attrs.id, pos })
    }
    return true
  })
  view.state.doc.forEach((node, offset) => {
    const id = node.type.name === 'footnoteContent' ? node.attrs.id
      : node.type.name === 'wordNoteBody' ? (node.attrs.wordNoteBody?.id ?? node.attrs.id) : null
    if (typeof id !== 'string' || !id) return
    const rect = rectOf(view.nodeDOM(offset))
    if (rect) noteHeights.set(id, Math.max(noteHeights.get(id) ?? 0, rect.bottom - rect.top))
  })
  const catalog = isWordNotes(view.state.doc.attrs.wordNotes) ? view.state.doc.attrs.wordNotes : null
  const notes: EditorPageNote[] = []
  for (const [id, height] of noteHeights) {
    const binding = catalog?.footnotes?.notes.find(note => note.id === id)
    const position = catalog?.footnotes?.pos
    notes.push({ id, height, reserve: !!binding && position !== 'sectEnd' && position !== 'docEnd' })
  }
  const referenceFragments = new Map<string, EditorPageNoteReference>()
  for (const reference of referencePositions) {
    if (referenceFragments.has(reference.id)) continue
    let lo = 0, hi = fragments.length - 1, found = -1
    while (lo <= hi) {
      const mid = (lo + hi) >> 1
      if (fragments[mid].pos <= reference.pos) { found = mid; lo = mid + 1 } else hi = mid - 1
    }
    if (found < 0) continue
    const owner = fragments[found]
    const row = owner.table ? tableRowAt(owner.table.rows, reference.pos) : undefined
    referenceFragments.set(reference.id, row === undefined ? { fragment: found } : { fragment: found, row })
  }
  return { fragments, notes, referenceFragments, limitations: Array.from(limitations) }
}

/**
 * Display-only repeated table header: clones of the leading `w:tblHeader`
 * rows, anchored to the bottom of a row gap (the top of the next page). The
 * clone is strictly aria-hidden and non-editable, lives only inside the
 * widget DOM, and never enters the canonical document, serialized HTML or
 * undo history.
 */
function cloneTableHeader(view: EditorView, pos: number, rows: number): HTMLElement | null {
  const dom = view.nodeDOM(pos)
  const table = dom instanceof HTMLTableElement ? dom
    : dom instanceof HTMLElement ? dom.querySelector(':scope > table') : null
  if (!table) return null
  const sourceRows = Array.from(
    table.querySelectorAll(':scope > tbody > tr, :scope > thead > tr, :scope > tfoot > tr, :scope > tr')
  ).filter(row => !row.hasAttribute('data-editor-page-gap')).slice(0, rows)
  if (sourceRows.length !== rows) return null
  const wrapper = document.createElement('div')
  wrapper.className = 'lexicon-editor-repeat-header'
  wrapper.setAttribute('aria-hidden', 'true')
  wrapper.setAttribute('contenteditable', 'false')
  wrapper.dataset.editorPageRepeatHeader = 'true'
  wrapper.style.cssText = 'position:absolute;left:0;right:0;bottom:0;overflow:hidden'
  const clone = document.createElement('table')
  clone.className = 'lexicon-editor-repeat-header-table'
  clone.style.cssText = 'width:100%;table-layout:fixed;border-collapse:collapse'
  const body = document.createElement('tbody')
  for (const row of sourceRows) body.appendChild(row.cloneNode(true))
  clone.appendChild(body)
  wrapper.appendChild(clone)
  return wrapper
}

/** Display-only page gap: a spacer in flow, a full-width row inside a table. */
function createPageGap(entry: EditorPageBreak, ordinal: number, heterogeneous: boolean,
  columns?: number, header?: () => HTMLElement | null): HTMLElement {
  if (entry.kind === 'row') {
    const row = document.createElement('tr')
    row.className = 'lexicon-editor-page-gap'
    row.setAttribute('aria-hidden', 'true')
    row.dataset.editorPageGap = String(ordinal)
    row.dataset.editorPageGapKind = 'row'
    const cell = document.createElement('td')
    cell.className = 'lexicon-editor-page-gap-cell'
    cell.colSpan = Math.max(1, columns ?? 1)
    cell.style.height = `${entry.height}px`
    const repeat = header?.()
    if (repeat) {
      cell.style.position = 'relative'
      cell.appendChild(repeat)
    }
    if (heterogeneous) paintPageBands(cell, entry)
    row.appendChild(cell)
    return row
  }
  const spacer = document.createElement('span')
  spacer.className = 'lexicon-editor-page-gap'
  spacer.contentEditable = 'false'
  spacer.setAttribute('aria-hidden', 'true')
  spacer.dataset.editorPageGap = String(ordinal)
  if (entry.kind === 'cell') spacer.dataset.editorPageGapKind = 'cell'
  spacer.style.height = `${entry.height}px`
  if (heterogeneous) paintPageBands(spacer, entry)
  return spacer
}

function createCompanionCellGap(height: number, ordinal: number): HTMLElement {
  const spacer = document.createElement('span')
  spacer.className = 'lexicon-editor-page-gap lexicon-editor-page-gap-companion'
  spacer.contentEditable = 'false'
  spacer.setAttribute('aria-hidden', 'true')
  spacer.dataset.editorPageGapCompanion = String(ordinal)
  spacer.dataset.editorPageGapKind = 'cell'
  spacer.style.height = `${height}px`
  return spacer
}

function paintPageBands(host: HTMLElement, entry: EditorPageBreak): void {
  for (const band of entry.bands ?? []) {
    const child = document.createElement('span')
    child.className = 'lexicon-editor-page-gap-band'
    child.setAttribute('aria-hidden', 'true')
    child.style.top = `${band.top}px`
    child.style.height = `${band.height}px`
    if (band.width !== undefined) child.style.width = `${band.width}px`
    host.appendChild(child)
  }
}

export const EditorPagination = Extension.create<{
  geometry: (doc: ProseMirrorNode) => EditorPageGeometry
  sections: (doc: ProseMirrorNode, fallback: EditorPageGeometry) => EditorPageSectionResolution
  onPageCount: (count: number) => void
  onLimitations: (limitations: string[]) => void
}>({
  name: 'editorPagination',
  addOptions() {
    return {
      geometry: () => ({ width: 816, height: 1056, top: 40, bottom: 40, left: 40, right: 40, gap: 24 }),
      sections: (doc, fallback) => resolveEditorPageSections(doc, fallback),
      onPageCount: () => {},
      onLimitations: () => {}
    }
  },
  addProseMirrorPlugins() {
    const options = this.options
    return [new Plugin({
      key: editorPaginationKey,
      state: {
        init: () => DecorationSet.empty,
        apply: (tr, previous) => tr.getMeta(editorPaginationKey) instanceof DecorationSet
          ? tr.getMeta(editorPaginationKey) : previous.map(tr.mapping, tr.doc)
      },
      props: { decorations: state => editorPaginationKey.getState(state) },
      view(view) {
        let timer: ReturnType<typeof setTimeout> | undefined
        let measuring = false, destroyed = false, lastGeometry = '', lastCount = 0
        let lastLimitations: string | null = null
        // Display-only measured body-tab widths, cached per paragraph
        // signature so an unchanged tab paragraph costs no DOM reads.
        const wordBodyTabCache = new Map<string, Array<{ widthPx: number; stopPx: number }>>()
        // Paint a full sheet immediately. Only measured fragmentation needs
        // the idle budget; page geometry needs no DOM reads or transactions.
        const applyGeometry = (geometry: EditorPageGeometry): void => {
          lastGeometry = JSON.stringify(geometry)
          view.dom.classList.add('lexicon-paginated-editor')
          for (const [name, value] of Object.entries(geometry)) {
            view.dom.style.setProperty(`--editor-page-${name}`, `${value}px`)
          }
          view.dom.style.minHeight = `${geometry.height}px`
        }
        // Note areas are a bounded fixed point: reservations move content,
        // which moves the page a reference lands on.
        const planFor = (measured: MeasuredFlow, resolution: EditorPageSectionResolution): { plan: EditorPageFlowPlan; limitations: string[] } => {
          const reservable = measured.notes.some(note => note.reserve && measured.referenceFragments.has(note.id))
          let reservations: number[] = []
          let plan = planEditorPageFlow(measured.fragments, resolution.sections, {
            pageReservations: reservations, needFragmentPages: reservable, minBodyHeight: MIN_BODY_PX
          })
          if (!reservable) return { plan, limitations: [] }
          // A reference inside a table reserves the page that measured row
          // actually lands on, not the page the table started on.
          const tableRowPage = (fragment: number, row: number): number | undefined =>
            editorTableRowPage(plan, fragment, row)
          for (let pass = 0; pass < NOTE_REFLOW_PASSES; pass++) {
            const next = notePageReservations(measured.notes, measured.referenceFragments,
              plan.fragmentPages, plan.pageBodyHeights, MIN_BODY_PX, tableRowPage)
            if (sameNoteReservations(next, reservations)) return { plan, limitations: [] }
            reservations = next
            plan = planEditorPageFlow(measured.fragments, resolution.sections, {
              pageReservations: reservations, needFragmentPages: true, minBodyHeight: MIN_BODY_PX
            })
          }
          // Never oscillate: show the unreserved flow and say why.
          return {
            plan: planEditorPageFlow(measured.fragments, resolution.sections, {
              needFragmentPages: true, minBodyHeight: MIN_BODY_PX
            }),
            limitations: ['noteReservationUnstable']
          }
        }
        /**
         * Display-only CSS column styling for equal-width multi-column
         * sections (`w:cols`). Applied in a metadata-only pre-pass before
         * measurement, so the measured block rects already reflect the real
         * browser column layout. Never enters the document, HTML or history.
         */
        const columnDecorations = (resolution: EditorPageSectionResolution): Decoration[] => {
          const decorations: Decoration[] = []
          let blockIndex = -1
          view.state.doc.forEach((node, offset) => {
            blockIndex += 1
            const columns = resolution.sections[resolution.blockSections[blockIndex] ?? 0]?.columns
            if (!columns || columns.count < 2 || !node.isTextblock) return
            if (columns.widths && columns.widths.length === columns.count) {
              const gaps = columns.gaps && columns.gaps.length === columns.count - 1
                ? columns.gaps
                : new Array<number>(columns.count - 1).fill(columns.gap)
              const offsets: number[] = []
              let cursor = 0
              for (let index = 0; index < columns.widths.length; index++) {
                offsets.push(Number(cursor.toFixed(2)))
                cursor += columns.widths[index] + (gaps[index] ?? 0)
              }
              const totalWidth = Number((columns.widths.reduce((sum, width) => sum + width, 0) +
                gaps.reduce((sum, gap) => sum + gap, 0)).toFixed(2))
              const avgGap = gaps.length
                ? Number((gaps.reduce((sum, gap) => sum + gap, 0) / gaps.length).toFixed(2))
                : columns.gap
              const widthsText = columns.widths.map(width => Number(width.toFixed(2))).join(',')
              const gapsText = gaps.map(gap => Number(gap.toFixed(2))).join(',')
              decorations.push(Decoration.node(offset, offset + node.nodeSize, {
                'data-editor-columns': String(columns.count),
                'data-editor-column-widths': widthsText,
                'data-editor-column-gaps': gapsText,
                'data-editor-column-offsets': offsets.join(','),
                style: `column-count:${columns.count};column-gap:${avgGap}px;width:${totalWidth}px;max-width:100%` +
                  `;--editor-column-widths:${columns.widths.map(width => `${Number(width.toFixed(2))}px`).join(' ')}` +
                  `;--editor-column-gaps:${gaps.map(gap => `${Number(gap.toFixed(2))}px`).join(' ')}` +
                  (columns.separator ? ';column-rule:thin solid currentColor' : '')
              }))
              return
            }
            decorations.push(Decoration.node(offset, offset + node.nodeSize, {
              'data-editor-columns': String(columns.count),
              style: `column-count:${columns.count};column-gap:${columns.gap}px` +
                (columns.separator ? ';column-rule:thin solid currentColor' : '')
            }))
          })
          return decorations
        }
        const buildDecorations = (measured: MeasuredFlow, plan: EditorPageFlowPlan): Decoration[] => {
          const decorations: Decoration[] = []
          plan.breaks.forEach((entry, index) => {
            const fragment = entry.fragmentIndex === undefined
              ? undefined : measured.fragments[entry.fragmentIndex]
            const columns = fragment?.table?.columns
            const header = entry.kind === 'row' && entry.repeatHeaderRows && fragment
              ? () => cloneTableHeader(view, fragment.pos, entry.repeatHeaderRows!)
              : undefined
            decorations.push(Decoration.widget(entry.pos, () => createPageGap(entry, index + 1, plan.heterogeneous, columns, header), {
              side: -1, key: `page-gap-${entry.kind}-${entry.pos}-${Math.round(entry.height)}-${index}`, ignoreSelection: true
            }))
            for (const [companionIndex, companion] of (entry.cellBreaks ?? []).entries()) {
              decorations.push(Decoration.widget(companion.pos, () => createCompanionCellGap(companion.height, index + 1), {
                side: -1, key: `page-gap-companion-${companion.pos}-${Math.round(companion.height)}-${index}-${companionIndex}`, ignoreSelection: true
              }))
            }
          })
          // An object taller than one body area stays intact: mask the painted
          // page band behind it instead of letting the band cross its content.
          for (const fragmentIndex of plan.oversized) {
            const fragment = measured.fragments[fragmentIndex]
            if (!fragment || fragment.blockFrom === undefined || fragment.blockTo === undefined) continue
            decorations.push(Decoration.node(fragment.blockFrom, fragment.blockTo, { class: 'lexicon-editor-oversized-block' }))
          }
          return decorations
        }
        const measure = () => {
          timer = undefined
          if (destroyed || !view.dom.isConnected) return
          measuring = true
          try {
            const geometry = options.geometry(view.state.doc)
            const resolution = options.sections(view.state.doc, geometry)
            if (JSON.stringify(geometry) !== lastGeometry) applyGeometry(geometry)
            // Measure the unfragmented flow. These metadata-only transactions
            // do not enter undo history, publication, Yjs or recovery journals.
            if (editorPaginationKey.getState(view.state)?.find().length) {
              view.dispatch(view.state.tr.setMeta(editorPaginationKey, DecorationSet.empty).setMeta('addToHistory', false))
            }
            // Column styling must be live while measuring, or the columned
            // block rects would describe a single-column layout the display
            // no longer shows.
            const columnedDecorations = columnDecorations(resolution)
            if (columnedDecorations.length) {
              view.dispatch(view.state.tr
                .setMeta(editorPaginationKey, DecorationSet.create(view.state.doc, columnedDecorations))
                .setMeta('addToHistory', false))
            }
            const measured = measureFlow(view, resolution)
            const planned = planFor(measured, resolution)
            const layout = planned.plan
            // Explicit body tab stops: display-only measured widths for the
            // supported ordinary paragraphs; refused combinations surface as
            // limitations. Reuses this pass's coalescing and resize/font
            // observation — no per-keystroke layout is added.
            const wordBodyTabs = measureWordBodyTabDecorations(view, resolution, wordBodyTabCache)
            const decorations = [...columnedDecorations, ...wordBodyTabs.decorations, ...buildDecorations(measured, layout)]
            view.dom.style.minHeight = `${layout.height}px`
            view.dom.dataset.editorPageCount = String(layout.pageCount)
            view.dom.dataset.editorPageSections = String(resolution.sections.length)
            view.dom.dataset.editorPageBreaks = String(layout.breaks.length)
            view.dom.dataset.editorPageOversized = String(layout.oversized.length)
            view.dom.dataset.editorPageNoteReservation =
              String(Math.round(layout.pageReservations.reduce((total, value) => total + value, 0)))
            // Per-page reserved note area, so a note referenced inside a table
            // can be proven to reserve the page that carries its row.
            const perPageReservations = layout.pageReservations.length
              ? layout.pageReservations
              : new Array<number>(layout.pageCount).fill(0)
            view.dom.dataset.editorPageNoteReservations =
              perPageReservations.map(value => String(Math.round(value))).join(',')
            view.dom.dataset.editorPageHeterogeneous = layout.heterogeneous ? 'true' : 'false'
            view.dom.dataset.editorPageRepeatHeaders =
              String(layout.breaks.filter(entry => entry.repeatHeaderRows !== undefined).length)
            view.dom.dataset.editorPageColumnedSections =
              String(resolution.sections.filter(section => (section.columns?.count ?? 1) > 1).length)
            const limitations = Array.from(new Set([...resolution.limitations, ...measured.limitations, ...layout.limitations, ...planned.limitations, ...wordBodyTabs.limitations]))
            // Columned blocks paginate as whole units; mid-block column
            // splits are a contenteditable limitation, reported honestly.
            if (columnedDecorations.length && !limitations.includes('sectionColumnsBlockAtomic')) {
              limitations.push('sectionColumnsBlockAtomic')
            }
            if (limitations.length) view.dom.dataset.editorPageLimitations = limitations.join(' ')
            else delete view.dom.dataset.editorPageLimitations
            const tr = view.state.tr.setMeta(editorPaginationKey, DecorationSet.create(view.state.doc, decorations))
              .setMeta('addToHistory', false)
            if (view.hasFocus()) tr.scrollIntoView()
            view.dispatch(tr)
            if (lastCount !== layout.pageCount) { lastCount = layout.pageCount; options.onPageCount(lastCount) }
            const limitationKey = limitations.join(' ')
            if (lastLimitations !== limitationKey) {
              lastLimitations = limitationKey
              options.onLimitations(limitations)
            }
          } finally { measuring = false }
        }
        const schedule = () => {
          if (measuring || destroyed) return
          if (timer !== undefined) clearTimeout(timer)
          // Display-only reflow waits for an actual pause, including slower
          // journal-enabled typing. Authoritative transaction capture is not
          // delayed; existing decorations map through edits until this runs.
          timer = setTimeout(measure, 250)
        }
        applyGeometry(options.geometry(view.state.doc))
        const resize = new ResizeObserver(schedule)
        resize.observe(view.dom)
        const renderingEnvironmentChanged = (): void => { wordBodyTabCache.clear(); schedule() }
        const fontStyle = new MutationObserver(renderingEnvironmentChanged)
        fontStyle.observe(document.documentElement, { attributes: true, attributeFilter: ['style', 'class'] })
        window.addEventListener('resize', schedule)
        document.fonts?.addEventListener('loadingdone', renderingEnvironmentChanged)
        schedule()
        return {
          update(next, previous) {
            const geometry = options.geometry(next.state.doc)
            const geometryChanged = JSON.stringify(geometry) !== lastGeometry
            if (geometryChanged) applyGeometry(geometry)
            if (next.state.doc !== previous.doc || geometryChanged) schedule()
          },
          destroy() {
            destroyed = true
            clearTimeout(timer)
            resize.disconnect()
            fontStyle.disconnect()
            window.removeEventListener('resize', schedule)
            document.fonts?.removeEventListener('loadingdone', renderingEnvironmentChanged)
          }
        }
      }
    })]
  }
})
