// @vitest-environment jsdom
import { describe, expect, it } from 'vitest'
import {
  directTableRows, extractTextTokens, fitTableRows, planTableFragment, splitTableAtRow
} from '../../src/renderer/utils/ooxml-layout-dom'

const table = '<table><thead><tr><th>HeaderToken</th></tr></thead><tbody><tr><td>BodyOne</td></tr><tr><td>BodyTwo</td></tr><tr><td>BodyThree</td></tr></tbody></table>'

describe('derived repeated table headers', () => {
  it('repeats the header in a continuation while partitioning authoritative tokens once', () => {
    const [head, tail] = splitTableAtRow(table, 2, { repeatHeader: true })
    expect(tail).toContain('data-ooxml-repeat-header="true"')
    expect([...extractTextTokens(head), ...extractTextTokens(tail)]).toEqual(extractTextTokens(table))
    expect(extractTextTokens(tail, { includeRepeatedHeaders: true })).toEqual(['HeaderToken', 'BodyTwo', 'BodyThree'])
    expect(table).not.toContain('data-ooxml-repeat-header')
  })

  it('keeps exactly one header in subsequent continuations', () => {
    const [, tail] = splitTableAtRow(table, 2, { repeatHeader: true })
    const [next, last] = splitTableAtRow(tail, 2, { repeatHeader: true })
    expect(extractTextTokens(next)).toEqual(['BodyTwo'])
    expect(extractTextTokens(last)).toEqual(['BodyThree'])
    expect(extractTextTokens(last, { includeRepeatedHeaders: true })).toEqual(['HeaderToken', 'BodyThree'])
  })

  it('does not duplicate an existing tail header or invent a header on a headerless outer table', () => {
    expect(splitTableAtRow(table, 0, { repeatHeader: true })[1]).not.toContain('data-ooxml-repeat-header')
    const nested = '<table><tbody><tr><td><table><thead><tr><th>NestedHeader</th></tr></thead><tbody><tr><td>NestedBody</td></tr></tbody></table></td></tr><tr><td>OuterTail</td></tr></tbody></table>'
    const source = new DOMParser().parseFromString(nested, 'text/html').querySelector('table')!
    expect(directTableRows(source)).toHaveLength(2)
    const [head, tail] = splitTableAtRow(nested, 1, { repeatHeader: true })
    expect(extractTextTokens(head)).toEqual(['NestedHeader', 'NestedBody'])
    expect(extractTextTokens(tail)).toEqual(['OuterTail'])
    expect(tail).not.toContain('data-ooxml-repeat-header')
  })

  it('refuses a split crossing a vertical merge but permits its completed boundary', () => {
    const merged = '<table><tbody><tr><td rowspan="2">Merged</td><td>One</td></tr><tr><td>Two</td></tr><tr><td>Three</td></tr></tbody></table>'
    expect(() => splitTableAtRow(merged, 1)).toThrow(/vertically merged/)
    const [head, tail] = splitTableAtRow(merged, 2)
    expect([...extractTextTokens(head), ...extractTextTokens(tail)]).toEqual(extractTextTokens(merged))
  })

  it('does not repeat a header into an empty continuation', () => {
    expect(splitTableAtRow(table, 4, { repeatHeader: true })[1]).not.toContain('HeaderToken')
  })

  it('refuses to manufacture repeated note references', () => {
    const notes = table.replace('HeaderToken', 'HeaderToken<sup data-ooxml-note-ref="note">1</sup>')
    expect(() => splitTableAtRow(notes, 2, { repeatHeader: true })).toThrow(/note references/)
  })
})

describe('fitted table rows', () => {
  it('counts rows until the next one no longer fits', () => {
    expect(fitTableRows(100, [60, 60])).toBe(1)
    expect(fitTableRows(120, [60, 60])).toBe(2)
    expect(fitTableRows(119.6, [60, 60])).toBe(2) // sub-pixel slack, never a rounding split
    expect(fitTableRows(0, [0, 0])).toBe(2)
    expect(fitTableRows(-5, [10])).toBe(0)
  })

  it('reserves repeated-header space before admitting a body row', () => {
    const rowHeights = [20, 30, 30, 30, 30]
    expect(fitTableRows(130, rowHeights)).toBe(4)
    // The same space on a continuation page, where the header copy is spent first.
    expect(fitTableRows(130, rowHeights, { startRow: 1, reservePx: 20 })).toBe(3)
    expect(fitTableRows(130, rowHeights, { startRow: 1, reservePx: 60 })).toBe(2)
  })

  it('validates its inputs instead of guessing', () => {
    expect(() => fitTableRows(100, [10], { startRow: -1 })).toThrow(/row offset/)
    expect(() => fitTableRows(100, [10], { startRow: 2 })).toThrow(/row offset/)
    expect(() => fitTableRows(Number.NaN, [10])).toThrow(/space/)
    expect(() => fitTableRows(100, [10], { reservePx: -1 })).toThrow(/reservation/)
    expect(() => fitTableRows(100, [10, Number.NaN])).toThrow(/row height/)
  })
})

