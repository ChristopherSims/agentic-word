// @vitest-environment jsdom
import { describe, expect, it } from 'vitest'
import { DEFAULT_WORD_PAGE_LAYOUT } from '../../src/shared/word-formatting'
import type { OoxmlPaginationResult } from '../../src/renderer/utils/ooxml-print'
import type { OoxmlLayoutSection } from '../../src/renderer/utils/ooxml-layout'
import {
  buildMeasuredAnchorIndex, createMeasurementEnvelope, digestAnchorIndex,
  findUnplacedAnchors, isTrustedMeasurement, pageFragments
} from '../../src/renderer/utils/ooxml-measured-anchor-index'

const geometry = { ...DEFAULT_WORD_PAGE_LAYOUT }

const section = (contentHtml: string, overrides: Partial<OoxmlLayoutSection> = {}): OoxmlLayoutSection =>
  ({ contentHtml, geometry, startType: 'nextPage', ...overrides })

/** Synthetic but shape-accurate measured result: two packed pages. */
const makeResult = (overrides: Partial<OoxmlPaginationResult> = {}): OoxmlPaginationResult => ({
  pages: [
    {
      index: 0, pageNumber: 1, flowIndex: 0, columnIndex: 0, sectionIndex: 0,
      sectionsOnPage: [0], isFirstOfSection: true, headerVariant: null, footerVariant: null,
      storyFallback: false, footnoteIds: []
    },
    {
      index: 1, pageNumber: 2, flowIndex: 0, columnIndex: 1, sectionIndex: 0,
      sectionsOnPage: [0], isFirstOfSection: false, headerVariant: null, footerVariant: null,
      storyFallback: false, footnoteIds: []
    }
  ],
  flows: [{
    sectionIndexes: [0],
    geometryPx: { width: 816, height: 1056, top: 96, right: 96, bottom: 96, left: 96, header: 48, footer: 48 },
    packed: true,
    pagination: {
      content: '', pageCount: 2, width: 624, height: 864,
      pages: [
        '<h1 id="intro">Chapter One Token</h1><p>Body alpha</p><p><span data-bookmark="bmStart"></span>marked</p>',
        '<h2>Section Two Token</h2><p>Body beta <a name="namedRef"></a>tail</p>'
      ]
    }
  }],
  notes: [],
  warnings: [],
  ...overrides
})

