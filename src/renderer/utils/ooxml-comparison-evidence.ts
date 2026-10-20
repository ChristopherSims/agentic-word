/**
 * Structured layout comparison evidence.
 *
 * Assembles one JSON-serializable evidence record per fixture/run from the
 * measured pagination result, the measured anchor index, the font
 * comparison and (when available) text extracted from real print/PDF
 * output. The record covers four axes — geometry, tokens, page mapping and
 * fonts — plus a `sources`/`comparisonScope` block that keeps the four
 * comparison inputs explicitly distinct:
 *   - `planned-browser-layout`: our own measured pagination plan (never Word
 *     parity);
 *   - `extracted-electron-pdf`: real geometry/text extracted from the
 *     Electron printToPDF output;
 *   - `reference-render`: an independent LibreOffice/Microsoft Word render,
 *     marked reference-only and never a shipping backend;
 *   - `printer-spool`: physical-device output, 'blocked' until a controlled
 *     job is explicitly authorized (physicalJobSent is hard-coded false).
 * An honesty block makes unsupported claims impossible, and
 * validateComparisonEvidence re-derives page-size verdicts, re-checks the
 * font comparison/substitution evidence, and refuses any record whose
 * provenance block disagrees with its own payload.
 */

import type { WordPageLayout } from '../../shared/word-formatting'
import type { OoxmlLayoutSection } from './ooxml-layout'
import type { OoxmlPaginationResult } from './ooxml-print'
import { partitionLayoutWarnings, type CoverageReport } from './ooxml-print-validation'
import {
  validateFontComparison, validateFontSubstitutionEvidence,
  type FontComparison, type FontSubstitutionEvidence
} from './ooxml-font-evidence'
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
  /** Which independent renderer produced the reference (never our backend). */
  engineKind: ReferenceEngineKind
  /** Reference page count, null when the reference render failed. */
  pages: number | null
  /** Reference token coverage against OUR expected stream (reported only). */
  coverageOk: boolean | null
  referenceOnly: true
}

/** Independent reference renderers; none of these is a shipping backend. */
export type ReferenceEngineKind = 'libreoffice' | 'microsoft-word' | 'other'

/**
 * The four comparison axes this evidence distinguishes explicitly. They are
 * never conflated: planned browser layout is our own measured plan, the
 * extracted Electron PDF is real output geometry/text, a reference render is
 * an independent (LibreOffice/Word) render for humans only, and printer/spool
 * output is a physical-device axis that stays blocked until a controlled job
 * is explicitly authorized.
 */
export type ComparisonSourceKind =
  | 'planned-browser-layout'
  | 'extracted-electron-pdf'
  | 'reference-render'
  | 'printer-spool'

/** 'ok' / 'mismatch' are comparisons; 'blocked' and 'not-run' are refusals. */
export type ComparisonSourceVerdict = 'ok' | 'mismatch' | 'blocked' | 'not-run'

export interface ComparisonSourceEvidence {
  kind: ComparisonSourceKind
  /** Honest producer label (engine/tool), never a parity claim. */
  producer: string
  /** True when this axis produced data in this run. */
  present: boolean
  verdict: ComparisonSourceVerdict
  note: string
}

