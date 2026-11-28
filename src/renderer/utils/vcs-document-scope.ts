import { useAppStore } from '../store/app-store'
import type { VcsHistorySnapshot, VcsSnapshotView } from '../../shared/vcs-snapshot'
import { hashDocumentContent } from '../../shared/document-hash'
import { throwIfIpcError } from '../utils'

export interface VcsDocumentScope {
  tabId: string
  documentId: string
  content: string
  branch: string
  editorDocument?: unknown
}

export function captureVcsDocument(): VcsDocumentScope {
  const state = useAppStore.getState()
  return { tabId: state.activeTabId, documentId: state.getActiveDocumentId(), content: state.documentContent, branch: state.currentBranch,
    editorDocument: state.editor?.state?.doc }
}

export function assertVcsDocument(scope: VcsDocumentScope, checkContent = true): void {
  const state = useAppStore.getState()
  if (state.activeTabId !== scope.tabId || state.getActiveDocumentId() !== scope.documentId ||
      state.currentBranch !== scope.branch || (checkContent && (state.documentContent !== scope.content ||
        (scope.editorDocument !== undefined && state.editor?.state?.doc !== scope.editorDocument)))) {
    throw new Error('Document or branch changed while the version-control operation was pending; its result was not applied')
  }
}

export function applyVcsContent(scope: VcsDocumentScope, content: unknown): void {
  assertVcsDocument(scope)
  if (typeof content !== 'string') throw new Error('Version-control operation returned invalid document content')
  const state = useAppStore.getState()
  state.setDocumentContent(content)
}

const pendingApplications = new Set<string>()
/** Prepare before backend mutation; success requires an exact live-editor receipt. */
export async function coordinateVcsContent<T>(
  scope: VcsDocumentScope, summary: string, operation: () => Promise<T>,
  select: (result: T) => string | { content: string; model?: Record<string, unknown> } | undefined =
    result => typeof result === 'string' ? result : undefined
): Promise<T> {
  assertVcsDocument(scope)
  if (pendingApplications.has(scope.documentId)) throw new Error('A version application is already pending for this document')
  pendingApplications.add(scope.documentId)
  let prepared: { id: string } | undefined
  try {
    const snapshot = throwIfIpcError(await window.wordapp.vcs.historySnapshot('history'))
    assertVcsDocument(scope)
    prepared = throwIfIpcError(await window.wordapp.vcs.prepareApplication({
      operationId: crypto.randomUUID(), baseContentHash: hashDocumentContent(scope.content),
      expectedRevision: snapshot.revision, summary
    }))
    assertVcsDocument(scope)
    const result = await operation()
    if (result && typeof result === 'object' && typeof (result as { error?: unknown }).error === 'string') throwIfIpcError(result)
    const replacement = select(result)
    if (replacement === undefined) {
      throwIfIpcError(await window.wordapp.vcs.abortApplication(prepared.id, 'No editor replacement was produced'))
      return result
    }
    assertVcsDocument(scope)
    const editor = useAppStore.getState().editor
    if (!editor || editor.getHTML() !== scope.content) throw new Error('Version application editor changed')
    const content = typeof replacement === 'string' ? replacement : replacement.content
    if (typeof replacement !== 'string' && replacement.model) {
      const document = editor.schema.nodeFromJSON(replacement.model)
      document.check()
      let transaction = editor.state.tr.replaceWith(0, editor.state.doc.content.size, document.content)
      for (const [key, value] of Object.entries(document.attrs)) transaction = transaction.setDocAttribute(key, value)
      editor.view.dispatch(transaction)
    } else if (!editor.commands.setContent(content, { emitUpdate: true })) throw new Error('Version application was refused by the editor')
    const applied = editor.getHTML()
    useAppStore.getState().setDocumentContent(applied, editor.getJSON())
    throwIfIpcError(await window.wordapp.vcs.acknowledgeApplication(prepared.id, hashDocumentContent(applied)))
    return result
  } catch (error) {
    // Do not overwrite newer user work to "roll back" an already-published history operation.
    if (prepared) {
      try { throwIfIpcError(await window.wordapp.vcs.abortApplication(prepared.id, (error as Error).message)) } catch { /* Interrupted durable record stays visible for diagnosis. */ }
    }
    throw error
  } finally {
    pendingApplications.delete(scope.documentId)
  }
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
