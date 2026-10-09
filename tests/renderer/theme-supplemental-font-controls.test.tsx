// @vitest-environment jsdom
/**
 * Component tests for the supplemental theme script font controls in the
 * native Word style dialog. Mirrors the expanded styleAuthoring control
 * tests: the real component and store, a window transport double for IPC only,
 * asserting the exact typed `styleAuthoring` request built by the real shared
 * builder. Renderer unit tests only — the main-process pipeline proof lives in
 * tests/main/ooxml-theme-script-fonts.test.ts.
 */
import { describe, expect, it, afterEach, vi } from 'vitest'
import { createRoot, type Root } from 'react-dom/client'
import { act } from 'react'
import { NativeWordStyleDialog } from '../../src/renderer/components/NativeWordStyleDialog'
import { useAppStore } from '../../src/renderer/store/app-store'
import type { WordStyleSummary } from '../../src/shared/ooxml-style-metadata'

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

const CHECKSUM = 'sha256:' + 'ab'.repeat(32)

const stylesFixture = (): WordStyleSummary => ({
  version: 1,
  checksum: CHECKSUM,
  defaultParagraphStyleId: 'Normal',
  defaultCharacterStyleId: null,
  styles: [
    { styleId: 'Normal', type: 'paragraph', name: 'Normal', basedOn: null, next: null, link: null, isDefault: true }
  ]
})

interface EditorStub {
  docAttrs: Record<string, unknown>
  updateAttributes: ReturnType<typeof vi.fn>
}

function editorStub(attrs: Record<string, unknown>): EditorStub & { state: unknown; commands: unknown } {
  const stub: EditorStub = { docAttrs: attrs, updateAttributes: vi.fn(() => true) }
  return Object.assign(stub, {
    state: {
      get doc() { return { attrs: stub.docAttrs } },
      selection: { $from: { parent: { type: { name: 'paragraph' } } } }
    },
    commands: { updateAttributes: stub.updateAttributes }
  })
}

let container: HTMLDivElement
let root: Root
let prepare: ReturnType<typeof vi.fn>
let cancel: ReturnType<typeof vi.fn>

function setup(attrs: Record<string, unknown>) {
  prepare = vi.fn(async () => ({ status: 'prepared', documentId: 'doc-1', domain: 'styleAuthoring' }))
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

const setInput = async (input: Element, value: string) => {
  const setter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value')!.set!
  await act(async () => {
    setter.call(input, value)
    input.dispatchEvent(new Event('input', { bubbles: true }))
  })
}

const byLabel = (label: string) => {
  const input = Array.from(document.querySelectorAll('input'))
    .find(candidate => (candidate.closest('.MuiTextField-root')?.textContent || '').includes(label))
  expect(input, `input "${label}"`).toBeTruthy()
  return input!
}

const toasts = () => useAppStore.getState().toasts

describe('NativeWordStyleDialog supplemental script font controls', () => {
  it('queues a supplemental script font set and submits it as a styleAuthoring request', async () => {
    setup({ wordStyles: stylesFixture() })
    let closed = 0
    await act(async () => { root.render(<NativeWordStyleDialog open onClose={() => { closed++ }} />) })
    // Default supplemental script is Jpan; set a typeface and queue.
    await setInput(byLabel('Script typeface'), 'MS Mincho')
    await clickButton('Queue script font')
    // Queue a removal of another script entry too.
    await clickButton('Remove script font')
    await clickButton('Review expanded authoring')
    expect(closed).toBe(1)
    expect(prepare).toHaveBeenCalledTimes(1)
    const request = prepare.mock.calls[0][0]
    expect(request.domain).toBe('styleAuthoring')
    expect(request.ops).toEqual([
      { op: 'setThemeSupplementalFont', scheme: 'major', script: 'Jpan', typeface: 'MS Mincho' },
      { op: 'setThemeSupplementalFont', scheme: 'major', script: 'Jpan', typeface: null }
    ])
    expect(toasts().some(toast => toast.type === 'error')).toBe(false)
  })

  it('disables the set action without a typeface and never mixes with the base queue', async () => {
    setup({ wordStyles: stylesFixture() })
    await act(async () => { root.render(<NativeWordStyleDialog open onClose={() => undefined} />) })
    const setButton = Array.from(document.querySelectorAll('button'))
      .find(candidate => candidate.textContent === 'Queue script font')!
    expect(setButton.hasAttribute('disabled')).toBe(true)
    await setInput(byLabel('Script typeface'), '  ')
    expect(setButton.hasAttribute('disabled')).toBe(true)
    // The removal action is always available: supplemental entries are optional.
    const removeButton = Array.from(document.querySelectorAll('button'))
      .find(candidate => candidate.textContent === 'Remove script font')!
    expect(removeButton.hasAttribute('disabled')).toBe(false)
    await clickButton('Remove script font')
    // Queued but not yet submitted; the base style review stays disabled.
    const baseReview = Array.from(document.querySelectorAll('button'))
      .find(candidate => candidate.textContent === 'Review native style changes')!
    expect(baseReview.hasAttribute('disabled')).toBe(true)
    expect(prepare).not.toHaveBeenCalled()
  })
})
