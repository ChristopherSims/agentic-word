// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest'
import { Editor, Extension, Node as TiptapNode } from '@tiptap/core'
import StarterKit from '../../src/shared/editor-starter-kit'
import { EditorPagination } from '../../src/renderer/extensions/editor-pagination'
import {
  measureWordBodyTabDecorations, WORD_BODY_TAB_EDITOR_LIMITATIONS
} from '../../src/renderer/extensions/word-body-tab'
import {
  applyWordBodyTabsInHtml, measureWordBodyTabParagraph, planWordBodyCenterTab, resolveWordBodyTabStops,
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

const TABS = (twips: number[], alignment = 'center'): WordBodyTabParagraphFormat =>
  ({ version: 1, tabs: twips.map(position => ({ position, alignment })) })

const P_WITH_TAB = (format: WordBodyTabParagraphFormat | null, before: string, after = 'tail', extra = '') =>
  `<p${format ? ` data-word-format='${JSON.stringify(format)}'` : ''}${extra}>${before}` +
  `<span data-word-tab="true">\t</span>${after}</p>`

describe('resolveWordBodyTabStops (center)', () => {
  it('accepts a uniform explicit center stop set and converts twips to px', () => {
    expect(resolveWordBodyTabStops(TABS([4320, 1440]))).toEqual({ ok: true, alignment: 'center', stopsPx: [96, 288] })
  })
  it('refuses center stops mixed with any other alignment', () => {
    const mixed: WordBodyTabParagraphFormat = {
      version: 1,
      tabs: [{ position: 1440, alignment: 'center' }, { position: 4320, alignment: 'right' }]
    }
    expect(resolveWordBodyTabStops(mixed)).toEqual({ ok: false, reason: 'unsupported-stop' })
  })
  it('keeps the legacy left-only helper contract unchanged (center sets still refuse there)', () => {
    expect(wordBodyTabStopsPx(TABS([1440], 'center'))).toEqual({ ok: false, reason: 'unsupported-stop' })
    expect(wordBodyTabStopsPx(TABS([4320, 1440], 'left'))).toEqual({ ok: true, stopsPx: [96, 288] })
  })
})

describe('planWordBodyCenterTab', () => {
  const stops = [96, 288, 480]
  it('centers the following segment advance box on the first strictly-forward stop', () => {
    // gap = 96 - 20 - 40/2 = 56; the segment spans 76..116, centered on 96.
    expect(planWordBodyCenterTab(stops, 20, 40, 624)).toEqual({ stopPx: 96, widthPx: 56 })
  })
  it('skips stops the preceding advance already passed', () => {
    expect(planWordBodyCenterTab(stops, 120, 40, 624)).toEqual({ stopPx: 288, widthPx: 148 })
  })
  it('treats a stop the advance merely touches as not forward', () => {
    expect(planWordBodyCenterTab(stops, 96, 40, 624)).toEqual({ stopPx: 288, widthPx: 172 })
  })
  it('accepts an exact fit with a zero gap', () => {
    expect(planWordBodyCenterTab(stops, 20, 152, 624)).toEqual({ stopPx: 96, widthPx: 0 })
  })
  it('refuses a segment that overlaps the stop on the left instead of skipping ahead', () => {
    // 20 + 200/2 = 120 overruns the 96 stop center; the 288 stop would fit but must not be used.
    expect(planWordBodyCenterTab(stops, 20, 200, 624)).toBeNull()
  })
  it('refuses when the segment right edge would overrun the content width', () => {
    // gap fits (96 - 20 - 5 = 71) but the segment ends at 96 + 5 = 101 > 100.
    expect(planWordBodyCenterTab(stops, 20, 10, 100)).toBeNull()
  })
  it('returns null when no stop is strictly forward', () => {
    expect(planWordBodyCenterTab(stops, 500, 10, 624)).toBeNull()
  })
  it('returns null when the only forward stop is outside the content width', () => {
    expect(planWordBodyCenterTab(stops, 400, 10, 300)).toBeNull()
  })
  it('rejects invalid geometry input', () => {
    expect(planWordBodyCenterTab([], 0, 0, 624)).toBeNull()
    expect(planWordBodyCenterTab(stops, -1, 0, 624)).toBeNull()
    expect(planWordBodyCenterTab(stops, 0, -1, 624)).toBeNull()
    expect(planWordBodyCenterTab(stops, 0, 0, 0)).toBeNull()
  })
})

/**
 * Alignment-aware fake font: exactly 10px per character; a center tab
 * advances to its stop minus half the measured following segment, and the
 * segment's advance box ends at stop + segmentWidth / 2. Records the
 * alignment the caller handed in so tests can prove the discriminator flows.
 */
const fakeCenterMeasure = (record?: { alignments: unknown[] }): typeof measureWordBodyTabParagraph =>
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
    // After a center tab the following segment renders centered on the stop,
    // so the next tab's advance is the segment's right edge (stop + w/2);
    // segment text must not advance past it.
    let insideCenterSegment = false
    const walk = (node: ChildNode): void => {
      if (node.nodeType === 3) {
        if (!insideCenterSegment) advance += (node.nodeValue ?? '').length * 10
        return
      }
      if (node.nodeType !== 1) return
      const element = node as HTMLElement
      if (element.matches('span[data-word-tab="true"]')) {
        insideCenterSegment = false
        const segment = segmentWidth(element)
        const plan = options?.alignment === 'center'
          ? planWordBodyCenterTab(stopsPx, advance, segment, contentWidth)
          : null
        if (!plan) throw new Error('out-of-stops')
        widthsPx.push(plan.widthPx)
        stopsUsed.push(plan.stopPx)
        advance = plan.stopPx + segment / 2
        insideCenterSegment = options?.alignment === 'center'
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

describe('applyWordBodyTabsInHtml (center stops)', () => {
  it('stamps the gap so the following segment advance box centers on the stop', () => {
    const record = { alignments: [] as unknown[] }
    const result = applyWordBodyTabsInHtml(P_WITH_TAB(TABS([4320]), 'ab'),
      { contentWidthPx: 624, measure: fakeCenterMeasure(record) })
    expect(record.alignments).toEqual(['center'])
    expect(result.applied).toBe(1)
    expect(result.refused).toEqual([])
    // advance 20 + gap + tail/2 20 = 288 -> gap 248; segment ends at 308 <= 624.
    expect(result.html).toContain(`${WORD_BODY_TAB_WIDTH_ATTR}="248"`)
    expect(result.html).toContain(`${WORD_BODY_TAB_STOP_ATTR}="288"`)
    expect(result.html).toContain('width:248px')
    expect(result.html).not.toContain(WORD_BODY_TAB_REFUSED_ATTR)
  })
  it('plans multiple center tabs against sequential advances', () => {
    const html = `<p data-word-format='${JSON.stringify(TABS([1440, 4320]))}'>ab<span data-word-tab="true">\t</span>` +
      `cd<span data-word-tab="true">\t</span>x</p>`
    const result = applyWordBodyTabsInHtml(html, { contentWidthPx: 624, measure: fakeCenterMeasure() })
    expect(result.applied).toBe(1)
    // Tab 1: advance 20, segment "cd" 20 -> gap 96-20-10=66, segment ends at 96+10=106.
    // Tab 2: advance 106, segment "x" 10 -> gap 288-106-5=177.
    expect(result.html).toContain(`${WORD_BODY_TAB_WIDTH_ATTR}="66"`)
    expect(result.html).toContain(`${WORD_BODY_TAB_WIDTH_ATTR}="177"`)
    expect(result.html).toContain(`${WORD_BODY_TAB_STOP_ATTR}="288"`)
  })
  it('handles consecutive tabs and a trailing tab (empty segments)', () => {
    const html = `<p data-word-format='${JSON.stringify(TABS([1440, 4320]))}'>ab<span data-word-tab="true">\t</span>` +
      `<span data-word-tab="true">\t</span>x</p>`
    const result = applyWordBodyTabsInHtml(html, { contentWidthPx: 624, measure: fakeCenterMeasure() })
    expect(result.applied).toBe(1)
    // Tab 1: advance 20, empty segment -> gap 76. Tab 2: advance 96, segment "x" 10 -> gap 187.
    expect(result.html).toContain(`${WORD_BODY_TAB_WIDTH_ATTR}="76"`)
    expect(result.html).toContain(`${WORD_BODY_TAB_WIDTH_ATTR}="187"`)
    const trailing = applyWordBodyTabsInHtml(P_WITH_TAB(TABS([1440]), 'ab', ''),
      { contentWidthPx: 624, measure: fakeCenterMeasure() })
    expect(trailing.applied).toBe(1)
    expect(trailing.html).toContain(`${WORD_BODY_TAB_WIDTH_ATTR}="76"`)
  })
  it('measures supported marks inside the following segment', () => {
    const html = `<p data-word-format='${JSON.stringify(TABS([4320]))}'>a<strong>b</strong><span data-word-tab="true">\t</span>` +
      `<em>tail</em></p>`
    const result = applyWordBodyTabsInHtml(html, { contentWidthPx: 624, measure: fakeCenterMeasure() })
    expect(result.applied).toBe(1)
    expect(result.html).toContain(`${WORD_BODY_TAB_WIDTH_ATTR}="248"`)
    expect(result.html).toContain('<em>tail</em>')
  })
  it('refuses a tail that overlaps the first stop (no skip-ahead, no fallback)', () => {
    // 20 + 300/2 = 170 overruns the 96 stop even though 288 would fit.
    const result = applyWordBodyTabsInHtml(P_WITH_TAB(TABS([1440, 4320]), 'ab', 'x'.repeat(30)),
      { contentWidthPx: 624, measure: fakeCenterMeasure() })
    expect(result.applied).toBe(0)
    expect(result.refused).toEqual(['out-of-stops'])
    expect(result.html).toContain(`${WORD_BODY_TAB_REFUSED_ATTR}="out-of-stops"`)
    expect(result.html).not.toContain(WORD_BODY_TAB_WIDTH_ATTR)
  })
  it('refuses a tail whose right edge would overrun the content width', () => {
    // gap fits at 96 (96-20-25=51) but the segment ends at 96+25=121 > 120.
    const result = applyWordBodyTabsInHtml(P_WITH_TAB(TABS([1440]), 'ab', 'x'.repeat(5)),
      { contentWidthPx: 120, measure: fakeCenterMeasure() })
    expect(result.applied).toBe(0)
    expect(result.refused).toEqual(['out-of-stops'])
    expect(result.html).toContain(`${WORD_BODY_TAB_REFUSED_ATTR}="out-of-stops"`)
  })
  it('never mutates the input HTML string or canonical format attribute', () => {
    const input = P_WITH_TAB(TABS([4320]), 'ab')
    const snapshot = String(input)
    const result = applyWordBodyTabsInHtml(input, { contentWidthPx: 624, measure: fakeCenterMeasure() })
    expect(input).toBe(snapshot)
    expect(result.html).toContain('data-word-format')
    expect(result.html).toContain(WORD_BODY_TAB_ATTR)
  })
})

// --- measureWordBodyTabParagraph center geometry against a mocked layout ---

const rectAt = (top: number, bottom: number, left: number, width: number) => ({
  top, bottom, left, right: left + width, width, height: bottom - top, x: left, y: top, toJSON: () => ({})
}) as DOMRect

/**
 * Fake layout model: 10px per character (times `zoom`), tab spans contribute
 * their stamped inline width, everything on one line at top 0..16.
 */
function mockCenterTabLayout(zoom = 1, options: { wrapSegment?: boolean; paragraphWidth?: number; textOffsetY?: number } = {}) {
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

describe('measureWordBodyTabParagraph (center stops, live geometry)', () => {
  it('does not treat missing rectangles for nonempty text as an empty segment', () => {
    mockCenterTabLayout()
    vi.mocked(Range.prototype.getClientRects).mockReturnValue([] as unknown as DOMRectList)
    const paragraph = liveParagraph(TABS([4320]), 'ab')
    expect(measureWordBodyTabParagraph(paragraph, [288], { alignment: 'center' }))
      .toEqual({ ok: false, reason: 'measurement-unavailable' })
  })
  it('refuses a hard break before the tab as well as inside its following segment', () => {
    mockCenterTabLayout()
    const paragraph = liveParagraph(TABS([4320]), 'a<br>b')
    expect(measureWordBodyTabParagraph(paragraph, [288], { alignment: 'center' }))
      .toEqual({ ok: false, reason: 'measurement-unavailable' })
  })
  it('accepts glyph boxes offset from the inline-block baseline on the same line', () => {
    mockCenterTabLayout(1, { textOffsetY: 3 })
    const paragraph = liveParagraph(TABS([4320]), 'ab')
    expect(measureWordBodyTabParagraph(paragraph, [288], { alignment: 'center' }).ok).toBe(true)
  })
  it('measures the following segment so its advance box centers on the stop', () => {
    mockCenterTabLayout()
    const paragraph = liveParagraph(TABS([4320]), 'ab')
    const result = measureWordBodyTabParagraph(paragraph, [288], { alignment: 'center' })
    expect(result).toEqual({ ok: true, widthsPx: [248], stopsPx: [288] })
    const span = paragraph.querySelector('span[data-word-tab="true"]') as HTMLElement
    expect(span.style.width).toBe('248px')
  })
  it('measures multiple sequential center tabs', () => {
    mockCenterTabLayout()
    document.body.innerHTML = `<p data-word-format='${JSON.stringify(TABS([1440, 4320]))}'>ab` +
      `<span data-word-tab="true">\t</span>cd<span data-word-tab="true">\t</span>x</p>`
    const paragraph = document.body.querySelector('p') as HTMLElement
    // Tab 1: advance 20, segment "cd" 20 -> gap 66. Tab 2's rendered advance is
    // 20+66+20=106 (gap + centered segment); segment "x" 10 -> gap 177.
    const result = measureWordBodyTabParagraph(paragraph, [96, 288], { alignment: 'center' })
    expect(result).toEqual({ ok: true, widthsPx: [66, 177], stopsPx: [96, 288] })
  })
  it('normalizes viewport zoom back to CSS pixels', () => {
    mockCenterTabLayout(2)
    const paragraph = liveParagraph(TABS([4320]), 'ab')
    paragraph.style.width = '500px'
    const result = measureWordBodyTabParagraph(paragraph, [288], { alignment: 'center' })
    expect(result).toEqual({ ok: true, widthsPx: [248], stopsPx: [288] })
  })
  it('neutralizes stale gap widths before measuring (no exhausted-stop wraparound)', () => {
    mockCenterTabLayout()
    const paragraph = liveParagraph(TABS([4320]), 'ab')
    const span = paragraph.querySelector('span[data-word-tab="true"]') as HTMLElement
    span.style.cssText = wordBodyTabSpanCss(400)
    const result = measureWordBodyTabParagraph(paragraph, [288], { alignment: 'center' })
    expect(result).toEqual({ ok: true, widthsPx: [248], stopsPx: [288] })
  })
  it('refuses out-of-stops when the segment overlaps the stop, resetting all spans', () => {
    mockCenterTabLayout()
    const paragraph = liveParagraph(TABS([1440]), 'ab', 'x'.repeat(30))
    const result = measureWordBodyTabParagraph(paragraph, [96], { alignment: 'center' })
    expect(result).toEqual({ ok: false, reason: 'out-of-stops' })
    const span = paragraph.querySelector('span[data-word-tab="true"]') as HTMLElement
    expect(span.style.cssText).toBe('')
  })
  it('refuses measurement-unavailable when the following segment wraps', () => {
    mockCenterTabLayout(1, { wrapSegment: true })
    const paragraph = liveParagraph(TABS([4320]), 'ab')
    const result = measureWordBodyTabParagraph(paragraph, [288], { alignment: 'center' })
    expect(result).toEqual({ ok: false, reason: 'measurement-unavailable' })
    const span = paragraph.querySelector('span[data-word-tab="true"]') as HTMLElement
    expect(span.style.cssText).toBe('')
  })
  it('refuses measurement-unavailable when the paragraph has no rendered box', () => {
    mockCenterTabLayout(1, { paragraphWidth: 0 })
    const paragraph = liveParagraph(TABS([4320]), 'ab')
    const result = measureWordBodyTabParagraph(paragraph, [288], { alignment: 'center' })
    expect(result).toEqual({ ok: false, reason: 'measurement-unavailable' })
  })
  it('refuses measurement-unavailable while fonts are loading', () => {
    mockCenterTabLayout()
    const paragraph = liveParagraph(TABS([4320]), 'ab')
    const original = Object.getOwnPropertyDescriptor(Document.prototype, 'fonts')
    Object.defineProperty(Document.prototype, 'fonts', { configurable: true, value: { status: 'loading' } })
    try {
      expect(measureWordBodyTabParagraph(paragraph, [288], { alignment: 'center' }))
        .toEqual({ ok: false, reason: 'measurement-unavailable' })
    } finally {
      if (original) Object.defineProperty(Document.prototype, 'fonts', original)
      else delete (Document.prototype as { fonts?: unknown }).fonts
    }
  })
})

describe('canonicalLayoutSections center tab integration', () => {
  const geometry = DEFAULT_WORD_PAGE_LAYOUT
  it('stamps measured center tab widths into the derived section HTML without warnings', () => {
    const { sections, warnings } = canonicalLayoutSections(P_WITH_TAB(TABS([4320]), 'ab'), geometry, null,
      undefined, { measureWordBodyTabParagraph: fakeCenterMeasure() })
    expect(warnings).toEqual([])
    expect(sections[0].contentHtml).toContain(`${WORD_BODY_TAB_WIDTH_ATTR}="248"`)
    expect(sections[0].contentHtml).toContain(`${WORD_BODY_TAB_STOP_ATTR}="288"`)
    expect(layoutWarningsBlockPrint(warnings)).toBe(false)
  })
  it('refuses an overlapping center tab with a fatal warning (preview and PDF blocked)', () => {
    const { sections, warnings } = canonicalLayoutSections(P_WITH_TAB(TABS([1440]), 'ab', 'x'.repeat(30)),
      geometry, null, undefined, { measureWordBodyTabParagraph: fakeCenterMeasure() })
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

function centerTabEditor(format: WordBodyTabParagraphFormat | null, before: string, after = 'tail') {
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
  mockCenterTabLayout()
  return { editor, limitations }
}

describe('editor center body tab decorations', () => {
  it('sizes the tab span so the tail centers on the stop, display-only', async () => {
    const { editor } = centerTabEditor(TABS([4320]), 'ab')
    const canonical = JSON.stringify(editor.getJSON())
    await settle()
    const styled = editor.view.dom.querySelector(`[${WORD_BODY_TAB_WIDTH_ATTR}]`) as HTMLElement
    expect(styled).not.toBeNull()
    expect(styled.getAttribute(WORD_BODY_TAB_WIDTH_ATTR)).toBe('248')
    expect(styled.getAttribute(WORD_BODY_TAB_STOP_ATTR)).toBe('288')
    expect(styled.style.width).toBe('248px')
    // Display-only: canonical JSON, serialized HTML and history are untouched.
    expect(JSON.stringify(editor.getJSON())).toBe(canonical)
    expect(editor.getHTML()).not.toContain(WORD_BODY_TAB_WIDTH_ATTR)
    expect(editor.getHTML()).toContain('data-word-tab="true"')
    expect(editor.can().undo()).toBe(false)
  })
  it('recomputes the gap when the following segment changes (reflow)', async () => {
    const { editor } = centerTabEditor(TABS([4320]), 'ab')
    await settle()
    expect((editor.view.dom.querySelector(`[${WORD_BODY_TAB_WIDTH_ATTR}]`) as HTMLElement).style.width).toBe('248px')
    // Append two characters to the tail: gap shrinks from 248 to 238.
    editor.commands.insertContentAt(editor.state.doc.content.size - 1, 'yy')
    await settle()
    const styled = editor.view.dom.querySelector(`[${WORD_BODY_TAB_WIDTH_ATTR}]`) as HTMLElement
    expect(styled.style.width).toBe('238px')
  })
  it('keeps center geometry out of the left/right cache entries (alignment in signature)', async () => {
    const { editor } = centerTabEditor(TABS([4320]), 'ab')
    await settle()
    const cache = new Map<string, Array<{ widthPx: number; stopPx: number }>>()
    const resolution = { sections: [{ columns: { count: 1 } }], blockSections: [0] } as never
    const first = measureWordBodyTabDecorations(editor.view, resolution, cache)
    expect(first.decorations.length).toBe(1)
    // The signature binds each stop's position AND kind (per-stop key format).
    expect([...cache.keys()][0]).toContain('288:center')
  })
  it('reports out-of-stops when the tail overlaps the stop instead of guessing', async () => {
    const { editor, limitations } = centerTabEditor(TABS([1440]), 'ab', 'x'.repeat(30))
    await settle()
    expect(editor.view.dom.querySelector(`[${WORD_BODY_TAB_WIDTH_ATTR}]`)).toBeNull()
    expect(limitations.flat()).toContain(WORD_BODY_TAB_EDITOR_LIMITATIONS['out-of-stops'])
  })
})
