import { afterEach, describe, expect, it } from 'vitest'
import { mkdtemp, readFile, rm, writeFile } from 'fs/promises'
import { tmpdir } from 'os'
import { join } from 'path'
import { execFileSync } from 'child_process'
import { VcsEngine } from '../../src/main/vcs-engine'

const roots: string[] = []
afterEach(async () => { for (const root of roots.splice(0)) await rm(root, { recursive: true, force: true }) })
const directory = async () => { const root = await mkdtemp(join(tmpdir(), 'lexicon-git-test-')); roots.push(root); return root }
const git = (root: string, ...args: string[]) => execFileSync('git', ['--git-dir', join(root, 'history.git'), ...args], { encoding: 'utf8', windowsHide: true })

describe('native Git document history', () => {
  it('records native commits/branches/tags, reloads exact Unicode, and passes Git fsck', async () => {
    const root = await directory(), engine = new VcsEngine(undefined, root, 'git')
    await engine.init()
    const model = { type: 'doc', content: [{ type: 'paragraph', content: [{ type: 'text', text: 'Résumé 世界' }] }] }
    const first = await engine.commit('First', '<p>Résumé 世界</p>', model)
    await engine.createBranch('feature')
    await engine.switchBranch('feature')
    const second = await engine.commit('Next', '<p>Résumé 世界!</p>')
    await engine.createTag('release')
    expect(git(root, 'fsck', '--full')).toBeTypeOf('string')
    expect(git(root, 'for-each-ref', '--format=%(refname)', 'refs/heads/lexicon')).toContain('refs/heads/lexicon/')
    const reloaded = new VcsEngine(undefined, root, 'git'); reloaded.initSync()
    expect(reloaded.log().map(commit => commit.id)).toEqual([second.id, first.id])
    expect(reloaded.getCommit(second.id)?.content).toBe('<p>Résumé 世界!</p>')
    expect(reloaded.getCommit(first.id)?.model).toEqual(model)
    expect(reloaded.listTags()[0].name).toBe('release')
  })
  it('imports old history without modifying its manifest or content bytes', async () => {
    const root = await directory(), legacy = new VcsEngine(undefined, root)
    await legacy.init(); const old = await legacy.commit('Legacy', '<p>original</p>')
    const before = await readFile(join(root, 'vcs.json'))
    const migrated = new VcsEngine(undefined, root, 'git'); migrated.initSync()
    await migrated.commit('New', '<p>new</p>')
    expect(await readFile(join(root, 'vcs.json'))).toEqual(before)
    const reloaded = new VcsEngine(undefined, root, 'git'); reloaded.initSync()
    expect(reloaded.getCommit(old.id)?.content).toBe(old.content)
    expect(reloaded.log()).toHaveLength(2)
  })
  it('refuses a stale writer and preserves both the published Git graph and its own state', async () => {
    const root = await directory(), writer = new VcsEngine(undefined, root, 'git')
    await writer.init(); await writer.commit('First', '<p>first</p>')
    const stale = new VcsEngine(undefined, root, 'git'); stale.initSync()
    const next = await writer.commit('Next', '<p>next</p>')
    await expect(stale.commit('Stale', '<p>stale</p>')).rejects.toThrow(/another process/)
    expect(stale.log()).toHaveLength(1)
    const check = new VcsEngine(undefined, root, 'git'); check.initSync()
    expect(check.log()[0].id).toBe(next.id)
  })
  it('exports real unified diffs and refuses incorrect patch bases without touching history', async () => {
    const root = await directory(), engine = new VcsEngine(undefined, root, 'git')
    await engine.init()
    const old = await engine.commit('Old', '<p>first</p>')
    const next = await engine.commit('Next', '<p>second</p>')
    const patch = await engine.exportPatch(old.id, next.id)
    expect(patch).toContain('--- a/document.html')
    expect(patch).toContain('@@')
    expect(await engine.importPatch(patch, old.content)).toEqual({ success: true, content: next.content })
    expect((await engine.importPatch(patch, '<p>different user edits</p>')).success).toBe(false)
    const extraFile = '\ndiff --git a/other.html b/other.html\nnew file mode 100644\n--- /dev/null\n+++ b/other.html\n@@ -0,0 +1 @@\n+not authorized\n'
    expect((await engine.importPatch(patch + extraFile, old.content)).success).toBe(false)
    expect(engine.log()[0].id).toBe(next.id)
  })
  it('imports a 5,000-commit legacy chain without recursive overflow or source deletion', async () => {
    const root = await directory()
    const commits = Array.from({ length: 5000 }, (_, index) => [`legacy-${index}`, {
      id: `legacy-${index}`, message: `Legacy ${index}`, timestamp: index + 1, parents: index ? [`legacy-${index - 1}`] : [],
      branch: 'main', tags: [], content: '<p>shared content</p>'
    }])
    const raw = JSON.stringify({ schemaVersion: 2, commits, branches: [['main', { name: 'main', head: 'legacy-4999' }]], tags: [], currentBranch: 'main' })
    await writeFile(join(root, 'vcs.json'), raw)
    const engine = new VcsEngine(undefined, root, 'git'); engine.initSync()
    await engine.createTag('migrated')
    expect(await readFile(join(root, 'vcs.json'), 'utf8')).toBe(raw)
    const restored = new VcsEngine(undefined, root, 'git'); restored.initSync()
    expect(restored.log()).toHaveLength(5000)
    expect(restored.getCommit('legacy-0')?.content).toBe('<p>shared content</p>')
  }, 75000)
  it('does not silently fall back to retained legacy files when a published Git ref disappears', async () => {
    const root = await directory(), legacy = new VcsEngine(undefined, root)
    await legacy.init(); await legacy.commit('Old', '<p>old</p>')
    const engine = new VcsEngine(undefined, root, 'git'); engine.initSync()
    await engine.createTag('migrated')
    git(root, 'update-ref', '-d', 'refs/lexicon/state')
    expect(() => new VcsEngine(undefined, root, 'git').initSync()).toThrow('legacy fallback was refused')
  })
})
