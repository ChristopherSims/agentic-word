import { describe, expect, it } from 'vitest'
import { isOoxmlMutationDomainRequest } from '../../src/shared/ooxml-mutation'
import {
  buildCitationAuthorOp, buildCommentCreateOp, buildCommentDeleteOp, buildCommentMoveOp, buildCommentReanchorOp,
  buildCommentReplyOp,
  buildDefineStyleOp, buildDocDefaultColorOp, buildDocDefaultSizeOp, buildFieldCacheOp, buildRevisionResolveOp,
  buildSetDefaultOp, buildStyleMetadataOp, nativeMutationToast, submitNativeMutation, validateStyleOps
} from '../../src/renderer/utils/native-word-mutation'

describe('native style op builders', () => {
  it('surfaces IPC error envelopes rather than dropping native preparation failures', async () => {
    await expect(submitNativeMutation({ version: 1, domain: 'style', ops: [buildDocDefaultSizeOp(11)] },
      { documentId: 'owned' }, { activeDocumentId: () => 'owned',
        prepare: async () => ({ success: false, error: 'Source correspondence refused' }) as never }))
      .rejects.toThrow('Source correspondence refused')
  })
  it('discards an IPC failure if its document is no longer active', async () => {
    let active = 'owned'
    expect(await submitNativeMutation({ version: 1, domain: 'style', ops: [buildDocDefaultSizeOp(11)] },
      { documentId: 'owned' }, { activeDocumentId: () => active,
        prepare: async () => { active = 'other'; return { success: false, error: 'Old document' } as never } }))
      .toEqual({ status: 'discarded' })
  })
  it('builds structurally valid style domain requests from typed drafts', () => {
    const ops = [
      buildDefineStyleOp({
        styleId: 'CalloutBox', type: 'paragraph', name: 'Callout Box', basedOn: 'Normal',
        bold: true, italic: true, colorHex: '#1f4e79', fontSizePt: 14, alignment: 'justify',
        spacingBeforePt: 6, spacingAfterPt: 12
      }),
      buildStyleMetadataOp('Heading1', { name: 'Renamed Heading' }),
      buildSetDefaultOp('Heading1', true),
      buildDocDefaultSizeOp(11),
      buildDocDefaultColorOp('333333')
    ]
    expect(isOoxmlMutationDomainRequest({ version: 1, domain: 'style', ops })).toBe(true)
    const define = ops[0] as Extract<typeof ops[0], { op: 'defineStyle' }>
    expect(define.runProperties).toMatchObject({ 'w:b': {}, 'w:i': {}, 'w:color': { val: '1F4E79' }, 'w:sz': { val: '28' } })
    expect(define.paragraphProperties).toMatchObject({ 'w:jc': { val: 'both' }, 'w:spacing': { before: '120', after: '240' } })
  })

  it('refuses invalid style values before any IPC', () => {
    expect(() => buildDefineStyleOp({ styleId: 'bad;id', type: 'paragraph', name: 'X' })).toThrow(/Style ID/)
    expect(() => buildDefineStyleOp({ styleId: 'Ok', type: 'paragraph', name: ' ' })).toThrow(/name/)
    expect(() => buildDefineStyleOp({ styleId: 'Ok', type: 'paragraph', name: 'Ok', colorHex: 'red' })).toThrow(/hex/)
    expect(() => buildDefineStyleOp({ styleId: 'Ok', type: 'paragraph', name: 'Ok', fontSizePt: 0 })).toThrow(/Font size/)
    expect(() => buildDefineStyleOp({ styleId: 'Ok', type: 'paragraph', name: 'Ok', fontSizePt: 5000 })).toThrow(/Font size/)
    expect(() => buildDefineStyleOp({ styleId: 'Ok', type: 'paragraph', name: 'Ok', spacingBeforePt: -1 })).toThrow(/Spacing/)
    expect(() => buildDefineStyleOp({ styleId: 'Ok', type: 'paragraph', name: 'Ok', basedOn: 'bad"id' })).toThrow(/references/)
    expect(() => buildStyleMetadataOp('Ok', { name: '' })).toThrow(/name/)
    expect(() => buildDocDefaultSizeOp(0.2)).toThrow(/Font size/)
    expect(() => buildDocDefaultColorOp('#12345')).toThrow(/hex/)
    expect(() => validateStyleOps([])).toThrow(/1-64/)
  })

  it('builds annotation operations within contract limits and refuses bad input', () => {
    const create = buildCommentCreateOp({ id: 'comment-abc', blockId: 'blk-1', start: 0, end: 12, author: 'Ada', text: 'Note' })
    expect(isOoxmlMutationDomainRequest({ version: 1, domain: 'annotation', operation: create })).toBe(true)
    expect(buildCommentDeleteOp('comment-abc')).toEqual({ op: 'comment-delete', id: 'comment-abc' })
    expect(isOoxmlMutationDomainRequest({ version: 1, domain: 'annotation', operation: buildCommentMoveOp('c1', 'blk-1', 2, 2) })).toBe(true)
    expect(isOoxmlMutationDomainRequest({ version: 1, domain: 'annotation', operation: buildRevisionResolveOp('rev-1', 'reject') })).toBe(true)
    expect(() => buildCommentCreateOp({ id: 'bad id', blockId: 'blk-1', start: 0, end: 1, author: '', text: 'x' })).toThrow(/Comment ID/)
    expect(() => buildCommentCreateOp({ id: 'c1', blockId: 'bad id!', start: 0, end: 1, author: '', text: 'x' })).toThrow(/block ID/)
    expect(() => buildCommentCreateOp({ id: 'c1', blockId: 'blk-1', start: 5, end: 1, author: '', text: 'x' })).toThrow(/offsets/)
    expect(() => buildCommentCreateOp({ id: 'c1', blockId: 'blk-1', start: 0, end: 1, author: '', text: ' ' })).toThrow(/text/)
    expect(() => buildCommentDeleteOp('')).toThrow(/comment ID/)
  })

  it('builds reply operations only from typed drafts and refuses bad input', () => {
    const reply = buildCommentReplyOp({ id: 'comment-9', parentId: 'comment-1', author: 'Ada', text: 'Answer' })
    expect(reply).toEqual({
      op: 'comment-reply', id: 'comment-9', parentId: 'comment-1', author: 'Ada', initials: null, date: null, text: 'Answer'
    })
    expect(isOoxmlMutationDomainRequest({ version: 1, domain: 'annotation', operation: reply })).toBe(true)
    expect(() => buildCommentReplyOp({ id: 'comment-9', parentId: 'comment-9', author: '', text: 'x' })).toThrow(/own parent/)
    expect(() => buildCommentReplyOp({ id: 'bad id', parentId: 'comment-1', author: '', text: 'x' })).toThrow(/Comment ID/)
    expect(() => buildCommentReplyOp({ id: 'comment-9', parentId: 'bad id', author: '', text: 'x' })).toThrow(/parent comment ID/)
    expect(() => buildCommentReplyOp({ id: 'comment-9', parentId: 'comment-1', author: '', text: ' ' })).toThrow(/Reply text/)
  })

  it('builds reanchor operations only from proven leaf replies and refuses bad input', () => {
    const reanchor = buildCommentReanchorOp('comment-3', 'comment-4')
    expect(reanchor).toEqual({ op: 'comment-reanchor', id: 'comment-3', parentId: 'comment-4' })
    expect(isOoxmlMutationDomainRequest({ version: 1, domain: 'annotation', operation: reanchor })).toBe(true)
    expect(() => buildCommentReanchorOp('comment-3', 'comment-3')).toThrow(/own parent/)
    expect(() => buildCommentReanchorOp('bad id', 'comment-4')).toThrow(/reply comment ID/)
    expect(() => buildCommentReanchorOp('comment-3', 'bad id')).toThrow(/parent comment ID/)
  })

  it('supports only PAGE/NUMPAGES field caches and citation source authoring', () => {
    const cache = buildFieldCacheOp({ id: 'field-1', kind: 'page' }, '3')
    expect(isOoxmlMutationDomainRequest({ version: 1, domain: 'annotation', operation: cache })).toBe(true)
    expect(buildFieldCacheOp({ id: 'field-2', kind: 'numPages' }, '12')).toMatchObject({ scope: { scope: 'body' } })
    expect(() => buildFieldCacheOp({ id: 'field-3', kind: 'toc' }, 'x')).toThrow(/PAGE and NUMPAGES/)
    expect(() => buildFieldCacheOp({ id: 'field-3', kind: 'unknown' }, 'x')).toThrow(/PAGE and NUMPAGES/)
    expect(() => buildFieldCacheOp({ id: 'field-1', kind: 'page' }, ' ')).toThrow(/Cached/)
    const citation = buildCitationAuthorOp({
      blockId: 'blk-9', tag: 'doe2020', sourceType: 'JournalArticle', title: 'A Study',
      author: 'Doe', year: '2020', displayText: '(Doe, 2020)'
    })
    expect(isOoxmlMutationDomainRequest({ version: 1, domain: 'annotation', operation: citation })).toBe(true)
    expect(() => buildCitationAuthorOp({
      blockId: 'blk-9', tag: '', sourceType: 'Book', title: 'T', author: '', year: '', displayText: 'x'
    })).toThrow(/tag/)
    expect(() => buildCitationAuthorOp({
      blockId: 'blk-9', tag: 't', sourceType: 'Blog', title: 'T', author: '', year: '', displayText: 'x'
    })).toThrow(/source type/)
    expect(() => buildCitationAuthorOp({
      blockId: 'blk-9', tag: 't', sourceType: 'Book', title: 'T', author: '', year: '20', displayText: 'x'
    })).toThrow(/Year/)
    expect(() => buildCitationAuthorOp({
      blockId: 'blk-9', tag: 't', sourceType: 'Book', title: 'T', author: '', year: '', displayText: ''
    })).toThrow(/display text/)
  })
})

describe('native mutation outcome toasts', () => {
  const prepared = { status: 'prepared', documentId: 'd', domain: 'style' } as const
  it('tells the truth: prepared means reviewed and staged, never saved', () => {
    const toast = nativeMutationToast({ status: 'prepared', result: prepared })
    expect(toast!.message).toMatch(/Nothing is written to disk/)
    expect(toast!.message).toMatch(/Save As/)
    expect(nativeMutationToast({ status: 'discarded' })).toBeNull()
    expect(nativeMutationToast({ status: 'unavailable' })!.type).toBe('error')
    expect(nativeMutationToast({
      status: 'rejected', result: { ...prepared, status: 'rejected', error: 'unsafe' }
    })!.message).toContain('unsafe')
  })
})
