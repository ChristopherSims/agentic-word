import { describe, expect, it } from 'vitest'
import { createHash } from 'node:crypto'
import {
  addWordCommentRange, addWordCommentReply, editWordCommentBody, editWordCommentText, importWordAnnotations, importWordCommentBodies,
  importWordCommentThreads, resolveCommentsExtendedPartName, resolveCommentsPartName
} from '../../src/main/ooxml/annotations'
import {
  applyWordCatalogOperation, prepareCanonicalWordCatalogChange, reprojectWordCatalogTarget,
  wordCatalogBaselineDigest, wordCatalogPartsDigest
} from '../../src/main/ooxml/annotation-preparation'
import { applyWordCatalogEdits } from '../../src/main/ooxml/annotation-publication'
import { readZipParts, writeZipParts, type OoxmlZipPart } from '../../src/main/ooxml-zip'
import { importWordFidelity } from '../../src/main/word-fidelity'
import { isWordCatalogOperation } from '../../src/shared/ooxml-annotations'
import {
  COMMENT_BODY_INLINE_LIMIT, COMMENT_BODY_PARAGRAPH_LIMIT, WORD_COMMENT_BODY_VERSION,
  flattenWordCommentBody, isWordCommentBody, isWordCommentBodyAttributes, isPlainLosslessWordCommentBody,
  plainTextWordCommentBody,
  type WordCommentBody
} from '../../src/shared/ooxml-comment-body'

const W = 'http://schemas.openxmlformats.org/wordprocessingml/2006/main'
const W14 = 'http://schemas.microsoft.com/office/word/2010/wordml'
const W15 = 'http://schemas.microsoft.com/office/word/2012/wordml'
const OFFICE = 'http://schemas.openxmlformats.org/officeDocument/2006/relationships'
const EXTENDED_REL = 'http://schemas.microsoft.com/office/2011/relationships/commentsExtended'
const RELS = 'http://schemas.openxmlformats.org/package/2006/relationships'
const TYPES = 'http://schemas.openxmlformats.org/package/2006/content-types'

const sha256hex = (value: Buffer | string): string => createHash('sha256').update(value).digest('hex')
const ids = (count: number) => Array.from({ length: count }, (_, index) => `block-${index + 1}`)

const documentXml = (inner: string) =>
  `<w:document xmlns:w="${W}"><w:body>${inner}</w:body></w:document>`

/** One anchored paragraph so a comment range exists; the definitions carry the bodies. */
const DOCUMENT = documentXml(
  `<w:p><w:commentRangeStart w:id="0"/><w:r><w:t>Body text</w:t></w:r>` +
  `<w:commentRangeEnd w:id="0"/><w:r><w:commentReference w:id="0"/></w:r></w:p>`)

const PLAIN_BODY = `<w:comment w:id="0" w:author="Ann" w:date="2026-10-08T09:00:00Z"><w:p><w:r><w:t>First</w:t></w:r></w:p></w:comment>`

/** Every modeled piece: marks, a tab, a hard break and a captured paragraph identity. */
const RICH_BODY =
  `<w:comment w:id="1" w:author="Bea" w:initials="B"><w:p w14:paraId="1A2B3C4D" w14:textId="5E6F7081" w:rsidR="00AB12CD">` +
  `<w:r><w:rPr><w:b/><w:i/></w:rPr><w:t xml:space="preserve">bold </w:t></w:r>` +
  `<w:r><w:rPr><w:strike/><w:u w:val="single"/></w:rPr><w:t>struck</w:t></w:r>` +
  `<w:r><w:tab/><w:br/></w:r><w:r><w:rPr><w:strike/><w:u w:val="single"/></w:rPr><w:t>tail</w:t></w:r>` +
  `</w:p><w:p><w:r><w:t>second</w:t></w:r></w:p></w:comment>`

const PRESERVED_BODY =
  `<w:comment w:id="2" w:author="Cid"><w:p><w:pPr><w:pStyle w:val="CommentText"/></w:pPr>` +
  `<w:r><w:t>Styled</w:t></w:r></w:p></w:comment>`

const commentsXml = (inner: string) => `<w:comments xmlns:w="${W}" xmlns:w14="${W14}">${inner}</w:comments>`
const extendedXml = (inner: string) => `<w15:commentsEx xmlns:w15="${W15}">${inner}</w15:commentsEx>`

const BASE_COMMENTS = commentsXml(PLAIN_BODY + RICH_BODY + PRESERVED_BODY)
const BASE_EXTENDED = extendedXml('')

const richBody = (): WordCommentBody => ({
  version: WORD_COMMENT_BODY_VERSION,
  paragraphs: [
    { kind: 'paragraph', attributes: 'w14:paraId="1A2B3C4D" w14:textId="5E6F7081" w:rsidR="00AB12CD"',
      inlines: [
        { kind: 'text', text: 'bold ', bold: true, italic: true, underline: false, strike: false },
        { kind: 'text', text: 'struck', bold: false, italic: false, underline: true, strike: true },
        { kind: 'tab' },
        { kind: 'break' },
        { kind: 'text', text: 'tail', bold: false, italic: false, underline: true, strike: true }
      ] },
    { kind: 'paragraph', attributes: null,
      inlines: [{ kind: 'text', text: 'second', bold: false, italic: false, underline: false, strike: false }] }
  ]
})
const draftBody = (): WordCommentBody => ({
  ...richBody(), paragraphs: richBody().paragraphs.map(paragraph => ({ ...paragraph, attributes: null }))
})

function packageParts(comments = BASE_COMMENTS, extended = BASE_EXTENDED): OoxmlZipPart[] {
  return [
    { name: 'word/document.xml', data: Buffer.from(DOCUMENT) },
    { name: 'word/comments.xml', data: Buffer.from(comments) },
    { name: 'word/commentsExtended.xml', data: Buffer.from(extended) },
    { name: 'word/_rels/document.xml.rels', data: Buffer.from(
      `<Relationships xmlns="${RELS}">` +
      `<Relationship Id="c1" Type="${OFFICE}/comments" Target="comments.xml"/>` +
      `<Relationship Id="c2" Type="${EXTENDED_REL}" Target="commentsExtended.xml"/>` +
      `</Relationships>`) },
    { name: '[Content_Types].xml', data: Buffer.from(
      `<Types xmlns="${TYPES}">` +
      `<Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/>` +
      `<Override PartName="/word/comments.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.comments+xml"/>` +
      `<Override PartName="/word/commentsExtended.xml" ContentType="application/vnd.ms-word.commentsExtended+xml"/>` +
      `</Types>`) }
  ]
}

