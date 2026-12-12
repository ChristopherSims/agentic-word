import { readFile, writeFile, mkdir, readdir, lstat, rename } from 'fs/promises'
import { existsSync, readFileSync, writeFileSync } from 'fs'
import { join, dirname } from 'path'
import { v4 as uuid } from 'uuid'
import { vcsComputeDiff, vcsMergeContent } from './rust-bridge'
import { atomicWriteFile } from './atomic-file'
import { withVcsWriteLock } from './vcs-write-lock'
import { threeWayMerge } from '../shared/three-way-merge'
import { createHash } from 'crypto'
import { AsyncLocalStorage } from 'async_hooks'
import type { VcsHistorySnapshot, VcsSnapshotView } from '../shared/vcs-snapshot'
import { VcsApplicationJournal } from './vcs-application-journal'
import { GitHistoryStore } from './git-history-store'
import type { VcsApplicationPrepare, VcsApplicationRecord, VcsApplicationSnapshot } from '../shared/vcs-application'
import type {
  VcsCommit as Commit,
  VcsBranch as Branch,
  VcsTag as Tag,
  VcsMergeResult as MergeResult,
  VcsMergeConflict as MergeConflict,
  VcsGraphNode as GraphNode,
  VcsDiffLine as DiffLine,
  VcsStashEntry as StashEntry,
  VcsHooks,
  MergeStrategy,
  VcsMergeOptions,
  VcsBranchProtection,
  VcsMergeRequest,
  VcsReview,
  VcsStatusCheck
} from '../shared/types'

export type {
  Commit,
  Branch,
  Tag,
  MergeResult,
  MergeConflict,
  GraphNode,
  DiffLine,
  StashEntry,
  VcsHooks,
  MergeStrategy,
  VcsMergeOptions,
  VcsBranchProtection,
  VcsMergeRequest,
  VcsReview,
  VcsStatusCheck
}

export class VcsEngine {
  private storePath: string
  private commits: Map<string, Commit> = new Map()
  private branches: Map<string, Branch> = new Map()
  private tags: Map<string, Tag> = new Map()
  private currentBranchName: string = 'main'
  private stash: StashEntry[] = []
  private hooks: VcsHooks = {
    preCommitLint: false,
    commitMessageTemplate: '',
    protectedBranches: [],
    requireCommitMessage: true
  }
  // v0.4.8: Advanced VCS Features
  private branchProtection: Map<string, VcsBranchProtection> = new Map()
  private mergeRequests: Map<string, VcsMergeRequest> = new Map()
  private mergeRequestCounter: number = 0
  private mutationQueue: Promise<void> = Promise.resolve()
  private mutationContext = new AsyncLocalStorage<{ active: boolean }>()
  private readEpoch = uuid()
  private publishedRevision = 0
  private pendingReadState?: ReturnType<VcsEngine['readStateReferences']>

  private readStateReferences() {
    return {
      commits: this.commits, branches: this.branches, tags: this.tags, stash: this.stash,
      currentBranchName: this.currentBranchName, hooks: this.hooks,
      branchProtection: this.branchProtection, mergeRequests: this.mergeRequests,
      mergeRequestCounter: this.mergeRequestCounter, contentHashes: this.contentHashes
    }
  }

  /** Synchronous readers see the last completed transaction, never tentative metadata. */
  private readCommitted<T>(operation: () => T): T {
    if (this.mutationContext.getStore()?.active) return operation()
    const live = this.readStateReferences()
    try {
      if (this.pendingReadState) Object.assign(this, this.pendingReadState)
      return structuredClone(operation())
    } finally {
      Object.assign(this, live)
    }
  }

  private mutate<T>(operation: () => Promise<T>): Promise<T> {
    if (this.mutationContext.getStore()?.active) return operation()
    const result = this.mutationQueue.then(async () => {
      // Copy mutable metadata, but retain immutable content strings without cloning the entire history.
      const snapshot = {
        commits: new Map(Array.from(this.commits, ([id, commit]) => [id, { ...commit, parents: [...commit.parents], tags: [...commit.tags] }])),
        branches: new Map(Array.from(this.branches, ([name, branch]) => [name, { ...branch }])),
        tags: new Map(Array.from(this.tags, ([name, tag]) => [name, { ...tag }])),
        stash: this.stash.map((entry) => ({ ...entry })),
        currentBranchName: this.currentBranchName,
        hooks: structuredClone(this.hooks),
        branchProtection: structuredClone(this.branchProtection),
        mergeRequests: structuredClone(this.mergeRequests),
        mergeRequestCounter: this.mergeRequestCounter,
        contentHashes: new Map(this.contentHashes)
      }
      this.pendingReadState = snapshot
      const context = { active: true }
      try {
        const result = structuredClone(await this.mutationContext.run(context, operation))
        this.publishedRevision++
        return result
      } catch (error) {
        Object.assign(this, snapshot)
        throw error
      } finally {
        context.active = false
        this.pendingReadState = undefined
      }
    })
    this.mutationQueue = result.then(() => {}, () => {})
    return result
  }

  private gitHistory?: GitHistoryStore
  constructor(docFilePath?: string, storePath?: string, backend: 'legacy' | 'git' = 'legacy') {
    if (storePath) {
      this.storePath = storePath
    } else
    if (docFilePath) {
      this.storePath = join(dirname(docFilePath), '.lexicon-vcs')
    } else {
      this.storePath = join(process.cwd(), '.lexicon-vcs')
    }
    if (backend === 'git') this.gitHistory = new GitHistoryStore(this.storePath)
    this.branches.set('main', { name: 'main', head: '', protected: false })
    // All state-changing public methods share the same transaction queue.
    // Nested operations (such as cherry-pick -> commit) reuse their active transaction.
    const mutations = [
      'createBranch', 'switchBranch', 'deleteBranch', 'createTag', 'deleteTag', 'merge',
      'cherryPick', 'stashPush', 'stashPop', 'stashDrop', 'rebaseSquash', 'rebaseReorder',
      'rebaseEdit', 'setHooks', 'setBranchProtection', 'removeBranchProtection',
      'createMergeRequest', 'approveMergeRequest', 'rejectMergeRequest', 'closeMergeRequest',
      'mergeWithStrategy', 'mergeMergeRequest', 'completeMergeRequest'
    ] as const
    for (const name of mutations) {
      const operation = this[name].bind(this) as (...args: never[]) => Promise<unknown>
      Object.defineProperty(this, name, {
        configurable: true,
        writable: true,
        value: async (...args: never[]) => {
          const captured = structuredClone(args)
          const branchName = this.currentBranch()
          const branchBound = ['createBranch', 'createTag', 'merge', 'cherryPick', 'stashPush',
            'rebaseSquash', 'rebaseReorder', 'rebaseEdit', 'mergeWithStrategy', 'mergeMergeRequest',
            'completeMergeRequest'].includes(name)
          return this.mutate(() => {
            if (branchBound && this.currentBranchName !== branchName) throw new Error('VCS branch changed while operation was pending')
            return operation(...captured)
          })
        }
      })
    }
    const reads = [
      'log', 'logMetadata', 'getCommit', 'listBranches', 'currentBranch', 'listTags', 'revert', 'diff',
      'stashList', 'blame', 'getHooks', 'validateCommit', 'graphWithLanes',
      'getBranchProtection', 'listBranchProtections', 'getMergeRequest', 'listMergeRequests',
      'getThreeWayMergeDiff'
    ] as const
    for (const name of reads) {
      const operation = this[name].bind(this) as (...args: never[]) => unknown
      Object.defineProperty(this, name, {
        configurable: true,
        writable: true,
        value: (...args: never[]) => this.readCommitted(() => operation(...args))
      })
    }
  }

