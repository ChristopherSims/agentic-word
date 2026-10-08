import { describe, expect, it } from 'vitest'
import { capturePlanningContext, formatPlanningContext } from '../../src/main/document-context-planner'

const heading = (blockId: string | null, level: number, text: string) =>
  ({ type: 'heading', attrs: { blockId, level }, content: [{ type: 'text', text }] })
const paragraph = (blockId: string | null, text: string) =>
  ({ type: 'paragraph', attrs: { blockId }, content: [{ type: 'text', text }] })
const cell = (text: string, attrs: Record<string, unknown> = {}) =>
  ({ type: 'tableCell', attrs: { blockId: null, ...attrs }, content: [{ type: 'paragraph', attrs: { blockId: null }, content: [{ type: 'text', text }] }] })
const row = (...cells: unknown[]) => ({ type: 'tableRow', attrs: { blockId: null }, content: cells })
const table = (blockId: string | null, ...rows: unknown[]) => ({ type: 'table', attrs: { blockId }, content: rows })

describe('document planning context capture', () => {
  it('captures the heading outline with exact block identities and table summaries', () => {
    const context = capturePlanningContext({ type: 'doc', content: [
      heading('h1', 1, 'Intro'),
      paragraph('p1', 'body text'),
      table('t1', row(cell('Name'), cell('Age')), row(cell('Ada', ), cell('36'))),
      heading('h2', 2, 'Details')
    ] })
    expect(context.outline).toEqual([
      { kind: 'heading', blockId: 'h1', level: 1, text: 'Intro', blockIndex: 0 },
      { kind: 'heading', blockId: 'h2', level: 2, text: 'Details', blockIndex: 3 }
    ])
    expect(context.tables).toEqual([{
      blockId: 't1', blockIndex: 2, rows: 2, columns: 2, headerPreview: ['Name', 'Age']
    }])
    expect(context.stats.topLevelBlocks).toBe(4)
    expect(context.truncated).toEqual({ outline: false, tables: false, text: false, nodes: false })
  })

  it('treats colspan as width and reports missing identities as null', () => {
    const context = capturePlanningContext({ type: 'doc', content: [
      table(null, row(cell('wide', { colspan: 2 }), cell('x')), row(cell('a'), cell('b'), cell('c')))
    ] })
    expect(context.tables[0].columns).toBe(3)
    expect(context.tables[0].blockId).toBeNull()
  })

  it('honors outline and table budgets with explicit truncation flags', () => {
    const blocks: unknown[] = Array.from({ length: 10 }, (_, i) => heading(`h${i}`, 1, `Heading ${i}`))
    blocks.push(table('t0', row(cell('a'))), table('t1', row(cell('b'))))
    const context = capturePlanningContext({ type: 'doc', content: blocks }, { maxOutlineEntries: 3, maxTables: 1 })
    expect(context.outline).toHaveLength(3)
    expect(context.tables).toHaveLength(1)
    expect(context.truncated.outline).toBe(true)
    expect(context.truncated.tables).toBe(true)
  })

  it('caps collected text and previews within budget', () => {
    const context = capturePlanningContext({ type: 'doc', content: [
      heading('h1', 1, 'x'.repeat(500)),
      paragraph('p1', 'y'.repeat(5000))
    ] }, { maxTextChars: 200, maxPreviewChars: 50 })
    expect(context.outline[0].text).toHaveLength(51) // 50 + ellipsis
    expect(context.stats.textChars).toBeLessThanOrEqual(200)
    expect(context.truncated.text).toBe(true)
  })

  it('stops the walk at the node budget instead of hanging on huge models', () => {
    const deep: Record<string, unknown> = { type: 'paragraph', content: [{ type: 'text', text: 'leaf' }] }
    let node = deep
    for (let i = 0; i < 5000; i++) node = { type: 'paragraph', content: [node] }
    const context = capturePlanningContext({ type: 'doc', content: [node] }, { maxNodesVisited: 100 })
    expect(context.stats.nodesVisited).toBeLessThanOrEqual(100)
    expect(context.truncated.nodes).toBe(true)
  })

  it('rejects structurally invalid input and invalid limits', () => {
    expect(() => capturePlanningContext(null)).toThrow('canonical doc')
    expect(() => capturePlanningContext({ type: 'doc' })).toThrow('canonical doc')
    expect(() => capturePlanningContext({ type: 'doc', content: [42] })).toThrow('invalid block')
    expect(() => capturePlanningContext({ type: 'doc', content: [] }, { maxTextChars: 0 })).toThrow('limit')
  })
})

describe('planning context formatting', () => {
  it('renders a deterministic bounded prompt block containing exact target ids', () => {
    const context = capturePlanningContext({ type: 'doc', content: [
      heading('h1', 1, 'Intro'),
      table('t1', row(cell('H1'), cell('H2')), row(cell('a'), cell('b')))
    ] })
    const text = formatPlanningContext(context)
    expect(text).toContain('[h1] (block 0) Intro')
    expect(text).toContain('[t1] (block 1) 2×2 — H1 | H2')
    expect(formatPlanningContext(context)).toBe(text) // deterministic
  })

  it('enforces the output budget and marks truncation', () => {
    const blocks = Array.from({ length: 40 }, (_, i) => heading(`h${i}`, 1, `Long heading ${i} ${'x'.repeat(40)}`))
    const text = formatPlanningContext(capturePlanningContext({ type: 'doc', content: blocks }), 400)
    expect(text.length).toBeLessThanOrEqual(400)
    expect(text).toContain('(truncated)')
  })

  it('rejects invalid contexts and budgets', () => {
    expect(() => formatPlanningContext(null as never)).toThrow('Invalid planning context')
    expect(() => formatPlanningContext(capturePlanningContext({ type: 'doc', content: [] }), 50)).toThrow('budget')
  })
})
