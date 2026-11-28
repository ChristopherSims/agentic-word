import { Node } from '@tiptap/core'
import { Plugin } from '@tiptap/pm/state'
import type { Node as PMNode } from '@tiptap/pm/model'
import type { Editor } from '@tiptap/core'
import type { TrackedChange } from '../../shared/types'
import { Step } from '@tiptap/pm/transform'
import { sha256 } from '@noble/hashes/sha2.js'
import { bytesToHex } from '@noble/hashes/utils.js'

export interface RevisionRecord extends TrackedChange {
  inverseSteps: Record<string, unknown>[]
  afterHash: string
}

function body(doc: PMNode): PMNode {
  const children: PMNode[] = []
  doc.forEach((node) => { if (node.type.name !== 'revisionHistory') children.push(node) })
  return doc.type.create(doc.attrs, children)
}
export function readRevisions(doc: PMNode): RevisionRecord[] {
  let records: RevisionRecord[] = []
  doc.forEach((node) => { if (node.type.name === 'revisionHistory') records = node.attrs.records || [] })
  return records
}
function bodyHash(doc: PMNode): string {
  return bytesToHex(sha256(new TextEncoder().encode(JSON.stringify(body(doc).toJSON()))))
}

/** Reject only against the exact captured revision. Never revert newer work. */
export function resolveRevision(editor: Editor, id: string, reject: boolean): void {
  const records = readRevisions(editor.state.doc)
  const record = records.find((entry) => entry.id === id)
  if (!record || record.accepted || record.rejected) return
  if (reject && bodyHash(editor.state.doc) !== record.afterHash) {
    throw new Error('Reject newer changes first; this revision no longer matches the current document')
  }
  const tr = editor.state.tr
  if (reject) for (const inverse of record.inverseSteps) tr.step(Step.fromJSON(editor.schema, inverse))
  const updated = records.map((entry) => entry.id === id
    ? { ...entry, accepted: !reject, rejected: reject } : entry)
  tr.doc.forEach((node, pos) => {
    if (node.type.name === 'revisionHistory') tr.setNodeMarkup(pos, undefined, { records: updated })
  })
  editor.view.dispatch(tr.setMeta('revision-history', true))
}

/** Durable transaction receipts, including insertions, deletions and formatting. */
export const RevisionHistory = Node.create({
  name: 'revisionHistory',
  group: 'block',
  atom: true,
  selectable: false,
  addOptions() {
    return { enabled: (): boolean => false, author: (): string => 'Author' }
  },
  addAttributes() {
    return {
      records: {
        default: [],
        parseHTML: (element: HTMLElement) => {
          const raw = element.getAttribute('data-revision-history') || '[]'
          if (raw.length > 20 * 1024 * 1024) return []
          try {
            const parsed = JSON.parse(raw)
            return Array.isArray(parsed) ? parsed.filter((entry) =>
              entry && typeof entry.id === 'string' && Array.isArray(entry.inverseSteps) && typeof entry.afterHash === 'string') : []
          } catch { return [] }
        },
        renderHTML: (attrs: { records: RevisionRecord[] }) => ({ 'data-revision-history': JSON.stringify(attrs.records) })
      }
    }
  },
  parseHTML() { return [{ tag: 'div[data-revision-history]' }] },
  renderHTML({ HTMLAttributes }) { return ['div', { ...HTMLAttributes, hidden: 'hidden', contenteditable: 'false' }] },
  addProseMirrorPlugins() {
    const enabled = this.options.enabled
    const author = this.options.author
    return [new Plugin({
      appendTransaction(transactions, oldState, newState) {
        if (!enabled() || !transactions.some((tr) => tr.docChanged) ||
            transactions.some((tr) => tr.getMeta('revision-history') || tr.getMeta('preventUpdate'))) return null
        const before = body(oldState.doc)
        const after = body(newState.doc)
        if (before.eq(after)) return null
        const record: RevisionRecord = {
          id: crypto.randomUUID(),
          inverseSteps: transactions.flatMap((tr) => tr.steps.map((step, index) => step.invert(tr.docs[index]).toJSON())).reverse(),
          afterHash: bodyHash(newState.doc),
          type: before.textContent === after.textContent ? 'format'
            : after.textContent.length > before.textContent.length ? 'insert' : 'delete',
          from: 0, to: after.content.size,
          text: before.textContent === after.textContent ? 'Formatting change' : after.textContent.slice(0, 100),
          author: author(), timestamp: Date.now(), accepted: false, rejected: false
        }
        const records = [...readRevisions(oldState.doc), record]
        const history = newState.schema.nodes.revisionHistory.create({ records })
        const tr = newState.tr
        let oldPos: number | undefined
        newState.doc.forEach((node, pos) => { if (node.type.name === 'revisionHistory') oldPos = pos })
        if (oldPos !== undefined) tr.replaceWith(oldPos, oldPos + newState.doc.nodeAt(oldPos)!.nodeSize, history)
        else tr.insert(newState.doc.content.size, history)
        return tr.setMeta('revision-history', true)
      }
    })]
  }
})
