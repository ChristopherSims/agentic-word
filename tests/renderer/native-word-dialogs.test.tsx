// @vitest-environment jsdom
/**
 * Component tests for the native Word dialogs, using the real React
 * components, the real app store (with a stubbed editor) and a window
 * transport double for IPC requests only. These are unit tests of renderer
 * behavior — not proof of the native main-process pipeline.
 */
import { describe, expect, it, beforeEach, afterEach, vi } from 'vitest'
import { createRoot, type Root } from 'react-dom/client'
import { act } from 'react'
import { NativeWordCatalogDialog } from '../../src/renderer/components/NativeWordCatalogDialog'
import { NativeWordStyleDialog } from '../../src/renderer/components/NativeWordStyleDialog'
import { useAppStore } from '../../src/renderer/store/app-store'
import type { WordAnnotations } from '../../src/shared/ooxml-annotations'
import { isWordCatalogOperation } from '../../src/shared/ooxml-annotations'
import type { WordStyleSummary } from '../../src/shared/ooxml-style-metadata'

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

const CHECKSUM = 'sha256:' + 'ab'.repeat(32)

const annotationsFixture = (): WordAnnotations => ({
  version: 1,
  comments: [{
    id: 'comment-1', sourceId: '0', author: 'Ada', initials: null, date: null,
    status: 'open', text: 'Original native comment', editableBody: true, bodyChecksum: null,
    anchors: [{ blockId: 'blk-1', start: 0, end: 5 }]
  }],
  revisions: [{
    id: 'rev-1', sourceId: '7', kind: 'insert', author: 'Ada', date: null,
    state: 'pending', anchors: [{ blockId: 'blk-1', start: 0, end: 5 }]
  }]
})

const stylesFixture = (): WordStyleSummary => ({
  version: 1,
  checksum: CHECKSUM,
  defaultParagraphStyleId: 'Normal',
  defaultCharacterStyleId: null,
  styles: [
    { styleId: 'Normal', type: 'paragraph', name: 'Normal', basedOn: null, next: null, link: null, isDefault: true },
    { styleId: 'Heading1', type: 'paragraph', name: 'heading 1', basedOn: 'Normal', next: null, link: null, isDefault: false }
  ]
})

interface EditorStub {
  docAttrs: Record<string, unknown>
  commandCalls: Array<(helpers: { tr: { setDocAttribute: (name: string, value: unknown) => void } }) => boolean>
  docAttributes: Record<string, unknown>
  updateAttributes: ReturnType<typeof vi.fn>
}

function editorStub(attrs: Record<string, unknown>): EditorStub & { state: unknown; commands: unknown } {
  const stub: EditorStub = { docAttrs: attrs, commandCalls: [], docAttributes: {}, updateAttributes: vi.fn(() => true) }
  return Object.assign(stub, {
    state: {
      get doc() { return { attrs: stub.docAttrs } },
      selection: { $from: { parent: { type: { name: 'paragraph' } } } }
    },
    commands: {
      command: (fn: EditorStub['commandCalls'][number]) => {
        stub.commandCalls.push(fn)
        return fn({ tr: { setDocAttribute: (name: string, value: unknown) => { stub.docAttributes[name] = value } } })
      },
      updateAttributes: stub.updateAttributes
    }
  })
}

let container: HTMLDivElement
let root: Root
let prepare: ReturnType<typeof vi.fn>
let cancel: ReturnType<typeof vi.fn>

