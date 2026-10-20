import { describe, expect, it } from 'vitest'
import {
  MIN_LEADER_GLYPH_ADVANCE_PX, parseWordStoryTabStopsAttribute, planWordStoryTabLayout,
  resolveWordStoryTabStops, verifyWordStoryTabGeometry, wordStoryTabStopsAttribute,
  WORD_STORY_TAB_LEADER_GLYPHS, WORD_STORY_TAB_LIMITS, WORD_STORY_TAB_MIN_LEADER_FONT_PX,
  type MeasuredWordStoryTabLayout, type WordStoryTabSegment, type WordStoryTabStop
} from '../../src/shared/word-story-tab-layout'

const text = (value: string): WordStoryTabSegment => ({ text: value, textOnly: true })
const plan = (stops: WordStoryTabStop[], segments: WordStoryTabSegment[], leaderFontSizePx?: number,
  extra: { defaultTabStopTwips?: number; inheritedStops?: WordStoryTabStop[] } = {}) =>
  planWordStoryTabLayout({ stops, segments, ...(leaderFontSizePx === undefined ? {} : { leaderFontSizePx }), ...extra })
const glyphs = (gapPx: number): number => Math.ceil(gapPx / MIN_LEADER_GLYPH_ADVANCE_PX)

describe('story middle-dot tab leader layout', () => {
  it('maps the middleDot leader to the actual U+00B7 glyph and keeps the other glyphs unchanged', () => {
    expect(WORD_STORY_TAB_LEADER_GLYPHS.middleDot).toBe('·')
    expect(WORD_STORY_TAB_LEADER_GLYPHS.middleDot.charCodeAt(0)).toBe(0xB7)
    expect(WORD_STORY_TAB_LEADER_GLYPHS).toEqual({ dot: '.', hyphen: '-', underscore: '_', middleDot: '·' })
  })

  it('fills the gap before a right-aligned stop with middle-dot glyphs', () => {
    const layout = plan([{ position: 1440, alignment: 'right', leader: 'middleDot' }], [text('Total'), text('1')])!
    expect(layout.stops).toEqual([{ position: 96, alignment: 'right', leader: 'middleDot' }])
    expect(layout.cells[0].leader).toBe('middleDot')
    expect(layout.cells[0].leaderGlyphs).toBe(glyphs(96))
    expect(layout.cells[1].leader).toBeUndefined()
  })

  it('fills the gap after a left-aligned stop with middle-dot glyphs', () => {
    const layout = plan([{ position: 1440, alignment: 'left', leader: 'middleDot' },
      { position: 4320, alignment: 'left' }], [text('A'), text('B'), text('C')])!
    expect(layout.cells[0].leader).toBeUndefined()
    expect(layout.cells[1].leader).toBe('middleDot')
    expect(layout.cells[1].leaderGlyphs).toBe(glyphs(192))
  })

  it('fills the gap up to a center-aligned stop with middle-dot glyphs', () => {
    const layout = plan([{ position: 1440, alignment: 'center', leader: 'middleDot' }], [text('A'), text('B')])!
    expect(layout.cells[0].leader).toBe('middleDot')
    expect(layout.cells[0].leaderGlyphs).toBe(glyphs(96))
    expect(layout.cells[0].items.some(item => item.anchor === 'center')).toBe(true)
  })

  it('fills the gap before a decimal-aligned stop and still splits head and tail', () => {
    const layout = plan([{ position: 1440, alignment: 'decimal', leader: 'middleDot' }],
      [text('Price'), text('1.5')])!
    expect(layout.cells[0].leader).toBe('middleDot')
    expect(layout.cells[0].leaderGlyphs).toBe(glyphs(96))
    expect(layout.cells[0].items).toContainEqual(
      { segment: 1, part: 'head', anchor: 'decimal-head', position: 96, offset: 1 })
    expect(layout.cells[1].items).toContainEqual(
      { segment: 1, part: 'tail', anchor: 'decimal-tail', position: 96, offset: 1 })
  })

  it('mixes middleDot with dot, hyphen, underscore and leaderless stops in one paragraph', () => {
    const layout = plan([
      { position: 1440, alignment: 'right', leader: 'middleDot' },
      { position: 2880, alignment: 'right', leader: 'dot' },
      { position: 4320, alignment: 'right', leader: 'hyphen' },
      { position: 5760, alignment: 'right', leader: 'underscore' },
      { position: 7200, alignment: 'right' }
    ], [text('A'), text('B'), text('C'), text('D'), text('E'), text('F')])!
    expect(layout.cells.slice(0, 5).map(cell => cell.leader))
      .toEqual(['middleDot', 'dot', 'hyphen', 'underscore', undefined])
    expect(layout.cells[0].leaderGlyphs).toBe(glyphs(96))
    expect(layout.cells[1].leaderGlyphs).toBe(glyphs(96))
  })

  it('carries middleDot through inherited and resolved clear layers', () => {
    const inherited: WordStoryTabStop[] = [
      { position: 1440, alignment: 'right', leader: 'dot' },
      { position: 2880, alignment: 'right', leader: 'middleDot' }
    ]
    const own: WordStoryTabStop[] = [
      { position: 1440, alignment: 'clear' },
      { position: 2880, alignment: 'right', leader: 'middleDot' }
    ]
    const resolved = resolveWordStoryTabStops([inherited, own])!
    expect(resolved).toEqual([{ position: 2880, alignment: 'right', leader: 'middleDot' }])
    const layout = plan(own, [text('A'), text('B')], undefined, { inheritedStops: inherited })!
    expect(layout.stops).toEqual([{ position: 192, alignment: 'right', leader: 'middleDot' }])
    expect(layout.cells[0].leader).toBe('middleDot')
  })

  it('keeps middleDot stops beside default-interval overflow tabs and bar stops', () => {
    const layout = plan([
      { position: 720, alignment: 'bar' },
      { position: 1440, alignment: 'right', leader: 'middleDot' }
    ], [text('A'), text('B'), text('C')])!
    expect(layout.bars).toEqual([{ position: 48 }])
    expect(layout.stops).toEqual([
      { position: 96, alignment: 'right', leader: 'middleDot' },
      { position: 144, alignment: 'left' }
    ])
    expect(layout.defaultInterval).toBe(48)
    expect(layout.cells[0].leader).toBe('middleDot')
  })

  it('round-trips middleDot through the bounded stops attribute', () => {
    const layout = plan([{ position: 1440, alignment: 'right', leader: 'middleDot' },
      { position: 4320, alignment: 'left', leader: 'middleDot' },
      { position: 7200, alignment: 'left' }], [text('A'), text('B'), text('C'), text('D')])!
    const attribute = wordStoryTabStopsAttribute(layout)
    expect(attribute).toBe('96:right:middleDot,288:left:middleDot,480:left')
    expect(parseWordStoryTabStopsAttribute(attribute)).toEqual(layout.stops)
  })

  it('still refuses unknown and heavy leaders', () => {
    for (const leader of ['wave', 'heavy', 'thick', 'dotted', 'middle_dot', 'MIDDLE_DOT']) {
      expect(() => plan([{ position: 1440, alignment: 'left', leader: leader as never }], [text('A'), text('B')]))
        .toThrow(/Unsupported Word story tab leader/)
      expect(() => parseWordStoryTabStopsAttribute(`96:left:${leader}`))
        .toThrow(/Malformed Word story tab layout attributes/)
    }
  })

  it('applies the resolved-font-size gate to middleDot exactly like the other leaders', () => {
    expect(() => plan([{ position: 1440, alignment: 'right', leader: 'middleDot' }], [text('A'), text('B')],
      WORD_STORY_TAB_MIN_LEADER_FONT_PX - 0.5)).toThrow(/require a resolved font size/)
    expect(() => plan([{ position: 1440, alignment: 'right', leader: 'middleDot' }], [text('A'), text('B')],
      Number.NaN)).toThrow(/require a resolved font size/)
    expect(plan([{ position: 1440, alignment: 'right', leader: 'middleDot' }], [text('A'), text('B')],
      WORD_STORY_TAB_MIN_LEADER_FONT_PX)!.cells[0].leader).toBe('middleDot')
  })

  it('refuses a middleDot leader without a bounded interval, like every leader', () => {
    expect(() => plan([{ position: 1440, alignment: 'left', leader: 'middleDot' }], [text('A'), text('B')]))
      .toThrow(/without a bounded tab interval/)
  })

  it('keeps the leader glyph budget bounded', () => {
    expect(WORD_STORY_TAB_LIMITS.leaderGlyphs).toBe(8192)
    // The widest bounded paragraph (2112px of intervals at the smallest
    // proven advance) can never exceed the budget, so the cap stays a hard
    // invariant rather than a reachable refusal.
    const widest = plan([{ position: 31680, alignment: 'right', leader: 'middleDot' }], [text('A'), text('B')])!
    expect(widest.cells[0].leaderGlyphs).toBe(glyphs(2112))
    expect(widest.cells[0].leaderGlyphs).toBeLessThanOrEqual(WORD_STORY_TAB_LIMITS.leaderGlyphs)
  })
})

