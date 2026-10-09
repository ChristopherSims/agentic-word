import { isWordNotes } from '../../shared/ooxml-complex-content'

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
