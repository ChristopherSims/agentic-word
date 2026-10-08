import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { mkdtempSync, rmSync, readFileSync, writeFileSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import { randomUUID } from 'crypto'
import { ResumableDocumentTasks } from '../../src/main/document-tasks'
import { hashDocumentContent } from '../../src/shared/document-hash'
import type { RunCoverage } from '../../src/main/run-action-log'

let root: string
const model = (text = 'Original') => ({ type: 'doc', content: [
  { type: 'heading', attrs: { blockId: 'first' }, content: [{ type: 'text', text }] },
  { type: 'heading', attrs: { blockId: 'second' }, content: [{ type: 'text', text: 'Second' }] }
] })
const hash = (value: unknown) => hashDocumentContent(JSON.stringify(value))
const receipt = (before = model(), after = model('Changed')): RunCoverage => ({
  runId: randomUUID(), documentId: 'doc', open: false, startedAt: 1, endedAt: 2, actions: 1,
  byStatus: { applied: 1, rejected: 0, stale: 0, failed: 0 }, byTool: { structured_document_edit: 1 },
  targets: ['first'], targetCount: 1, initialHash: hash(before), latestHash: hash(after), hasFailures: false
})
beforeEach(() => { root = mkdtempSync(join(tmpdir(), 'lexicon-tasks-')) })
afterEach(() => rmSync(root, { recursive: true, force: true }))
describe('durable document task progress', () => {
  it('resumes after restart and advances only from a verified matching batch receipt', async () => {
    const store = new ResumableDocumentTasks(root)
    const task = await store.start('doc', 'Revise headings', model(), ['first', 'second'], 1)
    expect(new ResumableDocumentTasks(root).resume('doc', task.taskId, model()).nextBlockIds).toEqual(['first'])
    const advanced = await store.acknowledge('doc', task.taskId, model('Changed'), receipt())
    expect(advanced).toMatchObject({ completedBatches: 1, complete: false, nextBlockIds: ['second'] })
    expect(new ResumableDocumentTasks(root).resume('doc', task.taskId, model('Changed'))).toEqual(advanced)
  })
  it('refuses stale documents, foreign scope, claims without receipts and replay', async () => {
    const store = new ResumableDocumentTasks(root)
    const task = await store.start('doc', 'Revise', model(), ['first'], 1)
    expect(() => store.resume('doc', task.taskId, model('Other'))).toThrow('changed')
    expect(() => store.resume('foreign', task.taskId, model())).toThrow()
    await expect(store.acknowledge('doc', task.taskId, model('Changed'), { ...receipt(), targets: ['second'] })).rejects.toThrow('receipt')
    const actual = receipt()
    expect(await store.acknowledge('doc', task.taskId, model('Changed'), actual)).toMatchObject({ complete: true })
    await expect(store.acknowledge('doc', task.taskId, model('Changed'), actual)).rejects.toThrow('receipt')
  })
  it('does not infer progress from an edit applied before a checkpoint acknowledgment', async () => {
    const store = new ResumableDocumentTasks(root)
    const task = await store.start('doc', 'Revise', model(), ['first'], 1)
    expect(() => new ResumableDocumentTasks(root).resume('doc', task.taskId, model('Changed'))).toThrow('replanning')
  })
  it('detects tampering and rejects path traversal and invalid target budgets', async () => {
    const store = new ResumableDocumentTasks(root)
    await expect(store.start('doc', 'Revise', model(), ['missing'])).rejects.toThrow('targets')
    expect(() => store.resume('doc', '../escape', model())).toThrow('identity')
    const task = await store.start('doc', 'Revise', model(), ['first'])
    const path = join(root, hashDocumentContent('doc'), task.taskId + '.json')
    const envelope = JSON.parse(readFileSync(path, 'utf8'))
    envelope.task.expectedHash = hash(model('Forged'))
    writeFileSync(path, JSON.stringify(envelope))
    expect(() => store.resume('doc', task.taskId, model('Forged'))).toThrow('Corrupt')
  })
  it('refuses interrupted writer locks and cancelled checkpoint writes', async () => {
    const store = new ResumableDocumentTasks(root)
    await store.start('doc', 'Revise', model(), ['first'])
    const controller = new AbortController()
    controller.abort()
    await expect(store.start('doc', 'Revise', model(), ['first'], 1, controller.signal)).rejects.toThrow()
    writeFileSync(join(root, hashDocumentContent('doc'), 'checkpoint.lock'), 'interrupted')
    await expect(store.start('doc', 'Revise', model(), ['first'])).rejects.toThrow('writer lock')
  })
})
