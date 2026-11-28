/**
 * Rich story model contracts: source-bound styles, lists, images and tables
 * inside header/footer story models (track 2 of the rich story authoring
 * migration).
 *
 * These contracts extend the plain story model (`word-stories.ts`) without
 * changing it: the context-free renderer keeps refusing live style/list/
 * image/table bindings, while the trusted-context renderer
 * (`story-rich-authoring.ts`) resolves every binding against package-owned
 * catalogs before serializing. Nothing here carries instructions, HTML,
 * offsets or renderer-supplied package identities:
 *
 * - `styleId` is a *name* that must resolve in the package styles catalog
 *   with the expected style type; unresolvable ids fail closed.
 * - `wordNumbering` is a bounded `{ numId, ilvl }` pair that must resolve in
 *   the package numbering catalog (instance, abstract and level).
 * - `wordStoryImage` binds media by **sha256 checksum of verified package
 *   bytes**, never by renderer-supplied part name or relationship id; the
 *   renderer allocates the story part's own relationships.
 * - `wordStoryTable` is a bounded grid of story paragraphs; typed field
 *   nodes stay top-level only so the field catalog's block anchoring is
 *   unchanged. Optional `layout` is typed captured-source data. Main verifies
 *   its ownership and immutability before an edit; it is not width/row authoring.
 */
import { isWordStoryFieldNode } from './word-story-fields'
import type { WordStories } from './word-stories'
import { isWordStoryTableLayout } from './word-story-table-layout'
import { isStoryCellProperties, isStoryTableGrid, storyRowColumns, type StoryTableRows } from './word-story-cells'

/** Word style identifiers are bounded names, never XML or instructions. */
export const isWordStoryStyleId = (value: unknown): value is string =>
  typeof value === 'string' && /^[a-zA-Z0-9][a-zA-Z0-9 ._-]{0,127}$/.test(value)

/** Source-bound list binding: a numbering instance plus level. */
export interface WordStoryListBinding { numId: number; ilvl: number }
export const isWordStoryListBinding = (value: unknown): value is WordStoryListBinding =>
  !!value && typeof value === 'object' && !Array.isArray(value) &&
  Object.keys(value as object).every(key => ['numId', 'ilvl'].includes(key)) &&
  Number.isInteger((value as WordStoryListBinding).numId) &&
  (value as WordStoryListBinding).numId >= 1 && (value as WordStoryListBinding).numId <= 32767 &&
  Number.isInteger((value as WordStoryListBinding).ilvl) &&
  (value as WordStoryListBinding).ilvl >= 0 && (value as WordStoryListBinding).ilvl <= 8

export type WordStoryImageMediaType = 'image/png' | 'image/jpeg' | 'image/gif' | 'image/webp'
export const WORD_STORY_IMAGE_MEDIA_TYPES: readonly WordStoryImageMediaType[] =
  ['image/png', 'image/jpeg', 'image/gif', 'image/webp']

/**
 * Inline story image: the model carries only the *identity* of trusted
 * package media (its sha256 checksum and declared type) plus bounded display
 * dimensions and alt text. Relationship ids and part names are allocated by
 * the authoring renderer, so renderer-supplied bindings cannot be forged.
 */
export interface WordStoryImageSpec {
  checksum: string
  mediaType: WordStoryImageMediaType
  /** Bounded pixel dimensions (the canonical serializer's pixel domain). */
  width: number
  height: number
  alt?: string
}
export const WORD_STORY_IMAGE_NODE = 'wordStoryImage'
export const isWordStoryImageSpec = (value: unknown): value is WordStoryImageSpec => {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false
  const spec = value as Record<string, unknown>
  if (Object.keys(spec).some(key => !['checksum', 'mediaType', 'width', 'height', 'alt'].includes(key))) return false
  return typeof spec.checksum === 'string' && /^sha256:[a-f0-9]{64}$/.test(spec.checksum) &&
    WORD_STORY_IMAGE_MEDIA_TYPES.includes(spec.mediaType as WordStoryImageMediaType) &&
    Number.isInteger(spec.width) && (spec.width as number) >= 1 && (spec.width as number) <= 10000 &&
    Number.isInteger(spec.height) && (spec.height as number) >= 1 && (spec.height as number) <= 10000 &&
    (spec.alt === undefined ||
      (typeof spec.alt === 'string' && /^(?:[^\u0000-\u001F\u007F]){0,500}$/.test(spec.alt)))
}

