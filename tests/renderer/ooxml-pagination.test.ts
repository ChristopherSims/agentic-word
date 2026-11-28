// @vitest-environment jsdom
import { describe, it, expect } from 'vitest'
import { DEFAULT_WORD_PAGE_LAYOUT, type WordPageLayout } from '../../src/shared/word-formatting'
import {
  assignOoxmlNotes, contentBoxPx, geometriesEqual, geometryToPx, planNoteAreas, planOoxmlFlows,
  planOoxmlPages, resolveEffectiveStorySlots, selectStoryVariant, twipsToPx, validateLayoutSections,
  type OoxmlLayoutSection, type OoxmlFlowPlan
} from '../../src/renderer/utils/ooxml-layout'
import {
  deriveLayoutSections, extractFootnotes, extractTextTokens, promoteTableHeaderRows,
  splitDocumentSections, stripRemoteLayoutContent
} from '../../src/renderer/utils/ooxml-layout-dom'
import { buildOoxmlPrintDocument, paginateOoxmlSections, type OoxmlPaginationResult } from '../../src/renderer/utils/ooxml-print'
import {
  assertPrintDocumentBudget, compareTokenStreams, repeatableStoryTokens,
  validateExtractedPrintOutput, validateFragmentCoverage, PRINT_DOCUMENT_BUDGET_BYTES
} from '../../src/renderer/utils/ooxml-print-validation'

const base: WordPageLayout = { ...DEFAULT_WORD_PAGE_LAYOUT }
const landscape: WordPageLayout = { ...base, width: base.height, height: base.width }

const section = (overrides: Partial<OoxmlLayoutSection> = {}): OoxmlLayoutSection => ({
  contentHtml: '<p>Alpha body text</p>', geometry: { ...base }, startType: 'nextPage', ...overrides
})

const flow = (sectionIndexes: number[], geometry: WordPageLayout = base): OoxmlFlowPlan => ({
  sectionIndexes, geometry, mergedContinuous: sectionIndexes.length > 1
})

describe('layout input validation', () => {
  it('rejects empty and oversized section lists before any DOM work', () => {
    expect(() => validateLayoutSections([])).toThrow(/At least one/)
    expect(() => validateLayoutSections([section(), { ...section(), geometry: { ...base, width: 1 } } as any])).toThrow(/geometry/)
    expect(() => validateLayoutSections([section({ contentHtml: 'x'.repeat(2 * 1024 * 1024 + 1) })])).toThrow(/budget/)
    expect(() => validateLayoutSections(Array.from({ length: 65 }, () => section()))).toThrow(/64-section/)
    expect(() => validateLayoutSections([section(), section({ startType: 'odd' as any })])).toThrow(/break type/)
    expect(() => validateLayoutSections([section(), section({ pageNumberStart: 40000 })])).toThrow(/page number/)
    // Word's front-matter convention: an explicit restart at 0 is legal.
    expect(() => validateLayoutSections([section(), section({ pageNumberStart: 0 })])).not.toThrow()
  })
  it('converts twips to CSS pixels at 96 DPI like the existing preview', () => {
    expect(twipsToPx(12240)).toBe(816)
    expect(geometryToPx(base).left).toBe(96)
    expect(contentBoxPx(base)).toEqual({ width: 624, height: 864 })
    expect(geometriesEqual(base, { ...base })).toBe(true)
    expect(geometriesEqual(base, landscape)).toBe(false)
  })
})

describe('flow planning', () => {
  it('keeps next-page sections in separate flows', () => {
    const { flows, warnings } = planOoxmlFlows([section(), section()])
    expect(flows.map(f => f.sectionIndexes)).toEqual([[0], [1]])
    expect(warnings).toEqual([])
  })
  it('merges continuous sections with identical geometry', () => {
    const { flows, warnings } = planOoxmlFlows([section(), section({ startType: 'continuous' })])
    expect(flows).toHaveLength(1)
    expect(flows[0].sectionIndexes).toEqual([0, 1])
    expect(flows[0].mergedContinuous).toBe(true)
    expect(warnings).toEqual([])
  })
  it('promotes continuous sections with changed geometry to a new page with a warning', () => {
    const { flows, warnings } = planOoxmlFlows([section(), section({ startType: 'continuous', geometry: { ...landscape } })])
    expect(flows).toHaveLength(2)
    expect(warnings).toHaveLength(1)
    expect(warnings[0].code).toBe('continuous-geometry-promoted')
    expect(warnings[0].sectionIndex).toBe(1)
  })
  it('does not merge across a next-page break even with equal geometry', () => {
    const { flows } = planOoxmlFlows([section(), section({ startType: 'continuous' }), section()])
    expect(flows.map(f => f.sectionIndexes)).toEqual([[0, 1], [2]])
  })
})

