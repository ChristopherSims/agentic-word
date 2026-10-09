/**
 * Advanced OOXML image adapter: mixed-content paragraphs and anchored edits.
 *
 * Mixed-content paragraphs: one physical source paragraph may contain
 * ordinary text runs plus multiple drawings (inline and/or anchored). The
 * paragraph imports as exactly ONE model block (`type: 'paragraph'`) with
 * `inlineImage` / `anchoredImage` INLINE nodes, preserving the source block
 * 1:1 (never multiple top-level nodes for one source paragraph). Every
 * drawing carries a run-level binding (`wordImageRun` / `wordAnchorRun`)
 * whose `runOrdinal` is the stable provenance into the captured source
 * block; every imported text node carries a `wordRun` provenance mark with
 * its source run ordinal. Renderer XML and renderer offsets are never
 * authoritative.
 *
 * Text and marks stay editable: text changes, partial-run formatting
 * (bold/italic/underline/strike/textStyle), text insertion and deletion
 * compile as trusted segment mutations. Source runs re-render by cloning the
 * captured `w:rPr` (unmodeled properties retained); drawing runs and their
 * XML are never touched by text edits. Deleting, reordering or inserting
 * DRAWINGS refuses. Structural edits (split/inserted/deleted runs) shift the
 * physical run ordinals; the compile returns a derived
 * `WordMixedParagraphPublication` (canonical ordinal → verified physical run
 * segments + published source hash) for the publication sidecar. The next
 * compile passes it back via `options.derived`: checksums re-pin every
 * segment to the current package bytes, so consecutive edits, restarts and
 * repeated typing never require a reimport. Without the derived map, only
 * run-count-preserving edits against a pristine import binding are
 * resolvable; anything else refuses (ambiguous provenance, never guessed).
 *
 * Anchored images (`wp:anchor`): `anchoredImage` is an inline-only node. A
 * standalone anchored picture is modeled as a source-bound `paragraph` block
 * (1 physical source block : 1 top-level model block) containing one
 * `anchoredImage` node; the durable `WordAnchoredImage` binding lives on the
 * paragraph's `wordAnchorStandalone` attr. Bounded edits: pixel size, alt
 * text, verified media replacement, polygon-free wrap modes, behindDoc and
 * position offsets/alignments. Unrelated XML (effectExtent, docPr ids,
 * graphic frame properties) is retained byte-for-byte. New shape semantics
 * (non-rect geometry, rotation, effects, tight/through polygons) refuse.
 *
 * Safety:
 * - External/linked drawings and remote sources refuse at import and edit.
 * - Media replacement is same-type, signature-verified and checksum-bound.
 * - Caller model nodes are never mutated; derived bindings are returned
 *   separately for the publication sidecar.
 */
import { createHash, randomUUID } from 'crypto'
import { children, name, raw, escapeXml, assertXmlText, parseXml, type XmlNode } from './xml'
import {
  emuToPixels, pixelsToEmu, isWordImageSize, isWordImageParagraph, isWordAnchorEdit,
  wordAnchorSafeWraps, WORD_RUN_MARK, isWordRunMark, isWordMixedParagraphPublication,
  type WordImageParagraph, type WordImageRunBinding, type WordMixedRunSegment, type WordMixedParagraphPublication,
  type WordAnchoredRunImage, type WordAnchoredImage, type WordAnchorEdit, type ImageMediaType
} from '../../shared/ooxml-complex-content'
import {
  parseDrawing, resolveImage, dataUrl, verifyImageBytes,
  type ImagePackageContext, type ParsedDrawing
} from './images'
import { importRunStyle, styleChanges, type RunMark } from './run-format'
import type { ModelNode } from './complex-tables'

const MAX_RUNS = 64
const MAX_DRAWINGS = 16
const ALT_TEXT_LIMIT = /^(?:[^\u0000-\u001F\u007F]){0,500}$/
const ANCHOR_ALIGNS_H = ['left', 'center', 'right', 'inside', 'outside']
const ANCHOR_ALIGNS_V = ['top', 'center', 'bottom', 'inside', 'outside']
/** Editable inline marks inside mixed paragraphs; anything else refuses. */
const FLAG_MARKS: Record<string, string> = { bold: 'w:b', italic: 'w:i', strike: 'w:strike', underline: 'w:u' }
const TEXT_MARKS = new Set([...Object.keys(FLAG_MARKS), 'textStyle'])

const isBlank = (node: XmlNode) => node.type === 'text' && !node.data.trim()
const elements = (node: XmlNode): XmlNode[] => children(node).filter(child => !isBlank(child))
const textOf = (node: XmlNode): string => node.type === 'text' ? node.data : children(node).map(textOf).join('')
const digest = (bytes: Buffer) => 'sha256:' + createHash('sha256').update(bytes).digest('hex')

interface XmlReplacement { start: number; end: number; value: string }

/** Runs of a captured paragraph block (w:pPr excluded). */
function paragraphRuns(block: XmlNode): XmlNode[] {
  if (name(block) !== 'w:p') throw new Error('Word image source block is not a paragraph')
  if (elements(block).some(node => !['w:pPr', 'w:r'].includes(name(node)))) {
    throw new Error('Word image source paragraph changed')
  }
  return elements(block).filter(node => name(node) === 'w:r')
}

function drawingOfRun(run: XmlNode): XmlNode | null {
  const content = elements(run).filter(node => name(node) !== 'w:rPr')
  return content.length === 1 && name(content[0]) === 'w:drawing' ? content[0] : null
}

/** Flag marks (bold/italic/underline/strike) present on a source run. */
function flagMarks(run: XmlNode): RunMark[] {
  const rPr = elements(run).find(node => name(node) === 'w:rPr')
  if (!rPr) return []
  const falsy = (node: XmlNode) => ['0', 'false', 'off'].includes(
    ('attribs' in node ? Object.entries(node.attribs).find(([key]) => key.endsWith(':val') || key === 'val')?.[1] : undefined) || '')
  const marks: RunMark[] = []
  for (const [type, tag] of Object.entries(FLAG_MARKS)) {
    const node = elements(rPr).find(child => name(child) === tag)
    if (!node || falsy(node)) continue
    if (type === 'underline' && 'attribs' in node && (node.attribs['w:val'] === 'none' || node.attribs.val === 'none')) continue
    marks.push({ type })
  }
  return marks
}

/** Imported marks for a source text run: flags + textStyle + wordRun provenance. */
function importTextMarks(run: XmlNode, ordinal: number): RunMark[] {
  return [...flagMarks(run), ...importRunStyle(run), { type: WORD_RUN_MARK, attrs: { runOrdinal: ordinal } }]
}

interface RunEntry {
  ordinal: number
  text?: string
  marks?: RunMark[]
  drawing?: XmlNode
  parsed?: ParsedDrawing
}

