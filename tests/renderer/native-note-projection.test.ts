// @vitest-environment jsdom
import { describe, expect, it } from 'vitest'
import { projectNativeEndnotes } from '../../src/renderer/utils/native-note-projection'
import { extractNotes } from '../../src/renderer/utils/ooxml-layout-dom'
import { canonicalModelHTML } from '../../src/main/canonical-model'

describe('canonical note preview projection', () => {
  it('projects only catalog-bound endnotes without changing canonical identities', () => {
    const root = document.createElement('div')
    root.innerHTML = '<p>body<footnote-reference id="fn-end" number="1"></footnote-reference>' +
      '<footnote-reference id="fn-foot" number="2"></footnote-reference></p>' +
      '<div class="footnote-content" data-footnote-id="fn-end">end body</div>' +
      '<div class="footnote-content" data-footnote-id="fn-foot">foot body</div>'
    const catalog = { version: 1, endnotes: { notes: [{ id: 'fn-end' }] } }
    const before = JSON.stringify(catalog)
    projectNativeEndnotes(root, catalog)
    const notes = extractNotes(root)
    expect(notes.endnotes.map(note => [note.id, note.html])).toEqual([['fn-end', 'end body']])
    expect(notes.footnotes.map(note => [note.id, note.html])).toEqual([['fn-foot', 'foot body']])
    expect(JSON.stringify(catalog)).toBe(before)
  })

  it('exposes rich note bodies to measured extraction without leaking binding JSON', () => {
    const root = document.createElement('div')
    root.innerHTML = canonicalModelHTML({
      type: 'doc', content: [{
        type: 'wordNoteBody', attrs: { id: 'fn-rich', kind: 'footnote',
          wordNoteBody: { version: 1, id: 'fn-rich', kind: 'footnote', parts: 1 } },
        content: [{ type: 'paragraph', content: [{ type: 'text', text: 'Rich note body' }] }]
      }]
    })
    expect(root.innerHTML).not.toContain('"parts"')
    expect(extractNotes(root).footnotes.map(note => note.id)).toEqual(['fn-rich'])
  })
})