function setup(attrs: Record<string, unknown>) {
  prepare = vi.fn(async () => ({ status: 'prepared', documentId: 'doc-1', domain: 'annotation' }))
  cancel = vi.fn(async () => ({ cancelled: true }))
  ;(window as unknown as { wordapp: unknown }).wordapp = { ooxmlMutation: { prepare, cancel, apply: vi.fn() } }
  useAppStore.setState({
    docTabs: [{ id: 'tab-1', documentId: 'doc-1' } as never],
    activeTabId: 'tab-1',
    editor: editorStub(attrs) as never,
    printPreviewOpen: true,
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

const clickButton = async (label: string) => {
  const button = Array.from(document.querySelectorAll('button')).find(candidate => candidate.textContent === label)
  expect(button, `button "${label}"`).toBeTruthy()
  await act(async () => button!.dispatchEvent(new MouseEvent('click', { bubbles: true })))
}

const toasts = () => useAppStore.getState().toasts

describe('NativeWordCatalogDialog native operations', () => {
  it('keeps the existing plain comment text editing labels and in-place apply', async () => {
    setup({ wordAnnotations: annotationsFixture() })
    let closed = 0
    await act(async () => { root.render(<NativeWordCatalogDialog open onClose={() => { closed++ }} />) })
    const input = Array.from(document.querySelectorAll('textarea'))
      .find(candidate => (candidate as HTMLTextAreaElement).value === 'Original native comment')!
    expect(input, 'comment textarea').toBeTruthy()
    expect(document.body.textContent).toContain('Native comment 1')
    await act(async () => {
      const setter = Object.getOwnPropertyDescriptor(window.HTMLTextAreaElement.prototype, 'value')!.set!
      setter.call(input, 'Edited native comment')
      input.dispatchEvent(new Event('input', { bubbles: true }))
    })
    await clickButton('Apply comment text')
    const editor = useAppStore.getState().editor as unknown as EditorStub
    expect(editor.docAttributes.wordAnnotations).toMatchObject({ comments: [{ text: 'Edited native comment' }] })
    expect(closed).toBe(1)
    expect(prepare).not.toHaveBeenCalled()
  })

  it('prepares a single native operation after closing the dialog and preview', async () => {
    setup({ wordAnnotations: annotationsFixture() })
    let closed = 0
    await act(async () => { root.render(<NativeWordCatalogDialog open onClose={() => { closed++ }} />) })
    // Select "Delete comment" and target comment-1.
    const selects = document.querySelectorAll('[role="combobox"]')
    await act(async () => {
      // Drive the MUI selects through their hidden inputs is brittle; use the
      // component's own state path by simulating on the native select events.
    })
    void selects
    // Choose the delete operation via the keyboard-accessible menu.
    await act(async () => {
      const kindSelect = document.querySelectorAll('[role="combobox"]')[0] as HTMLElement
      kindSelect.dispatchEvent(new MouseEvent('mousedown', { bubbles: true }))
    })
    await act(async () => {
      const option = Array.from(document.querySelectorAll('[role="option"]'))
        .find(candidate => candidate.textContent === 'Delete comment') as HTMLElement
      option.dispatchEvent(new MouseEvent('click', { bubbles: true }))
    })
    await act(async () => {
      const targetSelect = document.querySelectorAll('[role="combobox"]')[1] as HTMLElement
      targetSelect.dispatchEvent(new MouseEvent('mousedown', { bubbles: true }))
    })
    await act(async () => {
      const option = Array.from(document.querySelectorAll('[role="option"]'))
        .find(candidate => candidate.textContent === 'comment-1') as HTMLElement
      option.dispatchEvent(new MouseEvent('click', { bubbles: true }))
    })
    await clickButton('Review native operation')
    await act(async () => { await Promise.resolve() })
    expect(closed).toBe(1)
    expect(useAppStore.getState().printPreviewOpen).toBe(false)
    expect(useAppStore.getState().chatSidebarOpen).toBe(true)
    expect(prepare).toHaveBeenCalledTimes(1)
    expect(prepare.mock.calls[0][0]).toEqual({
      version: 1, domain: 'annotation', operation: { op: 'comment-delete', id: 'comment-1' }
    })
    expect(toasts().some(toast => /Save As/.test(toast.message))).toBe(true)
    // Prepared review is pending; discarding it cancels only the pending stage.
    await clickButton('Discard pending review')
    expect(cancel).toHaveBeenCalledTimes(1)
    expect(toasts().some(toast => /previously accepted changes are untouched/.test(toast.message))).toBe(true)
  })

  it('refuses invalid anchor input before any IPC', async () => {
    setup({ wordAnnotations: annotationsFixture() })
    await act(async () => { root.render(<NativeWordCatalogDialog open onClose={() => undefined} />) })
    // Default kind is comment-create; block ID left empty.
    const wrapper = Array.from(document.querySelectorAll('.MuiTextField-root'))
      .find(candidate => candidate.textContent?.includes('Comment text'))!
    const text = wrapper.querySelector('textarea')! as HTMLTextAreaElement
    await act(async () => {
      const setter = Object.getOwnPropertyDescriptor(window.HTMLTextAreaElement.prototype, 'value')!.set!
      setter.call(text, 'Hello')
      text.dispatchEvent(new Event('input', { bubbles: true }))
    })
    await clickButton('Review native operation')
    expect(prepare).not.toHaveBeenCalled()
    expect(toasts().some(toast => toast.type === 'error' && /block ID/.test(toast.message))).toBe(true)
  })

  it('discards a stale result when the document switched during prepare', async () => {
    setup({ wordAnnotations: annotationsFixture() })
    let release!: (value: unknown) => void
    prepare.mockImplementation(() => new Promise(resolve => { release = resolve }))
    await act(async () => { root.render(<NativeWordCatalogDialog open onClose={() => undefined} />) })
    await act(async () => {
      const kindSelect = document.querySelectorAll('[role="combobox"]')[0] as HTMLElement
      kindSelect.dispatchEvent(new MouseEvent('mousedown', { bubbles: true }))
    })
    await act(async () => {
      const option = Array.from(document.querySelectorAll('[role="option"]'))
        .find(candidate => candidate.textContent === 'Delete comment') as HTMLElement
      option.dispatchEvent(new MouseEvent('click', { bubbles: true }))
    })
    await act(async () => {
      const targetSelect = document.querySelectorAll('[role="combobox"]')[1] as HTMLElement
      targetSelect.dispatchEvent(new MouseEvent('mousedown', { bubbles: true }))
    })
    await act(async () => {
      const option = Array.from(document.querySelectorAll('[role="option"]'))
        .find(candidate => candidate.textContent === 'comment-1') as HTMLElement
      option.dispatchEvent(new MouseEvent('click', { bubbles: true }))
    })
    await clickButton('Review native operation')
    // Switch documents while the prepare is in flight, then resolve it.
    await act(async () => {
      useAppStore.setState({ docTabs: [{ id: 'tab-2', documentId: 'doc-2' } as never], activeTabId: 'tab-2' })
      release({ status: 'prepared', documentId: 'doc-1', domain: 'annotation' })
      await Promise.resolve()
    })
    expect(toasts().every(toast => !/Save As/.test(toast.message))).toBe(true)
  })

  it('builds a valid multi-block range operation that passes the central validator', async () => {
    setup({ wordAnnotations: annotationsFixture() })
    let closed = 0
    await act(async () => { root.render(<NativeWordCatalogDialog open onClose={() => { closed++ }} />) })
    // Switch the operation kind to the new multi-block range create.
    await act(async () => {
      const kindSelect = document.querySelectorAll('[role="combobox"]')[0] as HTMLElement
      kindSelect.dispatchEvent(new MouseEvent('mousedown', { bubbles: true }))
    })
    await act(async () => {
      const option = Array.from(document.querySelectorAll('[role="option"]'))
        .find(candidate => candidate.textContent === 'Create comment (multi-block range)') as HTMLElement
      option.dispatchEvent(new MouseEvent('click', { bubbles: true }))
    })
    const byLabel = (label: string) =>
      Array.from(document.querySelectorAll('input, textarea'))
        .find(input => (input.closest('.MuiTextField-root')?.textContent || '').includes(label))!
    const setValue = async (input: Element, value: string) => {
      const prototype = input.tagName === 'TEXTAREA' ? window.HTMLTextAreaElement.prototype : window.HTMLInputElement.prototype
      const setter = Object.getOwnPropertyDescriptor(prototype, 'value')!.set!
      await act(async () => {
        setter.call(input, value)
        input.dispatchEvent(new Event('input', { bubbles: true }))
      })
    }
    await setValue(byLabel('Start block ID'), 'blk-1')
    await setValue(byLabel('Start offset'), '1')
    await setValue(byLabel('End offset'), '4')
    await setValue(byLabel('End block ID'), 'blk-2')
    await setValue(byLabel('Comment text'), 'Span')
    await clickButton('Review native operation')
    await act(async () => { await Promise.resolve() })
    expect(closed).toBe(1)
    expect(prepare).toHaveBeenCalledTimes(1)
    const request = prepare.mock.calls[0][0]
    expect(request.domain).toBe('annotation')
    expect(request.operation).toMatchObject({
      op: 'comment-create-range', startBlockId: 'blk-1', startOffset: 1,
      endBlockId: 'blk-2', endOffset: 4, text: 'Span'
    })
    // The exact shape the dialog builds passes the central operation validator.
    expect(isWordCatalogOperation(request.operation)).toBe(true)
  })
})

describe('NativeWordStyleDialog', () => {
  it('reports when no captured style catalog exists', async () => {
    setup({})
    await act(async () => { root.render(<NativeWordStyleDialog open onClose={() => undefined} />) })
    expect(document.body.textContent).toContain('No captured Word style catalog')
  })

  it('queues a typed new-style draft and prepares it as a style domain request', async () => {
    setup({ wordStyles: stylesFixture() })
    let closed = 0
    await act(async () => { root.render(<NativeWordStyleDialog open onClose={() => { closed++ }} />) })
    const fields = Array.from(document.querySelectorAll('input'))
    const setInput = async (input: Element, value: string) => {
      const setter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value')!.set!
      await act(async () => {
        setter.call(input, value)
        input.dispatchEvent(new Event('input', { bubbles: true }))
      })
    }
    const nameInput = fields.find(input => (input.closest('.MuiTextField-root')?.textContent || '').includes('Style name'))!
    const idInput = fields.find(input => (input.closest('.MuiTextField-root')?.textContent || '').includes('Style ID'))!
    await setInput(nameInput, 'Callout Box')
    await setInput(idInput, 'CalloutBox')
    await clickButton('Queue new style')
    expect(document.body.textContent).toContain('Queued native operations (1)')
    await clickButton('Review native style changes')
    await act(async () => { await Promise.resolve() })
    expect(closed).toBe(1)
    expect(useAppStore.getState().printPreviewOpen).toBe(false)
    expect(useAppStore.getState().chatSidebarOpen).toBe(true)
    expect(prepare).toHaveBeenCalledTimes(1)
    const request = prepare.mock.calls[0][0]
    expect(request.domain).toBe('style')
    expect(request.ops[0]).toMatchObject({ op: 'defineStyle', styleId: 'CalloutBox', name: 'Callout Box', type: 'paragraph' })
    expect(toasts().some(toast => /Save As/.test(toast.message))).toBe(true)
  })

  it('refuses an invalid color at the form level without IPC', async () => {
    setup({ wordStyles: stylesFixture() })
    await act(async () => { root.render(<NativeWordStyleDialog open onClose={() => undefined} />) })
    const fields = Array.from(document.querySelectorAll('input'))
    const setInput = async (input: Element, value: string) => {
      const setter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value')!.set!
      await act(async () => {
        setter.call(input, value)
        input.dispatchEvent(new Event('input', { bubbles: true }))
      })
    }
    const byLabel = (label: string) =>
      fields.find(input => (input.closest('.MuiTextField-root')?.textContent || '').includes(label))!
    await setInput(byLabel('Style name'), 'Bad Color')
    await setInput(byLabel('Style ID'), 'BadColor')
    await setInput(byLabel('Color #RRGGBB'), 'red')
    await clickButton('Queue new style')
    expect(prepare).not.toHaveBeenCalled()
    expect(document.body.textContent).not.toContain('Queued native operations')
    expect(toasts().some(toast => toast.type === 'error' && /hex/.test(toast.message))).toBe(true)
  })

  it('guards against a catalog that changed after the dialog snapshot', async () => {
    setup({ wordStyles: stylesFixture() })
    await act(async () => { root.render(<NativeWordStyleDialog open onClose={() => undefined} />) })
    const fields = Array.from(document.querySelectorAll('input'))
    const setInput = async (input: Element, value: string) => {
      const setter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value')!.set!
      await act(async () => {
        setter.call(input, value)
        input.dispatchEvent(new Event('input', { bubbles: true }))
      })
    }
    const byLabel = (label: string) =>
      fields.find(input => (input.closest('.MuiTextField-root')?.textContent || '').includes(label))!
    await setInput(byLabel('Style name'), 'Callout Box')
    await setInput(byLabel('Style ID'), 'CalloutBox')
    await clickButton('Queue new style')
    // The accepted catalog moved on after the dialog captured it.
    const editor = useAppStore.getState().editor as unknown as EditorStub
    await act(async () => { editor.docAttrs = { wordStyles: null } })
    await clickButton('Review native style changes')
    expect(prepare).not.toHaveBeenCalled()
    expect(toasts().some(toast => /style catalog changed/.test(toast.message))).toBe(true)
  })
})
