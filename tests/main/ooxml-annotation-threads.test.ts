import { describe, expect, it } from 'vitest'
import {
  addWordCommentRange, importWordAnnotations, importWordCommentThreads, insertTrackedText,
  markTrackedDeletionRange, moveWordCommentRangeBlocks, resolveCommentsExtendedPartName,
  setWordCommentThreadDone, editWordCommentText
} from '../../src/main/ooxml/annotations'
import { applyWordCatalogEdits } from '../../src/main/ooxml/annotation-publication'
import {
  acknowledgeWordCatalogPreparation, applyWordCatalogOperation, prepareWordCatalogChange,
  reprojectWordCatalogTarget, wordCatalogBaselineDigest, wordCatalogPartsDigest
} from '../../src/main/ooxml/annotation-preparation'
import { isWordAnnotations, isWordCatalogOperation, isWordCatalogPreparationPlan, type WordAnnotations } from '../../src/shared/ooxml-annotations'
import type { OoxmlZipPart } from '../../src/main/ooxml-zip'

const W = 'http://schemas.openxmlformats.org/wordprocessingml/2006/main'
const W14 = 'http://schemas.microsoft.com/office/word/2010/wordml'
const W15 = 'http://schemas.microsoft.com/office/word/2012/wordml'
const OFFICE = 'http://schemas.openxmlformats.org/officeDocument/2006/relationships'
const RELS = 'http://schemas.openxmlformats.org/package/2006/relationships'
const TYPES = 'http://schemas.openxmlformats.org/package/2006/content-types'

const documentXml = (inner: string) =>
  `<w:document xmlns:w="${W}"><w:body>${inner}</w:body></w:document>`
const commentsXml = (inner: string) =>
  `<w:comments xmlns:w="${W}" xmlns:w14="${W14}">${inner}</w:comments>`
const extendedXml = (inner: string) =>
  `<w15:commentsEx xmlns:w15="${W15}">${inner}</w15:commentsEx>`
const ids = (count: number) => Array.from({ length: count }, (_, index) => `block-${index + 1}`)
const clone = <T>(value: T): T => structuredClone(value)

describe('modern comment text identity preservation', () => {
  it('keeps the source paragraph wrapper and thread linkage when changing its text', () => {
    const source = commentsXml('<w:comment w:id="7" w:author="Ann"><w:p w14:paraId="AABBCCDD" w14:textId="12345678"><w:r><w:rPr><w:b/></w:rPr><w:t>Before</w:t></w:r></w:p></w:comment>')
    const extended = extendedXml('<w15:commentEx w15:paraId="AABBCCDD" w15:done="0"/>')
    const changed = editWordCommentText(source, '7', 'After')
    expect(changed).toContain('<w:p w14:paraId="AABBCCDD" w14:textId="12345678">')
    expect(changed).toContain('<w:rPr><w:b/></w:rPr>')
    expect(importWordCommentThreads(changed, extended).get('7')).toEqual({ paraId: 'AABBCCDD', paraIdParent: null, done: false })
    expect(() => editWordCommentText(source, '7', 'Two\nparagraphs')).toThrow(/paragraph metadata/)
  })
})

// ─── Bounded rich comment endpoints (multi-piece runs + hardbreaks) ───

