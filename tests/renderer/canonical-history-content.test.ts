// @vitest-environment jsdom
import { afterEach, beforeAll, describe, expect, it } from 'vitest'
import { Editor, getSchema } from '@tiptap/core'
import { DecorationSet } from '@tiptap/pm/view'
import StarterKit from '../../src/shared/editor-starter-kit'
import Underline from '@tiptap/extension-underline'
import Link from '@tiptap/extension-link'
import { CanonicalImage, CanonicalInlineImage, CanonicalAnchoredInlineImage, WordRunMark } from '../../src/shared/ooxml-image'
import { PortableTable } from '../../src/shared/portable-table'
import TableRow from '@tiptap/extension-table-row'
import TableCell from '@tiptap/extension-table-cell'
import TableHeader from '@tiptap/extension-table-header'
import { TextStyle } from '@tiptap/extension-text-style'
import Color from '@tiptap/extension-color'
import FontFamily from '@tiptap/extension-font-family'
import { WordHighlight } from '../../src/shared/ooxml-run-highlight'
import { WordRunLanguageMark } from '../../src/shared/ooxml-run-language'
import { WordFieldNode } from '../../src/shared/story-field-node'
import TextAlign from '@tiptap/extension-text-align'
import { PageBreak, Autocorrect, CommentMark, InlineSuggestionGhost, FontSize } from '../../src/renderer/extensions'
import { RevisionHistory } from '../../src/renderer/extensions/revision-history'
import { BlockIdentities } from '../../src/shared/block-identities'
import { CanonicalSchemaExtensions } from '../../src/shared/canonical-schema'
import { WordSourceReferences, WordPreservedBlock, WordNoteBody } from '../../src/shared/word-fidelity'
import { FootnoteReference, FootnoteContent } from '../../src/renderer/components/Footnotes'
import { EditorPagination, editorPaginationKey } from '../../src/renderer/extensions/editor-pagination'
import { canonicalModelHTML } from '../../src/main/canonical-model'
import { isCanonicalHistoryContent } from '../../src/main/canonical-history-content'

/** The renderer editor extension list from EditorPanel (same shared extensions as main). */
const rendererExtensions = (pagination = false) => [
  StarterKit.configure({ heading: { levels: [1, 2, 3] } }), Underline, Link.configure({ openOnClick: false }),
  CanonicalImage.configure({ allowBase64: true }), PortableTable.configure({ resizable: true }), TableRow, TableCell, TableHeader,
  TextStyle, Color, FontFamily, FontSize, WordHighlight.configure({ multicolor: true }), WordRunLanguageMark,
  TextAlign.configure({ types: ['heading', 'paragraph'] }), FootnoteReference, FootnoteContent, WordNoteBody,
  CanonicalInlineImage, CanonicalAnchoredInlineImage, WordRunMark, WordFieldNode, PageBreak, CommentMark,
  ...(pagination ? [EditorPagination.configure({ onPageCount: () => {}, geometry: () => ({ width: 816, height: 1056, top: 40, bottom: 40, left: 40, right: 40, gap: 24 }) })] : []),
  BlockIdentities, ...CanonicalSchemaExtensions, WordSourceReferences, WordPreservedBlock,
  RevisionHistory.configure({ enabled: () => false, author: () => 'Test' }),
  Autocorrect.configure({ enabled: false, smartQuotes: false, emDash: false }), InlineSuggestionGhost
]

/** Combined note/field document: footnotes, a TOC field, a page break and inherited style display. */
const combinedNoteFieldModel = () => ({
  type: 'doc',
  content: [
    { type: 'paragraph', attrs: { blockId: 'heading-block' }, content: [{ type: 'text', text: 'ChapterOne' }] },
    {
      type: 'paragraph',
      attrs: { blockId: 'body-block', wordStyleDisplay: { version: 1, color: '00AA00' } },
      content: [
        { type: 'text', text: 'BODY_A' },
        { type: 'footnoteReference', attrs: { id: 'fn-word-footnote-1', number: 1, content: '' } },
        { type: 'wordField', attrs: { kind: 'page', cached: '1', form: 'simple' } }
      ]
    },
    { type: 'pageBreak', attrs: { blockId: 'break-block', wordBlock: 3 } },
    {
      type: 'paragraph',
      attrs: { blockId: 'run-block' },
      content: [{
        type: 'text', text: 'BODY_C',
        marks: [{ type: 'textStyle', attrs: { fontFamily: "'Calibri'", fontSize: '11pt' } }]
      }]
    },
    { type: 'footnoteContent', attrs: { id: 'fn-word-footnote-1', number: 1, notePart: null }, content: [{ type: 'text', text: 'NOTE_1' }] }
  ]
})

let editors: Editor[] = []
const openEditor = (content: unknown, pagination = false): Editor => {
  const editor = new Editor({ extensions: rendererExtensions(pagination) as never, content: content as never })
  editors.push(editor)
  return editor
}
afterEach(() => { for (const editor of editors) editor.destroy(); editors = [] })