  setDocPath(docFilePath: string): void {
    this.storePath = join(dirname(docFilePath), '.lexicon-vcs')
    this.applicationJournal = undefined
    if (this.gitHistory) this.gitHistory = new GitHistoryStore(this.storePath)
  }

  private applicationJournal?: VcsApplicationJournal
  private applications(): VcsApplicationJournal {
    if (!this.applicationJournal) this.applicationJournal = new VcsApplicationJournal(this.storePath)
    return this.applicationJournal
  }

  /** The revision synchronous readers currently observe; applications bind to it. */
  private publishedRevisionStamp(): string {
    return this.readCommitted(() => `${this.readEpoch}:${this.publishedRevision}`)
  }

  /**
   * Phase one of a two-phase editor application. Durably records the intent,
   * bound to the document, the operation identity, the currently published
   * revision and the exact before-hash of the editor content (which may be
   * unsaved, so it is authoritatively captured, not matched against the head).
   * Backend mutation flows (revert/merge/cherry-pick) additionally pass
   * `sourceCommitId`; the engine verifies the commit exists in published
   * history and captures its exact content hash as `sourceContentHash`, so
   * the record binds the precise VCS object being applied. Never marks the
   * application applied.
   */
  async prepareApplication(input: VcsApplicationPrepare): Promise<VcsApplicationRecord> {
    if (!input || typeof input !== 'object') throw new Error('Invalid VCS application prepare request')
    const published = this.publishedRevisionStamp()
    if (input.expectedRevision !== published) {
      throw new Error('VCS application is stale; the published revision changed since it was read')
    }
    let sourceContentHash: string | undefined
    if (input.sourceCommitId !== undefined) {
      sourceContentHash = this.readCommitted(() => {
        const commit = this.commits.get(input.sourceCommitId!)
        if (!commit) throw new Error('VCS application source commit does not exist in published history')
        return createHash('sha256').update(commit.content).digest('hex')
      })
    }
    return this.applications().prepare({ ...input, ...(sourceContentHash ? { sourceContentHash } : {}) })
  }

  /** Re-read the application journal after another writer advanced it; required before writing again once stale. */
  async reloadApplications(): Promise<VcsApplicationSnapshot> {
    return this.applications().reload()
  }

  /**
   * Phase two: the editor acknowledged the applied content with its exact
   * after-hash. This is the only path that marks an application successful.
   */
  async acknowledgeApplication(id: string, afterContentHash: string): Promise<VcsApplicationRecord> {
    return this.applications().acknowledge(id, afterContentHash)
  }

  async abortApplication(id: string, reason?: string): Promise<VcsApplicationRecord> {
    return this.applications().abort(id, reason)
  }

  /** Restart handling for applications a crash left prepared. */
  async resolveInterruptedApplication(id: string, decision: 'applied' | 'aborted', afterContentHash?: string, reason?: string): Promise<VcsApplicationRecord> {
    return this.applications().resolveInterrupted(id, decision, afterContentHash, reason)
  }

  applicationSnapshot(recentLimit?: number): VcsApplicationSnapshot {
    return this.applications().snapshot(recentLimit)
  }

  async init(): Promise<void> {
    if (!existsSync(this.storePath)) {
      await mkdir(this.storePath, { recursive: true })
    }
    await this.load()
  }
  initSync(): void {
    const gitMetadata = this.gitHistory?.load()
    if (gitMetadata) {
      this.loadData(JSON.parse(gitMetadata), true)
      // Keep the immutable legacy source bound to its original checksum.
      const legacy = join(this.storePath, 'vcs.json')
      if (existsSync(legacy)) this.publishedDiskHash = createHash('sha256').update(readFileSync(legacy)).digest('hex')
      return
    }
    const filePath = join(this.storePath, 'vcs.json')
    if (existsSync(filePath)) {
      const raw = readFileSync(filePath, 'utf8')
      this.loadData(JSON.parse(raw))
      this.publishedDiskHash = createHash('sha256').update(raw).digest('hex')
    }
  }

  async commit(message: string, content: string, model?: Record<string, unknown>): Promise<Commit> {
    const branchName = this.currentBranch()
    const captured = model === undefined ? undefined : structuredClone(model)
    return this.mutate(() => this.commitNow(message, content, branchName, captured))
  }
  async archiveWordSource(bytes: Buffer, baseline: Record<string, unknown>, signal?: AbortSignal) {
    if (!this.gitHistory) throw new Error('Word archives require the Git document backend')
    const captured = Buffer.from(bytes)
    const model = structuredClone(baseline)
    return this.mutate(async () => {
      await mkdir(this.storePath, { recursive: true })
      return withVcsWriteLock(join(this.storePath, 'vcs.writer.lock'),
        () => this.gitHistory!.archiveWordSource(captured, model, signal))
    })
  }
  archivedWordSource(ref: string) {
    if (!this.gitHistory) throw new Error('Word archives require the Git document backend')
    return this.gitHistory.readWordSourceArchive(ref)
  }
  historySnapshot(view: VcsSnapshotView = 'history', content = ''): VcsHistorySnapshot {
    if (!['history', 'graph', 'stash', 'blame'].includes(view)) throw new Error('Invalid VCS snapshot view')
    if (typeof content !== 'string' || content.length > 2 * 1024 * 1024) {
      throw new Error('VCS snapshot requires string content within 2 MiB')
    }
    return this.readCommitted(() => ({
      revision: `${this.readEpoch}:${this.publishedRevision}`,
      commits: this.historyReferences().map(({ content, model, ...metadata }) => metadata), branches: this.listBranches(), currentBranch: this.currentBranch(),
      tags: this.listTags(), hooks: this.getHooks(),
      protections: this.listBranchProtections(), mergeRequests: this.listMergeRequests(),
      ...(view === 'graph' ? { graph: this.graphWithLanes() } : {}),
      ...(view === 'stash' ? { stash: this.stashList() } : {}),
      ...(view === 'blame' ? { blame: this.blame(content) } : {}),
      applications: this.applications().snapshot()
    }))
  }
  private async commitNow(message: string, content: string, branchName: string, model?: Record<string, unknown>): Promise<Commit> {
    const validation = this.validateCommit(message, branchName)
    if (!validation.valid) throw new Error(validation.errors.join('; '))
    const branch = this.branches.get(branchName)
    if (!branch) throw new Error('Commit branch no longer exists')
    const previousHead = branch.head
    const commit: Commit = {
      id: uuid(),
      message,
      content,
      timestamp: Date.now(),
      parents: branch.head ? [branch.head] : [],
      branch: branchName,
      tags: [],
      ...(model ? { model } : {})
    }

    this.commits.set(commit.id, commit)
    branch.head = commit.id
    try {
      await this.persist()
    } catch (error) {
      this.commits.delete(commit.id)
      if (branch.head === commit.id) branch.head = previousHead
      throw error
    }
    return commit
  }

  log(branchName?: string): Commit[] {
    return this.historyReferences(branchName)
  }
  logMetadata(branchName?: string): Array<Omit<Commit, 'content'>> {
    return this.historyReferences(branchName).map(({ content, model, ...metadata }) => metadata)
  }
  private historyReferences(branchName?: string): Commit[] {
    const branch = this.branches.get(branchName || this.currentBranchName)
    if (!branch?.head) return []

    const result: Commit[] = []
    const visited = new Set<string>()
    const queue = [branch.head]

    let cursor = 0
    while (cursor < queue.length) {
      const id = queue[cursor++]
      if (visited.has(id)) continue
      visited.add(id)

      const commit = this.commits.get(id)
      if (!commit) continue

      result.push(commit)
      for (const p of commit.parents) {
        if (!visited.has(p)) queue.push(p)
      }
    }

    return result
  }

