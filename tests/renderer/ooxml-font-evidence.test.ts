// @vitest-environment jsdom
import { describe, expect, it } from 'vitest'
import {
  buildFontComparison, buildFontSubstitutionEvidence, collectDeclaredFontFamilies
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
    const unknown = buildFontSubstitutionEvidence('hello', 'Narrow', 'Wide', () => null)
    expect(unknown.deltaPx).toBeNull()
    expect(unknown.identical).toBeNull()
    const same = buildFontSubstitutionEvidence('hi', 'A', 'A', () => ({ widthPx: 16 }))
    expect(same.identical).toBe(true)
  })
})
