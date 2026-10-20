import { describe, expect, it } from 'vitest'
import { importWordAnnotations } from '../../src/main/ooxml/annotations'
import {
  acknowledgeWordCatalogPreparation, prepareWordCatalogChange, wordCatalogBaselineDigest, wordCatalogPartsDigest
} from '../../src/main/ooxml/annotation-preparation'
import { importWordFields } from '../../src/main/ooxml/fields'
import { readZipParts, writeZipParts, type OoxmlZipPart } from '../../src/main/ooxml-zip'
import { isWordCatalogPreparationPlan, type WordCatalogOperation } from '../../src/shared/ooxml-annotations'

const W = 'http://schemas.openxmlformats.org/wordprocessingml/2006/main'
const R = 'http://schemas.openxmlformats.org/officeDocument/2006/relationships'
const DOCUMENT = `<w:document xmlns:w="${W}"><w:body><w:p>` +
  '<w:commentRangeStart w:id="0"/><w:r><w:t>lead</w:t></w:r><w:commentRangeEnd w:id="0"/>' +
  '<w:r><w:commentReference w:id="0"/></w:r>' +
  '<w:ins w:id="10" w:author="Ada"><w:r><w:t>new</w:t></w:r>' +
  '<w:del w:id="11" w:author="Ben"><w:r><w:delText xml:space="preserve"> old</w:delText></w:r></w:del></w:ins>' +
  '<w:r><w:t>tail</w:t></w:r></w:p></w:body></w:document>'
const COMMENTS = `<w:comments xmlns:w="${W}"><w:comment w:id="0" w:author="Ada">` +
  '<w:p><w:r><w:t>Keep this comment</w:t></w:r></w:p></w:comment></w:comments>'
const IDS = ['body-nested']
const xml = (parts: OoxmlZipPart[], name = 'word/document.xml') =>
  parts.find(part => part.name === name)!.data.toString()

function fixture(document = DOCUMENT): OoxmlZipPart[] {
  return [
    { name: 'word/document.xml', data: Buffer.from(document) },
    { name: 'word/comments.xml', data: Buffer.from(COMMENTS) },
    { name: 'word/_rels/document.xml.rels', data: Buffer.from(
      `<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">` +
      `<Relationship Id="comments" Type="${R}/comments" Target="comments.xml"/></Relationships>`) },
    { name: '[Content_Types].xml', data: Buffer.from(
      '<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">' +
      '<Default Extension="xml" ContentType="application/xml"/>' +
      '<Override PartName="/word/comments.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.comments+xml"/>' +
      '</Types>') }
  ]
}

function prepare(parts: OoxmlZipPart[], operation: WordCatalogOperation) {
  const baseline = {
    annotations: importWordAnnotations(xml(parts), xml(parts, 'word/comments.xml'), IDS),
    fields: importWordFields(xml(parts), IDS)
  }
  return prepareWordCatalogChange({
    documentId: 'nested-publication', sequence: 1, nonce: 'nested-publication-1',
    sourcePackageHash: wordCatalogPartsDigest(parts), modelHash: wordCatalogBaselineDigest(baseline),
    parts, blockIds: IDS, baseline, operation
  })
}

