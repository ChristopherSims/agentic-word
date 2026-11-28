/**
 * Pure (DOM-free) OOXML page-layout planning.
 *
 * This module turns a plain, interoperable section description into a
 * deterministic page plan: multi-section geometry, continuous/next-page
 * breaks, first/even/default header-footer story selection and page
 * numbering. It never mutates canonical document state and performs no
 * measurement; the browser-measured pass lives in `ooxml-print.ts`.
 *
 * Interop note: the sections workstream owns `src/shared/ooxml-sections.ts`.
 * Adapting its output to `OoxmlLayoutSection` only requires copying section
 * geometry (twips), break type, titlePage and page-number restart, plus the
 * sanitized body HTML slice per section. No types from that module are
 * imported here.
 */
import { isWordPageLayout, type WordPageLayout } from '../../shared/word-formatting'
import { formatWordPageNumber, isWordPageNumberLabel, type WordPageNumberFormat } from '../../shared/ooxml-page-number'

export type OoxmlStoryVariant = 'default' | 'first' | 'even'
export type OoxmlStoryKind = 'header' | 'footer'

/** How a section starts relative to the previous one (Word `w:type`). */
export type OoxmlSectionStartType = 'nextPage' | 'continuous' | 'oddPage' | 'evenPage'

/** One unequal-width column entry (Word `w:cols` with `w:equalWidth` off). */
export interface OoxmlLayoutColumnWidth {
  /** Column width in twips. */
  width: number
  /** Trailing gap before the next column in twips; overrides `space`. Ignored on the last column. */
  space?: number
}

/**
 * Multi-column section layout (Word `w:cols`). Equal-width sets use `count`
 * and `space`; unequal sets additionally carry `widths` (one entry per
 * column, matching the shared `WordColumns.widths` contract). Unequal sets
 * are packed by the measured column-slot packer at each column's ACTUAL
 * width — never approximated to equal widths. Widths whose sum (plus gaps)
 * exceeds the section content box are refused outright at validation;
 * a positive residual is left as trailing slack on the right (Word packs
 * explicit column widths from the left edge).
 */
export interface OoxmlLayoutColumns {
  /** Column count, 2..45 (1 is equivalent to no columns). */
  count: number
  /** Gap between columns in twips (Word default 720 = 0.5"). */
  space?: number
  /** `w:sep`: draw a vertical separator rule between columns. */
  separator?: boolean
  /** Per-column widths in twips (unequal sets only); length must equal `count`. */
  widths?: OoxmlLayoutColumnWidth[]
}

/** Word `w:pgNumType w:fmt` display formats for page numbers. */
export type OoxmlPageNumberFormat = WordPageNumberFormat

/** One document section as a layout input. HTML must already be sanitized. */
export interface OoxmlLayoutSection {
  /** Sanitized body HTML owned by this section (no section-break markers). */
  contentHtml: string
  /** Page geometry in twips (shared WordPageLayout contract). */
  geometry: WordPageLayout
  /** How this section starts relative to the previous one. Ignored on index 0. */
  startType: OoxmlSectionStartType
  /** Equal-width column flow inside this section's content box. */
  columns?: OoxmlLayoutColumns
  /** Use the first-page story variant on this section's first page. */
  titlePage?: boolean
  /** Restart displayed page numbering at this value (Word pgNumType start). */
  pageNumberStart?: number
  /** Display format for page numbers (Word pgNumType fmt). Default decimal. */
  pageNumberFormat?: OoxmlPageNumberFormat
}

/** Pre-rendered, sanitized story HTML per variant. Missing variant = not authored. */
export type OoxmlLayoutStories = Partial<Record<OoxmlStoryKind, Partial<Record<OoxmlStoryVariant, string>>>>

export interface OoxmlLayoutWarning {
  code: string
  message: string
  sectionIndex?: number
  pageIndex?: number
}

export const OOXML_LAYOUT_MAX_SECTIONS = 64
export const OOXML_LAYOUT_MAX_COLUMNS = 45
export const OOXML_LAYOUT_MAX_PAGES = 500
export const OOXML_LAYOUT_MAX_SECTION_HTML_BYTES = 2 * 1024 * 1024
export const OOXML_LAYOUT_MAX_TOTAL_HTML_BYTES = 8 * 1024 * 1024

/** A group of sections measured together in one CSS fragmentation flow. */
export interface OoxmlFlowPlan {
  sectionIndexes: number[]
  geometry: WordPageLayout
  /** True when consecutive continuous sections with equal geometry share this flow. */
  mergedContinuous: boolean
  /** Marks the synthetic trailing endnote flow (not an authored section). */
  synthetic?: 'endnotes'
}

/** Convert twips to CSS pixels at 96 DPI (identical to the existing preview: /15). */
export function twipsToPx(twips: number): number {
  return twips / 15
}

export interface OoxmlPageGeometryPx {
  width: number; height: number
  top: number; right: number; bottom: number; left: number
  header: number; footer: number
}

export function geometryToPx(geometry: WordPageLayout): OoxmlPageGeometryPx {
  return {
    width: twipsToPx(geometry.width), height: twipsToPx(geometry.height),
    top: twipsToPx(geometry.top), right: twipsToPx(geometry.right),
    bottom: twipsToPx(geometry.bottom), left: twipsToPx(geometry.left + (geometry.gutter || 0)),
    header: twipsToPx(geometry.header ?? 720), footer: twipsToPx(geometry.footer ?? 720)
  }
}