  getCommit(id: string): Commit | null {
    return this.commits.get(id) || null
  }

  async createBranch(name: string): Promise<Branch> {
    if (!name || name.length > 200 || this.branches.has(name)) throw new Error('Branch name is empty, too long, or already exists')
    const current = this.branches.get(this.currentBranchName)!
    const branch: Branch = { name, head: current.head }
    this.branches.set(name, branch)
    await this.persist()
    return branch
  }

  async switchBranch(name: string, expectedHead?: string): Promise<boolean> {
    if (!this.branches.has(name)) return false
    if (expectedHead !== undefined && this.branches.get(name)!.head !== expectedHead) throw new Error('Target branch advanced while checkout was pending')
    this.currentBranchName = name
    await this.persist()
    return true
  }

  listBranches(): { name: string; head: string; current: boolean }[] {
    return Array.from(this.branches.values()).map((b) => ({
      name: b.name,
      head: b.head,
      current: b.name === this.currentBranchName
    }))
  }

  currentBranch(): string {
    return this.currentBranchName
  }

  async deleteBranch(name: string): Promise<boolean> {
    if (name === 'main' || name === this.currentBranchName) return false
    if (this.hooks.protectedBranches.includes(name) ||
        (this.branches.get(name)?.protected && !this.branchProtection.has(name)) ||
        (this.branchProtection.has(name) && !this.branchProtection.get(name)?.allowDeletion)) {
      throw new Error(`Branch '${name}' is protected against deletion`)
    }
    const deleted = this.branches.delete(name)
    if (deleted) await this.persist()
    return deleted
  }

  async createTag(name: string, commitId?: string): Promise<Tag | null> {
    if (!name || name.length > 200 || this.tags.has(name)) throw new Error('Tag name is empty, too long, or already exists')
    const cId = commitId || this.branches.get(this.currentBranchName)?.head
    if (!cId || !this.commits.has(cId)) return null

    const tag: Tag = { name, commitId: cId, timestamp: Date.now() }
    this.tags.set(name, tag)

    const commit = this.commits.get(cId)!
    commit.tags = [...commit.tags, name]
    await this.persist()
    return tag
  }

  async deleteTag(name: string): Promise<boolean> {
    const tag = this.tags.get(name)
    if (!tag) return false

    const commit = this.commits.get(tag.commitId)
    if (commit) {
      commit.tags = commit.tags.filter((t) => t !== name)
    }
    this.tags.delete(name)
    await this.persist()
    return true
  }

  listTags(): Tag[] {
    return Array.from(this.tags.values()).sort((a, b) => b.timestamp - a.timestamp)
  }

  async merge(sourceBranch: string, content: string, message?: string): Promise<MergeResult> {
    this.assertMergePolicy(sourceBranch)
    const source = this.branches.get(sourceBranch)
    const target = this.branches.get(this.currentBranchName)

    if (!source || !target) {
      return { success: false, conflicts: [] }
    }

    if (source.head === target.head) {
      return { success: true, commit: undefined, conflicts: [] } // already merged
    }

    // Find common ancestor
    const ancestorId = this.findCommonAncestor(target.head, source.head)

    // Check for conflicts
    const ancestorContent = ancestorId ? this.commits.get(ancestorId)?.content || '' : ''
    const targetContent = target.head ? this.commits.get(target.head)?.content || '' : ''
    const sourceContent = source.head ? this.commits.get(source.head)?.content || '' : ''

    const merged = threeWayMerge(ancestorContent, content, sourceContent)
    const conflicts = merged.conflicts

    if (conflicts.length > 0) {
      return { success: false, conflicts }
    }

    // No conflicts — create merge commit
    const mergeCommit: Commit = {
      id: uuid(),
      message: message || `Merge '${sourceBranch}' into '${this.currentBranchName}'`,
      content: merged.content,
      timestamp: Date.now(),
      parents: [target.head, source.head].filter(Boolean),
      branch: this.currentBranchName,
      tags: []
    }

    this.commits.set(mergeCommit.id, mergeCommit)
    target.head = mergeCommit.id
    await this.persist()

    return { success: true, commit: mergeCommit, conflicts: [] }
  }

  async cherryPick(commitId: string, workingContent?: string): Promise<MergeResult> {
    const source = this.commits.get(commitId)
    if (!source) return { success: false, conflicts: [] }
    if (source.parents.length > 1) throw new Error('Cherry-picking a merge commit requires explicit parent selection')

    const branch = this.branches.get(this.currentBranchName)!
    const currentContent = workingContent ?? (branch.head ? this.commits.get(branch.head)?.content || '' : '')

    const base = source.parents[0] ? this.commits.get(source.parents[0])?.content : ''
    if (base === undefined) throw new Error('Cherry-pick ancestor is unavailable')
    const merged = threeWayMerge(base, currentContent, source.content)
    if (merged.conflicts.length) return { success: false, conflicts: merged.conflicts }
    const picked = await this.commit(`(cherry-pick ${source.id}) ${source.message}`, merged.content)
    return { success: true, commit: picked, conflicts: [] }
  }

  revert(commitId: string): string | null {
    const commit = this.commits.get(commitId)
    if (!commit) return null
    return commit.content
  }

  diff(fromId?: string, toId?: string): { from: string; to: string; fromContent: string; toContent: string; changes: DiffLine[] } {
    const branch = this.branches.get(this.currentBranchName)!
    const toCommitId = toId || branch.head
    const fromCommitId = fromId || (toCommitId ? this.commits.get(toCommitId)?.parents[0] || '' : '')

    const fromContent = fromCommitId ? this.commits.get(fromCommitId)?.content || '' : ''
    const toContent = toCommitId ? this.commits.get(toCommitId)?.content || '' : ''

    return {
      from: fromCommitId || '(empty)',
      to: toCommitId || '(empty)',
      fromContent,
      toContent,
      changes: this.computeDiff(fromContent, toContent)
    }
  }

  private findCommonAncestor(a: string, b: string): string | null {
    const ancestorsA = new Set<string>()
    const queueA = [a]
    while (queueA.length > 0) {
      const id = queueA.shift()!
      if (ancestorsA.has(id)) continue
      ancestorsA.add(id)
      const c = this.commits.get(id)
      if (c) queueA.push(...c.parents)
    }

    const queueB = [b]
    const visitedB = new Set<string>()
    while (queueB.length > 0) {
      const id = queueB.shift()!
      if (visitedB.has(id)) continue
      visitedB.add(id)
      if (ancestorsA.has(id)) return id
      const c = this.commits.get(id)
      if (c) queueB.push(...c.parents)
    }

    return null
  }

  // Line-by-line three-way merge conflict detection:
  // if both ours and theirs differ from base, and from each other, it's a conflict.
  private detectConflicts(base: string, ours: string, theirs: string): MergeConflict[] {
    return threeWayMerge(base, ours, theirs).conflicts
  }

  private computeDiff(from: string, to: string): DiffLine[] {
    // Try Rust native diff first (similar crate, proper edit-distance algorithm)
    const rustResult = vcsComputeDiff(from, to)
    if (rustResult) {
      try {
        const parsed = JSON.parse(rustResult)
        if (Array.isArray(parsed)) return parsed as DiffLine[]
      } catch { /* fall through to TS */ }
    }

    // TypeScript fallback: simple line-by-line diff
    const fromLines = from.split('\n')
    const toLines = to.split('\n')
    const changes: DiffLine[] = []
    const maxLen = Math.max(fromLines.length, toLines.length)

    for (let i = 0; i < maxLen; i++) {
      const f = fromLines[i]
      const t = toLines[i]

      if (f === undefined && t !== undefined) {
        changes.push({ type: 'add', line: i + 1, content: t })
      } else if (f !== undefined && t === undefined) {
        changes.push({ type: 'remove', line: i + 1, content: f })
      } else if (f !== t) {
        changes.push({ type: 'remove', line: i + 1, content: f! })
        changes.push({ type: 'add', line: i + 1, content: t! })
      }
    }

    return changes
  }

