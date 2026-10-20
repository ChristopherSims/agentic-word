/** Editing-only geometry. Page gaps never become canonical document nodes. */
export interface EditorPageGeometry {
  width: number; height: number; top: number; bottom: number; left: number; right: number; gap: number
}
export interface EditorPageLine {
  pos: number; top: number; bottom: number; breakBefore?: boolean
}
export function planEditorPages(lines: readonly EditorPageLine[], geometry: EditorPageGeometry) {
  const { height, top, bottom, gap } = geometry
  if (![height, top, bottom, gap].every(Number.isFinite) || height - top - bottom < 48 || gap < 0) {
    throw new Error('Invalid editor page geometry')
  }
  const stride = height + gap
  const breaks: { pos: number; height: number }[] = []
  let page = 0, shift = 0, lastBottom = top
  for (const line of lines) {
    let y = line.top + shift
    // Atomic blocks taller than a page stay intact; the display is not a
    // replacement for the stricter source-owned print layout.
    const oversized = line.bottom - line.top > height - top - bottom
    if (line.breakBefore || (!oversized && line.bottom + shift > page * stride + height - bottom + 0.5)) {
      const next = Math.max(page + 1, Math.floor(y / stride) + 1)
      const padding = next * stride + top - y
      if (padding > 0) {
        breaks.push({ pos: line.pos, height: padding })
        shift += padding
        y += padding
      }
      page = next
    }
    lastBottom = Math.max(lastBottom, line.bottom + shift)
    page = Math.max(page, Math.floor(Math.max(0, y - top) / stride))
  }
  const pageCount = Math.max(page + 1, Math.ceil((lastBottom + bottom + gap - 0.5) / stride), 1)
  return { breaks, pageCount, height: pageCount * stride - gap }
}

// ─── Broader live editing layout ───
//
// One editable flow, many measured page columns. Everything below is
// display-only: positions are editing positions, the document is never
// mutated, and the plan is never an authority for save or print.
//
// Supported, bounded cases:
//   * heterogeneous source-bound sections (per-section page width/height/
//     margins/orientation), started by `nextPage`/`continuous`/`evenPage`/
//     `oddPage`; page sheets are painted per section, and a width change is
//     reported as `sectionWidthReflowUnsupported` because one editable flow
//     cannot re-wrap text at two proven widths;
//   * equal-width and modeled unequal-width multi-column sections (`w:cols`):
//     the display applies CSS column geometry (and explicit per-column width/
//     gap metrics for unequal `w:col` definitions) per block and measures the
//     columned block as one unit;
//   * explicit `pageBreak`/`pageBreakBefore`/`sectionBreak` markers;
//   * long tables split at measured row boundaries, and oversized rows/cells
//     with measured intra-cell line slices split mid-cell across page sheets
//     (unless `w:cantSplit` or vertical merges forbid splitting), with leading
//     `w:tblHeader` rows cloned (display-only, aria-hidden) at row splits;
//   * objects taller than one body area kept intact and started on a page top;
//   * per-page note reservations (measured page-bottom note areas), attributed
//     to the page that carries the reference, including references inside a
//     table row;
//   * `w:keepNext` immediately before a table: the chain stays with the rows the
//     table's first page must show (leading repeated headers plus the first data
//     row), which is where Word keeps it.
//
// Refused, with an explicit limitation, rather than guessed:
//   * unequal-width `w:cols` whose explicit column widths + gaps exceed the
//     section content width or omit required `w:col` definitions;
//   * an unsplittable table row/cell taller than one body area (`w:cantSplit`,
//     vertically merged cells, or a single atomic object taller than a page);
//   * a repeated header that is itself taller than one body area;
//   * a `continuous` section whose page height changes mid-page;
//   * a `keepWithNext` group (chain plus the table's first page group) taller
//     than one body area, which no page can hold together.

export interface EditorPageSectionColumns {
  /** Column count (2..45). */
  count: number
  /** Gap between columns in px (primary/first gap when unequal). */
  gap: number
  /** `w:sep`: paint a column rule. */
  separator: boolean
  /** Explicit per-column widths in px (`w:col/@w:w`), when `w:equalWidth="0"`. */
  widths?: readonly number[]
  /** Explicit inter-column gaps in px (`w:col/@w:space`, length `count - 1`). */
  gaps?: readonly number[]
}

