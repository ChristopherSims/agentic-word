/**
 * Structured comment-scope expansion for native Word annotation ranges.
 *
 * `annotations.ts` splices `w:commentRangeStart`/`w:commentRangeEnd` only into
 * *plain* paragraphs: a boundary paragraph carrying a bookmark (`w:bookmarkStart`,
 * the ordinary case in real Word documents) or an unresolved run-level tracked
 * change (`w:ins`/`w:del`) refuses with "Word annotation edits require a plain
 * paragraph". This module is a standalone, additive scope layer that widens the
 * set of provable boundary paragraphs without touching that verified code path:
 *
 *   - zero-width markup (`w:bookmarkStart`/`w:bookmarkEnd`, `w:proofErr`,
 *     `w:permStart`/`w:permEnd`, `w:lastRenderedPageBreak`) is modeled as
 *     zero-width passthrough items and re-emitted byte-verbatim at its exact
 *     source position, so bookmark markup survives the splice untouched;
 *   - an unresolved `w:ins`/`w:del` span is modeled as one opaque text-bearing
 *     item that is re-emitted byte-verbatim; a range boundary may sit at or
 *     outside the span's edges, but a boundary strictly *inside* a span refuses
 *     (fail-closed): the annotation importer itself refuses markers inside a
 *     revision span, and a marker dropped by accept/reject would leave the
 *     marker pair unbalanced;
 *   - table-hosted boundary paragraphs are resolved exactly like the verified
 *     importer resolves them ("where provable"): an offset must address exactly
 *     one descendant `w:p`.
 *
 * Everything else (hyperlinks, drawings, fields, tabs, explicit breaks,
 * content controls, `w:moveFrom`/`w:moveTo` halves) still refuses. A target
 * whose boundary paragraphs are plain is classified `native` and produces bytes
 * identical to `addWordCommentRange` (integration tests pin that equality), so
 * wiring this layer in is behaviour-preserving for every currently supported
 * shape. `extended` marks the genuinely new capability.
 *
 * Source-preserving contract: the module is pure — inputs are never mutated,
 * refusals throw before any output is produced, and every byte it does not
 * explicitly own is re-emitted verbatim.
 */
import {
  attribute, children, escapeXml, name, namespace, parseXml, raw, text, WORD_NAMESPACES, type XmlNode
} from './xml'
import {
  commentRangeTargetFromAnchors, nextCommentSourceId,
  type WordCommentDraft, type WordCommentRangeMoveOptions, type WordCommentRangeTarget
} from './annotations'
import { renderWordCommentBody } from './comment-body'
import { wordNestedInsertionHistoryRevisions } from './revision-history'
import {
  flattenWordCommentBody, isWordCommentBody,
  type WordCommentBody
} from '../../shared/ooxml-comment-body'
import {
  hasNoControls, isWordAnnotationAuthor, isWordAnnotationDate, isWordCommentText,
  type WordAnnotationAnchor
} from '../../shared/ooxml-annotations'

// ─── Document body access (mirrors the annotation importer's block ordering) ───

interface ScopeDocumentView {
  blocks: XmlNode[]
  /** Element prefix bound to the Word namespace of this document, e.g. `w` or `''`. */
  prefix: string
  wordNamespace: string
}

function scopeDocument(documentXml: string): ScopeDocumentView {
  const parsed = parseXml(documentXml)
  const documents = parsed.children.filter(node => name(node) === 'w:document')
  if (documents.length !== 1) throw new Error('Word comment scope requires exactly one document root')
  const bodies = children(documents[0]).filter(node => name(node) === 'w:body')
  if (bodies.length !== 1) throw new Error('Word comment scope requires exactly one body')
  const blocks = children(bodies[0]).filter(node => (name(node) || node.type === 'comment') && name(node) !== 'w:sectPr')
  if (blocks.length > 10000) throw new Error('Word comment scope block limit exceeded')
  const rootName = 'name' in documents[0] ? documents[0].name : ''
  const prefix = rootName.includes(':') ? rootName.split(':')[0] : ''
  const wordNamespace = namespace(documents[0], prefix)
  if (!wordNamespace || !WORD_NAMESPACES.has(wordNamespace)) throw new Error('Unsupported Word document namespace')
  return { blocks, prefix, wordNamespace }
}

function checkScopeBlockIds(blocks: XmlNode[], blockIds: string[]): void {
  if (!Array.isArray(blockIds) || blockIds.length !== blocks.length ||
      blockIds.some(id => typeof id !== 'string' || !/^[a-zA-Z0-9_-]{1,128}$/.test(id)) ||
      new Set(blockIds).size !== blockIds.length) {
    throw new Error('Word comment scope block identities do not match the document blocks')
  }
}

function scopeDescendants(node: XmlNode): XmlNode[] {
  return children(node).flatMap(child => [child, ...scopeDescendants(child)])
}

/** Concatenated `w:t` text of a block (the canonical anchor coordinate space). */
function scopeBlockText(block: XmlNode): string {
  return children(block).map(collect).join('')
  function collect(node: XmlNode): string {
    return name(node) === 'w:t' ? text(node) : children(node).map(collect).join('')
  }
}