  async stashPush(message?: string, workingContent?: string, model?: Record<string, unknown>): Promise<StashEntry | null> {
    const branch = this.branches.get(this.currentBranchName)
    if (!branch || (!branch.head && workingContent === undefined)) return null
    const content = workingContent ?? this.commits.get(branch.head)?.content ?? ''
    const entry: StashEntry = {
      id: uuid(),
      content,
      branch: this.currentBranchName,
      message: message || `WIP on ${this.currentBranchName}`,
      timestamp: Date.now(),
      ...(model ? { model: structuredClone(model) } : {})
    }
    this.stash.push(entry)
    await this.persist()
    return entry
  }

  async stashPop(): Promise<StashEntry | null> {
    if (this.stash.length === 0) return null
    const entry = this.stash.pop()!
    await this.persist()
    return entry
  }

  async stashApply(id: string): Promise<StashEntry | null> {
    return this.readCommitted(() => this.stash.find((s) => s.id === id) || null)
  }

  async stashDrop(id: string): Promise<boolean> {
    const idx = this.stash.findIndex((s) => s.id === id)
    if (idx === -1) return false
    this.stash.splice(idx, 1)
    await this.persist()
    return true
  }

  stashList(): StashEntry[] {
    return [...this.stash].sort((a, b) => b.timestamp - a.timestamp)
  }

  async rebaseSquash(commitIds: string[], message?: string): Promise<Commit | null> {
    if (commitIds.length < 2) return null
    const tail = this.historyTail(commitIds)
    const firstCommit = tail[0]
    const lastCommit = tail[tail.length - 1]
    const branch = this.branches.get(this.currentBranchName)!
    const squashMessage = message || `Squash: ${firstCommit.message} (+${commitIds.length - 1} more)`
    const validation = this.validateCommit(squashMessage)
    if (!validation.valid) throw new Error(validation.errors.join('; '))
    const squashed: Commit = {
      id: uuid(),
      message: squashMessage,
      content: lastCommit.content,
      timestamp: Date.now(),
      parents: firstCommit.parents,
      branch: this.currentBranchName,
      tags: [],
      author: lastCommit.author
    }

    await this.publishHistory(branch, [squashed])
    return squashed
  }

  async rebaseReorder(commitIds: string[]): Promise<boolean> {
    if (commitIds.length === 0) return false
    const tail = this.historyTail(commitIds)
    const branch = this.branches.get(this.currentBranchName)!
    let previousParent = tail[0].parents[0] || ''
    let content = previousParent ? this.commits.get(previousParent)?.content || '' : ''
    const rewritten: Commit[] = []
    for (const cid of commitIds) {
      const source = this.commits.get(cid)!
      const base = source.parents[0] ? this.commits.get(source.parents[0])?.content : ''
      if (base === undefined) throw new Error('Reorder ancestor is unavailable')
      const merged = threeWayMerge(base, content, source.content)
      if (merged.conflicts.length) throw new Error('Reorder creates conflicting document changes')
      content = merged.content
      if (source.model && content !== source.content) {
        throw new Error('Cannot reorder canonical document commits when their content changes')
      }
      const commit = { ...source, id: uuid(), content, parents: previousParent ? [previousParent] : [], tags: [] }
      rewritten.push(commit)
      previousParent = commit.id
    }
    if (content !== tail[tail.length - 1].content) throw new Error('Reorder would change the current document')
    await this.publishHistory(branch, rewritten)
    return true
  }

  async rebaseEdit(commitId: string, newMessage: string): Promise<boolean> {
    const commit = this.commits.get(commitId)
    if (!commit) return false
    const ids: string[] = []
    let id = this.branches.get(this.currentBranchName)?.head || ''
    while (id) {
      ids.push(id)
      if (id === commitId) break
      const ancestor = this.commits.get(id)
      if (!ancestor || ancestor.parents.length > 1) throw new Error('Cannot edit across merge history')
      id = ancestor.parents[0] || ''
      if (ids.length > 10000) throw new Error('History rewrite is too large')
    }
    if (ids[ids.length - 1] !== commitId) throw new Error('Commit is not on the current branch')
    const tail = this.historyTail(ids)
    const validation = this.validateCommit(newMessage)
    if (!validation.valid) throw new Error(validation.errors.join('; '))
    let parent = tail[0].parents[0] || ''
    const rewritten = tail.map((source) => {
      const next = { ...source, id: uuid(), message: source.id === commitId ? newMessage : source.message,
        parents: parent ? [parent] : [], tags: [] }
      parent = next.id
      return next
    })
    await this.publishHistory(this.branches.get(this.currentBranchName)!, rewritten)
    return true
  }

  private historyTail(ids: string[]): Commit[] {
    const protection = this.branchProtection.get(this.currentBranchName)
    if (this.hooks.protectedBranches.includes(this.currentBranchName) ||
        (this.branches.get(this.currentBranchName)?.protected && !protection) ||
        (protection && !protection.allowForcePush)) throw new Error('Branch is protected against history rewrites')
    if (!ids.length || ids.length > 10000 || new Set(ids).size !== ids.length) throw new Error('Invalid history selection')
    const selected = new Set(ids)
    const tail: Commit[] = []
    let id = this.branches.get(this.currentBranchName)?.head || ''
    while (selected.has(id)) {
      const commit = this.commits.get(id)
      if (!commit || commit.parents.length > 1) throw new Error('Only contiguous linear branch tails can be rewritten')
      tail.unshift(commit)
      id = commit.parents[0] || ''
      if (tail.length > ids.length) throw new Error('Cyclic history')
    }
    if (tail.length !== ids.length) throw new Error('Selection must be a contiguous tail of the current branch')
    return tail
  }
  private async publishHistory(branch: Branch, commits: Commit[]): Promise<void> {
    const previousHead = branch.head
    for (const commit of commits) this.commits.set(commit.id, commit)
    branch.head = commits[commits.length - 1].id
    try { await this.persist() } catch (error) {
      if (branch.head === commits[commits.length - 1].id) branch.head = previousHead
      for (const commit of commits) this.commits.delete(commit.id)
      throw error
    }
    // Original commits remain available to other branches, tags and merge parents.
  }

  // Walk commits newest-first; the first commit that matches a line wins.
  // This approximates git-blame by assigning each line to the most recent
  // commit that contains the same text at the same position.
  blame(content: string): Array<{ line: number; text: string; commitId: string; author: string; date: string; message: string }> {
    const lines = content.split('\n')
    const result: Array<{ line: number; text: string; commitId: string; author: string; date: string; message: string }> = []

    // Walk commits from newest to oldest, match content lines
    const lineCommitMap = new Map<number, { commitId: string; author: string; date: string; message: string }>()
    const commitsByTime = Array.from(this.commits.values()).sort((a, b) => b.timestamp - a.timestamp)

    for (const commit of commitsByTime) {
      const commitLines = commit.content.split('\n')
      for (let i = 0; i < commitLines.length && i < lines.length; i++) {
        // Only set if not already assigned (newer commit wins)
        if (!lineCommitMap.has(i) && commitLines[i] === lines[i]) {
          lineCommitMap.set(i, {
            commitId: commit.id,
            author: commit.author || 'Unknown',
            date: new Date(commit.timestamp).toLocaleDateString(),
            message: commit.message.slice(0, 40)
          })
        }
      }
    }

    for (let i = 0; i < lines.length; i++) {
      const info = lineCommitMap.get(i) || { commitId: '???', author: 'Unknown', date: '-', message: '-' }
      result.push({ line: i + 1, text: lines[i], ...info })
    }

    return result
  }

