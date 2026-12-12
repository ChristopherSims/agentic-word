import * as Y from 'yjs'
import { WebsocketProvider } from 'y-websocket'
import { prosemirrorToYXmlFragment, ySyncPluginKey } from '@tiptap/y-tiptap'
import type { Node as ProseMirrorNode } from '@tiptap/pm/model'
import type { Editor } from '@tiptap/core'
import { useAppStore } from './store/app-store'
import { collectCollaboratorCursors, cursorSignature, encodeCursorPosition, type CursorPositionContext } from './collab-cursors'
import type { AwarenessCursor, AwarenessState } from './types'

interface AwarenessLike {
  clientID: number
  setLocalStateField: (key: string, value: unknown) => void
  on: (event: string, handler: () => void) => void
  getStates: () => Map<number, AwarenessState>
}

let ydoc: Y.Doc | null = null
let wsProvider: WebsocketProvider | null = null
let awareness: AwarenessLike | null = null
let documentId: string | null = null
let collabEditor: Editor | null = null
/** Last published local cursor, so repeated selection notifications stay silent. */
let publishedCursor = ''
/** Last projection written to the store, so document updates don't churn it. */
let projectedCursors = ''
let cursorRefreshTimer: ReturnType<typeof setTimeout> | null = null

/** The y-sync binding only exists while a collaboration document is attached. */
function cursorContext(editor: Editor): CursorPositionContext | null {
  if (editor.isDestroyed) return null
  const binding = ySyncPluginKey.getState(editor.state)?.binding
  return binding ? { doc: binding.doc, type: binding.type, mapping: binding.mapping } : null
}

function publishCollabCursor(): void {
  if (!awareness || !collabEditor) return
  const cursor = encodeAwarenessCursor(collabEditor)
  if (!cursor) return
  const signature = JSON.stringify(cursor)
  if (signature === publishedCursor) return
  publishedCursor = signature
  awareness.setLocalStateField('cursor', cursor)
}

/**
 * Encode this editor's selection as awareness cursor state, or null when the
 * editor has no collaboration document attached.
 */
export function encodeAwarenessCursor(editor: Editor): AwarenessCursor | null {
  const context = cursorContext(editor)
  if (!context) return null
  const { anchor, head } = editor.state.selection
  const encodedAnchor = encodeCursorPosition(anchor, context)
  const encodedHead = encodeCursorPosition(head, context)
  if (!encodedAnchor || !encodedHead) return null
  return { anchor: encodedAnchor, head: encodedHead }
}

function refreshCollabCursors(): void {
  if (!awareness) return
  const context = collabEditor ? cursorContext(collabEditor) : null
  const cursors = collectCollaboratorCursors(awareness.getStates(), awareness.clientID, context)
  const signature = cursorSignature(cursors)
  if (signature === projectedCursors) return
  projectedCursors = signature
  useAppStore.getState().setCollabCursors(cursors)
}

/**
 * Resolving relative positions walks the shared document, so document updates
 * coalesce instead of running that walk on every keystroke.
 */
function scheduleCursorRefresh(): void {
  if (cursorRefreshTimer) return
  cursorRefreshTimer = setTimeout(() => {
    cursorRefreshTimer = null
    refreshCollabCursors()
  }, 100)
}

function publishCollabUsers(): void {
  if (!awareness) return
  const users: Array<{ id: string; name: string; color: string; online: boolean }> = []
  awareness.getStates().forEach((state: AwarenessState, clientId: number) => {
    if (state.user) {
      users.push({ id: String(clientId), name: state.user.name, color: state.user.color, online: true })
    }
  })
  useAppStore.getState().setCollabUsers(users)
}

const handleSelectionUpdate = (): void => publishCollabCursor()

/**
 * Register the editor used to publish the local cursor and to resolve peers'
 * relative cursor positions. Pass null when the editor is torn down.
 */
export function attachCollabEditor(editor: Editor | null): void {
  if (collabEditor !== editor) {
    collabEditor?.off('selectionUpdate', handleSelectionUpdate)
    collabEditor = editor
    collabEditor?.on('selectionUpdate', handleSelectionUpdate)
  }
  projectedCursors = ''
  publishCollabCursor()
  refreshCollabCursors()
}

/**
 * Connect to a collab room.
 * Returns the Y.Doc — the caller must pass it to TipTap's Collaboration extension.
 */
export function connectCollab(roomCode: string, userName: string, userColor: string, serverUrl: string, initialDocument?: ProseMirrorNode): Y.Doc | null {
  try {
    const destination = new URL(serverUrl)
    const loopback = ['localhost', '127.0.0.1', '[::1]'].includes(destination.hostname)
    if (destination.protocol !== 'wss:' && !(destination.protocol === 'ws:' && loopback)) throw new Error('Remote collaboration requires TLS')
    disconnectCollab()
    documentId = useAppStore.getState().getActiveDocumentId()
    ydoc = new Y.Doc()
    if (initialDocument) {
      prosemirrorToYXmlFragment(initialDocument, ydoc.getXmlFragment('default'))
    }

    // Connect to WebSocket server
    wsProvider = new WebsocketProvider(serverUrl, roomCode, ydoc, {
      connect: true,
      params: { name: userName, color: userColor }
    })

    awareness = wsProvider.awareness
    wsProvider.on('status', ({ status }: { status: string }) => {
      useAppStore.getState().setCollabConnected(status === 'connected')
    })

    // Set local user info in awareness (used by CollaborationCursor)
    awareness.setLocalStateField('user', { name: userName, color: userColor })

    // Presence and cursor state share the awareness stream y-websocket keeps
    // for this room, so peers only have one channel to publish on.
    awareness.on('change', () => {
      publishCollabUsers()
      refreshCollabCursors()
    })

    // A remote edit moves absolute cursor positions without changing the
    // relative positions peers published, so re-resolve on document updates.
    ydoc.on('update', scheduleCursorRefresh)

    useAppStore.getState().setCollabRoomCode(roomCode)
    publishCollabCursor()
    refreshCollabCursors()
    return ydoc
  } catch (err) {
    console.error('Collab connect failed:', err)
    return null
  }
}

export function disconnectCollab(): void {
  if (collabEditor) {
    collabEditor.off('selectionUpdate', handleSelectionUpdate)
    collabEditor = null
  }
  if (cursorRefreshTimer) { clearTimeout(cursorRefreshTimer); cursorRefreshTimer = null }
  if (wsProvider) { wsProvider.destroy(); wsProvider = null }
  if (ydoc) { ydoc.destroy(); ydoc = null }
  awareness = null
  documentId = null
  publishedCursor = ''
  projectedCursors = ''
  useAppStore.getState().setCollabConnected(false)
  useAppStore.getState().setCollabRoomCode(null)
  useAppStore.getState().setCollabCursors([])
  useAppStore.getState().setCollabUsers([])
}

/** Get the current Y.Doc (or null if not connected). */
export function getYDoc(): Y.Doc | null {
  return documentId === useAppStore.getState().getActiveDocumentId() ? ydoc : null
}
