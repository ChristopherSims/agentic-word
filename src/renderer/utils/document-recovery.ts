import type { RecoverySnapshot } from '../../shared/document-recovery'
import { useAppStore } from '../store/app-store'

/** Recover as unsaved copies; never replace a file or an editor already being used. */
export function restoreRecoverySnapshot(snapshot: RecoverySnapshot): boolean {
  if (!Number.isSafeInteger(snapshot.sequence) || !Array.isArray(snapshot.documents)) throw new Error('Invalid recovery snapshot')
  const state = useAppStore.getState()
  const documents = snapshot.documents.filter((doc) => !state.isDocumentProtected(doc.documentId))
  if (!documents.length) return true
  // An abruptly killed renderer can lose Chromium's pending preference write.
  // A valid checkpoint proves prior opt-in, but never overrides an explicit opt-out.
  if (!state.autoBackupEnabled && localStorage.getItem('aw-autoBackupEnabled') === null) {
    state.setAutoBackupEnabled(true)
  }
  if (state.docTabs.length !== 1 || state.isDirty || state.docTabs[0].filePath ||
      !['', '<p></p>'].includes(state.documentContent.trim().replace(/ data-block-id="[a-zA-Z0-9_-]{1,128}"/g, ''))) return false
  const initialTab = state.activeTabId
  for (const doc of documents) {
    const title = doc.title.startsWith('Recovered: ') ? doc.title : `Recovered: ${doc.title}`
    state.addDocTab({ title: title.slice(0, 1000), filePath: null, content: doc.content, model: doc.model, isDirty: true, documentId: doc.documentId })
  }
  if (documents.length) useAppStore.getState().closeDocTab(initialTab)
  return true
}
