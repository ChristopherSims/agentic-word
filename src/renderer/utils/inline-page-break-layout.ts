/**
 * Inline manual page break (`inlinePageBreak`) layout helpers.
 *
 * The canonical atom is an attributeless inline atom projected as
 * `<br data-inline-page-break="true">`. These helpers are the pure,
 * DOM-free half of its pagination semantics: they decide WHERE the forced
 * breaks inside a textblock land so the measured editor flow
 * (`editor-pagination.ts`) can plan real page gaps without ever inserting
 * artificial paragraph or break nodes into the canonical document.
 *
 * Semantics (matching Word's `w:br w:type="page"` run):
 *   - content up to the atom stays on the current page; the atom's line is
 *     truncated at the atom;
 *   - content after the atom starts on the next page;
 *   - a leading atom moves the paragraph's whole text to the next page,
 *     leaving the (empty) first line behind;
 *   - a trailing atom forces the FOLLOWING block onto a new page
 *     (`trailingBreak`);
 *   - consecutive atoms each force a page, so `A<br><br>B` produces a blank
 *     page between A and B (each atom sits on its own line).
 */
import type { Node as ProseMirrorNode } from '@tiptap/pm/model'

/** Canonical node name of the inline manual page break atom. */
export const INLINE_PAGE_BREAK_NODE = 'inlinePageBreak'

/** Deterministic HTML marker of the inline manual page break atom. */
export const INLINE_PAGE_BREAK_SELECTOR = 'br[data-inline-page-break="true"]'

/**
 * Absolute editing positions immediately AFTER each inlinePageBreak atom in
 * the textblock at `pos` — the split points where following content starts a
 * new page. A split equal to the block's content end is a trailing break.
 */
export function inlinePageBreakSplits(node: ProseMirrorNode, pos: number): number[] {
  const splits: number[] = []
  node.descendants((child, childPos) => {
    if (child.isInline && child.isAtom && child.type.name === INLINE_PAGE_BREAK_NODE) {
      // `descendants` positions are content-relative: the absolute atom
      // position is pos + 1 + childPos; the split lands right after it.
      splits.push(pos + 1 + childPos + child.nodeSize)
    }
    return true
  })
  return splits
}

export interface InlineBreakLineStarts {
  /** Measured line starts plus any forced split points, sorted ascending. */
  lineStarts: number[]
  /** Fragment starts that must paginate with `breakBefore` (positions after an atom). */
  forcedBreaks: ReadonlySet<number>
  /** True when at least one atom is the block's last inline node. */
  trailingBreak: boolean
}

/**
 * Merge forced inline-break split points into a textblock's measured line
 * starts. A split inside the block becomes a fragment boundary whose fragment
 * forces a page break; a split AT the block content end reports
 * `trailingBreak` so the following block starts on a new page instead.
 */
export function mergeInlineBreakLineStarts(
  lineStarts: readonly number[],
  splits: readonly number[],
  end: number
): InlineBreakLineStarts {
  const forcedBreaks = new Set<number>()
  let trailingBreak = false
  const merged = lineStarts.slice()
  for (const split of splits) {
    if (!Number.isInteger(split)) continue
    if (split >= end) { trailingBreak = true; continue }
    forcedBreaks.add(split)
    if (!merged.includes(split)) merged.push(split)
  }
  merged.sort((a, b) => a - b)
  return { lineStarts: merged, forcedBreaks, trailingBreak }
}
