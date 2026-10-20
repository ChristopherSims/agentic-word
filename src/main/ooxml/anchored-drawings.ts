/**
 * Anchored drawing structural adapter (track 4): insertion, relocation
 * lookup, bounded post-insertion edits and removal verification for
 * standalone anchored drawings (`wp:anchor`) that the editor INSERTS into a
 * package (no canonical source provenance).
 *
 * Model shape (authored): a `paragraph` block with a stable `blockId`, no
 * `wordBlock`/`wordAnchorStandalone` bindings, containing exactly one
 * `anchoredImage` inline node whose placement attrs (`wrap`, `wrapText`,
 * `behindDoc`, `positionH`, `positionV`, `distance`, `effectExtent`) carry
 * the bounded placement. The node never carries `wordAnchorRun`; all durable
 * state lives in the derived `WordAnchoredDrawingPublication` sidecar.
 *
 * Guarantees:
 * - Insertion allocates verified media (signature/type/budget), a fresh
 *   collision-checked relationship, media part and content-type entry, and a
 *   collision-checked document-wide `wp:docPr` id. Strict (purl.oclc.org)
 *   packages refuse, matching the inline image adapter.
 * - Generated `wp:anchor` XML follows the CT_Anchor schema child order
 *   (simplePos, positionH, positionV, extent, effectExtent, wrap*, docPr,
 *   cNvGraphicFramePr, graphic) with the required anchor attributes.
 * - Only polygon-free wrap modes can be inserted or set by later edits;
 *   `tight`/`through` and any polygon authoring refuse structurally (the
 *   placement contract has no polygon representation).
 * - Post-insertion edits re-locate the published paragraph by `docPrId` +
 *   `sourceHash` and re-verify media bytes against the derived bindings
 *   before compiling the same bounded edit surface as captured anchored
 *   drawings. The caller's model nodes are never mutated.
 * - Removal is verify-then-delete: the parent removes the block bytes only
 *   after `verifyAnchoredDrawingRemoval` pins identity to the publication.
 * - Block-level reorder of standalone anchored paragraphs is the parent's
 *   whole-block move (the source paragraph is self-contained); inside mixed
 *   paragraphs anchored drawings keep their captured order and refuse
 *   structural moves (unchanged `advanced-images` behavior).
 */
import { createHash } from 'crypto'
import { children, name, raw, escapeXml, type XmlNode } from './xml'
import {
  isWordAnchoredPlacement, isWordAnchoredDrawingPublication,
  isWordAuthoredPolygonWrap, isWordDrawingEffects,
  wordAnchorRelativeFromH, wordAnchorRelativeFromV,
  type WordAnchoredPlacement, type WordAnchoredDrawingPublication,
  type WordAuthoredPolygonWrap, type WordDrawingEffects
} from '../../shared/ooxml-anchored-drawings'
import type { WordAnchoredImage } from '../../shared/ooxml-complex-content'
import {
  allocateImageMedia, reserveDocPrId, pictureGraphicXml, parseDrawing, resolveImage,
  type AllocatedImage, type ImagePackageContext, type ParsedDrawing
} from './images'
import { compileUnboundAnchoredRun, renderWrapPolygonXml, renderEffectListXml } from './advanced-images'
import type { ModelNode } from './complex-tables'

const ALT_TEXT_LIMIT = /^(?:[^\u0000-\u001F\u007F]){0,500}$/
const ANCHOR_ALIGNS_H = ['left', 'center', 'right', 'inside', 'outside']
const ANCHOR_ALIGNS_V = ['top', 'center', 'bottom', 'inside', 'outside']

const isBlank = (node: XmlNode) => node.type === 'text' && !node.data.trim()
const elements = (node: XmlNode): XmlNode[] => children(node).filter(child => !isBlank(child))
const digest = (bytes: Buffer) => 'sha256:' + createHash('sha256').update(bytes).digest('hex')

interface XmlReplacement { start: number; end: number; value: string }

