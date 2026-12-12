/**
 * DOM helpers for OOXML-derived layout: splitting editor HTML into sections,
 * preparing tables/footnotes for fragmentation, sanitizing layout input and
 * extracting comparable text. Requires a DOM (renderer window or jsdom).
 */
import type { SectionOrientation } from '../../shared/canonical-schema'
import { isWordPageLayout, type WordPageLayout } from '../../shared/word-formatting'
import type { OoxmlLayoutSection, OoxmlNoteInput } from './ooxml-layout'
import { markWordBodyTabInlineBreakConflicts } from './word-body-tab-layout'

export interface SplitSectionMarker {
  /** How the section following the marker starts. */
  startType: 'nextPage' | 'continuous' | 'oddPage' | 'evenPage'
  orientation?: SectionOrientation
}

export interface SplitSectionResult {
  html: string
  /** Null for the first section; otherwise the marker that begins this section. */
  start: SplitSectionMarker | null
}

const MAX_SPLIT_SECTIONS = 64

/**
 * Split editor HTML at atomic `[data-section-break]` markers. A marker's
 * `sectiontype`/`orientation` attributes describe the section that starts
 * after it, matching the canonical `insertSectionBreak` UX. Markers never
 * appear in the returned HTML.
 */
export function splitDocumentSections(html: string): SplitSectionResult[] {
  if (typeof html !== 'string' || html.length > 8 * 1024 * 1024) throw new Error('Invalid section source HTML')
  const doc = new DOMParser().parseFromString(`<body>${html}</body>`, 'text/html')
  const body = doc.body
  const sections: SplitSectionResult[] = []
  let current: Node[] = []
  const flush = (start: SplitSectionMarker | null) => {
    const holder = doc.createElement('div')
    for (const node of current) holder.appendChild(node)
    sections.push({ html: holder.innerHTML, start })
    current = []
  }
  let pendingStart: SplitSectionMarker | null = null
  for (const node of Array.from(body.childNodes)) {
    if (node.nodeType === 1 && (node as Element).hasAttribute('data-section-break')) {
      if (sections.length + 1 >= MAX_SPLIT_SECTIONS) throw new Error(`Document exceeds the ${MAX_SPLIT_SECTIONS}-section layout budget`)
      flush(pendingStart)
      const element = node as Element
      const rawType = element.getAttribute('sectiontype')
      const rawOrientation = element.getAttribute('orientation')
      pendingStart = {
        startType: rawType === 'continuous' ? 'continuous'
          : rawType === 'oddPage' ? 'oddPage'
            : rawType === 'evenPage' ? 'evenPage' : 'nextPage',
        orientation: rawOrientation === 'landscape' ? 'landscape' : rawOrientation === 'portrait' ? 'portrait' : undefined
      }
      continue
    }
    current.push(node)
  }
  flush(pendingStart)
  return sections
}

/**
 * Derive plain layout sections from editor HTML and a base geometry.
 * Landscape markers swap the base width/height; other geometry is inherited.
 * The sections workstream's `ooxml-sections.ts` adapter should replace this
 * with real per-section geometry once it lands; the output shape is identical.
 */
export function deriveLayoutSections(html: string, baseGeometry: WordPageLayout): OoxmlLayoutSection[] {
  if (!isWordPageLayout(baseGeometry)) throw new Error('Invalid base page geometry')
  return splitDocumentSections(html).map(section => {
    const landscape = section.start?.orientation === 'landscape'
    const geometry: WordPageLayout = landscape && baseGeometry.width < baseGeometry.height
      ? { ...baseGeometry, width: baseGeometry.height, height: baseGeometry.width }
      : { ...baseGeometry }
    // Inline manual page breaks become forced fragmentation boundaries here
    // (continuation clones carry data-page-break-before); refused ones stay
    // marked so the caller can warn.
    const contentHtml = splitInlinePageBreaksInHtml(section.html).html
    return { contentHtml, geometry, startType: section.start?.startType ?? 'nextPage' }
  })
}

/**
 * Promote a leading all-`<th>` row into a `<thead>` so repeated table headers
 * repeat under CSS fragmentation. Idempotent; skips tables that already have
 * a `<thead>` or whose first row is not entirely header cells.
 */