describe('packed single-column table continuations', () => {
  // A packed flow (footnotes elsewhere in it reserve note space) keeps a table
  // spanning three pages: one header copy per continuation page, and the height
  // of that copy reserved before body rows are fitted.
  const headerRowHeight = 20
  const bodyRowHeight = 30
  const rowHeights = [headerRowHeight, ...Array.from({ length: 9 }, () => bodyRowHeight)]
  const html = '<table><thead><tr><th>HeaderToken</th></tr></thead><tbody>' +
    Array.from({ length: 9 }, (_, index) => `<tr><td>Body${index + 1}</td></tr>`).join('') + '</tbody></table>'
  const pageCapacity = 130

  /** Mirrors the packer: place the whole piece, else split and continue. */
  const paginate = () => {
    const fragments: string[] = []
    const fitted: number[] = []
    let rowOffset = 0
    let fragment = html
    for (let page = 0; page < 5; page++) {
      const height = rowHeights.slice(rowOffset).reduce((sum, row) => sum + row, 0) +
        (rowOffset > 0 ? headerRowHeight : 0)
      if (height <= pageCapacity + 0.5) { fragments.push(fragment); break }
      const plan = planTableFragment({
        html: fragment, rowHeights, rowOffset, headerRows: 1,
        available: pageCapacity, repeatHeader: true
      })
      fitted.push(plan.fitRows)
      expect(plan.fitRows).toBeGreaterThan(0)
      fragments.push(plan.headHtml)
      fragment = plan.tailHtml
      rowOffset += plan.fitRows
    }
    return { fragments, fitted }
  }

  it('repeats the header on every continuation page and keeps body tokens exact', () => {
    const { fragments, fitted } = paginate()
    expect(fragments).toHaveLength(3)
    expect(fragments[0]).not.toContain('data-ooxml-repeat-header')
    expect(fragments[1]).toContain('data-ooxml-repeat-header="true"')
    expect(fragments[2]).toContain('data-ooxml-repeat-header="true"')
    // Exactly one header row per fragment: no runaway re-copying.
    for (const fragment of fragments) {
      const parsed = new DOMParser().parseFromString(`<body>${fragment}</body>`, 'text/html')
      expect(directTableRows(parsed.querySelector('table')!)).toHaveLength(4)
    }
    expect(fragments.map(fragment => extractTextTokens(fragment))).toEqual([
      ['HeaderToken', 'Body1', 'Body2', 'Body3'],
      ['Body4', 'Body5', 'Body6'],
      ['Body7', 'Body8', 'Body9']
    ])
    expect(fragments.flatMap(fragment => extractTextTokens(fragment))).toEqual(extractTextTokens(html))
    expect(fragments[1].startsWith('<table><thead data-ooxml-repeat-header="true">')).toBe(true)
    // The first fragment spends no header reserve; the continuations do, so
    // they keep one row fewer than the same space without a repeated heading.
    expect(fitted).toEqual([4, 3])
    expect(fitTableRows(pageCapacity, rowHeights, { startRow: 4 })).toBe(4)
  })

  it('keeps refusing a note-bearing header instead of repeating the reference', () => {
    const notes = html.replace('HeaderToken', 'HeaderToken<sup data-ooxml-note-ref="f1">1</sup>')
    expect(() => planTableFragment({
      html: notes, rowHeights, rowOffset: 0, headerRows: 1, available: pageCapacity, repeatHeader: true
    })).toThrow(/note references/)
  })

  it('refuses a repeated heading that fills the whole continuation page', () => {
    const [, tail] = splitTableAtRow(html, 4, { repeatHeader: true })
    expect(() => planTableFragment({
      html: tail, rowHeights, rowOffset: 4, headerRows: 1,
      available: headerRowHeight, repeatHeader: true
    })).toThrow(/leaves no room for a body row/)
    // The first fragment keeps the pre-existing overflow warning path: a page
    // that cannot hold one row is reported, never split into an empty head.
    expect(planTableFragment({
      html, rowHeights, rowOffset: 0, headerRows: 1,
      available: headerRowHeight, repeatHeader: true
    }).fitRows).toBe(1)
  })

  it('never repeats a header into a fragment that carries no body rows', () => {
    const plan = planTableFragment({
      html, rowHeights, rowOffset: 0, headerRows: 1, available: pageCapacity, repeatHeader: true
    })
    const tail = plan.tailHtml
    expect(plan.fitRows).toBe(4)
    // The tail keeps its own header copy; planning it further must not stack one.
    const next = planTableFragment({
      html: tail, rowHeights, rowOffset: 4, headerRows: 1, available: pageCapacity, repeatHeader: true
    })
    expect(next.tailHtml.match(/data-ooxml-repeat-header/g)).toHaveLength(1)
    expect(extractTextTokens(next.tailHtml)).toEqual(['Body7', 'Body8', 'Body9'])
  })
})