export interface EditorPageSection {
  geometry: EditorPageGeometry
  /** How this section starts relative to the previous one (`nextPage` default). */
  startType?: 'nextPage' | 'continuous' | 'evenPage' | 'oddPage'
  /** Equal-width or modeled unequal-width multi-column flow (`w:cols`), display-only. */
  columns?: EditorPageSectionColumns
}

export interface EditorPageTableRowSlice {
  /** Editing position at the start of this slice inside the primary cell. */
  pos: number
  /** Measured flow top of this slice. */
  top: number
  /** Measured flow bottom of this slice. */
  bottom: number
  /** Per-cell slice start positions for multi-column rows (`cells[0]` is primary). */
  cells?: ReadonlyArray<{ pos: number; top: number }>
}

export interface EditorPageTableRow {
  pos: number
  top: number
  bottom: number
  /** `w:cantSplit`: row must not split mid-cell across a page boundary. */
  cantSplit?: boolean
  /** Measured intra-row line/block slices for mid-cell vertical splitting. */
  slices?: ReadonlyArray<EditorPageTableRowSlice>
}

export interface EditorPageTableRows {
  /** Rows in document order with their measured flow rects (and optional intra-row slices). */
  rows: ReadonlyArray<EditorPageTableRow>
  /** Column count for the display-only gap row. */
  columns?: number
  /**
   * Leading `w:tblHeader` rows (only a leading run is repeatable). Row splits
   * past this run carry display-only, aria-hidden clones of these rows.
   */
  headerRows?: number
}

export interface EditorPageFragment {
  /** Editing position the display gap is inserted at. */
  pos: number
  /** Measured flow rect, relative to the same origin as every other fragment. */
  top: number
  bottom: number
  /** Enclosing top-level block range (display-only node decorations). */
  blockFrom?: number
  blockTo?: number
  /** An explicit break precedes this fragment. */
  breakBefore?: boolean
  /** A multi-line block measured as one unit (`w:keepLines`). */
  keepLines?: boolean
  /** Keep this fragment on the same page as the following one (`w:keepNext`). */
  keepWithNext?: boolean
  /** Splittable at row boundaries, or mid-cell when row slices are measured. */
  table?: EditorPageTableRows
  /** Index into the plan's section list. */
  section?: number
}

export interface EditorPageBreak {
  pos: number
  height: number
  pageIndex: number
  kind: 'page' | 'row' | 'cell'
  rowIndex?: number
  /** Slice index inside `table.rows[rowIndex].slices` when `kind === 'cell'`. */
  sliceIndex?: number
  fragmentIndex?: number
  /** Companion cell spacers for sibling cells in the same row when `kind === 'cell'`. */
  cellBreaks?: Array<{ pos: number; height: number }>
  /** Blank physical pages inserted before this page (odd/even section starts). */
  blanks?: number
  /** Leading table header rows cloned (display-only) into this row gap. */
  repeatHeaderRows?: number
  /** Painted page bands for heterogeneous geometry, relative to the spacer. */
  bands?: Array<{ top: number; height: number; width?: number }>
}

export interface EditorPageFlowPlan {
  breaks: EditorPageBreak[]
  pageCount: number
  height: number
  /** True when sections disagree on page height/margins: page bands are painted per spacer. */
  heterogeneous: boolean
  /** Page index per fragment (empty on the legacy fast path). */
  fragmentPages: number[]
  /** Body height of each planned page (note reservation capping). */
  pageBodyHeights: number[]
  /** Per-page reserved note area actually applied. */
  pageReservations: number[]
  /** Fragment indexes taller than one body area. */
  oversized: number[]
  limitations: string[]
}

export interface EditorPageFlowOptions {
  /** Reserved bottom area per physical page (previous reflow pass). */
  pageReservations?: readonly number[]
  /** Force the full planner (needed to read `fragmentPages`). */
  needFragmentPages?: boolean
  /** Smallest body area a page keeps below its reservations. */
  minBodyHeight?: number
}

