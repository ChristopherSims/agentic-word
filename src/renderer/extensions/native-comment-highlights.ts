/**
 * Native Word comment highlights: derived ProseMirror decorations for
 * source-bound `wordAnnotations` comment anchors.
 *
 * These are decorations plus one read-only node view — never marks — so the
 * document model is never mutated for display, and serialized HTML/JSON,
 * undo history and PDF/print output stay bit-identical whether or not
 * comments are shown.
 *
 * `wordPreservedBlock` atoms carry exact label prefixes of their source `w:t`
 * text (import contract). The `WordPreservedBlockWithComments` node view
 * (registered in place of the plain node, same schema name and renderHTML)
 * renders the captured label split into exact highlighted spans for the
 * projected label offsets — no fake ProseMirror text positions inside the
 * atom are ever claimed. Navigation uses a NodeSelection on the atom plus
 * scrollIntoView on the highlighted span.
 *
 * Update cost: the full projection (target index + offset mapping) runs only
 * when the document or the catalog reference changes. Hover styling is pure
 * CSS plus DOM callbacks; active/restyle changes dispatch a metadata-only
 * transaction that rebuilds decorations from the cached ranges without
 * re-walking the document. Node views re-render through a small emitter and
 * skip DOM writes when their rendered signature is unchanged.
 */
import { Extension } from '@tiptap/core'
import { Plugin, PluginKey, NodeSelection, type EditorState, type Transaction } from '@tiptap/pm/state'
import { Decoration, DecorationSet, type NodeView } from '@tiptap/pm/view'
import type { Node as PMNode } from '@tiptap/pm/model'
import {
  projectNativeComments,
  readNativeAnnotations,
  type NativeCommentOmission,
  type NativeCommentProjection,
  type NativeCommentRange
} from '../utils/native-comment-projection'
import { WordPreservedBlock } from '../../shared/word-fidelity'
import type { WordAnnotations, WordComment } from '../../shared/ooxml-annotations'

export const nativeCommentHighlightKey = new PluginKey<NativeCommentHighlightState>('nativeCommentHighlights')

/** UI overlay state that restyles decorations without re-projecting. */
export interface NativeCommentUiState {
  /** Comment whose card/highlight is currently selected (active). */
  activeId: string | null
  /** Resolved comments stay visible (dimmed) unless this is false. */
  showResolved: boolean
}

export interface NativeCommentHighlightState {
  ui: NativeCommentUiState
  /** Catalog reference this projection was built from (identity-compared). */
  catalog: WordAnnotations | null
  comments: WordComment[]
  ranges: NativeCommentRange[]
  omitted: NativeCommentOmission[]
  decorations: DecorationSet
}

const DEFAULT_UI: NativeCommentUiState = { activeId: null, showResolved: true }

// ─── Node-view redraw emitter ────────────────────────────────────────────────
// Preserved-block node views re-render their label spans when the projection
// or UI state changes. Listeners are per-node-view; signatures skip redundant
// DOM writes, so a keystroke costs one cheap comparison per preserved block.

const nodeViewListeners = new Set<() => void>()

/** Subscribe a node view to projection/UI changes; returns an unsubscribe. */
export function onNativeCommentProjectionChange(listener: () => void): () => void {
  nodeViewListeners.add(listener)
  return () => { nodeViewListeners.delete(listener) }
}

function notifyNodeViews(): void {
  if (nodeViewListeners.size === 0) return
  for (const listener of [...nodeViewListeners]) listener()
}

// ─── Decoration building ─────────────────────────────────────────────────────

function highlightAttrs(range: NativeCommentRange, ui: NativeCommentUiState, comment: WordComment | undefined): Record<string, string> {
  const classes = [
    'native-comment-highlight',
    range.status === 'resolved' ? 'is-resolved' : '',
    ui.activeId === range.commentId ? 'is-active' : '',
    comment && comment.editableBody === false ? 'is-read-only' : ''
  ].filter(Boolean).join(' ')
  return {
    'class': classes,
    'data-native-comment-id': range.commentId,
    'data-testid': 'native-comment-highlight',
    'data-comment-status': range.status,
    tabindex: '0',
    role: 'button',
    'aria-label': `Native comment ${range.commentId}${range.status === 'resolved' ? ' (resolved)' : ''}`
  }
}