const BODY_IDS = ids(1)

/** The raw `<w:comment w:id="N" ...>...</w:comment>` definition substring. */
const definitionOf = (xml: string, sourceId: string): string => {
  const start = xml.indexOf(`<w:comment w:id="${sourceId}"`)
  if (start === -1) throw new Error(`comment ${sourceId} not found`)
  const end = xml.indexOf('</w:comment>', start)
  return xml.slice(start, end + '</w:comment>'.length)
}

describe('rich comment body capture', () => {
  it('captures marks, tabs, breaks and paragraph identities exactly and reimports the render', () => {
    const model = importWordAnnotations(DOCUMENT, BASE_COMMENTS, BODY_IDS)
    expect(model.comments.map(comment => comment.text)).toEqual(['First', 'bold struck\t\ntail\nsecond', ''])
    // The rich definition is flat-editable only up to the hard break, exactly
    // as the flat rewrite has always promised.
    expect(model.comments[1].editableBody).toBe(false)
    expect(model.comments[1].bodyChecksum).toMatch(/^sha256:[a-f0-9]{64}$/)
    expect(importWordCommentBodies(BASE_COMMENTS).get('1')).toEqual(richBody())
    // The captured body is lossless for the flat API, but not for the rich one.
    expect(isPlainLosslessWordCommentBody(richBody())).toBe(false)
    expect(isWordCommentBody(richBody())).toBe(true)
  })

  it('keeps the captured paragraph identity and marks after a byte-precise body edit', () => {
    // Rendering the captured model normalizes run grouping; the normalized
    // bytes capture back to the identical model and re-render byte-identically.
    const rendered = editWordCommentBody(BASE_COMMENTS, '1', richBody())
    expect(rendered).toContain('<w:p w14:paraId="1A2B3C4D" w14:textId="5E6F7081" w:rsidR="00AB12CD">')
    expect(rendered).toContain('<w:rPr><w:b/><w:i/></w:rPr><w:t xml:space="preserve">bold </w:t>')
    expect(rendered).toContain('<w:tab/><w:br/>')
    expect(importWordCommentBodies(rendered).get('1')).toEqual(richBody())
    expect(editWordCommentBody(rendered, '1', richBody())).toBe(rendered)
    expect(rendered).toContain('>First<') // comment 0 survives byte-for-byte
    expect(rendered).toContain(PRESERVED_BODY)
    const next = editWordCommentBody(BASE_COMMENTS, '1', {
      version: WORD_COMMENT_BODY_VERSION,
      paragraphs: [
        { kind: 'paragraph', attributes: null,
          inlines: [{ kind: 'text', text: 'Replaced', bold: false, italic: false, underline: true, strike: false }] },
        { kind: 'paragraph', attributes: null, inlines: [] }
      ]
    })
    expect(next).toContain('<w:p w14:paraId="1A2B3C4D" w14:textId="5E6F7081" w:rsidR="00AB12CD"><w:r><w:rPr><w:u w:val="single"/></w:rPr>')
    expect(next).toContain('<w:t xml:space="preserve">Replaced</w:t>')
    expect(next).toContain('>First<') // other definitions survive verbatim
    expect(next).toContain(PRESERVED_BODY)
    const reimported = importWordAnnotations(DOCUMENT, next, BODY_IDS)
    expect(reimported.comments[1].text).toBe('Replaced\n')
    expect(reimported.comments[1].thread).toBeNull()
    // The captured paragraph identity threads through the comment catalog.
    expect(importWordCommentBodies(next).get('1')).toEqual({
      version: WORD_COMMENT_BODY_VERSION,
      paragraphs: [{ kind: 'paragraph', attributes: richBody().paragraphs[0].attributes,
        inlines: [{ kind: 'text', text: 'Replaced', bold: false, italic: false, underline: true, strike: false }] },
      { kind: 'paragraph', attributes: null, inlines: [] }]
    })
  })

  it('preserves the comment root metadata byte-for-byte and refuses unmodeled bodies', () => {
    const next = editWordCommentBody(BASE_COMMENTS, '0', {
      version: WORD_COMMENT_BODY_VERSION,
      paragraphs: [{ kind: 'paragraph', attributes: null,
        inlines: [{ kind: 'text', text: 'Two', bold: true, italic: false, underline: false, strike: false }] }]
    })
    expect(next).toContain('<w:comment w:id="0" w:author="Ann" w:date="2026-10-08T09:00:00Z">')
    expect(next).toContain('<w:rPr><w:b/></w:rPr>')
    expect(() => editWordCommentBody(BASE_COMMENTS, '2', richBody())).toThrow(/preserved read-only/)
    expect(() => editWordCommentBody(BASE_COMMENTS, '9', richBody())).toThrow(/not found/)
    expect(() => editWordCommentBody(BASE_COMMENTS, '0', { version: 2 } as unknown as WordCommentBody))
      .toThrow(/Invalid Word comment body/)
  })

  it('refuses capture for unmodeled marks, values, attributes and elements', () => {
    const body = (inner: string) => commentsXml(`<w:comment w:id="1">${inner}</w:comment>`)
    const cases: string[] = [
      '<w:p><w:r><w:rPr><w:b w:val="maybe"/></w:rPr><w:t>x</w:t></w:r></w:p>',      // unknown on/off value
      '<w:p><w:r><w:rPr><w:u w:val="double"/></w:rPr><w:t>x</w:t></w:r></w:p>',      // unmodeled underline
      '<w:p><w:r><w:rPr><w:rFonts w:ascii="Arial"/></w:rPr><w:t>x</w:t></w:r></w:p>', // unmodeled run property
      '<w:p><w:r><w:br w:type="page"/></w:r></w:p>',                                  // explicit page break
      '<w:p><w:r><w:tab w:val="center"/></w:r></w:p>',                                // tab attributes
      '<w:p><w:r><w:t w:rsidR="00AB">x</w:t></w:r></w:p>',                            // unmodeled text attribute
      '<w:p><w:r><w:drawing/></w:r></w:p>',                                           // unmodeled element
      '<w:p><w:r w:rsidR="AB"><w:t>x</w:t></w:r></w:p>',
      '<w:p><w:r><w:rPr w:rsidRPr="AB"><w:b/></w:rPr><w:t>x</w:t></w:r></w:p>',
      '<w:p><w:r><w:rPr><w:b><w:unknown/></w:b></w:rPr><w:t>x</w:t></w:r></w:p>',
      '<w:p><w:r><w:rPr><w:b/></w:rPr><w:tab/></w:r></w:p>',
      '<w:p><w:r><w:rPr><w:i/></w:rPr><w:br/></w:r></w:p>',
      '<w:p w:unknown="1"><w:r><w:t>x</w:t></w:r></w:p>'.replace('w:unknown="1"', 'x:unknown="1"'), // undeclared prefix
      '<w:p><w:pPr/></w:p>'                                                          // paragraph properties
    ]
    for (const inner of cases) {
      expect(importWordCommentBodies(body(inner)).get('1'), inner).toBeNull()
      expect(() => editWordCommentText(body(inner), '1', 'replacement')).toThrow(/read-only|comment-body/)
    }
  })

  it('bounds paragraphs, inline pieces and text length', () => {
    const many = `<w:comment w:id="1">` +
      Array.from({ length: COMMENT_BODY_PARAGRAPH_LIMIT + 1 }, () => '<w:p><w:r><w:t>x</w:t></w:r></w:p>').join('') +
      `</w:comment>`
    expect(importWordCommentBodies(commentsXml(many)).get('1')).toBeNull()
    const inlines = `<w:comment w:id="1"><w:p>` +
      Array.from({ length: COMMENT_BODY_INLINE_LIMIT + 1 }, () => '<w:r><w:tab/></w:r>').join('') +
      `</w:p></w:comment>`
    expect(importWordCommentBodies(commentsXml(inlines)).get('1')).toBeNull()
    const huge = `<w:comment w:id="1"><w:p><w:r><w:t>${'x'.repeat(20001)}</w:t></w:r></w:p></w:comment>`
    expect(importWordCommentBodies(commentsXml(huge)).get('1')).toBeNull()
    expect(isWordCommentBodyAttributes('w:rsidR="00AB"')).toBe(true)
    expect(isWordCommentBodyAttributes('w:rsidR=00AB')).toBe(false)
    expect(isWordCommentBodyAttributes('a="<b>"')).toBe(false)
    expect(isWordCommentBodyAttributes('')).toBe(false)
  })

  it('threads a freshly allocated paragraph identity through a rich reply definition', () => {
    const comments = `<w:comments xmlns:w="${W}">` +
      `<w:comment w:id="0" w:author="Ann"><w:p w14:paraId="00000001" xmlns:w14="${W14}">` +
      `<w:r><w:t>Root</w:t></w:r></w:p></w:comment></w:comments>`
    const extended = extendedXml('<w15:commentEx w15:paraId="00000001"/>')
    const result = addWordCommentReply(comments, extended, { parentParaId: '00000001', paraId: '00000002' }, {
      author: 'Bea', text: 'Reply body',
      body: { version: WORD_COMMENT_BODY_VERSION, paragraphs: [{ kind: 'paragraph', attributes: null,
        inlines: [{ kind: 'text', text: 'Reply body', bold: true, italic: false, underline: false, strike: false }] }] }
    })
    expect(result.commentsXml).toContain('<w:p w14:paraId="00000002"><w:r><w:rPr><w:b/></w:rPr>')
    expect(result.commentsXml).toContain('xmlns:w14="http://schemas.microsoft.com/office/word/2010/wordml"')
    const threads = importWordCommentThreads(result.commentsXml, result.commentsExtendedXml)
    expect(threads.get(result.sourceId)).toEqual({ paraId: '00000002', paraIdParent: '00000001', done: false })
    expect(importWordCommentBodies(result.commentsXml).get(result.sourceId)).toEqual({
      version: WORD_COMMENT_BODY_VERSION,
      paragraphs: [{ kind: 'paragraph', attributes: 'w14:paraId="00000002"',
        inlines: [{ kind: 'text', text: 'Reply body', bold: true, italic: false, underline: false, strike: false }] }]
    })
    // A body that already carries the allocated identity renders it once; a
    // body carrying a different identity is a conflict, never a duplicate.
    const carried = addWordCommentReply(comments, extended, { parentParaId: '00000001', paraId: '00000002' }, {
      author: 'Bea', text: 'Reply body',
      body: { version: WORD_COMMENT_BODY_VERSION, paragraphs: [{ kind: 'paragraph', attributes: 'w14:paraId="00000002"',
        inlines: [{ kind: 'text', text: 'Reply body', bold: true, italic: false, underline: false, strike: false }] }] }
    })
    expect(carried.commentsXml.match(/w14:paraId="00000002"/g)).toHaveLength(1)
    expect(carried.commentsExtendedXml).toContain('<w15:commentEx w15:paraId="00000002" w15:paraIdParent="00000001"/>')
    expect(importWordCommentBodies(carried.commentsXml).get(carried.sourceId)).toEqual({
      version: WORD_COMMENT_BODY_VERSION,
      paragraphs: [{ kind: 'paragraph', attributes: 'w14:paraId="00000002"',
        inlines: [{ kind: 'text', text: 'Reply body', bold: true, italic: false, underline: false, strike: false }] }]
    })
    expect(() => addWordCommentReply(comments, extended, { parentParaId: '00000001', paraId: '00000002' }, {
      author: 'Bea', text: 'Reply body',
      body: { version: WORD_COMMENT_BODY_VERSION, paragraphs: [{ kind: 'paragraph', attributes: 'w14:paraId="00000003"',
        inlines: [{ kind: 'text', text: 'Reply body', bold: true, italic: false, underline: false, strike: false }] }] }
    })).toThrow(/disagrees with the allocated identity/)
  })

  it('authors a rich draft body through the range API and refuses a disagreeing text', () => {
    const single = documentXml(`<w:p><w:r><w:t>Body text</w:t></w:r></w:p>`)
    const draftBody: WordCommentBody = {
      version: WORD_COMMENT_BODY_VERSION,
      paragraphs: [{ kind: 'paragraph', attributes: null, inlines: [
        { kind: 'text', text: 'draft', bold: false, italic: true, underline: false, strike: false },
        { kind: 'tab' },
        { kind: 'text', text: 'body', bold: false, italic: false, underline: false, strike: true }
      ] }]
    }
    const created = addWordCommentRange(single, commentsXml(''), { startBlockIndex: 0, start: 0, endBlockIndex: 0, end: 4 }, {
      author: 'Dee', text: flattenWordCommentBody(draftBody), body: draftBody
    })
    expect(created.commentsXml).toContain('<w:rPr><w:i/></w:rPr>')
    expect(created.commentsXml).toContain('<w:tab/>')
    expect(created.commentsXml).toContain('<w:rPr><w:strike/></w:rPr>')
    expect(importWordCommentBodies(created.commentsXml).get(created.sourceId)).toEqual(draftBody)
    const model = importWordAnnotations(created.documentXml, created.commentsXml, ids(1))
    expect(model.comments[0].text).toBe('draft\tbody')
    expect(() => addWordCommentRange(single, commentsXml(''), { startBlockIndex: 0, start: 0, endBlockIndex: 0, end: 4 }, {
      text: 'disagreeing', body: draftBody
    })).toThrow(/body and text disagree/)
    expect(() => addWordCommentRange(single, commentsXml(''), { startBlockIndex: 0, start: 0, endBlockIndex: 0, end: 4 }, {
      text: 'x', body: { version: 1, paragraphs: [{ kind: 'paragraph', attributes: null, inlines: [{ kind: 'nope' }] }] } as unknown as WordCommentBody
    })).toThrow(/Invalid Word comment body/)
  })
})

