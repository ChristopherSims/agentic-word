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

const hyphen = (alignment: string): Stop[] => [
  { position: 1440, alignment, leader: 'hyphen' }, { position: 2880, alignment, leader: 'hyphen' }
]
const middleDot = (alignment: string): Stop[] => [
  { position: 1440, alignment, leader: 'middleDot' }, { position: 2880, alignment, leader: 'middleDot' }
]
// Patterned leaders mixed with the long-admitted none/dot/absent stops, all
// three provable kinds in one paragraph.
const patternMix: Stop[] = [
  { position: 1440, alignment: 'left', leader: 'hyphen' },
  { position: 2160, alignment: 'center', leader: 'middleDot' },
  { position: 2880, alignment: 'right', leader: 'dot' }
]
const patternLegacyMix: Stop[] = [
  { position: 1440, alignment: 'right', leader: 'middleDot' },
  { position: 2160, alignment: 'left' },
  { position: 2880, alignment: 'center', leader: 'none' }
]
const legacyMix: Stop[] = [
  { position: 1440, alignment: 'left', leader: 'none' },
  { position: 2160, alignment: 'center' },
  { position: 2880, alignment: 'right', leader: 'dot' }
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
 * The patterned leader glyphs are layout concerns owned by the measured leader
 * run; they must never surface as canonical text, node attrs or geometry
 * attributes - not on insert and not in the serialized document.
 */
const assertNoLeaderGlyphs = (current: Editor, expectedText = 'Before After') => {
  const html = current.getHTML()
  expect(html).not.toContain('data-word-body-tab-width')
  expect(html).not.toContain('data-word-tab-leader')
  expect(html).not.toContain('data-word-body-tab-leader')
  expect(html).not.toContain('\u00b7')
  expect(JSON.stringify(editorJSON(current!))).not.toContain('\u00b7')
  for (const node of wordTabAtoms(current)) expect(Object.keys(node.attrs ?? {})).toHaveLength(0)
  expect(textNodes(current).join('')).toBe(expectedText)
}

describe('explicit patterned-leader body-tab toolbar', () => {
  it.each([
    { label: 'left hyphen', tabs: hyphen('left') },
    { label: 'right hyphen', tabs: hyphen('right') },
    { label: 'center hyphen', tabs: hyphen('center') },
    { label: 'left middleDot', tabs: middleDot('left') },
    { label: 'right middleDot', tabs: middleDot('right') },
    { label: 'center middleDot', tabs: middleDot('center') }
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
    assertNoLeaderGlyphs(current)
    act(() => { current.commands.undo() })
    expect(tabsInDoc(current)).toBe(0)
    expect(body(current)[0].attrs!.wordParagraphFormat.tabs).toEqual(tabs)
    unmount()
  })

  it.each([
    { label: 'patterned hyphen/middleDot/dot mix', tabs: patternMix },
    { label: 'patterned middleDot with none and absent leaders', tabs: patternLegacyMix }
  ])('inserts at a $label while preserving text and stop-leader metadata', ({ tabs }) => {
    const current = mount([paragraph(tabs)])
    act(() => { current.commands.setTextSelection(7) })
    expect(button()!.disabled).toBe(false)
    act(() => button()!.click())
    expect(tabsInDoc(current)).toBe(1)
    expect(textNodes(current).join('')).toBe('Before After')
    expect(body(current)[0].attrs!.wordParagraphFormat.tabs).toEqual(tabs)
    assertNoLeaderGlyphs(current)
  })

  it('leaves every old absent/none/dot mode reachable (uniform and mixed)', () => {
    const legacySets: Stop[][] = [
      [{ position: 1440, alignment: 'left' }],
      legacyMix,
      [{ position: 1440, alignment: 'right', leader: 'dot' }, { position: 2880, alignment: 'right' }],
      [{ position: 1440, alignment: 'center', leader: 'none' }]
    ]
    for (const tabs of legacySets) {
      const current = mount([paragraph(tabs)])
      act(() => { current.commands.setTextSelection(7) })
      expect(button()!.disabled).toBe(false)
      act(() => button()!.click())
      expect(tabsInDoc(current)).toBe(1)
      expect(body(current)[0].attrs!.wordParagraphFormat.tabs).toEqual(tabs)
      act(() => { current.commands.undo() })
      expect(tabsInDoc(current)).toBe(0)
      unmount()
    }
  })

  it('undoes only the explicit patterned-leader insertion immediately after an external HTML load', () => {
    const tabs = hyphen('left')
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
    assertNoLeaderGlyphs(current, 'Loaded text')
    act(() => { current.commands.undo() })
    expect(editorJSON(current!)).toEqual(loaded)
    expect(tabsInDoc(current)).toBe(0)
    act(() => { current.commands.redo() })
    expect(tabsInDoc(current)).toBe(1)
  })

  it('undoes and redoes a middleDot insertion in isolation', () => {
    const tabs = middleDot('center')
    const current = mount([paragraph(tabs)])
    const loaded = editorJSON(current!)
    act(() => { current.commands.setTextSelection(7) })
    expect(button()!.disabled).toBe(false)
    act(() => button()!.click())
    expect(tabsInDoc(current)).toBe(1)
    assertNoLeaderGlyphs(current)
    act(() => { current.commands.undo() })
    expect(editorJSON(current!)).toEqual(loaded)
    expect(tabsInDoc(current)).toBe(0)
    act(() => { current.commands.redo() })
    expect(tabsInDoc(current)).toBe(1)
    expect(body(current)[0].attrs!.wordParagraphFormat.tabs).toEqual(tabs)
  })

  it.each(['unproven', 'wave'])(
    'stays disabled for an unproven %s leader and changes nothing on click', leader => {
      const current = mount([paragraph([
        { position: 1440, alignment: 'left', leader }, { position: 2880, alignment: 'right', leader: 'hyphen' }
      ])])
      act(() => { current.commands.setTextSelection(7) })
      expect(button()!.disabled).toBe(true)
      const before = editorJSON(current!)
      act(() => button()!.click())
      expect(editorJSON(current!)).toEqual(before)
      expect(tabsInDoc(current)).toBe(0)
    })

  it.each(['decimal', 'bar', 'clear'])(
    'stays disabled for a patterned stop on an unproven %s kind and changes nothing on click', alignment => {
      const current = mount([paragraph([
        { position: 1440, alignment, leader: 'middleDot' }, { position: 2880, alignment: 'left', leader: 'hyphen' }
      ])])
      act(() => { current.commands.setTextSelection(7) })
      expect(button()!.disabled).toBe(true)
      const before = editorJSON(current!)
      act(() => button()!.click())
      expect(editorJSON(current!)).toEqual(before)
      expect(tabsInDoc(current)).toBe(0)
    })

  it('keeps literal "-" and U+00B7 in the paragraph text as plain text, not structural tabs', () => {
    const tabs = [
      { position: 1440, alignment: 'left', leader: 'hyphen' },
      { position: 2160, alignment: 'center', leader: 'middleDot' },
      { position: 2880, alignment: 'right', leader: 'none' }
    ]
    const current = mount([paragraph(tabs, [{ type: 'text', text: 'A-B\u00b7C' }])])
    act(() => { current.commands.setTextSelection(3) })
    expect(button()!.disabled).toBe(false)
    act(() => button()!.click())
    expect(tabsInDoc(current)).toBe(1)
    // The literal glyphs survive verbatim in text nodes; the inserted atom is a
    // single attributeless structural tab between them, never a glyph run.
    expect(textNodes(current).join('')).toBe('A-B\u00b7C')
    expect(textNodes(current)).toEqual(['A-', 'B\u00b7C'])
    expect(wordTabAtoms(current)).toHaveLength(1)
    expect(current.getHTML()).not.toContain('data-word-tab-leader')
    expect(body(current)[0].attrs!.wordParagraphFormat.tabs).toEqual(tabs)
  })
})