/** Content-box (fragmentainer) size used for measured column layout. */
export function contentBoxPx(geometry: WordPageLayout): { width: number; height: number } {
  const px = geometryToPx(geometry)
  return { width: px.width - px.left - px.right, height: px.height - px.top - px.bottom }
}

const equal = (a: WordPageLayout, b: WordPageLayout) =>
  a.width === b.width && a.height === b.height && a.top === b.top && a.right === b.right &&
  a.bottom === b.bottom && a.left === b.left && (a.gutter || 0) === (b.gutter || 0) &&
  (a.header ?? 720) === (b.header ?? 720) && (a.footer ?? 720) === (b.footer ?? 720)

export function geometriesEqual(a: WordPageLayout, b: WordPageLayout): boolean {
  return equal(a, b)
}

const normalizeColumns = (columns?: OoxmlLayoutColumns) =>
  !columns || columns.count <= 1 ? null :
    {
      count: columns.count, space: columns.space ?? 720, separator: columns.separator === true,
      widths: columns.widths
        ? columns.widths.map(column => ({ width: column.width, space: column.space }))
        : null
    }

/** Column-spec equality for flow merging (single-column ≡ absent). */
export function columnsEqual(a?: OoxmlLayoutColumns, b?: OoxmlLayoutColumns): boolean {
  const x = normalizeColumns(a)
  const y = normalizeColumns(b)
  if (x === null || y === null) return x === y
  if (x.count !== y.count || x.space !== y.space || x.separator !== y.separator) return false
  if (x.widths === null || y.widths === null) return x.widths === y.widths
  return x.widths.length === y.widths.length &&
    x.widths.every((column, index) =>
      column.width === y.widths![index].width && (column.space ?? null) === (y.widths![index].space ?? null))
}

export interface OoxmlColumnGeometryPx {
  /**
   * Width of one text column in CSS px (equal sets). For unequal sets this
   * is the equal-share width kept for legacy callers; use `widths` instead.
   */
  columnWidth: number
  /** Default gap between columns in CSS px. */
  gap: number
  /** Text columns per page (one "page row" = perPage columns). */
  perPage: number
  separator: boolean
  /** Unequal sets: actual per-column widths in CSS px (length `perPage`). */
  widths?: number[]
  /** Unequal sets: actual per-gap widths in CSS px (length `perPage - 1`). */
  gaps?: number[]
}

/** True when the column set carries explicit unequal widths. */
export function columnsAreUnequal(columns?: OoxmlLayoutColumns): boolean {
  return !!columns && columns.count > 1 && Array.isArray(columns.widths)
}

/**
 * Strict unequal-width budget check. Returns the residual content-box width
 * in twips (≥ 0: trailing slack left empty on the right, matching Word's
 * left-packed explicit column widths; < 0: the widths do not fit and must
 * be REFUSED, never silently equalized). Returns null for equal sets.
 */
export function unequalColumnResidualTwips(geometry: WordPageLayout, columns?: OoxmlLayoutColumns): number | null {
  const normalized = normalizeColumns(columns)
  if (!normalized || !normalized.widths) return null
  const boxTwips = geometry.width - geometry.left - geometry.right - (geometry.gutter || 0)
  const widths = normalized.widths.reduce((sum, column) => sum + column.width, 0)
  let gaps = 0
  for (let index = 0; index < normalized.count - 1; index++) {
    gaps += normalized.widths[index].space ?? normalized.space
  }
  return boxTwips - widths - gaps
}

/**
 * Fragmentation geometry for a multi-column section: the content box splits
 * into `count` columns. Equal sets divide the box evenly; unequal sets use
 * each column's actual width and per-column trailing gap. Returns null for
 * single-column sections. Callers must have run validation (budget refusal)
 * first; degenerate (too-narrow) widths are reported by the measured pass.
 */
export function columnGeometryPx(geometry: WordPageLayout, columns?: OoxmlLayoutColumns): OoxmlColumnGeometryPx | null {
  const normalized = normalizeColumns(columns)
  if (!normalized) return null
  const box = contentBoxPx(geometry)
  const gap = twipsToPx(normalized.space)
  const columnWidth = (box.width - (normalized.count - 1) * gap) / normalized.count
  if (normalized.widths) {
    const widths = normalized.widths.map(column => twipsToPx(column.width))
    const gaps: number[] = []
    for (let index = 0; index < normalized.count - 1; index++) {
      gaps.push(twipsToPx(normalized.widths[index].space ?? normalized.space))
    }
    return { columnWidth, gap, perPage: normalized.count, separator: normalized.separator, widths, gaps }
  }
  return { columnWidth, gap, perPage: normalized.count, separator: normalized.separator }
}

/** Left edge (CSS px, relative to the content box) of each column slot. */
export function columnOffsetsPx(columns: OoxmlColumnGeometryPx): number[] {
  const offsets: number[] = []
  let left = 0
  for (let index = 0; index < columns.perPage; index++) {
    offsets.push(left)
    const width = columns.widths ? columns.widths[index] : columns.columnWidth
    const gap = columns.gaps ? (columns.gaps[index] ?? 0) : columns.gap
    left += width + gap
  }
  return offsets
}

/** Actual width (CSS px) of each column slot. */
export function columnWidthsPx(columns: OoxmlColumnGeometryPx): number[] {
  return Array.from({ length: columns.perPage }, (_, index) =>
    columns.widths ? columns.widths[index] : columns.columnWidth)
}

export function isOoxmlPageNumberFormat(value: unknown): value is OoxmlPageNumberFormat {
  return isWordPageNumberLabel(value)
}

