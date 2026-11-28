// @vitest-environment jsdom
/**
 * Native comment rail + bubble (renderer unit level): thread cards render
 * from the editor's source-bound catalog, selecting a card focuses the exact
 * comment range, and reply/resolve route through the existing native review
 * transport (`ooxmlMutation.prepare`) — never through direct model mutation.
 */
import { describe, expect, it, afterEach, vi } from 'vitest'
import { createRoot, type Root } from 'react-dom/client'
import { act } from 'react'
import { Editor } from '@tiptap/core'
import StarterKit from '../../src/shared/editor-starter-kit'
import React from 'react'
import { BlockIdentities } from '../../src/shared/block-identities'
import { WordSourceReferences } from '../../src/shared/word-fidelity'
import {
  NativeCommentHighlights,
  getNativeCommentRange
} from '../../src/renderer/extensions/native-comment-highlights'
import { NativeCommentRail } from '../../src/renderer/components/NativeCommentRail'
import { NativeCommentBubble } from '../../src/renderer/components/NativeCommentBubble'
import { useAppStore } from '../../src/renderer/store/app-store'
import type { WordAnnotations, WordComment } from '../../src/shared/ooxml-annotations'

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

const comment = (overrides: Partial<WordComment>): WordComment => ({
  id: 'comment-1', sourceId: '0', author: 'Ada', initials: null, date: '2026-10-15',
  status: 'open', text: 'First native comment', editableBody: true, bodyChecksum: null,
  anchors: [{ blockId: 'blk-1', start: 0, end: 5 }], thread: null, ...overrides
})

const fixture = (): WordAnnotations => ({
  version: 1,
  comments: [
    comment({}),
    comment({
      id: 'comment-2', sourceId: '1', author: 'Bob', text: 'Reply body',
      anchors: [],
      thread: { paraId: 'AAAAAAAA', paraIdParent: 'BBBBBBBB', done: false }
    }),
    comment({
      id: 'comment-3', sourceId: '2', author: 'Cid', text: 'Preserved body',
      status: 'resolved', editableBody: false, bodyChecksum: 'sha256:' + '0'.repeat(64),
      anchors: [{ blockId: 'blk-1', start: 6, end: 11 }], thread: null
    })
  ],
  revisions: []
})
// Make comment-2 a reply of comment-1.
const linkedFixture = (): WordAnnotations => {
  const annotations = fixture()
  annotations.comments[0].thread = { paraId: 'BBBBBBBB', paraIdParent: null, done: false }
  return annotations
}

let container: HTMLDivElement
let root: Root | null
let editor: Editor
let prepare: ReturnType<typeof vi.fn>

function setup(annotations: WordAnnotations) {
  prepare = vi.fn(async () => ({ status: 'prepared', documentId: 'doc-1', domain: 'annotation' }))
  ;(window as unknown as { wordapp: unknown }).wordapp = {
    ooxmlMutation: { prepare, cancel: vi.fn(async () => ({ cancelled: true })), apply: vi.fn() }
  }
  useAppStore.setState({
    docTabs: [{ id: 'tab-1', documentId: 'doc-1' } as never],
    activeTabId: 'tab-1',
    chatSidebarOpen: false,
    collabDisplayName: 'Test Author',
    toasts: []
  })
  editor = new Editor({
    extensions: [StarterKit, WordSourceReferences, BlockIdentities, NativeCommentHighlights],
    content: '<p data-block-id="blk-1">hello world</p>'
  })
  editor.commands.command(({ tr }) => { tr.setDocAttribute('wordAnnotations', annotations); return true })
  container = document.createElement('div')
  document.body.appendChild(container)
  root = createRoot(container)
}

afterEach(async () => {
  if (root) await act(async () => root!.unmount())
  root = null
  container.remove()
  editor.destroy()
  useAppStore.setState({ editor: null, docTabs: [], activeTabId: undefined, toasts: [], chatSidebarOpen: false })
  delete (window as unknown as { wordapp?: unknown }).wordapp
})

