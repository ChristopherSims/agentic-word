/**
 * Structured comment-scope expansion: analysis semantics, byte-identical parity
 * with the verified range APIs on native targets, the genuinely new extended
 * behaviour (bookmark-bearing and revision-bearing boundary paragraphs), and a
 * real package round trip through the import / preparation / publication /
 * reimport adapters.
 *
 * The extended layer lives in `src/main/ooxml/annotation-scope-combination.ts`
 * and is wired into `annotation-publication.ts`; the tests below pin the
 * exact publication paths for the structured-scope expansion.
 */
import { describe, expect, it } from 'vitest'
import {
  addWordComment, addWordCommentRange, commentAnchorsForRange, commentRangeTargetFromAnchors,
  importWordAnnotations, moveWordCommentRangeBlocks, resolveWordRevision
} from '../../src/main/ooxml/annotations'
import {
  addWordCommentRangeFromAnchorsStructured, addWordCommentRangeStructured, analyzeWordCommentScope,
  moveWordCommentRangeFromAnchorsStructured, moveWordCommentRangeStructured
} from '../../src/main/ooxml/annotation-scope-combination'
import { applyWordCatalogEdits } from '../../src/main/ooxml/annotation-publication'
import {
  acknowledgeWordCatalogPreparation, prepareWordCatalogChange, wordCatalogBaselineDigest, wordCatalogPartsDigest
} from '../../src/main/ooxml/annotation-preparation'
import { readZipParts, writeZipParts, type OoxmlZipPart } from '../../src/main/ooxml-zip'
import type { WordAnnotationAnchor } from '../../src/shared/ooxml-annotations'
import { isWordCatalogOperation } from '../../src/shared/ooxml-annotations'

const W = 'http://schemas.openxmlformats.org/wordprocessingml/2006/main'
const OFFICE = 'http://schemas.openxmlformats.org/officeDocument/2006/relationships'
const RELS = 'http://schemas.openxmlformats.org/package/2006/relationships'
const TYPES = 'http://schemas.openxmlformats.org/package/2006/content-types'

const doc = (inner: string) => `<w:document xmlns:w="${W}"><w:body>${inner}</w:body></w:document>`
const comments = (inner: string) => `<w:comments xmlns:w="${W}">${inner}</w:comments>`
const ids = (count: number) => Array.from({ length: count }, (_, index) => `block-${index + 1}`)
const draft = { author: 'Ada', date: '2026-10-16T09:00:00Z', text: 'Scope note' }

const PLAIN = doc(`<w:p><w:r><w:t>hello world</w:t></w:r></w:p>`)
const THREE = doc(
  `<w:p><w:r><w:t>alpha</w:t></w:r></w:p>` +
  `<w:p><w:r><w:t>beta</w:t></w:r></w:p>` +
  `<w:p><w:r><w:t>gamma</w:t></w:r></w:p>`)
const STYLED = doc(
  `<w:p><w:pPr><w:pStyle w:val="Body"/></w:pPr>` +
  `<w:r><w:rPr><w:b/></w:rPr><w:t>bold</w:t></w:r>` +
  `<w:r><w:t xml:space="preserve"> plain</w:t></w:r>` +
  `<w:r><w:t>wrap</w:t><w:br w:type="textWrapping"/><w:t>tail</w:t></w:r></w:p>`)
const ANCHORED = doc(
  `<w:p><w:commentRangeStart w:id="0"/><w:r><w:t>alpha</w:t></w:r><w:commentRangeEnd w:id="0"/>` +
  `<w:r><w:commentReference w:id="0"/></w:r></w:p>`)
const COMMENTS = comments(`<w:comment w:id="0" w:author="Ada"><w:p><w:r><w:t>First</w:t></w:r></w:p></w:comment>`)
const EMPTY_COMMENTS = comments('')
const BOOKMARKED = doc(
  `<w:p><w:bookmarkStart w:id="1" w:name="ANCHOR"/><w:r><w:t>abcdef</w:t></w:r><w:bookmarkEnd w:id="1"/></w:p>`)
const REVISED = doc(
  `<w:p><w:r><w:t>a</w:t></w:r>` +
  `<w:ins w:id="7" w:author="Ada"><w:r><w:t>INS</w:t></w:r></w:ins>` +
  `<w:r><w:t>z</w:t></w:r></w:p>`)
const DELETED = doc(
  `<w:p><w:r><w:t>a</w:t></w:r>` +
  `<w:del w:id="8" w:author="Bob"><w:r><w:rPr><w:i/></w:rPr><w:delText xml:space="preserve">DEL</w:delText></w:r></w:del>` +
  `<w:r><w:t>z</w:t></w:r></w:p>`)
const TABLE_CELL = doc(
  `<w:tbl><w:tblPr/><w:tblGrid><w:gridCol w:w="5000"/></w:tblGrid>` +
  `<w:tr><w:tc><w:p><w:bookmarkStart w:id="5" w:name="CELL"/><w:r><w:t>cell</w:t></w:r>` +
  `<w:bookmarkEnd w:id="5"/></w:p></w:tc></w:tr></w:tbl>`)
const TWO_CELLS = doc(
  `<w:tbl><w:tblPr/><w:tblGrid><w:gridCol w:w="2000"/><w:gridCol w:w="2000"/></w:tblGrid>` +
  `<w:tr><w:tc><w:p><w:r><w:t>ab</w:t></w:r></w:p></w:tc>` +
  `<w:tc><w:p><w:r><w:t>cd</w:t></w:r></w:p></w:tc></w:tr></w:tbl>`)

describe('proven nested revision scope combinations', () => {
  const histories = [
    { name: 'direct', width: 3, span: '<w:ins w:id="10" w:author="Ada"><w:r><w:t>NEW</w:t></w:r>' +
      '<w:del w:id="11" w:author="Ben"><w:r><w:delText>old</w:delText></w:r></w:del></w:ins>' },
    { name: 'reversed', width: 0, span: '<w:del w:id="10" w:author="Ada"><w:r><w:delText>old</w:delText></w:r>' +
      '<w:ins w:id="11" w:author="Ben"><w:r><w:delText>NEW</w:delText></w:r></w:ins></w:del>' },
    { name: 'deeper', width: 1, span: '<w:ins w:id="10" w:author="Ada"><w:r><w:t>A</w:t></w:r>' +
      '<w:del w:id="11" w:author="Ben"><w:r><w:delText>B</w:delText></w:r>' +
      '<w:ins w:id="12" w:author="Cid"><w:r><w:delText>C</w:delText></w:r></w:ins></w:del></w:ins>' }
  ]
  it.each(histories)('creates an edge scope around the $name tree without entering or rewriting it', ({ span, width }) => {
    const source = doc(`<w:p><w:r><w:t>a</w:t></w:r>${span}<w:r><w:t>z</w:t></w:r></w:p>`)
    const target = { startBlockIndex: 0, start: 1, endBlockIndex: 0, end: 1 + width }
    const analysis = analyzeWordCommentScope(source, ids(1), target)
    expect(analysis.support).toBe('extended')
    expect(analysis.refusals).toEqual([])
    const created = addWordCommentRangeStructured(source, ids(1), EMPTY_COMMENTS, target, draft)
    expect(created.documentXml).toContain(span)
    const catalog = importWordAnnotations(created.documentXml, created.commentsXml, ids(1))
    expect(catalog.comments[0].anchors).toEqual([{ blockId: 'block-1', start: 1, end: 1 + width }])
    expect(catalog.revisions.length).toBe(span.includes('w:id="12"') ? 3 : 2)
    if (width > 1) expect(analyzeWordCommentScope(source, ids(1), { ...target, start: 2 }).support).toBe('refused')
  })

  it('requires global identity ownership and a fully proven nested tree', () => {
    const span = histories[0].span
    for (const malformed of [
      span.replace('w:id="11"', 'w:id="10"'),
      span.replace('<w:del ', '<w:bookmarkStart w:id="88" w:name="unsafe"/><w:del '),
      span.replace('<w:delText>old</w:delText>', '<w:fldChar w:fldCharType="begin"/>'),
      span.replace('w:author="Ben"', 'xmlns:w="urn:spoof" w:author="Ben"')
    ]) {
      const source = doc(`<w:p><w:r><w:t>a</w:t></w:r>${malformed}<w:r><w:t>z</w:t></w:r></w:p>`)
      expect(analyzeWordCommentScope(source, ids(1), {
        startBlockIndex: 0, start: 1, endBlockIndex: 0, end: 4
      }).support).toBe('refused')
    }
  })

  it('keeps table-owned coordinates and wrapper bytes for a proven nested cell scope', () => {
    const span = histories[0].span
    const source = TABLE_CELL.replace(
      '<w:bookmarkStart w:id="5" w:name="CELL"/><w:r><w:t>cell</w:t></w:r><w:bookmarkEnd w:id="5"/>',
      `<w:r><w:t>a</w:t></w:r>${span}<w:r><w:t>z</w:t></w:r>`)
    const target = { startBlockIndex: 0, start: 1, endBlockIndex: 0, end: 4 }
    const created = addWordCommentRangeStructured(source, ids(1), EMPTY_COMMENTS, target, draft)
    expect(created.documentXml).toContain('<w:tblPr/><w:tblGrid><w:gridCol w:w="5000"/></w:tblGrid>')
    expect(created.documentXml).toContain(span)
    expect(importWordAnnotations(created.documentXml, created.commentsXml, ids(1)).comments[0].anchors)
      .toEqual([{ blockId: 'block-1', start: 1, end: 4 }])
  })
})