describe('rich comment body operation', () => {
  it('validates the operation shape fail-closed', () => {
    expect(isWordCatalogOperation({ op: 'comment-body', id: 'comment-0', body: richBody() })).toBe(true)
    expect(isWordCatalogOperation({ op: 'comment-body', id: 'comment-0' })).toBe(false)
    expect(isWordCatalogOperation({ op: 'comment-body', id: 'comment 0', body: richBody() })).toBe(false)
    expect(isWordCatalogOperation({ op: 'comment-body', id: 'comment-0', body: richBody(), extra: 1 })).toBe(false)
    expect(isWordCatalogOperation({ op: 'comment-body', id: 'comment-0', body: { version: 1, paragraphs: [] } })).toBe(false)
    expect(isWordCatalogOperation({
      op: 'comment-create', id: 'comment-new', anchor: { blockId: 'block-1', start: 0, end: 1 },
      author: null, initials: null, date: null, text: 'mismatch', body: richBody()
    })).toBe(false)
    expect(isWordCatalogOperation({
      op: 'comment-create', id: 'comment-new', anchor: { blockId: 'block-1', start: 0, end: 1 },
      author: null, initials: null, date: null, text: flattenWordCommentBody(richBody()), body: richBody()
    })).toBe(true)
  })

  it('re-renders the definition body and reprojects the flat projection through the bridge', () => {
    const parts = packageParts()
    const baseline = { annotations: importWordAnnotations(DOCUMENT, BASE_COMMENTS, BODY_IDS) }
    const applied = applyWordCatalogOperation(parts, BODY_IDS, baseline, {
      op: 'comment-body', id: 'comment-0', body: draftBody()
    })
    expect(applied.receipt.commentBodyEdits).toEqual(['comment-0'])
    expect(applied.receipt.commentTextEdits).toEqual([])
    expect(applied.receipt.changedParts).toEqual(['word/comments.xml'])
    expect(applied.receipt.bodyModelPreserved).toBe(true)
    expect(applied.receipt.requiresModelReprojection).toBe(false)
    const published = applied.parts.find(part => part.name === 'word/comments.xml')!.data.toString('utf8')
    expect(published).toContain('<w:comment w:id="0" w:author="Ann" w:date="2026-10-08T09:00:00Z">')
    expect(published).toContain('<w:rPr><w:b/><w:i/></w:rPr>')
    expect(published).toContain('<w:strike/>')
    expect(published).toContain('<w:u w:val="single"/>')
    expect(published).toContain('<w:tab/>')
    expect(published).toContain('<w:br/>')
    // Every other definition survives byte-for-byte.
    expect(published).toContain(RICH_BODY)
    expect(published).toContain(PRESERVED_BODY)
    // The reprojected catalog carries the exact flat projection.
    const target = reprojectWordCatalogTarget(applied.parts, BODY_IDS, baseline, applied.receipt)
    expect(target.annotations.comments[0].text).toBe('bold struck\t\ntail\nsecond')
    expect(target.annotations.comments[0].editableBody).toBe(false)
    // The reprojected catalog carries the canonical rich body for every
    // captured definition, including the untouched one.
    expect(target.annotations.comments[0].body).toEqual(draftBody())
    expect(target.annotations.comments[1].text).toBe('bold struck\t\ntail\nsecond')
    expect(target.annotations.comments[1].body).toEqual(richBody())
  })

  it('refuses a body edit for a preserved-only or unknown comment', () => {
    const parts = packageParts()
    const baseline = { annotations: importWordAnnotations(DOCUMENT, BASE_COMMENTS, BODY_IDS) }
    expect(() => applyWordCatalogOperation(parts, BODY_IDS, baseline, {
      op: 'comment-body', id: 'comment-2', body: richBody()
    })).toThrow(/preserved read-only/)
    expect(() => applyWordCatalogOperation(parts, BODY_IDS, baseline, {
      op: 'comment-body', id: 'comment-9', body: richBody()
    })).toThrow(/unknown comment/)
  })

  it('refuses to flatten a captured rich body through the plain text operation', () => {
    const parts = packageParts()
    const baseline = { annotations: importWordAnnotations(DOCUMENT, BASE_COMMENTS, BODY_IDS) }
    // A hard-break body is outside the flat rewrite: the pre-existing
    // preserved-only refusal still applies.
    expect(() => applyWordCatalogOperation(parts, BODY_IDS, baseline, {
      op: 'comment-text', id: 'comment-1', text: 'flattened'
    })).toThrow(/preserved read-only/)
    // Mixed inline marks are flat-editable but not losslessly: the plain
    // rewrite would drop the second run's properties, so it refuses.
    const mixed = commentsXml(`<w:comment w:id="0" w:author="Ann"><w:p>` +
      `<w:r><w:rPr><w:b/></w:rPr><w:t>bold</w:t></w:r>` +
      `<w:r><w:rPr><w:i/></w:rPr><w:t>italic</w:t></w:r></w:p></w:comment>`)
    const mixedParts = packageParts(mixed)
    const mixedBaseline = { annotations: importWordAnnotations(DOCUMENT, mixed, BODY_IDS) }
    expect(mixedBaseline.annotations.comments[0].editableBody).toBe(true)
    expect(() => applyWordCatalogOperation(mixedParts, BODY_IDS, mixedBaseline, {
      op: 'comment-text', id: 'comment-0', text: 'flattened'
    })).toThrow(/comment-body operation/)
    // A body the flat rewrite preserves (uniform marks, no tabs/breaks) still
    // goes through the plain path unchanged.
    const plainish = applyWordCatalogOperation(parts, BODY_IDS, baseline, {
      op: 'comment-text', id: 'comment-0', text: 'Rewritten\nSecond line'
    })
    expect(plainish.receipt.commentTextEdits).toEqual(['comment-0'])
    const published = plainish.parts.find(part => part.name === 'word/comments.xml')!.data.toString('utf8')
    expect(published).toContain('<w:t xml:space="preserve">Rewritten</w:t>')
    expect(published).toContain('<w:t xml:space="preserve">Second line</w:t>')
  })

  it('creates a comment with a rich body, then edits it through the sealed canonical path', () => {
    const parts = packageParts()
    const bytes = writeZipParts(parts)
    const model = importWordFidelity(bytes)
    const bodyIdsOf = (target: Record<string, unknown>): string[] =>
      (target.content as Array<{ attrs?: { blockId?: unknown } }>).map(node => String(node.attrs?.blockId))

    const created = prepareCanonicalWordCatalogChange({
      documentId: 'doc-body', sequence: 1, nonce: 'main-nonce-body-1',
      sourceBytes: bytes, baselineModel: model,
      expectedPackageHash: sha256hex(bytes), expectedModelHash: sha256hex(JSON.stringify(model)),
      operation: {
        op: 'comment-create', id: 'comment-new', anchor: { blockId: bodyIdsOf(model)[0], start: 0, end: 4 },
        author: 'Bea', initials: null, date: null,
        text: flattenWordCommentBody(draftBody()), body: draftBody()
      }
    })
    expect(created.catalogs.annotations.comments.map(comment => comment.id)).toEqual(['comment-0', 'comment-1', 'comment-2', 'comment-new'])
    const createdComment = created.catalogs.annotations.comments.find(comment => comment.id === 'comment-new')!
    expect(createdComment.text).toBe('bold struck\t\ntail\nsecond')
    expect(createdComment.body).toEqual(draftBody())
    expect(createdComment.anchors).toEqual([{ blockId: bodyIdsOf(model)[0], start: 0, end: 4 }])
    const createdPublished = created.candidateParts.find(part => part.name === 'word/comments.xml')!.data.toString('utf8')
    expect(createdPublished).toContain('<w:tab/>')
    expect(createdPublished).toContain('<w:strike/>')

    // Second generation: replace the created body with a plain-shaped one.
    const nextBody: WordCommentBody = {
      version: WORD_COMMENT_BODY_VERSION,
      paragraphs: [{ kind: 'paragraph', attributes: null,
        inlines: [{ kind: 'text', text: 'Simpler', bold: false, italic: false, underline: false, strike: false }] }]
    }
    const edited = prepareCanonicalWordCatalogChange({
      documentId: 'doc-body', sequence: 2, nonce: 'main-nonce-body-2',
      sourceBytes: created.candidateBytes, baselineModel: created.targetModel,
      expectedPackageHash: sha256hex(created.candidateBytes),
      expectedModelHash: sha256hex(JSON.stringify(created.targetModel)),
      operation: { op: 'comment-body', id: 'comment-new', body: nextBody }
    })
    const editedComment = edited.catalogs.annotations.comments.find(comment => comment.id === 'comment-new')!
    expect(editedComment.text).toBe('Simpler')
    expect(editedComment.body).toEqual(nextBody)
    expect(editedComment.editableBody).toBe(true)
    const editedPublished = edited.candidateParts.find(part => part.name === 'word/comments.xml')!.data.toString('utf8')
    expect(definitionOf(editedPublished, '3')).toContain('<w:t xml:space="preserve">Simpler</w:t>')
    expect(definitionOf(editedPublished, '3')).not.toContain('<w:tab/>')
    expect(definitionOf(editedPublished, '3')).not.toContain('<w:strike/>')
    expect(definitionOf(editedPublished, '1')).toContain('<w:tab/>') // untouched definition keeps its rich body
    const formattingOnly = structuredClone(nextBody)
    ;(formattingOnly.paragraphs[0].inlines[0] as { bold: boolean }).bold = true
    const formatted = prepareCanonicalWordCatalogChange({
      documentId: 'doc-body', sequence: 3, nonce: 'main-nonce-body-3',
      sourceBytes: edited.candidateBytes, baselineModel: edited.targetModel,
      expectedPackageHash: sha256hex(edited.candidateBytes),
      expectedModelHash: sha256hex(JSON.stringify(edited.targetModel)),
      operation: { op: 'comment-body', id: 'comment-new', body: formattingOnly }
    })
    // Formatting-only replacement with unchanged plain text is a real
    // canonical change now: the catalog carries the captured rich body, so
    // the canonical model hash changes and the result survives exact
    // publication, reimport and restart.
    const formattedComment = formatted.catalogs.annotations.comments.find(comment => comment.id === 'comment-new')!
    expect(formattedComment.body).toEqual(formattingOnly)
    expect(formattedComment.text).toBe(editedComment.text)
    expect(formatted.catalogs.annotations).not.toEqual(edited.catalogs.annotations)
    expect(sha256hex(JSON.stringify(formatted.targetModel)))
      .not.toBe(sha256hex(JSON.stringify(edited.targetModel)))
    expect(formatted.candidateBytes.equals(edited.candidateBytes)).toBe(false)
    expect(importWordCommentBodies(formatted.candidateParts.find(part => part.name === 'word/comments.xml')!.data.toString())
      .get('3')).toEqual(formattingOnly)
    // The original source package is untouched by any of this.
    expect(parts.find(part => part.name === 'word/comments.xml')!.data.toString('utf8')).toBe(BASE_COMMENTS)
  })

  it('allocates the reply paragraph identity and refuses a reply body that carries one', () => {
    const parts = packageParts(BASE_COMMENTS, extendedXml('<w15:commentEx w15:paraId="1A2B3C4D" w15:done="0"/>'))
    const bytes = writeZipParts(parts)
    const model = importWordFidelity(bytes)
    const baseline = {
      documentId: 'doc-reply', sequence: 1, nonce: 'main-nonce-reply-1',
      sourceBytes: bytes, baselineModel: model,
      expectedPackageHash: sha256hex(bytes), expectedModelHash: sha256hex(JSON.stringify(model))
    }
    const replyBody: WordCommentBody = {
      version: WORD_COMMENT_BODY_VERSION,
      paragraphs: [{ kind: 'paragraph', attributes: null,
        inlines: [{ kind: 'text', text: 'Answer', bold: false, italic: false, underline: false, strike: false }] }]
    }
    const prepared = prepareCanonicalWordCatalogChange({
      ...baseline,
      operation: {
        op: 'comment-reply', id: 'comment-answer', parentId: 'comment-1', author: 'Bea', initials: null, date: null,
        text: flattenWordCommentBody(replyBody), body: replyBody
      }
    })
    const reply = prepared.catalogs.annotations.comments.find(comment => comment.id === 'comment-answer')!
    expect(reply.text).toBe('Answer')
    expect(reply.thread?.paraIdParent).toBe('1A2B3C4D')
    const published = prepared.candidateParts.find(part => part.name === 'word/comments.xml')!.data.toString('utf8')
    expect(definitionOf(published, '3')).toContain(`<w:p w14:paraId="${reply.thread!.paraId}">`)
    expect(importWordCommentBodies(published).get('3')).toEqual({
      version: WORD_COMMENT_BODY_VERSION,
      paragraphs: [{ kind: 'paragraph', attributes: `w14:paraId="${reply.thread!.paraId}"`,
        inlines: [{ kind: 'text', text: 'Answer', bold: false, italic: false, underline: false, strike: false }] }]
    })
    // A draft body that already carries a paragraph identity is refused: the
    // allocated identity is authoritative and duplicate attributes are never
    // emitted into a definition.
    const withIdentity: WordCommentBody = {
      version: WORD_COMMENT_BODY_VERSION,
      paragraphs: [{ kind: 'paragraph', attributes: 'w14:paraId="00000000"',
        inlines: [{ kind: 'text', text: 'Answer', bold: false, italic: false, underline: false, strike: false }] }]
    }
    expect(() => prepareCanonicalWordCatalogChange({
      ...baseline,
      operation: {
        op: 'comment-reply', id: 'comment-answer-2', parentId: 'comment-1', author: 'Bea', initials: null, date: null,
        text: flattenWordCommentBody(withIdentity), body: withIdentity
      }
    })).toThrow(/must not carry a paragraph identity/)
  })

  it('seals the body operation into the plan digest and the catalog digest', () => {
    const parts = packageParts()
    const baseline = { annotations: importWordAnnotations(DOCUMENT, BASE_COMMENTS, BODY_IDS) }
    const before = wordCatalogBaselineDigest(baseline)
    const applied = applyWordCatalogOperation(parts, BODY_IDS, baseline, {
      op: 'comment-body', id: 'comment-0', body: draftBody()
    })
    const target = reprojectWordCatalogTarget(applied.parts, BODY_IDS, baseline, applied.receipt)
    expect(wordCatalogBaselineDigest({ annotations: target.annotations })).not.toBe(before)
    expect(wordCatalogPartsDigest(applied.parts)).not.toBe(wordCatalogPartsDigest(parts))
    expect(resolveCommentsPartName(applied.parts)).toBe('word/comments.xml')
    expect(resolveCommentsExtendedPartName(applied.parts)).toBe('word/commentsExtended.xml')
    // Reimport from the real ZIP bytes proves the round trip end to end.
    const reimported = importWordFidelity(writeZipParts(applied.parts)) as {
      attrs?: { wordAnnotations?: { comments: Array<{ id: string; text: string }> } }
    }
    const comments = reimported.attrs?.wordAnnotations?.comments ?? []
    expect(comments.find(comment => comment.id === 'comment-0')?.text).toBe('bold struck\t\ntail\nsecond')
    expect(importWordCommentBodies(
      readZipParts(writeZipParts(applied.parts)).find(part => part.name === 'word/comments.xml')!.data.toString('utf8')
    ).get('0')).toEqual(draftBody())
  })

  it('preserves source-owned thread wrappers for UI-shaped edits and refuses forged or discarded metadata', () => {
    const parts = packageParts(BASE_COMMENTS, extendedXml('<w15:commentEx w15:paraId="1A2B3C4D" w15:done="0"/>'))
    const baseline = { annotations: importWordAnnotations(DOCUMENT, BASE_COMMENTS, BODY_IDS,
      parts.find(part => part.name === 'word/commentsExtended.xml')!.data.toString()) }
    const requested = draftBody()
    ;(requested.paragraphs[0].inlines[0] as { text: string }).text = 'Edited '
    const result = applyWordCatalogOperation(parts, BODY_IDS, baseline, {
      op: 'comment-body', id: 'comment-1', body: requested
    })
    const published = result.parts.find(part => part.name === 'word/comments.xml')!.data.toString()
    expect(importWordCommentBodies(published).get('1')!.paragraphs[0].attributes)
      .toBe(richBody().paragraphs[0].attributes)
    expect(importWordCommentThreads(published,
      result.parts.find(part => part.name === 'word/commentsExtended.xml')!.data.toString()).get('1')!.paraId).toBe('1A2B3C4D')
    expect(requested.paragraphs[0].attributes).toBeNull()
    const forged = richBody()
    forged.paragraphs[0].attributes = 'w14:paraId="FFFFFFFF"'
    expect(() => editWordCommentBody(BASE_COMMENTS, '1', forged)).toThrow(/source-owned/)
    expect(() => editWordCommentBody(BASE_COMMENTS, '1', {
      ...requested, paragraphs: [requested.paragraphs[0]]
    })).toThrow(/unchanged paragraph count/)
    expect(() => applyWordCatalogOperation(parts, BODY_IDS, baseline, {
      op: 'comment-create', id: 'forged-comment', anchor: { blockId: BODY_IDS[0], start: 0, end: 1 },
      author: null, initials: null, date: null, text: flattenWordCommentBody(richBody()), body: richBody()
    })).toThrow(/must not carry a paragraph identity/)
  })
})


