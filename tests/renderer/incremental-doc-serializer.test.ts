// @vitest-environment jsdom
import { describe, it, expect } from 'vitest'
import { Editor } from '@tiptap/core'
import { WordSourceReferences } from '../../src/shared/word-fidelity'
import StarterKit from '../../src/shared/editor-starter-kit'
import { Table } from '@tiptap/extension-table'
import TableRow from '@tiptap/extension-table-row'
import TableCell from '@tiptap/extension-table-cell'
import TableHeader from '@tiptap/extension-table-header'
import { TextStyle } from '@tiptap/extension-text-style'
import Color from '@tiptap/extension-color'
import { createIncrementalDocSerializer } from '../../src/renderer/utils/editor-html-cache'

/**
 * The incremental serializer must be bit-identical to the editor's own
 * getHTML()/getJSON() for every document state, while re-serializing only
 * the blocks a transaction actually touched.
 */
describe('incremental document serializer (typing hot path)', () => {
  const makeEditor = (content: string) => new Editor({
    extensions: [
      StarterKit,
      TextStyle,
      Color,
      Table.configure({ resizable: true }),
      TableRow,
      TableCell,
      TableHeader
    ],
    content
  })

  const bigDoc = (paragraphs: number) =>
    Array.from({ length: paragraphs }, (_, i) =>
      i % 25 === 0
        ? `<h${(i % 3) + 1}>Heading ${i}</h${(i % 3) + 1}>`
        : `<p>Paragraph ${i}: the <strong>quick</strong> brown fox <em>jumps</em> over the lazy dog.</p>`
    ).join('') +
    '<table><tr><th>h1</th><th>h2</th></tr><tr><td>c1</td><td>c2</td></tr></table>'

  const expectAuthoritative = (editor: Editor, serializer: ReturnType<typeof createIncrementalDocSerializer>) => {
    const doc = editor.state.doc
    const html = serializer.serializeHtml(doc, () => editor.getHTML())
    expect(html).toBe(editor.getHTML())
    const json = serializer.serializeJson(doc, () => editor.getJSON())
    expect(json).toEqual(editor.getJSON())
    // Same-document repeat is a pure cache hit and stays identical
    expect(serializer.serializeHtml(doc, () => editor.getHTML())).toBe(editor.getHTML())
  }

  it('matches getHTML/getJSON on load and stays stable per document identity', () => {
    const editor = makeEditor(bigDoc(60))
    const serializer = createIncrementalDocSerializer(editor.schema)
    expectAuthoritative(editor, serializer)
    expect(serializer.stats().htmlSerialized).toBeGreaterThan(0)
    expect(serializer.stats().jsonSerialized).toBeGreaterThan(0)
    editor.destroy()
  })

  it('matches across a battery of representative transactions', () => {
    const editor = makeEditor(bigDoc(40))
    const serializer = createIncrementalDocSerializer(editor.schema)
    expectAuthoritative(editor, serializer)

    const apply = (label: string, run: () => void) => {
      run()
      try {
        expectAuthoritative(editor, serializer)
      } catch (error) {
        throw new Error(`serializer diverged after "${label}": ${(error as Error).message}`)
      }
    }

    // Plain typing inside a paragraph
    apply('type in paragraph', () => { editor.chain().command(({ tr }) => { tr.insertText(' typed', 12); return true }).run() })
    // Typing inside a heading (heading text changes)
    apply('type in heading', () => {
      let headingPos = -1
      editor.state.doc.descendants((node, pos) => { if (headingPos < 0 && node.type.name === 'heading') { headingPos = pos; return false } return true })
      editor.chain().command(({ tr }) => { tr.insertText('!', headingPos + 2); return true }).run()
    })
    // Mark changes (bold) inside a paragraph
    apply('toggle bold', () => { editor.chain().setTextSelection({ from: 15, to: 25 }).toggleBold().run() })
    apply('unset bold', () => { editor.chain().setTextSelection({ from: 15, to: 25 }).unsetAllMarks().run() })
    // Heading level attribute change
    apply('heading level attr', () => {
      let headingPos = -1
      editor.state.doc.descendants((node, pos) => { if (headingPos < 0 && node.type.name === 'heading') { headingPos = pos; return false } return true })
      editor.chain().command(({ tr }) => { tr.setNodeMarkup(headingPos, undefined, { level: 3 }); return true }).run()
    })
    // Block split / merge (block count changes)
    apply('split block', () => { editor.chain().setTextSelection(20).splitBlock().run() })
    apply('join backward', () => { editor.chain().setTextSelection(20).joinBackward().run() })
    // Deletion across block boundaries
    apply('delete range across blocks', () => { editor.chain().deleteRange({ from: 8, to: 60 }).run() })
    // Insert a table mid-document
    apply('insert table', () => { editor.chain().insertTable({ rows: 2, cols: 2, withHeaderRow: false }).run() })
    // Edit inside a table cell
    apply('edit table cell', () => {
      let cellPos = -1
      editor.state.doc.descendants((node, pos) => { if (cellPos < 0 && node.type.name === 'tableCell') { cellPos = pos; return false } return true })
      editor.chain().command(({ tr }) => { tr.insertText('cell-edit', cellPos + 2); return true }).run()
    })
    // Replace entire document content (all blocks change)
    apply('replace whole doc', () => {
      editor.chain().command(({ tr }) => {
        tr.replaceWith(0, tr.doc.content.size, editor.schema.nodeFromJSON({
          type: 'doc', content: [{ type: 'paragraph', content: [{ type: 'text', text: 'fresh' }] }]
        }).content)
        return true
      }).run()
    })
    // Back to a big document, then a long burst of single-character typing
    editor.chain().command(({ tr }) => {
      tr.replaceWith(0, tr.doc.content.size, editor.schema.nodeFromJSON(
        JSON.parse(JSON.stringify(makeEditorModel(bigDoc(30))))
      ).content)
      return true
    }).run()
    apply('reload big doc', () => {})
    for (let i = 0; i < 25; i++) {
      apply(`burst keystroke ${i}`, () => {
        // Insert into the first paragraph after the leading heading
        let target = -1
        editor.state.doc.descendants((node, pos) => {
          if (target < 0 && node.type.name === 'paragraph' && node.content.size > 0) { target = pos + 1; return false }
          return true
        })
        editor.chain().command(({ tr }) => { tr.insertText(String.fromCharCode(97 + (i % 26)), target); return true }).run()
      })
    }
    editor.destroy()
  })

  function makeEditorModel(html: string): Record<string, unknown> {
    const temp = makeEditor(html)
    const model = temp.getJSON()
    temp.destroy()
    return model
  }

  it('re-serializes only the touched block during a typing burst', () => {
    const editor = makeEditor(bigDoc(400))
    const serializer = createIncrementalDocSerializer(editor.schema)
    expectAuthoritative(editor, serializer)
    const before = serializer.stats()
    // 50 keystrokes into a paragraph near the start of a 400-block document
    for (let i = 0; i < 50; i++) {
      editor.chain().command(({ tr }) => { tr.insertText('x', 30 + i); return true }).run()
      expect(serializer.serializeHtml(editor.state.doc, () => editor.getHTML())).toBe(editor.getHTML())
      expect(serializer.serializeJson(editor.state.doc, () => editor.getJSON())).toEqual(editor.getJSON())
    }
    const after = serializer.stats()
    // Each keystroke rebuilds at most the one edited block in each projection;
    // never the whole 400-block document.
    expect(after.htmlSerialized - before.htmlSerialized).toBeLessThanOrEqual(50)
    expect(after.jsonSerialized - before.jsonSerialized).toBeLessThanOrEqual(50)
    expect(serializer.stats().blocks).toBeGreaterThan(300)
    editor.destroy()
  })

  it('keeps JSON top-level shape identical to ProseMirror (type/attrs/content order)', () => {
    const editor = makeEditor('<p>hello</p>')
    const serializer = createIncrementalDocSerializer(editor.schema)
    const incremental = serializer.serializeJson(editor.state.doc, () => editor.getJSON())
    const authoritative = editor.getJSON()
    expect(JSON.stringify(incremental)).toBe(JSON.stringify(authoritative))
    expect(Object.keys(incremental)).toEqual(Object.keys(authoritative))
    editor.destroy()
  })

  it('returned JSON snapshots are deeply frozen: mutating one cannot poison future authoritative snapshots', () => {
    const editor = makeEditor('<h1>Head</h1><p>body <strong>bold</strong> text</p><p>tail</p>')
    const serializer = createIncrementalDocSerializer(editor.schema)
    const snapshot = serializer.serializeJson(editor.state.doc, () => editor.getJSON())

    // The whole returned graph is deeply frozen. (In strict mode — the
    // bundled renderer — these writes throw TypeError; under transpiled test
    // transforms they are silent no-ops. Either way the mutation must never
    // land, which is the authority guarantee asserted below.)
    const paragraph = (snapshot.content as Array<Record<string, unknown>>)[1]
    const textNode = (paragraph.content as Array<Record<string, unknown>>)[0]
    const boldNode = (paragraph.content as Array<Record<string, unknown>>)[1]
    const attempt = (mutate: () => void) => { try { mutate() } catch { /* strict-mode TypeError */ } }
    expect(Object.isFrozen(snapshot)).toBe(true)
    expect(Object.isFrozen(snapshot.content)).toBe(true)
    expect(Object.isFrozen(paragraph)).toBe(true)
    expect(Object.isFrozen(textNode)).toBe(true)
    expect(Object.isFrozen(boldNode.marks)).toBe(true)
    expect(Object.isFrozen((boldNode.marks as unknown[])[0])).toBe(true)
    attempt(() => { (snapshot as { type?: unknown }).type = 'poisoned' })
    attempt(() => { textNode.text = 'poisoned' })
    attempt(() => { (paragraph as { attrs?: unknown }).attrs = { poisoned: true } })
    attempt(() => { ((boldNode.marks as Array<Record<string, unknown>>)[0]).type = 'em' })
    attempt(() => { (snapshot.content as unknown[]).push('poisoned') })
    // The snapshot itself must be untouched by every attempted mutation.
    expect(snapshot).toEqual(editor.getJSON())

    // The live ProseMirror state must NOT be frozen — only the cloned snapshot.
    expect(Object.isFrozen(editor.state.doc.attrs)).toBe(false)
    let liveParagraph: unknown = null
    editor.state.doc.forEach((child) => { if (!liveParagraph && child.type.name === 'paragraph') liveParagraph = child })
    expect(Object.isFrozen((liveParagraph as { attrs: unknown }).attrs)).toBe(false)

    // An unrelated edit must still produce an exact-authoritative snapshot.
    editor.chain().command(({ tr }) => { tr.insertText('x', 3); return true }).run()
    const after = serializer.serializeJson(editor.state.doc, () => editor.getJSON())
    expect(after).toEqual(editor.getJSON())
    expect(JSON.stringify(after)).toBe(JSON.stringify(editor.getJSON()))
    editor.destroy()
  })

  it('never freezes live root attrs and follows doc-attribute changes', () => {
    // Production OOXML root-attribute schema (wordSections/wordStories/...).
    const editor = new Editor({
      extensions: [StarterKit, WordSourceReferences],
      content: '<p>hello</p>'
    })
    const serializer = createIncrementalDocSerializer(editor.schema)
    serializer.serializeJson(editor.state.doc, () => editor.getJSON())
    expect(Object.isFrozen(editor.state.doc.attrs)).toBe(false)

    // A doc-attribute transaction (e.g. OOXML section/story metadata updates)
    // must be reflected in the next snapshot.
    editor.view.dispatch(editor.state.tr.setDocAttribute('wordSections', { sections: [{ index: 0 }] }))
    const snapshot = serializer.serializeJson(editor.state.doc, () => editor.getJSON())
    expect(snapshot).toEqual(editor.getJSON())
    expect(Object.isFrozen(editor.state.doc.attrs)).toBe(false)
    // Mutating the snapshot's attrs copy must not leak into the next snapshot
    // (throws in strict mode, silent no-op otherwise — either way no effect).
    try {
      ((snapshot.attrs as Record<string, { sections: unknown[] }>).wordSections.sections as unknown[]).push('poisoned')
    } catch { /* strict-mode TypeError */ }
    const next = serializer.serializeJson(editor.state.doc, () => editor.getJSON())
    expect(next).toEqual(editor.getJSON())
    editor.destroy()
  })

  it('fails closed to the authoritative serializer for non-plain docs (root marks)', () => {
    const editor = makeEditor('<p>hello</p>')
    const serializer = createIncrementalDocSerializer(editor.schema)
    const sentinel = { type: 'doc', authoritative: true }
    const fakeDoc = { marks: [{}] } as unknown as import('@tiptap/pm/model').Node
    expect(serializer.serializeJson(fakeDoc, () => sentinel)).toBe(sentinel)
    editor.destroy()
  })

  it('reuses blocks across index-shifting insertions (paragraph split)', () => {
    const editor = makeEditor(bigDoc(100))
    const serializer = createIncrementalDocSerializer(editor.schema)
    expectAuthoritative(editor, serializer)
    const before = serializer.stats()
    // Split a paragraph mid-document: every trailing block shifts index but
    // keeps node identity, so only the split products are re-serialized.
    editor.chain().setTextSelection(40).splitBlock().run()
    expect(serializer.serializeHtml(editor.state.doc, () => editor.getHTML())).toBe(editor.getHTML())
    expect(serializer.serializeJson(editor.state.doc, () => editor.getJSON())).toEqual(editor.getJSON())
    const after = serializer.stats()
    expect(after.htmlSerialized - before.htmlSerialized).toBeLessThanOrEqual(4)
    expect(after.jsonSerialized - before.jsonSerialized).toBeLessThanOrEqual(4)
    editor.destroy()
  })
})
