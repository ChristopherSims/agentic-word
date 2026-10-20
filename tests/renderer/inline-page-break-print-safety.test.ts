// @vitest-environment jsdom
import { describe, expect, it } from 'vitest'
import { DEFAULT_WORD_PAGE_LAYOUT } from '../../src/shared/word-formatting'
import { canonicalLayoutSections } from '../../src/renderer/utils/ooxml-layout-canonical'
import { layoutWarningsBlockPrint } from '../../src/renderer/utils/ooxml-print-validation'

const boundary = '<br data-inline-page-break="true">'
describe('unsupported inline-break print contexts', () => {
  it('never turns a physical page break into the next column', () => {
    const catalog = { version: 1, sections: [{
      version: 1, anchor: -1, layout: DEFAULT_WORD_PAGE_LAYOUT, columns: { count: 2, space: 720 }
    }] }
    const result = canonicalLayoutSections(`<p>Before${boundary}After</p>`, DEFAULT_WORD_PAGE_LAYOUT, catalog)
    expect(result.sections[0].contentHtml).not.toContain('data-page-break-before')
    expect(result.sections[0].contentHtml).toContain('data-inline-page-break-refused')
    expect(layoutWarningsBlockPrint(result.warnings)).toBe(true)
  })

  it.each([
    '<p data-word-numbering="inherited" data-numbering-label="1.">',
    '<p data-numbering-label="1.">',
    '<p data-word-measured-heading="1">',
    '<h1>'
  ])('refuses cloning numbering or heading metadata: %s', opening => {
    const closing = opening.startsWith('<h1') ? '</h1>' : '</p>'
    const result = canonicalLayoutSections(`${opening}Before${boundary}After${closing}`, DEFAULT_WORD_PAGE_LAYOUT, null)
    expect(result.sections[0].contentHtml).toContain('data-inline-page-break-refused')
    expect(result.sections[0].contentHtml).not.toContain('data-inline-page-break-continuation')
    expect(layoutWarningsBlockPrint(result.warnings)).toBe(true)
  })
})
