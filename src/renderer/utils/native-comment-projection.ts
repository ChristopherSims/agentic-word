/**
 * Native Word comment projection: resolves source-bound `wordAnnotations`
 * comment anchors (blockId + UTF-16 offsets over a block's concatenated `w:t`
 * text) onto ProseMirror coordinates.
 *
 * Three provable target kinds exist in the canonical model:
 *
 * - `text` — an editable textblock (paragraph/heading, including table-cell
 *   paragraphs) whose inline content is pure text. Offsets map per text
 *   segment; absolute PM positions are exact.
 * - `preserved` — a `wordPreservedBlock` atom whose `label` attribute is, by
 *   import contract (src/main/word-fidelity.ts), the exact first 500 UTF-16
 *   code units of the block's concatenated `w:t` source text, or the fixed
 *   fallback string when the source has no visible text. Anchor endpoints
 *   entirely inside the available label prefix are provable label offsets;
 *   the atom's interior has NO ProseMirror text positions, so the projection
 *   yields the node position plus label offsets (rendered by the preserved
 *   block node view, never by fake inner PM positions). The fallback label,
 *   a missing/invalid checksum, or endpoints past the prefix are omitted.
 * - `table` — a top-level `table` node: native anchors address the table's
 *   blockId with w:t-only offsets aggregated across its cell paragraphs in
 *   document order, with NO separators. Aggregation is exact only when every
 *   descendant inline is text; nested tables, atom blocks or non-text inline
 *   content anywhere inside make the aggregate unprovable and it refuses.
 *
 * Fail closed everywhere: unknown block IDs, unprovable content and
 * out-of-range offsets are omitted with a reason, never clamped, relocated
 * or "re-anchored". This module is a read-only display projection; mutation
 * stays with the native review pipeline (`submitNativeMutation`).
 */
import type { Node as PMNode } from '@tiptap/pm/model'
import { isBlockIdentity } from '../../shared/block-identities'
import {
  isWordAnnotations,
  type WordAnnotationAnchor,
  type WordAnnotations,
  type WordComment
} from '../../shared/ooxml-annotations'

/** Import-contract fallback label for preserved blocks without visible text. */
export const PRESERVED_FALLBACK_LABEL = 'Preserved Word object'
/** Import-contract label prefix limit (first 500 UTF-16 code units of w:t). */
export const PRESERVED_LABEL_LIMIT = 500

export type NativeCommentRangeKind = 'text' | 'preserved'

/** One resolved comment anchor. */
export interface NativeCommentRange {
  commentId: string
  status: WordComment['status']
  kind: NativeCommentRangeKind
  /**
   * PM positions: exact text span for `kind: 'text'`; the atom node's own
   * range (`nodePos`, `nodePos + nodeSize`) for `kind: 'preserved'` — usable
   * for a NodeSelection, never for text addressing inside the atom.
   */
  from: number
  to: number
  point: boolean
  /**
   * `kind: 'preserved'` only: exact UTF-16 offsets into the atom's captured
   * `label` prefix (the same coordinates the source anchor uses).
   */
  labelStart?: number
  labelEnd?: number
}

/** An anchor that could not be proven against the current document. */
export interface NativeCommentOmission {
  commentId: string
  anchor: WordAnnotationAnchor
  reason:
    | 'unknown-block'
    | 'non-text-block'
    | 'offset-out-of-range'
    | 'preserved-fallback-label'
    | 'preserved-missing-provenance'
    | 'surrogate-boundary'
    | 'unprovable-table-content'
}

export interface NativeCommentProjection {
  ranges: NativeCommentRange[]
  omitted: NativeCommentOmission[]
}

/** Read the annotation catalog off the doc attrs; null when absent or invalid. */
export function readNativeAnnotations(doc: PMNode): WordAnnotations | null {
  const value = doc?.attrs?.wordAnnotations
  return isWordAnnotations(value) ? value : null
}

/** Identity-stable empty projection shared by every annotation-free document. */
const EMPTY_PROJECTION: NativeCommentProjection = Object.freeze({ ranges: [], omitted: [] }) as NativeCommentProjection

interface TextTarget {
  kind: 'text' | 'table'
  /** Absolute PM position of the target node. */
  pos: number
  /** Absolute PM position + UTF-16 length per text segment, document order. */
  segments: Array<{ pos: number; len: number }>
  textLength: number
}

interface PreservedTarget {
  kind: 'preserved'
  pos: number
  nodeSize: number
  /** Exact captured label prefix; null when unprovable (fallback/empty). */
  label: string | null
  provable: boolean
  omitReason: 'preserved-fallback-label' | 'preserved-missing-provenance'
}

