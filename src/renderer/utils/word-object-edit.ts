import type { Editor } from '@tiptap/core'
import type { Node as ProseMirrorNode } from '@tiptap/pm/model'
import { closeHistory } from '@tiptap/pm/history'
import {
  isWordEditableInlineObject, isWordInlineObject, isWordInlineObjectText, isWordObjectEdit,
  isWordObjectEditForBinding, wordInlineObjectLabel, wordObjectEditKind, wordObjectRendered,
  createAuthoredWordObjectBinding, isWordAuthoredObjectSpec,
  type WordAuthoredObjectSpec, type WordInlineObject, type WordObjectEdit
} from '../../shared/ooxml-image'
import { useAppStore } from '../store/app-store'

/**
 * Renderer edits are bounded requests, never authority over package bytes.
 * Authored bindings are placeholders; the main process allocates and verifies
 * real parts and provenance. All operations use editor transactions for undo
 * and journaling. Embedded payloads, fields, revisions and markers stay protected.
 */
export interface WordObjectScope {
  editor: Editor
  doc: ProseMirrorNode
  documentId: string
}

/** One captured inline object/slot with its live document position. */
export interface WordObjectTarget {
  /** Absolute document position of the inline node. */
  pos: number
  /** `blockId` of the paragraph that owns the node, when it carries one. */
  ownerBlockId: string | null
  binding: WordInlineObject
  label: string
  /** True when the binding exposes any bounded edit surface. */
  editable: boolean
  /** Which bounded edit surface the binding exposes, if any. */
  editKind: WordObjectEdit['kind'] | 'equationText' | null
  /** True when the object has a verified deterministic visual rendering. */
  rendered: boolean
  text: string | null
  /** Structural operations are limited to equations, charts and SmartArt. */
  structural: boolean
  edit: WordObjectEdit | null
}

/** Every captured inline object/slot in the document, in document order. */
export function wordObjectTargets(doc: ProseMirrorNode): WordObjectTarget[] {
  const targets: WordObjectTarget[] = []
  doc.descendants((node, pos, parent) => {
    if (node.type.name !== 'wordObject') return true
    const binding = node.attrs?.wordObject
    if (!isWordInlineObject(binding)) return true
    const ownerBlockId = typeof parent?.attrs?.blockId === 'string' ? parent.attrs.blockId : null
    const editKind = wordObjectEditKind(binding)
    targets.push({
      pos,
      ownerBlockId,
      binding,
      label: wordInlineObjectLabel(binding),
      editable: editKind !== null,
      editKind,
      rendered: wordObjectRendered(binding),
      structural: ['equation', 'chart', 'diagram'].includes(binding.kind),
      edit: isWordObjectEdit(node.attrs?.edit) && isWordObjectEditForBinding(binding, node.attrs.edit) ? node.attrs.edit : null,
      text: isWordInlineObjectText(node.attrs?.text) ? node.attrs.text : null
    })
    return true
  })
  return targets
}

export interface WordObjectInsertionBlock {
  pos: number
  start: number
  end: number
  label: string
}

/** Native paragraph destinations. Unsupported mixed content stays unavailable. */
export function wordObjectInsertionBlocks(doc: ProseMirrorNode): WordObjectInsertionBlock[] {
  const blocks: WordObjectInsertionBlock[] = []
  doc.descendants((node, pos) => {
    if (!['paragraph', 'footnoteContent'].includes(node.type.name)) return true
    if (!(node.attrs.blockId || node.type.name === 'footnoteContent' && node.attrs.id) ||
      node.attrs.wordImageRuns || node.attrs.wordAnchorStandalone || node.attrs.wordSectionId) return false
    let supported = true
    node.forEach(child => { if (!child.isText && child.type.name !== 'wordObject') supported = false })
    if (supported) blocks.push({ pos, start: pos + 1, end: pos + 1 + node.content.size,
      label: node.type.name === 'footnoteContent'
        ? `Note ${node.attrs.number ?? ''}, paragraph ${Number(node.attrs.notePart ?? 0) + 1}`
        : `Paragraph ${node.attrs.blockId}` })
    return false
  })
  return blocks
}

