import { describe, expect, it } from 'vitest'
import {
  proveWordNestedInsertionHistories, proveWordNestedRevisionHistories,
  resolveWordNestedInsertionRevision, wordNestedInsertionHistoryRevisions, wordNestedInsertionPlan
} from '../../src/main/ooxml/revision-history'
import { importWordAnnotations, resolveWordRevision } from '../../src/main/ooxml/annotations'
import { isWordAnnotations } from '../../src/shared/ooxml-annotations'

const W = 'http://schemas.openxmlformats.org/wordprocessingml/2006/main'
const WS = 'http://purl.oclc.org/ooxml/wordprocessingml/main'

/** Transitional or Strict document body with the given inner XML. */
const documentXml = (inner: string, strict = false, prefix = 'w') =>
  `<${prefix}:document xmlns:${prefix}="${strict ? WS : W}"><${prefix}:body>${inner}</${prefix}:body></${prefix}:document>`

const ids = (count: number) => Array.from({ length: count }, (_, index) => `block-${index + 1}`)
const commentsXml = (inner: string) => `<w:comments xmlns:w="${W}">${inner}</w:comments>`
const emptyModel = { version: 1, comments: [], revisions: [] }

/** Insertion of "new " by Ada whose deletion of "gone" by Bob is still pending. */
const INS_OPEN = '<w:ins w:id="1" w:author="Ada" w:date="2026-10-08T10:00:00Z">'
const INS_CLOSE = '</w:ins>'
const DEL_RAW = '<w:del w:id="2" w:author="Bob" w:date="2026-10-08T10:05:00Z">' +
  '<w:r><w:rPr><w:i/></w:rPr><w:delText xml:space="preserve">gone</w:delText></w:r></w:del>'
const nested = () => documentXml(
  '<w:p><w:r><w:t xml:space="preserve">keep </w:t></w:r>' + INS_OPEN +
  '<w:r><w:t>new </w:t></w:r>' + DEL_RAW + INS_CLOSE +
  '<w:r><w:t xml:space="preserve"> tail</w:t></w:r></w:p>')

