import type { GatewayRequest } from './request-gateway'
import { randomUUID } from 'crypto'

type Message = { role: string; content?: string; tool_call_id?: string; tool_calls?: Array<{ id: string; function: { name: string; arguments: string } }> }
export class NativeProviderAdapter {
  constructor(private readonly config: () => { providerId?: string; apiKey: string }) {}
  prepare(request: GatewayRequest): GatewayRequest {
    const config = this.config()
    if (!['anthropic', 'gemini'].includes(config.providerId || '')) return request
    const input = (request.body ? JSON.parse(request.body) : request.payload) as Record<string, any>
    if (!input || !Array.isArray(input.messages)) throw new Error('Native provider request requires messages')
    const calls = new Map<string, string>()
    for (const message of input.messages as Message[]) for (const call of message.tool_calls || []) calls.set(call.id, call.function.name)
    const messages = input.messages as Message[]
    const tools = (input.tools || []).map((tool: any) => tool.function)
    const headers: Record<string, string> = {}
    for (const [name, value] of Object.entries(request.headers || {})) {
      if (name.toLowerCase() !== 'authorization') headers[name] = value
    }
    if (config.providerId === 'anthropic') {
      const payload = {
        model: input.model, stream: input.stream === true,
        max_tokens: input.max_tokens || 4096, temperature: input.temperature ?? 0.7,
        system: messages.filter((message) => message.role === 'system').map((message) => message.content).join('\n'),
        messages: messages.filter((message) => message.role !== 'system').map((message) => ({
          role: message.role === 'assistant' ? 'assistant' : 'user',
          content: message.role === 'tool'
            ? [{ type: 'tool_result', tool_use_id: message.tool_call_id, content: message.content || '' }]
            : [
              ...(message.content ? [{ type: 'text', text: message.content }] : []),
              ...(message.tool_calls || []).map((call) => ({ type: 'tool_use', id: call.id, name: call.function.name, input: JSON.parse(call.function.arguments || '{}') }))
            ]
        })),
        ...(tools.length ? { tools: tools.map((tool: any) => ({ name: tool.name, description: tool.description, input_schema: tool.parameters })) } : {})
      }
      return { ...request, protocol: 'anthropic', body: undefined, payload, headers: { ...headers, 'x-api-key': config.apiKey, 'anthropic-version': '2023-06-01' } }
    }
    const endpoint = new URL(request.endpoint)
    if (input.stream === true) {
      endpoint.pathname = endpoint.pathname.replace(':generateContent', ':streamGenerateContent')
      endpoint.searchParams.set('alt', 'sse')
    }
    endpoint.searchParams.delete('key') // Keep credentials out of URLs and endpoint logs.
    const payload = {
      systemInstruction: { parts: [{ text: messages.filter((message) => message.role === 'system').map((message) => message.content).join('\n') }] },
      contents: messages.filter((message) => message.role !== 'system').map((message) => ({
        role: message.role === 'assistant' ? 'model' : 'user',
        parts: message.role === 'tool'
          ? [{ functionResponse: { name: calls.get(message.tool_call_id || '') || 'tool', response: { result: message.content || '' } } }]
          : [
            ...(message.content ? [{ text: message.content }] : []),
            ...(message.tool_calls || []).map((call) => ({ functionCall: { name: call.function.name, args: JSON.parse(call.function.arguments || '{}') } }))
          ]
      })),
      generationConfig: { temperature: input.temperature ?? 0.7, maxOutputTokens: input.max_tokens || 4096 },
      ...(tools.length ? { tools: [{ functionDeclarations: tools }] } : {})
    }
    return { ...request, protocol: 'gemini', endpoint: endpoint.toString(), body: undefined, payload, headers: { ...headers, 'x-goog-api-key': config.apiKey } }
  }

  async normalize(response: Response, provider = this.config().providerId): Promise<Response> {
    if (!response.ok || !['anthropic', 'gemini'].includes(provider || '')) return response
    const normalize = (data: any) => {
      const parts = provider === 'anthropic' ? data.content : data.candidates?.[0]?.content?.parts
      if (!Array.isArray(parts)) throw new Error('Invalid native provider completion')
      let content = ''
      const calls: unknown[] = []
      for (const part of parts) {
        if (typeof part.text === 'string') content += part.text
        const call = provider === 'anthropic' && part.type === 'tool_use' ? { name: part.name, args: part.input, id: part.id } : part.functionCall
        if (call) calls.push({ id: call.id || randomUUID(), type: 'function', function: { name: call.name, arguments: JSON.stringify(call.args || {}) } })
      }
      return { choices: [{ message: { role: 'assistant', content, tool_calls: calls } }] }
    }
    if (!response.headers.get('content-type')?.includes('text/event-stream')) {
      return Response.json(normalize(await response.json()))
    }
    if (!response.body) throw new Error('Native provider returned no stream')
    const decoder = new TextDecoder()
    const encoder = new TextEncoder()
    let buffer = ''
    let toolIndex = 0
    const stream = response.body.pipeThrough(new TransformStream<Uint8Array, Uint8Array>({
      transform(chunk, controller) {
        buffer += decoder.decode(chunk, { stream: true })
        if (buffer.length > 2 * 1024 * 1024) throw new Error('Provider SSE event is too large')
        const lines = buffer.split('\n')
        buffer = lines.pop() || ''
        for (const line of lines) {
          if (!line.startsWith('data:')) continue
          const value = line.slice(5).trim()
          if (!value || value === '[DONE]') continue
          const data = JSON.parse(value)
          if (data.type === 'error' || data.error) throw new Error('Native provider stream failed')
          const emit = (delta: Record<string, unknown>) => controller.enqueue(encoder.encode(`data: ${JSON.stringify({ choices: [{ delta }] })}\n\n`))
          if (provider === 'anthropic') {
            if (data.type === 'content_block_start' && data.content_block?.type === 'tool_use') {
              const block = data.content_block
              emit({ tool_calls: [{ index: data.index, id: block.id, type: 'function', function: { name: block.name, arguments: Object.keys(block.input || {}).length ? JSON.stringify(block.input) : '' } }] })
            } else if (data.delta?.type === 'text_delta') emit({ content: data.delta.text })
            else if (data.delta?.type === 'input_json_delta') emit({ tool_calls: [{ index: data.index, function: { arguments: data.delta.partial_json } }] })
          } else {
            for (const part of data.candidates?.[0]?.content?.parts || []) {
              if (part.text) emit({ content: part.text })
              if (part.functionCall) emit({ tool_calls: [{ index: toolIndex++, id: randomUUID(), type: 'function', function: {
                name: part.functionCall.name, arguments: JSON.stringify(part.functionCall.args || {})
              } }] })
            }
          }
        }
      },
      flush(controller) {
        if (buffer.trim()) throw new Error('Incomplete provider SSE event')
        controller.enqueue(encoder.encode('data: [DONE]\n\n'))
      }
    }))
    return new Response(stream, { headers: { 'Content-Type': 'text/event-stream' } })
  }
}
