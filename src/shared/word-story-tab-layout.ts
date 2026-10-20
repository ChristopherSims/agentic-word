/**
 * Measured story tab layout: bounded Word custom tab-stop geometry for
 * source-owned rich stories.
 *
 * The plan is derived from the captured paragraph's modeled stops
 * (`w:tabs` → `WordParagraphFormat['tabs']`) and the exact tab characters the
 * source runs carry, and it is expressed only with deterministic CSS
 * (fixed-px grid columns plus `flex`/`transform` placement), so the on-screen
 * preview, the isolated print measurement and the PDF all consume the *same*
 * geometry. Nothing here measures text: positions are exact stop offsets, and
 * the renderer's isolated fit pass verifies the resulting boxes with fonts and
 * images ready.
 *
 * Supported subset:
 * - `left`, `right`, `center` and `decimal` stops (twips → CSS px).
 * - `dot`, `hyphen`, `underscore` and `middleDot` leaders on `left`,
 *   `right`, `center` and `decimal` stops, where the leader box is exactly
 *   the gap between the preceding content and the tab text. The `middleDot`
 *   leader repeats the actual U+00B7 glyph; the isolated fit pass additionally
 *   measures its advance with the loaded fonts so coverage of the gap is
 *   proven, never assumed from a conservative estimate.
 * - `bar` stops as a deterministic 1px vertical rule at the modeled position;
 *   a bar stop never consumes a tab character.
 * - `clear` stops, resolved against the inherited stop set the caller supplies
 *   (`inheritedStops`) or across style layers (`resolveWordStoryTabStops`):
 *   a cleared stop removes the inherited stop at the exact twip position
 *   before the paragraph's own stops apply.
 * - Tabs beyond the modeled stops through Word's default tab interval
 *   (`defaultTabStopTwips`, the package `w:defaultTabStop` or the spec default
 *   720 twips): each overflow tab consumes an implicit left stop at the next
 *   multiple of the interval past the last modeled stop. The fit pass then
 *   refuses any text that would not actually fit those intervals, which is
 *   the genuinely text-dependent part Word measures and this renderer proves.
 *
 * Everything ambiguous refuses instead of being approximated: `clear` stops
 * without the inherited stop set, implicit stops beyond the maximum modeled
 * position and decimal alignment without exactly one separator in plain text.
 */

/** Twips per CSS pixel: 1 px = 1/96 in = 0.75 pt = 15 twips. */
export const WORD_STORY_TAB_TWIPS_PER_PX = 15
/** Word's spec default tab interval (`w:defaultTabStop` absent): 720 twips = 0.5 in. */
export const WORD_STORY_TAB_DEFAULT_INTERVAL_TWIPS = 720
/** Maximum modeled stop position (31680 twips) in CSS pixels. */
export const WORD_STORY_TAB_MAX_POSITION_PX = 31680 / WORD_STORY_TAB_TWIPS_PER_PX
/** Bounded budgets for one paragraph's tab layout. */
export const WORD_STORY_TAB_LIMITS = { stops: 64, tabs: 32, segments: 33, leaderGlyphs: 8192 } as const
/** Sub-pixel tolerance for measured tab geometry. */
export const WORD_STORY_TAB_GEOMETRY_TOLERANCE_PX = 1

export type WordStoryTabAlignment = 'left' | 'right' | 'center' | 'decimal'
export type WordStoryTabLeader = 'dot' | 'hyphen' | 'underscore' | 'middleDot'

/** A modeled tab stop, exactly the `WordParagraphFormat['tabs']` element shape. */
export interface WordStoryTabStop {
  position: number
  alignment: WordStoryTabAlignment | 'bar' | 'clear'
  leader?: 'none' | WordStoryTabLeader
}

/** The glyph a leader repeats; the run is clipped to the exact gap. */
export const WORD_STORY_TAB_LEADER_GLYPHS: Record<WordStoryTabLeader, string> = {
  dot: '.', hyphen: '-', underscore: '_', middleDot: '\u00B7'
}

