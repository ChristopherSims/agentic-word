// @vitest-environment jsdom
import { afterEach, describe, expect, it } from 'vitest'
import { Editor } from '@tiptap/core'
import StarterKit from '../../src/shared/editor-starter-kit'
import { Table } from '@tiptap/extension-table'
import TableRow from '@tiptap/extension-table-row'
import TableCell from '@tiptap/extension-table-cell'
import TableHeader from '@tiptap/extension-table-header'
import { WordSourceReferences } from '../../src/shared/word-fidelity'
import { NamedStyles } from '../../src/shared/canonical-schema'
import { FootnoteReference, FootnoteContent } from '../../src/renderer/components/Footnotes'
import { EditorPagination } from '../../src/renderer/extensions/editor-pagination'
import {
  planEditorPageFlow, type EditorPageFragment, type EditorPageGeometry, type EditorPageSection
} from '../../src/renderer/utils/editor-page-layout'

const geometry: EditorPageGeometry = { width: 816, height: 1056, top: 40, bottom: 40, left: 40, right: 40, gap: 24 }

describe('advanced editable page flow', () => {
  it('keeps a keep-with-next chain with the table rows its first page must show', () => {
    const table: EditorPageFragment = {
      pos: 100, top: 85, bottom: 185,
      table: { rows: [{ pos: 101, top: 85, bottom: 185 }], columns: 1 }
    }
    const chain = planEditorPageFlow([
      { pos: 1, top: 40, bottom: 65, keepWithNext: true },
      { pos: 40, top: 65, bottom: 85, keepWithNext: true },
      table
    ], [{ geometry }])
    // The table's first page group fits under the chain: the keep holds.
    expect(chain.limitations).not.toContain('keepWithNextTableUnsupported')
    expect(chain.breaks).toEqual([])
    const single = planEditorPageFlow([
      { pos: 1, top: 40, bottom: 65, keepWithNext: true }, table
    ], [{ geometry }])
    expect(single.limitations).not.toContain('keepWithNextTableUnsupported')
    expect(single.breaks).toEqual([])
  })

  it('breaks an oversized keep-with-next chain cleanly instead of looping', () => {
    const plan = planEditorPageFlow([
      { pos: 1, top: 40, bottom: 700, keepWithNext: true },
      { pos: 500, top: 700, bottom: 1300, keepWithNext: true },
      { pos: 900, top: 1300, bottom: 1500 }
    ], [{ geometry }])
    expect(plan.limitations).toContain('keepWithNextGroupOversized')
    // The chain exceeds one body area, so it breaks at a natural boundary.
    expect(plan.breaks.length).toBeGreaterThanOrEqual(1)
    expect(plan.pageCount).toBeGreaterThanOrEqual(2)
    expect(plan.pageCount).toBeLessThan(10)
  })

  it('moves an oversized table row to a page top and reports the cell-split limitation', () => {
    const rows = Array.from({ length: 10 }, (_, index) => ({
      pos: 2 + index * 40, top: 40 + index * 30, bottom: 70 + index * 30
    }))
    rows[5] = { pos: 202, top: 190, bottom: 2190 } // one row taller than a page body
    const fragment: EditorPageFragment = {
      pos: 1, top: 40, bottom: 70 + 9 * 30 + 2000 - 30,
      table: { rows, columns: 2 }
    }
    fragment.bottom = 2340
    const plan = planEditorPageFlow([fragment], [{ geometry }])
    expect(plan.limitations).toContain('tableRowOversized')
    expect(plan.limitations).toContain('tableCellSplitUnsupported')
    expect(plan.oversized).toEqual([0])
    // Bounded: one break before the giant row, then the remaining short rows paginate.
    const before = plan.breaks.filter(entry => entry.rowIndex === 5)
    expect(before).toHaveLength(1)
    expect(before[0].kind).toBe('row')
    expect(plan.pageCount).toBeGreaterThanOrEqual(3)
    expect(plan.pageCount).toBeLessThan(8)
  })

  it('splits an oversized table row mid-cell across pages when intra-row slices are measured', () => {
    const slices = Array.from({ length: 12 }, (_, index) => ({
      pos: 10 + index * 20,
      top: 40 + index * 120,
      bottom: 40 + (index + 1) * 120,
      cells: index === 4
        ? [{ pos: 500, top: 40 + index * 120 }]
        : undefined
    }))
    const fragment: EditorPageFragment = {
      pos: 1,
      top: 40,
      bottom: 40 + 12 * 120,
      table: {
        columns: 2,
        rows: [{
          pos: 2,
          top: 40,
          bottom: 40 + 12 * 120,
          slices
        }]
      }
    }
    const plan = planEditorPageFlow([fragment], [{ geometry }])
    expect(plan.limitations).not.toContain('tableRowOversized')
    expect(plan.limitations).not.toContain('tableCellSplitUnsupported')
    expect(plan.oversized).toEqual([])
    expect(plan.breaks.length).toBeGreaterThanOrEqual(1)
    expect(plan.breaks.every(entry => entry.kind === 'cell')).toBe(true)
    expect(plan.breaks[0]).toMatchObject({
      kind: 'cell',
      rowIndex: 0,
      sliceIndex: 8,
      pos: slices[8].pos
    })
    const cantSplitPlan = planEditorPageFlow([{
      ...fragment,
      table: {
        columns: 2,
        rows: [{
          pos: 2,
          top: 40,
          bottom: 40 + 12 * 120,
          cantSplit: true,
          slices
        }]
      }
    }], [{ geometry }])
    expect(cantSplitPlan.limitations).toContain('tableRowOversized')
    expect(cantSplitPlan.limitations).toContain('tableCellSplitUnsupported')
  })

  it('places content after an oversized atomic object without false breaks', () => {
    const plan = planEditorPageFlow([
      { pos: 1, top: 40, bottom: 65 },
      { pos: 40, top: 85, bottom: 2500 }, // oversized image/atom
      { pos: 900, top: 2520, bottom: 2545 }
    ], [{ geometry }], { needFragmentPages: true })
    expect(plan.oversized).toEqual([1])
    expect(plan.limitations).toContain('oversizedContentSpansPages')
    // Exactly one break: the atom moves to a page top, and the tail lands on
    // the page its shifted position actually falls in (no false extra break).
    expect(plan.breaks).toHaveLength(1)
    expect(plan.breaks[0]).toMatchObject({ pos: 40, kind: 'page', pageIndex: 1 })
    expect(plan.fragmentPages[2]).toBe(3)
    expect(plan.pageCount).toBe(4)
  })

  it('paints per-width page bands for mixed-width sections', () => {
    const sections: EditorPageSection[] = [
      { geometry },
      { geometry: { ...geometry, width: 1000 }, startType: 'nextPage' }
    ]
    const plan = planEditorPageFlow([
      { pos: 1, top: 40, bottom: 65, section: 0 },
      { pos: 30, top: 85, bottom: 110, section: 1 }
    ], sections)
    expect(plan.heterogeneous).toBe(true)
    expect(plan.breaks).toHaveLength(1)
    expect(plan.breaks[0].bands).toEqual([{ top: 971, height: 24, width: 1000 }])
  })
})

