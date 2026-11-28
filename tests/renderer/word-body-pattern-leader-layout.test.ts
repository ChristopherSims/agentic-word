// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest'
import { Editor, Extension, Node as TiptapNode } from '@tiptap/core'
import StarterKit from '../../src/shared/editor-starter-kit'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { EditorPagination } from '../../src/renderer/extensions/editor-pagination'
import {
  measureWordBodyTabDecorations, WORD_BODY_TAB_EDITOR_LIMITATIONS
} from '../../src/renderer/extensions/word-body-tab'
import {
  applyWordBodyTabsInHtml, measureWordBodyTabLeaderAdvance, measureWordBodyTabLeaderBaseline,
  measureWordBodyTabParagraph, planWordBodyMixedTab, resolveWordBodyTabStopSequence,
  resolveWordBodyTabStops, wordBodyTabLeaderRunCss, wordBodyTabLeaderSpanCss, wordBodyTabStopsPx,
  WORD_BODY_TAB_LEADER_ATTR, WORD_BODY_TAB_LEADER_BASELINE_ATTR, WORD_BODY_TAB_LEADER_BASELINE_VAR,
  WORD_BODY_TAB_LEADER_CSS, WORD_BODY_TAB_LEADER_GLYPH, WORD_BODY_TAB_LEADER_GLYPHS,
  WORD_BODY_TAB_LEADER_GLYPHS_ATTR, WORD_BODY_TAB_LEADER_RUN_ATTR, WORD_BODY_TAB_LEADER_TEXT_ATTR,
  WORD_BODY_TAB_LEADERS, WORD_BODY_TAB_LIMITS, WORD_BODY_TAB_REFUSED_ATTR,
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

/** Mixed pattern stops: left hyphen@1440 (96px), right none@4320 (288px), center middleDot@7200 (480px). */
const PATTERN_TABS = (order: Array<'left' | 'right' | 'center'> = ['left', 'right', 'center']): WordBodyTabParagraphFormat => {
  const stops = {
    left: { position: 1440, alignment: 'left', leader: 'hyphen' },
    right: { position: 4320, alignment: 'right' },
    center: { position: 7200, alignment: 'center', leader: 'middleDot' }
  } as const
  return { version: 1, tabs: order.map(kind => ({ ...stops[kind] })) }
}
const PATTERN_SEQ: WordBodyTabStop[] = [
  { stopPx: 96, alignment: 'left', leader: 'hyphen' },
  { stopPx: 288, alignment: 'right' },
  { stopPx: 480, alignment: 'center', leader: 'middleDot' }
]

const P_WITH_TAB = (format: WordBodyTabParagraphFormat | null, before: string, after = 'tail', extra = '') =>
  `<p${format ? ` data-word-format='${JSON.stringify(format)}'` : ''}${extra}>${before}` +
  `<span data-word-tab="true">\t</span>${after}</p>`

describe('leader glyph map', () => {
  it('maps each admitted leader to its exact single glyph', () => {
    expect(WORD_BODY_TAB_LEADERS).toEqual(['dot', 'hyphen', 'underscore', 'middleDot', 'heavy'])
    expect(WORD_BODY_TAB_LEADER_GLYPHS).toEqual({ dot: '.', hyphen: '-', underscore: '_', middleDot: '·', heavy: '' })
    // The legacy dot export stays the dot glyph.
    expect(WORD_BODY_TAB_LEADER_GLYPH).toBe('.')
    expect(WORD_BODY_TAB_LEADER_GLYPHS.middleDot).toBe('·')
  })
})

describe('resolveWordBodyTabStopSequence (hyphen/middleDot leaders)', () => {
  it('accepts per-stop hyphen/middleDot leaders mixed with dot, none and absent', () => {
    const resolved = resolveWordBodyTabStopSequence(PATTERN_TABS(['center', 'right', 'left']))
    expect(resolved).toEqual({ ok: true, stops: PATTERN_SEQ, stopsPx: [96, 288, 480], alignment: null })
    for (const alignment of ['left', 'right', 'center'] as const) {
      for (const leader of ['dot', 'hyphen', 'middleDot']) {
        expect(resolveWordBodyTabStopSequence({ version: 1, tabs: [{ position: 1440, alignment, leader }] }))
          .toEqual({ ok: true, stops: [{ stopPx: 96, alignment, leader }], stopsPx: [96], alignment })
      }
    }
    // Explicit none and absent stay leaderless.
    expect(resolveWordBodyTabStopSequence({ version: 1, tabs: [{ position: 1440, alignment: 'left', leader: 'none' }] }))
      .toEqual({ ok: true, stops: [{ stopPx: 96, alignment: 'left' }], stopsPx: [96], alignment: 'left' })
  })
  it('keeps refusing unknown leaders', () => {
    for (const leader of ['unproven', 'dotted', 'middle-dot']) {
      expect(resolveWordBodyTabStopSequence({ version: 1, tabs: [{ position: 1440, alignment: 'left', leader }] }))
        .toEqual({ ok: false, reason: 'unsupported-stop' })
    }
  })
  it('keeps the legacy uniform/left-only helpers refusing EVERY leader', () => {
    for (const leader of ['dot', 'hyphen', 'underscore', 'middleDot']) {
      const format: WordBodyTabParagraphFormat = { version: 1, tabs: [{ position: 1440, alignment: 'left', leader }] }
      expect(resolveWordBodyTabStops(format)).toEqual({ ok: false, reason: 'unsupported-stop' })
      expect(wordBodyTabStopsPx(format)).toEqual({ ok: false, reason: 'unsupported-stop' })
    }
  })
})

describe('planWordBodyMixedTab (hyphen/middleDot leaders)', () => {
  it('returns each consumed stop leader kind with the unchanged gap geometry', () => {
    expect(planWordBodyMixedTab(PATTERN_SEQ, 20, 40, 624))
      .toEqual({ stopPx: 96, widthPx: 76, alignment: 'left', leader: 'hyphen' })
    expect(planWordBodyMixedTab(PATTERN_SEQ, 120, 40, 624))
      .toEqual({ stopPx: 288, widthPx: 128, alignment: 'right' })
    expect(planWordBodyMixedTab(PATTERN_SEQ, 300, 40, 624))
      .toEqual({ stopPx: 480, widthPx: 160, alignment: 'center', leader: 'middleDot' })
  })
})

// --- measureWordBodyTabParagraph leader geometry (mocked layout) -------------

const rectAt = (top: number, bottom: number, left: number, width: number) => ({
  top, bottom, left, right: left + width, width, height: bottom - top, x: left, y: top, toJSON: () => ({})
}) as DOMRect

/** Fake layout model: 10px per character (times `zoom`), one line at top 0..16. */
function mockPatternTabLayout(zoom = 1, options: { wrapSegment?: boolean; paragraphWidth?: number; probeZoom?: number; middleDotDepthPx?: number } = {}) {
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
    // The fake font sits the middle dot 2 CSS px lower: the probe's own line
    // box grows by that depth only when the probed glyph IS the middle dot.
    const depth = this.getAttribute?.('aria-hidden') === 'true' &&
      this.textContent === WORD_BODY_TAB_LEADER_GLYPHS.middleDot
      ? (options.middleDotDepthPx ?? 0) * scale : 0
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

/** Per-kind fake glyph advances: dot 5px, hyphen 4px, middleDot 8px. */
const patternAdvance = (_span: HTMLElement, leader?: WordBodyTabLeader) =>
  leader === 'hyphen' ? 4 : leader === 'middleDot' ? 8 : 5
/** Fake probed baseline offset: 4 CSS px from baseline to line-box bottom. */
const patternBaseline = () => 4
/** Expected leader run under the injected fake metrics: hyphen/middleDot ink never descends. */
const run = (kind: WordBodyTabLeader, glyphs: number) => ({ kind, glyphs, baselineOffsetPx: 4, inkDescentPx: 0 })

afterEach(() => {
  vi.restoreAllMocks()
  document.body.innerHTML = ''
})

describe('measureWordBodyTabParagraph (hyphen/middleDot leaders)', () => {
  it.each([
    ['left', 'hyphen', 19],   // gap 76 / 4px hyphen -> ceil = 19
    ['right', 'middleDot', 5], // advance 20, segment 40, stop 96: gap 36 / 8 -> 5
    ['center', 'dot', 12]     // advance 20, segment 40, stop 96: gap 56 / 5 -> 12
  ] as Array<[WordBodyTabStop['alignment'], WordBodyTabLeader, number]>)(
    'fits a bounded %s-glyph run into a %s stop gap measured with THAT glyph',
    (alignment, leader, glyphs) => {
      mockPatternTabLayout()
      const paragraph = liveParagraph({ version: 1, tabs: [{ position: 1440, alignment, leader }] }, 'ab')
      const result = measureWordBodyTabParagraph(paragraph, [96], {
        stops: [{ stopPx: 96, alignment, leader }],
        leaderAdvancePx: patternAdvance, leaderBaselineOffsetPx: patternBaseline
      })
      const gap = alignment === 'left' ? 76 : alignment === 'right' ? 36 : 56
      expect(result).toEqual({ ok: true, widthsPx: [gap], stopsPx: [96], leaders: [run(leader, glyphs)] })
      const span = paragraph.querySelector('span[data-word-tab="true"]') as HTMLElement
      expect(span.style.width).toBe(`${gap}px`)
    }
  )
  it('passes the consumed stop leader kind to the metric callbacks', () => {
    mockPatternTabLayout()
    const seen: Array<WordBodyTabLeader | undefined> = []
    const paragraph = liveParagraph({ version: 1, tabs: [{ position: 1440, alignment: 'left', leader: 'middleDot' }] }, 'ab')
    measureWordBodyTabParagraph(paragraph, [96], {
      stops: [{ stopPx: 96, alignment: 'left', leader: 'middleDot' }],
      leaderAdvancePx: (_span, leader) => { seen.push(leader); return 8 },
      leaderBaselineOffsetPx: (_span, leader) => { seen.push(leader); return 4 }
    })
    expect(seen).toEqual(['middleDot', 'middleDot'])
  })
  it('paints mixed leader kinds per consumed stop (hyphen / none / middleDot)', () => {
    mockPatternTabLayout()
    document.body.innerHTML = `<p data-word-format='${JSON.stringify(PATTERN_TABS())}'>a` +
      `<span data-word-tab="true">\t</span>bc<span data-word-tab="true">\t</span>de<span data-word-tab="true">\t</span>f</p>`
    const paragraph = document.body.querySelector('p') as HTMLElement
    // Tab 1: advance 10, segment "bc" 20 -> LEFT hyphen 96: gap 86 -> ceil(86/4) = 22.
    // Tab 2: advance 116, segment "de" 20 -> RIGHT none 288: gap 152.
    // Tab 3: advance 288, segment "f" 10 -> CENTER middleDot 480: gap 187 -> ceil(187/8) = 24.
    const result = measureWordBodyTabParagraph(paragraph, [96, 288, 480], {
      stops: PATTERN_SEQ, leaderAdvancePx: patternAdvance, leaderBaselineOffsetPx: patternBaseline
    })
    expect(result).toEqual({
      ok: true, widthsPx: [86, 152, 187], stopsPx: [96, 288, 480],
      leaders: [run('hyphen', 22), null, run('middleDot', 24)]
    })
  })
  it('mixes new leaders with dot on separate stops of one paragraph', () => {
    mockPatternTabLayout()
    const stops: WordBodyTabStop[] = [
      { stopPx: 96, alignment: 'left', leader: 'dot' },
      { stopPx: 288, alignment: 'left', leader: 'hyphen' },
      { stopPx: 480, alignment: 'left', leader: 'middleDot' }
    ]
    document.body.innerHTML = `<p data-word-format='${JSON.stringify({
      version: 1,
      tabs: [
        { position: 1440, alignment: 'left', leader: 'dot' },
        { position: 4320, alignment: 'left', leader: 'hyphen' },
        { position: 7200, alignment: 'left', leader: 'middleDot' }
      ]
    })}'>ab<span data-word-tab="true">\t</span><span data-word-tab="true">\t</span><span data-word-tab="true">\t</span></p>`
    const paragraph = document.body.querySelector('p') as HTMLElement
    // Gaps: 76 -> 16 dots, 192 -> 48 hyphens, 192 -> 24 middle dots.
    const result = measureWordBodyTabParagraph(paragraph, [96, 288, 480], {
      stops, leaderAdvancePx: patternAdvance, leaderBaselineOffsetPx: patternBaseline
    })
    expect(result).toEqual({
      ok: true, widthsPx: [76, 192, 192], stopsPx: [96, 288, 480],
      leaders: [run('dot', 16), run('hyphen', 48), run('middleDot', 24)]
    })
  })
  it('requires proven single-line geometry and refuses hard breaks for the new leaders', () => {
    for (const leader of ['hyphen', 'middleDot'] as const) {
      mockPatternTabLayout(1, { wrapSegment: true })
      let paragraph = liveParagraph({ version: 1, tabs: [{ position: 1440, alignment: 'left', leader }] }, 'ab')
      expect(measureWordBodyTabParagraph(paragraph, [96], {
        stops: [{ stopPx: 96, alignment: 'left', leader }], leaderAdvancePx: patternAdvance
      })).toEqual({ ok: false, reason: 'measurement-unavailable' })
      vi.restoreAllMocks()
      mockPatternTabLayout()
      paragraph = liveParagraph({ version: 1, tabs: [{ position: 1440, alignment: 'left', leader }] }, 'a<br>b')
      expect(measureWordBodyTabParagraph(paragraph, [96], {
        stops: [{ stopPx: 96, alignment: 'left', leader }], leaderAdvancePx: patternAdvance
      })).toEqual({ ok: false, reason: 'measurement-unavailable' })
      vi.restoreAllMocks()
      document.body.innerHTML = ''
    }
  })
  it('refuses honestly when a new-leader glyph metric is unavailable or invalid', () => {
    for (const leader of ['hyphen', 'middleDot'] as const) {
      for (const advance of [() => null, () => 0, () => Number.NaN, () => -3]) {
        mockPatternTabLayout()
        const paragraph = liveParagraph({ version: 1, tabs: [{ position: 1440, alignment: 'left', leader }] }, 'ab')
        const result = measureWordBodyTabParagraph(paragraph, [96], {
          stops: [{ stopPx: 96, alignment: 'left', leader }],
          leaderAdvancePx: advance as () => number | null, leaderBaselineOffsetPx: patternBaseline
        })
        expect(result).toEqual({ ok: false, reason: 'measurement-unavailable' })
        const span = paragraph.querySelector('span[data-word-tab="true"]') as HTMLElement
        expect(span.style.cssText).toBe('')
        vi.restoreAllMocks()
        document.body.innerHTML = ''
      }
    }
  })
  it('refuses honestly when the baseline metric is unavailable for a new leader', () => {
    for (const baseline of [() => null, () => Number.NaN, () => -1]) {
      mockPatternTabLayout()
      const paragraph = liveParagraph({ version: 1, tabs: [{ position: 1440, alignment: 'left', leader: 'hyphen' }] }, 'ab')
      const result = measureWordBodyTabParagraph(paragraph, [96], {
        stops: [{ stopPx: 96, alignment: 'left', leader: 'hyphen' }],
        leaderAdvancePx: patternAdvance, leaderBaselineOffsetPx: baseline as () => number | null
      })
      expect(result).toEqual({ ok: false, reason: 'measurement-unavailable' })
      expect((paragraph.querySelector('span[data-word-tab="true"]') as HTMLElement).style.cssText).toBe('')
      vi.restoreAllMocks()
      document.body.innerHTML = ''
    }
  })
  it('refuses honestly while fonts are loading', () => {
    mockPatternTabLayout()
    const paragraph = liveParagraph({ version: 1, tabs: [{ position: 1440, alignment: 'left', leader: 'middleDot' }] }, 'ab')
    const original = Object.getOwnPropertyDescriptor(Document.prototype, 'fonts')
    Object.defineProperty(Document.prototype, 'fonts', { configurable: true, value: { status: 'loading' } })
    try {
      expect(measureWordBodyTabParagraph(paragraph, [96], {
        stops: [{ stopPx: 96, alignment: 'left', leader: 'middleDot' }], leaderAdvancePx: patternAdvance
      })).toEqual({ ok: false, reason: 'measurement-unavailable' })
    } finally {
      if (original) Object.defineProperty(Document.prototype, 'fonts', original)
      else delete (Document.prototype as { fonts?: unknown }).fonts
    }
  })
  it('bounds the aggregate glyph budget across mixed leader kinds', () => {
    mockPatternTabLayout()
    document.body.innerHTML = `<p data-word-format='${JSON.stringify({
      version: 1,
      tabs: [
        { position: 1440, alignment: 'left', leader: 'hyphen' },
        { position: 4320, alignment: 'left', leader: 'middleDot' }
      ]
    })}'>ab<span data-word-tab="true">\t</span><span data-word-tab="true">\t</span>x</p>`
    const paragraph = document.body.querySelector('p') as HTMLElement
    // Tiny 0.01px advances: gaps 76 + 192 -> 7600 + 19200 glyphs > 8192 budget.
    const result = measureWordBodyTabParagraph(paragraph, [96, 288], {
      stops: [{ stopPx: 96, alignment: 'left', leader: 'hyphen' }, { stopPx: 288, alignment: 'left', leader: 'middleDot' }],
      leaderAdvancePx: () => 0.01, leaderBaselineOffsetPx: patternBaseline
    })
    expect(result).toEqual({ ok: false, reason: 'measurement-unavailable' })
    expect(WORD_BODY_TAB_LIMITS.leaderGlyphs).toBe(8192)
  })
  it('paints nothing for an exact-fit (zero-gap) led stop of a new kind', () => {
    mockPatternTabLayout()
    const stops: WordBodyTabStop[] = [{ stopPx: 60, alignment: 'right', leader: 'hyphen' }]
    const paragraph = liveParagraph({ version: 1, tabs: [{ position: 900, alignment: 'right', leader: 'hyphen' }] }, 'ab')
    const result = measureWordBodyTabParagraph(paragraph, [60], { stops, leaderAdvancePx: patternAdvance })
    expect(result).toEqual({ ok: true, widthsPx: [0], stopsPx: [60] })
  })
  it('keeps glyph counts and the probed baseline zoom-invariant for new leaders', () => {
    mockPatternTabLayout(2)
    const paragraph = liveParagraph({ version: 1, tabs: [{ position: 1440, alignment: 'left', leader: 'middleDot' }] }, 'ab')
    paragraph.style.width = '500px'
    const result = measureWordBodyTabParagraph(paragraph, [96], {
      stops: [{ stopPx: 96, alignment: 'left', leader: 'middleDot' }],
      leaderAdvancePx: patternAdvance
    })
    // gap 76 / 8px middle dot -> 10 glyphs; default probe normalized to 16 CSS px.
    expect(result).toEqual({
      ok: true, widthsPx: [76], stopsPx: [96],
      leaders: [{ kind: 'middleDot', glyphs: 10, baselineOffsetPx: 16, inkDescentPx: 0 }]
    })
  })
})

describe('default leader metrics measure the CHOSEN glyph', () => {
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
      }
      return style
    })
    document.body.innerHTML = P_WITH_TAB(null, 'ab')
    return { span: document.body.querySelector('span[data-word-tab="true"]') as HTMLElement, measured }
  }
  it.each([
    ['dot', '.'], ['hyphen', '-'], ['middleDot', '·']
  ] as Array<[WordBodyTabLeader, string]>)('measures the %s glyph itself (%j)', (leader, glyph) => {
    const { span, measured } = mockedCanvasSpan()
    expect(measureWordBodyTabLeaderAdvance(span, leader)).toBe(5)
    expect(measured).toEqual([glyph])
  })
  it('keeps the legacy default a dot and refuses unknown kinds', () => {
    const { span, measured } = mockedCanvasSpan()
    expect(measureWordBodyTabLeaderAdvance(span)).toBe(5)
    expect(measured).toEqual(['.'])
    expect(measureWordBodyTabLeaderAdvance(span, 'unproven' as WordBodyTabLeader)).toBeNull()
  })
  it('refuses honestly without a resolvable font or canvas (bare jsdom)', () => {
    document.body.innerHTML = P_WITH_TAB(null, 'ab')
    const span = document.body.querySelector('span[data-word-tab="true"]') as HTMLElement
    expect(measureWordBodyTabLeaderAdvance(span, 'hyphen')).toBeNull()
    expect(measureWordBodyTabLeaderBaseline(span, 'hyphen')).toBeNull()
    expect(document.body.querySelectorAll('[aria-hidden="true"]')).toHaveLength(0)
  })
})

