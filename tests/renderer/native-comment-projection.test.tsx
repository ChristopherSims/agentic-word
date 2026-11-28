// @vitest-environment jsdom
/**
 * Native comment projection + highlight decorations (renderer unit level).
 *
 * Proves that source-bound `wordAnnotations` anchors (blockId + UTF-16
 * offsets over block text) resolve onto exact ProseMirror ranges, that
 * unprovable anchors are omitted (never moved or guessed), and that the
 * decoration plugin restyles via metadata-only transactions without
 * re-walking the document. Unit tests — not proof of the main-process
 * publication pipeline.
 */
import { describe, expect, it } from 'vitest'
import { Editor } from '@tiptap/core'
import StarterKit from '../../src/shared/editor-starter-kit'
import TableRow from '@tiptap/extension-table-row'
import TableCell from '@tiptap/extension-table-cell'
import TableHeader from '@tiptap/extension-table-header'
import { PortableTable as Table } from '../../src/shared/portable-table'
import { BlockIdentities } from '../../src/shared/block-identities'
import { WordSourceReferences } from '../../src/shared/word-fidelity'
import { NodeSelection } from '@tiptap/pm/state'
import {
  NativeCommentHighlights,
  WordPreservedBlockWithComments,
  getNativeCommentHighlightState,
  getNativeCommentRange,
  nativeCommentHighlightKey,
  selectNativeCommentRange,
  setNativeCommentUi
} from '../../src/renderer/extensions/native-comment-highlights'
import {
  groupNativeCommentThreads,
  projectNativeComments
} from '../../src/renderer/utils/native-comment-projection'
import type { WordAnnotations, WordComment } from '../../src/shared/ooxml-annotations'

// sourceId defaults to null (unbound draft): catalogs reject duplicate w:id
// captures, so a shared default would make multi-comment fixtures invalid.
const comment = (overrides: Partial<WordComment>): WordComment => ({
  id: 'comment-1', sourceId: null, author: 'Ada', initials: null, date: '2026-10-15',
  status: 'open', text: 'Native comment', editableBody: true, bodyChecksum: null,
  anchors: [], thread: null, ...overrides
})

const catalog = (comments: WordComment[]): WordAnnotations => ({ version: 1, comments, revisions: [] })

const baseExtensions = () => [StarterKit, WordSourceReferences, BlockIdentities, NativeCommentHighlights]

const makeEditor = (content: string, extensions: unknown[] = baseExtensions()) =>
  new Editor({ extensions: extensions as never[], content })

const setCatalog = (editor: Editor, annotations: WordAnnotations) => {
  editor.commands.command(({ tr }) => { tr.setDocAttribute('wordAnnotations', annotations); return true })
}

/** Position of the first character of the text of the block with `blockId`. */
const blockStart = (editor: Editor, blockId: string): number => {
  let found = -1
  editor.state.doc.descendants((node, pos) => {
    if (node.attrs?.blockId === blockId && node.isTextblock) { found = pos + 1; return false }
    return true
  })
  if (found < 0) throw new Error(`block ${blockId} not found`)
  return found
}

