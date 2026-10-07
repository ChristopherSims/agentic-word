import { diffArrays } from 'diff'
import type { VcsMergeConflict } from './types'

interface Edit { from: number; to: number; lines: string[] }
function edits(base: string[], next: string[]): Edit[] {
  const parts = diffArrays(base, next, { timeout: 100, maxEditLength: 10000 })
  if (!parts) throw new Error('Merge exceeds the bounded diff budget')
  const result: Edit[] = []
  let offset = 0
  for (let i = 0; i < parts.length;) {
    const part = parts[i]
    if (!part.added && !part.removed) { offset += part.value.length; i++; continue }
    const from = offset
    const lines: string[] = []
    while (i < parts.length && (parts[i].added || parts[i].removed)) {
      if (parts[i].removed) offset += parts[i].value.length
      else lines.push(...parts[i].value)
      i++
    }
    result.push({ from, to: offset, lines })
  }
  return result
}
export function threeWayMerge(base: string, ours: string, theirs: string): { content: string; conflicts: VcsMergeConflict[] } {
  if (ours === theirs || theirs === base) return { content: ours, conflicts: [] }
  if (ours === base) return { content: theirs, conflicts: [] }
  const lines = base.split('\n')
  const left = edits(lines, ours.split('\n'))
  const right = edits(lines, theirs.split('\n'))
  const conflicts: VcsMergeConflict[] = []
  const identical = (a: Edit, b: Edit) => a.from === b.from && a.to === b.to && a.lines.join('\n') === b.lines.join('\n')
  for (const a of left) for (const b of right) {
    const overlap = (a.from === a.to && b.from === b.to && a.from === b.from) ||
      (a.from < b.to && b.from < a.to)
    if (overlap && !identical(a, b)) conflicts.push({
      path: `lines ${Math.min(a.from, b.from) + 1}-${Math.max(a.to, b.to)}`,
      ours: a.lines.join('\n'), theirs: b.lines.join('\n'),
      base: lines.slice(Math.min(a.from, b.from), Math.max(a.to, b.to)).join('\n')
    })
  }
  if (conflicts.length) return { content: ours, conflicts }
  const changes = [...left, ...right.filter((b) => !left.some((a) => identical(a, b)))]
    .sort((a, b) => b.from - a.from || (b.to - b.from) - (a.to - a.from))
  for (const edit of changes) lines.splice(edit.from, edit.to - edit.from, ...edit.lines)
  return { content: lines.join('\n'), conflicts: [] }
}