/** Classify every run of a paragraph; null when outside the bounded subset. */
function classifyRuns(block: XmlNode): RunEntry[] | null {
  if (name(block) !== 'w:p') return null
  if (elements(block).some(node => !['w:pPr', 'w:r'].includes(name(node)))) return null
  const runs = paragraphRuns(block)
  if (!runs.length || runs.length > MAX_RUNS) return null
  const entries: RunEntry[] = []
  let drawings = 0
  for (let ordinal = 0; ordinal < runs.length; ordinal++) {
    const drawing = drawingOfRun(runs[ordinal])
    if (drawing) {
      if (++drawings > MAX_DRAWINGS) return null
      const parsed = parseDrawing(drawing)
      if (!parsed || parsed.external || !parsed.relationshipId) return null
      entries.push({ ordinal, drawing, parsed })
      continue
    }
    const content = elements(runs[ordinal]).filter(node => name(node) !== 'w:rPr')
    if (content.some(node => name(node) !== 'w:t')) return null
    entries.push({ ordinal, text: content.map(textOf).join(''), marks: importTextMarks(runs[ordinal], ordinal) })
  }
  return drawings ? entries : null
}

function runBinding(parsed: ParsedDrawing, ordinal: number, partName: string, checksum: string,
  mediaType: ImageMediaType): WordImageRunBinding {
  return { version: 1, runOrdinal: ordinal, relationshipId: parsed.relationshipId!, partName,
    checksum, mediaType, widthEmu: parsed.widthEmu, heightEmu: parsed.heightEmu,
    ...(parsed.alt !== undefined ? { alt: parsed.alt } : {}) }
}

function anchorBinding(parsed: ParsedDrawing, ordinal: number, partName: string, checksum: string,
  mediaType: ImageMediaType): WordAnchoredRunImage {
  return { version: 1, runOrdinal: ordinal, relationshipId: parsed.relationshipId!, partName,
    checksum, mediaType, widthEmu: parsed.widthEmu, heightEmu: parsed.heightEmu,
    wrap: parsed.wrap, behindDoc: parsed.behindDoc,
    ...(parsed.alt !== undefined ? { alt: parsed.alt } : {}) }
}

function pixelSize(parsed: ParsedDrawing): { width: number; height: number } | null {
  const width = emuToPixels(parsed.widthEmu), height = emuToPixels(parsed.heightEmu)
  return isWordImageSize(width) && isWordImageSize(height) ? { width, height } : null
}

function anchoredInlineNode(parsed: ParsedDrawing, ordinal: number, partName: string,
  checksum: string, mediaType: ImageMediaType, data: Buffer): ModelNode | null {
  const size = pixelSize(parsed)
  if (!size) return null
  return { type: 'anchoredImage', attrs: {
    runOrdinal: ordinal, src: dataUrl(data, mediaType), alt: parsed.alt ?? null, ...size,
    wrap: parsed.wrap, behindDoc: parsed.behindDoc,
    wordAnchorRun: anchorBinding(parsed, ordinal, partName, checksum, mediaType) } }
}

/**
 * Import a paragraph mixing text with multiple drawings as ONE model block.
 * Text runs import as text nodes with formatting marks plus a `wordRun`
 * provenance mark; the text stays editable. Returns null (stays an opaque
 * preserved block) for anything outside the bounded subset: non-text/
 * non-drawing runs, external links, unparseable drawings, budgets exceeded.
 */
export function importMixedImageParagraph(block: XmlNode, index: number, ctx: ImagePackageContext): ModelNode | null {
  try {
    const entries = classifyRuns(block)
    if (!entries) return null
    // A lone inline drawing without text stays with the plain image importer.
    const drawingCount = entries.filter(entry => entry.parsed).length
    const hasText = entries.some(entry => !entry.parsed && !!entry.text)
    if (drawingCount === 1 && !hasText && !entries.find(entry => entry.parsed)?.parsed?.anchored) return null
    const content: ModelNode[] = []
    const bindings: WordImageRunBinding[] = []
    for (const entry of entries) {
      if (!entry.parsed) {
        if (entry.text) content.push({ type: 'text', text: entry.text, marks: entry.marks })
        continue
      }
      const resolved = resolveImage(ctx, entry.parsed.relationshipId!)
      if (!entry.parsed.anchored) {
        const size = pixelSize(entry.parsed)
        if (!size) return null
        const binding = runBinding(entry.parsed, entry.ordinal, resolved.part.name, resolved.checksum, resolved.mediaType)
        bindings.push(binding)
        content.push({ type: 'inlineImage', attrs: {
          runOrdinal: entry.ordinal, src: dataUrl(resolved.part.data, resolved.mediaType),
          alt: entry.parsed.alt ?? null, ...size, wordImageRun: binding } })
      } else {
        const positionH = positionValue(entry.parsed.positionH, true)
        const positionV = positionValue(entry.parsed.positionV, false)
        if (positionH === null || positionV === null) return null
        const node = anchoredInlineNode(entry.parsed, entry.ordinal, resolved.part.name,
          resolved.checksum, resolved.mediaType, resolved.part.data)
        if (!node) return null
        node.attrs = { ...node.attrs,
          ...(positionH ? { positionH } : {}), ...(positionV ? { positionV } : {}) }
        content.push(node)
      }
    }
    const wordImageRuns: WordImageParagraph = { version: 1, sourceBlock: index,
      sourceRunCount: entries.length, runs: bindings }
    if (!isWordImageParagraph(wordImageRuns)) return null
    return { type: 'paragraph', attrs: { blockId: randomUUID(), wordBlock: index, wordImageRuns }, content }
  } catch {
    return null
  }
}

interface PositionValue { align?: string; offsetEmu?: number }

/** Extract a bounded position model from a wp:positionH/wp:positionV element. */
function positionValue(element: XmlNode | undefined, horizontal: boolean): PositionValue | null | undefined {
  if (!element) return undefined
  const content = elements(element)
  if (content.length !== 1) return null
  const tag = 'name' in content[0] ? content[0].name : ''
  if (tag.endsWith(':posOffset')) {
    const value = Number(textOf(content[0]))
    return Number.isInteger(value) ? { offsetEmu: value } : null
  }
  if (tag.endsWith(':align')) {
    const align = textOf(content[0])
    return (horizontal ? ANCHOR_ALIGNS_H : ANCHOR_ALIGNS_V).includes(align) ? { align } : null
  }
  return null
}

/**
 * Import a standalone anchored-image paragraph as a source-bound `paragraph`
 * block (1 physical source block : 1 top-level model block) whose content is
 * exactly one inline `anchoredImage` node; the durable binding lives on the
 * paragraph's `wordAnchorStandalone` attr. Position models outside the
 * bounded subset return null and stay read-only via `inspectAnchoredImage`.
 */
