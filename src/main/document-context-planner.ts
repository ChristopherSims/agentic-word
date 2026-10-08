// ─── Bounded Document Context / Planning Capture ───
// Extracts a deterministic, strictly budgeted planning context from the
// canonical ProseMirror JSON model: the heading outline (with exact block
// identities), table summaries, and document statistics. This is the input an
// agent plans structured edits against — the same blockIds that
// structured-backend-tools.ts targets and the same model that
// run-action-log.ts hashes.
//
// Local extraction only: no remote inference, no schema dependency (planning
// is a best-effort read; the schema validator remains the write-side gate).
// Budget overruns never throw mid-capture — they set `truncated` flags so the
// caller can see and disclose that the context is partial.

export interface PlanningContextOptions {
  /** Maximum outline entries retained (default 64). */
  maxOutlineEntries?: number
  /** Maximum table summaries retained (default 32). */
  maxTables?: number
  /** Total text characters collected across the capture (default 16000). */
  maxTextChars?: number
  /** Total nodes visited before the walk stops (default 20000). */
  maxNodesVisited?: number
  /** Per-string preview cap for headings/cells (default 120). */
  maxPreviewChars?: number
  /** Walk depth cap (default 64). */
  maxDepth?: number
}

/** Bounded pagination exposes canonical targets without sending the full document. */
export function capturePlanningWindow(model: Record<string, unknown>, offset = 0, limit = 32) {
  if (!Array.isArray(model.content) || !Number.isInteger(offset) || offset < 0 || offset > model.content.length ||
      !Number.isInteger(limit) || limit < 1 || limit > 64) throw new Error('Invalid planning window')
  const all = model.content as Array<{ type: string; attrs?: { blockId?: string }; content?: unknown[] }>
  let count = Math.min(limit, all.length - offset)
  const preview = (node: unknown): string => {
    const stack = [node]
    let output = '', visited = 0
    while (stack.length && output.length < 80 && visited++ < 2000) {
      const current = stack.pop() as { text?: string; content?: unknown[] }
      if (typeof current?.text === 'string') output += current.text
      if (Array.isArray(current?.content)) {
        for (let index = Math.min(current.content.length, 2000) - 1; index >= 0; index--) stack.push(current.content[index])
      }
    }
    return output.slice(0, 80)
  }
  while (true) {
    const content = all.slice(offset, offset + count)
    const context = capturePlanningContext({ type: 'doc', content }, { maxTextChars: 2000 })
    const result = { ...context,
      outline: context.outline.map(entry => ({ ...entry, blockIndex: entry.blockIndex + offset })),
      tables: context.tables.map(entry => ({ ...entry, blockIndex: entry.blockIndex + offset })),
      blocks: content.map((node, index) => ({ type: node.type, blockId: node.attrs?.blockId ?? null,
        blockIndex: offset + index, preview: preview(node) })),
      window: { offset, count, totalBlocks: all.length, nextOffset: offset + count < all.length ? offset + count : null }
    }
    if (JSON.stringify(result).length <= 10000) return result
    if (count <= 1) throw new Error('Planning window exceeds context budget')
    count--
  }
}

export interface OutlineEntry {
  kind: 'heading'
  blockId: string | null
  level: number
  /** Truncated to maxPreviewChars. */
  text: string
  /** Index among the document's top-level blocks. */
  blockIndex: number
}

export interface TableSummary {
  blockId: string | null
  blockIndex: number
  rows: number
  columns: number
  /** Truncated text of the first row's cells (typically headers). */
  headerPreview: string[]
}

export interface PlanningContext {
  outline: OutlineEntry[]
  tables: TableSummary[]
  stats: {
    topLevelBlocks: number
    headings: number
    tables: number
    nodesVisited: number
    textChars: number
  }
  truncated: {
    outline: boolean
    tables: boolean
    text: boolean
    nodes: boolean
  }
}

interface JsonNode {
  type?: unknown
  attrs?: unknown
  content?: unknown
  text?: unknown
}

const DEFAULTS = {
  maxOutlineEntries: 64,
  maxTables: 32,
  maxTextChars: 16_000,
  maxNodesVisited: 20_000,
  maxPreviewChars: 120,
  maxDepth: 64
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === 'object' && !Array.isArray(value)
}

function blockIdOf(node: JsonNode): string | null {
  const attrs = isRecord(node.attrs) ? node.attrs : {}
  const id = attrs.blockId
  return typeof id === 'string' && /^[a-zA-Z0-9_-]{1,128}$/.test(id) ? id : null
}

