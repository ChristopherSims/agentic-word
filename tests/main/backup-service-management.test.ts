import { describe, expect, it, vi } from 'vitest'

const root = vi.hoisted(() => {
  const fs = require('fs')
  return fs.mkdtempSync(require('path').join(require('os').tmpdir(), 'lexicon-backup-management-'))
})
vi.mock('electron', () => ({ app: { getPath: () => root } }))

import { BackupService } from '../../src/main/backup-service'

describe('backup management persistence', () => {
  it('restores and deletes by stable document ID across service restarts', () => {
    const service = new BackupService()
    const backup = service.createBackup('Renamed document', '<p>persisted</p>', undefined, 'document-stable')

    expect(service.getBackups('Renamed document')).toEqual([])
    expect(service.restoreBackup('document-stable', backup.id)?.documentContent).toBe('<p>persisted</p>')
    expect(service.deleteBackup('document-stable', 'missing')).toBe(false)
    expect(service.deleteBackup('document-stable', backup.id)).toBe(true)

    const reopened = new BackupService()
    expect(reopened.getBackups('document-stable')).toEqual([])
  })
})
