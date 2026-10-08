import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { appendFile, mkdtemp, readFile, readdir, rm, writeFile } from 'fs/promises'

let corruptQuarantineCopy = false
vi.mock('fs/promises', async (importOriginal) => {
  const original = await importOriginal<typeof import('fs/promises')>()
  return {
    ...original,
    copyFile: async (source: string, target: string) => {
      await original.copyFile(source, target)
      if (corruptQuarantineCopy) await original.appendFile(target, 'corrupted-in-flight')
    },
  }
})
import { existsSync } from 'fs'
import { join } from 'path'
import { tmpdir } from 'os'
import { createHash } from 'crypto'
import { spawn } from 'child_process'
import { RecoveryJournal } from '../../src/main/recovery-journal'
import { RecoveryLog } from '../../src/main/recovery-log'
import { inspectRecovery, repairRecovery } from '../../src/main/recovery-repair'
import type { RecoveryDocument, RecoveryFileIdentity } from '../../src/shared/document-recovery'

let root: string
const first = { documentId: 'one', title: 'Draft', content: '<p>First</p>' }
const validate = (value: unknown) => value as RecoveryDocument[]
const sha256 = (value: string | Buffer) => createHash('sha256').update(value).digest('hex')

beforeEach(async () => { root = await mkdtemp(join(tmpdir(), 'lexicon-recovery-repair-')) })
afterEach(async () => { await rm(root, { recursive: true, force: true }) })

async function quarantinedCopies(): Promise<Array<{ name: string; bytes: Buffer }>> {
  const base = join(root, 'recovery-quarantine')
  if (!existsSync(base)) return []
  const copies: Array<{ name: string; bytes: Buffer }> = []
  for (const session of await readdir(base)) {
    for (const name of await readdir(join(base, session))) {
      copies.push({ name, bytes: await readFile(join(base, session, name)) })
    }
  }
  return copies
}

describe('recovery diagnosis', () => {
  it('reports an empty directory and a healthy published state without writing', async () => {
    expect(inspectRecovery(root).state).toBe('empty')
    const journal = new RecoveryJournal(root)
    journal.acknowledge(0)
    await journal.update([first])
    const before = await readdir(root)
    const diagnosis = inspectRecovery(root)
    expect(diagnosis.state).toBe('healthy')
    expect(diagnosis.checkpoints.map(cp => cp.status)).toEqual(['valid', 'valid'])
    expect(diagnosis.log.status).toBe('valid')
    expect(diagnosis.log.validFrames).toBe(1)
    expect(diagnosis.warning).toBeUndefined()
    expect(await readdir(root)).toEqual(before)
  })
  it('reports a torn log tail with its retained valid prefix and exact identity', async () => {
    await new RecoveryLog(join(root, 'document-recovery.transactions'), validate).commit(1, [first])
    await appendFile(join(root, 'document-recovery.transactions'), '{"version":1,"sequence":2')
    const diagnosis = inspectRecovery(root)
    expect(diagnosis.state).toBe('damaged-log')
    expect(diagnosis.log.validFrames).toBe(1)
    expect(diagnosis.log.retainedBytes).toBeGreaterThan(0)
    expect(diagnosis.log.retainedBytes).toBeLessThan(diagnosis.log.identity!.size)
    expect(diagnosis.warning).toContain('never overwritten')
  })
  it('reports unsupported checkpoints and crashed locks without modifying them', async () => {
    await writeFile(join(root, 'document-recovery-0.json'), '{"version":99}')
    const unsupported = inspectRecovery(root)
    expect(unsupported.state).toBe('unsupported-checkpoint')
    await rm(join(root, 'document-recovery-0.json'))
    await writeFile(join(root, 'document-recovery.transactions.lock'), JSON.stringify({ pid: 424242, startedAt: 123 }))
    const locked = inspectRecovery(root)
    expect(locked.state).toBe('stale-lock')
    expect(locked.lock?.metadata).toEqual({ pid: 424242, startedAt: 123 })
    expect(await readFile(join(root, 'document-recovery.transactions.lock'), 'utf8')).toContain('424242')
  })
})