describe('projectNativeComments', () => {
  it('resolves a single-block range to exact PM positions', () => {
    const editor = makeEditor('<p data-block-id="blk-1">hello world</p>')
    const from = blockStart(editor, 'blk-1')
    const projection = projectNativeComments(editor.state.doc, catalog([
      comment({ anchors: [{ blockId: 'blk-1', start: 0, end: 5 }] })
    ]))
    expect(projection.omitted).toEqual([])
    expect(projection.ranges).toEqual([{ commentId: 'comment-1', status: 'open', kind: 'text', from, to: from + 5, point: false }])
    editor.destroy()
  })

  it('supports overlapping anchors and multiple anchors per comment', () => {
    const editor = makeEditor('<p data-block-id="blk-1">hello world</p>')
    const projection = projectNativeComments(editor.state.doc, catalog([
      comment({ id: 'comment-1', anchors: [{ blockId: 'blk-1', start: 0, end: 11 }] }),
      comment({ id: 'comment-2', anchors: [{ blockId: 'blk-1', start: 3, end: 8 }, { blockId: 'blk-1', start: 6, end: 7 }] })
    ]))
    expect(projection.omitted).toEqual([])
    expect(projection.ranges.length).toBe(3)
    editor.destroy()
  })

  it('keeps zero-width point comments as point ranges', () => {
    const editor = makeEditor('<p data-block-id="blk-1">hello</p>')
    const from = blockStart(editor, 'blk-1')
    const projection = projectNativeComments(editor.state.doc, catalog([
      comment({ anchors: [{ blockId: 'blk-1', start: 2, end: 2 }] })
    ]))
    expect(projection.ranges).toEqual([{ commentId: 'comment-1', status: 'open', kind: 'text', from: from + 2, to: from + 2, point: true }])
    editor.destroy()
  })

  it('resolves anchors inside table-cell paragraphs', () => {
    const editor = makeEditor(
      '<table><tr><td><p data-block-id="cell-p">cell text</p></td></tr></table>',
      [...baseExtensions(), Table, TableRow, TableCell, TableHeader]
    )
    const from = blockStart(editor, 'cell-p')
    const projection = projectNativeComments(editor.state.doc, catalog([
      comment({ anchors: [{ blockId: 'cell-p', start: 0, end: 4 }] })
    ]))
    expect(projection.omitted).toEqual([])
    expect(projection.ranges).toEqual([{ commentId: 'comment-1', status: 'open', kind: 'text', from, to: from + 4, point: false }])
    editor.destroy()
  })

  it('omits unknown block IDs without moving the anchor', () => {
    const editor = makeEditor('<p data-block-id="blk-1">hello</p>')
    const projection = projectNativeComments(editor.state.doc, catalog([
      comment({ anchors: [{ blockId: 'blk-gone', start: 0, end: 2 }] })
    ]))
    expect(projection.ranges).toEqual([])
    expect(projection.omitted).toEqual([
      { commentId: 'comment-1', anchor: { blockId: 'blk-gone', start: 0, end: 2 }, reason: 'unknown-block' }
    ])
    editor.destroy()
  })

  it('omits offsets outside the block text length (never clamps)', () => {
    const editor = makeEditor('<p data-block-id="blk-1">hello</p>')
    const projection = projectNativeComments(editor.state.doc, catalog([
      comment({ anchors: [{ blockId: 'blk-1', start: 0, end: 6 }] })
    ]))
    expect(projection.ranges).toEqual([])
    expect(projection.omitted[0]?.reason).toBe('offset-out-of-range')
    editor.destroy()
  })

  it('omits anchors into blocks with non-text inline content (unprovable offsets)', () => {
    // hardBreak is a leaf non-text inline node, so text offsets are unprovable.
    const editor = makeEditor('<p data-block-id="blk-1">ab<br>cd</p>')
    const projection = projectNativeComments(editor.state.doc, catalog([
      comment({ anchors: [{ blockId: 'blk-1', start: 0, end: 2 }] })
    ]))
    expect(projection.ranges).toEqual([])
    expect(projection.omitted[0]?.reason).toBe('non-text-block')
    editor.destroy()
  })

  it('maps offsets across multiple text nodes (marks) using UTF-16 lengths', () => {
    const editor = makeEditor('<p data-block-id="blk-1">ab<strong>cd</strong>ef</p>')
    const from = blockStart(editor, 'blk-1')
    const projection = projectNativeComments(editor.state.doc, catalog([
      comment({ anchors: [{ blockId: 'blk-1', start: 1, end: 5 }] })
    ]))
    expect(projection.ranges).toEqual([{ commentId: 'comment-1', status: 'open', kind: 'text', from: from + 1, to: from + 5, point: false }])
    editor.destroy()
  })
})

