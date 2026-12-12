// @vitest-environment jsdom
import React, { act } from 'react'
import { createRoot } from 'react-dom/client'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { Editor } from '@tiptap/core'
import StarterKit from '../../src/shared/editor-starter-kit'
import { TabBar } from '../../src/renderer/components/TabBar'
import { SpellCheckPanel } from '../../src/renderer/components/SpellCheckPanel'
import { useAppStore } from '../../src/renderer/store/app-store'
import { importDocument, newDocument, openDocument, saveActiveDocument, showOpenedDocument } from '../../src/renderer/utils/document-persistence'
import { importTextFile } from '../../src/renderer/utils/multi-format-import'

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true
const state = useAppStore.getState
const container = document.createElement('div')
let root: ReturnType<typeof createRoot>
const file = { openDialog: vi.fn(async () => null), saveFile: vi.fn(async () => ({ success: true })) }

beforeEach(() => {
  document.body.appendChild(container)
  root = createRoot(container)
  vi.stubGlobal('wordapp', { file })
  useAppStore.setState({
    activeTabId: 'a', currentFilePath: null, documentTitle: 'Untitled', documentContent: '<p></p>', isDirty: false,
    docTabs: [{ id: 'a', title: 'Untitled', filePath: null, content: '<p></p>', documentId: 'blank', isDirty: false }]
  })
})

afterEach(async () => {
  await act(async () => root.unmount())
  state().editor?.destroy()
  useAppStore.setState({ editor: null })
  container.remove()
  localStorage.clear()
  vi.unstubAllGlobals()
})

it('reuses pristine blanks but never replaces a saved file or dirty draft, even if empty', async () => {
  newDocument()
  expect(state().docTabs).toHaveLength(1)
  const before = state().getActiveDocumentId()
  importDocument('<p>import</p>')
  expect(state().docTabs).toHaveLength(1)
  expect(state().getActiveDocumentId()).not.toBe(before)
  expect(state()).toMatchObject({ currentFilePath: null, isDirty: true })
  const imported = state().activeTabId
  await openDocument()
  expect(state().activeTabId).toBe(imported)
  expect(await saveActiveDocument('save-as', 'first.html')).toBe(true)
  importDocument('<p>second</p>')
  expect(state().docTabs).toHaveLength(2)
  expect(state().currentFilePath).toBeNull()
  state().setDocumentContent('<p></p>')
  newDocument()
  expect(state().docTabs).toHaveLength(3)
  showOpenedDocument({ filePath: 'empty.html', content: '<p></p>' })
  expect(state().docTabs).toHaveLength(3)
  newDocument()
  expect(state().docTabs).toHaveLength(4)
  state().switchDocTab(imported)
  expect(state()).toMatchObject({ currentFilePath: 'first.html', documentContent: '<p>import</p>', isDirty: false })
})

it('imports heading and strong nodes and preserves intentional plain text', () => {
  const source = '# Example heading\n\nA **bold** phrase. <tag>'
  const editor = new Editor({ extensions: [StarterKit], content: importTextFile('test.md', source).content })
  try {
    expect(editor.view.dom.querySelector('h1')?.textContent).toBe('Example heading')
    expect(editor.view.dom.querySelector('strong')?.textContent).toBe('bold')
    editor.commands.setContent(importTextFile('test.TXT', source).content)
    expect(editor.view.dom.querySelector('h1,strong')).toBeNull()
    expect(editor.getText()).toContain('A **bold** phrase. <tag>')
  } finally { editor.destroy() }
})

it('names close buttons for similar titles and keeps the dirty document on Cancel', async () => {
  state().setDocumentContent('<p>draft</p>')
  state().addDocTab({ title: 'Untitled 2', filePath: null, content: '', isDirty: false })
  await act(async () => root.render(<TabBar />))
  expect(container.querySelector('[aria-label="Close Untitled 2"]')).toBeTruthy()
  await act(async () => container.querySelector<HTMLButtonElement>('[aria-label="Close Untitled"]')!.click())
  await act(async () => Array.from(document.querySelectorAll('button')).find(b => b.textContent === 'Cancel')!.click())
  expect(state().docTabs[0]).toMatchObject({ content: '<p>draft</p>', isDirty: true })
})

it.each([['auto', 'us'], ['eu', 'eu'], ['unknown', 'us'], ['local', 'local']])('normalizes stored region %s', (stored, expected) => {
  localStorage.setItem('aw-dataResidency', JSON.stringify(stored))
  state().loadAllSettings()
  expect(state().dataResidency).toBe(expected)
})

it('corrects only the requested marked occurrence via an undoable transaction and refuses stale matches', async () => {
  const editor = new Editor({ extensions: [StarterKit], content: '<p>helo</p><p><strong>helo</strong></p>' })
  useAppStore.setState({ editor, spellCheckPanelOpen: true })
  await act(async () => root.render(<SpellCheckPanel />))
  await act(async () => Array.from(container.querySelectorAll('button')).find(b => b.textContent === 'Check Document')!.click())
  const suggestions = () => Array.from(container.querySelectorAll<HTMLButtonElement>('.btn-suggestion')).filter(b => b.textContent === 'hello')
  expect(suggestions()).toHaveLength(2)
  await act(async () => suggestions()[1].click())
  expect(editor.getHTML()).toBe('<p>helo</p><p><strong>hello</strong></p>')
  expect(editor.commands.undo()).toBe(true)
  await act(async () => suggestions()[0].click())
  expect(editor.getHTML()).toBe('<p>helo</p><p><strong>helo</strong></p>')
  expect(state().toasts.at(-1)?.message).toContain('changed')
})
