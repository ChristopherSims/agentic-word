/**
 * Advanced OOXML note adapter: rich note bodies and editable numbering.
 *
 * Extends the baseline note adapter (`notes.ts`, unchanged) with:
 * - Multi-paragraph editable note bodies: every paragraph of a note body is
 *   a `footnoteContent` block sharing the note's renderer `id`, ordered by
 *   the bounded `notePart` ordinal attr. Bodies containing tables or other
 *   unmodeled content still import read-only with a text preview.
 * - Root note-story numbering settings (`w:pos`, `w:numFmt`, `w:numStart`,
 *   `w:numRestart` inside `w:footnotePr`/`w:endnotePr`) are editable through
 *   bounded source-preserving ranged edits; unmodeled XML of the note part
 *   (separator notes, unmodeled props children) stays untouched.
 *
 * Safety (same discipline as the baseline adapter):
 * - Note parts resolve through document relationships; checksums are
 *   re-verified against current package bytes before any edit.
 * - Special separator/continuation notes are preserved byte-for-byte.
 * - Read-only notes refuse edits and removal; references cannot outlive
 *   their note; new notes allocate collision-checked ids.
 * - Pure with respect to caller state: `previous`, `next` and the block
 *   arrays are never mutated (they may be frozen). Derived durable bindings
 *   return in `PublishedNotes`; only note part bytes inside ctx.parts change.
 * - Strict (purl.oclc.org) packages refuse new note parts, as before.
 */
import { createHash, randomUUID } from 'crypto'
import { attribute, children, name, raw, escapeXml, parseXml, type XmlNode } from './xml'
import { appendXmlChildren } from './story-publication'
import {
  isWordNotes, isWordNoteBodyRef, type WordNoteBodyRef,
  type WordNoteKind, type WordNotes, type WordNoteStorySettings
} from '../../shared/ooxml-complex-content'
import {
  noteStory, noteSettingsRoot, allocateNoteId, createNoteStory, noteRendererId,
  type NoteAdapters, type NotesPackageContext, type NoteStory, type ImportedNotes, type PublishedNotes
} from './notes'
import { renderAuthoredTable, renderAuthoredNoteBody } from './expanded-complex-content'
import type { ModelNode } from './complex-tables'

const BODY_BLOCK_TYPES = ['footnoteContent', 'wordNoteBody']

/**
 * Injected complex-table wiring (owned by the caller, typically
 * `importComplexTable`/`compileComplexTable` bound to the paragraph
 * adapters). Without it, table-bearing note bodies stay read-only.
 */
export interface RichNoteTableAdapters {
  importTable(block: XmlNode, index: number): ModelNode | null
  compileTable(node: ModelNode, previous: ModelNode, block: XmlNode,
    ctx: { xml: string; wordNamespace: string }): string
  /**
   * Opt-in structural table authoring: inserting a brand-new table into a
   * captured note body and rendering brand-new table-bearing notes. Absent
   * (the default) preserves the historical refusal, because the canonical
   * schema attributes for authored note tables must be wired first.
   */
  structuralTables?: boolean
}

const MAX_NOTE_PARAGRAPHS = 32
const digest = (bytes: Buffer | string) => 'sha256:' + createHash('sha256').update(bytes).digest('hex')
const isBlank = (node: XmlNode) => node.type === 'text' && !node.data.trim()
const elements = (node: XmlNode): XmlNode[] => children(node).filter(child => !isBlank(child))
const textContent = (node: XmlNode): string => node.type === 'text' ? node.data : children(node).map(textContent).join('')
const elementName = (kind: WordNoteKind) => kind === 'footnote' ? 'w:footnote' : 'w:endnote'
const propsName = (kind: WordNoteKind) => kind === 'footnote' ? 'w:footnotePr' : 'w:endnotePr'
/** Modeled numbering properties in schema order inside w:footnotePr/w:endnotePr. */
const NUMBERING_ORDER = ['pos', 'numFmt', 'numStart', 'numRestart'] as const

/** Display identities, schema-default nulls and key order do not change note XML.
 * Source note IDs and paragraph/table bindings remain in the signature.
 */
