import { isWordPageLayout, type WordPageLayout } from './word-formatting'

/**
 * Versioned canonical contract for multi-section Word documents.
 *
 * A Word document is a sequence of sections. Each section ends at a paragraph
 * carrying `w:pPr/w:sectPr`, or at the body-level `w:sectPr` for the final
 * section. Canonical JSON holds section semantics only; the main process keeps
 * the original `w:sectPr` XML in the captured package and re-renders managed
 * elements (`w:type`, `w:pgSz`, `w:pgMar`, `w:cols`, `w:titlePg`,
 * `w:headerReference`, `w:footerReference`) while preserving every unknown
 * child and attribute byte-for-byte.
 *
 * Out of scope here: native page-number fields (`w:pgNumType`, PAGE/NUMPAGES
 * field instructions) are owned by the annotations/fields adapter; they remain
 * preserved-unknown inside section and story XML.
 */

export type WordSectionBreakType = 'nextPage' | 'continuous' | 'evenPage' | 'oddPage'
export type WordSectionOrientation = 'portrait' | 'landscape'

/** One column entry of an unequal-width `w:cols` definition. */
export interface WordColumnWidth {
  /** Column width in twips. */
  width: number
  /** Trailing gap before the next column in twips; ignored on the last column. */
  space?: number
}

export interface WordColumns {
  /** Column count, 1..45 (Word UI maximum). */
  count: number
  /** Default gap between equal-width columns in twips. */
  space?: number
  /** `w:sep`: draw a vertical separator line between columns. */
  separator?: boolean
  /** `w:equalWidth`; defaults to true. When false, `widths` must have `count` entries. */
  equalWidth?: boolean
  /** Per-column widths, only when `equalWidth` is false. */
  widths?: WordColumnWidth[]
}

/**
 * Bounded native page-number formats (`w:fmt` domain this editor manages).
 * Unsupported source formats are preserved raw and fail closed on edit.
 */
export const WORD_SECTION_PAGE_NUMBER_FORMATS =
  ['decimal', 'decimalZero', 'upperRoman', 'lowerRoman', 'upperLetter', 'lowerLetter'] as const
export type WordPageNumberFormat = typeof WORD_SECTION_PAGE_NUMBER_FORMATS[number]
/**
 * `w:start` domain: OOXML ST_DecimalNumber is nonnegative; Word's UI maximum
 * is 32767. An explicit 0 is legal (Word's front-matter convention) and means
 * "start at zero", while an absent start means inherit/sequential — removal
 * never forces 1.
 */
export const WORD_SECTION_PAGE_START_MAX = 32767

/** Native section page-numbering declaration (`w:pgNumType` managed attributes). */
export interface WordSectionPageNumbering {
  /** Explicit restart value 0..32767; absent means continue the previous section's numbering. */
  start?: number
  /** Display format; absent leaves the effective inherited/default format undeclared. */
  format?: WordPageNumberFormat
}

export function isWordPageNumberFormat(value: unknown): value is WordPageNumberFormat {
  return typeof value === 'string' && (WORD_SECTION_PAGE_NUMBER_FORMATS as readonly string[]).includes(value)
}

/**
 * `w:chapSep` separators this editor models. Word also writes legacy/unknown
 * tokens (for example a numeric value); those are preserved raw and reported as
 * an unmodeled separator (`null`) instead of being normalized.
 */
export const WORD_CHAPTER_SEPARATORS = ['hyphen', 'period', 'colon', 'emDash', 'enDash'] as const
export type WordChapterSeparator = typeof WORD_CHAPTER_SEPARATORS[number]
export const isWordChapterSeparator = (value: unknown): value is WordChapterSeparator =>
  typeof value === 'string' && (WORD_CHAPTER_SEPARATORS as readonly string[]).includes(value)

/**
 * Read-only capture of a chapter-composite `w:pgNumType`
 * (`w:chapStyle`/`w:chapSep`). Fully modeled for capture, byte-preserving
 * render and section-semantics proof; display stays fail-closed
 * (`pageNumberingOpaque`) because the chapter counter is not derivable from
 * the section declaration alone. Never authored: only a fresh source import
 * may set it, and rendering verifies it against the captured element.
 */
export interface WordSectionPageNumberingChapter {
  /** Heading style number supplying the chapter counter (1-9). */
  style: number
  /** Modeled separator; `null` when the captured token is not in the modeled set. */
  separator: WordChapterSeparator | null
}