describe('authorized recovery repair', () => {
  it('truncates a torn log tail only with the exact inspected identity, then unblocks the journal', async () => {
    const path = join(root, 'document-recovery.transactions')
    await new RecoveryLog(path, validate).commit(1, [first])
    const original = await readFile(path)
    await appendFile(path, '{"version":1,"sequence":2')
    const damaged = await readFile(path)
    const identity = inspectRecovery(root).log.identity!
    const result = await repairRecovery(root, { kind: 'truncate-log', expected: identity, authorize: true })
    expect(result.applied).toBe(true)
    expect(await readFile(path)).toEqual(original)
    const copies = await quarantinedCopies()
    expect(copies).toHaveLength(1)
    expect(copies[0].bytes).toEqual(damaged)
    const journal = new RecoveryJournal(root)
    expect(journal.getSnapshot().warning).toBeUndefined()
    journal.acknowledge(1)
    await journal.update([])
    expect(new RecoveryJournal(root).getSnapshot().documents).toEqual([])
  })
  it('refuses truncation when the file changed after inspection and preserves every byte', async () => {
    const path = join(root, 'document-recovery.transactions')
    await new RecoveryLog(path, validate).commit(1, [first])
    await appendFile(path, '{"version":1,"sequence":2')
    const stale: RecoveryFileIdentity = { ...inspectRecovery(root).log.identity!, sha256: sha256('wrong') }
    const before = await readFile(path)
    const result = await repairRecovery(root, { kind: 'truncate-log', expected: stale, authorize: true })
    expect(result.applied).toBe(false)
    expect(result.reason).toContain('changed since inspection')
    expect(await readFile(path)).toEqual(before)
    expect(await quarantinedCopies()).toEqual([])
  })
  it('refuses to truncate a complete log or remove an absent lock', async () => {
    const path = join(root, 'document-recovery.transactions')
    await new RecoveryLog(path, validate).commit(1, [first])
    const identity = inspectRecovery(root).log.identity!
    expect((await repairRecovery(root, { kind: 'truncate-log', expected: identity, authorize: true })).reason).toContain('complete')
    const lockIdentity: RecoveryFileIdentity = { path: join(root, 'document-recovery.transactions.lock'), size: 0, sha256: sha256('') }
    expect((await repairRecovery(root, { kind: 'remove-lock', expected: lockIdentity, authorize: true })).reason).toContain('No writer lock')
  })
  it('quarantines an unsupported checkpoint only on explicit discard and then unblocks publication', async () => {
    const path = join(root, 'document-recovery-0.json')
    await writeFile(path, '{"version":99}')
    const blocked = new RecoveryJournal(root)
    expect(() => blocked.acknowledge(0)).toThrow('disabled')
    const identity = inspectRecovery(root).checkpoints[0].identity!
    const absent: RecoveryFileIdentity = { path: join(root, 'document-recovery-1.json'), size: 0, sha256: sha256('') }
    expect((await repairRecovery(root, { kind: 'discard-checkpoint', slot: 1, expected: absent, authorize: true })).reason).toContain('does not exist')
    const result = await repairRecovery(root, { kind: 'discard-checkpoint', slot: 0, expected: identity, authorize: true })
    expect(result.applied).toBe(true)
    expect(existsSync(path)).toBe(false)
    expect((await quarantinedCopies())[0].bytes.toString('utf8')).toBe('{"version":99}')
    const journal = new RecoveryJournal(root)
    journal.acknowledge(0)
    await journal.update([first])
    expect(new RecoveryJournal(root).getSnapshot().documents).toEqual([first])
  })
  it('refuses to discard a valid checkpoint', async () => {
    const journal = new RecoveryJournal(root)
    journal.acknowledge(0)
    await journal.update([first])
    const identity = inspectRecovery(root).checkpoints[0].identity!
    const result = await repairRecovery(root, { kind: 'discard-checkpoint', slot: 0, expected: identity, authorize: true })
    expect(result.applied).toBe(false)
    expect(result.reason).toContain('valid')
    expect(new RecoveryJournal(root).getSnapshot().documents).toEqual([first])
  })
  it('never removes an unknown lock even with its exact identity', async () => {
    const path = join(root, 'document-recovery.transactions.lock')
    await writeFile(path, 'owned elsewhere')
    const wrong: RecoveryFileIdentity = { path, size: 1, sha256: sha256('nope') }
    expect((await repairRecovery(root, { kind: 'remove-lock', expected: wrong, authorize: true })).applied).toBe(false)
    const identity = inspectRecovery(root).lock!.identity
    const result = await repairRecovery(root, { kind: 'remove-lock', expected: identity, authorize: true })
    expect(result.applied).toBe(false)
    expect(result.reason).toMatch(/unknown/i)
    expect(await readFile(path, 'utf8')).toBe('owned elsewhere')
    expect(await quarantinedCopies()).toEqual([])
  })
  it('never steals a lock whose owner process is live or whose pid was reused', async () => {
    const path = join(root, 'document-recovery.transactions.lock')
    await writeFile(path, JSON.stringify({ pid: process.pid, startedAt: Date.now() }))
    let identity = inspectRecovery(root).lock!.identity
    let result = await repairRecovery(root, { kind: 'remove-lock', expected: identity, authorize: true })
    expect(result.applied).toBe(false)
    expect(result.reason).toMatch(/live|never stolen/i)
    expect(existsSync(path)).toBe(true)
    // A live pid whose process started long after the claimed lock time is a reused pid.
    await writeFile(path, JSON.stringify({ pid: process.pid, startedAt: Date.now() - 90 * 24 * 3600 * 1000 }))
    identity = inspectRecovery(root).lock!.identity
    result = await repairRecovery(root, { kind: 'remove-lock', expected: identity, authorize: true })
    expect(result.applied).toBe(false)
    expect(result.reason).toMatch(/reused|live/i)
    expect(existsSync(path)).toBe(true)
  })
  it.each(['document-recovery.transactions.lock', 'document-recovery.repair.lock'])('removes crashed %s only with a verifiably dead owner and exact identity', async name => {
    const child = spawn(process.execPath, ['-e', 'process.send(process.pid)'], { stdio: ['ignore', 'ignore', 'pipe', 'ipc'] })
    const pid = await new Promise<number>((resolve, reject) => {
      child.once('message', resolve)
      child.once('error', reject)
    })
    await new Promise<void>(resolve => child.once('close', () => resolve()))
    const path = join(root, name)
    await writeFile(path, JSON.stringify({ pid, startedAt: Date.now() - 1000 }))
    const identity = inspectRecovery(root).lock!.identity
    const result = await repairRecovery(root, { kind: 'remove-lock', expected: identity, authorize: true })
    expect(result.applied).toBe(true)
    expect(existsSync(path)).toBe(false)
    expect(JSON.parse((await quarantinedCopies())[0].bytes.toString('utf8')).pid).toBe(pid)
  })
  it('quarantine-all requires the exact identity of every present file and preserves every byte', async () => {
    const journal = new RecoveryJournal(root)
    journal.acknowledge(0)
    await journal.update([first])
    const names = ['document-recovery-0.json', 'document-recovery-1.json', 'document-recovery.transactions']
    const originals = new Map(await Promise.all(names.map(async name => [name, await readFile(join(root, name))] as const)))
    const diagnosis = inspectRecovery(root)
    const expected = [
      ...diagnosis.checkpoints.map(cp => cp.identity!),
      diagnosis.log.identity!,
    ]
    // Missing one identity refuses and touches nothing.
    const partial = await repairRecovery(root, { kind: 'quarantine-all', expected: expected.slice(1), authorize: true })
    expect(partial.applied).toBe(false)
    for (const name of names) expect(await readFile(join(root, name))).toEqual(originals.get(name))
    // A stale identity refuses and touches nothing.
    const stale = await repairRecovery(root, { kind: 'quarantine-all', expected: expected.map(id => ({ ...id, size: id.size + 1 })), authorize: true })
    expect(stale.applied).toBe(false)
    for (const name of names) expect(await readFile(join(root, name))).toEqual(originals.get(name))
    const result = await repairRecovery(root, { kind: 'quarantine-all', expected, authorize: true })
    expect(result.applied).toBe(true)
    for (const name of names) expect(existsSync(join(root, name))).toBe(false)
    const copies = await quarantinedCopies()
    expect(copies).toHaveLength(3)
    for (const copy of copies) expect(copy.bytes).toEqual(originals.get(copy.name))
    expect(inspectRecovery(root).state).toBe('empty')
    const fresh = new RecoveryJournal(root)
    fresh.acknowledge(0)
    await fresh.update([first])
    expect(new RecoveryJournal(root).getSnapshot().documents).toEqual([first])
  })
  it('cannot bypass unknown or live lock ownership through quarantine-all', async () => {
    const path = join(root, 'document-recovery.transactions.lock')
    for (const bytes of ['unknown', JSON.stringify({ pid: process.pid, startedAt: Date.now() })]) {
      await writeFile(path, bytes)
      const expected = [inspectRecovery(root).lock!.identity]
      expect((await repairRecovery(root, { kind: 'quarantine-all', expected, authorize: true })).applied).toBe(false)
      expect(await readFile(path, 'utf8')).toBe(bytes)
    }
  })
  it('leaves originals untouched when the quarantine copy cannot be verified', async () => {
    const path = join(root, 'document-recovery-0.json')
    await writeFile(path, '{"version":99}')
    const identity = inspectRecovery(root).checkpoints[0].identity!
    corruptQuarantineCopy = true
    try {
      const result = await repairRecovery(root, { kind: 'discard-checkpoint', slot: 0, expected: identity, authorize: true })
      expect(result.applied).toBe(false)
      expect(result.reason).toContain('Quarantine copy could not be verified')
    } finally {
      corruptQuarantineCopy = false
    }
    expect(await readFile(path, 'utf8')).toBe('{"version":99}')
  })
})

