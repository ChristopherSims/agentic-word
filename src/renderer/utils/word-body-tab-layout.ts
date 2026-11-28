/**
 * Measured body tab layout: explicit LEFT, RIGHT and CENTER tab stops in
 * ordinary editable body paragraphs. The schema atom `wordTab` renders as
 * `<span data-word-tab="true">\t</span>`; this module plans, measures and
 * stamps the tab advance so the editable view, the preview and the PDF all
 * consume the SAME measured geometry.
 *
 * Supported scope (everything else refuses, never falls back to Word default
 * stops, CSS tab-size or spaces):
 * - ordinary non-numbered top-level `<p>` body paragraphs (no headings,
 *   tables, lists, note bodies, story wrappers, inline objects or inline
 *   page breaks),
 * - LTR paragraphs without indents (`left`/`right`/`firstLine`/`hanging` or
 *   `bidi` on `WordParagraphFormat`),
 * - explicit stops from `WordParagraphFormat['tabs']` (direct/effective
 *   proven stops only), each stop carrying its own `left`, `right` or
 *   `center` alignment and independently no leader, an explicit `none` or a
 *   paintable `dot`, `hyphen`, `underscore`, `middleDot` or `heavy` leader; mixed
 *   alignments and mixed leaders are laid out per stop (the first strictly-
 *   forward stop wins and its alignment picks the gap formula), and a led stop
 *   paints the exact measured gap with a bounded run of real glyph advances of
 *   THAT leader's glyph (`.` / `-` / `_` / U+00B7), clipped to the gap and derived/display-only
 *   (the canonical `\t`, JSON, getHTML, history and journals never carry
 *   leader glyphs). Heavy is a continuous 1.5pt rule immediately above the
 *   measured gap baseline, not repeated glyphs; exact Word parity is unverified.
 *   The legacy {@link resolveWordBodyTabStops} and {@link wordBodyTabStopsPx}
 *   helpers keep their uniform-only / left-only leaderless contracts for
 *   existing callers,
 * - single-column sections only,
 * - every tab must reach a strictly-forward explicit stop inside the
 *   paragraph's content width; otherwise the paragraph refuses
 *   (`out-of-stops`) instead of inventing Word's default tab interval.
 *
 * Measurement uses the actual loaded fonts: the advance before each tab is
 * the tab span's rendered left edge, read sequentially while earlier tab
 * widths are applied, so multiple tabs and wrapped preceding text are
 * handled exactly. The leader glyph's INK EXTENT is measured too: `_` ink
 * sits BELOW the baseline, so the gap's clip box grows downward by the
 * measured below-baseline ink descent (`padding-bottom` plus a compensating
 * negative `margin-bottom`, which leaves the span's margin box — its
 * line-box contribution and bottom-margin-edge baseline — untouched), and
 * the run's own clip box grows the same way. Glyphs whose measured ink does
 * not descend (`.`, `-`, U+00B7) keep the exact legacy clip declarations.
 * `overflow: clip` + `overflow-clip-margin` is deliberately NOT used:
 * Chromium then takes the inline-block's last line-box baseline instead of
 * its bottom margin edge, which would move the text baseline and line box.
 * Nothing here mutates the canonical document, history or `getHTML` output:
 * live widths are display-only decorations, print widths are stamped into
 * the derived section HTML copies only.
 */

import {
  effectiveWordBodyTabFormat, isWordBodyTabContext, isWordBodyTabDefinition, type WordBodyTabContext
} from '../../shared/word-body-tab-context'
import {
  isWordBodyTabDefaultContext, isWordBodyTabDefaults,
  type WordBodyTabDefaultContext, type WordBodyTabDefaults
} from '../../shared/word-body-tab-defaults'
import {
  isWordBodyTabDecimalContext, isWordBodyTabDecimalProfile, wordBodyTabDecimalProfileId,
  type WordBodyTabDecimalContext, type WordBodyTabDecimalProfile
} from '../../shared/word-body-tab-decimal'
import { isWordStyleSummary } from '../../shared/ooxml-style-metadata'
import type { WordParagraphFormat } from '../../shared/word-formatting'
import { DOCUMENT_PRINT_TEXT_STYLE } from './document-pagination'

/** Twips per CSS pixel: 1 px = 1/96 in = 15 twips (matches ooxml-layout). */
export const WORD_BODY_TAB_TWIPS_PER_PX = 15
/** Maximum modeled stop position (31680 twips) in CSS pixels. */
export const WORD_BODY_TAB_MAX_STOP_PX = 31680 / WORD_BODY_TAB_TWIPS_PER_PX
/** Bounded budgets for one paragraph's tab layout. */
export const WORD_BODY_TAB_LIMITS = { stops: 64, tabs: 32, paragraphs: 512, leaderGlyphs: 8192 } as const
/** A stop must clear the current advance by more than this to count as forward. */
export const WORD_BODY_TAB_FORWARD_EPSILON_PX = 0.5

/** The schema atom's deterministic HTML contract. */
export const WORD_BODY_TAB_ATTR = 'data-word-tab'
/** Refusal marker stamped on tab spans that cannot be laid out. */
export const WORD_BODY_TAB_REFUSED_ATTR = 'data-word-body-tab-refused'
/** Stamped measured width (CSS px) on the derived print HTML copies. */
export const WORD_BODY_TAB_WIDTH_ATTR = 'data-word-body-tab-width'
/** Stamped stop position (CSS px, paragraph-relative) on print HTML copies. */
export const WORD_BODY_TAB_STOP_ATTR = 'data-word-body-tab-stop'
/** Display-only dot-leader marker stamped on decorated/stamped tab spans. */
export const WORD_BODY_TAB_LEADER_ATTR = 'data-word-body-tab-leader'
/** Measured baseline-to-line-box-bottom offset (CSS px) painted with the leader. */
export const WORD_BODY_TAB_LEADER_BASELINE_ATTR = 'data-word-body-tab-leader-baseline'
/** CSS variable carrying the measured baseline offset for the live pseudo-element run. */
export const WORD_BODY_TAB_LEADER_BASELINE_VAR = '--word-body-tab-leader-baseline'
/** The bounded leader run text, carried as a decoration attribute for the live CSS pseudo-element. */
export const WORD_BODY_TAB_LEADER_TEXT_ATTR = 'data-word-body-tab-leader-text'
/** Exact dot repetition count (display-only provenance, never model data). */
export const WORD_BODY_TAB_LEADER_GLYPHS_ATTR = 'data-word-body-tab-leader-glyphs'
/**
 * Measured below-baseline ink allowance (CSS px) stamped on decorated/stamped
 * tab spans and print leader runs. Display-only provenance: it says how far
 * the gap's clip box had to grow DOWNWARD so the leader glyph's real ink (an
 * underscore sits BELOW the baseline) is painted instead of cut. Absent for
 * glyphs whose measured ink does not descend (dot, hyphen, middleDot).
 */export const WORD_BODY_TAB_LEADER_INK_ATTR = 'data-word-body-tab-leader-ink'
/**
 * CSS variable carrying the measured below-baseline ink allowance for the
 * live pseudo-element run (the span's padding box grows by the same amount).
 */
export const WORD_BODY_TAB_LEADER_INK_VAR = '--word-body-tab-leader-ink'
/**
 * Sub-pixel/antialiasing safety (CSS px) added to a POSITIVE measured ink
 * descent so a rounded-down or antialiased ink edge is never shaved by the
 * clip. It is applied only AFTER the measured descent has been proven finite
 * and inside the span's own bounded font-size domain; glyphs whose measured
 * descent is not positive get exactly `0` and keep the legacy clip
 * byte-for-byte. This never moves the glyph baseline.
 */
export const WORD_BODY_TAB_LEADER_INK_SAFETY_PX = 1
/**
 * Leader kinds whose glyph ink can sit BELOW the baseline, so their gap's
 * clip box can only be painted honestly from a MEASURED ink extent. For
 * these kinds an unavailable, non-finite or out-of-domain ink (or font size)
 * metric REFUSES the paragraph (fail-closed) instead of accepting a run that
 * may be invisibly clipped. The remaining admitted glyphs (`.`, `-`, U+00B7)
 * have contractually above-baseline ink, so a missing metric keeps their
 * exact legacy clip.
 */
export const WORD_BODY_TAB_LEADERS_REQUIRING_INK_EXTENT: readonly WordBodyTabLeader[] = ['underscore']
/** The inner clipped leader run element stamped into derived print HTML copies. */
export const WORD_BODY_TAB_LEADER_RUN_ATTR = 'data-word-body-tab-leader-run'
/** Per-stop leader kinds this module can paint (derived/display-only). */
export type WordBodyTabLeader = 'dot' | 'hyphen' | 'underscore' | 'middleDot' | 'heavy'
/** The admitted leader kinds, in a stable order (the generalized CSS iterates these). */
export const WORD_BODY_TAB_LEADERS: readonly WordBodyTabLeader[] = ['dot', 'hyphen', 'underscore', 'middleDot', 'heavy']
/**
 * The single glyph each patterned leader repeats; heavy has an empty string
 * because it paints a continuous rule, never a glyph. The run is clipped to the exact
 * measured gap. Every glyph (including `_` and U+00B7) is measured with its
 * OWN advance, its OWN probed baseline geometry and its OWN ink extent —
 * never assumed to share the period's metrics, since fallback fonts can seat
 * glyphs (and their below-baseline ink) differently.
 */
export const WORD_BODY_TAB_LEADER_GLYPHS: Readonly<Record<WordBodyTabLeader, string>> = {
  dot: '.', hyphen: '-', underscore: '_', middleDot: '\u00B7', heavy: ''
}
/** The dot leader's glyph (legacy default; see {@link WORD_BODY_TAB_LEADER_GLYPHS}). */
export const WORD_BODY_TAB_LEADER_GLYPH = WORD_BODY_TAB_LEADER_GLYPHS.dot
/** Bounded heavy-rule policy: 1.5pt (2 CSS px), above the tab's baseline.
 * This is not a claim of exact Word font/platform-specific rule parity.
 * The overflow-hidden inline-block's bottom margin edge IS its baseline.
 * No glyph, font substitution, or guessed glyph advance is involved. */
export const WORD_BODY_TAB_HEAVY_RULE_CSS =
  'position:absolute;left:0;right:0;bottom:0;height:2px;background:currentColor;pointer-events:none'

/**
 * Inline style of the clipped leader run element stamped into derived print
 * HTML: positioned at the measured baseline offset, clipped to the exact
 * measured gap by the span's fixed width and overflow. A positive measured
 * ink allowance grows the run's clip box DOWNWARD (its content never moves),
 * so a below-baseline glyph (`_`) is painted instead of shaved by the run's
 * own clip when the line box's descent is shorter than the glyph's ink.
 */
export function wordBodyTabLeaderRunCss(baselineOffsetPx: number, inkDescentPx = 0, kind?: WordBodyTabLeader): string {
  if (kind === 'heavy') return WORD_BODY_TAB_HEAVY_RULE_CSS
  const allowance = inkAllowancePx(inkDescentPx)
  return `position:absolute;left:0;top:${wordBodyTabPx(baselineOffsetPx)}px;right:0;` +
    `overflow:hidden;white-space:pre;pointer-events:none` +
    (allowance === null ? '' : `;padding-bottom:${allowance}px`)
}
/**
 * Display-only leader painting for the live editor/preview: the measured
 * pass stamps the bounded leader run as a decoration attribute and the
 * pseudo-element paints it clipped to the exact measured gap (the span
 * itself keeps its fixed width and overflow). No gradient, border or
 * arbitrary spaces; the canonical document, history and getHTML output
 * never carry the leader glyphs. One rule pair per admitted leader kind.
 *
 * The run keeps `overflow: hidden` so it is clipped to the exact measured
 * gap HORIZONTALLY, and takes the measured below-baseline ink allowance as
 * `padding-bottom` from the span's `--word-body-tab-leader-ink` variable
 * (default `0px`): the padding box — and with it the clip box — grows
 * DOWNWARD while the glyph content keeps its measured baseline. No
 * `overflow: clip`/`overflow-clip-margin` here: Chromium would then take the
 * inline-block's LAST LINE BOX baseline instead of its bottom margin edge,
 * which moves the paragraph's text baseline and line box.
 */
export const WORD_BODY_TAB_LEADER_CSS = WORD_BODY_TAB_LEADERS
  .filter(kind => kind !== 'heavy')
  .map(kind => `span[${WORD_BODY_TAB_ATTR}="true"][${WORD_BODY_TAB_LEADER_ATTR}="${kind}"]`)
  .map(selector => `${selector}{position:relative}${selector}::after{` +
    `content:attr(${WORD_BODY_TAB_LEADER_TEXT_ATTR});position:absolute;left:0;` +
    `top:var(${WORD_BODY_TAB_LEADER_BASELINE_VAR},0px);right:0;` +
    `overflow:hidden;white-space:pre;pointer-events:none;` +
    `padding-bottom:var(${WORD_BODY_TAB_LEADER_INK_VAR},0px)}`)
  .join('') +
  `span[${WORD_BODY_TAB_ATTR}="true"][${WORD_BODY_TAB_LEADER_ATTR}="heavy"]{position:relative}` +
  `span[${WORD_BODY_TAB_ATTR}="true"][${WORD_BODY_TAB_LEADER_ATTR}="heavy"]::after{content:"";${WORD_BODY_TAB_HEAVY_RULE_CSS}}`
/** Display-only paint: patterned glyph repetitions, or a heavy rule with zero
 * glyphs and zero baseline/ink offsets (the gap's bottom edge is its baseline). */
export interface WordBodyTabLeaderRun {
  kind: WordBodyTabLeader
  glyphs: number
  /**
   * Measured distance (CSS px) from the leader run's text baseline down to
   * the bottom of its line box, probed with THAT tab span's loaded font and
   * THAT leader's glyph. The run is shifted DOWN by this offset so the glyph
   * baseline lands exactly on the neighboring text baseline (the fixed-width
   * tab span's bottom edge).
   */
  baselineOffsetPx: number
  /**
   * Measured below-baseline ink allowance (CSS px) of THAT leader glyph: how
   * far the gap's clip box grows DOWNWARD so the glyph's real ink is painted.
   * `0` for glyphs whose measured ink does not descend below the baseline
   * (dot, hyphen, middleDot), which therefore keep the exact legacy clip. A
   * kind whose ink can descend (underscore) never reaches this field with an
   * unproven extent: its measurement REFUSES (`measurement-unavailable`)
   * instead. The glyph baseline is never moved by this allowance.
   */
  inkDescentPx: number
}

