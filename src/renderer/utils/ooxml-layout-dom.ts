/**
 * DOM helpers for OOXML-derived layout: splitting editor HTML into sections,
 * preparing tables/footnotes for fragmentation, sanitizing layout input and
 * extracting comparable text. Requires a DOM (renderer window or jsdom).
 */
import type { SectionOrientation } from '../../shared/canonical-schema'
import { isWordPageLayout, type WordPageLayout } from '../../shared/word-formatting'
import type { OoxmlLayoutSection, OoxmlNoteInput } from './ooxml-layout'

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
    return { contentHtml: section.html, geometry, startType: section.start?.startType ?? 'nextPage' }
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
        notes.push({ id, html: element.innerHTML })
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
      running++
      const number = Number.isInteger(attrNumber) && attrNumber > 0 ? attrNumber : running
      const marker = element.ownerDocument.createElement('sup')
      if (id) marker.setAttribute('data-ooxml-note-ref', id)
      if (kind === 'endnote') marker.setAttribute('data-ooxml-note-kind', 'endnote')
      marker.textContent = String(number)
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
 * the wrapper and `colgroup` with the remaining body rows (the header is NOT
 * repeated — packed flows keep token coverage exact by construction).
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

/** Whitespace-separated word count of an HTML fragment's text content. */
export function countHtmlWords(html: string): number {
  const doc = new DOMParser().parseFromString(`<body>${html}</body>`, 'text/html')
  return ((doc.body.textContent || '').match(/\S+/g) || []).length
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
