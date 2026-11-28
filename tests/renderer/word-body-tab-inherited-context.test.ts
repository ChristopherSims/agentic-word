// @vitest-environment jsdom
/**
 * Style-INHERITED explicit body-tab stops: the renderer binds a paragraph's
 * derived `wordStyleDisplay.bodyTabs` context to the trustworthy root
 * `wordStyles.checksum` and the paragraph's own direct style reference, merges
 * the inherited stops with the direct stops (direct wins a position
 * collision), and refuses any context that is invalid, stale or unbound. No
 * context is ever inferred from the style catalog, flattened into
 * `wordParagraphFormat`, painted into canonical HTML or written to history.
 */
import { afterEach, describe, expect, it, vi } from 'vitest'
import { Editor, Node as TiptapNode } from '@tiptap/core'
import StarterKit from '../../src/shared/editor-starter-kit'
import { DEFAULT_WORD_PAGE_LAYOUT, type WordParagraphFormat } from '../../src/shared/word-formatting'
import { effectiveWordBodyTabFormat } from '../../src/shared/word-body-tab-context'
import {
  applyWordBodyTabsInHtml, bindWordBodyTabContext, effectiveWordBodyTabParagraphFormat,
  gateWordBodyTabParagraph, measureWordBodyTabParagraph, planWordBodyTab,
  resolveWordBodyTabContext, wordStylesChecksum
} from '../../src/renderer/utils/word-body-tab-layout'
import { canonicalLayoutSections } from '../../src/renderer/utils/ooxml-layout-canonical'
import {
  measureWordBodyTabDecorations, WORD_BODY_TAB_EDITOR_LIMITATIONS
} from '../../src/renderer/extensions/word-body-tab'
import { EditorPagination } from '../../src/renderer/extensions/editor-pagination'
import { resolveEditorPageSections } from '../../src/renderer/utils/editor-pagination-sections'
import { WordSourceReferences } from '../../src/shared/word-fidelity'

// jsdom ships no ResizeObserver; the pagination extension only uses it as a re-measure trigger.
if (!('ResizeObserver' in globalThis)) {
  (globalThis as unknown as { ResizeObserver: unknown }).ResizeObserver = class {
    observe() {}
    unobserve() {}
    disconnect() {}
  }
}

const CHECKSUM = 'sha256:' + 'a'.repeat(64)
const STALE_CHECKSUM = 'sha256:' + 'b'.repeat(64)
const STYLES = {
  version: 1, checksum: CHECKSUM, defaultParagraphStyleId: null, defaultCharacterStyleId: null, styles: []
} as const

const context = (overrides: Record<string, unknown> = {}) => ({
  version: 1,
  stylesChecksum: CHECKSUM,
  paragraphStyleId: 'Heading1',
  inheritedStops: [
    { position: 1440, alignment: 'left' },
    { position: 4320, alignment: 'left' }
  ],
  ...overrides
})

const display = (bodyTabs: unknown) => JSON.stringify({ version: 1, bodyTabs })

/** `<p>` carrying a rendered style-display context (and optional direct format). */
const P = (attrs: string, before: string, after = 'tail') =>
  `<p${attrs}>${before}<span data-word-tab="true">\t</span>${after}</p>`

const doc = (html: string) => new DOMParser().parseFromString(`<body>${html}</body>`, 'text/html')

/** Fake font: exactly 10px per character; tab spans advance to their stamped stop. */
const fakeMeasure: typeof measureWordBodyTabParagraph =
  (paragraph, stopsPx, options) => {
    const widthsPx: number[] = []
    const stopsUsed: number[] = []
    let advance = 0
    const walk = (node: Node): void => {
      if (node.nodeType === 3) { advance += (node.nodeValue ?? '').length * 10; return }
      if (node.nodeType !== 1) return
      const element = node as HTMLElement
      if (element.matches('span[data-word-tab="true"]')) {
        const plan = planWordBodyTab(stopsPx, advance, options?.contentWidthPx ?? 624)
        if (!plan) throw new Error('out-of-stops')
        widthsPx.push(plan.widthPx)
        stopsUsed.push(plan.stopPx)
        advance = plan.stopPx
        return
      }
      element.childNodes.forEach(walk)
    }
    try { paragraph.childNodes.forEach(walk) } catch { return { ok: false, reason: 'out-of-stops' } }
    return { ok: true, widthsPx, stopsPx: stopsUsed }
  }

