import { describe, expect, it } from 'vitest'
import { editSectionGeometry } from '../../src/renderer/utils/word-section-edit'
import { DEFAULT_WORD_PAGE_LAYOUT } from '../../src/shared/word-formatting'
import type { WordSections } from '../../src/shared/ooxml-sections'

describe('section settings edits', () => {
  const catalog: WordSections = { version: 1, sections: [
    { version: 1, anchor: 0, layout: DEFAULT_WORD_PAGE_LAYOUT, stories: [{ kind: 'header', variant: 'default', target: 'word/header1.xml' }] },
    { version: 1, anchor: -1, layout: DEFAULT_WORD_PAGE_LAYOUT }
  ] }
  it('updates one section without changing the caller, boundaries or story references', () => {
    const before = JSON.stringify(catalog)
    const next = editSectionGeometry(catalog, 0, { ...DEFAULT_WORD_PAGE_LAYOUT, width: 15840, height: 12240 }, true)
    expect(JSON.stringify(catalog)).toBe(before)
    expect(next.sections[0].anchor).toBe(0)
    expect(next.sections[0].stories).toEqual(catalog.sections[0].stories)
    expect(next.sections[0].layout?.width).toBe(15840)
    expect(next.sections[0].titlePage).toBe(true)
    expect(next.sections[1]).toEqual(catalog.sections[1])
  })
  it('refuses invalid geometry and missing section identities', () => {
    expect(() => editSectionGeometry(catalog, 0, { ...DEFAULT_WORD_PAGE_LAYOUT, width: -1 }, false)).toThrow()
    expect(() => editSectionGeometry(catalog, 2, DEFAULT_WORD_PAGE_LAYOUT, false)).toThrow()
  })
})
