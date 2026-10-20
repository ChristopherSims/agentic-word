/**
 * Bounded chapter-composite numbering semantics (`w:chapStyle`/`w:chapSep`).
 *
 * A chapter-composite page label is `<chapter><sep><page>` where the chapter
 * counter is the value of the most recent chapter heading's OWN numbering
 * level. This module derives that counter from the captured native numbering
 * semantics only — never from a heading-count projection:
 *
 * - `deriveChapterCounters` resolves every body paragraph's effective
 *   numbering through the formatting worker's inherited-numbering engine
 *   (`computeInheritedNumberingLabels`): style-chain `w:numPr` inheritance
 *   (including the numbering-owned `w:styleLink`/`w:pStyle` links), direct
 *   paragraph `w:numPr` precedence, explicit `numId 0` suppression, per-level
 *   `w:start`, `w:lvlOverride`/`w:startOverride`, `w:lvlRestart` boundaries
 *   and per-`w:numId` instance continuation. Counter VALUES come from
 *   `computeNumberingLabels`. Anything the engine cannot model exactly
 *   (unsupported `w:numPr` metadata, a chapter heading with suppressed or
 *   absent numbering, a missing numbering part) throws — fail closed, never
 *   a guessed count.
 * - `resolveChapterPageCounters` is the safe parent adapter: one call maps a
 *   captured `WordSections` model to per-section chapter counter + number
 *   format resolutions for every section that declares captured
 *   `pageNumberingChapter` metadata; sections without it (or before the
 *   first numbered chapter heading) resolve to `null` and display must fail
 *   closed.
 * - `chapterCompositeDisplay` / `chapterCompositeLabel` produce the bounded
 *   composite label, requiring captured source-bound chapter metadata, a
 *   modeled separator and a resolved positive counter, and otherwise refuse
 *   (matching the `pageNumberingOpaque` preview rule).
 *
 * Anti-clearing/source proofs: `verifyChapterMetadataPreserved` rejects any
 * edit candidate that drops or changes a section's captured chapter metadata
 * or its opaque marker; `renderSectionPr` (sections.ts) independently
 * verifies chapter metadata against the captured source element at render
 * time, including the unmodeled-separator anti-forge rule. Authored sections
 * can never declare chapter metadata — there is no source-free authoring
 * contract, so that path stays fail-closed.
 */
import { attribute, children, find, name, parseXml, type XmlNode } from './xml'
import { sectionContentRanges } from './sections'
import {
  computeInheritedNumberingLabels, computeNumberingLabels, formatNumberingValue, readNumberingCatalog,
  readParagraphNumbering, type OoxmlNumberingCatalog
} from './numbering'
import { formatWordChapterComposite, WORD_MEASURED_CHAPTER_MAX } from '../../shared/word-measured-layout'
import { isWordSections, type WordSection, type WordSections } from '../../shared/ooxml-sections'
import type { OoxmlZipPart } from '../ooxml-zip'
import { readSourceBodyParagraphs } from './heading-correspondence'
import type { WordChapterEvent } from '../../shared/word-numbering-layout'

/** Maximum body blocks scanned for chapter derivation. */
const MAX_CHAPTER_BLOCKS = 10000
/** Maximum chapter headings accepted across the document. */
const MAX_CHAPTER_HEADINGS = 500

const chapterStylePattern = (style: number) => new RegExp(`^(?:Heading|heading)\\s?${style}$`)

interface ChapterHeadingScan {
  /** Body-block index of every chapter-styled heading, in document order. */
  blocks: number[]
  /** Counter value and own-level number format per entry of `blocks`. */
  counters: Array<{ counter: number; numFmt: string }>
}

/**
 * Scan the captured body once: every paragraph's effective numbering is
 * resolved with full native semantics and chapter-styled headings pick up
 * the counter value of their own numbering level.
 */
