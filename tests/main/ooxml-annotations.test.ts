import { describe, expect, it } from 'vitest'
import {
  addWordComment, appendTrackedInsertion, editWordCommentText, importWordAnnotations,
  markTrackedDeletion, publishCommentsPart, removeWordComment, resolveCommentsPartName,
  resolveWordRevision
} from '../../src/main/ooxml/annotations'
import { emptyWordAnnotations, isWordAnnotations } from '../../src/shared/ooxml-annotations'
import { OoxmlPackage } from '../../src/main/ooxml/package-store'
import { writeZipParts } from '../../src/main/ooxml-zip'

const W = 'http://schemas.openxmlformats.org/wordprocessingml/2006/main'
const WS = 'http://purl.oclc.org/ooxml/wordprocessingml/main'
const OFFICE = 'http://schemas.openxmlformats.org/officeDocument/2006/relationships'
const RELS = 'http://schemas.openxmlformats.org/package/2006/relationships'
const TYPES = 'http://schemas.openxmlformats.org/package/2006/content-types'

/** Transitional or Strict document body with the given inner XML. */
const documentXml = (inner: string, strict = false, prefix = 'w') =>
  `<${prefix}:document xmlns:${prefix}="${strict ? WS : W}"><${prefix}:body>${inner}</${prefix}:body></${prefix}:document>`

const commentsXml = (inner: string, strict = false, prefix = 'w') =>
  `<${prefix}:comments xmlns:${prefix}="${strict ? WS : W}">${inner}</${prefix}:comments>`

const ids = (count: number) => Array.from({ length: count }, (_, index) => `block-${index + 1}`)

