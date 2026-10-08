import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { mkdtemp, readFile, rm, writeFile } from 'fs/promises'
import { join } from 'path'
import { tmpdir } from 'os'
import { createHash } from 'crypto'
vi.mock('../../src/main/rust-bridge', () => ({ vcsComputeDiff: () => '', vcsMergeContent: () => null }))
import { VcsApplicationJournal } from '../../src/main/vcs-application-journal'
import { VcsEngine } from '../../src/main/vcs-engine'
import { withVcsWriteLock } from '../../src/main/vcs-write-lock'
import { spawnSync } from 'child_process'

let root: string
beforeEach(async () => { root = await mkdtemp(join(tmpdir(), 'lexicon-vcs-application-')) })
afterEach(async () => { vi.restoreAllMocks(); await rm(root, { recursive: true, force: true }) })

const hash = (content: string) => createHash('sha256').update(content).digest('hex')
const prepareInput = (overrides: Record<string, unknown> = {}) => ({
  documentId: 'doc-1',
  operationId: 'op-1',
  baseContentHash: hash('before'),
  expectedRevision: 'epoch:1',
  ...overrides
})

describe('VCS application journal durability', () => {
  it('persists a prepared application durably without marking it applied', async () => {
    const journal = new VcsApplicationJournal(root)
    const record = await journal.prepare(prepareInput())
    expect(record.status).toBe('prepared')
    expect(record.afterContentHash).toBeUndefined()
    const onDisk = JSON.parse(await readFile(join(root, 'vcs-applications.json'), 'utf8'))
    expect(onDisk.records).toHaveLength(1)
    expect(onDisk.records[0].status).toBe('prepared')
    const reloaded = new VcsApplicationJournal(root)
    // A restart before the receipt is an interruption, never a success.
    expect(reloaded.snapshot().pending).toHaveLength(0)
    expect(reloaded.snapshot().interrupted.map((entry) => entry.id)).toEqual([record.id])
  })
  it('records the editor acknowledgment with the exact after-hash', async () => {
    const journal = new VcsApplicationJournal(root)
    const record = await journal.prepare(prepareInput())
    const receipt = await journal.acknowledge(record.id, hash('after'))
    expect(receipt.status).toBe('applied')
    expect(receipt.afterContentHash).toBe(hash('after'))
    expect(receipt.resolvedAt).toBeGreaterThanOrEqual(receipt.createdAt)
    const reloaded = new VcsApplicationJournal(root)
    expect(reloaded.snapshot().recent[0]).toMatchObject({ id: record.id, status: 'applied', afterContentHash: hash('after') })
    expect(reloaded.snapshot().pending).toHaveLength(0)
  })
  it('records aborts durably and refuses to resolve a record twice', async () => {
    const journal = new VcsApplicationJournal(root)
    const record = await journal.prepare(prepareInput())
    const aborted = await journal.abort(record.id, 'Editor rejected the merge')
    expect(aborted.status).toBe('aborted')
    expect(aborted.abortReason).toBe('Editor rejected the merge')
    await expect(journal.acknowledge(record.id, hash('after'))).rejects.toThrow('already recorded')
    await expect(journal.abort(record.id)).rejects.toThrow('already recorded')
    const reloaded = new VcsApplicationJournal(root)
    expect(reloaded.snapshot().recent[0].status).toBe('aborted')
  })
  it('requires explicit restart handling for interrupted records', async () => {
    const journal = new VcsApplicationJournal(root)
    const record = await journal.prepare(prepareInput())
    const restarted = new VcsApplicationJournal(root)
    await expect(restarted.acknowledge(record.id, hash('after'))).rejects.toThrow('restart handling')
    await expect(restarted.abort(record.id)).rejects.toThrow('restart handling')
    const applied = await restarted.resolveInterrupted(record.id, 'applied', hash('after'))
    expect(applied.status).toBe('applied')
    expect(applied.afterContentHash).toBe(hash('after'))
    const other = await restarted.prepare(prepareInput({ operationId: 'op-2' }))
    const again = new VcsApplicationJournal(root)
    const aborted = await again.resolveInterrupted(other.id, 'aborted', undefined, 'Document closed before restart')
    expect(aborted.status).toBe('aborted')
    await expect(again.resolveInterrupted(record.id, 'aborted')).rejects.toThrow('not awaiting restart')
  })
  it('makes a retried prepare for the same operation idempotent and rejects conflicting retries', async () => {
    const journal = new VcsApplicationJournal(root)
    const first = await journal.prepare(prepareInput())
    const retry = await journal.prepare(prepareInput())
    expect(retry.id).toBe(first.id)
    expect(journal.snapshot().pending).toHaveLength(1)
    await expect(journal.prepare(prepareInput({ baseContentHash: hash('different') })))
      .rejects.toThrow('different content')
  })
  it('rejects malformed identities and hashes before touching the disk', async () => {
    const journal = new VcsApplicationJournal(root)
    await expect(journal.prepare(prepareInput({ baseContentHash: 'not-a-hash' }))).rejects.toThrow('Invalid')
    await expect(journal.prepare(prepareInput({ documentId: '' }))).rejects.toThrow('Invalid')
    await expect(journal.prepare(prepareInput({ operationId: 'x'.repeat(200) }))).rejects.toThrow('Invalid')
    const record = await journal.prepare(prepareInput())
    await expect(journal.acknowledge(record.id, 'short')).rejects.toThrow('after-hash')
    await expect(journal.acknowledge('missing', hash('after'))).rejects.toThrow('Unknown')
    expect(journal.snapshot().pending).toHaveLength(1)
  })
  it('fails closed on a damaged journal without overwriting it', async () => {
    const damaged = JSON.stringify({ version: 1, sequence: 3, records: [], checksum: 'bogus' })
    await writeFile(join(root, 'vcs-applications.json'), damaged)
    const journal = new VcsApplicationJournal(root)
    expect(journal.warning).toContain('will not be overwritten')
    await expect(journal.prepare(prepareInput())).rejects.toThrow('blocked')
    expect(await readFile(join(root, 'vcs-applications.json'), 'utf8')).toBe(damaged)
  })
  it('fails closed on a newer journal format', async () => {
    const future = JSON.stringify({ version: 99, sequence: 1, records: [], checksum: 'x' })
    await writeFile(join(root, 'vcs-applications.json'), future)
    const journal = new VcsApplicationJournal(root)
    await expect(journal.prepare(prepareInput())).rejects.toThrow('blocked')
    expect(await readFile(join(root, 'vcs-applications.json'), 'utf8')).toBe(future)
  })
  it('refuses a stale live writer and restores its memory instead of acknowledging an unpersisted transition', async () => {
    const first = new VcsApplicationJournal(root)
    const second = new VcsApplicationJournal(root)
    const record = await first.prepare(prepareInput())
    // The second instance loaded before the prepare, so its write must fail closed.
    await expect(second.prepare(prepareInput({ operationId: 'op-2' }))).rejects.toThrow('another process')
    expect(second.snapshot().pending).toHaveLength(0)
    expect(second.warning).toContain('reload')
    // A stale acknowledge fails too and leaves the record untouched in memory.
    await expect(second.acknowledge(record.id, hash('after'))).rejects.toThrow('another process')
    expect(second.get(record.id)).toBeNull()
    // After reload the stale writer sees the durable record and can act on it.
    const reloaded = await second.reload()
    expect(reloaded.interrupted.map((entry) => entry.id)).toEqual([record.id])
    const resolved = await second.resolveInterrupted(record.id, 'applied', hash('after'))
    expect(resolved.status).toBe('applied')
    // The first instance is now stale and fails closed before it could clobber the resolution.
    await expect(first.abort(record.id)).rejects.toThrow('another process')
    const check = new VcsApplicationJournal(root)
    expect(check.snapshot().recent[0]).toMatchObject({ id: record.id, status: 'applied' })
  })
  it('restores the in-memory record when a transition cannot be persisted', async () => {
    const first = new VcsApplicationJournal(root)
    const record = await first.prepare(prepareInput())
    // Make the journal stale so the acknowledge publication fails.
    const other = new VcsApplicationJournal(root)
    await other.prepare(prepareInput({ operationId: 'op-other' }))
    await expect(first.acknowledge(record.id, hash('after'))).rejects.toThrow('another process')
    const memory = first.get(record.id)
    expect(memory?.status).toBe('prepared')
    expect(memory?.afterContentHash).toBeUndefined()
    // The failed receipt never reached the disk.
    const onDisk = new VcsApplicationJournal(root)
    expect(onDisk.snapshot().recent).toHaveLength(0)
    await first.reload()
    await expect(first.acknowledge(record.id, hash('after'))).rejects.toThrow('restart handling')
  })
  it('holds an exclusive lock a real competing process cannot take, and preserves a crash-left lock', async () => {
    const journal = new VcsApplicationJournal(root)
    const lock = join(root, 'vcs-applications.writer.lock')
    await withVcsWriteLock(lock, async () => {
      const result = spawnSync(process.execPath, ['-e', `
        const fs = require('fs');
        try { const fd = fs.openSync(process.argv[1], 'wx'); fs.closeSync(fd); process.exit(1); }
        catch (error) { process.exit(error.code === 'EEXIST' ? 0 : 2); }
      `, lock], { timeout: 10000, encoding: 'utf8' })
      expect(result.error).toBeUndefined()
      expect(result.status).toBe(0)
    })
    // A crash-left lock blocks transitions instead of being stolen.
    await writeFile(lock, 'Interrupted application publication')
    await expect(journal.prepare(prepareInput())).rejects.toThrow('writer lock')
    expect(journal.snapshot().pending).toHaveLength(0)
    expect(await readFile(lock, 'utf8')).toBe('Interrupted application publication')
    await rm(lock)
    await expect(journal.prepare(prepareInput())).resolves.toMatchObject({ status: 'prepared' })
  })
  it('keeps the journal bounded under a measured burst of applications', async () => {
    const journal = new VcsApplicationJournal(root)
    const started = performance.now()
    const cycles = 100
    for (let index = 0; index < cycles; index++) {
      const record = await journal.prepare(prepareInput({ operationId: `op-${index}` }))
      await journal.acknowledge(record.id, hash(`after-${index}`))
    }
    const elapsedMs = performance.now() - started
    console.info(`vcs-application benchmark: ${cycles} prepare+ack cycles in ${elapsedMs.toFixed(1)}ms`)
    expect(elapsedMs).toBeLessThan(30000)
    const reloaded = new VcsApplicationJournal(root)
    const snapshot = reloaded.snapshot(cycles)
    expect(snapshot.pending).toHaveLength(0)
    expect(snapshot.recent.length).toBeLessThanOrEqual(128)
    const bytes = Buffer.byteLength(await readFile(join(root, 'vcs-applications.json'), 'utf8'))
    expect(bytes).toBeLessThanOrEqual(1024 * 1024)
    expect(snapshot.recent[0].operationId).toBe(`op-${cycles - 1}`)
  })
})

