/**
 * OOXML image adapter. Inline images (`wp:inline`) are editable: alt text,
 * dimensions and byte-for-byte verified media replacement. Anchored images
 * (`wp:anchor`) are inspected into read-only metadata only; wrapping and
 * placement stay preserved in the package and refuse edits.
 *
 * Guarantees:
 * - Media bytes are verified (signature, declared content type, size budget)
 *   before import and before replacement; checksums are authoritative.
 * - External/linked images are never fetched; `r:link` relationships and
 *   remote `src` values refuse.
 * - New images allocate collision-checked relationship IDs and media parts;
 *   existing relationships, parts and content-type entries are never replaced.
 * - Renderer-supplied offsets are never used; edits bind through verified
 *   relationship IDs, part names and checksums only.
 */
import { createHash, randomUUID } from 'crypto'
import { posix } from 'path'
import type { OoxmlZipPart } from '../ooxml-zip'
import { children, name, namespace, raw, escapeXml, parseXml, type XmlNode } from './xml'
import { appendXmlChildren } from './story-publication'
import {
  emuToPixels, pixelsToEmu, isWordImageBinding, isWordImageSize,
  type WordAnchoredImage, type WordImageBinding, type ImageMediaType
} from '../../shared/ooxml-complex-content'
import type { ModelNode } from './complex-tables'

const CONTENT_NS = 'http://schemas.openxmlformats.org/package/2006/content-types'
const RELATIONSHIPS_NS = new Set([
  'http://schemas.openxmlformats.org/officeDocument/2006/relationships',
  'http://purl.oclc.org/ooxml/officeDocument/relationships'
])
const DRAWING_ML = new Set([
  'http://schemas.openxmlformats.org/drawingml/2006/main',
  'http://purl.oclc.org/ooxml/drawingml/main'
])
const WORDPROCESSING_DRAWING = new Set([
  'http://schemas.openxmlformats.org/drawingml/2006/wordprocessingDrawing',
  'http://purl.oclc.org/ooxml/drawingml/wordprocessingDrawing'
])
const PICTURE_ML = new Set([
  'http://schemas.openxmlformats.org/drawingml/2006/picture',
  'http://purl.oclc.org/ooxml/drawingml/picture'
])
/** Media bytes ceiling, below the canonical data-URL asset budget. */
const MAX_IMAGE_BYTES = 9 * 1024 * 1024
const ALT_TEXT_LIMIT = /^(?:[^\u0000-\u001F\u007F]){0,500}$/

const isBlank = (node: XmlNode) => node.type === 'text' && !node.data.trim()
const elements = (node: XmlNode): XmlNode[] => children(node).filter(child => !isBlank(child))
const digest = (bytes: Buffer) => 'sha256:' + createHash('sha256').update(bytes).digest('hex')

/** Package context the caller owns; adapters never widen it. */
export interface ImagePackageContext {
  parts: OoxmlZipPart[]
  /** e.g. `word/_rels/document.xml.rels`; required for any image work. */
  relationshipsPart: string
  wordNamespace: string
  relationshipNamespace: string
}

interface Relationship { id: string; type: string; target: string; external: boolean }

function relationships(ctx: ImagePackageContext): Relationship[] {
  const part = ctx.parts.find(item => item.name === ctx.relationshipsPart)
  if (!part) throw new Error('Word image relationships are missing')
  const root = parseXml(part.data.toString('utf8')).children.find(node => node.type === 'tag')
  if (!root || !('name' in root)) throw new Error('Invalid Word image relationships')
  return elements(root).map(node => {
    if (!('attribs' in node)) throw new Error('Invalid Word image relationship')
    return { id: node.attribs.Id, type: node.attribs.Type, target: node.attribs.Target,
      external: node.attribs.TargetMode === 'External' }
  })
}