export const WORD_STORY_TABLE_NODE = 'wordStoryTable'
export const WORD_STORY_TABLE_ROW_NODE = 'wordStoryTableRow'
export const WORD_STORY_TABLE_CELL_NODE = 'wordStoryTableCell'
export const WORD_STORY_TABLE_LIMITS = { rows: 64, columns: 16 } as const

const WORD_STORY_RICH_MARK_TYPES =
  ['bold', 'italic', 'underline', 'strike', 'textStyle', 'highlight', 'wordLanguage'] as const

/** Attributes a rich story paragraph may carry; everything else refuses. */
const RICH_PARAGRAPH_ATTRIBUTES = [
  'blockId', 'wordBlock', 'textAlign', 'wordParagraphFormat', 'pageBreakBefore', 'keepWithNext',
  'styleId', 'wordNumbering',
  // Inert shared-schema defaults: null only (style display/section anchors stay body-owned).
  'wordStyleId', 'wordNumberingLabel', 'wordStyleDisplay', 'wordSectionId', 'wordImageRuns', 'wordAnchorStandalone',
  'wordObjectStructural'
]

interface RichParagraphOptions {
  /** Typed field nodes are top-level only (the catalog anchors top-level blocks). */
  allowFields: boolean
}

function isRichInline(node: unknown, options: RichParagraphOptions): boolean {
  if (!node || typeof node !== 'object' || Array.isArray(node)) return false
  const inline = node as { type?: unknown; text?: unknown; marks?: unknown; content?: unknown; attrs?: unknown }
  if (inline.type === 'wordField') {
    return options.allowFields && inline.content === undefined && inline.marks === undefined && isWordStoryFieldNode(node)
  }
  if (inline.type === WORD_STORY_IMAGE_NODE) {
    return inline.content === undefined && inline.marks === undefined && isWordStoryImageSpec(inline.attrs)
  }
  if (inline.type !== 'text' && inline.type !== 'hardBreak') return false
  if (inline.text !== undefined && typeof inline.text !== 'string') return false
  if (inline.marks === undefined) return true
  return Array.isArray(inline.marks) && inline.marks.every(mark =>
    !!mark && typeof mark === 'object' && !Array.isArray(mark) &&
    (WORD_STORY_RICH_MARK_TYPES as readonly string[]).includes((mark as { type?: string }).type as string))
}

function isRichParagraph(block: unknown, options: RichParagraphOptions): boolean {
  if (!block || typeof block !== 'object' || Array.isArray(block)) return false
  const paragraph = block as { type?: unknown; attrs?: unknown; content?: unknown }
  if (paragraph.type !== 'paragraph') return false
  if (paragraph.attrs !== undefined) {
    if (!paragraph.attrs || typeof paragraph.attrs !== 'object' || Array.isArray(paragraph.attrs)) return false
    const attrs = paragraph.attrs as Record<string, unknown>
    for (const [key, value] of Object.entries(attrs)) {
      if (!RICH_PARAGRAPH_ATTRIBUTES.includes(key)) return false
      if (key === 'wordObjectStructural' && value !== null) return false
      if (key === 'styleId' && value !== null && !isWordStoryStyleId(value)) return false
      if (key === 'wordNumbering' && value !== null && !isWordStoryListBinding(value)) return false
    }
  }
  if (paragraph.content === undefined) return true
  return Array.isArray(paragraph.content) && (paragraph.content as unknown[]).every(node => isRichInline(node, options))
}