function noteBodySignature(value: unknown, attributes = false): string {
  if (value === null || typeof value !== 'object') return JSON.stringify(value)
  if (Array.isArray(value)) return `[${value.map(entry => noteBodySignature(entry)).join(',')}]`
  return `{${Object.entries(value as Record<string, unknown>)
    .filter(([key, entry]) => entry !== undefined && (!attributes || (entry !== null && key !== 'blockId')))
    .sort(([left], [right]) => left < right ? -1 : left > right ? 1 : 0)
    .map(([key, entry]) => `${JSON.stringify(key)}:${noteBodySignature(entry, key === 'attrs')}`).join(',')}}`
}
type NumberingKey = (typeof NUMBERING_ORDER)[number]

const bodyAsParagraph = (block: ModelNode): ModelNode => {
  const { id, number: _number, notePart: _notePart, ...rest } = (block.attrs || {}) as Record<string, unknown>
  return { type: 'paragraph', attrs: { ...rest, blockId: id }, content: block.content }
}

/** Editable note body: only bounded editable paragraphs, nothing else. */
function editableBody(element: XmlNode, adapters: NoteAdapters): XmlNode[] | null {
  const content = elements(element)
  if (!content.length || content.length > MAX_NOTE_PARAGRAPHS) return null
  if (content.some(node => name(node) !== 'w:p')) return null
  return content.every(node => adapters.editableParagraph(node)) ? content : null
}

/**
 * Model a note body mixing paragraphs with tables as `wordNoteBody` content
 * blocks (source child order). Returns null when any child is outside the
 * bounded subset (drawings, fields, tracked changes stay read-only).
 */
function noteBodyBlocks(content: XmlNode[], adapters: NoteAdapters,
  tables: RichNoteTableAdapters): ModelNode[] | null {
  if (!content.length || content.length > 64) return null
  const blocks: ModelNode[] = []
  for (let index = 0; index < content.length; index++) {
    const child = content[index]
    if (name(child) === 'w:p' && adapters.editableParagraph(child)) {
      const inline = adapters.importInline(child)
      blocks.push({ type: 'paragraph',
        attrs: { blockId: randomUUID(), ...adapters.paragraphAttributes(child) },
        ...(inline.length ? { content: inline } : {}) })
      continue
    }
    if (name(child) === 'w:tbl') {
      const table = tables.importTable(child, index)
      if (!table) return null
      blocks.push(table)
      continue
    }
    return null
  }
  return blocks
}

/**
 * Import note stories with rich-body support. Multi-paragraph bodies whose
 * paragraphs are all editable import as multiple `footnoteContent` blocks
 * (one per paragraph, ordered by `notePart`); anything else imports
 * read-only with a text preview. Numbering settings (including `w:pos`)
 * are captured and stay editable through `compileRichNotes`.
 */
export function importRichNotes(ctx: NotesPackageContext, adapters: NoteAdapters,
  tables?: RichNoteTableAdapters): ImportedNotes | null {
  const stories = (['footnote', 'endnote'] as const)
    .map(kind => noteStory(ctx, kind))
    .filter((story): story is NoteStory => !!story)
  if (!stories.length) return null
  const metadata: WordNotes = { version: 1 }
  const blocks: ModelNode[] = []
  const referenceIds: Record<WordNoteKind, Map<number, string>> = { footnote: new Map(), endnote: new Map() }
  const settingsRoot = noteSettingsRoot(ctx)
  for (const story of stories) {
    const settings: WordNoteStorySettings = { partName: story.partName, checksum: digest(story.part.data), notes: [] }
    for (const props of [elements(story.root).find(node => name(node) === propsName(story.kind)), settingsRoot && elements(settingsRoot).find(node => name(node) === propsName(story.kind))]) {
      if (!props) continue
      const value = (tag: string) => {
        const node = elements(props).find(item => name(item) === tag)
        return node ? attribute(node, 'val') : undefined
      }
      const pos = value('w:pos')
      if (pos && ['pageEnd', 'beneathText', 'sectEnd', 'docEnd'].includes(pos)) {
        settings.pos = pos as WordNoteStorySettings['pos']
      }
      const fmt = value('w:numFmt')
      if (fmt && /^[a-zA-Z]{1,32}$/.test(fmt)) settings.numFmt = fmt
      const start = value('w:numStart')
      if (start && /^\d+$/.test(start) && Number(start) <= 32767) settings.numStart = Number(start)
      const restart = value('w:numRestart')
      if (restart && ['continuous', 'eachSect', 'eachPage'].includes(restart)) {
        settings.numRestart = restart as 'continuous' | 'eachSect' | 'eachPage'
      }
    }
    for (const [noteId, element] of Array.from(story.notes)) {
      const id = noteRendererId(story.kind, noteId)
      referenceIds[story.kind].set(noteId, id)
      const paragraphs = editableBody(element, adapters)
      const content = elements(element)
      const rich = !paragraphs && tables ? noteBodyBlocks(content, adapters, tables) : null
      settings.notes.push({ id, noteId, ...(paragraphs || rich ? {} : { readOnly: true as const }) })
      if (paragraphs) {
        paragraphs.forEach((paragraph, notePart) => {
          const inline = adapters.importInline(paragraph)
          blocks.push({ type: 'footnoteContent',
            attrs: { id, number: noteId, notePart, ...adapters.paragraphAttributes(paragraph) },
            ...(inline.length ? { content: inline } : {}) })
        })
      } else if (rich) {
        const ref: WordNoteBodyRef = { version: 1, id, kind: story.kind, parts: content.length }
        if (!isWordNoteBodyRef(ref)) throw new Error('Imported Word note body violates the canonical contract')
        blocks.push({ type: 'wordNoteBody', attrs: { id, number: noteId, kind: story.kind, wordNoteBody: ref },
          content: rich })
      } else {
        const preview = textContent(element).slice(0, 500)
        blocks.push({ type: 'footnoteContent', attrs: { id, number: noteId, notePart: 0 },
          ...(preview ? { content: [{ type: 'text', text: preview }] } : {}) })
      }
    }
    if (story.kind === 'footnote') metadata.footnotes = settings
    else metadata.endnotes = settings
  }
  if (!isWordNotes(metadata)) throw new Error('Imported Word notes violate the canonical contract')
  return { metadata, blocks, referenceIds }
}

