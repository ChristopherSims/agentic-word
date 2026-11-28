// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest'
import { Editor, Extension, Node as TiptapNode } from '@tiptap/core'
import StarterKit from '../../src/shared/editor-starter-kit'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { EditorPagination } from '../../src/renderer/extensions/editor-pagination'
import { WORD_BODY_TAB_EDITOR_LIMITATIONS } from '../../src/renderer/extensions/word-body-tab'
import {
  applyWordBodyTabsInHtml, measureWordBodyTabLeaderAdvance, measureWordBodyTabLeaderBaseline,
  measureWordBodyTabLeaderInkDescent, measureWordBodyTabParagraph, planWordBodyMixedTab,
  resolveWordBodyTabStopSequence, resolveWordBodyTabStops, wordBodyTabLeaderRunCss, wordBodyTabLeaderSpanCss,
  wordBodyTabStopsPx,
  WORD_BODY_TAB_LEADER_ATTR, WORD_BODY_TAB_LEADER_BASELINE_ATTR, WORD_BODY_TAB_LEADER_BASELINE_VAR,
  WORD_BODY_TAB_LEADER_CSS, WORD_BODY_TAB_LEADER_GLYPH, WORD_BODY_TAB_LEADER_GLYPHS,
  WORD_BODY_TAB_LEADER_GLYPHS_ATTR, WORD_BODY_TAB_LEADER_INK_ATTR, WORD_BODY_TAB_LEADER_INK_SAFETY_PX,
  WORD_BODY_TAB_LEADER_INK_VAR, WORD_BODY_TAB_LEADER_RUN_ATTR, WORD_BODY_TAB_LEADER_TEXT_ATTR,
  WORD_BODY_TAB_LEADERS, WORD_BODY_TAB_LEADERS_REQUIRING_INK_EXTENT, WORD_BODY_TAB_LIMITS,
  WORD_BODY_TAB_REFUSED_ATTR,
  WORD_BODY_TAB_STOP_ATTR, WORD_BODY_TAB_WIDTH_ATTR,
  type WordBodyTabLeader, type WordBodyTabLeaderRun, type WordBodyTabParagraphFormat, type WordBodyTabStop
} from '../../src/renderer/utils/word-body-tab-layout'
import { canonicalLayoutSections } from '../../src/renderer/utils/ooxml-layout-canonical'
import { layoutWarningsBlockPrint } from '../../src/renderer/utils/ooxml-print-validation'
import { DEFAULT_WORD_PAGE_LAYOUT } from '../../src/shared/word-formatting'

// jsdom ships no ResizeObserver; the extension only uses it as a re-measure trigger.
if (!('ResizeObserver' in globalThis)) {
  (globalThis as unknown as { ResizeObserver: unknown }).ResizeObserver = class {
    observe() {}
    unobserve() {}
    disconnect() {}
  }
}

/** Mixed stops: left underscore@1440 (96px), right none@4320 (288px), center underscore@7200 (480px). */
const UNDERSCORE_TABS = (
  order: Array<'left' | 'right' | 'center'> = ['left', 'right', 'center']
): WordBodyTabParagraphFormat => {
  const stops = {
    left: { position: 1440, alignment: 'left', leader: 'underscore' },
    right: { position: 4320, alignment: 'right' },
    center: { position: 7200, alignment: 'center', leader: 'underscore' }
  } as const
  return { version: 1, tabs: order.map(kind => ({ ...stops[kind] })) }
}
const UNDERSCORE_SEQ: WordBodyTabStop[] = [
  { stopPx: 96, alignment: 'left', leader: 'underscore' },
  { stopPx: 288, alignment: 'right' },
  { stopPx: 480, alignment: 'center', leader: 'underscore' }
]

const P_WITH_TAB = (format: WordBodyTabParagraphFormat | null, before: string, after = 'tail', extra = '') =>
  `<p${format ? ` data-word-format='${JSON.stringify(format)}'` : ''}${extra}>${before}` +
  `<span data-word-tab="true">\t</span>${after}</p>`

describe('underscore leader glyph map', () => {
  it('admits underscore alongside dot, hyphen and middleDot with its own glyph', () => {
    expect(WORD_BODY_TAB_LEADERS).toEqual(['dot', 'hyphen', 'underscore', 'middleDot', 'heavy'])
    expect(WORD_BODY_TAB_LEADER_GLYPHS).toEqual({ dot: '.', hyphen: '-', underscore: '_', middleDot: '·', heavy: '' })
    expect(WORD_BODY_TAB_LEADER_GLYPHS.underscore).toBe('_')
    // Only a glyph whose ink can sit below the baseline requires a measured
    // ink extent; the other admitted kinds keep their legacy clip.
    expect(WORD_BODY_TAB_LEADERS_REQUIRING_INK_EXTENT).toEqual(['underscore'])
    expect(WORD_BODY_TAB_LEADERS_REQUIRING_INK_EXTENT.every(kind => WORD_BODY_TAB_LEADERS.includes(kind))).toBe(true)
    // The legacy dot export is untouched.
    expect(WORD_BODY_TAB_LEADER_GLYPH).toBe('.')
  })
})

describe('resolveWordBodyTabStopSequence (underscore leaders)', () => {
  it('accepts per-stop underscore leaders mixed with none/absent on every known kind', () => {
    const resolved = resolveWordBodyTabStopSequence(UNDERSCORE_TABS(['center', 'right', 'left']))
    expect(resolved).toEqual({ ok: true, stops: UNDERSCORE_SEQ, stopsPx: [96, 288, 480], alignment: null })
    for (const alignment of ['left', 'right', 'center'] as const) {
      expect(resolveWordBodyTabStopSequence({ version: 1, tabs: [{ position: 1440, alignment, leader: 'underscore' }] }))
        .toEqual({ ok: true, stops: [{ stopPx: 96, alignment, leader: 'underscore' }], stopsPx: [96], alignment })
    }
    // Explicit none stays leaderless metadata.
    expect(resolveWordBodyTabStopSequence({ version: 1, tabs: [{ position: 1440, alignment: 'left', leader: 'none' }] }))
      .toEqual({ ok: true, stops: [{ stopPx: 96, alignment: 'left' }], stopsPx: [96], alignment: 'left' })
  })
  it('keeps refusing unknown leaders (unproven and other unproven kinds)', () => {
    for (const leader of ['unproven', 'dotted', 'wave']) {
      expect(resolveWordBodyTabStopSequence({ version: 1, tabs: [{ position: 1440, alignment: 'left', leader }] }))
        .toEqual({ ok: false, reason: 'unsupported-stop' })
    }
  })
  it('keeps the legacy uniform/left-only helpers refusing EVERY leader, underscore included', () => {
    for (const leader of ['dot', 'hyphen', 'underscore', 'middleDot']) {
      const format: WordBodyTabParagraphFormat = { version: 1, tabs: [{ position: 1440, alignment: 'left', leader }] }
      expect(resolveWordBodyTabStops(format)).toEqual({ ok: false, reason: 'unsupported-stop' })
      expect(wordBodyTabStopsPx(format)).toEqual({ ok: false, reason: 'unsupported-stop' })
    }
  })
})

describe('planWordBodyMixedTab (underscore leaders)', () => {
  it('returns the consumed stop underscore leader with the unchanged gap geometry', () => {
    expect(planWordBodyMixedTab(UNDERSCORE_SEQ, 20, 40, 624))
      .toEqual({ stopPx: 96, widthPx: 76, alignment: 'left', leader: 'underscore' })
    // The leaderless right stop carries no leader property.
    expect(planWordBodyMixedTab(UNDERSCORE_SEQ, 120, 40, 624))
      .toEqual({ stopPx: 288, widthPx: 128, alignment: 'right' })
    expect(planWordBodyMixedTab(UNDERSCORE_SEQ, 300, 40, 624))
      .toEqual({ stopPx: 480, widthPx: 160, alignment: 'center', leader: 'underscore' })
  })
})

// --- measureWordBodyTabParagraph underscore geometry (mocked layout) ----------

const rectAt = (top: number, bottom: number, left: number, width: number) => ({
  top, bottom, left, right: left + width, width, height: bottom - top, x: left, y: top, toJSON: () => ({})
}) as DOMRect

/**
 * Fake layout model: 10px per character (times `zoom`), one line at top 0..16.
 * The probe of the UNDERSCORE glyph grows the measured line box by
 * `underscoreDepthPx` so the tests can prove the baseline is probed per glyph
 * instead of assuming the period's geometry.
 */