describe('Word annotation import', () => {
  it('imports overlapping comment ranges and revision metadata with stable identities', () => {
    const xml = documentXml(
      `<w:p><w:commentRangeStart w:id="0"/><w:r><w:t>Hello </w:t></w:r><w:commentRangeStart w:id="1"/>` +
      `<w:r><w:rPr><w:b/></w:rPr><w:t>brave</w:t></w:r><w:commentRangeEnd w:id="0"/>` +
      `<w:r><w:t> world</w:t></w:r><w:commentRangeEnd w:id="1"/>` +
      `<w:ins w:id="7" w:author="Ada" w:date="2026-10-08T10:00:00Z"><w:r><w:t>!</w:t></w:r></w:ins></w:p>` +
      `<w:p><w:del w:id="8" w:author="Bob"><w:r><w:delText xml:space="preserve">old </w:delText></w:r></w:del><w:r><w:t>text</w:t></w:r></w:p>`)
    const comments = commentsXml(
      `<w:comment w:id="0" w:author="Ada" w:initials="AL" w:date="2026-10-08T09:00:00Z"><w:p><w:r><w:t>First</w:t></w:r></w:p></w:comment>` +
      `<w:comment w:id="1" w:author="Bob"><w:p><w:r><w:t>Second</w:t></w:r></w:p></w:comment>`)
    const model = importWordAnnotations(xml, comments, ids(2))
    expect(isWordAnnotations(model)).toBe(true)
    expect(model.comments.map(comment => [comment.id, comment.author, comment.date, comment.text])).toEqual([
      ['comment-0', 'Ada', '2026-10-08T09:00:00Z', 'First'],
      ['comment-1', 'Bob', null, 'Second']
    ])
    // Overlapping ranges keep independent offsets over the same block text.
    expect(model.comments[0].anchors).toEqual([{ blockId: 'block-1', start: 0, end: 11 }])
    expect(model.comments[1].anchors).toEqual([{ blockId: 'block-1', start: 6, end: 17 }])
    expect(model.revisions).toEqual([
      { id: 'revision-7', sourceId: '7', kind: 'insert', author: 'Ada', date: '2026-10-08T10:00:00Z',
        state: 'pending', anchors: [{ blockId: 'block-1', start: 17, end: 18 }] },
      { id: 'revision-8', sourceId: '8', kind: 'delete', author: 'Bob', date: null,
        state: 'pending', anchors: [{ blockId: 'block-2', start: 0, end: 4 }] }
    ])
  })

  it('imports Strict-namespace documents and multi-block ranges', () => {
    const xml = documentXml(
      `<q:p><q:commentRangeStart q:id="3"/><q:r><q:t>alpha</q:t></q:r></q:p>` +
      `<q:p><q:r><q:t>beta</q:t></q:r></q:p>` +
      `<q:p><q:r><q:t>gamma</q:t></q:r><q:commentRangeEnd q:id="3"/></q:p>`, true, 'q')
    const model = importWordAnnotations(xml, commentsXml(
      `<q:comment q:id="3" q:author="Cid"><q:p><q:r><q:t>Span</q:t></q:r></q:p></q:comment>`, true, 'q'), ids(3))
    expect(model.comments[0].anchors).toEqual([
      { blockId: 'block-1', start: 0, end: 5 },
      { blockId: 'block-2', start: 0, end: 4 },
      { blockId: 'block-3', start: 0, end: 5 }
    ])
  })

  it('marks non-plain comment bodies preserved-only with a body fingerprint', () => {
    const xml = documentXml(`<w:p><w:commentRangeStart w:id="1"/><w:r><w:t>Text</w:t></w:r><w:commentRangeEnd w:id="1"/></w:p>`)
    const body = `<w:comment w:id="1"><w:p><w:pPr><w:pStyle w:val="CommentText"/></w:pPr><w:r><w:t>Styled</w:t></w:r></w:p></w:comment>`
    const model = importWordAnnotations(xml, commentsXml(body), ids(1))
    expect(model.comments[0].editableBody).toBe(false)
    expect(model.comments[0].text).toBe('')
    expect(model.comments[0].bodyChecksum).toMatch(/^sha256:[a-f0-9]{64}$/)
    expect(() => editWordCommentText(commentsXml(body), '1', 'rewrite')).toThrow(/read-only/)
  })

  it('refuses unbalanced anchors, orphan anchors and unsupported revision constructs', () => {
    const withStartOnly = documentXml(`<w:p><w:commentRangeStart w:id="0"/><w:r><w:t>x</w:t></w:r></w:p>`)
    expect(() => importWordAnnotations(withStartOnly, commentsXml(''), ids(1))).toThrow(/Unbalanced/)
    const orphan = documentXml(
      `<w:p><w:commentRangeStart w:id="9"/><w:r><w:t>x</w:t></w:r><w:commentRangeEnd w:id="9"/></w:p>`)
    expect(() => importWordAnnotations(orphan, commentsXml(''), ids(1))).toThrow(/without a comment definition/)
    const moved = documentXml(`<w:p><w:moveFrom w:id="1" w:author="A"><w:r><w:t>x</w:t></w:r></w:moveFrom></w:p>`)
    expect(importWordAnnotations(moved, null, ids(1)).revisions[0]).toMatchObject({ kind: 'move-from', readOnly: true })
    expect(() => resolveWordRevision(moved, '1', 'accept')).toThrow(/read-only/)
    const formatted = documentXml(`<w:p><w:r><w:rPr><w:rPrChange w:id="2" w:author="A"/></w:rPr><w:t>x</w:t></w:r></w:p>`)
    expect(importWordAnnotations(formatted, null, ids(1)).revisions[0]).toMatchObject({ kind: 'run-format', readOnly: true })
    expect(() => resolveWordRevision(formatted, '2', 'accept')).toThrow(/snapshot/)
    expect(() => importWordAnnotations(documentXml('<w:p><w:customXmlDelRangeStart w:id="3"/></w:p>'), null, ids(1))).toThrow(/Unsupported/)
    expect(() => importWordAnnotations(documentXml('<w:p/>'), null, ids(2))).toThrow(/block identities/)
  })

  it('empty documents produce the exact empty model (historical compatibility)', () => {
    const model = importWordAnnotations(documentXml('<w:p><w:r><w:t>plain</w:t></w:r></w:p>'), null, ids(1))
    expect(model).toEqual(emptyWordAnnotations())
    expect(isWordAnnotations({ version: 1, comments: [], revisions: [] })).toBe(true)
    expect(isWordAnnotations({ version: 2, comments: [], revisions: [] })).toBe(false)
    expect(isWordAnnotations({ version: 1, comments: [{ id: 'x' }], revisions: [] })).toBe(false)
  })
})