describe('wordStylesChecksum', () => {
  it('reads only a structurally valid captured style summary checksum', () => {
    expect(wordStylesChecksum(STYLES)).toBe(CHECKSUM)
    expect(wordStylesChecksum({ ...STYLES, checksum: 'nope' })).toBeNull()
    expect(wordStylesChecksum({ version: 1 })).toBeNull()
    expect(wordStylesChecksum(null)).toBeNull()
    expect(wordStylesChecksum(undefined)).toBeNull()
  })
})

describe('bindWordBodyTabContext', () => {
  const bodyTabs = context()
  it('is none without a bodyTabs field (legacy direct-only)', () => {
    expect(bindWordBodyTabContext({ version: 1 }, 'Heading1', CHECKSUM)).toEqual({ state: 'none' })
    expect(bindWordBodyTabContext(null, 'Heading1', CHECKSUM)).toEqual({ state: 'none' })
  })
  it('binds a valid context whose checksum and style id match', () => {
    const state = bindWordBodyTabContext({ version: 1, bodyTabs }, 'Heading1', CHECKSUM)
    expect(state.state).toBe('bound')
    if (state.state === 'bound') expect(state.context).toEqual(bodyTabs)
  })
  it('refuses a malformed context', () => {
    expect(bindWordBodyTabContext({ version: 1, bodyTabs: { version: 2 } }, 'Heading1', CHECKSUM))
      .toEqual({ state: 'refused' })
    expect(bindWordBodyTabContext({ version: 1, bodyTabs: { ...bodyTabs, inheritedStops: 'x' } }, 'Heading1', CHECKSUM))
      .toEqual({ state: 'refused' })
  })
  it('refuses a stale checksum, a missing root checksum and a style mismatch', () => {
    expect(bindWordBodyTabContext({ version: 1, bodyTabs }, 'Heading1', STALE_CHECKSUM)).toEqual({ state: 'refused' })
    expect(bindWordBodyTabContext({ version: 1, bodyTabs }, 'Heading1', null)).toEqual({ state: 'refused' })
    expect(bindWordBodyTabContext({ version: 1, bodyTabs }, 'Other', CHECKSUM)).toEqual({ state: 'refused' })
  })
  it('refuses a default-style (null) context on a styled paragraph and vice versa', () => {
    const defaultContext = context({ paragraphStyleId: null })
    expect(bindWordBodyTabContext({ version: 1, bodyTabs: defaultContext }, 'Heading1', CHECKSUM))
      .toEqual({ state: 'refused' })
    expect(bindWordBodyTabContext({ version: 1, bodyTabs: context() }, null, CHECKSUM))
      .toEqual({ state: 'refused' })
  })
})

describe('resolveWordBodyTabContext (rendered element)', () => {
  it('binds from data-word-style-display and data-word-style', () => {
    const paragraph = doc(P(` data-word-style="Heading1" data-word-style-display='${display(context())}'`, 'ab'))
      .querySelector('p')!
    expect(resolveWordBodyTabContext(paragraph, CHECKSUM).state).toBe('bound')
    expect(resolveWordBodyTabContext(paragraph, STALE_CHECKSUM)).toEqual({ state: 'refused' })
  })
  it('is none when the paragraph carries no display metadata', () => {
    const paragraph = doc(P('', 'ab')).querySelector('p')!
    expect(resolveWordBodyTabContext(paragraph, CHECKSUM)).toEqual({ state: 'none' })
  })
})

