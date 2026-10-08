import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { EventEmitter } from 'events'
const mocks = vi.hoisted(() => ({ lookup: vi.fn(), request: vi.fn() }))
vi.mock('dns/promises', () => ({ lookup: mocks.lookup }))
vi.mock('https', () => ({ request: mocks.request }))
vi.mock('http', () => ({ request: mocks.request }))
import { fetchPublicTextEvidence } from '../../src/main/public-web-fetch'

beforeEach(() => { vi.clearAllMocks(); mocks.lookup.mockResolvedValue([{ address: '8.8.8.8', family: 4 }]) })
afterEach(() => vi.useRealTimers())
function respond(status: number, body: string, location?: string) {
  mocks.request.mockImplementationOnce((_url, options, callback) => {
    const request = new EventEmitter() as EventEmitter & { end(): void; setTimeout(): void; destroy(error: Error): void }
    request.setTimeout = () => {}
    request.destroy = error => { request.emit('error', error); request.emit('close') }
    request.end = () => {
      const response = new EventEmitter() as EventEmitter & { statusCode: number; headers: unknown; destroy(error: Error): void }
      response.statusCode = status; response.headers = { location }
      response.destroy = error => { response.emit('error', error); request.emit('close') }
      callback(response)
      queueMicrotask(() => { response.emit('data', Buffer.from(body)); response.emit('end'); request.emit('close') })
    }
    options.lookup('example.com', {}, (_error: Error | null, address: string) => expect(address).toBe('8.8.8.8'))
    return request
  })
}
describe('public source retrieval boundaries', () => {
  it('records verified redirect destination and pins DNS without carrying credentials', async () => {
    respond(302, '', '/final'); respond(200, 'source')
    expect(await fetchPublicTextEvidence('https://example.com/start')).toMatchObject({
      requestedUrl: 'https://example.com/start', finalUrl: 'https://example.com/final', text: 'source', status: 200
    })
    expect(mocks.request.mock.calls[0][1].headers).not.toHaveProperty('Authorization')
  })
  it('refuses redirect/private DNS and credentials before contacting the destination', async () => {
    respond(302, '', 'http://internal.example/')
    mocks.lookup.mockResolvedValueOnce([{ address: '8.8.8.8', family: 4 }]).mockResolvedValueOnce([{ address: '127.0.0.1', family: 4 }])
    await expect(fetchPublicTextEvidence('https://example.com')).rejects.toThrow('private')
    expect(mocks.request).toHaveBeenCalledTimes(1)
    await expect(fetchPublicTextEvidence('https://user:password@example.com')).rejects.toThrow('credentials')
  })
  it('refuses oversized responses and invalid budgets', async () => {
    respond(200, 'too large')
    await expect(fetchPublicTextEvidence('https://example.com', 3)).rejects.toThrow('size limit')
    await expect(fetchPublicTextEvidence('https://example.com', 0)).rejects.toThrow('budget')
  })
  it('cancels before DNS/network work when the owning run was cancelled', async () => {
    const controller = new AbortController(); controller.abort()
    await expect(fetchPublicTextEvidence('https://example.com', 1024, controller.signal)).rejects.toThrow()
    expect(mocks.lookup).not.toHaveBeenCalled()
  })
})