describe('measureWordBodyTabLeaderBaseline (leader-aware probe)', () => {
  it('probes the CHOSEN glyph under an independent body/page scale', () => {
    for (const [pageZoom, probeZoom] of [[2, 1], [1, 2]] as Array<[number, number]>) {
      // The middle dot sinks 2 CSS px lower than the line-box default in this
      // fake font; the mock grows the probe's line box only for that glyph.
      mockPatternTabLayout(pageZoom, { probeZoom, middleDotDepthPx: 2 })
      const paragraph = liveParagraph({ version: 1, tabs: [{ position: 1440, alignment: 'left', leader: 'middleDot' }] }, 'ab')
      const span = paragraph.querySelector('span[data-word-tab="true"]') as HTMLElement
      span.style.cssText = 'display:inline-block;white-space:pre;overflow:hidden;width:76px'
      // The probe line box grows by the middle dot's extra depth: 18 CSS px,
      // normalized through the probe's OWN width (100 * probeZoom), not the page.
      expect(measureWordBodyTabLeaderBaseline(span, 'middleDot')).toBe(18)
      // The same probe with the dot glyph keeps the plain line-box depth.
      expect(measureWordBodyTabLeaderBaseline(span)).toBe(16)
      expect(document.body.querySelectorAll('[aria-hidden="true"]')).toHaveLength(0)
      vi.restoreAllMocks()
      document.body.innerHTML = ''
    }
  })
  it('refuses and cleans up when the probe triggers a font load (new kinds too)', () => {
    for (const leader of ['hyphen', 'middleDot'] as const) {
      mockPatternTabLayout()
      const paragraph = liveParagraph({ version: 1, tabs: [{ position: 1440, alignment: 'left', leader }] }, 'ab')
      const span = paragraph.querySelector('span[data-word-tab="true"]') as HTMLElement
      const original = Object.getOwnPropertyDescriptor(Document.prototype, 'fonts')
      Object.defineProperty(Document.prototype, 'fonts', {
        configurable: true,
        value: { get status() { return document.querySelector('[aria-hidden="true"]') ? 'loading' : 'loaded' } }
      })
      try {
        expect(measureWordBodyTabLeaderBaseline(span, leader)).toBeNull()
        expect(document.body.querySelectorAll('[aria-hidden="true"]')).toHaveLength(0)
      } finally {
        if (original) Object.defineProperty(Document.prototype, 'fonts', original)
        else delete (Document.prototype as { fonts?: unknown }).fonts
      }
      vi.restoreAllMocks()
      document.body.innerHTML = ''
    }
  })
  it('refuses unknown kinds without touching the DOM', () => {
    expect(measureWordBodyTabLeaderBaseline(
      document.createElement('span'), 'unproven' as WordBodyTabLeader)).toBeNull()
    expect(document.body.querySelectorAll('[aria-hidden="true"]')).toHaveLength(0)
  })
})

