// ─── Run-Scoped Structured Action Log ───
// Records, per agent run, exactly which structured actions were attempted and
// what the editor/backend receipt reported. The log is the audit + coverage
// surface for review integration: it never fabricates success — entries carry
// the receipt status reported by the applier ('applied' | 'rejected' |
// 'stale' | 'failed'), and coverage is derived from recorded entries only.
//
// Bounds: per-run entry capacity, total run capacity, and string truncation.
// Capacity exhaustion throws (honest backpressure) rather than silently
// dropping audit records. Eviction only ever removes CLOSED runs.

const ID_PATTERN = /^[a-zA-Z0-9_-]{1,128}$/
const HASH_PATTERN = /^[a-f0-9]{64}$/

export type RunActionStatus = 'applied' | 'rejected' | 'stale' | 'failed'

export interface RunActionRecord {
  /** Tool/operation name, e.g. 'structured_document_edit' or 'table_insert_rows'. */
  tool: string
  /** Human-reviewable summary; truncated to options.maxStringLength. */
  summary?: string
  /** Exact target identities (blockIds) the action addressed. */
  targets?: string[]
  status: RunActionStatus
  /** Hash of the base model the action was planned against. */
  baseHash?: string
  /** Hash of the resulting model, present only for applied actions. */
  resultHash?: string
  error?: string
}

export interface RunActionEntry extends RunActionRecord {
  sequence: number
  at: number
}

export interface RunCoverage {
  runId: string
  documentId: string
  open: boolean
  startedAt: number
  endedAt?: number
  actions: number
  byStatus: Record<RunActionStatus, number>
  byTool: Record<string, number>
  /** Distinct block identities touched by any action, in first-touch order. */
  targets: string[]
  targetCount: number
  /** Snapshot hash captured when the run began (undefined if not provided). */
  initialHash?: string
  /** Result hash of the most recent applied action (undefined if none applied). */
  latestHash?: string
  /** True when at least one action reported a receipt other than 'applied'. */
  hasFailures: boolean
}

export interface RunActionLogOptions {
  maxEntriesPerRun?: number
  maxRuns?: number
  maxStringLength?: number
  maxTargetsPerEntry?: number
}

interface RunState {
  runId: string
  documentId: string
  initialHash?: string
  open: boolean
  startedAt: number
  endedAt?: number
  entries: RunActionEntry[]
}

export class RunActionLog {
  private runs = new Map<string, RunState>()
  private readonly maxEntriesPerRun: number
  private readonly maxRuns: number
  private readonly maxStringLength: number
  private readonly maxTargetsPerEntry: number

  constructor(options: RunActionLogOptions = {}) {
    this.maxEntriesPerRun = options.maxEntriesPerRun ?? 256
    this.maxRuns = options.maxRuns ?? 64
    this.maxStringLength = options.maxStringLength ?? 512
    this.maxTargetsPerEntry = options.maxTargetsPerEntry ?? 64
  }

  beginRun(runId: string, context: { documentId: string; snapshotHash?: string }): void {
    if (!ID_PATTERN.test(runId)) throw new Error('Invalid run identity')
    if (this.runs.has(runId)) throw new Error('Run is already registered')
    if (!context || typeof context.documentId !== 'string' || !context.documentId || context.documentId.length > 1024) {
      throw new Error('Invalid run document identity')
    }
    if (context.snapshotHash !== undefined && !HASH_PATTERN.test(context.snapshotHash)) {
      throw new Error('Invalid run snapshot hash')
    }
    if (this.runs.size >= this.maxRuns) {
      // Evict the oldest CLOSED run only; never evict live audit state.
      const oldestClosed = Array.from(this.runs.values()).filter(r => !r.open).sort((a, b) => (a.endedAt ?? 0) - (b.endedAt ?? 0))[0]
      if (!oldestClosed) throw new Error('Run action log capacity exceeded; close a run first')
      this.runs.delete(oldestClosed.runId)
    }
    this.runs.set(runId, {
      runId, documentId: context.documentId, initialHash: context.snapshotHash,
      open: true, startedAt: Date.now(), entries: []
    })
  }

