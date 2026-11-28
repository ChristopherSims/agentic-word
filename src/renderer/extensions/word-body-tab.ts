/**
 * Editable-view hook for measured body tabs: computes display-only inline
 * decorations that size each `wordTab` atom (`<span data-word-tab="true">`)
 * to the exact gap before its next strictly-forward explicit stop. Stop sets
 * may mix LEFT, RIGHT and CENTER stops: each tab uses the first strictly-
 * forward stop's own alignment, and the cache signature binds EVERY stop's
 * position AND kind, so re-aligned or re-ordered stops never reuse stale
 * geometry.
 *
 * The measured pagination pass (`editor-pagination.ts`) calls
 * {@link measureWordBodyTabDecorations} from its existing 250ms coalesced
 * measurement cycle (which already observes resize and font loading), so tab
 * geometry reuses that scheduling and never adds per-keystroke layout work.
 * Widths are cached per paragraph signature; only paragraphs whose content,
 * stops or width changed are re-measured against the live DOM.
 *
 * Everything here is display-only: decorations carry the width, no node
 * attrs, transactions, history, journals or `getHTML` output change.
 * Unsupported combinations surface as limitations (never silent fallback to
 * Word default stops, CSS tab-size or spaces); the print/PDF path refuses
 * the same paragraphs with fatal layout warnings.
 */
import { Decoration } from '@tiptap/pm/view'
import type { EditorView } from '@tiptap/pm/view'
import { isWordParagraphFormat } from '../../shared/word-formatting'
import { isWordBodyTabDefaults } from '../../shared/word-body-tab-defaults'
import { isWordBodyTabDecimalProfile } from '../../shared/word-body-tab-decimal'
import type { EditorPageSectionResolution } from '../utils/editor-pagination-sections'
import {
  WORD_BODY_TAB_LEADER_ATTR, WORD_BODY_TAB_LEADER_BASELINE_ATTR, WORD_BODY_TAB_LEADER_BASELINE_VAR,
  WORD_BODY_TAB_LEADER_GLYPHS, WORD_BODY_TAB_LEADER_GLYPHS_ATTR, WORD_BODY_TAB_LEADER_INK_ATTR,
  WORD_BODY_TAB_LEADER_INK_VAR, WORD_BODY_TAB_LEADER_TEXT_ATTR,
  WORD_BODY_TAB_LIMITS, WORD_BODY_TAB_TWIPS_PER_PX, effectiveWordBodyTabParagraphFormat,
  gateWordBodyTabParagraph, measureWordBodyTabParagraph, resolveWordBodyTabStopSequence,
  hasWordBodyTabBars, measureWordBodyTabBars, wordBodyTabBarCss, WORD_BODY_TAB_BAR_ATTR,
  wordBodyTabLeaderSpanCss, wordBodyTabPx, wordBodyTabSpanCss, wordStylesChecksum,
  type WordBodyTabLeader, type WordBodyTabLeaderRun, type WordBodyTabRefusalReason, type WordBodyTabStop
} from '../utils/word-body-tab-layout'

/** The schema worker's attributeless inline tab atom. */
export const WORD_BODY_TAB_NODE = 'wordTab'

/** Editor limitation codes surfaced through `onLimitations` (display disclosure). */
export const WORD_BODY_TAB_EDITOR_LIMITATIONS: Record<WordBodyTabRefusalReason, string> = {
  'no-explicit-stops': 'wordBodyTabStopsMissing',
  'unsupported-stop': 'wordBodyTabStopUnsupported',
  'unsupported-context': 'wordBodyTabContextUnsupported',
  'unbound-context': 'wordBodyTabContextUnbound',
  'indents-unsupported': 'wordBodyTabIndentUnsupported',
  'bidi-unsupported': 'wordBodyTabBidiUnsupported',
  'inline-page-break': 'wordBodyTabInlinePageBreakUnsupported',
  'out-of-stops': 'wordBodyTabOutOfStops',
  'decimal-field-unsupported': 'wordBodyTabDecimalFieldUnsupported',
  'measurement-unavailable': 'wordBodyTabMeasurementUnavailable'
}

