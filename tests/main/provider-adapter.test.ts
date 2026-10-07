import { describe, expect, it } from 'vitest'
import { NativeProviderAdapter } from '../../src/main/ai/provider-adapter'

describe('native runtime provider contracts', () => {
  it('translates Anthropic auth, system messages and tool receipts', async () => {
    const adapter = new NativeProviderAdapter(() => ({ providerId: 'anthropic', apiKey: 'fixture' }))
    const prepared = adapter.prepare({
      endpoint: 'https://api.anthropic.com/v1/messages', headers: { Authorization: 'Bearer fixture' },
      payload: { model: 'claude', messages: [
        { role: 'system', content: 'instructions' }, { role: 'user', content: 'edit' },
        { role: 'assistant', tool_calls: [{ id: 'call1', function: { name: 'edit', arguments: '{"text":"yes"}' } }] },
        { role: 'tool', tool_call_id: 'call1', content: '{"applied":true}' }
      ] }
    })
    expect(prepared.headers?.Authorization).toBeUndefined()
    expect(prepared.headers?.['x-api-key']).toBe('fixture')
    const payload = prepared.payload as any
    expect(payload.system).toBe('instructions')
    expect(payload.messages[1].content[0].input).toEqual({ text: 'yes' })
    expect(payload.messages[2].content[0].tool_use_id).toBe('call1')
    const result = await adapter.normalize(Response.json({ content: [{ type: 'text', text: 'done' }, { type: 'tool_use', id: 'next', name: 'edit', input: { text: 'next' } }] }))
    expect((await result.json()).choices[0].message.tool_calls[0].function.arguments).toBe('{"text":"next"}')
  })
  it('normalizes fragmented Anthropic stream text and tool arguments', async () => {
    const adapter = new NativeProviderAdapter(() => ({ providerId: 'anthropic', apiKey: 'fixture' }))
    const events = [
      { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'Hello' } },
      { type: 'content_block_start', index: 1, content_block: { type: 'tool_use', id: 'call', name: 'edit', input: {} } },
      { type: 'content_block_delta', index: 1, delta: { type: 'input_json_delta', partial_json: '{"text":' } },
      { type: 'content_block_delta', index: 1, delta: { type: 'input_json_delta', partial_json: '"yes"}' } }
    ].map((event) => `data: ${JSON.stringify(event)}\n\n`).join('')
    const bytes = new TextEncoder().encode(events)
    const source = new ReadableStream<Uint8Array>({ start(controller) {
      for (let i = 0; i < bytes.length; i += 7) controller.enqueue(bytes.slice(i, i + 7))
      controller.close()
    } })
    const normalized = await adapter.normalize(new Response(source, { headers: { 'Content-Type': 'text/event-stream' } }))
    const deltas = (await normalized.text()).split('\n').filter((line) => line.startsWith('data: {')).map((line) => JSON.parse(line.slice(6)).choices[0].delta)
    expect(deltas[0].content).toBe('Hello')
    expect(deltas.slice(1).map((delta) => delta.tool_calls[0].function.arguments).join('')).toBe('{"text":"yes"}')
  })
  it('uses Gemini SSE and header auth, then normalizes tool calls', async () => {
    const adapter = new NativeProviderAdapter(() => ({ providerId: 'gemini', apiKey: 'fixture' }))
    const prepared = adapter.prepare({ endpoint: 'https://generativelanguage.googleapis.com/v1beta/models/gemini:generateContent?key=fixture',
      payload: { model: 'gemini', stream: true, messages: [{ role: 'user', content: 'hello' }] } })
    expect(prepared.endpoint).toContain(':streamGenerateContent?alt=sse')
    expect(prepared.endpoint).not.toContain('fixture')
    expect(prepared.headers?.['x-goog-api-key']).toBe('fixture')
    const result = await adapter.normalize(Response.json({ candidates: [{ content: { parts: [{ text: 'hello' }, { functionCall: { name: 'edit', args: { value: 1 } } }] } }] }))
    expect((await result.json()).choices[0].message.content).toBe('hello')
  })
})
