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
 * XML are never touched by text edits.
 *
 * Structural DRAWING edits are opt-in (`options.structuralDrawings`), and
 * only for INLINE drawings: inserting a new inline drawing (verified scoped
 * media bytes, fresh collision-checked part + relationship, binding recorded
 * in `derived.insertedRuns`), deleting a captured inline drawing and
 * reordering captured inline drawings. When a structural change is present
 * the paragraph's run sequence is rebuilt in model order (one ranged
 * replacement over the captured run range, `w:pPr` and every non-run sibling
 * preserved); otherwise the minimal ranged-edit path is used unchanged.
 * Anchored drawings refuse structural edits (their geometry, not their run
 * position, is their layout), inserted drawings keep positional identity and
 * their media may only be replaced with verified same-type bytes. Without
 * the option, deleting/reordering refuses exactly as before and inserting
 * refuses. Structural edits (split/inserted/deleted runs) shift the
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
 * position offsets/alignments, and the opt-in structural extras: authored
 * tight/through wrap polygons and the bounded glow/outerShadow effect subset
 * (standalone anchored drawings only; captured polygon XML is re-emitted
 * only on a byte-exact proof, unknown effect XML is preserved and refuses).
 * Unrelated XML (docPr ids, graphic frame properties) is retained
 * byte-for-byte. New shape semantics (non-rect geometry, rotation) refuse.
 *
 * Safety:
 * - External/linked drawings and remote sources refuse at import and edit.
 * - Media replacement is same-type, signature-verified and checksum-bound.
 * - Caller model nodes are never mutated; derived bindings are returned
 *   separately for the publication sidecar.
 */