describe('story middle-dot leader measured geometry', () => {
  const measured = (width: number, cells: MeasuredWordStoryTabLayout['cells'],
    spans: MeasuredWordStoryTabLayout['spans'], leaders: MeasuredWordStoryTabLayout['leaders'] = [],
    bars: MeasuredWordStoryTabLayout['bars'] = []): MeasuredWordStoryTabLayout =>
    ({ width, cells, spans, leaders, bars })

  it('verifies a middle-dot leader box inside the exact gap', () => {
    // Paragraph 400px wide, right stop at 96px: text 'A' 0..20, leader 20..90,
    // stop text 90..96. Geometry verification is leader-kind agnostic; the
    // boxes below are exactly what the fit pass measures.
    expect(() => verifyWordStoryTabGeometry(measured(400, [
      { start: 0, end: 96, left: 0, right: 96 },
      { start: 96, end: null, left: 96, right: 400 }
    ], [
      { anchor: 'start', position: 0, left: 0, right: 20 },
      { anchor: 'end', position: 96, left: 90, right: 96 }
    ], [{ left: 20, right: 90 }]))).not.toThrow()
  })

  it('refuses a middle-dot leader box that overlaps its tab segment or leaves the paragraph', () => {
    const cells: MeasuredWordStoryTabLayout['cells'] = [
      { start: 0, end: 96, left: 0, right: 96 },
      { start: 96, end: null, left: 96, right: 400 }
    ]
    const spans: MeasuredWordStoryTabLayout['spans'] = [
      { anchor: 'start', position: 0, left: 0, right: 20 },
      { anchor: 'end', position: 96, left: 90, right: 96 }
    ]
    expect(() => verifyWordStoryTabGeometry(measured(400, cells, spans, [{ left: 18, right: 90 }])))
      .toThrow(/leader overlaps its tab segment/)
    expect(() => verifyWordStoryTabGeometry(measured(400, cells, spans, [{ left: 380, right: 402 }])))
      .toThrow(/leader exceeds the paragraph width/)
    expect(() => verifyWordStoryTabGeometry(measured(400, cells, spans, [{ left: 90, right: 20 }])))
      .toThrow(/leader exceeds the paragraph width/)
  })
})