describe('rich comment endpoints', () => {
  const RICH = documentXml(
    `<w:p><w:r><w:rPr><w:b/></w:rPr><w:t>al</w:t><w:t>pha</w:t></w:r>` +
    `<w:r><w:br/></w:r><w:r><w:t>be</w:t><w:br/><w:t>ta</w:t></w:r></w:p>`)

  it('anchors a range across multi-piece runs and hardbreak runs, preserving every piece', () => {
    const result = addWordCommentRange(RICH, commentsXml(''), {
      startBlockIndex: 0, start: 2, endBlockIndex: 0, end: 6
    }, { text: 'Rich' })
    // The first run split at offset 2 keeps its bold rPr on both halves.
    expect(result.documentXml).toContain('<w:r><w:rPr><w:b/></w:rPr><w:t xml:space="preserve">al</w:t></w:r>')
    expect(result.documentXml).toContain('<w:r><w:rPr><w:b/></w:rPr><w:t xml:space="preserve">pha</w:t></w:r>')
    // Hardbreaks survive as canonical break runs.
    expect(result.documentXml.match(/<w:br\/>/g)).toHaveLength(2)
    const model = importWordAnnotations(result.documentXml, result.commentsXml, ids(1))
    expect(model.comments[0].anchors).toEqual([{ blockId: 'block-1', start: 2, end: 6 }])
    expect(model.comments[0].text).toBe('Rich')
  })

  it('moves a range across hardbreak runs and relocates the reference verbatim', () => {
    const created = addWordCommentRange(RICH, commentsXml(''), {
      startBlockIndex: 0, start: 0, endBlockIndex: 0, end: 2
    }, { text: 'Move me' })
    const moved = moveWordCommentRangeBlocks(created.documentXml, '0', {
      startBlockIndex: 0, start: 5, endBlockIndex: 0, end: 8
    })
    const model = importWordAnnotations(moved.documentXml, created.commentsXml, ids(1))
    expect(model.comments[0].anchors).toEqual([{ blockId: 'block-1', start: 5, end: 8 }])
    expect(moved.documentXml.match(/<w:br\/>/g)).toHaveLength(2)
    expect(moved.referenceOwnerBlockIndex).toBe(0)
  })

  it('still refuses endpoints that carry unmodeled content (drawings, tabs)', () => {
    const drawing = documentXml(`<w:p><w:r><w:t>a</w:t><w:drawing/></w:r></w:p>`)
    expect(() => addWordCommentRange(drawing, commentsXml(''), {
      startBlockIndex: 0, start: 0, endBlockIndex: 0, end: 1
    }, { text: 'No' })).toThrow(/plain runs/)
    const tab = documentXml(`<w:p><w:r><w:tab/><w:t>a</w:t></w:r></w:p>`)
    expect(() => addWordCommentRange(tab, commentsXml(''), {
      startBlockIndex: 0, start: 0, endBlockIndex: 0, end: 1
    }, { text: 'No' })).toThrow(/plain runs/)
  })
})

// ─── Modern comment threads: capture, preservation, done toggling ───

const THREADED_COMMENTS = commentsXml(
  `<w:comment w:id="0" w:author="Ada"><w:p w14:paraId="1A2B3C4D"><w:r><w:t>Root</w:t></w:r></w:p></w:comment>` +
  `<w:comment w:id="1" w:author="Bob"><w:p w14:paraId="5E6F7081"><w:r><w:t>Reply</w:t></w:r></w:p></w:comment>` +
  `<w:comment w:id="2" w:author="Cid"><w:p><w:r><w:t>Classic</w:t></w:r></w:p></w:comment>`)
const THREADED_EXTENDED = extendedXml(
  `<w15:commentEx w15:paraId="1A2B3C4D" w15:done="0"/>` +
  `<w15:commentEx w15:paraId="5E6F7081" w15:paraIdParent="1A2B3C4D" w15:done="0"/>`)
const THREADED_DOCUMENT = documentXml(
  `<w:p><w:commentRangeStart w:id="0"/><w:r><w:t>alpha</w:t></w:r><w:commentRangeEnd w:id="0"/>` +
  `<w:r><w:commentReference w:id="0"/></w:r></w:p>`)

