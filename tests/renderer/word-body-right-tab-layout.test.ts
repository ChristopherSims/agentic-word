// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { Editor, Extension, Node as TiptapNode } from '@tiptap/core'
import StarterKit from '../../src/shared/editor-starter-kit'
import { EditorPagination } from '../../src/renderer/extensions/editor-pagination'
import {
  measureWordBodyTabDecorations, WORD_BODY_TAB_EDITOR_LIMITATIONS
} from '../../src/renderer/extensions/word-body-tab'
import {
  applyWordBodyTabsInHtml, measureWordBodyTabParagraph, planWordBodyMixedTab, planWordBodyRightTab,
  resolveWordBodyTabStops,
  wordBodyTabSpanCss, wordBodyTabStopsPx, WORD_BODY_TAB_ATTR, WORD_BODY_TAB_REFUSED_ATTR,
  WORD_BODY_TAB_STOP_ATTR, WORD_BODY_TAB_WIDTH_ATTR, type WordBodyTabParagraphFormat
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

const TABS = (twips: number[], alignment = 'right'): WordBodyTabParagraphFormat =>
  ({ version: 1, tabs: twips.map(position => ({ position, alignment })) })

const P_WITH_TAB = (format: WordBodyTabParagraphFormat | null, before: string, after = 'tail', extra = '') =>
  `<p${format ? ` data-word-format='${JSON.stringify(format)}'` : ''}${extra}>${before}` +
  `<span data-word-tab="true">\t</span>${after}</p>`

describe('resolveWordBodyTabStops', () => {
  it('accepts a uniform explicit right stop set and converts twips to px', () => {
    expect(resolveWordBodyTabStops(TABS([4320, 1440]))).toEqual({ ok: true, alignment: 'right', stopsPx: [96, 288] })
  })
  it('accepts a uniform explicit left stop set with the left discriminator', () => {
    expect(resolveWordBodyTabStops(TABS([1440], 'left'))).toEqual({ ok: true, alignment: 'left', stopsPx: [96] })
  })
  it('refuses mixed alignments instead of reconciling them', () => {
    const mixed: WordBodyTabParagraphFormat = {
      version: 1,
      tabs: [{ position: 1440, alignment: 'left' }, { position: 4320, alignment: 'right' }]
    }
    expect(resolveWordBodyTabStops(mixed)).toEqual({ ok: false, reason: 'unsupported-stop' })
  })
  it('accepts a uniform explicit center stop set (laid out by the center planner)', () => {
    expect(resolveWordBodyTabStops(TABS([4320, 1440], 'center'))).toEqual({ ok: true, alignment: 'center', stopsPx: [96, 288] })
  })
  it('refuses decimal/bar/clear stops, leaders and duplicates', () => {
    expect(resolveWordBodyTabStops(TABS([1440], 'decimal'))).toEqual({ ok: false, reason: 'unsupported-stop' })
    expect(resolveWordBodyTabStops(TABS([1440], 'bar'))).toEqual({ ok: false, reason: 'unsupported-stop' })
    expect(resolveWordBodyTabStops({ version: 1, tabs: [{ position: 1440, alignment: 'right', leader: 'dot' }] }))
      .toEqual({ ok: false, reason: 'unsupported-stop' })
    expect(resolveWordBodyTabStops(TABS([1440, 1440]))).toEqual({ ok: false, reason: 'unsupported-stop' })
  })
  it('refuses a missing or empty stop set instead of guessing Word defaults', () => {
    expect(resolveWordBodyTabStops(null)).toEqual({ ok: false, reason: 'no-explicit-stops' })
    expect(resolveWordBodyTabStops({ version: 1 })).toEqual({ ok: false, reason: 'no-explicit-stops' })
    expect(resolveWordBodyTabStops({ version: 1, tabs: [] })).toEqual({ ok: false, reason: 'no-explicit-stops' })
  })
  it('keeps the legacy left-only helper contract unchanged (right sets still refuse there)', () => {
    expect(wordBodyTabStopsPx(TABS([1440], 'right'))).toEqual({ ok: false, reason: 'unsupported-stop' })
    expect(wordBodyTabStopsPx(TABS([4320, 1440], 'left'))).toEqual({ ok: true, stopsPx: [96, 288] })
  })
})

describe('planWordBodyRightTab', () => {
  const stops = [96, 288, 480]
  it('lands the following segment right edge on the first strictly-forward stop', () => {
    expect(planWordBodyRightTab(stops, 20, 40, 624)).toEqual({ stopPx: 96, widthPx: 36 })
  })
  it('skips stops the preceding advance already passed', () => {
    expect(planWordBodyRightTab(stops, 120, 40, 624)).toEqual({ stopPx: 288, widthPx: 128 })
  })
  it('treats a stop the advance merely touches as not forward', () => {
    expect(planWordBodyRightTab(stops, 96, 40, 624)).toEqual({ stopPx: 288, widthPx: 152 })
  })
  it('accepts an exact fit with a zero gap', () => {
    expect(planWordBodyRightTab(stops, 20, 76, 624)).toEqual({ stopPx: 96, widthPx: 0 })
  })
  it('refuses a segment that cannot fit a nonnegative gap instead of skipping ahead', () => {
    // 20 + 100 = 120 overruns the 96 stop; the 288 stop would fit but must not be used.
    expect(planWordBodyRightTab(stops, 20, 100, 624)).toBeNull()
  })
  it('returns null when no stop is strictly forward', () => {
    expect(planWordBodyRightTab(stops, 500, 10, 624)).toBeNull()
  })
  it('returns null when the only forward stop is outside the content width', () => {
    expect(planWordBodyRightTab(stops, 400, 10, 300)).toBeNull()
  })
  it('rejects invalid geometry input', () => {
    expect(planWordBodyRightTab([], 0, 0, 624)).toBeNull()
    expect(planWordBodyRightTab(stops, -1, 0, 624)).toBeNull()
    expect(planWordBodyRightTab(stops, 0, -1, 624)).toBeNull()
    expect(planWordBodyRightTab(stops, 0, 0, 0)).toBeNull()
  })
})

/**
 * Alignment-aware fake font: exactly 10px per character; a right tab advances
 * to its stop minus the measured following segment. Records the alignment the
 * caller handed in so tests can prove the planner discriminator flows.
 */
const fakeRightMeasure = (record?: { alignments: unknown[] }): typeof measureWordBodyTabParagraph =>
  (paragraph, stopsPx, options) => {
    record?.alignments.push(options?.alignment)
    const contentWidth = options?.contentWidthPx ?? 624
    const segmentWidth = (span: Element): number => {
      let width = 0
      let node: ChildNode | null = span.nextSibling
      const walk = (current: ChildNode): boolean => {
        if (current.nodeType === 1 && (current as HTMLElement).matches('span[data-word-tab="true"]')) return true
        if (current.nodeType === 3) width += (current.nodeValue ?? '').length * 10
        else current.childNodes.forEach(child => { if (!walk(child)) return })
        return false
      }
      while (node) {
        if (walk(node)) break
        node = node.nextSibling
      }
      return width
    }
    const widthsPx: number[] = []
    const stopsUsed: number[] = []
    let advance = 0
    // After a right tab the following segment renders INSIDE the gap..stop
    // span and its right edge lands on the stop, so the next tab's advance is
    // the stop itself; segment text must not advance past it.
    let insideRightSegment = false
    const walk = (node: ChildNode): void => {
      if (node.nodeType === 3) {
        if (!insideRightSegment) advance += (node.nodeValue ?? '').length * 10
        return
      }
      if (node.nodeType !== 1) return
      const element = node as HTMLElement
      if (element.matches('span[data-word-tab="true"]')) {
        insideRightSegment = false
        const plan = options?.alignment === 'right'
          ? planWordBodyRightTab(stopsPx, advance, segmentWidth(element), contentWidth)
          : null
        if (!plan) throw new Error('out-of-stops')
        widthsPx.push(plan.widthPx)
        stopsUsed.push(plan.stopPx)
        advance = plan.stopPx
        insideRightSegment = options?.alignment === 'right'
        return
      }
      element.childNodes.forEach(walk)
    }
    try {
      paragraph.childNodes.forEach(walk)
    } catch {
      return { ok: false, reason: 'out-of-stops' }
    }
    return { ok: true, widthsPx, stopsPx: stopsUsed }
  }

/**
 * Sequence-aware fake font (10px per character): each tab plans against the
 * FIRST strictly-forward stop using THAT stop's own alignment; the advance
 * after a tab is where its following segment ends (left: stop + segment,
 * right: stop, center: stop + segment / 2).
 */
const fakeMixedMeasure = (record?: { sequences: unknown[] }): typeof measureWordBodyTabParagraph =>
  (paragraph, stopsPx, options) => {
    record?.sequences.push(options?.stops?.map(stop => `${stop.stopPx}:${stop.alignment}`) ?? null)
    const contentWidth = options?.contentWidthPx ?? 624
    const sequence = options?.stops ?? stopsPx.map(stopPx => ({ stopPx, alignment: options?.alignment ?? 'left' as const }))
    const segmentWidth = (span: Element): number => {
      let width = 0
      let node: ChildNode | null = span.nextSibling
      const walk = (current: ChildNode): boolean => {
        if (current.nodeType === 1 && (current as HTMLElement).matches('span[data-word-tab="true"]')) return true
        if (current.nodeType === 3) width += (current.nodeValue ?? '').length * 10
        else current.childNodes.forEach(child => { if (!walk(child)) return })
        return false
      }
      while (node) {
        if (walk(node)) break
        node = node.nextSibling
      }
      return width
    }
    const widthsPx: number[] = []
    const stopsUsed: number[] = []
    let advance = 0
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
        const plan = planWordBodyMixedTab(sequence, advance, segment, contentWidth)
        if (!plan) throw new Error('out-of-stops')
        widthsPx.push(plan.widthPx)
        stopsUsed.push(plan.stopPx)
        advance = plan.alignment === 'left' ? plan.stopPx + segment
          : plan.alignment === 'right' ? plan.stopPx
            : plan.stopPx + segment / 2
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
    return { ok: true, widthsPx, stopsPx: stopsUsed }
  }

describe('applyWordBodyTabsInHtml (right stops)', () => {
  it('stamps the gap so the following segment right edge lands on the stop', () => {
    const record = { alignments: [] as unknown[] }
    const result = applyWordBodyTabsInHtml(P_WITH_TAB(TABS([4320]), 'ab'),
      { contentWidthPx: 624, measure: fakeRightMeasure(record) })
    expect(record.alignments).toEqual(['right'])
    expect(result.applied).toBe(1)
    expect(result.refused).toEqual([])
    // advance 20 + gap + tail 40 = 288 -> gap 228.
    expect(result.html).toContain(`${WORD_BODY_TAB_WIDTH_ATTR}="228"`)
    expect(result.html).toContain(`${WORD_BODY_TAB_STOP_ATTR}="288"`)
    expect(result.html).toContain('width:228px')
    expect(result.html).not.toContain(WORD_BODY_TAB_REFUSED_ATTR)
  })
  it('plans multiple right tabs against sequential advances', () => {
    const html = `<p data-word-format='${JSON.stringify(TABS([1440, 4320]))}'>ab<span data-word-tab="true">\t</span>` +
      `cd<span data-word-tab="true">\t</span>x</p>`
    const result = applyWordBodyTabsInHtml(html, { contentWidthPx: 624, measure: fakeRightMeasure() })
    expect(result.applied).toBe(1)
    // Tab 1: advance 20, segment "cd" 20 -> gap 96-40=56, "cd" ends at 96.
    // Tab 2: advance 96 (segment right edge), segment "x" 10 -> gap 182.
    expect(result.html).toContain(`${WORD_BODY_TAB_WIDTH_ATTR}="56"`)
    expect(result.html).toContain(`${WORD_BODY_TAB_WIDTH_ATTR}="182"`)
    expect(result.html).toContain(`${WORD_BODY_TAB_STOP_ATTR}="288"`)
  })
  it('handles consecutive tabs and a trailing tab (empty segments)', () => {
    const html = `<p data-word-format='${JSON.stringify(TABS([1440, 4320]))}'>ab<span data-word-tab="true">\t</span>` +
      `<span data-word-tab="true">\t</span>x</p>`
    const result = applyWordBodyTabsInHtml(html, { contentWidthPx: 624, measure: fakeRightMeasure() })
    expect(result.applied).toBe(1)
    // Tab 1: advance 20, empty segment -> gap 76. Tab 2: advance 96, segment "x" 10 -> gap 182.
    expect(result.html).toContain(`${WORD_BODY_TAB_WIDTH_ATTR}="76"`)
    expect(result.html).toContain(`${WORD_BODY_TAB_WIDTH_ATTR}="182"`)
    const trailing = applyWordBodyTabsInHtml(P_WITH_TAB(TABS([1440]), 'ab', ''),
      { contentWidthPx: 624, measure: fakeRightMeasure() })
    expect(trailing.applied).toBe(1)
    expect(trailing.html).toContain(`${WORD_BODY_TAB_WIDTH_ATTR}="76"`)
  })
  it('measures supported marks inside the following segment', () => {
    const html = `<p data-word-format='${JSON.stringify(TABS([4320]))}'>a<strong>b</strong><span data-word-tab="true">\t</span>` +
      `<em>tail</em></p>`
    const result = applyWordBodyTabsInHtml(html, { contentWidthPx: 624, measure: fakeRightMeasure() })
    expect(result.applied).toBe(1)
    expect(result.html).toContain(`${WORD_BODY_TAB_WIDTH_ATTR}="228"`)
    expect(result.html).toContain('<em>tail</em>')
  })
  it('refuses a tail that cannot fit a nonnegative gap (no skip-ahead, no fallback)', () => {
    const result = applyWordBodyTabsInHtml(P_WITH_TAB(TABS([1440, 4320]), 'ab', 'x'.repeat(30)),
      { contentWidthPx: 624, measure: fakeRightMeasure() })
    expect(result.applied).toBe(0)
    expect(result.refused).toEqual(['out-of-stops'])
    expect(result.html).toContain(`${WORD_BODY_TAB_REFUSED_ATTR}="out-of-stops"`)
    expect(result.html).not.toContain(WORD_BODY_TAB_WIDTH_ATTR)
  })
  it('applies mixed stop alignments, each tab using its first forward stop kind', () => {
    const measured = vi.fn(fakeMixedMeasure())
    const format: WordBodyTabParagraphFormat = {
      version: 1,
      tabs: [{ position: 1440, alignment: 'left' }, { position: 4320, alignment: 'right' }]
    }
    const result = applyWordBodyTabsInHtml(P_WITH_TAB(format, 'ab'), { contentWidthPx: 624, measure: measured })
    expect(measured).toHaveBeenCalled()
    expect(result.applied).toBe(1)
    expect(result.refused).toEqual([])
    // Advance 20 -> first strictly-forward stop is the LEFT stop at 96: gap 76.
    expect(result.html).toContain(`${WORD_BODY_TAB_WIDTH_ATTR}="76"`)
    expect(result.html).toContain(`${WORD_BODY_TAB_STOP_ATTR}="96"`)
    expect(result.html).not.toContain(WORD_BODY_TAB_REFUSED_ATTR)
  })
  it('refuses right tabs in gated contexts without measuring', () => {
    const measured = vi.fn(fakeRightMeasure())
    const html = `<table><tr><td>${P_WITH_TAB(TABS([4320]), 'ab')}</td></tr></table>`
    const result = applyWordBodyTabsInHtml(html, { contentWidthPx: 624, measure: measured })
    expect(result.refused).toEqual(['unsupported-context'])
    expect(measured).not.toHaveBeenCalled()
  })
  it('never mutates the input HTML string or canonical format attribute', () => {
    const input = P_WITH_TAB(TABS([4320]), 'ab')
    const snapshot = String(input)
    const result = applyWordBodyTabsInHtml(input, { contentWidthPx: 624, measure: fakeRightMeasure() })
    expect(input).toBe(snapshot)
    expect(result.html).toContain('data-word-format')
    expect(result.html).toContain(WORD_BODY_TAB_ATTR)
  })
})

// --- measureWordBodyTabParagraph right geometry against a mocked layout ----

const rectAt = (top: number, bottom: number, left: number, width: number) => ({
  top, bottom, left, right: left + width, width, height: bottom - top, x: left, y: top, toJSON: () => ({})
}) as DOMRect

/**
 * Fake layout model: 10px per character (times `zoom`), tab spans contribute
 * their stamped inline width, everything on one line at top 0..16.
 */
function mockRightTabLayout(zoom = 1, options: { wrapSegment?: boolean; paragraphWidth?: number; textOffsetY?: number } = {}) {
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
  vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(function (this: HTMLElement) {
    if (this.matches('span[data-word-tab="true"]')) {
      const left = advanceBefore(this)
      const width = Number.parseFloat(this.style.width || '0') || 0
      return rectAt(0, 16, left * zoom, width * zoom)
    }
    return rectAt(0, 16, 0, (this.tagName === 'P' ? paragraphWidth : 100) * zoom)
  })
  const rangeBounds = (range: Range): { width: number; rects: DOMRect[] } => {
    const width = range.toString().length * 10 * zoom
    if (options.wrapSegment && width > 0) {
      return { width, rects: [rectAt(0, 16, 0, width / 2), rectAt(16, 32, 0, width / 2)] }
    }
    const y = options.textOffsetY ?? 0
    return { width, rects: width > 0 ? [rectAt(y, 16 + y, 0, width)] : [] }
  }
  const rangeProto = Range.prototype as unknown as Record<string, unknown>
  if (typeof rangeProto.getBoundingClientRect !== 'function') rangeProto.getBoundingClientRect = () => rectAt(0, 0, 0, 0)
  if (typeof rangeProto.getClientRects !== 'function') rangeProto.getClientRects = () => [] as unknown as DOMRectList
  vi.spyOn(Range.prototype, 'getBoundingClientRect').mockImplementation(function (this: Range) {
    const { width } = rangeBounds(this)
    return rectAt(0, 16, 0, width)
  })
  vi.spyOn(Range.prototype, 'getClientRects').mockImplementation(function (this: Range) {
    return rangeBounds(this).rects as unknown as DOMRectList
  })
}

const liveParagraph = (format: WordBodyTabParagraphFormat, before: string, after = 'tail'): HTMLElement => {
  document.body.innerHTML = P_WITH_TAB(format, before, after)
  return document.body.querySelector('p') as HTMLElement
}

afterEach(() => {
  vi.restoreAllMocks()
  document.body.innerHTML = ''
})

describe('measureWordBodyTabParagraph (right stops, live geometry)', () => {
  it('does not treat missing rectangles for nonempty text as an empty segment', () => {
    mockRightTabLayout()
    vi.mocked(Range.prototype.getClientRects).mockReturnValue([] as unknown as DOMRectList)
    const paragraph = liveParagraph(TABS([4320]), 'ab')
    expect(measureWordBodyTabParagraph(paragraph, [288], { alignment: 'right' }))
      .toEqual({ ok: false, reason: 'measurement-unavailable' })
  })
  it('refuses a hard break before the tab as well as inside its following segment', () => {
    mockRightTabLayout()
    const paragraph = liveParagraph(TABS([4320]), 'a<br>b')
    expect(measureWordBodyTabParagraph(paragraph, [288], { alignment: 'right' }))
      .toEqual({ ok: false, reason: 'measurement-unavailable' })
  })
  it('accepts glyph boxes offset from the inline-block baseline on the same line', () => {
    mockRightTabLayout(1, { textOffsetY: 3 })
    const paragraph = liveParagraph(TABS([4320]), 'ab')
    expect(measureWordBodyTabParagraph(paragraph, [288], { alignment: 'right' }).ok).toBe(true)
  })
  it('measures the following segment so its right edge lands on the stop', () => {
    mockRightTabLayout()
    const paragraph = liveParagraph(TABS([4320]), 'ab')
    const result = measureWordBodyTabParagraph(paragraph, [288], { alignment: 'right' })
    expect(result).toEqual({ ok: true, widthsPx: [228], stopsPx: [288] })
    const span = paragraph.querySelector('span[data-word-tab="true"]') as HTMLElement
    expect(span.style.width).toBe('228px')
  })
  it('measures multiple sequential right tabs', () => {
    mockRightTabLayout()
    document.body.innerHTML = `<p data-word-format='${JSON.stringify(TABS([1440, 4320]))}'>ab` +
      `<span data-word-tab="true">\t</span>cd<span data-word-tab="true">\t</span>x</p>`
    const paragraph = document.body.querySelector('p') as HTMLElement
    const result = measureWordBodyTabParagraph(paragraph, [96, 288], { alignment: 'right' })
    expect(result).toEqual({ ok: true, widthsPx: [56, 182], stopsPx: [96, 288] })
  })
  it('normalizes viewport zoom back to CSS pixels', () => {
    mockRightTabLayout(2)
    const paragraph = liveParagraph(TABS([4320]), 'ab')
    paragraph.style.width = '500px'
    const result = measureWordBodyTabParagraph(paragraph, [288], { alignment: 'right' })
    expect(result).toEqual({ ok: true, widthsPx: [228], stopsPx: [288] })
  })
  it('neutralizes stale gap widths before measuring (no exhausted-stop wraparound)', () => {
    mockRightTabLayout()
    const paragraph = liveParagraph(TABS([4320]), 'ab')
    const span = paragraph.querySelector('span[data-word-tab="true"]') as HTMLElement
    span.style.cssText = wordBodyTabSpanCss(400)
    const result = measureWordBodyTabParagraph(paragraph, [288], { alignment: 'right' })
    expect(result).toEqual({ ok: true, widthsPx: [228], stopsPx: [288] })
  })
  it('refuses out-of-stops when the segment overruns the stop, resetting all spans', () => {
    mockRightTabLayout()
    const paragraph = liveParagraph(TABS([1440]), 'ab', 'x'.repeat(30))
    const result = measureWordBodyTabParagraph(paragraph, [96], { alignment: 'right' })
    expect(result).toEqual({ ok: false, reason: 'out-of-stops' })
    const span = paragraph.querySelector('span[data-word-tab="true"]') as HTMLElement
    expect(span.style.cssText).toBe('')
  })
  it('refuses measurement-unavailable when the following segment wraps', () => {
    mockRightTabLayout(1, { wrapSegment: true })
    const paragraph = liveParagraph(TABS([4320]), 'ab')
    const result = measureWordBodyTabParagraph(paragraph, [288], { alignment: 'right' })
    expect(result).toEqual({ ok: false, reason: 'measurement-unavailable' })
    const span = paragraph.querySelector('span[data-word-tab="true"]') as HTMLElement
    expect(span.style.cssText).toBe('')
  })
  it('refuses measurement-unavailable when the paragraph has no rendered box', () => {
    mockRightTabLayout(1, { paragraphWidth: 0 })
    const paragraph = liveParagraph(TABS([4320]), 'ab')
    const result = measureWordBodyTabParagraph(paragraph, [288], { alignment: 'right' })
    expect(result).toEqual({ ok: false, reason: 'measurement-unavailable' })
  })
  it('refuses measurement-unavailable while fonts are loading', () => {
    mockRightTabLayout()
    const paragraph = liveParagraph(TABS([4320]), 'ab')
    const original = Object.getOwnPropertyDescriptor(Document.prototype, 'fonts')
    Object.defineProperty(Document.prototype, 'fonts', { configurable: true, value: { status: 'loading' } })
    try {
      expect(measureWordBodyTabParagraph(paragraph, [288], { alignment: 'right' }))
        .toEqual({ ok: false, reason: 'measurement-unavailable' })
    } finally {
      if (original) Object.defineProperty(Document.prototype, 'fonts', original)
      else delete (Document.prototype as { fonts?: unknown }).fonts
    }
  })
})

describe('canonicalLayoutSections right tab integration', () => {
  const geometry = DEFAULT_WORD_PAGE_LAYOUT
  it('stamps measured right tab widths into the derived section HTML without warnings', () => {
    const { sections, warnings } = canonicalLayoutSections(P_WITH_TAB(TABS([4320]), 'ab'), geometry, null,
      undefined, { measureWordBodyTabParagraph: fakeRightMeasure() })
    expect(warnings).toEqual([])
    expect(sections[0].contentHtml).toContain(`${WORD_BODY_TAB_WIDTH_ATTR}="228"`)
    expect(sections[0].contentHtml).toContain(`${WORD_BODY_TAB_STOP_ATTR}="288"`)
    expect(layoutWarningsBlockPrint(warnings)).toBe(false)
  })
  it('refuses an overrun right tab with a fatal warning (preview and PDF blocked)', () => {
    const { sections, warnings } = canonicalLayoutSections(P_WITH_TAB(TABS([1440]), 'ab', 'x'.repeat(30)),
      geometry, null, undefined, { measureWordBodyTabParagraph: fakeRightMeasure() })
    expect(warnings.map(warning => warning.code)).toEqual(['word-body-tab-out-of-stops'])
    expect(layoutWarningsBlockPrint(warnings)).toBe(true)
    expect(sections[0].contentHtml).toContain(`${WORD_BODY_TAB_REFUSED_ATTR}="out-of-stops"`)
    expect(sections[0].contentHtml).not.toContain(WORD_BODY_TAB_WIDTH_ATTR)
  })
  it('stamps mixed stop alignments without warnings (per-stop geometry)', () => {
    const format: WordBodyTabParagraphFormat = {
      version: 1,
      tabs: [{ position: 1440, alignment: 'left' }, { position: 4320, alignment: 'right' }]
    }
    const { sections, warnings } = canonicalLayoutSections(P_WITH_TAB(format, 'ab'), geometry, null,
      undefined, { measureWordBodyTabParagraph: fakeMixedMeasure() })
    expect(warnings).toEqual([])
    expect(sections[0].contentHtml).toContain(`${WORD_BODY_TAB_WIDTH_ATTR}="76"`)
    expect(sections[0].contentHtml).toContain(`${WORD_BODY_TAB_STOP_ATTR}="96"`)
    expect(layoutWarningsBlockPrint(warnings)).toBe(false)
  })
})

// --- Live editor decorations (display-only) --------------------------------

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

const editors: Editor[] = []
afterEach(() => {
  while (editors.length) editors.pop()!.destroy()
})

const settle = () => new Promise(resolve => setTimeout(resolve, 400))

function rightTabEditor(format: WordBodyTabParagraphFormat | null, before: string, after = 'tail') {
  const limitations: string[][] = []
  const editor = new Editor({
    extensions: [StarterKit, TestWordTab, TestParagraphFormat,
      EditorPagination.configure({ onLimitations: value => limitations.push(value) })],
    content: {
      type: 'doc', content: [{
        type: 'paragraph',
        attrs: { wordParagraphFormat: format },
        content: [
          { type: 'text', text: before },
          { type: 'wordTab' },
          ...(after ? [{ type: 'text', text: after }] : [])
        ]
      }]
    }
  })
  editors.push(editor)
  document.body.appendChild(editor.view.dom)
  mockRightTabLayout()
  return { editor, limitations }
}

describe('editor right body tab decorations', () => {
  it('sizes the tab span so the tail lands on the right stop, display-only', async () => {
    const { editor } = rightTabEditor(TABS([4320]), 'ab')
    const canonical = JSON.stringify(editor.getJSON())
    await settle()
    const styled = editor.view.dom.querySelector(`[${WORD_BODY_TAB_WIDTH_ATTR}]`) as HTMLElement
    expect(styled).not.toBeNull()
    expect(styled.getAttribute(WORD_BODY_TAB_WIDTH_ATTR)).toBe('228')
    expect(styled.getAttribute(WORD_BODY_TAB_STOP_ATTR)).toBe('288')
    expect(styled.style.width).toBe('228px')
    // Display-only: canonical JSON, serialized HTML and history are untouched.
    expect(JSON.stringify(editor.getJSON())).toBe(canonical)
    expect(editor.getHTML()).not.toContain(WORD_BODY_TAB_WIDTH_ATTR)
    expect(editor.getHTML()).toContain('data-word-tab="true"')
    expect(editor.can().undo()).toBe(false)
  })
  it('recomputes the gap when the following segment changes (reflow)', async () => {
    const { editor } = rightTabEditor(TABS([4320]), 'ab')
    await settle()
    expect((editor.view.dom.querySelector(`[${WORD_BODY_TAB_WIDTH_ATTR}]`) as HTMLElement).style.width).toBe('228px')
    // Append two characters to the tail: gap shrinks from 228 to 208.
    editor.commands.insertContentAt(editor.state.doc.content.size - 1, 'yy')
    await settle()
    const styled = editor.view.dom.querySelector(`[${WORD_BODY_TAB_WIDTH_ATTR}]`) as HTMLElement
    expect(styled.style.width).toBe('208px')
  })
  it('reports out-of-stops when the tail overruns the stop instead of guessing', async () => {
    const { editor, limitations } = rightTabEditor(TABS([1440]), 'ab', 'x'.repeat(30))
    await settle()
    expect(editor.view.dom.querySelector(`[${WORD_BODY_TAB_WIDTH_ATTR}]`)).toBeNull()
    expect(limitations.flat()).toContain(WORD_BODY_TAB_EDITOR_LIMITATIONS['out-of-stops'])
  })
  it('decorates mixed stop alignments with per-stop geometry (no limitation)', async () => {
    const { editor, limitations } = rightTabEditor({
      version: 1,
      tabs: [{ position: 1440, alignment: 'left' }, { position: 4320, alignment: 'right' }]
    }, 'ab')
    await settle()
    // Advance 20 -> first strictly-forward stop is the LEFT stop at 96: gap 76.
    const styled = editor.view.dom.querySelector(`[${WORD_BODY_TAB_WIDTH_ATTR}]`) as HTMLElement
    expect(styled).not.toBeNull()
    expect(styled.getAttribute(WORD_BODY_TAB_WIDTH_ATTR)).toBe('76')
    expect(styled.getAttribute(WORD_BODY_TAB_STOP_ATTR)).toBe('96')
    expect(limitations.flat()).not.toContain(WORD_BODY_TAB_EDITOR_LIMITATIONS['unsupported-stop'])
  })
})