  async exportPatch(fromId?: string, toId?: string): Promise<string> {
    if (this.gitHistory) {
      const captured = this.readCommitted(() => {
        const to = this.commits.get(toId ?? this.branches.get(this.currentBranchName)?.head ?? '')
        const from = this.commits.get(fromId ?? to?.parents[0] ?? '')
        if ((toId && !to) || (fromId && !from)) throw new Error('Unknown patch revision')
        return { before: from?.content ?? '', after: to?.content ?? '' }
      })
      return this.gitHistory.exportPatch(captured.before, captured.after)
    }
    return this.readCommitted(() => this.exportPatchSnapshot(fromId, toId))
  }
  private exportPatchSnapshot(fromId?: string, toId?: string): string {
    const branch = this.branches.get(this.currentBranchName)!
    const toCommitId = toId || branch.head
    const fromCommitId = fromId || (toCommitId ? this.commits.get(toCommitId)?.parents[0] || '' : '')

    const fromContent = fromCommitId ? this.commits.get(fromCommitId)?.content || '' : ''
    const toContent = toCommitId ? this.commits.get(toCommitId)?.content || '' : ''
    const toCommit = toCommitId ? this.commits.get(toCommitId) : null
    const fromCommit = fromCommitId ? this.commits.get(fromCommitId) : null

    // Unified diff format
    const fromLines = fromContent.split('\n')
    const toLines = toContent.split('\n')
    let patch = `From ${fromCommitId || '0000000'} Mon Sep 17 00:00:00 2001\n`
    patch += `From: ${toCommit?.author || 'Unknown'}\n`
    patch += `Date: ${toCommit ? new Date(toCommit.timestamp).toISOString() : new Date().toISOString()}\n`
    patch += `Subject: [PATCH] ${toCommit?.message || 'Changes'}\n\n`
    patch += `---\n`
    patch += ` a/document | ${fromLines.length} lines\n`
    patch += ` b/document | ${toLines.length} lines\n\n`

    const maxLen = Math.max(fromLines.length, toLines.length)
    for (let i = 0; i < maxLen; i++) {
      const f = fromLines[i] || ''
      const t = toLines[i] || ''
      if (f !== t) {
        if (fromLines[i] !== undefined) patch += `-${f}\n`
        if (toLines[i] !== undefined) patch += `+${t}\n`
      }
    }

    patch += `--\n2.x.x\n`
    return patch
  }

  async exportPatchFile(filePath: string, fromId?: string, toId?: string): Promise<{ success: boolean }> {
    const patch = await this.exportPatch(fromId, toId)
    await atomicWriteFile(filePath, patch)
    return { success: true }
  }

  async importPatch(patchContent: string, baseContent?: string): Promise<{ success: boolean; message?: string; content?: string }> {
    if (this.gitHistory) {
      const captured = baseContent ?? this.readCommitted(() => this.commits.get(this.branches.get(this.currentBranchName)?.head ?? '')?.content ?? '')
      try { return { success: true, content: await this.gitHistory.applyPatch(captured, patchContent) } }
      catch (error) { return { success: false, message: (error as Error).message } }
    }
    return this.readCommitted(() => this.importPatchSnapshot(patchContent))
  }
  private importPatchSnapshot(patchContent: string): { success: boolean; message?: string; content?: string } {
    // Simple patch parser: extract + lines, apply them
    try {
      const lines = patchContent.split('\n')
      const additions: Array<{ lineIdx: number; text: string }> = []
      const deletions: Array<{ lineIdx: number; text: string }> = []
      let currentLine = 0

      for (const line of lines) {
        if (line.startsWith('---') || line.startsWith('+++') || line.startsWith('@@') || line.startsWith('From ') || line.startsWith('Date:') || line.startsWith('Subject:') || line.startsWith('--') || line.startsWith(' a/') || line.startsWith(' b/')) continue
        if (line.startsWith('+')) {
          additions.push({ lineIdx: currentLine, text: line.slice(1) })
          currentLine++
        } else if (line.startsWith('-')) {
          deletions.push({ lineIdx: currentLine, text: line.slice(1) })
        } else {
          currentLine++
        }
      }

      // Apply patch to current content
      const branch = this.branches.get(this.currentBranchName)!
      const currentContent = branch.head ? this.commits.get(branch.head)?.content || '' : ''
      const contentLines = currentContent.split('\n')

      // Apply deletions (reverse order to preserve indices)
      for (const d of deletions.reverse()) {
        if (d.lineIdx < contentLines.length && contentLines[d.lineIdx] === d.text) {
          contentLines.splice(d.lineIdx, 1)
        }
      }

      // Apply additions
      for (const a of additions) {
        const idx = Math.min(a.lineIdx, contentLines.length)
        contentLines.splice(idx, 0, a.text)
      }

      const patchedContent = contentLines.join('\n')
      return { success: true, content: patchedContent }
    } catch (err) {
      return { success: false, message: `Patch import failed: ${(err as Error).message}` }
    }
  }

  getHooks(): VcsHooks {
    return { ...this.hooks }
  }

  async setHooks(hooks: Partial<VcsHooks>): Promise<VcsHooks> {
    this.hooks = { ...this.hooks, ...hooks }
    await this.persist()
    return { ...this.hooks }
  }

  validateCommit(message: string, branchName = this.currentBranchName): { valid: boolean; errors: string[] } {
    const errors: string[] = []
    if (this.hooks.requireCommitMessage && !message.trim()) {
      errors.push('Commit message is required')
    }
    if (this.hooks.commitMessageTemplate && message.trim()) {
      // Check if message follows template pattern (starts with template prefix)
      const prefix = this.hooks.commitMessageTemplate.split('\n')[0].replace(/\{.*?\}/g, '')
      if (prefix && !message.startsWith(prefix.trim())) {
        // Just a warning, not blocking
      }
    }
    if (this.hooks.protectedBranches.includes(branchName)) {
      errors.push(`Branch '${branchName}' is protected. Direct commits are restricted.`)
    }
    const protection = this.branchProtection.get(branchName)
    if (this.branches.get(branchName)?.protected && !protection) {
      errors.push(`Branch '${branchName}' has legacy protection; configure an explicit review policy before changing it`)
    }
    if (protection?.requireCodeReview || protection?.requireStatusChecks) {
      errors.push(`Branch '${branchName}' requires the merge-review workflow`)
    }
    return { valid: errors.length === 0, errors }
  }