/**
 * Conservative lower bound for the advance width of one leader glyph in CSS
 * pixels: a period is about a quarter em, an underscore about half, so this
 * stays below every modeled font size. The emitted run therefore always
 * covers the widest gap a bounded stop position can produce, and
 * `overflow:hidden` clips the surplus without ever affecting the geometry.
 * For the `middleDot` glyph (U+00B7) the isolated fit pass additionally
 * measures the real advance with the loaded fonts and refuses below this
 * bound, so a Unicode glyph never silently under-covers its gap.
 */
export const MIN_LEADER_GLYPH_ADVANCE_PX = 1.35

/**
 * A leader run only provably covers its gap when the glyph advance is at
 * least `MIN_LEADER_GLYPH_ADVANCE_PX`, so a resolved font size below this
 * (a period would be narrower) refuses instead of leaving a visible gap.
 */
export const WORD_STORY_TAB_MIN_LEADER_FONT_PX = 8

/** One tab-separated piece of a paragraph: plain text plus whether it is pure text. */
export interface WordStoryTabSegment {
  text: string
  /** False when the segment carries a field or image, which decimal alignment cannot split. */
  textOnly: boolean
}

export interface WordStoryTabItem {
  /** 0-based tab segment index. */
  segment: number
  part: 'all' | 'head' | 'tail'
  anchor: 'start' | 'end' | 'center' | 'decimal-head' | 'decimal-tail'
  /** Anchor position in CSS px relative to the paragraph's left content edge. */
  position: number
  /** Decimal separator offset within the segment text (`head`/`tail` parts only). */
  offset?: number
  /** True when the segment text can soft-wrap across multiple lines inside its interval. */
  wrappable?: boolean
}

export interface WordStoryTabCell {
  /** Interval start in CSS px relative to the paragraph's left content edge. */
  start: number
  /** Interval end in CSS px, or null for the open-ended final interval. */
  end: number | null
  /** Placement order inside the interval: head, leader, tail. */
  items: WordStoryTabItem[]
  leader?: WordStoryTabLeader
  /** Exact leader glyph repetitions (0 when the interval carries no leader). */
  leaderGlyphs: number
  /** True when any placement in this interval may soft-wrap onto multiple visual lines. */
  wrappable?: boolean
}

export interface WordStoryTabLayout {
  /** Consumed stops in ascending order (px), exactly one per tab character. */
  stops: Array<{ position: number; alignment: WordStoryTabAlignment; leader?: WordStoryTabLeader }>
  /**
   * Modeled bar stops (px, ascending): each renders as a vertical rule at the
   * exact position and never consumes a tab character.
   */
  bars: Array<{ position: number }>
  /** The default tab interval in px when implicit stops were consumed (provenance). */
  defaultInterval?: number
  cells: WordStoryTabCell[]
}

/** Bounded CSS pixel text for tab geometry (deterministic, no float noise). */
export const wordStoryTabPx = (value: number): string => String(Number(value.toFixed(4)))

interface NormalizedStop {
  position: number
  alignment: WordStoryTabAlignment | 'bar' | 'clear'
  leader?: WordStoryTabLeader
}

/** Validate a modeled stop in the twips domain (no unit conversion). */
function validateStop(stop: WordStoryTabStop): void {
  if (!stop || typeof stop !== 'object' || Array.isArray(stop)) throw new Error('Invalid Word story tab stop')
  if (!Number.isInteger(stop.position) || stop.position < 0 || stop.position > 31680) {
    throw new Error('Unsupported Word story tab stop position')
  }
  if (!['left', 'right', 'center', 'decimal', 'bar', 'clear'].includes(String(stop.alignment))) {
    throw new Error('Unsupported Word story tab stop alignment')
  }
  const leader = stop.leader
  if (leader !== undefined && !['none', 'dot', 'hyphen', 'underscore', 'middleDot'].includes(String(leader))) {
    throw new Error('Unsupported Word story tab leader')
  }
}