describe('NativeCommentHighlights plugin', () => {
  it('renders inline decorations for ranges and a widget marker for point comments', () => {
    const editor = makeEditor('<p data-block-id="blk-1">hello world</p><p data-block-id="blk-2">second</p>')
    setCatalog(editor, catalog([
      comment({ id: 'comment-1', anchors: [{ blockId: 'blk-1', start: 0, end: 5 }] }),
      comment({ id: 'comment-2', anchors: [{ blockId: 'blk-2', start: 1, end: 1 }] })
    ]))
    const html = editor.view.dom.innerHTML
    const inlineCount = (html.match(/data-testid="native-comment-highlight"/g) ?? []).length
    expect(inlineCount).toBe(2)
    expect(html).toContain('data-native-comment-id="comment-1"')
    expect(html).toContain('data-native-comment-id="comment-2"')
    expect(html).toContain('is-point')
    editor.destroy()
  })

  it('reprojects after edits: anchors stay bound to their source offsets, never silently moved', () => {
    const editor = makeEditor('<p data-block-id="blk-1">hello world</p>')
    setCatalog(editor, catalog([comment({ anchors: [{ blockId: 'blk-1', start: 6, end: 11 }] })]))
    const before = getNativeCommentRange(editor.state, 'comment-1')!
    editor.commands.insertContentAt(1, 'hey ')
    const after = getNativeCommentRange(editor.state, 'comment-1')!
    // The block keeps its identity and the source offsets are absolute within
    // the block text, so the range reprojects to the same offsets — the
    // highlight now covers whatever text sits there (never a guessed move).
    expect(after.to - after.from).toBe(before.to - before.from)
    expect(after.from).toBe(before.from)
    expect(editor.state.doc.textBetween(after.from, after.to)).toBe('llo w')
    // And the decorations in the DOM agree with the projection.
    expect(editor.view.dom.querySelectorAll('[data-testid="native-comment-highlight"]').length).toBe(1)
    editor.destroy()
  })

  it('restyles the active comment via a metadata-only transaction (no doc change)', () => {
    const editor = makeEditor('<p data-block-id="blk-1">hello</p>')
    setCatalog(editor, catalog([comment({ anchors: [{ blockId: 'blk-1', start: 0, end: 5 }] })]))
    const stateBefore = getNativeCommentHighlightState(editor.state)!
    setNativeCommentUi(editor.view, { activeId: 'comment-1' })
    const stateAfter = getNativeCommentHighlightState(editor.state)!
    expect(stateAfter.ui.activeId).toBe('comment-1')
    // Cheap restyle: cached ranges/comments are reused by reference.
    expect(stateAfter.ranges).toBe(stateBefore.ranges)
    expect(stateAfter.comments).toBe(stateBefore.comments)
    expect(editor.view.dom.innerHTML).toContain('is-active')
    editor.destroy()
  })

  it('hides resolved comments when showResolved is false', () => {
    const editor = makeEditor('<p data-block-id="blk-1">hello world</p>')
    setCatalog(editor, catalog([
      comment({ id: 'comment-1', status: 'resolved', anchors: [{ blockId: 'blk-1', start: 0, end: 5 }] }),
      comment({ id: 'comment-2', anchors: [{ blockId: 'blk-1', start: 6, end: 11 }] })
    ]))
    expect(editor.view.dom.querySelectorAll('[data-testid="native-comment-highlight"]').length).toBe(2)
    setNativeCommentUi(editor.view, { showResolved: false })
    const remaining = editor.view.dom.querySelectorAll('[data-testid="native-comment-highlight"]')
    expect(remaining.length).toBe(1)
    expect(remaining[0].getAttribute('data-native-comment-id')).toBe('comment-2')
    editor.destroy()
  })

  it('does not decorate resolved-hidden ranges even though the projection keeps them', () => {
    const editor = makeEditor('<p data-block-id="blk-1">hello</p>')
    setCatalog(editor, catalog([
      comment({ id: 'comment-1', status: 'resolved', anchors: [{ blockId: 'blk-1', start: 0, end: 5 }] })
    ]))
    setNativeCommentUi(editor.view, { showResolved: false })
    const state = getNativeCommentHighlightState(editor.state)!
    expect(state.ranges.length).toBe(1)
    expect(editor.view.dom.querySelectorAll('[data-testid="native-comment-highlight"]').length).toBe(0)
    editor.destroy()
  })

  it('never writes comment marks or attributes into the document model', () => {
    const editor = makeEditor('<p data-block-id="blk-1">hello</p>')
    const htmlBefore = editor.getHTML()
    setCatalog(editor, catalog([comment({ anchors: [{ blockId: 'blk-1', start: 0, end: 5 }] })]))
    setNativeCommentUi(editor.view, { activeId: 'comment-1' })
    // Decorations are display-only: the serialized body is byte-identical.
    expect(editor.getHTML()).toBe(htmlBefore)
    editor.destroy()
  })

  it('reports hovered/focused/activated comments through callbacks without IPC', () => {
    const seen: Array<{ kind: string; id: string | null }> = []
    const editor = new Editor({
      extensions: [StarterKit, WordSourceReferences, BlockIdentities, NativeCommentHighlights.configure({
        onHover: (id) => seen.push({ kind: 'hover', id }),
        onFocus: (id) => seen.push({ kind: 'focus', id }),
        onActivate: (id) => seen.push({ kind: 'activate', id })
      })],
      content: '<p data-block-id="blk-1">hello world</p>'
    })
    setCatalog(editor, catalog([comment({ anchors: [{ blockId: 'blk-1', start: 0, end: 5 }] })]))
    const span = editor.view.dom.querySelector('[data-native-comment-id="comment-1"]') as HTMLElement
    expect(span).toBeTruthy()
    span.dispatchEvent(new MouseEvent('mouseover', { bubbles: true }))
    span.dispatchEvent(new MouseEvent('click', { bubbles: true }))
    expect(seen).toEqual([
      { kind: 'hover', id: 'comment-1' },
      { kind: 'activate', id: 'comment-1' }
    ])
    editor.destroy()
  })

  it('decorates highlights as keyboard-focusable buttons', () => {
    const editor = makeEditor('<p data-block-id="blk-1">hello</p>')
    setCatalog(editor, catalog([comment({ anchors: [{ blockId: 'blk-1', start: 0, end: 5 }] })]))
    const span = editor.view.dom.querySelector('[data-testid="native-comment-highlight"]') as HTMLElement
    expect(span.getAttribute('tabindex')).toBe('0')
    expect(span.getAttribute('role')).toBe('button')
    editor.destroy()
  })
})