import { createHash, randomUUID } from 'crypto'
import { attribute, children, name, raw, escapeXml, assertXmlText, parseXml, namespace, type XmlNode } from './xml'
import {
  emuToPixels, pixelsToEmu, isWordImageSize, isWordImageParagraph, isWordAnchorEdit,
  wordAnchorSafeWraps, wordWrapTexts, WORD_RUN_MARK, isWordRunMark, isWordMixedParagraphPublication,
  MAX_EFFECT_EXTENT_EMU,
  type WordWrapText,
  type WordImageParagraph, type WordImageRunBinding, type WordMixedRunSegment, type WordMixedParagraphPublication,
  type WordAnchoredRunImage, type WordAnchoredImage, type WordAnchorEdit, type ImageMediaType,
  type WordInsertedRunBinding
} from '../../shared/ooxml-complex-content'
import {
  isWordAuthoredPolygonWrap, isWordDrawingEffects, isWordAnchoredStructuralEdit,
  MAX_EFFECT_ALPHA, MAX_EFFECT_DIRECTION,
  type WordAnchoredStructuralEdit, type WordAuthoredPolygonWrap, type WordDrawingEffects,
  type WordEffectColor, type WordWrapPolygonAuthored
} from '../../shared/ooxml-anchored-drawings'
import {
  parseDrawing, resolveImage, dataUrl, verifyImageBytes, renderNewInlineDrawingRun,
  assertExclusiveMediaPart, nsName, DRAWING_ML,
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
  // A captured effectLst in the bounded subset is modeled (editable); unknown
  // effect XML stays unmodeled and refuses effect edits at compile.
  const effectsModel = parsed.effectList ? parseEffectList(parsed.effectList) : null
  return { type: 'anchoredImage', attrs: {
    runOrdinal: ordinal, src: dataUrl(data, mediaType), alt: parsed.alt ?? null, ...size,
    wrap: parsed.wrap, behindDoc: parsed.behindDoc,
    ...(parsed.geometry ? { wordAnchorGeometry: structuredClone(parsed.geometry),
      wrapText: parsed.geometry.wrapText ?? null, distance: parsed.geometry.distance ?? null,
      effectExtent: parsed.geometry.effectExtent ?? null } : {}),
    ...(effectsModel ? { wordEffects: effectsModel } : {}),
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

interface PositionValue { align?: string; offsetEmu?: number; relativeFrom?: string }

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
function replaceMedia(src: unknown, previousSrc: unknown, mediaType: ImageMediaType,
  part: { data: Buffer }, assertExclusive?: () => void): string | null {
  if (src === previousSrc) return null
  const match = String(src || '').match(/^data:(image\/(?:png|jpeg|gif|webp));base64,([a-zA-Z0-9+/=]+)$/)
  if (!match) throw new Error('Word images must be verified embedded data bytes')
  if (match[1] !== mediaType) throw new Error('Word image media type changes require a new image')
  const bytes = Buffer.from(match[2], 'base64')
  verifyImageBytes(bytes, mediaType)
  assertExclusive?.()
  part.data = bytes
  return digest(bytes)
}

/** Raw ranged replacements for bounded drawing edits; nothing else is touched. */
function drawingReplacements(documentXml: string, drawing: ParsedDrawing, change: {
  cx?: number; cy?: number; alt?: string | null; anchor?: WordAnchorEdit
}): XmlReplacement[] {
  const replacements: XmlReplacement[] = []
  const openTag = (node: XmlNode): string => {
    const xml = raw(documentXml, node)
    let quote: string | null = null
    for (let index = 1; index < xml.length; index++) {
      const char = xml[index]
      if (quote) { if (char === quote) quote = null }
      else if (char === '"' || char === "'") quote = char
      else if (char === '>') return xml.slice(0, index + 1)
    }
    throw new Error('Word drawing opening tag range unavailable')
  }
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
    const wrapElement = drawing.wrapElement
    const wrapLocal = wrapElement && 'name' in wrapElement ? wrapElement.name.split(':').pop()! : undefined
    const wrapModeEdit = anchor.wrap !== undefined && anchor.wrap !== drawing.wrap
    const wrapTextEdit = anchor.wrapText !== undefined && anchor.wrapText !== (drawing.geometry?.wrapText ?? 'bothSides')
    if (wrapModeEdit || wrapTextEdit) {
      if (!wrapElement || !('name' in wrapElement)) throw new Error('Word anchor wrap element missing')
      if (wrapModeEdit && !(wordAnchorSafeWraps as readonly string[]).includes(drawing.wrap)) {
        throw new Error('Word polygon wrap modes are read-only')
      }
      // Polygon wraps carry their outline; wrapNone/wrapTopAndBottom carry no
      // side selection at all.
      if (wrapTextEdit && wrapLocal !== 'wrapSquare') {
        throw new Error(wrapLocal === 'wrapTight' || wrapLocal === 'wrapThrough'
          ? 'Word polygon wrap modes are read-only' : 'Word wrap text requires a wrap square mode')
      }
      const prefix = wrapElement.name.includes(':') ? wrapElement.name.split(':')[0] + ':' : ''
      const target = anchor.wrap ?? drawing.wrap
      if (target !== 'square') {
        const value = target === 'none' ? `<${prefix}wrapNone/>` : `<${prefix}wrapTopAndBottom/>`
        replacements.push({ start: wrapElement.startIndex!, end: wrapElement.endIndex! + 1, value })
      } else {
        const captured = 'attribs' in wrapElement ? wrapElement.attribs.wrapText : undefined
        const wrapText = escapeXml(anchor.wrapText ?? captured ?? 'bothSides')
        if (drawing.wrap === 'square' && !wrapModeEdit) {
          // In-place attribute edit keeps any unmodeled wrap attributes.
          const opening = openTag(wrapElement)
          const updated = / wrapText="[^"]*"/.test(opening)
            ? opening.replace(/ wrapText="[^"]*"/, ` wrapText="${wrapText}"`)
            : opening.replace(/\s*\/?>$/, tail => ` wrapText="${wrapText}"${tail}`)
          replacements.push({ start: wrapElement.startIndex!, end: wrapElement.startIndex! + opening.length, value: updated })
        } else {
          replacements.push({ start: wrapElement.startIndex!, end: wrapElement.endIndex! + 1,
            value: `<${prefix}wrapSquare wrapText="${wrapText}"/>` })
        }
      }
    }
    const anchorAttributes: string[] = []
    if (anchor.behindDoc !== undefined && anchor.behindDoc !== drawing.behindDoc) {
      anchorAttributes.push(` behindDoc="${anchor.behindDoc ? '1' : '0'}"`)
    }
    if (anchor.distance) {
      const known = drawing.geometry?.distance
      const merged = { ...(known ?? {}), ...anchor.distance }
      if (!(['top', 'bottom', 'left', 'right'] as const).every(side => merged[side] !== undefined)) {
        throw new Error('Word wrap distance edits require the complete captured distances')
      }
      for (const [side, attribute] of [['top', 'distT'], ['bottom', 'distB'],
        ['left', 'distL'], ['right', 'distR']] as const) {
        anchorAttributes.push(` ${attribute}="${merged[side]}"`)
      }
    }
    if (anchorAttributes.length) {
      let updated = openTag(drawing.anchor)
      for (const attribute of anchorAttributes) {
        const name = attribute.trim().split('=')[0]
        const pattern = new RegExp(` ${name}="[^"]*"`)
        updated = pattern.test(updated) ? updated.replace(pattern, attribute)
          : updated.replace(/\s*\/?>$/, tail => `${attribute}${tail}`)
      }
      replacements.push({ start: drawing.anchor.startIndex!, end: drawing.anchor.startIndex! + openTag(drawing.anchor).length,
        value: updated })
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
      let opening = openTag(element)
      if (edit.relativeFrom !== undefined) {
        const positions = elements(drawing.anchor).filter(node => {
          const info = nsName(node)
          return info.local === axis && info.uri === nsName(element).uri
        })
        if (positions.length !== 1) throw new Error('Word anchor position reference is ambiguous')
        const simplePos = 'attribs' in drawing.anchor ? drawing.anchor.attribs.simplePos : undefined
        if (simplePos !== undefined && !['0', 'false', 'off'].includes(simplePos)) {
          throw new Error('Word simple-position anchors do not support reference edits')
        }
        // Preserve the captured opening tag, including quote style and extension
        // attributes. Only the explicitly authored reference is replaced.
        let references = 0
        opening = opening.replace(/(\s+)([^\s=/>]+)(\s*=\s*)(["'])([\s\S]*?)\4/g,
          (match, space, key, equals, quote) => {
            if (key !== 'relativeFrom') return match
            references++
            return `${space}${key}${equals}${quote}${edit.relativeFrom}${quote}`
          })
        if (references > 1) throw new Error('Word anchor position reference is ambiguous')
        if (!references && 'attribs' in element && element.attribs.relativeFrom !== undefined) {
          throw new Error('Word anchor reference range unavailable')
        } else if (!references) {
          opening = opening.replace(/>$/, ` relativeFrom="${edit.relativeFrom}">`)
        }
      }
      replacements.push({ start: element.startIndex!, end: element.endIndex! + 1,
        value: `${opening}${inner}</${element.name}>` })
    }
    if (anchor.effectExtent) {
      const known = drawing.geometry?.effectExtent
      const merged = { ...(known ?? {}), ...anchor.effectExtent }
      if (!(['left', 'top', 'right', 'bottom'] as const).every(side => merged[side] !== undefined)) {
        throw new Error('Word effect extent edits require the complete captured extents')
      }
      const anchorName = 'name' in drawing.anchor ? drawing.anchor.name : ''
      const prefix = anchorName.includes(':') ? anchorName.split(':')[0] + ':' : ''
      const value = `<${prefix}effectExtent l="${merged.left}" t="${merged.top}" r="${merged.right}" b="${merged.bottom}"/>`
      if (drawing.effectExtent) {
        replacements.push({ start: drawing.effectExtent.startIndex!, end: drawing.effectExtent.endIndex! + 1, value })
      } else if (drawing.extent) {
        // CT_Anchor/CT_Inline order: extent, effectExtent, wrap/docPr.
        const at = drawing.extent.endIndex! + 1
        replacements.push({ start: at, end: at, value })
      } else {
        throw new Error('Word effect extent element is missing')
      }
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

// ── Bounded anchored structural extras (authored wrap polygon, effects) ────

const POLYGON_WRAPS = ['tight', 'through'] as const

/** Raw element tag name (prefix included), unlike the w:-aware `name()`. */
const tagName = (node: XmlNode): string => ('name' in node ? node.name : '') as string

/** Canonical rendering of a bounded wrap polygon (authored, or captured with
 *  a byte-exact proof against the source before it is ever re-emitted). */
export function renderWrapPolygonXml(prefix: string, polygon: WordWrapPolygonAuthored): string {
  const [start, ...rest] = polygon.points
  return `<${prefix}wrapPolygon edited="0">` +
    `<${prefix}start x="${start.x}" y="${start.y}"/>` +
    rest.map(point => `<${prefix}lineTo x="${point.x}" y="${point.y}"/>`).join('') +
    `</${prefix}wrapPolygon>`
}

const effectColorXml = (prefix: string, color: WordEffectColor): string =>
  color.alpha !== undefined
    ? `<${prefix}srgbClr val="${color.hex}"><${prefix}alpha val="${color.alpha}"/></${prefix}srgbClr>`
    : `<${prefix}srgbClr val="${color.hex}"/>`

/** Canonical rendering of the bounded effect subset (EG_Effects order: glow
 *  before outerShdw). */
export function renderEffectListXml(prefix: string, effects: WordDrawingEffects): string {
  const glow = effects.glow
    ? `<${prefix}glow rad="${effects.glow.radiusEmu}">${effectColorXml(prefix, effects.glow.color)}</${prefix}glow>`
    : ''
  const shadow = effects.outerShadow
    ? `<${prefix}outerShdw blurRad="${effects.outerShadow.blurRadiusEmu}" ` +
      `dist="${effects.outerShadow.distanceEmu}" dir="${effects.outerShadow.direction}" ` +
      `rotWithShape="0">${effectColorXml(prefix, effects.outerShadow.color)}</${prefix}outerShdw>`
    : ''
  return `<${prefix}effectLst>${glow}${shadow}</${prefix}effectLst>`
}

/** Parse one bounded `a:srgbClr` effect color (optional `a:alpha`); null when
 *  the node is anything else. */
function parseEffectColor(node: XmlNode): WordEffectColor | null {
  if (!('name' in node) || !('attribs' in node)) return null
  const info = nsName(node)
  if (info.local !== 'srgbClr' || !DRAWING_ML.has(info.uri)) return null
  const keys = Object.keys(node.attribs)
  if (keys.length !== 1 || keys[0] !== 'val' || !/^[0-9a-fA-F]{6}$/.test(node.attribs.val)) return null
  const kids = elements(node)
  if (kids.length === 0) return { hex: node.attribs.val }
  if (kids.length !== 1) return null
  const alpha = kids[0]
  if (!('name' in alpha) || !('attribs' in alpha)) return null
  const alphaInfo = nsName(alpha)
  if (alphaInfo.local !== 'alpha' || !DRAWING_ML.has(alphaInfo.uri)) return null
  const alphaKeys = Object.keys(alpha.attribs)
  if (alphaKeys.length !== 1 || alphaKeys[0] !== 'val') return null
  const amount = Number(alpha.attribs.val)
  if (!Number.isInteger(amount) || amount < 0 || amount > MAX_EFFECT_ALPHA) return null
  return { hex: node.attribs.val, alpha: amount }
}

/** Parse the bounded effect subset of one `a:effectLst`; null for anything
 *  else (unknown effect XML is preserved, never parsed loosely). */
function parseEffectList(effectLst: XmlNode): WordDrawingEffects | null {
  if (!('name' in effectLst)) return null
  const kids = elements(effectLst)
  if (!kids.length || kids.length > 2) return null
  const effects: WordDrawingEffects = { version: 1 }
  for (const kid of kids) {
    if (!('name' in kid) || !('attribs' in kid)) return null
    const info = nsName(kid)
    if (!DRAWING_ML.has(info.uri)) return null
    const keys = Object.keys(kid.attribs)
    if (info.local === 'glow' && !effects.glow) {
      const colorKids = elements(kid)
      if (keys.length !== 1 || keys[0] !== 'rad' || colorKids.length !== 1) return null
      const radius = Number(kid.attribs.rad)
      if (!Number.isInteger(radius) || radius < 0 || radius > MAX_EFFECT_EXTENT_EMU) return null
      const color = parseEffectColor(colorKids[0])
      if (!color) return null
      effects.glow = { color, radiusEmu: radius }
      continue
    }
    if (info.local === 'outerShdw' && !effects.outerShadow) {
      const colorKids = elements(kid)
      if (keys.length !== 4 || !['blurRad', 'dist', 'dir', 'rotWithShape'].every(key => keys.includes(key)) ||
        kid.attribs.rotWithShape !== '0' || colorKids.length !== 1) return null
      const blurRadius = Number(kid.attribs.blurRad)
      const distance = Number(kid.attribs.dist)
      const direction = Number(kid.attribs.dir)
      if (!Number.isInteger(blurRadius) || blurRadius < 0 || blurRadius > MAX_EFFECT_EXTENT_EMU ||
        !Number.isInteger(distance) || distance < 0 || distance > MAX_EFFECT_EXTENT_EMU ||
        !Number.isInteger(direction) || direction < 0 || direction > MAX_EFFECT_DIRECTION) return null
      const color = parseEffectColor(colorKids[0])
      if (!color) return null
      effects.outerShadow = { color, blurRadiusEmu: blurRadius, distanceEmu: distance, direction }
      continue
    }
    return null
  }
  return isWordDrawingEffects(effects) ? effects : null
}

/** Unknown visual effects are source-preserved, never silently omitted in print. */
export function assertBodyDrawingEffectsPreview(root: XmlNode): void {
  const visit = (node: XmlNode) => {
    const info = nsName(node)
    if (DRAWING_ML.has(info.uri) && ((info.local === 'effectRef' && attribute(node, 'idx') !== '0') ||
        (info.local === 'blip' && elements(node).some(child => nsName(child).local !== 'extLst')))) {
      throw new Error('Unmodeled drawing effects are preserved; preview refuses')
    }
    if (DRAWING_ML.has(info.uri) && ['effectLst', 'effectDag'].includes(info.local) && elements(node).length) {
      let anchored = false
      for (let parent = node.parent as XmlNode | null; parent; parent = parent.parent as XmlNode | null) {
        const owner = nsName(parent)
        if (owner.local === 'anchor' && /wordprocessingDrawing$/.test(owner.uri)) anchored = true
      }
      if (!anchored || info.local !== 'effectLst' || !parseEffectList(node)) throw new Error('Unmodeled drawing effects are preserved; preview refuses')
    }
    children(node).forEach(visit)
  }
  visit(root)
}

/** Element name prefix (without colon); null when unprefixed. */
const drawingPrefix = (node: XmlNode): string | null => {
  const tag = tagName(node)
  return tag.includes(':') ? tag.split(':')[0] : null
}

/**
 * Prefix in scope bound to the DrawingML main namespace (typically `a`). The
 * picture `pic:spPr` prefix must NOT be reused for `a:effectLst` children.
 */
const drawingMlPrefix = (node: XmlNode): string | null => {
  let current: XmlNode | null = node
  while (current) {
    if ('attribs' in current) {
      for (const [key, value] of Object.entries(current.attribs)) {
        if (key.startsWith('xmlns:') && DRAWING_ML.has(value) &&
          DRAWING_ML.has(namespace(node, key.slice(6)) ?? '')) return key.slice(6)
      }
    }
    current = current.parent as XmlNode | null
  }
  return null
}

/** Known `pic:spPr` children (CT_ShapeProperties), in schema order. */
const SPPR_CHILDREN = ['xfrm', 'custGeom', 'prstGeom', 'noFill', 'solidFill', 'gradFill', 'blipFill',
  'pattFill', 'grpFill', 'ln', 'effectLst', 'effectDag', 'scene3d', 'sp3d', 'extLst']
/** CT_ShapeProperties children that FOLLOW effectLst. */
const SPPR_AFTER_EFFECTS = new Set(['effectDag', 'scene3d', 'sp3d', 'extLst'])

/** Bounded effects replacement/insertion inside `pic:spPr`. */
function effectsReplacements(documentXml: string, drawing: ParsedDrawing,
  target: WordDrawingEffects | null): XmlReplacement[] {
  const spPr = drawing.shapeProperties
  if (!spPr || !('name' in spPr)) throw new Error('Word drawing shape properties are missing')
  const existing = drawing.effectList
  if (existing) {
    // Only the bounded subset may be rewritten; unknown effect XML refuses.
    const parsed = parseEffectList(existing)
    const prefix = drawingPrefix(existing)
    const tag = prefix === null ? '' : prefix + ':'
    const rendered = parsed ? renderEffectListXml(tag, parsed) : null
    if (!rendered || rendered !== raw(documentXml, existing)) {
      throw new Error('Word drawing has unsupported effect XML; preserved effects refuse edits')
    }
    const value = target === null ? '' : renderEffectListXml(tag, target)
    return value === raw(documentXml, existing) ? []
      : [{ start: existing.startIndex!, end: existing.endIndex! + 1, value }]
  }
  if (target === null) return []
  // Insertion: every existing child must be a known CT_ShapeProperties
  // member; effectLst goes after ln and before effectDag/scene3d/sp3d/extLst.
  const kids = elements(spPr)
  if (kids.some(child => !DRAWING_ML.has(nsName(child).uri) || !SPPR_CHILDREN.includes(nsName(child).local))) {
    throw new Error('Word drawing shape properties contain unsupported content')
  }
  const prefix = drawingMlPrefix(spPr)
  if (prefix === null) throw new Error('Word drawing shape properties prefix is unavailable')
  const value = renderEffectListXml(prefix + ':', target)
  const after = kids.find(child => SPPR_AFTER_EFFECTS.has(nsName(child).local))
  if (after) return [{ start: after.startIndex!, end: after.startIndex!, value }]
  const spPrXml = raw(documentXml, spPr)
  if (spPrXml.endsWith('/>')) {
    return [{ start: spPr.startIndex!, end: spPr.endIndex! + 1,
      value: spPrXml.slice(0, -2) + `>${value}</${tagName(spPr)}>` }]
  }
  const closing = `</${tagName(spPr)}>`
  if (!spPrXml.endsWith(closing)) throw new Error('Word drawing shape properties range unavailable')
  return [{ start: spPr.endIndex! + 1 - closing.length, end: spPr.endIndex! + 1 - closing.length, value }]
}

/**
 * Compile the bounded structural extras (authored wrap polygon, bounded
 * effects) for one anchored drawing. Captured polygons are re-emitted only
 * when the canonical rendering matches the source bytes exactly (never
 * invented or normalized); unknown effect XML refuses.
 */
export function compileAnchoredStructuralExtras(documentXml: string, drawing: ParsedDrawing,
  edit: WordAnchoredStructuralEdit): XmlReplacement[] {
  if (!isWordAnchoredStructuralEdit(edit)) throw new Error('Unsupported Word anchored structural edit')
  const replacements: XmlReplacement[] = []
  const hasWrapEdit = edit.wrap !== undefined || edit.wrapText !== undefined || edit.polygon !== undefined
  if (hasWrapEdit) {
    const wrapElement = drawing.wrapElement
    if (!wrapElement || !('name' in wrapElement)) throw new Error('Word anchor wrap element missing')
    const prefix = wrapElement.name.includes(':') ? wrapElement.name.split(':')[0] + ':' : ''
    const target = edit.wrap ?? drawing.wrap
    const wrapText = escapeXml(edit.wrapText ??
      ('attribs' in wrapElement ? wrapElement.attribs.wrapText : undefined) ?? 'bothSides')
    let value: string
    if (target === 'tight' || target === 'through') {
      const tag = target === 'tight' ? 'wrapTight' : 'wrapThrough'
      let polygonXml: string
      if (edit.polygon) {
        // Authored polygon: validated by the contract; rendered canonically.
        polygonXml = renderWrapPolygonXml(prefix, edit.polygon)
      } else {
        // Captured polygon reuse (e.g. wrapText-only edit): byte-exact proof.
        const captured = drawing.geometry?.polygon
        if (edit.polygon === null || !captured || !drawing.wrapPolygon) {
          throw new Error('Word tight/through wraps require an authored polygon')
        }
        polygonXml = renderWrapPolygonXml(prefix, captured)
        if (polygonXml !== raw(documentXml, drawing.wrapPolygon)) {
          throw new Error('Word wrap polygon cannot be normalized; provide an authored polygon')
        }
      }
      value = `<${prefix}${tag} wrapText="${wrapText}">${polygonXml}</${prefix}${tag}>`
    } else if (target === 'none') {
      value = `<${prefix}wrapNone/>`
    } else if (target === 'topAndBottom') {
      value = `<${prefix}wrapTopAndBottom/>`
    } else {
      value = `<${prefix}wrapSquare wrapText="${wrapText}"/>`
    }
    if (value !== raw(documentXml, wrapElement)) {
      replacements.push({ start: wrapElement.startIndex!, end: wrapElement.endIndex! + 1, value })
    }
  }
  if (edit.effects !== undefined) replacements.push(...effectsReplacements(documentXml, drawing, edit.effects))
  return replacements
}

/**
 * Derive the bounded structural extras from the authored `wordWrapPolygon` /
 * `wordEffects` node attrs (null = cleared). Returns null when neither
 * changed. Refuses polygon wraps without an authored polygon and invalid
 * payloads; captured polygon wrap downgrades and wrapText-only polygon edits
 * are expressed through the extras contract.
 */
function structuralExtrasOf(child: ModelNode, prior: ModelNode): WordAnchoredStructuralEdit | null {
  const poly = child.attrs?.wordWrapPolygon
  const polyChanged = JSON.stringify(poly ?? null) !== JSON.stringify(prior.attrs?.wordWrapPolygon ?? null)
  const fx = child.attrs?.wordEffects
  const fxChanged = JSON.stringify(fx ?? null) !== JSON.stringify(prior.attrs?.wordEffects ?? null)
  if (polyChanged && poly != null && !isWordAuthoredPolygonWrap(poly)) {
    throw new Error('Invalid Word authored polygon wrap')
  }
  if (fxChanged && fx != null && !isWordDrawingEffects(fx)) throw new Error('Invalid Word drawing effects')
  const priorPoly = prior.attrs?.wordWrapPolygon as WordAuthoredPolygonWrap | null | undefined
  const authored = polyChanged && poly ? (poly as WordAuthoredPolygonWrap) : null
  const priorWrap = String(priorPoly?.wrap || prior.attrs?.wrap || 'square')
  const nextWrap = authored ? authored.wrap
    : String((poly as WordAuthoredPolygonWrap | null | undefined)?.wrap ?? child.attrs?.wrap ?? priorWrap)
  if (!polyChanged && !fxChanged) {
    if ((POLYGON_WRAPS as readonly string[]).includes(priorWrap) &&
      !(POLYGON_WRAPS as readonly string[]).includes(nextWrap)) {
      // Polygon wrap downgraded to a polygon-free mode: the whole wrap
      // element is replaced and the polygon dropped. Coherent only when the
      // prior polygon is fully known — authored (`wordWrapPolygon`) or
      // captured inside the bounded subset (`wordAnchorGeometry.polygon`).
      const knownPolygon = (prior.attrs?.wordWrapPolygon as WordAuthoredPolygonWrap | undefined)?.polygon ??
        (prior.attrs?.wordAnchorGeometry as { polygon?: unknown } | undefined)?.polygon
      if (!knownPolygon) throw new Error('Word polygon wrap modes are read-only')
      const edit: WordAnchoredStructuralEdit = { version: 1,
        wrap: nextWrap as WordAnchoredStructuralEdit['wrap'], polygon: null }
      if (!isWordAnchoredStructuralEdit(edit)) throw new Error('Unsupported Word anchored structural edit')
      return edit
    }
    const wrapTextChanged = (child.attrs?.wrapText ?? undefined) !== (prior.attrs?.wrapText ?? undefined)
    if (wrapTextChanged && (POLYGON_WRAPS as readonly string[]).includes(nextWrap)) {
      // wrapText-only edit on a captured polygon wrap: the captured polygon
      // is re-emitted byte-for-byte at compile (proof in the extras compile).
      // Coherent only when the prior polygon is fully known.
      const knownPolygon = (prior.attrs?.wordWrapPolygon as WordAuthoredPolygonWrap | undefined)?.polygon ??
        (prior.attrs?.wordAnchorGeometry as { polygon?: unknown } | undefined)?.polygon
      if (!knownPolygon) throw new Error('Word polygon wrap modes are read-only')
      // `wrap` stays unset so the captured polygon reuse path is taken.
      const edit: WordAnchoredStructuralEdit = { version: 1,
        wrapText: child.attrs?.wrapText as WordAnchoredStructuralEdit['wrapText'] }
      if (!isWordAnchoredStructuralEdit(edit)) throw new Error('Unsupported Word anchored structural edit')
      return edit
    }
    return null
  }
  if ((POLYGON_WRAPS as readonly string[]).includes(nextWrap) && nextWrap !== priorWrap && !authored) {
    throw new Error('Word tight/through wraps require an authored polygon')
  }
  const edit: WordAnchoredStructuralEdit = { version: 1 }
  // The wrap element is only touched when the authored polygon attr changed;
  // an unchanged polygon wrap (authored or captured) keeps its bytes.
  if (polyChanged) {
    edit.wrap = (authored ? authored.wrap : nextWrap) as WordAnchoredStructuralEdit['wrap']
    const wrapText = authored ? authored.wrapText
      : (child.attrs?.wrapText as WordAnchoredStructuralEdit['wrapText'] | undefined)
    if (wrapText) edit.wrapText = wrapText
    edit.polygon = authored ? structuredClone(authored.polygon) : null
  }
  if (fxChanged) edit.effects = fx ? structuredClone(fx as WordDrawingEffects) : null
  if (!isWordAnchoredStructuralEdit(edit)) throw new Error('Unsupported Word anchored structural edit')
  return edit
}

/**
 * Child node with polygon-managed attrs masked out of the base anchor diff.
 * `wrap`/`wrapText` are reset to the values the base diff already trusts (the
 * captured ones) so only the extras compile owns the wrap element.
 */
function maskStructuralAttrs(child: ModelNode, prior: ModelNode, drawing: ParsedDrawing): ModelNode {
  return { ...child, attrs: { ...child.attrs,
    wrap: prior.attrs?.wrap,
    wrapText: drawing.geometry?.wrapText ?? 'bothSides' } }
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
  if (JSON.stringify(child.attrs?.wordAnchorGeometry ?? null) !== JSON.stringify(prior.attrs?.wordAnchorGeometry ?? null)) {
    throw new Error('Captured Word anchor geometry is read-only; use bounded authored geometry edits')
  }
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
  // Bounded polygon-free geometry: wrap side selection, wrap distances and
  // effect extents. Only applied when the caller's schema carries the attrs;
  // the captured geometry is the byte truth they are diffed against.
  if (child.attrs?.wrapText != null) {
    const wrapText = String(child.attrs.wrapText)
    if (!(wordWrapTexts as readonly string[]).includes(wrapText)) throw new Error('Unsupported Word wrap text selection')
    if (wrapText !== (drawing.geometry?.wrapText ?? 'bothSides')) edit.wrapText = wrapText as WordWrapText
  }
  for (const key of ['distance', 'effectExtent'] as const) {
    const next = child.attrs?.[key]
    if (next == null) continue
    if (typeof next !== 'object' || Array.isArray(next)) throw new Error(`Unsupported Word anchor ${key} edit`)
    const record = next as Record<string, unknown>
    const captured = drawing.geometry?.[key] as Record<string, unknown> | undefined
    // Partial records are allowed; the compile merges them over the captured
    // values and refuses when the untouched sides were never captured.
    if (Object.entries(record).some(([side, value]) => value !== captured?.[side])) edit[key] = record as never
  }
  for (const axis of ['positionH', 'positionV'] as const) {
    const nextPos = child.attrs?.[axis] as PositionValue | undefined
    if (JSON.stringify(nextPos ?? null) !== JSON.stringify(prior.attrs?.[axis] ?? null)) {
      if (!nextPos || (nextPos.align === undefined) === (nextPos.offsetEmu === undefined)) {
        throw new Error('Word anchor position edits require exactly one of align or offsetEmu')
      }
      const value = {
        ...(nextPos.align !== undefined ? { align: nextPos.align } : { offsetEmu: nextPos.offsetEmu! }),
        ...(nextPos.relativeFrom !== undefined ? { relativeFrom: nextPos.relativeFrom } : {})
      }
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
  replacements: XmlReplacement[], priorBinding?: WordAnchoredRunImage,
  structural = true): WordAnchoredRunImage {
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
  const checksum = replaceMedia(child.attrs?.src, prior.attrs?.src, now.mediaType, verified.part,
    () => assertExclusiveMediaPart(ctx, now.partName, now.relationshipId))
  if (checksum) derived.checksum = checksum
  const extras = structuralExtrasOf(child, prior)
  if (extras && !structural) {
    // Mixed paragraphs keep the run-level XML layout they captured; polygon
    // and effect edits need the standalone anchored block compile.
    throw new Error('Word polygon/effect edits are only supported on standalone anchored drawings')
  }
  const { edit, cx, cy, alt } = anchorEditDiff(extras ? maskStructuralAttrs(child, prior, drawing) : child,
    prior, drawing)
  replacements.push(...drawingReplacements(documentXml, drawing, {
    ...(edit.widthEmu !== undefined ? { cx, cy } : {}),
    ...(edit.alt !== undefined ? { alt: edit.alt } : {}),
    anchor: edit
  }))
  if (extras) replacements.push(...compileAnchoredStructuralExtras(documentXml, drawing, extras))
  Object.assign(derived, { widthEmu: cx, heightEmu: cy,
    wrap: (extras?.wrap ?? edit.wrap ?? drawing.wrap) as WordAnchoredRunImage['wrap'],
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
  const runBinding = compileAnchoredRun(documentXml, child, prior, drawingNode, drawing, ctx, replacements,
    undefined, true)
  Object.assign(derived, { widthEmu: runBinding.widthEmu, heightEmu: runBinding.heightEmu,
    wrap: runBinding.wrap, behindDoc: runBinding.behindDoc, checksum: runBinding.checksum })
  if (runBinding.alt === undefined) delete derived.alt
  else derived.alt = runBinding.alt
  return { xml: applyReplacements(documentXml, replacements), binding: derived, runBinding }
}

/**
 * Apply bounded edits to a previously INSERTED anchored drawing: the model
 * node carries no source binding; identity is the derived publication's
 * recorded run binding, verified against the package bytes. Structural
 * extras (authored polygon wrap, bounded effects) are supported.
 */
export function compileUnboundAnchoredRun(documentXml: string, child: ModelNode, prior: ModelNode,
  drawing: ParsedDrawing, ctx: ImagePackageContext, replacements: XmlReplacement[],
  recorded: WordAnchoredRunImage): WordAnchoredRunImage {
  if (!drawing.anchored || !drawing.relationshipId ||
    drawing.relationshipId !== recorded.relationshipId) {
    throw new Error('Word anchored image bindings cannot be reassigned')
  }
  const verified = resolveImage(ctx, recorded.relationshipId)
  if (verified.part.name !== recorded.partName || verified.mediaType !== recorded.mediaType ||
    verified.checksum !== recorded.checksum) {
    throw new Error('Word image binding does not match verified package bytes')
  }
  const extras = structuralExtrasOf(child, prior)
  const { edit, cx, cy, alt } = anchorEditDiff(extras ? maskStructuralAttrs(child, prior, drawing) : child,
    prior, drawing)
  replacements.push(...drawingReplacements(documentXml, drawing, {
    ...(edit.widthEmu !== undefined ? { cx, cy } : {}),
    ...(edit.alt !== undefined ? { alt: edit.alt } : {}),
    anchor: edit
  }))
  if (extras) replacements.push(...compileAnchoredStructuralExtras(documentXml, drawing, extras))
  const derived: WordAnchoredRunImage = { ...recorded }
  const checksum = replaceMedia(child.attrs?.src, prior.attrs?.src, recorded.mediaType, verified.part,
    () => assertExclusiveMediaPart(ctx, recorded.partName, recorded.relationshipId))
  if (checksum) derived.checksum = checksum
  Object.assign(derived, { widthEmu: cx, heightEmu: cy,
    wrap: (extras?.wrap ?? edit.wrap ?? drawing.wrap) as WordAnchoredRunImage['wrap'],
    behindDoc: edit.behindDoc ?? drawing.behindDoc })
  if (alt === null) delete derived.alt
  else derived.alt = alt
  return derived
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
  /**
   * Opt-in structural drawing edits: insert, delete and reorder INLINE
   * drawings inside the captured paragraph. Anchored drawings still refuse.
   */
  structuralDrawings?: boolean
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
      // An image node with no source binding is a drawing INSERTED into the
      // captured paragraph: it has no canonical provenance (null segment).
      const bound = child.attrs?.wordImageRun != null || child.attrs?.wordAnchorRun != null
      segments.push({ kind: 'image', canonical: bound ? ordinal as number : null, imageType: child.type, nodes: [child] })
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
  priorInserted: WordInsertedRunBinding[]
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
      priorAnchored: derived.anchoredRuns ?? [], priorInserted: derived.insertedRuns ?? [] }
  }
  if (runs.length !== before.sourceRunCount) {
    throw new Error('Word image paragraph source runs changed; derived publication mapping required')
  }
  return { segments: materialize(identitySegments(documentXml, runs)), priorBinding: before,
    priorAnchored: [], priorInserted: [] }
}

/**
 * Rebuild the derived publication from the published paragraph XML and the
 * accepted model. Pure: reads only. Segment run counts come from the model
 * (one rendered run per non-empty text node, one per image); the physical
 * runs are reparsed from the published bytes so checksums/text pin exactly.
 * `inserted` carries the model-ordered durable bindings of drawings INSERTED
 * into the paragraph (canonical-null image segments); each binding is pinned
 * to the published run's relationship, and the accepted binding's `runs`
 * list is never widened (inserted drawings live only in `insertedRuns`).
 */
function derivedFromBlockXml(blockXml: string, wordNamespace: string, node: ModelNode,
  binding: WordImageParagraph, anchored: WordAnchoredRunImage[],
  inserted: WordImageRunBinding[] = []): WordMixedParagraphPublication {
  // Reparse under the package's w: namespace so local-name resolution works.
  const wrapped = `<w:document xmlns:w="${wordNamespace}">${blockXml}</w:document>`
  const root = parseXml(wrapped).children.find(child => name(child) === 'w:document')
  const reparsed = root && children(root).find(child => name(child) === 'w:p')
  if (!reparsed) throw new Error('Word image paragraph output is not a paragraph')
  const runs = paragraphRuns(reparsed)
  const segments: WordMixedRunSegment[] = []
  const insertedRuns: WordInsertedRunBinding[] = []
  let cursor = 0
  let insertedCursor = 0
  for (const segment of modelSegments(node.content)) {
    const count = segment.kind === 'image' ? 1 : segment.nodes.filter(child => !!child.text).length
    if (cursor + count > runs.length) throw new Error('Word image paragraph output run mapping mismatch')
    segments.push({ version: 1, canonical: segment.canonical, start: cursor, end: cursor + count,
      checksum: segmentChecksum(wrapped, runs, cursor, cursor + count),
      text: segmentText(runs, cursor, cursor + count) })
    if (segment.kind === 'image' && segment.canonical === null) {
      const entry = inserted[insertedCursor++]
      if (!entry) throw new Error('Word inserted drawing binding missing')
      const drawing = count === 1 ? drawingOfRun(runs[cursor]) : null
      const parsed = drawing ? parseDrawing(drawing) : null
      if (!parsed || parsed.external || !parsed.relationshipId || parsed.relationshipId !== entry.relationshipId ||
        parsed.anchored) {
        throw new Error('Word inserted drawing output does not match its binding')
      }
      insertedRuns.push({ version: 1, segment: segments.length - 1, binding: structuredClone(entry) })
    }
    cursor += count
  }
  if (cursor !== runs.length) throw new Error('Word image paragraph output run mapping mismatch')
  if (insertedCursor !== inserted.length) throw new Error('Word inserted drawing bindings do not match the paragraph')
  const derivedBinding = structuredClone(binding)
  derivedBinding.sourceRunCount = runs.length
  const derived: WordMixedParagraphPublication = { version: 1, blockId: String(node.attrs?.blockId || ''),
    sourceHash: digest(Buffer.from(blockXml)), binding: derivedBinding,
    ...(anchored.length ? { anchoredRuns: structuredClone(anchored) } : {}),
    ...(insertedRuns.length ? { insertedRuns } : {}), segments }
  if (!isWordMixedParagraphPublication(derived)) throw new Error('Word image paragraph derived publication is invalid')
  return derived
}

/**
 * Capture the derived publication for an UNCHANGED mixed paragraph against
 * the current verified source block (restart rebinding without a compile).
 * Paragraphs holding drawings inserted by an earlier publication must pass
 * that publication as `prior`: their media bindings can only be re-pinned
 * from the recorded segments, never re-derived from the model.
 */
export function captureMixedPublication(documentXml: string, node: ModelNode,
  block: XmlNode, wordNamespace: string, prior?: WordMixedParagraphPublication | null): WordMixedParagraphPublication {
  const binding = node.attrs?.wordImageRuns as WordImageParagraph | undefined
  if (!binding || !isWordImageParagraph(binding)) throw new Error('Invalid Word image paragraph binding')
  const inserted = modelSegments(node.content).filter(segment => segment.kind === 'image' && segment.canonical === null)
  let carried: WordImageRunBinding[] = []
  if (inserted.length) {
    if (!prior || !isWordMixedParagraphPublication(prior) || prior.blockId !== String(node.attrs?.blockId || '') ||
      (prior.insertedRuns ?? []).length !== inserted.length) {
      throw new Error('Word inserted drawing bindings require the derived publication')
    }
    carried = [...(prior.insertedRuns ?? [])].sort((a, b) => a.segment - b.segment).map(entry => entry.binding)
  }
  return derivedFromBlockXml(raw(documentXml, block), wordNamespace, node, binding,
    collectAnchoredBindings(node), carried)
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
  const { segments: sourceSegs, priorBinding, priorAnchored, priorInserted } =
    sourceSegments(documentXml, block, runs, blockId, before, options)
  const nextSegs = modelSegments(node.content)
  // Model-ordered durable bindings for the drawings inserted into this
  // paragraph; rebuilt by the ranged walk below (an unchanged model keeps the
  // recorded bindings as they are).
  const insertedImageCount = nextSegs.filter(segment => segment.kind === 'image' && segment.canonical === null).length
  const nextInsertedBindings: WordImageRunBinding[] = []
  const carriedInserted = (): WordImageRunBinding[] => nextInsertedBindings.length ? nextInsertedBindings
    : [...priorInserted].sort((a, b) => a.segment - b.segment).map(entry => entry.binding).slice(0, insertedImageCount)
  const anchoredBindings: Record<number, WordAnchoredRunImage> = {}
  const derived: WordImageParagraph = structuredClone(priorBinding)
  if (JSON.stringify(node) === JSON.stringify(previous)) {
    return { xml: documentXml, binding: derived, anchoredBindings,
      derived: derivedFromBlockXml(raw(documentXml, block), ctx.wordNamespace, node, derived,
        priorAnchored.length ? priorAnchored : collectAnchoredBindings(node), carriedInserted()) }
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
  // Structural drawing changes (insert / delete / reorder) rebuild the whole
  // run sequence; without the opt-in option they keep their historical
  // refusals, which the ranged-edit walk below still produces verbatim.
  const insertedImages = nextSegs.filter(segment => segment.kind === 'image' && segment.canonical === null)
  const keptImages = new Set(nextSegs.filter(segment => segment.kind === 'image' && segment.canonical !== null)
    .map(segment => segment.canonical!))
  const removedImages = sourceSegs.filter(segment => !!segment.drawing && segment.canonical !== null &&
    !keptImages.has(segment.canonical))
  const imageSourceOrder = nextSegs.filter(segment => segment.kind === 'image' && segment.canonical !== null)
    .map(segment => sourceByCanonical.get(segment.canonical!))
  const reordered = imageSourceOrder.some((value, index) =>
    value !== undefined && index > 0 && imageSourceOrder[index - 1] !== undefined && value < imageSourceOrder[index - 1]!)
  if (insertedImages.length || removedImages.length || reordered) {
    if (options?.structuralDrawings === true) {
      return compileStructuralDrawings({ documentXml, node, previous, block, ctx, runs, sourceSegs, priorBinding,
        priorAnchored, priorInserted, sourceByCanonical, prevSegs, nextSegs })
    }
  }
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
  let lastCanonical = -1
  let lastKey = -1 // ordering guard across canonical ordinals
  // Inserted drawings (canonical-null image segments) keep positional
  // identity: the k-th inserted drawing edits the k-th recorded inserted run.
  const prevInsertedImages = prevSegs.filter(item => item.kind === 'image' && item.canonical === null)
  const insertedBindingBySegment = new Map(priorInserted.map(entry => [entry.segment, entry.binding]))
  const insertedSourceByModel = new Map<ModelSegment, number>()
  for (const item of prevInsertedImages) {
    const entry = aligned.find(candidate => candidate.model === item)
    if (!entry) throw new Error('Derived Word image paragraph segment map is ambiguous')
    insertedSourceByModel.set(item, entry.source)
  }
  let insertedImageCursor = 0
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
      if (segment.canonical === null) {
        // A drawing inserted by an earlier publication: no canonical
        // provenance, only its recorded run-level binding.
        const child = segment.nodes[0]
        const priorSegment = prevInsertedImages[insertedImageCursor++]
        if (!priorSegment) throw new Error('Word drawings cannot be inserted through text editing')
        if (child.type !== 'inlineImage') throw new Error('Word anchored drawings cannot be inserted in place')
        const sourceIndex = insertedSourceByModel.get(priorSegment)!
        const source = sourceSegs[sourceIndex]
        if (!source.drawing || source.drawing.parsed.anchored || source.end !== source.start + 1) {
          throw new Error('Word inserted drawing provenance changed')
        }
        const prior = priorSegment.nodes[0]
        if (prior.type !== 'inlineImage') throw new Error('Word inserted drawing provenance changed')
        const recorded = insertedBindingBySegment.get(sourceIndex)
        if (!recorded) throw new Error('Word inserted drawing binding missing')
        consumed.add(sourceIndex)
        if (JSON.stringify(child) === JSON.stringify(prior)) {
          nextInsertedBindings.push(structuredClone(recorded))
          continue
        }
        const verified = resolveImage(ctx, recorded.relationshipId)
        if (verified.part.name !== recorded.partName || verified.mediaType !== recorded.mediaType ||
          verified.checksum !== recorded.checksum) {
          throw new Error('Word image binding does not match verified package bytes')
        }
        const width = child.attrs?.width, height = child.attrs?.height
        if (!isWordImageSize(width) || !isWordImageSize(height)) throw new Error('Unsupported Word image dimensions')
        const cx = pixelsToEmu(width), cy = pixelsToEmu(height)
        const alt = child.attrs?.alt == null ? null : String(child.attrs.alt)
        if (alt !== null && !ALT_TEXT_LIMIT.test(alt)) throw new Error('Unsupported Word image alt text')
        if (source.drawing.parsed.relationshipId !== recorded.relationshipId) {
          throw new Error('Word image source relationship mismatch')
        }
        const checksum = replaceMedia(child.attrs?.src, prior.attrs?.src, recorded.mediaType, verified.part,
          () => assertExclusiveMediaPart(ctx, recorded.partName, recorded.relationshipId))
        const updated: WordImageRunBinding = { ...recorded, widthEmu: cx, heightEmu: cy }
        if (checksum) updated.checksum = checksum
        if (alt === null) delete updated.alt
        else updated.alt = alt
        replacements.push(...drawingReplacements(documentXml, source.drawing.parsed, {
          ...(cx !== source.drawing.parsed.widthEmu || cy !== source.drawing.parsed.heightEmu ? { cx, cy } : {}),
          ...(alt !== (prior.attrs?.alt ?? null) ? { alt } : {})
        }))
        nextInsertedBindings.push(updated)
        continue
      }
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
        const checksum = replaceMedia(child.attrs?.src, prior.attrs?.src, run.mediaType, verified.part,
          () => assertExclusiveMediaPart(ctx, run.partName, run.relationshipId))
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
  // Unconsumed source segments are deletions. Captured drawings may never be
  // deleted here; an inserted drawing (canonical-null) may, with the opt-in
  // structural option only, and never when it is anchored.
  sourceSegs.forEach((source, index) => {
    if (consumed.has(index)) return
    // Invisible empty canonical runs stay in place untouched.
    if (alignedSources.has(index) && source.canonical !== null && !source.drawing &&
      segmentText(runs, source.start, source.end) === '') return
    if (source.drawing) {
      if (source.canonical !== null || options?.structuralDrawings !== true) {
        throw new Error('Word drawings cannot be removed through text editing')
      }
      if (source.drawing.parsed.anchored) throw new Error('Word anchored drawings cannot be removed')
    }
    const range = segmentRange(source)
    replacements.push({ start: range.start, end: range.end, value: '' })
  })
  const xml = applyReplacements(documentXml, replacements)
  const delta = xml.length - documentXml.length
  const blockXml = xml.slice(block.startIndex!, block.endIndex! + 1 + delta)
  const anchored = collectAnchored(sourceSegs, previous, anchoredBindings, priorAnchored)
  const derivedPublication = derivedFromBlockXml(blockXml, ctx.wordNamespace, node, derived, anchored, carriedInserted())
  derived.sourceRunCount = derivedPublication.binding.sourceRunCount
  if (!isWordImageParagraph(derived)) throw new Error('Word image paragraph binding budget exceeded')
  return { xml, binding: derived, anchoredBindings, derived: derivedPublication }
}

/** Derived anchored bindings for every surviving anchored source drawing. */
function collectAnchored(sourceSegs: SourceSegment[], previous: ModelNode,
  anchoredBindings: Record<number, WordAnchoredRunImage>,
  priorAnchored: WordAnchoredRunImage[]): WordAnchoredRunImage[] {
  return sourceSegs.filter(source => source.drawing?.parsed.anchored).map(source => {
    const ordinal = source.canonical!
    const updated = anchoredBindings[ordinal]
    if (updated) return updated
    const existing = priorAnchored.find(item => item.runOrdinal === ordinal) ??
      (previous.content || []).find(child => child.type === 'anchoredImage' && child.attrs?.runOrdinal === ordinal)
        ?.attrs?.wordAnchorRun as WordAnchoredRunImage | undefined
    if (!existing) throw new Error('Word anchored image binding missing')
    return existing
  })
}

/** Rebuild one drawing run: keep the run's own children, splice the edited drawing. */
function spliceDrawingRun(documentXml: string, run: XmlNode, drawing: XmlNode, changes: XmlReplacement[]): string {
  const runXml = raw(documentXml, run)
  const offset = drawing.startIndex! - run.startIndex!
  const drawingXml = applyReplacements(raw(documentXml, drawing), changes.map(change => ({
    start: change.start - drawing.startIndex!, end: change.end - drawing.startIndex!, value: change.value })))
  return runXml.slice(0, offset) + drawingXml + runXml.slice(drawing.endIndex! + 1 - run.startIndex!)
}

/** Everything the structural rebuild needs from the ranged-edit compile. */
interface StructuralContext {
  documentXml: string
  node: ModelNode
  previous: ModelNode
  block: XmlNode
  ctx: ImagePackageContext
  runs: XmlNode[]
  sourceSegs: SourceSegment[]
  priorBinding: WordImageParagraph
  priorAnchored: WordAnchoredRunImage[]
  priorInserted: WordInsertedRunBinding[]
  sourceByCanonical: Map<number, number>
  prevSegs: ModelSegment[]
  nextSegs: ModelSegment[]
}

/**
 * Structural drawing compile (opt-in): the paragraph's whole run sequence is
 * rebuilt in model order, so captured drawings can be inserted, deleted and
 * reordered while every untouched run is re-emitted from its captured bytes.
 * Inserted inline drawings allocate verified scoped media (fresh part,
 * relationship and content-type entry) and are bound in `insertedRuns`;
 * inserted drawings keep positional identity across saves. Anchored drawings
 * may be edited but never moved or removed. Nothing outside the captured run
 * range is touched (`w:pPr` and any other sibling stays byte-identical).
 */
function compileStructuralDrawings(input: StructuralContext): MixedImageEditResult {
  const { documentXml, node, previous, block, ctx, runs, sourceSegs, priorBinding, priorAnchored,
    priorInserted, sourceByCanonical, prevSegs, nextSegs } = input
  if (elements(block).some(child => !['w:pPr', 'w:r'].includes(name(child)))) {
    throw new Error('Word paragraph structure is not editable')
  }
  const derived: WordImageParagraph = structuredClone(priorBinding)
  const anchoredBindings: Record<number, WordAnchoredRunImage> = {}
  const claimed = new Set<number>()
  const emitted: string[] = []
  const insertedBindingBySegment = new Map(priorInserted.map(entry => [entry.segment, entry.binding]))
  const insertedBindings: WordImageRunBinding[] = []
  const sourceRun = (index: number): string => raw(documentXml, runs[index])
  const rangeXml = (source: SourceSegment): string =>
    runs.slice(source.start, source.end).map((_, offset) => sourceRun(source.start + offset)).join('')
  const baseRunFor = (source: SourceSegment, child: ModelNode): XmlNode | undefined => {
    const owned = runs.slice(source.start, source.end)
    const exact = owned.filter(run => textOf(run) === child.text)
    return exact.length === 1 ? exact[0] : owned[0]
  }
  const priorByCanonical = new Map<number, ModelSegment>()
  for (const segment of prevSegs) if (segment.canonical !== null) priorByCanonical.set(segment.canonical, segment)
  // Canonical-null source segments (drawings/text inserted by an earlier
  // publication) resolve positionally: the k-th inserted model segment reuses
  // the k-th recorded run.
  const sourceInserted = sourceSegs.map((segment, index) => ({ segment, index }))
    .filter(entry => entry.segment.canonical === null)
  const sourceInsertedText = sourceInserted.filter(entry => !entry.segment.drawing)
  const sourceInsertedImages = sourceInserted.filter(entry => !!entry.segment.drawing)
  const priorInsertedText = prevSegs.filter(item => item.kind === 'text' && item.canonical === null)
  const priorInsertedImages = prevSegs.filter(item => item.kind === 'image' && item.canonical === null)
  // Canonical source segments the model claims (a claimed empty run is
  // rendered by its model node, never re-emitted as an invisible run).
  const claimedIndices = new Set<number>()
  for (const segment of nextSegs) {
    if (segment.canonical === null) continue
    const index = sourceByCanonical.get(segment.canonical)
    if (index !== undefined) claimedIndices.add(index)
  }
  // Invisible empty canonical runs (never modeled) are preserved verbatim,
  // placed by canonical order around the segments that survive.
  const invisible = sourceSegs.map((segment, index) => ({ segment, index }))
    .filter(entry => entry.segment.canonical !== null && !entry.segment.drawing && !claimedIndices.has(entry.index) &&
      segmentText(runs, entry.segment.start, entry.segment.end) === '')
    .sort((a, b) => a.segment.canonical! - b.segment.canonical!)
  let invisibleCursor = 0
  const flushInvisible = (before: number): void => {
    while (invisibleCursor < invisible.length && invisible[invisibleCursor].segment.canonical! < before) {
      emitted.push(rangeXml(invisible[invisibleCursor].segment))
      invisibleCursor++
    }
  }
  // Anchored drawings keep their captured order (their layout comes from the
  // anchor, not the run position) and may never be dropped.
  const anchoredSource = sourceSegs.map((segment, index) => ({ segment, index }))
    .filter(entry => !!entry.segment.drawing?.parsed.anchored)
  const anchoredModelOrder = nextSegs.filter(segment => segment.kind === 'image' && segment.canonical !== null)
    .map(segment => sourceByCanonical.get(segment.canonical!))
    .filter((index): index is number => index !== undefined)
    .filter(index => !!sourceSegs[index].drawing?.parsed.anchored)
  if (JSON.stringify(anchoredModelOrder) !== JSON.stringify(anchoredSource.map(entry => entry.index))) {
    throw new Error('Word anchored drawings cannot be reordered')
  }
  let insertedTextCursor = 0
  let insertedImageCursor = 0
  for (const segment of nextSegs) {
    if (segment.kind === 'text') {
      const nodes = segment.nodes.filter(child => !!child.text)
      if (segment.canonical !== null) {
        flushInvisible(segment.canonical)
        const index = sourceByCanonical.get(segment.canonical)
        if (index === undefined) throw new Error('Word text run provenance changed')
        const source = sourceSegs[index]
        if (source.drawing) throw new Error('Word drawing runs cannot carry text edits')
        if (claimed.has(index)) throw new Error('Word text run provenance changed')
        claimed.add(index)
        const prior = priorByCanonical.get(segment.canonical)
        if (!prior) throw new Error('Word text run provenance changed')
        if (JSON.stringify(segment.nodes) === JSON.stringify(prior.nodes) && source.end - source.start === nodes.length) {
          emitted.push(rangeXml(source))
          continue
        }
        emitted.push(nodes.map(child =>
          renderTextRun(documentXml, child.text!, formatMarks(child.marks), baseRunFor(source, child))).join(''))
        continue
      }
      const source = sourceInsertedText[insertedTextCursor]
      const prior = priorInsertedText[insertedTextCursor]
      insertedTextCursor++
      if (!source) {
        emitted.push(nodes.map(child => renderTextRun(documentXml, child.text!, formatMarks(child.marks), undefined)).join(''))
        continue
      }
      if (prior && JSON.stringify(segment.nodes) === JSON.stringify(prior.nodes) &&
        source.segment.end - source.segment.start === nodes.length) {
        emitted.push(rangeXml(source.segment))
        continue
      }
      emitted.push(nodes.map(child =>
        renderTextRun(documentXml, child.text!, formatMarks(child.marks), baseRunFor(source.segment, child))).join(''))
      continue
    }
    const child = segment.nodes[0]
    if (segment.canonical === null) {
      if (child.type !== 'inlineImage') throw new Error('Word anchored drawings cannot be inserted in place')
      const ordinal = child.attrs?.runOrdinal
      if (!Number.isInteger(ordinal) || (ordinal as number) < 0 || (ordinal as number) > 255 ||
        sourceByCanonical.has(ordinal as number)) {
        throw new Error('Word inserted drawing run ordinal is not free')
      }
      const source = sourceInsertedImages[insertedImageCursor]
      const prior = priorInsertedImages[insertedImageCursor]
      insertedImageCursor++
      if (!source) {
        const created = renderNewInlineDrawingRun(child, ctx, ordinal as number)
        emitted.push(created.run)
        insertedBindings.push(created.binding)
        continue
      }
      claimed.add(source.index)
      const recorded = insertedBindingBySegment.get(source.index)
      if (!recorded) throw new Error('Word inserted drawing binding missing')
      const priorNode = prior?.nodes[0]
      if (!priorNode || priorNode.type !== 'inlineImage') throw new Error('Word inserted drawing identity changed')
      const drawing = source.segment.drawing!
      if (drawing.parsed.anchored || drawing.parsed.relationshipId !== recorded.relationshipId) {
        throw new Error('Word image source relationship mismatch')
      }
      const verified = resolveImage(ctx, recorded.relationshipId)
      if (verified.part.name !== recorded.partName || verified.mediaType !== recorded.mediaType ||
        verified.checksum !== recorded.checksum) {
        throw new Error('Word image binding does not match verified package bytes')
      }
      if (JSON.stringify(child) === JSON.stringify(priorNode)) {
        emitted.push(rangeXml(source.segment))
        insertedBindings.push(structuredClone(recorded))
        continue
      }
      const width = child.attrs?.width, height = child.attrs?.height
      if (!isWordImageSize(width) || !isWordImageSize(height)) throw new Error('Unsupported Word image dimensions')
      const cx = pixelsToEmu(width), cy = pixelsToEmu(height)
      const alt = child.attrs?.alt == null ? null : String(child.attrs.alt)
      if (alt !== null && !ALT_TEXT_LIMIT.test(alt)) throw new Error('Unsupported Word image alt text')
      const checksum = replaceMedia(child.attrs?.src, priorNode.attrs?.src, recorded.mediaType, verified.part,
        () => assertExclusiveMediaPart(ctx, recorded.partName, recorded.relationshipId))
      const updated: WordImageRunBinding = { ...recorded, widthEmu: cx, heightEmu: cy }
      if (checksum) updated.checksum = checksum
      if (alt === null) delete updated.alt
      else updated.alt = alt
      emitted.push(spliceDrawingRun(documentXml, runs[source.segment.start], drawing.node,
        drawingReplacements(documentXml, drawing.parsed, {
          ...(cx !== drawing.parsed.widthEmu || cy !== drawing.parsed.heightEmu ? { cx, cy } : {}),
          ...(alt !== (priorNode.attrs?.alt ?? null) ? { alt } : {})
        })))
      insertedBindings.push(updated)
      continue
    }
    // Source-bound drawing (inline or anchored).
    const ordinal = segment.canonical
    flushInvisible(ordinal)
    const index = sourceByCanonical.get(ordinal)
    if (index === undefined) throw new Error('Word image run provenance changed')
    const source = sourceSegs[index]
    if (!source.drawing || source.end !== source.start + 1) throw new Error('Word image run provenance changed')
    if (claimed.has(index)) throw new Error('Word image runs cannot be duplicated')
    claimed.add(index)
    const prior = priorByCanonical.get(ordinal)
    const priorNode = prior?.kind === 'image' ? prior.nodes[0] : undefined
    if (!priorNode || priorNode.type !== child.type) throw new Error('Word image run provenance changed')
    const drawing = source.drawing.parsed
    if (drawing.anchored) {
      if (child.type !== 'anchoredImage') throw new Error('Word image run provenance changed')
      if (JSON.stringify(child) === JSON.stringify(priorNode)) {
        emitted.push(rangeXml(source))
        continue
      }
      const changes: XmlReplacement[] = []
      anchoredBindings[ordinal] = compileAnchoredRun(documentXml, child, priorNode, source.drawing.node, drawing, ctx,
        changes, priorAnchored.find(item => item.runOrdinal === ordinal))
      emitted.push(spliceDrawingRun(documentXml, runs[source.start], source.drawing.node, changes))
      continue
    }
    if (child.type !== 'inlineImage') throw new Error('Word image run provenance changed')
    const run = priorBinding.runs.find(item => item.runOrdinal === ordinal)
    if (!run || drawing.relationshipId !== run.relationshipId) throw new Error('Word image source relationship mismatch')
    const verified = resolveImage(ctx, run.relationshipId)
    if (verified.part.name !== run.partName || verified.mediaType !== run.mediaType || verified.checksum !== run.checksum) {
      throw new Error('Word image binding does not match verified package bytes')
    }
    if (JSON.stringify(child) === JSON.stringify(priorNode)) {
      emitted.push(rangeXml(source))
      continue
    }
    const width = child.attrs?.width, height = child.attrs?.height
    if (!isWordImageSize(width) || !isWordImageSize(height)) throw new Error('Unsupported Word image dimensions')
    const cx = pixelsToEmu(width), cy = pixelsToEmu(height)
    const alt = child.attrs?.alt == null ? null : String(child.attrs.alt)
    if (alt !== null && !ALT_TEXT_LIMIT.test(alt)) throw new Error('Unsupported Word image alt text')
    const checksum = replaceMedia(child.attrs?.src, priorNode.attrs?.src, run.mediaType, verified.part,
      () => assertExclusiveMediaPart(ctx, run.partName, run.relationshipId))
    const target = derived.runs.find(item => item.runOrdinal === ordinal)!
    if (checksum) target.checksum = checksum
    emitted.push(spliceDrawingRun(documentXml, runs[source.start], source.drawing.node,
      drawingReplacements(documentXml, drawing, {
        ...(cx !== drawing.widthEmu || cy !== drawing.heightEmu ? { cx, cy } : {}),
        ...(alt !== (priorNode.attrs?.alt ?? null) ? { alt } : {})
      })))
    target.widthEmu = cx
    target.heightEmu = cy
    if (alt === null) delete target.alt
    else target.alt = alt
  }
  flushInvisible(Number.MAX_SAFE_INTEGER)
  anchoredSource.forEach(entry => {
    if (!claimed.has(entry.index)) throw new Error('Word anchored drawings cannot be removed')
  })
  const value = emitted.join('')
  const start = runs[0].startIndex!
  const end = runs[runs.length - 1].endIndex! + 1
  const xml = documentXml.slice(0, start) + value + documentXml.slice(end)
  const delta = xml.length - documentXml.length
  const blockXml = xml.slice(block.startIndex!, block.endIndex! + 1 + delta)
  const anchored = collectAnchored(sourceSegs, previous, anchoredBindings, priorAnchored)
  const derivedPublication = derivedFromBlockXml(blockXml, ctx.wordNamespace, node, derived, anchored, insertedBindings)
  derived.sourceRunCount = derivedPublication.binding.sourceRunCount
  if (!isWordImageParagraph(derived)) throw new Error('Word image paragraph binding budget exceeded')
  return { xml, binding: derived, anchoredBindings, derived: derivedPublication }
}
