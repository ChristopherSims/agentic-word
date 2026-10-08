import { useAppStore } from '../store/app-store'
import { captureVcsDocument, assertVcsDocument } from './vcs-document-scope'
import { throwIfIpcError } from '../utils'
import type { AgentDocumentContext } from '../../shared/agent-document-context'

export async function requestStandaloneCompletion<T>(request: (context: AgentDocumentContext) => Promise<T>): Promise<T> {
  const scope = captureVcsDocument()
  const state = useAppStore.getState()
  const requestId = crypto.randomUUID()
  const context: AgentDocumentContext = {
    requestId, documentId: scope.documentId, documentContent: scope.content, currentBranch: scope.branch,
    currentFilePath: state.currentFilePath ?? undefined, sessionId: state.agentActiveSessionId ?? undefined,
    protectedDocument: state.isDocumentProtected(scope.documentId)
  }
  let cancelled = false
  const assertScope = () => {
    assertVcsDocument(scope)
    if (useAppStore.getState().agentActiveSessionId !== state.agentActiveSessionId) throw new Error('Completion session changed')
  }
  const unsubscribe = useAppStore.subscribe(() => {
    try { assertScope() } catch {
      if (!cancelled) {
        cancelled = true
        void window.wordapp?.agent.cancelCompletion(requestId).catch(() => {})
      }
    }
  })
  try {
    const result = await request(context)
    throwIfIpcError(result)
    assertScope()
    if (cancelled) throw new Error('Completion cancelled because the originating document changed')
    return result
  } finally { unsubscribe() }
}