  private active(runId: string): RunState {
    const run = this.runs.get(runId)
    if (!run) throw new Error('Unknown run identity')
    if (!run.open) throw new Error('Run is closed')
    return run
  }

  private truncate(value: string): string {
    return value.length > this.maxStringLength ? `${value.slice(0, this.maxStringLength)}…` : value
  }

  /** Record one action with the exact receipt status the applier reported. */
  record(runId: string, record: RunActionRecord): RunActionEntry {
    const run = this.active(runId)
    if (!record || typeof record.tool !== 'string' || !record.tool || record.tool.length > 128) {
      throw new Error('Invalid action tool name')
    }
    if (!['applied', 'rejected', 'stale', 'failed'].includes(record.status)) {
      throw new Error('Invalid action receipt status')
    }
    if (run.entries.length >= this.maxEntriesPerRun) {
      throw new Error('Run action log entry capacity exceeded; close the run')
    }
    const targets = (record.targets ?? []).slice(0, this.maxTargetsPerEntry).map((target) => {
      if (typeof target !== 'string' || !ID_PATTERN.test(target)) throw new Error('Invalid action target identity')
      return target
    })
    for (const [field, hash] of [['baseHash', record.baseHash], ['resultHash', record.resultHash]] as const) {
      if (hash !== undefined && !HASH_PATTERN.test(hash)) throw new Error(`Invalid action ${field}`)
    }
    if (record.status === 'applied' && record.resultHash && record.baseHash && record.resultHash === record.baseHash) {
      throw new Error('Applied actions must change the model hash')
    }
    const entry: RunActionEntry = {
      sequence: run.entries.length + 1,
      at: Date.now(),
      tool: record.tool,
      status: record.status,
      ...(record.summary !== undefined ? { summary: this.truncate(String(record.summary)) } : {}),
      ...(targets.length ? { targets } : {}),
      ...(record.baseHash !== undefined ? { baseHash: record.baseHash } : {}),
      ...(record.resultHash !== undefined ? { resultHash: record.resultHash } : {}),
      ...(record.error !== undefined ? { error: this.truncate(String(record.error)) } : {})
    }
    run.entries.push(entry)
    return structuredClone(entry)
  }

  endRun(runId: string): RunCoverage {
    const run = this.active(runId)
    run.open = false
    run.endedAt = Date.now()
    return this.coverage(runId)
  }

  entries(runId: string): RunActionEntry[] {
    const run = this.runs.get(runId)
    if (!run) throw new Error('Unknown run identity')
    return structuredClone(run.entries)
  }

  /** Structured coverage derived from recorded entries only. */
  coverage(runId: string): RunCoverage {
    const run = this.runs.get(runId)
    if (!run) throw new Error('Unknown run identity')
    const byStatus: Record<RunActionStatus, number> = { applied: 0, rejected: 0, stale: 0, failed: 0 }
    const byTool: Record<string, number> = {}
    const targets: string[] = []
    const seen = new Set<string>()
    let latestHash: string | undefined
    for (const entry of run.entries) {
      byStatus[entry.status]++
      byTool[entry.tool] = (byTool[entry.tool] ?? 0) + 1
      for (const target of entry.targets ?? []) {
        if (!seen.has(target)) { seen.add(target); targets.push(target) }
      }
      if (entry.status === 'applied' && entry.resultHash) latestHash = entry.resultHash
    }
    return {
      runId: run.runId,
      documentId: run.documentId,
      open: run.open,
      startedAt: run.startedAt,
      ...(run.endedAt !== undefined ? { endedAt: run.endedAt } : {}),
      actions: run.entries.length,
      byStatus,
      byTool,
      targets,
      targetCount: targets.length,
      ...(run.initialHash !== undefined ? { initialHash: run.initialHash } : {}),
      ...(latestHash !== undefined ? { latestHash } : {}),
      hasFailures: byStatus.rejected + byStatus.stale + byStatus.failed > 0
    }
  }

  has(runId: string): boolean {
    return this.runs.has(runId)
  }
}
