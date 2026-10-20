// @vitest-environment jsdom
/**
 * Control reachability test for the modern-comment resolve/reopen operation
 * in the native Word catalog dialog: the typed control builds exactly the
 * sealed `comment-status` operation and hands it to the native review
 * transport. Unit test of renderer behavior — not proof of the main-process
 * pipeline (see tests/main/ooxml-annotation-threads.test.ts).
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

const chooseOption = async (comboboxIndex: number, label: string) => {
  await act(async () => {
    const select = document.querySelectorAll('[role="combobox"]')[comboboxIndex] as HTMLElement
    select.dispatchEvent(new MouseEvent('mousedown', { bubbles: true }))
  })
  await act(async () => {
    const option = Array.from(document.querySelectorAll('[role="option"]'))
      .find(candidate => candidate.textContent === label) as HTMLElement
    expect(option, `option "${label}"`).toBeTruthy()
    option.dispatchEvent(new MouseEvent('click', { bubbles: true }))
  })
}

describe('NativeWordCatalogDialog modern-comment status control', () => {
  it('offers captured roots and classic comments through the typed status operation', async () => {
    setup()
    let closed = 0
    await act(async () => { root.render(<NativeWordCatalogDialog open onClose={() => { closed++ }} />) })
    await chooseOption(0, 'Resolve/reopen comment')
    await act(async () => {
      const select = document.querySelectorAll('[role="combobox"]')[1] as HTMLElement
      select.dispatchEvent(new MouseEvent('mousedown', { bubbles: true }))
    })
    const labels = Array.from(document.querySelectorAll('[role="option"]'))
      .map(option => option.textContent)
    expect(labels).toContain('comment-1 (open)')
    expect(labels).toContain('comment-2 (open)')
    await act(async () => {
      const option = Array.from(document.querySelectorAll('[role="option"]'))
        .find(candidate => candidate.textContent === 'comment-1 (open)') as HTMLElement
      option.dispatchEvent(new MouseEvent('click', { bubbles: true }))
    })
    const button = Array.from(document.querySelectorAll('button'))
      .find(candidate => candidate.textContent === 'Review native operation')!
    await act(async () => button.dispatchEvent(new MouseEvent('click', { bubbles: true })))
    await act(async () => { await Promise.resolve() })
    expect(closed).toBe(1)
    expect(prepare).toHaveBeenCalledTimes(1)
    expect(prepare.mock.calls[0][0]).toEqual({
      version: 1, domain: 'annotation',
      operation: { op: 'comment-status', id: 'comment-1', status: 'resolved' }
    })
  })

  it('prepares a classic comment resolution for main-owned thread bootstrap', async () => {
    prepare = vi.fn(async () => ({ status: 'prepared', documentId: 'doc-1', domain: 'annotation' }))
    ;(window as unknown as { wordapp: unknown }).wordapp = {
      ooxmlMutation: { prepare, cancel: vi.fn(async () => ({ cancelled: true })), apply: vi.fn() }
    }
    const classicOnly: WordAnnotations = {
      version: 1,
      comments: [{ ...annotationsFixture().comments[1], id: 'comment-9' }],
      revisions: []
    }
    useAppStore.setState({
      docTabs: [{ id: 'tab-1', documentId: 'doc-1' } as never],
      activeTabId: 'tab-1',
      editor: editorStub({ wordAnnotations: classicOnly }) as never,
      printPreviewOpen: false, chatSidebarOpen: false, toasts: []
    })
    container = document.createElement('div')
    document.body.appendChild(container)
    root = createRoot(container)
    await act(async () => { root.render(<NativeWordCatalogDialog open onClose={() => undefined} />) })
    await chooseOption(0, 'Resolve/reopen comment')
    await chooseOption(1, 'comment-9 (open)')
    const button = Array.from(document.querySelectorAll('button'))
      .find(candidate => candidate.textContent === 'Review native operation')!
    await act(async () => button.dispatchEvent(new MouseEvent('click', { bubbles: true })))
    expect(prepare.mock.calls[0][0].operation).toEqual({
      op: 'comment-status', id: 'comment-9', status: 'resolved'
    })
  })
})
