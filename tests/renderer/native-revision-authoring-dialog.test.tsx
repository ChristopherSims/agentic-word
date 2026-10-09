// @vitest-environment jsdom
/**
 * Control reachability tests for the tracked-change authoring operations
 * (insert-at-offset, multi-block deletion) in the native Word catalog dialog:
 * the typed controls build exactly the sealed operations and hand them to the
 * native review transport. Renderer unit tests only — the main-process
 * pipeline proofs live in tests/main/ooxml-revision-authoring-ops.test.ts.
 */
import { describe, expect, it, afterEach, vi } from 'vitest'
import { createRoot, type Root } from 'react-dom/client'
import { act } from 'react'
import { NativeWordCatalogDialog } from '../../src/renderer/components/NativeWordCatalogDialog'
import { useAppStore } from '../../src/renderer/store/app-store'
import { emptyWordAnnotations } from '../../src/shared/ooxml-annotations'

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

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
    editor: editorStub({ wordAnnotations: emptyWordAnnotations() }) as never,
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

const fillField = async (label: string, value: string) => {
  const wrapper = Array.from(document.querySelectorAll('.MuiTextField-root'))
    .find(candidate => candidate.textContent?.includes(label))!
  expect(wrapper, `field "${label}"`).toBeTruthy()
  const input = (wrapper.querySelector('textarea') ?? wrapper.querySelector('input')) as HTMLInputElement
  await act(async () => {
    const proto = input.tagName === 'TEXTAREA' ? window.HTMLTextAreaElement : window.HTMLInputElement
    const setter = Object.getOwnPropertyDescriptor(proto.prototype, 'value')!.set!
    setter.call(input, value)
    input.dispatchEvent(new Event('input', { bubbles: true }))
  })
}

const review = async () => {
  const button = Array.from(document.querySelectorAll('button'))
    .find(candidate => candidate.textContent === 'Review native operation')!
  await act(async () => button.dispatchEvent(new MouseEvent('click', { bubbles: true })))
  await act(async () => { await Promise.resolve() })
}

describe('NativeWordCatalogDialog tracked-change authoring controls', () => {
  it('builds a valid revision-insert operation from typed fields', async () => {
    setup()
    await act(async () => { root.render(<NativeWordCatalogDialog open onClose={() => undefined} />) })
    await chooseOption(0, 'Insert tracked text (at offset)')
    await fillField('Paragraph block ID', 'block-7')
    await fillField('Start offset', '4')
    await fillField('Inserted tracked text', 'added words')
    await review()
    expect(prepare).toHaveBeenCalledTimes(1)
    const request = prepare.mock.calls[0][0] as { operation: Record<string, unknown> }
    expect(request.operation).toMatchObject({
      op: 'revision-insert', blockId: 'block-7', offset: 4, text: 'added words', author: null, date: null
    })
    expect((request.operation.id as string).startsWith('revision-')).toBe(true)
  })

  it('builds a valid revision-delete-range operation with two block identities', async () => {
    setup()
    await act(async () => { root.render(<NativeWordCatalogDialog open onClose={() => undefined} />) })
    await chooseOption(0, 'Mark tracked deletion (multi-block range)')
    await fillField('Start block ID', 'block-2')
    await fillField('End block ID', 'block-4')
    await fillField('Start offset', '1')
    await fillField('End offset', '9')
    await review()
    expect(prepare).toHaveBeenCalledTimes(1)
    const request = prepare.mock.calls[0][0] as { operation: Record<string, unknown> }
    expect(request.operation).toMatchObject({
      op: 'revision-delete-range', startBlockId: 'block-2', startOffset: 1,
      endBlockId: 'block-4', endOffset: 9, author: null, date: null
    })
  })

  it('refuses invalid revision input before any IPC', async () => {
    setup()
    await act(async () => { root.render(<NativeWordCatalogDialog open onClose={() => undefined} />) })
    await chooseOption(0, 'Insert tracked text (at offset)')
    await fillField('Paragraph block ID', 'block-7')
    await fillField('Start offset', '0')
    // Empty insertion text: the typed validator refuses before any transport call.
    await review()
    expect(prepare).not.toHaveBeenCalled()
    expect(useAppStore.getState().toasts.some(toast => toast.type === 'error')).toBe(true)
  })
})