const ROMAN_TABLE: Array<[number, string]> = [
  [1000, 'M'], [900, 'CM'], [500, 'D'], [400, 'CD'], [100, 'C'], [90, 'XC'],
  [50, 'L'], [40, 'XL'], [10, 'X'], [9, 'IX'], [5, 'V'], [4, 'IV'], [1, 'I']
]

/**
 * Format a displayed page number (Word `w:pgNumType w:fmt`). Formats whose
 * domain cannot represent the value (Roman 0 or > 3999, letters ≤ 0) are
 * REFUSED with an error — never silently substituted (matching the shared
 * sections contract). Letter formats follow Word's A..Z, AA, BB sequence.
 */
export function formatOoxmlPageNumber(value: number, format?: OoxmlPageNumberFormat): string {
  if (!Number.isInteger(value) || value < 0 || value > 32767) throw new Error('Invalid page number to format')
  const kind = format ?? 'decimal'
  if (kind === 'decimal') return String(value)
  if (kind === 'decimalZero') return String(value).padStart(2, '0')
  if (kind === 'hex' || kind === 'decimalFullWidth' || kind === 'decimalEnclosedCircle') {
    return formatWordPageNumber(value, kind)
  }
  if (value < 1) throw new Error(`Page number format '${kind}' cannot display ${value}`)
  if (kind === 'upperRoman' || kind === 'lowerRoman') {
    if (value > 3999) throw new Error(`Page number format '${kind}' cannot display ${value}`)
    let remaining = value
    let out = ''
    for (const [amount, glyph] of ROMAN_TABLE) {
      while (remaining >= amount) { out += glyph; remaining -= amount }
    }
    return kind === 'lowerRoman' ? out.toLowerCase() : out
  }
  return formatWordPageNumber(value, kind)
}

/** Validate the plain layout input; throws on hard errors before any DOM work. */
export function validateLayoutSections(sections: readonly OoxmlLayoutSection[]): void {
  if (!Array.isArray(sections) || sections.length === 0) throw new Error('At least one layout section is required')
  if (sections.length > OOXML_LAYOUT_MAX_SECTIONS) {
    throw new Error(`Document exceeds the ${OOXML_LAYOUT_MAX_SECTIONS}-section layout budget`)
  }
  let total = 0
  sections.forEach((section, index) => {
    if (!section || typeof section !== 'object') throw new Error(`Layout section ${index + 1} is invalid`)
    if (typeof section.contentHtml !== 'string') throw new Error(`Layout section ${index + 1} has no content`)
    if (!isWordPageLayout(section.geometry)) throw new Error(`Layout section ${index + 1} has invalid page geometry`)
    if (index > 0 && !['nextPage', 'continuous', 'oddPage', 'evenPage'].includes(section.startType)) {
      throw new Error(`Layout section ${index + 1} has an unsupported break type`)
    }
    if (section.columns !== undefined) {
      const columns = section.columns
      if (!columns || typeof columns !== 'object' ||
        !Number.isInteger(columns.count) || columns.count < 1 || columns.count > OOXML_LAYOUT_MAX_COLUMNS) {
        throw new Error(`Layout section ${index + 1} has an invalid column count`)
      }
      if (columns.space !== undefined &&
        (!Number.isInteger(columns.space) || columns.space < 0 || columns.space > 31680)) {
        throw new Error(`Layout section ${index + 1} has an invalid column gap`)
      }
      if (columns.separator !== undefined && typeof columns.separator !== 'boolean') {
        throw new Error(`Layout section ${index + 1} has an invalid column separator flag`)
      }
      if (columns.widths !== undefined) {
        if (!Array.isArray(columns.widths) || columns.widths.length !== columns.count) {
          throw new Error(`Layout section ${index + 1} column widths must provide exactly ${columns.count} entries`)
        }
        columns.widths.forEach((column: OoxmlLayoutColumnWidth, columnIndex: number) => {
          if (!column || typeof column !== 'object' ||
            !Number.isInteger(column.width) || column.width < 1 || column.width > 31680) {
            throw new Error(`Layout section ${index + 1} column ${columnIndex + 1} has an invalid width`)
          }
          if (column.space !== undefined &&
            (!Number.isInteger(column.space) || column.space < 0 || column.space > 31680)) {
            throw new Error(`Layout section ${index + 1} column ${columnIndex + 1} has an invalid trailing gap`)
          }
        })
        // Strict budget policy: widths + gaps must fit the content box.
        // Overflow is REFUSED here — never silently equalized. A positive
        // residual is legal trailing slack (explicit widths pack left).
        if (unequalColumnResidualTwips(section.geometry, columns)! < 0) {
          throw new Error(`Layout section ${index + 1} column widths exceed the content box; refusing to equalize`)
        }
      }
    }
    if (section.pageNumberStart !== undefined &&
      (!Number.isInteger(section.pageNumberStart) || section.pageNumberStart < 0 || section.pageNumberStart > 32767)) {
      throw new Error(`Layout section ${index + 1} has an invalid page number restart`)
    }
    if (section.pageNumberFormat !== undefined && !isOoxmlPageNumberFormat(section.pageNumberFormat)) {
      throw new Error(`Layout section ${index + 1} has an invalid page number format`)
    }
    total += section.contentHtml.length
    if (section.contentHtml.length > OOXML_LAYOUT_MAX_SECTION_HTML_BYTES) {
      throw new Error(`Layout section ${index + 1} exceeds the layout budget`)
    }
  })
  if (total > OOXML_LAYOUT_MAX_TOTAL_HTML_BYTES) throw new Error('Document exceeds the total layout budget')
}

