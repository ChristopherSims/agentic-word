import { isWordNotes } from '../../shared/ooxml-complex-content'
import { formatWordNoteNumber, isWordNoteNumberFormat } from '../../shared/ooxml-page-number'

/** Re-label continuous note streams without changing canonical identities. */
export function projectNativeNoteNumbers(root: ParentNode, catalog: unknown): void {
  if (!isWordNotes(catalog)) return
  for (const kind of ['footnotes', 'endnotes'] as const) {
    const story = catalog[kind]
    if (!story || story.numFmt === undefined) continue
    if (!isWordNoteNumberFormat(story.numFmt)) throw new Error('Source note number format cannot be previewed')
    if (story.numRestart !== undefined && story.numRestart !== 'continuous') {
      throw new Error('Restarted note number labels require section/page occurrence proofs')
    }
    const ids = new Set(story.notes.map(note => note.id))
    const labels = new Map<string, string>()
    let next = story.numStart ?? 1
    for (const reference of Array.from(root.querySelectorAll('footnote-reference,endnote-reference'))) {
      const id = reference.getAttribute('id') ?? ''
      if (!ids.has(id)) continue
      if (!labels.has(id)) labels.set(id, formatWordNoteNumber(next++, story.numFmt))
      reference.setAttribute('number', labels.get(id)!)
    }
    for (const body of Array.from(root.querySelectorAll('.footnote-content,.endnote-content'))) {
      const id = body.getAttribute('data-footnote-id') ?? body.getAttribute('data-endnote-id') ?? ''
      if (labels.has(id)) body.setAttribute('number', labels.get(id)!)
    }
  }
}

/** Display-only projection. Canonical note identities and source bindings stay unchanged. */
export function projectNativeEndnotes(root: ParentNode, catalog: unknown): void {
  if (!isWordNotes(catalog)) return
  const ids = new Set(catalog.endnotes?.notes.map(note => note.id) ?? [])
  for (const reference of Array.from(root.querySelectorAll('footnote-reference'))) {
    if (!ids.has(reference.getAttribute('id') ?? '')) continue
    const projected = reference.ownerDocument.createElement('endnote-reference')
    for (const attribute of Array.from(reference.attributes)) projected.setAttribute(attribute.name, attribute.value)
    projected.innerHTML = reference.innerHTML
    reference.replaceWith(projected)
  }
  for (const body of Array.from(root.querySelectorAll('.footnote-content[data-footnote-id]'))) {
    const id = body.getAttribute('data-footnote-id')!
    if (!ids.has(id)) continue
    body.classList.remove('footnote-content')
    body.classList.add('endnote-content')
    body.setAttribute('data-endnote-id', id)
    body.removeAttribute('data-footnote-id')
  }
}
