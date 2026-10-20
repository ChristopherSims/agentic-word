/**
 * Font comparison evidence for print/layout fidelity.
 *
 * Structured, honest evidence about the fonts a document declares versus
 * what the rendering engine can actually use. No parity with Word is
 * claimed: a font listed as 'available' means the running engine reports a
 * match (via document.fonts.check in the isolated harness window, or an
 * injected checker in tests), and 'fallback' names the family the engine
 * will substitute. Glyph-level substitution impact is quantified with real
 * advance-width measurements (canvas measureText in the harness, injected
 * measurer in tests).
 *
 * Honesty rules enforced by the validators in this module:
 *   - an unverifiable engine check is never collapsed into "missing", so a
 *     fallback claim always requires a confirmed-absent requested family
 *     ('fallback-unverified' records a substitute without making that claim);
 *   - a substitution delta is only reported from two finite, positive
 *     advance-width measurements (a failed probe yields null, never zero);
 *   - same-family "substitutions" can never carry a non-zero delta.
 */

export type FontDeclarationSource = 'css-rule' | 'inline-style' | 'font-element'

export interface DeclaredFontFamily {
  /** Raw family list as authored, e.g. '"Calibri", "Segoe UI", sans-serif'. */
  raw: string
  /** Parsed candidate families in fallback order. */
  candidates: string[]
  source: FontDeclarationSource
  /** Sample selectors/elements where this declaration was seen (capped). */
  contexts: string[]
}

const CONTEXT_CAP = 4
const FAMILY_SPLIT = /\s*,\s*/

