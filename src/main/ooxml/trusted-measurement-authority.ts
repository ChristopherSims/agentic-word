import { createHash } from 'crypto'

const hash = (value: string | Buffer): string => createHash('sha256').update(value).digest('hex')
const DIGEST = /^[a-f0-9]{64}$/

export interface MeasurementIdentity {
  documentId: string
  revision: string
  sourceHash: string
  geometryHash: string
}

export interface TrustedMeasurementInput extends MeasurementIdentity {
  model: Record<string, unknown>
  sourceBytes: Buffer
  query: Record<string, unknown>
}

export interface TrustedMeasurementReceipt<T extends object> extends MeasurementIdentity {
  queryHash: string
  payloadHash: string
  payload: T
}

/** Main-only producer and revision reader. Neither dependency is an IPC payload. */
export interface TrustedMeasurementDependencies<T extends object> {
  produce: (input: TrustedMeasurementInput, signal: AbortSignal) => Promise<T>
  readIdentity: (documentId: string) => Promise<MeasurementIdentity | null>
  timeoutMs?: number
}

function jsonCopy<T>(value: T, maxBytes: number): T {
  const encoded = JSON.stringify(value, (_key, entry: unknown) => {
    if (entry === undefined || typeof entry === 'function' || typeof entry === 'symbol' ||
        (typeof entry === 'number' && !Number.isFinite(entry))) {
      throw new Error('Trusted measurement requires exact finite JSON')
    }
    return entry
  })
  if (!encoded || Buffer.byteLength(encoded) > maxBytes) throw new Error('Trusted measurement JSON budget exceeded')
  const copy = JSON.parse(encoded) as T
  const visit = (item: unknown, depth: number): void => {
    if (depth > 64) throw new Error('Trusted measurement JSON depth exceeded')
    if (item && typeof item === 'object') {
      Object.values(item).forEach(child => visit(child, depth + 1))
      Object.freeze(item)
    }
  }
  visit(copy, 0)
  return copy
}

function validIdentity(value: MeasurementIdentity): boolean {
  return typeof value.documentId === 'string' && value.documentId.length > 0 && value.documentId.length <= 256 &&
    [value.revision, value.sourceHash, value.geometryHash].every(item => typeof item === 'string' && DIGEST.test(item))
}

function sameIdentity(a: MeasurementIdentity | null, b: MeasurementIdentity): boolean {
  return a !== null && a.documentId === b.documentId && a.revision === b.revision &&
    a.sourceHash === b.sourceHash && a.geometryHash === b.geometryHash
}

/**
 * Keeps browser measurement outside workspace IPC authority. Callers must
 * supply a main-owned isolated producer; this class seals its output only
 * while the selected main-owned revision and source still match.
 *
 * No cached counts, renderer-provided receipts or post-accept model repairs.
 * An aborted producer must dispose its own isolated measurement window.
 */
export class TrustedMeasurementAuthority<T extends object> {
  constructor(private readonly dependencies: TrustedMeasurementDependencies<T>) {
    const timeout = dependencies.timeoutMs ?? 30000
    if (!Number.isInteger(timeout) || timeout < 1 || timeout > 60000) throw new Error('Invalid trusted measurement timeout')
  }

  async measure(input: TrustedMeasurementInput, signal?: AbortSignal): Promise<TrustedMeasurementReceipt<T>> {
    signal?.throwIfAborted()
    if (!validIdentity(input) || !Buffer.isBuffer(input.sourceBytes) || input.sourceBytes.length > 64 * 1024 * 1024 ||
        hash(input.sourceBytes) !== input.sourceHash || hash(JSON.stringify(input.model)) !== input.revision) {
      throw new Error('Invalid trusted measurement source/revision binding')
    }
    const identity: MeasurementIdentity = {
      documentId: input.documentId, revision: input.revision,
      sourceHash: input.sourceHash, geometryHash: input.geometryHash
    }
    const owned: TrustedMeasurementInput = {
      ...identity, model: jsonCopy(input.model, 16 * 1024 * 1024),
      sourceBytes: Buffer.from(input.sourceBytes), query: jsonCopy(input.query, 64 * 1024)
    }
    if (!sameIdentity(await this.dependencies.readIdentity(identity.documentId), identity)) {
      throw new Error('Trusted measurement snapshot is stale')
    }
    signal?.throwIfAborted()
    const controller = new AbortController()
    const abort = (): void => controller.abort(signal?.reason)
    signal?.addEventListener('abort', abort, { once: true })
    let timer: ReturnType<typeof setTimeout> | undefined
    let onAbort: (() => void) | undefined
    const stopped = new Promise<never>((_resolve, reject) => {
      onAbort = () => reject(controller.signal.reason ?? new Error('Trusted measurement aborted'))
      controller.signal.addEventListener('abort', onAbort, { once: true })
      timer = setTimeout(() => controller.abort(new Error('Trusted measurement timed out')), this.dependencies.timeoutMs ?? 30000)
    })
    try {
      const measured = await Promise.race([this.dependencies.produce(owned, controller.signal), stopped])
      controller.signal.throwIfAborted()
      if (hash(owned.sourceBytes) !== identity.sourceHash ||
          !sameIdentity(await this.dependencies.readIdentity(identity.documentId), identity)) {
        throw new Error('Trusted measurement inputs changed during measurement')
      }
      signal?.throwIfAborted()
      const payload = jsonCopy(measured, 4 * 1024 * 1024)
      if (!payload || typeof payload !== 'object' || Array.isArray(payload)) throw new Error('Invalid trusted measurement payload')
      return Object.freeze({
        ...identity, queryHash: hash(JSON.stringify(owned.query)),
        payloadHash: hash(JSON.stringify(payload)), payload
      })
    } finally {
      if (timer) clearTimeout(timer)
      if (onAbort) controller.signal.removeEventListener('abort', onAbort)
      signal?.removeEventListener('abort', abort)
      controller.abort(new Error('Trusted measurement finished'))
    }
  }
}
