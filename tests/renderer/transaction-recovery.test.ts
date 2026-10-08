// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { Editor } from '@tiptap/core'
import { StarterKit } from '@tiptap/starter-kit'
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
})
