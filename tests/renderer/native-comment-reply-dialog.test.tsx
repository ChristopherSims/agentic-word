// @vitest-environment jsdom
/**
 * Control reachability test for reply creation in the native Word catalog
 * dialog: the typed control builds exactly the sealed `comment-reply`
 * operation (no anchors, exact parent identity) and hands it to the native
 * review transport. Unit test of renderer behavior — the main-process
 * pipeline is covered by tests/main/ooxml-structural-annotation-ops.test.ts.
 */
import { describe, expect, it, afterEach, vi } from 'vitest'
import { createRoot, type Root } from 'react-dom/client'
import { act } from 'react'
import { NativeWordCatalogDialog } from '../../src/renderer/components/NativeWordCatalogDialog'
import { useAppStore } from '../../src/renderer/store/app-store'
import type { WordAnnotations } from '../../src/shared/ooxml-annotations'

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

const annotationsFixture = (): WordAnnotations => ({
  version: 1,
  comments: [{
    id: 'comment-1', sourceId: '0', author: 'Ada', initials: null, date: null,
    status: 'open', text: 'Threaded native comment', editableBody: true, bodyChecksum: null,
    anchors: [{ blockId: 'blk-1', start: 0, end: 5 }],
    thread: { paraId: '1A2B3C4D', paraIdParent: null, done: false }
  }, {
    id: 'comment-2', sourceId: '1', author: 'Bob', initials: null, date: null,
    status: 'open', text: 'Classic native comment', editableBody: true, bodyChecksum: null,
    anchors: [{ blockId: 'blk-1', start: 1, end: 3 }],
    thread: null
  }],
  revisions: []
})

function editorStub(attrs: Record<string, unknown>) {
  return {
    state: {
      get doc() { return { attrs } },
      selection: { $from: { parent: { type: { name: 'paragraph' } } } }
    },
    commands: { command: (fn: (helpers: { tr: { setDocAttribute: () => void } }) => boolean) =>
      fn({ tr: { setDocAttribute: () => undefined } }) }
  }
}

let container: HTMLDivElement
let root: Root
let prepare: ReturnType<typeof vi.fn>

function setup() {
  prepare = vi.fn(async () => ({ status: 'prepared', documentId: 'doc-1', domain: 'annotation' }))
  ;(window as unknown as { wordapp: unknown }).wordapp = {
    ooxmlMutation: { prepare, cancel: vi.fn(async () => ({ cancelled: true })), apply: vi.fn() }
  }
  useAppStore.setState({
    docTabs: [{ id: 'tab-1', documentId: 'doc-1' } as never],
    activeTabId: 'tab-1',
    editor: editorStub({ wordAnnotations: annotationsFixture() }) as never,
    printPreviewOpen: false,
    chatSidebarOpen: false,
    toasts: []
  })
  container = document.createElement('div')
  document.body.appendChild(container)
  root = createRoot(container)
}

afterEach(async () => {
  await act(async () => root.unmount())
  container.remove()
  useAppStore.setState({ editor: null, docTabs: [], activeTabId: undefined, toasts: [], printPreviewOpen: false })
  delete (window as unknown as { wordapp?: unknown }).wordapp
})

const openOption = async (comboboxIndex: number) => {
  await act(async () => {
    const select = document.querySelectorAll('[role="combobox"]')[comboboxIndex] as HTMLElement
    select.dispatchEvent(new MouseEvent('mousedown', { bubbles: true }))
  })
  return Array.from(document.querySelectorAll('[role="option"]')) as HTMLElement[]
}

const chooseOption = async (comboboxIndex: number, label: string) => {
  const options = await openOption(comboboxIndex)
  const option = options.find(candidate => candidate.textContent === label) as HTMLElement
  expect(option, `option "${label}"`).toBeTruthy()
  await act(async () => option.dispatchEvent(new MouseEvent('click', { bubbles: true })))
}

const setTextarea = async (labelText: string, value: string) => {
  const label = Array.from(document.querySelectorAll('label'))
    .find(candidate => candidate.textContent === labelText) as HTMLLabelElement | undefined
  expect(label, `field "${labelText}"`).toBeTruthy()
  await act(async () => {
    const textarea = document.getElementById(label!.htmlFor) as HTMLTextAreaElement
    expect(textarea.tagName).toBe('TEXTAREA')
    const setter = Object.getOwnPropertyDescriptor(window.HTMLTextAreaElement.prototype, 'value')!.set!
    setter.call(textarea, value)
    textarea.dispatchEvent(new Event('input', { bubbles: true }))
  })
}