describe('hostile repair inputs and concurrency', () => {
  it('refuses unauthenticated or malformed actions at runtime without touching bytes', async () => {
    const path = join(root, 'document-recovery-0.json')
    await writeFile(path, '{"version":99}')
    const identity = inspectRecovery(root).checkpoints[0].identity!
    const attempts: unknown[] = [
      { kind: 'discard-checkpoint', slot: 0, expected: identity },
      { kind: 'discard-checkpoint', slot: 0, expected: identity, authorize: false },
      { kind: 'discard-checkpoint', slot: 2, expected: identity, authorize: true },
      { kind: 'nuke', authorize: true },
      { kind: 'discard-checkpoint', slot: 0, expected: { ...identity, sha256: 'not-hex' }, authorize: true },
      { kind: 'discard-checkpoint', slot: 0, expected: { ...identity, path: join(root, 'document-recovery-1.json') }, authorize: true },
      { kind: 'remove-lock', expected: { path, size: -1, sha256: sha256('x') }, authorize: true },
      null, 42,
    ]
    for (const attempt of attempts) {
      const result = await repairRecovery(root, attempt as never)
      expect(result.applied).toBe(false)
      expect(result.reason).toBeTruthy()
    }
    expect(await readFile(path, 'utf8')).toBe('{"version":99}')
    expect(await quarantinedCopies()).toEqual([])
  })
  it('refuses truncation while any writer lock exists, excluding concurrent appends', async () => {
    const path = join(root, 'document-recovery.transactions')
    await new RecoveryLog(path, validate).commit(1, [first])
    await appendFile(path, '{"version":1,"sequence":2')
    const identity = inspectRecovery(root).log.identity!
    await writeFile(`${path}.lock`, JSON.stringify({ pid: 424242, startedAt: Date.now() }))
    const before = await readFile(path)
    const result = await repairRecovery(root, { kind: 'truncate-log', expected: identity, authorize: true })
    expect(result.applied).toBe(false)
    expect(result.reason).toContain('writer lock')
    expect(await readFile(path)).toEqual(before)
  })
  it('serializes concurrent repairs through the exclusive repair lock', async () => {
    const path = join(root, 'document-recovery-0.json')
    await writeFile(path, '{"version":99}')
    const identity = inspectRecovery(root).checkpoints[0].identity!
    await writeFile(join(root, 'document-recovery.repair.lock'), JSON.stringify({ pid: process.pid, startedAt: Date.now() }))
    const result = await repairRecovery(root, { kind: 'discard-checkpoint', slot: 0, expected: identity, authorize: true })
    expect(result.applied).toBe(false)
    expect(result.reason).toContain('already in progress')
    expect(await readFile(path, 'utf8')).toBe('{"version":99}')
  })
  it('reports oversized or non-regular recovery files as unsafe and refuses to repair them', async () => {
    const path = join(root, 'document-recovery-0.json')
    const handle = await import('fs/promises').then(fs => fs.open(path, 'w'))
    try { await handle.truncate(25 * 1024 * 1024) } finally { await handle.close() }
    const diagnosis = inspectRecovery(root)
    expect(diagnosis.state).toBe('unsafe')
    expect(diagnosis.checkpoints[0].status).toBe('unsafe')
    expect(diagnosis.checkpoints[0].identity).toBeUndefined()
    const fake = { path, size: 25 * 1024 * 1024, sha256: sha256('fake') }
    const result = await repairRecovery(root, { kind: 'discard-checkpoint', slot: 0, expected: fake, authorize: true })
    expect(result.applied).toBe(false)
    expect((await import('fs/promises').then(fs => fs.stat(path))).size).toBe(25 * 1024 * 1024)
  })
  it('diagnosis applies canonical schema validation beyond the checkpoint checksum', async () => {
    // A checkpoint whose checksum matches but whose document set violates the schema
    // (duplicate identities) must be reported damaged, matching loader behavior.
    const documents = [first, first]
    const record = { version: 1, sequence: 1, documents, checksum: sha256(JSON.stringify(documents)) }
    await writeFile(join(root, 'document-recovery-0.json'), JSON.stringify(record))
    const diagnosis = inspectRecovery(root)
    expect(diagnosis.checkpoints[0].status).toBe('damaged')
    expect(new RecoveryJournal(root).getSnapshot().documents).toEqual([])
  })
})