describe('nested revision histories through annotation publication', () => {
  it('captures comments without losing the catalog and exposes the insertion restriction', () => {
    const catalog = importWordAnnotations(DOCUMENT, COMMENTS, IDS)
    expect(catalog.comments[0].anchors).toEqual([{ blockId: IDS[0], start: 0, end: 4 }])
    expect(catalog.revisions.map(revision => revision.sourceId)).toEqual(['10', '11'])
    expect(catalog.revisions[0].resolvableActions).toEqual(['accept'])
    expect(catalog.revisions[1].resolvableActions).toBeUndefined()
  })

  it.each(['accept', 'reject'] as const)('prepares and acknowledges a nested deletion %s with unrelated bytes intact', action => {
    const parts = fixture(), before = parts.map(part => Buffer.from(part.data))
    const result = prepare(parts, { op: 'revision-resolve', id: 'revision-11', action })
    expect(isWordCatalogPreparationPlan(result.plan)).toBe(true)
    expect(result.plan.resolvedRevisions).toEqual([{ id: 'revision-11', sourceId: '11', action }])
    expect(result.plan.changedParts).toEqual(['word/document.xml'])
    expect(xml(result.parts)).toContain('<w:ins w:id="10"')
    expect(xml(result.parts)).not.toContain('<w:del ')
    expect(xml(result.parts).includes('<w:t xml:space="preserve"> old</w:t>')).toBe(action === 'reject')
    for (const part of parts.filter(part => part.name !== 'word/document.xml')) {
      expect(result.parts.find(candidate => candidate.name === part.name)!.data).toEqual(part.data)
    }
    expect(parts.map(part => part.data)).toEqual(before)
    expect(acknowledgeWordCatalogPreparation(result.plan, {
      documentId: 'nested-publication', currentPackageHash: result.plan.sourcePackageHash,
      currentModelHash: result.plan.modelHash, acknowledgedPackageHash: result.plan.targetPackageHash,
      acknowledgedModelHash: result.plan.targetModelHash, sequence: 1, lastAcceptedSequence: 0
    })).toBe(result.plan)
    const reopened = readZipParts(writeZipParts(result.parts))
    const catalog = importWordAnnotations(xml(reopened), xml(reopened, 'word/comments.xml'), IDS)
    expect(catalog.comments[0].anchors).toEqual([{ blockId: IDS[0], start: 0, end: 4 }])
    expect(catalog.revisions.map(revision => revision.sourceId)).toEqual(['10'])
    expect(catalog.revisions[0].resolvableActions).toBeUndefined()
  })

  it('refuses to discard pending deletions but lifts the restriction after their decision', () => {
    const parts = fixture()
    expect(() => prepare(parts, { op: 'revision-resolve', id: 'revision-10', action: 'reject' })).toThrow()
    const first = prepare(parts, { op: 'revision-resolve', id: 'revision-11', action: 'reject' })
    const second = prepare(first.parts, { op: 'revision-resolve', id: 'revision-10', action: 'reject' })
    expect(xml(second.parts)).not.toContain('<w:ins ')
    expect(xml(second.parts)).not.toContain('new')
    expect(xml(second.parts, 'word/comments.xml')).toBe(COMMENTS)
    expect(importWordAnnotations(xml(second.parts), COMMENTS, IDS).revisions).toEqual([])
  })

  it('combines rich-body creation with a bookmark-bearing scope without flattening either', () => {
    const parts = fixture()
    const bookmark = '<w:bookmarkStart w:id="20" w:name="richScope"/>'
    parts[0].data = Buffer.from(`<w:document xmlns:w="${W}"><w:body><w:p>${bookmark}` +
      '<w:r><w:t>alpha</w:t></w:r><w:bookmarkEnd w:id="20"/></w:p></w:body></w:document>')
    const result = prepare(parts, {
      op: 'comment-create-range', id: 'comment-rich-new', startBlockId: IDS[0], startOffset: 0,
      endBlockId: IDS[0], endOffset: 5, author: 'Ada', initials: null, date: null, text: 'Boldplain',
      body: { version: 1, paragraphs: [{ kind: 'paragraph', attributes: null, inlines: [
        { kind: 'text', text: 'Bold', bold: true, italic: false, underline: false, strike: false },
        { kind: 'text', text: 'plain', bold: false, italic: false, underline: false, strike: false }
      ] }] }
    })
    expect(xml(result.parts)).toContain(bookmark)
    expect(xml(result.parts)).toContain('<w:bookmarkEnd w:id="20"/>')
    expect(xml(result.parts, 'word/comments.xml')).toContain('<w:b/>')
    const created = result.target.annotations.comments.find(comment => comment.id === 'comment-rich-new')!
    expect(created.text).toBe('Boldplain')
    expect(created.anchors).toEqual([{ blockId: IDS[0], start: 0, end: 5 }])
    const recaptured = importWordAnnotations(xml(result.parts), xml(result.parts, 'word/comments.xml'), IDS)
    const native = recaptured.comments.find(comment => comment.text === 'Boldplain')!
    expect(() => prepare(result.parts, { op: 'comment-text', id: native.id, text: 'Flattened' }))
      .toThrow(/rich body/)
    expect(xml(parts, 'word/comments.xml')).toBe(COMMENTS)
  })
})