export function promoteTableHeaderRows(root: ParentNode): number {
  let promoted = 0
  const tables = root.querySelectorAll('table')
  for (const table of Array.from(tables).slice(0, 256)) {
    if (table.querySelector(':scope > thead')) continue
    const body = table.querySelector(':scope > tbody') || table
    const firstRow = body.querySelector(':scope > tr')
    if (!firstRow) continue
    const cells = Array.from(firstRow.children)
    if (!cells.length || cells.some(cell => cell.tagName !== 'TH')) continue
    const thead = table.ownerDocument.createElement('thead')
    thead.appendChild(firstRow)
    table.insertBefore(thead, table.firstChild)
    promoted++
  }
  return promoted
}

export interface ExtractedNoteReference { id: string; number: number }

export interface ExtractedNotes {
  footnotes: OoxmlNoteInput[]
  footnoteReferences: ExtractedNoteReference[]
  endnotes: OoxmlNoteInput[]
  endnoteReferences: ExtractedNoteReference[]
}

/**
 * Remove `.footnote-content[data-footnote-id]` / `.endnote-content[data-endnote-id]`
 * blocks from the flow and replace `<footnote-reference>` / `<endnote-reference>`
 * atoms with measurable superscript markers (`<sup data-ooxml-note-ref="id">n</sup>`,
 * endnotes additionally carry `data-ooxml-note-kind="endnote"`). Returns note
 * bodies in document order plus both reference sequences. Mutates the passed root.
 */
export function extractNotes(root: ParentNode): ExtractedNotes {
  const extractBodies = (selector: string, attribute: string): OoxmlNoteInput[] => {
    const notes: OoxmlNoteInput[] = []
    const seen = new Set<string>()
    for (const element of Array.from(root.querySelectorAll(selector))) {
      const id = element.getAttribute(attribute) || ''
      if (id && !seen.has(id)) {
        seen.add(id)
        const copy = element.cloneNode(true) as Element
        const label = copy.getAttribute('number')
        if (label) {
          if (label.length > 72 || /[\u0000-\u001F\u007F]/.test(label)) throw new Error('Invalid note body display label')
          const marker = copy.ownerDocument.createElement('sup')
          marker.className = 'ooxml-note-label'
          marker.textContent = label
          marker.setAttribute('style', 'margin-right:0.4em')
          const first = copy.querySelector('p') ?? copy
          first.insertBefore(marker, first.firstChild)
        }
        notes.push({ id, html: copy.innerHTML })
      }
      element.remove()
    }
    return notes
  }
  const extractReferences = (tag: string, kind: 'footnote' | 'endnote'): ExtractedNoteReference[] => {
    const references: ExtractedNoteReference[] = []
    let running = 0
    for (const element of Array.from(root.querySelectorAll(tag))) {
      const id = element.getAttribute('id') || ''
      const attrNumber = Number(element.getAttribute('number'))
      const label = element.getAttribute('number')
      if (label && (label.length > 72 || /[\u0000-\u001F\u007F]/.test(label))) throw new Error('Invalid note reference display label')
      running++
      const number = Number.isInteger(attrNumber) && attrNumber > 0 ? attrNumber : running
      const marker = element.ownerDocument.createElement('sup')
      if (id) marker.setAttribute('data-ooxml-note-ref', id)
      if (kind === 'endnote') marker.setAttribute('data-ooxml-note-kind', 'endnote')
      for (const key of ['data-word-measured-id', 'data-word-measured-note', 'data-ooxml-note-section']) {
        const value = element.getAttribute(key)
        if (value !== null) marker.setAttribute(key, value)
      }
      marker.textContent = label || String(number)
      element.replaceWith(marker)
      if (id) references.push({ id, number })
    }
    return references
  }
  const footnotes = extractBodies('.footnote-content[data-footnote-id]', 'data-footnote-id')
  const endnotes = extractBodies('.endnote-content[data-endnote-id]', 'data-endnote-id')
  const footnoteReferences = extractReferences('footnote-reference', 'footnote')
  const endnoteReferences = extractReferences('endnote-reference', 'endnote')
  return { footnotes, footnoteReferences, endnotes, endnoteReferences }
}

/**
 * Footnote-only view of {@link extractNotes} retained for callers that predate
 * endnote support. Endnote bodies/references are also extracted (so they never
 * leak into the measured flow) but are not part of the returned shape.
 */
export function extractFootnotes(root: ParentNode): { notes: OoxmlNoteInput[]; references: ExtractedNoteReference[] } {
  const extracted = extractNotes(root)
  return { notes: extracted.footnotes, references: extracted.footnoteReferences }
}

