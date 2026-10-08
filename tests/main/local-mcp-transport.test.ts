import { afterEach, afterAll, beforeAll, describe, expect, it } from 'vitest'
import { build } from 'esbuild'
import { mkdtemp, readFile, access, rm } from 'fs/promises'
import { tmpdir } from 'os'
import { join, resolve } from 'path'
import { connect } from 'net'
import { spawn, type ChildProcessWithoutNullStreams } from 'child_process'
import { LocalMcpTransport } from '../../src/main/local-mcp-transport'
import { LiveEditorMcpCoordinator } from '../../src/main/live-editor-mcp'
import { liveRevisionFor } from '../../src/shared/live-editor-mcp'
import type { LiveMcpConnection } from '../../src/shared/live-mcp-connection'
import { authProof, matchesProof } from '../../src/main/local-mcp-auth'

const owned: Array<{ server: LocalMcpTransport; directory: string }> = []
let clientDirectory: string, clientEntry: string
beforeAll(async () => {
  clientDirectory = await mkdtemp(join(tmpdir(), 'lexicon-mcp-client-'))
  clientEntry = join(clientDirectory, 'stdio.cjs')
  await build({
    stdin: { contents: `import { runLiveMcpStdio } from ${JSON.stringify(resolve('src/main/live-mcp-stdio.ts'))};
runLiveMcpStdio(process.argv[2]).catch(() => process.exit(1));`, loader: 'ts', resolveDir: resolve('.') },
    outfile: clientEntry, bundle: true, platform: 'node', format: 'cjs'
  })
})
afterAll(async () => { if (clientDirectory) await rm(clientDirectory, { recursive: true, force: true }) })
afterEach(async () => {
  for (const item of owned.splice(0)) { await item.server.stop(); await rm(item.directory, { recursive: true, force: true }) }
})
async function fixture(factory: ConstructorParameters<typeof LocalMcpTransport>[0]) {
  const directory = await mkdtemp(join(tmpdir(), 'lexicon-local-mcp-'))
  const server = new LocalMcpTransport(factory)
  owned.push({ server, directory })
  const started = await server.start(directory, 'document')
  const connection = JSON.parse(await readFile(started.connectionFile, 'utf8')) as LiveMcpConnection
  return { server, connection, ...started }
}
function client(connectionFile: string) {
  const child = spawn(process.execPath, [clientEntry, connectionFile], { stdio: 'pipe' })
  let buffer = '', errors = ''
  const responses = new Map<number, (value: any) => void>()
  child.stderr.on('data', bytes => { errors += String(bytes) })
  child.stdout.on('data', bytes => {
    buffer += String(bytes)
    let index: number
    while ((index = buffer.indexOf('\n')) !== -1) {
      const value = JSON.parse(buffer.slice(0, index)); buffer = buffer.slice(index + 1)
      const waiter = responses.get(value.id)
      if (waiter) { responses.delete(value.id); waiter(value) }
    }
  })
  let id = 0
  return { child, errors: () => errors, call: (method: string, params?: unknown) => new Promise<any>((done, fail) => {
    const requestId = ++id
    const timeout = setTimeout(() => { responses.delete(requestId); fail(new Error(`MCP request ${requestId} timed out`)) }, 10000)
    responses.set(requestId, value => { clearTimeout(timeout); done(value) })
    child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id: requestId, method, params })}\n`)
  }), cancel: (requestId: number) => child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', method: 'notifications/cancelled', params: { requestId } })}\n`) }
}
async function close(child: ChildProcessWithoutNullStreams) {
  if (child.exitCode !== null) return
  await new Promise<void>(done => { child.once('close', () => done()); child.stdin.end() })
}

