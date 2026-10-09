// ─── Structured Backend Editing Tools ───
// Schema-aware table/section mutations against the canonical ProseMirror JSON
// model. Every batch targets blocks by exact identity (attrs.blockId) and is
// guarded by a staleness hash of the base model. Batches are atomic: the
// replacement model is only produced after every op applies cleanly AND the
// injected schema validator accepts the whole result.
//
// Integration assumptions (docs/backend-tools.md):
// - The schema/validator is INJECTED. The canonical schema is owned by another
//   workstream and may gain node types; this module never constructs a schema.
// - Newly created nodes carry blockId: null. The renderer BlockIdentities
//   extension assigns identities when the applied model lands in the editor.
// - Result receipts use the same status vocabulary as main/edit-receipts.ts so
//   the parent agent-bridge dispatch can forward them for editor review.

import { hashDocumentContent } from './document-hash'
import type { Schema } from '@tiptap/pm/model'

// ─── Canonical JSON model shape (structural, not schema-bound) ───

export interface CanonicalNode {
  type: string
  attrs?: Record<string, unknown>
  content?: CanonicalNode[]
  marks?: Array<{ type: string; attrs?: Record<string, unknown> }>
  text?: string
}

export interface StructuredEditBackend {
  /** Throws when the model is not valid under the injected schema. */
  validateModel(model: unknown): void
  /** Stable hash used for staleness checks on the exact base model. */
  hashModel(model: unknown): string
}

// ─── Injected-schema adapter ───

export interface SchemaValidatorOptions {
  /** Heading levels the deployment supports; canonical schema uses [1, 2, 3]. */
  headingLevels?: number[]
}

/**
 * Wrap a ProseMirror Schema (e.g. the canonical schema from
 * main/canonical-model.ts, passed in by the parent) as a StructuredEditBackend.
 * The schema object is used, never built here.
 */
export function createSchemaValidator(schema: Schema, options: SchemaValidatorOptions = {}): StructuredEditBackend {
  if (!schema || typeof schema.nodeFromJSON !== 'function') throw new Error('Invalid schema adapter')
  const headingLevels = new Set(options.headingLevels ?? [1, 2, 3])
  return {
    hashModel: (model) => hashDocumentContent(JSON.stringify(model)),
    validateModel(model) {
      if (!model || typeof model !== 'object' || (model as CanonicalNode).type !== 'doc') {
        throw new Error('Canonical model must be a doc node')
      }
      const node = schema.nodeFromJSON(model)
      node.check()
      const identities = new Set<string>()
      node.descendants((child) => {
        const id = child.attrs?.blockId
        if (id === null || id === undefined) return true
        if (!/^[a-zA-Z0-9_-]{1,128}$/.test(String(id)) || identities.has(String(id))) {
          throw new Error('Invalid or duplicate canonical block identity')
        }
        identities.add(String(id))
        return true
      })
      node.descendants((child) => {
        if (child.type.name === 'heading' && !headingLevels.has(Number(child.attrs.level))) {
          throw new Error('Unsupported canonical heading level')
        }
        return true
      })
    }
  }
}

// ─── Advertised tool contract (JSON-schema parameter shape for the model) ───

const TARGET = {
  type: 'object',
  properties: {
    blockId: { type: 'string', description: 'Exact block identity of the target table or heading (from the document outline/context).' }
  },
  required: ['blockId']
}

