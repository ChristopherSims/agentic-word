import { describe, expect, it, vi } from 'vitest'
import { mkdtemp, readFile, writeFile } from 'fs/promises'
import { join } from 'path'
import { tmpdir } from 'os'
vi.mock('../../src/main/rust-bridge', () => ({ vcsComputeDiff: () => '', vcsMergeContent: () => null }))
import { createDocumentVcs } from '../../src/main/document-vcs'
import { vcsScope } from '../../src/main/vcs-scope'
import { threeWayMerge } from '../../src/shared/three-way-merge'
import { VcsEngine } from '../../src/main/vcs-engine'

describe('real document VCS persistence', () => {
  it('serializes mutations after failed commits and persists only the recovered history', async () => {
    const root = await mkdtemp(join(tmpdir(), 'lexicon-vcs-'))
    const path = join(root, 'document.html')
    const engine = new VcsEngine(path)
    await engine.init()
    const base = await engine.commit('Base', 'A')
    expect(base.id).toMatch(/^[0-9a-f-]{36}$/)
    let release!: () => void
    let started!: () => void
    const gate = new Promise<void>((resolve) => { release = resolve })
    const entered = new Promise<void>((resolve) => { started = resolve })
    const persist = vi.spyOn(engine as unknown as { persist: () => Promise<void> }, 'persist')
    persist.mockImplementationOnce(async () => {
      started()
      await gate
      throw new Error('disk unavailable')
    })
    const failed = expect(engine.commit('Failed', 'B')).rejects.toThrow('disk unavailable')
    await entered
    let tagFinished = false
    const pendingTag = engine.createTag('safe').then((tag) => { tagFinished = true; return tag })
    await Promise.resolve()
    expect(tagFinished).toBe(false)
    release()
    await failed
    expect((await pendingTag)?.commitId).toBe(base.id)
    persist.mockRestore()
    const reopened = new VcsEngine(path)
    await reopened.init()
    expect(reopened.log().map((commit) => commit.message)).toEqual(['Base'])
    expect(reopened.listTags()[0].commitId).toBe(base.id)
    expect(reopened.getCommit(base.id)?.tags).toEqual(['safe'])
  })
  it('rolls back failed branch, tag, protection, hook, stash and review mutations', async () => {
    const root = await mkdtemp(join(tmpdir(), 'lexicon-vcs-'))
    const engine = new VcsEngine(join(root, 'document.html'))
    await engine.init()
    await engine.commit('Base', 'A')
    await engine.createBranch('topic')
    await engine.createTag('original')
    const baseline = await readFile(join(root, '.lexicon-vcs', 'vcs.json'), 'utf8')
    const persist = vi.spyOn(engine as unknown as { persist: () => Promise<void> }, 'persist')
    const mutations = [
      () => engine.createBranch('failed'),
      () => engine.switchBranch('topic'),
      () => engine.deleteBranch('topic'),
      () => engine.createTag('failed'),
      () => engine.deleteTag('original'),
      () => engine.setHooks({ protectedBranches: ['main'] }),
      () => engine.setBranchProtection('main', { allowDeletion: false }),
      () => engine.stashPush('failed'),
      () => engine.createMergeRequest('topic', 'main', 'failed', '', 'local')
    ]
    for (const mutate of mutations) {
      persist.mockRejectedValueOnce(new Error('disk unavailable'))
      await expect(mutate()).rejects.toThrow('disk unavailable')
    }
    persist.mockRestore()
    await expect(engine.createTag('original')).rejects.toThrow('already exists')
    await engine.createTag('verified')
    const saved = JSON.parse(await readFile(join(root, '.lexicon-vcs', 'vcs.json'), 'utf8'))
    const before = JSON.parse(baseline)
    expect(saved.branches).toEqual(before.branches)
    expect(saved.currentBranch).toBe('main')
    expect(saved.hooks).toEqual(before.hooks)
    expect(saved.stash).toEqual(before.stash)
    expect(saved.branchProtection).toEqual(before.branchProtection)
    expect(saved.mergeRequests).toEqual(before.mergeRequests)
    expect(saved.mergeRequestCounter).toBe(before.mergeRequestCounter)
    expect(saved.tags.map(([name]: [string]) => name)).toEqual(['original', 'verified'])
  })
  it('rejects stale queued branch operations and keeps commits on their originating branch', async () => {
    const root = await mkdtemp(join(tmpdir(), 'lexicon-vcs-'))
    const engine = new VcsEngine(join(root, 'document.html'))
    await engine.init()
    await engine.commit('Base', 'A')
    await engine.createBranch('topic')
    const switchBranch = engine.switchBranch('topic')
    const stale = expect(engine.createBranch('stale')).rejects.toThrow('branch changed')
    const origin = engine.commit('Origin main', 'B')
    await switchBranch
    await stale
    expect((await origin).branch).toBe('main')
    expect(engine.log('topic')[0].message).toBe('Base')
    expect(engine.log('main')[0].message).toBe('Origin main')
  })
  it('keeps uncommitted destination content with the ours merge strategy', async () => {
    const root = await mkdtemp(join(tmpdir(), 'lexicon-vcs-'))
    const engine = new VcsEngine(join(root, 'document.html'))
    await engine.init()
    await engine.commit('Base', 'A')
    await engine.createBranch('topic')
    await engine.switchBranch('topic')
    await engine.commit('Source', 'source')
    await engine.switchBranch('main')
    const merged = await engine.mergeWithStrategy('topic', 'unsaved destination', { strategy: 'ours' })
    expect(merged.commit?.content).toBe('unsaved destination')
  })
  it('rewrites only contiguous branch tails and preserves shared original history', async () => {
    const root = await mkdtemp(join(tmpdir(), 'lexicon-vcs-'))
    const vcs = createDocumentVcs(root)
    await vcsScope.run('rewrite-document', async () => {
      const base = await vcs.commit('Base', 'A\nB')
      const first = await vcs.commit('Change A', 'changed A\nB')
      const second = await vcs.commit('Change B', 'changed A\nchanged B')
      await vcs.createBranch('retained')
      await expect(vcs.rebaseSquash([base.id, second.id])).rejects.toThrow('contiguous')
      expect(vcs.log()[0].id).toBe(second.id)
      await vcs.rebaseReorder([second.id, first.id])
      expect(vcs.log()[0].content).toBe('changed A\nchanged B')
      expect(vcs.log('retained')[0].id).toBe(second.id)
      const reordered = vcs.log()
      await vcs.rebaseEdit(reordered[0].id, 'Renamed')
      expect(vcs.log()[0].message).toBe('Renamed')
      expect(vcs.getCommit(second.id)?.message).toBe('Change B')
      const current = vcs.log()
      const squashed = await vcs.rebaseSquash([current[0].id, current[1].id])
      expect(squashed?.content).toBe('changed A\nchanged B')
      expect(vcs.log('retained').map((commit) => commit.id)).toEqual([second.id, first.id, base.id])
    })
  })
  it('enforces protection on history rewriting and branch deletion', async () => {
    const root = await mkdtemp(join(tmpdir(), 'lexicon-vcs-'))
    const vcs = createDocumentVcs(root)
    await vcsScope.run('protected-document', async () => {
      const first = await vcs.commit('First', 'A')
      const second = await vcs.commit('Second', 'B')
      await vcs.createBranch('locked')
      await vcs.setBranchProtection('locked', { allowDeletion: false })
      await expect(vcs.deleteBranch('locked')).rejects.toThrow('protected')
      await vcs.setHooks({ protectedBranches: ['main'] })
      await expect(vcs.rebaseSquash([first.id, second.id])).rejects.toThrow('protected')
      await expect(vcs.rebaseReorder([first.id, second.id])).rejects.toThrow('protected')
      await expect(vcs.rebaseEdit(first.id, 'Blocked')).rejects.toThrow('protected')
      expect(vcs.log()[0].id).toBe(second.id)
    })
  })
  it('rolls back a failed history publication without deleting original commits', async () => {
    const root = await mkdtemp(join(tmpdir(), 'lexicon-vcs-'))
    const engine = new VcsEngine(join(root, 'document.html'))
    await engine.init()
    const first = await engine.commit('First', 'A')
    const second = await engine.commit('Second', 'B')
    const persist = vi.spyOn(engine as unknown as { persist: () => Promise<void> }, 'persist').mockRejectedValueOnce(new Error('disk unavailable'))
    await expect(engine.rebaseSquash([first.id, second.id])).rejects.toThrow('disk unavailable')
    expect(engine.log().map((commit) => commit.id)).toEqual([second.id, first.id])
    persist.mockRestore()
  })
  it('retains legacy protection when no explicit protection map was persisted', async () => {
    const root = await mkdtemp(join(tmpdir(), 'lexicon-vcs-'))
    const path = join(root, 'document.html')
    const engine = new VcsEngine(path)
    await engine.init()
    const commit = await engine.commit('Original', 'A')
    const store = join(root, '.lexicon-vcs', 'vcs.json')
    const data = JSON.parse(await readFile(store, 'utf8'))
    data.branches[0][1].protected = true
    await writeFile(store, JSON.stringify(data))
    const reopened = new VcsEngine(path)
    await reopened.init()
    await expect(reopened.commit('Blocked', 'B')).rejects.toThrow('legacy protection')
    await expect(reopened.rebaseEdit(commit.id, 'Blocked')).rejects.toThrow('protected')
    expect(reopened.log()[0].message).toBe('Original')
  })
  it('maps changes against the common ancestor instead of positional lines', () => {
    const result = threeWayMerge('A\nB\nC', 'inserted\nA\nB\nC', 'A\nB\nchanged C')
    expect(result.conflicts).toEqual([])
    expect(result.content).toBe('inserted\nA\nB\nchanged C')
    expect(threeWayMerge('A\nB', 'A\nours', 'A\ntheirs').conflicts).toHaveLength(1)
  })
  it('isolates documents in the same directory and reloads them on restart', async () => {
    const root = await mkdtemp(join(tmpdir(), 'lexicon-vcs-'))
    const vcs = createDocumentVcs(root)
    await vcsScope.run('doc-a', () => vcs.commit('A', '<p>A</p>'))
    await vcsScope.run('doc-b', () => vcs.commit('B', '<p>B</p>'))
    const reopened = createDocumentVcs(root)
    expect(vcsScope.run('doc-a', () => reopened.log().map((c) => c.message))).toEqual(['A'])
    expect(vcsScope.run('doc-b', () => reopened.log().map((c) => c.message))).toEqual(['B'])
    expect(() => reopened.log()).toThrow('identity')
  })
  it('exports removals and enforces configured protection', async () => {
    const root = await mkdtemp(join(tmpdir(), 'lexicon-vcs-'))
    const vcs = createDocumentVcs(root)
    await vcsScope.run('doc-a', async () => {
      await vcs.commit('Before', 'removed\nsame')
      await vcs.commit('After', 'replacement\nsame')
      expect(await vcs.exportPatch()).toContain('-removed')
      await vcs.setHooks({ protectedBranches: ['main'] })
      await expect(vcs.commit('Blocked', 'content')).rejects.toThrow('protected')
      expect(vcs.log()).toHaveLength(2)
    })
  })
  it('preserves destination changes when merging or cherry-picking', async () => {
    const root = await mkdtemp(join(tmpdir(), 'lexicon-vcs-'))
    const vcs = createDocumentVcs(root)
    await vcsScope.run('merge-document', async () => {
      await vcs.commit('Base', 'A\nB\nC')
      await vcs.createBranch('topic')
      await vcs.switchBranch('topic')
      const source = await vcs.commit('Source', 'A\nB\nsource C')
      await vcs.switchBranch('main')
      await vcs.commit('Destination', 'inserted\nA\nB\nC')
      const picked = await vcs.cherryPick(source.id)
      expect(picked.commit?.content).toBe('inserted\nA\nB\nsource C')
      await vcs.setHooks({ protectedBranches: ['main'] })
      await expect(vcs.merge('topic', picked.commit!.content)).rejects.toThrow('approved merge request')
    })
  })
})