describe('expanded revision and rich-comment combinations', () => {
  const wrap = (history: string) => `<w:document xmlns:w="${W}"><w:body><w:p>` +
    '<w:commentRangeStart w:id="0"/><w:r><w:t>lead</w:t></w:r><w:commentRangeEnd w:id="0"/>' +
    '<w:r><w:commentReference w:id="0"/></w:r>' + history +
    '<w:r><w:t>tail</w:t></w:r></w:p></w:body></w:document>'
  const reversed = '<w:del w:id="10" w:author="Ada"><w:r><w:delText>old</w:delText></w:r>' +
    '<w:ins w:id="11" w:author="Ben"><w:r><w:delText>NEW</w:delText></w:r></w:ins></w:del>'
  const deep = '<w:ins w:id="10" w:author="Ada"><w:r><w:t>A</w:t></w:r>' +
    '<w:del w:id="11" w:author="Ben"><w:r><w:delText>B</w:delText></w:r>' +
    '<w:ins w:id="12" w:author="Cid"><w:r><w:delText>C</w:delText></w:r></w:ins></w:del></w:ins>'

  it.each(['accept', 'reject'] as const)('publishes reversed histories with an independent inner %s', action => {
    const parts = fixture(wrap(reversed))
    const baseline = importWordAnnotations(xml(parts), COMMENTS, IDS)
    expect(baseline.revisions.map(revision => revision.sourceId)).toEqual(['10', '11'])
    expect(baseline.revisions[0].resolvableActions).toEqual(['reject'])
    expect(() => prepare(parts, { op: 'revision-resolve', id: 'revision-10', action: 'accept' })).toThrow()
    const first = prepare(parts, { op: 'revision-resolve', id: 'revision-11', action })
    expect(xml(first.parts)).toContain('<w:del w:id="10"')
    expect(xml(first.parts, 'word/comments.xml')).toBe(COMMENTS)
    const second = prepare(first.parts, { op: 'revision-resolve', id: 'revision-10', action: 'reject' })
    expect(xml(second.parts)).not.toContain('<w:del ')
    expect(xml(second.parts)).not.toContain('<w:ins ')
    expect(xml(second.parts)).toContain('<w:t>old</w:t>')
    expect(xml(second.parts).includes('NEW')).toBe(action === 'accept')
    const reopened = readZipParts(writeZipParts(second.parts))
    const catalog = importWordAnnotations(xml(reopened), xml(reopened, 'word/comments.xml'), IDS)
    expect(catalog.revisions).toEqual([])
    expect(catalog.comments[0].anchors).toEqual([{ blockId: IDS[0], start: 0, end: 4 }])
    expect(xml(parts)).toBe(wrap(reversed))
  })

  it('preserves pending grandchildren through nondestructive parent decisions', () => {
    const parts = fixture(wrap(deep))
    const first = prepare(parts, { op: 'revision-resolve', id: 'revision-11', action: 'reject' })
    const inner = '<w:ins w:id="12" w:author="Cid"><w:r><w:t>C</w:t></w:r></w:ins>'
    expect(xml(first.parts)).toContain(inner)
    expect(xml(first.parts)).toContain('<w:t>B</w:t>')
    expect(first.target.annotations.revisions.map(revision => revision.sourceId)).toEqual(['10', '12'])
    const second = prepare(first.parts, { op: 'revision-resolve', id: 'revision-10', action: 'accept' })
    expect(xml(second.parts)).toContain(inner)
    expect(second.target.annotations.revisions.map(revision => revision.sourceId)).toEqual(['12'])
    const third = prepare(second.parts, { op: 'revision-resolve', id: 'revision-12', action: 'accept' })
    expect(third.target.annotations.revisions).toEqual([])
    expect(xml(third.parts, 'word/comments.xml')).toBe(COMMENTS)
    expect(third.target.annotations.comments[0].anchors).toEqual([{ blockId: IDS[0], start: 0, end: 4 }])
  })

  it('retains a formatting-only comment change across deeper revision decisions', () => {
    const parts = fixture(wrap(deep))
    const before = importWordAnnotations(xml(parts), COMMENTS, IDS)
    const formatted = prepare(parts, { op: 'comment-body', id: 'comment-0', body: {
      version: 1, paragraphs: [{ kind: 'paragraph', attributes: null, inlines: [
        { kind: 'text', text: 'Keep this comment', bold: true, italic: false, underline: false, strike: false }
      ] }]
    } })
    expect(formatted.target.annotations.comments[0].text).toBe(before.comments[0].text)
    expect(formatted.target.annotations.comments[0]).not.toEqual(before.comments[0])
    expect(formatted.plan.targetModelHash).not.toBe(formatted.plan.modelHash)
    const commentBytes = Buffer.from(formatted.parts.find(part => part.name === 'word/comments.xml')!.data)
    let current = formatted.parts
    for (const [id, action] of [['revision-11', 'reject'], ['revision-10', 'accept'], ['revision-12', 'accept']] as const) {
      const resolved = prepare(current, { op: 'revision-resolve', id, action })
      expect(resolved.parts.find(part => part.name === 'word/comments.xml')!.data).toEqual(commentBytes)
      expect(resolved.target.annotations.comments[0].text).toBe('Keep this comment')
      current = readZipParts(writeZipParts(resolved.parts))
    }
    expect(xml(current, 'word/comments.xml')).toContain('<w:b/>')
    expect(importWordAnnotations(xml(current), xml(current, 'word/comments.xml'), IDS).revisions).toEqual([])
  })
})
