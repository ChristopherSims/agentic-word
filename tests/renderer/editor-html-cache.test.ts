import { describe, it, expect, vi } from 'vitest'
import type { Node as PMNode } from '@tiptap/pm/model'
import { createHtmlSerializationCache } from '../../src/renderer/utils/editor-html-cache'

describe('editor HTML serialization cache (typing hot path)', () => {
  it('serializes only once while the document identity is unchanged', () => {
    const cache = createHtmlSerializationCache()
    const doc = { type: 'doc' } as unknown as PMNode
    const serializeDoc = vi.fn(() => '<p>hello</p>')
    // Same dispatch observed by onTransaction, onUpdate and the rAF pass
    expect(cache.serialize(doc, serializeDoc)).toBe('<p>hello</p>')
    expect(cache.serialize(doc, serializeDoc)).toBe('<p>hello</p>')
    expect(cache.serialize(doc, serializeDoc)).toBe('<p>hello</p>')
    expect(serializeDoc).toHaveBeenCalledTimes(1)
  })

  it('re-serializes when the document changes (never serves stale content)', () => {
    const cache = createHtmlSerializationCache()
    const docA = { v: 1 } as unknown as PMNode
    const docB = { v: 2 } as unknown as PMNode
    let html = '<p>a</p>'
    const serializeDoc = vi.fn(() => html)
    expect(cache.serialize(docA, serializeDoc)).toBe('<p>a</p>')
    html = '<p>ab</p>'
    expect(cache.serialize(docB, serializeDoc)).toBe('<p>ab</p>')
    expect(serializeDoc).toHaveBeenCalledTimes(2)
    // Going back to an older identity must not hit a stale entry either
    html = '<p>a!</p>'
    expect(cache.serialize(docA, serializeDoc)).toBe('<p>a!</p>')
    expect(serializeDoc).toHaveBeenCalledTimes(3)
  })

  it('reset() forces a fresh serialization', () => {
    const cache = createHtmlSerializationCache()
    const doc = {} as unknown as PMNode
    const serializeDoc = vi.fn(() => '<p>x</p>')
    cache.serialize(doc, serializeDoc)
    cache.reset()
    cache.serialize(doc, serializeDoc)
    expect(serializeDoc).toHaveBeenCalledTimes(2)
  })
})
