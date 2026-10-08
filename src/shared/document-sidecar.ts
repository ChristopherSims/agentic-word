export interface DocumentSnapshot {
  /** Selected source path used only for main-owned OOXML preservation, never persisted as authority. */
  sourceFilePath?: string
  documentId?: string
  /** ProseMirror JSON, captured from the same HTML revision being saved. */
  model?: Record<string, unknown>
}

export interface DocumentSidecar {
  format: 'lexicon-document-sidecar'
  version: 1 | 2
  documentId: string
  fileHash: string
  htmlHash: string
  html: string
  model?: Record<string, unknown>
  modelHash?: string
  updatedAt: string
}

export interface OpenedDocument {
  content: string
  filePath: string
  documentId?: string
  warnings?: string[]
  model?: Record<string, unknown>
}
