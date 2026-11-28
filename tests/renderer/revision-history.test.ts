// @vitest-environment jsdom
import { afterEach, describe, expect, it } from 'vitest'
import { Editor } from '@tiptap/core'
import StarterKit from '../../src/shared/editor-starter-kit'
import { RevisionHistory, readRevisions, resolveRevision } from '../../src/renderer/extensions/revision-history'

const editors: Editor[] = []
function create(content = '<p>original</p>') {
  const editor = new Editor({ extensions: [StarterKit, RevisionHistory.configure({ enabled: () => true, author: () => 'Test' })], content })
  editors.push(editor)
  return editor
}
afterEach(() => editors.splice(0).forEach((editor) => editor.destroy()))
describe('durable transaction revisions', () => {
  it('tracks ordinary text insertion and rejection reverses the actual step', () => {
    const editor = create()
    editor.commands.insertContentAt(1, 'new ')
    const records = readRevisions(editor.state.doc)
    expect(records).toHaveLength(1)
    expect(records[0].type).toBe('insert')
    resolveRevision(editor, records[0].id, true)
    expect(editor.getText().trim()).toBe('original')
    expect(readRevisions(editor.state.doc)[0].rejected).toBe(true)
  })
  it('restores deleted marked text after HTML reload', () => {
    const editor = create('<p><strong>original</strong></p>')
    editor.commands.deleteRange({ from: 1, to: 5 })
    const reopened = create(editor.getHTML())
    const records = readRevisions(reopened.state.doc)
    expect(records).toHaveLength(1)
    expect(records[0].type).toBe('delete')
    resolveRevision(reopened, records[0].id, true)
    expect(reopened.getHTML()).toContain('<strong>original</strong>')
  })
  it('tracks and reverses formatting while refusing older rejection over newer work', () => {
    const editor = create()
    editor.commands.setTextSelection({ from: 1, to: 5 })
    editor.commands.setBold()
    const first = readRevisions(editor.state.doc)[0]
    expect(first.type).toBe('format')
    editor.commands.insertContentAt(1, 'later ')
    expect(() => resolveRevision(editor, first.id, true)).toThrow('newer')
    const last = readRevisions(editor.state.doc)[1]
    resolveRevision(editor, last.id, true)
    resolveRevision(editor, first.id, true)
    expect(editor.getHTML()).not.toContain('<strong>')
    expect(editor.getText().trim()).toBe('original')
  })
})