function normalizeStop(stop: WordStoryTabStop): NormalizedStop {
  validateStop(stop)
  return {
    position: stop.position / WORD_STORY_TAB_TWIPS_PER_PX, alignment: stop.alignment,
    ...(stop.leader && stop.leader !== 'none' ? { leader: stop.leader } : {})
  }
}

/**
 * Resolve layered tab stops with Word's `clear` semantics: layers apply from
 * the lowest precedence (table conditional region, paragraph style chain) to
 * the highest (direct paragraph formatting); a `clear` stop removes the
 * inherited stop at the exact twip position and any later layer may redeclare
 * that position. Returns `undefined` when no layer declared any `w:tabs`.
 */
export function resolveWordStoryTabStops(
  layers: ReadonlyArray<ReadonlyArray<WordStoryTabStop> | null | undefined>
): WordStoryTabStop[] | undefined {
  if (!Array.isArray(layers)) throw new Error('Invalid Word story tab stop layers')
  let declared = false
  const byPosition = new Map<number, WordStoryTabStop>()
  for (const layer of layers) {
    if (layer == null) continue
    if (!Array.isArray(layer) || layer.length > WORD_STORY_TAB_LIMITS.stops) {
      throw new Error('Invalid Word story tab stops')
    }
    declared = true
    const seen = new Set<number>()
    for (const stop of layer) {
      validateStop(stop)
      if (seen.has(stop.position)) throw new Error('Duplicate Word story tab stop position')
      seen.add(stop.position)
      if (stop.alignment === 'clear') byPosition.delete(stop.position)
      else {
        byPosition.set(stop.position, { position: stop.position, alignment: stop.alignment,
          ...(stop.leader && stop.leader !== 'none' ? { leader: stop.leader } : {}) })
      }
    }
  }
  if (!declared) return undefined
  return Array.from(byPosition.values()).sort((left, right) => left.position - right.position)
}

/** Whether a tab segment's plain text can soft-wrap across visual lines. */
function isWrappableTabText(text: string): boolean {
  return /\s/.test(text) || text.length > 16
}

/** The single decimal separator offset of a segment, or a refusal. */
function decimalOffset(text: string): number {
  const dots = text.split('.').length - 1
  const commas = text.split(',').length - 1
  if (dots + commas !== 1) {
    throw new Error('Word story decimal tab alignment requires exactly one decimal separator')
  }
  return dots ? text.indexOf('.') : text.indexOf(',')
}

/**
 * Plan the measured tab layout of one paragraph. Returns `null` when the
 * paragraph carries no tab character (its stops are validated but inert).
 * Every unsupported or ambiguous construct throws.
 */