function scanChapterHeadings(
  parts: readonly OoxmlZipPart[], blocks: XmlNode[], style: number, catalog: OoxmlNumberingCatalog | null
): ChapterHeadingScan {
  const chapterStyle = chapterStylePattern(style)
  const paragraphs: Array<{ block: number; styleId: string | null; direct: { numId: number; ilvl: number } | null }> = []
  for (let block = 0; block < blocks.length; block++) {
    if (name(blocks[block]) !== 'w:p') continue
    const properties = children(blocks[block]).find(node => name(node) === 'w:pPr')
    const styleNode = properties ? children(properties).find(node => name(node) === 'w:pStyle') : undefined
    // `undefined` means the paragraph carries numPr metadata the engine does
    // not model (e.g. w:numberingChange); exact counters are unknowable, so
    // the whole derivation fails closed rather than skipping the paragraph.
    const direct = readParagraphNumbering(properties)
    if (direct === undefined) throw new Error('Word paragraph numbering metadata is unmodeled')
    paragraphs.push({ block, styleId: styleNode ? attribute(styleNode, 'val') ?? null : null, direct })
  }
  const resolved = computeInheritedNumberingLabels(parts as OoxmlZipPart[],
    paragraphs.map(paragraph => ({ styleId: paragraph.styleId, direct: paragraph.direct })),
    catalog ? { catalog } : {})
  const headings = paragraphs.map((paragraph, index) => ({ paragraph, resolution: resolved[index] }))
    .filter(entry => entry.paragraph.styleId !== null && chapterStyle.test(entry.paragraph.styleId))
  if (!headings.length) return { blocks: [], counters: [] }
  if (headings.length > MAX_CHAPTER_HEADINGS) throw new Error('Word chapter heading budget exceeded')
  // A chapter-styled heading without effective numbering has no chapter
  // counter in Word (style unlinked, or explicit numId 0 suppression): the
  // composite cannot be derived and must refuse, never fall back to a count.
  if (headings.some(entry => !entry.resolution.numbering)) {
    throw new Error('Word chapter heading carries no effective numbering')
  }
  // Counter values at the headings' own levels, in document order. The engine
  // scopes counters per w:numId instance with start/restart/override rules.
  const effectiveCatalog = catalog ?? readNumberingCatalog(parts as OoxmlZipPart[])
  if (!effectiveCatalog) throw new Error('Word chapter numbering requires a captured numbering part')
  const numbered = resolved.filter(entry => entry.numbering)
  const labels = computeNumberingLabels(effectiveCatalog,
    numbered.map(entry => entry.numbering!))
  const valueByParagraph = new Map<number, { counter: number; numFmt: string }>()
  let cursor = 0
  resolved.forEach((entry, index) => {
    if (!entry.numbering) return
    const label = labels[cursor++]
    const level = label.level
    valueByParagraph.set(index, {
      counter: label.value,
      numFmt: label.level.isLgl ? 'decimal' : level.numFmt
    })
  })
  const result: ChapterHeadingScan = { blocks: [], counters: [] }
  for (const entry of headings) {
    const value = valueByParagraph.get(paragraphs.indexOf(entry.paragraph))
    if (!value) throw new Error('Word chapter heading counter is unresolved')
    if (value.counter > WORD_MEASURED_CHAPTER_MAX) throw new Error('Word chapter counter exceeds the supported budget')
    result.blocks.push(entry.paragraph.block)
    result.counters.push(value)
  }
  return result
}

/**
 * Chapter counter per section (parallel to `sections.sections`): the value
 * of the last chapter heading's own numbering level at or before the end of
 * that section's content range, or `null` when no numbered chapter heading
 * has been seen yet (a composite display must refuse). Counters continue
 * across section boundaries per the owning `w:numId` instance, exactly like
 * Word; a new instance with its own start/startOverride restarts them.
 * `style` must come from captured `pageNumberingChapter.style` metadata.
 */
