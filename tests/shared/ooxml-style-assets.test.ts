import { describe, expect, it } from 'vitest'
import { isWordStyleAssets } from '../../src/shared/ooxml-style-assets'

const asset = () => ({
  version: 1, numbering: { version: 1, checksum: 'sha256:' + 'a'.repeat(64), abstracts: [], nums: [] },
  theme: { partName: 'word/theme/theme1.xml', checksum: 'b'.repeat(64), colors: { accent1: '112233' },
    fonts: { major: { latin: 'Arial' }, minor: { latin: 'Calibri' } } }
})

describe('read-only source style assets', () => {
  it('accepts bounded source projections and absent parts', () => {
    expect(isWordStyleAssets(asset())).toBe(true)
    expect(isWordStyleAssets({ version: 1, numbering: null, theme: null })).toBe(true)
  })
  it('rejects unsafe part paths, unknown top-level properties and invalid digest domains', () => {
    for (const path of ['../theme.xml', 'word/../theme.xml', 'https://example.test/theme.xml', 'word/theme/../../theme.xml']) {
      expect(isWordStyleAssets({ ...asset(), theme: { ...asset().theme, partName: path } })).toBe(false)
    }
    expect(isWordStyleAssets({ ...asset(), authority: true })).toBe(false)
    expect(isWordStyleAssets({ ...asset(), theme: { ...asset().theme, checksum: 'sha256:' + 'b'.repeat(64) } })).toBe(false)
    expect(isWordStyleAssets({ ...asset(), numbering: { ...asset().numbering, checksum: 'a'.repeat(64) } })).toBe(false)
  })
  it('rejects non-JSON values, unsafe keys and unbounded source projections', () => {
    expect(isWordStyleAssets({ ...asset(), theme: { ...asset().theme, fonts: { latin: undefined } } })).toBe(false)
    expect(isWordStyleAssets({ ...asset(), numbering: { ...asset().numbering, nums: [NaN] } })).toBe(false)
    expect(isWordStyleAssets({ ...asset(), numbering: { ...asset().numbering, nums: ['x'.repeat(4097)] } })).toBe(false)
    const unsafe = JSON.parse('{"constructor":"bad"}')
    expect(isWordStyleAssets({ ...asset(), theme: { ...asset().theme, fonts: unsafe } })).toBe(false)
  })
})
