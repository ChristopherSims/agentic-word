import type { Node } from '@tiptap/pm/model'
import { SafeRegex } from '../../shared/safe-regex'

export interface DocumentMatch { from: number; to: number; text: string; replacement: string }

/** Search visible text, never serialized markup. Do not cross block or atom boundaries. */
export function searchDocument(doc: Node, query: string, regex = false, caseSensitive = false, replacement = ''): DocumentMatch[] {
  if (!query) return []
  if (query.length > 1000) throw new Error('Search pattern is too long')
  const pattern = regex ? query : query.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
  const matches: DocumentMatch[] = []
  doc.descendants((node, pos) => {
    if (!node.isTextblock) return true
    let text = ''
    const positions: number[] = []
    node.descendants((child, offset) => {
      if (child.isText) {
        for (let i = 0; i < child.text!.length; i++) positions.push(pos + 1 + offset + i)
        text += child.text
      } else if (child.isLeaf) {
        positions.push(pos + 1 + offset)
        text += '\uFFFC'
      }
      return false
    })
    const re = new SafeRegex(pattern, caseSensitive ? 'g' : 'gi')
    let match: RegExpExecArray | null
    while ((match = re.exec(text))) {
      if (match[0].length && !match[0].includes('\uFFFC')) {
        matches.push({
          from: positions[match.index], to: positions[match.index + match[0].length - 1] + 1,
          text: match[0],
          replacement: regex ? new SafeRegex(pattern, caseSensitive ? '' : 'i').replace(match[0], replacement) : replacement
        })
        if (matches.length >= 10000) throw new Error('Too many search matches')
      }
      if (!match[0].length) re.lastIndex++
    }
    return false
  })
  return matches
}
