/**
 * Shared measured-layout contract (`WordMeasuredLayout`): the single payload
 * shape the main-owned layout producer hands to story-field preparation.
 *
 * Producer/consumer integration (parent + layout worker wiring):
 * - PRODUCER (parent-owned main bridge, layout worker's measured geometry):
 *   main resolves the current live revision and the verified source package
 *   bytes, computes `wordStoryFieldGeometryDigest(sourceBytes)` and asks the
 *   measured layout bridge for page projections at that exact state. The
 *   bridge returns the values; MAIN (never the renderer) assembles this
 *   payload, stamps the main-held revision and the geometry digest, and hands
 *   it to `prepareWordStoryFieldChange` as `measuredLayout`. A renderer-
 *   submitted payload is never trusted: preparation re-derives the geometry
 *   digest from the verified source bytes and requires an exact revision
 *   match, so a forged or stale measurement refuses.
 * - CONSUMER (`src/main/ooxml/story-field-preparation.ts`):
 *   - `fields` refreshes PAGE/NUMPAGES story-field caches (trusted-layout
 *     proof level; the caller's proposed cache must equal the measurement).
 *   - `tocPages` upgrades a TOC recalculation proof from "labels verified,
 *     page numbers unverified" to fully verified: each tab-separated page
 *     column must equal the measured page of the heading at that ordinal.
 *   - `chapters` carries the layout-resolved chapter counter per section for
 *     chapter-composite (`w:chapStyle`/`w:chapSep`) display; preparation does
 *     not derive counters itself, it only consumes layout-resolved values.
 *
 * Everything is bounded and validated structurally; unknown keys refuse.
 */
import type { WordChapterSeparator } from './ooxml-sections'
import { WORD_SECTIONS_MAX_SECTIONS } from './ooxml-sections'

export const WORD_MEASURED_LAYOUT_VERSION = 1
/** Mirrors the TOC derivation budget in story-field-preparation. */
export const WORD_MEASURED_LAYOUT_MAX_TOC_PAGES = 500
/** Mirrors the story-field catalog budget. */
export const WORD_MEASURED_LAYOUT_MAX_FIELDS = 512
/** Page-number domain mirrors formatWordPageNumber. */
export const WORD_MEASURED_PAGE_MAX = 1_000_000
/** Word's chapter counter is a heading number; bounded like the UI maximum. */
export const WORD_MEASURED_CHAPTER_MAX = 32767

const REVISION_RE = /^[A-Za-z0-9_.:-]{1,128}$/
const DIGEST_RE = /^sha256:[a-f0-9]{64}$/
const FIELD_ID_RE = /^field-[0-9]{1,4}$/

/** Measured display value of one PAGE/NUMPAGES catalog field. */
export interface WordMeasuredFieldValue {
  fieldId: string
  /** Final display string (already formatted for the field's section). */
  cached: string
  /**
   * Raw measured source number: the page counter for `PAGE`, the physical
   * page count for `NUMPAGES`. Optional for legacy producers; when present it
   * lets preparation re-derive a field whose instruction carries its own
   * number-format switch (`\* roman`, …) instead of trusting the payload's
   * already-formatted string. Bounded by {@link WORD_MEASURED_PAGE_MAX}.
   */
  page?: number
}

/** Measured 1-based page number of the heading at 1-based ordinal `heading`. */
export interface WordMeasuredTocPage {
  heading: number
  page: number
  /** Exact measured section/chapter-formatted label; omitted by legacy producers. */
  displayNumber?: string
  /**
   * Effective TOC level of the heading (window or `\t` mapping), when the
   * producer resolved it. Preparation cross-checks it against the derived
   * selection, so a payload measured against a different selection refuses.
   */
  level?: number
}

/** Layout-resolved chapter counter of one section (0-based section index). */
export interface WordMeasuredChapterCounter {
  section: number
  counter: number
  /** Physical page index. Omitted only by legacy section-only producers. */
  page?: number
}

export interface WordMeasuredLayout {
  version: typeof WORD_MEASURED_LAYOUT_VERSION
  /** Main-held live revision the measurement was taken at. */
  revision: string
  /** `wordStoryFieldGeometryDigest` of the exact verified source bytes. */
  sourceGeometryDigest: string
  fields: WordMeasuredFieldValue[]
  tocPages: WordMeasuredTocPage[]
  chapters: WordMeasuredChapterCounter[]
}

// eslint-disable-next-line no-control-regex
const CONTROL_RE = /[\u0000-\u001F\u007F]/
const isDisplayString = (value: unknown): value is string =>
  typeof value === 'string' && value.length >= 1 && value.length <= 64 && !CONTROL_RE.test(value)

export const isWordMeasuredFieldValue = (value: unknown): value is WordMeasuredFieldValue => {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false
  const entry = value as Record<string, unknown>
  return Object.keys(entry).every(key => ['fieldId', 'cached', 'page'].includes(key)) &&
    typeof entry.fieldId === 'string' && FIELD_ID_RE.test(entry.fieldId) &&
    isDisplayString(entry.cached) &&
    (entry.page === undefined || (Number.isInteger(entry.page) &&
      (entry.page as number) >= 0 && (entry.page as number) <= WORD_MEASURED_PAGE_MAX))
}

