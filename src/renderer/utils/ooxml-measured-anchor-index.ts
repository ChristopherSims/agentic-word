/**
 * Measured anchor index: the producer API the fields worker consumes for
 * trusted PAGE / NUMPAGES / TOC / chapter contracts.
 *
 * For every heading, bookmark and named anchor in the authored sections this
 * module pins the EXACT physical placement produced by the measured layout
 * engine: physical page index, displayed page number (respecting restarts
 * and formats), section index (bound to the canonical section catalog via
 * the source-pinned twips geometry), column slot, and the exact measured
 * per-page fragment HTML that carries the anchor.
 *
 * Trust model: an index built here is data, not trust. Only an index wrapped
 * in a TrustedMeasurementEnvelope whose producer is the parent-owned
 * isolated hidden renderer (`producer: 'isolated-renderer'`), with a proven
 * deterministic double-run digest and no fatal layout warnings, may feed
 * trusted field values. Counts or positions submitted by the ordinary
 * workspace renderer are never trusted by themselves; callers must check
 * `isTrustedMeasurement` before writing PAGE/NUMPAGES/TOC results into the
 * canonical model.
 */

import type { WordPageLayout } from '../../shared/word-formatting'
import type { IsolatedMeasurementEnvelope } from '../../shared/word-measurement-envelope'
import type { OoxmlLayoutSection } from './ooxml-layout'
import type { OoxmlPaginationResult } from './ooxml-print'
import { partitionLayoutWarnings } from './ooxml-print-validation'

export type MeasuredAnchorKind = 'heading' | 'bookmark' | 'named-anchor'

export interface MeasuredAnchorRecord {
  /** Stable identifier: bookmark name, anchor name, element id or `heading:<ordinal>`. */
  anchorId: string
  kind: MeasuredAnchorKind
  /** Heading level 1..9 (native outline levels include 7..9). */
  level?: number
  /** First words of the anchor's own text, for human review (capped). */
  textPreview: string
  /** Physical page index in the print sheet order (0-based, blanks counted).
   *  Null when the anchor sits in an unpacked CSS flow and no measured
   *  position was supplied — such anchors are never trusted. */
  pageIndex: number | null
  /** Measured position within the page content box (CSS px), when measured. */
  xPx?: number | null
  yPx?: number | null
  /** Displayed page number on that sheet (respects section restarts). */
  pageNumber: number
  /** Formatted page label exactly as printed (e.g. 'iv'), decimal otherwise. */
  displayNumber: string
  /** Section whose geometry governs the page (canonical section ordinal). */
  sectionIndex: number
  /** Column slot within the page's fragmentation container (-1: none/blank). */
  columnIndex: number
  /** Exact measured fragment HTML of this page/column that carries the anchor. */
  fragmentHtml: string
}

export interface MeasuredPageRecord {
  index: number
  pageNumber: number
  displayNumber: string
  blank: boolean
  sectionIndex: number
  /** Source-pinned page geometry in twips (from the authored section). */
  geometryTwips: WordPageLayout
  /** Measured CSS pixel geometry actually used by the packer. */
  geometryPx: { width: number; height: number; top: number; right: number; bottom: number; left: number }
  columnIndex: number
  flowIndex: number
  footnoteIds: string[]
}

export interface MeasuredAnchorIndex {
  version: 1
  pageCount: number
  pages: MeasuredPageRecord[]
  anchors: MeasuredAnchorRecord[]
  /** Anchors found more than once across measured fragments (should not happen). */
  duplicateAnchors: string[]
  /** Anchors whose physical page could not be pinned (unpacked flow, no measured position). */
  unmeasuredAnchors: number
  /** Layout warnings (all classes) carried through for the envelope gate. */
  warningCodes: string[]
}

const PREVIEW_WORDS = 8

/** Anchors repeated by the fragmentation machinery (e.g. repeated table
 *  headers) are derived copies, not authored anchors; they are skipped.
 *  Note machinery (reference elements carry authoring ids like f1/e1) is
 *  not an authored anchor target and is stripped before scanning. */
const STRIP_BEFORE_SCAN = '[data-ooxml-repeat-header],footnote-reference,endnote-reference,.footnote-content,.endnote-content,[data-ooxml-note-ref],[data-revision-history],[data-page-break]'