// ─── Scope classification ───

describe('structured scope analysis', () => {
  it('classifies a plain boundary paragraph as native with no preserved constructs', () => {
    const scope = analyzeWordCommentScope(PLAIN, ids(1), { startBlockIndex: 0, start: 0, endBlockIndex: 0, end: 5 })
    expect(scope.support).toBe('native')
    expect(scope.refusals).toEqual([])
    expect(scope.preservedConstructs).toEqual([])
    expect(scope.boundaries).toHaveLength(2)
    expect(scope.boundaries.map(entry => entry.offset)).toEqual([0, 5])
    expect(scope.boundaries[0]).toMatchObject({
      blockIndex: 0, blockId: 'block-1', offset: 0, paragraphOffset: 0,
      paragraphText: 'hello world', paragraphTextLength: 11, unsupported: []
    })
    expect(scope.boundaries[0].constructs).toEqual([])
  })

  it('classifies existing comment markers as native and still reports them as constructs', () => {
    const scope = analyzeWordCommentScope(ANCHORED, ids(1), { startBlockIndex: 0, start: 1, endBlockIndex: 0, end: 4 })
    expect(scope.support).toBe('native')
    expect(scope.preservedConstructs).toEqual([])
    expect(scope.boundaries[0].constructs.map(entry => [entry.tag, entry.kind])).toEqual([
      ['w:commentRangeStart', 'comment-marker'],
      ['w:commentRangeEnd', 'comment-marker'],
      ['w:commentReference', 'reference-run']
    ])
  })

  it('classifies a bookmark-bearing boundary paragraph as extended and preserves its markup tags', () => {
    const scope = analyzeWordCommentScope(BOOKMARKED, ids(1), { startBlockIndex: 0, start: 0, endBlockIndex: 0, end: 6 })
    expect(scope.support).toBe('extended')
    expect(scope.refusals).toEqual([])
    expect(scope.preservedConstructs).toEqual(['w:bookmarkStart', 'w:bookmarkEnd'])
    expect(scope.boundaries[0].paragraphText).toBe('abcdef')
    expect(scope.boundaries[0].constructs.map(entry => [entry.tag, entry.start, entry.end])).toEqual([
      ['w:bookmarkStart', 0, 0], ['w:bookmarkEnd', 6, 6]
    ])
  })

  it('classifies unresolved revision spans as extended, with the deletion span zero-width in anchor space', () => {
    const inserted = analyzeWordCommentScope(REVISED, ids(1), { startBlockIndex: 0, start: 0, endBlockIndex: 0, end: 5 })
    expect(inserted.support).toBe('extended')
    expect(inserted.preservedConstructs).toEqual(['w:ins'])
    expect(inserted.boundaries[0].paragraphText).toBe('aINSz')
    expect(inserted.revisionSpans).toEqual([{ blockId: 'block-1', id: '7', kind: 'insert', start: 1, end: 4 }])

    const deleted = analyzeWordCommentScope(DELETED, ids(1), { startBlockIndex: 0, start: 0, endBlockIndex: 0, end: 2 })
    expect(deleted.support).toBe('extended')
    expect(deleted.preservedConstructs).toEqual(['w:del'])
    // Deleted text lives in `w:delText`, which canonical anchors never count.
    expect(deleted.boundaries[0].paragraphText).toBe('az')
    expect(deleted.boundaries[0].paragraphTextLength).toBe(2)
    expect(deleted.revisionSpans).toEqual([{ blockId: 'block-1', id: '8', kind: 'delete', start: 1, end: 1 }])
  })

  it('accepts boundaries exactly at a revision span edge and refuses boundaries strictly inside', () => {
    const atEdges = analyzeWordCommentScope(REVISED, ids(1), { startBlockIndex: 0, start: 1, endBlockIndex: 0, end: 4 })
    expect(atEdges.support).toBe('extended')
    expect(atEdges.refusals).toEqual([])

    const insideEnd = analyzeWordCommentScope(REVISED, ids(1), { startBlockIndex: 0, start: 1, endBlockIndex: 0, end: 3 })
    expect(insideEnd.support).toBe('refused')
    expect(insideEnd.refusals).toEqual(['boundary falls inside the w:ins revision span (id 7)'])

    const insideStart = analyzeWordCommentScope(REVISED, ids(1), { startBlockIndex: 0, start: 2, endBlockIndex: 0, end: 5 })
    expect(insideStart.support).toBe('refused')
    expect(insideStart.refusals).toEqual(['boundary falls inside the w:ins revision span (id 7)'])

    // A deletion is zero-width in anchor space, so no offset can land inside it.
    const acrossDeletion = analyzeWordCommentScope(DELETED, ids(1), { startBlockIndex: 0, start: 1, endBlockIndex: 0, end: 1 })
    expect(acrossDeletion.support).toBe('extended')
  })

  it('refuses unsupported boundary constructs with an explicit reason', () => {
    const hyperlink = doc(`<w:p><w:hyperlink><w:r><w:t>link</w:t></w:r></w:hyperlink></w:p>`)
    const drawing = doc(`<w:p><w:r><w:drawing/></w:r></w:p>`)
    const pageBreak = doc(`<w:p><w:r><w:t>a</w:t><w:br w:type="page"/></w:r></w:p>`)
    const control = doc(`<w:p><w:sdt><w:sdtContent><w:r><w:t>a</w:t></w:r></w:sdtContent></w:sdt></w:p>`)
    for (const [name, xml, reason] of [
      ['hyperlink', hyperlink, 'unsupported construct in the boundary paragraph: w:hyperlink'],
      ['drawing', drawing, 'unsupported construct in the boundary paragraph: w:drawing'],
      ['page break', pageBreak, 'unsupported construct in the boundary paragraph: w:br type page'],
      ['content control', control, 'unsupported construct in the boundary paragraph: w:sdt']
    ] as const) {
      const scope = analyzeWordCommentScope(xml, ids(1), { startBlockIndex: 0, start: 0, endBlockIndex: 0, end: 1 })
      expect(scope.support, name).toBe('refused')
      expect(scope.refusals[0], name).toBe(reason)
      const target = { startBlockIndex: 0, start: 0, endBlockIndex: 0, end: 1 }
      expect(() => addWordCommentRangeStructured(xml, ids(1), EMPTY_COMMENTS, target, draft), name)
        .toThrow(`Word comment scope refused: ${reason}`)
    }
    // An unresolved revision whose content is not provable refuses too.
    const unprovable = doc(`<w:p><w:ins w:id="3" w:author="A"><w:hyperlink><w:r><w:t>x</w:t></w:r></w:hyperlink></w:ins></w:p>`)
    const scope = analyzeWordCommentScope(unprovable, ids(1), { startBlockIndex: 0, start: 0, endBlockIndex: 0, end: 0 })
    expect(scope.support).toBe('refused')
    expect(scope.refusals[0]).toMatch(/unsupported construct in the boundary paragraph: content inside w:ins/)
  })

  it('resolves table-hosted boundary paragraphs where provable and refuses ambiguous offsets', () => {
    const scope = analyzeWordCommentScope(TABLE_CELL, ids(1), { startBlockIndex: 0, start: 1, endBlockIndex: 0, end: 3 })
    expect(scope.support).toBe('extended')
    expect(scope.boundaries[0].paragraphText).toBe('cell')
    expect(scope.preservedConstructs).toEqual(['w:bookmarkStart', 'w:bookmarkEnd'])

    // Offset 2 is the shared seam of both cell paragraphs: unprovable.
    const ambiguous = analyzeWordCommentScope(TWO_CELLS, ids(1), { startBlockIndex: 0, start: 0, endBlockIndex: 0, end: 2 })
    expect(ambiguous.support).toBe('refused')
    expect(ambiguous.refusals).toEqual(['Word comment range offset does not address exactly one paragraph'])
  })

  it('refuses malformed targets without throwing and reports the exact reason', () => {
    const cases: Array<[string, { startBlockIndex: number; start: number; endBlockIndex: number; end: number }]> = [
      ['out of block order', { startBlockIndex: 1, endBlockIndex: 0, start: 0, end: 0 }],
      ['block unavailable', { startBlockIndex: 0, start: 0, endBlockIndex: 4, end: 0 }],
      ['inverted range', { startBlockIndex: 0, start: 4, endBlockIndex: 0, end: 1 }],
      ['out of text', { startBlockIndex: 0, start: 0, endBlockIndex: 0, end: 99 }]
    ]
    for (const [name, target] of cases) {
      const scope = analyzeWordCommentScope(PLAIN, ids(1), target)
      expect(scope.support, name).toBe('refused')
      expect(scope.refusals.length, name).toBeGreaterThan(0)
    }
    // Surrogate split: 'a😀b' has a surrogate pair at offsets 1..3.
    const emoji = doc(`<w:p><w:r><w:t>a😀b</w:t></w:r></w:p>`)
    const split = analyzeWordCommentScope(emoji, ids(1), { startBlockIndex: 0, start: 0, endBlockIndex: 0, end: 2 })
    expect(split.support).toBe('refused')
    expect(split.refusals).toEqual(['Word comment range splits a surrogate pair'])
  })
})

