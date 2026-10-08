import { execFileSync, spawn } from 'child_process'
import { existsSync, lstatSync, mkdirSync } from 'fs'
import { unlink } from 'fs/promises'
import { createHash, randomUUID } from 'crypto'
import { join } from 'path'

const STATE_REF = 'refs/lexicon/state'
const oid = (value: unknown): value is string => typeof value === 'string' && /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(value)
const digest = (value: string): string => createHash('sha256').update(value).digest('hex')
const limit = 256 * 1024 * 1024
const parseJSON = (text: string): unknown => {
  try { return JSON.parse(text) } catch { throw new Error('Corrupt Git history JSON') }
}
interface HistoryCommit { id: string; message: string; timestamp: number; parents: string[]; contentHash: string; model?: unknown; modelHash?: string }
interface Metadata {
  commits: Array<[string, HistoryCommit]>
  branches: Array<[string, { head: string }]>
  tags: Array<[string, { commitId: string }]>
}
interface State {
  format: 'lexicon-git-history'; version: 1; metadata: string
  contentObjects: Record<string, string>; commitObjects: Record<string, string>
  modelObjects?: Record<string, string>
}

/** Git owns immutable document commits and atomic refs; the app owns semantic merge/review policy. */
export class GitHistoryStore {
  readonly repositoryPath: string
  private head: string | null = null
  private state?: State
  private contents = new Map<string, string>()
  private objectTypes = new Map<string, string>()
  constructor(private root: string) { this.repositoryPath = join(root, 'history.git') }