describe('effectiveWordBodyTabParagraphFormat', () => {
  const paragraph = (attrs: string) => doc(P(attrs, 'ab')).querySelector('p')!
  it('removes a cleared inherited target before measurement, leaving canonical definitions intact', () => {
    const direct = { version: 1, tabs: [{ position: 1440, alignment: 'clear' }] }
    const attrs = ` data-word-style="Heading1" data-word-style-display='${display(context())}' data-word-format='${JSON.stringify(direct)}'`
    const resolved = effectiveWordBodyTabParagraphFormat(paragraph(attrs), CHECKSUM)
    expect(resolved).toEqual({ ok: true, format: { version: 1, tabs: [{ position: 4320, alignment: 'left' }] } })
    const result = applyWordBodyTabsInHtml(P(attrs, 'ab'), {
      contentWidthPx: 624, measure: fakeMeasure, rootStylesChecksum: CHECKSUM
    })
    expect(result.refused).toEqual([])
    expect(result.html).toContain('data-word-body-tab-stop="288"')
    expect(result.html).not.toContain('data-word-body-tab-stop="96"')
    expect(doc(result.html).querySelector('p')!.getAttribute('data-word-format')).toBe(JSON.stringify(direct))
  })
  it('does not use a cleared position as a target or infer default intervals', () => {
    const direct = { version: 1, tabs: [{ position: 1440, alignment: 'clear' }, { position: 4320, alignment: 'clear' }] }
    const attrs = ` data-word-style="Heading1" data-word-style-display='${display(context())}' data-word-format='${JSON.stringify(direct)}'`
    const result = applyWordBodyTabsInHtml(P(attrs, 'ab'), {
      contentWidthPx: 624, measure: fakeMeasure, rootStylesChecksum: CHECKSUM
    })
    expect(result.applied).toBe(0)
    expect(result.refused).not.toEqual([])
  })
  it('merges inherited stops when a context is bound', () => {
    const resolved = effectiveWordBodyTabParagraphFormat(
      paragraph(` data-word-style="Heading1" data-word-style-display='${display(context())}'`), CHECKSUM)
    expect(resolved.ok).toBe(true)
    if (resolved.ok) expect(resolved.format?.tabs).toEqual([
      { position: 1440, alignment: 'left' }, { position: 4320, alignment: 'left' }
    ])
  })
  it('lets a direct stop override an inherited stop at the same position and preserves direct fields', () => {
    const direct: WordParagraphFormat = {
      version: 1, after: 240, tabs: [{ position: 4320, alignment: 'right' }]
    }
    const resolved = effectiveWordBodyTabParagraphFormat(paragraph(
      ` data-word-style="Heading1" data-word-style-display='${display(context())}'` +
      ` data-word-format='${JSON.stringify(direct)}'`), CHECKSUM)
    expect(resolved.ok).toBe(true)
    if (resolved.ok) {
      expect(resolved.format?.tabs).toEqual([
        { position: 1440, alignment: 'left' }, { position: 4320, alignment: 'right' }
      ])
      expect(resolved.format?.after).toBe(240)
    }
  })
  it('refuses an unbound context instead of falling back to the direct format', () => {
    const direct: WordParagraphFormat = { version: 1, tabs: [{ position: 1440, alignment: 'left' }] }
    const resolved = effectiveWordBodyTabParagraphFormat(paragraph(
      ` data-word-style="Heading1" data-word-style-display='${display(context())}'` +
      ` data-word-format='${JSON.stringify(direct)}'`), STALE_CHECKSUM)
    expect(resolved).toEqual({ ok: false, reason: 'unbound-context' })
  })
  it('refuses an unsupported direct stop even with a bound context', () => {
    const direct = { version: 1, tabs: [{ position: 1440, alignment: 'decimal' }] }
    const resolved = effectiveWordBodyTabParagraphFormat(paragraph(
      ` data-word-style="Heading1" data-word-style-display='${display(context())}'` +
      ` data-word-format='${JSON.stringify(direct)}'`), CHECKSUM)
    expect(resolved).toEqual({ ok: false, reason: 'unsupported-stop' })
  })
  it('leaves a direct-only paragraph exactly as the legacy path would', () => {
    const direct: WordParagraphFormat = { version: 1, tabs: [{ position: 2880, alignment: 'center' }] }
    const resolved = effectiveWordBodyTabParagraphFormat(
      paragraph(` data-word-format='${JSON.stringify(direct)}'`), null)
    expect(resolved.ok).toBe(true)
    if (resolved.ok) expect(resolved.format).toEqual(direct)
  })
})

