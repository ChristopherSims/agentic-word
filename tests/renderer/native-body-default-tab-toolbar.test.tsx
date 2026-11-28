// @vitest-environment jsdom
import { editorJSON } from '../helpers/editor-json'
/**
 * Toolbar affordance for a bound default body-tab interval: the control's
 * aria-label switches to "Insert tab at next Word stop" whenever the selection's
 * paragraph carries a BOUND default-tab context (binding only, never
 * eligibility: a disabled control still shows the accurate label). The legacy
 * label stays stable for every paragraph without a bound default context.
 */
import React, { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { Editor, type JSONContent } from '@tiptap/core'
import StarterKit from '../../src/shared/editor-starter-kit'
import { CanonicalSchemaExtensions } from '../../src/shared/canonical-schema'
import { WordSourceReferences } from '../../src/shared/word-fidelity'
import { useAppStore } from '../../src/renderer/store/app-store'
import { Toolbar } from '../../src/renderer/components/Toolbar'

vi.mock('../../src/renderer/components/NativeAnchoredDrawingDialog', () => ({ NativeAnchoredDrawingDialog: () => null }))
vi.mock('../../src/renderer/components/NativeWordObjectDialog', () => ({ NativeWordObjectDialog: () => null }))
;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true
let editor: Editor | undefined
let root: Root | undefined
const elements: HTMLElement[] = []
afterEach(() => {
  act(() => { root?.unmount(); editor?.destroy() })
  root = undefined; editor = undefined
  for (const element of elements.splice(0)) element.remove()
  vi.restoreAllMocks()
})

const CHECKSUM = 'sha256:' + 'a'.repeat(64)
const SETTINGS_CHECKSUM = 'sha256:' + 'c'.repeat(64)
const STALE_SETTINGS = 'sha256:' + 'd'.repeat(64)
const STYLES = { version: 1, checksum: CHECKSUM, defaultParagraphStyleId: null, defaultCharacterStyleId: null, styles: [] }
const rootDefaults = (overrides: Record<string, unknown> = {}) => ({
  version: 1, intervalTwips: 720, settingsChecksum: SETTINGS_CHECKSUM, stylesChecksum: CHECKSUM, ...overrides
})
const defaultContext = (overrides: Record<string, unknown> = {}) => ({
  ...rootDefaults(), paragraphStyleId: 'Normal', ...overrides
})
const bodyTabs = { version: 1, stylesChecksum: CHECKSUM, paragraphStyleId: 'Normal', inheritedStops: [] }

const defaultParagraph = (content: JSONContent[] = [{ type: 'text', text: 'Before After' }]): JSONContent =>
  ({ type: 'paragraph', attrs: {
    wordStyleId: 'Normal',
    wordStyleDisplay: { version: 1, bodyTabs, bodyTabDefaults: defaultContext() }
  }, content })

const legacyParagraph = (content: JSONContent[] = [{ type: 'text', text: 'Before After' }]): JSONContent =>
  ({ type: 'paragraph', attrs: { wordParagraphFormat: { version: 1, tabs: [{ position: 1440, alignment: 'left' }] } }, content })

function mount(content: JSONContent[], docAttrs: Record<string, unknown> = {}) {
  vi.spyOn(window, 'requestAnimationFrame').mockReturnValue(0)
  const element = document.createElement('div'), host = document.createElement('div')
  elements.push(element, host); document.body.append(element, host)
  editor = new Editor({ element, extensions: [StarterKit, ...CanonicalSchemaExtensions, WordSourceReferences],
    content: { type: 'doc', attrs: docAttrs, content } })
  useAppStore.setState({ inspectorOpen: false })
  root = createRoot(host)
  act(() => root!.render(<Toolbar editor={editor!} onOpen={() => {}} onNew={() => {}} onSave={() => {}} />))
  return editor
}

const defaultButton = () => document.querySelector<HTMLButtonElement>('[aria-label="Insert tab at next Word stop"]')
const legacyButton = () => document.querySelector<HTMLButtonElement>('[aria-label="Insert tab at explicit stop"]')

describe('default body-tab toolbar affordance', () => {
  it('labels the control for the default grid and inserts an atom without changing text', () => {
    const current = mount([defaultParagraph()], { wordStyles: STYLES, wordBodyTabDefaults: rootDefaults() })
    act(() => { current.commands.setTextSelection(7) })
    expect(legacyButton()).toBeNull()
    expect(defaultButton()!.disabled).toBe(false)
    act(() => defaultButton()!.click())
    const body = editorJSON(current!).content!
    expect(body[0].content!.filter(node => node.type === 'wordTab')).toHaveLength(1)
    expect(body[0].content!.map(node => node.text ?? '').join('')).toBe('Before After')
  })
  it('keeps the legacy label for a direct-stop paragraph without a default context', () => {
    const current = mount([legacyParagraph()])
    act(() => { current.commands.setTextSelection(7) })
    expect(defaultButton()).toBeNull()
    expect(legacyButton()!.disabled).toBe(false)
  })
  it('keeps the legacy label and stays disabled for a stale default context', () => {
    const current = mount([defaultParagraph()],
      { wordStyles: STYLES, wordBodyTabDefaults: rootDefaults({ settingsChecksum: STALE_SETTINGS }) })
    act(() => { current.commands.setTextSelection(7) })
    expect(defaultButton()).toBeNull()
    expect(legacyButton()!.disabled).toBe(true)
  })
  it('shows the default label even when insertion is disabled (binding, not eligibility)', () => {
    const filled = defaultParagraph(Array.from({ length: 32 }, () => ({ type: 'wordTab' as const })))
    const current = mount([filled], { wordStyles: STYLES, wordBodyTabDefaults: rootDefaults() })
    act(() => { current.commands.setTextSelection(1) })
    expect(defaultButton()).not.toBeNull()
    expect(defaultButton()!.disabled).toBe(true)
    expect(legacyButton()).toBeNull()
  })
})