const applyReplacements = (xml: string, replacements: XmlReplacement[]): string => {
  let output = xml
  replacements.sort((a, b) => b.start - a.start).forEach(change => {
    output = output.slice(0, change.start) + change.value + output.slice(change.end)
  })
  return output
}

/** The single unbound `anchoredImage` child of an inserted anchored block. */
function insertedAnchoredChild(node: ModelNode, previous: ModelNode | null): ModelNode {
  if (node.type !== 'paragraph' || (previous && previous.type !== 'paragraph')) {
    throw new Error('Word anchored drawings insert as paragraph blocks')
  }
  if (node.attrs?.wordAnchorStandalone != null || node.attrs?.wordImageRuns != null ||
    node.attrs?.wordBlock != null) {
    throw new Error('Word inserted anchored blocks stay unbound in the model')
  }
  if (Object.entries(node.attrs ?? {}).some(([key, value]) => key !== 'blockId' && value != null) ||
    node.marks?.length) throw new Error('Word inserted anchored paragraph properties are not modeled')
  const blockId = node.attrs?.blockId
  if (typeof blockId !== 'string' || !blockId) throw new Error('Word anchored blocks require a stable block identity')
  if (previous && previous.attrs?.blockId !== blockId) throw new Error('Word anchored block identity changed')
  const child = node.content?.[0]
  const prior = previous?.content?.[0]
  if (node.content?.length !== 1 || child?.type !== 'anchoredImage' ||
    (previous && (previous.content?.length !== 1 || prior?.type !== 'anchoredImage'))) {
    throw new Error('Word anchored paragraphs contain exactly one anchoredImage node')
  }
  if (child.attrs?.wordAnchorRun != null || child.attrs?.wordImageRun != null ||
    child.attrs?.runOrdinal != null || (prior && (prior.attrs?.wordAnchorRun != null || prior.attrs?.runOrdinal != null))) {
    throw new Error('Word inserted anchored drawings stay unbound in the model')
  }
  if (child.attrs?.wordAnchorGeometry != null) {
    // Captured geometry is provenance, never an edit channel.
    throw new Error('Word anchor geometry is read-only')
  }
  if (child.marks?.length) throw new Error('Word inserted anchored drawing marks are not modeled')
  return child
}

interface AxisDraft { align?: string; offsetEmu?: number; relativeFrom?: string }

