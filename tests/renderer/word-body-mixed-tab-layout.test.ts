// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest'
import { Editor, Extension, Node as TiptapNode } from '@tiptap/core'
import StarterKit from '../../src/shared/editor-starter-kit'
import { EditorPagination } from '../../src/renderer/extensions/editor-pagination'
import { WORD_BODY_TAB_EDITOR_LIMITATIONS } from '../../src/renderer/extensions/word-body-tab'
import {
  applyWordBodyTabsInHtml, measureWordBodyTabParagraph, planWordBodyMixedTab,
  resolveWordBodyTabStopSequence, resolveWordBodyTabStops, wordBodyTabSpanCss, wordBodyTabStopsPx,
  WORD_BODY_TAB_ATTR, WORD_BODY_TAB_REFUSED_ATTR, WORD_BODY_TAB_STOP_ATTR, WORD_BODY_TAB_WIDTH_ATTR,
  type WordBodyTabParagraphFormat, type WordBodyTabStop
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

/** Mixed stops: left@1440 (96px), right@4320 (288px), center@7200 (480px). */
const MIXED_TABS = (order: Array<'left' | 'right' | 'center'> = ['left', 'right', 'center']): WordBodyTabParagraphFormat => {
  const positions = { left: 1440, right: 4320, center: 7200 } as const
  return { version: 1, tabs: order.map(alignment => ({ position: positions[alignment], alignment })) }
}
const SEQ: WordBodyTabStop[] = [
  { stopPx: 96, alignment: 'left' },
  { stopPx: 288, alignment: 'right' },
  { stopPx: 480, alignment: 'center' }
]

const P_WITH_TAB = (format: WordBodyTabParagraphFormat | null, before: string, after = 'tail', extra = '') =>
  `<p${format ? ` data-word-format='${JSON.stringify(format)}'` : ''}${extra}>${before}` +
  `<span data-word-tab="true">\t</span>${after}</p>`

describe('resolveWordBodyTabStopSequence', () => {
  it('accepts mixed alignments and sorts positions carrying their kinds together', () => {
    // Scrambled declaration order: kinds must stay attached to positions.
    const resolved = resolveWordBodyTabStopSequence(MIXED_TABS(['center', 'left', 'right']))
    expect(resolved).toEqual({ ok: true, stops: SEQ, stopsPx: [96, 288, 480], alignment: null })
  })
  it('is invariant under kind-order permutations of the same stop set', () => {
    const permutations: Array<Array<'left' | 'right' | 'center'>> = [
      ['left', 'right', 'center'], ['left', 'center', 'right'], ['right', 'left', 'center'],
      ['right', 'center', 'left'], ['center', 'left', 'right'], ['center', 'right', 'left']
    ]
    for (const order of permutations) {
      expect(resolveWordBodyTabStopSequence(MIXED_TABS(order))).toEqual({
        ok: true, stops: SEQ, stopsPx: [96, 288, 480], alignment: null
      })
    }
  })
  it('reports the shared alignment for uniform sets (plus the same sequence)', () => {
    const uniform = (alignment: 'left' | 'right' | 'center'): WordBodyTabParagraphFormat =>
      ({ version: 1, tabs: [{ position: 4320, alignment }, { position: 1440, alignment }] })
    expect(resolveWordBodyTabStopSequence(uniform('right'))).toEqual({
      ok: true,
      stops: [{ stopPx: 96, alignment: 'right' }, { stopPx: 288, alignment: 'right' }],
      stopsPx: [96, 288],
      alignment: 'right'
    })
    expect(resolveWordBodyTabStopSequence(uniform('left'))).toMatchObject({ ok: true, alignment: 'left' })
    expect(resolveWordBodyTabStopSequence(uniform('center'))).toMatchObject({ ok: true, alignment: 'center' })
  })
  it('accepts explicit dot leaders per stop and keeps them attached through sorting', () => {
    expect(resolveWordBodyTabStopSequence({ version: 1, tabs: [{ position: 1440, alignment: 'left', leader: 'dot' }] }))
      .toEqual({ ok: true, stops: [{ stopPx: 96, alignment: 'left', leader: 'dot' }], stopsPx: [96], alignment: 'left' })
    expect(resolveWordBodyTabStopSequence({
      version: 1,
      tabs: [{ position: 4320, alignment: 'right' }, { position: 1440, alignment: 'left', leader: 'dot' }]
    })).toEqual({
      ok: true,
      stops: [{ stopPx: 96, alignment: 'left', leader: 'dot' }, { stopPx: 288, alignment: 'right' }],
      stopsPx: [96, 288],
      alignment: null
    })
    // Explicit `none` stays leaderless metadata.
    expect(resolveWordBodyTabStopSequence({ version: 1, tabs: [{ position: 1440, alignment: 'left', leader: 'none' }] }))
      .toEqual({ ok: true, stops: [{ stopPx: 96, alignment: 'left' }], stopsPx: [96], alignment: 'left' })
  })
  it('refuses unknown leaders, decimal/bar/clear kinds, duplicates and bad positions', () => {
    // hyphen, middleDot and underscore are known paintable leaders now; unknown ones still refuse.
    expect(resolveWordBodyTabStopSequence({ version: 1, tabs: [{ position: 1440, alignment: 'left', leader: 'unproven' }] }))
      .toEqual({ ok: false, reason: 'unsupported-stop' })
    expect(resolveWordBodyTabStopSequence({ version: 1, tabs: [{ position: 1440, alignment: 'decimal' }] }))
      .toEqual({ ok: false, reason: 'unsupported-stop' })
    expect(resolveWordBodyTabStopSequence({ version: 1, tabs: [{ position: 1440, alignment: 'bar' }] }))
      .toEqual({ ok: false, reason: 'unsupported-stop' })
    expect(resolveWordBodyTabStopSequence({
      version: 1,
      tabs: [{ position: 1440, alignment: 'left' }, { position: 1440, alignment: 'right' }]
    })).toEqual({ ok: false, reason: 'unsupported-stop' })
    expect(resolveWordBodyTabStopSequence({ version: 1, tabs: [{ position: 31681, alignment: 'left' }] }))
      .toEqual({ ok: false, reason: 'unsupported-stop' })
    expect(resolveWordBodyTabStopSequence({ version: 1, tabs: [{ position: 1.5, alignment: 'left' }] }))
      .toEqual({ ok: false, reason: 'unsupported-stop' })
  })
  it('refuses missing or empty stop sets', () => {
    expect(resolveWordBodyTabStopSequence(null)).toEqual({ ok: false, reason: 'no-explicit-stops' })
    expect(resolveWordBodyTabStopSequence({ version: 1 })).toEqual({ ok: false, reason: 'no-explicit-stops' })
    expect(resolveWordBodyTabStopSequence({ version: 1, tabs: [] })).toEqual({ ok: false, reason: 'no-explicit-stops' })
  })
  it('keeps the legacy uniform and left-only resolver contracts unchanged', () => {
    expect(resolveWordBodyTabStops(MIXED_TABS())).toEqual({ ok: false, reason: 'unsupported-stop' })
    expect(wordBodyTabStopsPx(MIXED_TABS())).toEqual({ ok: false, reason: 'unsupported-stop' })
    expect(wordBodyTabStopsPx({ version: 1, tabs: [{ position: 4320, alignment: 'left' }, { position: 1440, alignment: 'left' }] }))
      .toEqual({ ok: true, stopsPx: [96, 288] })
  })
})

describe('planWordBodyMixedTab', () => {
  it('uses the first strictly-forward stop and ITS alignment for the gap', () => {
    // Advance 20, segment 40 -> LEFT stop 96: gap 76 (segment starts at the stop).
    expect(planWordBodyMixedTab(SEQ, 20, 40, 624)).toEqual({ stopPx: 96, widthPx: 76, alignment: 'left' })
  })
  it('skips stops the actual preceding advance already passed (not tab ordinal)', () => {
    // Advance 120 passed the 96 stop -> RIGHT stop 288: gap 288-120-40=128.
    expect(planWordBodyMixedTab(SEQ, 120, 40, 624)).toEqual({ stopPx: 288, widthPx: 128, alignment: 'right' })
    // Advance 300 passed two stops -> CENTER stop 480: gap 480-300-20=160.
    expect(planWordBodyMixedTab(SEQ, 300, 40, 624)).toEqual({ stopPx: 480, widthPx: 160, alignment: 'center' })
  })
  it('treats a stop the advance merely touches as not forward', () => {
    expect(planWordBodyMixedTab(SEQ, 96, 40, 624)).toEqual({ stopPx: 288, widthPx: 152, alignment: 'right' })
  })
  it('accepts exact fits with a zero gap for right and center stops', () => {
    expect(planWordBodyMixedTab([{ stopPx: 96, alignment: 'right' }], 20, 76, 624))
      .toEqual({ stopPx: 96, widthPx: 0, alignment: 'right' })
    expect(planWordBodyMixedTab([{ stopPx: 96, alignment: 'center' }], 20, 152, 624))
      .toEqual({ stopPx: 96, widthPx: 0, alignment: 'center' })
  })
  it('refuses a segment that cannot fit its first forward stop instead of skipping ahead', () => {
    // RIGHT stop 96 cannot fit segment 100 (96-20-100 < 0); the later LEFT
    // stop 288 would fit but must NOT be selected.
    const stops: WordBodyTabStop[] = [{ stopPx: 96, alignment: 'right' }, { stopPx: 288, alignment: 'left' }]
    expect(planWordBodyMixedTab(stops, 20, 100, 624)).toBeNull()
  })
  it('requires the segment right edge to fit the content box for every kind', () => {
    // LEFT stop 96 with a 600px segment: 96+600 overruns the 624 content box.
    expect(planWordBodyMixedTab([{ stopPx: 96, alignment: 'left' }], 20, 600, 624)).toBeNull()
    // CENTER stop 480 with a 300px segment: right edge 480+150 = 630 > 624.
    expect(planWordBodyMixedTab([{ stopPx: 480, alignment: 'center' }], 20, 300, 624)).toBeNull()
  })
  it('returns null when no stop is strictly forward or the stop is outside the content width', () => {
    expect(planWordBodyMixedTab(SEQ, 500, 10, 624)).toBeNull()
    expect(planWordBodyMixedTab([{ stopPx: 700, alignment: 'left' }], 20, 10, 624)).toBeNull()
  })
  it('is invariant under declaration order (the resolver sorts kinds with positions)', () => {
    const shuffled: WordBodyTabStop[] = [SEQ[2], SEQ[0], SEQ[1]]
    const sorted = [...shuffled].sort((a, b) => a.stopPx - b.stopPx)
    expect(planWordBodyMixedTab(sorted, 20, 40, 624)).toEqual(planWordBodyMixedTab(SEQ, 20, 40, 624))
  })
  it('rejects invalid geometry input', () => {
    expect(planWordBodyMixedTab([], 0, 0, 624)).toBeNull()
    expect(planWordBodyMixedTab(SEQ, -1, 0, 624)).toBeNull()
    expect(planWordBodyMixedTab(SEQ, 0, -1, 624)).toBeNull()
    expect(planWordBodyMixedTab(SEQ, 0, 0, 0)).toBeNull()
  })
})

/**
 * Sequence-aware fake font (10px per character): each tab plans against the
 * FIRST strictly-forward stop using THAT stop's own alignment; the advance
 * after a tab is where its following segment ends (left: stop + segment,
 * right: stop, center: stop + segment / 2).
 */
const fakeMixedMeasure = (record?: { alignments: unknown[]; sequences: unknown[] }): typeof measureWordBodyTabParagraph =>
  (paragraph, stopsPx, options) => {
    record?.alignments.push(options?.alignment)
    record?.sequences.push(options?.stops?.map(stop => `${stop.stopPx}:${stop.alignment}`) ?? null)
    const contentWidth = options?.contentWidthPx ?? 624
    const sequence: readonly WordBodyTabStop[] =
      options?.stops ?? stopsPx.map(stopPx => ({ stopPx, alignment: options?.alignment ?? 'left' }))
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

describe('applyWordBodyTabsInHtml (mixed stops)', () => {
  it('stamps left, right and center gaps for sequential tabs in one paragraph', () => {
    const html = `<p data-word-format='${JSON.stringify(MIXED_TABS())}'>a<span data-word-tab="true">\t</span>` +
      `bc<span data-word-tab="true">\t</span>de<span data-word-tab="true">\t</span>f</p>`
    const record = { alignments: [] as unknown[], sequences: [] as unknown[] }
    const result = applyWordBodyTabsInHtml(html, { contentWidthPx: 624, measure: fakeMixedMeasure(record) })
    expect(result.applied).toBe(1)
    expect(result.refused).toEqual([])
    // The mixed sequence is handed to the measurer; no uniform discriminator.
    expect(record.sequences).toEqual([[`96:left`, `288:right`, `480:center`]])
    expect(record.alignments).toEqual([undefined])
    // Tab 1: advance 10, segment "bc" 20 -> LEFT 96: gap 86; advance after 96+20=116.
    // Tab 2: advance 116, segment "de" 20 -> RIGHT 288: gap 152; advance after 288.
    // Tab 3: advance 288, segment "f" 10 -> CENTER 480: gap 480-288-5=187.
    for (const width of ['86', '152', '187']) expect(result.html).toContain(`${WORD_BODY_TAB_WIDTH_ATTR}="${width}"`)
    for (const stop of ['96', '288', '480']) expect(result.html).toContain(`${WORD_BODY_TAB_STOP_ATTR}="${stop}"`)
    expect(result.html).not.toContain(WORD_BODY_TAB_REFUSED_ATTR)
  })
  it('stamps identical geometry when the stop list is declared out of order', () => {
    const ordered = applyWordBodyTabsInHtml(P_WITH_TAB(MIXED_TABS(['left', 'right', 'center']), 'ab'),
      { contentWidthPx: 624, measure: fakeMixedMeasure() })
    const scrambled = applyWordBodyTabsInHtml(P_WITH_TAB(MIXED_TABS(['center', 'left', 'right']), 'ab'),
      { contentWidthPx: 624, measure: fakeMixedMeasure() })
    // The declaration order differs (the format attribute is canonical and
    // preserved verbatim), but the stamped GEOMETRY is identical.
    expect(scrambled.applied).toBe(1)
    for (const html of [ordered.html, scrambled.html]) {
      expect(html).toContain(`${WORD_BODY_TAB_WIDTH_ATTR}="76"`)
      expect(html).toContain(`${WORD_BODY_TAB_STOP_ATTR}="96"`)
    }
    const stamp = (html: string) => html.replace(/ data-word-format=("[^"]*"|'[^']*')/, '')
    expect(stamp(scrambled.html)).toBe(stamp(ordered.html))
  })
  it('skips stops the actual preceding advance already passed', () => {
    // 8 chars advance 80px past the LEFT stop at 48 (720 twips): the tab must
    // use the RIGHT stop at 288, not the ordinal-first stop.
    const format: WordBodyTabParagraphFormat = {
      version: 1,
      tabs: [{ position: 720, alignment: 'left' }, { position: 4320, alignment: 'right' }]
    }
    const result = applyWordBodyTabsInHtml(P_WITH_TAB(format, 'abcdefgh'),
      { contentWidthPx: 624, measure: fakeMixedMeasure() })
    expect(result.applied).toBe(1)
    // Gap 288-80-40=168 onto the RIGHT stop 288.
    expect(result.html).toContain(`${WORD_BODY_TAB_WIDTH_ATTR}="168"`)
    expect(result.html).toContain(`${WORD_BODY_TAB_STOP_ATTR}="288"`)
    expect(result.html).not.toContain(`${WORD_BODY_TAB_STOP_ATTR}="48"`)
  })
  it('refuses when the first forward stop cannot fit (no skip-ahead to a later fitting stop)', () => {
    const format: WordBodyTabParagraphFormat = {
      version: 1,
      tabs: [{ position: 1440, alignment: 'right' }, { position: 4320, alignment: 'left' }]
    }
    const result = applyWordBodyTabsInHtml(P_WITH_TAB(format, 'ab', 'x'.repeat(30)),
      { contentWidthPx: 624, measure: fakeMixedMeasure() })
    expect(result.applied).toBe(0)
    expect(result.refused).toEqual(['out-of-stops'])
    expect(result.html).toContain(`${WORD_BODY_TAB_REFUSED_ATTR}="out-of-stops"`)
    expect(result.html).not.toContain(WORD_BODY_TAB_WIDTH_ATTR)
  })
  it('refuses a right segment that overruns the content box', () => {
    const format: WordBodyTabParagraphFormat = { version: 1, tabs: [{ position: 4320, alignment: 'right' }] }
    // advance 20 + segment 270 = 290 > stop 288 -> negative gap, refuse.
    const result = applyWordBodyTabsInHtml(P_WITH_TAB(format, 'ab', 'x'.repeat(27)),
      { contentWidthPx: 624, measure: fakeMixedMeasure() })
    expect(result.refused).toEqual(['out-of-stops'])
  })
  it('refuses a center segment whose right edge would overrun the content box', () => {
    const format: WordBodyTabParagraphFormat = { version: 1, tabs: [{ position: 7200, alignment: 'center' }] }
    // advance 20, segment 300: gap 480-20-150=310, right edge 20+310+300=630 > 624.
    const result = applyWordBodyTabsInHtml(P_WITH_TAB(format, 'ab', 'x'.repeat(30)),
      { contentWidthPx: 624, measure: fakeMixedMeasure() })
    expect(result.refused).toEqual(['out-of-stops'])
  })
  it('handles consecutive tabs and trailing tabs (empty segments)', () => {
    const format: WordBodyTabParagraphFormat = {
      version: 1,
      tabs: [{ position: 1440, alignment: 'left' }, { position: 4320, alignment: 'right' }]
    }
    const html = `<p data-word-format='${JSON.stringify(format)}'>ab<span data-word-tab="true">\t</span>` +
      `<span data-word-tab="true">\t</span>x</p>`
    const result = applyWordBodyTabsInHtml(html, { contentWidthPx: 624, measure: fakeMixedMeasure() })
    expect(result.applied).toBe(1)
    // Tab 1: advance 20, empty segment -> LEFT 96 gap 76; advance after 96.
    // Tab 2: advance 96, segment "x" 10 -> RIGHT 288 gap 182.
    expect(result.html).toContain(`${WORD_BODY_TAB_WIDTH_ATTR}="76"`)
    expect(result.html).toContain(`${WORD_BODY_TAB_WIDTH_ATTR}="182"`)
    const trailing = applyWordBodyTabsInHtml(P_WITH_TAB(format, 'ab', ''),
      { contentWidthPx: 624, measure: fakeMixedMeasure() })
    expect(trailing.applied).toBe(1)
    expect(trailing.html).toContain(`${WORD_BODY_TAB_WIDTH_ATTR}="76"`)
  })
  it('measures supported marks inside the following segment', () => {
    const html = `<p data-word-format='${JSON.stringify(MIXED_TABS())}'>a<strong>b</strong>` +
      `<span data-word-tab="true">\t</span><em>tail</em></p>`
    const result = applyWordBodyTabsInHtml(html, { contentWidthPx: 624, measure: fakeMixedMeasure() })
    expect(result.applied).toBe(1)
    expect(result.html).toContain(`${WORD_BODY_TAB_WIDTH_ATTR}="76"`)
    expect(result.html).toContain('<em>tail</em>')
  })
  it('keeps the legacy uniform alignment discriminator for uniform sets', () => {
    const record = { alignments: [] as unknown[], sequences: [] as unknown[] }
    const format: WordBodyTabParagraphFormat = { version: 1, tabs: [{ position: 4320, alignment: 'right' }] }
    const result = applyWordBodyTabsInHtml(P_WITH_TAB(format, 'ab'),
      { contentWidthPx: 624, measure: fakeMixedMeasure(record) })
    expect(result.applied).toBe(1)
    expect(record.alignments).toEqual(['right'])
    expect(record.sequences).toEqual([[`288:right`]])
    // advance 20, segment 40 -> RIGHT 288 gap 228 (pure-right semantics preserved).
    expect(result.html).toContain(`${WORD_BODY_TAB_WIDTH_ATTR}="228"`)
  })
  it('refuses measurement-unavailable while fonts are loading, without measuring', () => {
    const measured = vi.fn(fakeMixedMeasure())
    const original = Object.getOwnPropertyDescriptor(Document.prototype, 'fonts')
    Object.defineProperty(Document.prototype, 'fonts', { configurable: true, value: { status: 'loading' } })
    try {
      const result = applyWordBodyTabsInHtml(P_WITH_TAB(MIXED_TABS(), 'ab'),
        { contentWidthPx: 624, measure: measured })
      expect(result.refused).toEqual(['measurement-unavailable'])
      expect(result.html).toContain(`${WORD_BODY_TAB_REFUSED_ATTR}="measurement-unavailable"`)
      expect(measured).not.toHaveBeenCalled()
    } finally {
      if (original) Object.defineProperty(Document.prototype, 'fonts', original)
      else delete (Document.prototype as { fonts?: unknown }).fonts
    }
  })
  it('never mutates the input HTML string or the canonical format attribute', () => {
    const input = P_WITH_TAB(MIXED_TABS(), 'ab')
    const snapshot = String(input)
    const result = applyWordBodyTabsInHtml(input, { contentWidthPx: 624, measure: fakeMixedMeasure() })
    expect(input).toBe(snapshot)
    expect(result.html).toContain('data-word-format')
    expect(result.html).toContain(WORD_BODY_TAB_ATTR)
  })
})

// --- measureWordBodyTabParagraph mixed geometry against a mocked layout ----

const rectAt = (top: number, bottom: number, left: number, width: number) => ({
  top, bottom, left, right: left + width, width, height: bottom - top, x: left, y: top, toJSON: () => ({})
}) as DOMRect

/** Fake layout model: 10px per character (times `zoom`), one line at top 0..16. */
function mockMixedTabLayout(zoom = 1, options: { wrapSegment?: boolean; paragraphWidth?: number; textOffsetY?: number } = {}) {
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
  const rangeProto = Range.prototype as unknown as Record<string, unknown>
  if (typeof rangeProto.getBoundingClientRect !== 'function') rangeProto.getBoundingClientRect = () => rectAt(0, 0, 0, 0)
  if (typeof rangeProto.getClientRects !== 'function') rangeProto.getClientRects = () => [] as unknown as DOMRectList
  vi.spyOn(Range.prototype, 'getBoundingClientRect').mockImplementation(function (this: Range) {
    return rectAt(0, 16, 0, this.toString().length * 10 * zoom)
  })
  vi.spyOn(Range.prototype, 'getClientRects').mockImplementation(function (this: Range) {
    const width = this.toString().length * 10 * zoom
    if (options.wrapSegment && width > 0) {
      return [rectAt(0, 16, 0, width / 2), rectAt(16, 32, 0, width / 2)] as unknown as DOMRectList
    }
    const y = options.textOffsetY ?? 0
    return (width > 0 ? [rectAt(y, 16 + y, 0, width)] : []) as unknown as DOMRectList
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

describe('measureWordBodyTabParagraph (mixed stops, live geometry)', () => {
  it('plans each tab against the first forward stop with that stop kind', () => {
    mockMixedTabLayout()
    const paragraph = liveParagraph(MIXED_TABS(), 'ab')
    // advance 20, segment "tail" 40 -> LEFT stop 96: gap 76.
    const result = measureWordBodyTabParagraph(paragraph, [96, 288, 480], { stops: SEQ })
    expect(result).toEqual({ ok: true, widthsPx: [76], stopsPx: [96] })
    const span = paragraph.querySelector('span[data-word-tab="true"]') as HTMLElement
    expect(span.style.width).toBe('76px')
  })
  it('measures multiple sequential tabs across mixed kinds', () => {
    mockMixedTabLayout()
    document.body.innerHTML = `<p data-word-format='${JSON.stringify(MIXED_TABS())}'>ab` +
      `<span data-word-tab="true">\t</span>cd<span data-word-tab="true">\t</span>x</p>`
    const paragraph = document.body.querySelector('p') as HTMLElement
    // Tab 1: advance 20, segment "cd" 20 -> LEFT 96 gap 76; stamped 76.
    // Tab 2: advance 20+76+20=116, segment "x" 10 -> RIGHT 288 gap 162.
    const result = measureWordBodyTabParagraph(paragraph, [96, 288, 480], { stops: SEQ })
    expect(result).toEqual({ ok: true, widthsPx: [76, 162], stopsPx: [96, 288] })
  })
  it('centers the following segment advance box on a center stop', () => {
    mockMixedTabLayout()
    const paragraph = liveParagraph(MIXED_TABS(), 'abcdefgh') // advance 80, segment "tail" 40
    // First forward stop past 80 is LEFT 96? No: 96 > 80 -> LEFT 96 gap 16.
    const first = measureWordBodyTabParagraph(paragraph, [96, 288, 480], { stops: SEQ })
    expect(first).toEqual({ ok: true, widthsPx: [16], stopsPx: [96] })
    // With the 96 and 288 stops passed, the CENTER stop 480 is used:
    // gap 480-300-20=160 for advance 300.
    const centered = planWordBodyMixedTab(SEQ, 300, 40, 624)
    expect(centered).toEqual({ stopPx: 480, widthPx: 160, alignment: 'center' })
  })
  it('normalizes viewport/CSS zoom back to CSS pixels', () => {
    mockMixedTabLayout(2)
    const paragraph = liveParagraph(MIXED_TABS(), 'ab')
    paragraph.style.width = '500px'
    const result = measureWordBodyTabParagraph(paragraph, [96, 288, 480], { stops: SEQ })
    expect(result).toEqual({ ok: true, widthsPx: [76], stopsPx: [96] })
  })
  it('neutralizes stale gap widths before measuring', () => {
    mockMixedTabLayout()
    const paragraph = liveParagraph(MIXED_TABS(), 'ab')
    const span = paragraph.querySelector('span[data-word-tab="true"]') as HTMLElement
    span.style.cssText = wordBodyTabSpanCss(400)
    const result = measureWordBodyTabParagraph(paragraph, [96, 288, 480], { stops: SEQ })
    expect(result).toEqual({ ok: true, widthsPx: [76], stopsPx: [96] })
  })
  it('refuses out-of-stops when the segment cannot fit its first forward stop, resetting all spans', () => {
    mockMixedTabLayout()
    // Tail 450px cannot fit the LEFT stop at 96 (96+450 overruns the 500
    // content box); the planner must not skip ahead to a later stop.
    const paragraph = liveParagraph(MIXED_TABS(), 'ab', 'x'.repeat(45))
    const result = measureWordBodyTabParagraph(paragraph, [96, 288, 480], { stops: SEQ })
    expect(result).toEqual({ ok: false, reason: 'out-of-stops' })
    const span = paragraph.querySelector('span[data-word-tab="true"]') as HTMLElement
    expect(span.style.cssText).toBe('')
  })
  it('refuses rather than skipping to a later fitting stop (live geometry)', () => {
    mockMixedTabLayout()
    // RIGHT stop 96 cannot fit the 300px tail (negative gap); LEFT stop 480
    // would fit, but first-forward refusal wins.
    const format: WordBodyTabParagraphFormat = {
      version: 1,
      tabs: [{ position: 1440, alignment: 'right' }, { position: 7200, alignment: 'left' }]
    }
    const paragraph = liveParagraph(format, 'ab', 'x'.repeat(30))
    const stops: WordBodyTabStop[] = [{ stopPx: 96, alignment: 'right' }, { stopPx: 480, alignment: 'left' }]
    expect(measureWordBodyTabParagraph(paragraph, [96, 480], { stops }))
      .toEqual({ ok: false, reason: 'out-of-stops' })
  })
  it('refuses measurement-unavailable when a wrapped prefix/tail breaks single-line geometry', () => {
    mockMixedTabLayout(1, { wrapSegment: true })
    const paragraph = liveParagraph(MIXED_TABS(), 'ab')
    const result = measureWordBodyTabParagraph(paragraph, [96, 288, 480], { stops: SEQ })
    expect(result).toEqual({ ok: false, reason: 'measurement-unavailable' })
    const span = paragraph.querySelector('span[data-word-tab="true"]') as HTMLElement
    expect(span.style.cssText).toBe('')
  })
  it('refuses a hard break inside a mixed tab paragraph', () => {
    mockMixedTabLayout()
    const paragraph = liveParagraph(MIXED_TABS(), 'a<br>b')
    expect(measureWordBodyTabParagraph(paragraph, [96, 288, 480], { stops: SEQ }))
      .toEqual({ ok: false, reason: 'measurement-unavailable' })
  })
  it('does not treat missing rectangles for nonempty text as an empty segment', () => {
    mockMixedTabLayout()
    vi.mocked(Range.prototype.getClientRects).mockReturnValue([] as unknown as DOMRectList)
    const paragraph = liveParagraph(MIXED_TABS(), 'ab')
    expect(measureWordBodyTabParagraph(paragraph, [96, 288, 480], { stops: SEQ }))
      .toEqual({ ok: false, reason: 'measurement-unavailable' })
  })
  it('refuses measurement-unavailable when the paragraph has no rendered box', () => {
    mockMixedTabLayout(1, { paragraphWidth: 0 })
    const paragraph = liveParagraph(MIXED_TABS(), 'ab')
    expect(measureWordBodyTabParagraph(paragraph, [96, 288, 480], { stops: SEQ }))
      .toEqual({ ok: false, reason: 'measurement-unavailable' })
  })
  it('refuses measurement-unavailable while fonts are loading', () => {
    mockMixedTabLayout()
    const paragraph = liveParagraph(MIXED_TABS(), 'ab')
    const original = Object.getOwnPropertyDescriptor(Document.prototype, 'fonts')
    Object.defineProperty(Document.prototype, 'fonts', { configurable: true, value: { status: 'loading' } })
    try {
      expect(measureWordBodyTabParagraph(paragraph, [96, 288, 480], { stops: SEQ }))
        .toEqual({ ok: false, reason: 'measurement-unavailable' })
    } finally {
      if (original) Object.defineProperty(Document.prototype, 'fonts', original)
      else delete (Document.prototype as { fonts?: unknown }).fonts
    }
  })
  it('keeps pure-left sequence semantics: no segment measurement, wrapping tolerated', () => {
    mockMixedTabLayout(1, { wrapSegment: true })
    const paragraph = liveParagraph({ version: 1, tabs: [{ position: 1440, alignment: 'left' }, { position: 4320, alignment: 'left' }] }, 'ab')
    const leftOnly: WordBodyTabStop[] = [{ stopPx: 96, alignment: 'left' }, { stopPx: 288, alignment: 'left' }]
    expect(measureWordBodyTabParagraph(paragraph, [96, 288], { stops: leftOnly }))
      .toEqual({ ok: true, widthsPx: [76], stopsPx: [96] })
  })
  it('keeps uniform right sequence results identical to the legacy alignment option', () => {
    mockMixedTabLayout()
    const format: WordBodyTabParagraphFormat = { version: 1, tabs: [{ position: 4320, alignment: 'right' }] }
    const legacy = liveParagraph(format, 'ab')
    expect(measureWordBodyTabParagraph(legacy, [288], { alignment: 'right' }))
      .toEqual({ ok: true, widthsPx: [228], stopsPx: [288] })
    document.body.innerHTML = ''
    const sequenced = liveParagraph(format, 'ab')
    expect(measureWordBodyTabParagraph(sequenced, [288], { stops: [{ stopPx: 288, alignment: 'right' }] }))
      .toEqual({ ok: true, widthsPx: [228], stopsPx: [288] })
  })
})

describe('canonicalLayoutSections mixed tab integration', () => {
  const geometry = DEFAULT_WORD_PAGE_LAYOUT
  it('stamps mixed per-stop widths into the derived section HTML without warnings', () => {
    const { sections, warnings } = canonicalLayoutSections(P_WITH_TAB(MIXED_TABS(), 'ab'), geometry, null,
      undefined, { measureWordBodyTabParagraph: fakeMixedMeasure() })
    expect(warnings).toEqual([])
    expect(sections[0].contentHtml).toContain(`${WORD_BODY_TAB_WIDTH_ATTR}="76"`)
    expect(sections[0].contentHtml).toContain(`${WORD_BODY_TAB_STOP_ATTR}="96"`)
    expect(layoutWarningsBlockPrint(warnings)).toBe(false)
  })
  it('refuses an unfitting mixed tab with a fatal warning (print blocked)', () => {
    const format: WordBodyTabParagraphFormat = {
      version: 1,
      tabs: [{ position: 1440, alignment: 'right' }, { position: 4320, alignment: 'left' }]
    }
    const { sections, warnings } = canonicalLayoutSections(P_WITH_TAB(format, 'ab', 'x'.repeat(30)),
      geometry, null, undefined, { measureWordBodyTabParagraph: fakeMixedMeasure() })
    expect(warnings.map(warning => warning.code)).toEqual(['word-body-tab-out-of-stops'])
    expect(layoutWarningsBlockPrint(warnings)).toBe(true)
    expect(sections[0].contentHtml).toContain(`${WORD_BODY_TAB_REFUSED_ATTR}="out-of-stops"`)
    expect(sections[0].contentHtml).not.toContain(WORD_BODY_TAB_WIDTH_ATTR)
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

function mixedTabEditor(format: WordBodyTabParagraphFormat | null, before: string, after = 'tail') {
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
  mockMixedTabLayout()
  return { editor, limitations }
}

describe('editor mixed body tab decorations', () => {
  it('sizes the tab span per the first forward stop kind, display-only', async () => {
    const { editor, limitations } = mixedTabEditor(MIXED_TABS(), 'ab')
    const canonical = JSON.stringify(editor.getJSON())
    await settle()
    const styled = editor.view.dom.querySelector(`[${WORD_BODY_TAB_WIDTH_ATTR}]`) as HTMLElement
    expect(styled).not.toBeNull()
    expect(styled.getAttribute(WORD_BODY_TAB_WIDTH_ATTR)).toBe('76')
    expect(styled.getAttribute(WORD_BODY_TAB_STOP_ATTR)).toBe('96')
    expect(styled.style.width).toBe('76px')
    expect(limitations.flat()).not.toContain(WORD_BODY_TAB_EDITOR_LIMITATIONS['unsupported-stop'])
    expect(limitations.flat()).not.toContain(WORD_BODY_TAB_EDITOR_LIMITATIONS['out-of-stops'])
    // Display-only: canonical JSON, serialized HTML and history are untouched.
    expect(JSON.stringify(editor.getJSON())).toBe(canonical)
    expect(editor.getHTML()).not.toContain(WORD_BODY_TAB_WIDTH_ATTR)
    expect(editor.getHTML()).toContain('data-word-tab="true"')
    expect(editor.can().undo()).toBe(false)
  })
  it('recomputes the gap when the following segment changes (live reflow)', async () => {
    // RIGHT stop at 288 followed by a LEFT stop at 480: the right stop is the
    // first forward stop, so the gap tracks the tail width.
    const format: WordBodyTabParagraphFormat = {
      version: 1,
      tabs: [{ position: 4320, alignment: 'right' }, { position: 7200, alignment: 'left' }]
    }
    const { editor } = mixedTabEditor(format, 'ab')
    await settle()
    expect((editor.view.dom.querySelector(`[${WORD_BODY_TAB_WIDTH_ATTR}]`) as HTMLElement).style.width).toBe('228px')
    editor.commands.insertContentAt(editor.state.doc.content.size - 1, 'yy')
    await settle()
    const styled = editor.view.dom.querySelector(`[${WORD_BODY_TAB_WIDTH_ATTR}]`) as HTMLElement
    expect(styled.style.width).toBe('208px')
  })
  it('re-measures when a stop kind changes at the same position (cache binds kind)', async () => {
    const rightOnly: WordBodyTabParagraphFormat = { version: 1, tabs: [{ position: 4320, alignment: 'right' }] }
    const { editor } = mixedTabEditor(rightOnly, 'ab')
    await settle()
    expect((editor.view.dom.querySelector(`[${WORD_BODY_TAB_WIDTH_ATTR}]`) as HTMLElement).style.width).toBe('228px')
    // Same position, new kind: the cached 228 must not be reused.
    editor.commands.updateAttributes('paragraph', {
      wordParagraphFormat: { version: 1, tabs: [{ position: 4320, alignment: 'left' }] }
    })
    await settle()
    const styled = editor.view.dom.querySelector(`[${WORD_BODY_TAB_WIDTH_ATTR}]`) as HTMLElement
    expect(styled.style.width).toBe('268px')
    expect(styled.getAttribute(WORD_BODY_TAB_STOP_ATTR)).toBe('288')
  })
  it('reports out-of-stops when the first forward stop cannot fit the segment', async () => {
    const format: WordBodyTabParagraphFormat = {
      version: 1,
      tabs: [{ position: 1440, alignment: 'right' }, { position: 4320, alignment: 'left' }]
    }
    const { editor, limitations } = mixedTabEditor(format, 'ab', 'x'.repeat(30))
    await settle()
    expect(editor.view.dom.querySelector(`[${WORD_BODY_TAB_WIDTH_ATTR}]`)).toBeNull()
    expect(limitations.flat()).toContain(WORD_BODY_TAB_EDITOR_LIMITATIONS['out-of-stops'])
  })
})

