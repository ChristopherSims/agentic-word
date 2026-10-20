// @vitest-environment jsdom
import { describe, expect, it } from 'vitest'
import { DEFAULT_WORD_PAGE_LAYOUT } from '../../src/shared/word-formatting'
import type { OoxmlPaginationResult } from '../../src/renderer/utils/ooxml-print'
import type { OoxmlLayoutSection } from '../../src/renderer/utils/ooxml-layout'
import { buildComparisonEvidence, validateComparisonEvidence, inferReferenceEngineKind } from '../../src/renderer/utils/ooxml-comparison-evidence'
import { buildMeasuredAnchorIndex } from '../../src/renderer/utils/ooxml-measured-anchor-index'
import {
  buildFontComparison, buildFontSubstitutionEvidence, collectDeclaredFontFamilies
} from '../../src/renderer/utils/ooxml-font-evidence'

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
    expect(evidence.sources.map(source => [source.kind, source.verdict])).toEqual([
      ['planned-browser-layout', 'ok'],
      ['extracted-electron-pdf', 'ok'],
      ['reference-render', 'ok'],
      ['printer-spool', 'blocked']
    ])
    expect(evidence.comparisonScope).toEqual({
      measured: ['planned-browser-layout', 'extracted-electron-pdf', 'reference-render'],
      blocked: ['printer-spool'],
      notRun: []
    })
    expect(evidence.reference?.engineKind).toBe('libreoffice')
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

describe('comparison provenance and refusals', () => {
  const base = () => buildComparisonEvidence({
    fixture: 'prov', result, sections, sourceTokenCount: 3,
    extracted: {
      pageTexts: ['Title Token body'], sizesPt: [[612, 792]],
      coverage: { ok: true, missing: [], duplicated: [], unexpected: [] }
    },
    reference: { engine: 'LibreOffice 26.8 (reference only)', pages: 1, coverageOk: true },
    printer: { observedPrinters: 2, spoolComparison: 'blocked', reason: 'no authorized controlled job' }
  })

  it('infers the reference engine kind and refuses our own backend as a reference', () => {
    expect(inferReferenceEngineKind('Microsoft Word 16.0')).toBe('microsoft-word')
    expect(inferReferenceEngineKind('LibreOffice 26.8')).toBe('libreoffice')
    expect(inferReferenceEngineKind('Some Other Renderer')).toBe('other')
    const forged = JSON.parse(JSON.stringify(base()))
    forged.reference.engine = 'Electron printToPDF'
    expect(validateComparisonEvidence(forged)).toContain('reference render must never be our own Electron backend')
  })

  it('refuses planned geometry that disagrees with the source twips', () => {
    const forged = JSON.parse(JSON.stringify(base()))
    forged.geometry[0].expectedPoints.width = 600
    expect(validateComparisonEvidence(forged)).toContain('geometry section 0 expected points disagree with the source twips')
  })

  it('refuses a page mapping that is not in ascending physical order', () => {
    const forged = JSON.parse(JSON.stringify(base()))
    forged.pageMapping.push({ ...forged.pageMapping[0] })
    expect(validateComparisonEvidence(forged)).toContain('page mapping must be in ascending physical page order')
  })

  it('accepts a faithful page-number restart at a section boundary', () => {
    const restarted = JSON.parse(JSON.stringify(base()))
    restarted.pageMapping = [
      { ...restarted.pageMapping[0], pageIndex: 0, pageNumber: 2, displayNumber: '2' },
      { ...restarted.pageMapping[0], pageIndex: 1, pageNumber: 1, displayNumber: '1' }
    ]
    expect(validateComparisonEvidence(restarted)).toEqual([])
  })

  it('refuses a page without a display number', () => {
    const forged = JSON.parse(JSON.stringify(base()))
    forged.pageMapping[0].displayNumber = ''
    expect(validateComparisonEvidence(forged)).toContain('page 0 has no display number')
  })

  it('refuses a page size verdict that disagrees with the extracted geometry', () => {
    const forged = JSON.parse(JSON.stringify(base()))
    forged.pageMapping[0].extractedSizePt = [500, 700]
    forged.pageMapping[0].sizeMatches = true
    expect(validateComparisonEvidence(forged)).toContain('page 0 size verdict disagrees with the extracted geometry')
  })

  it('refuses a page mapped to a section outside the measured geometry', () => {
    const forged = JSON.parse(JSON.stringify(base()))
    forged.pageMapping[0].sectionIndex = 5
    expect(validateComparisonEvidence(forged)).toContain('page 0 maps to a section outside the measured geometry')
  })

  it('refuses a blocked printer axis without a refusal reason', () => {
    const forged = JSON.parse(JSON.stringify(base()))
    forged.printer.reason = ''
    expect(validateComparisonEvidence(forged)).toContain('blocked spool comparison must explain the refusal')
  })

  it('refuses provenance that disagrees with its own payload', () => {
    const forged = JSON.parse(JSON.stringify(base()))
    const printerSource = forged.sources.find((source: { kind: string }) => source.kind === 'printer-spool')
    printerSource.verdict = 'ok'
    expect(validateComparisonEvidence(forged)).toContain('printer-spool source verdict must be "blocked" to match the spool evidence')

    const extracted = JSON.parse(JSON.stringify(base()))
    extracted.sources.find((source: { kind: string }) => source.kind === 'extracted-electron-pdf').present = false
    expect(validateComparisonEvidence(extracted)).toContain('extracted-electron-pdf source presence disagrees with the extracted evidence')

    const scope = JSON.parse(JSON.stringify(base()))
    scope.comparisonScope.blocked = []
    scope.comparisonScope.notRun = ['printer-spool']
    expect(validateComparisonEvidence(scope)).toContain('comparison scope blocked list disagrees with the source verdicts')
  })

  it('refuses a missing comparison axis', () => {
    const forged = JSON.parse(JSON.stringify(base()))
    forged.sources = forged.sources.filter((source: { kind: string }) => source.kind !== 'reference-render')
    expect(validateComparisonEvidence(forged)).toContain('comparison source "reference-render" is missing')
  })

  it('keeps measured font substitution evidence and refuses mismatched resolutions', () => {
    const fonts = buildFontComparison(
      collectDeclaredFontFamilies('<p style="font-family:MissingFont,Georgia,serif">x</p>'),
      family => family === 'Georgia'
    )
    expect(fonts.entries[0]).toMatchObject({ requested: 'MissingFont', status: 'fallback', resolved: 'Georgia' })
    const substitution = buildFontSubstitutionEvidence('sample text', 'MissingFont', 'Georgia',
      (text, family) => ({ widthPx: text.length * (family === 'Georgia' ? 10 : 7) }))
    const evidence = buildComparisonEvidence({
      fixture: 'fonts', result, sections, sourceTokenCount: 3,
      fonts, fontSubstitutions: [substitution]
    })
    expect(validateComparisonEvidence(evidence)).toEqual([])
    expect(evidence.fontSubstitutions?.[0].deltaPx).toBeGreaterThan(0)

    const forged = JSON.parse(JSON.stringify(evidence))
    forged.fontSubstitutions[0].resolved = 'Arial'
    expect(validateComparisonEvidence(forged)).toContain('font substitution "MissingFont" names a resolved family the comparison did not')
  })
})
