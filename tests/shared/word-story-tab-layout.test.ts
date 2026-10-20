import { describe, expect, it } from 'vitest'
import {
  parseWordStoryTabBarsAttribute, parseWordStoryTabStopsAttribute, planWordStoryTabLayout,
  resolveWordStoryTabStops, verifyWordStoryTabGeometry, wordStoryTabBarsAttribute, wordStoryTabPx,
  wordStoryTabStopsAttribute, WORD_STORY_TAB_DEFAULT_INTERVAL_TWIPS, WORD_STORY_TAB_LIMITS,
  WORD_STORY_TAB_MIN_LEADER_FONT_PX,
  WORD_STORY_TAB_TWIPS_PER_PX, type MeasuredWordStoryTabLayout, type WordStoryTabSegment, type WordStoryTabStop
} from '../../src/shared/word-story-tab-layout'

const text = (value: string): WordStoryTabSegment => ({ text: value, textOnly: true })
const plan = (stops: WordStoryTabStop[], segments: WordStoryTabSegment[], leaderFontSizePx?: number,
  extra: { defaultTabStopTwips?: number; inheritedStops?: WordStoryTabStop[] } = {}) =>
  planWordStoryTabLayout({ stops, segments, ...(leaderFontSizePx === undefined ? {} : { leaderFontSizePx }), ...extra })
/** A measurement of `plan` as the isolated print surface would report it. */
const measured = (width: number, cells: MeasuredWordStoryTabLayout['cells'],
  spans: MeasuredWordStoryTabLayout['spans'], leaders: MeasuredWordStoryTabLayout['leaders'] = [],
  bars: MeasuredWordStoryTabLayout['bars'] = []):
  MeasuredWordStoryTabLayout => ({ width, cells, spans, leaders, bars })