export function importAnchoredImageBlock(block: XmlNode, index: number, ctx: ImagePackageContext): ModelNode | null {
  try {
    const entries = classifyRuns(block)
    if (!entries || entries.length !== 1 || !entries[0].parsed?.anchored) return null
    const parsed = entries[0].parsed
    const resolved = resolveImage(ctx, parsed.relationshipId!)
    const positionH = positionValue(parsed.positionH, true)
    const positionV = positionValue(parsed.positionV, false)
    if (positionH === null || positionV === null) return null
    const inline = anchoredInlineNode(parsed, 0, resolved.part.name, resolved.checksum,
      resolved.mediaType, resolved.part.data)
    if (!inline) return null
    inline.attrs = { ...inline.attrs, ...(positionH ? { positionH } : {}), ...(positionV ? { positionV } : {}) }
    const binding: WordAnchoredImage = { version: 1, relationshipId: parsed.relationshipId!,
      partName: resolved.part.name, checksum: resolved.checksum, mediaType: resolved.mediaType,
      widthEmu: parsed.widthEmu, heightEmu: parsed.heightEmu, wrap: parsed.wrap, behindDoc: parsed.behindDoc,
      ...(parsed.alt !== undefined ? { alt: parsed.alt } : {}) }
    return { type: 'paragraph', attrs: { blockId: randomUUID(), wordBlock: index, wordAnchorStandalone: binding },
      content: [inline] }
  } catch {
    return null
  }
}

/** Verified same-type media replacement; returns the new checksum or null. */
function replaceMedia(src: unknown, previousSrc: unknown, mediaType: ImageMediaType, part: { data: Buffer }): string | null {
  if (src === previousSrc) return null
  const match = String(src || '').match(/^data:(image\/(?:png|jpeg|gif|webp));base64,([a-zA-Z0-9+/=]+)$/)
  if (!match) throw new Error('Word images must be verified embedded data bytes')
  if (match[1] !== mediaType) throw new Error('Word image media type changes require a new image')
  const bytes = Buffer.from(match[2], 'base64')
  verifyImageBytes(bytes, mediaType)
  part.data = bytes
  return digest(bytes)
}

/** Raw ranged replacements for bounded drawing edits; nothing else is touched. */
function drawingReplacements(documentXml: string, drawing: ParsedDrawing, change: {
  cx?: number; cy?: number; alt?: string | null; anchor?: WordAnchorEdit
}): XmlReplacement[] {
  const replacements: XmlReplacement[] = []
  const openTag = (node: XmlNode) => raw(documentXml, node).match(/^<[^>]+>/)![0]
  if (change.cx !== undefined || change.cy !== undefined) {
    const cx = change.cx ?? drawing.widthEmu, cy = change.cy ?? drawing.heightEmu
    for (const target of [drawing.extent, drawing.graphicExtent]) {
      if (!target || !('attribs' in target)) continue
      const original = openTag(target)
      const updated = original.replace(/ cx="[^"]*"/, ` cx="${cx}"`).replace(/ cy="[^"]*"/, ` cy="${cy}"`)
      if (!updated.includes(`cx="${cx}"`) || !updated.includes(`cy="${cy}"`)) {
        throw new Error('Word image extent range unavailable')
      }
      replacements.push({ start: target.startIndex!, end: target.startIndex! + original.length, value: updated })
    }
  }
  if (change.alt !== undefined) {
    if (!drawing.docPr) {
      if (change.alt !== null) throw new Error('Word image has no docPr element for alt text')
    } else {
      let updated = openTag(drawing.docPr).replace(/ descr="[^"]*"/, '')
      if (change.alt !== null) {
        updated = updated.endsWith('/>') ? updated.slice(0, -2) + ` descr="${escapeXml(change.alt)}"/>`
          : updated.replace(/>$/, ` descr="${escapeXml(change.alt)}">`)
      }
      replacements.push({ start: drawing.docPr.startIndex!,
        end: drawing.docPr.startIndex! + openTag(drawing.docPr).length, value: updated })
    }
  }
  const anchor = change.anchor
  if (anchor) {
    if (!drawing.anchor || !drawing.anchored) throw new Error('Word anchor edits require an anchored drawing')
    if (!drawing.shapeRect) throw new Error('Word image shape semantics are not editable')
    if (anchor.wrap !== undefined && anchor.wrap !== drawing.wrap) {
      if (!(wordAnchorSafeWraps as readonly string[]).includes(drawing.wrap)) {
        throw new Error('Word polygon wrap modes are read-only')
      }
      if (!drawing.wrapElement || !('name' in drawing.wrapElement)) throw new Error('Word anchor wrap element missing')
      const prefix = drawing.wrapElement.name.includes(':') ? drawing.wrapElement.name.split(':')[0] + ':' : ''
      const wrapText = 'attribs' in drawing.wrapElement ? drawing.wrapElement.attribs.wrapText : undefined
      const value = anchor.wrap === 'none' ? `<${prefix}wrapNone/>`
        : anchor.wrap === 'square' ? `<${prefix}wrapSquare wrapText="${escapeXml(wrapText || 'bothSides')}"/>`
          : `<${prefix}wrapTopAndBottom/>`
      replacements.push({ start: drawing.wrapElement.startIndex!, end: drawing.wrapElement.endIndex! + 1, value })
    }
    if (anchor.behindDoc !== undefined && anchor.behindDoc !== drawing.behindDoc) {
      const original = openTag(drawing.anchor)
      const updated = / behindDoc="[01]"/.test(original)
        ? original.replace(/ behindDoc="[01]"/, ` behindDoc="${anchor.behindDoc ? '1' : '0'}"`)
        : original.replace(/\s*\/?>$/, tail => ` behindDoc="${anchor.behindDoc ? '1' : '0'}"${tail}`)
      replacements.push({ start: drawing.anchor.startIndex!, end: drawing.anchor.startIndex! + original.length, value: updated })
    }
    for (const axis of ['positionH', 'positionV'] as const) {
      const edit = anchor[axis]
      if (!edit) continue
      const element = drawing[axis]
      if (!element || !('name' in element)) throw new Error('Word anchor position element missing')
      const prefix = element.name.includes(':') ? element.name.split(':')[0] + ':' : ''
      const inner = edit.align !== undefined
        ? `<${prefix}align>${edit.align}</${prefix}align>`
        : `<${prefix}posOffset>${edit.offsetEmu}</${prefix}posOffset>`
      const opening = openTag(element)
      replacements.push({ start: element.startIndex!, end: element.endIndex! + 1,
        value: `${opening}${inner}</${element.name}>` })
    }
  }
  return replacements
}