export type WordBodyTabRefusalReason =
  | 'no-explicit-stops'
  | 'unsupported-stop'
  | 'unsupported-context'
  | 'unbound-context'
  | 'indents-unsupported'
  | 'bidi-unsupported'
  | 'inline-page-break'
  | 'out-of-stops'
  | 'decimal-field-unsupported'
  | 'measurement-unavailable'

/** Layout warning codes emitted for refused body tabs (all fatal by default classification). */
export function wordBodyTabWarningCode(reason: WordBodyTabRefusalReason): string {
  switch (reason) {
    case 'no-explicit-stops': return 'word-body-tab-stops-missing'
    case 'unsupported-stop': return 'word-body-tab-stop-unsupported'
    case 'unsupported-context': return 'word-body-tab-context-unsupported'
    case 'unbound-context': return 'word-body-tab-context-unbound'
    case 'indents-unsupported': return 'word-body-tab-indent-unsupported'
    case 'bidi-unsupported': return 'word-body-tab-bidi-unsupported'
    case 'inline-page-break': return 'word-body-tab-inline-page-break'
    case 'out-of-stops': return 'word-body-tab-out-of-stops'
    case 'decimal-field-unsupported': return 'word-body-tab-decimal-field-unsupported'
    case 'measurement-unavailable': return 'word-body-tab-measurement-unavailable'
  }
}

const REFUSAL_DESCRIPTIONS: Record<WordBodyTabRefusalReason, string> = {
  'no-explicit-stops': 'no proven explicit tab stops (default tab interval is never guessed)',
  'unsupported-stop': 'only explicit left, right, center or (with a bound system decimal profile) decimal stops with no leader or an explicit dot, hyphen, underscore, middleDot or heavy leader are supported',
  'unsupported-context': 'tab appears outside an ordinary body paragraph (numbering, heading, table, list, note, story, wrapper or inline object)',
  'unbound-context': 'tab stops or captured default intervals carry an invalid, stale or unbound context (the root settings/styles metadata or the paragraph style reference does not match)',
  'indents-unsupported': 'paragraph indents combined with explicit tabs are not supported',
  'bidi-unsupported': 'bidirectional paragraphs with explicit tabs are not supported',
  'inline-page-break': 'an inline page break inside a tab paragraph is not supported',
  'out-of-stops': 'the text overruns the available tab stops or the next default-grid target cannot fit',
  'decimal-field-unsupported': 'a decimal stop requires a plain numeric field with exactly one verified separator and digits on both sides',
  'measurement-unavailable': 'the tab advance could not be measured with the loaded fonts'
}

/** Human-readable refusal description for fatal layout warnings. */
export function wordBodyTabRefusalDescription(reason: WordBodyTabRefusalReason): string {
  return REFUSAL_DESCRIPTIONS[reason]
}

export const WORD_BODY_TAB_REFUSAL_REASONS: readonly WordBodyTabRefusalReason[] =
  Object.keys(REFUSAL_DESCRIPTIONS) as WordBodyTabRefusalReason[]

/** A minimal structural view of the paragraph format this module needs. */
export interface WordBodyTabParagraphFormat {
  version?: 1
  left?: number
  right?: number
  firstLine?: number
  hanging?: number
  bidi?: boolean
  tabs?: Array<{ position: number; alignment: string; leader?: string }>
}

/**
 * Explicit stop alignments this module can lay out. `decimal` is admitted ONLY
 * through a BOUND decimal profile (see {@link bindWordBodyTabDecimal}); without
 * one it refuses exactly like `bar`.
 */
export type WordBodyTabAlignment = 'left' | 'right' | 'center' | 'decimal'

export type WordBodyTabStops =
  | { ok: true; stopsPx: number[] }
  | { ok: false; reason: 'no-explicit-stops' | 'unsupported-stop' }

export type WordBodyTabAlignedStops =
  | { ok: true; alignment: WordBodyTabAlignment; stopsPx: number[] }
  | { ok: false; reason: 'no-explicit-stops' | 'unsupported-stop' }

/**
 * Validate and convert a paragraph format's explicit tab stops, reporting the
 * stop set's UNIFORM alignment. Only proven explicit `left` or `right` stops
 * without leaders pass, and only when every stop shares one alignment —
 * mixed alignments refuse (`unsupported-stop`) instead of guessing how Word
 * would reconcile them. A missing/empty stop set refuses
 * (`no-explicit-stops`); inheritance and Word defaults are resolved and
 * gated by the import source, never guessed here.
 */
export function resolveWordBodyTabStops(format: WordBodyTabParagraphFormat | null | undefined): WordBodyTabAlignedStops {
  const tabs = format?.tabs
  if (!Array.isArray(tabs) || tabs.length === 0) return { ok: false, reason: 'no-explicit-stops' }
  if (tabs.length > WORD_BODY_TAB_LIMITS.stops) return { ok: false, reason: 'unsupported-stop' }
  const seen = new Set<number>()
  const stopsPx: number[] = []
  let alignment: WordBodyTabAlignment | null = null
  for (const stop of tabs) {
    if (!stop || typeof stop !== 'object' || !Number.isInteger(stop.position) ||
      stop.position < 0 || stop.position > 31680 ||
      (stop.alignment !== 'left' && stop.alignment !== 'right' && stop.alignment !== 'center') ||
      (stop.leader !== undefined && stop.leader !== 'none')) {
      return { ok: false, reason: 'unsupported-stop' }
    }
    if (alignment === null) alignment = stop.alignment
    else if (stop.alignment !== alignment) return { ok: false, reason: 'unsupported-stop' }
    if (seen.has(stop.position)) return { ok: false, reason: 'unsupported-stop' }
    seen.add(stop.position)
    stopsPx.push(stop.position / WORD_BODY_TAB_TWIPS_PER_PX)
  }
  stopsPx.sort((a, b) => a - b)
  return { ok: true, alignment: alignment ?? 'left', stopsPx }
}

/**
 * Validate and convert a paragraph format's explicit tab stops. Only proven
 * explicit LEFT stops without leaders pass (the legacy left-only contract);
 * a missing/empty stop set or any
 * other alignment/leader refuses (inheritance and Word defaults are resolved
 * and gated by the import source, never guessed here).
 */
export function wordBodyTabStopsPx(format: WordBodyTabParagraphFormat | null | undefined): WordBodyTabStops {
  const resolved = resolveWordBodyTabStops(format)
  if (!resolved.ok) return resolved
  if (resolved.alignment !== 'left') return { ok: false, reason: 'unsupported-stop' }
  return { ok: true, stopsPx: resolved.stopsPx }
}

/** One explicit stop: content-box-relative position in CSS px with ITS OWN alignment and leader. */
export interface WordBodyTabStop {
  stopPx: number
  alignment: WordBodyTabAlignment
  /** Painted leader (absent means no leader); display-only, never model data. */
  leader?: WordBodyTabLeader
}

export type WordBodyTabStopSequence =
  | {
    ok: true
    /** Stops sorted by position, each position carrying its alignment. */
    stops: WordBodyTabStop[]
    /** Positions only (same order as `stops`); convenience for legacy positional callers. */
    stopsPx: number[]
    /** The shared alignment when every stop agrees, else `null` (genuinely mixed). */
    alignment: WordBodyTabAlignment | null
    /** Nonconsuming rules, never targets or default-grid anchors. */
    barsPx?: number[]
  }
  | { ok: false; reason: 'no-explicit-stops' | 'unsupported-stop' }

/**
 * Validate and convert a paragraph format's explicit tab stops into a
 * position-sorted sequence that keeps every stop's alignment attached to its
 * position. Mixed alignments are ACCEPTED here (the live and print planners
 * resolve each tab against the first strictly-forward stop using that stop's
 * own alignment), and each stop independently carries no leader, an explicit
 * `none` or a paintable `dot`, `hyphen`, `underscore` or `middleDot` leader; other
 *   leaders, decimal/bar/clear kinds,
 * out-of-range or duplicate positions still refuse. `decimal` stops are
 * admitted ONLY when `options.decimal` is true (a BOUND decimal profile was
 * resolved by the caller); without it they refuse exactly like `bar`. This is
 * the mixed-capable resolver used by the actual editor/print layout;
 * {@link resolveWordBodyTabStops} keeps the older uniform-only contract
 * (which refuses every leader and every decimal stop) for callers that depend
 * on it.
 */
export function resolveWordBodyTabStopSequence(
  format: WordBodyTabParagraphFormat | null | undefined,
  options: { decimal?: boolean; bars?: boolean } = {}
): WordBodyTabStopSequence {
  const tabs = format?.tabs
  if (!Array.isArray(tabs) || tabs.length === 0) return { ok: false, reason: 'no-explicit-stops' }
  if (tabs.length > WORD_BODY_TAB_LIMITS.stops) return { ok: false, reason: 'unsupported-stop' }
  const decimalAdmitted = options.decimal === true
  const seen = new Set<number>()
  const stops: WordBodyTabStop[] = []
  const barsPx: number[] = []
  for (const stop of tabs) {
    if (!stop || typeof stop !== 'object' || !Number.isInteger(stop.position) ||
      stop.position < 0 || stop.position > 31680 ||
      (stop.alignment !== 'left' && stop.alignment !== 'right' && stop.alignment !== 'center' &&
        !(decimalAdmitted && stop.alignment === 'decimal') && !(options.bars === true && stop.alignment === 'bar')) ||
      (stop.leader !== undefined && stop.leader !== 'none' &&
        !(WORD_BODY_TAB_LEADERS as readonly string[]).includes(stop.leader))) {
      return { ok: false, reason: 'unsupported-stop' }
    }
    if (seen.has(stop.position)) return { ok: false, reason: 'unsupported-stop' }
    seen.add(stop.position)
    if (stop.alignment === 'bar') {
      if (stop.position <= 0 || (stop.leader !== undefined && stop.leader !== 'none')) return { ok: false, reason: 'unsupported-stop' }
      barsPx.push(stop.position / WORD_BODY_TAB_TWIPS_PER_PX)
      continue
    }
    stops.push({ stopPx: stop.position / WORD_BODY_TAB_TWIPS_PER_PX, alignment: stop.alignment,
      ...(stop.leader !== undefined && stop.leader !== 'none'
        ? { leader: stop.leader as WordBodyTabLeader } : {}) })
  }
  // Sort positions carrying their kinds together; kinds never detach.
  stops.sort((a, b) => a.stopPx - b.stopPx)
  const uniform = stops.length > 0 && stops.every(stop => stop.alignment === stops[0].alignment)
  return { ok: true, stops, stopsPx: stops.map(stop => stop.stopPx), alignment: uniform ? stops[0].alignment : null,
    ...(barsPx.length ? { barsPx: barsPx.sort((a, b) => a - b) } : {}) }
}

/** Bounded deterministic CSS pixel text (no float noise in stamped HTML). */
export const wordBodyTabPx = (value: number): string => String(Number(value.toFixed(4)))

/**
 * The CSS px text of a positive ink allowance, or `null` when the measured
 * descent needs none (not positive / not finite), so callers can emit the
 * exact legacy declarations for above-baseline glyphs.
 */
const inkAllowancePx = (inkDescentPx: number): string | null =>
  Number.isFinite(inkDescentPx) && inkDescentPx > 0 ? wordBodyTabPx(inkDescentPx) : null

/**
 * Choose the next strictly-forward explicit stop for a tab whose preceding
 * content advances to `advancePx` (paragraph content-box relative). Returns
 * the stop and the exact gap width, or `null` when no usable stop remains —
 * the caller refuses instead of approximating Word's default stops.
 */
export function planWordBodyTab(
  stopsPx: readonly number[],
  advancePx: number,
  contentWidthPx: number
): { stopPx: number; widthPx: number } | null {
  if (!Array.isArray(stopsPx) || !stopsPx.length || !Number.isFinite(advancePx) ||
    advancePx < 0 || !Number.isFinite(contentWidthPx) || contentWidthPx <= 0) {
    return null
  }
  for (const stop of stopsPx) {
    if (stop > advancePx + WORD_BODY_TAB_FORWARD_EPSILON_PX) {
      if (stop > contentWidthPx + WORD_BODY_TAB_FORWARD_EPSILON_PX) return null
      return { stopPx: stop, widthPx: stop - advancePx }
    }
  }
  return null
}

/**
 * Choose the next strictly-forward explicit RIGHT stop for a tab whose
 * preceding content advances to `advancePx` and whose FOLLOWING segment
 * (everything up to the next tab or the paragraph end) measures
 * `segmentWidthPx` with the loaded fonts. The segment's right edge lands
 * exactly on the stop: the gap is `stop - advance - segmentWidth`. Returns
 * `null` when no stop is strictly forward of the advance, when that stop is
 * outside the content width, or when the segment cannot fit a NONNEGATIVE
 * gap at that stop — the caller refuses rather than skipping to a later
 * stop or inventing a fallback.
 */
export function planWordBodyRightTab(
  stopsPx: readonly number[],
  advancePx: number,
  segmentWidthPx: number,
  contentWidthPx: number
): { stopPx: number; widthPx: number } | null {
  if (!Array.isArray(stopsPx) || !stopsPx.length || !Number.isFinite(advancePx) ||
    advancePx < 0 || !Number.isFinite(segmentWidthPx) || segmentWidthPx < 0 ||
    !Number.isFinite(contentWidthPx) || contentWidthPx <= 0) {
    return null
  }
  for (const stop of stopsPx) {
    if (stop > advancePx + WORD_BODY_TAB_FORWARD_EPSILON_PX) {
      if (stop > contentWidthPx + WORD_BODY_TAB_FORWARD_EPSILON_PX) return null
      const gap = stop - advancePx - segmentWidthPx
      if (gap < -WORD_BODY_TAB_FORWARD_EPSILON_PX) return null
      return { stopPx: stop, widthPx: Math.max(0, gap) }
    }
  }
  return null
}