/** Ordered, consecutive `notePart` bodies for one note id. */
function orderedBodies(blocks: ModelNode[], id: string): ModelNode[] {
  const bodies = blocks.filter(block => block.type === 'footnoteContent' && block.attrs?.id === id)
  if (bodies.length === 1 && (bodies[0].attrs?.notePart ?? null) === null) return bodies
  if (bodies.length > MAX_NOTE_PARAGRAPHS) throw new Error('Word note body budget exceeded')
  const sorted = [...bodies].sort((a, b) => Number(a.attrs?.notePart) - Number(b.attrs?.notePart))
  sorted.forEach((body, index) => {
    if (body.attrs?.notePart !== index) throw new Error('Word note body parts must be consecutive ordinals')
  })
  return sorted
}

/**
 * All body blocks for one note id: legacy `footnoteContent` multipart lists
 * or a single rich `wordNoteBody` block. The representation may not change
 * between publications (reimport instead).
 */
function bodiesFor(blocks: ModelNode[], id: string): ModelNode[] {
  const rich = blocks.filter(block => block.type === 'wordNoteBody' && block.attrs?.id === id)
  if (rich.length > 1) throw new Error('Word note bodies must be a single wordNoteBody block')
  return rich.length ? rich : orderedBodies(blocks, id)
}

/**
 * Compile a rich `wordNoteBody` block against its captured note element.
 * Paragraphs edit in place (renderParagraph with the source block), tables
 * edit in place through the injected complex-table compiler, paragraphs may
 * be inserted or deleted (the note must keep at least one paragraph). Table
 * insertion/removal requires the opt-in `structuralTables` capability, in
 * which case a new table is authored through `renderAuthoredTable` (still
 * bounded to the modeled subset; anything else refuses). The source child
 * order is preserved; the baseline (previous content) must map 1:1 onto the
 * captured source children, which guards drift.
 */
