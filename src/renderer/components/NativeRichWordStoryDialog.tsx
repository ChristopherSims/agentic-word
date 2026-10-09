import { useMemo, useState } from 'react'
import {
  Box, Button, Dialog, DialogActions, DialogContent, DialogTitle, Divider, MenuItem, TextField, Typography
} from '@mui/material'
import {
  isWordStoryRichModel, WORD_STORY_TABLE_CELL_NODE, WORD_STORY_TABLE_NODE, WORD_STORY_TABLE_ROW_NODE,
  WORD_STORY_TABLE_LIMITS, WORD_STORY_IMAGE_NODE
} from '../../shared/word-story-rich'
import {
  buildWordRichStoryRequest, type WordRichStoryCatalogs, type WordRichStoryRequest
} from '../../shared/word-story-rich-request'

/**
 * Native rich Word story authoring (headers/footers: styles, lists, images,
 * tables). Every control is typed and bounded — style and numbering selects
 * list only captured catalog identities, the media select lists only
 * verified package media (bound by content checksum, never by part or
 * relationship id), and table geometry is clamped to the shared contract
 * budget. Submitting builds a reviewed `wordRichStory` request
 * (`buildWordRichStoryRequest`) that the shared validator re-checks; the
 * authoritative main-process adapter re-resolves every binding against the
 * package under edit, so a forged selection can never serialize.
 *
 * The dialog is wired by the parent (PrintPreview): the parent projects the
 * verified package catalogs onto `catalogs` and hands the request to its
 * store/pipeline review flow.
 */

interface ParagraphDraft {
  text: string
  /** Captured paragraph style id ('' = none). */
  styleId: string
  /** Captured numbering instance ('' = none, otherwise String(numId)). */
  numId: string
  ilvl: string
  textAlign: '' | 'left' | 'center' | 'right' | 'justify'
  /** Trusted media checksum ('' = no image). */
  imageChecksum: string
  imageWidth: string
  imageHeight: string
  imageAlt: string
  /** Typed PAGE field (derived instruction; never arbitrary). */
  pageField: boolean
  /** Original block identity, kept so updates never renumber captured blocks. */
  blockId?: string
  /** Captured cached display of the page field (preserved verbatim). */
  pageFieldCached?: string
  /**
   * Inline content beyond the editable subset (marks, hard breaks,
   * non-PAGE fields): preserved verbatim and re-emitted unchanged; the
   * paragraph's content controls are disabled so nothing is silently lost.
   */
  lockedContent?: Array<Record<string, unknown>>
  /** Captured paragraph attrs outside the editable subset, re-emitted verbatim. */
  preservedAttrs?: Record<string, unknown>
}

interface TableDraft {
  styleId: string
  rows: string
  columns: string
  cells: string[][]
  blockId?: string
  /** Captured per-cell paragraph block identities, preserved verbatim. */
  cellBlockIds?: string[][]
}

type BlockDraft = { kind: 'paragraph'; paragraph: ParagraphDraft } | { kind: 'table'; table: TableDraft }

const emptyParagraph = (): ParagraphDraft => ({
  text: '', styleId: '', numId: '', ilvl: '0', textAlign: '', imageChecksum: '',
  imageWidth: '', imageHeight: '', imageAlt: '', pageField: false
})
const emptyTable = (): TableDraft => ({
  styleId: '', rows: '2', columns: '2',
  cells: Array.from({ length: 2 }, () => Array.from({ length: 2 }, () => ''))
})

const boundedInt = (value: string, label: string, min: number, max: number): number => {
  if (!/^\d+$/.test(value.trim())) throw new Error(`${label} must be a whole number`)
  const parsed = Number(value.trim())
  if (parsed < min || parsed > max) throw new Error(`${label} must be between ${min} and ${max}`)
  return parsed
}