interface FragmentAnchor {
  anchorId: string
  kind: MeasuredAnchorKind
  level?: number
  textPreview: string
}

/**
 * Unnamed heading identities continue across fragments: a heading fragment is
 * a page slice of the authored flow, so a per-fragment counter would mint the
 * same `heading:<n>` id twice and turn a genuine second heading into a
 * duplicate. The counter therefore lives in the scan state, not in the
 * fragment, and only headings WITHOUT an authored identity consume ordinals
 * so named headings never shift the unnamed sequence.
 */
interface FragmentScanState {
  headingOrdinal: number
}

function parseFragmentAnchors(html: string, state: FragmentScanState): FragmentAnchor[] {
  const doc = new DOMParser().parseFromString(`<body>${html}</body>`, 'text/html')
  for (const stripped of Array.from(doc.querySelectorAll(STRIP_BEFORE_SCAN))) stripped.remove()
  const anchors: FragmentAnchor[] = []
  const preview = (element: Element) => {
    const copy = element.cloneNode(true) as Element
    for (const br of Array.from(copy.querySelectorAll('br'))) br.replaceWith(doc.createTextNode(' '))
    return (copy.textContent || '').split(/\s+/).filter(Boolean).slice(0, PREVIEW_WORDS).join(' ')
  }
  for (const element of Array.from(doc.body.querySelectorAll('h1,h2,h3,h4,h5,h6,[data-word-measured-heading],[data-bookmark],a[name],[id]'))) {
    const tag = element.tagName.toLowerCase()
    const projectedLevel = element.getAttribute('data-word-measured-heading')
    const nativeLevel = projectedLevel !== null && /^[1-9]$/.test(projectedLevel) ? Number(projectedLevel) : null
    if (/^h[1-6]$/.test(tag) || nativeLevel !== null) {
      const named = element.getAttribute('data-word-measured-id') || element.getAttribute('data-bookmark') || element.getAttribute('id')
      if (!named) state.headingOrdinal += 1
      anchors.push({
        anchorId: named || `heading:${state.headingOrdinal}`,
        kind: 'heading', level: nativeLevel ?? Number(tag[1]), textPreview: preview(element)
      })
      continue
    }
    const bookmark = element.getAttribute('data-bookmark')
    if (bookmark) {
      anchors.push({ anchorId: bookmark, kind: 'bookmark', textPreview: preview(element) })
      continue
    }
    if (tag === 'a' && element.getAttribute('name')) {
      anchors.push({ anchorId: element.getAttribute('name')!, kind: 'named-anchor', textPreview: preview(element) })
      continue
    }
    const id = element.getAttribute('id')
    if (id && !/^ooxml-/.test(id)) {
      anchors.push({ anchorId: id, kind: 'named-anchor', textPreview: preview(element) })
    }
  }
  return anchors
}

/** Exact measured fragments of one physical page (slot order), or [] for blanks. */
export function pageFragments(result: OoxmlPaginationResult, pageIndex: number): string[] {
  const page = result.pages[pageIndex]
  if (!page || page.blank) return []
  const flow = result.flows[page.flowIndex]
  if (!flow || flow.packed !== true) {
    // Unpacked CSS flows attribute their content to the flow's first page.
    const first = result.pages.find(candidate => candidate.flowIndex === page.flowIndex && !candidate.blank)
    return first && first.index === pageIndex && flow ? [flow.pagination.content] : []
  }
  if (flow.pagination.columnPages) return flow.pagination.columnPages[page.columnIndex] || []
  const fragment = flow.pagination.pages?.[page.columnIndex]
  return fragment ? [fragment] : []
}

/**
 * Build the measured anchor index from a real pagination result. Every page
 * record is pinned to the authored section geometry (twips) AND the measured
 * pixel geometry; every anchor record carries the exact measured fragment.
 * Throws when an anchor lands on no page (coverage loss must not silently
 * produce a wrong TOC).
 */
