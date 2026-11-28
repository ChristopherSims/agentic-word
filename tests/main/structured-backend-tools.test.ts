import { describe, expect, it } from 'vitest'
import { Extension } from '@tiptap/core'
import { getSchema } from '@tiptap/core'
import { StarterKit } from '../../src/shared/editor-starter-kit'
import { Table } from '@tiptap/extension-table'
import { TableRow } from '@tiptap/extension-table-row'
import { TableCell } from '@tiptap/extension-table-cell'
import { TableHeader } from '@tiptap/extension-table-header'
import {
  applyStructuredEdits, createSchemaValidator, structuredEditToolSchema,
  type CanonicalNode, type StructuredEditBackend
} from '../../src/shared/structured-backend-tools'

// Test schema mirrors the canonical table/heading surface plus block identities;
// the production wiring injects the canonical schema from main/canonical-model.ts.
const TestBlockIds = Extension.create({
  name: 'testBlockIds',
  addGlobalAttributes() {
    return [{
      types: ['paragraph', 'heading', 'table', 'tableRow', 'tableCell', 'tableHeader'],
      attributes: { blockId: { default: null } }
    }]
  }
})
const schema = getSchema([StarterKit.configure({ heading: { levels: [1, 2, 3] } }), Table, TableRow, TableCell, TableHeader, TestBlockIds])
const backend = createSchemaValidator(schema)

const heading = (blockId: string, level: number, text: string): CanonicalNode =>
  ({ type: 'heading', attrs: { blockId, level }, content: [{ type: 'text', text }] })
const paragraph = (blockId: string, text: string): CanonicalNode =>
  ({ type: 'paragraph', attrs: { blockId }, content: [{ type: 'text', text }] })
const cell = (text: string, attrs: Record<string, unknown> = {}): CanonicalNode =>
  ({ type: 'tableCell', attrs: { blockId: null, ...attrs }, content: [{ type: 'paragraph', attrs: { blockId: null }, content: [{ type: 'text', text }] }] })
const row = (...cells: CanonicalNode[]): CanonicalNode => ({ type: 'tableRow', attrs: { blockId: null }, content: cells })
const table = (blockId: string, ...rows: CanonicalNode[]): CanonicalNode => ({ type: 'table', attrs: { blockId }, content: rows })

function doc(...blocks: CanonicalNode[]): CanonicalNode {
  return { type: 'doc', content: blocks }
}
function requestFor(model: CanonicalNode, ops: unknown[]) {
  return { baseModelHash: backend.hashModel(model), ops }
}

