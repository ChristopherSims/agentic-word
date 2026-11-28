// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest'
import { Editor } from '@tiptap/core'
import StarterKit from '../../src/shared/editor-starter-kit'
import { Table } from '@tiptap/extension-table'
import TableRow from '@tiptap/extension-table-row'
import TableCell from '@tiptap/extension-table-cell'
import TableHeader from '@tiptap/extension-table-header'
import { CanonicalSchemaExtensions } from '../../src/shared/canonical-schema'
import { EditorPagination } from '../../src/renderer/extensions/editor-pagination'
import {
  INLINE_PAGE_BREAK_NODE, inlinePageBreakSplits, mergeInlineBreakLineStarts
} from '../../src/renderer/utils/inline-page-break-layout'
import {
  deriveLayoutSections, extractTextTokens, splitInlinePageBreaksInHtml, splitInlinePageBreaksUnder
} from '../../src/renderer/utils/ooxml-layout-dom'
import { canonicalLayoutSections } from '../../src/renderer/utils/ooxml-layout-canonical'
import { DEFAULT_WORD_PAGE_LAYOUT } from '../../src/shared/word-formatting'
import type { EditorPageGeometry } from '../../src/renderer/utils/editor-page-layout'

// jsdom ships no ResizeObserver; the extension only uses it as a re-measure trigger.
if (!('ResizeObserver' in globalThis)) {
  (globalThis as unknown as { ResizeObserver: unknown }).ResizeObserver = class {
    observe() {}
    unobserve() {}
    disconnect() {}
  }
}

const BREAK = '<br data-inline-page-break="true">'

describe('mergeInlineBreakLineStarts', () => {
  it('leaves plain line starts untouched when there are no breaks', () => {
    const merged = mergeInlineBreakLineStarts([1, 20, 40], [], 60)
    expect(merged.lineStarts).toEqual([1, 20, 40])
    expect(merged.forcedBreaks.size).toBe(0)
    expect(merged.trailingBreak).toBe(false)
  })

  it('inserts a mid-paragraph split as a forced fragment boundary', () => {
    const merged = mergeInlineBreakLineStarts([1, 30], [12], 60)
    expect(merged.lineStarts).toEqual([1, 12, 30])
    expect([...merged.forcedBreaks]).toEqual([12])
    expect(merged.trailingBreak).toBe(false)
  })

  it('does not duplicate a split that already is a natural line start', () => {
    const merged = mergeInlineBreakLineStarts([1, 12, 30], [12], 60)
    expect(merged.lineStarts).toEqual([1, 12, 30])
    expect([...merged.forcedBreaks]).toEqual([12])
  })

  it('reports a trailing break separately so the following block paginates', () => {
    const merged = mergeInlineBreakLineStarts([1, 12], [12, 60], 60)
    expect(merged.lineStarts).toEqual([1, 12])
    expect([...merged.forcedBreaks]).toEqual([12])
    expect(merged.trailingBreak).toBe(true)
  })

  it('keeps consecutive breaks as separate forced pages', () => {
    const merged = mergeInlineBreakLineStarts([1], [4, 5], 8)
    expect(merged.lineStarts).toEqual([1, 4, 5])
    expect([...merged.forcedBreaks]).toEqual([4, 5])
    expect(merged.trailingBreak).toBe(false)
  })
})

describe('inlinePageBreakSplits', () => {
  const editors: Editor[] = []
  afterEach(() => editors.splice(0).forEach(editor => editor.destroy()))
  const makeEditor = (content: string) => {
    const editor = new Editor({ extensions: [StarterKit, ...CanonicalSchemaExtensions], content })
    editors.push(editor)
    return editor
  }

  it('locates the position right after the atom inside a paragraph', () => {
    const editor = makeEditor(`<p>A${BREAK}B</p>`)
    const paragraph = editor.state.doc.firstChild!
    // 'A' occupies 1..2, the atom sits at 2 (nodeSize 1): the split is 3.
    expect(inlinePageBreakSplits(paragraph, 0)).toEqual([3])
  })

  it('reports every atom in document order, including trailing ones', () => {
    const editor = makeEditor(`<p>A${BREAK}B${BREAK}</p>`)
    const paragraph = editor.state.doc.firstChild!
    const end = paragraph.nodeSize - 1
    const splits = inlinePageBreakSplits(paragraph, 0)
    expect(splits).toHaveLength(2)
    expect(splits[1]).toBe(end)
  })

  it('ignores plain hard breaks', () => {
    const editor = makeEditor('<p>A<br>B</p>')
    expect(inlinePageBreakSplits(editor.state.doc.firstChild!, 0)).toEqual([])
    expect(editor.state.doc.firstChild!.type.name).toBe('paragraph')
    expect(INLINE_PAGE_BREAK_NODE).toBe('inlinePageBreak')
  })
})

