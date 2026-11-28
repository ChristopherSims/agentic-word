export type StoryInline = Record<string, unknown>
export const STORY_INLINE_LIMIT = 64
export type StoryRangeFormat = 'bold' | 'italic' | 'underline' | 'strike' | 'characterStyle' |
  'color' | 'fontFamily' | 'fontSize' | 'highlight'

/** Offsets count Unicode code points in text only. Protected atoms consume no offset. */
export function formatStoryRange(nodes: StoryInline[], from: number, to: number,
  format: StoryRangeFormat, remove: boolean, characterStyle?: string): StoryInline[] {
  const length = nodes.reduce((total, node) => total + (node.type === 'text' ? Array.from(String(node.text ?? '')).length : 0), 0)
  if (!Number.isInteger(from) || !Number.isInteger(to) || from < 0 || to <= from || to > length) {
    throw new Error('Choose a nonempty range within the text (Unicode code-point offsets)')
  }
  if (!['bold', 'italic', 'underline', 'strike', 'characterStyle', 'color', 'fontFamily', 'fontSize', 'highlight'].includes(format)) throw new Error('Unsupported range formatting')
  if (format === 'characterStyle' && !remove && !characterStyle) throw new Error('Choose a captured character style')
  if (!remove && format === 'color' && !/^#[a-fA-F0-9]{6}$/.test(characterStyle ?? '')) throw new Error('Choose a six-digit RGB color')
  if (!remove && format === 'fontFamily' && (!characterStyle?.trim() || characterStyle.length > 128 ||
    !/^[\p{L}\p{N} ._-]+$/u.test(characterStyle))) throw new Error('Choose a single plain font family name')
  if (!remove && format === 'fontSize' && (!/^\d+(?:\.5)?pt$/.test(characterStyle ?? '') ||
    parseFloat(characterStyle!) < 1 || parseFloat(characterStyle!) > 384)) throw new Error('Use 1–384pt in half-point increments')
  if (!remove && format === 'highlight' && !/^#[a-fA-F0-9]{6}$/.test(characterStyle ?? '')) throw new Error('Choose a six-digit highlight RGB color')
  let offset = 0
  const result: StoryInline[] = []
  for (const node of nodes) {
    if (node.type !== 'text') { result.push(node); continue }
    const points = Array.from(String(node.text ?? '')), start = offset
    offset += points.length
    const left = Math.max(0, from - start), right = Math.min(points.length, to - start)
    if (right <= left) { result.push(node); continue }
    if (left > 0) result.push({ ...node, text: points.slice(0, left).join('') })
    let marks = structuredClone((node.marks ?? []) as StoryInline[])
    if (['characterStyle', 'color', 'fontFamily', 'fontSize'].includes(format)) {
      const existing = marks.find(mark => mark.type === 'textStyle')
      marks = marks.filter(mark => mark.type !== 'textStyle')
      const attrs = { ...(existing?.attrs as Record<string, unknown> | undefined) }
      const key = format === 'characterStyle' ? 'characterStyleId' : format
      if (remove) delete attrs[key]
      else attrs[key] = format === 'color' ? characterStyle!.toUpperCase() : characterStyle
      if (Object.keys(attrs).length) marks.push({ type: 'textStyle', attrs })
    } else if (format === 'highlight') {
      marks = marks.filter(mark => mark.type !== 'highlight')
      if (!remove) marks.push({ type: 'highlight', attrs: { color: characterStyle!.toUpperCase() } })
    } else {
      marks = marks.filter(mark => mark.type !== format)
      if (!remove) marks.push({ type: format })
    }
    const selected: StoryInline = { ...node, text: points.slice(left, right).join('') }
    delete selected.marks
    if (marks.length) selected.marks = marks
    result.push(selected)
    if (right < points.length) result.push({ ...node, text: points.slice(right).join('') })
  }
  if (result.length > STORY_INLINE_LIMIT) throw new Error(`Range would exceed ${STORY_INLINE_LIMIT} inline nodes`)
  return result
}

/** Explicit controlled object movement; break positions cannot be crossed. */
export function moveStoryObject(nodes: StoryInline[], at: number, direction: -1 | 1): StoryInline[] {
  const other = at + direction
  if (!Number.isInteger(at) || ![-1, 1].includes(direction) ||
    !['wordField', 'wordStoryImage'].includes(String(nodes[at]?.type)) ||
    !nodes[other] || nodes[other].type === 'hardBreak') throw new Error('Cannot move this object across a line break or boundary')
  const result = [...nodes]
  ;[result[at], result[other]] = [result[other], result[at]]
  return result
}
export function insertStoryObject(nodes: StoryInline[], at: number, node: StoryInline): StoryInline[] {
  if (!Number.isInteger(at) || at < 0 || at > nodes.length || nodes.length >= STORY_INLINE_LIMIT ||
    !['wordField', 'wordStoryImage'].includes(String(node.type))) throw new Error('Cannot insert this inline object')
  return [...nodes.slice(0, at), structuredClone(node), ...nodes.slice(at)]
}

export function insertStoryTextRun(nodes: StoryInline[], at: number): StoryInline[] {
  if (!Number.isInteger(at) || at < 0 || at > nodes.length || nodes.length >= STORY_INLINE_LIMIT) {
    throw new Error('Cannot insert another inline text run')
  }
  return [...nodes.slice(0, at), { type: 'text', text: '' }, ...nodes.slice(at)]
}

/** Only neighboring text nodes can swap; atoms never move or lose their ordering. */
export function moveStoryTextRun(nodes: StoryInline[], at: number, direction: -1 | 1): StoryInline[] {
  const other = at + direction
  if (!Number.isInteger(at) || ![-1, 1].includes(direction) || nodes[at]?.type !== 'text' || nodes[other]?.type !== 'text') {
    throw new Error('Only adjacent text runs can be reordered; inline objects are protected')
  }
  const result = [...nodes]
  ;[result[at], result[other]] = [result[other], result[at]]
  return result
}