export function structuredEditToolSchema(name = 'structured_document_edit') {
  return {
    name,
    description:
      'Apply schema-aware table and section mutations to the canonical document model. ' +
      'Targets are exact block identities; the batch is validated atomically against the schema ' +
      'and either applies in full or not at all. Requires the current baseModelHash for staleness detection.',
    parameters: {
      type: 'object' as const,
      properties: {
        baseModelHash: { type: 'string', description: 'Hash of the canonical model this batch was planned against.' },
        ops: {
          type: 'array',
          description: 'Ordered operations; all apply atomically or the batch is rejected.',
          items: {
            type: 'object',
            properties: {
              op: {
                type: 'string',
                enum: [
                  'table_insert_rows', 'table_delete_rows', 'table_insert_columns', 'table_delete_columns',
                  'table_set_cell', 'table_delete',
                  'section_replace', 'section_delete', 'section_insert_after',
                  'heading_set_text', 'heading_set_level'
                ]
              },
              target: TARGET,
              index: { type: 'number', description: 'Row/column index (0-based; -1 appends for inserts).' },
              count: { type: 'number', description: 'Number of rows/columns (default 1, max 64).' },
              row: { type: 'number', description: 'Grid row for table_set_cell.' },
              column: { type: 'number', description: 'Grid column for table_set_cell.' },
              text: { type: 'string', description: 'Replacement text (table_set_cell, heading_set_text).' },
              level: { type: 'number', enum: [1, 2, 3], description: 'Heading level.' },
              heading: {
                type: 'object',
                properties: { level: { type: 'number', enum: [1, 2, 3] }, text: { type: 'string' } },
                required: ['level', 'text'],
                description: 'Heading for section_insert_after.'
              },
              blocks: { type: 'array', description: 'Canonical block nodes for section_replace / section_insert_after.', items: { type: 'object' } }
            },
            required: ['op', 'target']
          }
        }
      },
      required: ['baseModelHash', 'ops']
    }
  }
}

// ─── Receipts ───

export type StructuredEditStatus = 'applied' | 'rejected' | 'stale' | 'invalid'

export interface StructuredOpReceipt {
  opIndex: number
  op: string
  target?: string
  status: 'applied' | 'rejected'
  detail?: string
}

export interface StructuredEditResult {
  status: StructuredEditStatus
  /** Present only when status === 'applied'. */
  model?: CanonicalNode
  modelHash?: string
  receipts: StructuredOpReceipt[]
  error?: string
}

// ─── Guards & limits ───

const MAX_OPS = 64
const MAX_COUNT = 64
const MAX_TEXT = 100_000
const MAX_BLOCKS_BYTES = 256 * 1024
const MAX_BLOCK_NODES = 2_000

class OpError extends Error {}

function isObject(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === 'object' && !Array.isArray(value)
}

function requireBlockId(value: unknown): string {
  if (!isObject(value) || typeof value.blockId !== 'string' ||
      !/^[a-zA-Z0-9_-]{1,128}$/.test(value.blockId)) {
    throw new OpError('op.target.blockId must be an exact block identity')
  }
  return value.blockId
}

function requireIndex(value: unknown, name: string, allowAppend: boolean): number {
  if (!Number.isInteger(value)) throw new OpError(`op.${name} must be an integer`)
  const n = value as number
  if (n < (allowAppend ? -1 : 0) || n > 100_000) throw new OpError(`op.${name} is out of range`)
  return n
}

function requireCount(value: unknown): number {
  if (value === undefined) return 1
  if (!Number.isInteger(value) || (value as number) < 1 || (value as number) > MAX_COUNT) {
    throw new OpError(`op.count must be an integer between 1 and ${MAX_COUNT}`)
  }
  return value as number
}

function requireText(value: unknown, name: string): string {
  if (typeof value !== 'string' || value.length > MAX_TEXT) throw new OpError(`op.${name} must be text within limits`)
  return value
}

function requireBlocks(value: unknown): CanonicalNode[] {
  if (!Array.isArray(value) || value.length === 0) throw new OpError('op.blocks must be a non-empty array')
  if (Buffer.byteLength(JSON.stringify(value)) > MAX_BLOCKS_BYTES) throw new OpError('op.blocks exceeds size limits')
  let count = 0
  const walk = (node: unknown, depth: number): void => {
    if (depth > 32 || ++count > MAX_BLOCK_NODES) throw new OpError('op.blocks exceeds complexity limits')
    if (!isObject(node) || typeof node.type !== 'string' || node.type.length > 64) throw new OpError('op.blocks contains an invalid node')
    if (node.type === 'text' && typeof node.text !== 'string') throw new OpError('op.blocks text node requires text')
    if (node.attrs !== undefined && !isObject(node.attrs)) throw new OpError('op.blocks contains invalid attrs')
    if (node.content !== undefined) {
      if (!Array.isArray(node.content)) throw new OpError('op.blocks contains invalid content')
      for (const child of node.content) walk(child, depth + 1)
    }
  }
  for (const block of value) walk(block, 0)
  return value as CanonicalNode[]
}

