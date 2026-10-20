// @vitest-environment jsdom
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { NativeWordCatalogDialog } from '../../src/renderer/components/NativeWordCatalogDialog'
import { useAppStore } from '../../src/renderer/store/app-store'
import { isWordCatalogOperation, type WordAnnotations } from '../../src/shared/ooxml-annotations'

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true
let root: Root
let container: HTMLDivElement
const prepare = vi.fn(async (_request: unknown) => ({ status: 'prepared', documentId: 'rich-doc', domain: 'annotation' }))

async function setup() {
  prepare.mockClear()
  const annotations: WordAnnotations = {
    version: 1, revisions: [], comments: [{
      id: 'comment-rich', sourceId: '0', author: 'Ada', initials: null, date: null,
      status: 'open', text: 'Mixed marks', editableBody: false, bodyChecksum: `sha256:${'a'.repeat(64)}`,
      // Canonical captured body: the rich-body editor opens from this claim.
      body: { version: 1, paragraphs: [{ kind: 'paragraph', attributes: null, inlines: [
        { kind: 'text', text: 'Mixed ', bold: false, italic: false, underline: false, strike: false },
        { kind: 'text', text: 'marks', bold: false, italic: true, underline: false, strike: false }
      ] }] },
      anchors: [{ blockId: 'p-1', start: 0, end: 4 }], thread: null
    }]
  }
  ;(window as unknown as { wordapp: unknown }).wordapp = {
    ooxmlMutation: { prepare, cancel: vi.fn(), apply: vi.fn() }
  }
  useAppStore.setState({
    docTabs: [{ id: 'tab-rich', documentId: 'rich-doc' } as never], activeTabId: 'tab-rich',
    editor: { state: { doc: { attrs: { wordAnnotations: annotations } } }, commands: {} } as never,
    printPreviewOpen: false, chatSidebarOpen: false, toasts: []
  })
  container = document.createElement('div')
  document.body.appendChild(container)
  root = createRoot(container)
  await act(async () => root.render(<NativeWordCatalogDialog open onClose={() => {}} />))
}
const click = async (label: string) => {
  const button = Array.from(document.querySelectorAll('button')).find(node => node.textContent?.trim() === label)!
  await act(async () => button.click())
}
async function choose(index: number, label: string) {
  await act(async () => document.querySelectorAll('[role="combobox"]')[index]
    .dispatchEvent(new MouseEvent('mousedown', { bubbles: true })))
  const option = Array.from(document.querySelectorAll('[role="option"]')).find(node => node.textContent === label)!
  expect(option).toBeTruthy()
  await act(async () => option.dispatchEvent(new MouseEvent('click', { bubbles: true })))
}
async function fill(label: string, value: string) {
  const input = Array.from(document.querySelectorAll('input')).find(node => {
    const id = node.getAttribute('id')
    return id && Array.from(document.querySelectorAll('label')).some(candidate =>
      candidate.htmlFor === id && candidate.textContent === label)
  })!
  expect(input, label).toBeTruthy()
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(input, value)
    input.dispatchEvent(new Event('input', { bubbles: true }))
  })
}
async function toggle(label: string) {
  const wrapper = Array.from(document.querySelectorAll('label')).find(node => node.textContent === label)!
  await act(async () => (wrapper.querySelector('input') as HTMLInputElement).click())
}
afterEach(async () => {
  if (root) await act(async () => root.unmount())
  container?.remove()
  useAppStore.setState({ editor: null, docTabs: [], activeTabId: '', toasts: [] } as never)
})

describe('native rich comment review controls', () => {
  it('reviews an explicit rich-body replacement even when the flat-text adapter is read-only', async () => {
    await setup()
    await choose(0, 'Replace rich comment body')
    await choose(1, 'comment-rich')
    // The editor opened from the comment's canonical captured body: piece 1.2
    // is the seeded italic 'marks' run. Replace the first piece and drop it.
    await fill('Body text 1.1', 'Replacement')
    await click('Remove piece 1.2')
    await toggle('Italic 1.1')
    await click('Review native operation')
    const request = prepare.mock.calls[0]![0] as unknown as { operation: unknown }
    expect(request.operation).toEqual({
      op: 'comment-body', id: 'comment-rich', body: {
        version: 1, paragraphs: [{ kind: 'paragraph', attributes: null, inlines: [
          { kind: 'text', text: 'Replacement', bold: false, italic: true, underline: false, strike: false }
        ] }]
      }
    })
    expect(isWordCatalogOperation(request.operation)).toBe(true)
  })

  it('creates a rich comment with the exact tab and paragraph plain-text projection', async () => {
    await setup()
    await fill('Paragraph block ID', 'p-1')
    await fill('Start offset', '0')
    await fill('End offset', '4')
    await toggle('Use rich comment body')
    await click('Add text to paragraph 1')
    await fill('Body text 1.1', 'Alpha')
    await toggle('Bold 1.1')
    await click('Add tab to paragraph 1')
    await click('Add text to paragraph 1')
    await fill('Body text 1.3', 'Beta')
    await click('Add body paragraph')
    await click('Add text to paragraph 2')
    await fill('Body text 2.1', 'Gamma')
    await click('Review native operation')
    const request = prepare.mock.calls[0]![0] as unknown as { operation: { op: string; text: string; body: unknown } }
    expect(request.operation.op).toBe('comment-create')
    expect(request.operation.text).toBe('Alpha\tBeta\nGamma')
    expect(isWordCatalogOperation(request.operation)).toBe(true)
    expect(request.operation.body).toMatchObject({ paragraphs: [
      { inlines: [{ kind: 'text', bold: true }, { kind: 'tab' }, { kind: 'text', text: 'Beta' }] },
      { inlines: [{ text: 'Gamma' }] }
    ] })
  })
})
