/**
 * Native Word annotations: document-owned comments and run-level tracked
 * insertions/deletions with stable identities, overlapping ranges and
 * accept/reject semantics.
 *
 * Source-preserving contract: every edit rewrites only the exact XML ranges it
 * owns and refuses (throws) on constructs it cannot model, so untouched bytes —
 * including unknown attributes, threaded-comment extensions and unrelated
 * package parts — survive publication verbatim. Nothing here selects files,
 * grants access or interprets field/macro content.
 *
 * Canonical contract: anchors address canonical block identities (`blockId`)
 * plus character offsets over the block's concatenated `w:t` text, matching the
 * block ordering used by the main Word importer. Comment ids double as
 * `commentMark` `data-comment-id` values for renderer display.
 */
import { createHash } from 'crypto'
import { posix } from 'path'
import type { OoxmlZipPart } from '../ooxml-zip'
import { attribute, children, escapeXml, name, namespace, parseXml, raw, text, WORD_NAMESPACES, type XmlNode } from './xml'
import {
  isWordAnnotations, isWordAnnotationAuthor, isWordAnnotationDate, isWordCommentText, hasNoControls,
  COMMENT_TEXT_LIMIT,
  type WordAnnotationAnchor, type WordAnnotations, type WordComment, type WordRevision
} from '../../shared/ooxml-annotations'

