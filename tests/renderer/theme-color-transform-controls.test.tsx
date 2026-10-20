// @vitest-environment jsdom
/**
 * Component tests for the palette color transform controls in the native Word
 * style dialog: staging the modeled subset (percent → ST_Percentage
 * thousandths), per-kind uniqueness, queueing a full replacement list through
 * the real shared builder, and the reviewed `styleAuthoring` submission.
 * Renderer unit tests only — the main-process proof lives in
 * tests/main/ooxml-theme-color-transforms.test.ts.
 */
import { describe, expect, it, afterEach, vi } from 'vitest'
import { createRoot, type Root } from 'react-dom/client'
import { act } from 'react'
import { NativeWordStyleDialog } from '../../src/renderer/components/NativeWordStyleDialog'
import { useAppStore } from '../../src/renderer/store/app-store'
import type { WordStyleSummary } from '../../src/shared/ooxml-style-metadata'
import { WORD_THEME_COLOR_TRANSFORMS } from '../../src/shared/ooxml-style-authoring'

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

const chooseSelect = async (placeholder: string, optionText: string) => {
  const combobox = Array.from(document.querySelectorAll('[role="combobox"]'))
    .find(node => (node.textContent || '').includes(placeholder))
  expect(combobox, `combobox "${placeholder}"`).toBeTruthy()
  await act(async () => { combobox!.dispatchEvent(new MouseEvent('mousedown', { bubbles: true })) })
  const option = Array.from(document.querySelectorAll('[role="option"]'))
    .find(node => (node.textContent || '').includes(optionText))
  expect(option, `option "${optionText}"`).toBeTruthy()
  await act(async () => { option!.dispatchEvent(new MouseEvent('click', { bubbles: true })) })
}

const toasts = () => useAppStore.getState().toasts

describe('NativeWordStyleDialog color transform controls', () => {
  it.each(['lumOff', 'satOff'])('queues signed %s offsets and refuses values below the bound', async kind => {
    setup({ wordStyles: stylesFixture() })
    await act(async () => { root.render(<NativeWordStyleDialog open onClose={() => undefined} />) })
    await chooseSelect('tint', kind)
    await setInput(byLabel('Value (%)'), '-100.001')
    await clickButton('Stage transform')
    expect(toasts().some(toast => toast.message.includes('between -100 and 100'))).toBe(true)
    await setInput(byLabel('Value (%)'), '-25.125')
    await clickButton('Stage transform')
    await clickButton('Queue transforms')
    await clickButton('Review expanded authoring')
    expect(prepare.mock.calls[0][0].ops).toEqual([
      { op: 'setThemeColorTransforms', slot: 'accent1', transforms: [{ kind, value: -25125 }] }
    ])
  })

  it('retains all eight staged transforms in order instead of truncating earlier entries', async () => {
    setup({ wordStyles: stylesFixture() })
    await act(async () => { root.render(<NativeWordStyleDialog open onClose={() => undefined} />) })
    let previous = 'tint'
    for (const kind of WORD_THEME_COLOR_TRANSFORMS) {
      if (kind !== previous) await chooseSelect(previous, kind)
      previous = kind
      await setInput(byLabel('Value (%)'), '50')
      await clickButton('Stage transform')
    }
    await clickButton('Queue transforms')
    await clickButton('Review expanded authoring')
    expect(prepare.mock.calls[0][0].ops).toEqual([
      { op: 'setThemeColorTransforms', slot: 'accent1',
        transforms: WORD_THEME_COLOR_TRANSFORMS.map(kind => ({ kind, value: 50000 })) }
    ])
  })

  it.each(['sat', 'satMod', 'satOff'])('queues the %s saturation control through reviewed authoring', async kind => {
    setup({ wordStyles: stylesFixture() })
    await act(async () => { root.render(<NativeWordStyleDialog open onClose={() => undefined} />) })
    // Stage each new kind through the same percent-valued control.
    await chooseSelect('tint', kind)
    await setInput(byLabel('Value (%)'), '50')
    await clickButton('Stage transform')
    await clickButton('Queue transforms')
    await clickButton('Review expanded authoring')
    expect(prepare.mock.calls[0][0].ops).toEqual([
      { op: 'setThemeColorTransforms', slot: 'accent1', transforms: [{ kind, value: 50000 }] }
    ])
  })

  it('stages percent values as ST_Percentage thousandths and submits the replacement list', async () => {
    setup({ wordStyles: stylesFixture() })
    let closed = 0
    await act(async () => { root.render(<NativeWordStyleDialog open onClose={() => { closed++ }} />) })
    // Slot: default accent1. Stage tint 40% → 40000.
    await setInput(byLabel('Value (%)'), '40')
    await clickButton('Stage transform')
    // Stage a second transform of another kind: switch kind to lumMod, 25.5% → 25500.
    await chooseSelect('tint', 'lumMod')
    await setInput(byLabel('Value (%)'), '25.5')
    await clickButton('Stage transform')
    await clickButton('Queue transforms')
    await clickButton('Review expanded authoring')
    expect(closed).toBe(1)
    expect(prepare).toHaveBeenCalledTimes(1)
    const request = prepare.mock.calls[0][0]
    expect(request.domain).toBe('styleAuthoring')
    expect(request.ops).toEqual([
      {
        op: 'setThemeColorTransforms', slot: 'accent1',
        transforms: [{ kind: 'tint', value: 40000 }, { kind: 'lumMod', value: 25500 }]
      }
    ])
    expect(toasts().some(toast => toast.type === 'error')).toBe(false)
  })

  it('refuses duplicate kinds and out-of-range percent at the form level, and queues a clear', async () => {
    setup({ wordStyles: stylesFixture() })
    await act(async () => { root.render(<NativeWordStyleDialog open onClose={() => undefined} />) })
    await setInput(byLabel('Value (%)'), '40')
    await clickButton('Stage transform')
    // Same kind again refuses with a toast and no state change.
    await setInput(byLabel('Value (%)'), '50')
    await clickButton('Stage transform')
    expect(toasts().some(toast => toast.message.includes('already staged'))).toBe(true)
    // Out-of-range percent refuses.
    await chooseSelect('tint', 'shade')
    await setInput(byLabel('Value (%)'), '140')
    await clickButton('Stage transform')
    expect(toasts().some(toast => toast.message.includes('between 0 and 100'))).toBe(true)
    // Non-numeric refuses.
    await setInput(byLabel('Value (%)'), 'abc')
    await clickButton('Stage transform')
    expect(toasts().some(toast => toast.message.includes('between 0 and 100'))).toBe(true)
    // Only the first staged transform survives; queue a clear-all op.
    await clickButton('Queue clear transforms')
    await clickButton('Review expanded authoring')
    const request = prepare.mock.calls[0][0]
    expect(request.ops).toEqual([{ op: 'setThemeColorTransforms', slot: 'accent1', transforms: [] }])
    expect(prepare).toHaveBeenCalledTimes(1)
  })
})