function compileNoteBody(story: NoteStory, element: XmlNode, previous: ModelNode, next: ModelNode,
  adapters: NoteAdapters, tables: RichNoteTableAdapters | undefined, wordNamespace: string): string {
  if (!tables) throw new Error('Word note table edits require the table adapters')
  const structural = tables.structuralTables === true
  const ref = next.attrs?.wordNoteBody
  if (!isWordNoteBodyRef(ref) || ref.id !== next.attrs?.id ||
    JSON.stringify(previous.attrs?.wordNoteBody) !== JSON.stringify(ref)) {
    throw new Error('Word note body identity changed')
  }
  const sourceChildren = elements(element)
  const prevContent = previous.content || [], nextContent = next.content || []
  if (!prevContent.length || !nextContent.length) throw new Error('Word note bodies cannot be emptied')
  if (sourceChildren.length !== prevContent.length ||
    sourceChildren.length > 64 || nextContent.length > 64) {
    throw new Error('Word note body baseline changed; reimport required')
  }
  const sourceTables = sourceChildren.filter(child => name(child) === 'w:tbl').length
  if (!structural && nextContent.filter(block => block.type === 'table').length !== sourceTables) {
    throw new Error('Word note table structure changes require an adapter')
  }
  // Baseline mapping: prevContent index i corresponds to sourceChildren[i].
  prevContent.forEach((block, index) => {
    const expected = name(sourceChildren[index]) === 'w:p' ? 'paragraph' : name(sourceChildren[index]) === 'w:tbl' ? 'table' : null
    if (!expected || block.type !== expected || !block.attrs?.blockId) {
      throw new Error('Word note body baseline changed; reimport required')
    }
  })
  const previousById = new Map(prevContent.map((block, index) => [block.attrs!.blockId, { block, index }]))
  const replacements: Array<{ start: number; end: number; value: string }> = []
  // Deletions: paragraphs always; tables only with the opt-in capability.
  const survivingIds = new Set(nextContent.map(block => block.attrs?.blockId))
  let paragraphCount = sourceChildren.filter(child => name(child) === 'w:p').length
  prevContent.forEach((block, index) => {
    if (survivingIds.has(block.attrs!.blockId)) return
    if (block.type !== 'paragraph' && !(structural && block.type === 'table')) {
      throw new Error('Word note tables cannot be removed through body edits')
    }
    if (block.type === 'paragraph') paragraphCount--
    replacements.push({ start: sourceChildren[index].startIndex!, end: sourceChildren[index].endIndex! + 1, value: '' })
  })
  const authorTable = (block: ModelNode): string => renderAuthoredTable(block, {
    wordNamespace,
    renderParagraph: (node) => adapters.renderParagraph(node, undefined, undefined)
  })
  let lastSource = -1
  let seenParagraph = false
  for (const block of nextContent) {
    const known = previousById.get(block.attrs?.blockId)
    if (!known) {
      const at = lastSource === -1
        ? element.startIndex! + raw(story.xml, element).match(/^<[^>]+>/)![0].length
        : sourceChildren[lastSource].endIndex! + 1
      if (block.type === 'table') {
        if (!structural) throw new Error('Word note tables cannot be inserted through body edits')
        if (!seenParagraph) throw new Error('Word notes must begin with a paragraph')
        replacements.push({ start: at, end: at, value: authorTable(block) })
        continue
      }
      if (block.type !== 'paragraph') throw new Error('Unsupported Word note body content')
      paragraphCount++
      seenParagraph = true
      replacements.push({ start: at, end: at, value: adapters.renderParagraph(block, undefined, undefined) })
      continue
    }
    if (known.index <= lastSource) throw new Error('Word note body blocks cannot be reordered')
    lastSource = known.index
    if (block.type === 'paragraph') seenParagraph = true
    const source = sourceChildren[known.index]
    if (JSON.stringify(block) === JSON.stringify(known.block)) continue
    if (block.type === 'paragraph') {
      replacements.push({ start: source.startIndex!, end: source.endIndex! + 1,
        value: adapters.renderParagraph(block, known.block, source) })
      continue
    }
    if (block.type === 'table') {
      replacements.push({ start: source.startIndex!, end: source.endIndex! + 1,
        value: tables.compileTable(block, known.block, source, { xml: story.xml, wordNamespace }) })
      continue
    }
    throw new Error('Unsupported Word note body content')
  }
  if (paragraphCount < 1) throw new Error('Word notes require at least one paragraph')
  let xml = story.xml
  replacements.sort((a, b) => b.start - a.start).forEach(change => {
    xml = xml.slice(0, change.start) + change.value + xml.slice(change.end)
  })
  return xml
}

/** Locate the story props element in a (re)parsed note part. */
function findProps(xml: string, kind: WordNoteKind): { root: XmlNode; props?: XmlNode } {
  const root = parseXml(xml).children.find(node => node.type === 'tag')!
  return { root, props: elements(root).find(node => name(node) === propsName(kind)) }
}

/**
 * Apply bounded numbering edits to a verified note story. Each property is
 * a ranged edit; missing properties insert in schema order; cleared
 * properties remove their element. Unmodeled props children stay untouched.
 */
