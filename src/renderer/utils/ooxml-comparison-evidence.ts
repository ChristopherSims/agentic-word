/**
 * Structured layout comparison evidence.
 *
 * Assembles one JSON-serializable evidence record per fixture/run from the
 * measured pagination result, the measured anchor index, the font
 * comparison and (when available) text extracted from real print/PDF
 * output. The record covers four axes — geometry, tokens, page mapping and
 * fonts — plus an honesty block that makes unsupported claims impossible:
 * Word parity is never asserted, physical printer comparison is 'blocked'
 * unless a controlled virtual-printer spool actually ran, and any
 * LibreOffice render is marked reference-only.
 */

import type { WordPageLayout } from '../../shared/word-formatting'
import type { OoxmlLayoutSection } from './ooxml-layout'
import type { OoxmlPaginationResult } from './ooxml-print'
import { partitionLayoutWarnings, type CoverageReport } from './ooxml-print-validation'
import type { FontComparison } from './ooxml-font-evidence'
import type { MeasuredAnchorIndex } from './ooxml-measured-anchor-index'

export interface GeometryEvidence {
  sectionIndex: number
  /** Source-pinned authored geometry. */
  twips: WordPageLayout
  /** Measured CSS pixel geometry the packer used. */
  px: { width: number; height: number; top: number; right: number; bottom: number; left: number }
  /** Expected PDF physical size in points (twips / 20). */
  expectedPoints: { width: number; height: number }
}

export interface PageMappingEntry {
  /** Physical sheet order (0-based). */
  pageIndex: number
  pageNumber: number
  displayNumber: string
  blank: boolean
  sectionIndex: number
  columnIndex: number
  /** Measured physical size from pdfinfo when extracted, else null. */
  extractedSizePt: [number, number] | null
  /** True when the extracted size matches expected twips within tolerance. */
  sizeMatches: boolean | null
}

export interface TokenEvidence {
  sourceTokenCount: number
  coverage: CoverageReport | null
  /** Tokens covered per physical page (extracted output), null when not run. */
  perPageTokenCounts: number[] | null
}

export interface ReferenceRenderEvidence {
  engine: string
  /** Reference page count, null when the reference render failed. */
  pages: number | null
  /** Reference token coverage against OUR expected stream (reported only). */
  coverageOk: boolean | null
  referenceOnly: true
}

export interface PrinterEvidence {
  observedPrinters: number
  spoolComparison: 'blocked' | 'performed'
  reason: string
  /** Always false here: no physical paper job is ever sent by this harness. */
  physicalJobSent: false
}

export interface LayoutComparisonEvidence {
  kind: 'ooxml-layout-comparison-evidence'
  version: 1
  fixture: string
  geometry: GeometryEvidence[]
  pageMapping: PageMappingEntry[]
  tokens: TokenEvidence
  fonts: FontComparison | null
  anchors: { total: number; unplaced: string[] } | null
  reference: ReferenceRenderEvidence | null
  printer: PrinterEvidence | null
  warnings: { informational: string[]; fatal: string[] }
  honesty: {
    /** Hard-coded false: this project never claims Word pagination parity. */
    claimsWordParity: false
    /** LibreOffice renders are reference-only, never the shipping backend. */
    referenceIsNotBackend: true
  }
}

const SIZE_TOLERANCE_PT = 2
const twipsToPt = (twips: number) => twips / 20