export function planWordStoryTabLayout(input: {
  stops: ReadonlyArray<WordStoryTabStop>
  segments: ReadonlyArray<WordStoryTabSegment>
  /** Resolved run font size of the paragraph, when the caller knows it. */
  leaderFontSizePx?: number
  /**
   * Word's default tab interval in twips (`w:defaultTabStop` from
   * `word/settings.xml`); the spec default 720 twips applies when omitted.
   * Consumed once the paragraph's tabs advance past the modeled stops.
   */
  defaultTabStopTwips?: number
  /**
   * The inherited stop set (style chain, already in document order) a `clear`
   * stop resolves against. Without it, a `clear` stop on a paragraph that
   * carries tab characters refuses instead of guessing the inherited set.
   */
  inheritedStops?: ReadonlyArray<WordStoryTabStop>
}): WordStoryTabLayout | null {
  if (!input || typeof input !== 'object' || !Array.isArray(input.segments) || !input.segments.length) {
    throw new Error('Word story tab layout requires the paragraph segments')
  }
  if (!Array.isArray(input.stops) || input.stops.length > WORD_STORY_TAB_LIMITS.stops) {
    throw new Error('Invalid Word story tab stops')
  }
  input.stops.forEach(validateStop)
  const segments = input.segments
  if (segments.length > WORD_STORY_TAB_LIMITS.segments) throw new Error('Word story tab segment budget exceeded')
  for (const segment of segments) {
    if (!segment || typeof segment !== 'object' || typeof segment.text !== 'string' ||
      typeof segment.textOnly !== 'boolean' || segment.text.includes('\t')) {
      throw new Error('Invalid Word story tab segment')
    }
  }
  const tabs = segments.length - 1
  const cleared = input.stops.some(stop => stop.alignment === 'clear')
  let effectiveTwips: WordStoryTabStop[]
  if (cleared) {
    if (input.inheritedStops === undefined) {
      // A cleared stop cancels an inherited stop, which the modeled format
      // does not carry on its own; without a tab character it can never
      // affect the layout, so an inert clear is still validated and kept.
      if (tabs) throw new Error('Cleared Word story tab stop requires the inherited stop set')
      effectiveTwips = input.stops.filter(stop => stop.alignment !== 'clear')
    } else {
      effectiveTwips = resolveWordStoryTabStops([input.inheritedStops, input.stops]) ?? []
    }
  } else {
    effectiveTwips = resolveWordStoryTabStops([input.stops]) ?? []
  }
  const normalized = effectiveTwips.map(normalizeStop)
  const bars = normalized.filter(stop => stop.alignment === 'bar')
    .map(stop => ({ position: stop.position }))
  const consumed = normalized.filter((stop): stop is NormalizedStop & { alignment: WordStoryTabAlignment } =>
    stop.alignment !== 'bar' && stop.alignment !== 'clear')
  // resolveWordStoryTabStops upserts by position, so duplicates inside the
  // effective set are impossible; a bar rule drawn through a consumed stop is
  // genuinely ambiguous and refuses.
  if (bars.some(bar => consumed.some(stop => stop.position === bar.position))) {
    throw new Error('Word story bar tab stop shares a modeled stop position')
  }
  if (!tabs) {
    const wrappable = isWrappableTabText(segments[0].text)
    return bars.length ? { stops: [], bars, cells: [{ start: 0, end: null, items: [
      { segment: 0, part: 'all', anchor: 'start', position: 0, ...(wrappable ? { wrappable: true } : {}) }
    ], leaderGlyphs: 0, ...(wrappable ? { wrappable: true } : {}) }] } : null
  }
  // Tabs beyond the modeled stops advance by Word's default tab interval:
  // each consumes an implicit left stop at the next multiple of the interval
  // strictly past the previous consumed stop. The fit pass refuses whatever
  // does not actually fit those intervals, so nothing is approximated.
  const used = consumed.slice(0, tabs)
  let defaultInterval: number | undefined
  if (tabs > consumed.length) {
    const twips = input.defaultTabStopTwips ?? WORD_STORY_TAB_DEFAULT_INTERVAL_TWIPS
    if (!Number.isInteger(twips) || twips < 1 || twips > 31680) {
      throw new Error('Invalid Word story default tab interval')
    }
    const interval = twips / WORD_STORY_TAB_TWIPS_PER_PX
    defaultInterval = interval
    let last = consumed.length ? consumed[consumed.length - 1].position : 0
    while (used.length < tabs) {
      last = (Math.floor(last / interval) + 1) * interval
      if (last > WORD_STORY_TAB_MAX_POSITION_PX) {
        throw new Error('Word story default tab interval advances beyond the maximum tab stop position')
      }
      used.push({ position: last, alignment: 'left' })
    }
  }
  if (used.some(stop => stop.position > WORD_STORY_TAB_MAX_POSITION_PX)) {
    throw new Error('Unsupported Word story tab stop position')
  }
  const cells: WordStoryTabCell[] = []
  for (let index = 0; index <= tabs; index++) {
    cells.push({ start: index === 0 ? 0 : used[index - 1].position, end: index < tabs ? used[index].position : null,
      items: [], leaderGlyphs: 0 })
  }
  const firstWrappable = isWrappableTabText(segments[0].text)
  cells[0].items.push({
    segment: 0, part: 'all', anchor: 'start', position: 0,
    ...(firstWrappable ? { wrappable: true } : {})
  })
  if (firstWrappable) cells[0].wrappable = true
  let leaderGlyphs = 0
  used.forEach((stop, stopIndex) => {
    const tab = stopIndex + 1
    const previous = cells[tab - 1]
    if (stop.leader) {
      if (input.leaderFontSizePx !== undefined && (!Number.isFinite(input.leaderFontSizePx) ||
        input.leaderFontSizePx < WORD_STORY_TAB_MIN_LEADER_FONT_PX)) {
        throw new Error('Word story tab leaders require a resolved font size')
      }
      // The leader fills the gap between this stop's text and the next stop:
      // the text of a right/decimal stop ends at the stop and a center stop's
      // text straddles it, so the gap is the interval that ends there (the
      // flex leader stops at the centered text's start, which the fit pass
      // verifies); the text of a left stop starts at the stop, so the gap is
      // the interval that starts there.
      const target = stop.alignment === 'left' ? cells[tab] : previous
      if (target.end === null) throw new Error('Word story tab leader without a bounded tab interval')
      const limit = target.end - target.start
      if (!(limit > 0)) throw new Error('Word story tab leader without a bounded tab interval')
      const glyphs = Math.ceil(limit / MIN_LEADER_GLYPH_ADVANCE_PX)
      leaderGlyphs += glyphs
      if (leaderGlyphs > WORD_STORY_TAB_LIMITS.leaderGlyphs) throw new Error('Word story tab leader budget exceeded')
      target.leader = stop.leader
      target.leaderGlyphs = glyphs
    }
    if (stop.alignment === 'left') {
      const wrappable = isWrappableTabText(segments[tab].text)
      cells[tab].items.push({
        segment: tab, part: 'all', anchor: 'start', position: stop.position,
        ...(wrappable ? { wrappable: true } : {})
      })
      if (wrappable) cells[tab].wrappable = true
      return
    }
    if (stop.alignment === 'right' || stop.alignment === 'center') {
      const wrappable = stop.alignment === 'right' && isWrappableTabText(segments[tab].text)
      previous.items.push({
        segment: tab, part: 'all', anchor: stop.alignment === 'right' ? 'end' : 'center',
        position: stop.position,
        ...(wrappable ? { wrappable: true } : {})
      })
      if (wrappable) previous.wrappable = true
      return
    }
    const segment = segments[tab]
    if (!segment.textOnly) throw new Error('Word story decimal tab alignment requires plain text')
    const separator = decimalOffset(segment.text)
    previous.items.push({ segment: tab, part: 'head', anchor: 'decimal-head', position: stop.position, offset: separator })
    cells[tab].items.push({ segment: tab, part: 'tail', anchor: 'decimal-tail', position: stop.position, offset: separator })
  })
  return {
    stops: used.map(stop => ({ position: stop.position, alignment: stop.alignment,
      ...(stop.leader ? { leader: stop.leader } : {}) })),
    bars,
    ...(defaultInterval === undefined ? {} : { defaultInterval }),
    // Every interval is kept, including an empty interior one: the rendered
    // grid tiles them by fixed widths, so dropping one would shift every later
    // stop instead of refusing.
    cells
  }
}