const MIN_EDITOR_BODY_PX = 96

interface EditorPageBox {
  section: number
  geometry: EditorPageGeometry
  deskTop: number
  bodyTop: number
  bodyBottom: number
  deskBottom: number
}

const editorBodyHeight = (geometry: EditorPageGeometry): number =>
  geometry.height - geometry.top - geometry.bottom

const sameEditorPageVertical = (a: EditorPageGeometry, b: EditorPageGeometry): boolean =>
  a.height === b.height && a.top === b.top && a.bottom === b.bottom && a.gap === b.gap

function assertEditorPageGeometry(geometry: EditorPageGeometry): void {
  const { height, top, bottom, gap } = geometry
  if (![height, top, bottom, gap].every(Number.isFinite) || height - top - bottom < 48 || gap < 0) {
    throw new Error('Invalid editor page geometry')
  }
}

/**
 * The proven single-column flow, reused unchanged whenever the document is a
 * single section of plain measured lines. Keeping it as the fast path keeps
 * the historical numbers (and the historical regression tests) exact.
 */
function planEditorPagesLegacy(fragments: readonly EditorPageFragment[], geometry: EditorPageGeometry): EditorPageFlowPlan {
  const layout = planEditorPages(fragments.map(fragment => ({
    pos: fragment.pos, top: fragment.top, bottom: fragment.bottom, breakBefore: fragment.breakBefore
  })), geometry)
  const body = editorBodyHeight(geometry)
  const oversized: number[] = []
  fragments.forEach((fragment, index) => { if (fragment.bottom - fragment.top > body) oversized.push(index) })
  return {
    breaks: layout.breaks.map((entry, index) => ({
      pos: entry.pos, height: entry.height, pageIndex: index + 1, kind: 'page' as const
    })),
    pageCount: layout.pageCount,
    height: layout.height,
    heterogeneous: false,
    fragmentPages: [],
    pageBodyHeights: new Array<number>(layout.pageCount).fill(body),
    pageReservations: [],
    oversized,
    limitations: oversized.length ? ['oversizedContentSpansPages'] : []
  }
}

/**
 * Bottom of the measured rows a table's first page must show: the leading
 * repeated header rows plus the first data row (a repeated header is never
 * stranded alone at a page bottom, and Word keeps `w:keepNext` with the first
 * row), or the whole table when it cannot split at all. `undefined` when the
 * table has no measured rows.
 */
function tableFirstPageBottom(table: EditorPageTableRows, body: number): number | undefined {
  const rows = table.rows
  if (!rows.length) return undefined
  const headers = Math.max(0, Math.min(table.headerRows ?? 0, rows.length))
  const unsplittable = headers >= rows.length ||
    (headers > 0 && rows[headers - 1].bottom - rows[0].top > body)
  return unsplittable ? rows[rows.length - 1].bottom : rows[headers > 0 ? headers : 0].bottom
}