  graphWithLanes(): { nodes: GraphNode[]; edges: Array<{ from: string; to: string }> } {
    const branchHeads = new Map<string, string>()
    for (const b of Array.from(this.branches.values())) {
      if (b.head) {
        const existing = branchHeads.get(b.head) || ''
        branchHeads.set(b.head, existing ? `${existing},${b.name}` : b.name)
      }
    }

    // Sort commits by timestamp descending (newest first)
    const sortedCommits = Array.from(this.commits.values()).sort((a, b) => b.timestamp - a.timestamp)

    // Lane assignment: each branch name gets a persistent lane index.
    // Merge commits sit on the target branch lane; source branch curves into it.
    const laneMap = new Map<string, number>() // commitId -> lane
    const branchLaneMap = new Map<string, number>() // branchName -> lane
    let nextLane = 0

    function getBranchLane(branchName: string): number {
      if (!branchLaneMap.has(branchName)) {
        branchLaneMap.set(branchName, nextLane++)
      }
      return branchLaneMap.get(branchName)!
    }

    for (const commit of sortedCommits) {
      // Determine lane for this commit
      let lane: number
      if (laneMap.has(commit.id)) {
        lane = laneMap.get(commit.id)!
      } else {
        lane = getBranchLane(commit.branch)
        laneMap.set(commit.id, lane)
      }

      // Propagate lanes to parents
      if (commit.parents.length === 0) continue

      // First parent continues on same lane (linear history)
      const firstParent = commit.parents[0]
      if (!laneMap.has(firstParent)) {
        laneMap.set(firstParent, lane)
      }

      // Additional parents (merge sources) get their own branch lane
      // and draw into this commit's lane
      for (let i = 1; i < commit.parents.length; i++) {
        const parentId = commit.parents[i]
        const parentCommit = this.commits.get(parentId)
        const parentLane = parentCommit
          ? getBranchLane(parentCommit.branch)
          : getBranchLane(`merge-source-${i}`)
        if (!laneMap.has(parentId)) {
          laneMap.set(parentId, parentLane)
        }
      }
    }

    const nodes: GraphNode[] = sortedCommits.map((c) => ({
      id: c.id,
      message: c.message,
      timestamp: c.timestamp,
      branch: c.branch,
      parents: c.parents,
      tags: c.tags,
      isMerge: c.parents.length > 1,
      branches: branchHeads.get(c.id)?.split(',') ?? [],
      lane: laneMap.get(c.id) ?? 0
    }))

    const edges: Array<{ from: string; to: string }> = []
    for (const node of nodes) {
      for (const parentId of node.parents) {
        edges.push({ from: parentId, to: node.id })
      }
    }

    return { nodes, edges }
  }

  // v0.4.8: Branch Protection Rules
  async setBranchProtection(branchName: string, protection: Partial<VcsBranchProtection>): Promise<VcsBranchProtection> {
    const branch = this.branches.get(branchName)
    if (!branch) throw new Error(`Branch '${branchName}' not found`)
    
    const existing = this.branchProtection.get(branchName) || {
      branch: branchName,
      requireCodeReview: false,
      requiredReviewCount: 1,
      dismissStaleReviews: false,
      requireStatusChecks: false,
      requiredStatusChecks: [],
      dismissalRestrictions: [],
      allowForcePush: false,
      allowDeletion: false
    }

    const updated = { ...existing, ...protection, branch: branchName }
    this.branchProtection.set(branchName, updated)
    branch.protected = true
    await this.persist()
    return updated
  }

  getBranchProtection(branchName: string): VcsBranchProtection | null {
    return this.branchProtection.get(branchName) || null
  }

  listBranchProtections(): VcsBranchProtection[] {
    return Array.from(this.branchProtection.values())
  }

  async removeBranchProtection(branchName: string): Promise<boolean> {
    const deleted = this.branchProtection.delete(branchName)
    const branch = this.branches.get(branchName)
    if (branch) branch.protected = false
    if (deleted) await this.persist()
    return deleted
  }

  // v0.4.8: Merge Request Management
  async createMergeRequest(sourceBranch: string, targetBranch: string, title: string, description: string, creator: string): Promise<VcsMergeRequest> {
    const mr: VcsMergeRequest = {
      id: `mr-${++this.mergeRequestCounter}`,
      sourceBranch,
      targetBranch,
      title,
      description,
      createdAt: Date.now(),
      updatedAt: Date.now(),
      creator,
      status: 'open',
      reviews: [],
      requiredApprovals: this.branchProtection.get(targetBranch)?.requiredReviewCount || 1,
      currentApprovals: 0,
      checks: []
    }

    this.mergeRequests.set(mr.id, mr)
    await this.persist()
    return mr
  }

  getMergeRequest(id: string): VcsMergeRequest | null {
    return this.mergeRequests.get(id) || null
  }

  listMergeRequests(status?: 'open' | 'approved' | 'merged' | 'closed'): VcsMergeRequest[] {
    return Array.from(this.mergeRequests.values()).filter(mr => !status || mr.status === status)
  }

  async approveMergeRequest(mrId: string, reviewer: string): Promise<VcsMergeRequest | null> {
    const mr = this.mergeRequests.get(mrId)
    if (!mr) return null

    const existingReview = mr.reviews.find(r => r.reviewer === reviewer)
    if (existingReview) {
      existingReview.status = 'approved'
      existingReview.submittedAt = Date.now()
    } else {
      mr.reviews.push({
        id: uuid(),
        reviewer,
        status: 'approved',
        submittedAt: Date.now()
      })
    }

    mr.currentApprovals = mr.reviews.filter(r => r.status === 'approved').length
    if (mr.currentApprovals >= mr.requiredApprovals) mr.status = 'approved'
    mr.updatedAt = Date.now()
    
    await this.persist()
    return mr
  }

  async rejectMergeRequest(mrId: string, reviewer: string, comment?: string): Promise<VcsMergeRequest | null> {
    const mr = this.mergeRequests.get(mrId)
    if (!mr) return null

    const existingReview = mr.reviews.find(r => r.reviewer === reviewer)
    if (existingReview) {
      existingReview.status = 'requested-changes'
      existingReview.comment = comment
      existingReview.submittedAt = Date.now()
    } else {
      mr.reviews.push({
        id: uuid(),
        reviewer,
        status: 'requested-changes',
        comment,
        submittedAt: Date.now()
      })
    }

    mr.status = 'rejected'
    mr.updatedAt = Date.now()
    await this.persist()
    return mr
  }

  async closeMergeRequest(mrId: string): Promise<VcsMergeRequest | null> {
    const mr = this.mergeRequests.get(mrId)
    if (!mr) return null

    mr.status = 'closed'
    mr.updatedAt = Date.now()
    await this.persist()
    return mr
  }

  async mergeMergeRequest(mrId: string, content: string): Promise<MergeResult> {
    const mr = this.mergeRequests.get(mrId)
    if (!mr) throw new Error('Merge request not found')
    if (mr.status !== 'approved') throw new Error('Merge request must be approved before merging')
    if (mr.targetBranch !== this.currentBranchName) throw new Error('Switch to the merge request target branch before merging')
    if (!this.branches.has(mr.sourceBranch) || !this.branches.has(mr.targetBranch)) {
      throw new Error('Merge request source or target branch no longer exists')
    }
    return this.mergeWithStrategy(mr.sourceBranch, content, { strategy: 'recursive' })
  }

  async completeMergeRequest(mrId: string, mergeCommitId?: string): Promise<VcsMergeRequest> {
    const mr = this.mergeRequests.get(mrId)
    if (!mr) throw new Error('Merge request not found')
    if (mr.status === 'merged') return mr
    if (mr.status !== 'approved') throw new Error('Only an approved merge request can be completed')
    if (mr.targetBranch !== this.currentBranchName) throw new Error('Merge request target branch changed during application')
    const source = this.branches.get(mr.sourceBranch)
    const target = this.branches.get(mr.targetBranch)
    if (!source || !target) throw new Error('Merge request source or target branch no longer exists')
    if (mergeCommitId) {
      const mergeCommit = this.commits.get(mergeCommitId)
      if (target.head !== mergeCommitId || !mergeCommit ||
          !mergeCommit.parents.some(parent => parent && this.findCommonAncestor(parent, source.head) === parent)) {
        throw new Error('Merge request completion does not match the target branch head')
      }
    } else if (source.head !== target.head) {
      throw new Error('Merge request completion requires the published merge commit')
    }
    mr.status = 'merged'
    mr.updatedAt = Date.now()
    await this.persist()
    return mr
  }