interface ScopeParagraphSpan {
  node: XmlNode
  start: number
  end: number
}

/** Canonical `w:t` text of a single paragraph (the anchor coordinate space). */
function scopeParagraphText(paragraph: XmlNode): string {
  let output = ''
  const walk = (node: XmlNode): void => {
    if (name(node) === 'w:t') { output += text(node); return }
    for (const child of children(node)) walk(child)
  }
  walk(paragraph)
  return output
}

function scopeParagraphSpans(block: XmlNode): ScopeParagraphSpan[] {
  const spans: ScopeParagraphSpan[] = []
  let cursor = 0
  const walk = (node: XmlNode): void => {
    if (name(node) === 'w:t') { cursor += text(node).length; return }
    if (name(node) === 'w:p') {
      const start = cursor
      for (const child of children(node)) walk(child)
      spans.push({ node, start, end: cursor })
      return
    }
    for (const child of children(node)) walk(child)
  }
  walk(block)
  return spans
}

/**
 * Resolve a block-relative offset to the single paragraph that provably owns
 * it, plus the offset inside that paragraph. Offsets that address no paragraph,
 * or a boundary shared by two paragraphs (e.g. the seam between two table
 * cells), refuse rather than guessing.
 */
function scopeParagraphAtOffset(block: XmlNode, offset: number): { node: XmlNode; offset: number } {
  if (!Number.isInteger(offset) || offset < 0) throw new Error('Word comment range boundary outside the block text')
  const matches = scopeParagraphSpans(block).filter(span => span.start <= offset && offset <= span.end)
  if (matches.length !== 1) throw new Error('Word comment range offset does not address exactly one paragraph')
  const target = matches[0]
  if (name(target.node) !== 'w:p') throw new Error('Word comment range requires a paragraph anchor')
  return { node: target.node, offset: offset - target.start }
}

/**
 * Unicode-aware boundary check: offsets address UTF-16 code units, and a range
 * boundary may never split a surrogate pair.
 */
function assertScopeBoundary(value: string, offset: number): void {
  if (!Number.isInteger(offset) || offset < 0 || offset > value.length) {
    throw new Error('Word comment range boundary outside the block text')
  }
  if (offset > 0) {
    const before = value.charCodeAt(offset - 1)
    if (before >= 0xd800 && before <= 0xdbff) throw new Error('Word comment range splits a surrogate pair')
  }
}

// ─── Structured paragraph model ───

/** Zero-width markup re-emitted byte-verbatim at its exact source position. */
const SCOPE_ZERO_WIDTH_MARKUP = new Set([
  'w:bookmarkStart', 'w:bookmarkEnd', 'w:proofErr', 'w:permStart', 'w:permEnd', 'w:lastRenderedPageBreak'
])
const SCOPE_COMMENT_MARKERS = new Set(['w:commentRangeStart', 'w:commentRangeEnd'])

/** Bounded opaqueness: a text-bearing construct that is passed through whole. */
const SCOPE_OPAQUE_SPANS = new Set(['w:ins', 'w:del'])

export type WordCommentScopeConstructKind = 'markup' | 'revision-span' | 'comment-marker' | 'reference-run'

export interface WordCommentScopeConstruct {
  /** Word-normalized tag, e.g. `w:bookmarkStart`, `w:ins`, `w:commentRangeStart`. */
  tag: string
  kind: WordCommentScopeConstructKind
  /** Paragraph-relative text offsets the construct covers (equal for zero-width). */
  start: number
  end: number
  /** Captured `w:id` of a revision span, else null. */
  revisionId: string | null
  revisionKind: 'insert' | 'delete' | null
}

export interface WordCommentScopeRevisionSpan {
  id: string
  kind: 'insert' | 'delete'
  /** Paragraph-relative text offsets of the whole span. */
  start: number
  end: number
}

type ScopeItemKind = 'text' | 'break' | 'markup' | 'revision-span'

interface ScopeItem {
  kind: ScopeItemKind
  tag: string
  start: number
  end: number
  rPr: string
  text: string
  xml: string
  revisionId: string | null
  revisionKind: 'insert' | 'delete' | null
}

interface ScopeParagraphModel {
  pPrXml: string
  items: ScopeItem[]
  constructs: WordCommentScopeConstruct[]
  revisionSpans: WordCommentScopeRevisionSpan[]
  unsupported: string[]
  textLength: number
}

/**
 * Canonical text width of an unresolved revision span, plus the importer's own
 * content proof: only `w:r` children holding `w:rPr` plus the span's text
 * element (`w:t` for insertions, `w:delText` for deletions), or a complete
 * nested tree proven by the revision-history adapter, are supported.
 * Anything else makes the whole paragraph unsupported, so a marker
 * can never be spliced into a span whose accept/reject semantics are unproven.
 *
 * Canonical comment anchors count `w:t` text only (`blockText`/`offsetOf`), so
 * an insertion contributes its `w:t` length while `w:delText` is invisible.
 * A deletion with inserted descendants can therefore have nonzero width.
 */
