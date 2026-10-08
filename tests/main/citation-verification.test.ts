import { describe, expect, it, vi } from 'vitest'
import { readableSourceText, verifyDocumentCitations } from '../../src/main/citation-verification'
import { hashDocumentContent } from '../../src/shared/document-hash'

const model = { type: 'doc', content: [
  { type: 'citationSource', attrs: { id: 'source', url: 'https://example.com/article' } },
  { type: 'paragraph', content: [{ type: 'citation', attrs: { sourceId: 'source', locator: 'p. 4' } }] }
] }
describe('citation retrieval evidence', () => {
  it('checks actual retrieved text and records final URL/hash without asserting truth', async () => {
    const html = '<script>Made up quote</script><p>Real &amp; &#x71;uoted text.</p>'
    const retrieve = vi.fn().mockResolvedValue({ requestedUrl: 'https://example.com/article',
      finalUrl: 'https://example.com/final', text: html, status: 200 })
    const result = await verifyDocumentCitations(model, [
      { sourceId: 'source', text: 'Real & quoted text.' }, { sourceId: 'source', text: 'Made up quote' }
    ], undefined, retrieve)
    expect(result.modelHash).toBe(hashDocumentContent(JSON.stringify(model)))
    expect(result.evidence[0]).toMatchObject({ status: 'retrieved', finalUrl: 'https://example.com/final',
      decodedSourceHash: hashDocumentContent(html), quotes: [{ found: true }, { found: false }] })
    expect(result.limitation).toContain('do not verify truth')
  })
  it('never marks missing or unsupported sources as verified', async () => {
    const result = await verifyDocumentCitations({ type: 'doc', content: [
      { type: 'citationSource', attrs: { id: 'offline', url: 'mailto:author@example.com' } },
      { type: 'citation', attrs: { sourceId: 'absent' } }
    ] })
    expect(result.missingSourceIds).toEqual(['absent'])
    expect(result.evidence[0].status).toBe('unsupported')
  })
  it('reports fetch refusals as unavailable without propagating response/private diagnostics', async () => {
    const result = await verifyDocumentCitations(model, [], undefined, vi.fn().mockRejectedValue(new Error('private response')))
    expect(result.evidence[0].status).toBe('unavailable')
    expect(JSON.stringify(result)).not.toContain('private response')
  })
  it('refuses fabricated, duplicate and excess evidence requests before network activity', async () => {
    const fetch = vi.fn()
    await expect(verifyDocumentCitations(model, [{ sourceId: 'fabricated', text: 'quote' }], undefined, fetch)).rejects.toThrow('absent')
    await expect(verifyDocumentCitations({ type: 'doc', content: [model.content[0], model.content[0]] }, [], undefined, fetch)).rejects.toThrow('identity')
    expect(fetch).not.toHaveBeenCalled()
    expect(readableSourceText('<!-- hidden -->Text &#99999999;')).toBe('Text \ufffd')
  })
  it('propagates cancellation rather than minting unavailable-source evidence', async () => {
    const controller = new AbortController()
    controller.abort()
    await expect(verifyDocumentCitations(model, [], controller.signal, vi.fn())).rejects.toThrow()
  })
})
