import type { Editor } from '@tiptap/core'
import { DOMSerializer } from '@tiptap/pm/model'

export function selectionProposal(editor: Editor, from: number, to: number, expected: string, replacement: string) {
  if (from >= to || editor.state.doc.textBetween(from, to, '\n') !== expected) throw new Error('Selection no longer matches')
  return draftProposal(editor, replacement, from, to)
}

export function insertionProposal(editor: Editor, text: string) {
  return draftProposal(editor, text, editor.state.selection.to, editor.state.selection.to)
}

function draftProposal(editor: Editor, text: string, from: number, to: number) {
  const draft = editor.state.tr.insertText(text, from, to)
  const container = document.createElement('div')
  container.appendChild(DOMSerializer.fromSchema(editor.schema).serializeFragment(draft.doc.content))
  return { contentAfter: container.innerHTML, modelBefore: editor.getJSON(), modelAfter: draft.doc.toJSON() }
}

export function selectionProposalHTML(editor: Editor, from: number, to: number, expected: string, replacement: string): string {
  return selectionProposal(editor, from, to, expected, replacement).contentAfter
}

export function insertionProposalHTML(editor: Editor, text: string): string {
  return insertionProposal(editor, text).contentAfter
}