function scopeSpanTextLength(span: XmlNode, kind: 'insert' | 'delete', unsupported: string[],
  provenNestedMarkers: () => Set<string>): number {
  const nested = scopeDescendants(span).filter(node => SCOPE_OPAQUE_SPANS.has(name(node)))
  if (nested.length) {
    const proven = provenNestedMarkers()
    if ([span, ...nested].some(marker => !proven.has(attribute(marker, 'id') ?? ''))) {
      unsupported.push('unproven nested revision span')
    }
    // Anchor coordinates follow the canonical importer's w:t-only projection,
    // including insertions under deletion ancestors. The entire proven tree
    // remains one opaque span: no new marker can enter its interior.
    return scopeBlockText(span).length
  }
  const spanTag = kind === 'insert' ? 'w:ins' : 'w:del'
  const textTag = kind === 'insert' ? 'w:t' : 'w:delText'
  let length = 0
  for (const child of children(span)) {
    if (name(child) === 'w:r') {
      for (const entry of children(child)) {
        const entryTag = name(entry)
        if (entryTag === 'w:rPr') continue
        if (entryTag === textTag) {
          if (children(entry).some(piece => piece.type !== 'text')) unsupported.push(`unsupported ${textTag} content`)
          if (entryTag === 'w:t') length += text(entry).length
          continue
        }
        if (entry.type === 'text' && !entry.data.trim()) continue
        unsupported.push(`${entryTag || entry.type} inside ${spanTag}`)
      }
      continue
    }
    if (child.type === 'text' && !child.data.trim()) continue
    unsupported.push(`content inside ${spanTag}`)
  }
  return length
}

/** Build the structured inline model of one boundary paragraph. */
function scopeParagraphModel(paragraph: XmlNode, xml: string): ScopeParagraphModel {
  const items: ScopeItem[] = []
  const constructs: WordCommentScopeConstruct[] = []
  const revisionSpans: WordCommentScopeRevisionSpan[] = []
  const unsupported: string[] = []
  let pPrXml = ''
  let cursor = 0
  let nestedMarkers: Set<string> | undefined
  const provenNestedMarkers = (): Set<string> => {
    if (nestedMarkers) return nestedMarkers
    try {
      const blockIds = scopeDocument(xml).blocks.map((_, index) => `scope-proof-${index}`)
      nestedMarkers = new Set(wordNestedInsertionHistoryRevisions(xml, blockIds)
        .filter(revision => !revision.readOnly && revision.state === 'pending')
        .map(revision => revision.sourceId).filter((id): id is string => id !== null))
    } catch {
      nestedMarkers = new Set()
    }
    return nestedMarkers
  }
  for (const child of children(paragraph)) {
    const tag = name(child)
    if (child.type === 'text') {
      if (!child.data.trim()) continue
      unsupported.push('raw text in a paragraph')
      continue
    }
    if (tag === 'w:pPr') { pPrXml = raw(xml, child); continue }
    if (SCOPE_ZERO_WIDTH_MARKUP.has(tag) || SCOPE_COMMENT_MARKERS.has(tag)) {
      const isMarker = SCOPE_COMMENT_MARKERS.has(tag)
      if (isMarker && children(child).some(entry => !(entry.type === 'text' && !entry.data.trim()))) {
        unsupported.push(`nonempty ${tag}`)
        continue
      }
      items.push({
        kind: 'markup', tag, start: cursor, end: cursor, rPr: '', text: '',
        xml: raw(xml, child), revisionId: null, revisionKind: null
      })
      constructs.push({
        tag, kind: isMarker ? 'comment-marker' : 'markup',
        start: cursor, end: cursor, revisionId: null, revisionKind: null
      })
      continue
    }
    if (SCOPE_OPAQUE_SPANS.has(tag)) {
      const revisionKind: 'insert' | 'delete' = tag === 'w:ins' ? 'insert' : 'delete'
      const id = attribute(child, 'id')
      if (id === undefined || !/^\d{1,10}$/.test(id)) unsupported.push(`${tag} without a valid identity`)
      const length = scopeSpanTextLength(child, revisionKind, unsupported, provenNestedMarkers)
      items.push({
        kind: 'revision-span', tag, start: cursor, end: cursor + length, rPr: '', text: '',
        xml: raw(xml, child), revisionId: id ?? null, revisionKind
      })
      constructs.push({
        tag, kind: 'revision-span', start: cursor, end: cursor + length,
        revisionId: id ?? null, revisionKind
      })
      if (id !== undefined && /^\d{1,10}$/.test(id)) {
        revisionSpans.push({ id, kind: revisionKind, start: cursor, end: cursor + length })
      }
      cursor += length
      continue
    }
    if (tag !== 'w:r') {
      unsupported.push(tag || child.type)
      continue
    }
    // Plain run: `w:rPr` plus any interleaved `w:t` / inline `w:br` sequence.
    let rPr = ''
    let referenceOnly = false
    const pieces: Array<{ text: string; lineBreak: boolean }> = []
    const runUnsupported: string[] = []
    for (const entry of children(child)) {
      const entryTag = name(entry)
      if (entryTag === 'w:rPr') {
        if (rPr) runUnsupported.push('duplicate w:rPr')
        rPr = raw(xml, entry)
        continue
      }
      if (entryTag === 'w:t') {
        if (referenceOnly) runUnsupported.push('w:commentReference run with additional content')
        if (children(entry).some(piece => piece.type !== 'text')) runUnsupported.push('unsupported w:t content')
        pieces.push({ text: text(entry), lineBreak: false })
        continue
      }
      if (entryTag === 'w:br') {
        if (referenceOnly) runUnsupported.push('w:commentReference run with additional content')
        const type = attribute(entry, 'type')
        if (type && type !== 'textWrapping') runUnsupported.push(`w:br type ${type}`)
        pieces.push({ text: '', lineBreak: true })
        continue
      }
      if (entryTag === 'w:commentReference') {
        if (pieces.length) runUnsupported.push('w:commentReference run with additional content')
        referenceOnly = true
        continue
      }
      if (entry.type === 'text' && !entry.data.trim()) continue
      runUnsupported.push(entryTag || entry.type)
    }
    if (runUnsupported.length) {
      unsupported.push(...runUnsupported)
      continue
    }
    if (referenceOnly) {
      items.push({
        kind: 'markup', tag: 'w:commentReference', start: cursor, end: cursor, rPr: '', text: '',
        xml: raw(xml, child), revisionId: null, revisionKind: null
      })
      constructs.push({
        tag: 'w:commentReference', kind: 'reference-run',
        start: cursor, end: cursor, revisionId: null, revisionKind: null
      })
      continue
    }
    for (const piece of pieces) {
      if (piece.text === '' && !piece.lineBreak) continue
      if (piece.lineBreak) {
        items.push({
          kind: 'break', tag: 'w:r', start: cursor, end: cursor, rPr, text: '',
          xml: '', revisionId: null, revisionKind: null
        })
        continue
      }
      items.push({
        kind: 'text', tag: 'w:r', start: cursor, end: cursor + piece.text.length, rPr,
        text: piece.text, xml: '', revisionId: null, revisionKind: null
      })
      cursor += piece.text.length
    }
  }
  return { pPrXml, items, constructs, revisionSpans, unsupported, textLength: cursor }
}