export function deriveChapterCounters(
  parts: readonly OoxmlZipPart[], sections: WordSections, style: number
): Array<number | null> {
  return resolveChapterHeadings(parts, sections, style).map(entry => entry ? entry.counter : null)
}

/** Resolved chapter heading state per section (null = unresolved/undeclared). */
export interface ChapterSectionResolution {
  counter: number
  /** Own-level number format of the chapter heading (`decimal`, `upperRoman`, …). */
  numFmt: string
}

/** Shared derivation behind `deriveChapterCounters` and the parent adapter. */
export function resolveChapterHeadings(
  parts: readonly OoxmlZipPart[], sections: WordSections, style: number
): Array<ChapterSectionResolution | null> {
  if (!isWordSections(sections)) throw new Error('Invalid Word sections for chapter derivation')
  if (!Number.isInteger(style) || style < 1 || style > 9) throw new Error('Invalid Word chapter style')
  const document = parts.find(part => part.name === 'word/document.xml')
  if (!document) throw new Error('Word package part missing: word/document.xml')
  const parsed = parseXml(document.data.toString('utf8'))
  const body = find(parsed.children.find(node => node.type === 'tag')!, 'w:body')[0]
  if (!body) throw new Error('Word document body is missing')
  const blocks = children(body).filter(node => (name(node) || node.type === 'comment') && name(node) !== 'w:sectPr')
  if (blocks.length > MAX_CHAPTER_BLOCKS) throw new Error('Word chapter block budget exceeded')
  const catalog = readNumberingCatalog(parts as OoxmlZipPart[])
  const scan = scanChapterHeadings(parts, blocks, style, catalog)
  const ranges = sectionContentRanges(sections, blocks.length)
  const result: Array<ChapterSectionResolution | null> = []
  let cursor = 0
  let current: ChapterSectionResolution | null = null
  ranges.forEach(range => {
    while (cursor < scan.blocks.length && scan.blocks[cursor] <= range.end) {
      current = scan.counters[cursor]
      cursor++
    }
    result.push(current)
  })
  return result
}

/**
 * Safe parent adapter: per-section chapter resolution for every section
 * carrying captured `pageNumberingChapter` metadata, derived from the native
 * numbering engine. Sections without chapter metadata (or before the first
 * numbered chapter heading) resolve to `null`; consumers must fail closed on
 * `null`. Distinct chapter styles across sections each get their own scan.
 */
export function resolveChapterPageCounters(
  parts: readonly OoxmlZipPart[], sections: WordSections
): Array<ChapterSectionResolution | null> {
  if (!isWordSections(sections)) throw new Error('Invalid Word sections for chapter resolution')
  const byStyle = new Map<number, Array<ChapterSectionResolution | null>>()
  return sections.sections.map((section, index) => {
    const style = section.pageNumberingChapter?.style
    if (style === undefined) return null
    if (!byStyle.has(style)) byStyle.set(style, resolveChapterHeadings(parts, sections, style))
    return byStyle.get(style)![index]
  })
}

