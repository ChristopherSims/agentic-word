// Live-editor MCP — shared contract (no Electron or Node dependencies).
// Identity model: every live operation is scoped to a documentId, carried by an
// attach-bound sessionId, and ordered by a revision (sha256 of the exact HTML
// snapshot the editor last acknowledged). A mutation is only well-formed when
// its baseRevision matches the session's last acknowledged revision; the main
// coordinator re-verifies that against a fresh editor read before dispatch.

import { hashDocumentContent } from './document-hash'
import { validateToolArguments } from './tool-validation'

export const LIVE_EDITOR_PROTOCOL_VERSION = '2024-11-05'
export const LIVE_EDITOR_SERVER_INFO = { name: 'agentic-word-live-mcp', version: '0.1.0' } as const

/** A live revision is the lowercase sha256 hex of an exact editor HTML snapshot. */
export const isLiveRevision = (value: unknown): value is string =>
  typeof value === 'string' && /^[a-f0-9]{64}$/.test(value)

export const liveRevisionFor = (html: string): string => hashDocumentContent(html)

export const isDocumentId = (value: unknown): value is string =>
  typeof value === 'string' && value.length >= 1 && value.length <= 512

/** Mutation operations a live session may request; the editor applies them authoritatively. */
export const LIVE_MUTATION_TOOLS = [
  'document_replace',
  'document_insert',
  'document_insert_after_element',
  'document_insert_multiple_locations',
  'document_find_and_format',
  'document_batch_replace',
  'document_create_list',
  'document_format',
  'document_delete'
] as const
export type LiveMutationTool = (typeof LIVE_MUTATION_TOOLS)[number]
export const isLiveMutationTool = (value: unknown): value is LiveMutationTool =>
  typeof value === 'string' && (LIVE_MUTATION_TOOLS as readonly string[]).includes(value)

const sessionIdProperty = { type: 'string', description: 'Session returned by live_document_attach' }

export const LIVE_EDITOR_TOOLS = [
  {
    name: 'live_document_attach',
    description:
      'Attach an MCP session to a live editor document. Returns a sessionId and the current revision. ' +
      'All later operations are bound to this session and document.',
    inputSchema: {
      type: 'object',
      properties: {
        documentId: { type: 'string', description: 'Identity of the open document to attach to' }
      },
      required: ['documentId']
    }
  },
  {
    name: 'live_document_read',
    description: 'Read the current live document HTML with its revision. The revision is required for mutations.',
    inputSchema: { type: 'object', properties: { sessionId: sessionIdProperty }, required: ['sessionId'] }
  },
  {
    name: 'live_document_search',
    description: 'Search the live document text (plain text or regex) and return matching lines with context.',
    inputSchema: {
      type: 'object',
      properties: {
        sessionId: sessionIdProperty,
        query: { type: 'string', description: 'Search query or regex pattern' },
        contextLines: { type: 'number', description: 'Lines before/after match (default 2)' },
        caseSensitive: { type: 'boolean', description: 'Case sensitive search' }
      },
      required: ['sessionId', 'query']
    }
  },
  {
    name: 'live_document_mutate',
    description:
      'Apply a document mutation through the live editor. baseRevision must equal the revision from the last ' +
      'attach/read/mutate acknowledgment, otherwise the request is rejected as stale and no edit is attempted. ' +
      'The edit is only reported successful after the editor acknowledges applying it.',
    inputSchema: {
      type: 'object',
      properties: {
        sessionId: sessionIdProperty,
        baseRevision: { type: 'string', description: '64-char hex revision this mutation is based on' },
        operation: {
          type: 'object',
          properties: {
            name: { type: 'string', enum: [...LIVE_MUTATION_TOOLS], description: 'Mutation operation' },
            arguments: { type: 'object', description: 'Operation arguments (validated by the editor boundary)' }
          },
          required: ['name', 'arguments']
        }
      },
      required: ['sessionId', 'baseRevision', 'operation']
    }
  },
  {
    name: 'live_document_detach',
    description: 'Detach a session. Pending mutations are cancelled and the session can no longer be used.',
    inputSchema: { type: 'object', properties: { sessionId: sessionIdProperty }, required: ['sessionId'] }
  }
]

/** Validate tool call arguments against the advertised live-editor schema. */
export function validateLiveEditorArguments(name: string, args: unknown): void {
  const definition = LIVE_EDITOR_TOOLS.find((tool) => tool.name === name)
  if (!definition) throw new Error(`Unknown tool: ${name}`)
  validateToolArguments(args, definition.inputSchema)
  if (name === 'live_document_mutate') {
    const operation = (args as { operation: { name: unknown } }).operation
    if (!isLiveMutationTool(operation.name)) throw new Error('arguments.operation.name has an unsupported value')
  }
}

/** Structured error codes surfaced in tool results so clients can react without string parsing. */
export type LiveEditorErrorCode =
  | 'unknown_session'
  | 'editor_unavailable'
  | 'stale_revision'
  | 'invalid_revision'
  | 'edit_rejected'
  | 'edit_failed'
  | 'cancelled'
  | 'invalid_arguments'
  | 'mutation_in_flight'

export interface LiveEditorToolError {
  code: LiveEditorErrorCode
  message: string
}

/**
 * Canonical snapshot supplied by an editor transport that can read the live
 * ProseMirror model. `content` is the exact editor HTML derived from that same
 * model revision; it remains the revision-binding and receipt payload boundary.
 * The coordinator only advertises canonical data when a transport actually
 * supplied it (see `canonical` flags on attach/read results).
 */
export interface LiveEditorSnapshot {
  content: string
  /** Canonical ProseMirror JSON for the same revision, already validated by the parent via canonicalModelHTML. */
  model: Record<string, unknown>
}

/** Structural guard; semantic validation (canonicalModelHTML) is the parent's responsibility. */
export function isLiveEditorSnapshot(value: unknown): value is LiveEditorSnapshot {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false
  const snapshot = value as { content?: unknown; model?: unknown }
  return (
    typeof snapshot.content === 'string' &&
    snapshot.content.length <= 32 * 1024 * 1024 &&
    !!snapshot.model &&
    typeof snapshot.model === 'object' &&
    !Array.isArray(snapshot.model) &&
    (snapshot.model as { type?: unknown }).type === 'doc'
  )
}