// ─── Model navigation ───

function topLevel(doc: CanonicalNode): CanonicalNode[] {
  if (!Array.isArray(doc.content)) throw new OpError('Document has no content')
  return doc.content
}

function findByBlockId(doc: CanonicalNode, blockId: string, type: string): CanonicalNode {
  let found: CanonicalNode | null = null
  const visit = (node: CanonicalNode): void => {
    if (found) return
    if (node.type === type && node.attrs?.blockId === blockId) { found = node; return }
    for (const child of node.content ?? []) visit(child)
  }
  visit(doc)
  if (!found) throw new OpError(`target ${type} with blockId "${blockId}" was not found`)
  return found
}

function headingLevel(node: CanonicalNode): number {
  const level = node.attrs?.level
  return typeof level === 'number' && Number.isInteger(level) ? level : 1
}

/** Section = the heading plus following top-level blocks up to the next heading of equal-or-higher rank. */
function sectionRange(doc: CanonicalNode, headingBlockId: string): { start: number; end: number; heading: CanonicalNode } {
  const blocks = topLevel(doc)
  const start = blocks.findIndex(b => b.type === 'heading' && b.attrs?.blockId === headingBlockId)
  if (start < 0) throw new OpError(`target heading with blockId "${headingBlockId}" was not found at the document top level`)
  const level = headingLevel(blocks[start])
  let end = blocks.length
  for (let i = start + 1; i < blocks.length; i++) {
    if (blocks[i].type === 'heading' && headingLevel(blocks[i]) <= level) { end = i; break }
  }
  return { start, end, heading: blocks[start] }
}

// ─── Table grid machinery (rowspan/colspan aware) ───

interface GridSlot {
  cell: CanonicalNode | null // null = covered by a rowspan from above
  colspan: number
  rowspan: number
}

interface TableGrid {
  rows: CanonicalNode[]
  grid: GridSlot[][]
  columns: number
}

function spanAttr(cell: CanonicalNode, key: 'colspan' | 'rowspan'): number {
  const value = cell.attrs?.[key]
  if (value === undefined || value === null) return 1
  if (!Number.isInteger(value) || (value as number) < 1 || (value as number) > 1000) {
    throw new OpError(`table cell has an invalid ${key}`)
  }
  return value as number
}

function buildTableGrid(table: CanonicalNode): TableGrid {
  const rows = (table.content ?? []).filter(row => row.type === 'tableRow')
  if (!rows.length) throw new OpError('table has no rows')
  for (const row of rows) {
    for (const cell of row.content ?? []) {
      if (cell.type !== 'tableCell' && cell.type !== 'tableHeader') throw new OpError('table row contains a non-cell node')
    }
  }
  const grid: GridSlot[][] = []
  const active: Array<{ remaining: number; colspan: number }> = [] // per column
  let columns = 0
  for (const row of rows) {
    const slots: GridSlot[] = []
    const cells = [...(row.content ?? [])]
    let col = 0
    while (col < active.length && active[col].remaining > 0 || cells.length) {
      if (col < active.length && active[col].remaining > 0) {
        slots.push({ cell: null, colspan: active[col].colspan, rowspan: 0 })
        active[col].remaining--
        col++
        continue
      }
      const cell = cells.shift()!
      const colspan = spanAttr(cell, 'colspan')
      const rowspan = spanAttr(cell, 'rowspan')
      for (let k = 0; k < colspan; k++) {
        slots.push({ cell, colspan, rowspan })
        while (active.length <= col + k) active.push({ remaining: 0, colspan: 1 })
        if (rowspan > 1) active[col + k] = { remaining: rowspan - 1, colspan }
      }
      col += colspan
    }
    if (columns === 0) columns = slots.length
    if (slots.length !== columns) throw new OpError('table is not rectangular; column operations are unavailable')
    grid.push(slots)
  }
  if (active.some(a => a.remaining > 0)) throw new OpError('table rowspan exceeds the table body')
  return { rows, grid, columns }
}