describe('Word comment editing', () => {
  const base = () => ({
    document: documentXml(
      `<w:p><w:r><w:t>Keep me</w:t></w:r><w:r><w:rPr><w:i/></w:rPr><w:t> styled</w:t></w:r></w:p><w:p/>`),
    comments: commentsXml(
      `<w:comment w:id="0" w:author="Ada" w:date="2026-10-08T09:00:00Z"><w:p><w:r><w:t>Old</w:t></w:r></w:p></w:comment>`)
  })

  it('replaces plain comment text without touching comment metadata', () => {
    const { comments } = base()
    const next = editWordCommentText(comments, '0', 'New\nSecond line')
    expect(next).toContain('w:author="Ada"')
    expect(next).toContain('w:date="2026-10-08T09:00:00Z"')
    expect(next).toContain('<w:t xml:space="preserve">New</w:t>')
    expect(next).toContain('<w:t xml:space="preserve">Second line</w:t>')
    expect(next).not.toContain('>Old<')
    expect(editWordCommentText(comments, '0', 'Old')).toBe(comments) // no-op is byte-identical
    expect(() => editWordCommentText(comments, '9', 'x')).toThrow(/not found/)
  })

  it('adds a comment with anchors, a reference run and a new definition; run formatting splits survive', () => {
    const { document, comments } = base()
    const result = addWordComment(document, comments, { blockIndex: 0, start: 2, end: 10 },
      { author: 'Ada', date: '2026-10-08T10:00:00Z', text: 'Look here' })
    expect(result.sourceId).toBe('1')
    expect(result.documentXml).toContain('<w:commentRangeStart w:id="1"/>')
    expect(result.documentXml).toContain('<w:commentRangeEnd w:id="1"/>')
    expect(result.documentXml).toContain('<w:commentReference w:id="1"/>')
    // The bold-free run split at offset 2 and the italic run kept its properties.
    expect(result.documentXml).toContain('<w:t xml:space="preserve">Ke</w:t>')
    expect(result.documentXml).toContain('<w:rPr><w:i/></w:rPr>')
    expect(result.commentsXml).toContain('w:author="Ada"')
    expect(result.commentsXml).toContain('>Look here<')
    // Reimport sees the new comment with the exact anchor over the original text.
    const model = importWordAnnotations(result.documentXml, result.commentsXml, ids(2))
    expect(model.comments.map(comment => comment.id)).toEqual(['comment-0', 'comment-1'])
    expect(model.comments[1].anchors).toEqual([{ blockId: 'block-1', start: 2, end: 10 }])
    expect(model.comments[1].text).toBe('Look here')
  })

  it('authors a fresh comments part when none exists and publishes it without touching existing parts', () => {
    const { document } = base()
    const result = addWordComment(document, null, { blockIndex: 1, start: 0, end: 0 }, { text: 'Noted' })
    expect(result.commentsXml).toContain('<w:comments')
    const parts = [
      { name: 'word/document.xml', data: Buffer.from(result.documentXml) },
      { name: '[Content_Types].xml', data: Buffer.from(
        `<c:Types xmlns:c="${TYPES}"><c:Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/></c:Types>`) },
      { name: 'word/comments.xml', data: Buffer.from('Reserved opaque bytes') }
    ]
    const partName = publishCommentsPart(parts, result.commentsXml, OFFICE)
    expect(partName).toBe('word/lexicon-comments-1.xml')
    const pkg = new OoxmlPackage(writeZipParts(parts))
    expect(pkg.part('word/comments.xml')).toEqual(Buffer.from('Reserved opaque bytes'))
    expect(pkg.part('word/lexicon-comments-1.xml')!.toString()).toContain('>Noted<')
    expect(pkg.part('word/_rels/document.xml.rels')!.toString()).toContain(`${OFFICE}/comments`)
    expect(pkg.part('[Content_Types].xml')!.toString()).toContain('comments+xml')
    expect(resolveCommentsPartName(parts)).toBe('word/lexicon-comments-1.xml')
    expect(() => publishCommentsPart(parts, result.commentsXml, OFFICE)).toThrow(/already exists/)
  })

  it('resolves comments parts by relationship and refuses external or unsafe targets', () => {
    const make = (target: string, mode = '') => [
      { name: 'word/document.xml', data: Buffer.from(documentXml('<w:p/>')) },
      { name: 'word/_rels/document.xml.rels', data: Buffer.from(
        `<Relationships xmlns="${RELS}"><Relationship Id="c" Type="${OFFICE}/comments" Target="${target}"${mode}/></Relationships>`) },
      { name: 'word/custom/notes.xml', data: Buffer.from(commentsXml('')) }
    ]
    expect(resolveCommentsPartName(make('custom/notes.xml'))).toBe('word/custom/notes.xml')
    expect(() => resolveCommentsPartName(make('https://example.com/c', ' TargetMode="External"'))).toThrow(/External/)
    expect(() => resolveCommentsPartName(make('../evil.xml'))).toThrow(/missing|Unsafe/)
  })

  it('removes anchors, reference run and definition while preserving the other comment byte ranges', () => {
    const document = documentXml(
      `<w:p><w:commentRangeStart w:id="0"/><w:r><w:t>a</w:t></w:r><w:commentRangeEnd w:id="0"/>` +
      `<w:r><w:commentReference w:id="0"/></w:r><w:commentRangeStart w:id="1"/><w:r><w:t>b</w:t></w:r>` +
      `<w:commentRangeEnd w:id="1"/><w:r><w:commentReference w:id="1"/></w:r></w:p>`)
    const comments = commentsXml(
      `<w:comment w:id="0"><w:p><w:r><w:t>First</w:t></w:r></w:p></w:comment>` +
      `<w:comment w:id="1"><w:p><w:r><w:t>Second</w:t></w:r></w:p></w:comment>`)
    const result = removeWordComment(document, comments, '0')
    expect(result.documentXml).not.toContain('w:id="0"')
    expect(result.documentXml).toContain('<w:commentRangeStart w:id="1"/>')
    expect(result.commentsXml).toContain('>Second<')
    expect(result.commentsXml).not.toContain('>First<')
    const model = importWordAnnotations(result.documentXml, result.commentsXml, ids(1))
    expect(model.comments.map(comment => comment.id)).toEqual(['comment-1'])
    expect(model.comments[0].anchors).toEqual([{ blockId: 'block-1', start: 1, end: 2 }])
  })
})

