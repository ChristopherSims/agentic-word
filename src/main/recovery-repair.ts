import { execSync } from 'child_process'
import { createHash } from 'crypto'
import { existsSync, lstatSync, readFileSync, readdirSync } from 'fs'
import { copyFile, mkdir, open, readFile, unlink } from 'fs/promises'
import { basename, join } from 'path'
import { atomicWriteFile } from './atomic-file'
import { inspectTransactionLog } from './recovery-log'
import { validateRecoveryDocuments } from './recovery-journal'
import type {
  RecoveryDiagnosis,
  RecoveryFileIdentity,
  RecoveryRepairAction,
  RecoveryRepairResult,
} from '../shared/document-recovery'

const CHECKPOINT_LIMIT = 24 * 1024 * 1024
const LOG_LIMIT = 64 * 1024 * 1024
const LOCK_LIMIT = 1024 * 1024
const QUARANTINE = 'recovery-quarantine'
const checkpointName = (slot: 0 | 1) => `document-recovery-${slot}.json`
const LOG_NAME = 'document-recovery.transactions'
const LOCK_NAME = `${LOG_NAME}.lock`
const REPAIR_LOCK_NAME = 'document-recovery.repair.lock'

const limitFor = (path: string): number =>
  path.endsWith('.json') ? CHECKPOINT_LIMIT : path.endsWith('.lock') ? LOCK_LIMIT : LOG_LIMIT

/** Bounded identity: refuses non-regular files, symlinks and anything over its class limit. */
function identityOf(path: string): RecoveryFileIdentity | undefined {
  if (!existsSync(path)) return undefined
  const stat = lstatSync(path)
  if (!stat.isFile() || stat.isSymbolicLink() || stat.size > limitFor(path)) return undefined
  const raw = readFileSync(path)
  return { path, size: raw.byteLength, sha256: createHash('sha256').update(raw).digest('hex') }
}

function sameIdentity(a: RecoveryFileIdentity, b: RecoveryFileIdentity | undefined): boolean {
  return !!b && a.path === b.path && a.size === b.size && a.sha256 === b.sha256
}

const IDENTITY_PATTERN = /^[0-9a-f]{64}$/
function isIdentity(value: unknown, path: string): value is RecoveryFileIdentity {
  const identity = value as RecoveryFileIdentity
  return !!identity && identity.path === path &&
    Number.isSafeInteger(identity.size) && identity.size >= 0 &&
    typeof identity.sha256 === 'string' && IDENTITY_PATTERN.test(identity.sha256) &&
    Object.keys(identity).every(key => ['path', 'size', 'sha256'].includes(key))
}

/** Runtime validation of the action envelope; IPC payloads are untrusted. */
function validateAction(action: RecoveryRepairAction): string | undefined {
  if (!action || typeof action !== 'object') return 'Malformed repair action'
  if (action.authorize !== true) return 'Repair requires explicit authorization'
  if (!['truncate-log', 'discard-checkpoint', 'remove-lock', 'quarantine-all'].includes(action.kind)) return 'Unknown repair action'
  if (action.kind === 'discard-checkpoint' && action.slot !== 0 && action.slot !== 1) return 'Invalid checkpoint slot'
  return undefined
}

function inspectCheckpoint(path: string): { status: 'valid' | 'damaged' | 'unsupported' | 'missing' | 'unsafe'; identity?: RecoveryFileIdentity; sequence?: number } {
  if (!existsSync(path)) return { status: 'missing' }
  const identity = identityOf(path)
  if (!identity) return { status: 'unsafe' }
  try {
    const record = JSON.parse(readFileSync(path).toString('utf8'))
    if (![1, 2].includes(record.version)) return { status: 'unsupported', identity }
    if (!Number.isSafeInteger(record.sequence) || record.sequence < 0 ||
        typeof record.checksum !== 'string' || createHash('sha256').update(JSON.stringify(record.documents)).digest('hex') !== record.checksum) {
      return { status: 'damaged', identity }
    }
    // Schema-aware: the document set must survive the same canonical validation the loader applies.
    validateRecoveryDocuments(record.documents)
    return { status: 'valid', identity, sequence: record.sequence }
  } catch {
    return { status: 'damaged', identity }
  }
}