describe('modern comment threads', () => {
  it('captures unambiguous threads and derives status from w15:done', () => {
    const threads = importWordCommentThreads(THREADED_COMMENTS, THREADED_EXTENDED)
    expect(threads.get('0')).toEqual({ paraId: '1A2B3C4D', paraIdParent: null, done: false })
    expect(threads.get('1')).toEqual({ paraId: '5E6F7081', paraIdParent: '1A2B3C4D', done: false })
    expect(threads.has('2')).toBe(false)
    const resolved = extendedXml(`<w15:commentEx w15:paraId="1A2B3C4D" w15:done="1"/>` +
      `<w15:commentEx w15:paraId="5E6F7081" w15:paraIdParent="1A2B3C4D"/>`)
    const model = importWordAnnotations(THREADED_DOCUMENT, THREADED_COMMENTS, ids(1), resolved)
    expect(isWordAnnotations(model)).toBe(true)
    expect(model.comments[0].status).toBe('resolved')
    expect(model.comments[0].thread).toEqual({ paraId: '1A2B3C4D', paraIdParent: null, done: true })
    expect(model.comments[2].thread).toBeNull()
  })

  it('captures nothing when the linkage is ambiguous or the part is unexpected', () => {
    const duplicate = commentsXml(
      `<w:comment w:id="0"><w:p w14:paraId="1A2B3C4D"><w:r><w:t>a</w:t></w:r></w:p></w:comment>` +
      `<w:comment w:id="1"><w:p w14:paraId="1A2B3C4D"><w:r><w:t>b</w:t></w:r></w:p></w:comment>`)
    expect(importWordCommentThreads(duplicate, THREADED_EXTENDED).size).toBe(0)
    expect(importWordCommentThreads(THREADED_COMMENTS, null).size).toBe(0)
    expect(importWordCommentThreads(THREADED_COMMENTS, '<notXml').size).toBe(0)
    expect(importWordCommentThreads(THREADED_COMMENTS, extendedXml(
      `<w15:commentEx w15:paraId="1A2B3C4D"/><w15:commentEx w15:paraId="1A2B3C4D"/>`)).size).toBe(0)
    // Without the extension payload the same document imports classic-only.
    const model = importWordAnnotations(THREADED_DOCUMENT, THREADED_COMMENTS, ids(1))
    expect(model.comments[0].thread).toBeNull()
    expect(model.comments[0].status).toBe('open')
  })

  it('toggles w15:done byte-precisely and leaves every other byte untouched', () => {
    const next = setWordCommentThreadDone(THREADED_EXTENDED, '1A2B3C4D', true)
    expect(next).toBe(extendedXml(
      `<w15:commentEx w15:paraId="1A2B3C4D" w15:done="1"/>` +
      `<w15:commentEx w15:paraId="5E6F7081" w15:paraIdParent="1A2B3C4D" w15:done="0"/>`))
    // No-op returns the identical string.
    expect(setWordCommentThreadDone(next, '1A2B3C4D', true)).toBe(next)
    // Reopen adds no attribute churn beyond the value flip.
    expect(setWordCommentThreadDone(next, '1A2B3C4D', false)).toBe(THREADED_EXTENDED)
    // Missing flag is inserted with the entry's own prefix spelling.
    expect(setWordCommentThreadDone(extendedXml(`<w15:commentEx w15:paraId="1A2B3C4D"/>`), '1A2B3C4D', true))
      .toBe(extendedXml(`<w15:commentEx w15:paraId="1A2B3C4D" w15:done="1"/>`))
  })

  it('refuses ambiguous, reply or missing thread entries rather than guessing', () => {
    expect(() => setWordCommentThreadDone(THREADED_EXTENDED, '5E6F7081', true)).toThrow(/replies/)
    expect(() => setWordCommentThreadDone(THREADED_EXTENDED, 'FFFFFFFF', true)).toThrow(/not found/)
    expect(() => setWordCommentThreadDone(extendedXml(
      `<w15:commentEx w15:paraId="1A2B3C4D"/><w15:commentEx w15:paraId="1A2B3C4D"/>`), '1A2B3C4D', true))
      .toThrow(/Ambiguous/)
    expect(() => setWordCommentThreadDone(THREADED_EXTENDED, 'bad', true)).toThrow(/Invalid/)
  })
})

