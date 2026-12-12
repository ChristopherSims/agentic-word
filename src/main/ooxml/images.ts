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
  emuToPixels, pixelsToEmu, isWordImageBinding, isWordImageSize, isWordAnchorGeometry, wordWrapTexts,
  MAX_WRAP_DISTANCE_EMU, MAX_EFFECT_EXTENT_EMU, MAX_WRAP_POLYGON_POINTS,
  type WordAnchorGeometry, type WordWrapText,
  type WordAnchoredImage, type WordImageBinding, type WordImageRunBinding, type ImageMediaType
} from '../../shared/ooxml-complex-content'
import type { ModelNode } from './complex-tables'

const CONTENT_NS = 'http://schemas.openxmlformats.org/package/2006/content-types'
const RELATIONSHIPS_NS = new Set([
  'http://schemas.openxmlformats.org/officeDocument/2006/relationships',
  'http://purl.oclc.org/ooxml/officeDocument/relationships'
])
/** Exported for the anchored drawing adapter (effectLst/polygon work). */
export const DRAWING_ML = new Set([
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

/** Namespace-URI-aware local-name matcher for DrawingML (prefix-independent).
 *  Exported for the anchored drawing adapter. */
export function nsName(node: XmlNode): { local: string; uri: string } {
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
  /** Bounded wrap/distance/effect geometry; null when outside the subset. */
  geometry?: WordAnchorGeometry | null
  /** `wp:effectExtent` element (raw, for bounded ranged edits). */
  effectExtent?: XmlNode
  /** `wp:wrapPolygon` element (raw, read-only preserved). */
  wrapPolygon?: XmlNode
  /** `pic:spPr` shape properties element (raw, for bounded effect edits). */
  shapeProperties?: XmlNode
  /** Existing `a:effectLst` inside `pic:spPr` (raw; unknown content refuses edits). */
  effectList?: XmlNode
}

function wrapMode(anchor: XmlNode): WordAnchoredImage['wrap'] {
  for (const [tag, wrap] of [['wrapNone', 'none'], ['wrapSquare', 'square'], ['wrapTight', 'tight'],
    ['wrapThrough', 'through'], ['wrapTopAndBottom', 'topAndBottom']] as const) {
    if (elements(anchor).some(node => nsName(node).local === tag && WORDPROCESSING_DRAWING.has(nsName(node).uri))) return wrap
  }
  return 'square'
}

const integerAttribute = (node: XmlNode, key: string): number | undefined => {
  if (!('attribs' in node)) return undefined
  const value = node.attribs[key]
  if (value === undefined || !/^-?\d+$/.test(value)) return undefined
  return Number(value)
}

/** Parse the bounded wrap/distance/effect geometry of one anchored drawing. */
function anchorGeometry(anchor: XmlNode, wrapElement: XmlNode | undefined): WordAnchorGeometry | null {
  const geometry: WordAnchorGeometry = { version: 1 }
  const distances: Array<keyof NonNullable<WordAnchorGeometry['distance']>> = ['top', 'bottom', 'left', 'right']
  const distanceKeys: Record<string, string> = { top: 'distT', bottom: 'distB', left: 'distL', right: 'distR' }
  const distance = {} as NonNullable<WordAnchorGeometry['distance']>
  let hasDistance = false
  for (const side of distances) {
    const value = integerAttribute(anchor, distanceKeys[side])
    if (value === undefined) continue
    if (!Number.isInteger(value) || Math.abs(value) > MAX_WRAP_DISTANCE_EMU) return null
    distance[side] = value
    hasDistance = true
  }
  if (hasDistance && distances.every(side => distance[side] !== undefined)) geometry.distance = distance
  else if (hasDistance) return null
  if (wrapElement && 'attribs' in wrapElement) {
    const wrapText = wrapElement.attribs.wrapText
    if (wrapText !== undefined) {
      if (!wordWrapTexts.includes(wrapText as WordWrapText)) return null
      geometry.wrapText = wrapText as WordWrapText
    }
  }
  const effect = elements(anchor).find(node => nsName(node).local === 'effectExtent' && WORDPROCESSING_DRAWING.has(nsName(node).uri))
  if (effect) {
    const sides: Array<keyof NonNullable<WordAnchorGeometry['effectExtent']>> = ['left', 'top', 'right', 'bottom']
    const keys: Record<keyof NonNullable<WordAnchorGeometry['effectExtent']>, string> =
      { left: 'l', top: 't', right: 'r', bottom: 'b' }
    const extent = {} as NonNullable<WordAnchorGeometry['effectExtent']>
    for (const side of sides) {
      const value = integerAttribute(effect, keys[side])
      if (value === undefined || Math.abs(value) > MAX_EFFECT_EXTENT_EMU) return null
      extent[side] = value
    }
    geometry.effectExtent = extent
  }
  // wp:wrapPolygon is a child of wp:wrapTight/wp:wrapThrough, not of wp:anchor.
  const polygon = (wrapElement ? elements(wrapElement) : [])
    .find(node => nsName(node).local === 'wrapPolygon' && WORDPROCESSING_DRAWING.has(nsName(node).uri))
  if (polygon) {
    const start = elements(polygon).find(node => nsName(node).local === 'start')
    const width = start ? integerAttribute(start, 'x') : undefined
    const height = start ? integerAttribute(start, 'y') : undefined
    if (width === undefined || height === undefined || width < 0 || height < 0) return null
    const points = [{ x: width, y: height }]
    for (const line of elements(polygon).filter(node => nsName(node).local === 'lineTo')) {
      const x = integerAttribute(line, 'x'), y = integerAttribute(line, 'y')
      if (x === undefined || y === undefined) return null
      points.push({ x, y })
      if (points.length > MAX_WRAP_POLYGON_POINTS) return null
    }
    geometry.polygon = { width, height, points }
  }
  return isWordAnchorGeometry(geometry) ? geometry : null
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
  const shapeProperties = elements(pictures[0]).find(node =>
    nsName(node).local === 'spPr' && PICTURE_ML.has(nsName(node).uri))
  const effectList = shapeProperties && elements(shapeProperties).find(node =>
    nsName(node).local === 'effectLst' && DRAWING_ML.has(nsName(node).uri))
  const anchorChild = (locals: string[]) => elements(container).find(node =>
    WORDPROCESSING_DRAWING.has(nsName(node).uri) && locals.includes(nsName(node).local))
  const wrapElement = anchored ? anchorChild(['wrapNone', 'wrapSquare', 'wrapTight', 'wrapThrough', 'wrapTopAndBottom']) : undefined
  const geometry = anchored ? anchorGeometry(container, wrapElement) : undefined
  return { anchored, external: false, relationshipId: embed, widthEmu: cx, heightEmu: cy, alt,
    wrap: anchored ? wrapMode(container) : 'none',
    behindDoc: anchored && 'attribs' in container ? container.attribs.behindDoc === '1' : false,
    shapeRect,
    ...(anchored ? {
      anchor: container,
      wrapElement,
      positionH: anchorChild(['positionH']),
      positionV: anchorChild(['positionV']),
      geometry,
      effectExtent: elements(container).find(node =>
        nsName(node).local === 'effectExtent' && WORDPROCESSING_DRAWING.has(nsName(node).uri)),
      wrapPolygon: (wrapElement ? elements(wrapElement) : []).find(node =>
        nsName(node).local === 'wrapPolygon' && WORDPROCESSING_DRAWING.has(nsName(node).uri))
    } : {}),
    ...(shapeProperties ? { shapeProperties } : {}),
    ...(effectList ? { effectList } : {}),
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

/**
 * Refuse to rewrite media bytes that another drawing also resolves to. Media
 * parts can be shared (through a second relationship or a second `r:embed` of
 * the same relationship), and a preserved block referencing the part keeps its
 * own XML untouched, so its checksum cannot report the changed picture.
 * Detaching the edited reference onto a fresh part would need package-level
 * relationship allocation; declining is the smaller guarantee.
 */
export function assertExclusiveMediaPart(ctx: ImagePackageContext, partName: string, relationshipId: string): void {
  for (const rels of ctx.parts.filter(part => part.name.toLowerCase().endsWith('.rels'))) {
    let root: XmlNode | undefined
    try { root = parseXml(rels.data.toString('utf8')).children.find(node => node.type === 'tag') } catch { continue }
    if (!root) continue
    for (const node of elements(root)) {
      if (!('attribs' in node) || node.attribs.TargetMode === 'External' || !node.attribs.Type?.endsWith('/image')) continue
      let target: string
      try { target = resolveTarget(rels.name, node.attribs.Target) } catch { continue }
      if (target !== partName) continue
      if (rels.name !== ctx.relationshipsPart || node.attribs.Id !== relationshipId) {
        throw new Error('Word image media part is shared with another drawing and cannot be replaced')
      }
    }
  }
  const owner = ctx.relationshipsPart.replace(/\/_rels\/([^/]+)\.rels$/, '/$1')
  const ownerPart = owner === ctx.relationshipsPart ? undefined : ctx.parts.find(part => part.name === owner)
  if (!ownerPart) throw new Error('Invalid Word image relationship owner')
  const xml = ownerPart.data.toString('utf8')
  const usages = xml.split(`"${relationshipId}"`).length - 1 + xml.split(`'${relationshipId}'`).length - 1
  if (usages > 1) throw new Error('Word image media part is shared with another drawing and cannot be replaced')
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
    assertExclusiveMediaPart(ctx, verified.part.name, binding.relationshipId)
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

/** Exported for the anchored drawing adapter (track 4 insertions). */
export interface AllocatedImage {
  id: string
  partName: string
  mediaType: ImageMediaType
  bytes: Buffer
  checksum: string
  cx: number
  cy: number
  alt?: string
  docPrId: number
}

/**
 * Allocate a collision-checked `wp:docPr` drawing-element id for the given
 * document part: every existing `docPr` id is scanned and the next free id
 * above the maximum is returned. Refuses when the id space or the scan
 * budget is exhausted. Deterministic: the same document yields the same id.
 */
export function reserveDocPrId(documentXml: string): number {
  const pattern = /<(?:[^\s<>:/]+:)?docPr\s[^>]*?\bid\s*=\s*["'](\d+)["']/g
  let max = 0
  let seen = 0
  for (let match = pattern.exec(documentXml); match; match = pattern.exec(documentXml)) {
    if (++seen > 100000) throw new Error('Word docPr identifier budget exceeded')
    const id = Number(match[1])
    if (Number.isSafeInteger(id) && id > max) max = id
  }
  if (max >= 4294967295) throw new Error('Word docPr identifier space exhausted')
  return max + 1
}
// Body, story and note contexts can share the same owned candidate parts.
const candidateDrawingIds = new WeakMap<OoxmlZipPart[], number>()

/**
 * Verify an unbound model image and allocate a collision-checked media part,
 * relationship and content-type entry. Strict (purl.oclc.org) packages are
 * refused: generated drawing namespaces are Transitional-only. Existing
 * package entries are never replaced. Pure with respect to the model node.
 */
/** Exported for the anchored drawing adapter; semantics unchanged. */
export function allocateImageMedia(node: ModelNode, ctx: ImagePackageContext, docPrId?: number): AllocatedImage {
  if (node.attrs?.wordImage != null || node.attrs?.wordImageRun != null) throw new Error('New Word images must be unbound')
  if (docPrId !== undefined &&
    (!Number.isInteger(docPrId) || docPrId < 1 || docPrId > 4294967295)) {
    throw new Error('Invalid Word docPr identifier')
  }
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
  const packageNext = reserveDocPrId(ctx.parts.filter(part => part.name.startsWith('word/') &&
    part.name.endsWith('.xml')).map(part => part.data.toString('utf8')).join('\n'))
  const allocatedDocPrId = Math.max(docPrId ?? counter + 1000, packageNext,
    (candidateDrawingIds.get(ctx.parts) ?? 0) + 1)
  if (allocatedDocPrId > 4294967295) throw new Error('Word docPr identifier space exhausted')
  candidateDrawingIds.set(ctx.parts, allocatedDocPrId)
  return { id, partName, mediaType, bytes, checksum: digest(bytes),
    cx: pixelsToEmu(width), cy: pixelsToEmu(height), alt, docPrId: allocatedDocPrId }
}

/**
 * Generated `a:graphic` picture payload shared by inline and anchored
 * containers (the container element differs; the picture is identical).
 * Exported for the anchored drawing adapter.
 */
export function pictureGraphicXml(allocated: AllocatedImage, ctx: ImagePackageContext,
  effectLstXml?: string): string {
  const { id, partName, cx, cy, alt } = allocated
  const descr = alt !== undefined ? ` descr="${escapeXml(alt)}"` : ''
  return `<a:graphic xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main">` +
    `<a:graphicData uri="http://schemas.openxmlformats.org/drawingml/2006/picture">` +
    `<pic:pic xmlns:pic="http://schemas.openxmlformats.org/drawingml/2006/picture">` +
    `<pic:nvPicPr><pic:cNvPr id="0" name="${escapeXml(partName.split('/').pop()!)}"${descr}/><pic:cNvPicPr/></pic:nvPicPr>` +
    `<pic:blipFill><a:blip xmlns:r="${escapeXml(ctx.relationshipNamespace)}" r:embed="${id}"/><a:stretch><a:fillRect/></a:stretch></pic:blipFill>` +
    // CT_ShapeProperties order: xfrm, geometry, [fill], [ln], effectLst.
    `<pic:spPr><a:xfrm><a:off x="0" y="0"/><a:ext cx="${cx}" cy="${cy}"/></a:xfrm>` +
    `<a:prstGeom prst="rect"><a:avLst/></a:prstGeom>${effectLstXml ?? ''}</pic:spPr></pic:pic>` +
    `</a:graphicData></a:graphic>`
}

/** Generated `w:drawing` payload for an allocated inline image. */
function inlineDrawingXml(allocated: AllocatedImage, ctx: ImagePackageContext): string {
  const { id, cx, cy, alt, docPrId } = allocated
  const descr = alt !== undefined ? ` descr="${escapeXml(alt)}"` : ''
  return `<wp:inline xmlns:wp="http://schemas.openxmlformats.org/drawingml/2006/wordprocessingDrawing" distT="0" distB="0" distL="0" distR="0">` +
    `<wp:extent cx="${cx}" cy="${cy}"/><wp:effectExtent l="0" t="0" r="0" b="0"/>` +
    `<wp:docPr id="${docPrId}" name="${escapeXml(id)}"${descr}/><wp:cNvGraphicFramePr/>` +
    pictureGraphicXml(allocated, ctx) + `</wp:inline>`
}

/**
 * Allocate a new collision-checked media part plus relationship for an
 * inserted image and render its paragraph. The caller's model node is never
 * mutated.
 */
export function renderNewImageParagraph(node: ModelNode, ctx: ImagePackageContext): NewImageResult {
  if (node.type !== 'image') throw new Error('New Word images must be unbound')
  const allocated = allocateImageMedia(node, ctx)
  const binding: WordImageBinding = { version: 1, relationshipId: allocated.id, partName: allocated.partName,
    checksum: allocated.checksum, mediaType: allocated.mediaType, widthEmu: allocated.cx, heightEmu: allocated.cy,
    ...(allocated.alt !== undefined ? { alt: allocated.alt } : {}) }
  return { paragraph: `<w:p><w:r><w:drawing>${inlineDrawingXml(allocated, ctx)}</w:drawing></w:r></w:p>`, binding }
}

export interface NewInlineDrawingResult {
  /** Generated `w:r` drawing run for insertion into a captured paragraph. */
  run: string
  /** Derived durable run-level binding for the published package. */
  binding: WordImageRunBinding
}

/**
 * Allocate verified media for an inserted inline drawing inside a captured
 * paragraph and render its run. `runOrdinal` is the physical run position the
 * caller assembles it at; provenance is derived, never renderer-supplied.
 */
export function renderNewInlineDrawingRun(node: ModelNode, ctx: ImagePackageContext,
  runOrdinal: number): NewInlineDrawingResult {
  if (node.type !== 'inlineImage') throw new Error('New inline drawings must be inlineImage nodes')
  if (!Number.isInteger(runOrdinal) || runOrdinal < 0 || runOrdinal > 255) throw new Error('Invalid Word image run ordinal')
  const allocated = allocateImageMedia(node, ctx)
  const binding: WordImageRunBinding = { version: 1, runOrdinal, relationshipId: allocated.id,
    partName: allocated.partName, checksum: allocated.checksum, mediaType: allocated.mediaType,
    widthEmu: allocated.cx, heightEmu: allocated.cy, ...(allocated.alt !== undefined ? { alt: allocated.alt } : {}) }
  return { run: `<w:r><w:drawing>${inlineDrawingXml(allocated, ctx)}</w:drawing></w:r>`, binding }
}