export function planEditorPageFlow(
  fragments: readonly EditorPageFragment[],
  sections: readonly EditorPageSection[],
  options: EditorPageFlowOptions = {}
): EditorPageFlowPlan {
  if (!sections.length) throw new Error('Editor pagination requires a page section')
  for (const section of sections) assertEditorPageGeometry(section.geometry)
  const minBody = options.minBodyHeight ?? MIN_EDITOR_BODY_PX
  if (!Number.isFinite(minBody) || minBody < 48) throw new Error('Invalid editor page body budget')
  const reservations = options.pageReservations ?? []
  if (reservations.some(value => !Number.isFinite(value) || value < 0)) throw new Error('Invalid editor page reservation')
  const heterogeneous = sections.some(section =>
    !sameEditorPageVertical(section.geometry, sections[0].geometry) ||
    section.geometry.width !== sections[0].geometry.width)
  const body = editorBodyHeight(sections[0].geometry)
  const simple = sections.length === 1 && !heterogeneous && options.needFragmentPages !== true &&
    !reservations.some(value => value > 0) &&
    fragments.every(fragment => !fragment.table && !fragment.keepLines && !fragment.keepWithNext &&
      fragment.bottom - fragment.top <= body)
  if (simple) return planEditorPagesLegacy(fragments, sections[0].geometry)

  const clampSection = (index: number): number => Math.max(0, Math.min(sections.length - 1, index))
  const pages: EditorPageBox[] = []
  const filled: boolean[] = []
  const breaks: EditorPageBreak[] = []
  const fragmentPages: number[] = []
  const oversized: number[] = []
  const limitations = new Set<string>()
  let shift = 0
  let cursor = 0
  let lastBottom = sections[0].geometry.top

  const appendPage = (sectionIndex: number): EditorPageBox => {
    const section = clampSection(sectionIndex)
    const geometry = sections[section].geometry
    const deskTop = pages.length ? pages[pages.length - 1].deskBottom : 0
    const box: EditorPageBox = {
      section, geometry, deskTop,
      bodyTop: deskTop + geometry.top,
      bodyBottom: deskTop + geometry.height - geometry.bottom,
      deskBottom: deskTop + geometry.height + geometry.gap
    }
    pages.push(box)
    filled.push(false)
    return box
  }

  const bodyLimit = (index: number): number => {
    const box = pages[index]
    const reserved = reservations[index] ?? 0
    return Math.max(box.bodyTop + minBody, box.bodyBottom - reserved)
  }

  const advanceCursor = (y: number): number => {
    while (cursor + 1 < pages.length && y >= pages[cursor + 1].deskTop) cursor += 1
    return cursor
  }

  /**
   * The page a fragment at desk position `y` actually lands on, appending
   * pages when earlier content (an oversized object) already pushed the flow
   * past the last planned page. Without this, content following an oversized
   * block would overshoot by one page and emit a false page break.
   */
  const reachPage = (y: number, sectionIndex: number): number => {
    while (pages[pages.length - 1].deskBottom < y + 0.5) appendPage(sectionIndex)
    return advanceCursor(y)
  }

  /**
   * Start the page that a fragment at desk position `y` continues on. Pages are
   * appended (never rewound), parity fillers become blank physical pages, and
   * the returned index is the page whose body top the fragment must sit on.
   */
  const startPage = (args: {
    from: number; sectionIndex: number; y: number; pos: number
    kind: 'page' | 'row' | 'cell'; rowIndex?: number; sliceIndex?: number
    fragmentIndex: number; parity?: 'even' | 'odd'
    repeatHeaderRows?: number
    companionCells?: ReadonlyArray<{ pos: number; top: number }>
    shiftBeforeBreak?: number
  }): number => {
    const parity = args.parity === 'even' ? 0 : args.parity === 'odd' ? 1 : null
    const created: number[] = []
    let target = args.from + 1
    for (;;) {
      while (pages.length <= target) { created.push(pages.length); appendPage(args.sectionIndex) }
      const page = pages[target]
      if (page.bodyTop >= args.y - 0.5 && (parity === null || (target + 1) % 2 === parity)) break
      target += 1
    }
    const padding = Math.max(0, pages[target].bodyTop - args.y)
    if (padding > 0) {
      const referenceWidth = sections[0].geometry.width
      const bands: Array<{ top: number; height: number; width?: number }> = []
      for (const index of created) {
        const page = pages[index]
        const bandTop = page.deskTop - page.geometry.gap - args.y
        const top = Math.max(0, bandTop)
        const height = page.geometry.gap - (top - bandTop)
        if (height > 0.5 && top < padding - 0.5) {
          bands.push({
            top, height,
            ...(page.geometry.width !== referenceWidth ? { width: page.geometry.width } : {})
          })
        }
      }
      const priorShift = args.shiftBeforeBreak ?? shift
      const cellBreaks = args.kind === 'cell' && args.companionCells && args.companionCells.length > 0
        ? args.companionCells
            .filter(cell => cell.pos !== args.pos)
            .map(cell => ({
              pos: cell.pos,
              height: Math.max(0, pages[target].bodyTop - (cell.top + priorShift))
            }))
            .filter(entry => entry.height > 0)
        : undefined
      shift += padding
      breaks.push({
        pos: args.pos, height: padding, pageIndex: target, kind: args.kind,
        fragmentIndex: args.fragmentIndex,
        ...(args.rowIndex === undefined ? {} : { rowIndex: args.rowIndex }),
        ...(args.sliceIndex === undefined ? {} : { sliceIndex: args.sliceIndex }),
        ...(cellBreaks && cellBreaks.length ? { cellBreaks } : {}),
        ...(args.repeatHeaderRows === undefined ? {} : { repeatHeaderRows: args.repeatHeaderRows }),
        ...(created.length > 1 ? { blanks: created.length - 1 } : {}),
        ...(bands.length ? { bands } : {})
      })
    }
    cursor = target
    return target
  }

  const placeIntact = (index: number, fragment: EditorPageFragment, sectionIndex: number, forced: boolean): void => {
    const geometry = sections[clampSection(sectionIndex)].geometry
    const body = editorBodyHeight(geometry)
    const y = fragment.top + shift
    let pageIndex = reachPage(y, sectionIndex)
    const oversize = fragment.bottom - fragment.top > body
    if (oversize) {
      if (!oversized.includes(index)) oversized.push(index)
      limitations.add('oversizedContentSpansPages')
    }
    const overflows = fragment.bottom + shift > bodyLimit(pageIndex) + 0.5
    // One break decision per fragment: oversized content only moves to a page
    // top when the page it starts on already has content. It is then placed
    // unconditionally, so a page area too small for it can never loop.
    if (forced || (overflows && (!oversize || filled[pageIndex]))) {
      pageIndex = startPage({ from: pageIndex, sectionIndex, y, pos: fragment.pos, kind: 'page', fragmentIndex: index })
      filled[pageIndex] = false
    }
    fragmentPages[index] = pageIndex
    filled[pageIndex] = true
    lastBottom = Math.max(lastBottom, fragment.bottom + shift)
    cursor = pageIndex
  }

  const keepGroupEnd = (start: number): number => {
    let end = start + 1
    while (end < fragments.length && fragments[end - 1].keepWithNext === true &&
      !fragments[end - 1].table && !fragments[end].table) end += 1
    return end
  }

  appendPage(fragments.length ? clampSection(fragments[0].section ?? 0) : 0)
  let currentSection = fragments.length ? clampSection(fragments[0].section ?? 0) : 0

  for (let index = 0; index < fragments.length; index++) {
    const fragment = fragments[index]
    const sectionIndex = clampSection(fragment.section ?? 0)
    if (sectionIndex !== currentSection) {
      const startType = sections[sectionIndex].startType ?? 'nextPage'
      const box = pages[cursor]
      const geometry = sections[sectionIndex].geometry
      if (startType === 'continuous' && filled[cursor] && box.geometry.height === geometry.height) {
        // A continuous section may change margins on the same physical page.
        box.section = sectionIndex
        box.geometry = geometry
        box.bodyTop = box.deskTop + geometry.top
        box.bodyBottom = box.deskTop + geometry.height - geometry.bottom
        box.deskBottom = box.deskTop + geometry.height + geometry.gap
      } else if (!filled[cursor]) {
        box.section = sectionIndex
        box.geometry = geometry
        box.bodyTop = box.deskTop + geometry.top
        box.bodyBottom = box.deskTop + geometry.height - geometry.bottom
        box.deskBottom = box.deskTop + geometry.height + geometry.gap
      } else {
        if (startType === 'continuous') limitations.add('continuousSectionGeometryChanged')
        cursor = startPage({
          from: cursor, sectionIndex, y: fragment.top + shift, pos: fragment.pos, kind: 'page',
          fragmentIndex: index,
          parity: startType === 'evenPage' ? 'even' : startType === 'oddPage' ? 'odd' : undefined
        })
        filled[cursor] = false
      }
      currentSection = sectionIndex
    }
    if (!fragment.table) {
      if (fragment.keepWithNext === true) {
        const groupEnd = keepGroupEnd(index)
        const following = fragments[groupEnd]
        const body = editorBodyHeight(sections[sectionIndex].geometry)
        // `w:keepNext` immediately before a table keeps the paragraph with the
        // rows the table's first page must show (Word keeps it with the first
        // row, and a repeated header is never stranded alone). A group no single
        // page can hold is refused loudly; its last link still moves the tail
        // with the table instead of looping or refusing to paginate.
        const groupBottom = following?.table
          ? tableFirstPageBottom(following.table, body)
          : groupEnd > index + 1 ? fragments[groupEnd - 1].bottom : undefined
        if (groupBottom !== undefined && groupBottom > fragment.top) {
          if (groupBottom - fragment.top > body) {
            limitations.add(following?.table ? 'keepWithNextTableUnsupported' : 'keepWithNextGroupOversized')
          } else {
            const y = fragment.top + shift
            const pageIndex = advanceCursor(y)
            if (groupBottom + shift > bodyLimit(pageIndex) + 0.5) {
              cursor = startPage({ from: pageIndex, sectionIndex, y, pos: fragment.pos, kind: 'page', fragmentIndex: index })
              filled[cursor] = false
            }
          }
        }
      }
      placeIntact(index, fragment, sectionIndex, fragment.breakBefore === true)
      continue
    }
    const table = fragment.table
    if (!table.rows.length) {
      placeIntact(index, fragment, sectionIndex, fragment.breakBefore === true)
      continue
    }
    const body = editorBodyHeight(sections[sectionIndex].geometry)
    const headerRows = Math.max(0, Math.min(table.headerRows ?? 0, table.rows.length))
    if (headerRows >= table.rows.length) {
      // Every row repeats: there is no row boundary a split may use.
      limitations.add('tableHeaderRepeatUnsupported')
      placeIntact(index, fragment, sectionIndex, fragment.breakBefore === true)
      continue
    }
    if (headerRows > 0 && table.rows[headerRows - 1].bottom - table.rows[0].top > body) {
      limitations.add('tableHeaderOversized')
      placeIntact(index, fragment, sectionIndex, fragment.breakBefore === true)
      continue
    }
    let first = true
    let movedStart = false
    for (let rowIndex = 0; rowIndex < table.rows.length; rowIndex++) {
      const row = table.rows[rowIndex]
      const rowTop = row.top + shift
      const rowBottom = row.bottom + shift
      let pageIndex = reachPage(rowTop, sectionIndex)
      const rowOversize = row.bottom - row.top > body
      const canSplitMidCell = rowOversize && !row.cantSplit &&
        Array.isArray(row.slices) && row.slices.length > 1 &&
        !(headerRows > 0 && rowIndex < headerRows)
      if (canSplitMidCell && row.slices) {
        const firstSlice = row.slices[0]
        const forced = first && fragment.breakBefore === true
        const firstOverflows = firstSlice.bottom + shift > bodyLimit(pageIndex) + 0.5
        const firstOversize = firstSlice.bottom - firstSlice.top > body
        if (forced || (firstOverflows && (!firstOversize || filled[pageIndex]))) {
          const repeat = headerRows > 0 && rowIndex > headerRows ? headerRows : undefined
          pageIndex = startPage({
            from: pageIndex, sectionIndex, y: rowTop, pos: row.pos, kind: 'row',
            rowIndex, fragmentIndex: index,
            ...(repeat === undefined ? {} : { repeatHeaderRows: repeat })
          })
          if (repeat !== undefined) limitations.add('tableHeaderRepeatOverlay')
          filled[pageIndex] = false
        }
        if (first) fragmentPages[index] = pageIndex
        for (let sliceIndex = 0; sliceIndex < row.slices.length; sliceIndex++) {
          const slice = row.slices[sliceIndex]
          const sliceTop = slice.top + shift
          const sliceBottom = slice.bottom + shift
          pageIndex = reachPage(sliceTop, sectionIndex)
          const sliceOversize = slice.bottom - slice.top > body
          if (sliceOversize) {
            if (!oversized.includes(index)) oversized.push(index)
            limitations.add('tableRowOversized')
            limitations.add('tableCellSplitUnsupported')
          }
          if (sliceIndex > 0) {
            const sliceOverflows = sliceBottom > bodyLimit(pageIndex) + 0.5
            if (sliceOverflows && (!sliceOversize || filled[pageIndex])) {
              const priorShift = shift
              pageIndex = startPage({
                from: pageIndex, sectionIndex, y: sliceTop, pos: slice.pos, kind: 'cell',
                rowIndex, sliceIndex, fragmentIndex: index,
                companionCells: slice.cells, shiftBeforeBreak: priorShift
              })
              filled[pageIndex] = false
            }
          }
          filled[pageIndex] = true
          lastBottom = Math.max(lastBottom, slice.bottom + shift)
          cursor = pageIndex
        }
        lastBottom = Math.max(lastBottom, row.bottom + shift)
        first = false
        continue
      }
      if (rowOversize) {
        if (!oversized.includes(index)) oversized.push(index)
        // An unsplittable row (`w:cantSplit`, vertical merge, or single atomic
        // slice) moves to a page top and spans, with an explicit limitation.
        limitations.add('tableRowOversized')
        limitations.add('tableCellSplitUnsupported')
      }
      const forced = first && fragment.breakBefore === true
      const overflows = rowBottom > bodyLimit(pageIndex) + 0.5
      if (forced || (overflows && (!rowOversize || filled[pageIndex]))) {
        if (!forced && headerRows > 0 && rowIndex > 0 && rowIndex <= headerRows && !movedStart &&
          fragment.top + shift > pages[pageIndex].bodyTop + 0.5) {
          // Splitting here would strand the repeated header at a page bottom:
          // move the whole table start to the next page instead (bounded:
          // this move happens at most once per table).
          movedStart = true
          cursor = startPage({
            from: pageIndex, sectionIndex, y: fragment.top + shift, pos: fragment.pos,
            kind: 'page', fragmentIndex: index
          })
          filled[cursor] = false
          fragmentPages[index] = cursor
          filled[cursor] = true
          lastBottom = Math.max(lastBottom, fragment.top + shift)
          first = true
          rowIndex = -1
          continue
        }
        const repeat = headerRows > 0 && rowIndex > headerRows ? headerRows : undefined
        pageIndex = startPage({
          from: pageIndex, sectionIndex, y: rowTop, pos: row.pos, kind: 'row',
          rowIndex, fragmentIndex: index,
          ...(repeat === undefined ? {} : { repeatHeaderRows: repeat })
        })
        if (repeat !== undefined) limitations.add('tableHeaderRepeatOverlay')
        filled[pageIndex] = false
      }
      if (first) fragmentPages[index] = pageIndex
      filled[pageIndex] = true
      lastBottom = Math.max(lastBottom, rowBottom)
      cursor = pageIndex
      first = false
    }
  }

  const finalSection = clampSection(pages[pages.length - 1].section)
  const finalGeometry = sections[finalSection].geometry
  while (pages[pages.length - 1].deskBottom < lastBottom + finalGeometry.bottom + finalGeometry.gap - 0.5) {
    appendPage(finalSection)
  }
  const pageCount = pages.length
  return {
    breaks,
    pageCount,
    height: pages[pageCount - 1].deskBottom - pages[pageCount - 1].geometry.gap,
    heterogeneous,
    fragmentPages,
    pageBodyHeights: pages.map(page => editorBodyHeight(page.geometry)),
    pageReservations: pages.map((page, index) => Math.max(0,
      Math.min(reservations[index] ?? 0, editorBodyHeight(page.geometry) - minBody))),
    oversized,
    limitations: Array.from(limitations)
  }
}

/**
 * The physical page a measured table row lands on: the page its fragment
 * starts on, advanced by every row split at or before it. Cell splits move
 * later slices of the same row, so the row still starts on its own page. Used
 * to attribute a note reference inside a table to the page that carries it.
 * `undefined` when the plan has no page for that fragment (legacy fast path).
 */
export function editorTableRowPage(
  plan: EditorPageFlowPlan,
  fragmentIndex: number,
  rowIndex: number
): number | undefined {
  let page = plan.fragmentPages[fragmentIndex]
  for (const entry of plan.breaks) {
    if (entry.fragmentIndex !== fragmentIndex || entry.kind !== 'row') continue
    if (entry.rowIndex === undefined || entry.rowIndex > rowIndex) continue
    page = entry.pageIndex
  }
  return page
}
