export interface DocumentSnapshot {
  documentId?: string
  /** ProseMirror JSON, captured from the same HTML revision being saved. */
  model?: Record<string, unknown>
}

export interface DocumentSidecar {
  format: 'lexicon-document-sidecar'
  version: 1
  documentId: string
  fileHash: string
  htmlHash: string
  html: string
  model?: Record<string, unknown>
  updatedAt: string
}

export interface OpenedDocument {
  content: string
  filePath: string
  documentId?: string
  warnings?: string[]
}
