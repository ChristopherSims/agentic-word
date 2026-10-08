import { useAppStore } from '../store/app-store'
import { throwIfIpcError } from '../utils'
import type { AgentSession } from '../types'

let generation = 0
let identity = `${useAppStore.getState().activeTabId}:${useAppStore.getState().getActiveDocumentId()}`
useAppStore.subscribe(state => {
  const next = `${state.activeTabId}:${state.getActiveDocumentId()}`
  if (identity !== next) { identity = next; generation++ }
})
export function captureSessionScope() {
  return { documentId: useAppStore.getState().getActiveDocumentId(), generation }
}
export function isSessionScopeCurrent(scope: ReturnType<typeof captureSessionScope>): boolean {
  return scope.generation === generation && scope.documentId === useAppStore.getState().getActiveDocumentId()
}
export function assertSessionScope(scope: ReturnType<typeof captureSessionScope>): void {
  if (!isSessionScopeCurrent(scope)) throw new Error('Document changed while the session request was pending')
}
let listSequence = 0
export async function refreshDocumentSessions(): Promise<void> {
  const scope = captureSessionScope()
  const sequence = ++listSequence
  const sessions = throwIfIpcError(await window.wordapp.agent.sessionList(scope.documentId))
  if (!isSessionScopeCurrent(scope) || sequence !== listSequence) return
  if (!Array.isArray(sessions) || sessions.some(session => session.documentId !== scope.documentId)) throw new Error('Invalid document-scoped session list')
  useAppStore.getState().setAgentSessions(sessions as AgentSession[])
}
let loadSequence = 0
export async function loadDocumentSession(sessionId: string): Promise<void> {
  const scope = captureSessionScope(), sequence = ++loadSequence
  const state = useAppStore.getState()
  if (!state.agentSessions.some(session => session.id === sessionId && session.documentId === scope.documentId)) throw new Error('Agent session belongs to another document')
  const beforeMessages = state.chatMessages
  const messages = throwIfIpcError(await window.wordapp.agent.sessionMessages(sessionId))
  if (!isSessionScopeCurrent(scope) || sequence !== loadSequence || useAppStore.getState().chatMessages !== beforeMessages) return
  if (!Array.isArray(messages) || messages.some(message => !['user', 'assistant', 'system', 'error'].includes(message.role) || typeof message.content !== 'string')) throw new Error('Invalid session messages')
  // One publication, after ownership and staleness validation.
  useAppStore.setState({
    agentActiveSessionId: sessionId,
    chatMessages: messages.map(message => ({
      id: crypto.randomUUID(), role: message.role as 'user' | 'assistant' | 'system' | 'error',
      content: message.content, streaming: false, timestamp: Date.now()
    }))
  })
}