  // v0.4.8: Advanced Merge Strategies
  async mergeWithStrategy(sourceBranch: string, content: string, options?: VcsMergeOptions): Promise<MergeResult> {
    this.assertMergePolicy(sourceBranch)
    const strategy = options?.strategy || 'recursive'
    const source = this.branches.get(sourceBranch)
    const target = this.branches.get(this.currentBranchName)

    if (!source || !target) {
      return { success: false, conflicts: [] }
    }

    // Check branch protection rules
    const protection = this.branchProtection.get(this.currentBranchName)
    if (protection && protection.requiredReviewCount && protection.requiredReviewCount > 0) {
      const openMRs = this.listMergeRequests().filter(mr =>
        mr.sourceBranch === sourceBranch && mr.targetBranch === this.currentBranchName
      )
      
      if (openMRs.length === 0) {
        return { success: false, conflicts: [{ path: 'merge-policy', ours: '', theirs: '', base: '', resolved: 'Branch protection requires merge request' }] }
      }

      const mr = openMRs[0]
      if (mr.status !== 'approved') {
        return { success: false, conflicts: [{ path: 'merge-policy', ours: '', theirs: '', base: '', resolved: `Merge request ${mr.id} must be approved before merging` }] }
      }
    }

    if (source.head === target.head) {
      return { success: true, commit: undefined, conflicts: [] }
    }

    const ancestorId = this.findCommonAncestor(target.head, source.head)
    const ancestorContent = ancestorId ? this.commits.get(ancestorId)?.content || '' : ''
    const targetContent = target.head ? this.commits.get(target.head)?.content || '' : ''
    const sourceContent = source.head ? this.commits.get(source.head)?.content || '' : ''

    let mergedContent = content
    let conflicts: MergeConflict[] = []

    if (strategy === 'ours') {
      mergedContent = content
    } else if (strategy === 'theirs') {
      mergedContent = sourceContent
    } else if (strategy === 'recursive') {
      // Default three-way merge
      const merged = threeWayMerge(ancestorContent, content, sourceContent)
      conflicts = merged.conflicts
      if (conflicts.length > 0) {
        return { success: false, conflicts }
      }
      mergedContent = merged.content
    } else if (strategy === 'resolve') {
      // Try to auto-resolve conflicts
      conflicts = this.detectConflicts(ancestorContent, targetContent, sourceContent)
      const merged = threeWayMerge(ancestorContent, content, sourceContent)
      if (merged.conflicts.length) return { success: false, conflicts: merged.conflicts }
      mergedContent = merged.content
    }

    // Create merge commit
    const mergeCommit: Commit = {
      id: uuid(),
      message: options?.squash 
        ? `Squash merge '${sourceBranch}' into '${this.currentBranchName}'`
        : `Merge '${sourceBranch}' into '${this.currentBranchName}'`,
      content: mergedContent,
      timestamp: Date.now(),
      parents: options?.squash ? [target.head].filter(Boolean) : [target.head, source.head].filter(Boolean),
      branch: this.currentBranchName,
      tags: []
    }

    this.commits.set(mergeCommit.id, mergeCommit)
    target.head = mergeCommit.id
    await this.persist()

    return { success: true, commit: mergeCommit, conflicts }
  }

  private autoResolveConflicts(conflicts: MergeConflict[], base: string, ours: string, theirs: string): string {
    // Simple auto-resolution: prefer ours in case of conflict
    const baseLines = base.split('\n')
    const oursLines = ours.split('\n')
    const theirsLines = theirs.split('\n')
    const maxLen = Math.max(baseLines.length, oursLines.length, theirsLines.length)

    const result: string[] = []
    for (let i = 0; i < maxLen; i++) {
      const b = baseLines[i] ?? ''
      const o = oursLines[i] ?? ''
      const t = theirsLines[i] ?? ''

      if (o !== b && t !== b && o !== t) {
        // Conflict: prefer ours
        result.push(o)
      } else if (o === b) {
        // No change in ours, use theirs
        result.push(t)
      } else {
        // Use ours
        result.push(o)
      }
    }

    return result.join('\n')
  }

  // v0.4.8: Three-Way Merge Visualization
  getThreeWayMergeDiff(sourceBranch: string): { base: string; ours: string; theirs: string; conflicts: MergeConflict[] } {
    const source = this.branches.get(sourceBranch)
    const target = this.branches.get(this.currentBranchName)

    if (!source || !target) {
      return { base: '', ours: '', theirs: '', conflicts: [] }
    }

    const ancestorId = this.findCommonAncestor(target.head, source.head)
    const baseContent = ancestorId ? this.commits.get(ancestorId)?.content || '' : ''
    const oursContent = target.head ? this.commits.get(target.head)?.content || '' : ''
    const theirsContent = source.head ? this.commits.get(source.head)?.content || '' : ''

    const conflicts = this.detectConflicts(baseContent, oursContent, theirsContent)

    return {
      base: baseContent,
      ours: oursContent,
      theirs: theirsContent,
      conflicts
    }
  }