/**
 * Group sections into measured flows. A continuous section with geometry and
 * column layout identical to the previous section merges into the same
 * fragmentation flow (content continues on the same page). A continuous
 * section with different geometry or columns cannot change its flow mid-page
 * in CSS fragmentation, so it starts a new flow on a fresh page and reports
 * `continuous-geometry-promoted` / `continuous-columns-promoted`.
 */
export function planOoxmlFlows(sections: readonly OoxmlLayoutSection[]): { flows: OoxmlFlowPlan[]; warnings: OoxmlLayoutWarning[] } {
  validateLayoutSections(sections)
  const flows: OoxmlFlowPlan[] = []
  const warnings: OoxmlLayoutWarning[] = []
  sections.forEach((section, index) => {
    const previous = flows[flows.length - 1]
    const previousSection = previous ? sections[previous.sectionIndexes[previous.sectionIndexes.length - 1]] : undefined
    const merge = index > 0 && section.startType === 'continuous' && previous && previousSection &&
      geometriesEqual(previousSection.geometry, section.geometry) &&
      columnsEqual(previousSection.columns, section.columns)
    if (merge) {
      previous.sectionIndexes.push(index)
      previous.mergedContinuous = true
      return
    }
    if (index > 0 && section.startType === 'continuous' && previousSection) {
      if (!geometriesEqual(previousSection.geometry, section.geometry)) {
        warnings.push({
          code: 'continuous-geometry-promoted', sectionIndex: index,
          message: `Section ${index + 1} is continuous but changes page geometry; it starts on a new page in this layout`
        })
      } else {
        warnings.push({
          code: 'continuous-columns-promoted', sectionIndex: index,
          message: `Section ${index + 1} is continuous but changes column layout; it starts on a new page in this layout`
        })
      }
    }
    flows.push({ sectionIndexes: [index], geometry: section.geometry, mergedContinuous: false })
  })
  return { flows, warnings }
}

/**
 * Word-style story variant selection for one page.
 *
 * `available` must be the EFFECTIVE slots for the governing section: Word
 * resolves a missing header/footer reference by inheriting the SAME variant
 * from an earlier section ("link to previous"), never by substituting the
 * default variant. The caller (parent's `effectiveStorySlots` resolution)
 * performs that inheritance before calling; this function therefore never
 * falls back from first/even to default. When a wanted first/even slot is
 * still empty after inheritance, the page story is blank (`null`), matching
 * a fresh Word title/even page. `fellBack` is retained for API stability and
 * is always `false` under these semantics.
 */
export function selectStoryVariant(options: {
  kind: OoxmlStoryKind
  available: Partial<Record<OoxmlStoryVariant, unknown>> | undefined
  isFirstOfSection: boolean
  titlePage: boolean
  /** Displayed (possibly restarted) page number; parity drives even/odd selection. */
  pageNumber: number
  evenAndOddHeaders: boolean
}): { variant: OoxmlStoryVariant | null; fellBack: boolean } {
  const available = options.available || {}
  const has = (variant: OoxmlStoryVariant) => available[variant] != null
  if (options.titlePage && options.isFirstOfSection) {
    return { variant: has('first') ? 'first' : null, fellBack: false }
  }
  if (options.evenAndOddHeaders && options.pageNumber % 2 === 0) {
    return { variant: has('even') ? 'even' : null, fellBack: false }
  }
  return { variant: has('default') ? 'default' : null, fellBack: false }
}

export interface OoxmlPlannedPage {
  index: number
  /** Displayed page number (respects section restarts). Blank pages consume a number. */
  pageNumber: number
  /**
   * Formatted page label when the governing section defines
   * `pageNumberFormat` (e.g. 'iv', 'C'); undefined for plain decimal.
   * Blank pages carry the label of the number they consumed.
   */
  displayNumber?: string
  flowIndex: number
  /** Column index within the flow's fragmentation container; -1 on blank pages. */
  columnIndex: number
  /**
   * True for an explicit blank physical page inserted by an odd/even section
   * start. Blank pages render with the starting section's page geometry, no
   * content and no header/footer stories (matching Word's print-time blank).
   */
  blank?: boolean
  /** Section whose stories govern this page. */
  sectionIndex: number
  /** All sections contributing content to this page (>1 only on continuous boundaries). */
  sectionsOnPage: number[]
  isFirstOfSection: boolean
  headerVariant: OoxmlStoryVariant | null
  footerVariant: OoxmlStoryVariant | null
  /** Retained for result-shape stability; always false (no first/even→default fallback). */
  storyFallback: boolean
}

/**
 * Assign pages for measured flows. `sectionStartColumns[flowIndex][k]` is the
 * 0-based column where flow section k starts (0 for the first). Pages inherit
 * their flow's geometry because merged flows only contain equal-geometry
 * sections. Pages containing a continuous boundary warn `mixed-section-page`;
 * the governing section follows `storySectionRule` (default `lastOnPage`,
 * matching the section in effect at the end of the page).
 */
/**
 * Odd/even section starts: the section's first page must land on a physical
 * sheet of matching parity. When it would not, Word inserts one completely
 * blank page at print time; this plan makes that page explicit and tells the
 * measured pass how many blanks precede each flow so reference page indexes
 * (measured without blanks) can be shifted onto the final page sequence.
 * Blank pages render with the starting section's page geometry, no content
 * and no stories, and consume a displayed page number.
 */