describe('story variant selection', () => {
  const stories = { default: '<p>D</p>', first: '<p>F</p>', even: '<p>E</p>' }
  it('prefers first on the title page of a section', () => {
    expect(selectStoryVariant({ kind: 'header', available: stories, isFirstOfSection: true, titlePage: true, pageNumber: 1, evenAndOddHeaders: false }))
      .toEqual({ variant: 'first', fellBack: false })
  })
  it('selects even by displayed page number parity', () => {
    expect(selectStoryVariant({ kind: 'footer', available: stories, isFirstOfSection: false, titlePage: false, pageNumber: 4, evenAndOddHeaders: true }).variant).toBe('even')
    expect(selectStoryVariant({ kind: 'footer', available: stories, isFirstOfSection: false, titlePage: false, pageNumber: 5, evenAndOddHeaders: true }).variant).toBe('default')
  })
  it('selects blank (never default) when titlePg has no effective first slot', () => {
    const result = selectStoryVariant({ kind: 'header', available: { default: '<p>D</p>' }, isFirstOfSection: true, titlePage: true, pageNumber: 1, evenAndOddHeaders: false })
    expect(result).toEqual({ variant: null, fellBack: false })
  })
  it('selects blank (never default) when even/odd mode has no effective even slot', () => {
    const result = selectStoryVariant({ kind: 'footer', available: { default: '<p>D</p>' }, isFirstOfSection: false, titlePage: false, pageNumber: 2, evenAndOddHeaders: true })
    expect(result).toEqual({ variant: null, fellBack: false })
  })
  it('selects the default story on a normal odd page', () => {
    const result = selectStoryVariant({ kind: 'header', available: stories, isFirstOfSection: false, titlePage: false, pageNumber: 3, evenAndOddHeaders: true })
    expect(result).toEqual({ variant: 'default', fellBack: false })
  })
  it('gives the title-page first variant precedence over even parity', () => {
    // A restarted first page with an even displayed number still uses first.
    const result = selectStoryVariant({ kind: 'header', available: stories, isFirstOfSection: true, titlePage: true, pageNumber: 4, evenAndOddHeaders: true })
    expect(result).toEqual({ variant: 'first', fellBack: false })
  })
  it('returns null when no usable variant exists', () => {
    expect(selectStoryVariant({ kind: 'header', available: undefined, isFirstOfSection: false, titlePage: false, pageNumber: 1, evenAndOddHeaders: false }).variant).toBeNull()
  })
})