const applyReplacements = (xml: string, replacements: XmlReplacement[]): string => {
  let output = xml
  replacements.sort((a, b) => b.start - a.start).forEach(change => {
    output = output.slice(0, change.start) + change.value + output.slice(change.end)
  })
  return output
}

/** Validate and normalize model text marks (wordRun provenance excluded). */
function formatMarks(marks: unknown): RunMark[] {
  if (marks === undefined) return []
  if (!Array.isArray(marks)) throw new Error('Unsupported Word text marks')
  return marks.map(mark => {
    if (!mark || typeof mark !== 'object' || Array.isArray(mark)) throw new Error('Unsupported Word text marks')
    const entry = mark as RunMark
    if (entry.type === WORD_RUN_MARK) {
      if (!isWordRunMark(entry)) throw new Error('Invalid Word run provenance mark')
      return entry
    }
    if (!TEXT_MARKS.has(entry.type)) throw new Error(`Unsupported Word text mark: ${String(entry.type)}`)
    return entry
  })
}

const wordRunOrdinal = (node: ModelNode): number | undefined => {
  const mark = (node.marks || []).find(item => (item as RunMark).type === WORD_RUN_MARK) as RunMark | undefined
  return mark?.attrs?.runOrdinal as number | undefined
}

/**
 * Re-render one text run against its captured source run: the source `w:rPr`
 * is cloned with unmodeled properties retained; only changed flag marks and
 * textStyle properties are rewritten. Fresh runs (no source) render plain.
 */
function renderTextRun(documentXml: string, value: string, marks: RunMark[], sourceRun: XmlNode | undefined): string {
  assertXmlText(value)
  const rPr = sourceRun ? elements(sourceRun).find(node => name(node) === 'w:rPr') : undefined
  const originalFlags = sourceRun ? flagMarks(sourceRun).map(mark => mark.type) : []
  const nextFlags = marks.filter(mark => mark.type in FLAG_MARKS).map(mark => mark.type)
  const changed = Object.entries(FLAG_MARKS).filter(([type]) =>
    originalFlags.includes(type) !== nextFlags.includes(type))
  const style = styleChanges(marks, sourceRun)
  const retained = rPr ? elements(rPr).filter(child =>
    !changed.some(([, tag]) => name(child) === tag) && !style.tags.includes(name(child))) : []
  const retainedXml = retained.map(child => raw(documentXml, child)).join('')
  const added = changed.map(([type, tag]) =>
    nextFlags.includes(type) ? (type === 'underline' ? '<w:u w:val="single"/>' : `<${tag}/>`) : '').join('') + style.added
  let properties = ''
  if (rPr || added || retainedXml) {
    const opening = rPr ? raw(documentXml, rPr).match(/^<[^>]+>/)![0].replace(/\/>$/, '>') : '<w:rPr>'
    const close = rPr && 'name' in rPr ? rPr.name : 'w:rPr'
    properties = `${opening}${retainedXml}${added}</${close}>`
  }
  return `<w:r>${properties}<w:t xml:space="preserve">${escapeXml(value)}</w:t></w:r>`
}

export interface AnchoredImageEditResult {
  xml: string
  /** Derived durable standalone binding for the published package. */
  binding: WordAnchoredImage
  /** Derived durable run-level binding for the inline anchoredImage node. */
  runBinding: WordAnchoredRunImage
}

/** Diff an inline anchoredImage node pair into a bounded WordAnchorEdit. */
function anchorEditDiff(child: ModelNode, prior: ModelNode, drawing: ParsedDrawing): {
  edit: WordAnchorEdit; cx: number; cy: number; alt: string | null
} {
  const edit: WordAnchorEdit = { version: 1 }
  const width = child.attrs?.width, height = child.attrs?.height
  if (!isWordImageSize(width) || !isWordImageSize(height)) throw new Error('Unsupported Word image dimensions')
  const cx = pixelsToEmu(width), cy = pixelsToEmu(height)
  if (cx !== drawing.widthEmu || cy !== drawing.heightEmu) {
    edit.widthEmu = cx
    edit.heightEmu = cy
  }
  if ((child.attrs?.alt ?? null) !== (prior.attrs?.alt ?? null)) {
    edit.alt = child.attrs?.alt == null ? null : String(child.attrs.alt)
    if (edit.alt !== null && !ALT_TEXT_LIMIT.test(edit.alt)) throw new Error('Unsupported Word image alt text')
  }
  if (child.attrs?.wrap !== prior.attrs?.wrap) edit.wrap = child.attrs?.wrap as WordAnchorEdit['wrap']
  if (child.attrs?.behindDoc !== prior.attrs?.behindDoc) edit.behindDoc = child.attrs?.behindDoc as boolean
  for (const axis of ['positionH', 'positionV'] as const) {
    const nextPos = child.attrs?.[axis] as PositionValue | undefined
    if (JSON.stringify(nextPos ?? null) !== JSON.stringify(prior.attrs?.[axis] ?? null)) {
      if (!nextPos || (nextPos.align === undefined) === (nextPos.offsetEmu === undefined)) {
        throw new Error('Word anchor position edits require exactly one of align or offsetEmu')
      }
      const value = nextPos.align !== undefined ? { align: nextPos.align } : { offsetEmu: nextPos.offsetEmu! }
      if (axis === 'positionH') edit.positionH = value as WordAnchorEdit['positionH']
      else edit.positionV = value as WordAnchorEdit['positionV']
    }
  }
  if (!isWordAnchorEdit(edit)) throw new Error('Unsupported Word anchored image edit')
  return { edit, cx, cy, alt: child.attrs?.alt == null ? null : String(child.attrs.alt) }
}

/** Apply anchored edits to one parsed drawing; returns updated derived run binding.
 *  `priorBinding` (derived publication) overrides the model's stale binding for
 *  package-byte verification after restarts; the caller's nodes stay untouched. */