function applyNumberingEdits(xml: string, kind: WordNoteKind,
  before: WordNoteStorySettings | undefined, after: WordNoteStorySettings): string {
  const changes = NUMBERING_ORDER.filter(key =>
    ((before?.[key] as string | number | undefined) ?? null) !== ((after[key] as string | number | undefined) ?? null))
  let output = xml
  for (const key of changes) {
    const value = after[key] as string | number | undefined
    const { root, props } = findProps(output, kind)
    const childXml = (val: string | number) => `<w:${key} w:val="${escapeXml(String(val))}"/>`
    if (!props) {
      // No props element: only additions are possible here; insert the props
      // element first per schema (footnotePr precedes the note elements).
      const additions = NUMBERING_ORDER.filter(item => after[item] !== undefined)
        .map(item => `<w:${item} w:val="${escapeXml(String(after[item] as string | number))}"/>`).join('')
      if (!additions) return output
      const opening = raw(output, root).match(/^<[^>]+>/)![0]
      return output.slice(0, root.startIndex! + opening.length) +
        `<${propsName(kind)}>${additions}</${propsName(kind)}>` + output.slice(root.startIndex! + opening.length)
    }
    const child = elements(props).find(node => name(node) === `w:${key}`)
    if (value === undefined) {
      if (child) output = output.slice(0, child.startIndex!) + output.slice(child.endIndex! + 1)
      continue
    }
    if (child) {
      const original = raw(output, child).match(/^<[^>]+>/)![0]
      const updated = / w:val="[^"]*"/.test(original)
        ? original.replace(/ w:val="[^"]*"/, ` w:val="${escapeXml(String(value))}"`)
        : original.replace(/\s*\/?>$/, tail => ` w:val="${escapeXml(String(value))}"${tail}`)
      output = output.slice(0, child.startIndex!) + updated + output.slice(child.startIndex! + original.length)
      continue
    }
    // Insert respecting the modeled schema order (unmodeled children first,
    // after pos, per CT_FtnProps/CT_EdnProps).
    const modeled = elements(props).filter(node =>
      NUMBERING_ORDER.some(item => name(node) === `w:${item}`))
    const anchor = modeled.filter(node =>
      NUMBERING_ORDER.indexOf(name(node).slice(2) as NumberingKey) < NUMBERING_ORDER.indexOf(key)).pop()
    if (anchor) {
      output = output.slice(0, anchor.endIndex! + 1) + childXml(value) + output.slice(anchor.endIndex! + 1)
    } else {
      const opening = raw(output, props).match(/^<[^>]+>/)![0]
      output = output.slice(0, props.startIndex! + opening.length) + childXml(value) +
        output.slice(props.startIndex! + opening.length)
    }
  }
  return output
}

/**
 * Compile note-story edits with rich bodies and editable numbering settings.
 * Same contract as `compileNotes` (pure, derived bindings returned, bodies
 * matched by id), plus:
 * - `pos`/`numFmt`/`numStart`/`numRestart` differences between `previous`
 *   and `next` are applied as bounded ranged edits (removal clears elements).
 * - Editable bodies may change paragraph count; the note body re-renders,
 *   keeping the reference-mark run on the first paragraph and preserving the
 *   paragraph properties of surviving paragraphs.
 */
