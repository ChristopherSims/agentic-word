import { describe, expect, it } from 'vitest'
import {
  addWordComment, addWordCommentRange, commentAnchorsForRange, commentRangeTargetFromAnchors,
  importWordAnnotations, moveWordCommentRange, moveWordCommentRangeBlocks
} from '../../src/main/ooxml/annotations'
import { isWordCatalogOperation } from '../../src/shared/ooxml-annotations'

const W = 'http://schemas.openxmlformats.org/wordprocessingml/2006/main'

const documentXml = (inner: string) =>
  `<w:document xmlns:w="${W}"><w:body>${inner}</w:body></w:document>`
const commentsXml = (inner: string) => `<w:comments xmlns:w="${W}">${inner}</w:comments>`
const ids = (count: number) => Array.from({ length: count }, (_, index) => `block-${index + 1}`)

const THREE = documentXml(
  `<w:p><w:r><w:t>alpha</w:t></w:r></w:p>` +
  `<w:p><w:r><w:t>beta</w:t></w:r></w:p>` +
  `<w:p><w:r><w:t>gamma</w:t></w:r></w:p>`)

describe('source-bound multi-block comment ranges', () => {
  it('anchors a multi-block create with paired markers and a reference run in the end paragraph', () => {
    const result = addWordCommentRange(THREE, commentsXml(''), {
      startBlockIndex: 0, start: 2, endBlockIndex: 2, end: 3
    }, { author: 'Ada', date: '2026-10-09T09:00:00Z', text: 'Span' })
    expect(result.sourceId).toBe('0')
    // Start marker splits the first run at its offset; run formatting survives.
    expect(result.documentXml).toContain('<w:t xml:space="preserve">al</w:t>')
    expect(result.documentXml).toContain('<w:commentRangeStart w:id="0"/>')
    // End marker and reference run land in the end paragraph, after 'gam'.
    expect(result.documentXml).toContain(
      '<w:t xml:space="preserve">gam</w:t></w:r><w:commentRangeEnd w:id="0"/>' +
      '<w:r><w:commentReference w:id="0"/></w:r><w:r><w:t xml:space="preserve">ma</w:t>')
    const model = importWordAnnotations(result.documentXml, result.commentsXml, ids(3))
    expect(model.comments).toHaveLength(1)
    expect(model.comments[0].anchors).toEqual([
      { blockId: 'block-1', start: 2, end: 5 },
      { blockId: 'block-2', start: 0, end: 4 },
      { blockId: 'block-3', start: 0, end: 3 }
    ])
    expect(model.comments[0].text).toBe('Span')
    // The exact paired markers round-trip: one start, one end, one reference.
    expect(result.documentXml.match(/commentRangeStart/g)).toHaveLength(1)
    expect(result.documentXml.match(/commentRangeEnd/g)).toHaveLength(1)
    expect(result.documentXml.match(/commentReference/g)).toHaveLength(1)
  })

  it('preserves an overlapping comment byte-for-byte when a second multi-block range is added', () => {
    const document = documentXml(
      `<w:p><w:commentRangeStart w:id="0"/><w:r><w:t>alpha</w:t></w:r><w:commentRangeEnd w:id="0"/>` +
      `<w:r><w:commentReference w:id="0"/></w:r></w:p>` +
      `<w:p><w:r><w:t>beta</w:t></w:r></w:p>`)
    const comments = commentsXml(
      `<w:comment w:id="0" w:author="Ada"><w:p><w:r><w:t>First</w:t></w:r></w:p></w:comment>`)
    const result = addWordCommentRange(document, comments, {
      startBlockIndex: 0, start: 2, endBlockIndex: 1, end: 2
    }, { text: 'Second' })
    // The existing comment's markers are re-emitted verbatim.
    expect(result.documentXml).toContain('<w:commentRangeStart w:id="0"/>')
    expect(result.documentXml).toContain('<w:commentRangeEnd w:id="0"/>')
    expect(result.documentXml).toContain('<w:commentReference w:id="0"/>')
    const model = importWordAnnotations(result.documentXml, result.commentsXml, ids(2))
    expect(model.comments.map(comment => comment.id)).toEqual(['comment-0', 'comment-1'])
    expect(model.comments[0].anchors).toEqual([{ blockId: 'block-1', start: 0, end: 5 }])
    expect(model.comments[1].anchors).toEqual([
      { blockId: 'block-1', start: 2, end: 5 }, { blockId: 'block-2', start: 0, end: 2 }
    ])
  })

  it('spans a table block as an untouched intermediate and keeps its bytes verbatim', () => {
    const table =
      `<w:tbl><w:tblPr/><w:tblGrid><w:gridCol w:w="5000"/></w:tblGrid>` +
      `<w:tr><w:tc><w:p><w:r><w:t>cell</w:t></w:r></w:p></w:tc></w:tr></w:tbl>`
    const document = documentXml(
      `<w:p><w:r><w:t>before</w:t></w:r></w:p>` + table + `<w:p><w:r><w:t>after</w:t></w:r></w:p>`)
    const result = addWordCommentRange(document, commentsXml(''), {
      startBlockIndex: 0, start: 0, endBlockIndex: 2, end: 5
    }, { text: 'Across table' })
    // The table block is spanned, never rewritten.
    expect(result.documentXml).toContain(table)
    const model = importWordAnnotations(result.documentXml, result.commentsXml, ids(3))
    expect(model.comments[0].anchors).toEqual([
      { blockId: 'block-1', start: 0, end: 6 },
      { blockId: 'block-2', start: 0, end: 4 },
      { blockId: 'block-3', start: 0, end: 5 }
    ])
    // Markers are only in the two paragraph blocks, not inside the table.
    expect(result.documentXml.indexOf('commentRangeStart')).toBeLessThan(result.documentXml.indexOf('<w:tbl>'))
    expect(result.documentXml.indexOf('commentRangeEnd')).toBeGreaterThan(result.documentXml.indexOf('</w:tbl>'))
  })

  it('preserves unknown extensions in a spanned intermediate paragraph verbatim', () => {
    const hyperlink = `<w:p><w:hyperlink><w:r><w:t>link</w:t></w:r></w:hyperlink></w:p>`
    const document = documentXml(
      `<w:p><w:r><w:t>alpha</w:t></w:r></w:p>` + hyperlink + `<w:p><w:r><w:t>gamma</w:t></w:r></w:p>`)
    const result = addWordCommentRange(document, commentsXml(''), {
      startBlockIndex: 0, start: 0, endBlockIndex: 2, end: 5
    }, { text: 'Across link' })
    // The opaque hyperlink paragraph is spanned, never rewritten.
    expect(result.documentXml).toContain(hyperlink)
    const model = importWordAnnotations(result.documentXml, result.commentsXml, ids(3))
    expect(model.comments[0].anchors).toEqual([
      { blockId: 'block-1', start: 0, end: 5 },
      { blockId: 'block-2', start: 0, end: 4 },
      { blockId: 'block-3', start: 0, end: 5 }
    ])
  })

  it('anchors a range inside a table cell paragraph where the offset is provable', () => {
    const document = documentXml(
      `<w:tbl><w:tblPr/><w:tblGrid><w:gridCol w:w="5000"/></w:tblGrid>` +
      `<w:tr><w:tc><w:p><w:r><w:t>cell</w:t></w:r></w:p></w:tc></w:tr></w:tbl>`)
    const result = addWordCommentRange(document, commentsXml(''), {
      startBlockIndex: 0, start: 1, endBlockIndex: 0, end: 3
    }, { text: 'In cell' })
    expect(result.documentXml).toContain('<w:commentRangeStart w:id="0"/>')
    expect(result.documentXml).toContain('<w:commentRangeEnd w:id="0"/>')
    const model = importWordAnnotations(result.documentXml, result.commentsXml, ids(1))
    expect(model.comments[0].anchors).toEqual([{ blockId: 'block-1', start: 1, end: 3 }])
  })

  it('starts a range inside a table cell and ends it in a later paragraph', () => {
    const table =
      `<w:tbl><w:tblPr/><w:tblGrid><w:gridCol w:w="5000"/></w:tblGrid>` +
      `<w:tr><w:tc><w:p><w:r><w:t>cell</w:t></w:r></w:p></w:tc></w:tr></w:tbl>`
    const document = documentXml(table + `<w:p><w:r><w:t>after</w:t></w:r></w:p>`)
    const result = addWordCommentRange(document, commentsXml(''), {
      startBlockIndex: 0, start: 1, endBlockIndex: 1, end: 3
    }, { text: 'Cell to after' })
    expect(result.documentXml.indexOf('commentRangeStart')).toBeGreaterThan(result.documentXml.indexOf('<w:tbl>'))
    expect(result.documentXml.indexOf('commentRangeStart')).toBeLessThan(result.documentXml.indexOf('</w:tbl>'))
    expect(result.documentXml.indexOf('commentRangeEnd')).toBeGreaterThan(result.documentXml.indexOf('</w:tbl>'))
    const model = importWordAnnotations(result.documentXml, result.commentsXml, ids(2))
    expect(model.comments[0].anchors).toEqual([
      { blockId: 'block-1', start: 1, end: 4 },
      { blockId: 'block-2', start: 0, end: 3 }
    ])
  })

  it('refuses ambiguous table boundaries and non-paragraph blocks without writing', () => {
    const twoCells = documentXml(
      `<w:tbl><w:tblPr/><w:tblGrid><w:gridCol w:w="2000"/><w:gridCol w:w="2000"/></w:tblGrid>` +
      `<w:tr><w:tc><w:p><w:r><w:t>ab</w:t></w:r></w:p></w:tc>` +
      `<w:tc><w:p><w:r><w:t>cd</w:t></w:r></w:p></w:tc></w:tr></w:tbl>`)
    // Offset 2 is the shared boundary of both cell paragraphs: ambiguous.
    expect(() => addWordCommentRange(twoCells, commentsXml(''), {
      startBlockIndex: 0, start: 0, endBlockIndex: 0, end: 2
    }, { text: 'x' })).toThrow(/exactly one paragraph/)
    const noParagraph = documentXml(`<w:bookmarkStart w:id="1" w:name="mark"/>`)
    expect(() => addWordCommentRange(noParagraph, commentsXml(''), {
      startBlockIndex: 0, start: 0, endBlockIndex: 0, end: 0
    }, { text: 'x' })).toThrow(/exactly one paragraph/)
    // Single-block wrapper still refuses inverted ranges.
    expect(() => addWordComment(THREE, commentsXml(''), { blockIndex: 0, start: 3, end: 1 }, { text: 'x' }))
      .toThrow(/Invalid Word comment range/)
  })
})

