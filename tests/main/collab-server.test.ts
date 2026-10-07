import { afterEach, describe, expect, it } from 'vitest'
import * as Y from 'yjs'
import { WebsocketProvider } from 'y-websocket'
import { startServer, stopServer, generateRoomCode } from '../../src/main/collab-server'
const { WebSocket } = require('ws')
afterEach(() => stopServer())

describe('authorized loopback collaboration', () => {
  it('rejects unknown invitations and synchronizes two authorized clients', async () => {
    const server = await startServer(0)
    const url = `ws://127.0.0.1:${server.port}`
    const denied = await new Promise<number>((resolve, reject) => {
      const socket = new WebSocket(`${url}/unknown`)
      socket.on('unexpected-response', (_request: unknown, response: { statusCode: number }) => {
        socket.terminate()
        resolve(response.statusCode)
      })
      socket.on('error', (error: Error) => { if (!error.message.includes('closed')) reject(error) })
    })
    expect(denied).toBe(401)
    const code = generateRoomCode()
    expect(code).toHaveLength(48)
    const a = new Y.Doc()
    const b = new Y.Doc()
    const first = new WebsocketProvider(url, code, a, { WebSocketPolyfill: WebSocket })
    const second = new WebsocketProvider(url, code, b, { WebSocketPolyfill: WebSocket })
    try {
      await new Promise<void>((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error('Collaboration did not converge')), 3000)
        b.on('update', () => {
          if (b.getText('document').toString() === 'shared edit') {
            clearTimeout(timer)
            resolve()
          }
        })
        a.getText('document').insert(0, 'shared edit')
      })
      expect(b.getText('document').toString()).toBe('shared edit')
    } finally {
      first.destroy(); second.destroy(); a.destroy(); b.destroy()
    }
  })
})
