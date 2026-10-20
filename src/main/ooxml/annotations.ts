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
import { importWordCommentBody, preserveWordCommentBodyAttributes, renderWordCommentBody, sameWordCommentBody } from './comment-body'
import {
  hasNestedWordRunRevisions, resolveWordNestedInsertionRevision,
  wordNestedInsertionHistoryRevisions, wordNestedInsertionPlan
} from './revision-history'
import {
  flattenWordCommentBody, isPlainLosslessWordCommentBody, isWordCommentBody,
  type WordCommentBody
} from '../../shared/ooxml-comment-body'
import {
  isWordAnnotations, isWordAnnotationAuthor, isWordAnnotationDate, isWordCommentText, hasNoControls,
  isWordCommentParaId,
  COMMENT_TEXT_LIMIT,
  type WordAnnotationAnchor, type WordAnnotations, type WordComment, type WordCommentThread, type WordRevision
} from '../../shared/ooxml-annotations'

const digest = (value: string) => createHash('sha256').update(value).digest('hex')
const hasUnsafeTargetChars = (value: string): boolean => {
  for (const ch of value) { const code = ch.charCodeAt(0); if (code <= 32) return true }
  return /\\|[?#%]/.test(value) || /^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(value)
}

// ─── Document body access (mirrors the main importer's block ordering) ───

interface DocumentBlocks {
  blocks: XmlNode[]
  sectionRoots: XmlNode[]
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
  return { blocks, sectionRoots: children(bodies[0]).filter(node => name(node) === 'w:sectPr'), prefix, wordNamespace }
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

/**
 * Resolve a block-relative character offset to the exact paragraph that
 * carries it plus the equivalent offset inside that paragraph's own text.
 * A `w:p` block maps to itself; a container block (e.g. a `w:tbl`) descends
 * to the single descendant paragraph whose text span contains the offset.
 * Offsets that address no paragraph, or that fall on a boundary shared by two
 * paragraphs, refuse: a comment marker may never be smuggled into a guessed
 * location. This is the "where provable" rule for table-hosted ranges.
 */
function paragraphAtOffset(block: XmlNode, offset: number): { node: XmlNode; offset: number } {
  if (!Number.isInteger(offset) || offset < 0) throw new Error('Word comment range boundary outside the block text')
  const spans: Array<{ node: XmlNode; start: number; end: number }> = []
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
  const matches = spans.filter(span => span.start <= offset && offset <= span.end)
  if (matches.length !== 1) {
    throw new Error('Word comment range offset does not address exactly one paragraph')
  }
  const target = matches[0]
  if (name(target.node) !== 'w:p') throw new Error('Word comment range requires a paragraph anchor')
  return { node: target.node, offset: offset - target.start }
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

/**
 * Bounded rich editable content: runs holding `w:rPr` plus any interleaved
 * sequence of `w:t` text pieces and inline `w:br` text-wrapping hardbreaks
 * (multiple per run, in source order), plus comment markers. Each piece
 * becomes its own segment sharing the run's `w:rPr`, so splitting at a splice
 * offset never crosses run internals it cannot reproduce. Anything else
 * (drawings, fields, hyperlinks, tabs, explicit page/column breaks) refuses.
 */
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
    let referenceOnly = false
    const pieces: Array<{ text: string; lineBreak: boolean }> = []
    for (const child of children(run)) {
      if (name(child) === 'w:rPr') {
        if (rPr) throw new Error('Duplicate Word run properties')
        rPr = raw(xml, child)
      } else if (name(child) === 'w:t') {
        if (referenceOnly) throw new Error('Word comment reference run holds additional content')
        if (children(child).some(entry => entry.type !== 'text')) throw new Error('Unsupported Word run text content')
        pieces.push({ text: text(child), lineBreak: false })
      } else if (name(child) === 'w:br') {
        if (referenceOnly) throw new Error('Word comment reference run holds additional content')
        const type = attribute(child, 'type')
        if (type && type !== 'textWrapping') throw new Error('Word annotation edits cannot rewrite explicit breaks')
        pieces.push({ text: '', lineBreak: true })
      } else if (name(child) === 'w:commentReference') {
        if (pieces.length) throw new Error('Word comment reference run holds additional content')
        referenceOnly = true
      } else if (child.type === 'text' && !child.data.trim()) {
        continue
      } else {
        throw new Error('Word annotation edits require plain runs')
      }
    }
    if (referenceOnly) {
      items.push({ kind: 'raw', xml: raw(xml, run) })
      continue
    }
    for (const piece of pieces) {
      // Empty text pieces carry no characters; dropping them keeps rebuilt
      // output canonical without losing text or marks.
      if (piece.text === '' && !piece.lineBreak) continue
      items.push({ rPr, text: piece.text, lineBreak: piece.lineBreak })
    }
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

// ─── Modern comment threads (commentsExtended) ───

/** Namespace of `commentsExtended.xml` (`w15`). */
const COMMENTS_EXTENDED_NS = new Set(['http://schemas.microsoft.com/office/word/2012/wordml'])
/** Namespace of the paragraph-identity attributes (`w14:paraId`). */
const PARA_ID_NS_URI = 'http://schemas.microsoft.com/office/word/2010/wordml'
const PARA_ID_NS = new Set([PARA_ID_NS_URI])

/** Attribute lookup in an explicit extension namespace (prefix-agnostic). */
function extensionAttribute(node: XmlNode, localName: string, namespaces: ReadonlySet<string>): string | undefined {
  if (!('attribs' in node)) return undefined
  for (const [key, value] of Object.entries(node.attribs)) {
    const pieces = key.split(':')
    if (pieces.length === 2 && pieces[1] === localName && namespaces.has(namespace(node, pieces[0]) || '')) {
      return value
    }
  }
  return undefined
}

/** Element test by local name in an explicit extension namespace. */
function extensionElement(node: XmlNode, localName: string, namespaces: ReadonlySet<string>): boolean {
  if (!('name' in node) || typeof node.name !== 'string') return false
  const pieces = node.name.split(':')
  if (pieces[pieces.length - 1] !== localName) return false
  const prefix = pieces.length === 2 ? pieces[0] : ''
  return namespaces.has(namespace(node, prefix) || '')
}

/**
 * Parse a `commentsExtended.xml` payload into trustworthy per-paraId thread
 * records. Returns null (not an error) for anything unexpected: the part is
 * always preserved verbatim, and an unreadable extension part simply means no
 * thread metadata is captured. Ambiguity (duplicate `paraId`, malformed
 * attributes, nonempty entries) drops only the affected entries.
 */
function parseCommentsExtended(commentsExtendedXml: string): Map<string, WordCommentThread> | null {
  let parsed: ReturnType<typeof parseXml>
  try {
    parsed = parseXml(commentsExtendedXml)
  } catch {
    return null
  }
  const roots = parsed.children.filter(node => node.type === 'tag')
  if (roots.length !== 1 || !extensionElement(roots[0], 'commentsEx', COMMENTS_EXTENDED_NS)) return null
  const entries = children(roots[0]).filter(node => extensionElement(node, 'commentEx', COMMENTS_EXTENDED_NS))
  const threads = new Map<string, WordCommentThread>()
  for (const entry of entries) {
    const paraId = extensionAttribute(entry, 'paraId', COMMENTS_EXTENDED_NS)
    const paraIdParent = extensionAttribute(entry, 'paraIdParent', COMMENTS_EXTENDED_NS)
    const done = extensionAttribute(entry, 'done', COMMENTS_EXTENDED_NS)
    if (!isWordCommentParaId(paraId)) { if (paraId !== undefined) return null; continue }
    if (paraIdParent !== undefined && !isWordCommentParaId(paraIdParent)) return null
    if (done !== undefined && !['0', '1'].includes(done)) return null
    if (children(entry).some(child => !(child.type === 'text' && !child.data.trim()))) return null
    if (threads.has(paraId)) return null
    threads.set(paraId, { paraId, paraIdParent: paraIdParent ?? null, done: done === '1' })
  }
  return threads
}

/**
 * Captured modern-comment threads keyed by comment `w:id`. A thread is
 * captured only when the linkage is unambiguous on both sides: the comment
 * definition carries a first body paragraph with a unique `w14:paraId`, and
 * `commentsExtended` maps that paraId exactly once. Without a
 * `commentsExtended` payload (classic comments), the map is empty.
 */
export function importWordCommentThreads(
  commentsXml: string, commentsExtendedXml: string | null
): Map<string, WordCommentThread> {
  const result = new Map<string, WordCommentThread>()
  if (commentsExtendedXml === null) return result
  const threads = parseCommentsExtended(commentsExtendedXml)
  if (threads === null) return result
  const part = commentPart(commentsXml)
  const paraOwners = new Map<string, string>()
  const ambiguous = new Set<string>()
  for (const comment of part.comments) {
    const firstParagraph = children(comment).find(node => name(node) === 'w:p')
    if (!firstParagraph) continue
    const paraId = extensionAttribute(firstParagraph, 'paraId', PARA_ID_NS)
    if (!isWordCommentParaId(paraId)) continue
    if (paraOwners.has(paraId)) {
      ambiguous.add(paraId)
      continue
    }
    paraOwners.set(paraId, attribute(comment, 'id')!)
  }
  for (const paraId of Array.from(ambiguous)) paraOwners.delete(paraId)
  for (const [paraId, sourceId] of Array.from(paraOwners)) {
    const thread = threads.get(paraId)
    if (thread) result.set(sourceId, thread)
  }
  for (const [sourceId, thread] of Array.from(result)) {
    let cursor: WordCommentThread | undefined = thread
    const seen = new Set<string>()
    while (cursor) {
      if (seen.has(cursor.paraId) || seen.size > 1000 ||
          (cursor.paraIdParent !== null && (!paraOwners.has(cursor.paraIdParent) || !threads.has(cursor.paraIdParent)))) {
        result.delete(sourceId)
        break
      }
      seen.add(cursor.paraId)
      cursor = cursor.paraIdParent === null ? undefined : threads.get(cursor.paraIdParent)
    }
  }
  return result
}

/** Remove one proven leaf thread entry without normalizing the remaining XML. */
export function removeWordCommentThreadEntry(xml: string, paraId: string): string {
  const threads = parseCommentsExtended(xml)
  if (!threads?.has(paraId) || Array.from(threads.values()).some(thread => thread.paraIdParent === paraId)) {
    throw new Error('Comment thread deletion requires a proven leaf')
  }
  const root = parseXml(xml).children.find(node => node.type === 'tag')!
  const matches = children(root).filter(node => extensionAttribute(node, 'paraId', COMMENTS_EXTENDED_NS) === paraId)
  if (matches.length !== 1 || matches[0].startIndex == null || matches[0].endIndex == null) throw new Error('Ambiguous comment thread deletion')
  return xml.slice(0, matches[0].startIndex!) + xml.slice(matches[0].endIndex! + 1)
}

/**
 * Byte-precise toggle of a modern comment's `w15:done` flag inside an
 * existing `commentsExtended` part. Only the exact attribute span of the one
 * unambiguous root-thread entry for `paraId` is rewritten; everything else —
 * replies, unknown attributes, other entries — survives verbatim. Refuses
 * (never guesses) when the part is unreadable, the entry is missing or
 * ambiguous, the entry is a reply (`paraIdParent`), or the attribute spelling
 * cannot be reproduced. A no-op toggle returns the input unchanged.
 */
export function setWordCommentThreadDone(commentsExtendedXml: string, paraId: string, done: boolean): string {
  if (!isWordCommentParaId(paraId)) throw new Error('Invalid Word comment thread identity')
  const parsed = parseXml(commentsExtendedXml)
  const roots = parsed.children.filter(node => node.type === 'tag')
  if (roots.length !== 1 || !extensionElement(roots[0], 'commentsEx', COMMENTS_EXTENDED_NS)) {
    throw new Error('Invalid Word commentsExtended part root')
  }
  const matches = children(roots[0]).filter(node =>
    extensionElement(node, 'commentEx', COMMENTS_EXTENDED_NS) &&
    extensionAttribute(node, 'paraId', COMMENTS_EXTENDED_NS) === paraId)
  if (!matches.length) throw new Error('Word comment thread entry not found')
  if (matches.length > 1) throw new Error('Ambiguous Word comment thread entries')
  const entry = matches[0]
  if (extensionAttribute(entry, 'paraIdParent', COMMENTS_EXTENDED_NS) !== undefined) {
    throw new Error('Word comment thread replies cannot change resolved state')
  }
  if (children(entry).some(child => !(child.type === 'text' && !child.data.trim()))) {
    throw new Error('Nonempty Word comment thread entry')
  }
  const current = extensionAttribute(entry, 'done', COMMENTS_EXTENDED_NS)
  if (current !== undefined && !['0', '1'].includes(current)) {
    throw new Error('Unsupported Word comment thread done flag')
  }
  if ((current === '1') === done) return commentsExtendedXml
  const entryRaw = raw(commentsExtendedXml, entry)
  const entryName = (entry as { name?: string }).name!
  const prefix = entryName.includes(':') ? entryName.split(':')[0] : ''
  if (!entryRaw.endsWith('/>')) throw new Error('Word comment thread entry range unavailable')
  const openTag = entryRaw.slice(0, -2)
  const doneKey = 'attribs' in entry
    ? Object.keys(entry.attribs).find(key => {
        const pieces = key.split(':')
        return pieces.length === 2 && pieces[1] === 'done' &&
          COMMENTS_EXTENDED_NS.has(namespace(entry, pieces[0]) || '')
      })
    : undefined
  let nextOpen: string
  if (doneKey !== undefined) {
    const pattern = new RegExp(`(\\s${doneKey.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}=")[^"]*"`)
    if (!pattern.test(openTag)) throw new Error('Word comment thread attribute range unavailable')
    nextOpen = openTag.replace(pattern, `$1${done ? '1' : '0'}"`)
  } else {
    nextOpen = `${openTag} ${prefix ? prefix + ':' : ''}done="${done ? '1' : '0'}"`
  }
  return commentsExtendedXml.slice(0, entry.startIndex!) + nextOpen + '/>' +
    commentsExtendedXml.slice(entry.endIndex! + 1)
}

/**
 * Byte-precise relocation of one reply's captured parent linkage
 * (`w15:paraIdParent`) inside an existing `commentsExtended` part.
 *
 * Everything must line up exactly: the entry for `paraId` exists exactly once
 * and is a reply (it carries `paraIdParent`), the new parent entry exists
 * exactly once, and the new parent's own ancestor chain is completely
 * captured, stays within the chain-depth budget and reaches a root without
 * passing through the reply or any reply hanging from it (no cycle). A
 * non-leaf reply moves its whole subtree: only the moved root's
 * `paraIdParent` attribute is rewritten, its descendants keep pointing at it,
 * so no unrelated entry is touched. Only the exact attribute span of that one
 * entry's opening tag is rewritten; every other entry, reply, attribute and
 * byte survives verbatim. A no-op relocation (the same parent) returns the
 * input unchanged; anything unprovable refuses rather than guessing.
 */
export function reanchorWordCommentReply(
  commentsExtendedXml: string, paraId: string, paraIdParent: string
): string {
  if (!isWordCommentParaId(paraId) || !isWordCommentParaId(paraIdParent)) {
    throw new Error('Invalid Word comment thread identity')
  }
  if (paraId.toUpperCase() === paraIdParent.toUpperCase()) {
    throw new Error('A Word comment reply cannot be its own parent')
  }
  const threads = parseCommentsExtended(commentsExtendedXml)
  if (threads === null) throw new Error('Invalid Word commentsExtended part')
  const current = threads.get(paraId)
  if (!current) throw new Error('Word comment thread entry not found')
  if (current.paraIdParent === null) throw new Error('Only a Word comment reply can be reanchored')
  if (!threads.has(paraIdParent)) throw new Error('Word comment thread parent entry not found')
  // The moved reply's subtree must be fully captured and acyclic, and the new
  // parent must not hang inside the moved subtree.
  const subtree = new Set<string>([paraId])
  let frontier = [paraId]
  while (frontier.length) {
    const next = frontier.pop()!
    for (const thread of Array.from(threads.values())) {
      if (thread.paraIdParent !== next) continue
      if (subtree.has(thread.paraId)) throw new Error('Word comment reply thread cycle in the source part')
      subtree.add(thread.paraId)
      frontier.push(thread.paraId)
      if (subtree.size > 1000) throw new Error('Word comment thread chain budget exceeded')
    }
  }
  if (subtree.has(paraIdParent)) throw new Error('Word comment reply reanchoring would create a thread cycle')
  // The new parent chain must be fully captured, reach a root, and never pass
  // through the reply itself.
  const seen = new Set<string>(subtree)
  let cursor: string | null = paraIdParent
  while (cursor !== null) {
    if (seen.has(cursor)) throw new Error('Word comment reply reanchoring would create a thread cycle')
    const ancestor = threads.get(cursor)
    if (!ancestor) throw new Error('Word comment reply parent chain is not captured')
    seen.add(cursor)
    if (seen.size > 1000) throw new Error('Word comment thread chain budget exceeded')
    cursor = ancestor.paraIdParent
  }
  if (current.paraIdParent === paraIdParent) return commentsExtendedXml
  const root = parseXml(commentsExtendedXml).children.find(node => node.type === 'tag')!
  const matches = children(root).filter(node =>
    extensionElement(node, 'commentEx', COMMENTS_EXTENDED_NS) &&
    extensionAttribute(node, 'paraId', COMMENTS_EXTENDED_NS) === paraId)
  if (matches.length !== 1) throw new Error('Ambiguous Word comment thread entry')
  const entry = matches[0]
  if (entry.startIndex == null || entry.endIndex == null) throw new Error('Word comment thread entry range unavailable')
  const entryRaw = raw(commentsExtendedXml, entry)
  const openEnd = entryRaw.indexOf('>')
  if (openEnd === -1) throw new Error('Word comment thread entry range unavailable')
  const parentKey = 'attribs' in entry
    ? Object.keys(entry.attribs).find(key => {
        const pieces = key.split(':')
        return pieces.length === 2 && pieces[1] === 'paraIdParent' &&
          COMMENTS_EXTENDED_NS.has(namespace(entry, pieces[0]) || '')
      })
    : undefined
  if (parentKey === undefined) throw new Error('Word comment thread entry carries no parent attribute')
  const pattern = new RegExp(`(\\s${parentKey.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}=")[^"]*"`)
  const openTag = entryRaw.slice(0, openEnd)
  if (!pattern.test(openTag)) throw new Error('Word comment thread attribute range unavailable')
  const nextOpen = openTag.replace(pattern, `$1${paraIdParent}"`)
  return commentsExtendedXml.slice(0, entry.startIndex!) + nextOpen + entryRaw.slice(openEnd) +
    commentsExtendedXml.slice(entry.endIndex! + 1)
}

/** Plain-editable comment body: paragraphs of runs holding only `w:rPr`/`w:t`. */function plainCommentBody(comment: XmlNode): { editable: boolean; text: string } {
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

/**
 * Import native comments bound to canonical block identities. Metadata is
 * preserved verbatim. When the `commentsExtended` payload is supplied,
 * trustworthy modern-comment threads are captured (`thread`) and the native
 * resolved flag drives `status`; without it, threads are simply absent.
 */
export function importWordComments(
  documentXml: string, commentsXml: string | null, blockIds: string[],
  commentsExtendedXml: string | null = null
): WordComment[] {
  const { blocks } = documentBlocks(documentXml)
  checkBlockIds(blocks, blockIds)
  const anchors = commentAnchors(blocks, blockIds)
  const comments: WordComment[] = []
  const defined = new Set<string>()
  if (commentsXml !== null) {
    const part = commentPart(commentsXml)
    const threads = importWordCommentThreads(commentsXml, commentsExtendedXml)
    for (const node of part.comments) {
      const sourceId = attribute(node, 'id')!
      defined.add(sourceId)
      const body = plainCommentBody(node)
      // The rich capture is strictly bounded: anything outside the modeled
      // subset stays preserved read-only with its body fingerprint intact.
      const rich = importWordCommentBody(node, commentsXml, part.root)
      const text = rich ? flattenWordCommentBody(rich) : (body.editable ? body.text : '')
      const author = attribute(node, 'author') ?? null
      const date = attribute(node, 'date') ?? null
      const initials = attribute(node, 'initials') ?? null
      if (author !== null && !isWordAnnotationAuthor(author)) throw new Error('Invalid Word comment author metadata')
      if (initials !== null && (initials.length > 16 || !hasNoControls(initials))) {
        throw new Error('Invalid Word comment initials metadata')
      }
      if (date !== null && !isWordAnnotationDate(date)) throw new Error('Invalid Word comment date metadata')
      if (body.editable && !isWordCommentText(text)) throw new Error('Invalid Word comment body text')
      if (rich !== null && !isWordCommentText(text)) throw new Error('Invalid Word comment body text')
      const thread = threads.get(sourceId) ?? null
      comments.push({
        id: `comment-${sourceId}`,
        sourceId,
        author, initials, date,
        status: thread?.done ? 'resolved' : 'open',
        text,
        // Canonical rich body: present exactly when the definition body is
        // fully captured, so formatting-only edits change the model hash.
        body: rich,
        editableBody: body.editable,
        bodyChecksum: body.editable ? null : `sha256:${digest(raw(commentsXml, node))}`,
        anchors: anchors.get(sourceId) || [],
        thread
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
const REVISION_CONSTRUCTS: Record<string, { kind: WordRevision['kind']; parent?: string }> = {
  'w:rPrChange': { kind: 'run-format', parent: 'w:rPr' },
  'w:pPrChange': { kind: 'paragraph-format', parent: 'w:pPr' },
  'w:tblPrChange': { kind: 'table-format', parent: 'w:tblPr' },
  'w:trPrChange': { kind: 'row-format', parent: 'w:trPr' },
  'w:tcPrChange': { kind: 'cell-format', parent: 'w:tcPr' },
  'w:sectPrChange': { kind: 'section-format', parent: 'w:sectPr' },
  'w:numberingChange': { kind: 'numbering' },
  'w:moveFrom': { kind: 'move-from' },
  'w:moveTo': { kind: 'move-to' },
  'w:cellIns': { kind: 'cell-insert' },
  'w:cellDel': { kind: 'cell-delete' },
  'w:cellMerge': { kind: 'cell-merge' }
}
/** Property snapshots whose previous state is captured verbatim and restorable. */
const SNAPSHOT_PROPERTY_KINDS = [
  'run-format', 'paragraph-format', 'table-format', 'row-format', 'cell-format', 'section-format'
]
const isRevisionRecord = (node: XmlNode): boolean =>
  REVISION_CONSTRUCTS[name(node)] !== undefined || name(node) === 'w:ins' || name(node) === 'w:del'
/** An empty tracked-change marker: no content beyond whitespace. */
const isEmptyMarker = (node: XmlNode): boolean =>
  children(node).every(child => child.type === 'text' && !child.data.trim())
function propertyRevisionSnapshot(node: XmlNode, parent: string): XmlNode | null {
  if (!node.parent || name(node.parent as XmlNode) !== parent) return null
  for (let ancestor = node.parent as XmlNode | null; ancestor; ancestor = ancestor.parent as XmlNode | null) {
    if (REVISION_CONSTRUCTS[name(ancestor)] || ['w:ins', 'w:del'].includes(name(ancestor))) return null
  }
  if (children(node.parent as XmlNode).filter(child => REVISION_CONSTRUCTS[name(child)]).length !== 1) return null
  if (descendants(node.parent as XmlNode).some(child => child !== node &&
      (REVISION_CONSTRUCTS[name(child)] || ['w:ins', 'w:del'].includes(name(child))))) return null
  if (parent === 'w:pPr' && children(node.parent as XmlNode).some(child => ['w:sectPr', 'w:rPr'].includes(name(child)))) return null
  const content = children(node).filter(child => !(child.type === 'text' && !child.data.trim()))
  if (content.length !== 1 || name(content[0]) !== parent) return null
  if (parent === 'w:pPr' && children(content[0]).some(child => ['w:sectPr', 'w:rPr'].includes(name(child)))) return null
  if (descendants(content[0]).some(child => UNSUPPORTED_REVISION_TAGS.has(name(child)) || ['w:ins', 'w:del'].includes(name(child)))) return null
  return content[0]
}
// ─── Structural insertion/deletion revisions (rows, cells, paragraph marks) ───

export type WordStructuralRevisionKind =
  'row-insert' | 'row-delete' | 'cell-insert' | 'cell-delete' |
  'paragraph-mark-insert' | 'paragraph-mark-delete'

/**
 * A proven structural insertion/deletion record: the exact tracked-change
 * marker, the exact source-owned object it describes (`w:tr`, `w:tc` or the
 * paragraph whose mark it changes) and the direction the marker records.
 * Resolution keeps the object (dropping only the marker) for one action and
 * drops the object for the other; anything unproven never becomes one of
 * these.
 */
interface StructuralRevision {
  kind: WordStructuralRevisionKind
  node: XmlNode
  owner: XmlNode
}

/**
 * Prove the exact source-owned object a structural insertion/deletion marker
 * describes. Everything must line up exactly:
 * - the marker is an empty `w:ins`/`w:del` sitting directly in the owner's
 *   property container (`w:trPr` of a `w:tr` in a `w:tbl`, `w:rPr` of the
 *   `w:pPr` of a `w:p` in the body or a table cell) or an empty
 *   `w:cellIns`/`w:cellDel` in the `w:tcPr` of a `w:tc` in a `w:tr`;
 * - the property container holds exactly this one revision record and the
 *   owner subtree holds no other revision record.
 * Competing, nested or oddly placed markers stay unproven (read-only) rather
 * than being attributed to a guessed object.
 *
 * With `forKeepOnly` the owner-subtree cleanliness check is skipped: dropping
 * only the marker (accepting an insertion, rejecting a deletion) never removes
 * content owned by other pending revisions, so that direction stays provable
 * even when the owner carries them. Removal of the owner object always
 * requires the full proof.
 */
function structuralRevision(node: XmlNode, forKeepOnly = false): StructuralRevision | null {
  const tag = name(node)
  if (!['w:ins', 'w:del', 'w:cellIns', 'w:cellDel'].includes(tag) || !isEmptyMarker(node)) return null
  const parent = (node as { parent?: XmlNode }).parent as XmlNode | undefined
  if (!parent) return null
  const parentTag = name(parent)
  const grand = (parent as { parent?: XmlNode }).parent as XmlNode | undefined
  if (!grand) return null
  const greatGrand = (grand as { parent?: XmlNode }).parent as XmlNode | undefined
  let owner: XmlNode
  let kind: WordStructuralRevisionKind
  if (tag === 'w:cellIns' || tag === 'w:cellDel') {
    if (parentTag !== 'w:tcPr' || name(grand) !== 'w:tc' || !greatGrand || name(greatGrand) !== 'w:tr' ||
        name((greatGrand as { parent?: XmlNode }).parent as XmlNode) !== 'w:tbl') return null
    owner = grand
    kind = tag === 'w:cellIns' ? 'cell-insert' : 'cell-delete'
  } else if (parentTag === 'w:trPr') {
    if (name(grand) !== 'w:tr' || !greatGrand || name(greatGrand) !== 'w:tbl') return null
    owner = grand
    kind = tag === 'w:ins' ? 'row-insert' : 'row-delete'
  } else if (parentTag === 'w:rPr' && name(grand) === 'w:pPr') {
    if (name((grand as { parent?: XmlNode }).parent as XmlNode) !== 'w:p') return null
    const paragraph = (grand as { parent?: XmlNode }).parent as XmlNode
    const container = (paragraph as { parent?: XmlNode }).parent as XmlNode | undefined
    if (!container || !['w:body', 'w:tc'].includes(name(container))) return null
    owner = paragraph
    kind = tag === 'w:ins' ? 'paragraph-mark-insert' : 'paragraph-mark-delete'
  } else {
    return null
  }
  if (!forKeepOnly) {
    const records = descendants(parent).filter(isRevisionRecord)
    if (records.length !== 1 || records[0] !== node) return null
    if (descendants(owner).some(child => child !== node && isRevisionRecord(child))) return null
  }
  return { kind, node, owner }
}

/** The action that keeps a structural object and drops only its marker. */
const structuralKeepAction = (kind: WordStructuralRevisionKind): 'accept' | 'reject' =>
  kind.endsWith('insert') ? 'accept' : 'reject'

/** Stable structural serialization of a node subtree (identity-free), skipping `skip`. */
function nodeKey(node: XmlNode, skip?: XmlNode): string {
  if (node === skip) return ''
  if (node.type !== 'tag') {
    return JSON.stringify(node.type === 'text' ? { text: (node as { data?: string }).data ?? '' } : { type: node.type })
  }
  const attribs = 'attribs' in node
    ? Object.entries(node.attribs).sort(([a], [b]) => (a < b ? -1 : 1))
    : []
  return JSON.stringify({
    name: (node as { name?: string }).name ?? '',
    attribs,
    children: children(node).map(child => nodeKey(child, skip))
  })
}

/**
 * Prove the merge target of a tracked paragraph-mark resolution: the
 * following sibling paragraph whose inline content joins the owner's content
 * when the mark change is accepted (deletion) or rejected (insertion).
 *
 * Everything must line up exactly, mirroring what Word itself writes when a
 * paragraph is split or joined:
 * - the following element sibling of the owner paragraph is itself a `w:p`
 *   in the same `w:body`/`w:tc` container (a table, section break or document
 *   end instead of a paragraph makes the merge ambiguous);
 * - neither paragraph carries any other revision record or unsupported
 *   tracked-change construct (a competing structural change refuses);
 * - neither paragraph ends a section (`w:sectPr` in its properties);
 * - the surviving paragraph properties are provably identical: both
 *   paragraphs carry no `w:pPr`, or the owner's `w:pPr` with the marker
 *   element removed is structurally identical to the following paragraph's
 *   `w:pPr` — so the merge preserves every run, bookmark, comment marker and
 *   the surviving paragraph properties without inventing anything.
 */
function paragraphMarkMerge(record: StructuralRevision): { following: XmlNode } | null {
  const owner = record.owner
  const container = (owner as { parent?: XmlNode }).parent as XmlNode | undefined
  if (!container || !['w:body', 'w:tc'].includes(name(container))) return null
  const tags = children(container).filter(child => child.type === 'tag')
  const index = tags.indexOf(owner)
  if (index === -1 || index + 1 >= tags.length) return null
  const following = tags[index + 1]
  if (name(following) !== 'w:p') return null
  const unclean = (scope: XmlNode, except?: XmlNode): boolean =>
    descendants(scope).some(child => child !== except &&
      (isRevisionRecord(child) || UNSUPPORTED_REVISION_TAGS.has(name(child))))
  if (unclean(owner, record.node) || unclean(following)) return null
  const pPrOf = (paragraph: XmlNode): XmlNode | undefined =>
    children(paragraph).find(child => child.type === 'tag' && name(child) === 'w:pPr')
  const ownerPPr = pPrOf(owner)
  const nextPPr = pPrOf(following)
  for (const pPr of [ownerPPr, nextPPr]) {
    if (pPr && descendants(pPr).some(child => child !== record.node && name(child) === 'w:sectPr')) return null
  }
  // Surviving properties must be provably identical. A `w:pPr` that is empty
  // once the marker (and its now-empty paragraph-mark `w:rPr` shell) is
  // removed carries no properties at all, exactly like an absent `w:pPr`.
  const pPrKey = (pPr: XmlNode | undefined, skip?: XmlNode): string => {
    if (!pPr) return ''
    const kept = children(pPr).filter(child => {
      if (child === skip) return false
      if (child.type === 'text') return child.data.trim().length > 0
      if (name(child) === 'w:rPr') {
        return children(child).some(grand => grand !== skip &&
          !(grand.type === 'text' && !grand.data.trim()))
      }
      return true
    })
    return kept.map(child => nodeKey(child, skip)).join('\\u0000')
  }
  if (pPrKey(ownerPPr, record.node) !== pPrKey(nextPPr)) return null
  return { following }
}

/**
 * Prove a compound numbering history: a `w:numberingChange` marker inside the
 * `w:numPr` of a paragraph whose `w:pPr` also carries exactly one
 * `w:pPrChange` snapshot of the entire previous `w:pPr` (prior `w:numPr` /
 * `w:pStyle` included). With the full previous properties captured verbatim,
 * reject restores the exact prior paragraph properties and accept drops both
 * records; the marker's `@w:original` display label is never consulted.
 * Everything else — a bare marker, competing records, section properties, an
 * unclean snapshot, or a snapshot whose non-numbering core differs from the
 * current properties — stays unproven.
 */
function numberingCompoundRevision(node: XmlNode): { node: XmlNode; paragraph: XmlNode; change: XmlNode; snapshot: XmlNode } | null {
  if (name(node) !== 'w:numberingChange' || !isEmptyMarker(node)) return null
  const numPr = (node as { parent?: XmlNode }).parent as XmlNode | undefined
  if (!numPr || name(numPr) !== 'w:numPr') return null
  const pPr = (numPr as { parent?: XmlNode }).parent as XmlNode | undefined
  if (!pPr || name(pPr) !== 'w:pPr') return null
  const paragraph = (pPr as { parent?: XmlNode }).parent as XmlNode | undefined
  if (!paragraph || name(paragraph) !== 'w:p') return null
  const container = (paragraph as { parent?: XmlNode }).parent as XmlNode | undefined
  if (!container || !['w:body', 'w:tc'].includes(name(container))) return null
  if (descendants(numPr).filter(isRevisionRecord).length !== 1) return null
  const changes = children(pPr).filter(child => child.type === 'tag' && name(child) === 'w:pPrChange')
  if (changes.length !== 1) return null
  const change = changes[0]
  const records = descendants(paragraph).filter(isRevisionRecord)
  if (records.length !== 2 || !records.includes(node) || !records.includes(change)) return null
  if (descendants(paragraph).some(child =>
      UNSUPPORTED_REVISION_TAGS.has(name(child)) && child !== node && child !== change)) return null
  if (descendants(pPr).some(child => child !== node && name(child) === 'w:sectPr')) return null
  const content = children(change).filter(child => !(child.type === 'text' && !child.data.trim()))
  if (content.length !== 1 || name(content[0]) !== 'w:pPr') return null
  const snapshot = content[0]
  if (descendants(snapshot).some(child => isRevisionRecord(child) || UNSUPPORTED_REVISION_TAGS.has(name(child)))) return null
  if (descendants(snapshot).some(child => name(child) === 'w:sectPr')) return null
  // Outside the numbering slots and the change record itself, the current and
  // the previous properties must be identical — then the snapshot is exactly
  // the prior state and restoring it loses nothing else.
  const core = (pPrNode: XmlNode, extra: string[]): string =>
    children(pPrNode)
      .filter(child => child.type === 'tag' && !['w:numPr', 'w:pStyle', ...extra].includes(name(child)))
      .map(child => nodeKey(child))
      .join('\u0000')
  if (core(pPr, ['w:pPrChange']) !== core(snapshot, [])) return null
  return { node, paragraph, change, snapshot }
}

/** The compound history backing a `w:pPrChange` snapshot record, if proven. */
function numberingCompoundForChange(change: XmlNode): { node: XmlNode; paragraph: XmlNode; change: XmlNode; snapshot: XmlNode } | null {
  if (name(change) !== 'w:pPrChange') return null
  const pPr = (change as { parent?: XmlNode }).parent as XmlNode | undefined
  if (!pPr || name(pPr) !== 'w:pPr') return null
  const marker = descendants(pPr).find(node => name(node) === 'w:numberingChange')
  if (!marker) return null
  const compound = numberingCompoundRevision(marker)
  return compound && compound.change === change ? compound : null
}

/**
 * Prove a numbering revision record (`w:numberingChange` inside the `w:numPr`
 * of a paragraph). The current numbering lives in the same `w:numPr`, so the
 * record itself is exactly what accept removes; reject would have to
 * reconstruct the previous numbering, which `w:original` cannot supply (Word
 * stores a display label there, capped at 15 characters by the schema), so
 * reject refuses. Competing or nested records stay unproven.
 */
function numberingRevision(node: XmlNode): XmlNode | null {
  if (name(node) !== 'w:numberingChange' || !isEmptyMarker(node)) return null
  const numPr = (node as { parent?: XmlNode }).parent as XmlNode | undefined
  if (!numPr || name(numPr) !== 'w:numPr') return null
  const pPr = (numPr as { parent?: XmlNode }).parent as XmlNode | undefined
  if (!pPr || name(pPr) !== 'w:pPr') return null
  const paragraph = (pPr as { parent?: XmlNode }).parent as XmlNode | undefined
  if (!paragraph || name(paragraph) !== 'w:p') return null
  const container = (paragraph as { parent?: XmlNode }).parent as XmlNode | undefined
  if (!container || !['w:body', 'w:tc'].includes(name(container))) return null
  const records = descendants(numPr).filter(isRevisionRecord)
  if (records.length !== 1 || records[0] !== node) return null
  if (descendants(paragraph).some(child => child !== node && isRevisionRecord(child))) return null
  return paragraph
}

// ─── Proven move histories ───

interface MoveHalf { node: XmlNode; sourceId: string; value: string }
/**
 * One proven move history: every `w:moveFrom`/`w:moveTo` half sharing the
 * source's own `w:name` identity, in document order, with the range markers
 * that bound the move. A multi-paragraph move carries one half per paragraph
 * and one marker pair per direction; the halves pair by ordinal. The whole
 * group resolves atomically or not at all.
 */
interface ProvenMoveGroup {
  name: string
  from: MoveHalf[]
  to: MoveHalf[]
  markers: XmlNode[]
}

/**
 * Recognize one move half: a `w:moveFrom`/`w:moveTo` element inside a
 * paragraph whose runs carry plain text (multiple runs and text-wrapping
 * breaks are preserved; anything else refuses).
 */
function moveHalf(node: XmlNode): MoveHalf | null {
  const tag = name(node)
  if (!['w:moveFrom', 'w:moveTo'].includes(tag)) return null
  if (!node.parent || name(node.parent as XmlNode) !== 'w:p') return null
  const sourceId = attribute(node, 'id')
  if (!sourceId || !/^\d{1,10}$/.test(sourceId)) return null
  let value = ''
  for (const run of children(node)) {
    if (run.type === 'text' && !run.data.trim()) continue
    if (name(run) !== 'w:r') return null
    for (const child of children(run)) {
      if (name(child) === 'w:rPr') continue
      if (name(child) === 'w:t' && children(child).every(piece => piece.type === 'text')) value += text(child)
      else if (name(child) === 'w:br' && [undefined, 'textWrapping'].includes(attribute(child, 'type'))) value += '\n'
      else if (!(child.type === 'text' && !child.data.trim())) return null
    }
  }
  if (!value || descendants(node).some(child => isRevisionRecord(child) || UNSUPPORTED_REVISION_TAGS.has(name(child)))) return null
  return { node, sourceId, value }
}
/**
 * Prove every move history in the scanned blocks. A history is proven only
 * when the source supplies one unambiguous identity for it: one
 * `w:moveFromRangeStart`/`RangeEnd` pair and one `w:moveToRangeStart`/`RangeEnd`
 * pair, the starts sharing one `w:name`, each start matched to its end by the
 * same `w:id`, every marker empty and unique in the document, the same number
 * of From and To halves (>= 1) in document order between their own range
 * markers, matching text, and identical author/date metadata on every half.
 * Ambiguous, one-sided, duplicated or nested histories are not proven and
 * stay read-only.
 */
function provenMoveGroups(blocks: XmlNode[]): ProvenMoveGroup[] {
  const nodes = blocks.flatMap(block => descendants(block))
  const halves = nodes.map(moveHalf).filter((half): half is MoveHalf => half !== null)
  if (!halves.length) return []
  const position = new Map<XmlNode, number>()
  nodes.forEach((node, index) => position.set(node, index))
  const order = (node: XmlNode): number => position.get(node) ?? -1
  const markers = nodes.filter(node => /^w:move(?:From|To)Range(?:Start|End)$/.test(name(node)))
  const endOf = (start: XmlNode): XmlNode | undefined => {
    const endTag = name(start) === 'w:moveFromRangeStart' ? 'w:moveFromRangeEnd' : 'w:moveToRangeEnd'
    const matches = markers.filter(node => name(node) === endTag && attribute(node, 'id') === attribute(start, 'id'))
    return matches.length === 1 && isEmptyMarker(matches[0]) ? matches[0] : undefined
  }
  const groups: ProvenMoveGroup[] = []
  const claimedNames = new Set<string>()
  for (const start of markers) {
    if (!/^w:move(?:From|To)RangeStart$/.test(name(start))) continue
    const moveName = attribute(start, 'name')
    if (!moveName || moveName.length > 120 || claimedNames.has(moveName)) continue
    claimedNames.add(moveName)
    const rangeId = attribute(start, 'id')
    if (!rangeId || !/^\d{1,10}$/.test(rangeId) || !isEmptyMarker(start)) continue
    // Both directions must exist under this name, each bounded by one end.
    const startTag = name(start), otherTag = startTag === 'w:moveFromRangeStart' ? 'w:moveToRangeStart' : 'w:moveFromRangeStart'
    const others = markers.filter(node => name(node) === otherTag && attribute(node, 'name') === moveName)
    if (others.length !== 1 || !isEmptyMarker(others[0])) continue
    const end = endOf(start), otherEnd = endOf(others[0])
    if (!end || !otherEnd) continue
    // Each range identity must appear exactly twice: its own start and end.
    const otherRangeId = attribute(others[0], 'id')
    if (!otherRangeId || !/^\d{1,10}$/.test(otherRangeId)) continue
    if ([rangeId, otherRangeId].some(id => markers.filter(node => attribute(node, 'id') === id).length !== 2)) continue
    const between = (half: MoveHalf, begin: XmlNode, finish: XmlNode): boolean =>
      order(half.node) > order(begin) && order(half.node) < order(finish)
    const fromStart = startTag === 'w:moveFromRangeStart' ? start : others[0]
    const fromEnd = startTag === 'w:moveFromRangeStart' ? end : otherEnd
    const toStart = startTag === 'w:moveToRangeStart' ? start : others[0]
    const toEnd = startTag === 'w:moveToRangeStart' ? end : otherEnd
    const from = halves.filter(half => name(half.node) === 'w:moveFrom' && between(half, fromStart, fromEnd))
    const to = halves.filter(half => name(half.node) === 'w:moveTo' && between(half, toStart, toEnd))
    if (!from.length || from.length !== to.length) continue
    if (from.some((half, index) => half.value !== to[index].value)) continue
    const ids = [...from, ...to].map(half => half.sourceId)
    if (new Set(ids).size !== ids.length) continue
    const metadata = [...from, ...to].map(half =>
      `${attribute(half.node, 'author') ?? ''}\u0000${attribute(half.node, 'date') ?? ''}`)
    if (new Set(metadata).size !== 1) continue
    // Every half identity must be unique across the document's revision
    // records, so one captured identity can never resolve two objects.
    if (ids.some(id => nodes.filter(node => isRevisionRecord(node) && attribute(node, 'id') === id).length !== 1)) continue
    if ([fromStart, fromEnd, toStart, toEnd].some(marker =>
      markers.filter(node => name(node) === name(marker) && attribute(node, 'id') === attribute(marker, 'id')).length !== 1)) continue
    groups.push({ name: moveName, from, to, markers: [fromStart, fromEnd, toStart, toEnd] })
  }
  return groups
}

/** The proven move history one captured identity belongs to, if any. */
function provenMoveGroup(blocks: XmlNode[], sourceId: string): ProvenMoveGroup | undefined {
  return provenMoveGroups(blocks).find(group =>
    [...group.from, ...group.to].some(half => half.sourceId === sourceId))
}

/** Import run-level tracked insertions/deletions. Other revision constructs refuse. */
export function importWordRevisions(documentXml: string, blockIds: string[]): WordRevision[] {
  const { blocks, sectionRoots } = documentBlocks(documentXml)
  checkBlockIds(blocks, blockIds)
  const nestedRevisions = hasNestedWordRunRevisions(blocks)
    ? new Map(wordNestedInsertionHistoryRevisions(documentXml, blockIds).map(revision => [revision.sourceId, revision]))
    : null
  if (blocks.some(block => ['w:ins', 'w:del'].includes(name(block)))) {
    throw new Error('Paragraph-level tracked changes are preserved read-only')
  }
  const revisions = new Map<string, WordRevision>()
  const scans = blocks.map((block, blockIndex) => ({ block, blockIndex }))
  if (sectionRoots.some(section => descendants(section).some(node => REVISION_CONSTRUCTS[name(node)])) && !blocks.length) {
    throw new Error('Section revision without a source body carrier is preserved read-only')
  }
  scans.push(...sectionRoots.map(block => ({ block, blockIndex: blocks.length - 1 })))
  scans.forEach(({ block, blockIndex }) => {
    for (const node of descendants(block)) {
      if (UNSUPPORTED_REVISION_TAGS.has(name(node))) {
        const construct = REVISION_CONSTRUCTS[name(node)]
        if (!construct) {
          if (/^w:move(?:From|To)Range(?:Start|End)$/.test(name(node))) continue
          throw new Error(`Unsupported Word revision construct: ${name(node)}`)
        }
        const sourceId = attribute(node, 'id')
        if (!sourceId || !/^\d{1,10}$/.test(sourceId)) throw new Error('Invalid Word revision identity')
        const author = attribute(node, 'author') ?? null, date = attribute(node, 'date') ?? null
        if (author !== null && !isWordAnnotationAuthor(author)) throw new Error('Invalid Word revision author metadata')
        if (date !== null && !isWordAnnotationDate(date)) throw new Error('Invalid Word revision date metadata')
        const structural = structuralRevision(node)
        const structuralKeep = structural ? null : structuralRevision(node, true)
        const numbering = construct.kind === 'numbering' ? numberingRevision(node) : null
        const numberingCompound = construct.kind === 'numbering' && !numbering ? numberingCompoundRevision(node) : null
        const structuralKind = ['row-insert', 'row-delete', 'cell-insert', 'cell-delete'].includes(construct.kind)
        const snapshotBacked = SNAPSHOT_PROPERTY_KINDS.includes(construct.kind) && !!construct.parent &&
          !!propertyRevisionSnapshot(node, construct.parent)
        const compoundChange = !snapshotBacked && construct.kind === 'paragraph-format'
          ? numberingCompoundForChange(node) : null
        const readOnly = construct.kind === 'numbering' ? numbering === null && numberingCompound === null
          : structuralKind ? structural === null && structuralKeep === null
            : !snapshotBacked && compoundChange === null
        // Direction-restricted resolutions: a bare numbering marker can only
        // be accepted (its `@w:original` is display text), and a structural
        // record provable only for keeping can never drop its owner.
        let resolvableActions: Array<'accept' | 'reject'> | undefined
        if (!readOnly && construct.kind === 'numbering' && !numberingCompound) resolvableActions = ['accept']
        if (!readOnly && structuralKind && !structural && structuralKeep) {
          resolvableActions = [structuralKeepAction(construct.kind as WordStructuralRevisionKind)]
        }
        const start = offsetOf(block, node)
        const anchor = { blockId: blockIds[blockIndex], start, end: start }
        const existing = revisions.get(sourceId)
        if (existing) {
          if (existing.kind !== construct.kind || existing.readOnly !== readOnly ||
              existing.author !== author || existing.date !== date) throw new Error('Conflicting Word revision kinds for one identity')
          existing.anchors.push(anchor)
          if (existing.anchors.length > 200) throw new Error('Word revision anchor budget exceeded')
        } else {
          if (revisions.size >= 5000) throw new Error('Word revision budget exceeded')
          revisions.set(sourceId, { id: `revision-${sourceId}`, sourceId, kind: construct.kind,
            author, date, state: 'pending', anchors: [anchor], readOnly,
            ...(resolvableActions ? { resolvableActions } : {}) })
        }
        continue
      }
      const tag = name(node)
      if (tag !== 'w:ins' && tag !== 'w:del') continue
      const sourceId = attribute(node, 'id')
      if (!sourceId || !/^\d{1,10}$/.test(sourceId)) throw new Error('Invalid Word revision identity')
      const proven = nestedRevisions?.get(sourceId)
      if (proven) {
        if (revisions.has(sourceId)) throw new Error('Conflicting nested Word revision identity')
        if (revisions.size >= 5000) throw new Error('Word revision budget exceeded')
        revisions.set(sourceId, proven)
        continue
      }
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
      const parentTag = node.parent ? name(node.parent as XmlNode) : ''
      const mark = parentTag === 'w:rPr' && (node.parent as XmlNode).parent && name((node.parent as XmlNode).parent as XmlNode) === 'w:pPr'
      const structural = structuralRevision(node)
      const structuralKeep = structural ? null : structuralRevision(node, true)
      const kind: WordRevision['kind'] = structural?.kind ?? structuralKeep?.kind ??
        (parentTag === 'w:trPr' ? (tag === 'w:ins' ? 'row-insert' : 'row-delete') :
        mark ? (tag === 'w:ins' ? 'paragraph-mark-insert' : 'paragraph-mark-delete') : tag === 'w:ins' ? 'insert' : 'delete')
      const anchor: WordAnnotationAnchor = { blockId: blockIds[blockIndex], start, end: start + length }
      const existing = revisions.get(sourceId)
      if (existing) {
        if (existing.kind !== kind) throw new Error('Conflicting Word revision kinds for one identity')
        existing.anchors.push(anchor)
        if (existing.anchors.length > 200) throw new Error('Word revision anchor budget exceeded')
      } else {
        if (revisions.size >= 5000) throw new Error('Word revision budget exceeded')
        const structuralKind = ['row-insert', 'row-delete', 'paragraph-mark-insert', 'paragraph-mark-delete'].includes(kind)
        // A marker sitting in a property container that never carries a
        // run-level tracked change is not an owned structural record either:
        // it is preserved read-only rather than attributed to a guessed object.
        const oddContainer = ['w:tcPr', 'w:tblPr', 'w:sectPr', 'w:numPr', 'w:pPr'].includes(parentTag)
        let structuralFlags: { readOnly: boolean; resolvableActions?: Array<'accept' | 'reject'> } | null = null
        if (structuralKind) {
          const record = structural ?? structuralKeep
          const keepAction = structuralKeepAction(kind as WordStructuralRevisionKind)
          // The drop direction needs the strict proof; a paragraph-mark merge
          // additionally needs a proven merge target; a row/cell removal
          // needs a surviving sibling.
          let dropProvable = structural !== null
          if (dropProvable && kind.startsWith('paragraph-mark')) {
            dropProvable = paragraphMarkMerge(structural!) !== null
          } else if (dropProvable && record) {
            const container = (record.owner as { parent?: XmlNode }).parent as XmlNode | undefined
            const siblingTag = kind.startsWith('row') ? 'w:tr' : 'w:tc'
            if (!container || children(container).filter(child => name(child) === siblingTag).length < 2) {
              dropProvable = false
            }
          }
          const keepProvable = record !== null
          structuralFlags = {
            readOnly: !keepProvable && !dropProvable,
            ...((!dropProvable && keepProvable) ? { resolvableActions: [keepAction] as Array<'accept' | 'reject'> } : {})
          }
        }
        revisions.set(sourceId, {
          id: `revision-${sourceId}`, sourceId, kind, author, date, state: 'pending', anchors: [anchor],
          ...(structuralFlags ? structuralFlags : oddContainer ? { readOnly: true } : {})
        })
      }
    }
  })
  // Compound numbering histories: a proven `w:numberingChange` backed by its
  // `w:pPrChange` snapshot resolves atomically with that snapshot, exactly
  // like the two halves of a proven move.
  for (const block of blocks) {
    for (const node of descendants(block)) {
      if (name(node) !== 'w:numberingChange') continue
      const compound = numberingCompoundRevision(node)
      if (!compound) continue
      const markerId = attribute(node, 'id')
      const changeId = attribute(compound.change, 'id')
      if (!markerId || !changeId || markerId === changeId) continue
      const marker = revisions.get(markerId), snapshotRecord = revisions.get(changeId)
      if (!marker || !snapshotRecord || marker.readOnly || snapshotRecord.readOnly) continue
      marker.pairedSourceId = changeId
      snapshotRecord.pairedSourceId = markerId
    }
  }
  for (const group of provenMoveGroups(blocks)) {
    group.from.forEach((half, index) => {
      const from = revisions.get(half.sourceId), to = revisions.get(group.to[index].sourceId)
      if (!from || !to || from.sourceId === null || to.sourceId === null ||
          from.kind !== 'move-from' || to.kind !== 'move-to') return
      from.readOnly = false; to.readOnly = false
      from.pairedSourceId = to.sourceId; to.pairedSourceId = from.sourceId
    })
  }
  return Array.from(revisions.values())
}

/**
 * Full annotation catalog import; the result passes `isWordAnnotations`.
 * `commentsExtendedXml` (optional) enables trustworthy modern-comment thread
 * capture; callers that lack the part import classic comments unchanged.
 */
export function importWordAnnotations(
  documentXml: string, commentsXml: string | null, blockIds: string[],
  commentsExtendedXml: string | null = null
): WordAnnotations {
  const model: WordAnnotations = {
    version: 1,
    comments: importWordComments(documentXml, commentsXml, blockIds, commentsExtendedXml),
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
  /**
   * Optional captured rich body. When supplied it is rendered exactly (bounded
   * paragraphs with inline marks/tabs/breaks and verbatim wrapper attributes)
   * and `text` must be its plain projection, so the definition cannot disagree
   * with the model.
   */
  body?: WordCommentBody | null
}

function validateDraft(draft: WordCommentDraft): void {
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

function commentBodyXml(prefix: string, body: string, rPr = ''): string {
  const p = prefix ? prefix + ':' : ''
  return body.split('\n').map(line =>
    `<${p}p>${line ? `<${p}r>${rPr}<${p}t xml:space="preserve">${escapeXml(line)}</${p}t></${p}r>` : ''}</${p}p>`
  ).join('')
}

/** Definition-inner XML for a draft: the captured rich body, else the flat text. */
function draftBodyXml(prefix: string, draft: WordCommentDraft): string {
  return draft.body != null ? renderWordCommentBody(prefix, draft.body) : commentBodyXml(prefix, draft.text)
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
    `<${p}comment${attrs}>${draftBodyXml(part.prefix, draft)}</${p}comment>`)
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
 * Source-bound comment range target in main-document block order. A range may
 * start and end in different blocks (a multi-block / cross-paragraph range);
 * `startBlockIndex <= endBlockIndex` always holds. `start`/`end` are character
 * offsets over each block's concatenated `w:t` text.
 */
export interface WordCommentRangeTarget {
  startBlockIndex: number
  start: number
  endBlockIndex: number
  end: number
}

/**
 * Splice the paired native `w:commentRangeStart` / `w:commentRangeEnd` markers
 * (plus the reference run carried by `endMarker`) into the exact paragraphs
 * that own the range's two boundaries. Runs split at splice points keep their
 * `w:rPr`; other comments' zero-width markers are re-emitted verbatim. Blocks
 * between the boundaries are spanned but never rewritten, so tables and
 * preserved/unknown intermediate constructs survive byte-for-byte.
 */
function spliceCommentRangeMarkers(
  xml: string, blocks: XmlNode[], prefix: string, target: WordCommentRangeTarget,
  startMarker: string, endMarker: string
): string {
  const startBlock = blocks[target.startBlockIndex]
  const endBlock = blocks[target.endBlockIndex]
  assertTextBoundary(blockText(startBlock), target.start)
  assertTextBoundary(blockText(endBlock), target.end)
  const startTarget = paragraphAtOffset(startBlock, target.start)
  const endTarget = paragraphAtOffset(endBlock, target.end)
  const edits: Array<{ node: XmlNode; inner: string }> = []
  if (startTarget.node === endTarget.node) {
    edits.push({
      node: startTarget.node,
      inner: rebuildParagraphRuns(startTarget.node, xml, prefix, [
        { offset: startTarget.offset, xml: startMarker },
        { offset: endTarget.offset, xml: endMarker }
      ])
    })
  } else {
    edits.push({
      node: startTarget.node,
      inner: rebuildParagraphRuns(startTarget.node, xml, prefix, [{ offset: startTarget.offset, xml: startMarker }])
    })
    edits.push({
      node: endTarget.node,
      inner: rebuildParagraphRuns(endTarget.node, xml, prefix, [{ offset: endTarget.offset, xml: endMarker }])
    })
  }
  // Apply from the highest offset first so earlier ranges stay addressable.
  let next = xml
  for (const edit of edits.sort((a, b) => (b.node.startIndex ?? 0) - (a.node.startIndex ?? 0))) {
    next = replaceElementContent(next, edit.node, edit.inner)
  }
  return next
}

/**
 * Anchor a new comment over a source-bound range and append its definition.
 * The range may span multiple body blocks (paragraphs, and — where provable —
 * containers such as tables); the paired start/end markers land in the exact
 * paragraphs that own the boundaries and the reference run follows the end
 * marker. The caller supplies the current comments part (null to author a new
 * part). Returns updated part payloads only; package wiring is the caller's job.
 */
export function addWordCommentRange(
  documentXml: string, commentsXml: string | null,
  target: WordCommentRangeTarget, draft: WordCommentDraft
): { documentXml: string; commentsXml: string; sourceId: string } {
  validateDraft(draft)
  const { blocks, prefix, wordNamespace } = documentBlocks(documentXml)
  if (!Number.isInteger(target.startBlockIndex) || !Number.isInteger(target.endBlockIndex) ||
      target.startBlockIndex < 0 || target.endBlockIndex < target.startBlockIndex ||
      target.endBlockIndex >= blocks.length) {
    throw new Error('Word comment target block unavailable')
  }
  if (!Number.isInteger(target.start) || !Number.isInteger(target.end) || target.start < 0 ||
      (target.startBlockIndex === target.endBlockIndex && target.start > target.end)) {
    throw new Error('Invalid Word comment range')
  }
  const sourceId = nextCommentSourceId(commentsXml)
  const p = prefix ? prefix + ':' : ''
  const nextDocument = spliceCommentRangeMarkers(documentXml, blocks, prefix, target,
    `<${p}commentRangeStart ${p}id="${sourceId}"/>`,
    `<${p}commentRangeEnd ${p}id="${sourceId}"/><${p}r><${p}commentReference ${p}id="${sourceId}"/></${p}r>`)
  const base = commentsXml ?? (prefix
    ? `<${p}comments xmlns:${prefix}="${escapeXml(wordNamespace)}"/>`
    : `<comments xmlns="${escapeXml(wordNamespace)}"/>`)
  return {
    documentXml: nextDocument,
    commentsXml: appendCommentElement(base, sourceId, draft),
    sourceId
  }
}

/**
 * Anchor a new comment in a single plain paragraph and append its definition.
 * Single-block convenience wrapper over `addWordCommentRange`.
 */
export function addWordComment(
  documentXml: string, commentsXml: string | null,
  target: { blockIndex: number; start: number; end: number },
  draft: WordCommentDraft
): { documentXml: string; commentsXml: string; sourceId: string } {
  return addWordCommentRange(documentXml, commentsXml, {
    startBlockIndex: target.blockIndex, start: target.start,
    endBlockIndex: target.blockIndex, end: target.end
  }, draft)
}

/** The prefix a part already binds to one of the extension namespaces, if any. */
function declaredPrefix(root: XmlNode, namespaces: ReadonlySet<string>): string | null {
  if (!('attribs' in root)) return null
  for (const [key, value] of Object.entries(root.attribs)) {
    if (!key.startsWith('xmlns:') || key.length <= 'xmlns:'.length) continue
    if (namespaces.has(value)) return key.slice('xmlns:'.length)
  }
  return null
}

const PARA_ID_ATTRIBUTE = /(?:^|[\s"'<])[A-Za-z_][\w.-]*:(?:paraId|paraIdParent)\s*=\s*"([^"]*)"/g

/**
 * Lowest unused modern-comment paragraph identity (`w14:paraId`) across the
 * supplied parts, scanning both the identity attribute and the reply parent
 * attribute so an allocated identity can never collide with a captured one.
 * Deterministic for identical inputs.
 */
export function nextCommentParaId(...parts: Array<string | null | undefined>): string {
  const used = new Set<string>()
  for (const xml of parts) {
    if (!xml) continue
    PARA_ID_ATTRIBUTE.lastIndex = 0
    let match: RegExpExecArray | null
    while ((match = PARA_ID_ATTRIBUTE.exec(xml)) !== null) {
      if (isWordCommentParaId(match[1])) used.add(match[1].toUpperCase())
    }
  }
  for (let candidate = 1; candidate <= 0xffffffff; candidate++) {
    const value = candidate.toString(16).toUpperCase().padStart(8, '0')
    if (!used.has(value)) return value
  }
  throw new Error('Word comment paragraph identity budget exceeded')
}

/**
 * The prefix this comments part binds (or must declare) for paragraph
 * identities: the part's own `w14` binding when present, else `w14` with a
 * fresh declaration on the authored definition. Callers that must mirror the
 * published paragraph wrapper in the model use this to stay byte-exact.
 */
export function wordCommentParaIdPrefix(commentsXml: string): string {
  const part = commentPart(commentsXml)
  return declaredPrefix(part.root, PARA_ID_NS) ?? 'w14'
}

/**
 * Captured rich bodies of a comments part, keyed by captured `w:id` (`null`
 * when the definition body is outside the modeled subset). Used to prove a
 * published definition reimports to exactly the modeled body.
 */
export function importWordCommentBodies(commentsXml: string): Map<string, WordCommentBody | null> {
  const part = commentPart(commentsXml)
  const bodies = new Map<string, WordCommentBody | null>()
  for (const comment of part.comments) {
    bodies.set(attribute(comment, 'id')!, importWordCommentBody(comment, commentsXml, part.root))
  }
  return bodies
}

export interface WordCommentReplyTarget {
  /** Captured `w14:paraId` of the comment (or reply) being answered. */
  parentParaId: string
  /** Captured `w14:paraId` allocated for the reply's first paragraph. */
  paraId: string
}
/**
 * Append a reply definition and its `commentsExtended` linkage. A reply carries
 * no body markers: its identity is the `w14:paraId` on its first paragraph and
 * `w15:paraIdParent` in the extension part, which must already link the exact
 * parent paragraph exactly once. Refuses unless both sides of the linkage are
 * provable and the allocated identities are unused; every other entry,
 * attribute and comment in both parts survives byte-for-byte.
 */
export function addWordCommentReply(
  commentsXml: string, commentsExtendedXml: string,
  target: WordCommentReplyTarget, draft: WordCommentDraft
): { commentsXml: string; commentsExtendedXml: string; sourceId: string } {
  validateDraft(draft)
  if (!isWordCommentParaId(target.parentParaId)) throw new Error('Invalid Word comment parent identity')
  if (!isWordCommentParaId(target.paraId) || target.paraId.toUpperCase() === target.parentParaId.toUpperCase()) {
    throw new Error('Invalid Word comment reply identity')
  }
  const part = commentPart(commentsXml)
  const paraIdOf = (comment: XmlNode): string | undefined => {
    const first = children(comment).find(node => name(node) === 'w:p')
    return first ? extensionAttribute(first, 'paraId', PARA_ID_NS) : undefined
  }
  const owners = part.comments.filter(comment => paraIdOf(comment) === target.parentParaId)
  if (owners.length !== 1) throw new Error('Word comment reply requires exactly one source-owned parent paragraph')
  if (part.comments.some(comment => paraIdOf(comment) === target.paraId)) {
    throw new Error('Word comment reply paragraph identity already exists')
  }
  const threads = parseCommentsExtended(commentsExtendedXml)
  if (threads === null) throw new Error('Invalid Word commentsExtended part')
  if (!threads.has(target.parentParaId)) throw new Error('Word comment reply parent thread entry not found')
  if (threads.has(target.paraId)) throw new Error('Word comment reply thread identity already exists')
  const extendedRoot = parseXml(commentsExtendedXml).children.find(node => node.type === 'tag')!
  const w15 = declaredPrefix(extendedRoot, COMMENTS_EXTENDED_NS)
  if (!w15) throw new Error('Word commentsExtended part lacks its namespace prefix')
  const sourceId = nextCommentSourceId(commentsXml)
  const p = part.prefix ? part.prefix + ':' : ''
  const w14 = declaredPrefix(part.root, PARA_ID_NS)
  const declaration = w14 ? '' : ` xmlns:w14="${escapeXml(PARA_ID_NS_URI)}"`
  // A rich reply body may already carry the allocated identity (the catalog
  // preparation threads it into the model so the reprojected catalog mirrors
  // the published wrapper byte-for-byte). Emitting it twice would produce a
  // malformed paragraph, so an existing identity is honored when it matches
  // the allocation and refused when it disagrees.
  const bodyIdentity = draft.body?.paragraphs[0]?.attributes
    ?.match(/(?:^|\s)(?:[A-Za-z_][\w.-]*:)?paraId\s*=\s*"([^"]*)"/)?.[1] ?? null
  if (bodyIdentity !== null && bodyIdentity.toUpperCase() !== target.paraId.toUpperCase()) {
    throw new Error('Word comment reply body paragraph identity disagrees with the allocated identity')
  }
  // A captured rich reply body is rendered exactly, threaded through its first
  // paragraph's allocated identity. The `w14` declaration moves to the comment
  // element (captured root metadata) so the rendered paragraph wrapper carries
  // only its own attributes and the model mirrors the published bytes.
  const body = draft.body != null
    ? renderWordCommentBody(part.prefix, draft.body,
      bodyIdentity === null ? `${w14 ?? 'w14'}:paraId="${target.paraId}"` : null)
    : draft.text.split('\n').map((line, index) =>
      `<${p}p${index === 0 ? ` ${w14 ?? 'w14'}:paraId="${target.paraId}"${declaration}` : ''}>` +
      (line ? `<${p}r><${p}t xml:space="preserve">${escapeXml(line)}</${p}t></${p}r>` : '') +
      `</${p}p>`).join('')
  let attrs = ` ${p}id="${sourceId}"${draft.body != null ? declaration : ''}`
  if (draft.author) attrs += ` ${p}author="${escapeXml(draft.author)}"`
  if (draft.date) attrs += ` ${p}date="${escapeXml(draft.date)}"`
  if (draft.initials) attrs += ` ${p}initials="${escapeXml(draft.initials)}"`
  const nextComments = replaceElementContent(commentsXml, part.root,
    children(part.root).map(node => raw(commentsXml, node)).join('') +
    `<${p}comment${attrs}>${body}</${p}comment>`)
  const nextExtended = replaceElementContent(commentsExtendedXml, extendedRoot,
    children(extendedRoot).map(node => raw(commentsExtendedXml, node)).join('') +
    `<${w15}:commentEx ${w15}:paraId="${target.paraId}" ${w15}:paraIdParent="${target.parentParaId}"/>`)
  return { commentsXml: nextComments, commentsExtendedXml: nextExtended, sourceId }
}

/**
 * Validate that an anchor list is exactly one canonical source-bound range in
 * the trusted block order and return its boundary target. Anchors must address
 * distinct blocks in strictly increasing order; for multi-block ranges the
 * first anchor must reach the end of its block, the last must begin at its
 * block start and every intermediate anchor must cover its whole block — the
 * exact shape the importer derives. Anything else refuses rather than guessing
 * (cross-story, duplicate, unordered, stale or out-of-text anchors).
 */
export function commentRangeTargetFromAnchors(
  documentXml: string, blockIds: string[], anchors: readonly WordAnnotationAnchor[]
): WordCommentRangeTarget {
  const { blocks } = documentBlocks(documentXml)
  checkBlockIds(blocks, blockIds)
  if (!Array.isArray(anchors) || anchors.length < 1 || anchors.length > 200) {
    throw new Error('Word comment range requires at least one anchor')
  }
  const indices = anchors.map(anchor => {
    if (!anchor || typeof anchor.blockId !== 'string') throw new Error('Invalid Word comment anchor')
    const index = blockIds.indexOf(anchor.blockId)
    if (index === -1) throw new Error('Word comment anchor block is not in the trusted block list')
    return index
  })
  for (let position = 1; position < indices.length; position++) {
    if (indices[position] <= indices[position - 1]) {
      throw new Error('Word comment ranges require exactly one anchor per block, distinct and in block order')
    }
  }
  // A range spans a contiguous run of blocks: every block between the first
  // and last boundary must carry its own (full-block) anchor, exactly as the
  // importer derives it. Gaps would reimport with extra anchors.
  for (let position = 1; position < indices.length; position++) {
    if (indices[position] !== indices[position - 1] + 1) {
      throw new Error('Word comment range anchors must cover every block in the range')
    }
  }
  anchors.forEach((anchor, position) => {
    const text = blockText(blocks[indices[position]])
    if (!Number.isInteger(anchor.start) || !Number.isInteger(anchor.end) ||
        anchor.start < 0 || anchor.end < anchor.start || anchor.end > text.length) {
      throw new Error('Word comment range boundary outside the block text')
    }
  })
  if (anchors.length > 1) {
    anchors.forEach((anchor, position) => {
      const text = blockText(blocks[indices[position]])
      if (position === 0) {
        if (anchor.end !== text.length) throw new Error('Word comment range start anchor must reach its block end')
      } else if (position === anchors.length - 1) {
        if (anchor.start !== 0) throw new Error('Word comment range end anchor must begin at its block start')
      } else if (anchor.start !== 0 || anchor.end !== text.length) {
        throw new Error('Word comment range intermediate anchors must cover whole blocks')
      }
    })
  }
  return {
    startBlockIndex: indices[0], start: anchors[0].start,
    endBlockIndex: indices[indices.length - 1], end: anchors[anchors.length - 1].end
  }
}

/** A source-bound range expressed by its two boundaries in trusted block order. */
export interface WordCommentRangeBoundary {
  startBlockId: string
  startOffset: number
  endBlockId: string
  endOffset: number
}

/**
 * Derive the canonical ordered anchor list for a boundary range over the
 * trusted block list: the start block anchors from its offset to its block
 * end, the end block from its block start to its offset, and every spanned
 * intermediate block covers its whole text — exactly the shape the importer
 * produces, so the range round-trips through publication. Cross-story,
 * inverted and out-of-text boundaries refuse.
 */
export function commentAnchorsForRange(
  documentXml: string, blockIds: string[], range: WordCommentRangeBoundary
): WordAnnotationAnchor[] {
  const { blocks } = documentBlocks(documentXml)
  checkBlockIds(blocks, blockIds)
  const startIndex = blockIds.indexOf(range.startBlockId)
  const endIndex = blockIds.indexOf(range.endBlockId)
  if (startIndex === -1 || endIndex === -1) {
    throw new Error('Word comment anchor block is not in the trusted block list')
  }
  if (startIndex > endIndex) throw new Error('Word comment range boundaries are inverted')
  const startLength = blockText(blocks[startIndex]).length
  const endLength = blockText(blocks[endIndex]).length
  if (!Number.isInteger(range.startOffset) || range.startOffset < 0 || range.startOffset > startLength) {
    throw new Error('Word comment range boundary outside the block text')
  }
  if (!Number.isInteger(range.endOffset) || range.endOffset < 0 || range.endOffset > endLength) {
    throw new Error('Word comment range boundary outside the block text')
  }
  if (startIndex === endIndex && range.startOffset > range.endOffset) {
    throw new Error('Word comment range boundaries are inverted')
  }
  const anchors: WordAnnotationAnchor[] = []
  for (let index = startIndex; index <= endIndex; index++) {
    anchors.push({
      blockId: blockIds[index],
      start: index === startIndex ? range.startOffset : 0,
      end: index === endIndex ? range.endOffset : blockText(blocks[index]).length
    })
  }
  return anchors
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
  const captured = importWordCommentBody(node, commentsXml, part.root)
  if (captured === null) throw new Error('Word comment body is preserved read-only')
  if (!isPlainLosslessWordCommentBody(captured)) throw new Error('Word comment rich body requires the comment-body operation')
  const paragraphs = children(node).filter(child => name(child) === 'w:p')
  // Modern comments identify their thread through paragraph attributes.
  // Rebuilding these wrappers would orphan commentsExtended linkage.
  if (paragraphs.some(paragraph => 'attribs' in paragraph && Object.keys(paragraph.attribs).length)) {
    const lines = nextText.split('\n')
    if (lines.length !== paragraphs.length) throw new Error('Word comment paragraph metadata requires unchanged paragraph count')
    const replacement = paragraphs.map((paragraph, index) => {
      const original = raw(commentsXml, paragraph)
      const opening = original.match(/^<(?:[^"'<>]|"[^"]*"|'[^']*')*>/)?.[0]
      if (!opening || !('name' in paragraph)) throw new Error('Word comment paragraph wrapper unavailable')
      const prefix = paragraph.name.includes(':') ? paragraph.name.split(':')[0] + ':' : ''
      const run = children(paragraph).find(child => name(child) === 'w:r')
      const properties = run && children(run).find(child => name(child) === 'w:rPr')
      const inner = lines[index] ? `<${prefix}r>${properties ? raw(commentsXml, properties) : ''}` +
        `<${prefix}t xml:space="preserve">${escapeXml(lines[index])}</${prefix}t></${prefix}r>` : ''
      return (opening.endsWith('/>') ? opening.slice(0, -2) + '>' : opening) + inner + `</${paragraph.name}>`
    }).join('')
    return replaceElementContent(commentsXml, node, replacement)
  }
  const firstRun = children(node).filter(child => name(child) === 'w:p')
    .flatMap(paragraph => children(paragraph).filter(child => name(child) === 'w:r'))[0]
  const rPrNode = firstRun && children(firstRun).find(child => name(child) === 'w:rPr')
  return replaceElementContent(commentsXml, node,
    commentBodyXml(part.prefix, nextText, rPrNode ? raw(commentsXml, rPrNode) : ''))
}

/**
 * Replace a captured rich comment body with the rendered model, preserving the
 * comment element's own attributes (root metadata) and every other comment in
 * the part byte-for-byte. Refuses unless the body currently in the part is
 * capturable (a preserved-only body is never flattened or overwritten); the
 * verified package hash binds the source bytes the plan was prepared against.
 * A model equal to the captured body is a byte-identical no-op.
 */
export function editWordCommentBody(commentsXml: string, sourceId: string, body: WordCommentBody): string {
  if (!isWordCommentBody(body)) throw new Error('Invalid Word comment body')
  const part = commentPart(commentsXml)
  const node = part.comments.find(comment => attribute(comment, 'id') === sourceId)
  if (!node) throw new Error('Word comment not found')
  const current = importWordCommentBody(node, commentsXml, part.root)
  if (current === null) throw new Error('Word comment body is preserved read-only')
  const next = preserveWordCommentBodyAttributes(current, body)
  if (sameWordCommentBody(current, next)) return commentsXml
  return replaceElementContent(commentsXml, node, renderWordCommentBody(part.prefix, next))
}

/** Remove a comment's anchors, reference run and definition. Unknown constructs refuse. */
export function removeWordComment(
  documentXml: string, commentsXml: string, sourceId: string, commentsExtendedXml: string | null = null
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
  if (!removals.length) {
    const threads = importWordCommentThreads(commentsXml, commentsExtendedXml)
    const thread = threads.get(sourceId)
    if (!thread?.paraIdParent) throw new Error('Word comment anchors not found')
    if (Array.from(threads.values()).some(entry => entry.paraIdParent === thread.paraId)) throw new Error('Comment thread deletion requires a proven leaf')
  }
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
 * Locate the runs that carry `w:commentReference` for one captured identity.
 * Only a run whose payload is exactly `w:rPr`/`w:commentReference` (plus
 * whitespace) is modeled; a reference wrapped in anything else refuses rather
 * than risk losing content. Returns each run with its top-level block index.
 */
function commentReferenceRuns(blocks: XmlNode[], sourceId: string): Array<{ node: XmlNode; blockIndex: number }> {
  const runs: Array<{ node: XmlNode; blockIndex: number }> = []
  blocks.forEach((block, blockIndex) => {
    for (const node of descendants(block)) {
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

/**
 * Top-level block indexes (trusted order) owning a `w:commentReference` for
 * `sourceId`. Used to report every block an edit rewrites, so canonical
 * reprojection never sees an unreported (untouched) node change.
 */
export function commentReferenceOwnerBlockIndexes(documentXml: string, sourceId: string): number[] {
  const { blocks } = documentBlocks(documentXml)
  return commentReferenceRuns(blocks, sourceId).map(entry => entry.blockIndex)
}

/** Relocation options for a source-bound comment range move. */
export interface WordCommentRangeMoveOptions {
  /**
   * Relocate the comment's `w:commentReference` run so it follows the new end
   * marker (native Word placement). Default true for the range API; the legacy
   * single-block wrapper passes false to preserve its historical markers-only
   * contract.
   */
  relocateReference?: boolean
}

export interface WordCommentRangeMoveResult {
  documentXml: string
  /** Top-level block index that owned the relocated reference run before the
   *  move, else null (legacy moves and comments without a reference). */
  referenceOwnerBlockIndex: number | null
}

/**
 * Move a comment's range anchors to a new source-bound range with native Word
 * semantics. The existing `w:commentRangeStart`/`w:commentRangeEnd` markers are
 * removed and re-spliced at the target boundaries; the comment definition stays
 * where it is. By default the `w:commentReference` run is relocated too, so it
 * follows the new end marker: its exact captured XML (including `w:rPr` and any
 * unknown extensions) is re-emitted verbatim immediately after the end marker.
 * The target may span multiple blocks (paragraphs, and — where provable —
 * containers such as tables); the start marker lands in the start block's
 * paragraph and the end marker in the end block's paragraph. Other comments'
 * overlapping markers are preserved verbatim.
 *
 * Refusals (never partial writes): surrogate-splitting or out-of-range offsets,
 * missing/unbalanced marker pairs, an ambiguous (multiple) reference set, a
 * missing reference (orphan pair) when relocating, a reference whose run holds
 * extra content, or a reference whose owner is not a plain paragraph.
 */
export function moveWordCommentRangeBlocks(
  documentXml: string, sourceId: string, target: WordCommentRangeTarget,
  options: WordCommentRangeMoveOptions = {}
): WordCommentRangeMoveResult {
  const relocateReference = options.relocateReference !== false
  if (!/^\d{1,10}$/.test(sourceId)) throw new Error('Invalid Word comment identity')
  const { blocks } = documentBlocks(documentXml)
  if (!Number.isInteger(target.startBlockIndex) || !Number.isInteger(target.endBlockIndex) ||
      target.startBlockIndex < 0 || target.endBlockIndex < target.startBlockIndex ||
      target.endBlockIndex >= blocks.length) {
    throw new Error('Word comment target block unavailable')
  }
  if (!Number.isInteger(target.start) || !Number.isInteger(target.end) || target.start < 0 ||
      (target.startBlockIndex === target.endBlockIndex && target.start > target.end)) {
    throw new Error('Invalid Word comment range')
  }
  assertTextBoundary(blockText(blocks[target.startBlockIndex]), target.start)
  assertTextBoundary(blockText(blocks[target.endBlockIndex]), target.end)

  // Locate the existing range markers for this comment only.
  const markerRemovals: Array<{ start: number; end: number; tag: string }> = []
  for (const block of blocks) {
    for (const node of descendants(block)) {
      const tag = name(node)
      if ((tag === 'w:commentRangeStart' || tag === 'w:commentRangeEnd') && attribute(node, 'id') === sourceId) {
        markerRemovals.push({ start: node.startIndex!, end: node.endIndex! + 1, tag })
      }
    }
  }
  if (markerRemovals.length !== 2 || markerRemovals[0].tag === markerRemovals[1].tag) {
    throw new Error('Word comment range anchors not found or unbalanced')
  }

  // Resolve the reference run to relocate (fail-closed before any write).
  let referenceXml = ''
  let referenceOwnerBlockIndex: number | null = null
  let referenceRun: XmlNode | null = null
  if (relocateReference) {
    const references = commentReferenceRuns(blocks, sourceId)
    if (!references.length) throw new Error('Word comment range is missing its comment reference')
    if (references.length > 1) throw new Error('Ambiguous Word comment references for one identity')
    const owner = (references[0].node as { parent?: XmlNode }).parent as XmlNode | undefined
    if (!owner || name(owner) !== 'w:p') {
      throw new Error('Word comment reference run is not a direct paragraph child')
    }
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
  // Reparse after removal (offsets shifted), then splice the markers back.
  const reparsed = documentBlocks(next)
  const p = reparsed.prefix ? reparsed.prefix + ':' : ''
  const documentXmlOut = spliceCommentRangeMarkers(next, reparsed.blocks, reparsed.prefix, target,
    `<${p}commentRangeStart ${p}id="${sourceId}"/>`,
    `<${p}commentRangeEnd ${p}id="${sourceId}"/>${referenceXml}`)
  return { documentXml: documentXmlOut, referenceOwnerBlockIndex }
}

/**
 * Explicit legacy wrapper: the historical single-block contract that moved only
 * the range markers and left the `w:commentReference` run where it was. New
 * callers should use `moveWordCommentRangeBlocks`, which relocates the
 * reference to follow the new end marker.
 */
export function moveWordCommentRange(
  documentXml: string, sourceId: string,
  target: { blockIndex: number; start: number; end: number }
): string {
  return moveWordCommentRangeBlocks(documentXml, sourceId, {
    startBlockIndex: target.blockIndex, start: target.start,
    endBlockIndex: target.blockIndex, end: target.end
  }, { relocateReference: false }).documentXml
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
 * Byte-precise edits for a proven compound numbering history. Accept drops
 * the `w:numberingChange` marker and the `w:pPrChange` record, keeping the
 * current numbering. Reject replaces the entire current `w:pPr` with the
 * snapshot's captured previous `w:pPr` — the exact prior `w:numPr`/`w:pStyle`
 * and every other prior property — dropping both records at once.
 */
function compoundNumberingEdits(
  documentXml: string,
  compound: { node: XmlNode; change: XmlNode; snapshot: XmlNode },
  action: 'accept' | 'reject'
): Array<{ start: number; end: number; value: string }> {
  if (action === 'reject') {
    const pPr = (compound.change as { parent?: XmlNode }).parent as XmlNode | undefined
    if (!pPr || name(pPr) !== 'w:pPr') throw new Error('Word numbering revision snapshot has no property container')
    return [{ start: pPr.startIndex!, end: pPr.endIndex!, value: raw(documentXml, compound.snapshot) }]
  }
  return [
    { start: compound.node.startIndex!, end: compound.node.endIndex!, value: '' },
    { start: compound.change.startIndex!, end: compound.change.endIndex!, value: '' }
  ]
}

/**
 * Apply OOXML accept/reject semantics to every element sharing the revision's
 * captured identity. Accept: unwrap insertions, remove deletions.
 * Reject: remove insertions, restore deletion text as plain runs.
 *
 * Structural insertion/deletion resolves against the exact source-owned
 * object (a table row, a table cell or one paragraph's mark) when that object
 * is provable: keeping the object drops only the marker, dropping it removes
 * the object itself. A proven move history resolves every half at once, so a
 * multi-paragraph move can never be half-applied. A proven paragraph-mark
 * resolution merges the two adjacent paragraphs when their surviving
 * properties are provably identical; a bare numbering marker accepts but
 * never reconstructs the previous numbering on reject (only a full
 * `w:pPrChange` snapshot backs a restore); unknown ids and unmodeled content
 * refuse without modifying the document.
 */
export function resolveWordRevision(documentXml: string, sourceId: string, action: 'accept' | 'reject'): string {
  if (action !== 'accept' && action !== 'reject') throw new Error('Invalid Word revision action')
  if (!/^\d{1,10}$/.test(sourceId)) throw new Error('Invalid Word revision identity')
  const { blocks, sectionRoots } = documentBlocks(documentXml)
  const scopes = [...blocks, ...sectionRoots]
  const nodes = scopes.flatMap(block => descendants(block))
  const apply = (edits: Array<{ start: number; end: number; value: string }>): string => {
    let result = documentXml
    for (const edit of edits.sort((a, b) => b.start - a.start)) {
      result = result.slice(0, edit.start) + edit.value + result.slice(edit.end + 1)
    }
    return result
  }
  // 1. One proven move history: every half of the group resolves atomically.
  const moveGroup = provenMoveGroups(scopes).find(group =>
    [...group.from, ...group.to].some(half => half.sourceId === sourceId))
  if (moveGroup) {
    const edits: Array<{ start: number; end: number; value: string }> = []
    for (const marker of moveGroup.markers) {
      edits.push({ start: marker.startIndex!, end: marker.endIndex!, value: '' })
    }
    const halves = [
      ...moveGroup.from.map(half => ({ half, keep: action === 'reject' })),
      ...moveGroup.to.map(half => ({ half, keep: action === 'accept' }))
    ]
    for (const { half, keep } of halves) {
      const xml = raw(documentXml, half.node), tag = (half.node as { name: string }).name
      edits.push({ start: half.node.startIndex!, end: half.node.endIndex!,
        value: keep ? xml.slice(xml.indexOf('>') + 1, -`</${tag}>`.length) : '' })
    }
    return apply(edits)
  }
  // Every nested identity owns its own decision, in either direction.
  if (hasNestedWordRunRevisions(blocks)) {
    const nestedInsertion = wordNestedInsertionPlan(documentXml)
    if (nestedInsertion.rootMarkerIds.has(sourceId) || nestedInsertion.nestedMarkerIds.has(sourceId)) {
      return resolveWordNestedInsertionRevision(documentXml, sourceId, action)
    }
  }
  // 2. Structural insertion/deletion of a table row, a table cell or a mark.
  //    Keeping the object (accept insert / reject delete) drops only the
  //    marker and stays provable even when the owner carries other pending
  //    revisions; dropping the object always requires the strict proof, and a
  //    paragraph-mark merge additionally requires a proven merge target.
  let structural = nodes.map(node => structuralRevision(node)).filter((record): record is StructuralRevision =>
    record !== null && attribute(record.node, 'id') === sourceId)
  let keepOnly = false
  if (!structural.length) {
    structural = nodes.map(node => structuralRevision(node, true)).filter((record): record is StructuralRevision =>
      record !== null && attribute(record.node, 'id') === sourceId)
    keepOnly = structural.length > 0
  }
  if (structural.length) {
    if (new Set(structural.map(record => record.kind)).size !== 1) throw new Error('Conflicting Word revision kinds')
    if (new Set(structural.map(record => record.owner)).size !== structural.length) {
      throw new Error('Ambiguous Word structural revision identity')
    }
    const kind = structural[0].kind
    const keep = kind.endsWith('insert') === (action === 'accept')
    if (!keep && kind.startsWith('paragraph-mark')) {
      if (keepOnly) {
        throw new Error('Word paragraph-mark merge competes with other tracked changes and is preserved read-only')
      }
      if (structural.length !== 1) throw new Error('Ambiguous Word paragraph-mark revision identity')
      const merge = paragraphMarkMerge(structural[0])
      if (!merge) {
        throw new Error('Word paragraph-mark merge requires two adjacent paragraphs with identical surviving properties and no competing revisions')
      }
      // Merge the following paragraph's inline content (runs, bookmarks,
      // comment markers) into the owner, keep the owner's cleaned paragraph
      // properties, drop the marker and the emptied sibling paragraph.
      const owner = structural[0].owner
      const ownerRaw = raw(documentXml, owner)
      if (ownerRaw.endsWith('/>')) throw new Error('Word paragraph-mark merge owner has no content range')
      const closeStart = ownerRaw.lastIndexOf('</')
      if (closeStart === -1) throw new Error('Word paragraph-mark merge owner has no content range')
      const inner = children(merge.following)
        .filter(child => name(child) !== 'w:pPr')
        .map(child => raw(documentXml, child))
        .join('')
      const insertAt = owner.startIndex! + closeStart
      return apply([
        { start: structural[0].node.startIndex!, end: structural[0].node.endIndex!, value: '' },
        { start: insertAt, end: insertAt - 1, value: inner },
        { start: merge.following.startIndex!, end: merge.following.endIndex!, value: '' }
      ])
    }
    if (!keep && keepOnly) {
      throw new Error('Word structural revision removal competes with other tracked changes and is preserved read-only')
    }
    const edits: Array<{ start: number; end: number; value: string }> = []
    for (const record of structural) {
      if (keep) {
        edits.push({ start: record.node.startIndex!, end: record.node.endIndex!, value: '' })
        continue
      }
      const container = (record.owner as { parent?: XmlNode }).parent as XmlNode | undefined
      if (!container) throw new Error('Word structural revision owner has no container')
      if (kind.startsWith('row') && children(container).filter(child => name(child) === 'w:tr').length < 2) {
        throw new Error('Word table row removal would leave an empty table')
      }
      if (kind.startsWith('cell') && children(container).filter(child => name(child) === 'w:tc').length < 2) {
        throw new Error('Word table cell removal would leave an empty row')
      }
      edits.push({ start: record.owner.startIndex!, end: record.owner.endIndex!, value: '' })
    }
    return apply(edits)
  }
  // 3. Numbering revisions. A bare marker (`w:numberingChange` carrying only
  //    the `@w:original` display label) is exact for accept but cannot
  //    reconstruct the previous `w:numId`/`w:ilvl` semantics, so reject stays
  //    fail-closed. A marker backed by a full `w:pPrChange` snapshot restores
  //    the exact prior paragraph properties on reject; accept drops both
  //    records and keeps the current numbering.
  const compoundNumbering = nodes.map(node => numberingCompoundRevision(node))
    .filter((record): record is NonNullable<typeof record> =>
      record !== null && attribute(record.node, 'id') === sourceId)
  const numbering = nodes.filter(node => numberingRevision(node) !== null && attribute(node, 'id') === sourceId)
  if (compoundNumbering.length || numbering.length) {
    if (compoundNumbering.length && numbering.length) throw new Error('Conflicting Word revision kinds')
    if (compoundNumbering.length) {
      if (compoundNumbering.length !== 1) throw new Error('Ambiguous Word numbering revision identity')
      return apply(compoundNumberingEdits(documentXml, compoundNumbering[0], action))
    }
    if (action === 'reject') {
      throw new Error('Word numbering revisions keep only the previous display label (w:original); the original numbering semantics cannot be reconstructed and stay preserved read-only')
    }
    return apply(numbering.map(node => ({ start: node.startIndex!, end: node.endIndex!, value: '' })))
  }
  // 4. Bounded property snapshots (run/paragraph/table/row/cell/section).
  const constructs = nodes.filter(node => REVISION_CONSTRUCTS[name(node)] && attribute(node, 'id') === sourceId)
  if (constructs.length) {
    if (nodes.some(node => ['w:ins', 'w:del'].includes(name(node)) && attribute(node, 'id') === sourceId) ||
        new Set(constructs.map(name)).size !== 1) throw new Error('Conflicting Word revision kinds')
    // A `w:pPrChange` backing a proven compound numbering history resolves
    // through it (atomically with the `w:numberingChange` marker).
    if (constructs.length === 1 && name(constructs[0]) === 'w:pPrChange') {
      const compound = numberingCompoundForChange(constructs[0])
      if (compound) return apply(compoundNumberingEdits(documentXml, compound, action))
    }
    const declaration = REVISION_CONSTRUCTS[name(constructs[0])]
    if (!SNAPSHOT_PROPERTY_KINDS.includes(declaration.kind) || !declaration.parent) {
      throw new Error('This recognized Word revision is preserved read-only')
    }
    const parents = new Set<XmlNode>()
    const changes = constructs.map(node => {
      const snapshot = propertyRevisionSnapshot(node, declaration.parent!)
      const parent = node.parent as XmlNode
      if (!snapshot || parents.has(parent)) throw new Error('Ambiguous Word property revision snapshot')
      parents.add(parent)
      return action === 'accept' ? { start: node.startIndex!, end: node.endIndex!, value: '' } :
        { start: parent.startIndex!, end: parent.endIndex!, value: raw(documentXml, snapshot) }
    })
    return apply(changes)
  }
  // 5. Run-level insertions/deletions.
  const elements = revisionElements(documentXml, sourceId)
  if (!elements.length) throw new Error('Word revision not found')
  if (elements.some(({ node }) => node.parent && ['w:trPr', 'w:rPr', 'w:pPr'].includes(name(node.parent as XmlNode)))) {
    throw new Error('Structural insertion/deletion is preserved read-only')
  }
  if (new Set(elements.map(entry => entry.kind)).size !== 1) throw new Error('Conflicting Word revision kinds')
  const kind = elements[0].kind
  const edits: Array<{ start: number; end: number; value: string }> = []
  for (const { node } of elements) {
    const nodeRaw = raw(documentXml, node)
    const nodeName = (node as { name?: string }).name
    const openEnd = nodeRaw.indexOf('>')
    if (nodeName && openEnd === nodeRaw.length - 1 && /\/\s*>$/.test(nodeRaw) && children(node).length === 0) {
      // Empty pending records still own explicit decisions. Either direction
      // removes only that record, including after a nested wrapper is unwrapped.
      edits.push({ start: node.startIndex!, end: node.endIndex!, value: '' })
      continue
    }
    if (!nodeName || openEnd === -1 || !nodeRaw.endsWith(`</${nodeName}>`)) throw new Error('Word revision range unavailable')
    let replacement: string
    if (kind === 'insert') {
      replacement = action === 'accept' ? nodeRaw.slice(openEnd + 1, -`</${nodeName}>`.length) : ''
    } else {
      replacement = action === 'accept' ? '' : restoredDeletionXml(documentXml, node)
    }
    edits.push({ start: node.startIndex!, end: node.endIndex!, value: replacement })
  }
  return apply(edits)
}

// ─── Tracked-change authoring ───

export interface WordRevisionDraft {
  sourceId: string
  author?: string | null
  date?: string | null
}

/**
 * Lowest available decimal `w:id` for a new tracked change, never reusing any
 * identity captured on `w:ins`/`w:del` elements anywhere in the body (nested
 * or top-level), so authored revisions never collide with preserved markup.
 */
export function nextRevisionSourceId(documentXml: string): string {
  const { blocks, sectionRoots } = documentBlocks(documentXml)
  const used = new Set<string>()
  for (const block of [...blocks, ...sectionRoots]) {
    for (const node of descendants(block)) {
      if (!['w:ins', 'w:del'].includes(name(node)) && !REVISION_CONSTRUCTS[name(node)]) continue
      const id = attribute(node, 'id')
      if (id && /^\d{1,10}$/.test(id)) used.add(id)
    }
  }
  for (let candidate = 0; candidate <= 2147483647; candidate++) {
    if (!used.has(String(candidate))) return String(candidate)
  }
  throw new Error('Word revision identity budget exceeded')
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

/**
 * Insert tracked text at an arbitrary provable offset (native `w:ins`
 * semantics), not only at paragraph end. The offset may address any plain
 * paragraph, including a table-hosted one where provable; the insertion run
 * is spliced at the exact character boundary and runs split there keep their
 * `w:rPr`. Comment markers and other zero-width constructs at the boundary
 * are preserved verbatim. Surrogate-splitting or out-of-range offsets refuse.
 */
export function insertTrackedText(
  documentXml: string, blockIndex: number, offset: number, inserted: string, draft: WordRevisionDraft
): string {
  if (!inserted || !isWordCommentText(inserted)) throw new Error('Invalid tracked insertion text')
  const { blocks, prefix } = documentBlocks(documentXml)
  if (!Number.isInteger(blockIndex) || blockIndex < 0 || blockIndex >= blocks.length) {
    throw new Error('Word revision target block unavailable')
  }
  const block = blocks[blockIndex]
  assertTextBoundary(blockText(block), offset)
  const target = paragraphAtOffset(block, offset)
  const p = prefix ? prefix + ':' : ''
  const run = `<${p}ins${revisionAttributes(prefix, draft)}>` +
    `<${p}r><${p}t xml:space="preserve">${escapeXml(inserted)}</${p}t></${p}r></${p}ins>`
  const inner = rebuildParagraphRuns(target.node, documentXml, prefix, [{ offset: target.offset, xml: run }])
  return replaceElementContent(documentXml, target.node, inner)
}

/**
 * Mark a source-bound, possibly multi-block range as one tracked deletion.
 * Boundary paragraphs are partially wrapped (run split keeps `w:rPr`);
 * intermediate blocks are wrapped whole and must be plain paragraphs —
 * tracked deletion across a table or nested container is a different OOXML
 * construct and refuses rather than flattening. A range whose boundary
 * offset addresses a container resolves to the single owning paragraph, but
 * a boundary spanning two paragraphs inside one block refuses (run-level
 * `w:del` cannot cross a paragraph edge). Overlapping comment markers inside
 * the deleted text refuse instead of being rewritten.
 */
export function markTrackedDeletionRange(
  documentXml: string, target: WordCommentRangeTarget, draft: WordRevisionDraft
): string {
  const { blocks, prefix } = documentBlocks(documentXml)
  if (!Number.isInteger(target.startBlockIndex) || !Number.isInteger(target.endBlockIndex) ||
      target.startBlockIndex < 0 || target.endBlockIndex < target.startBlockIndex ||
      target.endBlockIndex >= blocks.length) {
    throw new Error('Word revision target block unavailable')
  }
  assertTextBoundary(blockText(blocks[target.startBlockIndex]), target.start)
  assertTextBoundary(blockText(blocks[target.endBlockIndex]), target.end)
  const p = prefix ? prefix + ':' : ''
  const wrap = (chunk: string, rPr: string) =>
    `<${p}del${revisionAttributes(prefix, draft)}><${p}r>${rPr}<${p}delText xml:space="preserve">${escapeXml(chunk)}</${p}delText></${p}r></${p}del>`
  const edits: Array<{ node: XmlNode; inner: string }> = []
  for (let index = target.startBlockIndex; index <= target.endBlockIndex; index++) {
    const block = blocks[index]
    const isStart = index === target.startBlockIndex
    const isEnd = index === target.endBlockIndex
    if (!isStart && !isEnd) {
      if (name(block) !== 'w:p') {
        throw new Error('Word tracked deletion across non-paragraph blocks is preserved read-only')
      }
      const length = blockText(block).length
      if (!length) continue
      edits.push({ node: block, inner: rebuildParagraphRuns(block, documentXml, prefix, [], { start: 0, end: length, wrap }) })
      continue
    }
    const start = isStart ? target.start : 0
    const end = isEnd ? target.end : blockText(block).length
    if (end <= start) continue
    const startTarget = paragraphAtOffset(block, start)
    const endTarget = paragraphAtOffset(block, end)
    if (startTarget.node !== endTarget.node) {
      throw new Error('Word tracked deletion inside one block may not cross paragraphs')
    }
    edits.push({
      node: startTarget.node,
      inner: rebuildParagraphRuns(startTarget.node, documentXml, prefix, [],
        { start: startTarget.offset, end: endTarget.offset, wrap })
    })
  }
  if (!edits.length) throw new Error('Word tracked deletion range is empty')
  let next = documentXml
  for (const edit of edits.sort((a, b) => (b.node.startIndex ?? 0) - (a.node.startIndex ?? 0))) {
    next = replaceElementContent(next, edit.node, edit.inner)
  }
  return next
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

const COMMENTS_EXTENDED_REL_TYPES = [
  'http://schemas.microsoft.com/office/2011/relationships/commentsExtended',
  'http://schemas.openxmlformats.org/officeDocument/2006/relationships/commentsExtended',
  'http://purl.oclc.org/ooxml/officeDocument/relationships/commentsExtended'
]

/**
 * Resolve the modern-comments extension part through the document
 * relationship, never a conventional name. Same fail-closed rules as
 * `resolveCommentsPartName`: ambiguous, external, unsafe or dangling
 * relationships refuse.
 */
export function resolveCommentsExtendedPartName(parts: readonly OoxmlZipPart[]): string | null {
  const relations = parts.find(part => part.name === 'word/_rels/document.xml.rels')
  if (!relations) return null
  const parsed = parseXml(relations.data.toString('utf8'))
  const roots = parsed.children.filter(node => node.type === 'tag')
  if (roots.length !== 1) throw new Error('Invalid Word relationship part')
  const matches = children(roots[0]).filter(node =>
    'attribs' in node && COMMENTS_EXTENDED_REL_TYPES.includes(node.attribs.Type))
  if (matches.length > 1) throw new Error('Ambiguous Word commentsExtended relationships')
  if (!matches.length) return null
  const relationship = matches[0]
  if (!('attribs' in relationship) || relationship.attribs.TargetMode === 'External') {
    throw new Error('External Word commentsExtended parts are not editable')
  }
  const target = relationship.attribs.Target
  if (!target || hasUnsafeTargetChars(target)) throw new Error('Unsafe Word commentsExtended target')
  const normalized = posix.normalize(target.startsWith('/') ? target.slice(1) : posix.join('word', target))
  if (normalized === '..' || normalized.startsWith('../') || !parts.some(part => part.name === normalized)) {
    throw new Error('Word commentsExtended relationship target missing')
  }
  return normalized
}

/**
 * The captured `w14:paraId` a classic comment can use as a reply parent, or
 * whether one is safely allocatable. A first body paragraph carrying a valid,
 * unambiguous paragraph identity is reused as-is; otherwise exactly one body
 * paragraph (a single-paragraph classic comment) makes an allocation safe —
 * any richer body refuses rather than guessing which paragraph is the
 * comment's identity.
 */
export function classicCommentParaId(
  commentsXml: string, sourceId: string
): { paraId: string | null; allocatable: boolean } {
  const part = commentPart(commentsXml)
  const comment = part.comments.find(node => attribute(node, 'id') === sourceId)
  if (!comment) throw new Error('Word comment definition not found')
  const paraIdOf = (node: XmlNode): string | undefined => {
    const first = children(node).find(child => name(child) === 'w:p')
    return first ? extensionAttribute(first, 'paraId', PARA_ID_NS) : undefined
  }
  const paraId = paraIdOf(comment)
  if (paraId !== undefined) {
    if (!isWordCommentParaId(paraId)) return { paraId: null, allocatable: false }
    if (part.comments.some(other => other !== comment && paraIdOf(other)?.toUpperCase() === paraId.toUpperCase())) {
      return { paraId: null, allocatable: false }
    }
    return { paraId, allocatable: false }
  }
  const paragraphs = children(comment).filter(node => name(node) === 'w:p')
  return { paraId: null, allocatable: paragraphs.length === 1 }
}

/**
 * Migrate a single-paragraph classic comment onto a deterministically
 * allocated `w14:paraId`, byte-precisely: only the paragraph's opening tag
 * gains the identity attribute (plus the namespace declaration when the part
 * does not already bind one). Idempotent for an already-migrated comment;
 * any ambiguity or richer body refuses.
 */
export function bootstrapWordCommentParaId(commentsXml: string, sourceId: string, paraId: string): string {
  if (!isWordCommentParaId(paraId)) throw new Error('Invalid Word comment paragraph identity')
  const part = commentPart(commentsXml)
  const comment = part.comments.find(node => attribute(node, 'id') === sourceId)
  if (!comment) throw new Error('Word comment definition not found')
  const paragraphs = children(comment).filter(node => name(node) === 'w:p')
  if (paragraphs.length !== 1) {
    throw new Error('Word comment paragraph identity migration requires a single-paragraph classic comment')
  }
  const paragraph = paragraphs[0]
  const existing = extensionAttribute(paragraph, 'paraId', PARA_ID_NS)
  if (existing !== undefined) {
    if (existing === paraId) return commentsXml
    throw new Error('Word comment paragraph identity is already captured')
  }
  const paraIdOf = (node: XmlNode): string | undefined => {
    const first = children(node).find(child => name(child) === 'w:p')
    return first ? extensionAttribute(first, 'paraId', PARA_ID_NS) : undefined
  }
  if (part.comments.some(other => paraIdOf(other)?.toUpperCase() === paraId.toUpperCase())) {
    throw new Error('Word comment paragraph identity already exists')
  }
  const original = raw(commentsXml, paragraph)
  const opening = original.match(/^<(?:[^"'<>]|"[^"]*"|'[^']*')*>/)?.[0]
  if (!opening || opening.endsWith('/>')) throw new Error('Word comment paragraph wrapper unavailable')
  const w14 = declaredPrefix(part.root, PARA_ID_NS)
  const declaration = w14 ? '' : ` xmlns:w14="${escapeXml(PARA_ID_NS_URI)}"`
  const injected = opening.slice(0, -1) + ` ${w14 ?? 'w14'}:paraId="${paraId}"${declaration}>`
  return commentsXml.slice(0, paragraph.startIndex!) + injected +
    original.slice(opening.length) + commentsXml.slice(paragraph.endIndex! + 1)
}

/** The minimal modern-comments extension part created for a classic thread migration. */
export function createCommentsExtendedPart(): string {
  return `<w15:commentsEx xmlns:w15="${escapeXml(Array.from(COMMENTS_EXTENDED_NS)[0])}"/>`
}

/**
 * Append the root thread entry for a bootstrapped classic comment to an
 * existing `commentsExtended` payload, byte-precisely. Idempotent when the
 * entry already exists; an unreadable part refuses.
 */
export function ensureWordCommentThreadEntry(commentsExtendedXml: string, paraId: string): string {
  if (!isWordCommentParaId(paraId)) throw new Error('Invalid Word comment paragraph identity')
  const threads = parseCommentsExtended(commentsExtendedXml)
  if (threads === null) throw new Error('Invalid Word commentsExtended part')
  if (threads.has(paraId)) return commentsExtendedXml
  const root = parseXml(commentsExtendedXml).children.find(node => node.type === 'tag')!
  const w15 = declaredPrefix(root, COMMENTS_EXTENDED_NS)
  if (!w15) throw new Error('Word commentsExtended part lacks its namespace prefix')
  return replaceElementContent(commentsExtendedXml, root,
    children(root).map(node => raw(commentsExtendedXml, node)).join('') +
    `<${w15}:commentEx ${w15}:paraId="${paraId}"/>`)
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

/**
 * Publish a brand-new `commentsExtended` part with collision-checked
 * relationship and content-type entries (classic-thread migration). Refuses
 * when a commentsExtended relationship already exists; existing parts are
 * never modified or removed.
 */
export function publishCommentsExtendedPart(parts: OoxmlZipPart[], extendedXml: string, relationshipNamespace: string): string {
  if (resolveCommentsExtendedPartName(parts) !== null) throw new Error('Word commentsExtended part already exists')
  const types = parts.find(part => part.name === '[Content_Types].xml')
  if (!types) throw new Error('Word commentsExtended publication requires package content types')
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
  let filename = 'word/commentsExtended.xml'
  let id = 'lexicon-comments-extended'
  let counter = 0
  while (parts.some(part => part.name === filename) || ids.has(id)) {
    if (++counter > 10000) throw new Error('Word commentsExtended identifier budget exceeded')
    filename = `word/lexicon-commentsExtended-${counter}.xml`
    id = `lexicon-comments-extended-${counter}`
  }
  parts.push({ name: filename, data: Buffer.from(extendedXml) })
  const relXml = relations.data.toString('utf8')
  relations.data = Buffer.from(appendInto(relXml, relRoot,
    `<${relPrefix}Relationship Id="${id}" Type="${escapeXml(relationshipNamespace)}/commentsExtended" Target="${escapeXml(filename.slice(5))}"/>`))
  const typesXml = types.data.toString('utf8')
  types.data = Buffer.from(appendInto(typesXml, typeRoot,
    `<${typePrefix}Override PartName="/${filename}" ContentType="application/vnd.ms-word.commentsExtended+xml"/>`))
  return filename
}

/** Number of top-level body blocks (the trusted block-list length). */
export function wordDocumentBlockCount(documentXml: string): number {
  return documentBlocks(documentXml).blocks.length
}
