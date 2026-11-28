// @vitest-environment jsdom
import { describe, expect, it, vi } from 'vitest'
import { Editor } from '@tiptap/core'
import StarterKit from '../../src/shared/editor-starter-kit'
const storage = new Map<string, string>()
vi.stubGlobal('localStorage', {
  getItem: (key: string) => storage.get(key) || null,
  setItem: (key: string, value: string) => storage.set(key, value),
  removeItem: (key: string) => storage.delete(key),
  clear: () => storage.clear()
})
const { useAppStore } = await import('../../src/renderer/store/app-store')
const { captureDocumentSnapshot, saveDocumentFile } = await import('../../src/renderer/utils/document-persistence')

describe('structured save snapshot routing', () => {
  it('captures a detached tab model while the editor is unmounted and invalidates it on external HTML replacement', () => {
    const model = { type: 'doc', content: [{ type: 'paragraph', content: [{ type: 'text', text: 'original' }] }] }
    useAppStore.setState({
      editor: null, documentContent: '<p>original</p>', activeTabId: 'origin',
      docTabs: [{ id: 'origin', title: 'Origin', filePath: null, content: '<p>original</p>', model, isDirty: false, documentId: 'original-id' }]
    })
    const snapshot = captureDocumentSnapshot('<p>original</p>')!
    expect(snapshot.model).toEqual(model)
    expect(snapshot.model).not.toBe(model)
    useAppStore.getState().setDocumentContent('<p>replacement</p>')
    expect(useAppStore.getState().docTabs[0].model).toBeUndefined()
  })
  it('normalizes derived HTML without marking the canonical model dirty or clearing save errors', () => {
    const model = { type: 'doc', content: [{ type: 'paragraph' }] }
    useAppStore.setState({
      activeTabId: 'origin', documentContent: '<p></p>', isDirty: false, saveStatus: 'error', saveError: 'Retain',
      docTabs: [{ id: 'origin', title: 'Origin', filePath: null, content: '<p></p>', model, isDirty: false }]
    })
    useAppStore.getState().syncDocumentProjection('<p class="derived"></p>', model)
    expect(useAppStore.getState().isDirty).toBe(false)
    expect(useAppStore.getState().saveError).toBe('Retain')
    expect(useAppStore.getState().docTabs[0].model).toEqual(model)
  })
  it('sends the captured model, not newer editor content, after an asynchronous save dialog', async () => {
    const editor = new Editor({ extensions: [StarterKit], content: '<p>original</p>' })
    const saveFile = vi.fn().mockResolvedValue({ success: true })
    Object.defineProperty(window, 'wordapp', { configurable: true, value: { file: { saveFile } } })
    useAppStore.setState({
      editor, documentContent: editor.getHTML(), activeTabId: 'origin',
      docTabs: [{ id: 'origin', title: 'Origin', filePath: null, content: editor.getHTML(), isDirty: true, documentId: 'original-id' }]
    })
    try {
      const html = editor.getHTML()
      const snapshot = captureDocumentSnapshot(html)
      editor.commands.insertContentAt(1, 'newer ')
      await saveDocumentFile('saved.html', html, snapshot)
      expect(saveFile).toHaveBeenCalledWith('saved.html', html, expect.objectContaining({ documentId: 'original-id' }))
      expect(JSON.stringify(saveFile.mock.calls[0][2].model)).not.toContain('newer')
    } finally {
      editor.destroy()
      useAppStore.setState({ editor: null })
      Object.defineProperty(window, 'wordapp', { configurable: true, value: undefined })
    }
  })
  it('isolates copied file/sidecar identities while allowing the original path to reopen', () => {
    localStorage.clear()
    const state = useAppStore.getState()
    const first = state.addDocTab({ title: 'Original', filePath: 'original.html', documentId: 'shared-id', content: '<p>same</p>', isDirty: false })
    const second = state.addDocTab({ title: 'Copy', filePath: 'copied.html', documentId: 'shared-id', content: '<p>same</p>', isDirty: false })
    const tabs = useAppStore.getState().docTabs
    expect(tabs.find((tab) => tab.id === first)?.documentId).toBe('shared-id')
    expect(tabs.find((tab) => tab.id === second)?.documentId).not.toBe('shared-id')
  })
})
