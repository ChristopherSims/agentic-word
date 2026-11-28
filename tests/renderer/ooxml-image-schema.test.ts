// @vitest-environment jsdom
import { describe, expect, it } from 'vitest'
import { Editor } from '@tiptap/core'
import StarterKit from '../../src/shared/editor-starter-kit'
import { CanonicalImage } from '../../src/shared/ooxml-image'
import { canonicalModelHTML, canonicalModelJSON } from '../../src/main/canonical-model'
import { WordSourceReferences } from '../../src/shared/word-fidelity'

describe('identical editor and canonical image schema', () => {
  it('retains pixel dimensions through real editor JSON and canonical HTML', () => {
    const editor = new Editor({ extensions: [StarterKit, CanonicalImage.configure({ allowBase64: true }), WordSourceReferences],
      content: { type: 'doc', content: [{ type: 'image', attrs: { src: 'data:image/png;base64,iVBORw0KGgo=', width: 100, height: 50, alt: 'Owned image' } }] } })
    try {
      expect(editor.getJSON().content?.[0].attrs).toMatchObject({ width: 100, height: 50 })
      const canonical = canonicalModelJSON(editor.getJSON()) as ReturnType<Editor['getJSON']>
      expect(canonical.content?.[0].attrs).toMatchObject({ width: 100, height: 50 })
      expect(canonicalModelHTML(editor.getJSON())).toContain('width="100"')
      editor.commands.updateAttributes('image', { width: 200, height: 100 })
      expect(canonicalModelHTML(editor.getJSON())).toContain('height="100"')
    } finally { editor.destroy() }
  })
  it('refuses oversized dimensions when parsing HTML', () => {
    const editor = new Editor({ extensions: [StarterKit, CanonicalImage], content: '<img src="local.png" width="10001" height="50">' })
    try { expect(editor.getJSON().content?.[0].attrs).toMatchObject({ width: null, height: 50 }) }
    finally { editor.destroy() }
  })
})
