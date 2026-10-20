import { expect, it } from 'vitest'
import { isPlainInlineSuggestion } from '../../src/renderer/utils/inline-suggestion-text'

it('accepts prose, mathematical comparisons and ordinary quoted identifiers', () => {
  for (const text of ['Continue on the next page.', 'If x < y, then y > x.', '"ec3ca019-8150-4413-93b4-0e6cdbd2a1f2"']) {
    expect(isPlainInlineSuggestion(text)).toBe(true)
  }
})
it('refuses leaked source attributes, including truncated metadata', () => {
  for (const text of ['"ec3ca019-8150-4413-93b4-0e6cdbd2a1f2" data-page-', 'data-word-block="id"', '<p>second page</p>', '  ']) {
    expect(isPlainInlineSuggestion(text)).toBe(false)
  }
})