function parseFamilyList(raw: string): string[] {
  return raw.split(FAMILY_SPLIT)
    .map(family => family.trim().replace(/^['"]|['"]$/g, ''))
    .filter(family => family.length > 0)
}

/**
 * Collect every font-family declaration from section HTML (inline styles and
 * legacy <font face>) plus a CSS stylesheet string. `font:` shorthand
 * declarations contribute their family part (the portion after the last
 * size/line-height token). Pure parsing; no layout.
 */
export function collectDeclaredFontFamilies(html: string, css?: string): DeclaredFontFamily[] {
  const found: DeclaredFontFamily[] = []
  const push = (raw: string, source: FontDeclarationSource, context: string) => {
    const candidates = parseFamilyList(raw)
    if (!candidates.length) return
    const existing = found.find(entry => entry.raw === raw && entry.source === source)
    if (existing) {
      if (existing.contexts.length < CONTEXT_CAP && !existing.contexts.includes(context)) existing.contexts.push(context)
      return
    }
    found.push({ raw, candidates, source, contexts: [context] })
  }
  if (css) {
    for (const match of css.matchAll(/font-family\s*:\s*([^;}]+)/gi)) push(match[1].trim(), 'css-rule', 'stylesheet')
    for (const match of css.matchAll(/font\s*:\s*([^;}]+)/gi)) {
      const value = match[1].trim()
      if (/^font-family/i.test(match[0])) continue
      // Shorthand: families follow the size token (e.g. '12pt/1.5 Georgia, serif').
      const sizeMatch = /[\d.]+(?:px|pt|em|rem|%)(?:\s*\/\s*[\d.]+)?\s+(.+)$/.exec(value)
      if (sizeMatch) push(sizeMatch[1].trim(), 'css-rule', 'stylesheet')
    }
  }
  const doc = new DOMParser().parseFromString(`<body>${html}</body>`, 'text/html')
  for (const element of Array.from(doc.body.querySelectorAll('[style]'))) {
    const style = element.getAttribute('style') || ''
    const familyMatch = /font-family\s*:\s*([^;]+)/i.exec(style)
    if (familyMatch) push(familyMatch[1].trim(), 'inline-style', element.tagName.toLowerCase())
    const shorthand = /(?:^|;)\s*font\s*:\s*([^;]+)/i.exec(style)
    if (shorthand && !/font-family/i.test(shorthand[0])) {
      const sizeMatch = /[\d.]+(?:px|pt|em|rem|%)(?:\s*\/\s*[\d.]+)?\s+(.+)$/.exec(shorthand[1].trim())
      if (sizeMatch) push(sizeMatch[1].trim(), 'inline-style', element.tagName.toLowerCase())
    }
  }
  for (const element of Array.from(doc.body.querySelectorAll('font[face]'))) {
    push(element.getAttribute('face') || '', 'font-element', 'font[face]')
  }
  return found
}

/** Returns true/false when the engine knows, null when unknown. */
export type FontAvailabilityCheck = (family: string) => boolean | null

/**
 * Engine verdict for a single family. 'unknown' means the engine could not
 * tell — it must never be collapsed into 'absent', because that would turn an
 * unverifiable check into a substitution claim.
 */
export type FontAvailabilityVerdict = 'present' | 'absent' | 'unknown'

/**
 * 'fallback' claims a confirmed substitution (the requested family was
 * measurably absent). 'fallback-unverified' means a later candidate resolved
 * the chain but the requested family's availability was unknown — the engine
 * substitute is named, but no absence claim is made. 'unknown' means nothing
 * could be resolved at all.
 */
export type FontResolutionStatus = 'available' | 'fallback' | 'fallback-unverified' | 'unknown'

export interface FontComparisonEntry {
  /** First family in the authored declaration. */
  requested: string
  status: FontResolutionStatus
  /** First family the engine reports as usable (may be the requested one). */
  resolved: string | null
  /** Raw engine verdict for the requested (first) family. */
  requestedAvailability: FontAvailabilityVerdict
  /** True only when a real substitution is evidenced (requested absent, resolved differs). */
  substitutionConfirmed: boolean
  /** Full authored fallback chain. */
  candidates: string[]
  sources: FontDeclarationSource[]
}

export interface FontComparison {
  entries: FontComparisonEntry[]
  /** Requested families with no usable candidate in the declaration. */
  unresolved: string[]
  /** True when availability was checked by a real engine, false when unknown/injected. */
  engineChecked: boolean
}

/**
 * Resolve each declared family list against an availability checker. The
 * resolved family is the FIRST candidate the engine reports usable — the
 * same rule CSS applies — so the evidence names the actual substitute when
 * the requested font is missing. Unknown availability yields 'unknown'
 * (never silently treated as missing).
 */
export function buildFontComparison(
  declared: readonly DeclaredFontFamily[],
  availability: FontAvailabilityCheck,
  options?: { engineChecked?: boolean }
): FontComparison {
  const byRequested = new Map<string, FontComparisonEntry>()
  for (const declaration of declared) {
    const requested = declaration.candidates[0]
    const existing = byRequested.get(requested)
    if (existing) {
      if (!existing.sources.includes(declaration.source)) existing.sources.push(declaration.source)
      continue
    }
    let resolved: string | null = null
    let sawUnknown = false
    let requestedAvailability: FontAvailabilityVerdict = 'unknown'
    for (const [index, candidate] of declaration.candidates.entries()) {
      const check = availability(candidate)
      if (index === 0) {
        requestedAvailability = check === true ? 'present' : check === false ? 'absent' : 'unknown'
      }
      if (check === true) { resolved = candidate; break }
      if (check === null) sawUnknown = true
    }
    let status: FontResolutionStatus
    if (resolved === requested) status = 'available'
    else if (resolved !== null) status = requestedAvailability === 'absent' ? 'fallback' : 'fallback-unverified'
    else status = sawUnknown ? 'unknown' : 'fallback'
    byRequested.set(requested, {
      requested,
      status,
      resolved,
      requestedAvailability,
      substitutionConfirmed: resolved !== null && resolved !== requested && requestedAvailability === 'absent',
      candidates: [...declaration.candidates],
      sources: [declaration.source]
    })
  }
  const entries = [...byRequested.values()]
  return {
    entries,
    unresolved: entries.filter(entry => entry.resolved === null && entry.requestedAvailability === 'absent').map(entry => entry.requested),
    engineChecked: options?.engineChecked === true
  }
}

/**
 * Machine-checkable consistency gate for a font comparison. Returns a list of
 * refusal reasons; an empty list means the record is internally consistent and
 * every fallback claim is backed by a confirmed-absent requested family.
 */
export function validateFontComparison(comparison: FontComparison): string[] {
  const errors: string[] = []
  const seen = new Set<string>()
  for (const entry of comparison.entries) {
    const label = `font "${entry.requested}"`
    if (seen.has(entry.requested)) errors.push(`${label} appears more than once`)
    seen.add(entry.requested)
    if (entry.candidates.length === 0 || entry.candidates[0] !== entry.requested) {
      errors.push(`${label} candidate chain does not start with the requested family`)
    }
    if (entry.resolved !== null && !entry.candidates.includes(entry.resolved)) {
      errors.push(`${label} resolved to "${entry.resolved}", which is not in the authored chain`)
    }
    if (entry.status === 'available' && entry.requestedAvailability !== 'present') {
      errors.push(`${label} claims availability without a confirmed-present requested family`)
    }
    if (entry.status === 'available' && entry.resolved !== entry.requested) {
      errors.push(`${label} claims availability but resolved to a different family`)
    }
    if (entry.status === 'fallback' && entry.requestedAvailability !== 'absent') {
      errors.push(`${label} claims a fallback without a confirmed-absent requested family`)
    }
    if (entry.status === 'fallback-unverified' && entry.requestedAvailability !== 'unknown') {
      errors.push(`${label} is marked fallback-unverified but the requested availability is not unknown`)
    }
    if (entry.status === 'fallback-unverified' && entry.resolved === null) {
      errors.push(`${label} is marked fallback-unverified without a resolved substitute`)
    }
    if (entry.status === 'unknown' && entry.resolved !== null) {
      errors.push(`${label} is marked unknown but names a resolved family`)
    }
    const confirmed = entry.resolved !== null && entry.resolved !== entry.requested && entry.requestedAvailability === 'absent'
    if (entry.substitutionConfirmed !== confirmed) {
      errors.push(`${label} substitution marker disagrees with the resolution evidence`)
    }
  }
  const expectedUnresolved = comparison.entries
    .filter(entry => entry.resolved === null && entry.requestedAvailability === 'absent')
    .map(entry => entry.requested)
  if (JSON.stringify(expectedUnresolved) !== JSON.stringify(comparison.unresolved)) {
    errors.push('unresolved list disagrees with the per-entry availability evidence')
  }
  return [...new Set(errors)]
}

export interface FontSubstitutionEvidence {
  text: string
  requested: string
  resolved: string
  /** True when requested and resolved name the same family (no substitution). */
  sameFamily: boolean
  requestedWidthPx: number | null
  resolvedWidthPx: number | null
  /** Absolute advance-width difference; null when either measure failed. */
  deltaPx: number | null
  identical: boolean | null
}

export type FontMeasureFn = (text: string, family: string) => { widthPx: number } | null

/**
 * A measurement is only trustworthy when finite and positive: a zero or NaN
 * advance width means the probe failed, never that the glyphs have no width.
 * Failing closed here is what keeps a substitution delta from being faked.
 */
function normalizeMeasuredWidth(measurement: { widthPx: number } | null): number | null {
  if (!measurement) return null
  const width = measurement.widthPx
  return Number.isFinite(width) && width > 0 ? width : null
}

/**
 * Quantify glyph substitution impact for a text sample: measure the advance
 * width under the requested family and under the family the engine actually
 * resolved. In the harness this is a real canvas measurement; unavailable
 * measurement reports nulls (never a fabricated zero delta).
 */
export function buildFontSubstitutionEvidence(
  text: string,
  requested: string,
  resolved: string,
  measure: FontMeasureFn
): FontSubstitutionEvidence {
  const before = normalizeMeasuredWidth(measure(text, requested))
  const after = normalizeMeasuredWidth(measure(text, resolved))
  const deltaPx = before !== null && after !== null ? Math.abs(before - after) : null
  return {
    text, requested, resolved,
    sameFamily: requested === resolved,
    requestedWidthPx: before,
    resolvedWidthPx: after,
    deltaPx,
    identical: deltaPx === null ? null : deltaPx < 0.01
  }
}

/**
 * Machine-checkable consistency gate for substitution evidence. Rejects a
 * delta that does not match the recorded widths, an identical flag that
 * disagrees with the delta, a delta reported without both widths, and any
 * same-family "substitution" that claims a non-zero delta.
 */
export function validateFontSubstitutionEvidence(evidence: FontSubstitutionEvidence): string[] {
  const errors: string[] = []
  const label = `font substitution "${evidence.requested}" -> "${evidence.resolved}"`
  const before = evidence.requestedWidthPx
  const after = evidence.resolvedWidthPx
  if (evidence.sameFamily !== (evidence.requested === evidence.resolved)) {
    errors.push(`${label} same-family marker disagrees with the family names`)
  }
  if (evidence.deltaPx === null) {
    if (before !== null && after !== null) errors.push(`${label} has both widths but no delta`)
    if (evidence.identical !== null) errors.push(`${label} reports identical without a measured delta`)
  } else {
    if (before === null || after === null) {
      errors.push(`${label} reports a delta without both measured widths`)
    } else if (Math.abs(Math.abs(before - after) - evidence.deltaPx) > 0.01) {
      errors.push(`${label} delta does not match the recorded advance widths`)
    }
    if (evidence.identical !== (evidence.deltaPx < 0.01)) {
      errors.push(`${label} identical flag disagrees with the measured delta`)
    }
    if (evidence.sameFamily && evidence.deltaPx > 0.01) {
      errors.push(`${label} same-family evidence must not report a substitution delta`)
    }
  }
  return errors
}
