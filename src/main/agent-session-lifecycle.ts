/**
 * Agent session lifecycle (updates-2.md §A/§B, R1/R12 follow-up).
 *
 * Owns the retained chat-session map, the never-serialized ephemeral buffer,
 * and the concurrency rules that keep session CRUD/load from racing in-flight
 * runs:
 *
 * - Run references: a chat/multi-agent/orchestration run acquires the session
 *   keys it will write to. Deleting a referenced session removes it from the
 *   retained store immediately and tombstones the key until the last
 *   referencing run releases, so a late `recordTurnToSession` cannot resurrect
 *   or write into a session the user already deleted.
 * - Closed-scope writes: a message arriving with the identity of a run that
 *   already released its reference (or never held one while others do) is
 *   dropped instead of being attributed to a session it no longer owns.
 * - Load races: asynchronous session loads (worker ledger driver) merge by
 *   per-session mutation epochs captured at load start, so a load that
 *   resolves after local mutations never clobbers newer in-memory state.
 * - Retention (R1): when the persistence callback's retention gate says a
 *   document is protected/opted-out, messages land in the separate ephemeral
 *   buffer that no serializer receives.
 *
 * This module is Electron-free and persistence-agnostic: the bridge supplies
 * the retention gate and the persist sink.
 */

export interface SessionMessage {
  role: string
  content: string
}

export interface AgentSessionLike {
  id: string
  documentId: string
  agentName: string
  systemPrompt: string
  messages: SessionMessage[]
  createdAt: number
  updatedAt: number
}

export interface AgentSessionLifecycleOptions<T extends AgentSessionLike> {
  /** False when the document's chat history must stay ephemeral (R1). */
  retentionAllowed: (documentId: string) => boolean
  /** Persist the full retained session list after a retained mutation. */
  persist: (sessions: T[]) => void
}

/** Cap on remembered closed run identities (bounded late-write detection). */
const MAX_CLOSED_RUNS = 512

export class AgentSessionLifecycle<T extends AgentSessionLike> {
  private readonly retentionAllowed: (documentId: string) => boolean
  private readonly persistSink: (sessions: T[]) => void

  private sessions = new Map<string, T>()
  private ephemeral = new Map<string, SessionMessage[]>()
  /** Keys deleted while still referenced; writes stay dropped until drained. */
  private tombstones = new Set<string>()
  /** sessionId -> runIds currently allowed to write to it. */
  private references = new Map<string, Set<string>>()
  /** Per-session mutation stamps for load/merge race safety. */
  private epochs = new Map<string, number>()
  private clock = 0
  /** Recently released run identities; late writes from them are dropped. */
  private closedRuns: string[] = []
  private closedRunSet = new Set<string>()

  constructor(options: AgentSessionLifecycleOptions<T>) {
    this.retentionAllowed = options.retentionAllowed
    this.persistSink = options.persist
  }

  private touch(sessionId: string): void {
    this.epochs.set(sessionId, ++this.clock)
  }

  // ─── Queries ────────────────────────────────────────────────────────────

  get(sessionId: string): T | undefined {
    return this.sessions.get(sessionId)
  }

  has(sessionId: string): boolean {
    return this.sessions.has(sessionId)
  }

  all(): T[] {
    return Array.from(this.sessions.values())
  }

  list(documentId?: string): T[] {
    const all = this.all()
    return documentId ? all.filter((s) => s.documentId === documentId) : all
  }

  /** Document identity for a session key (map first, key prefix fallback). */
  documentIdFor(sessionId: string): string {
    return this.sessions.get(sessionId)?.documentId ?? sessionId.split(':')[0]
  }

  messages(sessionId: string): SessionMessage[] {
    const retained = this.sessions.get(sessionId)?.messages ?? []
    const buffered = this.ephemeral.get(sessionId) ?? []
    return [...retained, ...buffered]
  }

  isReferenced(sessionId: string): boolean {
    return (this.references.get(sessionId)?.size ?? 0) > 0
  }

  isClosing(sessionId: string): boolean {
    return this.tombstones.has(sessionId)
  }

  // ─── Run references ───────────────────────────────────────────────────────

  /** Bind a run to the session it may write to for its whole lifetime. */
  acquire(runId: string, sessionId: string): void {
    if (!sessionId) return
    const refs = this.references.get(sessionId) ?? new Set<string>()
    refs.add(runId)
    this.references.set(sessionId, refs)
  }

  /**
   * Release a run's reference. When the last reference on a tombstoned
   * session drains, the tombstone lifts and the key may be created again.
   */
  release(runId: string, sessionId: string): void {
    if (!sessionId) return
    const refs = this.references.get(sessionId)
    if (refs?.delete(runId) && refs.size === 0) {
      this.references.delete(sessionId)
      this.tombstones.delete(sessionId)
    }
    this.rememberClosedRun(runId)
  }

  private rememberClosedRun(runId: string): void {
    if (!runId || this.closedRunSet.has(runId)) return
    this.closedRunSet.add(runId)
    this.closedRuns.push(runId)
    if (this.closedRuns.length > MAX_CLOSED_RUNS) {
      const evicted = this.closedRuns.splice(0, this.closedRuns.length - MAX_CLOSED_RUNS)
      for (const id of evicted) this.closedRunSet.delete(id)
    }
  }

  // ─── CRUD ───────────────────────────────────────────────────────────────

