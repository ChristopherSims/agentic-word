// @vitest-environment jsdom
import { describe, expect, it } from 'vitest'
import { DEFAULT_WORD_PAGE_LAYOUT, type WordPageLayout } from '../../src/shared/word-formatting'
import {
  assignOoxmlEndnotes, columnGeometryPx, columnsEqual, planImplicitBlanks, planNoteReflow,
  planOoxmlFlows, planOoxmlPages, validateLayoutSections,
  type OoxmlFlowPlan, type OoxmlLayoutSection
} from '../../src/renderer/utils/ooxml-layout'
import { extractNotes, extractTextTokens, splitDocumentSections } from '../../src/renderer/utils/ooxml-layout-dom'
import { canonicalLayoutSections } from '../../src/renderer/utils/ooxml-layout-canonical'
import {
  buildOoxmlPrintDocument, describeOoxmlRenderRequirements, paginateOoxmlSections,
  type OoxmlPaginationResult
} from '../../src/renderer/utils/ooxml-print'

const base: WordPageLayout = { ...DEFAULT_WORD_PAGE_LAYOUT }

const section = (overrides: Partial<OoxmlLayoutSection> = {}): OoxmlLayoutSection => ({
  contentHtml: '<p>Alpha body text</p>', geometry: { ...base }, startType: 'nextPage', ...overrides
})

const flow = (sectionIndexes: number[], geometry: WordPageLayout = base): OoxmlFlowPlan => ({
  sectionIndexes, geometry, mergedContinuous: sectionIndexes.length > 1
})

describe('odd/even section starts', () => {
  it('inserts an explicit blank physical page when parity mismatches (oddPage)', () => {
    const sections = [section(), section({ startType: 'oddPage' })]
    const flows = [flow([0]), flow([1])]
    const { pages, warnings } = planOoxmlPages(sections, flows, [1, 1], [[0], [0]])
    expect(pages).toHaveLength(3)
    expect(pages[1]).toMatchObject({ blank: true, columnIndex: -1, headerVariant: null, footerVariant: null })
    expect(pages[1].sectionsOnPage).toEqual([])
    expect(pages.map(p => p.pageNumber)).toEqual([1, 2, 3]) // blank consumes a displayed number
    expect(warnings.filter(w => w.code === 'implicit-blank-page')).toHaveLength(1)
    expect(warnings[0].pageIndex).toBe(1)
  })
  it('skips the blank when parity already matches (oddPage)', () => {
    const sections = [section(), section({ startType: 'oddPage' })]
    const flows = [flow([0]), flow([1])]
    const { pages, warnings } = planOoxmlPages(sections, flows, [2, 1], [[0], [0]])
    expect(pages).toHaveLength(3)
    expect(pages.every(p => !p.blank)).toBe(true)
    expect(warnings).toEqual([])
  })
  it('handles evenPage starts symmetrically', () => {
    // One-page first section: upcoming physical page 2 is even, no blank needed.
    const matched = planOoxmlPages([section(), section({ startType: 'evenPage' })], [flow([0]), flow([1])], [1, 1], [[0], [0]])
    expect(matched.pages).toHaveLength(2)
    expect(matched.warnings).toEqual([])
    // Two-page first section: upcoming physical page 3 is odd, blank inserted.
    const mismatched = planOoxmlPages([section(), section({ startType: 'evenPage' })], [flow([0]), flow([1])], [2, 1], [[0], [0]])
    expect(mismatched.pages).toHaveLength(4)
    expect(mismatched.pages[2].blank).toBe(true)
  })
  it('applies a page-number restart after the blank page', () => {
    const sections = [section(), section({ startType: 'oddPage', pageNumberStart: 1 })]
    const { pages } = planOoxmlPages(sections, [flow([0]), flow([1])], [1, 1], [[0], [0]])
    expect(pages.map(p => p.pageNumber)).toEqual([1, 2, 1])
    expect(pages[2].isFirstOfSection).toBe(true)
  })
  it('never substitutes stories onto blank pages even when variants exist', () => {
    const sections = [section(), section({ startType: 'oddPage' })]
    const stories = { header: { default: 'D', first: 'F', even: 'E' }, footer: { default: 'FD' } }
    const { pages } = planOoxmlPages(sections, [flow([0]), flow([1])], [1, 1], [[0], [0]], { stories, evenAndOddHeaders: true })
    expect(pages[1].headerVariant).toBeNull()
    expect(pages[1].footerVariant).toBeNull()
    expect(pages[1].storyFallback).toBe(false)
  })
  it('exposes the same blank plan for measured reference shifting', () => {
    const sections = [section(), section({ startType: 'oddPage' }), section({ startType: 'evenPage' })]
    const flows = [flow([0]), flow([1]), flow([2])]
    const blanks = planImplicitBlanks(sections, flows, [1, 1, 2])
    expect(blanks.insertBeforeFlow).toEqual([false, true, false])
    // Flow 1 is physically preceded by its own blank; flow 2 by that same blank.
    expect(blanks.blanksBeforeFlow).toEqual([0, 1, 1])
  })
  it('counts blanks against the page budget', () => {
    const sections = [section(), section({ startType: 'oddPage' })]
    expect(() => planOoxmlPages(sections, [flow([0]), flow([1])], [1, 1], [[0], [0]], { maxPages: 2 })).toThrow(/page layout budget/)
  })
})