function emptyCell(): CanonicalNode {
  return { type: 'tableCell', attrs: { blockId: null }, content: [{ type: 'paragraph', attrs: { blockId: null } }] }
}

function textParagraph(text: string): CanonicalNode {
  return { type: 'paragraph', attrs: { blockId: null }, content: text ? [{ type: 'text', text }] : [] }
}

function setSpan(cell: CanonicalNode, key: 'colspan' | 'rowspan', value: number): void {
  const attrs = { ...(cell.attrs ?? {}) }
  if (value <= 1) delete attrs[key]
  else attrs[key] = value
  cell.attrs = attrs
}

// ─── Table ops ───

function tableInsertRows(table: CanonicalNode, index: number, count: number): void {
  const g = buildTableGrid(table)
  const at = index === -1 ? g.rows.length : index
  if (at > g.rows.length) throw new OpError('row index is out of range')
  // Columns covered by a rowspan crossing the insert point contribute no cell.
  // Appending below the last row is never covered (validated rectangular).
  const covered = (row: number): boolean[] => {
    const mask = new Array(g.columns).fill(false)
    if (row < g.rows.length) {
      for (let c = 0; c < g.columns; c++) if (g.grid[row][c].cell === null) mask[c] = true
    }
    return mask
  }
  const mask = covered(at)
  const inserted: CanonicalNode[] = []
  for (let n = 0; n < count; n++) {
    const cells: CanonicalNode[] = []
    for (let c = 0; c < g.columns; c++) if (!mask[c]) cells.push(emptyCell())
    inserted.push({ type: 'tableRow', attrs: { blockId: null }, content: cells })
  }
  table.content = [...(table.content ?? []).slice(0, at), ...inserted, ...(table.content ?? []).slice(at)]
}

function tableDeleteRows(table: CanonicalNode, index: number, count: number): void {
  const g = buildTableGrid(table)
  if (index + count > g.rows.length) throw new OpError('row range is out of range')
  if (count >= g.rows.length) throw new OpError('deleting every row would destroy the table; use table_delete')
  // Cells born inside the deleted range may not extend beyond it.
  for (let r = index; r < index + count; r++) {
    for (let c = 0; c < g.columns; c++) {
      const slot = g.grid[r][c]
      if (slot.cell && slot.rowspan > 1 && r + slot.rowspan > index + count) {
        throw new OpError('row deletion crosses a rowspan that extends into kept rows')
      }
    }
  }
  // Rowspans from kept rows above shrink by the overlap with the deleted range.
  for (let r = 0; r < index; r++) {
    for (let c = 0; c < g.columns; c++) {
      const slot = g.grid[r][c]
      if (slot.cell && slot.rowspan > 1) {
        // The cell covers rows r .. r + rowspan - 1; count deleted rows inside.
        const overlap = Math.max(0, Math.min(r + slot.rowspan, index + count) - index)
        if (overlap > 0) setSpan(slot.cell, 'rowspan', slot.rowspan - overlap)
      }
    }
  }
  table.content = [...(table.content ?? []).slice(0, index), ...(table.content ?? []).slice(index + count)]
}

function tableInsertColumns(table: CanonicalNode, index: number, count: number): void {
  const g = buildTableGrid(table)
  const at = index === -1 ? g.columns : index
  if (at > g.columns) throw new OpError('column index is out of range')
  for (let r = 0; r < g.rows.length; r++) {
    const row = g.rows[r]
    const cells = [...(row.content ?? [])]
    const next: CanonicalNode[] = []
    let col = 0
    let inserted = false
    for (const cell of cells) {
      const colspan = spanAttr(cell, 'colspan')
      if (!inserted && at > col && at < col + colspan) {
        // Insertion point lands inside this span: widen it instead.
        setSpan(cell, 'colspan', colspan + count)
        inserted = true
      } else if (!inserted && at === col) {
        for (let n = 0; n < count; n++) next.push(emptyCell())
        inserted = true
      }
      col += colspan
      next.push(cell)
    }
    if (!inserted) for (let n = 0; n < count; n++) next.push(emptyCell())
    row.content = next
  }
}