// ─── DOM-level probes (jsdom, deterministic stubbed geometry) ───

if (!('ResizeObserver' in globalThis)) {
  (globalThis as unknown as { ResizeObserver: unknown }).ResizeObserver = class {
    observe() {}
    unobserve() {}
    disconnect() {}
  }
}

const editors: Editor[] = []
afterEach(() => editors.splice(0).forEach(editor => editor.destroy()))

const probeGeometry: EditorPageGeometry = { width: 400, height: 300, top: 20, bottom: 20, left: 10, right: 10, gap: 20 }
const PARAGRAPH_TOP = 20
const TABLE_TOP = 40
const ROW_HEIGHT = 30

const rect = (top: number, bottom: number) => ({
  top, bottom, left: 0, right: 100, width: 100, height: bottom - top, x: 0, y: top, toJSON: () => ({})
}) as DOMRect

const settle = () => new Promise(resolve => setTimeout(resolve, 400))

function headerTableEditor(rows: number) {
  const editor = new Editor({
    extensions: [StarterKit, Table.configure({ resizable: true }), TableRow, TableCell, TableHeader,
      WordSourceReferences,
      EditorPagination.configure({ geometry: () => probeGeometry })],
    content: {
      type: 'doc', content: [
        { type: 'paragraph', content: [{ type: 'text', text: 'Measured first block' }] },
        {
          type: 'table', content: Array.from({ length: rows }, (_, row) => ({
            type: 'tableRow',
            ...(row === 0 ? { attrs: { wordRepeatHeader: true } } : {}),
            content: Array.from({ length: 3 }, (_, column) => ({
              type: 'tableCell',
              content: [{ type: 'paragraph', content: [{ type: 'text', text: row === 0 ? `H${column}` : `r${row}c${column}` }] }]
            }))
          }))
        }
      ]
    }
  })
  editors.push(editor)
  document.body.appendChild(editor.view.dom)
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
  return editor
}