export function buildComparisonEvidence(input: {
  fixture: string
  result: OoxmlPaginationResult
  sections: readonly OoxmlLayoutSection[]
  sourceTokenCount: number
  anchorIndex?: MeasuredAnchorIndex | null
  unplacedAnchors?: readonly string[]
  fonts?: FontComparison | null
  extracted?: { pageTexts: readonly string[]; sizesPt: ReadonlyArray<readonly [number, number]>; coverage: CoverageReport } | null
  reference?: { engine: string; pages: number | null; coverageOk: boolean | null } | null
  printer?: { observedPrinters: number; spoolComparison: 'blocked' | 'performed'; reason: string } | null
}): LayoutComparisonEvidence {
  const { result, sections } = input
  const flowGeometry = new Map<number, GeometryEvidence['px']>()
  result.flows.forEach((flow, flowIndex) => {
    flowGeometry.set(flowIndex, {
      width: flow.geometryPx.width, height: flow.geometryPx.height,
      top: flow.geometryPx.top, right: flow.geometryPx.right,
      bottom: flow.geometryPx.bottom, left: flow.geometryPx.left
    })
  })
  const geometry: GeometryEvidence[] = sections.map((section, sectionIndex) => {
    const flowIndex = result.flows.findIndex(flow => flow.sectionIndexes.includes(sectionIndex))
    return {
      sectionIndex, twips: section.geometry,
      px: flowGeometry.get(flowIndex) || { width: 0, height: 0, top: 0, right: 0, bottom: 0, left: 0 },
      expectedPoints: { width: twipsToPt(section.geometry.width), height: twipsToPt(section.geometry.height) }
    }
  })
  const pageMapping: PageMappingEntry[] = result.pages.map(page => {
    const extracted = input.extracted?.sizesPt[page.index]
    const section = sections[page.sectionIndex]
    let sizeMatches: boolean | null = null
    if (extracted && section) {
      sizeMatches = Math.abs(extracted[0] - twipsToPt(section.geometry.width)) <= SIZE_TOLERANCE_PT &&
        Math.abs(extracted[1] - twipsToPt(section.geometry.height)) <= SIZE_TOLERANCE_PT
    }
    return {
      pageIndex: page.index, pageNumber: page.pageNumber,
      displayNumber: page.displayNumber || String(page.pageNumber),
      blank: page.blank === true, sectionIndex: page.sectionIndex,
      columnIndex: page.columnIndex,
      extractedSizePt: extracted ? [extracted[0], extracted[1]] : null,
      sizeMatches
    }
  })
  return {
    kind: 'ooxml-layout-comparison-evidence', version: 1,
    fixture: input.fixture,
    geometry, pageMapping,
    tokens: {
      sourceTokenCount: input.sourceTokenCount,
      coverage: input.extracted?.coverage || null,
      perPageTokenCounts: input.extracted
        ? input.extracted.pageTexts.map(text => text.split(/\s+/).filter(Boolean).length)
        : null
    },
    fonts: input.fonts || null,
    anchors: input.anchorIndex
      ? { total: input.anchorIndex.anchors.length, unplaced: [...(input.unplacedAnchors || [])] }
      : null,
    reference: input.reference
      ? { ...input.reference, referenceOnly: true }
      : null,
    printer: input.printer
      ? { ...input.printer, physicalJobSent: false }
      : null,
    warnings: (() => {
      const partition = partitionLayoutWarnings(result.warnings)
      return {
        informational: partition.informational.map(w => w.code),
        fatal: partition.fatal.map(w => w.code)
      }
    })(),
    honesty: { claimsWordParity: false, referenceIsNotBackend: true }
  }
}

/** Structural validation of an evidence record; returns a list of errors. */
export function validateComparisonEvidence(evidence: LayoutComparisonEvidence): string[] {
  const errors: string[] = []
  if (evidence.kind !== 'ooxml-layout-comparison-evidence' || evidence.version !== 1) {
    errors.push('unrecognized evidence record')
    return errors
  }
  if (evidence.honesty.claimsWordParity !== false) errors.push('evidence must never claim Word parity')
  if (evidence.honesty.referenceIsNotBackend !== true) errors.push('reference renders must stay reference-only')
  if (evidence.reference && evidence.reference.referenceOnly !== true) errors.push('reference evidence missing referenceOnly marker')
  if (evidence.printer) {
    if (evidence.printer.physicalJobSent !== false) errors.push('evidence must never record a physical print job')
    if (evidence.printer.spoolComparison === 'performed' && !evidence.printer.reason) {
      errors.push('performed spool comparison must name the controlled printer')
    }
  }
  if (evidence.warnings.fatal.length > 0) errors.push(`fatal layout warnings present: ${evidence.warnings.fatal.join(', ')}`)
  if (evidence.tokens.coverage && !evidence.tokens.coverage.ok) errors.push('token coverage failed')
  if (evidence.pageMapping.some(page => page.sizeMatches === false)) {
    errors.push('extracted page sizes disagree with the source geometry')
  }
  if (evidence.anchors && evidence.anchors.unplaced.length > 0) {
    errors.push(`anchors missing from measured pages: ${evidence.anchors.unplaced.join(', ')}`)
  }
  for (const entry of evidence.pageMapping) {
    if (!Number.isInteger(entry.pageIndex) || entry.pageIndex < 0) errors.push('invalid page mapping index')
    if (!Number.isInteger(entry.pageNumber) || entry.pageNumber < 0) errors.push('invalid displayed page number')
  }
  return [...new Set(errors)]
}
