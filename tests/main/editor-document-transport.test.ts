import { describe, it, expect } from 'vitest'
import { EditorDocumentTransport } from '../../src/main/editor-document-transport'

describe('editor snapshot transport ownership', () => {
  it('refuses borrowed renderer/document replies and accepts the exact owner', async () => {
    let request: { id: string; documentId: string } | undefined
    const transport = new EditorDocumentTransport(() => 7, (_, value) => { request = value })
    const pending = transport.readSnapshot('document')
    const snapshot = { content: '<p>text</p>', model: { type: 'doc', content: [{ type: 'paragraph', content: [{ type: 'text', text: 'text' }] }] } }
    expect(transport.resolve(8, { ...request, snapshot })).toBe(false)
    expect(transport.resolve(7, { ...request, documentId: 'foreign', snapshot })).toBe(false)
    expect(transport.resolve(7, { ...request, snapshot })).toBe(true)
    expect(await pending).toEqual(snapshot)
    expect(transport.resolve(7, { ...request, snapshot })).toBe(false)
  })
  it('bounds requests and clears every waiter on disposal', async () => {
    const transport = new EditorDocumentTransport(() => 7, () => {})
    const pending = Array.from({ length: 16 }, () => transport.readSnapshot('document'))
    expect(await transport.readSnapshot('document')).toBeNull()
    transport.dispose()
    expect(await Promise.all(pending)).toEqual(Array(16).fill(null))
  })
})
