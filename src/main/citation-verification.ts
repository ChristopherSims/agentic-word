import { hashDocumentContent } from '../shared/document-hash'
import { fetchPublicTextEvidence, type PublicTextEvidence } from './public-web-fetch'
import { Parser } from 'htmlparser2'

interface Source { id: string; url?: string; title?: string }
export interface CitationQuote { sourceId: string; text: string }
export interface CitationEvidence {
  sourceId: string
  status: 'retrieved' | 'unavailable' | 'unsupported'
  requestedUrl?: string
  finalUrl?: string
  decodedSourceHash?: string
  quotes: Array<{ text: string; found: boolean }>
}
const normalized = (text: string) => text.replace(/\s+/g, ' ').trim()
export function readableSourceText(html: string): string {
  const text: string[] = []
  let ignored = 0
  const breaks = new Set(['p', 'div', 'section', 'br', 'li', 'tr', 'td', 'h1', 'h2', 'h3'])
  const parser = new Parser({
    onopentag(name) {
      if (ignored || ['script', 'style', 'template'].includes(name)) ignored++
      else if (breaks.has(name)) text.push(' ')
    },
    onclosetag(name) {
      if (ignored) ignored--
      else if (breaks.has(name)) text.push(' ')
    },
    ontext(value) { if (!ignored) text.push(value) }
  }, { decodeEntities: true })
  parser.end(html)
  return normalized(text.join(''))
}

/** Retrieval/quotation evidence, never an assertion of truth or authorship. */
export async function verifyDocumentCitations(
  model: Record<string, unknown>, quotes: CitationQuote[] = [], signal?: AbortSignal,
  retrieve: (url: string, maxBytes: number, signal?: AbortSignal) => Promise<PublicTextEvidence> = fetchPublicTextEvidence
) {
  if (!Array.isArray(quotes) || quotes.length > 64 || quotes.some(q =>
    !q || typeof q.sourceId !== 'string' || typeof q.text !== 'string' || !normalized(q.text) || q.text.length > 2000)) {
    throw new Error('Invalid citation quotation budget')
  }
  const sources = new Map<string, Source>()
  const references = new Set<string>()
  const stack: unknown[] = [model]
  let visited = 0
  while (stack.length) {
    if (++visited > 25000) throw new Error('Citation model exceeds node budget')
    const node = stack.pop() as { type?: string; attrs?: Source & { sourceId?: string }; content?: unknown[] }
    if (!node || typeof node !== 'object') throw new Error('Invalid citation model')
    if (node.type === 'citationSource') {
      const source = node.attrs
      if (!source || !/^[a-zA-Z0-9_-]{1,128}$/.test(source.id) || sources.has(source.id)) throw new Error('Invalid citation source identity')
      sources.set(source.id, { id: source.id, url: source.url, title: source.title })
      if (sources.size > 32) throw new Error('Citation source budget exceeded')
    }
    if (node.type === 'citation' && node.attrs?.sourceId) references.add(node.attrs.sourceId)
    if (node.content) {
      if (!Array.isArray(node.content) || node.content.length + stack.length > 25000) throw new Error('Citation model exceeds node budget')
      for (const child of node.content) stack.push(child)
    }
  }
  if (quotes.some(quote => !sources.has(quote.sourceId))) throw new Error('Quotation source is absent from the document')
  const evidence: CitationEvidence[] = []
  for (const source of Array.from(sources.values())) {
    signal?.throwIfAborted()
    const matched = quotes.filter(quote => quote.sourceId === source.id)
    const result: CitationEvidence = { sourceId: source.id, status: 'unsupported',
      quotes: matched.map(quote => ({ text: quote.text, found: false })) }
    if (typeof source.url === 'string' && /^https?:\/\//i.test(source.url)) {
      result.requestedUrl = source.url
      try {
        const retrieved = await retrieve(source.url, 256 * 1024, signal)
        signal?.throwIfAborted()
        const text = readableSourceText(retrieved.text)
        result.status = 'retrieved'
        result.finalUrl = retrieved.finalUrl
        result.decodedSourceHash = hashDocumentContent(retrieved.text)
        result.quotes = matched.map(quote => ({ text: quote.text, found: text.includes(normalized(quote.text)) }))
      } catch (error) {
        if (signal?.aborted || (error as Error).name === 'AbortError') throw error
        result.status = 'unavailable'
      }
    }
    evidence.push(result)
  }
  return { modelHash: hashDocumentContent(JSON.stringify(model)), evidence,
    missingSourceIds: Array.from(references).filter(id => !sources.has(id)),
    limitation: 'Retrieval and exact normalized quotation matching do not verify truth, authorship, publication date or page locators.' }
}