describe('multi-block range moves', () => {
  const anchored = () => documentXml(
    `<w:p><w:commentRangeStart w:id="0"/><w:r><w:t>alpha</w:t></w:r><w:commentRangeEnd w:id="0"/>` +
    `<w:r><w:commentReference w:id="0"/></w:r></w:p>` +
    `<w:p><w:r><w:t>beta</w:t></w:r></w:p>` +
    `<w:p><w:r><w:t>gamma</w:t></w:r></w:p>`)

  const STYLED_REF =
    `<w:r><w:rPr><w:b/><w:rFonts w:ascii="Arial"/><w:color w:val="FF0000"/></w:rPr>` +
    `<w:commentReference w:id="0"/></w:r>`

  /** Old range b1..b2, reference owner in a separate block b5, new range b3..b4. */
  const separated = () => documentXml(
    `<w:p><w:commentRangeStart w:id="0"/><w:r><w:t>alpha</w:t></w:r></w:p>` +
    `<w:p><w:r><w:t>beta</w:t></w:r><w:commentRangeEnd w:id="0"/></w:p>` +
    `<w:p><w:r><w:t>gamma</w:t></w:r></w:p>` +
    `<w:p><w:r><w:t>delta</w:t></w:r></w:p>` +
    `<w:p><w:r><w:t>epsilon</w:t></w:r>${STYLED_REF}</w:p>`)

  it('moves a comment across paragraphs and reimports the exact ordered anchors', () => {
    const result = moveWordCommentRangeBlocks(anchored(), '0', {
      startBlockIndex: 1, start: 1, endBlockIndex: 2, end: 4
    })
    const model = importWordAnnotations(result.documentXml,
      commentsXml('<w:comment w:id="0"><w:p><w:r><w:t>Note</w:t></w:r></w:p></w:comment>'), ids(3))
    expect(model.comments[0].anchors).toEqual([
      { blockId: 'block-2', start: 1, end: 4 },
      { blockId: 'block-3', start: 0, end: 4 }
    ])
    // Exactly one marker pair and one reference survive, reference relocated.
    expect(result.documentXml.match(/commentRangeStart/g)).toHaveLength(1)
    expect(result.documentXml.match(/commentRangeEnd/g)).toHaveLength(1)
    expect(result.documentXml.match(/commentReference/g)).toHaveLength(1)
    expect(result.documentXml).toContain('<w:commentRangeEnd w:id="0"/><w:r><w:commentReference w:id="0"/></w:r>')
  })

  it('relocates the exact styled reference run to follow the new end marker', () => {
    const result = moveWordCommentRangeBlocks(separated(), '0', {
      startBlockIndex: 2, start: 1, endBlockIndex: 3, end: 3
    })
    // The reference owner was a block that is neither an old nor a new endpoint.
    expect(result.referenceOwnerBlockIndex).toBe(4)
    expect(result.documentXml.match(/commentRangeStart/g)).toHaveLength(1)
    expect(result.documentXml.match(/commentRangeEnd/g)).toHaveLength(1)
    expect(result.documentXml.match(/commentReference/g)).toHaveLength(1)
    // The exact captured run XML (rPr + extensions) lands right after the new end marker.
    expect(result.documentXml).toContain(
      '<w:r><w:t xml:space="preserve">del</w:t></w:r><w:commentRangeEnd w:id="0"/>' + STYLED_REF +
      '<w:r><w:t xml:space="preserve">ta</w:t></w:r>')
    // Old owner paragraph is left with no reference run at all (nothing lost).
    expect(result.documentXml).toContain('<w:p><w:r><w:t>epsilon</w:t></w:r></w:p>')
    const model = importWordAnnotations(result.documentXml,
      commentsXml('<w:comment w:id="0"><w:p><w:r><w:t>Note</w:t></w:r></w:p></w:comment>'), ids(5))
    expect(model.comments[0].anchors).toEqual([
      { blockId: 'block-3', start: 1, end: 5 },
      { blockId: 'block-4', start: 0, end: 3 }
    ])
  })

  it('keeps an overlapping other comment byte-exact through a move', () => {
    const document = documentXml(
      `<w:p><w:commentRangeStart w:id="0"/><w:r><w:t>alpha</w:t></w:r><w:commentRangeEnd w:id="0"/>` +
      `<w:r><w:commentReference w:id="0"/></w:r></w:p>` +
      `<w:p><w:commentRangeStart w:id="1"/><w:r><w:t>beta</w:t></w:r><w:commentRangeEnd w:id="1"/>` +
      `<w:r><w:commentReference w:id="1"/></w:r></w:p>`)
    const result = moveWordCommentRangeBlocks(document, '0', {
      startBlockIndex: 1, start: 1, endBlockIndex: 1, end: 3
    })
    // Comment 1's markers and reference substrings are re-emitted verbatim.
    expect(result.documentXml).toContain('<w:commentRangeStart w:id="1"/>')
    expect(result.documentXml).toContain(
      '<w:commentRangeEnd w:id="1"/><w:r><w:commentReference w:id="1"/></w:r>')
    expect(result.documentXml.match(/commentRangeStart w:id="1"/g)).toHaveLength(1)
    expect(result.documentXml.match(/commentRangeEnd w:id="1"/g)).toHaveLength(1)
    expect(result.documentXml.match(/commentReference w:id="1"/g)).toHaveLength(1)
    const model = importWordAnnotations(result.documentXml,
      commentsXml(
        `<w:comment w:id="0"><w:p><w:r><w:t>A</w:t></w:r></w:p></w:comment>` +
        `<w:comment w:id="1"><w:p><w:r><w:t>B</w:t></w:r></w:p></w:comment>`), ids(2))
    expect(model.comments.find(comment => comment.sourceId === '1')!.anchors)
      .toEqual([{ blockId: 'block-2', start: 0, end: 4 }])
    expect(model.comments.find(comment => comment.sourceId === '0')!.anchors)
      .toEqual([{ blockId: 'block-2', start: 1, end: 3 }])
  })

  it('refuses ambiguous reference sets, orphan pairs and unmodeled reference owners', () => {
    const ambiguous = documentXml(
      `<w:p><w:commentRangeStart w:id="0"/><w:r><w:t>a</w:t></w:r><w:commentRangeEnd w:id="0"/></w:p>` +
      `<w:p><w:r><w:commentReference w:id="0"/></w:r></w:p>` +
      `<w:p><w:r><w:commentReference w:id="0"/></w:r></w:p>`)
    expect(() => moveWordCommentRangeBlocks(ambiguous, '0', {
      startBlockIndex: 1, start: 0, endBlockIndex: 1, end: 0
    })).toThrow(/Ambiguous Word comment references/)
    const orphan = documentXml(
      `<w:p><w:commentRangeStart w:id="0"/><w:r><w:t>a</w:t></w:r><w:commentRangeEnd w:id="0"/></w:p>` +
      `<w:p><w:r><w:t>b</w:t></w:r></w:p>`)
    expect(() => moveWordCommentRangeBlocks(orphan, '0', {
      startBlockIndex: 1, start: 0, endBlockIndex: 1, end: 1
    })).toThrow(/missing its comment reference/)
    const extra = documentXml(
      `<w:p><w:commentRangeStart w:id="0"/><w:r><w:t>a</w:t></w:r><w:commentRangeEnd w:id="0"/></w:p>` +
      `<w:p><w:r><w:commentReference w:id="0"/><w:t>leak</w:t></w:r></w:p>`)
    expect(() => moveWordCommentRangeBlocks(extra, '0', {
      startBlockIndex: 1, start: 0, endBlockIndex: 1, end: 1
    })).toThrow(/additional content/)
    const nested = documentXml(
      `<w:p><w:commentRangeStart w:id="0"/><w:r><w:t>a</w:t></w:r><w:commentRangeEnd w:id="0"/></w:p>` +
      `<w:p><w:hyperlink><w:r><w:commentReference w:id="0"/></w:r></w:hyperlink></w:p>`)
    expect(() => moveWordCommentRangeBlocks(nested, '0', {
      startBlockIndex: 1, start: 0, endBlockIndex: 1, end: 0
    })).toThrow(/not a direct paragraph child/)
    // Refusals happen before any write: the source bytes are intact.
    expect(nested).toContain('<w:hyperlink><w:r><w:commentReference w:id="0"/></w:r></w:hyperlink>')
    expect(extra).toContain('<w:r><w:commentReference w:id="0"/><w:t>leak</w:t></w:r>')
  })

  it('refuses inverted and out-of-text moves without modifying the source', () => {
    const source = anchored()
    expect(() => moveWordCommentRangeBlocks(source, '0', {
      startBlockIndex: 2, start: 0, endBlockIndex: 1, end: 2
    })).toThrow(/target block unavailable/)
    expect(() => moveWordCommentRangeBlocks(source, '0', {
      startBlockIndex: 1, start: 0, endBlockIndex: 1, end: 99
    })).toThrow(/outside the block text/)
    expect(source).toBe(anchored())
    // Single-block legacy wrapper keeps the historical error shapes.
    expect(() => moveWordCommentRange(source, '99', { blockIndex: 1, start: 0, end: 1 }))
      .toThrow(/not found|unbalanced/)
  })

  it('legacy wrapper keeps the markers-only contract; the new API relocates the reference', () => {
    const source = documentXml(
      `<w:p><w:commentRangeStart w:id="0"/><w:r><w:t>alpha</w:t></w:r><w:commentRangeEnd w:id="0"/></w:p>` +
      `<w:p><w:r><w:t>beta</w:t></w:r></w:p>` +
      `<w:p><w:r><w:t>gamma</w:t></w:r><w:r><w:commentReference w:id="0"/></w:r></w:p>`)
    const legacy = moveWordCommentRange(source, '0', { blockIndex: 1, start: 1, end: 3 })
    // Legacy: reference stays exactly where it was (b3).
    expect(legacy).toContain('<w:p><w:r><w:t>gamma</w:t></w:r><w:r><w:commentReference w:id="0"/></w:r></w:p>')
    const modern = moveWordCommentRangeBlocks(source, '0', {
      startBlockIndex: 1, start: 1, endBlockIndex: 1, end: 3
    })
    // New: reference follows the new end marker; the old owner is left clean.
    expect(modern.documentXml).toContain('<w:commentRangeEnd w:id="0"/><w:r><w:commentReference w:id="0"/></w:r>')
    expect(modern.documentXml).toContain('<w:p><w:r><w:t>gamma</w:t></w:r></w:p>')
    expect(modern.referenceOwnerBlockIndex).toBe(2)
  })
})

