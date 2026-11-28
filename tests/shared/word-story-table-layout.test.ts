import { describe, expect, it } from 'vitest'
import { isWordStoryTableLayout, isWordStoryTableWidth } from '../../src/shared/word-story-table-layout'
import { isWordStoryRichModel } from '../../src/shared/word-story-rich'

describe('source-owned story table layout contract', () => {
  it.each([
    { type: 'dxa', value: '7200' }, { type: 'pct', value: '3750' }, { type: 'pct', value: '75%' },
    { type: 'dxa', value: '2.5cm' }, { type: 'nil', value: '0' }, { type: 'auto', value: '3000' }
  ])('admits bounded Word widths %j', value => expect(isWordStoryTableWidth(value)).toBe(true))
  it.each([
    { type: ['dxa'], value: '100' }, { type: 'dxa', value: '-1' }, { type: 'pct', value: '100%;color:red' },
    { type: 'dxa', value: '1e99' }, { type: 'dxa', value: '2147483648' }, { type: 'pct', value: '99999999' },
    { type: 'dxa', value: '12', xml: '<evil/>' }
  ])('refuses invalid/forged widths %j', value => expect(isWordStoryTableWidth(value)).toBe(false))
  it('checks grid dimensions, row flags and unknown properties without coercion', () => {
    const layout = { grid: ['1000', null], cells: [[{ type: 'dxa', value: '1000' }, null]],
      rows: [{ cantSplit: false, height: { value: '400', rule: 'atLeast' }, cellSpacing: { type: 'dxa', value: '20' } }] }
    expect(isWordStoryTableLayout(layout, 1, 2)).toBe(true)
    expect(isWordStoryTableLayout(layout, 2, 2)).toBe(false)
    expect(isWordStoryTableLayout(layout, 1, 3)).toBe(false)
    expect(isWordStoryTableLayout({ algorithm: ['fixed'] }, 1, 2)).toBe(false)
    for (const row of [{ cantSplit: 'false' }, { height: { value: '400', rule: ['exact'] } },
      { alignment: ['left'] }, { unknown: true }, {}]) {
      expect(isWordStoryTableLayout({ rows: [row] }, 1, 2)).toBe(false)
    }
    const table = { type: 'wordStoryTable', attrs: { layout }, content: [{
      type: 'wordStoryTableRow', content: [0, 1].map(() => ({ type: 'wordStoryTableCell', content: [{ type: 'paragraph' }] }))
    }] }
    expect(isWordStoryRichModel({ type: 'doc', content: [table] })).toBe(true)
    table.content[0].content.pop()
    expect(isWordStoryRichModel({ type: 'doc', content: [table] })).toBe(false)
  })
})
