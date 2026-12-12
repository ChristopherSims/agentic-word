// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest'
import { Editor } from '@tiptap/core'
import Collaboration from '@tiptap/extension-collaboration'
import * as Y from 'yjs'
import { WebsocketProvider } from 'y-websocket'
import StarterKit from '../../src/shared/editor-starter-kit'
import { generateRoomCode, startServer, stopServer } from '../../src/main/collab-server'
import { connectCollab, disconnectCollab } from '../../src/renderer/collab-client'

const { WebSocket } = require('ws')

const collabState = vi.hoisted(() => ({
  activeDocumentId: 'document-1',
  connected: false,
  roomCode: null as string | null
}))

vi.mock('../../src/renderer/store/app-store', () => ({
  useAppStore: {
    getState: () => ({
      getActiveDocumentId: () => collabState.activeDocumentId,
      setCollabConnected: (connected: boolean) => { collabState.connected = connected },
      setCollabRoomCode: (roomCode: string | null) => { collabState.roomCode = roomCode },
      setCollabCursors: () => {},
      setCollabUsers: () => {}
    })
  }
}))

afterEach(() => {
  disconnectCollab()
  stopServer()
  vi.unstubAllGlobals()
  collabState.activeDocumentId = 'document-1'
  collabState.roomCode = null
})

describe('collaboration document initialization', () => {
  it('seeds the host editor model and delivers it to a joining guest', async () => {
    vi.stubGlobal('WebSocket', WebSocket)
    const server = await startServer(0)
    const code = generateRoomCode()
    const url = `ws://127.0.0.1:${server.port}`
    const sourceEditor = new Editor({ extensions: [StarterKit], content: '<p>Existing document</p>' })
    let hostEditor: Editor | undefined
    let guestEditor: Editor | undefined
    let guestProvider: WebsocketProvider | undefined
    const guestDoc = new Y.Doc()

    try {
      const hostDoc = connectCollab(code, 'Host', '#123456', url, sourceEditor.state.doc)
      expect(hostDoc).not.toBeNull()
      if (!hostDoc) throw new Error('Host collaboration document was not created')

      hostEditor = new Editor({
        extensions: [StarterKit, Collaboration.configure({ document: hostDoc })],
        content: sourceEditor.getJSON()
      })
      expect(hostEditor.getText()).toBe('Existing document')

      guestProvider = new WebsocketProvider(url, code, guestDoc, { WebSocketPolyfill: WebSocket })
      guestEditor = new Editor({
        extensions: [StarterKit, Collaboration.configure({ document: guestDoc })]
      })

      await vi.waitFor(() => {
        expect(collabState.connected).toBe(true)
        expect(guestEditor!.getText()).toBe('Existing document')
      }, { timeout: 3000 })
    } finally {
      guestEditor?.destroy()
      guestProvider?.destroy()
      guestDoc.destroy()
      hostEditor?.destroy()
      sourceEditor.destroy()
    }
  })
})
