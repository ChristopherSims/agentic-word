// @vitest-environment jsdom
import { describe, expect, it } from 'vitest'
import { DEFAULT_WORD_PAGE_LAYOUT } from '../../src/shared/word-formatting'
import {
  columnGeometryPx, columnOffsetsPx, columnWidthsPx, columnsAreUnequal, columnsEqual,
  formatOoxmlPageNumber, planOoxmlPages, planOoxmlFlows, unequalColumnResidualTwips,
  validateLayoutSections, type OoxmlLayoutColumns, type OoxmlLayoutSection
} from '../../src/renderer/utils/ooxml-layout'
import { ooxmlPackedPageFragment, presentOoxmlPage, type OoxmlPaginationResult } from '../../src/renderer/utils/ooxml-print'
import { canonicalLayoutSections } from '../../src/renderer/utils/ooxml-layout-canonical'

// Letter: 12240x15840 twips, 1440 twip margins → content box 9360x12960 twips
// (624x864 px). Equal gaps of 720 twips = 48 px.
const UNEQUAL_3: OoxmlLayoutColumns = {
  count: 3, space: 720, separator: true,
  widths: [{ width: 3960 }, { width: 2376 }, { width: 1584 }] // 7920 + 1440 gaps = 9360 exactly
}

const section = (overrides: Partial<OoxmlLayoutSection> = {}): OoxmlLayoutSection => ({
  contentHtml: '<p>Body</p>', geometry: DEFAULT_WORD_PAGE_LAYOUT, startType: 'nextPage', ...overrides
})

describe('unequal column geometry (strict twip budget)', () => {
  it('computes actual per-column widths, gaps and offsets in px', () => {
    const geometry = columnGeometryPx(DEFAULT_WORD_PAGE_LAYOUT, UNEQUAL_3)!
    expect(geometry.perPage).toBe(3)
    expect(geometry.separator).toBe(true)
    expect(geometry.widths).toEqual([264, 158.4, 105.6])
    expect(geometry.gaps).toEqual([48, 48])
    expect(columnWidthsPx(geometry)).toEqual([264, 158.4, 105.6])
    expect(columnOffsetsPx(geometry)).toEqual([0, 312, 518.4])
    expect(columnsAreUnequal(UNEQUAL_3)).toBe(true)
    expect(columnsAreUnequal({ count: 2 })).toBe(false)
  })

  it('honours per-column trailing gaps over the default gap', () => {
    const columns: OoxmlLayoutColumns = { count: 2, space: 720, widths: [{ width: 4000, space: 1440 }, { width: 2000 }] }
    const geometry = columnGeometryPx(DEFAULT_WORD_PAGE_LAYOUT, columns)!
    expect(geometry.gaps).toEqual([96])
    expect(columnOffsetsPx(geometry)).toEqual([0, 4000 / 15 + 96])
  })

  it('reports the residual: zero for an exact fit, positive slack allowed, negative refused', () => {
    expect(unequalColumnResidualTwips(DEFAULT_WORD_PAGE_LAYOUT, UNEQUAL_3)).toBe(0)
    const slack: OoxmlLayoutColumns = { count: 2, widths: [{ width: 3000 }, { width: 3000 }] }
    // 9360 - 6000 - 720 = 2640 twips of trailing slack (columns pack left).
    expect(unequalColumnResidualTwips(DEFAULT_WORD_PAGE_LAYOUT, slack)).toBe(2640)
    expect(() => validateLayoutSections([section({ columns: slack })])).not.toThrow()
    const overflowing: OoxmlLayoutColumns = { count: 2, widths: [{ width: 6000 }, { width: 5000 }] }
    expect(unequalColumnResidualTwips(DEFAULT_WORD_PAGE_LAYOUT, overflowing)).toBeLessThan(0)
    expect(() => validateLayoutSections([section({ columns: overflowing })]))
      .toThrow(/exceed the content box; refusing to equalize/)
  })

  it('rejects structurally invalid unequal column specs', () => {
    expect(() => validateLayoutSections([section({
      columns: { count: 3, widths: [{ width: 1000 }, { width: 1000 }] } // wrong length
    })])).toThrow(/exactly 3 entries/)
    expect(() => validateLayoutSections([section({
      columns: { count: 2, widths: [{ width: 0 }, { width: 1000 }] }
    })])).toThrow(/invalid width/)
    expect(() => validateLayoutSections([section({
      columns: { count: 2, widths: [{ width: 3000, space: -1 }, { width: 3000 }] }
    })])).toThrow(/invalid trailing gap/)
    // Default gap applies where no per-column space is given.
    expect(unequalColumnResidualTwips(DEFAULT_WORD_PAGE_LAYOUT,
      { count: 2, space: 720, widths: [{ width: 4000 }, { width: 4000 }] })).toBe(9360 - 8000 - 720)
  })

  it('keeps unequal sets distinct for flow merging (columnsEqual)', () => {
    const a: OoxmlLayoutColumns = { count: 2, widths: [{ width: 4000 }, { width: 2000 }] }
    const b: OoxmlLayoutColumns = { count: 2, widths: [{ width: 4000 }, { width: 2000 }] }
    const c: OoxmlLayoutColumns = { count: 2, widths: [{ width: 4000 }, { width: 2001 }] }
    const d: OoxmlLayoutColumns = { count: 2, widths: [{ width: 4000, space: 360 }, { width: 2000 }] }
    const equalSet: OoxmlLayoutColumns = { count: 2 }
    expect(columnsEqual(a, b)).toBe(true)
    expect(columnsEqual(a, c)).toBe(false)
    expect(columnsEqual(a, d)).toBe(false)
    expect(columnsEqual(a, equalSet)).toBe(false)
    // A continuous section with a different unequal set starts a new flow.
    const plan = planOoxmlFlows([
      section({ startType: 'nextPage', columns: a }),
      section({ startType: 'continuous', columns: c })
    ])
    expect(plan.flows).toHaveLength(2)
    expect(plan.warnings.map(w => w.code)).toEqual(['continuous-columns-promoted'])
    const merged = planOoxmlFlows([
      section({ startType: 'nextPage', columns: a }),
      section({ startType: 'continuous', columns: b })
    ])
    expect(merged.flows).toHaveLength(1)
    expect(merged.flows[0].mergedContinuous).toBe(true)
  })
})