describe('gateWordBodyTabParagraph context gate', () => {
  it('accepts a bound context and refuses an invalid, stale or missing-root context', () => {
    const bound = doc(P(` data-word-style="Heading1" data-word-style-display='${display(context())}'`, 'ab'))
      .querySelector('p')!
    expect(gateWordBodyTabParagraph(bound, { rootStylesChecksum: CHECKSUM })).toBeNull()
    expect(gateWordBodyTabParagraph(bound, { rootStylesChecksum: STALE_CHECKSUM })).toBe('unbound-context')
    expect(gateWordBodyTabParagraph(bound, {})).toBe('unbound-context')
    const malformed = doc(P(` data-word-style="Heading1" data-word-style-display='${display({ version: 2 })}'`, 'ab'))
      .querySelector('p')!
    expect(gateWordBodyTabParagraph(malformed, { rootStylesChecksum: CHECKSUM })).toBe('unbound-context')
  })
  it('leaves paragraphs without a context unchanged', () => {
    const plain = doc(P(` data-word-format='${JSON.stringify({ version: 1 })}'`, 'ab')).querySelector('p')!
    expect(gateWordBodyTabParagraph(plain, {})).toBeNull()
  })
})

describe('applyWordBodyTabsInHtml inherited stops', () => {
  const boundAttrs = ` data-word-style="Heading1" data-word-style-display='${display(context())}'`
  it('stamps the measured gap from inherited stops for a bound context', () => {
    const result = applyWordBodyTabsInHtml(P(boundAttrs, 'ab'),
      { contentWidthPx: 624, measure: fakeMeasure, rootStylesChecksum: CHECKSUM })
    expect(result.applied).toBe(1)
    expect(result.refused).toEqual([])
    expect(result.html).toContain('data-word-body-tab-width="76"')
    expect(result.html).toContain('data-word-body-tab-stop="96"')
    // Display-only: the canonical direct format attr is untouched and no
    // leader/canonical tab attribute is introduced.
    expect(result.html).toContain('data-word-style-display')
    expect(result.html).not.toContain('data-word-body-tab-leader=')
    expect(result.html).toContain('data-word-tab="true"')
  })
  it('merges a direct stop that overrides an inherited stop position', () => {
    const direct = { version: 1, tabs: [{ position: 1440, alignment: 'right' }] }
    const result = applyWordBodyTabsInHtml(
      P(`${boundAttrs} data-word-format='${JSON.stringify(direct)}'`, 'ab'),
      { contentWidthPx: 624, measure: fakeMeasure, rootStylesChecksum: CHECKSUM })
    expect(result.applied).toBe(1)
    // The first forward stop is still 96px (1440 twips); direct kind is used.
    expect(result.html).toContain('data-word-body-tab-stop="96"')
  })
  it('refuses a stale checksum, a malformed context and a missing root context', () => {
    const stale = applyWordBodyTabsInHtml(P(boundAttrs, 'ab'),
      { contentWidthPx: 624, measure: fakeMeasure, rootStylesChecksum: STALE_CHECKSUM })
    expect(stale.applied).toBe(0)
    expect(stale.refused).toEqual(['unbound-context'])
    expect(stale.html).toContain('data-word-body-tab-refused="unbound-context"')
    const malformed = applyWordBodyTabsInHtml(
      P(` data-word-style="Heading1" data-word-style-display='${display({ version: 9 })}'`, 'ab'),
      { contentWidthPx: 624, measure: fakeMeasure, rootStylesChecksum: CHECKSUM })
    expect(malformed.refused).toEqual(['unbound-context'])
    const missing = applyWordBodyTabsInHtml(P(boundAttrs, 'ab'), { contentWidthPx: 624, measure: fakeMeasure })
    expect(missing.refused).toEqual(['unbound-context'])
  })
  it('refuses a binding mismatch (style reference does not match the context)', () => {
    const mismatch = applyWordBodyTabsInHtml(
      P(` data-word-style="Other" data-word-style-display='${display(context())}'`, 'ab'),
      { contentWidthPx: 624, measure: fakeMeasure, rootStylesChecksum: CHECKSUM })
    expect(mismatch.refused).toEqual(['unbound-context'])
  })
  it('never infers inherited stops from the catalog for an unbound paragraph', () => {
    // No bodyTabs context at all: the paragraph keeps its legacy refusal.
    const result = applyWordBodyTabsInHtml(P(' data-word-style="Heading1"', 'ab'),
      { contentWidthPx: 624, measure: fakeMeasure, rootStylesChecksum: CHECKSUM })
    expect(result.refused).toEqual(['no-explicit-stops'])
  })
})