type Target = TextTarget | PreservedTarget

const CHECKSUM = /^sha256:[a-f0-9]{64}$/

/** True when `offset` does not split a UTF-16 surrogate pair in `text`. */
const onUnicodeBoundary = (text: string, offset: number): boolean => {
  if (offset <= 0 || offset >= text.length) return true
  const before = text.charCodeAt(offset - 1)
  const after = text.charCodeAt(offset)
  return !(before >= 0xd800 && before <= 0xdbff && after >= 0xdc00 && after <= 0xdfff)
}

/** Collect absolute text segments of a textblock; null when any inline child is not text. */
function textblockSegments(node: PMNode, pos: number): Array<{ pos: number; len: number }> | null {
  const segments: Array<{ pos: number; len: number }> = []
  let provable = true
  node.forEach((child, offset) => {
    if (!provable) return
    if (child.isText && typeof child.text === 'string') {
      segments.push({ pos: pos + 1 + offset, len: child.text.length })
    } else {
      // Inline atom / hardBreak / preserved payload: source UTF-16 offsets
      // can no longer be proven against PM positions.
      provable = false
    }
  })
  return provable ? segments : null
}

/**
 * Aggregate a top-level table's w:t-only text: every descendant textblock's
 * text segments in document order, no separators. Returns null (unprovable)
 * when the table contains a nested table, an atom block, or any non-text
 * inline content — the source string concatenates all `w:t` descendants, so
 * anything beyond plain cell text cannot be mapped exactly.
 */
function tableSegments(node: PMNode, pos: number): Array<{ pos: number; len: number }> | null {
  const segments: Array<{ pos: number; len: number }> = []
  let provable = true
  node.descendants((child, relPos) => {
    if (!provable) return false
    if (child.type.name === 'table') { provable = false; return false } // nested table
    if (child.isAtom) { provable = false; return false }
    if (child.isTextblock) {
      const inner = textblockSegments(child, pos + 1 + relPos)
      if (!inner) { provable = false; return false }
      segments.push(...inner)
      return false
    }
    return true
  })
  return provable ? segments : null
}

/**
 * Index every provable anchor target by blockId: textblocks, preserved atoms
 * and top-level tables. Nested blocks (table-cell paragraphs, footnote
 * bodies) are included; a table's cell paragraphs keep their own blockId
 * targets even though native table ranges address the table identity.
 */
function indexTargets(doc: PMNode): Map<string, Target> {
  const targets = new Map<string, Target>()
  doc.descendants((node, pos) => {
    const blockId = node.attrs?.blockId
    if (!isBlockIdentity(blockId) || targets.has(blockId)) return true
    if (node.type.name === 'table') {
      const segments = tableSegments(node, pos)
      if (segments) {
        targets.set(blockId, {
          kind: 'table', pos, segments,
          textLength: segments.reduce((total, segment) => total + segment.len, 0)
        })
      }
      // Unprovable tables are simply absent (reported as unknown-block).
      // Cell paragraphs keep their own blockId targets either way, so keep
      // descending: native table ranges address the table identity, but a
      // source may also anchor an individual cell paragraph.
      return true
    }
    if (node.type.name === 'wordPreservedBlock') {
      const label = typeof node.attrs.label === 'string' ? node.attrs.label : ''
      const checksumOk = typeof node.attrs.checksum === 'string' && CHECKSUM.test(node.attrs.checksum) &&
        Number.isInteger(node.attrs.wordBlock)
      const usable = label.length > 0 && label !== PRESERVED_FALLBACK_LABEL
      targets.set(blockId, {
        kind: 'preserved', pos, nodeSize: node.nodeSize,
        label: usable ? label : null,
        provable: checksumOk && usable,
        omitReason: !checksumOk ? 'preserved-missing-provenance' : 'preserved-fallback-label'
      })
      return false
    }
    if (node.isTextblock) {
      const segments = textblockSegments(node, pos)
      if (segments) {
        targets.set(blockId, {
          kind: 'text', pos, segments,
          textLength: segments.reduce((total, segment) => total + segment.len, 0)
        })
      } else {
        targets.set(blockId, {
          kind: 'text', pos, segments: [], textLength: -1 // marker: non-text block
        })
      }
      return true
    }
    return true
  })
  return targets
}

