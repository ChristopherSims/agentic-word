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
const PARA_ID_NS = new Set(['http://schemas.microsoft.com/office/word/2010/wordml'])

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
  return result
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
      const author = attribute(node, 'author') ?? null
      const date = attribute(node, 'date') ?? null
      const initials = attribute(node, 'initials') ?? null
      if (author !== null && !isWordAnnotationAuthor(author)) throw new Error('Invalid Word comment author metadata')
      if (initials !== null && (initials.length > 16 || !hasNoControls(initials))) {
        throw new Error('Invalid Word comment initials metadata')
      }
      if (date !== null && !isWordAnnotationDate(date)) throw new Error('Invalid Word comment date metadata')
      if (body.editable && !isWordCommentText(body.text)) throw new Error('Invalid Word comment body text')
      const thread = threads.get(sourceId) ?? null
      comments.push({
        id: `comment-${sourceId}`,
        sourceId,
        author, initials, date,
        status: thread?.done ? 'resolved' : 'open',
        text: body.editable ? body.text : '',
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

/**
 * Lowest available decimal `w:id` for a new tracked change, never reusing any
 * identity captured on `w:ins`/`w:del` elements anywhere in the body (nested
 * or top-level), so authored revisions never collide with preserved markup.
 */
export function nextRevisionSourceId(documentXml: string): string {
  const { blocks } = documentBlocks(documentXml)
  const used = new Set<string>()
  for (const block of blocks) {
    for (const node of descendants(block)) {
      if (!['w:ins', 'w:del'].includes(name(node))) continue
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
