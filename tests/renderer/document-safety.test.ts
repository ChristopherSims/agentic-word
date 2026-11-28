// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest'
import { Editor } from '@tiptap/core'
import StarterKit from '../../src/shared/editor-starter-kit'
import { PageBreak, CommentMark } from '../../src/renderer/extensions'
import { FootnoteReference } from '../../src/renderer/components/Footnotes'
import { searchDocument } from '../../src/renderer/utils/document-search'
import { applyTiptapOps } from '../../src/renderer/utils/tiptap-tool'
import { applyAgentOperation } from '../../src/renderer/utils/agent-operations'
vi.stubGlobal('localStorage', window.localStorage)
const { useAppStore } = await import('../../src/renderer/store/app-store')

const editors: Editor[] = []
function create(content = '<p>alpha <strong>strong</strong> omega</p>') {
  const editor = new Editor({ extensions: [StarterKit, PageBreak, CommentMark, FootnoteReference], content })
  editors.push(editor)
  return editor
}
afterEach(() => editors.splice(0).forEach((e) => e.destroy()))

describe('document safety', () => {
  it('replaces mapped visible text without touching tags or surrounding marks', () => {
    const editor = create()
    const tr = editor.state.tr
    for (const match of searchDocument(tr.doc, 'strong', false, false, '<safe>')) {
      tr.insertText(match.replacement, match.from, match.to)
    }
    editor.view.dispatch(tr)
    expect(editor.getHTML()).toContain('<strong>&lt;safe&gt;</strong>')
    expect(editor.getText()).toBe('alpha <safe> omega')
  })
  it('finds matches split across marks and does not cross paragraphs', () => {
    const editor = create('<p>al<strong>ph</strong>a</p><p>beta</p>')
    expect(searchDocument(editor.state.doc, 'alpha')).toHaveLength(1)
    expect(searchDocument(editor.state.doc, 'alphabeta')).toHaveLength(0)
    expect(searchDocument(editor.state.doc, '^', true)).toHaveLength(0)
  })
  it('persists schema page breaks and comment IDs', () => {
    const editor = create()
    editor.commands.setTextSelection({ from: 1, to: 6 })
    expect(editor.commands.setCommentMark('thread-1')).toBe(true)
    expect(editor.getHTML()).toContain('data-comment-id="thread-1"')
    editor.commands.setTextSelection(editor.state.doc.content.size - 1)
    expect(editor.commands.insertPageBreak()).toBe(true)
    expect(editor.getJSON().content?.some((n) => n.type === 'pageBreak')).toBe(true)
    const reopened = create(editor.getHTML())
    expect(reopened.getJSON().content?.some((n) => n.type === 'pageBreak')).toBe(true)
  })
  it('preserves footnote bodies across serialization', () => {
    const editor = create()
    editor.commands.insertContent({ type: 'footnoteReference', attrs: { id: 'fn-test', number: 1, content: 'Durable note' } })
    const reopened = create(editor.getHTML())
    expect(JSON.stringify(reopened.getJSON())).toContain('Durable note')
  })
  it('rejects an invalid later operation without applying earlier operations', () => {
    const editor = create()
    const before = editor.getHTML()
    expect(() => applyTiptapOps(editor, { ops: [
      { type: 'insert_text', pos: 1, text: 'first' },
      { type: 'replace_range', from: 999999, to: 999999, text: 'invalid' }
    ] })).toThrow()
    expect(editor.getHTML()).toBe(before)
  })
  it('applies a batch as one undo unit and treats text as text', () => {
    const editor = create()
    const before = editor.getHTML()
    applyTiptapOps(editor, { ops: [
      { type: 'insert_text', pos: 1, text: '<script>' },
      { type: 'insert_text', pos: 1, text: 'second' }
    ] })
    expect(editor.getText()).toContain('second<script>')
    editor.commands.undo()
    expect(editor.getHTML()).toBe(before)
  })
  it('applies generic replacements atomically and respects nth occurrences and regex', () => {
    const editor = create('<p>one one two</p>')
    const before = editor.getHTML()
    expect(() => applyAgentOperation(editor, { type: 'batch', operations: [
      { type: 'replace', search: 'one', replace: 'changed', occurrence: 2 },
      { type: 'replace', search: 'missing', replace: 'bad' }
    ] })).toThrow('not found')
    expect(editor.getHTML()).toBe(before)
    applyAgentOperation(editor, { type: 'replace', search: 'one', replace: '', occurrence: 2 })
    expect(editor.getText()).toBe('one  two')
    applyAgentOperation(editor, { type: 'replace', search: 't.o', useRegex: true, replace: 'three' })
    expect(editor.getText()).toBe('one  three')
  })
  it('rejecting a proposal never restores stale content', () => {
    const state = useAppStore.getState()
    state.setDocumentContent('<p>before</p>')
    const id = state.addPendingChange({ toolName: 'test', args: {}, contentBefore: '<p>before</p>', contentAfter: '<p>after</p>', description: 'test' })
    state.setDocumentContent('<p>newer</p>')
    state.rejectPendingChange(id)
    expect(useAppStore.getState().documentContent).toBe('<p>newer</p>')
  })
  it('accepting a proposal cannot overwrite newer edits or another tab', () => {
    const state = useAppStore.getState()
    state.setDocumentContent('<p>before</p>')
    const id = state.addPendingChange({ toolName: 'test', args: {}, contentBefore: '<p>before</p>', contentAfter: '<p>after</p>', description: 'test' })
    state.addDocTab({ title: 'Other', content: '<p>before</p>', filePath: null, isDirty: false })
    state.acceptPendingChange(id)
    expect(useAppStore.getState().documentContent).toBe('<p>before</p>')
  })
  it('save completion leaves a newer edit dirty and never clears another tab', () => {
    const state = useAppStore.getState()
    state.setDocumentContent('<p>saved snapshot</p>')
    const tab = state.activeTabId
    state.setDocumentContent('<p>newer edit</p>')
    state.markSaved(tab, '<p>saved snapshot</p>')
    expect(useAppStore.getState().isDirty).toBe(true)
    const other = state.addDocTab({ title: 'Other', content: '<p>other</p>', filePath: null, isDirty: true })
    state.markSaved(tab, '<p>newer edit</p>')
    expect(useAppStore.getState().activeTabId).toBe(other)
    expect(useAppStore.getState().isDirty).toBe(true)
  })
})