function mockUnderscoreTabLayout(
  zoom = 1,
  options: { wrapSegment?: boolean; paragraphWidth?: number; probeZoom?: number; underscoreDepthPx?: number } = {}
) {
  const paragraphWidth = options.paragraphWidth ?? 500
  const advanceBefore = (span: HTMLElement): number => {
    let advance = 0
    const walk = (node: ChildNode): boolean => {
      if (node === span) return true
      if (node.nodeType === 3) advance += (node.nodeValue ?? '').length * 10
      else if (node.nodeType === 1) {
        const element = node as HTMLElement
        if (element.matches('span[data-word-tab="true"]')) {
          advance += Number.parseFloat(element.style.width || '0') || 0
        } else {
          for (const child of Array.from(element.childNodes)) if (walk(child)) return true
        }
      }
      return false
    }
    for (const child of Array.from(span.parentElement?.childNodes ?? [])) if (walk(child)) break
    return advance
  }
  const lineBottom = 16 * zoom
  vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(function (this: HTMLElement) {
    if (this.matches('span[data-word-tab="true"]')) {
      const left = advanceBefore(this)
      const width = Number.parseFloat(this.style.width || '0') || 0
      return rectAt(0, lineBottom, left * zoom, width * zoom)
    }
    const scale = this.tagName === 'P' ? zoom : options.probeZoom ?? zoom
    // Only a probe whose glyph IS the underscore grows: the period keeps the
    // plain line-box depth, so the two probes cannot share one assumed offset.
    const depth = this.getAttribute?.('aria-hidden') === 'true' &&
      this.textContent === WORD_BODY_TAB_LEADER_GLYPHS.underscore
      ? (options.underscoreDepthPx ?? 0) * scale : 0
    return rectAt(0, 16 * scale + depth, 0, (this.tagName === 'P' ? paragraphWidth : 100) * scale)
  })
  const rangeProto = Range.prototype as unknown as Record<string, unknown>
  if (typeof rangeProto.getBoundingClientRect !== 'function') rangeProto.getBoundingClientRect = () => rectAt(0, 0, 0, 0)
  if (typeof rangeProto.getClientRects !== 'function') rangeProto.getClientRects = () => [] as unknown as DOMRectList
  vi.spyOn(Range.prototype, 'getBoundingClientRect').mockImplementation(function (this: Range) {
    return rectAt(0, lineBottom, 0, this.toString().length * 10 * zoom)
  })
  vi.spyOn(Range.prototype, 'getClientRects').mockImplementation(function (this: Range) {
    const width = this.toString().length * 10 * zoom
    if (options.wrapSegment && width > 0) {
      return [rectAt(0, lineBottom, 0, width / 2), rectAt(lineBottom, 2 * lineBottom, 0, width / 2)] as unknown as DOMRectList
    }
    return (width > 0 ? [rectAt(0, lineBottom, 0, width)] : []) as unknown as DOMRectList
  })
}

const liveParagraph = (format: WordBodyTabParagraphFormat, before: string, after = 'tail'): HTMLElement => {
  document.body.innerHTML = P_WITH_TAB(format, before, after)
  return document.body.querySelector('p') as HTMLElement
}

/** Per-kind fake glyph advances: dot 5px, hyphen 4px, underscore 6px, middleDot 8px. */
const perKindAdvance = (_span: HTMLElement, leader?: WordBodyTabLeader) =>
  leader === 'hyphen' ? 4 : leader === 'underscore' ? 6 : leader === 'middleDot' ? 8 : 5
/** Fake probed baseline offset: 4 CSS px from baseline to line-box bottom. */
const fakeBaseline = () => 4
/**
 * Fake measured below-baseline ink allowance: ONLY the underscore's real ink
 * descends below the baseline (`.`, `-` and U+00B7 ink sits on or above it),
 * exactly the discrimination the real canvas ink metric produces.
 */
const UNDERSCORE_INK = 4
const perKindInk = (_span: HTMLElement, leader?: WordBodyTabLeader) =>
  leader === 'underscore' ? UNDERSCORE_INK : 0
const run = (kind: WordBodyTabLeader, glyphs: number, inkDescentPx = 0) =>
  ({ kind, glyphs, baselineOffsetPx: 4, inkDescentPx })

afterEach(() => {
  vi.restoreAllMocks()
  document.body.innerHTML = ''
})

