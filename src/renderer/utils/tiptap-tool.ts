import type { Editor } from '@tiptap/core'
import type { TiptapToolInput } from '../../shared/tiptap-tool-types'

/** Build on one draft transaction. Validation failure never dispatches partial work. */
export function applyTiptapOps(editor: Editor, input: TiptapToolInput): void {
  if (!Array.isArray(input.ops) || !input.ops.length || input.ops.length > 100) {
    throw new Error('Expected 1–100 document operations')
  }
  const chain = editor.chain()
  for (const op of input.ops) {
    chain.command(({ tr, state }) => {
      const position = (value: unknown): number => {
        if (!Number.isInteger(value) || (value as number) < 0 || (value as number) > tr.doc.content.size) {
          throw new Error('Invalid document position')
        }
        return value as number
      }
      const text = (value: unknown): string => {
        if (typeof value !== 'string' || value.length > 1_000_000) throw new Error('Invalid operation text')
        return value
      }
      const range = (from: number, to: number) => {
        position(from); position(to)
        if (from > to) throw new Error('Invalid document range')
      }
      const paragraph = (value: unknown) => {
        const content = text(value)
        return state.schema.nodes.paragraph.create(null, content ? state.schema.text(content) : undefined)
      }
      switch (op.type) {
        case 'insert_text': {
          const pos = op.pos === undefined ? tr.selection.from : position(op.pos)
          tr.insertText(text(op.text), pos)
          break
        }
        case 'replace_range':
          range(op.from, op.to)
          tr.insertText(text(op.text), op.from, op.to)
          break
        case 'add_heading': {
          if (![1, 2, 3].includes(op.level)) throw new Error('Unsupported heading level')
          const value = text(op.text)
          tr.replaceSelectionWith(state.schema.nodes.heading.create({ level: op.level }, value ? state.schema.text(value) : undefined))
          break
        }
        case 'add_paragraph':
          tr.replaceSelectionWith(paragraph(op.text))
          break
        case 'bullet_list':
          if (!Array.isArray(op.items) || !op.items.length || op.items.length > 1000) throw new Error('Invalid list items')
          tr.replaceSelectionWith(state.schema.nodes.bulletList.create(null,
            op.items.map((item) => state.schema.nodes.listItem.create(null, paragraph(item)))))
          break
        case 'bold':
        case 'italic':
          range(op.from, op.to)
          tr.addMark(op.from, op.to, state.schema.marks[op.type].create())
          break
        default:
          throw new Error(`Unsupported operation: ${(op as { type: string }).type}`)
      }
      return true
    })
  }
  if (!chain.run()) throw new Error('Document operations could not be applied')
}