/** Bounded placement assembled from node attrs over an optional baseline. */
function placementFromAttrs(attrs: Record<string, unknown> | undefined,
  fallback?: WordAnchoredPlacement): WordAnchoredPlacement {
  // An authored polygon wrap overrides the plain wrap mode; effects ride the
  // same validated contract (null = cleared).
  const polygonWrap = attrs?.wordWrapPolygon as WordAuthoredPolygonWrap | null | undefined
  if (polygonWrap != null && !isWordAuthoredPolygonWrap(polygonWrap)) {
    throw new Error('Invalid Word authored polygon wrap')
  }
  const effects = attrs?.wordEffects as WordDrawingEffects | null | undefined
  if (effects != null && !isWordDrawingEffects(effects)) throw new Error('Invalid Word drawing effects')
  const wrap = (polygonWrap?.wrap ?? attrs?.wrap ?? fallback?.wrap ?? 'square') as WordAnchoredPlacement['wrap']
  const sideAware = ['square', 'tight', 'through'].includes(wrap)
  const axis = (key: 'positionH' | 'positionV', aligns: string[],
    relatives: readonly string[], fallbackAxis?: { align?: string; offsetEmu?: number; relativeFrom?: string }) => {
    const defaultRelative = key === 'positionH' ? relatives[0] : relatives[2]
    const next = attrs?.[key] as AxisDraft | undefined
    const base: { align?: string; offsetEmu?: number; relativeFrom?: string } = {}
    if (next != null) {
      if (typeof next !== 'object' || Array.isArray(next)) throw new Error('Unsupported Word anchor position edit')
      if ((next.align === undefined) === (next.offsetEmu === undefined)) {
        throw new Error('Word anchor position edits require exactly one of align or offsetEmu')
      }
      if (next.align !== undefined) {
        if (!aligns.includes(String(next.align))) throw new Error('Unsupported Word anchor alignment')
        base.align = String(next.align)
      } else {
        base.offsetEmu = next.offsetEmu
      }
      if (next.relativeFrom !== undefined && !relatives.includes(next.relativeFrom)) throw new Error('Unsupported Word anchor reference')
      base.relativeFrom = next.relativeFrom ?? fallbackAxis?.relativeFrom ?? defaultRelative
    } else if (fallbackAxis) {
      Object.assign(base, fallbackAxis)
    } else {
      base.offsetEmu = 0
      base.relativeFrom = defaultRelative
    }
    return base
  }
  const placement: WordAnchoredPlacement = {
    version: 1,
    wrap: wrap as WordAnchoredPlacement['wrap'],
    behindDoc: typeof attrs?.behindDoc === 'boolean' ? attrs.behindDoc : fallback?.behindDoc ?? false,
    positionH: axis('positionH', ANCHOR_ALIGNS_H, wordAnchorRelativeFromH, fallback?.positionH) as never,
    positionV: axis('positionV', ANCHOR_ALIGNS_V, wordAnchorRelativeFromV, fallback?.positionV) as never,
    // The wrap side selection only exists on the side-aware wrap modes.
    ...(sideAware && (polygonWrap?.wrapText != null || attrs?.wrapText != null || fallback?.wrapText !== undefined)
      ? { wrapText: String(polygonWrap?.wrapText ?? attrs?.wrapText ?? fallback?.wrapText) as
          WordAnchoredPlacement['wrapText'] } : {}),
    // Explicit null clears; an absent attr keeps the published baseline.
    ...(polygonWrap ? { polygon: structuredClone(polygonWrap.polygon) }
      : attrs?.wordWrapPolygon === null ? {}
        : fallback?.polygon !== undefined ? { polygon: structuredClone(fallback.polygon) } : {}),
    ...(effects != null ? { effects: structuredClone(effects) }
      : attrs?.wordEffects === null ? {}
        : fallback?.effects !== undefined ? { effects: structuredClone(fallback.effects) } : {}),
    ...(attrs?.distance != null ? { distance: attrs.distance as WordAnchoredPlacement['distance'] }
      : fallback?.distance !== undefined ? { distance: { ...fallback.distance } } : {}),
    ...(attrs?.effectExtent != null ? { effectExtent: attrs.effectExtent as WordAnchoredPlacement['effectExtent'] }
      : fallback?.effectExtent !== undefined ? { effectExtent: { ...fallback.effectExtent } } : {}),
    ...(fallback?.zOrder !== undefined ? { zOrder: fallback.zOrder } : {})
  }
  if (!isWordAnchoredPlacement(placement)) throw new Error('Unsupported Word anchored drawing placement')
  return placement
}

