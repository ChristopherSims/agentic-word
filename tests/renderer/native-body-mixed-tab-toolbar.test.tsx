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
const unmount = () => {
  act(() => { root?.unmount(); editor?.destroy() })
  root = undefined; editor = undefined
  for (const element of elements.splice(0)) element.remove()
}
afterEach(() => {
  unmount()
  vi.restoreAllMocks()
})

const leftTabs = [{ position: 1440, alignment: 'left' }, { position: 2880, alignment: 'left' }]
const rightTabs = [{ position: 1440, alignment: 'right' }, { position: 2880, alignment: 'right' }]
const centerTabs = [{ position: 1440, alignment: 'center' }, { position: 2880, alignment: 'center' }]
const mixedTabs = [
  { position: 1440, alignment: 'left' },
  { position: 2160, alignment: 'center' },
  { position: 2880, alignment: 'right' }
]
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

describe('explicit mixed body-tab toolbar', () => {
  it('exposes the existing control and inserts an atom at a mixed left/center/right stop set', () => {
    const current = mount([paragraph(mixedTabs)])
    act(() => { current.commands.setTextSelection(7) })
    expect(button()).not.toBeNull()
    expect(button()!.getAttribute('aria-label')).toBe('Insert tab at explicit stop')
    expect(button()!.disabled).toBe(false)
    act(() => button()!.click())
    const body = editorJSON(current!).content!
    expect(body).toHaveLength(1)
    expect(body[0].content!.filter(node => node.type === 'wordTab')).toHaveLength(1)
    expect(body[0].content!.map(node => node.text ?? '').join('')).toBe('Before After')
    // The atom itself stays attributeless: stop kinds remain paragraph metadata
    // and layout stays measured, so no geometry attribute is stamped.
    const atom = body[0].content!.find(node => node.type === 'wordTab')!
    expect(Object.keys(atom.attrs ?? {})).toHaveLength(0)
    expect(body[0].attrs!.wordParagraphFormat.tabs).toEqual(mixedTabs)
    expect(current.getHTML()).not.toContain('data-word-body-tab-width')
  })

  it.each([
    { label: 'left then right', tabs: [leftTabs[0], rightTabs[1]] },
    { label: 'right then left', tabs: [rightTabs[0], leftTabs[1]] },
    { label: 'center then right', tabs: [centerTabs[0], rightTabs[1]] }
  ])('inserts at every two-kind mixture and keeps its stop metadata ($label)', ({ tabs }) => {
    const current = mount([paragraph(tabs)])
    act(() => { current.commands.setTextSelection(7) })
    expect(button()!.disabled).toBe(false)
    act(() => button()!.click())
    expect(tabsInDoc(current)).toBe(1)
    expect(editorJSON(current!).content![0].attrs!.wordParagraphFormat.tabs).toEqual(tabs)
    unmount()
  })

  it('leaves uniform left, right and center stops reachable (old uniforms unchanged)', () => {
    for (const tabs of [leftTabs, rightTabs, centerTabs]) {
      const current = mount([paragraph(tabs)])
      act(() => { current.commands.setTextSelection(7) })
      expect(button()!.disabled).toBe(false)
      act(() => button()!.click())
      expect(tabsInDoc(current)).toBe(1)
      act(() => { current.commands.undo() })
      expect(tabsInDoc(current)).toBe(0)
      unmount()
    }
  })

  it('undoes only the explicit mixed-tab insertion immediately after an external load', () => {
    const current = mount([paragraph(mixedTabs)])
    const loadedHtml = `<p data-word-format='${JSON.stringify({ version: 1, tabs: mixedTabs })}'>Loaded text</p>`
    act(() => {
      replaceEditorContent(current, loadedHtml)
      current.commands.setTextSelection(6)
    })
    const loaded = editorJSON(current!)
    expect(tabsInDoc(current)).toBe(0)
    expect(button()!.disabled).toBe(false)
    act(() => button()!.click())
    expect(tabsInDoc(current)).toBe(1)
    expect(editorJSON(current!).content![0].attrs!.wordParagraphFormat.tabs).toEqual(mixedTabs)
    act(() => { current.commands.undo() })
    expect(editorJSON(current!)).toEqual(loaded)
    expect(tabsInDoc(current)).toBe(0)
    act(() => { current.commands.redo() })
    expect(tabsInDoc(current)).toBe(1)
  })

  it('stays disabled for a mixed set carrying an unknown stop kind and changes nothing on click', () => {
    const current = mount([paragraph([leftTabs[0], { position: 2880, alignment: 'decimal' }])])
    act(() => { current.commands.setTextSelection(7) })
    expect(button()!.disabled).toBe(true)
    const before = editorJSON(current!)
    act(() => button()!.click())
    expect(editorJSON(current!)).toEqual(before)
  })

  it('changes nothing on click for a uniform decimal/bar set', () => {
    for (const alignment of ['decimal', 'bar']) {
      const current = mount([paragraph([{ position: 1440, alignment }])])
      act(() => { current.commands.setTextSelection(7) })
      expect(button()!.disabled).toBe(true)
      const before = editorJSON(current!)
      act(() => button()!.click())
      expect(editorJSON(current!)).toEqual(before)
      unmount()
    }
  })
})