describe('NativeWordCatalogDialog reply control', () => {
  it('offers captured-thread and classic comments and prepares the typed reply operation', async () => {
    setup()
    let closed = 0
    await act(async () => { root.render(<NativeWordCatalogDialog open onClose={() => { closed++ }} />) })
    await chooseOption(0, 'Reply to comment (thread)')
    const options = await openOption(1)
    const labels = options.map(option => option.textContent)
    expect(labels.some(label => label?.startsWith('comment-1'))).toBe(true)
    // Classic comments are offered too: the main process bootstraps their
    // single-paragraph thread identity deterministically.
    expect(labels.some(label => label?.startsWith('comment-2'))).toBe(true)
    expect(labels.find(label => label?.startsWith('comment-2'))).toContain('(classic)')
    const target = options.find(candidate => candidate.textContent?.startsWith('comment-1')) as HTMLElement
    await act(async () => target.dispatchEvent(new MouseEvent('click', { bubbles: true })))
    await setTextarea('Reply text', 'Answer')
    const button = Array.from(document.querySelectorAll('button'))
      .find(candidate => candidate.textContent === 'Review native operation')!
    await act(async () => button.dispatchEvent(new MouseEvent('click', { bubbles: true })))
    await act(async () => { await Promise.resolve() })
    expect(closed).toBe(1)
    expect(prepare).toHaveBeenCalledTimes(1)
    const request = prepare.mock.calls[0][0] as { operation: Record<string, unknown> }
    expect(request.operation).toMatchObject({
      op: 'comment-reply', parentId: 'comment-1', author: null, initials: null, date: null, text: 'Answer'
    })
    expect(String(request.operation.id)).toMatch(/^comment-[a-z0-9]+$/)
  })

  it('prepares a reply to a classic comment through the same typed operation', async () => {
    setup()
    let closed = 0
    await act(async () => { root.render(<NativeWordCatalogDialog open onClose={() => { closed++ }} />) })
    await chooseOption(0, 'Reply to comment (thread)')
    await chooseOption(1, 'comment-2 (classic) (open)')
    await setTextarea('Reply text', 'Answer')
    const button = Array.from(document.querySelectorAll('button'))
      .find(candidate => candidate.textContent === 'Review native operation')!
    await act(async () => button.dispatchEvent(new MouseEvent('click', { bubbles: true })))
    await act(async () => { await Promise.resolve() })
    expect(closed).toBe(1)
    const request = prepare.mock.calls[0][0] as { operation: Record<string, unknown> }
    expect(request.operation).toMatchObject({ op: 'comment-reply', parentId: 'comment-2', text: 'Answer' })
  })

  it('explains when there is no comment to answer', async () => {
    setup()
    const empty: WordAnnotations = { version: 1, comments: [], revisions: [] }
    useAppStore.setState({ editor: editorStub({ wordAnnotations: empty }) as never })
    await act(async () => { root.render(<NativeWordCatalogDialog open onClose={() => undefined} />) })
    await chooseOption(0, 'Reply to comment (thread)')
    expect(document.body.textContent).toContain('No imported comments')
  })
})

/** Root A, leaf reply B, non-leaf reply D (with child E) and one classic comment. */
const reanchorFixture = (): WordAnnotations => ({
  version: 1,
  comments: [
    { id: 'comment-1', sourceId: '0', author: 'Ada', initials: null, date: null, status: 'open', text: 'Root', editableBody: true, bodyChecksum: null, anchors: [{ blockId: 'blk-1', start: 0, end: 3 }], thread: { paraId: '1A2B3C4D', paraIdParent: null, done: false } },
    { id: 'comment-2', sourceId: '1', author: 'Ada', initials: null, date: null, status: 'open', text: 'Classic', editableBody: true, bodyChecksum: null, anchors: [{ blockId: 'blk-1', start: 3, end: 6 }], thread: null },
    { id: 'comment-3', sourceId: '2', author: 'Bea', initials: null, date: null, status: 'open', text: 'Leaf reply', editableBody: true, bodyChecksum: null, anchors: [], thread: { paraId: '1A2B3C4E', paraIdParent: '1A2B3C4D', done: false } },
    { id: 'comment-4', sourceId: '3', author: 'Cid', initials: null, date: null, status: 'open', text: 'Non-leaf reply', editableBody: true, bodyChecksum: null, anchors: [], thread: { paraId: '1A2B3C4F', paraIdParent: '1A2B3C4D', done: false } },
    { id: 'comment-5', sourceId: '4', author: 'Cid', initials: null, date: null, status: 'open', text: 'Deep leaf', editableBody: true, bodyChecksum: null, anchors: [], thread: { paraId: '1A2B3C50', paraIdParent: '1A2B3C4F', done: false } }
  ],
  revisions: []
})

