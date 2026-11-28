// @vitest-environment jsdom
import { afterEach, describe, expect, it } from 'vitest'
import { Editor } from '@tiptap/core'
import StarterKit from '../../src/shared/editor-starter-kit'
import { CanonicalSchemaExtensions } from '../../src/shared/canonical-schema'
import { WordRunMark } from '../../src/shared/ooxml-image'
import { WordSourceReferences } from '../../src/shared/word-fidelity'
import { BlockIdentities } from '../../src/shared/block-identities'
import { useAppStore } from '../../src/renderer/store/app-store'
import {
  applyWordObjectEdit, applyWordObjectText, assertWordObjectScope, captureWordObjectScope, wordObjectTargets,
  insertWordObject, removeWordObject, moveWordObject, wordObjectInsertionBlocks
} from '../../src/renderer/utils/word-object-edit'

const CHECKSUM = 'sha256:' + 'ab'.repeat(32)
const editors: Editor[] = []
afterEach(() => {
  editors.splice(0).forEach(editor => editor.destroy())
  useAppStore.setState({ editor: null, docTabs: [], activeTabId: undefined, toasts: [] })
})

const equation = (childOrdinal: number, readOnly = false) => ({
  version: 1, kind: 'equation', childOrdinal, docPrId: null, docPrName: null, relationshipIds: [], parts: [],
  equation: { version: 1, runCount: 1, shapeChecksum: CHECKSUM, ...(readOnly ? { readOnly: true } : {}) }
})
const chart = (childOrdinal: number) => ({
  version: 1, kind: 'chart', childOrdinal, docPrId: 11, docPrName: 'Chart 1', relationshipIds: ['rId3'],
  parts: [{ relationshipId: 'rId3', partName: 'word/charts/chart1.xml',
    relationshipType: 'http://schemas.openxmlformats.org/officeDocument/2006/relationships/chart',
    byteLength: 128, checksum: CHECKSUM }],
  chart: { version: 1, relationshipId: 'rId3', partName: 'word/charts/chart1.xml', byteLength: 128,
    checksum: CHECKSUM, seriesCount: 1, pointCount: 2, externalData: false }
})
const field = (childOrdinal: number) => ({
  version: 1, kind: 'field', childOrdinal, docPrId: null, docPrName: null, relationshipIds: [], parts: [],
  field: { version: 1, form: 'complex', locked: false, shapeChecksum: CHECKSUM }
})
const marker = (childOrdinal: number, role = 'bookmarkStart') => ({
  version: 1, kind: 'marker', childOrdinal, docPrId: null, docPrName: null, relationshipIds: [], parts: [],
  marker: { version: 1, role, checksum: CHECKSUM }
})

/** Native document: a body equation, a read-only chart and a captured field. */
function fixture(native = true) {
  const editor = new Editor({ extensions: [StarterKit, ...CanonicalSchemaExtensions, WordSourceReferences,
    BlockIdentities, WordRunMark], content: {
    type: 'doc', attrs: { wordSections: native ? { version: 1, sections: [] } : null },
    content: [
      { type: 'paragraph', attrs: { blockId: 'body' }, content: [
        { type: 'text', text: 'Area ' },
        { type: 'wordObject', attrs: { wordObject: equation(1), text: 'x+1' } }
      ] },
      { type: 'paragraph', attrs: { blockId: 'note' }, content: [
        { type: 'wordObject', attrs: { wordObject: marker(0), text: null } },
        { type: 'text', text: 'Total ' },
        { type: 'wordObject', attrs: { wordObject: chart(1), text: null } },
        { type: 'wordObject', attrs: { wordObject: field(2), text: null } },
        { type: 'wordObject', attrs: { wordObject: marker(3, 'lineBreak'), text: null } }
      ] }
    ]
  } })
  editors.push(editor)
  useAppStore.setState({ editor, toasts: [] })
  return editor
}

