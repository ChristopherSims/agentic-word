import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { mkdtemp, rm } from 'fs/promises'
import { join } from 'path'
import { tmpdir } from 'os'
vi.mock('../../src/main/rust-bridge', () => ({ vcsComputeDiff: () => '', vcsMergeContent: () => null }))
import { VcsEngine } from '../../src/main/vcs-engine'
import { createHash } from 'crypto'

let root: string
let engine: VcsEngine
beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), 'lexicon-vcs-reads-'))
  engine = new VcsEngine(undefined, root)
  await engine.init()
})
afterEach(async () => { vi.restoreAllMocks(); await rm(root, { recursive: true, force: true }) })

function holdPublication(fail = false) {
  let release!: () => void
  let started!: () => void
  const gate = new Promise<void>((resolve) => { release = resolve })
  const entered = new Promise<void>((resolve) => { started = resolve })
  const target = engine as unknown as { persist(): Promise<void> }
  const real = target.persist.bind(engine)
  vi.spyOn(target, 'persist').mockImplementationOnce(async () => {
    started()
    await gate
    if (fail) throw new Error('publication failed')
    await real()
  })
  return { release, entered }
}

describe('published VCS read isolation', () => {
  it('returns one revision-bound aggregate without exposing pending publication', async () => {
    const base = await engine.commit('Base', 'A')
    const before = engine.historySnapshot('graph')
    const hold = holdPublication()
    const pending = engine.commit('Next', 'B')
    await hold.entered
    expect(engine.historySnapshot('graph')).toEqual(before)
    hold.release()
    const next = await pending
    const after = engine.historySnapshot('graph')
    expect(after.revision).not.toBe(before.revision)
    expect(after.commits.map((commit) => commit.id)).toEqual([next.id, base.id])
    expect(after.branches.find((branch) => branch.current)?.head).toBe(after.commits[0].id)
    expect(after.graph?.nodes).toHaveLength(2)
    expect(after.stash).toBeUndefined()
  })
  it('keeps aggregate revision unchanged after failure and detaches optional views', async () => {
    await engine.commit('Base', 'A')
    await engine.stashPush('Saved')
    const before = engine.historySnapshot('stash')
    const hold = holdPublication(true)
    const failed = expect(engine.createTag('failed')).rejects.toThrow('publication failed')
    await hold.entered
    expect(engine.historySnapshot('stash')).toEqual(before)
    hold.release()
    await failed
    expect(engine.historySnapshot('stash')).toEqual(before)
    before.stash![0].content = 'Injected'
    expect(engine.historySnapshot('stash').stash![0].content).toBe('A')
    expect(engine.historySnapshot('blame', 'A').blame).toHaveLength(1)
    expect(() => engine.historySnapshot('invalid' as never)).toThrow('Invalid VCS snapshot view')
    expect(() => engine.historySnapshot('blame', 'x'.repeat(2 * 1024 * 1024 + 1))).toThrow('within 2 MiB')
  })
  it('hides tentative commits from history, graph, diff and patch reads', async () => {
    const base = await engine.commit('Base', 'A')
    const hold = holdPublication()
    const pending = engine.commit('Tentative', 'B')
    await hold.entered
    expect(engine.log().map((commit) => commit.message)).toEqual(['Base'])
    expect(engine.listBranches()[0].head).toBe(base.id)
    expect(engine.graphWithLanes().nodes).toHaveLength(1)
    expect(engine.diff().toContent).toBe('A')
    expect(await engine.exportPatch()).not.toContain('Tentative')
    hold.release()
    const published = await pending
    expect(engine.getCommit(published.id)?.content).toBe('B')
    expect(engine.log()).toHaveLength(2)
  })
  it('hides tentative tags and their changes to commit metadata', async () => {
    const base = await engine.commit('Base', 'A')
    const hold = holdPublication()
    const pending = engine.createTag('new-tag')
    await hold.entered
    expect(engine.listTags()).toEqual([])
    expect(engine.getCommit(base.id)?.tags).toEqual([])
    hold.release()
    await pending
    expect(engine.listTags()[0].name).toBe('new-tag')
    expect(engine.getCommit(base.id)?.tags).toEqual(['new-tag'])
  })
  it('keeps failed hook changes invisible before and after rollback', async () => {
    await engine.commit('Base', 'A')
    const hold = holdPublication(true)
    const failed = expect(engine.setHooks({ protectedBranches: ['main'] })).rejects.toThrow('publication failed')
    await hold.entered
    expect(engine.getHooks().protectedBranches).toEqual([])
    expect(engine.validateCommit('Allowed').valid).toBe(true)
    hold.release()
    await failed
    expect(engine.getHooks().protectedBranches).toEqual([])
    await expect(engine.commit('Allowed', 'B')).resolves.toMatchObject({ content: 'B' })
  })
  it('binds requests during a pending switch to the last published branch', async () => {
    await engine.commit('Base', 'A')
    await engine.createBranch('topic')
    const hold = holdPublication()
    const switching = engine.switchBranch('topic')
    await hold.entered
    expect(engine.currentBranch()).toBe('main')
    const queued = engine.commit('Still main', 'B')
    hold.release()
    await switching
    expect((await queued).branch).toBe('main')
    expect(engine.currentBranch()).toBe('topic')
    expect(engine.log('topic').map((commit) => commit.message)).toEqual(['Base'])
    expect(engine.log('main')[0].message).toBe('Still main')
  })
  it('returns detached results that cannot silently alter engine metadata', async () => {
    const base = await engine.commit('Base', 'A')
    base.message = 'Injected'
    base.parents.push('fake-parent')
    const history = engine.log()
    history[0].tags.push('fake-tag')
    engine.getHooks().protectedBranches.push('main')
    expect(engine.getCommit(base.id)).toMatchObject({ message: 'Base', parents: [], tags: [] })
    await expect(engine.commit('Next', 'B')).resolves.toMatchObject({ content: 'B' })
    const tag = await engine.createTag('real')
    tag!.name = 'Injected'
    expect(engine.listTags()[0].name).toBe('real')
  })
  it('binds a prepared application to the last published revision during a pending publication', async () => {
    await engine.commit('Base', 'A')
    const published = engine.historySnapshot().revision
    const hold = holdPublication()
    const pending = engine.commit('Tentative', 'B')
    await hold.entered
    // The tentative commit is not published yet, so its revision is not bindable.
    const record = await engine.prepareApplication({
      documentId: 'doc-1', operationId: 'op-1',
      baseContentHash: createHash('sha256').update('A').digest('hex'),
      expectedRevision: published
    })
    expect(record.revision).toBe(published)
    await expect(engine.prepareApplication({
      documentId: 'doc-1', operationId: 'op-2',
      baseContentHash: createHash('sha256').update('B').digest('hex'),
      expectedRevision: 'unpublished:99'
    })).rejects.toThrow('stale')
    expect(engine.historySnapshot().applications.pending.map((entry) => entry.id)).toEqual([record.id])
    hold.release()
    const next = await pending
    // After publication the stale revision is rejected and the base must match the new head.
    await expect(engine.prepareApplication({
      documentId: 'doc-1', operationId: 'op-3',
      baseContentHash: createHash('sha256').update('A').digest('hex'),
      expectedRevision: published
    })).rejects.toThrow('stale')
    const after = engine.historySnapshot()
    const bound = await engine.prepareApplication({
      documentId: 'doc-1', operationId: 'op-4',
      baseContentHash: createHash('sha256').update('B').digest('hex'),
      expectedRevision: after.revision
    })
    expect(bound.revision).toBe(after.revision)
    expect(engine.getCommit(next.id)?.content).toBe('B')
  })
  it('keeps pending stash removal invisible to list and application reads', async () => {
    await engine.commit('Base', 'A')
    const stash = (await engine.stashPush('Saved'))!
    const hold = holdPublication()
    const dropping = engine.stashDrop(stash.id)
    await hold.entered
    expect(engine.stashList()).toHaveLength(1)
    const applied = (await engine.stashApply(stash.id))!
    applied.content = 'Injected'
    expect((await engine.stashApply(stash.id))?.content).toBe('A')
    hold.release()
    await dropping
    expect(await engine.stashApply(stash.id)).toBeNull()
  })
})