/** Build the story model from the drafts; throws on invalid control state. */
export function buildRichStoryModel(blocks: BlockDraft[], catalogs: WordRichStoryCatalogs): Record<string, unknown> {
  const content: Array<Record<string, unknown>> = blocks.map((block, index) => {
    const blockId = (block.kind === 'paragraph' ? block.paragraph.blockId : block.table.blockId) || `story-block-${index + 1}`
    if (block.kind === 'table') {
      const draft = block.table
      const rows = boundedInt(draft.rows, 'Table rows', 1, WORD_STORY_TABLE_LIMITS.rows)
      const columns = boundedInt(draft.columns, 'Table columns', 1, WORD_STORY_TABLE_LIMITS.columns)
      if (draft.styleId && !catalogs.styles.some(style => style.styleId === draft.styleId && style.type === 'table')) {
        throw new Error('Table style must come from the captured catalog')
      }
      return {
        type: WORD_STORY_TABLE_NODE,
        attrs: { blockId, ...(draft.styleId ? { styleId: draft.styleId } : {}) },
        content: Array.from({ length: rows }, (_, row) => ({
          type: WORD_STORY_TABLE_ROW_NODE,
          content: Array.from({ length: columns }, (_, column) => {
            const value = (draft.cells[row] || [])[column] || ''
            const cellBlockId = draft.cellBlockIds?.[row]?.[column]
            return {
              type: WORD_STORY_TABLE_CELL_NODE,
              content: [{ type: 'paragraph', ...(cellBlockId ? { attrs: { blockId: cellBlockId } } : {}),
                ...(value ? { content: [{ type: 'text', text: value }] } : {}) }]
            }
          })
        }))
      }
    }
    const draft = block.paragraph
    const attrs: Record<string, unknown> = { blockId, ...(draft.preservedAttrs || {}) }
    if (draft.styleId) {
      if (!catalogs.styles.some(style => style.styleId === draft.styleId && style.type === 'paragraph')) {
        throw new Error('Paragraph style must come from the captured catalog')
      }
      attrs.styleId = draft.styleId
    }
    if (draft.numId) {
      const list = catalogs.numbering.find(entry => String(entry.numId) === draft.numId)
      if (!list) throw new Error('List must come from the captured numbering catalog')
      const ilvl = boundedInt(draft.ilvl, 'List level', 0, list.levels - 1)
      attrs.wordNumbering = { numId: list.numId, ilvl }
    }
    if (draft.textAlign) attrs.textAlign = draft.textAlign
    // Locked paragraphs re-emit their captured content verbatim; the
    // editable controls below are disabled for them.
    if (draft.lockedContent) {
      return { type: 'paragraph', attrs, ...(draft.lockedContent.length ? { content: draft.lockedContent } : {}) }
    }
    const inline: Array<Record<string, unknown>> = []
    if (draft.text) inline.push({ type: 'text', text: draft.text })
    if (draft.imageChecksum) {
      const media = catalogs.media.find(entry => entry.checksum === draft.imageChecksum)
      if (!media) throw new Error('Image must come from the trusted media catalog')
      inline.push({
        type: WORD_STORY_IMAGE_NODE,
        attrs: {
          checksum: media.checksum, mediaType: media.mediaType,
          width: boundedInt(draft.imageWidth, 'Image width', 1, 10000),
          height: boundedInt(draft.imageHeight, 'Image height', 1, 10000),
          ...(draft.imageAlt ? { alt: draft.imageAlt.slice(0, 500) } : {})
        }
      })
    }
    if (draft.pageField) {
      inline.push({ type: 'wordField', attrs: { kind: 'page', cached: draft.pageFieldCached ?? '1' } })
    }
    return { type: 'paragraph', attrs, ...(inline.length ? { content: inline } : {}) }
  })
  const model = { type: 'doc', content }
  if (!isWordStoryRichModel(model)) throw new Error('Story content failed validation')
  return model
}

const ALIGNMENT_VALUES = ['left', 'center', 'right', 'justify'] as const

/**
 * Load a captured rich story model into dialog drafts. Every supported
 * binding is mapped into a control; marks, hard breaks and non-PAGE fields
 * become preserved `lockedContent` (content controls disabled, nothing
 * silently dropped), and paragraph formatting flags are preserved verbatim.
 * Anything else — unknown attrs, styled/structured table cells, foreign
 * catalog identities — refuses with a clear error.
 */
