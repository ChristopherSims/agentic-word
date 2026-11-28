// @vitest-environment jsdom
import { describe, expect, it } from 'vitest'
import { Editor } from '@tiptap/core'
import { StarterKit } from '../../src/shared/editor-starter-kit'
import { BlockIdentities, ensureBlockIdentities } from '../../src/shared/block-identities'
import { canonicalModelHTML } from '../../src/main/canonical-model'
import { RevisionHistory, readRevisions, resolveRevision } from '../../src/renderer/extensions/revision-history'

describe('stable canonical block identities', () => {
  it('normalizes imports silently and preserves IDs through edits, splits and HTML recreation', () => {
    const editor = new Editor({ extensions: [StarterKit, BlockIdentities], content: '<p>First</p>' })
    try {
      ensureBlockIdentities(editor)
      const original = editor.state.doc.firstChild!.attrs.blockId
      editor.commands.insertContentAt(1, 'New ')
      expect(editor.state.doc.firstChild!.attrs.blockId).toBe(original)
      editor.commands.setTextSelection(3)
      editor.commands.splitBlock()
      const second = editor.state.doc.child(1).attrs.blockId
      expect(second).not.toBe(original)
      expect(editor.state.doc.firstChild!.attrs.blockId).toBe(original)
      const html = canonicalModelHTML(editor.getJSON())
      editor.commands.setContent(html)
      expect(editor.state.doc.child(1).attrs.blockId).toBe(second)
    } finally { editor.destroy() }
  })
  it('rekeys pasted duplicates without changing the existing block identity', () => {
    const editor = new Editor({ extensions: [StarterKit, BlockIdentities], content: '<p data-block-id="same">First</p>' })
    try {
      ensureBlockIdentities(editor)
      editor.commands.insertContentAt(editor.state.doc.content.size, '<p data-block-id="same">Copy</p>')
      expect(editor.state.doc.firstChild!.attrs.blockId).toBe('same')
      expect(editor.state.doc.child(1).attrs.blockId).not.toBe('same')
      expect(() => canonicalModelHTML(editor.getJSON())).not.toThrow()
    } finally { editor.destroy() }
  })
  it('does not track identity initialization and rejects user edits back to the same identity', () => {
    const editor = new Editor({ extensions: [StarterKit, BlockIdentities, RevisionHistory.configure({ enabled: () => true })], content: '<p>First</p>' })
    try {
      ensureBlockIdentities(editor)
      const id = editor.state.doc.firstChild!.attrs.blockId
      expect(readRevisions(editor.state.doc)).toHaveLength(0)
      editor.commands.insertContentAt(1, 'New ')
      const revision = readRevisions(editor.state.doc)[0]
      resolveRevision(editor, revision.id, true)
      expect(editor.state.doc.firstChild!.attrs.blockId).toBe(id)
      expect(editor.state.doc.firstChild!.textContent).toBe('First')
    } finally { editor.destroy() }
  })
})
