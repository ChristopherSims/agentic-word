// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest'
import { Editor, Extension, Node as TiptapNode } from '@tiptap/core'
import StarterKit from '../../src/shared/editor-starter-kit'
import { EditorPagination } from '../../src/renderer/extensions/editor-pagination'
import {
  measureWordBodyTabDecorations, WORD_BODY_TAB_EDITOR_LIMITATIONS
} from '../../src/renderer/extensions/word-body-tab'
import {
  applyWordBodyTabsInHtml, gateWordBodyTabParagraph, markWordBodyTabInlineBreakConflicts,
  measureWordBodyTabParagraph, planWordBodyTab, refuseWordBodyTabsInHtml, wordBodyTabStopsPx,
  wordBodyTabWarningCode, WORD_BODY_TAB_REFUSED_ATTR, type WordBodyTabParagraphFormat
} from '../../src/renderer/utils/word-body-tab-layout'
import { splitInlinePageBreaksInHtml } from '../../src/renderer/utils/ooxml-layout-dom'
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

const TABS = (twips: number[], alignment = 'left'): WordBodyTabParagraphFormat =>
  ({ version: 1, tabs: twips.map(position => ({ position, alignment })) })

const P_WITH_TAB = (format: WordBodyTabParagraphFormat | null, before: string, after = 'tail', extra = '') =>
  `<p${format ? ` data-word-format='${JSON.stringify(format)}'` : ''}${extra}>${before}` +
  `<span data-word-tab="true">\t</span>${after}</p>`

describe('wordBodyTabStopsPx', () => {
  it('accepts proven explicit left stops and converts twips to px', () => {
    const stops = wordBodyTabStopsPx(TABS([4320, 1440]))
    expect(stops).toEqual({ ok: true, stopsPx: [96, 288] })
  })
  it('refuses a missing or empty stop set instead of guessing Word defaults', () => {
    expect(wordBodyTabStopsPx(null)).toEqual({ ok: false, reason: 'no-explicit-stops' })
    expect(wordBodyTabStopsPx({ version: 1 })).toEqual({ ok: false, reason: 'no-explicit-stops' })
    expect(wordBodyTabStopsPx({ version: 1, tabs: [] })).toEqual({ ok: false, reason: 'no-explicit-stops' })
  })
  it('refuses non-left alignments, leaders, bar/clear stops and duplicates', () => {
    expect(wordBodyTabStopsPx(TABS([1440], 'right'))).toEqual({ ok: false, reason: 'unsupported-stop' })
    expect(wordBodyTabStopsPx(TABS([1440], 'bar'))).toEqual({ ok: false, reason: 'unsupported-stop' })
    expect(wordBodyTabStopsPx(TABS([1440], 'clear'))).toEqual({ ok: false, reason: 'unsupported-stop' })
    expect(wordBodyTabStopsPx({ version: 1, tabs: [{ position: 1440, alignment: 'left', leader: 'dot' }] }))
      .toEqual({ ok: false, reason: 'unsupported-stop' })
    expect(wordBodyTabStopsPx(TABS([1440, 1440]))).toEqual({ ok: false, reason: 'unsupported-stop' })
  })
  it('accepts an explicit leader none', () => {
    const stops = wordBodyTabStopsPx({ version: 1, tabs: [{ position: 1440, alignment: 'left', leader: 'none' }] })
    expect(stops).toEqual({ ok: true, stopsPx: [96] })
  })
})

describe('planWordBodyTab', () => {
  const stops = [96, 288, 480]
  it('chooses the next strictly-forward stop for short preceding text', () => {
    expect(planWordBodyTab(stops, 20, 624)).toEqual({ stopPx: 96, widthPx: 76 })
  })
  it('skips stops the text already passed (long preceding text)', () => {
    expect(planWordBodyTab(stops, 120, 624)).toEqual({ stopPx: 288, widthPx: 168 })
  })
  it('treats a stop the advance merely touches as not forward', () => {
    expect(planWordBodyTab(stops, 96, 624)).toEqual({ stopPx: 288, widthPx: 192 })
  })
  it('returns null when the text overruns the available explicit stops', () => {
    expect(planWordBodyTab(stops, 500, 624)).toBeNull()
  })
  it('returns null when the only forward stop is outside the content width', () => {
    expect(planWordBodyTab(stops, 400, 300)).toBeNull()
  })
})