export function richStoryDraftsFromModel(model: Record<string, unknown>,
  catalogs: WordRichStoryCatalogs): BlockDraft[] {
  if (!isWordStoryRichModel(model)) throw new Error('Captured story content failed validation')
  return ((model.content || []) as Array<Record<string, unknown>>).map((block, index) => {
    const attrs = (block.attrs || {}) as Record<string, unknown>
    const blockId = typeof attrs.blockId === 'string' ? attrs.blockId : `story-block-${index + 1}`
    if (block.type === WORD_STORY_TABLE_NODE) return { kind: 'table', table: loadTableDraft(block, blockId, catalogs) }
    return { kind: 'paragraph', paragraph: loadParagraphDraft(block, blockId, catalogs) }
  })
}

function loadParagraphDraft(block: Record<string, unknown>, blockId: string,
  catalogs: WordRichStoryCatalogs): ParagraphDraft {
  const attrs = (block.attrs || {}) as Record<string, unknown>
  const draft: ParagraphDraft = { ...emptyParagraph(), blockId }
  const preserved: Record<string, unknown> = {}
  for (const [key, value] of Object.entries(attrs)) {
    if (value === null || key === 'blockId') continue
    if (key === 'styleId') {
      if (!catalogs.styles.some(style => style.styleId === value && style.type === 'paragraph')) {
        throw new Error(`Captured paragraph style "${String(value)}" is not in the catalog`)
      }
      draft.styleId = value as string
    } else if (key === 'wordNumbering') {
      const binding = value as { numId: number; ilvl: number }
      const list = catalogs.numbering.find(entry => entry.numId === binding.numId)
      if (!list || binding.ilvl >= list.levels) throw new Error('Captured list binding is not in the catalog')
      draft.numId = String(binding.numId)
      draft.ilvl = String(binding.ilvl)
    } else if (key === 'textAlign') {
      if (!(ALIGNMENT_VALUES as readonly string[]).includes(value as string)) {
        throw new Error('Unsupported captured paragraph alignment')
      }
      draft.textAlign = value as ParagraphDraft['textAlign']
    } else if (['wordParagraphFormat', 'keepWithNext', 'pageBreakBefore'].includes(key)) {
      preserved[key] = value
    } else {
      throw new Error(`Unsupported captured paragraph property: ${key}`)
    }
  }
  if (Object.keys(preserved).length) draft.preservedAttrs = preserved
  const content = (block.content || []) as Array<Record<string, unknown>>
  // Editable subset: markless text runs, at most one image, at most one
  // complex-form PAGE field. Anything else is preserved verbatim and locked.
  let text = ''
  let image: Record<string, unknown> | null = null
  let page: Record<string, unknown> | null = null
  const editable = content.every(node => {
    if (node.type === 'text' && node.marks === undefined) {
      text += typeof node.text === 'string' ? node.text : ''
      return true
    }
    if (node.type === WORD_STORY_IMAGE_NODE && !image) {
      image = node.attrs as Record<string, unknown>
      return true
    }
    if (node.type === 'wordField' && !page) {
      const field = node.attrs as Record<string, unknown>
      if (field.kind === 'page' && (field.form === undefined || field.form === null || field.form === 'complex')) {
        page = field
        return true
      }
    }
    return false
  })
  if (!editable) {
    draft.lockedContent = content
    return draft
  }
  draft.text = text
  if (image) {
    const spec = image as unknown as { checksum: string; width: number; height: number; alt?: string }
    if (!catalogs.media.some(entry => entry.checksum === spec.checksum)) {
      throw new Error('Captured image is not in the trusted media catalog')
    }
    draft.imageChecksum = spec.checksum
    draft.imageWidth = String(spec.width)
    draft.imageHeight = String(spec.height)
    draft.imageAlt = spec.alt || ''
  }
  if (page) {
    draft.pageField = true
    draft.pageFieldCached = String((page as Record<string, unknown>).cached ?? '1')
  }
  return draft
}