describe('page number formats', () => {
  it('formats decimal, roman and letter styles', () => {
    expect(formatOoxmlPageNumber(4, 'decimal')).toBe('4')
    expect(formatOoxmlPageNumber(4, 'upperRoman')).toBe('IV')
    expect(formatOoxmlPageNumber(1994, 'lowerRoman')).toBe('mcmxciv')
    expect(formatOoxmlPageNumber(3, 'upperLetter')).toBe('C')
    expect(formatOoxmlPageNumber(28, 'lowerLetter')).toBe('bb')
    // Beyond the format's display domain the value is REFUSED, never
    // silently substituted with decimal (shared sections contract).
    expect(() => formatOoxmlPageNumber(4000, 'upperRoman')).toThrow(/cannot display/)
    expect(() => formatOoxmlPageNumber(0, 'lowerRoman')).toThrow(/cannot display/)
    expect(formatOoxmlPageNumber(0, 'decimal')).toBe('0')
    expect(() => formatOoxmlPageNumber(0.5)).toThrow()
  })

  it('carries displayNumber on planned pages with restart and format', () => {
    const sections = [
      section(),
      section({ startType: 'nextPage', pageNumberStart: 1, pageNumberFormat: 'lowerRoman' })
    ]
    const flows = planOoxmlFlows(sections).flows
    const { pages } = planOoxmlPages(sections, flows, [1, 2], [[0], [0]])
    expect(pages[0].pageNumber).toBe(1)
    expect(pages[0].displayNumber).toBeUndefined() // section 1: plain decimal
    expect(pages[1].pageNumber).toBe(1)
    expect(pages[1].displayNumber).toBe('i')
    expect(pages[2].pageNumber).toBe(2)
    expect(pages[2].displayNumber).toBe('ii')
  })

  it('blank pages consume a formatted number; the explicit restart still wins on the section start', () => {
    const sections = [
      section(),
      section({ startType: 'oddPage', pageNumberStart: 1, pageNumberFormat: 'upperLetter' })
    ]
    const flows = planOoxmlFlows(sections).flows
    // One page in flow 0 → physical 2 is even → one blank inserted before flow 1.
    const { pages } = planOoxmlPages(sections, flows, [1, 1], [[0], [0]])
    expect(pages).toHaveLength(3)
    // The blank consumes the running number (2, formatted by the upcoming
    // section's format); the section's own first page restarts at 1.
    expect(pages[1].blank).toBe(true)
    expect(pages[1].pageNumber).toBe(2)
    expect(pages[1].displayNumber).toBe('B')
    expect(pages[2].blank).toBeUndefined()
    expect(pages[2].pageNumber).toBe(1)
    expect(pages[2].displayNumber).toBe('A')
  })

  it('refuses an undisplayable format/restart combination at plan time', () => {
    const sections = [section({ pageNumberStart: 0, pageNumberFormat: 'lowerRoman' })]
    const flows = planOoxmlFlows(sections).flows
    expect(() => planOoxmlPages(sections, flows, [1], [[0]])).toThrow(/cannot display/)
  })

  it('rejects invalid page number formats', () => {
    expect(() => validateLayoutSections([section({ pageNumberFormat: 'binary' as never })]))
      .toThrow(/page number format/)
  })
})