describe('nested insert-then-delete histories', () => {
  it('proves the history, its plan and its catalog records with exact anchors', () => {
    const source = nested()
    expect(proveWordNestedInsertionHistories(source, ids(1))).toEqual([{
      insertion: { sourceId: '1', author: 'Ada', date: '2026-10-08T10:00:00Z',
        anchor: { blockId: 'block-1', start: 5, end: 9 } },
      actions: ['accept'],
      deletions: [{ sourceId: '2', author: 'Bob', date: '2026-10-08T10:05:00Z',
        anchor: { blockId: 'block-1', start: 9, end: 13 } }]
    }])
    const plan = wordNestedInsertionPlan(source)
    expect([...plan.insertionActions]).toEqual([['1', ['accept']]])
    expect([...plan.nestedMarkerIds]).toEqual(['2'])
    const revisions = wordNestedInsertionHistoryRevisions(source, ids(1))
    expect(revisions).toEqual([
      { id: 'revision-1', sourceId: '1', kind: 'insert', author: 'Ada', date: '2026-10-08T10:00:00Z',
        state: 'pending', anchors: [{ blockId: 'block-1', start: 5, end: 9 }], resolvableActions: ['accept'] },
      { id: 'revision-2', sourceId: '2', kind: 'delete', author: 'Bob', date: '2026-10-08T10:05:00Z',
        state: 'pending', anchors: [{ blockId: 'block-1', start: 9, end: 13 }] }
    ])
    expect(isWordAnnotations({ version: 1, comments: [], revisions })).toBe(true)
    expect(() => wordNestedInsertionHistoryRevisions(source, ids(2))).toThrow(/block identities/)
    expect(() => proveWordNestedInsertionHistories(source, ids(2))).toThrow(/block identities/)
  })

  it('accepts the insertion by dropping only its own tags, keeping the deletion pending', () => {
    const source = nested()
    const accepted = resolveWordNestedInsertionRevision(source, '1', 'accept')
    // Byte precision: nothing but the two insertion tags changed.
    expect(accepted).toBe(source.replace(INS_OPEN, '').replace(INS_CLOSE, ''))
    // The pending deletion is re-imported as a plain run-level deletion.
    expect(importWordAnnotations(accepted, null, ids(1)).revisions).toEqual([
      { id: 'revision-2', sourceId: '2', kind: 'delete', author: 'Bob', date: '2026-10-08T10:05:00Z',
        state: 'pending', anchors: [{ blockId: 'block-1', start: 9, end: 13 }] }
    ])
    expect(proveWordNestedInsertionHistories(accepted, ids(1))).toEqual([])
    expect(wordNestedInsertionPlan(accepted).insertionActions.size).toBe(0)
  })

  it('accepts a nested deletion by removing only that deletion', () => {
    const source = nested()
    const accepted = resolveWordNestedInsertionRevision(source, '2', 'accept')
    expect(accepted).toBe(source.replace(DEL_RAW, ''))
    // The insertion keeps its visible text and loses the accept-only restriction.
    const model = importWordAnnotations(accepted, null, ids(1))
    expect(model.revisions).toEqual([
      { id: 'revision-1', sourceId: '1', kind: 'insert', author: 'Ada', date: '2026-10-08T10:00:00Z',
        state: 'pending', anchors: [{ blockId: 'block-1', start: 5, end: 9 }] }
    ])
    expect(model.revisions[0].readOnly).toBeUndefined()
    expect(model.revisions[0].resolvableActions).toBeUndefined()
  })

  it('rejects a nested deletion by restoring its runs inside the insertion', () => {
    const source = nested()
    const rejected = resolveWordNestedInsertionRevision(source, '2', 'reject')
    expect(rejected).toBe(source.replace(DEL_RAW,
      '<w:r><w:rPr><w:i/></w:rPr><w:t xml:space="preserve">gone</w:t></w:r>'))
    expect(rejected).toContain(INS_OPEN + '<w:r><w:t>new </w:t></w:r>' +
      '<w:r><w:rPr><w:i/></w:rPr><w:t xml:space="preserve">gone</w:t></w:r>' + INS_CLOSE)
    expect(rejected).not.toContain('delText')
    // The restored text is visible inserted text: the insertion anchor covers it.
    const model = importWordAnnotations(rejected, null, ids(1))
    expect(model.revisions).toEqual([
      { id: 'revision-1', sourceId: '1', kind: 'insert', author: 'Ada', date: '2026-10-08T10:00:00Z',
        state: 'pending', anchors: [{ blockId: 'block-1', start: 5, end: 13 }] }
    ])
  })

  it('refuses rejecting an insertion that still carries pending deletions', () => {
    const source = nested()
    expect(() => resolveWordNestedInsertionRevision(source, '1', 'reject')).toThrow(/read-only/)
    expect(wordNestedInsertionPlan(source).insertionActions.get('1')).toEqual(['accept'])
    expect(source).toBe(nested())
  })

  it('resolves the two decisions in either order to the same bytes', () => {
    const source = nested()
    // Deletion first, then the (now plain) insertion through the existing adapter.
    const deletionFirst = resolveWordRevision(
      resolveWordNestedInsertionRevision(source, '2', 'reject'), '1', 'accept')
    // Insertion first (my history path), then the top-level deletion through the adapter.
    const insertionFirst = resolveWordRevision(
      resolveWordNestedInsertionRevision(source, '1', 'accept'), '2', 'reject')
    expect(deletionFirst).toBe(insertionFirst)
    expect(deletionFirst).toContain('<w:t>new </w:t>')
    expect(deletionFirst).toContain('<w:t xml:space="preserve">gone</w:t>')
    expect(deletionFirst).not.toContain('w:ins')
    expect(deletionFirst).not.toContain('w:del')
    expect(importWordAnnotations(deletionFirst, null, ids(1))).toEqual(emptyModel)
  })

  it('accepts both decisions to a document without the deleted content', () => {
    const source = nested()
    const both = resolveWordRevision(
      resolveWordNestedInsertionRevision(source, '2', 'accept'), '1', 'accept')
    expect(both).toBe(documentXml(
      '<w:p><w:r><w:t xml:space="preserve">keep </w:t></w:r><w:r><w:t>new </w:t></w:r>' +
      '<w:r><w:t xml:space="preserve"> tail</w:t></w:r></w:p>'))
    expect(importWordAnnotations(both, null, ids(1))).toEqual(emptyModel)
  })

  it('proves several deletions inside one insertion in document order', () => {
    const source = documentXml('<w:p><w:ins w:id="1" w:author="Ada">' +
      '<w:r><w:t>a</w:t></w:r><w:del w:id="2"><w:r><w:delText>b</w:delText></w:r></w:del>' +
      '<w:r><w:t>c</w:t></w:r><w:del w:id="3"><w:r><w:delText>d</w:delText></w:r></w:del></w:ins></w:p>')
    const histories = proveWordNestedInsertionHistories(source, ids(1))
    expect(histories).toHaveLength(1)
    expect(histories[0].deletions.map(deletion =>
      [deletion.sourceId, deletion.anchor.start, deletion.anchor.end])).toEqual([['2', 1, 2], ['3', 2, 3]])
    expect([...wordNestedInsertionPlan(source).nestedMarkerIds]).toEqual(['2', '3'])
    const accepted = resolveWordNestedInsertionRevision(source, '1', 'accept')
    expect(accepted).toBe(source.replace('<w:ins w:id="1" w:author="Ada">', '').replace('</w:ins>', ''))
    expect(importWordAnnotations(accepted, null, ids(1)).revisions.map(revision =>
      [revision.sourceId, revision.kind])).toEqual([['2', 'delete'], ['3', 'delete']])
  })

  it('keeps the insertion restricted while any nested deletion remains pending', () => {
    const source = documentXml('<w:p><w:ins w:id="1" w:author="Ada">' +
      '<w:del w:id="2"><w:r><w:delText>b</w:delText></w:r></w:del>' +
      '<w:del w:id="3"><w:r><w:delText>d</w:delText></w:r></w:del></w:ins></w:p>')
    const afterFirst = resolveWordNestedInsertionRevision(source, '2', 'accept')
    expect(wordNestedInsertionPlan(afterFirst).insertionActions.get('1')).toEqual(['accept'])
    expect(() => resolveWordNestedInsertionRevision(afterFirst, '1', 'reject')).toThrow(/read-only/)
    const afterBoth = resolveWordNestedInsertionRevision(afterFirst, '3', 'accept')
    expect(wordNestedInsertionPlan(afterBoth).insertionActions.size).toBe(0)
    // The emptied insertion is a plain marker now: the generic path owns it.
    expect(importWordAnnotations(afterBoth, null, ids(1)).revisions).toEqual([
      { id: 'revision-1', sourceId: '1', kind: 'insert', author: 'Ada', date: null, state: 'pending',
        anchors: [{ blockId: 'block-1', start: 0, end: 0 }] }
    ])
    expect(resolveWordRevision(afterBoth, '1', 'reject')).not.toContain('w:ins')
  })

  it('proves a history hosted by a table cell paragraph with the table block identity', () => {
    const source = documentXml('<w:tbl><w:tr><w:tc><w:p><w:r><w:t>X</w:t></w:r>' +
      '<w:ins w:id="1" w:author="Ada"><w:del w:id="2"><w:r><w:delText>Y</w:delText></w:r></w:del></w:ins>' +
      '</w:p></w:tc></w:tr></w:tbl>')
    expect(proveWordNestedInsertionHistories(source, ids(1))).toEqual([{
      insertion: { sourceId: '1', author: 'Ada', date: null, anchor: { blockId: 'block-1', start: 1, end: 1 } },
      actions: ['accept'],
      deletions: [{ sourceId: '2', author: null, date: null, anchor: { blockId: 'block-1', start: 1, end: 2 } }]
    }])
    expect(resolveWordNestedInsertionRevision(source, '2', 'accept'))
      .toContain('<w:ins w:id="1" w:author="Ada"></w:ins>')
  })

  it('resolves a Strict-namespace history with the document prefix', () => {
    const source = documentXml('<q:p><q:ins q:id="1" q:author="Ada">' +
      '<q:del q:id="2"><q:r><q:delText xml:space="preserve">gone</q:delText></q:r></q:del></q:ins></q:p>', true, 'q')
    expect(proveWordNestedInsertionHistories(source, ids(1))).toMatchObject([
      { insertion: { sourceId: '1' }, deletions: [{ sourceId: '2' }] }
    ])
    expect(resolveWordNestedInsertionRevision(source, '2', 'reject'))
      .toContain('<q:t xml:space="preserve">gone</q:t>')
    expect(resolveWordNestedInsertionRevision(source, '1', 'accept')).toBe(
      '<q:document xmlns:q="' + WS + '"><q:body><q:p><q:del q:id="2">' +
      '<q:r><q:delText xml:space="preserve">gone</q:delText></q:r></q:del></q:p></q:body></q:document>')
  })

  it('refuses foreign-namespace lookalikes and spoofed identities', () => {
    const spoofed = documentXml('<w:p xmlns:x="urn:example:x"><x:ins x:id="1" x:author="Ada">' +
      '<x:del x:id="2"><x:r><x:delText>gone</x:delText></x:r></x:del></x:ins></w:p>')
    expect(proveWordNestedInsertionHistories(spoofed, ids(1))).toEqual([])
    expect([...wordNestedInsertionPlan(spoofed).nestedMarkerIds]).toEqual([])
    expect(() => resolveWordNestedInsertionRevision(spoofed, '1', 'accept')).toThrow(/not proven/)
    const unbound = documentXml('<w:p xmlns:x="urn:example:x"><w:ins x:id="1" w:author="Ada">' +
      '<w:del x:id="2"><w:r><w:delText>gone</w:delText></w:r></w:del></w:ins></w:p>')
    expect(proveWordNestedInsertionHistories(unbound, ids(1))).toEqual([])
    const mixed = documentXml('<w:p><w:ins w:id="1" w:author="Ada">' +
      '<x:hyperlink xmlns:x="urn:example:x"/><w:del w:id="2"><w:r><w:delText>gone</w:delText></w:r></w:del>' +
      '</w:ins></w:p>')
    expect(proveWordNestedInsertionHistories(mixed, ids(1))).toEqual([])
    const foreignRoot = '<x:document xmlns:x="urn:example:x"><x:body><x:p/></x:body></x:document>'
    expect(() => wordNestedInsertionPlan(foreignRoot)).toThrow(/document root|namespace/)
  })

  it('refuses duplicated, missing or invalid identities and metadata', () => {
    const duplicatedDeletion = documentXml(
      '<w:p><w:ins w:id="1" w:author="Ada"><w:del w:id="2"><w:r><w:delText>gone</w:delText></w:r></w:del></w:ins></w:p>' +
      '<w:p><w:del w:id="2" w:author="Ada"><w:r><w:delText>other</w:delText></w:r></w:del></w:p>')
    expect(proveWordNestedInsertionHistories(duplicatedDeletion, ids(2))).toEqual([])
    const duplicatedInsertion = documentXml(
      '<w:p><w:ins w:id="1" w:author="Ada"><w:del w:id="2"><w:r><w:delText>gone</w:delText></w:r></w:del></w:ins></w:p>' +
      '<w:p><w:ins w:id="1" w:author="Ada"><w:r><w:t>x</w:t></w:r></w:ins></w:p>')
    expect(proveWordNestedInsertionHistories(duplicatedInsertion, ids(2))).toEqual([])
    const cases = [
      '<w:p><w:ins w:id="abc"><w:del w:id="2"><w:r><w:delText>g</w:delText></w:r></w:del></w:ins></w:p>',
      '<w:p><w:ins w:author="Ada"><w:del w:id="2"><w:r><w:delText>g</w:delText></w:r></w:del></w:ins></w:p>',
      '<w:p><w:ins w:id="1" w:author=""><w:del w:id="2"><w:r><w:delText>g</w:delText></w:r></w:del></w:ins></w:p>',
      '<w:p><w:ins w:id="1" w:date="not-a-date"><w:del w:id="2"><w:r><w:delText>g</w:delText></w:r></w:del></w:ins></w:p>',
      '<w:p><w:ins w:id="1"><w:del w:id="1"><w:r><w:delText>g</w:delText></w:r></w:del></w:ins></w:p>',
      '<w:p><w:ins w:id="1"><w:del w:id="2" w:author=""><w:r><w:delText>g</w:delText></w:r></w:del></w:ins></w:p>'
    ]
    for (const body of cases) {
      const source = documentXml(body)
      expect(proveWordNestedInsertionHistories(source, ids(1))).toEqual([])
      expect(() => resolveWordNestedInsertionRevision(source, '1', 'accept')).toThrow(/not proven/)
    }
  })

  it('refuses histories nested deeper than the proven depth bound', () => {
    // Nine markers deep (one past MAX_WORD_NESTED_REVISION_DEPTH): unproven.
    let open = '', close = ''
    for (let index = 1; index <= 9; index++) {
      const tag = index % 2 === 1 ? 'w:ins' : 'w:del'
      open += '<' + tag + ' w:id="' + index + '" w:author="Ada">'
      close = '</' + tag + '>' + close
    }
    const textTag = '<w:r><w:delText>x</w:delText></w:r>'
    const deep = documentXml('<w:p>' + open + textTag + close + '</w:p>')
    expect(proveWordNestedRevisionHistories(deep, ids(1))).toEqual([])
    expect(proveWordNestedInsertionHistories(deep, ids(1))).toEqual([])
    expect(() => resolveWordNestedInsertionRevision(deep, '5', 'accept')).toThrow(/not proven/)
    // Exactly at the bound (eight markers), the same shape is proven.
    let open8 = '', close8 = ''
    for (let index = 1; index <= 8; index++) {
      const tag = index % 2 === 1 ? 'w:ins' : 'w:del'
      open8 += '<' + tag + ' w:id="' + index + '" w:author="Ada">'
      close8 = '</' + tag + '>' + close8
    }
    const atBound = documentXml('<w:p>' + open8 + textTag + close8 + '</w:p>')
    expect(proveWordNestedRevisionHistories(atBound, ids(1))).toHaveLength(1)
  })

  it('proves empty nested markers but never claims an empty root alone', () => {
    // An empty nested marker is schema-valid and stays independently
    // decidable: decisions that empty a marker can never strand its tree.
    const emptyLeaf = documentXml('<w:p><w:del w:id="1" w:author="Ada"><w:r><w:delText>a</w:delText></w:r>' +
      '<w:ins w:id="2"/></w:del></w:p>')
    const trees = proveWordNestedRevisionHistories(emptyLeaf, ids(1))
    expect(trees).toHaveLength(1)
    expect([trees[0].sourceId, trees[0].actions]).toEqual(['1', ['reject']])
    expect(trees[0].children[0]).toMatchObject({ sourceId: '2', kind: 'insert',
      anchor: { blockId: 'block-1', start: 0, end: 0 }, children: [] })
    expect(trees[0].children[0].actions).toBeUndefined()
    // A nested empty marker whose parent is empty too still proves.
    const chain = documentXml('<w:p><w:ins w:id="1" w:author="Ada"><w:ins w:id="2"/></w:ins></w:p>')
    expect(proveWordNestedRevisionHistories(chain, ids(1))).toMatchObject([
      { sourceId: '1', children: [{ sourceId: '2', children: [] }] }
    ])
    // A marker without any nested marker is plain and adapter-owned, empty or not.
    const plainEmpty = documentXml('<w:p><w:ins w:id="1" w:author="Ada"/></w:p>')
    expect(proveWordNestedRevisionHistories(plainEmpty, ids(1))).toEqual([])
    expect(wordNestedInsertionPlan(plainEmpty).rootMarkerIds.size).toBe(0)
    expect(importWordAnnotations(plainEmpty, null, ids(1)).revisions).toEqual([
      { id: 'revision-1', sourceId: '1', kind: 'insert', author: 'Ada', date: null,
        state: 'pending', anchors: [{ blockId: 'block-1', start: 0, end: 0 }] }
    ])
  })

  it('refuses non-plain content anywhere in the history', () => {
    const cases = [
      // `w:t` inside the nested deletion (the adapter refuses that run content).
      '<w:ins w:id="1" w:author="Ada"><w:del w:id="2"><w:r><w:t>gone</w:t></w:r></w:del></w:ins>',
      // Hyperlink inside the nested deletion.
      '<w:ins w:id="1" w:author="Ada"><w:del w:id="2"><w:hyperlink>' +
        '<w:r><w:delText>gone</w:delText></w:r></w:hyperlink></w:del></w:ins>',
      // Tab inside a nested deletion run.
      '<w:ins w:id="1" w:author="Ada"><w:del w:id="2"><w:r><w:tab/><w:delText>gone</w:delText></w:r></w:del></w:ins>',
      // Revision record inside the nested deletion's run properties.
      '<w:ins w:id="1" w:author="Ada"><w:del w:id="2"><w:r><w:rPr>' +
        '<w:rPrChange w:id="9"><w:rPr/></w:rPrChange></w:rPr><w:delText>gone</w:delText></w:r></w:del></w:ins>',
      // Bookmark and drawing inside the insertion.
      '<w:ins w:id="1" w:author="Ada"><w:bookmarkStart w:id="0" w:name="b"/>' +
        '<w:del w:id="2"><w:r><w:delText>g</w:delText></w:r></w:del></w:ins>',
      '<w:ins w:id="1" w:author="Ada"><w:r><w:drawing/></w:r>' +
        '<w:del w:id="2"><w:r><w:delText>g</w:delText></w:r></w:del></w:ins>'
    ]
    for (const body of cases) {
      const source = documentXml(`<w:p>${body}</w:p>`)
      expect(proveWordNestedInsertionHistories(source, ids(1))).toEqual([])
      expect(() => resolveWordNestedInsertionRevision(source, '2', 'accept')).toThrow(/not proven/)
    }
  })

  it('refuses insertions outside a body or cell paragraph', () => {
    const hyperlinked = documentXml('<w:p><w:hyperlink r:id="rId1"><w:ins w:id="1" w:author="Ada">' +
      '<w:del w:id="2"><w:r><w:delText>g</w:delText></w:r></w:del></w:ins></w:hyperlink></w:p>')
    expect(proveWordNestedInsertionHistories(hyperlinked, ids(1))).toEqual([])
    const structured = documentXml('<w:sdt><w:sdtContent><w:p><w:ins w:id="1" w:author="Ada">' +
      '<w:del w:id="2"><w:r><w:delText>g</w:delText></w:r></w:del></w:ins></w:p></w:sdtContent></w:sdt>')
    expect(proveWordNestedInsertionHistories(structured, ids(1))).toEqual([])
    const propertyHosted = documentXml('<w:p><w:pPr><w:rPr><w:ins w:id="1" w:author="Ada">' +
      '<w:del w:id="2"><w:r><w:delText>g</w:delText></w:r></w:del></w:ins></w:rPr></w:pPr></w:p>')
    expect(proveWordNestedInsertionHistories(propertyHosted, ids(1))).toEqual([])
    const blockLevel = documentXml('<w:ins w:id="1" w:author="Ada"><w:p/></w:ins>')
    expect(proveWordNestedInsertionHistories(blockLevel, ids(1))).toEqual([])
  })

  it('classifies the insertion exactly as the adapter classifies the same marker alone', () => {
    // The adapter cannot scan a nested marker yet, but its classification of
    // the same insertion without the nested deletion proves the anchors,
    // metadata and kind this module reports are the adapter's own.
    const source = nested()
    const adapter = importWordAnnotations(source.replace(DEL_RAW, ''), null, ids(1)).revisions
    expect(adapter).toEqual([
      { id: 'revision-1', sourceId: '1', kind: 'insert', author: 'Ada', date: '2026-10-08T10:00:00Z',
        state: 'pending', anchors: [{ blockId: 'block-1', start: 5, end: 9 }] }
    ])
    expect(wordNestedInsertionHistoryRevisions(source, ids(1))[0]).toEqual({
      ...adapter[0], resolvableActions: ['accept']
    })
  })

  it('never claims plain insertions or deletions and refuses unknown identities', () => {    const plain = documentXml('<w:p><w:ins w:id="1" w:author="Ada"><w:r><w:t>x</w:t></w:r></w:ins>' +
      '<w:del w:id="2" w:author="Ada"><w:r><w:delText>y</w:delText></w:r></w:del></w:p>')
    expect(proveWordNestedInsertionHistories(plain, ids(1))).toEqual([])
    expect(wordNestedInsertionPlan(plain).insertionActions.size).toBe(0)
    expect(wordNestedInsertionPlan(plain).nestedMarkerIds.size).toBe(0)
    expect(wordNestedInsertionHistoryRevisions(plain, ids(1))).toEqual([])
    expect(() => resolveWordNestedInsertionRevision(plain, '1', 'accept')).toThrow(/not proven/)
    const source = nested()
    expect(() => resolveWordNestedInsertionRevision(source, '99', 'accept')).toThrow(/not proven/)
    expect(() => resolveWordNestedInsertionRevision(source, 'abc', 'accept'))
      .toThrow(/Invalid Word revision identity/)
    expect(() => resolveWordNestedInsertionRevision(source, '1', 'merge' as 'accept'))
      .toThrow(/Invalid Word revision action/)
    const structural = documentXml('<w:p><w:pPr><w:rPr><w:ins w:id="1"/></w:rPr></w:pPr></w:p>')
    expect(() => resolveWordNestedInsertionRevision(structural, '1', 'accept')).toThrow(/not proven/)
  })

  it('keeps every unrelated byte and every other history intact', () => {
    const first = '<w:p><w:r><w:t>one</w:t></w:r><w:ins w:id="1" w:author="Ada">' +
      '<w:del w:id="2"><w:r><w:delText>gone</w:delText></w:r></w:del></w:ins></w:p>'
    const second = '<w:p><w:bookmarkStart w:id="0" w:name="keep"/><w:commentRangeStart w:id="7"/>' +
      '<w:ins w:id="3" w:author="Bob"><w:del w:id="4" w:author="Bob">' +
      '<w:r><w:delText>gone2</w:delText></w:r></w:del></w:ins>' +
      '<w:commentRangeEnd w:id="7"/><w:r><w:commentReference w:id="7"/></w:r>' +
      '<w:bookmarkEnd w:id="0"/></w:p>'
    const source = documentXml(first + second + '<w:sectPr/>')
    expect(proveWordNestedInsertionHistories(source, ids(2)).map(history =>
      [history.insertion.sourceId, history.deletions[0].sourceId])).toEqual([['1', '2'], ['3', '4']])
    const marker = '<w:del w:id="4" w:author="Bob"><w:r><w:delText>gone2</w:delText></w:r></w:del>'
    const rejected = resolveWordNestedInsertionRevision(source, '4', 'reject')
    expect(rejected).toBe(source.replace(marker, '<w:r><w:t>gone2</w:t></w:r>'))
    expect(rejected).toContain('<w:bookmarkStart w:id="0" w:name="keep"/>')
    expect(rejected).toContain('<w:commentRangeStart w:id="7"/>')
    expect(rejected).toContain('<w:sectPr/>')
    // The decided history is no longer a nested one; the other stays proven.
    expect(proveWordNestedInsertionHistories(rejected, ids(2)).map(history =>
      [history.insertion.sourceId, history.deletions[0].sourceId])).toEqual([['1', '2']])
    // Once no nesting is left, the adapter re-imports every untouched identity:
    // the first paragraph's pending deletion, the second paragraph's restored
    // text (its own deletion was rejected above), its comment range and its
    // bookmark. The plain insertions unwrap through the generic run-level path.
    const noNesting = resolveWordRevision(
      resolveWordNestedInsertionRevision(rejected, '1', 'accept'), '3', 'accept')
    const comments = commentsXml('<w:comment w:id="7" w:author="Ada">' +
      '<w:p><w:r><w:t>note</w:t></w:r></w:p></w:comment>')
    const model = importWordAnnotations(noNesting, comments, ids(2))
    expect(model.revisions.map(revision => [revision.sourceId, revision.kind])).toEqual([['2', 'delete']])
    expect(model.comments[0].anchors).toEqual([{ blockId: 'block-2', start: 0, end: 5 }])
    expect(noNesting).toContain('<w:bookmarkStart w:id="0" w:name="keep"/>')
  })
})