describe('canonical anchor range validation', () => {
  it('accepts single-block and ordered multi-block ranges', () => {
    expect(commentRangeTargetFromAnchors(THREE, ids(3), [{ blockId: 'block-1', start: 1, end: 3 }]))
      .toEqual({ startBlockIndex: 0, start: 1, endBlockIndex: 0, end: 3 })
    expect(commentRangeTargetFromAnchors(THREE, ids(3), [
      { blockId: 'block-1', start: 2, end: 5 },
      { blockId: 'block-2', start: 0, end: 4 },
      { blockId: 'block-3', start: 0, end: 3 }
    ])).toEqual({ startBlockIndex: 0, start: 2, endBlockIndex: 2, end: 3 })
  })

  it('rejects cross-story, unordered, duplicated, out-of-text and non-canonical shapes', () => {
    expect(() => commentRangeTargetFromAnchors(THREE, ids(3), [{ blockId: 'ghost', start: 0, end: 1 }]))
      .toThrow(/trusted block list/)
    expect(() => commentRangeTargetFromAnchors(THREE, ids(3), [
      { blockId: 'block-2', start: 0, end: 4 }, { blockId: 'block-1', start: 0, end: 5 }
    ])).toThrow(/exactly one anchor per block/)
    expect(() => commentRangeTargetFromAnchors(THREE, ids(3), [
      { blockId: 'block-1', start: 0, end: 2 }, { blockId: 'block-1', start: 3, end: 5 }
    ])).toThrow(/exactly one anchor per block/)
    expect(() => commentRangeTargetFromAnchors(THREE, ids(3), [{ blockId: 'block-1', start: 0, end: 99 }]))
      .toThrow(/outside the block text/)
    expect(() => commentRangeTargetFromAnchors(THREE, ids(3), [
      { blockId: 'block-1', start: 2, end: 5 }, { blockId: 'block-2', start: 1, end: 4 }
    ])).toThrow(/end anchor must begin at its block start/)
    expect(() => commentRangeTargetFromAnchors(THREE, ids(3), [
      { blockId: 'block-1', start: 2, end: 4 }, { blockId: 'block-2', start: 0, end: 4 }
    ])).toThrow(/start anchor must reach its block end/)
    expect(() => commentRangeTargetFromAnchors(THREE, ids(3), [
      { blockId: 'block-1', start: 2, end: 5 }, { blockId: 'block-2', start: 1, end: 4 },
      { blockId: 'block-3', start: 0, end: 3 }
    ])).toThrow(/intermediate anchors must cover whole blocks/)
    // A gap in the spanned blocks reimports with extra anchors: refuse it.
    expect(() => commentRangeTargetFromAnchors(THREE, ids(3), [
      { blockId: 'block-1', start: 2, end: 5 }, { blockId: 'block-3', start: 0, end: 3 }
    ])).toThrow(/cover every block in the range/)
    expect(() => commentRangeTargetFromAnchors(THREE, ids(3), []))
      .toThrow(/at least one anchor/)
    expect(() => commentRangeTargetFromAnchors(THREE, ['a', 'b'], [{ blockId: 'a', start: 0, end: 1 }]))
      .toThrow(/block identities/)
  })
})

