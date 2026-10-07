import * as Y from 'yjs'
import { WebsocketProvider } from 'y-websocket'
import { useAppStore } from './store/app-store'
import type { AwarenessState, PresenceUser, TipTapElement } from './types'

interface AwarenessLike {
  setLocalStateField: (key: string, value: unknown) => void
  on: (event: string, handler: () => void) => void
  getStates: () => Map<number, AwarenessState>
}

let ydoc: Y.Doc | null = null
let wsProvider: WebsocketProvider | null = null
let awareness: AwarenessLike | null = null
let cursorBroadcastInterval: ReturnType<typeof setInterval> | null = null
let documentId: string | null = null

/**
 * Connect to a collab room.
 * Returns the Y.Doc — the caller must pass it to TipTap's Collaboration extension.
 */
export function connectCollab(roomCode: string, userName: string, userColor: string, serverUrl: string): Y.Doc | null {
  try {
    const destination = new URL(serverUrl)
    const loopback = ['localhost', '127.0.0.1', '[::1]'].includes(destination.hostname)
    if (destination.protocol !== 'wss:' && !(destination.protocol === 'ws:' && loopback)) throw new Error('Remote collaboration requires TLS')
    disconnectCollab()
    documentId = useAppStore.getState().getActiveDocumentId()
    ydoc = new Y.Doc()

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

    // Listen for awareness changes (presence)
    awareness.on('change', () => {
      const users: Array<{ id: string; name: string; color: string; online: boolean }> = []
      awareness?.getStates().forEach((state: AwarenessState, clientId: number) => {
        if (state.user) {
          users.push({ id: String(clientId), name: state.user.name, color: state.user.color, online: true })
        }
      })
      useAppStore.getState().setCollabUsers(users)
    })

    // Listen for custom messages (remote cursors)
    ;(wsProvider as unknown as { on: (event: string, cb: (event: MessageEvent) => void) => void }).on('message', (event: MessageEvent) => {
      try {
        const data = JSON.parse(event.data)
        if (data.type === 'remote-cursor') {
          const cursors = [...useAppStore.getState().collabCursors]
          const idx = cursors.findIndex((c) => c.id === data.userId)
          const cursor = {
            id: data.userId,
            userId: data.userId,
            name: data.name,
            color: data.color,
            position: data.position,
            selection: data.selection,
            lastSeen: Date.now()
          }
          if (idx >= 0) cursors[idx] = cursor
          else cursors.push(cursor)
          useAppStore.getState().setCollabCursors(cursors)
        }
        if (data.type === 'presence') {
          const users = data.users.map((u: PresenceUser) => ({ ...u, online: true }))
          useAppStore.getState().setCollabUsers(users)
        }
      } catch {
        // Not JSON — likely a Yjs protocol message handled by y-websocket internally
      }
    })

    // Broadcast local cursor position (debounced to 1s)
    cursorBroadcastInterval = setInterval(() => {
      if (wsProvider?.ws?.readyState === 1) {
        const editor = document.querySelector('.tiptap') as TipTapElement | null
        const pos = editor?.editorView?.state?.selection?.from ?? 0
        const sel = editor?.editorView?.state?.selection
        const selection = sel && sel.from !== sel.to ? { from: sel.from, to: sel.to } : undefined
        awareness?.setLocalStateField('cursor', { position: pos, selection })
      }
    }, 1000)

    useAppStore.getState().setCollabRoomCode(roomCode)
    return ydoc
  } catch (err) {
    console.error('Collab connect failed:', err)
    return null
  }
}

export function disconnectCollab(): void {
  if (cursorBroadcastInterval) { clearInterval(cursorBroadcastInterval); cursorBroadcastInterval = null }
  if (wsProvider) { wsProvider.destroy(); wsProvider = null }
  if (ydoc) { ydoc.destroy(); ydoc = null }
  awareness = null
  documentId = null
  useAppStore.getState().setCollabConnected(false)
  useAppStore.getState().setCollabRoomCode(null)
  useAppStore.getState().setCollabCursors([])
  useAppStore.getState().setCollabUsers([])
}

/** Get the current Y.Doc (or null if not connected). */
export function getYDoc(): Y.Doc | null {
  return documentId === useAppStore.getState().getActiveDocumentId() ? ydoc : null
}