describe('gateWordBodyTabParagraph', () => {
  const doc = (html: string) => new DOMParser().parseFromString(`<body>${html}</body>`, 'text/html')
  it('accepts an ordinary top-level body paragraph with explicit left stops', () => {
    const p = doc(P_WITH_TAB(TABS([1440]), 'ab')).querySelector('p')!
    expect(gateWordBodyTabParagraph(p)).toBeNull()
  })
  it('refuses headings', () => {
    const h = doc(`<h2 data-word-format='${JSON.stringify(TABS([1440]))}'>ab<span data-word-tab="true">\t</span>x</h2>`).querySelector('h2')!
    expect(gateWordBodyTabParagraph(h)).toBe('unsupported-context')
  })
  it('refuses paragraphs inside tables, lists and note bodies', () => {
    const inner = P_WITH_TAB(TABS([1440]), 'ab')
    expect(gateWordBodyTabParagraph(doc(`<table><tr><td>${inner}</td></tr></table>`).querySelector('p')!)).toBe('unsupported-context')
    expect(gateWordBodyTabParagraph(doc(`<ol><li>${inner}</li></ol>`).querySelector('p')!)).toBe('unsupported-context')
    expect(gateWordBodyTabParagraph(doc(`<div class="footnote-content">${inner}</div>`).querySelector('p')!)).toBe('unsupported-context')
  })
  it('refuses numbered paragraphs and measured headings', () => {
    const numbered = doc(P_WITH_TAB(TABS([1440]), 'ab', 'tail', ' data-word-numbering="1"')).querySelector('p')!
    expect(gateWordBodyTabParagraph(numbered)).toBe('unsupported-context')
    const label = doc(P_WITH_TAB(TABS([1440]), 'ab', 'tail', ' data-numbering-label="1."')).querySelector('p')!
    expect(gateWordBodyTabParagraph(label)).toBe('unsupported-context')
  })
  it('refuses indents and bidi', () => {
    const indented = doc(P_WITH_TAB({ ...TABS([1440]), left: 720 }, 'ab')).querySelector('p')!
    expect(gateWordBodyTabParagraph(indented)).toBe('indents-unsupported')
    const hanging = doc(P_WITH_TAB({ ...TABS([1440]), hanging: 360 }, 'ab')).querySelector('p')!
    expect(gateWordBodyTabParagraph(hanging)).toBe('indents-unsupported')
    const bidi = doc(P_WITH_TAB({ ...TABS([1440]), bidi: true }, 'ab')).querySelector('p')!
    expect(gateWordBodyTabParagraph(bidi)).toBe('bidi-unsupported')
    const rtl = doc(P_WITH_TAB(TABS([1440]), 'ab', 'tail', ' dir="rtl"')).querySelector('p')!
    expect(gateWordBodyTabParagraph(rtl)).toBe('bidi-unsupported')
  })
  it('refuses inline page break, image, object and note-reference combinations', () => {
    const withBreak = doc(P_WITH_TAB(TABS([1440]), 'ab<br data-inline-page-break="true">')).querySelector('p')!
    expect(gateWordBodyTabParagraph(withBreak)).toBe('inline-page-break')
    const withImage = doc(P_WITH_TAB(TABS([1440]), 'ab<img src="data:image/png;base64,AAAA">')).querySelector('p')!
    expect(gateWordBodyTabParagraph(withImage)).toBe('unsupported-context')
    const withObject = doc(P_WITH_TAB(TABS([1440]), 'ab<span data-word-object="marker" data-word-marker="bookmarkStart"></span>')).querySelector('p')!
    expect(gateWordBodyTabParagraph(withObject)).toBe('unsupported-context')
  })
})

