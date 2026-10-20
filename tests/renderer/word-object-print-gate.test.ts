// @vitest-environment jsdom
import { describe, expect, it } from 'vitest'
import { canonicalLayoutSections } from '../../src/renderer/utils/ooxml-layout-canonical'
import { DEFAULT_WORD_PAGE_LAYOUT } from '../../src/shared/word-formatting'

describe('source-bound object visual rendering gate', () => {
  it('refuses object placeholders before either authored or captured page layout', () => {
    for (const kind of ['equation', 'chart', 'diagram', 'embedded', 'drawing', 'field', 'revision']) {
      const html = `<p>Before <span data-word-object="${kind}" contenteditable="false">Object label</span></p>`
      for (const catalog of [null, { version: 1, sections: [{ anchor: -1, layout: DEFAULT_WORD_PAGE_LAYOUT }] }]) {
        expect(() => canonicalLayoutSections(html, DEFAULT_WORD_PAGE_LAYOUT, catalog))
          .toThrow('require verified visual rendering')
      }
    }
  })
  it('permits only empty proven marker projections or captured line breaks', () => {
    for (const html of [
      '<p>A<span data-word-object="marker" data-word-marker="bookmarkStart"></span>B</p>',
      '<p>A<br data-word-object="marker" data-word-marker="lineBreak">B</p>'
    ]) expect(() => canonicalLayoutSections(html, DEFAULT_WORD_PAGE_LAYOUT, null)).not.toThrow()
    for (const content of ['Visible badge', '<img src="data:image/png;base64,AA==">']) {
      expect(() => canonicalLayoutSections(
        `<p><span data-word-object="marker" data-word-marker="bookmarkStart">${content}</span></p>`,
        DEFAULT_WORD_PAGE_LAYOUT, null)).toThrow('verified visual rendering')
    }
  })
  it('also refuses table/note object placeholders and leaves ordinary prose supported', () => {
    const html = '<table><tbody><tr><td><p><span data-word-object="equation">Equation</span></p></td></tr></tbody></table>'
    expect(() => canonicalLayoutSections(html, DEFAULT_WORD_PAGE_LAYOUT, null)).toThrow('verified visual rendering')
    expect(() => canonicalLayoutSections('<p>Ordinary prose</p>', DEFAULT_WORD_PAGE_LAYOUT, null)).not.toThrow()
    expect(() => canonicalLayoutSections('<p>&lt;span data-word-object="equation"&gt;</p>',
      DEFAULT_WORD_PAGE_LAYOUT, null)).not.toThrow()
  })
  it('permits objects with verified visual rendering (data-word-object-rendered="true")', () => {
    for (const html of [
      '<p><span data-word-object="equation" data-word-object-rendered="true"><span class="word-eq-frac">a/b</span></span></p>',
      '<p><span data-word-object="chart" data-word-object-rendered="true"><img src="data:image/svg+xml;base64,PHN2Zy8+" /></span></p>',
      '<p><span data-word-object="drawing" data-word-object-rendered="true"><img src="data:image/png;base64,AA==" /></span></p>'
    ]) {
      expect(() => canonicalLayoutSections(html, DEFAULT_WORD_PAGE_LAYOUT, null)).not.toThrow()
    }
  })
})