/**
 * Choose the next strictly-forward explicit CENTER stop for a tab whose
 * preceding content advances to `advancePx` and whose FOLLOWING segment
 * (everything up to the next tab or the paragraph end) measures
 * `segmentWidthPx` with the loaded fonts. The segment's advance box is
 * centered on the stop: the gap is `stop - advance - segmentWidth / 2`.
 * Returns `null` when no stop is strictly forward of the advance, when the
 * gap would be negative, or when the segment's resulting right edge
 * (`stop + segmentWidth / 2`) exceeds the content width — the caller
 * refuses rather than skipping to a later stop or inventing a fallback.
 */
export function planWordBodyCenterTab(
  stopsPx: readonly number[],
  advancePx: number,
  segmentWidthPx: number,
  contentWidthPx: number
): { stopPx: number; widthPx: number } | null {
  if (!Array.isArray(stopsPx) || !stopsPx.length || !Number.isFinite(advancePx) ||
    advancePx < 0 || !Number.isFinite(segmentWidthPx) || segmentWidthPx < 0 ||
    !Number.isFinite(contentWidthPx) || contentWidthPx <= 0) {
    return null
  }
  for (const stop of stopsPx) {
    if (stop > advancePx + WORD_BODY_TAB_FORWARD_EPSILON_PX) {
      if (stop > contentWidthPx + WORD_BODY_TAB_FORWARD_EPSILON_PX) return null
      const gap = stop - advancePx - segmentWidthPx / 2
      if (gap < -WORD_BODY_TAB_FORWARD_EPSILON_PX) return null
      const width = Math.max(0, gap)
      if (advancePx + width + segmentWidthPx > contentWidthPx + WORD_BODY_TAB_FORWARD_EPSILON_PX) return null
      return { stopPx: stop, widthPx: width }
    }
  }
  return null
}

/**
 * Choose the FIRST strictly-forward explicit stop for a tab in a MIXED stop
 * sequence and apply THAT stop's own alignment: the following segment (up to
 * the next tab or the paragraph end, measured with the loaded fonts) starts
 * at the stop (left), lands its right edge on the stop (right,
 * `gap = stop - advance - segmentWidth`), centers its advance box on the
 * stop (center, `gap = stop - advance - segmentWidth / 2`), or lands the
 * ACTUAL decimal separator glyph's LEFT edge on the stop (decimal,
 * `gap = stop - advance - headWidth`, where `headWidthPx` is the measured
 * width of the plain numeric field's HEAD before the separator). Returns
 * `null` when no stop is strictly forward of the advance, when that stop sits
 * outside the content width, when the gap would be negative, when the
 * segment's resulting right edge would overrun the content box, or — for a
 * decimal stop — when no proven head width is supplied (`headWidthPx`
 * undefined) — the caller REFUSES rather than skipping to a later fitting
 * stop or inventing a fallback.
 */
export function planWordBodyMixedTab(
  stops: readonly WordBodyTabStop[],
  advancePx: number,
  segmentWidthPx: number,
  contentWidthPx: number,
  headWidthPx?: number
): { stopPx: number; widthPx: number; alignment: WordBodyTabAlignment; leader?: WordBodyTabLeader } | null {
  if (!Array.isArray(stops) || !stops.length || !Number.isFinite(advancePx) ||
    advancePx < 0 || !Number.isFinite(segmentWidthPx) || segmentWidthPx < 0 ||
    !Number.isFinite(contentWidthPx) || contentWidthPx <= 0) {
    return null
  }
  for (const stop of stops) {
    if (!stop || !Number.isFinite(stop.stopPx)) return null
    if (stop.stopPx > advancePx + WORD_BODY_TAB_FORWARD_EPSILON_PX) {
      if (stop.stopPx > contentWidthPx + WORD_BODY_TAB_FORWARD_EPSILON_PX) return null
      let gap: number
      if (stop.alignment === 'decimal') {
        // The decimal separator's actual left edge lands on the stop, so only
        // the measured HEAD (text before the separator) shifts the gap. An
        // unproven head (invalid field / unmeasurable) refuses outright.
        if (headWidthPx === undefined || !Number.isFinite(headWidthPx) || headWidthPx < 0) return null
        gap = stop.stopPx - advancePx - headWidthPx
      } else {
        gap = stop.alignment === 'right' ? stop.stopPx - advancePx - segmentWidthPx
          : stop.alignment === 'center' ? stop.stopPx - advancePx - segmentWidthPx / 2
          : stop.stopPx - advancePx
      }
      if (gap < -WORD_BODY_TAB_FORWARD_EPSILON_PX) return null
      const width = Math.max(0, gap)
      if (advancePx + width + segmentWidthPx > contentWidthPx + WORD_BODY_TAB_FORWARD_EPSILON_PX) return null
      return { stopPx: stop.stopPx, widthPx: width, alignment: stop.alignment,
        ...(stop.leader ? { leader: stop.leader } : {}) }
    }
  }
  return null
}

/**
 * Choose a strictly-forward explicit DECIMAL stop for a tab whose preceding
 * content advances to `advancePx`: the ACTUAL decimal separator glyph's LEFT
 * edge lands exactly on the stop, so the gap is `stop - advance - headWidth`
 * (`headWidthPx` is the measured width of the plain numeric field's HEAD
 * before the separator). Returns `null` when no stop is strictly forward, when
 * the stop sits outside the content width, when the gap would be negative,
 * when no proven head width is supplied, or when the whole following segment's
 * measured right edge (`advance + width + segmentWidth`) would overrun the
 * content box — the caller REFUSES rather than skipping to a later stop.
 */
export function planWordBodyDecimalTab(
  stopsPx: readonly number[],
  advancePx: number,
  headWidthPx: number | undefined,
  segmentWidthPx: number,
  contentWidthPx: number
): { stopPx: number; widthPx: number } | null {
  if (!Array.isArray(stopsPx) || !stopsPx.length || !Number.isFinite(advancePx) ||
    advancePx < 0 || !Number.isFinite(segmentWidthPx) || segmentWidthPx < 0 ||
    !Number.isFinite(contentWidthPx) || contentWidthPx <= 0 ||
    headWidthPx === undefined || !Number.isFinite(headWidthPx) || headWidthPx < 0) {
    return null
  }
  for (const stop of stopsPx) {
    if (stop > advancePx + WORD_BODY_TAB_FORWARD_EPSILON_PX) {
      if (stop > contentWidthPx + WORD_BODY_TAB_FORWARD_EPSILON_PX) return null
      const gap = stop - advancePx - headWidthPx
      if (gap < -WORD_BODY_TAB_FORWARD_EPSILON_PX) return null
      const width = Math.max(0, gap)
      if (advancePx + width + segmentWidthPx > contentWidthPx + WORD_BODY_TAB_FORWARD_EPSILON_PX) return null
      return { stopPx: stop, widthPx: width }
    }
  }
  return null
}

/**
 * Parse the plain text of a tab's following segment as a bounded decimal
 * field: `^[+-]?DIGITS<sep>DIGITS$` with EXACTLY ONE separator of the verified
 * kind and at least one digit on both sides. Grouping separators, currency
 * symbols, integers, a missing separator, a separator of the WRONG kind, both
 * kinds, mixed punctuation or any other character fail closed (`ok: false`) —
 * this renderer never guesses which glyph is the decimal point.
 */
export function parseWordBodyTabDecimalField(
  text: string,
  separator: '.' | ','
): { ok: true; head: string; tail: string; separatorIndex: number } | { ok: false } {
  if (typeof text !== 'string' || (separator !== '.' && separator !== ',')) return { ok: false }
  const escaped = separator === '.' ? '\\.' : ','
  const pattern = new RegExp(`^([+-]?\\d+)${escaped}(\\d+)$`)
  const match = pattern.exec(text)
  if (!match) return { ok: false }
  return { ok: true, head: match[1], tail: match[2], separatorIndex: match[1].length }
}

/**
 * The implicit default-grid target for a tab whose preceding content advances
 * to `advancePx`: the next multiple of `intervalPx` STRICTLY forward of the
 * actual measured advance (never a tab ordinal), which is what Word's
 * `w:defaultTabStop` interval produces. The candidate is computed by pure
 * arithmetic — no virtual stop is ever materialized — so even a 1-twip
 * interval can never expand into thousands of stops. Returns `null` (the
 * caller refuses) when:
 * - the gap to the next multiple is not strictly greater than
 *   {@link WORD_BODY_TAB_FORWARD_EPSILON_PX} (a sub-half-pixel gap is
 *   ambiguous, so the target is NEVER skipped in favor of a later one),
 * - the target would sit beyond the maximum modeled position
 *   ({@link WORD_BODY_TAB_MAX_STOP_PX}) or outside the content box.
 *
 * Default targets are always implicit LEFT leaderless stops; they never
 * inherit the last custom stop's leader or alignment.
 */
export function planWordBodyTabDefaultStop(
  advancePx: number,
  intervalPx: number,
  contentWidthPx: number
): { stopPx: number; widthPx: number } | null {
  if (!Number.isFinite(advancePx) || advancePx < 0 ||
    !Number.isFinite(intervalPx) || intervalPx <= 0 ||
    !Number.isFinite(contentWidthPx) || contentWidthPx <= 0) {
    return null
  }
  const stopPx = (Math.floor(advancePx / intervalPx) + 1) * intervalPx
  const widthPx = stopPx - advancePx
  if (!(widthPx > WORD_BODY_TAB_FORWARD_EPSILON_PX)) return null
  if (stopPx > WORD_BODY_TAB_MAX_STOP_PX + WORD_BODY_TAB_FORWARD_EPSILON_PX) return null
  if (stopPx > contentWidthPx + WORD_BODY_TAB_FORWARD_EPSILON_PX) return null
  return { stopPx, widthPx }
}

/**
 * Plan one tab against an explicit stop sequence with an OPTIONAL implicit
 * default grid. The first strictly-forward explicit stop (with ITS own
 * alignment and leader) always wins; a forward explicit stop that cannot fit
 * the following segment refuses (`null`) rather than skipping to the default
 * grid. Only when NO explicit stop is strictly forward of the measured
 * advance does the default grid apply, and then only after the last active
 * custom stop (never between custom stops): the target is the next interval
 * multiple past the ACTUAL measured advance, so the advance — not the tab
 * ordinal — decides the grid position. Default targets are implicit LEFT
 * leaderless stops; the last custom stop's leader is never inherited. When no
 * `defaultIntervalPx` is supplied the legacy explicit-only behavior is
 * preserved exactly (no interval is ever guessed).
 */
export function planWordBodyTabWithDefaults(
  stops: readonly WordBodyTabStop[] | null | undefined,
  advancePx: number,
  segmentWidthPx: number,
  contentWidthPx: number,
  defaultIntervalPx?: number,
  headWidthPx?: number
): { stopPx: number; widthPx: number; alignment: WordBodyTabAlignment; leader?: WordBodyTabLeader; implicit?: boolean } | null {
  if (!Number.isFinite(advancePx) || advancePx < 0 ||
    !Number.isFinite(segmentWidthPx) || segmentWidthPx < 0 ||
    !Number.isFinite(contentWidthPx) || contentWidthPx <= 0) {
    return null
  }
  const sequence = Array.isArray(stops) ? stops : []
  const forward = sequence.find(stop => !!stop && Number.isFinite(stop.stopPx) &&
    stop.stopPx > advancePx + WORD_BODY_TAB_FORWARD_EPSILON_PX)
  // A forward explicit stop (fit or not) always owns the tab: the first
  // eligible custom no-fit refusal is kept instead of skipping to a default.
  if (forward) return planWordBodyMixedTab(sequence, advancePx, segmentWidthPx, contentWidthPx, headWidthPx)
  if (defaultIntervalPx === undefined) return null
  const grid = planWordBodyTabDefaultStop(advancePx, defaultIntervalPx, contentWidthPx)
  if (!grid) return null
  // The whole following segment must still fit the content box at the default
  // target (the same fit bound the explicit planners enforce).
  if (advancePx + grid.widthPx + segmentWidthPx > contentWidthPx + WORD_BODY_TAB_FORWARD_EPSILON_PX) return null
  return { stopPx: grid.stopPx, widthPx: grid.widthPx, alignment: 'left', implicit: true }
}

/**
 * Ancestors/hosts where a body tab cannot be measured: splitting or flowing
 * through tables, lists, headings, note bodies, story wrappers, annotations
 * or captured objects is out of scope and refuses.
 */
export const WORD_BODY_TAB_BLOCKED_CONTEXT =
  'table,thead,tbody,tfoot,tr,td,th,caption,ul,ol,li,' +
  'h1,h2,h3,h4,h5,h6,blockquote,' +
  '.footnote-content,.endnote-content,' +
  '[data-word-object],[data-word-numbering],[data-numbering-label],[data-word-measured-heading],' +
  '[data-word-story],[data-word-annotation],[data-word-body-tab-refused-host]'

const parseFormatAttr = (paragraph: Element): WordBodyTabParagraphFormat | null | 'invalid' => {
  const raw = paragraph.getAttribute('data-word-format')
  if (raw === null) return null
  try {
    const value = JSON.parse(raw)
    return value && typeof value === 'object' && !Array.isArray(value) ? value as WordBodyTabParagraphFormat : 'invalid'
  } catch {
    return 'invalid'
  }
}

/**
 * Read the trustworthy root `wordStyles.checksum` from a document-level
 * `wordStyles` value. Only a structurally valid captured style summary yields
 * a checksum; anything else is `null` (no context can bind).
 */
export function wordStylesChecksum(value: unknown): string | null {
  return isWordStyleSummary(value) ? value.checksum : null
}

/** The paragraph's direct style reference (`data-word-style`), or `null`. */
const paragraphStyleId = (paragraph: Element): string | null => paragraph.getAttribute('data-word-style')

/**
 * Parse a paragraph's derived style-display metadata. Returns the object only
 * when `data-word-style-display` is a JSON object; malformed or non-object
 * payloads yield `null` (they are never authority).
 */
