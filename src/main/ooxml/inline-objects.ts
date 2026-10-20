/**
 * Source-bound inline object adapter.
 *
 * A captured paragraph that mixes ordinary text runs with NON-PICTURE OOXML
 * objects — equations (OMML), charts, SmartArt diagrams and embedded OLE
 * objects — imports as exactly ONE model paragraph holding `wordObject`
 * inline nodes (1 physical source block : 1 top-level model block, or one
 * cell/note paragraph). Text runs around the objects stay editable; the
 * objects themselves are addressed by an exact captured provenance binding:
 *
 * - `childOrdinal`: 0-based source slot ordinal. Explicit structural edits
 *   recapture ordinals from the published paragraph rather than reusing them.
 * - `docPrId`/`docPrName`: the captured `wp:docPr` identity (or the legacy
 *   VML shape identity), never invented.
 * - `relationshipIds`: every relationship-namespace attribute the object
 *   element asserts, in source order (`r:id`, `r:embed`, and the SmartArt
 *   `r:dm`/`r:lo`/`r:qs`/`r:cs` quartet).
 * - `parts`: the resolved INTERNAL package parts, each with its relationship
 *   type URI, byte length and sha256 checksum. External/linked targets
 *   (`r:link`, `TargetMode="External"`, URL-shaped or traversing targets)
 *   are refused at import, so nothing here can load a remote resource.
 *
 * The same paragraph may also carry the non-object source content Word mixes
 * with objects. Those import as immutable typed source slots pinned by an
 * exact byte range proven against the owning package part:
 * - `drawing`: a picture `w:drawing` (`pic:pic`) with its resolved image part
 *   and `wp:docPr` identity.
 * - `field`: a `w:fldSimple` or complex `w:fldChar` frame. The instruction is
 *   never captured, parsed or executed; `shapeChecksum` pins the frame with
 *   the cached `w:t` result blanked, so the existing field-catalog operation
 *   remains the only writer of a field's display text.
 * - `revision`: a `w:ins`/`w:del`/`w:moveFrom`/`w:moveTo` wrapper, pinned by
 *   the sha256 of its exact bytes. Accept/reject is owned by the annotation
 *   catalog; this adapter never repairs after accept.
 * - `marker`: zero-or-minimal output source markers (bookmarks, comment
 *   range/reference markers, line breaks) pinned by the sha256 of their exact
 *   bytes.
 *
 * Editing is deliberately narrow and provable:
 * - Equations: the bounded `m:t` text (`wordObject.text`) may be re-authored;
 *   structure, run count and every other byte are preserved.
 * - Chart caches, SmartArt node texts and picture frames expose bounded
 *   edits. Embedded payloads, fields, revisions and markers stay protected.
 * - With an explicit structural request, equations, charts and bounded
 *   SmartArt can be authored, removed and reordered inside an existing
 *   Transitional paragraph. Package allocation is main-owned; refreshed
 *   correspondence is retained separately from authored snapshots.
 * - Text runs: the same bounded run edits the mixed-image adapter supports
 *   (text changes and flag/textStyle formatting) against captured runs;
 *   partial-run formatting refuses exactly as it does elsewhere.
 * - Paragraph property changes, protected-slot removal/reordering, unknown payloads
 *   (page/column breaks, tabs, VML `w:pict`, unterminated field frames, nested
 *   field frames inside a cached result, unparseable drawings, external
 *   targets) refuse: the block stays preserved instead of being flattened.
 *
 * The compiler re-derives every binding from the captured source bytes and
 * refuses when the accepted baseline does not match, so provenance is never
 * guessed.
 */
import { createHash, randomUUID } from 'crypto'
import { posix } from 'path'
import { attribute, assertXmlText, children, escapeXml, find, name, namespace, parseXml, raw, type XmlNode } from './xml'
import type { ImagePackageContext } from './images'
import { importRunStyle, normalizedStyle, styleChanges, type RunMark } from './run-format'
import { isWordRunMark, WORD_RUN_MARK } from '../../shared/ooxml-complex-content'
import {
  isWordInlineObject, isWordInlineObjectText, isWordObjectEdit, isWordObjectEditForBinding, isWordAuthoredObjectSpec,
  type WordChartSeries, type WordInlineObject, type WordInlineObjectKind, type WordInlineObjectPart,
  type WordMarkerRole, type WordObjectEdit, type WordRevisionChange
} from '../../shared/ooxml-image'
import {
  applyEquationText, applyEquationTokens, captureEquation, mathLocal, renderAuthoredEquationXml, type EquationCapture
} from './equations'
import {
  CHART_RELATIONSHIP_TYPES, applyChartEdits, captureChartProvenance, isChartPartName,
  renderAuthoredChartDrawingRunXml, renderAuthoredChartPartXml
} from './charts'
import { OLE_RELATIONSHIP_TYPES, boundedDrawAspect, boundedProgId, captureEmbeddedProvenance,
  isEmbeddedPartName } from './embedded-objects'
import { dataUrl, reserveDocPrId } from './images'
import { appendXmlChildren } from './story-publication'
import type { OoxmlZipPart } from '../ooxml-zip'
import type { ModelNode } from './complex-tables'

/** Budgets; anything above them keeps the block preservation-only. */
const MAX_PARAGRAPH_CHILDREN = 128
const MAX_PARAGRAPH_OBJECTS = 16
const MAX_RUN_TEXT = 100_000
const MAX_ALT_IDENTITY = 240

/** DrawingML picture namespace: the graphic payload of a captured picture. */
const PICTURE_NAMESPACES = new Set([
  'http://schemas.openxmlformats.org/drawingml/2006/picture',
  'http://purl.oclc.org/ooxml/drawingml/picture'
])
const IMAGE_RELATIONSHIP_TYPES = new Set([
  'http://schemas.openxmlformats.org/officeDocument/2006/relationships/image',
  'http://purl.oclc.org/ooxml/officeDocument/relationships/image'
])
const isMediaPartName = (partName: string) => /^word\/media\/[^/]+$/.test(partName)
/** Captured tracked-change wrappers modeled as immutable read-only slots. */
const REVISION_WRAPPERS: Record<string, WordRevisionChange> = {
  'w:ins': 'insert', 'w:del': 'delete', 'w:moveFrom': 'moveFrom', 'w:moveTo': 'moveTo'
}
/** Zero-output paragraph-level markers (no side part, no visual content). */
const MARKER_TAGS: Record<string, WordMarkerRole> = {
  'w:bookmarkStart': 'bookmarkStart', 'w:bookmarkEnd': 'bookmarkEnd',
  'w:commentRangeStart': 'commentRangeStart', 'w:commentRangeEnd': 'commentRangeEnd'
}
/** Zero-output markers that occupy a whole run. */
const RUN_MARKER_TAGS: Record<string, WordMarkerRole> = { 'w:commentReference': 'commentReference' }
/** Paragraph children this adapter models at all (anything else refuses). */
const ALLOWED_PARAGRAPH_CHILDREN = ['w:pPr', 'w:r', 'w:fldSimple']

const FLAG_MARKS: Record<string, string> = { bold: 'w:b', italic: 'w:i', strike: 'w:strike', underline: 'w:u' }
const TEXT_MARKS = new Set([...Object.keys(FLAG_MARKS), 'textStyle'])
/** Paragraph attributes the object adapter compiles (all others refuse). */
const AUTHORITATIVE_PARAGRAPH_ATTRS = ['wordBlock', 'wordParagraphFormat', 'wordStyleId', 'wordNumbering',
  'pageBreakBefore', 'keepWithNext', 'textAlign', 'styleId']
/** Derived display metadata: recomputed on import, never compiled from here. */
const DERIVED_PARAGRAPH_ATTRS = ['wordNumberingLabel', 'wordStyleDisplay', 'wordObjectStructural']

const RELATIONSHIP_NAMESPACES = new Set([
  'http://schemas.openxmlformats.org/officeDocument/2006/relationships',
  'http://purl.oclc.org/ooxml/officeDocument/relationships'
])
const DRAWING_ML_NAMESPACES = new Set([
  'http://schemas.openxmlformats.org/drawingml/2006/main',
  'http://purl.oclc.org/ooxml/drawingml/main'
])
const WORDPROCESSING_DRAWING_NAMESPACES = new Set([
  'http://schemas.openxmlformats.org/drawingml/2006/wordprocessingDrawing',
  'http://purl.oclc.org/ooxml/drawingml/wordprocessingDrawing'
])
const DIAGRAM_NAMESPACES = new Set([
  'http://schemas.openxmlformats.org/drawingml/2006/diagram',
  'http://purl.oclc.org/ooxml/drawingml/diagram'
])
/** Legacy VML/OLE namespace used by `w:object` and `a:graphicData` OLE frames. */
const OFFICE_NAMESPACES = new Set(['urn:schemas-microsoft-com:office:office'])
const DIAGRAM_RELATIONSHIP_TYPES = new Set([
  'http://schemas.openxmlformats.org/officeDocument/2006/relationships/diagramData',
  'http://schemas.openxmlformats.org/officeDocument/2006/relationships/diagramLayout',
  'http://schemas.openxmlformats.org/officeDocument/2006/relationships/diagramQuickStyle',
  'http://schemas.openxmlformats.org/officeDocument/2006/relationships/diagramColors',
  'http://purl.oclc.org/ooxml/officeDocument/relationships/diagramData',
  'http://purl.oclc.org/ooxml/officeDocument/relationships/diagramLayout',
  'http://purl.oclc.org/ooxml/officeDocument/relationships/diagramQuickStyle',
  'http://purl.oclc.org/ooxml/officeDocument/relationships/diagramColors'
])
const isDiagramPartName = (partName: string) => /^word\/diagrams\/[^/]+\.xml$/.test(partName)

const isBlank = (node: XmlNode) => node.type === 'text' && !node.data.trim()
/** Text-content escaping: quotes are legal in element text and stay literal. */
const escapeText = (value: string): string => value.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
const elements = (node: XmlNode): XmlNode[] => children(node).filter(child => !isBlank(child))
const textOf = (node: XmlNode): string => node.type === 'text' ? node.data : children(node).map(textOf).join('')
const digest = (bytes: Buffer) => 'sha256:' + createHash('sha256').update(bytes).digest('hex')

const namespaceUri = (node: XmlNode): string => {
  const pieces = ('name' in node ? node.name : '').split(':')
  return namespace(node, pieces.length === 2 ? pieces[0] : '') || ''
}
const localName = (node: XmlNode): string => 'name' in node ? node.name.split(':').pop()! : ''
const inNamespace = (node: XmlNode, uris: Set<string>): boolean => uris.has(namespaceUri(node))
const localOf = (node: XmlNode, uris: Set<string>): string | null =>
  'name' in node && inNamespace(node, uris) ? localName(node) : null

const descendants = (node: XmlNode): XmlNode[] =>
  children(node).flatMap(child => [child, ...descendants(child)])

/** Relationship-namespace attributes of one element (prefix-independent). */
function relationshipAttributes(node: XmlNode): Array<{ local: string; value: string }> {
  if (!('attribs' in node)) return []
  const result: Array<{ local: string; value: string }> = []
  for (const [key, value] of Object.entries(node.attribs)) {
    const pieces = key.split(':')
    if (pieces.length !== 2) continue
    if (!RELATIONSHIP_NAMESPACES.has(namespace(node, pieces[0]) || '')) continue
    result.push({ local: pieces[1], value })
  }
  return result
}

// ─── Relationship resolution (verified package parts only) ─────────────────

interface Relationship { id: string; type: string; target: string; external: boolean }

function relationshipsOf(ctx: ImagePackageContext, relsPartName: string): Relationship[] {
  const part = ctx.parts.find(item => item.name === relsPartName)
  if (!part) return []
  const root = parseXml(part.data.toString('utf8')).children.find(node => node.type === 'tag')
  if (!root || !('name' in root)) return []
  return elements(root).map(node => {
    const attribs = 'attribs' in node ? node.attribs : {}
    return { id: attribs.Id || '', type: attribs.Type || '', target: attribs.Target || '',
      external: attribs.TargetMode === 'External' }
  })
}