/**
 * Rebuild a structured paragraph's inline content, splicing marker XML at the
 * requested paragraph-relative offsets. Runs split at splice points keep their
 * `w:rPr`; zero-width markup and revision spans are re-emitted verbatim. A
 * splice strictly inside a revision span refuses before any byte is produced.
 */
function emitScopeParagraph(
  model: ScopeParagraphModel, prefix: string, splices: Array<{ offset: number; xml: string }>
): string {
  if (model.unsupported.length) {
    throw new Error(`Word comment scope requires plain run content, found ${model.unsupported[0]}`)
  }
  for (const splice of splices) {
    if (!Number.isInteger(splice.offset) || splice.offset < 0 || splice.offset > model.textLength) {
      throw new Error('Word comment scope marker offset outside the paragraph text')
    }
    for (const span of model.revisionSpans) {
      if (splice.offset > span.start && splice.offset < span.end) {
        throw new Error('Word comment scope marker would land inside a tracked revision span')
      }
    }
  }
  const p = prefix ? prefix + ':' : ''
  const textRun = (chunk: string, rPr: string) =>
    chunk ? `<${p}r>${rPr}<${p}t xml:space="preserve">${escapeXml(chunk)}</${p}t></${p}r>` : ''
  let output = model.pPrXml
  const pending = [...splices].sort((a, b) => a.offset - b.offset)
  let position = 0
  for (const item of model.items) {
    if (item.kind === 'markup') {
      // Verbatim passthrough: markers at this offset are emitted after the
      // passthrough item, exactly like the verified plain-run rewriter, so a
      // native target reproduces byte-identical output.
      output += item.xml
      continue
    }
    if (item.kind === 'revision-span') {
      while (pending.length && pending[0].offset === position) output += pending.shift()!.xml
      output += item.xml
      position = item.end
      continue
    }
    const end = position + item.text.length
    while (pending.length && pending[0].offset === position) output += pending.shift()!.xml
    if (item.kind === 'break') {
      output += `<${p}r>${item.rPr}<${p}br/></${p}r>`
      continue
    }
    let cursor = 0
    while (pending.length && pending[0].offset < end) {
      const at = pending[0].offset - position
      output += textRun(item.text.slice(cursor, at), item.rPr)
      cursor = at
      output += pending.shift()!.xml
    }
    output += textRun(item.text.slice(cursor), item.rPr)
    position = end
  }
  while (pending.length && pending[0].offset === model.textLength) output += pending.shift()!.xml
  if (pending.length) throw new Error('Word comment scope marker offset outside the paragraph text')
  return output
}

