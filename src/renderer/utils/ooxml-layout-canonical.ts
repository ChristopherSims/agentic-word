import { effectivePageNumbering, isWordSections, type WordSections } from '../../shared/ooxml-sections'
import type { WordPageLayout } from '../../shared/word-formatting'
import { contentBoxPx, type OoxmlLayoutColumns, type OoxmlLayoutSection, type OoxmlLayoutWarning } from './ooxml-layout'
import { deriveLayoutSections, splitInlinePageBreaksInHtml } from './ooxml-layout-dom'
import type { WordNumberingLayoutProjection } from '../../shared/word-numbering-layout'
import {
  applyWordBodyTabsInHtml, refuseWordBodyTabsInHtml, wordBodyTabRefusalDescription,
  wordBodyTabWarningCode, wordBodyTabHtmlNeedsLayout, type measureWordBodyTabParagraph,
  type WordBodyTabRefusalReason
} from './word-body-tab-layout'
import type { WordBodyTabDefaults } from '../../shared/word-body-tab-defaults'
import type { WordBodyTabDecimalProfile } from '../../shared/word-body-tab-decimal'

/** Test/embedder hook: measurement injection for the body tab layout pass. */
export interface WordBodyTabLayoutHooks {
  measureWordBodyTabParagraph?: typeof measureWordBodyTabParagraph
  /**
   * Trustworthy root `wordStyles.checksum` of the captured styles part the
   * HTML was derived from. Inherited-stop contexts bind to it; an absent or
   * mismatched checksum refuses (`unbound-context`). It is NEVER read from the
   * serialized per-paragraph context.
   */
  rootStylesChecksum?: string | null
  /**
   * Trustworthy root `wordBodyTabDefaults` summary of the captured default tab
   * interval the HTML was derived from. A paragraph's derived
   * `bodyTabDefaults` context binds to it (every pin exact, plus a bound
   * styles-only `bodyTabs` context when a styles part exists); an absent or
   * mismatched summary refuses (`unbound-context`). It is NEVER read from the
   * serialized per-paragraph context.
   */
  rootTabDefaults?: WordBodyTabDefaults | null
  /**
   * Trustworthy root `wordBodyTabDecimalProfile` of the verified host decimal
   * separator the HTML was derived against. A paragraph's derived
   * `bodyTabDecimal` context binds to it (every pin exact, plus a bound
   * styles-only `bodyTabs` context when a styles part exists); an absent or
   * mismatched profile refuses (`unbound-context`) and every `decimal` stop
   * refuses. It is NEVER read from the serialized per-paragraph context.
   */
  rootDecimalProfile?: WordBodyTabDecimalProfile | null
}

/**
 * Resolve explicit body tab stops in every section's derived HTML: supported
 * ordinary paragraphs get their measured widths stamped (the same geometry
 * the live editor decorations show); refused paragraphs keep marked tab
 * spans and raise FATAL warnings (unknown codes block print via
 * `layoutWarningsBlockPrint`), so preview and PDF never fall back to Word
 * default stops, CSS tab-size or spaces.
 */
function applyWordBodyTabs(sections: OoxmlLayoutSection[], warnings: OoxmlLayoutWarning[],
  hooks?: WordBodyTabLayoutHooks): void {
  sections.forEach((section, index) => {
    if (!wordBodyTabHtmlNeedsLayout(section.contentHtml)) return
    const columned = (section.columns?.count ?? 1) > 1
    if (columned) {
      // Explicit body tabs are scoped to single-column body text.
      const result = refuseWordBodyTabsInHtml(section.contentHtml, 'unsupported-context')
      section.contentHtml = result.html
      if (result.refused) {
        warnings.push({
          code: wordBodyTabWarningCode('unsupported-context'), sectionIndex: index,
          message: `Section ${index + 1}: ${result.refused} body tab(s) refused - ${wordBodyTabRefusalDescription('unsupported-context')} (multi-column section). Printing and PDF export are blocked`
        })
      }
      return
    }
    const result = applyWordBodyTabsInHtml(section.contentHtml, {
      contentWidthPx: contentBoxPx(section.geometry).width,
      ...(hooks?.measureWordBodyTabParagraph ? { measure: hooks.measureWordBodyTabParagraph } : {}),
      ...(hooks?.rootStylesChecksum !== undefined ? { rootStylesChecksum: hooks.rootStylesChecksum } : {}),
      ...(hooks?.rootTabDefaults !== undefined ? { rootTabDefaults: hooks.rootTabDefaults } : {}),
      ...(hooks?.rootDecimalProfile !== undefined ? { rootDecimalProfile: hooks.rootDecimalProfile } : {})
    })
    section.contentHtml = result.html
    if (!result.refused.length) return
    const counts = new Map<WordBodyTabRefusalReason, number>()
    for (const reason of result.refused) counts.set(reason, (counts.get(reason) ?? 0) + 1)
    for (const [reason, count] of counts) {
      warnings.push({
        code: wordBodyTabWarningCode(reason), sectionIndex: index,
        message: `Section ${index + 1}: ${count} body tab paragraph(s) refused - ${wordBodyTabRefusalDescription(reason)}. Printing and PDF export are blocked`
      })
    }
  })
}

/**
 * Inline manual page breaks this layout could not honor (breaks nested in
 * tables, lists or note bodies stay marked by the inline-break split pass).
 * Each refusing section warns explicitly — such a break is never silently
 * treated as a plain line break in preview or print.
 */
