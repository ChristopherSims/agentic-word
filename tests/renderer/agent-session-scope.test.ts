// @vitest-environment jsdom
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { useAppStore } from '../../src/renderer/store/app-store'
import { refreshDocumentSessions, loadDocumentSession } from '../../src/renderer/utils/agent-session-scope'

const session = (documentId: string) => ({ id: `${documentId}:Default`, documentId, agentName: 'Default',
  systemPrompt: '', messages: [], createdAt: 1, updatedAt: 1 })
beforeEach(() => {
  useAppStore.setState({
    activeTabId: 'first', docTabs: [
      { id: 'first', documentId: 'first-doc', title: 'First', filePath: null, content: '', isDirty: false },
      { id: 'second', documentId: 'second-doc', title: 'Second', filePath: null, content: '', isDirty: false }
    ], agentSessions: [], agentActiveSessionId: null, chatMessages: []
  })
})
describe('document-owned agent workspace sessions', () => {
  it('clears sessions, conversation and task graph selection when the document changes', () => {
    useAppStore.getState().setAgentSessions([session('first-doc')])
    useAppStore.getState().setAgentActiveSessionId('first-doc:Default')
    useAppStore.getState().addChatMessage({ id: 'message', role: 'user', content: 'private first document', timestamp: 1 })
    useAppStore.setState({ activeGraphId: 'first-graph', orchestrationMode: true, activeTaskGraph: [{
      id: 'first-task', graphId: 'first-graph', parentTaskId: null, agentName: 'Writer',
      agentRole: 'writer', title: 'Private task', prompt: 'Private request', status: 'running', dependencies: []
    }] })
    useAppStore.getState().switchDocTab('second')
    expect(useAppStore.getState().agentSessions).toEqual([])
    expect(useAppStore.getState().agentActiveSessionId).toBeNull()
    expect(useAppStore.getState().chatMessages).toEqual([])
    expect(useAppStore.getState().activeGraphId).toBeNull()
    expect(useAppStore.getState().activeTaskGraph).toEqual([])
    expect(useAppStore.getState().orchestrationMode).toBe(false)
    expect(() => useAppStore.getState().setAgentActiveSessionId('first-doc:Default')).toThrow('another document')
  })
  it('drops delayed lists even after switching away and back to the same document', async () => {
    let resolve!: (value: ReturnType<typeof session>[]) => void
    Object.defineProperty(window, 'wordapp', { configurable: true, value: { agent: {
      sessionList: vi.fn(() => new Promise(done => { resolve = done }))
    } } })
    const pending = refreshDocumentSessions()
    useAppStore.getState().switchDocTab('second')
    useAppStore.getState().switchDocTab('first')
    resolve([session('first-doc')]); await pending
    expect(useAppStore.getState().agentSessions).toEqual([])
  })
  it('does not load another document or publish a delayed message response into it', async () => {
    let resolve!: (value: Array<{ role: string; content: string }>) => void
    const sessionMessages = vi.fn(() => new Promise(done => { resolve = done }))
    Object.defineProperty(window, 'wordapp', { configurable: true, value: { agent: { sessionMessages } } })
    useAppStore.getState().setAgentSessions([session('first-doc')])
    const pending = loadDocumentSession('first-doc:Default')
    useAppStore.getState().switchDocTab('second')
    resolve([{ role: 'user', content: 'private first document' }]); await pending
    expect(useAppStore.getState().chatMessages).toEqual([])
    await expect(loadDocumentSession('first-doc:Default')).rejects.toThrow('another document')
    expect(sessionMessages).toHaveBeenCalledOnce()
  })
  it('refreshes and atomically loads only the current document session', async () => {
    const sessionList = vi.fn().mockResolvedValue([session('first-doc')])
    Object.defineProperty(window, 'wordapp', { configurable: true, value: { agent: {
      sessionList, sessionMessages: vi.fn().mockResolvedValue([{ role: 'assistant', content: 'first answer' }])
    } } })
    await refreshDocumentSessions(); await loadDocumentSession('first-doc:Default')
    expect(sessionList).toHaveBeenCalledWith('first-doc')
    expect(useAppStore.getState().agentActiveSessionId).toBe('first-doc:Default')
    expect(useAppStore.getState().chatMessages[0].content).toBe('first answer')
  })
  it('mints a new identity instead of reusing default when the last tab closes', () => {
    useAppStore.getState().closeDocTab('second')
    const before = useAppStore.getState().getActiveDocumentId()
    useAppStore.getState().closeDocTab('first')
    const after = useAppStore.getState().getActiveDocumentId()
    expect(after).not.toBe(before)
    expect(after).not.toBe('default')
  })
})