function loadTableDraft(block: Record<string, unknown>, blockId: string,
  catalogs: WordRichStoryCatalogs): TableDraft {
  const attrs = (block.attrs || {}) as Record<string, unknown>
  const draft: TableDraft = { ...emptyTable(), blockId, cells: [] }
  for (const [key, value] of Object.entries(attrs)) {
    if (value === null || key === 'blockId') continue
    if (key !== 'styleId') throw new Error(`Unsupported captured table property: ${key}`)
    if (!catalogs.styles.some(style => style.styleId === value && style.type === 'table')) {
      throw new Error(`Captured table style "${String(value)}" is not in the catalog`)
    }
    draft.styleId = value as string
  }
  const rows = (block.content || []) as Array<{ content?: Array<Record<string, unknown>> }>
  draft.rows = String(rows.length)
  draft.columns = String(rows[0].content!.length)
  draft.cells = rows.map(row => row.content!.map(cell => {
    const paragraphs = (cell.content || []) as Array<Record<string, unknown>>
    if (paragraphs.length > 1) throw new Error('Captured table cells with multiple paragraphs are not editable')
    const paragraph = paragraphs[0]
    if (!paragraph) return ''
    const cellAttrs = Object.entries((paragraph.attrs || {}) as Record<string, unknown>)
      .filter(([, value]) => value !== null)
    if (cellAttrs.some(([key]) => key !== 'blockId')) {
      throw new Error('Captured table cell paragraphs with styles, lists or formatting are not editable')
    }
    const inline = (paragraph.content || []) as Array<Record<string, unknown>>
    if (inline.some(node => node.type !== 'text' || node.marks !== undefined)) {
      throw new Error('Captured table cells with images, fields or marks are not editable')
    }
    return inline.map(node => (typeof node.text === 'string' ? node.text : '')).join('')
  }))
  // Preserve captured per-cell paragraph block identities (never dropped).
  draft.cellBlockIds = rows.map(row => row.content!.map(cell => {
    const paragraph = ((cell.content || []) as Array<Record<string, unknown>>)[0]
    const id = paragraph && (paragraph.attrs as Record<string, unknown> | undefined)?.blockId
    return typeof id === 'string' ? id : ''
  }))
  return draft
}