export function buildDecorations(
  doc: PMNode,
  projection: NativeCommentProjection,
  comments: WordComment[],
  ui: NativeCommentUiState
): DecorationSet {
  const byId = new Map(comments.map((comment) => [comment.id, comment]))
  const decorations: Decoration[] = []
  const preservedHosts = new Set<number>()
  for (const range of projection.ranges) {
    const comment = byId.get(range.commentId)
    if (!ui.showResolved && range.status === 'resolved') continue
    if (range.kind === 'preserved') {
      // The atom's partial highlight lives in its node view; the decoration
      // only marks the host node (one per block) so the view can find it.
      if (preservedHosts.has(range.from)) continue
      preservedHosts.add(range.from)
      decorations.push(Decoration.node(range.from, range.to, {
        'class': 'native-comment-host',
        'data-native-comment-host': 'true'
      }))
      continue
    }
    if (range.point) {
      // Zero-width point comment: a widget marker at the anchor position.
      const attrs = highlightAttrs(range, ui, comment)
      decorations.push(Decoration.widget(range.from, () => {
        const marker = document.createElement('span')
        for (const [key, value] of Object.entries(attrs)) marker.setAttribute(key, value)
        marker.classList.add('is-point')
        return marker
      }, {
        key: `native-comment-point:${range.commentId}:${range.from}`,
        side: 0,
        ignoreSelection: true
      }))
    } else {
      decorations.push(Decoration.inline(range.from, range.to, highlightAttrs(range, ui, comment)))
    }
  }
  return DecorationSet.create(doc, decorations)
}

function project(doc: PMNode, ui: NativeCommentUiState): NativeCommentHighlightState {
  const catalog = readNativeAnnotations(doc)
  const comments = catalog?.comments ?? []
  const projection = projectNativeComments(doc, catalog)
  return {
    ui,
    catalog,
    comments,
    ranges: projection.ranges,
    omitted: projection.omitted,
    decorations: buildDecorations(doc, projection, comments, ui)
  }
}

// ─── Extension ───────────────────────────────────────────────────────────────

