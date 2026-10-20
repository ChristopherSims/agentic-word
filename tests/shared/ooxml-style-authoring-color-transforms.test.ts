/**
 * Shared contract tests for the palette color transform authoring op
 * (`setThemeColorTransforms`): the modeled subset, ST_Percentage integer range,
 * fail-closed validation, the
 * real builder and plan/request integration.
 */
import { describe, expect, it } from 'vitest'
import {
  buildThemeColorTransformsOp, isWordStyleAuthoringOp, isWordStyleAuthoringPlan, isWordStyleAuthoringRequest,
  isWordThemeColorTransformList, WORD_THEME_COLOR_TRANSFORMS
} from '../../src/shared/ooxml-style-authoring'
import { isOoxmlMutationDomainRequest } from '../../src/shared/ooxml-mutation'
import { isWordStyleAssets } from '../../src/shared/ooxml-style-assets'

const CHECKSUM = 'sha256:' + 'ef'.repeat(32)

describe('setThemeColorTransforms shared contract', () => {
  it('shares bounded signed offset values across requests and derived assets', () => {
    for (const kind of WORD_THEME_COLOR_TRANSFORMS) {
      for (const value of [-100001, -100000, -1, 0, 100000, 100001, -0.5, NaN, Infinity]) {
        const transforms = [{ kind, value }]
        const expected = Number.isInteger(value) && value <= 100000 &&
          value >= (kind === 'lumOff' || kind === 'satOff' ? -100000 : 0)
        expect(isWordStyleAuthoringRequest({ version: 1, domain: 'styleAuthoring',
          ops: [{ op: 'setThemeColorTransforms', slot: 'accent1', transforms }] })).toBe(expected)
        expect(isWordStyleAssets({ version: 1, numbering: null, theme: {
          partName: 'word/theme/theme1.xml', checksum: 'a'.repeat(64),
          colors: { accent1: 'FF0000' }, colorTransforms: { accent1: transforms }, fonts: {}
        } })).toBe(expected)
      }
    }
  })

  it('shares saturation domains with the derived asset validator', () => {
    const transforms = ['sat', 'satMod', 'satOff'].map(kind => ({ kind, value: 50000 }))
    const assets = { version: 1, numbering: null, theme: {
      partName: 'word/theme/theme1.xml', checksum: 'a'.repeat(64), colors: { accent1: 'FF0000' },
      colorTransforms: { accent1: transforms }, fonts: {}
    } }
    expect(isWordThemeColorTransformList(transforms)).toBe(true)
    expect(isWordStyleAssets(assets)).toBe(true)
    transforms[0].value = -1
    expect(isWordStyleAssets(assets)).toBe(false)
  })

  it('accepts the modeled subset with integer ST_Percentage values, including clear-all', () => {
    expect(isWordStyleAuthoringOp({ op: 'setThemeColorTransforms', slot: 'accent1', transforms: [] })).toBe(true)
    expect(isWordStyleAuthoringOp({
      op: 'setThemeColorTransforms', slot: 'dk1',
      transforms: [{ kind: 'tint', value: 0 }, { kind: 'alpha', value: 100000 }]
    })).toBe(true)
    expect(isWordThemeColorTransformList(WORD_THEME_COLOR_TRANSFORMS.map(kind => ({ kind, value: 50000 })))).toBe(true)
  })

  it('refuses out-of-range, duplicate, fractional and unmodeled transforms closed', () => {
    const bad: unknown[] = [
      { op: 'setThemeColorTransforms', slot: 'accent1', transforms: [{ kind: 'tint', value: -1 }] },
      { op: 'setThemeColorTransforms', slot: 'accent1', transforms: [{ kind: 'tint', value: 100001 }] },
      { op: 'setThemeColorTransforms', slot: 'accent1', transforms: [{ kind: 'tint', value: 50.5 }] },
      { op: 'setThemeColorTransforms', slot: 'accent1', transforms: [{ kind: 'hueMod', value: 50000 }] },
      { op: 'setThemeColorTransforms', slot: 'accent1',
        transforms: [{ kind: 'tint', value: 50000 }, { kind: 'tint', value: 60000 }] },
      { op: 'setThemeColorTransforms', slot: 'accent1', transforms: [{ kind: 'tint', value: 50000, extra: 1 }] },
      { op: 'setThemeColorTransforms', slot: 'accent1', transforms: [{ kind: 'tint' }] },
      { op: 'setThemeColorTransforms', slot: 'accent1',
        transforms: WORD_THEME_COLOR_TRANSFORMS.concat(['tint' as never]).map(kind => ({ kind, value: 1 })) },
      { op: 'setThemeColorTransforms', slot: 'accent9', transforms: [] },
      { op: 'setThemeColorTransforms', slot: 'accent1' },
      { op: 'setThemeColorTransforms', slot: 'accent1', transforms: [], extra: true }
    ]
    for (const entry of bad) expect(isWordStyleAuthoringOp(entry)).toBe(false)
  })

  it('builds validated ops and throws on invalid input', () => {
    expect(buildThemeColorTransformsOp('accent2', [{ kind: 'lumMod', value: 75000 }, { kind: 'lumOff', value: 10000 }]))
      .toEqual({
        op: 'setThemeColorTransforms', slot: 'accent2',
        transforms: [{ kind: 'lumMod', value: 75000 }, { kind: 'lumOff', value: 10000 }]
      })
    expect(buildThemeColorTransformsOp('hlink', [])).toEqual({ op: 'setThemeColorTransforms', slot: 'hlink', transforms: [] })
    expect(() => buildThemeColorTransformsOp('accent1', [{ kind: 'gamma' as never, value: 1 }]))
      .toThrow(/Invalid theme color transforms/)
    expect(() => buildThemeColorTransformsOp('accent1', [{ kind: 'shade', value: 200000 }]))
      .toThrow(/Invalid theme color transforms/)
  })

  it('flows through plan, request and the unified domain request validators', () => {
    const ops = [
      buildThemeColorTransformsOp('accent1', [{ kind: 'tint', value: 40000 }]),
      buildThemeColorTransformsOp('dk2', [])
    ]
    expect(isWordStyleAuthoringPlan({ version: 1, checksum: CHECKSUM, ops })).toBe(true)
    expect(isWordStyleAuthoringRequest({ version: 1, domain: 'styleAuthoring', ops })).toBe(true)
    expect(isOoxmlMutationDomainRequest({ version: 1, domain: 'styleAuthoring', ops })).toBe(true)
    expect(isWordStyleAuthoringPlan({ version: 1, checksum: CHECKSUM, ops: [{ op: 'setThemeColorTransform' }] })).toBe(false)
  })
})