function structuralParent(scope: WordObjectScope, pos: number) {
  assertWordObjectScope(scope)
  if (!Number.isInteger(pos) || pos < 0 || pos > scope.doc.content.size) {
    throw new Error('The Word object position is no longer available')
  }
  const resolved = scope.doc.resolve(pos)
  if (!resolved.depth) throw new Error('Select a supported native paragraph for this object')
  const block = wordObjectInsertionBlocks(scope.doc).find(item => item.pos === resolved.before())
  if (!block) throw new Error('Select a supported native paragraph for this object')
  return { resolved, block }
}

function structuralTarget(scope: WordObjectScope, pos: number) {
  const parent = structuralParent(scope, pos)
  const node = scope.doc.nodeAt(pos)
  if (node?.type.name !== 'wordObject' || !isWordInlineObject(node.attrs.wordObject) ||
    !['equation', 'chart', 'diagram'].includes(node.attrs.wordObject.kind)) {
    throw new Error('Only equations, charts and SmartArt can be removed or reordered here')
  }
  return { ...parent, node }
}

/** Insert one bounded authored object in one undoable transaction. */
export function insertWordObject(scope: WordObjectScope, pos: number, spec: WordAuthoredObjectSpec): void {
  const { resolved, block } = structuralParent(scope, pos)
  if (!isWordAuthoredObjectSpec(spec)) throw new Error('The new Word object is invalid or exceeds its limits')
  let ordinal = 0, count = 0
  resolved.parent.forEach(child => {
    if (child.type.name === 'wordObject' && isWordInlineObject(child.attrs.wordObject)) {
      ordinal = Math.max(ordinal, child.attrs.wordObject.childOrdinal + 1)
      count++
    }
  })
  if (ordinal > 10000 || count >= 16) throw new Error('This paragraph has reached its Word object limit')
  const type = scope.editor.schema.nodes.wordObject
  if (!type) throw new Error('Word objects are unavailable in this editor')
  const object = type.create({ wordObject: createAuthoredWordObjectBinding(spec, ordinal),
    text: spec.kind === 'equation' ? spec.text : null, edit: null })
  const transaction = scope.editor.state.tr
    .setNodeMarkup(block.pos, undefined, { ...resolved.parent.attrs, wordObjectStructural: true })
    .insert(pos, object)
  scope.editor.view.dispatch(closeHistory(transaction).scrollIntoView())
}

export function removeWordObject(scope: WordObjectScope, pos: number): void {
  const { resolved, block, node } = structuralTarget(scope, pos)
  const transaction = scope.editor.state.tr
    .setNodeMarkup(block.pos, undefined, { ...resolved.parent.attrs, wordObjectStructural: true })
    .delete(pos, pos + node.nodeSize)
  scope.editor.view.dispatch(closeHistory(transaction).scrollIntoView())
}

/** Move across the previous/next object in the same paragraph, never across stories. */
export function moveWordObject(scope: WordObjectScope, pos: number, direction: 'earlier' | 'later'): void {
  const { resolved, block, node } = structuralTarget(scope, pos)
  if (direction !== 'earlier' && direction !== 'later') throw new Error('Invalid Word object move direction')
  const targets = wordObjectTargets(scope.doc).filter(target => target.structural &&
    target.pos >= block.start && target.pos < block.end)
  const index = targets.findIndex(target => target.pos === pos)
  const adjacent = targets[index + (direction === 'earlier' ? -1 : 1)]
  if (!adjacent) throw new Error(`There is no ${direction === 'earlier' ? 'previous' : 'next'} object in this paragraph`)
  const destination = direction === 'earlier' ? adjacent.pos : adjacent.pos + scope.doc.nodeAt(adjacent.pos)!.nodeSize
  const transaction = scope.editor.state.tr
    .setNodeMarkup(block.pos, undefined, { ...resolved.parent.attrs, wordObjectStructural: true })
    .delete(pos, pos + node.nodeSize)
  transaction.insert(transaction.mapping.map(destination), node)
  scope.editor.view.dispatch(closeHistory(transaction).scrollIntoView())
}

/** Snapshot the editor state an object edit is about to be applied to. */
export function captureWordObjectScope(editor: Editor): WordObjectScope {
  return { editor, doc: editor.state.doc, documentId: useAppStore.getState().getActiveDocumentId() }
}