describe('structured backend table mutations', () => {
  const base = doc(
    heading('h1', 1, 'Title'),
    table('t1', row(cell('a'), cell('b')), row(cell('c'), cell('d'))),
    paragraph('p1', 'after')
  )

  it('inserts and deletes rows by exact table identity', () => {
    const result = applyStructuredEdits(base, requestFor(base, [
      { op: 'table_insert_rows', target: { blockId: 't1' }, index: 1, count: 1 },
      { op: 'table_set_cell', target: { blockId: 't1' }, row: 1, column: 0, text: 'new' }
    ]), backend)
    expect(result.status).toBe('applied')
    const t = result.model!.content![1]
    expect(t.content).toHaveLength(3)
    expect(JSON.stringify(t.content![1])).toContain('new')
    // New nodes carry null identities for the renderer normalizer.
    expect(t.content![1].attrs?.blockId).toBeNull()
    const removed = applyStructuredEdits(result.model, { baseModelHash: result.modelHash!, ops: [
      { op: 'table_delete_rows', target: { blockId: 't1' }, index: 1, count: 1 }
    ] }, backend)
    expect(removed.status).toBe('applied')
    expect(removed.model!.content![1].content).toHaveLength(2)
    expect(result.receipts.map(r => r.status)).toEqual(['applied', 'applied'])
    expect(result.receipts[0].target).toBe('t1')
  })

  it('inserts and deletes columns, widening and shrinking colspans', () => {
    const spanned = doc(table('t1',
      row(cell('wide', { colspan: 2 }), cell('x')),
      row(cell('a'), cell('b'), cell('c'))
    ))
    const inserted = applyStructuredEdits(spanned, requestFor(spanned, [
      { op: 'table_insert_columns', target: { blockId: 't1' }, index: 1, count: 1 }
    ]), backend)
    expect(inserted.status).toBe('applied')
    const firstRow = inserted.model!.content![0].content![0]
    expect(firstRow.content![0].attrs?.colspan).toBe(3) // span widened, still rectangular
    expect(firstRow.content).toHaveLength(2)
    const deleted = applyStructuredEdits(inserted.model, { baseModelHash: inserted.modelHash!, ops: [
      { op: 'table_delete_columns', target: { blockId: 't1' }, index: 0, count: 2 }
    ] }, backend)
    expect(deleted.status).toBe('applied')
    expect(deleted.model!.content![0].content![0].content![0].attrs?.colspan).toBeUndefined() // shrunk back to 1
  })

  it('appends rows with -1 and refuses row deletion crossing live rowspans', () => {
    const spanned = doc(table('t1',
      row(cell('top', { rowspan: 2 }), cell('a')),
      row(cell('b'))
    ))
    const appended = applyStructuredEdits(spanned, requestFor(spanned, [
      { op: 'table_insert_rows', target: { blockId: 't1' }, index: -1, count: 1 }
    ]), backend)
    expect(appended.status).toBe('applied')
    expect(appended.model!.content![0].content).toHaveLength(3)
    expect(appended.model!.content![0].content![2].content).toHaveLength(2) // rowspan ended; full-width row
    const bad = applyStructuredEdits(spanned, requestFor(spanned, [
      { op: 'table_delete_rows', target: { blockId: 't1' }, index: 0, count: 1 }
    ]), backend)
    expect(bad.status).toBe('rejected')
    expect(bad.error).toContain('rowspan')
  })

  it('shrinks rowspans from kept rows when deleting covered rows', () => {
    const spanned = doc(table('t1',
      row(cell('top', { rowspan: 3 }), cell('a')),
      row(cell('b')),
      row(cell('c'))
    ))
    const result = applyStructuredEdits(spanned, requestFor(spanned, [
      { op: 'table_delete_rows', target: { blockId: 't1' }, index: 1, count: 1 }
    ]), backend)
    expect(result.status).toBe('applied')
    expect(result.model!.content![0].content![0].content![0].attrs?.rowspan).toBe(2)
  })

  it('deletes a top-level table and refuses deleting every row', () => {
    const removed = applyStructuredEdits(base, requestFor(base, [
      { op: 'table_delete', target: { blockId: 't1' } }
    ]), backend)
    expect(removed.status).toBe('applied')
    expect(removed.model!.content).toHaveLength(2)
    const bad = applyStructuredEdits(base, requestFor(base, [
      { op: 'table_delete_rows', target: { blockId: 't1' }, index: 0, count: 2 }
    ]), backend)
    expect(bad.status).toBe('rejected')
    expect(bad.error).toContain('table_delete')
  })
})

describe('structured backend section mutations', () => {
  const base = doc(
    heading('h1', 1, 'Alpha'),
    paragraph('p1', 'one'),
    heading('h2', 2, 'Alpha.One'),
    paragraph('p2', 'nested'),
    heading('h3', 1, 'Beta'),
    paragraph('p3', 'two')
  )

  it('replaces a section body up to the next equal-or-higher heading', () => {
    const result = applyStructuredEdits(base, requestFor(base, [
      { op: 'section_replace', target: { blockId: 'h1' }, blocks: [paragraph('x1', 'rewritten')] }
    ]), backend)
    expect(result.status).toBe('applied')
    const types = result.model!.content!.map(b => `${b.type}:${(b.attrs?.blockId as string) ?? ''}`)
    // h2/p2 are nested inside h1's section (level 2 > 1) and replaced too.
    expect(types).toEqual(['heading:h1', 'paragraph:x1', 'heading:h3', 'paragraph:p3'])
  })

  it('deletes only the addressed subsection', () => {
    const result = applyStructuredEdits(base, requestFor(base, [
      { op: 'section_delete', target: { blockId: 'h2' } }
    ]), backend)
    expect(result.status).toBe('applied')
    expect(result.model!.content!.map(b => b.attrs?.blockId)).toEqual(['h1', 'p1', 'h3', 'p3'])
  })

  it('inserts a new section after the target section ends', () => {
    const result = applyStructuredEdits(base, requestFor(base, [
      { op: 'section_insert_after', target: { blockId: 'h1' }, heading: { level: 1, text: 'Gamma' }, blocks: [paragraph('x1', 'fresh')] }
    ]), backend)
    expect(result.status).toBe('applied')
    const ids = result.model!.content!.map(b => b.attrs?.blockId ?? null)
    expect(ids.slice(0, 4)).toEqual(['h1', 'p1', 'h2', 'p2'])
    expect(result.model!.content![4].type).toBe('heading')
    expect(result.model!.content![4].attrs?.blockId).toBeNull() // assigned by renderer on apply
    expect(result.model!.content![6].attrs?.blockId).toBe('h3')
  })

  it('sets heading text and level within schema limits', () => {
    const result = applyStructuredEdits(base, requestFor(base, [
      { op: 'heading_set_text', target: { blockId: 'h3' }, text: 'Renamed' },
      { op: 'heading_set_level', target: { blockId: 'h3' }, level: 2 }
    ]), backend)
    expect(result.status).toBe('applied')
    const h = result.model!.content!.find(b => b.attrs?.blockId === 'h3')!
    expect(h.attrs?.level).toBe(2)
    expect(JSON.stringify(h.content)).toContain('Renamed')
    const badLevel = applyStructuredEdits(base, requestFor(base, [
      { op: 'heading_set_level', target: { blockId: 'h3' }, level: 6 }
    ]), backend)
    expect(badLevel.status).toBe('rejected')
    expect(badLevel.error).toContain('schema validation')
  })
})