describe('canonicalLayoutSections inherited context', () => {
  const geometry = DEFAULT_WORD_PAGE_LAYOUT
  const boundAttrs = ` data-word-style="Heading1" data-word-style-display='${display(context())}'`
  it('stamps inherited stops when the root checksum is threaded through', () => {
    const { sections, warnings } = canonicalLayoutSections(P(boundAttrs, 'ab'), geometry, null, undefined,
      { measureWordBodyTabParagraph: fakeMeasure, rootStylesChecksum: CHECKSUM })
    expect(warnings).toEqual([])
    expect(sections[0].contentHtml).toContain('data-word-body-tab-width="76"')
  })
  it('raises a fatal unbound-context warning when the root checksum is missing', () => {
    const { sections, warnings } = canonicalLayoutSections(P(boundAttrs, 'ab'), geometry, null, undefined,
      { measureWordBodyTabParagraph: fakeMeasure })
    expect(warnings.map(warning => warning.code)).toEqual(['word-body-tab-context-unbound'])
    expect(sections[0].contentHtml).toContain('data-word-body-tab-refused="unbound-context"')
  })
  it('raises a fatal unbound-context warning when the threaded checksum is stale', () => {
    const { warnings } = canonicalLayoutSections(P(boundAttrs, 'ab'), geometry, null, undefined,
      { measureWordBodyTabParagraph: fakeMeasure, rootStylesChecksum: STALE_CHECKSUM })
    expect(warnings.map(warning => warning.code)).toEqual(['word-body-tab-context-unbound'])
  })
})

describe('effectiveWordBodyTabFormat direct merge contract', () => {
  it('returns the direct format unchanged with no context', () => {
    const direct: WordParagraphFormat = { version: 1, tabs: [{ position: 1440, alignment: 'left' }] }
    expect(effectiveWordBodyTabFormat(direct, null)).toEqual(direct)
    expect(effectiveWordBodyTabFormat(null, null)).toBeNull()
  })
})

// --- Live editor decorations (display-only, context-bound) ------------------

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

/** Fake deterministic layout: 10px per character, tabs advance to their stamped stop. */
function patchFakeLayout(editor: Editor) {
  editor.view.coordsAtPos = () => rect(0, 16, 0, 0)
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
}

const editors: Editor[] = []
afterEach(() => {
  while (editors.length) editors.pop()!.destroy()
  vi.restoreAllMocks()
})

const settle = () => new Promise(resolve => setTimeout(resolve, 400))

/** Inline decorations carry their DOM attributes on the internal type. */
const decorationAttrs = (decoration: unknown): Record<string, string> =>
  (decoration as { type: { attrs: Record<string, string> } }).type.attrs