  /**
   * Get or create `documentId:agentName`. Returns null while the key is
   * tombstoned (deleted with references still draining) so callers receive a
   * detached placeholder instead of resurrecting a deleted session.
   */
  getOrCreate(documentId: string, agentName: string, make: () => T): { session: T; created: boolean } | null {
    const key = `${documentId}:${agentName}`
    if (this.tombstones.has(key)) return null
    const existing = this.sessions.get(key)
    if (existing) {
      existing.updatedAt = Date.now()
      return { session: existing, created: false }
    }
    const session = make()
    this.sessions.set(key, session)
    this.touch(key)
    this.persist()
    return { session, created: true }
  }

  /**
   * Create the session only when absent — never adopt it as a projection key,
   * never resurrect a tombstoned key. Returns false when creation was refused.
   */
  ensure(sessionId: string, make: () => T): boolean {
    if (this.sessions.has(sessionId)) return true
    if (this.tombstones.has(sessionId)) return false
    this.sessions.set(sessionId, make())
    this.touch(sessionId)
    this.persist()
    return true
  }

  /**
   * Append a message. `runId` is the writing run when inside a run scope;
   * messages from runs whose reference was released (or that never held one
   * while others do), and all writes to tombstoned keys, are dropped.
   */
  addMessage(sessionId: string, role: string, content: string, runId?: string): boolean {
    if (this.tombstones.has(sessionId)) return false
    if (runId) {
      if (this.closedRunSet.has(runId)) return false
      const refs = this.references.get(sessionId)
      if (refs && refs.size > 0 && !refs.has(runId)) return false
    }
    if (!this.retentionAllowed(this.documentIdFor(sessionId))) {
      const buffer = this.ephemeral.get(sessionId) ?? []
      buffer.push({ role, content })
      this.ephemeral.set(sessionId, buffer)
      return true
    }
    const session = this.sessions.get(sessionId)
    if (!session) return false
    session.messages.push({ role, content })
    session.updatedAt = Date.now()
    this.touch(sessionId)
    this.persist()
    return true
  }

  /** Empty both the retained messages and the ephemeral buffer. */
  clear(sessionId: string): void {
    this.ephemeral.delete(sessionId)
    const session = this.sessions.get(sessionId)
    if (session) {
      session.messages = []
      session.updatedAt = Date.now()
      this.touch(sessionId)
      this.persist()
    }
  }

  /**
   * Delete a session. A referenced session is removed from the store
   * immediately and tombstoned until its last referencing run releases, so
   * in-flight runs neither resurrect it nor write into a same-named
   * replacement. Returns true when the key existed (or was closing).
   */
  delete(sessionId: string): boolean {
    const existed = this.sessions.delete(sessionId) || this.tombstones.has(sessionId)
    this.ephemeral.delete(sessionId)
    this.touch(sessionId)
    if (this.isReferenced(sessionId)) this.tombstones.add(sessionId)
    else this.tombstones.delete(sessionId)
    if (existed) this.persist()
    return existed
  }

  // ─── Load / persistence race safety ───────────────────────────────────────

  /** Capture the mutation stamp before an asynchronous load starts. */
  beginLoad(): number {
    return this.clock
  }

  /**
   * Synchronous initial load (startup, before concurrency exists). Replaces
   * the whole store and stamps every entry so later merges see them.
   */
  replaceAll(sessions: T[]): void {
    this.sessions.clear()
    this.ephemeral.clear()
    for (const session of sessions) {
      this.sessions.set(session.id, session)
      this.touch(session.id)
    }
  }

  /**
   * Merge an asynchronously loaded snapshot. Sessions mutated locally since
   * `since` (captured by beginLoad) keep their in-memory version; tombstoned
   * keys are never resurrected by the load.
   */
  applyLoaded(loaded: T[], since: number): void {
    for (const session of loaded) {
      if (this.tombstones.has(session.id)) continue
      if ((this.epochs.get(session.id) ?? 0) > since) continue
      this.sessions.set(session.id, session)
      this.touch(session.id)
    }
  }

  // ─── Document-scoped purges ───────────────────────────────────────────────

  /** Drop retained+ephemeral messages matching `filter` for one document. */
  purgeMessages(documentId: string, filter: (content: string) => boolean): number {
    let removed = 0
    let changed = false
    for (const session of Array.from(this.sessions.values())) {
      if (session.documentId !== documentId) continue
      const before = session.messages.length
      session.messages = session.messages.filter((m) => filter(m.content))
      removed += before - session.messages.length
      if (session.messages.length !== before) {
        session.updatedAt = Date.now()
        this.touch(session.id)
        changed = true
      }
    }
    for (const [sessionId, buffer] of Array.from(this.ephemeral)) {
      if (this.documentIdFor(sessionId) !== documentId) continue
      const kept = buffer.filter((m) => filter(m.content))
      removed += buffer.length - kept.length
      if (kept.length !== buffer.length) this.ephemeral.set(sessionId, kept)
    }
    if (changed) this.persist()
    return removed
  }

  /** Remove every message for a document (clear/revoke), both buffers. */
  clearMessagesForDocument(documentId: string): number {
    let changed = false
    let removed = 0
    for (const session of Array.from(this.sessions.values())) {
      if (session.documentId === documentId && session.messages.length > 0) {
        removed += session.messages.length
        session.messages = []
        session.updatedAt = Date.now()
        this.touch(session.id)
        changed = true
      }
    }
    for (const sessionId of Array.from(this.ephemeral.keys())) {
      if (this.documentIdFor(sessionId) === documentId) {
        removed += this.ephemeral.get(sessionId)?.length ?? 0
        this.ephemeral.delete(sessionId)
      }
    }
    if (changed) this.persist()
    return removed
  }

  private persist(): void {
    this.persistSink(this.all())
  }
}