describe('measureWordBodyTabParagraph (underscore leaders)', () => {
  it.each([
    ['left', 13],   // gap 76 / 6px underscore -> ceil = 13
    ['right', 6],   // advance 20, segment 40, stop 96: gap 36 / 6 -> 6
    ['center', 10]  // advance 20, segment 40, stop 96: gap 56 / 6 -> 10
  ] as Array<[WordBodyTabStop['alignment'], number]>)(
    'fits a bounded underscore run into a %s stop gap measured with THAT glyph',
    (alignment, glyphs) => {
      mockUnderscoreTabLayout()
      const paragraph = liveParagraph({ version: 1, tabs: [{ position: 1440, alignment, leader: 'underscore' }] }, 'ab')
      const result = measureWordBodyTabParagraph(paragraph, [96], {
        stops: [{ stopPx: 96, alignment, leader: 'underscore' }],
        leaderAdvancePx: perKindAdvance, leaderBaselineOffsetPx: fakeBaseline, leaderInkDescentPx: perKindInk
      })
      const gap = alignment === 'left' ? 76 : alignment === 'right' ? 36 : 56
      expect(result).toEqual({
        ok: true, widthsPx: [gap], stopsPx: [96], leaders: [run('underscore', glyphs, UNDERSCORE_INK)]
      })
      const span = paragraph.querySelector('span[data-word-tab="true"]') as HTMLElement
      expect(span.style.width).toBe(`${gap}px`)
      // The canonical tab text is untouched: the run is derived, never source.
      expect(span.textContent).toBe('\t')
      // Measurement itself stays geometry-only: the ink allowance is stamped
      // on the decoration/print styles, never during measurement.
      expect(span.style.paddingBottom).toBe('')
      expect(span.style.marginBottom).toBe('')
    }
  )
  it('passes the underscore kind to the metric callbacks', () => {
    mockUnderscoreTabLayout()
    const seen: Array<WordBodyTabLeader | undefined> = []
    const paragraph = liveParagraph({ version: 1, tabs: [{ position: 1440, alignment: 'left', leader: 'underscore' }] }, 'ab')
    measureWordBodyTabParagraph(paragraph, [96], {
      stops: [{ stopPx: 96, alignment: 'left', leader: 'underscore' }],
      leaderAdvancePx: (_span, leader) => { seen.push(leader); return 6 },
      leaderBaselineOffsetPx: (_span, leader) => { seen.push(leader); return 4 },
      leaderInkDescentPx: (_span, leader) => { seen.push(leader); return UNDERSCORE_INK }
    })
    expect(seen).toEqual(['underscore', 'underscore', 'underscore'])
  })
  it('keeps the SAME gap geometry across all four leader kinds, differing only in measured advance and ink', () => {
    for (const [leader, glyphs, ink] of [
      ['dot', 16, 0], ['hyphen', 19, 0], ['underscore', 13, UNDERSCORE_INK], ['middleDot', 10, 0]
    ] as Array<[WordBodyTabLeader, number, number]>) {
      mockUnderscoreTabLayout()
      const paragraph = liveParagraph({ version: 1, tabs: [{ position: 1440, alignment: 'left', leader }] }, 'ab')
      const result = measureWordBodyTabParagraph(paragraph, [96], {
        stops: [{ stopPx: 96, alignment: 'left', leader }],
        leaderAdvancePx: perKindAdvance, leaderBaselineOffsetPx: fakeBaseline, leaderInkDescentPx: perKindInk
      })
      // Identical 76px gap for every kind; the glyph run follows its own advance
      // and only a below-baseline glyph gets an ink allowance.
      expect(result).toEqual({ ok: true, widthsPx: [76], stopsPx: [96], leaders: [run(leader, glyphs, ink)] })
      vi.restoreAllMocks()
      document.body.innerHTML = ''
    }
  })
  it('paints underscore per consumed stop in a mixed sequence (left/right/center)', () => {
    mockUnderscoreTabLayout()
    document.body.innerHTML = `<p data-word-format='${JSON.stringify(UNDERSCORE_TABS())}'>a` +
      `<span data-word-tab="true">\t</span>bc<span data-word-tab="true">\t</span>de<span data-word-tab="true">\t</span>f</p>`
    const paragraph = document.body.querySelector('p') as HTMLElement
    // Tab 1: advance 10, segment "bc" 20 -> LEFT underscore 96: gap 86 -> ceil(86/6) = 15.
    // Tab 2: advance 116, segment "de" 20 -> RIGHT none 288: gap 152 (leaderless).
    // Tab 3: advance 288, segment "f" 10 -> CENTER underscore 480: gap 187 -> ceil(187/6) = 32.
    const result = measureWordBodyTabParagraph(paragraph, [96, 288, 480], {
      stops: UNDERSCORE_SEQ, leaderAdvancePx: perKindAdvance, leaderBaselineOffsetPx: fakeBaseline,
      leaderInkDescentPx: perKindInk
    })
    expect(result).toEqual({
      ok: true, widthsPx: [86, 152, 187], stopsPx: [96, 288, 480],
      leaders: [run('underscore', 15, UNDERSCORE_INK), null, run('underscore', 32, UNDERSCORE_INK)]
    })
  })
  it('refuses honestly when the below-baseline ink extent cannot be measured', () => {
    for (const ink of [() => null, () => Number.NaN, () => Number.POSITIVE_INFINITY, () => -1]) {
      mockUnderscoreTabLayout()
      const paragraph = liveParagraph({ version: 1, tabs: [{ position: 1440, alignment: 'left', leader: 'underscore' }] }, 'ab')
      const result = measureWordBodyTabParagraph(paragraph, [96], {
        stops: [{ stopPx: 96, alignment: 'left', leader: 'underscore' }],
        leaderAdvancePx: perKindAdvance, leaderBaselineOffsetPx: fakeBaseline,
        leaderInkDescentPx: ink as () => number | null
      })
      expect(result).toEqual({ ok: false, reason: 'measurement-unavailable' })
      expect((paragraph.querySelector('span[data-word-tab="true"]') as HTMLElement).style.cssText).toBe('')
      vi.restoreAllMocks()
      document.body.innerHTML = ''
    }
  })
  it('fails closed through the DEFAULT metric when an underscore ink extent is unavailable (bare jsdom)', () => {
    // No injected ink metric: the real default runs against an environment
    // with no canvas, so the underscore's ink is UNKNOWN. Painting the gap
    // anyway could clip the stroke invisibly, so the paragraph must refuse
    // rather than accept a possibly invisible leader.
    mockUnderscoreTabLayout()
    const paragraph = liveParagraph({ version: 1, tabs: [{ position: 1440, alignment: 'left', leader: 'underscore' }] }, 'ab')
    const result = measureWordBodyTabParagraph(paragraph, [96], {
      stops: [{ stopPx: 96, alignment: 'left', leader: 'underscore' }],
      leaderAdvancePx: perKindAdvance, leaderBaselineOffsetPx: fakeBaseline
    })
    expect(result).toEqual({ ok: false, reason: 'measurement-unavailable' })
    expect((paragraph.querySelector('span[data-word-tab="true"]') as HTMLElement).style.cssText).toBe('')
  })
  it('keeps the legacy fallback for the above-baseline kinds through the DEFAULT metric', () => {
    // `.` / `-` / U+00B7 ink cannot be hidden by an unavailable ink metric, so
    // the same bare-jsdom environment still measures them exactly as before.
    for (const [leader, glyphs] of [['dot', 16], ['hyphen', 19], ['middleDot', 10]] as const) {
      mockUnderscoreTabLayout()
      const paragraph = liveParagraph({ version: 1, tabs: [{ position: 1440, alignment: 'left', leader }] }, 'ab')
      const result = measureWordBodyTabParagraph(paragraph, [96], {
        stops: [{ stopPx: 96, alignment: 'left', leader }],
        leaderAdvancePx: perKindAdvance, leaderBaselineOffsetPx: fakeBaseline
      })
      expect(result).toEqual({
        ok: true, widthsPx: [76], stopsPx: [96], leaders: [run(leader, glyphs, 0)]
      })
      vi.restoreAllMocks()
      document.body.innerHTML = ''
    }
  })
  it('requires proven single-line geometry and refuses hard breaks for underscore-led tabs', () => {
    mockUnderscoreTabLayout(1, { wrapSegment: true })
    let paragraph = liveParagraph({ version: 1, tabs: [{ position: 1440, alignment: 'left', leader: 'underscore' }] }, 'ab')
    expect(measureWordBodyTabParagraph(paragraph, [96], {
      stops: [{ stopPx: 96, alignment: 'left', leader: 'underscore' }], leaderAdvancePx: perKindAdvance,
      leaderInkDescentPx: perKindInk
    })).toEqual({ ok: false, reason: 'measurement-unavailable' })
    vi.restoreAllMocks()
    mockUnderscoreTabLayout()
    paragraph = liveParagraph({ version: 1, tabs: [{ position: 1440, alignment: 'left', leader: 'underscore' }] }, 'a<br>b')
    expect(measureWordBodyTabParagraph(paragraph, [96], {
      stops: [{ stopPx: 96, alignment: 'left', leader: 'underscore' }], leaderAdvancePx: perKindAdvance,
      leaderInkDescentPx: perKindInk
    })).toEqual({ ok: false, reason: 'measurement-unavailable' })
  })
  it('refuses honestly when the underscore glyph metric is unavailable or invalid', () => {
    for (const advance of [() => null, () => 0, () => Number.NaN, () => -3]) {
      mockUnderscoreTabLayout()
      const paragraph = liveParagraph({ version: 1, tabs: [{ position: 1440, alignment: 'left', leader: 'underscore' }] }, 'ab')
      const result = measureWordBodyTabParagraph(paragraph, [96], {
        stops: [{ stopPx: 96, alignment: 'left', leader: 'underscore' }],
        leaderAdvancePx: advance as () => number | null, leaderBaselineOffsetPx: fakeBaseline,
        leaderInkDescentPx: perKindInk
      })
      expect(result).toEqual({ ok: false, reason: 'measurement-unavailable' })
      expect((paragraph.querySelector('span[data-word-tab="true"]') as HTMLElement).style.cssText).toBe('')
      vi.restoreAllMocks()
      document.body.innerHTML = ''
    }
  })
  it('refuses honestly when the underscore baseline metric is unavailable', () => {
    for (const baseline of [() => null, () => Number.NaN, () => -1]) {
      mockUnderscoreTabLayout()
      const paragraph = liveParagraph({ version: 1, tabs: [{ position: 1440, alignment: 'left', leader: 'underscore' }] }, 'ab')
      const result = measureWordBodyTabParagraph(paragraph, [96], {
        stops: [{ stopPx: 96, alignment: 'left', leader: 'underscore' }],
        leaderAdvancePx: perKindAdvance, leaderBaselineOffsetPx: baseline as () => number | null,
        leaderInkDescentPx: perKindInk
      })
      expect(result).toEqual({ ok: false, reason: 'measurement-unavailable' })
      expect((paragraph.querySelector('span[data-word-tab="true"]') as HTMLElement).style.cssText).toBe('')
      vi.restoreAllMocks()
      document.body.innerHTML = ''
    }
  })
  it('refuses honestly while fonts are loading', () => {
    mockUnderscoreTabLayout()
    const paragraph = liveParagraph({ version: 1, tabs: [{ position: 1440, alignment: 'left', leader: 'underscore' }] }, 'ab')
    const original = Object.getOwnPropertyDescriptor(Document.prototype, 'fonts')
    Object.defineProperty(Document.prototype, 'fonts', { configurable: true, value: { status: 'loading' } })
    try {
      expect(measureWordBodyTabParagraph(paragraph, [96], {
        stops: [{ stopPx: 96, alignment: 'left', leader: 'underscore' }], leaderAdvancePx: perKindAdvance
      })).toEqual({ ok: false, reason: 'measurement-unavailable' })
    } finally {
      if (original) Object.defineProperty(Document.prototype, 'fonts', original)
      else delete (Document.prototype as { fonts?: unknown }).fonts
    }
  })
  it('bounds the aggregate glyph budget for underscore runs', () => {
    mockUnderscoreTabLayout()
    document.body.innerHTML = `<p data-word-format='${JSON.stringify({
      version: 1,
      tabs: [
        { position: 1440, alignment: 'left', leader: 'underscore' },
        { position: 4320, alignment: 'left', leader: 'underscore' }
      ]
    })}'>ab<span data-word-tab="true">\t</span><span data-word-tab="true">\t</span>x</p>`
    const paragraph = document.body.querySelector('p') as HTMLElement
    // Tiny 0.01px advances: gaps 76 + 192 -> 7600 + 19200 glyphs > 8192 budget.
    const result = measureWordBodyTabParagraph(paragraph, [96, 288], {
      stops: [{ stopPx: 96, alignment: 'left', leader: 'underscore' },
        { stopPx: 288, alignment: 'left', leader: 'underscore' }],
      leaderAdvancePx: () => 0.01, leaderBaselineOffsetPx: fakeBaseline, leaderInkDescentPx: perKindInk
    })
    expect(result).toEqual({ ok: false, reason: 'measurement-unavailable' })
    expect(WORD_BODY_TAB_LIMITS.leaderGlyphs).toBe(8192)
  })
  it('paints nothing for an exact-fit (zero-gap) underscore stop', () => {
    mockUnderscoreTabLayout()
    const stops: WordBodyTabStop[] = [{ stopPx: 60, alignment: 'right', leader: 'underscore' }]
    const paragraph = liveParagraph({ version: 1, tabs: [{ position: 900, alignment: 'right', leader: 'underscore' }] }, 'ab')
    // A zero gap paints no run, so no ink extent is needed and none is injected.
    const result = measureWordBodyTabParagraph(paragraph, [60], { stops, leaderAdvancePx: perKindAdvance })
    expect(result).toEqual({ ok: true, widthsPx: [0], stopsPx: [60] })
  })
  it('keeps glyph counts, the probed baseline and the ink allowance zoom-invariant for underscore', () => {
    mockUnderscoreTabLayout(2)
    const paragraph = liveParagraph({ version: 1, tabs: [{ position: 1440, alignment: 'left', leader: 'underscore' }] }, 'ab')
    paragraph.style.width = '500px'
    const result = measureWordBodyTabParagraph(paragraph, [96], {
      stops: [{ stopPx: 96, alignment: 'left', leader: 'underscore' }],
      leaderAdvancePx: perKindAdvance, leaderInkDescentPx: perKindInk
    })
    // gap 76 / 6px underscore -> 13 glyphs; the default probe normalizes to 16 CSS px.
    // The ink allowance is a CSS px length like the baseline: zoom-invariant.
    expect(result).toEqual({
      ok: true, widthsPx: [76], stopsPx: [96],
      leaders: [{ kind: 'underscore', glyphs: 13, baselineOffsetPx: 16, inkDescentPx: UNDERSCORE_INK }]
    })
  })
})