function contextEditor(options: {
  checksum?: string
  bodyTabs?: unknown
  wordStyles?: unknown
  styleId?: string
  directFormat?: unknown
  before?: string
} = {}) {
  const limitations: string[][] = []
  const editor = new Editor({
    extensions: [StarterKit, TestWordTab, WordSourceReferences,
      EditorPagination.configure({ onLimitations: value => limitations.push(value) })],
    content: {
      type: 'doc',
      attrs: { wordStyles: options.wordStyles ?? { ...STYLES, checksum: options.checksum ?? CHECKSUM } },
      content: [{
        type: 'paragraph',
        attrs: {
          wordStyleId: options.styleId ?? 'Heading1',
          wordStyleDisplay: { version: 1, bodyTabs: options.bodyTabs ?? context() },
          wordParagraphFormat: options.directFormat ?? null
        },
        content: [
          { type: 'text', text: options.before ?? 'ab' },
          { type: 'wordTab' },
          { type: 'text', text: 'tail' }
        ]
      }]
    }
  })
  editors.push(editor)
  document.body.appendChild(editor.view.dom)
  patchFakeLayout(editor)
  return { editor, limitations }
}

/** A context-only paragraph (no measurement-cycle extension) plus its resolution. */
function directEditor(options: { wordStyles?: unknown; bodyTabs?: unknown; styleId?: string } = {}) {
  const editor = new Editor({
    extensions: [StarterKit, TestWordTab, WordSourceReferences],
    content: {
      type: 'doc',
      attrs: { wordStyles: options.wordStyles ?? STYLES },
      content: [{
        type: 'paragraph',
        attrs: {
          wordStyleId: options.styleId ?? 'Heading1',
          wordStyleDisplay: { version: 1, bodyTabs: options.bodyTabs ?? context() }
        },
        content: [{ type: 'text', text: 'ab' }, { type: 'wordTab' }, { type: 'text', text: 'tail' }]
      }]
    }
  })
  editors.push(editor)
  document.body.appendChild(editor.view.dom)
  patchFakeLayout(editor)
  const resolution = resolveEditorPageSections(editor.state.doc, {
    width: 500, height: 700, top: 0, bottom: 0, left: 0, right: 0, gap: 0
  })
  return { editor, resolution }
}

