export interface AgentDocumentContext {
  requestId?: string
  documentId: string
  documentContent: string
  currentBranch?: string
  currentFilePath?: string
  protectedDocument?: boolean
  sessionId?: string
  selection?: string
  storyboardContent?: string
}