// --- Print/PDF derived HTML stamping -----------------------------------------

describe('applyWordBodyTabsInHtml (hyphen/middleDot leaders)', () => {
  /** Sequence-aware fake measure that reports leaders of the stop's own kind. */
  const fakePatternMeasure: typeof measureWordBodyTabParagraph = (paragraph, stopsPx, options) => {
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
        leaders.push(plan.leader && plan.widthPx > 0
          ? { kind: plan.leader, glyphs: Math.ceil(plan.widthPx / 5), baselineOffsetPx: 4, inkDescentPx: 0 } : null)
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

  it('stamps the clipped hyphen run with fully inline styling and unchanged gap', () => {
    const result = applyWordBodyTabsInHtml(
      P_WITH_TAB({ version: 1, tabs: [{ position: 1440, alignment: 'left', leader: 'hyphen' }] }, 'ab'),
      { contentWidthPx: 624, measure: fakePatternMeasure })
    expect(result.applied).toBe(1)
    expect(result.refused).toEqual([])
    expect(result.html).toContain(`${WORD_BODY_TAB_WIDTH_ATTR}="76"`)
    expect(result.html).toContain(`${WORD_BODY_TAB_STOP_ATTR}="96"`)
    expect(result.html).toContain('width:76px')
    expect(result.html).toContain(`${WORD_BODY_TAB_LEADER_ATTR}="hyphen"`)
    expect(result.html).toContain(`${WORD_BODY_TAB_LEADER_GLYPHS_ATTR}="16"`)
    expect(result.html).toContain(`${WORD_BODY_TAB_LEADER_BASELINE_ATTR}="4"`)
    expect(result.html).toContain(`${WORD_BODY_TAB_LEADER_RUN_ATTR}="true"`)
    expect(result.html).toContain('top:4px')
    expect(result.html).toContain('-'.repeat(16))
    expect(result.html).not.toContain('-'.repeat(17))
    // The canonical tab character stays first; no dot glyphs are invented.
    expect(result.html).toContain('\t')
    expect(result.html).not.toContain('.'.repeat(4))
  })
  it('stamps the middle dot glyph (U+00B7) for middleDot stops', () => {
    const result = applyWordBodyTabsInHtml(
      P_WITH_TAB({ version: 1, tabs: [{ position: 1440, alignment: 'left', leader: 'middleDot' }] }, 'ab'),
      { contentWidthPx: 624, measure: fakePatternMeasure })
    expect(result.applied).toBe(1)
    expect(result.html).toContain(`${WORD_BODY_TAB_LEADER_ATTR}="middleDot"`)
    expect(result.html).toContain('·'.repeat(16))
    expect(result.html).not.toContain('·'.repeat(17))
  })
  it('stamps mixed leader kinds only on their own stops', () => {
    const html = `<p data-word-format='${JSON.stringify(PATTERN_TABS())}'>a<span data-word-tab="true">\t</span>` +
      `bc<span data-word-tab="true">\t</span>de<span data-word-tab="true">\t</span>f</p>`
    const result = applyWordBodyTabsInHtml(html, { contentWidthPx: 624, measure: fakePatternMeasure })
    expect(result.applied).toBe(1)
    expect(result.html).toContain(`${WORD_BODY_TAB_LEADER_ATTR}="hyphen"`)
    expect(result.html).toContain(`${WORD_BODY_TAB_LEADER_ATTR}="middleDot"`)
    expect(result.html).not.toContain(`${WORD_BODY_TAB_LEADER_ATTR}="dot"`)
    // The leaderless right stop carries width/stop metadata but no leader.
    expect(result.html).toContain(`${WORD_BODY_TAB_WIDTH_ATTR}="152"`)
    expect(result.html).not.toContain(WORD_BODY_TAB_REFUSED_ATTR)
  })
  it('refuses unknown source leaders before measuring (fatal, never faked)', () => {
    const measured = vi.fn(fakePatternMeasure)
    const format: WordBodyTabParagraphFormat = {
      version: 1, tabs: [{ position: 1440, alignment: 'left', leader: 'unproven' }]
    }
    const result = applyWordBodyTabsInHtml(P_WITH_TAB(format, 'ab'), { contentWidthPx: 624, measure: measured })
    expect(result.refused).toEqual(['unsupported-stop'])
    expect(result.html).toContain(`${WORD_BODY_TAB_REFUSED_ATTR}="unsupported-stop"`)
    expect(measured).not.toHaveBeenCalled()
  })
  it('blocks print with a fatal warning when the glyph metric is unavailable', () => {
    const refusing: typeof measureWordBodyTabParagraph = () => ({ ok: false, reason: 'measurement-unavailable' })
    const { sections, warnings } = canonicalLayoutSections(
      P_WITH_TAB({ version: 1, tabs: [{ position: 1440, alignment: 'left', leader: 'hyphen' }] }, 'ab'),
      DEFAULT_WORD_PAGE_LAYOUT, null, undefined, { measureWordBodyTabParagraph: refusing })
    expect(warnings.map(warning => warning.code)).toEqual(['word-body-tab-measurement-unavailable'])
    expect(layoutWarningsBlockPrint(warnings)).toBe(true)
    expect(sections[0].contentHtml).toContain(`${WORD_BODY_TAB_REFUSED_ATTR}="measurement-unavailable"`)
    expect(sections[0].contentHtml).not.toContain(WORD_BODY_TAB_LEADER_ATTR)
  })
  it('stamps identical leader styling through the canonical layout (preview and PDF share it)', () => {
    const { sections, warnings } = canonicalLayoutSections(
      P_WITH_TAB({ version: 1, tabs: [{ position: 1440, alignment: 'left', leader: 'middleDot' }] }, 'ab'),
      DEFAULT_WORD_PAGE_LAYOUT, null, undefined, { measureWordBodyTabParagraph: fakePatternMeasure })
    expect(warnings).toEqual([])
    expect(sections[0].contentHtml).toContain(`${WORD_BODY_TAB_LEADER_ATTR}="middleDot"`)
    expect(sections[0].contentHtml).toContain(`${WORD_BODY_TAB_LEADER_RUN_ATTR}="true"`)
    expect(sections[0].contentHtml).toContain(`${WORD_BODY_TAB_WIDTH_ATTR}="76"`)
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
function patchFakePatternLayout() {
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
  // Honest fake glyph metric: 5px per glyph from the "loaded font".
  vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockImplementation(function () {
    return {
      font: '',
      measureText: (text: string) => ({ width: text.length * 5 })
    } as unknown as CanvasRenderingContext2D
  })
  // A resolved font shorthand so the default metric accepts the context.
  const original = window.getComputedStyle
  vi.spyOn(window, 'getComputedStyle').mockImplementation(function (this: Window, element: Element) {
    const style = original.call(window, element)
    if ((element as HTMLElement).matches?.('span[data-word-tab="true"]')) {
      Object.defineProperty(style, 'font', { configurable: true, value: 'normal normal 16px serif' })
    }
    return style
  })
}

const editors: Editor[] = []
afterEach(() => {
  while (editors.length) editors.pop()!.destroy()
  vi.restoreAllMocks()
})

const settle = () => new Promise(resolve => setTimeout(resolve, 400))

function patternTabEditor(format: WordBodyTabParagraphFormat | null, before: string, after = 'tail',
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
  patchFakePatternLayout()
  return { editor, limitations }
}

describe('editor hyphen/middleDot leader decorations', () => {
  it.each([
    ['hyphen', '-'], ['middleDot', '·']
  ] as Array<[WordBodyTabLeader, string]>)(
    'paints the %s leader as a display-only decoration with the same gap', async (leader, glyph) => {
      const { editor } = patternTabEditor({ version: 1, tabs: [{ position: 1440, alignment: 'left', leader }] }, 'ab')
      const canonical = JSON.stringify(editor.getJSON())
      await settle()
      const styled = editor.view.dom.querySelector(`[${WORD_BODY_TAB_LEADER_ATTR}="${leader}"]`) as HTMLElement
      expect(styled).not.toBeNull()
      // Gap geometry identical to a leaderless tab at the same stop.
      expect(styled.getAttribute('data-word-body-tab-width')).toBe('76')
      expect(styled.getAttribute('data-word-body-tab-stop')).toBe('96')
      expect(styled.style.width).toBe('76px')
      expect(styled.style.position).toBe('relative')
      // The bounded run of THAT leader's glyphs plus the probed baseline.
      expect(styled.getAttribute(WORD_BODY_TAB_LEADER_GLYPHS_ATTR)).toBe('16')
      expect(styled.getAttribute(WORD_BODY_TAB_LEADER_TEXT_ATTR)).toBe(glyph.repeat(16))
      expect(styled.getAttribute(WORD_BODY_TAB_LEADER_TEXT_ATTR)).not.toContain('.')
      expect(styled.getAttribute(WORD_BODY_TAB_LEADER_BASELINE_ATTR)).toBe('16')
      expect(styled.style.getPropertyValue(WORD_BODY_TAB_LEADER_BASELINE_VAR)).toBe('16px')
      // Display-only: canonical JSON, serialized HTML and history are untouched.
      expect(JSON.stringify(editor.getJSON())).toBe(canonical)
      expect(editor.getHTML()).not.toContain(WORD_BODY_TAB_LEADER_ATTR)
      expect(editor.getHTML()).not.toContain(glyph.repeat(4))
      expect(editor.getHTML()).toContain('data-word-tab="true"')
      expect(editor.can().undo()).toBe(false)
    }
  )
  it('re-paints when the leader KIND changes at the same stops (cache binds the kind)', async () => {
    const { editor } = patternTabEditor({ version: 1, tabs: [{ position: 1440, alignment: 'left', leader: 'dot' }] }, 'ab')
    await settle()
    expect(editor.view.dom.querySelector(`[${WORD_BODY_TAB_LEADER_ATTR}]`)!
      .getAttribute(WORD_BODY_TAB_LEADER_TEXT_ATTR)).toBe('.'.repeat(16))
    editor.commands.updateAttributes('paragraph', {
      wordParagraphFormat: { version: 1, tabs: [{ position: 1440, alignment: 'left', leader: 'hyphen' }] }
    })
    await settle()
    const styled = editor.view.dom.querySelector(`[${WORD_BODY_TAB_LEADER_ATTR}="hyphen"]`) as HTMLElement
    expect(styled).not.toBeNull()
    expect(styled.getAttribute(WORD_BODY_TAB_LEADER_TEXT_ATTR)).toBe('-'.repeat(16))
    expect(styled.getAttribute(WORD_BODY_TAB_LEADER_TEXT_ATTR)).not.toContain('.')
    expect(styled.getAttribute('data-word-body-tab-width')).toBe('76')
  })
  it('does not paint a leader on a leaderless stop at the same positions', async () => {
    const { editor } = patternTabEditor({ version: 1, tabs: [{ position: 1440, alignment: 'left' }] }, 'ab')
    await settle()
    const styled = editor.view.dom.querySelector('[data-word-body-tab-width]') as HTMLElement
    expect(styled).not.toBeNull()
    expect(styled.getAttribute(WORD_BODY_TAB_LEADER_ATTR)).toBeNull()
    expect(styled.getAttribute(WORD_BODY_TAB_LEADER_TEXT_ATTR)).toBeNull()
  })
  it('reports measurement-unavailable when the glyph metric cannot be resolved', async () => {
    const { editor, limitations } = patternTabEditor(
      { version: 1, tabs: [{ position: 1440, alignment: 'left', leader: 'middleDot' }] }, 'ab')
    vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue(null)
    await settle()
    expect(editor.view.dom.querySelector(`[${WORD_BODY_TAB_LEADER_ATTR}]`)).toBeNull()
    expect(limitations.flat()).toContain(WORD_BODY_TAB_EDITOR_LIMITATIONS['measurement-unavailable'])
  })
  it('refuses led paragraphs in gated contexts (numbering stays fatal)', async () => {
    const { editor, limitations } = patternTabEditor(
      { version: 1, tabs: [{ position: 1440, alignment: 'left', leader: 'hyphen' }] }, 'ab', 'tail',
      { wordNumbering: { numId: 1, level: 0 } })
    await settle()
    expect(editor.view.dom.querySelector(`[${WORD_BODY_TAB_LEADER_ATTR}]`)).toBeNull()
    expect(limitations.flat()).toContain(WORD_BODY_TAB_EDITOR_LIMITATIONS['unsupported-context'])
  })
})

describe('pattern leader CSS contract', () => {
  it('ships clipped pseudo-element runs for exactly the admitted leader kinds', () => {
    const css = readFileSync(join(__dirname, '../../src/renderer/styles/global.css'), 'utf8')
    for (const kind of ['dot', 'hyphen', 'middleDot']) {
      expect(css).toContain(`span[data-word-tab="true"][data-word-body-tab-leader="${kind}"]::after`)
      expect(WORD_BODY_TAB_LEADER_CSS).toContain(`[data-word-body-tab-leader="${kind}"]::after`)
    }
    expect(css).toContain('content: attr(data-word-body-tab-leader-text)')
    expect(css).toContain('overflow: hidden')
    expect(css).toContain('top: var(--word-body-tab-leader-baseline, 0px)')
    expect(WORD_BODY_TAB_LEADER_CSS).toContain(WORD_BODY_TAB_LEADER_TEXT_ATTR)
    expect(WORD_BODY_TAB_LEADER_CSS).toContain(`var(${WORD_BODY_TAB_LEADER_BASELINE_VAR},0px)`)
    // No arbitrary-attribute selector: unknown kinds get no rule.
    expect(css).not.toContain('[data-word-body-tab-leader]::after')
  })
  it('keeps the shared gap/run styling helpers unchanged', () => {
    expect(wordBodyTabLeaderSpanCss(76)).toContain('width:76px')
    expect(wordBodyTabLeaderSpanCss(76)).toContain('position:relative')
    expect(wordBodyTabLeaderRunCss(4)).toContain('top:4px')
    expect(wordBodyTabLeaderRunCss(4)).toContain('overflow:hidden')
  })
})
