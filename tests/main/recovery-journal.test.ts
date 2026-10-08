import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { mkdtemp, readFile, writeFile, rm } from 'fs/promises'
import { existsSync } from 'fs'
import { join } from 'path'
import { tmpdir } from 'os'
import * as atomic from '../../src/main/atomic-file'
import { RecoveryJournal } from '../../src/main/recovery-journal'

let root: string
const first = { documentId: 'document', title: 'Untitled', content: '<p>Unsaved</p>' }
beforeEach(async () => { root = await mkdtemp(join(tmpdir(), 'lexicon-recovery-')) })
afterEach(async () => { vi.restoreAllMocks(); await rm(root, { recursive: true, force: true }) })

describe('durable recovery checkpoints', () => {
  it('restores checksummed canonical models and derives content rather than trusting stale HTML', async () => {
    const model = { type: 'doc', content: [{ type: 'paragraph', content: [{ type: 'text', text: 'Canonical', marks: [{ type: 'bold' }] }] }] }
    const journal = new RecoveryJournal(root)
    journal.acknowledge(0)
    await journal.update([{ ...first, model }])
    expect(JSON.parse(await readFile(join(root, 'document-recovery-0.json'), 'utf8')).version).toBe(2)
    expect(new RecoveryJournal(root).getSnapshot().documents[0]).toMatchObject({ model, content: '<p><strong>Canonical</strong></p>' })
    const path = join(root, 'document-recovery-0.json')
    const record = JSON.parse(await readFile(path, 'utf8'))
    record.documents[0].model.content[0].content[0].text = 'Tampered'
    await writeFile(path, JSON.stringify(record))
    expect(new RecoveryJournal(root).getSnapshot().documents[0].model).toEqual(model)
  })
  it('rejects unsupported canonical nodes before changing a recovery checkpoint', async () => {
    const journal = new RecoveryJournal(root)
    journal.acknowledge(0)
    await journal.update([first])
    const before = await readFile(join(root, 'document-recovery-0.json'), 'utf8')
    expect(() => journal.update([{ ...first, model: { type: 'doc', content: [{ type: 'futureNode' }] } }])).toThrow('Unsupported')
    expect(await readFile(join(root, 'document-recovery-0.json'), 'utf8')).toBe(before)
  })
  it('does not erase startup recovery before acknowledgment and reloads rich content', async () => {
    const journal = new RecoveryJournal(root)
    await journal.update([first])
    expect(existsSync(join(root, 'document-recovery-0.json'))).toBe(false)
    journal.acknowledge(0)
    await journal.update([first])
    const reopened = new RecoveryJournal(root)
    await reopened.update([])
    expect(reopened.getSnapshot().documents).toEqual([first])
    expect(() => reopened.acknowledge(0)).toThrow('changed')
  })
  it('recovers from a damaged checkpoint using the other checksummed copy', async () => {
    const journal = new RecoveryJournal(root)
    journal.acknowledge(0)
    await journal.update([first])
    await writeFile(join(root, 'document-recovery-0.json'), '{"partial":')
    const reopened = new RecoveryJournal(root)
    expect(reopened.getSnapshot()).toMatchObject({ documents: [first], warning: expect.stringContaining('damaged') })
    reopened.acknowledge(reopened.getSnapshot().sequence)
    await reopened.update([first])
    expect(new RecoveryJournal(root).getSnapshot().warning).toBeUndefined()
  })
  it('rejects valid JSON whose document body no longer matches its checksum', async () => {
    const journal = new RecoveryJournal(root)
    journal.acknowledge(0)
    await journal.update([first])
    const path = join(root, 'document-recovery-0.json')
    await writeFile(path, (await readFile(path, 'utf8')).replace('Unsaved', 'Tampered'))
    expect(new RecoveryJournal(root).getSnapshot()).toMatchObject({ documents: [first], warning: expect.stringContaining('damaged') })
  })
  it('gates renderer reloads until the prior snapshot has been acknowledged', async () => {
    const journal = new RecoveryJournal(root)
    journal.acknowledge(0)
    await journal.update([first])
    journal.pause()
    await journal.update([])
    expect(journal.getSnapshot().documents).toEqual([first])
    journal.acknowledge(journal.getSnapshot().sequence)
    await journal.update([])
    expect(new RecoveryJournal(root).getSnapshot().documents).toEqual([])
  })
  it('replays the durable transaction when the first checkpoint write fails', async () => {
    const journal = new RecoveryJournal(root)
    journal.acknowledge(0)
    await journal.update([first])
    const spy = vi.spyOn(atomic, 'atomicWriteFile').mockRejectedValueOnce(new Error('disk unavailable'))
    await expect(journal.update([{ ...first, content: '<p>New</p>' }])).rejects.toThrow('disk unavailable')
    expect(journal.getSnapshot().documents[0].content).toBe('<p>New</p>')
    expect(new RecoveryJournal(root).getSnapshot().documents[0].content).toBe('<p>New</p>')
    spy.mockRestore()
    await journal.update([{ ...first, content: '<p>New</p>' }])
    expect(new RecoveryJournal(root).getSnapshot().documents[0].content).toBe('<p>New</p>')
  })
  it('recovers a published primary when the mirror fails and retries identical state', async () => {
    const journal = new RecoveryJournal(root)
    journal.acknowledge(0)
    await journal.update([first])
    const real = atomic.atomicWriteFile
    const spy = vi.spyOn(atomic, 'atomicWriteFile').mockImplementationOnce(real).mockRejectedValueOnce(new Error('mirror unavailable'))
    await expect(journal.update([])).rejects.toThrow('mirror unavailable')
    expect(new RecoveryJournal(root).getSnapshot().documents).toEqual([])
    spy.mockRestore()
    await journal.update([])
    for (const slot of [0, 1]) expect(await readFile(join(root, `document-recovery-${slot}.json`), 'utf8')).not.toContain('Unsaved')
  })
  it.each(['{"version":99}', 'unreadable existing data'])('preserves unsupported or wholly unreadable recovery records', async (contents) => {
    const path = join(root, 'document-recovery-0.json')
    await writeFile(path, contents)
    const journal = new RecoveryJournal(root)
    expect(journal.getSnapshot().warning).toContain('not be overwritten')
    expect(() => journal.acknowledge(0)).toThrow('disabled')
    await journal.update([])
    expect(await readFile(path, 'utf8')).toBe(contents)
  })
  it('ignores orphaned temporary files from interrupted checkpoint writes and reports them in diagnosis', async () => {
    const journal = new RecoveryJournal(root)
    journal.acknowledge(0)
    await journal.update([first])
    // Simulate power loss between temp-file fsync and atomic rename.
    await writeFile(join(root, 'document-recovery-0.json.3fa85f64-5717-4562-b3fc-2c963f66afa6.tmp'), '{"version":2,"sequence":2')
    const reopened = new RecoveryJournal(root)
    expect(reopened.getSnapshot().documents).toEqual([first])
    expect(reopened.getSnapshot().warning).toBeUndefined()
    const { inspectRecovery } = await import('../../src/main/recovery-repair')
    expect(inspectRecovery(root).orphanTemporaries).toHaveLength(1)
    reopened.acknowledge(1)
    await reopened.update([first])
    expect(new RecoveryJournal(root).getSnapshot().warning).toBeUndefined()
  })
  it('refuses repair context consumers no write capability and exposes exact disk identities', async () => {
    const journal = new RecoveryJournal(root)
    journal.acknowledge(0)
    await journal.update([first])
    const context = journal.repairContext()
    expect(context.blocked).toBe(false)
    expect(context.checkpoints).toHaveLength(2)
    expect(context.logIdentity?.sha256).toMatch(/^[0-9a-f]{64}$/)
    const { inspectRecovery } = await import('../../src/main/recovery-repair')
    expect(inspectRecovery(root).log.identity).toEqual(context.logIdentity)
  })
  it('coalesces queued snapshots and keeps only the most recent complete document set', async () => {
    const journal = new RecoveryJournal(root)
    journal.acknowledge(0)
    await Promise.all([
      journal.update([first]),
      journal.update([{ ...first, content: '<p>Middle</p>' }]),
      journal.update([{ ...first, content: '<p>Latest</p>' }])
    ])
    expect(new RecoveryJournal(root).getSnapshot().documents[0].content).toBe('<p>Latest</p>')
    expect(() => journal.update([first, first])).toThrow('Invalid recovery document')
  })
})
