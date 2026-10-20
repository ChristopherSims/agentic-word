import { describe, expect, it } from 'vitest'
import { scrgbToSrgbHex, srgbChannelFromLinear, srgbChannelToLinear, srgbHexToScrgb,
  WORD_DRAWING_EFFECTS_APPROXIMATION, wordDrawingEffectsFidelity,
  wordDrawingEffectsPreview } from '../../src/shared/word-drawing-effects-preview'
import { EMU_PER_PIXEL } from '../../src/shared/ooxml-complex-content'

describe('bounded browser drawing effects', () => {
  it('renders bounded glow and clockwise outer shadow with source opacity', () => {
    expect(wordDrawingEffectsPreview({ version: 1, glow: { radiusEmu: EMU_PER_PIXEL * 4, color: { hex: 'FF0000', alpha: 50000 } },
      outerShadow: { blurRadiusEmu: EMU_PER_PIXEL * 2, distanceEmu: EMU_PER_PIXEL * 6, direction: 5400000, color: { hex: '000000' } }
    })).toBe('filter:drop-shadow(0px 0px 2px rgba(255,0,0,0.5)) drop-shadow(0px 6px 1px rgba(0,0,0,1))')
  })
  it('refuses unmodeled effects and unsafe values instead of interpolating CSS', () => {
    expect(wordDrawingEffectsPreview(null)).toBe('')
    expect(() => wordDrawingEffectsPreview({ version: 1, reflection: {} })).toThrow(/Unsupported/)
    expect(() => wordDrawingEffectsPreview({ version: 1, glow: { radiusEmu: 1, color: { hex: 'url(x)' } } })).toThrow(/Unsupported/)
  })
  it('skips fully transparent and degenerate effects instead of projecting a no-op filter', () => {
    expect(wordDrawingEffectsPreview({ version: 1, glow: { radiusEmu: 0, color: { hex: 'FF0000' } } })).toBe('')
    expect(wordDrawingEffectsPreview({ version: 1, glow: { radiusEmu: EMU_PER_PIXEL * 4, color: { hex: 'FF0000', alpha: 0 } } })).toBe('')
    expect(wordDrawingEffectsPreview({ version: 1, outerShadow: { blurRadiusEmu: 0, distanceEmu: 0, direction: 0, color: { hex: '000000' } } })).toBe('')
    expect(wordDrawingEffectsPreview({ version: 1, outerShadow: { blurRadiusEmu: 0, distanceEmu: 0, direction: 0, color: { hex: '000000', alpha: 0 } } })).toBe('')
    // A degenerate glow must not suppress a real shadow.
    expect(wordDrawingEffectsPreview({ version: 1, glow: { radiusEmu: 0, color: { hex: 'FF0000' } },
      outerShadow: { blurRadiusEmu: EMU_PER_PIXEL * 2, distanceEmu: EMU_PER_PIXEL * 6, direction: 5400000, color: { hex: '000000' } } }))
      .toBe('filter:drop-shadow(0px 6px 1px rgba(0,0,0,1))')
  })
  it('states its bounded approximation explicitly for consumers', () => {
    expect(wordDrawingEffectsFidelity()).toEqual({ mode: 'approximate-browser-filter', note: WORD_DRAWING_EFFECTS_APPROXIMATION })
    expect(WORD_DRAWING_EFFECTS_APPROXIMATION).toMatch(/approximation/)
  })
})