/** Fake font: exactly 10px per character; tab spans contribute their stamped width. */
const fakeMeasure: typeof measureWordBodyTabParagraph = (paragraph, stopsPx, options) => {
  const widthsPx: number[] = []
  const stopsUsed: number[] = []
  let advance = 0
  const walk = (node: Node): void => {
    if (node.nodeType === 3) {
      advance += (node.nodeValue ?? '').length * 10
      return
    }
    if (node.nodeType !== 1) return
    const element = node as HTMLElement
    if (element.matches('span[data-word-tab="true"]')) {
      const plan = planWordBodyTab(stopsPx, advance, options?.contentWidthPx ?? 624)
      if (!plan) throw Object.assign(new Error('out'), { code: 'out-of-stops' })
      widthsPx.push(plan.widthPx)
      stopsUsed.push(plan.stopPx)
      advance = plan.stopPx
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

describe('applyWordBodyTabsInHtml', () => {
  it('stamps the measured gap width for short preceding text', () => {
    const result = applyWordBodyTabsInHtml(P_WITH_TAB(TABS([1440, 4320]), 'ab'), { contentWidthPx: 624, measure: fakeMeasure })
    expect(result.applied).toBe(1)
    expect(result.refused).toEqual([])
    expect(result.html).toContain('data-word-body-tab-width="76"')
    expect(result.html).toContain('data-word-body-tab-stop="96"')
    expect(result.html).toContain('width:76px')
    expect(result.html).toContain('data-word-tab="true"')
    expect(result.html).not.toContain(WORD_BODY_TAB_REFUSED_ATTR)
  })
  it('chooses the next forward stop for long preceding text', () => {
    const result = applyWordBodyTabsInHtml(P_WITH_TAB(TABS([1440, 4320]), 'a'.repeat(15)), { contentWidthPx: 624, measure: fakeMeasure })
    expect(result.html).toContain('data-word-body-tab-stop="288"')
    expect(result.html).toContain('data-word-body-tab-width="138"')
  })
  it('plans multiple tabs against sequential advances', () => {
    const html = `<p data-word-format='${JSON.stringify(TABS([1440, 4320]))}'>ab<span data-word-tab="true">\t</span>cdef<span data-word-tab="true">\t</span>x</p>`
    const result = applyWordBodyTabsInHtml(html, { contentWidthPx: 624, measure: fakeMeasure })
    expect(result.applied).toBe(1)
    expect(result.html).toContain('data-word-body-tab-width="76"')
    // Second tab: advance = 96 + 40 = 136 -> next stop 288 -> width 152.
    expect(result.html).toContain('data-word-body-tab-width="152"')
    expect(result.html).toContain('data-word-body-tab-stop="288"')
  })
  it('refuses out-of-stops text with a fatal-marked span and no width', () => {
    const result = applyWordBodyTabsInHtml(P_WITH_TAB(TABS([1440]), 'a'.repeat(30)), { contentWidthPx: 624, measure: fakeMeasure })
    expect(result.applied).toBe(0)
    expect(result.refused).toEqual(['out-of-stops'])
    expect(result.html).toContain(`${WORD_BODY_TAB_REFUSED_ATTR}="out-of-stops"`)
    expect(result.html).not.toContain('data-word-body-tab-width')
  })
  it('refuses paragraphs without proven explicit stops', () => {
    const result = applyWordBodyTabsInHtml(P_WITH_TAB(null, 'ab'), { contentWidthPx: 624, measure: fakeMeasure })
    expect(result.refused).toEqual(['no-explicit-stops'])
    expect(result.html).toContain(`${WORD_BODY_TAB_REFUSED_ATTR}="no-explicit-stops"`)
  })
  it('refuses gated contexts without measuring', () => {
    const measured = vi.fn(fakeMeasure)
    const html = `<table><tr><td>${P_WITH_TAB(TABS([1440]), 'ab')}</td></tr></table>`
    const result = applyWordBodyTabsInHtml(html, { contentWidthPx: 624, measure: measured })
    expect(result.refused).toEqual(['unsupported-context'])
    expect(measured).not.toHaveBeenCalled()
  })
})

describe('canonicalLayoutSections body tab integration', () => {
  const geometry = DEFAULT_WORD_PAGE_LAYOUT
  it('stamps measured widths into the derived section HTML without warnings', () => {
    const { sections, warnings } = canonicalLayoutSections(P_WITH_TAB(TABS([1440, 4320]), 'ab'), geometry, null,
      undefined, { measureWordBodyTabParagraph: fakeMeasure })
    expect(warnings).toEqual([])
    expect(sections[0].contentHtml).toContain('data-word-body-tab-width="76"')
    expect(layoutWarningsBlockPrint(warnings)).toBe(false)
  })
  it('refuses out-of-stops tabs with a fatal warning (preview and PDF blocked)', () => {
    const { sections, warnings } = canonicalLayoutSections(P_WITH_TAB(TABS([1440]), 'a'.repeat(30)), geometry, null,
      undefined, { measureWordBodyTabParagraph: fakeMeasure })
    expect(warnings.map(warning => warning.code)).toEqual(['word-body-tab-out-of-stops'])
    expect(layoutWarningsBlockPrint(warnings)).toBe(true)
    expect(sections[0].contentHtml).toContain(`${WORD_BODY_TAB_REFUSED_ATTR}="out-of-stops"`)
    expect(sections[0].contentHtml).not.toContain('data-word-body-tab-width')
  })
  it('refuses tabs in a multi-column section (read-only print context)', () => {
    const candidate = {
      version: 1,
      sections: [{ version: 1, layout: geometry, anchor: -1, columns: { count: 2, space: 720 } }]
    }
    const { sections, warnings } = canonicalLayoutSections(P_WITH_TAB(TABS([1440]), 'ab'), geometry, candidate,
      undefined, { measureWordBodyTabParagraph: fakeMeasure })
    expect(warnings.map(warning => warning.code)).toEqual(['word-body-tab-context-unsupported'])
    expect(layoutWarningsBlockPrint(warnings)).toBe(true)
    expect(sections[0].contentHtml).toContain(WORD_BODY_TAB_REFUSED_ATTR)
  })
  it('refuses the inline page break combination after the break split', () => {
    const html = `<p data-word-format='${JSON.stringify(TABS([1440]))}'>ab<span data-word-tab="true">\t</span>` +
      `<br data-inline-page-break="true">tail</p>`
    const { sections, warnings } = canonicalLayoutSections(html, geometry, null,
      undefined, { measureWordBodyTabParagraph: fakeMeasure })
    expect(warnings.some(warning => warning.code === 'word-body-tab-inline-page-break')).toBe(true)
    expect(layoutWarningsBlockPrint(warnings)).toBe(true)
    expect(sections[0].contentHtml).toContain(`${WORD_BODY_TAB_REFUSED_ATTR}="inline-page-break"`)
    // The break itself is still honored (existing behavior preserved).
    expect(sections[0].contentHtml).toContain('data-page-break-before="true"')
  })
  it('keeps tab characters in the coverage token stream as pure whitespace', () => {
    const { sections } = canonicalLayoutSections(P_WITH_TAB(TABS([1440]), 'ab', 'tail'), geometry, null,
      undefined, { measureWordBodyTabParagraph: fakeMeasure })
    expect(sections[0].contentHtml).toContain('\t')
  })
})

describe('markWordBodyTabInlineBreakConflicts / refuseWordBodyTabsInHtml', () => {
  it('marks tab paragraphs that also carry an inline page break before the split', () => {
    const split = splitInlinePageBreaksInHtml(
      `<p data-word-format='${JSON.stringify(TABS([1440]))}'>a<span data-word-tab="true">\t</span>` +
      `<br data-inline-page-break="true">b</p>`)
    expect(split.honored).toBe(1)
    expect(split.html).toContain(`${WORD_BODY_TAB_REFUSED_ATTR}="inline-page-break"`)
  })
  it('marks every tab span when a whole fragment is refused', () => {
    const result = refuseWordBodyTabsInHtml(P_WITH_TAB(TABS([1440]), 'ab'), 'unsupported-context')
    expect(result.refused).toBe(1)
    expect(result.html).toContain(WORD_BODY_TAB_REFUSED_ATTR)
  })
  it('leaves fragments without tabs untouched', () => {
    expect(markWordBodyTabInlineBreakConflicts(new DOMParser().parseFromString('<body><p>x<br data-inline-page-break="true"></p></body>', 'text/html'))).toBe(0)
  })
})

describe('wordBodyTabWarningCode', () => {
  it('maps every refusal to a distinct fatal layout warning code', () => {
    const codes = ['no-explicit-stops', 'unsupported-stop', 'unsupported-context', 'indents-unsupported',
      'bidi-unsupported', 'inline-page-break', 'out-of-stops', 'measurement-unavailable'] as const
    const mapped = codes.map(wordBodyTabWarningCode)
    expect(new Set(mapped).size).toBe(codes.length)
    for (const code of mapped) {
      expect(layoutWarningsBlockPrint([{ code }])).toBe(true)
    }
  })
})

// --- Live editor decorations (display-only) --------------------------------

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

/** Fake deterministic layout: 10px per character, tabs advance to their stamped stop. */
function patchFakeLayout(editor: Editor) {
  editor.view.coordsAtPos = () => rect(0, 16, 0, 0)
  const original = HTMLElement.prototype.getBoundingClientRect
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
  return original
}

const editors: Editor[] = []
afterEach(() => {
  while (editors.length) editors.pop()!.destroy()
  vi.restoreAllMocks()
})

const settle = () => new Promise(resolve => setTimeout(resolve, 400))

function tabEditor(format: WordBodyTabParagraphFormat | null, before: string, after = 'tail',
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
  patchFakeLayout(editor)
  return { editor, limitations }
}

describe('editor body tab decorations', () => {
  it('sizes the tab span to the measured forward stop, display-only', async () => {
    const { editor } = tabEditor(TABS([1440, 4320]), 'ab')
    const canonical = JSON.stringify(editor.getJSON())
    await settle()
    const styled = editor.view.dom.querySelector('[data-word-body-tab-width]') as HTMLElement
    expect(styled).not.toBeNull()
    expect(styled.getAttribute('data-word-body-tab-width')).toBe('76')
    expect(styled.style.width).toBe('76px')
    // Display-only: canonical JSON, serialized HTML and history are untouched.
    expect(JSON.stringify(editor.getJSON())).toBe(canonical)
    expect(editor.getHTML()).not.toContain('data-word-body-tab-width')
    expect(editor.getHTML()).toContain('data-word-tab="true"')
    expect(editor.can().undo()).toBe(false)
  })
  it('recomputes widths when the preceding text changes (reflow)', async () => {
    const { editor } = tabEditor(TABS([1440, 4320]), 'ab')
    await settle()
    expect((editor.view.dom.querySelector('[data-word-body-tab-width]') as HTMLElement).style.width).toBe('76px')
    editor.commands.insertContentAt(1, 'xxxx')
    await settle()
    const styled = editor.view.dom.querySelector('[data-word-body-tab-width]') as HTMLElement
    expect(styled.style.width).toBe('36px')
  })
  it('reports out-of-stops instead of guessing a default tab stop', async () => {
    const { editor, limitations } = tabEditor(TABS([1440]), 'a'.repeat(30))
    await settle()
    expect(editor.view.dom.querySelector('[data-word-body-tab-width]')).toBeNull()
    expect(limitations.flat()).toContain(WORD_BODY_TAB_EDITOR_LIMITATIONS['out-of-stops'])
  })
  it('reports missing explicit stops', async () => {
    const { editor, limitations } = tabEditor(null, 'ab')
    await settle()
    expect(limitations.flat()).toContain(WORD_BODY_TAB_EDITOR_LIMITATIONS['no-explicit-stops'])
  })
  it('reports unsupported stop alignments and numbered paragraphs', async () => {
    // Decimal stops (and any non-left/right/center alignment) remain refused;
    // uniform right and center stop sets are supported and covered by
    // word-body-right-tab-layout.test.ts and word-body-center-tab-layout.test.ts.
    const decimal = tabEditor(TABS([1440], 'decimal'), 'ab')
    await settle()
    expect(decimal.limitations.flat()).toContain(WORD_BODY_TAB_EDITOR_LIMITATIONS['unsupported-stop'])
    const numbered = tabEditor(TABS([1440]), 'ab', 'tail', { wordNumbering: { numId: 1, level: 0 } })
    await settle()
    expect(numbered.limitations.flat()).toContain(WORD_BODY_TAB_EDITOR_LIMITATIONS['unsupported-context'])
  })
})