export function planImplicitBlanks(
  sections: readonly OoxmlLayoutSection[],
  flows: readonly OoxmlFlowPlan[],
  flowColumnCounts: readonly number[]
): { insertBeforeFlow: boolean[]; blanksBeforeFlow: number[] } {
  const insertBeforeFlow: boolean[] = []
  const blanksBeforeFlow: number[] = []
  let physical = 0
  let blanks = 0
  flows.forEach((flow, flowIndex) => {
    const startSectionIndex = flow.sectionIndexes[0]
    const startType = sections[startSectionIndex].startType
    let insert = false
    if (startSectionIndex > 0 && (startType === 'oddPage' || startType === 'evenPage')) {
      const upcoming = physical + 1
      insert = startType === 'oddPage' ? upcoming % 2 === 0 : upcoming % 2 === 1
    }
    insertBeforeFlow.push(insert)
    if (insert) { blanks++; physical++ }
    // Blanks physically preceding this flow's first content page.
    blanksBeforeFlow.push(blanks)
    physical += flowColumnCounts[flowIndex] || 0
  })
  return { insertBeforeFlow, blanksBeforeFlow }
}

export function planOoxmlPages(
  sections: readonly OoxmlLayoutSection[],
  flows: readonly OoxmlFlowPlan[],
  flowColumnCounts: readonly number[],
  sectionStartColumns: ReadonlyArray<readonly number[]>,
  options?: {
    evenAndOddHeaders?: boolean
    /**
     * Document-wide effective story slots (single-section documents).
     * Ignored for sections covered by `sectionStories`.
     */
    stories?: OoxmlLayoutStories
    /**
     * Per-section EFFECTIVE story slots (index-aligned with `sections`),
     * already resolved by the caller so a slot missing in one section carries
     * the same variant inherited from the nearest earlier section that
     * defines it (Word "link to previous"). Sections without an entry use
     * `stories`.
     */
    sectionStories?: ReadonlyArray<OoxmlLayoutStories | undefined>
    storySectionRule?: 'firstOnPage' | 'lastOnPage'
    maxPages?: number
  }
): { pages: OoxmlPlannedPage[]; warnings: OoxmlLayoutWarning[] } {
  const rule = options?.storySectionRule ?? 'lastOnPage'
  const evenAndOdd = options?.evenAndOddHeaders === true
  const maxPages = options?.maxPages ?? OOXML_LAYOUT_MAX_PAGES
  const pages: OoxmlPlannedPage[] = []
  const warnings: OoxmlLayoutWarning[] = []
  let pageNumber = 0
  const blanks = planImplicitBlanks(sections, flows, flowColumnCounts)
  flows.forEach((flow, flowIndex) => {
    const startSectionIndex = flow.sectionIndexes[0]
    const startType = sections[startSectionIndex].startType
    if (blanks.insertBeforeFlow[flowIndex]) {
      if (pages.length + 1 > maxPages) throw new Error(`Document exceeds the ${maxPages}-page layout budget`)
      pageNumber += 1
      warnings.push({
        code: 'implicit-blank-page', pageIndex: pages.length, sectionIndex: startSectionIndex,
        message: `Section ${startSectionIndex + 1} starts on an ${startType === 'oddPage' ? 'odd' : 'even'} page; inserted blank physical page ${pages.length + 1}`
      })
      const blankFormat = sections[startSectionIndex].pageNumberFormat
      pages.push({
        index: pages.length, pageNumber, flowIndex, columnIndex: -1, sectionIndex: startSectionIndex,
        sectionsOnPage: [], isFirstOfSection: false, headerVariant: null, footerVariant: null,
        storyFallback: false, blank: true,
        displayNumber: blankFormat ? formatOoxmlPageNumber(pageNumber, blankFormat) : undefined
      })
    }
    const columnCount = flowColumnCounts[flowIndex]
    if (!Number.isInteger(columnCount) || columnCount < 1) throw new Error(`Flow ${flowIndex + 1} has an invalid page measurement`)
    const starts = sectionStartColumns[flowIndex]
    if (!starts || starts.length !== flow.sectionIndexes.length || starts[0] !== 0 ||
      starts.some((start, k) => !Number.isInteger(start) || start < 0 || start >= columnCount || (k > 0 && start < starts[k - 1]))) {
      throw new Error(`Flow ${flowIndex + 1} has inconsistent section measurements`)
    }
    for (let column = 0; column < columnCount; column++) {
      if (pages.length >= maxPages) throw new Error(`Document exceeds the ${maxPages}-page layout budget`)
      let firstOwner = 0, lastOwner = 0
      for (let k = 0; k < starts.length; k++) {
        if (starts[k] < column) firstOwner = k
        if (starts[k] <= column) lastOwner = k
      }
      // Several continuous boundaries may share a page. Retain the section
      // entering it and every section beginning there, not just the last pair.
      const sectionsOnPage = flow.sectionIndexes.slice(firstOwner, lastOwner + 1)
      const boundary = firstOwner !== lastOwner
      const governingOwner = rule === 'firstOnPage' ? firstOwner : lastOwner
      const governing = flow.sectionIndexes[governingOwner]
      const isFirstOfSection = starts[governingOwner] === column
      const section = sections[governing]
      pageNumber = isFirstOfSection && section.pageNumberStart !== undefined ? section.pageNumberStart : pageNumber + 1
      // Effective slots for the governing section; a wanted first/even slot
      // still empty here means a blank page story, never the default variant.
      const effective = options?.sectionStories?.[governing] ?? options?.stories
      const header = selectStoryVariant({
        kind: 'header', available: effective?.header, isFirstOfSection,
        titlePage: section.titlePage === true, pageNumber, evenAndOddHeaders: evenAndOdd
      })
      const footer = selectStoryVariant({
        kind: 'footer', available: effective?.footer, isFirstOfSection,
        titlePage: section.titlePage === true, pageNumber, evenAndOddHeaders: evenAndOdd
      })
      if (boundary) {
        warnings.push({
          code: 'mixed-section-page', pageIndex: pages.length, sectionIndex: governing,
          message: `Page ${pages.length + 1} contains a continuous section boundary; stories follow the ${rule === 'lastOnPage' ? 'ending' : 'starting'} section`
        })
      }
      pages.push({
        index: pages.length, pageNumber, flowIndex, columnIndex: column, sectionIndex: governing,
        sectionsOnPage, isFirstOfSection, headerVariant: header.variant, footerVariant: footer.variant,
        storyFallback: header.fellBack || footer.fellBack,
        displayNumber: section.pageNumberFormat ? formatOoxmlPageNumber(pageNumber, section.pageNumberFormat) : undefined
      })
    }
  })
  return { pages, warnings }
}

