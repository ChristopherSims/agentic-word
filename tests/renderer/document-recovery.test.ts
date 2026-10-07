// @vitest-environment jsdom
import { beforeEach, describe, expect, it, vi } from 'vitest'
const storage = new Map<string, string>()
vi.stubGlobal('localStorage', {
  getItem: (key: string) => storage.get(key) ?? null,
  setItem: (key: string, value: string) => storage.set(key, value),
  removeItem: (key: string) => storage.delete(key),
  clear: () => storage.clear()
})
const { useAppStore } = await import('../../src/renderer/store/app-store')
const { restoreRecoverySnapshot } = await import('../../src/renderer/utils/document-recovery')
const snapshot = { sequence: 1, documents: [{ documentId: 'recovered-id', title: 'Draft', content: '<p><strong>Unsaved</strong></p>' }] }
beforeEach(() => {
  storage.clear()
  useAppStore.setState({
    activeTabId: 'default', documentContent: '', isDirty: false, currentFilePath: null, autoBackupEnabled: true,
    docTabs: [{ id: 'default', documentId: 'default', title: 'Untitled', filePath: null, content: '', isDirty: false }]
  })
})
describe('safe startup recovery', () => {
  it('restores content and identity as a dirty unsaved tab', () => {
    expect(restoreRecoverySnapshot(snapshot)).toBe(true)
    expect(useAppStore.getState().docTabs).toHaveLength(1)
    expect(useAppStore.getState().docTabs[0]).toMatchObject({
      documentId: 'recovered-id', filePath: null, isDirty: true, content: snapshot.documents[0].content
    })
  })
  it('does not overwrite a document already being edited', () => {
    useAppStore.getState().setDocumentContent('<p>New user work</p>')
    expect(restoreRecoverySnapshot(snapshot)).toBe(false)
    expect(useAppStore.getState().documentContent).toBe('<p>New user work</p>')
  })
  it('restores multiple copies without duplicating the recovered title prefix', () => {
    expect(restoreRecoverySnapshot({ sequence: 2, documents: [
      snapshot.documents[0], { documentId: 'second-id', title: 'Recovered: Second', content: '<p>Second</p>' }
    ] })).toBe(true)
    expect(useAppStore.getState().docTabs.map((tab) => tab.title)).toEqual(['Recovered: Draft', 'Recovered: Second'])
    expect(useAppStore.getState().docTabs.every((tab) => tab.isDirty && tab.filePath === null)).toBe(true)
  })
  it('does not restore documents currently protected by privacy policy', () => {
    useAppStore.getState().toggleDocumentProtection('recovered-id')
    expect(restoreRecoverySnapshot(snapshot)).toBe(true)
    expect(useAppStore.getState().documentContent).toBe('')
    expect(useAppStore.getState().docTabs).toHaveLength(1)
  })
  it('does not discard an existing recovery copy when new automatic backups are disabled', () => {
    storage.set('aw-autoBackupEnabled', 'false')
    useAppStore.setState({ autoBackupEnabled: false })
    expect(restoreRecoverySnapshot(snapshot)).toBe(true)
    expect(useAppStore.getState().documentContent).toBe(snapshot.documents[0].content)
    expect(useAppStore.getState().autoBackupEnabled).toBe(false)
  })
  it('retains prior backup opt-in when an abrupt renderer stop lost the preference key', () => {
    useAppStore.setState({ autoBackupEnabled: false })
    expect(restoreRecoverySnapshot(snapshot)).toBe(true)
    expect(useAppStore.getState().autoBackupEnabled).toBe(true)
    expect(storage.get('aw-autoBackupEnabled')).toBe('true')
  })
})
