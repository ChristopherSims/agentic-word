/**
 * Print/PDF validation helpers. These prove content coverage for derived
 * page fragments and for text extracted from actual print/PDF output:
 * every source token must appear exactly once (or, for allowed repeats such
 * as repeated table headers and header/footer stories, a bounded number of
 * times) and in source order. No layout parity with Word is claimed.
 */

export interface CoverageReport {
  ok: boolean
  /** Source tokens never found in the output (in source order, capped). */
  missing: string[]
  /** Source tokens appearing more often than the source allows (capped). */
  duplicated: string[]
  /** Output tokens with no source counterpart (capped). */
  unexpected: string[]
}

const REPORT_CAP = 20

/**
 * Compare an expected token stream against an actual one.
 *
 * - `repeatableTokens` may occur any number of times in the output (repeated
 *   `thead` text under fragmentation, per-page header/footer story text);
 *   their first occurrence still satisfies the source sequence.
 * - All other source tokens must appear exactly once, in order.
 * - Any other output token is `unexpected`.
 */
export function compareTokenStreams(
  expected: readonly string[],
  actual: readonly string[],
  options?: { repeatableTokens?: readonly string[] }
): CoverageReport {
  const repeatable = new Set(options?.repeatableTokens || [])
  // Multiset accounting: each expected token may be consumed once; repeatable
  // tokens may be consumed any number of times.
  const remaining = new Map<string, number>()
  for (const token of expected) remaining.set(token, (remaining.get(token) || 0) + 1)
  const duplicated: string[] = []
  const unexpected: string[] = []
  const pushUnique = (list: string[], token: string) => { if (list.length < REPORT_CAP && !list.includes(token)) list.push(token) }
  for (const token of actual) {
    const left = remaining.get(token) || 0
    if (left > 0) { remaining.set(token, left - 1); continue }
    if (repeatable.has(token)) continue
    if (expected.includes(token)) pushUnique(duplicated, token)
    else pushUnique(unexpected, token)
  }
  // Order + presence: the expected sequence must be a subsequence of the
  // actual stream. Anything not matchable in order is reported missing.
  const missing: string[] = []
  let cursor = 0
  for (const token of expected) {
    const found = actual.indexOf(token, cursor)
    if (found === -1) {
      if ((remaining.get(token) || 0) > 0 || !repeatable.has(token)) pushUnique(missing, token)
    } else cursor = found + 1
  }
  return { ok: missing.length === 0 && duplicated.length === 0 && unexpected.length === 0, missing, duplicated, unexpected }
}

/**
 * Coverage check for derived page fragments before printing: the prepared
 * flow fragments must partition the source sections exactly.
 */
export function validateFragmentCoverage(
  sourceTokens: readonly string[],
  flowTokens: ReadonlyArray<readonly string[]>
): CoverageReport {
  return compareTokenStreams(sourceTokens, flowTokens.flatMap(tokens => [...tokens]))
}

export interface ExtractedOutputOptions {
  /** Tokens allowed to appear on every page (header/footer stories, repeated table headers). */
  repeatableTokens?: readonly string[]
}

/**
 * Coverage check for text extracted from real print/PDF output, one string
 * per printed page. Use after a native print/PDF pass to assert that no
 * source content went missing and nothing outside the allowed repeats was
 * duplicated.
 */
export function validateExtractedPrintOutput(
  sourceTokens: readonly string[],
  extractedPageTexts: readonly string[],
  options?: ExtractedOutputOptions
): CoverageReport & { pageCount: number } {
  const actual = extractedPageTexts.flatMap(text => text.split(/\s+/).filter(token => token.length > 0))
  return { ...compareTokenStreams(sourceTokens, actual, { repeatableTokens: options?.repeatableTokens }), pageCount: extractedPageTexts.length }
}

/** Tokens of a story/fragment that are allowed to repeat on every page. */
export function repeatableStoryTokens(...htmlFragments: Array<string | null | undefined>): string[] {
  const tokens: string[] = []
  for (const html of htmlFragments) {
    if (!html) continue
    const doc = new DOMParser().parseFromString(`<body>${html}</body>`, 'text/html')
    const walker = doc.createTreeWalker(doc.body, 4 /* NodeFilter.SHOW_TEXT */)
    const parts: string[] = []
    while (walker.nextNode()) parts.push(walker.currentNode.nodeValue || '')
    tokens.push(...parts.join(' ').split(/\s+/).filter(token => token.length > 0))
  }
  return [...new Set(tokens)]
}

/**
 * Print/preview gating policy for layout warnings.
 *
 * Informational warnings describe faithful, fully supported behavior the user
 * may want to know about; they must NOT block printing. Fatal warnings mark
 * approximation, coverage loss, clipping or non-convergence — output carrying
 * them is not verified and must be gated. Unknown codes classify as fatal
 * (safe default for future codes).
 */
export const OOXML_INFORMATIONAL_WARNING_CODES: readonly string[] = [
  // Explicit blank physical pages for odd/even section starts (faithful).
  'implicit-blank-page',
  // Endnotes gathered in a trailing endnote flow (faithful placement).
  'endnotes-collected',
  // Repeated table headers under fragmentation (intended repetition).
  'table-header-promoted',
  // Continuous boundary pages use the documented story-section rule.
  'mixed-section-page',
  // A note starts on the page after its reference because that page's note
  // area was already full (Word would move the reference line instead).
  // Coverage is preserved: every note token is still placed exactly once.
  'note-start-deferred'
]

export type OoxmlLayoutWarningClass = 'informational' | 'fatal'

/** Fatal classes: approximation, coverage loss, clipping, non-convergence. */
export function classifyLayoutWarning(code: string): OoxmlLayoutWarningClass {
  return OOXML_INFORMATIONAL_WARNING_CODES.includes(code) ? 'informational' : 'fatal'
}

export function partitionLayoutWarnings<T extends { code: string }>(
  warnings: readonly T[]
): { informational: T[]; fatal: T[] } {
  const informational: T[] = []
  const fatal: T[] = []
  for (const warning of warnings) {
    (classifyLayoutWarning(warning.code) === 'informational' ? informational : fatal).push(warning)
  }
  return { informational, fatal }
}

/**
 * The print gate: true when no fatal warning is present. Callers may surface
 * informational warnings without blocking output; fatal warnings (clipped or
 * unplaceable notes, approximation, coverage loss, non-converged reflow,
 * remote content) must keep blocking publication.
 */
export function layoutWarningsBlockPrint(warnings: readonly { code: string }[]): boolean {
  return warnings.some(warning => classifyLayoutWarning(warning.code) === 'fatal')
}

export const PRINT_DOCUMENT_BUDGET_BYTES = 16 * 1024 * 1024

/** Byte budget guard shared by preview assembly and print-document builds. */
export function assertPrintDocumentBudget(totalBytes: number): void {
  if (!Number.isFinite(totalBytes) || totalBytes < 0) throw new Error('Invalid print document size')
  if (totalBytes > PRINT_DOCUMENT_BUDGET_BYTES) throw new Error('Document exceeds the print layout budget')
}