const parseStyleDisplayAttr = (paragraph: Element): Record<string, unknown> | null => {
  const raw = paragraph.getAttribute('data-word-style-display')
  if (raw === null) return null
  try {
    const value = JSON.parse(raw)
    return value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : null
  } catch {
    return null
  }
}

/**
 * Binding state of a paragraph's derived style-display metadata:
 * - `none`: no inherited-stop context is present (legacy direct-only),
 * - `bound`: a structurally valid context whose styles checksum matches the
 *   trustworthy root checksum AND whose style id matches the paragraph's own
 *   direct style reference,
 * - `refused`: a context is present but invalid, stale or unbound.
 */
export type WordBodyTabContextState =
  | { state: 'none' }
  | { state: 'bound'; context: WordBodyTabContext }
  | { state: 'refused' }

/**
 * Validate and bind a style-display object's inherited body-tab context. The
 * context is honored ONLY when it is structurally valid AND bound to this
 * document (its `stylesChecksum` equals the trustworthy root `wordStyles`
 * checksum and its `paragraphStyleId` equals the paragraph's own direct style
 * reference). Anything else is `refused` — the renderer NEVER falls back to
 * inferring inherited stops from the style catalog. UI eligibility is not
 * source authority: the native compiler independently reproves the source.
 */
export function bindWordBodyTabContext(
  display: unknown,
  styleId: string | null,
  rootStylesChecksum: string | null | undefined
): WordBodyTabContextState {
  const candidate = display && typeof display === 'object' && !Array.isArray(display)
    ? (display as { bodyTabs?: unknown }).bodyTabs : undefined
  if (candidate === undefined) return { state: 'none' }
  if (!isWordBodyTabContext(candidate)) return { state: 'refused' }
  if (!rootStylesChecksum || candidate.stylesChecksum !== rootStylesChecksum) return { state: 'refused' }
  if (candidate.paragraphStyleId !== styleId) return { state: 'refused' }
  return { state: 'bound', context: candidate }
}

/** Bind one paragraph element's context from its rendered display metadata. */
export function resolveWordBodyTabContext(
  paragraph: Element,
  rootStylesChecksum: string | null | undefined
): WordBodyTabContextState {
  return bindWordBodyTabContext(parseStyleDisplayAttr(paragraph), paragraphStyleId(paragraph), rootStylesChecksum)
}

/**
 * Binding state of a paragraph's derived DEFAULT-tab-interval metadata:
 * - `none`: no `bodyTabDefaults` context is present (legacy explicit-only),
 * - `bound`: a structurally valid context whose interval/settings/styles pins
 *   and style id EXACTLY match the trustworthy root `wordBodyTabDefaults`
 *   summary, the trusted root styles checksum, and (when a styles part exists)
 *   a bound styles-only `bodyTabs` context,
 * - `refused`: a context is present but invalid, stale or unbound.
 */
export type WordBodyTabDefaultsState =
  | { state: 'none' }
  | { state: 'bound'; defaults: WordBodyTabDefaultContext }
  | { state: 'refused' }

/**
 * Validate and bind a style-display object's default-tab-interval context.
 *
 * The context is honored ONLY when it is structurally valid AND every pin
 * matches the trustworthy root `wordBodyTabDefaults` summary: interval,
 * settings checksum and styles checksum must be identical, the paragraph style
 * id must equal the paragraph's own direct style reference, and the styles
 * checksum must equal the trusted root styles checksum (a `null` styles
 * checksum is valid ONLY when the document has no styles part, i.e. the
 * trusted root styles checksum is `null`).
 *
 * When a styles part DOES exist the inherited custom stops cannot be inferred
 * from the style catalog: a BOUND styles-only `bodyTabs` context is required
 * (even when its inherited stop list is empty), so an absent, stale or unbound
 * `bodyTabs` context refuses the defaults. Anything else is `refused` — the
 * renderer never falls back to guessing Word's default interval. UI
 * eligibility is not source authority: the native compiler independently
 * reproves the source.
 */
export function bindWordBodyTabDefaults(
  display: unknown,
  styleId: string | null,
  rootStylesChecksum: string | null | undefined,
  rootDefaults: unknown,
  bodyTabsState?: WordBodyTabContextState
): WordBodyTabDefaultsState {
  const candidate = display && typeof display === 'object' && !Array.isArray(display)
    ? (display as { bodyTabDefaults?: unknown }).bodyTabDefaults : undefined
  if (candidate === undefined) return { state: 'none' }
  if (!isWordBodyTabDefaultContext(candidate)) return { state: 'refused' }
  if (!isWordBodyTabDefaults(rootDefaults)) return { state: 'refused' }
  const trustedStyles = rootStylesChecksum ?? null
  if (candidate.intervalTwips !== rootDefaults.intervalTwips) return { state: 'refused' }
  if (candidate.settingsChecksum !== rootDefaults.settingsChecksum) return { state: 'refused' }
  if (candidate.stylesChecksum !== rootDefaults.stylesChecksum) return { state: 'refused' }
  if (candidate.stylesChecksum !== trustedStyles) return { state: 'refused' }
  if (candidate.paragraphStyleId !== styleId) return { state: 'refused' }
  // With no captured styles part, a named style has no proven chain.
  if (trustedStyles === null && styleId !== null) return { state: 'refused' }
  if (trustedStyles !== null) {
    const bound = bodyTabsState ?? bindWordBodyTabContext(display, styleId, trustedStyles)
    if (bound.state !== 'bound') return { state: 'refused' }
  }
  return { state: 'bound', defaults: candidate }
}

/** Bind one paragraph element's default-tab context from its rendered display metadata. */
export function resolveWordBodyTabDefaults(
  paragraph: Element,
  rootStylesChecksum: string | null | undefined,
  rootTabDefaults: unknown
): WordBodyTabDefaultsState {
  return bindWordBodyTabDefaults(parseStyleDisplayAttr(paragraph), paragraphStyleId(paragraph),
    rootStylesChecksum, rootTabDefaults, resolveWordBodyTabContext(paragraph, rootStylesChecksum))
}

/**
 * Binding state of a paragraph's derived DECIMAL-alignment metadata:
 * - `none`: no `bodyTabDecimal` context is present (decimal stops refuse),
 * - `bound`: a structurally valid context whose `profileId`, `stylesChecksum`
 *   and `paragraphStyleId` EXACTLY match the trustworthy root
 *   `wordBodyTabDecimalProfile` (whose `profileId` matches its own
 *   platform/separator), the trusted root styles checksum, and the paragraph's
 *   own direct style reference — plus (when a styles part exists) a bound
 *   styles-only `bodyTabs` context,
 * - `refused`: a context is present but invalid, stale or unbound.
 */
export type WordBodyTabDecimalState =
  | { state: 'none' }
  | { state: 'bound'; profile: WordBodyTabDecimalProfile }
  | { state: 'refused' }

/**
 * Validate and bind a style-display object's decimal-alignment context.
 *
 * The context is honored ONLY when it is structurally valid AND every pin
 * matches the trustworthy root `wordBodyTabDecimalProfile`: the `profileId`
 * must equal the root profile's id (which itself must match its own
 * platform/separator via {@link wordBodyTabDecimalProfileId}), the
 * `stylesChecksum` must equal the trusted root styles checksum (a `null`
 * styles checksum is valid ONLY when the document has no styles part), and the
 * `paragraphStyleId` must equal the paragraph's own direct style reference.
 *
 * When a styles part DOES exist the inherited custom stops cannot be inferred
 * from the style catalog: a BOUND styles-only `bodyTabs` context is required
 * (even when its inherited stop list is empty), so an absent, stale or unbound
 * `bodyTabs` context refuses the decimal profile. Anything else is `refused` —
 * the renderer never infers a decimal profile from `Intl`, the platform or the
 * package `w:decimalSymbol`, and a non-Windows/unknown profile never binds. UI
 * eligibility is not source authority: the native compiler independently
 * reproves the actual captured source and current OS profile.
 */
export function bindWordBodyTabDecimal(
  display: unknown,
  styleId: string | null,
  rootStylesChecksum: string | null | undefined,
  rootDecimalProfile: unknown,
  bodyTabsState?: WordBodyTabContextState
): WordBodyTabDecimalState {
  const candidate = display && typeof display === 'object' && !Array.isArray(display)
    ? (display as { bodyTabDecimal?: unknown }).bodyTabDecimal : undefined
  if (candidate === undefined) return { state: 'none' }
  if (!isWordBodyTabDecimalContext(candidate)) return { state: 'refused' }
  if (!isWordBodyTabDecimalProfile(rootDecimalProfile)) return { state: 'refused' }
  const profile = rootDecimalProfile as WordBodyTabDecimalProfile
  // The root profile's own id must match its platform/separator: a forged or
  // inconsistent id can never bind.
  if (profile.profileId !== wordBodyTabDecimalProfileId(profile.platform, profile.separator)) {
    return { state: 'refused' }
  }
  if (candidate.profileId !== profile.profileId) return { state: 'refused' }
  const trustedStyles = rootStylesChecksum ?? null
  if (candidate.stylesChecksum !== trustedStyles) return { state: 'refused' }
  if (candidate.paragraphStyleId !== styleId) return { state: 'refused' }
  // With no captured styles part, a named style has no proven chain.
  if (trustedStyles === null && styleId !== null) return { state: 'refused' }
  if (trustedStyles !== null) {
    const bound = bodyTabsState ?? bindWordBodyTabContext(display, styleId, trustedStyles)
    if (bound.state !== 'bound') return { state: 'refused' }
  }
  return { state: 'bound', profile }
}

/** Bind one paragraph element's decimal context from its rendered display metadata. */
export function resolveWordBodyTabDecimal(
  paragraph: Element,
  rootStylesChecksum: string | null | undefined,
  rootDecimalProfile: unknown
): WordBodyTabDecimalState {
  return bindWordBodyTabDecimal(parseStyleDisplayAttr(paragraph), paragraphStyleId(paragraph),
    rootStylesChecksum, rootDecimalProfile, resolveWordBodyTabContext(paragraph, rootStylesChecksum))
}

/**
 * Resolve one paragraph's EFFECTIVE explicit tab format: the direct
 * `data-word-format` merged with the inherited stops of a BOUND context (see
 * {@link bindWordBodyTabContext}). A context that is present but invalid,
 * stale or unbound refuses instead of being ignored or inferred. Direct
 * unsupported kinds/leaders/duplicates also refuse (they never enter the
 * merge silently). A `decimal` stop — direct OR inherited — requires a BOUND
 * decimal profile ({@link bindWordBodyTabDecimal}); without one it refuses.
 * The canonical `wordParagraphFormat` attr is never mutated: the merge is
 * computed locally for this layout pass only.
 */
export function effectiveWordBodyTabParagraphFormat(
  paragraph: Element,
  rootStylesChecksum: string | null | undefined,
  rootTabDefaults?: unknown,
  rootDecimalProfile?: unknown
): { ok: true; format: WordParagraphFormat | null; defaults?: WordBodyTabDefaultContext; decimalProfile?: WordBodyTabDecimalProfile } |
  { ok: false; reason: WordBodyTabRefusalReason } {
  const parsed = parseFormatAttr(paragraph)
  if (parsed === 'invalid') return { ok: false, reason: 'unsupported-context' }
  const contextState = resolveWordBodyTabContext(paragraph, rootStylesChecksum)
  if (contextState.state === 'refused') return { ok: false, reason: 'unbound-context' }
  // A present-but-invalid/stale/unbound default-tab context refuses here too,
  // before any caller can fall back to legacy explicit-only behavior.
  const defaultsState = resolveWordBodyTabDefaults(paragraph, rootStylesChecksum, rootTabDefaults)
  if (defaultsState.state === 'refused') return { ok: false, reason: 'unbound-context' }
  // A present-but-invalid/stale/unbound decimal context likewise refuses here,
  // before the legacy atom exception or any legacy fallback.
  const decimalState = resolveWordBodyTabDecimal(paragraph, rootStylesChecksum, rootDecimalProfile)
  if (decimalState.state === 'refused') return { ok: false, reason: 'unbound-context' }
  const decimalBound = decimalState.state === 'bound'
  const direct = parsed as unknown as WordParagraphFormat | null
  if (direct?.tabs?.length) {
    if (direct.tabs.length > WORD_BODY_TAB_LIMITS.stops || direct.tabs.some(stop => !isWordBodyTabDefinition(stop)) ||
      new Set(direct.tabs.map(stop => stop.position)).size !== direct.tabs.length) return { ok: false, reason: 'unsupported-stop' }
    const targets = direct.tabs.filter(stop => stop.alignment !== 'clear')
    if (targets.length) {
      const directStops = resolveWordBodyTabStopSequence({ ...direct, tabs: targets },
        { decimal: decimalBound, bars: defaultsState.state === 'bound' })
      if (!directStops.ok) return { ok: false, reason: directStops.reason }
    }
  }
  const context = contextState.state === 'bound' ? contextState.context : null
  const format = effectiveWordBodyTabFormat(direct, context)
  if ((direct || context) && !format) return { ok: false, reason: 'unsupported-stop' }
  // A decimal stop from the merged set (an inherited stop, or one the shared
  // merge accepted) requires the bound decimal profile too.
  if (format?.tabs?.some(stop => stop.alignment === 'decimal') && !decimalBound) {
    return { ok: false, reason: 'unsupported-stop' }
  }
  if (format?.tabs?.some(stop => stop.alignment === 'bar') && defaultsState.state !== 'bound') {
    return { ok: false, reason: 'unsupported-stop' }
  }
  const result: { ok: true; format: WordParagraphFormat | null; defaults?: WordBodyTabDefaultContext; decimalProfile?: WordBodyTabDecimalProfile } =
    { ok: true, format }
  if (defaultsState.state === 'bound') result.defaults = defaultsState.defaults
  if (decimalState.state === 'bound') result.decimalProfile = decimalState.profile
  return result
}

