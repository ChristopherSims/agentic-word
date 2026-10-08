import type { Editor } from '@tiptap/core'
import DOMPurify from 'dompurify'
import type { AgentEditorOperation } from '../store/app-store'
import { searchDocument } from './document-search'
import { applyTiptapOps } from './tiptap-tool'
import { hashDocumentContent } from '../../shared/document-hash'

export function applyAgentOperation(editor: Editor, operation: AgentEditorOperation): number {
  if (operation.type === 'canonical') {
    if (!operation.model || hashDocumentContent(JSON.stringify(editor.getJSON())) !== operation.baseModelHash) {
      throw new Error('Canonical edit no longer matches the current model')
    }
    const next = editor.schema.nodeFromJSON(operation.model)
    next.check()
    const transaction = editor.state.tr.replaceWith(0, editor.state.doc.content.size, next.content)
    Object.keys(next.attrs).forEach(key => transaction.setDocAttribute(key, next.attrs[key]))
    editor.view.dispatch(transaction)
    return 1
  }
  if (operation.type === 'structured') {
    applyTiptapOps(editor, { ops: operation.tiptapOps! })
    return operation.tiptapOps!.length
  }
  const ops = operation.type === 'batch' ? operation.operations : [operation]
  if (!ops?.length || ops.length > 100) throw new Error('Expected 1–100 operations')
  let affected = 0
  const chain = editor.chain()
  for (const op of ops) chain.command(({ tr, commands }) => {
    if (op.type === 'insert') {
      if (!op.content) throw new Error('Insertion content is required')
      let pos = op.position === 'start' ? 0 : op.position === 'end' ? tr.doc.content.size : tr.selection.from
      if (op.afterElement) {
        let found: number | undefined
        tr.doc.descendants((node, offset) => {
          if (found !== undefined) return false
          if (!node.isTextblock) return true
          if (node.textContent.includes(op.afterElement!)) found = offset + node.nodeSize
          return false
        })
        if (found === undefined) throw new Error('Insertion target was not found')
        pos = found
      }
      if (!commands.insertContentAt(pos, DOMPurify.sanitize(op.content))) throw new Error('Insertion failed')
      affected++
    } else if (op.type === 'replace' || op.type === 'format') {
      let matches = op.search ? searchDocument(tr.doc, op.search, op.useRegex, true, op.replace) : []
      if (op.search && !matches.length) throw new Error('Search target was not found')
      if (op.occurrence !== undefined && (!Number.isInteger(op.occurrence) || op.occurrence < 0)) {
        throw new Error('Invalid occurrence')
      }
      if (op.occurrence && !matches[op.occurrence - 1]) throw new Error('Requested occurrence was not found')
      const targets = op.occurrence ? [matches[op.occurrence - 1]]
        : op.replaceAll || op.occurrence === 0 || op.type === 'format' ? matches : matches.slice(0, 1)
      if (op.type === 'replace') {
        if (!op.search || typeof op.replace !== 'string') throw new Error('Replacement requires search and text')
        for (const match of [...targets].reverse()) tr.insertText(match.replacement, match.from, match.to)
        affected += targets.length
      } else {
        if (!op.format || !Object.keys(op.format).length) throw new Error('Formatting is required')
        const ranges = op.search ? targets : [{ from: 0, to: tr.doc.content.size }]
        for (const range of [...ranges].reverse()) {
          commands.setTextSelection(range)
          const format = op.format
          if (format.bold !== undefined) format.bold ? commands.setBold() : commands.unsetBold()
          if (format.italic !== undefined) format.italic ? commands.setItalic() : commands.unsetItalic()
          if (format.underline !== undefined) format.underline ? commands.setUnderline() : commands.unsetUnderline()
          if (format.color && !commands.setColor(format.color)) throw new Error('Invalid color')
          if (format.heading && (![1, 2, 3].includes(format.heading) || !commands.setHeading({ level: format.heading as 1 | 2 | 3 }))) throw new Error('Invalid heading')
          if (format.list === 'bullet' && !commands.toggleBulletList()) throw new Error('Cannot create bullet list')
          if (format.list === 'ordered' && !commands.toggleOrderedList()) throw new Error('Cannot create ordered list')
        }
        affected += ranges.length
      }
    } else {
      throw new Error('Unsupported document operation')
    }
    return true
  })
  if (!chain.run()) throw new Error('Operation failed')
  return affected
}
