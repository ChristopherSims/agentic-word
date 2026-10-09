import { describe, expect, it } from 'vitest'
import { isWordStyleAssets } from '../../src/shared/ooxml-style-assets'
const assets = (transforms: unknown) => ({ version: 1, numbering: null,
  theme: { partName: 'word/theme/theme1.xml', checksum: '0'.repeat(64),
    colors: { accent1: '336699' }, fonts: {}, colorTransforms: { accent1: transforms } } })
describe('source-derived theme transform catalog admission', () => {
  it('admits bounded ordered transforms in the canonical read-only catalog', () => {
    expect(isWordStyleAssets(assets([{ kind: 'lumMod', value: 50000 }, { kind: 'lumOff', value: 10000 }]))).toBe(true)
  })
  it('refuses duplicate, unknown and out-of-bounds transforms', () => {
    expect(isWordStyleAssets(assets([{ kind: 'alpha', value: 1 }, { kind: 'alpha', value: 2 }]))).toBe(false)
    expect(isWordStyleAssets(assets([{ kind: 'gamma', value: 1 }]))).toBe(false)
    expect(isWordStyleAssets(assets([{ kind: 'shade', value: 100001 }]))).toBe(false)
    expect(isWordStyleAssets(assets([{ kind: 'tint', value: 1, authority: 'renderer' }]))).toBe(false)
  })
})