/**
 * Static support gate for one paragraph element carrying tab spans. Returns
 * the refusal reason, or `null` when the paragraph is an ordinary supported
 * body paragraph. Stop validation itself is {@link wordBodyTabStopsPx}.
 *
 * `options.rootStylesChecksum` is the trustworthy root `wordStyles.checksum`
 * used to BIND a paragraph's inherited-stop context; a present-but-invalid,
 * stale or unbound context refuses (`unbound-context`) instead of being
 * inferred from the style catalog. `options.rootTabDefaults` is the
 * trustworthy root `wordBodyTabDefaults` summary; a present-but-invalid, stale
 * or unbound default-tab context refuses the same way. `options.rootDecimalProfile`
 * is the trustworthy root `wordBodyTabDecimalProfile`; a present-but-invalid,
 * stale or unbound decimal context refuses the same way.
 */
export function gateWordBodyTabParagraph(
  paragraph: Element,
  options: { rootStylesChecksum?: string | null; rootTabDefaults?: unknown; rootDecimalProfile?: unknown } = {}
): WordBodyTabRefusalReason | null {
  if (paragraph.tagName !== 'P') return 'unsupported-context'
  const refused = paragraph.getAttribute(WORD_BODY_TAB_REFUSED_ATTR) ??
    paragraph.querySelector(`[${WORD_BODY_TAB_REFUSED_ATTR}]`)?.getAttribute(WORD_BODY_TAB_REFUSED_ATTR)
  if (refused !== null && refused !== undefined) {
    return (WORD_BODY_TAB_REFUSAL_REASONS as readonly string[]).includes(refused)
      ? refused as WordBodyTabRefusalReason
      : 'unsupported-context'
  }
  if (paragraph.closest(WORD_BODY_TAB_BLOCKED_CONTEXT)) return 'unsupported-context'
  const format = parseFormatAttr(paragraph)
  if (format === 'invalid') return 'unsupported-context'
  if (format) {
    if (format.bidi === true) return 'bidi-unsupported'
    if ([format.left, format.right, format.firstLine, format.hanging].some(value => value !== undefined && value !== 0)) {
      return 'indents-unsupported'
    }
  }
  const direction = (paragraph.getAttribute('dir') ?? '').toLowerCase()
  if (direction === 'rtl' || direction === 'auto') return 'bidi-unsupported'
  const computed = paragraph.ownerDocument.defaultView?.getComputedStyle(paragraph)
  if (computed?.direction === 'rtl') return 'bidi-unsupported'
  const alignment = computed?.textAlign || (paragraph as HTMLElement).style?.textAlign
  if (alignment && alignment !== 'left' && alignment !== 'start') return 'unsupported-context'
  if (paragraph.querySelector('br[data-inline-page-break]')) return 'inline-page-break'
  if (paragraph.querySelector('img,footnote-reference,endnote-reference,[data-ooxml-note-ref],[data-word-object]')) {
    return 'unsupported-context'
  }
  if (resolveWordBodyTabContext(paragraph, options.rootStylesChecksum).state === 'refused') return 'unbound-context'
  if (resolveWordBodyTabDefaults(paragraph, options.rootStylesChecksum, options.rootTabDefaults).state === 'refused') {
    return 'unbound-context'
  }
  if (resolveWordBodyTabDecimal(paragraph, options.rootStylesChecksum, options.rootDecimalProfile).state === 'refused') {
    return 'unbound-context'
  }
  return null
}

/** The tab spans of one paragraph in document order (bounded). */
export function wordBodyTabSpans(paragraph: Element): HTMLElement[] {
  const spans = Array.from(paragraph.querySelectorAll(`span[${WORD_BODY_TAB_ATTR}="true"]`)) as HTMLElement[]
  if (spans.length > WORD_BODY_TAB_LIMITS.tabs) throw new Error('Word body tab budget exceeded')
  return spans
}

export type WordBodyTabMeasure =
  | {
    ok: true
    widthsPx: number[]
    stopsPx: number[]
    /**
     * Per-tab painted leader runs (index-aligned with `widthsPx`); only
     * present when at least one consumed stop carries a leader. Entries are
     * null for leaderless tabs and for exact-fit (zero-gap) led stops.
     */
    leaders?: Array<WordBodyTabLeaderRun | null>
  }
  | { ok: false; reason: 'out-of-stops' | 'decimal-field-unsupported' | 'measurement-unavailable' }

const numericPx = (value: string | null | undefined): number => {
  const parsed = Number.parseFloat(value ?? '')
  return Number.isFinite(parsed) ? parsed : 0
}

/** Display-only exact gap styling shared by the live decorations and the stamped print HTML. */
export function wordBodyTabSpanCss(widthPx: number): string {
  return `display:inline-block;white-space:pre;overflow:hidden;width:${wordBodyTabPx(widthPx)}px`
}

export const WORD_BODY_TAB_BAR_ATTR = 'data-word-body-tab-bar'

/** Look at source-format metadata, not tab atoms: bars also exist on tab-free paragraphs. */
export function hasWordBodyTabBars(format: unknown, display: unknown): boolean {
  const record = format as { tabs?: Array<{ alignment?: string }> } | null
  const inherited = display as { bodyTabs?: { inheritedStops?: Array<{ alignment?: string }> } } | null
  return [record?.tabs, inherited?.bodyTabs?.inheritedStops].some(stops =>
    Array.isArray(stops) && stops.some(stop => stop?.alignment === 'bar'))
}

export function wordBodyTabHtmlNeedsLayout(html: string): boolean {
  return html.includes(WORD_BODY_TAB_ATTR) ||
    (html.includes('bar') && (html.includes('data-word-format') || html.includes('data-word-style-display')))
}

const barParagraph = (element: Element): boolean =>
  ['data-word-format', 'data-word-style-display'].some(attr =>
    /"alignment"\s*:\s*"bar"/.test(element.getAttribute(attr) ?? ''))

export interface WordBodyTabBarGeometry { positionPx: number; heightPx: number }

/** Nonempty, single-line physical geometry. Temporary widths never enter the model/history. */
export function measureWordBodyTabBars(
  paragraph: HTMLElement, barsPx: readonly number[], contentWidthPx: number, widthsPx?: readonly number[]
): WordBodyTabBarGeometry[] | null {
  if (!barsPx.length) return []
  if (!Number.isFinite(contentWidthPx) || contentWidthPx <= 0 ||
    widthsPx?.some(width => !Number.isFinite(width) || width < 0)) return null
  if (paragraph.ownerDocument.fonts?.status === 'loading' ||
    paragraph.querySelector('br:not(.ProseMirror-trailingBreak),img,sup,sub,[data-word-object]')) return null
  const spans = wordBodyTabSpans(paragraph)
  if (widthsPx && widthsPx.length !== spans.length) return null
  const saved = spans.map(span => span.getAttribute('style'))
  try {
    if (widthsPx) spans.forEach((span, index) => {
      span.style.width = `${wordBodyTabPx(widthsPx[index])}px`
      span.style.display = 'inline-block'
      span.style.whiteSpace = 'pre'
      span.style.overflow = 'hidden'
    })
    const style = paragraph.ownerDocument.defaultView?.getComputedStyle(paragraph)
    if (!style || [style.paddingLeft, style.paddingRight, style.paddingTop, style.paddingBottom,
      style.borderLeftWidth, style.borderRightWidth, style.borderTopWidth, style.borderBottomWidth]
      .some(value => numericPx(value) !== 0)) return null
    const box = paragraph.getBoundingClientRect()
    const logicalWidth = numericPx(style.width) || contentWidthPx
    const scale = box.width / logicalWidth
    const width = Math.min(logicalWidth, contentWidthPx)
    if (!(scale > 0) || !Number.isFinite(scale) || !(box.height > 0) ||
      barsPx.some(position => !Number.isFinite(position) || position <= 0 || position + 1 > width)) return null
    let top = -Infinity, bottom = Infinity, text = false
    const walker = paragraph.ownerDocument.createTreeWalker(paragraph, 4 /* SHOW_TEXT */)
    while (walker.nextNode()) {
      const node = walker.currentNode
      if (!(node.textContent ?? '').trim() ||
        node.parentElement?.closest(`span[${WORD_BODY_TAB_ATTR}], [${WORD_BODY_TAB_BAR_ATTR}]`)) continue
      const range = paragraph.ownerDocument.createRange()
      range.selectNodeContents(node)
      for (const rect of Array.from(range.getClientRects())) {
        if (!(rect.width > 0 && rect.height > 0)) continue
        if (rect.left < box.left - 0.75 * scale || rect.right > box.left + width * scale + 0.75 * scale) return null
        top = Math.max(top, rect.top)
        bottom = Math.min(bottom, rect.bottom)
        text = true
      }
    }
    if (!text || bottom - top <= 0.5 * scale) return null
    return barsPx.map(positionPx => ({ positionPx, heightPx: box.height / scale }))
  } finally {
    spans.forEach((span, index) => {
      if (saved[index] === null) span.removeAttribute('style')
      else span.setAttribute('style', saved[index]!)
    })
  }
}

export function wordBodyTabBarCss(bar: WordBodyTabBarGeometry): string {
  return `position:absolute;left:${wordBodyTabPx(bar.positionPx)}px;top:0;width:1px;` +
    `height:${wordBodyTabPx(bar.heightPx)}px;background:currentColor;pointer-events:none;user-select:none`
}

/**
 * Gap styling for a tab whose consumed stop carries a painted leader: the
 * span becomes the positioning context for the clipped leader run (the live
 * CSS pseudo-element or the stamped print run element).
 *
 * The gap keeps its fixed width and its `overflow: hidden` — the span's
 * external baseline IS the bottom margin edge, which is what the measured
 * leader baseline offset is derived from — and a POSITIVE measured ink
 * allowance (`_` ink sits below the baseline) grows the clip box (the
 * padding box) DOWNWARD by exactly that allowance. The negative
 * `margin-bottom` keeps the span's MARGIN box — its line-box contribution
 * and therefore the paragraph's line height, baseline and pagination —
 * exactly unchanged, so the glyph's real ink paints instead of being cut
 * without moving the glyph off its correct baseline.
 */
export function wordBodyTabLeaderSpanCss(widthPx: number, inkDescentPx = 0): string {
  const allowance = inkAllowancePx(inkDescentPx)
  return `${wordBodyTabSpanCss(widthPx)};position:relative` + (allowance === null ? ''
    : `;padding-bottom:${allowance}px;margin-bottom:-${allowance}px`)
}

/**
 * An external 2d canvas context carrying one tab span's computed font, used
 * for glyph metrics (the live ProseMirror DOM is never probed or mutated for
 * this). Returns `null` when the view, a usable font shorthand or the canvas
 * is unavailable, so callers refuse instead of faking metrics with a guessed
 * font.
 */
const leaderGlyphContext = (
  span: HTMLElement
): { context: CanvasRenderingContext2D; style: CSSStyleDeclaration; font: string } | null => {
  const view = span.ownerDocument?.defaultView
  if (!view) return null
  let style: CSSStyleDeclaration
  try {
    style = view.getComputedStyle(span)
  } catch {
    return null
  }
  // A usable font string is required: a guessed default would fake metrics.
  const font = style.font && /\d/.test(style.font) ? style.font
    : style.fontSize && style.fontFamily
      ? `${style.fontStyle || 'normal'} ${style.fontWeight || 'normal'} ${style.fontSize} ${style.fontFamily}`
      : null
  if (!font) return null
  let context: CanvasRenderingContext2D | null = null
  try {
    const canvas = span.ownerDocument.createElement('canvas')
    context = typeof canvas.getContext === 'function' ? canvas.getContext('2d') : null
  } catch {
    return null
  }
  if (!context) return null
  return { context, style, font }
}

/**
 * Measure the advance width of ONE leader glyph with the actual loaded
 * font of THAT tab span's supported marks (the span's computed font), using
 * an external canvas context — the live ProseMirror DOM is never probed or
 * mutated for this. `leader` selects the measured glyph (`.` / `-` / `_` /
 * U+00B7); it defaults to `dot` for legacy callers. Returns `null` when
 * the leader kind is unknown, or the font or the glyph metric cannot be
 * resolved honestly (no canvas, unresolved font shorthand, nonpositive or
 * non-finite advance): callers refuse instead of faking a leader.
 */
export function measureWordBodyTabLeaderAdvance(span: HTMLElement, leader: WordBodyTabLeader = 'dot'): number | null {
  const glyph = WORD_BODY_TAB_LEADER_GLYPHS[leader]
  if (!glyph) return null
  const metrics = leaderGlyphContext(span)
  if (!metrics) return null
  const { context, style, font } = metrics
  try {
    context.font = font
    if (style.letterSpacing && style.letterSpacing !== 'normal') {
      (context as unknown as { letterSpacing?: string }).letterSpacing = style.letterSpacing
    }
    const width = context.measureText(glyph).width
    return Number.isFinite(width) && width > 0 ? width : null
  } catch {
    return null
  }
}

/**
 * Measure how far ONE leader glyph's REAL ink descends below the text
 * baseline, in CSS px, with THAT tab span's computed font — the value that
 * decides whether the gap's clip box must grow downward (`_` ink sits below
 * the baseline; `.` / `-` / U+00B7 ink does not). The glyph's ink extent is
 * read from the external canvas context's own `actualBoundingBoxDescent`;
 * the period's metrics are NEVER assumed for another glyph. Fail-closed:
 *
 * - a kind whose ink can sit below the baseline
 *   ({@link WORD_BODY_TAB_LEADERS_REQUIRING_INK_EXTENT}) returns `null` — an
 *   honest refusal the caller turns into `measurement-unavailable` — when the
 *   ink extent cannot be established at all (no view, no canvas, no
 *   `actualBoundingBoxDescent`, a throwing `measureText`, a non-finite
 *   descent) or when the metric is outside its own bounded domain (a
 *   non-positive/non-finite font size, or a descent LARGER than the span's
 *   own font size, which no honest clip allowance could cover),
 * - the contractually above-baseline glyphs (`.`, `-`, U+00B7) return `0`
 *   for an unavailable metric — their legacy clip stays byte-for-byte — and
 *   otherwise follow the same rules,
 * - `0` when the measured ink does not descend below the baseline (the
 *   legacy clip stays byte-for-byte),
 * - a bounded positive allowance (`ceil(descent)` plus the documented
 *   sub-pixel safety, capped at the span's own font size only because the
 *   descent itself fits inside that domain) when the ink really does descend,
 * - `null` when the leader kind is unknown (an honest refusal; the caller
 *   already refuses unknown kinds before measuring).
 */
