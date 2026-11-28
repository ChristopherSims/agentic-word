// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest'
import { Editor, Extension } from '@tiptap/core'
import StarterKit from '../../src/shared/editor-starter-kit'
import { Table } from '@tiptap/extension-table'
import TableRow from '@tiptap/extension-table-row'
import TableCell from '@tiptap/extension-table-cell'
import TableHeader from '@tiptap/extension-table-header'
import { Plugin, PluginKey } from '@tiptap/pm/state'
import { Decoration, DecorationSet } from '@tiptap/pm/view'
import { EditorPagination, editorPaginationKey } from '../../src/renderer/extensions/editor-pagination'
import type { EditorPageGeometry } from '../../src/renderer/utils/editor-page-layout'

/**
 * A page break inside an editable table is rendered as a borderless full-width
 * row. This proves the display gap lands inside the table's content DOM (the
 * resizable table node view renders `div.tableWrapper > table > tbody`), keeps
 * row order and never enters the canonical document.
 */
const gapKey = new PluginKey<DecorationSet>('editorPaginationGapProbe')

// jsdom ships no ResizeObserver; the extension only uses it as a re-measure trigger.
if (!('ResizeObserver' in globalThis)) {
  (globalThis as unknown as { ResizeObserver: unknown }).ResizeObserver = class {
    observe() {}
    unobserve() {}
    disconnect() {}
  }
}

const GapProbe = Extension.create({
  name: 'editorPaginationGapProbe',
  addProseMirrorPlugins() {
    return [new Plugin({
      key: gapKey,
      state: {
        init: () => DecorationSet.empty,
        apply: (tr, previous) => tr.getMeta(gapKey) instanceof DecorationSet
          ? tr.getMeta(gapKey) : previous.map(tr.mapping, tr.doc)
      },
      props: { decorations: state => gapKey.getState(state) }
    })]
  }
})

const editors: Editor[] = []
afterEach(() => editors.splice(0).forEach(editor => editor.destroy()))

function fixture(rows = 3) {
  const editor = new Editor({
    extensions: [StarterKit, Table.configure({ resizable: true }), TableRow, TableCell, TableHeader, GapProbe],
    content: {
      type: 'doc', content: [{
        type: 'table', content: Array.from({ length: rows }, (_, row) => ({
          type: 'tableRow', content: Array.from({ length: 3 }, (_, column) => ({
            type: 'tableCell', content: [{ type: 'paragraph', content: [{ type: 'text', text: `r${row}c${column}` }] }]
          }))
        }))
      }]
    }
  })
  editors.push(editor)
  return editor
}

const dispatchGap = (editor: Editor, pos: number, height = 120) => {
  const widget = Decoration.widget(pos, () => {
    const row = document.createElement('tr')
    row.className = 'lexicon-editor-page-gap'
    row.setAttribute('aria-hidden', 'true')
    row.dataset.editorPageGap = '1'
    const cell = document.createElement('td')
    cell.className = 'lexicon-editor-page-gap-cell'
    cell.colSpan = 3
    cell.style.height = `${height}px`
    row.appendChild(cell)
    return row
  }, { side: -1, key: `gap-${pos}-${height}`, ignoreSelection: true })
  editor.view.dispatch(editor.state.tr
    .setMeta(gapKey, DecorationSet.create(editor.state.doc, [widget]))
    .setMeta('addToHistory', false))
}

describe('table page gap rows', () => {
  it('measures the resizable table node view through its table element', () => {
    const editor = fixture()
    const nodeDom = editor.view.nodeDOM(0) as HTMLElement
    expect(nodeDom.classList.contains('tableWrapper')).toBe(true)
    expect(nodeDom.querySelector(':scope > table')).toBeInstanceOf(HTMLTableElement)
    expect(nodeDom.querySelectorAll(':scope > table > tbody > tr')).toHaveLength(3)
  })

  it('renders the gap inside the table between the measured rows without touching the document', () => {
    const editor = fixture()
    const table = editor.state.doc.firstChild!
    const gapPos = 1 + table.firstChild!.nodeSize
    const canonical = JSON.stringify(editor.getJSON())
    dispatchGap(editor, gapPos)
    const dom = editor.view.dom as HTMLElement
    const gapRows = dom.querySelectorAll('tr.lexicon-editor-page-gap')
    expect(gapRows).toHaveLength(1)
    const gap = gapRows[0] as HTMLTableRowElement
    expect(gap.closest('tbody')).not.toBeNull()
    const rows = Array.from(dom.querySelectorAll('tbody > tr'))
      .filter(row => !row.classList.contains('lexicon-editor-page-gap'))
    expect(rows).toHaveLength(3)
    expect(gap.previousElementSibling).toBe(rows[0])
    expect(gap.nextElementSibling).toBe(rows[1])
    expect(editor.state.doc.firstChild!.childCount).toBe(3)
    expect(JSON.stringify(editor.getJSON())).toBe(canonical)
    expect(editor.getHTML()).not.toContain('editor-page-gap')
  })

  it('keeps a mapped gap a single row when the table content changes', () => {
    const editor = fixture()
    const table = editor.state.doc.firstChild!
    dispatchGap(editor, 1 + table.firstChild!.nodeSize)
    const firstCellText = editor.state.doc.firstChild!.firstChild!.firstChild!.firstChild!
    editor.view.dispatch(editor.state.tr.insertText('edited', 1 + 1 + 1 + 1, 1 + 1 + 1 + 1 + firstCellText.nodeSize - 2))
    const dom = editor.view.dom as HTMLElement
    expect(dom.querySelectorAll('tr.lexicon-editor-page-gap')).toHaveLength(1)
    expect(editor.state.doc.firstChild!.childCount).toBe(3)
    expect(editor.state.doc.textBetween(0, editor.state.doc.content.size, ' ')).toContain('edited')
  })
})