describe('page planning', () => {
  it('derives per-section geometry and restarts displayed page numbers', () => {
    const sections = [section(), section({ geometry: { ...landscape }, pageNumberStart: 1 })]
    const flows = [flow([0]), flow([1], landscape)]
    const { pages, warnings } = planOoxmlPages(sections, flows, [2, 1], [[0], [0]])
    expect(warnings).toEqual([])
    expect(pages).toHaveLength(3)
    expect(pages.map(p => p.pageNumber)).toEqual([1, 2, 1])
    expect(pages[2].sectionIndex).toBe(1)
    expect(pages[2].isFirstOfSection).toBe(true)
    expect(pages[1].isFirstOfSection).toBe(false)
  })
  it('assigns first/even/default stories across a merged continuous boundary', () => {
    const sections = [section({ titlePage: true }), section({ startType: 'continuous' })]
    const flows = [flow([0, 1])]
    const stories = { header: { default: 'D', first: 'F', even: 'E' } }
    const { pages, warnings } = planOoxmlPages(sections, flows, [3], [[0, 2]], { evenAndOddHeaders: true, stories })
    expect(pages.map(p => p.headerVariant)).toEqual(['first', 'even', 'default'])
    expect(pages[2].sectionsOnPage).toEqual([0, 1])
    expect(pages[2].sectionIndex).toBe(1) // lastOnPage default
    expect(warnings.some(w => w.code === 'mixed-section-page')).toBe(true)
  })
  it('supports the firstOnPage story rule for boundary pages', () => {
    const sections = [section(), section({ startType: 'continuous', titlePage: true })]
    const flows = [flow([0, 1])]
    const stories = { footer: { default: 'D', first: 'F' } }
    const { pages } = planOoxmlPages(sections, flows, [2], [[0, 1]], { stories, storySectionRule: 'firstOnPage' })
    expect(pages[1].sectionIndex).toBe(0)
    expect(pages[1].footerVariant).toBe('default')
  })
  it('does not repeat the governing section title page or restart at a later continuous boundary', () => {
    const sections = [section({ titlePage: true, pageNumberStart: 4 }),
      section({ startType: 'continuous' })]
    const { pages } = planOoxmlPages(sections, [flow([0, 1])], [3], [[0, 2]], {
      storySectionRule: 'firstOnPage', evenAndOddHeaders: true,
      stories: { header: { default: 'D', first: 'F', even: 'E' }, footer: { first: 'FF', even: 'FE' } }
    })
    expect(pages.map(page => page.pageNumber)).toEqual([4, 5, 6])
    expect(pages[2]).toMatchObject({ sectionIndex: 0, isFirstOfSection: false,
      headerVariant: 'even', footerVariant: 'even', sectionsOnPage: [0, 1] })
  })
  it.each(['firstOnPage', 'lastOnPage'] as const)('retains every same-page section with the %s policy', storySectionRule => {
    const sections = [section(), section({ startType: 'continuous' }), section({ startType: 'continuous', titlePage: true })]
    const { pages } = planOoxmlPages(sections, [flow([0, 1, 2])], [3], [[0, 1, 1]], {
      storySectionRule, sectionStories: [
        { header: { default: 'D0', first: 'F0' } },
        { header: { default: 'D1', first: 'F1' } },
        { header: { default: 'D2', first: 'F2' } }
      ]
    })
    expect(pages[1].sectionsOnPage).toEqual([0, 1, 2])
    expect(pages[1]).toMatchObject(storySectionRule === 'firstOnPage'
      ? { sectionIndex: 0, isFirstOfSection: false, headerVariant: 'default' }
      : { sectionIndex: 2, isFirstOfSection: true, headerVariant: 'first' })
    expect(pages[2].sectionsOnPage).toEqual([2])
  })
  it.each(['firstOnPage', 'lastOnPage'] as const)('keeps all sections that start on the first page with the %s policy', storySectionRule => {
    const sections = [section({ titlePage: true }), section({ startType: 'continuous' }),
      section({ startType: 'continuous', titlePage: true })]
    const { pages } = planOoxmlPages(sections, [flow([0, 1, 2])], [1], [[0, 0, 0]], {
      storySectionRule, stories: { header: { default: 'D', first: 'F' } }
    })
    expect(pages[0]).toMatchObject({ sectionsOnPage: [0, 1, 2], isFirstOfSection: true,
      sectionIndex: storySectionRule === 'firstOnPage' ? 0 : 2, headerVariant: 'first' })
  })
  it('leaves the title-page story blank (not default) when only default is authored', () => {
    const sections = [section({ titlePage: true })]
    const { pages, warnings } = planOoxmlPages(sections, [flow([0])], [1], [[0]], { stories: { header: { default: 'D' } } })
    expect(pages[0].headerVariant).toBeNull()
    expect(pages[0].storyFallback).toBe(false)
    expect(warnings.some(w => w.code === 'story-variant-fallback')).toBe(false)
  })
  it('applies even/odd parity to restarted page numbers', () => {
    const sections = [section(), section({ pageNumberStart: 4 })]
    const flows = [flow([0]), flow([1])]
    const stories = { footer: { default: 'D', even: 'E' } }
    const { pages } = planOoxmlPages(sections, flows, [1, 2], [[0], [0]], { evenAndOddHeaders: true, stories })
    expect(pages.map(p => p.pageNumber)).toEqual([1, 4, 5])
    expect(pages.map(p => p.footerVariant)).toEqual(['default', 'even', 'default'])
  })
  it('inherits the same variant from an earlier section via effective slots', () => {
    const authored = [
      { header: { default: 'D1', first: 'F1' }, footer: { default: 'FD1' } },
      undefined, // section 2 authors nothing: fully linked to previous
      { footer: { default: 'FD3' } } // section 3 overrides only the default footer
    ]
    const sections = [section({ titlePage: true }), section({ titlePage: true }), section()]
    const slots = resolveEffectiveStorySlots(sections, authored)
    expect(slots[1]).toEqual({ header: { default: 'D1', first: 'F1' }, footer: { default: 'FD1' } })
    expect(slots[2]).toEqual({ header: { default: 'D1', first: 'F1' }, footer: { default: 'FD3' } })
    const flows = [flow([0]), flow([1]), flow([2])]
    const { pages, warnings } = planOoxmlPages(sections, flows, [1, 1, 1], [[0], [0], [0]], { sectionStories: slots })
    expect(warnings).toEqual([])
    // Inherited first-page header on section 2; inherited default header on 3.
    expect(pages.map(p => p.headerVariant)).toEqual(['first', 'first', 'default'])
    // Title pages have no effective first footer slot: blank, never default.
    expect(pages.map(p => p.footerVariant)).toEqual([null, null, 'default'])
  })
  it('keeps blank first/even slots blank when no earlier section defines them', () => {
    const sections = [section({ titlePage: true }), section({ titlePage: true })]
    const slots = resolveEffectiveStorySlots(sections, [{ header: { default: 'D' } }, undefined])
    expect(slots[1]).toEqual({ header: { default: 'D' } })
    const { pages } = planOoxmlPages(sections, [flow([0]), flow([1])], [1, 1], [[0], [0]], { sectionStories: slots })
    expect(pages.map(p => p.headerVariant)).toEqual([null, null])
  })
  it('enforces the page budget and consistent measurements', () => {
    expect(() => planOoxmlPages([section()], [flow([0])], [3], [[0]], { maxPages: 2 })).toThrow(/page layout budget/)
    expect(() => planOoxmlPages([section()], [flow([0])], [2], [[1]])).toThrow(/inconsistent/)
  })
})