// ─── Native parity (behaviour-preserving wiring) ───

describe('native parity with the verified range APIs', () => {
  const cases: Array<{ name: string; document: string; comments: string | null; blocks: number; target: Parameters<typeof addWordCommentRangeStructured>[3] }> = [
    { name: 'single-block mid range', document: PLAIN, comments: COMMENTS, blocks: 1, target: { startBlockIndex: 0, start: 2, endBlockIndex: 0, end: 7 } },
    { name: 'whole-paragraph range', document: PLAIN, comments: COMMENTS, blocks: 1, target: { startBlockIndex: 0, start: 0, endBlockIndex: 0, end: 11 } },
    { name: 'zero-length insertion point', document: PLAIN, comments: EMPTY_COMMENTS, blocks: 1, target: { startBlockIndex: 0, start: 5, endBlockIndex: 0, end: 5 } },
    { name: 'multi-block range', document: THREE, comments: COMMENTS, blocks: 3, target: { startBlockIndex: 0, start: 2, endBlockIndex: 2, end: 3 } },
    { name: 'styled runs, line break, paragraph properties', document: STYLED, comments: EMPTY_COMMENTS, blocks: 1, target: { startBlockIndex: 0, start: 1, endBlockIndex: 0, end: 7 } },
    { name: 'existing comment markers and reference run', document: ANCHORED, comments: COMMENTS, blocks: 1, target: { startBlockIndex: 0, start: 1, endBlockIndex: 0, end: 4 } },
    { name: 'fresh comments part (null)', document: PLAIN, comments: null, blocks: 1, target: { startBlockIndex: 0, start: 0, endBlockIndex: 0, end: 3 } }
  ]
  for (const item of cases) {
    it(`produces byte-identical parts: ${item.name}`, () => {
      const verified = addWordCommentRange(item.document, item.comments, item.target, draft)
      const structured = addWordCommentRangeStructured(
        item.document, ids(item.blocks), item.comments, item.target, draft)
      expect(structured.scope.support).toBe('native')
      expect(structured.sourceId).toBe(verified.sourceId)
      expect(structured.documentXml).toBe(verified.documentXml)
      expect(structured.commentsXml).toBe(verified.commentsXml)
    })
  }

  it('produces byte-identical documents for native moves, including the relocated reference owner index', () => {
    const moves: Array<{ name: string; document: string; target: Parameters<typeof moveWordCommentRangeStructured>[3] }> = [
      { name: 'within the same paragraph', document: ANCHORED, target: { startBlockIndex: 0, start: 1, endBlockIndex: 0, end: 4 } },
      { name: 'to the paragraph end', document: ANCHORED, target: { startBlockIndex: 0, start: 2, endBlockIndex: 0, end: 5 } }
    ]
    for (const item of moves) {
      const verified = moveWordCommentRangeBlocks(item.document, '0', item.target)
      const structured = moveWordCommentRangeStructured(item.document, ids(1), '0', item.target)
      expect(structured.scope.support, item.name).toBe('native')
      expect(structured.documentXml, item.name).toBe(verified.documentXml)
      expect(structured.referenceOwnerBlockIndex, item.name).toBe(verified.referenceOwnerBlockIndex)
    }
  })
})

// ─── New capability: bookmark-bearing boundary paragraphs ───