// ─── Real native DOCX shapes: preserved atoms and top-level tables ──────────
//
// Mirrors the generated fixture
// tmp/annotation-expansion-20261016-145919-bfd0c106/native-scope-final/
// combined-range-accept.docx.lexicon.json: the comment anchor targets a
// wordPreservedBlock atom whose `label` is the exact first 500 UTF-16 chars
// of the block's concatenated w:t source text. Table anchors address the
// top-level table blockId with w:t-only offsets across cell paragraphs.

const CHECKSUM = 'sha256:' + 'a'.repeat(64)

const preservedExtensions = () => [
  StarterKit, WordSourceReferences, BlockIdentities,
  NativeCommentHighlights, WordPreservedBlockWithComments
]

const preservedHtml = (label: string, blockId = 'pb-1', checksum: string | null = CHECKSUM) =>
  `<div data-word-preserved="true" data-word-block="0"${checksum ? ` checksum="${checksum}"` : ''} data-block-id="${blockId}">${label}</div>`

const preservedNodePos = (editor: Editor, blockId = 'pb-1'): { pos: number; nodeSize: number } => {
  let found: { pos: number; nodeSize: number } | null = null
  editor.state.doc.descendants((node, pos) => {
    if (node.type.name === 'wordPreservedBlock' && node.attrs?.blockId === blockId) {
      found = { pos, nodeSize: node.nodeSize }
      return false
    }
    return true
  })
  if (!found) throw new Error('preserved block not found')
  return found
}

