import type { Selection } from '@tiptap/pm/state'

const ORDINARY_INLINE_TYPES = new Set(['text', 'hardBreak', 'inlinePageBreak'])

/** The initial native adapter owns one ordinary body paragraph at a time. */
export function canAuthorInlinePageBreak(selection: Selection): boolean {
  const { $from, $to } = selection
  const sections = $from.doc.attrs.wordSections?.sections
  if (Array.isArray(sections) && sections.some(section => section?.columns?.count > 1)) return false
  if ($from.depth !== 1 || $to.depth !== 1 || !$from.sameParent($to) ||
    $from.parent.type.name !== 'paragraph' || $from.parent.attrs.wordNumbering != null ||
    $from.parent.attrs.wordNumberingLabel != null) return false
  // A lone break reimports as the legacy block pageBreak. Keep this control
  // inside a text paragraph rather than authoring an ambiguous source shape.
  let offset = 0
  let remaining = false
  for (let index = 0; index < $from.parent.childCount; index++) {
    const child = $from.parent.child(index)
    if (!ORDINARY_INLINE_TYPES.has(child.type.name)) return false
    const end = offset + child.nodeSize
    if (child.isText && !remaining) {
      const text = child.text ?? ''
      remaining = $from.pos === $to.pos || end <= $from.parentOffset || offset >= $to.parentOffset
        ? /\S/.test(text)
        : /\S/.test(text.slice(0, Math.max(0, $from.parentOffset - offset))) ||
          /\S/.test(text.slice(Math.max(0, $to.parentOffset - offset)))
    }
    offset = end
  }
  return remaining
}
