import React, { useEffect, useRef, useState } from 'react'
import type { BackupVersion } from '../../shared/schemas'
import { useAppStore } from '../store/app-store'
import '../styles/backup-management.css'

type BackupOperationResult = {
  success: boolean
  error?: string
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

function requireSuccess(result: BackupOperationResult, fallback: string): void {
  if (!result.success) throw new Error(result.error || fallback)
}

export const BackupManagementPanel: React.FC = () => {
  const store = useAppStore()
  const documentId = store.getActiveDocumentId()
  const [backups, setBackups] = useState<BackupVersion[]>([])
  const [selectedBackup, setSelectedBackup] = useState<BackupVersion | null>(null)
  const [autoBackupEnabled, setAutoBackupEnabled] = useState(store.autoBackupEnabled || false)
  const [isLoading, setIsLoading] = useState(true)
  const [loadError, setLoadError] = useState<string | null>(null)
  const [isRestoring, setIsRestoring] = useState(false)
  const [deletingBackupId, setDeletingBackupId] = useState<string | null>(null)
  const loadSequence = useRef(0)

  const loadBackups = async (targetDocumentId = documentId) => {
    const sequence = ++loadSequence.current
    setIsLoading(true)
    setLoadError(null)
    try {
      const cloud = window.wordapp?.cloud
      if (!cloud) throw new Error('Backup service is unavailable')
      const result = await cloud.backupList(targetDocumentId)
      if (sequence !== loadSequence.current || useAppStore.getState().getActiveDocumentId() !== targetDocumentId) return
      requireSuccess(result, 'Failed to load backups')
      const records = result.backups
      if (!Array.isArray(records)) throw new Error('Backup service returned an invalid response')
      setBackups(records)
      setSelectedBackup(null)
    } catch (error) {
      if (sequence !== loadSequence.current) return
      const message = errorMessage(error)
      setBackups([])
      setLoadError(message)
      store.addToast('error', `Failed to load backups: ${message}`)
    } finally {
      if (sequence === loadSequence.current) setIsLoading(false)
    }
  }

  useEffect(() => {
    void loadBackups(documentId)
    return () => { loadSequence.current++ }
  }, [documentId])

  const handleCreate = async () => {
    setIsLoading(true)
    try {
      if (store.isDocumentProtected(documentId)) throw new Error('Backups are disabled for protected documents')
      const result = await window.wordapp.cloud.backupCreate(store.documentTitle, store.documentContent)
      requireSuccess(result, 'Failed to create backup')
      if (useAppStore.getState().getActiveDocumentId() === documentId) await loadBackups(documentId)
    } catch (error) {
      setIsLoading(false)
      store.addToast('error', `Failed to create backup: ${errorMessage(error)}`)
    }
  }

  const handleRestore = async (backup: BackupVersion) => {
    if (!window.confirm(`Open the HTML backup from ${backup.version} in a new tab? The original will stay open and its current content will be backed up first.`)) return

    const scope = {
      tabId: store.activeTabId,
      documentId,
      content: store.documentContent,
      editor: store.editor,
      editorDocument: store.editor?.state.doc,
    }
    const assertUnchanged = () => {
      const current = useAppStore.getState()
      if (current.activeTabId !== scope.tabId || current.getActiveDocumentId() !== scope.documentId ||
          current.documentContent !== scope.content || current.editor !== scope.editor ||
          current.editor?.state.doc !== scope.editorDocument) {
        throw new Error('The document changed while the backup was loading; restore was not applied')
      }
    }

    setIsRestoring(true)
    try {
      const cloud = window.wordapp?.cloud
      if (!cloud) throw new Error('Backup service is unavailable')
      if (store.isDocumentProtected(documentId)) throw new Error('Backups are disabled for protected documents')
      // Creating the safety copy can evict the oldest version under retention.
      const result = await cloud.backupRestore(scope.documentId, backup.id)
      requireSuccess(result, 'Failed to restore backup')
      const content = result.backup?.documentContent
      if (typeof content !== 'string') throw new Error('Backup service returned invalid document content')
      assertUnchanged()
      const safetyBackup = await cloud.backupCreate(store.documentTitle, scope.content)
      requireSuccess(safetyBackup, 'Failed to preserve current content before restoring')
      assertUnchanged()

      const current = useAppStore.getState()
      // HTML backups cannot replace a Word model without losing package metadata.
      current.addDocTab({ title: `Restored ${backup.documentTitle}`, filePath: null, content, isDirty: true })
      current.setBackupManagementPanelOpen(false)
      current.addToast('success', `Restored backup from ${backup.version}`)
    } catch (error) {
      store.addToast('error', `Failed to restore backup: ${errorMessage(error)}`)
    } finally {
      setIsRestoring(false)
    }
  }

  const handleDeleteBackup = async (backup: BackupVersion) => {
    if (!window.confirm(`Delete backup from ${backup.version}?`)) return

    setDeletingBackupId(backup.id)
    try {
      const cloud = window.wordapp?.cloud
      if (!cloud) throw new Error('Backup service is unavailable')
      const result = await cloud.backupDelete(documentId, backup.id)
      requireSuccess(result, 'Failed to delete backup')
      setBackups((previous) => previous.filter((item) => item.id !== backup.id))
      if (selectedBackup?.id === backup.id) setSelectedBackup(null)
      store.addToast('success', 'Backup deleted')
    } catch (error) {
      store.addToast('error', `Failed to delete backup: ${errorMessage(error)}`)
    } finally {
      setDeletingBackupId(null)
    }
  }

  const handleExportBackup = (backup: BackupVersion) => {
    try {
      const data = JSON.stringify(backup, null, 2)
      const blob = new Blob([data], { type: 'application/json' })
      const url = URL.createObjectURL(blob)
      const anchor = document.createElement('a')
      anchor.href = url
      anchor.download = `backup_${backup.id}.json`
      anchor.click()
      URL.revokeObjectURL(url)
      store.addToast('success', 'Backup exported')
    } catch (error) {
      store.addToast('error', `Failed to export backup: ${errorMessage(error)}`)
    }
  }

  const handleToggleAutoBackup = () => {
    setAutoBackupEnabled(!autoBackupEnabled)
    store.setAutoBackupEnabled(!autoBackupEnabled)
  }

  const getBackupStats = () => {
    const totalSize = backups.reduce((sum, backup) => sum + backup.size, 0)
    return {
      total: backups.length,
      size: totalSize,
      oldest: backups[backups.length - 1]?.version,
      newest: backups[0]?.version,
    }
  }

  const stats = getBackupStats()
  const formatBytes = (bytes: number) => {
    if (bytes === 0) return '0 B'
    const k = 1024
    const sizes = ['B', 'KB', 'MB', 'GB']
    const i = Math.floor(Math.log(bytes) / Math.log(k))
    return Math.round((bytes / Math.pow(k, i)) * 100) / 100 + ' ' + sizes[i]
  }

  return (
    <div className="backup-management-panel">
      <div className="panel-header">
        <h2>Backup Management</h2>
        <button className="close-btn" aria-label="Close backups" onClick={() => store.setBackupManagementPanelOpen(false)}>×</button>
      </div>

      <div className="settings-section">
        <h3>Backup Schedule</h3>
        <div className="setting-group">
          <label className="setting-label">
            <input type="checkbox" checked={autoBackupEnabled} onChange={handleToggleAutoBackup} />
            Enable Automatic Backups
          </label>
          <p className="setting-description">
            Automatically create daily backups of open documents. The service keeps up to 30 versions per document for 90 days.
          </p>
        </div>
      </div>

      <div className="settings-section">
        <h3>Backup Statistics</h3>
        <div className="stats-grid">
          <div className="stat-card"><div className="stat-label">Total Backups</div><div className="stat-value">{stats.total}</div></div>
          <div className="stat-card"><div className="stat-label">Total Size</div><div className="stat-value">{formatBytes(stats.size)}</div></div>
          <div className="stat-card"><div className="stat-label">Newest Backup</div><div className="stat-value text-sm">{stats.newest}</div></div>
          <div className="stat-card"><div className="stat-label">Oldest Backup</div><div className="stat-value text-sm">{stats.oldest}</div></div>
        </div>
      </div>

      <div className="settings-section">
        <h3>Backup History</h3>
        <button className="btn btn-primary" onClick={handleCreate}
          disabled={isLoading || isRestoring || deletingBackupId !== null || store.isDocumentProtected(documentId)}>
          Back up now
        </button>
        <div className="backups-list">
          {isLoading ? (
            <p className="empty-state">Loading backups…</p>
          ) : loadError ? (
            <p className="empty-state">Unable to load backups: {loadError}</p>
          ) : backups.length === 0 ? (
            <p className="empty-state">No backups yet</p>
          ) : (
            backups.map((backup) => (
              <div
                key={backup.id}
                className={`backup-item ${selectedBackup?.id === backup.id ? 'selected' : ''}`}
                onClick={() => setSelectedBackup(backup)}
              >
                <div className="backup-info">
                  <div className="backup-time">{backup.version}</div>
                  <div className="backup-size">{backup.documentTitle} · {formatBytes(backup.size)}</div>
                </div>
                <div className="backup-actions">
                  <button
                    className="btn btn-sm btn-primary"
                    onClick={(event) => { event.stopPropagation(); void handleRestore(backup) }}
                    disabled={isRestoring || deletingBackupId !== null}
                    title="Back up current content and restore this version"
                  >
                    {isRestoring ? 'Restoring…' : 'Restore'}
                  </button>
                  <button
                    className="btn btn-sm btn-secondary"
                    onClick={(event) => { event.stopPropagation(); handleExportBackup(backup) }}
                    title="Download the complete backup as JSON"
                  >
                    Export
                  </button>
                  <button
                    className="btn btn-sm btn-danger"
                    onClick={(event) => { event.stopPropagation(); void handleDeleteBackup(backup) }}
                    disabled={isRestoring || deletingBackupId !== null}
                    title="Permanently delete this backup"
                  >
                    {deletingBackupId === backup.id ? 'Deleting…' : 'Delete'}
                  </button>
                </div>
              </div>
            ))
          )}
        </div>
      </div>

    </div>
  )
}

export default BackupManagementPanel