describe('expanded bounded effects', () => {
  it('projects inner shadow as an inset box-shadow declaration', () => {
    expect(wordDrawingEffectsPreview({ version: 1,
      innerShadow: { blurRadiusEmu: EMU_PER_PIXEL * 2, distanceEmu: EMU_PER_PIXEL * 6, direction: 5400000, color: { hex: '000000', alpha: 50000 } } }))
      .toBe('box-shadow:inset 0px 6px 1px rgba(0,0,0,0.5)')
  })
  it('projects soft edges and blur as bounded deterministic blur filters', () => {
    expect(wordDrawingEffectsPreview({ version: 1, softEdge: { radiusEmu: EMU_PER_PIXEL * 8 } })).toBe('filter:blur(2px)')
    expect(wordDrawingEffectsPreview({ version: 1, blur: { radiusEmu: EMU_PER_PIXEL * 3 } })).toBe('filter:blur(3px)')
    expect(wordDrawingEffectsPreview({ version: 1, softEdge: { radiusEmu: 0 }, blur: { radiusEmu: 0 } })).toBe('')
  })
  it('projects a straight-below reflection with its captured distance and opacity', () => {
    expect(wordDrawingEffectsPreview({ version: 1,
      reflection: { distanceEmu: EMU_PER_PIXEL * 4, direction: 5400000, startAlpha: 50000 } }))
      .toBe('-webkit-box-reflect:below 4px linear-gradient(transparent, rgba(0,0,0,0.5))')
    // A fully transparent reflection renders nothing.
    expect(wordDrawingEffectsPreview({ version: 1,
      reflection: { distanceEmu: EMU_PER_PIXEL * 4, direction: 5400000, startAlpha: 0 } })).toBe('')
  })
  it('fails closed for angled reflections, partial captures and shadow anchors/scaling', () => {
    expect(() => wordDrawingEffectsPreview({ version: 1,
      reflection: { distanceEmu: EMU_PER_PIXEL, direction: 0, startAlpha: 50000 } })).toThrow(/direction/)
    expect(() => wordDrawingEffectsPreview({ version: 1, reflection: {} })).toThrow(/Unsupported/)
    expect(() => wordDrawingEffectsPreview({ version: 1,
      outerShadow: { blurRadiusEmu: 0, distanceEmu: EMU_PER_PIXEL, direction: 0, color: { hex: '000000' }, alignment: 'tl' } }))
      .toThrow(/alignment/)
    expect(() => wordDrawingEffectsPreview({ version: 1,
      outerShadow: { blurRadiusEmu: 0, distanceEmu: EMU_PER_PIXEL, direction: 0, color: { hex: '000000' }, scaleX: 50000 } }))
      .toThrow(/scaling/)
    // Centered alignment and no-op scaling stay expressible.
    expect(wordDrawingEffectsPreview({ version: 1,
      outerShadow: { blurRadiusEmu: 0, distanceEmu: EMU_PER_PIXEL, direction: 0, color: { hex: '000000' }, alignment: 'ctr', scaleX: 100000, scaleY: 100000 } }))
      .toBe('filter:drop-shadow(1px 0px 0px rgba(0,0,0,1))')
  })
  it('fails closed for 3-D, DAG and blip effects with explicit reasons', () => {
    expect(() => wordDrawingEffectsPreview({ version: 1, scene3d: {} })).toThrow(/3-D scene effects are not modeled/)
    expect(() => wordDrawingEffectsPreview({ version: 1, sp3d: {} })).toThrow(/3-D shape effects are not modeled/)
    expect(() => wordDrawingEffectsPreview({ version: 1, effectDag: {} })).toThrow(/effect DAGs are not modeled/)
    expect(() => wordDrawingEffectsPreview({ version: 1, blip: {} })).toThrow(/blip fills are picture effects/)
  })
})

describe('sRGB ↔ linear-RGB (scrgbClr) transfer', () => {
  it('round-trips the exact piecewise gamma transfer', () => {
    expect(srgbChannelToLinear(0)).toBe(0)
    expect(srgbChannelFromLinear(0)).toBe(0)
    expect(srgbChannelToLinear(1)).toBeCloseTo(1, 12)
    expect(srgbChannelFromLinear(1)).toBeCloseTo(1, 12)
    // Below/above the segment thresholds.
    expect(srgbChannelToLinear(0.04)).toBeCloseTo(0.04 / 12.92, 12)
    expect(srgbChannelToLinear(0.5)).toBeCloseTo(Math.pow(0.555 / 1.055, 2.4), 12)
    expect(srgbChannelFromLinear(0.002)).toBeCloseTo(0.002 * 12.92, 12)
    for (const value of [0.003, 0.04, 0.25, 0.5, 0.75, 0.99]) {
      expect(srgbChannelFromLinear(srgbChannelToLinear(value))).toBeCloseTo(value, 12)
    }
  })
  it('converts scrgbClr captures to sRGB with exact gamma and validates bounds', () => {
    expect(scrgbToSrgbHex({ r: 100000, g: 100000, b: 100000 })).toBe('FFFFFF')
    expect(scrgbToSrgbHex({ r: 0, g: 0, b: 0 })).toBe('000000')
    expect(scrgbToSrgbHex({ r: 50000, g: 50000, b: 50000 })).toBe('BCBCBC')
    expect(srgbHexToScrgb('FF0000')).toEqual({ r: 100000, g: 0, b: 0 })
    expect(() => scrgbToSrgbHex({ r: 100001, g: 0, b: 0 })).toThrow(/bounded/)
    expect(() => srgbHexToScrgb('red')).toThrow(/hex/)
  })
  it('renders scrgbClr effect colors through the exact transfer', () => {
    expect(wordDrawingEffectsPreview({ version: 1,
      glow: { radiusEmu: EMU_PER_PIXEL * 4, color: { scrgb: { r: 100000, g: 0, b: 0 }, alpha: 50000 } } }))
      .toBe('filter:drop-shadow(0px 0px 2px rgba(255,0,0,0.5))')
    expect(wordDrawingEffectsPreview({ version: 1,
      glow: { radiusEmu: EMU_PER_PIXEL * 4, color: { scrgb: { r: 50000, g: 50000, b: 50000 } } } }))
      .toBe('filter:drop-shadow(0px 0px 2px rgba(188,188,188,1))')
    expect(() => wordDrawingEffectsPreview({ version: 1,
      glow: { radiusEmu: 1, color: { scrgb: { r: -1, g: 0, b: 0 } } } })).toThrow(/Unsupported/)
  })
})
