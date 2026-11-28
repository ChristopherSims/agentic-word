// @vitest-environment jsdom
import { editorJSON } from '../helpers/editor-json'
import { describe, expect, it } from 'vitest'
import { Editor } from '@tiptap/core'
import StarterKit from '../../src/shared/editor-starter-kit'
import TableRow from '@tiptap/extension-table-row'
import TableCell from '@tiptap/extension-table-cell'
import TableHeader from '@tiptap/extension-table-header'
import { PortableTable } from '../../src/shared/portable-table'
import { BlockIdentities } from '../../src/shared/block-identities'
import { canonicalModelHTML } from '../../src/main/canonical-model'

describe('portable table projections', () => {
  it('matches the server projection while retaining resize widths in the model and node view', () => {
    const editor = new Editor({
      extensions: [StarterKit, PortableTable.configure({ resizable: true }), TableRow, TableCell, TableHeader, BlockIdentities],
      content: '<table><tbody><tr><td colwidth="120"><p>Cell</p></td><td colwidth="180"><p>Other</p></td></tr></tbody></table>'
    })
    try {
      expect(editor.getHTML()).toBe(canonicalModelHTML(editorJSON(editor!)))
      expect(editor.getHTML()).not.toContain('<colgroup>')
      expect(editorJSON(editor!).content?.[0].content?.[0].content?.[0].attrs?.colwidth).toEqual([120])
      expect(editor.view.dom.querySelector('colgroup col')?.getAttribute('style')).toContain('120px')
    } finally { editor.destroy() }
  })
})