  private args(args: string[]): string[] {
    return ['--no-replace-objects', '--git-dir', this.repositoryPath,
      '-c', 'core.fsync=all', '-c', 'core.longpaths=true', '-c', 'gc.auto=0', '-c', 'core.hooksPath=' + join(this.repositoryPath, 'disabled-hooks'), ...args]
  }
  private run(args: string[], input?: string | Buffer): Buffer {
    return execFileSync('git', this.args(args), {
      input, maxBuffer: limit, timeout: 60000, windowsHide: true, stdio: ['pipe', 'pipe', 'pipe']
    })
  }
  private async runAsync(args: string[], input: Buffer, environment?: NodeJS.ProcessEnv): Promise<Buffer> {
    return new Promise((resolve, reject) => {
      const child = spawn('git', this.args(args), { windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'], env: environment ?? process.env })
      const output: Buffer[] = []
      let bytes = 0
      const timer = setTimeout(() => { child.kill(); reject(new Error('Git history operation timed out')) }, 120000)
      child.stdout.on('data', (data: Buffer) => {
        bytes += data.length
        if (bytes > limit) { child.kill(); reject(new Error('Git history output exceeds limit')) } else output.push(data)
      })
      // Do not expose document input or an untrusted Git diagnostic to the renderer.
      child.stderr.resume()
      child.on('error', () => { clearTimeout(timer); reject(new Error('Git is unavailable; install Git and configure your identity')) })
      child.on('close', code => { clearTimeout(timer); code === 0 ? resolve(Buffer.concat(output)) : reject(new Error(`Git history operation failed (${args[0]})`)) })
      child.stdin.on('error', () => {})
      child.stdin.end(input)
    })
  }
  private readHead(): string | null {
    if (!existsSync(this.repositoryPath)) return null
    if (lstatSync(this.repositoryPath).isSymbolicLink()) throw new Error('Unsafe Git history directory')
    try { const value = this.run(['rev-parse', '--verify', '--quiet', STATE_REF]).toString().trim(); if (!oid(value)) throw new Error('Invalid Git history head'); return value }
    catch (error) {
      if ((error as { status?: number }).status === 1) {
        if (this.run(['for-each-ref', '--format=%(refname)', 'refs/lexicon/publications']).length) {
          throw new Error('Published Git history head is missing; legacy fallback was refused')
        }
        return null
      }
      throw new Error('Git document history cannot be read')
    }
  }
  private objects(ids: string[]): Map<string, Buffer> {
    if (!ids.length) return new Map()
    if (ids.some(id => !oid(id))) throw new Error('Invalid Git object identity')
    const bytes = this.run(['cat-file', '--batch'], ids.join('\n') + '\n')
    const result = new Map<string, Buffer>()
    let cursor = 0
    for (const expected of ids) {
      const end = bytes.indexOf(10, cursor)
      const header = bytes.subarray(cursor, end).toString()
      const match = /^([a-f0-9]+) (blob|commit|tree) ([0-9]+)$/.exec(header)
      if (end < cursor || !match || match[1] !== expected) throw new Error('Missing or invalid Git object')
      const size = Number(match[3]); cursor = end + 1
      if (!Number.isSafeInteger(size) || size > limit || bytes[cursor + size] !== 10) throw new Error('Invalid Git object framing')
      const body = bytes.subarray(cursor, cursor + size)
      const hash = createHash(expected.length === 64 ? 'sha256' : 'sha1')
        .update(`${match[2]} ${size}\0`).update(body).digest('hex')
      if (hash !== expected) throw new Error('Git object checksum mismatch')
      result.set(expected, body); cursor += size + 1
      this.objectTypes.set(expected, match[2])
    }
    if (cursor !== bytes.length) throw new Error('Unexpected Git object data')
    return result
  }
  load(): string | null {
    this.head = this.readHead()
    if (!this.head) return null
    const raw = this.run(['show', `${this.head}:state.json`]).toString('utf8')
    const state = parseJSON(raw) as State
    if (state.format !== 'lexicon-git-history' || state.version !== 1 || typeof state.metadata !== 'string' ||
        !state.contentObjects || !state.commitObjects) throw new Error('Unsupported Git history format')
    const metadata = parseJSON(state.metadata) as Metadata
    const objectIds = new Set([...Object.values(state.contentObjects), ...Object.values(state.commitObjects), ...Object.values(state.modelObjects ?? {})])
    const objects = this.objects(Array.from(objectIds))
    for (const [hash, id] of Object.entries(state.contentObjects)) {
      const content = objects.get(id)?.toString('utf8')
      if (!/^[a-f0-9]{64}$/.test(hash) || content === undefined || this.objectTypes.get(id) !== 'blob' || digest(content) !== hash) throw new Error('Git document content checksum mismatch')
      this.contents.set(hash, content)
    }
    const treeIds = metadata.commits.map(([alias]) => {
      const id = state.commitObjects[alias]
      const tree = /^tree ([a-f0-9]+)\n/.exec(objects.get(id)?.toString('utf8') ?? '')?.[1]
      if (!oid(tree) || this.objectTypes.get(id) !== 'commit') throw new Error('Invalid native Git document commit')
      return tree
    })
    const trees = this.objects(Array.from(new Set(treeIds)))
    const entries = (id: string): Map<string, string> => {
      if (this.objectTypes.get(id) !== 'tree') throw new Error('Invalid Git document tree')
      const body = trees.get(id)!, result = new Map<string, string>()
      let offset = 0
      while (offset < body.length) {
        const nul = body.indexOf(0, offset), bytes = id.length / 2
        const name = body.subarray(offset, nul).toString('utf8')
        if (nul < offset || nul + 1 + bytes > body.length || !name.startsWith('100644 ')) throw new Error('Invalid Git document tree entry')
        result.set(name.slice(7), body.subarray(nul + 1, nul + 1 + bytes).toString('hex'))
        offset = nul + 1 + bytes
      }
      return result
    }
    const fileMaps = treeIds.map(entries)
    const originalMetadata = this.objects(Array.from(new Set(fileMaps.map(files => {
      const id = files.get('metadata.json')
      if (!oid(id)) throw new Error('Missing native commit metadata')
      return id
    }))))
    for (const [index, [alias, commit]] of Array.from(metadata.commits.entries())) {
      const id = state.commitObjects[alias], native = objects.get(id)?.toString('utf8')
      if (!native || commit.id !== alias || !this.contents.has(commit.contentHash)) throw new Error('Incomplete Git document history')
      const files = fileMaps[index]
      const metaId = files.get('metadata.json')!
      if (this.objectTypes.get(metaId) !== 'blob') throw new Error('Invalid Git commit metadata')
      const original = parseJSON(originalMetadata.get(metaId)!.toString('utf8')) as Record<string, unknown>
      for (const key of ['id', 'message', 'timestamp', 'parents', 'branch', 'author', 'modelHash']) {
        if (JSON.stringify(original[key]) !== JSON.stringify((commit as unknown as Record<string, unknown>)[key])) throw new Error('Git commit metadata binding mismatch')
      }
      if (files.get('document.html') !== state.contentObjects[commit.contentHash]) throw new Error('Git document tree/content mismatch')
      if (commit.modelHash !== undefined) {
        const modelId = state.modelObjects?.[commit.modelHash], bytes = modelId ? objects.get(modelId) : undefined
        if (!bytes || this.objectTypes.get(modelId!) !== 'blob' || digest(bytes.toString('utf8')) !== commit.modelHash ||
            files.get('document.json') !== modelId) throw new Error('Missing or corrupt canonical Git model')
        commit.model = parseJSON(bytes.toString('utf8'))
      } else if (commit.model !== undefined) {
        const bytes = Buffer.from(JSON.stringify(commit.model))
        const expected = createHash(id.length === 64 ? 'sha256' : 'sha1').update(`blob ${bytes.length}\0`).update(bytes).digest('hex')
        if (files.get('document.json') !== expected) throw new Error('Git canonical document mismatch')
      }
      const headers = native.split('\n\n', 1)[0].split('\n')
      const parents = headers.filter(line => line.startsWith('parent ')).map(line => line.slice(7))
      if (JSON.stringify(parents) !== JSON.stringify(commit.parents.map(parent => state.commitObjects[parent]))) throw new Error('Git document ancestry mismatch')
    }
    this.state = state
    return JSON.stringify(metadata)
  }
  content(hash: string): string {
    const value = this.contents.get(hash)
    if (value === undefined) throw new Error('Missing Git document content')
    return value
  }
  async archiveWordSource(bytes: Buffer, baseline: Record<string, unknown>, signal?: AbortSignal): Promise<{ ref: string; packageHash: string; modelHash: string }> {
    signal?.throwIfAborted()
    if (!Buffer.isBuffer(bytes) || bytes.length > 64 * 1024 * 1024) throw new Error('Word archive exceeds package budget')
    const model = Buffer.from(JSON.stringify(baseline))
    if (model.length > 32 * 1024 * 1024) throw new Error('Word archive exceeds model budget')
    if (!existsSync(this.repositoryPath)) {
      mkdirSync(this.root, { recursive: true, mode: 0o700 })
      mkdirSync(this.repositoryPath, { mode: 0o700 })
      this.run(['init', '--bare', '--initial-branch=main'])
    }
    const packageHash = createHash('sha256').update(bytes).digest('hex')
    const modelHash = createHash('sha256').update(model).digest('hex')
    const ref = `refs/lexicon/word-sources/${packageHash}/${modelHash}`
    const objects: string[] = []
    const manifest = Buffer.from(JSON.stringify({ format: 'lexicon-word-source', version: 1, packageHash, modelHash }))
    for (const input of [bytes, model, manifest]) {
      signal?.throwIfAborted()
      const object = (await this.runAsync(['hash-object', '-w', '--stdin'], input)).toString().trim()
      if (!oid(object)) throw new Error('Invalid Word archive object')
      objects.push(object)
    }
    const tree = (await this.runAsync(['mktree'], Buffer.from(
      `100644 blob ${objects[0]}\toriginal.docx\n100644 blob ${objects[1]}\tbaseline.json\n100644 blob ${objects[2]}\tmanifest.json\n`
    ))).toString().trim()
    if (!oid(tree)) throw new Error('Invalid Word archive tree')
    let existing: string | null = null
    try { existing = this.run(['rev-parse', '--verify', '--quiet', ref]).toString().trim() }
    catch (error) { if ((error as { status?: number }).status !== 1) throw error }
    if (existing && existing !== tree) throw new Error('Word archive identity collision')
    signal?.throwIfAborted()
    if (!existing) await this.runAsync(['update-ref', ref, tree, '0'.repeat(tree.length)], Buffer.alloc(0))
    return { ref, packageHash, modelHash }
  }
  readWordSourceArchive(ref: string): { bytes: Buffer; baseline: Record<string, unknown>; packageHash: string } {
    if (!/^refs\/lexicon\/word-sources\/[a-f0-9]{64}\/[a-f0-9]{64}$/.test(ref)) throw new Error('Invalid Word archive reference')
    const bytes = this.run(['show', ref + ':original.docx'])
    const model = this.run(['show', ref + ':baseline.json'])
    const manifest = parseJSON(this.run(['show', ref + ':manifest.json']).toString()) as {
      format: string; version: number; packageHash: string; modelHash: string
    }
    if (bytes.length > 64 * 1024 * 1024 || model.length > 32 * 1024 * 1024 ||
        manifest.format !== 'lexicon-word-source' || manifest.version !== 1 ||
        createHash('sha256').update(bytes).digest('hex') !== manifest.packageHash ||
        createHash('sha256').update(model).digest('hex') !== manifest.modelHash ||
        ref !== `refs/lexicon/word-sources/${manifest.packageHash}/${manifest.modelHash}`) {
      throw new Error('Word archive integrity mismatch')
    }
    return { bytes, baseline: parseJSON(model.toString()) as Record<string, unknown>, packageHash: manifest.packageHash }
  }
  async exportPatch(before: string, after: string): Promise<string> {
    if (before === after) return ''
    const first = (await this.runAsync(['hash-object', '-w', '--stdin'], Buffer.from(before))).toString().trim()
    const second = (await this.runAsync(['hash-object', '-w', '--stdin'], Buffer.from(after))).toString().trim()
    if (!oid(first) || !oid(second)) throw new Error('Invalid Git patch objects')
    return (await this.runAsync(['diff', '--no-ext-diff', '--no-textconv', first, second], Buffer.alloc(0))).toString('utf8')
      .split(`a/${first}`).join('a/document.html').split(`b/${second}`).join('b/document.html')
  }
  async applyPatch(content: string, patch: string): Promise<string> {
    if (Buffer.byteLength(content) > 2 * 1024 * 1024 || Buffer.byteLength(patch) > 2 * 1024 * 1024) throw new Error('Patch exceeds document size limit')
    const index = join(this.repositoryPath, `lexicon-index-${randomUUID()}`)
    const env = { ...process.env, GIT_INDEX_FILE: index }
    try {
      const base = (await this.runAsync(['hash-object', '-w', '--stdin'], Buffer.from(content))).toString().trim()
      if (!oid(base)) throw new Error('Invalid Git patch base')
      await this.runAsync(['update-index', '--add', '--cacheinfo', `100644,${base},document.html`], Buffer.alloc(0), env)
      await this.runAsync(['apply', '--cached', '--check', '--whitespace=nowarn', '-'], Buffer.from(patch), env)
      await this.runAsync(['apply', '--cached', '--whitespace=nowarn', '-'], Buffer.from(patch), env)
      const files = (await this.runAsync(['ls-files', '--stage'], Buffer.alloc(0), env)).toString('utf8')
      if (!/^100644 [a-f0-9]+ 0\tdocument\.html\n$/.test(files)) throw new Error('Patch must change only the regular document file')
      const result = await this.runAsync(['show', ':document.html'], Buffer.alloc(0), env)
      if (result.length > 2 * 1024 * 1024) throw new Error('Patched document exceeds size limit')
      return result.toString('utf8')
    } finally {
      // Only unique temporary indices created for this invocation are removed.
      await unlink(index).catch(() => {})
      await unlink(index + '.lock').catch(() => {})
    }
  }

  async publish(metadataInput: string | Record<string, unknown>, blobs: Map<string, string>, verifyLegacy: () => Promise<void>): Promise<void> {
    if (this.readHead() !== this.head) throw new Error('Git history changed in another process; reload before writing')
    await verifyLegacy()
    if (!existsSync(this.repositoryPath)) {
      mkdirSync(this.root, { recursive: true, mode: 0o700 })
      mkdirSync(this.repositoryPath, { mode: 0o700 })
      this.run(['init', '--bare', '--initial-branch=main'])
    }
    // Git uses the existing configured identity. Never install a synthetic author.
    let identity: string
    try { identity = this.run(['var', 'GIT_COMMITTER_IDENT']).toString().trim() }
    catch { throw new Error('Git author identity is missing; configure Git before recording document history') }
    if (!/^[^\r\n]+ <[^<>\r\n]+> [0-9]+ [+-][0-9]{4}$/.test(identity)) throw new Error('Invalid configured Git identity')
    const metadata = (typeof metadataInput === 'string' ? parseJSON(metadataInput) : metadataInput) as Metadata
    const commits = new Map(metadata.commits)
    const oldCommits = new Map<string, HistoryCommit>(this.state ? (parseJSON(this.state.metadata) as Metadata).commits : [])
    for (const [alias, commit] of Array.from(commits)) {
      const old = oldCommits.get(alias)
      const immutable = (item: HistoryCommit) => JSON.stringify([item.id, item.message, item.timestamp, item.parents, item.contentHash,
        item.model === undefined ? item.modelHash : digest(JSON.stringify(item.model))])
      if (old && immutable(old) !== immutable(commit)) throw new Error('Cannot mutate an immutable Git document commit; create a new revision')
    }
    const contentObjects: Record<string, string> = Object.assign(Object.create(null), this.state?.contentObjects)
    const commitObjects: Record<string, string> = Object.assign(Object.create(null), this.state?.commitObjects)
    const modelObjects: Record<string, string> = Object.assign(Object.create(null), this.state?.modelObjects)
    const modelMarks = new Map<string, number>()
    const stage = `refs/lexicon/staging/${randomUUID()}`
    let next = 1, total = 0
    const chunks: Buffer[] = [], marks = new Map<string, number>(), contentMarks = new Map<string, number>()
    const append = (value: string | Buffer) => {
      const bytes = Buffer.isBuffer(value) ? value : Buffer.from(value)
      total += bytes.length
      if (total > limit) throw new Error('Git migration exceeds bounded input size')
      chunks.push(bytes)
    }
    const data = (value: string) => { const bytes = Buffer.from(value); append(`data ${bytes.length}\n`); append(bytes); append('\n') }
    const blob = (value: string): number => { const mark = next++; append(`blob\nmark :${mark}\n`); data(value); return mark }
    const algorithm = this.run(['rev-parse', '--show-object-format']).toString().trim()
    if (!['sha1', 'sha256'].includes(algorithm)) throw new Error('Unsupported Git object format')
    for (const [hash, content] of Array.from(blobs)) {
      if (digest(content) !== hash) throw new Error('Invalid migration content checksum')
      if (!contentObjects[hash]) contentMarks.set(hash, blob(content))
    }
    for (const commit of Array.from(commits.values())) {
      if (commit.model === undefined) continue
      const text = JSON.stringify(commit.model), hash = digest(text)
      commit.modelHash = hash
      if (!modelObjects[hash] && !modelMarks.has(hash)) {
        modelMarks.set(hash, blob(text))
        const bytes = Buffer.from(text)
        modelObjects[hash] = createHash(algorithm).update(`blob ${bytes.length}\0`).update(bytes).digest('hex')
      }
    }
    const importCommit = (alias: string): string => {
      if (commitObjects[alias]) return commitObjects[alias]
      if (marks.has(alias)) return ':' + marks.get(alias)
      const commit = commits.get(alias)
      if (!commit || commit.id !== alias || !Array.isArray(commit.parents) ||
          typeof commit.message !== 'string' || !Number.isFinite(commit.timestamp)) throw new Error('Invalid or cyclic legacy history')
      const parents = commit.parents.map(parent => commitObjects[parent] ?? (marks.has(parent) ? ':' + marks.get(parent) : undefined))
      if (parents.some(parent => !parent)) throw new Error('Missing Git document ancestor')
      const mark = next++; marks.set(alias, mark)
      const meta = blob(JSON.stringify({ ...commit, contentHash: undefined, model: undefined }))
      const model = commit.modelHash ? (modelMarks.has(commit.modelHash) ? ':' + modelMarks.get(commit.modelHash) : modelObjects[commit.modelHash]) : undefined
      const content = contentObjects[commit.contentHash] ?? (contentMarks.has(commit.contentHash) ? ':' + contentMarks.get(commit.contentHash) : undefined)
      if (!content) throw new Error('Missing migration document bytes')
      append(`commit ${stage}/${digest(alias)}\nmark :${mark}\ncommitter ${identity}\n`)
      data(commit.message)
      if (parents[0]) append(`from ${parents[0]}\n`)
      for (const parent of parents.slice(1)) append(`merge ${parent}\n`)
      append(`deleteall\nM 100644 ${content} document.html\nM 100644 :${meta} metadata.json\n`)
      if (model !== undefined) append(`M 100644 ${model} document.json\n`)
      append('\n')
      return ':' + mark
    }
    if (commits.size > 100000) throw new Error('Git migration exceeds commit limit')
    const ordered: string[] = [], seen = new Set<string>(), visiting = new Set<string>()
    for (const root of Array.from(commits.keys())) {
      const stack: Array<{ alias: string; exit: boolean }> = [{ alias: root, exit: false }]
      while (stack.length) {
        const { alias, exit } = stack.pop()!
        if (seen.has(alias) || commitObjects[alias]) continue
        const commit = commits.get(alias)
        if (!commit || !Array.isArray(commit.parents) || commit.parents.length > 256) throw new Error('Missing or invalid document ancestor')
        if (exit) { visiting.delete(alias); seen.add(alias); ordered.push(alias); continue }
        if (visiting.has(alias)) throw new Error('Cyclic document history')
        visiting.add(alias); stack.push({ alias, exit: true })
        for (const parent of [...commit.parents].reverse()) stack.push({ alias: parent, exit: false })
      }
    }
    for (const alias of ordered) importCommit(alias)
    if (marks.size) {
      append('done\n')
      await this.runAsync(['fast-import', '--quiet', '--done'], Buffer.concat(chunks))
      const staged = this.run(['for-each-ref', '--format=%(refname) %(objectname)', stage + '/']).toString().trim().split('\n')
      const byName = new Map(staged.filter(Boolean).map(line => line.split(' ') as [string, string]))
      for (const alias of Array.from(marks.keys())) {
        const id = byName.get(stage + '/' + digest(alias))
        if (!oid(id)) throw new Error('Git migration failed to publish complete staged objects')
        commitObjects[alias] = id
      }
      // Obtain document blob IDs from native trees, avoiding any custom object format.
      for (const hash of Array.from(contentMarks.keys())) {
        const bytes = Buffer.from(blobs.get(hash)!)
        contentObjects[hash] = createHash(algorithm).update(`blob ${bytes.length}\0`).update(bytes).digest('hex')
      }
      // Verify newly imported bytes exist before publishing the authoritative state ref.
      this.objects([...Array.from(contentMarks.keys(), hash => contentObjects[hash]),
        ...Array.from(modelMarks.keys(), hash => modelObjects[hash])])
    }
    const compact = { ...metadata, commits: metadata.commits.map(([alias, commit]) => [alias, { ...commit, model: undefined }]) }
    const state: State = { format: 'lexicon-git-history', version: 1, metadata: JSON.stringify(compact), contentObjects, commitObjects, modelObjects }
    const stateBlob = (await this.runAsync(['hash-object', '-w', '--stdin'], Buffer.from(JSON.stringify(state)))).toString().trim()
    const tree = (await this.runAsync(['mktree'], Buffer.from(`100644 blob ${stateBlob}\tstate.json\n`))).toString().trim()
    const stateHead = (await this.runAsync(['commit-tree', tree, ...(this.head ? ['-p', this.head] : [])], Buffer.from('Publish Lexicon document history\n'))).toString().trim()
    if (!oid(stateHead)) throw new Error('Invalid Git state commit')
    await verifyLegacy()
    const zero = '0'.repeat(stateHead.length), updates: string[] = ['start', `update ${STATE_REF} ${stateHead} ${this.head ?? zero}`]
    updates.push(`create refs/lexicon/publications/${stateHead} ${stateHead}`)
    // Archive aliases permanently. History rewrites never garbage-collect old document commits.
    for (const alias of Array.from(marks.keys())) updates.push(`create refs/lexicon/commits/${digest(alias)} ${commitObjects[alias]}`)
    const updateRefs = (items: Array<[string, { head?: string; commitId?: string }]>, prefix: string,
      old: Array<[string, { head?: string; commitId?: string }]>) => {
      const before = new Map(old), after = new Map(items)
      for (const name of Array.from(new Set([...Array.from(before.keys()), ...Array.from(after.keys())]))) {
        const ref = `${prefix}/${digest(name)}`
        const previousAlias = before.get(name)?.head ?? before.get(name)?.commitId
        const nextAlias = after.get(name)?.head ?? after.get(name)?.commitId
        const previous = previousAlias ? this.state?.commitObjects[previousAlias] : undefined
        const value = nextAlias ? commitObjects[nextAlias] : undefined
        if (nextAlias && !value) throw new Error('Missing Git branch/tag target')
        if (value === previous) continue
        if (value) updates.push(`update ${ref} ${value} ${previous ?? zero}`)
        else if (previous) updates.push(`delete ${ref} ${previous}`)
      }
    }
    const prior = this.state ? parseJSON(this.state.metadata) as Metadata : undefined
    updateRefs(metadata.branches, 'refs/heads/lexicon', prior?.branches ?? [])
    updateRefs(metadata.tags, 'refs/tags/lexicon', prior?.tags ?? [])
    updates.push('prepare', 'commit', '')
    await this.runAsync(['update-ref', '--stdin'], Buffer.from(updates.join('\n')))
    this.head = stateHead; this.state = state
    for (const [hash, value] of Array.from(blobs)) this.contents.set(hash, value)
    // Staging refs are recoverable imports, not the active history. No destructive GC or cleanup.
  }
}