/** Source-order events, including nested table paragraphs and intervening list items. */
export function resolveChapterLayoutEvents(parts: readonly OoxmlZipPart[], sections: WordSections): Array<WordChapterEvent & { block: number; paragraph: number }> {
  const styles = new Set(sections.sections.flatMap(section => section.pageNumberingChapter ? [section.pageNumberingChapter.style] : []))
  if (!styles.size) return []
  const paragraphs = readSourceBodyParagraphs(parts)
  const catalog = readNumberingCatalog(parts as OoxmlZipPart[])
  const resolved = computeInheritedNumberingLabels(parts as OoxmlZipPart[], paragraphs.map(paragraph => {
    const properties = children(paragraph.node).find(node => name(node) === 'w:pPr')
    const direct = readParagraphNumbering(properties)
    if (direct === undefined) throw new Error('Word chapter paragraph numbering is unmodeled')
    return { styleId: paragraph.styleId, direct }
  }), catalog ? { catalog } : {})
  const numbered = resolved.filter(item => item.numbering)
  const values = catalog ? computeNumberingLabels(catalog, numbered.map(item => item.numbering!)) : []
  let cursor = 0, heading = 0
  const events: Array<WordChapterEvent & { block: number; paragraph: number }> = []
  paragraphs.forEach((paragraph, index) => {
    if ((paragraph.headingStyle ?? paragraph.outlineLevel) !== null && paragraph.label) heading++
    const value = resolved[index].numbering ? values[cursor++] : undefined
    if (paragraph.headingStyle === null || !styles.has(paragraph.headingStyle)) return
    if (!paragraph.label || !value || value.value < 1 || value.value > WORD_MEASURED_CHAPTER_MAX) throw new Error('Word chapter heading counter is unresolved')
    const label = formatNumberingValue(value.level.isLgl ? 'decimal' : value.level.numFmt, value.value)
    if (!label) throw new Error('Word chapter heading has no bounded display label')
    events.push({ anchorId: `lexicon-source-heading-${heading}`, block: paragraph.block, paragraph: paragraph.paragraph,
      style: paragraph.headingStyle, counter: value.value, label })
  })
  return events
}

/**
 * Bounded composite label for one section's page (`1-3`, `2.7`). Requires:
 * captured chapter metadata on the section, a modeled separator (an unmodeled
 * captured separator token stays opaque — never silently substituted), a
 * positive counter, and a bounded page label. Any gap refuses, matching the
 * fail-closed opaque-preview rule.
 */
export function chapterCompositeDisplay(section: WordSection, counter: number, pageLabel: string): string {
  const chapter = section.pageNumberingChapter
  if (!chapter) throw new Error('Word section carries no chapter-composite numbering')
  if (chapter.separator === null) throw new Error('Word chapter separator is unmodeled in the captured source')
  if (!Number.isInteger(counter) || counter < 1) throw new Error('Word chapter counter is unresolved')
  return formatWordChapterComposite(counter, pageLabel, chapter.separator)
}

/**
 * Composite label from a native numbering resolution: the chapter counter is
 * formatted with its own level's `w:numFmt` (`formatNumberingValue`; unknown
 * formats refuse) before the separator and page label are applied.
 */
export function chapterCompositeLabel(
  section: WordSection, resolution: ChapterSectionResolution, pageLabel: string
): string {
  if (!resolution || !Number.isInteger(resolution.counter) || resolution.counter < 1) {
    throw new Error('Word chapter counter is unresolved')
  }
  const chapterLabel = formatNumberingValue(resolution.numFmt, resolution.counter)
  if (!chapterLabel) throw new Error('Word chapter counter has no display format')
  const chapter = section.pageNumberingChapter
  if (!chapter) throw new Error('Word section carries no chapter-composite numbering')
  if (chapter.separator === null) throw new Error('Word chapter separator is unmodeled in the captured source')
  return formatWordChapterComposite(resolution.counter, pageLabel, chapter.separator, chapterLabel)
}

/**
 * Anti-clearing proof between an accepted section and an edit candidate: a
 * captured chapter-composite declaration (and the source-bound opaque marker)
 * must survive any edit byte-semantically. Authored sections (no captured
 * metadata) pass only when the candidate declares none either — chapter
 * metadata can never be invented outside a fresh source import.
 */
export function verifyChapterMetadataPreserved(before: WordSection, after: WordSection): void {
  const a = before.pageNumberingChapter
  const b = after.pageNumberingChapter
  if (before.pageNumberingOpaque === true && after.pageNumberingOpaque !== true) {
    throw new Error('Word section page numbering opaque marker was cleared')
  }
  if (!a) {
    if (b) throw new Error('Word section chapter numbering cannot be invented outside a source import')
    return
  }
  if (!b || b.style !== a.style || b.separator !== a.separator) {
    throw new Error('Word section chapter numbering metadata was cleared or changed')
  }
}