/** Resolve an internal relationship target to a package part name. */
function resolveTarget(relationshipsPart: string, target: string): string {
  if (!target || /\\|[\u0000-\u0020]|[?#%]|^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(target) || target.split('/').includes('..')) {
    throw new Error('Unsafe Word image relationship target')
  }
  const owner = relationshipsPart.replace(/\/_rels\/([^/]+)\.rels$/, '/$1')
  if (owner === relationshipsPart) throw new Error('Invalid Word relationship owner')
  const resolved = posix.normalize(target.startsWith('/') ? target.slice(1) : posix.join(posix.dirname(owner), target))
  if (resolved === '..' || resolved.startsWith('../')) throw new Error('Unsafe Word image relationship target')
  return resolved
}

const MEDIA_TYPES: readonly ImageMediaType[] = ['image/png', 'image/jpeg', 'image/gif', 'image/webp']

/** Verify media bytes against their declared image type. */
export function verifyImageBytes(bytes: Buffer, mediaType: ImageMediaType): void {
  if (!bytes.length || bytes.length > MAX_IMAGE_BYTES) throw new Error('Word image bytes exceed the supported budget')
  const ok = mediaType === 'image/png'
    ? bytes.length > 8 && bytes.readUInt32BE(0) === 0x89504e47 && bytes.readUInt32BE(4) === 0x0d0a1a0a
    : mediaType === 'image/jpeg'
      ? bytes.length > 4 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff
      : mediaType === 'image/gif'
        ? bytes.length > 6 && ['GIF87a', 'GIF89a'].includes(bytes.toString('ascii', 0, 6))
        : bytes.length > 12 && bytes.toString('ascii', 0, 4) === 'RIFF' && bytes.toString('ascii', 8, 12) === 'WEBP'
  if (!ok) throw new Error('Word image bytes do not match their declared type')
}

/** Declared content type for a media part from [Content_Types].xml. */
function declaredMediaType(parts: OoxmlZipPart[], partName: string): ImageMediaType | null {
  const types = parts.find(part => part.name === '[Content_Types].xml')
  if (!types) return null
  const root = parseXml(types.data.toString('utf8')).children.find(node => node.type === 'tag')
  if (!root) return null
  const entries = elements(root).filter(node => 'attribs' in node)
  const override = entries.find(node => 'attribs' in node && node.attribs.PartName === '/' + partName)
  const extension = partName.split('.').pop()!.toLowerCase()
  const fallback = entries.find(node => 'attribs' in node && node.attribs.Extension === extension)
  const value = (override && 'attribs' in override ? override.attribs.ContentType : undefined) ||
    (fallback && 'attribs' in fallback ? fallback.attribs.ContentType : undefined)
  return MEDIA_TYPES.find(type => type === value) || null
}

/** Namespace-URI-aware local-name matcher for DrawingML (prefix-independent). */
function nsName(node: XmlNode): { local: string; uri: string } {
  const rawName = 'name' in node ? node.name : ''
  const pieces = rawName.split(':')
  const prefix = pieces.length === 2 ? pieces[0] : ''
  return { local: pieces[pieces.length - 1], uri: namespace(node, prefix) || '' }
}

function deepFind(node: XmlNode, local: string, uris: Set<string>): XmlNode[] {
  return children(node).flatMap(child => {
    const info = 'name' in child ? nsName(child) : { local: '', uri: '' }
    return [...(info.local === local && uris.has(info.uri) ? [child] : []), ...deepFind(child, local, uris)]
  })
}

function relationshipAttribute(node: XmlNode, local: string): string | undefined {
  if (!('attribs' in node)) return undefined
  for (const [key, value] of Object.entries(node.attribs)) {
    const pieces = key.split(':')
    if (pieces.length === 2 && pieces[1] === local && RELATIONSHIPS_NS.has(namespace(node, pieces[0]) || '')) return value
  }
  return undefined
}

export interface ParsedDrawing {
  anchored: boolean
  external: boolean
  relationshipId?: string
  widthEmu: number
  heightEmu: number
  alt?: string
  wrap: WordAnchoredImage['wrap']
  behindDoc: boolean
  /** True when the picture geometry is a plain rectangle (safe to resize). */
  shapeRect: boolean
  /** Anchored containers only: the `wp:anchor` element and editable children. */
  anchor?: XmlNode
  wrapElement?: XmlNode
  positionH?: XmlNode
  positionV?: XmlNode
  extent?: XmlNode
  docPr?: XmlNode
  graphicExtent?: XmlNode
}

function wrapMode(anchor: XmlNode): WordAnchoredImage['wrap'] {
  for (const [tag, wrap] of [['wrapNone', 'none'], ['wrapSquare', 'square'], ['wrapTight', 'tight'],
    ['wrapThrough', 'through'], ['wrapTopAndBottom', 'topAndBottom']] as const) {
    if (elements(anchor).some(node => nsName(node).local === tag && WORDPROCESSING_DRAWING.has(nsName(node).uri))) return wrap
  }
  return 'square'
}

/** Exported for the advanced image adapter (mixed paragraphs, anchored edits). */
export function parseDrawing(drawing: XmlNode): ParsedDrawing | null {
  const containers = elements(drawing)
  if (containers.length !== 1) return null
  const container = containers[0]
  const info = nsName(container)
  if (!WORDPROCESSING_DRAWING.has(info.uri) || !['inline', 'anchor'].includes(info.local)) return null
  const anchored = info.local === 'anchor'
  const extent = elements(container).find(node => nsName(node).local === 'extent' && WORDPROCESSING_DRAWING.has(nsName(node).uri))
  const cx = extent && 'attribs' in extent ? Number(extent.attribs.cx) : NaN
  const cy = extent && 'attribs' in extent ? Number(extent.attribs.cy) : NaN
  if (!Number.isInteger(cx) || !Number.isInteger(cy) || cx <= 0 || cy <= 0 || cx > 9525 * 10000 || cy > 9525 * 10000) return null
  const docPr = elements(container).find(node => nsName(node).local === 'docPr' && WORDPROCESSING_DRAWING.has(nsName(node).uri))
  const alt = docPr && 'attribs' in docPr ? docPr.attribs.descr : undefined
  const graphics = deepFind(container, 'graphic', DRAWING_ML)
  const blips = deepFind(container, 'blip', DRAWING_ML)
  const pictures = deepFind(container, 'pic', PICTURE_ML)
  if (graphics.length !== 1 || blips.length !== 1 || pictures.length !== 1) return null
  const link = relationshipAttribute(blips[0], 'link')
  const embed = relationshipAttribute(blips[0], 'embed')
  if (link || !embed) {
    return { anchored, external: true, widthEmu: cx, heightEmu: cy, alt, wrap: 'square', behindDoc: false, shapeRect: false }
  }
  const graphicExtents = deepFind(pictures[0], 'ext', DRAWING_ML)
  const graphicExtent = graphicExtents.length === 1 ? graphicExtents[0] : undefined
  const geoms = deepFind(pictures[0], 'prstGeom', DRAWING_ML)
  const shapeRect = geoms.length === 1 && 'attribs' in geoms[0] && geoms[0].attribs.prst === 'rect'
  const anchorChild = (locals: string[]) => elements(container).find(node =>
    WORDPROCESSING_DRAWING.has(nsName(node).uri) && locals.includes(nsName(node).local))
  return { anchored, external: false, relationshipId: embed, widthEmu: cx, heightEmu: cy, alt,
    wrap: anchored ? wrapMode(container) : 'none',
    behindDoc: anchored && 'attribs' in container ? container.attribs.behindDoc === '1' : false,
    shapeRect,
    ...(anchored ? {
      anchor: container,
      wrapElement: anchorChild(['wrapNone', 'wrapSquare', 'wrapTight', 'wrapThrough', 'wrapTopAndBottom']),
      positionH: anchorChild(['positionH']),
      positionV: anchorChild(['positionV'])
    } : {}),
    extent, docPr, graphicExtent }
}

/** Resolve and verify an embedded image relationship against package bytes. */
export function resolveImage(ctx: ImagePackageContext, relationshipId: string):
  { part: OoxmlZipPart; mediaType: ImageMediaType; checksum: string } {
  const relation = relationships(ctx).find(item => item.id === relationshipId)
  if (!relation || relation.external) throw new Error('Word image relationship is external or missing')
  if (!relation.type.endsWith('/image')) throw new Error('Word image relationship type mismatch')
  const partName = resolveTarget(ctx.relationshipsPart, relation.target)
  const part = ctx.parts.find(item => item.name === partName)
  if (!part) throw new Error('Word image part missing')
  const mediaType = declaredMediaType(ctx.parts, partName)
  if (!mediaType) throw new Error('Word image content type is undeclared or unsupported')
  verifyImageBytes(part.data, mediaType)
  return { part, mediaType, checksum: digest(part.data) }
}

/** Exported for the advanced image adapter; data URLs are the only accepted media source. */
export const dataUrl = (bytes: Buffer, mediaType: string) => `data:${mediaType};base64,${bytes.toString('base64')}`

/**
 * Import a paragraph consisting of exactly one inline image as a canonical
 * `image` block with a verified binding. The trusted source binding assumes
 * at most one model block per physical source block, so paragraphs with
 * multiple drawings, mixed text, anchored drawings or external links return
 * null and stay opaque preserved blocks. (A multi-image binding API would
 * need per-run stable identities first.)
 */
export function importImageBlock(block: XmlNode, index: number, ctx: ImagePackageContext): ModelNode | null {
  try {
    if (name(block) !== 'w:p') return null
    if (elements(block).some(node => !['w:pPr', 'w:r'].includes(name(node)))) return null
    const runs = elements(block).filter(node => name(node) === 'w:r')
    if (runs.length !== 1) return null
    const content = elements(runs[0]).filter(node => name(node) !== 'w:rPr')
    if (content.length !== 1 || name(content[0]) !== 'w:drawing') return null
    const drawing = parseDrawing(content[0])
    if (!drawing || drawing.anchored || drawing.external || !drawing.relationshipId) return null
    const { part, mediaType, checksum } = resolveImage(ctx, drawing.relationshipId)
    const binding: WordImageBinding = { version: 1, relationshipId: drawing.relationshipId, partName: part.name,
      checksum, mediaType, widthEmu: drawing.widthEmu, heightEmu: drawing.heightEmu,
      ...(drawing.alt !== undefined ? { alt: drawing.alt } : {}) }
    if (!isWordImageBinding(binding)) return null
    const width = emuToPixels(drawing.widthEmu), height = emuToPixels(drawing.heightEmu)
    if (!isWordImageSize(width) || !isWordImageSize(height)) return null
    return { type: 'image', attrs: {
      blockId: randomUUID(), wordBlock: index,
      src: dataUrl(part.data, mediaType), alt: drawing.alt ?? null,
      width, height, wordImage: binding
    } }
  } catch {
    return null
  }
}

/** Inspect an anchored image into read-only metadata; never editable. */
export function inspectAnchoredImage(block: XmlNode, ctx: ImagePackageContext): WordAnchoredImage | null {
  try {
    const drawings = elements(block).filter(node => name(node) === 'w:r')
      .flatMap(run => elements(run).filter(node => name(node) === 'w:drawing'))
    if (drawings.length !== 1) return null
    const drawing = parseDrawing(drawings[0])
    if (!drawing || !drawing.anchored || drawing.external || !drawing.relationshipId) return null
    const { part, mediaType, checksum } = resolveImage(ctx, drawing.relationshipId)
    return { version: 1, relationshipId: drawing.relationshipId, partName: part.name, checksum, mediaType,
      widthEmu: drawing.widthEmu, heightEmu: drawing.heightEmu, wrap: drawing.wrap, behindDoc: drawing.behindDoc,
      ...(drawing.alt !== undefined ? { alt: drawing.alt } : {}) }
  } catch {
    return null
  }
}

export interface ImageEditResult {
  /** Replacement text for the captured document part. */
  xml: string
  /** Derived durable binding for the published package. The caller's model
   *  node is never mutated; persist this separately from the authored model. */
  binding: WordImageBinding
}

/**
 * Apply edits to a single captured inline image: alt text, pixel dimensions
 * and verified media replacement. Pure with respect to the caller's model:
 * `node` and `previous` (including nested binding objects) are never
 * mutated and may be frozen. Media bytes are replaced in place inside
 * `ctx.parts`; everything else stays untouched.
 */
export function compileImageEdit(documentXml: string, node: ModelNode, previous: ModelNode, block: XmlNode,
  ctx: ImagePackageContext): ImageEditResult {
  const binding = node.attrs?.wordImage as WordImageBinding | undefined
  const before = previous.attrs?.wordImage as WordImageBinding | undefined
  if (node.type !== 'image' || previous.type !== 'image' || !binding || !before ||
    binding.relationshipId !== before.relationshipId || binding.partName !== before.partName) {
    throw new Error('Word image bindings cannot be reassigned')
  }
  const derived: WordImageBinding = { ...binding }
  if (JSON.stringify(node) === JSON.stringify(previous)) return { xml: documentXml, binding: derived }
  const drawingNode = elements(block).filter(item => name(item) === 'w:r')
    .map(item => elements(item).find(child => name(child) === 'w:drawing'))
    .find((item): item is XmlNode => !!item)
  if (!drawingNode) throw new Error('Word image source drawing missing')
  const drawing = parseDrawing(drawingNode)
  if (!drawing || drawing.anchored || !drawing.relationshipId) throw new Error('Anchored Word images are read-only')
  if (drawing.relationshipId !== binding.relationshipId) throw new Error('Word image source relationship mismatch')
  const verified = resolveImage(ctx, binding.relationshipId)
  if (verified.part.name !== binding.partName || verified.mediaType !== binding.mediaType ||
    verified.checksum !== before.checksum) throw new Error('Word image binding does not match verified package bytes')
  const src = String(node.attrs?.src || '')
  if (src !== previous.attrs?.src) {
    const match = src.match(/^data:(image\/(?:png|jpeg|gif|webp));base64,([a-zA-Z0-9+/=]+)$/)
    if (!match) throw new Error('Word images must be verified embedded data bytes')
    if (match[1] !== binding.mediaType) throw new Error('Word image media type changes require a new image')
    const bytes = Buffer.from(match[2], 'base64')
    verifyImageBytes(bytes, binding.mediaType)
    verified.part.data = bytes
    derived.checksum = digest(bytes)
  }
  const replacements: Array<{ start: number; end: number; value: string }> = []
  const width = node.attrs?.width, height = node.attrs?.height
  if (!isWordImageSize(width) || !isWordImageSize(height)) throw new Error('Unsupported Word image dimensions')
  const cx = pixelsToEmu(width), cy = pixelsToEmu(height)
  if (cx !== drawing.widthEmu || cy !== drawing.heightEmu) {
    for (const target of [drawing.extent, drawing.graphicExtent]) {
      if (!target || !('attribs' in target)) continue
      const original = raw(documentXml, target).match(/^<[^>]+>/)![0]
      const updated = original.replace(/ cx="[^"]*"/, ` cx="${cx}"`).replace(/ cy="[^"]*"/, ` cy="${cy}"`)
      if (!updated.includes(`cx="${cx}"`) || !updated.includes(`cy="${cy}"`)) {
        throw new Error('Word image extent range unavailable')
      }
      replacements.push({ start: target.startIndex!, end: target.startIndex! + original.length, value: updated })
    }
    derived.widthEmu = cx
    derived.heightEmu = cy
  }
  const alt = node.attrs?.alt == null ? undefined : String(node.attrs.alt)
  if (alt !== undefined && !ALT_TEXT_LIMIT.test(alt)) throw new Error('Unsupported Word image alt text')
  if ((alt ?? null) !== (previous.attrs?.alt ?? null)) {
    if (!drawing.docPr) {
      if (alt !== undefined) throw new Error('Word image has no docPr element for alt text')
    } else {
      const original = raw(documentXml, drawing.docPr).match(/^<[^>]+>/)![0]
      let updated = original.replace(/ descr="[^"]*"/, '')
      if (alt !== undefined) {
        updated = updated.endsWith('/>') ? updated.slice(0, -2) + ` descr="${escapeXml(alt)}"/>`
          : updated.replace(/>$/, ` descr="${escapeXml(alt)}">`)
      }
      replacements.push({ start: drawing.docPr.startIndex!, end: drawing.docPr.startIndex! + original.length, value: updated })
    }
    if (alt === undefined) delete derived.alt
    else derived.alt = alt
  }
  let output = documentXml
  replacements.sort((a, b) => b.start - a.start).forEach(change => {
    output = output.slice(0, change.start) + change.value + output.slice(change.end)
  })
  return { xml: output, binding: derived }
}

export interface NewImageResult {
  /** Generated w:p drawing paragraph for insertion. */
  paragraph: string
  /** Derived durable binding for the published package. */
  binding: WordImageBinding
}

/**
 * Allocate a new collision-checked media part plus relationship for an
 * inserted image and render its paragraph. Strict (purl.oclc.org) packages
 * are refused: generated drawing namespaces are Transitional-only. The
 * caller's model node is never mutated.
 */
export function renderNewImageParagraph(node: ModelNode, ctx: ImagePackageContext): NewImageResult {
  if (node.type !== 'image' || node.attrs?.wordImage != null) throw new Error('New Word images must be unbound')
  if (ctx.wordNamespace.includes('purl.oclc.org')) throw new Error('Strict Word packages do not accept new images yet')
  const src = String(node.attrs?.src || '')
  const match = src.match(/^data:(image\/(?:png|jpeg|gif|webp));base64,([a-zA-Z0-9+/=]+)$/)
  if (!match) throw new Error('Word images must be verified embedded data bytes')
  const mediaType = match[1] as ImageMediaType
  const bytes = Buffer.from(match[2], 'base64')
  verifyImageBytes(bytes, mediaType)
  const width = node.attrs?.width, height = node.attrs?.height
  if (!isWordImageSize(width) || !isWordImageSize(height)) throw new Error('Unsupported Word image dimensions')
  const alt = node.attrs?.alt == null ? undefined : String(node.attrs.alt)
  if (alt !== undefined && !ALT_TEXT_LIMIT.test(alt)) throw new Error('Unsupported Word image alt text')
  const extension = mediaType === 'image/jpeg' ? 'jpeg' : mediaType.split('/')[1]
  const relationshipsPart = ctx.parts.find(part => part.name === ctx.relationshipsPart)
  if (!relationshipsPart) throw new Error('Word image relationships are missing')
  const typesPart = ctx.parts.find(part => part.name === '[Content_Types].xml')
  if (!typesPart) throw new Error('Word image content types are missing')
  const existing = relationships(ctx)
  let counter = 1, id = '', partName = ''
  do {
    if (counter > 10000) throw new Error('Word image identifier budget exceeded')
    id = `lexicon-image-${counter}`
    partName = `word/media/${id}.${extension}`
    counter++
  } while (existing.some(item => item.id === id) || ctx.parts.some(part => part.name === partName))
  ctx.parts.push({ name: partName, data: bytes })
  const relXml = relationshipsPart.data.toString('utf8')
  const relRoot = parseXml(relXml).children.find(item => item.type === 'tag')
  if (!relRoot || !('name' in relRoot)) throw new Error('Invalid Word image relationships')
  const relChild = (relRoot.name.includes(':') ? relRoot.name.split(':')[0] + ':' : '') + 'Relationship'
  relationshipsPart.data = Buffer.from(appendXmlChildren(relXml,
    `<${relChild} Id="${id}" Type="${escapeXml(ctx.relationshipNamespace)}/image" Target="${escapeXml(partName.slice(5))}"/>`))
  const typesXml = typesPart.data.toString('utf8')
  const typesRoot = parseXml(typesXml).children.find(item => item.type === 'tag')
  if (!typesRoot || !('name' in typesRoot)) throw new Error('Unsupported package content types root')
  if (typesRoot.name !== 'Types' || namespace(typesRoot, '') !== CONTENT_NS) {
    throw new Error('Unsupported package content types root')
  }
  if (!elements(typesRoot).some(item => 'attribs' in item && item.attribs.Extension === extension)) {
    const typeChild = (typesRoot.name.includes(':') ? typesRoot.name.split(':')[0] + ':' : '') + 'Default'
    typesPart.data = Buffer.from(appendXmlChildren(typesXml,
      `<${typeChild} Extension="${extension}" ContentType="${mediaType}"/>`))
  }
  const cx = pixelsToEmu(width), cy = pixelsToEmu(height)
  const descr = alt !== undefined ? ` descr="${escapeXml(alt)}"` : ''
  const binding: WordImageBinding = { version: 1, relationshipId: id, partName, checksum: digest(bytes),
    mediaType, widthEmu: cx, heightEmu: cy, ...(alt !== undefined ? { alt } : {}) }
  const paragraph = `<w:p><w:r><w:drawing>` +
    `<wp:inline xmlns:wp="http://schemas.openxmlformats.org/drawingml/2006/wordprocessingDrawing" distT="0" distB="0" distL="0" distR="0">` +
    `<wp:extent cx="${cx}" cy="${cy}"/><wp:effectExtent l="0" t="0" r="0" b="0"/>` +
    `<wp:docPr id="${counter + 1000}" name="${escapeXml(id)}"${descr}/><wp:cNvGraphicFramePr/>` +
    `<a:graphic xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main">` +
    `<a:graphicData uri="http://schemas.openxmlformats.org/drawingml/2006/picture">` +
    `<pic:pic xmlns:pic="http://schemas.openxmlformats.org/drawingml/2006/picture">` +
    `<pic:nvPicPr><pic:cNvPr id="0" name="${escapeXml(partName.split('/').pop()!)}"${descr}/><pic:cNvPicPr/></pic:nvPicPr>` +
    `<pic:blipFill><a:blip xmlns:r="${escapeXml(ctx.relationshipNamespace)}" r:embed="${id}"/><a:stretch><a:fillRect/></a:stretch></pic:blipFill>` +
    `<pic:spPr><a:xfrm><a:off x="0" y="0"/><a:ext cx="${cx}" cy="${cy}"/></a:xfrm>` +
    `<a:prstGeom prst="rect"><a:avLst/></a:prstGeom></pic:spPr></pic:pic>` +
    `</a:graphicData></a:graphic></wp:inline></w:drawing></w:r></w:p>`
  return { paragraph, binding }
}