describe('note placement', () => {
  it('assigns notes to the page of their reference and warns on orphans', () => {
    const { assignments, warnings } = assignOoxmlNotes(
      [{ id: 'a', html: '<p>Note A</p>' }, { id: 'b', html: '<p>Note B</p>' }, { id: 'orphan', html: '<p>X</p>' }],
      [{ id: 'b', pageIndex: 2 }, { id: 'a', pageIndex: 0 }, { id: 'missing', pageIndex: 1 }],
      { a: 20, b: 30 }
    )
    expect(assignments).toEqual([
      { id: 'a', pageIndex: 0, heightPx: 20 },
      { id: 'b', pageIndex: 2, heightPx: 30 }
    ])
    expect(warnings.map(w => w.code).sort()).toEqual(['note-reference-without-body', 'note-without-reference'])
  })
  it('warns when a page note area exceeds the reserved fraction', () => {
    const { totals, warnings } = planNoteAreas([{ id: 'a', pageIndex: 0, heightPx: 300 }], 800, 0.4)
    expect(totals.get(0)).toBe(300)
    expect(warnings).toEqual([])
    const overflow = planNoteAreas([{ id: 'a', pageIndex: 0, heightPx: 321 }], 800, 0.4)
    expect(overflow.warnings[0].code).toBe('footnote-area-overflow')
  })
})

describe('section HTML splitting', () => {
  it('returns a single section without markers', () => {
    expect(splitDocumentSections('<p>Only</p>')).toEqual([{ html: '<p>Only</p>', start: null }])
  })
  it('splits at section-break markers and carries their attributes to the next section', () => {
    const html = '<p>One</p><div data-section-break="true" sectiontype="continuous" orientation="landscape">x</div><p>Two</p>' +
      '<div data-section-break="true" sectiontype="nextPage" orientation="portrait"></div><p>Three</p>'
    const sections = splitDocumentSections(html)
    expect(sections).toHaveLength(3)
    expect(sections[0].start).toBeNull()
    expect(sections[1]).toEqual({ html: '<p>Two</p>', start: { startType: 'continuous', orientation: 'landscape' } })
    expect(sections[2]).toEqual({ html: '<p>Three</p>', start: { startType: 'nextPage', orientation: 'portrait' } })
  })
  it('derives layout sections with swapped landscape geometry', () => {
    const html = '<p>One</p><div data-section-break="true" sectiontype="nextPage" orientation="landscape"></div><p>Two</p>'
    const sections = deriveLayoutSections(html, base)
    expect(sections).toHaveLength(2)
    expect(sections[0].geometry.width).toBe(base.width)
    expect(sections[1].geometry.width).toBe(base.height)
    expect(sections[1].geometry.height).toBe(base.width)
  })
})

