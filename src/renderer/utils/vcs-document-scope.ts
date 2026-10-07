import { useAppStore } from '../store/app-store'
import type { VcsHistorySnapshot, VcsSnapshotView } from '../../shared/vcs-snapshot'

export interface VcsDocumentScope {
  tabId: string
  documentId: string
  content: string
  branch: string
}

export function captureVcsDocument(): VcsDocumentScope {
  const state = useAppStore.getState()
  return { tabId: state.activeTabId, documentId: state.getActiveDocumentId(), content: state.documentContent, branch: state.currentBranch }
}

export function assertVcsDocument(scope: VcsDocumentScope, checkContent = true): void {
  const state = useAppStore.getState()
  if (state.activeTabId !== scope.tabId || state.getActiveDocumentId() !== scope.documentId ||
      state.currentBranch !== scope.branch || (checkContent && state.documentContent !== scope.content)) {
    throw new Error('Document or branch changed while the version-control operation was pending; its result was not applied')
  }
}

export function applyVcsContent(scope: VcsDocumentScope, content: unknown): void {
  assertVcsDocument(scope)
  if (typeof content !== 'string') throw new Error('Version-control operation returned invalid document content')
  const state = useAppStore.getState()
  state.setDocumentContent(content)
}

export function applyVcsHistorySnapshot(scope: VcsDocumentScope, snapshot: VcsHistorySnapshot, view: VcsSnapshotView): void {
  assertVcsDocument(scope, view === 'blame')
  useAppStore.setState({
    commits: snapshot.commits, branches: snapshot.branches, currentBranch: snapshot.currentBranch,
    vcsTags: snapshot.tags, vcsHooks: snapshot.hooks,
    ...(view === 'graph' && snapshot.graph ? { graphNodes: snapshot.graph.nodes, vcsGraphEdges: snapshot.graph.edges } : {}),
    ...(view === 'stash' && snapshot.stash ? { vcsStashList: snapshot.stash } : {}),
    ...(view === 'blame' && snapshot.blame ? { vcsBlameData: snapshot.blame } : {})
  })
}