describe('Word revision accept/reject', () => {
  const revised = () => documentXml(
    `<w:p><w:r><w:t>a</w:t></w:r><w:ins w:id="7" w:author="Ada"><w:r><w:t>INS</w:t></w:r></w:ins>` +
    `<w:del w:id="8" w:author="Bob"><w:r><w:rPr><w:i/></w:rPr><w:delText xml:space="preserve">DEL</w:delText></w:r></w:del>` +
    `<w:r><w:t>z</w:t></w:r></w:p>`)

  it('accept unwraps insertions and removes deletions; reject restores deletion text', () => {
    const accepted = resolveWordRevision(revised(), '7', 'accept')
    expect(accepted).toContain('<w:t>INS</w:t>')
    expect(accepted).not.toContain('<w:ins')
    const rejectedInsert = resolveWordRevision(revised(), '7', 'reject')
    expect(rejectedInsert).not.toContain('INS')
    expect(rejectedInsert).toContain('w:del')
    const acceptedDelete = resolveWordRevision(revised(), '8', 'accept')
    expect(acceptedDelete).not.toContain('DEL')
    const rejectedDelete = resolveWordRevision(revised(), '8', 'reject')
    expect(rejectedDelete).not.toContain('w:del')
    expect(rejectedDelete).toContain('<w:t xml:space="preserve">DEL</w:t>')
    expect(rejectedDelete).toContain('<w:rPr><w:i/></w:rPr>')
    // Import of the resolved documents reflects actual OOXML revision semantics.
    expect(importWordAnnotations(acceptedDelete, null, ids(1)).revisions.map(r => r.kind)).toEqual(['insert'])
    expect(importWordAnnotations(rejectedDelete, null, ids(1)).revisions.map(r => r.kind)).toEqual(['insert'])
  })

  it('applies to every element sharing an identity and refuses unknown ids without modification', () => {
    const split = documentXml(
      `<w:p><w:ins w:id="5" w:author="A"><w:r><w:t>one</w:t></w:r></w:ins></w:p>` +
      `<w:p><w:ins w:id="5" w:author="A"><w:r><w:t>two</w:t></w:r></w:ins></w:p>`)
    const model = importWordAnnotations(split, null, ids(2))
    expect(model.revisions).toHaveLength(1)
    expect(model.revisions[0].anchors).toHaveLength(2)
    const resolved = resolveWordRevision(split, '5', 'accept')
    expect(resolved).not.toContain('<w:ins')
    expect(resolved).toContain('one')
    expect(resolved).toContain('two')
    const original = revised()
    expect(() => resolveWordRevision(original, '99', 'accept')).toThrow(/not found/)
    expect(original).toBe(revised())
  })

  it('keeps comment anchors intact when revisions overlap them', () => {
    const xml = documentXml(
      `<w:p><w:commentRangeStart w:id="0"/><w:r><w:t>a</w:t></w:r>` +
      `<w:ins w:id="7" w:author="Ada"><w:r><w:t>b</w:t></w:r></w:ins><w:commentRangeEnd w:id="0"/></w:p>`)
    const comments = commentsXml(`<w:comment w:id="0"><w:p><w:r><w:t>c</w:t></w:r></w:p></w:comment>`)
    const resolved = resolveWordRevision(xml, '7', 'reject')
    const model = importWordAnnotations(resolved, comments, ids(1))
    expect(model.comments[0].anchors).toEqual([{ blockId: 'block-1', start: 0, end: 1 }])
    expect(model.revisions).toEqual([])
  })
})