/** Best-effort process start time in ms epoch; undefined when it cannot be determined. */
function processStartTime(pid: number): number | undefined {
  try {
    if (process.platform === 'win32') {
      const out = execSync(`wmic process where processid=${pid} get CreationDate /format:list`, { timeout: 5000, stdio: ['ignore', 'pipe', 'ignore'] }).toString()
      const match = /CreationDate=(\d{4})(\d{2})(\d{2})(\d{2})(\d{2})(\d{2})\.\d+([+-]\d{3})/.exec(out)
      if (!match) return undefined
      const [, year, month, day, hour, minute, second, offset] = match
      return Date.UTC(+year, +month - 1, +day, +hour, +minute, +second) - Number(offset) * 60_000
    }
    const stat = readFileSync(`/proc/${pid}/stat`, 'utf8')
    const ticks = Number(stat.slice(stat.lastIndexOf(')') + 2).split(' ')[19])
    const btime = Number(/^btime (\d+)$/m.exec(readFileSync('/proc/stat', 'utf8'))?.[1])
    if (!Number.isFinite(ticks) || !Number.isFinite(btime)) return undefined
    return (btime + ticks / 100) * 1000
  } catch {
    return undefined
  }
}

/** A lock may only be removed when its owner is identified and verifiably dead. */
function lockOwnerState(metadata: unknown): { state: 'dead' | 'alive' | 'reused' | 'unknown'; reason: string } {
  const owner = metadata as { pid?: unknown; startedAt?: unknown }
  if (!owner || !Number.isSafeInteger(owner.pid) || (owner.pid as number) <= 0 ||
      !Number.isSafeInteger(owner.startedAt) || (owner.startedAt as number) > Date.now()) {
    return { state: 'unknown', reason: 'Lock owner metadata is missing or invalid; an unknown lock is never removed' }
  }
  const pid = owner.pid as number
  try {
    process.kill(pid, 0)
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ESRCH') return { state: 'dead', reason: '' }
    return { state: 'alive', reason: `Lock owner process ${pid} exists but cannot be signalled; treat it as live` }
  }
  // The PID is live: either the original writer or an innocent process that reused it.
  const started = processStartTime(pid)
  if (started !== undefined && started > (owner.startedAt as number) + 5000) {
    return { state: 'reused', reason: `Lock owner pid ${pid} was reused by a process started after the lock was written; the lock is still not removed automatically` }
  }
  return { state: 'alive', reason: `Lock owner process ${pid} appears to be live; the lock is never stolen` }
}

