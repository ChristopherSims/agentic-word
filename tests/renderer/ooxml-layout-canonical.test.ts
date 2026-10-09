// @vitest-environment jsdom
import { describe, expect, it } from 'vitest'
import { canonicalLayoutSections } from '../../src/renderer/utils/ooxml-layout-canonical'
import { DEFAULT_WORD_PAGE_LAYOUT } from '../../src/shared/word-formatting'

describe('canonical section preview integration', () => {
  it('uses source-bound whole-block carriers and covers all content in section order', () => {
    const catalog = { version: 1, sections: [
      { version: 1, anchor: 3, layout: DEFAULT_WORD_PAGE_LAYOUT, titlePage: true },
      { version: 1, anchor: -1, layout: { ...DEFAULT_WORD_PAGE_LAYOUT, width: 15840, height: 12240 } }
    ] }
    const result = canonicalLayoutSections('<p data-word-block="3">First</p><p data-word-block="1">Second</p>', DEFAULT_WORD_PAGE_LAYOUT, catalog)
    expect(result.sections).toHaveLength(2)
    expect(result.sections[0].contentHtml).toContain('First')
    expect(result.sections[0].contentHtml).not.toContain('Second')
    expect(result.sections[1].contentHtml).toContain('Second')
    expect(result.sections[1].geometry.width).toBe(15840)
  })
  it('supports authored block boundaries without source offsets and carries column specs', () => {
    const catalog = { version: 1, sections: [
      { version: 1, anchor: 0, layout: DEFAULT_WORD_PAGE_LAYOUT, columns: { count: 2 } },
      { version: 1, anchor: -1, layout: DEFAULT_WORD_PAGE_LAYOUT }
    ] }
    const result = canonicalLayoutSections('<p>First</p><p>Second</p>', DEFAULT_WORD_PAGE_LAYOUT, catalog)
    expect(result.sections[0].contentHtml).toBe('<p>First</p>')
    expect(result.sections[0].columns).toEqual({ count: 2, space: undefined, separator: undefined })
    expect(result.warnings).toEqual([])
  })
  it('refuses missing geometry or carriers instead of guessing page shape or dropping content', () => {
    expect(() => canonicalLayoutSections('<p>Body</p>', DEFAULT_WORD_PAGE_LAYOUT, {
      version: 1, sections: [{ version: 1, anchor: -1, layout: null }]
    })).toThrow(/verified page geometry/)
    expect(() => canonicalLayoutSections('<p data-word-block="0">Body</p>', DEFAULT_WORD_PAGE_LAYOUT, {
      version: 1, sections: [{ version: 1, anchor: 1, layout: DEFAULT_WORD_PAGE_LAYOUT }]
    })).toThrow(/carrier/)
  })
})