describe('default leader metrics measure the underscore glyph ITSELF', () => {
  const mockedCanvasSpan = (): { span: HTMLElement; measured: string[] } => {
    const measured: string[] = []
    vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockImplementation(function () {
      return {
        font: '',
        measureText: (text: string) => { measured.push(text); return { width: text.length * 5 } }
      } as unknown as CanvasRenderingContext2D
    })
    const original = window.getComputedStyle
    vi.spyOn(window, 'getComputedStyle').mockImplementation(function (this: Window, element: Element) {
      const style = original.call(window, element)
      if ((element as HTMLElement).matches?.('span[data-word-tab="true"]')) {
        Object.defineProperty(style, 'font', { configurable: true, value: 'normal normal 16px serif' })
        Object.defineProperty(style, 'fontSize', { configurable: true, value: '16px' })
      }
      return style
    })
    document.body.innerHTML = P_WITH_TAB(null, 'ab')
    return { span: document.body.querySelector('span[data-word-tab="true"]') as HTMLElement, measured }
  }
  it('measures the underscore glyph (no longer a refusal) and never the period', () => {
    const { span, measured } = mockedCanvasSpan()
    expect(measureWordBodyTabLeaderAdvance(span, 'underscore')).toBe(5)
    expect(measured).toEqual(['_'])
  })
  it('still refuses kinds that are not admitted (unproven)', () => {
    const { span } = mockedCanvasSpan()
    expect(measureWordBodyTabLeaderAdvance(span, 'unproven' as WordBodyTabLeader)).toBeNull()
    expect(measureWordBodyTabLeaderBaseline(span, 'unproven' as WordBodyTabLeader)).toBeNull()
    expect(measureWordBodyTabLeaderInkDescent(span, 'unproven' as WordBodyTabLeader)).toBeNull()
  })
})

describe('measureWordBodyTabLeaderInkDescent (below-baseline ink extent)', () => {
  /**
   * Canvas mock reporting the per-glyph ink descent the fake font renders. The
   * font shorthand always carries a size (like a real browser), while
   * `fontSize` can be made unusable on its own to exercise the font-size
   * domain guard.
   */
  const inkSpan = (
    descents: Record<string, number | undefined>,
    options: { fontSize?: string; noCanvas?: boolean; throwMeasure?: boolean; omitInkProperty?: boolean } = {}
  ) => {
    const fontSize = options.fontSize ?? '16px'
    const shorthandSize = /\d/.test(fontSize) ? fontSize : '16px'
    const measured: string[] = []
    vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockImplementation(function () {
      if (options.noCanvas) return null as unknown as CanvasRenderingContext2D
      return {
        font: '',
        measureText: (text: string) => {
          measured.push(text)
          if (options.throwMeasure) throw new Error('unmeasurable glyph')
          return options.omitInkProperty
            ? { width: text.length * 5 }
            : { width: text.length * 5, actualBoundingBoxDescent: descents[text] }
        }
      } as unknown as CanvasRenderingContext2D
    })
    const original = window.getComputedStyle
    vi.spyOn(window, 'getComputedStyle').mockImplementation(function (this: Window, element: Element) {
      const style = original.call(window, element)
      if ((element as HTMLElement).matches?.('span[data-word-tab="true"]')) {
        Object.defineProperty(style, 'font', { configurable: true, value: `normal normal ${shorthandSize} serif` })
        Object.defineProperty(style, 'fontSize', { configurable: true, value: fontSize })
      }
      return style
    })
    document.body.innerHTML = P_WITH_TAB(null, 'ab')
    return { span: document.body.querySelector('span[data-word-tab="true"]') as HTMLElement, measured }
  }
  /** Fresh spies per probe: a second spy on the same method would self-wrap. */
  const freshSpan = (
    descents: Record<string, number | undefined>,
    options: Parameters<typeof inkSpan>[1] = {}
  ): HTMLElement => {
    vi.restoreAllMocks()
    return inkSpan(descents, options).span
  }
  it('turns the measured underscore ink descent into a bounded clip allowance', () => {
    const { span, measured } = inkSpan({ '_': 3 })
    // ceil(3) + the documented sub-pixel safety: the clip box must clear the
    // real ink, never a rounded-down edge.
    expect(measureWordBodyTabLeaderInkDescent(span, 'underscore')).toBe(3 + WORD_BODY_TAB_LEADER_INK_SAFETY_PX)
    // The CHOSEN glyph's own metric is read, never the period's.
    expect(measured).toEqual(['_'])
  })
  it('gives glyphs whose measured ink does not descend exactly zero (legacy clip)', () => {
    // Chromium reports 0 for a period sitting on the baseline and NEGATIVE
    // values for hyphen/middle dot ink that floats above it.
    const { span } = inkSpan({ '.': 0, '-': -3, '\u00B7': -5 })
    expect(measureWordBodyTabLeaderInkDescent(span, 'dot')).toBe(0)
    expect(measureWordBodyTabLeaderInkDescent(span, 'hyphen')).toBe(0)
    expect(measureWordBodyTabLeaderInkDescent(span, 'middleDot')).toBe(0)
    // The legacy default stays the dot.
    expect(measureWordBodyTabLeaderInkDescent(span)).toBe(0)
  })
  it('caps the safety allowance by the span font size only while the descent fits', () => {
    // descent 3 inside a 3px font: ceil(3) + safety 1 = 4 capped at ceil(3).
    expect(measureWordBodyTabLeaderInkDescent(freshSpan({ '_': 3 }, { fontSize: '3px' }), 'underscore')).toBe(3)
    // A generous domain leaves the full allowance untouched.
    expect(measureWordBodyTabLeaderInkDescent(freshSpan({ '_': 10 }), 'underscore')).toBe(11)
  })
  it('refuses a measured descent beyond the span own bounded font-size domain', () => {
    // No honest clip allowance can cover ink deeper than the font itself, so
    // the metric is refused instead of being silently capped (which would
    // paint a shaved stroke).
    expect(measureWordBodyTabLeaderInkDescent(freshSpan({ '_': 40 }, { fontSize: '11px' }), 'underscore')).toBeNull()
    expect(measureWordBodyTabLeaderInkDescent(freshSpan({ '_': 17 }, { fontSize: '16px' }), 'underscore')).toBeNull()
    // The domain guard is metric honesty, not kind specific.
    expect(measureWordBodyTabLeaderInkDescent(freshSpan({ '-': 40 }, { fontSize: '11px' }), 'hyphen')).toBeNull()
  })
  it('refuses underscore (fail-closed) when the ink extent cannot be established', () => {
    // No canvas at all, a metric object without actualBoundingBoxDescent and a
    // throwing measureText are all UNKNOWN ink: an underscore run painted from
    // them could be invisibly clipped, so the paragraph must refuse.
    expect(measureWordBodyTabLeaderInkDescent(freshSpan({}, { noCanvas: true }), 'underscore')).toBeNull()
    expect(measureWordBodyTabLeaderInkDescent(freshSpan({}, { omitInkProperty: true }), 'underscore')).toBeNull()
    expect(measureWordBodyTabLeaderInkDescent(freshSpan({}, { throwMeasure: true }), 'underscore')).toBeNull()
  })
  it('refuses underscore when the measured ink extent is not finite', () => {
    for (const descent of [Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY]) {
      expect(measureWordBodyTabLeaderInkDescent(freshSpan({ '_': descent }), 'underscore')).toBeNull()
    }
  })
  it('refuses underscore when the font size metric is unusable for descending ink', () => {
    // A descending glyph needs its own font-size domain to bound the clip; a
    // missing/zero/non-finite font size cannot bound it.
    for (const fontSize of ['0px', '', 'NaNpx']) {
      expect(measureWordBodyTabLeaderInkDescent(freshSpan({ '_': 3 }, { fontSize }), 'underscore')).toBeNull()
    }
  })
  it('keeps the legacy fallback for the contractually above-baseline glyphs', () => {
    // `.`, `-` and U+00B7 ink never sits below the baseline, so an unavailable
    // metric cannot hide their ink: they keep the exact legacy clip.
    for (const leader of ['dot', 'hyphen', 'middleDot'] as const) {
      expect(measureWordBodyTabLeaderInkDescent(freshSpan({}, { noCanvas: true }), leader)).toBe(0)
      expect(measureWordBodyTabLeaderInkDescent(freshSpan({}, { omitInkProperty: true }), leader)).toBe(0)
      expect(measureWordBodyTabLeaderInkDescent(freshSpan({}, { throwMeasure: true }), leader)).toBe(0)
      expect(measureWordBodyTabLeaderInkDescent(freshSpan({}, { fontSize: '0px' }), leader)).toBe(0)
      expect(measureWordBodyTabLeaderInkDescent(
        freshSpan({ dot: Number.NaN, hyphen: Number.NaN, '\u00B7': Number.NaN }), leader)).toBe(0)
    }
    // A positive measured descent is still honored for them when it fits.
    expect(measureWordBodyTabLeaderInkDescent(freshSpan({ '-': 2 }), 'hyphen')).toBe(3)
  })
  it('keeps refusing unknown kinds without touching the DOM', () => {
    const { span } = inkSpan({ '_': 3 })
    expect(measureWordBodyTabLeaderInkDescent(span, 'unproven' as WordBodyTabLeader)).toBeNull()
  })
})

