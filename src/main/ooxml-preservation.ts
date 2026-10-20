/**
 * OOXML (`.docx`) package analysis and the legacy HTML round-trip merge.
 *
 * This module exposes two clearly separated APIs:
 *
 * 1. `analyzeDocxPackage` — ACTIVE. Captures the structural analysis of an
 *    imported package: part inventory with digests, feature detection and the
 *    refusal rules for constructs that cannot be safely re-authored. Native
 *    publication code (`document-store`, `prepared-mutation-pipeline`) pins the
 *    physical source to this digest and uses the detected features (macros,
 *    warnings) to decide what may be edited. Its blockers are required source
 *    validation and keep failing closed.
 *
 * 2. `mergeDocxPreservingPackage` — LEGACY, no production caller. This is the
 *    original "splice a freshly exported body back into the captured package"
 *    strategy from the HTML round-trip era (legacy `docx`-package HTML export
 *    paired with the retired `mammoth` HTML import). The native pipeline
 *    supersedes it: captured DOCX content is edited through the source-bound
 *    WordprocessingML compiler and is never merged from an HTML export. It is
 *    retained only for compatibility coverage in tests.
 *
 * For the record, the legacy merge's limits were:
 *  - the editable body was the HTML-subset round-trip. Original body constructs
 *    that subset cannot represent (tracked changes, comment anchors, content
 *    controls, fields, bookmarks, math, text boxes, non-image drawings,
 *    multiple sections, endnote references) made the merge refuse.
 *  - Page layout (the body-level `w:sectPr`) was preserved verbatim, including
 *    its header/footer references.
 *  - Footnote *text* round-tripped; footnote *formatting* was regenerated.
 *
 * Neither API may ever silently replace a captured package with an HTML
 * conversion.
 */

import { createHash } from 'crypto'
import { parseDocument } from 'htmlparser2'
import { findPart, readZipParts, writeZipParts, OoxmlZipPart } from './ooxml-zip'

const sha256 = (value: Buffer | string): string => createHash('sha256').update(value).digest('hex')

const MAIN_DOCUMENT = 'word/document.xml'
const MAIN_RELS = 'word/_rels/document.xml.rels'
const CONTENT_TYPES = '[Content_Types].xml'
const NUMBERING_PART = 'word/numbering.xml'
const FOOTNOTES_PART = 'word/footnotes.xml'

const REL_NS = 'http://schemas.openxmlformats.org/officeDocument/2006/relationships'
const REL_HYPERLINK = `${REL_NS}/hyperlink`
const REL_IMAGE = `${REL_NS}/image`
const REL_NUMBERING = `${REL_NS}/numbering`
const REL_FOOTNOTES = `${REL_NS}/footnotes`

const CT_NUMBERING = 'application/vnd.openxmlformats-officedocument.wordprocessingml.numbering+xml'
const CT_FOOTNOTES = 'application/vnd.openxmlformats-officedocument.wordprocessingml.footnotes+xml'

const IMAGE_CONTENT_TYPES: Record<string, string> = {
  png: 'image/png', jpg: 'image/jpeg', jpeg: 'image/jpeg', gif: 'image/gif', bmp: 'image/bmp'
}

const MAX_DOCUMENT_XML_BYTES = 64 * 1024 * 1024
const MAX_RELATIONSHIPS = 10_000

export class OoxmlPreservationError extends Error {
  readonly code: 'invalid-package' | 'merge-blocked' | 'merge-failed'
  readonly blockers: readonly string[]
  constructor(code: 'invalid-package' | 'merge-blocked' | 'merge-failed', message: string, blockers: readonly string[] = []) {
    super(message)
    this.name = 'OoxmlPreservationError'
    this.code = code
    this.blockers = blockers
  }
}

export interface OoxmlPartSummary {
  name: string
  bytes: number
  sha256: string
}

export interface OoxmlPackageFeatures {
  headersFooters: boolean
  footnotes: boolean
  endnotes: boolean
  comments: boolean
  trackedChanges: boolean
  contentControls: boolean
  fields: boolean
  bookmarks: boolean
  math: boolean
  nonImageDrawings: boolean
  images: boolean
  externalHyperlinks: boolean
  multipleSections: boolean
  embeddedObjects: boolean
  macros: boolean
  customXml: boolean
  digitalSignature: boolean
  trackChangesEnabled: boolean
}

export interface OoxmlPackageAnalysis {
  /** Whole-package digest; bind preservation state to this, not to a path. */
  sha256: string
  bytes: number
  partCount: number
  parts: OoxmlPartSummary[]
  features: OoxmlPackageFeatures
  /**
   * True only when the legacy `mergeDocxPreservingPackage` would accept this
   * package. Native publication does not consult this flag; it validates the
   * source through the source-bound WordprocessingML compiler.
   */
  mergeable: boolean
  /** Human-readable reasons a merge would be refused. Empty when mergeable. */
  blockers: string[]
  /** Non-fatal preservation notes worth surfacing to the user. */
  warnings: string[]
}

/**
 * Result of the legacy HTML round-trip merge.
 *
 * @deprecated Legacy API. The native pipeline compiles captured DOCX content
 * directly; nothing in production calls `mergeDocxPreservingPackage`.
 */