export const isWordSectionPageNumberingChapter = (value: unknown): value is WordSectionPageNumberingChapter => {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false
  const chapter = value as Record<string, unknown>
  if (Object.keys(chapter).some(key => !['style', 'separator'].includes(key))) return false
  if (!Number.isInteger(chapter.style) || (chapter.style as number) < 1 || (chapter.style as number) > 9) return false
  return chapter.separator === null || isWordChapterSeparator(chapter.separator)
}

export function isWordSectionPageNumbering(value: unknown): value is WordSectionPageNumbering {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false
  const attrs = value as Record<string, unknown>
  if (Object.keys(attrs).some(key => !['start', 'format'].includes(key))) return false
  if (attrs.start !== undefined &&
    (!Number.isInteger(attrs.start) || (attrs.start as number) < 0 || (attrs.start as number) > WORD_SECTION_PAGE_START_MAX)) return false
  return attrs.format === undefined || isWordPageNumberFormat(attrs.format)
}

/**
 * Empty declarations normalize to absent. Explicit decimal is not equivalent
 * to inheritance: it resets a preceding Roman/alphabetic format.
 */
export function normalizePageNumbering(value: WordSectionPageNumbering | undefined):
  { start: number | null; format: WordPageNumberFormat | null } | null {
  if (!isWordSectionPageNumbering(value)) {
    if (value === undefined) return null
    throw new Error('Invalid Word section page numbering')
  }
  const start = value.start ?? null
  const format = value.format ?? null
  if (start === null && format === null) return null
  return { start, format }
}

/**
 * Word semantics for display: the format carries forward from the nearest
 * previous declaration; an explicit start resets the counter only on the
 * declaring section (null = continue sequentially). Layout resolves the
 * display number; formats whose domain cannot represent a value (e.g. Roman
 * 0) are refused at preview, never silently substituted.
 */
export function effectivePageNumbering(sections: WordSections, index: number):
  { start: number | null; format: WordPageNumberFormat } {
  if (!isWordSections(sections) || !Number.isInteger(index) || index < 0 || index >= sections.sections.length) {
    throw new Error('Invalid Word section page-numbering resolution')
  }
  let format: WordPageNumberFormat = 'decimal'
  for (let current = 0; current <= index; current++) {
    const declared = sections.sections[current].pageNumbering
    if (declared?.format) format = declared.format
  }
  return { start: sections.sections[index].pageNumbering?.start ?? null, format }
}

export interface WordSectionStorySlot {
  kind: 'header' | 'footer'
  variant: 'default' | 'first' | 'even'
  /**
   * Story identity within the document-level `wordStories` collection:
   * the part name (`word/header1.xml`) for package-captured stories, or
   * `model:<kind>:<variant>` for authored, model-owned stories.
   */
  target: string
}

export interface WordSection {
  version: 1
  /**
   * `w:type` of this section: how the section starts relative to the previous
   * one. Absent means the Word default (`nextPage`).
   */
  breakType?: WordSectionBreakType
  /**
   * Explicit page geometry. `null` when the source section carries no usable
   * `w:pgSz`/`w:pgMar` pair; such sections are preserved/read-only and any
   * geometry edit is refused rather than silently defaulting to Letter paper
   * or one-inch margins.
   */
  layout: WordPageLayout | null
  columns?: WordColumns
  /** `w:titlePg`: this section has a distinct first-page header/footer. */
  titlePage?: boolean
  /**
   * Declared native page-numbering (`w:pgNumType`). Absent means unmanaged:
   * captured sources keep their raw element byte-for-byte and authored output
   * declares nothing (never an inferred restart). An explicit empty object
   * removes managed restart/format attributes — the section inherits the
   * running counter — while unknown source attributes (chapter composites)
   * stay raw.
   */
  pageNumbering?: WordSectionPageNumbering
  /**
   * Source-bound read-only marker (metadata only, never serialized): the
   * captured `w:pgNumType` carries display-affecting state this editor does
   * not model — unsupported/malformed managed values, nonempty content, or
   * chapter composites (`w:chapStyle`/`w:chapSep`, even when start/fmt are
   * valid and imported). Layout must fail closed on this marker rather than
   * invent a numeric label. Strictly `true` when present; only a fresh
   * source import may set it and proofs reject any mismatch.
   */
  pageNumberingOpaque?: true
  /**
   * Captured chapter-composite numbering metadata (`w:chapStyle`/`w:chapSep`),
   * read-only and source-bound. Present only when a fresh source import found
   * a bounded `w:chapStyle` (1-9); `separator` is null when the captured
   * `w:chapSep` token is outside the modeled set (its raw attribute is still
   * preserved byte-exactly). Authored sections can never declare it and
   * rendering verifies it against the captured element, so it can never be
   * forged or cleared; display still fails closed through
   * `pageNumberingOpaque`.
   */
  pageNumberingChapter?: WordSectionPageNumberingChapter
  /**
   * Explicit header/footer references of this section only. A kind/variant
   * slot absent here inherits the effective story from the previous section
   * (Word semantics); the first section has no implicit story.
   */
  stories?: WordSectionStorySlot[]
  /**
   * Source anchor for package-captured sections: the body-block index (same
   * indexing as `wordBlock` source references) of the paragraph carrying this
   * `w:sectPr`, or -1 for the final body-level `w:sectPr`. Absent for
   * authored sections with no source binding.
   */
  anchor?: number
}