/**
 * Enforce the no-remote-content layout rule on sanitized HTML: strips
 * non-data image sources, `srcset`, and inline styles that reference URLs.
 * Returns the cleaned HTML and how many remote references were removed.
 */
export function stripRemoteLayoutContent(html: string): { html: string; removedRemote: number } {
  const doc = new DOMParser().parseFromString(`<body>${html}</body>`, 'text/html')
  let removedRemote = 0
  for (const image of Array.from(doc.querySelectorAll('img'))) {
    const src = image.getAttribute('src') || ''
    image.removeAttribute('srcset')
    if (src && !/^data:image\/(?:png|jpeg|gif|webp);base64,/i.test(src)) {
      image.removeAttribute('src')
      removedRemote++
    }
  }
  for (const element of Array.from(doc.querySelectorAll('[style]'))) {
    const style = element.getAttribute('style') || ''
    if (/url\s*\(|@import|expression\s*\(/i.test(style)) {
      element.removeAttribute('style')
      removedRemote++
    }
  }
  for (const element of Array.from(doc.querySelectorAll('iframe,object,embed,form,script,link'))) {
    element.remove()
    removedRemote++
  }
  return { html: doc.body.innerHTML, removedRemote }
}

/**
 * Split an HTML fragment at a word boundary, preserving markup. The split
 * lands BETWEEN whitespace-separated word tokens: word `wordIndex` (0-based,
 * counted over all text nodes in document order) becomes the first word of
 * the second fragment. Words themselves are never split, so the whitespace
 * token streams of the two fragments concatenate to the token stream of the
 * source exactly once (coverage-safe line splitting for oversized blocks).
 */
export function splitHtmlAtWord(html: string, wordIndex: number): [string, string] {
  if (!Number.isInteger(wordIndex) || wordIndex < 0) throw new Error('Invalid word split offset')
  const doc = new DOMParser().parseFromString(`<body>${html}</body>`, 'text/html')
  const locate = (root: HTMLElement) => {
    const walker = doc.createTreeWalker(root, 4 /* NodeFilter.SHOW_TEXT */)
    let words = 0
    while (walker.nextNode()) {
      const node = walker.currentNode as Text
      const text = node.nodeValue || ''
      const matches = [...text.matchAll(/\S+/g)]
      for (const match of matches) {
        if (words === wordIndex) {
          return { node, offset: match.index ?? 0 }
        }
        words++
      }
    }
    return { total: words }
  }
  const totalProbe = locate(doc.body)
  if ('total' in totalProbe) return [doc.body.innerHTML, '']
  if (wordIndex === 0) return ['', doc.body.innerHTML]
  const first = doc.createElement('div')
  first.innerHTML = doc.body.innerHTML
  const second = doc.createElement('div')
  second.innerHTML = doc.body.innerHTML
  const pointFirst = locate(first)
  if ('total' in pointFirst) throw new Error('Word split offset mismatch')
  const rangeFirst = doc.createRange()
  rangeFirst.setStart(pointFirst.node, pointFirst.offset)
  rangeFirst.setEnd(first, first.childNodes.length)
  rangeFirst.deleteContents()
  const pointSecond = locate(second)
  if ('total' in pointSecond) throw new Error('Word split offset mismatch')
  const rangeSecond = doc.createRange()
  rangeSecond.setStart(second, 0)
  rangeSecond.setEnd(pointSecond.node, pointSecond.offset)
  rangeSecond.deleteContents()
  return [first.innerHTML, second.innerHTML]
}

/**
 * Count whitespace-separated words in text nodes preceding `marker` inside
 * `root` (document order). Used to decide which side of a word-level split a
 * footnote reference lands on.
 */
export function wordOffsetOfElement(root: ParentNode, marker: Element): number {
  const doc = (root as Element).ownerDocument ?? (root as Document)
  const walker = doc.createTreeWalker(root, 4 /* NodeFilter.SHOW_TEXT */)
  let words = 0
  while (walker.nextNode()) {
    const node = walker.currentNode as Text
    if (marker.contains(node)) return words
    if (node.compareDocumentPosition(marker) & 2 /* Node.DOCUMENT_POSITION_PRECEDING */) return words
    words += ((node.nodeValue || '').match(/\S+/g) || []).length
  }
  return words
}

/**
 * Split a `<table>` fragment at a row boundary. `rowIndex` counts ALL rows in
 * document order (including a header row). The first fragment keeps the table
 * wrapper, any `colgroup`/`thead` and rows before `rowIndex`; the second keeps
 * the wrapper and `colgroup` with the remaining body rows. With
 * `repeatHeader` the tail also repeats a marked copy of the source `thead`
 * (the same continuation behavior the column packer uses) so a table that
 * spans pages keeps its headings; note-bearing headers refuse instead.
 */
/** Physical rows only: a nested table must remain inside its owning cell. */
export function directTableRows(table: Element): HTMLElement[] {
  return Array.from(table.querySelectorAll(':scope > tr, :scope > thead > tr, :scope > tbody > tr, :scope > tfoot > tr')) as HTMLElement[]
}

export function splitTableAtRow(html: string, rowIndex: number, options?: { repeatHeader?: boolean }): [string, string] {
  if (!Number.isInteger(rowIndex) || rowIndex < 0) throw new Error('Invalid table split row')
  const source = new DOMParser().parseFromString(`<body>${html}</body>`, 'text/html')
  const sourceTable = source.querySelector('table')
  if (!sourceTable) throw new Error('Table split requires a table fragment')
  const sourceRows = directTableRows(sourceTable)
  for (let index = 0; index < rowIndex && index < sourceRows.length; index++) {
    for (const cell of Array.from(sourceRows[index].children)) {
      const span = Number(cell.getAttribute('rowspan') ?? '1')
      if (span > 1 && index + span > rowIndex && rowIndex < sourceRows.length) {
        throw new Error('Table split cannot cross a vertically merged cell')
      }
    }
  }
  const build = (keep: (row: Element, index: number) => boolean): string => {
    const doc = new DOMParser().parseFromString(`<body>${html}</body>`, 'text/html')
    const table = doc.querySelector('table')
    if (!table) throw new Error('Table split requires a table fragment')
    const rows = directTableRows(table)
    rows.forEach((row, index) => { if (!keep(row, index)) row.remove() })
    // Drop a thead that ended up empty in the tail fragment.
    for (const thead of Array.from(table.querySelectorAll('thead'))) {
      if (!thead.querySelector('tr')) thead.remove()
    }
    for (const tbody of Array.from(table.querySelectorAll('tbody'))) {
      if (!tbody.querySelector('tr')) tbody.remove()
    }
    return doc.body.innerHTML
  }
  const head = build((_row, index) => index < rowIndex)
  let tail = build((_row, index) => index >= rowIndex)
  if (options?.repeatHeader) {
    const header = sourceTable.querySelector(':scope > thead')
    const tailDoc = new DOMParser().parseFromString(`<body>${tail}</body>`, 'text/html')
    const tailTable = tailDoc.querySelector('table')
    if (header && tailTable && !tailTable.querySelector(':scope > thead') && directTableRows(tailTable).length) {
      if (header.querySelector('[data-ooxml-note-ref]')) throw new Error('Repeated table headers containing note references are not supported')
      const copy = header.cloneNode(true) as Element
      copy.setAttribute('data-ooxml-repeat-header', 'true')
      tailTable.insertBefore(copy, tailTable.firstChild)
      tail = tailDoc.body.innerHTML
    }
  }
  return [head, tail]
}

/**
 * How many rows fit in `available` px, measured in row order from `startRow`.
 * `reservePx` is space the fragment must give up before its first row (the
 * header copy a continuation page repeats). The 0.5px slack matches the
 * packers' sub-pixel fit tolerance so a fragment is never split for rounding.
 */
export function fitTableRows(available: number, rowHeights: readonly number[], options?: {
  startRow?: number
  reservePx?: number
}): number {
  const start = options?.startRow ?? 0
  if (!Number.isInteger(start) || start < 0 || start > rowHeights.length) throw new Error('Invalid table row offset')
  if (!Number.isFinite(available)) throw new Error('Invalid table row space')
  let accumulated = options?.reservePx ?? 0
  if (!Number.isFinite(accumulated) || accumulated < 0) throw new Error('Invalid table row reservation')
  let fit = 0
  for (let index = start; index < rowHeights.length; index++) {
    const height = rowHeights[index]
    if (!Number.isFinite(height) || height < 0) throw new Error('Invalid table row height')
    if (accumulated + height > available + 0.5) break
    accumulated += height
    fit++
  }
  return fit
}

/**
 * Plan one page-sized fragment of a table that has to break.
 *
 * `rowHeights` are the ORIGINAL table's measured rows (header rows first) and
 * `rowOffset` is the original index of the first row the fragment still
 * carries, so a continuation fragment spends the height of the header copy its
 * page repeats BEFORE admitting any body row — otherwise a page would be
 * planned for rows that the repeated heading already pushed off it. The
 * returned pair is produced by {@link splitTableAtRow} with the requested
 * continuation behavior; note-bearing headers still refuse there, and a
 * repeated heading that fills a whole page refuses instead of overflowing.
 */
export function planTableFragment(input: {
  html: string
  rowHeights: readonly number[]
  rowOffset: number
  headerRows: number
  available: number
  repeatHeader: boolean
}): { fitRows: number; headHtml: string; tailHtml: string } {
  const { html, rowHeights, rowOffset, headerRows, available, repeatHeader } = input
  if (!Number.isInteger(rowOffset) || rowOffset < 0 || rowOffset > rowHeights.length) throw new Error('Invalid table row offset')
  if (!Number.isInteger(headerRows) || headerRows < 0 || headerRows > rowHeights.length) throw new Error('Invalid table header rows')
  const continuation = rowOffset > 0
  const headerHeightPx = rowHeights.slice(0, headerRows).reduce((sum, height) => sum + height, 0)
  // The split index is fragment-local: a continuation fragment already carries
  // the repeated header copy as its leading rows, while the first fragment's
  // header rows are still counted inside `fitRows`.
  const doc = new DOMParser().parseFromString(`<body>${html}</body>`, 'text/html')
  const fragmentHeaderRows = doc.querySelector('table')?.querySelector(':scope > thead')?.children.length ?? 0
  const fitRows = fitTableRows(available, rowHeights, {
    startRow: rowOffset,
    reservePx: continuation && repeatHeader ? headerHeightPx : 0
  })
  // A repeated heading that fills the page leaves no printable continuation:
  // refusing matches the column packer instead of overflowing the page.
  if (continuation && fragmentHeaderRows > 0 && fitRows === 0) {
    throw new Error('Repeated table header leaves no room for a body row on this page')
  }
  const splitRow = (continuation ? fragmentHeaderRows : 0) + fitRows
  const [headHtml, tailHtml] = splitTableAtRow(html, splitRow, { repeatHeader })
  return { fitRows, headHtml, tailHtml }
}

/** Whitespace-separated word count of an HTML fragment's text content. */
export function countHtmlWords(html: string): number {
  const doc = new DOMParser().parseFromString(`<body>${html}</body>`, 'text/html')
  return ((doc.body.textContent || '').match(/\S+/g) || []).length
}

/**
 * Ancestors an inline page break cannot be split through in the measured
 * print flow: splitting a table row/cell, a list (native ordered-list
 * numbering would restart or duplicate) or a note body is not provable, so
 * those breaks are REFUSED and marked, never silently honored as page breaks
 * and never silently degraded without disclosure.
 */
const INLINE_PAGE_BREAK_BLOCKED_ANCESTOR =
  'table,thead,tbody,tfoot,tr,td,th,caption,ul,ol,li,h1,h2,h3,h4,h5,h6,.footnote-content,.endnote-content,[data-word-object],[data-word-numbering],[data-numbering-label],[data-word-measured-heading]'

export interface InlinePageBreakSplitCounts { honored: number; refused: number }

export interface InlinePageBreakSplitResult extends InlinePageBreakSplitCounts { html: string }

/**
 * Honor inline manual page breaks (`<br data-inline-page-break="true">`) in a
 * measured print flow by splitting the enclosing flow block at each break:
 * the content before the break keeps its block, the content after it
 * continues in a clone that carries `data-page-break-before="true"` — the
 * same forced-fragmentation contract the block page break already uses, so
 * both the CSS fragmentation pass and the block packer paginate it exactly.
 * Paragraph/run styling is preserved because every ancestor between the break
 * and the flow child is shallow-cloned onto the continuation.
 *
 * Only the measurement DOM/HTML copy is split; the canonical document is
 * never touched. A break directly in the flow is replaced by the block-level
 * `[data-page-break]` marker. Breaks nested inside tables, lists or note
 * bodies are refused: they stay in place, marked
 * `data-inline-page-break-refused="true"`, so callers can warn explicitly.
 * Marks the atom carries in the editor are irrelevant here: the split
 * consumes the atom and divides its run's content around it.
 */
export function splitInlinePageBreaksUnder(root: ParentNode, options: { refuse?: boolean } = {}): InlinePageBreakSplitCounts {
  let honored = 0
  let refused = 0
  // A paragraph combining explicit body tabs with an inline page break is
  // out of scope: mark its tabs refused BEFORE the split clones the block
  // (the marker is cloned with it), so the tab layout pass warns fatally
  // instead of measuring one side of a split paragraph.
  markWordBodyTabInlineBreakConflicts(root)
  const breaks = Array.from(root.querySelectorAll('br[data-inline-page-break="true"]'))
  for (const br of breaks) {
    // Ancestor chain from the break up to (excluding) the flow root.
    const chain: Element[] = []
    let cursor: Element | null = br as Element
    while (cursor.parentElement && cursor.parentElement !== (root as Element)) {
      cursor = cursor.parentElement
      chain.push(cursor)
    }
    if (!cursor.parentElement) continue
    if (options.refuse || chain.some(element => element.matches(INLINE_PAGE_BREAK_BLOCKED_ANCESTOR))) {
      refused++
      br.setAttribute('data-inline-page-break-refused', 'true')
      continue
    }
    if (chain.length === 0) {
      // A break directly in the flow is exactly the block-level marker.
      const marker = br.ownerDocument.createElement('div')
      marker.setAttribute('data-page-break', 'true')
      br.replaceWith(marker)
      honored++
      continue
    }
    // Split every ancestor between the break and the flow child, bottom-up:
    // each clone takes the content after the break.
    let node: Node = br
    let topClone: Element | null = null
    while (node.parentNode && node.parentNode !== (root as Node)) {
      const parent = node.parentNode as Element
      const clone = parent.cloneNode(false) as Element
      let sibling = node.nextSibling
      while (sibling) {
        const next = sibling.nextSibling
        clone.appendChild(sibling)
        sibling = next
      }
      parent.parentNode!.insertBefore(clone, parent.nextSibling)
      node = parent
      topClone = clone
    }
    br.remove()
    topClone!.setAttribute('data-page-break-before', 'true')
    topClone!.setAttribute('data-inline-page-break-continuation', 'true')
    honored++
  }
  return { honored, refused }
}

/** String form of {@link splitInlinePageBreaksUnder} for section HTML slices. */
export function splitInlinePageBreaksInHtml(html: string, options: { refuse?: boolean } = {}): InlinePageBreakSplitResult {
  if (typeof html !== 'string') throw new Error('Invalid inline page break source HTML')
  if (!html.includes('data-inline-page-break')) return { html, honored: 0, refused: 0 }
  const doc = new DOMParser().parseFromString(`<body>${html}</body>`, 'text/html')
  const { honored, refused } = splitInlinePageBreaksUnder(doc.body, options)
  return { html: doc.body.innerHTML, honored, refused }
}

const COVERAGE_EXCLUDED = '[data-revision-history],[data-page-break],[data-section-break],footnote-reference,.footnote-content,endnote-reference,.endnote-content,[data-ooxml-note-ref],script,style,template'

/**
 * Whitespace-normalized text tokens of an HTML fragment, excluding layout
 * markers, note bodies, note markers and revision history. Used by the
 * print-coverage validators to prove no content is duplicated or missing.
 */
export function extractTextTokens(html: string, options?: { includeRepeatedHeaders?: boolean }): string[] {
  const doc = new DOMParser().parseFromString(`<body>${html}</body>`, 'text/html')
  for (const element of Array.from(doc.querySelectorAll(COVERAGE_EXCLUDED))) element.remove()
  if (!options?.includeRepeatedHeaders) {
    for (const element of Array.from(doc.querySelectorAll('[data-ooxml-repeat-header]'))) element.remove()
  }
  // Walk text nodes so adjacent elements (table cells, paragraphs) stay
  // separate tokens instead of concatenating like raw textContent would.
  const walker = doc.createTreeWalker(doc.body, 4 /* NodeFilter.SHOW_TEXT */)
  const parts: string[] = []
  while (walker.nextNode()) parts.push(walker.currentNode.nodeValue || '')
  return parts.join(' ').split(/\s+/).filter(token => token.length > 0)
}