describe('canonical range derivation', () => {
  it('derives ordered anchors covering every spanned block, including tables', () => {
    expect(commentAnchorsForRange(THREE, ids(3), {
      startBlockId: 'block-1', startOffset: 2, endBlockId: 'block-3', endOffset: 3
    })).toEqual([
      { blockId: 'block-1', start: 2, end: 5 },
      { blockId: 'block-2', start: 0, end: 4 },
      { blockId: 'block-3', start: 0, end: 3 }
    ])
    expect(commentAnchorsForRange(THREE, ids(3), {
      startBlockId: 'block-2', startOffset: 1, endBlockId: 'block-2', endOffset: 3
    })).toEqual([{ blockId: 'block-2', start: 1, end: 3 }])
  })

  it('refuses cross-story, inverted and out-of-text boundaries', () => {
    expect(() => commentAnchorsForRange(THREE, ids(3), {
      startBlockId: 'ghost', startOffset: 0, endBlockId: 'block-1', endOffset: 1
    })).toThrow(/trusted block list/)
    expect(() => commentAnchorsForRange(THREE, ids(3), {
      startBlockId: 'block-3', startOffset: 0, endBlockId: 'block-1', endOffset: 1
    })).toThrow(/inverted/)
    expect(() => commentAnchorsForRange(THREE, ids(3), {
      startBlockId: 'block-1', startOffset: 4, endBlockId: 'block-1', endOffset: 2
    })).toThrow(/inverted/)
    expect(() => commentAnchorsForRange(THREE, ids(3), {
      startBlockId: 'block-1', startOffset: 0, endBlockId: 'block-3', endOffset: 99
    })).toThrow(/outside the block text/)
  })
})

