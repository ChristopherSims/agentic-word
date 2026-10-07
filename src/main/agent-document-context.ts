import type { AgentDocumentContext } from '../shared/agent-document-context'
import { assertIdentifier, assertOptionalIdentifier, assertBoolean } from './memory/ipc-validation'

export function validateAgentDocumentContext(value: unknown): AgentDocumentContext {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('Agent document context is required')
  const context = value as Record<string, unknown>
  const documentId = assertIdentifier(context.documentId, 'documentId')
  if (typeof context.documentContent !== 'string' || context.documentContent.length > 16 * 1024 * 1024) {
    throw new Error('Invalid agent document snapshot')
  }
  const result: AgentDocumentContext = { documentId, documentContent: context.documentContent }
  result.currentBranch = assertOptionalIdentifier(context.currentBranch, 'currentBranch')
  result.sessionId = assertOptionalIdentifier(context.sessionId, 'sessionId')
  if (context.protectedDocument !== undefined) result.protectedDocument = assertBoolean(context.protectedDocument, 'protectedDocument')
  for (const field of ['currentFilePath', 'selection', 'storyboardContent'] as const) {
    const text = context[field]
    if (text !== undefined) {
      if (typeof text !== 'string' || text.length > (field === 'currentFilePath' ? 4096 : 2 * 1024 * 1024)) {
        throw new Error(`Invalid agent ${field}`)
      }
      result[field] = text
    }
  }
  return result
}