describe('extended create over bookmark-bearing boundary paragraphs', () => {
  it('splices markers around the exact offsets and re-emits bookmark markup byte-verbatim', () => {
    const created = addWordCommentRangeStructured(
      BOOKMARKED, ids(1), EMPTY_COMMENTS,
      { startBlockIndex: 0, start: 2, endBlockIndex: 0, end: 4 }, draft)
    expect(created.scope.support).toBe('extended')
    expect(created.sourceId).toBe('0')
    expect(created.documentXml).toBe(doc(
      `<w:p><w:bookmarkStart w:id="1" w:name="ANCHOR"/>` +
      `<w:r><w:t xml:space="preserve">ab</w:t></w:r><w:commentRangeStart w:id="0"/>` +
      `<w:r><w:t xml:space="preserve">cd</w:t></w:r><w:commentRangeEnd w:id="0"/>` +
      `<w:r><w:commentReference w:id="0"/></w:r>` +
      `<w:r><w:t xml:space="preserve">ef</w:t></w:r><w:bookmarkEnd w:id="1"/></w:p>`))
    const model = importWordAnnotations(created.documentXml, created.commentsXml, ids(1))
    expect(model.comments).toHaveLength(1)
    expect(model.comments[0].anchors).toEqual([{ blockId: 'block-1', start: 2, end: 4 }])
    expect(model.comments[0].text).toBe('Scope note')
    expect(model.comments[0].author).toBe('Ada')
    // The verified native API refuses this exact target: the capability is new.
    expect(() => addWordComment(BOOKMARKED, EMPTY_COMMENTS,
      { blockIndex: 0, start: 2, end: 4 }, draft)).toThrow(/plain paragraph/)
  })

  it('anchors inside a bookmark-bearing table-cell paragraph through canonical anchors', () => {
    const created = addWordCommentRangeFromAnchorsStructured(
      TABLE_CELL, ids(1), EMPTY_COMMENTS,
      commentAnchorsForRange(TABLE_CELL, ids(1),
        { startBlockId: 'block-1', startOffset: 1, endBlockId: 'block-1', endOffset: 3 }), draft)
    expect(created.scope.support).toBe('extended')
    const model = importWordAnnotations(created.documentXml, created.commentsXml, ids(1))
    expect(model.comments[0].anchors).toEqual([{ blockId: 'block-1', start: 1, end: 3 }])
    // Everything except the two spliced markers is byte-identical to the source.
    expect(created.documentXml).toContain('<w:bookmarkStart w:id="5" w:name="CELL"/>')
    expect(created.documentXml).toContain('<w:bookmarkEnd w:id="5"/>')
    expect(created.documentXml).toContain('<w:tblGrid><w:gridCol w:w="5000"/></w:tblGrid>')
  })

  it('spans a revision-bearing intermediate block and re-emits its bytes verbatim', () => {
    const document = doc(
      `<w:p><w:bookmarkStart w:id="2" w:name="HEAD"/><w:r><w:t>alpha</w:t></w:r><w:bookmarkEnd w:id="2"/></w:p>` +
      `<w:p><w:r><w:t>a</w:t></w:r><w:ins w:id="7" w:author="Bea"><w:r><w:t>INS</w:t></w:r></w:ins><w:r><w:t>z</w:t></w:r></w:p>` +
      `<w:p><w:r><w:t>gamma</w:t></w:r></w:p>`)
    const created = addWordCommentRangeStructured(document, ids(3), EMPTY_COMMENTS, {
      startBlockIndex: 0, start: 0, endBlockIndex: 2, end: 5
    }, draft)
    expect(created.scope.support).toBe('extended')
    // The intermediate revision paragraph is spanned, never rewritten.
    expect(created.documentXml).toContain(
      `<w:p><w:r><w:t>a</w:t></w:r><w:ins w:id="7" w:author="Bea"><w:r><w:t>INS</w:t></w:r></w:ins><w:r><w:t>z</w:t></w:r></w:p>`)
    expect(created.documentXml).toContain('<w:bookmarkStart w:id="2" w:name="HEAD"/>')
    const model = importWordAnnotations(created.documentXml, created.commentsXml, ids(3))
    expect(model.comments[0].anchors).toEqual([
      { blockId: 'block-1', start: 0, end: 5 },
      { blockId: 'block-2', start: 0, end: 5 },
      { blockId: 'block-3', start: 0, end: 5 }
    ])
    expect(model.revisions.map(revision => revision.kind)).toEqual(['insert'])
  })

  it('splices a start marker immediately before an insertion span and an end marker after it', () => {
    const created = addWordCommentRangeStructured(
      REVISED, ids(1), EMPTY_COMMENTS, { startBlockIndex: 0, start: 1, endBlockIndex: 0, end: 4 }, draft)
    expect(created.documentXml).toBe(doc(
      `<w:p><w:r><w:t xml:space="preserve">a</w:t></w:r><w:commentRangeStart w:id="0"/>` +
      `<w:ins w:id="7" w:author="Ada"><w:r><w:t>INS</w:t></w:r></w:ins>` +
      `<w:commentRangeEnd w:id="0"/><w:r><w:commentReference w:id="0"/></w:r>` +
      `<w:r><w:t xml:space="preserve">z</w:t></w:r></w:p>`))
    const model = importWordAnnotations(created.documentXml, created.commentsXml, ids(1))
    expect(model.comments[0].anchors).toEqual([{ blockId: 'block-1', start: 1, end: 4 }])
    expect(model.revisions[0].anchors).toEqual([{ blockId: 'block-1', start: 1, end: 4 }])
  })
})

// ─── New capability: extended moves ───