describe('ink allowance styling (clip box grows, baseline untouched)', () => {
  it('extends the gap clip box downward while keeping the margin box (and baseline) identical', () => {
    const legacy = wordBodyTabLeaderSpanCss(76)
    const extended = wordBodyTabLeaderSpanCss(76, UNDERSCORE_INK)
    // The gap keeps its exact width and the overflow:hidden that makes the
    // span's external baseline its bottom margin edge.
    expect(legacy).toBe('display:inline-block;white-space:pre;overflow:hidden;width:76px;position:relative')
    expect(extended).toContain('overflow:hidden')
    expect(extended).toContain('width:76px')
    expect(extended).toContain(`padding-bottom:${UNDERSCORE_INK}px`)
    // The negative margin cancels the padding in the margin box, so the line
    // box and the bottom-margin-edge baseline do not move at all.
    expect(extended).toContain(`margin-bottom:-${UNDERSCORE_INK}px`)
    expect(extended).not.toContain('overflow:clip')
    // Above-baseline glyphs keep the byte-identical legacy declarations.
    expect(wordBodyTabLeaderSpanCss(76, 0)).toBe(legacy)
  })
  it('extends the run clip box downward by the same measured allowance', () => {
    const legacy = wordBodyTabLeaderRunCss(4)
    const extended = wordBodyTabLeaderRunCss(4, UNDERSCORE_INK)
    expect(legacy).toBe('position:absolute;left:0;top:4px;right:0;overflow:hidden;white-space:pre;pointer-events:none')
    // The run keeps the exact horizontal clip (no left/right padding) and
    // grows only downward, so no glyph ink can bleed past the stop.
    expect(extended).toContain('overflow:hidden')
    expect(extended).toContain('left:0')
    expect(extended).toContain('right:0')
    expect(extended).toContain(`padding-bottom:${UNDERSCORE_INK}px`)
    expect(extended).not.toContain('padding-left')
    expect(extended).not.toContain('padding-right')
    expect(wordBodyTabLeaderRunCss(4, 0)).toBe(legacy)
  })
})

describe('measureWordBodyTabLeaderBaseline (underscore probe)', () => {
  it('probes the underscore glyph geometry, NEVER assuming the period baseline', () => {
    for (const [pageZoom, probeZoom] of [[2, 1], [1, 2], [1, 1]] as Array<[number, number]>) {
      // This fake font seats the underscore 3 CSS px deeper than the period.
      mockUnderscoreTabLayout(pageZoom, { probeZoom, underscoreDepthPx: 3 })
      const paragraph = liveParagraph({ version: 1, tabs: [{ position: 1440, alignment: 'left', leader: 'underscore' }] }, 'ab')
      const span = paragraph.querySelector('span[data-word-tab="true"]') as HTMLElement
      span.style.cssText = 'display:inline-block;white-space:pre;overflow:hidden;width:76px'
      // Normalized through the probe's OWN width: an offset measured on the
      // page scale would corrupt the run's placement.
      expect(measureWordBodyTabLeaderBaseline(span, 'underscore')).toBe(19)
      // The same span probed for the legacy dot keeps the plain line-box depth,
      // proving the two glyphs are not conflated.
      expect(measureWordBodyTabLeaderBaseline(span)).toBe(16)
      expect(document.body.querySelectorAll('[aria-hidden="true"]')).toHaveLength(0)
      vi.restoreAllMocks()
      document.body.innerHTML = ''
    }
  })
  it('refuses and cleans up when the underscore probe triggers a font load', () => {
    mockUnderscoreTabLayout()
    const paragraph = liveParagraph({ version: 1, tabs: [{ position: 1440, alignment: 'left', leader: 'underscore' }] }, 'ab')
    const span = paragraph.querySelector('span[data-word-tab="true"]') as HTMLElement
    const original = Object.getOwnPropertyDescriptor(Document.prototype, 'fonts')
    Object.defineProperty(Document.prototype, 'fonts', {
      configurable: true,
      value: { get status() { return document.querySelector('[aria-hidden="true"]') ? 'loading' : 'loaded' } }
    })
    try {
      expect(measureWordBodyTabLeaderBaseline(span, 'underscore')).toBeNull()
      expect(document.body.querySelectorAll('[aria-hidden="true"]')).toHaveLength(0)
    } finally {
      if (original) Object.defineProperty(Document.prototype, 'fonts', original)
      else delete (Document.prototype as { fonts?: unknown }).fonts
    }
  })
  it('refuses honestly without a resolvable font or canvas (bare jsdom)', () => {
    document.body.innerHTML = P_WITH_TAB(null, 'ab')
    const span = document.body.querySelector('span[data-word-tab="true"]') as HTMLElement
    expect(measureWordBodyTabLeaderAdvance(span, 'underscore')).toBeNull()
    expect(measureWordBodyTabLeaderBaseline(span, 'underscore')).toBeNull()
    expect(document.body.querySelectorAll('[aria-hidden="true"]')).toHaveLength(0)
  })
})

// --- Print/PDF derived HTML stamping -----------------------------------------

