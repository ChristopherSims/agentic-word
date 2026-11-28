// @vitest-environment jsdom
import { describe, it, expect } from 'vitest'
import { Editor } from '@tiptap/core'
import StarterKit from '../../src/shared/editor-starter-kit'
import { WordSourceReferences } from '../../src/shared/word-fidelity'
import { replaceEditorContent } from '../../src/renderer/utils/canonical-editor-content'
describe('atomic canonical document replacement', () => {
  it('retains root metadata on import and clears it on a new HTML document without an intermediate leaked document', () => {
    const editor = new Editor({ extensions: [StarterKit, WordSourceReferences], content: '<p>Before</p>' })
    try {
      const stories = { version: 1, stories: [] }
      const seen: any[] = []
      editor.on('transaction', () => seen.push(editor.getJSON()))
      replaceEditorContent(editor, { type: 'doc', attrs: { wordStories: stories }, content: [{ type: 'paragraph', content: [{ type: 'text', text: 'Imported' }] }] })
      expect(editor.getJSON().attrs?.wordStories).toEqual(stories)
      expect(seen).toHaveLength(1)
      replaceEditorContent(editor, '<p>New document</p>')
      expect(editor.getJSON().attrs?.wordStories).toBeNull()
      expect(seen).toHaveLength(2)
      expect(seen[1].content[0].content[0].text).toBe('New document')
    } finally { editor.destroy() }
  })
})