/**
 * Resolve per-section effective story slots using Word's reference
 * inheritance: a slot absent from a section carries the SAME variant from the
 * nearest earlier section that defines it; when no earlier section defines
 * it, the slot stays absent and the page story is blank. Inheritance is per
 * kind+variant reference and independent of `titlePage`/`evenAndOdd` usage.
 * `authored` is index-aligned with `sections`; entries may be undefined.
 */
export function resolveEffectiveStorySlots(
  sections: readonly OoxmlLayoutSection[],
  authored: ReadonlyArray<OoxmlLayoutStories | undefined>
): Array<OoxmlLayoutStories | undefined> {
  validateLayoutSections(sections)
  if (authored.length > sections.length) throw new Error('Story slot input does not match the section list')
  const carried: Partial<Record<OoxmlStoryKind, Partial<Record<OoxmlStoryVariant, string>>>> = {}
  return sections.map((_, index) => {
    const entry = authored[index]
    for (const kind of ['header', 'footer'] as const) {
      for (const variant of ['default', 'first', 'even'] as const) {
        const value = entry?.[kind]?.[variant]
        if (value != null) {
          carried[kind] = { ...carried[kind], [variant]: value }
        }
      }
    }
    const slots: OoxmlLayoutStories = {}
    for (const kind of ['header', 'footer'] as const) {
      if (carried[kind]) slots[kind] = { ...carried[kind] }
    }
    return slots.header || slots.footer ? slots : undefined
  })
}

export interface OoxmlNoteInput {
  id: string
  html: string
  /** Defaults to 'footnote'. Endnotes gather in a trailing endnote flow. */
  kind?: 'footnote' | 'endnote'
}

export interface OoxmlNoteAssignment { id: string; pageIndex: number; heightPx: number }

/**
 * Place notes on the page containing their reference. References without a
 * note body and note bodies without a reference produce explicit warnings;
 * both are excluded from placement rather than silently dropped.
 */
export function assignOoxmlNotes(
  notes: readonly OoxmlNoteInput[],
  references: ReadonlyArray<{ id: string; pageIndex: number }>,
  noteHeightsPx: Readonly<Record<string, number>> = {}
): { assignments: OoxmlNoteAssignment[]; warnings: OoxmlLayoutWarning[] } {
  const warnings: OoxmlLayoutWarning[] = []
  const byId = new Map<string, OoxmlNoteInput>()
  for (const note of notes) {
    if (!note || typeof note.id !== 'string' || !note.id || typeof note.html !== 'string') throw new Error('Invalid note entry')
    if (byId.has(note.id)) warnings.push({ code: 'duplicate-note-id', message: `Note "${note.id}" is defined more than once; the first body is used` })
    else byId.set(note.id, note)
  }
  const referenced = new Set<string>()
  const assignments: OoxmlNoteAssignment[] = []
  const seenRefPages = new Set<string>()
  for (const reference of references) {
    if (!byId.has(reference.id)) {
      warnings.push({ code: 'note-reference-without-body', message: `A note reference "${reference.id}" has no note body and was skipped` })
      continue
    }
    referenced.add(reference.id)
    const key = `${reference.id}@${reference.pageIndex}`
    if (seenRefPages.has(key)) continue
    seenRefPages.add(key)
    assignments.push({ id: reference.id, pageIndex: reference.pageIndex, heightPx: noteHeightsPx[reference.id] || 0 })
  }
  for (const note of byId.values()) {
    if (!referenced.has(note.id)) warnings.push({ code: 'note-without-reference', message: `Note "${note.id}" has no reference and is not placed` })
  }
  assignments.sort((a, b) => a.pageIndex - b.pageIndex)
  return { assignments, warnings }
}

/**
 * Order referenced endnotes for the trailing endnote flow (first-reference
 * order, duplicates collapsed). Unreferenced endnote bodies and references
 * without bodies warn explicitly; nothing is silently dropped.
 */
export function assignOoxmlEndnotes(
  endnotes: readonly OoxmlNoteInput[],
  endnoteReferences: ReadonlyArray<{ id: string }>
): { ordered: OoxmlNoteInput[]; warnings: OoxmlLayoutWarning[] } {
  const warnings: OoxmlLayoutWarning[] = []
  const byId = new Map<string, OoxmlNoteInput>()
  for (const note of endnotes) {
    if (!note || typeof note.id !== 'string' || !note.id || typeof note.html !== 'string') throw new Error('Invalid note entry')
    if (byId.has(note.id)) warnings.push({ code: 'duplicate-note-id', message: `Endnote "${note.id}" is defined more than once; the first body is used` })
    else byId.set(note.id, note)
  }
  const ordered: OoxmlNoteInput[] = []
  const emitted = new Set<string>()
  for (const reference of endnoteReferences) {
    const note = byId.get(reference.id)
    if (!note) {
      warnings.push({ code: 'note-reference-without-body', message: `An endnote reference "${reference.id}" has no note body and was skipped` })
      continue
    }
    if (emitted.has(note.id)) continue
    emitted.add(note.id)
    ordered.push(note)
  }
  for (const note of byId.values()) {
    if (!emitted.has(note.id)) warnings.push({ code: 'note-without-reference', message: `Endnote "${note.id}" has no reference and is not placed` })
  }
  return { ordered, warnings }
}

