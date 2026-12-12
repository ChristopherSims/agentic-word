// @vitest-environment jsdom
/**
 * Remote cursors must come from the awareness stream peers already publish,
 * and their positions must survive concurrent edits by resolving the relative
 * position each peer published against the local editor's shared document.
 */
import { afterEach, describe, expect, it, vi } from 'vitest'
import { Editor } from '@tiptap/core'
import Collaboration from '@tiptap/extension-collaboration'
import * as Y from 'yjs'
import { WebsocketProvider } from 'y-websocket'
import StarterKit from '../../src/shared/editor-starter-kit'
import { generateRoomCode, startServer, stopServer } from '../../src/main/collab-server'
import { attachCollabEditor, connectCollab, disconnectCollab, encodeAwarenessCursor } from '../../src/renderer/collab-client'
import { collectCollaboratorCursors, resolveAwarenessCursor } from '../../src/renderer/collab-cursors'
import type { AwarenessState } from '../../src/renderer/types'

const { WebSocket } = require('ws')

interface CapturedCursor {
  id: string
  userId: string
  name: string
  color: string
  position: number
  selection?: { from: number; to: number }
}

const collabState = vi.hoisted(() => ({
  activeDocumentId: 'document-1',
  connected: false,
  roomCode: null as string | null,
  cursors: [] as CapturedCursor[],
  users: [] as Array<{ id: string; name: string; color: string; online: boolean }>
}))

vi.mock('../../src/renderer/store/app-store', () => ({
  useAppStore: {
    getState: () => ({
      getActiveDocumentId: () => collabState.activeDocumentId,
      setCollabConnected: (connected: boolean) => { collabState.connected = connected },
      setCollabRoomCode: (roomCode: string | null) => { collabState.roomCode = roomCode },
      setCollabCursors: (cursors: CapturedCursor[]) => { collabState.cursors = cursors },
      setCollabUsers: (users: Array<{ id: string; name: string; color: string; online: boolean }>) => { collabState.users = users }
    })
  }
}))

interface RoomHandle {
  hostEditor: Editor
  guestEditor: Editor
  guestProvider: WebsocketProvider
  guestDoc: Y.Doc
}

const handles: RoomHandle[] = []

async function openRoom(): Promise<RoomHandle> {
  vi.stubGlobal('WebSocket', WebSocket)
  const server = await startServer(0)
  const code = generateRoomCode()
  const url = `ws://127.0.0.1:${server.port}`

  const sourceEditor = new Editor({ extensions: [StarterKit], content: '<p>Shared document</p>' })
  const hostDoc = connectCollab(code, 'Host', '#111111', url, sourceEditor.state.doc)
  if (!hostDoc) throw new Error('host collaboration document was not created')
  const hostEditor = new Editor({
    extensions: [StarterKit, Collaboration.configure({ document: hostDoc })],
    content: sourceEditor.getJSON()
  })
  sourceEditor.destroy()
  attachCollabEditor(hostEditor)

  const guestDoc = new Y.Doc()
  const guestProvider = new WebsocketProvider(url, code, guestDoc, { WebSocketPolyfill: WebSocket })
  guestProvider.awareness.setLocalStateField('user', { name: 'Guest', color: '#222222' })
  const guestEditor = new Editor({ extensions: [StarterKit, Collaboration.configure({ document: guestDoc })] })

  await vi.waitFor(() => {
    expect(collabState.connected).toBe(true)
    expect(guestEditor.getText()).toBe('Shared document')
  }, { timeout: 5000 })

  const handle: RoomHandle = { hostEditor, guestEditor, guestProvider, guestDoc }
  handles.push(handle)
  return handle
}

function guestAwarenessCursor(provider: WebsocketProvider): unknown {
  return provider.awareness.getStates().get(provider.awareness.clientID)?.cursor
}

afterEach(() => {
  for (const handle of handles.reverse()) {
    handle.guestEditor.destroy()
    handle.guestProvider.destroy()
    handle.guestDoc.destroy()
    handle.hostEditor.destroy()
  }
  handles.length = 0
  disconnectCollab()
  stopServer()
  vi.unstubAllGlobals()
  collabState.connected = false
  collabState.roomCode = null
  collabState.cursors = []
  collabState.users = []
})