/** Replace an element's inner content, preserving its opening tag verbatim. */
function replaceScopeElementContent(xml: string, node: XmlNode, inner: string): string {
  const nodeRaw = raw(xml, node)
  const nodeName = (node as { name?: string }).name
  if (!nodeName) throw new Error('Word XML element range unavailable')
  if (nodeRaw.endsWith('/>')) {
    return xml.slice(0, node.startIndex!) + nodeRaw.slice(0, -2) + '>' + inner + `</${nodeName}>` +
      xml.slice(node.endIndex! + 1)
  }
  const openEnd = nodeRaw.indexOf('>')
  if (openEnd === -1 || !nodeRaw.endsWith(`</${nodeName}>`)) throw new Error('Word XML element range unavailable')
  return xml.slice(0, node.startIndex!) + nodeRaw.slice(0, openEnd + 1) + inner + `</${nodeName}>` +
    xml.slice(node.endIndex! + 1)
}

// ─── Scope analysis ───

export type WordCommentScopeSupport = 'native' | 'extended' | 'refused'

export interface WordCommentScopeBoundary {
  /** Top-level block index in trusted order. */
  blockIndex: number
  blockId: string
  /** Block-relative requested offset. */
  offset: number
  /** Paragraph-relative offset the boundary resolves to. */
  paragraphOffset: number
  paragraphText: string
  paragraphTextLength: number
  constructs: WordCommentScopeConstruct[]
  revisionSpans: WordCommentScopeRevisionSpan[]
  unsupported: string[]
}

export interface WordCommentScopeAnalysis {
  /**
   * `native`: every boundary paragraph is plain, so the verified
   * `addWordCommentRange`/`moveWordCommentRangeBlocks` path already supports
   * the target byte-for-byte.
   * `extended`: a boundary paragraph carries zero-width markup and/or an
   * unresolved revision span; only this structured layer supports it.
   * `refused`: fail-closed; `refusals` states exactly why and nothing may be
   * written.
   */
  support: WordCommentScopeSupport
  refusals: string[]
  target: WordCommentRangeTarget
  /** Word element prefix of the document (used for newly authored markers). */
  prefix: string
  wordNamespace: string
  /**
   * One entry per range boundary, start first. A single-block range whose two
   * offsets resolve to the same paragraph yields two entries (start and end),
   * each carrying its own offset and paragraph report.
   */
  boundaries: WordCommentScopeBoundary[]
  /** Tags of constructs passed through verbatim at the boundaries, source order. */
  preservedConstructs: string[]
  /** Unresolved revision spans the range boundary paragraphs carry. */
  revisionSpans: Array<{ blockId: string; id: string; kind: 'insert' | 'delete'; start: number; end: number }>
}

function boundaryRefusal(
  blockIds: string[], block: XmlNode, index: number, offset: number, xml: string
): { boundary: WordCommentScopeBoundary | null; refusal: string | null } {
  try {
    assertScopeBoundary(scopeBlockText(block), offset)
  } catch (error) {
    return { boundary: null, refusal: (error as Error).message }
  }
  let resolved: { node: XmlNode; offset: number }
  try {
    resolved = scopeParagraphAtOffset(block, offset)
  } catch (error) {
    return { boundary: null, refusal: (error as Error).message }
  }
  let model: ScopeParagraphModel
  try {
    model = scopeParagraphModel(resolved.node, xml)
  } catch (error) {
    return { boundary: null, refusal: (error as Error).message }
  }
  const boundary: WordCommentScopeBoundary = {
    blockIndex: index, blockId: blockIds[index], offset, paragraphOffset: resolved.offset,
    paragraphText: scopeParagraphText(resolved.node), paragraphTextLength: model.textLength,
    constructs: model.constructs, revisionSpans: model.revisionSpans, unsupported: model.unsupported
  }
  if (model.unsupported.length) {
    return { boundary, refusal: `unsupported construct in the boundary paragraph: ${model.unsupported[0]}` }
  }
  for (const span of model.revisionSpans) {
    if (resolved.offset > span.start && resolved.offset < span.end) {
      return { boundary, refusal:
        `boundary falls inside the ${span.kind === 'insert' ? 'w:ins' : 'w:del'} revision span (id ${span.id})` }
    }
  }
  return { boundary, refusal: null }
}

/**
 * Classify a source-bound comment range target without writing anything.
 * Never throws for well-formed document XML: unsupported or unprovable targets
 * come back as `support: 'refused'` with the exact refusal reasons.
 */