/** Atoms that make a tab paragraph unsupported (images, inline page breaks, note references, objects). */
const WORD_BODY_TAB_BLOCKED_ATOMS = new Set([
  'image', 'inlineImage', 'anchoredImage', 'inlinePageBreak', 'footnoteReference', 'endnoteReference'
])

/** Bound the width cache; older entries are dropped wholesale (signatures are cheap to rebuild). */
const WORD_BODY_TAB_CACHE_LIMIT = 512

export interface WordBodyTabDecorationResult {
  decorations: Decoration[]
  limitations: string[]
}

const numericPx = (value: string | null | undefined): number => {
  const parsed = Number.parseFloat(value ?? '')
  return Number.isFinite(parsed) ? parsed : 0
}

/**
 * Measure and decorate the explicit body tabs of every supported top-level
 * body paragraph. Returns decorations (one per tab atom) and limitation
 * codes for refused paragraphs. `cache` persists across measurement passes
 * so unchanged paragraphs skip per-tab geometry reads.
 */
/** Cache entry: the measured gap plus the derived leader run (when any). */
interface WordBodyTabCacheEntry {
  widthPx: number
  stopPx: number
  leader?: WordBodyTabLeaderRun | null
}

export function measureWordBodyTabDecorations(
  view: EditorView,
  resolution: EditorPageSectionResolution,
  cache: Map<string, Array<{ widthPx: number; stopPx: number }>> = new Map(),
  options: {
    leaderAdvancePx?: (span: HTMLElement, leader?: WordBodyTabLeader) => number | null
    leaderBaselineOffsetPx?: (span: HTMLElement, leader?: WordBodyTabLeader) => number | null
    leaderInkDescentPx?: (span: HTMLElement, leader?: WordBodyTabLeader) => number | null
  } = {}
): WordBodyTabDecorationResult {
  const decorations: Decoration[] = []
  const limitations = new Set<string>()
  const refuse = (reason: WordBodyTabRefusalReason) => {
    limitations.add(WORD_BODY_TAB_EDITOR_LIMITATIONS[reason])
  }
  const columned = (section: number) => (resolution.sections[section]?.columns?.count ?? 1) > 1
  // The trustworthy root styles checksum: inherited-stop contexts bind to it.
  // It is read from the LIVE document attributes, never from the serialized
  // per-paragraph context (which is derived, display-only data).
  const rootStylesChecksum = wordStylesChecksum(view.state.doc.attrs.wordStyles)
  // Trustworthy root default tab interval: a paragraph's derived default-tab
  // context binds to it. Read from the LIVE document attributes, never from
  // the serialized per-paragraph context.
  const rootTabDefaults = isWordBodyTabDefaults(view.state.doc.attrs.wordBodyTabDefaults)
    ? view.state.doc.attrs.wordBodyTabDefaults : null
  // Trustworthy root decimal profile: a paragraph's derived decimal-alignment
  // context binds to it. Read from the LIVE document attributes, never from
  // the serialized per-paragraph context.
  const rootDecimalProfile = isWordBodyTabDecimalProfile(view.state.doc.attrs.wordBodyTabDecimalProfile)
    ? view.state.doc.attrs.wordBodyTabDecimalProfile : null

  let blockIndex = -1
  view.state.doc.forEach((node, offset) => {
    blockIndex += 1
    if (node.type.name !== 'paragraph') return
    const tabs: number[] = []
    let blockedAtom = false
    node.descendants((child, childPos) => {
      if (!child.isInline) return false
      if (child.type.name === WORD_BODY_TAB_NODE) tabs.push(offset + 1 + childPos)
      else if (child.isAtom && WORD_BODY_TAB_BLOCKED_ATOMS.has(child.type.name)) blockedAtom = true
      return true
    })
    if (!tabs.length && !hasWordBodyTabBars(node.attrs.wordParagraphFormat, node.attrs.wordStyleDisplay)) return
    if (tabs.length > WORD_BODY_TAB_LIMITS.tabs || blockedAtom) return refuse('unsupported-context')
    if (node.attrs.wordNumbering || node.attrs.wordNumberingLabel) return refuse('unsupported-context')
    if (columned(resolution.blockSections[blockIndex] ?? 0)) return refuse('unsupported-context')
    const format = node.attrs.wordParagraphFormat
    if (format !== null && format !== undefined && !isWordParagraphFormat(format)) {
      return refuse('unsupported-context')
    }
    if (format) {
      if (format.bidi === true) return refuse('bidi-unsupported')
      if ([format.left, format.right, format.firstLine, format.hanging].some(value => value !== undefined && value !== 0)) {
        return refuse('indents-unsupported')
      }
    }
    const dom = view.nodeDOM(offset)
    if (!(dom instanceof HTMLElement)) return refuse('measurement-unavailable')
    const gate = gateWordBodyTabParagraph(dom, { rootStylesChecksum, rootTabDefaults, rootDecimalProfile })
    if (gate) return refuse(gate)
    // Effective stops = direct format merged with a BOUND style-inherited
    // context. An invalid/stale/unbound context refuses (never inferred).
    const effective = effectiveWordBodyTabParagraphFormat(dom, rootStylesChecksum, rootTabDefaults, rootDecimalProfile)
    if (!effective.ok) return refuse(effective.reason)
    const defaultsBound = effective.defaults !== undefined
    const decimalBound = effective.decimalProfile !== undefined
    const resolved = resolveWordBodyTabStopSequence(effective.format, { decimal: decimalBound, bars: defaultsBound })
    // With a bound default context an empty custom stop set is legal (the tab
    // may advance to the implicit grid); every other refusal still refuses.
    if (!resolved.ok && !(defaultsBound && resolved.reason === 'no-explicit-stops')) return refuse(resolved.reason)
    const stops = resolved.ok ? resolved : { stops: [] as WordBodyTabStop[], stopsPx: [] as number[], alignment: null }
    if (dom.ownerDocument.fonts?.status === 'loading') return refuse('measurement-unavailable')
    const rect = dom.getBoundingClientRect()
    const style = view.dom.ownerDocument.defaultView?.getComputedStyle(dom)
    const contentWidth = rect.width - numericPx(style?.paddingLeft) - numericPx(style?.paddingRight)
    if (!(contentWidth > 0)) return refuse('measurement-unavailable')
    // line-height owns the leader baseline geometry as much as the font does.
    const font = [style?.font, style?.lineHeight, style?.letterSpacing, style?.wordSpacing,
      style?.fontFeatureSettings, style?.fontVariationSettings, style?.textTransform].join('|')
    // Bind EVERY stop's position, kind AND leader plus the font (which owns
    // the dot glyph advance) AND the effective stop provenance (the live node
    // JSON carries the direct format, the style reference and the inherited
    // context) plus the trustworthy root styles checksum AND the bound default
    // interval: re-aligned, re-led, re-ordered, re-contexted, re-checksummed
    // or re-intervaled stop sets must never share cached geometry, so a stale
    // decoration can never survive a context, checksum, style or default change.
    const stopKey = stops.stops.map(stop =>
      `${wordBodyTabPx(stop.stopPx)}:${stop.alignment}:${stop.leader ?? 'none'}`).join(',')
    const defaultIntervalPx = defaultsBound
      ? effective.defaults!.intervalTwips / WORD_BODY_TAB_TWIPS_PER_PX : undefined
    // Bind the bound decimal profile id AND separator too: a separator drift
    // must never reuse cached geometry.
    const decimalSeparator = decimalBound ? effective.decimalProfile!.separator : undefined
    const signature =
      `${contentWidth.toFixed(2)}|${font}|${stopKey}|${rootStylesChecksum ?? ''}|` +
      `${defaultIntervalPx ?? ''}|${decimalSeparator ?? ''}|${JSON.stringify(node.toJSON())}`
    let widths = cache.get(signature) as WordBodyTabCacheEntry[] | undefined
    if (!widths) {
      const spans = tabs.map(pos => view.nodeDOM(pos))
      if (spans.some(span => !(span instanceof HTMLElement))) return refuse('measurement-unavailable')
      const measured = measureWordBodyTabParagraph(dom, stops.stopsPx, {
        ...(stops.alignment ? { alignment: stops.alignment } : {}),
        stops: stops.stops,
        ...(defaultIntervalPx !== undefined ? { defaultIntervalPx } : {}),
        ...(decimalSeparator !== undefined ? { decimalSeparator } : {}),
        ...(options.leaderAdvancePx ? { leaderAdvancePx: options.leaderAdvancePx } : {}),
        ...(options.leaderBaselineOffsetPx ? { leaderBaselineOffsetPx: options.leaderBaselineOffsetPx } : {}),
        ...(options.leaderInkDescentPx ? { leaderInkDescentPx: options.leaderInkDescentPx } : {})
      })
      if (!measured.ok) return refuse(measured.reason)
      widths = measured.widthsPx.map((widthPx, index) => ({
        widthPx, stopPx: measured.stopsPx[index], leader: measured.leaders?.[index] ?? null
      }))
      if (cache.size >= WORD_BODY_TAB_CACHE_LIMIT) cache.clear()
      cache.set(signature, widths)
    }
    const bars = resolved.ok && resolved.barsPx?.length
      ? measureWordBodyTabBars(dom, resolved.barsPx, contentWidth, widths.map(width => width.widthPx)) : []
    if (bars === null) return refuse('measurement-unavailable')
    if (bars.length) {
      decorations.push(Decoration.node(offset, offset + node.nodeSize, { style: 'position:relative' }))
      for (const bar of bars) {
        decorations.push(Decoration.widget(offset + 1, () => {
          const rule = dom.ownerDocument.createElement('span')
          rule.setAttribute(WORD_BODY_TAB_BAR_ATTR, wordBodyTabPx(bar.positionPx))
          rule.setAttribute('aria-hidden', 'true')
          rule.contentEditable = 'false'
          rule.style.cssText = wordBodyTabBarCss(bar)
          return rule
        }, { side: -1, ignoreSelection: true }))
      }
    }
    tabs.forEach((pos, index) => {
      const width = widths![index]
      const leader = width.leader ?? null
      decorations.push(Decoration.inline(pos, pos + 1, {
        style: leader
          ? `${wordBodyTabLeaderSpanCss(width.widthPx, leader.inkDescentPx)};` +
            `${WORD_BODY_TAB_LEADER_BASELINE_VAR}:${wordBodyTabPx(leader.baselineOffsetPx)}px` +
            // The measured below-baseline ink allowance drives the run's own
            // clip box (its padding) through the inherited custom property.
            (leader.inkDescentPx > 0
              ? `;${WORD_BODY_TAB_LEADER_INK_VAR}:${wordBodyTabPx(leader.inkDescentPx)}px` : '')
          : wordBodyTabSpanCss(width.widthPx),
        'data-word-body-tab-width': String(width.widthPx),
        'data-word-body-tab-stop': String(width.stopPx),
        // Display-only leader painting: the bounded glyph run (dot, hyphen,
        // underscore or middleDot; heavy uses an empty baseline-anchored rule),
        // its probed baseline offset and its
        // measured below-baseline ink allowance ride decoration attributes
        // consumed by the global CSS pseudo-element (clipped to the exact gap
        // horizontally, extended downward by the measured ink allowance and
        // shifted down onto the text baseline); the atom, document, history
        // and getHTML never carry them.
        ...(leader ? {
          [WORD_BODY_TAB_LEADER_ATTR]: leader.kind,
          [WORD_BODY_TAB_LEADER_TEXT_ATTR]: WORD_BODY_TAB_LEADER_GLYPHS[leader.kind].repeat(leader.glyphs),
          [WORD_BODY_TAB_LEADER_GLYPHS_ATTR]: String(leader.glyphs),
          [WORD_BODY_TAB_LEADER_BASELINE_ATTR]: wordBodyTabPx(leader.baselineOffsetPx),
          ...(leader.inkDescentPx > 0
            ? { [WORD_BODY_TAB_LEADER_INK_ATTR]: wordBodyTabPx(leader.inkDescentPx) } : {})
        } : {})
      }))
    })
  })
  return { decorations, limitations: Array.from(limitations) }
}