/** Resolve an internal relationship target to a package part name. */
function resolveTarget(relsPartName: string, target: string): string | null {
  if (!target || /\\|[\u0000-\u0020]|[?#%]|^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(target) || target.split('/').includes('..')) return null
  const owner = relsPartName.replace(/\/_rels\/([^/]+)\.rels$/, '/$1')
  if (owner === relsPartName) return null
  const resolved = posix.normalize(target.startsWith('/') ? target.slice(1) : posix.join(posix.dirname(owner), target))
  return resolved === '..' || resolved.startsWith('../') ? null : resolved
}

/**
 * The owner part of a captured element, proven by its exact byte range: the
 * element's opening tag must appear at its recorded offset in exactly one
 * candidate part. Returns null when the owner is ambiguous (fail closed).
 */
function ownerPartOf(element: XmlNode, ctx: ImagePackageContext): string | null {
  if (!('name' in element) || element.startIndex === null || element.endIndex === null) return null
  const tag = '<' + element.name
  const matches = ctx.parts.filter(part => {
    if (/\.rels$/i.test(part.name)) return false
    const xml = part.data.toString('utf8')
    if (xml.length <= element.endIndex! || xml.length <= element.startIndex! + tag.length) return false
    if (xml[element.endIndex!] !== '>') return false
    return xml.slice(element.startIndex!, element.startIndex! + tag.length) === tag
  })
  return matches.length === 1 ? matches[0].name : null
}

interface ResolvedPart { relationshipId: string; relationshipType: string; partName: string; part: OoxmlZipPart }

/**
 * Resolve one relationship id to exactly one internal part of the expected
 * relationship type and part family. External targets refuse; ambiguous or
 * unresolved ids refuse (never guessed).
 */
function resolveObjectRelationship(ctx: ImagePackageContext, element: XmlNode, relationshipId: string | undefined,
  types: Set<string>, family: (partName: string) => boolean): ResolvedPart | null {
  if (!relationshipId) return null
  const owner = ownerPartOf(element, ctx)
  const ownerRels = owner ? posix.join(posix.dirname(owner), '_rels', posix.basename(owner) + '.rels') : null
  const primaryRels = ownerRels && ctx.parts.some(part => part.name === ownerRels)
    ? [ownerRels]
    : Array.from(new Set([ctx.relationshipsPart,
        ...ctx.parts.filter(part => /^word\/_rels\/[^/]+\.rels$/.test(part.name)).map(part => part.name)]))
  const searchIn = (relsParts: string[]): ResolvedPart[] => {
    const found: ResolvedPart[] = []
    for (const relsPartName of relsParts) {
      for (const relationship of relationshipsOf(ctx, relsPartName)) {
        if (relationship.id !== relationshipId) continue
        // An external target is never resolved, recorded or fetched.
        if (relationship.external || !types.has(relationship.type)) continue
        const partName = resolveTarget(relsPartName, relationship.target)
        if (!partName || !family(partName)) continue
        const part = ctx.parts.find(item => item.name === partName)
        if (!part) continue
        found.push({ relationshipId, relationshipType: relationship.type, partName, part })
      }
    }
    return found
  }
  let matches = searchIn(primaryRels)
  if (!matches.length && ownerRels && primaryRels.length === 1 && ownerRels !== ctx.relationshipsPart) {
    matches = searchIn([ctx.relationshipsPart])
  }
  return matches.length === 1 ? matches[0] : null
}

const partBinding = (resolved: ResolvedPart): WordInlineObjectPart => ({
  relationshipId: resolved.relationshipId,
  partName: resolved.partName,
  relationshipType: resolved.relationshipType,
  byteLength: resolved.part.data.length,
  checksum: digest(resolved.part.data)
})

// ─── Verified preview images (raster, internal, checksummed) ─────────────

/** Preview payload budget; larger images stay provenance-only. */
const MAX_PREVIEW_BYTES = 512 * 1024
const PREVIEW_MEDIA_TYPES: Record<string, string> = {
  png: 'image/png', jpg: 'image/jpeg', jpeg: 'image/jpeg', gif: 'image/gif', webp: 'image/webp'
}

/**
 * Data URI of a resolved internal image part in a supported raster format,
 * or null. The bytes are the checksummed package part, never fetched.
 */
function previewDataUrl(part: OoxmlZipPart): string | null {
  const mediaType = PREVIEW_MEDIA_TYPES[(part.name.split('.').pop() || '').toLowerCase()]
  if (!mediaType || !part.data.length || part.data.length > MAX_PREVIEW_BYTES) return null
  return dataUrl(part.data, mediaType)
}

/** Resolve an image relationship id to a preview data URI (internal only). */
function resolvePreview(ctx: ImagePackageContext, element: XmlNode, relationshipId: string | undefined): {
  binding: WordInlineObjectPart; preview: string
} | null {
  const resolved = resolveObjectRelationship(ctx, element, relationshipId, IMAGE_RELATIONSHIP_TYPES, isMediaPartName)
  if (!resolved) return null
  const preview = previewDataUrl(resolved.part)
  return preview ? { binding: partBinding(resolved), preview } : null
}

/** VML namespace for legacy `v:imagedata` preview references. */
const VML_NAMESPACES = new Set(['urn:schemas-microsoft-com:vml'])

// ─── SmartArt data-model capture and bounded editing ─────────────────────

/** SmartArt node-text budgets; beyond them the diagram stays read-only. */
const MAX_DIAGRAM_NODES = 128
const MAX_DIAGRAM_TEXT = 240

/**
 * Captured SmartArt node texts: the concatenated `a:t` runs of every
 * `dgm:pt` inside the data model's `dgm:ptLst`, in document order. Returns
 * null when the part is unparseable or exceeds the budgets (the diagram then
 * carries provenance only, no edit surface).
 */
function captureDiagramNodeTexts(bytes: Buffer): string[] | null {
  let root: XmlNode
  try {
    const parsed = parseXml(bytes.toString('utf8'))
    const roots = parsed.children.filter(node => 'attribs' in node)
    if (roots.length !== 1 || localOf(roots[0], DIAGRAM_NAMESPACES) !== 'dataModel') return null
    root = roots[0]
  } catch {
    return null
  }
  const pointLists = descendants(root).filter(node => localOf(node, DIAGRAM_NAMESPACES) === 'ptLst')
  if (pointLists.length !== 1) return pointLists.length === 0 ? [] : null
  const points = descendants(pointLists[0]).filter(node => localOf(node, DIAGRAM_NAMESPACES) === 'pt' &&
    !('attribs' in node && node.attribs.type === 'doc' &&
      !descendants(node).some(child => localOf(child, DRAWING_ML_NAMESPACES) === 't')))
  if (points.length > MAX_DIAGRAM_NODES) return null
  const texts: string[] = []
  for (const point of points) {
    const value = descendants(point).filter(node => localOf(node, DRAWING_ML_NAMESPACES) === 't')
      .map(node => textOf(node)).join('')
    if (value.length > MAX_DIAGRAM_TEXT || /[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/.test(value)) return null
    texts.push(value)
  }
  return texts
}

/** Every `a:t` text of a diagram drawing part, in document order. */
function diagramDrawingTexts(bytes: Buffer): string[] | null {
  try {
    const parsed = parseXml(bytes.toString('utf8'))
    const root = parsed.children.find(node => 'attribs' in node)
    if (!root) return null
    return descendants(root).filter(node => localOf(node, DRAWING_ML_NAMESPACES) === 't').map(node => textOf(node))
  } catch {
    return null
  }
}

/**
 * Bounded re-text of the SmartArt node texts: each `dgm:pt`'s `a:t` runs are
 * rewritten with the new node text (first run takes the text, any further
 * runs are blanked — structure, formatting and element order are never
 * touched). `dgm:pt` elements without `a:t` runs may only receive empty
 * text. Returns the replacement part bytes.
 */
function applyDiagramNodeTexts(xml: string, nodeTexts: string[]): string {
  const parsed = parseXml(xml)
  const root = parsed.children.find(node => 'attribs' in node)
  if (!root || localOf(root, DIAGRAM_NAMESPACES) !== 'dataModel') throw new Error('Word diagram part is unsupported')
  const pointLists = descendants(root).filter(node => localOf(node, DIAGRAM_NAMESPACES) === 'ptLst')
  if (pointLists.length !== 1) throw new Error('Word diagram data model requires exactly one point list')
  const points = descendants(pointLists[0]).filter(node => localOf(node, DIAGRAM_NAMESPACES) === 'pt' &&
    !('attribs' in node && node.attribs.type === 'doc' &&
      !descendants(node).some(child => localOf(child, DRAWING_ML_NAMESPACES) === 't')))
  if (points.length !== nodeTexts.length) throw new Error('Word diagram node edits must address every captured node')
  const edits: Array<{ start: number; end: number; value: string }> = []
  points.forEach((point, index) => {
    const value = nodeTexts[index]
    if (value.length > MAX_DIAGRAM_TEXT || /[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/.test(value)) {
      throw new Error('Word diagram node text is invalid or exceeds its limit')
    }
    const runs = descendants(point).filter(node => localOf(node, DRAWING_ML_NAMESPACES) === 't')
    if (!runs.length) {
      if (value) throw new Error('Word diagram node has no captured text run to edit')
      return
    }
    runs.forEach((run, runIndex) => {
      const fragment = xml.slice(run.startIndex!, run.endIndex! + 1)
      const opening = fragment.match(/^<[^>]+>/)?.[0]
      if (!opening) throw new Error('Word diagram XML range unavailable')
      edits.push({ start: run.startIndex!, end: run.endIndex! + 1,
        value: `${opening.replace(/\/>$/, '>')}${runIndex === 0 ? escapeText(value) : ''}</${'name' in run ? run.name : 'a:t'}>` })
    })
  })
  edits.sort((left, right) => right.start - left.start)
  let output = xml
  for (const change of edits) output = output.slice(0, change.start) + change.value + output.slice(change.end)
  return output
}

/**
 * Bounded re-text of a paired cached drawing part: every node text that
 * occurs exactly once as a whole `a:t` run is replaced; anything else throws
 * (the caller then leaves the drawing part flagged stale and untouched).
 */
function applyDiagramDrawingTexts(xml: string, previous: string[], next: string[]): string {
  const parsed = parseXml(xml)
  const root = parsed.children.find(node => 'attribs' in node)
  if (!root) throw new Error('Word diagram drawing part is unsupported')
  const runs = descendants(root).filter(node => localOf(node, DRAWING_ML_NAMESPACES) === 't')
  const edits: Array<{ start: number; end: number; value: string }> = []
  previous.forEach((oldText, index) => {
    if (oldText === next[index] || !oldText) return
    const matches = runs.filter(run => textOf(run) === oldText)
    if (matches.length !== 1) throw new Error('Word diagram drawing text is missing or ambiguous')
    const fragment = xml.slice(matches[0].startIndex!, matches[0].endIndex! + 1)
    const opening = fragment.match(/^<[^>]+>/)?.[0]
    if (!opening) throw new Error('Word diagram drawing XML range unavailable')
    edits.push({ start: matches[0].startIndex!, end: matches[0].endIndex! + 1,
      value: `${opening.replace(/\/>$/, '>')}${escapeText(next[index])}</${'name' in matches[0] ? matches[0].name : 'a:t'}>` })
  })
  edits.sort((left, right) => right.start - left.start)
  let output = xml
  for (const change of edits) output = output.slice(0, change.start) + change.value + output.slice(change.end)
  return output
}

/** Drawing-part pairing: `word/diagrams/drawingN.xml` for `dataN.xml`. */
const diagramDrawingPartName = (dataPartName: string): string | null => {
  const match = dataPartName.match(/^word\/diagrams\/data(\d+)\.xml$/)
  return match ? `word/diagrams/drawing${match[1]}.xml` : null
}

/**
 * Render the four OOXML SmartArt parts (`data`, `layout`, `quickStyle`, `colors`)
 * for an authored SmartArt diagram with bounded node texts.
 */
function renderAuthoredDiagramParts(nodeTexts: string[]): {
  data: Buffer; layout: Buffer; quickStyle: Buffer; colors: Buffer
} {
  if (!Array.isArray(nodeTexts) || nodeTexts.length === 0 || nodeTexts.length > MAX_DIAGRAM_NODES) {
    throw new Error('Invalid authored Word diagram node texts')
  }
  const points: string[] = ['<dgm:pt modelId="0" type="doc"/>']
  const connections: string[] = []
  nodeTexts.forEach((value, index) => {
    assertXmlText(value)
    if (typeof value !== 'string' || value.length > MAX_DIAGRAM_TEXT ||
      /[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/.test(value)) {
      throw new Error('Word diagram node text is invalid or exceeds its limit')
    }
    const modelId = index + 1
    points.push(`<dgm:pt modelId="${modelId}"><dgm:t><a:bodyPr/><a:lstStyle/><a:p><a:r><a:t>${escapeText(value)}</a:t></a:r></a:p></dgm:t></dgm:pt>`)
    connections.push(`<dgm:cxn modelId="${1000 + index}" type="parOf" srcId="0" destId="${modelId}" srcOrd="${index}" destOrd="0"/>`)
  })
  const dataXml = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>` +
    `<dgm:dataModel xmlns:dgm="http://schemas.openxmlformats.org/drawingml/2006/diagram" xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main">` +
    `<dgm:ptLst>${points.join('')}</dgm:ptLst><dgm:cxnLst>${connections.join('')}</dgm:cxnLst><dgm:bg/><dgm:whole/></dgm:dataModel>`
  const layoutXml = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>` +
    `<dgm:layoutDef xmlns:dgm="http://schemas.openxmlformats.org/drawingml/2006/diagram" uniqueId="urn:lexicon:diagram:vertical-list">` +
    `<dgm:title val="Vertical list"/><dgm:layoutNode name="diagram">` +
    `<dgm:alg type="lin"><dgm:param type="linDir" val="fromT"/></dgm:alg><dgm:shape type="none"/>` +
    `<dgm:presOf axis="self" ptType="doc"/><dgm:forEach name="nodes" axis="ch" ptType="node">` +
    `<dgm:layoutNode name="node" styleLbl="node0"><dgm:alg type="tx"/><dgm:shape type="rect"/>` +
    `<dgm:presOf axis="self" ptType="node"/></dgm:layoutNode></dgm:forEach><dgm:constrLst>` +
    `<dgm:constr type="w" for="ch" refType="w" refFor="self" fact="1"/>` +
    `<dgm:constr type="h" for="ch" refType="h" refFor="self" fact="${1 / nodeTexts.length}"/>` +
    `</dgm:constrLst></dgm:layoutNode></dgm:layoutDef>`
  const quickStyleXml = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>` +
    `<dgm:styleDef xmlns:dgm="http://schemas.openxmlformats.org/drawingml/2006/diagram" xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main" uniqueId="urn:lexicon:diagram:style">` +
    `<dgm:styleLbl name="node0"><dgm:style><a:lnRef idx="1"><a:schemeClr val="accent1"/></a:lnRef>` +
    `<a:fillRef idx="2"><a:schemeClr val="accent1"/></a:fillRef><a:effectRef idx="0"><a:schemeClr val="accent1"/></a:effectRef>` +
    `<a:fontRef idx="minor"><a:schemeClr val="lt1"/></a:fontRef></dgm:style></dgm:styleLbl></dgm:styleDef>`
  const colorsXml = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>` +
    `<dgm:colorsDef xmlns:dgm="http://schemas.openxmlformats.org/drawingml/2006/diagram" xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main" uniqueId="urn:lexicon:diagram:colors">` +
    `<dgm:styleLbl name="node0"><dgm:fillClrLst meth="repeat"><a:schemeClr val="accent1"/></dgm:fillClrLst>` +
    `<dgm:txFillClrLst meth="repeat"><a:schemeClr val="lt1"/></dgm:txFillClrLst></dgm:styleLbl></dgm:colorsDef>`
  return {
    data: Buffer.from(dataXml, 'utf8'),
    layout: Buffer.from(layoutXml, 'utf8'),
    quickStyle: Buffer.from(quickStyleXml, 'utf8'),
    colors: Buffer.from(colorsXml, 'utf8')
  }
}

/**
 * Render an inline `<w:r><w:drawing>...</w:drawing></w:r>` run for an authored
 * SmartArt diagram referencing its four diagram relationships (`dm`, `lo`, `qs`, `cs`).
 */
function renderAuthoredDiagramDrawingRunXml(options: {
  docPrId: number
  docPrName?: string | null
  relationshipIds: [string, string, string, string]
  cx?: number
  cy?: number
}): string {
  const cx = options.cx && Number.isInteger(options.cx) && options.cx > 0 ? options.cx : 4572000
  const cy = options.cy && Number.isInteger(options.cy) && options.cy > 0 ? options.cy : 2743200
  const docPrName = options.docPrName && options.docPrName.trim() ? options.docPrName.trim() : `Diagram ${options.docPrId}`
  assertXmlText(docPrName)
  const [dm, lo, qs, cs] = options.relationshipIds
  return `<w:r><w:drawing>` +
    `<wp:inline distT="0" distB="0" distL="0" distR="0" xmlns:wp="http://schemas.openxmlformats.org/drawingml/2006/wordprocessingDrawing">` +
    `<wp:extent cx="${cx}" cy="${cy}"/>` +
    `<wp:docPr id="${options.docPrId}" name="${escapeXml(docPrName)}"/>` +
    `<a:graphic xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main">` +
    `<a:graphicData uri="http://schemas.openxmlformats.org/drawingml/2006/diagram">` +
    `<dgm:relIds xmlns:dgm="http://schemas.openxmlformats.org/drawingml/2006/diagram" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships" r:dm="${escapeXml(dm)}" r:lo="${escapeXml(lo)}" r:qs="${escapeXml(qs)}" r:cs="${escapeXml(cs)}"/>` +
    `</a:graphicData></a:graphic></wp:inline></w:drawing></w:r>`
}

// ─── Exact byte ranges of captured source slots ───────────────────────────

const nodeBounds = (node: XmlNode): { start: number; end: number } => {
  if (!('name' in node) || node.startIndex === null || node.endIndex === null) {
    throw new Error('Word source range unavailable')
  }
  return { start: node.startIndex, end: node.endIndex }
}

/**
 * The owning package part xml of one captured byte range, proven the same way
 * `ownerPartOf` proves element ownership: the opening tag must sit at the
 * recorded offset in exactly one candidate part, and the range must end on a
 * `>` byte. Returns null when the owner is ambiguous (fail closed).
 */
function ownerXmlOf(element: XmlNode, start: number, end: number, ctx: ImagePackageContext): string | null {
  if (!('name' in element) || start < 0 || end < start) return null
  const tag = '<' + element.name
  const matches = ctx.parts.filter(part => {
    if (/\.rels$/i.test(part.name)) return false
    const xml = part.data.toString('utf8')
    if (xml.length <= end || xml.length <= start + tag.length) return false
    if (xml[end] !== '>') return false
    return xml.slice(start, start + tag.length) === tag
  })
  return matches.length === 1 ? matches[0].data.toString('utf8') : null
}

/** sha256 of one captured inclusive byte range, or null when unprovable. */
function rangeChecksum(element: XmlNode, start: number, end: number, ctx: ImagePackageContext): string | null {
  const xml = ownerXmlOf(element, start, end, ctx)
  return xml === null ? null : digest(Buffer.from(xml.slice(start, end + 1), 'utf8'))
}

/** Every `w:t` (cached field result) descendant of the given nodes. */
function textDescendants(nodes: XmlNode[]): XmlNode[] {
  const result: XmlNode[] = []
  const walk = (node: XmlNode): void => {
    if (name(node) === 'w:t') { result.push(node); return }
    children(node).forEach(walk)
  }
  nodes.forEach(walk)
  return result
}

/**
 * Structure pin for a captured field frame: the exact frame bytes with the
 * text of every cached-result `w:t` blanked. The instruction (`w:instrText`),
 * the field character structure and every other byte stay pinned, while the
 * cached display text remains owned by the existing field-catalog operation.
 */
function fieldShapeChecksum(xml: string, start: number, end: number, nodes: XmlNode[]): string {
  let fragment = xml.slice(start, end + 1)
  const blanks = textDescendants(nodes).sort((left, right) => right.startIndex! - left.startIndex!)
  for (const node of blanks) {
    const opening = raw(xml, node).match(/^<[^>]+>/)?.[0]
    if (!opening) throw new Error('Word field text range unavailable')
    const tag = 'name' in node ? node.name : 'w:t'
    const blank = `${opening.replace(/\/>$/, '>')}</${tag}>`
    fragment = fragment.slice(0, node.startIndex! - start) + blank + fragment.slice(node.endIndex! + 1 - start)
  }
  return digest(Buffer.from(fragment, 'utf8'))
}

/** One immutable typed source slot binding (no parts, no relationships). */
function slotDescriptor(kind: WordInlineObjectKind, childOrdinal: number, start: number, end: number,
  extra: Partial<WordInlineObject>): SlotDescriptor {
  const binding: WordInlineObject = { version: 1, kind, childOrdinal, docPrId: null, docPrName: null,
    relationshipIds: [], parts: [], ...extra }
  if (!isWordInlineObject(binding)) throw new Error('Invalid Word source slot binding')
  return { kind: 'slot', childOrdinal, binding, range: { start, end } }
}

/** One whole-node zero-output marker slot (bookmark, comment range, break). */
function markerSlot(node: XmlNode, childOrdinal: number, role: WordMarkerRole,
  ctx: ImagePackageContext): SlotDescriptor | null {
  const { start, end } = nodeBounds(node)
  const checksum = rangeChecksum(node, start, end, ctx)
  if (checksum === null) return null
  return slotDescriptor('marker', childOrdinal, start, end,
    { marker: { version: 1, role, checksum } })
}

/** Bounded inspection text for field cached results and revision wrappers. */
const MAX_SLOT_TEXT = 1024
const boundedSlotText = (value: string): string | undefined =>
  value.length <= MAX_SLOT_TEXT && !/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/.test(value) ? value : undefined

/** One whole-node tracked-change wrapper slot. */
function revisionSlot(node: XmlNode, childOrdinal: number, change: WordRevisionChange,
  ctx: ImagePackageContext): SlotDescriptor | null {
  const { start, end } = nodeBounds(node)
  const checksum = rangeChecksum(node, start, end, ctx)
  if (checksum === null) return null
  // Inspection-only copy of the wrapped text (accept/reject stays owned by
  // the annotation catalog).
  const text = boundedSlotText(descendants(node).filter(child => name(child) === 'w:t')
    .map(child => textOf(child)).join(''))
  return slotDescriptor('revision', childOrdinal, start, end,
    { revision: { version: 1, change, checksum, ...(text !== undefined ? { text } : {}) } })
}

/** One field frame slot (`w:fldSimple`, or the run range of a complex frame). */
function fieldSlot(nodes: XmlNode[], childOrdinal: number, form: 'simple' | 'complex', locked: boolean,
  ctx: ImagePackageContext): SlotDescriptor | null {
  const first = nodes[0]
  const last = nodes[nodes.length - 1]
  if (!first || !last) return null
  const start = first.startIndex
  const end = last.endIndex
  if (start === null || end === null) return null
  const xml = ownerXmlOf(first, start, end, ctx)
  if (xml === null) return null
  // Inspection-only copy of the cached result text; the field-catalog
  // operation remains the only writer of a field's display text.
  const cachedText = boundedSlotText(textDescendants(nodes).map(node => textOf(node)).join(''))
  return slotDescriptor('field', childOrdinal, start, end,
    { field: { version: 1, form, locked, shapeChecksum: fieldShapeChecksum(xml, start, end, nodes),
      ...(cachedText !== undefined ? { cachedText } : {}) } })
}

// ─── Object classification ────────────────────────────────────────────────

interface ObjectElement {
  kind: WordInlineObjectKind
  /** The object payload element (`w:drawing`, `w:object`, or the math element). */
  element: XmlNode
  docPrId: number | null
  docPrName: string | null
  relationshipIds: string[]
  equation?: EquationCapture
  /** Captured drawing frame kind, for picture provenance. */
  frame?: 'inline' | 'anchor'
}

function boundedIdentity(value: string | undefined): string | null {
  if (value === undefined) return null
  return value.length > 0 && value.length <= MAX_ALT_IDENTITY && !/[\u0000-\u001F\u007F]/.test(value) ? value : null
}

function drawingIdentity(frame: XmlNode): { docPrId: number | null; docPrName: string | null } {
  const docPr = descendants(frame).find(node => localOf(node, WORDPROCESSING_DRAWING_NAMESPACES) === 'docPr')
  if (!docPr || !('attribs' in docPr)) return { docPrId: null, docPrName: null }
  const rawId = docPr.attribs.id
  const id = rawId !== undefined && /^\d{1,7}$/.test(rawId) && Number(rawId) > 0 ? Number(rawId) : null
  return { docPrId: id, docPrName: boundedIdentity(docPr.attribs.name) }
}

/** Classify a `w:drawing` frame as chart / diagram / embedded, or null. */
function classifyDrawing(drawing: XmlNode): ObjectElement | null {
  // Any linked drawing relationship refuses: links are never resolved.
  if (descendants(drawing).some(node => relationshipAttributes(node).some(entry => entry.local === 'link'))) return null
  const frames = descendants(drawing).filter(node =>
    ['inline', 'anchor'].includes(localOf(node, WORDPROCESSING_DRAWING_NAMESPACES) || ''))
  if (frames.length !== 1) return null
  const frame = frames[0]
  const graphics = descendants(frame).filter(node => localOf(node, DRAWING_ML_NAMESPACES) === 'graphic')
  if (graphics.length !== 1) return null
  const data = descendants(graphics[0]).filter(node => localOf(node, DRAWING_ML_NAMESPACES) === 'graphicData')
  if (data.length !== 1) return null
  const payload = elements(data[0])
  if (payload.length !== 1) return null
  const target = payload[0]
  const identity = drawingIdentity(frame)
  const relationships = relationshipAttributes(target)
  const ids = relationships.map(entry => entry.value)
  const chart = localOf(target, new Set(['http://schemas.openxmlformats.org/drawingml/2006/chart',
    'http://purl.oclc.org/ooxml/drawingml/chart']))
  if (chart === 'chart' && ids.length === 1) {
    return { kind: 'chart', element: drawing, relationshipIds: ids, ...identity }
  }
  if (localOf(target, DIAGRAM_NAMESPACES) === 'relIds') {
    const quartets = relationships.filter(entry => ['dm', 'lo', 'qs', 'cs'].includes(entry.local))
    if (quartets.length !== 4) return null
    return { kind: 'diagram', element: drawing,
      relationshipIds: ['dm', 'lo', 'qs', 'cs'].map(key => quartets.find(entry => entry.local === key)!.value), ...identity }
  }
  if (localOf(target, OFFICE_NAMESPACES) === 'OLEObject' && ids.length === 1) {
    return { kind: 'embedded', element: drawing, relationshipIds: ids, ...identity }
  }
  if (localOf(target, PICTURE_NAMESPACES) === 'pic') {
    // A picture frame is the only supported drawing that is not an OLE or
    // chart payload: it is captured as a read-only picture slot so a paragraph
    // mixing it with equations/fields/revisions stays addressable. The image
    // relationship sits on the `a:blip` fill, not on the graphic frame, so it
    // is collected from the frame's descendants. Multiple distinct embedded
    // targets (for example an SVG plus its raster fallback) refuse.
    const embeds = Array.from(new Set(descendants(drawing).flatMap(node => relationshipAttributes(node))
      .filter(entry => entry.local === 'embed').map(entry => entry.value)))
    if (embeds.length !== 1) return null
    return { kind: 'drawing', element: drawing, relationshipIds: embeds, ...identity,
      frame: localOf(frame, WORDPROCESSING_DRAWING_NAMESPACES) === 'anchor' ? 'anchor' : 'inline' }
  }
  // Unsupported graphic frames stay preserved.
  return null
}

/** Classify a legacy `w:object` (VML frame carrying an OLE payload). */
function classifyLegacyObject(object: XmlNode): ObjectElement | null {
  const ole = descendants(object).filter(node => localOf(node, OFFICE_NAMESPACES) === 'OLEObject')
  if (ole.length !== 1) return null
  const relationships = relationshipAttributes(ole[0])
  if (relationships.some(entry => entry.local === 'link')) return null
  const ids = relationships.filter(entry => entry.local === 'id').map(entry => entry.value)
  if (ids.length !== 1) return null
  // The VML preview image relationship stays part of the preserved run bytes;
  // it is recorded for provenance completeness but never resolved as a part.
  const preview = descendants(object).flatMap(node => relationshipAttributes(node))
    .filter(entry => entry.local === 'id' && !ids.includes(entry.value)).map(entry => entry.value)
  return { kind: 'embedded', element: object, docPrId: null, docPrName: null, relationshipIds: [...ids, ...preview] }
}

/** Classify one paragraph child payload as a supported object, or null. */
function classifyObjectPayload(payload: XmlNode, ctx: ImagePackageContext): ObjectElement | null {
  if (mathLocal(payload) !== null) {
    const equation = captureEquation(payload)
    return equation ? { kind: 'equation', element: payload, docPrId: null, docPrName: null,
      relationshipIds: [], equation } : null
  }
  if (name(payload) === 'w:drawing') return classifyDrawing(payload)
  if (name(payload) === 'w:object') return classifyLegacyObject(payload)
  return null
}

/** Build the verified provenance binding for one classified object. */
function objectBinding(classified: ObjectElement, childOrdinal: number, ctx: ImagePackageContext): WordInlineObject | null {
  if (classified.relationshipIds.length > 8) return null
  const base = { version: 1 as const, kind: classified.kind, childOrdinal,
    docPrId: classified.docPrId, docPrName: classified.docPrName,
    relationshipIds: classified.relationshipIds, parts: [] as WordInlineObjectPart[] }
  if (classified.kind === 'equation') {
    const equation = classified.equation!
    return { ...base, equation: { version: 1, runCount: equation.runCount, shapeChecksum: equation.shapeChecksum,
      ...(equation.readOnly ? { readOnly: true as const } : {}),
      ...(equation.tokens ? { tokens: equation.tokens } : {}),
      ...(equation.tree ? { tree: equation.tree } : {}) } }
  }
  if (classified.kind === 'chart') {
    const resolved = resolveObjectRelationship(ctx, classified.element, classified.relationshipIds[0],
      CHART_RELATIONSHIP_TYPES, isChartPartName)
    if (!resolved) return null
    const capture = captureChartProvenance(resolved.part.data)
    if (!capture) return null
    return { ...base, parts: [partBinding(resolved)], chart: { version: 1,
      relationshipId: resolved.relationshipId, partName: resolved.partName,
      byteLength: resolved.part.data.length, checksum: digest(resolved.part.data),
      seriesCount: capture.seriesCount, pointCount: capture.pointCount, externalData: capture.externalData,
      ...(capture.chartType ? { chartType: capture.chartType } : {}),
      ...(capture.title !== undefined ? { title: capture.title } : {}),
      ...(capture.series ? { series: capture.series } : {}),
      ...(capture.svg ? { svg: capture.svg } : {}) } }
  }
  if (classified.kind === 'diagram') {
    const parts = classified.relationshipIds.map(id =>
      resolveObjectRelationship(ctx, classified.element, id, DIAGRAM_RELATIONSHIP_TYPES, isDiagramPartName))
    if (parts.some(part => !part)) return null
    const resolvedParts = parts as ResolvedPart[]
    const binding: WordInlineObject = { ...base, parts: resolvedParts.map(part => partBinding(part)) }
    // Bounded node-text capture from the data part; the paired cached drawing
    // part (same numeric suffix) is pinned and proven text-synced or flagged.
    const dataPart = resolvedParts.find(part => /\/diagramData$/.test(part.relationshipType))
    const nodeTexts = dataPart ? captureDiagramNodeTexts(dataPart.part.data) : null
    if (dataPart && nodeTexts) {
      const drawingName = diagramDrawingPartName(dataPart.partName)
      const drawingPart = drawingName ? ctx.parts.find(part => part.name === drawingName) : undefined
      const drawingParts = drawingPart
        ? [{ partName: drawingPart.name, byteLength: drawingPart.data.length, checksum: digest(drawingPart.data) }]
        : []
      const drawingTexts = drawingPart ? diagramDrawingTexts(drawingPart.data) : null
      const drawingSynced = !!drawingPart && drawingTexts !== null && nodeTexts.length > 0 &&
        nodeTexts.every(value => !value || drawingTexts.filter(candidate => candidate === value).length === 1)
      binding.diagram = { version: 1, nodeTexts, drawingParts, drawingSynced }
    }
    return binding
  }
  if (classified.kind === 'drawing') {
    const resolved = resolveObjectRelationship(ctx, classified.element, classified.relationshipIds[0],
      IMAGE_RELATIONSHIP_TYPES, isMediaPartName)
    if (!resolved) return null
    const { start, end } = nodeBounds(classified.element)
    const owner = ownerXmlOf(classified.element, start, end, ctx)
    if (owner === null) return null
    // Bounded alt-text/extent capture and the checksummed preview image.
    const docPr = descendants(classified.element).find(node =>
      localOf(node, WORDPROCESSING_DRAWING_NAMESPACES) === 'docPr')
    const extent = descendants(classified.element).find(node =>
      localOf(node, WORDPROCESSING_DRAWING_NAMESPACES) === 'extent')
    const emu = (value: string | undefined): number | null =>
      value !== undefined && /^\d{1,8}$/.test(value) && Number(value) > 0 ? Number(value) : null
    const boundedAlt = (value: string | undefined): string | null =>
      value !== undefined && value.length <= 500 && !/[\u0000-\u001F\u007F]/.test(value) ? value : null
    const preview = previewDataUrl(resolved.part)
    return { ...base, parts: [partBinding(resolved)], drawing: { version: 1,
      frame: classified.frame ?? 'inline',
      checksum: digest(Buffer.from(owner.slice(start, end + 1), 'utf8')),
      ...(docPr && 'attribs' in docPr ? { descr: boundedAlt(docPr.attribs.descr), title: boundedAlt(docPr.attribs.title) } : {}),
      ...(extent && 'attribs' in extent ? { cx: emu(extent.attribs.cx), cy: emu(extent.attribs.cy) } : {}),
      ...(preview ? { preview } : {}) } }
  }
  const resolved = resolveObjectRelationship(ctx, classified.element, classified.relationshipIds[0],
    OLE_RELATIONSHIP_TYPES, isEmbeddedPartName)
  if (!resolved) return null
  const capture = captureEmbeddedProvenance(resolved.part)
  if (!capture) return null
  const oleObject = descendants(classified.element).find(node => localOf(node, OFFICE_NAMESPACES) === 'OLEObject')
  const progId = oleObject && 'attribs' in oleObject ? boundedProgId(oleObject.attribs.ProgID) : undefined
  const drawAspect = oleObject && 'attribs' in oleObject ? boundedDrawAspect(oleObject.attribs.DrawAspect) : undefined
  // Verified preview: the checksummed internal image the frame displays
  // (`v:imagedata` on legacy VML objects, the blip fill on drawing frames).
  const parts = [partBinding(resolved)]
  let preview: string | null = null
  const previewIds = [
    ...descendants(classified.element).filter(node => localOf(node, VML_NAMESPACES) === 'imagedata')
      .flatMap(node => relationshipAttributes(node)).filter(entry => entry.local === 'id').map(entry => entry.value),
    ...descendants(classified.element).flatMap(node => relationshipAttributes(node))
      .filter(entry => entry.local === 'embed').map(entry => entry.value)
      .filter(id => !classified.relationshipIds.includes(id))
  ]
  for (const id of previewIds) {
    const resolvedPreview = resolvePreview(ctx, classified.element, id)
    if (resolvedPreview) {
      parts.push(resolvedPreview.binding)
      preview = resolvedPreview.preview
      break
    }
  }
  return { ...base, parts, embedded: { version: 1,
    relationshipId: resolved.relationshipId, partName: resolved.partName,
    byteLength: capture.byteLength, checksum: capture.checksum, ...(progId ? { progId } : {}),
    ...(drawAspect ? { drawAspect } : {}), ...(preview ? { preview } : {}) } }
}

// ─── Paragraph description (import + compile share this) ──────────────────

interface TextDescriptor { kind: 'text'; run: XmlNode; ordinal: number; text: string; marks: RunMark[] }
interface MarkDescriptor { kind: 'mark'; run: XmlNode; ordinal: number }
interface ObjectDescriptor { kind: 'object'; child: XmlNode; element: XmlNode; childOrdinal: number
  binding: WordInlineObject; equationText: string | null }
/**
 * An immutable typed source slot: captured non-object content (pictures,
 * fields, tracked changes, markers) that is preserved byte-for-byte and is
 * never edited by this adapter.
 */
interface SlotDescriptor { kind: 'slot'; childOrdinal: number; binding: WordInlineObject
  /** Inclusive byte range of the slot in its owning package part. */
  range: { start: number; end: number } }
type Descriptor = TextDescriptor | MarkDescriptor | ObjectDescriptor | SlotDescriptor
/** Descriptors paired 1:1 with a model `wordObject` node. */
type ObjectLikeDescriptor = ObjectDescriptor | SlotDescriptor
const isObjectLike = (descriptor: Descriptor): descriptor is ObjectLikeDescriptor =>
  descriptor.kind === 'object' || descriptor.kind === 'slot'

/** Flag marks (bold/italic/underline/strike) present on a captured run. */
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

/** Imported marks for a text run: flags + textStyle + wordRun provenance. */
const importTextMarks = (run: XmlNode, ordinal: number): RunMark[] =>
  [...flagMarks(run), ...importRunStyle(run), { type: WORD_RUN_MARK, attrs: { runOrdinal: ordinal } }]

/** Payload children of a run: everything but its `w:rPr`. */
const runPayload = (run: XmlNode): XmlNode[] => elements(run).filter(node => name(node) !== 'w:rPr')

/**
 * The `w:fldChar@fldCharType` of a run whose only payload is a `w:fldChar`
 * (`''` when the attribute is missing, which refuses). Returns null when the
 * run is not a field character run at all.
 */
function runFieldCharType(run: XmlNode): string | null {
  const payload = runPayload(run)
  if (payload.length !== 1 || name(payload[0]) !== 'w:fldChar') return null
  return attribute(payload[0], 'fldCharType') ?? ''
}

const isTruthyFlag = (value: string | undefined): boolean => ['1', 'true', 'on'].includes(value || '')
/** `w:fldLock` on a `w:fldChar` / `w:fldSimple` element (prefixed or bare). */
function lockedFlag(node: XmlNode): boolean {
  if (!('attribs' in node)) return false
  return isTruthyFlag(attribute(node, 'fldLock') ?? node.attribs.fldLock)
}

/** `w:fldLock` on a run whose only payload is a `w:fldChar`. */
function fieldCharLocked(run: XmlNode): boolean {
  const payload = runPayload(run)
  return payload.length === 1 && name(payload[0]) === 'w:fldChar' && lockedFlag(payload[0])
}

/** True when a run carries only `w:instrText` (the field instruction). */
const isInstructionRun = (run: XmlNode): boolean => {
  const payload = runPayload(run)
  return payload.length === 1 && name(payload[0]) === 'w:instrText'
}

interface FieldFrame {
  /** Index of the closing `w:fldChar fldCharType="end"` run. */
  end: number
  /** Number of runs the frame spans. */
  runs: number
  /** `w:fldLock` of the frame's opening field character. */
  locked: boolean
  nodes: XmlNode[]
}

/**
 * Scan one complete complex field frame starting at `content[from]` (a run
 * whose `w:fldChar` is `begin`). Instruction runs may only appear before the
 * frame's `separate`; runs after it are the cached result and stay inside the
 * captured bytes. Nesting must balance and the frame must close inside the
 * paragraph. Anything else refuses, so an ambiguous frame is never captured as
 * a slot.
 */
function complexFieldFrame(content: XmlNode[], from: number): FieldFrame | null {
  let depth = 0
  let separated = false
  let locked = false
  const nodes: XmlNode[] = []
  for (let index = from; index < content.length; index++) {
    if (index - from > MAX_PARAGRAPH_CHILDREN) return null
    const child = content[index]
    if (name(child) !== 'w:r') return null
    const type = runFieldCharType(child)
    if (type === null) {
      if (isInstructionRun(child)) {
        if (separated) return null
      } else if (!separated) return null
    } else {
      if (!['begin', 'separate', 'end'].includes(type)) return null
      if (type === 'begin') {
        depth++
        if (depth === 1) locked = fieldCharLocked(child)
      } else if (type === 'separate') {
        if (depth === 1) separated = true
      } else {
        depth--
      }
    }
    nodes.push(child)
    if (depth === 0) return { end: index, runs: nodes.length, locked, nodes }
  }
  return null
}

/** Zero-output marker role of a single-payload run, or null. */
function runMarkerRole(payload: XmlNode): WordMarkerRole | null {
  const tag = name(payload)
  if (tag === 'w:commentReference') return 'commentReference'
  if (tag === 'w:cr') return 'lineBreak'
  if (tag !== 'w:br') return null
  // Page/column/clear breaks carry layout semantics: preserved, never modeled.
  const type = attribute(payload, 'type')
  return !type || type === 'textWrapping' ? 'lineBreak' : null
}

/** True when the paragraph holds a drawing/object/math payload worth modeling. */
function hasObjectPayload(content: XmlNode[]): boolean {
  return content.some(child => {
    if (mathLocal(child) !== null) return true
    if (name(child) !== 'w:r') return false
    return runPayload(child).some(payload => name(payload) === 'w:drawing' ||
      name(payload) === 'w:object' || mathLocal(payload) !== null)
  })
}

/** True when the paragraph holds a field or revision slot payload (table cells / note bodies). */
function hasSlotPayload(content: XmlNode[]): boolean {
  return content.some(child =>
    Boolean(MARKER_TAGS[name(child)]) ||
    Boolean(REVISION_WRAPPERS[name(child)]) ||
    name(child) === 'w:fldSimple' ||
    (name(child) === 'w:r' && (runFieldCharType(child) === 'begin' || runPayload(child).some(node => runMarkerRole(node) !== null))))
}

/**
 * Describe a captured paragraph as text / note-mark / object / source-slot
 * descriptors. Returns null for anything outside the bounded subset (unknown
 * payloads, page/column breaks, tabs, VML pictures, nested or unclosed field
 * frames, unsupported drawings, unprovable byte ranges, budgets), which keeps
 * the block preservation-only.
 */
function describeObjectParagraph(block: XmlNode, ctx: ImagePackageContext,
  options?: { allowSlotPayloads?: boolean; allowPlainParagraph?: boolean }): Descriptor[] | null {
  if (name(block) !== 'w:p') return null
  const content = elements(block)
  if (!hasObjectPayload(content) &&
    !(options?.allowSlotPayloads && hasSlotPayload(content)) &&
    !options?.allowPlainParagraph) return null
  if (content.some(node => !ALLOWED_PARAGRAPH_CHILDREN.includes(name(node)) &&
    mathLocal(node) === null && !MARKER_TAGS[name(node)] && !REVISION_WRAPPERS[name(node)])) return null
  const descriptors: Descriptor[] = []
  let runOrdinal = -1
  let childOrdinal = -1
  let objects = 0
  for (let index = 0; index < content.length; index++) {
    const child = content[index]
    if (name(child) === 'w:pPr') continue
    if (++childOrdinal > MAX_PARAGRAPH_CHILDREN) return null
    const tag = name(child)
    const markerRole = MARKER_TAGS[tag]
    if (markerRole) {
      const slot = markerSlot(child, childOrdinal, markerRole, ctx)
      if (!slot) return null
      descriptors.push(slot)
      continue
    }
    const revisionChange = REVISION_WRAPPERS[tag]
    if (revisionChange) {
      const slot = revisionSlot(child, childOrdinal, revisionChange, ctx)
      if (!slot) return null
      if (++objects > MAX_PARAGRAPH_OBJECTS) return null
      descriptors.push(slot)
      continue
    }
    if (tag === 'w:fldSimple') {
      const slot = fieldSlot([child], childOrdinal, 'simple', lockedFlag(child), ctx)
      if (!slot) return null
      if (++objects > MAX_PARAGRAPH_OBJECTS) return null
      descriptors.push(slot)
      continue
    }
    if (tag === 'w:r') {
      runOrdinal++
      if (runFieldCharType(child) === 'begin') {
        const frame = complexFieldFrame(content, index)
        if (!frame) return null
        runOrdinal += frame.runs - 1
        const slot = fieldSlot(frame.nodes, childOrdinal, 'complex', frame.locked, ctx)
        if (!slot) return null
        if (++objects > MAX_PARAGRAPH_OBJECTS) return null
        descriptors.push(slot)
        index = frame.end
        continue
      }
      const payload = runPayload(child)
      const runMarker = payload.length === 1 ? runMarkerRole(payload[0]) : null
      if (runMarker) {
        const slot = markerSlot(child, childOrdinal, runMarker, ctx)
        if (!slot) return null
        if (++objects > MAX_PARAGRAPH_OBJECTS) return null
        descriptors.push(slot)
        continue
      }
      const isObjectPayload = payload.length === 1 &&
        (name(payload[0]) === 'w:drawing' || name(payload[0]) === 'w:object' || mathLocal(payload[0]) !== null)
      if (isObjectPayload) {
        const classified = classifyObjectPayload(payload[0], ctx)
        if (!classified) return null
        const binding = objectBinding(classified, childOrdinal, ctx)
        if (!binding) return null
        if (++objects > MAX_PARAGRAPH_OBJECTS) return null
        descriptors.push({ kind: 'object', child, element: payload[0], childOrdinal, binding,
          equationText: classified.equation?.text ?? null })
        continue
      }
      if (payload.length === 1 && ['w:footnoteRef', 'w:endnoteRef'].includes(name(payload[0]))) {
        descriptors.push({ kind: 'mark', run: child, ordinal: runOrdinal })
        continue
      }
      // Only plain text runs (a single w:t, or none) stay editable here.
      if (payload.some(node => name(node) !== 'w:t') || payload.length > 1) return null
      const value = payload.map(node => textOf(node)).join('')
      if (value.length > MAX_RUN_TEXT) return null
      descriptors.push({ kind: 'text', run: child, ordinal: runOrdinal, text: value,
        marks: importTextMarks(child, runOrdinal) })
      continue
    }
    if (mathLocal(child) !== null) {
      const classified = classifyObjectPayload(child, ctx)
      if (!classified) return null
      const binding = objectBinding(classified, childOrdinal, ctx)
      if (!binding) return null
      if (++objects > MAX_PARAGRAPH_OBJECTS) return null
      descriptors.push({ kind: 'object', child, element: child, childOrdinal, binding,
        equationText: classified.equation?.text ?? null })
      continue
    }
    return null
  }
  return descriptors.some(isObjectLike) || options?.allowPlainParagraph ? descriptors : null
}

// ─── Import ───────────────────────────────────────────────────────────────

/**
 * Modeled text of a captured object paragraph fragment: every `w:t` in the
 * fragment that is NOT inside a captured source slot. A field's cached result
 * and the text inside a tracked change belong to their slot, so they are
 * excluded. This lets the note/table compiler identify a paragraph by its
 * modeled text (the same value the model carries) without re-deriving
 * provenance, which is impossible for a fragment detached from its part.
 */
export function objectParagraphModeledText(fragment: string, wordNamespace: string): string {
  const document = parseXml(`<w:document xmlns:w="${escapeXml(wordNamespace)}">${fragment}</w:document>`)
  const root = document.children.find(node => node.type === 'tag')
  const block = root ? elements(root).find(node => name(node) === 'w:p') : undefined
  if (!block) return ''
  const excluded = new Set<XmlNode>()
  const content = elements(block)
  for (let index = 0; index < content.length; index++) {
    const child = content[index]
    if (MARKER_TAGS[name(child)] || REVISION_WRAPPERS[name(child)] || name(child) === 'w:fldSimple') {
      textDescendants([child]).forEach(node => excluded.add(node))
      continue
    }
    if (name(child) !== 'w:r' || runFieldCharType(child) !== 'begin') continue
    const frame = complexFieldFrame(content, index)
    if (!frame) continue
    frame.nodes.forEach(run => textDescendants([run]).forEach(node => excluded.add(node)))
    index = frame.end
  }
  return find(block, 'w:t').filter(node => !excluded.has(node)).map(node => textOf(node)).join('')
}

/** Paragraph helpers owned by the caller (word-fidelity), injected to avoid duplication. */
export interface ObjectParagraphAdapters {
  /** Captured `w:pPr` as canonical paragraph attributes (never invented here). */
  paragraphAttributes(block: XmlNode): Record<string, unknown>
}

export interface ObjectParagraphImportOptions {
  /** Captured top-level block ordinal, or null for a table cell / note paragraph. */
  sourceBlock: number | null
  /** Allow field/revision slot-only paragraphs (used in table cells and note bodies). */
  allowSlotPayloads?: boolean
}

/**
 * Import a paragraph holding at least one source-bound object. Returns null
 * when the paragraph is outside the bounded subset (the caller keeps it as
 * an opaque preserved block, or refuses the containing table).
 */
export function importObjectParagraph(block: XmlNode, options: ObjectParagraphImportOptions,
  ctx: ImagePackageContext, adapters: ObjectParagraphAdapters): ModelNode | null {
  try {
    const descriptors = describeObjectParagraph(block, ctx, { allowSlotPayloads: options.allowSlotPayloads })
    if (!descriptors) return null
    const content: ModelNode[] = []
    for (const descriptor of descriptors) {
      if (descriptor.kind === 'text') {
        if (descriptor.text) content.push({ type: 'text', text: descriptor.text, marks: descriptor.marks })
        continue
      }
      if (isObjectLike(descriptor)) {
        content.push({ type: 'wordObject', attrs: {
          wordObject: descriptor.binding,
          text: descriptor.kind === 'object' && descriptor.binding.kind === 'equation' ? descriptor.equationText : null
        } })
      }
    }
    if (!content.some(node => node.type === 'wordObject')) return null
    return { type: 'paragraph', attrs: { blockId: randomUUID(),
      ...(options.sourceBlock === null ? {} : { wordBlock: options.sourceBlock }),
      ...adapters.paragraphAttributes(block) }, content }
  } catch {
    return null
  }
}

// ─── Compile ──────────────────────────────────────────────────────────────

/** True when a canonical paragraph carries at least one source-bound object. */
export const isObjectParagraphNode = (node: ModelNode | undefined): boolean =>
  !!node && node.type === 'paragraph' && !!node.content?.some(child => child.type === 'wordObject')

const OBJECT_SLOT_NS = 'urn:lexicon:word:inline-objects'
/** Ignorable source metadata keeps residual slots modeled after the last real object is deleted. */
export const isStructuralObjectSource = (block: XmlNode): boolean =>
  'attribs' in block && Object.entries(block.attribs).some(([key, value]) => {
    const [prefix, local] = key.split(':')
    return local === 'slots' && value === '1' && namespace(block, prefix) === OBJECT_SLOT_NS
  })

/**
 * Binding projection that keeps only edit-invariant pins. Capture views that
 * follow an edit (equation tokens/tree, chart caches/svg, diagram node texts,
 * drawing name/extent) are re-derived from the published bytes on reparse, so
 * comparing them directly would reject a legitimate in-memory edit.
 */
const comparableBinding = (binding: WordInlineObject): Record<string, unknown> => {
  const { authored: _authored, ...copy } = binding as unknown as Record<string, unknown>
  if (copy.equation && typeof copy.equation === 'object') {
    const { tokens: _tokens, tree: _tree, ...pinned } = copy.equation as Record<string, unknown>
    copy.equation = pinned
  }
  if (copy.chart && typeof copy.chart === 'object') {
    const { title: _title, series: _series, svg: _svg, ...pinned } = copy.chart as Record<string, unknown>
    copy.chart = pinned
  }
  if (copy.diagram && typeof copy.diagram === 'object') {
    const { nodeTexts: _nodeTexts, drawing: _drawing, ...pinned } = copy.diagram as Record<string, unknown>
    copy.diagram = pinned
  }
  if (copy.drawing && typeof copy.drawing === 'object') {
    const { name: _name, description: _description, extent: _extent,
      descr: _descr, title: _title, cx: _cx, cy: _cy, ...pinned } =
      copy.drawing as Record<string, unknown>
    copy.drawing = pinned
  }
  return copy
}

/**
 * Deep normalization for model comparisons: every wordObject binding is
 * reduced to its edit-invariant pins and any applied `edit` request attr is
 * stripped, so a caller's model (stale capture views) compares equal to a
 * re-import of the published bytes. Other nodes are returned unchanged.
 */
export function withoutVolatileObjectCapture(node: ModelNode): ModelNode {
  const walk = (value: ModelNode): ModelNode => {
    const content = value.content?.map(walk)
    if (value.type !== 'wordObject') {
      if (value.attrs && 'wordObjectStructural' in value.attrs) {
        const nextAttrs = { ...value.attrs }
        delete nextAttrs.wordObjectStructural
        return { ...value, attrs: nextAttrs, ...(content ? { content } : {}) }
      }
      return content ? { ...value, content } : value
    }
    const attrs = { ...(value.attrs || {}) } as Record<string, unknown>
    delete attrs.edit
    if (isWordInlineObject(attrs.wordObject)) attrs.wordObject = comparableBinding(attrs.wordObject)
    return { ...value, attrs, ...(content ? { content } : {}) }
  }
  return walk(node)
}

/** Identity-free canonical comparison of one object paragraph. */
export const comparableObjectParagraph = (node: ModelNode): string => {
  const attrs = { ...node.attrs, blockId: null }
  delete (attrs as Record<string, unknown>).wordObjectStructural
  return JSON.stringify({
    type: node.type,
    attrs,
    content: (node.content || []).map(child => withoutVolatileObjectCapture(child)),
  })
}

/** Validate and normalize model text marks (wordRun provenance included). */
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

const runOrdinalOf = (node: ModelNode): number | null => {
  const mark = (node.marks || []).find(item => (item as RunMark).type === WORD_RUN_MARK) as RunMark | undefined
  if (!mark) return null
  const ordinal = mark.attrs?.runOrdinal
  return Number.isInteger(ordinal) && (ordinal as number) >= 0 ? ordinal as number : null
}

const normalizedMarks = (marks: RunMark[]): string => JSON.stringify(marks
  .map(mark => mark.type === 'textStyle' ? { type: 'textStyle', attrs: normalizedStyle([mark]) } : mark)
  .sort((left, right) => left.type < right.type ? -1 : left.type > right.type ? 1 : 0))

/**
 * Order-independent canonical key for a captured object binding. Capture
 * views that follow an edit (tokens/tree, chart caches, diagram texts,
 * drawing frame values) are compared through their edit-invariant pins, so a
 * stale in-memory binding still matches the re-derived source bytes.
 */
const bindingKey = (binding: WordInlineObject): string => JSON.stringify(['v1', comparableBinding(binding)])

interface ModelWalk {
  /** Text nodes grouped by their captured run ordinal. */
  groups: Map<number, ModelNode[]>
  /** Inserted (unbound) text nodes, anchored after a captured child ordinal. */
  inserted: Map<number, ModelNode[]>
  insertedFirst: ModelNode[]
  /** Object nodes in model order, paired with their captured slot (or null when authored). */
  objects: Array<{
    node: ModelNode
    descriptor: ObjectLikeDescriptor | null
    edit: WordObjectEdit | null
    contentIndex: number
    insertedAfter: ModelNode[]
  }>
}

/** Walk a model paragraph against the captured slots (order is never guessed). */
function walkModel(content: ModelNode[] | undefined, descriptors: Descriptor[],
  options?: { structural?: boolean }): ModelWalk {
  const structural = Boolean(options?.structural)
  const textOrdinals = new Set(descriptors.filter((item): item is TextDescriptor => item.kind === 'text').map(item => item.ordinal))
  const objects = descriptors.filter(isObjectLike)
  const slots = descriptors.filter(isObjectLike).filter(item =>
    !['equation', 'chart', 'diagram'].includes(item.binding.kind))
  const groups = new Map<number, ModelNode[]>()
  const inserted = new Map<number, ModelNode[]>()
  const insertedFirst: ModelNode[] = []
  const result: ModelWalk = { groups, inserted, insertedFirst, objects: [] }
  let objectIndex = 0
  let slotIndex = 0
  let lastProtectedPosition = -1
  const protectPosition = (position: number) => {
    if (position < lastProtectedPosition) throw new Error('Read-only Word source slots cannot be removed or reordered')
    lastProtectedPosition = position
  }
  const matchedObjectOrdinals = new Set<number>()
  let lastOrdinal: number | null = null
  let insertTarget = insertedFirst
  const bucket = (ordinal: number): ModelNode[] => {
    const existing = inserted.get(ordinal)
    if (existing) return existing
    const created: ModelNode[] = []
    inserted.set(ordinal, created)
    return created
  }
  const children = content || []
  for (let contentIndex = 0; contentIndex < children.length; contentIndex++) {
    const child = children[contentIndex]
    if (child.type === 'text') {
      if (typeof child.text !== 'string' || /[\n\r\t]/.test(child.text)) {
        throw new Error('Word object paragraph text is unsupported')
      }
      formatMarks(child.marks)
      const ordinal = runOrdinalOf(child)
      if (ordinal === null) {
        insertTarget.push(child)
        continue
      }
      if (!textOrdinals.has(ordinal)) throw new Error('Word object paragraph text run provenance changed')
      if (structural) protectPosition(descriptors.findIndex(item => item.kind === 'text' && item.ordinal === ordinal))
      if (lastOrdinal !== null && ordinal < lastOrdinal) {
        throw new Error('Word object paragraph text runs cannot be reordered')
      }
      if (!structural && lastOrdinal !== null && ordinal <= lastOrdinal) {
        throw new Error('Word object paragraph text runs cannot be reordered')
      }
      const existingGroup = groups.get(ordinal)
      if (existingGroup) {
        if (lastOrdinal !== ordinal) throw new Error('Word object paragraph text runs cannot be reordered')
        existingGroup.push(child)
      } else {
        groups.set(ordinal, [child])
        const insertedAfter = bucket(ordinal)
        insertTarget = insertedAfter
      }
      lastOrdinal = ordinal
      continue
    }
    if (child.type === 'wordObject') {
      const attrs = child.attrs || {}
      if (Object.keys(attrs).some(key => !['wordObject', 'text', 'edit'].includes(key))) {
        throw new Error('Unsupported Word object property')
      }
      const binding = attrs.wordObject
      if (!isWordInlineObject(binding)) throw new Error('Invalid Word inline object binding')
      const text = attrs.text ?? null
      if (binding.kind === 'equation') {
        if (text !== null && !isWordInlineObjectText(text)) throw new Error('Invalid Word equation text')
      } else if (text !== null) throw new Error('Word inline objects without editable text cannot carry a text value')
      const edit = attrs.edit ?? null
      if (edit !== null) {
        if (!isWordObjectEdit(edit)) throw new Error('Invalid Word object edit')
        if (!isWordObjectEditForBinding(binding, edit)) {
          throw new Error('Word object edit does not match the captured binding')
        }
      }
      if (!structural) {
        if (binding.authored === true) {
          throw new Error('Word object paragraphs cannot add, remove or reorder objects')
        }
        const descriptor = objects[objectIndex++]
        if (!descriptor || bindingKey(descriptor.binding) !== bindingKey(binding)) {
          throw new Error('Word object paragraphs cannot add, remove or reorder objects')
        }
        if (edit !== null) {
          if (text !== null && binding.kind === 'equation' &&
            text !== (descriptor.kind === 'object' ? descriptor.equationText : null) &&
            !(edit.kind === 'equationTokens' && text === edit.tokens.join(''))) {
            throw new Error('Word equation text and token edits cannot be combined')
          }
          if (descriptor.kind === 'slot') throw new Error('Read-only Word source slots cannot be edited')
        }
        const insertedAfter = bucket(descriptor.childOrdinal)
        result.objects.push({ node: child, descriptor, edit, contentIndex, insertedAfter })
        insertTarget = insertedAfter
        continue
      }
      // Structural mode: authored objects or reordered/retained captured objects.
      if (binding.authored === true) {
        if (binding.kind !== 'equation' && binding.kind !== 'chart' && binding.kind !== 'diagram') {
          throw new Error('Unsupported authored Word inline object kind')
        }
        if (result.objects.some(entry => entry.descriptor === null &&
          (entry.node.attrs?.wordObject as WordInlineObject).childOrdinal === binding.childOrdinal)) {
          throw new Error('Authored Word objects require unique paragraph identities')
        }
        const insertedAfter: ModelNode[] = []
        result.objects.push({ node: child, descriptor: null, edit, contentIndex, insertedAfter })
        insertTarget = insertedAfter
        continue
      }
      const descriptor = objects.find(item =>
        item.childOrdinal === binding.childOrdinal && bindingKey(item.binding) === bindingKey(binding))
      if (!descriptor || matchedObjectOrdinals.has(descriptor.childOrdinal)) {
        throw new Error('Word object paragraphs cannot add, remove or reorder objects')
      }
      matchedObjectOrdinals.add(descriptor.childOrdinal)
      if (slots.includes(descriptor)) {
        const expectedSlot = slots[slotIndex++]
        if (!expectedSlot || expectedSlot.childOrdinal !== descriptor.childOrdinal) {
          throw new Error('Read-only Word source slots cannot be removed or reordered')
        }
        protectPosition(descriptors.indexOf(descriptor))
        if (descriptor.kind === 'slot' && edit !== null) throw new Error('Read-only Word source slots cannot be edited')
      } else if (edit !== null && text !== null && binding.kind === 'equation' &&
        text !== (descriptor.kind === 'object' ? descriptor.equationText : null) &&
        !(edit.kind === 'equationTokens' && text === edit.tokens.join(''))) {
        throw new Error('Word equation text and token edits cannot be combined')
      }
      const insertedAfter: ModelNode[] = []
      result.objects.push({ node: child, descriptor, edit, contentIndex, insertedAfter })
      insertTarget = insertedAfter
      continue
    }
    throw new Error('Unsupported content in a Word object paragraph')
  }
  if (!structural && objectIndex !== objects.length) {
    throw new Error('Word object paragraphs cannot add, remove or reorder objects')
  }
  if (structural && slotIndex !== slots.length) {
    throw new Error('Read-only Word source slots cannot be removed or reordered')
  }
  if (structural && result.objects.length > MAX_PARAGRAPH_OBJECTS) {
    throw new Error('Word object paragraph exceeds maximum object limit')
  }
  return result
}

/** Paragraph property edits are outside this adapter; derived display is ignored. */
function verifyParagraphAttributes(node: ModelNode, previous: ModelNode): void {
  const allowed = new Set(['blockId', ...AUTHORITATIVE_PARAGRAPH_ATTRS, ...DERIVED_PARAGRAPH_ATTRS])
  for (const [key, value] of Object.entries(node.attrs || {})) {
    if (!allowed.has(key) && value !== null) throw new Error('Unsupported Word paragraph property')
  }
  const pick = (source: ModelNode): string => JSON.stringify(AUTHORITATIVE_PARAGRAPH_ATTRS
    .map(key => [key, source.attrs?.[key] ?? null]))
  if (pick(node) !== pick(previous)) {
    throw new Error('Word object paragraphs cannot change paragraph properties')
  }
}

/**
 * Render one text run against its captured source run: the source `w:rPr` is
 * cloned with unmodeled properties retained and only changed flag marks and
 * textStyle properties are rewritten (the same bounded rule the mixed-image
 * adapter applies). Fresh runs (no source) render plain.
 */
function renderTextRun(xml: string | null, sourceRun: XmlNode | undefined, value: string, marks: RunMark[]): string {
  assertXmlText(value)
  const rPr = sourceRun ? elements(sourceRun).find(node => name(node) === 'w:rPr') : undefined
  const originalFlags = sourceRun ? flagMarks(sourceRun).map(mark => mark.type) : []
  const nextFlags = marks.filter(mark => mark.type in FLAG_MARKS).map(mark => mark.type)
  const changed = Object.entries(FLAG_MARKS).filter(([type]) => originalFlags.includes(type) !== nextFlags.includes(type))
  const style = styleChanges(marks, sourceRun)
  const retained = rPr && xml ? elements(rPr)
    .filter(child => !changed.some(([, tag]) => name(child) === tag) && !style.tags.includes(name(child)))
    .map(child => raw(xml, child)).join('') : ''
  const added = changed.map(([type, tag]) =>
    nextFlags.includes(type) ? (type === 'underline' ? '<w:u w:val="single"/>' : `<${tag}/>`) : '').join('') + style.added
  const properties = rPr || added || retained
    ? `${rPr && xml ? raw(xml, rPr).match(/^<[^>]+>/)![0].replace(/\/>$/, '>') : '<w:rPr>'}${retained}${added}</w:rPr>`
    : ''
  const opening = sourceRun && xml ? raw(xml, sourceRun).match(/^<[^>]+>/)![0].replace(/\/>$/, '>') : '<w:r>'
  return `${opening}${properties}<w:t xml:space="preserve">${escapeText(value)}</w:t></w:r>`
}

// ─── Bounded picture frame edits (alt text / extents) ────────────────────

/** End index (exclusive) of an element's opening tag, quote-aware. */
function openingTagEnd(xml: string, node: XmlNode): number {
  let quote: string | null = null
  for (let index = node.startIndex!; index <= node.endIndex!; index++) {
    const char = xml[index]
    if (quote) {
      if (char === quote) quote = null
      continue
    }
    if (char === '"' || char === "'") { quote = char; continue }
    if (char === '>') return index + 1
  }
  throw new Error('Word drawing XML range unavailable')
}

/**
 * Re-serialize one element's opening tag with attribute updates applied
 * (`null` removes the attribute). Attribute order follows the captured tag;
 * only this tag's bytes change.
 */
function rewriteOpeningTag(xml: string, node: XmlNode, updates: Record<string, string | null | undefined>): {
  start: number; end: number; value: string
} {
  if (!('name' in node) || !('attribs' in node)) throw new Error('Word drawing XML range unavailable')
  const end = openingTagEnd(xml, node)
  const selfClosing = xml.slice(node.startIndex!, end).endsWith('/>')
  const attribs: Record<string, string> = { ...node.attribs }
  for (const [key, value] of Object.entries(updates)) {
    if (value === undefined) continue
    if (value === null) delete attribs[key]
    else attribs[key] = value
  }
  const rendered = Object.entries(attribs).map(([key, value]) => ` ${key}="${escapeXml(value)}"`).join('')
  return { start: node.startIndex!, end, value: `<${node.name}${rendered}${selfClosing ? '/' : ''}>` }
}

/**
 * Bounded picture frame edit: `wp:docPr` alt text (`descr`/`title`) and the
 * `wp:extent` plus matching `a:ext` extents. Exactly one `wp:docPr` and one
 * `wp:extent` must exist when their attributes are edited, and at most one
 * extent pair (`a:ext`) is rewritten; anything ambiguous refuses.
 */
function applyDrawingFrameEdit(xml: string, drawing: XmlNode, edit: Extract<WordObjectEdit, { kind: 'drawing' }>): string {
  const edits: Array<{ start: number; end: number; value: string }> = []
  if (edit.descr !== undefined || edit.title !== undefined) {
    const docPrs = descendants(drawing).filter(node => localOf(node, WORDPROCESSING_DRAWING_NAMESPACES) === 'docPr')
    if (docPrs.length !== 1) throw new Error('Word picture alt text requires exactly one captured docPr')
    edits.push(rewriteOpeningTag(xml, docPrs[0], {
      ...(edit.descr !== undefined ? { descr: edit.descr } : {}),
      ...(edit.title !== undefined ? { title: edit.title } : {})
    }))
  }
  if (edit.cx !== undefined || edit.cy !== undefined) {
    const extents = descendants(drawing).filter(node => localOf(node, WORDPROCESSING_DRAWING_NAMESPACES) === 'extent')
    if (extents.length !== 1) throw new Error('Word picture extent edits require exactly one captured extent')
    const cx = edit.cx !== undefined ? edit.cx : null
    const cy = edit.cy !== undefined ? edit.cy : null
    if (cx === null || cy === null) throw new Error('Word picture extents must set both width and height')
    edits.push(rewriteOpeningTag(xml, extents[0], { cx: String(cx), cy: String(cy) }))
    const inner = descendants(drawing).filter(node => localOf(node, DRAWING_ML_NAMESPACES) === 'ext' &&
      'attribs' in node && node.attribs.cx !== undefined && node.attribs.cy !== undefined)
    if (inner.length > 1) throw new Error('Word picture extent edits require an unambiguous captured extent')
    if (inner.length === 1) edits.push(rewriteOpeningTag(xml, inner[0], { cx: String(cx), cy: String(cy) }))
  }
  edits.sort((left, right) => right.start - left.start)
  let fragment = xml.slice(drawing.startIndex!, drawing.endIndex! + 1)
  const base = drawing.startIndex!
  for (const change of edits) {
    fragment = fragment.slice(0, change.start - base) + change.value + fragment.slice(change.end - base)
  }
  return fragment
}

// ─── Compile ──────────────────────────────────────────────────────────────

/** A side-part byte update produced by an object edit or authored object. */
export interface ObjectSidePartUpdate {
  partName: string
  /** sha256 of the part bytes the edit was compiled against, or null when creating a new part. */
  previousChecksum: string | null
  data: Buffer
  /** Relationship entry to add to the owning part's `.rels` when creating a new side part. */
  relationship?: {
    relationshipsPart: string
    id: string
    type: string
    target: string
  }
  /** Content-Types `<Override>` contentType to register when creating a new side part. */
  contentType?: string
}

/** A binding refresh after an edit re-pinned captured bytes. */
export interface ObjectBindingRefresh {
  childOrdinal: number
  contentIndex?: number
  binding: WordInlineObject
}

/** Result of compiling an object paragraph with side effects. */
export interface ObjectParagraphCompileResult {
  /** Replacement XML for the paragraph's exact byte range. */
  xml: string
  /** Side-part updates (chart / SmartArt data+drawing parts). */
  sideParts: ObjectSidePartUpdate[]
  /** Re-pinned bindings for edited objects (checksum/length/capture drift). */
  bindings: ObjectBindingRefresh[]
  /** Complete refreshed inline content after structural run/slot renumbering. */
  content?: ModelNode[]
  ownerPart?: string
}

export interface ObjectParagraphPublication {
  sourcePart: string
  checksum: string
  authored: ModelNode[]
  published: ModelNode[]
}

export function isObjectParagraphPublication(value: unknown): value is ObjectParagraphPublication {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false
  const entry = value as Record<string, unknown>
  const inline = (nodes: unknown): boolean => Array.isArray(nodes) && nodes.length <= 256 && nodes.every(node =>
    node && typeof node === 'object' && !Array.isArray(node) &&
    (node.type === 'text' ? typeof node.text === 'string' && node.text.length <= MAX_RUN_TEXT &&
      (node.marks === undefined || Array.isArray(node.marks)) :
      node.type === 'wordObject' && isWordInlineObject(node.attrs?.wordObject)))
  return Object.keys(entry).every(key => ['sourcePart', 'checksum', 'authored', 'published'].includes(key)) &&
    typeof entry.sourcePart === 'string' && /^word\/[^\\]+\.xml$/.test(entry.sourcePart) &&
    typeof entry.checksum === 'string' && /^sha256:[a-f0-9]{64}$/.test(entry.checksum) &&
    inline(entry.authored) && inline(entry.published) && JSON.stringify(entry).length <= 8 * 1024 * 1024
}

/** Rebase only bindings the accepted authored baseline actually carried. */
export function rebaseObjectParagraph(previous: ModelNode, node: ModelNode, entry: ObjectParagraphPublication): {
  previous: ModelNode; node: ModelNode
} {
  if (JSON.stringify(previous.content || []) !== JSON.stringify(entry.authored)) {
    throw new Error('Word object publication does not match the authored baseline')
  }
  const objects = new Map<string, { before: ModelNode; after: ModelNode }>()
  const runs = new Map<number, number>()
  const authoredText = entry.authored.filter(child => child.type === 'text')
  const publishedText = entry.published.filter(child => child.type === 'text')
  const authoredObjects = entry.authored.filter(child => child.type === 'wordObject')
  const publishedObjects = entry.published.filter(child => child.type === 'wordObject')
  if (authoredText.map(child => child.text).join('') !== publishedText.map(child => child.text).join('') ||
    authoredObjects.length !== publishedObjects.length) {
    throw new Error('Word object publication correspondence is invalid')
  }
  authoredObjects.forEach((child, index) => {
    const key = JSON.stringify(child.attrs?.wordObject)
    if (objects.has(key)) throw new Error('Word object publication identity is ambiguous')
    objects.set(key, { before: child, after: publishedObjects[index] })
  })
  const textRanges: Array<{ node: ModelNode; start: number; end: number }> = []
  let offset = 0
  publishedText.forEach(child => {
    const start = offset
    offset += child.text?.length || 0
    textRanges.push({ node: child, start, end: offset })
  })
  const templateAt = (position: number) => textRanges.find(range => position >= range.start && position < range.end)
  offset = 0
  const authoredOffsets: number[] = []
  authoredText.forEach(child => {
    authoredOffsets.push(offset)
    const oldOrdinal = runOrdinalOf(child), ordinal = runOrdinalOf(templateAt(offset)?.node ?? child)
    offset += child.text?.length || 0
    // Split logical runs retain a common template. Structural compilation
    // emits each model text node independently, preserving its captured rPr.
    if (oldOrdinal !== null && ordinal !== null && !runs.has(oldOrdinal)) runs.set(oldOrdinal, ordinal)
  })
  const attrs = { ...previous.attrs }
  delete attrs.wordObjectStructural
  const publishedPlain = !entry.published.some(child => child.type === 'wordObject')
  const previousContent = structuredClone(entry.published).map(child => {
    if (!publishedPlain || !child.marks) return child
    child.marks = child.marks.filter(mark => (mark as RunMark).type !== WORD_RUN_MARK)
    if (!child.marks.length) delete child.marks
    return child
  })
  const rebasedPrevious = { ...previous, attrs,
    content: previousContent.length ? previousContent : undefined }
  const requestedText = (node.content || []).filter(child => child.type === 'text')
  const sameText = requestedText.map(child => child.text).join('') === authoredText.map(child => child.text).join('')
  let textIndex = 0
  offset = 0
  const content = (node.content || []).flatMap<ModelNode>(child => {
    if (child.type === 'text') {
      const oldOrdinal = runOrdinalOf(child)
      const index = textIndex++, start = offset
      offset += child.text?.length || 0
      if (oldOrdinal !== null) {
        const ordinal = runs.get(oldOrdinal)
        return [{ ...child, marks: child.marks?.map(mark => (mark as RunMark).type === WORD_RUN_MARK && ordinal !== undefined
          ? { type: WORD_RUN_MARK, attrs: { runOrdinal: ordinal } } : mark) }]
      }
      // Previously unbound text may be split by an object insertion. Match
      // exact logical character ranges, not object positions or guessed XML offsets.
      if (sameText) {
        const end = offset
        return textRanges.filter(range => range.start < end && range.end > start).map(range => ({
          ...child, text: child.text!.slice(Math.max(start, range.start) - start, Math.min(end, range.end) - start),
          marks: [...(child.marks || []).filter(mark => (mark as RunMark).type !== WORD_RUN_MARK),
            ...(range.node.marks || []).filter(mark => (mark as RunMark).type === WORD_RUN_MARK)]
        }))
      }
      const template = requestedText.length === authoredText.length ? templateAt(authoredOffsets[index])?.node : undefined
      return [{ ...child, marks: [...(child.marks || []),
        ...(template?.marks || []).filter(mark => (mark as RunMark).type === WORD_RUN_MARK)] }]
    }
    if (child.type !== 'wordObject') return [child]
    const match = objects.get(JSON.stringify(child.attrs?.wordObject))
    if (!match) return [child]
    return [{ ...child, attrs: { ...child.attrs, wordObject: match.after.attrs!.wordObject,
      edit: JSON.stringify(child.attrs?.edit ?? null) === JSON.stringify(match.before.attrs?.edit ?? null)
        ? null : child.attrs?.edit ?? null } }]
  })
  // An unchanged paragraph can use its exact captured content and bytes.
  const unchanged = JSON.stringify(node.content || []) === JSON.stringify(entry.authored)
  const nextAttrs = { ...node.attrs }
  delete nextAttrs.wordObjectStructural
  if (!unchanged) nextAttrs.wordObjectStructural = true
  return { previous: rebasedPrevious,
    node: { ...node, attrs: nextAttrs, content: unchanged
      ? previousContent.length ? structuredClone(previousContent) : undefined : content } }
}

const CHART_CONTENT_TYPE = 'application/vnd.openxmlformats-officedocument.drawingml.chart+xml'
const DIAGRAM_DATA_CONTENT_TYPE = 'application/vnd.openxmlformats-officedocument.drawingml.diagramData+xml'
const DIAGRAM_LAYOUT_CONTENT_TYPE = 'application/vnd.openxmlformats-officedocument.drawingml.diagramLayout+xml'
const DIAGRAM_STYLE_CONTENT_TYPE = 'application/vnd.openxmlformats-officedocument.drawingml.diagramStyle+xml'
const DIAGRAM_COLORS_CONTENT_TYPE = 'application/vnd.openxmlformats-officedocument.drawingml.diagramColors+xml'

const CHART_REL_TYPE = 'http://schemas.openxmlformats.org/officeDocument/2006/relationships/chart'
const DIAGRAM_DATA_REL_TYPE = 'http://schemas.openxmlformats.org/officeDocument/2006/relationships/diagramData'
const DIAGRAM_LAYOUT_REL_TYPE = 'http://schemas.openxmlformats.org/officeDocument/2006/relationships/diagramLayout'
const DIAGRAM_STYLE_REL_TYPE = 'http://schemas.openxmlformats.org/officeDocument/2006/relationships/diagramQuickStyle'
const DIAGRAM_COLORS_REL_TYPE = 'http://schemas.openxmlformats.org/officeDocument/2006/relationships/diagramColors'

const EMPTY_RELS_XML = '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>' +
  '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"/>'

/** Reserve source IDs across relationship parts, including the document fallback
 * used by some captured note objects, before allocating an owner-local ID. */
function allocateRelationshipId(parts: OoxmlZipPart[], pending: ObjectSidePartUpdate[], relationshipsPart: string): string {
  let maxId = 0
  for (const rels of parts.filter(part => part.name.endsWith('.rels'))) {
    const parsed = parseXml(rels.data.toString('utf8'))
    for (const node of descendants(parsed)) {
      if (!('name' in node) || node.name.replace(/^.*:/, '') !== 'Relationship') continue
      const match = /^rId(\d+)$/.exec('attribs' in node ? node.attribs.Id || '' : '')
      if (match) maxId = Math.max(maxId, Number(match[1]))
    }
  }
  for (const update of pending) {
    if (update.relationship?.relationshipsPart === relationshipsPart) {
      const match = /^rId(\d+)$/.exec(update.relationship.id)
      if (match) maxId = Math.max(maxId, Number(match[1]))
    }
  }
  return `rId${maxId + 1}`
}

/** Allocate the next unused numeric suffix for a part pattern across existing and pending parts. */
function allocatePartSuffix(parts: OoxmlZipPart[], pending: ObjectSidePartUpdate[], pattern: RegExp): number {
  let maxIndex = 0
  for (const part of parts) {
    const match = pattern.exec(part.name)
    if (match) maxIndex = Math.max(maxIndex, Number(match[1]))
  }
  for (const update of pending) {
    const match = pattern.exec(update.partName)
    if (match) maxIndex = Math.max(maxIndex, Number(match[1]))
  }
  return maxIndex + 1
}

/** Reserve the next drawing `wp:docPr/@id` across package parts and already-allocated IDs in this compile. */
function allocateObjectDocPrId(parts: OoxmlZipPart[], usedDocPrIds: Set<number>): number {
  let candidate = Math.max(1, ...parts.filter(part => part.name.endsWith('.xml'))
    .map(part => reserveDocPrId(part.data.toString('utf8'))))
  while (usedDocPrIds.has(candidate)) {
    if (candidate >= 4294967295) throw new Error('Word docPr identifier space exhausted')
    candidate++
  }
  usedDocPrIds.add(candidate)
  return candidate
}

/**
 * Apply verified side-part updates to a package part list: each update must
 * either name an existing part whose current bytes still carry the checksum the
 * edit was compiled against, or create a brand-new side part (`previousChecksum === null`)
 * along with its `.rels` relationship and `[Content_Types].xml` override.
 */
export function applyObjectSidePartUpdates(parts: OoxmlZipPart[], updates: ObjectSidePartUpdate[]): void {
  if (!updates.length) return
  // Stage every change, including relationship/content-type changes, before
  // touching the caller's package. A later conflict must not publish half an edit.
  const staged = parts.map(part => ({ ...part }))
  const rootOf = (xml: string, local: string, uri: string): XmlNode => {
    const roots = children(parseXml(xml)).filter(node => node.type === 'tag')
    const root = roots[0]
    if (roots.length !== 1 || !root || !('name' in root) ||
      root.name.replace(/^.*:/, '') !== local ||
      namespace(root, root.name.includes(':') ? root.name.split(':')[0] : '') !== uri) {
      throw new Error('Word object package XML root is invalid')
    }
    return root
  }
  const qualified = (root: XmlNode, local: string): string =>
    'name' in root && root.name.includes(':') ? `${root.name.split(':')[0]}:${local}` : local
  for (const update of updates) {
    if (!update.partName || update.partName.startsWith('/') ||
      /[\\?#%:\u0000-\u0020]/.test(update.partName) ||
      update.partName.split('/').some(segment => !segment || segment === '.' || segment === '..')) {
      throw new Error('Word object side part name is invalid')
    }
    const matches = staged.filter(part => part.name === update.partName)
    if (update.previousChecksum === null) {
      if (matches.length > 0) throw new Error('Word authored object side part already exists')
      if (!update.relationship || !update.contentType) {
        throw new Error('Word authored object side part requires relationship and content type')
      }
      staged.push({ name: update.partName, data: update.data })
    } else {
      if (matches.length !== 1) throw new Error('Word object side part is missing or ambiguous')
      if (digest(matches[0].data) !== update.previousChecksum) {
        throw new Error('Word object side part drifted since the edit was compiled')
      }
      matches[0].data = update.data
    }
    if (update.relationship) {
      const { relationshipsPart, id, type, target } = update.relationship
      if (!id || !type || resolveTarget(relationshipsPart, target) !== update.partName) {
        throw new Error('Word object side part relationship target is invalid')
      }
      const relsMatches = staged.filter(part => part.name === relationshipsPart)
      if (relsMatches.length > 1) throw new Error('Word object relationships part is ambiguous')
      let relsPart = relsMatches[0]
      if (!relsPart) {
        relsPart = { name: relationshipsPart, data: Buffer.from(EMPTY_RELS_XML, 'utf8') }
        staged.push(relsPart)
      }
      const xmlText = relsPart.data.toString('utf8')
      const root = rootOf(xmlText, 'Relationships', 'http://schemas.openxmlformats.org/package/2006/relationships')
      if (elements(root).some(node => 'attribs' in node && node.attribs.Id === id)) {
        throw new Error('Word object relationship identifier already exists')
      }
      const relXml = `<${qualified(root, 'Relationship')} Id="${escapeXml(id)}" Type="${escapeXml(type)}" Target="${escapeXml(target)}"/>`
      relsPart.data = Buffer.from(appendXmlChildren(xmlText, relXml), 'utf8')
    }
    if (update.contentType) {
      const typesMatches = staged.filter(part => part.name === '[Content_Types].xml')
      if (typesMatches.length !== 1) throw new Error('Word [Content_Types].xml part is missing or ambiguous')
      const contentTypes = typesMatches[0]
      const partNameAttr = `/${update.partName.replace(/^\/+/, '')}`
      const xmlText = contentTypes.data.toString('utf8')
      const root = rootOf(xmlText, 'Types', 'http://schemas.openxmlformats.org/package/2006/content-types')
      const overrides = elements(root).filter(node => localOf(node,
        new Set(['http://schemas.openxmlformats.org/package/2006/content-types'])) === 'Override' &&
        'attribs' in node && node.attribs.PartName === partNameAttr)
      if (overrides.length > 1 ||
        (overrides.length === 1 && 'attribs' in overrides[0] && overrides[0].attribs.ContentType !== update.contentType)) {
        throw new Error('Word object content type conflicts with the package')
      }
      if (!overrides.length) {
        const overrideXml = `<${qualified(root, 'Override')} PartName="${escapeXml(partNameAttr)}" ContentType="${escapeXml(update.contentType)}"/>`
        contentTypes.data = Buffer.from(appendXmlChildren(xmlText, overrideXml), 'utf8')
      }
    }
  }
  for (const part of staged) {
    const original = parts.find(item => item.name === part.name)
    if (original) original.data = part.data
    else parts.push(part)
  }
}

/**
 * Substitute re-pinned bindings into a compiled model node and clear the
 * applied `edit` attrs (and any transient `wordObjectStructural` flag), so the
 * published model matches a fresh re-import.
 */
export function applyCompiledObjectBindings(node: ModelNode, refreshes: ObjectBindingRefresh[]): ModelNode {
  const hasStructuralFlag = Boolean(node.attrs && 'wordObjectStructural' in node.attrs)
  if (!refreshes.length && !hasStructuralFlag) return node
  const byContentIndex = new Map<number, WordInlineObject>()
  const byOrdinal = new Map<number, WordInlineObject>()
  for (const entry of refreshes) {
    if (typeof entry.contentIndex === 'number') byContentIndex.set(entry.contentIndex, entry.binding)
    else byOrdinal.set(entry.childOrdinal, entry.binding)
  }
  const nextAttrs = node.attrs ? { ...node.attrs } : undefined
  if (nextAttrs && 'wordObjectStructural' in nextAttrs) {
    delete nextAttrs.wordObjectStructural
  }
  return {
    ...node,
    ...(nextAttrs ? { attrs: nextAttrs } : {}),
    content: (node.content || []).map((child, index) => {
      if (child.type !== 'wordObject') return child
      const binding = child.attrs?.wordObject
      if (!isWordInlineObject(binding)) return child
      const refreshed = byContentIndex.get(index) ?? byOrdinal.get(binding.childOrdinal)
      return refreshed ? { ...child, attrs: { ...child.attrs, wordObject: refreshed, edit: null } } : child
    })
  }
}

/** Bind an ordinary source paragraph's text before its first object insertion. */
function bindPlainObjectText(content: ModelNode[], descriptors: Descriptor[], exact = true): ModelNode[] {
  const runs = descriptors.filter((item): item is TextDescriptor => item.kind === 'text' && !!item.text)
  if (!exact) {
    if (content.some(child => child.type === 'text' && runOrdinalOf(child) !== null)) return content
    const text = content.filter(child => child.type === 'text')
    if (text.length === runs.length) {
      let index = 0
      return content.map(child => child.type !== 'text' ? child : { ...child,
        marks: [...formatMarks(child.marks), { type: WORD_RUN_MARK, attrs: { runOrdinal: runs[index++].ordinal } }] })
    }
  }
  let index = 0, offset = 0
  const result: ModelNode[] = []
  for (const child of content) {
    if (child.type !== 'text') { result.push(child); continue }
    let remaining = child.text || ''
    while (remaining) {
      const run = runs[index]
      if (!run || normalizedMarks(formatMarks(child.marks).filter(mark => mark.type !== WORD_RUN_MARK)) !==
        normalizedMarks(run.marks.filter(mark => mark.type !== WORD_RUN_MARK))) {
        throw new Error('Word plain paragraph text does not match the captured runs')
      }
      const value = remaining.slice(0, run.text.length - offset)
      if (value !== run.text.slice(offset, offset + value.length)) {
        throw new Error('Insert Word objects separately from changes to plain paragraph text')
      }
      result.push({ ...child, text: value, marks: [
        ...formatMarks(child.marks).filter(mark => mark.type !== 'wordRun'),
        { type: WORD_RUN_MARK, attrs: { runOrdinal: run.ordinal } }
      ] })
      offset += value.length
      remaining = remaining.slice(value.length)
      if (offset === run.text.length) { index++; offset = 0 }
    }
  }
  if (index !== runs.length || offset) throw new Error('Word plain paragraph text does not match source bytes')
  return result
}

interface StructuralObjectCompileState {
  /** Side parts already queued by other paragraphs in this publication. */
  pending?: ObjectSidePartUpdate[]
  usedDocPrIds?: Set<number>
}

function compileStructuralObjectParagraph(xml: string, node: ModelNode, previous: ModelNode, block: XmlNode,
  ctx: ImagePackageContext, state: StructuralObjectCompileState): ObjectParagraphCompileResult {
  if (ctx.wordNamespace !== 'http://schemas.openxmlformats.org/wordprocessingml/2006/main' ||
    ctx.relationshipNamespace !== 'http://schemas.openxmlformats.org/officeDocument/2006/relationships') {
    throw new Error('Structural Word object editing requires Transitional OOXML')
  }
  verifyParagraphAttributes(node, previous)
  const descriptors = describeObjectParagraph(block, ctx, { allowPlainParagraph: true, allowSlotPayloads: true })
  if (!descriptors) throw new Error('Word object paragraph source changed')
  const plain = !isObjectParagraphNode(previous)
  const before = plain ? { ...previous, content: bindPlainObjectText(previous.content || [], descriptors) } : previous
  const content = plain ? bindPlainObjectText(node.content || [], descriptors, false) : node.content || []
  const next = walkModel(content, descriptors, { structural: true })
  // Reuse the strict compiler for all retained-object edits and baseline proof.
  // Structural order is applied only after that source-bound edit succeeds.
  const edited = { ...before, attrs: { ...before.attrs }, content: (before.content || []).map(child => {
    if (child.type !== 'wordObject') return child
    const binding = child.attrs?.wordObject as WordInlineObject
    return next.objects.find(entry => entry.descriptor?.childOrdinal === binding.childOrdinal)?.node ?? child
  }) }
  delete edited.attrs.wordObjectStructural
  const strict = compileObjectParagraphParts(xml, edited, before, block, ctx, { baselinePlain: plain })
  const owners = ctx.parts.filter(part => part.data.toString('utf8') === xml)
  if (owners.length !== 1) throw new Error('Word object paragraph owner is missing or ambiguous')
  const owner = owners[0].name
  const relsPart = posix.join(posix.dirname(owner), '_rels', posix.basename(owner) + '.rels')
  const sideParts = [...strict.sideParts]
  const pending = () => [...(state.pending || []), ...sideParts]
  const usedIds = state.usedDocPrIds ?? new Set<number>()
  const queue = (partName: string, data: Buffer, type: string, contentType: string): string => {
    const id = allocateRelationshipId(ctx.parts, pending(), relsPart)
    sideParts.push({ partName, data, previousChecksum: null, contentType,
      relationship: { relationshipsPart: relsPart, id, type,
        target: posix.relative(posix.dirname(owner), partName) } })
    return id
  }
  const renderAuthored = (entry: ModelWalk['objects'][number]): string => {
    const binding = entry.node.attrs!.wordObject as WordInlineObject
    if (binding.kind === 'equation') {
      const text = entry.edit?.kind === 'equationTokens' ? entry.edit.tokens.join('') : entry.node.attrs?.text
      if (!isWordAuthoredObjectSpec({ kind: 'equation', text })) throw new Error('Invalid authored Word equation')
      return renderAuthoredEquationXml(text as string)
    }
    const docPrId = allocateObjectDocPrId(ctx.parts, usedIds)
    if (binding.kind === 'chart' && binding.chart) {
      const edit = entry.edit?.kind === 'chart' ? entry.edit : null
      const series = binding.chart.series?.map((item, index) => ({ ...item, ...edit?.series?.[index] }))
      const title = edit?.title !== undefined ? edit.title : binding.chart.title
      const chartType = binding.chart.chartType
      if (!isWordAuthoredObjectSpec({ kind: 'chart', chartType, title, series })) {
        throw new Error('Invalid authored Word chart')
      }
      const suffix = allocatePartSuffix(ctx.parts, pending(), /^word\/charts\/chart(\d+)\.xml$/)
      const id = queue(`word/charts/chart${suffix}.xml`,
        renderAuthoredChartPartXml(chartType as 'bar' | 'line' | 'pie', title, series!),
        CHART_REL_TYPE, CHART_CONTENT_TYPE)
      return renderAuthoredChartDrawingRunXml(id, docPrId, binding.docPrName || `Chart ${docPrId}`)
    }
    if (binding.kind === 'diagram' && binding.diagram) {
      const nodeTexts = entry.edit?.kind === 'diagram' ? entry.edit.nodeTexts : binding.diagram.nodeTexts
      if (!isWordAuthoredObjectSpec({ kind: 'diagram', nodeTexts })) throw new Error('Invalid authored Word diagram')
      const data = renderAuthoredDiagramParts(nodeTexts)
      const suffix = allocatePartSuffix(ctx.parts, pending(),
        /^word\/diagrams\/(?:data|layout|quickStyle|colors|drawing)(\d+)\.xml$/)
      const ids: [string, string, string, string] = [
        queue(`word/diagrams/data${suffix}.xml`, data.data, DIAGRAM_DATA_REL_TYPE, DIAGRAM_DATA_CONTENT_TYPE),
        queue(`word/diagrams/layout${suffix}.xml`, data.layout, DIAGRAM_LAYOUT_REL_TYPE, DIAGRAM_LAYOUT_CONTENT_TYPE),
        queue(`word/diagrams/quickStyle${suffix}.xml`, data.quickStyle, DIAGRAM_STYLE_REL_TYPE, DIAGRAM_STYLE_CONTENT_TYPE),
        queue(`word/diagrams/colors${suffix}.xml`, data.colors, DIAGRAM_COLORS_REL_TYPE, DIAGRAM_COLORS_CONTENT_TYPE)
      ]
      return renderAuthoredDiagramDrawingRunXml({ docPrId, docPrName: binding.docPrName, relationshipIds: ids })
    }
    throw new Error('Unsupported authored Word inline object')
  }
  // Parse the edited source in its owning part, retaining inherited namespaces.
  const editedXml = xml.slice(0, block.startIndex!) + strict.xml + xml.slice(block.endIndex! + 1)
  const parts = ctx.parts.map(part => ({ ...part,
    data: part.name === owner ? Buffer.from(editedXml) : part.data }))
  applyObjectSidePartUpdates(parts, strict.sideParts)
  const editedBlock = descendants(parseXml(editedXml)).find(item => item.type === 'tag' &&
    item.startIndex === block.startIndex && name(item) === 'w:p')
  if (!editedBlock) throw new Error('Word edited object paragraph is unavailable')
  const editedDescriptors = describeObjectParagraph(editedBlock, { ...ctx, parts },
    { allowPlainParagraph: true, allowSlotPayloads: true })
  if (!editedDescriptors) throw new Error('Word edited object paragraph is unsupported')
  const rendered = elements(block).filter(item => name(item) === 'w:pPr').map(item => raw(xml, item))
  rendered.push(...descriptors.filter((item): item is MarkDescriptor => item.kind === 'mark').map(item => raw(xml, item.run)))
  for (const child of content) {
    if (child.type === 'text') {
      const ordinal = runOrdinalOf(child)
      const descriptor = descriptors.find((item): item is TextDescriptor => item.kind === 'text' && item.ordinal === ordinal)
      rendered.push(renderTextRun(descriptor ? xml : null, descriptor?.run, child.text || '', formatMarks(child.marks)))
      continue
    }
    const entry = next.objects.find(item => item.node === child)!
    if (!entry.descriptor) { rendered.push(renderAuthored(entry)); continue }
    const descriptor = editedDescriptors.find(item => isObjectLike(item) &&
      item.childOrdinal === entry.descriptor!.childOrdinal)
    if (!descriptor || !isObjectLike(descriptor)) throw new Error('Word retained object source changed')
    rendered.push(descriptor.kind === 'slot'
      ? editedXml.slice(descriptor.range.start, descriptor.range.end + 1)
      : raw(editedXml, descriptor.child))
  }
  let opening = raw(xml, block).match(/^<[^>]+>/)![0].replace(/\/>$/, '>')
  if (next.objects.length && next.objects.every(entry => entry.descriptor?.kind === 'slot') && !isStructuralObjectSource(block)) {
    const mc = 'http://schemas.openxmlformats.org/markup-compatibility/2006'
    const prefix = (base: string, uri: string): string => {
      let candidate = base, suffix = 0
      while (namespace(block, candidate) && namespace(block, candidate) !== uri) candidate = `${base}${++suffix}`
      return candidate
    }
    const objectPrefix = prefix('lxobj', OBJECT_SLOT_NS), mcPrefix = prefix('lxmc', mc)
    const ignorable = 'attribs' in block ? Object.entries(block.attribs).find(([key]) =>
      key.endsWith(':Ignorable') && namespace(block, key.split(':')[0]) === mc) : undefined
    opening = rewriteOpeningTag(xml, block, { [`xmlns:${objectPrefix}`]: OBJECT_SLOT_NS,
      [`${objectPrefix}:slots`]: '1', [`xmlns:${mcPrefix}`]: mc,
      [ignorable?.[0] ?? `${mcPrefix}:Ignorable`]: [ignorable?.[1], objectPrefix].filter(Boolean).join(' ') }).value.replace(/\/>$/, '>')
  }
  const bound = opening.includes('xmlns:w=') ? opening : opening.replace(/>$/, ` xmlns:w="${escapeXml(ctx.wordNamespace)}">`)
  const replacement = `${bound}${rendered.join('')}</${'name' in block ? block.name : 'w:p'}>`
  const outputXml = xml.slice(0, block.startIndex!) + replacement + xml.slice(block.endIndex! + 1)
  const outputParts = ctx.parts.map(part => ({ ...part, data: part.name === owner ? Buffer.from(outputXml) : part.data }))
  applyObjectSidePartUpdates(outputParts, sideParts)
  const outputBlock = descendants(parseXml(outputXml)).find(item => item.type === 'tag' &&
    item.startIndex === block.startIndex && name(item) === 'w:p')
  const captured = outputBlock && describeObjectParagraph(outputBlock, { ...ctx, parts: outputParts },
    { allowPlainParagraph: true, allowSlotPayloads: true })
  if (!captured) throw new Error('Word structural object output cannot be recaptured')
  const capturedObjects = captured.filter(isObjectLike)
  if (capturedObjects.length !== next.objects.length) throw new Error('Word structural object output changed slot count')
  next.objects.forEach((entry, index) => {
    if (!entry.descriptor) return
    const expected = strict.bindings.find(item => item.childOrdinal === entry.descriptor!.childOrdinal)?.binding ??
      entry.descriptor.binding
    if (bindingKey({ ...expected, childOrdinal: capturedObjects[index].childOrdinal }) !== bindingKey(capturedObjects[index].binding)) {
      throw new Error('Word retained object provenance changed during structural publication')
    }
  })
  const refreshed = captured.flatMap<ModelNode>(item => {
    if (item.kind === 'text') return item.text ? [{ type: 'text', text: item.text,
      marks: item.marks }] : []
    if (!isObjectLike(item)) return []
    return [{ type: 'wordObject', attrs: { wordObject: item.binding,
      text: item.kind === 'object' && item.binding.kind === 'equation' ? item.equationText : null } }]
  })
  return { xml: replacement, sideParts, content: refreshed, ownerPart: owner,
    bindings: refreshed.flatMap((child, contentIndex) => child.type === 'wordObject'
      ? [{ childOrdinal: (child.attrs!.wordObject as WordInlineObject).childOrdinal,
        contentIndex, binding: child.attrs!.wordObject as WordInlineObject }] : []) }
}

/**
 * Compile an edited object paragraph against its captured source block.
 * Returns the replacement XML for the paragraph's exact byte range plus any
 * verified side-part updates (chart / SmartArt parts) and the re-pinned
 * bindings for edited objects. Throws whenever the requested change is
 * outside the supported subset.
 */
export function compileObjectParagraphParts(xml: string, node: ModelNode, previous: ModelNode, block: XmlNode,
  ctx: ImagePackageContext, state: StructuralObjectCompileState & { baselinePlain?: boolean } = {}): ObjectParagraphCompileResult {
  if (node.type !== 'paragraph' || previous.type !== 'paragraph' || name(block) !== 'w:p') {
    throw new Error('Word object paragraph source binding mismatch')
  }
  if (!node.attrs?.blockId || node.attrs.blockId !== previous.attrs?.blockId) {
    throw new Error('Word object paragraph identity changed')
  }
  if (node.attrs.wordObjectStructural === true) return compileStructuralObjectParagraph(xml, node, previous, block, ctx, state)
  verifyParagraphAttributes(node, previous)
  const descriptors = describeObjectParagraph(block, ctx, { allowPlainParagraph: state.baselinePlain, allowSlotPayloads: true })
  if (!descriptors) throw new Error('Word object paragraph source changed')
  const before = walkModel(previous.content, descriptors)
  // Baseline proof: the accepted previous model must match the captured bytes.
  for (const descriptor of descriptors) {
    if (descriptor.kind === 'text') {
      const group = before.groups.get(descriptor.ordinal) || []
      if (group.map(child => child.text || '').join('') !== descriptor.text ||
        normalizedMarks(formatMarks(group.flatMap(child => child.marks))) !== normalizedMarks(descriptor.marks)) {
        throw new Error('Word object paragraph baseline does not match source bytes')
      }
      continue
    }
    if (descriptor.kind === 'mark') continue
    if (!before.objects.some(entry => entry.descriptor?.childOrdinal === descriptor.childOrdinal)) {
      throw new Error('Word object paragraph baseline does not match source bytes')
    }
  }
  if (JSON.stringify(node) === JSON.stringify(previous)) {
    return { xml: raw(xml, block), sideParts: [], bindings: [] }
  }
  const next = walkModel(node.content, descriptors)
  const sideParts: ObjectSidePartUpdate[] = []
  const bindings: ObjectBindingRefresh[] = []
  const previousText = new Map(before.objects.map(entry => [entry.descriptor?.childOrdinal, entry.node.attrs?.text ?? null]))
  const renderInserted = (nodes: ModelNode[]): string =>
    nodes.map(child => renderTextRun(null, undefined, child.text || '', formatMarks(child.marks))).join('')
  const properties = elements(block).find(child => name(child) === 'w:pPr')
  const rendered: string[] = []
  if (properties) rendered.push(raw(xml, properties))
  if (next.insertedFirst.length) rendered.push(renderInserted(next.insertedFirst))
  for (const descriptor of descriptors) {
    if (descriptor.kind === 'mark') {
      rendered.push(raw(xml, descriptor.run))
      continue
    }
    if (descriptor.kind === 'text') {
      const group = next.groups.get(descriptor.ordinal) || []
      const value = group.map(child => child.text || '').join('')
      const marks = group.length ? formatMarks(group[0].marks) : []
      if (group.some(child => normalizedMarks(formatMarks(child.marks)) !== normalizedMarks(marks))) {
        throw new Error('Partial Word run formatting requires run splitting')
      }
      const unchanged = value === descriptor.text &&
        normalizedMarks(marks) === normalizedMarks(descriptor.marks)
      rendered.push(unchanged ? raw(xml, descriptor.run) : renderTextRun(xml, descriptor.run, value, marks))
      const inserted = next.inserted.get(descriptor.ordinal)
      if (inserted?.length) rendered.push(renderInserted(inserted))
      continue
    }
    const entry = next.objects.find(item => item.descriptor?.childOrdinal === descriptor.childOrdinal)!
    const binding = descriptor.binding
    const inserted = next.inserted.get(descriptor.childOrdinal)
    if (inserted?.length) rendered.push(renderInserted(inserted))
    const beforeText = (previousText.get(descriptor.childOrdinal) ?? null) as string | null
    const text = (entry.node.attrs?.text ?? null) as string | null
    if (descriptor.kind === 'slot') {
      // Immutable typed source slot: the captured bytes are re-emitted exactly,
      // and no text value is accepted for it.
      if (text !== null) throw new Error('Read-only Word source slots cannot carry a text value')
      rendered.push(xml.slice(descriptor.range.start, descriptor.range.end + 1))
      continue
    }
    /**
     * Idempotence: an edit the captured bytes already satisfy (a persisted
     * model reopened after publication still carries the applied request) is
     * a no-op, not a second application.
     */
    let edit = entry.edit
    if (edit?.kind === 'equationTokens' && descriptor.kind === 'object' &&
      descriptor.equationText === edit.tokens.join('')) edit = null
    if (edit?.kind === 'chart' && binding.chart &&
      (edit.title === undefined || edit.title === (binding.chart.title ?? null)) &&
      (!edit.series || edit.series.every((series, index) => {
        const captured = binding.chart!.series?.[index]
        return !!captured && (series.name === undefined || series.name === captured.name) &&
          (!series.values || JSON.stringify(series.values) === JSON.stringify(captured.values))
      }))) edit = null
    if (edit?.kind === 'diagram' && binding.diagram &&
      JSON.stringify(edit.nodeTexts) === JSON.stringify(binding.diagram.nodeTexts)) edit = null
    if (edit?.kind === 'drawing' && binding.drawing &&
      (edit.descr === undefined || edit.descr === (binding.drawing.descr ?? null)) &&
      (edit.title === undefined || edit.title === (binding.drawing.title ?? null)) &&
      (edit.cx === undefined || edit.cx === binding.drawing.cx) &&
      (edit.cy === undefined || edit.cy === binding.drawing.cy)) edit = null
    if (edit?.kind === 'equationTokens' && descriptor.kind === 'object' && binding.equation) {
      // Per-token structured edit: re-text each captured m:t run by index.
      const element = applyEquationTokens(xml, descriptor.element, edit.tokens)
      rendered.push(descriptor.child === descriptor.element ? element
        : `${raw(xml, descriptor.child).match(/^<[^>]+>/)![0].replace(/\/>$/, '>')}` +
          `${elements(descriptor.child).filter(child => name(child) === 'w:rPr').map(child => raw(xml, child)).join('')}` +
          `${element}</${'name' in descriptor.child ? descriptor.child.name : 'w:r'}>`)
      continue
    }
    if (edit?.kind === 'chart' && binding.chart) {
      // Side-part edit: re-text the chart title/series caches in the chart
      // part; the drawing bytes in the paragraph stay byte-identical.
      const part = ctx.parts.filter(item => item.name === binding.chart!.partName)
      if (part.length !== 1 || digest(part[0].data) !== binding.chart.checksum) {
        throw new Error('Word chart part does not match its captured checksum')
      }
      const updated = Buffer.from(applyChartEdits(part[0].data.toString('utf8'), edit), 'utf8')
      const recapture = captureChartProvenance(updated)
      if (!recapture) throw new Error('Word chart edit left the part outside the supported subset')
      sideParts.push({ partName: part[0].name, previousChecksum: binding.chart.checksum, data: updated })
      bindings.push({ childOrdinal: descriptor.childOrdinal, binding: { ...binding,
        parts: binding.parts.map(item => item.partName === part[0].name
          ? { ...item, byteLength: updated.length, checksum: digest(updated) } : item),
        chart: { ...binding.chart, byteLength: updated.length, checksum: digest(updated),
          ...(recapture.title !== undefined ? { title: recapture.title } : {}),
          ...(recapture.series ? { series: recapture.series } : {}),
          ...(recapture.chartType ? { chartType: recapture.chartType } : {}),
          ...(recapture.svg ? { svg: recapture.svg } : { svg: undefined }) } } })
      rendered.push(raw(xml, descriptor.child))
      continue
    }
    if (edit?.kind === 'diagram' && binding.diagram) {
      // Side-part edit: re-text the data-model node texts; the paired cached
      // drawing part follows only when it was captured text-synced.
      const data = binding.parts.filter(item => /\/diagramData$/.test(item.relationshipType))
      if (data.length !== 1) throw new Error('Word diagram data part binding is missing')
      const part = ctx.parts.filter(item => item.name === data[0].partName)
      if (part.length !== 1 || digest(part[0].data) !== data[0].checksum) {
        throw new Error('Word diagram data part does not match its captured checksum')
      }
      const updatedData = Buffer.from(applyDiagramNodeTexts(part[0].data.toString('utf8'), edit.nodeTexts), 'utf8')
      sideParts.push({ partName: part[0].name, previousChecksum: data[0].checksum, data: updatedData })
      const drawingParts = binding.diagram.drawingParts.map(pinned => {
        const current = ctx.parts.filter(item => item.name === pinned.partName)
        if (current.length !== 1 || digest(current[0].data) !== pinned.checksum) {
          throw new Error('Word diagram drawing part does not match its captured checksum')
        }
        if (!binding.diagram!.drawingSynced) return pinned
        const updated = Buffer.from(applyDiagramDrawingTexts(current[0].data.toString('utf8'),
          binding.diagram!.nodeTexts, edit.nodeTexts), 'utf8')
        sideParts.push({ partName: pinned.partName, previousChecksum: pinned.checksum, data: updated })
        return { ...pinned, byteLength: updated.length, checksum: digest(updated) }
      })
      bindings.push({ childOrdinal: descriptor.childOrdinal, binding: { ...binding,
        parts: binding.parts.map(item => item.partName === data[0].partName
          ? { ...item, byteLength: updatedData.length, checksum: digest(updatedData) } : item),
        diagram: { ...binding.diagram, nodeTexts: edit.nodeTexts, drawingParts } } })
      rendered.push(raw(xml, descriptor.child))
      continue
    }
    if (edit?.kind === 'drawing' && binding.drawing && descriptor.kind === 'object') {
      // Paragraph-level edit: rewrite the docPr/extent attributes inside the
      // captured drawing bytes and re-pin the slot checksum.
      const fragment = applyDrawingFrameEdit(xml, descriptor.element, edit)
      const nextDrawing = { ...binding.drawing,
        checksum: digest(Buffer.from(fragment, 'utf8')),
        ...(edit.descr !== undefined ? { descr: edit.descr } : {}),
        ...(edit.title !== undefined ? { title: edit.title } : {}),
        ...(edit.cx !== undefined ? { cx: edit.cx } : {}),
        ...(edit.cy !== undefined ? { cy: edit.cy } : {}) }
      if (!isWordInlineObject({ ...binding, drawing: nextDrawing })) throw new Error('Invalid Word picture edit')
      bindings.push({ childOrdinal: descriptor.childOrdinal, binding: { ...binding, drawing: nextDrawing } })
      rendered.push(descriptor.child === descriptor.element ? fragment
        : `${raw(xml, descriptor.child).match(/^<[^>]+>/)![0].replace(/\/>$/, '>')}` +
          `${elements(descriptor.child).filter(child => name(child) === 'w:rPr').map(child => raw(xml, child)).join('')}` +
          `${fragment}</${'name' in descriptor.child ? descriptor.child.name : 'w:r'}>`)
      continue
    }
    if (edit !== null) throw new Error('Word object edit does not match the captured binding')
    if (binding.kind === 'equation' && binding.equation && !binding.equation.readOnly) {
      if (beforeText === null || text === null) throw new Error('Word equation text requires the captured value')
      if (beforeText === text) {
        rendered.push(raw(xml, descriptor.child))
        continue
      }
      const element = applyEquationText(xml, descriptor.element, beforeText, text)
      // Splice the re-texted math element into its captured run; a
      // paragraph-level math child is emitted directly.
      rendered.push(descriptor.child === descriptor.element ? element
        : `${raw(xml, descriptor.child).match(/^<[^>]+>/)![0].replace(/\/>$/, '>')}` +
          `${elements(descriptor.child).filter(child => name(child) === 'w:rPr').map(child => raw(xml, child)).join('')}` +
          `${element}</${'name' in descriptor.child ? descriptor.child.name : 'w:r'}>`)
      continue
    }
    if (beforeText !== text) throw new Error('Read-only Word equations cannot be edited')
    rendered.push(raw(xml, descriptor.child))
  }
  const opening = raw(xml, block).match(/^<[^>]+>/)![0].replace(/\/>$/, '>')
  const bound = opening.includes('xmlns:w=') ? opening
    : opening.replace(/>$/, ` xmlns:w="${escapeXml(ctx.wordNamespace)}">`)
  const close = 'name' in block ? block.name : 'w:p'
  return { xml: `${bound}${rendered.join('')}</${close}>`, sideParts, bindings }
}

/**
 * Compile an edited object paragraph against its captured source block.
 * Returns the replacement XML for the paragraph's exact byte range. Throws
 * whenever the requested change is outside the supported subset — including
 * any edit that produces side-part updates or binding refreshes: those
 * require the publication pipeline to apply `sideParts` and substitute
 * `bindings` (see `compileObjectParagraphParts`), so this paragraph-only
 * entry point fails closed on them.
 */
export function compileObjectParagraph(xml: string, node: ModelNode, previous: ModelNode, block: XmlNode,
  ctx: ImagePackageContext): string {
  const result = compileObjectParagraphParts(xml, node, previous, block, ctx)
  if (result.sideParts.length || result.bindings.length || result.content) {
    throw new Error('Word object side-part edits require the updated publication pipeline')
  }
  return result.xml
}