describe('extended moves onto structured targets', () => {
  const MOVE_SOURCE = doc(
    `<w:p><w:commentRangeStart w:id="0"/><w:r><w:t>alpha</w:t></w:r><w:commentRangeEnd w:id="0"/>` +
    `<w:r><w:rPr><w:b/></w:rPr><w:commentReference w:id="0"/></w:r></w:p>` +
    `<w:p><w:bookmarkStart w:id="2" w:name="TARGET"/><w:r><w:t>target text</w:t></w:r><w:bookmarkEnd w:id="2"/></w:p>`)

  it('moves a comment into a bookmark-bearing paragraph and relocates the styled reference run verbatim', () => {
    const moved = moveWordCommentRangeStructured(
      MOVE_SOURCE, ids(2), '0', { startBlockIndex: 1, start: 0, endBlockIndex: 1, end: 11 })
    expect(moved.scope.support).toBe('extended')
    expect(moved.referenceOwnerBlockIndex).toBe(0)
    // The source paragraph keeps its text and loses only the moved markers/reference.
    expect(moved.documentXml).toContain('<w:p><w:r><w:t>alpha</w:t></w:r></w:p>')
    // Bookmark markup survives; the exact captured reference run follows the end marker.
    expect(moved.documentXml).toContain('<w:bookmarkStart w:id="2" w:name="TARGET"/>')
    expect(moved.documentXml).toContain('<w:bookmarkEnd w:id="2"/>')
    expect(moved.documentXml).toContain(
      '<w:commentRangeEnd w:id="0"/><w:r><w:rPr><w:b/></w:rPr><w:commentReference w:id="0"/></w:r>')
    const model = importWordAnnotations(moved.documentXml, COMMENTS, ids(2))
    expect(model.comments[0].anchors).toEqual([{ blockId: 'block-2', start: 0, end: 11 }])
    // The verified native move refuses this exact target: the capability is new.
    expect(() => moveWordCommentRangeBlocks(
      MOVE_SOURCE, '0', { startBlockIndex: 1, start: 0, endBlockIndex: 1, end: 11 }))
      .toThrow(/plain paragraph/)
  })

  it('supports the anchors-based move wrapper and the legacy markers-only contract', () => {
    const anchors: WordAnnotationAnchor[] = commentAnchorsForRange(
      MOVE_SOURCE, ids(2), { startBlockId: 'block-2', startOffset: 0, endBlockId: 'block-2', endOffset: 11 })
    const moved = moveWordCommentRangeFromAnchorsStructured(MOVE_SOURCE, ids(2), '0', anchors)
    expect(moved.scope.support).toBe('extended')
    expect(importWordAnnotations(moved.documentXml, COMMENTS, ids(2)).comments[0].anchors)
      .toEqual([{ blockId: 'block-2', start: 0, end: 11 }])

    const legacy = moveWordCommentRangeStructured(
      MOVE_SOURCE, ids(2), '0', { startBlockIndex: 1, start: 0, endBlockIndex: 1, end: 11 },
      { relocateReference: false })
    expect(legacy.referenceOwnerBlockIndex).toBeNull()
    // The reference run stays byte-identical in its original paragraph.
    expect(legacy.documentXml).toContain(
      '<w:p><w:r><w:t>alpha</w:t></w:r><w:r><w:rPr><w:b/></w:rPr><w:commentReference w:id="0"/></w:r></w:p>')
  })

  it('moves a comment out of a bookmark-bearing paragraph back onto a plain target', () => {
    const from = doc(
      `<w:p><w:bookmarkStart w:id="3" w:name="SRC"/><w:commentRangeStart w:id="0"/>` +
      `<w:r><w:t>alpha</w:t></w:r><w:commentRangeEnd w:id="0"/>` +
      `<w:r><w:commentReference w:id="0"/></w:r><w:bookmarkEnd w:id="3"/></w:p>` +
      `<w:p><w:r><w:t>target text</w:t></w:r></w:p>`)
    const moved = moveWordCommentRangeStructured(
      from, ids(2), '0', { startBlockIndex: 1, start: 0, endBlockIndex: 1, end: 11 })
    expect(moved.scope.support).toBe('native')
    expect(importWordAnnotations(moved.documentXml, COMMENTS, ids(2)).comments[0].anchors)
      .toEqual([{ blockId: 'block-2', start: 0, end: 11 }])
    expect(moved.documentXml).toContain('<w:bookmarkStart w:id="3" w:name="SRC"/>')
    expect(moved.documentXml).toContain('<w:bookmarkEnd w:id="3"/>')
  })

  it('refuses a move onto a boundary inside a revision span before producing any output', () => {
    const document = doc(
      `<w:p><w:commentRangeStart w:id="0"/><w:r><w:t>alpha</w:t></w:r><w:commentRangeEnd w:id="0"/>` +
      `<w:r><w:commentReference w:id="0"/></w:r></w:p>` +
      `<w:p><w:r><w:t>a</w:t></w:r><w:ins w:id="9" w:author="A"><w:r><w:t>INS</w:t></w:r></w:ins><w:r><w:t>z</w:t></w:r></w:p>`)
    const target = { startBlockIndex: 1, start: 2, endBlockIndex: 1, end: 3 }
    expect(() => moveWordCommentRangeStructured(document, ids(2), '0', target))
      .toThrow('Word comment scope refused: boundary falls inside the w:ins revision span (id 9)')
    // The source is untouched and still round-trips through the importer.
    const model = importWordAnnotations(document, COMMENTS, ids(2))
    expect(model.comments[0].anchors).toEqual([{ blockId: 'block-1', start: 0, end: 5 }])
    // The legacy/native move API on the same input still works (parity surface).
    const nativeTarget = commentRangeTargetFromAnchors(document, ids(2),
      commentAnchorsForRange(document, ids(2),
        { startBlockId: 'block-1', startOffset: 1, endBlockId: 'block-1', endOffset: 3 }))
    expect(moveWordCommentRangeBlocks(document, '0', nativeTarget).documentXml).toContain('commentRangeStart')
  })
})

// ─── Revision decisions over extended comment scopes ───

describe('revision decisions preserve the exact extended comment scope', () => {
  const DECISION = () => doc(
    `<w:p><w:bookmarkStart w:id="4" w:name="DEC"/><w:r><w:t>a</w:t></w:r>` +
    `<w:ins w:id="7" w:author="Ada"><w:r><w:t>INS</w:t></w:r></w:ins>` +
    `<w:r><w:t>z</w:t></w:r><w:bookmarkEnd w:id="4"/></w:p>`)

  it('accept unwraps the insertion and keeps the comment anchors exact and the bookmark bytes verbatim', () => {
    const created = addWordCommentRangeStructured(
      DECISION(), ids(1), EMPTY_COMMENTS, { startBlockIndex: 0, start: 0, endBlockIndex: 0, end: 5 }, draft)
    expect(importWordAnnotations(created.documentXml, created.commentsXml, ids(1)).comments[0].anchors)
      .toEqual([{ blockId: 'block-1', start: 0, end: 5 }])
    const accepted = resolveWordRevision(created.documentXml, '7', 'accept')
    expect(accepted).not.toContain('<w:ins')
    expect(accepted).toContain('<w:bookmarkStart w:id="4" w:name="DEC"/>')
    expect(accepted).toContain('<w:bookmarkEnd w:id="4"/>')
    const model = importWordAnnotations(accepted, created.commentsXml, ids(1))
    expect(model.revisions).toEqual([])
    expect(model.comments[0].anchors).toEqual([{ blockId: 'block-1', start: 0, end: 5 }])
    // Exactly one balanced marker pair survives the decision.
    expect(accepted.match(/commentRangeStart/g)).toHaveLength(1)
    expect(accepted.match(/commentRangeEnd/g)).toHaveLength(1)
    expect(accepted.match(/commentReference/g)).toHaveLength(1)
  })

  it('reject drops the insertion and shrinks the range to the surviving text without orphaning a marker', () => {
    const created = addWordCommentRangeStructured(
      DECISION(), ids(1), EMPTY_COMMENTS, { startBlockIndex: 0, start: 0, endBlockIndex: 0, end: 5 }, draft)
    const rejected = resolveWordRevision(created.documentXml, '7', 'reject')
    expect(rejected).not.toContain('<w:ins')
    expect(rejected).not.toContain('INS')
    expect(rejected.match(/commentRangeStart/g)).toHaveLength(1)
    expect(rejected.match(/commentRangeEnd/g)).toHaveLength(1)
    const model = importWordAnnotations(rejected, created.commentsXml, ids(1))
    expect(model.comments[0].anchors).toEqual([{ blockId: 'block-1', start: 0, end: 2 }])
    expect(rejected).toContain('<w:bookmarkStart w:id="4" w:name="DEC"/>')
  })

  it('anchors a range at the edges of a deletion span and survives rejection byte-verbatim', () => {
    const created = addWordCommentRangeStructured(
      DELETED, ids(1), EMPTY_COMMENTS, { startBlockIndex: 0, start: 0, endBlockIndex: 0, end: 2 }, draft)
    const rejected = resolveWordRevision(created.documentXml, '8', 'reject')
    expect(rejected).not.toContain('<w:del')
    expect(rejected).toContain('<w:t xml:space="preserve">DEL</w:t>')
    expect(rejected).toContain('<w:rPr><w:i/></w:rPr>')
    expect(rejected.match(/commentRangeStart/g)).toHaveLength(1)
    expect(rejected.match(/commentRangeEnd/g)).toHaveLength(1)
    // The restored text is now inside the comment range.
    const model = importWordAnnotations(rejected, created.commentsXml, ids(1))
    expect(model.comments[0].anchors).toEqual([{ blockId: 'block-1', start: 0, end: 5 }])
  })

  it('accept of a deletion drops only the deleted text and keeps the pair balanced', () => {
    const created = addWordCommentRangeStructured(
      DELETED, ids(1), EMPTY_COMMENTS, { startBlockIndex: 0, start: 0, endBlockIndex: 0, end: 2 }, draft)
    const accepted = resolveWordRevision(created.documentXml, '8', 'accept')
    expect(accepted).not.toContain('DEL')
    const model = importWordAnnotations(accepted, created.commentsXml, ids(1))
    expect(model.comments[0].anchors).toEqual([{ blockId: 'block-1', start: 0, end: 2 }])
    expect(accepted.match(/commentRangeEnd/g)).toHaveLength(1)
  })
})

// ─── Real package adapters ───