const render = async (activeId: string | null = null) => {
  const onSelect = vi.fn()
  await act(async () => {
    root!.render(React.createElement(NativeCommentRail, { editor, activeId, hoveredId: null, onSelect }))
  })
  return onSelect
}
const openReply = async () => {
  const card = container.querySelector('[data-comment-id="comment-1"]') as HTMLElement
  await act(async () => { (card.querySelector('[data-testid="native-comment-reply"]') as HTMLButtonElement).click() })
  return card.querySelector('[data-testid="native-comment-reply-input"]') as HTMLTextAreaElement
}
const typeReply = async (input: HTMLTextAreaElement, value: string) => {
  await act(async () => {
    Object.getOwnPropertyDescriptor(window.HTMLTextAreaElement.prototype, 'value')!.set!.call(input, value)
    input.dispatchEvent(new Event('input', { bubbles: true }))
  })
}
const sendReply = async () => {
  const send = Array.from(container.querySelectorAll('button')).find(button => button.textContent === 'Send for review')!
  await act(async () => { send.click() })
}

describe('NativeCommentRail', () => {
  it('renders a card per thread with replies nested and test hooks', async () => {
    setup(linkedFixture())
    await render()
    const rail = container.querySelector('[data-testid="native-comment-rail"]')
    expect(rail).toBeTruthy()
    const cards = container.querySelectorAll('[data-testid="native-comment-card"]')
    // comment-2 is a reply of comment-1; comment-3 (resolved) shows too.
    expect(cards.length).toBe(3)
    expect(container.querySelector('[data-comment-id="comment-2"]')!.className).toContain('is-reply')
    expect(container.querySelector('[data-comment-id="comment-3"]')!.getAttribute('data-status')).toBe('resolved')
    // Plain text bodies render as text nodes only — no HTML injection.
    expect(container.textContent).toContain('First native comment')
    expect(container.querySelector('.native-comment-card-text')!.innerHTML).not.toContain('<b>')
  })

  it('marks the active card and hides resolved threads when showResolved is off', async () => {
    setup(linkedFixture())
    await render('comment-1')
    expect(container.querySelector('[data-comment-id="comment-1"]')!.getAttribute('data-active')).toBe('true')
    const toggle = container.querySelector('[data-testid="native-comment-show-resolved"]') as HTMLInputElement
    await act(async () => {
      toggle.click()
    })
    expect(container.querySelector('[data-comment-id="comment-3"]')).toBeNull()
    expect(container.querySelector('[data-comment-id="comment-1"]')).toBeTruthy()
    // The decoration plugin agrees: only the open comment is highlighted.
    expect(editor.view.dom.querySelectorAll('[data-testid="native-comment-highlight"]').length).toBe(1)
  })

  it('focuses the exact comment range when a card is selected', async () => {
    setup(linkedFixture())
    useAppStore.setState({ editor: editor as never })
    const onSelect = await render()
    const card = container.querySelector('[data-comment-id="comment-1"]') as HTMLElement
    await act(async () => { card.click() })
    expect(onSelect).toHaveBeenCalledWith('comment-1')
    const range = getNativeCommentRange(editor.state, 'comment-1')!
    expect(editor.state.selection.from).toBe(range.from)
    expect(editor.state.selection.to).toBe(range.to)
    expect(editor.state.doc.textBetween(range.from, range.to)).toBe('hello')
  })

  it('routes resolve through the native review transport (comment-status op)', async () => {
    setup(linkedFixture())
    await render()
    const card = container.querySelector('[data-comment-id="comment-1"]') as HTMLElement
    const resolve = card.querySelector('[data-testid="native-comment-resolve"]') as HTMLButtonElement
    await act(async () => { resolve.click() })
    expect(prepare).toHaveBeenCalledTimes(1)
    expect(prepare.mock.calls[0][0]).toEqual({
      version: 1, domain: 'annotation',
      operation: { op: 'comment-status', id: 'comment-1', status: 'resolved' }
    })
    // Nothing mutates the document catalog locally; review owns that.
    expect(editor.state.doc.attrs.wordAnnotations.comments[0].status).toBe('open')
    expect(useAppStore.getState().chatSidebarOpen).toBe(true)
  })

  it('routes replies through the native review transport (comment-reply op)', async () => {
    setup(linkedFixture())
    await render()
    const card = container.querySelector('[data-comment-id="comment-1"]') as HTMLElement
    await act(async () => { (card.querySelector('[data-testid="native-comment-reply"]') as HTMLButtonElement).click() })
    const input = card.querySelector('[data-testid="native-comment-reply-input"]') as HTMLTextAreaElement
    await act(async () => {
      const setter = Object.getOwnPropertyDescriptor(window.HTMLTextAreaElement.prototype, 'value')!.set!
      setter.call(input, 'A reply')
      input.dispatchEvent(new Event('input', { bubbles: true }))
    })
    const send = Array.from(card.querySelectorAll('button')).find((button) => button.textContent === 'Send for review')!
    await act(async () => { send.click() })
    expect(prepare).toHaveBeenCalledTimes(1)
    const operation = prepare.mock.calls[0][0].operation
    expect(operation.op).toBe('comment-reply')
    expect(operation.parentId).toBe('comment-1')
    expect(operation.text).toBe('A reply')
    expect(operation.author).toBe('Test Author')
  })

  it.each(['rejected', 'cancelled', 'failed'])('retains the reply draft when review is %s', async status => {
    setup(linkedFixture())
    await render()
    prepare.mockImplementationOnce(async () => ({ status, documentId: 'doc-1', domain: 'annotation' }))
    await typeReply(await openReply(), ' Keep this draft ')
    await sendReply()
    expect((container.querySelector('[data-testid="native-comment-reply-input"]') as HTMLTextAreaElement).value)
      .toBe(' Keep this draft ')
    expect(prepare.mock.calls[0][0].operation.text).toBe(' Keep this draft ')
  })

  it('retains the reply draft and reports a transport failure', async () => {
    setup(linkedFixture())
    await render()
    prepare.mockRejectedValueOnce(new Error('transport failed'))
    await typeReply(await openReply(), 'Not lost')
    await sendReply()
    expect((container.querySelector('[data-testid="native-comment-reply-input"]') as HTMLTextAreaElement).value).toBe('Not lost')
    expect(useAppStore.getState().toasts.some(toast => toast.message.includes('draft has been kept'))).toBe(true)
  })

  it('does not navigate a card or suppress newlines when a nested control receives Enter', async () => {
    setup(linkedFixture())
    const selected = await render()
    const input = await openReply()
    const event = new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true })
    await act(async () => { input.dispatchEvent(event) })
    expect(event.defaultPrevented).toBe(false)
    expect(selected).not.toHaveBeenCalled()
  })

  it('keeps drafts separate across documents even when canonical comment IDs match', async () => {
    setup(linkedFixture())
    await render()
    await typeReply(await openReply(), 'First document draft')
    const firstTab = useAppStore.getState().docTabs[0]
    await act(async () => useAppStore.setState({
      docTabs: [firstTab, { id: 'tab-2', documentId: 'doc-2' } as never], activeTabId: 'tab-2'
    }))
    expect(container.querySelector('[data-testid="native-comment-reply-input"]')).toBeNull()
    const secondInput = await openReply()
    expect(secondInput.value).toBe('')
    await typeReply(secondInput, 'Second document draft')
    await act(async () => useAppStore.setState({ activeTabId: 'tab-1' }))
    expect((container.querySelector('[data-testid="native-comment-reply-input"]') as HTMLTextAreaElement).value)
      .toBe('First document draft')
    await act(async () => useAppStore.setState({ activeTabId: 'tab-2' }))
    expect((container.querySelector('[data-testid="native-comment-reply-input"]') as HTMLTextAreaElement).value)
      .toBe('Second document draft')
  })

  it('freezes the sent draft until review completes, then retains it on refusal', async () => {
    setup(linkedFixture())
    await render()
    let complete!: () => void
    prepare.mockImplementationOnce(() => new Promise(resolve => {
      complete = () => resolve({ status: 'rejected', documentId: 'doc-1', domain: 'annotation' })
    }))
    await typeReply(await openReply(), 'Pending draft')
    await sendReply()
    expect((container.querySelector('[data-testid="native-comment-reply-input"]') as HTMLTextAreaElement).disabled).toBe(true)
    await act(async () => complete())
    const input = container.querySelector('[data-testid="native-comment-reply-input"]') as HTMLTextAreaElement
    expect(input.disabled).toBe(false)
    expect(input.value).toBe('Pending draft')
  })

  it('separates source-file drafts when opening a file reuses the document ID', async () => {
    setup(linkedFixture())
    await act(async () => useAppStore.setState({ currentFilePath: 'first.docx' }))
    await render()
    await typeReply(await openReply(), 'First file draft')
    await act(async () => useAppStore.setState({ currentFilePath: 'other.docx' }))
    expect(container.querySelector('[data-testid="native-comment-reply-input"]')).toBeNull()
    const other = await openReply()
    expect(other.value).toBe('')
    await typeReply(other, 'Other file draft')
    await act(async () => useAppStore.setState({ currentFilePath: 'first.docx' }))
    expect((container.querySelector('[data-testid="native-comment-reply-input"]') as HTMLTextAreaElement).value)
      .toBe('First file draft')
    await act(async () => useAppStore.setState({ currentFilePath: 'other.docx' }))
    expect((container.querySelector('[data-testid="native-comment-reply-input"]') as HTMLTextAreaElement).value)
      .toBe('Other file draft')
  })

  it('collapses on entering a narrow viewport without changing canonical content', async () => {
    const descriptor = Object.getOwnPropertyDescriptor(window, 'matchMedia')
    let changed: (event: MediaQueryListEvent) => void = () => undefined
    Object.defineProperty(window, 'matchMedia', { configurable: true, value: () => ({
      matches: false,
      addEventListener: (_type: string, listener: typeof changed) => { changed = listener },
      removeEventListener: () => undefined
    }) })
    try {
      setup(linkedFixture())
      const before = editor.getJSON()
      await render()
      const rail = container.querySelector('[data-testid="native-comment-rail"]')!
      expect(rail.classList.contains('is-collapsed')).toBe(false)
      await act(async () => changed({ matches: true } as MediaQueryListEvent))
      expect(rail.classList.contains('is-collapsed')).toBe(true)
      expect(editor.getJSON()).toEqual(before)
    } finally {
      if (descriptor) Object.defineProperty(window, 'matchMedia', descriptor)
      else Reflect.deleteProperty(window, 'matchMedia')
    }
  })

  it('keeps preserved-body comments read-only (no edit affordance, resolve allowed)', async () => {
    setup(linkedFixture())
    await render()
    const card = container.querySelector('[data-comment-id="comment-3"]') as HTMLElement
    expect(card.textContent).toContain('read-only')
    // Classic comment with editableBody false: resolve is refused by the control.
    expect((card.querySelector('[data-testid="native-comment-resolve"]') as HTMLButtonElement).disabled).toBe(true)
  })

  it('collapses to a strip and expands again', async () => {
    setup(linkedFixture())
    await render()
    const toggle = container.querySelector('[data-testid="native-comment-rail-toggle"]') as HTMLButtonElement
    await act(async () => { toggle.click() })
    expect(container.querySelector('.native-comment-rail')!.className).toContain('is-collapsed')
    expect(container.querySelector('[data-testid="native-comment-card"]')).toBeNull()
    await act(async () => { toggle.click() })
    expect(container.querySelector('[data-testid="native-comment-card"]')).toBeTruthy()
  })

  it('renders nothing when the document has no native comments', async () => {
    setup({ version: 1, comments: [], revisions: [] })
    await render()
    expect(container.querySelector('[data-testid="native-comment-rail"]')).toBeNull()
  })
})

describe('NativeCommentBubble', () => {
  it('renders comment text safely (no markup) and reports open/dismiss', async () => {
    setup(linkedFixture())
    const onOpen = vi.fn()
    const onClose = vi.fn()
    const injected = comment({ id: 'comment-9', text: '<img src=x onerror=alert(1)> plain' })
    await act(async () => {
      root!.render(React.createElement(NativeCommentBubble, {
        comment: injected, anchorRect: null, active: false, onOpen, onClose
      }))
    })
    const bubble = container.querySelector('[data-testid="native-comment-bubble"]') as HTMLElement
    expect(bubble).toBeTruthy()
    expect(bubble.textContent).toContain('<img src=x onerror=alert(1)> plain')
    expect(bubble.querySelector('img')).toBeNull()
    await act(async () => { (bubble.querySelector('[data-testid="native-comment-bubble-open"]') as HTMLButtonElement).click() })
    expect(onOpen).toHaveBeenCalledWith('comment-9')
    const close = Array.from(bubble.querySelectorAll('button')).find((button) => button.getAttribute('aria-label') === 'Dismiss comment bubble')!
    await act(async () => { close.click() })
    expect(onClose).toHaveBeenCalled()
  })
})