/** Read-only structural diagnosis of a recovery directory. Never modifies any bytes. */
export function inspectRecovery(directory: string): RecoveryDiagnosis {
  const checkpoints = ([0, 1] as const).map(slot => {
    const path = join(directory, checkpointName(slot))
    return { slot, path, ...inspectCheckpoint(path) }
  })
  const logPath = join(directory, LOG_NAME)
  const log = { path: logPath, ...inspectTransactionLog(logPath) }
  const writerPath = join(directory, LOCK_NAME)
  const lockPath = existsSync(writerPath) ? writerPath : join(directory, REPAIR_LOCK_NAME)
  let lock: RecoveryDiagnosis['lock']
  const lockIdentity = identityOf(lockPath)
  if (lockIdentity) {
    let metadata: { pid?: number; startedAt?: number } | undefined
    try {
      const parsed = JSON.parse(readFileSync(lockPath, 'utf8'))
      if (parsed && (typeof parsed.pid === 'number' || typeof parsed.startedAt === 'number')) {
        metadata = { ...(typeof parsed.pid === 'number' ? { pid: parsed.pid } : {}), ...(typeof parsed.startedAt === 'number' ? { startedAt: parsed.startedAt } : {}) }
      }
    } catch { /* Unknown lock content is reported without metadata and never auto-removed. */ }
    lock = { path: lockPath, identity: lockIdentity, ...(metadata ? { metadata } : {}) }
  }
  let orphanTemporaries: string[] = []
  try {
    orphanTemporaries = readdirSync(directory)
      .filter(name => /\.[0-9a-f-]{36}\.tmp$/i.test(name))
      .map(name => join(directory, name))
  } catch { /* Directory may not exist yet. */ }
  const present = checkpoints.filter(cp => cp.status !== 'missing')
  let state: RecoveryDiagnosis['state'] = 'empty'
  let warning: string | undefined
  if (checkpoints.some(cp => cp.status === 'unsafe') || log.status === 'unsafe') {
    state = 'unsafe'
    warning = 'Recovery files are not regular safe files. Nothing will be modified automatically.'
  } else if (present.some(cp => cp.status === 'unsupported')) {
    state = 'unsupported-checkpoint'
    warning = 'A recovery checkpoint uses a newer or unknown format. It is preserved; only explicit authorized repair may quarantine it.'
  } else if (log.status === 'damaged') {
    state = 'damaged-log'
    warning = `Recovery transaction log is damaged after ${log.validFrames} complete frame(s). The valid prefix is retained; original bytes are never overwritten without quarantine.`
  } else if (present.length && present.every(cp => cp.status === 'damaged')) {
    state = 'damaged-checkpoint'
    warning = 'All recovery checkpoints are unreadable. They are preserved; explicit authorized repair can quarantine them.'
  } else if (present.some(cp => cp.status === 'damaged')) {
    state = 'healthy'
    warning = 'One recovery checkpoint was damaged; the usable copy remains available.'
  } else if (present.length || log.status === 'valid') {
    state = lock ? 'stale-lock' : 'healthy'
    if (lock) warning = 'A recovery writer lock exists. It is never stolen automatically; remove it only through authorized repair after confirming no writer is active.'
  } else if (lock) {
    state = 'stale-lock'
    warning = 'A recovery writer lock exists. It is never stolen automatically; remove it only through authorized repair after confirming no writer is active.'
  }
  return { state, checkpoints, log, ...(lock ? { lock } : {}), orphanTemporaries, ...(warning ? { warning } : {}) }
}

/** Copy original bytes into one quarantine session directory and verify the copy before any change. */
async function quarantine(session: string, source: string): Promise<void> {
  const copy = join(session, basename(source))
  await copyFile(source, copy)
  const original = identityOf(source)
  const copied = identityOf(copy)
  if (!original || !copied || original.sha256 !== copied.sha256 || original.size !== copied.size) {
    throw new Error('Quarantine copy could not be verified; original bytes were left untouched')
  }
  const handle = await open(copy, 'r+')
  try { await handle.sync() } finally { await handle.close() }
}

async function quarantineSession(directory: string): Promise<string> {
  const session = join(directory, QUARANTINE, `${new Date().toISOString().replace(/[:.]/g, '-')}-${Math.random().toString(36).slice(2, 10)}`)
  await mkdir(session, { recursive: true })
  return session
}

function refuse(action: RecoveryRepairAction['kind'], reason: string): RecoveryRepairResult {
  return { action, applied: false, reason }
}

type Release = () => Promise<void>

/** Exclusive lock file ('wx') with fsynced metadata; release deletes only the file we created. */
async function acquireExclusive(path: string): Promise<Release | undefined> {
  let handle
  try {
    handle = await open(path, 'wx', 0o600)
  } catch {
    return undefined
  }
  try {
    await handle.writeFile(JSON.stringify({ pid: process.pid, startedAt: Date.now() }))
    await handle.sync()
  } finally {
    await handle.close()
  }
  return async () => { await unlink(path).catch(() => {}) }
}

/**
 * Copy-then-recheck: quarantine the original, then confirm the original still
 * matches the authorized identity immediately before altering it.
 */
async function quarantineAndRecheck(directory: string, path: string, expected: RecoveryFileIdentity): Promise<string> {
  const location = await quarantineSession(directory)
  await quarantine(location, path)
  if (!sameIdentity(expected, identityOf(path))) {
    throw new Error('File changed after quarantine; original bytes were left untouched')
  }
  return location
}

/**
 * Apply one explicitly authorized repair action. The caller must supply the exact
 * on-disk identity from a prior `inspectRecovery` (compare-and-swap): if the file
 * changed since inspection, nothing is written. Original bytes are quarantined,
 * hash-verified and re-checked immediately before alteration. Mutations run under
 * an exclusive repair lock; log mutations additionally hold the writer lock so no
 * concurrent append can interleave. Locks are never stolen: `remove-lock` requires
 * the lock's exact identity and a verifiably dead, identified owner process.
 */
