import type { DocumentSnapshot, OpenedDocument } from '../../shared/document-sidecar'
import { useAppStore } from '../store/app-store'
import { throwIfIpcError } from '../utils'

export function captureDocumentSnapshot(content: string): DocumentSnapshot | undefined {
  const state = useAppStore.getState()
  const editor = state.editor
  const sourceFilePath = state.docTabs.find(entry => entry.id === state.activeTabId)?.filePath ?? undefined
  if (!editor || editor.isDestroyed || editor.getHTML() !== content) {
    const tab = state.docTabs.find(entry => entry.id === state.activeTabId)
    return state.documentContent === content ? { documentId: state.getActiveDocumentId(), sourceFilePath, ...(tab?.model ? { model: structuredClone(tab.model) } : {}) } : undefined
  }
  return { documentId: state.getActiveDocumentId(), sourceFilePath, model: editor.getJSON() }
}

export function saveDocumentFile(filePath: string, content: string, snapshot = captureDocumentSnapshot(content)) {
  return window.wordapp?.file.saveFile(filePath, content, snapshot)
}

export async function openDocumentFile(filePath: string): Promise<OpenedDocument | null | undefined> {
  const result = await window.wordapp?.file.importDocx(filePath)
  throwIfIpcError(result)
  if (!result) return result
  for (const warning of result.warnings || []) useAppStore.getState().addToast('warning', warning)
  return result
}