describe('rich comment body run properties and alignment', () => {
  const STYLED_BODY =
    `<w:comment w:id="1" w:author="Bea">` +
    `<w:p><w:pPr><w:jc w:val="center"/></w:pPr>` +
    `<w:r><w:rPr><w:b/><w:color w:val="FF0000"/><w:sz w:val="24"/></w:rPr><w:t xml:space="preserve">red</w:t></w:r>` +
    `<w:r><w:rPr><w:color w:val="FF0000"/><w:sz w:val="24"/></w:rPr><w:t xml:space="preserve"> pair</w:t></w:r></w:p>` +
    `<w:p><w:r><w:t>plain</w:t></w:r></w:p></w:comment>`
  const styledBody = (): WordCommentBody => ({
    version: WORD_COMMENT_BODY_VERSION,
    paragraphs: [
      { kind: 'paragraph', attributes: null, alignment: 'center', inlines: [
        { kind: 'text', text: 'red', bold: true, italic: false, underline: false, strike: false, color: 'FF0000', fontSize: 24 },
        { kind: 'text', text: ' pair', bold: false, italic: false, underline: false, strike: false, color: 'FF0000', fontSize: 24 }
      ] },
      { kind: 'paragraph', attributes: null, inlines: [
        { kind: 'text', text: 'plain', bold: false, italic: false, underline: false, strike: false }
      ] }
    ]
  })

  it('captures color, font size and alignment exactly and re-renders byte-identically', () => {
    const comments = commentsXml(PLAIN_BODY + STYLED_BODY)
    const captured = importWordCommentBodies(comments).get('1')
    expect(captured).toEqual(styledBody())
    expect(isWordCommentBody(styledBody())).toBe(true)
    // The catalog carries the canonical body claim beside the flat projection.
    const model = importWordAnnotations(DOCUMENT, comments, BODY_IDS)
    expect(model.comments[1].text).toBe('red pair\nplain')
    expect(model.comments[1].body).toEqual(styledBody())
    expect(model.comments[0].body).toEqual(plainTextWordCommentBody('First'))
    const rendered = editWordCommentBody(comments, '1', styledBody())
    expect(rendered).toContain('<w:p><w:pPr><w:jc w:val="center"/></w:pPr>')
    expect(rendered).toContain('<w:rPr><w:b/><w:color w:val="FF0000"/><w:sz w:val="24"/></w:rPr>')
    expect(rendered).toContain('>First<') // other definitions survive byte-for-byte
    expect(importWordCommentBodies(rendered).get('1')).toEqual(styledBody())
    expect(editWordCommentBody(rendered, '1', styledBody())).toBe(rendered)
    // An explicit null property is the same canonical claim as an absent one.
    const nulled = styledBody()
    nulled.paragraphs[1].alignment = null
    ;(nulled.paragraphs[1].inlines[0] as { color?: string | null }).color = null
    expect(editWordCommentBody(rendered, '1', nulled)).toBe(rendered)
  })

  it('refuses unmodeled property shapes, values and placements', () => {
    const body = (inner: string) => commentsXml(`<w:comment w:id="1">${inner}</w:comment>`)
    const cases: string[] = [
      '<w:p><w:r><w:rPr><w:color w:val="auto"/></w:rPr><w:t>x</w:t></w:r></w:p>',                 // `auto` color
      '<w:p><w:r><w:rPr><w:color w:val="red"/></w:rPr><w:t>x</w:t></w:r></w:p>',                  // named color
      '<w:p><w:r><w:rPr><w:color/></w:rPr><w:t>x</w:t></w:r></w:p>',                              // missing value
      '<w:p><w:r><w:rPr><w:color w:val="FF0000" w:themeColor="accent1"/></w:rPr><w:t>x</w:t></w:r></w:p>', // theme color
      '<w:p><w:r><w:rPr><w:sz w:val="1"/></w:rPr><w:t>x</w:t></w:r></w:p>',                       // below the size floor
      '<w:p><w:r><w:rPr><w:sz w:val="3277"/></w:rPr><w:t>x</w:t></w:r></w:p>',                    // above the size ceiling
      '<w:p><w:r><w:rPr><w:sz w:val="big"/></w:rPr><w:t>x</w:t></w:r></w:p>',                     // non-numeric size
      '<w:p><w:r><w:rPr><w:szCs w:val="24"/></w:rPr><w:t>x</w:t></w:r></w:p>',                    // unmodeled complex-script size
      '<w:p><w:r><w:rPr><w:color w:val="FF0000"/><w:color w:val="00FF00"/></w:rPr><w:t>x</w:t></w:r></w:p>', // duplicate property
      '<w:p><w:r><w:rPr><w:color w:val="FF0000"/></w:rPr><w:tab/></w:r></w:p>',                   // color on a tab run
      '<w:p><w:pPr><w:jc w:val="start"/></w:pPr><w:r><w:t>x</w:t></w:r></w:p>',                   // unmodeled alignment
      '<w:p><w:pPr><w:jc w:val="center"/><w:spacing w:after="0"/></w:pPr><w:r><w:t>x</w:t></w:r></w:p>', // extra pPr child
      '<w:p><w:pPr w:rsidR="00AB"><w:jc w:val="center"/></w:pPr><w:r><w:t>x</w:t></w:r></w:p>',   // pPr attributes
      '<w:p><w:r><w:t>x</w:t></w:r><w:pPr><w:jc w:val="center"/></w:pPr></w:p>',                  // pPr after runs
      '<w:p><w:pPr><w:jc w:val="center" x:foo="1"/></w:pPr><w:r><w:t>x</w:t></w:r></w:p>'         // undeclared jc attribute prefix
    ]
    for (const inner of cases) {
      expect(importWordCommentBodies(body(inner)).get('1'), inner).toBeNull()
      // Orphan definition on an anchor-free document: the catalog body claim is absent.
      expect(importWordAnnotations(documentXml(''), body(inner), []).comments[0].body, inner).toBeNull()
    }
  })

  it('keeps aligned or property-mixed bodies off the flat rewrite path', () => {
    const aligned = commentsXml(`<w:comment w:id="1"><w:p><w:pPr><w:jc w:val="right"/></w:pPr><w:r><w:t>x</w:t></w:r></w:p></w:comment>`)
    expect(isPlainLosslessWordCommentBody(importWordCommentBodies(aligned).get('1')!)).toBe(false)
    expect(() => editWordCommentText(aligned, '1', 'y')).toThrow(/read-only|comment-body/)
    const mixedColor = commentsXml(`<w:comment w:id="1"><w:p>` +
      `<w:r><w:rPr><w:color w:val="FF0000"/></w:rPr><w:t>a</w:t></w:r>` +
      `<w:r><w:rPr><w:color w:val="0000FF"/></w:rPr><w:t>b</w:t></w:r></w:p></w:comment>`)
    expect(isPlainLosslessWordCommentBody(importWordCommentBodies(mixedColor).get('1')!)).toBe(false)
    expect(() => editWordCommentText(mixedColor, '1', 'y')).toThrow(/comment-body operation/)
    // A uniform property set survives the flat rewrite exactly (raw rPr reuse).
    const uniform = commentsXml(`<w:comment w:id="1"><w:p>` +
      `<w:r><w:rPr><w:color w:val="FF0000"/><w:sz w:val="24"/></w:rPr><w:t>a</w:t></w:r></w:p></w:comment>`)
    const rewritten = editWordCommentText(uniform, '1', 'rewritten')
    expect(rewritten).toContain('<w:color w:val="FF0000"/><w:sz w:val="24"/>')
    const reimported = importWordAnnotations(documentXml(''), rewritten, [])
    expect(reimported.comments[0].text).toBe('rewritten')
    expect(reimported.comments[0].body).toEqual({
      version: WORD_COMMENT_BODY_VERSION,
      paragraphs: [{ kind: 'paragraph', attributes: null, inlines: [
        { kind: 'text', text: 'rewritten', bold: false, italic: false, underline: false, strike: false,
          color: 'FF0000', fontSize: 24 }
      ] }]
    })
  })

  it('publishes a formatting-only property edit as a real canonical catalog change', () => {
    const styled = commentsXml(PLAIN_BODY + STYLED_BODY)
    const parts = packageParts(styled)
    const baseline = { annotations: importWordAnnotations(DOCUMENT, styled, BODY_IDS) }
    const recolored = styledBody()
    ;(recolored.paragraphs[0].inlines[0] as { color: string }).color = '00FF00'
    const applied = applyWordCatalogOperation(parts, BODY_IDS, baseline, {
      op: 'comment-body', id: 'comment-1', body: recolored
    })
    expect(applied.receipt.commentBodyEdits).toEqual(['comment-1'])
    const target = reprojectWordCatalogTarget(applied.parts, BODY_IDS, baseline, applied.receipt)
    expect(target.annotations.comments[1].text).toBe(baseline.annotations.comments[1].text)
    expect(target.annotations.comments[1].body).toEqual(recolored)
    // The canonical baseline digest changes even though the plain text does not.
    expect(wordCatalogBaselineDigest({ annotations: target.annotations }))
      .not.toBe(wordCatalogBaselineDigest(baseline))
    const published = applied.parts.find(part => part.name === 'word/comments.xml')!.data.toString('utf8')
    expect(published).toContain('<w:color w:val="00FF00"/>')
    expect(importWordCommentBodies(published).get('1')).toEqual(recolored)
  })

  it('refuses canonical body drift outside the rich body operation and forged baseline claims', () => {
    const styled = commentsXml(PLAIN_BODY + STYLED_BODY)
    const parts = packageParts(styled)
    const before = importWordAnnotations(DOCUMENT, styled, BODY_IDS)
    // Drifted claim, unchanged text, no body edit authority: refuses.
    const drifted = structuredClone(before)
    ;(drifted.comments[1].body as WordCommentBody).paragraphs[0].alignment = 'left'
    expect(() => applyWordCatalogEdits({
      parts, blockIds: BODY_IDS, beforeAnnotations: before, afterAnnotations: drifted
    })).toThrow(/comment-body operation/)
    // A baseline whose body claim does not match the verified bytes is stale.
    const forged = structuredClone(before)
    forged.comments[1].body = null
    expect(() => applyWordCatalogEdits({
      parts, blockIds: BODY_IDS, beforeAnnotations: forged, afterAnnotations: structuredClone(forged)
    })).toThrow(/Stale Word annotation catalog/)
  })
})
