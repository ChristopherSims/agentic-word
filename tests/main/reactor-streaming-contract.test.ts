/**
 * Native reactor contracts: provider routing (P1), terminal outcomes (N4) and
 * the final-response contract for tool chains (P3). The Rust bridge is mocked
 * so these assert the TypeScript consumer, not the transport.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { mkdtempSync, rmSync } from 'fs'
import { join } from 'path'
import { tmpdir } from 'os'
import type { BrowserWindow } from 'electron'
import { AgentBridge } from '../../src/main/agent-bridge'
import { reactorSupportsProvider } from '../../src/main/ai/reactor-routing'
import type { VcsEngine } from '../../src/main/vcs-engine'
import type { DocumentStore } from '../../src/main/document-store'

const harness = vi.hoisted(() => ({
  userData: '',
  rustAvailable: true,
  startResult: null as string | null,
  startCalls: [] as unknown[][],
  pollQueue: [] as Array<{ type: string; data: unknown } | 'waiting'>,
  provided: [] as unknown[][],
  aborted: [] as string[]
}))

vi.mock('electron', () => ({
  app: { getPath: () => harness.userData, getAppPath: () => harness.userData, isPackaged: false },
  safeStorage: { isEncryptionAvailable: () => true, encryptString: (value: string) => Buffer.from(value), decryptString: (value: Buffer) => value.toString() }
}))
vi.mock('../../src/main/rust-bridge', () => ({
  isRustAvailable: () => harness.rustAvailable,
  aiStartConversation: (...args: unknown[]) => {
    harness.startCalls.push(args)
    return harness.startResult
  },
  aiPollConversation: () => {
    const next = harness.pollQueue.length > 0 ? harness.pollQueue.shift() : 'waiting'
    return next
  },
  aiProvideToolResults: (...args: unknown[]) => {
    harness.provided.push(args)
    return true
  },
  aiAbortConversation: (id: string) => {
    harness.aborted.push(id)
    return true
  }
}))

type SendCall = [channel: string, data: Record<string, unknown>]
let bridge: AgentBridge
let send: ReturnType<typeof vi.fn>
const gateway = () => (bridge as unknown as { gateway: { post: (request: unknown) => Promise<Response> } }).gateway

const sse = (content: string) => new Response(
  `data: ${JSON.stringify({ choices: [{ delta: { content } }] })}\n\ndata: [DONE]\n\n`,
  { headers: { 'content-type': 'text/event-stream' } }
)
const events = (channel: string): Array<Record<string, unknown>> =>
  (send.mock.calls as SendCall[]).filter(([name]) => name === channel).map(([, data]) => data)
const only = (channel: string): Record<string, unknown> => {
  const matches = events(channel)
  expect(matches, `expected exactly one ${channel} event`).toHaveLength(1)
  return matches[0]
}

beforeEach(() => {
  harness.userData = mkdtempSync(join(tmpdir(), 'lexicon-reactor-contract-'))
  harness.rustAvailable = true
  harness.startResult = null
  harness.startCalls.length = 0
  harness.pollQueue.length = 0
  harness.provided.length = 0
  harness.aborted.length = 0
  vi.spyOn(console, 'log').mockImplementation(() => {})
  vi.spyOn(console, 'warn').mockImplementation(() => {})
  vi.spyOn(console, 'error').mockImplementation(() => {})
  send = vi.fn()
  bridge = new AgentBridge({} as VcsEngine, {} as DocumentStore)
  bridge.setMainWindow({ isDestroyed: () => false, webContents: { send } } as unknown as BrowserWindow)
  bridge.setConsent({ retainLocalChatHistory: true, remoteInference: true })
  bridge.configure({ endpoint: 'http://localhost:11434/v1/chat/completions', model: 'local-model' })
})

afterEach(() => {
  bridge.stopMnesis()
  vi.restoreAllMocks()
  rmSync(harness.userData, { recursive: true, force: true })
})

describe('native reactor provider routing (P1)', () => {
  it('keeps provider-native protocols on the TypeScript adapters', () => {
    expect(reactorSupportsProvider('anthropic', 'https://api.anthropic.com/v1/messages')).toBe(false)
    expect(reactorSupportsProvider('gemini', 'https://generativelanguage.googleapis.com/v1beta/models/gemini-2.5-flash:generateContent')).toBe(false)
    expect(reactorSupportsProvider('openai', 'https://api.openai.com/v1/chat/completions')).toBe(true)
    expect(reactorSupportsProvider('ollama-local', 'http://localhost:11434/v1/chat/completions')).toBe(true)
    expect(reactorSupportsProvider('custom', 'http://localhost:9000/v1/chat/completions')).toBe(true)
  })

  it('recognises provider-native endpoint shapes when the provider is unknown', () => {
    expect(reactorSupportsProvider(undefined, 'https://api.anthropic.com/v1/messages')).toBe(false)
    expect(reactorSupportsProvider('my-proxy', 'https://proxy.test/v1/messages?beta=true')).toBe(false)
    // Defence in depth: a catalogued OpenAI provider pointed at a native path
    // still needs the provider adapter.
    expect(reactorSupportsProvider('openai', 'https://proxy.test/v1/messages')).toBe(false)
    expect(reactorSupportsProvider(undefined, 'https://example.test/v1/chat/completions')).toBe(true)
  })

  it('does not start the reactor for Anthropic or Gemini runs', async () => {
    vi.spyOn(gateway(), 'post').mockResolvedValue(sse('TypeScript adapter reply'))
    for (const providerId of ['anthropic', 'gemini']) {
      bridge.configure({ providerId })
      harness.startCalls.length = 0
      await bridge.handleChatStream([{ role: 'user', content: 'Hello' }], { documentId: `doc-${providerId}` })
      expect(harness.startCalls, `${providerId} must not use the reactor`).toHaveLength(0)
      expect(events('agent-stream-done').at(-1)?.fullContent).toBe('TypeScript adapter reply')
    }
    expect(vi.mocked(gateway().post)).toHaveBeenCalled()
  })

  it('falls back to the TypeScript path when the reactor cannot start', async () => {
    bridge.configure({ providerId: 'openai' })
    harness.startResult = null
    vi.spyOn(gateway(), 'post').mockResolvedValue(sse('Fallback reply'))

    await bridge.handleChatStream([{ role: 'user', content: 'Hello' }], { documentId: 'doc-fallback' })

    expect(harness.startCalls).toHaveLength(1)
    expect(events('agent-stream-error')).toHaveLength(0)
    expect(only('agent-stream-done').fullContent).toBe('Fallback reply')
  })
})

describe('native reactor terminal outcomes (N4)', () => {
  it('uses the cumulative terminal content for display and retention', async () => {
    bridge.configure({ providerId: 'openai' })
    harness.startResult = 'conv_complete'
    harness.pollQueue.push(
      { type: 'token', data: 'I will check the document.' },
      'waiting',
      { type: 'token', data: '\n\nHere is the answer.' },
      { type: 'done', data: { fullContent: 'I will check the document.\n\nHere is the answer.', chainComplete: true, status: 'complete' } }
    )

    await bridge.handleChatStream(
      [{ role: 'user', content: 'Document question' }],
      { documentId: 'doc-complete', sessionId: 'chat-complete' }
    )

    expect(only('agent-stream-done')).toMatchObject({
      fullContent: 'I will check the document.\n\nHere is the answer.',
      chainComplete: true
    })
    expect(events('agent-stream-error')).toHaveLength(0)
    expect(bridge.getSessionMessages('chat-complete')).toEqual([
      { role: 'user', content: 'Document question' },
      { role: 'assistant', content: 'I will check the document.\n\nHere is the answer.' }
    ])
  })

  it('still finalizes an older terminal event that only carries chainComplete', async () => {
    bridge.configure({ providerId: 'openai' })
    harness.startResult = 'conv_legacy'
    harness.pollQueue.push(
      { type: 'token', data: 'Legacy reply' },
      { type: 'done', data: { fullContent: 'Legacy reply', chainComplete: true } }
    )

    await bridge.handleChatStream([{ role: 'user', content: 'Hello' }], { documentId: 'doc-legacy', sessionId: 'chat-legacy' })

    expect(only('agent-stream-done')).toMatchObject({ fullContent: 'Legacy reply', chainComplete: true })
    expect(bridge.getSessionMessages('chat-legacy').at(-1)).toEqual({ role: 'assistant', content: 'Legacy reply' })
  })

  it('executes reactor tool calls and keeps the text from every turn', async () => {
    bridge.configure({ providerId: 'openai' })
    bridge.registerTool({
      name: 'echo_probe',
      description: 'Echo a value',
      parameters: { type: 'object', properties: { value: { type: 'string' } }, required: ['value'] }
    }, async (args) => ({ echoed: args.value }))
    // Unclassified extension tools need edit consent; without it the run would
    // block on an approval prompt this harness never answers.
    bridge.setPermissions({ edit: true })
    harness.startResult = 'conv_tools'
    harness.pollQueue.push(
      { type: 'token', data: 'Checking the document.' },
      { type: 'tool_calls', data: [{ id: 'call_1', name: 'echo_probe', arguments: '{"value":"ok"}' }] },
      { type: 'token', data: '\n\nFinished.' },
      { type: 'done', data: { fullContent: 'Checking the document.\n\nFinished.', chainComplete: true, status: 'complete' } }
    )

    await bridge.handleChatStream([{ role: 'user', content: 'Check it' }], { documentId: 'doc-tools', sessionId: 'chat-tools' })

    expect(harness.provided).toHaveLength(1)
    expect(only('agent-stream-done')).toMatchObject({
      fullContent: 'Checking the document.\n\nFinished.',
      chainComplete: true
    })
    expect(bridge.getSessionMessages('chat-tools')).toEqual([
      { role: 'user', content: 'Check it' },
      { role: 'assistant', content: 'Checking the document.\n\nFinished.' }
    ])
  })

  it('reports partial output and failure instead of an empty success', async () => {
    bridge.configure({ providerId: 'openai' })
    harness.startResult = 'conv_failed'
    harness.pollQueue.push(
      { type: 'token', data: 'Partial answer' },
      { type: 'error', data: 'provider closed the stream' },
      { type: 'done', data: { fullContent: 'Partial answer', chainComplete: false, status: 'failed', error: 'provider closed the stream' } }
    )

    await bridge.handleChatStream([{ role: 'user', content: 'Question' }], { documentId: 'doc-failed', sessionId: 'chat-failed' })

    expect(only('agent-stream-error').error).toBe('provider closed the stream')
    expect(only('agent-stream-done')).toMatchObject({ fullContent: 'Partial answer', chainComplete: false })
    expect(bridge.getSessionMessages('chat-failed')).toEqual([{ role: 'user', content: 'Question' }])
  })

  it('marks a cancelled conversation as aborted without retaining it', async () => {
    bridge.configure({ providerId: 'openai' })
    harness.startResult = 'conv_cancelled'
    harness.pollQueue.push(
      { type: 'token', data: 'Working' },
      { type: 'done', data: { fullContent: 'Working', chainComplete: false, status: 'cancelled' } }
    )

    await bridge.handleChatStream([{ role: 'user', content: 'Question' }], { documentId: 'doc-cancelled', sessionId: 'chat-cancelled' })

    expect(only('agent-stream-done')).toMatchObject({ fullContent: 'Working', chainComplete: false, aborted: true })
    expect(bridge.getSessionMessages('chat-cancelled')).toEqual([{ role: 'user', content: 'Question' }])
  })

  it('surfaces a missing conversation as a failure rather than a null success', async () => {
    bridge.configure({ providerId: 'openai' })
    harness.startResult = 'conv_missing'
    harness.pollQueue.push({
      type: 'done',
      data: { fullContent: '', chainComplete: false, status: 'failed', error: 'Conversation conv_missing is no longer active' }
    })

    await bridge.handleChatStream([{ role: 'user', content: 'Question' }], { documentId: 'doc-missing', sessionId: 'chat-missing' })

    expect(only('agent-stream-error').error).toBe('Conversation conv_missing is no longer active')
    expect(only('agent-stream-done')).toMatchObject({ fullContent: '', chainComplete: false })
    expect(bridge.getSessionMessages('chat-missing')).toEqual([{ role: 'user', content: 'Question' }])
  })
})