describe('table header promotion', () => {
  it('promotes a leading all-th row into thead for repeated fragmentation headers', () => {
    const holder = document.createElement('div')
    holder.innerHTML = '<table><tbody><tr><th>H1</th><th>H2</th></tr><tr><td>a</td><td>b</td></tr></tbody></table>'
    expect(promoteTableHeaderRows(holder)).toBe(1)
    expect(holder.querySelector('thead tr th')?.textContent).toBe('H1')
    expect(holder.querySelector('tbody tr td')?.textContent).toBe('a')
    expect(promoteTableHeaderRows(holder)).toBe(0) // idempotent
  })
  it('does not promote body rows or tables with an existing thead', () => {
    const holder = document.createElement('div')
    holder.innerHTML = '<table><tbody><tr><td>a</td></tr></tbody></table><table><thead><tr><th>H</th></tr></thead><tbody><tr><td>b</td></tr></tbody></table>'
    expect(promoteTableHeaderRows(holder)).toBe(0)
  })
})

describe('footnote extraction', () => {
  it('removes note bodies from the flow and leaves measurable superscript references', () => {
    const holder = document.createElement('div')
    holder.innerHTML = '<p>Text<footnote-reference id="n1" number="1"></footnote-reference> more</p><div class="footnote-content" data-footnote-id="n1"><p>Note body</p></div>'
    const { notes, references } = extractFootnotes(holder)
    expect(notes).toEqual([{ id: 'n1', html: '<p>Note body</p>' }])
    expect(references).toEqual([{ id: 'n1', number: 1 }])
    expect(holder.querySelector('.footnote-content')).toBeNull()
    expect(holder.querySelector('sup[data-ooxml-note-ref="n1"]')?.textContent).toBe('1')
    expect(holder.textContent).toContain('more')
  })
})

describe('remote content stripping', () => {
  it('removes remote images, URL styles and embedded frames', () => {
    const { html, removedRemote } = stripRemoteLayoutContent(
      '<p style="background:url(http://x.test/a.png)">A</p><img src="https://x.test/i.png"><img src="data:image/png;base64,AAAA"><iframe src="https://x.test"></iframe>')
    expect(removedRemote).toBe(3)
    expect(html).not.toContain('http')
    expect(html).toContain('data:image/png;base64,AAAA')
    expect(html).not.toContain('iframe')
  })
})

describe('coverage validators', () => {
  it('passes an exact in-order partition of source tokens', () => {
    const source = '<p>Alpha beta gamma</p><p>Delta epsilon</p>'
    const pages = ['<p>Alpha beta</p>', '<p>gamma</p><p>Delta epsilon</p>']
    const report = validateFragmentCoverage(extractTextTokens(source), pages.map(html => extractTextTokens(html)))
    expect(report).toEqual({ ok: true, missing: [], duplicated: [], unexpected: [] })
  })
  it('detects missing, duplicated and unexpected content', () => {
    const missing = compareTokenStreams(['a', 'b', 'c'], ['a', 'c'])
    expect(missing.ok).toBe(false)
    expect(missing.missing).toEqual(['b'])
    const duplicated = compareTokenStreams(['a', 'b'], ['a', 'b', 'b'])
    expect(duplicated.ok).toBe(false)
    expect(duplicated.duplicated).toEqual(['b'])
    const unexpected = compareTokenStreams(['a'], ['a', 'zzz'])
    expect(unexpected.ok).toBe(false)
    expect(unexpected.unexpected).toEqual(['zzz'])
    const order = compareTokenStreams(['a', 'b'], ['b', 'a'])
    expect(order.ok).toBe(false)
  })
  it('allows declared repeats for extracted print output such as repeated table headers', () => {
    const source = extractTextTokens('<table><tbody><tr><th>Head</th></tr><tr><td>r1</td></tr><tr><td>r2</td></tr></tbody></table>')
    const extracted = ['Head r1', 'Head r2'] // thead visually repeated on page 2
    const strict = validateExtractedPrintOutput(source, extracted)
    expect(strict.ok).toBe(false)
    expect(strict.duplicated).toEqual(['Head'])
    const allowed = validateExtractedPrintOutput(source, extracted, { repeatableTokens: ['Head'] })
    expect(allowed.ok).toBe(true)
    expect(allowed.pageCount).toBe(2)
  })
  it('builds repeatable token sets from story HTML', () => {
    expect(repeatableStoryTokens('<p>Page header</p>', null, '<p>Footer</p>')).toEqual(['Page', 'header', 'Footer'])
  })
  it('enforces the print document byte budget', () => {
    expect(() => assertPrintDocumentBudget(PRINT_DOCUMENT_BUDGET_BYTES)).not.toThrow()
    expect(() => assertPrintDocumentBudget(PRINT_DOCUMENT_BUDGET_BYTES + 1)).toThrow(/budget/)
  })
})