/**
 * The paragraph's declared stops as a bounded DOM attribute:
 * `<position>:<alignment>[:<leader>]` entries joined by `,` (positions in CSS
 * px relative to the paragraph's left content edge).
 */
export function wordStoryTabStopsAttribute(layout: WordStoryTabLayout): string {
  return layout.stops.map(stop => [wordStoryTabPx(stop.position), stop.alignment, stop.leader ?? ''].join(':')
    .replace(/:$/, '')).join(',')
}

/** Parse the bounded DOM attribute written by `wordStoryTabStopsAttribute`. */
export function parseWordStoryTabStopsAttribute(value: string | null): WordStoryTabLayout['stops'] {
  if (value === null || value === '') return []
  const entries = value.split(',')
  if (!entries.length || entries.length > WORD_STORY_TAB_LIMITS.stops) {
    throw new Error('Malformed Word story tab layout attributes')
  }
  return entries.map(entry => {
    const pieces = entry.split(':')
    if (pieces.length < 2 || pieces.length > 3) throw new Error('Malformed Word story tab layout attributes')
    const position = Number(pieces[0])
    if (!Number.isFinite(position) || position < 0 || position > WORD_STORY_TAB_MAX_POSITION_PX) {
      throw new Error('Malformed Word story tab layout attributes')
    }
    if (!['left', 'right', 'center', 'decimal'].includes(pieces[1])) {
      throw new Error('Malformed Word story tab layout attributes')
    }
    if (pieces.length === 3 && !['dot', 'hyphen', 'underscore', 'middleDot'].includes(pieces[2])) {
      throw new Error('Malformed Word story tab layout attributes')
    }
    return { position, alignment: pieces[1] as WordStoryTabAlignment,
      ...(pieces.length === 3 ? { leader: pieces[2] as WordStoryTabLeader } : {}) }
  })
}

