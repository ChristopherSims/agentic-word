// @vitest-environment jsdom
import { describe, expect, it } from 'vitest'
import {
  buildFontComparison, buildFontSubstitutionEvidence, collectDeclaredFontFamilies,
  validateFontComparison, validateFontSubstitutionEvidence,
  type FontComparison
} from '../../src/renderer/utils/ooxml-font-evidence'

describe('declared font collection', () => {
  it('collects families from CSS rules, shorthand, inline styles and font elements', () => {
    const html = '<p style="font-family: \'Cambria\', serif">a</p>' +
      '<span style="font: 12pt/1.5 Georgia, serif">b</span>' +
      '<font face="Courier New">c</font>'
    const css = 'body{font-family:Calibri,"Segoe UI",sans-serif} h1{font:bold 14pt "Times New Roman",serif}'
    const declared = collectDeclaredFontFamilies(html, css)
    const raws = declared.map(entry => entry.raw)
    expect(raws).toContain('Calibri,"Segoe UI",sans-serif')
    expect(raws).toContain('"Times New Roman",serif')
    expect(raws).toContain("'Cambria', serif")
    expect(raws).toContain('Georgia, serif')
    expect(raws).toContain('Courier New')
    const calibri = declared.find(entry => entry.raw.startsWith('Calibri'))!
    expect(calibri.candidates).toEqual(['Calibri', 'Segoe UI', 'sans-serif'])
    expect(calibri.source).toBe('css-rule')
  })

  it('parses quoted families and ignores empty declarations', () => {
    expect(collectDeclaredFontFamilies('<p>x</p>', 'a{font-family:}')).toEqual([])
    const declared = collectDeclaredFontFamilies('<p style="font-family:  Arial  ">x</p>')
    expect(declared[0].candidates).toEqual(['Arial'])
  })
})

describe('font comparison', () => {
  const declared = collectDeclaredFontFamilies('<p style="font-family:Missing,FallbackOne,serif">a</p><p style="font-family:Georgia">b</p>')

  it('resolves the first usable candidate like CSS does', () => {
    const comparison = buildFontComparison(declared, family =>
      family === 'FallbackOne' || family === 'Georgia' ? true : false, { engineChecked: true })
    const missing = comparison.entries.find(entry => entry.requested === 'Missing')!
    expect(missing.status).toBe('fallback')
    expect(missing.resolved).toBe('FallbackOne')
    const georgia = comparison.entries.find(entry => entry.requested === 'Georgia')!
    expect(georgia.status).toBe('available')
    expect(comparison.unresolved).toEqual([])
    expect(comparison.engineChecked).toBe(true)
  })

  it('reports unresolved families and never treats unknown as missing', () => {
    const unresolved = buildFontComparison(declared, () => false)
    expect(unresolved.unresolved).toEqual(['Missing', 'Georgia'])
    const unknown = buildFontComparison(declared, () => null)
    expect(unknown.entries.every(entry => entry.status === 'unknown')).toBe(true)
    expect(unknown.unresolved).toEqual([])
  })
})

describe('font substitution metrics', () => {
  it('reports real measured deltas and nulls when measurement fails', () => {
    const measure = (text: string, family: string) => ({ widthPx: text.length * (family === 'Wide' ? 10 : 8) })
    const evidence = buildFontSubstitutionEvidence('hello', 'Narrow', 'Wide', measure)
    expect(evidence.deltaPx).toBe(10)
    expect(evidence.identical).toBe(false)
    expect(evidence.sameFamily).toBe(false)
    expect(validateFontSubstitutionEvidence(evidence)).toEqual([])
    const unknown = buildFontSubstitutionEvidence('hello', 'Narrow', 'Wide', () => null)
    expect(unknown.deltaPx).toBeNull()
    expect(unknown.identical).toBeNull()
    const same = buildFontSubstitutionEvidence('hi', 'A', 'A', () => ({ widthPx: 16 }))
    expect(same.identical).toBe(true)
    expect(same.sameFamily).toBe(true)
    expect(validateFontSubstitutionEvidence(same)).toEqual([])
  })

  it('never fabricates a zero delta from a failed or bogus advance width', () => {
    // A zero / negative / NaN width is a failed probe, not a zero-width glyph.
    for (const bogus of [0, -3, Number.NaN, Number.POSITIVE_INFINITY]) {
      const evidence = buildFontSubstitutionEvidence('hello', 'Missing', 'Fallback', () => ({ widthPx: bogus }))
      expect(evidence.requestedWidthPx).toBeNull()
      expect(evidence.deltaPx).toBeNull()
      expect(evidence.identical).toBeNull()
      expect(validateFontSubstitutionEvidence(evidence)).toEqual([])
    }
  })

  it('refuses substitution evidence whose delta disagrees with its own widths', () => {
    const forged = {
      ...buildFontSubstitutionEvidence('hello', 'Narrow', 'Wide', () => ({ widthPx: 40 })),
      deltaPx: 99
    }
    expect(validateFontSubstitutionEvidence(forged)).toContain('font substitution "Narrow" -> "Wide" delta does not match the recorded advance widths')
    const forgedIdentical = { ...forged, deltaPx: 0, identical: false }
    expect(validateFontSubstitutionEvidence(forgedIdentical).some(error => /identical flag disagrees/.test(error))).toBe(true)
    const sameFamilyDelta = { ...forged, deltaPx: 5, identical: false, sameFamily: true, resolved: 'Narrow' }
    expect(validateFontSubstitutionEvidence(sameFamilyDelta).some(error => /same-family evidence must not report/.test(error))).toBe(true)
    const missingWidth = { ...forged, requestedWidthPx: null, deltaPx: 4, identical: false }
    expect(validateFontSubstitutionEvidence(missingWidth)).toContain('font substitution "Narrow" -> "Wide" reports a delta without both measured widths')
  })
})