describe('reversed and deeper nested revision histories', () => {
  const DEL_OPEN = '<w:del w:id="1" w:author="Ada" w:date="2026-10-08T10:00:00Z">'
  const REVERSE_INS = '<w:ins w:id="2" w:author="Bob" w:date="2026-10-08T10:05:00Z">' +
    '<w:r><w:delText xml:space="preserve">new</w:delText></w:r></w:ins>'
  /** Deletion of "old " by Ada with Bob's insertion of "new" pending inside it. */
  const reversed = () => documentXml(
    '<w:p><w:r><w:t xml:space="preserve">keep </w:t></w:r>' + DEL_OPEN +
    '<w:r><w:delText xml:space="preserve">old </w:delText></w:r>' + REVERSE_INS + '</w:del>' +
    '<w:r><w:t xml:space="preserve"> tail</w:t></w:r></w:p>')

  it('proves the reversed nesting (insertion inside deletion) with exact anchors', () => {
    const source = reversed()
    expect(proveWordNestedRevisionHistories(source, ids(1))).toEqual([{
      sourceId: '1', kind: 'delete', author: 'Ada', date: '2026-10-08T10:00:00Z',
      anchor: { blockId: 'block-1', start: 5, end: 12 }, actions: ['reject'],
      children: [{ sourceId: '2', kind: 'insert', author: 'Bob', date: '2026-10-08T10:05:00Z',
        anchor: { blockId: 'block-1', start: 5, end: 8 }, children: [] }]
    }])
    // The classic view only reports insert-then-delete histories.
    expect(proveWordNestedInsertionHistories(source, ids(1))).toEqual([])
    const plan = wordNestedInsertionPlan(source)
    expect([...plan.insertionActions]).toEqual([['1', ['reject']]])
    expect([...plan.nestedMarkerIds]).toEqual(['2'])
    expect([...plan.rootMarkerIds]).toEqual(['1'])
    const revisions = wordNestedInsertionHistoryRevisions(source, ids(1))
    expect(revisions).toEqual([
      { id: 'revision-1', sourceId: '1', kind: 'delete', author: 'Ada', date: '2026-10-08T10:00:00Z',
        state: 'pending', anchors: [{ blockId: 'block-1', start: 5, end: 12 }], resolvableActions: ['reject'] },
      { id: 'revision-2', sourceId: '2', kind: 'insert', author: 'Bob', date: '2026-10-08T10:05:00Z',
        state: 'pending', anchors: [{ blockId: 'block-1', start: 5, end: 8 }] }
    ])
    expect(isWordAnnotations({ version: 1, comments: [], revisions })).toBe(true)
  })

  it('accepts the nested insertion verbatim, keeping the deleted context', () => {
    const source = reversed()
    const accepted = resolveWordNestedInsertionRevision(source, '2', 'accept')
    expect(accepted).toBe(source
      .replace('<w:ins w:id="2" w:author="Bob" w:date="2026-10-08T10:05:00Z">', '')
      .replace('</w:ins>', ''))
    // The text stays deleted: no w:delText became w:t.
    expect(accepted).toContain('<w:delText xml:space="preserve">new</w:delText>')
    // What remains is a plain deletion the adapter owns.
    expect(proveWordNestedRevisionHistories(accepted, ids(1))).toEqual([])
    const model = importWordAnnotations(accepted, null, ids(1))
    expect(model.revisions.map(revision => [revision.sourceId, revision.kind])).toEqual([['1', 'delete']])
    expect(model.revisions[0].resolvableActions).toBeUndefined()
  })

  it('rejects the nested insertion by removing exactly its own range', () => {
    const source = reversed()
    expect(resolveWordNestedInsertionRevision(source, '2', 'reject')).toBe(source.replace(REVERSE_INS, ''))
  })

  it('refuses accepting the deletion while its nested insertion is pending', () => {
    const source = reversed()
    expect(() => resolveWordNestedInsertionRevision(source, '1', 'accept')).toThrow(/read-only/)
    expect(wordNestedInsertionPlan(source).insertionActions.get('1')).toEqual(['reject'])
    // Once the child is decided, both directions resolve again through the adapter.
    const childDecided = resolveWordNestedInsertionRevision(source, '2', 'reject')
    expect(wordNestedInsertionPlan(childDecided).insertionActions.size).toBe(0)
    const accepted = resolveWordRevision(childDecided, '1', 'accept')
    expect(accepted).not.toContain('w:del')
    expect(importWordAnnotations(accepted, null, ids(1))).toEqual(emptyModel)
  })

  it('rejects the deletion, restoring visibility of its own and its child text', () => {
    const source = reversed()
    const rejected = resolveWordNestedInsertionRevision(source, '1', 'reject')
    expect(rejected).toBe(documentXml(
      '<w:p><w:r><w:t xml:space="preserve">keep </w:t></w:r>' +
      '<w:r><w:t xml:space="preserve">old </w:t></w:r>' +
      '<w:ins w:id="2" w:author="Bob" w:date="2026-10-08T10:05:00Z">' +
      '<w:r><w:t xml:space="preserve">new</w:t></w:r></w:ins>' +
      '<w:r><w:t xml:space="preserve"> tail</w:t></w:r></w:p>'))
    expect(rejected).not.toContain('delText')
    // The surviving insertion is a plain visible one at its restored offset.
    expect(proveWordNestedRevisionHistories(rejected, ids(1))).toEqual([])
    expect(importWordAnnotations(rejected, null, ids(1)).revisions).toEqual([
      { id: 'revision-2', sourceId: '2', kind: 'insert', author: 'Bob', date: '2026-10-08T10:05:00Z',
        state: 'pending', anchors: [{ blockId: 'block-1', start: 9, end: 12 }] }
    ])
  })

  it('proves same-kind nesting and refuses only the destructive ancestor direction', () => {
    const insInIns = documentXml('<w:p><w:ins w:id="1" w:author="Ada"><w:r><w:t>a</w:t></w:r>' +
      '<w:ins w:id="2" w:author="Bob"><w:r><w:t>b</w:t></w:r></w:ins></w:ins></w:p>')
    expect(proveWordNestedRevisionHistories(insInIns, ids(1))).toEqual([{
      sourceId: '1', kind: 'insert', author: 'Ada', date: null,
      anchor: { blockId: 'block-1', start: 0, end: 2 }, actions: ['accept'],
      children: [{ sourceId: '2', kind: 'insert', author: 'Bob', date: null,
        anchor: { blockId: 'block-1', start: 1, end: 2 }, children: [] }]
    }])
    // The nested insertion is a leaf: both directions resolve.
    expect(resolveWordNestedInsertionRevision(insInIns, '2', 'reject')).toBe(documentXml(
      '<w:p><w:ins w:id="1" w:author="Ada"><w:r><w:t>a</w:t></w:r></w:ins></w:p>'))
    expect(importWordAnnotations(
      resolveWordNestedInsertionRevision(insInIns, '2', 'reject'), null, ids(1)).revisions
    ).toEqual([{ id: 'revision-1', sourceId: '1', kind: 'insert', author: 'Ada', date: null,
      state: 'pending', anchors: [{ blockId: 'block-1', start: 0, end: 1 }] }])
    // Accepting the outer insertion keeps the child pending verbatim.
    const outerAccepted = resolveWordNestedInsertionRevision(insInIns, '1', 'accept')
    expect(outerAccepted).toBe(documentXml(
      '<w:p><w:r><w:t>a</w:t></w:r><w:ins w:id="2" w:author="Bob"><w:r><w:t>b</w:t></w:r></w:ins></w:p>'))
    expect(() => resolveWordNestedInsertionRevision(insInIns, '1', 'reject')).toThrow(/read-only/)
  })

  it('keeps text deleted when a nested deletion is rejected inside a surviving deletion', () => {
    const source = documentXml('<w:p><w:del w:id="1" w:author="Ada"><w:r><w:delText>a</w:delText></w:r>' +
      '<w:del w:id="2" w:author="Bob"><w:r><w:delText>b</w:delText></w:r></w:del></w:del></w:p>')
    expect(proveWordNestedRevisionHistories(source, ids(1)).map(tree =>
      [tree.sourceId, tree.actions, tree.children.map(child => [child.sourceId, child.actions])])
    ).toEqual([['1', ['reject'], [['2', undefined]]]])
    // Rejecting the nested deletion restores nothing: del1 still deletes b.
    expect(resolveWordNestedInsertionRevision(source, '2', 'reject')).toBe(documentXml(
      '<w:p><w:del w:id="1" w:author="Ada"><w:r><w:delText>a</w:delText></w:r>' +
      '<w:r><w:delText>b</w:delText></w:r></w:del></w:p>'))
    // Rejecting the outer deletion restores a but b stays deleted by del2.
    const outerRejected = resolveWordNestedInsertionRevision(source, '1', 'reject')
    expect(outerRejected).toBe(documentXml(
      '<w:p><w:r><w:t>a</w:t></w:r>' +
      '<w:del w:id="2" w:author="Bob"><w:r><w:delText>b</w:delText></w:r></w:del></w:p>'))
    expect(importWordAnnotations(outerRejected, null, ids(1)).revisions).toEqual([
      { id: 'revision-2', sourceId: '2', kind: 'delete', author: 'Bob', date: null,
        state: 'pending', anchors: [{ blockId: 'block-1', start: 1, end: 2 }] }
    ])
    // Accepting either deletion while the other is pending inside it refuses.
    expect(() => resolveWordNestedInsertionRevision(source, '1', 'accept')).toThrow(/read-only/)
    expect(resolveWordNestedInsertionRevision(source, '2', 'accept')).toBe(documentXml(
      '<w:p><w:del w:id="1" w:author="Ada"><w:r><w:delText>a</w:delText></w:r></w:del></w:p>'))
  })

  it('proves a three-level mixed history with per-level visibility and offsets', () => {
    const source = documentXml('<w:p><w:r><w:t>A</w:t></w:r>' +
      '<w:ins w:id="1" w:author="Ada"><w:r><w:t>B</w:t></w:r>' +
      '<w:del w:id="2" w:author="Bob"><w:r><w:delText>C</w:delText></w:r>' +
      '<w:ins w:id="3" w:author="Cid"><w:r><w:delText>D</w:delText></w:r></w:ins></w:del>' +
      '</w:ins></w:p>')
    const trees = proveWordNestedRevisionHistories(source, ids(1))
    expect(trees).toHaveLength(1)
    const [tree] = trees
    expect([tree.sourceId, tree.kind, tree.anchor, tree.actions]).toEqual(
      ['1', 'insert', { blockId: 'block-1', start: 1, end: 2 }, ['accept']])
    const [del] = tree.children
    expect([del.sourceId, del.kind, del.anchor, del.actions]).toEqual(
      ['2', 'delete', { blockId: 'block-1', start: 2, end: 4 }, ['reject']])
    expect([del.children[0].sourceId, del.children[0].kind, del.children[0].anchor]).toEqual(
      ['3', 'insert', { blockId: 'block-1', start: 2, end: 3 }])
    // The classic view and plan agree on the restriction of every level.
    expect(proveWordNestedInsertionHistories(source, ids(1))).toEqual([])
    expect([...wordNestedInsertionPlan(source).insertionActions]).toEqual([['1', ['accept']], ['2', ['reject']]])
    expect([...wordNestedInsertionPlan(source).nestedMarkerIds].sort()).toEqual(['2', '3'])
    // Accept the deepest insertion: verbatim, its text stays deleted.
    const deepest = resolveWordNestedInsertionRevision(source, '3', 'accept')
    expect(deepest).toBe(source.replace('<w:ins w:id="3" w:author="Cid">', '').replace('</w:ins>', ''))
    expect(deepest).toContain('<w:delText>D</w:delText>')
    // Reject the middle deletion: both C and D become visible inserted text.
    const middle = resolveWordNestedInsertionRevision(deepest, '2', 'reject')
    expect(middle).toBe(documentXml('<w:p><w:r><w:t>A</w:t></w:r>' +
      '<w:ins w:id="1" w:author="Ada"><w:r><w:t>B</w:t></w:r>' +
      '<w:r><w:t>C</w:t></w:r><w:r><w:t>D</w:t></w:r></w:ins></w:p>'))
    expect(importWordAnnotations(middle, null, ids(1)).revisions).toEqual([
      { id: 'revision-1', sourceId: '1', kind: 'insert', author: 'Ada', date: null,
        state: 'pending', anchors: [{ blockId: 'block-1', start: 1, end: 4 }] }
    ])
    // Out of order is refused, never implicitly consumed.
    expect(() => resolveWordNestedInsertionRevision(source, '1', 'reject')).toThrow(/read-only/)
    expect(() => resolveWordNestedInsertionRevision(source, '2', 'accept')).toThrow(/read-only/)
  })

  it('resolves a reversed Strict-namespace history with the document prefix', () => {
    const source = documentXml('<q:p><q:del q:id="1" q:author="Ada"><q:r><q:delText>old</q:delText></q:r>' +
      '<q:ins q:id="2"><q:r><q:delText>new</q:delText></q:r></q:ins></q:del></q:p>', true, 'q')
    expect(proveWordNestedRevisionHistories(source, ids(1))).toMatchObject([
      { sourceId: '1', kind: 'delete', children: [{ sourceId: '2', kind: 'insert' }] }
    ])
    expect(resolveWordNestedInsertionRevision(source, '1', 'reject'))
      .toContain('<q:ins q:id="2"><q:r><q:t>new</q:t></q:r></q:ins>')
    expect(resolveWordNestedInsertionRevision(source, '1', 'reject'))
      .toContain('<q:r><q:t>old</q:t></q:r>')
  })

  it('keeps every unrelated byte across a deep mixed resolution', () => {
    const before = '<w:p><w:bookmarkStart w:id="0" w:name="b"/><w:del w:id="1" w:author="Ada">' +
      '<w:r><w:delText>x</w:delText></w:r><w:ins w:id="2" w:author="Bob"><w:r><w:delText>y</w:delText></w:r>' +
      '<w:del w:id="3" w:author="Cid"><w:r><w:delText>z</w:delText></w:r></w:del></w:ins></w:del>' +
      '<w:bookmarkEnd w:id="0"/></w:p>'
    const source = documentXml(before + '<w:sectPr/>')
    const step1 = resolveWordNestedInsertionRevision(source, '3', 'accept')
    expect(step1).toContain('<w:bookmarkStart w:id="0" w:name="b"/>')
    expect(step1).toContain('<w:sectPr/>')
    const step2 = resolveWordNestedInsertionRevision(step1, '1', 'reject')
    expect(step2).toBe(documentXml('<w:p><w:bookmarkStart w:id="0" w:name="b"/>' +
      '<w:r><w:t>x</w:t></w:r><w:ins w:id="2" w:author="Bob"><w:r><w:t>y</w:t></w:r></w:ins>' +
      '<w:bookmarkEnd w:id="0"/></w:p><w:sectPr/>'))
    expect(importWordAnnotations(step2, null, ids(1)).revisions).toEqual([
      { id: 'revision-2', sourceId: '2', kind: 'insert', author: 'Bob', date: null,
        state: 'pending', anchors: [{ blockId: 'block-1', start: 1, end: 2 }] }
    ])
  })
})