export interface WordSections { version: 1; sections: WordSection[] }

export const WORD_SECTIONS_MAX_SECTIONS = 256
export const WORD_SECTIONS_MAX_COLUMNS = 45
/** Twips bounds mirror the shared page-layout contract. */
const TWIPS_MAX = 31680

export function isWordSectionBreakType(value: unknown): value is WordSectionBreakType {
  return typeof value === 'string' && ['nextPage', 'continuous', 'evenPage', 'oddPage'].includes(value)
}

export function isWordSectionStoryTarget(value: unknown): value is string {
  if (typeof value !== 'string' || value.length > 512) return false
  if (/^model:(header|footer):(default|first|even)$/.test(value)) return true
  return /^word\/[a-zA-Z0-9_./-]+\.xml$/.test(value) &&
    !value.split('/').some(piece => !piece || piece === '.' || piece === '..')
}

export function isWordColumns(value: unknown): value is WordColumns {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false
  const attrs = value as Record<string, unknown>
  if (Object.keys(attrs).some(key => !['count', 'space', 'separator', 'equalWidth', 'widths'].includes(key))) return false
  if (!Number.isInteger(attrs.count) || (attrs.count as number) < 1 || (attrs.count as number) > WORD_SECTIONS_MAX_COLUMNS) return false
  if (attrs.space !== undefined && (!Number.isInteger(attrs.space) || (attrs.space as number) < 0 || (attrs.space as number) > TWIPS_MAX)) return false
  if (attrs.separator !== undefined && typeof attrs.separator !== 'boolean') return false
  if (attrs.equalWidth !== undefined && typeof attrs.equalWidth !== 'boolean') return false
  const equal = attrs.equalWidth !== false
  if (!equal) {
    if (!Array.isArray(attrs.widths) || attrs.widths.length !== attrs.count) return false
    for (const column of attrs.widths as Array<Record<string, unknown>>) {
      if (!column || typeof column !== 'object' || Array.isArray(column) ||
        Object.keys(column).some(key => !['width', 'space'].includes(key))) return false
      if (!Number.isInteger(column.width) || (column.width as number) < 1 || (column.width as number) > TWIPS_MAX) return false
      if (column.space !== undefined &&
        (!Number.isInteger(column.space) || (column.space as number) < 0 || (column.space as number) > TWIPS_MAX)) return false
    }
  } else if (attrs.widths !== undefined) return false
  return true
}

export function isWordSectionStorySlot(value: unknown): value is WordSectionStorySlot {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false
  const attrs = value as Record<string, unknown>
  return Object.keys(attrs).every(key => ['kind', 'variant', 'target'].includes(key)) &&
    ['header', 'footer'].includes(String(attrs.kind)) &&
    ['default', 'first', 'even'].includes(String(attrs.variant)) &&
    isWordSectionStoryTarget(attrs.target)
}

export function isWordSection(value: unknown): value is WordSection {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false
  const attrs = value as Record<string, unknown>
  if (attrs.version !== 1 ||
    Object.keys(attrs).some(key => !['version', 'breakType', 'layout', 'columns', 'titlePage', 'stories', 'anchor', 'pageNumbering', 'pageNumberingOpaque', 'pageNumberingChapter'].includes(key))) return false
  if (attrs.breakType !== undefined && !isWordSectionBreakType(attrs.breakType)) return false
  if (attrs.layout !== null && !isWordPageLayout(attrs.layout)) return false
  if (attrs.columns !== undefined && !isWordColumns(attrs.columns)) return false
  if (attrs.titlePage !== undefined && typeof attrs.titlePage !== 'boolean') return false
  if (attrs.pageNumbering !== undefined && !isWordSectionPageNumbering(attrs.pageNumbering)) return false
  if (attrs.pageNumberingOpaque !== undefined && attrs.pageNumberingOpaque !== true) return false
  if (attrs.pageNumberingChapter !== undefined && !isWordSectionPageNumberingChapter(attrs.pageNumberingChapter)) return false
  if (attrs.anchor !== undefined &&
    (!Number.isInteger(attrs.anchor) || (attrs.anchor as number) < -1 || (attrs.anchor as number) > 10000)) return false
  if (attrs.stories !== undefined) {
    if (!Array.isArray(attrs.stories) || attrs.stories.length > 6) return false
    const slots = new Set<string>()
    for (const slot of attrs.stories as WordSectionStorySlot[]) {
      if (!isWordSectionStorySlot(slot)) return false
      const key = `${slot.kind}:${slot.variant}`
      if (slots.has(key)) return false
      slots.add(key)
    }
  }
  return true
}

