import { afterEach, describe, expect, it, vi } from 'vitest'
const root = vi.hoisted(() => {
  const fs = require('fs')
  return fs.mkdtempSync(require('path').join(require('os').tmpdir(), 'lexicon-backups-'))
})
vi.mock('electron', () => ({ app: { getPath: () => root } }))
import { BackupService } from '../../src/main/backup-service'
afterEach(() => vi.useRealTimers())

describe('real scheduled backup capture', () => {
  it('captures stable document identities, persists content, and survives restart', async () => {
    vi.useFakeTimers()
    const service = new BackupService()
    service.updateDocuments([
      { documentId: 'document-a', title: 'Untitled', content: '<p>A</p>' },
      { documentId: 'document-b', title: 'Untitled', content: '<p>B</p>' }
    ])
    service.setSchedule({ enabled: true, frequency: 'daily' })
    await vi.advanceTimersByTimeAsync(60001)
    service.stopScheduledBackups()
    expect(service.getBackups('document-a')[0].documentContent).toBe('<p>A</p>')
    expect(service.getBackups('document-b')[0].documentContent).toBe('<p>B</p>')
    const reopened = new BackupService()
    expect(reopened.getBackups('document-a')[0].documentContent).toBe('<p>A</p>')
  })
})