describe('staleness, atomicity and validation', () => {
  const base = doc(heading('h1', 1, 'Title'), paragraph('p1', 'body'))

  it('reports stale when baseModelHash does not match the current model', () => {
    const result = applyStructuredEdits(base, { baseModelHash: '0'.repeat(64), ops: [
      { op: 'heading_set_text', target: { blockId: 'h1' }, text: 'x' }
    ] }, backend)
    expect(result.status).toBe('stale')
    expect(result.model).toBeUndefined()
  })

  it('rejects the whole batch when any op fails and never mutates the input', () => {
    const snapshot = JSON.stringify(base)
    const result = applyStructuredEdits(base, requestFor(base, [
      { op: 'heading_set_text', target: { blockId: 'h1' }, text: 'changed' },
      { op: 'table_set_cell', target: { blockId: 'missing' }, row: 0, column: 0, text: 'x' }
    ]), backend)
    expect(result.status).toBe('rejected')
    expect(result.receipts.map(r => r.status)).toEqual(['applied', 'rejected'])
    expect(result.error).toContain('op 1')
    expect(result.model).toBeUndefined()
    expect(JSON.stringify(base)).toBe(snapshot) // atomic: caller's model untouched
  })

  it('rejects unknown targets, unknown ops and malformed requests without fake success', () => {
    expect(applyStructuredEdits(base, requestFor(base, [
      { op: 'section_delete', target: { blockId: 'nope' } }
    ]), backend).status).toBe('rejected')
    expect(applyStructuredEdits(base, requestFor(base, [
      { op: 'rm_everything', target: { blockId: 'h1' } }
    ]), backend).status).toBe('rejected')
    expect(applyStructuredEdits(base, { ops: [] }, backend).status).toBe('invalid')
    expect(applyStructuredEdits(base, requestFor(base, []), backend).status).toBe('invalid')
    expect(applyStructuredEdits({ type: 'doc', content: [{ type: 'nope' }] }, requestFor(base, [
      { op: 'heading_set_text', target: { blockId: 'h1' }, text: 'x' }
    ]), backend).status).toBe('invalid')
  })

  it('fails closed on results the schema rejects (duplicate injected identities)', () => {
    const result = applyStructuredEdits(base, requestFor(base, [
      { op: 'section_replace', target: { blockId: 'h1' }, blocks: [paragraph('h1', 'duplicate id')] }
    ]), backend)
    expect(result.status).toBe('rejected')
    expect(result.error).toContain('schema validation')
  })

  it('hashes are exact: the applied model hash matches a recomputation', () => {
    const result = applyStructuredEdits(base, requestFor(base, [
      { op: 'heading_set_text', target: { blockId: 'h1' }, text: 'v2' }
    ]), backend)
    expect(result.status).toBe('applied')
    expect(result.modelHash).toBe(backend.hashModel(result.model))
    expect(result.modelHash).not.toBe(backend.hashModel(base))
  })

  it('requires an injected backend', () => {
    expect(() => applyStructuredEdits(base, {}, undefined as unknown as StructuredEditBackend)).toThrow('injected')
  })
})

describe('advertised tool contract', () => {
  it('advertises only implemented operations with required identity fields', () => {
    const tool = structuredEditToolSchema()
    expect(tool.name).toBe('structured_document_edit')
    expect(tool.parameters.required).toEqual(['baseModelHash', 'ops'])
    const ops = (tool.parameters.properties.ops.items.properties.op as { enum: string[] }).enum
    expect(ops).toContain('table_insert_rows')
    expect(ops).toContain('section_replace')
    expect(tool.parameters.properties.ops.items.required).toEqual(['op', 'target'])
  })
})
