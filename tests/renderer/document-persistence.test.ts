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
const { captureDocumentSnapshot, saveDocumentFile, newDocument, openDocument, saveActiveDocument, scheduleAutoSave } = await import('../../src/renderer/utils/document-persistence')

describe('document operations', () => {
  const draft = '<p>draft</p>'
  const path = 'C:/docs/report.docx'
  const model = { type: 'doc', content: [{ type: 'paragraph', content: [{ type: 'text', text: 'draft' }] }] }
  function setup() {
    const file = { saveFile: vi.fn().mockResolvedValue({ success: true }), saveDialog: vi.fn().mockResolvedValue(null), importDocx: vi.fn() }
    Object.defineProperty(window, 'wordapp', { configurable: true, value: { file } })
    useAppStore.setState({
      autoSaveEnabled: true, vcsAutoCommitOnSave: false, editor: null, activeTabId: 'draft', currentFilePath: path,
      documentContent: draft, isDirty: true, saveStatus: 'dirty',
      docTabs: [{ id: 'draft', title: 'report.docx', documentId: 'report', content: draft, model, filePath: path, isDirty: true }]
    })
    return file
  }

  it('keeps dirty work across New and focuses the original when reopening a Windows path', async () => {
    const file = setup()
    newDocument()
    expect(useAppStore.getState().getActiveDocumentId()).not.toBe('report')
    await openDocument('c:\\DOCS\\report.docx')
    expect(file.importDocx).not.toHaveBeenCalled()
    expect(useAppStore.getState()).toMatchObject({ activeTabId: 'draft', documentContent: draft, isDirty: true })
    expect(useAppStore.getState().docTabs).toHaveLength(2)
  })

  it('accepts and undoes the canonical proposal, refusing to replace newer work', () => {
    setup()
    const replacement = { type: 'doc', content: [{ type: 'paragraph' }] }
    useAppStore.setState({ pendingChanges: [{ id: 'change', documentId: 'report', status: 'pending',
      description: '', toolName: 'edit', args: {}, timestamp: 1, contentBefore: draft, modelBefore: model,
      contentAfter: '<p></p>', modelAfter: replacement }] })
    const state = useAppStore.getState()
    state.acceptPendingChange('change')
    expect(useAppStore.getState().docTabs[0]).toMatchObject({ content: '<p></p>', model: replacement, isDirty: true })
    state.undoLastAcceptedChange()
    expect(useAppStore.getState().docTabs[0]).toMatchObject({ content: draft, model })
    useAppStore.setState({ pendingChanges: [{ ...useAppStore.getState().pendingChanges[0], status: 'pending' }] })
    state.setDocumentContent('<p>newer</p>')
    state.acceptPendingChange('change')
    expect(useAppStore.getState().documentContent).toBe('<p>newer</p>')
  })

  it('does not mark cancelled, PDF or plain text exports as saved', async () => {
    const file = setup()
    expect(await saveActiveDocument('save-as')).toBe(false)
    expect(await saveActiveDocument('save-as', 'out.pdf')).toBe(false)
    expect(file.saveFile).not.toHaveBeenCalled()
    expect(await saveActiveDocument('save-as', 'out.txt')).toBe(false)
    expect(file.saveFile).toHaveBeenCalledTimes(1)
    expect(useAppStore.getState()).toMatchObject({ isDirty: true, currentFilePath: path, printPreviewOpen: true })
  })

  it('coalesces autosaves and keeps model-only edits dirty during a write', async () => {
    const file = setup()
    let finish!: () => void
    file.saveFile.mockImplementation(() => new Promise(resolve => { finish = () => resolve({ success: true }) }))
    const first = saveActiveDocument('auto')
    const second = saveActiveDocument('auto')
    await Promise.resolve()
    useAppStore.getState().setDocumentContent(draft, { ...model, attrs: { revision: 2 } })
    finish()
    await Promise.all([first, second])
    expect(file.saveFile).toHaveBeenCalledTimes(1)
    expect(useAppStore.getState().isDirty).toBe(true)
  })

  it('respects timer and blur preferences and unregisters both', async () => {
    const file = setup()
    vi.useFakeTimers()
    const stop = scheduleAutoSave(10000, true)
    try {
      await vi.advanceTimersByTimeAsync(9999)
      expect(file.saveFile).not.toHaveBeenCalled()
      await vi.advanceTimersByTimeAsync(1)
      expect(file.saveFile).toHaveBeenCalledTimes(1)
      useAppStore.getState().setDocumentContent('blur')
      window.dispatchEvent(new Event('blur'))
      await vi.advanceTimersByTimeAsync(0)
      expect(file.saveFile).toHaveBeenCalledTimes(2)
      stop()
      const off = scheduleAutoSave(0, false)
      useAppStore.getState().setDocumentContent('off')
      window.dispatchEvent(new Event('blur'))
      await vi.advanceTimersByTimeAsync(60000)
      off()
      expect(file.saveFile).toHaveBeenCalledTimes(2)
    } finally {
      stop()
      vi.useRealTimers()
    }
  })
})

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