describe('VCS engine two-phase application binding', () => {
  it('binds a prepare to the published revision and authoritatively captures unsaved editor content', async () => {
    const engine = new VcsEngine(undefined, root)
    await engine.init()
    const head = await engine.commit('Base', 'A')
    const revision = engine.historySnapshot().revision
    // Unsaved renderer content does not match the head, and that is valid:
    // the base hash is captured, not matched.
    const record = await engine.prepareApplication({
      documentId: 'doc-1', operationId: 'op-1',
      baseContentHash: hash('A plus unsaved edits'), expectedRevision: revision, summary: 'Agent merge'
    })
    expect(record.revision).toBe(revision)
    expect(record.status).toBe('prepared')
    await expect(engine.prepareApplication({
      documentId: 'doc-1', operationId: 'op-2',
      baseContentHash: hash('A'), expectedRevision: 'stale:0'
    })).rejects.toThrow('stale')
    expect(engine.getCommit(head.id)?.message).toBe('Base')
  })
  it('binds a backend mutation (revert/merge) to the exact source commit content', async () => {
    const engine = new VcsEngine(undefined, root)
    await engine.init()
    const base = await engine.commit('Base', 'A')
    await engine.commit('Next', 'B')
    const revision = engine.historySnapshot().revision
    const record = await engine.prepareApplication({
      documentId: 'doc-1', operationId: 'revert-1',
      baseContentHash: hash('editor draft'), expectedRevision: revision,
      sourceCommitId: base.id, summary: 'Revert to Base'
    })
    expect(record.sourceCommitId).toBe(base.id)
    expect(record.sourceContentHash).toBe(hash('A'))
    // The binding is durable across a restart.
    const restarted = new VcsEngine(undefined, root)
    await restarted.init()
    const interrupted = restarted.historySnapshot().applications.interrupted[0]
    expect(interrupted).toMatchObject({ sourceCommitId: base.id, sourceContentHash: hash('A') })
    await expect(engine.prepareApplication({
      documentId: 'doc-1', operationId: 'revert-2',
      baseContentHash: hash('editor draft'), expectedRevision: revision,
      sourceCommitId: 'missing-commit'
    })).rejects.toThrow('does not exist in published history')
  })
  it('exposes pending and resolved applications in the revision-bound history snapshot', async () => {
    const engine = new VcsEngine(undefined, root)
    await engine.init()
    await engine.commit('Base', 'A')
    const revision = engine.historySnapshot().revision
    const record = await engine.prepareApplication({
      documentId: 'doc-1', operationId: 'op-1', baseContentHash: hash('A'), expectedRevision: revision
    })
    const pending = engine.historySnapshot()
    expect(pending.applications.pending.map((entry) => entry.id)).toEqual([record.id])
    await engine.acknowledgeApplication(record.id, hash('A-applied'))
    const resolved = engine.historySnapshot()
    expect(resolved.applications.pending).toHaveLength(0)
    expect(resolved.applications.recent[0]).toMatchObject({ status: 'applied', afterContentHash: hash('A-applied') })
    // The receipt does not silently alter the published history revision.
    expect(resolved.revision).toBe(revision)
    expect(resolved.commits).toHaveLength(1)
  })
  it('surfaces a crash-interrupted application to a restarted engine for explicit handling', async () => {
    const engine = new VcsEngine(undefined, root)
    await engine.init()
    await engine.commit('Base', 'A')
    const record = await engine.prepareApplication({
      documentId: 'doc-1', operationId: 'op-1',
      baseContentHash: hash('A'), expectedRevision: engine.historySnapshot().revision
    })
    const restarted = new VcsEngine(undefined, root)
    await restarted.init()
    const snapshot = restarted.historySnapshot()
    expect(snapshot.applications.pending).toHaveLength(0)
    expect(snapshot.applications.interrupted.map((entry) => entry.id)).toEqual([record.id])
    await expect(restarted.acknowledgeApplication(record.id, hash('A'))).rejects.toThrow('restart handling')
    const resolved = await restarted.resolveInterruptedApplication(record.id, 'aborted', undefined, 'Editor reloaded the document')
    expect(resolved.status).toBe('aborted')
    expect(restarted.historySnapshot().applications.interrupted).toHaveLength(0)
  })
})
