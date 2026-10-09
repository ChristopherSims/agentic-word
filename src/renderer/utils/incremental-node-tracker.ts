import type { Node as PMNode } from '@tiptap/pm/model'
import type { Step } from '@tiptap/pm/transform'
import type { Transaction } from '@tiptap/pm/state'

/**
 * Incremental tracker for derived per-node projections (outline headings,
 * footnote projections) on the typing hot path.
 *
 * The naive approach re-runs `doc.descendants(...)` on every transaction —
 * O(document) per keystroke in large documents. This tracker instead keeps the
 * spans of tracked nodes and, per transaction:
 *
 *   1. Inspects each step's old-document ranges (`step.getMap()` plus the
 *      `pos`/`from`/`to` fields of AttrStep/AddMarkStep/RemoveMarkStep, whose
 *      maps are empty) and the step's inserted slice.
 *   2. If any removed/changed range intersects a tracked span, or the inserted
 *      slice contains a tracked node, the tracker falls back to the
 *      authoritative full rescan of the new document.
 *   3. Otherwise the projection is provably unchanged: no step touched a
 *      tracked node's position, attributes, or content, so the same nodes with
 *      the same attrs and text still exist; only their positions shift, which
 *      `transaction.mapping` answers exactly. Cost: O(steps + tracked nodes)
 *      instead of O(document).
 *
 * Correctness contract: `records(doc)` always returns exactly what a full
 * `doc.descendants` scan with the same `isTarget`/`project` callbacks would
 * produce (same order, same data, same positions). Any doubt in step
 * inspection resolves to a full rescan, never to a guess.
 */
export interface TrackedNode<T> {
  /** Position of the node's start token in the current document. */
  pos: number
  nodeSize: number
  data: T
}

export interface DeltaNodeTracker<T> {
  /**
   * Feed every document-changing transaction dispatched on the owning editor,
   * in dispatch order. Selection-only transactions need not be fed.
   */
  applyTransaction: (tr: Transaction) => void
  /**
   * Projection for `doc`. If `doc` is not the document the tracker last saw
   * (editor recreated, missed transactions, first call), an authoritative full
   * rescan is performed. Returns a stable array reference while the projection
   * is unchanged so callers can use reference equality to skip store updates.
   */
  records: (doc: PMNode) => Array<TrackedNode<T>>
  /** Drops all tracked state. */
  reset: () => void
}

/** Old-document ranges a step touches, including empty-map steps. */
function stepRanges(step: Step): Array<[number, number]> {
  const ranges: Array<[number, number]> = []
  step.getMap().forEach((from, to) => { ranges.push([from, to]) })
  const fields = step as unknown as { pos?: unknown; from?: unknown; to?: unknown }
  if (typeof fields.from === 'number') {
    ranges.push([fields.from, typeof fields.to === 'number' ? fields.to : fields.from])
  } else if (typeof fields.pos === 'number') {
    ranges.push([fields.pos, fields.pos])
  }
  return ranges
}

export function createDeltaNodeTracker<T>(options: {
  isTarget: (node: PMNode) => boolean
  project: (node: PMNode) => T
}): DeltaNodeTracker<T> {
  let doc: PMNode | null = null
  let spans: Array<{ pos: number; nodeSize: number; data: T }> = []
  let cached: Array<TrackedNode<T>> = []
  let stale = true

  /** Authoritative full rescan; matches `doc.descendants` traversal exactly. */
  const rescan = (next: PMNode): void => {
    spans = []
    next.descendants((node, pos) => {
      if (options.isTarget(node)) {
        spans.push({ pos, nodeSize: node.nodeSize, data: options.project(node) })
      }
      // Keep descending into targets, mirroring the callers' plain
      // `descendants` scans so nested targets are observed identically.
      return true
    })
    doc = next
    stale = true
  }

  const sliceContainsTarget = (step: Step): boolean => {
    const slice = (step as unknown as { slice?: { content: PMNode['content']; size: number } }).slice
    if (!slice || slice.size === 0) return false
    let found = false
    slice.content.descendants((node) => {
      if (options.isTarget(node)) found = true
      return !found
    })
    return found
  }

  /** Does [from, to] (old-doc coords) touch the span [pos, pos+nodeSize]? */
  const intersects = (from: number, to: number, pos: number, nodeSize: number): boolean => {
    const end = pos + nodeSize
    if (from === to) {
      // Pure insertion point: only affects the node when strictly inside it.
      return from > pos && from < end
    }
    return from < end && to > pos
  }

  const applyTransaction = (tr: Transaction): void => {
    if (!tr.docChanged) return
    if (doc !== tr.before) {
      // Missed transactions or a different editor — cannot prove anything
      // about the delta, so rescan the new document authoritatively.
      rescan(tr.doc)
      return
    }
    let affected = false
    for (const step of tr.steps) {
      if (sliceContainsTarget(step)) { affected = true; break }
      for (const [from, to] of stepRanges(step)) {
        if (spans.some((span) => intersects(from, to, span.pos, span.nodeSize))) {
          affected = true
          break
        }
      }
      if (affected) break
    }
    if (affected) {
      rescan(tr.doc)
      return
    }
    // No tracked node was touched: the set is unchanged, only positions move.
    spans = spans.map((span) => ({
      pos: tr.mapping.map(span.pos, 1),
      nodeSize: span.nodeSize,
      data: span.data
    }))
    doc = tr.doc
    stale = true
  }

  return {
    applyTransaction,
    records(next) {
      if (next !== doc) rescan(next)
      if (stale) {
        cached = spans.map((span) => ({ pos: span.pos, nodeSize: span.nodeSize, data: span.data }))
        stale = false
      }
      return cached
    },
    reset() {
      doc = null
      spans = []
      cached = []
      stale = true
    }
  }
}
