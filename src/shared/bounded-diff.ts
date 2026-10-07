import { diffWordsWithSpace } from 'diff'

export function boundedWordDiff(before: string, after: string): Array<{ type: 'same' | 'add' | 'delete'; text: string }> {
  if (before === after) return [{ type: 'same', text: before }]
  const parts = before.length + after.length <= 2_000_000
    ? diffWordsWithSpace(before, after, { timeout: 50, maxEditLength: 10000 }) : undefined
  // A coarse but honest diff is safer than an unbounded LCS allocation or freeze.
  if (!parts) return [{ type: 'delete', text: before }, { type: 'add', text: after }]
  return parts.map((part) => ({ type: part.removed ? 'delete' : part.added ? 'add' : 'same', text: part.value }))
}