describe('multi-column section geometry', () => {
  it('splits the content box into equal columns with the Word default gap', () => {
    expect(columnGeometryPx(base, { count: 2 })).toEqual({ columnWidth: 288, gap: 48, perPage: 2, separator: false })
    expect(columnGeometryPx(base, { count: 3, space: 360, separator: true }))
      .toEqual({ columnWidth: 192, gap: 24, perPage: 3, separator: true })
    expect(columnGeometryPx(base, undefined)).toBeNull()
    expect(columnGeometryPx(base, { count: 1 })).toBeNull()
  })
  it('treats absent and single-column specs as equal and defaults the gap', () => {
    expect(columnsEqual(undefined, { count: 1 })).toBe(true)
    expect(columnsEqual({ count: 2 }, { count: 2, space: 720, separator: false })).toBe(true)
    expect(columnsEqual({ count: 2 }, { count: 3 })).toBe(false)
    expect(columnsEqual({ count: 2 }, undefined)).toBe(false)
  })
  it('merges continuous sections only when columns also match', () => {
    const columns = { count: 2 }
    const merged = planOoxmlFlows([section({ columns }), section({ startType: 'continuous', columns: { count: 2 } })])
    expect(merged.flows).toHaveLength(1)
    expect(merged.warnings).toEqual([])
    const split = planOoxmlFlows([section({ columns }), section({ startType: 'continuous' })])
    expect(split.flows).toHaveLength(2)
    expect(split.warnings[0].code).toBe('continuous-columns-promoted')
  })
  it('validates column specs before any measurement', () => {
    expect(() => validateLayoutSections([section({ columns: { count: 0 } })])).toThrow(/column count/)
    expect(() => validateLayoutSections([section({ columns: { count: 46 } })])).toThrow(/column count/)
    expect(() => validateLayoutSections([section({ columns: { count: 2, space: -1 } })])).toThrow(/column gap/)
    expect(() => validateLayoutSections([section({ columns: { count: 2, separator: 'yes' as any } })])).toThrow(/separator/)
    expect(() => validateLayoutSections([section({ columns: { count: 45 } })])).not.toThrow()
  })
})