function isRichTable(block: unknown): boolean {
  if (!block || typeof block !== 'object' || Array.isArray(block)) return false
  const table = block as { type?: unknown; attrs?: unknown; content?: unknown }
  if (table.type !== WORD_STORY_TABLE_NODE) return false
  if (table.attrs !== undefined) {
    if (!table.attrs || typeof table.attrs !== 'object' || Array.isArray(table.attrs)) return false
    const attrs = table.attrs as Record<string, unknown>
    if (Object.keys(attrs).some(key => !['blockId', 'styleId', 'layout'].includes(key))) return false
    if (attrs.styleId !== undefined && attrs.styleId !== null && !isWordStoryStyleId(attrs.styleId)) return false
  }
  if (!Array.isArray(table.content) || !table.content.length ||
    table.content.length > WORD_STORY_TABLE_LIMITS.rows) return false
  let columns = -1
  for (const row of table.content as unknown[]) {
    if (!row || typeof row !== 'object' || Array.isArray(row)) return false
    const tableRow = row as { type?: unknown; attrs?: unknown; content?: unknown }
    if (tableRow.type !== WORD_STORY_TABLE_ROW_NODE || tableRow.attrs !== undefined || !Array.isArray(tableRow.content) ||
      !tableRow.content.length || tableRow.content.length > WORD_STORY_TABLE_LIMITS.columns) return false
    for (const cell of tableRow.content as unknown[]) {
      if (!cell || typeof cell !== 'object' || Array.isArray(cell)) return false
      const tableCell = cell as { type?: unknown; attrs?: unknown; content?: unknown }
      if (tableCell.type !== WORD_STORY_TABLE_CELL_NODE ||
        tableCell.attrs !== undefined && !isStoryCellProperties(tableCell.attrs)) return false
      if (tableCell.content === undefined) continue
      if (!Array.isArray(tableCell.content) ||
        !(tableCell.content as unknown[]).every(paragraph => isRichParagraph(paragraph, { allowFields: false }))) return false
    }
  }
  const rows = table.content as StoryTableRows
  if (!isStoryTableGrid(rows)) return false
  columns = storyRowColumns(rows[0].content)
  const layout = (table.attrs as Record<string, unknown> | undefined)?.layout
  if (layout !== undefined && !isWordStoryTableLayout(layout, table.content.length, columns)) return false
  return true
}

/**
 * Validated rich story model: `doc` whose top-level blocks are rich
 * paragraphs (styles/lists/images allowed) and bounded tables. Everything
 * the plain model rejects stays rejected; unknown block types, ragged
 * tables, nested tables and forged bindings fail validation.
 */
export function isWordStoryRichModel(model: unknown): model is Record<string, unknown> {
  if (!model || typeof model !== 'object' || Array.isArray(model)) return false
  const doc = model as { type?: unknown; attrs?: unknown; content?: unknown }
  if (doc.type !== 'doc' || !Array.isArray(doc.content) || doc.content.length > 1000) return false
  const attrs = doc.attrs as Record<string, unknown> | undefined
  if (attrs && attrs.wordStories != null) return false
  return (doc.content as unknown[]).every(block =>
    isRichParagraph(block, { allowFields: true }) || isRichTable(block))
}

/**
 * Stable identities of every top-level block (paragraphs and tables), in
 * document order: the block's `blockId` when present, otherwise the
 * deterministic `story-block-<n>` label.
 */
export function richStoryModelBlockIds(model: Record<string, unknown> | null | undefined): string[] {
  if (!isWordStoryRichModel(model)) return []
  return ((model.content || []) as Array<{ attrs?: { blockId?: unknown } }>).map((block, index) =>
    typeof block.attrs?.blockId === 'string' ? block.attrs.blockId : `story-block-${index + 1}`)
}

/** Stable identities of top-level paragraphs only — the field catalog anchors. */
export function richStoryModelParagraphIds(model: Record<string, unknown> | null | undefined): string[] {
  if (!isWordStoryRichModel(model)) return []
  const ids = richStoryModelBlockIds(model)
  return ((model.content || []) as Array<{ type?: unknown }>)
    .map((block, index) => (block.type === 'paragraph' ? ids[index] : null))
    .filter((id): id is string => id !== null)
}

/**
 * Rich story envelope: identical to `isWordStories` (`word-stories.ts`,
 * unchanged) except that story models may be rich models. The parent chooses
 * when a catalog admits rich models; the plain envelope keeps rejecting
 * tables/images/styles so existing flows are unaffected.
 */