describe('print document assembly', () => {
  const result: OoxmlPaginationResult = {
    flows: [
      {
        sectionIndexes: [0], geometryPx: geometryToPx(base),
        pagination: { content: '<p>Alpha page content</p>', pageCount: 2, width: 624, height: 864 }
      },
      {
        sectionIndexes: [1], geometryPx: geometryToPx(landscape),
        pagination: { content: '<p>Landscape content</p>', pageCount: 1, width: 864, height: 624 }
      }
    ],
    pages: [
      { index: 0, pageNumber: 1, flowIndex: 0, columnIndex: 0, sectionIndex: 0, sectionsOnPage: [0], isFirstOfSection: true, headerVariant: 'first', footerVariant: 'default', storyFallback: false, footnoteIds: ['n1'] },
      { index: 1, pageNumber: 2, flowIndex: 0, columnIndex: 1, sectionIndex: 0, sectionsOnPage: [0], isFirstOfSection: false, headerVariant: 'even', footerVariant: 'default', storyFallback: false, footnoteIds: [] },
      { index: 2, pageNumber: 1, flowIndex: 1, columnIndex: 0, sectionIndex: 1, sectionsOnPage: [1], isFirstOfSection: true, headerVariant: 'default', footerVariant: null, storyFallback: false, footnoteIds: [] }
    ],
    notes: [{ id: 'n1', html: '<p>Note body</p>', heightPx: 24, pageIndex: 0 }],
    warnings: []
  }
  const stories = {
    header: { default: '<p>Head</p>', first: '<p>First head</p>', even: '<p>Even head</p>' },
    footer: { default: '<p>Foot</p>' }
  }

  it('builds named @page rules per geometry and per-variant stories', () => {
    const html = buildOoxmlPrintDocument(result, { title: 'Doc <One>', stories })
    expect(html).toContain('@page ooxml-page-0 { size: 816px 1056px; margin: 0; }')
    expect(html).toContain('@page ooxml-page-1 { size: 1056px 816px; margin: 0; }')
    expect(html.match(/<section class="sheet"/g)).toHaveLength(3)
    expect(html).toContain('<p>First head</p>')
    expect(html).toContain('<p>Even head</p>')
    expect(html).toContain('<p>Foot</p>')
    expect(html).toContain('<p>Note body</p>')
    expect(html).toContain('left:-624px') // second column of flow 0
    expect(html).toContain('Doc &lt;One&gt;')
    expect(html).toContain("default-src 'none'")
    expect(html).not.toMatch(/src\s*=\s*"https?:/i)
  })
  it('rejects empty results and remote content', () => {
    expect(() => buildOoxmlPrintDocument({ ...result, pages: [] }, { title: 'x' })).toThrow(/No measured pages/)
    const remote: OoxmlPaginationResult = {
      ...result,
      pages: [result.pages[0]],
      flows: [{ ...result.flows[0], pagination: { content: '<img src="https://evil.test/x.png">', pageCount: 1, width: 624, height: 864 } }]
    }
    expect(() => buildOoxmlPrintDocument(remote, { title: 'x' })).toThrow(/Remote content/)
  })
  it('keeps coverage between measured flows and their source sections', () => {
    const sources = ['<p>Alpha page content</p>', '<p>Landscape content</p>']
    const report = validateFragmentCoverage(
      sources.flatMap(html => extractTextTokens(html)),
      result.flows.map(f => extractTextTokens(f.pagination.content))
    )
    expect(report.ok).toBe(true)
  })
})

describe('measured pagination entry validation', () => {
  it('rejects invalid input before mounting any frame', async () => {
    await expect(paginateOoxmlSections({ sections: [] })).rejects.toThrow(/At least one/)
    await expect(paginateOoxmlSections({ sections: [section()], maxPages: 0 })).rejects.toThrow(/page budget/)
    await expect(paginateOoxmlSections({ sections: [section()], timeoutMs: 5 })).rejects.toThrow(/timeout/)
    const controller = new AbortController()
    controller.abort(new Error('cancelled by caller'))
    await expect(paginateOoxmlSections({ sections: [section()], signal: controller.signal })).rejects.toThrow(/cancelled by caller/)
  })
})