describe('splitInlinePageBreaksInHtml', () => {
  it('splits a paragraph at the break, preserving run markup on both sides', () => {
    const result = splitInlinePageBreaksInHtml(`<p class="x">Hello <strong>beautiful${BREAK}world</strong>!</p>`)
    expect(result).toMatchObject({ honored: 1, refused: 0 })
    const doc = new DOMParser().parseFromString(`<body>${result.html}</body>`, 'text/html')
    const blocks = Array.from(doc.body.children)
    expect(blocks).toHaveLength(2)
    expect(blocks[0].tagName).toBe('P')
    expect(blocks[0].className).toBe('x')
    expect(blocks[0].innerHTML).toBe('Hello <strong>beautiful</strong>')
    expect(blocks[1].tagName).toBe('P')
    expect(blocks[1].className).toBe('x')
    expect(blocks[1].getAttribute('data-page-break-before')).toBe('true')
    expect(blocks[1].innerHTML).toBe('<strong>world</strong>!')
    expect(result.html).not.toContain('data-inline-page-break="true"')
  })

  it('keeps token coverage exact across a split', () => {
    const source = `<p>Alpha beta${BREAK}gamma delta</p><p>epsilon</p>`
    const before = extractTextTokens(source)
    const after = extractTextTokens(splitInlinePageBreaksInHtml(source).html)
    expect(after).toEqual(before)
  })

  it('splits a leading break, leaving the empty first part behind', () => {
    const result = splitInlinePageBreaksInHtml(`<p>${BREAK}text</p>`)
    expect(result.honored).toBe(1)
    const doc = new DOMParser().parseFromString(`<body>${result.html}</body>`, 'text/html')
    expect(doc.body.children).toHaveLength(2)
    expect(doc.body.children[0].textContent).toBe('')
    expect(doc.body.children[1].getAttribute('data-page-break-before')).toBe('true')
    expect(doc.body.children[1].textContent).toBe('text')
  })

  it('splits a trailing break so the following block starts a new page', () => {
    const result = splitInlinePageBreaksInHtml(`<p>text${BREAK}</p><p>next</p>`)
    expect(result.honored).toBe(1)
    const doc = new DOMParser().parseFromString(`<body>${result.html}</body>`, 'text/html')
    expect(doc.body.children).toHaveLength(3)
    expect(doc.body.children[1].getAttribute('data-page-break-before')).toBe('true')
    expect(doc.body.children[2].textContent).toBe('next')
  })

  it('honors consecutive breaks as one forced boundary each', () => {
    const result = splitInlinePageBreaksInHtml(`<p>A${BREAK}${BREAK}B</p>`)
    expect(result.honored).toBe(2)
    const doc = new DOMParser().parseFromString(`<body>${result.html}</body>`, 'text/html')
    const blocks = Array.from(doc.body.children)
    expect(blocks).toHaveLength(3)
    expect(blocks[0].textContent).toBe('A')
    expect(blocks[1].getAttribute('data-page-break-before')).toBe('true')
    expect(blocks[1].textContent).toBe('')
    expect(blocks[2].getAttribute('data-page-break-before')).toBe('true')
    expect(blocks[2].textContent).toBe('B')
  })

  it('maps a break directly in the flow to the block page-break marker', () => {
    const result = splitInlinePageBreaksInHtml(`<p>a</p>${BREAK}<p>b</p>`)
    expect(result.honored).toBe(1)
    const doc = new DOMParser().parseFromString(`<body>${result.html}</body>`, 'text/html')
    expect(doc.body.querySelectorAll('[data-page-break]')).toHaveLength(1)
  })

  it.each([
    ['table cell', `<table><tbody><tr><td><p>a${BREAK}b</p></td></tr></tbody></table>`],
    ['list item', `<ul><li>a${BREAK}b</li></ul>`],
    ['ordered list item', `<ol><li>a${BREAK}b</li></ol>`],
    ['footnote body', `<div class="footnote-content" data-footnote-id="1"><p>a${BREAK}b</p></div>`],
    ['captured word object', `<span data-word-object="marker">${BREAK}</span>`]
  ])('refuses a break inside a %s with an explicit marker', (_label, html) => {
    const result = splitInlinePageBreaksInHtml(html)
    expect(result.honored).toBe(0)
    expect(result.refused).toBe(1)
    expect(result.html).toContain('data-inline-page-break-refused="true"')
    expect(result.html).toContain('data-inline-page-break="true"')
  })

  it('splits through a blockquote wrapper without losing it', () => {
    const result = splitInlinePageBreaksInHtml(`<blockquote><p>a${BREAK}b</p></blockquote>`)
    expect(result).toMatchObject({ honored: 1, refused: 0 })
    const doc = new DOMParser().parseFromString(`<body>${result.html}</body>`, 'text/html')
    const quotes = doc.body.querySelectorAll('blockquote')
    expect(quotes).toHaveLength(2)
    expect(quotes[1].getAttribute('data-page-break-before')).toBe('true')
  })

  it('works on a live root element and reports counts', () => {
    const host = document.createElement('div')
    host.innerHTML = `<p>a${BREAK}b</p><p>c</p>`
    const result = splitInlinePageBreaksUnder(host)
    expect(result).toEqual({ honored: 1, refused: 0 })
    expect(host.children).toHaveLength(3)
    expect(host.children[1].getAttribute('data-page-break-before')).toBe('true')
  })
})

