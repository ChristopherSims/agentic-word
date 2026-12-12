// Live-editor MCP coordinator (main process).
//
// Canonical operations interface over a real, open editor document. Unlike the
// standalone stdio CLI (mcp-server.ts), this coordinator holds no document
// state of its own: the editor is authoritative. Every mutation is
//   1. bound to an attached session (document identity),
//   2. checked against a baseRevision (staleness — user edits invalidate it),
//   3. dispatched through an injected transport, and
//   4. reported successful only after the editor acknowledges the applied
//      revision (no fabricated success).
//
// Parent integration (src/main/index.ts / agent bridge): construct one
// coordinator with a transport that bridges to the editor renderer over IPC,
// forward renderer receipts into resolveReceipt(), and feed client JSON-RPC
// lines through handleMessage().

import { randomUUID } from 'crypto'
import { EditReceipts, type EditReceipt } from './edit-receipts'
import { SafeRegex } from '../shared/safe-regex'
import { mcpVisibleText, mutateMcpDocument } from '../shared/mcp-document'
import {
  LIVE_EDITOR_PROTOCOL_VERSION,
  LIVE_EDITOR_SERVER_INFO,
  LIVE_EDITOR_TOOLS,
  isDocumentId,
  isLiveEditorSnapshot,
  isLiveRevision,
  liveRevisionFor,
  validateLiveEditorArguments,
  type LiveEditorErrorCode,
  type LiveEditorSnapshot,
  type LiveEditorToolError
} from '../shared/live-editor-mcp'

export interface LiveEditorApplyPayload {
  requestId: string
  documentId: string
  sessionId: string
  baseRevision: string
  /** Exact editor HTML the mutation was validated against; lets the editor refuse drifted requests. */
  baseContent: string
  tool: string
  args: Record<string, unknown>
  expiresAt: number
}

/** Injectable bridge to the authoritative editor. Implemented over Electron IPC by the parent. */
export interface LiveEditorTransport {
  /** Current HTML for the document, or null when the editor/document is unavailable or stale. */
  readDocument(documentId: string, timeoutMs: number): Promise<string | null>
  /**
   * Optional canonical read: the exact editor HTML plus the ProseMirror model of the same
   * revision. The parent validates the model with canonicalModelHTML before responding.
   * When absent or malformed, the coordinator falls back to readDocument and reports
   * `canonical: false` — it never claims canonical data the transport did not supply.
   */
  readSnapshot?(documentId: string, timeoutMs: number): Promise<LiveEditorSnapshot | null>
  /** Dispatch a mutation request to the editor; completion arrives via coordinator.resolveReceipt(). */
  sendApply(payload: LiveEditorApplyPayload): void
  /** Notify the editor that a pending request was cancelled (timed out, detached, or shut down). */
  sendCancel(requestId: string): void
}

export interface LiveEditorCoordinatorOptions {
  /** Editor acknowledgment deadline per mutation (default 120000 ms). */
  receiptTimeoutMs?: number
  /** Idle session expiry (default 30 minutes). */
  sessionTtlMs?: number
  /** Maximum concurrent sessions (default 32). */
  maxSessions?: number
  /** Editor read timeout (default 3000 ms). */
  readTimeoutMs?: number
}

interface LiveSession {
  id: string
  documentId: string
  /** Last revision acknowledged by the editor for this session. */
  revision: string
  touchedAt: number
  pending: Set<string>
  mutating: boolean
  generation: number
}

interface JsonRpcRequest {
  jsonrpc: '2.0'
  id?: string | number | null
  method: string
  params?: Record<string, unknown>
}

interface JsonRpcResponse {
  jsonrpc: '2.0'
  id: string | number | null
  result?: unknown
  error?: { code: number; message: string; data?: unknown }
}

class LiveToolError extends Error implements LiveEditorToolError {
  constructor(public code: LiveEditorErrorCode, message: string) {
    super(message)
  }
}

const DEFAULTS = { receiptTimeoutMs: 120000, sessionTtlMs: 30 * 60 * 1000, maxSessions: 32, readTimeoutMs: 3000 }

export class LiveEditorMcpCoordinator {
  private retired = false
  private readonly sessions = new Map<string, LiveSession>()
  private readonly receipts = new EditReceipts()
  private readonly options: Required<LiveEditorCoordinatorOptions>

  constructor(private readonly transport: LiveEditorTransport, options: LiveEditorCoordinatorOptions = {}) {
    this.options = { ...DEFAULTS, ...options }
  }

