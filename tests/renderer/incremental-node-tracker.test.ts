// @vitest-environment jsdom
import { describe, it, expect } from 'vitest'
import { Editor } from '@tiptap/core'
import StarterKit from '../../src/shared/editor-starter-kit'
import type { Transaction } from '@tiptap/pm/state'
import { createDeltaNodeTracker } from '../../src/renderer/utils/incremental-node-tracker'

/**
 * The delta tracker must always return exactly what a full authoritative
 * `doc.descendants` scan returns, while only rescanning when a transaction
 * could actually touch a tracked node.
 */
describe('incremental node tracker (transaction-delta projections)', () => {
  interface HeadingData { level: number; text: string }

  const makeEditor = (content: string) => new Editor({ extensions: [StarterKit], content })

  const fullScan = (editor: Editor) => {
    const found: Array<{ pos: number; level: number; text: string }> = []
    editor.state.doc.descendants((node, pos) => {
      if (node.type.name === 'heading') {
        found.push({ pos, level: node.attrs.level as number, text: node.textContent })
      }
      return true
    })
    return found
  }

  const makeTracker = () => createDeltaNodeTracker<HeadingData>({
    isTarget: (node) => node.type.name === 'heading',
    project: (node) => ({ level: node.attrs.level as number, text: node.textContent })
  })

  const expectAuthoritative = (editor: Editor, tracker: ReturnType<typeof makeTracker>) => {
    const mapped = tracker.records(editor.state.doc).map((r) => ({ pos: r.pos, level: r.data.level, text: r.data.text }))
    expect(mapped).toEqual(fullScan(editor))
  }

  /** Dispatch a transaction, feeding the tracker exactly as EditorPanel does. */
  const dispatch = (editor: Editor, tracker: ReturnType<typeof makeTracker>, build: () => Transaction) => {
    const tr = build()
    tracker.applyTransaction(tr)
    editor.view.dispatch(tr)
    expectAuthoritative(editor, tracker)
  }

  const headingPositions = (editor: Editor) => {
    const positions: number[] = []
    editor.state.doc.descendants((node, pos) => {
      if (node.type.name === 'heading') { positions.push(pos); return false }
      return true
    })
    return positions
  }

  it('matches the full scan on a fresh document', () => {
    const editor = makeEditor('<h1>Title</h1><p>body</p><h2>Sub</h2><p>more</p>')
    const tracker = makeTracker()
    expectAuthoritative(editor, tracker)
    // Stable reference while unchanged
    expect(tracker.records(editor.state.doc)).toBe(tracker.records(editor.state.doc))
    editor.destroy()
  })

  it('maps positions for edits that do not touch headings', () => {
    const editor = makeEditor('<h1>Title</h1><p>alpha body text here</p><h2>Sub</h2><p>omega</p>')
    const tracker = makeTracker()
    expectAuthoritative(editor, tracker)

    // Insert text into the paragraph between the headings (position mapping)
    dispatch(editor, tracker, () => {
      let pos = -1
      editor.state.doc.descendants((node, p) => { if (pos < 0 && node.type.name === 'paragraph') { pos = p + 1; return false } return true })
      return editor.state.tr.insertText('inserted ', pos)
    })
    // Delete text before the first heading is impossible; delete trailing text
    dispatch(editor, tracker, () => editor.state.tr.delete(editor.state.doc.content.size - 3, editor.state.doc.content.size - 1))
    // Type at the very start (before the first heading is not possible; inside
    // the first heading is a touch — covered below). Insert a new paragraph at end.
    dispatch(editor, tracker, () => editor.state.tr.insert(editor.state.doc.content.size, editor.schema.nodes.paragraph.createAndFill()!))
    editor.destroy()
  })

  it('rescans authoritatively when a heading is edited', () => {
    const editor = makeEditor('<h1>Title</h1><p>body</p><h2>Sub</h2>')
    const tracker = makeTracker()
    expectAuthoritative(editor, tracker)

    const [h1] = headingPositions(editor)
    // Type inside the heading (text change)
    dispatch(editor, tracker, () => editor.state.tr.insertText('!', h1 + 2))
    // Change the level attribute
    dispatch(editor, tracker, () => editor.state.tr.setNodeMarkup(h1, undefined, { level: 3 }))
    // Delete the whole heading
    const h1After = headingPositions(editor)[0]
    const h1Size = editor.state.doc.nodeAt(h1After)!.nodeSize
    dispatch(editor, tracker, () => editor.state.tr.delete(h1After, h1After + h1Size))
    editor.destroy()
  })

  it('handles insertions at exact heading boundaries', () => {
    const editor = makeEditor('<p>intro</p><h2>Boundary</h2><p>tail</p>')
    const tracker = makeTracker()
    expectAuthoritative(editor, tracker)

    const [h] = headingPositions(editor)
    const headingNode = editor.state.doc.nodeAt(h)!

    // Insert a paragraph immediately BEFORE the heading (boundary == pos)
    dispatch(editor, tracker, () => editor.state.tr.insert(h, editor.schema.nodes.paragraph.createAndFill()!))
    const [hAfter] = headingPositions(editor)
    // Insert a paragraph immediately AFTER the heading (boundary == pos + size)
    dispatch(editor, tracker, () => editor.state.tr.insert(hAfter + headingNode.nodeSize, editor.schema.nodes.paragraph.createAndFill()!))
    // Insert a character strictly INSIDE the heading (must rescan)
    dispatch(editor, tracker, () => editor.state.tr.insertText('#', headingPositions(editor)[0] + 1))
    editor.destroy()
  })

  it('handles paragraph splits inside headings and pastes containing headings', () => {
    const editor = makeEditor('<h1>Split me</h1><p>body</p>')
    const tracker = makeTracker()
    expectAuthoritative(editor, tracker)

    // Split inside the heading (StarterKit turns the tail into a paragraph)
    const [h] = headingPositions(editor)
    const splitTr = editor.state.tr.split(h + 4)
    tracker.applyTransaction(splitTr)
    editor.view.dispatch(splitTr)
    expectAuthoritative(editor, tracker)

    // Paste content containing a new heading
    editor.commands.insertContentAt(editor.state.doc.content.size, '<h2>Pasted</h2><p>pasted body</p>')
    // insertContentAt dispatches internally; the tracker sees a doc identity
    // mismatch on next records() call and rescans authoritatively.
    expectAuthoritative(editor, tracker)
    editor.destroy()
  })

  it('rescans when fed transactions out of order (identity mismatch is never served stale)', () => {
    const editor = makeEditor('<h1>A</h1><p>x</p>')
    const tracker = makeTracker()
    expectAuthoritative(editor, tracker)
    // Simulate a missed transaction: dispatch without feeding the tracker
    const tr = editor.state.tr.insertText('y', editor.state.doc.content.size - 1)
    editor.view.dispatch(tr)
    // The tracker still holds the pre-transaction doc; records() must detect
    // the unknown identity and rescan instead of serving stale positions.
    expectAuthoritative(editor, tracker)
    editor.destroy()
  })

  it('tracks nested targets (footnote-style) identically to a full scan', () => {
    const editor = makeEditor('<blockquote><h2>Nested</h2><p>quote</p></blockquote><h1>Top</h1>')
    const tracker = makeTracker()
    expectAuthoritative(editor, tracker)
    // Edit inside the blockquote paragraph (does not touch the nested heading)
    let quoteParagraph = -1
    editor.state.doc.descendants((node, pos) => {
      if (quoteParagraph < 0 && node.type.name === 'paragraph') { quoteParagraph = pos + 1; return false }
      return true
    })
    dispatch(editor, tracker, () => editor.state.tr.insertText('q', quoteParagraph))
    // Edit inside the nested heading (touches it)
    const [h] = headingPositions(editor)
    dispatch(editor, tracker, () => editor.state.tr.insertText('n', h + 1))
    editor.destroy()
  })

  it('reset() forces an authoritative rescan', () => {
    const editor = makeEditor('<h1>A</h1>')
    const tracker = makeTracker()
    expectAuthoritative(editor, tracker)
    tracker.reset()
    expectAuthoritative(editor, tracker)
    editor.destroy()
  })
})
