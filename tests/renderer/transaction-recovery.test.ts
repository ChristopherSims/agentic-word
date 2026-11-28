// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { Editor } from '@tiptap/core'
import { StarterKit } from '../../src/shared/editor-starter-kit'
const storage = new Map<string, string>()
vi.stubGlobal('localStorage', {
  getItem: (key: string) => storage.get(key) ?? null,
  setItem: (key: string, value: string) => storage.set(key, value),
  removeItem: (key: string) => storage.delete(key)
})
const { useAppStore } = await import('../../src/renderer/store/app-store')
const { publishEditorTransaction } = await import('../../src/renderer/utils/transaction-recovery')
let editor: Editor
const originalProtected = useAppStore.getState().isDocumentProtected
beforeEach(() => {
  editor = new Editor({ extensions: [StarterKit], content: '<p>first</p>' })
  useAppStore.setState({
    activeTabId: 'one', autoBackupEnabled: true, isDocumentProtected: id => id === 'private',
    docTabs: [
      { id: 'one', documentId: 'document', title: 'Draft', content: '<p>stale</p>', isDirty: false, filePath: null },
      { id: 'private', documentId: 'private', title: 'Private', content: '<p>secret</p>', isDirty: true, filePath: null }
    ]
  })
})
afterEach(() => {
  editor.destroy()
  vi.restoreAllMocks()
  useAppStore.setState({ isDocumentProtected: originalProtected })
  Object.defineProperty(window, 'wordapp', { configurable: true, value: undefined })
})
describe('opt-in transaction publication', () => {
  it('dispatches each edit immediately in order and captures detached canonical models', async () => {
    const recordEdit = vi.fn(async edit => ({ success: true, id: edit.id, sequence: edit.ordinal }))
    Object.defineProperty(window, 'wordapp', { configurable: true, value: { recovery: { recordEdit } } })
    publishEditorTransaction(editor, 'one')
    editor.commands.insertContentAt(1, 'second ')
    publishEditorTransaction(editor, 'one')
    expect(recordEdit).toHaveBeenCalledTimes(2)
    expect(recordEdit.mock.calls.map(call => call[0].ordinal)).toEqual([1, 2])
    expect(recordEdit.mock.calls[0][0].documents).toHaveLength(1)
    expect(JSON.stringify(recordEdit.mock.calls[0][0].documents[0].model)).not.toContain('second')
    expect(JSON.stringify(recordEdit.mock.calls[1][0].documents[0].model)).toContain('second')
    await Promise.resolve()
  })
  it('does not publish disabled, protected or stale-tab transactions', () => {
    const recordEdit = vi.fn()
    Object.defineProperty(window, 'wordapp', { configurable: true, value: { recovery: { recordEdit } } })
    publishEditorTransaction(editor, 'private')
    useAppStore.setState({ activeTabId: 'private' })
    publishEditorTransaction(editor, 'private')
    useAppStore.setState({ activeTabId: 'one', autoBackupEnabled: false })
    publishEditorTransaction(editor, 'one')
    expect(recordEdit).not.toHaveBeenCalled()
  })
  it('reports failed durability once and stops rather than silently skipping failed ordinals', async () => {
    const recordEdit = vi.fn(async () => ({ success: false, error: 'disk unavailable' }))
    Object.defineProperty(window, 'wordapp', { configurable: true, value: { recovery: { recordEdit } } })
    const toast = vi.spyOn(useAppStore.getState(), 'addToast')
    publishEditorTransaction(editor, 'one')
    await Promise.resolve()
    await Promise.resolve()
    publishEditorTransaction(editor, 'one')
    expect(recordEdit).toHaveBeenCalledTimes(1)
    expect(toast).toHaveBeenCalledWith('error', expect.stringContaining('Save your work manually'))
  })

  it('uses the caller-supplied authoritative projection instead of re-walking the document', async () => {
    const recordEdit = vi.fn(async edit => ({ success: true, id: edit.id, sequence: edit.ordinal }))
    Object.defineProperty(window, 'wordapp', { configurable: true, value: { recovery: { recordEdit } } })
    const getHTML = vi.spyOn(editor, 'getHTML')
    const getJSON = vi.spyOn(editor, 'getJSON')
    const model = { type: 'doc', content: [{ type: 'paragraph', content: [{ type: 'text', text: 'projected' }] }] }
    publishEditorTransaction(editor, 'one', { content: '<p>projected</p>', model })
    // The typing hot path already produced this projection: the journal must not
    // walk the whole document again (getHTML + getJSON per keystroke).
    expect(getHTML).not.toHaveBeenCalled()
    expect(getJSON).not.toHaveBeenCalled()
    const published = recordEdit.mock.calls[0][0].documents[0]
    expect(published.content).toBe('<p>projected</p>')
    expect(published.model).toEqual(model)
    // Still a detached clone at call time — later edits cannot reach it.
    expect(published.model).not.toBe(model)
    editor.commands.insertContentAt(1, 'later ')
    expect(JSON.stringify(published.model)).not.toContain('later')
    await Promise.resolve()
  })

  it('keeps journal ordering and per-call detachment for frozen snapshots', async () => {
    const recordEdit = vi.fn(async edit => ({ success: true, id: edit.id, sequence: edit.ordinal }))
    Object.defineProperty(window, 'wordapp', { configurable: true, value: { recovery: { recordEdit } } })
    const frozenModel = Object.freeze({
      type: 'doc',
      attrs: Object.freeze({ wordSections: Object.freeze([{ id: 'section' }]) }),
      content: Object.freeze([Object.freeze({ type: 'paragraph' })])
    }) as Record<string, unknown>
    publishEditorTransaction(editor, 'one', { content: '<p>first</p>', model: frozenModel })
    editor.commands.insertContentAt(1, 'second ')
    publishEditorTransaction(editor, 'one', { content: '<p>second first</p>', model: { type: 'doc', content: [] } })
    expect(recordEdit.mock.calls.map(call => call[0].ordinal)).toEqual([1, 2])
    expect(recordEdit.mock.calls[0][0].documents[0].content).toBe('<p>first</p>')
    expect(recordEdit.mock.calls[1][0].documents[0].content).toBe('<p>second first</p>')
    expect(recordEdit.mock.calls[0][0].documents[0].model).toEqual(frozenModel)
    expect(Object.isFrozen(recordEdit.mock.calls[0][0].documents[0].model)).toBe(false)
    await Promise.resolve()
  })

  it('falls back to live editor state when no projection is supplied', async () => {
    const recordEdit = vi.fn(async edit => ({ success: true, id: edit.id, sequence: edit.ordinal }))
    Object.defineProperty(window, 'wordapp', { configurable: true, value: { recovery: { recordEdit } } })
    const getHTML = vi.spyOn(editor, 'getHTML')
    const getJSON = vi.spyOn(editor, 'getJSON')
    publishEditorTransaction(editor, 'one')
    expect(getHTML).toHaveBeenCalledTimes(1)
    expect(getJSON).toHaveBeenCalledTimes(1)
    expect(recordEdit.mock.calls[0][0].documents[0].content).toBe(editor.getHTML())
    await Promise.resolve()
  })
})
