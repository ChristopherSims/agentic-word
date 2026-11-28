import { createServer, type Server, type Socket } from 'net'
import { randomBytes, randomUUID } from 'crypto'
import { authProof, isAuthNonce, matchesProof } from './local-mcp-auth'
import { mkdir, mkdtemp, writeFile, chmod, unlink, lstat } from 'fs/promises'
import { join, resolve } from 'path'
import { LIVE_MCP_MAX_FRAME, type LiveMcpConnection } from '../shared/live-mcp-connection'

export interface LocalMcpClient {
  handleMessage(line: string): Promise<string | null>
  cancelMessage?(line: string): void
  dispose(): void
}
/** One explicitly authorized document, separate session ownership per socket. No TCP. */
export class LocalMcpTransport {
  private server: Server | undefined
  private sockets = new Set<Socket>()
  private connection: LiveMcpConnection | undefined
  private manifest: string | undefined
  private socketDirectory: string | undefined
  private generation = 0
  private starting = false

  constructor(private factory: () => LocalMcpClient) {}

  async start(directory: string, documentId: string): Promise<{ connectionFile: string; documentId: string }> {
    if (this.server || this.starting) throw new Error('Live MCP transport is already enabled')
    this.starting = true
    try { return await this.startReserved(directory, documentId) }
    finally { this.starting = false }
  }
  private async startReserved(directory: string, documentId: string): Promise<{ connectionFile: string; documentId: string }> {
    const generation = ++this.generation
    const id = randomUUID()
    await mkdir(directory, { recursive: true, mode: 0o700 })
    const info = await lstat(directory)
    if (!info.isDirectory() || info.isSymbolicLink()) throw new Error('Live MCP requires a private regular directory')
    if (process.platform !== 'win32') await chmod(directory, 0o700)
    // Unix path lengths are small. A unique owner-only directory avoids shared /tmp names.
    if (process.platform !== 'win32') {
      this.socketDirectory = await mkdtemp('/tmp/lexicon-mcp-')
      await chmod(this.socketDirectory, 0o700)
    }
    const endpoint = process.platform === 'win32' ? `\\\\.\\pipe\\lexicon-mcp-${id}` : join(this.socketDirectory!, `lexicon-mcp-${id}.sock`)
    this.connection = { format: 'lexicon-live-mcp', version: 1, endpoint, documentId, token: randomBytes(32).toString('hex') }
    const server = createServer({ allowHalfOpen: true }, socket => this.accept(socket))
    this.server = server
    try {
      await new Promise<void>((done, fail) => {
        server.once('error', fail)
        server.listen(endpoint, () => { server.removeListener('error', fail); done() })
      })
      server.on('error', () => { void this.stop() })
      if (generation !== this.generation) throw new Error('Live MCP enablement was cancelled')
      if (process.platform !== 'win32') await chmod(endpoint, 0o600)
      this.manifest = resolve(directory, `${id}.connection.json`)
      await writeFile(this.manifest, JSON.stringify(this.connection), { flag: 'wx', mode: 0o600 })
      if (generation !== this.generation) throw new Error('Live MCP enablement was cancelled')
      return { connectionFile: this.manifest, documentId }
    } catch (error) { await this.stop(); throw error }
  }

  async stop(): Promise<void> {
    this.generation++
    const server = this.server
    this.server = undefined
    this.connection = undefined
    this.sockets.forEach(socket => socket.destroy())
    this.sockets.clear()
    if (server) await new Promise<void>(done => { try { server.close(() => done()) } catch { done() } })
    if (this.manifest) { try { await unlink(this.manifest) } catch { /* A stale credential cannot authenticate after stop. */ } }
    this.manifest = undefined
    if (this.socketDirectory) {
      // Never delete other profile files or an unknown directory.
      const { rmdir } = await import('fs/promises')
      try { await rmdir(this.socketDirectory) } catch { /* Preserve unknown additions. */ }
      this.socketDirectory = undefined
    }
  }