/** Map a UTF-16 text offset inside a target to an absolute PM position. */
function offsetToPos(target: TextTarget, offset: number): number | null {
  if (offset < 0 || offset > target.textLength) return null
  const segments = target.segments
  if (segments.length === 0) return offset === 0 ? target.pos + 1 : null
  let cursor = 0
  for (const segment of segments) {
    // An offset exactly at a segment end maps there (w:t order: the end of
    // the earlier segment precedes the start of the next one).
    if (offset <= cursor + segment.len) return segment.pos + (offset - cursor)
    cursor += segment.len
  }
  const last = segments[segments.length - 1]
  return last.pos + last.len
}

/**
 * Project native comment anchors to PM ranges. Pure and allocation-light: a
 * document without a catalog (or without comments) returns the shared empty
 * projection, so hot paths pay only the attr lookup.
 */
export function projectNativeComments(doc: PMNode, annotations?: WordAnnotations | null): NativeCommentProjection {
  const catalog = annotations === undefined ? readNativeAnnotations(doc) : annotations
  if (!catalog || catalog.comments.length === 0) return EMPTY_PROJECTION
  const targets = indexTargets(doc)
  const ranges: NativeCommentRange[] = []
  const omitted: NativeCommentOmission[] = []
  for (const comment of catalog.comments) {
    for (const anchor of comment.anchors) {
      const target = targets.get(anchor.blockId)
      if (!target) {
        omitted.push({ commentId: comment.id, anchor, reason: 'unknown-block' })
        continue
      }
      if (target.kind === 'preserved') {
        if (!target.provable || target.label === null) {
          omitted.push({ commentId: comment.id, anchor, reason: target.omitReason })
          continue
        }
        const label = target.label
        if (anchor.start > label.length || anchor.end > label.length) {
          omitted.push({ commentId: comment.id, anchor, reason: 'offset-out-of-range' })
          continue
        }
        if (!onUnicodeBoundary(label, anchor.start) || !onUnicodeBoundary(label, anchor.end)) {
          omitted.push({ commentId: comment.id, anchor, reason: 'surrogate-boundary' })
          continue
        }
        ranges.push({
          commentId: comment.id, status: comment.status, kind: 'preserved',
          from: target.pos, to: target.pos + target.nodeSize,
          point: anchor.start === anchor.end,
          labelStart: anchor.start, labelEnd: anchor.end
        })
        continue
      }
      if (target.textLength < 0) {
        omitted.push({ commentId: comment.id, anchor, reason: 'non-text-block' })
        continue
      }
      const from = offsetToPos(target, anchor.start)
      const to = offsetToPos(target, anchor.end)
      if (from === null || to === null || to < from) {
        omitted.push({ commentId: comment.id, anchor, reason: 'offset-out-of-range' })
        continue
      }
      // Table aggregates and plain textblocks both yield exact PM text spans.
      ranges.push({
        commentId: comment.id, status: comment.status, kind: 'text',
        from, to, point: from === to
      })
    }
  }
  return { ranges, omitted }
}

/**
 * Group comments into display threads. Top-level comments keep document
 * order; replies (captured `paraIdParent` linkage) hang under their parent.
 * Replies whose parent linkage points at a comment that is not present stay
 * top-level so they are never hidden.
 */
export interface NativeCommentThread {
  root: WordComment
  replies: WordComment[]
}

export function groupNativeCommentThreads(comments: WordComment[]): NativeCommentThread[] {
  const byParaId = new Map<string, WordComment>()
  for (const comment of comments) {
    if (comment.thread?.paraId) byParaId.set(comment.thread.paraId, comment)
  }
  const childrenOf = new Map<string, WordComment[]>()
  const roots: WordComment[] = []
  for (const comment of comments) {
    const parentId = comment.thread?.paraIdParent ?? null
    const parent = parentId ? byParaId.get(parentId) : undefined
    if (parent && parent.id !== comment.id) {
      const list = childrenOf.get(parent.id) ?? []
      list.push(comment)
      childrenOf.set(parent.id, list)
    } else {
      roots.push(comment)
    }
  }
  return roots.map((root) => {
    const replies: WordComment[] = []
    // Breadth-first so a reply chain renders in conversation order; cycle-safe
    // because each comment is visited at most once.
    const queue = [...(childrenOf.get(root.id) ?? [])]
    const seen = new Set<string>([root.id])
    while (queue.length) {
      const reply = queue.shift()!
      if (seen.has(reply.id)) continue
      seen.add(reply.id)
      replies.push(reply)
      queue.push(...(childrenOf.get(reply.id) ?? []))
    }
    return { root, replies }
  })
}
