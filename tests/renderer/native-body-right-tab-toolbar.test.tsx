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
import { replaceEditorContent } from '../../src/renderer/utils/canonical-editor-content'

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

const rightFormat = { version: 1, tabs: [
  { position: 1440, alignment: 'right' }, { position: 2880, alignment: 'right' }
] }
const mixedFormat = { version: 1, tabs: [
  { position: 1440, alignment: 'left' }, { position: 2880, alignment: 'right' }
] }
const paragraph = (
  tabs: Array<{ position: number; alignment: string }>,
  content: JSONContent[] = [{ type: 'text', text: 'Before After' }]
): JSONContent => ({ type: 'paragraph', attrs: { wordParagraphFormat: { version: 1, tabs } }, content })

function mount(content: JSONContent[]) {
  // Only the deferred focus scroll needs real DOM metrics; native proof covers it.
  vi.spyOn(window, 'requestAnimationFrame').mockReturnValue(0)
  const element = document.createElement('div'), host = document.createElement('div')
  elements.push(element, host); document.body.append(element, host)
  editor = new Editor({ element, extensions: [StarterKit, ...CanonicalSchemaExtensions, WordSourceReferences],
    content: { type: 'doc', content } })
  useAppStore.setState({ inspectorOpen: false })
  root = createRoot(host)
  act(() => root!.render(<Toolbar editor={editor!} onOpen={() => {}} onNew={() => {}} onSave={() => {}} />))
  return editor
}
const button = () => document.querySelector<HTMLButtonElement>('[aria-label="Insert tab at explicit stop"]')
const tabsInDoc = (current: Editor) => editorJSON(current!).content!
  .flatMap(node => node.content ?? []).filter(node => node.type === 'wordTab').length

describe('explicit right body-tab toolbar', () => {
  it('exposes the existing accessible control and inserts an atom at right stops', () => {
    const current = mount([paragraph(rightFormat.tabs)])
    act(() => { current.commands.setTextSelection(7) })
    expect(button()).not.toBeNull()
    expect(button()!.getAttribute('aria-label')).toBe('Insert tab at explicit stop')
    expect(button()!.disabled).toBe(false)
    act(() => button()!.click())
    const body = editorJSON(current!).content!
    expect(body).toHaveLength(1)
    expect(body[0].content!.filter(node => node.type === 'wordTab')).toHaveLength(1)
    expect(body[0].content!.map(node => node.text ?? '').join('')).toBe('Before After')
    // The inserted atom carries no geometry attributes; layout stays measured.
    expect(current.getHTML()).not.toContain('data-word-body-tab-width')
  })

  it('undoes only the explicit right-tab insertion immediately after an external load', () => {
    const current = mount([paragraph(rightFormat.tabs)])
    const loadedHtml = `<p data-word-format='${JSON.stringify({ version: 1, tabs: rightFormat.tabs })}'>Loaded text</p>`
    act(() => {
      replaceEditorContent(current, loadedHtml)
      current.commands.setTextSelection(6)
    })
    const loaded = editorJSON(current!)
    expect(tabsInDoc(current)).toBe(0)
    act(() => button()!.click())
    expect(tabsInDoc(current)).toBe(1)
    act(() => { current.commands.undo() })
    expect(editorJSON(current!)).toEqual(loaded)
    expect(tabsInDoc(current)).toBe(0)
    act(() => { current.commands.redo() })
    expect(tabsInDoc(current)).toBe(1)
  })

  it('inserts at mixed left/right stops while preserving text and stop metadata', () => {
    const current = mount([paragraph(mixedFormat.tabs)])
    act(() => { current.commands.setTextSelection(7) })
    expect(button()!.disabled).toBe(false)
    act(() => button()!.click())
    const body = editorJSON(current!).content!
    expect(body).toHaveLength(1)
    expect(body[0].content!.filter(node => node.type === 'wordTab')).toHaveLength(1)
    expect(body[0].content!.map(node => node.text ?? '').join('')).toBe('Before After')
    expect(body[0].attrs!.wordParagraphFormat.tabs).toEqual(mixedFormat.tabs)
    expect(current.getHTML()).not.toContain('data-word-body-tab-width')
  })

  it('stays disabled for a mixed set carrying an unknown stop kind and changes nothing on click', () => {
    const unknownTabs = [
      { position: 1440, alignment: 'left' }, { position: 2880, alignment: 'decimal' }
    ]
    const current = mount([paragraph(unknownTabs)])
    act(() => { current.commands.setTextSelection(7) })
    expect(button()!.disabled).toBe(true)
    const before = editorJSON(current!)
    act(() => button()!.click())
    expect(editorJSON(current!)).toEqual(before)
  })
})