export interface OoxmlMergeResult {
  bytes: Buffer
  /** Package digest of the merged output. */
  sha256: string
  /** Parts carried over from the original package byte-for-byte. */
  preservedParts: string[]
  /** Original parts whose content was replaced by regenerated XML. */
  replacedParts: string[]
  /** Original parts whose content was edited in place (rels, numbering, content types). */
  updatedParts: string[]
  /** Parts copied from the fresh export that the original did not have. */
  addedParts: string[]
  warnings: string[]
}

// ═══ Shared package structure checks (active analyzer + legacy merge) ════════
// These helpers implement the required source validation: they refuse packages
// whose body constructs cannot be safely re-authored. The active analyzer keeps
// them failing closed for native publication.

// ─── Body extraction ────────────────────────────────────────────────────────

interface BodyParts {
  /** Everything before the replaceable content, including `<w:body ...>`. */
  prefix: string
  /** Replaceable block-level content (paragraphs, tables). */
  content: string
  /** Body-level section properties, preserved verbatim. '' when absent. */
  sectPr: string
  /** Everything after the content, i.e. `</w:body></w:document>` tail. */
  suffix: string
}

function extractBody(documentXml: string, label: string): BodyParts {
  const open = /<w:body(?:\s[^>]*)?>/.exec(documentXml)
  if (!open) {
    throw new OoxmlPreservationError('invalid-package',
      `${label} word/document.xml has no <w:body>; unrecognized namespace prefixes are not supported`)
  }
  const close = documentXml.indexOf('</w:body>', open.index)
  if (close === -1) throw new OoxmlPreservationError('invalid-package', `${label} word/document.xml has an unterminated <w:body>`)
  if (documentXml.indexOf('<w:body', open.index + 1) !== -1 || documentXml.indexOf('</w:body>', close + 1) !== -1) {
    throw new OoxmlPreservationError('invalid-package', `${label} word/document.xml has more than one <w:body>`)
  }
  const inner = documentXml.slice(open.index + open[0].length, close)
  const sectPrMatch = /<w:sectPr(?:\s[^>]*)?>[\s\S]*?<\/w:sectPr>\s*$/.exec(inner)
    || /<w:sectPr(?:\s[^>]*)?\/>\s*$/.exec(inner)
  const sectPrCount = (inner.match(/<w:sectPr(?=[\s/>])/g) || []).length
  if (sectPrCount > 1) {
    throw new OoxmlPreservationError('invalid-package', `${label} document has multiple sections`)
  }
  if (sectPrCount === 1 && !sectPrMatch) {
    throw new OoxmlPreservationError('invalid-package', `${label} document has a section break inside a paragraph`)
  }
  const content = sectPrMatch ? inner.slice(0, sectPrMatch.index) : inner
  const sectPr = sectPrMatch ? sectPrMatch[0].replace(/\s+$/, '') : ''
  return {
    prefix: documentXml.slice(0, open.index + open[0].length),
    content,
    sectPr,
    suffix: documentXml.slice(close)
  }
}

// ─── Merge blockers ─────────────────────────────────────────────────────────

interface BlockerRule {
  pattern: RegExp
  reason: string
}

/** Constructs inside the *replaceable* body that the HTML round-trip cannot represent. */
const BODY_BLOCKERS: BlockerRule[] = [
  { pattern: /<w:(ins|del|moveFrom|moveTo|moveFromRangeStart|moveToRangeStart|moveFromRangeEnd|moveToRangeEnd)\b/, reason: 'the body contains tracked changes (w:ins/w:del/move ranges)' },
  { pattern: /<w:(rPrChange|pPrChange|tblPrChange|tcPrChange|trPrChange|sectPrChange|numberingChange|cellIns|cellDel|cellMerge)\b/, reason: 'the body contains formatting revision records' },
  { pattern: /<w:comment(Reference|RangeStart|RangeEnd)\b/, reason: 'the body contains comment anchors' },
  { pattern: /<w:sdt\b/, reason: 'the body contains structured content controls (w:sdt)' },
  { pattern: /<w:altChunk\b/, reason: 'the body contains external content chunks (w:altChunk)' },
  { pattern: /<w:(fldSimple|fldChar|instrText)\b/, reason: 'the body contains fields (TOC, page numbers, references)' },
  { pattern: /<w:bookmarkStart\b/, reason: 'the body contains bookmarks' },
  { pattern: /<m:oMath\b/, reason: 'the body contains equations (Office Math)' },
  { pattern: /<w:object\b/, reason: 'the body contains embedded OLE objects' },
  { pattern: /<w:pict\b/, reason: 'the body contains legacy VML drawings' },
  { pattern: /<w:txbxContent\b/, reason: 'the body contains text boxes' },
  { pattern: /<mc:AlternateContent\b/, reason: 'the body contains alternate-content constructs (drawings, shapes, text boxes)' }
]

const ENDNOTE_REFERENCE = /<w:endnoteReference\b/
const ENDNOTE_REASON = 'the body contains endnote references (endnotes cannot be regenerated)'