function partsFor(documentXml: string, commentsXml: string | null): OoxmlZipPart[] {
  const parts: OoxmlZipPart[] = [
    { name: '[Content_Types].xml', data: Buffer.from(
      `<Types xmlns="${TYPES}">` +
      `<Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>` +
      `<Default Extension="xml" ContentType="application/xml"/>` +
      `<Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/>` +
      (commentsXml ? `<Override PartName="/word/comments.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.comments+xml"/>` : '') +
      `</Types>`) },
    { name: '_rels/.rels', data: Buffer.from(
      `<Relationships xmlns="${RELS}"><Relationship Id="doc" Type="${OFFICE}/officeDocument" Target="word/document.xml"/></Relationships>`) },
    { name: 'word/document.xml', data: Buffer.from(documentXml) },
    { name: 'word/_rels/document.xml.rels', data: Buffer.from(
      `<Relationships xmlns="${RELS}">` +
      (commentsXml ? `<Relationship Id="c1" Type="${OFFICE}/comments" Target="comments.xml"/>` : '') +
      `</Relationships>`) }
  ]
  if (commentsXml) parts.push({ name: 'word/comments.xml', data: Buffer.from(commentsXml) })
  return parts
}

const partText = (parts: readonly OoxmlZipPart[], name: string): string =>
  parts.find(entry => entry.name === name)!.data.toString('utf8')

/**
 * A document produced by the extended layer: a comment anchored inside a
 * bookmark-bearing paragraph plus an unrelated pending insertion in a second
 * paragraph.
 */
function extendedPackage(): { document: string; comments: string } {
  const base = doc(
    `<w:p><w:bookmarkStart w:id="1" w:name="MARK"/><w:r><w:t>alpha</w:t></w:r><w:bookmarkEnd w:id="1"/></w:p>` +
    `<w:p><w:ins w:id="7" w:author="Ada"><w:r><w:t>added</w:t></w:r></w:ins></w:p>`)
  const created = addWordCommentRangeStructured(
    base, ['b1', 'b2'], EMPTY_COMMENTS, { startBlockIndex: 0, start: 0, endBlockIndex: 0, end: 5 },
    { author: 'Ada', date: null, text: 'Bookmark note' })
  return { document: created.documentXml, comments: created.commentsXml }
}

describe('extended scope through real package import/preparation/publication/reimport', () => {
  it('round-trips an extended document through real ZIP bytes and the annotation importer', () => {
    const fixture = extendedPackage()
    const parts = partsFor(fixture.document, fixture.comments)
    const reparsed = readZipParts(writeZipParts(parts))
    const documentXml = partText(reparsed, 'word/document.xml')
    const commentsXml = partText(reparsed, 'word/comments.xml')
    const model = importWordAnnotations(documentXml, commentsXml, ['b1', 'b2'])
    expect(model.comments).toHaveLength(1)
    expect(model.comments[0].anchors).toEqual([{ blockId: 'b1', start: 0, end: 5 }])
    expect(model.comments[0].text).toBe('Bookmark note')
    expect(model.revisions).toEqual([{
      id: 'revision-7', sourceId: '7', kind: 'insert', author: 'Ada', date: null, state: 'pending',
      anchors: [{ blockId: 'b2', start: 0, end: 5 }]
    }])
  })

  it('publishes extended create and move through the same proven structured layer', () => {
    const createDocument = doc(
      `<w:p><w:bookmarkStart w:id="1" w:name="MARK"/><w:r><w:t>alpha</w:t></w:r><w:bookmarkEnd w:id="1"/></w:p>`)
    const createParts = partsFor(createDocument, EMPTY_COMMENTS)
    const createBefore = importWordAnnotations(createDocument, EMPTY_COMMENTS, ['b1'])
    const createAfter = structuredClone(createBefore)
    createAfter.comments.push({
      id: 'draft-1', sourceId: null, author: 'Ada', initials: null, date: null,
      status: 'open', text: 'Bookmark note', editableBody: true, bodyChecksum: null,
      anchors: [{ blockId: 'b1', start: 0, end: 5 }]
    })
    const createdPublication = applyWordCatalogEdits({
      parts: createParts, blockIds: ['b1'],
      beforeAnnotations: createBefore, afterAnnotations: createAfter
    })

    const moveDocument = doc(
      `<w:p><w:commentRangeStart w:id="0"/><w:r><w:t>alpha</w:t></w:r><w:commentRangeEnd w:id="0"/>` +
      `<w:r><w:commentReference w:id="0"/></w:r></w:p>` +
      `<w:p><w:bookmarkStart w:id="1" w:name="MARK"/><w:r><w:t>beta</w:t></w:r><w:bookmarkEnd w:id="1"/></w:p>`)
    const moveParts = partsFor(moveDocument, COMMENTS)
    const moveBefore = importWordAnnotations(moveDocument, COMMENTS, ['p1', 'p2'])
    expect(moveBefore.comments[0].anchors).toEqual([{ blockId: 'p1', start: 0, end: 5 }])
    const moveAfter = structuredClone(moveBefore)
    moveAfter.comments[0].anchors = [{ blockId: 'p2', start: 0, end: 4 }]
    const movedPublication = applyWordCatalogEdits({
      parts: moveParts, blockIds: ['p1', 'p2'],
      beforeAnnotations: moveBefore, afterAnnotations: moveAfter
    })

    // The standalone extended layer performs both edits on the same inputs.
    const created = addWordCommentRangeStructured(
      createDocument, ['b1'], EMPTY_COMMENTS, { startBlockIndex: 0, start: 0, endBlockIndex: 0, end: 5 },
      { author: 'Ada', date: null, text: 'Bookmark note' })
    expect(created.scope.support).toBe('extended')
    expect(partText(createdPublication.parts, 'word/document.xml')).toBe(created.documentXml)
    expect(partText(createdPublication.parts, 'word/comments.xml')).toBe(created.commentsXml)
    const moved = moveWordCommentRangeStructured(
      moveDocument, ['p1', 'p2'], '0', { startBlockIndex: 1, start: 0, endBlockIndex: 1, end: 4 })
    expect(moved.scope.support).toBe('extended')
    expect(partText(movedPublication.parts, 'word/document.xml')).toBe(moved.documentXml)
    expect(importWordAnnotations(moved.documentXml, COMMENTS, ['p1', 'p2']).comments[0].anchors)
      .toEqual([{ blockId: 'p2', start: 0, end: 4 }])
  })

  it('prepares, acknowledges and publishes a revision decision in an extended document without touching the extended bytes', () => {
    const fixture = extendedPackage()
    const parts = partsFor(fixture.document, fixture.comments)
    const blockIds = ['b1', 'b2']
    const baseline = {
      annotations: importWordAnnotations(fixture.document, fixture.comments, blockIds)
    }
    expect(baseline.annotations.comments[0].anchors).toEqual([{ blockId: 'b1', start: 0, end: 5 }])

    const sourcePackageHash = wordCatalogPartsDigest(parts)
    const modelHash = wordCatalogBaselineDigest(baseline)
    const prepared = prepareWordCatalogChange({
      documentId: 'doc-1', sequence: 1, nonce: 'scope-nonce-1', sourcePackageHash, modelHash,
      parts, blockIds, baseline,
      operation: { op: 'revision-resolve', id: 'revision-7', action: 'accept' }
    })
    expect(prepared.plan.changedParts).toEqual(['word/document.xml'])
    expect(prepared.plan.bodyChanged).toBe(true)
    expect(prepared.plan.bodyModelPreserved).toBe(false)
    expect(prepared.plan.requiresModelReprojection).toBe(true)
    expect(prepared.plan.rebindings.filter(entry => entry.change === 'changed').map(entry => entry.name))
      .toEqual(['word/document.xml'])
    expect(prepared.plan.rebindings.filter(entry => entry.change === 'unchanged').map(entry => entry.name))
      .toEqual(expect.arrayContaining(['word/comments.xml', 'word/_rels/document.xml.rels', '[Content_Types].xml']))
    expect(wordCatalogPartsDigest(prepared.parts)).toBe(prepared.plan.targetPackageHash)

    const published = partText(prepared.parts, 'word/document.xml')
    // The extended scope bytes survive a real publication untouched.
    expect(published).toContain('<w:bookmarkStart w:id="1" w:name="MARK"/>')
    expect(published).toContain('<w:bookmarkEnd w:id="1"/>')
    expect(published.match(/commentRangeStart/g)).toHaveLength(1)
    expect(published.match(/commentRangeEnd/g)).toHaveLength(1)
    expect(published).not.toContain('<w:ins')
    // The reprojected target keeps the exact comment anchors and drops the revision.
    expect(prepared.target.annotations.comments[0].anchors).toEqual([{ blockId: 'b1', start: 0, end: 5 }])
    expect(prepared.target.annotations.revisions).toEqual([])
    expect(partText(prepared.parts, 'word/comments.xml')).toBe(fixture.comments)

    const acknowledged = acknowledgeWordCatalogPreparation(prepared.plan, {
      documentId: 'doc-1', currentPackageHash: sourcePackageHash, currentModelHash: modelHash,
      acknowledgedPackageHash: prepared.plan.targetPackageHash,
      acknowledgedModelHash: prepared.plan.targetModelHash,
      sequence: 1, lastAcceptedSequence: 0
    })
    expect(acknowledged.digest).toBe(prepared.plan.digest)
    // A restart-equivalent reimport of the published bytes reproduces the target.
    expect(importWordAnnotations(published, fixture.comments, blockIds)).toEqual(prepared.target.annotations)
  })

  it('composes the extended shape with a real multi-block comment move in the same package', () => {
    const fixture = extendedPackage()
    const document = fixture.document.replace(
      '</w:body>',
      `<w:p><w:commentRangeStart w:id="1"/><w:r><w:t>one</w:t></w:r><w:commentRangeEnd w:id="1"/>` +
      `<w:r><w:commentReference w:id="1"/></w:r></w:p>` +
      `<w:p><w:r><w:t>two</w:t></w:r></w:p></w:body>`)
    const commentsXml = fixture.comments.replace('</w:comments>',
      `<w:comment w:id="1" w:author="Bea"><w:p><w:r><w:t>Second</w:t></w:r></w:p></w:comment></w:comments>`)
    const blockIds = ['b1', 'b2', 'b3', 'b4']
    const parts = partsFor(document, commentsXml)
    const before = importWordAnnotations(document, commentsXml, blockIds)
    expect(before.comments.map(comment => comment.anchors)).toEqual([
      [{ blockId: 'b1', start: 0, end: 5 }], [{ blockId: 'b3', start: 0, end: 3 }]
    ])
    const after = structuredClone(before)
    after.comments[1].anchors = [{ blockId: 'b3', start: 0, end: 3 }, { blockId: 'b4', start: 0, end: 3 }]
    const result = applyWordCatalogEdits({
      parts, blockIds, beforeAnnotations: before, afterAnnotations: after
    })
    expect(result.receipt.movedComments).toEqual([{
      id: 'comment-1', sourceId: '1',
      anchors: [{ blockId: 'b3', start: 0, end: 3 }, { blockId: 'b4', start: 0, end: 3 }]
    }])
    expect(result.receipt.touchedBlockIds).toEqual(expect.arrayContaining(['b3', 'b4']))
    const published = partText(result.parts, 'word/document.xml')
    // The extended scope anchored in the bookmark-bearing paragraph is untouched.
    expect(published).toContain('<w:bookmarkStart w:id="1" w:name="MARK"/>')
    expect(published).toContain('<w:commentRangeStart w:id="0"/><w:r><w:t xml:space="preserve">alpha</w:t></w:r>')
    expect(published).toContain('<w:ins w:id="7" w:author="Ada"><w:r><w:t>added</w:t></w:r></w:ins>')
    const reimported = importWordAnnotations(published, partText(result.parts, 'word/comments.xml'), blockIds)
    expect(reimported.comments.map(comment => comment.anchors)).toEqual([
      [{ blockId: 'b1', start: 0, end: 5 }],
      [{ blockId: 'b3', start: 0, end: 3 }, { blockId: 'b4', start: 0, end: 3 }]
    ])
    expect(reimported.revisions.map(revision => revision.kind)).toEqual(['insert'])
  })
})