export interface OoxmlNoteReflowFlow {
  /** Content-box height of the flow in px (before note reservation). */
  heightPx: number
  /** Index of the flow's first planned page. */
  pageStart: number
  pageCount: number
}

export interface OoxmlNoteReflowPlan {
  /** Per-flow reserved note-area height in px for the next measurement pass. */
  reservationPx: number[]
  /** True when the reservation equals the previous pass (fixed point). */
  converged: boolean
  warnings: OoxmlLayoutWarning[]
}

/**
 * One step of the iterative footnote reservation loop. Each flow reserves the
 * largest per-page footnote total (capped at `maxFraction` of the content
 * height) so the next measurement pass reflows body text around real note
 * areas. Convergence is a fixed point on per-flow reservations; the caller
 * bounds iterations and reports `note-reflow-not-converged` when the cap is
 * hit. Notes exceeding the cap are clipped and reported `footnote-area-capped`.
 */
export function planNoteReflow(
  flows: readonly OoxmlNoteReflowFlow[],
  assignments: readonly OoxmlNoteAssignment[],
  previousReservation: readonly number[],
  maxFraction = 0.4
): OoxmlNoteReflowPlan {
  if (!Number.isFinite(maxFraction) || maxFraction <= 0 || maxFraction >= 1) throw new Error('Invalid note area fraction')
  if (previousReservation.length !== flows.length) throw new Error('Note reflow input does not match the flow list')
  const warnings: OoxmlLayoutWarning[] = []
  const reservationPx = flows.map((flow, flowIndex) => {
    if (!Number.isFinite(flow.heightPx) || flow.heightPx < 48 ||
      !Number.isInteger(flow.pageStart) || flow.pageStart < 0 ||
      !Number.isInteger(flow.pageCount) || flow.pageCount < 1) {
      throw new Error('Invalid note reflow flow geometry')
    }
    const cap = Math.floor(flow.heightPx * maxFraction)
    let maxTotal = 0
    const totals = new Map<number, number>()
    for (const assignment of assignments) {
      if (assignment.pageIndex < flow.pageStart || assignment.pageIndex >= flow.pageStart + flow.pageCount) continue
      const total = (totals.get(assignment.pageIndex) || 0) + assignment.heightPx
      totals.set(assignment.pageIndex, total)
      if (total > maxTotal) maxTotal = total
    }
    if (maxTotal > cap) {
      warnings.push({
        code: 'footnote-area-capped', pageIndex: flow.pageStart,
        message: `Footnotes on a page exceed ${Math.round(maxFraction * 100)}% of the content area; the overflowing note text is clipped in this layout`
      })
    }
    return Math.min(maxTotal, cap)
  })
  const converged = reservationPx.every((value, index) => Math.abs(value - previousReservation[index]) < 0.5)
  return { reservationPx, converged, warnings }
}

export interface OoxmlNoteSegmentPlacement {
  /** Note this segment belongs to. */
  id: string
  /** 0-based segment index within the note (0 = starts on the reference page). */
  segmentIndex: number
  /** Global planned page index the segment occupies. */
  pageIndex: number
  heightPx: number
  /** True for every segment after the first (continuation pages). */
  continuation: boolean
}

/**
 * Place measured note segments page by page. Each page reserves its ACTUAL
 * segment total (heterogeneous per-page note areas, never a uniform maximum).
 * Word-style ordering per page: continuations carried from the previous page
 * first, then the segments of notes referenced on that page in reference
 * order. A note's first segment always starts on its reference page; segments
 * that exceed a page's remaining note capacity continue on the next page,
 * appending physical pages when needed (bounded by `maxPages`). A page whose
 * note area would leave less than `minBodyPx` of body room reports
 * `note-area-squeezes-body`; the fixed-point driver then reflows the body so
 * the reference moves with it. No segment is ever clipped, dropped or
 * duplicated: the placements partition each note's segments exactly once.
 */
