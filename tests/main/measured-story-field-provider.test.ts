import { describe, expect, it } from 'vitest'
import { measuredStoryOccurrencePages, validateIsolatedPageIndex } from '../../src/main/ooxml/measured-story-field-provider'
import { DEFAULT_WORD_PAGE_LAYOUT } from '../../src/shared/word-formatting'

function envelope() {
  const index = { version: 1, pageCount: 1, pages: [{
    index: 0, pageNumber: 1, displayNumber: '1', blank: false, sectionIndex: 0,
    columnIndex: 0, flowIndex: 0, footnoteIds: [], geometryTwips: DEFAULT_WORD_PAGE_LAYOUT,
    geometryPx: { width: 816, height: 1056, top: 96, right: 96, bottom: 96, left: 96 }
  }], anchors: [{ anchorId: 'heading-1', kind: 'heading', textPreview: 'Heading', pageIndex: 0,
    pageNumber: 1, displayNumber: '1', sectionIndex: 0, columnIndex: 0, fragmentHtml: '<h1>Heading</h1>' }],
  duplicateAnchors: [], unmeasuredAnchors: 0, warningCodes: [] }
  return { kind: 'ooxml-measured-anchor-index', version: 1, producer: 'isolated-renderer',
    runId: 'main-issued-run', deterministic: true, fatalWarnings: [], index,
    digest: JSON.stringify({ pageCount: 1, pages: [[0, 1, '1', false, 0, 0]], anchors: [['heading-1', 0, 1, '1']] }) }
}
describe('main isolated page envelope validation', () => {
  it('selects only captured first/default/even story occurrences, not every document page', () => {
    const attrs = {
      wordSections: { version: 1, sections: [{ version: 1, anchor: -1, layout: DEFAULT_WORD_PAGE_LAYOUT, titlePage: true,
        stories: [{ kind: 'footer', variant: 'first', target: 'word/first.xml' },
          { kind: 'footer', variant: 'default', target: 'word/default.xml' }] }] },
      wordStories: { version: 1, stories: [], evenAndOddHeaders: false }
    }
    const first = envelope().index.pages[0]
    const second = { ...first, index: 1, pageNumber: 2, displayNumber: '2' }
    expect(measuredStoryOccurrencePages([first, second], attrs,
      { kind: 'footer', variant: 'first', partName: 'word/first.xml' })).toEqual([first])
    expect(measuredStoryOccurrencePages([first, second], attrs,
      { kind: 'footer', variant: 'default', partName: 'word/default.xml' })).toEqual([second])
    expect(measuredStoryOccurrencePages([first, second], attrs,
      { kind: 'footer', variant: 'even', partName: 'word/first.xml' })).toEqual([])
  })
  it('requires the main-issued execution identity, not just a producer string', () => {
    expect(() => validateIsolatedPageIndex(envelope(), 'main-issued-run')).not.toThrow()
    expect(() => validateIsolatedPageIndex(envelope(), 'another-run')).toThrow()
    expect(() => validateIsolatedPageIndex({ ...envelope(), producer: 'workspace-renderer' })).toThrow()
  })
  it('refuses nonfinite geometry, invalid columns and malformed page metadata', () => {
    const bad = envelope(); bad.index.pages[0].geometryPx.width = Infinity
    expect(() => validateIsolatedPageIndex(bad)).toThrow()
    const column = envelope(); column.index.pages[0].columnIndex = -1
    expect(() => validateIsolatedPageIndex(column)).toThrow()
    const notes = envelope(); notes.index.pages[0].footnoteIds = [null as never]
    expect(() => validateIsolatedPageIndex(notes)).toThrow()
  })
  it('refuses anchors that disagree with the physical page index', () => {
    const bad = envelope(); bad.index.anchors[0].sectionIndex = 2
    expect(() => validateIsolatedPageIndex(bad)).toThrow()
    const number = envelope(); number.index.anchors[0].pageNumber = 2
    expect(() => validateIsolatedPageIndex(number)).toThrow()
  })
  it('refuses tampered digests and ambiguous or failed measurements', () => {
    expect(() => validateIsolatedPageIndex({ ...envelope(), digest: 'forged' })).toThrow()
    const duplicate = envelope(); duplicate.index.duplicateAnchors = ['heading-1'] as never[]
    expect(() => validateIsolatedPageIndex(duplicate)).toThrow()
    expect(() => validateIsolatedPageIndex({ ...envelope(), fatalWarnings: ['missing geometry'] })).toThrow()
  })
})
