// @vitest-environment jsdom
import { editorJSON } from '../helpers/editor-json'
import { describe, expect, it } from 'vitest'
import { Editor, getSchema } from '@tiptap/core'
import { StarterKit } from '../../src/shared/editor-starter-kit'
import { CanonicalSchemaExtensions, InlinePageBreak } from '../../src/shared/canonical-schema'
import { PageBreak } from '../../src/renderer/extensions'

const makeEditor = (content: string | object) =>
  new Editor({ extensions: [StarterKit, PageBreak, ...CanonicalSchemaExtensions], content })

describe('inlinePageBreak canonical atom', () => {
  it('is registered through CanonicalSchemaExtensions as an attributeless inline atom', () => {
    const schema = getSchema([StarterKit, ...CanonicalSchemaExtensions])
    const node = schema.nodes.inlinePageBreak
    expect(node).toBeDefined()
    expect(node.isInline).toBe(true)
    expect(node.isAtom).toBe(true)
    expect(node.isBlock).toBe(false)
    expect(node.spec.attrs ?? {}).toEqual({})
    expect(CanonicalSchemaExtensions).toContain(InlinePageBreak)
  })

  it('inserts via insertInlinePageBreak inside a paragraph', () => {
    const editor = makeEditor('<p>Hello world</p>')
    try {
      editor.commands.setTextSelection(6)
      expect(editor.commands.insertInlinePageBreak()).toBe(true)
      const paragraph = editorJSON(editor!).content![0]
      expect(paragraph.type).toBe('paragraph')
      expect(paragraph.content!.map(node => node.type)).toEqual(['text', 'inlinePageBreak', 'text'])
      expect(paragraph.content![1]).toEqual({ type: 'inlinePageBreak' })
    } finally { editor.destroy() }
  })

  it('projects to a marked br and parses marked br back with priority over hardBreak', () => {
    const editor = makeEditor('<p>A</p>')
    try {
      editor.commands.setTextSelection(2)
      editor.commands.insertInlinePageBreak()
      expect(editor.getHTML()).toBe('<p>A<br data-inline-page-break="true"></p>')
    } finally { editor.destroy() }
    const reparsed = makeEditor('<p>A<br data-inline-page-break="true">B</p>')
    try {
      const content = editorJSON(reparsed!).content![0].content!
      expect(content.map(node => node.type)).toEqual(['text', 'inlinePageBreak', 'text'])
      expect(content[1].marks ?? []).toEqual([])
    } finally { reparsed.destroy() }
  })

  it('leaves ordinary hardBreak and the legacy block pageBreak untouched', () => {
    const editor = makeEditor('<p>A<br>B</p><div data-page-break="true"></div>')
    try {
      const json = editorJSON(editor!)
      expect(json.content![0].content!.map(node => node.type)).toEqual(['text', 'hardBreak', 'text'])
      expect(json.content![1].type).toBe('pageBreak')
      expect(editor.getHTML()).toContain('<br>')
    } finally { editor.destroy() }
  })

  it('does not claim the hardBreak keyboard shortcut surface', () => {
    const schema = getSchema([StarterKit, PageBreak, ...CanonicalSchemaExtensions])
    expect(schema.nodes.hardBreak).toBeDefined()
    expect(schema.nodes.pageBreak).toBeDefined()
    // plain hardBreak still parses plain <br>; pageBreak still parses its div
    const editor = makeEditor('<p>A</p>')
    try {
      editor.commands.setTextSelection(2)
      editor.commands.setHardBreak()
      expect(editorJSON(editor!).content![0].content![1].type).toBe('hardBreak')
    } finally { editor.destroy() }
  })

  it('retains supported marks on the atom across JSON roundtrips like hardBreak', () => {
    const editor = new Editor({
      extensions: [StarterKit, ...CanonicalSchemaExtensions],
      content: {
        type: 'doc',
        content: [{
          type: 'paragraph',
          content: [
            { type: 'text', text: 'A' },
            { type: 'inlinePageBreak', marks: [{ type: 'bold' }] },
            { type: 'text', text: 'B' }
          ]
        }]
      }
    })
    try {
      const atom = editorJSON(editor!).content![0].content![1]
      expect(atom.type).toBe('inlinePageBreak')
      expect(atom.marks).toEqual([{ type: 'bold' }])
      // attributeless atoms carry no attrs in JSON
      expect(atom.attrs).toBeUndefined()
    } finally { editor.destroy() }
  })

  it('drops malformed inlinePageBreak attributes rather than retaining them', () => {
    const editor = new Editor({
      extensions: [StarterKit, ...CanonicalSchemaExtensions],
      content: {
        type: 'doc',
        content: [{
          type: 'paragraph',
          content: [{ type: 'inlinePageBreak', attrs: { page: 3, kind: 'manual' } }]
        }]
      }
    })
    try {
      expect(editorJSON(editor!).content![0].content![0]).toEqual({ type: 'inlinePageBreak' })
    } finally { editor.destroy() }
  })

  it('behaves like other inline atoms when editing around it', () => {
    const editor = makeEditor('<p>AB</p>')
    try {
      editor.commands.setTextSelection(2)
      editor.commands.insertInlinePageBreak()
      const $pos = editor.state.selection.$from
      expect($pos.nodeBefore?.type.name).toBe('inlinePageBreak')
      editor.commands.insertContent('X')
      const content = editorJSON(editor!).content![0].content!
      expect(content.map(node => node.type)).toEqual(['text', 'inlinePageBreak', 'text'])
      expect(content[2].text).toBe('XB')
    } finally { editor.destroy() }
  })
})
