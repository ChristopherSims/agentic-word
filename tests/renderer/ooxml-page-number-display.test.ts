import { describe, expect, it } from 'vitest'
import { formatWordPageNumber } from '../../src/shared/ooxml-page-number'

describe('bounded native page-number display', () => {
  it('displays decimal counters including zero without changing the counter', () => {
    expect(formatWordPageNumber(0)).toBe('0')
    expect(formatWordPageNumber(32768)).toBe('32768')
  })

  it('uses Word repeated-letter numbering, not spreadsheet columns', () => {
    expect([1, 26, 27, 28, 52, 53].map(value => formatWordPageNumber(value, 'upperLetter')))
      .toEqual(['A', 'Z', 'AA', 'BB', 'ZZ', 'AAA'])
    expect(formatWordPageNumber(28, 'lowerLetter')).toBe('bb')
  })

  it('renders subtractive Roman digits and inherited counters deterministically', () => {
    expect(formatWordPageNumber(1994, 'upperRoman')).toBe('MCMXCIV')
    expect(formatWordPageNumber(14, 'lowerRoman')).toBe('xiv')
    expect(formatWordPageNumber(4000, 'upperRoman')).toBe('MMMM')
  })

  it('refuses invalid counters, unknown formats and oversized labels', () => {
    for (const value of [-1, 0.5, NaN, Infinity, 1_000_001]) expect(() => formatWordPageNumber(value)).toThrow()
    expect(() => formatWordPageNumber(0, 'lowerRoman')).toThrow()
    expect(() => formatWordPageNumber(0, 'upperLetter')).toThrow()
    expect(() => formatWordPageNumber(1, 'hex' as never)).toThrow()
    expect(() => formatWordPageNumber(1665, 'upperLetter')).toThrow(/budget/)
    expect(() => formatWordPageNumber(1_000_000, 'upperRoman')).toThrow(/budget/)
  })
})
