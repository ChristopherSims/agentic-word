// @vitest-environment jsdom
import { editorJSON } from '../helpers/editor-json'
import { afterEach, describe, expect, it } from 'vitest'
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { Editor } from '@tiptap/core'
import StarterKit from '../../src/shared/editor-starter-kit'
import { PortableTable } from '../../src/shared/portable-table'
import TableRow from '@tiptap/extension-table-row'
import TableCell from '@tiptap/extension-table-cell'
import TableHeader from '@tiptap/extension-table-header'
import { FootnoteReference, FootnoteContent, FootnotesSection } from '../../src/renderer/components/Footnotes'
import { WordNoteBody } from '../../src/shared/word-fidelity'

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true
let editor: Editor
let root: Root
let container: HTMLDivElement

async function mount(body?: 'footnoteContent' | 'wordNoteBody') {
  const bodyNode = body === 'wordNoteBody'
    ? { type: body, attrs: { id: 'fn-owned', kind: 'footnote' },
      content: [{ type: 'paragraph', content: [{ type: 'text', text: 'Native body' }] }] }
    : { type: body, attrs: { id: 'fn-owned' }, content: [{ type: 'text', text: 'Native body' }] }
  editor = new Editor({
    extensions: [StarterKit, PortableTable, TableRow, TableCell, TableHeader,
      FootnoteReference.extend({ addNodeView: () => () => ({ dom: document.createElement('footnote-reference') }) }),
      FootnoteContent, WordNoteBody],
    content: { type: 'doc', content: [{ type: 'paragraph', content: [{
      type: 'footnoteReference', attrs: { id: 'fn-owned', number: 1, content: 'Legacy text' }
    }] }, ...(body ? [bodyNode] : [])] }
  })
  container = document.createElement('div')
  document.body.appendChild(container)
  root = createRoot(container)
  await act(async () => { root.render(<FootnotesSection editor={editor} />) })
}

afterEach(async () => {
  await act(async () => { root?.unmount(); editor?.destroy() })
  container?.remove()
})

describe('footnote panel authority', () => {
  for (const body of ['footnoteContent', 'wordNoteBody'] as const) {
    it(`navigates to ${body} without editing ignored reference text`, async () => {
      await mount(body)
      const before = editorJSON(editor!)
      expect(container.querySelector('[contenteditable]')).toBeNull()
      const button = container.querySelector('button')!
      expect(button.textContent).toBe('Edit note body')
      await act(async () => { button.dispatchEvent(new MouseEvent('click', { bubbles: true })) })
      expect(editorJSON(editor!)).toEqual(before)
      expect(editor.state.selection.$from.parent.textContent).toBe('Native body')
    })
  }

  it('keeps the reference-only authoring path editable', async () => {
    await mount()
    const text = container.querySelector<HTMLElement>('[contenteditable]')!
    expect(text.textContent).toBe('Legacy text')
    await act(async () => {
      text.textContent = 'Authored note'
      text.dispatchEvent(new FocusEvent('focusout', { bubbles: true }))
    })
    expect(editorJSON(editor!).content![0].content![0].attrs!.content).toBe('Authored note')
  })
})