describe('canonical adapter: pageNumbering contract (shared WordSection.pageNumbering)', () => {
  const catalog = {
    version: 1,
    sections: [{ version: 1, anchor: -1, layout: DEFAULT_WORD_PAGE_LAYOUT }]
  }
  it('maps an explicit start and format', () => {
    const withNumbering = {
      version: 1,
      sections: [{ version: 1, anchor: -1, layout: DEFAULT_WORD_PAGE_LAYOUT,
        pageNumbering: { start: 5, format: 'lowerRoman' } }]
    }
    const result = canonicalLayoutSections('<p>Body</p>', DEFAULT_WORD_PAGE_LAYOUT, withNumbering as never)
    expect(result.sections[0].pageNumberStart).toBe(5)
    expect(result.sections[0].pageNumberFormat).toBe('lowerRoman')
  })
  it('carries the format forward from the nearest declaring section (Word semantics)', () => {
    const carried = {
      version: 1,
      sections: [
        { version: 1, anchor: 0, layout: DEFAULT_WORD_PAGE_LAYOUT, pageNumbering: { format: 'upperRoman' } },
        { version: 1, anchor: -1, layout: DEFAULT_WORD_PAGE_LAYOUT, pageNumbering: { start: 1 } }
      ]
    }
    const result = canonicalLayoutSections('<p>A</p><p>B</p>', DEFAULT_WORD_PAGE_LAYOUT, carried as never)
    expect(result.sections[0].pageNumberFormat).toBe('upperRoman')
    expect(result.sections[0].pageNumberStart).toBeUndefined() // no restart declared
    // Section 2 inherits the Roman format; its explicit start resets only the counter.
    expect(result.sections[1].pageNumberFormat).toBe('upperRoman')
    expect(result.sections[1].pageNumberStart).toBe(1)
  })
  it('leaves numbering unset when the field is absent (existing numeric flow unchanged)', () => {
    const result = canonicalLayoutSections('<p>Body</p>', DEFAULT_WORD_PAGE_LAYOUT, catalog as never)
    expect(result.sections[0].pageNumberStart).toBeUndefined()
    expect(result.sections[0].pageNumberFormat).toBeUndefined()
  })
  it('refuses malformed pageNumbering shapes (shared validator fails closed)', () => {
    for (const bad of [{ start: -1 }, { start: 40000 }, { format: 'binary' }, { start: 1, extra: true }, 'x']) {
      const candidate = { version: 1, sections: [{ ...catalog.sections[0], pageNumbering: bad }] }
      expect(() => canonicalLayoutSections('<p>Body</p>', DEFAULT_WORD_PAGE_LAYOUT, candidate as never)).toThrow()
    }
  })
})

describe('shared packed column fragment geometry (preview and print identical)', () => {
  const flow: OoxmlPaginationResult['flows'][number] = {
    sectionIndexes: [0],
    geometryPx: { width: 816, height: 1056, top: 96, right: 96, bottom: 96, left: 96, header: 48, footer: 48 },
    columns: columnGeometryPx(DEFAULT_WORD_PAGE_LAYOUT, UNEQUAL_3)!,
    packed: true,
    pagination: {
      content: '', pageCount: 1, width: 624, height: 864,
      columnPages: [['<p>ColAlpha</p>', '<p>ColBeta</p>', '<p>ColGamma</p>']]
    }
  }
  const result: OoxmlPaginationResult = {
    pages: [{
      index: 0, pageNumber: 1, flowIndex: 0, columnIndex: 0, sectionIndex: 0,
      sectionsOnPage: [0], isFirstOfSection: true, headerVariant: null, footerVariant: null,
      storyFallback: false, footnoteIds: []
    }],
    flows: [flow], notes: [], warnings: []
  }

  it('lays out each column at its actual offset and width with separators', () => {
    const fragment = ooxmlPackedPageFragment(flow, 0)
    expect(fragment.html).toContain('class="ooxml-column" data-column="0" style="position:absolute;left:0px;top:0;width:264px"')
    expect(fragment.html).toContain('data-column="1" style="position:absolute;left:312px;top:0;width:158.4px"')
    expect(fragment.html).toContain('data-column="2" style="position:absolute;left:518.4px;top:0;width:105.6px"')
    // Separator rules centered in the two 48px gaps.
    expect(fragment.html.match(/ooxml-column-separator/g)).toHaveLength(2)
    expect(fragment.html).toContain('left:288px') // 264 + 48/2
    expect(fragment.html).toContain('left:494.4px') // 312 + 158.4 + 24
    expect(fragment.html).toContain('<p>ColAlpha</p>')
    expect(fragment.html).toContain('<p>ColGamma</p>')
  })

  it('presentOoxmlPage embeds the identical fragment (shared backend)', () => {
    const page = presentOoxmlPage(result, 0)
    expect(page.contentHtml).toBe(ooxmlPackedPageFragment(flow, 0).html)
    expect(page.columns?.widths).toEqual([264, 158.4, 105.6])
  })

  it('refuses fragments for non-packed flows', () => {
    expect(() => ooxmlPackedPageFragment({ ...flow, packed: undefined }, 0)).toThrow(/packed flow/)
  })
})