function inlinePageBreakRefusedWarnings(sections: readonly OoxmlLayoutSection[]): OoxmlLayoutWarning[] {
  const warnings: OoxmlLayoutWarning[] = []
  sections.forEach((section, index) => {
    const count = section.contentHtml.split('data-inline-page-break-refused').length - 1
    if (count > 0) {
      warnings.push({
        code: 'inline-page-break-refused', sectionIndex: index,
        message: `Section ${index + 1} contains ${count} inline page break(s) in an unsupported layout context (columns, tables, numbering, headings or note bodies). Printing and PDF export are blocked`
      })
    }
  })
  return warnings
}

/** Canonical section anchors select whole rendered blocks, never arbitrary text offsets. */
export function canonicalLayoutSections(html: string, geometry: WordPageLayout, candidate: unknown, authority?: WordNumberingLayoutProjection,
  hooks?: WordBodyTabLayoutHooks): {
  sections: OoxmlLayoutSection[]; catalog: WordSections | null; warnings: OoxmlLayoutWarning[]
} {
  const holder = document.createElement('div')
  holder.innerHTML = html
  const unrendered = Array.from(holder.querySelectorAll('[data-word-object]')).some(element => {
    // Objects with a verified deterministic rendering (equation DOM
    // structures, chart/picture/embedded previews) opt in explicitly via
    // the shared `wordObjectRendered` gate and carry real visual content.
    if (element.getAttribute('data-word-object-rendered') === 'true') return false
    if (element.getAttribute('data-word-object') !== 'marker' || element.childNodes.length) return true
    const role = element.getAttribute('data-word-marker')
    return !(element.tagName === 'BR' && role === 'lineBreak') &&
      !(element.tagName === 'SPAN' && ['bookmarkStart', 'bookmarkEnd', 'commentRangeStart', 'commentRangeEnd',
        'commentReference'].includes(role ?? ''))
  })
  if (unrendered) {
    throw new Error('Captured Word objects or visible source slots require verified visual rendering before preview or printing')
  }
  if (candidate == null) {
    const derived = deriveLayoutSections(html, geometry)
    const derivedWarnings = inlinePageBreakRefusedWarnings(derived)
    applyWordBodyTabs(derived, derivedWarnings, hooks)
    return { sections: derived, catalog: null, warnings: derivedWarnings }
  }
  if (!isWordSections(candidate)) throw new Error('Invalid canonical section catalog')
  const blocks = Array.from(holder.children)
  const authored = blocks.every(block => !block.hasAttribute('data-word-block'))
  let start = 0
  const warnings: OoxmlLayoutWarning[] = []
  const sections = candidate.sections.map((section, sectionIndex): OoxmlLayoutSection => {
    if (!section.layout) throw new Error(`Section ${sectionIndex + 1} has no verified page geometry`)
    let end: number
    if (section.anchor === -1) {
      if (sectionIndex !== candidate.sections.length - 1) throw new Error('Only the final section can end at the document body')
      end = blocks.length
    } else {
      const index = authored ? section.anchor ?? -1 : blocks.findIndex((block, index) => index >= start &&
        block.getAttribute('data-word-block') === String(section.anchor))
      if (!Number.isInteger(index) || index >= blocks.length) throw new Error(`Section ${sectionIndex + 1} has an invalid rendered carrier`)
      if (index < start) throw new Error(`Section ${sectionIndex + 1} has no rendered source-bound carrier`)
      end = index + 1
    }
    let columns: OoxmlLayoutColumns | undefined
    if (section.columns && section.columns.count > 1) {
      // Unequal sets project their actual per-column widths; the measured
      // column-slot packer lays out each width exactly (no equalization).
      columns = {
        count: section.columns.count, space: section.columns.space,
        separator: section.columns.separator,
        widths: section.columns.equalWidth === false
          ? section.columns.widths!.map(column => ({ width: column.width, space: column.space }))
          : undefined
      }
    }
    // Shared pageNumbering contract (`w:pgNumType`): an explicit `start`
    // resets the counter on the declaring section only; the FORMAT carries
    // forward from the nearest previous declaration (effectivePageNumbering).
    // The source-bound opaque marker fails closed: chapter composites,
    // unsupported formats, malformed starts or nonempty source content are
    // never approximated with an invented decimal label.
    const capturedChapter = !!section.pageNumberingChapter && authority?.sectionsIdentity === JSON.stringify(candidate) &&
      authority.chapterSections.includes(sectionIndex)
    if (section.pageNumberingOpaque === true && !capturedChapter) {
      throw new Error(`Section ${sectionIndex + 1} has source page numbering this editor cannot model`)
    }
    const numbering = effectivePageNumbering(candidate, sectionIndex)
    // Split AFTER the anchor slice so source-bound block indexes stay exact;
    // the split only clones blocks inside this section's own HTML copy.
    const contentHtml = splitInlinePageBreaksInHtml(
      blocks.slice(start, end).map(block => block.outerHTML).join(''), { refuse: !!columns }
    ).html
    start = end
    return { contentHtml, geometry: section.layout, startType: section.breakType ?? 'nextPage',
      titlePage: section.titlePage === true, columns,
      pageNumberStart: section.pageNumbering?.start,
      pageNumberFormat: numbering.format === 'decimal' ? undefined : numbering.format }
  })
  if (start !== blocks.length) throw new Error('Section layout did not cover the complete document')
  const allWarnings = [...warnings, ...inlinePageBreakRefusedWarnings(sections)]
  applyWordBodyTabs(sections, allWarnings, hooks)
  return { sections, catalog: candidate, warnings: allWarnings }
}
