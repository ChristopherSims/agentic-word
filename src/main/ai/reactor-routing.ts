/**
 * Routing gate for the native conversation reactor.
 *
 * The reactor speaks one OpenAI-compatible dialect: Bearer authorization, a
 * `messages`/`tools` body and OpenAI SSE deltas. Anthropic and Gemini need a
 * different body, a different auth header and a different event shape, which
 * only the TypeScript adapters in `provider-adapter.ts` implement. Delegating
 * those runs to the reactor would post an OpenAI request to an incompatible
 * endpoint, so they must stay on the TypeScript path.
 */

const NATIVE_PROTOCOL_PROVIDERS = new Set(['anthropic', 'gemini'])

/** Endpoint paths that only the dedicated provider adapters can serve. */
const NATIVE_PROTOCOL_PATH = /\/v1\/messages(?:$|[?#/])|:generateContent(?:$|[?#])/i

export function reactorSupportsProvider(providerId?: string, endpoint?: string): boolean {
  if (NATIVE_PROTOCOL_PROVIDERS.has((providerId || '').trim().toLowerCase())) return false
  return !NATIVE_PROTOCOL_PATH.test(endpoint || '')
}