// ─── Tracked insertion at provable offsets and multi-block tracked deletion ───

describe('tracked change range authoring', () => {
  const PLAIN = documentXml(
    `<w:p><w:r><w:rPr><w:i/></w:rPr><w:t>alpha</w:t></w:r></w:p>` +
    `<w:p><w:r><w:t>beta</w:t></w:r></w:p>` +
    `<w:p><w:r><w:t>gamma</w:t></w:r></w:p>`)

  it('inserts tracked text mid-paragraph, splitting runs and keeping rPr', () => {
    const next = insertTrackedText(PLAIN, 0, 2, 'XX', { sourceId: '9', author: 'Ada', date: '2026-10-09T09:00:00Z' })
    expect(next).toContain(
      `<w:t xml:space="preserve">al</w:t></w:r>` +
      `<w:ins w:id="9" w:author="Ada" w:date="2026-10-09T09:00:00Z">` +
      `<w:r><w:t xml:space="preserve">XX</w:t></w:r></w:ins>` +
      `<w:r><w:rPr><w:i/></w:rPr><w:t xml:space="preserve">pha</w:t></w:r>`)
    const model = importWordAnnotations(next, null, ids(3))
    expect(model.revisions).toHaveLength(1)
    expect(model.revisions[0]).toMatchObject({ sourceId: '9', kind: 'insert', state: 'pending' })
    expect(model.revisions[0].anchors).toEqual([{ blockId: 'block-1', start: 2, end: 4 }])
  })

  it('inserts tracked text inside a provable table-cell paragraph', () => {
    const table = documentXml(
      `<w:tbl><w:tblPr/><w:tr><w:tc><w:p><w:r><w:t>cell</w:t></w:r></w:p></w:tc></w:tr></w:tbl>`)
    const next = insertTrackedText(table, 0, 2, 'X', { sourceId: '4' })
    expect(next).toContain('<w:ins w:id="4"><w:r><w:t xml:space="preserve">X</w:t></w:r></w:ins>')
    expect(next.indexOf('<w:ins')).toBeGreaterThan(next.indexOf('<w:tc>'))
    expect(next.indexOf('<w:ins')).toBeLessThan(next.indexOf('</w:tc>'))
  })

  it('refuses tracked insertion that would split a surrogate pair', () => {
    const emoji = documentXml(`<w:p><w:r><w:t>a😀b</w:t></w:r></w:p>`)
    expect(() => insertTrackedText(emoji, 0, 2, 'X', { sourceId: '1' })).toThrow(/surrogate/)
    expect(() => insertTrackedText(emoji, 0, 3, 'X', { sourceId: '1' })).not.toThrow()
  })

  it('marks a multi-block deletion: partial boundaries, whole intermediate paragraph', () => {
    const next = markTrackedDeletionRange(PLAIN, {
      startBlockIndex: 0, start: 3, endBlockIndex: 2, end: 2
    }, { sourceId: '5', author: 'Bob' })
    expect(next).toContain(
      `<w:t xml:space="preserve">alp</w:t></w:r>` +
      `<w:del w:id="5" w:author="Bob"><w:r><w:rPr><w:i/></w:rPr><w:delText xml:space="preserve">ha</w:delText></w:r></w:del>`)
    expect(next).toContain(
      `<w:del w:id="5" w:author="Bob"><w:r><w:delText xml:space="preserve">beta</w:delText></w:r></w:del>`)
    expect(next).toContain(
      `<w:del w:id="5" w:author="Bob"><w:r><w:delText xml:space="preserve">ga</w:delText></w:r></w:del>` +
      `<w:r><w:t xml:space="preserve">mma</w:t></w:r>`)
    const model = importWordAnnotations(next, null, ids(3))
    expect(model.revisions).toHaveLength(1)
    expect(model.revisions[0].anchors).toEqual([
      { blockId: 'block-1', start: 3, end: 5 },
      { blockId: 'block-2', start: 0, end: 4 },
      { blockId: 'block-3', start: 0, end: 2 }
    ])
  })

  it('refuses multi-block deletion across a table intermediate', () => {
    const withTable = documentXml(
      `<w:p><w:r><w:t>alpha</w:t></w:r></w:p>` +
      `<w:tbl><w:tr><w:tc><w:p><w:r><w:t>cell</w:t></w:r></w:p></w:tc></w:tr></w:tbl>` +
      `<w:p><w:r><w:t>omega</w:t></w:r></w:p>`)
    expect(() => markTrackedDeletionRange(withTable, {
      startBlockIndex: 0, start: 0, endBlockIndex: 2, end: 5
    }, { sourceId: '5' })).toThrow(/non-paragraph/)
  })

  it('refuses deletion over an overlapping comment marker instead of rewriting it', () => {
    const marked = documentXml(
      `<w:p><w:r><w:t>al</w:t></w:r><w:commentRangeStart w:id="0"/><w:r><w:t>pha</w:t></w:r></w:p>`)
    expect(() => markTrackedDeletionRange(marked, {
      startBlockIndex: 0, start: 0, endBlockIndex: 0, end: 5
    }, { sourceId: '5' })).toThrow()
  })
})

