import { useAppStore } from '../store/app-store'
import { throwIfIpcError } from '../utils'

interface ActiveChat {
  requestId: string
  documentId: string
  sessionId: string
  branch: string
  streamingId: string | null
  unsubscribe: () => void
}
let active: ActiveChat | undefined
export const currentChatRequestId = (): string | undefined => active?.requestId

export function acceptsChatEvent(value: unknown): boolean {
  if (!value || typeof value !== 'object') return false
  const data = value as { chatRequestId?: string; documentId?: string; sessionId?: string }
  return !!active && data.chatRequestId === active.requestId && data.documentId === active.documentId &&
    data.sessionId === active.sessionId && useAppStore.getState().getActiveDocumentId() === active.documentId
}

/**
 * End the active chat request. When `requestId` is supplied it must match the
 * active identity, so a stale completion handler cannot tear down a newer
 * chat that superseded its own request.
 */
export function finishChatRequest(requestId?: string): void {
  if (requestId !== undefined && active?.requestId !== requestId) return
  active?.unsubscribe()
  active = undefined
}

export async function requestChatStream(messages: Array<{ role: string; content: string }>, context: Record<string, unknown>): Promise<void> {
  const state = useAppStore.getState()
  const documentId = state.getActiveDocumentId()
  if (context.documentId !== documentId || context.documentContent !== state.documentContent) throw new Error('Chat document changed before dispatch')
  if (context.currentBranch !== undefined && context.currentBranch !== state.currentBranch) throw new Error('Chat branch changed before dispatch')
  if (context.currentFilePath !== undefined && (context.currentFilePath ?? null) !== state.currentFilePath) throw new Error('Chat file changed before dispatch')
  if (active) void window.wordapp.agent.cancelCompletion(active.requestId).catch(() => {})
  finishChatRequest()
  const identity: ActiveChat = {
    requestId: crypto.randomUUID(), documentId, branch: state.currentBranch,
    streamingId: state.chatStreamingId,
    sessionId: (context.sessionId as string | undefined) ?? state.agentActiveSessionId ?? '',
    unsubscribe: () => {}
  }
  active = identity
  identity.unsubscribe = useAppStore.subscribe(next => {
    if (next.getActiveDocumentId() !== documentId || next.currentBranch !== identity.branch ||
        (next.agentActiveSessionId ?? '') !== identity.sessionId) {
      if (active === identity) {
        finishChatRequest()
        void window.wordapp.agent.cancelCompletion(identity.requestId).catch(() => {})
        if (next.chatStreamingId === identity.streamingId) {
          if (identity.streamingId) next.finalizeStreamingMessage(identity.streamingId)
          next.setChatStreamingId(null)
          next.setChatLoading(false)
          next.setAgentStatus('')
        }
      }
    }
  })
  try {
    const result = await window.wordapp.agent.chatStream(messages, { ...context, currentFilePath: context.currentFilePath ?? undefined, requestId: identity.requestId, sessionId: identity.sessionId || undefined })
    throwIfIpcError(result)
  } catch (error) {
    if (active === identity) finishChatRequest()
    throw error
  }
}