describe('layout section wiring', () => {
  it('deriveLayoutSections emits continuation blocks with a forced break', () => {
    const sections = deriveLayoutSections(`<p>Before${BREAK}After</p>`, DEFAULT_WORD_PAGE_LAYOUT)
    expect(sections).toHaveLength(1)
    expect(sections[0].contentHtml).toContain('data-page-break-before="true"')
    expect(sections[0].contentHtml).not.toContain('data-inline-page-break="true"')
  })

  it('canonicalLayoutSections honors breaks after anchor slicing and keeps coverage', () => {
    const catalog = { version: 1, sections: [
      { version: 1, anchor: 3, layout: DEFAULT_WORD_PAGE_LAYOUT },
      { version: 1, anchor: -1, layout: DEFAULT_WORD_PAGE_LAYOUT }
    ] }
    const result = canonicalLayoutSections(
      `<p data-word-block="3">First${BREAK}continued</p><p data-word-block="1">Second</p>`,
      DEFAULT_WORD_PAGE_LAYOUT, catalog)
    expect(result.sections).toHaveLength(2)
    expect(result.sections[0].contentHtml).toContain('data-page-break-before="true"')
    expect(result.sections[0].contentHtml).toContain('continued')
    expect(result.sections[1].contentHtml).toContain('Second')
    expect(result.sections[1].contentHtml).not.toContain('continued')
    expect(result.warnings).toEqual([])
  })

  it('canonicalLayoutSections warns explicitly for refused breaks on both paths', () => {
    const table = `<table><tbody><tr><td><p>a${BREAK}b</p></td></tr></tbody></table>`
    const plain = canonicalLayoutSections(table, DEFAULT_WORD_PAGE_LAYOUT, null)
    expect(plain.warnings.map(warning => warning.code)).toEqual(['inline-page-break-refused'])
    const catalog = { version: 1, sections: [{ version: 1, anchor: -1, layout: DEFAULT_WORD_PAGE_LAYOUT }] }
    const bound = canonicalLayoutSections(table, DEFAULT_WORD_PAGE_LAYOUT, catalog)
    expect(bound.warnings.map(warning => warning.code)).toEqual(['inline-page-break-refused'])
    // The break is still present and marked — never silently dropped.
    expect(bound.sections[0].contentHtml).toContain('data-inline-page-break-refused="true"')
  })
})

// ─── Live editor pagination ───

const geometry: EditorPageGeometry = { width: 400, height: 300, top: 10, bottom: 10, left: 10, right: 10, gap: 20 }