export const NativeCommentHighlights = Extension.create<{
  onHover: ((commentId: string | null, target: HTMLElement | null) => void) | null
  onFocus: ((commentId: string | null, target: HTMLElement | null) => void) | null
  onActivate: ((commentId: string) => void) | null
}>({
  name: 'nativeCommentHighlights',

  addOptions() {
    return {
      /** DOM-level hover signal (no transaction, no IPC); styled via CSS :hover. */
      onHover: null,
      /** Keyboard focus signal for accessible bubbles. */
      onFocus: null,
      /** Click/Enter on a highlight: selects the comment as active. */
      onActivate: null
    }
  },

  addProseMirrorPlugins() {
    const extension = this
    return [
      new Plugin<NativeCommentHighlightState>({
        key: nativeCommentHighlightKey,
        state: {
          init: (_config, state) => project(state.doc, DEFAULT_UI),
          apply: (tr, value, _oldState, newState) => {
            const meta = tr.getMeta(nativeCommentHighlightKey) as Partial<NativeCommentUiState> | undefined
            const nextUi: NativeCommentUiState = meta
              ? {
                  activeId: meta.activeId !== undefined ? meta.activeId : value.ui.activeId,
                  showResolved: meta.showResolved !== undefined ? meta.showResolved : value.ui.showResolved
                }
              : value.ui
            const catalog = readNativeAnnotations(newState.doc)
            const uiChanged = nextUi !== value.ui &&
              (nextUi.activeId !== value.ui.activeId || nextUi.showResolved !== value.ui.showResolved)
            let next: NativeCommentHighlightState
            if (!tr.docChanged && catalog === value.catalog) {
              if (!uiChanged) return value
              // Metadata-only restyle: rebuild decorations from the cached
              // projection without re-indexing the document.
              next = {
                ...value,
                ui: nextUi,
                decorations: buildDecorations(newState.doc, { ranges: value.ranges, omitted: value.omitted }, value.comments, nextUi)
              }
            } else {
              // Document or catalog changed: full reprojection (block-indexed,
              // per-anchor offset mapping; never a whole-model serialization).
              next = project(newState.doc, nextUi)
            }
            return next
          }
        },
        view: () => ({
          update: (view, previousState) => {
            // Node views read editor.state. Notify only after the view owns
            // the new state, never from state.apply while it is still old.
            if (nativeCommentHighlightKey.getState(view.state) !== nativeCommentHighlightKey.getState(previousState)) {
              notifyNodeViews()
            }
          }
        }),
        props: {
          decorations: (state: EditorState) => nativeCommentHighlightKey.getState(state)?.decorations,
          handleDOMEvents: {
            mouseover: (_view, event) => {
              const target = (event.target as HTMLElement | null)?.closest?.('[data-native-comment-id]') as HTMLElement | null
              extension.options.onHover?.(target?.getAttribute('data-native-comment-id') ?? null, target)
              return false
            },
            mouseout: (_view, event) => {
              const from = (event.target as HTMLElement | null)?.closest?.('[data-native-comment-id]')
              const to = (event.relatedTarget as HTMLElement | null)?.closest?.('[data-native-comment-id]')
              if (from && from !== to) extension.options.onHover?.(null, null)
              return false
            },
            // focusin/focusout bubble (focus/blur do not), so the delegated
            // ProseMirror handlers can observe keyboard focus on highlights.
            focusin: (_view, event) => {
              const target = (event.target as HTMLElement | null)?.closest?.('[data-native-comment-id]') as HTMLElement | null
              if (target) extension.options.onFocus?.(target.getAttribute('data-native-comment-id'), target)
              return false
            },
            focusout: (_view, event) => {
              const target = (event.target as HTMLElement | null)?.closest?.('[data-native-comment-id]')
              if (target) extension.options.onFocus?.(null, null)
              return false
            },
            click: (_view, event) => {
              const target = (event.target as HTMLElement | null)?.closest?.('[data-native-comment-id]')
              const commentId = target?.getAttribute('data-native-comment-id')
              if (commentId) extension.options.onActivate?.(commentId)
              return false
            },
            keydown: (_view, event) => {
              if (event.key !== 'Enter' && event.key !== ' ') return false
              const target = (event.target as HTMLElement | null)?.closest?.('[data-native-comment-id]')
              const commentId = target?.getAttribute('data-native-comment-id')
              if (commentId) {
                event.preventDefault()
                extension.options.onActivate?.(commentId)
              }
              return false
            }
          }
        }
      })
    ]
  }
})

// ─── Preserved block node view (exact label-prefix highlights) ───────────────

/**
 * Renders a `wordPreservedBlock` atom: the captured source label, with the
 * projected comment ranges drawn as exact highlighted spans over the label
 * prefix. Read-only (contenteditable false, mutations ignored); the node's
 * schema, attributes and serialized HTML are the unchanged shared ones.
 */
class PreservedBlockCommentNodeView implements NodeView {
  dom: HTMLElement
  private node: PMNode
  private editor: import('@tiptap/core').Editor
  private unsubscribe: () => void
  private lastSignature = ''

