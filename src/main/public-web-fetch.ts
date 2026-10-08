import { lookup } from 'dns/promises'
import { isIP } from 'net'
import { request as httpRequest } from 'http'
import { request as httpsRequest } from 'https'

export function isPublicAddress(address: string): boolean {
  const ip = address.toLowerCase().replace(/^\[|\]$/g, '')
  if (isIP(ip) === 4) {
    const [a, b] = ip.split('.').map(Number)
    return !(a === 0 || a === 10 || a === 127 || a >= 224 ||
      (a === 100 && b >= 64 && b <= 127) || (a === 169 && b === 254) ||
      (a === 172 && b >= 16 && b <= 31) || (a === 192 && [0, 168].includes(b)) ||
      (a === 198 && [18, 19, 51].includes(b)) || (a === 203 && b === 0))
  }
  // Only global unicast IPv6, excluding documentation, mapped and special ranges.
  return isIP(ip) === 6 && /^[23][0-9a-f]{3}:/.test(ip) &&
    !/^2001:(?:db8|0|2|10|20):/.test(ip)
}

/** Resolve, validate and pin each hop. Never let fetch follow an unchecked redirect. */
export interface PublicTextEvidence { requestedUrl: string; finalUrl: string; text: string; status: number }

export async function fetchPublicText(input: string, maxBytes = 2 * 1024 * 1024, signal?: AbortSignal): Promise<string> {
  return (await fetchPublicTextEvidence(input, maxBytes, signal)).text
}

export async function fetchPublicTextEvidence(input: string, maxBytes = 2 * 1024 * 1024, signal?: AbortSignal): Promise<PublicTextEvidence> {
  if (!Number.isInteger(maxBytes) || maxBytes < 1 || maxBytes > 2 * 1024 * 1024) throw new Error('Invalid web response budget')
  let url = new URL(input)
  const deadline = Date.now() + 15000
  for (let hop = 0; hop <= 4; hop++) {
    if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password) {
      throw new Error('Only public HTTP(S) URLs without credentials are allowed')
    }
    const host = url.hostname.replace(/^\[|\]$/g, '')
    signal?.throwIfAborted()
    const addresses = await new Promise<Array<{ address: string; family: number }>>((resolve, reject) => {
      const abort = () => reject(new DOMException('Web fetch cancelled', 'AbortError'))
      const timer = setTimeout(() => reject(new Error('Web fetch timed out')), Math.max(1, deadline - Date.now()))
      signal?.addEventListener('abort', abort, { once: true })
      lookup(host, { all: true }).then(resolve, reject).finally(() => {
        clearTimeout(timer)
        signal?.removeEventListener('abort', abort)
      })
    })
    signal?.throwIfAborted()
    if (!addresses.length || addresses.some((a) => !isPublicAddress(a.address))) {
      throw new Error('Blocked private, internal, or reserved destination')
    }
    const pinned = addresses[0]
    const result = await new Promise<{ status: number; location?: string; body: string }>((resolve, reject) => {
      const remaining = deadline - Date.now()
      if (remaining <= 0) return reject(new Error('Web fetch timed out'))
      const request = (url.protocol === 'https:' ? httpsRequest : httpRequest)(url, {
        headers: { 'User-Agent': 'Lexicon/1.0 (research agent)' },
        lookup: (_host, _options, callback) => callback(null, pinned.address, pinned.family)
      }, (response) => {
        const chunks: Buffer[] = []
        let bytes = 0
        response.on('data', (chunk: Buffer) => {
          bytes += chunk.length
          if (bytes > maxBytes) {
            response.destroy(new Error('Web response exceeds size limit'))
            return
          }
          chunks.push(chunk)
        })
        response.on('error', reject)
        response.on('end', () => resolve({
          status: response.statusCode ?? 0, location: response.headers.location,
          body: Buffer.concat(chunks).toString('utf8')
        }))
      })
      const abort = () => request.destroy(new DOMException('Web fetch cancelled', 'AbortError'))
      const timer = setTimeout(() => request.destroy(new Error('Web fetch timed out')), remaining)
      signal?.addEventListener('abort', abort, { once: true })
      request.once('close', () => {
        clearTimeout(timer)
        signal?.removeEventListener('abort', abort)
      })
      if (signal?.aborted) abort()
      request.setTimeout(remaining, () => request.destroy(new Error('Web fetch timed out')))
      request.on('error', reject)
      request.end()
    })
    if (result.status >= 300 && result.status < 400 && result.location) {
      url = new URL(result.location, url)
      continue
    }
    if (result.status < 200 || result.status >= 300) throw new Error(`HTTP ${result.status}`)
    return { requestedUrl: input, finalUrl: url.href, text: result.body, status: result.status }
  }
  throw new Error('Too many redirects')
}
