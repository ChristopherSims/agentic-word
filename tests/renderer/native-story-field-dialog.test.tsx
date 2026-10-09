// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest'
import { act } from 'react'
import { webcrypto } from 'node:crypto'
import { createRoot, type Root } from 'react-dom/client'
import { Editor } from '@tiptap/core'
import StarterKit from '@tiptap/starter-kit'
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
describe('native story field controls', () => {
  it('requests main-owned PAGE measurement rather than supplying renderer counts', async () => {
    vi.stubGlobal('crypto', webcrypto)
    const { prepare } = await mount()
    const select = async (index: number, label: string) => {
      await act(async () => document.querySelectorAll('[role="combobox"]')[index]
        .dispatchEvent(new MouseEvent('mousedown', { bubbles: true, button: 0 })))
      const option = Array.from(document.querySelectorAll('[role="option"]')).find(item => item.textContent === label)
      expect(option).toBeTruthy()
      await act(async () => (option as HTMLElement).click())
    }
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
