// @vitest-environment jsdom
import { describe, expect, it } from 'vitest'
import { DEFAULT_WORD_PAGE_LAYOUT, type WordPageLayout } from '../../src/shared/word-formatting'
import { placeNoteSegments, type OoxmlLayoutSection } from '../../src/renderer/utils/ooxml-layout'
import { extractTextTokens, splitHtmlAtWord, splitTableAtRow, wordOffsetOfElement } from '../../src/renderer/utils/ooxml-layout-dom'
import {
  paginateOoxmlSections, presentOoxmlPage, type OoxmlPaginationResult
} from '../../src/renderer/utils/ooxml-print'
import {
  classifyLayoutWarning, layoutWarningsBlockPrint, partitionLayoutWarnings
} from '../../src/renderer/utils/ooxml-print-validation'

const base: WordPageLayout = { ...DEFAULT_WORD_PAGE_LAYOUT }

const section = (overrides: Partial<OoxmlLayoutSection> = {}): OoxmlLayoutSection => ({
  contentHtml: '<p>Alpha body text</p>', geometry: { ...base }, startType: 'nextPage', ...overrides
})

describe('note continuation placement (pure)', () => {
  // Page 800px tall, min body 96 → note capacity 704px per page.
  const options = { pageHeightPx: 800, minBodyPx: 96, initialPageCount: 2, maxPages: 20 }

  it('places a small note entirely on its reference page', () => {
    const plan = placeNoteSegments([{ id: 'a', pageIndex: 0 }], { a: [60] }, options)
    expect(plan.placements).toEqual([{ id: 'a', segmentIndex: 0, pageIndex: 0, heightPx: 60, continuation: false }])
    expect(plan.reservationsPx[0]).toBe(60)
    expect(plan.pageCount).toBe(2)
    expect(plan.warnings).toEqual([])
  })

  it('continues a multi-segment note onto following pages, heterogeneously', () => {
    // Three segments of 500px: page capacity 704 → one segment per page.
    const plan = placeNoteSegments([{ id: 'a', pageIndex: 0 }], { a: [500, 500, 500] }, options)
    expect(plan.placements.map(p => [p.pageIndex, p.segmentIndex, p.continuation])).toEqual([
      [0, 0, false], [1, 1, true], [2, 2, true]
    ])
    // Continuation appended one physical page beyond the body's two pages.
    expect(plan.pageCount).toBe(3)
    expect(plan.reservationsPx).toEqual([500, 500, 500])
    // Segments partition the note exactly once.
    expect(plan.placements.map(p => p.segmentIndex).sort()).toEqual([0, 1, 2])
  })

  it('reserves continuation room before notes referenced on the same page', () => {
    // Page 1 carries a 600px continuation AND has its own referenced note.
    const plan = placeNoteSegments(
      [{ id: 'a', pageIndex: 0 }, { id: 'b', pageIndex: 1 }],
      { a: [600, 300], b: [200] },
      options
    )
    // Page 1: continuation of a (300) + first segment of b (200) fit under 704.
    expect(plan.placements.map(p => [p.id, p.pageIndex])).toEqual([['a', 0], ['a', 1], ['b', 1]])
    expect(plan.reservationsPx[1]).toBe(500)
  })

  it('defers a note to the next page when its reference page note area is full', () => {
    const plan = placeNoteSegments(
      [{ id: 'a', pageIndex: 0 }, { id: 'b', pageIndex: 0 }],
      { a: [700], b: [700] },
      options
    )
    // a fills page 0; b cannot squeeze in and starts on page 1 with an
    // informational deferral report — no token is clipped or lost.
    expect(plan.placements.map(p => [p.id, p.pageIndex])).toEqual([['a', 0], ['b', 1]])
    expect(plan.starts).toEqual({ a: 0, b: 1 })
    expect(plan.warnings.some(w => w.code === 'note-start-deferred')).toBe(true)
  })

  it('honours pinned start pages across reflow iterations (hysteresis)', () => {
    const first = placeNoteSegments(
      [{ id: 'a', pageIndex: 0 }, { id: 'b', pageIndex: 0 }],
      { a: [700], b: [700] },
      options
    )
    // Next iteration the reference moved back to page 0 (smaller reservation);
    // the pinned start keeps b on page 1 instead of oscillating.
    const second = placeNoteSegments(
      [{ id: 'a', pageIndex: 0 }, { id: 'b', pageIndex: 0 }],
      { a: [700], b: [700] },
      { ...options, pinnedStarts: first.starts }
    )
    expect(second.starts).toEqual({ a: 0, b: 1 })
  })

  it('flags an unplaceable unbreakable segment instead of clipping it', () => {
    const plan = placeNoteSegments([{ id: 'a', pageIndex: 0 }], { a: [900] }, options)
    expect(plan.warnings.some(w => w.code === 'note-layout-unplaceable')).toBe(true)
    expect(plan.placements).toHaveLength(1)
  })

  it('enforces the page budget when continuations run away', () => {
    expect(() => placeNoteSegments([{ id: 'a', pageIndex: 0 }],
      { a: Array.from({ length: 9 }, () => 700) }, { ...options, maxPages: 3 })).toThrow(/page layout budget/)
  })

  it('rejects invalid segment input', () => {
    expect(() => placeNoteSegments([{ id: 'a', pageIndex: 0 }], { a: [] }, options)).toThrow(/segments/)
    expect(() => placeNoteSegments([{ id: 'a', pageIndex: 0 }], { a: [-1] }, options)).toThrow(/segments/)
  })
})

