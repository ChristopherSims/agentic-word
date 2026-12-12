/**
 * Remote cursor projection for collaboration.
 *
 * Cursor state travels in the y-websocket awareness stream as Yjs relative
 * positions, so a cursor keeps pointing at the same text while peers edit
 * concurrently. Absolute ProseMirror positions are derived locally against the
 * editor's y-sync binding; no separate cursor message channel exists.
 */
import * as Y from 'yjs'
import { absolutePositionToRelativePosition, relativePositionToAbsolutePosition } from '@tiptap/y-tiptap'
import type { ProsemirrorMapping } from '@tiptap/y-tiptap'
import type { CollabCursor } from '../shared/types'
import type { AwarenessCursor, AwarenessState } from './types'

/** The y-sync view of the shared document needed to translate cursor positions. */
export interface CursorPositionContext {
  doc: Y.Doc
  type: Y.XmlFragment
  mapping: ProsemirrorMapping
}

export interface ResolvedCursorPosition {
  position: number
  selection?: { from: number; to: number }
}

/** Encode an absolute ProseMirror position as a JSON-safe Yjs relative position. */
export function encodeCursorPosition(position: number, context: CursorPositionContext): unknown {
  try {
    return Y.relativePositionToJSON(absolutePositionToRelativePosition(position, context.type, context.mapping))
  } catch {
    return null
  }
}

/** Resolve a relative position to the local editor's absolute position. */
function decodeCursorPosition(value: unknown, context: CursorPositionContext): number | null {
  if (!value || typeof value !== 'object') return null
  try {
    const absolute = relativePositionToAbsolutePosition(
      context.doc,
      context.type,
      Y.createRelativePositionFromJSON(value),
      context.mapping
    )
    return typeof absolute === 'number' && Number.isFinite(absolute) && absolute >= 0 ? absolute : null
  } catch {
    return null
  }
}

/**
 * Resolve one peer's awareness cursor.
 *
 * Peers running an older build publish an absolute ProseMirror `position`
 * instead of relative positions; that shape stays accepted so both builds can
 * share a room. A context is only required for relative positions.
 */
export function resolveAwarenessCursor(
  cursor: AwarenessCursor,
  context: CursorPositionContext | null
): ResolvedCursorPosition | null {
  if (typeof cursor.position === 'number' && Number.isFinite(cursor.position)) {
    return {
      position: cursor.position,
      ...(cursor.selection ? { selection: { from: cursor.selection.from, to: cursor.selection.to } } : {})
    }
  }
  if (!context) return null
  const anchor = decodeCursorPosition(cursor.anchor, context)
  const head = decodeCursorPosition(cursor.head, context)
  if (anchor === null && head === null) return null
  const caret = head ?? anchor!
  if (anchor === null || head === null || anchor === head) return { position: caret }
  return { position: caret, selection: { from: Math.min(anchor, head), to: Math.max(anchor, head) } }
}

/** Build the store-shaped cursor list for every peer except the local client. */
export function collectCollaboratorCursors(
  states: Map<number, AwarenessState>,
  localClientId: number,
  context: CursorPositionContext | null,
  now = Date.now()
): CollabCursor[] {
  const cursors: CollabCursor[] = []
  states.forEach((state, clientId) => {
    if (clientId === localClientId) return
    const user = state.user
    if (!user || !state.cursor) return
    const resolved = resolveAwarenessCursor(state.cursor, context)
    if (!resolved) return
    const id = String(clientId)
    cursors.push({
      id,
      userId: id,
      name: user.name,
      color: user.color,
      position: resolved.position,
      lastSeen: now,
      ...(resolved.selection ? { selection: resolved.selection } : {})
    })
  })
  return cursors.sort((a, b) => a.id.localeCompare(b.id))
}

/** Identity of a cursor projection, ignoring refresh timestamps. */
export function cursorSignature(cursors: CollabCursor[]): string {
  return cursors
    .map((c) => `${c.id}:${c.name}:${c.color}:${c.position}:${c.selection ? `${c.selection.from}-${c.selection.to}` : ''}`)
    .join('|')
}
