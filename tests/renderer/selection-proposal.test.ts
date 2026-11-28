// @vitest-environment jsdom
import { describe, expect, it } from 'vitest'
import { Editor } from '@tiptap/core'
import StarterKit from '../../src/shared/editor-starter-kit'
import { selectionProposalHTML } from '../../src/renderer/utils/selection-proposal'

describe('request-scoped selection rewrites', () => {
  it('targets the selected repeated occurrence across formatting, without applying it', () => {
    const editor = new Editor({ extensions: [StarterKit], content: '<p>same <strong>sa</strong><em>me</em></p>' })
    try {
      const before = editor.getHTML()
      const proposed = selectionProposalHTML(editor, 6, 10, 'same', '<safe>')
      expect(proposed).toContain('same ')
      expect(proposed).toContain('&lt;safe&gt;')
      expect(proposed).not.toContain('<safe>')
      expect(editor.getHTML()).toBe(before)
      expect(() => selectionProposalHTML(editor, 6, 10, 'stale', 'replacement')).toThrow('matches')
    } finally { editor.destroy() }
  })
})
