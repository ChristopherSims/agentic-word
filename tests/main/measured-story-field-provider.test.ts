import { describe, expect, it } from 'vitest'
import { measuredStoryOccurrencePages, storyPageOccurrences, validateIsolatedPageIndex,
  verifyMeasuredChapterOccurrences } from '../../src/main/ooxml/measured-story-field-provider'
import { parseTocInstruction, tocHeadingSelection } from '../../src/main/ooxml/story-field-preparation'
import { sourceTocEntries } from '../../src/main/ooxml/heading-correspondence'
import { isWordMeasuredLayout } from '../../src/shared/word-measured-layout'
import { DEFAULT_WORD_PAGE_LAYOUT } from '../../src/shared/word-formatting'

const W = 'http://schemas.openxmlformats.org/wordprocessingml/2006/main'
const HEADINGS_DOCUMENT =
  `<w:document xmlns:w="${W}"><w:body>` +
  `<w:p><w:pPr><w:pStyle w:val="Heading1"/></w:pPr><w:r><w:t>Introduction</w:t></w:r></w:p>` +
  `<w:p><w:pPr><w:pStyle w:val="Heading2"/></w:pPr><w:r><w:t>Details</w:t></w:r></w:p>` +
  `</w:body></w:document>`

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
  it('independently refuses missing, out-of-order and conflicting chapter occurrences', () => {
    const first = { anchorId: 'heading-1', style: 1, counter: 2, label: 'II' }
    const second = { ...first, anchorId: 'heading-2' }
    const anchor = envelope().index.anchors[0]
    const anchors = [anchor, { ...anchor, anchorId: 'heading-2' }] as never
    expect(() => verifyMeasuredChapterOccurrences([first, second], anchors)).not.toThrow()
    expect(() => verifyMeasuredChapterOccurrences([first, { ...second, counter: 3, label: 'III' }], anchors)).toThrow(/distinct chapter/)
    expect(() => verifyMeasuredChapterOccurrences([first, { ...second, label: '2' }], anchors)).toThrow(/distinct chapter/)
    expect(() => verifyMeasuredChapterOccurrences([first, second], [anchor] as never)).toThrow(/exact ordered/)
    expect(() => verifyMeasuredChapterOccurrences([first, second],
      [{ ...anchor, pageIndex: 1 }, { ...anchor, anchorId: 'heading-2', pageIndex: 0 }] as never)).toThrow(/ordered/)
    expect(() => verifyMeasuredChapterOccurrences([first], [anchor, anchor] as never)).toThrow(/exact ordered/)
  })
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
  it('reports every measured PAGE occurrence as provable ambiguity evidence, with format switches', () => {
    const first = envelope().index.pages[0]
    const second = { ...first, index: 1, pageNumber: 2, displayNumber: '2' }
    expect(storyPageOccurrences([first, second], null)).toEqual([
      { section: 0, page: 1, label: '1' }, { section: 0, page: 2, label: '2' }
    ])
    // A field's own format switch projects the label from the raw measured number.
    expect(storyPageOccurrences([{ ...first, pageNumber: 4, displayNumber: '4' }], 'upperRoman'))
      .toEqual([{ section: 0, page: 4, label: 'IV' }])
    // Identical labels across repeated occurrences are provably unambiguous.
    const repeat = [{ ...first, index: 1, pageNumber: 1, displayNumber: '1' }]
    expect(new Set(storyPageOccurrences([first, ...repeat], null).map(occurrence => occurrence.label)).size).toBe(1)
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

describe('provider TOC selection contract', () => {
  const parts = [{ name: 'word/document.xml', data: Buffer.from(HEADINGS_DOCUMENT) }]
  it('selects entries from the full parsed instruction, including `\b`/`\t` scopes', () => {
    // The provider measures every selected entry; `\n` variants only gate the
    // page column at preparation time.
    expect(sourceTocEntries(parts, tocHeadingSelection(parseTocInstruction(' TOC \\o "1-1" \\z \\u ')))
      .map(entry => entry.label)).toEqual(['Introduction'])
    expect(sourceTocEntries(parts, tocHeadingSelection(parseTocInstruction(' TOC \\n 1-1 \\z \\u ')))
      .map(entry => [entry.label, entry.level])).toEqual([['Introduction', 1], ['Details', 2]])
    expect(() => tocHeadingSelection(parseTocInstruction(' TOC \\d "x" '))).toThrow()
  })
  it('carries per-entry levels in a bounded measured TOC payload', () => {
    // Shape the provider assembles for a structured TOC: heading ordinal,
    // measured page, section-formatted label and the effective level.
    const tocPages = [
      { heading: 1, page: 1, displayNumber: '1', level: 1 },
      { heading: 2, page: 2, displayNumber: '2', level: 2 }
    ]
    expect(isWordMeasuredLayout({ version: 1, revision: 'rev-1',
      sourceGeometryDigest: 'sha256:' + 'a'.repeat(64), fields: [], tocPages, chapters: [] })).toBe(true)
    expect(isWordMeasuredLayout({ version: 1, revision: 'rev-1',
      sourceGeometryDigest: 'sha256:' + 'a'.repeat(64), fields: [],
      tocPages: [{ heading: 1, page: 1, displayNumber: '1', level: 12 }], chapters: [] })).toBe(false)
  })
})