export function analyzeWordCommentScope(
  documentXml: string, blockIds: string[], target: WordCommentRangeTarget
): WordCommentScopeAnalysis {
  const view = scopeDocument(documentXml)
  checkScopeBlockIds(view.blocks, blockIds)
  const refusals: string[] = []
  const base: WordCommentScopeAnalysis = {
    support: 'native', refusals, target, prefix: view.prefix, wordNamespace: view.wordNamespace,
    boundaries: [], preservedConstructs: [], revisionSpans: []
  }
  if (!target || typeof target !== 'object') {
    refusals.push('Invalid Word comment range target')
  } else {
    if (!Number.isInteger(target.startBlockIndex) || !Number.isInteger(target.endBlockIndex) ||
        target.startBlockIndex < 0 || target.endBlockIndex < target.startBlockIndex ||
        target.endBlockIndex >= view.blocks.length) {
      refusals.push('Word comment target block unavailable')
    }
    if (!Number.isInteger(target.start) || !Number.isInteger(target.end) || target.start < 0 ||
        (target.startBlockIndex === target.endBlockIndex && target.start > target.end)) {
      refusals.push('Invalid Word comment range')
    }
  }
  if (refusals.length) {
    return { ...base, support: 'refused', refusals }
  }
  const start = boundaryRefusal(
    blockIds, view.blocks[target.startBlockIndex], target.startBlockIndex, target.start, documentXml)
  const end = target.endBlockIndex === target.startBlockIndex && target.start === target.end
    ? start
    : boundaryRefusal(
      blockIds, view.blocks[target.endBlockIndex], target.endBlockIndex, target.end, documentXml)
  const boundaries: WordCommentScopeBoundary[] = []
  for (const entry of [start.boundary, end.boundary]) {
    if (entry && !boundaries.includes(entry)) boundaries.push(entry)
  }
  for (const refusal of Array.from(new Set([start.refusal, end.refusal]))) {
    if (refusal) refusals.push(refusal)
  }
  const preserved: string[] = []
  let extended = false
  for (const boundary of boundaries) {
    for (const construct of boundary.constructs) {
      if (construct.kind === 'revision-span' || construct.kind === 'markup') extended = true
      else continue
      if (!preserved.includes(construct.tag)) preserved.push(construct.tag)
    }
  }
  for (const boundary of boundaries) {
    for (const span of boundary.revisionSpans) {
      const duplicate = base.revisionSpans.some(entry =>
        entry.blockId === boundary.blockId && entry.id === span.id && entry.kind === span.kind &&
        entry.start === span.start && entry.end === span.end)
      if (duplicate) continue
      base.revisionSpans.push({ blockId: boundary.blockId, id: span.id, kind: span.kind, start: span.start, end: span.end })
    }
  }
  base.boundaries = boundaries
  base.preservedConstructs = preserved
  base.refusals = refusals
  base.support = refusals.length ? 'refused' : extended ? 'extended' : 'native'
  return base
}

// ─── Structured splicing ───

/**
 * Splice the paired markers into the exact paragraphs owning the range's two
 * boundaries (mirrors `spliceCommentRangeMarkers`, but boundary paragraphs may
 * carry zero-width markup and unresolved revision spans). Blocks between the
 * boundaries are spanned, never rewritten.
 */
function spliceScopeMarkers(
  xml: string, blockIds: string[], target: WordCommentRangeTarget, startMarker: string, endMarker: string
): string {
  const view = scopeDocument(xml)
  checkScopeBlockIds(view.blocks, blockIds)
  const startBlock = view.blocks[target.startBlockIndex]
  const endBlock = view.blocks[target.endBlockIndex]
  assertScopeBoundary(scopeBlockText(startBlock), target.start)
  assertScopeBoundary(scopeBlockText(endBlock), target.end)
  const startTarget = scopeParagraphAtOffset(startBlock, target.start)
  const endTarget = scopeParagraphAtOffset(endBlock, target.end)
  const edits: Array<{ node: XmlNode; inner: string }> = []
  if (startTarget.node === endTarget.node) {
    edits.push({
      node: startTarget.node,
      inner: emitScopeParagraph(scopeParagraphModel(startTarget.node, xml), view.prefix, [
        { offset: startTarget.offset, xml: startMarker },
        { offset: endTarget.offset, xml: endMarker }
      ])
    })
  } else {
    edits.push({
      node: startTarget.node,
      inner: emitScopeParagraph(scopeParagraphModel(startTarget.node, xml), view.prefix, [
        { offset: startTarget.offset, xml: startMarker }
      ])
    })
    edits.push({
      node: endTarget.node,
      inner: emitScopeParagraph(scopeParagraphModel(endTarget.node, xml), view.prefix, [
        { offset: endTarget.offset, xml: endMarker }
      ])
    })
  }
  let next = xml
  for (const edit of edits.sort((a, b) => (b.node.startIndex ?? 0) - (a.node.startIndex ?? 0))) {
    next = replaceScopeElementContent(next, edit.node, edit.inner)
  }
  return next
}

function validateScopeDraft(draft: WordCommentDraft): void {
  if (!draft || typeof draft !== 'object') throw new Error('Invalid Word comment draft')
  if (!isWordCommentText(draft.text)) throw new Error('Invalid Word comment text')
  if (draft.author != null && !isWordAnnotationAuthor(draft.author)) throw new Error('Invalid Word comment author')
  if (draft.initials != null && (draft.initials.length > 16 || !hasNoControls(draft.initials))) {
    throw new Error('Invalid Word comment initials')
  }
  if (draft.date != null && !isWordAnnotationDate(draft.date)) throw new Error('Invalid Word comment date')
  if (draft.body != null) {
    if (!isWordCommentBody(draft.body)) throw new Error('Invalid Word comment body')
    if (flattenWordCommentBody(draft.body) !== draft.text) throw new Error('Word comment body and text disagree')
  }
}