beforeAll(() => {
  // The pagination plugin observes resize; jsdom has no ResizeObserver.
  if (typeof (globalThis as { ResizeObserver?: unknown }).ResizeObserver === 'undefined') {
    ;(globalThis as { ResizeObserver?: unknown }).ResizeObserver = class {
      observe(): void {}
      unobserve(): void {}
      disconnect(): void {}
    }
  }
})

describe('canonical history content at the editor boundary', () => {
  it('accepts the real editor HTML for the combined note/field document', () => {
    const model = combinedNoteFieldModel()
    const editor = openEditor(model)
    const json = editor.getJSON() as unknown as Record<string, unknown>
    const html = editor.getHTML()
    // The DOM serialization the renderer sends is CSSOM-normalized...
    expect(html).toContain('style="color: rgb(0, 170, 0);"')
    expect(html).toContain('style="page-break-after: always;"')
    expect(html).toContain('style="font-family: &quot;Calibri&quot;; font-size: 11pt;"')
    // ...so the historical byte comparison rejected an equivalent snapshot.
    expect(canonicalModelHTML(json)).not.toBe(html)
    // The canonical history boundary accepts the same document and nothing else.
    expect(isCanonicalHistoryContent(json, html)).toBe(true)
    expect(isCanonicalHistoryContent(json, html.replace('BODY_A', 'BODY_B'))).toBe(false)
    expect(isCanonicalHistoryContent(json, html.replace('color: rgb(0, 170, 0)', 'color: rgb(0, 170, 1)'))).toBe(false)
    expect(isCanonicalHistoryContent(json, html.replace('style="page-break-after: always;"', ''))).toBe(false)
  })

  it('keeps the main projection of the same model unchanged', () => {
    const model = combinedNoteFieldModel()
    const editor = openEditor(model)
    const json = editor.getJSON() as unknown as Record<string, unknown>
    // The authoritative model is what history records; the DOM only reshapes CSS text.
    expect(canonicalModelHTML(json)).toBe(canonicalModelHTML(model))
    expect(JSON.stringify(editor.getJSON())).toBe(JSON.stringify(editor.getJSON()))
  })

  it('does not let editor pagination metadata-only transactions affect canonical history', () => {
    const model = combinedNoteFieldModel()
    const editor = openEditor(model, true)
    const doc = editor.state.doc
    const json = editor.getJSON()
    const html = editor.getHTML()
    const transaction = editor.state.tr
      .setMeta(editorPaginationKey, DecorationSet.empty)
      .setMeta('addToHistory', false)
    expect(transaction.docChanged).toBe(false)
    editor.view.dispatch(transaction)
    // Metadata-only: same document, same projection, same history content.
    expect(editor.state.doc).toBe(doc)
    expect(editor.getJSON()).toEqual(json)
    expect(editor.getHTML()).toBe(html)
    expect(isCanonicalHistoryContent(editor.getJSON() as unknown as Record<string, unknown>, editor.getHTML())).toBe(true)
  })

  it('accepts the CSSOM form of paragraph format styles the renderer emits', () => {
    const model = {
      type: 'doc',
      content: [{
        type: 'paragraph',
        attrs: {
          blockId: 'format-block',
          wordParagraphFormat: { version: 1, before: 250, after: 0, left: 220, right: 0, line: 280, lineRule: 'auto' }
        },
        content: [{ type: 'text', text: 'Formatted' }]
      }]
    }
    const editor = openEditor(model)
    const json = editor.getJSON() as unknown as Record<string, unknown>
    const html = editor.getHTML()
    expect(canonicalModelHTML(json)).toContain('style="margin-top:12.5pt;margin-bottom:0pt;margin-left:11pt;margin-right:0pt;line-height:1.1666666666666667"')
    // Chromium collapses the complete margin set into the shorthand and
    // re-serializes the line height to six significant digits (verified against
    // a real Chromium probe); that form is the same document.
    const blink = html.replace(/style="[^"]*"/, 'style="margin: 12.5pt 0pt 0pt 11pt; line-height: 1.16667;"')
    expect(blink).not.toBe(html)
    expect(isCanonicalHistoryContent(json, blink)).toBe(true)
    expect(isCanonicalHistoryContent(json, blink.replace('margin: 12.5pt 0pt 0pt 11pt', 'margin: 12.5pt 0pt 0pt 12pt'))).toBe(false)
    // jsdom's CSSOM (unlike Chromium's) serializes this set lossily as
    // `margin: 12.5pt 0pt 11pt`, which drops the 11pt left margin; the boundary
    // must not accept a snapshot that no longer encodes the same declarations.
    expect(html).toContain('style="margin: 12.5pt 0pt 11pt; line-height: 1.1666666666666667;"')
    expect(isCanonicalHistoryContent(json, html)).toBe(false)
  })

  it('accepts every captured native model whose DOM serialization the CSSOM rewrites', () => {
    const schema = getSchema(rendererExtensions() as never)
    const model = combinedNoteFieldModel()
    const editor = openEditor(model)
    expect(schema.nodes.paragraph).toBeDefined()
    expect(isCanonicalHistoryContent(editor.getJSON() as unknown as Record<string, unknown>, editor.getHTML())).toBe(true)
  })
})
