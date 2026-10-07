// @vitest-environment jsdom
import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { VcsHistorySnapshot } from '../../src/shared/vcs-snapshot'

const storage = new Map<string, string>()
vi.stubGlobal('localStorage', {
  getItem: (key: string) => storage.get(key) ?? null,
  setItem: (key: string, value: string) => storage.set(key, value),
  removeItem: (key: string) => storage.delete(key),
  clear: () => storage.clear()
})
const { useAppStore } = await import('../../src/renderer/store/app-store')
const { captureVcsDocument, assertVcsDocument, applyVcsContent, applyVcsHistorySnapshot } = await import('../../src/renderer/utils/vcs-document-scope')
const snapshot: VcsHistorySnapshot = {
  revision: 'epoch:1', commits: [], branches: [{ name: 'topic', head: '', current: true }],
  currentBranch: 'topic', tags: [{ name: 'tag', commitId: 'id', timestamp: 1 }],
  hooks: { preCommitLint: false, requireCommitMessage: false, protectedBranches: [], commitMessageTemplate: '' },
  protections: [], mergeRequests: [], blame: []
}

beforeEach(() => {
  useAppStore.setState({
    activeTabId: 'origin', currentBranch: 'main', documentContent: '<p>original</p>',
    docTabs: [
      { id: 'origin', documentId: 'origin-id', title: 'Origin', filePath: null, content: '<p>original</p>', isDirty: false },
      { id: 'other', documentId: 'other-id', title: 'Other', filePath: null, content: '<p>other</p>', isDirty: false }
    ]
  })
})

describe('document-bound version-control completions', () => {
  it('publishes aggregate history with one atomic store update', () => {
    const scope = captureVcsDocument()
    const observed: unknown[] = []
    const unsubscribe = useAppStore.subscribe((state) => observed.push([
      state.currentBranch, state.branches[0]?.name, state.vcsTags[0]?.name, state.vcsHooks.requireCommitMessage
    ]))
    try { applyVcsHistorySnapshot(scope, snapshot, 'history') } finally { unsubscribe() }
    expect(observed).toEqual([['topic', 'topic', 'tag', false]])
  })
  it('rejects aggregate history for another document and blame for intervening edits', () => {
    const scope = captureVcsDocument()
    useAppStore.getState().switchDocTab('other')
    expect(() => applyVcsHistorySnapshot(scope, snapshot, 'history')).toThrow('not applied')
    useAppStore.getState().switchDocTab('origin')
    useAppStore.getState().setDocumentContent('<p>new edit</p>')
    expect(() => applyVcsHistorySnapshot(scope, snapshot, 'blame')).toThrow('not applied')
    expect(useAppStore.getState().documentContent).toBe('<p>new edit</p>')
  })
  it('refuses a delayed replacement after switching documents', () => {
    const scope = captureVcsDocument()
    useAppStore.getState().switchDocTab('other')
    expect(() => applyVcsContent(scope, '<p>old response</p>')).toThrow('not applied')
    expect(useAppStore.getState().documentContent).toBe('<p>other</p>')
    expect(useAppStore.getState().docTabs[0].content).toBe('<p>original</p>')
  })
  it('preserves intervening edits and branch changes', () => {
    const scope = captureVcsDocument()
    useAppStore.getState().setDocumentContent('<p>new edit</p>')
    expect(() => applyVcsContent(scope, '')).toThrow('not applied')
    expect(() => assertVcsDocument(scope, false)).not.toThrow()
    useAppStore.setState({ documentContent: scope.content, currentBranch: 'topic' })
    expect(() => applyVcsContent(scope, '')).toThrow('not applied')
  })
  it('rejects invalid content and changed document identity without changing state', () => {
    const scope = captureVcsDocument()
    expect(() => applyVcsContent(scope, undefined)).toThrow('invalid document content')
    useAppStore.setState({ docTabs: useAppStore.getState().docTabs.map((tab) => tab.id === 'origin' ? { ...tab, documentId: 'replaced-id' } : tab) })
    expect(() => applyVcsContent(scope, '<p>replacement</p>')).toThrow('not applied')
    expect(useAppStore.getState().documentContent).toBe(scope.content)
  })
  it('applies a valid empty document to the matching tab and marks it dirty', () => {
    applyVcsContent(captureVcsDocument(), '')
    expect(useAppStore.getState().documentContent).toBe('')
    expect(useAppStore.getState().docTabs[0]).toMatchObject({ content: '', isDirty: true })
    expect(useAppStore.getState().docTabs[1].content).toBe('<p>other</p>')
  })
})
