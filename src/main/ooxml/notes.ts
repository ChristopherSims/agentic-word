/**
 * OOXML footnote/endnote adapter: note stories, references and numbering.
 *
 * Model mapping (canonical PM JSON):
 * - `<w:footnoteReference w:id="N"/>` / `<w:endnoteReference w:id="N"/>` runs
 *   become inline `footnoteReference` nodes (endnotes reuse the same node
 *   type; the kind lives in the doc-level `wordNotes` binding).
 * - Note bodies become trailing top-level `footnoteContent` blocks whose
 *   `id` matches the reference, matching the existing canonical exporter.
 * - `wordNotes` doc metadata binds renderer ids to OOXML note ids, part
 *   names, checksums and numbering settings (captured read-only).
 *
 * Safety:
 * - Note parts are resolved through document relationships, never by
 *   conventional filenames; checksums are verified against current bytes.
 * - Special notes (separator/continuationSeparator/continuationNotice) are
 *   preserved byte-for-byte and never edited or removed.
 * - Notes whose bodies are not a single plain editable paragraph import as
 *   read-only with a text preview; editing or removing them refuses.
 *   Numbering setting changes refuse.
 * - Removing a reference removes only notes that were fully editable and are
 *   no longer referenced; orphaned bodies refuse rather than dropping XML.
 * - New notes allocate collision-checked note ids; missing note parts are
 *   created with standard separator notes plus relationship and content-type
 *   entries (additive only; Strict packages refuse).
 */
import { createHash } from 'crypto'
import { posix } from 'path'
import type { OoxmlZipPart } from '../ooxml-zip'
import { attribute, children, name, namespace, escapeXml, parseXml, type XmlNode } from './xml'
import { appendXmlChildren } from './story-publication'
import { isWordNotes, type WordNoteKind, type WordNotes, type WordNoteStorySettings } from '../../shared/ooxml-complex-content'
import type { ModelNode } from './complex-tables'

const CONTENT_NS = 'http://schemas.openxmlformats.org/package/2006/content-types'
const REL_BASES = [
  'http://schemas.openxmlformats.org/officeDocument/2006/relationships',
  'http://purl.oclc.org/ooxml/officeDocument/relationships'
]
const PART_BASE: Record<WordNoteKind, string> = { footnote: 'footnotes', endnote: 'endnotes' }
const CONTENT_TYPES: Record<WordNoteKind, string> = {
  footnote: 'application/vnd.openxmlformats-officedocument.wordprocessingml.footnotes+xml',
  endnote: 'application/vnd.openxmlformats-officedocument.wordprocessingml.endnotes+xml'
}
const MAX_NOTES = 1000
const digest = (bytes: Buffer | string) => 'sha256:' + createHash('sha256').update(bytes).digest('hex')
const isBlank = (node: XmlNode) => node.type === 'text' && !node.data.trim()
const elements = (node: XmlNode): XmlNode[] => children(node).filter(child => !isBlank(child))
const textContent = (node: XmlNode): string => node.type === 'text' ? node.data : children(node).map(textContent).join('')

/** Paragraph helpers owned by the caller (word-fidelity), injected to avoid duplication. */
export interface NoteAdapters {
  editableParagraph(block: XmlNode): boolean
  importInline(block: XmlNode): ModelNode[]
  paragraphAttributes(block: XmlNode): Record<string, unknown>
  renderParagraph(node: ModelNode, previous: ModelNode | undefined, block: XmlNode | undefined): string
}

export interface NotesPackageContext {
  parts: OoxmlZipPart[]
  relationshipsPart: string // e.g. word/_rels/document.xml.rels
  wordNamespace: string
  relationshipNamespace: string
}

export interface NoteStory {
  kind: WordNoteKind
  partName: string
  part: OoxmlZipPart
  xml: string
  root: XmlNode
  /** Referable notes by OOXML w:id (special notes excluded). */
  notes: Map<number, XmlNode>
}

const elementName = (kind: WordNoteKind) => kind === 'footnote' ? 'w:footnote' : 'w:endnote'
const rootName = (kind: WordNoteKind) => kind === 'footnote' ? 'w:footnotes' : 'w:endnotes'