// ─── Native harness fixture invariants ───

/**
 * The real-Electron harness
 * (`scripts/annotation-scope-combination-electron-smoke.mjs`) cannot be run
 * here, so its fixtures and its expected anchors are pinned against the same
 * verified adapters. The harness documents add a `w:sectPr`, which is not a
 * block and carries no `w:t`, so these block lists match exactly.
 */
describe('native harness fixture invariants', () => {
  const WRAPPED = doc(
    `<w:p><w:commentRangeStart w:id="0"/><w:r><w:t>before </w:t></w:r>` +
    `<w:ins w:id="7" w:author="Ann" w:date="2026-10-01T00:00:00Z"><w:r><w:t>INSERTED</w:t></w:r></w:ins>` +
    `<w:r><w:t> after</w:t></w:r><w:commentRangeEnd w:id="0"/>` +
    `<w:r><w:commentReference w:id="0"/></w:r></w:p>`)
  const CHAINS = doc(
    `<w:p><w:commentRangeStart w:id="0"/><w:r><w:t>alpha</w:t></w:r><w:commentRangeEnd w:id="0"/>` +
    `<w:r><w:commentReference w:id="0"/></w:r></w:p>` +
    `<w:p><w:commentRangeStart w:id="1"/><w:r><w:t>beta</w:t></w:r>` +
    `<w:ins w:id="7" w:author="Bea"><w:r><w:t>INS</w:t></w:r></w:ins>` +
    `<w:commentRangeEnd w:id="1"/><w:r><w:commentReference w:id="1"/></w:r></w:p>` +
    `<w:p><w:del w:id="8" w:author="Cid"><w:r><w:delText xml:space="preserve">GONE</w:delText></w:r></w:del>` +
    `<w:r><w:t>omega</w:t></w:r></w:p>`)
  const CHAINS_COMMENTS = comments(
    `<w:comment w:id="0" w:author="Ann"><w:p><w:r><w:t>First chain</w:t></w:r></w:p></w:comment>` +
    `<w:comment w:id="1" w:author="Bea"><w:p><w:r><w:t>Second chain</w:t></w:r></w:p></w:comment>`)
  // Exact `bookmark-scope-create` harness fixture.
  const BOOKMARKED_6 = doc(
    `<w:p><w:bookmarkStart w:id="1" w:name="TARGET"/><w:r><w:t>target text</w:t></w:r>` +
    `<w:bookmarkEnd w:id="1"/></w:p>`)

  it('wrapped insertion: accept keeps the range at 0..21 and reject shrinks it to 0..13', () => {
    const before = importWordAnnotations(WRAPPED, COMMENTS, ids(1))
    expect(before.comments[0].anchors).toEqual([{ blockId: 'block-1', start: 0, end: 21 }])
    expect(before.revisions[0].anchors).toEqual([{ blockId: 'block-1', start: 7, end: 15 }])

    const accepted = resolveWordRevision(WRAPPED, '7', 'accept')
    expect(accepted).not.toContain('<w:ins')
    expect(importWordAnnotations(accepted, COMMENTS, ids(1)).comments[0].anchors)
      .toEqual([{ blockId: 'block-1', start: 0, end: 21 }])

    const rejected = resolveWordRevision(WRAPPED, '7', 'reject')
    expect(rejected).not.toContain('INSERTED')
    expect(importWordAnnotations(rejected, COMMENTS, ids(1)).comments[0].anchors)
      .toEqual([{ blockId: 'block-1', start: 0, end: 13 }])
  })

  it('independent chains: both ranges keep their exact anchors through both decisions', () => {
    const before = importWordAnnotations(CHAINS, CHAINS_COMMENTS, ids(3))
    expect(before.comments.map(comment => comment.anchors[0].end)).toEqual([5, 7])
    const afterInsert = resolveWordRevision(CHAINS, '7', 'accept')
    const afterDelete = resolveWordRevision(afterInsert, '8', 'accept')
    expect(afterDelete).not.toContain('<w:ins')
    expect(afterDelete).not.toContain('GONE')
    const model = importWordAnnotations(afterDelete, CHAINS_COMMENTS, ids(3))
    expect(model.revisions).toEqual([])
    expect(model.comments.map(comment => [comment.sourceId, comment.anchors[0].end, comment.text]))
      .toEqual([['0', 5, 'First chain'], ['1', 7, 'Second chain']])
  })

  it('every harness operation payload passes the shared catalog-operation contract', () => {
    const operations = [
      { op: 'revision-resolve', id: 'revision-7', action: 'accept' },
      { op: 'revision-resolve', id: 'revision-8', action: 'accept' },
      { op: 'comment-create-range', id: 'comment-9', startBlockId: 'block-1', startOffset: 0,
        endBlockId: 'block-1', endOffset: 6, author: 'Ann', initials: null, date: null, text: 'New note' },
      { op: 'comment-create-range', id: 'comment-9', startBlockId: 'block-1', startOffset: 1,
        endBlockId: 'block-1', endOffset: 4, author: 'Ann', initials: null, date: null, text: 'New note' },
      { op: 'comment-move-range', id: 'comment-0', startBlockId: 'block-2', startOffset: 0,
        endBlockId: 'block-2', endOffset: 11 }
    ]
    for (const operation of operations) {
      expect(isWordCatalogOperation(operation), JSON.stringify(operation)).toBe(true)
    }
  })

  it('extended fixtures refuse the legacy plain splice and succeed through the structured layer', () => {
    // bookmark-scope-create fixture.
    const createTarget = { startBlockIndex: 0, start: 0, endBlockIndex: 0, end: 6 }
    expect(() => addWordComment(BOOKMARKED_6, EMPTY_COMMENTS, { blockIndex: 0, start: 0, end: 6 }, draft))
      .toThrow(/plain paragraph/)
    expect(addWordCommentRangeStructured(BOOKMARKED_6, ids(1), EMPTY_COMMENTS, createTarget, draft).scope.support)
      .toBe('extended')

    // bookmark-scope-move fixture.
    const moveDocument = doc(
      `<w:p><w:commentRangeStart w:id="0"/><w:r><w:t>alpha</w:t></w:r><w:commentRangeEnd w:id="0"/>` +
      `<w:r><w:commentReference w:id="0"/></w:r></w:p>` +
      `<w:p><w:bookmarkStart w:id="1" w:name="TARGET"/><w:r><w:t>target text</w:t></w:r><w:bookmarkEnd w:id="1"/></w:p>`)
    const moveTarget = { startBlockIndex: 1, start: 0, endBlockIndex: 1, end: 11 }
    expect(() => moveWordCommentRangeBlocks(moveDocument, '0', moveTarget)).toThrow(/plain paragraph/)
    expect(moveWordCommentRangeStructured(moveDocument, ids(2), '0', moveTarget).scope.support).toBe('extended')

    // revision-edge-anchor fixture: edge offsets work, an inside offset refuses.
    expect(addWordCommentRangeStructured(
      REVISED, ids(1), EMPTY_COMMENTS, { startBlockIndex: 0, start: 1, endBlockIndex: 0, end: 4 }, draft)
      .scope.support).toBe('extended')
    expect(() => addWordCommentRangeStructured(
      REVISED, ids(1), EMPTY_COMMENTS, { startBlockIndex: 0, start: 1, endBlockIndex: 0, end: 3 }, draft))
      .toThrow('Word comment scope refused: boundary falls inside the w:ins revision span (id 7)')
  })
})

