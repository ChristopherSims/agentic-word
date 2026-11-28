// @vitest-environment jsdom
import { editorJSON } from '../helpers/editor-json'
import { describe, expect, it } from 'vitest'
import { Editor, getSchema } from '@tiptap/core'
import { StarterKit } from '../../src/shared/editor-starter-kit'
import { CanonicalSchemaExtensions, WordTab } from '../../src/shared/canonical-schema'

const makeEditor = (content: string | object) =>
  new Editor({ extensions: [StarterKit, ...CanonicalSchemaExtensions], content })

const TAB = '\t'

describe('wordTab canonical atom', () => {
  it('is registered through CanonicalSchemaExtensions as an attributeless inline atom', () => {
    const schema = getSchema([StarterKit, ...CanonicalSchemaExtensions])
    const node = schema.nodes.wordTab
    expect(node).toBeDefined()
    expect(node.isInline).toBe(true)
    expect(node.isAtom).toBe(true)
    expect(node.isBlock).toBe(false)
    expect(node.spec.attrs ?? {}).toEqual({})
    expect(CanonicalSchemaExtensions).toContain(WordTab)
  })

  it('inserts via insertWordTab inside a paragraph with no arguments', () => {
    const editor = makeEditor('<p>Hello world</p>')
    try {
      editor.commands.setTextSelection(6)
      expect(editor.commands.insertWordTab()).toBe(true)
      const paragraph = editorJSON(editor!).content![0]
      expect(paragraph.type).toBe('paragraph')
      expect(paragraph.content!.map(node => node.type)).toEqual(['text', 'wordTab', 'text'])
      expect(paragraph.content![1]).toEqual({ type: 'wordTab' })
    } finally { editor.destroy() }
  })

  it('projects to a marked span containing a real tab character', () => {
    const editor = makeEditor('<p>A</p>')
    try {
      editor.commands.setTextSelection(2)
      editor.commands.insertWordTab()
      expect(editor.getHTML()).toBe(`<p>A<span data-word-tab="true">${TAB}</span></p>`)
    } finally { editor.destroy() }
  })

  it('parses a marked span back to the atom instead of flattening to literal text', () => {
    const reparsed = makeEditor(`<p>A<span data-word-tab="true">${TAB}</span>B</p>`)
    try {
      const content = editorJSON(reparsed!).content![0].content!
      expect(content.map(node => node.type)).toEqual(['text', 'wordTab', 'text'])
      expect(content[1]).toEqual({ type: 'wordTab' })
    } finally { reparsed.destroy() }
  })

  it('ignores arbitrary serialized children inside a marked span', () => {
    const reparsed = makeEditor('<p>A<span data-word-tab="true">bogus <b>content</b></span>B</p>')
    try {
      const content = editorJSON(reparsed!).content![0].content!
      expect(content.map(node => node.type)).toEqual(['text', 'wordTab', 'text'])
      expect(content[1]).toEqual({ type: 'wordTab' })
    } finally { reparsed.destroy() }
  })

  it('does not claim ordinary spans or plain literal tabs', () => {
    const editor = makeEditor(`<p>A<span>${TAB}</span>B</p><p>C${TAB}D</p>`)
    try {
      const json = editorJSON(editor!)
      expect(JSON.stringify(json)).not.toContain('wordTab')
      const first = json.content![0].content!
      expect(first.every(node => node.type === 'text')).toBe(true)
      expect(json.content![1].content!.every(node => node.type === 'text')).toBe(true)
    } finally { editor.destroy() }
  })

  it('exposes a tab character through text serialization (renderText)', () => {
    const editor = makeEditor(`<p>A<span data-word-tab="true">${TAB}</span>B</p>`)
    try {
      expect(editor.getText()).toBe(`A${TAB}B`)
    } finally { editor.destroy() }
  })

  it('does not bind Tab or Shift+Tab keyboard shortcuts', () => {
    const editor = makeEditor('<p>AB</p>')
    try {
      editor.commands.setTextSelection(2)
      const before = JSON.stringify(editorJSON(editor!))
      // Any existing Tab/Shift+Tab handling (focus/list/table navigation) is
      // untouched; what matters is no shortcut inserts a wordTab or edits text.
      editor.commands.keyboardShortcut('Tab')
      editor.commands.keyboardShortcut('Shift-Tab')
      expect(JSON.stringify(editorJSON(editor!))).toBe(before)
      expect(before).not.toContain('wordTab')
    } finally { editor.destroy() }
  })

  it('starts its own undo event so insertion after load does not undo the document', () => {
    const editor = makeEditor('<p>Hello world</p>')
    try {
      editor.commands.setTextSelection(6)
      editor.commands.insertWordTab()
      expect(editorJSON(editor!).content![0].content!.map(node => node.type)).toEqual(['text', 'wordTab', 'text'])
      editor.commands.undo()
      // Only the insertion is undone; the loaded document content survives.
      expect(editorJSON(editor!).content![0].content!.map(node => node.type)).toEqual(['text'])
      expect(editor.getText()).toBe('Hello world')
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
            { type: 'wordTab', marks: [{ type: 'bold' }] },
            { type: 'text', text: 'B' }
          ]
        }]
      }
    })
    try {
      const atom = editorJSON(editor!).content![0].content![1]
      expect(atom.type).toBe('wordTab')
      expect(atom.marks).toEqual([{ type: 'bold' }])
      expect(atom.attrs).toBeUndefined()
    } finally { editor.destroy() }
  })

  it('drops malformed wordTab attributes rather than retaining them', () => {
    const editor = new Editor({
      extensions: [StarterKit, ...CanonicalSchemaExtensions],
      content: {
        type: 'doc',
        content: [{
          type: 'paragraph',
          content: [{ type: 'wordTab', attrs: { width: 720, defaultStop: true, source: 'x' } }]
        }]
      }
    })
    try {
      expect(editorJSON(editor!).content![0].content![0]).toEqual({ type: 'wordTab' })
    } finally { editor.destroy() }
  })
})
