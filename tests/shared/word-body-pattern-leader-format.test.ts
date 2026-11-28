// @vitest-environment jsdom
import { describe, expect, it } from 'vitest'
import { Editor } from '@tiptap/core'
import { StarterKit } from '../../src/shared/editor-starter-kit'
import { CanonicalSchemaExtensions } from '../../src/shared/canonical-schema'
import { WordSourceReferences } from '../../src/shared/word-fidelity'
import { isWordParagraphFormat } from '../../src/shared/word-formatting'
import { canonicalModelHTML, canonicalModelJSON } from '../../src/main/canonical-model'
import { renderWordStoryRichPreview } from '../../src/shared/word-story-rich-preview'

const format = (leader: string) => ({
  version: 1, tabs: [{ position: 2880, alignment: 'left', leader }]
})

describe('pattern leader shared paragraph metadata', () => {
  it('now renders middle-dot leaders in story previews (U+00B7 in the gap)', () => {
    const html = renderWordStoryRichPreview({ type: 'doc', content: [{
      type: 'paragraph', attrs: { wordParagraphFormat: {
        version: 1, tabs: [{ position: 2880, alignment: 'right', leader: 'middleDot' }]
      } },
      content: [{ type: 'text', text: 'A\tB' }]
    }] }, { media: {} })
    expect(html).toContain('data-word-tab-leader="middleDot"')
    expect(html).toMatch(/data-word-tab-leader="middleDot"[^>]*>\u00B7{10,}<\/span>/)
  })
  it.each(['hyphen', 'middleDot'])('preserves %s through canonical JSON and HTML', leader => {
    const input = { type: 'doc', content: [{
      type: 'paragraph', attrs: { wordParagraphFormat: format(leader) },
      content: [{ type: 'text', text: 'A' }, { type: 'wordTab' }, { type: 'text', text: 'B' }]
    }] }
    expect(isWordParagraphFormat(format(leader))).toBe(true)
    const json = canonicalModelJSON(input)
    const html = canonicalModelHTML(input)
    const editor = new Editor({ extensions: [StarterKit, ...CanonicalSchemaExtensions, WordSourceReferences], content: html })
    try {
      expect(editor.getJSON().content![0].attrs!.wordParagraphFormat).toEqual(format(leader))
      expect(editor.getJSON().content![0].content).toEqual(input.content[0].content)
      expect(JSON.stringify(json)).not.toContain('\u00b7')
      expect(editor.getHTML()).not.toContain('data-word-body-tab-leader')
    } finally { editor.destroy() }
  })
  it.each(['unproven', 'wave', 'middle-dot', 'midlineDot', ''])('still rejects unknown %s metadata', leader => {
    expect(isWordParagraphFormat(format(leader))).toBe(false)
  })
  it('retains stop shape, range and uniqueness guards', () => {
    for (const tabs of [
      [{ position: -1, alignment: 'left', leader: 'middleDot' }],
      [{ position: 31681, alignment: 'left', leader: 'middleDot' }],
      [{ position: 2880, alignment: 'unknown', leader: 'middleDot' }],
      [{ position: 2880, alignment: 'left', leader: 'middleDot', glyphs: 10 }],
      [...format('middleDot').tabs, ...format('hyphen').tabs]
    ]) expect(isWordParagraphFormat({ version: 1, tabs })).toBe(false)
  })
})