describe('repeated table headers in the editable display', () => {
  it('clones the leading header rows into row gaps without touching the document', async () => {
    const editor = headerTableEditor(40)
    const canonical = JSON.stringify(editor.getJSON())
    await settle()
    const dom = editor.view.dom as HTMLElement
    const gaps = Array.from(dom.querySelectorAll('tr.lexicon-editor-page-gap'))
    expect(gaps.length).toBeGreaterThanOrEqual(1)
    const clones = Array.from(dom.querySelectorAll('[data-editor-page-repeat-header]'))
    expect(clones).toHaveLength(gaps.length)
    for (const clone of clones) {
      expect(clone.getAttribute('aria-hidden')).toBe('true')
      expect(clone.getAttribute('contenteditable')).toBe('false')
      expect(clone.querySelectorAll('tr')).toHaveLength(1)
      expect(clone.textContent).toContain('H0')
      expect(clone.closest('td.lexicon-editor-page-gap-cell')).not.toBeNull()
    }
    expect(dom.dataset.editorPageRepeatHeaders).toBe(String(gaps.length))
    expect(dom.dataset.editorPageLimitations).toContain('tableHeaderRepeatOverlay')
    expect(dom.dataset.editorPageLimitations).not.toContain('tableHeaderRepeatUnsupported')
    // The canonical model, serialized HTML and row count are untouched.
    expect(JSON.stringify(editor.getJSON())).toBe(canonical)
    expect(editor.getHTML()).not.toContain('lexicon-editor-repeat-header')
    expect(editor.getHTML()).not.toContain('editor-page-gap')
    const mainTable = dom.querySelector('.tableWrapper > table') as HTMLTableElement
    const rows = Array.from(mainTable.querySelectorAll(':scope > tbody > tr'))
      .filter(row => !row.classList.contains('lexicon-editor-page-gap'))
    expect(rows).toHaveLength(40)
  })

  it('re-measures cleanly after the header attribute changes', async () => {
    const editor = headerTableEditor(40)
    await settle()
    const dom = editor.view.dom as HTMLElement
    expect(dom.querySelectorAll('[data-editor-page-repeat-header]').length).toBeGreaterThanOrEqual(1)
    // Clear the repeat flag: the next pass must drop the clones.
    const tablePos = editor.state.doc.child(0).nodeSize
    const header = editor.state.doc.nodeAt(tablePos + 1)!
    expect(header.type.name).toBe('tableRow')
    editor.view.dispatch(editor.state.tr.setNodeMarkup(tablePos + 1, undefined, {
      ...header.attrs, wordRepeatHeader: null
    }))
    await settle()
    expect(dom.querySelectorAll('[data-editor-page-repeat-header]')).toHaveLength(0)
    expect(editor.state.doc.child(1).childCount).toBe(40)
  })
})

