import { describe, expect, it } from 'vitest'
import {
  planEditorPages, planEditorPageFlow,
  type EditorPageFragment, type EditorPageGeometry, type EditorPageSection
} from '../../src/renderer/utils/editor-page-layout'

const geometry: EditorPageGeometry = { width: 816, height: 1056, top: 40, bottom: 40, left: 40, right: 40, gap: 24 }
describe('editable display-only pagination', () => {
  it('keeps a short document on one full sheet', () => {
    expect(planEditorPages([{ pos: 1, top: 40, bottom: 65 }], geometry))
      .toEqual({ breaks: [], pageCount: 1, height: 1056 })
  })
  it('moves overflowing lines after the bottom margin, page gap and next top margin', () => {
    const lines = Array.from({ length: 100 }, (_, n) => ({ pos: n * 30 + 1, top: 40 + n * 28, bottom: 68 + n * 28 }))
    const result = planEditorPages(lines, geometry)
    expect(result.pageCount).toBe(3)
    expect(result.breaks).toHaveLength(2)
    expect(result.breaks[0]).toEqual({ pos: 34 * 30 + 1, height: 128 })
    expect(result.height).toBe(3216)
    expect(lines[34].top).toBe(992) // input/canonical positions remain untouched
  })
  it('honors explicit breaks even before the first sheet fills', () => {
    const result = planEditorPages([
      { pos: 1, top: 40, bottom: 65 },
      { pos: 20, top: 85, bottom: 110, breakBefore: true }
    ], geometry)
    expect(result.breaks).toEqual([{ pos: 20, height: 1035 }])
    expect(result.pageCount).toBe(2)
  })
  it('accepts an exact body boundary without creating an empty trailing page', () => {
    expect(planEditorPages([{ pos: 1, top: 40, bottom: 1016 }], geometry).pageCount).toBe(1)
  })
  it('does not repeatedly split an oversized atomic block', () => {
    const result = planEditorPages([{ pos: 0, top: 40, bottom: 2400 }], geometry)
    expect(result.breaks).toEqual([])
    expect(result.pageCount).toBe(3)
  })
  it('uses changed paper size and margins and shrinks after deletion', () => {
    const small = { ...geometry, height: 500, top: 50, bottom: 50 }
    expect(planEditorPages([{ pos: 1, top: 50, bottom: 80 }, { pos: 10, top: 440, bottom: 470 }], small).pageCount).toBe(2)
    expect(planEditorPages([{ pos: 1, top: 50, bottom: 80 }], small).pageCount).toBe(1)
  })
  it('rejects geometry with no usable body', () => {
    expect(() => planEditorPages([], { ...geometry, top: 1040 })).toThrow('Invalid editor page geometry')
  })
})

const line = (n: number, step = 28): EditorPageFragment => ({
  pos: n * 30 + 1, top: 40 + n * step, bottom: 68 + n * step
})
const textFlow = (count: number): EditorPageFragment[] => Array.from({ length: count }, (_, n) => line(n))

const table = (rows: number, rowHeight = 30, options: { headerRows?: number } = {}): EditorPageFragment => {
  const measured = Array.from({ length: rows }, (_, index) => ({
    pos: 1 + 1 + index * 40,
    top: 40 + index * rowHeight,
    bottom: 40 + (index + 1) * rowHeight
  }))
  return {
    pos: 1, top: measured[0].top, bottom: measured[measured.length - 1].bottom,
    table: { rows: measured, columns: 3, ...(options.headerRows ? { headerRows: options.headerRows } : {}) }
  }
}