export function isWordRichStories(value: unknown): value is WordStories {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false
  const root = value as WordStories
  if (root.version !== 1 || Object.keys(root).some(key => !['version', 'stories', 'evenAndOddHeaders'].includes(key)) ||
    (root.evenAndOddHeaders !== undefined && typeof root.evenAndOddHeaders !== 'boolean') ||
    !Array.isArray(root.stories) || root.stories.length > 32 || JSON.stringify(root).length > 2 * 1024 * 1024) return false
  const parts = new Set<string>()
  const authored = new Set<string>()
  return root.stories.every(story => {
    if (!story || typeof story !== 'object' || Object.keys(story).some(key =>
      !['kind', 'variant', 'relationshipId', 'partName', 'checksum', 'model'].includes(key)) ||
      !['header', 'footer'].includes(story.kind) || !['default', 'first', 'even'].includes(story.variant)) return false
    const bound = story.relationshipId !== undefined || story.partName !== undefined || story.checksum !== undefined
    if (bound && (typeof story.relationshipId !== 'string' || !/^[a-zA-Z0-9_.-]{1,128}$/.test(story.relationshipId) ||
      typeof story.partName !== 'string' || !/^word\/[a-zA-Z0-9_./-]+\.xml$/.test(story.partName) ||
      story.partName.split('/').some(piece => !piece || piece === '.' || piece === '..') ||
      typeof story.checksum !== 'string' || !/^sha256:[a-f0-9]{64}$/.test(story.checksum) || parts.has(story.partName))) return false
    if (bound) parts.add(story.partName!)
    else {
      const key = `${story.kind}:${story.variant}`
      if (!story.model || authored.has(key)) return false
      authored.add(key)
    }
    if (story.model === null) return true
    return isWordStoryRichModel(story.model)
  })
}

/** Source-bound list bindings of a rich model, in document order. */
export function richStoryModelListBindings(model: Record<string, unknown> | null | undefined): WordStoryListBinding[] {
  if (!isWordStoryRichModel(model)) return []
  const bindings: WordStoryListBinding[] = []
  const paragraphs = (doc: Record<string, unknown>): Array<Record<string, unknown>> =>
    (doc.content || []) as Array<Record<string, unknown>>
  for (const block of paragraphs(model as Record<string, unknown>)) {
    if (block.type === 'paragraph') {
      const binding = (block.attrs as Record<string, unknown> | undefined)?.wordNumbering
      if (binding != null) bindings.push(binding as WordStoryListBinding)
    } else if (block.type === WORD_STORY_TABLE_NODE) {
      for (const row of (block.content || []) as Array<{ content?: unknown }>) {
        for (const cell of (row.content || []) as Array<{ content?: unknown }>) {
          for (const paragraph of (cell.content || []) as Array<Record<string, unknown>>) {
            const binding = (paragraph.attrs as Record<string, unknown> | undefined)?.wordNumbering
            if (binding != null) bindings.push(binding as WordStoryListBinding)
          }
        }
      }
    }
  }
  return bindings
}

/** Image specs of a rich model, in document order (top-level then tables). */
export function richStoryModelImageSpecs(model: Record<string, unknown> | null | undefined): WordStoryImageSpec[] {
  if (!isWordStoryRichModel(model)) return []
  const specs: WordStoryImageSpec[] = []
  const collect = (paragraph: Record<string, unknown>): void => {
    for (const node of (paragraph.content || []) as Array<{ type?: unknown; attrs?: unknown }>) {
      if (node.type === WORD_STORY_IMAGE_NODE) specs.push(node.attrs as WordStoryImageSpec)
    }
  }
  for (const block of ((model.content || []) as Array<Record<string, unknown>>)) {
    if (block.type === 'paragraph') collect(block)
    else if (block.type === WORD_STORY_TABLE_NODE) {
      for (const row of (block.content || []) as Array<{ content?: unknown }>) {
        for (const cell of (row.content || []) as Array<{ content?: unknown }>) {
          for (const paragraph of (cell.content || []) as Array<Record<string, unknown>>) collect(paragraph)
        }
      }
    }
  }
  return specs
}
