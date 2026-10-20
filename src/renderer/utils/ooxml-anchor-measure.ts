/**
 * Real measured anchor positions inside the assembled print document.
 *
 * Runs in a REAL browser context (the parent-owned isolated hidden window):
 * the assembled print document is mounted, fonts are settled, and each
 * heading/bookmark/named anchor is located with getBoundingClientRect.
 *
 * Packed flows are trivially per-page (each page carries its own measured
 * fragment). Unpacked CSS flows render the SAME flow content once per page
 * with a column shift, so an anchor appears in every page copy; this module
 * computes the anchor's flow-relative x from any copy, derives the column
 * (page-in-flow) from the measured flow width, and pins the physical page
 * through the measured page plan. No page is guessed: if geometry cannot be
 * resolved the position is reported with pageIndex null, which the trust
 * gate in ooxml-measured-anchor-index rejects.
 */

import type { OoxmlPaginationResult } from './ooxml-print'

export interface MeasuredAnchorPosition {
  anchorId: string
  /** Physical page (0-based) or null when not resolvable. */
  pageIndex: number | null
  /** Position within the page content box (CSS px), null when unmeasured. */
  xPx: number | null
  yPx: number | null
}

const ANCHOR_SELECTOR = 'h1,h2,h3,h4,h5,h6,[data-word-measured-heading],[data-word-measured-id],[data-bookmark],a[name],[id]'
const STRIP_SELECTOR = 'footnote-reference,endnote-reference,.footnote-content,.endnote-content,[data-ooxml-note-ref],[data-revision-history],[data-page-break],[data-ooxml-repeat-header]'

/** Anchor identity for a live element (same rules as the fragment parser). */
export function anchorIdOfElement(element: Element): string | null {
  const sourceId = element.getAttribute('data-word-measured-id')
  if (sourceId) return sourceId
  const tag = element.tagName.toLowerCase()
  if (/^h[1-6]$/.test(tag)) return element.getAttribute('data-bookmark') || element.getAttribute('id')
  const bookmark = element.getAttribute('data-bookmark')
  if (bookmark) return bookmark
  if (tag === 'a' && element.getAttribute('name')) return element.getAttribute('name')
  const id = element.getAttribute('id')
  return id && !/^ooxml-/.test(id) ? id : null
}

/**
 * Measure anchor positions. `root` is the mounted print document (its
 * `section.sheet` elements must be in physical page order, which
 * buildOoxmlPrintDocument guarantees by mapping the measured page plan).
 * Unnamed headings are skipped here (no stable id); the fragment parser
 * covers them for packed flows.
 */
export function measureAnchorPositionsInPrintDocument(
  root: ParentNode,
  result: OoxmlPaginationResult
): MeasuredAnchorPosition[] {
  const sheets = Array.from(root.querySelectorAll('section.sheet'))
  const positions = new Map<string, MeasuredAnchorPosition>()
  const push = (anchorId: string, position: MeasuredAnchorPosition) => {
    if (!positions.has(anchorId)) positions.set(anchorId, position)
  }
  result.pages.forEach(page => {
    const sheet = sheets[page.index] as HTMLElement | undefined
    if (!sheet || page.blank) return
    const flow = result.flows[page.flowIndex]
    const content = sheet.querySelector('.lexicon-page-content') as HTMLElement | null
    if (!flow || !content) return
    const contentRect = content.getBoundingClientRect()
    const elements = Array.from(content.querySelectorAll(ANCHOR_SELECTOR))
      .filter(element => (element.hasAttribute('data-word-measured-note') &&
        !element.closest('[data-ooxml-repeat-header],.footnote-content,.endnote-content')) || !withinStripped(element))
    if (flow.packed === true) {
      // Per-page measured fragment: anchors here pin THIS page directly.
      for (const element of elements) {
        const anchorId = anchorIdOfElement(element)
        if (!anchorId) continue
        const rect = element.getBoundingClientRect()
        push(anchorId, {
          anchorId, pageIndex: page.index,
          xPx: rect.left - contentRect.left, yPx: rect.top - contentRect.top
        })
      }
      return
    }
    // Unpacked CSS flow: the same content is rendered once per page with a
    // column shift. Scan only the flow's first page copy; derive the column
    // (page-in-flow) from the flow-relative x and the measured flow width.
    const firstPage = result.pages.find(candidate => candidate.flowIndex === page.flowIndex && !candidate.blank)
    if (!firstPage || firstPage.index !== page.index) return
    const flowElement = content.querySelector('.lexicon-page-flow') as HTMLElement | null
    const width = flow.pagination.width
    if (!flowElement || !Number.isFinite(width) || width <= 0) {
      for (const element of elements) {
        const anchorId = anchorIdOfElement(element)
        if (anchorId) push(anchorId, { anchorId, pageIndex: null, xPx: null, yPx: null })
      }
      return
    }
    const flowRect = flowElement.getBoundingClientRect()
    for (const element of elements) {
      const anchorId = anchorIdOfElement(element)
      if (!anchorId) continue
      const rect = element.getBoundingClientRect()
      // Undo this copy's column shift to get the flow-relative x.
      const flowX = rect.left - flowRect.left + page.columnIndex * width
      const column = Math.max(0, Math.floor(flowX / width + 1e-6))
      const target = result.pages.find(candidate =>
        candidate.flowIndex === page.flowIndex && candidate.columnIndex === column && !candidate.blank)
      push(anchorId, {
        anchorId,
        pageIndex: target ? target.index : null,
        xPx: target ? flowX - column * width : null,
        yPx: target ? rect.top - contentRect.top : null
      })
    }
  })
  return [...positions.values()]
}

function withinStripped(element: Element): boolean {
  let node: Element | null = element
  while (node) {
    if (node.matches(STRIP_SELECTOR)) return true
    node = node.parentElement
  }
  return false
}