export function compileRichNotes(previous: WordNotes | null, next: WordNotes | null,
  previousBlocks: ModelNode[], nextBlocks: ModelNode[],
  referenced: Record<WordNoteKind, Set<string>>,
  ctx: NotesPackageContext, adapters: NoteAdapters, tables?: RichNoteTableAdapters): PublishedNotes {
  if (next !== null && !isWordNotes(next)) throw new Error('Invalid Word notes metadata')
  const allocated = new Map<string, { kind: WordNoteKind; noteId: number }>()
  // Derived durable bindings; the caller's snapshot stays untouched.
  const derived = next ? structuredClone(next) as WordNotes : null
  const boundIds = new Set([...(derived?.footnotes?.notes || []), ...(derived?.endnotes?.notes || [])].map(note => note.id))
  const bodyIds = nextBlocks.filter(block => BODY_BLOCK_TYPES.includes(block.type)).map(block => String(block.attrs?.id || ''))
  for (const id of bodyIds) {
    if (!boundIds.has(id)) throw new Error(`Word note body has no binding metadata: ${id}`)
  }
  for (const id of Array.from(boundIds)) {
    if (!bodyIds.includes(id)) throw new Error(`Word note binding is missing its body: ${id}`)
  }
  for (const kind of ['footnote', 'endnote'] as const) {
    const key = kind === 'footnote' ? 'footnotes' : 'endnotes'
    const beforeStory = previous?.[key]
    const afterStory = derived?.[key]
    if (!afterStory) {
      if (beforeStory?.notes.length) throw new Error('Word note stories cannot be removed')
      continue
    }
    for (const binding of afterStory.notes) {
      const prior = beforeStory?.notes.find(note => note.id === binding.id)
      if (binding.noteId === undefined && prior?.noteId !== undefined) binding.noteId = prior.noteId
      if (binding.readOnly === undefined && prior?.readOnly) binding.readOnly = true
    }
    if (afterStory.partName === undefined && beforeStory?.partName !== undefined) {
      afterStory.partName = beforeStory.partName
      afterStory.checksum = beforeStory.checksum
    }
    const numberingChanged = NUMBERING_ORDER.some(setting =>
      ((beforeStory?.[setting] as string | number | undefined) ?? null) !==
      ((afterStory[setting] as string | number | undefined) ?? null))
    const changedBodies = (id: string) =>
      noteBodySignature(bodiesFor(previousBlocks, id)) !== noteBodySignature(bodiesFor(nextBlocks, id))
    const storyUnchanged = !numberingChanged &&
      JSON.stringify(beforeStory?.notes ?? null) === JSON.stringify(afterStory.notes ?? null) &&
      (beforeStory?.notes || []).every(note => !changedBodies(note.id))
    if (beforeStory && storyUnchanged) continue
    let story = noteStory(ctx, kind)
    if (beforeStory) {
      if (afterStory.partName !== beforeStory.partName || afterStory.checksum !== beforeStory.checksum) {
        throw new Error('Word note source binding changed')
      }
      if (!story || story.partName !== beforeStory.partName || digest(story.part.data) !== beforeStory.checksum) {
        throw new Error('Word note source does not match its binding')
      }
    } else if (story) {
      if (afterStory.partName !== story.partName || !afterStory.checksum) {
        throw new Error('Word note story binding mismatch')
      }
    } else {
      if (!afterStory.notes.length) {
        if (numberingChanged) throw new Error('Word note numbering requires an existing story')
        continue
      }
      story = createNoteStory(ctx, kind)
      afterStory.partName = story.partName
    }
    const refresh = () => {
      story!.part.data = Buffer.from(story!.xml, 'utf8')
      story = { ...noteStory(ctx, kind)! }
    }
    if (numberingChanged) {
      story.xml = applyNumberingEdits(story.xml, kind, beforeStory, afterStory)
      refresh()
    }
    const beforeBindings = new Map((beforeStory?.notes || []).map(note => [note.id, note]))
    const afterIds = new Set(afterStory.notes.map(note => note.id))
    // Removed notes: only previously editable, now unreferenced notes.
    for (const note of beforeStory?.notes || []) {
      if (afterIds.has(note.id)) continue
      if (note.readOnly) throw new Error('Read-only Word notes cannot be removed')
      if (referenced[kind].has(note.id)) throw new Error('Word note references cannot outlive their note')
      const element = story.notes.get(note.noteId!)
      if (element) {
        story.xml = story.xml.slice(0, element.startIndex!) + story.xml.slice(element.endIndex! + 1)
        refresh()
      }
    }
    // Edited and added notes.
    for (const binding of afterStory.notes) {
      const bodies = bodiesFor(nextBlocks, binding.id)
      const previousBodies = bodiesFor(previousBlocks, binding.id)
      const changed = noteBodySignature(bodies) !== noteBodySignature(previousBodies)
      const richNext = bodies.some(block => block.type === 'wordNoteBody')
      const richPrev = previousBodies.some(block => block.type === 'wordNoteBody')
      // A brand-new note may pick its representation; an existing note may not
      // switch between preview paragraphs and a rich `wordNoteBody`.
      const isNewNote = binding.noteId === undefined && !previousBodies.length
      if (richNext !== richPrev && !isNewNote) {
        throw new Error('Word note body representation changes require a reimport')
      }
      if (beforeBindings.get(binding.id)?.readOnly || binding.readOnly) {
        if (changed) throw new Error('Read-only Word notes cannot be edited')
        continue
      }
      if (binding.noteId === undefined) {
        if (!bodies.length) throw new Error('Word notes require a body')
        if (richNext && tables?.structuralTables !== true) {
          throw new Error('New Word notes with table bodies require an adapter')
        }
        const noteId = allocateNoteId(story)
        const rendered = richNext
          ? renderAuthoredNoteBody(kind, bodies[0].content || [], { wordNamespace: ctx.wordNamespace,
              renderParagraph: (node) => adapters.renderParagraph(node, undefined, undefined) })
          : renderRichNoteBody(kind, bodies, [], adapters)
        story.xml = appendXmlChildren(story.xml, `<${elementName(kind)} w:id="${noteId}">` +
          rendered + `</${elementName(kind)}>`)
        refresh()
        binding.noteId = noteId
        allocated.set(binding.id, { kind, noteId })
        continue
      }
      if (!changed) continue
      if (richNext) {
        if (bodies.length !== 1 || previousBodies.length !== 1) {
          throw new Error('Word note bodies must be a single wordNoteBody block')
        }
        const element = story.notes.get(binding.noteId)
        if (!element) throw new Error('Word note source element missing')
        story.xml = compileNoteBody(story, element, previousBodies[0], bodies[0], adapters, tables, ctx.wordNamespace)
        refresh()
        continue
      }
      if (!bodies.length) throw new Error('Word note bodies cannot be emptied while the note exists')
      const element = story.notes.get(binding.noteId)
      if (!element) throw new Error('Word note source element missing')
      const sourceParagraphs = editableBody(element, adapters)
      if (!sourceParagraphs) throw new Error('Read-only Word notes cannot be edited')
      if (bodies.length === sourceParagraphs.length && bodies.length === previousBodies.length) {
        const replacements: Array<{ start: number; end: number; value: string }> = []
        bodies.forEach((body, index) => {
          if ((body.attrs?.id ?? null) !== (previousBodies[index]?.attrs?.id ?? null)) {
            throw new Error('Word note identity changed')
          }
          replacements.push({ start: sourceParagraphs[index].startIndex!, end: sourceParagraphs[index].endIndex! + 1,
            value: adapters.renderParagraph(bodyAsParagraph(body), bodyAsParagraph(previousBodies[index]), sourceParagraphs[index]) })
        })
        replacements.sort((a, b) => b.start - a.start).forEach(change => {
          story!.xml = story!.xml.slice(0, change.start) + change.value + story!.xml.slice(change.end)
        })
        refresh()
        continue
      }
      // Paragraph-count change: re-render the whole body, preserving the
      // properties of surviving paragraphs and the reference-mark run.
      const rendered = renderRichNoteBody(kind, bodies, previousBodies, adapters, sourceParagraphs)
      const rawElement = raw(story.xml, element)
      const opening = rawElement.match(/^<[^>]+>/)![0]
      const closing = `</${'name' in element ? element.name : elementName(kind)}>`
      if (!rawElement.endsWith(closing)) throw new Error('Word note source range unavailable')
      story.xml = story.xml.slice(0, element.startIndex!) + opening + rendered +
        closing + story.xml.slice(element.endIndex! + 1)
      refresh()
    }
    afterStory.checksum = digest(story.part.data)
  }
  return { metadata: derived, allocated }
}

/** Render note body paragraphs; the first carries the reference-mark run. */
function renderRichNoteBody(kind: WordNoteKind, bodies: ModelNode[],
  previousBodies: ModelNode[], adapters: NoteAdapters, sourceParagraphs?: XmlNode[]): string {
  const refStyle = kind === 'footnote' ? 'FootnoteReference' : 'EndnoteReference'
  const refTag = kind === 'footnote' ? 'w:footnoteRef' : 'w:endnoteRef'
  return bodies.map((body, index) => {
    if (body.type !== 'footnoteContent') throw new Error('Word note bodies must be footnoteContent blocks')
    const rendered = adapters.renderParagraph(bodyAsParagraph(body),
      previousBodies[index] ? bodyAsParagraph(previousBodies[index]) : undefined,
      sourceParagraphs?.[index])
    return index === 0
      ? rendered.replace(/^<w:p(\s[^>]*)?>/, open =>
          `${open}<w:r><w:rPr><w:rStyle w:val="${refStyle}"/></w:rPr><${refTag}/></w:r>`)
      : rendered
  }).join('')
}