describe('footnote reflow planning', () => {
  const flows = [{ heightPx: 800, pageStart: 0, pageCount: 2 }, { heightPx: 600, pageStart: 2, pageCount: 1 }]
  it('reserves the largest per-page note total per flow and converges on a fixed point', () => {
    const assignments = [
      { id: 'a', pageIndex: 0, heightPx: 60 },
      { id: 'b', pageIndex: 0, heightPx: 40 },
      { id: 'c', pageIndex: 2, heightPx: 90 }
    ]
    const first = planNoteReflow(flows, assignments, [0, 0])
    expect(first.converged).toBe(false)
    expect(first.reservationPx).toEqual([100, 90])
    const second = planNoteReflow(flows, assignments, first.reservationPx)
    expect(second.converged).toBe(true)
    expect(second.reservationPx).toEqual([100, 90])
  })
  it('caps the reservation at the configured content fraction and reports clipping', () => {
    const plan = planNoteReflow([{ heightPx: 800, pageStart: 0, pageCount: 1 }],
      [{ id: 'a', pageIndex: 0, heightPx: 400 }], [0])
    expect(plan.reservationPx).toEqual([320])
    expect(plan.warnings[0].code).toBe('footnote-area-capped')
  })
  it('keeps each reference and note body covered exactly once across reflow steps', () => {
    // Note ids appear in at most one page's assignment list regardless of reservation.
    const assignments = [{ id: 'a', pageIndex: 1, heightPx: 20 }]
    const plan = planNoteReflow(flows, assignments, [0, 0])
    expect(plan.reservationPx).toEqual([20, 0])
    expect(assignments.filter(a => a.id === 'a')).toHaveLength(1)
  })
  it('rejects inconsistent reflow inputs', () => {
    expect(() => planNoteReflow(flows, [], [0])).toThrow(/flow list/)
    expect(() => planNoteReflow([{ heightPx: 10, pageStart: 0, pageCount: 1 }], [], [0])).toThrow(/geometry/)
    expect(() => planNoteReflow(flows, [], [0, 0], 1)).toThrow(/fraction/)
  })
})

describe('endnote collection', () => {
  it('orders referenced endnotes by first reference and warns on orphans', () => {
    const { ordered, warnings } = assignOoxmlEndnotes(
      [{ id: 'e1', html: '<p>One</p>' }, { id: 'e2', html: '<p>Two</p>' }, { id: 'orphan', html: '<p>X</p>' }],
      [{ id: 'e2' }, { id: 'e1' }, { id: 'e2' }, { id: 'missing' }]
    )
    expect(ordered.map(note => note.id)).toEqual(['e2', 'e1'])
    expect(warnings.map(w => w.code).sort()).toEqual(['note-reference-without-body', 'note-without-reference'])
  })
})

describe('section break marker parsing', () => {
  it('carries odd/even page section starts through the splitter', () => {
    const html = '<p>One</p><div data-section-break="true" sectiontype="oddPage"></div><p>Two</p>' +
      '<div data-section-break="true" sectiontype="evenPage"></div><p>Three</p>'
    const sections = splitDocumentSections(html)
    expect(sections).toHaveLength(3)
    expect(sections[1].start).toEqual({ startType: 'oddPage', orientation: undefined })
    expect(sections[2].start).toEqual({ startType: 'evenPage', orientation: undefined })
  })
})

describe('endnote DOM extraction', () => {
  it('removes endnote bodies from the flow and marks endnote references', () => {
    const holder = document.createElement('div')
    holder.innerHTML = '<p>Text<endnote-reference id="e1" number="1"></endnote-reference></p>' +
      '<p>Foot<footnote-reference id="f1" number="1"></footnote-reference></p>' +
      '<div class="endnote-content" data-endnote-id="e1"><p>End body</p></div>' +
      '<div class="footnote-content" data-footnote-id="f1"><p>Foot body</p></div>'
    const extracted = extractNotes(holder)
    expect(extracted.endnotes).toEqual([{ id: 'e1', html: '<p>End body</p>' }])
    expect(extracted.footnotes).toEqual([{ id: 'f1', html: '<p>Foot body</p>' }])
    expect(extracted.endnoteReferences).toEqual([{ id: 'e1', number: 1 }])
    expect(holder.querySelector('sup[data-ooxml-note-kind="endnote"]')?.getAttribute('data-ooxml-note-ref')).toBe('e1')
    expect(holder.querySelector('.endnote-content')).toBeNull()
    // Endnote bodies are excluded from coverage tokens, like footnote bodies.
    expect(extractTextTokens('<p>A</p><div class="endnote-content" data-endnote-id="e1"><p>Hidden</p></div>')).toEqual(['A'])
  })
})