describe('broader editable page flow', () => {
  it('reproduces the proven single-column numbers for plain measured text', () => {
    const legacy = planEditorPages(textFlow(100).map(fragment => ({
      pos: fragment.pos, top: fragment.top, bottom: fragment.bottom, breakBefore: fragment.breakBefore
    })), geometry)
    const plan = planEditorPageFlow(textFlow(100), [{ geometry }], { needFragmentPages: true })
    expect(plan.breaks.map(entry => ({ pos: entry.pos, height: entry.height })))
      .toEqual(legacy.breaks.map(entry => ({ pos: entry.pos, height: entry.height })))
    expect(plan.pageCount).toBe(legacy.pageCount)
    expect(plan.height).toBe(legacy.height)
    expect(plan.fragmentPages).toHaveLength(100)
    expect(plan.heterogeneous).toBe(false)
  })

  it('splits a long table only at measured row boundaries', () => {
    const fragment = table(80)
    const plan = planEditorPageFlow([fragment], [{ geometry }])
    expect(plan.breaks.length).toBeGreaterThan(1)
    const rows = fragment.table!.rows
    for (const entry of plan.breaks) {
      expect(entry.kind).toBe('row')
      expect(entry.height).toBeGreaterThan(0)
      expect(entry.rowIndex).toBeGreaterThan(0)
      expect(entry.pos).toBe(rows[entry.rowIndex!].pos)
    }
    expect(plan.oversized).toEqual([])
    expect(plan.pageCount).toBe(plan.breaks.length + 1)
  })

  it('keeps a table that fits on one page intact', () => {
    const plan = planEditorPageFlow([table(10)], [{ geometry }])
    expect(plan.breaks).toEqual([])
    expect(plan.pageCount).toBe(1)
  })

  it('splits a repeated-header table at row boundaries and marks the clones', () => {
    const plan = planEditorPageFlow([table(80, 30, { headerRows: 1 })], [{ geometry }])
    expect(plan.breaks.length).toBeGreaterThan(1)
    expect(plan.limitations).not.toContain('tableHeaderRepeatUnsupported')
    expect(plan.limitations).toContain('tableHeaderRepeatOverlay')
    for (const entry of plan.breaks) {
      expect(entry.kind).toBe('row')
      // Never strand or split the leading header row.
      expect(entry.rowIndex).toBeGreaterThan(1)
      expect(entry.repeatHeaderRows).toBe(1)
    }
    expect(plan.oversized).toEqual([])
    expect(plan.pageCount).toBe(plan.breaks.length + 1)
  })

  it('keeps a table intact when every row repeats or the header is oversized', () => {
    const all = planEditorPageFlow([table(10, 30, { headerRows: 10 })], [{ geometry }])
    expect(all.breaks).toEqual([])
    expect(all.limitations).toContain('tableHeaderRepeatUnsupported')
    const giant = table(4, 30, { headerRows: 1 })
    giant.table = {
      ...giant.table!,
      rows: [{ ...giant.table!.rows[0], bottom: giant.table!.rows[0].top + 2000 }, ...giant.table!.rows.slice(1)]
    }
    giant.bottom = 2040
    const oversized = planEditorPageFlow([giant], [{ geometry }])
    expect(oversized.breaks).toEqual([])
    expect(oversized.limitations).toContain('tableHeaderOversized')
  })

  it('starts an object taller than one body area on a page top and never splits it', () => {
    const plan = planEditorPageFlow([{ pos: 0, top: 40, bottom: 2400 }], [{ geometry }])
    expect(plan.breaks).toEqual([])
    expect(plan.oversized).toEqual([0])
    expect(plan.pageCount).toBe(3)
    expect(plan.limitations).toContain('oversizedContentSpansPages')
    const midPage = planEditorPageFlow([line(0), { pos: 40, top: 85, bottom: 2500 }], [{ geometry }])
    expect(midPage.breaks).toHaveLength(1)
    expect(midPage.breaks[0]).toMatchObject({ pos: 40, kind: 'page', pageIndex: 1 })
    expect(midPage.breaks[0].height).toBe(1035)
  })

  it('uses per-section geometry and reports painted page bands', () => {
    const tall: EditorPageGeometry = { ...geometry, height: 1200 }
    const sections: EditorPageSection[] = [{ geometry }, { geometry: tall, startType: 'nextPage' }]
    const plan = planEditorPageFlow([
      { pos: 1, top: 40, bottom: 65, section: 0 },
      { pos: 30, top: 85, bottom: 110, section: 1 }
    ], sections)
    expect(plan.heterogeneous).toBe(true)
    expect(plan.pageCount).toBe(2)
    expect(plan.height).toBe(2280)
    expect(plan.pageBodyHeights).toEqual([976, 1120])
    expect(plan.breaks).toHaveLength(1)
    expect(plan.breaks[0]).toMatchObject({ pos: 30, kind: 'page', pageIndex: 1, height: 1035 })
    expect(plan.breaks[0].bands).toEqual([{ top: 971, height: 24 }])
  })

  it('keeps a continuous section on the same page when only margins change', () => {
    const sections: EditorPageSection[] = [{ geometry }, { geometry: { ...geometry, top: 200 }, startType: 'continuous' }]
    const plan = planEditorPageFlow([
      { pos: 1, top: 40, bottom: 65, section: 0 },
      { pos: 30, top: 85, bottom: 110, section: 1 }
    ], sections)
    expect(plan.breaks).toEqual([])
    expect(plan.limitations).not.toContain('continuousSectionGeometryChanged')
  })

  it('refuses a continuous section that changes the page height mid-page', () => {
    const sections: EditorPageSection[] = [{ geometry }, { geometry: { ...geometry, height: 1200 }, startType: 'continuous' }]
    const plan = planEditorPageFlow([
      { pos: 1, top: 40, bottom: 65, section: 0 },
      { pos: 30, top: 85, bottom: 110, section: 1 }
    ], sections)
    expect(plan.limitations).toContain('continuousSectionGeometryChanged')
    expect(plan.breaks).toHaveLength(1)
  })

  it('materializes blank pages for even and odd section starts', () => {
    const sections: EditorPageSection[] = [{ geometry }, { geometry, startType: 'evenPage' }]
    const even = planEditorPageFlow([
      { pos: 1, top: 40, bottom: 65, section: 0 },
      { pos: 30, top: 85, bottom: 110, section: 1 }
    ], sections)
    expect(even.pageCount).toBe(2)
    expect(even.breaks[0].blanks).toBeUndefined()
    const odd = planEditorPageFlow([
      { pos: 1, top: 40, bottom: 65, section: 0 },
      { pos: 30, top: 85, bottom: 110, section: 1 }
    ], [{ geometry }, { geometry, startType: 'oddPage' }])
    expect(odd.pageCount).toBe(3)
    expect(odd.breaks[0]).toMatchObject({ pos: 30, pageIndex: 2, height: 2115, blanks: 1 })
    expect(odd.breaks[0].bands).toHaveLength(2)
  })

  it('keeps a keep-with-next group together and splits nothing inside it', () => {
    const plan = planEditorPageFlow([
      { pos: 1, top: 990, bottom: 1015, keepWithNext: true },
      { pos: 30, top: 1035, bottom: 1060 }
    ], [{ geometry }])
    expect(plan.breaks).toHaveLength(1)
    expect(plan.breaks[0]).toMatchObject({ pos: 1, kind: 'page', height: 130 })
    expect(plan.limitations).not.toContain('keepWithNextGroupOversized')
  })

  it('moves a keep-lines block to a page top instead of splitting it', () => {
    const plan = planEditorPageFlow([{ pos: 1, top: 900, bottom: 1200, keepLines: true }], [{ geometry }])
    expect(plan.breaks).toHaveLength(1)
    expect(plan.breaks[0]).toMatchObject({ pos: 1, height: 220 })
    expect(plan.pageCount).toBe(2)
  })

  it('keeps a keep-with-next paragraph with the rows the table first page must show', () => {
    const rows = Array.from({ length: 6 }, (_, index) => ({
      pos: 101 + index * 40, top: 1005 + index * 30, bottom: 1035 + index * 30
    }))
    const plan = planEditorPageFlow([
      { pos: 1, top: 980, bottom: 1005, keepWithNext: true },
      { pos: 100, top: 1005, bottom: 1005 + 6 * 30, table: { columns: 2, rows } }
    ], [{ geometry }])
    // The paragraph is not stranded at the page bottom: it moves with the
    // table's first row instead.
    expect(plan.limitations).not.toContain('keepWithNextTableUnsupported')
    expect(plan.breaks).toHaveLength(1)
    expect(plan.breaks[0]).toMatchObject({ pos: 1, kind: 'page', pageIndex: 1, fragmentIndex: 0 })
    expect(plan.breaks[0].height).toBeGreaterThan(0)
    expect(plan.pageCount).toBe(2)
  })

  it('keeps a keep-with-next chain with a repeated header table first page group', () => {
    const rows = Array.from({ length: 6 }, (_, index) => ({
      pos: 101 + index * 40, top: 975 + index * 30, bottom: 1005 + index * 30
    }))
    const plan = planEditorPageFlow([
      { pos: 1, top: 950, bottom: 975, keepWithNext: true },
      { pos: 100, top: 975, bottom: 975 + 6 * 30, table: { columns: 2, rows, headerRows: 1 } }
    ], [{ geometry }])
    // A repeated header is never stranded alone: the paragraph keeps with the
    // header row plus the first data row.
    expect(plan.limitations).not.toContain('keepWithNextTableUnsupported')
    expect(plan.breaks).toHaveLength(1)
    expect(plan.breaks[0]).toMatchObject({ pos: 1, kind: 'page', pageIndex: 1 })
  })

  it('refuses a keep-with-next group no page can hold and still moves its tail', () => {
    const rows = Array.from({ length: 6 }, (_, index) => ({
      pos: 101 + index * 40, top: 1010 + index * 30, bottom: 1040 + index * 30
    }))
    const plan = planEditorPageFlow([
      { pos: 1, top: 40, bottom: 1000, keepWithNext: true },
      { pos: 30, top: 1000, bottom: 1010, keepWithNext: true },
      { pos: 100, top: 1010, bottom: 1010 + 6 * 30, table: { columns: 2, rows } }
    ], [{ geometry }])
    // Chain plus the table's first page group exceeds one body area: refused
    // loudly, and the last keep link still moves the tail instead of looping.
    expect(plan.limitations).toContain('keepWithNextTableUnsupported')
    expect(plan.breaks).toHaveLength(1)
    expect(plan.breaks[0]).toMatchObject({ pos: 30, kind: 'page', pageIndex: 1 })
    expect(plan.pageCount).toBe(2)
  })

  it('keeps a keep-with-next paragraph with a table that cannot split at all', () => {
    const rows = Array.from({ length: 3 }, (_, index) => ({
      pos: 101 + index * 40, top: 1010 + index * 30, bottom: 1040 + index * 30
    }))
    const plan = planEditorPageFlow([
      { pos: 1, top: 980, bottom: 1010, keepWithNext: true },
      { pos: 100, top: 1010, bottom: 1100, table: { columns: 2, rows, headerRows: 3 } }
    ], [{ geometry }])
    expect(plan.limitations).not.toContain('keepWithNextTableUnsupported')
    expect(plan.breaks).toHaveLength(1)
    expect(plan.breaks[0]).toMatchObject({ pos: 1, kind: 'page', pageIndex: 1 })
    // The unsplittable table stays whole on the page the paragraph moved to.
    expect(plan.oversized).toEqual([])
  })

  it('applies measured note reservations and caps them to a usable body', () => {
    const reserved = planEditorPageFlow(textFlow(40), [{ geometry }], { pageReservations: [400], needFragmentPages: true })
    expect(reserved.pageReservations[0]).toBe(400)
    // The reserved page keeps 616px of body: the first fragment past it moves.
    expect(reserved.breaks.length).toBeGreaterThan(0)
    const capped = planEditorPageFlow(textFlow(40), [{ geometry }], { pageReservations: [2000], needFragmentPages: true })
    expect(capped.pageReservations[0]).toBe(880)
  })

  it('rejects unusable planner input', () => {
    expect(() => planEditorPageFlow([], [])).toThrow('requires a page section')
    expect(() => planEditorPageFlow([], [{ geometry }], { pageReservations: [-1] })).toThrow('Invalid editor page reservation')
    expect(() => planEditorPageFlow([], [{ geometry }], { minBodyHeight: 1 })).toThrow('Invalid editor page body budget')
    expect(() => planEditorPageFlow([], [{ geometry: { ...geometry, top: 1040 } }])).toThrow('Invalid editor page geometry')
  })
})
