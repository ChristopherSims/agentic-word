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

const leftDot = [{ position: 1440, alignment: 'left', leader: 'dot' }, { position: 2880, alignment: 'left', leader: 'dot' }]
const rightDot = [{ position: 1440, alignment: 'right', leader: 'dot' }, { position: 2880, alignment: 'right', leader: 'dot' }]
const centerDot = [{ position: 1440, alignment: 'center', leader: 'dot' }, { position: 2880, alignment: 'center', leader: 'dot' }]
const mixedDot = [
  { position: 1440, alignment: 'left', leader: 'dot' },
  { position: 2160, alignment: 'center' },
  { position: 2880, alignment: 'right', leader: 'none' }
]
const paragraph = (
  tabs: Array<{ position: number; alignment: string; leader?: string }>,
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
const assertNoDotGlyphs = (current: Editor) => {
  // The dot glyph is a layout concern owned by the measured leader run; it must
  // never surface as canonical text, node attrs or a measured width attribute.
  expect(current.getHTML()).not.toContain('data-word-body-tab-width')
  expect(current.getHTML()).not.toContain('data-word-tab-leader')
  expect(current.getHTML()).not.toMatch(/\.{2,}/)
  expect(JSON.stringify(editorJSON(current!))).not.toMatch(/\.{2,}/)
}

describe('explicit dot-leader body-tab toolbar', () => {
  it.each([
    { label: 'left', tabs: leftDot },
    { label: 'right', tabs: rightDot },
    { label: 'center', tabs: centerDot }
  ])('exposes the existing control and inserts a structural atom at $label dot-leader stops', ({ tabs }) => {
    const current = mount([paragraph(tabs)])
    act(() => { current.commands.setTextSelection(7) })
    expect(button()).not.toBeNull()
    expect(button()!.getAttribute('aria-label')).toBe('Insert tab at explicit stop')
    expect(button()!.disabled).toBe(false)
    act(() => button()!.click())
    const body = editorJSON(current!).content!
    expect(body).toHaveLength(1)
    expect(body[0].content!.filter(node => node.type === 'wordTab')).toHaveLength(1)
    // The original paragraph text is preserved; only the atom is structural.
    expect(body[0].content!.map(node => node.text ?? '').join('')).toBe('Before After')
    const atom = body[0].content!.find(node => node.type === 'wordTab')!
    expect(Object.keys(atom.attrs ?? {})).toHaveLength(0)
    // Stop-leader metadata stays on the paragraph format, unchanged.
    expect(body[0].attrs!.wordParagraphFormat.tabs).toEqual(tabs)
    assertNoDotGlyphs(current)
  })

  it('inserts at mixed dot/no-leader stops while preserving text and stop-leader metadata', () => {
    const current = mount([paragraph(mixedDot)])
    act(() => { current.commands.setTextSelection(7) })
    expect(button()!.disabled).toBe(false)
    act(() => button()!.click())
    const body = editorJSON(current!).content!
    expect(body).toHaveLength(1)
    expect(body[0].content!.filter(node => node.type === 'wordTab')).toHaveLength(1)
    expect(body[0].content!.map(node => node.text ?? '').join('')).toBe('Before After')
    expect(body[0].attrs!.wordParagraphFormat.tabs).toEqual(mixedDot)
    assertNoDotGlyphs(current)
  })

  it('undoes only the explicit dot-leader insertion immediately after an external load', () => {
    const current = mount([paragraph(leftDot)])
    const loadedHtml = `<p data-word-format='${JSON.stringify({ version: 1, tabs: leftDot })}'>Loaded text</p>`
    act(() => {
      replaceEditorContent(current, loadedHtml)
      current.commands.setTextSelection(6)
    })
    const loaded = editorJSON(current!)
    expect(tabsInDoc(current)).toBe(0)
    expect(editorJSON(current!).content![0].attrs!.wordParagraphFormat.tabs).toEqual(leftDot)
    expect(button()!.disabled).toBe(false)
    act(() => button()!.click())
    expect(tabsInDoc(current)).toBe(1)
    expect(editorJSON(current!).content![0].attrs!.wordParagraphFormat.tabs).toEqual(leftDot)
    assertNoDotGlyphs(current)
    act(() => { current.commands.undo() })
    expect(editorJSON(current!)).toEqual(loaded)
    expect(tabsInDoc(current)).toBe(0)
    act(() => { current.commands.redo() })
    expect(tabsInDoc(current)).toBe(1)
  })

  it.each(['hyphen', 'middleDot'])(
    'now exposes the same control for a %s leader and inserts only a structural atom', leader => {
      const tabs = [
        { position: 1440, alignment: 'left', leader },
        { position: 2880, alignment: 'right', leader: 'dot' }
      ]
      const current = mount([paragraph(tabs)])
      act(() => { current.commands.setTextSelection(7) })
      expect(button()!.getAttribute('aria-label')).toBe('Insert tab at explicit stop')
      expect(button()!.disabled).toBe(false)
      act(() => button()!.click())
      expect(tabsInDoc(current)).toBe(1)
      expect(editorJSON(current!).content![0].attrs!.wordParagraphFormat.tabs).toEqual(tabs)
      expect(editorJSON(current!).content![0].content!.map(node => node.text ?? '').join('')).toBe('Before After')
      assertNoDotGlyphs(current)
    })

  it.each(['unproven', 'wave'])(
    'stays disabled for a %s leader and changes nothing on click', leader => {
      const current = mount([paragraph([{ position: 1440, alignment: 'left', leader }, { position: 2880, alignment: 'right', leader: 'dot' }])])
      act(() => { current.commands.setTextSelection(7) })
      expect(button()!.disabled).toBe(true)
      const before = editorJSON(current!)
      act(() => button()!.click())
      expect(editorJSON(current!)).toEqual(before)
    })

  it('leaves old uniform and mixed no-leader/none stops reachable (unchanged behavior)', () => {
    const noneLeft = [{ position: 1440, alignment: 'left', leader: 'none' }, { position: 2880, alignment: 'left' }]
    const noLeaderMixed = [{ position: 1440, alignment: 'left' }, { position: 2880, alignment: 'right' }]
    for (const tabs of [noneLeft, noLeaderMixed]) {
      const current = mount([paragraph(tabs)])
      act(() => { current.commands.setTextSelection(7) })
      expect(button()!.disabled).toBe(false)
      act(() => button()!.click())
      expect(tabsInDoc(current)).toBe(1)
      expect(editorJSON(current!).content![0].attrs!.wordParagraphFormat.tabs).toEqual(tabs)
      act(() => { current.commands.undo() })
      expect(tabsInDoc(current)).toBe(0)
      unmount()
    }
  })
})
