import type { DocumentSnapshot, OpenedDocument } from '../../shared/document-sidecar'
import { documentPathKey, useAppStore } from '../store/app-store'
import { throwIfIpcError } from '../utils'

export function captureDocumentSnapshot(content: string): DocumentSnapshot | undefined {
  const state = useAppStore.getState()
  if (state.documentContent !== content) return undefined
  const tab = state.docTabs.find(entry => entry.id === state.activeTabId)
  const editor = state.editor
  const model = tab?.model ? structuredClone(tab.model)
    : editor && !editor.isDestroyed && editor.getHTML() === content ? editor.getJSON() : undefined
  return { documentId: state.getActiveDocumentId(), sourceFilePath: tab?.filePath ?? undefined, model }
}

export function saveDocumentFile(filePath: string, content: string, snapshot = captureDocumentSnapshot(content)) {
  return window.wordapp?.file.saveFile(filePath, content, snapshot)
}

export function newDocument(): void {
  const state = useAppStore.getState()
  const { defaultFontFamily: font, defaultFontSize: size } = state
  const style = [font && `font-family: ${font}`, size && `font-size: ${size}`].filter(Boolean).join('; ')
  const content = style ? `<p><span style="${style}"></span></p>` : ''
  state.addDocTab({ title: 'Untitled', filePath: null, content, isDirty: false }, { reuseBlank: true })
}

export function importDocument(content: string, title = 'Imported document'): void {
  useAppStore.getState().addDocTab({ title, filePath: null, content, isDirty: true }, { reuseBlank: true })
}

export function showOpenedDocument(result: OpenedDocument): void {
  const state = useAppStore.getState()
  const title = result.filePath.split(/[\\/]/).pop() || 'Untitled'
  state.addDocTab({ title, filePath: result.filePath, documentId: result.documentId,
    content: result.content, model: result.model, isDirty: false }, { reuseBlank: true })
  for (const warning of result.warnings || []) state.addToast('warning', warning)
}

function tabForPath(path: string) {
  const key = documentPathKey(path)
  return useAppStore.getState().docTabs.find(tab =>
    tab.type !== 'storyboard' && tab.filePath && documentPathKey(tab.filePath) === key)
}

export async function openDocument(filePath?: string): Promise<void> {
  try {
    const path = filePath ?? throwIfIpcError(await window.wordapp.file.openDialog())
    if (!path) return
    const existing = tabForPath(path)
    if (existing) {
      useAppStore.getState().switchDocTab(existing.id)
      return
    }
    const result = throwIfIpcError(await window.wordapp.file.importDocx(path))
    if (result) showOpenedDocument(result)
  } catch (error) {
    useAppStore.getState().addToast('error', `Open failed: ${(error as Error).message}`)
  }
}

type SaveMode = 'save' | 'save-as' | 'auto'
const pending = new Map<string, Promise<boolean>>()

export async function saveActiveDocument(mode: SaveMode = 'save', destination?: string): Promise<boolean> {
  const state = useAppStore.getState()
  const id = state.activeTabId
  const current = pending.get(id)
  if (current) {
    if (mode === 'auto') return current
    await current
    const latest = useAppStore.getState()
    if (latest.activeTabId !== id) return false
    if (mode === 'save' && !latest.isDirty) return true
    return saveActiveDocument(mode, destination)
  }
  if (mode === 'auto' && (!state.autoSaveEnabled || !state.currentFilePath || !state.isDirty)) return false
  // Reserve the tab before a native dialog can cause a window blur.
  const task = Promise.resolve().then(async () => {
    if (useAppStore.getState().activeTabId !== id) return false
    const { documentContent: content, currentFilePath } = state
    try {
      const tab = state.docTabs.find(entry => entry.id === id)
      const snapshot = captureDocumentSnapshot(content)
      if (!snapshot) return false
      const path = destination ?? (mode !== 'save-as' && currentFilePath || throwIfIpcError(await window.wordapp.file.saveDialog()))
      if (!path) return false
      if (/\.pdf$/i.test(path)) {
        state.setPrintPreviewOpen(true)
        return false
      }
      const existing = tabForPath(path)
      if (existing && existing.id !== id) throw new Error('This file is already open in another tab.')
      if (useAppStore.getState().activeTabId !== id) return false
      const exportText = /\.txt$/i.test(path) && path !== currentFilePath
      if (!exportText) state.markSaving()
      const result = throwIfIpcError(await saveDocumentFile(path, content, snapshot))
      if (!result) throw new Error('File was not written')
      if (exportText) {
        state.addToast('success', 'Exported plain text. The original document has not been saved.')
        return false
      }
      if (path !== currentFilePath) state.updateDocTab(id, { title: path.split(/[\\/]/).pop(), filePath: path })
      state.markSaved(id, content, path, tab)
      if (mode === 'auto') state.setLastAutoSave(Date.now())
      else if (state.vcsAutoCommitOnSave && content) {
        try {
          throwIfIpcError(await window.wordapp.settings.vcsAutoCommit(`Save: ${new Date().toISOString()}`, content, snapshot.documentId!))
        } catch (error) {
          state.addToast('warning', `File saved, but version history failed: ${(error as Error).message}`)
        }
      }
      return true
    } catch (error) {
      const message = (error as Error).message || 'File was not written'
      state.markSaveFailed(message, id)
      if (mode !== 'auto') state.addToast('error', `Save failed: ${message}`)
      return false
    }
  })
  pending.set(id, task)
  try { return await task } finally { pending.delete(id) }
}

export function scheduleAutoSave(intervalMs: number, onFocusLoss: boolean): () => void {
  const save = () => { void saveActiveDocument('auto') }
  const timer = Number.isSafeInteger(intervalMs) && intervalMs > 0 ? window.setInterval(save, intervalMs) : undefined
  if (onFocusLoss) window.addEventListener('blur', save)
  return () => {
    if (timer !== undefined) window.clearInterval(timer)
    window.removeEventListener('blur', save)
  }
}
