/**
 * Browser-measured multi-section OOXML layout and print-document assembly.
 *
 * Measurement runs in a sandboxed, offscreen iframe with no remote URLs,
 * bounded by input-size, page-count, reflow-iteration and time budgets and
 * cancellable through an AbortSignal.
 *
 * Footnotes are placed with a measured continuation engine: note bodies are
 * segmented at paragraph/block boundaries (word-level line splitting, still
 * browser-measured, when a single block exceeds the note area), each segment
 * is placed on the reference page or continued onto following pages, and the
 * body reflows around the ACTUAL per-page note reservations through a bounded
 * fixed-point loop. Single-column flows with footnotes are laid out by a
 * measured block packer (per-page heterogeneous capacities); multi-column
 * flows keep CSS multi-column fragmentation with a uniform reserved note
 * area. Nothing is clipped silently: unplaceable notes, over-tall blocks and
 * non-converged reflow produce fatal-class warnings that gate printing (see
 * `layoutWarningsBlockPrint`). Endnotes collect in a trailing flow.
 *
 * Odd/even section starts materialize explicit blank physical pages. Derived
 * layout only: the canonical document is never mutated, and explicit page
 * breaks keep their existing semantics. This does not promise
 * Word-equivalent automatic pagination.
 */
import { DOCUMENT_PRINT_CSS, type DocumentPagination } from './document-pagination'
import {
  assignOoxmlEndnotes, assignOoxmlNotes, columnGeometryPx, columnOffsetsPx, columnWidthsPx,
  contentBoxPx, geometryToPx,
  planImplicitBlanks, planOoxmlFlows, planOoxmlPages, placeNoteSegments,
  validateLayoutSections, OOXML_LAYOUT_MAX_PAGES,
  type OoxmlColumnGeometryPx, type OoxmlFlowPlan, type OoxmlLayoutSection, type OoxmlLayoutStories,
  type OoxmlLayoutWarning, type OoxmlNoteInput, type OoxmlPageGeometryPx, type OoxmlPlannedPage,
  type OoxmlStoryKind, type OoxmlStoryVariant
} from './ooxml-layout'
import {
  directTableRows, extractNotes, fitTableRows, planTableFragment, promoteTableHeaderRows, splitHtmlAtWord,
  splitTableAtRow, stripRemoteLayoutContent, wordOffsetOfElement
} from './ooxml-layout-dom'
import { assertPrintDocumentBudget } from './ooxml-print-validation'
import type { WordNumberingLayoutProjection } from '../../shared/word-numbering-layout'

export interface OoxmlPaginateOptions {
  sections: OoxmlLayoutSection[]
  /** Pre-rendered sanitized story HTML per variant (parent integrates rendering). */
  stories?: OoxmlLayoutStories
  /** Per-section effective story slots (see `resolveEffectiveStorySlots`). */
  sectionStories?: ReadonlyArray<OoxmlLayoutStories | undefined>
  evenAndOddHeaders?: boolean
  /** 'auto' extracts footnote/endnote content+references from section HTML. */
  notes?: 'auto' | OoxmlNoteInput[]
  css?: string
  signal?: AbortSignal
  maxPages?: number
  /** Bound on reflow passes after the first measurement (0..8). */
  maxReflowIterations?: number
  storySectionRule?: 'firstOnPage' | 'lastOnPage'
  timeoutMs?: number
  /** Main-owned per-section note policies; require stamped source occurrences. */
  noteNumbering?: WordNumberingLayoutProjection['notePolicies']
}

export interface OoxmlFlowResult {
  sectionIndexes: number[]
  geometryPx: OoxmlPageGeometryPx
  /** Multi-column fragmentation geometry, when the flow is multi-column. */
  columns?: OoxmlColumnGeometryPx
  /** Uniform reserved bottom footnote area (multi-column flows). */
  noteReservationPx?: number
  /** Actual per-page reserved footnote areas (block-packed flows). */
  noteReservationsPx?: number[]
  /** True when pages were produced by the measured block packer. */
  packed?: boolean
  /** True for the synthetic trailing endnote flow (not an authored section). */
  synthetic?: 'endnotes'
  /**
   * Prepared (sanitized, tables promoted, notes extracted) measured fragment.
   * Packed flows also carry `pagination.pages`: one ready fragment per page.
   */
  pagination: DocumentPagination
}

export interface OoxmlPaginatedNote extends OoxmlNoteInput {
  heightPx: number
  /** Page of the first segment (footnotes) or endnote entry. */
  pageIndex: number | null
  /** Number of measured continuation segments (1 = fits its page's area). */
  segments?: number
}

/** One measured footnote segment placed on a page (continuation-aware). */
export interface OoxmlNotePlacement {
  id: string
  segmentIndex: number
  pageIndex: number
  heightPx: number
  continuation: boolean
  /** Sanitized HTML of exactly this segment; placements partition each note. */
  html: string
}

export interface OoxmlPaginationResult {
  pages: Array<OoxmlPlannedPage & { footnoteIds: string[] }>
  flows: OoxmlFlowResult[]
  notes: OoxmlPaginatedNote[]
  /** Measured per-segment note placements (footnotes with continuation). */
  notePlacements?: OoxmlNotePlacement[]
  warnings: OoxmlLayoutWarning[]
}

