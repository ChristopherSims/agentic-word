/**
 * Source-bound rich story authoring, track 2: styles, lists, images and
 * tables in header/footer stories.
 *
 * Extends the proved baseline renderer (`story-authoring.ts`) with bindings
 * that resolve against *package-owned* state only, through an explicit
 * trusted context the parent passes in (`WordStoryRichContext`):
 *
 * - Paragraph/table styles resolve by name in the package styles catalog
 *   (read-only via `readStyleCatalog`); unknown ids or wrong style types
 *   fail closed — no style part is ever created or modified here.
 * - List bindings (`{ numId, ilvl }`) resolve in the package numbering
 *   catalog (read-only via `readNumberingCatalog`); unknown instances or
 *   levels fail closed — no numbering part is created or modified here.
 * - Images bind media by sha256 checksum of verified package bytes; the
 *   renderer allocates the new story part's *own* relationships part and
 *   emits `wp:inline` drawings referencing it. Renderer-supplied part names,
 *   relationship ids and external/linked images are unrepresentable.
 * - Tables are bounded rectangular grids of story paragraphs; typed field
 *   nodes stay top-level only, so the field catalog's block anchoring is
 *   unchanged.
 *
 * Every emitted part is re-imported and proved (`proveRichWordStoryPart`)
 * against the exact authored model: block identities, styles, numbering,
 * images, table geometry, field catalog and text projection must match the
 * candidate model exactly, and untouched package parts (styles, numbering,
 * media, body, other stories) are preserved byte-for-byte.
 */
import { createHash } from 'crypto'
import type { OoxmlZipPart } from '../ooxml-zip'
import { attribute, children, escapeXml, name, namespace, parseXml, text, type XmlNode } from './xml'
import { paragraphFormatChanges, importParagraphFormat } from './paragraph-format'
import { importRunStyle, type RunMark } from './run-format'
import { importRunHighlight } from './run-highlight'
import { importRunLanguage } from './run-language'
import { importWordStoryFields } from './fields'
import { verifyImageBytes } from './images'
import { readStyleCatalog, type OoxmlStyleCatalog } from './styles'
import { readNumberingCatalog, type OoxmlNumberingCatalog } from './numbering'
import { publishStoryPartBound, publishStoryRelationshipsPart } from './story-publication'
import { storyRelationshipNamespace } from './sections'
import {
  renderWordStoryRun, renderWordStoryField, wordStoryPropertyFragments, orderWordStoryProperties
} from './story-authoring'
import type { WordStory } from '../../shared/word-stories'
import type { WordParagraphFormat } from '../../shared/word-formatting'
import { isWordFields, type WordFields } from '../../shared/ooxml-annotations'
import {
  isWordStoryFieldNode, wordStoryFieldNodeInstruction,
  type WordStoryFieldNodeAttrs, type WordStoryFieldParams
} from '../../shared/word-story-fields'
import {
  isWordStoryImageSpec, isWordStoryListBinding, isWordStoryRichModel, isWordStoryStyleId,
  richStoryModelBlockIds, WORD_STORY_IMAGE_NODE, WORD_STORY_TABLE_CELL_NODE, WORD_STORY_TABLE_NODE,
  WORD_STORY_TABLE_ROW_NODE, type WordStoryImageMediaType, type WordStoryImageSpec, type WordStoryListBinding
} from '../../shared/word-story-rich'

const sha256 = (bytes: Buffer | string): string => 'sha256:' + createHash('sha256').update(bytes).digest('hex')
const EMU_PER_PIXEL = 9525

/** Package relationship namespace URIs (Transitional and Strict). */
const RELATIONSHIP_URIS = new Set([
  'http://schemas.openxmlformats.org/officeDocument/2006/relationships',
  'http://purl.oclc.org/ooxml/officeDocument/relationships'
])
const PACKAGE_RELATIONSHIPS_NS = 'http://schemas.openxmlformats.org/package/2006/relationships'

/** DrawingML namespaces follow the package's Word namespace variant. */
function drawingNamespaces(wordNamespace: string): { wp: string; a: string; pic: string } {
  if (wordNamespace === 'http://schemas.openxmlformats.org/wordprocessingml/2006/main') {
    return {
      wp: 'http://schemas.openxmlformats.org/drawingml/2006/wordprocessingDrawing',
      a: 'http://schemas.openxmlformats.org/drawingml/2006/main',
      pic: 'http://schemas.openxmlformats.org/drawingml/2006/picture'
    }
  }
  if (wordNamespace === 'http://purl.oclc.org/ooxml/wordprocessingml/main') {
    return {
      wp: 'http://purl.oclc.org/ooxml/drawingml/wordprocessingDrawing',
      a: 'http://purl.oclc.org/ooxml/drawingml/main',
      pic: 'http://purl.oclc.org/ooxml/drawingml/picture'
    }
  }
  throw new Error('Unsupported Word story namespace')
}

/** CT_PPr schema order for the properties this renderer emits. */
const RICH_PARAGRAPH_PROPERTY_ORDER: Record<string, number> = {
  'w:pStyle': 1, 'w:keepNext': 2, 'w:keepLines': 3, 'w:pageBreakBefore': 4, 'w:widowControl': 6,
  'w:numPr': 7, 'w:tabs': 11, 'w:bidi': 12, 'w:spacing': 21, 'w:ind': 22, 'w:jc': 26
}

const RICH_PARAGRAPH_ATTRIBUTES = [
  'blockId', 'wordBlock', 'textAlign', 'wordParagraphFormat', 'pageBreakBefore', 'keepWithNext',
  'styleId', 'wordNumbering'
]
// Shared editor schema defaults that never author story bindings; null stays inert.
const NULL_RICH_PARAGRAPH_DEFAULTS =
  ['wordStyleId', 'wordNumberingLabel', 'wordStyleDisplay', 'wordSectionId', 'wordImageRuns', 'wordAnchorStandalone']
const ALIGNMENTS: Record<string, string> = { left: 'left', right: 'right', center: 'center', justify: 'both' }

/** Trusted media entry: verified package media the story may reference by checksum. */
export interface WordStoryTrustedMedia {
  partName: string
  /** `sha256:<hex>` of the current package bytes — the binding identity. */
  checksum: string
  mediaType: WordStoryImageMediaType
}

