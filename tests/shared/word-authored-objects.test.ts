import { describe, expect, it } from 'vitest'
import { createAuthoredWordObjectBinding, isWordAuthoredObjectSpec, isWordInlineObject } from '../../src/shared/ooxml-image'
import { isWordStoryRichModel } from '../../src/shared/word-story-rich'

const chart = { kind: 'chart', chartType: 'bar', title: 'Sales',
  series: [{ name: 'North', categories: ['A', 'B'], values: ['1', '2'] }] }

describe('bounded authored Word objects', () => {
  it('creates valid placeholder bindings for each authorable kind', () => {
    for (const spec of [
      { kind: 'equation' as const, text: 'x=😀' },
      { kind: 'chart' as const, chartType: 'line' as const, series: chart.series },
      { kind: 'diagram' as const, nodeTexts: ['First', 'Second'] }
    ]) {
      expect(isWordAuthoredObjectSpec(spec)).toBe(true)
      const binding = createAuthoredWordObjectBinding(spec, 100)
      expect(binding.authored).toBe(true)
      expect(isWordInlineObject(binding)).toBe(true)
    }
  })

  it('rejects non-finite values, mismatched categories, oversized caches and invalid pie data', () => {
    for (const spec of [
      { ...chart, series: [{ name: null, categories: [], values: ['1e999'] }] },
      { ...chart, series: [{ name: null, categories: ['A'], values: ['1', '2'] }] },
      { ...chart, series: [{ name: null, categories: [], values: Array(513).fill('1') }] },
      { ...chart, series: Array(9).fill({ name: null, categories: [], values: Array(512).fill('1') }) },
      { ...chart, chartType: 'pie', series: [...chart.series, ...chart.series] },
      { ...chart, chartType: 'pie', series: [{ name: null, categories: [], values: ['-1', '2'] }] },
      { ...chart, chartType: 'pie', series: [{ name: null, categories: [], values: ['0'] }] }
    ]) expect(isWordAuthoredObjectSpec(spec)).toBe(false)
  })

  it('rejects XML-invalid authoring text instead of silently replacing it in package bytes', () => {
    for (const text of ['\ud800', '\udc00', '\ufffe', '\u0007']) {
      expect(isWordAuthoredObjectSpec({ kind: 'equation', text })).toBe(false)
      expect(isWordAuthoredObjectSpec({ kind: 'diagram', nodeTexts: [text] })).toBe(false)
      expect(isWordAuthoredObjectSpec({ ...chart, title: text })).toBe(false)
      expect(isWordAuthoredObjectSpec({ ...chart, series: [{ ...chart.series[0], name: text }] })).toBe(false)
    }
  })

  it('admits the inert paragraph schema default in stories without authorizing story object edits', () => {
    const model = { type: 'doc', content: [{ type: 'paragraph', attrs: { wordObjectStructural: null },
      content: [{ type: 'text', text: 'Header' }] }] }
    expect(isWordStoryRichModel(model)).toBe(true)
    expect(isWordStoryRichModel({ ...model,
      content: [{ ...model.content[0], attrs: { wordObjectStructural: true } }] })).toBe(false)
  })
})