export function placeNoteSegments(
  references: ReadonlyArray<{ id: string; pageIndex: number }>,
  segmentHeightsPx: Readonly<Record<string, readonly number[]>>,
  options: {
    pageHeightPx: number
    minBodyPx?: number
    initialPageCount: number
    maxPages: number
    /**
     * Reflow hysteresis: start pages chosen by earlier iterations. A note
     * starts at max(referencePage, pinnedStart), which keeps the fixed point
     * stable (Word likewise never moves a note back to an earlier page).
     */
    pinnedStarts?: Readonly<Record<string, number>>
  }
): { placements: OoxmlNoteSegmentPlacement[]; reservationsPx: number[]; pageCount: number; starts: Record<string, number>; warnings: OoxmlLayoutWarning[] } {
  const minBody = options.minBodyPx ?? 96
  if (!Number.isFinite(options.pageHeightPx) || options.pageHeightPx < 192) throw new Error('Invalid note placement geometry')
  if (!Number.isInteger(options.initialPageCount) || options.initialPageCount < 1) throw new Error('Invalid note placement page count')
  const capacity = options.pageHeightPx - minBody
  const warnings: OoxmlLayoutWarning[] = []
  // Reference order: first reference of each note wins (references were
  // already deduplicated per id+page by assignOoxmlNotes).
  const refById = new Map<string, number>()
  const order: string[] = []
  for (const reference of references) {
    if (!refById.has(reference.id)) { refById.set(reference.id, reference.pageIndex); order.push(reference.id) }
  }
  const segments = new Map<string, readonly number[]>()
  for (const id of order) {
    const heights = segmentHeightsPx[id]
    if (!Array.isArray(heights) || heights.length === 0 || heights.length > 64 ||
      heights.some(h => !Number.isFinite(h) || h < 0)) throw new Error(`Invalid note segments for "${id}"`)
    if (heights.some(h => h > capacity)) {
      warnings.push({
        code: 'note-layout-unplaceable',
        message: `Note "${id}" has an unbreakable segment taller than the note area of a page; it cannot be placed faithfully`
      })
    }
    segments.set(id, heights)
  }
  // Start page per note: its reference page, or a later page when the
  // reference page's note area is already full (deferred start, reported).
  const startPageOf = (id: string): number => {
    const refPage = refById.get(id)!
    const pinned = options.pinnedStarts?.[id]
    return pinned !== undefined && pinned > refPage ? pinned : refPage
  }
  const byStartPage = new Map<number, string[]>()
  for (const id of order) {
    const start = startPageOf(id)
    const list = byStartPage.get(start) || []
    list.push(id)
    byStartPage.set(start, list)
  }
  const reservationsPx: number[] = []
  const placements: OoxmlNoteSegmentPlacement[] = []
  const starts: Record<string, number> = {}
  let pageCount = options.initialPageCount
  const ensurePage = (page: number) => {
    if (page >= options.maxPages) throw new Error(`Document exceeds the ${options.maxPages}-page layout budget`)
    while (reservationsPx.length <= page) reservationsPx.push(0)
    if (page >= pageCount) pageCount = page + 1
  }
  // Continuation work carried across pages, in stable order.
  const pending: Array<{ id: string; nextSegment: number }> = []
  // Notes whose start page is still ahead (deferred), in reference order.
  const waiting: string[] = []
  const lastNeededPage = order.length ? Math.max(...order.map(id => startPageOf(id))) : 0
  let page = 0
  while (page <= lastNeededPage || pending.length > 0 || waiting.length > 0) {
    ensurePage(page)
    let used = reservationsPx[page]
    const fits = (height: number) => used === 0 || used + height <= capacity
    // 1. Continuations of already-started notes take priority (Word draws
    //    continuation text at the top of the note area before new notes).
    while (pending.length > 0) {
      const head = pending[0]
      const height = segments.get(head.id)![head.nextSegment]
      if (!fits(height)) break
      used += height
      reservationsPx[page] = used
      placements.push({ id: head.id, segmentIndex: head.nextSegment, pageIndex: page, heightPx: height, continuation: true })
      head.nextSegment++
      if (head.nextSegment >= segments.get(head.id)!.length) pending.shift()
    }
    // 2. Notes starting on this page (reference or deferred start).
    const starting = [...(byStartPage.get(page) || [])]
    for (const id of waiting.splice(0)) starting.push(id)
    for (const id of starting) {
      const heights = segments.get(id)!
      if (!fits(heights[0])) {
        // The note area of this page is full: the note starts on the next
        // page instead (coverage preserved; Word would move the reference
        // line — a documented layout deviation, reported once per note).
        warnings.push({
          code: 'note-start-deferred', pageIndex: page,
          message: `Note "${id}" starts after its reference page ${page + 1} because that page's note area is full; no content is lost`
        })
        waiting.push(id)
        continue
      }
      used += heights[0]
      reservationsPx[page] = used
      starts[id] = page
      placements.push({ id, segmentIndex: 0, pageIndex: page, heightPx: heights[0], continuation: false })
      if (heights.length > 1) pending.push({ id, nextSegment: 1 })
    }
    if (used > capacity) {
      warnings.push({
        code: 'note-area-squeezes-body', pageIndex: page,
        message: `Notes on page ${page + 1} leave less than ${minBody}px of body height; the body must reflow around them`
      })
    }
    page++
  }
  return { placements, reservationsPx, pageCount, starts, warnings }
}

/**
 * Per-page note-area check (legacy uniform-cap path). Notes are placed in a
 * reserved area at the bottom of the content box; when the total exceeds
 * `maxFraction` of the content height the page reports
 * `footnote-area-overflow`. The continuation path (placeNoteSegments) is
 * preferred; this remains for simple uniform-reservation checks.
 */
export function planNoteAreas(
  assignments: readonly OoxmlNoteAssignment[],
  contentHeightPx: number,
  maxFraction = 0.4
): { totals: Map<number, number>; warnings: OoxmlLayoutWarning[] } {
  if (!Number.isFinite(contentHeightPx) || contentHeightPx < 48) throw new Error('Invalid note area geometry')
  const limit = contentHeightPx * maxFraction
  const totals = new Map<number, number>()
  for (const assignment of assignments) {
    totals.set(assignment.pageIndex, (totals.get(assignment.pageIndex) || 0) + assignment.heightPx)
  }
  const warnings: OoxmlLayoutWarning[] = []
  for (const [pageIndex, total] of totals) {
    if (total > limit) {
      warnings.push({
        code: 'footnote-area-overflow', pageIndex,
        message: `Notes on page ${pageIndex + 1} exceed ${Math.round(maxFraction * 100)}% of the content area; body text is not reflowed around them`
      })
    }
  }
  return { totals, warnings }
}
