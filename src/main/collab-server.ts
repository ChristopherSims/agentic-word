import { randomBytes } from 'crypto'
import * as Y from 'yjs'
import * as sync from 'y-protocols/sync'
import * as awarenessProtocol from 'y-protocols/awareness'
import * as encoding from 'lib0/encoding'
import * as decoding from 'lib0/decoding'
const { WebSocketServer } = require('ws')

let server: any = null
const invitations = new Set<string>()
const rooms = new Map<string, { doc: Y.Doc; awareness: awarenessProtocol.Awareness; connections: Set<any> }>()

export async function startServer(port = 12345): Promise<Record<string, unknown>> {
  if (server) return { status: 'already-running' }
  if (!Number.isInteger(port) || port < 0 || port > 65535) throw new Error('Invalid collaboration port')
  const pending = new WebSocketServer({
    host: '127.0.0.1', port, maxPayload: 1024 * 1024,
    verifyClient: (info: { req: { url: string } }) => {
      const url = new URL(info.req.url, 'http://localhost')
      return invitations.has(url.pathname.slice(1))
    }
  })
  await new Promise<void>((resolve, reject) => {
    pending.once('listening', resolve)
    pending.once('error', reject)
  })
  server = pending
  server.on('connection', (ws: any, request: { url: string }) => {
    const code = new URL(request.url, 'http://localhost').pathname.slice(1)
    let room = rooms.get(code)
    if (!room) {
      const doc = new Y.Doc()
      const awareness = new awarenessProtocol.Awareness(doc)
      awareness.setLocalState(null)
      room = { doc, awareness, connections: new Set() }
      rooms.set(code, room)
      const broadcast = (message: Uint8Array) => {
        for (const client of Array.from(room!.connections)) if (client.readyState === 1) client.send(message)
      }
      doc.on('update', (update: Uint8Array) => {
        const encoder = encoding.createEncoder()
        encoding.writeVarUint(encoder, 0)
        sync.writeUpdate(encoder, update)
        broadcast(encoding.toUint8Array(encoder))
      })
      awareness.on('update', ({ added, updated, removed }: { added: number[]; updated: number[]; removed: number[] }) => {
        const encoder = encoding.createEncoder()
        encoding.writeVarUint(encoder, 1)
        encoding.writeVarUint8Array(encoder, awarenessProtocol.encodeAwarenessUpdate(awareness, [...added, ...updated, ...removed]))
        broadcast(encoding.toUint8Array(encoder))
      })
    }
    room.connections.add(ws)
    const controlledIds = new Set<number>()
    ws.on('message', (bytes: Buffer) => {
      try {
        const decoder = decoding.createDecoder(new Uint8Array(bytes))
        const type = decoding.readVarUint(decoder)
        if (type === 0) {
          const encoder = encoding.createEncoder()
          encoding.writeVarUint(encoder, 0)
          sync.readSyncMessage(decoder, encoder, room!.doc, ws)
          if (encoding.length(encoder) > 1) ws.send(encoding.toUint8Array(encoder))
        } else if (type === 1) {
          const update = decoding.readVarUint8Array(decoder)
          const clients = decoding.createDecoder(update)
          const count = decoding.readVarUint(clients)
          if (count > 1000) throw new Error('Too many awareness clients')
          for (let i = 0; i < count; i++) {
            controlledIds.add(decoding.readVarUint(clients))
            decoding.readVarUint(clients)
            decoding.readVarString(clients)
          }
          awarenessProtocol.applyAwarenessUpdate(room!.awareness, update, ws)
        } else if (type === 3) {
          const encoder = encoding.createEncoder()
          encoding.writeVarUint(encoder, 1)
          encoding.writeVarUint8Array(encoder, awarenessProtocol.encodeAwarenessUpdate(room!.awareness, Array.from(room!.awareness.getStates().keys())))
          ws.send(encoding.toUint8Array(encoder))
        }
      } catch { ws.close(1008, 'Invalid collaboration message') }
    })
    ws.on('close', () => {
      room!.connections.delete(ws)
      awarenessProtocol.removeAwarenessStates(room!.awareness, Array.from(controlledIds), ws)
      if (!room!.connections.size) {
        room!.awareness.destroy()
        room!.doc.destroy()
        rooms.delete(code)
      }
    })
    const encoder = encoding.createEncoder()
    encoding.writeVarUint(encoder, 0)
    sync.writeSyncStep1(encoder, room.doc)
    ws.send(encoding.toUint8Array(encoder))
  })
  return { status: 'started', port: server.address().port, host: '127.0.0.1' }
}

export function stopServer(): Record<string, unknown> {
  if (!server) return { status: 'not-running' }
  for (const room of Array.from(rooms.values())) for (const client of Array.from(room.connections)) client.terminate()
  server.close()
  server = null
  invitations.clear()
  return { status: 'stopped' }
}
export function getStatus(): { running: boolean; port?: number; rooms?: Array<{ code: string; users: number }> } {
  return server ? { running: true, port: server.address()?.port, rooms: Array.from(rooms).map(([code, room]) => ({ code, users: room.connections.size })) } : { running: false }
}
export function generateRoomCode(): string {
  const code = randomBytes(24).toString('hex')
  invitations.add(code)
  return code
}