function compileAnchoredRun(documentXml: string, child: ModelNode, prior: ModelNode,
  drawingNode: XmlNode, drawing: ParsedDrawing, ctx: ImagePackageContext,
  replacements: XmlReplacement[], priorBinding?: WordAnchoredRunImage): WordAnchoredRunImage {
  const now = child.attrs?.wordAnchorRun as WordAnchoredRunImage | undefined
  const before = prior.attrs?.wordAnchorRun as WordAnchoredRunImage | undefined
  if (!now || !before || now.relationshipId !== before.relationshipId || now.partName !== before.partName ||
    !drawing.anchored || drawing.relationshipId !== now.relationshipId) {
    throw new Error('Word anchored image bindings cannot be reassigned')
  }
  if (priorBinding && (priorBinding.runOrdinal !== now.runOrdinal ||
    priorBinding.relationshipId !== now.relationshipId || priorBinding.partName !== now.partName)) {
    throw new Error('Derived Word anchored bindings do not match the authored baseline')
  }
  const verified = resolveImage(ctx, now.relationshipId)
  if (verified.part.name !== now.partName || verified.mediaType !== now.mediaType ||
    verified.checksum !== (priorBinding ?? before).checksum) {
    throw new Error('Word image binding does not match verified package bytes')
  }
  const derived: WordAnchoredRunImage = { ...(priorBinding ?? now), runOrdinal: now.runOrdinal }
  const checksum = replaceMedia(child.attrs?.src, prior.attrs?.src, now.mediaType, verified.part)
  if (checksum) derived.checksum = checksum
  const { edit, cx, cy, alt } = anchorEditDiff(child, prior, drawing)
  replacements.push(...drawingReplacements(documentXml, drawing, {
    ...(edit.widthEmu !== undefined ? { cx, cy } : {}),
    ...(edit.alt !== undefined ? { alt: edit.alt } : {}),
    anchor: edit
  }))
  Object.assign(derived, { widthEmu: cx, heightEmu: cy,
    wrap: (edit.wrap ?? drawing.wrap) as WordAnchoredRunImage['wrap'],
    behindDoc: edit.behindDoc ?? drawing.behindDoc })
  if (alt === null) delete derived.alt
  else derived.alt = alt
  return derived
}

/**
 * Apply bounded edits to a standalone anchored image: the model block is the
 * source-bound paragraph wrapper from `importAnchoredImageBlock`; its single
 * inline `anchoredImage` child carries the editable attrs. `node` and
 * `previous` are never mutated.
 */
export function compileAnchoredImageEdit(documentXml: string, node: ModelNode, previous: ModelNode,
  block: XmlNode, ctx: ImagePackageContext): AnchoredImageEditResult {
  const binding = node.attrs?.wordAnchorStandalone as WordAnchoredImage | undefined
  const before = previous.attrs?.wordAnchorStandalone as WordAnchoredImage | undefined
  if (node.type !== 'paragraph' || previous.type !== 'paragraph' || !binding || !before ||
    binding.relationshipId !== before.relationshipId || binding.partName !== before.partName) {
    throw new Error('Word anchored image bindings cannot be reassigned')
  }
  if (node.attrs?.blockId !== previous.attrs?.blockId || node.attrs?.wordBlock !== previous.attrs?.wordBlock) {
    throw new Error('Word anchored image identity changed')
  }
  const derived: WordAnchoredImage = { ...binding }
  const child = node.content?.[0], prior = previous.content?.[0]
  if (node.content?.length !== 1 || previous.content?.length !== 1 ||
    child?.type !== 'anchoredImage' || prior?.type !== 'anchoredImage') {
    throw new Error('Word anchored paragraphs contain exactly one anchoredImage node')
  }
  const derivedRun = { ...(child.attrs?.wordAnchorRun as WordAnchoredRunImage) }
  if (JSON.stringify(node) === JSON.stringify(previous)) return { xml: documentXml, binding: derived, runBinding: derivedRun }
  const drawingNode = paragraphRuns(block).map(drawingOfRun).find((item): item is XmlNode => !!item)
  if (!drawingNode) throw new Error('Word anchored image source drawing missing')
  const drawing = parseDrawing(drawingNode)
  if (!drawing || !drawing.anchored || !drawing.relationshipId) throw new Error('Word anchored image source changed')
  if (drawing.relationshipId !== binding.relationshipId) throw new Error('Word image source relationship mismatch')
  const replacements: XmlReplacement[] = []
  const runBinding = compileAnchoredRun(documentXml, child, prior, drawingNode, drawing, ctx, replacements)
  Object.assign(derived, { widthEmu: runBinding.widthEmu, heightEmu: runBinding.heightEmu,
    wrap: runBinding.wrap, behindDoc: runBinding.behindDoc, checksum: runBinding.checksum })
  if (runBinding.alt === undefined) delete derived.alt
  else derived.alt = runBinding.alt
  return { xml: applyReplacements(documentXml, replacements), binding: derived, runBinding }
}

export interface MixedImageEditResult {
  xml: string
  /** Derived durable paragraph binding for the published package.
   *  Never the caller's object. */
  binding: WordImageParagraph
  /** Derived durable anchored bindings by canonical run ordinal. */
  anchoredBindings: Record<number, WordAnchoredRunImage>
  /** Derived restart binding: canonical provenance → verified physical run
   *  segments, pinned to the published source paragraph bytes. Persist this
   *  in the derived publication sidecar and pass it back as
   *  `options.derived` on the next compile. */
  derived: WordMixedParagraphPublication
}

export interface MixedImageCompileOptions {
  /** Prior derived publication segment map (restart/chained edits). */
  derived?: WordMixedParagraphPublication | null
}

/** One model-side content segment: a run of text nodes sharing one
 *  canonical provenance ordinal (null = inserted unmarked text), or a
 *  single image node. */
interface ModelSegment {
  kind: 'text' | 'image'
  canonical: number | null
  imageType?: 'inlineImage' | 'anchoredImage'
  nodes: ModelNode[]
}

/** Group model content into provenance segments (validates marks/ordinals). */
function modelSegments(content: ModelNode[] | undefined): ModelSegment[] {
  const segments: ModelSegment[] = []
  for (const child of content || []) {
    if (child.type === 'text') {
      if (typeof child.text !== 'string') throw new Error('Word text nodes require text')
      formatMarks(child.marks)
      const ordinal = wordRunOrdinal(child)
      if (ordinal !== undefined && (!Number.isInteger(ordinal) || ordinal < 0 || ordinal > 10000)) {
        throw new Error('Word text run provenance changed')
      }
      const canonical = ordinal ?? null
      const last = segments[segments.length - 1]
      if (last && last.kind === 'text' && last.canonical === canonical) last.nodes.push(child)
      else segments.push({ kind: 'text', canonical, nodes: [child] })
      continue
    }
    if (child.type === 'inlineImage' || child.type === 'anchoredImage') {
      const ordinal = child.attrs?.runOrdinal
      if (!Number.isInteger(ordinal) || (ordinal as number) < 0 || (ordinal as number) > 10000) {
        throw new Error('Word image run provenance changed')
      }
      segments.push({ kind: 'image', canonical: ordinal as number, imageType: child.type, nodes: [child] })
      continue
    }
    throw new Error('Unsupported content in a Word mixed-image paragraph')
  }
  return segments
}

/** Verified physical run range owned by one canonical segment. */
interface SourceSegment {
  canonical: number | null
  start: number
  end: number
  drawing?: { node: XmlNode; parsed: ParsedDrawing }
}

const segmentChecksum = (xml: string, runs: XmlNode[], start: number, end: number): string =>
  digest(Buffer.from(runs.slice(start, end).map(run => raw(xml, run)).join('')))