// ─── End-to-end extension probe with deterministic geometry ───
//
// jsdom has no layout engine, so the two browser measurements the extension
// depends on are stubbed deterministically: text lines and table rows. That
// still exercises the real measurement walk, the planner, the decoration
// builder and the diagnostics dataset.

const probeGeometry: EditorPageGeometry = { width: 400, height: 300, top: 20, bottom: 20, left: 10, right: 10, gap: 20 }
const PARAGRAPH_TOP = 20
const TABLE_TOP = 40
const ROW_HEIGHT = 30

const rect = (top: number, bottom: number) => ({
  top, bottom, left: 0, right: 100, width: 100, height: bottom - top, x: 0, y: top, toJSON: () => ({})
}) as DOMRect

function probeEditor(rows: number, mergeAt = -2) {
  const counts: number[] = []
  const editor = new Editor({
    extensions: [StarterKit, Table.configure({ resizable: true }), TableRow, TableCell, TableHeader,
      EditorPagination.configure({ geometry: () => probeGeometry, onPageCount: count => counts.push(count) })],
    content: {
      type: 'doc', content: [
        { type: 'paragraph', content: [{ type: 'text', text: 'Measured first block' }] },
        {
          type: 'table', content: Array.from({ length: rows }, (_, row) => ({
            type: 'tableRow', content: Array.from({ length: 3 }, (_, column) => ({
              type: 'tableCell',
              ...(row === mergeAt && column === 0 ? { attrs: { rowspan: 2 } } : {}),
              content: [{ type: 'paragraph', content: [{ type: 'text', text: `r${row}c${column}` }] }]
            })).filter((_cell, column) => row !== mergeAt + 1 || column !== 0)
          }))
        }
      ]
    }
  })
  editors.push(editor)
  document.body.appendChild(editor.view.dom)
  // Deterministic measurement: one text line, fixed-height rows.
  editor.view.coordsAtPos = () => rect(PARAGRAPH_TOP, PARAGRAPH_TOP + 16)
  const table = editor.view.dom.querySelector('table') as HTMLTableElement
  Object.defineProperty(table, 'getBoundingClientRect', {
    value: () => rect(TABLE_TOP, TABLE_TOP + rows * ROW_HEIGHT)
  })
  Array.from(table.querySelectorAll('tr')).forEach((row, index) => {
    Object.defineProperty(row, 'getBoundingClientRect', {
      value: () => rect(TABLE_TOP + index * ROW_HEIGHT, TABLE_TOP + (index + 1) * ROW_HEIGHT)
    })
  })
  return { editor, counts }
}

const settle = () => new Promise(resolve => setTimeout(resolve, 400))

