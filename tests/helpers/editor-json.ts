import type { Editor, JSONContent } from '@tiptap/core'

// These fixtures deliberately inspect heterogeneous canonical nodes, rather
// than assuming Tiptap's default document schema.
export function editorJSON(editor: Editor): JSONContent {
  return editor.getJSON()
}
