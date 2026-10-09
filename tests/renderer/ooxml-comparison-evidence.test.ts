// @vitest-environment jsdom
import { describe, expect, it } from 'vitest'
import { DEFAULT_WORD_PAGE_LAYOUT } from '../../src/shared/word-formatting'
import type { OoxmlPaginationResult } from '../../src/renderer/utils/ooxml-print'
import type { OoxmlLayoutSection } from '../../src/renderer/utils/ooxml-layout'
import { buildComparisonEvidence, validateComparisonEvidence } from '../../src/renderer/utils/ooxml-comparison-evidence'
import { buildMeasuredAnchorIndex } from '../../src/renderer/utils/ooxml-measured-anchor-index'
import { buildFontComparison, collectDeclaredFontFamilies } from '../../src/renderer/utils/ooxml-font-evidence'

const geometry = { ...DEFAULT_WORD_PAGE_LAYOUT }
const sections: OoxmlLayoutSection[] = [{ contentHtml: '<h1 id="t">Title Token</h1><p>body</p>', geometry, startType: 'nextPage' }]

const result: OoxmlPaginationResult = {
  pages: [{
    index: 0, pageNumber: 1, flowIndex: 0, columnIndex: 0, sectionIndex: 0,
    sectionsOnPage: [0], isFirstOfSection: true, headerVariant: null, footerVariant: null,
    storyFallback: false, footnoteIds: []
  }],
  flows: [{
    sectionIndexes: [0],
    geometryPx: { width: 816, height: 1056, top: 96, right: 96, bottom: 96, left: 96, header: 48, footer: 48 },
    packed: true,
    pagination: { content: '', pageCount: 1, width: 624, height: 864, pages: ['<h1 id="t">Title Token</h1><p>body</p>'] }
  }],
  notes: [], warnings: [{ code: 'implicit-blank-page', message: 'x' } as any]
}

describe('comparison evidence', () => {
  it('assembles geometry, page mapping, tokens, fonts, anchors and honesty blocks', () => {
    const anchorIndex = buildMeasuredAnchorIndex(result, { sections })
    const fonts = buildFontComparison(collectDeclaredFontFamilies(sections[0].contentHtml), () => null)
    const evidence = buildComparisonEvidence({
      fixture: 'demo', result, sections, sourceTokenCount: 3,
      anchorIndex, unplacedAnchors: [], fonts,
      extracted: {
        pageTexts: ['Title Token body'],
        sizesPt: [[612, 792]],
        coverage: { ok: true, missing: [], duplicated: [], unexpected: [] }
      },
      reference: { engine: 'LibreOffice 26.8 (reference only)', pages: 1, coverageOk: true },
      printer: { observedPrinters: 3, spoolComparison: 'blocked', reason: 'no controlled virtual printer' }
    })
    expect(evidence.kind).toBe('ooxml-layout-comparison-evidence')
    expect(evidence.geometry[0].twips).toEqual(geometry)
    expect(evidence.geometry[0].expectedPoints).toEqual({ width: 612, height: 792 })
    expect(evidence.geometry[0].px).toMatchObject({ width: 816, height: 1056 })
    expect(evidence.pageMapping[0]).toMatchObject({ pageIndex: 0, pageNumber: 1, sizeMatches: true, extractedSizePt: [612, 792] })
    expect(evidence.tokens.perPageTokenCounts).toEqual([3])
    expect(evidence.tokens.coverage?.ok).toBe(true)
    expect(evidence.anchors).toEqual({ total: 1, unplaced: [] })
    expect(evidence.reference).toMatchObject({ referenceOnly: true, pages: 1 })
    expect(evidence.printer).toMatchObject({ spoolComparison: 'blocked', physicalJobSent: false })
    expect(evidence.warnings.informational).toEqual(['implicit-blank-page'])
    expect(evidence.warnings.fatal).toEqual([])
    expect(evidence.honesty).toEqual({ claimsWordParity: false, referenceIsNotBackend: true })
    expect(validateComparisonEvidence(evidence)).toEqual([])
  })

  it('flags size mismatches, failed coverage, fatal warnings and unplaced anchors', () => {
    const bad = buildComparisonEvidence({
      fixture: 'bad', result: { ...result, warnings: [{ code: 'note-clipped', message: 'x' } as any] },
      sections, sourceTokenCount: 3,
      anchorIndex: buildMeasuredAnchorIndex(result, { sections }),
      unplacedAnchors: ['lost'],
      extracted: {
        pageTexts: ['Title'],
        sizesPt: [[500, 700]],
        coverage: { ok: false, missing: ['body'], duplicated: [], unexpected: [] }
      }
    })
    const errors = validateComparisonEvidence(bad)
    expect(errors.some(error => /fatal/.test(error))).toBe(true)
    expect(errors).toContain('token coverage failed')
    expect(errors).toContain('extracted page sizes disagree with the source geometry')
    expect(errors.some(error => /lost/.test(error))).toBe(true)
  })

  it('rejects parity claims and physical-job records', () => {
    const evidence = buildComparisonEvidence({ fixture: 'x', result, sections, sourceTokenCount: 0 })
    const parity = JSON.parse(JSON.stringify(evidence))
    parity.honesty.claimsWordParity = true
    expect(validateComparisonEvidence(parity)).toContain('evidence must never claim Word parity')
    const physical = JSON.parse(JSON.stringify(evidence))
    physical.printer = { observedPrinters: 1, spoolComparison: 'performed', reason: '', physicalJobSent: true }
    const errors = validateComparisonEvidence(physical)
    expect(errors).toContain('evidence must never record a physical print job')
    expect(errors).toContain('performed spool comparison must name the controlled printer')
  })

  it('validates page mapping indices', () => {
    const evidence = buildComparisonEvidence({ fixture: 'x', result, sections, sourceTokenCount: 0 })
    const broken = JSON.parse(JSON.stringify(evidence))
    broken.pageMapping[0].pageIndex = -1
    expect(validateComparisonEvidence(broken)).toContain('invalid page mapping index')
  })
})