  /** Parent entry point: forward the renderer's edit receipt IPC here. Returns false for unknown/expired ids. */
  resolveReceipt(requestId: string, receipt: EditReceipt): boolean {
    if (typeof requestId !== 'string' || !receipt || typeof receipt !== 'object') return false
    const sanitized: EditReceipt = {
      status: receipt.status,
      ...(typeof receipt.error === 'string' ? { error: receipt.error.slice(0, 2000) } : {}),
      ...(typeof receipt.affected === 'number' && Number.isInteger(receipt.affected) && receipt.affected >= 0
        ? { affected: Math.min(receipt.affected, 100000) }
        : {}),
      ...(isLiveRevision(receipt.snapshotHash) ? { snapshotHash: receipt.snapshotHash } : {})
    }
    if (sanitized.status === 'applied' && !sanitized.snapshotHash) {
      sanitized.status = 'failed'
      sanitized.error = 'Editor acknowledgment omitted the applied revision'
    }
    return this.receipts.resolve(requestId, sanitized)
  }

  /** Parse one line-delimited JSON-RPC message; returns the serialized response (null for notifications). */
  async handleMessage(line: string): Promise<string | null> {
    if (typeof line !== 'string' || line.length > 2 * 1024 * 1024) {
      return JSON.stringify({ jsonrpc: '2.0', id: null, error: { code: -32600, message: 'Request exceeds size limit' } })
    }
    let req: JsonRpcRequest
    try {
      req = JSON.parse(line.trim())
    } catch {
      return JSON.stringify({ jsonrpc: '2.0', id: null, error: { code: -32700, message: 'Parse error' } })
    }
    if (!req || req.jsonrpc !== '2.0' || typeof req.method !== 'string' ||
        (req.id !== undefined && req.id !== null && typeof req.id !== 'string' && (typeof req.id !== 'number' || !Number.isFinite(req.id))) ||
        (req.params !== undefined && (!req.params || typeof req.params !== 'object' || Array.isArray(req.params)))) {
      return JSON.stringify({ jsonrpc: '2.0', id: null, error: { code: -32600, message: 'Invalid request' } })
    }
    if (req.id === undefined) return null
    const response = await this.handleRequest(req)
    return response ? JSON.stringify(response) : null
  }

  /** Handle a validated JSON-RPC request. Exported for in-process embeddings that skip line framing. */
  async handleRequest(req: JsonRpcRequest): Promise<JsonRpcResponse | null> {
    const id = req.id ?? null
    if (this.retired) return { jsonrpc: '2.0', id, error: { code: -32000, message: 'Live editor session closed' } }
    switch (req.method) {
      case 'initialize':
        return {
          jsonrpc: '2.0', id,
          result: {
            protocolVersion: LIVE_EDITOR_PROTOCOL_VERSION,
            capabilities: { tools: { listChanged: false } },
            serverInfo: { ...LIVE_EDITOR_SERVER_INFO }
          }
        }
      case 'notifications/initialized':
        return null
      case 'ping':
        return { jsonrpc: '2.0', id, result: {} }
      case 'tools/list':
        return { jsonrpc: '2.0', id, result: { tools: [...LIVE_EDITOR_TOOLS] } }
      case 'resources/list':
        return { jsonrpc: '2.0', id, result: { resources: [] } }
      case 'prompts/list':
        return { jsonrpc: '2.0', id, result: { prompts: [] } }
      case 'tools/call': {
        const name = req.params?.name as string
        const args = (req.params?.arguments === undefined ? {} : req.params.arguments) as Record<string, unknown>
        return { jsonrpc: '2.0', id, result: await this.callTool(name, args) }
      }
      default:
        return { jsonrpc: '2.0', id, error: { code: -32601, message: `Method not found: ${req.method}` } }
    }
  }

  /** Cancel a session: pending mutations are rejected and the editor is notified. */
  cancelSession(sessionId: string, reason = 'Session was cancelled'): boolean {
    const session = this.sessions.get(sessionId)
    if (!session) return false
    session.generation++
    // ES5-target configs: avoid downlevel iteration over Set/Map
    session.pending.forEach((requestId) => {
      this.receipts.resolve(requestId, { status: 'rejected', error: reason })
      this.transport.sendCancel(requestId)
    })
    session.pending.clear()
    return true
  }

  /** Cancel every session and forget them all. Call on shutdown. */
  dispose(): void {
    this.retired = true
    const ids: string[] = []
    this.sessions.forEach((_, id) => { ids.push(id) })
    for (const sessionId of ids) {
      this.cancelSession(sessionId, 'Live MCP coordinator shut down')
      this.sessions.delete(sessionId)
    }
  }

  /** Drop idle sessions past the TTL. Returns the number removed. */
  pruneSessions(now = Date.now()): number {
    const expired: string[] = []
    this.sessions.forEach((session, id) => {
      if (now - session.touchedAt > this.options.sessionTtlMs) expired.push(id)
    })
    for (const id of expired) {
      this.cancelSession(id, 'Session expired')
      this.sessions.delete(id)
    }
    return expired.length
  }