describe('applyWordBodyTabsInHtml (underscore leaders)', () => {
  /** Sequence-aware fake measure that reports leaders of the stop's own kind. */
  const fakeUnderscoreMeasure: typeof measureWordBodyTabParagraph = (paragraph, stopsPx, options) => {
    const sequence = options?.stops ?? []
    const widthsPx: number[] = []
    const stopsUsed: number[] = []
    const leaders: Array<WordBodyTabLeaderRun | null> = []
    let advance = 0
    const segmentWidth = (span: Element): number => {
      let width = 0
      let node: ChildNode | null = span.nextSibling
      while (node) {
        if (node.nodeType === 1 && (node as HTMLElement).matches('span[data-word-tab="true"]')) break
        if (node.nodeType === 3) width += (node.nodeValue ?? '').length * 10
        node = node.nextSibling
      }
      return width
    }
    let insidePlannedSegment = false
    const walk = (node: ChildNode): void => {
      if (node.nodeType === 3) {
        if (!insidePlannedSegment) advance += (node.nodeValue ?? '').length * 10
        return
      }
      if (node.nodeType !== 1) return
      const element = node as HTMLElement
      if (element.matches('span[data-word-tab="true"]')) {
        insidePlannedSegment = false
        const segment = segmentWidth(element)
        const plan = planWordBodyMixedTab(sequence, advance, segment, options?.contentWidthPx ?? 624)
        if (!plan) throw new Error('out-of-stops')
        widthsPx.push(plan.widthPx)
        stopsUsed.push(plan.stopPx)
        const glyphAdvance = plan.leader === 'underscore' ? 6 : plan.leader === 'hyphen' ? 4
          : plan.leader === 'middleDot' ? 8 : 5
        leaders.push(plan.leader && plan.widthPx > 0
          ? { kind: plan.leader, glyphs: Math.ceil(plan.widthPx / glyphAdvance), baselineOffsetPx: 4,
            inkDescentPx: plan.leader === 'underscore' ? UNDERSCORE_INK : 0 } : null)
        advance = plan.alignment === 'left' ? plan.stopPx + segment
          : plan.alignment === 'right' ? plan.stopPx : plan.stopPx + segment / 2
        insidePlannedSegment = true
        return
      }
      element.childNodes.forEach(walk)
    }
    try {
      paragraph.childNodes.forEach(walk)
    } catch {
      return { ok: false, reason: 'out-of-stops' }
    }
    return leaders.some(entry => entry)
      ? { ok: true, widthsPx, stopsPx: stopsUsed, leaders }
      : { ok: true, widthsPx, stopsPx: stopsUsed }
  }

  it('stamps the clipped underscore run with fully inline styling and unchanged gap', () => {
    const result = applyWordBodyTabsInHtml(
      P_WITH_TAB({ version: 1, tabs: [{ position: 1440, alignment: 'left', leader: 'underscore' }] }, 'ab'),
      { contentWidthPx: 624, measure: fakeUnderscoreMeasure })
    expect(result.applied).toBe(1)
    expect(result.refused).toEqual([])
    expect(result.html).toContain(`${WORD_BODY_TAB_WIDTH_ATTR}="76"`)
    expect(result.html).toContain(`${WORD_BODY_TAB_STOP_ATTR}="96"`)
    expect(result.html).toContain('width:76px')
    expect(result.html).toContain(`${WORD_BODY_TAB_LEADER_ATTR}="underscore"`)
    expect(result.html).toContain(`${WORD_BODY_TAB_LEADER_GLYPHS_ATTR}="13"`)
    expect(result.html).toContain(`${WORD_BODY_TAB_LEADER_BASELINE_ATTR}="4"`)
    expect(result.html).toContain(`${WORD_BODY_TAB_LEADER_RUN_ATTR}="true"`)
    expect(result.html).toContain('top:4px')
    expect(result.html).toContain('_'.repeat(13))
    expect(result.html).not.toContain('_'.repeat(14))
    // The measured below-baseline ink allowance is stamped as provenance and
    // applied to BOTH clip boxes (gap span and run), never to the geometry:
    // the gap keeps width:76px and the baseline offset stays 4px.
    expect(result.html).toContain(`${WORD_BODY_TAB_LEADER_INK_ATTR}="${UNDERSCORE_INK}"`)
    expect(result.html).toContain(`padding-bottom:${UNDERSCORE_INK}px`)
    expect(result.html).toContain(`margin-bottom:-${UNDERSCORE_INK}px`)
    expect(result.html).toContain('overflow:hidden')
    // The canonical tab character stays first; no dot glyphs are invented.
    expect(result.html).toContain('\t')
    expect(result.html).not.toContain('.'.repeat(4))
  })
  it('leaves above-baseline leaders byte-identical (no ink allowance stamped)', () => {
    // A dot at the same stop: measured ink does not descend, so no padding,
    // no negative margin and no ink provenance appear anywhere.
    const dotMeasure: typeof measureWordBodyTabParagraph = (paragraph, stopsPx, options) =>
      fakeUnderscoreMeasure(paragraph, stopsPx, { ...options, stops: (options?.stops ?? [])
        .map(stop => ({ ...stop, leader: 'dot' as const })) })
    const result = applyWordBodyTabsInHtml(
      P_WITH_TAB({ version: 1, tabs: [{ position: 1440, alignment: 'left', leader: 'dot' }] }, 'ab'),
      { contentWidthPx: 624, measure: dotMeasure })
    expect(result.applied).toBe(1)
    expect(result.html).toContain(`${WORD_BODY_TAB_LEADER_ATTR}="dot"`)
    expect(result.html).not.toContain(WORD_BODY_TAB_LEADER_INK_ATTR)
    expect(result.html).not.toContain('padding-bottom')
    expect(result.html).not.toContain('margin-bottom')
    expect(result.html).toContain('overflow:hidden')
  })
  it('stamps underscore kinds only on their own stops in a mixed sequence', () => {
    const html = `<p data-word-format='${JSON.stringify(UNDERSCORE_TABS())}'>a<span data-word-tab="true">\t</span>` +
      `bc<span data-word-tab="true">\t</span>de<span data-word-tab="true">\t</span>f</p>`
    const result = applyWordBodyTabsInHtml(html, { contentWidthPx: 624, measure: fakeUnderscoreMeasure })
    expect(result.applied).toBe(1)
    expect(result.html).toContain(`${WORD_BODY_TAB_LEADER_ATTR}="underscore"`)
    expect(result.html).not.toContain(`${WORD_BODY_TAB_LEADER_ATTR}="dot"`)
    expect(result.html).toContain('_'.repeat(15))
    expect(result.html).toContain('_'.repeat(32))
    // Both underscore gaps carry the measured ink allowance; the leaderless
    // right stop carries neither a leader nor an allowance.
    expect(result.html.match(new RegExp(WORD_BODY_TAB_LEADER_INK_ATTR, 'g'))).toHaveLength(2)
    // The leaderless right stop carries width/stop metadata but no leader.
    expect(result.html).toContain(`${WORD_BODY_TAB_WIDTH_ATTR}="152"`)
    expect(result.html).not.toContain(WORD_BODY_TAB_REFUSED_ATTR)
  })
  it('refuses unproven source leaders (unproven) before measuring (fatal, never faked)', () => {
    const measured = vi.fn(fakeUnderscoreMeasure)
    const format: WordBodyTabParagraphFormat = {
      version: 1, tabs: [{ position: 1440, alignment: 'left', leader: 'unproven' }]
    }
    const result = applyWordBodyTabsInHtml(P_WITH_TAB(format, 'ab'), { contentWidthPx: 624, measure: measured })
    expect(result.refused).toEqual(['unsupported-stop'])
    expect(result.html).toContain(`${WORD_BODY_TAB_REFUSED_ATTR}="unsupported-stop"`)
    expect(measured).not.toHaveBeenCalled()
  })
  it('blocks print with a fatal warning when the underline glyph metric is unavailable', () => {
    const refusing: typeof measureWordBodyTabParagraph = () => ({ ok: false, reason: 'measurement-unavailable' })
    const { sections, warnings } = canonicalLayoutSections(
      P_WITH_TAB({ version: 1, tabs: [{ position: 1440, alignment: 'left', leader: 'underscore' }] }, 'ab'),
      DEFAULT_WORD_PAGE_LAYOUT, null, undefined, { measureWordBodyTabParagraph: refusing })
    expect(warnings.map(warning => warning.code)).toEqual(['word-body-tab-measurement-unavailable'])
    expect(layoutWarningsBlockPrint(warnings)).toBe(true)
    expect(sections[0].contentHtml).toContain(`${WORD_BODY_TAB_REFUSED_ATTR}="measurement-unavailable"`)
    expect(sections[0].contentHtml).not.toContain(WORD_BODY_TAB_LEADER_ATTR)
  })
  it('stamps identical underscore styling through the canonical layout (preview and PDF share it)', () => {
    const { sections, warnings } = canonicalLayoutSections(
      P_WITH_TAB({ version: 1, tabs: [{ position: 1440, alignment: 'left', leader: 'underscore' }] }, 'ab'),
      DEFAULT_WORD_PAGE_LAYOUT, null, undefined, { measureWordBodyTabParagraph: fakeUnderscoreMeasure })
    expect(warnings).toEqual([])
    expect(sections[0].contentHtml).toContain(`${WORD_BODY_TAB_LEADER_ATTR}="underscore"`)
    expect(sections[0].contentHtml).toContain(`${WORD_BODY_TAB_LEADER_RUN_ATTR}="true"`)
    expect(sections[0].contentHtml).toContain(`${WORD_BODY_TAB_WIDTH_ATTR}="76"`)
    expect(sections[0].contentHtml).toContain('_'.repeat(13))
    // Preview and PDF share the exact same measured ink allowance.
    expect(sections[0].contentHtml).toContain(`${WORD_BODY_TAB_LEADER_INK_ATTR}="${UNDERSCORE_INK}"`)
    expect(sections[0].contentHtml).toContain(`padding-bottom:${UNDERSCORE_INK}px`)
  })
})

// --- Live editor decorations (display-only) -----------------------------------

const rect = (top: number, bottom: number, left = 0, width = 500) => ({
  top, bottom, left, right: left + width, width, height: bottom - top, x: left, y: top, toJSON: () => ({})
}) as DOMRect

const TestWordTab = TiptapNode.create({
  name: 'wordTab',
  group: 'inline',
  inline: true,
  atom: true,
  parseHTML: () => [{ tag: 'span[data-word-tab="true"]' }],
  renderHTML: () => ['span', { 'data-word-tab': 'true' }, '\t']
})

const TestParagraphFormat = Extension.create({
  name: 'testWordParagraphFormat',
  addGlobalAttributes: () => [{
    types: ['paragraph'],
    attributes: {
      wordParagraphFormat: {
        default: null,
        parseHTML: (element: HTMLElement) => {
          try { return JSON.parse(element.getAttribute('data-word-format') || 'null') } catch { return null }
        },
        renderHTML: (attrs: Record<string, unknown>) => attrs.wordParagraphFormat
          ? { 'data-word-format': JSON.stringify(attrs.wordParagraphFormat) } : {}
      },
      wordNumbering: { default: null },
      wordNumberingLabel: { default: null }
    }
  }]
})