describe('measured anchor index', () => {
  it('preserves word boundaries across source line breaks in heading evidence', () => {
    const html = '<h1 id="break">Intro\tA<br/>B</h1>'
    const result = makeResult()
    result.flows[0].pagination.pages = [html, '']
    expect(buildMeasuredAnchorIndex(result, { sections: [section(html)] }).anchors[0].textPreview).toBe('Intro A B')
    expect(result.flows[0].pagination.pages[0]).toBe(html)
  })
  it('measures native styled paragraphs as headings without changing their visual tag', () => {
    const first = '<p id="native-heading-1" data-word-measured-heading="1" data-word-style="Heading1">Native title</p>'
    const second = '<p id="native-heading-9" data-word-measured-heading="9" data-word-style="Heading9">Native deep title</p>'
    const result = makeResult()
    result.flows[0].pagination.pages = [first, second]
    const sections = [section(first + second)]
    const index = buildMeasuredAnchorIndex(result, { sections })
    expect(index.anchors.map(anchor => [anchor.kind, anchor.level, anchor.pageNumber]))
      .toEqual([['heading', 1, 1], ['heading', 9, 2]])
    expect(findUnplacedAnchors(index, { sections })).toEqual([])
  })
  it('pins headings, bookmarks and named anchors to exact pages and fragments', () => {
    const sections = [section('<h1 id="intro">Chapter One Token</h1><p>Body alpha</p><p><span data-bookmark="bmStart"></span>marked</p><h2>Section Two Token</h2><p>Body beta <a name="namedRef"></a>tail</p>')]
    const index = buildMeasuredAnchorIndex(makeResult(), { sections })
    expect(index.pageCount).toBe(2)
    expect(index.duplicateAnchors).toEqual([])
    const byId = new Map(index.anchors.map(anchor => [anchor.anchorId, anchor]))
    expect(byId.get('intro')).toMatchObject({ kind: 'heading', level: 1, pageIndex: 0, pageNumber: 1, sectionIndex: 0 })
    expect(byId.get('bmStart')).toMatchObject({ kind: 'bookmark', pageIndex: 0 })
    expect(byId.get('namedRef')).toMatchObject({ kind: 'named-anchor', pageIndex: 1, pageNumber: 2 })
    // Unnamed headings get per-fragment ordinals (the named h1 above used its id).
    const h2 = index.anchors.find(anchor => anchor.kind === 'heading' && anchor.level === 2)
    expect(h2?.anchorId).toBe('heading:1')
    expect(h2?.pageIndex).toBe(1)
    // Exact measured fragment is carried for audit.
    expect(byId.get('namedRef')?.fragmentHtml).toContain('Section Two Token')
    // Page records pin both source twips and measured px geometry.
    expect(index.pages[0].geometryTwips).toEqual(geometry)
    expect(index.pages[0].geometryPx).toMatchObject({ width: 816, height: 1056 })
  })

  it('carries formatted display numbers for TOC labels', () => {
    const result = makeResult()
    result.pages[1].displayNumber = 'iv'
    const index = buildMeasuredAnchorIndex(result, { sections: [section('<p>x</p>')] })
    expect(index.pages[1].displayNumber).toBe('iv')
    const anchor = index.anchors.find(record => record.pageIndex === 1)
    expect(anchor?.displayNumber).toBe('iv')
  })

  it('skips repeated derived header copies instead of double-counting anchors', () => {
    const result = makeResult()
    result.flows[0].pagination.pages![1] =
      '<table><thead data-ooxml-repeat-header="true"><tr><th id="hdr">H</th></tr></thead><tbody><tr><td>tail</td></tr></tbody></table>'
    const index = buildMeasuredAnchorIndex(result, { sections: [section('<p>x</p>')] })
    expect(index.anchors.some(anchor => anchor.anchorId === 'hdr')).toBe(false)
  })

  it('reports anchors that appear in two measured fragments', () => {
    const result = makeResult()
    result.flows[0].pagination.pages![1] = '<p id="intro">copy</p><p>tail</p>'
    const index = buildMeasuredAnchorIndex(result, { sections: [section('<p>x</p>')] })
    expect(index.duplicateAnchors).toEqual(['intro'])
    expect(index.anchors.filter(anchor => anchor.anchorId === 'intro')).toHaveLength(1)
  })

  it('reports authored anchors the measured pages never placed', () => {
    const sections = [section('<h1 id="intro">T</h1><p><span data-bookmark="lost"></span>x</p>')]
    const result = makeResult()
    result.flows[0].pagination.pages = ['<h1 id="intro">T</h1>', '<p>tail</p>']
    const index = buildMeasuredAnchorIndex(result, { sections })
    expect(findUnplacedAnchors(index, { sections })).toEqual(['lost'])
  })

  it('continues unnamed heading ordinals across packed fragments', () => {
    const pages = ['<h2>Shared Title</h2><p>first body</p>', '<h2>Shared Title</h2><p>second body</p>']
    const sections = [
      section('<h2>Shared Title</h2><p>first body</p>'),
      section('<h2>Shared Title</h2><p>second body</p>')
    ]
    const result = makeResult()
    result.flows[0].pagination.pages = [...pages]
    const index = buildMeasuredAnchorIndex(result, { sections })
    // Repeated heading TEXT is not a duplicate: each fragment continues the
    // authored sequence instead of restarting it at heading:1.
    expect(index.anchors.map(anchor => [anchor.anchorId, anchor.pageIndex]))
      .toEqual([['heading:1', 0], ['heading:2', 1]])
    expect(index.duplicateAnchors).toEqual([])
    expect(findUnplacedAnchors(index, { sections })).toEqual([])
  })

  it('keeps explicit ids stable and unnamed ordinals independent of them', () => {
    const first = '<h1 id="intro">Named</h1><h2>First unnamed</h2>'
    const second = '<h2 id="section-two">Named two</h2><h3>Second unnamed</h3>'
    const sections = [section(first), section(second)]
    const result = makeResult()
    result.flows[0].pagination.pages = [first, second]
    const index = buildMeasuredAnchorIndex(result, { sections })
    expect(index.anchors.map(anchor => [anchor.anchorId, anchor.pageIndex]))
      .toEqual([['intro', 0], ['heading:1', 0], ['section-two', 1], ['heading:2', 1]])
    expect(index.duplicateAnchors).toEqual([])
    expect(findUnplacedAnchors(index, { sections })).toEqual([])
  })

  it('still reports an explicit id that appears in two fragments', () => {
    const result = makeResult()
    result.flows[0].pagination.pages = ['<h2 id="intro">A</h2><p>x</p>', '<h2 id="intro">A</h2><p>y</p>']
    const index = buildMeasuredAnchorIndex(result, { sections: [section('<p>x</p>')] })
    expect(index.duplicateAnchors).toEqual(['intro'])
    expect(index.anchors.filter(anchor => anchor.anchorId === 'intro')).toHaveLength(1)
  })

  it('resolves pages of the synthetic trailing endnote flow through the flow', () => {
    const result = makeResult()
    result.pages.push({
      index: 2, pageNumber: 3, flowIndex: 1, columnIndex: 0, sectionIndex: 5,
      sectionsOnPage: [], isFirstOfSection: false, headerVariant: null, footerVariant: null,
      storyFallback: false, footnoteIds: []
    } as any)
    result.flows.push({
      sectionIndexes: [], synthetic: 'endnotes',
      geometryPx: { width: 816, height: 1056, top: 96, right: 96, bottom: 96, left: 96 },
      packed: true,
      pagination: { content: '', pageCount: 1, width: 624, height: 864, pages: ['<p id="endnoteFlow">Endnote body</p>'] }
    } as any)
    const index = buildMeasuredAnchorIndex(makeResult(), { sections: [section('<p>x</p>')] })
    expect(() => buildMeasuredAnchorIndex(result, { sections: [section('<p>x</p>')] })).not.toThrow()
    const resolved = buildMeasuredAnchorIndex(result, { sections: [section('<p>x</p>')] })
    expect(resolved.pages[2].geometryTwips).toEqual(geometry)
    expect(resolved.anchors.find(anchor => anchor.anchorId === 'endnoteFlow')?.pageIndex).toBe(2)
    expect(index.anchors.some(anchor => anchor.anchorId === 'endnoteFlow')).toBe(false)
  })

  it('leaves unpacked-flow anchors unpinned without measured positions, and pins them with', () => {
    const unpacked = makeResult()
    unpacked.flows[0].packed = false
    unpacked.flows[0].pagination = {
      content: '<h1 id="intro">Chapter One Token</h1><p>Body alpha</p><h2 id="secTwo">Later Token</h2>',
      pageCount: 2, width: 624, height: 864
    }
    const sections = [section('<h1 id="intro">Chapter One Token</h1><p>Body alpha</p><h2 id="secTwo">Later Token</h2>')]
    const unpinned = buildMeasuredAnchorIndex(unpacked, { sections })
    expect(unpinned.unmeasuredAnchors).toBe(2)
    expect(unpinned.anchors.every(anchor => anchor.pageIndex === null)).toBe(true)
    expect(isTrustedMeasurement(createMeasurementEnvelope(unpinned, { producer: 'isolated-renderer', runId: 'r', deterministic: true }))).toBe(false)
    const pinned = buildMeasuredAnchorIndex(unpacked, {
      sections,
      positions: [
        { anchorId: 'intro', pageIndex: 0, xPx: 0, yPx: 4 },
        { anchorId: 'secTwo', pageIndex: 1, xPx: 12, yPx: 8 }
      ]
    })
    expect(pinned.unmeasuredAnchors).toBe(0)
    expect(pinned.anchors.find(anchor => anchor.anchorId === 'secTwo')).toMatchObject({ pageIndex: 1, pageNumber: 2, xPx: 12, yPx: 8 })
    expect(isTrustedMeasurement(createMeasurementEnvelope(pinned, { producer: 'isolated-renderer', runId: 'r', deterministic: true }))).toBe(true)
  })

  it('never treats note machinery ids as authored anchors', () => {
    const html = '<p>Body <footnote-reference id="f1" number="1"></footnote-reference></p>' +
      '<div class="footnote-content" data-footnote-id="f1"><p id="noteBody">Note text</p></div>'
    const packed = makeResult()
    packed.flows[0].pagination.pages = ['<p>Body <span data-ooxml-note-ref="f1">1</span></p>', '<p>tail</p>']
    const sections = [section(html)]
    const index = buildMeasuredAnchorIndex(packed, { sections })
    expect(findUnplacedAnchors(index, { sections })).toEqual([])
    expect(index.anchors.some(anchor => anchor.anchorId === 'f1')).toBe(false)
  })

  it('exposes per-page fragments including blanks and column slots', () => {
    const result = makeResult()
    result.pages.splice(1, 0, {
      index: 1, pageNumber: 2, flowIndex: 0, columnIndex: -1, sectionIndex: 0,
      sectionsOnPage: [], isFirstOfSection: false, headerVariant: null, footerVariant: null,
      storyFallback: false, footnoteIds: [], blank: true
    })
    result.pages[2].index = 2
    expect(pageFragments(result, 1)).toEqual([])
    expect(pageFragments(result, 0)[0]).toContain('Chapter One Token')
    expect(pageFragments(result, 2)[0]).toContain('Section Two Token')
  })
})

