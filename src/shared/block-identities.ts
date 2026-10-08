import { Extension, type Editor } from '@tiptap/core'
import { Plugin, type Transaction } from '@tiptap/pm/state'

export const identityNodeTypes = [
  'paragraph', 'heading', 'blockquote', 'codeBlock', 'horizontalRule', 'image',
  'table', 'tableRow', 'tableCell', 'tableHeader', 'footnoteContent', 'pageBreak',
  'sectionBreak', 'bibliography', 'citationSource', 'assetManifest', 'assetEntry', 'wordPreservedBlock'
]
const identityTypes = new Set(identityNodeTypes)
export const isBlockIdentity = (value: unknown): value is string =>
  typeof value === 'string' && /^[a-zA-Z0-9_-]{1,128}$/.test(value)

function assign(tr: Transaction): Transaction | null {
  const seen = new Set<string>()
  tr.doc.descendants((node, pos) => {
    if (!identityTypes.has(node.type.name)) return
    const id = node.attrs.blockId
    if (isBlockIdentity(id) && !seen.has(id)) { seen.add(id); return }
    const next = crypto.randomUUID()
    seen.add(next)
    tr.setNodeMarkup(pos, undefined, { ...node.attrs, blockId: next }, node.marks)
  })
  return tr.docChanged ? tr : null
}

/** Initial/import normalization is not a user edit or an undo entry. */
export function ensureBlockIdentities(editor: Editor): void {
  const tr = assign(editor.state.tr)
  if (tr) editor.view.dispatch(tr.setMeta('preventUpdate', true).setMeta('block-identities-normalize', true).setMeta('addToHistory', false))
}

/** IDs survive text/format changes; splits and duplicate pasted IDs receive new identities. */
export const BlockIdentities = Extension.create({
  name: 'blockIdentities',
  addGlobalAttributes() {
    return [{
      types: identityNodeTypes,
      attributes: {
        blockId: {
          default: null,
          parseHTML: (element: HTMLElement) => element.getAttribute('data-block-id'),
          renderHTML: (attrs: Record<string, unknown>) =>
            isBlockIdentity(attrs.blockId) ? { 'data-block-id': attrs.blockId } : {}
        }
      }
    }]
  },
  addProseMirrorPlugins() {
    return [new Plugin({
      appendTransaction(transactions, _oldState, newState) {
        if (!transactions.some(tr => tr.docChanged)) return null
        return assign(newState.tr)
      }
    })]
  }
})