/** Fake deterministic layout: 10px per character, single line, tabs advance to their stamped width. */
function patchFakeUnderscoreLayout() {
  vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(function (this: HTMLElement) {
    if (this.matches('span[data-word-tab="true"]')) {
      let advance = 0
      const walk = (node: globalThis.Node): boolean => {
        if (node === this) return true
        if (node.nodeType === 3) advance += (node.nodeValue ?? '').length * 10
        else if (node.nodeType === 1) {
          const element = node as HTMLElement
          if (element.matches('span[data-word-tab="true"]')) {
            advance += Number.parseFloat(element.style.width || '0') || 0
          } else if (element.style.width && element.querySelector('span[data-word-tab="true"]')) {
            advance += Number.parseFloat(element.style.width) || 0
            return element.contains(this)
          } else {
            for (const child of Array.from(element.childNodes)) if (walk(child)) return true
            return false
          }
        }
        return false
      }
      const parent = this.parentElement
      if (parent) for (const child of Array.from(parent.childNodes)) if (walk(child)) break
      const width = Number.parseFloat(this.style.width || '0') || 0
      return rect(0, 16, advance, width)
    }
    return rect(0, 16, 0, this.tagName === 'P' ? 500 : 100)
  })
  const rangeProto = Range.prototype as unknown as Record<string, unknown>
  if (typeof rangeProto.getBoundingClientRect !== 'function') rangeProto.getBoundingClientRect = () => rect(0, 0, 0, 0)
  if (typeof rangeProto.getClientRects !== 'function') rangeProto.getClientRects = () => [] as unknown as DOMRectList
  vi.spyOn(Range.prototype, 'getBoundingClientRect').mockImplementation(function (this: Range) {
    return rect(0, 16, 0, this.toString().length * 10)
  })
  vi.spyOn(Range.prototype, 'getClientRects').mockImplementation(function (this: Range) {
    const width = this.toString().length * 10
    return (width > 0 ? [rect(0, 16, 0, width)] : []) as unknown as DOMRectList
  })
  // Honest fake glyph metrics: 5px per glyph advance from the "loaded font",
  // and the per-glyph ink descent that font really reports (only '_' descends).
  const measured: string[] = []
  vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockImplementation(function () {
    return {
      font: '',
      measureText: (text: string) => {
        measured.push(text)
        return { width: text.length * 5, actualBoundingBoxDescent: text === '_' ? 3 : 0 }
      }
    } as unknown as CanvasRenderingContext2D
  })
  // A resolved font shorthand and font size, exactly as a real browser
  // resolves them, so the default metric accepts the glyph context and can
  // bound the clip allowance by the span's own font-size domain.
  const original = window.getComputedStyle
  vi.spyOn(window, 'getComputedStyle').mockImplementation(function (this: Window, element: Element) {
    const style = original.call(window, element)
    if ((element as HTMLElement).matches?.('span[data-word-tab="true"]')) {
      Object.defineProperty(style, 'font', { configurable: true, value: 'normal normal 16px serif' })
      Object.defineProperty(style, 'fontSize', { configurable: true, value: '16px' })
    }
    return style
  })
  return measured
}

const editors: Editor[] = []
afterEach(() => {
  while (editors.length) editors.pop()!.destroy()
  vi.restoreAllMocks()
})

const settle = () => new Promise(resolve => setTimeout(resolve, 400))

function underscoreTabEditor(format: WordBodyTabParagraphFormat | null, before: string, after = 'tail',
  extraAttrs: Record<string, unknown> = {}) {
  const limitations: string[][] = []
  const editor = new Editor({
    extensions: [StarterKit, TestWordTab, TestParagraphFormat,
      EditorPagination.configure({ onLimitations: value => limitations.push(value) })],
    content: {
      type: 'doc', content: [{
        type: 'paragraph',
        attrs: { wordParagraphFormat: format, ...extraAttrs },
        content: [
          { type: 'text', text: before },
          { type: 'wordTab' },
          { type: 'text', text: after }
        ]
      }]
    }
  })
  editors.push(editor)
  document.body.appendChild(editor.view.dom)
  patchFakeUnderscoreLayout()
  return { editor, limitations }
}

describe('editor underscore leader decorations', () => {
  it('paints the underscore leader as a display-only decoration with the same gap', async () => {
    const { editor } = underscoreTabEditor(
      { version: 1, tabs: [{ position: 1440, alignment: 'left', leader: 'underscore' }] }, 'ab')
    const canonical = JSON.stringify(editor.getJSON())
    await settle()
    const styled = editor.view.dom.querySelector(`[${WORD_BODY_TAB_LEADER_ATTR}="underscore"]`) as HTMLElement
    expect(styled).not.toBeNull()
    // Gap geometry identical to a leaderless tab at the same stop.
    expect(styled.getAttribute('data-word-body-tab-width')).toBe('76')
    expect(styled.getAttribute('data-word-body-tab-stop')).toBe('96')
    expect(styled.style.width).toBe('76px')
    expect(styled.style.position).toBe('relative')
    // The bounded run of underscores plus the probed baseline offset.
    expect(styled.getAttribute(WORD_BODY_TAB_LEADER_GLYPHS_ATTR)).toBe('16')
    expect(styled.getAttribute(WORD_BODY_TAB_LEADER_TEXT_ATTR)).toBe('_'.repeat(16))
    expect(styled.getAttribute(WORD_BODY_TAB_LEADER_TEXT_ATTR)).not.toContain('.')
    expect(styled.getAttribute(WORD_BODY_TAB_LEADER_BASELINE_ATTR)).toBe('16')
    expect(styled.style.getPropertyValue(WORD_BODY_TAB_LEADER_BASELINE_VAR)).toBe('16px')
    // The measured below-baseline ink allowance (ceil(3) + the safety px) grows
    // the clip box downward through padding, and the negative margin keeps the
    // margin box — and therefore the baseline and line box — exactly as before.
    expect(styled.getAttribute(WORD_BODY_TAB_LEADER_INK_ATTR)).toBe(String(UNDERSCORE_INK))
    expect(styled.style.paddingBottom).toBe(`${UNDERSCORE_INK}px`)
    expect(styled.style.marginBottom).toBe(`-${UNDERSCORE_INK}px`)
    expect(styled.style.overflow).toBe('hidden')
    expect(styled.style.getPropertyValue(WORD_BODY_TAB_LEADER_INK_VAR)).toBe(`${UNDERSCORE_INK}px`)
    // Display-only: canonical JSON, serialized HTML and history are untouched.
    expect(JSON.stringify(editor.getJSON())).toBe(canonical)
    expect(editor.getHTML()).not.toContain(WORD_BODY_TAB_LEADER_ATTR)
    expect(editor.getHTML()).not.toContain('_'.repeat(4))
    expect(editor.getHTML()).toContain('data-word-tab="true"')
    expect(editor.can().undo()).toBe(false)
  })
  it('re-paints when the leader KIND changes to underscore at the same stops (cache binds the kind)', async () => {
    const { editor } = underscoreTabEditor(
      { version: 1, tabs: [{ position: 1440, alignment: 'left', leader: 'dot' }] }, 'ab')
    await settle()
    const dot = editor.view.dom.querySelector(`[${WORD_BODY_TAB_LEADER_ATTR}="dot"]`) as HTMLElement
    expect(dot.getAttribute(WORD_BODY_TAB_LEADER_TEXT_ATTR)).toBe('.'.repeat(16))
    // Above-baseline ink: no allowance, so the legacy clip stays byte-identical.
    expect(dot.getAttribute(WORD_BODY_TAB_LEADER_INK_ATTR)).toBeNull()
    expect(dot.style.paddingBottom).toBe('')
    expect(dot.style.marginBottom).toBe('')
    editor.commands.updateAttributes('paragraph', {
      wordParagraphFormat: { version: 1, tabs: [{ position: 1440, alignment: 'left', leader: 'underscore' }] }
    })
    await settle()
    const styled = editor.view.dom.querySelector(`[${WORD_BODY_TAB_LEADER_ATTR}="underscore"]`) as HTMLElement
    expect(styled).not.toBeNull()
    expect(styled.getAttribute(WORD_BODY_TAB_LEADER_TEXT_ATTR)).toBe('_'.repeat(16))
    expect(styled.getAttribute(WORD_BODY_TAB_LEADER_TEXT_ATTR)).not.toContain('.')
    expect(styled.getAttribute('data-word-body-tab-width')).toBe('76')
    // Re-led in place: the allowance appears without moving the gap geometry.
    expect(styled.getAttribute(WORD_BODY_TAB_LEADER_INK_ATTR)).toBe(String(UNDERSCORE_INK))
    expect(styled.style.paddingBottom).toBe(`${UNDERSCORE_INK}px`)
  })
  it('does not paint a leader on a leaderless stop at the same positions', async () => {
    const { editor } = underscoreTabEditor({ version: 1, tabs: [{ position: 1440, alignment: 'left' }] }, 'ab')
    await settle()
    const styled = editor.view.dom.querySelector('[data-word-body-tab-width]') as HTMLElement
    expect(styled).not.toBeNull()
    expect(styled.getAttribute(WORD_BODY_TAB_LEADER_ATTR)).toBeNull()
    expect(styled.getAttribute(WORD_BODY_TAB_LEADER_TEXT_ATTR)).toBeNull()
  })
  it('reports measurement-unavailable when the glyph metric cannot be resolved', async () => {
    const { editor, limitations } = underscoreTabEditor(
      { version: 1, tabs: [{ position: 1440, alignment: 'left', leader: 'underscore' }] }, 'ab')
    vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue(null)
    await settle()
    expect(editor.view.dom.querySelector(`[${WORD_BODY_TAB_LEADER_ATTR}]`)).toBeNull()
    expect(limitations.flat()).toContain(WORD_BODY_TAB_EDITOR_LIMITATIONS['measurement-unavailable'])
  })
  it('refuses underscore-led paragraphs in gated contexts (numbering stays fatal)', async () => {
    const { editor, limitations } = underscoreTabEditor(
      { version: 1, tabs: [{ position: 1440, alignment: 'left', leader: 'underscore' }] }, 'ab', 'tail',
      { wordNumbering: { numId: 1, level: 0 } })
    await settle()
    expect(editor.view.dom.querySelector(`[${WORD_BODY_TAB_LEADER_ATTR}]`)).toBeNull()
    expect(limitations.flat()).toContain(WORD_BODY_TAB_EDITOR_LIMITATIONS['unsupported-context'])
  })
})

