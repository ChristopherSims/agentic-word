import { describe, expect, it } from 'vitest'
import { canonicalModelHTML, canonicalModelJSON } from '../../src/main/canonical-model'

const doc = (content: unknown[]) => ({ type: 'doc', content })
const paragraph = (content: unknown[]) => ({ type: 'paragraph', content })
type ProjectedNode = { content?: ProjectedNode[]; marks?: unknown[] }

describe('canonical wordTab validation and projection', () => {
  it('accepts and projects a marked body tab deterministically', () => {
    const model = doc([paragraph([
      { type: 'text', text: 'Before' },
      { type: 'wordTab' },
      { type: 'text', text: 'After' }
    ])])
    expect(canonicalModelHTML(model)).toBe(
      '<p>Before<span data-word-tab="true">\t</span>After</p>')
    const json = canonicalModelJSON(model) as ProjectedNode
    expect(json.content![0].content![1]).toEqual({ type: 'wordTab' })
  })

  it('retains supported marks on the atom like hardBreak does', () => {
    const model = doc([paragraph([
      { type: 'text', text: 'A', marks: [{ type: 'bold' }] },
      { type: 'wordTab', marks: [{ type: 'bold' }] }
    ])])
    const json = canonicalModelJSON(model) as ProjectedNode
    expect(json.content![0].content![1].marks).toEqual([{ type: 'bold' }])
    expect(canonicalModelHTML(model)).toContain('<strong><span data-word-tab="true">\t</span></strong>')
  })

  it('rejects unknown attributes on the atom (fail closed)', () => {
    for (const attrs of [{ width: 720 }, { defaultStop: true }, { source: 'import' }, { wordBlock: 0 }]) {
      expect(() => canonicalModelHTML(doc([paragraph([{ type: 'wordTab', attrs }])])))
        .toThrow('Unsupported canonical model attribute')
    }
  })

  it('rejects unknown node fields and content on the atom', () => {
    expect(() => canonicalModelHTML(doc([paragraph([
      { type: 'wordTab', content: [{ type: 'text', text: '\t' }] }])])))
      .toThrow()
    expect(() => canonicalModelHTML(doc([paragraph([
      { type: 'wordTab', bogus: true }])])))
      .toThrow('Unsupported canonical model field')
  })

  it('rejects unsupported mark types on the atom', () => {
    expect(() => canonicalModelHTML(doc([paragraph([
      { type: 'wordTab', marks: [{ type: 'noSuchMark' }] }])])))
      .toThrow('Unsupported canonical mark type')
  })

  it('rejects block-level placement of the inline atom', () => {
    expect(() => canonicalModelHTML(doc([{ type: 'wordTab' }]))).toThrow()
  })

  it('keeps plain literal tabs as ordinary text, never wordTab', () => {
    const model = doc([paragraph([{ type: 'text', text: 'A\tB' }])])
    expect(canonicalModelHTML(model)).toBe('<p>A\tB</p>')
    const json = canonicalModelJSON(model) as ProjectedNode
    expect(json.content![0].content).toEqual([{ type: 'text', text: 'A\tB' }])
  })

  it('remains backward compatible with documents that have no tabs', () => {
    const model = doc([paragraph([{ type: 'text', text: 'plain' }])])
    expect(canonicalModelHTML(model)).toBe('<p>plain</p>')
    const json = canonicalModelJSON(model) as ProjectedNode
    expect(json.content![0].content).toEqual([{ type: 'text', text: 'plain' }])
  })
})