// ─── Determinism and purity ───
describe('structured scope determinism and input purity', () => {
  it('is deterministic across repeated analysis, create and move calls', () => {
    const first = addWordCommentRangeStructured(
      BOOKMARKED, ids(1), EMPTY_COMMENTS, { startBlockIndex: 0, start: 1, endBlockIndex: 0, end: 4 }, draft)
    const second = addWordCommentRangeStructured(
      BOOKMARKED, ids(1), EMPTY_COMMENTS, { startBlockIndex: 0, start: 1, endBlockIndex: 0, end: 4 }, draft)
    expect(second.documentXml).toBe(first.documentXml)
    expect(second.commentsXml).toBe(first.commentsXml)
    expect(second.sourceId).toBe(first.sourceId)
    expect(analyzeWordCommentScope(BOOKMARKED, ids(1), { startBlockIndex: 0, start: 1, endBlockIndex: 0, end: 4 }))
      .toEqual(first.scope)

    const moveTarget = { startBlockIndex: 0, start: 1, endBlockIndex: 0, end: 4 }
    const moveFirst = moveWordCommentRangeStructured(ANCHORED, ids(1), '0', moveTarget)
    const moveSecond = moveWordCommentRangeStructured(ANCHORED, ids(1), '0', moveTarget)
    expect(moveSecond.documentXml).toBe(moveFirst.documentXml)
  })

  it('never mutates package parts when the bridge refuses a boundary inside a revision', () => {
    const bareDocument = doc(
      `<w:p><w:bookmarkStart w:id="1" w:name="MARK"/><w:r><w:t>al</w:t></w:r>` +
      `<w:ins w:id="7" w:author="Ada"><w:r><w:t>pha</w:t></w:r></w:ins><w:bookmarkEnd w:id="1"/></w:p>`)
    const parts = partsFor(bareDocument, EMPTY_COMMENTS)
    const snapshot = parts.map(part => ({ name: part.name, data: Buffer.from(part.data) }))
    const before = importWordAnnotations(bareDocument, EMPTY_COMMENTS, ['b1'])
    const after = structuredClone(before)
    after.comments.push({
      id: 'draft-1', sourceId: null, author: null, initials: null, date: null,
      status: 'open', text: 'Note', editableBody: true, bodyChecksum: null,
      anchors: [{ blockId: 'b1', start: 3, end: 4 }]
    })
    expect(() => applyWordCatalogEdits({
      parts, blockIds: ['b1'], beforeAnnotations: before, afterAnnotations: after
    })).toThrow(/revision/)
    parts.forEach((part, index) => {
      expect(part.name).toBe(snapshot[index].name)
      expect(part.data.equals(snapshot[index].data)).toBe(true)
    })
    // Span-edge boundaries on the same source remain supported.
    const created = addWordCommentRangeStructured(
      bareDocument, ['b1'], EMPTY_COMMENTS, { startBlockIndex: 0, start: 0, endBlockIndex: 0, end: 2 },
      { author: null, date: null, text: 'Note' })
    expect(created.scope.support).toBe('extended')
    expect(importWordAnnotations(created.documentXml, created.commentsXml, ['b1']).comments[0].anchors)
      .toEqual([{ blockId: 'b1', start: 0, end: 2 }])
  })
})