describe('tracked-change authoring', () => {
  it('appends tracked insertions and marks tracked deletions with metadata, then round-trips', () => {
    const base = documentXml(`<w:p><w:r><w:t>abcdef</w:t></w:r></w:p>`)
    const deleted = markTrackedDeletion(base, 0, 1, 4, { sourceId: '2', author: 'Bob' })
    const inserted = appendTrackedInsertion(deleted, 0, ' tail', { sourceId: '1', author: 'Ada', date: '2026-10-08T12:00:00Z' })
    expect(inserted).toContain('<w:ins w:id="1" w:author="Ada" w:date="2026-10-08T12:00:00Z">')
    expect(deleted).toContain('<w:del w:id="2" w:author="Bob">')
    expect(inserted).toContain('<w:delText xml:space="preserve">bcd</w:delText>')
    const model = importWordAnnotations(inserted, null, ids(1))
    expect(model.revisions.map(revision => [revision.sourceId, revision.kind, revision.author])).toEqual([
      ['2', 'delete', 'Bob'], ['1', 'insert', 'Ada']
    ])
    expect(model.revisions.find(revision => revision.sourceId === '2')!.anchors)
      .toEqual([{ blockId: 'block-1', start: 1, end: 4 }])
    // Full accept/reject cycle returns to the original visible text.
    const accepted = resolveWordRevision(resolveWordRevision(inserted, '1', 'reject'), '2', 'reject')
    expect(accepted).toContain('<w:t xml:space="preserve">bcd</w:t>')
    expect(accepted).not.toContain('tail')
  })

  it('refuses tracked edits on non-plain blocks and invalid metadata', () => {
    const table = documentXml('<w:tbl><w:tr><w:tc><w:p/></w:tc></w:tr></w:tbl>')
    expect(() => appendTrackedInsertion(table, 0, 'x', { sourceId: '1' })).toThrow(/paragraph/)
    const withBreak = documentXml('<w:p><w:r><w:br w:type="page"/></w:r></w:p>')
    expect(() => markTrackedDeletion(withBreak, 0, 0, 1, { sourceId: '1' })).toThrow(/plain paragraph|break/)
    const base = documentXml('<w:p><w:r><w:t>ab</w:t></w:r></w:p>')
    expect(() => appendTrackedInsertion(base, 0, 'x', { sourceId: 'abc' })).toThrow(/identity/)
    expect(() => appendTrackedInsertion(base, 0, 'x', { sourceId: '1', date: 'not-a-date' })).toThrow(/date/)
  })
})
