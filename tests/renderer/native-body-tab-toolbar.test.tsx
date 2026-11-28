// @vitest-environment jsdom
import { editorJSON } from '../helpers/editor-json'
import React, { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { Editor, type JSONContent } from '@tiptap/core'
import StarterKit from '../../src/shared/editor-starter-kit'
import { CanonicalSchemaExtensions } from '../../src/shared/canonical-schema'
import { WordSourceReferences } from '../../src/shared/word-fidelity'
import { useAppStore } from '../../src/renderer/store/app-store'
import { Toolbar } from '../../src/renderer/components/Toolbar'

vi.mock('../../src/renderer/components/NativeAnchoredDrawingDialog', () => ({ NativeAnchoredDrawingDialog: () => null }))
vi.mock('../../src/renderer/components/NativeWordObjectDialog', () => ({ NativeWordObjectDialog: () => null }))
;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true
let editor: Editor | undefined
let root: Root | undefined
const elements: HTMLElement[] = []
afterEach(() => {
  act(() => { root?.unmount(); editor?.destroy() })
  root = undefined; editor = undefined
  for (const element of elements.splice(0)) element.remove()
  vi.restoreAllMocks()
})
const format = { version: 1, tabs: [
  { position: 1440, alignment: 'left' }, { position: 2880, alignment: 'left' }
] }
const CHECKSUM = 'sha256:' + 'a'.repeat(64)
const STALE_CHECKSUM = 'sha256:' + 'b'.repeat(64)
const STYLES = { version: 1, checksum: CHECKSUM, defaultParagraphStyleId: null, defaultCharacterStyleId: null, styles: [] }
const inheritedBodyTabs = {
  version: 1, stylesChecksum: CHECKSUM, paragraphStyleId: 'Normal',
  inheritedStops: [{ position: 1440, alignment: 'left' }, { position: 2880, alignment: 'left' }]
}
const paragraph = (content: JSONContent[] = [{ type: 'text', text: 'Before After' }]): JSONContent =>
  ({ type: 'paragraph', attrs: { wordParagraphFormat: format }, content })
const styledParagraph = (content: JSONContent[] = [{ type: 'text', text: 'Before After' }]): JSONContent =>
  ({ type: 'paragraph', attrs: {
    wordStyleId: 'Normal', wordStyleDisplay: { version: 1, bodyTabs: inheritedBodyTabs }
  }, content })
function mount(content: JSONContent[], docAttrs: Record<string, unknown> = {}) {
  // Only the deferred focus scroll needs real DOM metrics; native proof covers it.
  vi.spyOn(window, 'requestAnimationFrame').mockReturnValue(0)
  const element = document.createElement('div'), host = document.createElement('div')
  elements.push(element, host); document.body.append(element, host)
  editor = new Editor({ element, extensions: [StarterKit, ...CanonicalSchemaExtensions, WordSourceReferences],
    content: { type: 'doc', attrs: docAttrs, content } })
  useAppStore.setState({ inspectorOpen: false })
  root = createRoot(host)
  act(() => root!.render(<Toolbar editor={editor!} onOpen={() => {}} onNew={() => {}} onSave={() => {}} />))
  return editor
}
const button = () => document.querySelector<HTMLButtonElement>('[aria-label="Insert tab at explicit stop"]')!
describe('explicit body-tab toolbar', () => {
  it('inserts with clear definitions, preserves direct metadata and keeps undo isolated', () => {
    const node = styledParagraph()
    node.attrs!.wordParagraphFormat = { version: 1, tabs: [{ position: 1440, alignment: 'clear' }] }
    const current = mount([node], { wordStyles: STYLES })
    act(() => { current.commands.setTextSelection(7) })
    const before = editorJSON(current!)
    expect(button().disabled).toBe(false)
    act(() => button().click())
    expect(editorJSON(current!).content![0].attrs).toEqual(before.content![0].attrs)
    expect(editorJSON(current!).content![0].content!.filter(node => node.type === 'wordTab')).toHaveLength(1)
    expect(button().disabled).toBe(true)
    act(() => { current.commands.undo() })
    expect(editorJSON(current!)).toEqual(before)
    act(() => { current.commands.redo() })
    expect(editorJSON(current!).content![0].content!.filter(node => node.type === 'wordTab')).toHaveLength(1)
  })
  it('inserts an inline atom at configured stops without changing paragraph text', () => {
    const current = mount([paragraph()])
    act(() => { current.commands.setTextSelection(7) })
    expect(button().disabled).toBe(false)
    act(() => button().click())
    const body = editorJSON(current!).content!
    expect(body).toHaveLength(1)
    expect(body[0].content!.filter(node => node.type === 'wordTab')).toHaveLength(1)
    expect(body[0].content!.map(node => node.text ?? '').join('')).toBe('Before After')
  })
  it('updates eligibility on selection-only moves into a nested paragraph', () => {
    const current = mount([paragraph(), { type: 'blockquote', content: [paragraph()] }])
    expect(button().disabled).toBe(false)
    const before = editorJSON(current!)
    act(() => { current.commands.setTextSelection(current.state.doc.firstChild!.nodeSize + 2) })
    expect(button().disabled).toBe(true)
    act(() => button().click())
    expect(editorJSON(current!)).toEqual(before)
  })
  it('enforces the stop budget but permits replacement of a selected tab', () => {
    const current = mount([paragraph([
      { type: 'text', text: 'A' }, { type: 'wordTab' }, { type: 'text', text: 'B' }, { type: 'wordTab' }
    ])])
    expect(button().disabled).toBe(true)
    const before = editorJSON(current!)
    act(() => { current.commands.setTextSelection({ from: 2, to: 3 }) })
    expect(button().disabled).toBe(false)
    act(() => button().click())
    expect(editorJSON(current!)).toEqual(before)
  })
  it('inserts into a styled paragraph with a bound inherited context without changing text', () => {
    const current = mount([styledParagraph()], { wordStyles: STYLES })
    act(() => { current.commands.setTextSelection(7) })
    expect(button().disabled).toBe(false)
    act(() => button().click())
    const body = editorJSON(current!).content!
    expect(body[0].content!.filter(node => node.type === 'wordTab')).toHaveLength(1)
    expect(body[0].content!.map(node => node.text ?? '').join('')).toBe('Before After')
  })
  it('disables insertion when the inherited context is stale or unbound', () => {
    const stale = mount([styledParagraph()], { wordStyles: { ...STYLES, checksum: STALE_CHECKSUM } })
    act(() => { stale.commands.setTextSelection(7) })
    expect(button().disabled).toBe(true)
    const missing = mount([styledParagraph()])
    act(() => { missing.commands.setTextSelection(7) })
    expect(button().disabled).toBe(true)
    const mismatch = mount([{ type: 'paragraph', attrs: {
      wordStyleId: 'Other', wordStyleDisplay: { version: 1, bodyTabs: inheritedBodyTabs }
    }, content: [{ type: 'text', text: 'Before After' }] }], { wordStyles: STYLES })
    act(() => { mismatch.commands.setTextSelection(7) })
    expect(button().disabled).toBe(true)
  })
})