export interface ComparisonScope {
  /** Axes that produced a measured/compared result. */
  measured: ComparisonSourceKind[]
  /** Axes explicitly refused (e.g. physical printer without an authorized job). */
  blocked: ComparisonSourceKind[]
  /** Axes not exercised in this run. */
  notRun: ComparisonSourceKind[]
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
  fontSubstitutions: FontSubstitutionEvidence[] | null
  anchors: { total: number; unplaced: string[] } | null
  reference: ReferenceRenderEvidence | null
  printer: PrinterEvidence | null
  /** Explicit per-axis provenance/verdict so the four comparisons stay distinct. */
  sources: ComparisonSourceEvidence[]
  comparisonScope: ComparisonScope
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

/** Infer the reference engine kind from a human-readable engine label. */
export function inferReferenceEngineKind(engine: string): ReferenceEngineKind {
  if (/libreoffice|soffice|openoffice/i.test(engine)) return 'libreoffice'
  if (/microsoft\s*word|winword|\bword\b/i.test(engine)) return 'microsoft-word'
  return 'other'
}

export function buildComparisonEvidence(input: {
  fixture: string
  result: OoxmlPaginationResult
  sections: readonly OoxmlLayoutSection[]
  sourceTokenCount: number
  anchorIndex?: MeasuredAnchorIndex | null
  unplacedAnchors?: readonly string[]
  fonts?: FontComparison | null
  fontSubstitutions?: readonly FontSubstitutionEvidence[] | null
  extracted?: { pageTexts: readonly string[]; sizesPt: ReadonlyArray<readonly [number, number]>; coverage: CoverageReport } | null
  reference?: { engine: string; engineKind?: ReferenceEngineKind; pages: number | null; coverageOk: boolean | null } | null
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
  const reference: ReferenceRenderEvidence | null = input.reference
    ? {
        engine: input.reference.engine,
        engineKind: input.reference.engineKind || inferReferenceEngineKind(input.reference.engine),
        pages: input.reference.pages,
        coverageOk: input.reference.coverageOk,
        referenceOnly: true
      }
    : null
  const printer: PrinterEvidence | null = input.printer
    ? { ...input.printer, physicalJobSent: false }
    : null
  const warningsPartition = partitionLayoutWarnings(result.warnings)
  const extracted = input.extracted || null
  // Explicit per-axis provenance. Each of the four comparisons gets its own
  // verdict so a blocked printer axis can never be read as a performed one.
  const plannedVerdict: ComparisonSourceVerdict =
    geometry.length > 0 && geometry.every(entry => entry.px.width > 0 && entry.px.height > 0) ? 'ok' : 'mismatch'
  const extractedVerdict: ComparisonSourceVerdict = !extracted
    ? 'not-run'
    : (!extracted.coverage.ok || pageMapping.some(page => page.sizeMatches === false)) ? 'mismatch' : 'ok'
  const referenceVerdict: ComparisonSourceVerdict = !reference
    ? 'not-run'
    : (reference.pages === null || reference.coverageOk === false) ? 'mismatch' : 'ok'
  const printerVerdict: ComparisonSourceVerdict = !printer
    ? 'not-run'
    : printer.spoolComparison === 'performed' ? 'ok' : 'blocked'
  const sources: ComparisonSourceEvidence[] = [
    {
      kind: 'planned-browser-layout',
      producer: 'measured browser layout engine (isolated hidden window)',
      present: true, verdict: plannedVerdict,
      note: 'our own planned pagination geometry/tokens; never asserted as Word parity'
    },
    {
      kind: 'extracted-electron-pdf',
      producer: extracted ? 'Electron printToPDF + pdfinfo/pdftotext extraction' : 'none',
      present: extracted !== null, verdict: extractedVerdict,
      note: extracted ? 'actual output geometry/text extracted from the real PDF' : 'no PDF extraction in this run'
    },
    {
      kind: 'reference-render',
      producer: reference ? reference.engine : 'none',
      present: reference !== null, verdict: referenceVerdict,
      note: 'independent reference render only; never a shipping backend'
    },
    {
      kind: 'printer-spool',
      producer: printer ? 'OS print spool (read-only enumeration)' : 'none',
      present: printer !== null, verdict: printerVerdict,
      note: printer ? printer.reason : 'printer axis not observed'
    }
  ]
  const comparisonScope: ComparisonScope = {
    measured: sources.filter(source => source.verdict === 'ok' || source.verdict === 'mismatch').map(source => source.kind),
    blocked: sources.filter(source => source.verdict === 'blocked').map(source => source.kind),
    notRun: sources.filter(source => source.verdict === 'not-run').map(source => source.kind)
  }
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
    fontSubstitutions: input.fontSubstitutions ? [...input.fontSubstitutions] : null,
    anchors: input.anchorIndex
      ? { total: input.anchorIndex.anchors.length, unplaced: [...(input.unplacedAnchors || [])] }
      : null,
    reference,
    printer,
    sources,
    comparisonScope,
    warnings: {
      informational: warningsPartition.informational.map(w => w.code),
      fatal: warningsPartition.fatal.map(w => w.code)
    },
    honesty: { claimsWordParity: false, referenceIsNotBackend: true }
  }
}

const REQUIRED_COMPARISON_SOURCES: readonly ComparisonSourceKind[] = [
  'planned-browser-layout', 'extracted-electron-pdf', 'reference-render', 'printer-spool'
]

/**
 * Structural + cross-field validation of an evidence record; returns a list of
 * refusal reasons (empty means the record may be trusted as written). Beyond
 * shape checks it re-derives the page-size verdict, re-checks the font
 * comparison and substitution evidence, and refuses any record where the four
 * comparison axes disagree with their own provenance block.
 */
export function validateComparisonEvidence(evidence: LayoutComparisonEvidence): string[] {
  const errors: string[] = []
  if (evidence.kind !== 'ooxml-layout-comparison-evidence' || evidence.version !== 1) {
    errors.push('unrecognized evidence record')
    return errors
  }
  if (evidence.honesty.claimsWordParity !== false) errors.push('evidence must never claim Word parity')
  if (evidence.honesty.referenceIsNotBackend !== true) errors.push('reference renders must stay reference-only')

  // Planned browser layout must agree with the source-pinned twips geometry.
  evidence.geometry.forEach((entry, index) => {
    if (entry.sectionIndex !== index) errors.push('geometry entries must be ordered by section index')
    const expectedWidth = twipsToPt(entry.twips.width)
    const expectedHeight = twipsToPt(entry.twips.height)
    if (Math.abs(entry.expectedPoints.width - expectedWidth) > 0.01 ||
      Math.abs(entry.expectedPoints.height - expectedHeight) > 0.01) {
      errors.push(`geometry section ${index} expected points disagree with the source twips`)
    }
    for (const value of [entry.px.width, entry.px.height, entry.px.top, entry.px.right, entry.px.bottom, entry.px.left]) {
      if (!Number.isFinite(value)) { errors.push(`geometry section ${index} has a non-finite measured pixel value`); break }
    }
  })

  // Page mapping: physical order, section range, and re-derived size verdict.
  let previousPageIndex = -1
  for (const entry of evidence.pageMapping) {
    if (!Number.isInteger(entry.pageIndex) || entry.pageIndex < 0) errors.push('invalid page mapping index')
    if (!Number.isInteger(entry.pageNumber) || entry.pageNumber < 0) errors.push('invalid displayed page number')
    if (entry.pageIndex <= previousPageIndex) errors.push('page mapping must be in ascending physical page order')
    previousPageIndex = entry.pageIndex
    // Displayed numbers may legitimately restart at a section boundary
    // (pageNumberStart), so they are not monotonic; only their shape is checked.
    if (typeof entry.displayNumber !== 'string' || entry.displayNumber.length === 0) {
      errors.push(`page ${entry.pageIndex} has no display number`)
    }
    if (!Number.isInteger(entry.sectionIndex) || entry.sectionIndex < 0 || entry.sectionIndex >= evidence.geometry.length) {
      errors.push(`page ${entry.pageIndex} maps to a section outside the measured geometry`)
    }
    if (entry.extractedSizePt === null) {
      if (entry.sizeMatches !== null) errors.push(`page ${entry.pageIndex} claims a size verdict without extracted geometry`)
    } else if (!Number.isFinite(entry.extractedSizePt[0]) || !Number.isFinite(entry.extractedSizePt[1])) {
      errors.push(`page ${entry.pageIndex} has a non-finite extracted size`)
    } else {
      const section = evidence.geometry[entry.sectionIndex]
      if (!section) {
        errors.push(`page ${entry.pageIndex} cannot be checked against a missing section`)
      } else {
        const derived = Math.abs(entry.extractedSizePt[0] - section.expectedPoints.width) <= SIZE_TOLERANCE_PT &&
          Math.abs(entry.extractedSizePt[1] - section.expectedPoints.height) <= SIZE_TOLERANCE_PT
        if (entry.sizeMatches !== derived) errors.push(`page ${entry.pageIndex} size verdict disagrees with the extracted geometry`)
      }
    }
  }
  if (evidence.pageMapping.some(page => page.sizeMatches === false)) {
    errors.push('extracted page sizes disagree with the source geometry')
  }

  // Fonts: comparison consistency and substitution cross-checks.
  if (evidence.fonts) errors.push(...validateFontComparison(evidence.fonts))
  if (evidence.fontSubstitutions) {
    const byRequested = new Map((evidence.fonts?.entries || []).map(entry => [entry.requested, entry]))
    for (const substitution of evidence.fontSubstitutions) {
      errors.push(...validateFontSubstitutionEvidence(substitution))
      const entry = byRequested.get(substitution.requested)
      if (!entry) {
        errors.push(`font substitution "${substitution.requested}" has no matching comparison entry`)
        continue
      }
      if (entry.resolved !== substitution.resolved) {
        errors.push(`font substitution "${substitution.requested}" names a resolved family the comparison did not`)
      }
      if (!substitution.sameFamily && entry.substitutionConfirmed !== true) {
        errors.push(`font substitution "${substitution.requested}" is not backed by a confirmed fallback`)
      }
    }
  }

  // Reference render: independent, named, never our own backend.
  if (evidence.reference) {
    const reference = evidence.reference
    if (reference.referenceOnly !== true) errors.push('reference evidence missing referenceOnly marker')
    if (!reference.engine) errors.push('reference evidence must name its engine')
    if (!['libreoffice', 'microsoft-word', 'other'].includes(reference.engineKind)) {
      errors.push('reference evidence has an unknown engine kind')
    }
    if (/printtopdf|electron|chromium/i.test(reference.engine)) {
      errors.push('reference render must never be our own Electron backend')
    }
  }

  // Printer: read-only enumeration is fine, physical jobs never are.
  if (evidence.printer) {
    if (evidence.printer.physicalJobSent !== false) errors.push('evidence must never record a physical print job')
    if (evidence.printer.spoolComparison === 'performed' && !evidence.printer.reason) {
      errors.push('performed spool comparison must name the controlled printer')
    }
    if (evidence.printer.spoolComparison === 'blocked' && !evidence.printer.reason) {
      errors.push('blocked spool comparison must explain the refusal')
    }
  }

  // Provenance: the four axes must all be present and agree with the payload.
  const sourceKinds = new Set<string>()
  for (const source of evidence.sources) {
    if (sourceKinds.has(source.kind)) errors.push(`comparison source "${source.kind}" appears more than once`)
    sourceKinds.add(source.kind)
  }
  for (const kind of REQUIRED_COMPARISON_SOURCES) {
    if (!sourceKinds.has(kind)) errors.push(`comparison source "${kind}" is missing`)
  }
  const sourceOf = (kind: ComparisonSourceKind) => evidence.sources.find(source => source.kind === kind)
  const plannedSource = sourceOf('planned-browser-layout')
  if (plannedSource && plannedSource.present !== true) errors.push('planned browser layout must always be present')
  const extractedPresent = evidence.tokens.coverage !== null || evidence.tokens.perPageTokenCounts !== null ||
    evidence.pageMapping.some(page => page.extractedSizePt !== null)
  const extractedSource = sourceOf('extracted-electron-pdf')
  if (extractedSource) {
    if (extractedSource.present !== extractedPresent) {
      errors.push('extracted-electron-pdf source presence disagrees with the extracted evidence')
    }
    if (!extractedPresent && extractedSource.verdict !== 'not-run') {
      errors.push('extracted-electron-pdf must be not-run without extracted evidence')
    }
  }
  const referenceSource = sourceOf('reference-render')
  if (referenceSource) {
    if ((evidence.reference !== null) !== referenceSource.present) {
      errors.push('reference-render source presence disagrees with the reference evidence')
    }
    if (!evidence.reference && referenceSource.verdict !== 'not-run') {
      errors.push('reference-render must be not-run without reference evidence')
    }
  }
  const printerSource = sourceOf('printer-spool')
  if (printerSource) {
    if ((evidence.printer !== null) !== printerSource.present) {
      errors.push('printer-spool source presence disagrees with the printer evidence')
    }
    if (evidence.printer) {
      const expectedVerdict: ComparisonSourceVerdict = evidence.printer.spoolComparison === 'performed' ? 'ok' : 'blocked'
      if (printerSource.verdict !== expectedVerdict) {
        errors.push(`printer-spool source verdict must be "${expectedVerdict}" to match the spool evidence`)
      }
    } else if (printerSource.verdict !== 'not-run') {
      errors.push('printer-spool must be not-run without printer evidence')
    }
  }

  // Scope partition must match the per-axis verdicts exactly.
  if (evidence.comparisonScope) {
    const partition = [...evidence.comparisonScope.measured, ...evidence.comparisonScope.blocked, ...evidence.comparisonScope.notRun]
    if (new Set(partition).size !== partition.length) errors.push('comparison scope axes must not overlap')
    for (const kind of REQUIRED_COMPARISON_SOURCES) {
      if (!partition.includes(kind)) errors.push(`comparison scope is missing axis "${kind}"`)
    }
    const expectedMeasured = evidence.sources.filter(source => source.verdict === 'ok' || source.verdict === 'mismatch').map(source => source.kind)
    const expectedBlocked = evidence.sources.filter(source => source.verdict === 'blocked').map(source => source.kind)
    const expectedNotRun = evidence.sources.filter(source => source.verdict === 'not-run').map(source => source.kind)
    if (JSON.stringify(evidence.comparisonScope.measured) !== JSON.stringify(expectedMeasured)) {
      errors.push('comparison scope measured list disagrees with the source verdicts')
    }
    if (JSON.stringify(evidence.comparisonScope.blocked) !== JSON.stringify(expectedBlocked)) {
      errors.push('comparison scope blocked list disagrees with the source verdicts')
    }
    if (JSON.stringify(evidence.comparisonScope.notRun) !== JSON.stringify(expectedNotRun)) {
      errors.push('comparison scope not-run list disagrees with the source verdicts')
    }
  } else {
    errors.push('comparison scope is missing')
  }

  if (evidence.warnings.fatal.length > 0) errors.push(`fatal layout warnings present: ${evidence.warnings.fatal.join(', ')}`)
  if (evidence.tokens.coverage && !evidence.tokens.coverage.ok) errors.push('token coverage failed')
  if (evidence.anchors && evidence.anchors.unplaced.length > 0) {
    errors.push(`anchors missing from measured pages: ${evidence.anchors.unplaced.join(', ')}`)
  }
  return [...new Set(errors)]
}
