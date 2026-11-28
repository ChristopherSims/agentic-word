// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest'
import { Editor, Node } from '@tiptap/core'
import StarterKit from '../../src/shared/editor-starter-kit'
import { WordSourceReferences } from '../../src/shared/word-fidelity'
import { resolveEditorPageSections } from '../../src/renderer/utils/editor-pagination-sections'
import { measureWordBodyTabDecorations } from '../../src/renderer/extensions/word-body-tab'
import {
  applyWordBodyTabsInHtml, measureWordBodyTabBars, planWordBodyTabWithDefaults, resolveWordBodyTabStopSequence,
  refuseWordBodyTabsInHtml, WORD_BODY_TAB_BAR_ATTR
} from '../../src/renderer/utils/word-body-tab-layout'

const defaults = { version: 1 as const, intervalTwips: 720, settingsChecksum: null, stylesChecksum: null }
const display = { version: 1, bodyTabDefaults: { ...defaults, paragraphStyleId: null } }
const bar = { position: 2880, alignment: 'bar' as const }
const format = { version: 1 as const, tabs: [bar] }
const attrs = (value: unknown) => JSON.stringify(value).replace(/"/g, '&quot;')
const html = (text = 'Text', fmt = format) => `<p data-word-format="${attrs(fmt)}" data-word-style-display="${attrs(display)}">${text}</p>`
const rect = (left = 0, top = 0, width = 624, height = 24) =>
  ({ left, top, width, height, right: left + width, bottom: top + height } as DOMRect)
function mockGeometry(scale = 1) {
  vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockReturnValue(rect(0, 0, 624 * scale, 24 * scale))
  vi.spyOn(document, 'createRange').mockImplementation(() => ({
    selectNodeContents() {}, getClientRects: () => [rect(0, 2 * scale, 40 * scale, 18 * scale)]
  }) as unknown as Range)
}
afterEach(() => { vi.restoreAllMocks(); document.body.replaceChildren() })

describe('nonconsuming bar stop resolution', () => {
  it('requires opt-in binding and splits bars from advance targets', () => {
    const input = { version: 1 as const, tabs: [bar, { position: 1440, alignment: 'left' as const }] }
    expect(resolveWordBodyTabStopSequence(input)).toEqual({ ok: false, reason: 'unsupported-stop' })
    expect(resolveWordBodyTabStopSequence(input, { bars: true })).toEqual({
      ok: true, alignment: 'left', stops: [{ stopPx: 96, alignment: 'left' }], stopsPx: [96], barsPx: [192]
    })
  })
  it('does not move the default grid beyond a later bar', () => {
    const sequence = resolveWordBodyTabStopSequence({ version: 1, tabs: [bar] }, { bars: true })
    expect(sequence).toMatchObject({ ok: true, stops: [], barsPx: [192], alignment: null })
    if (sequence.ok) expect(planWordBodyTabWithDefaults(sequence.stops, 10, 10, 624, 48))
      .toMatchObject({ stopPx: 48 })
  })
  it.each(['dot', 'heavy'])('never paints a %s leader on a bar', leader => {
    expect(resolveWordBodyTabStopSequence({ version: 1, tabs: [{ ...bar, leader }] }, { bars: true }).ok).toBe(false)
  })
})

describe('physical single-line bar geometry', () => {
  it.each([1, 1.25])('keeps rule geometry in CSS units at scale %s', scale => {
    mockGeometry(scale)
    const p = document.createElement('p')
    p.style.width = '624px'
    p.textContent = 'Text'
    document.body.appendChild(p)
    expect(measureWordBodyTabBars(p, [96, 192], 624)).toEqual([
      { positionPx: 96, heightPx: 24 }, { positionPx: 192, heightPx: 24 }
    ])
  })
  it('refuses wrapped text, edge overflow, empty lines and inline breaks', () => {
    mockGeometry()
    const p = document.createElement('p')
    p.innerHTML = 'Text'
    p.style.width = '624px'
    document.body.appendChild(p)
    expect(measureWordBodyTabBars(p, [624], 624)).toBeNull()
    p.innerHTML = ''
    expect(measureWordBodyTabBars(p, [96], 624)).toBeNull()
    p.innerHTML = 'Text<br>More'
    expect(measureWordBodyTabBars(p, [96], 624)).toBeNull()
    p.innerHTML = 'Text'
    vi.mocked(document.createRange).mockImplementation(() => ({
      selectNodeContents() {}, getClientRects: () => [rect(0, 0, 40, 18), rect(0, 24, 40, 18)]
    }) as unknown as Range)
    expect(measureWordBodyTabBars(p, [96], 624)).toBeNull()
  })
  it('restores temporary tab styles on failure', () => {
    mockGeometry()
    const p = document.createElement('p')
    p.innerHTML = 'Text<span data-word-tab="true" style="width:7px">\t</span>Tail'
    document.body.appendChild(p)
    const before = p.innerHTML
    expect(measureWordBodyTabBars(p, [900], 624, [40])).toBeNull()
    expect(p.innerHTML).toBe(before)
  })
})

describe('bar-only print and editable projections', () => {
  it('stamps only derived HTML, even when there are no tab atoms', () => {
    mockGeometry()
    const original = html()
    const result = applyWordBodyTabsInHtml(original, { contentWidthPx: 624, rootTabDefaults: defaults })
    expect(result.refused).toEqual([])
    expect(result.applied).toBe(1)
    const holder = document.createElement('div')
    holder.innerHTML = result.html
    expect(holder.querySelector(`[${WORD_BODY_TAB_BAR_ATTR}="192"]`)?.getAttribute('style')).toContain('height:24px')
    expect(holder.textContent).toBe('Text')
    expect(original).not.toContain(WORD_BODY_TAB_BAR_ATTR)
  })
  it('blocks unbound, stale and multi-column bar-only print paths', () => {
    mockGeometry()
    expect(applyWordBodyTabsInHtml(html(), { contentWidthPx: 624 }).refused).toEqual(['unbound-context'])
    expect(applyWordBodyTabsInHtml(html(), { contentWidthPx: 624, rootTabDefaults: { ...defaults, intervalTwips: 960 } }).refused)
      .toEqual(['unbound-context'])
    expect(refuseWordBodyTabsInHtml(html(), 'unsupported-context').refused).toBe(1)
  })
  it('uses widget/node decorations without changing canonical JSON or getHTML', () => {
    mockGeometry()
    const wordTab = Node.create({ name: 'wordTab', group: 'inline', inline: true, atom: true,
      renderHTML: () => ['span', { 'data-word-tab': 'true' }, '\t'] })
    const editor = new Editor({ extensions: [StarterKit, WordSourceReferences, wordTab],
      content: { type: 'doc', attrs: { wordBodyTabDefaults: defaults },
        content: [{ type: 'paragraph', attrs: { wordParagraphFormat: format, wordStyleDisplay: display },
          content: [{ type: 'text', text: 'Text' }] }] } })
    try {
      const before = JSON.stringify(editor.getJSON()), beforeHtml = editor.getHTML()
      const measured = measureWordBodyTabDecorations(editor.view,
        resolveEditorPageSections(editor.state.doc, { width: 816, height: 1056, top: 96, right: 96, bottom: 96, left: 96, gap: 24 }))
      expect(measured.limitations).toEqual([])
      expect(measured.decorations).toHaveLength(2)
      expect(JSON.stringify(editor.getJSON())).toBe(before)
      expect(editor.getHTML()).toBe(beforeHtml)
    } finally { editor.destroy() }
  })
})
