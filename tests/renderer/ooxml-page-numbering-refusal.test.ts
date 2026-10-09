// @vitest-environment jsdom
import { describe, expect, it } from 'vitest'
import { canonicalLayoutSections } from '../../src/renderer/utils/ooxml-layout-canonical'
import { DEFAULT_WORD_PAGE_LAYOUT } from '../../src/shared/word-formatting'
import type { WordSection } from '../../src/shared/ooxml-sections'

const PORTRAIT = DEFAULT_WORD_PAGE_LAYOUT
const section = (overrides: Partial<WordSection>): WordSection => ({
  version: 1, layout: PORTRAIT, anchor: -1, ...overrides
})
const catalog = (sections: WordSection[]) => ({ version: 1, sections })

describe('canonical layout refuses opaque source page numbering', () => {
  it('fails closed on the opaque marker instead of inventing a decimal label', () => {
    for (const opaque of [
      // Chapter composite: managed values are valid and imported, but the
      // displayed label ("3-1" style) is beyond the formatter.
      section({ pageNumbering: { start: 2, format: 'lowerRoman' }, pageNumberingOpaque: true }),
      // Unsupported format / malformed start / nonempty content: unmanaged.
      section({ pageNumberingOpaque: true })
    ]) {
      expect(() => canonicalLayoutSections('<p>Body</p>', PORTRAIT, catalog([opaque])))
        .toThrow(/source page numbering this editor cannot model/)
    }
  })

  it('keeps legacy catalogs without the marker on the managed path unchanged', () => {
    const legacy = catalog([
      section({ anchor: 0, pageNumbering: { start: 1, format: 'lowerRoman' } }),
      section({})
    ])
    const result = canonicalLayoutSections('<p>Front</p><p>Body</p>', PORTRAIT, legacy)
    expect(result.sections[0].pageNumberStart).toBe(1)
    expect(result.sections[0].pageNumberFormat).toBe('lowerRoman')
    // Sequential continuation: no restart, inherited format.
    expect(result.sections[1].pageNumberStart).toBeUndefined()
    expect(result.sections[1].pageNumberFormat).toBe('lowerRoman')
    // No declaration anywhere: decimal defaults, no invention.
    const plain = canonicalLayoutSections('<p>Only</p>', PORTRAIT, catalog([section({})]))
    expect(plain.sections[0].pageNumberStart).toBeUndefined()
    expect(plain.sections[0].pageNumberFormat).toBeUndefined()
  })

  it('rejects forged marker values at the shared validator boundary', () => {
    expect(() => canonicalLayoutSections('<p>Body</p>', PORTRAIT,
      catalog([section({ pageNumberingOpaque: false as never })]))).toThrow(/Invalid canonical section catalog/)
    expect(() => canonicalLayoutSections('<p>Body</p>', PORTRAIT,
      catalog([section({ pageNumberingOpaque: 'yes' as never })]))).toThrow(/Invalid canonical section catalog/)
  })
})