const segmentText = (runs: XmlNode[], start: number, end: number): string =>
  runs.slice(start, end).map(textOf).join('')

/** Identity segment map for a pristine import binding (1 run : 1 ordinal). */
function identitySegments(documentXml: string, runs: XmlNode[]): WordMixedRunSegment[] {
  return runs.map((run, ordinal) => ({ version: 1 as const, canonical: ordinal, start: ordinal, end: ordinal + 1,
    checksum: digest(Buffer.from(raw(documentXml, run))), text: textOf(run) }))
}

/**
 * Resolve and verify the source segment map. With a derived publication the
 * map is provenance-checked: blockId match, published source hash, contiguous
 * coverage and per-segment checksum/text pins against the current package
 * bytes. Without one, only the identity map of a pristine binding resolves.
 */
function sourceSegments(documentXml: string, block: XmlNode, runs: XmlNode[], blockId: string,
  before: WordImageParagraph, options: MixedImageCompileOptions | undefined): {
  segments: SourceSegment[]
  priorBinding: WordImageParagraph
  priorAnchored: WordAnchoredRunImage[]
} {
  const drawingAt = (run: XmlNode): { node: XmlNode; parsed: ParsedDrawing } | undefined => {
    const drawingNode = drawingOfRun(run)
    if (!drawingNode) return undefined
    const parsed = parseDrawing(drawingNode)
    return parsed && !parsed.external && parsed.relationshipId ? { node: drawingNode, parsed } : undefined
  }
  const materialize = (segments: WordMixedRunSegment[]): SourceSegment[] => {
    let cursor = 0
    const resolved = segments.map(segment => {
      if (segment.start !== cursor || segment.end > runs.length) {
        throw new Error('Derived Word image paragraph segment map is inconsistent')
      }
      cursor = segment.end
      if (segmentChecksum(documentXml, runs, segment.start, segment.end) !== segment.checksum ||
        segmentText(runs, segment.start, segment.end) !== segment.text) {
        throw new Error('Derived Word image paragraph does not match source bytes')
      }
      return { canonical: segment.canonical, start: segment.start, end: segment.end,
        drawing: segment.end === segment.start + 1 ? drawingAt(runs[segment.start]) : undefined }
    })
    if (cursor !== runs.length) throw new Error('Derived Word image paragraph segment map is inconsistent')
    return resolved
  }
  const derived = options?.derived
  if (derived != null) {
    if (!isWordMixedParagraphPublication(derived)) throw new Error('Invalid derived Word image paragraph publication')
    if (derived.blockId !== blockId ||
      derived.binding.sourceBlock !== before.sourceBlock ||
      JSON.stringify(derived.binding.runs.map(run => [run.runOrdinal, run.relationshipId, run.partName])) !==
      JSON.stringify(before.runs.map(run => [run.runOrdinal, run.relationshipId, run.partName]))) {
      throw new Error('Derived Word image paragraph does not match the authored baseline')
    }
    if (derived.sourceHash !== digest(Buffer.from(raw(documentXml, block)))) {
      throw new Error('Derived Word image paragraph does not match source bytes')
    }
    return { segments: materialize(derived.segments), priorBinding: derived.binding,
      priorAnchored: derived.anchoredRuns ?? [] }
  }
  if (runs.length !== before.sourceRunCount) {
    throw new Error('Word image paragraph source runs changed; derived publication mapping required')
  }
  return { segments: materialize(identitySegments(documentXml, runs)), priorBinding: before, priorAnchored: [] }
}

/**
 * Rebuild the derived publication from the published paragraph XML and the
 * accepted model. Pure: reads only. Segment run counts come from the model
 * (one rendered run per non-empty text node, one per image); the physical
 * runs are reparsed from the published bytes so checksums/text pin exactly.
 */
function derivedFromBlockXml(blockXml: string, wordNamespace: string, node: ModelNode,
  binding: WordImageParagraph, anchored: WordAnchoredRunImage[]): WordMixedParagraphPublication {
  // Reparse under the package's w: namespace so local-name resolution works.
  const wrapped = `<w:document xmlns:w="${wordNamespace}">${blockXml}</w:document>`
  const root = parseXml(wrapped).children.find(child => name(child) === 'w:document')
  const reparsed = root && children(root).find(child => name(child) === 'w:p')
  if (!reparsed) throw new Error('Word image paragraph output is not a paragraph')
  const runs = paragraphRuns(reparsed)
  const segments: WordMixedRunSegment[] = []
  let cursor = 0
  for (const segment of modelSegments(node.content)) {
    const count = segment.kind === 'image' ? 1 : segment.nodes.filter(child => !!child.text).length
    if (cursor + count > runs.length) throw new Error('Word image paragraph output run mapping mismatch')
    segments.push({ version: 1, canonical: segment.canonical, start: cursor, end: cursor + count,
      checksum: segmentChecksum(wrapped, runs, cursor, cursor + count),
      text: segmentText(runs, cursor, cursor + count) })
    cursor += count
  }
  if (cursor !== runs.length) throw new Error('Word image paragraph output run mapping mismatch')
  const derivedBinding = structuredClone(binding)
  derivedBinding.sourceRunCount = runs.length
  const derived: WordMixedParagraphPublication = { version: 1, blockId: String(node.attrs?.blockId || ''),
    sourceHash: digest(Buffer.from(blockXml)), binding: derivedBinding,
    ...(anchored.length ? { anchoredRuns: structuredClone(anchored) } : {}), segments }
  if (!isWordMixedParagraphPublication(derived)) throw new Error('Word image paragraph derived publication is invalid')
  return derived
}

/**
 * Capture the derived publication for an UNCHANGED mixed paragraph against
 * the current verified source block (restart rebinding without a compile).
 */
export function captureMixedPublication(documentXml: string, node: ModelNode,
  block: XmlNode, wordNamespace: string): WordMixedParagraphPublication {
  const binding = node.attrs?.wordImageRuns as WordImageParagraph | undefined
  if (!binding || !isWordImageParagraph(binding)) throw new Error('Invalid Word image paragraph binding')
  return derivedFromBlockXml(raw(documentXml, block), wordNamespace, node, binding, collectAnchoredBindings(node))
}

/** Anchored run bindings currently asserted by the model (initial capture). */
function collectAnchoredBindings(node: ModelNode): WordAnchoredRunImage[] {
  return (node.content || []).filter(child => child.type === 'anchoredImage')
    .map(child => child.attrs?.wordAnchorRun as WordAnchoredRunImage)
    .filter((binding): binding is WordAnchoredRunImage => !!binding)
}