describe('trusted measurement envelope', () => {
  const index = buildMeasuredAnchorIndex(makeResult(), { sections: [section('<p>x</p>')] })

  it('trusts only deterministic isolated-renderer envelopes without fatal warnings', () => {
    const envelope = createMeasurementEnvelope(index, { producer: 'isolated-renderer', runId: 'run-1', deterministic: true })
    expect(isTrustedMeasurement(envelope)).toBe(true)
  })

  it('never trusts workspace-renderer submissions by themselves', () => {
    const envelope = createMeasurementEnvelope(index, { producer: 'workspace-renderer', runId: 'run-2', deterministic: true })
    expect(isTrustedMeasurement(envelope)).toBe(false)
  })

  it('rejects non-deterministic, tampered or warned envelopes', () => {
    expect(isTrustedMeasurement(createMeasurementEnvelope(index, { producer: 'isolated-renderer', runId: 'r', deterministic: false }))).toBe(false)
    const warned = createMeasurementEnvelope(
      { ...index, warningCodes: ['note-clipped'] },
      { producer: 'isolated-renderer', runId: 'r', deterministic: true })
    expect(warned.fatalWarnings).toEqual(['note-clipped'])
    expect(isTrustedMeasurement(warned)).toBe(false)
    const informational = createMeasurementEnvelope(
      { ...index, warningCodes: ['implicit-blank-page'] },
      { producer: 'isolated-renderer', runId: 'r', deterministic: true })
    expect(isTrustedMeasurement(informational)).toBe(true)
    const tampered = createMeasurementEnvelope(index, { producer: 'isolated-renderer', runId: 'r', deterministic: true })
    tampered.index.anchors[0].pageNumber = 99
    expect(isTrustedMeasurement(tampered)).toBe(false)
    expect(isTrustedMeasurement(null)).toBe(false)
    expect(isTrustedMeasurement({ kind: 'ooxml-measured-anchor-index' })).toBe(false)
  })

  it('produces a stable digest of page numbers and anchor placements', () => {
    const a = buildMeasuredAnchorIndex(makeResult(), { sections: [section('<p>x</p>')] })
    const b = buildMeasuredAnchorIndex(makeResult(), { sections: [section('<p>x</p>')] })
    expect(digestAnchorIndex(a)).toBe(digestAnchorIndex(b))
    b.pages[1].pageNumber = 7
    expect(digestAnchorIndex(a)).not.toBe(digestAnchorIndex(b))
  })

  it('requires a run id', () => {
    expect(() => createMeasurementEnvelope(index, { producer: 'isolated-renderer', runId: '', deterministic: true })).toThrow(/run id/)
  })
})