  private accept(socket: Socket): void {
    if (!this.connection || this.sockets.size >= 4) { socket.destroy(); return }
    this.sockets.add(socket)
    let buffer = Buffer.alloc(0), client: LocalMcpClient | undefined, processing = false
    let queuedBytes = 0, active: string | undefined
    let clientNonce: string | undefined, serverNonce: string | undefined
    const queue: string[] = []
    const authentication = setTimeout(() => socket.destroy(), 5000)
    const send = (line: string): boolean => {
      if (socket.destroyed || Buffer.byteLength(line) > LIVE_MCP_MAX_FRAME || socket.writableLength > 4 * LIVE_MCP_MAX_FRAME) { socket.destroy(); return false }
      socket.write(`${line}\n`)
      return true
    }
    const drain = async () => {
      if (processing || !client) return
      processing = true
      try {
        while (queue.length && !socket.destroyed) {
          active = queue.shift()!
          queuedBytes -= Buffer.byteLength(active)
          const response = await client.handleMessage(active)
          active = undefined
          if (response !== null && !send(response)) break
        }
      } catch { socket.destroy() }
      finally { processing = false; if (socket.readableEnded && !queue.length) socket.end() }
    }
    socket.on('error', () => {})
    socket.setTimeout(30 * 60 * 1000, () => socket.destroy())
    socket.on('end', () => { if (!client) socket.destroy(); else if (!processing && !queue.length) socket.end() })
    socket.on('close', () => {
      clearTimeout(authentication)
      this.sockets.delete(socket)
      queue.length = 0
      client?.dispose()
    })
    socket.on('data', bytes => {
      if (buffer.length + bytes.length > LIVE_MCP_MAX_FRAME + 1) { socket.destroy(); return }
      buffer = Buffer.concat([buffer, typeof bytes === 'string' ? Buffer.from(bytes) : bytes])
      let newline: number
      while ((newline = buffer.indexOf(10)) !== -1) {
        const line = buffer.subarray(0, newline).toString('utf8').replace(/\r$/, '')
        buffer = buffer.subarray(newline + 1)
        if (!client) {
          try {
            const auth = JSON.parse(line)
            if (!this.connection || auth.version !== 1) throw new Error('Denied')
            if (!clientNonce) {
              if (auth.type !== 'lexicon-live-mcp-hello' || !isAuthNonce(auth.nonce)) throw new Error('Denied')
              clientNonce = auth.nonce as string; serverNonce = randomBytes(32).toString('hex')
              send(JSON.stringify({ type: 'lexicon-live-mcp-challenge', nonce: serverNonce,
                proof: authProof(this.connection.token, 'server', clientNonce, serverNonce) }))
              continue
            }
            if (auth.type !== 'lexicon-live-mcp-auth' || !serverNonce ||
                !matchesProof(auth.proof, authProof(this.connection.token, 'client', clientNonce, serverNonce))) throw new Error('Denied')
            client = this.factory()
            clearTimeout(authentication)
            send('{"authenticated":true}')
          } catch { socket.destroy(); return }
          continue
        }
        // Cancellation must not queue behind an edit awaiting human review.
        try {
          const notification = JSON.parse(line)
          if (notification.method === 'notifications/cancelled' && notification.id === undefined) {
            const id = notification.params?.requestId
            if (active && id === JSON.parse(active).id) client.cancelMessage?.(active)
            else {
              const index = queue.findIndex(queued => { try { return JSON.parse(queued).id === id } catch { return false } })
              if (index >= 0) {
                const removed = queue.splice(index, 1)[0]
                queuedBytes -= Buffer.byteLength(removed)
                send(JSON.stringify({ jsonrpc: '2.0', id, error: { code: -32800, message: 'Request cancelled before dispatch' } }))
              }
            }
            continue
          }
        } catch { /* Coordinator supplies normal JSON-RPC parse errors. */ }
        if (queue.length >= 16 || queuedBytes + Buffer.byteLength(line) > 4 * LIVE_MCP_MAX_FRAME) { socket.destroy(); return }
        queue.push(line); queuedBytes += Buffer.byteLength(line)
      }
      void drain()
    })
  }
}
