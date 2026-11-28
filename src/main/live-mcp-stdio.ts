import { connect } from 'net'
import { open } from 'fs/promises'
import { isAbsolute } from 'path'
import { randomBytes } from 'crypto'
import { authProof, isAuthNonce, matchesProof } from './local-mcp-auth'
import { LIVE_MCP_MAX_FRAME, validateLiveMcpConnection } from '../shared/live-mcp-connection'

/** Authenticated relay only. It never creates a detached document or starts Electron. */
export async function runLiveMcpStdio(path: string): Promise<void> {
  if (!isAbsolute(path)) throw new Error('Live MCP requires an absolute connection file path')
  const file = await open(path, 'r')
  let raw: Buffer
  try {
    const info = await file.stat()
    if (!info.isFile() || info.size > 8192 || (process.platform !== 'win32' && (info.mode & 0o077))) throw new Error('Live MCP connection file is not private')
    raw = Buffer.alloc(8193)
    const result = await file.read(raw, 0, raw.length, 0)
    raw = raw.subarray(0, result.bytesRead)
    if (raw.length > 8192) throw new Error('Live MCP connection file exceeds limits')
  } finally { await file.close() }
  let connection
  try { connection = validateLiveMcpConnection(JSON.parse(raw.toString('utf8'))) }
  catch { throw new Error('Invalid live MCP connection file') }
  await new Promise<void>((done, fail) => {
    const socket = connect(connection.endpoint)
    const clientNonce = randomBytes(32).toString('hex')
    let challenged = false
    let authenticated = false, buffer = Buffer.alloc(0), inputBuffer = Buffer.alloc(0)
    const timeout = setTimeout(() => { socket.destroy(); fail(new Error('Live MCP authentication timed out')) }, 5000)
    const input = (bytes: Buffer) => {
      if (inputBuffer.length + bytes.length > LIVE_MCP_MAX_FRAME + 1 || socket.writableLength > 4 * LIVE_MCP_MAX_FRAME) { socket.destroy(); fail(new Error('Live MCP input limit exceeded')); return }
      inputBuffer = Buffer.concat([inputBuffer, bytes])
      let index: number
      while ((index = inputBuffer.indexOf(10)) !== -1) {
        socket.write(inputBuffer.subarray(0, index + 1))
        inputBuffer = inputBuffer.subarray(index + 1)
      }
    }
    const ended = () => {
      if (inputBuffer.length) socket.write(Buffer.concat([inputBuffer, Buffer.from('\n')]))
      socket.end()
    }
    const cleanup = () => {
      clearTimeout(timeout)
      process.stdin.removeListener('data', input)
      process.stdin.removeListener('end', ended)
      process.stdin.pause()
    }
    socket.on('connect', () => socket.write(`${JSON.stringify({ type: 'lexicon-live-mcp-hello', version: 1, nonce: clientNonce })}\n`))
    socket.on('error', () => { cleanup(); fail(new Error('Live MCP connection failed or expired')) })
    socket.on('close', () => { cleanup(); if (authenticated) done(); else fail(new Error('Live MCP authentication failed')) })
    socket.on('data', bytes => {
      if (buffer.length + bytes.length > LIVE_MCP_MAX_FRAME + 1) { socket.destroy(); fail(new Error('Live MCP response limit exceeded')); return }
      buffer = Buffer.concat([buffer, typeof bytes === 'string' ? Buffer.from(bytes) : bytes])
      let index: number
      while ((index = buffer.indexOf(10)) !== -1) {
        const line = buffer.subarray(0, index)
        buffer = buffer.subarray(index + 1)
        if (!authenticated) {
          try {
            const value = JSON.parse(line.toString())
            if (!challenged) {
              if (value.type !== 'lexicon-live-mcp-challenge' || !isAuthNonce(value.nonce) ||
                  !matchesProof(value.proof, authProof(connection.token, 'server', clientNonce, value.nonce))) throw new Error()
              challenged = true
              socket.write(`${JSON.stringify({ type: 'lexicon-live-mcp-auth', version: 1,
                proof: authProof(connection.token, 'client', clientNonce, value.nonce) })}\n`)
              continue
            }
            if (value.authenticated !== true) throw new Error()
          } catch { socket.destroy(); return }
          authenticated = true; clearTimeout(timeout)
          process.stdin.on('data', input); process.stdin.once('end', ended); process.stdin.resume()
        } else if (!process.stdout.write(Buffer.concat([line, Buffer.from('\n')]))) {
          socket.pause(); process.stdout.once('drain', () => socket.resume())
        }
      }
    })
  })
}