function tableDeleteColumns(table: CanonicalNode, index: number, count: number): void {
  const g = buildTableGrid(table)
  if (index + count > g.columns) throw new OpError('column range is out of range')
  if (count >= g.columns) throw new OpError('deleting every column would destroy the table; use table_delete')
  const from = index
  const to = index + count // exclusive
  for (let r = 0; r < g.rows.length; r++) {
    const row = g.rows[r]
    const next: CanonicalNode[] = []
    let col = 0
    for (const cell of row.content ?? []) {
      const colspan = spanAttr(cell, 'colspan')
      const cellFrom = col
      const cellTo = col + colspan
      const overlap = Math.max(0, Math.min(cellTo, to) - Math.max(cellFrom, from))
      if (overlap === colspan) {
        // Fully deleted: drop the cell (rowspan placeholders follow the master).
      } else if (overlap > 0) {
        setSpan(cell, 'colspan', colspan - overlap)
        next.push(cell)
      } else {
        next.push(cell)
      }
      col += colspan
    }
    row.content = next
  }
}

function tableSetCell(table: CanonicalNode, row: number, column: number, text: string): void {
  const g = buildTableGrid(table)
  if (row >= g.rows.length || column >= g.columns) throw new OpError('cell coordinates are out of range')
  const slot = g.grid[row][column]
  const cell = slot.cell
  if (!cell) throw new OpError('cell coordinates address a rowspan continuation, not a real cell')
  const paragraphs = cell.content ?? []
  if (!paragraphs.length) { cell.content = [textParagraph(text)]; return }
  if (paragraphs.some(paragraph => paragraph.type !== 'paragraph' ||
    paragraph.content?.some(node => !['text', 'hardBreak'].includes(node.type)))) {
    throw new OpError('cell text replacement cannot discard nested or preserved content')
  }
  // Retain captured paragraph identities and properties so reviewed edits can
  // publish through source-bound OOXML. Empty remaining paragraphs, not nodes.
  const marks = paragraphs[0].content?.find(node => node.type === 'text')?.marks
  paragraphs.forEach((paragraph, index) => {
    paragraph.content = index === 0 && text
      ? [{ type: 'text', text, ...(marks?.length ? { marks: structuredClone(marks) } : {}) }] : []
  })
}

// ─── Batch application ───

const OP_NAMES = new Set([
  'table_insert_rows', 'table_delete_rows', 'table_insert_columns', 'table_delete_columns',
  'table_set_cell', 'table_delete',
  'section_replace', 'section_delete', 'section_insert_after',
  'heading_set_text', 'heading_set_level'
])