export const isWordMeasuredTocPage = (value: unknown): value is WordMeasuredTocPage => {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false
  const entry = value as Record<string, unknown>
  return Object.keys(entry).every(key => ['heading', 'page', 'displayNumber', 'level'].includes(key)) &&
    Number.isInteger(entry.heading) && (entry.heading as number) >= 1 &&
    (entry.heading as number) <= WORD_MEASURED_LAYOUT_MAX_TOC_PAGES &&
    Number.isInteger(entry.page) && (entry.page as number) >= 0 &&
    (entry.page as number) <= WORD_MEASURED_PAGE_MAX &&
    (entry.displayNumber === undefined || (typeof entry.displayNumber === 'string' &&
      entry.displayNumber.length > 0 && entry.displayNumber.length <= 72 && !CONTROL_RE.test(entry.displayNumber))) &&
    (entry.level === undefined || (Number.isInteger(entry.level) &&
      (entry.level as number) >= 1 && (entry.level as number) <= 9))
}

export const isWordMeasuredChapterCounter = (value: unknown): value is WordMeasuredChapterCounter => {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false
  const entry = value as Record<string, unknown>
  return Object.keys(entry).every(key => ['section', 'counter', 'page'].includes(key)) &&
    Number.isInteger(entry.section) && (entry.section as number) >= 0 &&
    (entry.section as number) < WORD_SECTIONS_MAX_SECTIONS &&
    Number.isInteger(entry.counter) && (entry.counter as number) >= 1 &&
    (entry.counter as number) <= WORD_MEASURED_CHAPTER_MAX &&
    (entry.page === undefined || (Number.isInteger(entry.page) && (entry.page as number) >= 0 && (entry.page as number) < 500))
}

export function isWordMeasuredLayout(value: unknown): value is WordMeasuredLayout {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false
  const layout = value as Record<string, unknown>
  if (layout.version !== WORD_MEASURED_LAYOUT_VERSION ||
    Object.keys(layout).some(key => !['version', 'revision', 'sourceGeometryDigest', 'fields', 'tocPages', 'chapters'].includes(key))) return false
  if (typeof layout.revision !== 'string' || !REVISION_RE.test(layout.revision)) return false
  if (typeof layout.sourceGeometryDigest !== 'string' || !DIGEST_RE.test(layout.sourceGeometryDigest)) return false
  if (!Array.isArray(layout.fields) || layout.fields.length > WORD_MEASURED_LAYOUT_MAX_FIELDS ||
    !layout.fields.every(isWordMeasuredFieldValue) ||
    new Set(layout.fields.map(entry => entry.fieldId)).size !== layout.fields.length) return false
  if (!Array.isArray(layout.tocPages) || layout.tocPages.length > WORD_MEASURED_LAYOUT_MAX_TOC_PAGES ||
    !layout.tocPages.every(isWordMeasuredTocPage) ||
    new Set(layout.tocPages.map(entry => entry.heading)).size !== layout.tocPages.length) return false
  if (!Array.isArray(layout.chapters) || layout.chapters.length > Math.max(500, WORD_SECTIONS_MAX_SECTIONS) ||
    !layout.chapters.every(isWordMeasuredChapterCounter) ||
    new Set(layout.chapters.map(entry => `${entry.section}:${entry.page ?? 'section'}`)).size !== layout.chapters.length) return false
  const chapters = layout.chapters
  if (chapters.some(entry => chapters.some(other => other.section === entry.section &&
    (other.page === undefined) !== (entry.page === undefined)))) return false
  return true
}

// ─── Chapter-composite display ───

/** Glyphs of the modeled `w:chapSep` separators, in Word's display order. */
export const WORD_CHAPTER_SEPARATOR_GLYPHS: Record<WordChapterSeparator, string> = {
  hyphen: '-', period: '.', colon: ':', emDash: '—', enDash: '–'
}

/**
 * Bounded chapter-composite display (`1-3`, `2.7`): the layout-resolved
 * chapter counter, the modeled separator glyph and the already formatted page
 * label (decimal or another bounded page format). The page label is a display
 * projection computed by the caller from the measured page; it is never
 * parsed back into a number here. Unbounded or control-bearing labels refuse.
 */
export function formatWordChapterComposite(
  chapter: number, pageLabel: string, separator: WordChapterSeparator, chapterLabel?: string
): string {
  if (!Number.isInteger(chapter) || chapter < 1 || chapter > WORD_MEASURED_CHAPTER_MAX) {
    throw new Error('Invalid Word chapter counter')
  }
  // The display label of the chapter counter (e.g. decimalZero "03", Roman
  // "IV") may be supplied preformatted by the numbering engine; it defaults
  // to the decimal counter. It is never parsed back into a number here.
  const chapterText = chapterLabel ?? String(chapter)
  if (!isDisplayString(chapterText)) throw new Error('Invalid Word chapter label')
  if (!isDisplayString(pageLabel)) throw new Error('Invalid Word chapter page label')
  const glyph = WORD_CHAPTER_SEPARATOR_GLYPHS[separator]
  if (!glyph) throw new Error('Unsupported Word chapter separator')
  const composite = `${chapterText}${glyph}${pageLabel}`
  if (composite.length > 72) throw new Error('Word chapter composite exceeds the display budget')
  return composite
}
