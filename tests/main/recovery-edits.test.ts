import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { mkdtemp, readFile, rm, stat, writeFile } from 'fs/promises'
import { join } from 'path'
import { tmpdir } from 'os'
import { randomUUID } from 'crypto'
import { RecoveryJournal } from '../../src/main/recovery-journal'
import { RecoveryLog } from '../../src/main/recovery-log'
import * as atomic from '../../src/main/atomic-file'
import type { RecoveryEdit, RecoveryDocument } from '../../src/shared/document-recovery'

let root: string
const editorId = randomUUID()
function edit(ordinal: number, text = `edit ${ordinal}`): RecoveryEdit {
  return { id: randomUUID(), editorId, documentId: 'document', ordinal, documents: [{
    documentId: 'document', title: 'Draft', content: '<p>stale</p>',
    model: { type: 'doc', content: [{ type: 'paragraph', content: [{ type: 'text', text }] }] }
  }] }
}
beforeEach(async () => { root = await mkdtemp(join(tmpdir(), 'lexicon-recovery-edits-')) })
afterEach(async () => { vi.restoreAllMocks(); await rm(root, { recursive: true, force: true }) })

describe('ordered per-editor-transaction recovery', () => {
  it('keeps every rapid transaction, including identical models, with its own durable receipt', async () => {
    const journal = new RecoveryJournal(root)
    journal.acknowledge(0)
    const edits = [edit(1), edit(2), edit(3, 'edit 2'), edit(4)]
    expect(await Promise.all(edits.map(value => journal.recordEdit(value)))).toEqual([1, 2, 3, 4])
    await journal.flush()
    const log = new RecoveryLog(join(root, 'document-recovery.transactions'), value => value as RecoveryDocument[])
    expect(log.records.map(record => record.edit?.id)).toEqual(edits.map(value => value.id))
    expect(log.records.map(record => record.version)).toEqual([2, 2, 2, 2])
    expect(new RecoveryJournal(root).getSnapshot().documents[0].content).toBe('<p>edit 4</p>')
  })
  it('defers checkpoint writes without deferring durable edits and still purges removals immediately', async () => {
    const journal = new RecoveryJournal(root)
    journal.acknowledge(0)
    await journal.recordEdit(edit(1))
    const atomicWrites = vi.spyOn(atomic, 'atomicWriteFile')
    await journal.recordEdit(edit(2))
    expect(atomicWrites).not.toHaveBeenCalled()
    const checkpoint = JSON.parse(await readFile(join(root, 'document-recovery-1.json'), 'utf8'))
    expect(checkpoint.sequence).toBe(1)
    expect(checkpoint.documents[0].content).toBe('<p>edit 1</p>')
    expect(new RecoveryJournal(root).getSnapshot()).toMatchObject({ sequence: 2, documents: [{ content: '<p>edit 2</p>' }] })

    await journal.update([])
    expect(atomicWrites).toHaveBeenCalledTimes(3)
    for (const slot of [0, 1]) {
      const purged = JSON.parse(await readFile(join(root, `document-recovery-${slot}.json`), 'utf8'))
      expect(purged.documents).toEqual([])
    }
    expect(await readFile(join(root, 'document-recovery.transactions'), 'utf8')).not.toContain('edit 2')
  })
  it('repairs a damaged checkpoint mirror on the next edit', async () => {
    const journal = new RecoveryJournal(root)
    journal.acknowledge(0)
    await journal.recordEdit(edit(1))
    const damaged = join(root, 'document-recovery-0.json')
    await writeFile(damaged, '{partial')
    const reopened = new RecoveryJournal(root)
    reopened.acknowledge(1)
    await reopened.recordEdit(edit(1, 'after restart'))
    expect(JSON.parse(await readFile(damaged, 'utf8')).documents[0].content).toBe('<p>after restart</p>')
    expect(new RecoveryJournal(root).getSnapshot().warning).toBeUndefined()
  })
  it('refuses unacknowledged, replayed, missing and cross-document ordinals', async () => {
    const journal = new RecoveryJournal(root)
    expect(() => journal.recordEdit(edit(1))).toThrow('acknowledged')
    journal.acknowledge(0)
    const first = edit(1)
    await journal.recordEdit(first)
    expect(() => journal.recordEdit(first)).toThrow('already used')
    expect(() => journal.recordEdit(edit(3))).toThrow('missing')
    expect(() => journal.recordEdit({ ...edit(2), documentId: 'another' })).toThrow('another document')
    await journal.recordEdit(edit(2))
  })
  it('copies each model before async writes and drains edits queued from a completion callback', async () => {
    const journal = new RecoveryJournal(root)
    journal.acknowledge(0)
    const first = edit(1)
    const writing = journal.recordEdit(first)
    first.documents[0].model = { type: 'doc', content: [{ type: 'paragraph' }] }
    await writing.then(() => journal.recordEdit(edit(2)))
    await journal.flush()
    const log = new RecoveryLog(join(root, 'document-recovery.transactions'), value => value as RecoveryDocument[])
    expect(log.records[0].documents[0].content).toBe('<p>edit 1</p>')
    expect(log.records[1].documents[0].content).toBe('<p>edit 2</p>')
  })
  it('rejects all queued callers on write failure and refuses to silently resume a missing edit stream', async () => {
    const journal = new RecoveryJournal(root)
    journal.acknowledge(0)
    vi.spyOn(RecoveryLog.prototype, 'commit').mockRejectedValueOnce(new Error('disk unavailable'))
    const results = await Promise.allSettled([journal.recordEdit(edit(1)), journal.recordEdit(edit(2))])
    expect(results.every(result => result.status === 'rejected')).toBe(true)
    expect(() => journal.recordEdit(edit(3))).toThrow('previously failed')
  })
  it('publishes a sustained edit stream within bounded time and log growth (performance evidence)', async () => {
    const journal = new RecoveryJournal(root)
    journal.acknowledge(0)
    const total = 256
    const atomicWrites = vi.spyOn(atomic, 'atomicWriteFile')
    const started = performance.now()
    const sequences: number[] = []
    for (let ordinal = 1; ordinal <= total; ordinal++) {
      sequences.push(await journal.recordEdit(edit(ordinal)))
    }
    await journal.flush()
    const elapsedMs = performance.now() - started
    expect(new Set(sequences).size).toBe(total)
    expect(sequences[total - 1] - sequences[0]).toBe(total - 1)
    const path = join(root, 'document-recovery.transactions')
    const log = new RecoveryLog(path, value => value as RecoveryDocument[])
    // Compaction bounds retained frames and bytes regardless of stream length.
    expect(log.records.length).toBeLessThanOrEqual(129)
    expect(log.blocked).toBe(false)
    const { size } = await stat(path)
    expect(size).toBeLessThanOrEqual(64 * 1024 * 1024)
    expect(atomicWrites.mock.calls.length).toBeLessThanOrEqual(40)
    // Generous CI ceiling; the recorded number is the repeatable evidence, not the bound.
    expect(elapsedMs).toBeLessThan(60_000)
    console.info(`[recovery-perf] ${total} fsynced edit transactions in ${elapsedMs.toFixed(0)} ms (${(total / (elapsedMs / 1000)).toFixed(1)} commits/s, atomic writes: ${atomicWrites.mock.calls.length}, final retained frames: ${log.records.length})`)
  }, 75_000)
  it('refuses excess queued edits without dropping accepted transactions or consuming the refused ordinal', async () => {
    const journal = new RecoveryJournal(root)
    journal.acknowledge(0)
    const queued = Array.from({ length: 128 }, (_, index) => journal.recordEdit(edit(index + 1)))
    expect(() => journal.recordEdit(edit(129))).toThrow('backlog')
    expect(await Promise.all(queued)).toHaveLength(128)
    expect(await journal.recordEdit(edit(129))).toBe(129)
  })
})