describe('preserved block (wordPreservedBlock) anchors', () => {
  it('projects exact label-prefix ranges; PM range is the atom node itself', () => {
    const editor = new Editor({ extensions: preservedExtensions(), content: preservedHtml('before INSERTED after') })
    const { pos, nodeSize } = preservedNodePos(editor)
    const projection = projectNativeComments(editor.state.doc, catalog([
      comment({ id: 'comment-0', anchors: [{ blockId: 'pb-1', start: 0, end: 21 }] })
    ]))
    expect(projection.omitted).toEqual([])
    expect(projection.ranges).toEqual([{
      commentId: 'comment-0', status: 'open', kind: 'preserved',
      from: pos, to: pos + nodeSize, point: false, labelStart: 0, labelEnd: 21
    }])
    editor.destroy()
  })

  it('renders exact partial, overlapping and point highlights inside the atom label', () => {
    // The parent's comment-review-ui fixture shape: [0,11], [6,11], point 12
    // over "before INSERTED after" (len 21).
    const editor = new Editor({ extensions: preservedExtensions(), content: preservedHtml('before INSERTED after') })
    setCatalog(editor, catalog([
      comment({ id: 'comment-1', anchors: [{ blockId: 'pb-1', start: 0, end: 11 }] }),
      comment({ id: 'comment-2', anchors: [{ blockId: 'pb-1', start: 6, end: 11 }] }),
      comment({ id: 'comment-3', anchors: [{ blockId: 'pb-1', start: 12, end: 12 }] })
    ]))
    const host = editor.view.dom.querySelector('[data-word-preserved]') as HTMLElement
    expect(host).toBeTruthy()
    expect(host.className).toContain('native-comment-host')
    const spans = host.querySelectorAll('[data-testid="native-comment-highlight"]')
    // Segment boundaries are the union of endpoints (0, 6, 11, 21):
    // [0,6) "before" is comment-1 only; [6,11) " INSE" is the overlap.
    const text = (id: string) => Array.from(host.querySelectorAll(`[data-native-comment-id="${id}"]`))
      .map((span) => span.textContent).join('|')
    expect(text('comment-1')).toBe('before| INSE')
    expect(text('comment-2')).toBe(' INSE')
    const point = host.querySelector('[data-native-comment-id="comment-3"]') as HTMLElement
    expect(point.className).toContain('is-point')
    // The overlap segment carries both comment identities (nested spans).
    const overlap = Array.from(host.querySelectorAll('[data-native-comment-id="comment-1"]'))
      .find((span) => span.querySelector('[data-native-comment-id="comment-2"]'))
    expect(overlap).toBeTruthy()
    // Label text outside the ranges stays unhighlighted.
    expect(host.textContent).toBe('before INSERTED after')
    // Nothing leaked into the model: serialization is unchanged.
    expect(editor.getHTML()).toContain('data-word-preserved')
    expect(editor.getHTML()).not.toContain('native-comment-highlight')
    editor.destroy()
  })

  it('restyles preserved labels from committed UI state without changing canonical content', () => {
    const editor = new Editor({ extensions: preservedExtensions(), content: preservedHtml('before INSERTED after') })
    setCatalog(editor, catalog([
      comment({ id: 'comment-1', anchors: [{ blockId: 'pb-1', start: 0, end: 6 }] }),
      comment({ id: 'comment-2', status: 'resolved', anchors: [{ blockId: 'pb-1', start: 6, end: 11 }] })
    ]))
    const before = editor.getJSON()
    const spans = (id: string) => Array.from(editor.view.dom.querySelectorAll(`[data-native-comment-id="${id}"]`))
    setNativeCommentUi(editor.view, { activeId: 'comment-1' })
    expect(spans('comment-1').every(span => span.classList.contains('is-active'))).toBe(true)
    setNativeCommentUi(editor.view, { activeId: 'comment-2' })
    expect(spans('comment-1').some(span => span.classList.contains('is-active'))).toBe(false)
    expect(spans('comment-2').every(span => span.classList.contains('is-active'))).toBe(true)
    setNativeCommentUi(editor.view, { showResolved: false })
    expect(spans('comment-2')).toHaveLength(0)
    expect(editor.getJSON()).toEqual(before)
    editor.destroy()
  })

  it('routes hover/click from label spans through the same callbacks', () => {
    const seen: Array<{ kind: string; id: string | null }> = []
    const editor = new Editor({
      extensions: [StarterKit, WordSourceReferences, BlockIdentities, WordPreservedBlockWithComments,
        NativeCommentHighlights.configure({
          onHover: (id) => seen.push({ kind: 'hover', id }),
          onFocus: () => {},
          onActivate: (id) => seen.push({ kind: 'activate', id })
        })],
      content: preservedHtml('before INSERTED after')
    })
    setCatalog(editor, catalog([comment({ id: 'comment-1', anchors: [{ blockId: 'pb-1', start: 0, end: 11 }] })]))
    const span = editor.view.dom.querySelector('[data-native-comment-id="comment-1"]') as HTMLElement
    expect(span).toBeTruthy()
    span.dispatchEvent(new MouseEvent('mouseover', { bubbles: true }))
    span.dispatchEvent(new MouseEvent('click', { bubbles: true }))
    expect(seen).toEqual([{ kind: 'hover', id: 'comment-1' }, { kind: 'activate', id: 'comment-1' }])
    editor.destroy()
  })

  it('navigates with a NodeSelection on the atom (never fake inner PM positions)', () => {
    const editor = new Editor({ extensions: preservedExtensions(), content: preservedHtml('before INSERTED after') })
    setCatalog(editor, catalog([comment({ id: 'comment-1', anchors: [{ blockId: 'pb-1', start: 6, end: 11 }] })]))
    expect(selectNativeCommentRange(editor, 'comment-1')).toBe(true)
    const selection = editor.state.selection
    expect(selection instanceof NodeSelection).toBe(true)
    expect((selection as NodeSelection).node.type.name).toBe('wordPreservedBlock')
    expect((selection as NodeSelection).node.attrs.blockId).toBe('pb-1')
    editor.destroy()
  })

  it('omits the fallback label, missing provenance, overflow and surrogate splits', () => {
    const editor = new Editor({
      extensions: preservedExtensions(),
      content:
        preservedHtml('Preserved Word object', 'pb-fallback') +
        preservedHtml('visible text', 'pb-nochecksum', null) +
        preservedHtml('short', 'pb-short') +
        preservedHtml('a😀b', 'pb-emoji')
    })
    const projection = projectNativeComments(editor.state.doc, catalog([
      comment({ id: 'comment-1', anchors: [{ blockId: 'pb-fallback', start: 0, end: 3 }] }),
      comment({ id: 'comment-2', anchors: [{ blockId: 'pb-nochecksum', start: 0, end: 3 }] }),
      comment({ id: 'comment-3', anchors: [{ blockId: 'pb-short', start: 0, end: 6 }] }),
      comment({ id: 'comment-4', anchors: [{ blockId: 'pb-emoji', start: 1, end: 2 }] })
    ]))
    expect(projection.ranges).toEqual([])
    expect(projection.omitted.map((entry) => entry.reason)).toEqual([
      'preserved-fallback-label',
      'preserved-missing-provenance',
      'offset-out-of-range',
      'surrogate-boundary'
    ])
    editor.destroy()
  })
})