  /** Test/diagnostic introspection only. */
  sessionCount(): number {
    return this.sessions.size
  }

  private async callTool(name: string, args: Record<string, unknown>): Promise<unknown> {
    try {
      validateLiveEditorArguments(name, args)
      switch (name) {
        case 'live_document_attach':
          return await this.attach(args.documentId as string)
        case 'live_document_read':
          return await this.read(this.requireSession(args.sessionId))
        case 'live_document_search':
          return await this.search(this.requireSession(args.sessionId), args)
        case 'live_document_mutate':
          return await this.mutate(this.requireSession(args.sessionId), args)
        case 'live_document_detach':
          return this.detach(args.sessionId as string)
        default:
          throw new LiveToolError('invalid_arguments', `Unknown tool: ${name}`)
      }
    } catch (error) {
      const code = error instanceof LiveToolError ? error.code : 'invalid_arguments'
      const message = error instanceof Error ? error.message : 'Unknown error'
      return { isError: true, code, content: [{ type: 'text', text: message }] }
    }
  }

  private requireSession(value: unknown): LiveSession {
    if (typeof value !== 'string') throw new LiveToolError('unknown_session', 'sessionId must be a string')
    const session = this.sessions.get(value)
    if (!session) throw new LiveToolError('unknown_session', 'Unknown or expired session. Attach first.')
    session.touchedAt = Date.now()
    return session
  }

  /**
   * Canonical-aware read: prefer the transport's snapshot (HTML + model of one revision);
   * fall back to plain HTML. Never reports a model the transport did not supply.
   */
  private async snapshot(documentId: string): Promise<{ content: string; model?: Record<string, unknown> } | null> {
    if (this.transport.readSnapshot) {
      const supplied: unknown = await this.transport.readSnapshot(documentId, this.options.readTimeoutMs)
      // Null or malformed snapshots degrade to the HTML-only read below; they are
      // never reported as canonical.
      if (isLiveEditorSnapshot(supplied)) return supplied
    }
    const content = await this.transport.readDocument(documentId, this.options.readTimeoutMs)
    return content === null ? null : { content }
  }

  private async attach(documentId: string): Promise<unknown> {
    if (!isDocumentId(documentId)) throw new LiveToolError('invalid_arguments', 'Invalid documentId')
    this.pruneSessions()
    if (this.sessions.size >= this.options.maxSessions) {
      throw new LiveToolError('editor_unavailable', 'Too many active live MCP sessions')
    }
    const snapshot = await this.snapshot(documentId)
    if (this.retired) throw new LiveToolError('editor_unavailable', 'Live editor session closed')
    if (snapshot === null) {
      throw new LiveToolError('editor_unavailable', 'Editor is unavailable for this document')
    }
    const session: LiveSession = {
      id: randomUUID(),
      documentId,
      revision: liveRevisionFor(snapshot.content),
      touchedAt: Date.now(),
      pending: new Set(), mutating: false, generation: 0
    }
    this.sessions.set(session.id, session)
    return {
      content: [{ type: 'text', text: `Attached to document ${documentId}` }],
      sessionId: session.id,
      documentId,
      revision: session.revision,
      canonical: Boolean(snapshot.model),
      ...(snapshot.model ? { model: snapshot.model } : {})
    }
  }

  private async read(session: LiveSession): Promise<unknown> {
    const baseline = session.revision
    const generation = session.generation
    const canRefresh = !session.mutating
    const snapshot = await this.snapshot(session.documentId)
    if (snapshot === null) throw new LiveToolError('editor_unavailable', 'Editor is unavailable for this document')
    const revision = liveRevisionFor(snapshot.content)
    // A slow read must not supersede a newer acknowledgment or an outstanding edit.
    if (canRefresh && !session.mutating && session.generation === generation && session.revision === baseline) {
      session.revision = revision
    }
    return {
      content: [{ type: 'text', text: snapshot.content || '(empty document)' }],
      documentId: session.documentId,
      revision,
      clean: revision === baseline,
      canonical: Boolean(snapshot.model),
      ...(snapshot.model ? { model: snapshot.model } : {})
    }
  }

