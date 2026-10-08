import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { mkdtemp, readFile, rm, writeFile, mkdir } from 'fs/promises'
import { join } from 'path'
import { tmpdir } from 'os'
import { spawnSync } from 'child_process'
vi.mock('../../src/main/rust-bridge', () => ({ vcsComputeDiff: () => '', vcsMergeContent: () => null }))
import { VcsEngine } from '../../src/main/vcs-engine'
import { withVcsWriteLock } from '../../src/main/vcs-write-lock'
import { createHash } from 'crypto'

let root: string
beforeEach(async () => { root = await mkdtemp(join(tmpdir(), 'lexicon-vcs-writers-')) })
afterEach(async () => { await rm(root, { recursive: true, force: true }) })

describe('exclusive VCS publication', () => {
  it('loads a large shared-blob history and returns metadata without copying document bodies', async () => {
    const content = 'x'.repeat(1024 * 1024)
    const hash = createHash('sha256').update(content).digest('hex')
    await mkdir(join(root, 'content'))
    await writeFile(join(root, 'content', `${hash}.html`), content)
    const commits = Array.from({ length: 5000 }, (_, index) => [`c${index}`, {
      id: `c${index}`, message: `Commit ${index}`, contentHash: hash, timestamp: index,
      parents: index ? [`c${index - 1}`] : [], branch: 'main', tags: []
    }])
    await writeFile(join(root, 'vcs.json'), JSON.stringify({
      schemaVersion: 3, commits, branches: [['main', { name: 'main', head: 'c4999', protected: false }]], currentBranch: 'main'
    }))
    const engine = new VcsEngine(undefined, root)
    await engine.init()
    const snapshot = engine.historySnapshot()
    expect(snapshot.commits).toHaveLength(5000)
    expect(snapshot.commits[0].id).toBe('c4999')
    expect('content' in snapshot.commits[0]).toBe(false)
    expect(Buffer.byteLength(JSON.stringify(snapshot))).toBeLessThan(2 * 1024 * 1024)
    expect(engine.getCommit('c4999')?.content).toBe(content)
  })
  it('quarantines only verified unreferenced blobs while retaining reachable and unknown files', async () => {
    const engine = new VcsEngine(undefined, root)
    await engine.init()
    await engine.commit('Retained', 'Reachable')
    const orphan = 'Interrupted content'
    const hash = createHash('sha256').update(orphan).digest('hex')
    const source = join(root, 'content', `${hash}.html`)
    await writeFile(source, orphan)
    await writeFile(join(root, 'content', 'unknown.html'), 'User file')
    const corrupt = '0'.repeat(64)
    await writeFile(join(root, 'content', `${corrupt}.html`), 'Invalid')
    const report = await engine.quarantineOrphanedBlobs()
    expect(report.quarantined).toHaveLength(1)
    expect(report.skipped).toBe(1)
    expect(await readFile(join(root, report.quarantined[0]), 'utf8')).toBe(orphan)
    await expect(readFile(source)).rejects.toMatchObject({ code: 'ENOENT' })
    expect(await readFile(join(root, 'content', 'unknown.html'), 'utf8')).toBe('User file')
    const loaded = new VcsEngine(undefined, root)
    await loaded.init()
    expect(loaded.log()[0].content).toBe('Reachable')
    expect((await engine.quarantineOrphanedBlobs()).quarantined).toEqual([])
  })
  it('rejects a real competing process while the writer lock is held', async () => {
    const lock = join(root, 'vcs.writer.lock')
    await withVcsWriteLock(lock, async () => {
      const result = spawnSync(process.execPath, ['-e', `
        const fs = require('fs');
        try { const fd = fs.openSync(process.argv[1], 'wx'); fs.closeSync(fd); process.exit(1); }
        catch (error) { process.exit(error.code === 'EEXIST' ? 0 : 2); }
      `, lock], { timeout: 10000, encoding: 'utf8' })
      expect(result.error).toBeUndefined()
      expect(result.status).toBe(0)
    })
  })
  it('refuses stale independently loaded histories without losing the newer commit', async () => {
    const first = new VcsEngine(undefined, root)
    const second = new VcsEngine(undefined, root)
    await first.init()
    await first.commit('Base', 'A')
    await second.init()
    const next = await first.commit('Published', 'B')
    const before = await readFile(join(root, 'vcs.json'), 'utf8')
    await expect(second.commit('Stale', 'C')).rejects.toThrow('another process')
    expect((second as unknown as { contentHashes: Map<string, unknown> }).contentHashes.size).toBe(1)
    expect(second.log().map(commit => commit.message)).toEqual(['Base'])
    expect(await readFile(join(root, 'vcs.json'), 'utf8')).toBe(before)
    const reloaded = new VcsEngine(undefined, root)
    await reloaded.init()
    expect(reloaded.log()[0].id).toBe(next.id)
    await reloaded.commit('Reloaded', 'D')
  })
  it('allows only one writer to create an initially absent history', async () => {
    const first = new VcsEngine(undefined, root)
    const second = new VcsEngine(undefined, root)
    await Promise.all([first.init(), second.init()])
    const results = await Promise.allSettled([first.commit('First', 'A'), second.commit('Second', 'B')])
    expect(results.filter(result => result.status === 'fulfilled')).toHaveLength(1)
    expect(results.filter(result => result.status === 'rejected')).toHaveLength(1)
    const reloaded = new VcsEngine(undefined, root)
    await reloaded.init()
    expect(reloaded.log()).toHaveLength(1)
  })
  it('preserves unknown or crash-left lock files instead of automatically stealing them', async () => {
    const lock = join(root, 'vcs.writer.lock')
    await writeFile(lock, 'Retained interrupted publication')
    const engine = new VcsEngine(undefined, root)
    await engine.init()
    await expect(engine.commit('Blocked', 'A')).rejects.toThrow('writer lock')
    expect(await readFile(lock, 'utf8')).toBe('Retained interrupted publication')
    expect(engine.log()).toEqual([])
  })
  it('releases its own lock on operation failure without erasing another history', async () => {
    const lock = join(root, 'vcs.writer.lock')
    await expect(withVcsWriteLock(lock, async () => { throw new Error('Failed') })).rejects.toThrow('Failed')
    await expect(readFile(lock)).rejects.toMatchObject({ code: 'ENOENT' })
    await expect(withVcsWriteLock(lock, async () => 'Next')).resolves.toBe('Next')
  })
  it('shares durable application records across processes and marks crash-left prepares interrupted', async () => {
    const first = new VcsEngine(undefined, root)
    await first.init()
    await first.commit('Base', 'A')
    const record = await first.prepareApplication({
      documentId: 'doc-1', operationId: 'op-1',
      baseContentHash: createHash('sha256').update('A').digest('hex'),
      expectedRevision: first.historySnapshot().revision
    })
    // A second process sees the durable record, but as an interruption: the
    // first process crashed (or is gone) before the editor receipt arrived.
    const second = new VcsEngine(undefined, root)
    await second.init()
    expect(second.historySnapshot().applications.pending).toHaveLength(0)
    expect(second.historySnapshot().applications.interrupted.map((entry) => entry.id)).toEqual([record.id])
    const resolved = await second.resolveInterruptedApplication(record.id, 'applied', createHash('sha256').update('A2').digest('hex'))
    expect(resolved.status).toBe('applied')
    // The resolution is durable for the first process on its next load.
    const third = new VcsEngine(undefined, root)
    await third.init()
    expect(third.historySnapshot().applications.recent[0]).toMatchObject({ id: record.id, status: 'applied' })
  })
  it('refuses a stale application writer instead of last-write-wins clobbering receipts', async () => {
    const first = new VcsEngine(undefined, root)
    const second = new VcsEngine(undefined, root)
    await first.init()
    await first.commit('Base', 'A')
    await second.init()
    const base = { documentId: 'doc-1', baseContentHash: createHash('sha256').update('A').digest('hex') }
    // Force both journals to load before either writes.
    first.applicationSnapshot()
    second.applicationSnapshot()
    const record = await first.prepareApplication({ ...base, operationId: 'op-1', expectedRevision: first.historySnapshot().revision })
    // The second writer's journal is stale: it must fail closed, not overwrite.
    await expect(second.abortApplication(record.id)).rejects.toThrow('Unknown VCS application')
    await second.prepareApplication({ ...base, operationId: 'op-2', expectedRevision: second.historySnapshot().revision })
      .catch((error: Error) => expect(error.message).toContain('another process'))
    expect(second.applicationSnapshot().pending).toHaveLength(0)
    await second.reloadApplications()
    await expect(second.acknowledgeApplication(record.id, createHash('sha256').update('A2').digest('hex')))
      .rejects.toThrow('restart handling')
    const resolved = await second.resolveInterruptedApplication(record.id, 'applied', createHash('sha256').update('A2').digest('hex'))
    expect(resolved.status).toBe('applied')
    // The durable file still contains exactly one resolution from one writer.
    const third = new VcsEngine(undefined, root)
    await third.init()
    expect(third.historySnapshot().applications.recent).toHaveLength(1)
    expect(third.historySnapshot().applications.pending).toHaveLength(0)
  })
  it('preserves future metadata even when a caller catches its initialization error', async () => {
    const metadata = join(root, 'vcs.json')
    const future = JSON.stringify({ schemaVersion: 99, futureField: 'Preserve' })
    await writeFile(metadata, future)
    const engine = new VcsEngine(undefined, root)
    await expect(engine.init()).rejects.toThrow('Unsupported')
    await expect(engine.commit('Blocked', 'A')).rejects.toThrow('reload history')
    expect(await readFile(metadata, 'utf8')).toBe(future)
  })
  it('does not publish a reference to a pre-existing corrupt content blob', async () => {
    const content = 'New content'
    const hash = createHash('sha256').update(content).digest('hex')
    await mkdir(join(root, 'content'))
    await writeFile(join(root, 'content', `${hash}.html`), 'Corrupt')
    const engine = new VcsEngine(undefined, root)
    await engine.init()
    await expect(engine.commit('Blocked', content)).rejects.toThrow('checksum')
    await expect(readFile(join(root, 'vcs.json'))).rejects.toMatchObject({ code: 'ENOENT' })
    expect(await readFile(join(root, 'content', `${hash}.html`), 'utf8')).toBe('Corrupt')
  })
})
