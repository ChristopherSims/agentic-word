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

export type FontResolutionStatus = 'available' | 'fallback' | 'unknown'

export interface FontComparisonEntry {
  /** First family in the authored declaration. */
  requested: string
  status: FontResolutionStatus
  /** First family the engine reports as usable (may be the requested one). */
  resolved: string | null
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
    let entry = byRequested.get(requested)
    if (!entry) {
      let resolved: string | null = null
      let sawUnknown = false
      for (const candidate of declaration.candidates) {
        const check = availability(candidate)
        if (check === true) { resolved = candidate; break }
        if (check === null) sawUnknown = true
      }
      entry = {
        requested,
        status: resolved === requested ? 'available' : resolved !== null ? 'fallback' : sawUnknown ? 'unknown' : 'fallback',
        resolved, candidates: [...declaration.candidates], sources: [declaration.source]
      }
      byRequested.set(requested, entry)
    } else if (!entry.sources.includes(declaration.source)) {
      entry.sources.push(declaration.source)
    }
  }
  const entries = [...byRequested.values()]
  return {
    entries,
    unresolved: entries.filter(entry => entry.resolved === null && entry.status === 'fallback').map(entry => entry.requested),
    engineChecked: options?.engineChecked === true
  }
}

export interface FontSubstitutionEvidence {
  text: string
  requested: string
  resolved: string
  requestedWidthPx: number | null
  resolvedWidthPx: number | null
  /** Absolute advance-width difference; null when either measure failed. */
  deltaPx: number | null
  identical: boolean | null
}

export type FontMeasureFn = (text: string, family: string) => { widthPx: number } | null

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
  const before = measure(text, requested)
  const after = measure(text, resolved)
  const deltaPx = before && after ? Math.abs(before.widthPx - after.widthPx) : null
  return {
    text, requested, resolved,
    requestedWidthPx: before ? before.widthPx : null,
    resolvedWidthPx: after ? after.widthPx : null,
    deltaPx,
    identical: deltaPx === null ? null : deltaPx < 0.01
  }
}