/** Schema-ordered `wp:anchor` payload (CT_Anchor) for an allocated image. */
function anchoredDrawingXml(allocated: AllocatedImage, placement: WordAnchoredPlacement,
  ctx: ImagePackageContext): string {
  const { id, cx, cy, alt, docPrId } = allocated
  const descr = alt !== undefined ? ` descr="${escapeXml(alt)}"` : ''
  const distance = placement.distance
  const attrs = ` distT="${distance?.top ?? 0}" distB="${distance?.bottom ?? 0}"` +
    ` distL="${distance?.left ?? 0}" distR="${distance?.right ?? 0}"` +
    ` simplePos="0" relativeHeight="${placement.zOrder ?? 0}"` +
    ` behindDoc="${placement.behindDoc ? 1 : 0}" locked="0" layoutInCell="1" allowOverlap="1"`
  const axis = (tag: 'positionH' | 'positionV',
    position: { align?: string; offsetEmu?: number; relativeFrom?: string }) => {
    const relativeFrom = escapeXml(String(position.relativeFrom ??
      (tag === 'positionH' ? wordAnchorRelativeFromH[0] : wordAnchorRelativeFromV[2])))
    const inner = position.align !== undefined
      ? `<wp:align>${escapeXml(position.align)}</wp:align>`
      : `<wp:posOffset>${position.offsetEmu}</wp:posOffset>`
    return `<wp:${tag} relativeFrom="${relativeFrom}">${inner}</wp:${tag}>`
  }
  const extent = placement.effectExtent ?? { left: 0, top: 0, right: 0, bottom: 0 }
  const wrapText = escapeXml(placement.wrapText ?? 'bothSides')
  const wrap = placement.wrap === 'none' ? '<wp:wrapNone/>'
    : placement.wrap === 'topAndBottom' ? '<wp:wrapTopAndBottom/>'
      : placement.wrap === 'tight' || placement.wrap === 'through'
        // isWordAnchoredPlacement guarantees the authored polygon here.
        ? `<wp:${placement.wrap === 'tight' ? 'wrapTight' : 'wrapThrough'} wrapText="${wrapText}">` +
          renderWrapPolygonXml('wp:', placement.polygon!) +
          `</wp:${placement.wrap === 'tight' ? 'wrapTight' : 'wrapThrough'}>`
        : `<wp:wrapSquare wrapText="${wrapText}"/>`
  const effectLst = placement.effects ? renderEffectListXml('a:', placement.effects) : undefined
  return `<wp:anchor xmlns:wp="http://schemas.openxmlformats.org/drawingml/2006/wordprocessingDrawing"${attrs}>` +
    '<wp:simplePos x="0" y="0"/>' +
    axis('positionH', placement.positionH) + axis('positionV', placement.positionV) +
    `<wp:extent cx="${cx}" cy="${cy}"/>` +
    `<wp:effectExtent l="${extent.left}" t="${extent.top}" r="${extent.right}" b="${extent.bottom}"/>` +
    wrap +
    `<wp:docPr id="${docPrId}" name="${escapeXml(id)}"${descr}/><wp:cNvGraphicFramePr/>` +
    pictureGraphicXml(allocated, ctx, effectLst) + `</wp:anchor>`
}

export interface NewAnchoredDrawingResult {
  /** Generated `w:p` anchored drawing paragraph for insertion. */
  paragraph: string
  /** Durable derived mapping for the publication sidecar. */
  derived: WordAnchoredDrawingPublication
}

/**
 * Insert a NEW anchored drawing: verify the unbound model node, allocate
 * verified media plus a collision-checked `wp:docPr` id, and render the
 * schema-ordered standalone anchored paragraph. `documentXml` is the
 * current document part bytes (docPr id allocation scans it). The caller's
 * model node is never mutated; persist `derived` in the publication
 * sidecar keyed by the node's `blockId`.
 */
export function renderNewAnchoredDrawingParagraph(node: ModelNode, ctx: ImagePackageContext,
  documentXml: string): NewAnchoredDrawingResult {
  const child = insertedAnchoredChild(node, null)
  const placement = placementFromAttrs(child.attrs as Record<string, unknown> | undefined)
  const alt = child.attrs?.alt == null ? undefined : String(child.attrs.alt)
  if (alt !== undefined && !ALT_TEXT_LIMIT.test(alt)) throw new Error('Unsupported Word image alt text')
  const docPrId = reserveDocPrId(documentXml)
  const allocated = allocateImageMedia(child, ctx, docPrId)
  const paragraph = `<w:p><w:r><w:drawing>${anchoredDrawingXml(allocated, placement, ctx)}</w:drawing></w:r></w:p>`
  const binding = {
    version: 1 as const, relationshipId: allocated.id, partName: allocated.partName,
    checksum: allocated.checksum, mediaType: allocated.mediaType,
    widthEmu: allocated.cx, heightEmu: allocated.cy,
    wrap: placement.wrap as WordAnchoredImage['wrap'], behindDoc: placement.behindDoc,
    ...(allocated.alt !== undefined ? { alt: allocated.alt } : {})
  }
  const derived: WordAnchoredDrawingPublication = {
    version: 1, blockId: String(node.attrs?.blockId), docPrId: allocated.docPrId, sourceHash: digest(Buffer.from(paragraph)),
    standalone: binding, run: { ...binding, runOrdinal: 0 }, placement
  }
  if (!isWordAnchoredDrawingPublication(derived)) throw new Error('Word anchored drawing publication is invalid')
  return { paragraph, derived }
}