/**
 * Explicit trusted context for rich story authoring. The parent builds it
 * from the package under edit (see `wordStoryRichContext`); the renderer
 * treats it as the *only* authority and never widens it.
 */
export interface WordStoryRichContext {
  parts: OoxmlZipPart[]
  wordNamespace: string
  relationshipNamespace: string
  /** Read-only package styles catalog (null when the package has no styles part). */
  styles: OoxmlStyleCatalog | null
  /** Read-only package numbering catalog (null when the package has no numbering). */
  numbering: OoxmlNumberingCatalog | null
  /** Verified package media, checksummed from actual part bytes. */
  media: WordStoryTrustedMedia[]
}

const MEDIA_BY_EXTENSION: Record<string, WordStoryImageMediaType> = {
  png: 'image/png', jpg: 'image/jpeg', jpeg: 'image/jpeg', gif: 'image/gif', webp: 'image/webp'
}

/** Declared content types from [Content_Types].xml (Defaults by extension, Overrides by part). */
function declaredContentTypes(parts: OoxmlZipPart[]): { extensions: Map<string, string>; parts: Map<string, string> } {
  const types = parts.find(part => part.name === '[Content_Types].xml')
  const extensions = new Map<string, string>(), overrides = new Map<string, string>()
  if (!types) return { extensions, parts: overrides }
  const root = parseXml(types.data.toString('utf8')).children.find(node => node.type === 'tag')
  if (!root) return { extensions, parts: overrides }
  for (const node of children(root)) {
    if (!('attribs' in node)) continue
    const local = 'name' in node ? node.name.split(':').pop() : ''
    if (local === 'Default' && node.attribs.Extension && node.attribs.ContentType) {
      extensions.set(node.attribs.Extension.toLowerCase(), node.attribs.ContentType)
    }
    if (local === 'Override' && node.attribs.PartName && node.attribs.ContentType) {
      overrides.set(node.attribs.PartName.replace(/^\//, ''), node.attribs.ContentType)
    }
  }
  return { extensions, parts: overrides }
}

/**
 * Build the trusted context from the package under edit, using the existing
 * adapters read-only: styles and numbering resolve through document
 * relationships (never by convention), and media is enumerated from actual
 * `word/media/*` parts whose bytes pass signature/type verification and
 * whose declared content type matches.
 */
export function wordStoryRichContext(parts: OoxmlZipPart[], wordNamespace: string): WordStoryRichContext {
  const relationshipNamespace = storyRelationshipNamespace(wordNamespace)
  const declared = declaredContentTypes(parts)
  const media: WordStoryTrustedMedia[] = []
  for (const part of parts) {
    const match = part.name.match(/^word\/media\/[a-zA-Z0-9_.-]{1,128}\.(png|jpe?g|gif|webp)$/)
    if (!match) continue
    const mediaType = MEDIA_BY_EXTENSION[part.name.split('.').pop()!.toLowerCase()]
    const declaredType = declared.parts.get(part.name) ||
      declared.extensions.get(part.name.split('.').pop()!.toLowerCase())
    if (declaredType !== mediaType) continue
    verifyImageBytes(part.data, mediaType)
    media.push({ partName: part.name, checksum: sha256(part.data), mediaType })
  }
  return { parts, wordNamespace, relationshipNamespace, styles: readStyleCatalog(parts), numbering: readNumberingCatalog(parts), media }
}

// ─── Source-bound resolution (fail closed, read-only) ───

function resolveStoryStyle(ctx: WordStoryRichContext, styleId: string, type: 'paragraph' | 'table'): void {
  if (!ctx.styles) throw new Error('Word story style binding requires a package styles catalog')
  const style = ctx.styles.styles.find(entry => entry.styleId === styleId)
  if (!style) throw new Error(`Unknown Word story style: ${styleId}`)
  if (style.type !== type) throw new Error(`Word story style "${styleId}" is not a ${type} style`)
}

function resolveStoryList(ctx: WordStoryRichContext, binding: WordStoryListBinding): void {
  if (!ctx.numbering) throw new Error('Word story list binding requires a package numbering catalog')
  const instance = ctx.numbering.nums.find(entry => entry.numId === binding.numId)
  if (!instance) throw new Error(`Unknown Word story numbering instance: ${binding.numId}`)
  const abstract = ctx.numbering.abstracts.find(entry => entry.abstractNumId === instance.abstractNumId)
  if (!abstract) throw new Error('Word story numbering instance has no abstract definition')
  const override = instance.overrides.find(entry => entry.ilvl === binding.ilvl && entry.level)
  if (!override && !abstract.levels.some(level => level.ilvl === binding.ilvl)) {
    throw new Error(`Unknown Word story numbering level: ${binding.numId}/${binding.ilvl}`)
  }
}

function resolveStoryMedia(ctx: WordStoryRichContext, spec: WordStoryImageSpec): { partName: string; bytes: Buffer } {
  const matches = ctx.media.filter(entry => entry.checksum === spec.checksum && entry.mediaType === spec.mediaType)
  if (matches.length !== 1) throw new Error('Word story image media is not trusted package content')
  const part = ctx.parts.find(item => item.name === matches[0].partName)
  if (!part) throw new Error('Word story image media part is missing from the package')
  // Re-verify the live bytes: a stale or forged checksum never resolves.
  if (sha256(part.data) !== spec.checksum) throw new Error('Word story image checksum does not match the package bytes')
  verifyImageBytes(part.data, spec.mediaType)
  return { partName: part.name, bytes: part.data }
}

// ─── Rendering ───

/** An image relationship the rendered part requires, in document order. */
export interface WordStoryImageBinding {
  relationshipId: string
  /** Story-part-relative media target (e.g. `media/image1.png`). */
  target: string
  partName: string
  checksum: string
}

interface RichRenderState {
  ctx: WordStoryRichContext
  images: WordStoryImageBinding[]
  /**
   * Fixed image bindings for captured-story edits: the renderer references
   * the story part's *existing* relationships instead of allocating new ids,
   * so the captured relationship graph stays byte-intact.
   */
  fixed?: (spec: WordStoryImageSpec, mediaPartName: string) => { relationshipId: string; target: string }
}

function renderStoryImageRun(spec: WordStoryImageSpec, state: RichRenderState): string {
  if (!isWordStoryImageSpec(spec)) throw new Error('Invalid Word story image')
  const media = resolveStoryMedia(state.ctx, spec)
  const assigned = state.fixed
    ? state.fixed(spec, media.partName)
    : { relationshipId: `lexicon-story-image-${state.images.length + 1}`, target: media.partName.slice('word/'.length) }
  const id = assigned.relationshipId
  state.images.push({ relationshipId: id, target: assigned.target, partName: media.partName, checksum: spec.checksum })
  const cx = spec.width * EMU_PER_PIXEL, cy = spec.height * EMU_PER_PIXEL
  const ordinal = state.images.length
  const alt = spec.alt ? ` descr="${escapeXml(spec.alt)}"` : ''
  return '<w:r><w:drawing>' +
    '<wp:inline distT="0" distB="0" distL="0" distR="0">' +
    `<wp:extent cx="${cx}" cy="${cy}"/><wp:effectExtent l="0" t="0" r="0" b="0"/>` +
    `<wp:docPr id="${ordinal}" name="Story Image ${ordinal}"${alt}/>` +
    '<wp:cNvGraphicFramePr><a:graphicFrameLocks noChangeAspect="1"/></wp:cNvGraphicFramePr>' +
    `<a:graphic><a:graphicData uri="${escapeXml(drawingNamespaces(state.ctx.wordNamespace).pic)}">` +
    '<pic:pic>' +
    `<pic:nvPicPr><pic:cNvPr id="0" name="Story Image ${ordinal}"/><pic:cNvPicPr/></pic:nvPicPr>` +
    `<pic:blipFill><a:blip r:embed="${id}"/><a:stretch><a:fillRect/></a:stretch></pic:blipFill>` +
    `<pic:spPr><a:xfrm><a:off x="0" y="0"/><a:ext cx="${cx}" cy="${cy}"/></a:xfrm>` +
    '<a:prstGeom prst="rect"><a:avLst/></a:prstGeom></pic:spPr>' +
    '</pic:pic></a:graphicData></a:graphic>' +
    '</wp:inline></w:drawing></w:r>'
}

function renderRichInline(inline: Array<Record<string, unknown>>, state: RichRenderState): string {
  const runs: string[] = []
  let current: { marks: RunMark[]; value: string } | null = null
  const flush = (): void => {
    if (!current) return
    runs.push(renderWordStoryRun(current.marks, current.value, state.ctx.wordNamespace))
    current = null
  }
  for (const node of inline) {
    if (isWordStoryFieldNode(node)) {
      flush()
      runs.push(renderWordStoryField(node))
      continue
    }
    if (node?.type === WORD_STORY_IMAGE_NODE) {
      flush()
      runs.push(renderStoryImageRun(node.attrs as WordStoryImageSpec, state))
      continue
    }
    if (node?.type === 'hardBreak') {
      flush()
      runs.push('<w:r><w:br/></w:r>')
      continue
    }
    if (node?.type !== 'text') throw new Error('Unsupported Word story inline content')
    const value = typeof node.text === 'string' ? node.text : ''
    const marks = (node.marks || []) as RunMark[]
    if (current && JSON.stringify(current.marks) === JSON.stringify(marks)) {
      current.value += value
      continue
    }
    flush()
    current = { marks, value }
  }
  flush()
  return runs.join('')
}

function renderRichParagraph(node: Record<string, unknown>, state: RichRenderState): string {
  const attrs = (node.attrs || {}) as Record<string, unknown>
  for (const key of Object.keys(attrs)) {
    if (!RICH_PARAGRAPH_ATTRIBUTES.includes(key) && !(attrs[key] === null && NULL_RICH_PARAGRAPH_DEFAULTS.includes(key))) {
      throw new Error(`Unsupported Word story paragraph property: ${key}`)
    }
  }
  const fragments: Array<{ tag: string; xml: string }> = []
  if (attrs.styleId !== undefined && attrs.styleId !== null) {
    if (!isWordStoryStyleId(attrs.styleId)) throw new Error('Invalid Word story paragraph style')
    resolveStoryStyle(state.ctx, attrs.styleId, 'paragraph')
    fragments.push({ tag: 'w:pStyle', xml: `<w:pStyle w:val="${escapeXml(attrs.styleId)}"/>` })
  }
  if (attrs.wordNumbering !== undefined && attrs.wordNumbering !== null) {
    if (!isWordStoryListBinding(attrs.wordNumbering)) throw new Error('Invalid Word story list binding')
    resolveStoryList(state.ctx, attrs.wordNumbering)
    fragments.push({ tag: 'w:numPr',
      xml: `<w:numPr><w:ilvl w:val="${attrs.wordNumbering.ilvl}"/><w:numId w:val="${attrs.wordNumbering.numId}"/></w:numPr>` })
  }
  if (attrs.textAlign !== undefined && attrs.textAlign !== null) {
    const value = ALIGNMENTS[String(attrs.textAlign)]
    if (!value) throw new Error('Unsupported Word story paragraph alignment')
    fragments.push({ tag: 'w:jc', xml: `<w:jc w:val="${value}"/>` })
  }
  if (attrs.wordParagraphFormat !== undefined && attrs.wordParagraphFormat !== null) {
    const changes = paragraphFormatChanges(null, attrs.wordParagraphFormat as WordParagraphFormat, undefined, '')
    fragments.push(...wordStoryPropertyFragments(changes.added, RICH_PARAGRAPH_PROPERTY_ORDER, state.ctx.wordNamespace, 32))
  }
  for (const [key, tag] of [['keepWithNext', 'w:keepNext'], ['pageBreakBefore', 'w:pageBreakBefore']] as const) {
    if (attrs[key] === undefined || attrs[key] === null) continue
    if (typeof attrs[key] !== 'boolean') throw new Error('Unsupported Word story paragraph flag')
    fragments.push({ tag, xml: `<${tag} w:val="${attrs[key] ? '1' : '0'}"/>` })
  }
  const properties = orderWordStoryProperties(fragments, RICH_PARAGRAPH_PROPERTY_ORDER)
  const pPr = properties ? `<w:pPr>${properties}</w:pPr>` : ''
  const inline = Array.isArray(node.content) ? node.content as Array<Record<string, unknown>> : []
  const runs = renderRichInline(inline, state)
  if (!pPr && !runs) return '<w:p/>'
  return `<w:p>${pPr}${runs}</w:p>`
}

function renderRichTable(node: Record<string, unknown>, state: RichRenderState): string {
  const attrs = (node.attrs || {}) as Record<string, unknown>
  if (Object.keys(attrs).some(key => !['blockId', 'styleId'].includes(key))) {
    throw new Error('Unsupported Word story table property')
  }
  let tableStyle = ''
  if (attrs.styleId !== undefined && attrs.styleId !== null) {
    if (!isWordStoryStyleId(attrs.styleId)) throw new Error('Invalid Word story table style')
    resolveStoryStyle(state.ctx, attrs.styleId, 'table')
    tableStyle = `<w:tblStyle w:val="${escapeXml(attrs.styleId)}"/>`
  }
  const rows = node.content as Array<{ content?: Array<{ content?: Array<Record<string, unknown>> }> }>
  const columns = rows[0].content!.length
  const grid = '<w:tblGrid>' + Array.from({ length: columns }, () => '<w:gridCol/>').join('') + '</w:tblGrid>'
  const body = rows.map(row => '<w:tr>' + row.content!.map(cell => {
    const paragraphs = Array.isArray(cell.content) && cell.content.length
      ? cell.content.map(paragraph => renderRichParagraph(paragraph, state)).join('')
      : '<w:p/>' // A table cell always contains at least one paragraph (explicit blank).
    return `<w:tc><w:tcPr><w:tcW w:w="0" w:type="auto"/></w:tcPr>${paragraphs}</w:tc>`
  }).join('') + '</w:tr>').join('')
  return `<w:tbl><w:tblPr>${tableStyle}<w:tblW w:w="0" w:type="auto"/>` +
    '<w:tblLook w:firstRow="1" w:lastRow="0" w:firstColumn="1" w:lastColumn="0" w:noHBand="0" w:noVBand="1"/></w:tblPr>' +
    `${grid}${body}</w:tbl>`
}

export interface RenderedRichWordStoryPart {
  bytes: Buffer
  /** Image relationships the part requires, in document order. */
  images: WordStoryImageBinding[]
}

/**
 * Render an unbound rich story model into native `w:hdr`/`w:ftr` bytes. The
 * model must pass `isWordStoryRichModel`; every style/list/image binding is
 * resolved against the trusted context before any byte is emitted, so a
 * failed resolution never produces a partial part.
 */
export function renderRichWordStoryPart(story: WordStory, ctx: WordStoryRichContext): RenderedRichWordStoryPart {
  return renderRichWordStoryPartBound(story, ctx)
}

/**
 * Like `renderRichWordStoryPart`, but image drawings reference existing
 * relationships chosen by `fixed` (captured-story editing) instead of newly
 * allocated `lexicon-story-image-N` ids. The callback is authority-bound:
 * the renderer still resolves and re-verifies the media bytes itself.
 */
export function renderRichWordStoryPartBound(story: WordStory, ctx: WordStoryRichContext,
  fixed?: RichRenderState['fixed']): RenderedRichWordStoryPart {
  if (!story || typeof story !== 'object' || (story.kind !== 'header' && story.kind !== 'footer')) {
    throw new Error('Invalid Word story kind')
  }
  if (!story.model || !isWordStoryRichModel(story.model)) throw new Error('Invalid rich Word story model')
  if (story.partName || story.relationshipId || story.checksum) throw new Error('Authored Word stories must be unbound')
  const state: RichRenderState = { ctx, images: [], fixed }
  const content = (story.model.content || []) as Array<Record<string, unknown>>
  const blocks = content.length ? content : [null]
  const rendered = blocks.map(block => {
    if (block === null) return '<w:p/>'
    if (block.type === 'paragraph') return renderRichParagraph(block, state)
    if (block.type === WORD_STORY_TABLE_NODE) return renderRichTable(block, state)
    throw new Error('Unsupported rich Word story block')
  }).join('')
  const tag = story.kind === 'header' ? 'w:hdr' : 'w:ftr'
  let namespaces = ` xmlns:w="${escapeXml(ctx.wordNamespace)}"`
  if (state.images.length) {
    const drawing = drawingNamespaces(ctx.wordNamespace)
    namespaces += ` xmlns:r="${escapeXml(ctx.relationshipNamespace)}" xmlns:wp="${escapeXml(drawing.wp)}"` +
      ` xmlns:a="${escapeXml(drawing.a)}" xmlns:pic="${escapeXml(drawing.pic)}"`
  }
  return { bytes: Buffer.from(`<${tag}${namespaces}>${rendered}</${tag}>`), images: state.images }
}

// ─── Proof ───

/** Image reference found in a rendered part, resolved through the story part's own relationships. */
export interface WordStoryImageProof {
  relationshipId: string
  target: string
}

export interface WordStoryRichProof {
  kind: 'header' | 'footer'
  root: 'w:hdr' | 'w:ftr'
  /** Stable identities of every top-level block (paragraphs and tables). */
  blockIds: string[]
  blocks: number
  /** Paragraph style ids in document order (top-level and table cells). */
  styles: string[]
  /** List bindings in document order. */
  numbering: WordStoryListBinding[]
  /** Image references in document order, resolved through the story relationships. */
  images: WordStoryImageProof[]
  /** Table geometries in document order. */
  tables: Array<{ rows: number; columns: number }>
  /** Re-imported field catalog; unknown instructions stay read-only. */
  fields: WordFields
  /** Concatenated `w:t` text of the part (instructions excluded). */
  text: string
  blank: boolean
  checksum: string
}

const proofText = (node: XmlNode): string =>
  name(node) === 'w:t' ? children(node).map(child => child.type === 'text' ? child.data : '').join('')
    : children(node).map(proofText).join('')

function embedRelationshipId(node: XmlNode): string | undefined {
  if (!('attribs' in node)) return undefined
  for (const [key, value] of Object.entries(node.attribs)) {
    const pieces = key.split(':')
    if (pieces.length === 2 && pieces[1] === 'embed' && RELATIONSHIP_URIS.has(namespace(node, pieces[0]) || '')) return value
  }
  return undefined
}

/** Parse a story relationships part into an id → target map; external targets refuse. */
function storyRelationships(relationshipsXml: string): Map<string, { type: string; target: string }> {
  const roots = parseXml(relationshipsXml).children.filter(node => node.type === 'tag')
  const root = roots[0]
  if (roots.length !== 1 || !root || !('name' in root)) throw new Error('Invalid Word story relationships')
  const prefix = root.name.includes(':') ? root.name.split(':')[0] : ''
  if (root.name !== (prefix ? prefix + ':' : '') + 'Relationships' || namespace(root, prefix) !== PACKAGE_RELATIONSHIPS_NS) {
    throw new Error('Unsupported Word story relationships root')
  }
  const map = new Map<string, { type: string; target: string }>()
  for (const node of children(root)) {
    if (node.type === 'text' && !node.data.trim()) continue
    if (!('attribs' in node)) throw new Error('Invalid Word story relationship entry')
    const { Id, Type, Target, TargetMode } = node.attribs
    if (!Id || !Type || !Target || TargetMode !== undefined) throw new Error('Invalid Word story relationship entry')
    if (map.has(Id)) throw new Error('Duplicate Word story relationship id')
    map.set(Id, { type: Type, target: Target })
  }
  return map
}

function proveParagraphProperties(paragraph: XmlNode, styles: string[], numbering: WordStoryListBinding[]): void {
  const properties = children(paragraph).find(node => name(node) === 'w:pPr')
  if (!properties) return
  for (const child of children(properties)) {
    const tag = name(child)
    if (tag === 'w:pStyle') {
      const value = attribute(child, 'val')
      if (!value) throw new Error('Invalid Word story style reference')
      styles.push(value)
    } else if (tag === 'w:numPr') {
      const level = children(child).find(node => name(node) === 'w:ilvl')
      const instance = children(child).find(node => name(node) === 'w:numId')
      const ilvl = level && attribute(level, 'val'), numId = instance && attribute(instance, 'val')
      if (!ilvl || !numId || !/^\d+$/.test(ilvl) || !/^\d+$/.test(numId)) {
        throw new Error('Invalid Word story numbering reference')
      }
      numbering.push({ numId: Number(numId), ilvl: Number(ilvl) })
    }
  }
}

function collectBlips(node: XmlNode, found: XmlNode[]): void {
  if ('name' in node && node.name.split(':').pop() === 'blip') found.push(node)
  for (const child of children(node)) collectBlips(child, found)
}

/**
 * Re-import a rendered/published rich story part and prove its full
 * structure: root, top-level block identities, style and numbering
 * references, image references (resolved through the story part's own
 * relationships bytes), table geometry, field catalog and text projection.
 * Unknown top-level blocks, dangling image references and external
 * relationships fail the proof.
 */
export function proveRichWordStoryPart(bytes: Buffer, kind: 'header' | 'footer', blockIds: string[],
  relationshipsXml: string | null): WordStoryRichProof {
  if (!Buffer.isBuffer(bytes)) throw new Error('Word story proof requires part bytes')
  const xml = bytes.toString('utf8')
  const expected = kind === 'header' ? 'w:hdr' : 'w:ftr'
  const roots = parseXml(xml).children.filter(node => node.type === 'tag')
  if (roots.length !== 1 || name(roots[0]) !== expected) throw new Error('Invalid Word story part root')
  const blocks = children(roots[0]).filter(node => node.type !== 'text' || node.data.trim())
  for (const block of blocks) {
    if (!['w:p', 'w:tbl'].includes(name(block))) throw new Error('Unsupported rich Word story block')
  }
  if (!Array.isArray(blockIds) || blockIds.length !== blocks.length) {
    throw new Error('Word story part block identities do not match the part')
  }
  const styles: string[] = []
  const numbering: WordStoryListBinding[] = []
  const tables: Array<{ rows: number; columns: number }> = []
  const walkParagraphs = (node: XmlNode): void => {
    if (name(node) === 'w:p') proveParagraphProperties(node, styles, numbering)
    for (const child of children(node)) walkParagraphs(child)
  }
  for (const block of blocks) {
    if (name(block) === 'w:p') proveParagraphProperties(block, styles, numbering)
    else {
      const rows = children(block).filter(node => name(node) === 'w:tr')
      const columns = rows.length ? children(rows[0]).filter(node => name(node) === 'w:tc').length : 0
      tables.push({ rows: rows.length, columns })
      walkParagraphs(block)
    }
  }
  const blips: XmlNode[] = []
  collectBlips(roots[0], blips)
  const relationships = relationshipsXml === null ? null : storyRelationships(relationshipsXml)
  const images: WordStoryImageProof[] = blips.map(blip => {
    const id = embedRelationshipId(blip)
    if (!id || !relationships) throw new Error('Word story image has no trusted relationship')
    const relationship = relationships.get(id)
    if (!relationship || !relationship.type.endsWith('/image')) throw new Error('Word story image relationship is dangling')
    return { relationshipId: id, target: relationship.target }
  })
  if (!blips.length && relationships && relationships.size) {
    throw new Error('Word story relationships do not match the rendered content')
  }
  const fields = importWordStoryFields(xml, blockIds)
  if (!isWordFields(fields)) throw new Error('Invalid Word story field catalog')
  const text = blocks.map(proofText).join('\n')
  return {
    kind, root: expected as 'w:hdr' | 'w:ftr', blockIds: [...blockIds], blocks: blocks.length,
    styles, numbering, images, tables, fields, text, blank: !text.replace(/\n/g, ''), checksum: sha256(bytes)
  }
}

// ─── Authoring (render + publish + prove) ───

export interface AuthoredRichWordStoryPart {
  relationshipId: string
  partName: string
  /** The story part's own relationships part, created when images are present. */
  relationshipsPart: string | null
  checksum: string
  /** `w:headerReference`/`w:footerReference` element for the new part. */
  reference: string
  bytes: Buffer
  proof: WordStoryRichProof
}

/** Typed field nodes of a rich model (top-level paragraphs only), with block anchors. */
function richStoryFieldNodes(model: Record<string, unknown>): Array<{ blockId: string; attrs: WordStoryFieldNodeAttrs }> {
  const ids = richStoryModelBlockIds(model)
  const fields: Array<{ blockId: string; attrs: WordStoryFieldNodeAttrs }> = []
  ;((model.content || []) as Array<Record<string, unknown>>).forEach((block, index) => {
    if (block.type !== 'paragraph') return
    for (const node of (block.content || []) as Array<Record<string, unknown>>) {
      if (isWordStoryFieldNode(node)) fields.push({ blockId: ids[index], attrs: node.attrs })
    }
  })
  return fields
}

/**
 * Render, publish and prove a rich story part in one step: allocates the
 * part, its document relationship and content type through the owned
 * publication flow, creates the story part's own relationships part with the
 * exact pre-allocated image relationships, then re-imports the published
 * bytes and verifies the full candidate model correspondence — block
 * identities, styles, numbering, images, table geometry and the typed field
 * catalog must match exactly, with no post-accept repair.
 */
export function authorRichWordStoryPart(parts: OoxmlZipPart[], story: WordStory,
  ctx: WordStoryRichContext): AuthoredRichWordStoryPart {
  if (ctx.parts !== parts) throw new Error('Word story rich context must be bound to the package under edit')
  const rendered = renderRichWordStoryPart(story, ctx)
  const assigned = publishStoryPartBound(parts, story, rendered.bytes, ctx.relationshipNamespace)
  const part = parts.find(item => item.name === assigned.partName)
  if (!part || !part.data.equals(rendered.bytes)) throw new Error('Word story publication changed the rendered bytes')
  let relationshipsPart: string | null = null
  if (rendered.images.length) {
    relationshipsPart = publishStoryRelationshipsPart(parts, assigned.partName, rendered.images.map(image => ({
      id: image.relationshipId, type: `${ctx.relationshipNamespace}/image`, target: image.target
    })))
  }
  const relationshipsXml = relationshipsPart
    ? parts.find(item => item.name === relationshipsPart)!.data.toString('utf8')
    : null
  const model = story.model!
  const blockIds = richStoryModelBlockIds(model)
  const proof = proveRichWordStoryPart(part.data, story.kind, blockIds, relationshipsXml)
  verifyRichStoryModelCorrespondence(model, proof, rendered.images)
  return {
    relationshipId: assigned.relationshipId, partName: assigned.partName, relationshipsPart,
    checksum: proof.checksum, reference: assigned.reference, bytes: rendered.bytes, proof
  }
}

/**
 * Exact full-model candidate correspondence, shared by new-story authoring
 * and captured-story editing: the proof of the serialized bytes must match
 * the candidate model's typed fields (instruction, cache, anchors), style
 * ids, list bindings, table geometry and image references in document order.
 * Any drift fails before the bytes are accepted — no post-accept repair.
 */
export function verifyRichStoryModelCorrespondence(model: Record<string, unknown>, proof: WordStoryRichProof,
  images: WordStoryImageBinding[]): void {
  const authored = richStoryFieldNodes(model)
  if (proof.fields.fields.length !== authored.length) {
    throw new Error('Word story field catalog does not match the authored field nodes')
  }
  authored.forEach((node, index) => {
    const field = proof.fields.fields[index]
    const expected = wordStoryFieldNodeInstruction({ type: 'wordField', attrs: node.attrs })
    if (!field || field.instruction.trim() !== expected.trim() || field.cached !== node.attrs.cached || field.readOnly) {
      throw new Error('Word story field serialization does not match the authored field node')
    }
    if (field.anchor.blockId !== node.blockId) throw new Error('Word story field anchor does not match its authored block')
  })
  const expectedStyles: string[] = []
  const expectedNumbering: WordStoryListBinding[] = []
  const expectedTables: Array<{ rows: number; columns: number }> = []
  const collectBindings = (paragraph: Record<string, unknown>): void => {
    const attrs = (paragraph.attrs || {}) as Record<string, unknown>
    if (attrs.styleId != null) expectedStyles.push(attrs.styleId as string)
    if (attrs.wordNumbering != null) expectedNumbering.push(attrs.wordNumbering as WordStoryListBinding)
  }
  for (const block of (model.content || []) as Array<Record<string, unknown>>) {
    if (block.type === 'paragraph') collectBindings(block)
    else if (block.type === WORD_STORY_TABLE_NODE) {
      const rows = (block.content || []) as Array<{ content: Array<{ content?: Array<Record<string, unknown>> }> }>
      expectedTables.push({ rows: rows.length, columns: rows[0].content.length })
      for (const row of rows) for (const cell of row.content) {
        for (const paragraph of cell.content || []) collectBindings(paragraph)
      }
    }
  }
  if (JSON.stringify(proof.styles) !== JSON.stringify(expectedStyles)) {
    throw new Error('Word story style serialization does not match the authored model')
  }
  if (JSON.stringify(proof.numbering) !== JSON.stringify(expectedNumbering)) {
    throw new Error('Word story numbering serialization does not match the authored model')
  }
  if (JSON.stringify(proof.tables) !== JSON.stringify(expectedTables)) {
    throw new Error('Word story table serialization does not match the authored model')
  }
  if (JSON.stringify(proof.images) !==
    JSON.stringify(images.map(image => ({ relationshipId: image.relationshipId, target: image.target })))) {
    throw new Error('Word story image serialization does not match the authored model')
  }
}

// ─── Semantic reimport ───

const BOOLEAN_OFF = new Set(['0', 'false', 'off'])

/** Strict inverse of `wordStoryFieldInstruction`; anything else refuses. */
function parseStoryFieldInstruction(instruction: string): WordStoryFieldParams {
  const trimmed = instruction.trim()
  if (trimmed === 'PAGE') return { kind: 'page' }
  if (trimmed === 'NUMPAGES') return { kind: 'numPages' }
  let match = trimmed.match(/^REF ([^\\\s]{1,120})( \\h)?$/)
  if (match) return { kind: 'ref', bookmark: match[1], ...(match[2] ? { hyperlink: true } : {}) }
  match = trimmed.match(/^TOC(?: \\o "(\d{1,2})-(\d{1,2})")?( \\h)? \\z \\u$/)
  if (match) {
    return {
      kind: 'toc',
      ...(match[1] ? { levels: { from: Number(match[1]), to: Number(match[2]) } } : {}),
      ...(match[3] ? { hyperlink: true } : {})
    }
  }
  throw new Error('Unsupported Word story field instruction')
}

function importRunMarks(run: XmlNode): RunMark[] {
  const marks: RunMark[] = []
  const properties = children(run).find(child => name(child) === 'w:rPr')
  if (properties) {
    for (const child of children(properties)) {
      const tag = name(child)
      if (child.type === 'text' && !(child as { data: string }).data.trim()) continue
      if (tag === 'w:b' || tag === 'w:i' || tag === 'w:strike') {
        if (!BOOLEAN_OFF.has(attribute(child, 'val') || '')) {
          marks.push({ type: tag === 'w:b' ? 'bold' : tag === 'w:i' ? 'italic' : 'strike' })
        }
      } else if (tag === 'w:u') {
        if (attribute(child, 'val') !== 'single') throw new Error('Unsupported Word story underline')
        marks.push({ type: 'underline' })
      } else if (['w:color', 'w:sz', 'w:rFonts', 'w:highlight', 'w:shd', 'w:lang'].includes(tag)) {
        // Covered by the typed importers below.
      } else {
        throw new Error(`Unsupported Word story run property: ${tag}`)
      }
    }
    marks.push(...importRunStyle(run), ...importRunHighlight(run), ...importRunLanguage(run))
  }
  return marks
}

function importImageNode(run: XmlNode, relationships: Map<string, { type: string; target: string }>,
  ctx: WordStoryRichContext): Record<string, unknown> {
  const blips: XmlNode[] = []
  collectBlips(run, blips)
  if (blips.length !== 1) throw new Error('Unsupported Word story drawing')
  const id = embedRelationshipId(blips[0])
  const relationship = id ? relationships.get(id) : undefined
  if (!id || !relationship || !relationship.type.endsWith('/image')) {
    throw new Error('Word story image has no trusted relationship')
  }
  const partName = `word/${relationship.target}`
  const media = ctx.media.find(entry => entry.partName === partName)
  const part = ctx.parts.find(item => item.name === partName)
  if (!media || !part || sha256(part.data) !== media.checksum) {
    throw new Error('Word story image media is not trusted package content')
  }
  const inline = children(children(run).find(node => name(node) === 'w:drawing') || run)
    .find(node => 'name' in node && node.name.split(':').pop() === 'inline')
  const extent = inline && children(inline).find(node => 'name' in node && node.name.split(':').pop() === 'extent')
  const docPr = inline && children(inline).find(node => 'name' in node && node.name.split(':').pop() === 'docPr')
  const cx = extent && 'attribs' in extent ? extent.attribs.cx : undefined
  const cy = extent && 'attribs' in extent ? extent.attribs.cy : undefined
  if (!cx || !cy || !/^\d+$/.test(cx) || !/^\d+$/.test(cy) ||
    Number(cx) % EMU_PER_PIXEL !== 0 || Number(cy) % EMU_PER_PIXEL !== 0) {
    throw new Error('Unsupported Word story image extent')
  }
  const alt = docPr && 'attribs' in docPr ? docPr.attribs.descr : undefined
  const spec: WordStoryImageSpec = {
    checksum: media.checksum, mediaType: media.mediaType,
    width: Number(cx) / EMU_PER_PIXEL, height: Number(cy) / EMU_PER_PIXEL,
    ...(alt !== undefined ? { alt } : {})
  }
  if (!isWordStoryImageSpec(spec)) throw new Error('Unsupported Word story image')
  return { type: WORD_STORY_IMAGE_NODE, attrs: spec }
}

function importRichInline(paragraph: XmlNode, relationships: Map<string, { type: string; target: string }>,
  ctx: WordStoryRichContext, allowFields: boolean): Array<Record<string, unknown>> {
  const content: Array<Record<string, unknown>> = []
  let field: { instruction: string; cached: string; phase: 'begin' | 'separate' } | null = null
  const closeField = (): void => {
    if (!field) throw new Error('Unclosed Word story field')
    const params = parseStoryFieldInstruction(field.instruction)
    content.push({ type: 'wordField', attrs: { ...params, cached: field.cached } })
    field = null
  }
  for (const node of children(paragraph)) {
    if (name(node) === 'w:pPr') continue
    if (name(node) === 'w:fldSimple') {
      if (!allowFields || field) throw new Error('Unsupported Word story field position')
      const instruction = 'attribs' in node ? node.attribs['w:instr'] : undefined
      if (!instruction) throw new Error('Invalid Word story simple field')
      const cached = children(node).filter(child => name(child) === 'w:r')
        .map(run => children(run).filter(child => name(child) === 'w:t').map(child => text(child)).join('')).join('')
      content.push({ type: 'wordField', attrs: { ...parseStoryFieldInstruction(instruction), cached, form: 'simple' as const } })
      continue
    }
    if (name(node) !== 'w:r') {
      if (node.type === 'text' && !node.data.trim()) continue
      throw new Error('Unsupported Word story paragraph content')
    }
    const fieldChar = children(node).find(child => name(child) === 'w:fldChar')
    const instructionText = children(node).find(child => name(child) === 'w:instrText')
    const drawing = children(node).find(child => name(child) === 'w:drawing')
    const breakNode = children(node).find(child => name(child) === 'w:br')
    if (fieldChar) {
      if (!allowFields) throw new Error('Unsupported Word story field position')
      const type = attribute(fieldChar, 'fldCharType')
      if (type === 'begin') {
        if (field) throw new Error('Nested Word story fields are not supported')
        field = { instruction: '', cached: '', phase: 'begin' }
      } else if (type === 'separate') {
        if (!field || field.phase !== 'begin') throw new Error('Malformed Word story field')
        field.phase = 'separate'
      } else if (type === 'end') {
        closeField()
      } else {
        throw new Error('Unsupported Word story field character')
      }
      continue
    }
    if (instructionText) {
      if (!field || field.phase !== 'begin') throw new Error('Word story field instruction outside a field')
      field.instruction += text(instructionText)
      continue
    }
    if (field && field.phase === 'begin') throw new Error('Malformed Word story field')
    if (drawing) {
      if (field) throw new Error('Word story image inside a field cache is not supported')
      content.push(importImageNode(node, relationships, ctx))
      continue
    }
    if (breakNode) {
      content.push({ type: 'hardBreak' })
      continue
    }
    const value = children(node).filter(child => name(child) === 'w:t').map(child => text(child)).join('')
    if (field) {
      field.cached += value
      continue
    }
    const marks = importRunMarks(node)
    content.push(marks.length ? { type: 'text', text: value, marks } : { type: 'text', text: value })
  }
  if (field) throw new Error('Unclosed Word story field')
  return content
}

function importRichParagraphNode(paragraph: XmlNode, blockId: string,
  relationships: Map<string, { type: string; target: string }>, ctx: WordStoryRichContext,
  allowFields: boolean): Record<string, unknown> {
  const attrs: Record<string, unknown> = { blockId }
  const properties = children(paragraph).find(node => name(node) === 'w:pPr')
  if (properties) {
    const known = ['w:pStyle', 'w:numPr', 'w:jc', 'w:keepNext', 'w:pageBreakBefore',
      'w:keepLines', 'w:widowControl', 'w:bidi', 'w:tabs', 'w:spacing', 'w:ind']
    for (const child of children(properties)) {
      if (child.type === 'text' && !child.data.trim()) continue
      if (!known.includes(name(child))) throw new Error(`Unsupported Word story paragraph property: ${name(child)}`)
    }
    const style = children(properties).find(node => name(node) === 'w:pStyle')
    if (style) attrs.styleId = attribute(style, 'val')
    const numbering = children(properties).find(node => name(node) === 'w:numPr')
    if (numbering) {
      const level = children(numbering).find(node => name(node) === 'w:ilvl')
      const instance = children(numbering).find(node => name(node) === 'w:numId')
      const ilvl = level && attribute(level, 'val'), numId = instance && attribute(instance, 'val')
      if (!ilvl || !numId || !/^\d+$/.test(ilvl) || !/^\d+$/.test(numId)) {
        throw new Error('Invalid Word story numbering reference')
      }
      attrs.wordNumbering = { numId: Number(numId), ilvl: Number(ilvl) }
    }
    const alignment = children(properties).find(node => name(node) === 'w:jc')
    if (alignment) {
      const value = attribute(alignment, 'val')
      const mapped = Object.entries(ALIGNMENTS).find(([, wordValue]) => wordValue === value)?.[0]
      if (!mapped) throw new Error('Unsupported Word story paragraph alignment')
      attrs.textAlign = mapped
    }
    for (const [tag, key] of [['w:keepNext', 'keepWithNext'], ['w:pageBreakBefore', 'pageBreakBefore']] as const) {
      const flag = children(properties).find(node => name(node) === tag)
      if (flag) attrs[key] = !BOOLEAN_OFF.has(attribute(flag, 'val') || '')
    }
    const format = importParagraphFormat(properties)
    if (format) attrs.wordParagraphFormat = format
  }
  const content = importRichInline(paragraph, relationships, ctx, allowFields)
  return content.length ? { type: 'paragraph', attrs, content } : { type: 'paragraph', attrs }
}

/**
 * Semantically reimport a rendered/published rich story part into a rich
 * story model. The result passes `isWordStoryRichModel`; every image
 * resolves through the story part's own relationships into verified package
 * media, every field instruction is the strict inverse of the derived
 * authoring grammar, and unknown properties fail closed — nothing is
 * invented or flattened.
 */
export function importRichWordStoryPart(bytes: Buffer, relationshipsXml: string | null,
  ctx: WordStoryRichContext): Record<string, unknown> {
  const xml = bytes.toString('utf8')
  const roots = parseXml(xml).children.filter(node => node.type === 'tag')
  if (roots.length !== 1 || !['w:hdr', 'w:ftr'].includes(name(roots[0]))) {
    throw new Error('Invalid Word story part root')
  }
  const relationships = storyRelationships(relationshipsXml || `<Relationships xmlns="${PACKAGE_RELATIONSHIPS_NS}"/>`)
  const blocks = children(roots[0]).filter(node => node.type !== 'text' || node.data.trim())
  const content = blocks.map((block, index) => {
    const blockId = `story-block-${index + 1}`
    const tag = name(block)
    if (tag === 'w:p') return importRichParagraphNode(block, blockId, relationships, ctx, true)
    if (tag !== 'w:tbl') throw new Error('Unsupported rich Word story block')
    const tablePr = children(block).find(node => name(node) === 'w:tblPr')
    const tableAttrs: Record<string, unknown> = { blockId }
    if (tablePr) {
      for (const child of children(tablePr)) {
        if (child.type === 'text' && !child.data.trim()) continue
        if (!['w:tblStyle', 'w:tblW', 'w:tblLook'].includes(name(child))) {
          throw new Error(`Unsupported Word story table property: ${name(child)}`)
        }
      }
      const style = children(tablePr).find(node => name(node) === 'w:tblStyle')
      if (style) tableAttrs.styleId = attribute(style, 'val')
    }
    const rows = children(block).filter(node => name(node) === 'w:tr')
    if (!rows.length) throw new Error('Word story table requires rows')
    let columns = -1
    const rowModels = rows.map(row => {
      const cells = children(row).filter(node => name(node) === 'w:tc')
      if (columns === -1) columns = cells.length
      if (!cells.length || cells.length !== columns) throw new Error('Unsupported ragged Word story table')
      return {
        type: WORD_STORY_TABLE_ROW_NODE,
        content: cells.map(cell => {
          const paragraphs = children(cell).filter(node => name(node) === 'w:p')
          const cellPr = children(cell).find(node => name(node) === 'w:tcPr')
          if (cellPr) {
            for (const child of children(cellPr)) {
              if (child.type === 'text' && !child.data.trim()) continue
              if (name(child) !== 'w:tcW') throw new Error(`Unsupported Word story cell property: ${name(child)}`)
            }
          }
          if (children(cell).some(node => (node.type !== 'text' || node.data.trim()) &&
            !['w:p', 'w:tcPr'].includes(name(node)))) throw new Error('Unsupported Word story cell content')
          return {
            type: WORD_STORY_TABLE_CELL_NODE,
            content: paragraphs.map(paragraph => importRichParagraphNode(paragraph, blockId, relationships, ctx, false))
          }
        })
      }
    })
    return { type: WORD_STORY_TABLE_NODE, attrs: tableAttrs, content: rowModels }
  })
  const model = { type: 'doc', content }
  if (!isWordStoryRichModel(model)) throw new Error('Reimported rich Word story model failed validation')
  return model
}
