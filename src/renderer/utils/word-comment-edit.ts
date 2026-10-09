import { isWordAnnotations, isWordCommentText, type WordAnnotations } from '../../shared/ooxml-annotations'

export function editWordCommentText(catalog: WordAnnotations, index: number, text: string): WordAnnotations {
  if (!isWordAnnotations(catalog) || !Number.isInteger(index) || !catalog.comments[index]?.editableBody ||
    !isWordCommentText(text)) throw new Error('This native Word comment body is not editable')
  const next = structuredClone(catalog)
  next.comments[index].text = text
  return next
}
