import { describe, expect, it } from 'vitest'
import { canonicalModelHTML, canonicalModelJSON } from '../../src/main/canonical-model'

const doc = (content: unknown[]) => ({ type: 'doc', content })
const paragraph = (content: unknown[]) => ({ type: 'paragraph', content })
type ProjectedNode = { content?: ProjectedNode[]; marks?: unknown[] }

describe('canonical inlinePageBreak validation and projection', () => {
  it('accepts and projects a marked inline page break deterministically', () => {
    const model = doc([paragraph([
      { type: 'text', text: 'Before' },
      { type: 'inlinePageBreak' },
      { type: 'text', text: 'After' }
    ])])
    expect(canonicalModelHTML(model)).toBe(
      '<p>Before<br data-inline-page-break="true">After</p>')
    const json = canonicalModelJSON(model) as ProjectedNode
    expect(json.content![0].content![1]).toEqual({ type: 'inlinePageBreak' })
  })

  it('retains supported marks on the atom like hardBreak does', () => {
    const model = doc([paragraph([
      { type: 'text', text: 'A', marks: [{ type: 'bold' }] },
      { type: 'inlinePageBreak', marks: [{ type: 'bold' }] },
      { type: 'hardBreak', marks: [{ type: 'bold' }] }
    ])])
    const json = canonicalModelJSON(model) as ProjectedNode
    expect(json.content![0].content![1].marks).toEqual([{ type: 'bold' }])
    expect(json.content![0].content![2].marks).toEqual([{ type: 'bold' }])
    expect(canonicalModelHTML(model)).toContain('<strong><br data-inline-page-break="true"></strong>')
  })

  it('keeps ordinary hardBreak and legacy block pageBreak projections unchanged', () => {
    const model = doc([
      paragraph([{ type: 'text', text: 'A' }, { type: 'hardBreak' }, { type: 'text', text: 'B' }]),
      { type: 'pageBreak' }
    ])
    const html = canonicalModelHTML(model)
    expect(html).toContain('<p>A<br>B</p>')
    expect(html).toContain('data-page-break="true"')
    expect(html).not.toContain('data-inline-page-break')
  })

  it('rejects unknown attributes on the atom (fail closed)', () => {
    for (const attrs of [{ page: 1 }, { kind: 'manual' }, { blockId: 'x' }, { wordBlock: 0 }]) {
      expect(() => canonicalModelHTML(doc([paragraph([{ type: 'inlinePageBreak', attrs }])])))
        .toThrow('Unsupported canonical model attribute')
    }
  })

  it('rejects unknown node fields and content on the atom', () => {
    expect(() => canonicalModelHTML(doc([paragraph([
      { type: 'inlinePageBreak', content: [{ type: 'text', text: 'x' }] }])])))
      .toThrow()
    expect(() => canonicalModelHTML(doc([paragraph([
      { type: 'inlinePageBreak', bogus: true }])])))
      .toThrow('Unsupported canonical model field')
  })

  it('rejects unsupported mark types on the atom', () => {
    expect(() => canonicalModelHTML(doc([paragraph([
      { type: 'inlinePageBreak', marks: [{ type: 'noSuchMark' }] }])])))
      .toThrow('Unsupported canonical mark type')
  })

  it('rejects block-level placement of the inline atom', () => {
    expect(() => canonicalModelHTML(doc([{ type: 'inlinePageBreak' }]))).toThrow()
  })

  it('remains backward compatible with documents that have no inline breaks', () => {
    const model = doc([paragraph([{ type: 'text', text: 'plain' }])])
    expect(canonicalModelHTML(model)).toBe('<p>plain</p>')
    const json = canonicalModelJSON(model) as ProjectedNode
    expect(json.content![0].content).toEqual([{ type: 'text', text: 'plain' }])
  })
})