/**
 * The layout's bar stop positions as a bounded DOM attribute: px positions
 * joined by `,` (paragraph's leading content edge relative).
 */
export function wordStoryTabBarsAttribute(bars: WordStoryTabLayout['bars']): string {
  return bars.map(bar => wordStoryTabPx(bar.position)).join(',')
}

/** Parse the bounded DOM attribute written by `wordStoryTabBarsAttribute`. */
export function parseWordStoryTabBarsAttribute(value: string | null): number[] {
  if (value === null || value === '') return []
  const entries = value.split(',')
  if (!entries.length || entries.length > WORD_STORY_TAB_LIMITS.stops) {
    throw new Error('Malformed Word story tab layout attributes')
  }
  return entries.map(entry => {
    const position = Number(entry)
    if (!Number.isFinite(position) || position < 0 || position > WORD_STORY_TAB_MAX_POSITION_PX) {
      throw new Error('Malformed Word story tab layout attributes')
    }
    return position
  })
}

/** A text placement as measured in the isolated print surface (px, paragraph-relative). */
export interface MeasuredWordStoryTabSpan {
  anchor: WordStoryTabItem['anchor']
  position: number
  left: number
  right: number
  /** Per-visual-line boxes when the tab segment soft-wraps across multiple lines. */
  lines?: ReadonlyArray<{ left: number; right: number }>
}

/** An interval box as measured in the isolated print surface (px, paragraph-relative). */
export interface MeasuredWordStoryTabCell {
  start: number
  end: number | null
  left: number
  right: number
}

export interface MeasuredWordStoryTabLayout {
  /** The paragraph's content width in px. */
  width: number
  cells: MeasuredWordStoryTabCell[]
  spans: MeasuredWordStoryTabSpan[]
  /** Leader boxes, paragraph-relative. */
  leaders: Array<{ left: number; right: number }>
  /** Bar rule boxes, paragraph-relative, with their declared stop positions. */
  bars: Array<{ position: number; left: number; right: number }>
}

const closeTo = (value: number, expected: number): boolean =>
  Math.abs(value - expected) <= WORD_STORY_TAB_GEOMETRY_TOLERANCE_PX

/**
 * Verify the measured tab geometry of one paragraph. This is the strict print
 * gate: every text placement must sit at its declared stop, every interval
 * must match its declared bounds, nothing may leave the paragraph's content
 * box and no two placements may overlap (which is what Word would avoid by
 * wrapping, a layout this renderer refuses to approximate).
 */