function scopeCommentBodyXml(prefix: string, body: string): string {
  const p = prefix ? prefix + ':' : ''
  return body.split('\n').map(line =>
    `<${p}p>${line ? `<${p}r><${p}t xml:space="preserve">${escapeXml(line)}</${p}t></${p}r>` : ''}</${p}p>`
  ).join('')
}

/** Definition-inner XML for a draft: the captured rich body, else the flat text. */
function scopeDraftBodyXml(prefix: string, draft: WordCommentDraft): string {
  const body: WordCommentBody | null | undefined = draft.body
  return body != null ? renderWordCommentBody(prefix, body) : scopeCommentBodyXml(prefix, draft.text)
}

/** Append a comment definition to (or create) the comments part. */
function appendScopeCommentDefinition(
  commentsXml: string | null, documentPrefix: string, wordNamespace: string,
  sourceId: string, draft: WordCommentDraft
): string {
  const docPrefix = documentPrefix ? documentPrefix + ':' : ''
  const base = commentsXml ?? (documentPrefix
    ? `<${docPrefix}comments xmlns:${documentPrefix}="${escapeXml(wordNamespace)}"/>`
    : `<comments xmlns="${escapeXml(wordNamespace)}"/>`)
  const parsed = parseXml(base)
  const roots = parsed.children.filter(node => node.type === 'tag')
  if (roots.length !== 1 || name(roots[0]) !== 'w:comments') throw new Error('Invalid Word comments part root')
  const root = roots[0]
  const rootName = 'name' in root ? root.name : ''
  const rootPrefix = rootName.includes(':') ? rootName.split(':')[0] : ''
  if (!WORD_NAMESPACES.has(namespace(root, rootPrefix) ?? '')) throw new Error('Invalid Word comments part namespace')
  const p = rootPrefix ? rootPrefix + ':' : ''
  let attrs = ` ${p}id="${sourceId}"`
  if (draft.author) attrs += ` ${p}author="${escapeXml(draft.author)}"`
  if (draft.date) attrs += ` ${p}date="${escapeXml(draft.date)}"`
  if (draft.initials) attrs += ` ${p}initials="${escapeXml(draft.initials)}"`
  const inner = children(root).map(node => raw(base, node)).join('') +
    `<${p}comment${attrs}>${scopeDraftBodyXml(rootPrefix, draft)}</${p}comment>`
  return replaceScopeElementContent(base, root, inner)
}

export interface WordCommentScopeCreated {
  documentXml: string
  commentsXml: string
  /** Allocated source identity of the created comment. */
  sourceId: string
  /** Classification of the target that was written. */
  scope: WordCommentScopeAnalysis
}

function assertScopeSupported(scope: WordCommentScopeAnalysis): void {
  if (scope.support === 'refused') {
    throw new Error(`Word comment scope refused: ${scope.refusals[0] ?? 'unsupported construct'}`)
  }
}

/**
 * Anchor a new comment over a source-bound range whose boundary paragraphs may
 * carry zero-width markup and unresolved revision spans. Boundary offsets that
 * land strictly inside a revision span refuse (`analyzeWordCommentScope`
 * reports it) so an accept/reject decision can never orphan a marker half.
 */
export function addWordCommentRangeStructured(
  documentXml: string, blockIds: string[], commentsXml: string | null,
  target: WordCommentRangeTarget, draft: WordCommentDraft
): WordCommentScopeCreated {
  validateScopeDraft(draft)
  const scope = analyzeWordCommentScope(documentXml, blockIds, target)
  assertScopeSupported(scope)
  const sourceId = nextCommentSourceId(commentsXml)
  const p = scope.prefix ? scope.prefix + ':' : ''
  const nextDocument = spliceScopeMarkers(documentXml, blockIds, target,
    `<${p}commentRangeStart ${p}id="${sourceId}"/>`,
    `<${p}commentRangeEnd ${p}id="${sourceId}"/><${p}r><${p}commentReference ${p}id="${sourceId}"/></${p}r>`)
  const nextComments = appendScopeCommentDefinition(
    commentsXml, scope.prefix, scope.wordNamespace, sourceId, draft)
  return { documentXml: nextDocument, commentsXml: nextComments, sourceId, scope }
}

/**
 * Anchor-based convenience wrapper: the canonical ordered anchor list is
 * validated by the exact adapter the publication bridge uses
 * (`commentRangeTargetFromAnchors`), so anchor semantics never diverge.
 */
export function addWordCommentRangeFromAnchorsStructured(
  documentXml: string, blockIds: string[], commentsXml: string | null,
  anchors: readonly WordAnnotationAnchor[], draft: WordCommentDraft
): WordCommentScopeCreated {
  const target = commentRangeTargetFromAnchors(documentXml, blockIds, anchors)
  return addWordCommentRangeStructured(documentXml, blockIds, commentsXml, target, draft)
}

