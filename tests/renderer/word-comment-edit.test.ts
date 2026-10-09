import { describe, expect, it } from 'vitest'
import { editWordCommentText } from '../../src/renderer/utils/word-comment-edit'
import { emptyWordAnnotations } from '../../src/shared/ooxml-annotations'

describe('native Word comment drafts', () => {
  it('changes only editable text and retains source identity, range and author', () => {
    const catalog = emptyWordAnnotations()
    catalog.comments.push({ id: 'comment-1', sourceId: '1', author: 'Author', initials: 'A', date: null,
      status: 'open', text: 'Before', editableBody: true, bodyChecksum: null, anchors: [{ blockId: 'block-1', start: 0, end: 3 }] })
    const next = editWordCommentText(catalog, 0, 'After')
    expect(catalog.comments[0].text).toBe('Before')
    expect(next.comments[0]).toEqual({ ...catalog.comments[0], text: 'After' })
    expect(() => editWordCommentText(catalog, 0, '\ud800')).toThrow()
    expect(() => editWordCommentText(catalog, 2, 'No body')).toThrow()
    catalog.comments[0].editableBody = false
    catalog.comments[0].bodyChecksum = 'sha256:' + 'a'.repeat(64)
    expect(() => editWordCommentText(catalog, 0, 'No flattening')).toThrow()
  })
})
