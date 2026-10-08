import { randomUUID } from 'crypto'
import { lstatSync, mkdirSync, openSync, closeSync, writeFileSync, fsyncSync, renameSync, readFileSync, readdirSync } from 'fs'
import { join } from 'path'
import { hashDocumentContent } from '../shared/document-hash'
import { withVcsWriteLock } from './vcs-write-lock'
import type { RunCoverage } from './run-action-log'

interface DocumentTask {
  version: 1; id: string; documentId: string; objective: string; expectedHash: string
  batches: string[][]; cursor: number; receipts: string[]
}
const uuid = /^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/
const hash = /^[a-f0-9]{64}$/
const block = /^[a-zA-Z0-9_-]{1,128}$/
const modelHash = (model: Record<string, unknown>) => hashDocumentContent(JSON.stringify(model))
function topLevelIds(model: Record<string, unknown>): string[] {
  if (model.type !== 'doc' || !Array.isArray(model.content) || model.content.length > 20000) throw new Error('Invalid task document')
  const ids = model.content.map(node => (node as { attrs?: { blockId?: string } }).attrs?.blockId).filter((id): id is string => !!id)
  if (!ids.length || ids.some(id => !block.test(id)) || new Set(ids).size !== ids.length) throw new Error('Task requires unique canonical block identities')
  return ids
}

/** Durable progress is advanced only by a main-verified, document-owned receipt. */
export class ResumableDocumentTasks {
  constructor(private root: string) {}
  private directory(documentId: string): string {
    if (!documentId || documentId.length > 1000) throw new Error('Invalid task document identity')
    const directory = join(this.root, hashDocumentContent(documentId))
    mkdirSync(this.root, { recursive: true, mode: 0o700 })
    if (lstatSync(this.root).isSymbolicLink()) throw new Error('Unsafe task directory')
    mkdirSync(directory, { recursive: true, mode: 0o700 })
    if (lstatSync(directory).isSymbolicLink()) throw new Error('Unsafe task directory')
    return directory
  }
  private read(documentId: string, id: string): DocumentTask {
    if (!uuid.test(id)) throw new Error('Invalid task identity')
    const path = join(this.directory(documentId), id + '.json')
    if (lstatSync(path).isSymbolicLink() || lstatSync(path).size > 2 * 1024 * 1024) throw new Error('Unsafe task checkpoint')
    const envelope = JSON.parse(readFileSync(path, 'utf8'))
    const task = envelope.task as DocumentTask
    if (envelope.checksum !== hashDocumentContent(JSON.stringify(task)) || task.version !== 1 ||
        task.id !== id || task.documentId !== documentId || !hash.test(task.expectedHash) ||
        typeof task.objective !== 'string' || task.objective.length > 4000 ||
        !Array.isArray(task.batches) || !task.batches.length || task.batches.length > 1000 ||
        task.batches.some(batch => !Array.isArray(batch) || !batch.length || batch.length > 64 || batch.some(id => !block.test(id))) ||
        !Number.isInteger(task.cursor) || task.cursor < 0 || task.cursor > task.batches.length ||
        !Array.isArray(task.receipts) || task.receipts.length !== task.cursor || task.receipts.some(id => !uuid.test(id)) ||
        new Set(task.receipts).size !== task.receipts.length) throw new Error('Corrupt task checkpoint')
    return task
  }
  private publish(task: DocumentTask): void {
    const directory = this.directory(task.documentId)
    const temp = join(directory, task.id + '.' + randomUUID() + '.tmp')
    const serialized = JSON.stringify({ task, checksum: hashDocumentContent(JSON.stringify(task)) })
    if (Buffer.byteLength(serialized) > 2 * 1024 * 1024) throw new Error('Task checkpoint exceeds size budget')
    const descriptor = openSync(temp, 'wx', 0o600)
    try {
      writeFileSync(descriptor, serialized)
      fsyncSync(descriptor)
    } finally { closeSync(descriptor) }
    renameSync(temp, join(directory, task.id + '.json'))
  }
  async start(documentId: string, objective: string, model: Record<string, unknown>, selectedIds: string[], batchSize = 32, signal?: AbortSignal) {
    if (typeof objective !== 'string' || !objective.trim() || objective.length > 4000 ||
        !Number.isInteger(batchSize) || batchSize < 1 || batchSize > 64) throw new Error('Invalid task objective or batch budget')
    const available = new Set(topLevelIds(model))
    if (!Array.isArray(selectedIds) || !selectedIds.length || selectedIds.length > 20000 ||
        selectedIds.some(id => !available.has(id)) || new Set(selectedIds).size !== selectedIds.length) {
      throw new Error('Task requires explicit existing canonical targets')
    }
    const ids = selectedIds.slice()
    if (Math.ceil(ids.length / batchSize) > 1000) throw new Error('Task batch budget exceeded')
    const directory = this.directory(documentId)
    return withVcsWriteLock(join(directory, 'checkpoint.lock'), async () => {
      signal?.throwIfAborted()
      if (readdirSync(directory).filter(name => name.endsWith('.json')).length >= 128) throw new Error('Task capacity exhausted')
      const task: DocumentTask = { version: 1, id: randomUUID(), documentId, objective,
        expectedHash: modelHash(model), batches: [], cursor: 0, receipts: [] }
      for (let index = 0; index < ids.length; index += batchSize) task.batches.push(ids.slice(index, index + batchSize))
      this.publish(task)
      return this.view(task)
    }, 'Task checkpoint')
  }
  private view(task: DocumentTask) {
    return { taskId: task.id, documentId: task.documentId, objective: task.objective,
      expectedModelHash: task.expectedHash, completedBatches: task.cursor, totalBatches: task.batches.length,
      complete: task.cursor === task.batches.length, nextBlockIds: task.batches[task.cursor] ?? [] }
  }
  resume(documentId: string, id: string, model: Record<string, unknown>) {
    const task = this.read(documentId, id)
    if (modelHash(model) !== task.expectedHash) throw new Error('Task document changed; explicit replanning is required')
    const available = new Set(topLevelIds(model))
    if (task.batches.slice(task.cursor).some(batch => batch.some(id => !available.has(id)))) throw new Error('Pending task blocks changed; explicit replanning is required')
    return this.view(task)
  }
  async acknowledge(documentId: string, id: string, model: Record<string, unknown>, receipt: RunCoverage, signal?: AbortSignal) {
    const directory = this.directory(documentId)
    return withVcsWriteLock(join(directory, 'checkpoint.lock'), async () => {
      signal?.throwIfAborted()
      const task = this.read(documentId, id)
      const next = task.batches[task.cursor]
      if (!next || !receipt || receipt.documentId !== documentId || receipt.open ||
          receipt.actions !== 1 || receipt.hasFailures || receipt.byStatus.applied !== 1 ||
          receipt.initialHash !== task.expectedHash || receipt.latestHash !== modelHash(model) ||
          !uuid.test(receipt.runId) || task.receipts.includes(receipt.runId) ||
          receipt.targets.length !== next.length || new Set(receipt.targets).size !== next.length ||
          receipt.targets.some(target => !next.includes(target))) throw new Error('Task requires a matching accepted batch receipt')
      task.expectedHash = receipt.latestHash
      task.receipts.push(receipt.runId)
      task.cursor++
      this.publish(task)
      return this.view(task)
    }, 'Task checkpoint')
  }
}