export async function repairRecovery(directory: string, action: RecoveryRepairAction): Promise<RecoveryRepairResult> {
  const invalid = validateAction(action)
  if (invalid) return refuse(action?.kind as RecoveryRepairAction['kind'], invalid)
  const repairLockPath = join(directory, REPAIR_LOCK_NAME)
  if (action.kind === 'remove-lock' && action.expected?.path === repairLockPath) {
    // A crash can leave the publication/repair lease itself behind. Do not
    // steal it: exclude log writers, require a dead owner and preserve bytes.
    const releaseWriter = await acquireExclusive(join(directory, LOCK_NAME))
    if (!releaseWriter) return refuse(action.kind, 'A writer lock exists; repair that lock first')
    try {
      if (!isIdentity(action.expected, repairLockPath) || !sameIdentity(action.expected, identityOf(repairLockPath))) return refuse(action.kind, 'Repair lock changed since inspection')
      let metadata: unknown
      try { metadata = JSON.parse((await readFile(repairLockPath)).toString('utf8')) } catch { return refuse(action.kind, 'Unknown repair lock cannot be removed') }
      const owner = lockOwnerState(metadata)
      if (owner.state !== 'dead') return refuse(action.kind, owner.reason)
      const location = await quarantineAndRecheck(directory, repairLockPath, action.expected)
      await unlink(repairLockPath)
      return { action: action.kind, applied: true, quarantine: location }
    } catch (error) {
      return refuse(action.kind, error instanceof Error ? error.message : String(error))
    } finally { await releaseWriter() }
  }
  const releaseRepair = await acquireExclusive(repairLockPath)
  if (!releaseRepair) return refuse(action.kind, 'Another recovery repair is already in progress')
  try {
    if (action.kind === 'remove-lock') {
      const path = join(directory, LOCK_NAME)
      if (!isIdentity(action.expected, path)) return refuse(action.kind, 'Malformed lock identity; supply the exact inspected identity')
      if (!existsSync(path)) return refuse(action.kind, 'No writer lock exists')
      if (!sameIdentity(action.expected, identityOf(path))) {
        return refuse(action.kind, 'Lock changed since inspection; re-diagnose and re-authorize before removing it')
      }
      let metadata: unknown
      try {
        metadata = JSON.parse((await readFile(path)).toString('utf8'))
      } catch {
        return refuse(action.kind, 'Lock content is unreadable; an unknown lock is never removed')
      }
      const owner = lockOwnerState(metadata)
      if (owner.state !== 'dead') return refuse(action.kind, owner.reason)
      const location = await quarantineAndRecheck(directory, path, action.expected)
      await unlink(path)
      return { action: action.kind, applied: true, quarantine: location }
    }

    if (action.kind === 'discard-checkpoint') {
      const path = join(directory, checkpointName(action.slot))
      if (!isIdentity(action.expected, path)) return refuse(action.kind, 'Malformed checkpoint identity; supply the exact inspected identity')
      if (!existsSync(path)) return refuse(action.kind, 'Checkpoint does not exist')
      if (!sameIdentity(action.expected, identityOf(path))) {
        return refuse(action.kind, 'Checkpoint changed since inspection; re-diagnose and re-authorize before discarding it')
      }
      const status = inspectCheckpoint(path).status
      if (status === 'valid') return refuse(action.kind, 'Checkpoint is valid; only damaged or unsupported checkpoints may be discarded')
      if (status === 'unsafe') return refuse(action.kind, 'Checkpoint is not a safe regular file; handle it manually')
      const location = await quarantineAndRecheck(directory, path, action.expected)
      await unlink(path)
      return { action: action.kind, applied: true, quarantine: location }
    }

    if (action.kind === 'truncate-log') {
      const path = join(directory, LOG_NAME)
      if (!isIdentity(action.expected, path)) return refuse(action.kind, 'Malformed log identity; supply the exact inspected identity')
      const inspection = inspectTransactionLog(path)
      if (inspection.status === 'missing') return refuse(action.kind, 'Transaction log does not exist')
      if (inspection.status === 'unsafe') return refuse(action.kind, 'Transaction log is not a safe regular file; handle it manually')
      if (inspection.status === 'valid') return refuse(action.kind, 'Transaction log is complete; there is no damaged tail to truncate')
      if (!sameIdentity(action.expected, inspection.identity)) {
        return refuse(action.kind, 'Transaction log changed since inspection; re-diagnose and re-authorize before truncating it')
      }
      // Exclude concurrent publishers for the whole copy-verify-rewrite window.
      const releaseWriter = await acquireExclusive(join(directory, LOCK_NAME))
      if (!releaseWriter) {
        return refuse(action.kind, 'A writer lock exists; verify its owner is dead and remove it through authorized remove-lock first')
      }
      try {
        // Re-verify under the writer lock: no append could have interleaved since.
        if (!sameIdentity(action.expected, identityOf(path))) {
          return refuse(action.kind, 'Transaction log changed before the writer lock was acquired; re-diagnose and re-authorize')
        }
        const location = await quarantineAndRecheck(directory, path, action.expected)
        const raw = await readFile(path)
        const prefix = raw.subarray(0, inspection.retainedBytes)
        if (prefix.byteLength === 0) {
          // No valid frames survive; preserve everything in quarantine and remove the log.
          await unlink(path)
        } else {
          await atomicWriteFile(path, prefix)
        }
        return { action: action.kind, applied: true, quarantine: location }
      } finally {
        await releaseWriter()
      }
    }

    // quarantine-all: the caller must name the exact inspected identity of every
    // recovery file currently present; any addition, removal or change refuses.
    const targets = [join(directory, checkpointName(0)), join(directory, checkpointName(1)), join(directory, LOG_NAME), join(directory, LOCK_NAME)]
    const supplied = action.expected
    if (!Array.isArray(supplied) || !supplied.length || supplied.length > targets.length ||
        new Set(supplied.map(identity => identity?.path)).size !== supplied.length ||
        !supplied.every(identity => isIdentity(identity, identity?.path) && targets.includes(identity.path))) {
      return refuse(action.kind, 'quarantine-all requires the exact inspected identity of every present recovery file')
    }
    const present = targets.filter(path => existsSync(path))
    if (!present.length) return refuse(action.kind, 'No recovery files exist to quarantine')
    if (present.length !== supplied.length || !present.every(path => supplied.some(identity => identity.path === path && sameIdentity(identity, identityOf(path))))) {
      return refuse(action.kind, 'Recovery files changed since inspection; re-diagnose and re-authorize before quarantining everything')
    }
    // Exclude concurrent publishers. If a writer lock is itself a quarantine
    // target it already blocks other writers; do not steal or replace it.
    const lockPath = join(directory, LOCK_NAME)
    if (present.includes(lockPath)) {
      let metadata: unknown
      try { metadata = JSON.parse((await readFile(lockPath)).toString('utf8')) } catch { return refuse(action.kind, 'An unknown writer lock cannot be quarantined automatically') }
      const owner = lockOwnerState(metadata)
      if (owner.state !== 'dead') return refuse(action.kind, owner.reason)
    }
    let releaseWriter: Release | undefined
    if (!present.includes(lockPath)) {
      releaseWriter = await acquireExclusive(lockPath)
      if (!releaseWriter) {
        return refuse(action.kind, 'A writer lock appeared since inspection; re-diagnose and include its exact identity')
      }
    }
    try {
      const location = await quarantineSession(directory)
      for (const source of present) await quarantine(location, source)
      for (const source of present) {
        const expected = supplied.find(identity => identity.path === source)!
        if (!sameIdentity(expected, identityOf(source))) {
          return refuse(action.kind, 'A recovery file changed after quarantine; original bytes were left untouched')
        }
      }
      for (const source of present) await unlink(source)
      return { action: action.kind, applied: true, quarantine: location }
    } finally {
      await releaseWriter?.()
    }
  } catch (error) {
    return refuse(action.kind, error instanceof Error ? error.message : String(error))
  } finally {
    await releaseRepair()
  }
}