export function buildMeasuredAnchorIndex(
  result: OoxmlPaginationResult,
  options: {
    sections: readonly OoxmlLayoutSection[]
    /**
     * Real measured positions from ooxml-anchor-measure (isolated hidden
     * window). Required to pin anchors of UNPACKED CSS flows; packed flows
     * are already pinned by their measured per-page fragments.
     */
    positions?: readonly { anchorId: string; pageIndex: number | null; xPx: number | null; yPx: number | null }[]
  }
): MeasuredAnchorIndex {
  const pages: MeasuredPageRecord[] = result.pages.map(page => {
    const flow = result.flows[page.flowIndex]
    // Synthetic flows (trailing endnote flow) may carry a sectionIndex beyond
    // the authored sections; resolve through the flow's source sections.
    const section = options.sections[page.sectionIndex] ||
      options.sections[flow?.sectionIndexes[0] ?? -1] ||
      (flow?.synthetic ? options.sections[options.sections.length - 1] : undefined)
    if (!section) throw new Error(`Page ${page.index + 1} references a missing section`)
    return {
      index: page.index, pageNumber: page.pageNumber,
      displayNumber: page.displayNumber || String(page.pageNumber),
      blank: page.blank === true, sectionIndex: page.sectionIndex,
      geometryTwips: section.geometry,
      geometryPx: flow ? {
        width: flow.geometryPx.width, height: flow.geometryPx.height,
        top: flow.geometryPx.top, right: flow.geometryPx.right,
        bottom: flow.geometryPx.bottom, left: flow.geometryPx.left
      } : { width: 0, height: 0, top: 0, right: 0, bottom: 0, left: 0 },
      columnIndex: page.columnIndex, flowIndex: page.flowIndex,
      footnoteIds: [...page.footnoteIds]
    }
  })
  const positions = new Map((options.positions || []).map(position => [position.anchorId, position]))
  const anchors: MeasuredAnchorRecord[] = []
  const seen = new Set<string>()
  const duplicateAnchors: string[] = []
  let unmeasuredAnchors = 0
  const scanState: FragmentScanState = { headingOrdinal: 0 }
  for (const page of result.pages) {
    if (page.blank) continue
    const flow = result.flows[page.flowIndex]
    const packed = flow?.packed === true
    // Unpacked flows render one shifted copy per page; scan only the flow's
    // first page copy and pin via measured positions.
    if (!packed) {
      const firstPage = result.pages.find(candidate => candidate.flowIndex === page.flowIndex && !candidate.blank)
      if (firstPage && firstPage.index !== page.index) continue
    }
    for (const fragment of pageFragments(result, page.index)) {
      for (const anchor of parseFragmentAnchors(fragment, scanState)) {
        if (seen.has(anchor.anchorId)) {
          if (!duplicateAnchors.includes(anchor.anchorId)) duplicateAnchors.push(anchor.anchorId)
          continue
        }
        seen.add(anchor.anchorId)
        const measured = positions.get(anchor.anchorId)
        if (measured && measured.pageIndex !== null && measured.pageIndex !== undefined) {
          const target = result.pages[measured.pageIndex]
          if (!target) throw new Error(`Anchor ${anchor.anchorId} measured onto a missing page`)
          anchors.push({
            ...anchor, pageIndex: target.index, pageNumber: target.pageNumber,
            displayNumber: target.displayNumber || String(target.pageNumber),
            sectionIndex: target.sectionIndex, columnIndex: target.columnIndex,
            xPx: measured.xPx, yPx: measured.yPx,
            fragmentHtml: pageFragments(result, target.index)[0] || fragment
          })
          continue
        }
        if (!packed) {
          // No measured position for an unpacked-flow anchor: unpinned.
          unmeasuredAnchors += 1
          anchors.push({
            ...anchor, pageIndex: null, pageNumber: 0, displayNumber: '',
            sectionIndex: page.sectionIndex, columnIndex: -1, fragmentHtml: fragment
          })
          continue
        }
        anchors.push({
          ...anchor, pageIndex: page.index, pageNumber: page.pageNumber,
          displayNumber: page.displayNumber || String(page.pageNumber),
          sectionIndex: page.sectionIndex, columnIndex: page.columnIndex,
          fragmentHtml: fragment
        })
      }
    }
  }
  return {
    version: 1, pageCount: result.pages.length, pages, anchors, duplicateAnchors,
    unmeasuredAnchors,
    warningCodes: result.warnings.map(warning => warning.code)
  }
}