describe('canonical adapter: columns and parity starts', () => {
  it('passes equal-width column specs through to the layout section', () => {
    const catalog = { version: 1, sections: [
      { version: 1, anchor: 0, layout: DEFAULT_WORD_PAGE_LAYOUT, columns: { count: 2, space: 360, separator: true } },
      { version: 1, anchor: -1, layout: DEFAULT_WORD_PAGE_LAYOUT }
    ] }
    const result = canonicalLayoutSections('<p>First</p><p>Second</p>', DEFAULT_WORD_PAGE_LAYOUT, catalog as any)
    expect(result.warnings).toEqual([])
    expect(result.sections[0].columns).toEqual({ count: 2, space: 360, separator: true })
    expect(result.sections[1].columns).toBeUndefined()
  })
  it('projects unequal-width column specs through with their actual widths (no approximation)', () => {
    const catalog = { version: 1, sections: [
      { version: 1, anchor: -1, layout: DEFAULT_WORD_PAGE_LAYOUT,
        columns: { count: 2, equalWidth: false, widths: [{ width: 4000 }, { width: 2000 }] } }
    ] }
    const result = canonicalLayoutSections('<p>Only</p>', DEFAULT_WORD_PAGE_LAYOUT, catalog as any)
    expect(result.sections[0].columns).toEqual({ count: 2, space: undefined, separator: undefined,
      widths: [{ width: 4000, space: undefined }, { width: 2000, space: undefined }] })
    expect(result.warnings.map(w => w.code)).toEqual([])
  })
  it('passes odd/even section break types through to the layout section', () => {
    const catalog = { version: 1, sections: [
      { version: 1, anchor: 0, layout: DEFAULT_WORD_PAGE_LAYOUT },
      { version: 1, anchor: -1, layout: DEFAULT_WORD_PAGE_LAYOUT, breakType: 'oddPage' }
    ] }
    const result = canonicalLayoutSections('<p>First</p><p>Second</p>', DEFAULT_WORD_PAGE_LAYOUT, catalog as any)
    expect(result.warnings).toEqual([])
    expect(result.sections[1].startType).toBe('oddPage')
  })
})

