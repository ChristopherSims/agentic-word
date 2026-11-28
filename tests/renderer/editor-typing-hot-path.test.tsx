// @vitest-environment jsdom
/**
 * Typing hot-path work reduction (unit-level, measured).
 *
 * Two per-keystroke costs were removed from EditorPanel without touching
 * authoritative transaction capture, ordered recovery journals, save/tab
 * synchronization or canonical snapshots:
 *
 *   1. The update handler dispatched `clearInlineSuggestion()` unconditionally,
 *      which is a no-op transaction once the ghost plugin has already dismissed
 *      the suggestion on the keystroke's own transaction. `@tiptap/react`
 *      re-renders the panel on every transaction, so typing paid two panel
 *      renders per key. The tests below count real transactions per keystroke
 *      before (2) and after (1) the guard, and prove a displayed suggestion is
 *      still cleared.
 *
 *   2. `readRevisions` allocates a fresh `[]` for a document with no revision
 *      history, so the store received a new `trackedChanges` identity — and
 *      notified every subscriber — on every keystroke. `readTrackedChanges`
 *      normalizes the empty case to a shared constant and returns the document's
 *      own records array otherwise, making reference equality an exact change
 *      signal (verified here against the authoritative `readRevisions`).
 */
import { describe, it, expect } from 'vitest'
import { Editor } from '@tiptap/core'
import StarterKit from '../../src/shared/editor-starter-kit'
import { InlineSuggestionGhost, inlineSuggestionKey } from '../../src/renderer/extensions'
import { readRevisions, RevisionHistory } from '../../src/renderer/extensions/revision-history'
import { clearInlineSuggestionIfVisible, readTrackedChanges } from '../../src/renderer/components/EditorPanel'

const makeEditor = () => new Editor({ extensions: [StarterKit, InlineSuggestionGhost], content: '<p>one</p>' })

/** Record every transaction the editor dispatches, in dispatch order. */
const countTransactions = (editor: Editor) => {
  const seen: Array<{ docChanged: boolean }> = []
  const handler = ({ transaction }: { transaction: { docChanged: boolean } }) => { seen.push(transaction) }
  editor.on('transaction', handler)
  return { seen, stop: () => editor.off('transaction', handler) }
}

const typeCharacter = (editor: Editor, text = 'x') => {
  editor.commands.insertContentAt(editor.state.doc.content.size, text)
}

describe('inline-suggestion clear is not a per-keystroke no-op transaction', () => {
  it('dispatches exactly one transaction per keystroke (two before the guard)', () => {
    const editor = makeEditor()
    const { seen } = countTransactions(editor)
    for (let i = 0; i < 5; i++) {
      typeCharacter(editor)
      // Exactly what the update handler does per keystroke.
      clearInlineSuggestionIfVisible(editor)
    }
    expect(seen.length).toBe(5)
    expect(seen.every((transaction) => transaction.docChanged)).toBe(true)

    // Control: the previous unconditional clear dispatched a second, no-op
    // transaction for every keystroke.
    const control = makeEditor()
    const controlSeen = countTransactions(control)
    for (let i = 0; i < 5; i++) {
      typeCharacter(control)
      control.commands.clearInlineSuggestion()
    }
    expect(controlSeen.seen.length).toBe(10)
    expect(controlSeen.seen.filter((transaction) => !transaction.docChanged).length).toBe(5)
    editor.destroy()
    control.destroy()
  })

  it('still clears a displayed suggestion, and only then dispatches', () => {
    const editor = makeEditor()
    editor.commands.setInlineSuggestion('ghost text', 1)
    expect(inlineSuggestionKey.getState(editor.state)?.suggestion).toBe('ghost text')

    const { seen } = countTransactions(editor)
    expect(clearInlineSuggestionIfVisible(editor)).toBe(true)
    expect(seen.length).toBe(1)
    expect(inlineSuggestionKey.getState(editor.state)?.suggestion).toBe('')
    // Nothing left to clear — repeated calls are free.
    expect(clearInlineSuggestionIfVisible(editor)).toBe(false)
    expect(seen.length).toBe(1)
    editor.destroy()
  })

  it('relies on a documented plugin behavior: the keystroke transaction dismisses the ghost', () => {
    const editor = makeEditor()
    editor.commands.setInlineSuggestion('ghost text', 1)
    const { seen } = countTransactions(editor)
    typeCharacter(editor)
    expect(inlineSuggestionKey.getState(editor.state)?.suggestion).toBe('')
    expect(clearInlineSuggestionIfVisible(editor)).toBe(false)
    expect(seen.length).toBe(1)
    editor.destroy()
  })
})

describe('tracked-change projection identity (no redundant store write)', () => {
  it('returns a stable, frozen empty projection for a document without revision history', () => {
    const editor = makeEditor()
    const first = readTrackedChanges(editor.state.doc)
    typeCharacter(editor)
    const second = readTrackedChanges(editor.state.doc)
    expect(first).toBe(second)
    expect(first.length).toBe(0)
    expect(Object.isFrozen(first)).toBe(true)
    expect([...first]).toEqual(readRevisions(editor.state.doc))
    editor.destroy()
  })

  it('mirrors the authoritative reader exactly and changes identity only when records change', () => {
    const editor = new Editor({
      extensions: [StarterKit, RevisionHistory.configure({ enabled: () => true, author: () => 'test' })],
      content: '<p>one</p>'
    })
    // The first document change is what makes the history plugin append records.
    typeCharacter(editor, 'first ')
    const initial = readTrackedChanges(editor.state.doc)
    expect(initial.length).toBeGreaterThan(0)
    expect([...initial]).toEqual(readRevisions(editor.state.doc))
    // Same document, repeated read: same reference (store write can be skipped).
    expect(readTrackedChanges(editor.state.doc)).toBe(initial)

    // A selection-only transaction does not change the records.
    editor.commands.setTextSelection(1)
    expect(readTrackedChanges(editor.state.doc)).toBe(initial)

    // A document change appends a record: new reference, so the store is updated.
    typeCharacter(editor)
    const afterEdit = readTrackedChanges(editor.state.doc)
    expect(afterEdit).not.toBe(initial)
    expect(afterEdit.length).toBe(initial.length + 1)
    expect([...afterEdit]).toEqual(readRevisions(editor.state.doc))
    editor.destroy()
  })
})