describe('top-level table anchors (w:t aggregation across cells)', () => {
  const tableExtensions = () => [
    StarterKit, WordSourceReferences, BlockIdentities, NativeCommentHighlights,
    Table, TableRow, TableCell, TableHeader
  ]
  const tableHtml = (attrs = 'data-block-id="tbl-1"') =>
    `<table ${attrs}><tr><td><p data-block-id="c1">ab</p></td><td><p data-block-id="c2">cd</p></td></tr></table>`

  it('resolves offsets aggregated across cell paragraphs with no separators', () => {
    const editor = makeEditor(tableHtml(), tableExtensions())
    // Positions of the two cell textblocks' first characters.
    const c1 = blockStart(editor, 'c1')
    const c2 = blockStart(editor, 'c2')
    const projection = projectNativeComments(editor.state.doc, catalog([
      // "abcd" aggregated: [1,3] spans 'b' (cell 1) through 'c' (cell 2).
      comment({ id: 'comment-1', anchors: [{ blockId: 'tbl-1', start: 1, end: 3 }] })
    ]))
    expect(projection.omitted).toEqual([])
    expect(projection.ranges).toEqual([{
      commentId: 'comment-1', status: 'open', kind: 'text', from: c1 + 1, to: c2 + 1, point: false
    }])
    expect(editor.state.doc.textBetween(c1 + 1, c2 + 1)).toBe('bc')
    editor.destroy()
  })

  it('decorates a cross-cell table range in the DOM', () => {
    const editor = makeEditor(tableHtml(), tableExtensions())
    setCatalog(editor, catalog([comment({ id: 'comment-1', anchors: [{ blockId: 'tbl-1', start: 0, end: 4 }] })]))
    const spans = editor.view.dom.querySelectorAll('[data-native-comment-id="comment-1"]')
    expect(spans.length).toBeGreaterThan(0)
    expect(Array.from(spans).map((span) => span.textContent).join('')).toBe('abcd')
    editor.destroy()
  })

  it('cell paragraphs keep their own blockId targets inside an indexed table', () => {
    const editor = makeEditor(tableHtml(), tableExtensions())
    const c2 = blockStart(editor, 'c2')
    const projection = projectNativeComments(editor.state.doc, catalog([
      comment({ id: 'comment-1', anchors: [{ blockId: 'c2', start: 0, end: 2 }] })
    ]))
    expect(projection.omitted).toEqual([])
    expect(projection.ranges[0]).toMatchObject({ kind: 'text', from: c2, to: c2 + 2 })
    editor.destroy()
  })

  it('refuses tables with non-text inline content or nested tables (no guessed separators/atoms)', () => {
    const mixed = makeEditor(
      '<table data-block-id="tbl-mixed"><tr><td><p data-block-id="m1">a<br>b</p></td></tr></table>',
      tableExtensions()
    )
    const nested = makeEditor(
      '<table data-block-id="tbl-nested"><tr><td><table data-block-id="tbl-inner"><tr><td><p>x</p></td></tr></table></td></tr></table>',
      tableExtensions()
    )
    for (const [editor, blockId] of [[mixed, 'tbl-mixed'], [nested, 'tbl-nested']] as const) {
      const projection = projectNativeComments(editor.state.doc, catalog([
        comment({ id: 'comment-1', anchors: [{ blockId, start: 0, end: 1 }] })
      ]))
      expect(projection.ranges).toEqual([])
      expect(projection.omitted[0]?.reason).toBe('unknown-block')
      editor.destroy()
    }
  })
})
describe('groupNativeCommentThreads', () => {
  it('groups replies under their captured parent; orphans stay top-level', () => {
    const threads = groupNativeCommentThreads([
      comment({ id: 'comment-1', thread: { paraId: 'AAAAAAAA', paraIdParent: null, done: false } }),
      comment({ id: 'comment-2', thread: { paraId: 'BBBBBBBB', paraIdParent: 'AAAAAAAA', done: false } }),
      comment({ id: 'comment-3', thread: { paraId: 'CCCCCCCC', paraIdParent: 'DEADBEEF', done: false } }),
      comment({ id: 'comment-4', thread: null })
    ])
    expect(threads.map((thread) => thread.root.id)).toEqual(['comment-1', 'comment-3', 'comment-4'])
    expect(threads[0].replies.map((reply) => reply.id)).toEqual(['comment-2'])
    expect(threads[1].replies).toEqual([])
  })
})