describe('editor body tab decorations from inherited context', () => {
  it('sizes the tab span from the bound inherited stops, display-only', async () => {
    const { editor } = contextEditor()
    const canonical = JSON.stringify(editor.getJSON())
    await settle()
    const styled = editor.view.dom.querySelector('[data-word-body-tab-width]') as HTMLElement
    expect(styled).not.toBeNull()
    expect(styled.getAttribute('data-word-body-tab-width')).toBe('76')
    expect(styled.style.width).toBe('76px')
    // Display-only: canonical JSON, serialized HTML and history are untouched,
    // and no measured width leaks into the canonical HTML.
    expect(JSON.stringify(editor.getJSON())).toBe(canonical)
    expect(editor.getHTML()).not.toContain('data-word-body-tab-width')
    expect(editor.getHTML()).toContain('data-word-tab="true"')
    expect(editor.getHTML()).toContain('data-word-style-display')
    expect(editor.can().undo()).toBe(false)
  })
  it('resets stale decorations when the paragraph context changes', async () => {
    const { editor, limitations } = contextEditor()
    await settle()
    expect((editor.view.dom.querySelector('[data-word-body-tab-width]') as HTMLElement).style.width).toBe('76px')
    editor.commands.setTextSelection(2)
    editor.commands.updateAttributes('paragraph', {
      wordStyleDisplay: { version: 1, bodyTabs: context({ inheritedStops: [{ position: 2880, alignment: 'left' }] }) }
    })
    await settle()
    const styled = editor.view.dom.querySelector('[data-word-body-tab-width]') as HTMLElement
    expect(styled.style.width).toBe('172px')
    expect(limitations.flat()).not.toContain(WORD_BODY_TAB_EDITOR_LIMITATIONS['unbound-context'])
  })
  it('reports an unbound context when the style reference does not match', async () => {
    const { editor, limitations } = contextEditor({ styleId: 'Other' })
    await settle()
    expect(editor.view.dom.querySelector('[data-word-body-tab-width]')).toBeNull()
    expect(limitations.flat()).toContain(WORD_BODY_TAB_EDITOR_LIMITATIONS['unbound-context'])
  })
  it('never infers stops from an invalid display payload (drops it and refuses)', async () => {
    const { editor, limitations } = contextEditor({ bodyTabs: { version: 3 } })
    await settle()
    expect(editor.view.dom.querySelector('[data-word-body-tab-width]')).toBeNull()
    expect(limitations.flat()).toContain(WORD_BODY_TAB_EDITOR_LIMITATIONS['no-explicit-stops'])
  })
  it('keeps direct-only legacy paragraphs unchanged', async () => {
    const limitations: string[][] = []
    const editor = new Editor({
      extensions: [StarterKit, TestWordTab, WordSourceReferences,
        EditorPagination.configure({ onLimitations: value => limitations.push(value) })],
      content: {
        type: 'doc',
        content: [{
          type: 'paragraph',
          attrs: { wordParagraphFormat: { version: 1, tabs: [{ position: 1440, alignment: 'left' }] } },
          content: [{ type: 'text', text: 'ab' }, { type: 'wordTab' }, { type: 'text', text: 'tail' }]
        }]
      }
    })
    editors.push(editor)
    document.body.appendChild(editor.view.dom)
    patchFakeLayout(editor)
    await settle()
    const styled = editor.view.dom.querySelector('[data-word-body-tab-width]') as HTMLElement
    expect(styled).not.toBeNull()
    expect(styled.style.width).toBe('76px')
  })
  it('measures inherited stops directly through the exported decoration pass', () => {
    const { editor, resolution } = directEditor()
    const cache = new Map<string, Array<{ widthPx: number; stopPx: number }>>()
    const first = measureWordBodyTabDecorations(editor.view, resolution, cache)
    expect(first.limitations).toEqual([])
    expect(first.decorations.length).toBe(1)
    expect(decorationAttrs(first.decorations[0])['data-word-body-tab-width']).toBe('76')
    expect(cache.size).toBe(1)
    // A second pass over an unchanged document reuses the cache exactly.
    const second = measureWordBodyTabDecorations(editor.view, resolution, cache)
    expect(second.decorations.length).toBe(1)
    expect(cache.size).toBe(1)
  })
  it('binds the inherited context into the cache key (a context change never reuses geometry)', () => {
    const first = directEditor()
    const second = directEditor({ bodyTabs: context({ inheritedStops: [{ position: 2880, alignment: 'left' }] }) })
    const cache = new Map<string, Array<{ widthPx: number; stopPx: number }>>()
    const a = measureWordBodyTabDecorations(first.editor.view, first.resolution, cache)
    expect(decorationAttrs(a.decorations[0])['data-word-body-tab-width']).toBe('76')
    const b = measureWordBodyTabDecorations(second.editor.view, second.resolution, cache)
    // Same paragraph content and font, different inherited stops: a fresh
    // measurement (stop 192 -> gap 172), never the cached 76.
    expect(decorationAttrs(b.decorations[0])['data-word-body-tab-width']).toBe('172')
    expect(cache.size).toBe(2)
  })
  it('refuses a stale checksum without reusing cached geometry', () => {
    const valid = directEditor()
    const stale = directEditor({ wordStyles: { ...STYLES, checksum: STALE_CHECKSUM } })
    const cache = new Map<string, Array<{ widthPx: number; stopPx: number }>>()
    expect(measureWordBodyTabDecorations(valid.editor.view, valid.resolution, cache).decorations.length).toBe(1)
    const refused = measureWordBodyTabDecorations(stale.editor.view, stale.resolution, cache)
    expect(refused.decorations.length).toBe(0)
    expect(refused.limitations).toContain(WORD_BODY_TAB_EDITOR_LIMITATIONS['unbound-context'])
  })
})
