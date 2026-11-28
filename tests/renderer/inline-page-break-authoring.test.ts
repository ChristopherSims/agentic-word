import { describe, expect, it } from 'vitest'
import { getSchema, Node } from '@tiptap/core'
import StarterKit from '../../src/shared/editor-starter-kit'
import { Table } from '@tiptap/extension-table'
import TableRow from '@tiptap/extension-table-row'
import TableCell from '@tiptap/extension-table-cell'
import TableHeader from '@tiptap/extension-table-header'
import { EditorState, NodeSelection, TextSelection } from '@tiptap/pm/state'
import { WordSourceReferences } from '../../src/shared/word-fidelity'
import { canAuthorInlinePageBreak } from '../../src/renderer/utils/inline-page-break-authoring'

const unsupportedInline = Node.create({ name: 'unsupportedInline', group: 'inline', inline: true, atom: true })
const schema = getSchema([StarterKit, Table, TableRow, TableCell, TableHeader, WordSourceReferences, unsupportedInline])
const paragraph = (attrs = {}) => schema.nodes.paragraph.create(attrs, schema.text('Body text'))
const stateFor = (content: Parameters<typeof schema.nodes.doc.create>[1]) =>
  EditorState.create({ schema, doc: schema.nodes.doc.create(null, content) })

describe('inline page-break authoring scope', () => {
  it('allows a caret or text selection in an ordinary body paragraph', () => {
    const state = stateFor(paragraph())
    expect(canAuthorInlinePageBreak(TextSelection.create(state.doc, 3))).toBe(true)
    expect(canAuthorInlinePageBreak(TextSelection.create(state.doc, 2, 6))).toBe(true)
  })

  it('refuses selections crossing physical paragraphs', () => {
    const state = stateFor([paragraph(), paragraph()])
    expect(canAuthorInlinePageBreak(TextSelection.create(state.doc, 2, 14))).toBe(false)
  })

  it('does not expose the body-only control in headings', () => {
    const state = stateFor(schema.nodes.heading.create({ level: 1 }, schema.text('Heading')))
    expect(canAuthorInlinePageBreak(TextSelection.create(state.doc, 2))).toBe(false)
  })

  it('does not expose the control in nested quotes, lists or table cells', () => {
    const nodes = [
      schema.nodes.blockquote.create(null, paragraph()),
      schema.nodes.bulletList.create(null, schema.nodes.listItem.create(null, paragraph())),
      schema.nodes.table.create(null, schema.nodes.tableRow.create(null, schema.nodes.tableCell.create(null, paragraph())))
    ]
    for (const node of nodes) {
      const state = stateFor(node)
      let pos = 0
      state.doc.descendants((child, offset) => { if (child.isText) pos = offset })
      expect(canAuthorInlinePageBreak(TextSelection.create(state.doc, pos))).toBe(false)
    }
  })

  it('does not expose the control on source-numbered paragraphs', () => {
    const state = stateFor(paragraph({ wordNumbering: { version: 1, numId: '1', ilvl: 0 } }))
    expect(canAuthorInlinePageBreak(TextSelection.create(state.doc, 2))).toBe(false)
    const inherited = stateFor(paragraph({ wordNumberingLabel: '1.' }))
    expect(canAuthorInlinePageBreak(TextSelection.create(inherited.doc, 2))).toBe(false)
  })

  it('does not reinterpret a block node selection as an inline insertion', () => {
    const state = stateFor(paragraph())
    expect(canAuthorInlinePageBreak(NodeSelection.create(state.doc, 0))).toBe(false)
  })

  it('does not offer authoring when a captured section has unsupported columns', () => {
    const doc = schema.nodes.doc.create({
      wordSections: { version: 1, sections: [{ version: 1, anchor: -1, columns: { count: 2 } }] }
    }, paragraph())
    expect(canAuthorInlinePageBreak(TextSelection.create(doc, 2))).toBe(false)
  })

  it('does not turn empty or fully selected text into an ambiguous standalone inline break', () => {
    const empty = stateFor(schema.nodes.paragraph.create())
    expect(canAuthorInlinePageBreak(TextSelection.create(empty.doc, 1))).toBe(false)
    const whitespace = stateFor(schema.nodes.paragraph.create(null, schema.text('   ')))
    expect(canAuthorInlinePageBreak(TextSelection.create(whitespace.doc, 2))).toBe(false)
    const text = stateFor(paragraph())
    expect(canAuthorInlinePageBreak(TextSelection.create(text.doc, 1, 10))).toBe(false)
  })

  it('does not offer the plain adapter on paragraphs containing other inline objects', () => {
    const doc = stateFor(schema.nodes.paragraph.create(null, [schema.text('Body'), schema.nodes.unsupportedInline.create()])).doc
    expect(canAuthorInlinePageBreak(TextSelection.create(doc, 2))).toBe(false)
  })
})