describe('editor pagination at inline page breaks', () => {
  const editors: Editor[] = []
  afterEach(() => {
    editors.splice(0).forEach(editor => editor.destroy())
    vi.useRealTimers()
    vi.restoreAllMocks()
  })

  interface PaginatedFixture {
    editor: Editor
    limitations: string[]
    measure: () => void
  }

  /**
   * Mount a real editor with the pagination extension and stub only the
   * coordinate reads jsdom cannot perform. `lines` maps a content position
   * threshold list: [startPos, top, bottom] entries, evaluated in order.
   */
  const fixture = (content: string, lines: Array<[number, number, number]>,
    options: { sections?: (doc: unknown, fallback: EditorPageGeometry) => unknown } = {}): PaginatedFixture => {
    vi.useFakeTimers()
    const element = document.createElement('div')
    document.body.appendChild(element)
    const limitations: string[] = []
    const editor = new Editor({
      element,
      extensions: [StarterKit, Table, TableRow, TableCell, TableHeader, ...CanonicalSchemaExtensions,
        EditorPagination.configure({
          geometry: () => geometry,
          ...(options.sections ? { sections: options.sections as never } : {}),
          onPageCount: () => {},
          onLimitations: value => { limitations.splice(0, limitations.length, ...value) }
        })],
      content
    })
    editors.push(editor)
    vi.spyOn(editor.view, 'coordsAtPos').mockImplementation(((pos: number) => {
      let rect = { top: 10, bottom: 30, left: 0, right: 0 }
      for (const [start, top, bottom] of lines) {
        if (pos >= start) rect = { top, bottom, left: 0, right: 0 }
      }
      return rect
    }) as never)
    return { editor, limitations, measure: () => vi.advanceTimersByTime(400) }
  }

  it('forces a page break right after the atom without touching the document', () => {
    // Doc: paragraph 'AAAA<break>BBBB' — split position 6, lines at 1 and 6.
    const { editor, measure } = fixture(`<p>AAAA${BREAK}BBBB</p>`, [[6, 30, 50]])
    const canonical = JSON.stringify(editor.getJSON())
    measure()
    const dom = editor.view.dom as HTMLElement
    expect(dom.dataset.editorPageBreaks).toBe('1')
    expect(Number(dom.dataset.editorPageCount)).toBe(2)
    const gaps = dom.querySelectorAll('span.lexicon-editor-page-gap')
    expect(gaps).toHaveLength(1)
    // The gap is an inline widget INSIDE the paragraph, before the tail text.
    const paragraph = dom.querySelector('p')!
    expect(paragraph.contains(gaps[0])).toBe(true)
    expect(paragraph.textContent).toBe('AAAABBBB')
    expect(paragraph.querySelector('br[data-inline-page-break="true"]')).not.toBeNull()
    expect(JSON.stringify(editor.getJSON())).toBe(canonical)
    expect(editor.getHTML()).toContain('data-inline-page-break="true"')
    expect(editor.getHTML()).not.toContain('editor-page-gap')
  })

  it('moves the following block to a new page on a trailing break', () => {
    // 'AAAA<break>' (trailing) then 'BBBB' in the next paragraph at pos 8.
    const { editor, measure } = fixture(`<p>AAAA${BREAK}</p><p>BBBB</p>`, [[8, 30, 50]])
    measure()
    const dom = editor.view.dom as HTMLElement
    expect(dom.dataset.editorPageBreaks).toBe('1')
    expect(Number(dom.dataset.editorPageCount)).toBe(2)
    const paragraphs = dom.querySelectorAll('p')
    expect(paragraphs[1].querySelector('span.lexicon-editor-page-gap')).not.toBeNull()
  })

  it('gives consecutive breaks one forced page each (blank page between)', () => {
    // 'AA<break><break>BB': splits at 4 and 5, lines at 1, 4 and 5.
    const { editor, measure } = fixture(`<p>AA${BREAK}${BREAK}BB</p>`, [[4, 30, 50], [5, 50, 70]])
    measure()
    const dom = editor.view.dom as HTMLElement
    expect(dom.dataset.editorPageBreaks).toBe('2')
    expect(Number(dom.dataset.editorPageCount)).toBe(3)
  })

  it('leaves a paragraph without breaks unpaginated when it fits', () => {
    const { editor, measure } = fixture('<p>plain</p>', [])
    measure()
    const dom = editor.view.dom as HTMLElement
    expect(dom.dataset.editorPageBreaks).toBe('0')
    expect(Number(dom.dataset.editorPageCount)).toBe(1)
  })

  it('discloses a break inside a table cell instead of honoring it', () => {
    const { editor, limitations, measure } = fixture(
      `<table><tbody><tr><td><p>a${BREAK}b</p></td></tr></tbody></table>`, [])
    measure()
    expect(limitations).toContain('inlinePageBreakInTableUnsupported')
    const dom = editor.view.dom as HTMLElement
    expect(dom.dataset.editorPageLimitations).toContain('inlinePageBreakInTableUnsupported')
  })

  it('discloses a break inside a multi-column section instead of splitting mid-column', () => {
    const { editor, limitations, measure } = fixture(`<p>AAAA${BREAK}BBBB</p>`, [[6, 30, 50]], {
      sections: (_doc, fallback: EditorPageGeometry) => ({
        sections: [{ geometry: fallback, columns: { count: 2, gap: 24, separator: false } }],
        blockSections: [0],
        limitations: []
      })
    })
    measure()
    expect(limitations).toContain('inlinePageBreakInColumnsUnsupported')
    const dom = editor.view.dom as HTMLElement
    // The block stays one measured unit: no inline page gap was fabricated.
    expect(dom.dataset.editorPageBreaks).toBe('0')
  })
})
