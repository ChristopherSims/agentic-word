// @vitest-environment jsdom
import { editorJSON } from '../helpers/editor-json'
import { describe, expect, it } from 'vitest'
import { Editor } from '@tiptap/core'
import StarterKit from '../../src/shared/editor-starter-kit'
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
      { 'data-word-field-kind': 'toc', 'data-word-field-pagenumbers': 'yes', 'data-word-field-text': 'x' },
      { 'data-word-field-kind': 'page', 'data-word-field-pagenumbers': '0', 'data-word-field-text': '1' },
      // switch parameters are only valid on the kind that can emit them
      { 'data-word-field-kind': 'page', 'data-word-field-separator': ':', 'data-word-field-text': '1' },
      { 'data-word-field-kind': 'ref', 'data-word-field-bookmark': 'Target',
        'data-word-field-number-format': 'ROMAN', 'data-word-field-case-format': 'Upper',
        'data-word-field-text': 'x' },
      { 'data-word-field-kind': 'ref', 'data-word-field-bookmark': 'Target',
        'data-word-field-case-format': 'SmallCaps', 'data-word-field-text': 'x' },
      { 'data-word-field-kind': 'toc', 'data-word-field-number-format': 'ROMAN', 'data-word-field-text': 'x' },
      { 'data-word-field-kind': 'toc', 'data-word-field-case-format': 'Upper', 'data-word-field-text': 'x' },
      { 'data-word-field-kind': 'page', 'data-word-field-case-format': 'Upper', 'data-word-field-text': '1' },
      { 'data-word-field-kind': 'page', 'data-word-field-omit-levels': '1-2', 'data-word-field-text': '1' },
      { 'data-word-field-kind': 'ref', 'data-word-field-bookmark': 'Target',
        'data-word-field-scope-bookmark': 'Target', 'data-word-field-text': 'x' },
      // omit windows and style mappings are bounded and validated
      { 'data-word-field-kind': 'toc', 'data-word-field-omit-levels': '4-2', 'data-word-field-text': 'x' },
      { 'data-word-field-kind': 'toc', 'data-word-field-omit-levels': 'a-b', 'data-word-field-text': 'x' },
      { 'data-word-field-kind': 'toc', 'data-word-field-pagenumbers': '0',
        'data-word-field-omit-levels': '1-2', 'data-word-field-text': 'x' },
      { 'data-word-field-kind': 'toc', 'data-word-field-style-mappings': 'Custom,X', 'data-word-field-text': 'x' },
      { 'data-word-field-kind': 'toc', 'data-word-field-style-mappings': 'Has,Comma,,1', 'data-word-field-text': 'x' },
      { 'data-word-field-kind': 'toc', 'data-word-field-style-mappings': 'One,1;One,2', 'data-word-field-text': 'x' },
      { 'data-word-field-kind': 'toc', 'data-word-field-scope-bookmark': 'has space', 'data-word-field-text': 'x' },
      // a separator that cannot be represented is refused, never sanitized
      { 'data-word-field-kind': 'toc', 'data-word-field-separator': '', 'data-word-field-text': 'x' },
      { 'data-word-field-kind': 'toc', 'data-word-field-separator': 'abcdefghi', 'data-word-field-text': 'x' },
      { 'data-word-field-kind': 'toc', 'data-word-field-separator': 'a"b', 'data-word-field-text': 'x' },
      { 'data-word-field-kind': 'toc', 'data-word-field-separator': 'a\\b', 'data-word-field-text': 'x' },
      { 'data-word-field-kind': 'toc', 'data-word-field-separator': 'a\u0000b', 'data-word-field-text': 'x' },
      { 'data-word-field-kind': 'toc', 'data-word-field-pagenumbers': '0',
        'data-word-field-separator': ':', 'data-word-field-text': 'x' },
      // display number formats come from the modeled token set only
      { 'data-word-field-kind': 'page', 'data-word-field-number-format': 'Ordinal', 'data-word-field-text': '1' },
      { 'data-word-field-kind': 'page', 'data-word-field-number-format': 'arabic', 'data-word-field-text': '1' },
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

  it('rebuilds every bounded switch attribute from HTML without dropping one', () => {
    expect(wordFieldNodeAttrsFromHtml(element({
      'data-word-field-kind': 'toc', 'data-word-field-levels': '1-3',
      'data-word-field-pagenumbers': '0', 'data-word-field-text': 'Intro'
    }))).toEqual({ kind: 'toc', levels: { from: 1, to: 3 }, pageNumbers: false, cached: 'Intro' })
    expect(wordFieldNodeAttrsFromHtml(element({
      'data-word-field-kind': 'toc', 'data-word-field-pagenumbers': '1',
      'data-word-field-separator': ' - ', 'data-word-field-text': 'Intro\t1'
    }))).toEqual({ kind: 'toc', pageNumbers: true, separator: ' - ', cached: 'Intro\t1' })
    expect(wordFieldNodeAttrsFromHtml(element({
      'data-word-field-kind': 'numPages', 'data-word-field-number-format': 'roman', 'data-word-field-text': 'iv'
    }))).toEqual({ kind: 'numPages', numberFormat: 'roman', cached: 'iv' })
    // Structured TOC switches: ranged omission, style mappings, bookmark scope.
    expect(wordFieldNodeAttrsFromHtml(element({
      'data-word-field-kind': 'toc', 'data-word-field-omit-levels': '2-3',
      'data-word-field-style-mappings': 'Custom Head,1;Sidebar,2',
      'data-word-field-scope-bookmark': 'PartTwo', 'data-word-field-text': 'Intro\t1'
    }))).toEqual({ kind: 'toc', omitLevels: { from: 2, to: 3 },
      styleMappings: [{ style: 'Custom Head', level: 1 }, { style: 'Sidebar', level: 2 }],
      scopeBookmark: 'PartTwo', cached: 'Intro\t1' })
    // REF case format.
    expect(wordFieldNodeAttrsFromHtml(element({
      'data-word-field-kind': 'ref', 'data-word-field-bookmark': 'Target',
      'data-word-field-case-format': 'Upper', 'data-word-field-text': 'CHAPTER ONE'
    }))).toEqual({ kind: 'ref', bookmark: 'Target', caseFormat: 'Upper', cached: 'CHAPTER ONE' })
    // REF number format (provable only against a numeric bookmark text).
    expect(wordFieldNodeAttrsFromHtml(element({
      'data-word-field-kind': 'ref', 'data-word-field-bookmark': 'Target',
      'data-word-field-number-format': 'roman', 'data-word-field-text': 'iv'
    }))).toEqual({ kind: 'ref', bookmark: 'Target', numberFormat: 'roman', cached: 'iv' })
    // A page-number field may still carry an explicit `false` hyperlink flag.
    expect(wordFieldNodeAttrsFromHtml(element({
      'data-word-field-kind': 'page', 'data-word-field-hyperlink': '0', 'data-word-field-text': '1'
    }))).toEqual({ kind: 'page', hyperlink: false, cached: '1' })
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
      'kind', 'bookmark', 'levels', 'hyperlink', 'pageNumbers', 'omitLevels', 'separator', 'styleMappings',
      'scopeBookmark', 'preserveTabs', 'preserveLineBreaks', 'numberFormat', 'caseFormat', 'form', 'cached'
    ])
    expect(WORD_FIELD_EXTENSION_REGISTRATION.nodeName).toBe(WORD_FIELD_NODE_NAME)
    expect(WORD_FIELD_EXTENSION_REGISTRATION.attributes)
      .toEqual(['kind', 'bookmark', 'levels', 'hyperlink', 'pageNumbers', 'omitLevels', 'separator', 'styleMappings',
        'scopeBookmark', 'preserveTabs', 'preserveLineBreaks', 'numberFormat', 'caseFormat', 'form', 'cached'])
    expect(WORD_FIELD_EXTENSION_REGISTRATION.htmlAllowList).toEqual(['span[data-word-field]'])
    expect(WORD_FIELD_EXTENSION_REGISTRATION.htmlAttributes).toEqual([
      'data-word-field-kind', 'data-word-field-bookmark', 'data-word-field-levels', 'data-word-field-hyperlink',
      'data-word-field-pagenumbers', 'data-word-field-omit-levels', 'data-word-field-separator',
      'data-word-field-style-mappings', 'data-word-field-scope-bookmark', 'data-word-field-preserve-tabs',
      'data-word-field-preserve-line-breaks', 'data-word-field-number-format',
      'data-word-field-case-format', 'data-word-field-form', 'data-word-field-text'
    ])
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
    const omission = render({ kind: 'toc', levels: { from: 1, to: 2 }, pageNumbers: false, cached: 'Intro' }) as unknown as
      [string, Record<string, string>, string]
    expect(omission[1]).toMatchObject({ 'data-word-field-pagenumbers': '0' })
    expect(omission[1]['data-word-field-separator']).toBeUndefined()
    const separated = render({ kind: 'toc', levels: { from: 1, to: 2 }, separator: ' - ', cached: 'Intro\t1' }) as unknown as
      [string, Record<string, string>, string]
    expect(separated[1]).toMatchObject({ 'data-word-field-separator': ' - ' })
    expect(separated[1]['data-word-field-pagenumbers']).toBeUndefined()
    const formatted = render({ kind: 'numPages', numberFormat: 'roman', cached: 'iv' }) as unknown as
      [string, Record<string, string>, string]
    expect(formatted[1]).toMatchObject({ 'data-word-field-number-format': 'roman' })
    const invalid = render({ kind: 'dde', cached: 'x' }) as unknown as [string, Record<string, string>, string]
    expect(invalid[1]).toEqual({ 'data-word-field': 'invalid' })
  })

  it('round-trips every authored switch through the real editor schema', () => {
    const cases: Array<{ attrs: Record<string, unknown>; instruction: string }> = [
      { attrs: { kind: 'toc', preserveTabs: true, preserveLineBreaks: true, cached: 'A\tB\nC\t1' },
        instruction: ' TOC \\w \\x \\z \\u ' },
      { attrs: { kind: 'page', numberFormat: 'Hex', cached: 'A' }, instruction: ' PAGE \\* Hex ' },
      { attrs: { kind: 'toc', levels: { from: 1, to: 3 }, pageNumbers: false, cached: 'Intro' },
        instruction: ' TOC \\o "1-3" \\n \\z \\u ' },
      { attrs: { kind: 'toc', levels: { from: 1, to: 3 }, separator: ' - ', cached: 'Intro\t1' },
        instruction: ' TOC \\o "1-3" \\p " - " \\z \\u ' },
      { attrs: { kind: 'page', numberFormat: 'ROMAN', cached: 'IV' }, instruction: ' PAGE \\* ROMAN ' },
      { attrs: { kind: 'numPages', numberFormat: 'roman', cached: 'iv' }, instruction: ' NUMPAGES \\* roman ' },
      { attrs: { kind: 'toc', levels: { from: 1, to: 2 }, omitLevels: { from: 2, to: 2 }, cached: 'A\t1B' },
        instruction: ' TOC \\o "1-2" \\n 2-2 \\z \\u ' },
      { attrs: { kind: 'toc', styleMappings: [{ style: 'Custom Head', level: 1 }], scopeBookmark: 'Part',
          cached: 'A\t1' },
        instruction: ' TOC \\t "Custom Head,1" \\b Part \\z \\u ' },
      { attrs: { kind: 'ref', bookmark: 'Target', caseFormat: 'Upper', cached: 'CHAPTER ONE' },
        instruction: ' REF Target \\* Upper ' },
      // Legacy parameter set: unchanged instruction and no invented switches.
      { attrs: { kind: 'ref', bookmark: 'Target', cached: 'Chapter One' }, instruction: ' REF Target ' }
    ]
    for (const { attrs, instruction } of cases) {
      const editor = new Editor({
        extensions: [StarterKit, WordFieldNode],
        content: { type: 'doc', content: [{ type: 'paragraph', content: [{ type: WORD_FIELD_NODE_NAME, attrs }] }] }
      })
      try {
        const field = editorJSON(editor!).content?.[0].content?.[0]
        expect(field?.type).toBe(WORD_FIELD_NODE_NAME)
        // Every declared switch attribute is materialized by the schema, so an
        // absent parameter is an explicit `null` and never a lost key.
        for (const key of ['pageNumbers', 'separator', 'numberFormat']) {
          expect(Object.prototype.hasOwnProperty.call(field?.attrs ?? {}, key)).toBe(true)
        }
        expect(wordStoryFieldNodeInstruction(field as never)).toBe(instruction)
        const html = editor.getHTML()
        expect(html).not.toContain('instruction')
        const reimported = new Editor({ extensions: [StarterKit, WordFieldNode], content: html })
        try {
          const again = editorJSON(reimported!).content?.[0].content?.[0]
          expect(again?.type).toBe(WORD_FIELD_NODE_NAME)
          expect(wordStoryFieldNodeParams(again?.attrs as never))
            .toEqual(wordStoryFieldNodeParams(field?.attrs as never))
          expect(wordStoryFieldNodeInstruction(again as never)).toBe(instruction)
          expect(reimported.getHTML()).toBe(html)
        } finally { reimported.destroy() }
      } finally { editor.destroy() }
    }
    // A legacy parameter set renders exactly the pre-existing HTML: the new
    // switches are absent (materialized as `null`), never emitted as defaults.
    const legacy = new Editor({
      extensions: [StarterKit, WordFieldNode],
      content: { type: 'doc', content: [{ type: 'paragraph',
        content: [{ type: WORD_FIELD_NODE_NAME, attrs: { kind: 'page', cached: '1' } }] }] }
    })
    try {
      expect(editorJSON(legacy!).content?.[0].content?.[0].attrs)
        .toMatchObject({ pageNumbers: null, separator: null, numberFormat: null })
      const html = legacy.getHTML()
      expect(html).not.toContain('data-word-field-pagenumbers')
      expect(html).not.toContain('data-word-field-separator')
      expect(html).not.toContain('data-word-field-number-format')
    } finally { legacy.destroy() }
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
      const json = editorJSON(editor!)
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
        const again = editorJSON(reimported!).content?.[0].content?.[1]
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
      expect(JSON.stringify(editorJSON(editor!))).not.toContain(WORD_FIELD_NODE_NAME)
    } finally { editor.destroy() }
  })
})