const DEFAULT_TIMEOUT_MS = 20000
const DEFAULT_REFLOW_ITERATIONS = 4
const MAX_REFLOW_ITERATIONS = 8
const MAX_WARNABLE_ROWS = 20
const MIN_COLUMN_WIDTH_PX = 24
/** Minimum body height a packed page keeps below its note area. */
const MIN_BODY_PX = 96
const escapeAttr = (value: string) => value.replace(/&/g, '&amp;').replace(/"/g, '&quot;').replace(/</g, '&lt;')

interface MeasuredNoteSegment { html: string; heightPx: number }

interface MeasuredFlow {
  pageCount: number
  sectionStarts: number[]
  refs: Array<{ id: string; kind: 'footnote' | 'endnote'; pageInFlow: number }>
  /** Multi-column flows: the whole measured fragment. */
  content: string
  /** Packed flows: one ready fragment per page. */
  packedPages?: string[]
  /** Column-slot-packed flows: per page, one fragment per column slot. */
  packedColumns?: string[][]
}

interface MeasuredPass {
  flows: MeasuredFlow[]
  noteHeightsPx: Record<string, number>
  noteSegments: Record<string, MeasuredNoteSegment[]>
  endnoteEntries: Array<{ id: string; pageInFlow: number }>
}

interface FlowReflowState {
  /** Uniform reservation (multi-column flows). */
  uniform: number
  /** Per-page reservations (block-packed flows). */
  perPage: number[]
}

interface PackPiece {
  html: string
  heightPx: number
  wordCount: number
  breakBefore: boolean
  keepWithNext: boolean
  table?: { rowHeights: number[]; rowOffset: number; headerRows: number }
  refs: Array<{ id: string; wordOffset: number; rowIndex?: number }>
  markerSection: number | null
}

/**
 * Measure and plan all pages for a multi-section document. Throws on invalid
 * input, budget overflow, cancellation or timeout. Runs entirely against
 * local, sanitized fragments — remote content was already stripped and the
 * frame CSP blocks anything left.
 */
export async function paginateOoxmlSections(options: OoxmlPaginateOptions): Promise<OoxmlPaginationResult> {
  if (options.noteNumbering) {
    const { paginateRestartedNotes } = await import('./note-restart-layout')
    return paginateRestartedNotes(options, paginateOoxmlSectionsOnce)
  }
  return paginateOoxmlSectionsOnce(options)
}

async function paginateOoxmlSectionsOnce(options: OoxmlPaginateOptions): Promise<OoxmlPaginationResult> {
  const signal = options.signal
  if (signal?.aborted) throw signal.reason ?? new Error('Page layout cancelled')
  validateLayoutSections(options.sections)
  const maxPages = options.maxPages ?? OOXML_LAYOUT_MAX_PAGES
  if (!Number.isInteger(maxPages) || maxPages < 1 || maxPages > OOXML_LAYOUT_MAX_PAGES) throw new Error('Invalid page budget')
  const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS
  if (!Number.isFinite(timeoutMs) || timeoutMs < 100 || timeoutMs > 120000) throw new Error('Invalid layout timeout')
  const maxReflow = options.maxReflowIterations ?? DEFAULT_REFLOW_ITERATIONS
  if (!Number.isInteger(maxReflow) || maxReflow < 0 || maxReflow > MAX_REFLOW_ITERATIONS) throw new Error('Invalid reflow iteration budget')

  // Prepare per-section HTML: strip remote content, extract notes, promote
  // repeated table headers. All preparation works on copies; canonical HTML
  // passed by the caller is never mutated.
  const warnings: OoxmlLayoutWarning[] = []
  const autoFootnotes: OoxmlNoteInput[] = []
  const autoEndnotes: OoxmlNoteInput[] = []
  const footnoteOrder: string[] = []
  const endnoteOrder: string[] = []
  const autoEndnoteReferences: Array<{ id: string }> = []
  const footnoteRefSections = new Set<number>()
  const prepared = options.sections.map((section, sectionIndex) => {
    const stripped = stripRemoteLayoutContent(section.contentHtml)
    if (stripped.removedRemote > 0) {
      warnings.push({
        code: 'remote-content-removed', sectionIndex,
        message: `Section ${sectionIndex + 1}: removed ${stripped.removedRemote} remote or unsafe reference(s) from layout input`
      })
    }
    const holder = document.createElement('div')
    holder.innerHTML = stripped.html
    if ((options.notes ?? 'auto') === 'auto') {
      const extracted = extractNotes(holder)
      for (const note of extracted.footnotes) {
        if (!footnoteOrder.includes(note.id)) { footnoteOrder.push(note.id); autoFootnotes.push({ ...note, kind: 'footnote' }) }
      }
      for (const note of extracted.endnotes) {
        if (!endnoteOrder.includes(note.id)) { endnoteOrder.push(note.id); autoEndnotes.push({ ...note, kind: 'endnote' }) }
      }
      autoEndnoteReferences.push(...extracted.endnoteReferences.map(reference => ({ id: reference.id })))
      // Reference page positions come from measurement below.
    }
    if (holder.querySelector('sup[data-ooxml-note-ref]:not([data-ooxml-note-kind="endnote"])')) {
      footnoteRefSections.add(sectionIndex)
    }
    const promoted = promoteTableHeaderRows(holder)
    if (promoted > 0) {
      warnings.push({
        code: 'table-header-promoted', sectionIndex,
        message: `Section ${sectionIndex + 1}: ${promoted} table header row(s) repeat on each page the table spans`
      })
    }
    return holder.innerHTML
  })
  const explicit = Array.isArray(options.notes) ? options.notes : null
  const footnotes = (explicit ?? autoFootnotes).filter(note => (note.kind ?? 'footnote') === 'footnote')
  const endnoteInput = (explicit ?? autoEndnotes).filter(note => note.kind === 'endnote')
  for (const note of [...footnotes, ...endnoteInput]) {
    if (!note || typeof note.id !== 'string' || !note.id || typeof note.html !== 'string') throw new Error('Invalid note entry')
  }
  const endnotePlan = assignOoxmlEndnotes(endnoteInput,
    explicit ? endnoteInput.map(note => ({ id: note.id })) : autoEndnoteReferences)
  warnings.push(...endnotePlan.warnings)

  const preparedSections: OoxmlLayoutSection[] = options.sections.map((section, index) => ({ ...section, contentHtml: prepared[index] }))
  const flowPlan = planOoxmlFlows(preparedSections)
  warnings.push(...flowPlan.warnings)

  // Referenced endnotes gather in a synthetic trailing flow measured with the
  // last section's geometry (Word collects endnotes at the document end; a
  // trailing next-page flow is the honest bounded equivalent here).
  const allSections: OoxmlLayoutSection[] = [...preparedSections]
  const flows: OoxmlFlowPlan[] = [...flowPlan.flows]
  if (endnotePlan.ordered.length) {
    const last = preparedSections[preparedSections.length - 1]
    const endnoteHtml = `<div class="ooxml-endnotes">` + endnotePlan.ordered.map(note =>
      `<div class="ooxml-note" data-ooxml-endnote-entry="${escapeAttr(note.id)}">${note.html}</div>`).join('') + `</div>`
    allSections.push({ contentHtml: endnoteHtml, geometry: last.geometry, startType: 'nextPage',
      pageNumberFormat: last.pageNumberFormat })
    flows.push({ sectionIndexes: [allSections.length - 1], geometry: last.geometry, mergedContinuous: false, synthetic: 'endnotes' })
    warnings.push({
      code: 'endnotes-collected',
      message: `${endnotePlan.ordered.length} endnote(s) are collected in a trailing endnote flow at the document end`
    })
  }

  const flowBoxes = flows.map(flow => contentBoxPx(flow.geometry))
  const flowColumnGeometries: Array<OoxmlColumnGeometryPx | null> = flows.map((flow, flowIndex) => {
    const geometry = columnGeometryPx(flow.geometry, allSections[flow.sectionIndexes[0]].columns)
    const minWidth = geometry ? (geometry.widths ? Math.min(...geometry.widths) : geometry.columnWidth) : 0
    if (geometry && minWidth < MIN_COLUMN_WIDTH_PX) {
      warnings.push({
        code: 'columns-too-narrow', sectionIndex: flow.sectionIndexes[0],
        message: `Section ${flow.sectionIndexes[0] + 1} columns are narrower than ${MIN_COLUMN_WIDTH_PX}px; measured as a single column`
      })
      return null
    }
    return geometry
  })
  // Packed paths, all browser-measured block packers:
  //  - single-column flows with footnote references (per-page heterogeneous
  //    note reservations; legacy path),
  //  - unequal-width column flows (CSS columns cannot express unequal
  //    widths, so each column slot is packed at its ACTUAL width),
  //  - multi-column flows with footnote references (per-page heterogeneous
  //    note reservations applied to every column slot of that page, never a
  //    uniform maximum, and no reservation on noteless pages).
  // Equal-width multi-column flows WITHOUT footnotes keep native CSS
  // column fragmentation (no reservation is ever needed there).
  // Every packed path splits oversized tables at row boundaries and repeats
  // the table header on each continuation page, reserving the height that copy
  // spends on the page before fitting body rows.
  const flowIsPacked = flows.map((flow, flowIndex) => {
    if (flow.synthetic) return false
    const hasRefs = flow.sectionIndexes.some(sectionIndex => footnoteRefSections.has(sectionIndex))
    const columns = flowColumnGeometries[flowIndex]
    if (!columns) return hasRefs
    return hasRefs || !!columns.widths
  })
  // Slot spec per packed flow: null = single full-width slot per page
  // (legacy path); otherwise per-column slot widths (actual widths for
  // unequal sets, the equal share for equal sets).
  const flowSlotSpecs: Array<{ widths: number[]; perPage: number } | null> = flows.map((flow, flowIndex) => {
    if (!flowIsPacked[flowIndex]) return null
    const columns = flowColumnGeometries[flowIndex]
    return columns ? { widths: columnWidthsPx(columns), perPage: columns.perPage } : null
  })
  const frameWidth = Math.max(...flowBoxes.map(box => box.width))
  const frameHeight = Math.max(...flowBoxes.map(box => box.height))
  const css = options.css ?? DOCUMENT_PRINT_CSS
  if (css.length > 512 * 1024) throw new Error('Layout stylesheet exceeds the budget')

  const buildSrcdoc = (state: readonly FlowReflowState[]) => {
    const flowHtml = flows.map((flow, flowIndex) => {
      const box = flowBoxes[flowIndex]
      if (flowIsPacked[flowIndex]) {
        const content = flow.sectionIndexes.map((sectionIndex, k) => {
          const marker = k === 0 ? '' : `<div data-ooxml-section-marker="${sectionIndex}" style="height:0;margin:0;padding:0;font-size:0;border:0;line-height:0"></div>`
          return marker + prepared[sectionIndex]
        }).join('') || '<p></p>'
        return `<div class="ooxml-flow-packed" data-flow="${flowIndex}" style="display:flow-root;position:relative;width:${box.width}px">${content}</div>`
      }
      const columns = flowColumnGeometries[flowIndex]
      const columnStyle = columns
        ? `column-width:${columns.columnWidth}px;column-gap:${columns.gap}px;${columns.separator ? 'column-rule:1px solid #999;' : ''}`
        : `column-width:${box.width}px;column-gap:0;`
      const content = flow.synthetic
        ? allSections[flow.sectionIndexes[0]].contentHtml
        : flow.sectionIndexes.map((sectionIndex, k) => {
          const marker = k === 0 ? '' : `<div data-ooxml-section-marker="${sectionIndex}" style="height:0;margin:0;padding:0;font-size:0;border:0;line-height:0"></div>`
          return marker + prepared[sectionIndex]
        }).join('') || '<p></p>'
      return `<div class="ooxml-flow" data-flow="${flowIndex}" style="position:relative;height:${box.height - state[flowIndex].uniform}px;width:${box.width}px;${columnStyle}column-fill:auto">${content}<div style="height:1px"></div></div>`
    })
    return `<html><head><meta http-equiv="Content-Security-Policy" content="default-src 'none'; img-src data:; style-src 'unsafe-inline'"><style>${css}
      html,body{margin:0;padding:0}.ooxml-flow{margin:0 auto 24px}.ooxml-flow-packed{margin:0 auto 24px}
      .ooxml-flow>*,.ooxml-flow-packed>*{max-width:100%;box-sizing:border-box}
      [data-page-break]{break-after:column!important;height:0;margin:0;padding:0;font-size:0;border:0}
      [data-page-break-before="true"]{break-before:column!important}
      [data-keep-with-next="true"]{break-after:avoid}
      [data-revision-history]{display:none}
      sup[data-ooxml-note-ref]{font-size:70%;vertical-align:super;line-height:0}
    </style></head><body>${flowHtml.join('')}</body></html>`
  }

  const controller = new AbortController()
  const cancel = () => controller.abort(signal?.reason)
  if (signal?.aborted) cancel()
  signal?.addEventListener('abort', cancel, { once: true })
  const timer = setTimeout(() => controller.abort(new Error('Page layout timed out')), timeoutMs)
  const wait = <T>(promise: PromiseLike<T>): Promise<T> => new Promise((resolve, reject) => {
    const abort = () => { cleanup(); reject(controller.signal.reason ?? new Error('Page layout cancelled')) }
    const cleanup = () => controller.signal.removeEventListener('abort', abort)
    controller.signal.addEventListener('abort', abort, { once: true })
    Promise.resolve(promise).then(value => { cleanup(); resolve(value) }, error => { cleanup(); reject(error) })
    if (controller.signal.aborted) abort()
  })

  // Note segmentation cache: survives reflow passes (width and cap are fixed
  // per flow). Keyed by note id + measuring width + segment cap.
  const segmentCache = new Map<string, MeasuredNoteSegment[]>()
  const emittedWarnings = new Set<string>()
  const warnOnce = (warning: OoxmlLayoutWarning) => {
    const key = `${warning.code}:${warning.sectionIndex ?? ''}:${warning.pageIndex ?? ''}:${warning.message.slice(0, 64)}`
    if (emittedWarnings.has(key)) return
    emittedWarnings.add(key)
    warnings.push(warning)
  }

  /**
   * Segment one note body into pieces that each fit a page's note area.
   * Splits at top-level block boundaries; a single oversized block is split
   * between words (browser-measured binary search); a single unbreakable
   * over-tall piece reports `note-layout-unplaceable` (fatal class) instead
   * of being clipped. Segments partition the note's tokens exactly once.
   */
  const segmentNote = (doc: Document, note: OoxmlNoteInput, widthPx: number, maxSegmentPx: number): MeasuredNoteSegment[] => {
    const cacheKey = `${note.id}@${widthPx}x${Math.round(maxSegmentPx)}`
    const cached = segmentCache.get(cacheKey)
    if (cached) return cached
    const probe = doc.createElement('div')
    probe.style.cssText = `display:flow-root;position:absolute;left:-100000px;top:0;visibility:hidden;width:${widthPx}px`
    doc.body.appendChild(probe)
    const measure = (html: string): number => {
      probe.innerHTML = `<div class="ooxml-note">${html}</div>`
      return probe.offsetHeight
    }
    const segments: MeasuredNoteSegment[] = []
    const pushWordSplit = (html: string) => {
      const totalWords = ((stripTags(html).match(/\S+/g)) || []).length
      if (totalWords <= 1 || measure(html) <= maxSegmentPx) {
        segments.push({ html, heightPx: measure(html) })
        return
      }
      let lo = 1
      let hi = totalWords - 1
      let best = 0
      while (lo <= hi) {
        const mid = (lo + hi) >> 1
        if (measure(splitHtmlAtWord(html, mid)[0]) <= maxSegmentPx) { best = mid; lo = mid + 1 } else hi = mid - 1
      }
      if (best === 0) {
        warnOnce({
          code: 'note-layout-unplaceable',
          message: `Note "${note.id}" has an unbreakable line taller than a page's note area`
        })
        segments.push({ html, heightPx: measure(html) })
        return
      }
      const [head, tail] = splitHtmlAtWord(html, best)
      segments.push({ html: head, heightPx: measure(head) })
      pushWordSplit(tail)
    }
    const whole = measure(note.html)
    if (whole <= maxSegmentPx) {
      segments.push({ html: note.html, heightPx: whole })
    } else {
      probe.innerHTML = `<div class="ooxml-note">${note.html}</div>`
      const noteElement = probe.firstElementChild!
      const children = Array.from(noteElement.children) as HTMLElement[]
      if (children.length < 2) {
        pushWordSplit(note.html)
      } else {
        // Group top-level blocks greedily at paragraph/row boundaries.
        const slotHeights = children.map((child, index) => {
          const next = children[index + 1]
          return Math.max(1, next ? next.offsetTop - child.offsetTop : noteElement.scrollHeight - child.offsetTop)
        })
        let groupHtml = ''
        let groupHeight = 0
        const flushGroup = () => {
          if (groupHtml) segments.push({ html: groupHtml, heightPx: measure(groupHtml) })
          groupHtml = ''
          groupHeight = 0
        }
        children.forEach((child, index) => {
          const height = slotHeights[index]
          if (height > maxSegmentPx) {
            flushGroup()
            pushWordSplit(child.outerHTML)
            return
          }
          if (groupHeight + height > maxSegmentPx && groupHtml) flushGroup()
          groupHtml += child.outerHTML
          groupHeight += height
        })
        flushGroup()
      }
    }
    probe.remove()
    if (segments.length > 64) throw new Error('Note segmentation exceeds the layout budget')
    segmentCache.set(cacheKey, segments)
    return segments
  }
  const stripTags = (html: string) => html.replace(/<[^>]*>/g, ' ')

  // One browser-measured pass over all flows at the given reflow state.
  // A fresh sandboxed frame is mounted per pass; packed flows are then laid
  // out by the block packer inside that same frame (probes measure splits).
  const measurePass = async (state: readonly FlowReflowState[]): Promise<MeasuredPass> => {
    const srcdoc = buildSrcdoc(state)
    if (srcdoc.length > 16 * 1024 * 1024) throw new Error('Document exceeds the layout frame budget')
    const frame = document.createElement('iframe')
    frame.setAttribute('sandbox', 'allow-same-origin')
    frame.style.cssText = `position:fixed;left:-100000px;top:0;width:${frameWidth}px;height:${frameHeight}px;visibility:hidden;border:0`
    const loaded = new Promise<void>((resolve, reject) => {
      frame.onload = () => resolve()
      frame.onerror = () => reject(new Error('Page layout frame failed'))
    })
    frame.srcdoc = srcdoc
    document.body.appendChild(frame)
    try {
      await wait(loaded)
      controller.signal.throwIfAborted()
      const doc = frame.contentDocument
      if (!doc) throw new Error('Page layout document unavailable')
      await wait(doc.fonts?.ready ?? Promise.resolve())
      await wait(Promise.all(Array.from(doc.querySelectorAll('img')).map(image =>
        image.complete ? Promise.resolve() : new Promise<void>(resolve => {
          image.onload = () => resolve(); image.onerror = () => resolve()
        }))))
      controller.signal.throwIfAborted()

      const result: MeasuredPass = { flows: [], noteHeightsPx: {}, noteSegments: {}, endnoteEntries: [] }
      let pageOffset = 0
      for (let flowIndex = 0; flowIndex < flows.length; flowIndex++) {
        const box = flowBoxes[flowIndex]
        const flow = flows[flowIndex]
        if (flowIsPacked[flowIndex]) {
          const flowElement = doc.querySelector<HTMLElement>(`.ooxml-flow-packed[data-flow="${flowIndex}"]`)
          if (!flowElement) throw new Error('Page layout flow measurement failed')
          const slotSpec = flowSlotSpecs[flowIndex]
          if (slotSpec) {
            const packed = await packColumnSlots(doc, flowElement, flowIndex, slotSpec, state[flowIndex].perPage, pageOffset)
            pageOffset += packed.pageCount
            result.flows.push({
              pageCount: packed.pageCount, sectionStarts: flow.sectionIndexes.map(s => packed.sectionStartPages.get(s) ?? 0),
              refs: [...packed.refPages.entries()].map(([id, pageInFlow]) => ({ id, kind: 'footnote' as const, pageInFlow })),
              content: packed.pagesColumns.map(columns => columns.join('')).join(''),
              packedColumns: packed.pagesColumns
            })
            continue
          }
          const packed = await packPackedFlow(doc, flowElement, flowIndex, state[flowIndex].perPage, pageOffset)
          pageOffset += packed.pageCount
          result.flows.push({
            pageCount: packed.pageCount, sectionStarts: flow.sectionIndexes.map(s => packed.sectionStartPages.get(s) ?? 0),
            refs: [...packed.refPages.entries()].map(([id, pageInFlow]) => ({ id, kind: 'footnote' as const, pageInFlow })),
            content: packed.pagesHtml.join(''), packedPages: packed.pagesHtml
          })
          continue
        }
        const flowElement = doc.querySelector<HTMLElement>(`.ooxml-flow[data-flow="${flowIndex}"]`)
        if (!flowElement) throw new Error('Page layout flow measurement failed')
        const columns = flowColumnGeometries[flowIndex]
        let columnCount: number
        let pageOf: (offsetLeft: number) => number
        if (columns) {
          const step = columns.columnWidth + columns.gap
          const totalColumns = Math.max(1, Math.round((flowElement.scrollWidth + columns.gap) / step))
          columnCount = Math.ceil(totalColumns / columns.perPage)
          pageOf = offsetLeft => Math.min(columnCount - 1, Math.max(0, Math.floor(Math.round(offsetLeft / step) / columns.perPage)))
        } else {
          columnCount = Math.max(1, Math.ceil((flowElement.scrollWidth - 0.5) / box.width))
          pageOf = offsetLeft => Math.min(columnCount - 1, Math.max(0, Math.floor(offsetLeft / box.width)))
        }
        if (pageOffset + columnCount > maxPages) throw new Error(`Document exceeds the ${maxPages}-page layout budget`)
        const refs: MeasuredFlow['refs'] = []
        for (const reference of Array.from(flowElement.querySelectorAll<HTMLElement>('sup[data-ooxml-note-ref]'))) {
          refs.push({
            id: reference.getAttribute('data-ooxml-note-ref')!,
            kind: reference.getAttribute('data-ooxml-note-kind') === 'endnote' ? 'endnote' : 'footnote',
            pageInFlow: pageOf(reference.offsetLeft)
          })
        }
        if (flow.synthetic) {
          for (const entry of Array.from(flowElement.querySelectorAll<HTMLElement>('[data-ooxml-endnote-entry]'))) {
            result.endnoteEntries.push({ id: entry.getAttribute('data-ooxml-endnote-entry')!, pageInFlow: pageOf(entry.offsetLeft) })
          }
        } else {
          // A row taller than the fragmentainer cannot split; it overflows.
          let rowWarnings = 0
          for (const row of Array.from(flowElement.querySelectorAll('tr'))) {
            if (rowWarnings >= MAX_WARNABLE_ROWS) break
            if ((row as HTMLElement).offsetHeight > box.height - state[flowIndex].uniform + 1) {
              rowWarnings++
              warnings.push({
                code: 'table-row-exceeds-page', sectionIndex: flow.sectionIndexes[0],
                message: `A table row in section ${flow.sectionIndexes[0] + 1} is taller than one page and cannot split`
              })
            }
          }
        }
        pageOffset += columnCount
        result.flows.push({
          pageCount: columnCount,
          sectionStarts: flow.sectionIndexes.map(sectionIndex => {
            const marker = flowElement.querySelector(`[data-ooxml-section-marker="${sectionIndex}"]`)
            return marker ? pageOf((marker as HTMLElement).offsetLeft) : 0
          }),
          refs,
          content: flowElement.innerHTML
        })
      }
      controller.signal.throwIfAborted()

      // Measure note heights and continuation segments at the content width
      // of the referencing flow (endnotes: the trailing synthetic flow).
      const referenceFlow = new Map<string, number>()
      result.flows.forEach((measuredFlow, flowIndex) => {
        for (const reference of measuredFlow.refs) if (!referenceFlow.has(reference.id)) referenceFlow.set(reference.id, flowIndex)
      })
      for (const note of [...footnotes, ...endnotePlan.ordered].slice(0, 500)) {
        const flowIndex = (note.kind ?? 'footnote') === 'endnote'
          ? flows.length - 1
          : referenceFlow.get(note.id) ?? 0
        const box = flowBoxes[flowIndex]
        const segments = segmentNote(doc, note, box.width, box.height - MIN_BODY_PX)
        result.noteSegments[note.id] = segments
        result.noteHeightsPx[note.id] = segments.reduce((sum, segment) => sum + segment.heightPx, 0)
      }
      return result
    } finally {
      frame.remove()
    }
  }

  /**
   * Measured block packer: lay out the flow's top-level blocks onto pages of
   * per-page capacity (content height minus that page's reserved note area).
   * Oversized paragraphs split between words and oversized tables split at
   * row boundaries — every split is browser-measured, never estimated.
   */
  const packPackedFlow = async (
    doc: Document, flowElement: HTMLElement, flowIndex: number,
    perPageReservation: readonly number[], globalPageOffset: number
  ): Promise<{ pagesHtml: string[]; pageCount: number; sectionStartPages: Map<number, number>; refPages: Map<string, number> }> => {
    const box = flowBoxes[flowIndex]
    const capacityAt = (page: number) => Math.max(MIN_BODY_PX, box.height - (perPageReservation[page] || 0))
    const heightCache = new Map<string, number>()
    const measureHtml = (html: string): number => {
      const cached = heightCache.get(html)
      if (cached !== undefined) return cached
      const probe = doc.createElement('div')
      probe.style.cssText = `display:flow-root;position:absolute;left:-100000px;top:0;visibility:hidden;width:${box.width}px`
      probe.innerHTML = html
      doc.body.appendChild(probe)
      const height = probe.offsetHeight
      probe.remove()
      if (heightCache.size > 4096) heightCache.clear()
      heightCache.set(html, height)
      return height
    }
    // Measure top-level blocks (slot heights via offsetTop deltas capture
    // real inter-block margins).
    const children = Array.from(flowElement.children) as HTMLElement[]
    let pendingBreak = false
    const blocks: PackPiece[] = []
    children.forEach((child, index) => {
      if (child.hasAttribute('data-page-break')) { pendingBreak = true; return }
      const next = children[index + 1] as HTMLElement | undefined
      const heightPx = Math.max(0, next ? next.offsetTop - child.offsetTop : flowElement.scrollHeight - child.offsetTop)
      let table: PackPiece['table']
      if (child.tagName === 'TABLE') {
        const rows = directTableRows(child)
        const rowHeights = rows.map((row, rowIndex) => {
          const after = rows[rowIndex + 1]
          return Math.max(1, after ? after.offsetTop - row.offsetTop : row.offsetHeight)
        })
        table = { rowHeights, rowOffset: 0, headerRows: child.querySelector(':scope > thead')?.children.length ?? 0 }
      }
      blocks.push({
        html: child.outerHTML,
        heightPx,
        wordCount: ((child.textContent || '').match(/\S+/g) || []).length,
        breakBefore: pendingBreak || child.getAttribute('data-page-break-before') === 'true',
        keepWithNext: child.getAttribute('data-keep-with-next') === 'true',
        table,
        refs: (Array.from(child.querySelectorAll('sup[data-ooxml-note-ref]')) as HTMLElement[])
          .filter(el => el.getAttribute('data-ooxml-note-kind') !== 'endnote')
          .map(el => {
            const index = child.tagName === 'TABLE' ? directTableRows(child).findIndex(row => row.contains(el)) : -1
            const rowIndex = index >= 0 ? index : undefined
            return { id: el.getAttribute('data-ooxml-note-ref')!, wordOffset: wordOffsetOfElement(child, el), rowIndex }
          }),
        markerSection: child.hasAttribute('data-ooxml-section-marker') ? Number(child.getAttribute('data-ooxml-section-marker')) : null
      })
      pendingBreak = false
    })

    const pagesHtml: string[] = ['']
    const sectionStartPages = new Map<number, number>()
    const refPages = new Map<string, number>()
    let page = 0
    let remaining = capacityAt(0)
    let pageHasContent = false
    let overflowWarnings = 0
    const newPage = () => {
      page++
      if (globalPageOffset + page >= maxPages) throw new Error(`Document exceeds the ${maxPages}-page layout budget`)
      pagesHtml.push('')
      remaining = capacityAt(page)
      pageHasContent = false
    }
    const place = (piece: PackPiece) => {
      pagesHtml[page] += piece.html
      remaining -= piece.heightPx
      if (piece.heightPx > 0) pageHasContent = true
      if (piece.markerSection !== null && !sectionStartPages.has(piece.markerSection)) sectionStartPages.set(piece.markerSection, page)
      for (const reference of piece.refs) if (!refPages.has(reference.id)) refPages.set(reference.id, page)
    }
    const queue = [...blocks]
    while (queue.length) {
      controller.signal.throwIfAborted()
      const piece = queue.shift()!
      if (piece.breakBefore && pageHasContent) newPage()
      if (piece.keepWithNext && queue[0] && !queue[0].breakBefore &&
        piece.heightPx + queue[0].heightPx > remaining + 0.5 && piece.heightPx <= remaining + 0.5) {
        newPage()
      }
      const full = capacityAt(page)
      if (piece.heightPx <= remaining + 0.5) { place(piece); continue }
      if (piece.heightPx <= full + 0.5 && pageHasContent) { newPage(); queue.unshift(piece); continue }
      // The piece is taller than the space left on this page: split it.
      if (piece.table && piece.table.rowHeights.length - piece.table.rowOffset > 1) {
        const { rowHeights, rowOffset, headerRows } = piece.table
        // Same continuation behavior as the column packer: every fragment after
        // the first repeats the table header, and the space that copy spends on
        // the page is reserved before body rows are fitted.
        const plan = planTableFragment({
          html: piece.html, rowHeights, rowOffset, headerRows,
          available: remaining, repeatHeader: true
        })
        const fitRows = plan.fitRows
        if (fitRows === 0) {
          if (pageHasContent) { newPage(); queue.unshift(piece); continue }
          if (overflowWarnings++ < MAX_WARNABLE_ROWS) {
            warnings.push({
              code: 'table-row-exceeds-page', sectionIndex: flows[flowIndex].sectionIndexes[0],
              message: `A table row in section ${flows[flowIndex].sectionIndexes[0] + 1} is taller than one page and cannot split`
            })
          }
          place(piece)
          continue
        }
        const head: PackPiece = {
          ...piece, html: plan.headHtml, heightPx: measureHtml(plan.headHtml),
          table: { rowHeights, rowOffset, headerRows },
          refs: piece.refs.filter(ref => ref.rowIndex === undefined || ref.rowIndex < rowOffset + fitRows)
        }
        const tail: PackPiece = {
          ...piece, html: plan.tailHtml, heightPx: measureHtml(plan.tailHtml),
          breakBefore: false, keepWithNext: false,
          table: { rowHeights, rowOffset: rowOffset + fitRows, headerRows },
          refs: piece.refs.filter(ref => ref.rowIndex !== undefined && ref.rowIndex >= rowOffset + fitRows)
        }
        place(head)
        queue.unshift(tail)
        newPage()
        continue
      }
      if (piece.wordCount > 1) {
        let lo = 1
        let hi = piece.wordCount - 1
        let best = 0
        while (lo <= hi) {
          const mid = (lo + hi) >> 1
          if (measureHtml(splitHtmlAtWord(piece.html, mid)[0]) <= remaining + 0.5) { best = mid; lo = mid + 1 } else hi = mid - 1
        }
        if (best === 0) {
          if (pageHasContent) { newPage(); queue.unshift(piece); continue }
          if (overflowWarnings++ < MAX_WARNABLE_ROWS) {
            warnings.push({
              code: 'block-exceeds-page', sectionIndex: flows[flowIndex].sectionIndexes[0],
              message: `A block in section ${flows[flowIndex].sectionIndexes[0] + 1} is taller than one page and cannot split further`
            })
          }
          place(piece)
          continue
        }
        const [headHtml, tailHtml] = splitHtmlAtWord(piece.html, best)
        place({
          ...piece, html: headHtml, heightPx: measureHtml(headHtml), wordCount: best, table: undefined,
          refs: piece.refs.filter(ref => ref.wordOffset < best)
        })
        queue.unshift({
          ...piece, html: tailHtml, heightPx: measureHtml(tailHtml), wordCount: piece.wordCount - best,
          breakBefore: false, keepWithNext: false, table: undefined,
          refs: piece.refs.filter(ref => ref.wordOffset >= best)
            .map(ref => ({ ...ref, wordOffset: ref.wordOffset - best }))
        })
        newPage()
        continue
      }
      // Atomic block (image, rule, single word) taller than a full page.
      if (pageHasContent) { newPage(); queue.unshift(piece); continue }
      if (piece.heightPx > full + 0.5 && overflowWarnings++ < MAX_WARNABLE_ROWS) {
        warnings.push({
          code: 'block-exceeds-page', sectionIndex: flows[flowIndex].sectionIndexes[0],
          message: `A block in section ${flows[flowIndex].sectionIndexes[0] + 1} is taller than one page and cannot split further`
        })
      }
      place(piece)
    }
    return { pagesHtml, pageCount: pagesHtml.length, sectionStartPages, refPages }
  }

  /**
   * Measured column-slot packer: lay the flow's top-level blocks into a
   * sequence of column slots (page 0 col 0..n, page 1 col 0..n, ...), each
   * slot measured at its ACTUAL width (unequal sets included — CSS columns
   * only do equal widths). Slot height is the flow content-box height minus
   * that page's reserved note area, so a page's reservation applies to ALL
   * its columns and noteless pages keep full-height slots. Paragraphs split
   * between words and tables at row boundaries (browser-measured binary
   * search / row fitting at the slot width); over-tall unsplittable blocks
   * report `block-exceeds-page` (fatal) and are never clipped silently.
   * Every token lands in exactly one slot fragment, in order.
   */
  const packColumnSlots = async (
    doc: Document, flowElement: HTMLElement, flowIndex: number,
    slots: { widths: number[]; perPage: number },
    perPageReservation: readonly number[], globalPageOffset: number
  ): Promise<{
    pagesColumns: string[][]; pageCount: number
    sectionStartPages: Map<number, number>; refPages: Map<string, number>
  }> => {
    const box = flowBoxes[flowIndex]
    const probe = doc.createElement('div')
    probe.style.cssText = 'display:flow-root;position:absolute;left:-100000px;top:0;visibility:hidden'
    doc.body.appendChild(probe)
    interface BlockMeasure { height: number; marginTop: number; marginBottom: number }
    const measureCache = new Map<string, BlockMeasure>()
    const widthOverflowReported = new Set<string>()
    const measureBlock = (html: string, width: number): BlockMeasure => {
      const key = `${width}|${html}`
      const cached = measureCache.get(key)
      if (cached) return cached
      probe.style.width = `${width}px`
      probe.innerHTML = html
      const child = probe.firstElementChild as HTMLElement | null
      let measured: BlockMeasure = { height: 0, marginTop: 0, marginBottom: 0 }
      if (child) {
        const style = doc.defaultView ? doc.defaultView.getComputedStyle(child) : null
        measured = {
          height: child.offsetHeight,
          marginTop: style ? parseFloat(style.marginTop) || 0 : 0,
          marginBottom: style ? parseFloat(style.marginBottom) || 0 : 0
        }
        // Horizontal overflow at the slot width would be CLIPPED by the
        // content box — refuse loudly (fatal class) instead of printing
        // truncated text.
        if (probe.scrollWidth > width + 1 && widthOverflowReported.size < MAX_WARNABLE_ROWS) {
          const signature = `${Math.round(width)}|${html.slice(0, 48)}`
          if (!widthOverflowReported.has(signature)) {
            widthOverflowReported.add(signature)
            warnings.push({
              code: 'block-exceeds-column-width', sectionIndex: flows[flowIndex].sectionIndexes[0],
              message: `A block in section ${flows[flowIndex].sectionIndexes[0] + 1} is wider than its ${Math.round(width)}px column and would clip; output is not verified`
            })
          }
        }
      }
      probe.innerHTML = ''
      if (measureCache.size > 8192) measureCache.clear()
      measureCache.set(key, measured)
      return measured
    }
    const measureTableRows = (html: string, width: number): number[] => {
      probe.style.width = `${width}px`
      probe.innerHTML = html
      const table = probe.firstElementChild
      const rows = table ? directTableRows(table) : []
      const heights = rows.map((row, index) => {
        const after = rows[index + 1]
        return Math.max(1, after ? after.offsetTop - row.offsetTop : row.offsetHeight)
      })
      probe.innerHTML = ''
      return heights
    }
    interface ColumnPiece {
      html: string
      wordCount: number
      breakBefore: boolean
      keepWithNext: boolean
      isTable: boolean
      refs: Array<{ id: string; wordOffset: number; rowIndex?: number }>
      markerSection: number | null
    }
    // Enumerate top-level blocks (margins from computed styles; heights are
    // re-measured per slot width on demand — a block can straddle columns
    // of different widths and its height changes with the slot).
    const children = Array.from(flowElement.children) as HTMLElement[]
    let pendingBreak = false
    const blocks: ColumnPiece[] = []
    children.forEach(child => {
      if (child.hasAttribute('data-page-break')) { pendingBreak = true; return }
      blocks.push({
        html: child.outerHTML,
        // Heights/margins are measured lazily at the CURRENT slot width:
        // a block can straddle columns of different widths.
        wordCount: ((child.textContent || '').match(/\S+/g) || []).length,
        breakBefore: pendingBreak || child.getAttribute('data-page-break-before') === 'true',
        keepWithNext: child.getAttribute('data-keep-with-next') === 'true',
        isTable: child.tagName === 'TABLE',
        refs: (Array.from(child.querySelectorAll('sup[data-ooxml-note-ref]')) as HTMLElement[])
          .filter(el => el.getAttribute('data-ooxml-note-kind') !== 'endnote')
          .map(el => {
            const index = child.tagName === 'TABLE' ? directTableRows(child).findIndex(row => row.contains(el)) : -1
            const rowIndex = index >= 0 ? index : undefined
            return { id: el.getAttribute('data-ooxml-note-ref')!, wordOffset: wordOffsetOfElement(child, el), rowIndex }
          }),
        markerSection: child.hasAttribute('data-ooxml-section-marker') ? Number(child.getAttribute('data-ooxml-section-marker')) : null
      })
      pendingBreak = false
    })

    let page = 0
    let column = 0
    let slotHtml = ''
    let slotUsed = 0 // excluding the trailing margin of the last placed piece
    let slotLastMarginBottom = 0
    const pagesColumns: string[][] = []
    const sectionStartPages = new Map<number, number>()
    const refPages = new Map<string, number>()
    let overflowWarnings = 0
    const slotWidth = () => slots.widths[column]
    const slotCapacity = () => Math.max(MIN_BODY_PX, box.height - (perPageReservation[page] || 0))
    const currentColumns = (): string[] => {
      while (pagesColumns.length <= page) pagesColumns.push([])
      return pagesColumns[page]
    }
    const advanceSlot = () => {
      currentColumns().push(slotHtml)
      slotHtml = ''
      slotUsed = 0
      slotLastMarginBottom = 0
      column++
      if (column >= slots.perPage) {
        column = 0
        page++
        if (globalPageOffset + page >= maxPages) throw new Error(`Document exceeds the ${maxPages}-page layout budget`)
      }
    }
    const metrics = (piece: ColumnPiece): BlockMeasure => measureBlock(piece.html, slotWidth())
    /** Space the piece would consume in the current slot (margin collapse). */
    const consumed = (piece: ColumnPiece, measured: BlockMeasure): number => {
      const gap = slotUsed === 0 && slotLastMarginBottom === 0
        ? measured.marginTop
        : Math.max(slotLastMarginBottom, measured.marginTop)
      return gap + measured.height + measured.marginBottom
    }
    const place = (piece: ColumnPiece, measured: BlockMeasure) => {
      const gap = slotUsed === 0 && slotLastMarginBottom === 0
        ? measured.marginTop
        : Math.max(slotLastMarginBottom, measured.marginTop)
      slotHtml += piece.html
      slotUsed += gap + measured.height
      slotLastMarginBottom = measured.marginBottom
      if (piece.markerSection !== null && !sectionStartPages.has(piece.markerSection)) sectionStartPages.set(piece.markerSection, page)
      for (const reference of piece.refs) if (!refPages.has(reference.id)) refPages.set(reference.id, page)
    }
    const slotEmpty = () => slotHtml === ''

    const queue = [...blocks]
    try {
      while (queue.length) {
        controller.signal.throwIfAborted()
        const piece = queue.shift()!
        if (piece.breakBefore && !slotEmpty()) advanceSlot()
        // Advance until the piece (measured at that slot's width) fits.
        for (;;) {
          const measured = metrics(piece)
          const need = consumed(piece, measured)
          if (need <= slotCapacity() - slotUsed + 0.5 || slotEmpty()) break
          advanceSlot()
        }
        let measured = metrics(piece)
        if (piece.keepWithNext && queue[0] && !queue[0].breakBefore) {
          const nextMeasured = measureBlock(queue[0].html, slotWidth())
          const pair = consumed(piece, measured) + Math.max(measured.marginBottom, nextMeasured.marginTop) +
            nextMeasured.height + nextMeasured.marginBottom
          if (pair > slotCapacity() - slotUsed + 0.5 && !slotEmpty()) {
            advanceSlot()
            measured = metrics(piece)
          }
        }
        const full = slotCapacity()
        const remaining = full - slotUsed
        if (consumed(piece, measured) <= remaining + 0.5) { place(piece, measured); continue }
        // Piece taller than the slot left: only possible on an empty slot
        // (the fit loop above advances otherwise) → must split it.
        if (piece.isTable) {
          const rowHeights = measureTableRows(piece.html, slotWidth())
          if (rowHeights.length > 1) {
            const fitRows = fitTableRows(remaining - measured.marginTop, rowHeights)
            if (fitRows === 0) {
              if (overflowWarnings++ < MAX_WARNABLE_ROWS) {
                warnings.push({
                  code: 'table-row-exceeds-page', sectionIndex: flows[flowIndex].sectionIndexes[0],
                  message: `A table row in section ${flows[flowIndex].sectionIndexes[0] + 1} is taller than one column slot and cannot split`
                })
              }
              place(piece, measured)
              continue
            }
            const parsed = new DOMParser().parseFromString(`<body>${piece.html}</body>`, 'text/html')
            const headerRows = parsed.querySelector('table')?.querySelector(':scope > thead')?.children.length ?? 0
            if (headerRows > 0 && fitRows <= headerRows) {
              throw new Error('Repeated table header leaves no room for a body row in this column')
            }
            const [headHtml, tailHtml] = splitTableAtRow(piece.html, fitRows, { repeatHeader: true })
            const tailDoc = new DOMParser().parseFromString(`<body>${tailHtml}</body>`, 'text/html')
            const repeatedRows = tailDoc.querySelector('[data-ooxml-repeat-header]')?.children.length ?? 0
            const headMeasure = measureBlock(headHtml, slotWidth())
            place({ ...piece, html: headHtml,
              refs: piece.refs.filter(ref => ref.rowIndex === undefined || ref.rowIndex < fitRows) },
              { height: headMeasure.height, marginTop: measured.marginTop, marginBottom: 0 })
            const tailTable = tailDoc.querySelector('table')
            if (tailTable && directTableRows(tailTable).length) {
              queue.unshift({ ...piece, html: tailHtml, breakBefore: false, keepWithNext: false,
                refs: piece.refs.filter(ref => ref.rowIndex !== undefined && ref.rowIndex >= fitRows)
                  .map(ref => ({ ...ref, rowIndex: ref.rowIndex! - fitRows + repeatedRows })) })
            }
            advanceSlot()
            continue
          }
        }
        if (piece.wordCount > 1) {
          let lo = 1
          let hi = piece.wordCount - 1
          let best = 0
          while (lo <= hi) {
            const mid = (lo + hi) >> 1
            const head = splitHtmlAtWord(piece.html, mid)[0]
            if (measured.marginTop + measureBlock(head, slotWidth()).height <= remaining + 0.5) { best = mid; lo = mid + 1 } else hi = mid - 1
          }
          if (best === 0) {
            if (overflowWarnings++ < MAX_WARNABLE_ROWS) {
              warnings.push({
                code: 'block-exceeds-page', sectionIndex: flows[flowIndex].sectionIndexes[0],
                message: `A block in section ${flows[flowIndex].sectionIndexes[0] + 1} is taller than one column slot and cannot split further`
              })
            }
            place(piece, measured)
            continue
          }
          const [headHtml, tailHtml] = splitHtmlAtWord(piece.html, best)
          const headMeasure = measureBlock(headHtml, slotWidth())
          place({ ...piece, html: headHtml,
            refs: piece.refs.filter(ref => ref.wordOffset < best) },
            { height: headMeasure.height, marginTop: measured.marginTop, marginBottom: 0 })
          queue.unshift({ ...piece, html: tailHtml, wordCount: piece.wordCount - best,
            breakBefore: false, keepWithNext: false,
            refs: piece.refs.filter(ref => ref.wordOffset >= best)
              .map(ref => ({ ...ref, wordOffset: ref.wordOffset - best })) })
          advanceSlot()
          continue
        }
        // Atomic block (image, rule, single word) taller than a full slot.
        if (measured.height > full + 0.5 && overflowWarnings++ < MAX_WARNABLE_ROWS) {
          warnings.push({
            code: 'block-exceeds-page', sectionIndex: flows[flowIndex].sectionIndexes[0],
            message: `A block in section ${flows[flowIndex].sectionIndexes[0] + 1} is taller than one column slot and cannot split further`
          })
        }
        place(piece, measured)
      }
    } finally {
      probe.remove()
    }
    // Flush the trailing slot (even when empty: the last column of a page).
    currentColumns().push(slotHtml)
    // Pad the final page's column row so every page has perPage fragments.
    while (pagesColumns[page].length < slots.perPage) pagesColumns[page].push('')
    return { pagesColumns, pageCount: pagesColumns.length, sectionStartPages, refPages }
  }

  try {
    // Iterative fixed point: measure → segment notes → place segments with
    // per-page reservations → re-measure, until reservations, reference
    // pages and page counts stop moving or the iteration budget runs out.
    const state: FlowReflowState[] = flows.map(() => ({ uniform: 0, perPage: [] }))
    const previousSignature: string[] = flows.map(() => '')
    const pinnedStartsByFlow: Array<Record<string, number>> = flows.map(() => ({}))
    let measured: MeasuredPass | null = null
    let placementsByFlow: Array<ReturnType<typeof placeNoteSegments> | null> = flows.map(() => null)
    let converged = footnotes.length === 0
    for (let iteration = 0; iteration <= maxReflow; iteration++) {
      measured = await measurePass(state)
      let allStable = true
      placementsByFlow = flows.map((flow, flowIndex) => {
        const measuredFlow = measured!.flows[flowIndex]
        const flowRefs = measuredFlow.refs.filter(reference => reference.kind === 'footnote')
        if (flowRefs.length === 0) return null
        const segmentHeights: Record<string, number[]> = {}
        for (const reference of flowRefs) {
          if (!segmentHeights[reference.id]) {
            const segments = measured!.noteSegments[reference.id]
            if (!segments) continue
            segmentHeights[reference.id] = segments.map(segment => segment.heightPx)
          }
        }
        const placement = placeNoteSegments(
          flowRefs.map(reference => ({ id: reference.id, pageIndex: reference.pageInFlow })),
          segmentHeights,
          {
            pageHeightPx: flowBoxes[flowIndex].height, minBodyPx: MIN_BODY_PX,
            initialPageCount: measuredFlow.pageCount, maxPages,
            pinnedStarts: pinnedStartsByFlow[flowIndex]
          }
        )
        pinnedStartsByFlow[flowIndex] = placement.starts
        const nextUniform = flowIsPacked[flowIndex] ? 0 : Math.max(0, ...placement.reservationsPx)
        // Pad to the flow's full page count so noteless trailing pages carry
        // an explicit ZERO reservation (never a uniform maximum).
        const nextPerPage = flowIsPacked[flowIndex]
          ? Array.from({ length: placement.pageCount }, (_, page) => placement.reservationsPx[page] || 0)
          : []
        const signature = JSON.stringify({
          uniform: Math.round(nextUniform), perPage: nextPerPage.map(Math.round),
          pages: placement.pageCount, starts: placement.starts,
          refs: flowRefs.map(reference => `${reference.id}:${reference.pageInFlow}`)
        })
        if (signature !== previousSignature[flowIndex] ||
          (flowIsPacked[flowIndex]
            ? !arraysEqualRounded(nextPerPage, state[flowIndex].perPage)
            : Math.abs(nextUniform - state[flowIndex].uniform) >= 0.5)) {
          allStable = false
        }
        previousSignature[flowIndex] = signature
        state[flowIndex] = { uniform: nextUniform, perPage: nextPerPage }
        return placement
      })
      if (footnotes.length === 0) break
      if (allStable && iteration > 0) { converged = true; break }
      if (iteration >= maxReflow) break
    }
    if (!measured) throw new Error('Page layout measurement failed')
    if (!converged) {
      warnings.push({
        code: 'note-reflow-not-converged',
        message: `Footnote areas did not reach a fixed point within ${maxReflow + 1} measurement passes; output is not verified for printing`
      })
    }

    // Final page counts: continuation pages appended by note placement
    // extend the flow beyond its measured body pages.
    const flowPageCounts = flows.map((flow, flowIndex) => {
      const placement = placementsByFlow[flowIndex]
      return Math.max(measured!.flows[flowIndex].pageCount, placement?.pageCount ?? 0)
    })
    const totalPages = flowPageCounts.reduce((sum, count) => sum + count, 0)
    if (totalPages > maxPages) throw new Error(`Document exceeds the ${maxPages}-page layout budget`)
    const blanks = planImplicitBlanks(allSections, flows, flowPageCounts)
    const flowGlobalStarts: number[] = []
    {
      let offset = 0
      flows.forEach((flow, flowIndex) => {
        flowGlobalStarts.push(offset + blanks.blanksBeforeFlow[flowIndex])
        offset += flowPageCounts[flowIndex]
      })
    }

    // Globalize note placements (per-flow page → physical page index).
    const notePlacements: OoxmlNotePlacement[] = []
    flows.forEach((flow, flowIndex) => {
      const placement = placementsByFlow[flowIndex]
      if (!placement) return
      for (const entry of placement.placements) {
        const segment = measured!.noteSegments[entry.id]?.[entry.segmentIndex]
        if (!segment) continue
        notePlacements.push({
          ...entry, html: segment.html,
          pageIndex: flowGlobalStarts[flowIndex] + entry.pageIndex
        })
      }
    })
    // Placement warnings of the final pass only (intermediate squeezes are
    // expected while the fixed point is being found).
    placementsByFlow.forEach((placement, flowIndex) => {
      if (!placement) return
      for (const warning of placement.warnings) {
        warnOnce({
          ...warning,
          pageIndex: warning.pageIndex !== undefined ? flowGlobalStarts[flowIndex] + warning.pageIndex : undefined
        })
      }
    })
    // Reference-without-body / body-without-reference coverage.
    {
      const globalRefs = measured.flows.flatMap((measuredFlow, flowIndex) =>
        measuredFlow.refs.filter(reference => reference.kind === 'footnote')
          .map(reference => ({ id: reference.id, pageIndex: flowGlobalStarts[flowIndex] + reference.pageInFlow })))
      const noteCheck = assignOoxmlNotes(footnotes, globalRefs, {})
      warnings.push(...noteCheck.warnings)
    }
    const planned = planOoxmlPages(
      allSections, flows, flowPageCounts,
      flows.map((flow, flowIndex) => measured!.flows[flowIndex].sectionStarts),
      {
        evenAndOddHeaders: options.evenAndOddHeaders, stories: options.stories,
        sectionStories: options.sectionStories, storySectionRule: options.storySectionRule, maxPages
      }
    )
    warnings.push(...planned.warnings)
    const pageNotes = new Map<number, string[]>()
    for (const placement of notePlacements) {
      const list = pageNotes.get(placement.pageIndex) || []
      if (!list.includes(placement.id)) list.push(placement.id)
      pageNotes.set(placement.pageIndex, list)
    }

    const endnotePageById = new Map(measured.endnoteEntries.map(entry =>
      [entry.id, flowGlobalStarts[flows.length - 1] + entry.pageInFlow]))
    const flowResults: OoxmlFlowResult[] = flows.map((flow, flowIndex) => {
      const box = flowBoxes[flowIndex]
      const measuredFlow = measured!.flows[flowIndex]
      const packedPages = measuredFlow.packedPages
        ? Array.from({ length: flowPageCounts[flowIndex] }, (_, page) => measuredFlow.packedPages![page] ?? '')
        : undefined
      const slotSpec = flowSlotSpecs[flowIndex]
      const columnPages = measuredFlow.packedColumns
        ? Array.from({ length: flowPageCounts[flowIndex] }, (_, page) =>
          Array.from({ length: slotSpec!.perPage }, (_, column) => measuredFlow.packedColumns![page]?.[column] ?? ''))
        : undefined
      return {
        sectionIndexes: flow.synthetic === 'endnotes' ? [preparedSections.length - 1] : [...flow.sectionIndexes],
        geometryPx: geometryToPx(flow.geometry),
        columns: flowColumnGeometries[flowIndex] ?? undefined,
        noteReservationPx: state[flowIndex].uniform,
        noteReservationsPx: flowIsPacked[flowIndex] ? state[flowIndex].perPage : undefined,
        packed: flowIsPacked[flowIndex] || undefined,
        synthetic: flow.synthetic,
        pagination: {
          content: measuredFlow.content, pageCount: flowPageCounts[flowIndex],
          width: box.width, height: box.height, pages: packedPages, columnPages
        }
      }
    })
    return {
      pages: planned.pages.map(page => ({ ...page,
        ...(flows[page.flowIndex]?.synthetic === 'endnotes' ? { sectionIndex: preparedSections.length - 1, isFirstOfSection: false } : {}),
        footnoteIds: page.blank ? [] : pageNotes.get(page.index) || [] })),
      flows: flowResults,
      notes: [...footnotes, ...endnotePlan.ordered].map(note => ({
        ...note,
        heightPx: measured!.noteHeightsPx[note.id] || 0,
        segments: measured!.noteSegments[note.id]?.length,
        pageIndex: (note.kind ?? 'footnote') === 'endnote'
          ? endnotePageById.get(note.id) ?? null
          : notePlacements.find(placement => placement.id === note.id)?.pageIndex ?? null
      })),
      notePlacements,
      warnings
    }
  } finally {
    clearTimeout(timer)
    signal?.removeEventListener('abort', cancel)
  }
}

function arraysEqualRounded(a: readonly number[], b: readonly number[]): boolean {
  if (a.length !== b.length) return false
  return a.every((value, index) => Math.abs(value - (b[index] || 0)) < 0.5)
}

const escapeHtml = (value: string) => value.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')

const REMOTE_PATTERN = /(?:src|href)\s*=\s*["']\s*(?:https?:)?\/\//i

/** Named `@page` rule per distinct flow geometry, in first-use order. */
export function ooxmlNamedPageRules(result: OoxmlPaginationResult): Map<string, string> {
  const geometryKeys = new Map<string, string>()
  for (const flow of result.flows) {
    const g = flow.geometryPx
    const key = `${g.width}x${g.height}`
    if (!geometryKeys.has(key)) geometryKeys.set(key, `ooxml-page-${geometryKeys.size}`)
  }
  return geometryKeys
}

/**
 * Shared packed page-body fragment: IDENTICAL geometry for the preview
 * (`presentOoxmlPage`) and the print document (`buildOoxmlPrintDocument`).
 * Column-slot-packed pages render each column at its actual width/offset
 * with separator rules between columns; single-column packed pages render
 * their one fragment. Never call for CSS-fragmented (non-packed) flows.
 */
export function ooxmlPackedPageFragment(flow: OoxmlFlowResult, columnIndex: number): { html: string; style: string } {
  if (!flow.packed) throw new Error('Packed page fragment requires a packed flow')
  const columnPages = flow.pagination.columnPages
  if (columnPages && flow.columns) {
    const columns = flow.columns
    const offsets = columnOffsetsPx(columns)
    const widths = columnWidthsPx(columns)
    const fragments = columnPages[columnIndex] || []
    const parts: string[] = []
    fragments.forEach((html, column) => {
      parts.push(`<div class="ooxml-column" data-column="${column}" style="position:absolute;left:${offsets[column]}px;top:0;width:${widths[column]}px">${html}</div>`)
    })
    if (columns.separator) {
      for (let column = 0; column < columns.perPage - 1; column++) {
        const gap = columns.gaps ? columns.gaps[column] : columns.gap
        parts.push(`<div class="ooxml-column-separator" data-column="${column}" style="position:absolute;left:${offsets[column] + widths[column] + gap / 2}px;top:0;bottom:0;border-left:1px solid #999"></div>`)
      }
    }
    return {
      html: `<div class="lexicon-page-packed" style="position:relative;width:${flow.pagination.width}px;height:${flow.pagination.height}px">${parts.join('')}</div>`,
      style: ''
    }
  }
  return { html: `<div class="lexicon-page-packed">${flow.pagination.pages?.[columnIndex] ?? ''}</div>`, style: '' }
}

/**
 * Per-page presentation spec for the preview UI (PrintPreview / performance
 * worker): everything needed to render one physical sheet without touching
 * `paginationFragment` or raw column indexes.
 *
 * - Blank pages (odd/even section starts) return an empty content spec; the
 *   caller renders an empty sheet of `geometryPx`.
 * - Multi-column flows return `columns` so the fragment wrapper uses the
 *   physical page-row width and per-column widths correctly.
 * - Story selection reports the EXACT effective variant per page and its
 *   HTML; `null` variant (or a variant missing from `stories`) means an
 *   intentionally blank story — never substitute the default variant.
 * - Notes are the measured per-page segments (continuations included), each
 *   already split to fit the page's note area.
 */
export interface OoxmlPagePresentation {
  index: number
  pageNumber: number
  /** Formatted page label when the governing section defines a format ('iv', 'C'). */
  displayNumber?: string
  blank: boolean
  geometryPx: OoxmlPageGeometryPx
  /** Named @page rule matching the assembled print document. */
  namedPage: string
  contentBox: { width: number; height: number }
  /** '' on blank pages. */
  contentHtml: string
  /** Inline style for the fragment wrapper inside the content box. */
  contentStyle: string
  columns?: OoxmlColumnGeometryPx
  header: { variant: OoxmlStoryVariant | null; html: string | null }
  footer: { variant: OoxmlStoryVariant | null; html: string | null }
  notes: Array<{ id: string; html: string; heightPx: number; continuation: boolean }>
  noteAreaHeightPx: number
}

export function presentOoxmlPage(
  result: OoxmlPaginationResult,
  pageIndex: number,
  options?: {
    stories?: OoxmlLayoutStories
    /** Render a model-owned story for the exact variant; null = blank story. */
    resolveStoryHtml?: (kind: OoxmlStoryKind, variant: OoxmlStoryVariant, page: OoxmlPaginationResult['pages'][number]) => string | null
  }
): OoxmlPagePresentation {
  if (!result || !Array.isArray(result.pages)) throw new Error('Invalid pagination result')
  const page = result.pages[pageIndex]
  if (!page) throw new Error('Invalid preview page')
  const flow = result.flows[page.flowIndex]
  if (!flow) throw new Error('Measured page references an unknown flow')
  const g = flow.geometryPx
  const namedPage = ooxmlNamedPageRules(result).get(`${g.width}x${g.height}`)!
  const contentBox = { width: g.width - g.left - g.right, height: g.height - g.top - g.bottom }
  const storyHtml = (kind: OoxmlStoryKind, variant: OoxmlStoryVariant | null): string | null => {
    if (page.blank || variant === null) return null
    if (options?.resolveStoryHtml) return options.resolveStoryHtml(kind, variant, page)
    return options?.stories?.[kind]?.[variant] ?? null
  }
  const placements: Array<{ id: string; html: string; heightPx: number; continuation: boolean }> = result.notePlacements
    ? result.notePlacements.filter(placement => placement.pageIndex === pageIndex)
      .map(placement => ({ id: placement.id, html: placement.html, heightPx: placement.heightPx, continuation: placement.continuation }))
    : page.footnoteIds.map(id => {
      const note = result.notes.find(entry => entry.id === id)
      return note ? { id, html: note.html, heightPx: note.heightPx, continuation: false } : null
    }).filter((entry): entry is { id: string; html: string; heightPx: number; continuation: boolean } => !!entry)
  let contentHtml = ''
  let contentStyle = ''
  if (!page.blank) {
    if (flow.packed) {
      const fragment = ooxmlPackedPageFragment(flow, page.columnIndex)
      contentHtml = fragment.html
      contentStyle = fragment.style
    } else {
      const columnStyle = flow.columns
        ? `column-width:${flow.columns.columnWidth}px;column-gap:${flow.columns.gap}px;${flow.columns.separator ? 'column-rule:1px solid #999;' : ''}`
        : `column-width:${flow.pagination.width}px;column-gap:0;`
      contentHtml = flow.pagination.content
      contentStyle = `height:${flow.pagination.height}px;width:${flow.pagination.width}px;${columnStyle}column-fill:auto;position:relative;left:-${page.columnIndex * flow.pagination.width}px`
    }
  }
  return {
    index: page.index, pageNumber: page.pageNumber, displayNumber: page.displayNumber, blank: page.blank === true,
    geometryPx: g, namedPage, contentBox, contentHtml, contentStyle,
    columns: page.blank ? undefined : flow.columns,
    header: { variant: page.blank ? null : page.headerVariant, html: storyHtml('header', page.headerVariant) },
    footer: { variant: page.blank ? null : page.footerVariant, html: storyHtml('footer', page.footerVariant) },
    notes: page.blank ? [] : placements,
    noteAreaHeightPx: placements.reduce((sum, placement) => sum + placement.heightPx, 0)
  }
}

/**
 * Typed render requirements for the preview/print UI: exactly what must be
 * rendered per page (story variants, blanks, note areas) plus the semantic
 * limits of the derived layout. `claimsWordParity` is always false — this is
 * browser-measured CSS fragmentation, not Word pagination.
 */
export interface OoxmlRenderRequirements {
  totalPages: number
  /** Physical page indexes that are explicit blank sheets (odd/even starts). */
  blankPages: number[]
  /** Per-page story variants; null means an intentionally blank story (never substitute the default variant). */
  stories: Array<{ pageIndex: number; pageNumber: number; displayNumber?: string; header: OoxmlStoryVariant | null; footer: OoxmlStoryVariant | null }>
  /** Bottom footnote areas per page (note ids; a continued note appears on each page its segments occupy). */
  footnoteAreas: Array<{ pageIndex: number; noteIds: string[] }>
  /** Pages receiving note continuation segments (segmentIndex > 0). */
  continuationPages: number[]
  /** Pages of the trailing endnote flow, when present. */
  endnotePages: number[]
  /** Semantic warning codes the UI must surface (or explicitly gate on). */
  warningCodes: string[]
  claimsWordParity: false
}

export function describeOoxmlRenderRequirements(result: OoxmlPaginationResult): OoxmlRenderRequirements {
  if (!result || !Array.isArray(result.pages)) throw new Error('Invalid pagination result')
  const endnoteFlow = result.flows.findIndex(flow => flow.synthetic === 'endnotes')
  return {
    totalPages: result.pages.length,
    blankPages: result.pages.filter(page => page.blank).map(page => page.index),
    stories: result.pages.map(page => ({
      pageIndex: page.index, pageNumber: page.pageNumber, displayNumber: page.displayNumber,
      header: page.blank ? null : page.headerVariant, footer: page.blank ? null : page.footerVariant
    })),
    footnoteAreas: result.pages
      .filter(page => page.footnoteIds.length > 0)
      .map(page => ({ pageIndex: page.index, noteIds: [...page.footnoteIds] })),
    continuationPages: [...new Set((result.notePlacements || [])
      .filter(placement => placement.continuation).map(placement => placement.pageIndex))],
    endnotePages: endnoteFlow === -1 ? [] : result.pages.filter(page => page.flowIndex === endnoteFlow && !page.blank).map(page => page.index),
    warningCodes: [...new Set(result.warnings.map(warning => warning.code))],
    claimsWordParity: false
  }
}

/**
 * Assemble the sandboxed print document: one fixed-size sheet per page with
 * per-geometry named `@page` rules (mixed orientations/sizes in one job),
 * explicit blank sheets for odd/even section starts, per-page multi-column
 * or block-packed fragments, header/footer stories per page variant and a
 * bottom note area of measured continuation segments. Throws when remote
 * content or the byte budget is exceeded.
 */
export function buildOoxmlPrintDocument(
  result: OoxmlPaginationResult,
  options: { title: string; stories?: OoxmlLayoutStories; css?: string;
    pageStories?: (page: OoxmlPaginationResult['pages'][number]) => { header: string; footer: string } }
): string {
  if (!result || !Array.isArray(result.pages) || !result.pages.length) throw new Error('No measured pages to print')
  const css = options.css ?? DOCUMENT_PRINT_CSS
  const fragments: string[] = []
  let total = css.length + options.title.length + 4096
  for (const flow of result.flows) total += flow.pagination.content.length
  for (const note of result.notes) total += note.html.length
  for (const story of Object.values(options.stories?.header || {}).concat(Object.values(options.stories?.footer || {}))) {
    total += (story || '').length
  }
  assertPrintDocumentBudget(total)

  const geometryKeys = ooxmlNamedPageRules(result)
  const pageRules: string[] = []
  for (const [key, name] of geometryKeys) {
    const [width, height] = key.split('x')
    pageRules.push(`@page ${name} { size: ${width}px ${height}px; margin: 0; }`)
  }

  const noteById = new Map(result.notes.map(note => [note.id, note]))
  const placementsByPage = new Map<number, OoxmlNotePlacement[]>()
  for (const placement of result.notePlacements || []) {
    const list = placementsByPage.get(placement.pageIndex) || []
    list.push(placement)
    placementsByPage.set(placement.pageIndex, list)
  }
  const sheets = result.pages.map(page => {
    const flow = result.flows[page.flowIndex]
    if (!flow) throw new Error('Measured page references an unknown flow')
    const g = flow.geometryPx
    const pageRule = geometryKeys.get(`${g.width}x${g.height}`)
    // Explicit blank physical page (odd/even section start): no content,
    // no header/footer stories — just a sheet of the section's geometry.
    if (page.blank) {
      const blank = `<section class="sheet sheet-blank" style="page:${pageRule};width:${g.width}px;height:${g.height}px"></section>`
      fragments.push(blank)
      return blank
    }
    const contentWidth = g.width - g.left - g.right
    const contentHeight = g.height - g.top - g.bottom
    const selected = options.pageStories?.(page)
    const headerHtml = selected?.header ?? (page.headerVariant ? options.stories?.header?.[page.headerVariant] || '' : '')
    const footerHtml = selected?.footer ?? (page.footerVariant ? options.stories?.footer?.[page.footerVariant] || '' : '')
    const placements = result.notePlacements
      ? (placementsByPage.get(page.index) || [])
      : page.footnoteIds
        .map(id => noteById.get(id))
        .filter((note): note is OoxmlPaginatedNote => !!note)
        .map(note => ({ id: note.id, segmentIndex: 0, pageIndex: page.index, heightPx: note.heightPx, continuation: false, html: note.html }))
    const notesHtml = placements
      .map(placement => `<div class="ooxml-note${placement.continuation ? ' ooxml-note-continued' : ''}">${placement.html}</div>`)
      .join('')
    let fragment: string
    if (flow.packed) {
      fragment = ooxmlPackedPageFragment(flow, page.columnIndex).html
    } else {
      const columnStyle = flow.columns
        ? `column-width:${flow.columns.columnWidth}px;column-gap:${flow.columns.gap}px;${flow.columns.separator ? 'column-rule:1px solid #999;' : ''}`
        : `column-width:${flow.pagination.width}px;column-gap:0;`
      const overflow = page.columnIndex >= flow.pagination.pageCount
      fragment = overflow
        ? '<div class="lexicon-page-flow"></div>'
        : `<div class="lexicon-page-flow" style="height:${flow.pagination.height}px;width:${flow.pagination.width}px;${columnStyle}column-fill:auto;position:relative;left:-${page.columnIndex * flow.pagination.width}px">${flow.pagination.content}</div>`
    }
    const sheet = `<section class="sheet" style="page:${pageRule};width:${g.width}px;height:${g.height}px">
      <header style="left:${g.left}px;right:${g.right}px;top:${g.header}px">${headerHtml}</header>
      <div class="lexicon-page-content" style="left:${g.left}px;top:${g.top}px;width:${contentWidth}px;height:${contentHeight}px">${fragment}</div>
      ${notesHtml ? `<div class="ooxml-notes" style="left:${g.left}px;width:${contentWidth}px;bottom:${g.bottom}px">${notesHtml}</div>` : ''}
      <footer style="left:${g.left}px;right:${g.right}px;bottom:${g.footer}px">${footerHtml}</footer>
    </section>`
    fragments.push(sheet)
    return sheet
  })
  total += fragments.join('').length
  assertPrintDocumentBudget(total)
  const body = sheets.join('')
  if (REMOTE_PATTERN.test(body)) throw new Error('Remote content is not allowed in print output')
  return `<html><head><meta http-equiv="Content-Security-Policy" content="default-src 'none'; img-src data:; style-src 'unsafe-inline'"><title>${escapeHtml(options.title)}</title>
<style>
  ${pageRules.join('\n')}
  ${css}
  html,body{margin:0;padding:0}
  .sheet{position:relative;overflow:hidden;break-after:page}
  .sheet:last-child{break-after:auto}
  .sheet-blank{break-after:page}
  .lexicon-page-content{position:absolute;overflow:hidden}
  header,footer{position:absolute;font:9px Georgia,serif;color:#666}
  .ooxml-notes{position:absolute;max-height:90%;overflow:hidden;border-top:1px solid #999;font-size:9pt;padding-top:2px}
  .ooxml-note{margin:0 0 2px}
  .ooxml-note-continued{opacity:1}
  .ooxml-endnotes .ooxml-note{margin:0 0 4px}
</style></head><body>${body}</body></html>`
}