describe('multi-column sections in the editable display', () => {
  function columnEditor(columns: Record<string, unknown>) {
    const editor = new Editor({
      extensions: [StarterKit, WordSourceReferences,
        EditorPagination.configure({ geometry: () => probeGeometry })],
      content: {
        type: 'doc',
        attrs: {
          wordSections: {
            version: 1,
            sections: [{
              version: 1, anchor: -1,
              layout: { version: 1, width: 6000, height: 4500, top: 300, right: 150, bottom: 300, left: 150 },
              columns
            }]
          }
        },
        content: [
          { type: 'paragraph', content: [{ type: 'text', text: 'Columned section text block' }] },
          { type: 'paragraph', content: [{ type: 'text', text: 'Second columned block' }] }
        ]
      }
    })
    editors.push(editor)
    document.body.appendChild(editor.view.dom)
    editor.view.coordsAtPos = () => rect(PARAGRAPH_TOP, PARAGRAPH_TOP + 16)
    return editor
  }

  it('applies display-only CSS columns and reports the atomic-block limitation', async () => {
    const editor = columnEditor({ count: 2, space: 360, separator: true })
    const canonical = JSON.stringify(editor.getJSON())
    await settle()
    const dom = editor.view.dom as HTMLElement
    expect(dom.dataset.editorPageColumnedSections).toBe('1')
    expect(dom.dataset.editorPageLimitations).toContain('sectionColumnsBlockAtomic')
    const columned = Array.from(dom.querySelectorAll('[data-editor-columns="2"]'))
    expect(columned.length).toBe(2)
    for (const block of columned) {
      expect((block as HTMLElement).style.columnCount).toBe('2')
      expect((block as HTMLElement).style.columnGap).toBe('24px')
      expect((block as HTMLElement).style.columnRule).toContain('currentColor')
    }
    expect(JSON.stringify(editor.getJSON())).toBe(canonical)
    expect(editor.getHTML()).not.toContain('column-count')
    expect(editor.getHTML()).not.toContain('data-editor-columns')
  })

  it('applies unequal-width column sets when widths fit the section content box', async () => {
    const editor = columnEditor({
      count: 2, equalWidth: false, separator: true,
      widths: [{ width: 2100, space: 360 }, { width: 3240 }]
    })
    const canonical = JSON.stringify(editor.getJSON())
    await settle()
    const dom = editor.view.dom as HTMLElement
    expect(dom.dataset.editorPageColumnedSections).toBe('1')
    expect(dom.dataset.editorPageLimitations ?? '').not.toContain('sectionUnequalColumnsUnsupported')
    const columned = Array.from(dom.querySelectorAll('[data-editor-columns="2"]'))
    expect(columned.length).toBe(2)
    for (const block of columned) {
      const el = block as HTMLElement
      expect(el.dataset.editorColumnWidths).toBe('140,216')
      expect(el.dataset.editorColumnGaps).toBe('24')
      expect(el.dataset.editorColumnOffsets).toBe('0,164')
      expect(el.style.getPropertyValue('--editor-column-widths')).toBe('140px 216px')
      expect(el.style.getPropertyValue('--editor-column-gaps')).toBe('24px')
      expect(el.style.width).toBe('380px')
    }
    expect(JSON.stringify(editor.getJSON())).toBe(canonical)
  })

  it('refuses overflowing unequal column sets with an explicit limitation', async () => {
    const editor = columnEditor({
      count: 2, equalWidth: false, widths: [{ width: 3000 }, { width: 5000 }]
    })
    await settle()
    const dom = editor.view.dom as HTMLElement
    expect(dom.dataset.editorPageColumnedSections).toBe('0')
    expect(dom.dataset.editorPageLimitations).toContain('sectionUnequalColumnsUnsupported')
    expect(dom.querySelectorAll('[data-editor-columns]')).toHaveLength(0)
  })
})