describe('measured story tab layout', () => {
  it('converts modeled twips into deterministic CSS pixel intervals', () => {
    expect(WORD_STORY_TAB_TWIPS_PER_PX).toBe(15)
    expect(wordStoryTabPx(1440 / 15)).toBe('96')
    expect(wordStoryTabPx(1000 / 15)).toBe('66.6667')
    const layout = plan([{ position: 1440, alignment: 'left' }, { position: 4320, alignment: 'right' }],
      [text('A'), text('B'), text('C')])!
    expect(layout.stops).toEqual([{ position: 96, alignment: 'left' }, { position: 288, alignment: 'right' }])
    expect(layout.cells).toEqual([
      { start: 0, end: 96, items: [{ segment: 0, part: 'all', anchor: 'start', position: 0 }], leaderGlyphs: 0 },
      { start: 96, end: 288, leaderGlyphs: 0, items: [
        { segment: 1, part: 'all', anchor: 'start', position: 96 },
        { segment: 2, part: 'all', anchor: 'end', position: 288 }
      ] },
      { start: 288, end: null, items: [], leaderGlyphs: 0 }
    ])
    expect(wordStoryTabStopsAttribute(layout)).toBe('96:left,288:right')
    expect(parseWordStoryTabStopsAttribute(wordStoryTabStopsAttribute(layout))).toEqual(layout.stops)
  })

  it('carries no measured layout without tab characters and validates inert stops', () => {
    expect(plan([{ position: 720, alignment: 'left' }], [text('Plain')])).toBeNull()
    expect(plan([], [text('Plain')])).toBeNull()
    // A bar stop draws its rule even without a tab character, so it still
    // produces a measured layout: one interval, no consumed stops, one rule.
    const bar = plan([{ position: 720, alignment: 'bar' }], [text('Plain')])!
    expect(bar.stops).toEqual([])
    expect(bar.bars).toEqual([{ position: 48 }])
    expect(bar.cells).toEqual([{ start: 0, end: null, leaderGlyphs: 0, items: [
      { segment: 0, part: 'all', anchor: 'start', position: 0 }] }])
  })

  it('renders bar stops as rule positions that never consume a tab character', () => {
    // The bar at 720 twips draws a rule; the single tab character is consumed
    // by the 2880-twip right stop, not by the bar.
    const layout = plan([{ position: 720, alignment: 'bar' }, { position: 2880, alignment: 'right' }],
      [text('A'), text('B')])!
    expect(layout.bars).toEqual([{ position: 48 }])
    expect(layout.stops).toEqual([{ position: 192, alignment: 'right' }])
    expect(layout.cells).toHaveLength(2)
    expect(wordStoryTabBarsAttribute(layout.bars)).toBe('48')
    expect(parseWordStoryTabBarsAttribute('48,96')).toEqual([48, 96])
    expect(parseWordStoryTabBarsAttribute(null)).toEqual([])
    expect(() => parseWordStoryTabBarsAttribute('x')).toThrow(/Malformed Word story tab layout attributes/)
    expect(() => parseWordStoryTabBarsAttribute('-1')).toThrow(/Malformed Word story tab layout attributes/)
    // Two stops at the same position in one layer are ambiguous and refuse.
    expect(() => plan([{ position: 720, alignment: 'bar' }, { position: 720, alignment: 'left' } as WordStoryTabStop],
      [text('A'), text('B')])).toThrow(/Duplicate Word story tab stop position/)
    const shared = planWordStoryTabLayout({ stops: [{ position: 2880, alignment: 'right' }],
      inheritedStops: [{ position: 720, alignment: 'bar' }, { position: 2880, alignment: 'left' }],
      segments: [text('A'), text('B')] })
    expect(shared).not.toBeNull()
  })

  it('resolves cleared stops against the inherited stop set at exact twip positions', () => {
    // Layered resolution: the style declares three stops, the paragraph clears
    // one and redeclares another with a different alignment.
    const resolved = resolveWordStoryTabStops([
      [{ position: 720, alignment: 'left' }, { position: 2160, alignment: 'center' }, { position: 4320, alignment: 'right' }],
      [{ position: 2160, alignment: 'clear' }, { position: 4320, alignment: 'decimal', leader: 'dot' }]
    ])!
    expect(resolved).toEqual([{ position: 720, alignment: 'left' },
      { position: 4320, alignment: 'decimal', leader: 'dot' }])
    expect(resolveWordStoryTabStops([undefined, null])).toBeUndefined()
    expect(resolveWordStoryTabStops([[], [{ position: 720, alignment: 'clear' }]])).toEqual([])
    expect(() => resolveWordStoryTabStops([[{ position: 720, alignment: 'left' }, { position: 720, alignment: 'right' }]]))
      .toThrow(/Duplicate Word story tab stop position/)
    // The plan consumes the inherited set once the caller supplies it.
    const layout = plan([{ position: 2160, alignment: 'clear' }], [text('A'), text('B')], undefined,
      { inheritedStops: [{ position: 720, alignment: 'left' }, { position: 2160, alignment: 'right' }] })!
    expect(layout.stops).toEqual([{ position: 48, alignment: 'left' }])
    // A clear without the inherited set still refuses when tabs are consumed.
    expect(() => plan([{ position: 720, alignment: 'clear' }], [text('A'), text('B')]))
      .toThrow(/inherited stop set/)
  })

  it('advances past the modeled stops by the default tab interval', () => {
    expect(WORD_STORY_TAB_DEFAULT_INTERVAL_TWIPS).toBe(720)
    // No modeled stops: implicit left stops at every multiple of 48px (720 twips).
    const layout = plan([], [text('A'), text('B'), text('C')])!
    expect(layout.stops).toEqual([{ position: 48, alignment: 'left' }, { position: 96, alignment: 'left' }])
    expect(layout.defaultInterval).toBe(48)
    expect(layout.cells.map(cell => [cell.start, cell.end])).toEqual([[0, 48], [48, 96], [96, null]])
    // Past the last modeled stop, the next multiple of the interval rules.
    const mixed = plan([{ position: 2160, alignment: 'right' }], [text('A'), text('B'), text('C')], undefined,
      { defaultTabStopTwips: 1440 })!
    expect(mixed.stops).toEqual([{ position: 144, alignment: 'right' }, { position: 192, alignment: 'left' }])
    expect(mixed.defaultInterval).toBe(96)
    // An explicit modeled stop beyond the interval boundary wins first.
    const explicit = plan([{ position: 720, alignment: 'left' }, { position: 1440, alignment: 'left' }],
      [text('A'), text('B'), text('C'), text('D')])!
    expect(explicit.stops.map(stop => stop.position)).toEqual([48, 96, 144])
    // Implicit stops past the maximum modeled position refuse.
    expect(() => plan([{ position: 31680, alignment: 'left' }], [text('A'), text('B'), text('C')]))
      .toThrow(/beyond the maximum tab stop position/)
    // A malformed interval refuses instead of guessing.
    expect(() => plan([], [text('A'), text('B')], undefined, { defaultTabStopTwips: 0 }))
      .toThrow(/Invalid Word story default tab interval/)
    expect(() => plan([], [text('A'), text('B')], undefined, { defaultTabStopTwips: 7.5 }))
      .toThrow(/Invalid Word story default tab interval/)
  })

  it('places center stops on the interval edge and decimal stops around their separator', () => {
    const centered = plan([{ position: 1440, alignment: 'center' }], [text('A'), text('B')])!
    expect(centered.cells[0].items).toEqual([{ segment: 0, part: 'all', anchor: 'start', position: 0 },
      { segment: 1, part: 'all', anchor: 'center', position: 96 }])
    const decimal = plan([{ position: 1440, alignment: 'decimal' }], [text('Total'), text('1.25')])!
    expect(decimal.cells[0].items).toEqual([{ segment: 0, part: 'all', anchor: 'start', position: 0 },
      { segment: 1, part: 'head', anchor: 'decimal-head', position: 96, offset: 1 }])
    expect(decimal.cells[1].items).toEqual([{ segment: 1, part: 'tail', anchor: 'decimal-tail', position: 96, offset: 1 }])
    // A comma separator is the modeled separator too.
    expect(plan([{ position: 1440, alignment: 'decimal' }], [text('A'), text('1,5')])!.cells[0].items[1])
      .toMatchObject({ anchor: 'decimal-head', offset: 1 })
  })

  it('fills a leader into the gap on the correct side of its stop', () => {
    // A right stop's text ends at the stop, so the leader fills the interval
    // that ends there.
    const right = plan([{ position: 1440, alignment: 'right', leader: 'dot' }], [text('Total'), text('1')])!
    expect(right.cells[0].leader).toBe('dot')
    expect(right.cells[0].leaderGlyphs).toBe(Math.ceil(96 / 1.35))
    expect(right.cells[1].leader).toBeUndefined()
    // A left stop's text starts at the stop, so the leader fills the interval
    // that starts there (bounded by the next stop).
    const left = plan([{ position: 1440, alignment: 'left', leader: 'hyphen' },
      { position: 4320, alignment: 'left' }], [text('A'), text('B'), text('C')])!
    expect(left.cells[0].leader).toBeUndefined()
    expect(left.cells[1].leader).toBe('hyphen')
    expect(left.cells[1].leaderGlyphs).toBe(Math.ceil(192 / 1.35))
    expect(wordStoryTabStopsAttribute(left)).toBe('96:left:hyphen,288:left')
    expect(parseWordStoryTabStopsAttribute(wordStoryTabStopsAttribute(left))).toEqual(left.stops)
  })

  it('refuses every unmodeled or ambiguous tab construct', () => {
    const stops = [{ position: 1440, alignment: 'left' as const }]
    expect(() => plan(stops, [])).toThrow(/requires the paragraph segments/)
    expect(() => plan(stops, [{ text: 'A', textOnly: 'yes' } as never])).toThrow(/Invalid Word story tab segment/)
    expect(() => plan(stops, [{ text: 'A\tB', textOnly: true }])).toThrow(/Invalid Word story tab segment/)
    expect(() => plan([{ position: 1440, alignment: 'clear' }], [text('A'), text('B')]))
      .toThrow(/inherited stop set/)
    expect(() => plan([{ position: -1, alignment: 'left' }], [text('A'), text('B')]))
      .toThrow(/Unsupported Word story tab stop position/)
    expect(() => plan([{ position: 31681, alignment: 'left' }], [text('A'), text('B')]))
      .toThrow(/Unsupported Word story tab stop position/)
    expect(() => plan([{ position: 1440.5, alignment: 'left' }], [text('A'), text('B')]))
      .toThrow(/Unsupported Word story tab stop position/)
    expect(() => plan([{ position: 1440, alignment: 'justify' as never }], [text('A'), text('B')]))
      .toThrow(/Unsupported Word story tab stop alignment/)
    expect(() => plan([{ position: 1440, alignment: 'left', leader: 'wave' as never }], [text('A'), text('B')]))
      .toThrow(/Unsupported Word story tab leader/)
    expect(() => plan([{ position: 1440, alignment: 'left' }, { position: 1440, alignment: 'right' }],
      [text('A'), text('B'), text('C')])).toThrow(/Duplicate Word story tab stop position/)
    // A center stop's leader fills the interval that ends at the stop, up to
    // the centered text's start (the fit pass verifies the gap).
    const centered = plan([{ position: 1440, alignment: 'center', leader: 'dot' }], [text('A'), text('B')])!
    expect(centered.cells[0].leader).toBe('dot')
    expect(centered.cells[0].leaderGlyphs).toBe(Math.ceil(96 / 1.35))
    expect(centered.cells[0].items[1]).toMatchObject({ anchor: 'center', position: 96 })
    expect(() => plan([{ position: 1440, alignment: 'left', leader: 'dot' }], [text('A'), text('B')]))
      .toThrow(/without a bounded tab interval/)
    expect(() => plan([{ position: 1440, alignment: 'right', leader: 'dot' }], [text('A'), text('B')], 4))
      .toThrow(/require a resolved font size/)
    expect(() => plan([{ position: 1440, alignment: 'right', leader: 'dot' }], [text('A'), text('B')],
      WORD_STORY_TAB_MIN_LEADER_FONT_PX - 0.5)).toThrow(/require a resolved font size/)
    expect(() => plan([{ position: 1440, alignment: 'decimal' }], [text('A'), text('1.2.3')]))
      .toThrow(/exactly one decimal separator/)
    expect(() => plan([{ position: 1440, alignment: 'decimal' }], [text('A'), text('12')]))
      .toThrow(/exactly one decimal separator/)
    expect(() => plan([{ position: 1440, alignment: 'decimal' }], [text('A'), { text: '1.2', textOnly: false }]))
      .toThrow(/decimal tab alignment requires plain text/)
    // Bounded budgets refuse instead of emitting unbounded markup.
    const many = Array.from({ length: WORD_STORY_TAB_LIMITS.stops + 1 },
      (unused, index) => ({ position: 15 * (index + 1), alignment: 'left' as const }))
    expect(() => plan(many, [text('A'), text('B')])).toThrow(/Invalid Word story tab stops/)
    const longText = Array.from({ length: WORD_STORY_TAB_LIMITS.segments + 1 }, (unused, index) => text(`S${index}`))
    expect(() => plan(Array.from({ length: WORD_STORY_TAB_LIMITS.segments }, (unused, index) =>
      ({ position: 15 * (index + 1), alignment: 'left' as const })), longText)).toThrow(/tab segment budget exceeded/)
    const huge = plan(Array.from({ length: 32 }, (unused, index) =>
      ({ position: 31680 - index * 15, alignment: 'right' as const, leader: 'dot' as const })),
    Array.from({ length: 33 }, (unused, index) => text(`S${index}`)))
    expect(huge).not.toBeNull()
  })

  it('verifies the measured geometry of a supported layout', () => {
    verifyWordStoryTabGeometry(measured(400, [
      { start: 0, end: 96, left: 0, right: 96 },
      { start: 96, end: 192, left: 96, right: 192 },
      { start: 192, end: null, left: 192, right: 400 }
    ], [
      { anchor: 'start', position: 0, left: 0, right: 20 },
      { anchor: 'start', position: 96, left: 96, right: 110 },
      { anchor: 'end', position: 192, left: 170, right: 192 }
    ], [{ left: 110, right: 170 }]))
    verifyWordStoryTabGeometry(measured(400, [
      { start: 0, end: 96, left: 0, right: 96 },
      { start: 96, end: 192, left: 96, right: 192 }
    ], [
      { anchor: 'decimal-head', position: 96, left: 80, right: 96 },
      { anchor: 'decimal-tail', position: 96, left: 96, right: 140 },
      { anchor: 'center', position: 192, left: 182, right: 202 }
    ]))
    // A bar rule is a deterministic 1px rule centered on its stop.
    verifyWordStoryTabGeometry(measured(400, [
      { start: 0, end: null, left: 0, right: 400 }
    ], [
      { anchor: 'start', position: 0, left: 0, right: 40 }
    ], [], [{ position: 144, left: 144, right: 145 }]))
    // A multi-line wrapped tab span verifies both its overall anchor and each
    // wrapped line box within the paragraph bounds.
    const wrappedPlan = plan([{ position: 1440, alignment: 'left' }],
      [text('Short'), text('A long wrapped tab segment that spans multiple lines')])!
    expect(wrappedPlan.cells[0].wrappable).toBeUndefined()
    expect(wrappedPlan.cells[1].wrappable).toBe(true)
    expect(wrappedPlan.cells[1].items[0].wrappable).toBe(true)
    verifyWordStoryTabGeometry(measured(400, [
      { start: 0, end: 96, left: 0, right: 96 },
      { start: 96, end: null, left: 96, right: 400 }
    ], [
      { anchor: 'start', position: 0, left: 0, right: 32 },
      {
        anchor: 'start', position: 96, left: 96, right: 390,
        lines: [{ left: 96, right: 390 }, { left: 96, right: 260 }]
      }
    ]))
    expect(() => verifyWordStoryTabGeometry(measured(400, [
      { start: 0, end: 96, left: 0, right: 96 },
      { start: 96, end: null, left: 96, right: 400 }
    ], [
      { anchor: 'start', position: 0, left: 0, right: 32 },
      {
        anchor: 'start', position: 96, left: 96, right: 390,
        lines: [{ left: 102, right: 390 }, { left: 96, right: 260 }]
      }
    ]))).toThrow(/first line is not at its modeled tab stop/)
    expect(() => verifyWordStoryTabGeometry(measured(400, [
      { start: 0, end: 96, left: 0, right: 96 },
      { start: 96, end: null, left: 96, right: 400 }
    ], [
      { anchor: 'start', position: 0, left: 0, right: 32 },
      {
        anchor: 'start', position: 96, left: 96, right: 390,
        lines: [{ left: 96, right: 390 }, { left: 96, right: 410 }]
      }
    ]))).toThrow(/wrapped line is outside the paragraph bounds/)
  })

  it('refuses measured geometry that drifts, overflows or overlaps', () => {
    const cells = [
      { start: 0, end: 96, left: 0, right: 96 },
      { start: 96, end: 192, left: 96, right: 192 }
    ]
    const spans = [{ anchor: 'start' as const, position: 0, left: 0, right: 20 },
      { anchor: 'end' as const, position: 192, left: 170, right: 192 }]
    expect(() => verifyWordStoryTabGeometry(measured(0, cells, spans))).toThrow(/no measured paragraph width/)
    expect(() => verifyWordStoryTabGeometry(measured(Number.NaN, cells, spans))).toThrow(/no measured paragraph width/)
    expect(() => verifyWordStoryTabGeometry(measured(400, [], spans))).toThrow(/not verified for printing/)
    expect(() => verifyWordStoryTabGeometry(measured(400,
      [{ start: 0, end: 96, left: 4, right: 96 }], spans))).toThrow(/interval is not verified/)
    expect(() => verifyWordStoryTabGeometry(measured(400,
      [{ start: 0, end: 96, left: 0, right: 97 }, { start: 96, end: 192, left: 95, right: 192 }], spans)))
      .toThrow(/intervals overlap/)
    expect(() => verifyWordStoryTabGeometry(measured(400, cells,
      [{ anchor: 'start', position: 0, left: 2, right: 20 }]))).toThrow(/not at its modeled tab stop/)
    expect(() => verifyWordStoryTabGeometry(measured(400, cells,
      [{ anchor: 'end', position: 192, left: 170, right: 190 }]))).toThrow(/not at its modeled tab stop/)
    expect(() => verifyWordStoryTabGeometry(measured(400, cells,
      [{ anchor: 'center', position: 192, left: 160, right: 180 }]))).toThrow(/not at its modeled tab stop/)
    expect(() => verifyWordStoryTabGeometry(measured(200, cells,
      [{ anchor: 'start', position: 0, left: 0, right: 220 }]))).toThrow(/exceeds the paragraph width/)
    expect(() => verifyWordStoryTabGeometry(measured(400, cells, [
      { anchor: 'start', position: 0, left: 0, right: 102 },
      { anchor: 'end', position: 192, left: 99, right: 192 }
    ]))).toThrow(/overlaps the previous tab segment/)
    expect(() => verifyWordStoryTabGeometry(measured(400, cells, spans,
      [{ left: 10, right: 40 }]))).toThrow(/leader overlaps its tab segment/)
    expect(() => verifyWordStoryTabGeometry(measured(400, cells, spans,
      [{ left: 380, right: 420 }]))).toThrow(/leader exceeds the paragraph width/)
    expect(() => verifyWordStoryTabGeometry(measured(400, cells, spans, [],
      [{ position: 96, left: 90, right: 91 }]))).toThrow(/bar tab rule is not verified/)
    expect(() => verifyWordStoryTabGeometry(measured(400, cells, spans, [],
      [{ position: 96, left: 96, right: 110 }]))).toThrow(/bar tab rule is not verified/)
    expect(() => verifyWordStoryTabGeometry(measured(200, cells, spans, [],
      [{ position: 396, left: 396, right: 397 }]))).toThrow(/bar tab rule is not verified/)
    expect(() => verifyWordStoryTabGeometry(measured(400, cells,
      Array.from({ length: WORD_STORY_TAB_LIMITS.segments * 2 + 1 }, () =>
        ({ anchor: 'start' as const, position: 0, left: 0, right: 0 }))))).toThrow(/not verified for printing/)
  })

  it('parses only well formed stop attributes', () => {
    expect(parseWordStoryTabStopsAttribute(null)).toEqual([])
    expect(parseWordStoryTabStopsAttribute('')).toEqual([])
    expect(parseWordStoryTabStopsAttribute('96:left:hyphen')).toEqual([{ position: 96, alignment: 'left', leader: 'hyphen' }])
    expect(parseWordStoryTabStopsAttribute('96:left,288:right')).toHaveLength(2)
    for (const bad of ['96', 'x:left', '-1:left', '96:justify', '96:left:wave', '96:left:dot:extra',
      Array.from({ length: WORD_STORY_TAB_LIMITS.stops + 1 }, () => '96:left').join(',')]) {
      expect(() => parseWordStoryTabStopsAttribute(bad)).toThrow(/Malformed Word story tab layout attributes/)
    }
    expect(() => parseWordStoryTabStopsAttribute(`${(31680 / 15) + 1}:left`))
      .toThrow(/Malformed Word story tab layout attributes/)
  })
})