  private async search(session: LiveSession, args: Record<string, unknown>): Promise<unknown> {
    const snapshot = await this.snapshot(session.documentId)
    if (snapshot === null) throw new LiveToolError('editor_unavailable', 'Editor is unavailable for this document')
    const html = snapshot.content
    const query = args.query as string
    const contextLines = typeof args.contextLines === 'number' ? Math.min(20, Math.max(0, Math.floor(args.contextLines))) : 2
    const caseSensitive = args.caseSensitive === true
    let regex: SafeRegex
    try {
      regex = new SafeRegex(query, caseSensitive ? '' : 'i')
    } catch {
      regex = new SafeRegex(query.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), caseSensitive ? '' : 'i')
    }
    const lines = mcpVisibleText(html).split('\n')
    const results: Array<{ line: number; match: string; before: string; after: string }> = []
    const MAX_RESULTS = 20
    for (let i = 0; i < lines.length; i++) {
      if (!regex.test(lines[i])) continue
      results.push({
        line: i + 1,
        match: lines[i].trim(),
        before: lines.slice(Math.max(0, i - contextLines), i).join('\n'),
        after: lines.slice(i + 1, i + 1 + contextLines).join('\n')
      })
      if (results.length >= MAX_RESULTS) break
    }
    return {
      content: [{ type: 'text', text: results.length > 0 ? `Found ${results.length} matching line${results.length !== 1 ? 's' : ''}` : 'No matches found' }],
      matchCount: results.length,
      truncated: results.length >= MAX_RESULTS,
      results
    }
  }

  private async mutate(session: LiveSession, args: Record<string, unknown>): Promise<unknown> {
    if (session.mutating) throw new LiveToolError('mutation_in_flight', 'A mutation is already in flight for this session')
    session.mutating = true
    try { return await this.mutateReserved(session, args, session.generation) }
    finally { session.mutating = false }
  }
  private async mutateReserved(session: LiveSession, args: Record<string, unknown>, generation: number): Promise<unknown> {
    const baseRevision = args.baseRevision
    if (!isLiveRevision(baseRevision)) {
      throw new LiveToolError('invalid_revision', 'baseRevision must be the 64-char hex revision from the last acknowledgment')
    }
    const operation = args.operation as { name: string; arguments: Record<string, unknown> }

    // Mutations are serialized per session: a second in-flight mutation would race
    // the revision chain (both would target the same baseRevision).
    if (session.pending.size > 0) {
      throw new LiveToolError('mutation_in_flight', 'A mutation is already in flight for this session. Await its result, then re-read if it succeeded.')
    }
    // Staleness gate 1: the request must build on this session's last acknowledged revision.
    if (baseRevision !== session.revision) {
      throw new LiveToolError('stale_revision', 'Document changed since your last read or edit. Re-read it and retry.')
    }
    const base = await this.snapshot(session.documentId)
    if (this.retired || session.generation !== generation || this.sessions.get(session.id) !== session) throw new LiveToolError('edit_rejected', 'Live edit was cancelled')
    if (base === null) throw new LiveToolError('editor_unavailable', 'Editor is unavailable for this document')
    const baseContent = base.content
    // Staleness gate 2: the live editor must still be at that revision (user edits drift it).
    if (liveRevisionFor(baseContent) !== baseRevision) {
      throw new LiveToolError('stale_revision', 'Document changed since your last read or edit. Re-read it and retry.')
    }
    // Preflight against the fresh snapshot so malformed operations fail before touching the editor.
    try {
      mutateMcpDocument(baseContent, operation.name, operation.arguments)
    } catch (error) {
      throw new LiveToolError('invalid_arguments', (error as Error).message)
    }

    const request = this.receipts.create(this.options.receiptTimeoutMs)
    session.pending.add(request.id)
    try {
    this.transport.sendApply({
      requestId: request.id,
      documentId: session.documentId,
      sessionId: session.id,
      baseRevision,
      baseContent,
      tool: operation.name,
      args: operation.arguments,
      expiresAt: request.expiresAt
    })
      const receipt = await request.result
      if (receipt.status === 'applied' && receipt.snapshotHash) {
        session.revision = receipt.snapshotHash
        session.touchedAt = Date.now()
        return {
          content: [{ type: 'text', text: `Applied ${receipt.affected ?? 0} document changes` }],
          affected: receipt.affected ?? 0,
          revision: receipt.snapshotHash,
          acknowledged: true
        }
      }
      if (receipt.status === 'failed') this.transport.sendCancel(request.id)
      const code: LiveEditorErrorCode =
        receipt.status === 'rejected' ? 'edit_rejected' : receipt.status === 'stale' ? 'stale_revision' : 'edit_failed'
      throw new LiveToolError(code, receipt.error || `Edit ${receipt.status}`)
    } catch (error) {
      if (this.receipts.resolve(request.id, { status: 'failed', error: 'Editor dispatch failed' })) this.transport.sendCancel(request.id)
      throw error
    } finally {
      session.pending.delete(request.id)
    }
  }

  private detach(sessionId: string): unknown {
    if (!this.sessions.has(sessionId)) throw new LiveToolError('unknown_session', 'Unknown or expired session. Attach first.')
    this.cancelSession(sessionId, 'Session detached')
    this.sessions.delete(sessionId)
    return { content: [{ type: 'text', text: 'Session detached' }], detached: true }
  }
}
