import { createNodeFromContent, type Editor } from '@tiptap/core'

/** TipTap setContent replaces children but not doc attributes. Replace both atomically. */
export function replaceEditorContent(editor: Editor, value: string | Record<string, unknown>, emitUpdate = false): void {
  const doc = typeof value === 'string'
    ? createNodeFromContent(value, editor.schema, { slice: false, parseOptions: { preserveWhitespace: 'full' } })
    : editor.schema.nodeFromJSON(value)
  if (!('attrs' in doc) || doc.type !== editor.schema.topNodeType) throw new Error('Expected a canonical document')
  let transaction = editor.state.tr.replaceWith(0, editor.state.doc.content.size, doc.content)
  Object.entries(doc.attrs).forEach(([key, value]) => { transaction = transaction.setDocAttribute(key, value) })
  editor.view.dispatch(transaction.setMeta('preventUpdate', !emitUpdate))
}