/** Resolve the note part for one kind through the document relationships. */
export function noteStory(ctx: NotesPackageContext, kind: WordNoteKind): NoteStory | null {
  const relationshipsPart = ctx.parts.find(part => part.name === ctx.relationshipsPart)
  if (!relationshipsPart) return null
  const root = parseXml(relationshipsPart.data.toString('utf8')).children.find(node => node.type === 'tag')
  if (!root) throw new Error('Invalid Word note relationships')
  const wanted = REL_BASES.map(base => `${base}/${PART_BASE[kind]}`)
  const matches = elements(root).filter(node => 'attribs' in node && wanted.includes(node.attribs.Type))
  if (matches.length > 1) throw new Error('Ambiguous Word note relationships')
  if (!matches.length) return null
  const relation = matches[0]
  if (!('attribs' in relation) || relation.attribs.TargetMode === 'External') {
    throw new Error('External Word notes are not editable')
  }
  const target = relation.attribs.Target
  if (!target || /\\|[\u0000-\u0020]|[?#%]|^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(target) || target.split('/').includes('..')) throw new Error('Unsafe Word note target')
  const partName = posix.normalize(target.startsWith('/') ? target.slice(1) : posix.join('word', target))
  if (partName === '..' || partName.startsWith('../')) throw new Error('Unsafe Word note target')
  const part = ctx.parts.find(item => item.name === partName)
  if (!part) throw new Error('Word note part missing')
  const xml = part.data.toString('utf8')
  const parsedRoot = parseXml(xml).children.find(node => node.type === 'tag')
  if (!parsedRoot || name(parsedRoot) !== rootName(kind)) throw new Error('Unsupported Word note root')
  const notes = new Map<number, XmlNode>()
  for (const note of elements(parsedRoot).filter(node => name(node) === elementName(kind))) {
    const id = attribute(note, 'id')
    if (!id || !/^-?\d+$/.test(id)) throw new Error('Invalid Word note identity')
    const value = Number(id)
    if (value < 1) continue // separator/continuation notes are preserved, not modeled
    if (value > 9999 || notes.has(value)) throw new Error('Invalid or duplicate Word note identity')
    notes.set(value, note)
  }
  if (notes.size > MAX_NOTES) throw new Error('Word note budget exceeded')
  return { kind, partName, part, xml, root: parsedRoot, notes }
}

/** Resolve the document settings root (`word/settings.xml`) through document relationships when present. */
export function noteSettingsRoot(ctx: NotesPackageContext): XmlNode | null {
  const relationshipsPart = ctx.parts.find(part => part.name === ctx.relationshipsPart)
  if (!relationshipsPart) return null
  const root = parseXml(relationshipsPart.data.toString('utf8')).children.find(node => node.type === 'tag')
  if (!root) return null
  const wanted = REL_BASES.map(base => `${base}/settings`)
  const matches = elements(root).filter(node => 'attribs' in node && wanted.includes(node.attribs.Type))
  if (matches.length !== 1) return null
  const relation = matches[0]
  if (!('attribs' in relation) || relation.attribs.TargetMode === 'External') return null
  const target = relation.attribs.Target
  if (!target || /\\|[\u0000-\u0020]|[?#%]|^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(target) || target.split('/').includes('..')) return null
  const partName = posix.normalize(target.startsWith('/') ? target.slice(1) : posix.join('word', target))
  if (partName === '..' || partName.startsWith('../')) return null
  const part = ctx.parts.find(item => item.name === partName)
  if (!part) return null
  return parseXml(part.data.toString('utf8')).children.find(node => node.type === 'tag') ?? null
}

const rendererId = (kind: WordNoteKind, noteId: number) => `fn-word-${kind}-${noteId}`
export const noteRendererId = rendererId

/** Reference element recognized inside runs during paragraph import. */
export function noteReference(runChild: XmlNode): { kind: WordNoteKind; noteId: number } | null {
  const tag = name(runChild)
  const kind: WordNoteKind | null = tag === 'w:footnoteReference' ? 'footnote' : tag === 'w:endnoteReference' ? 'endnote' : null
  if (!kind) return null
  const id = attribute(runChild, 'id')
  if (!id || !/^\d+$/.test(id) || Number(id) < 1 || Number(id) > 9999) return null
  return { kind, noteId: Number(id) }
}

/** Render a note reference run for paragraph compilation. */
export function renderNoteReferenceRun(kind: WordNoteKind, noteId: number): string {
  if (!Number.isInteger(noteId) || noteId < 1 || noteId > 9999) throw new Error('Invalid Word note identity')
  return `<w:r><${kind === 'footnote' ? 'w:footnoteReference' : 'w:endnoteReference'} w:id="${noteId}"/></w:r>`
}

export interface ImportedNotes {
  metadata: WordNotes
  /** footnoteContent blocks to append to the canonical document. */
  blocks: ModelNode[]
  /** Map OOXML note id -> renderer id, per kind. */
  referenceIds: Record<WordNoteKind, Map<number, string>>
}

/**
 * Import footnote/endnote stories. Single-paragraph plain-text bodies become
 * editable `footnoteContent` blocks; other bodies import read-only with a
 * text preview. Numbering settings are captured read-only. Returns null when
 * no note parts exist.
 */
export function importNotes(ctx: NotesPackageContext, adapters: NoteAdapters): ImportedNotes | null {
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
    const propTag = story.kind === 'footnote' ? 'w:footnotePr' : 'w:endnotePr'
    for (const props of [elements(story.root).find(node => name(node) === propTag), settingsRoot && elements(settingsRoot).find(node => name(node) === propTag)]) {
      if (!props) continue
      const fmt = elements(props).find(node => name(node) === 'w:numFmt')
      const start = elements(props).find(node => name(node) === 'w:numStart')
      const restart = elements(props).find(node => name(node) === 'w:numRestart')
      const fmtValue = fmt && attribute(fmt, 'val')
      if (fmtValue && /^[a-zA-Z]{1,32}$/.test(fmtValue)) settings.numFmt = fmtValue
      const startValue = start && attribute(start, 'val')
      if (startValue && /^\d+$/.test(startValue) && Number(startValue) <= 32767) settings.numStart = Number(startValue)
      const restartValue = restart && attribute(restart, 'val')
      if (restartValue && ['continuous', 'eachSect', 'eachPage'].includes(restartValue)) {
        settings.numRestart = restartValue as 'continuous' | 'eachSect' | 'eachPage'
      }
    }
    for (const [noteId, element] of Array.from(story.notes)) {
      const id = rendererId(story.kind, noteId)
      referenceIds[story.kind].set(noteId, id)
      const paragraphs = elements(element).filter(node => name(node) === 'w:p')
      const supported = paragraphs.length === 1 && elements(element).length === 1 && adapters.editableParagraph(paragraphs[0])
      settings.notes.push({ id, noteId, ...(supported ? {} : { readOnly: true as const }) })
      if (supported) {
        const inline = adapters.importInline(paragraphs[0])
        blocks.push({ type: 'footnoteContent',
          attrs: { id, number: noteId, ...adapters.paragraphAttributes(paragraphs[0]) },
          ...(inline.length ? { content: inline } : {}) })
      } else {
        const preview = textContent(element).slice(0, 500)
        blocks.push({ type: 'footnoteContent', attrs: { id, number: noteId },
          ...(preview ? { content: [{ type: 'text', text: preview }] } : {}) })
      }
    }
    if (story.kind === 'footnote') metadata.footnotes = settings
    else metadata.endnotes = settings
  }
  if (!isWordNotes(metadata)) throw new Error('Imported Word notes violate the canonical contract')
  return { metadata, blocks, referenceIds }
}

const bodyAsParagraph = (block: ModelNode): ModelNode => {
  const { id, number: _number, ...rest } = (block.attrs || {}) as Record<string, unknown>
  return { type: 'paragraph', attrs: { ...rest, blockId: id }, content: block.content }
}

/**
 * Derived durable note bindings returned by `compileNotes`. The canonical
 * sidecar keeps the caller's authored `wordNotes` metadata unchanged; this
 * derived value records package bindings (part names, checksums, allocated
 * note ids) for the published package and is passed as `previous` on the
 * next publication.
 */
export interface PublishedNotes {
  /** Derived durable bindings for the published package. Never the caller's object. */
  metadata: WordNotes | null
  /** Newly allocated note ids by renderer id (for rendering reference runs). */
  allocated: Map<string, { kind: WordNoteKind; noteId: number }>
}

/**
 * Compile note-story edits. Pure with respect to caller state: `previous`,
 * `next`, `previousBlocks` and `nextBlocks` are never mutated (they may be
 * frozen). Derived bindings are returned separately in `PublishedNotes`.
 *
 * Consecutive publication: the canonical sidecar may keep authored metadata
 * whose new notes have no `noteId`. When a previous derived publication
 * bound the same renderer id, the existing package note is edited in place
 * rather than allocating a fresh one. Source bytes are re-verified through
 * the trusted package reimport (`noteStory`) before any edit.
 *
 * Note part bytes are mutated inside ctx.parts (that is the publication
 * output); nothing else is a side effect.
 */
export function compileNotes(previous: WordNotes | null, next: WordNotes | null,
  previousBlocks: ModelNode[], nextBlocks: ModelNode[],
  referenced: Record<WordNoteKind, Set<string>>,
  ctx: NotesPackageContext, adapters: NoteAdapters): PublishedNotes {
  if (next !== null && !isWordNotes(next)) throw new Error('Invalid Word notes metadata')
  const allocated = new Map<string, { kind: WordNoteKind; noteId: number }>()
  // Derived durable bindings; the caller's snapshot stays untouched.
  const derived = next ? structuredClone(next) as WordNotes : null
  // Body/binding correspondence: a body without binding metadata (or a
  // binding without a body) is an explicit failure, never a silent guess.
  const boundIds = new Set([...(derived?.footnotes?.notes || []), ...(derived?.endnotes?.notes || [])].map(note => note.id))
  const bodyIds = nextBlocks.filter(block => block.type === 'footnoteContent').map(block => String(block.attrs?.id || ''))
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
    // Inherit durable package bindings for authored notes already published.
    for (const binding of afterStory.notes) {
      const prior = beforeStory?.notes.find(note => note.id === binding.id)
      if (binding.noteId === undefined && prior?.noteId !== undefined) binding.noteId = prior.noteId
      if (binding.readOnly === undefined && prior?.readOnly) binding.readOnly = true
    }
    if (afterStory.partName === undefined && beforeStory?.partName !== undefined) {
      afterStory.partName = beforeStory.partName
      afterStory.checksum = beforeStory.checksum
    }
    if ((beforeStory?.numFmt ?? null) !== (afterStory.numFmt ?? null) ||
      (beforeStory?.numStart ?? null) !== (afterStory.numStart ?? null) ||
      (beforeStory?.numRestart ?? null) !== (afterStory.numRestart ?? null)) {
      throw new Error('Word note numbering settings are read-only')
    }
    const changedBodies = (id: string) =>
      JSON.stringify(previousBlocks.filter(block => block.attrs?.id === id)) !==
      JSON.stringify(nextBlocks.filter(block => block.attrs?.id === id))
    const storyUnchanged = JSON.stringify(beforeStory ?? null) === JSON.stringify(afterStory ?? null) &&
      [...(beforeStory?.notes || [])].every(note => !changedBodies(note.id))
    if (beforeStory && storyUnchanged) continue
    let story = noteStory(ctx, kind)
    if (beforeStory) {
      // The source binding (part + captured checksum) cannot be reassigned.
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
      if (!afterStory.notes.length) continue
      story = createNoteStory(ctx, kind)
      afterStory.partName = story.partName
    }
    const refresh = () => {
      story!.part.data = Buffer.from(story!.xml, 'utf8')
      const reparsed = noteStory(ctx, kind)!
      story = { ...reparsed }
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
      const bodies = nextBlocks.filter(block => block.type === 'footnoteContent' && block.attrs?.id === binding.id)
      const previousBodies = previousBlocks.filter(block => block.type === 'footnoteContent' && block.attrs?.id === binding.id)
      const changed = JSON.stringify(bodies) !== JSON.stringify(previousBodies)
      if (beforeBindings.get(binding.id)?.readOnly || binding.readOnly) {
        if (changed) throw new Error('Read-only Word notes cannot be edited')
        continue
      }
      if (binding.noteId === undefined) {
        if (!bodies.length) throw new Error('Word notes require a body')
        const noteId = allocateNoteId(story)
        story.xml = appendXmlChildren(story.xml, renderNoteBody(kind, noteId, bodies, adapters))
        refresh()
        binding.noteId = noteId
        allocated.set(binding.id, { kind, noteId })
        continue
      }
      if (!changed) continue
      if (!bodies.length) throw new Error('Word note bodies cannot be emptied while the note exists')
      const element = story.notes.get(binding.noteId)
      if (!element) throw new Error('Word note source element missing')
      const sourceParagraphs = elements(element).filter(node => name(node) === 'w:p')
      if (bodies.length !== sourceParagraphs.length || bodies.length !== previousBodies.length) {
        throw new Error('Word note paragraph structure changes require an adapter')
      }
      const replacements: Array<{ start: number; end: number; value: string }> = []
      bodies.forEach((body, index) => {
        if (body.type !== 'footnoteContent') throw new Error('Word note bodies must be footnoteContent blocks')
        if ((body.attrs?.id ?? null) !== (previousBodies[index]?.attrs?.id ?? null)) throw new Error('Word note identity changed')
        replacements.push({ start: sourceParagraphs[index].startIndex!, end: sourceParagraphs[index].endIndex! + 1,
          value: adapters.renderParagraph(bodyAsParagraph(body), bodyAsParagraph(previousBodies[index]), sourceParagraphs[index]) })
      })
      replacements.sort((a, b) => b.start - a.start).forEach(change => {
        story!.xml = story!.xml.slice(0, change.start) + change.value + story!.xml.slice(change.end)
      })
      refresh()
    }
    afterStory.checksum = digest(story.part.data)
  }
  return { metadata: derived, allocated }
}

/** Exported for the advanced note adapter (rich bodies, numbering edits). */
export function allocateNoteId(story: NoteStory): number {
  let candidate = 1
  while (story.notes.has(candidate)) {
    if (++candidate > 9999) throw new Error('Word note identity budget exceeded')
  }
  return candidate
}

/** Render a brand-new note element; the first paragraph carries the reference-mark run. */
export function renderNoteBody(kind: WordNoteKind, noteId: number, bodies: ModelNode[], adapters: NoteAdapters): string {
  const refStyle = kind === 'footnote' ? 'FootnoteReference' : 'EndnoteReference'
  const refTag = kind === 'footnote' ? 'w:footnoteRef' : 'w:endnoteRef'
  const paragraphs = bodies.map((body, index) => {
    if (body.type !== 'footnoteContent') throw new Error('Word note bodies must be footnoteContent blocks')
    const rendered = adapters.renderParagraph(bodyAsParagraph(body), undefined, undefined)
    return index === 0
      ? rendered.replace(/^<w:p(\s[^>]*)?>/, open =>
          `${open}<w:r><w:rPr><w:rStyle w:val="${refStyle}"/></w:rPr><${refTag}/></w:r>`)
      : rendered
  }).join('')
  return `<${elementName(kind)} w:id="${noteId}">${paragraphs}</${elementName(kind)}>`
}

/**
 * Create a missing note part with standard separator notes, relationship and
 * content-type override. Additive only; existing parts are never replaced.
 */
/** Exported for the advanced note adapter; creation semantics unchanged. */
export function createNoteStory(ctx: NotesPackageContext, kind: WordNoteKind): NoteStory {
  if (ctx.wordNamespace.includes('purl.oclc.org')) throw new Error('Strict Word packages do not accept new note parts yet')
  const partName = `word/${PART_BASE[kind]}.xml`
  if (ctx.parts.some(part => part.name === partName)) throw new Error('Word note part name collision')
  const xml = `<${rootName(kind)} xmlns:w="${escapeXml(ctx.wordNamespace)}">` +
    `<${elementName(kind)} w:type="separator" w:id="-1"><w:p><w:r><w:separator/></w:r></w:p></${elementName(kind)}>` +
    `<${elementName(kind)} w:type="continuationSeparator" w:id="0"><w:p><w:r><w:continuationSeparator/></w:r></w:p></${elementName(kind)}>` +
    `</${rootName(kind)}>`
  ctx.parts.push({ name: partName, data: Buffer.from(xml, 'utf8') })
  const relationshipsPart = ctx.parts.find(part => part.name === ctx.relationshipsPart)
  if (!relationshipsPart) throw new Error('Word note relationships are missing')
  const relXml = relationshipsPart.data.toString('utf8')
  const relRoot = parseXml(relXml).children.find(node => node.type === 'tag')
  if (!relRoot || !('name' in relRoot)) throw new Error('Invalid Word note relationships')
  const relChild = (relRoot.name.includes(':') ? relRoot.name.split(':')[0] + ':' : '') + 'Relationship'
  const existing = elements(relRoot).map(node => 'attribs' in node ? node.attribs.Id : '')
  let counter = 1, id = ''
  do {
    if (counter > 10000) throw new Error('Word note relationship budget exceeded')
    id = `lexicon-${PART_BASE[kind]}-${counter++}`
  } while (existing.includes(id))
  relationshipsPart.data = Buffer.from(appendXmlChildren(relXml,
    `<${relChild} Id="${id}" Type="${escapeXml(ctx.relationshipNamespace)}/${PART_BASE[kind]}" Target="${PART_BASE[kind]}.xml"/>`))
  const typesPart = ctx.parts.find(part => part.name === '[Content_Types].xml')
  if (!typesPart) throw new Error('Word note content types are missing')
  const typesXml = typesPart.data.toString('utf8')
  const typesRoot = parseXml(typesXml).children.find(node => node.type === 'tag')
  if (!typesRoot || !('name' in typesRoot)) throw new Error('Unsupported package content types root')
  if (typesRoot.name !== 'Types' || namespace(typesRoot, '') !== CONTENT_NS) {
    throw new Error('Unsupported package content types root')
  }
  const typeChild = (typesRoot.name.includes(':') ? typesRoot.name.split(':')[0] + ':' : '') + 'Override'
  typesPart.data = Buffer.from(appendXmlChildren(typesXml,
    `<${typeChild} PartName="/${partName}" ContentType="${escapeXml(CONTENT_TYPES[kind])}"/>`))
  const story = noteStory(ctx, kind)
  if (!story) throw new Error('Word note part creation failed')
  return story
}
