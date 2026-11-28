import { describe, expect, it } from 'vitest'
import { formatStoryRange, insertStoryTextRun, moveStoryTextRun, moveStoryObject, insertStoryObject } from '../../src/renderer/utils/rich-story-inline-edit'

describe('source-preserving story inline edits', () => {
  it.each([['color', '#123456'], ['fontFamily', 'Calibri'], ['fontSize', '19.5pt'], ['highlight', '#FFFF00']] as const)(
    'sets and clears %s without dropping sibling properties', (format, value) => {
      const original = [{ type: 'text', text: 'AB', marks: [{ type: 'italic' },
        { type: 'textStyle', attrs: { characterStyleId: 'Emphasis', color: '#112233' } }] }]
      const result = formatStoryRange(original, 0, 1, format, false, value)
      expect(result[1].marks).toEqual(original[0].marks)
      expect(result[0].marks).toContainEqual({ type: 'italic' })
      const cleared = formatStoryRange(result, 0, 1, format, true)
      expect(cleared[0].marks).toContainEqual({ type: 'textStyle',
        attrs: format === 'color' ? { characterStyleId: 'Emphasis' } : { characterStyleId: 'Emphasis', color: '#112233' } })
    })
  it('inserts typed atoms and moves them explicitly, but not across breaks', () => {
    const field = { type: 'wordField', attrs: { kind: 'numPages', cached: '1' } }
    const original = [{ type: 'text', text: 'A' }, { type: 'hardBreak' }]
    const nodes = insertStoryObject(original, 1, field)
    expect(moveStoryObject(nodes, 1, -1)).toEqual([field, original[0], original[1]])
    expect(() => moveStoryObject(nodes, 1, 1)).toThrow(/line break/)
    expect(original).toHaveLength(2)
    expect(() => formatStoryRange(original, 0, 1, 'color', false, 'red;display:none')).toThrow()
    expect(() => formatStoryRange(original, 0, 1, 'fontFamily', false, 'Calibri;display:none')).toThrow()
    expect(() => formatStoryRange(original, 0, 1, 'fontSize', false, '500pt')).toThrow()
    expect(() => formatStoryRange(original, 0, 1, 'fontSize', false, '12.25pt')).toThrow()
  })
  it('formats Unicode code-point ranges, preserving every other mark and protected atom', () => {
    const field = { type: 'wordField', attrs: { kind: 'page', cached: '1' } }
    const nodes = [{ type: 'text', text: 'A😀B', marks: [{ type: 'italic' }] }, field, { type: 'text', text: 'CD' }]
    const before = structuredClone(nodes)
    const result = formatStoryRange(nodes, 1, 4, 'bold', false)
    expect(result).toEqual([
      { type: 'text', text: 'A', marks: [{ type: 'italic' }] },
      { type: 'text', text: '😀B', marks: [{ type: 'italic' }, { type: 'bold' }] },
      field, { type: 'text', text: 'C', marks: [{ type: 'bold' }] }, { type: 'text', text: 'D' }
    ])
    expect(result[2]).toBe(field)
    expect(nodes).toEqual(before)
  })
  it('clears only selected direct formatting and keeps character-style sibling properties', () => {
    const nodes = [{ type: 'text', text: 'abc', marks: [
      { type: 'bold' }, { type: 'textStyle', attrs: { characterStyleId: 'Emphasis', color: '#123456' } }
    ] }]
    expect(formatStoryRange(nodes, 0, 3, 'bold', true)[0].marks).toEqual([nodes[0].marks[1]])
    expect(formatStoryRange(nodes, 0, 3, 'characterStyle', true)[0].marks).toEqual([
      { type: 'bold' }, { type: 'textStyle', attrs: { color: '#123456' } }
    ])
  })
  it('inserts and swaps text without moving atoms or mutating the source', () => {
    const nodes = [{ type: 'text', text: 'A' }, { type: 'text', text: 'B' }, { type: 'hardBreak' }]
    expect(moveStoryTextRun(nodes, 1, -1)).toEqual([nodes[1], nodes[0], nodes[2]])
    expect(() => moveStoryTextRun(nodes, 1, 1)).toThrow(/protected/)
    expect(insertStoryTextRun(nodes, 2)).toEqual([nodes[0], nodes[1], { type: 'text', text: '' }, nodes[2]])
    expect(nodes[0].text).toBe('A')
  })
  it('refuses malformed, empty, out-of-bounds or over-budget ranges and insertion', () => {
    const nodes = [{ type: 'text', text: 'abc' }]
    for (const [from, to] of [[-1, 1], [0, 4], [1, 1], [0.5, 1], [0, NaN]]) {
      expect(() => formatStoryRange(nodes, from, to, 'bold', false)).toThrow(/range/)
    }
    const bounded = Array.from({ length: 64 }, () => ({ type: 'text', text: 'abc' }))
    expect(() => insertStoryTextRun(bounded, 0)).toThrow()
    expect(() => formatStoryRange(bounded, 1, 2, 'bold', false)).toThrow(/64/)
  })
})
