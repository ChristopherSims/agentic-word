// @vitest-environment jsdom
import { editorJSON } from '../helpers/editor-json'
/**
 * Toolbar affordance for a bound decimal body-tab profile: the control's
 * aria-label switches to "Insert tab at next Word stop" whenever the
 * selection's paragraph carries a BOUND decimal context (binding only, never
 * eligibility: a disabled control still shows the accurate label). The default
 * and legacy labels stay stable otherwise.
 */
import React, { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { Editor, type JSONContent } from '@tiptap/core'
import StarterKit from '../../src/shared/editor-starter-kit'
import { CanonicalSchemaExtensions } from '../../src/shared/canonical-schema'
import { WordSourceReferences } from '../../src/shared/word-fidelity'
import { wordBodyTabDecimalProfileId } from '../../src/shared/word-body-tab-decimal'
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
const STALE_CHECKSUM = 'sha256:' + 'b'.repeat(64)
const STYLES = { version: 1, checksum: CHECKSUM, defaultParagraphStyleId: null, defaultCharacterStyleId: null, styles: [] }
const profile = (separator: '.' | ',' = '.') => ({
  version: 1, authority: 'system-regional', platform: 'win32', separator,
  profileId: wordBodyTabDecimalProfileId('win32', separator)
})
const bodyTabs = { version: 1, stylesChecksum: CHECKSUM, paragraphStyleId: 'Normal', inheritedStops: [] }
const decimalContext = (overrides: Record<string, unknown> = {}) => ({
  version: 1, profileId: profile().profileId, stylesChecksum: CHECKSUM, paragraphStyleId: 'Normal', ...overrides
})

const decimalParagraph = (content: JSONContent[] = [{ type: 'text', text: '1.25' }]): JSONContent =>
  ({ type: 'paragraph', attrs: {
    wordStyleId: 'Normal',
    wordStyleDisplay: { version: 1, bodyTabs, bodyTabDecimal: decimalContext() },
    wordParagraphFormat: { version: 1, tabs: [{ position: 1440, alignment: 'decimal' }] }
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

const decimalButton = () => document.querySelector<HTMLButtonElement>('[aria-label="Insert tab at next Word stop"]')
const legacyButton = () => document.querySelector<HTMLButtonElement>('[aria-label="Insert tab at explicit stop"]')

describe('decimal body-tab toolbar affordance', () => {
  it('labels the control for the next Word stop and inserts an atom without changing text', () => {
    const current = mount([decimalParagraph()], { wordStyles: STYLES, wordBodyTabDecimalProfile: profile() })
    act(() => { current.commands.setTextSelection(1) })
    expect(legacyButton()).toBeNull()
    expect(decimalButton()!.disabled).toBe(false)
    act(() => decimalButton()!.click())
    const body = editorJSON(current!).content!
    expect(body[0].content!.filter(node => node.type === 'wordTab')).toHaveLength(1)
    expect(body[0].content!.map(node => node.text ?? '').join('')).toBe('1.25')
  })
  it('does not claim the next target is decimal when a left stop comes first', () => {
    const mixed = decimalParagraph()
    mixed.attrs!.wordParagraphFormat = { version: 1, tabs: [
      { position: 1440, alignment: 'left' }, { position: 4320, alignment: 'decimal' }
    ] }
    const current = mount([mixed], { wordStyles: STYLES, wordBodyTabDecimalProfile: profile() })
    act(() => { current.commands.setTextSelection(1) })
    expect(decimalButton()!.disabled).toBe(false)
    expect(document.querySelector('[aria-label="Insert tab at next Word decimal stop"]')).toBeNull()
  })
  it('keeps the legacy label for a paragraph without a bound decimal context', () => {
    const current = mount([legacyParagraph()])
    act(() => { current.commands.setTextSelection(7) })
    expect(decimalButton()).toBeNull()
    expect(legacyButton()!.disabled).toBe(false)
  })
  it('keeps the legacy label and stays disabled for a stale decimal context', () => {
    const stale = decimalParagraph()
    ;(stale.attrs!.wordStyleDisplay as Record<string, unknown>).bodyTabDecimal = decimalContext({ stylesChecksum: STALE_CHECKSUM })
    const current = mount([stale], { wordStyles: STYLES, wordBodyTabDecimalProfile: profile() })
    act(() => { current.commands.setTextSelection(1) })
    expect(decimalButton()).toBeNull()
    expect(legacyButton()!.disabled).toBe(true)
  })
  it('shows the Word-stop label even when insertion is disabled (binding, not eligibility)', () => {
    const filled = decimalParagraph(Array.from({ length: 32 }, () => ({ type: 'wordTab' as const })))
    const current = mount([filled], { wordStyles: STYLES, wordBodyTabDecimalProfile: profile() })
    act(() => { current.commands.setTextSelection(1) })
    expect(decimalButton()).not.toBeNull()
    expect(decimalButton()!.disabled).toBe(true)
    expect(legacyButton()).toBeNull()
  })
})