describe('underscore leader CSS contract', () => {
  it('ships clipped pseudo-element runs for underscore (stylesheet and embeddable rule)', () => {
    const css = readFileSync(join(__dirname, '../../src/renderer/styles/global.css'), 'utf8')
    expect(css).toContain('span[data-word-tab="true"][data-word-body-tab-leader="underscore"]')
    expect(css).toContain('span[data-word-tab="true"][data-word-body-tab-leader="underscore"]::after')
    expect(WORD_BODY_TAB_LEADER_CSS).toContain('[data-word-body-tab-leader="underscore"]::after')
    // Every admitted kind keeps its own rule pair; unknown kinds get none.
    for (const kind of WORD_BODY_TAB_LEADERS) {
      expect(WORD_BODY_TAB_LEADER_CSS).toContain(`[data-word-body-tab-leader="${kind}"]::after`)
    }
    expect(css).not.toContain('[data-word-body-tab-leader="unproven"]')
    expect(css).not.toContain('[data-word-body-tab-leader]::after')
  })
  it('keeps the shared gap/run styling helpers unchanged for underscore gaps', () => {
    expect(wordBodyTabLeaderSpanCss(76)).toContain('width:76px')
    expect(wordBodyTabLeaderSpanCss(76)).toContain('position:relative')
    expect(wordBodyTabLeaderRunCss(4)).toContain('top:4px')
    expect(wordBodyTabLeaderRunCss(4)).toContain('overflow:hidden')
  })
  it('drives both clip boxes from the measured ink allowance, never from overflow:clip', () => {
    const css = readFileSync(join(__dirname, '../../src/renderer/styles/global.css'), 'utf8')
    // The run's own clip box grows downward by the measured allowance...
    expect(css).toContain(`padding-bottom: var(${WORD_BODY_TAB_LEADER_INK_VAR}, 0px)`)
    expect(WORD_BODY_TAB_LEADER_CSS).toContain(`padding-bottom:var(${WORD_BODY_TAB_LEADER_INK_VAR},0px)`)
    // ...while the horizontal clip stays exact and the baseline contract is
    // the bottom margin edge of an overflow:hidden inline-block.
    expect(css).toContain('overflow: hidden')
    expect(css).toContain('left: 0')
    expect(css).toContain('right: 0')
    expect(css).not.toContain('overflow: clip')
    expect(WORD_BODY_TAB_LEADER_CSS).not.toContain('overflow:clip')
    expect(WORD_BODY_TAB_LEADER_CSS).not.toContain('overflow-clip-margin')
  })
})

describe('heavy body-tab solid rules', () => {
  const heavy = { kind: 'heavy', glyphs: 0, baselineOffsetPx: 0, inkDescentPx: 0 } as const
  it.each(['left', 'right', 'center'] as const)('measures a %s gap without inventing glyph metrics', alignment => {
    mockUnderscoreTabLayout()
    const paragraph = liveParagraph({ version: 1, tabs: [{ position: 1440, alignment, leader: 'heavy' }] }, 'ab')
    const unavailable = vi.fn(() => null)
    const result = measureWordBodyTabParagraph(paragraph, [96], {
      stops: [{ stopPx: 96, alignment, leader: 'heavy' }],
      leaderAdvancePx: unavailable, leaderBaselineOffsetPx: unavailable, leaderInkDescentPx: unavailable
    })
    expect(result).toEqual({ ok: true, widthsPx: [alignment === 'left' ? 76 : alignment === 'right' ? 36 : 56],
      stopsPx: [96], leaders: [heavy] })
    expect(unavailable).not.toHaveBeenCalled()
    expect(paragraph.textContent).toBe('ab\ttail')
  })

  it('uses equivalent empty continuous rules in derived print and live CSS, not canonical HTML', () => {
const format: WordBodyTabParagraphFormat = { version: 1, tabs: [{ position: 1440, alignment: 'left', leader: 'heavy' }] }
    const input = P_WITH_TAB(format, 'ab')
    const result = applyWordBodyTabsInHtml(input, { contentWidthPx: 500, measure: () => ({
      ok: true, widthsPx: [76], stopsPx: [96], leaders: [heavy]
    }) })
    expect(result.applied).toBe(1)
    expect(result.refused).toEqual([])
    const derived = new DOMParser().parseFromString(result.html, 'text/html')
    const span = derived.querySelector('span[data-word-tab]')!
    const rule = span.querySelector(`[${WORD_BODY_TAB_LEADER_RUN_ATTR}]`) as HTMLElement
    expect(span.getAttribute(WORD_BODY_TAB_LEADER_ATTR)).toBe('heavy')
    expect(span.getAttribute(WORD_BODY_TAB_LEADER_GLYPHS_ATTR)).toBe('0')
    expect(rule.textContent).toBe('')
    expect(span.textContent).toBe('\t')
    expect(rule.style.cssText).toContain('bottom: 0px')
    expect(rule.style.height).toBe('2px')
    expect(rule.getAttribute('style')).toBe(wordBodyTabLeaderRunCss(0, 0, 'heavy'))
    expect(WORD_BODY_TAB_LEADER_CSS).toContain(`::after{content:"";${rule.getAttribute('style')}}`)
    const css = readFileSync(join(process.cwd(), 'src/renderer/styles/global.css'), 'utf8')
    expect(css).toContain('[data-word-body-tab-leader="heavy"]::after')
    expect(css).toContain('height: 2px;')
    expect(input).not.toContain('data-word-body-tab-leader')
    expect(input).not.toContain('background')
  })

  it('keeps refusing wrapped and hard-break heavy paragraphs', () => {
    mockUnderscoreTabLayout(1, { wrapSegment: true })
    const paragraph = liveParagraph({ version: 1, tabs: [{ position: 1440, alignment: 'left', leader: 'heavy' }] }, 'ab')
    expect(measureWordBodyTabParagraph(paragraph, [96], {
      stops: [{ stopPx: 96, alignment: 'left', leader: 'heavy' }]
    })).toEqual({ ok: false, reason: 'measurement-unavailable' })
    vi.restoreAllMocks()
    mockUnderscoreTabLayout()
    const hardBreak = liveParagraph({ version: 1, tabs: [{ position: 1440, alignment: 'left', leader: 'heavy' }] }, 'a<br>b')
    expect(measureWordBodyTabParagraph(hardBreak, [96], {
      stops: [{ stopPx: 96, alignment: 'left', leader: 'heavy' }]
    })).toEqual({ ok: false, reason: 'measurement-unavailable' })
    for (const height of [0, 1, Number.NaN]) {
      vi.restoreAllMocks()
      mockUnderscoreTabLayout()
      const tiny = liveParagraph({ version: 1, tabs: [{ position: 1440, alignment: 'left', leader: 'heavy' }] }, 'ab')
      const span = tiny.querySelector('span[data-word-tab="true"]') as HTMLElement
      const rect = span.getBoundingClientRect.bind(span)
      Object.defineProperty(span, 'getBoundingClientRect', { configurable: true, value: () => ({ ...rect(), height }) })
      expect(measureWordBodyTabParagraph(tiny, [96], {
        stops: [{ stopPx: 96, alignment: 'left', leader: 'heavy' }]
      })).toEqual({ ok: false, reason: 'measurement-unavailable' })
    }
  })
})