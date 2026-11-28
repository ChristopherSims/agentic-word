// @vitest-environment jsdom
import { describe, expect, it } from 'vitest'
import { Editor } from '@tiptap/core'
import { StarterKit } from '../../src/shared/editor-starter-kit'
import { WordSourceReferences, WordPreservedBlock } from '../../src/shared/word-fidelity'
describe('Word source references through real editor serialization', () => {
  it('retains integer references and inert object labels through HTML recreation', () => {
    const editor = new Editor({ extensions: [StarterKit, WordSourceReferences, WordPreservedBlock], content: {
      type: 'doc', content: [
        { type: 'paragraph', attrs: { wordBlock: 0 }, content: [{ type: 'text', text: 'editable' }] },
        { type: 'wordPreservedBlock', attrs: { wordBlock: 1, checksum: `sha256:${'a'.repeat(64)}`, label: '<script>inert</script>' } }
      ]
    } })
    try {
      const html = editor.getHTML()
      expect(html).toContain('&lt;script&gt;')
      editor.commands.setContent(html)
      const nodes = editor.getJSON().content!
      expect(nodes[0].attrs!.wordBlock).toBe(0)
      expect(nodes[1].attrs!.wordBlock).toBe(1)
      expect(nodes[1].attrs!.label).toBe('<script>inert</script>')
      expect(nodes[1].attrs!.checksum).toBe(`sha256:${'a'.repeat(64)}`)
    } finally { editor.destroy() }
  })
})