describe('authenticated external live MCP stdio', () => {
  it('binds proofs to both nonces and direction without exposing the key', () => {
    const key = 'a'.repeat(64), client = 'b'.repeat(64), server = 'c'.repeat(64)
    const proof = authProof(key, 'client', client, server)
    expect(matchesProof(proof, authProof(key, 'server', client, server))).toBe(false)
    expect(matchesProof(proof, authProof(key, 'client', client, 'd'.repeat(64)))).toBe(false)
    expect(proof).not.toContain(key)
  })
  it('reserves enablement before asynchronous filesystem work', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'lexicon-local-mcp-'))
    const server = new LocalMcpTransport(() => ({ handleMessage: async () => null, dispose: () => {} }))
    owned.push({ server, directory })
    const started = server.start(directory, 'document')
    await expect(server.start(directory, 'foreign')).rejects.toThrow('already enabled')
    await started
  })
  it('refuses unauthenticated/wrong-token sockets before creating a coordinator and removes its credential on stop', async () => {
    let created = 0
    const fixtureValue = await fixture(() => { created++; return { handleMessage: async () => null, dispose: () => {} } })
    const socket = connect(fixtureValue.connection.endpoint)
    await new Promise<void>(done => {
      const nonce = 'b'.repeat(64)
      socket.once('connect', () => socket.write(`${JSON.stringify({ type: 'lexicon-live-mcp-hello', version: 1, nonce })}\n`))
      socket.once('data', data => {
        const challenge = JSON.parse(data.toString())
        socket.write(`${JSON.stringify({ type: 'lexicon-live-mcp-auth', version: 1,
          proof: authProof('0'.repeat(64), 'client', nonce, challenge.nonce) })}\n`)
      })
      socket.once('error', () => {})
      socket.once('close', () => done())
    })
    expect(created).toBe(0)
    await fixtureValue.server.stop()
    await expect(access(fixtureValue.connectionFile)).rejects.toThrow()
  })
  it('routes a built external process to canonical reads and acknowledged edits, not detached state', async () => {
    let content = '<p>Before</p>'
    const fixtureValue = await fixture(() => {
      const coordinator = new LiveEditorMcpCoordinator({
        readDocument: async id => id === 'document' ? content : null,
        readSnapshot: async id => id === 'document' ? { content, model: { type: 'doc', content: [{ type: 'paragraph', content: [{ type: 'text', text: content.includes('After') ? 'After' : 'Before' }] }] } } : null,
        sendApply: request => { content = '<p>After</p>'; coordinator.resolveReceipt(request.requestId, { status: 'applied', affected: 1, snapshotHash: liveRevisionFor(content) }) },
        sendCancel: () => {}
      })
      return { handleMessage: line => coordinator.handleMessage(line), dispose: () => coordinator.dispose() }
    })
    const external = client(fixtureValue.connectionFile)
    try {
      expect((await external.call('initialize')).result.serverInfo.name).toBe('agentic-word-live-mcp')
      const attach = await external.call('tools/call', { name: 'live_document_attach', arguments: { documentId: 'document' } })
      expect(attach.result.canonical).toBe(true)
      const foreign = await external.call('tools/call', { name: 'live_document_attach', arguments: { documentId: 'foreign' } })
      expect(foreign.result.isError).toBe(true)
      const edit = await external.call('tools/call', { name: 'live_document_mutate', arguments: {
        sessionId: attach.result.sessionId, baseRevision: attach.result.revision,
        operation: { name: 'document_replace', arguments: { search: 'Before', replace: 'After' } }
      } })
      expect(edit.result.acknowledged).toBe(true)
      expect(content).toBe('<p>After</p>')
      expect(external.errors()).not.toContain(fixtureValue.connection.token)
    } finally { await close(external.child) }
  })
  it('cancels a request waiting for review and isolates simultaneous client sessions', async () => {
    let pending!: () => void
    const dispatched = new Promise<void>(done => { pending = done })
    const fixtureValue = await fixture(() => {
      const coordinator = new LiveEditorMcpCoordinator({
        readDocument: async () => '<p>Before</p>', sendApply: () => pending(), sendCancel: () => {}
      })
      return {
        handleMessage: line => coordinator.handleMessage(line),
        cancelMessage: line => coordinator.cancelSession(JSON.parse(line).params.arguments.sessionId),
        dispose: () => coordinator.dispose()
      }
    })
    const first = client(fixtureValue.connectionFile), second = client(fixtureValue.connectionFile)
    try {
      const attach = await first.call('tools/call', { name: 'live_document_attach', arguments: { documentId: 'document' } })
      const stolen = await second.call('tools/call', { name: 'live_document_read', arguments: { sessionId: attach.result.sessionId } })
      expect(stolen.result.isError).toBe(true)
      const edit = first.call('tools/call', { name: 'live_document_mutate', arguments: {
        sessionId: attach.result.sessionId, baseRevision: attach.result.revision,
        operation: { name: 'document_replace', arguments: { search: 'Before', replace: 'After' } }
      } })
      await dispatched
      const queued = first.call('ping')
      first.cancel(3)
      expect((await queued).error.code).toBe(-32800)
      first.cancel(2)
      expect((await edit).result.code).toBe('edit_rejected')
    } finally { await close(first.child); await close(second.child) }
  })
})
