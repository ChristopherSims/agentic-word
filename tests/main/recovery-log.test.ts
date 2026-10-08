import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { mkdtemp, readFile, writeFile, appendFile, rm, unlink } from 'fs/promises'
import { join } from 'path'
import { tmpdir } from 'os'
import { RecoveryLog } from '../../src/main/recovery-log'
import { RecoveryJournal } from '../../src/main/recovery-journal'
import type { RecoveryDocument } from '../../src/shared/document-recovery'
import { spawn } from 'child_process'

let root: string
let path: string
const first = { documentId: 'one', title: 'Draft', content: '<p>First</p>' }
const validate = (value: unknown) => value as RecoveryDocument[]
beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), 'lexicon-recovery-log-'))
  path = join(root, 'document-recovery.transactions')
})
afterEach(async () => { await rm(root, { recursive: true, force: true }) })

describe('durable recovery transactions', () => {
  it.each([false, true])('recovers the committed prefix after an owned process dies with complete frame: %s', async (complete) => {
    await new RecoveryLog(path, validate).commit(1, [first])
    const previous = new RecoveryLog(path, validate).records[0].checksum
    const script = `
      const fs = require('fs'), crypto = require('crypto');
      const body = {version:1,sequence:2,previous:process.argv[2],documents:[{documentId:'one',title:'Draft',content:'<p>Second</p>'}]};
      const record = {...body,checksum:crypto.createHash('sha256').update(JSON.stringify(body)).digest('hex')};
      const frame = JSON.stringify(record)+'\\n';
      const fd = fs.openSync(process.argv[1],'a');
      fs.writeSync(fd,process.argv[3]==='true'?frame:frame.slice(0,Math.floor(frame.length/2)));
      fs.fsyncSync(fd); fs.closeSync(fd); process.send('written'); setInterval(()=>{},10000);
    `
    const child = spawn(process.execPath, ['-e', script, path, previous, String(complete)], { stdio: ['ignore', 'ignore', 'pipe', 'ipc'] })
    try {
      await new Promise<void>((resolve, reject) => {
        child.once('message', () => resolve())
        child.once('error', reject)
        child.once('exit', code => reject(new Error(`Fault writer exited before write: ${code}`)))
      })
    } finally {
      if (child.exitCode === null && child.signalCode === null) {
        const exited = new Promise<void>(resolve => child.once('close', () => resolve()))
        child.kill()
        await exited
      }
    }
    const loaded = new RecoveryJournal(root)
    expect(loaded.getSnapshot().documents[0].content).toBe(complete ? '<p>Second</p>' : first.content)
    expect(Boolean(loaded.getSnapshot().warning)).toBe(!complete)
  })
  it('chains durable frames and loads the exact complete transaction order', async () => {
    const log = new RecoveryLog(path, validate)
    await log.commit(1, [first])
    await log.commit(2, [{ ...first, content: '<p>Second</p>' }])
    const loaded = new RecoveryLog(path, validate)
    expect(loaded.blocked).toBe(false)
    expect(loaded.records.map(record => record.sequence)).toEqual([1, 2])
    expect(loaded.records[1].previous).toBe(loaded.records[0].checksum)
  })
  it('keeps the valid prefix of a torn tail without changing any existing bytes', async () => {
    await new RecoveryLog(path, validate).commit(1, [first])
    await appendFile(path, '{"version":1,"sequence":2')
    const before = await readFile(path, 'utf8')
    const loaded = new RecoveryLog(path, validate)
    expect(loaded.records).toHaveLength(1)
    expect(loaded.blocked).toBe(true)
    await expect(loaded.commit(2, [])).rejects.toThrow('damaged')
    expect(await readFile(path, 'utf8')).toBe(before)
  })
  it('refuses tampered complete frames and unknown versions', async () => {
    await new RecoveryLog(path, validate).commit(1, [first])
    const frame = JSON.parse((await readFile(path, 'utf8')).trim())
    frame.documents[0].content = '<p>Tampered</p>'
    await writeFile(path, JSON.stringify(frame) + '\n')
    expect(new RecoveryLog(path, validate).blocked).toBe(true)
    await writeFile(path, '{"version":99}\n')
    expect(new RecoveryLog(path, validate).blocked).toBe(true)
  })
  it('refuses stale publishers and preserves existing competing locks', async () => {
    const one = new RecoveryLog(path, validate)
    const stale = new RecoveryLog(path, validate)
    await one.commit(1, [first])
    await expect(stale.commit(1, [])).rejects.toThrow('another process')
    const before = await readFile(path, 'utf8')
    await writeFile(`${path}.lock`, 'owned elsewhere')
    await expect(one.commit(2, [])).rejects.toThrow()
    expect(await readFile(`${path}.lock`, 'utf8')).toBe('owned elsewhere')
    expect(await readFile(path, 'utf8')).toBe(before)
  })
  it('preserves a crashed writer lock from a killed owned process and resumes only after authorized removal', async () => {
    await new RecoveryLog(path, validate).commit(1, [first])
    const script = `
      const fs = require('fs');
      const fd = fs.openSync(process.argv[1] + '.lock', 'wx', 0o600);
      fs.writeSync(fd, JSON.stringify({ pid: process.pid, startedAt: Date.now() }));
      fs.fsyncSync(fd);
      process.send('locked'); setInterval(() => {}, 10000);
    `
    const child = spawn(process.execPath, ['-e', script, path], { stdio: ['ignore', 'ignore', 'pipe', 'ipc'] })
    await new Promise<void>((resolve, reject) => {
      child.once('message', () => resolve())
      child.once('error', reject)
      child.once('exit', code => reject(new Error(`Lock holder exited early: ${code}`)))
    })
    const exited = new Promise<void>(resolve => child.once('close', () => resolve()))
    child.kill()
    await exited
    const before = await readFile(path, 'utf8')
    const crashed = await readFile(`${path}.lock`, 'utf8')
    const log = new RecoveryLog(path, validate)
    await expect(log.commit(2, [])).rejects.toThrow()
    expect(await readFile(`${path}.lock`, 'utf8')).toBe(crashed)
    expect(await readFile(path, 'utf8')).toBe(before)
    // No automatic stealing: only explicit authorized repair with the exact identity removes it.
    const { inspectRecovery, repairRecovery } = await import('../../src/main/recovery-repair')
    const identity = inspectRecovery(root).lock!.identity
    expect((await repairRecovery(root, { kind: 'remove-lock', expected: identity, authorize: true })).applied).toBe(true)
    const resumed = new RecoveryLog(path, validate)
    await resumed.commit(2, [first])
    expect(new RecoveryLog(path, validate).records.map(record => record.sequence)).toEqual([1, 2])
  })
  it('keeps original bytes and blocks publication when a compaction write is interrupted', async () => {
    const log = new RecoveryLog(path, validate)
    await log.commit(1, [first])
    const atomic = await import('../../src/main/atomic-file')
    const spy = vi.spyOn(atomic, 'atomicWriteFile').mockRejectedValueOnce(new Error('power loss during compaction'))
    await expect(log.commit(2, [{ ...first, content: '<p>Second</p>' }], true)).rejects.toThrow('power loss')
    spy.mockRestore()
    expect(log.blocked).toBe(true)
    await expect(log.commit(2, [])).rejects.toThrow('reloaded or repaired')
    const reloaded = new RecoveryLog(path, validate)
    expect(reloaded.blocked).toBe(false)
    expect(reloaded.records).toHaveLength(1)
    expect(reloaded.records[0].documents).toEqual([first])
  })
  it('replays without either checkpoint and compacts excluded documents out of retained history', async () => {
    const journal = new RecoveryJournal(root)
    journal.acknowledge(0)
    await journal.update([first])
    await unlink(join(root, 'document-recovery-0.json'))
    await unlink(join(root, 'document-recovery-1.json'))
    expect(new RecoveryJournal(root).getSnapshot().documents).toEqual([first])
    await journal.update([])
    expect(await readFile(path, 'utf8')).not.toContain('First')
    expect(new RecoveryLog(path, validate).records).toHaveLength(1)
  })
})