describe('word-level HTML splitting', () => {
  it('partitions the token stream exactly once at the split word', () => {
    const html = '<p>one <b>two three</b> four <i>five</i> six</p>'
    for (let split = 1; split < 6; split++) {
      const [head, tail] = splitHtmlAtWord(html, split)
      expect([...extractTextTokens(head), ...extractTextTokens(tail)]).toEqual(extractTextTokens(html))
    }
  })
  it('preserves markup on both sides of the split', () => {
    const [head, tail] = splitHtmlAtWord('<p>one <b>two three</b> four</p>', 2)
    expect(head).toContain('<b>two')
    expect(tail).toContain('<b>three</b>')
    expect(tail).toContain('four')
  })
  it('handles boundary offsets', () => {
    expect(splitHtmlAtWord('<p>a b</p>', 0)).toEqual(['', '<p>a b</p>'])
    expect(splitHtmlAtWord('<p>a b</p>', 99)).toEqual(['<p>a b</p>', ''])
    expect(() => splitHtmlAtWord('<p>a</p>', -1)).toThrow(/split/)
  })
})

describe('word offset of note markers', () => {
  it('counts words before the marker inside a block', () => {
    const holder = document.createElement('div')
    holder.innerHTML = '<p>one two<sup data-ooxml-note-ref="n1">1</sup> three four</p>'
    const marker = holder.querySelector('sup')!
    expect(wordOffsetOfElement(holder.firstElementChild!, marker)).toBe(2)
  })
})

describe('table row splitting', () => {
  it('partitions rows exactly once and keeps the header with the first part', () => {
    const html = '<table><thead><tr><th>H</th></tr></thead><tbody><tr><td>r1</td></tr><tr><td>r2</td></tr><tr><td>r3</td></tr></tbody></table>'
    const [head, tail] = splitTableAtRow(html, 2)
    expect(extractTextTokens(head)).toEqual(['H', 'r1'])
    expect(extractTextTokens(tail)).toEqual(['r2', 'r3'])
    expect(tail).not.toContain('<thead>')
  })
})

describe('print warning policy', () => {
  it('classifies informational vs fatal codes', () => {
    expect(classifyLayoutWarning('implicit-blank-page')).toBe('informational')
    expect(classifyLayoutWarning('endnotes-collected')).toBe('informational')
    expect(classifyLayoutWarning('table-header-promoted')).toBe('informational')
    expect(classifyLayoutWarning('mixed-section-page')).toBe('informational')
    expect(classifyLayoutWarning('note-start-deferred')).toBe('informational')
    // Approximation, coverage, clipping and non-convergence are fatal.
    for (const code of ['continuous-geometry-promoted', 'continuous-columns-promoted', 'unequal-columns-approximated',
      'columns-too-narrow', 'note-reference-without-body', 'note-without-reference', 'duplicate-note-id',
      'remote-content-removed', 'footnote-area-capped', 'note-area-squeezes-body', 'note-layout-unplaceable',
      'note-reflow-not-converged', 'table-row-exceeds-page', 'block-exceeds-page', 'some-future-code']) {
      expect(classifyLayoutWarning(code)).toBe('fatal')
    }
  })
  it('gates printing on fatal warnings only', () => {
    const warnings = [
      { code: 'implicit-blank-page', message: 'a' },
      { code: 'endnotes-collected', message: 'b' }
    ]
    expect(layoutWarningsBlockPrint(warnings)).toBe(false)
    expect(layoutWarningsBlockPrint([...warnings, { code: 'note-reflow-not-converged', message: 'c' }])).toBe(true)
    const partition = partitionLayoutWarnings([...warnings, { code: 'note-layout-unplaceable', message: 'd' }])
    expect(partition.informational).toHaveLength(2)
    expect(partition.fatal).toHaveLength(1)
  })
})

