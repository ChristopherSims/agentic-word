import type { Editor } from '@tiptap/core'
import { useAppStore } from '../store/app-store'

const streams = new WeakMap<Editor, { id: string; ordinal: number; pending: number; failed: boolean }>()

/**
 * Authoritative projection of the tab being published, already serialized by
 * the caller from the same document state.
 *
 * The typing hot path already produces the block-granular, bit-identical
 * equivalent of `editor.getHTML()`/`editor.getJSON()` for the durable store
 * projection. Passing it through keeps the journal payload, its ordinal, its
 * ordering and the per-call detachment exactly as before while removing two
 * full-document walks from every keystroke. The value must be the projection of
 * the document state at call time — never a deferred or coalesced snapshot.
 */
export interface PublishedTabSnapshot {
  content: string
  model: Record<string, unknown>
}

/** Invoke immediately in transaction order, not through the statistics/backup debounce. */
export function publishEditorTransaction(editor: Editor, tabId: string, snapshot?: PublishedTabSnapshot): void {
  const state = useAppStore.getState()
  if (!state.autoBackupEnabled) { streams.delete(editor); return }
  const tab = state.docTabs.find(tab => tab.id === tabId)
  if (state.activeTabId !== tabId || !tab?.documentId || tab.type === 'storyboard' || state.isDocumentProtected(tab.documentId)) return
  if (!window.wordapp?.recovery?.recordEdit) return
  let stream = streams.get(editor)
  if (!stream) {
    stream = { id: crypto.randomUUID(), ordinal: 0, pending: 0, failed: false }
    streams.set(editor, stream)
  }
  if (stream.failed) return
  const owned = stream
  const fail = (message: string) => {
    if (owned.failed) return
    owned.failed = true
    useAppStore.getState().addToast('error', `Edit recovery stopped: ${message}. Save your work manually.`)
  }
  if (owned.pending >= 64) { fail('journal backlog exceeded'); return }
  try {
    const documents = state.docTabs
      .filter(candidate => candidate.type !== 'storyboard' && candidate.documentId &&
        (candidate.isDirty || candidate.id === tabId) && !state.isDocumentProtected(candidate.documentId))
      .map(candidate => candidate.id === tabId
        ? { documentId: tab.documentId!, title: tab.title, content: snapshot?.content ?? editor.getHTML(), model: snapshot?.model ?? editor.getJSON() }
        : { documentId: candidate.documentId!, title: candidate.title, content: candidate.content, model: candidate.model })
    const id = crypto.randomUUID()
    const edit = structuredClone({ id, editorId: owned.id, documentId: tab.documentId, ordinal: ++owned.ordinal, documents })
    owned.pending++
    void window.wordapp.recovery.recordEdit(edit).then(result => {
      if (!result.success || result.id !== id || !Number.isSafeInteger(result.sequence)) fail(result.error || 'invalid journal acknowledgment')
    }, error => fail(error instanceof Error ? error.message : 'journal publication failed')).finally(() => { owned.pending-- })
  } catch (error) {
    fail(error instanceof Error ? error.message : 'journal capture failed')
  }
}
