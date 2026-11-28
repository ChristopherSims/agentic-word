// @vitest-environment jsdom
import React, { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { Editor } from '@tiptap/core'
import StarterKit from '../../src/shared/editor-starter-kit'
import { CanonicalSchemaExtensions } from '../../src/shared/canonical-schema'
import { PageBreak } from '../../src/renderer/extensions'
import { useAppStore } from '../../src/renderer/store/app-store'
import { Toolbar } from '../../src/renderer/components/Toolbar'
import { replaceEditorContent } from '../../src/renderer/utils/canonical-editor-content'

vi.mock('../../src/renderer/components/NativeAnchoredDrawingDialog', () => ({ NativeAnchoredDrawingDialog: () => null }))
vi.mock('../../src/renderer/components/NativeWordObjectDialog', () => ({ NativeWordObjectDialog: () => null }))

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true
let root: Root | undefined
let editor: Editor | undefined
const elements: HTMLElement[] = []
afterEach(() => {
  act(() => { root?.unmount(); editor?.destroy() })
  root = undefined
  editor = undefined
  for (const element of elements.splice(0)) element.remove()
  vi.restoreAllMocks()
})

function mount(content: string) {
  // jsdom cannot measure the deferred focus scroll. Native tests cover focus.
  vi.spyOn(window, 'requestAnimationFrame').mockReturnValue(0)
  const element = document.createElement('div')
  const host = document.createElement('div')
  elements.push(element, host)
  document.body.append(element, host)
  editor = new Editor({
    element,
    extensions: [StarterKit, PageBreak, ...CanonicalSchemaExtensions.filter(extension => extension.name !== 'pageBreak')],
    content
  })
  useAppStore.setState({ inspectorOpen: false })
  root = createRoot(host)
  act(() => root!.render(<Toolbar editor={editor!} onOpen={() => {}} onNew={() => {}} onSave={() => {}} />))
  return editor
}
const inlineButton = () => document.querySelector<HTMLButtonElement>('[aria-label="Insert page break within paragraph"]')!

describe('inline page-break toolbar', () => {
  it('inserts a real inline atom without splitting the body paragraph', () => {
    const current = mount('<p>First second</p>')
    act(() => { current.commands.setTextSelection(6) })
    expect(inlineButton().disabled).toBe(false)
    act(() => inlineButton().click())
    const content = current.getJSON().content!
    expect(content).toHaveLength(1)
    expect(content[0].type).toBe('paragraph')
    expect(content[0].content!.filter(node => node.type === 'inlinePageBreak')).toHaveLength(1)
    expect(current.state.doc.textContent).toBe('First second')
  })

  it('updates eligibility on a selection-only move into an unsupported context', () => {
    const current = mount('<p>Body</p><blockquote><p>Nested</p></blockquote>')
    expect(inlineButton().disabled).toBe(false)
    const before = current.getJSON()
    act(() => { current.commands.setTextSelection(current.state.doc.firstChild!.nodeSize + 2) })
    expect(inlineButton().disabled).toBe(true)
    act(() => inlineButton().click())
    expect(current.getJSON()).toEqual(before)
  })

  it('undoes only the explicit insertion immediately after an external document load', () => {
    const current = mount('<p></p>')
    act(() => {
      replaceEditorContent(current, '<p>Loaded text</p>')
      current.commands.setTextSelection(5)
    })
    const loaded = current.getJSON()
    act(() => inlineButton().click())
    expect(current.getHTML()).toContain('data-inline-page-break')
    act(() => { current.commands.undo() })
    expect(current.getJSON()).toEqual(loaded)
    act(() => { current.commands.redo() })
    expect(current.getHTML()).toContain('data-inline-page-break')
  })

  it('keeps the existing page-break button as a block-level operation', () => {
    const current = mount('<p>Body</p>')
    const legacy = document.querySelector<HTMLButtonElement>('[aria-label="Page Break (Ctrl+Enter)"]')
    expect(legacy).not.toBeNull()
    act(() => legacy!.click())
    expect(current.getJSON().content!.some(node => node.type === 'pageBreak')).toBe(true)
    expect(current.getHTML()).not.toContain('data-inline-page-break')
  })
})