describe('editable pagination extension', () => {
  it('sizes the initial sheet synchronously without waiting for display measurement', () => {
    vi.useFakeTimers()
    try {
      const { editor, counts } = probeEditor(4)
      const canonical = JSON.stringify(editor.getJSON())
      const measure = vi.spyOn(editor.view, 'coordsAtPos')
      expect(editor.view.dom.classList.contains('lexicon-paginated-editor')).toBe(true)
      expect(editor.view.dom.style.getPropertyValue('--editor-page-width')).toBe('400px')
      expect(editor.view.dom.style.getPropertyValue('--editor-page-height')).toBe('300px')
      expect(editor.view.dom.style.getPropertyValue('--editor-page-left')).toBe('10px')
      expect(editor.view.dom.style.minHeight).toBe('300px')
      expect(editor.view.dom.dataset.editorPageCount).toBeUndefined()
      expect(counts).toEqual([])
      expect(measure).not.toHaveBeenCalled()
      expect(JSON.stringify(editor.getJSON())).toBe(canonical)
    } finally {
      vi.useRealTimers()
    }
  })

  it('applies changed page geometry immediately while leaving measurement deferred', () => {
    vi.useFakeTimers()
    try {
      let geometry = probeGeometry
      const editor = new Editor({
        extensions: [StarterKit, EditorPagination.configure({ geometry: () => geometry })],
        content: '<p>Source document</p>'
      })
      editors.push(editor)
      const canonical = JSON.stringify(editor.getJSON())
      const measure = vi.spyOn(editor.view, 'coordsAtPos')
      geometry = { ...probeGeometry, width: 600, height: 350, left: 30 }
      editor.view.dispatch(editor.state.tr.setMeta('geometry-change', true))
      expect(editor.view.dom.style.getPropertyValue('--editor-page-width')).toBe('600px')
      expect(editor.view.dom.style.getPropertyValue('--editor-page-left')).toBe('30px')
      expect(editor.view.dom.style.minHeight).toBe('350px')
      expect(measure).not.toHaveBeenCalled()
      expect(JSON.stringify(editor.getJSON())).toBe(canonical)
    } finally {
      vi.useRealTimers()
    }
  })

  it('defers display measurement through a slower typing burst without deferring document transactions', async () => {
    vi.useFakeTimers()
    try {
      const { editor } = probeEditor(4)
      let measures = 0, changes = 0
      editor.on('transaction', ({ transaction }) => {
        if (transaction.getMeta(editorPaginationKey)) measures++
        if (transaction.docChanged) changes++
      })
      await vi.advanceTimersByTimeAsync(260)
      measures = 0
      for (let key = 0; key < 3; key++) {
        editor.commands.insertContent('x')
        expect(changes).toBe(key + 1)
        await vi.advanceTimersByTimeAsync(150)
        expect(measures).toBe(0)
      }
      const canonical = JSON.stringify(editor.getJSON())
      await vi.advanceTimersByTimeAsync(110)
      expect(measures).toBeGreaterThan(0)
      expect(JSON.stringify(editor.getJSON())).toBe(canonical)
      expect(changes).toBe(3)
    } finally {
      vi.useRealTimers()
    }
  })

  it('never inserts a gap through a vertically merged cell', async () => {
    const { editor } = probeEditor(40, 7)
    const canonical = JSON.stringify(editor.getJSON())
    await settle()
    const gaps = Array.from(editor.view.dom.querySelectorAll('tr.lexicon-editor-page-gap'))
    const indexes = gaps.map(gap => {
      let count = 0
      for (let row = gap.previousElementSibling; row; row = row.previousElementSibling) {
        if (!row.classList.contains('lexicon-editor-page-gap')) count++
      }
      return count
    })
    expect(indexes[0]).toBe(7)
    expect(indexes).not.toContain(8)
    expect(JSON.stringify(editor.getJSON())).toBe(canonical)
  })
  it('splits a long table at measured row boundaries without touching the document', async () => {
    const { editor, counts } = probeEditor(40)
    const canonical = JSON.stringify(editor.getJSON())
    await settle()
    const dom = editor.view.dom as HTMLElement
    const gaps = Array.from(dom.querySelectorAll('tr.lexicon-editor-page-gap'))
    expect(Number(dom.dataset.editorPageCount)).toBeGreaterThanOrEqual(2)
    expect(Number(dom.dataset.editorPageBreaks)).toBe(gaps.length)
    expect(dom.dataset.editorPageSections).toBe('1')
    expect(dom.dataset.editorPageOversized).toBe('0')
    expect(dom.dataset.editorPageLimitations).toBeUndefined()
    expect(dom.dataset.editorPageHeterogeneous).toBe('false')
    expect(gaps.length).toBeGreaterThanOrEqual(1)
    // 260px body / 30px rows: the first break lands before row 8, then every 8 rows.
    const rowIndexes = gaps.map(gap => {
      let count = 0
      for (let node = gap.previousElementSibling; node; node = node.previousElementSibling) {
        if (!node.classList.contains('lexicon-editor-page-gap')) count += 1
      }
      return count
    })
    expect(rowIndexes).toEqual([8, 16, 24, 32])
    expect(Number(dom.dataset.editorPageCount)).toBe(5)
    // Each gap row pads the remaining flow down to the next page's body top:
    // page 0 keeps 20px of bottom margin + the 20px page gap + 20px top margin
    // after the last fitting row, later pages need 80px.
    expect(gaps.map(gap => (gap.firstElementChild as HTMLElement).style.height))
      .toEqual(['60px', '80px', '80px', '80px'])
    for (const gap of gaps) {
      expect(gap.querySelector('.lexicon-editor-page-gap-band')).toBeNull()
    }
    expect(counts.at(-1)).toBe(Number(dom.dataset.editorPageCount))
    expect(JSON.stringify(editor.getJSON())).toBe(canonical)
    expect(editor.getHTML()).not.toContain('editor-page-gap')
    // The last page keeps the remaining rows.
    expect(dom.querySelectorAll('tr.lexicon-editor-page-gap').length).toBe(gaps.length)
  })

  it('keeps a short table on one page and leaves no decorations', async () => {
    const { editor } = probeEditor(4)
    await settle()
    const dom = editor.view.dom as HTMLElement
    expect(dom.dataset.editorPageCount).toBe('1')
    expect(dom.dataset.editorPageBreaks).toBe('0')
    expect(dom.querySelectorAll('[data-editor-page-gap]')).toHaveLength(0)
  })
})