export function isWordSections(value: unknown): value is WordSections {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false
  const root = value as Record<string, unknown>
  if (root.version !== 1 || Object.keys(root).some(key => !['version', 'sections'].includes(key)) ||
    !Array.isArray(root.sections) || root.sections.length < 1 ||
    root.sections.length > WORD_SECTIONS_MAX_SECTIONS || JSON.stringify(root).length > 1024 * 1024) return false
  return root.sections.every(isWordSection)
}

/** Orientation is derived from explicit geometry; never assumed. */
export function sectionOrientation(section: WordSection): WordSectionOrientation | null {
  if (!section.layout) return null
  return section.layout.width > section.layout.height ? 'landscape' : 'portrait'
}

export interface EffectiveStorySlot {
  kind: 'header' | 'footer'
  variant: 'default' | 'first' | 'even'
  target: string
  /** Which section the reference comes from; equals the queried index when explicit. */
  declaredBy: number
}

/**
 * Word story inheritance: a section without an explicit reference for a
 * kind/variant slot uses the previous section's effective reference. The first
 * section has no implicit stories. Consumed by pagination and by canonical
 * export, which must materialize explicit references for new packages.
 */
export function effectiveStorySlots(sections: WordSections, index: number): EffectiveStorySlot[] {
  if (!isWordSections(sections) || !Number.isInteger(index) || index < 0 || index >= sections.sections.length) {
    throw new Error('Invalid Word section story resolution')
  }
  const effective = new Map<string, EffectiveStorySlot>()
  for (let current = 0; current <= index; current++) {
    for (const slot of sections.sections[current].stories || []) {
      effective.set(`${slot.kind}:${slot.variant}`, { ...slot, declaredBy: current })
    }
  }
  return Array.from(effective.values())
}

/** True when any section explicitly enables a distinct first page. */
export function sectionUsesTitlePage(section: WordSection): boolean {
  return section.titlePage === true
}

/** True when any section references an even-variant story (requires `w:evenAndOddHeaders` in settings). */
export function sectionsRequireEvenStories(sections: WordSections): boolean {
  return sections.sections.some((section, index) =>
    effectiveStorySlots(sections, index).some(slot => slot.variant === 'even'))
}

/** Stable semantic comparison used by the compiler to detect per-section changes. */
export function sameSectionSemantics(a: WordSection, b: WordSection): boolean {
  const stable = (value: unknown): unknown => Array.isArray(value) ? value.map(stable) :
    value && typeof value === 'object' ? Object.fromEntries(Object.entries(value as Record<string, unknown>)
      .filter(([, entry]) => entry !== undefined).sort(([a], [b]) => a.localeCompare(b)).map(([key, entry]) => [key, stable(entry)])) : value
  const normalize = (section: WordSection) => JSON.stringify(stable({
    ...section, anchor: undefined, breakType: section.breakType || 'nextPage', titlePage: section.titlePage === true,
    stories: section.stories || [], pageNumbering: normalizePageNumbering(section.pageNumbering),
    pageNumberingOpaque: section.pageNumberingOpaque === true,
    pageNumberingChapter: section.pageNumberingChapter ? {
      style: section.pageNumberingChapter.style,
      separator: section.pageNumberingChapter.separator ?? null
    } : null,
    layout: section.layout ? {
      ...section.layout, header: section.layout.header ?? 720, footer: section.layout.footer ?? 720, gutter: section.layout.gutter || 0
    } : null,
    columns: section.columns ? { ...section.columns, separator: section.columns.separator === true,
      equalWidth: section.columns.equalWidth !== false } : undefined
  }))
  return isWordSection(a) && isWordSection(b) && normalize(a) === normalize(b)
}