  constructor(node: PMNode, editor: import('@tiptap/core').Editor) {
    this.node = node
    this.editor = editor
    this.dom = document.createElement('div')
    this.dom.setAttribute('data-word-preserved', 'true')
    this.dom.setAttribute('contenteditable', 'false')
    if (node.attrs.wordBlock !== null && node.attrs.wordBlock !== undefined) {
      this.dom.setAttribute('data-word-block', String(node.attrs.wordBlock))
    }
    if (typeof node.attrs.checksum === 'string') this.dom.setAttribute('checksum', node.attrs.checksum)
    this.render()
    this.unsubscribe = onNativeCommentProjectionChange(() => this.render())
  }

  private render(): void {
    const label = typeof this.node.attrs.label === 'string' && this.node.attrs.label
      ? this.node.attrs.label
      : 'Preserved Word object'
    const state = nativeCommentHighlightKey.getState(this.editor.state)
    // Match ranges by node identity position: the projection stored the atom
    // node position; find it fresh by blockId to survive re-renders.
    const blockId = this.node.attrs.blockId
    const ranges: NativeCommentRange[] = []
    // Cheap gate: no preserved ranges at all means no document walk (typing
    // hot path notifies on every doc-changing transaction).
    if (state && blockId && state.ranges.some((range) => range.kind === 'preserved')) {
      this.editor.state.doc.descendants((candidate, pos) => {
        if (candidate.type.name === 'wordPreservedBlock' && candidate.attrs?.blockId === blockId) {
          for (const range of state.ranges) {
            if (range.kind === 'preserved' && range.from === pos) ranges.push(range)
          }
          return false
        }
        return true
      })
    }
    const ui = state?.ui ?? DEFAULT_UI
    const commentsById = new Map((state?.comments ?? []).map((comment) => [comment.id, comment]))
    const visible = ranges.filter((range) => ui.showResolved || range.status !== 'resolved')
    const signature = JSON.stringify([label, visible, ui.activeId])
    if (signature === this.lastSignature) return
    this.lastSignature = signature

    this.dom.textContent = ''
    if (visible.length === 0) {
      this.dom.appendChild(document.createTextNode(label))
      return
    }
    // Segment the label at every range endpoint; each segment carries every
    // comment covering it (overlaps nest as data, not as nested PM marks).
    const boundaries = new Set<number>([0, label.length])
    for (const range of visible) {
      if (range.point) {
        boundaries.add(range.labelStart!)
      } else {
        boundaries.add(range.labelStart!)
        boundaries.add(range.labelEnd!)
      }
    }
    const points = [...boundaries].sort((a, b) => a - b)
    const pointMarkers = new Map<number, NativeCommentRange[]>()
    for (const range of visible.filter((entry) => entry.point)) {
      const list = pointMarkers.get(range.labelStart!) ?? []
      list.push(range)
      pointMarkers.set(range.labelStart!, list)
    }
    const appendPointMarkers = (offset: number) => {
      for (const marker of pointMarkers.get(offset) ?? []) {
        const span = document.createElement('span')
        const comment = commentsById.get(marker.commentId)
        for (const [key, value] of Object.entries(highlightAttrs(marker, ui, comment))) span.setAttribute(key, value)
        span.classList.add('is-point')
        this.dom.appendChild(span)
      }
    }
    for (let index = 0; index < points.length; index++) {
      appendPointMarkers(points[index])
      const start = points[index]
      const end = points[index + 1]
      if (end === undefined || end === start) continue
      const covering = visible.filter((range) => !range.point && range.labelStart! <= start && range.labelEnd! >= end)
      const text = document.createTextNode(label.slice(start, end))
      if (covering.length === 0) {
        this.dom.appendChild(text)
      } else {
        // Nest one span per covering comment (outermost = first range).
        let container: HTMLElement | null = null
        for (const range of covering) {
          const span = document.createElement('span')
          const comment = commentsById.get(range.commentId)
          for (const [key, value] of Object.entries(highlightAttrs(range, ui, comment))) span.setAttribute(key, value)
          span.setAttribute('data-label-start', String(Math.max(range.labelStart!, start)))
          span.setAttribute('data-label-end', String(Math.min(range.labelEnd!, end)))
          if (container) container.appendChild(span)
          else this.dom.appendChild(span)
          container = span
        }
        container!.appendChild(text)
      }
    }
    appendPointMarkers(label.length)
  }