const digest = (value: string) => createHash('sha256').update(value).digest('hex')
const hasUnsafeTargetChars = (value: string): boolean => {
  for (const ch of value) { const code = ch.charCodeAt(0); if (code <= 32) return true }
  return /\\|[?#%]/.test(value) || /^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(value)
}

// ─── Document body access (mirrors the main importer's block ordering) ───

interface DocumentBlocks {
  blocks: XmlNode[]
  /** Element name prefix bound to the Word namespace, e.g. `w` (or `''`). */
  prefix: string
  wordNamespace: string
}

function documentBlocks(documentXml: string): DocumentBlocks {
  const parsed = parseXml(documentXml)
  const documents = parsed.children.filter(node => name(node) === 'w:document')
  if (documents.length !== 1) throw new Error('Word annotation import requires exactly one document root')
  const bodies = children(documents[0]).filter(node => name(node) === 'w:body')
  if (bodies.length !== 1) throw new Error('Word annotation import requires exactly one body')
  const blocks = children(bodies[0]).filter(node => (name(node) || node.type === 'comment') && name(node) !== 'w:sectPr')
  if (blocks.length > 10000) throw new Error('Word block limit exceeded')
  const rootName = 'name' in documents[0] ? documents[0].name : ''
  const prefix = rootName.includes(':') ? rootName.split(':')[0] : ''
  const wordNamespace = namespace(documents[0], prefix)
  if (!wordNamespace || !WORD_NAMESPACES.has(wordNamespace)) throw new Error('Unsupported Word document namespace')
  return { blocks, prefix, wordNamespace }
}

function checkBlockIds(blocks: XmlNode[], blockIds: string[]): void {
  if (!Array.isArray(blockIds) || blockIds.length !== blocks.length ||
      blockIds.some(id => typeof id !== 'string' || !/^[a-zA-Z0-9_-]{1,128}$/.test(id)) ||
      new Set(blockIds).size !== blockIds.length) {
    throw new Error('Word annotation block identities do not match the document blocks')
  }
}

function descendants(node: XmlNode): XmlNode[] {
  return children(node).flatMap(child => [child, ...descendants(child)])
}

/** Concatenated `w:t` text of a block. */
function blockText(block: XmlNode): string {
  return children(block).map(collect).join('')
  function collect(node: XmlNode): string {
    return name(node) === 'w:t' ? text(node) : children(node).map(collect).join('')
  }
}

/** Character offset of `target` within the block's concatenated `w:t` text. */
function offsetOf(block: XmlNode, target: XmlNode): number {
  let offset = 0
  let found = false
  const walk = (node: XmlNode): void => {
    if (found) return
    if (node === target) { found = true; return }
    if (name(node) === 'w:t') { offset += text(node).length; return }
    for (const child of children(node)) walk(child)
  }
  walk(block)
  if (!found) throw new Error('Word annotation anchor target is outside its block')
  return offset
}

// ─── Plain-paragraph run rewriting (shared by comment/tracked-edit authoring) ───

interface RunSegment {
  /** Raw `<w:rPr>…</w:rPr>` of the source run, '' when absent. */
  rPr: string
  text: string
  /** True for inline `<w:br>` text-wrapping breaks. */
  lineBreak: boolean
}

/**
 * A zero-width passthrough item: an existing comment range marker or comment
 * reference run. Raw items are re-emitted verbatim at their original text
 * offset, so adding another comment to an already-anchored paragraph stays safe.
 */
interface RawItem {
  kind: 'raw'
  xml: string
}
type ParagraphItem = (RunSegment & { kind?: undefined }) | RawItem

/** Plain editable content only: runs holding `w:rPr`/`w:t`/`w:br`, plus comment markers. */
function plainRunSegments(block: XmlNode, xml: string): ParagraphItem[] {
  if (name(block) !== 'w:p') throw new Error('Word annotation edits require a paragraph block')
  for (const node of children(block)) {
    if (['w:pPr', 'w:r', 'w:commentRangeStart', 'w:commentRangeEnd'].includes(name(node))) continue
    if (node.type === 'text' && !node.data.trim()) continue
    throw new Error('Word annotation edits require a plain paragraph')
  }
  const items: ParagraphItem[] = []
  for (const node of children(block)) {
    if (name(node) === 'w:commentRangeStart' || name(node) === 'w:commentRangeEnd') {
      if (children(node).some(child => !(child.type === 'text' && !child.data.trim()))) {
        throw new Error('Nonempty Word comment range marker')
      }
      items.push({ kind: 'raw', xml: raw(xml, node) })
      continue
    }
    if (name(node) !== 'w:r') continue
    const run = node
    let rPr = ''
    let value = ''
    let lineBreak = false
    let referenceOnly = false
    for (const child of children(run)) {
      if (name(child) === 'w:rPr') {
        if (rPr) throw new Error('Duplicate Word run properties')
        rPr = raw(xml, child)
      } else if (name(child) === 'w:t') {
        if (children(child).some(entry => entry.type !== 'text')) throw new Error('Unsupported Word run text content')
        if (lineBreak) throw new Error('Word annotation edits require one text or break per run')
        value += text(child)
      } else if (name(child) === 'w:br') {
        const type = attribute(child, 'type')
        if (type && type !== 'textWrapping') throw new Error('Word annotation edits cannot rewrite explicit breaks')
        if (value || lineBreak) throw new Error('Word annotation edits require one text or break per run')
        lineBreak = true
      } else if (name(child) === 'w:commentReference') {
        if (value || lineBreak) throw new Error('Word comment reference run holds additional content')
        referenceOnly = true
      } else if (child.type === 'text' && !child.data.trim()) {
        continue
      } else {
        throw new Error('Word annotation edits require plain runs')
      }
    }
    if (referenceOnly) items.push({ kind: 'raw', xml: raw(xml, run) })
    else items.push({ rPr, text: value, lineBreak })
  }
  return items
}

/**
 * Rebuild a plain paragraph's inline content from its runs, splicing marker XML
 * at the requested character offsets and optionally rewriting one character
 * range through `rewrite.wrap`. Runs split at splice points keep their `w:rPr`,
 * so no run formatting is lost. Markers inside the rewrite range are refused.
 */
function rebuildParagraphRuns(
  block: XmlNode, xml: string, prefix: string,
  markers: Array<{ offset: number; xml: string }>,
  rewrite?: { start: number; end: number; wrap: (chunk: string, rPr: string) => string }
): string {
  const segments = plainRunSegments(block, xml)
  const total = segments.reduce((sum, segment) => sum + (segment.kind === 'raw' ? 0 : segment.text.length), 0)
  for (const marker of markers) {
    if (!Number.isInteger(marker.offset) || marker.offset < 0 || marker.offset > total) {
      throw new Error('Word annotation marker offset outside the block text')
    }
    if (rewrite && marker.offset > rewrite.start && marker.offset < rewrite.end) {
      throw new Error('Word annotation marker inside a rewritten range')
    }
  }
  const p = prefix ? prefix + ':' : ''
  const textRun = (chunk: string, rPr: string) =>
    chunk ? `<${p}r>${rPr}<${p}t xml:space="preserve">${escapeXml(chunk)}</${p}t></${p}r>` : ''
  const pPr = children(block).find(node => name(node) === 'w:pPr')
  let output = pPr ? raw(xml, pPr) : ''
  const pending = [...markers].sort((a, b) => a.offset - b.offset)
  let position = 0
  for (const segment of segments) {
    if (segment.kind === 'raw') {
      if (rewrite && position > rewrite.start && position < rewrite.end) {
        throw new Error('Word tracked deletion cannot rewrite comment markers')
      }
      output += segment.xml
      continue
    }
    const end = position + segment.text.length
    while (pending.length && pending[0].offset === position) output += pending.shift()!.xml
    if (segment.lineBreak) {
      if (rewrite && position >= rewrite.start && position < rewrite.end) {
        throw new Error('Word tracked deletion cannot rewrite line-break runs')
      }
      output += `<${p}r>${segment.rPr}<${p}br/></${p}r>`
    } else if (rewrite && end > rewrite.start && position < rewrite.end) {
      const cutStart = Math.max(0, rewrite.start - position)
      const cutEnd = Math.min(segment.text.length, rewrite.end - position)
      output += textRun(segment.text.slice(0, cutStart), segment.rPr)
      while (pending.length && pending[0].offset === rewrite.start) output += pending.shift()!.xml
      output += rewrite.wrap(segment.text.slice(cutStart, cutEnd), segment.rPr)
      let cursor = cutEnd
      while (pending.length && pending[0].offset > position + cutEnd && pending[0].offset < end) {
        const at = pending[0].offset - position
        output += textRun(segment.text.slice(cursor, at), segment.rPr)
        cursor = at
        while (pending.length && pending[0].offset === position + at) output += pending.shift()!.xml
      }
      output += textRun(segment.text.slice(cursor), segment.rPr)
    } else {
      let cursor = 0
      while (pending.length && pending[0].offset > position && pending[0].offset < end) {
        const at = pending[0].offset - position
        output += textRun(segment.text.slice(cursor, at), segment.rPr)
        cursor = at
        while (pending.length && pending[0].offset === position + at) output += pending.shift()!.xml
      }
      output += textRun(segment.text.slice(cursor), segment.rPr)
    }
    position = end
  }
  while (pending.length && pending[0].offset === total) output += pending.shift()!.xml
  if (pending.length) throw new Error('Word annotation marker offset outside the block text')
  return output
}

/** Replace a block element's inner content, preserving its opening tag verbatim. */
function replaceBlockContent(xml: string, block: XmlNode, inner: string): string {
  const blockRaw = raw(xml, block)
  const blockName = (block as { name?: string }).name
  if (!blockName) throw new Error('Word annotation block range unavailable')
  if (blockRaw.endsWith('/>')) {
    return xml.slice(0, block.startIndex!) + blockRaw.slice(0, -2) + '>' + inner + `</${blockName}>` +
      xml.slice(block.endIndex! + 1)
  }
  const openEnd = blockRaw.indexOf('>')
  if (openEnd === -1 || !blockRaw.endsWith(`</${blockName}>`)) throw new Error('Word annotation block range unavailable')
  return xml.slice(0, block.startIndex!) + blockRaw.slice(0, openEnd + 1) + inner + `</${blockName}>` +
    xml.slice(block.endIndex! + 1)
}

// ─── Comment part access ───

interface CommentPart {
  root: XmlNode
  prefix: string
  comments: XmlNode[]
}

function commentPart(commentsXml: string): CommentPart {
  const parsed = parseXml(commentsXml)
  const roots = parsed.children.filter(node => node.type === 'tag')
  if (roots.length !== 1 || name(roots[0]) !== 'w:comments') throw new Error('Invalid Word comments part root')
  const root = roots[0]
  const rootName = 'name' in root ? root.name : ''
  const prefix = rootName.includes(':') ? rootName.split(':')[0] : ''
  const uri = namespace(root, prefix)
  if (!uri || !WORD_NAMESPACES.has(uri)) throw new Error('Invalid Word comments part namespace')
  const comments = children(root).filter(node => name(node) === 'w:comment')
  const ids = new Set<string>()
  for (const comment of comments) {
    const id = attribute(comment, 'id')
    if (!id || !/^\d{1,10}$/.test(id) || ids.has(id)) throw new Error('Invalid or duplicate Word comment identity')
    ids.add(id)
  }
  return { root, prefix, comments }
}

/** Plain-editable comment body: paragraphs of runs holding only `w:rPr`/`w:t`. */
function plainCommentBody(comment: XmlNode): { editable: boolean; text: string } {
  const paragraphs = children(comment).filter(node => name(node) === 'w:p')
  if (!paragraphs.length) return { editable: false, text: '' }
  for (const node of children(comment)) {
    if (name(node) === 'w:p') continue
    if (node.type === 'text' && !node.data.trim()) continue
    return { editable: false, text: '' }
  }
  const lines: string[] = []
  for (const paragraph of paragraphs) {
    for (const node of children(paragraph)) {
      if (name(node) === 'w:r') {
        for (const child of children(node)) {
          if (['w:rPr', 'w:t'].includes(name(child))) {
            if (name(child) === 'w:t' && children(child).some(entry => entry.type !== 'text')) return { editable: false, text: '' }
            continue
          }
          if (child.type === 'text' && !child.data.trim()) continue
          return { editable: false, text: '' }
        }
        continue
      }
      if (node.type === 'text' && !node.data.trim()) continue
      return { editable: false, text: '' }
    }
    lines.push(children(paragraph).filter(node => name(node) === 'w:r')
      .flatMap(run => children(run).filter(entry => name(entry) === 'w:t')).map(text).join(''))
  }
  return { editable: true, text: lines.join('\n') }
}

// ─── Import ───

/** Imported comment anchors keyed by captured `w:id`, supporting overlapping ranges. */
function commentAnchors(blocks: XmlNode[], blockIds: string[]): Map<string, WordAnnotationAnchor[]> {
  const starts = new Map<string, { block: number; offset: number }>()
  const ends = new Map<string, { block: number; offset: number }>()
  blocks.forEach((block, index) => {
    for (const node of descendants(block)) {
      const tag = name(node)
      if (tag !== 'w:commentRangeStart' && tag !== 'w:commentRangeEnd') continue
      const id = attribute(node, 'id')
      if (!id || !/^\d{1,10}$/.test(id)) throw new Error('Invalid Word comment range identity')
      const target = tag === 'w:commentRangeStart' ? starts : ends
      if (target.has(id)) throw new Error('Duplicate Word comment range anchor')
      target.set(id, { block: index, offset: offsetOf(block, node) })
    }
  })
  const anchors = new Map<string, WordAnnotationAnchor[]>()
  for (const [id, start] of Array.from(starts)) {
    const end = ends.get(id)
    if (!end) throw new Error('Unbalanced Word comment range anchors')
    if (start.block > end.block || (start.block === end.block && start.offset > end.offset)) {
      throw new Error('Inverted Word comment range anchors')
    }
    const ranges: WordAnnotationAnchor[] = []
    for (let blockIndex = start.block; blockIndex <= end.block; blockIndex++) {
      ranges.push({
        blockId: blockIds[blockIndex],
        start: blockIndex === start.block ? start.offset : 0,
        end: blockIndex === end.block ? end.offset : blockText(blocks[blockIndex]).length
      })
    }
    anchors.set(id, ranges)
  }
  for (const id of Array.from(ends.keys())) {
    if (!starts.has(id)) throw new Error('Unbalanced Word comment range anchors')
  }
  return anchors
}

/** Import native comments bound to canonical block identities. Metadata is preserved verbatim. */
export function importWordComments(documentXml: string, commentsXml: string | null, blockIds: string[]): WordComment[] {
  const { blocks } = documentBlocks(documentXml)
  checkBlockIds(blocks, blockIds)
  const anchors = commentAnchors(blocks, blockIds)
  const comments: WordComment[] = []
  const defined = new Set<string>()
  if (commentsXml !== null) {
    const part = commentPart(commentsXml)
    for (const node of part.comments) {
      const sourceId = attribute(node, 'id')!
      defined.add(sourceId)
      const body = plainCommentBody(node)
      const author = attribute(node, 'author') ?? null
      const date = attribute(node, 'date') ?? null
      const initials = attribute(node, 'initials') ?? null
      if (author !== null && !isWordAnnotationAuthor(author)) throw new Error('Invalid Word comment author metadata')
      if (initials !== null && (initials.length > 16 || !hasNoControls(initials))) {
        throw new Error('Invalid Word comment initials metadata')
      }
      if (date !== null && !isWordAnnotationDate(date)) throw new Error('Invalid Word comment date metadata')
      if (body.editable && !isWordCommentText(body.text)) throw new Error('Invalid Word comment body text')
      comments.push({
        id: `comment-${sourceId}`,
        sourceId,
        author, initials, date,
        status: 'open',
        text: body.editable ? body.text : '',
        editableBody: body.editable,
        bodyChecksum: body.editable ? null : `sha256:${digest(raw(commentsXml, node))}`,
        anchors: anchors.get(sourceId) || []
      })
      if (comments.length > 1000) throw new Error('Word comment budget exceeded')
    }
  }
  for (const id of Array.from(anchors.keys())) {
    if (!defined.has(id)) throw new Error('Word comment anchor without a comment definition')
  }
  return comments
}

const UNSUPPORTED_REVISION_TAGS = new Set([
  'w:moveFrom', 'w:moveTo', 'w:moveFromRangeStart', 'w:moveFromRangeEnd', 'w:moveToRangeStart', 'w:moveToRangeEnd',
  'w:rPrChange', 'w:pPrChange', 'w:tblPrChange', 'w:tcPrChange', 'w:trPrChange', 'w:sectPrChange',
  'w:numberingChange', 'w:cellIns', 'w:cellDel', 'w:cellMerge', 'w:customXmlInsRangeStart', 'w:customXmlDelRangeStart'
])

/** Import run-level tracked insertions/deletions. Other revision constructs refuse. */
export function importWordRevisions(documentXml: string, blockIds: string[]): WordRevision[] {
  const { blocks } = documentBlocks(documentXml)
  checkBlockIds(blocks, blockIds)
  if (blocks.some(block => ['w:ins', 'w:del'].includes(name(block)))) {
    throw new Error('Paragraph-level tracked changes are preserved read-only')
  }
  const revisions = new Map<string, WordRevision>()
  blocks.forEach((block, blockIndex) => {
    for (const node of descendants(block)) {
      if (UNSUPPORTED_REVISION_TAGS.has(name(node))) {
        throw new Error(`Unsupported Word revision construct: ${name(node)}`)
      }
      const tag = name(node)
      if (tag !== 'w:ins' && tag !== 'w:del') continue
      const sourceId = attribute(node, 'id')
      if (!sourceId || !/^\d{1,10}$/.test(sourceId)) throw new Error('Invalid Word revision identity')
      let length = 0
      const textTag = tag === 'w:ins' ? 'w:t' : 'w:delText'
      for (const child of children(node)) {
        if (name(child) === 'w:r') {
          for (const entry of children(child)) {
            if (name(entry) === 'w:rPr') continue
            if (name(entry) === textTag) {
              if (children(entry).some(piece => piece.type !== 'text')) throw new Error('Unsupported Word revision text')
              length += text(entry).length
              continue
            }
            if (entry.type === 'text' && !entry.data.trim()) continue
            throw new Error(`Unsupported Word revision run content: ${name(entry) || entry.type}`)
          }
          continue
        }
        if (child.type === 'text' && !child.data.trim()) continue
        throw new Error('Unsupported Word revision content')
      }
      const start = offsetOf(block, node)
      const author = attribute(node, 'author') ?? null
      const date = attribute(node, 'date') ?? null
      if (author !== null && !isWordAnnotationAuthor(author)) throw new Error('Invalid Word revision author metadata')
      if (date !== null && !isWordAnnotationDate(date)) throw new Error('Invalid Word revision date metadata')
      const kind: WordRevision['kind'] = tag === 'w:ins' ? 'insert' : 'delete'
      const anchor: WordAnnotationAnchor = { blockId: blockIds[blockIndex], start, end: start + length }
      const existing = revisions.get(sourceId)
      if (existing) {
        if (existing.kind !== kind) throw new Error('Conflicting Word revision kinds for one identity')
        existing.anchors.push(anchor)
        if (existing.anchors.length > 200) throw new Error('Word revision anchor budget exceeded')
      } else {
        if (revisions.size >= 5000) throw new Error('Word revision budget exceeded')
        revisions.set(sourceId, {
          id: `revision-${sourceId}`, sourceId, kind, author, date, state: 'pending', anchors: [anchor]
        })
      }
    }
  })
  return Array.from(revisions.values())
}

/** Full annotation catalog import; the result passes `isWordAnnotations`. */
export function importWordAnnotations(documentXml: string, commentsXml: string | null, blockIds: string[]): WordAnnotations {
  const model: WordAnnotations = {
    version: 1,
    comments: importWordComments(documentXml, commentsXml, blockIds),
    revisions: importWordRevisions(documentXml, blockIds)
  }
  if (!isWordAnnotations(model)) throw new Error('Imported Word annotations failed validation')
  return model
}

// ─── Comment authoring and editing ───

export interface WordCommentDraft {
  author?: string | null
  initials?: string | null
  date?: string | null
  text: string
}

function validateDraft(draft: WordCommentDraft): void {
  if (!isWordCommentText(draft.text)) throw new Error('Invalid Word comment text')
  if (draft.author != null && !isWordAnnotationAuthor(draft.author)) throw new Error('Invalid Word comment author')
  if (draft.initials != null && (draft.initials.length > 16 || !hasNoControls(draft.initials))) {
    throw new Error('Invalid Word comment initials')
  }
  if (draft.date != null && !isWordAnnotationDate(draft.date)) throw new Error('Invalid Word comment date')
}

function commentBodyXml(prefix: string, body: string, rPr = ''): string {
  const p = prefix ? prefix + ':' : ''
  return body.split('\n').map(line =>
    `<${p}p>${line ? `<${p}r>${rPr}<${p}t xml:space="preserve">${escapeXml(line)}</${p}t></${p}r>` : ''}</${p}p>`
  ).join('')
}

/** Replace the inner content of an element, preserving its opening tag. */
function replaceElementContent(xml: string, node: XmlNode, inner: string): string {
  const nodeRaw = raw(xml, node)
  const nodeName = (node as { name?: string }).name
  if (!nodeName) throw new Error('Word XML element range unavailable')
  if (nodeRaw.endsWith('/>')) {
    return xml.slice(0, node.startIndex!) + nodeRaw.slice(0, -2) + '>' + inner + `</${nodeName}>` + xml.slice(node.endIndex! + 1)
  }
  const openEnd = nodeRaw.indexOf('>')
  if (openEnd === -1 || !nodeRaw.endsWith(`</${nodeName}>`)) throw new Error('Word XML element range unavailable')
  return xml.slice(0, node.startIndex!) + nodeRaw.slice(0, openEnd + 1) + inner + `</${nodeName}>` + xml.slice(node.endIndex! + 1)
}

/** Append a comment definition to an existing comments part. */
function appendCommentElement(commentsXml: string, sourceId: string, draft: WordCommentDraft): string {
  const part = commentPart(commentsXml)
  const p = part.prefix ? part.prefix + ':' : ''
  let attrs = ` ${p}id="${sourceId}"`
  if (draft.author) attrs += ` ${p}author="${escapeXml(draft.author)}"`
  if (draft.date) attrs += ` ${p}date="${escapeXml(draft.date)}"`
  if (draft.initials) attrs += ` ${p}initials="${escapeXml(draft.initials)}"`
  return replaceElementContent(commentsXml, part.root,
    children(part.root).map(node => raw(commentsXml, node)).join('') +
    `<${p}comment${attrs}>${commentBodyXml(part.prefix, draft.text)}</${p}comment>`)
}

/** Lowest available decimal `w:id` for a new comment, never reusing captured identities. */
export function nextCommentSourceId(commentsXml: string | null): string {
  if (commentsXml === null) return '0'
  const part = commentPart(commentsXml)
  const used = new Set(part.comments.map(node => attribute(node, 'id')!))
  for (let candidate = 0; candidate <= 2147483647; candidate++) {
    if (!used.has(String(candidate))) return String(candidate)
  }
  throw new Error('Word comment identity budget exceeded')
}

/**
 * Anchor a new comment in a plain paragraph and append its definition. The
 * caller supplies the target block index (main-document block order), the
 * character range and the current comments part (null to author a new part).
 * Returns updated part payloads only; package wiring is the caller's job.
 */
export function addWordComment(
  documentXml: string, commentsXml: string | null,
  target: { blockIndex: number; start: number; end: number },
  draft: WordCommentDraft
): { documentXml: string; commentsXml: string; sourceId: string } {
  validateDraft(draft)
  if (!Number.isInteger(target.start) || !Number.isInteger(target.end) || target.start < 0 || target.start > target.end) {
    throw new Error('Invalid Word comment range')
  }
  const { blocks, prefix, wordNamespace } = documentBlocks(documentXml)
  if (!Number.isInteger(target.blockIndex) || target.blockIndex < 0 || target.blockIndex >= blocks.length) {
    throw new Error('Word comment target block unavailable')
  }
  const sourceId = nextCommentSourceId(commentsXml)
  const p = prefix ? prefix + ':' : ''
  const inner = rebuildParagraphRuns(blocks[target.blockIndex], documentXml, prefix, [
    { offset: target.start, xml: `<${p}commentRangeStart ${p}id="${sourceId}"/>` },
    { offset: target.end, xml: `<${p}commentRangeEnd ${p}id="${sourceId}"/><${p}r><${p}commentReference ${p}id="${sourceId}"/></${p}r>` }
  ])
  const base = commentsXml ?? (prefix
    ? `<${p}comments xmlns:${prefix}="${escapeXml(wordNamespace)}"/>`
    : `<comments xmlns="${escapeXml(wordNamespace)}"/>`)
  return {
    documentXml: replaceBlockContent(documentXml, blocks[target.blockIndex], inner),
    commentsXml: appendCommentElement(base, sourceId, draft),
    sourceId
  }
}

/** Replace a plain-editable comment body; preserved-only bodies refuse. No-op edits return the input. */
export function editWordCommentText(commentsXml: string, sourceId: string, nextText: string): string {
  if (!isWordCommentText(nextText)) throw new Error('Invalid Word comment text')
  const part = commentPart(commentsXml)
  const node = part.comments.find(comment => attribute(comment, 'id') === sourceId)
  if (!node) throw new Error('Word comment not found')
  const body = plainCommentBody(node)
  if (!body.editable) throw new Error('Word comment body is preserved read-only')
  if (body.text === nextText) return commentsXml
  const firstRun = children(node).filter(child => name(child) === 'w:p')
    .flatMap(paragraph => children(paragraph).filter(child => name(child) === 'w:r'))[0]
  const rPrNode = firstRun && children(firstRun).find(child => name(child) === 'w:rPr')
  return replaceElementContent(commentsXml, node,
    commentBodyXml(part.prefix, nextText, rPrNode ? raw(commentsXml, rPrNode) : ''))
}

/** Remove a comment's anchors, reference run and definition. Unknown constructs refuse. */
export function removeWordComment(
  documentXml: string, commentsXml: string, sourceId: string
): { documentXml: string; commentsXml: string } {
  const { blocks } = documentBlocks(documentXml)
  const removals: Array<{ start: number; end: number }> = []
  for (const block of blocks) {
    for (const node of descendants(block)) {
      if (['w:commentRangeStart', 'w:commentRangeEnd'].includes(name(node)) && attribute(node, 'id') === sourceId) {
        removals.push({ start: node.startIndex!, end: node.endIndex! + 1 })
      }
      if (name(node) === 'w:commentReference' && attribute(node, 'id') === sourceId) {
        const run = (node as { parent?: XmlNode }).parent as XmlNode | undefined
        if (!run || name(run) !== 'w:r') throw new Error('Word comment reference outside a run')
        const contents = children(run).filter(child => !(child.type === 'text' && !child.data.trim()))
        if (contents.some(child => !['w:commentReference', 'w:rPr'].includes(name(child)))) {
          throw new Error('Word comment reference run holds additional content')
        }
        removals.push({ start: run.startIndex!, end: run.endIndex! + 1 })
      }
    }
  }
  if (!removals.length) throw new Error('Word comment anchors not found')
  let nextDocument = documentXml
  for (const range of removals.sort((a, b) => b.start - a.start)) {
    nextDocument = nextDocument.slice(0, range.start) + nextDocument.slice(range.end)
  }
  const part = commentPart(commentsXml)
  const node = part.comments.find(comment => attribute(comment, 'id') === sourceId)
  if (!node) throw new Error('Word comment definition not found')
  const nextComments = commentsXml.slice(0, node.startIndex!) + commentsXml.slice(node.endIndex! + 1)
  return { documentXml: nextDocument, commentsXml: nextComments }
}

/**
 * Unicode-aware anchor boundary check: offsets address UTF-16 code units of a
 * block's concatenated `w:t` text, but a range boundary may never split a
 * surrogate pair (the halves could never serialize as well-formed XML).
 */
function assertTextBoundary(value: string, offset: number): void {
  if (!Number.isInteger(offset) || offset < 0 || offset > value.length) {
    throw new Error('Word comment range boundary outside the block text')
  }
  if (offset > 0) {
    const before = value.charCodeAt(offset - 1)
    if (before >= 0xd800 && before <= 0xdbff) throw new Error('Word comment range splits a surrogate pair')
  }
}

/**
 * Move a comment's range anchors to a new single-block range with native
 * Word semantics: the existing `w:commentRangeStart`/`w:commentRangeEnd`
 * markers are removed and re-spliced at the target offsets; the
 * `w:commentReference` run and the comment definition stay exactly where they
 * are. Other comments' overlapping markers are preserved verbatim. Only
 * single-block targets on plain paragraphs are supported; surrogate-splitting
 * or out-of-range offsets refuse without modifying the document.
 */
export function moveWordCommentRange(
  documentXml: string, sourceId: string,
  target: { blockIndex: number; start: number; end: number }
): string {
  if (!/^\d{1,10}$/.test(sourceId)) throw new Error('Invalid Word comment identity')
  if (!Number.isInteger(target.start) || !Number.isInteger(target.end) || target.start > target.end) {
    throw new Error('Invalid Word comment range')
  }
  const { blocks, prefix } = documentBlocks(documentXml)
  if (!Number.isInteger(target.blockIndex) || target.blockIndex < 0 || target.blockIndex >= blocks.length) {
    throw new Error('Word comment target block unavailable')
  }
  const targetText = blockText(blocks[target.blockIndex])
  assertTextBoundary(targetText, target.start)
  assertTextBoundary(targetText, target.end)
  // Locate and remove the existing range markers for this comment only.
  const removals: Array<{ start: number; end: number; tag: string }> = []
  for (const block of blocks) {
    for (const node of descendants(block)) {
      const tag = name(node)
      if ((tag === 'w:commentRangeStart' || tag === 'w:commentRangeEnd') && attribute(node, 'id') === sourceId) {
        removals.push({ start: node.startIndex!, end: node.endIndex! + 1, tag })
      }
    }
  }
  if (removals.length !== 2 || removals[0].tag === removals[1].tag) {
    throw new Error('Word comment range anchors not found or unbalanced')
  }
  let next = documentXml
  for (const range of removals.sort((a, b) => b.start - a.start)) {
    next = next.slice(0, range.start) + next.slice(range.end)
  }
  // Reparse after removal (offsets shifted), then splice the markers back.
  const reparsed = documentBlocks(next)
  const p = prefix ? prefix + ':' : ''
  const inner = rebuildParagraphRuns(reparsed.blocks[target.blockIndex], next, reparsed.prefix, [
    { offset: target.start, xml: `<${p}commentRangeStart ${p}id="${sourceId}"/>` },
    { offset: target.end, xml: `<${p}commentRangeEnd ${p}id="${sourceId}"/>` }
  ])
  return replaceBlockContent(next, reparsed.blocks[target.blockIndex], inner)
}

// ─── Revision accept/reject ───

function revisionElements(documentXml: string, sourceId: string): Array<{ node: XmlNode; kind: 'insert' | 'delete' }> {
  const { blocks } = documentBlocks(documentXml)
  const found: Array<{ node: XmlNode; kind: 'insert' | 'delete' }> = []
  for (const block of blocks) {
    for (const node of descendants(block)) {
      const tag = name(node)
      if ((tag === 'w:ins' || tag === 'w:del') && attribute(node, 'id') === sourceId) {
        found.push({ node, kind: tag === 'w:ins' ? 'insert' : 'delete' })
      }
    }
  }
  return found
}

/** Rejected deletion restores original text: runs unwrap, `w:delText` reverts to `w:t`. */
function restoredDeletionXml(xml: string, node: XmlNode): string {
  let inner = ''
  for (const child of children(node)) {
    if (child.type === 'text') {
      if (!child.data.trim()) { inner += child.data; continue }
      throw new Error('Unsupported Word deletion content')
    }
    if (name(child) !== 'w:r') throw new Error('Unsupported Word deletion content')
    let runXml = raw(xml, child)
    const replacements: Array<{ start: number; end: number; value: string }> = []
    for (const entry of children(child)) {
      if (name(entry) === 'w:rPr') continue
      if (name(entry) !== 'w:delText') {
        if (entry.type === 'text' && !entry.data.trim()) continue
        throw new Error('Unsupported Word deletion run content')
      }
      const entryName = (entry as { name?: string }).name!
      const textName = entryName.replace(/delText$/, 't')
      const entryRaw = raw(xml, entry)
      const renamed = entryRaw
        .split(`<${entryName}`).join(`<${textName}`)
        .split(`</${entryName}>`).join(`</${textName}>`)
      replacements.push({ start: entry.startIndex!, end: entry.endIndex! + 1, value: renamed })
    }
    for (const replacement of replacements.sort((a, b) => b.start - a.start)) {
      const offset = child.startIndex!
      runXml = runXml.slice(0, replacement.start - offset) + replacement.value + runXml.slice(replacement.end - offset)
    }
    inner += runXml
  }
  return inner
}

/**
 * Apply OOXML accept/reject semantics to every element sharing the revision's
 * captured identity. Accept: unwrap insertions, remove deletions.
 * Reject: remove insertions, restore deletion text as plain runs.
 * Unknown ids and unmodeled content refuse without modifying the document.
 */
export function resolveWordRevision(documentXml: string, sourceId: string, action: 'accept' | 'reject'): string {
  if (action !== 'accept' && action !== 'reject') throw new Error('Invalid Word revision action')
  const elements = revisionElements(documentXml, sourceId)
  if (!elements.length) throw new Error('Word revision not found')
  if (new Set(elements.map(entry => entry.kind)).size !== 1) throw new Error('Conflicting Word revision kinds')
  const kind = elements[0].kind
  let next = documentXml
  for (const { node } of elements.sort((a, b) => b.node.startIndex! - a.node.startIndex!)) {
    const nodeRaw = raw(next, node)
    const nodeName = (node as { name?: string }).name
    const openEnd = nodeRaw.indexOf('>')
    if (!nodeName || openEnd === -1 || !nodeRaw.endsWith(`</${nodeName}>`)) throw new Error('Word revision range unavailable')
    let replacement: string
    if (kind === 'insert') {
      replacement = action === 'accept' ? nodeRaw.slice(openEnd + 1, -`</${nodeName}>`.length) : ''
    } else {
      replacement = action === 'accept' ? '' : restoredDeletionXml(next, node)
    }
    next = next.slice(0, node.startIndex!) + replacement + next.slice(node.endIndex! + 1)
  }
  return next
}

// ─── Tracked-change authoring ───

export interface WordRevisionDraft {
  sourceId: string
  author?: string | null
  date?: string | null
}

function revisionAttributes(prefix: string, draft: WordRevisionDraft): string {
  if (!/^\d{1,10}$/.test(draft.sourceId)) throw new Error('Invalid Word revision identity')
  if (draft.author != null && !isWordAnnotationAuthor(draft.author)) throw new Error('Invalid Word revision author')
  if (draft.date != null && !isWordAnnotationDate(draft.date)) throw new Error('Invalid Word revision date')
  const p = prefix ? prefix + ':' : ''
  let attrs = ` ${p}id="${draft.sourceId}"`
  if (draft.author) attrs += ` ${p}author="${escapeXml(draft.author)}"`
  if (draft.date) attrs += ` ${p}date="${escapeXml(draft.date)}"`
  return attrs
}

/** Append tracked inserted text at the end of a plain paragraph. */
export function appendTrackedInsertion(
  documentXml: string, blockIndex: number, inserted: string, draft: WordRevisionDraft
): string {
  if (!inserted || inserted.length > COMMENT_TEXT_LIMIT) throw new Error('Invalid tracked insertion text')
  const { blocks, prefix } = documentBlocks(documentXml)
  if (!Number.isInteger(blockIndex) || blockIndex < 0 || blockIndex >= blocks.length) {
    throw new Error('Word revision target block unavailable')
  }
  const block = blocks[blockIndex]
  // Appending at the end of a paragraph is non-destructive; only the block type is constrained.
  if (name(block) !== 'w:p') throw new Error('Word revision edits require a paragraph block')
  const p = prefix ? prefix + ':' : ''
  const run = `<${p}ins${revisionAttributes(prefix, draft)}><${p}r><${p}t xml:space="preserve">${escapeXml(inserted)}</${p}t></${p}r></${p}ins>`
  const blockRaw = raw(documentXml, block)
  const close = blockRaw.lastIndexOf('</')
  if (close === -1) throw new Error('Word revision target block unavailable')
  return documentXml.slice(0, block.startIndex!) + blockRaw.slice(0, close) + run + blockRaw.slice(close) +
    documentXml.slice(block.endIndex! + 1)
}

/** Mark a character range of a plain paragraph as a tracked deletion. */
export function markTrackedDeletion(
  documentXml: string, blockIndex: number, start: number, end: number, draft: WordRevisionDraft
): string {
  const { blocks, prefix } = documentBlocks(documentXml)
  if (!Number.isInteger(blockIndex) || blockIndex < 0 || blockIndex >= blocks.length) {
    throw new Error('Word revision target block unavailable')
  }
  if (!Number.isInteger(start) || !Number.isInteger(end) || start < 0 || end <= start) {
    throw new Error('Invalid tracked deletion range')
  }
  const block = blocks[blockIndex]
  const p = prefix ? prefix + ':' : ''
  const inner = rebuildParagraphRuns(block, documentXml, prefix, [], {
    start, end,
    wrap: (chunk, rPr) =>
      `<${p}del${revisionAttributes(prefix, draft)}><${p}r>${rPr}<${p}delText xml:space="preserve">${escapeXml(chunk)}</${p}delText></${p}r></${p}del>`
  })
  return replaceBlockContent(documentXml, block, inner)
}

// ─── Comments part publication ───

const REL_NS = 'http://schemas.openxmlformats.org/package/2006/relationships'
const COMMENTS_REL_TYPES = [
  'http://schemas.openxmlformats.org/officeDocument/2006/relationships/comments',
  'http://purl.oclc.org/ooxml/officeDocument/relationships/comments'
]

/** Resolve the comments part through the document relationship, never a conventional name. */
export function resolveCommentsPartName(parts: readonly OoxmlZipPart[]): string | null {
  const relations = parts.find(part => part.name === 'word/_rels/document.xml.rels')
  if (!relations) return null
  const parsed = parseXml(relations.data.toString('utf8'))
  const roots = parsed.children.filter(node => node.type === 'tag')
  if (roots.length !== 1) throw new Error('Invalid Word relationship part')
  const matches = children(roots[0]).filter(node =>
    'attribs' in node && COMMENTS_REL_TYPES.includes(node.attribs.Type))
  if (matches.length > 1) throw new Error('Ambiguous Word comments relationships')
  if (!matches.length) return null
  const relationship = matches[0]
  if (!('attribs' in relationship) || relationship.attribs.TargetMode === 'External') {
    throw new Error('External Word comments are not editable')
  }
  const target = relationship.attribs.Target
  if (!target || hasUnsafeTargetChars(target)) throw new Error('Unsafe Word comments target')
  const normalized = posix.normalize(target.startsWith('/') ? target.slice(1) : posix.join('word', target))
  if (normalized === '..' || normalized.startsWith('../') || !parts.some(part => part.name === normalized)) {
    throw new Error('Word comments relationship target missing')
  }
  return normalized
}

/** Append child XML inside an element's raw range (verbatim opening tag retained). */
function appendInto(xml: string, node: XmlNode, added: string): string {
  const nodeRaw = raw(xml, node)
  const nodeName = (node as { name?: string }).name
  if (!nodeName) throw new Error('Word XML element range unavailable')
  if (nodeRaw.endsWith('/>')) {
    return xml.slice(0, node.startIndex!) + nodeRaw.slice(0, -2) + '>' + added + `</${nodeName}>` + xml.slice(node.endIndex! + 1)
  }
  const close = nodeRaw.lastIndexOf('</')
  if (close === -1) throw new Error('Word XML element range unavailable')
  return xml.slice(0, node.startIndex!) + nodeRaw.slice(0, close) + added + nodeRaw.slice(close) + xml.slice(node.endIndex! + 1)
}

/**
 * Publish a brand-new comments part with collision-checked relationship and
 * content-type entries. Refuses when a comments relationship already exists;
 * existing parts are never modified or removed.
 */
export function publishCommentsPart(parts: OoxmlZipPart[], commentsXml: string, relationshipNamespace: string): string {
  if (resolveCommentsPartName(parts) !== null) throw new Error('Word comments part already exists')
  const types = parts.find(part => part.name === '[Content_Types].xml')
  if (!types) throw new Error('Word comments publication requires package content types')
  let relations = parts.find(part => part.name === 'word/_rels/document.xml.rels')
  if (!relations) {
    relations = { name: 'word/_rels/document.xml.rels', data: Buffer.from(`<Relationships xmlns="${REL_NS}"/>`) }
    parts.push(relations)
  }
  const relRoot = parseXml(relations.data.toString('utf8')).children.find(node => node.type === 'tag')
  const typeRoot = parseXml(types.data.toString('utf8')).children.find(node => node.type === 'tag')
  if (!relRoot || !typeRoot) throw new Error('Invalid Word package metadata parts')
  const relName = (relRoot as { name: string }).name
  const relPrefix = relName.includes(':') ? relName.split(':')[0] + ':' : ''
  const typeName = (typeRoot as { name: string }).name
  const typePrefix = typeName.includes(':') ? typeName.split(':')[0] + ':' : ''
  const ids = new Set(children(relRoot).filter(node => 'attribs' in node)
    .map(node => (node as { attribs: Record<string, string> }).attribs.Id))
  let filename = 'word/comments.xml'
  let id = 'lexicon-comments'
  let counter = 0
  while (parts.some(part => part.name === filename) || ids.has(id)) {
    if (++counter > 10000) throw new Error('Word comments identifier budget exceeded')
    filename = `word/lexicon-comments-${counter}.xml`
    id = `lexicon-comments-${counter}`
  }
  parts.push({ name: filename, data: Buffer.from(commentsXml) })
  const relXml = relations.data.toString('utf8')
  relations.data = Buffer.from(appendInto(relXml, relRoot,
    `<${relPrefix}Relationship Id="${id}" Type="${escapeXml(relationshipNamespace)}/comments" Target="${escapeXml(filename.slice(5))}"/>`))
  const typesXml = types.data.toString('utf8')
  types.data = Buffer.from(appendInto(typesXml, typeRoot,
    `<${typePrefix}Override PartName="/${filename}" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.comments+xml"/>`))
  return filename
}