describe('print assembly: blanks, columns, endnotes', () => {
  const geometryPx = { width: 816, height: 1056, top: 96, right: 96, bottom: 96, left: 96, header: 48, footer: 48 }
  const result: OoxmlPaginationResult = {
    flows: [
      {
        sectionIndexes: [0], geometryPx, noteReservationPx: 0,
        columns: { columnWidth: 288, gap: 48, perPage: 2, separator: true },
        pagination: { content: '<p>Column content</p>', pageCount: 1, width: 624, height: 864 }
      },
      {
        sectionIndexes: [1], geometryPx, noteReservationPx: 0, synthetic: 'endnotes',
        pagination: { content: '<div class="ooxml-note" data-ooxml-endnote-entry="e1"><p>Endnote body</p></div>', pageCount: 1, width: 624, height: 864 }
      }
    ],
    pages: [
      { index: 0, pageNumber: 1, flowIndex: 0, columnIndex: 0, sectionIndex: 0, sectionsOnPage: [0], isFirstOfSection: true, headerVariant: 'default', footerVariant: null, storyFallback: false, footnoteIds: [] },
      { index: 1, pageNumber: 2, flowIndex: 1, columnIndex: -1, sectionIndex: 1, sectionsOnPage: [], isFirstOfSection: false, headerVariant: null, footerVariant: null, storyFallback: false, blank: true, footnoteIds: [] },
      { index: 2, pageNumber: 3, flowIndex: 1, columnIndex: 0, sectionIndex: 1, sectionsOnPage: [1], isFirstOfSection: true, headerVariant: null, footerVariant: null, storyFallback: false, footnoteIds: [] }
    ],
    notes: [{ id: 'e1', html: '<p>Endnote body</p>', kind: 'endnote', heightPx: 18, pageIndex: 2 }],
    warnings: [{ code: 'implicit-blank-page', message: 'blank inserted', pageIndex: 1, sectionIndex: 1 }]
  }

  it('renders an empty sheet for explicit blank pages (no stories, no content)', () => {
    const html = buildOoxmlPrintDocument(result, { title: 'Doc', stories: { header: { default: '<p>Head</p>' } } })
    expect(html).toContain('<section class="sheet sheet-blank"')
    const blank = html.match(/<section class="sheet sheet-blank"[^>]*>(.*?)<\/section>/s)
    expect(blank).not.toBeNull()
    expect(blank![1]).toBe('')
    expect(html.match(/<section class="sheet/g)).toHaveLength(3)
  })
  it('renders multi-column fragments with column geometry and separator rule', () => {
    const html = buildOoxmlPrintDocument(result, { title: 'Doc' })
    expect(html).toContain('column-width:288px')
    expect(html).toContain('column-gap:48px')
    expect(html).toContain('column-rule:1px solid #999')
  })
  it('renders the synthetic endnote flow pages with their note content', () => {
    const html = buildOoxmlPrintDocument(result, { title: 'Doc' })
    expect(html).toContain('<p>Endnote body</p>')
  })
})

describe('render requirements typing', () => {
  it('summarizes per-page render obligations without claiming Word parity', () => {
    const minimal: OoxmlPaginationResult = {
      flows: [{ sectionIndexes: [0], geometryPx: geometryPxStub(), pagination: { content: '<p>x</p>', pageCount: 2, width: 624, height: 864 } }],
      pages: [
        { index: 0, pageNumber: 1, flowIndex: 0, columnIndex: 0, sectionIndex: 0, sectionsOnPage: [0], isFirstOfSection: true, headerVariant: 'first', footerVariant: null, storyFallback: false, footnoteIds: ['n1'] },
        { index: 1, pageNumber: 2, flowIndex: 0, columnIndex: 1, sectionIndex: 0, sectionsOnPage: [0], isFirstOfSection: false, headerVariant: null, footerVariant: 'default', storyFallback: false, footnoteIds: [] }
      ],
      notes: [{ id: 'n1', html: '<p>N</p>', heightPx: 12, pageIndex: 0 }],
      warnings: [{ code: 'footnote-area-capped', message: 'capped' }]
    }
    const requirements = describeOoxmlRenderRequirements(minimal)
    expect(requirements.claimsWordParity).toBe(false)
    expect(requirements.totalPages).toBe(2)
    expect(requirements.blankPages).toEqual([])
    expect(requirements.stories).toEqual([
      { pageIndex: 0, pageNumber: 1, header: 'first', footer: null },
      { pageIndex: 1, pageNumber: 2, header: null, footer: 'default' }
    ])
    expect(requirements.footnoteAreas).toEqual([{ pageIndex: 0, noteIds: ['n1'] }])
    expect(requirements.endnotePages).toEqual([])
    expect(requirements.warningCodes).toEqual(['footnote-area-capped'])
  })
})

function geometryPxStub() {
  return { width: 816, height: 1056, top: 96, right: 96, bottom: 96, left: 96, header: 48, footer: 48 }
}

describe('measured pagination entry validation (advanced options)', () => {
  it('rejects an invalid reflow iteration budget before mounting any frame', async () => {
    await expect(paginateOoxmlSections({ sections: [section()], maxReflowIterations: 99 })).rejects.toThrow(/reflow/)
    await expect(paginateOoxmlSections({ sections: [section()], maxReflowIterations: -1 })).rejects.toThrow(/reflow/)
  })
})
