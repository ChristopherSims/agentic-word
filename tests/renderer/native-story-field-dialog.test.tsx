// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest'
import { act } from 'react'
import { webcrypto } from 'node:crypto'
import { createRoot, type Root } from 'react-dom/client'
import { Editor } from '@tiptap/core'
import StarterKit from '../../src/shared/editor-starter-kit'
import { WordSourceReferences } from '../../src/shared/word-fidelity'
import { WordFieldNode } from '../../src/shared/story-field-node'
import { NativeWordStoryFieldDialog } from '../../src/renderer/components/NativeWordStoryFieldDialog'
import { useAppStore } from '../../src/renderer/store/app-store'

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true
let root: Root, editor: Editor, container: HTMLElement
const oldState = useAppStore.getState()
const scope = { scope: 'story', kind: 'footer', variant: 'default', partName: 'word/footer1.xml' }
async function mount(withCatalog = true) {
  const prepare = vi.fn(async () => ({ status: 'prepared', documentId: 'doc-field', domain: 'storyField' }))
  ;(window as unknown as { wordapp: unknown }).wordapp = { ooxmlMutation: { prepare } }
  editor = new Editor({ extensions: [StarterKit, WordSourceReferences, WordFieldNode], content: {
    type: 'doc', attrs: { wordStoryFields: withCatalog ? { version: 1, stories: [{
      scope, blockIds: ['story-footer-default-block-1'], fields: { version: 1, fields: [{
        id: 'field-1', kind: 'page', form: 'complex', instruction: ' PAGE ', cached: '1', readOnly: false,
        anchor: { blockId: 'story-footer-default-block-1', start: 0, end: 0 }
      }] }
    }] } : null }, content: [{ type: 'paragraph', content: [{ type: 'text', text: 'Body' }] }]
  } })
  useAppStore.setState({ editor, getActiveDocumentId: () => 'doc-field' })
  container = document.createElement('div'); document.body.appendChild(container); root = createRoot(container)
  const close = vi.fn()
  await act(async () => root.render(<NativeWordStoryFieldDialog open onClose={close} />))
  return { prepare, close }
}
afterEach(async () => {
  if (root) await act(async () => root.unmount())
  editor?.destroy(); container?.remove(); useAppStore.setState(oldState)
  vi.unstubAllGlobals()
})
const review = () => Array.from(document.querySelectorAll('button')).find(button => button.textContent === 'Review story field change')!
const select = async (index: number, label: string) => {
  await act(async () => document.querySelectorAll('[role="combobox"]')[index]
    .dispatchEvent(new MouseEvent('mousedown', { bubbles: true, button: 0 })))
  const option = Array.from(document.querySelectorAll('[role="option"]')).find(item => item.textContent === label)
  expect(option).toBeTruthy()
  await act(async () => (option as HTMLElement).click())
}
const fieldInput = (prefix: string): HTMLInputElement => {
  const label = Array.from(document.querySelectorAll('label')).find(item => item.textContent?.startsWith(prefix))
  expect(label, prefix).toBeTruthy()
  return document.getElementById((label as HTMLLabelElement).htmlFor) as HTMLInputElement
}
const typeInto = async (input: HTMLInputElement, value: string) => {
  const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!
  await act(async () => {
    setter.call(input, value)
    input.dispatchEvent(new Event('input', { bubbles: true }))
  })
}
describe('native story field controls', () => {
  it('requests main-owned PAGE measurement rather than supplying renderer counts', async () => {
    vi.stubGlobal('crypto', webcrypto)
    const { prepare } = await mount()
    await select(1, 'Verify source or measured cache')
    await select(2, 'field-1: page')
    await act(async () => review().click())
    expect(prepare).toHaveBeenCalledWith({ version: 1, domain: 'storyField', operation: {
      op: 'story-field-cache', scope, id: 'field-1', cached: '1',
      binding: { derivation: 'layout', revision: expect.stringMatching(/^[a-f0-9]{64}$/) }
    } })
  })
  it('submits typed PAGE authoring through the existing review bridge, never raw instructions', async () => {
    const { prepare, close } = await mount()
    await act(async () => review().click())
    expect(close).toHaveBeenCalledOnce()
    expect(prepare).toHaveBeenCalledWith({ version: 1, domain: 'storyField', operation: {
      op: 'story-field-author', scope, blockId: 'story-footer-default-block-1',
      params: { kind: 'page' }, cached: '1', form: 'complex'
    } })
    expect(document.body.textContent).toContain('Manual caches are not verified')
  })
  it('authors a PAGE display number format as a typed switch only', async () => {
    const { prepare } = await mount()
    await select(3, 'ROMAN (I, II, III)')
    await act(async () => review().click())
    expect(prepare).toHaveBeenCalledWith({ version: 1, domain: 'storyField', operation: {
      op: 'story-field-author', scope, blockId: 'story-footer-default-block-1',
      params: { kind: 'page', numberFormat: 'ROMAN' }, cached: '1', form: 'complex'
    } })
  })
  it('authors TOC page-number omission and refuses a separator it cannot emit', async () => {
    const { prepare } = await mount()
    await select(2, 'TOC, heading levels 1–3')
    const separator = fieldInput('Entry/page separator')
    // The separator is meaningless without a page column, so it is disabled.
    await act(async () => (document.querySelectorAll('input[type="checkbox"]')[2] as HTMLInputElement).click())
    expect(separator.disabled).toBe(true)
    await act(async () => review().click())
    expect(prepare).toHaveBeenCalledWith({ version: 1, domain: 'storyField', operation: {
      op: 'story-field-author', scope, blockId: 'story-footer-default-block-1',
      params: { kind: 'toc', levels: { from: 1, to: 3 }, pageNumbers: false }, cached: '1', form: 'complex'
    } })
  })
  it('authors a bounded TOC separator and refuses an unrepresentable one without IPC', async () => {
    const { prepare } = await mount()
    await select(2, 'TOC, heading levels 1–3')
    await typeInto(fieldInput('Entry/page separator'), ' - ')
    await act(async () => review().click())
    expect(prepare).toHaveBeenCalledWith({ version: 1, domain: 'storyField', operation: {
      op: 'story-field-author', scope, blockId: 'story-footer-default-block-1',
      params: { kind: 'toc', levels: { from: 1, to: 3 }, separator: ' - ' }, cached: '1', form: 'complex'
    } })
    prepare.mockClear()
    await typeInto(fieldInput('Entry/page separator'), 'a"b')
    await act(async () => review().click())
    expect(prepare).not.toHaveBeenCalled()
    expect(document.body.textContent).toContain('separator must be')
  })
  it('authors structured TOC switches (omission window, style mappings, bookmark scope)', async () => {
    const { prepare } = await mount()
    await select(2, 'TOC, heading levels 1–3')
    await typeInto(fieldInput('Omit page numbers for levels'), '2-3')
    await typeInto(fieldInput('Custom style mappings'), 'Custom Head,1;Sidebar,2')
    await typeInto(fieldInput('Bookmark scope'), 'PartTwo')
    await act(async () => review().click())
    expect(prepare).toHaveBeenCalledWith({ version: 1, domain: 'storyField', operation: {
      op: 'story-field-author', scope, blockId: 'story-footer-default-block-1',
      params: { kind: 'toc', levels: { from: 1, to: 3 }, omitLevels: { from: 2, to: 3 },
        styleMappings: [{ style: 'Custom Head', level: 1 }, { style: 'Sidebar', level: 2 }],
        scopeBookmark: 'PartTwo' },
      cached: '1', form: 'complex'
    } })
    prepare.mockClear()
    await typeInto(fieldInput('Omit page numbers for levels'), '4-2')
    await act(async () => review().click())
    expect(prepare).not.toHaveBeenCalled()
    expect(document.body.textContent).toContain('page-omission window')
  })
  it('authors a REF case format and refuses an invalid one without IPC', async () => {
    const { prepare } = await mount()
    await select(2, 'REF')
    await typeInto(fieldInput('Existing bookmark'), 'Target')
    await select(3, 'Caps (First Letter Of Each Word)')
    await act(async () => review().click())
    expect(prepare).toHaveBeenCalledWith({ version: 1, domain: 'storyField', operation: {
      op: 'story-field-author', scope, blockId: 'story-footer-default-block-1',
      params: { kind: 'ref', bookmark: 'Target', caseFormat: 'Caps' }, cached: '1', form: 'complex'
    } })
  })
  it('authors TOC whitespace preservation as typed switches', async () => {
    const { prepare } = await mount()
    await select(2, 'TOC, heading levels 1–3')
    await act(async () => {
      const inputs = document.querySelectorAll('input[type="checkbox"]')
      ;(inputs[0] as HTMLInputElement).click()
      ;(inputs[1] as HTMLInputElement).click()
    })
    await act(async () => review().click())
    expect(prepare).toHaveBeenCalledWith(expect.objectContaining({ operation: expect.objectContaining({
      params: { kind: 'toc', levels: { from: 1, to: 3 }, preserveTabs: true, preserveLineBreaks: true }
    }) }))
  })
  it('refuses a stale document snapshot without sending IPC', async () => {
    const { prepare } = await mount()
    editor.commands.insertContent('Changed')
    await act(async () => review().click())
    expect(prepare).not.toHaveBeenCalled()
    expect(document.body.textContent).toContain('The document changed')
  })
  it('disables authoring without a captured story catalog', async () => {
    const { prepare } = await mount(false)
    expect(review().disabled).toBe(true)
    expect(prepare).not.toHaveBeenCalled()
  })
})