export function measureWordBodyTabLeaderInkDescent(span: HTMLElement, leader: WordBodyTabLeader = 'dot'): number | null {
  const glyph = WORD_BODY_TAB_LEADER_GLYPHS[leader]
  if (!glyph) return null
  // Above-baseline glyphs cannot be invisibly clipped by a missing metric.
  const requiresInkExtent = WORD_BODY_TAB_LEADERS_REQUIRING_INK_EXTENT.includes(leader)
  const unavailable = (): number | null => requiresInkExtent ? null : 0
  const metrics = leaderGlyphContext(span)
  if (!metrics) return unavailable()
  const { context, style, font } = metrics
  let descent: number
  try {
    context.font = font
    const text = context.measureText(glyph) as TextMetrics | undefined
    const measured = text?.actualBoundingBoxDescent
    if (typeof measured !== 'number') return unavailable()
    descent = measured
  } catch {
    return unavailable()
  }
  if (!Number.isFinite(descent)) return unavailable()
  if (!(descent > 0)) return 0
  // A descending glyph's allowance is only honest inside the span's own
  // bounded font-size domain: an unmeasurable font size, or an ink extent
  // larger than the font itself, refuses instead of being silently capped.
  const fontSize = numericPx(style.fontSize)
  if (!(fontSize > 0) || descent > fontSize) return null
  const allowance = Math.ceil(descent) + WORD_BODY_TAB_LEADER_INK_SAFETY_PX
  return Math.min(allowance, Math.ceil(fontSize))
}

/**
 * Measure the baseline geometry of a leader run for THAT tab span's
 * loaded font: the distance in CSS px from the run's text baseline down to
 * the bottom of its line box. Uses an EXTERNAL hidden probe (never the live
 * ProseMirror DOM): an inline-block carrying one glyph OF THE CHOSEN LEADER
 * (`leader`, default `dot` for legacy callers — different glyphs can sit
 * on different baselines in fallback fonts) plus a zero-width, zero-height
 * inline-block marker (whose top sits exactly on the baseline), with the tab
 * span's computed font, line-height and letter spacing. The probe is removed
 * synchronously in `finally`.
 *
 * The tab span is a fixed-width `overflow:hidden` inline-block, so its
 * external baseline IS its bottom border edge; shifting the run's `top` down
 * by this offset lands the dot baseline exactly on the neighboring text
 * baseline without touching the outer gap's height, baseline, width or
 * overflow. The result is normalized through the EXTERNAL probe's own known
 * width, not the tab's potentially different page/ancestor scale.
 * Returns `null` (honest refusal, never an invented constant descent)
 * when fonts are loading, the font is unresolved, or the probe geometry is
 * unusable (zero/non-finite boxes).
 */
export function measureWordBodyTabLeaderBaseline(span: HTMLElement, leader: WordBodyTabLeader = 'dot'): number | null {
  const glyph = WORD_BODY_TAB_LEADER_GLYPHS[leader]
  if (!glyph) return null
  const doc = span.ownerDocument
  const view = doc?.defaultView
  if (!view || !doc.body) return null
  const fonts = doc.fonts as { status?: string } | undefined
  if (fonts?.status === 'loading') return null
  let style: CSSStyleDeclaration
  try {
    style = view.getComputedStyle(span)
  } catch {
    return null
  }
  const font = style.font && /\d/.test(style.font) ? style.font
    : style.fontSize && style.fontFamily
      ? `${style.fontStyle || 'normal'} ${style.fontWeight || 'normal'} ${style.fontSize} ${style.fontFamily}`
      : null
  if (!font) return null
  const probe = doc.createElement('span')
  probe.setAttribute('aria-hidden', 'true')
  probe.style.cssText =
    'position:absolute;left:-100000px;top:0;visibility:hidden;white-space:pre;' +
    'display:inline-block;width:100px;margin:0;padding:0;border:0;' +
    `font:${font};line-height:${style.lineHeight || 'normal'};` +
    (style.letterSpacing ? `letter-spacing:${style.letterSpacing};` : '') +
    (style.fontFeatureSettings ? `font-feature-settings:${style.fontFeatureSettings};` : '') +
    (style.fontVariationSettings ? `font-variation-settings:${style.fontVariationSettings};` : '')
  const glyphSpan = doc.createElement('span')
  glyphSpan.textContent = glyph
  const marker = doc.createElement('span')
  marker.style.cssText = 'display:inline-block;width:0;height:0;overflow:hidden'
  probe.appendChild(glyphSpan)
  probe.appendChild(marker)
  doc.body.appendChild(probe)
  try {
    const probeRect = probe.getBoundingClientRect()
    const markerRect = marker.getBoundingClientRect()
    if (fonts?.status === 'loading' || !(probeRect.height > 0) || !(probeRect.width > 0) ||
      !Number.isFinite(probeRect.width) || !Number.isFinite(probeRect.bottom) || !Number.isFinite(markerRect.top)) {
      return null
    }
    // The body probe is outside the page's transform. Only its own viewport
    // scale can normalize its geometry, including body-level CSS zoom.
    const scale = probeRect.width / 100
    const offset = (probeRect.bottom - markerRect.top) / scale
    return Number.isFinite(offset) && offset >= 0 ? offset : null
  } catch {
    return null
  } finally {
    probe.remove()
  }
}

/**
 * Geometry of the segment following a tab (up to the next tab span or the
 * paragraph end), read from a live DOM Range. `singleLine` is proven only
 * when every client rect shares one line with the tab span itself; wrapped
 * or ambiguous geometry is reported so the caller can refuse.
 */
function wordBodyTabSegmentLine(
  paragraph: HTMLElement,
  span: HTMLElement,
  nextSpan: HTMLElement | null,
  spanRect: DOMRect,
  scale: number,
  wholeParagraph = false
): { ok: true; widthPx: number } | { ok: false } {
  const doc = paragraph.ownerDocument
  if (typeof doc.createRange !== 'function') return { ok: false }
  let range: Range
  try {
    range = doc.createRange()
    if (wholeParagraph) range.selectNodeContents(paragraph)
    else {
      range.setStartAfter(span)
      if (nextSpan) range.setEndBefore(nextSpan)
      else range.setEnd(paragraph, paragraph.childNodes.length)
    }
  } catch {
    return { ok: false }
  }
  return wordBodyTabRangeBand(range, spanRect, scale)
}

/**
 * Measure one live Range's width while proving it shares a SINGLE vertical
 * band with the tab span (the same proof the segment-measured stops use):
 * every visible client rect must overlap the span's band by more than the
 * forward epsilon, otherwise the geometry is wrapped/ambiguous and the caller
 * refuses. Non-finite bounds or a throwing range also refuse; an EMPTY range
 * (no text, no rects) is a proven zero width.
 */
function wordBodyTabRangeBand(
  range: Range,
  spanRect: DOMRect,
  scale: number
): { ok: true; widthPx: number } | { ok: false } {
  let bounds: DOMRect
  let rects: DOMRect[]
  let hasText: boolean
  try {
    bounds = range.getBoundingClientRect()
    rects = Array.from(range.getClientRects())
    hasText = range.toString().length > 0
  } catch {
    return { ok: false }
  } finally {
    range.detach?.()
  }
  const visible = rects.filter(rect => rect.width > 0 || rect.height > 0)
  if (!visible.length) return hasText ? { ok: false } : { ok: true, widthPx: 0 }
  let top = spanRect.top, bottom = spanRect.bottom
  for (const rect of visible) {
    // Inline-block baselines and glyph boxes differ even on one line.
    // Require a common vertical band, not identical font/element bounds.
    top = Math.max(top, rect.top)
    bottom = Math.min(bottom, rect.bottom)
    if (!Number.isFinite(top) || !Number.isFinite(bottom) ||
      (bottom - top) / scale <= WORD_BODY_TAB_FORWARD_EPSILON_PX) {
      return { ok: false }
    }
  }
  if (!Number.isFinite(bounds.width)) return { ok: false }
  return { ok: true, widthPx: bounds.width / scale }
}

/**
 * Elements inside a decimal tab's following segment that make its plain-text
 * mapping ambiguous or unmodeled: replaced objects, hard breaks, note
 * references, captured Word objects, inline page breaks and super/subscript
 * runs (whose baseline differs from the tab's). Their presence refuses the
 * decimal field instead of measuring a guessed range.
 */
const WORD_BODY_TAB_DECIMAL_BLOCKED_SEGMENT =
  'img,br,footnote-reference,endnote-reference,[data-ooxml-note-ref],[data-word-object],' +
  '[data-inline-page-break],sup,sub'

/** One following segment's concatenated plain text plus its text-node map. */
interface WordBodyTabSegmentText {
  text: string
  nodes: Array<{ node: Text; start: number }>
}

/**
 * Concatenate the plain text after a tab until `stop`, the next tab span,
 * across text nodes and known inline marks, WITHOUT
 * mutating the canonical DOM. Any blocked element (see
 * {@link WORD_BODY_TAB_DECIMAL_BLOCKED_SEGMENT}) aborts with `ok: false`.
 */
function collectWordBodyTabSegmentText(
  paragraph: HTMLElement,
  span: HTMLElement,
  stop: Node | null
): { ok: true; map: WordBodyTabSegmentText } | { ok: false } {
  const map: WordBodyTabSegmentText = { text: '', nodes: [] }
  if (!paragraph.contains(span) || (stop && !paragraph.contains(stop))) return { ok: false }
  // Canonical textStyle runs can wrap the tab itself. Leave its entire subtree
  // and continue through ancestor siblings, never outside the paragraph.
  const afterSubtree = (node: Node): Node | null => {
    let current: Node | null = node
    while (current && current !== paragraph) {
      if (current.nextSibling) return current.nextSibling
      current = current.parentNode
    }
    return null
  }
  let current = afterSubtree(span)
  while (current) {
    if (current === stop) return { ok: true, map }
    if (current.nodeType === 3) {
      map.nodes.push({ node: current as Text, start: map.text.length })
      map.text += current.nodeValue ?? ''
    } else if (current.nodeType === 1) {
      const element = current as HTMLElement
      if (element.matches(`span[${WORD_BODY_TAB_ATTR}="true"],${WORD_BODY_TAB_DECIMAL_BLOCKED_SEGMENT}`)) {
        return { ok: false }
      }
    }
    current = current.firstChild ?? afterSubtree(current)
  }
  return stop ? { ok: false } : { ok: true, map }
}

/**
 * Measure the HEAD width of a decimal tab's following segment: the plain text
 * between the tab span and the ACTUAL decimal separator glyph, across text
 * nodes and known marks (the canonical DOM is never split and no padding/float
 * cell is inserted). Returns `null` (the caller refuses) when the field is not
 * a plain numeric field with exactly one separator of the verified kind, when
 * the separator cannot be located, or when the head range is wrapped/ambiguous.
 */
function measureWordBodyTabDecimalHead(
  paragraph: HTMLElement,
  span: HTMLElement,
  nextSpan: HTMLElement | null,
  spanRect: DOMRect,
  scale: number,
  separator: '.' | ','
): number | null {
  const collected = collectWordBodyTabSegmentText(paragraph, span, nextSpan)
  if (!collected.ok) return null
  const field = parseWordBodyTabDecimalField(collected.map.text, separator)
  if (!field.ok) return null
  const index = field.separatorIndex
  let target: { node: Text; offset: number } | null = null
  for (const entry of collected.map.nodes) {
    const length = (entry.node.nodeValue ?? '').length
    if (index >= entry.start && index < entry.start + length) {
      target = { node: entry.node, offset: index - entry.start }
      break
    }
  }
  if (!target) return null
  const doc = paragraph.ownerDocument
  if (typeof doc.createRange !== 'function') return null
  let range: Range
  try {
    range = doc.createRange()
    range.setStartAfter(span)
    range.setEnd(target.node, target.offset)
  } catch {
    return null
  }
  const measured = wordBodyTabRangeBand(range, spanRect, scale)
  return measured.ok ? measured.widthPx : null
}

/**
 * Measure the tabs of one supported paragraph against its RENDERED DOM. The
 * advance before each tab is the span's current left edge relative to the
 * paragraph's content origin; widths are applied sequentially so every later
 * tab measures the geometry its predecessors produce. Fonts must be loaded —
 * the advance is whatever the actual fonts render.
 *
 * With `alignment: 'right'` or `'center'` the advance of the segment
 * FOLLOWING each tab is measured from a live range (single-line geometry
 * proven, anything else refuses) so the segment's right edge (right) or the
 * center of its advance box (center) lands exactly on the explicit stop;
 * a segment that cannot fit a nonnegative gap at its first forward stop
 * (or whose right edge would overrun the content width) refuses
 * `out-of-stops` rather than skipping ahead.
 *
 * `options.stops` (from {@link resolveWordBodyTabStopSequence}) enables
 * PER-STOP mixed alignment: each tab resolves against the first strictly-
 * forward stop using that stop's own kind. An all-left sequence keeps the
 * legacy left-only measurement exactly (no segment reads); any right or
 * center stop switches the whole paragraph to single-line segment-measured
 * planning. When `stops` is omitted, the positional `stopsPx` plus uniform
 * `options.alignment` keep their original behavior (native harness callers).
 *
 * `contentWidthPx`/`originLeftPx` are injectable so the print path can hand
 * in the probe's geometry; both default to the paragraph's live box.
 * `leaderAdvancePx`, `leaderBaselineOffsetPx` and `leaderInkDescentPx` are
 * injectable glyph metrics; the ink descent is the below-baseline ink
 * allowance of the chosen glyph (see
 * {@link measureWordBodyTabLeaderInkDescent}), and an injected measure that
 * cannot report it refuses the paragraph (`measurement-unavailable`) exactly
 * like the other two metrics.
 *
 * `options.defaultIntervalPx` (from a BOUND default-tab context, see
 * {@link bindWordBodyTabDefaults}) activates the implicit default grid: a tab
 * with NO strictly-forward explicit stop advances to the next interval
 * multiple past the ACTUAL measured advance. Default targets are LEFT and
 * leaderless, never inherit the last custom stop's leader, and require the
 * same loaded-font single-line following-segment and whole-paragraph geometry
 * proof as right/center stops. Omitting it preserves the legacy explicit-only
 * behavior exactly (no interval is ever guessed).
 *
 * `options.decimalSeparator` (from a BOUND decimal profile, see
 * {@link bindWordBodyTabDecimal}) admits `decimal` stops: the ACTUAL decimal
 * separator glyph's LEFT edge lands on the stop, so the gap uses the measured
 * HEAD width before the separator (see {@link measureWordBodyTabDecimalHead}).
 * The following segment must be a plain numeric field with exactly one
 * separator of the verified kind; anything else refuses
 * (`decimal-field-unsupported`) instead of guessing the decimal point. Without
 * it, `decimal` stops refuse exactly like `bar`.
 */