  private writeQueue: Promise<void> = Promise.resolve()
  private assertMergePolicy(sourceBranch: string): void {
    const protection = this.branchProtection.get(this.currentBranchName)
    const protectedByHook = this.hooks.protectedBranches.includes(this.currentBranchName) ||
      (!!this.branches.get(this.currentBranchName)?.protected && !protection)
    if (!protectedByHook && !protection?.requireCodeReview && !protection?.requireStatusChecks) return
    const request = this.listMergeRequests().find((mr) =>
      mr.sourceBranch === sourceBranch && mr.targetBranch === this.currentBranchName && mr.status === 'approved')
    if (!request) throw new Error('Merge requires an approved merge request')
    const approvals = new Set(request.reviews.filter((review) => review.status === 'approved').map((review) => review.reviewer))
    if ((protectedByHook || protection?.requireCodeReview) &&
        approvals.size < (protection?.requiredReviewCount || 1)) throw new Error('Merge requires additional independent approvals')
    if (protection?.requireStatusChecks) {
      const required = protection.requiredStatusChecks || request.checks.map((check) => check.name)
      if (!required.length || required.some((name) => !request.checks.some((check) => check.name === name && check.status === 'success')))
        throw new Error('Merge requires passing status checks')
    }
  }
  private contentHashes = new Map<string, { content: string; hash: string }>()
  private persistedBlobs = new Set<string>()
  private publishedDiskHash: string | null = null
  async quarantineOrphanedBlobs(): Promise<{ quarantined: string[]; skipped: number }> {
    return this.mutate(async () => {
      await mkdir(this.storePath, { recursive: true })
      return withVcsWriteLock(join(this.storePath, 'vcs.writer.lock'), async () => {
        const metadata = join(this.storePath, 'vcs.json')
        let diskHash: string | null = null
        try { diskHash = createHash('sha256').update(await readFile(metadata)).digest('hex') } catch (error) {
          if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
        }
        if (diskHash !== this.publishedDiskHash) throw new Error('VCS history changed in another process; reload history before cleanup')
        const referenced = new Set(Array.from(this.commits, ([id, commit]) => {
          const cached = this.contentHashes.get(id)
          return cached?.content === commit.content ? cached.hash : createHash('sha256').update(commit.content).digest('hex')
        }))
        const contentDirectory = join(this.storePath, 'content')
        if (!existsSync(contentDirectory)) return { quarantined: [], skipped: 0 }
        if ((await lstat(contentDirectory)).isSymbolicLink()) throw new Error('Unsafe VCS content directory')
        const candidates: string[] = []
        let skipped = 0
        const entries = await readdir(contentDirectory, { withFileTypes: true })
        if (entries.length > 10000) throw new Error('VCS cleanup exceeds the bounded scan limit')
        let scannedBytes = 0
        for (const entry of entries) {
          const match = /^([0-9a-f]{64})\.html$/.exec(entry.name)
          if (!match || referenced.has(match[1])) continue
          const path = join(contentDirectory, entry.name)
          const info = await lstat(path)
          scannedBytes += info.size
          if (scannedBytes > 256 * 1024 * 1024) throw new Error('VCS cleanup exceeds the bounded byte limit')
          if (!info.isFile() || info.isSymbolicLink() || info.size > 64 * 1024 * 1024 ||
              createHash('sha256').update(await readFile(path)).digest('hex') !== match[1]) {
            skipped++
            continue
          }
          candidates.push(entry.name)
        }
        if (!candidates.length) return { quarantined: [], skipped }
        const quarantineRoot = join(this.storePath, 'quarantine')
        await mkdir(quarantineRoot, { recursive: true })
        if ((await lstat(quarantineRoot)).isSymbolicLink()) throw new Error('Unsafe VCS quarantine directory')
        const batchId = uuid()
        const batch = join(quarantineRoot, batchId)
        await mkdir(batch)
        const quarantined: string[] = []
        for (const name of candidates) {
          await rename(join(contentDirectory, name), join(batch, name))
          this.persistedBlobs.delete(name.slice(0, 64))
          quarantined.push(join('quarantine', batchId, name))
        }
        return { quarantined, skipped }
      })
    })
  }
  private async persist(): Promise<void> {
    const blobs = new Map<string, string>()
    const commits = Array.from(this.commits.entries()).map(([id, commit]) => {
      let cached = this.contentHashes.get(id)
      if (!cached || cached.content !== commit.content) {
        cached = { content: commit.content, hash: createHash('sha256').update(commit.content).digest('hex') }
        this.contentHashes.set(id, cached)
      }
      blobs.set(cached.hash, commit.content)
      const { content, ...metadata } = commit
      return [id, { ...metadata, contentHash: cached.hash }]
    })
    const data = {
      schemaVersion: 3,
      commits,
      branches: Array.from(this.branches.entries()),
      tags: Array.from(this.tags.entries()),
      currentBranch: this.currentBranchName,
      stash: this.stash,
      hooks: this.hooks,
      branchProtection: Array.from(this.branchProtection.entries()),
      mergeRequests: Array.from(this.mergeRequests.entries()),
      mergeRequestCounter: this.mergeRequestCounter
    }
    const serialized = this.gitHistory ? undefined : JSON.stringify(data)
    const destination = join(this.storePath, 'vcs.json')
    const write = this.writeQueue.catch(() => {}).then(async () => {
      await mkdir(dirname(destination), { recursive: true })
      return withVcsWriteLock(join(dirname(destination), 'vcs.writer.lock'), async () => {
        let currentHash: string | null = null
        try {
          currentHash = createHash('sha256').update(await readFile(destination)).digest('hex')
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
        }
        if (currentHash !== this.publishedDiskHash) throw new Error('VCS history changed in another process; reload history before writing')
        if (this.gitHistory) {
          await this.gitHistory.publish(data, blobs, async () => {
            let hash: string | null = null
            try { hash = createHash('sha256').update(await readFile(destination)).digest('hex') }
            catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error }
            if (hash !== this.publishedDiskHash) throw new Error('Legacy history changed during Git migration; original files were retained')
          })
          return
        }
        for (const [hash, content] of Array.from(blobs)) {
          if (this.persistedBlobs.has(hash)) continue
          const path = join(dirname(destination), 'content', `${hash}.html`)
          if (existsSync(path)) {
            if (createHash('sha256').update(await readFile(path)).digest('hex') !== hash) throw new Error('VCS content checksum mismatch')
          } else await atomicWriteFile(path, content)
          this.persistedBlobs.add(hash)
        }
        await atomicWriteFile(destination, serialized!)
        this.publishedDiskHash = createHash('sha256').update(serialized!).digest('hex')
      })
    })
    this.writeQueue = write
    await write
  }

  private async load(): Promise<void> {
    if (this.gitHistory) { this.initSync(); return }
    const filePath = join(this.storePath, 'vcs.json')
    if (!existsSync(filePath)) return

    const raw = await readFile(filePath, 'utf-8')
    this.loadData(JSON.parse(raw))
    this.publishedDiskHash = createHash('sha256').update(raw).digest('hex')
  }

  private loadData(data: { commits?: unknown; branches?: unknown; tags?: unknown; currentBranch?: string; stash?: unknown; hooks?: unknown; schemaVersion?: number; branchProtection?: Array<[string, VcsBranchProtection]>; mergeRequests?: Array<[string, VcsMergeRequest]>; mergeRequestCounter?: number }, fromGit = false): void {
    if (!data || typeof data !== 'object' || Array.isArray(data) ||
        !Number.isInteger(data.schemaVersion ?? 1) || (data.schemaVersion ?? 1) < 1 || (data.schemaVersion ?? 1) > 3) {
      throw new Error('Unsupported VCS metadata format')
    }

    const loadedBlobs = new Map<string, string>()
    this.commits = new Map((data.commits as Array<[string, Commit]>) || [])
    for (const [id, commit] of Array.from(this.commits)) {
      const hash = (commit as Commit & { contentHash?: string }).contentHash
      if (hash) {
        if (!/^[0-9a-f]{64}$/.test(hash)) throw new Error('Invalid VCS content hash')
        let content = loadedBlobs.get(hash)
        if (content === undefined) {
          content = fromGit ? this.gitHistory!.content(hash) : readFileSync(join(this.storePath, 'content', `${hash}.html`), 'utf8')
          if (createHash('sha256').update(content).digest('hex') !== hash) throw new Error('VCS content checksum mismatch')
          loadedBlobs.set(hash, content)
        }
        commit.content = content
        this.contentHashes.set(id, { content, hash })
        this.persistedBlobs.add(hash)
      }
    }
    this.branches = new Map((data.branches as Array<[string, Branch]>) || [])
    this.tags = new Map((data.tags as Array<[string, Tag]>) || [])
    this.currentBranchName = data.currentBranch || 'main'
    this.stash = (data.stash as StashEntry[] | undefined) || []
    this.branchProtection = new Map(data.branchProtection || [])
    this.mergeRequests = new Map(data.mergeRequests || [])
    this.mergeRequestCounter = data.mergeRequestCounter || 0
    this.hooks = (data.hooks as VcsHooks | undefined) || {
      preCommitLint: false,
      commitMessageTemplate: '',
      protectedBranches: [],
      requireCommitMessage: true
    }

    // One-time migration: convert legacy `parent` field to `parents` array
    // Skip if data already has the migrated schema (no `parent` field present)
    const VCS_SCHEMA_VERSION = 2
    if ((data.schemaVersion ?? 1) < VCS_SCHEMA_VERSION) {
      interface LegacyCommit extends Commit {
        parent?: string
      }
      for (const [, commit] of Array.from(this.commits)) {
        const legacyCommit = commit as LegacyCommit
        if (!legacyCommit.parents) {
          legacyCommit.parents = legacyCommit.parent ? [legacyCommit.parent] : []
          delete legacyCommit.parent
        }
        if (!legacyCommit.tags) {
          legacyCommit.tags = []
        }
      }
      data.schemaVersion = VCS_SCHEMA_VERSION
      void this.persist().catch((error) => console.error('VCS migration persistence failed:', error))
    }
  }
}