/** Authored anchors declared in the source sections that the measured index
 *  failed to place — a coverage hole the fields worker must treat as fatal. */
export function findUnplacedAnchors(
  index: MeasuredAnchorIndex,
  options: { sections: readonly OoxmlLayoutSection[] }
): string[] {
  const declared = new Set<string>()
  // The authored sections are scanned in document order with the same
  // fragment state the measured index uses, so an unnamed heading keeps the
  // ordinal it was placed under across a page or section boundary.
  const scanState: FragmentScanState = { headingOrdinal: 0 }
  for (const section of options.sections) {
    for (const anchor of parseFragmentAnchors(section.contentHtml, scanState)) declared.add(anchor.anchorId)
  }
  const placed = new Set(index.anchors.map(anchor => anchor.anchorId))
  return [...declared].filter(anchorId => !placed.has(anchorId))
}

/** Deterministic digest of everything a field value may depend on. */
export function digestAnchorIndex(index: MeasuredAnchorIndex): string {
  return JSON.stringify({
    pageCount: index.pageCount,
    pages: index.pages.map(page => [page.index, page.pageNumber, page.displayNumber, page.blank, page.sectionIndex, page.columnIndex]),
    anchors: index.anchors.map(anchor => [anchor.anchorId, anchor.pageIndex, anchor.pageNumber, anchor.displayNumber])
  })
}

export interface TrustedMeasurementEnvelope extends IsolatedMeasurementEnvelope {
  kind: 'ooxml-measured-anchor-index'
  version: 1
  /**
   * Who produced the measurement. 'isolated-renderer' is the parent-owned
   * isolated hidden BrowserWindow harness; 'workspace-renderer' is the
   * ordinary editor renderer and is NEVER trusted by itself.
   */
  producer: 'isolated-renderer' | 'workspace-renderer'
  /** Unique run identifier (uuid) for audit trails. */
  runId: string
  /** True only when a second identical measured run produced the same digest. */
  deterministic: boolean
  digest: string
  fatalWarnings: string[]
  index: MeasuredAnchorIndex
}

export function createMeasurementEnvelope(
  index: MeasuredAnchorIndex,
  options: { producer: 'isolated-renderer' | 'workspace-renderer'; runId: string; deterministic: boolean }
): TrustedMeasurementEnvelope {
  if (!options.runId) throw new Error('Measurement envelopes require a run id')
  return {
    kind: 'ooxml-measured-anchor-index', version: 1,
    producer: options.producer, runId: options.runId,
    deterministic: options.deterministic === true,
    digest: digestAnchorIndex(index),
    fatalWarnings: partitionLayoutWarnings(index.warningCodes.map(code => ({ code }))).fatal.map(warning => warning.code),
    index
  }
}

/**
 * The trust gate for field values (PAGE/NUMPAGES/TOC/chapter maps). Only
 * isolated-renderer envelopes with a proven deterministic digest, no fatal
 * warnings and no duplicate anchors pass. Everything else must be recomputed
 * by the trusted producer, never believed.
 */
export function isTrustedMeasurement(envelope: unknown): envelope is TrustedMeasurementEnvelope {
  if (!envelope || typeof envelope !== 'object') return false
  const candidate = envelope as TrustedMeasurementEnvelope
  return candidate.kind === 'ooxml-measured-anchor-index' && candidate.version === 1 &&
    candidate.producer === 'isolated-renderer' && candidate.deterministic === true &&
    Array.isArray(candidate.fatalWarnings) && candidate.fatalWarnings.length === 0 &&
    Array.isArray(candidate.index?.anchors) && candidate.index.duplicateAnchors.length === 0 &&
    // Every anchor must be pinned to a physical page; unpinned anchors
    // (unpacked flows without measured positions) are never trusted.
    (candidate.index.unmeasuredAnchors ?? 1) === 0 &&
    candidate.index.anchors.every(anchor => anchor.pageIndex !== null) &&
    typeof candidate.digest === 'string' && candidate.digest === digestAnchorIndex(candidate.index)
}