describe('page presentation helper', () => {
  const geometryPx = { width: 816, height: 1056, top: 96, right: 96, bottom: 96, left: 96, header: 48, footer: 48 }
  const result: OoxmlPaginationResult = {
    flows: [
      {
        sectionIndexes: [0], geometryPx, packed: true, noteReservationsPx: [120, 0],
        pagination: { content: '<p>One</p><p>Two</p>', pageCount: 2, width: 624, height: 864, pages: ['<p>One</p>', '<p>Two</p>'] }
      },
      {
        sectionIndexes: [1], geometryPx, columns: { columnWidth: 288, gap: 48, perPage: 2, separator: true },
        pagination: { content: '<p>Wide</p>', pageCount: 1, width: 624, height: 864 }
      }
    ],
    pages: [
      { index: 0, pageNumber: 1, flowIndex: 0, columnIndex: 0, sectionIndex: 0, sectionsOnPage: [0], isFirstOfSection: true, headerVariant: 'first', footerVariant: null, storyFallback: false, footnoteIds: ['n1'] },
      { index: 1, pageNumber: 2, flowIndex: 0, columnIndex: 1, sectionIndex: 0, sectionsOnPage: [0], isFirstOfSection: false, headerVariant: null, footerVariant: 'default', storyFallback: false, footnoteIds: ['n1'] },
      { index: 2, pageNumber: 3, flowIndex: 1, columnIndex: -1, sectionIndex: 1, sectionsOnPage: [], isFirstOfSection: false, headerVariant: null, footerVariant: null, storyFallback: false, blank: true, footnoteIds: [] },
      { index: 3, pageNumber: 4, flowIndex: 1, columnIndex: 0, sectionIndex: 1, sectionsOnPage: [1], isFirstOfSection: true, headerVariant: null, footerVariant: null, storyFallback: false, footnoteIds: [] }
    ],
    notes: [{ id: 'n1', html: '<p>Note body full</p>', heightPx: 60, pageIndex: 0, segments: 2 }],
    notePlacements: [
      { id: 'n1', segmentIndex: 0, pageIndex: 0, heightPx: 40, continuation: false, html: '<p>Note body</p>' },
      { id: 'n1', segmentIndex: 1, pageIndex: 1, heightPx: 20, continuation: true, html: '<p>full</p>' }
    ],
    warnings: []
  }

  it('presents packed pages without column shifting', () => {
    const page = presentOoxmlPage(result, 0)
    // The shared packed-fragment helper wraps the page fragment; the SAME
    // markup is embedded by buildOoxmlPrintDocument (shared geometry).
    expect(page.contentHtml).toBe('<div class="lexicon-page-packed"><p>One</p></div>')
    expect(page.contentStyle).toBe('')
    expect(page.blank).toBe(false)
    expect(page.namedPage).toBe('ooxml-page-0')
    expect(page.header).toEqual({ variant: 'first', html: null }) // no stories provided → blank, never default
    expect(page.notes).toEqual([{ id: 'n1', html: '<p>Note body</p>', heightPx: 40, continuation: false }])
    expect(page.noteAreaHeightPx).toBe(40)
  })
  it('marks continuation segments on their pages', () => {
    const page = presentOoxmlPage(result, 1)
    expect(page.notes[0].continuation).toBe(true)
    expect(page.footer.variant).toBe('default')
  })
  it('presents blank pages as empty sheets with no stories or notes', () => {
    const page = presentOoxmlPage(result, 2)
    expect(page.blank).toBe(true)
    expect(page.contentHtml).toBe('')
    expect(page.columns).toBeUndefined()
    expect(page.header).toEqual({ variant: null, html: null })
    expect(page.notes).toEqual([])
  })
  it('presents multi-column pages with physical column geometry', () => {
    const page = presentOoxmlPage(result, 3)
    expect(page.columns).toEqual({ columnWidth: 288, gap: 48, perPage: 2, separator: true })
    expect(page.contentStyle).toContain('column-width:288px')
    expect(page.contentStyle).toContain('left:-0px')
  })
  it('resolves exact story variants through the override without default substitution', () => {
    const seen: string[] = []
    const page = presentOoxmlPage(result, 0, {
      resolveStoryHtml: (kind, variant) => { seen.push(`${kind}:${variant}`); return variant === 'first' ? '<p>F</p>' : null }
    })
    expect(page.header.html).toBe('<p>F</p>')
    expect(page.footer.html).toBeNull()
    expect(seen).toEqual(['header:first'])
  })
  it('rejects invalid page indexes', () => {
    expect(() => presentOoxmlPage(result, 99)).toThrow(/preview page/)
  })
})

describe('measured pagination with notes (entry guarantees)', () => {
  // jsdom never populates iframe srcdoc content, so real measurement is
  // proven by the native Electron harness (scripts/layout-native-comparison.mjs);
  // here we assert only pre-frame guarantees.
  it('rejects invalid note input before mounting any frame', async () => {
    await expect(paginateOoxmlSections({
      sections: [section()], notes: [{ id: '', html: '<p>x</p>' }]
    })).rejects.toThrow()
  })
  it('cancels through the abort signal', async () => {
    const controller = new AbortController()
    controller.abort(new Error('caller stopped'))
    await expect(paginateOoxmlSections({ sections: [section()], signal: controller.signal })).rejects.toThrow(/caller stopped/)
  })
})