export function measureWordBodyTabParagraph(
  paragraph: HTMLElement,
  stopsPx: readonly number[],
  options: { contentWidthPx?: number; originLeftPx?: number; alignment?: WordBodyTabAlignment; stops?: readonly WordBodyTabStop[]; defaultIntervalPx?: number; decimalSeparator?: '.' | ','; leaderAdvancePx?: (span: HTMLElement, leader?: WordBodyTabLeader) => number | null; leaderBaselineOffsetPx?: (span: HTMLElement, leader?: WordBodyTabLeader) => number | null; leaderInkDescentPx?: (span: HTMLElement, leader?: WordBodyTabLeader) => number | null } = {}
): WordBodyTabMeasure {
  if (paragraph.ownerDocument.fonts?.status === 'loading') return { ok: false, reason: 'measurement-unavailable' }
  let spans: HTMLElement[]
  try {
    spans = wordBodyTabSpans(paragraph)
  } catch {
    return { ok: false, reason: 'measurement-unavailable' }
  }
  if (!spans.length) return { ok: true, widthsPx: [], stopsPx: [] }
  if (spans.some(span => span.textContent !== '\t')) return { ok: false, reason: 'measurement-unavailable' }
  const style = paragraph.ownerDocument.defaultView?.getComputedStyle(paragraph) ?? null
  const rect = paragraph.getBoundingClientRect()
  const leftInset = numericPx(style?.borderLeftWidth) + numericPx(style?.paddingLeft)
  const insets = leftInset + numericPx(style?.borderRightWidth) + numericPx(style?.paddingRight)
  const cssWidth = numericPx(style?.width)
  const borderBoxWidth = cssWidth + (style?.boxSizing === 'border-box' ? 0 : insets)
  const scale = borderBoxWidth > 0 && rect.width > 0 ? rect.width / borderBoxWidth : 1
  if (options.originLeftPx === undefined && !(rect.width > 0)) return { ok: false, reason: 'measurement-unavailable' }
  let originLeft = options.originLeftPx
  if (originLeft === undefined) {
    // A collapsed range before the first inline child can have a zero rect
    // in Chromium. The proven unindented LTR content box is the real origin.
    originLeft = rect.left + leftInset * scale
  }
  let contentWidth = options.contentWidthPx
  if (contentWidth === undefined) {
    contentWidth = rect.width / scale - insets
  }
  if (!Number.isFinite(originLeft) || !Number.isFinite(contentWidth) || contentWidth <= 0) {
    return { ok: false, reason: 'measurement-unavailable' }
  }
  const widthsPx: number[] = []
  const stopsUsed: number[] = []
  const sequence = options.stops && options.stops.length ? options.stops : null
  const alignment = options.alignment ?? 'left'
  // An all-left sequence keeps the exact legacy left-only path; any right or
  // center stop (uniform or mixed) needs the single-line segment geometry.
  const mixed = sequence !== null && sequence.some(stop => stop.alignment !== 'left')
  const measuredStopsPx = sequence ? sequence.map(stop => stop.stopPx) : stopsPx
  // A bound default grid (positive interval) lets a tab with NO strictly-
  // forward custom stop advance to the next interval multiple past the ACTUAL
  // measured advance. Only that default path needs the segment/single-line
  // proof; a tab that still lands on an explicit stop keeps the legacy left
  // path (so a wrapped explicit-stop paragraph is not newly refused).
  const defaultIntervalPx = Number.isFinite(options.defaultIntervalPx) && (options.defaultIntervalPx as number) > 0
    ? options.defaultIntervalPx as number : undefined
  const defaultsActive = defaultIntervalPx !== undefined
  // A BOUND decimal profile (a verified `.`/`,` separator) admits decimal
  // stops; the following segment must be a plain numeric field.
  const decimalSeparator = options.decimalSeparator === '.' || options.decimalSeparator === ','
    ? options.decimalSeparator : undefined
  const sequenceStops: readonly WordBodyTabStop[] = sequence ?? measuredStopsPx.map(stopPx => ({ stopPx, alignment }))
  const segmentRequired = mixed || (!sequence && alignment !== 'left')
  // Led gaps are painted with a repeated-glyph run, which is only proven
  // for single-line paragraphs: require the same hard-break-free single-line
  // geometry proof the segment-measured stops already demand.
  const led = sequence !== null && sequence.some(stop => stop.leader !== undefined)
  const needsSingleLine = segmentRequired || led
  const reset = () => { for (const previous of spans) previous.style.cssText = '' }
  // Old display gaps can wrap an atom onto a new line and hide an exhausted
  // stop set. Measure from neutral spans, then apply prior gaps sequentially.
  for (const span of spans) span.style.cssText = wordBodyTabSpanCss(0)
  const proveSingleLine = (): boolean => !paragraph.querySelector('br') &&
    wordBodyTabSegmentLine(paragraph, spans[0], null, spans[0].getBoundingClientRect(), scale, true).ok
  if (needsSingleLine && !proveSingleLine()) {
    reset()
    return { ok: false, reason: 'measurement-unavailable' }
  }
  const leaderAdvance = options.leaderAdvancePx ?? measureWordBodyTabLeaderAdvance
  const leaderBaselineOffset = options.leaderBaselineOffsetPx ?? measureWordBodyTabLeaderBaseline
  const leaderInkDescent = options.leaderInkDescentPx ?? measureWordBodyTabLeaderInkDescent
  const leaders: Array<WordBodyTabLeaderRun | null> = []
  let leaderGlyphs = 0
  for (let index = 0; index < spans.length; index++) {
    const span = spans[index]
    const before = span.getBoundingClientRect()
    const advance = (before.left - originLeft) / scale
    let plan: { stopPx: number; widthPx: number; alignment: WordBodyTabAlignment } | null
    // Whether this tab's plan needs the following-segment/whole-paragraph proof.
    let segmentPlan = segmentRequired
    // The first strictly-forward custom stop decides whether this tab is a
    // decimal tab (its ACTUAL separator glyph must land on the stop).
    const forwardStop = sequenceStops.find(stop => Number.isFinite(stop.stopPx) &&
      stop.stopPx > advance + WORD_BODY_TAB_FORWARD_EPSILON_PX)
    const decimalTab = decimalSeparator !== undefined && forwardStop?.alignment === 'decimal'
    let decimalFieldRefused = false
    let headWidthPx: number | undefined
    if (segmentRequired) {
      const line = wordBodyTabSegmentLine(paragraph, span, spans[index + 1] ?? null, before, scale)
      if (!line.ok) {
        reset()
        return { ok: false, reason: 'measurement-unavailable' }
      }
      if (decimalTab) {
        const head = measureWordBodyTabDecimalHead(paragraph, span, spans[index + 1] ?? null, before, scale, decimalSeparator!)
        if (head === null) decimalFieldRefused = true
        else headWidthPx = head
      }
      const planned: { stopPx: number; widthPx: number; alignment?: WordBodyTabAlignment } | null = decimalFieldRefused
        ? null
        : defaultsActive
          ? planWordBodyTabWithDefaults(sequenceStops, advance, line.widthPx, contentWidth, defaultIntervalPx, headWidthPx)
          : mixed
            ? planWordBodyMixedTab(sequence, advance, line.widthPx, contentWidth, headWidthPx)
            : alignment === 'right'
              ? planWordBodyRightTab(measuredStopsPx, advance, line.widthPx, contentWidth)
              : alignment === 'center'
                ? planWordBodyCenterTab(measuredStopsPx, advance, line.widthPx, contentWidth)
                : planWordBodyDecimalTab(measuredStopsPx, advance, headWidthPx, line.widthPx, contentWidth)
      plan = planned ? { ...planned, alignment: planned.alignment ?? alignment } : null
    } else if (defaultsActive) {
      const forward = sequenceStops.some(stop => Number.isFinite(stop.stopPx) &&
        stop.stopPx > advance + WORD_BODY_TAB_FORWARD_EPSILON_PX)
      if (forward) {
        const planned = planWordBodyTab(measuredStopsPx, advance, contentWidth)
        plan = planned ? { ...planned, alignment: 'left' as const } : null
      } else {
        // The default path: prove the whole paragraph and following segment
        // stay on one line before an implicit target is used.
        if (!proveSingleLine()) {
          reset()
          return { ok: false, reason: 'measurement-unavailable' }
        }
        const line = wordBodyTabSegmentLine(paragraph, span, spans[index + 1] ?? null, before, scale)
        if (!line.ok) {
          reset()
          return { ok: false, reason: 'measurement-unavailable' }
        }
        const planned = planWordBodyTabWithDefaults(sequenceStops, advance, line.widthPx, contentWidth, defaultIntervalPx)
        plan = planned ? { ...planned, alignment: planned.alignment ?? 'left' } : null
        segmentPlan = true
      }
    } else {
      const planned = planWordBodyTab(measuredStopsPx, advance, contentWidth)
      plan = planned ? { ...planned, alignment: 'left' as const } : null
    }
    if (!plan) {
      // All-or-nothing per paragraph: never leave a partially planned tab run.
      reset()
      return { ok: false, reason: decimalFieldRefused ? 'decimal-field-unsupported' : 'out-of-stops' }
    }
    span.style.cssText = wordBodyTabSpanCss(plan.widthPx)
    const after = span.getBoundingClientRect()
    if (Math.abs(after.left - before.left) / scale > WORD_BODY_TAB_FORWARD_EPSILON_PX ||
      Math.abs(after.top - before.top) / scale > WORD_BODY_TAB_FORWARD_EPSILON_PX) {
      reset()
      return { ok: false, reason: 'measurement-unavailable' }
    }
    if (segmentPlan) {
      // Prove the stamped gap kept the following segment on one line and
      // landed per the CHOSEN stop's own alignment: segment start (left),
      // segment right edge (right), advance-box center (center) or the ACTUAL
      // decimal separator's left edge (decimal) on the explicit stop;
      // anything else refuses.
      const line = wordBodyTabSegmentLine(paragraph, span, spans[index + 1] ?? null, after, scale)
      if (!line.ok) {
        reset()
        return { ok: false, reason: 'measurement-unavailable' }
      }
      let landed: number
      if (plan.alignment === 'decimal') {
        if (decimalSeparator === undefined) {
          reset()
          return { ok: false, reason: 'measurement-unavailable' }
        }
        const head = measureWordBodyTabDecimalHead(paragraph, span, spans[index + 1] ?? null, after, scale, decimalSeparator)
        if (head === null) {
          reset()
          return { ok: false, reason: 'decimal-field-unsupported' }
        }
        landed = advance + plan.widthPx + head
      } else {
        landed = plan.alignment === 'right'
          ? advance + plan.widthPx + line.widthPx
          : plan.alignment === 'center'
            ? advance + plan.widthPx + line.widthPx / 2
            : advance + plan.widthPx
      }
      if (!wordBodyTabSegmentLine(paragraph, span, null, after, scale, true).ok ||
        Math.abs(landed - plan.stopPx) > WORD_BODY_TAB_FORWARD_EPSILON_PX) {
        reset()
        return { ok: false, reason: 'measurement-unavailable' }
      }
    }
    // The consumed stop's own leader paints the exact measured gap with a
    // bounded run of REAL glyph advances of THAT leader's glyph, measured
    // with THAT tab span's loaded font; the run is clipped to the gap by the
    // span's fixed width and overflow, never padded with arbitrary spaces,
    // and shifted down by the probed baseline offset so the leader glyph
    // baseline lands on the neighboring text baseline. An unmeasurable glyph
    // advance, baseline or below-baseline ink extent, or an exceeded glyph
    // budget, refuses the whole paragraph instead of faking a leader (or
    // inventing a constant descent).
    let leader: WordBodyTabLeaderRun | null = null
    const stopLeader = sequence?.find(stop => stop.stopPx === plan.stopPx)?.leader
    if (stopLeader !== undefined && plan.widthPx > WORD_BODY_TAB_FORWARD_EPSILON_PX) {
      if (stopLeader === 'heavy') {
        // A continuous rule uses the already-proven gap and its baseline;
        // it has no repeated glyphs or below-baseline ink to measure.
        // Tiny or unusable line boxes cannot contain the full 2px rule.
        const heightPx = span.getBoundingClientRect().height / scale
        if (!Number.isFinite(heightPx) || heightPx < 2) {
          reset()
          return { ok: false, reason: 'measurement-unavailable' }
        }
        leader = { kind: 'heavy', glyphs: 0, baselineOffsetPx: 0, inkDescentPx: 0 }
      } else {
        const advancePx = leaderAdvance(span, stopLeader)
        const baselineOffsetPx = leaderBaselineOffset(span, stopLeader)
        // How far THAT glyph's real ink descends below the baseline: the clip
        // box must grow by this much or a below-baseline stroke (`_`) is cut.
        const inkDescentPx = leaderInkDescent(span, stopLeader)
        if (advancePx === null || !Number.isFinite(advancePx) || advancePx <= 0 ||
          baselineOffsetPx === null || !Number.isFinite(baselineOffsetPx) || baselineOffsetPx < 0 ||
          inkDescentPx === null || !Number.isFinite(inkDescentPx) || inkDescentPx < 0) {
          reset()
          return { ok: false, reason: 'measurement-unavailable' }
        }
        const glyphs = Math.ceil(plan.widthPx / advancePx)
        leaderGlyphs += glyphs
        if (leaderGlyphs > WORD_BODY_TAB_LIMITS.leaderGlyphs) {
          reset()
          return { ok: false, reason: 'measurement-unavailable' }
        }
        leader = { kind: stopLeader, glyphs, baselineOffsetPx, inkDescentPx }
      }
    }
    leaders.push(leader)
    widthsPx.push(plan.widthPx)
    stopsUsed.push(plan.stopPx)
  }
  return leaders.some(entry => entry !== null)
    ? { ok: true, widthsPx, stopsPx: stopsUsed, leaders }
    : { ok: true, widthsPx, stopsPx: stopsUsed }
}

