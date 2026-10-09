// @vitest-environment jsdom
/**
 * Component tests for the expanded `styleAuthoring` controls in the native
 * Word style dialog. These mount the real React component, the real app store
 * (with a stubbed editor) and a window transport double for IPC requests only,
 * and they assert the exact typed request the dialog builds with the real
 * shared authoring builders. They are renderer unit tests — not proof of the
 * native main-process pipeline, which the parent runs separately.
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
    { styleId: 'Normal', type: 'paragraph', name: 'Normal', basedOn: null, next: null, link: null, isDefault: true },
    { styleId: 'Heading1', type: 'paragraph', name: 'heading 1', basedOn: 'Normal', next: null, link: null, isDefault: false },
    { styleId: 'EmphasisChar', type: 'character', name: 'Emphasis Char', basedOn: null, next: null, link: null, isDefault: false }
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

/** Drive a MUI (non-native) Select: open it by placeholder text, then pick an option. */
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
const renderDialog = async (onClose: () => void = () => undefined) => {
  await act(async () => { root.render(<NativeWordStyleDialog open onClose={onClose} />) })
}

describe('NativeWordStyleDialog expanded styleAuthoring controls', () => {
  it('queues theme color and numbering authoring as a styleAuthoring request through the same review flow', async () => {
    setup({ wordStyles: stylesFixture() })
    let closed = 0
    await renderDialog(() => { closed++ })
    await setInput(byLabel('Theme color #RRGGBB'), '#00ff00')
    await clickButton('Queue theme color')
    await setInput(byLabel('Numbering instance (numId)'), '5')
    await setInput(byLabel('Level text'), '%1)')
    await clickButton('Queue level override')
    await clickButton('Queue continuation')
    await setInput(byLabel('Abstract numbering (abstractNumId)'), '0')
    await clickButton('Clear numbering style link')
    expect(document.body.textContent).toContain('Queued expanded authoring operations (4)')

    await clickButton('Review expanded authoring')
    await act(async () => { await Promise.resolve() })
    expect(closed).toBe(1)
    expect(useAppStore.getState().printPreviewOpen).toBe(false)
    expect(useAppStore.getState().chatSidebarOpen).toBe(true)
    expect(prepare).toHaveBeenCalledTimes(1)
    const request = prepare.mock.calls[0][0]
    expect(request.domain).toBe('styleAuthoring')
    expect(request.version).toBe(1)
    expect(request.ops).toEqual([
      { op: 'setThemeColor', slot: 'accent1', color: '00FF00' },
      { op: 'setNumberingOverrideLevel', numId: 5, ilvl: 0, level: { numFmt: 'decimal', lvlText: '%1)', suffix: 'tab' } },
      { op: 'setNumberingContinuation', numId: 5, ilvl: 0, mode: 'continue' },
      { op: 'linkNumberingStyle', abstractNumId: 0, ilvl: 0, styleId: null }
    ])
    expect(toasts().some(toast => /Save As/.test(toast.message))).toBe(true)
  })

  it('wires reciprocal linked styles through the real linkStyles operation (never a metadata write)', async () => {
    setup({ wordStyles: stylesFixture() })
    await renderDialog()
    await chooseSelect('Select a style', 'heading 1')
    await chooseSelect('No link', 'Emphasis Char')
    await clickButton('Queue link')
    expect(document.body.textContent).toContain('Queued expanded authoring operations (1)')
    expect(document.body.textContent).not.toContain('Queued native operations')

    await clickButton('Review expanded authoring')
    await act(async () => { await Promise.resolve() })
    expect(prepare).toHaveBeenCalledTimes(1)
    const request = prepare.mock.calls[0][0]
    expect(request.domain).toBe('styleAuthoring')
    expect(request.ops).toEqual([{ op: 'linkStyles', paragraphStyleId: 'Heading1', characterStyleId: 'EmphasisChar' }])
    // No raw setStyleMetadata write may bypass the reciprocal one-to-one checks.
    expect(request.ops.some((op: { op: string }) => op.op === 'setStyleMetadata')).toBe(false)
  })

  it('queues a full level override with explicit zero start and theme font, keeping the base queue separate', async () => {
    setup({ wordStyles: stylesFixture() })
    await renderDialog()
    await setInput(byLabel('Typeface'), 'Georgia')
    await clickButton('Queue theme font')
    await setInput(byLabel('Numbering instance (numId)'), '7')
    await setInput(byLabel('Level (ilvl)'), '1')
    await setInput(byLabel('Level start'), '0')
    await clickButton('Queue level override')
    await clickButton('Review expanded authoring')
    await act(async () => { await Promise.resolve() })
    const request = prepare.mock.calls[0][0]
    expect(request.domain).toBe('styleAuthoring')
    expect(request.ops).toEqual([
      { op: 'setThemeFont', scheme: 'major', script: 'latin', typeface: 'Georgia' },
      { op: 'setNumberingOverrideLevel', numId: 7, ilvl: 1, level: { numFmt: 'decimal', lvlText: '%1.', start: 0, suffix: 'tab' } }
    ])
  })

  it('refuses an invalid theme color at the form level without any IPC', async () => {
    setup({ wordStyles: stylesFixture() })
    await renderDialog()
    await setInput(byLabel('Theme color #RRGGBB'), 'red')
    await clickButton('Queue theme color')
    expect(prepare).not.toHaveBeenCalled()
    expect(document.body.textContent).not.toContain('Queued expanded authoring operations')
    expect(toasts().some(toast => toast.type === 'error' && /hex/.test(toast.message))).toBe(true)
  })

  it('offers no palette-slot clear action because every DrawingML slot is required', async () => {
    setup({ wordStyles: stylesFixture() })
    await renderDialog()
    const clear = Array.from(document.querySelectorAll('button')).find(candidate => candidate.textContent === 'Clear slot (required)')
    expect(clear, 'Clear slot (required)').toBeTruthy()
    expect((clear as HTMLButtonElement).disabled).toBe(true)
    expect(clear!.getAttribute('title')).toMatch(/required by the color scheme/)
    // The font reset stays reachable: it writes the schema-valid empty typeface.
    await clickButton('Reset typeface (empty)')
    expect(document.body.textContent).toContain('Queued expanded authoring operations (1)')
    await clickButton('Review expanded authoring')
    await act(async () => { await Promise.resolve() })
    const request = prepare.mock.calls[0][0]
    expect(request.domain).toBe('styleAuthoring')
    expect(request.ops).toEqual([{ op: 'setThemeFont', scheme: 'major', script: 'latin', typeface: null }])
  })

  it('keeps the existing base style queue on the style domain and gates the expanded button', async () => {
    setup({ wordStyles: stylesFixture() })
    await renderDialog()
    // The expanded review button is disabled while its queue is empty.
    const expandedButton = Array.from(document.querySelectorAll('button')).find(candidate => candidate.textContent === 'Review expanded authoring')!
    expect((expandedButton as HTMLButtonElement).disabled).toBe(true)
    await setInput(byLabel('Style name'), 'Callout Box')
    await setInput(byLabel('Style ID'), 'CalloutBox')
    await clickButton('Queue new style')
    expect(document.body.textContent).toContain('Queued native operations (1)')
    await clickButton('Review native style changes')
    await act(async () => { await Promise.resolve() })
    expect(prepare).toHaveBeenCalledTimes(1)
    const request = prepare.mock.calls[0][0]
    expect(request.domain).toBe('style')
    expect(request.ops[0]).toMatchObject({ op: 'defineStyle', styleId: 'CalloutBox', name: 'Callout Box' })
  })
})
