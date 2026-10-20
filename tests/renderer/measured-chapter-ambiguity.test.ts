// @vitest-environment jsdom
import { describe, expect, it } from 'vitest'
import { chapterPageConflicts } from '../../src/renderer/utils/measured-numbering-layout'

describe('provable chapter-page ambiguity', () => {
  it('resolves identical repeated counters and proves distinct ones ambiguous', () => {
    // The same counter twice on one page is provably unambiguous.
    expect(chapterPageConflicts([
      { style: 1, counter: 2, label: 'II', page: 0 },
      { style: 1, counter: 2, label: 'II', page: 0 }
    ])).toEqual([])
    // Distinct counters of one style on one page are proven ambiguous, with evidence.
    expect(chapterPageConflicts([
      { style: 1, counter: 2, label: 'II', page: 0 },
      { style: 1, counter: 3, label: 'III', page: 0 },
      { style: 2, counter: 1, label: '1', page: 0 }
    ])).toEqual([{ page: 0, style: 1, counters: [2, 3] }])
    // Distinct counters on different pages are not ambiguous.
    expect(chapterPageConflicts([
      { style: 1, counter: 1, label: 'I', page: 0 },
      { style: 1, counter: 2, label: 'II', page: 1 }
    ])).toEqual([])
    // A distinct display label alone (same counter) still proves ambiguity.
    expect(chapterPageConflicts([
      { style: 1, counter: 2, label: 'II', page: 3 },
      { style: 1, counter: 2, label: '2', page: 3 }
    ])).toEqual([{ page: 3, style: 1, counters: [2] }])
  })
})
