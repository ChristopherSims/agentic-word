import type { DocumentSnapshot, OpenedDocument } from '../../shared/document-sidecar'
import { useAppStore } from '../store/app-store'
import { throwIfIpcError } from '../utils'

export function captureDocumentSnapshot(content: string): DocumentSnapshot | undefined {
  const state = useAppStore.getState()
  const editor = state.editor
  if (!editor || editor.isDestroyed || editor.getHTML() !== content) {
    return state.documentContent === content ? { documentId: state.getActiveDocumentId() } : undefined
  }
  return { documentId: state.getActiveDocumentId(), model: editor.getJSON() }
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
