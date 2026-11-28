// @vitest-environment jsdom
import { editorJSON } from '../helpers/editor-json'
import React, { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { Editor, type JSONContent } from '@tiptap/core'
import StarterKit from '../../src/shared/editor-starter-kit'
import { CanonicalSchemaExtensions } from '../../src/shared/canonical-schema'
import { WordSourceReferences } from '../../src/shared/word-fidelity'
import { useAppStore } from '../../src/renderer/store/app-store'
import { Toolbar } from '../../src/renderer/components/Toolbar'
import { replaceEditorContent } from '../../src/renderer/utils/canonical-editor-content'

vi.mock('../../src/renderer/components/NativeAnchoredDrawingDialog', () => ({ NativeAnchoredDrawingDialog: () => null }))
vi.mock('../../src/renderer/components/NativeWordObjectDialog', () => ({ NativeWordObjectDialog: () => null }))
;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

type Stop = { position: number; alignment: string; leader?: string }
let editor: Editor | undefined
let root: Root | undefined
const elements: HTMLElement[] = []
const unmount = () => {
  act(() => { root?.unmount(); editor?.destroy() })
  root = undefined; editor = undefined
  for (const element of elements.splice(0)) element.remove()
}
afterEach(() => {
  unmount()
  vi.restoreAllMocks()
})

const underscore = (alignment: string): Stop[] => [
  { position: 1440, alignment, leader: 'underscore' }, { position: 2880, alignment, leader: 'underscore' }
]
// Underscore leaders mixed with the long-admitted none/dot/hyphen/middleDot and
// absent stops, all three provable kinds in one paragraph. The single control
// exposes no explicit leader choice, so eligibility is the whole contract.
const underscoreMix: Stop[] = [
  { position: 1440, alignment: 'left', leader: 'underscore' },
  { position: 2160, alignment: 'center', leader: 'middleDot' },
  { position: 2880, alignment: 'right', leader: 'dot' }
]
const underscoreLegacyMix: Stop[] = [
  { position: 1440, alignment: 'right', leader: 'underscore' },
  { position: 2160, alignment: 'left' },
  { position: 2880, alignment: 'center', leader: 'none' }
]
const paragraph = (
  tabs: Stop[],
  content: JSONContent[] = [{ type: 'text', text: 'Before After' }]
): JSONContent => ({ type: 'paragraph', attrs: { wordParagraphFormat: { version: 1, tabs } }, content })

function mount(content: JSONContent[]) {
  // Only the deferred focus scroll needs real DOM metrics; native proof covers it.
  vi.spyOn(window, 'requestAnimationFrame').mockReturnValue(0)
  const element = document.createElement('div'), host = document.createElement('div')
  elements.push(element, host); document.body.append(element, host)
  editor = new Editor({ element, extensions: [StarterKit, ...CanonicalSchemaExtensions, WordSourceReferences],
    content: { type: 'doc', content } })
  useAppStore.setState({ inspectorOpen: false })
  root = createRoot(host)
  act(() => root!.render(<Toolbar editor={editor!} onOpen={() => {}} onNew={() => {}} onSave={() => {}} />))
  return editor
}
const button = () => document.querySelector<HTMLButtonElement>('[aria-label="Insert tab at explicit stop"]')
const body = (current: Editor) => editorJSON(current!).content!
const tabsInDoc = (current: Editor) => body(current)
  .flatMap(node => node.content ?? []).filter(node => node.type === 'wordTab').length
const textNodes = (current: Editor) => body(current)
  .flatMap(node => node.content ?? []).filter(node => node.type === 'text').map(node => node.text ?? '')
const wordTabAtoms = (current: Editor) => body(current)
  .flatMap(node => node.content ?? []).filter(node => node.type === 'wordTab')
/**
 * The underscore leader glyph run is a layout concern owned by the measured
 * geometry path; it must never surface as canonical text, node attrs or
 * geometry attributes - not on insert and not in the serialized document.
 */
const assertNoUnderscoreLeaderGlyphs = (current: Editor, expectedText = 'Before After') => {
  const html = current.getHTML()
  expect(html).not.toContain('data-word-body-tab-width')
  expect(html).not.toContain('data-word-tab-leader')
  expect(html).not.toContain('data-word-body-tab-leader')
  for (const node of wordTabAtoms(current)) expect(Object.keys(node.attrs ?? {})).toHaveLength(0)
  expect(textNodes(current).join('')).toBe(expectedText)
}

describe('explicit underscore-leader body-tab toolbar', () => {
  it.each([
    { label: 'left underscore', tabs: underscore('left') },
    { label: 'right underscore', tabs: underscore('right') },
    { label: 'center underscore', tabs: underscore('center') },
    ...(['left', 'right', 'center'] as const).map(alignment => ({ label: `${alignment} heavy solid rule`,
      tabs: [{ position: 1440, alignment, leader: 'heavy' }] }))
  ])('exposes the existing control and inserts a structural atom at $label stops', ({ tabs }) => {
    const current = mount([paragraph(tabs)])
    act(() => { current.commands.setTextSelection(7) })
    expect(button()).not.toBeNull()
    expect(button()!.getAttribute('aria-label')).toBe('Insert tab at explicit stop')
    expect(button()!.disabled).toBe(false)
    act(() => button()!.click())
    expect(body(current)).toHaveLength(1)
    expect(tabsInDoc(current)).toBe(1)
    // The original paragraph text is preserved; only the atom is structural.
    expect(textNodes(current).join('')).toBe('Before After')
    // Stop-leader metadata stays on the paragraph format, unchanged.
    expect(body(current)[0].attrs!.wordParagraphFormat.tabs).toEqual(tabs)
    assertNoUnderscoreLeaderGlyphs(current)
    act(() => { current.commands.undo() })
    expect(tabsInDoc(current)).toBe(0)
    expect(body(current)[0].attrs!.wordParagraphFormat.tabs).toEqual(tabs)
    unmount()
  })

  it.each([
    { label: 'underscore/middleDot/dot mix', tabs: underscoreMix },
    { label: 'underscore with none and absent leaders', tabs: underscoreLegacyMix }
  ])('inserts at a $label while preserving text and stop-leader metadata', ({ tabs }) => {
    const current = mount([paragraph(tabs)])
    act(() => { current.commands.setTextSelection(7) })
    expect(button()!.disabled).toBe(false)
    act(() => button()!.click())
    expect(tabsInDoc(current)).toBe(1)
    expect(textNodes(current).join('')).toBe('Before After')
    expect(body(current)[0].attrs!.wordParagraphFormat.tabs).toEqual(tabs)
    assertNoUnderscoreLeaderGlyphs(current)
  })

  it('keeps both uniform and mixed stops reachable with the leader pairing intact', () => {
    const sets: Stop[][] = [
      [{ position: 1440, alignment: 'left', leader: 'underscore' }],
      underscoreMix,
      underscoreLegacyMix,
      [{ position: 1440, alignment: 'right', leader: 'underscore' }, { position: 2880, alignment: 'right', leader: 'hyphen' }]
    ]
    for (const tabs of sets) {
      const current = mount([paragraph(tabs)])
      act(() => { current.commands.setTextSelection(7) })
      expect(button()!.disabled).toBe(false)
      act(() => button()!.click())
      expect(tabsInDoc(current)).toBe(1)
      // Each stop keeps ITS OWN leader: underscore is never re-paired.
      expect(body(current)[0].attrs!.wordParagraphFormat.tabs).toEqual(tabs)
      act(() => { current.commands.undo() })
      expect(tabsInDoc(current)).toBe(0)
      unmount()
    }
  })

  it('undoes only the explicit underscore insertion immediately after an external HTML load', () => {
    const tabs = underscore('left')
    const current = mount([paragraph(tabs)])
    const loadedHtml = `<p data-word-format='${JSON.stringify({ version: 1, tabs })}'>Loaded text</p>`
    act(() => {
      replaceEditorContent(current, loadedHtml)
      current.commands.setTextSelection(6)
    })
    const loaded = editorJSON(current!)
    expect(tabsInDoc(current)).toBe(0)
    expect(editorJSON(current!).content![0].attrs!.wordParagraphFormat.tabs).toEqual(tabs)
    expect(button()!.disabled).toBe(false)
    act(() => button()!.click())
    expect(tabsInDoc(current)).toBe(1)
    expect(editorJSON(current!).content![0].attrs!.wordParagraphFormat.tabs).toEqual(tabs)
    assertNoUnderscoreLeaderGlyphs(current, 'Loaded text')
    act(() => { current.commands.undo() })
    expect(editorJSON(current!)).toEqual(loaded)
    expect(tabsInDoc(current)).toBe(0)
    act(() => { current.commands.redo() })
    expect(tabsInDoc(current)).toBe(1)
  })

  it('undoes and redoes an underscore insertion in isolation', () => {
    const tabs = underscore('center')
    const current = mount([paragraph(tabs)])
    const loaded = editorJSON(current!)
    act(() => { current.commands.setTextSelection(7) })
    expect(button()!.disabled).toBe(false)
    act(() => button()!.click())
    expect(tabsInDoc(current)).toBe(1)
    assertNoUnderscoreLeaderGlyphs(current)
    act(() => { current.commands.undo() })
    expect(editorJSON(current!)).toEqual(loaded)
    expect(tabsInDoc(current)).toBe(0)
    act(() => { current.commands.redo() })
    expect(tabsInDoc(current)).toBe(1)
    expect(body(current)[0].attrs!.wordParagraphFormat.tabs).toEqual(tabs)
  })

  it.each(['unproven', 'wave'])(
    'stays disabled for an unproven %s leader beside an underscore stop and changes nothing on click', leader => {
      const current = mount([paragraph([
        { position: 1440, alignment: 'left', leader: 'underscore' },
        { position: 2880, alignment: 'right', leader }
      ])])
      act(() => { current.commands.setTextSelection(7) })
      expect(button()!.disabled).toBe(true)
      const before = editorJSON(current!)
      act(() => button()!.click())
      expect(editorJSON(current!)).toEqual(before)
      expect(tabsInDoc(current)).toBe(0)
    })

  it.each(['decimal', 'bar', 'clear'])(
    'stays disabled for an underscore stop on an unproven %s kind and changes nothing on click', alignment => {
      const current = mount([paragraph([
        { position: 1440, alignment, leader: 'underscore' },
        { position: 2880, alignment: 'left', leader: 'hyphen' }
      ])])
      act(() => { current.commands.setTextSelection(7) })
      expect(button()!.disabled).toBe(true)
      const before = editorJSON(current!)
      act(() => button()!.click())
      expect(editorJSON(current!)).toEqual(before)
      expect(tabsInDoc(current)).toBe(0)
    })

  it('keeps literal "_" in the paragraph text as plain text, not a structural leader run', () => {
    const tabs = underscoreMix
    const current = mount([paragraph(tabs, [{ type: 'text', text: 'A_B_C' }])])
    act(() => { current.commands.setTextSelection(3) })
    expect(button()!.disabled).toBe(false)
    act(() => button()!.click())
    expect(tabsInDoc(current)).toBe(1)
    // The literal underscores survive verbatim in text nodes; the inserted atom
    // is a single attributeless structural tab between them, never a glyph run.
    expect(textNodes(current).join('')).toBe('A_B_C')
    expect(textNodes(current)).toEqual(['A_', 'B_C'])
    expect(wordTabAtoms(current)).toHaveLength(1)
    expect(current.getHTML()).not.toContain('data-word-tab-leader')
    expect(body(current)[0].attrs!.wordParagraphFormat.tabs).toEqual(tabs)
  })
})
