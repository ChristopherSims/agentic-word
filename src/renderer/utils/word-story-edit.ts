import { Transform } from '@tiptap/pm/transform'
import type { Schema } from '@tiptap/pm/model'
import type { WordStories } from '../../shared/word-stories'

/** Replace only changed text, retaining untouched runs and paragraph metadata. */
export function editStoryParagraph(stories: WordStories, storyIndex: number, paragraphIndex: number,
  value: string, schema: Schema): WordStories {
  const next = structuredClone(stories), story = next.stories[storyIndex]
  if (!story?.model) throw new Error('Preserved Word story is not editable')
  const doc = schema.nodeFromJSON(story.model)
  const paragraph = doc.child(paragraphIndex)
  const old = paragraph.textBetween(0, paragraph.content.size, '', '\n')
  let prefix = 0, suffix = 0
  while (prefix < old.length && prefix < value.length && old[prefix] === value[prefix]) prefix++
  if (prefix && /[\uD800-\uDBFF]/.test(old[prefix - 1])) prefix--
  while (suffix < old.length - prefix && suffix < value.length - prefix &&
    old[old.length - suffix - 1] === value[value.length - suffix - 1]) suffix++
  if (suffix && /[\uDC00-\uDFFF]/.test(old[old.length - suffix])) suffix--
  let position = 1
  for (let index = 0; index < paragraphIndex; index++) position += doc.child(index).nodeSize
  const start = position + prefix, end = position + old.length - suffix
  const marks = doc.resolve(start).marks()
  const inserted = value.slice(prefix, value.length - suffix).split('\n').flatMap((text, index) => [
    ...(index ? [schema.nodes.hardBreak.create(null, null, marks)] : []), ...(text ? [schema.text(text, marks)] : [])
  ])
  story.model = new Transform(doc).replaceWith(start, end, inserted).doc.toJSON()
  return next
}