// ─── comment-status through the catalog bridge and preparation ───

const OFFICE_EX = OFFICE + '/commentsExtended'

function threadedParts(): OoxmlZipPart[] {
  return [
    { name: 'word/document.xml', data: Buffer.from(THREADED_DOCUMENT) },
    { name: 'word/comments.xml', data: Buffer.from(THREADED_COMMENTS) },
    { name: 'word/commentsExtended.xml', data: Buffer.from(THREADED_EXTENDED) },
    { name: 'word/_rels/document.xml.rels', data: Buffer.from(
      `<Relationships xmlns="${RELS}">` +
      `<Relationship Id="c1" Type="${OFFICE}/comments" Target="comments.xml"/>` +
      `<Relationship Id="ce1" Type="${OFFICE_EX}" Target="commentsExtended.xml"/>` +
      `</Relationships>`) },
    { name: '[Content_Types].xml', data: Buffer.from(
      `<Types xmlns="${TYPES}">` +
      `<Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/>` +
      `</Types>`) }
  ]
}

function threadedCatalog(): WordAnnotations {
  return importWordAnnotations(THREADED_DOCUMENT, THREADED_COMMENTS, ids(1), THREADED_EXTENDED)
}

describe('comment status operations', () => {
  it('keeps an already-open classic comment byte-exact without allocating thread metadata', () => {
    const parts = threadedParts(), baseline = { annotations: threadedCatalog() }
    const result = applyWordCatalogOperation(parts, ids(1), baseline,
      { op: 'comment-status', id: 'comment-2', status: 'open' })
    expect(result.receipt.changedParts).toEqual([])
    expect(result.receipt.bootstrappedThreads).toEqual([])
    result.parts.forEach((part, index) => expect(part.data).toEqual(parts[index].data))
  })

  it.each([false, true])('bootstraps classic resolve/reopen with an existing extension part: %s', existing => {
    const parts = threadedParts().filter(part => existing || part.name !== 'word/commentsExtended.xml')
    if (!existing) {
      const relations = parts.find(part => part.name === 'word/_rels/document.xml.rels')!
      relations.data = Buffer.from(relations.data.toString().replace(
        `<Relationship Id="ce1" Type="${OFFICE_EX}" Target="commentsExtended.xml"/>`, ''))
    }
    const before = importWordAnnotations(THREADED_DOCUMENT, THREADED_COMMENTS, ids(1), existing ? THREADED_EXTENDED : null)
    const original = parts.map(part => Buffer.from(part.data))
    const baseline = { annotations: before }
    const prepared = prepareWordCatalogChange({
      documentId: 'doc-classic', sequence: 1, nonce: 'nonce-classic-status',
      sourcePackageHash: wordCatalogPartsDigest(parts), modelHash: wordCatalogBaselineDigest(baseline),
      parts, blockIds: ids(1), baseline,
      operation: { op: 'comment-status', id: 'comment-2', status: 'resolved' }
    })
    expect(isWordCatalogPreparationPlan(prepared.plan)).toBe(true)
    expect(isWordCatalogPreparationPlan({ ...prepared.plan,
      operation: { op: 'comment-status', id: 'comment-2', status: 'open' } })).toBe(false)
    expect(isWordCatalogPreparationPlan({ ...prepared.plan,
      operation: { op: 'comment-status', id: 'comment-0', status: 'resolved' } })).toBe(false)
    expect(isWordCatalogPreparationPlan({ ...prepared.plan,
      resolvedComments: [{ id: 'comment-2', sourceId: '999', status: 'resolved' }] })).toBe(false)
    const applied = applyWordCatalogOperation(parts, ids(1), { annotations: before },
      { op: 'comment-status', id: 'comment-2', status: 'resolved' })
    const target = reprojectWordCatalogTarget(applied.parts, ids(1), { annotations: before }, applied.receipt)
    const classic = target.annotations.comments.find(comment => comment.id === 'comment-2')!
    expect(classic.status).toBe('resolved')
    expect(classic.thread).toMatchObject({ paraIdParent: null, done: true })
    expect(applied.receipt.bootstrappedThreads).toHaveLength(1)
    expect(applied.receipt.bodyModelPreserved).toBe(true)
    expect(applied.parts.find(part => part.name === 'word/document.xml')!.data).toEqual(parts[0].data)
    const comments = applied.parts.find(part => part.name === 'word/comments.xml')!.data.toString()
    expect(comments).toContain('<w:t>Classic</w:t>')
    expect(comments).toContain(THREADED_COMMENTS.match(/<w:comment w:id="0"[\s\S]*?<\/w:comment>/)![0])
    parts.forEach((part, index) => expect(part.data).toEqual(original[index]))
    const reopened = applyWordCatalogOperation(applied.parts, ids(1), target,
      { op: 'comment-status', id: 'comment-2', status: 'open' })
    expect(reopened.receipt.bootstrappedThreads).toEqual([])
    expect(reopened.receipt.changedParts).toEqual([resolveCommentsExtendedPartName(applied.parts)])
    const opened = reprojectWordCatalogTarget(reopened.parts, ids(1), target, reopened.receipt)
    expect(opened.annotations.comments.find(comment => comment.id === 'comment-2')!.status).toBe('open')
  })

  it('refuses multi-paragraph classic identity allocation without mutating inputs', () => {
    const parts = threadedParts()
    const comments = parts.find(part => part.name === 'word/comments.xml')!
    comments.data = Buffer.from(THREADED_COMMENTS.replace('<w:t>Classic</w:t></w:r></w:p>',
      '<w:t>Classic</w:t></w:r></w:p><w:p><w:r><w:t>Second</w:t></w:r></w:p>'))
    const before = importWordAnnotations(THREADED_DOCUMENT, comments.data.toString(), ids(1), THREADED_EXTENDED)
    const original = parts.map(part => Buffer.from(part.data))
    expect(() => applyWordCatalogOperation(parts, ids(1), { annotations: before },
      { op: 'comment-status', id: 'comment-2', status: 'resolved' })).toThrow(/single-paragraph/)
    parts.forEach((part, index) => expect(part.data).toEqual(original[index]))
  })

  it('validates the operation shape', () => {
    expect(isWordCatalogOperation({ op: 'comment-status', id: 'comment-0', status: 'resolved' })).toBe(true)
    expect(isWordCatalogOperation({ op: 'comment-status', id: 'comment-0', status: 'closed' })).toBe(false)
    expect(isWordCatalogOperation({ op: 'comment-status', id: 'comment 0', status: 'open' })).toBe(false)
  })

  it('resolves the commentsExtended part only through the document relationship', () => {
    expect(resolveCommentsExtendedPartName(threadedParts())).toBe('word/commentsExtended.xml')
    const orphan = threadedParts().filter(part => part.name !== 'word/_rels/document.xml.rels')
    expect(resolveCommentsExtendedPartName(orphan)).toBeNull()
    const external = threadedParts().map(part => part.name === 'word/_rels/document.xml.rels'
      ? { name: part.name, data: Buffer.from(part.data.toString('utf8').replace('Target="commentsExtended.xml"', 'Target="https://evil.example/x" TargetMode="External"')) }
      : part)
    expect(() => resolveCommentsExtendedPartName(external)).toThrow(/External/)
  })

  it('applies a resolve through the bridge: only commentsExtended changes bytes', () => {
    const before = threadedCatalog()
    const after = clone(before)
    after.comments[0].status = 'resolved'
    after.comments[0].thread = { ...after.comments[0].thread!, done: true }
    const result = applyWordCatalogEdits({
      parts: threadedParts(), blockIds: ids(1), beforeAnnotations: before, afterAnnotations: after
    })
    expect(result.receipt.resolvedComments).toEqual([{ id: 'comment-0', sourceId: '0', status: 'resolved' }])
    expect(result.receipt.changedParts).toEqual(['word/commentsExtended.xml'])
    expect(result.receipt.bodyChanged).toBe(false)
    expect(result.receipt.bodyModelPreserved).toBe(true)
    expect(result.receipt.requiresModelReprojection).toBe(false)
    expect(result.receipt.touchedBlockIds).toEqual([])
    const extended = result.parts.find(part => part.name === 'word/commentsExtended.xml')!
    expect(extended.data.toString('utf8')).toContain('w15:done="1"')
    // The reimport from the candidate bytes proves the round-trip.
    const reimported = importWordAnnotations(
      THREADED_DOCUMENT, THREADED_COMMENTS, ids(1), extended.data.toString('utf8'))
    expect(reimported.comments[0].status).toBe('resolved')
    expect(reimported.comments[0].thread?.done).toBe(true)
  })

  it('reopens a resolved comment', () => {
    const before = threadedCatalog()
    before.comments[0].status = 'resolved'
    before.comments[0].thread = { ...before.comments[0].thread!, done: true }
    const resolvedExtended = setWordCommentThreadDone(THREADED_EXTENDED, '1A2B3C4D', true)
    const parts = threadedParts().map(part => part.name === 'word/commentsExtended.xml'
      ? { name: part.name, data: Buffer.from(resolvedExtended) } : part)
    const after = clone(before)
    after.comments[0].status = 'open'
    after.comments[0].thread = { ...after.comments[0].thread!, done: false }
    const result = applyWordCatalogEdits({ parts, blockIds: ids(1), beforeAnnotations: before, afterAnnotations: after })
    expect(result.receipt.resolvedComments).toEqual([{ id: 'comment-0', sourceId: '0', status: 'open' }])
    expect(result.parts.find(part => part.name === 'word/commentsExtended.xml')!.data.toString('utf8'))
      .toBe(THREADED_EXTENDED)
  })

  it('refuses status changes for classic comments and thread metadata edits', () => {
    const before = threadedCatalog()
    const classic = clone(before)
    classic.comments[2].status = 'resolved'
    expect(() => applyWordCatalogEdits({
      parts: threadedParts(), blockIds: ids(1), beforeAnnotations: before, afterAnnotations: classic
    })).toThrow(/modern-comment thread/)
    const forged = clone(before)
    forged.comments[0].thread = { ...forged.comments[0].thread!, paraId: '0000000F' }
    expect(() => applyWordCatalogEdits({
      parts: threadedParts(), blockIds: ids(1), beforeAnnotations: before, afterAnnotations: forged
    })).toThrow(/thread metadata/)
    const reply = clone(before)
    reply.comments[1].status = 'resolved'
    reply.comments[1].thread = { ...reply.comments[1].thread!, done: true }
    expect(() => applyWordCatalogEdits({
      parts: threadedParts(), blockIds: ids(1), beforeAnnotations: before, afterAnnotations: reply
    })).toThrow(/replies/)
  })

  it('verifies the baseline status against the actual extension part', () => {
    const before = threadedCatalog()
    before.comments[0].status = 'resolved'
    before.comments[0].thread = { ...before.comments[0].thread!, done: true }
    // Package still says done="0": stale baseline must refuse.
    const after = clone(before)
    after.comments[0].status = 'open'
    after.comments[0].thread = { ...after.comments[0].thread!, done: false }
    expect(() => applyWordCatalogEdits({
      parts: threadedParts(), blockIds: ids(1), beforeAnnotations: before, afterAnnotations: after
    })).toThrow(/Stale Word annotation catalog/)
  })

  it('prepares, reprojects and acknowledges a sealed comment-status plan', () => {
    const parts = threadedParts()
    const baseline = { annotations: threadedCatalog() }
    const prepared = prepareWordCatalogChange({
      documentId: 'doc-1', sequence: 7, nonce: 'nonce-thread-1',
      sourcePackageHash: wordCatalogPartsDigest(parts),
      modelHash: wordCatalogBaselineDigest(baseline),
      parts, blockIds: ids(1), baseline,
      operation: { op: 'comment-status', id: 'comment-0', status: 'resolved' }
    })
    expect(prepared.plan.resolvedComments).toEqual([{ id: 'comment-0', sourceId: '0', status: 'resolved' }])
    expect(prepared.plan.changedParts).toEqual(['word/commentsExtended.xml'])
    expect(prepared.plan.bodyModelPreserved).toBe(true)
    expect(prepared.target.annotations.comments[0].status).toBe('resolved')
    expect(prepared.target.annotations.comments[0].id).toBe('comment-0')
    const ack = acknowledgeWordCatalogPreparation(prepared.plan, {
      documentId: 'doc-1', currentPackageHash: prepared.plan.sourcePackageHash,
      currentModelHash: prepared.plan.modelHash,
      acknowledgedPackageHash: prepared.plan.targetPackageHash,
      acknowledgedModelHash: prepared.plan.targetModelHash,
      sequence: 7, lastAcceptedSequence: 6
    })
    expect(ack.digest).toBe(prepared.plan.digest)
    // Replay refuses.
    expect(() => acknowledgeWordCatalogPreparation(prepared.plan, {
      documentId: 'doc-1', currentPackageHash: prepared.plan.sourcePackageHash,
      currentModelHash: prepared.plan.modelHash,
      acknowledgedPackageHash: prepared.plan.targetPackageHash,
      acknowledgedModelHash: prepared.plan.targetModelHash,
      sequence: 7, lastAcceptedSequence: 7
    })).toThrow(/replayed/)
  })

  it('applies the bridge operation end-to-end with reprojection proof', () => {
    const parts = threadedParts()
    const baseline = { annotations: threadedCatalog() }
    const applied = applyWordCatalogOperation(parts, ids(1), baseline,
      { op: 'comment-status', id: 'comment-0', status: 'resolved' })
    expect(applied.receipt.resolvedComments).toHaveLength(1)
    const target = reprojectWordCatalogTarget(applied.parts, ids(1), baseline, applied.receipt)
    expect(target.annotations.comments[0].status).toBe('resolved')
    expect(target.annotations.comments[1].thread?.paraIdParent).toBe('1A2B3C4D')
    expect(target.annotations.comments[2].thread).toBeNull()
  })
})