function applyOp(doc: CanonicalNode, raw: unknown, receipt: StructuredOpReceipt): void {
  if (!isObject(raw) || typeof raw.op !== 'string' || !OP_NAMES.has(raw.op)) {
    throw new OpError('op must name a supported structured operation')
  }
  receipt.op = raw.op
  const blockId = requireBlockId(raw.target)
  receipt.target = blockId

  if (raw.op.startsWith('table_')) {
    const table = findByBlockId(doc, blockId, 'table')
    switch (raw.op) {
      case 'table_insert_rows':
        tableInsertRows(table, requireIndex(raw.index, 'index', true), requireCount(raw.count)); return
      case 'table_delete_rows':
        tableDeleteRows(table, requireIndex(raw.index, 'index', false), requireCount(raw.count)); return
      case 'table_insert_columns':
        tableInsertColumns(table, requireIndex(raw.index, 'index', true), requireCount(raw.count)); return
      case 'table_delete_columns':
        tableDeleteColumns(table, requireIndex(raw.index, 'index', false), requireCount(raw.count)); return
      case 'table_set_cell':
        tableSetCell(table, requireIndex(raw.row, 'row', false), requireIndex(raw.column, 'column', false), requireText(raw.text, 'text')); return
      case 'table_delete': {
        const blocks = topLevel(doc)
        const at = blocks.indexOf(table)
        if (at < 0) throw new OpError('table_delete requires a top-level table')
        blocks.splice(at, 1)
        return
      }
    }
  }

  switch (raw.op) {
    case 'heading_set_text': {
      const heading = findByBlockId(doc, blockId, 'heading')
      const text = requireText(raw.text, 'text')
      heading.content = text ? [{ type: 'text', text }] : []
      return
    }
    case 'heading_set_level': {
      const heading = findByBlockId(doc, blockId, 'heading')
      const level = requireIndex(raw.level, 'level', false)
      if (level < 1 || level > 6) throw new OpError('op.level must be between 1 and 6')
      heading.attrs = { ...(heading.attrs ?? {}), level }
      return
    }
    case 'section_replace': {
      const range = sectionRange(doc, blockId)
      const blocks = requireBlocks(raw.blocks)
      topLevel(doc).splice(range.start + 1, range.end - range.start - 1, ...blocks)
      return
    }
    case 'section_delete': {
      const range = sectionRange(doc, blockId)
      topLevel(doc).splice(range.start, range.end - range.start)
      return
    }
    case 'section_insert_after': {
      const range = sectionRange(doc, blockId)
      if (!isObject(raw.heading)) throw new OpError('op.heading is required')
      const level = requireIndex(raw.heading.level, 'heading.level', false)
      if (level < 1 || level > 6) throw new OpError('op.heading.level must be between 1 and 6')
      const heading: CanonicalNode = {
        type: 'heading',
        attrs: { blockId: null, level },
        content: [{ type: 'text', text: requireText(raw.heading.text, 'heading.text') }]
      }
      const body = raw.blocks === undefined ? [textParagraph('')] : requireBlocks(raw.blocks)
      topLevel(doc).splice(range.end, 0, heading, ...body)
      return
    }
  }
}

/**
 * Apply a batch of structured ops against the canonical PM JSON model.
 * - Staleness: request.baseModelHash must equal the backend hash of the model,
 *   otherwise the batch reports 'stale' and nothing is computed further.
 * - Atomicity: ops run against a deep clone; any failure rejects the whole
 *   batch and the caller's model is never mutated. The result is then validated
 *   against the injected schema before it is returned.
 */
export function applyStructuredEdits(model: unknown, request: unknown, backend: StructuredEditBackend): StructuredEditResult {
  if (!backend || typeof backend.validateModel !== 'function' || typeof backend.hashModel !== 'function') {
    throw new Error('A structured edit backend (schema validator) must be injected')
  }
  let base: CanonicalNode
  try {
    backend.validateModel(model)
    base = structuredClone(model) as CanonicalNode
  } catch (error) {
    return { status: 'invalid', receipts: [], error: `base model failed validation: ${(error as Error).message}` }
  }
  if (!isObject(request) || typeof request.baseModelHash !== 'string') {
    return { status: 'invalid', receipts: [], error: 'request.baseModelHash is required' }
  }
  if (request.baseModelHash !== backend.hashModel(base)) {
    return { status: 'stale', receipts: [], error: 'baseModelHash does not match the current canonical model; re-read the document' }
  }
  if (!Array.isArray(request.ops) || request.ops.length === 0 || request.ops.length > MAX_OPS) {
    return { status: 'invalid', receipts: [], error: `request.ops must contain 1..${MAX_OPS} operations` }
  }

  const receipts: StructuredOpReceipt[] = []
  for (let i = 0; i < request.ops.length; i++) {
    const receipt: StructuredOpReceipt = { opIndex: i, op: 'unknown', status: 'rejected' }
    receipts.push(receipt)
    try {
      applyOp(base, request.ops[i], receipt)
      receipt.status = 'applied'
    } catch (error) {
      receipt.detail = (error as Error).message
      return { status: 'rejected', receipts, error: `op ${i} (${receipt.op}) failed: ${receipt.detail}` }
    }
  }
  try {
    backend.validateModel(base)
  } catch (error) {
    for (const receipt of receipts) receipt.status = 'rejected'
    return { status: 'rejected', receipts, error: `result failed schema validation: ${(error as Error).message}` }
  }
  return { status: 'applied', model: base, modelHash: backend.hashModel(base), receipts }
}