export interface WordBodyTabHtmlOptions {
  /** The section's content-box width in CSS px (print flow width). */
  contentWidthPx: number
  /** The document that hosts the measurement probe (defaults to the global document). */
  document?: Document
  /** Injectable measurement (tests); defaults to {@link measureWordBodyTabParagraph}. */
  measure?: typeof measureWordBodyTabParagraph
  /**
   * Trustworthy root `wordStyles.checksum` (the captured styles part hash the
   * section HTML was derived from). Inherited-stop contexts bind to it; an
   * absent or mismatched checksum refuses (`unbound-context`). Never read from
   * the serialized paragraph context itself.
   */
  rootStylesChecksum?: string | null
  /**
   * Trustworthy root `wordBodyTabDefaults` summary. A paragraph's derived
   * `bodyTabDefaults` context binds to it (every pin exact, plus a bound
   * styles-only `bodyTabs` context when a styles part exists); an absent or
   * mismatched summary refuses (`unbound-context`). Never read from the
   * serialized paragraph context itself.
   */
  rootTabDefaults?: WordBodyTabDefaults | null
  /**
   * Trustworthy root `wordBodyTabDecimalProfile` (the verified host decimal
   * separator the section HTML was derived against). A paragraph's derived
   * `bodyTabDecimal` context binds to it (every pin exact, plus a bound
   * styles-only `bodyTabs` context when a styles part exists); an absent or
   * mismatched profile refuses (`unbound-context`) and every `decimal` stop
   * refuses. Never read from the serialized paragraph context itself.
   */
  rootDecimalProfile?: WordBodyTabDecimalProfile | null
}

export interface WordBodyTabHtmlResult {
  html: string
  /** Paragraphs whose tabs received measured widths. */
  applied: number
  /** Refusal reasons, one entry per refused paragraph (deduplication is the caller's). */
  refused: WordBodyTabRefusalReason[]
}

const markRefused = (paragraph: Element, spans: readonly HTMLElement[], reason: WordBodyTabRefusalReason): void => {
  paragraph.setAttribute(WORD_BODY_TAB_REFUSED_ATTR, reason)
  for (const span of spans) span.setAttribute(WORD_BODY_TAB_REFUSED_ATTR, reason)
}

/**
 * Resolve every body tab in one section's derived HTML copy: supported
 * paragraphs get their exact measured tab widths stamped as inline styles
 * (plus `data-word-body-tab-width`/`-stop` provenance), refused paragraphs
 * keep their tab spans marked `data-word-body-tab-refused` so the caller can
 * raise a fatal warning. Canonical editor HTML is never mutated.
 */
export function applyWordBodyTabsInHtml(html: string, options: WordBodyTabHtmlOptions): WordBodyTabHtmlResult {
  if (typeof html !== 'string' || !Number.isFinite(options.contentWidthPx) || options.contentWidthPx <= 0) {
    throw new Error('Invalid body tab layout input')
  }
  if (!wordBodyTabHtmlNeedsLayout(html)) return { html, applied: 0, refused: [] }
  const doc = new DOMParser().parseFromString(`<body>${html}</body>`, 'text/html')
  for (const rule of Array.from(doc.querySelectorAll(`[${WORD_BODY_TAB_BAR_ATTR}]`))) rule.remove()
  const measureDoc = options.document ?? (typeof document !== 'undefined' ? document : null)
  const measure = options.measure ?? measureWordBodyTabParagraph
  const paragraphs: Element[] = []
  const seen = new Set<Element>()
  for (const span of Array.from(doc.querySelectorAll(`span[${WORD_BODY_TAB_ATTR}="true"]`))) {
    const paragraph = span.closest('p,h1,h2,h3,h4,h5,h6,li,td,th,div')
    if (paragraph && !seen.has(paragraph)) {
      seen.add(paragraph)
      paragraphs.push(paragraph)
    }
  }
  for (const element of Array.from(doc.querySelectorAll('[data-word-format],[data-word-style-display]'))) {
    if (barParagraph(element) && !seen.has(element)) {
      seen.add(element)
      paragraphs.push(element)
    }
  }
  if (!paragraphs.length) return { html, applied: 0, refused: [] }
  const refused: WordBodyTabRefusalReason[] = []
  let applied = 0
  let probe: HTMLElement | null = null
  const fontsLoading = () => {
    const fonts = measureDoc?.fonts as { status?: string } | undefined
    return fonts?.status === 'loading'
  }
  paragraphs.slice(0, WORD_BODY_TAB_LIMITS.paragraphs).forEach((paragraph, index) => {
    if (index >= WORD_BODY_TAB_LIMITS.paragraphs) return
    const spans = Array.from(paragraph.querySelectorAll(`span[${WORD_BODY_TAB_ATTR}="true"]`)) as HTMLElement[]
    if (spans.length > WORD_BODY_TAB_LIMITS.tabs) {
      markRefused(paragraph, spans, 'unsupported-context')
      refused.push('unsupported-context')
      return
    }
    const gated = gateWordBodyTabParagraph(paragraph, {
      rootStylesChecksum: options.rootStylesChecksum ?? null, rootTabDefaults: options.rootTabDefaults ?? null,
      rootDecimalProfile: options.rootDecimalProfile ?? null
    })
    if (gated !== null) {
      markRefused(paragraph, spans, gated)
      refused.push(gated)
      return
    }
    // Effective stops = direct `data-word-format` merged with a BOUND
    // style-inherited context. An invalid/stale/unbound context refuses here
    // (never inferred from the style catalog).
    const effective = effectiveWordBodyTabParagraphFormat(paragraph, options.rootStylesChecksum ?? null,
      options.rootTabDefaults ?? null, options.rootDecimalProfile ?? null)
    if (!effective.ok) {
      markRefused(paragraph, spans, effective.reason)
      refused.push(effective.reason)
      return
    }
    const defaultsBound = effective.defaults !== undefined
    const decimalBound = effective.decimalProfile !== undefined
    const resolved = resolveWordBodyTabStopSequence(effective.format, { decimal: decimalBound, bars: defaultsBound })
    // With a bound default context an empty custom stop set is legal: the tab
    // may advance to the implicit default grid. Every other resolver refusal
    // still refuses (a cleared target is never treated as a default stop).
    if (!resolved.ok && !(defaultsBound && resolved.reason === 'no-explicit-stops')) {
      markRefused(paragraph, spans, resolved.reason)
      refused.push(resolved.reason)
      return
    }
    const stops = resolved.ok ? resolved : { stops: [] as WordBodyTabStop[], stopsPx: [] as number[], alignment: null }
    const defaultIntervalPx = defaultsBound
      ? effective.defaults!.intervalTwips / WORD_BODY_TAB_TWIPS_PER_PX : undefined
    if (!measureDoc || !probeFriendly(measureDoc) || fontsLoading()) {
      markRefused(paragraph, spans, 'measurement-unavailable')
      refused.push('measurement-unavailable')
      return
    }
    if (!probe) {
      probe = measureDoc.createElement('div')
      probe.setAttribute('aria-hidden', 'true')
      probe.style.cssText =
        `position:absolute;left:-100000px;top:0;visibility:hidden;box-sizing:border-box;` +
        `width:${wordBodyTabPx(options.contentWidthPx)}px;margin:0;padding:0;border:0;${DOCUMENT_PRINT_TEXT_STYLE}`
      measureDoc.body.appendChild(probe)
    }
    const clone = paragraph.cloneNode(true) as HTMLElement
    probe.appendChild(clone)
    const measured = measure(clone, stops.stopsPx, {
      contentWidthPx: options.contentWidthPx,
      // Uniform sets keep the legacy alignment discriminator for callers and
      // injected measures that predate per-stop kinds; mixed sets plan per stop.
      ...(stops.alignment ? { alignment: stops.alignment } : {}),
      stops: stops.stops,
      ...(defaultIntervalPx !== undefined ? { defaultIntervalPx } : {}),
      ...(decimalBound ? { decimalSeparator: effective.decimalProfile!.separator } : {})
    })
    const bars = measured.ok && resolved.ok && resolved.barsPx?.length
      ? measureWordBodyTabBars(clone, resolved.barsPx, options.contentWidthPx, measured.widthsPx) : []
    if (!measured.ok || bars === null) {
      const reason = measured.ok ? 'measurement-unavailable' : measured.reason
      markRefused(paragraph, spans, reason)
      refused.push(reason)
    } else {
      spans.forEach((span, spanIndex) => {
        const leader = measured.leaders?.[spanIndex] ?? null
        span.setAttribute('style', leader
          ? wordBodyTabLeaderSpanCss(measured.widthsPx[spanIndex], leader.inkDescentPx)
          : wordBodyTabSpanCss(measured.widthsPx[spanIndex]))
        span.setAttribute(WORD_BODY_TAB_WIDTH_ATTR, wordBodyTabPx(measured.widthsPx[spanIndex]))
        span.setAttribute(WORD_BODY_TAB_STOP_ATTR, wordBodyTabPx(measured.stopsPx[spanIndex]))
        if (leader) {
          // Derived/display-only leader metadata plus the bounded, clipped glyph
          // run; the canonical `\t` text stays first and untouched, and the
          // run carries fully inline styling (including the probed baseline
          // offset and the measured below-baseline ink allowance) so no print
          // stylesheet is needed.
          span.setAttribute(WORD_BODY_TAB_LEADER_ATTR, leader.kind)
          span.setAttribute(WORD_BODY_TAB_LEADER_GLYPHS_ATTR, String(leader.glyphs))
          span.setAttribute(WORD_BODY_TAB_LEADER_BASELINE_ATTR, wordBodyTabPx(leader.baselineOffsetPx))
          if (leader.inkDescentPx > 0) {
            span.setAttribute(WORD_BODY_TAB_LEADER_INK_ATTR, wordBodyTabPx(leader.inkDescentPx))
          }
          const run = span.ownerDocument.createElement('span')
          run.setAttribute(WORD_BODY_TAB_LEADER_RUN_ATTR, 'true')
          run.setAttribute('style', wordBodyTabLeaderRunCss(leader.baselineOffsetPx, leader.inkDescentPx, leader.kind))
          run.textContent = WORD_BODY_TAB_LEADER_GLYPHS[leader.kind].repeat(leader.glyphs)
          span.appendChild(run)
        }
      })
      if (bars.length) {
        ;(paragraph as HTMLElement).style.position = 'relative'
        for (const bar of bars) {
          const rule = doc.createElement('span')
          rule.setAttribute(WORD_BODY_TAB_BAR_ATTR, wordBodyTabPx(bar.positionPx))
          rule.setAttribute('aria-hidden', 'true')
          rule.setAttribute('style', wordBodyTabBarCss(bar))
          paragraph.appendChild(rule)
        }
      }
      applied++
    }
    clone.remove()
  })
  if (paragraphs.length > WORD_BODY_TAB_LIMITS.paragraphs) {
    for (const paragraph of paragraphs.slice(WORD_BODY_TAB_LIMITS.paragraphs)) {
      const spans = Array.from(paragraph.querySelectorAll(`span[${WORD_BODY_TAB_ATTR}="true"]`)) as HTMLElement[]
      markRefused(paragraph, spans, 'measurement-unavailable')
      refused.push('measurement-unavailable')
    }
  }
  ;(probe as HTMLElement | null)?.remove()
  return { html: doc.body.innerHTML, applied, refused }
}

function probeFriendly(doc: Document): boolean {
  return !!doc.body && typeof doc.createRange === 'function'
}

/**
 * Mark every tab of a block that ALSO carries an inline page break: the
 * combination is out of scope, so the tabs refuse before the break split
 * clones the block (the marker survives the clone). Returns the number of
 * paragraphs marked.
 */
export function markWordBodyTabInlineBreakConflicts(root: ParentNode): number {
  let marked = 0
  for (const br of Array.from(root.querySelectorAll('br[data-inline-page-break="true"]'))) {
    const paragraph = br.closest('p')
    if (!paragraph || (paragraph as Element).getAttribute(WORD_BODY_TAB_REFUSED_ATTR)) continue
    const spans = Array.from(paragraph.querySelectorAll(`span[${WORD_BODY_TAB_ATTR}="true"]`)) as HTMLElement[]
    if (!spans.length) continue
    markRefused(paragraph, spans, 'inline-page-break')
    marked++
  }
  return marked
}

/** Refuse every tab span in an HTML fragment (e.g. a multi-column section). */
export function refuseWordBodyTabsInHtml(html: string, reason: WordBodyTabRefusalReason): { html: string; refused: number } {
  if (!wordBodyTabHtmlNeedsLayout(html)) return { html, refused: 0 }
  const doc = new DOMParser().parseFromString(`<body>${html}</body>`, 'text/html')
  const spans = Array.from(doc.querySelectorAll(`span[${WORD_BODY_TAB_ATTR}="true"]`)) as HTMLElement[]
  for (const span of spans) {
    span.setAttribute(WORD_BODY_TAB_REFUSED_ATTR, reason)
    span.closest('p')?.setAttribute(WORD_BODY_TAB_REFUSED_ATTR, reason)
  }
  let bars = 0
  for (const element of Array.from(doc.querySelectorAll('[data-word-format],[data-word-style-display]'))) {
    if (!barParagraph(element)) continue
    element.setAttribute(WORD_BODY_TAB_REFUSED_ATTR, reason)
    if (!element.querySelector(`span[${WORD_BODY_TAB_ATTR}="true"]`)) bars++
  }
  return { html: doc.body.innerHTML, refused: spans.length + bars }
}