describe('collaboration cursors from awareness', () => {
  it('resolves a peer cursor and keeps it on its text across concurrent edits', async () => {
    const room = await openRoom()
    // Caret sits at the end of "Shared document" (position 16).
    const guestCaret = room.guestEditor.state.doc.content.size - 1
    room.guestEditor.commands.setTextSelection(guestCaret)
    const published = encodeAwarenessCursor(room.guestEditor)
    // Same `{ anchor, head }` relative-position shape CollaborationCursor reads.
    const relativePosition = {
      type: expect.objectContaining({ client: expect.any(Number), clock: expect.any(Number) }),
      assoc: expect.any(Number)
    }
    expect(published).toEqual({
      anchor: expect.objectContaining(relativePosition),
      head: expect.objectContaining(relativePosition)
    })
    room.guestProvider.awareness.setLocalStateField('cursor', published)
    expect(guestAwarenessCursor(room.guestProvider)).toEqual(published)

    await vi.waitFor(() => {
      const cursor = collabState.cursors.find((c) => c.name === 'Guest')
      expect(cursor?.position).toBe(guestCaret)
      expect(cursor?.selection).toBeUndefined()
    }, { timeout: 5000 })

    // A local edit before the peer's caret shifts the resolved position while
    // the peer's awareness payload stays exactly as published.
    room.hostEditor.commands.insertContentAt(1, 'AB')
    await vi.waitFor(() => {
      expect(collabState.cursors.find((c) => c.name === 'Guest')?.position).toBe(guestCaret + 2)
    }, { timeout: 5000 })
    expect(guestAwarenessCursor(room.guestProvider)).toEqual(published)

    // The peer types before its own caret without republishing the cursor.
    await vi.waitFor(() => {
      expect(room.guestEditor.getText()).toBe('ABShared document')
    }, { timeout: 5000 })
    room.guestEditor.commands.insertContentAt(1, 'CD')
    await vi.waitFor(() => {
      expect(collabState.cursors.find((c) => c.name === 'Guest')?.position).toBe(guestCaret + 4)
    }, { timeout: 5000 })
    expect(guestAwarenessCursor(room.guestProvider)).toEqual(published)
  })

  it('projects a peer selection and never lists the local client', async () => {
    const room = await openRoom()
    room.guestEditor.commands.setTextSelection({ from: 1, to: 7 })
    room.guestProvider.awareness.setLocalStateField('cursor', encodeAwarenessCursor(room.guestEditor))

    await vi.waitFor(() => {
      const cursor = collabState.cursors.find((c) => c.name === 'Guest')
      expect(cursor?.selection).toEqual({ from: 1, to: 7 })
      expect(cursor?.position).toBe(7)
    }, { timeout: 5000 })

    expect(collabState.cursors.every((c) => c.name !== 'Host')).toBe(true)
    expect(collabState.users.some((u) => u.name === 'Guest')).toBe(true)
  })

  it('drops the cursor when the peer leaves the room', async () => {
    const room = await openRoom()
    room.guestEditor.commands.setTextSelection(1)
    room.guestProvider.awareness.setLocalStateField('cursor', encodeAwarenessCursor(room.guestEditor))
    await vi.waitFor(() => {
      expect(collabState.cursors).toHaveLength(1)
    }, { timeout: 5000 })

    const leaving = handles.pop()!
    leaving.guestEditor.destroy()
    leaving.guestProvider.destroy()
    leaving.guestDoc.destroy()

    await vi.waitFor(() => {
      expect(collabState.cursors).toHaveLength(0)
    }, { timeout: 5000 })
  })

  it('resolves a cursor that arrived before the editor could be attached', async () => {
    const room = await openRoom()
    // No editor means no binding, so incoming relative positions stay pending.
    attachCollabEditor(null)
    room.guestEditor.commands.setTextSelection(4)
    room.guestProvider.awareness.setLocalStateField('cursor', encodeAwarenessCursor(room.guestEditor))
    // Renaming arrives after the cursor on the same socket, so seeing it proves
    // the cursor update was already delivered to this client.
    room.guestProvider.awareness.setLocalStateField('user', { name: 'Guest Late', color: '#222222' })
    await vi.waitFor(() => {
      expect(collabState.users.some((u) => u.name === 'Guest Late')).toBe(true)
    }, { timeout: 5000 })

    attachCollabEditor(room.hostEditor)
    await vi.waitFor(() => {
      expect(collabState.cursors.find((c) => c.name === 'Guest Late')?.position).toBe(4)
    }, { timeout: 5000 })
  })
})

describe('cursor projection helpers', () => {
  it('accepts the absolute position shape older clients publish', () => {
    expect(resolveAwarenessCursor({ position: 7, selection: { from: 3, to: 7 } }, null)).toEqual({
      position: 7,
      selection: { from: 3, to: 7 }
    })
  })

  it('ignores relative positions that cannot be resolved without a shared document', () => {
    expect(resolveAwarenessCursor({ anchor: { type: 'unresolvable' }, head: { type: 'unresolvable' } }, null)).toBeNull()
  })

  it('skips the local client and peers without identity', () => {
    const states = new Map<number, AwarenessState>([
      [1, { user: { name: 'Peer', color: '#abcdef' }, cursor: { position: 4 } }],
      [2, { cursor: { position: 5 } }],
      [3, { user: { name: 'Other', color: '#123456' }, cursor: { position: 6 } }]
    ])
    expect(collectCollaboratorCursors(states, 1, null, 123)).toEqual([
      { id: '3', userId: '3', name: 'Other', color: '#123456', position: 6, lastSeen: 123 }
    ])
  })
})