describe('font comparison pitfalls', () => {
  const declared = collectDeclaredFontFamilies('<p style="font-family:Missing,FallbackOne,serif">a</p>')

  it('records a confirmed substitution only when the requested family is measurably absent', () => {
    const confirmed = buildFontComparison(declared, family => family === 'FallbackOne', { engineChecked: true })
    const entry = confirmed.entries[0]
    expect(entry.status).toBe('fallback')
    expect(entry.requestedAvailability).toBe('absent')
    expect(entry.substitutionConfirmed).toBe(true)
    expect(validateFontComparison(confirmed)).toEqual([])
  })

  it('does not turn an unknown requested check into a substitution claim', () => {
    // FallbackOne resolves, but the engine could not tell whether the
    // requested family is present. That must not be reported as a fallback.
    const unverified = buildFontComparison(declared, family => family === 'FallbackOne' ? true : null, { engineChecked: true })
    const entry = unverified.entries[0]
    expect(entry.status).toBe('fallback-unverified')
    expect(entry.requestedAvailability).toBe('unknown')
    expect(entry.resolved).toBe('FallbackOne')
    expect(entry.substitutionConfirmed).toBe(false)
    expect(unverified.unresolved).toEqual([])
    expect(validateFontComparison(unverified)).toEqual([])
  })

  it('refuses a fallback claim that is not backed by a confirmed-absent requested family', () => {
    const forged: FontComparison = {
      engineChecked: true,
      unresolved: [],
      entries: [{
        requested: 'Mystery', status: 'fallback', resolved: 'Georgia',
        requestedAvailability: 'unknown', substitutionConfirmed: true,
        candidates: ['Mystery', 'Georgia', 'serif'], sources: ['inline-style']
      }]
    }
    const errors = validateFontComparison(forged)
    expect(errors).toContain('font "Mystery" claims a fallback without a confirmed-absent requested family')
    expect(errors).toContain('font "Mystery" substitution marker disagrees with the resolution evidence')
  })

  it('refuses a resolved family outside the authored chain and a stale unresolved list', () => {
    const forged: FontComparison = {
      engineChecked: true,
      unresolved: ['Missing'],
      entries: [{
        requested: 'Requested', status: 'fallback', resolved: 'NotInChain',
        requestedAvailability: 'absent', substitutionConfirmed: true,
        candidates: ['Requested', 'Georgia'], sources: ['css-rule']
      }]
    }
    const errors = validateFontComparison(forged)
    expect(errors).toContain('font "Requested" resolved to "NotInChain", which is not in the authored chain')
    expect(errors).toContain('unresolved list disagrees with the per-entry availability evidence')
  })

  it('refuses an availability claim without a confirmed-present requested family', () => {
    const forged: FontComparison = {
      engineChecked: true,
      unresolved: [],
      entries: [{
        requested: 'Georgia', status: 'available', resolved: 'Georgia',
        requestedAvailability: 'unknown', substitutionConfirmed: false,
        candidates: ['Georgia', 'serif'], sources: ['css-rule']
      }]
    }
    expect(validateFontComparison(forged)).toContain('font "Georgia" claims availability without a confirmed-present requested family')
  })
})
