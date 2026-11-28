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
  applyWordBodyTabsInHtml, measureWordBodyTabLeaderBaseline, measureWordBodyTabParagraph,
  planWordBodyMixedTab, resolveWordBodyTabStopSequence, resolveWordBodyTabStops,
  wordBodyTabLeaderRunCss, wordBodyTabLeaderSpanCss, wordBodyTabStopsPx,
  WORD_BODY_TAB_LEADER_ATTR, WORD_BODY_TAB_LEADER_BASELINE_ATTR, WORD_BODY_TAB_LEADER_BASELINE_VAR,
  WORD_BODY_TAB_LEADER_CSS, WORD_BODY_TAB_LEADER_GLYPH, WORD_BODY_TAB_LEADER_GLYPHS_ATTR,
  WORD_BODY_TAB_LEADER_RUN_ATTR, WORD_BODY_TAB_LEADER_TEXT_ATTR, WORD_BODY_TAB_LIMITS,
  WORD_BODY_TAB_REFUSED_ATTR, WORD_BODY_TAB_STOP_ATTR, WORD_BODY_TAB_WIDTH_ATTR,
  type WordBodyTabLeaderRun, type WordBodyTabParagraphFormat, type WordBodyTabStop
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

/** Dot-led stops: left dot@1440 (96px), right none@4320 (288px), center dot@7200 (480px). */
const DOT_TABS = (order: Array<'left' | 'right' | 'center'> = ['left', 'right', 'center']): WordBodyTabParagraphFormat => {
  const stops = {
    left: { position: 1440, alignment: 'left', leader: 'dot' },
    right: { position: 4320, alignment: 'right' },
    center: { position: 7200, alignment: 'center', leader: 'dot' }
  } as const
  return { version: 1, tabs: order.map(kind => ({ ...stops[kind] })) }
}
const DOT_SEQ: WordBodyTabStop[] = [
  { stopPx: 96, alignment: 'left', leader: 'dot' },
  { stopPx: 288, alignment: 'right' },
  { stopPx: 480, alignment: 'center', leader: 'dot' }
]

const P_WITH_TAB = (format: WordBodyTabParagraphFormat | null, before: string, after = 'tail', extra = '') =>
  `<p${format ? ` data-word-format='${JSON.stringify(format)}'` : ''}${extra}>${before}` +
  `<span data-word-tab="true">\t</span>${after}</p>`

describe('resolveWordBodyTabStopSequence (dot leaders)', () => {
  it('accepts per-stop dot leaders mixed with none/absent on every known kind', () => {
    const resolved = resolveWordBodyTabStopSequence(DOT_TABS(['center', 'right', 'left']))
    expect(resolved).toEqual({ ok: true, stops: DOT_SEQ, stopsPx: [96, 288, 480], alignment: null })
  })
  it('refuses unknown leaders honestly', () => {
    for (const leader of ['unproven', 'dotted']) {
      expect(resolveWordBodyTabStopSequence({ version: 1, tabs: [{ position: 1440, alignment: 'left', leader }] }))
        .toEqual({ ok: false, reason: 'unsupported-stop' })
    }
  })
  it('keeps the legacy uniform/left-only helper contracts leaderless', () => {
    const dot = DOT_TABS(['left'])
    expect(resolveWordBodyTabStops(dot)).toEqual({ ok: false, reason: 'unsupported-stop' })
    expect(wordBodyTabStopsPx(dot)).toEqual({ ok: false, reason: 'unsupported-stop' })
  })
})

describe('planWordBodyMixedTab (dot leaders)', () => {
  it('returns the consumed stop leader with the unchanged gap geometry', () => {
    expect(planWordBodyMixedTab(DOT_SEQ, 20, 40, 624))
      .toEqual({ stopPx: 96, widthPx: 76, alignment: 'left', leader: 'dot' })
    // The leaderless right stop carries no leader property.
    expect(planWordBodyMixedTab(DOT_SEQ, 120, 40, 624))
      .toEqual({ stopPx: 288, widthPx: 128, alignment: 'right' })
    expect(planWordBodyMixedTab(DOT_SEQ, 300, 40, 624))
      .toEqual({ stopPx: 480, widthPx: 160, alignment: 'center', leader: 'dot' })
  })
  it('keeps the first-forward/overlap/right-overflow refusals with dot-led stops', () => {
    const stops: WordBodyTabStop[] = [
      { stopPx: 96, alignment: 'right', leader: 'dot' }, { stopPx: 288, alignment: 'left' }
    ]
    // Negative gap at the dot-led right stop: refuse, never skip ahead.
    expect(planWordBodyMixedTab(stops, 20, 100, 624)).toBeNull()
    expect(planWordBodyMixedTab(DOT_SEQ, 500, 10, 624)).toBeNull()
    expect(planWordBodyMixedTab([{ stopPx: 480, alignment: 'center', leader: 'dot' }], 20, 300, 624)).toBeNull()
  })
})