/** The single verified anchored drawing of a standalone source paragraph. */
function anchoredBlockDrawing(block: XmlNode): { drawing: ParsedDrawing; docPrId: number } {
  if (name(block) !== 'w:p') throw new Error('Word anchored source block is not a paragraph')
  if (elements(block).some(node => !['w:pPr', 'w:r'].includes(name(node)))) {
    throw new Error('Word anchored source paragraph changed')
  }
  const runs = elements(block).filter(node => name(node) === 'w:r')
  if (runs.length !== 1) throw new Error('Word anchored source paragraph changed')
  const content = elements(runs[0]).filter(node => name(node) !== 'w:rPr')
  if (content.length !== 1 || name(content[0]) !== 'w:drawing') {
    throw new Error('Word anchored source drawing missing')
  }
  const drawing = parseDrawing(content[0])
  if (!drawing || !drawing.anchored || drawing.external || !drawing.relationshipId) {
    throw new Error('Word anchored source drawing changed')
  }
  const docPrId = drawing.docPr && 'attribs' in drawing.docPr ? Number(drawing.docPr.attribs.id) : NaN
  if (!Number.isInteger(docPrId)) throw new Error('Word anchored source drawing has no docPr identity')
  return { drawing, docPrId }
}

/** Verify a source block against the durable inserted-anchored publication. */
function verifyInsertedBlock(documentXml: string, block: XmlNode,
  publication: WordAnchoredDrawingPublication, ctx: ImagePackageContext): ParsedDrawing {
  if (publication.sourceHash !== digest(Buffer.from(raw(documentXml, block)))) {
    throw new Error('Derived Word anchored drawing does not match source bytes')
  }
  const { drawing, docPrId } = anchoredBlockDrawing(block)
  if (docPrId !== publication.docPrId) throw new Error('Word anchored drawing identity changed')
  if (drawing.relationshipId !== publication.standalone.relationshipId) {
    throw new Error('Word image source relationship mismatch')
  }
  const verified = resolveImage(ctx, drawing.relationshipId)
  if (verified.part.name !== publication.standalone.partName ||
    verified.mediaType !== publication.standalone.mediaType ||
    verified.checksum !== publication.standalone.checksum) {
    throw new Error('Word image binding does not match verified package bytes')
  }
  return drawing
}

export interface AnchoredDrawingEditResult {
  /** Replacement text for the captured document part. */
  xml: string
  /** Refreshed durable derived mapping for the published package. */
  derived: WordAnchoredDrawingPublication
}

/**
 * Apply bounded edits to a previously INSERTED anchored drawing across
 * consecutive saves: identity comes from the derived publication (`docPrId`
 * + `sourceHash` + verified media), never from the model. The bounded edit
 * surface matches captured anchored drawings (size, alt, verified same-type
 * media, polygon-free wrap, behindDoc, positions, distances, effect
 * extents). Unchanged nodes re-verify and re-publish the recorded mapping.
 */