describe('mid-cell vertical table splitting in the editable display', () => {
  it('splits an oversized non-cantSplit table row mid-cell with primary and companion gap widgets', async () => {
    const editor = new Editor({
      extensions: [StarterKit, Table.configure({ resizable: true }), TableRow, TableCell, TableHeader,
        WordSourceReferences,
        EditorPagination.configure({ geometry: () => probeGeometry })],
      content: {
        type: 'doc',
        content: [{
          type: 'table',
          content: [{
            type: 'tableRow',
            content: [
              {
                type: 'tableCell',
                content: Array.from({ length: 12 }, (_, idx) => ({
                  type: 'paragraph',
                  content: [{ type: 'text', text: `Tall left cell paragraph ${idx + 1}` }]
                }))
              },
              {
                type: 'tableCell',
                content: Array.from({ length: 12 }, (_, idx) => ({
                  type: 'paragraph',
                  content: [{ type: 'text', text: `Tall right cell paragraph ${idx + 1}` }]
                }))
              }
            ]
          }]
        }]
      }
    })
    editors.push(editor)
    document.body.appendChild(editor.view.dom)
    const table = editor.view.dom.querySelector('table') as HTMLTableElement
    const row = table.querySelector('tr') as HTMLTableRowElement
    Object.defineProperty(table, 'getBoundingClientRect', {
      value: () => rect(TABLE_TOP, TABLE_TOP + 12 * 40)
    })
    Object.defineProperty(row, 'getBoundingClientRect', {
      value: () => rect(TABLE_TOP, TABLE_TOP + 12 * 40)
    })
    // Map each paragraph's start position to its deterministic vertical slice.
    const posSlice = new Map<number, { top: number; bottom: number }>()
    const rowNode = editor.state.doc.firstChild!.firstChild!
    let cellOffset = 2
    for (let c = 0; c < rowNode.childCount; c++) {
      const cell = rowNode.child(c)
      let childPos = cellOffset + 1
      for (let i = 0; i < cell.childCount; i++) {
        const block = cell.child(i)
        const sliceTop = TABLE_TOP + i * 40
        const sliceBottom = sliceTop + 36
        for (let p = childPos; p <= childPos + block.nodeSize; p++) {
          posSlice.set(p, { top: sliceTop, bottom: sliceBottom })
        }
        childPos += block.nodeSize
      }
      cellOffset += cell.nodeSize
    }
    editor.view.coordsAtPos = (pos: number) => {
      const found = posSlice.get(pos) ?? { top: TABLE_TOP, bottom: TABLE_TOP + 20 }
      return rect(found.top, found.bottom)
    }
    const canonical = JSON.stringify(editor.getJSON())
    await settle()
    const dom = editor.view.dom as HTMLElement
    expect(Number(dom.dataset.editorPageCount)).toBeGreaterThanOrEqual(2)
    expect(dom.dataset.editorPageOversized).toBe('0')
    expect(dom.dataset.editorPageLimitations ?? '').not.toContain('tableRowOversized')
    expect(dom.dataset.editorPageLimitations ?? '').not.toContain('tableCellSplitUnsupported')
    const cellGaps = Array.from(dom.querySelectorAll('span.lexicon-editor-page-gap[data-editor-page-gap-kind="cell"]'))
    expect(cellGaps.length).toBeGreaterThanOrEqual(2)
    const companions = Array.from(dom.querySelectorAll('[data-editor-page-gap-companion]'))
    expect(companions.length).toBeGreaterThanOrEqual(1)
    expect(JSON.stringify(editor.getJSON())).toBe(canonical)
    expect(editor.getHTML()).not.toContain('editor-page-gap')
  })
})

