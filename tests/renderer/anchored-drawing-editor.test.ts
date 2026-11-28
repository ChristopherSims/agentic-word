// @vitest-environment jsdom
import { afterEach, describe, expect, it } from 'vitest'
import { Editor } from '@tiptap/core'
import StarterKit from '../../src/shared/editor-starter-kit'
import { closeHistory } from '@tiptap/pm/history'
import { CanonicalSchemaExtensions } from '../../src/shared/canonical-schema'
import { CanonicalAnchoredInlineImage } from '../../src/shared/ooxml-image'
import { WordSourceReferences } from '../../src/shared/word-fidelity'
import { BlockIdentities } from '../../src/shared/block-identities'
import { applyDrawing, captureDrawingScope, deleteDrawing, editableAnchoredDrawings, standaloneDrawings } from '../../src/renderer/utils/anchored-drawing-editor'
const editors: Editor[] = []
afterEach(() => editors.splice(0).forEach(editor => editor.destroy()))
function fixture(native = true) {
  const editor = new Editor({ extensions: [StarterKit, ...CanonicalSchemaExtensions, WordSourceReferences,
    BlockIdentities, CanonicalAnchoredInlineImage.configure({ allowBase64: true })], content: {
    type: 'doc', attrs: { wordSections: native ? { version: 1, sections: [] } : null },
    content: [{ type: 'paragraph', attrs: { blockId: 'body' }, content: [{ type: 'text', text: 'Body' }] }]
  } })
  editors.push(editor)
  return editor
}
const attrs = () => ({ src: 'data:image/png;base64,iVBORw0KGgo=', alt: 'Floating',
  width: 40, height: 20, wrap: 'square', wrapText: 'bothSides', behindDoc: false,
  positionH: { align: 'left', relativeFrom: 'page' }, positionV: { align: 'top', relativeFrom: 'page' } })
describe('standalone drawing editor transactions', () => {
  it('inserts one stable standalone paragraph, updates it and deletes it without rewriting other blocks', () => {
    const editor = fixture(), before = editor.state.doc.firstChild!.toJSON()
    applyDrawing(captureDrawingScope(editor), null, attrs())
    const [drawing] = standaloneDrawings(editor.state.doc)
    expect(drawing.blockId).toBeTruthy()
    expect(drawing.node.childCount).toBe(1)
    expect(editor.state.doc.firstChild!.toJSON()).toEqual(before)
    const scope = captureDrawingScope(editor)
    expect(() => applyDrawing(scope, drawing.blockId, { ...drawing.attrs, positionH: { offsetEmu: 1e15 } }))
      .toThrow('supported bounds')
    expect(() => applyDrawing(scope, drawing.blockId, { ...drawing.attrs, positionH: { align: 'left', relativeFrom: 'line' } }))
      .toThrow('supported bounds')
    applyDrawing(scope, drawing.blockId, { ...drawing.attrs, alt: 'Changed', width: 80,
      wordEffects: { version: 1, glow: { color: { hex: 'FFD700' }, radiusEmu: 9525 } } })
    expect(standaloneDrawings(editor.state.doc)[0].attrs.alt).toBe('Changed')
    expect(() => deleteDrawing(scope, drawing.blockId)).toThrow('document changed')
    deleteDrawing(captureDrawingScope(editor), drawing.blockId)
    expect(editor.state.doc.childCount).toBe(1)
    expect(editor.state.doc.firstChild!.toJSON()).toEqual(before)
  })
  it('edits a bounded reference in one undoable transaction without changing source geometry', () => {
    const editor = fixture()
    applyDrawing(captureDrawingScope(editor), null, attrs())
    const drawing = standaloneDrawings(editor.state.doc)[0]
    const before = editor.state.doc.toJSON()
    editor.view.dispatch(closeHistory(editor.state.tr))
    applyDrawing(captureDrawingScope(editor), drawing.blockId, { ...drawing.attrs,
      positionH: { align: 'left', relativeFrom: 'margin' } })
    expect(standaloneDrawings(editor.state.doc)[0].attrs.positionH.relativeFrom).toBe('margin')
    expect(editor.commands.undo()).toBe(true)
    expect(editor.state.doc.toJSON()).toEqual(before)
  })
  it('refuses a stale document and unsupported unsourced insertion', () => {
    const editor = fixture(), scope = captureDrawingScope(editor)
    editor.commands.insertContent('Changed')
    expect(() => applyDrawing(scope, null, attrs())).toThrow('document changed')
    expect(() => applyDrawing(captureDrawingScope(fixture(false)), null, attrs())).toThrow('native DOCX')
  })
  it('refuses invalid effects, dimensions and remote image data without changing the document', () => {
    const editor = fixture(), scope = captureDrawingScope(editor)
    expect(() => applyDrawing(scope, null, { ...attrs(), width: 0 })).toThrow('bounded pixel')
    expect(() => applyDrawing(scope, null, { ...attrs(), src: 'https://example.com/image.png' })).toThrow('embedded raster')
    expect(() => applyDrawing(scope, null, { ...attrs(), wordEffects: { version: 1, arbitrary: true } })).toThrow('effects')
    expect(editor.state.doc).toBe(scope.doc)
  })
  it('does not offer mixed-paragraph drawings as standalone edit targets', () => {
    const editor = fixture()
    editor.commands.setContent({ type: 'doc', content: [{ type: 'paragraph', attrs: { blockId: 'mixed' },
      content: [{ type: 'text', text: 'Mixed' }, { type: 'anchoredImage', attrs: attrs() }] }] })
    expect(standaloneDrawings(editor.state.doc)).toEqual([])
  })

  it('offers mixed-paragraph anchored drawings in editableAnchoredDrawings and updates wrap polygons and effects', () => {
    const editor = fixture()
    editor.commands.setContent({ type: 'doc', content: [{ type: 'paragraph', attrs: { blockId: 'mixed' },
      content: [{ type: 'text', text: 'Mixed' }, { type: 'anchoredImage', attrs: { ...attrs(), runOrdinal: 1 } }] }] })
    const targets = editableAnchoredDrawings(editor.state.doc)
    expect(targets).toHaveLength(1)
    expect(targets[0]).toMatchObject({ targetId: 'mixed:1', blockId: 'mixed', mixed: true, runOrdinal: 1 })
    const scope = captureDrawingScope(editor)
    applyDrawing(scope, 'mixed:1', {
      ...attrs(),
      runOrdinal: 1,
      wrap: 'tight',
      wrapText: 'bothSides',
      wordWrapPolygon: {
        version: 1,
        wrap: 'tight',
        wrapText: 'bothSides',
        polygon: { width: 1905000, height: 952500, points: [{ x: 0, y: 0 }, { x: 1905000, y: 0 }, { x: 1905000, y: 952500 }, { x: 0, y: 952500 }, { x: 0, y: 0 }] }
      },
      wordEffects: { version: 1, glow: { color: { hex: 'FF6600' }, radiusEmu: 38100 } }
    })
    const updated = editor.state.doc.child(0).child(1).attrs
    expect(updated.wrap).toBe('tight')
    expect(updated.wordWrapPolygon?.wrap).toBe('tight')
    expect(updated.wordEffects).toEqual({ version: 1, glow: { color: { hex: 'FF6600' }, radiusEmu: 38100 } })
    expect(() => deleteDrawing(captureDrawingScope(editor), 'mixed:1'))
      .toThrow(/Mixed-paragraph anchored drawings cannot be deleted/)
  })
})