export function compileInsertedAnchoredDrawingEdit(documentXml: string, node: ModelNode, previous: ModelNode,
  block: XmlNode, ctx: ImagePackageContext, prior: WordAnchoredDrawingPublication): AnchoredDrawingEditResult {
  if (!isWordAnchoredDrawingPublication(prior)) throw new Error('Invalid derived Word anchored drawing publication')
  const child = insertedAnchoredChild(node, previous)
  const priorChild = previous.content![0]
  if (prior.blockId !== String(node.attrs?.blockId)) {
    throw new Error('Derived Word anchored drawing does not match the authored baseline')
  }
  const drawing = verifyInsertedBlock(documentXml, block, prior, ctx)
  if (JSON.stringify(node) === JSON.stringify(previous)) {
    return { xml: documentXml, derived: structuredClone(prior) }
  }
  const replacements: XmlReplacement[] = []
  const run = compileUnboundAnchoredRun(documentXml, child, priorChild, drawing, ctx, replacements, prior.run)
  const xml = applyReplacements(documentXml, replacements)
  const delta = xml.length - documentXml.length
  const blockXml = xml.slice(block.startIndex!, block.endIndex! + 1 + delta)
  const standalone: WordAnchoredImage = { ...prior.standalone, widthEmu: run.widthEmu, heightEmu: run.heightEmu,
    wrap: run.wrap, behindDoc: run.behindDoc, checksum: run.checksum }
  if (run.alt === undefined) delete standalone.alt
  else standalone.alt = run.alt
  const placement = placementFromAttrs(child.attrs as Record<string, unknown> | undefined, prior.placement)
  const derived: WordAnchoredDrawingPublication = { version: 1, blockId: prior.blockId, docPrId: prior.docPrId,
    sourceHash: digest(Buffer.from(blockXml)), standalone, run, placement }
  if (!isWordAnchoredDrawingPublication(derived)) throw new Error('Word anchored drawing publication is invalid')
  return { xml, derived }
}

/**
 * Re-pin the derived publication of an UNCHANGED inserted anchored block
 * against the current verified source bytes (restart rebinding without a
 * compile). Refuses on any drift; never re-derives from the model.
 */
export function captureAnchoredDrawingPublication(documentXml: string, node: ModelNode, block: XmlNode,
  ctx: ImagePackageContext, prior: WordAnchoredDrawingPublication): WordAnchoredDrawingPublication {
  if (!isWordAnchoredDrawingPublication(prior)) throw new Error('Invalid derived Word anchored drawing publication')
  insertedAnchoredChild(node, null)
  if (prior.blockId !== String(node.attrs?.blockId)) {
    throw new Error('Derived Word anchored drawing does not match the authored baseline')
  }
  verifyInsertedBlock(documentXml, block, prior, ctx)
  return structuredClone(prior)
}

/** Deep `wp:docPr` search (prefix-tolerant local-name match). */
function findDocPr(node: XmlNode): XmlNode | null {
  for (const child of children(node)) {
    if (child.type !== 'tag') continue
    const tag = name(child)
    if (tag === 'docPr' || tag.endsWith(':docPr')) return child
    const found = findDocPr(child)
    if (found) return found
  }
  return null
}

/**
 * Locate the source block of a previously inserted anchored drawing by its
 * durable `wp:docPr` identity and verified bytes. Returns the block index,
 * or -1 when the block is gone (the parent treats it as already removed).
 * Multiple matches refuse: docPr identity must stay unique.
 */
export function findAnchoredDrawingBlock(documentXml: string, blocks: XmlNode[],
  publication: WordAnchoredDrawingPublication): number {
  if (!isWordAnchoredDrawingPublication(publication)) throw new Error('Invalid derived Word anchored drawing publication')
  const matches: number[] = []
  blocks.forEach((block, index) => {
    if (name(block) !== 'w:p') return
    const docPr = findDocPr(block)
    if (docPr && 'attribs' in docPr && Number(docPr.attribs.id) === publication.docPrId) matches.push(index)
  })
  if (matches.length > 1) throw new Error('Word anchored drawing identity is ambiguous')
  return matches[0] ?? -1
}

/**
 * Verify that a source block is exactly the inserted anchored drawing the
 * publication records (identity + verified media bytes) so the parent can
 * delete its bytes. Refuses on any drift — a source-bound or edited drawing
 * the publication no longer pins is never removed blindly.
 */
export function verifyAnchoredDrawingRemoval(documentXml: string, block: XmlNode,
  publication: WordAnchoredDrawingPublication, ctx: ImagePackageContext): void {
  if (!isWordAnchoredDrawingPublication(publication)) throw new Error('Invalid derived Word anchored drawing publication')
  verifyInsertedBlock(documentXml, block, publication, ctx)
}