export function verifyWordStoryTabGeometry(measured: MeasuredWordStoryTabLayout): void {
  if (!measured || typeof measured !== 'object' || !Number.isFinite(measured.width) || measured.width <= 0) {
    throw new Error('Word story tab layout has no measured paragraph width')
  }
  const tolerance = WORD_STORY_TAB_GEOMETRY_TOLERANCE_PX
  if (!Array.isArray(measured.cells) || !measured.cells.length || measured.cells.length > WORD_STORY_TAB_LIMITS.segments ||
    !Array.isArray(measured.spans) || measured.spans.length > WORD_STORY_TAB_LIMITS.segments * 2 ||
    !Array.isArray(measured.leaders) || measured.leaders.length > WORD_STORY_TAB_LIMITS.segments ||
    !Array.isArray(measured.bars)) {
    throw new Error('Word story tab layout is not verified for printing')
  }
  measured.cells.forEach((cell, index) => {
    if (!closeTo(cell.left, cell.start) || cell.left < -tolerance || cell.right > measured.width + tolerance ||
      cell.right < cell.left - tolerance) {
      throw new Error('Word story tab interval is not verified for printing')
    }
    if (cell.end !== null && !closeTo(cell.right, cell.end)) {
      throw new Error('Word story tab interval is not verified for printing')
    }
    if (index > 0 && measured.cells[index - 1].right > cell.left + tolerance) {
      throw new Error('Word story tab intervals overlap')
    }
  })
  measured.spans.forEach((span, index) => {
    if (!Number.isFinite(span.left) || !Number.isFinite(span.right) || span.right < span.left - tolerance ||
      span.left < -tolerance || span.right > measured.width + tolerance) {
      throw new Error('Word story tab text exceeds the paragraph width')
    }
    const anchored = span.anchor === 'start' || span.anchor === 'decimal-tail' ? span.left
      : span.anchor === 'end' || span.anchor === 'decimal-head' ? span.right
        : (span.left + span.right) / 2
    if (!closeTo(anchored, span.position)) throw new Error('Word story tab text is not at its modeled tab stop')
    if (span.lines && span.lines.length > 0) {
      span.lines.forEach((line, lineIndex) => {
        if (!Number.isFinite(line.left) || !Number.isFinite(line.right) || line.right < line.left - tolerance ||
          line.left < -tolerance || line.right > measured.width + tolerance) {
          throw new Error('Word story tab wrapped line is outside the paragraph bounds')
        }
        if (lineIndex === 0 && (span.anchor === 'start' || span.anchor === 'decimal-tail') &&
          !closeTo(line.left, span.position)) {
          throw new Error('Word story tab text first line is not at its modeled tab stop')
        }
        if ((span.anchor === 'start' || span.anchor === 'decimal-tail') && line.left < span.position - tolerance) {
          throw new Error('Word story tab text is not at its modeled tab stop')
        }
        if ((span.anchor === 'end' || span.anchor === 'decimal-head') && line.right > span.position + tolerance) {
          throw new Error('Word story tab text is not at its modeled tab stop')
        }
      })
    }
    if (index > 0 && measured.spans[index - 1].right > span.left + tolerance) {
      throw new Error('Word story tab text overlaps the previous tab segment')
    }
  })
  for (const leader of measured.leaders) {
    if (!Number.isFinite(leader.left) || !Number.isFinite(leader.right) || leader.right < leader.left - tolerance ||
      leader.left < -tolerance || leader.right > measured.width + tolerance) {
      throw new Error('Word story tab leader exceeds the paragraph width')
    }
    for (const span of measured.spans) {
      if (leader.left < span.right - tolerance && span.left < leader.right - tolerance) {
        throw new Error('Word story tab leader overlaps its tab segment')
      }
    }
  }
  if (measured.bars.length > WORD_STORY_TAB_LIMITS.stops) {
    throw new Error('Word story tab layout is not verified for printing')
  }
  for (const bar of measured.bars) {
    // The rendered rule is a deterministic 1px-wide rule centered on the
    // modeled stop; a bar rule may legitimately cross text, so only its
    // position, width and bounds are verified.
    if (!Number.isFinite(bar.left) || !Number.isFinite(bar.right) || bar.right < bar.left ||
      bar.right - bar.left > 2 + tolerance ||
      !closeTo((bar.left + bar.right) / 2, bar.position) ||
      bar.left < -tolerance || bar.right > measured.width + tolerance) {
      throw new Error('Word story bar tab rule is not verified for printing')
    }
  }
}