describe('NativeWordCatalogDialog reanchor control', () => {
  it('offers every captured reply and captured parents outside the moved subtree', async () => {
    setup()
    useAppStore.setState({ editor: editorStub({ wordAnnotations: reanchorFixture() }) as never })
    let closed = 0
    await act(async () => { root.render(<NativeWordCatalogDialog open onClose={() => { closed++ }} />) })
    await chooseOption(0, 'Reanchor reply (thread linkage)')
    const replyOptions = await openOption(1)
    const replyLabels = replyOptions.map(option => option.textContent ?? '')
    expect(replyLabels.some(label => label.startsWith('comment-3'))).toBe(true)
    expect(replyLabels.some(label => label.startsWith('comment-5'))).toBe(true)
    // A non-leaf reply is offered: its captured subtree moves with it.
    expect(replyLabels.some(label => label.startsWith('comment-4'))).toBe(true)
    const leaf = replyOptions.find(option => option.textContent?.startsWith('comment-3')) as HTMLElement
    await act(async () => leaf.dispatchEvent(new MouseEvent('click', { bubbles: true })))

    const parentOptions = await openOption(2)
    const parentLabels = parentOptions.map(option => option.textContent ?? '')
    // The reply's current parent is a no-op and stays out of the picker.
    expect(parentLabels.some(label => label.startsWith('comment-1'))).toBe(false)
    // Classic comments carry no captured thread.
    expect(parentLabels.some(label => label.startsWith('comment-2'))).toBe(false)
    // Another reply is a valid new parent when its own chain is captured.
    expect(parentLabels.some(label => label.startsWith('comment-4'))).toBe(true)
    const parent = parentOptions.find(option => option.textContent?.startsWith('comment-4')) as HTMLElement
    await act(async () => parent.dispatchEvent(new MouseEvent('click', { bubbles: true })))

    const button = Array.from(document.querySelectorAll('button'))
      .find(candidate => candidate.textContent === 'Review native operation')!
    await act(async () => button.dispatchEvent(new MouseEvent('click', { bubbles: true })))
    await act(async () => { await Promise.resolve() })
    expect(closed).toBe(1)
    expect(prepare).toHaveBeenCalledTimes(1)
    const request = prepare.mock.calls[0][0] as { operation: Record<string, unknown> }
    expect(request.operation).toEqual({ op: 'comment-reanchor', id: 'comment-3', parentId: 'comment-4' })
  })

  it('excludes the moved subtree from the parent picker for non-leaf replies', async () => {
    setup()
    useAppStore.setState({ editor: editorStub({ wordAnnotations: reanchorFixture() }) as never })
    await act(async () => { root.render(<NativeWordCatalogDialog open onClose={() => undefined} />) })
    await chooseOption(0, 'Reanchor reply (thread linkage)')
    // Select the non-leaf reply D (comment-4); its child E hangs from it.
    await chooseOption(1, 'comment-4 (parent 1A2B3C4D)')
    const parentOptions = await openOption(2)
    const parentLabels = parentOptions.map(option => option.textContent ?? '')
    // The current parent (root A) is a no-op and stays out; the sibling leaf
    // reply is a valid new parent; the reply itself and its own subtree (deep
    // leaf E) stay out — reanchoring onto them would create a cycle.
    expect(parentLabels.some(label => label.startsWith('comment-1'))).toBe(false)
    expect(parentLabels.some(label => label.startsWith('comment-3'))).toBe(true)
    expect(parentLabels.some(label => label.startsWith('comment-4'))).toBe(false)
    expect(parentLabels.some(label => label.startsWith('comment-5'))).toBe(false)
  })

  it('explains when no captured reply can be reanchored', async () => {
    setup()
    const rootOnly: WordAnnotations = { version: 1, comments: [reanchorFixture().comments[0]], revisions: [] }
    useAppStore.setState({ editor: editorStub({ wordAnnotations: rootOnly }) as never })
    await act(async () => { root.render(<NativeWordCatalogDialog open onClose={() => undefined} />) })
    await chooseOption(0, 'Reanchor reply (thread linkage)')
    expect(document.body.textContent).toContain('No reanchorable reply')
  })
})