export function NativeRichWordStoryDialog({ open, onClose, onSubmit, catalogs, captured }: {
  open: boolean
  onClose: () => void
  /** Receives the validated reviewed request; the parent hands it to the pipeline. */
  onSubmit: (request: WordRichStoryRequest) => void
  /** Verified package catalogs projected by the parent (read-only). */
  catalogs: WordRichStoryCatalogs
  /** Bound captured story slot being edited; `model` preloads the controls. */
  captured?: { kind: 'header' | 'footer'; variant: 'default' | 'first' | 'even';
    model?: Record<string, unknown> | null } | null
}) {
  const [initial] = useState<{ blocks: BlockDraft[]; loadError: string | null }>(() => {
    if (!captured?.model) {
      return { blocks: [{ kind: 'paragraph', paragraph: emptyParagraph() }], loadError: null }
    }
    try {
      return { blocks: richStoryDraftsFromModel(captured.model, catalogs), loadError: null }
    } catch (failure) {
      return { blocks: [], loadError: (failure as Error).message }
    }
  })
  const [op, setOp] = useState<'create' | 'update'>(captured ? 'update' : 'create')
  const [kind, setKind] = useState<'header' | 'footer'>(captured?.kind ?? 'header')
  const [variant, setVariant] = useState<'default' | 'first' | 'even'>(captured?.variant ?? 'default')
  const [blocks, setBlocks] = useState<BlockDraft[]>(initial.blocks)
  const [error, setError] = useState<string | null>(initial.loadError)

  const paragraphStyles = useMemo(() => catalogs.styles.filter(style => style.type === 'paragraph'), [catalogs])
  const tableStyles = useMemo(() => catalogs.styles.filter(style => style.type === 'table'), [catalogs])

  const patchParagraph = (index: number, patch: Partial<ParagraphDraft>): void =>
    setBlocks(blocks.map((block, at) =>
      at === index && block.kind === 'paragraph' ? { kind: 'paragraph', paragraph: { ...block.paragraph, ...patch } } : block))
  const patchTable = (index: number, patch: Partial<TableDraft>): void =>
    setBlocks(blocks.map((block, at) => {
      if (at !== index || block.kind !== 'table') return block
      const table = { ...block.table, ...patch }
      // Keep the cell text grid aligned with the bounded geometry.
      const rows = /^\d+$/.test(table.rows) ? Math.min(Number(table.rows), WORD_STORY_TABLE_LIMITS.rows) : 0
      const columns = /^\d+$/.test(table.columns) ? Math.min(Number(table.columns), WORD_STORY_TABLE_LIMITS.columns) : 0
      table.cells = Array.from({ length: rows }, (_, row) =>
        Array.from({ length: columns }, (_, column) => (table.cells[row] || [])[column] || ''))
      if (table.cellBlockIds) {
        table.cellBlockIds = Array.from({ length: rows }, (_, row) =>
          Array.from({ length: columns }, (_, column) => (table.cellBlockIds![row] || [])[column] || ''))
      }
      return { kind: 'table', table }
    }))

  const submit = (): void => {
    try {
      if (!blocks.length) throw new Error('Add at least one paragraph or table')
      if (op === 'update' && !captured) throw new Error('No captured story is selected for update')
      const model = buildRichStoryModel(blocks, catalogs)
      const request = buildWordRichStoryRequest({
        op, kind: op === 'update' ? captured!.kind : kind, variant: op === 'update' ? captured!.variant : variant, model
      })
      setError(null)
      onSubmit(request)
    } catch (failure) {
      setError((failure as Error).message)
    }
  }
  return (
    <Dialog open={open} onClose={onClose} maxWidth="md" fullWidth>
      <DialogTitle>Rich header/footer story</DialogTitle>
      <DialogContent>
        <Box sx={{ display: 'flex', gap: 2, alignItems: 'center', mb: 2 }}>
          <TextField select label="Operation" value={op} size="small"
            slotProps={{ htmlInput: { 'data-testid': 'rich-story-op' } }}
            onChange={event => setOp(event.target.value as 'create' | 'update')}>
            <MenuItem value="create">New story</MenuItem>
            <MenuItem value="update" disabled={!captured}>Update captured story</MenuItem>
          </TextField>
          <TextField select label="Story" value={kind} size="small" disabled={op === 'update'}
            slotProps={{ htmlInput: { 'data-testid': 'rich-story-kind' } }}
            onChange={event => setKind(event.target.value as 'header' | 'footer')}>
            <MenuItem value="header">Header</MenuItem>
            <MenuItem value="footer">Footer</MenuItem>
          </TextField>
          <TextField select label="Variant" value={variant} size="small" disabled={op === 'update'}
            slotProps={{ htmlInput: { 'data-testid': 'rich-story-variant' } }}
            onChange={event => setVariant(event.target.value as 'default' | 'first' | 'even')}>
            <MenuItem value="default">Default</MenuItem>
            <MenuItem value="first">First page</MenuItem>
            <MenuItem value="even">Even pages</MenuItem>
          </TextField>
        </Box>
        {blocks.map((block, index) => (
          <Box key={index} sx={{ border: '1px solid', borderColor: 'divider', borderRadius: 1, p: 1, mb: 1 }}>
            {block.kind === 'paragraph' ? (
              <Box sx={{ display: 'flex', flexWrap: 'wrap', alignItems: 'center', gap: 1 }}>
                {block.paragraph.lockedContent ? (
                  <Typography variant="caption" color="text.secondary"
                    data-testid={`rich-story-locked-${index}`} sx={{ width: '100%' }}>
                    Preserved formatting — text, images and fields are read-only for this paragraph;
                    style, list and alignment stay editable.
                  </Typography>
                ) : null}
                <TextField label="Text" value={block.paragraph.text} size="small"
                  disabled={!!block.paragraph.lockedContent}
                  slotProps={{ htmlInput: { 'data-testid': `rich-story-text-${index}` } }}
                  onChange={event => patchParagraph(index, { text: event.target.value })} />
                <TextField select label="Style" value={block.paragraph.styleId} size="small"
                  slotProps={{ htmlInput: { 'data-testid': `rich-story-style-${index}` } }}
                  onChange={event => patchParagraph(index, { styleId: event.target.value })}>
                  <MenuItem value="">(no style)</MenuItem>
                  {paragraphStyles.map(style =>
                    <MenuItem key={style.styleId} value={style.styleId}>{style.name || style.styleId}</MenuItem>)}
                </TextField>
                <TextField select label="List" value={block.paragraph.numId} size="small"
                  slotProps={{ htmlInput: { 'data-testid': `rich-story-list-${index}` } }}
                  onChange={event => patchParagraph(index, { numId: event.target.value })}>
                  <MenuItem value="">(no list)</MenuItem>
                  {catalogs.numbering.map(list =>
                    <MenuItem key={list.numId} value={String(list.numId)}>List {list.numId}</MenuItem>)}
                </TextField>
                <TextField select label="Level" value={block.paragraph.ilvl} size="small" sx={{ width: 90 }}
                  slotProps={{ htmlInput: { 'data-testid': `rich-story-ilvl-${index}` } }}
                  onChange={event => patchParagraph(index, { ilvl: event.target.value })}>
                  {Array.from({ length: 9 }, (_, ilvl) => <MenuItem key={ilvl} value={String(ilvl)}>{ilvl}</MenuItem>)}
                </TextField>
                <TextField select label="Align" value={block.paragraph.textAlign} size="small"
                  slotProps={{ htmlInput: { 'data-testid': `rich-story-align-${index}` } }}
                  onChange={event => patchParagraph(index, { textAlign: event.target.value as ParagraphDraft['textAlign'] })}>
                  {['', 'left', 'center', 'right', 'justify'].map(value =>
                    <MenuItem key={value} value={value}>{value || '(default)'}</MenuItem>)}
                </TextField>
                <TextField select label="Image" value={block.paragraph.imageChecksum} size="small"
                  disabled={!!block.paragraph.lockedContent}
                  slotProps={{ htmlInput: { 'data-testid': `rich-story-image-${index}` } }}
                  onChange={event => patchParagraph(index, { imageChecksum: event.target.value })}>
                  <MenuItem value="">(no image)</MenuItem>
                  {catalogs.media.map(media =>
                    <MenuItem key={media.checksum} value={media.checksum}>{media.label}</MenuItem>)}
                </TextField>
                {block.paragraph.imageChecksum ? (
                  <>
                    <TextField label="Width (px)" value={block.paragraph.imageWidth} size="small" sx={{ width: 110 }}
                      slotProps={{ htmlInput: { 'data-testid': `rich-story-image-width-${index}` } }}
                      onChange={event => patchParagraph(index, { imageWidth: event.target.value })} />
                    <TextField label="Height (px)" value={block.paragraph.imageHeight} size="small" sx={{ width: 110 }}
                      slotProps={{ htmlInput: { 'data-testid': `rich-story-image-height-${index}` } }}
                      onChange={event => patchParagraph(index, { imageHeight: event.target.value })} />
                    <TextField label="Alt text" value={block.paragraph.imageAlt} size="small"
                      slotProps={{ htmlInput: { 'data-testid': `rich-story-image-alt-${index}` } }}
                      onChange={event => patchParagraph(index, { imageAlt: event.target.value })} />
                  </>
                ) : null}
                <label style={{ marginLeft: 8 }}>
                  <input type="checkbox" data-testid={`rich-story-pagefield-${index}`}
                    disabled={!!block.paragraph.lockedContent}
                    checked={block.paragraph.pageField}
                    onChange={event => patchParagraph(index, { pageField: event.target.checked })} />
                  Page number
                </label>
                <Button size="small" data-testid={`rich-story-remove-${index}`}
                  onClick={() => setBlocks(blocks.filter((_, at) => at !== index))}>Remove</Button>
              </Box>
            ) : (
              <Box>
                <Box sx={{ display: 'flex', alignItems: 'center', gap: 1, mb: 1 }}>
                  <TextField select label="Table style" value={block.table.styleId} size="small"
                    slotProps={{ htmlInput: { 'data-testid': `rich-story-table-style-${index}` } }}
                    onChange={event => patchTable(index, { styleId: event.target.value })}>
                    <MenuItem value="">(no style)</MenuItem>
                    {tableStyles.map(style =>
                      <MenuItem key={style.styleId} value={style.styleId}>{style.name || style.styleId}</MenuItem>)}
                  </TextField>
                  <TextField label={`Rows (1-${WORD_STORY_TABLE_LIMITS.rows})`} value={block.table.rows} size="small"
                    slotProps={{ htmlInput: { 'data-testid': `rich-story-table-rows-${index}` } }}
                    onChange={event => patchTable(index, { rows: event.target.value })} />
                  <TextField label={`Columns (1-${WORD_STORY_TABLE_LIMITS.columns})`} value={block.table.columns}
                    size="small" slotProps={{ htmlInput: { 'data-testid': `rich-story-table-columns-${index}` } }}
                    onChange={event => patchTable(index, { columns: event.target.value })} />
                  <Button size="small" data-testid={`rich-story-remove-${index}`}
                    onClick={() => setBlocks(blocks.filter((_, at) => at !== index))}>Remove</Button>
                </Box>
                {block.table.cells.map((row, rowIndex) => (
                  <Box key={rowIndex} sx={{ display: 'flex', gap: 1, mb: 0.5 }}>
                    {row.map((cell, columnIndex) => (
                      <TextField key={columnIndex} value={cell} size="small" placeholder={`R${rowIndex + 1}C${columnIndex + 1}`}
                        slotProps={{ htmlInput: { 'data-testid': `rich-story-cell-${index}-${rowIndex}-${columnIndex}` } }}
                        onChange={event => patchTable(index, {
                          cells: block.table.cells.map((line, atRow) => atRow === rowIndex
                            ? line.map((value, atColumn) => atColumn === columnIndex ? event.target.value : value)
                            : line)
                        })} />
                    ))}
                  </Box>
                ))}
              </Box>
            )}
          </Box>
        ))}
        <Box sx={{ display: 'flex', gap: 1 }}>
          <Button size="small" data-testid="rich-story-add-paragraph"
            onClick={() => setBlocks([...blocks, { kind: 'paragraph', paragraph: emptyParagraph() }])}>
            Add paragraph
          </Button>
          <Button size="small" data-testid="rich-story-add-table"
            onClick={() => setBlocks([...blocks, { kind: 'table', table: emptyTable() }])}>
            Add table
          </Button>
        </Box>
        <Divider sx={{ my: 1.5 }} />
        <Typography variant="body2" color="text.secondary" data-testid="rich-story-summary">
          {blocks.length} block(s): {blocks.filter(block => block.kind === 'paragraph').length} paragraph(s),{' '}
          {blocks.filter(block => block.kind === 'table').length} table(s);{' '}
          {blocks.filter(block => block.kind === 'paragraph' && block.paragraph.styleId).length} styled,{' '}
          {blocks.filter(block => block.kind === 'paragraph' && block.paragraph.numId).length} listed,{' '}
          {blocks.filter(block => block.kind === 'paragraph' && block.paragraph.imageChecksum).length} with images.
        </Typography>
        {error ? <Typography color="error" data-testid="rich-story-error">{error}</Typography> : null}
      </DialogContent>
      <DialogActions>
        <Button onClick={onClose}>Cancel</Button>
        <Button variant="contained" data-testid="rich-story-submit" onClick={submit}>Review story change</Button>
      </DialogActions>
    </Dialog>
  )
}