describe('captured Word object editing', () => {
  it('inserts all supported kinds, moves them within their paragraph and removes them with undo', () => {
    const editor = fixture()
    const block = wordObjectInsertionBlocks(editor.state.doc)[0]
    insertWordObject(captureWordObjectScope(editor), block.end, { kind: 'equation', text: 'new' })
    let targets = wordObjectTargets(editor.state.doc)
    expect(targets.slice(0, 2).map(target => target.text)).toEqual(['x+1', 'new'])
    expect(targets[1].binding.authored).toBe(true)
    expect(editor.state.doc.firstChild!.attrs.wordObjectStructural).toBe(true)
    moveWordObject(captureWordObjectScope(editor), targets[1].pos, 'earlier')
    targets = wordObjectTargets(editor.state.doc)
    expect(targets.slice(0, 2).map(target => target.text)).toEqual(['new', 'x+1'])
    removeWordObject(captureWordObjectScope(editor), targets[0].pos)
    expect(wordObjectTargets(editor.state.doc)[0].text).toBe('x+1')
    editor.commands.undo()
    expect(wordObjectTargets(editor.state.doc)[0].text).toBe('new')
    editor.commands.undo()
    expect(wordObjectTargets(editor.state.doc).slice(0, 2).map(target => target.text)).toEqual(['x+1', 'new'])
    editor.commands.undo()
    expect(wordObjectTargets(editor.state.doc)[0].text).toBe('x+1')
    expect(wordObjectTargets(editor.state.doc)).toHaveLength(5)
    insertWordObject(captureWordObjectScope(editor), wordObjectInsertionBlocks(editor.state.doc)[0].end,
      { kind: 'chart', series: [{ name: 'One', categories: ['A'], values: ['5'] }] })
    insertWordObject(captureWordObjectScope(editor), wordObjectInsertionBlocks(editor.state.doc)[0].end,
      { kind: 'diagram', nodeTexts: ['Alpha', 'Beta'] })
    targets = wordObjectTargets(editor.state.doc)
    expect(targets.slice(0, 3).map(target => target.binding.kind)).toEqual(['equation', 'chart', 'diagram'])
    expect(new Set(targets.slice(0, 3).map(target => target.binding.childOrdinal)).size).toBe(3)
    expect(editor.state.doc.textContent).toContain('Area ')
  })

  it('refuses protected slots, stale scopes, foreign positions, invalid authoring and cross-paragraph moves', () => {
    const editor = fixture(), scope = captureWordObjectScope(editor)
    const targets = wordObjectTargets(editor.state.doc), original = editor.state.doc
    for (const target of targets.filter(target => !target.structural)) {
      expect(() => removeWordObject(scope, target.pos)).toThrow(/Only equations/)
      expect(() => moveWordObject(scope, target.pos, 'earlier')).toThrow(/Only equations/)
    }
    expect(() => moveWordObject(scope, targets[0].pos, 'later')).toThrow(/no next object/)
    expect(() => insertWordObject(scope, -1, { kind: 'equation', text: 'x' })).toThrow()
    expect(() => insertWordObject(scope, 0, { kind: 'equation', text: 'x' })).toThrow(/supported native paragraph/)
    expect(() => insertWordObject(scope, 1, { kind: 'equation', text: '' })).toThrow(/invalid/)
    expect(editor.state.doc).toBe(original)
    insertWordObject(scope, 1, { kind: 'equation', text: 'x' })
    expect(() => removeWordObject(scope, targets[0].pos)).toThrow(/document changed/)
    editor.setEditable(false)
    expect(() => insertWordObject(captureWordObjectScope(editor), 1, { kind: 'equation', text: 'y' })).toThrow(/read-only/)
  })

  it('lists captured objects with labels, owner blocks and editability', () => {
    const editor = fixture()
    const targets = wordObjectTargets(editor.state.doc)
    expect(targets.map(target => [target.label, target.editable, target.ownerBlockId])).toEqual([
      ['Equation', true, 'body'],
      ['Bookmark', false, 'note'],
      ['Chart', false, 'note'],
      ['Complex field', false, 'note'],
      ['Line break', false, 'note']
    ])
    expect(targets[0].text).toBe('x+1')
    expect(targets.slice(1).every(target => target.text === null)).toBe(true)
  })

  it('applies a bounded equation text edit as an undoable editor transaction', () => {
    const editor = fixture(), scope = captureWordObjectScope(editor)
    const [equationTarget] = wordObjectTargets(editor.state.doc)
    applyWordObjectText(scope, equationTarget.pos, 'x+42')
    expect(wordObjectTargets(editor.state.doc)[0].text).toBe('x+42')
    expect(wordObjectTargets(editor.state.doc)[0].binding).toEqual(equationTarget.binding)
    expect(editor.state.doc.textContent).toContain('Area ')
    editor.commands.undo()
    expect(wordObjectTargets(editor.state.doc)[0].text).toBe('x+1')
    // An unchanged value writes nothing at all.
    const before = editor.state.doc
    applyWordObjectText(captureWordObjectScope(editor), equationTarget.pos, 'x+1')
    expect(editor.state.doc).toBe(before)
  })

  it('refuses read-only kinds, unknown positions, forged bindings and invalid text', () => {
    const editor = fixture(), scope = captureWordObjectScope(editor)
    const targets = wordObjectTargets(editor.state.doc)
    for (const target of targets.slice(1)) {
      expect(() => applyWordObjectText(scope, target.pos, 'forged'))
        .toThrow(/captured read-only/)
    }
    const readOnlyEquation = new Editor({ extensions: [StarterKit, ...CanonicalSchemaExtensions, WordSourceReferences,
      BlockIdentities, WordRunMark], content: {
      type: 'doc', attrs: { wordSections: { version: 1, sections: [] } }, content: [
        { type: 'paragraph', attrs: { blockId: 'ro' }, content: [
          { type: 'wordObject', attrs: { wordObject: equation(0, true), text: null } }
        ] }
      ]
    } })
    editors.push(readOnlyEquation)
    useAppStore.setState({ editor: readOnlyEquation })
    expect(() => applyWordObjectText(captureWordObjectScope(readOnlyEquation),
      wordObjectTargets(readOnlyEquation.state.doc)[0].pos, 'injected')).toThrow(/captured read-only/)
    expect(() => applyWordObjectText(scope, 999999, 'x')).toThrow(/no longer available/)
    expect(() => applyWordObjectText(scope, targets[0].pos, 'bad\u0007text')).toThrow(/invalid or exceeds its limit/)
    expect(() => applyWordObjectText(scope, targets[0].pos, 'x'.repeat(4097))).toThrow(/invalid or exceeds its limit/)
    // The refusals never touched the document.
    expect(wordObjectTargets(editor.state.doc)[0].text).toBe('x+1')
  })

  it('exposes per-kind edit surfaces and applies bounded edits as undoable transactions', () => {
    const editor = new Editor({ extensions: [StarterKit, ...CanonicalSchemaExtensions, WordSourceReferences,
      BlockIdentities, WordRunMark], content: {
      type: 'doc', attrs: { wordSections: { version: 1, sections: [] } }, content: [
        { type: 'paragraph', attrs: { blockId: 'mix' }, content: [
          { type: 'wordObject', attrs: { wordObject: { ...equation(0),
            equation: { version: 1, runCount: 1, shapeChecksum: CHECKSUM,
              tokens: [{ index: 0, text: 'x', structure: 'run' }], tree: { type: 'run', text: 'x' } } }, text: 'x' } },
          { type: 'wordObject', attrs: { wordObject: { ...chart(1), chart: { ...chart(1).chart,
            title: 'Revenue', chartType: 'bar',
            series: [{ name: 'North', categories: [], values: ['1', '2'] }], svg: '<svg width="480"/>' } },
            text: null } },
          { type: 'wordObject', attrs: { wordObject: { version: 1, kind: 'diagram', childOrdinal: 2,
            docPrId: 9, docPrName: 'Diagram 1', relationshipIds: ['rId4', 'rId5', 'rId6', 'rId7'],
            parts: ['diagramData:data1', 'diagramLayout:layout1', 'diagramQuickStyle:quickStyle1',
              'diagramColors:colors1'].map(entry => {
              const [type, part] = entry.split(':')
              return { relationshipId: 'rId4', partName: `word/diagrams/${part}.xml`,
                relationshipType: `http://schemas.openxmlformats.org/officeDocument/2006/relationships/${type}`,
                byteLength: 64, checksum: CHECKSUM }
            }),
            diagram: { version: 1, nodeTexts: ['Alpha'], drawingParts: [], drawingSynced: false } }, text: null } },
          { type: 'wordObject', attrs: { wordObject: { version: 1, kind: 'drawing', childOrdinal: 3,
            docPrId: 4, docPrName: 'Picture 1', relationshipIds: ['rId5'],
            parts: [{ relationshipId: 'rId5', partName: 'word/media/image1.png',
              relationshipType: 'http://schemas.openxmlformats.org/officeDocument/2006/relationships/image',
              byteLength: 8, checksum: CHECKSUM }],
            drawing: { version: 1, frame: 'inline', checksum: CHECKSUM, descr: 'A dog', title: null,
              cx: 914400, cy: 457200, preview: 'data:image/png;base64,AAAA' } }, text: null } }
        ] }
      ]
    } })
    editors.push(editor)
    useAppStore.setState({ editor, toasts: [] })
    const targets = wordObjectTargets(editor.state.doc)
    expect(targets.map(target => [target.editKind, target.rendered])).toEqual([
      ['equationTokens', true], ['chart', true], ['diagram', false], ['drawing', true]
    ])
    const scope = captureWordObjectScope(editor)
    // A chart edit is a model-only request attr on the target node.
    applyWordObjectEdit(scope, targets[1].pos, { kind: 'chart', title: 'Costs' })
    let node = editor.state.doc.firstChild!.firstChild!
    // (node 0 is the equation; node 1 the chart)
    node = editor.state.doc.firstChild!.child(1)
    expect(node.attrs.edit).toEqual({ kind: 'chart', title: 'Costs' })
    expect(node.attrs.wordObject.chart.title).toBe('Revenue') // binding untouched renderer-side
    // A mismatched edit kind refuses without a transaction.
    const before = editor.state.doc
    expect(() => applyWordObjectEdit(captureWordObjectScope(editor), targets[1].pos,
      { kind: 'diagram', nodeTexts: ['x'] })).toThrow()
    expect(() => applyWordObjectEdit(captureWordObjectScope(editor), targets[1].pos,
      { kind: 'chart', title: `x${'y'.repeat(600)}` })).toThrow()
    expect(editor.state.doc).toBe(before)
    editor.commands.undo()
    expect(editor.state.doc.firstChild!.child(1).attrs.edit ?? null).toBeNull()
  })

  it('refuses a stale document, a switched document and a non-native document', () => {
    const editor = fixture(), scope = captureWordObjectScope(editor)
    const pos = wordObjectTargets(editor.state.doc)[0].pos
    editor.commands.insertContent('Changed')
    expect(() => applyWordObjectText(scope, pos, 'x+2')).toThrow(/document changed/)
    const fresh = captureWordObjectScope(editor)
    useAppStore.setState({ docTabs: [{ id: 'tab-1', documentId: 'other' } as never], activeTabId: 'tab-1' })
    expect(() => assertWordObjectScope(fresh)).toThrow(/document changed/)
    useAppStore.setState({ docTabs: [], activeTabId: undefined })
    const plain = fixture(false)
    expect(() => assertWordObjectScope(captureWordObjectScope(plain))).toThrow(/native DOCX/)
    expect(wordObjectTargets(plain.state.doc)[0].text).toBe('x+1')
  })
})