/** Capture a bounded planning context. Throws only on structurally invalid input. */
export function capturePlanningContext(model: unknown, options: PlanningContextOptions = {}): PlanningContext {
  const limits = { ...DEFAULTS, ...options }
  for (const [key, value] of Object.entries(limits)) {
    if (!Number.isInteger(value) || (value as number) < 1) throw new Error(`Invalid planning limit: ${key}`)
  }
  if (!isRecord(model) || model.type !== 'doc' || !Array.isArray(model.content)) {
    throw new Error('Planning context requires a canonical doc model')
  }

  const outline: OutlineEntry[] = []
  const tables: TableSummary[] = []
  const truncated = { outline: false, tables: false, text: false, nodes: false }
  let nodesVisited = 0
  let textChars = 0

  const preview = (value: string): string =>
    value.length > limits.maxPreviewChars ? `${value.slice(0, limits.maxPreviewChars)}…` : value

  /** Collect inline text of a node within the remaining text budget. */
  const inlineText = (node: JsonNode, depth: number): string => {
    if (depth > limits.maxDepth || nodesVisited >= limits.maxNodesVisited) { truncated.nodes = true; return '' }
    nodesVisited++
    let out = ''
    if (typeof node.text === 'string') {
      const remaining = limits.maxTextChars - textChars
      const taken = node.text.slice(0, Math.max(0, remaining))
      if (taken.length < node.text.length) truncated.text = true
      textChars += taken.length
      out += taken
    }
    if (Array.isArray(node.content)) {
      for (const child of node.content) {
        if (textChars >= limits.maxTextChars) { truncated.text = true; break }
        out += inlineText(child as JsonNode, depth + 1)
      }
    }
    return out
  }

  const countNodes = (node: JsonNode, depth: number): void => {
    if (depth > limits.maxDepth || nodesVisited >= limits.maxNodesVisited) { truncated.nodes = true; return }
    nodesVisited++
    if (Array.isArray(node.content)) for (const child of node.content) countNodes(child as JsonNode, depth + 1)
  }

  const blocks = model.content as JsonNode[]
  for (let blockIndex = 0; blockIndex < blocks.length; blockIndex++) {
    const block = blocks[blockIndex]
    if (!isRecord(block) || typeof block.type !== 'string') throw new Error('Canonical model contains an invalid block')
    if (block.type === 'heading') {
      const levelRaw = isRecord(block.attrs) ? block.attrs.level : undefined
      const level = typeof levelRaw === 'number' && Number.isInteger(levelRaw) ? levelRaw : 1
      if (outline.length < limits.maxOutlineEntries) {
        outline.push({ kind: 'heading', blockId: blockIdOf(block), level, text: preview(inlineText(block, 0)), blockIndex })
      } else truncated.outline = true
    } else if (block.type === 'table') {
      const rows = Array.isArray(block.content) ? (block.content as JsonNode[]).filter(r => isRecord(r) && r.type === 'tableRow') : []
      let columns = 0
      for (const row of rows) {
        if (!Array.isArray((row as JsonNode).content)) continue
        let width = 0
        for (const cell of (row as JsonNode).content as JsonNode[]) {
          const colspan = isRecord(cell) && isRecord(cell.attrs) ? cell.attrs.colspan : undefined
          width += typeof colspan === 'number' && Number.isInteger(colspan) && colspan > 0 ? Math.min(colspan, 1000) : 1
        }
        columns = Math.max(columns, width)
      }
      let headerPreview: string[] = []
      const firstRow = rows[0]
      if (firstRow && Array.isArray(firstRow.content)) {
        headerPreview = (firstRow.content as JsonNode[]).slice(0, 16).map(cell => preview(inlineText(cell, 0)))
      }
      if (tables.length < limits.maxTables) {
        tables.push({ blockId: blockIdOf(block), blockIndex, rows: rows.length, columns, headerPreview })
      } else truncated.tables = true
      countNodes(block, 0)
    } else {
      countNodes(block, 0)
    }
    if (nodesVisited >= limits.maxNodesVisited) { truncated.nodes = true; break }
  }

  return {
    outline,
    tables,
    stats: {
      topLevelBlocks: blocks.length,
      headings: outline.length,
      tables: tables.length,
      nodesVisited,
      textChars
    },
    truncated
  }
}

/**
 * Render a planning context as a deterministic, bounded prompt block. The
 * blockIds printed here are exactly the identities structured edit ops target.
 */
export function formatPlanningContext(context: PlanningContext, budgetChars = 6_000): string {
  if (!context || !Array.isArray(context.outline) || !Array.isArray(context.tables)) {
    throw new Error('Invalid planning context')
  }
  if (!Number.isInteger(budgetChars) || budgetChars < 200) throw new Error('Invalid format budget')
  const lines: string[] = ['## Document planning context']
  lines.push(`Blocks: ${context.stats.topLevelBlocks} · Headings captured: ${context.outline.length}${context.truncated.outline ? ' (truncated)' : ''} · Tables captured: ${context.tables.length}${context.truncated.tables ? ' (truncated)' : ''}`)
  if (context.truncated.text || context.truncated.nodes) lines.push('Note: capture is partial (budget limits reached).')
  if (context.outline.length) {
    lines.push('', '### Outline')
    for (const entry of context.outline) {
      lines.push(`${'  '.repeat(Math.max(0, entry.level - 1))}- [${entry.blockId ?? 'no-id'}] (block ${entry.blockIndex}) ${entry.text || '(empty heading)'}`)
    }
  }
  if (context.tables.length) {
    lines.push('', '### Tables')
    for (const table of context.tables) {
      const header = table.headerPreview.filter(Boolean).join(' | ')
      lines.push(`- [${table.blockId ?? 'no-id'}] (block ${table.blockIndex}) ${table.rows}×${table.columns}${header ? ` — ${header}` : ''}`)
    }
  }
  let text = lines.join('\n')
  if (text.length > budgetChars) text = `${text.slice(0, budgetChars - 14)}\n…(truncated)`
  return text
}