/** Blockers that apply to the package as a whole. */
function packageBlockers(parts: readonly OoxmlZipPart[], documentXml: string): string[] {
  const blockers: string[] = []
  if (parts.some((part) => part.name.startsWith('_xmlsignatures/'))) {
    blockers.push('the package is digitally signed; editing it would invalidate the signature')
  }
  const sectionCount = (documentXml.match(/<w:sectPr(?=[\s/>])/g) || []).length
  if (sectionCount > 1) blockers.push('the document has multiple sections (section breaks inside the body)')
  else if (sectionCount === 1 && !/<w:sectPr(?:\s[^>]*)?(?:\/>|>[\s\S]*?<\/w:sectPr>)\s*<\/w:body>/.test(documentXml)) {
    blockers.push('the document has a section break inside a paragraph')
  }
  const contentRegion = safeContentRegion(documentXml)
  if (contentRegion !== undefined) {
    for (const rule of BODY_BLOCKERS) {
      if (rule.pattern.test(contentRegion)) blockers.push(rule.reason)
    }
    if (ENDNOTE_REFERENCE.test(contentRegion)) blockers.push(ENDNOTE_REASON)
    const drawings = (contentRegion.match(/<w:drawing\b/g) || []).length
    const blips = (contentRegion.match(/<a:blip\b/g) || []).length
    if (drawings > blips) blockers.push('the body contains non-image drawings (charts, shapes or SmartArt)')
  }
  return blockers
}

/** Content region without throwing; undefined when the document is unparseable. */
function safeContentRegion(documentXml: string): string | undefined {
  try {
    return extractBody(documentXml, 'original').content
  } catch {
    return undefined
  }
}

// ─── Feature detection ──────────────────────────────────────────────────────

