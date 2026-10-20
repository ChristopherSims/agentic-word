import type { Editor } from '@tiptap/core'
import type { Node as ProseMirrorNode } from '@tiptap/pm/model'
import { NodeSelection } from '@tiptap/pm/state'
import { isWordAnchorEdit, isWordImageSize } from '../../shared/ooxml-complex-content'
import { isWordAnchoredPlacement, isWordDrawingEffects, isWordAuthoredPolygonWrap } from '../../shared/ooxml-anchored-drawings'
import { useAppStore } from '../store/app-store'

export interface DrawingScope {
  editor: Editor
  doc: ProseMirrorNode
  documentId: string
  afterBlockId: string | null
  selectedTargetId?: string | null
}
export interface StandaloneDrawing {
  blockId: string
  pos: number
  node: ProseMirrorNode
  attrs: Record<string, any>
}
export interface EditableAnchoredDrawing extends StandaloneDrawing {
  targetId: string
  imagePos: number
  mixed: boolean
  runOrdinal: number | null
}
export function standaloneDrawings(doc: ProseMirrorNode): StandaloneDrawing[] {
  const result: StandaloneDrawing[] = []
  doc.forEach((node, pos) => {
    if (node.type.name === 'paragraph' && node.childCount === 1 &&
        node.firstChild?.type.name === 'anchoredImage' && typeof node.attrs.blockId === 'string') {
      result.push({ blockId: node.attrs.blockId, pos, node, attrs: { ...node.firstChild.attrs } })
    }
  })
  return result
}
export function editableAnchoredDrawings(doc: ProseMirrorNode): EditableAnchoredDrawing[] {
  const result: EditableAnchoredDrawing[] = []
  doc.forEach((node, pos) => {
    if (node.type.name !== 'paragraph' || typeof node.attrs.blockId !== 'string') return
    const standalone = node.childCount === 1 && node.firstChild?.type.name === 'anchoredImage' && node.attrs.wordImageRuns == null
    if (standalone && node.firstChild) {
      const runOrdinal = typeof node.firstChild.attrs.runOrdinal === 'number' ? node.firstChild.attrs.runOrdinal : null
      result.push({
        targetId: node.attrs.blockId,
        blockId: node.attrs.blockId,
        pos,
        imagePos: pos + 1,
        node,
        mixed: false,
        runOrdinal,
        attrs: { ...node.firstChild.attrs }
      })
      return
    }
    let childIndex = 0
    node.forEach((child, offset) => {
      if (child.type.name === 'anchoredImage') {
        const runOrdinal = typeof child.attrs.runOrdinal === 'number' ? child.attrs.runOrdinal : null
        const targetId = runOrdinal !== null ? `${node.attrs.blockId}:${runOrdinal}` : `${node.attrs.blockId}@${childIndex}`
        result.push({
          targetId,
          blockId: node.attrs.blockId,
          pos,
          imagePos: pos + 1 + offset,
          node,
          mixed: true,
          runOrdinal,
          attrs: { ...child.attrs }
        })
      }
      childIndex += 1
    })
  })
  return result
}
export function captureDrawingScope(editor: Editor): DrawingScope {
  const selection = editor.state.selection.$from
  const afterBlockId = selection.depth ? selection.node(1).attrs.blockId ?? null : null
  let selectedTargetId: string | null = null
  if (editor.state.selection instanceof NodeSelection && editor.state.selection.node.type.name === 'anchoredImage') {
    const pos = editor.state.selection.from
    const match = editableAnchoredDrawings(editor.state.doc).find(item => item.imagePos === pos)
    if (match) selectedTargetId = match.targetId
  }
  return { editor, doc: editor.state.doc, documentId: useAppStore.getState().getActiveDocumentId(),
    afterBlockId, selectedTargetId }
}
export function assertDrawingScope(scope: DrawingScope) {
  const state = useAppStore.getState()
  if (scope.editor.isDestroyed || scope.editor.state.doc !== scope.doc ||
      state.getActiveDocumentId() !== scope.documentId) {
    throw new Error('The document changed while drawing controls were open. Reopen the controls.')
  }
  const path = state.docTabs.find(tab => tab.id === state.activeTabId)?.filePath
  if (!scope.doc.attrs.wordSections && !path?.toLowerCase().endsWith('.docx')) {
    throw new Error('Open a native DOCX before using floating drawing controls. Save and reopen a new document first.')
  }
}
/** Authored values only. Source geometry, run bindings and paragraph attrs remain untouched. */
export function applyDrawing(scope: DrawingScope, blockId: string | null, attrs: Record<string, any>) {
  assertDrawingScope(scope)
  if (!isWordImageSize(attrs.width) || !isWordImageSize(attrs.height) ||
      !/^data:image\/(?:png|jpeg|gif|webp);base64,[A-Za-z0-9+/=]+$/.test(String(attrs.src)) ||
      typeof attrs.alt !== 'string' || !/^[^\u0000-\u001f\u007f]{0,500}$/.test(attrs.alt)) {
    throw new Error('Choose an embedded raster image, bounded pixel dimensions and valid alternative text.')
  }
  if (attrs.wordEffects != null && !isWordDrawingEffects(attrs.wordEffects)) throw new Error('Invalid drawing effects')
  if (attrs.wordWrapPolygon != null && !isWordAuthoredPolygonWrap(attrs.wordWrapPolygon)) throw new Error('Invalid wrap polygon')
  const { editor } = scope
  const all = editableAnchoredDrawings(scope.doc)
  const current = blockId ? (all.find(item => item.targetId === blockId) ?? all.find(item => !item.mixed && item.blockId === blockId)) : undefined
  if (blockId && !current) throw new Error('The selected standalone drawing is no longer available')
  for (const axis of ['positionH', 'positionV'] as const) {
    if (attrs[axis] == null) continue
    if (!isWordAnchorEdit({ version: 1, [axis]: attrs[axis] })) throw new Error('Drawing placement exceeds the supported bounds')
  }
  if (!current && !isWordAnchoredPlacement({
    version: 1, wrap: attrs.wrap, behindDoc: attrs.behindDoc,
    positionH: attrs.positionH, positionV: attrs.positionV,
    ...(attrs.wrapText != null ? { wrapText: attrs.wrapText } : {}),
    ...(attrs.distance != null ? { distance: attrs.distance } : {}),
    ...(attrs.effectExtent != null ? { effectExtent: attrs.effectExtent } : {}),
    ...(attrs.wordWrapPolygon ? { polygon: attrs.wordWrapPolygon.polygon } : {}),
    ...(attrs.wordEffects ? { effects: attrs.wordEffects } : {})
  })) throw new Error('Invalid floating drawing placement')
  const tr = editor.state.tr
  let imagePos: number
  if (current) {
    imagePos = current.imagePos
    tr.setNodeMarkup(imagePos, undefined, { ...current.attrs, ...attrs })
  } else {
    const paragraph = editor.schema.nodes.paragraph.create({ blockId: crypto.randomUUID() },
      editor.schema.nodes.anchoredImage.create(attrs))
    let pos = scope.doc.content.size
    scope.doc.forEach((node, offset) => { if (node.attrs.blockId === scope.afterBlockId) pos = offset + node.nodeSize })
    tr.insert(pos, paragraph)
    imagePos = pos + 1
  }
  tr.setSelection(NodeSelection.create(tr.doc, imagePos))
  editor.view.dispatch(tr.scrollIntoView())
}
export function deleteDrawing(scope: DrawingScope, blockId: string) {
  assertDrawingScope(scope)
  const all = editableAnchoredDrawings(scope.doc)
  const current = all.find(item => item.targetId === blockId) ?? all.find(item => !item.mixed && item.blockId === blockId)
  if (!current) throw new Error('The selected standalone drawing is no longer available')
  if (current.mixed) throw new Error('Mixed-paragraph anchored drawings cannot be deleted; edit their placement, wrap polygon, or effects instead.')
  const sectionCarrier = current.node.attrs.wordSectionBreak != null ||
    (Number.isInteger(current.node.attrs.wordBlock) && current.node.attrs.wordBlock >= 0 &&
      scope.doc.attrs.wordSections?.sections?.some((section: any) => section.anchor === current.node.attrs.wordBlock))
  if (sectionCarrier) throw new Error('This drawing carries a section boundary. Move the section boundary before deleting it.')
  scope.editor.view.dispatch(scope.editor.state.tr.delete(current.pos, current.pos + current.node.nodeSize).scrollIntoView())
}
