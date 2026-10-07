import type { Editor } from '@tiptap/core'
import { DOMSerializer } from '@tiptap/pm/model'

export function selectionProposalHTML(editor: Editor, from: number, to: number, expected: string, replacement: string): string {
  if (from >= to || editor.state.doc.textBetween(from, to, '\n') !== expected) throw new Error('Selection no longer matches')
  const draft = editor.state.tr.insertText(replacement, from, to)
  const container = document.createElement('div')
  container.appendChild(DOMSerializer.fromSchema(editor.schema).serializeFragment(draft.doc.content))
  return container.innerHTML
}

export function insertionProposalHTML(editor: Editor, text: string): string {
  const draft = editor.state.tr.insertText(text, editor.state.selection.to)
  const container = document.createElement('div')
  container.appendChild(DOMSerializer.fromSchema(editor.schema).serializeFragment(draft.doc.content))
  return container.innerHTML
}