describe('keep-with-next and note attribution in the editable display', () => {
  it('moves a keep-with-next paragraph with the table instead of stranding it', async () => {
    const editor = new Editor({
      extensions: [StarterKit, Table.configure({ resizable: true }), TableRow, TableCell, TableHeader,
        WordSourceReferences, NamedStyles,
        EditorPagination.configure({ geometry: () => probeGeometry })],
      content: {
        type: 'doc', content: [
          { type: 'paragraph', attrs: { keepWithNext: true }, content: [{ type: 'text', text: 'Kept lead-in' }] },
          {
            type: 'table', content: Array.from({ length: 2 }, (_, row) => ({
              type: 'tableRow', content: Array.from({ length: 2 }, (_, column) => ({
                type: 'tableCell', content: [{ type: 'paragraph', content: [{ type: 'text', text: `k${row}c${column}` }] }]
              }))
            }))
          }
        ]
      }
    })
    editors.push(editor)
    document.body.appendChild(editor.view.dom)
    editor.view.coordsAtPos = () => rect(40, 56)
    const table = editor.view.dom.querySelector('table') as HTMLTableElement
    Object.defineProperty(table, 'getBoundingClientRect', { value: () => rect(260, 320) })
    Array.from(table.querySelectorAll('tr')).forEach((row, index) => {
      Object.defineProperty(row, 'getBoundingClientRect', { value: () => rect(260 + index * 30, 290 + index * 30) })
    })
    const canonical = JSON.stringify(editor.getJSON())
    await settle()
    const dom = editor.view.dom as HTMLElement
    // The lead-in paragraph moves to the next sheet with the table's first row
    // instead of sitting alone above the row gap.
    expect(dom.dataset.editorPageLimitations ?? '').not.toContain('keepWithNextTableUnsupported')
    expect(dom.dataset.editorPageLimitations ?? '').not.toContain('keepWithNextTableUnsupported')
    // `kind: 'page'` spacers carry no explicit kind attribute (only cell gaps do).
    const pageGaps = Array.from(dom.querySelectorAll('span.lexicon-editor-page-gap'))
      .filter(gap => !gap.hasAttribute('data-editor-page-gap-kind'))
    expect(pageGaps).toHaveLength(1)
    expect((pageGaps[0] as HTMLElement).style.height).toBe('300px')
    const rowGaps = Array.from(dom.querySelectorAll('tr.lexicon-editor-page-gap'))
    expect(rowGaps).toHaveLength(1)
    expect(dom.dataset.editorPageBreaks).toBe('2')
    expect(JSON.stringify(editor.getJSON())).toBe(canonical)
    expect(editor.getHTML()).not.toContain('editor-page-gap')
  })

  it('attributes a note referenced inside a table row to the page that row lands on', async () => {
    const editor = new Editor({
      extensions: [StarterKit, Table.configure({ resizable: true }), TableRow, TableCell, TableHeader,
        WordSourceReferences, FootnoteReference, FootnoteContent,
        EditorPagination.configure({ geometry: () => probeGeometry })],
      content: {
        type: 'doc',
        attrs: { wordNotes: { version: 1, footnotes: { pos: 'pageEnd', notes: [{ id: 'fn-a' }] } } },
        content: [
          {
            type: 'table', content: Array.from({ length: 12 }, (_, row) => ({
              type: 'tableRow', content: Array.from({ length: 2 }, (_, column) => ({
                type: 'tableCell',
                content: [{
                  type: 'paragraph',
                  content: row === 9 && column === 1
                    ? [{ type: 'text', text: 'Referenced row ' },
                      { type: 'footnoteReference', attrs: { id: 'fn-a', number: 1 } }]
                    : [{ type: 'text', text: `n${row}c${column}` }]
                }]
              }))
            }))
          },
          { type: 'footnoteContent', attrs: { id: 'fn-a', number: 1 }, content: [{ type: 'text', text: 'Measured note body' }] }
        ]
      }
    })
    editors.push(editor)
    document.body.appendChild(editor.view.dom)
    editor.view.coordsAtPos = () => rect(40, 56)
    const table = editor.view.dom.querySelector('table') as HTMLTableElement
    Object.defineProperty(table, 'getBoundingClientRect', { value: () => rect(40, 400) })
    Array.from(table.querySelectorAll('tr')).forEach((row, index) => {
      Object.defineProperty(row, 'getBoundingClientRect', { value: () => rect(40 + index * 30, 70 + index * 30) })
    })
    const noteBody = editor.view.dom.querySelector('.footnote-content') as HTMLElement
    expect(noteBody).not.toBeNull()
    Object.defineProperty(noteBody, 'getBoundingClientRect', { value: () => rect(400, 460) })
    const canonical = JSON.stringify(editor.getJSON())
    await settle()
    const dom = editor.view.dom as HTMLElement
    // Rows 0..7 fill the first sheet (body ends at 280); the reference sits in
    // row 9, so the note area belongs to the second sheet, not the sheet the
    // table started on.
    expect(dom.dataset.editorPageBreaks).toBe('1')
    expect(dom.dataset.editorPageNoteReservations).toBe('0,60')
    expect(dom.dataset.editorPageNoteReservation).toBe('60')
    expect(dom.dataset.editorPageLimitations ?? '').not.toContain('noteReservationUnstable')
    expect(JSON.stringify(editor.getJSON())).toBe(canonical)
    expect(editor.getHTML()).not.toContain('editor-page-gap')
  })
})