/** Locate the runs carrying `w:commentReference` for one captured identity. */
function scopeReferenceRuns(blocks: XmlNode[], sourceId: string): Array<{ node: XmlNode; blockIndex: number }> {
  const runs: Array<{ node: XmlNode; blockIndex: number }> = []
  blocks.forEach((block, blockIndex) => {
    for (const node of scopeDescendants(block)) {
      if (name(node) !== 'w:commentReference' || attribute(node, 'id') !== sourceId) continue
      const run = (node as { parent?: XmlNode }).parent as XmlNode | undefined
      if (!run || name(run) !== 'w:r') throw new Error('Word comment reference outside a run')
      const contents = children(run).filter(child => !(child.type === 'text' && !child.data.trim()))
      if (contents.some(child => !['w:commentReference', 'w:rPr'].includes(name(child)))) {
        throw new Error('Word comment reference run holds additional content')
      }
      runs.push({ node: run, blockIndex })
    }
  })
  return runs
}

export interface WordCommentScopeMoveResult {
  documentXml: string
  /** Block that owned the relocated reference run before the move, else null. */
  referenceOwnerBlockIndex: number | null
  /** Classification of the target the range was moved to. */
  scope: WordCommentScopeAnalysis
}

/**
 * Move a comment's range anchors onto a structured target with native Word
 * semantics: the existing markers are removed, then re-spliced at the new
 * boundaries; by default the `w:commentReference` run is relocated verbatim so
 * it follows the new end marker. Refusals happen before any output exists.
 */
export function moveWordCommentRangeStructured(
  documentXml: string, blockIds: string[], sourceId: string, target: WordCommentRangeTarget,
  options: WordCommentRangeMoveOptions = {}
): WordCommentScopeMoveResult {
  const relocateReference = options.relocateReference !== false
  if (!/^\d{1,10}$/.test(sourceId)) throw new Error('Invalid Word comment identity')
  const view = scopeDocument(documentXml)
  checkScopeBlockIds(view.blocks, blockIds)
  const markerRemovals: Array<{ start: number; end: number; tag: string }> = []
  for (const block of view.blocks) {
    for (const node of scopeDescendants(block)) {
      const tag = name(node)
      if ((tag === 'w:commentRangeStart' || tag === 'w:commentRangeEnd') && attribute(node, 'id') === sourceId) {
        markerRemovals.push({ start: node.startIndex!, end: node.endIndex! + 1, tag })
      }
    }
  }
  if (markerRemovals.length !== 2 || markerRemovals[0].tag === markerRemovals[1].tag) {
    throw new Error('Word comment range anchors not found or unbalanced')
  }
  let referenceXml = ''
  let referenceOwnerBlockIndex: number | null = null
  let referenceRun: XmlNode | null = null
  if (relocateReference) {
    const references = scopeReferenceRuns(view.blocks, sourceId)
    if (!references.length) throw new Error('Word comment range is missing its comment reference')
    if (references.length > 1) throw new Error('Ambiguous Word comment references for one identity')
    const owner = (references[0].node as { parent?: XmlNode }).parent as XmlNode | undefined
    if (!owner || name(owner) !== 'w:p') throw new Error('Word comment reference run is not a direct paragraph child')
    referenceXml = raw(documentXml, references[0].node)
    referenceOwnerBlockIndex = references[0].blockIndex
    referenceRun = references[0].node
  }
  const removals: Array<{ start: number; end: number }> = markerRemovals.map(entry => ({
    start: entry.start, end: entry.end
  }))
  if (referenceRun) removals.push({ start: referenceRun.startIndex!, end: referenceRun.endIndex! + 1 })
  let next = documentXml
  for (const range of removals.sort((a, b) => b.start - a.start)) {
    next = next.slice(0, range.start) + next.slice(range.end)
  }
  // Reparse after removal (offsets shifted), classify the structured target,
  // then re-splice the markers.
  const scope = analyzeWordCommentScope(next, blockIds, target)
  assertScopeSupported(scope)
  const p = scope.prefix ? scope.prefix + ':' : ''
  const documentXmlOut = spliceScopeMarkers(next, blockIds, target,
    `<${p}commentRangeStart ${p}id="${sourceId}"/>`,
    `<${p}commentRangeEnd ${p}id="${sourceId}"/>${referenceXml}`)
  return { documentXml: documentXmlOut, referenceOwnerBlockIndex, scope }
}

/**
 * Anchor-based convenience wrapper over `moveWordCommentRangeStructured`, using
 * the same canonical anchor validation as the publication bridge.
 */
export function moveWordCommentRangeFromAnchorsStructured(
  documentXml: string, blockIds: string[], sourceId: string, anchors: readonly WordAnnotationAnchor[],
  options: WordCommentRangeMoveOptions = {}
): WordCommentScopeMoveResult {
  const target = commentRangeTargetFromAnchors(documentXml, blockIds, anchors)
  return moveWordCommentRangeStructured(documentXml, blockIds, sourceId, target, options)
}
