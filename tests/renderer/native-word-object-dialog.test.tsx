// @vitest-environment jsdom
/**
 * Component test for the captured-object dialog, using the real React
 * component, the real app store and a real TipTap editor, so the applied edit
 * is a genuine editor transaction. It is a renderer unit test, not proof of
 * the native main-process package pipeline (see the Electron smoke).
 */
import { describe, expect, it, afterEach } from 'vitest'
import { createRoot, type Root } from 'react-dom/client'
import { act } from 'react'
import { Editor } from '@tiptap/core'
import StarterKit from '../../src/shared/editor-starter-kit'
import { CanonicalSchemaExtensions } from '../../src/shared/canonical-schema'
import { WordRunMark } from '../../src/shared/ooxml-image'
import { WordSourceReferences } from '../../src/shared/word-fidelity'
import { BlockIdentities } from '../../src/shared/block-identities'
import { NativeWordObjectDialog } from '../../src/renderer/components/NativeWordObjectDialog'
import { useAppStore } from '../../src/renderer/store/app-store'
import { wordObjectTargets, insertWordObject, captureWordObjectScope } from '../../src/renderer/utils/word-object-edit'

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

const CHECKSUM = 'sha256:' + 'cd'.repeat(32)
const equation = (childOrdinal: number) => ({
  version: 1, kind: 'equation', childOrdinal, docPrId: null, docPrName: null, relationshipIds: [], parts: [],
  equation: { version: 1, runCount: 1, shapeChecksum: CHECKSUM }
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

const editors: Editor[] = []
let container: HTMLDivElement
let root: Root

function setup(native = true) {
  const editor = new Editor({ extensions: [StarterKit, ...CanonicalSchemaExtensions, WordSourceReferences,
    BlockIdentities, WordRunMark], content: {
    type: 'doc', attrs: { wordSections: native ? { version: 1, sections: [] } : null },
    content: [
      { type: 'paragraph', attrs: { blockId: 'body' }, content: [
        { type: 'text', text: 'Area ' },
        { type: 'wordObject', attrs: { wordObject: equation(1), text: 'x+1' } }
      ] },
      { type: 'paragraph', attrs: { blockId: 'cell' }, content: [
        { type: 'text', text: 'Total ' },
        { type: 'wordObject', attrs: { wordObject: chart(1), text: null } },
        { type: 'wordObject', attrs: { wordObject: field(2), text: null } }
      ] }
    ]
  } })
  editors.push(editor)
  useAppStore.setState({
    docTabs: [{ id: 'tab-1', documentId: 'doc-1' } as never],
    activeTabId: 'tab-1',
    editor: editor as never,
    toasts: []
  })
  container = document.createElement('div')
  document.body.appendChild(container)
  root = createRoot(container)
  return editor
}

afterEach(async () => {
  await act(async () => root.unmount())
  container.remove()
  editors.splice(0).forEach(editor => editor.destroy())
  useAppStore.setState({ editor: null, docTabs: [], activeTabId: undefined, toasts: [] })
})

const toasts = () => useAppStore.getState().toasts
const button = (label: string) =>
  Array.from(document.querySelectorAll('button')).find(candidate => candidate.textContent === label)
const clickButton = async (label: string) => {
  const target = button(label)
  expect(target, `button "${label}"`).toBeTruthy()
  await act(async () => target!.dispatchEvent(new MouseEvent('click', { bubbles: true })))
}
const chooseOption = async (option: string, menu = 'Word object') => {
  await act(async () => {
    (document.querySelector(`[role="combobox"][aria-label="${menu}"]`) as HTMLElement).dispatchEvent(new MouseEvent('mousedown', { bubbles: true }))
  })
  await act(async () => {
    const candidate = Array.from(document.querySelectorAll('[role="option"]'))
      .find(node => node.textContent?.startsWith(option)) as HTMLElement
    expect(candidate, `option "${option}"`).toBeTruthy()
    candidate.dispatchEvent(new MouseEvent('click', { bubbles: true }))
  })
}
const setEquationText = async (value: string, label = 'Equation text') => {
  const input = Array.from(document.querySelectorAll('input, textarea'))
    .find(node => (node.closest('.MuiTextField-root')?.textContent || '').includes(label))!
  const prototype = input.tagName === 'TEXTAREA' ? window.HTMLTextAreaElement.prototype : window.HTMLInputElement.prototype
  const setter = Object.getOwnPropertyDescriptor(prototype, 'value')!.set!
  await act(async () => {
    setter.call(input, value)
    input.dispatchEvent(new Event('input', { bubbles: true }))
  })
}

describe('NativeWordObjectDialog', () => {
  it('inserts charts and SmartArt through their bounded authoring forms', async () => {
    const editor = setup()
    await act(async () => { root.render(<NativeWordObjectDialog open onClose={() => undefined} />) })
    await chooseOption('Chart', 'New object kind')
    await setEquationText('1, 3', 'Numeric values (comma-separated)')
    await setEquationText('Sales', 'New chart title')
    await clickButton('Insert object')
    expect(wordObjectTargets(editor.state.doc)[0].binding).toMatchObject({ authored: true, kind: 'chart',
      chart: { title: 'Sales', series: [{ values: ['1', '3'] }] } })
    await act(async () => { root.render(<NativeWordObjectDialog open={false} onClose={() => undefined} />) })
    await act(async () => { root.render(<NativeWordObjectDialog open onClose={() => undefined} />) })
    await chooseOption('SmartArt', 'New object kind')
    await setEquationText('First\nSecond', 'SmartArt node texts (one per line)')
    await clickButton('Insert object')
    expect(wordObjectTargets(editor.state.doc).some(target =>
      target.binding.kind === 'diagram' && target.binding.diagram?.nodeTexts.join(',') === 'First,Second')).toBe(true)
  })

  it('moves a selected object later using the dialog control', async () => {
    const editor = setup()
    insertWordObject(captureWordObjectScope(editor), editor.state.doc.firstChild!.nodeSize - 1, { kind: 'equation', text: 'second' })
    await act(async () => { root.render(<NativeWordObjectDialog open onClose={() => undefined} />) })
    await chooseOption('Equation')
    expect(button('Move later')!.hasAttribute('disabled')).toBe(false)
    await clickButton('Move later')
    expect(wordObjectTargets(editor.state.doc).slice(0, 2).map(target => target.text)).toEqual(['second', 'x+1'])
  })

  it('inserts an equation from the dialog with one undoable transaction', async () => {
    const editor = setup()
    let closed = 0
    await act(async () => { root.render(<NativeWordObjectDialog open onClose={() => { closed++ }} />) })
    expect(button('Insert object')!.hasAttribute('disabled')).toBe(true)
    await setEquationText('inserted=x', 'New equation text')
    await clickButton('Insert object')
    expect(closed).toBe(1)
    expect(wordObjectTargets(editor.state.doc)[0]).toMatchObject({ text: 'inserted=x', binding: { authored: true } })
    editor.commands.undo()
    expect(wordObjectTargets(editor.state.doc)[0].text).toBe('x+1')
  })

  it('removes a chart without an editable cache while leaving protected slots alone', async () => {
    const editor = setup()
    await act(async () => { root.render(<NativeWordObjectDialog open onClose={() => undefined} />) })
    await chooseOption('Chart')
    expect(button('Apply object edit')!.hasAttribute('disabled')).toBe(true)
    expect(button('Move earlier')!.hasAttribute('disabled')).toBe(true)
    expect(button('Move later')!.hasAttribute('disabled')).toBe(true)
    await clickButton('Remove object')
    expect(wordObjectTargets(editor.state.doc).map(target => target.binding.kind)).toEqual(['equation', 'field'])
    editor.commands.undo()
    expect(wordObjectTargets(editor.state.doc).map(target => target.binding.kind)).toEqual(['equation', 'chart', 'field'])
  })

  it('lists captured objects and applies an equation text edit as an editor transaction', async () => {
    const editor = setup()
    let closed = 0
    await act(async () => { root.render(<NativeWordObjectDialog open onClose={() => { closed++ }} />) })
    expect(document.body.textContent).toContain('3 captured objects, 2 editable or structural, 1 preserved read-only.')
    expect(document.body.textContent).toContain('Complex field at cell')
    expect(document.body.textContent).toContain('never opened, parsed or executed')
    // Nothing is selectable until a target is chosen.
    expect(button('Apply object edit')!.hasAttribute('disabled')).toBe(true)
    await chooseOption('Equation')
    await setEquationText('x+42')
    await clickButton('Apply object edit')
    expect(closed).toBe(1)
    expect(wordObjectTargets(editor.state.doc)[0].text).toBe('x+42')
    expect(editor.state.doc.textContent).toContain('Area ')
    expect(toasts().some(toast => toast.type === 'success' && /Save As/.test(toast.message))).toBe(true)
    // The edit is a normal transaction: it undoes without touching the binding.
    editor.commands.undo()
    expect(wordObjectTargets(editor.state.doc)[0].text).toBe('x+1')
  })

  it('refuses to apply into a document that is not a captured native DOCX', async () => {
    const editor = setup(false)
    await act(async () => { root.render(<NativeWordObjectDialog open onClose={() => undefined} />) })
    await chooseOption('Equation')
    await setEquationText('x+2')
    await clickButton('Apply object edit')
    expect(wordObjectTargets(editor.state.doc)[0].text).toBe('x+1')
    expect(toasts().some(toast => toast.type === 'error' && /native DOCX/.test(toast.message))).toBe(true)
  })

  it('refuses a document that changed after the dialog opened', async () => {
    const editor = setup()
    await act(async () => { root.render(<NativeWordObjectDialog open onClose={() => undefined} />) })
    await chooseOption('Equation')
    editor.commands.insertContent('Changed')
    const before = wordObjectTargets(editor.state.doc)[0].text
    await setEquationText('x+3')
    await clickButton('Apply object edit')
    expect(wordObjectTargets(editor.state.doc)[0].text).toBe(before)
    expect(toasts().some(toast => toast.type === 'error' && /document changed/.test(toast.message))).toBe(true)
  })

  it('refuses invalid equation text at the form level without a transaction', async () => {
    const editor = setup()
    await act(async () => { root.render(<NativeWordObjectDialog open onClose={() => undefined} />) })
    await chooseOption('Equation')
    await setEquationText('x\u0007+1')
    expect(document.body.textContent).toContain('invalid or exceeds its limit')
    expect(button('Apply object edit')!.hasAttribute('disabled')).toBe(true)
    await act(async () => { button('Apply object edit')!.dispatchEvent(new MouseEvent('click', { bubbles: true })) })
    expect(wordObjectTargets(editor.state.doc)[0].text).toBe('x+1')
    expect(toasts().length).toBe(0)
  })
})