// --- measureWordBodyTabParagraph dot leader geometry (mocked layout) --------

const rectAt = (top: number, bottom: number, left: number, width: number) => ({
  top, bottom, left, right: left + width, width, height: bottom - top, x: left, y: top, toJSON: () => ({})
}) as DOMRect

/** Fake layout model: 10px per character (times `zoom`), one line at top 0..16. */
function mockDotTabLayout(zoom = 1, options: { wrapSegment?: boolean; paragraphWidth?: number; probeZoom?: number } = {}) {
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
  // The external body probe can have a different scale than the page.
  const lineBottom = 16 * zoom
  vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(function (this: HTMLElement) {
    if (this.matches('span[data-word-tab="true"]')) {
      const left = advanceBefore(this)
      const width = Number.parseFloat(this.style.width || '0') || 0
      return rectAt(0, lineBottom, left * zoom, width * zoom)
    }
    const scale = this.tagName === 'P' ? zoom : options.probeZoom ?? zoom
    return rectAt(0, 16 * scale, 0, (this.tagName === 'P' ? paragraphWidth : 100) * scale)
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

/** Fake dot glyph advance: exactly 5 CSS px per dot. */
const dotAdvance5 = () => 5
/** Fake probed baseline offset: 4 CSS px from baseline to line-box bottom. */
const dotBaseline4 = () => 4
/** Expected leader run under the injected fake metrics: dot ink never descends. */
const dotRun = (glyphs: number) => ({ kind: 'dot' as const, glyphs, baselineOffsetPx: 4, inkDescentPx: 0 })

afterEach(() => {
  vi.restoreAllMocks()
  document.body.innerHTML = ''
})

describe('measureWordBodyTabParagraph (dot leaders)', () => {
  it('fits a bounded dot run of the measured glyph advance into the exact gap', () => {
    mockDotTabLayout()
    const paragraph = liveParagraph(DOT_TABS(['left']), 'ab')
    // advance 20 -> LEFT dot stop 96: gap 76; ceil(76/5) = 16 dots (clipped).
    const result = measureWordBodyTabParagraph(paragraph, [96], {
      stops: [{ stopPx: 96, alignment: 'left', leader: 'dot' }],
      leaderAdvancePx: dotAdvance5, leaderBaselineOffsetPx: dotBaseline4
    })
    expect(result).toEqual({ ok: true, widthsPx: [76], stopsPx: [96], leaders: [dotRun(16)] })
    // The stamped gap geometry is unchanged by the leader.
    const span = paragraph.querySelector('span[data-word-tab="true"]') as HTMLElement
    expect(span.style.width).toBe('76px')
  })
  it('paints leaders per consumed stop kind in a mixed sequence (left/right/center)', () => {
    mockDotTabLayout()
    document.body.innerHTML = `<p data-word-format='${JSON.stringify(DOT_TABS())}'>a` +
      `<span data-word-tab="true">\t</span>bc<span data-word-tab="true">\t</span>de<span data-word-tab="true">\t</span>f</p>`
    const paragraph = document.body.querySelector('p') as HTMLElement
    // Tab 1: advance 10, segment "bc" 20 -> LEFT dot 96: gap 86 -> 18 dots.
    // Tab 2: advance 116, segment "de" 20 -> RIGHT (no leader) 288: gap 152.
    // Tab 3: advance 288, segment "f" 10 -> CENTER dot 480: gap 187 -> 38 dots.
    const result = measureWordBodyTabParagraph(paragraph, [96, 288, 480], {
      stops: DOT_SEQ, leaderAdvancePx: dotAdvance5, leaderBaselineOffsetPx: dotBaseline4
    })
    expect(result).toEqual({
      ok: true, widthsPx: [86, 152, 187], stopsPx: [96, 288, 480],
      leaders: [dotRun(18), null, dotRun(38)]
    })
  })
  it('keeps wrapping tolerance for pure-left sequences without leaders', () => {
    mockDotTabLayout(1, { wrapSegment: true })
    const paragraph = liveParagraph({ version: 1, tabs: [{ position: 1440, alignment: 'left' }] }, 'ab')
    const result = measureWordBodyTabParagraph(paragraph, [96], {
      stops: [{ stopPx: 96, alignment: 'left' }], leaderAdvancePx: dotAdvance5
    })
    expect(result).toEqual({ ok: true, widthsPx: [76], stopsPx: [96] })
  })
  it('requires proven single-line geometry for a dot-led paragraph, even left-only', () => {
    mockDotTabLayout(1, { wrapSegment: true })
    const paragraph = liveParagraph(DOT_TABS(['left']), 'ab')
    const result = measureWordBodyTabParagraph(paragraph, [96], {
      stops: [{ stopPx: 96, alignment: 'left', leader: 'dot' }], leaderAdvancePx: dotAdvance5
    })
    expect(result).toEqual({ ok: false, reason: 'measurement-unavailable' })
    const span = paragraph.querySelector('span[data-word-tab="true"]') as HTMLElement
    expect(span.style.cssText).toBe('')
  })
  it('refuses a hard break inside a dot-led paragraph', () => {
    mockDotTabLayout()
    const paragraph = liveParagraph(DOT_TABS(['left']), 'a<br>b')
    expect(measureWordBodyTabParagraph(paragraph, [96], {
      stops: [{ stopPx: 96, alignment: 'left', leader: 'dot' }], leaderAdvancePx: dotAdvance5
    })).toEqual({ ok: false, reason: 'measurement-unavailable' })
  })
  it('refuses honestly when the dot glyph metric is unavailable or invalid', () => {
    for (const advance of [() => null, () => 0, () => Number.NaN, () => -3]) {
      mockDotTabLayout()
      const paragraph = liveParagraph(DOT_TABS(['left']), 'ab')
      const result = measureWordBodyTabParagraph(paragraph, [96], {
        stops: [{ stopPx: 96, alignment: 'left', leader: 'dot' }],
        leaderAdvancePx: advance as () => number | null
      })
      expect(result).toEqual({ ok: false, reason: 'measurement-unavailable' })
      const span = paragraph.querySelector('span[data-word-tab="true"]') as HTMLElement
      expect(span.style.cssText).toBe('')
      vi.restoreAllMocks()
    }
  })
  it('refuses honestly when no canvas/glyph measurement exists (jsdom default)', () => {
    mockDotTabLayout()
    const paragraph = liveParagraph(DOT_TABS(['left']), 'ab')
    // No leaderAdvancePx injection: the default canvas metric is unavailable
    // in jsdom (no font shorthand, no 2d context), so the paragraph refuses.
    const result = measureWordBodyTabParagraph(paragraph, [96], {
      stops: [{ stopPx: 96, alignment: 'left', leader: 'dot' }]
    })
    expect(result).toEqual({ ok: false, reason: 'measurement-unavailable' })
  })
  it('refuses honestly while fonts are loading', () => {
    mockDotTabLayout()
    const paragraph = liveParagraph(DOT_TABS(['left']), 'ab')
    const original = Object.getOwnPropertyDescriptor(Document.prototype, 'fonts')
    Object.defineProperty(Document.prototype, 'fonts', { configurable: true, value: { status: 'loading' } })
    try {
      expect(measureWordBodyTabParagraph(paragraph, [96], {
        stops: [{ stopPx: 96, alignment: 'left', leader: 'dot' }], leaderAdvancePx: dotAdvance5
      })).toEqual({ ok: false, reason: 'measurement-unavailable' })
    } finally {
      if (original) Object.defineProperty(Document.prototype, 'fonts', original)
      else delete (Document.prototype as { fonts?: unknown }).fonts
    }
  })
  it('enforces the bounded leader glyph budget', () => {
    mockDotTabLayout()
    document.body.innerHTML = `<p data-word-format='${JSON.stringify({
      version: 1,
      tabs: [{ position: 1440, alignment: 'left', leader: 'dot' }, { position: 4320, alignment: 'left', leader: 'dot' }]
    })}'>ab<span data-word-tab="true">\t</span><span data-word-tab="true">\t</span>x</p>`
    const paragraph = document.body.querySelector('p') as HTMLElement
    // Tiny 0.01px advance: gaps 76 + 192 -> 7600 + 19200 glyphs > 8192 budget.
    const result = measureWordBodyTabParagraph(paragraph, [96, 288], {
      stops: [{ stopPx: 96, alignment: 'left', leader: 'dot' }, { stopPx: 288, alignment: 'left', leader: 'dot' }],
      leaderAdvancePx: () => 0.01, leaderBaselineOffsetPx: dotBaseline4
    })
    expect(result).toEqual({ ok: false, reason: 'measurement-unavailable' })
  })
  it('paints nothing for an exact-fit (zero-gap) dot stop', () => {
    mockDotTabLayout()
    // advance 20, segment "tail" 40, RIGHT dot stop at 60: gap exactly 0.
    const stops: WordBodyTabStop[] = [{ stopPx: 60, alignment: 'right', leader: 'dot' }]
    const paragraph = liveParagraph({ version: 1, tabs: [{ position: 900, alignment: 'right', leader: 'dot' }] }, 'ab')
    const result = measureWordBodyTabParagraph(paragraph, [60], { stops, leaderAdvancePx: dotAdvance5 })
    expect(result).toEqual({ ok: true, widthsPx: [0], stopsPx: [60] })
  })
  it('handles consecutive and trailing dot-led tabs', () => {
    mockDotTabLayout()
    document.body.innerHTML = `<p data-word-format='${JSON.stringify({
      version: 1,
      tabs: [{ position: 1440, alignment: 'left', leader: 'dot' }, { position: 4320, alignment: 'left', leader: 'dot' }]
    })}'>ab<span data-word-tab="true">\t</span><span data-word-tab="true">\t</span></p>`
    const paragraph = document.body.querySelector('p') as HTMLElement
    // Tab 1: gap 76 -> 16 dots; tab 2 (trailing): advance 96 -> gap 192 -> 39 dots.
    const result = measureWordBodyTabParagraph(paragraph, [96, 288], {
      stops: [{ stopPx: 96, alignment: 'left', leader: 'dot' }, { stopPx: 288, alignment: 'left', leader: 'dot' }],
      leaderAdvancePx: dotAdvance5, leaderBaselineOffsetPx: dotBaseline4
    })
    expect(result).toEqual({
      ok: true, widthsPx: [76, 192], stopsPx: [96, 288],
      leaders: [dotRun(16), dotRun(39)]
    })
  })
  it('keeps glyph counts and the probed baseline zoom-invariant (CSS px on both axes)', () => {
    mockDotTabLayout(2)
    const paragraph = liveParagraph(DOT_TABS(['left']), 'ab')
    paragraph.style.width = '500px'
    // The DEFAULT baseline probe under the mocked 2x layout: raw rect offset
    // 16*zoom, normalized through the probe's known width back to 16 CSS px.
    const result = measureWordBodyTabParagraph(paragraph, [96], {
      stops: [{ stopPx: 96, alignment: 'left', leader: 'dot' }], leaderAdvancePx: dotAdvance5
    })
    expect(result).toEqual({
      ok: true, widthsPx: [76], stopsPx: [96],
      leaders: [{ kind: 'dot', glyphs: 16, baselineOffsetPx: 16, inkDescentPx: 0 }]
    })
  })
  it('refuses honestly when the baseline metric is unavailable or invalid', () => {
    for (const baseline of [() => null, () => Number.NaN, () => -1]) {
      mockDotTabLayout()
      const paragraph = liveParagraph(DOT_TABS(['left']), 'ab')
      const result = measureWordBodyTabParagraph(paragraph, [96], {
        stops: [{ stopPx: 96, alignment: 'left', leader: 'dot' }],
        leaderAdvancePx: dotAdvance5,
        leaderBaselineOffsetPx: baseline as () => number | null
      })
      expect(result).toEqual({ ok: false, reason: 'measurement-unavailable' })
      const span = paragraph.querySelector('span[data-word-tab="true"]') as HTMLElement
      expect(span.style.cssText).toBe('')
      vi.restoreAllMocks()
      document.body.innerHTML = ''
    }
  })
  it('removes the external baseline probe synchronously on success and refusal', () => {
    mockDotTabLayout()
    const paragraph = liveParagraph(DOT_TABS(['left']), 'ab')
    const ok = measureWordBodyTabParagraph(paragraph, [96], {
      stops: [{ stopPx: 96, alignment: 'left', leader: 'dot' }], leaderAdvancePx: dotAdvance5
    })
    expect(ok.ok).toBe(true)
    expect(document.body.querySelectorAll('[aria-hidden="true"]')).toHaveLength(0)
    expect(document.body.children).toHaveLength(1)
    const refused = measureWordBodyTabParagraph(paragraph, [96], {
      stops: [{ stopPx: 96, alignment: 'left', leader: 'dot' }],
      leaderAdvancePx: dotAdvance5, leaderBaselineOffsetPx: () => null
    })
    expect(refused).toEqual({ ok: false, reason: 'measurement-unavailable' })
    expect(document.body.querySelectorAll('[aria-hidden="true"]')).toHaveLength(0)
    expect(document.body.children).toHaveLength(1)
  })
})

describe('measureWordBodyTabLeaderBaseline', () => {
  it.each([[2, 1], [1, 2], [0.625, 1]])(
    'uses the external probe scale when page scale %s differs from body scale %s',
    (pageZoom, probeZoom) => {
      mockDotTabLayout(pageZoom, { probeZoom })
      const paragraph = liveParagraph(DOT_TABS(['left']), 'ab')
      const span = paragraph.querySelector('span[data-word-tab="true"]') as HTMLElement
      span.style.cssText = 'display:inline-block;white-space:pre;overflow:hidden;width:76px'
      expect(measureWordBodyTabLeaderBaseline(span)).toBe(16)
      expect(document.body.querySelectorAll('[aria-hidden="true"]')).toHaveLength(0)
    }
  )
  it('refuses and cleans up when the external probe triggers a font load', () => {
    mockDotTabLayout()
    const paragraph = liveParagraph(DOT_TABS(['left']), 'ab')
    const span = paragraph.querySelector('span[data-word-tab="true"]') as HTMLElement
    const original = Object.getOwnPropertyDescriptor(Document.prototype, 'fonts')
    Object.defineProperty(Document.prototype, 'fonts', {
      configurable: true,
      value: { get status() { return document.querySelector('[aria-hidden="true"]') ? 'loading' : 'loaded' } }
    })
    try {
      expect(measureWordBodyTabLeaderBaseline(span)).toBeNull()
      expect(document.body.querySelectorAll('[aria-hidden="true"]')).toHaveLength(0)
    } finally {
      if (original) Object.defineProperty(Document.prototype, 'fonts', original)
      else delete (Document.prototype as { fonts?: unknown }).fonts
    }
  })
  it('refuses honestly without a resolvable font or usable probe geometry', () => {
    // Bare jsdom: no computed font shorthand and zero-rect probes refuse.
    const paragraph = liveParagraph(DOT_TABS(['left']), 'ab')
    const span = paragraph.querySelector('span[data-word-tab="true"]') as HTMLElement
    expect(measureWordBodyTabLeaderBaseline(span)).toBeNull()
    expect(document.body.querySelectorAll('[aria-hidden="true"]')).toHaveLength(0)
  })
  it('probes the baseline offset through the dot plus zero-size marker, zoom-normalized', () => {
    for (const zoom of [1, 2]) {
      mockDotTabLayout(zoom)
      const paragraph = liveParagraph(DOT_TABS(['left']), 'ab')
      paragraph.style.width = '500px'
      const span = paragraph.querySelector('span[data-word-tab="true"]') as HTMLElement
      span.style.cssText = 'display:inline-block;white-space:pre;overflow:hidden;width:76px'
      // probe bottom 16*zoom, marker top 0 -> 16*zoom, normalized by zoom.
      expect(measureWordBodyTabLeaderBaseline(span)).toBe(16)
      expect(document.body.querySelectorAll('[aria-hidden="true"]')).toHaveLength(0)
      vi.restoreAllMocks()
      document.body.innerHTML = ''
    }
  })
})

// --- Print/PDF derived HTML stamping -----------------------------------------

describe('applyWordBodyTabsInHtml (dot leaders)', () => {
  /** Sequence-aware fake measure that reports dot leaders for dot stops. */
  const fakeDotMeasure: typeof measureWordBodyTabParagraph = (paragraph, stopsPx, options) => {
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
    // After a tab, its following segment renders INSIDE the geometry the plan
    // already accounted for; its text must not advance twice.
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
        leaders.push(plan.leader === 'dot' && plan.widthPx > 0
          ? { kind: 'dot', glyphs: Math.ceil(plan.widthPx / 5), baselineOffsetPx: 4, inkDescentPx: 0 } : null)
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

  it('stamps the clipped dot run and leader metadata with unchanged gap geometry', () => {
    const result = applyWordBodyTabsInHtml(P_WITH_TAB(DOT_TABS(['left']), 'ab'), {
      contentWidthPx: 624, measure: fakeDotMeasure
    })
    expect(result.applied).toBe(1)
    expect(result.refused).toEqual([])
    // Same gap/stop geometry as a leaderless tab.
    expect(result.html).toContain(`${WORD_BODY_TAB_WIDTH_ATTR}="76"`)
    expect(result.html).toContain(`${WORD_BODY_TAB_STOP_ATTR}="96"`)
    expect(result.html).toContain('width:76px')
    expect(result.html).toContain('position:relative')
    // Display-only leader metadata and the bounded clipped run (16 dots),
    // shifted down by the probed baseline offset.
    expect(result.html).toContain(`${WORD_BODY_TAB_LEADER_ATTR}="dot"`)
    expect(result.html).toContain(`${WORD_BODY_TAB_LEADER_GLYPHS_ATTR}="16"`)
    expect(result.html).toContain(`${WORD_BODY_TAB_LEADER_BASELINE_ATTR}="4"`)
    expect(result.html).toContain(`${WORD_BODY_TAB_LEADER_RUN_ATTR}="true"`)
    expect(result.html).toContain('top:4px')
    expect(result.html).toContain('overflow:hidden')
    expect(result.html).toContain(WORD_BODY_TAB_LEADER_GLYPH.repeat(16))
    expect(result.html).not.toContain(WORD_BODY_TAB_LEADER_GLYPH.repeat(17))
    // The canonical tab character and format attribute survive untouched.
    expect(result.html).toContain('\t')
    expect(result.html).toContain('data-word-format')
    expect(result.html).not.toContain(WORD_BODY_TAB_REFUSED_ATTR)
  })
  it('stamps leaders only on dot stops in a mixed sequence', () => {
    const html = `<p data-word-format='${JSON.stringify(DOT_TABS())}'>a<span data-word-tab="true">\t</span>` +
      `bc<span data-word-tab="true">\t</span>de<span data-word-tab="true">\t</span>f</p>`
    const result = applyWordBodyTabsInHtml(html, { contentWidthPx: 624, measure: fakeDotMeasure })
    expect(result.applied).toBe(1)
    const leaders = result.html.split(WORD_BODY_TAB_LEADER_ATTR + '="dot"').length - 1
    expect(leaders).toBe(2)
    expect(result.html).toContain(`${WORD_BODY_TAB_LEADER_GLYPHS_ATTR}="18"`)
    expect(result.html).toContain(`${WORD_BODY_TAB_LEADER_GLYPHS_ATTR}="38"`)
    // The leaderless right stop carries width/stop metadata but no leader.
    expect(result.html).toContain(`${WORD_BODY_TAB_WIDTH_ATTR}="152"`)
  })
  it('refuses dot-led tabs with a fatal mark when the glyph metric is unavailable', () => {
    const refusing: typeof measureWordBodyTabParagraph = () => ({ ok: false, reason: 'measurement-unavailable' })
    const result = applyWordBodyTabsInHtml(P_WITH_TAB(DOT_TABS(['left']), 'ab'), {
      contentWidthPx: 624, measure: refusing
    })
    expect(result.applied).toBe(0)
    expect(result.refused).toEqual(['measurement-unavailable'])
    expect(result.html).toContain(`${WORD_BODY_TAB_REFUSED_ATTR}="measurement-unavailable"`)
    expect(result.html).not.toContain(WORD_BODY_TAB_LEADER_ATTR)
  })
  it('refuses unknown source leaders before measuring (fatal, never faked)', () => {
    const measured = vi.fn(fakeDotMeasure)
    const format: WordBodyTabParagraphFormat = {
      version: 1, tabs: [{ position: 1440, alignment: 'left', leader: 'unproven' }]
    }
    const result = applyWordBodyTabsInHtml(P_WITH_TAB(format, 'ab'), { contentWidthPx: 624, measure: measured })
    expect(result.refused).toEqual(['unsupported-stop'])
    expect(result.html).toContain(`${WORD_BODY_TAB_REFUSED_ATTR}="unsupported-stop"`)
    expect(measured).not.toHaveBeenCalled()
  })
  it('blocks print with a fatal warning through the canonical layout', () => {
    const refusing: typeof measureWordBodyTabParagraph = () => ({ ok: false, reason: 'measurement-unavailable' })
    const { sections, warnings } = canonicalLayoutSections(P_WITH_TAB(DOT_TABS(['left']), 'ab'),
      DEFAULT_WORD_PAGE_LAYOUT, null, undefined, { measureWordBodyTabParagraph: refusing })
    expect(warnings.map(warning => warning.code)).toEqual(['word-body-tab-measurement-unavailable'])
    expect(layoutWarningsBlockPrint(warnings)).toBe(true)
    expect(sections[0].contentHtml).toContain(`${WORD_BODY_TAB_REFUSED_ATTR}="measurement-unavailable"`)
    expect(sections[0].contentHtml).not.toContain(WORD_BODY_TAB_LEADER_ATTR)
  })
  it('stamps identical leader styling through the canonical layout (preview and PDF share it)', () => {
    const { sections, warnings } = canonicalLayoutSections(P_WITH_TAB(DOT_TABS(['left']), 'ab'),
      DEFAULT_WORD_PAGE_LAYOUT, null, undefined, { measureWordBodyTabParagraph: fakeDotMeasure })
    expect(warnings).toEqual([])
    expect(sections[0].contentHtml).toContain(`${WORD_BODY_TAB_LEADER_ATTR}="dot"`)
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
function patchFakeDotLayout() {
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
  // Honest fake glyph metric: 5px per dot from the "loaded font".
  vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockImplementation(function (this: HTMLCanvasElement) {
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

function dotTabEditor(format: WordBodyTabParagraphFormat | null, before: string, after = 'tail',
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
  patchFakeDotLayout()
  return { editor, limitations }
}

describe('editor dot leader decorations', () => {
  it('paints the dot leader as a display-only decoration with the same gap', async () => {
    const { editor } = dotTabEditor(DOT_TABS(['left']), 'ab')
    const canonical = JSON.stringify(editor.getJSON())
    await settle()
    const styled = editor.view.dom.querySelector(`[${WORD_BODY_TAB_LEADER_ATTR}="dot"]`) as HTMLElement
    expect(styled).not.toBeNull()
    // Gap geometry identical to a leaderless tab at the same stop.
    expect(styled.getAttribute('data-word-body-tab-width')).toBe('76')
    expect(styled.getAttribute('data-word-body-tab-stop')).toBe('96')
    expect(styled.style.width).toBe('76px')
    expect(styled.style.position).toBe('relative')
    // The bounded run: ceil(76/5) = 16 dots carried on a decoration attribute,
    // plus the probed baseline offset (mocked probe geometry: 16 CSS px) as an
    // attribute and as the CSS variable the pseudo-element shifts down by.
    expect(styled.getAttribute(WORD_BODY_TAB_LEADER_GLYPHS_ATTR)).toBe('16')
    expect(styled.getAttribute(WORD_BODY_TAB_LEADER_TEXT_ATTR)).toBe(WORD_BODY_TAB_LEADER_GLYPH.repeat(16))
    expect(styled.getAttribute(WORD_BODY_TAB_LEADER_BASELINE_ATTR)).toBe('16')
    // jsdom normalizes custom property serialization with a space after ':'.
    expect(styled.getAttribute('style')).toContain(`${WORD_BODY_TAB_LEADER_BASELINE_VAR}: 16px`)
    expect(styled.style.getPropertyValue(WORD_BODY_TAB_LEADER_BASELINE_VAR)).toBe('16px')
    // Display-only: canonical JSON, serialized HTML and history are untouched.
    expect(JSON.stringify(editor.getJSON())).toBe(canonical)
    expect(editor.getHTML()).not.toContain(WORD_BODY_TAB_LEADER_ATTR)
    expect(editor.getHTML()).not.toContain(WORD_BODY_TAB_LEADER_GLYPH.repeat(4))
    expect(editor.getHTML()).toContain('data-word-tab="true"')
    expect(editor.can().undo()).toBe(false)
  })
  it('recomputes the run on reflow and keeps stale cache entries out', async () => {
    const { editor } = dotTabEditor(DOT_TABS(['left']), 'ab')
    await settle()
    expect(editor.view.dom.querySelector(`[${WORD_BODY_TAB_LEADER_ATTR}]`)!.getAttribute(WORD_BODY_TAB_LEADER_GLYPHS_ATTR)).toBe('16')
    editor.commands.insertContentAt(1, 'xxxx')
    await settle()
    const styled = editor.view.dom.querySelector(`[${WORD_BODY_TAB_LEADER_ATTR}]`) as HTMLElement
    // Gap 96-60=36 -> ceil(36/5) = 8 dots.
    expect(styled.style.width).toBe('36px')
    expect(styled.getAttribute(WORD_BODY_TAB_LEADER_GLYPHS_ATTR)).toBe('8')
    expect(styled.getAttribute(WORD_BODY_TAB_LEADER_TEXT_ATTR)).toBe(WORD_BODY_TAB_LEADER_GLYPH.repeat(8))
  })
  it('does not paint a leader on a leaderless stop at the same positions', async () => {
    const { editor } = dotTabEditor({ version: 1, tabs: [{ position: 1440, alignment: 'left' }] }, 'ab')
    await settle()
    const styled = editor.view.dom.querySelector('[data-word-body-tab-width]') as HTMLElement
    expect(styled).not.toBeNull()
    expect(styled.getAttribute(WORD_BODY_TAB_LEADER_ATTR)).toBeNull()
    expect(styled.getAttribute(WORD_BODY_TAB_LEADER_TEXT_ATTR)).toBeNull()
  })
  it('reports measurement-unavailable when the glyph metric cannot be resolved', async () => {
    const { editor, limitations } = dotTabEditor(DOT_TABS(['left']), 'ab')
    // Null the canvas 2d context before the first scheduled measurement pass:
    // without a real glyph metric the leader is refused, never faked.
    vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue(null)
    await settle()
    expect(editor.view.dom.querySelector(`[${WORD_BODY_TAB_LEADER_ATTR}]`)).toBeNull()
    expect(limitations.flat()).toContain(WORD_BODY_TAB_EDITOR_LIMITATIONS['measurement-unavailable'])
  })
  it('refuses dot-led paragraphs in gated contexts (numbering stays fatal)', async () => {
    const { editor, limitations } = dotTabEditor(DOT_TABS(['left']), 'ab', 'tail', { wordNumbering: { numId: 1, level: 0 } })
    await settle()
    expect(editor.view.dom.querySelector(`[${WORD_BODY_TAB_LEADER_ATTR}]`)).toBeNull()
    expect(limitations.flat()).toContain(WORD_BODY_TAB_EDITOR_LIMITATIONS['unsupported-context'])
  })
})

describe('leader CSS contract', () => {
  it('ships the clipped pseudo-element run in the global editor/preview stylesheet', () => {
    const css = readFileSync(join(__dirname, '../../src/renderer/styles/global.css'), 'utf8')
    expect(css).toContain('span[data-word-tab="true"][data-word-body-tab-leader="dot"]::after')
    expect(css).toContain('content: attr(data-word-body-tab-leader-text)')
    expect(css).toContain('overflow: hidden')
    // The pseudo run is shifted down by the probed baseline offset variable.
    expect(css).toContain('top: var(--word-body-tab-leader-baseline, 0px)')
    // The exported embeddable rule matches the same contract.
    expect(WORD_BODY_TAB_LEADER_CSS).toContain(WORD_BODY_TAB_LEADER_TEXT_ATTR)
    expect(WORD_BODY_TAB_LEADER_CSS).toContain('overflow:hidden')
    expect(WORD_BODY_TAB_LEADER_CSS).toContain(`var(${WORD_BODY_TAB_LEADER_BASELINE_VAR},0px)`)
  })
  it('keeps the leader glyph a single dot and the budget bounded', () => {
    expect(WORD_BODY_TAB_LEADER_GLYPH).toBe('.')
    expect(WORD_BODY_TAB_LIMITS.leaderGlyphs).toBeGreaterThan(0)
    expect(wordBodyTabLeaderSpanCss(76)).toContain('width:76px')
    expect(wordBodyTabLeaderSpanCss(76)).toContain('position:relative')
    // The print run carries the probed baseline offset inline (no stylesheet).
    expect(wordBodyTabLeaderRunCss(4)).toContain('top:4px')
    expect(wordBodyTabLeaderRunCss(4)).toContain('overflow:hidden')
  })
})