/**
 * Revalidate the captured scope before writing: the editor must still be the
 * same live instance on the same document, the document must not have been
 * replaced, the active document must not have switched, and the document must
 * be a native DOCX (a captured object only exists in a captured package).
 */
export function assertWordObjectScope(scope: WordObjectScope): void {
  const state = useAppStore.getState()
  if (scope.editor.isDestroyed || scope.editor.state.doc !== scope.doc ||
    state.getActiveDocumentId() !== scope.documentId) {
    throw new Error('The document changed while the object editor was open. Reopen it.')
  }
  if (!scope.editor.isEditable) throw new Error('This document is read-only; captured objects cannot be edited.')
  const path = state.docTabs.find(tab => tab.id === state.activeTabId)?.filePath
  if (!scope.doc.attrs.wordSections && !path?.toLowerCase().endsWith('.docx')) {
    throw new Error('Open a native DOCX before editing captured Word objects. Save and reopen a new document first.')
  }
}

/**
 * Apply one bounded equation text edit to the captured node at `pos` as a
 * normal editor transaction. Refuses a stale scope, an unknown position, a
 * changed binding and every read-only kind.
 */
export function applyWordObjectText(scope: WordObjectScope, pos: number, text: string): void {
  assertWordObjectScope(scope)
  if (!isWordInlineObjectText(text)) throw new Error('Equation text is invalid or exceeds its limit')
  if (!Number.isInteger(pos) || pos < 0 || pos >= scope.doc.content.size) {
    throw new Error('The selected Word object is no longer available')
  }
  const node = scope.doc.nodeAt(pos)
  if (!node || node.type.name !== 'wordObject') throw new Error('The selected Word object is no longer available')
  const binding = node.attrs?.wordObject
  if (!isWordInlineObject(binding)) throw new Error('The selected Word object binding is invalid')
  if (!isWordEditableInlineObject(binding)) {
    throw new Error(`${wordInlineObjectLabel(binding)} content is captured read-only and cannot be edited here.`)
  }
  if (node.attrs?.text === text && (node.attrs?.edit ?? null) === null) return
  const transaction = scope.editor.state.tr
  // A whole-text edit supersedes any pending per-token edit request.
  transaction.setNodeMarkup(pos, undefined, { ...node.attrs, text, edit: null })
  scope.editor.view.dispatch(transaction)
}

/**
 * Apply one bounded object edit (equation tokens, chart title/series caches,
 * SmartArt node texts, picture alt text/extents) to the captured node at
 * `pos` as a normal editor transaction. Refuses a stale scope, an unknown
 * position, a changed binding, a malformed edit and every read-only kind.
 */
export function applyWordObjectEdit(scope: WordObjectScope, pos: number, edit: WordObjectEdit): void {
  assertWordObjectScope(scope)
  if (!isWordObjectEdit(edit)) throw new Error('The Word object edit is invalid or exceeds its limits')
  if (!Number.isInteger(pos) || pos < 0 || pos >= scope.doc.content.size) {
    throw new Error('The selected Word object is no longer available')
  }
  const node = scope.doc.nodeAt(pos)
  if (!node || node.type.name !== 'wordObject') throw new Error('The selected Word object is no longer available')
  const binding = node.attrs?.wordObject
  if (!isWordInlineObject(binding)) throw new Error('The selected Word object binding is invalid')
  if (!isWordObjectEditForBinding(binding, edit)) {
    throw new Error(`${wordInlineObjectLabel(binding)} does not expose that bounded edit, or the edit shape does not match the captured structure.`)
  }
  if (JSON.stringify(node.attrs?.edit ?? null) === JSON.stringify(edit)) return
  // Per-token equation edits keep the flattened text attr in sync with the
  // requested token texts, so the model matches a re-import of the compiled
  // bytes; every other kind leaves the (null) text attr untouched.
  const text = edit.kind === 'equationTokens' ? edit.tokens.join('') : (node.attrs?.text ?? null)
  const transaction = scope.editor.state.tr
  transaction.setNodeMarkup(pos, undefined, { ...node.attrs, edit, text })
  scope.editor.view.dispatch(transaction)
}