  update(node: PMNode): boolean {
    if (node.type !== this.node.type) return false
    this.node = node
    this.lastSignature = ''
    this.render()
    return true
  }

  ignoreMutation(): boolean { return true }
  stopEvent(): boolean { return false }

  selectNode(): void { this.dom.classList.add('ProseMirror-selectednode') }
  deselectNode(): void { this.dom.classList.remove('ProseMirror-selectednode') }

  destroy(): void { this.unsubscribe() }
}

/**
 * Drop-in replacement for the shared `WordPreservedBlock`: identical schema,
 * attributes, parsing and serialization; only the editor-side rendering gains
 * the derived comment highlights. Registered INSTEAD of the shared node.
 */
export const WordPreservedBlockWithComments = WordPreservedBlock.extend({
  addNodeView() {
    return ({ node, editor }) => new PreservedBlockCommentNodeView(node, editor)
  }
})

// ─── State helpers ───────────────────────────────────────────────────────────

/** Current projection state for the rail/bubbles; null before plugin init. */
export function getNativeCommentHighlightState(state: EditorState): NativeCommentHighlightState | null {
  return nativeCommentHighlightKey.getState(state) ?? null
}

/** PM range covering every anchor of a comment (min from, max to); null if unprojected. */
export function getNativeCommentRange(state: EditorState, commentId: string): { from: number; to: number } | null {
  const projection = nativeCommentHighlightKey.getState(state)
  if (!projection) return null
  let from = Infinity
  let to = -Infinity
  for (const range of projection.ranges) {
    if (range.commentId !== commentId) continue
    if (range.from < from) from = range.from
    if (range.to > to) to = range.to
  }
  return from <= to ? { from, to } : null
}

/** Dispatch the metadata-only restyle transaction for active/visibility changes. */
export function setNativeCommentUi(view: { state: EditorState; dispatch: (tr: Transaction) => void }, ui: Partial<NativeCommentUiState>): void {
  view.dispatch(view.state.tr.setMeta(nativeCommentHighlightKey, ui).setMeta('addToHistory', false))
}

/**
 * Focus a comment's range: a NodeSelection when the anchor lives on a
 * preserved atom (its interior has no PM text positions), a TextSelection
 * otherwise. Scrolls the real highlighted DOM span (or host node) into view.
 * Returns false when the comment has no projected range.
 */
export function selectNativeCommentRange(editor: import('@tiptap/core').Editor, commentId: string): boolean {
  const state = nativeCommentHighlightKey.getState(editor.state)
  if (!state) return false
  const ranges = state.ranges.filter((range) => range.commentId === commentId)
  if (ranges.length === 0) return false
  const from = Math.min(...ranges.map((range) => range.from))
  const to = Math.max(...ranges.map((range) => range.to))
  try {
    if (ranges.some((range) => range.kind === 'preserved')) {
      const node = editor.state.doc.nodeAt(from)
      if (node && to - from === node.nodeSize && node.type.name === 'wordPreservedBlock') {
        editor.chain().focus().command(({ tr, dispatch }) => {
          if (dispatch) tr.setSelection(NodeSelection.create(editor.state.doc, from))
          return true
        }).run()
      } else {
        editor.chain().focus().setTextSelection(from).run()
      }
    } else if (to > from) {
      editor.chain().focus().setTextSelection({ from, to }).run()
    } else {
      editor.chain().focus().setTextSelection(from).run()
    }
    // Scroll the actual highlighted span (or host node) into view.
    const host = editor.view.dom.querySelector(
      `[data-native-comment-id="${commentId}"]`
    ) ?? editor.view.dom.querySelector('[data-native-comment-host="true"]')
    host?.scrollIntoView?.({ block: 'nearest' })
    return true
  } catch {
    return false
  }
}
