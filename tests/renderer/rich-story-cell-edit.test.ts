import { describe, expect, it } from 'vitest'
import { mergeStoryCells, splitStoryCell } from '../../src/renderer/utils/rich-story-cell-edit'
import { isWordStoryRichModel } from '../../src/shared/word-story-rich'
import { importRichWordStoryPart, renderRichWordStoryPartBound, richStoryModelProjection, wordStoryRichContext } from '../../src/main/ooxml/story-rich-authoring'
import { renderWordStoryRichPreview } from '../../src/shared/word-story-rich-preview'
const table = (): any => ({ type: 'wordStoryTable', content: [0, 1].map(row => ({
  type: 'wordStoryTableRow', content: [0, 1].map(col => ({ type: 'wordStoryTableCell',
    content: [{ type: 'paragraph', content: [{ type: 'text', text: `${row}${col}` }] }] }))
})) })
describe('story cell properties and rectangular merges', () => {
  it.each([[0, 0, 0, 1], [0, 0, 1, 0], [0, 0, 1, 1]])('merges %j and keeps all paragraphs and a valid split', (...rectangle) => {
    const input = table(), before = structuredClone(input)
    const merged: any = mergeStoryCells(input, ...rectangle as [number, number, number, number])
    expect(isWordStoryRichModel({ type: 'doc', content: [merged] })).toBe(true)
    expect(input).toEqual(before)
    const split: any = splitStoryCell(merged, 0, 0)
    expect(split.content.map((row: any) => row.content.length)).toEqual([2, 2])
    expect(JSON.stringify(split)).toContain('00')
    expect(JSON.stringify(split)).toContain('01')
    expect(JSON.stringify(split)).toContain('10')
    expect(JSON.stringify(split)).toContain('11')
  })
  it.each(['http://schemas.openxmlformats.org/wordprocessingml/2006/main', 'http://purl.oclc.org/ooxml/wordprocessingml/main'])(
    'round-trips borders, shading and combined spans in %s and renders actual HTML spans', namespace => {
      const input = table()
      for (const row of input.content) for (const cell of row.content) cell.attrs = {
        borders: { bottom: { style: 'double', size: 8, color: '#123456', space: 0 } },
        shading: { fill: '#FFFF00', color: 'auto', pattern: 'clear' }
      }
      const merged = mergeStoryCells(input, 0, 0, 1, 1)
      const model = { type: 'doc', content: [merged] }, ctx = wordStoryRichContext([], namespace)
      const rendered = renderRichWordStoryPartBound({ kind: 'header', variant: 'default', model }, ctx)
      expect(richStoryModelProjection(importRichWordStoryPart(rendered.bytes, null, ctx))).toEqual(richStoryModelProjection(model))
      const html = renderWordStoryRichPreview(model, { media: {} })
      expect(html).toContain('colspan="2"')
      expect(html).toContain('rowspan="2"')
      expect(html).toContain('background-color:#FFFF00')
      expect(html).toContain('double #123456')
      expect(html.match(/<td/g)).toHaveLength(1)
    })
  it('rejects orphan continuations, inconsistent spans, differing formatting and source-layout mutation', () => {
    const input = table()
    input.content[0].content[0].attrs = { verticalMerge: 'continue' }
    expect(isWordStoryRichModel({ type: 'doc', content: [input] })).toBe(false)
    const formatted = table()
    formatted.content[0].content[0].attrs = { shading: { fill: '#FF0000', color: 'auto', pattern: 'clear' } }
    expect(() => mergeStoryCells(formatted, 0, 0, 1, 1)).toThrow(/matching/)
    expect(() => mergeStoryCells({ ...table(), attrs: { layout: { grid: ['1000', '2000'] } } }, 0, 0, 1, 1)).toThrow(/Source-owned/)
  })
})