/** Exact text of a text segment (empty segments contribute nothing). */
const segmentNodeText = (segment: ModelSegment): string => segment.nodes.map(child => child.text || '').join('')

/**
 * Apply edits inside a mixed-content paragraph: per-run image edits (alt /
 * size / verified media, anchored placement) plus editable text — text
 * changes, partial-run formatting, insertion and deletion — across restarts
 * and consecutive saves. Provenance resolution order:
 *  1. `options.derived` (prior derived publication): canonical ordinals map
 *     to verified physical run segments (checksum + text pinned); sub-runs
 *     owned by one canonical ordinal after splits resolve here.
 *  2. Pristine identity mapping (first compile after import).
 * Ambiguous or drifted mappings refuse; provenance is never guessed.
 * The caller's model nodes are never mutated.
 */
export function compileMixedImageParagraphEdits(documentXml: string, node: ModelNode, previous: ModelNode,
  block: XmlNode, ctx: ImagePackageContext, options?: MixedImageCompileOptions): MixedImageEditResult {
  const binding = node.attrs?.wordImageRuns as WordImageParagraph | undefined
  const before = previous.attrs?.wordImageRuns as WordImageParagraph | undefined
  if (node.type !== 'paragraph' || previous.type !== 'paragraph' || !binding || !before ||
    !isWordImageParagraph(binding) || !isWordImageParagraph(before) ||
    binding.sourceBlock !== before.sourceBlock ||
    JSON.stringify(binding.runs.map(run => [run.runOrdinal, run.relationshipId, run.partName])) !==
    JSON.stringify(before.runs.map(run => [run.runOrdinal, run.relationshipId, run.partName]))) {
    throw new Error('Word image paragraph bindings cannot be reassigned')
  }
  const blockId = String(node.attrs?.blockId || '')
  if (!blockId || blockId !== previous.attrs?.blockId || node.attrs?.wordBlock !== previous.attrs?.wordBlock) {
    throw new Error('Word image paragraph identity changed')
  }
  const runs = paragraphRuns(block)
  const { segments: sourceSegs, priorBinding, priorAnchored } =
    sourceSegments(documentXml, block, runs, blockId, before, options)
  const anchoredBindings: Record<number, WordAnchoredRunImage> = {}
  const derived: WordImageParagraph = structuredClone(priorBinding)
  if (JSON.stringify(node) === JSON.stringify(previous)) {
    return { xml: documentXml, binding: derived, anchoredBindings,
      derived: derivedFromBlockXml(raw(documentXml, block), ctx.wordNamespace, node, derived,
        priorAnchored.length ? priorAnchored : collectAnchoredBindings(node)) }
  }
  // ── Align the accepted baseline model onto the verified source segments ──
  // Every previous-model segment must match one source segment in order
  // (canonical equality, kind, exact text). Source segments invisible to the
  // model (canonical empty-text runs) are skipped; anything else refuses.
  const prevSegs = modelSegments(previous.content)
  const sourceByCanonical = new Map<number, number>()
  sourceSegs.forEach((segment, index) => {
    if (segment.canonical !== null) sourceByCanonical.set(segment.canonical, index)
  })
  const aligned: Array<{ model: ModelSegment; source: number }> = []
  const alignedSources = new Set<number>()
  const invisible = (segment: SourceSegment) =>
    segment.canonical !== null && !segment.drawing && segmentText(runs, segment.start, segment.end) === ''
  {
    let cursor = 0
    for (const model of prevSegs) {
      let index = -1
      if (model.canonical !== null) {
        const found = sourceByCanonical.get(model.canonical)
        if (found === undefined || found < cursor) throw new Error('Derived Word image paragraph segment map is ambiguous')
        index = found
      } else {
        for (let candidate = cursor; candidate < sourceSegs.length; candidate++) {
          if (sourceSegs[candidate].canonical !== null) break
          if (!alignedSources.has(candidate)) { index = candidate; break }
        }
        if (index < 0) throw new Error('Derived Word image paragraph segment map is ambiguous')
      }
      for (let skipped = cursor; skipped < index; skipped++) {
        if (!invisible(sourceSegs[skipped]) || alignedSources.has(skipped)) {
          throw new Error('Derived Word image paragraph segment map is ambiguous')
        }
        alignedSources.add(skipped)
      }
      const source = sourceSegs[index]
      if ((model.kind === 'image') !== !!source.drawing) {
        throw new Error('Derived Word image paragraph segment map is ambiguous')
      }
      if (model.kind === 'text' && segmentNodeText(model) !== segmentText(runs, source.start, source.end)) {
        throw new Error('Word image paragraph baseline does not match its derived source map')
      }
      aligned.push({ model, source: index })
      alignedSources.add(index)
      cursor = index + 1
    }
    // Trailing source segments must all be invisible empties.
    for (let skipped = cursor; skipped < sourceSegs.length; skipped++) {
      if (!invisible(sourceSegs[skipped])) throw new Error('Derived Word image paragraph segment map is ambiguous')
      alignedSources.add(skipped)
    }
  }
  // ── Walk the edited model in source order and emit ranged replacements ──
  const replacements: XmlReplacement[] = []
  const consumed = new Set<number>()
  const prevByCanonical = new Map<number, ModelSegment>()
  const prevInsertedByAnchor = new Map<number, ModelSegment[]>()
  {
    let lastCanonical = -1
    for (const segment of prevSegs) {
      if (segment.canonical !== null) {
        prevByCanonical.set(segment.canonical, segment)
        lastCanonical = segment.canonical
      } else {
        const list = prevInsertedByAnchor.get(lastCanonical) || []
        list.push(segment)
        prevInsertedByAnchor.set(lastCanonical, list)
      }
    }
  }
  const nextSegs = modelSegments(node.content)
  let lastCanonical = -1
  let lastKey = -1 // ordering guard across canonical ordinals
  const baseRunFor = (source: SourceSegment, child: ModelNode): XmlNode | undefined => {
    const owned = runs.slice(source.start, source.end)
    const exact = owned.filter(run => textOf(run) === child.text)
    return exact.length === 1 ? exact[0] : owned[0]
  }
  const segmentRange = (source: SourceSegment): { start: number; end: number } => {
    if (source.start === source.end) {
      const at = source.start < runs.length ? runs[source.start].startIndex! : runs[runs.length - 1].endIndex! + 1
      return { start: at, end: at }
    }
    return { start: runs[source.start].startIndex!, end: runs[source.end - 1].endIndex! + 1 }
  }
  for (const segment of nextSegs) {
    if (segment.kind === 'image') {
      const ordinal = segment.canonical!
      if (ordinal <= lastKey) throw new Error('Word image runs cannot be reordered')
      lastKey = ordinal
      lastCanonical = ordinal
      const sourceIndex = sourceByCanonical.get(ordinal)
      if (sourceIndex === undefined) throw new Error('Word image run provenance changed')
      const source = sourceSegs[sourceIndex]
      if (!source.drawing || source.end !== source.start + 1) throw new Error('Word image run provenance changed')
      if (consumed.has(sourceIndex)) throw new Error('Word image runs cannot be duplicated')
      consumed.add(sourceIndex)
      const child = segment.nodes[0]
      const priorSegment = prevByCanonical.get(ordinal)
      const prior = priorSegment?.kind === 'image' ? priorSegment.nodes[0] : undefined
      if (!prior || prior.type !== child.type) throw new Error('Word image run provenance changed')
      if (JSON.stringify(child) === JSON.stringify(prior)) continue
      if (child.type === 'inlineImage') {
        const run = binding.runs.find(item => item.runOrdinal === ordinal)!
        const priorRun = priorBinding.runs.find(item => item.runOrdinal === ordinal)!
        if (source.drawing.parsed.anchored || source.drawing.parsed.relationshipId !== run.relationshipId) {
          throw new Error('Word image source relationship mismatch')
        }
        const verified = resolveImage(ctx, run.relationshipId)
        if (verified.part.name !== run.partName || verified.mediaType !== run.mediaType ||
          verified.checksum !== priorRun.checksum) {
          throw new Error('Word image binding does not match verified package bytes')
        }
        const width = child.attrs?.width, height = child.attrs?.height
        if (!isWordImageSize(width) || !isWordImageSize(height)) throw new Error('Unsupported Word image dimensions')
        const cx = pixelsToEmu(width), cy = pixelsToEmu(height)
        const alt = child.attrs?.alt == null ? null : String(child.attrs.alt)
        if (alt !== null && !ALT_TEXT_LIMIT.test(alt)) throw new Error('Unsupported Word image alt text')
        const checksum = replaceMedia(child.attrs?.src, prior.attrs?.src, run.mediaType, verified.part)
        const target = derived.runs.find(item => item.runOrdinal === ordinal)!
        if (checksum) target.checksum = checksum
        replacements.push(...drawingReplacements(documentXml, source.drawing.parsed, {
          ...(cx !== source.drawing.parsed.widthEmu || cy !== source.drawing.parsed.heightEmu ? { cx, cy } : {}),
          ...(alt !== (prior.attrs?.alt ?? null) ? { alt } : {})
        }))
        target.widthEmu = cx
        target.heightEmu = cy
        if (alt === null) delete target.alt
        else target.alt = alt
        continue
      }
      anchoredBindings[ordinal] = compileAnchoredRun(documentXml, child, prior, source.drawing.node,
        source.drawing.parsed, ctx, replacements,
        priorAnchored.find(item => item.runOrdinal === ordinal))
      continue
    }
    // Text segment.
    if (segment.canonical !== null) {
      const ordinal = segment.canonical
      if (ordinal < lastKey) throw new Error('Word text runs cannot be reordered')
      lastKey = ordinal
      lastCanonical = ordinal
      const sourceIndex = sourceByCanonical.get(ordinal)
      if (sourceIndex === undefined) throw new Error('Word text run provenance changed')
      const source = sourceSegs[sourceIndex]
      if (source.drawing) throw new Error('Word drawing runs cannot carry text edits')
      if (consumed.has(sourceIndex)) throw new Error('Word text run provenance changed')
      consumed.add(sourceIndex)
      const priorSegment = prevByCanonical.get(ordinal)
      if (!priorSegment) throw new Error('Word text run provenance changed')
      if (JSON.stringify(segment.nodes) === JSON.stringify(priorSegment.nodes)) continue
      const value = segment.nodes.filter(child => !!child.text)
        .map(child => renderTextRun(documentXml, child.text!, formatMarks(child.marks), baseRunFor(source, child))).join('')
      const range = segmentRange(source)
      replacements.push({ start: range.start, end: range.end, value })
      continue
    }
    // Inserted text (no provenance mark): match the derived inserted segment
    // at this anchor (same queue position) or render fresh at the boundary.
    const anchor = lastCanonical
    const queue = prevInsertedByAnchor.get(anchor) || []
    const priorSegment = queue.shift()
    const value = segment.nodes.filter(child => !!child.text)
      .map(child => renderTextRun(documentXml, child.text!, formatMarks(child.marks), undefined)).join('')
    if (priorSegment) {
      const sourceIndex = aligned.find(entry => entry.model === priorSegment)!.source
      consumed.add(sourceIndex)
      if (JSON.stringify(segment.nodes) === JSON.stringify(priorSegment.nodes)) continue
      const source = sourceSegs[sourceIndex]
      const range = segmentRange(source)
      replacements.push({ start: range.start, end: range.end, value })
      continue
    }
    if (!value) continue
    const anchorIndex = anchor === -1 ? undefined : sourceByCanonical.get(anchor)
    if (anchor !== -1 && anchorIndex === undefined) throw new Error('Word insertion anchor is unbound')
    const at = anchor === -1 ? runs[0].startIndex! : segmentRange(sourceSegs[anchorIndex!]).end
    replacements.push({ start: at, end: at, value })
  }
  // Unconsumed source segments are deletions; drawings may never be deleted.
  sourceSegs.forEach((source, index) => {
    if (consumed.has(index)) return
    // Invisible empty canonical runs stay in place untouched.
    if (alignedSources.has(index) && source.canonical !== null && !source.drawing &&
      segmentText(runs, source.start, source.end) === '') return
    if (source.drawing) throw new Error('Word drawings cannot be removed through text editing')
    const range = segmentRange(source)
    replacements.push({ start: range.start, end: range.end, value: '' })
  })
  const xml = applyReplacements(documentXml, replacements)
  const delta = xml.length - documentXml.length
  const blockXml = xml.slice(block.startIndex!, block.endIndex! + 1 + delta)
  const anchored = sourceSegs.filter(source => source.drawing?.parsed.anchored).map(source => {
    const ordinal = source.canonical!
    const updated = anchoredBindings[ordinal]
    if (updated) return updated
    const existing = priorAnchored.find(item => item.runOrdinal === ordinal) ??
      (previous.content || []).find(child => child.type === 'anchoredImage' && child.attrs?.runOrdinal === ordinal)
        ?.attrs?.wordAnchorRun as WordAnchoredRunImage | undefined
    if (!existing) throw new Error('Word anchored image binding missing')
    return existing
  })
  const derivedPublication = derivedFromBlockXml(blockXml, ctx.wordNamespace, node, derived, anchored)
  derived.sourceRunCount = derivedPublication.binding.sourceRunCount
  if (!isWordImageParagraph(derived)) throw new Error('Word image paragraph binding budget exceeded')
  return { xml, binding: derived, anchoredBindings, derived: derivedPublication }
}
