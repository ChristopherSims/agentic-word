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
  result.requestId = assertOptionalIdentifier(context.requestId, 'requestId')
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

export function validateAgentChatContext(value: unknown): AgentDocumentContext & { cursorContext?: string; streamToDocument?: boolean; skill?: string } {
  const result = validateAgentDocumentContext(value) as AgentDocumentContext & { cursorContext?: string; streamToDocument?: boolean; skill?: string }
  if (!result.requestId) throw new Error('Chat request identity is required')
  const input = value as Record<string, unknown>
  if (input.cursorContext !== undefined) {
    if (typeof input.cursorContext !== 'string' || input.cursorContext.length > 2 * 1024 * 1024) throw new Error('Invalid chat cursor context')
    result.cursorContext = input.cursorContext
  }
  if (input.streamToDocument !== undefined) result.streamToDocument = assertBoolean(input.streamToDocument)
  result.skill = assertOptionalIdentifier(input.skill, 'skill')
  return result
}