describe('multi-block operation shapes', () => {
  it('validates the new comment-create-range and comment-move-range operations', () => {
    expect(isWordCatalogOperation({
      op: 'comment-create-range', id: 'comment-9', startBlockId: 'b1', startOffset: 2,
      endBlockId: 'b3', endOffset: 3, author: 'Ada', initials: null, date: null, text: 'Span'
    })).toBe(true)
    expect(isWordCatalogOperation({
      op: 'comment-move-range', id: 'comment-0', startBlockId: 'b1', startOffset: 0, endBlockId: 'b2', endOffset: 4
    })).toBe(true)
    // Malformed shapes refuse: missing boundary, unknown key, negative offset.
    expect(isWordCatalogOperation({
      op: 'comment-create-range', id: 'x', startBlockId: 'b1', endBlockId: 'b2', author: null, initials: null, date: null, text: 't'
    })).toBe(false)
    expect(isWordCatalogOperation({
      op: 'comment-move-range', id: 'x', startBlockId: 'b1', startOffset: 0, endBlockId: 'b2', endOffset: 4, extra: 1
    })).toBe(false)
    expect(isWordCatalogOperation({
      op: 'comment-move-range', id: 'x', startBlockId: 'b1', startOffset: -1, endBlockId: 'b2', endOffset: 4
    })).toBe(false)
    expect(isWordCatalogOperation({
      op: 'comment-move-range', id: 'x', startBlockId: 'b1', startOffset: 0.5, endBlockId: 'b2', endOffset: 4
    })).toBe(false)
  })
})