function detectFeatures(parts: readonly OoxmlZipPart[], documentXml: string): OoxmlPackageFeatures {
  const has = (name: string) => parts.some((part) => part.name === name)
  const some = (re: RegExp) => parts.some((part) => re.test(part.name))
  const rels = findPart(parts, MAIN_RELS)?.data.toString('utf8') || ''
  const settings = findPart(parts, 'word/settings.xml')?.data.toString('utf8') || ''
  const commentsPart = findPart(parts, 'word/comments.xml')?.data.toString('utf8') || ''
  const footnotesPart = findPart(parts, FOOTNOTES_PART)?.data.toString('utf8') || ''
  const endnotesPart = findPart(parts, 'word/endnotes.xml')?.data.toString('utf8') || ''
  const contentRegion = safeContentRegion(documentXml) ?? ''
  const drawings = (contentRegion.match(/<w:drawing\b/g) || []).length
  const blips = (contentRegion.match(/<a:blip\b/g) || []).length
  return {
    headersFooters: some(/^word\/(header|footer)\d+\.xml$/) || /<w:(headerReference|footerReference)\b/.test(documentXml),
    footnotes: /<w:footnote\s/.test(footnotesPart.replace(/w:type="(separator|continuationSeparator|continuationNotice)"/g, '')),
    endnotes: /<w:endnote\s/.test(endnotesPart.replace(/w:type="(separator|continuationSeparator|continuationNotice)"/g, '')),
    comments: /<w:comment\s/.test(commentsPart),
    trackedChanges: /<w:(ins|del|moveFrom|moveTo)\b/.test(documentXml),
    contentControls: /<w:sdt\b/.test(documentXml),
    fields: /<w:(fldSimple|fldChar|instrText)\b/.test(documentXml),
    bookmarks: /<w:bookmarkStart\b/.test(documentXml),
    math: /<m:oMath\b/.test(documentXml),
    nonImageDrawings: drawings > blips || /<w:pict\b/.test(documentXml),
    images: some(/^word\/media\/[^/]+$/),
    externalHyperlinks: new RegExp(`Type="${REL_HYPERLINK}"`).test(rels),
    multipleSections: (documentXml.match(/<w:sectPr(?=[\s/>])/g) || []).length > 1,
    embeddedObjects: some(/^word\/embeddings\//) || /<w:object\b/.test(documentXml),
    macros: has('word/vbaProject.bin'),
    customXml: some(/^customXml\//),
    digitalSignature: some(/^_xmlsignatures\//),
    trackChangesEnabled: /<w:trackChanges\b/.test(settings)
  }
}

// ─── Public capture API ─────────────────────────────────────────────────────

/**
 * ACTIVE analyzer. Capture the structural analysis of an imported `.docx`
 * package: part inventory with digests, feature detection and the refusal
 * rules for constructs that cannot be safely re-authored. Native publication
 * pins the physical source to `sha256` and keeps `bytes` as the source-bound
 * baseline for the source-preserving adapters.
 * Throws `OoxmlPreservationError` with code `invalid-package` for input that
 * is not a plausible Word package.
 */
export function analyzeDocxPackage(bytes: Buffer): OoxmlPackageAnalysis {
  let parts: OoxmlZipPart[]
  try {
    parts = readZipParts(bytes)
  } catch (error) {
    throw new OoxmlPreservationError('invalid-package', (error as Error).message)
  }
  const document = findPart(parts, MAIN_DOCUMENT)
  if (!document) throw new OoxmlPreservationError('invalid-package', 'Package has no word/document.xml; not a Word document')
  if (document.data.length > MAX_DOCUMENT_XML_BYTES) {
    throw new OoxmlPreservationError('invalid-package', 'word/document.xml exceeds the size limit')
  }
  const documentXml = document.data.toString('utf8')
  if (!/<w:document[\s>]/.test(documentXml)) {
    throw new OoxmlPreservationError('invalid-package', 'word/document.xml is not a WordprocessingML document')
  }
  if (!findPart(parts, CONTENT_TYPES)) {
    throw new OoxmlPreservationError('invalid-package', 'Package has no [Content_Types].xml')
  }
  const features = detectFeatures(parts, documentXml)
  const blockers = packageBlockers(parts, documentXml)
  const warnings: string[] = []
  if (features.headersFooters) warnings.push('Headers and footers are preserved as-is; they are not editable in this application.')
  if (features.comments) warnings.push('Comment definitions are preserved, but comments cannot be added or edited here.')
  if (features.trackChangesEnabled) warnings.push('Track Changes is enabled in this document; edits saved elsewhere may record revisions.')
  if (features.macros) warnings.push('The package contains a macro project; it is carried over untouched.')
  if (features.customXml) warnings.push('Custom XML data parts are preserved byte-for-byte.')
  return {
    sha256: sha256(bytes),
    bytes: bytes.length,
    partCount: parts.length,
    parts: parts.map((part) => ({ name: part.name, bytes: part.data.length, sha256: sha256(part.data) })),
    features,
    mergeable: blockers.length === 0,
    blockers,
    warnings
  }
}

// ─── Relationship helpers ───────────────────────────────────────────────────

interface Relationship {
  id: string
  type: string
  target: string
  targetMode?: string
  /** Raw attribute text, reused verbatim when re-emitting. */
  rawTarget: string
}

function parseRelationships(xml: string, label: string): Relationship[] {
  if (!/<Relationships[\s>]/.test(xml)) {
    throw new OoxmlPreservationError('invalid-package', `${label} relationship part is malformed`)
  }
  const relationships: Relationship[] = []
  const tags = xml.match(/<Relationship\b[^>]*?\/?>/g) || []
  if (tags.length > MAX_RELATIONSHIPS) {
    throw new OoxmlPreservationError('invalid-package', `${label} has too many relationships`)
  }
  for (const tag of tags) {
    const attr = (name: string): string | undefined => {
      const match = new RegExp(`\\s${name}="([^"]*)"`).exec(tag)
      return match ? match[1] : undefined
    }
    const id = attr('Id')
    const type = attr('Type')
    const target = attr('Target')
    if (!id || !type || target === undefined) {
      throw new OoxmlPreservationError('invalid-package', `${label} has a relationship without Id/Type/Target`)
    }
    relationships.push({ id, type, target, targetMode: attr('TargetMode'), rawTarget: target })
  }
  return relationships
}

const escapeXmlAttr = (value: string): string =>
  value.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;')

const unescapeXmlAttr = (value: string): string =>
  value.replace(/&quot;/g, '"').replace(/&gt;/g, '>').replace(/&lt;/g, '<').replace(/&amp;/g, '&')

function nextRelationshipId(existing: readonly Relationship[], taken: Set<string>): string {
  let max = 0
  for (const rel of existing) {
    const match = /^rId(\d+)$/.exec(rel.id)
    if (match) max = Math.max(max, Number(match[1]))
  }
  let candidate = `rId${max + 1}`
  while (taken.has(candidate)) candidate = `rId${++max + 1}`
  taken.add(candidate)
  return candidate
}

/** Insert relationship elements before `</Relationships>`. */
function appendRelationships(xml: string, additions: string[]): string {
  if (!additions.length) return xml
  const close = xml.lastIndexOf('</Relationships>')
  if (close === -1) throw new OoxmlPreservationError('merge-failed', 'Relationship part is missing its closing tag')
  return xml.slice(0, close) + additions.join('') + xml.slice(close)
}

// ─── Content types helpers ──────────────────────────────────────────────────

function ensureImageDefaults(contentTypesXml: string, extensions: ReadonlySet<string>): string {
  const additions: string[] = []
  extensions.forEach((extension) => {
    const contentType = IMAGE_CONTENT_TYPES[extension]
    if (!contentType) throw new OoxmlPreservationError('merge-failed', `No known content type for image extension .${extension}`)
    if (!new RegExp(`Extension="${extension}"`, 'i').test(contentTypesXml)) {
      additions.push(`<Default Extension="${extension}" ContentType="${contentType}"/>`)
    }
  })
  if (!additions.length) return contentTypesXml
  const close = contentTypesXml.lastIndexOf('</Types>')
  if (close === -1) throw new OoxmlPreservationError('merge-failed', '[Content_Types].xml is missing its closing tag')
  return contentTypesXml.slice(0, close) + additions.join('') + contentTypesXml.slice(close)
}

function ensureOverride(contentTypesXml: string, partName: string, contentType: string): string {
  if (contentTypesXml.includes(`PartName="/${partName}"`)) return contentTypesXml
  const close = contentTypesXml.lastIndexOf('</Types>')
  if (close === -1) throw new OoxmlPreservationError('merge-failed', '[Content_Types].xml is missing its closing tag')
  return `${contentTypesXml.slice(0, close)}<Override PartName="/${partName}" ContentType="${contentType}"/>${contentTypesXml.slice(close)}`
}

// ─── Numbering merge ────────────────────────────────────────────────────────

interface NumberingMerge {
  numberingXml: string | undefined
  bodyRewrites: Map<string, string>
  addedPart: boolean
}

const maxAttrValue = (xml: string, attr: string): number => {
  let max = 0
  for (const match of Array.from(xml.matchAll(new RegExp(`${attr}="(\\d+)"`, 'g')))) max = Math.max(max, Number(match[1]))
  return max
}

function mergeNumbering(
  originalNumberingXml: string | undefined,
  newNumberingXml: string,
  newBodyContent: string
): NumberingMerge {
  const abstractBlocks = newNumberingXml.match(/<w:abstractNum\b[^>]*>[\s\S]*?<\/w:abstractNum>/g) || []
  const numBlocks = newNumberingXml.match(/<w:num\b[^>]*>[\s\S]*?<\/w:num>/g) || []
  const referenced = Array.from(new Set(Array.from(newBodyContent.matchAll(/<w:numId w:val="([^"]+)"\/>/g)).map((m) => m[1])))
  if (!referenced.length) return { numberingXml: originalNumberingXml, bodyRewrites: new Map(), addedPart: false }
  if (!abstractBlocks.length || !numBlocks.length) {
    throw new OoxmlPreservationError('merge-failed', 'The exported document references numbering definitions that are missing')
  }
  for (const id of referenced) {
    if (!/^\d+$/.test(id)) {
      throw new OoxmlPreservationError('merge-failed', `The exported document uses an unresolved numbering reference ${JSON.stringify(id)}`)
    }
  }
  if (originalNumberingXml === undefined) {
    // No numbering part in the original: adopt the exported one wholesale; ids cannot collide.
    return { numberingXml: newNumberingXml, bodyRewrites: new Map(), addedPart: true }
  }
  if (!/<\/w:numbering>/.test(originalNumberingXml)) {
    throw new OoxmlPreservationError('merge-failed', 'The original numbering part is malformed')
  }
  const oldAbstractIds = abstractBlocks.map((block) => {
    const match = /<w:abstractNum\b[^>]*\bw:abstractNumId="(\d+)"/.exec(block)
    if (!match) throw new OoxmlPreservationError('merge-failed', 'The exported numbering part is malformed')
    return match[1]
  })
  const oldNumIds = numBlocks.map((block) => {
    const match = /<w:num\b[^>]*\bw:numId="(\d+)"/.exec(block)
    if (!match) throw new OoxmlPreservationError('merge-failed', 'The exported numbering part is malformed')
    return match[1]
  })
  for (const id of referenced) {
    if (!oldNumIds.includes(id)) {
      throw new OoxmlPreservationError('merge-failed', `The exported document references numbering instance ${id} that does not exist`)
    }
  }
  let nextAbstract = maxAttrValue(originalNumberingXml, 'w:abstractNumId') + 1
  let nextNum = maxAttrValue(originalNumberingXml, 'w:numId') + 1
  const abstractMap = new Map(oldAbstractIds.map((id) => [id, String(nextAbstract++)]))
  const numMap = new Map(oldNumIds.map((id) => [id, String(nextNum++)]))
  const rewritten = [...abstractBlocks, ...numBlocks].map((block) => {
    let out = block
    out = out.replace(/(<w:abstractNum\b[^>]*\bw:abstractNumId=")(\d+)(")/, (_m, pre, id, post) => pre + abstractMap.get(id) + post)
    out = out.replace(/(<w:num\b[^>]*\bw:numId=")(\d+)(")/, (_m, pre, id, post) => pre + numMap.get(id) + post)
    out = out.replace(/(<w:abstractNumId\b[^>]*\bw:val=")(\d+)(")/g, (_m, pre, id, post) => pre + (abstractMap.get(id) ?? id) + post)
    return out
  })
  const numberingXml = originalNumberingXml.replace('</w:numbering>', rewritten.join('') + '</w:numbering>')
  return { numberingXml, bodyRewrites: numMap, addedPart: false }
}

// ─── Relationship-aware body rewrite ────────────────────────────────────────

interface RelRewrite {
  body: string
  relAdditions: string[]
  mediaParts: OoxmlZipPart[]
  imageExtensions: Set<string>
  warnings: string[]
}

function rewriteBodyRelationships(
  newBodyContent: string,
  newRels: readonly Relationship[],
  newParts: readonly OoxmlZipPart[],
  originalRels: readonly Relationship[],
  originalParts: readonly OoxmlZipPart[]
): RelRewrite {
  const referenced = Array.from(new Set(Array.from(newBodyContent.matchAll(/\br:(?:id|embed|link)="([^"]+)"/g)).map((m) => m[1])))
  const warnings: string[] = []
  const relAdditions: string[] = []
  const mediaParts: OoxmlZipPart[] = []
  const imageExtensions = new Set<string>()
  if (!referenced.length) return { body: newBodyContent, relAdditions, mediaParts, imageExtensions, warnings }
  const newById = new Map(newRels.map((rel) => [rel.id, rel]))
  const taken = new Set(originalRels.map((rel) => rel.id))
  let body = newBodyContent
  for (const oldId of referenced) {
    const rel = newById.get(oldId)
    if (!rel) {
      throw new OoxmlPreservationError('merge-failed', `The exported document references relationship ${oldId} that does not exist`)
    }
    const freshId = nextRelationshipId(originalRels, taken)
    if (rel.targetMode === 'External' || rel.type === REL_HYPERLINK) {
      const url = unescapeXmlAttr(rel.target)
      if (!/^(https?:|mailto:)/i.test(url)) {
        throw new OoxmlPreservationError('merge-failed', `Refusing to merge a hyperlink with an unsafe target: ${url.slice(0, 80)}`)
      }
      relAdditions.push(`<Relationship Id="${freshId}" Type="${REL_HYPERLINK}" Target="${escapeXmlAttr(url)}" TargetMode="External"/>`)
    } else if (rel.type === REL_IMAGE) {
      if (/^(\/|\\)|\.\.|^[a-zA-Z]:/.test(rel.target)) {
        throw new OoxmlPreservationError('merge-failed', `Unsafe image relationship target: ${rel.target}`)
      }
      const sourceName = `word/${rel.target}`
      const source = findPart(newParts, sourceName)
      if (!source) throw new OoxmlPreservationError('merge-failed', `The exported package is missing image part ${sourceName}`)
      const extension = (sourceName.split('.').pop() || '').toLowerCase()
      if (!IMAGE_CONTENT_TYPES[extension]) {
        throw new OoxmlPreservationError('merge-failed', `Unsupported image extension in exported package: .${extension}`)
      }
      imageExtensions.add(extension)
      let targetName = sourceName
      const existing = findPart(originalParts, targetName)
      if (existing && !existing.data.equals(source.data)) {
        // Name collision with different bytes: allocate a fresh media name.
        const base = targetName.slice(0, targetName.length - extension.length - 1)
        let counter = 1
        while (findPart(originalParts, targetName) || mediaParts.some((part) => part.name === targetName)) {
          targetName = `${base}-merged${counter++}.${extension}`
        }
      }
      if (!findPart(originalParts, targetName) && !mediaParts.some((part) => part.name === targetName)) {
        mediaParts.push({ name: targetName, data: source.data })
      }
      relAdditions.push(`<Relationship Id="${freshId}" Type="${REL_IMAGE}" Target="${escapeXmlAttr(targetName.slice('word/'.length))}"/>`)
    } else {
      // Numbering/footnotes are handled by dedicated merges; anything else is unexpected.
      throw new OoxmlPreservationError('merge-failed', `The exported document references an unsupported relationship type: ${rel.type}`)
    }
    body = body.replace(new RegExp(`(r:(?:id|embed|link))="${oldId.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}"`, 'g'), `$1="${freshId}"`)
  }
  return { body, relAdditions, mediaParts, imageExtensions, warnings }
}

// ─── Style compatibility check ──────────────────────────────────────────────

function missingStyleWarnings(newBodyContent: string, originalStylesXml: string | undefined): string[] {
  const referenced = new Set<string>()
  for (const match of Array.from(newBodyContent.matchAll(/<w:(pStyle|rStyle|tblStyle) w:val="([^"]+)"/g))) referenced.add(match[2])
  if (!referenced.size) return []
  if (originalStylesXml === undefined) {
    return [`The original document has no style definitions; styles used by the edited content (${Array.from(referenced).join(', ')}) render with default formatting.`]
  }
  const missing = Array.from(referenced).filter((id) => !originalStylesXml.includes(`w:styleId="${id}"`))
  return missing.length
    ? [`The original document does not define styles used by the edited content (${missing.join(', ')}); affected text renders with default formatting.`]
    : []
}

// ─── Structural validation of merged XML ────────────────────────────────────

function assertWellFormedDocument(documentXml: string): void {
  if ((documentXml.match(/<w:body(?=[\s>])/g) || []).length !== 1 ||
      (documentXml.match(/<\/w:body>/g) || []).length !== 1) {
    throw new OoxmlPreservationError('merge-failed', 'Merged document failed structural validation (body element)')
  }
  let bodyCount = 0
  let documentCount = 0
  try {
    const tree = parseDocument(documentXml, { xmlMode: true, recognizeSelfClosing: true })
    const walk = (nodes: unknown[]): void => {
      for (const node of nodes) {
        if (node && typeof node === 'object' && 'name' in node) {
          const element = node as { name: string; children?: unknown[] }
          if (element.name === 'w:body') bodyCount++
          if (element.name === 'w:document') documentCount++
          if (Array.isArray(element.children)) walk(element.children)
        }
      }
    }
    walk(tree.children as unknown[])
  } catch (error) {
    throw new OoxmlPreservationError('merge-failed', `Merged document is not well-formed XML: ${(error as Error).message}`)
  }
  if (bodyCount !== 1 || documentCount !== 1) {
    throw new OoxmlPreservationError('merge-failed', 'Merged document failed structural validation (parsed element counts)')
  }
}

// ═══ Legacy API: HTML round-trip merge (no production caller) ════════════════

/**
 * Merge a freshly exported document (`exportedBytes`, legacy output of
 * `exportDocx`) back into the original package (`originalBytes`, the exact
 * bytes captured at import time). All original parts except the regenerated
 * body and the minimal supporting parts (relationships, content types,
 * numbering, footnotes, media) are preserved byte-for-byte.
 *
 * Throws `OoxmlPreservationError` code `merge-blocked` (with `blockers`) when
 * the original package contains constructs the merge cannot safely preserve,
 * and `merge-failed` when the exported package is inconsistent. Callers must
 * treat both as "do not overwrite the user's file".
 *
 * @deprecated Legacy HTML round-trip merge, retained for compatibility
 * coverage only. Captured DOCX content is published through the native
 * source-bound compiler, never through this merge. Do not add production
 * callers.
 */
export function mergeDocxPreservingPackage(originalBytes: Buffer, exportedBytes: Buffer): OoxmlMergeResult {
  let originalParts: OoxmlZipPart[]
  let newParts: OoxmlZipPart[]
  try {
    originalParts = readZipParts(originalBytes)
    newParts = readZipParts(exportedBytes)
  } catch (error) {
    throw new OoxmlPreservationError('invalid-package', (error as Error).message)
  }

  const originalDocument = findPart(originalParts, MAIN_DOCUMENT)
  const originalContentTypes = findPart(originalParts, CONTENT_TYPES)
  const newDocument = findPart(newParts, MAIN_DOCUMENT)
  if (!originalDocument || !originalContentTypes) {
    throw new OoxmlPreservationError('invalid-package', 'The original package is not a Word document')
  }
  if (!newDocument || !findPart(newParts, CONTENT_TYPES)) {
    throw new OoxmlPreservationError('invalid-package', 'The exported package is not a Word document')
  }
  if (originalDocument.data.length > MAX_DOCUMENT_XML_BYTES || newDocument.data.length > MAX_DOCUMENT_XML_BYTES) {
    throw new OoxmlPreservationError('merge-failed', 'word/document.xml exceeds the size limit')
  }

  const originalXml = originalDocument.data.toString('utf8')
  const newXml = newDocument.data.toString('utf8')

  // Refuse when the original body cannot be safely replaced.
  const blockers = packageBlockers(originalParts, originalXml)
  if (blockers.length) {
    throw new OoxmlPreservationError('merge-blocked',
      `This Word document cannot be safely merged because ${blockers.join('; ')}. Save to a new file or as HTML to avoid destroying content.`,
      blockers)
  }

  const originalBody = extractBody(originalXml, 'original')
  const newBody = extractBody(newXml, 'exported')

  // New body must itself be free of constructs we never produce or cannot merge.
  for (const rule of BODY_BLOCKERS) {
    if (rule.pattern.test(newBody.content)) {
      throw new OoxmlPreservationError('merge-failed', `The exported content cannot be merged: ${rule.reason}`)
    }
  }
  if (ENDNOTE_REFERENCE.test(newBody.content)) {
    throw new OoxmlPreservationError('merge-failed', `The exported content cannot be merged: ${ENDNOTE_REASON}`)
  }

  const warnings: string[] = []
  const preservedParts: string[] = []
  const replacedParts: string[] = []
  const updatedParts: string[] = []
  const addedParts: string[] = []

  // Relationships referenced by the new body must be re-issued in the original rels.
  const newRelsXml = findPart(newParts, MAIN_RELS)?.data.toString('utf8') || '<?xml version="1.0" encoding="UTF-8"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"></Relationships>'
  const originalRelsPart = findPart(originalParts, MAIN_RELS)
  const originalRelsXml = originalRelsPart?.data.toString('utf8')
    || '<?xml version="1.0" encoding="UTF-8" standalone="yes"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"></Relationships>'
  const newRels = parseRelationships(newRelsXml, 'exported')
  const originalRels = parseRelationships(originalRelsXml, 'original')

  const rewrite = rewriteBodyRelationships(newBody.content, newRels, newParts, originalRels, originalParts)
  warnings.push(...rewrite.warnings)
  let bodyContent = rewrite.body

  // Numbering: remap list ids so original numbering definitions survive.
  const originalNumbering = findPart(originalParts, NUMBERING_PART)?.data.toString('utf8')
  let mergedNumberingXml = originalNumbering
  let numberingAdded = false
  if (/<w:numId w:val="/.test(bodyContent)) {
    const newNumberingPart = findPart(newParts, NUMBERING_PART)
    if (!newNumberingPart) {
      throw new OoxmlPreservationError('merge-failed', 'The exported document uses lists but has no numbering part')
    }
    const numbering = mergeNumbering(originalNumbering, newNumberingPart.data.toString('utf8'), bodyContent)
    mergedNumberingXml = numbering.numberingXml
    numberingAdded = numbering.addedPart
    numbering.bodyRewrites.forEach((newId, oldId) => {
      bodyContent = bodyContent.replace(new RegExp(`<w:numId w:val="${oldId}"/>`, 'g'), `<w:numId w:val="${newId}"/>`)
    })
  }

  // Footnotes: regenerate the definitions part; layout of notes resets.
  const hasFootnoteRefs = /<w:footnoteReference\b/.test(bodyContent)
  let mergedFootnotesXml: string | undefined
  let footnotesAdded = false
  if (hasFootnoteRefs) {
    const newFootnotes = findPart(newParts, FOOTNOTES_PART)
    if (!newFootnotes) {
      throw new OoxmlPreservationError('merge-failed', 'The exported document uses footnotes but has no footnotes part')
    }
    const originalFootnotes = findPart(originalParts, FOOTNOTES_PART)
    mergedFootnotesXml = newFootnotes.data.toString('utf8')
    footnotesAdded = !originalFootnotes
    if (originalFootnotes) {
      warnings.push('Footnote text was preserved; original footnote formatting was regenerated with defaults.')
    }
  }

  // Content types: image defaults and overrides for any parts we add.
  let contentTypesXml = originalContentTypes.data.toString('utf8')
  contentTypesXml = ensureImageDefaults(contentTypesXml, rewrite.imageExtensions)
  if (numberingAdded) contentTypesXml = ensureOverride(contentTypesXml, NUMBERING_PART, CT_NUMBERING)
  if (footnotesAdded) contentTypesXml = ensureOverride(contentTypesXml, FOOTNOTES_PART, CT_FOOTNOTES)

  // Relationships: append hyperlink/image rels, plus rels for parts we touch.
  let relsXml = appendRelationships(originalRelsXml, rewrite.relAdditions)
  const ensureRel = (type: string, target: string): void => {
    if (new RegExp(`Type="${type.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}"`).test(relsXml)) return
    const current = parseRelationships(relsXml, 'merged')
    const id = nextRelationshipId(current, new Set(current.map((rel) => rel.id)))
    relsXml = appendRelationships(relsXml, [`<Relationship Id="${id}" Type="${type}" Target="${target}"/>`])
  }
  if (numberingAdded) ensureRel(REL_NUMBERING, 'numbering.xml')
  if (mergedFootnotesXml !== undefined) ensureRel(REL_FOOTNOTES, 'footnotes.xml')

  // Style compatibility: warn, never silently pretend fidelity.
  warnings.push(...missingStyleWarnings(bodyContent, findPart(originalParts, 'word/styles.xml')?.data.toString('utf8')))

  // Assemble the merged document.xml, keeping the original section properties.
  const mergedDocumentXml = originalBody.prefix + bodyContent + originalBody.sectPr + originalBody.suffix
  if (Buffer.byteLength(mergedDocumentXml) > MAX_DOCUMENT_XML_BYTES) {
    throw new OoxmlPreservationError('merge-failed', 'Merged word/document.xml exceeds the size limit')
  }
  assertWellFormedDocument(mergedDocumentXml)

  // Rebuild the package: original order, replacing only what changed.
  const replacements = new Map<string, string>()
  replacements.set(MAIN_DOCUMENT, mergedDocumentXml)
  replacements.set(MAIN_RELS, relsXml)
  replacements.set(CONTENT_TYPES, contentTypesXml)
  if (mergedNumberingXml !== undefined && mergedNumberingXml !== originalNumbering) {
    replacements.set(NUMBERING_PART, mergedNumberingXml)
  }
  if (mergedFootnotesXml !== undefined) replacements.set(FOOTNOTES_PART, mergedFootnotesXml)

  const output: OoxmlZipPart[] = []
  const emitted = new Set<string>()
  for (const part of originalParts) {
    const replacement = replacements.get(part.name)
    if (replacement !== undefined) {
      output.push({ name: part.name, data: Buffer.from(replacement, 'utf8') })
      emitted.add(part.name)
      if (part.name === MAIN_DOCUMENT) replacedParts.push(part.name)
      else updatedParts.push(part.name)
    } else {
      output.push(part)
      preservedParts.push(part.name)
    }
  }
  if (numberingAdded && mergedNumberingXml !== undefined && !emitted.has(NUMBERING_PART)) {
    output.push({ name: NUMBERING_PART, data: Buffer.from(mergedNumberingXml, 'utf8') })
    addedParts.push(NUMBERING_PART)
  }
  if (footnotesAdded && mergedFootnotesXml !== undefined && !emitted.has(FOOTNOTES_PART)) {
    output.push({ name: FOOTNOTES_PART, data: Buffer.from(mergedFootnotesXml, 'utf8') })
    addedParts.push(FOOTNOTES_PART)
  }
  if (!originalRelsPart && !emitted.has(MAIN_RELS)) {
    output.push({ name: MAIN_RELS, data: Buffer.from(relsXml, 'utf8') })
    addedParts.push(MAIN_RELS)
  }
  for (const media of rewrite.mediaParts) {
    output.push(media)
    addedParts.push(media.name)
  }

  const bytes = writeZipParts(output)
  return {
    bytes,
    sha256: sha256(bytes),
    preservedParts,
    replacedParts,
    updatedParts,
    addedParts,
    warnings
  }
}
