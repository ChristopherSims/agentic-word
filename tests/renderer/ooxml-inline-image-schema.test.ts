// @vitest-environment jsdom
import { editorJSON } from '../helpers/editor-json'
import { describe, expect, it } from 'vitest'
import { Editor } from '@tiptap/core'
import StarterKit from '../../src/shared/editor-starter-kit'
import { CanonicalInlineImage, CanonicalAnchoredInlineImage, WordRunMark, isInlineImageBinding } from '../../src/shared/ooxml-image'
import { isWordImageRunBinding } from '../../src/shared/ooxml-complex-content'

const RUN_BINDING = {
  version: 1 as const, runOrdinal: 1, relationshipId: 'rId10', partName: 'word/media/image1.png',
  checksum: 'sha256:' + 'a'.repeat(64), mediaType: 'image/png' as const, widthEmu: 1905000, heightEmu: 952500
}

describe('canonical inline image node contract', () => {
  it('keeps run-level binding provenance in model JSON only (never HTML)', () => {
    const editor = new Editor({
      extensions: [StarterKit, CanonicalInlineImage.configure({ allowBase64: true })],
      content: { type: 'doc', content: [{ type: 'paragraph', content: [
        { type: 'text', text: 'before ' },
        { type: 'inlineImage', attrs: { src: 'data:image/png;base64,iVBORw0KGgo=', width: 200, height: 100,
          alt: 'Run image', runOrdinal: 1, wordImageRun: RUN_BINDING } },
        { type: 'text', text: ' after' }
      ] }] }
    })
    try {
      const json = editorJSON(editor!)
      const image = json.content?.[0].content?.[1]
      expect(image?.type).toBe('inlineImage')
      expect(image?.attrs).toMatchObject({ width: 200, height: 100, runOrdinal: 1 })
      expect(isInlineImageBinding(image?.attrs?.wordImageRun)).toBe(true)
      expect(isWordImageRunBinding(image?.attrs?.wordImageRun)).toBe(true)
      // Provenance never serializes into HTML (no renderer XML authority).
      const html = editor.getHTML()
      expect(html).not.toContain('wordImageRun')
      expect(html).not.toContain('rId10')
      expect(html).toContain('width="200"')
    } finally { editor.destroy() }
  })

  it('does not parse bindings or provenance from HTML', () => {
    const editor = new Editor({
      extensions: [StarterKit, CanonicalInlineImage.configure({ allowBase64: true })],
      content: '<p>x<img src="data:image/png;base64,iVBORw0KGgo=" width="100" height="50" data-run-ordinal="2">y</p>'
    })
    try {
      const image = editorJSON(editor!).content?.[0].content?.[1]
      expect(image?.type).toBe('inlineImage')
      expect(image?.attrs).toMatchObject({ width: 100, height: 50, runOrdinal: 2, wordImageRun: null, wordAnchorRun: null })
    } finally { editor.destroy() }
  })

  it('resolves anchoredImage as inline-only inside a source-bound paragraph (never a block node)', () => {
    expect((CanonicalAnchoredInlineImage as any).config.name).toBe('anchoredImage')
    const editor = new Editor({
      extensions: [StarterKit, CanonicalAnchoredInlineImage.configure({ allowBase64: true }), WordRunMark],
      content: { type: 'doc', content: [
        // Standalone anchored image: one source-bound paragraph per physical
        // source block, containing exactly one inline anchoredImage node.
        { type: 'paragraph', content: [{ type: 'anchoredImage', attrs: {
          src: 'data:image/png;base64,iVBORw0KGgo=', width: 200, height: 100, runOrdinal: 0 } }] },
        // Mixed text editing keeps the wordRun provenance mark model-only.
        { type: 'paragraph', content: [
          { type: 'text', text: 'kept ', marks: [{ type: 'wordRun', attrs: { runOrdinal: 0 } }] },
          { type: 'anchoredImage', attrs: { src: 'data:image/png;base64,iVBORw0KGgo=', runOrdinal: 1 } }
        ] }
      ] }
    })
    try {
      const json = editorJSON(editor!)
      expect(json.content?.[0].content?.[0].type).toBe('anchoredImage')
      expect(json.content?.[1].content?.[0].marks?.[0]).toEqual({ type: 'wordRun', attrs: { runOrdinal: 0 } })
      // Anchored node is inline-only at the schema level: it can never be a
      // top-level block (doc content is block+; the node spec has no block group).
      expect(editor.schema.nodes.anchoredImage.spec.inline).toBe(true)
      expect(editor.schema.nodes.anchoredImage.spec.group).toBe('inline')
      expect(editor.schema.nodes.anchoredImage.isBlock).toBe(false)
    } finally { editor.destroy() }
  })
})
