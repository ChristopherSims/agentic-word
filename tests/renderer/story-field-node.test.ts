// @vitest-environment jsdom
import { describe, expect, it } from 'vitest'
import { Editor } from '@tiptap/core'
import StarterKit from '@tiptap/starter-kit'
import {
  WORD_FIELD_EXTENSION_REGISTRATION, WORD_FIELD_NODE_NAME, WordFieldNode, isWordFieldNodeValue,
  wordFieldNodeAttrsFromHtml
} from '../../src/shared/story-field-node'
import { isWordStoryFieldNode, wordStoryFieldNodeInstruction, wordStoryFieldNodeParams } from '../../src/shared/word-story-fields'

const element = (attributes: Record<string, string>, textContent: string | null = null) => ({
  getAttribute: (name: string) => (name in attributes ? attributes[name] : null),
  textContent
})

describe('authored story field inline atom (HTML boundary)', () => {
  it('rebuilds typed attributes from validated HTML attributes only', () => {
    expect(wordFieldNodeAttrsFromHtml(element({ 'data-word-field-kind': 'page', 'data-word-field-text': '1' })))
      .toEqual({ kind: 'page', cached: '1' })
    expect(wordFieldNodeAttrsFromHtml(element({
      'data-word-field-kind': 'ref', 'data-word-field-bookmark': 'Target',
      'data-word-field-hyperlink': '1', 'data-word-field-form': 'simple', 'data-word-field-text': 'Chapter One'
    }))).toEqual({ kind: 'ref', bookmark: 'Target', hyperlink: true, form: 'simple', cached: 'Chapter One' })
    expect(wordFieldNodeAttrsFromHtml(element({
      'data-word-field-kind': 'toc', 'data-word-field-levels': '1-3', 'data-word-field-text': 'Intro\t1'
    }))).toEqual({ kind: 'toc', levels: { from: 1, to: 3 }, cached: 'Intro\t1' })
    // The cached projection may fall back to the element's text content.
    expect(wordFieldNodeAttrsFromHtml(element({ 'data-word-field-kind': 'numPages' }, '3')))
      .toEqual({ kind: 'numPages', cached: '3' })
  })

  it('drops any node that would widen the typed contract', () => {
    const invalid: Array<Record<string, string>> = [
      // unknown kind / missing kind
      { 'data-word-field-kind': 'dde', 'data-word-field-text': 'x' },
      { 'data-word-field-text': 'x' },
      // ref requires a bookmark, toc refuses one
      { 'data-word-field-kind': 'ref', 'data-word-field-text': 'x' },
      { 'data-word-field-kind': 'toc', 'data-word-field-bookmark': 'Target', 'data-word-field-text': 'x' },
      // bookmark identity is validated, not sanitized
      { 'data-word-field-kind': 'ref', 'data-word-field-bookmark': 'has space', 'data-word-field-text': 'x' },
      { 'data-word-field-kind': 'ref', 'data-word-field-bookmark': '_ok', 'data-word-field-levels': '1-2',
        'data-word-field-text': 'x' },
      // levels are bounded and ordered
      { 'data-word-field-kind': 'toc', 'data-word-field-levels': '0-2', 'data-word-field-text': 'x' },
      { 'data-word-field-kind': 'toc', 'data-word-field-levels': '3-1', 'data-word-field-text': 'x' },
      { 'data-word-field-kind': 'toc', 'data-word-field-levels': '1..2', 'data-word-field-text': 'x' },
      // booleans and forms are explicit, never coerced
      { 'data-word-field-kind': 'page', 'data-word-field-hyperlink': 'yes', 'data-word-field-text': '1' },
      { 'data-word-field-kind': 'page', 'data-word-field-form': 'weird', 'data-word-field-text': '1' },
      // the cached projection is control-free and bounded
      { 'data-word-field-kind': 'page', 'data-word-field-text': 'bad\u0000text' },
      { 'data-word-field-kind': 'page', 'data-word-field-text': 'x'.repeat(100_001) }
    ]
    for (const attributes of invalid) {
      expect(wordFieldNodeAttrsFromHtml(element(attributes)), JSON.stringify(attributes)).toBe(false)
    }
    expect(wordFieldNodeAttrsFromHtml(element({ 'data-word-field-kind': 'page' }, '')))
      .toEqual({ kind: 'page', cached: '' })
  })

  it('never carries an instruction: the rendered value is derived from the parameters', () => {
    const attrs = wordFieldNodeAttrsFromHtml(element({
      'data-word-field-kind': 'ref', 'data-word-field-bookmark': 'Target', 'data-word-field-text': 'Chapter One'
    }))
    expect(attrs).not.toBe(false)
    const node = { type: WORD_FIELD_NODE_NAME, attrs: attrs as never } as const
    expect(isWordStoryFieldNode(node)).toBe(true)
    expect(isWordFieldNodeValue(node)).toBe(true)
    expect(wordStoryFieldNodeInstruction(node)).toBe(' REF Target ')
    // An instruction smuggled through markup is simply not part of the contract.
    expect(wordFieldNodeAttrsFromHtml(element({
      'data-word-field-kind': 'page', 'data-word-field-text': '1',
      'data-word-field-instruction': ' DDE excel sheet '
    }))).toEqual({ kind: 'page', cached: '1' })
  })

  it('registers as an inline, non-editable atom with the pinned attribute order', () => {
    expect(WordFieldNode.name).toBe('wordField')
    expect(WordFieldNode.config.inline).toBe(true)
    expect(WordFieldNode.config.atom).toBe(true)
    expect(WordFieldNode.config.group).toBe('inline')
    expect(Object.keys(WordFieldNode.config.addAttributes!.call({
      name: WORD_FIELD_NODE_NAME, options: {}, storage: {}, parent: undefined
    }))).toEqual([
      'kind', 'bookmark', 'levels', 'hyperlink', 'form', 'cached'
    ])
    expect(WORD_FIELD_EXTENSION_REGISTRATION.nodeName).toBe(WORD_FIELD_NODE_NAME)
    expect(WORD_FIELD_EXTENSION_REGISTRATION.attributes)
      .toEqual(['kind', 'bookmark', 'levels', 'hyperlink', 'form', 'cached'])
    expect(WORD_FIELD_EXTENSION_REGISTRATION.htmlAllowList).toEqual(['span[data-word-field]'])
  })

  it('renders a field span and refuses to render an invalid node value', () => {
    const render = (attrs: Record<string, unknown>) =>
      WordFieldNode.config.renderHTML!.call({
        name: WORD_FIELD_NODE_NAME, options: {}, storage: {}, parent: null
      }, {
        node: { type: WORD_FIELD_NODE_NAME, attrs } as never, HTMLAttributes: {}
      } as never)
    const valid = render({ kind: 'toc', levels: { from: 1, to: 2 }, cached: 'Intro\t1' }) as unknown as
      [string, Record<string, string>, string]
    expect(valid[0]).toBe('span')
    expect(valid[2]).toBe('Intro\t1')
    expect(valid[1]).toMatchObject({
      'data-word-field': 'true', contenteditable: 'false', class: 'word-field word-field-toc',
      'data-word-field-kind': 'toc', 'data-word-field-levels': '1-2', 'data-word-field-form': 'complex'
    })
    expect(valid[1]['data-word-field-bookmark']).toBeUndefined()
    const invalid = render({ kind: 'dde', cached: 'x' }) as unknown as [string, Record<string, string>, string]
    expect(invalid[1]).toEqual({ 'data-word-field': 'invalid' })
  })

  it('round-trips through a real editor schema without leaking provenance', () => {
    const editor = new Editor({
      extensions: [StarterKit, WordFieldNode],
      content: { type: 'doc', content: [{ type: 'paragraph', content: [
        { type: 'text', text: 'a ' },
        { type: WORD_FIELD_NODE_NAME, attrs: { kind: 'ref', bookmark: 'Target', hyperlink: true, cached: 'Chapter One' } },
        { type: 'text', text: ' b' }
      ] }] }
    })
    try {
      const json = editor.getJSON()
      const field = json.content?.[0].content?.[1]
      expect(field?.type).toBe(WORD_FIELD_NODE_NAME)
      expect(field?.attrs).toMatchObject({ kind: 'ref', bookmark: 'Target', hyperlink: true, cached: 'Chapter One' })
      const html = editor.getHTML()
      expect(html).toContain('data-word-field-kind="ref"')
      expect(html).toContain('data-word-field-bookmark="Target"')
      expect(html).toContain('Chapter One')
      expect(html).not.toContain('instruction')
      // HTML import rebuilds the same typed node and the same instruction.
      const reimported = new Editor({ extensions: [StarterKit, WordFieldNode], content: html })
      try {
        const again = reimported.getJSON().content?.[0].content?.[1]
        expect(again?.type).toBe(WORD_FIELD_NODE_NAME)
        expect(again?.attrs?.cached).toBe('Chapter One')
        expect(wordStoryFieldNodeParams(again?.attrs as never))
          .toEqual(wordStoryFieldNodeParams(field?.attrs as never))
        expect(wordStoryFieldNodeInstruction(again as never))
          .toBe(wordStoryFieldNodeInstruction(field as never))
        // Rendering is idempotent: an explicit `form` is emitted, never a guess.
        expect(reimported.getHTML()).toBe(html)
        expect((again?.attrs as { form?: string }).form).toBe('complex')
      } finally { reimported.destroy() }
    } finally { editor.destroy() }
  })

  it('drops hostile markup through the real parse pipeline', () => {
    const editor = new Editor({
      extensions: [StarterKit, WordFieldNode],
      content: '<p><span data-word-field-kind="dde" data-word-field-text="x">x</span></p>'
    })
    try {
      expect(JSON.stringify(editor.getJSON())).not.toContain(WORD_FIELD_NODE_NAME)
    } finally { editor.destroy() }
  })
})
