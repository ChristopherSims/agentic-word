import { createHash } from 'crypto'
import { describe, expect, it } from 'vitest'
import {
  acknowledgeWordCatalogPreparation, prepareWordCatalogChange, wordCatalogBaselineDigest,
  wordCatalogPartsDigest, type WordCatalogBaseline, type WordCatalogPreparationInput
} from '../../src/main/ooxml/annotation-preparation'
import { importWordAnnotations, moveWordCommentRange } from '../../src/main/ooxml/annotations'
import { authorWordCitation, citationDisplayRecords, citationSourcesPartName } from '../../src/main/ooxml/citations'
import { importWordFields, importWordStoryFields } from '../../src/main/ooxml/fields'
import { readZipParts, writeZipParts, type OoxmlZipPart } from '../../src/main/ooxml-zip'
import { isWordCatalogPreparationPlan, type WordCatalogOperation } from '../../src/shared/ooxml-annotations'

const W = 'http://schemas.openxmlformats.org/wordprocessingml/2006/main'
const STRICT_W = 'http://purl.oclc.org/ooxml/wordprocessingml/main'
const OFFICE = 'http://schemas.openxmlformats.org/officeDocument/2006/relationships'
const RELS = 'http://schemas.openxmlformats.org/package/2006/relationships'
const TYPES = 'http://schemas.openxmlformats.org/package/2006/content-types'
const BIB = 'http://schemas.openxmlformats.org/officeDocument/2006/bibliography'

// Two overlapping comment ranges in block 0, plain Unicode text in block 1,
// tracked changes in block 2, fields (page/ref/locked-TOC/unknown-DDE) after.
const DOCUMENT =
  `<w:document xmlns:w="${W}"><w:body>` +
  `<w:p><w:commentRangeStart w:id="0"/><w:r><w:t>al</w:t></w:r>` +
  `<w:commentRangeStart w:id="1"/><w:r><w:t>ph</w:t></w:r><w:commentRangeEnd w:id="0"/>` +
  `<w:r><w:t>a</w:t></w:r><w:commentRangeEnd w:id="1"/>` +
  `<w:r><w:commentReference w:id="0"/></w:r><w:r><w:commentReference w:id="1"/></w:r></w:p>` +
  `<w:p><w:r><w:t>ab\u{1F600}cd</w:t></w:r></w:p>` +
  `<w:p><w:ins w:id="7" w:author="Ada" w:date="2026-10-08T10:00:00Z"><w:r><w:t>new</w:t></w:r></w:ins>` +
  `<w:del w:id="8" w:author="Bob"><w:r><w:delText>old</w:delText></w:r></w:del></w:p>` +
  `<w:p><w:fldSimple w:instr=" PAGE "><w:r><w:t>2</w:t></w:r></w:fldSimple></w:p>` +
  `<w:p><w:fldSimple w:instr=" REF bookmark \\h "><w:r><w:t>ref!</w:t></w:r></w:fldSimple></w:p>` +
  `<w:p><w:fldSimple w:instr=" TOC \\o " w:fldLock="1"><w:r><w:t>toc</w:t></w:r></w:fldSimple></w:p>` +
  `<w:p><w:r><w:fldChar w:fldCharType="begin"/></w:r><w:r><w:instrText> DDE payload </w:instrText></w:r>` +
  `<w:r><w:fldChar w:fldCharType="end"/></w:r></w:p>` +
  `</w:body></w:document>`
const COMMENTS =
  `<w:comments xmlns:w="${W}">` +
  `<w:comment w:id="0" w:author="Ada" w:date="2026-10-08T09:00:00Z"><w:p><w:r><w:t>First</w:t></w:r></w:p></w:comment>` +
  `<w:comment w:id="1" w:author="Ben"><w:p><w:r><w:t>Second</w:t></w:r></w:p></w:comment>` +
  `</w:comments>`
const HEADER =
  `<w:hdr xmlns:w="${W}"><w:p><w:fldSimple w:instr=" NUMPAGES "><w:r><w:t>9</w:t></w:r></w:fldSimple></w:p></w:hdr>`

const BODY_IDS = ['body-1', 'body-2', 'body-3', 'body-4', 'body-5', 'body-6', 'body-7']
const HEADER_IDS = ['head-1']
const STORY_SCOPE = { scope: 'story', kind: 'header', variant: 'default', partName: 'word/header1.xml' } as const

function fixtureParts(): OoxmlZipPart[] {
  return [
    { name: 'word/document.xml', data: Buffer.from(DOCUMENT) },
    { name: 'word/comments.xml', data: Buffer.from(COMMENTS) },
    { name: 'word/header1.xml', data: Buffer.from(HEADER) },
    { name: '_rels/.rels', data: Buffer.from(
      `<Relationships xmlns="${RELS}">` +
      `<Relationship Id="doc" Type="${OFFICE}/officeDocument" Target="word/document.xml"/>` +
      `</Relationships>`) },
    { name: 'word/_rels/document.xml.rels', data: Buffer.from(
      `<Relationships xmlns="${RELS}">` +
      `<Relationship Id="c1" Type="${OFFICE}/comments" Target="comments.xml"/>` +
      `<Relationship Id="h1" Type="${OFFICE}/header" Target="header1.xml"/>` +
      `</Relationships>`) },
    { name: '[Content_Types].xml', data: Buffer.from(
      `<Types xmlns="${TYPES}">` +
      `<Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>` +
      `<Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/>` +
      `<Override PartName="/word/comments.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.comments+xml"/>` +
      `<Override PartName="/word/header1.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.header+xml"/>` +
      `</Types>`) }
  ]
}

function baselineFrom(parts: OoxmlZipPart[], blockIds = BODY_IDS): WordCatalogBaseline {
  const part = (name: string) => parts.find(entry => entry.name === name)!.data.toString('utf8')
  return {
    annotations: importWordAnnotations(part('word/document.xml'), part('word/comments.xml'), blockIds),
    fields: importWordFields(part('word/document.xml'), blockIds),
    storyFields: [{ scope: STORY_SCOPE, blockIds: HEADER_IDS, fields: importWordStoryFields(part('word/header1.xml'), HEADER_IDS) }]
  }
}

function prepare(operation: WordCatalogOperation, overrides: Partial<WordCatalogPreparationInput> = {}) {
  const parts = fixtureParts()
  const baseline = baselineFrom(parts)
  const input: WordCatalogPreparationInput = {
    documentId: 'doc-1', sequence: 5, nonce: 'nonce-0001',
    sourcePackageHash: wordCatalogPartsDigest(parts),
    modelHash: wordCatalogBaselineDigest(baseline),
    parts, blockIds: BODY_IDS, baseline, operation, ...overrides
  }
  return prepareWordCatalogChange(input)
}

type Plan = ReturnType<typeof prepareWordCatalogChange>['plan']

function ackFor(plan: Plan, overrides: Record<string, unknown> = {}) {
  return {
    documentId: 'doc-1',
    currentPackageHash: plan.sourcePackageHash,
    currentModelHash: plan.modelHash,
    acknowledgedPackageHash: plan.targetPackageHash,
    acknowledgedModelHash: plan.targetModelHash,
    sequence: plan.sequence,
    lastAcceptedSequence: plan.sequence - 1,
    ...overrides
  }
}

const stableStringify = (value: unknown): string => {
  if (value === null || typeof value !== 'object') return JSON.stringify(value)
  if (Array.isArray(value)) return `[${value.map(stableStringify).join(',')}]`
  const entries = Object.entries(value as Record<string, unknown>)
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([key, entry]) => `${JSON.stringify(key)}:${stableStringify(entry)}`)
  return `{${entries.join(',')}}`
}

const planDigest = (plan: Plan): string => {
  const { digest, ...core } = plan
  void digest
  return createHash('sha256').update(stableStringify(core)).digest('hex')
}

describe('prepare/ack transaction guards', () => {
  it('refuses a stale source package hash before planning', () => {
    expect(() => prepare({ op: 'comment-delete', id: 'comment-0' }, { sourcePackageHash: '0'.repeat(64) }))
      .toThrow(/Stale Word source package/)
  })

  it('refuses a stale canonical baseline hash before planning', () => {
    expect(() => prepare({ op: 'comment-delete', id: 'comment-0' }, { modelHash: '1'.repeat(64) }))
      .toThrow(/Stale Word canonical baseline/)
  })

  it('refuses invalid operations, nonces, sequences and corrupt scopes', () => {
    expect(() => prepare({ op: 'nope' } as never)).toThrow(/Invalid Word catalog operation/)
    expect(() => prepare({ op: 'comment-delete', id: 'comment-0' }, { nonce: 'x' })).toThrow(/nonce/)
    expect(() => prepare({ op: 'comment-delete', id: 'comment-0' }, { sequence: 0 })).toThrow(/sequence/)
    const corruptScope = { scope: 'story', kind: 'header', variant: 'default', partName: 'word/../evil.xml' }
    expect(() => prepare({ op: 'field-cache', scope: corruptScope, id: 'field-1', cached: '3' } as never))
      .toThrow(/Invalid Word catalog operation/)
  })

  it('ack verifies digest, staleness, exact target and replay sequence', () => {
    const { plan } = prepare({ op: 'comment-text', id: 'comment-0', text: 'Revised' })
    expect(isWordCatalogPreparationPlan(plan)).toBe(true)
    expect(plan.digest).toBe(planDigest(plan))
    expect(acknowledgeWordCatalogPreparation(plan, ackFor(plan))).toBe(plan)
    const torn = { ...structuredClone(plan), touchedBlockIds: ['body-9'] }
    expect(() => acknowledgeWordCatalogPreparation(torn, ackFor(plan))).toThrow(/digest mismatch/)
    expect(() => acknowledgeWordCatalogPreparation(plan, ackFor(plan, { currentPackageHash: '2'.repeat(64) })))
      .toThrow(/Stale Word catalog preparation: package/)
    expect(() => acknowledgeWordCatalogPreparation(plan, ackFor(plan, { currentModelHash: '3'.repeat(64) })))
      .toThrow(/Stale Word catalog preparation: model/)
    expect(() => acknowledgeWordCatalogPreparation(plan, ackFor(plan, { acknowledgedModelHash: '4'.repeat(64) })))
      .toThrow(/does not match the prepared target/)
    expect(() => acknowledgeWordCatalogPreparation(plan, ackFor(plan, { sequence: plan.sequence + 1 })))
      .toThrow(/replayed or out of order/)
    expect(() => acknowledgeWordCatalogPreparation(plan, ackFor(plan, { lastAcceptedSequence: plan.sequence })))
      .toThrow(/replayed or out of order/)
    expect(() => acknowledgeWordCatalogPreparation(plan, ackFor(plan, { documentId: 'doc-2' })))
      .toThrow(/document mismatch/)
  })

  it('is deterministic: identical inputs produce exact identical plan JSON', () => {
    const a = prepare({ op: 'comment-text', id: 'comment-0', text: 'Same' })
    const b = prepare({ op: 'comment-text', id: 'comment-0', text: 'Same' })
    expect(JSON.stringify(a.plan)).toBe(JSON.stringify(b.plan))
    const c = prepare({ op: 'comment-text', id: 'comment-0', text: 'Same' }, { nonce: 'nonce-0002' })
    expect(c.plan.digest).not.toBe(a.plan.digest)
  })
})

describe('native comment operations through preparation', () => {
  it('creates a comment with allocated source identity and reprojected target', () => {
    const { plan, target, parts } = prepare({
      op: 'comment-create', id: 'comment-new',
      anchor: { blockId: 'body-2', start: 0, end: 2 },
      author: 'Cid', initials: 'C', date: '2026-10-08T12:00:00Z', text: 'Hello'
    })
    expect(plan.createdComments).toHaveLength(1)
    const sourceId = plan.createdComments[0].sourceId
    const created = target.annotations.comments.find(comment => comment.id === 'comment-new')!
    expect(created.sourceId).toBe(sourceId)
    expect(created.anchors).toEqual([{ blockId: 'body-2', start: 0, end: 2 }])
    // Overlapping pre-existing comments keep their identities and anchors.
    const first = target.annotations.comments.find(comment => comment.id === 'comment-0')!
    expect(first.anchors).toEqual([{ blockId: 'body-1', start: 0, end: 4 }])
    expect(plan.requiresModelReprojection).toBe(true)
    // Real-ZIP round-trip: republished bytes hash to the sealed target.
    const zipped = readZipParts(writeZipParts(parts))
    expect(wordCatalogPartsDigest(zipped)).toBe(plan.targetPackageHash)
    acknowledgeWordCatalogPreparation(plan, ackFor(plan))
  })

  it('deletes a comment and preserves the overlapping one verbatim', () => {
    const { plan, target, parts } = prepare({ op: 'comment-delete', id: 'comment-1' })
    expect(plan.removedComments).toEqual([{ id: 'comment-1', sourceId: '1' }])
    expect(target.annotations.comments.map(comment => comment.id)).toEqual(['comment-0'])
    const xml = parts.find(part => part.name === 'word/document.xml')!.data.toString()
    expect(xml).not.toContain('w:id="1"')
    expect(xml).toContain('w:id="0"')
  })

  it('moves a comment range with Unicode-aware native semantics', () => {
    const { plan, target, parts } = prepare({
      op: 'comment-move', id: 'comment-1', anchor: { blockId: 'body-2', start: 2, end: 4 }
    })
    expect(plan.movedComments).toEqual([{ id: 'comment-1', sourceId: '1' }])
    const moved = target.annotations.comments.find(comment => comment.id === 'comment-1')!
    expect(moved.anchors).toEqual([{ blockId: 'body-2', start: 2, end: 4 }])
    const other = target.annotations.comments.find(comment => comment.id === 'comment-0')!
    expect(other.anchors).toEqual([{ blockId: 'body-1', start: 0, end: 4 }])
    const xml = parts.find(part => part.name === 'word/document.xml')!.data.toString()
    expect(xml.match(/commentRangeStart w:id="1"/g)).toHaveLength(1)
    expect(xml.match(/commentRangeEnd w:id="1"/g)).toHaveLength(1)
    expect(plan.touchedBlockIds).toEqual(expect.arrayContaining(['body-1', 'body-2']))
  })

  it('refuses comment moves that split a surrogate pair', () => {
    expect(() => prepare({
      op: 'comment-move', id: 'comment-1', anchor: { blockId: 'body-2', start: 3, end: 4 }
    })).toThrow(/surrogate pair/)
  })

  it('moveWordCommentRange is fail-closed on unknown identities and rich blocks', () => {
    expect(() => moveWordCommentRange(DOCUMENT, '99', { blockIndex: 1, start: 0, end: 1 }))
      .toThrow(/not found|unbalanced/)
    expect(() => moveWordCommentRange(DOCUMENT, '0', { blockIndex: 2, start: 0, end: 1 }))
      .toThrow(/plain paragraph/)
  })
})

describe('native revision resolution through preparation', () => {
  it('accepts an insertion: text kept, marks removed, other identities stable', () => {
    const { plan, target, parts } = prepare({ op: 'revision-resolve', id: 'revision-7', action: 'accept' })
    expect(plan.resolvedRevisions).toEqual([{ id: 'revision-7', sourceId: '7', action: 'accept' }])
    const xml = parts.find(part => part.name === 'word/document.xml')!.data.toString()
    expect(xml).not.toContain('<w:ins ')
    expect(xml).toContain('>new<')
    expect(xml).toContain('<w:del ') // the other revision's deletion is preserved
    expect(target.annotations.revisions.map(revision => revision.id)).toEqual(['revision-8'])
    expect(target.annotations.comments).toHaveLength(2)
  })

  it('rejects a deletion: original text restored as plain runs', () => {
    const { plan, parts } = prepare({ op: 'revision-resolve', id: 'revision-8', action: 'reject' })
    expect(plan.resolvedRevisions).toEqual([{ id: 'revision-8', sourceId: '8', action: 'reject' }])
    const xml = parts.find(part => part.name === 'word/document.xml')!.data.toString()
    expect(xml).not.toContain('<w:del ')
    expect(xml).toContain('<w:t>old</w:t>')
    expect(xml).toContain('<w:ins ')
  })

  it('refuses to resolve an unknown revision', () => {
    expect(() => prepare({ op: 'revision-resolve', id: 'revision-99', action: 'accept' }))
      .toThrow(/unknown revision/)
  })
})

describe('explicit field cache updates through preparation', () => {
  it('refreshes PAGE and REF caches; field-only edits are rebind-only', () => {
    const { plan, target, parts } = prepare({ op: 'field-cache', scope: { scope: 'body' }, id: 'field-1', cached: '3' })
    expect(plan.rebindOnly).toBe(true)
    expect(plan.requiresModelReprojection).toBe(false)
    expect(plan.bodyChanged).toBe(true)
    expect(target.fields!.fields[0].cached).toBe('3')
    expect(parts.find(part => part.name === 'word/document.xml')!.data.toString()).toContain('>3<')
    const ref = prepare({ op: 'field-cache', scope: { scope: 'body' }, id: 'field-2', cached: 'see 9' })
    expect(ref.target.fields!.fields[1].cached).toBe('see 9')
  })

  it('refreshes a story-scoped NUMPAGES cache in its own part only', () => {
    const { plan, parts } = prepare({ op: 'field-cache', scope: STORY_SCOPE, id: 'field-1', cached: '11' })
    expect(plan.refreshedFields).toEqual([{ scope: STORY_SCOPE, id: 'field-1' }])
    expect(plan.changedParts).toEqual(['word/header1.xml'])
    expect(parts.find(part => part.name === 'word/header1.xml')!.data.toString()).toContain('>11<')
    expect(parts.find(part => part.name === 'word/document.xml')!.data.toString()).toBe(DOCUMENT)
  })

  it('refuses locked, unknown and oversized field writes', () => {
    expect(() => prepare({ op: 'field-cache', scope: { scope: 'body' }, id: 'field-3', cached: 'x' }))
      .toThrow(/read-only/)
    expect(() => prepare({ op: 'field-cache', scope: { scope: 'body' }, id: 'field-4', cached: 'x' }))
      .toThrow(/read-only/)
    expect(() => prepare({ op: 'field-cache', scope: { scope: 'body' }, id: 'field-1', cached: 'y'.repeat(20001) }))
      .toThrow(/Invalid Word catalog operation/)
    expect(() => prepare({ op: 'field-cache', scope: { scope: 'body' }, id: 'field-1', cached: 'y'.repeat(1001) }))
      .toThrow(/Invalid Word field cache text/)
  })
})

describe('native citation authoring', () => {
  const source = { tag: 'Doe2020', sourceType: 'Book', title: 'A Title', author: 'Doe', year: '2020' } as const

  it('authors a CITATION field and a bibliography source-list part with relationships', () => {
    const { plan, target, parts } = prepare({ op: 'citation-author', blockId: 'body-2', source, displayText: '(Doe, 2020)' })
    expect(plan.authoredCitation).toEqual({
      sourceKey: 'Doe2020', sourcesPart: 'customXml/itemLexiconBib1.xml', createdPart: true
    })
    const sources = parts.find(part => part.name === 'customXml/itemLexiconBib1.xml')!.data.toString()
    expect(sources).toContain(BIB)
    expect(sources).toContain('<b:Tag>Doe2020</b:Tag>')
    const props = parts.find(part => part.name === 'customXml/itemLexiconBib1Props.xml')!.data.toString()
    expect(props).toContain(BIB)
    const rels = parts.find(part => part.name === '_rels/.rels')!.data.toString()
    expect(rels).toContain('customXml/itemLexiconBib1.xml')
    const types = parts.find(part => part.name === '[Content_Types].xml')!.data.toString()
    expect(types).toContain('Extension="xml"')
    const document = parts.find(part => part.name === 'word/document.xml')!.data.toString()
    expect(document).toContain('CITATION Doe2020')
    expect(document).toContain('(Doe, 2020)')
    // The reprojected field catalog carries the cached display as display-only.
    const citationField = target.fields!.fields.find(field => field.kind === 'citation')!
    expect(citationField.instruction).toContain('CITATION Doe2020')
    const records = citationDisplayRecords(target.fields!)
    expect(records).toHaveLength(1)
    expect(records[0].verification).toBe('none')
    expect(records[0].displayText).toBe('(Doe, 2020)')
    // Real-ZIP repeated save: bytes survive zip round-trips exactly.
    const zipped = readZipParts(writeZipParts(parts))
    expect(wordCatalogPartsDigest(zipped)).toBe(plan.targetPackageHash)
    expect(wordCatalogPartsDigest(readZipParts(writeZipParts(zipped)))).toBe(plan.targetPackageHash)
  })

  it('appends to an existing bibliography part and refuses duplicate tags', () => {
    const parts = fixtureParts()
    const first = authorWordCitation(parts, { blockIndex: 1 }, source, '(Doe, 2020)')
    expect(citationSourcesPartName(first.parts)).toBe('customXml/itemLexiconBib1.xml')
    const second = authorWordCitation(first.parts, { blockIndex: 0 },
      { tag: 'Roe2021', sourceType: 'JournalArticle', title: 'Other', author: null, year: null }, '(Roe, 2021)')
    expect(second.createdPart).toBe(false)
    const sources = second.parts.find(part => part.name === 'customXml/itemLexiconBib1.xml')!.data.toString()
    expect(sources).toContain('<b:Tag>Doe2020</b:Tag>')
    expect(sources).toContain('<b:Tag>Roe2021</b:Tag>')
    expect(() => authorWordCitation(second.parts, { blockIndex: 0 }, source, '(Doe, 2020)'))
      .toThrow(/already exists/)
  })

  it('refuses invalid sources, empty display text and untrusted blocks', () => {
    expect(() => prepare({ op: 'citation-author', blockId: 'body-2', source: { ...source, tag: 'bad key' }, displayText: 'x' } as never))
      .toThrow(/Invalid Word catalog operation/)
    expect(() => prepare({ op: 'citation-author', blockId: 'body-2', source, displayText: '' } as never))
      .toThrow(/Invalid Word catalog operation/)
    expect(() => prepare({ op: 'citation-author', blockId: 'body-9', source, displayText: '(Doe, 2020)' }))
      .toThrow(/trusted block list/)
  })
})

describe('Strict and custom-prefix packages', () => {
  const STRICT_OFFICE = 'http://purl.oclc.org/ooxml/officeDocument/relationships'
  const STRICT_DOC =
    `<w:document xmlns:w="${STRICT_W}"><w:body>` +
    `<w:p><w:commentRangeStart w:id="0"/><w:r><w:t>strict</w:t></w:r><w:commentRangeEnd w:id="0"/>` +
    `<w:r><w:commentReference w:id="0"/></w:r></w:p>` +
    `</w:body></w:document>`
  const STRICT_COMMENTS =
    `<w:comments xmlns:w="${STRICT_W}">` +
    `<w:comment w:id="0" w:author="Ada"><w:p><w:r><w:t>Note</w:t></w:r></w:p></w:comment>` +
    `</w:comments>`

  function strictParts(): OoxmlZipPart[] {
    return [
      { name: 'word/document.xml', data: Buffer.from(STRICT_DOC) },
      { name: 'word/comments.xml', data: Buffer.from(STRICT_COMMENTS) },
      { name: 'word/_rels/document.xml.rels', data: Buffer.from(
        `<Relationships xmlns="${RELS}">` +
        `<Relationship Id="c1" Type="${STRICT_OFFICE}/comments" Target="comments.xml"/>` +
        `</Relationships>`) },
      { name: '[Content_Types].xml', data: Buffer.from(
        `<Types xmlns="${TYPES}">` +
        `<Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/>` +
        `<Override PartName="/word/comments.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.comments+xml"/>` +
        `</Types>`) }
    ]
  }

  it('moves comment ranges in Strict packages', () => {
    const parts = strictParts()
    const baseline: WordCatalogBaseline = { annotations: importWordAnnotations(STRICT_DOC, STRICT_COMMENTS, ['s-1']) }
    const result = prepareWordCatalogChange({
      documentId: 'doc-strict', sequence: 1, nonce: 'nonce-strict',
      sourcePackageHash: wordCatalogPartsDigest(parts), modelHash: wordCatalogBaselineDigest(baseline),
      parts, blockIds: ['s-1'], baseline,
      operation: { op: 'comment-move', id: 'comment-0', anchor: { blockId: 's-1', start: 2, end: 5 } }
    })
    expect(result.target.annotations.comments[0].anchors).toEqual([{ blockId: 's-1', start: 2, end: 5 }])
    acknowledgeWordCatalogPreparation(result.plan, ackFor(result.plan, { documentId: 'doc-strict' }))
  })

  it('creates comments with Strict relationship wiring when no comments part exists', () => {
    const cleanDoc = `<w:document xmlns:w="${STRICT_W}"><w:body><w:p><w:r><w:t>strict</w:t></w:r></w:p></w:body></w:document>`
    const cleanParts: OoxmlZipPart[] = [
      { name: 'word/document.xml', data: Buffer.from(cleanDoc) },
      { name: 'word/_rels/document.xml.rels', data: Buffer.from(`<Relationships xmlns="${RELS}"/>`) },
      { name: '[Content_Types].xml', data: Buffer.from(
        `<Types xmlns="${TYPES}"><Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/></Types>`) }
    ]
    const baseline: WordCatalogBaseline = { annotations: importWordAnnotations(cleanDoc, null, ['s-1']) }
    const result = prepareWordCatalogChange({
      documentId: 'doc-strict', sequence: 1, nonce: 'nonce-strict',
      sourcePackageHash: wordCatalogPartsDigest(cleanParts), modelHash: wordCatalogBaselineDigest(baseline),
      parts: cleanParts, blockIds: ['s-1'], baseline,
      operation: { op: 'comment-create', id: 'comment-new', anchor: { blockId: 's-1', start: 0, end: 6 },
        author: 'Ada', initials: null, date: null, text: 'Strict note' }
    })
    const rels = result.parts.find(part => part.name === 'word/_rels/document.xml.rels')!.data.toString()
    expect(rels).toContain(`${STRICT_OFFICE}/comments`)
    expect(result.target.annotations.comments[0].text).toBe('Strict note')
    const zipped = readZipParts(writeZipParts(result.parts))
    expect(wordCatalogPartsDigest(zipped)).toBe(result.plan.targetPackageHash)
  })

  it('handles custom namespace prefixes verbatim', () => {
    const PREFIX_DOC =
      `<wx:document xmlns:wx="${W}"><wx:body>` +
      `<wx:p><wx:commentRangeStart wx:id="0"/><wx:r><wx:t>pre</wx:t></wx:r><wx:commentRangeEnd wx:id="0"/>` +
      `<wx:r><wx:commentReference wx:id="0"/></wx:r></wx:p>` +
      `</wx:body></wx:document>`
    const PREFIX_COMMENTS =
      `<wx:comments xmlns:wx="${W}"><wx:comment wx:id="0"><wx:p><wx:r><wx:t>P</wx:t></wx:r></wx:p></wx:comment></wx:comments>`
    const parts: OoxmlZipPart[] = [
      { name: 'word/document.xml', data: Buffer.from(PREFIX_DOC) },
      { name: 'word/comments.xml', data: Buffer.from(PREFIX_COMMENTS) },
      { name: 'word/_rels/document.xml.rels', data: Buffer.from(
        `<Relationships xmlns="${RELS}"><Relationship Id="c1" Type="${OFFICE}/comments" Target="comments.xml"/></Relationships>`) },
      { name: '[Content_Types].xml', data: Buffer.from(
        `<Types xmlns="${TYPES}"><Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/></Types>`) }
    ]
    const baseline: WordCatalogBaseline = { annotations: importWordAnnotations(PREFIX_DOC, PREFIX_COMMENTS, ['p-1']) }
    const result = prepareWordCatalogChange({
      documentId: 'doc-prefix', sequence: 1, nonce: 'nonce-prefix',
      sourcePackageHash: wordCatalogPartsDigest(parts), modelHash: wordCatalogBaselineDigest(baseline),
      parts, blockIds: ['p-1'], baseline,
      operation: { op: 'comment-move', id: 'comment-0', anchor: { blockId: 'p-1', start: 1, end: 3 } }
    })
    const xml = result.parts.find(part => part.name === 'word/document.xml')!.data.toString()
    expect(xml).toContain('<wx:commentRangeStart wx:id="0"/>')
    expect(result.target.annotations.comments[0].anchors).toEqual([{ blockId: 'p-1', start: 1, end: 3 }])
  })
})

describe('stale replay after a repeated save', () => {
  it('a consumed plan refuses once the package moved on', () => {
    const first = prepare({ op: 'comment-text', id: 'comment-0', text: 'V1' })
    acknowledgeWordCatalogPreparation(first.plan, ackFor(first.plan))
    // Publish: the new current package is the first plan's target.
    const published = readZipParts(writeZipParts(first.parts))
    // Replaying the old plan against the new package state refuses as stale.
    expect(() => acknowledgeWordCatalogPreparation(first.plan, ackFor(first.plan, {
      currentPackageHash: wordCatalogPartsDigest(published)
    }))).toThrow(/Stale Word catalog preparation: package/)
    // Preparing again must target the new package bytes and the reprojected model.
    const baseline = baselineFrom(published)
    const second = prepareWordCatalogChange({
      documentId: 'doc-1', sequence: 6, nonce: 'nonce-0002',
      sourcePackageHash: wordCatalogPartsDigest(published), modelHash: wordCatalogBaselineDigest(baseline),
      parts: published, blockIds: BODY_IDS, baseline,
      operation: { op: 'comment-text', id: 'comment-0', text: 'V2' }
    })
    expect(second.plan.sourcePackageHash).toBe(wordCatalogPartsDigest(published))
    expect(second.plan.digest).not.toBe(first.plan.digest)
    acknowledgeWordCatalogPreparation(second.plan,
      ackFor(second.plan, { sequence: 6, lastAcceptedSequence: 5 }))
  })
})

// ─── Full canonical source-model reprojection ───

import { importWordFidelity } from '../../src/main/word-fidelity'
import {
  acknowledgeCanonicalWordCatalogPreparation, prepareCanonicalWordCatalogChange,
  type WordCanonicalPreparationInput
} from '../../src/main/ooxml/annotation-preparation'
import { isWordCatalogOperation } from '../../src/shared/ooxml-annotations'

const sha256hex = (value: Buffer | string): string => createHash('sha256').update(value).digest('hex')

type CanonNode = { type: string; attrs?: Record<string, unknown>; text?: string; content?: CanonNode[] }

const nodeIds = (model: Record<string, unknown>): string[] => {
  const ids: string[] = []
  const walk = (node: CanonNode) => {
    if (typeof node.attrs?.blockId === 'string') ids.push(node.attrs.blockId)
    ;(node.content ?? []).forEach(walk)
  }
  ;((model.content ?? []) as CanonNode[]).forEach(walk)
  return ids
}

function canonicalInput(operation: WordCatalogOperation, overrides: Partial<WordCanonicalPreparationInput> = {}) {
  const sourceBytes = writeZipParts(fixtureParts())
  const baselineModel = importWordFidelity(sourceBytes)
  const input: WordCanonicalPreparationInput = {
    documentId: 'doc-1', sequence: 7, nonce: 'main-nonce-1',
    sourceBytes, baselineModel,
    expectedPackageHash: sha256hex(sourceBytes),
    expectedModelHash: sha256hex(JSON.stringify(baselineModel)),
    operation, ...overrides
  }
  return { input, sourceBytes, baselineModel }
}

function canonicalAck(plan: ReturnType<typeof prepareCanonicalWordCatalogChange>['plan'],
  overrides: Record<string, unknown> = {}) {
  return {
    documentId: 'doc-1',
    currentPackageHash: plan.sourcePackageHash,
    currentModelHash: plan.modelHash,
    acknowledgedPackageHash: plan.targetPackageHash,
    acknowledgedModelHash: plan.targetModelHash,
    sequence: plan.sequence,
    lastAcceptedSequence: plan.sequence - 1,
    expectedNonce: plan.nonce,
    ...overrides
  }
}

describe('canonical source-model reprojection', () => {
  it('comment text: full model hashes sealed, every node id rebound, body untouched', () => {
    const { input, baselineModel } = canonicalInput({ op: 'comment-text', id: 'comment-0', text: 'Canon' })
    const prepared = prepareCanonicalWordCatalogChange(input)
    const { plan, targetModel, candidateBytes } = prepared
    expect(plan.targetPackageHash).toBe(sha256hex(candidateBytes))
    expect(plan.targetModelHash).toBe(sha256hex(JSON.stringify(targetModel)))
    expect(plan.targetPackageHash).not.toBe(plan.targetPartsDigest)
    expect(plan.modelHash).not.toBe(plan.catalogDigest)
    expect(plan.bodyModelPreserved).toBe(true)
    expect(plan.changedParts).toEqual(['word/comments.xml'])
    // Every baseline node identity is rebound; no fresh identities exist.
    expect(nodeIds(targetModel)).toEqual(nodeIds(baselineModel))
    expect(plan.freshNodeIds).toEqual([])
    expect(plan.rekeyedNodeIds.sort()).toEqual(nodeIds(baselineModel).sort())
    // Body nodes are byte-identical; only the annotations catalog changed.
    expect(JSON.stringify(targetModel.content)).toBe(JSON.stringify(baselineModel.content))
    const before = (baselineModel.attrs as Record<string, unknown>).wordAnnotations as { comments: Array<{ text: string }> }
    const after = (targetModel.attrs as Record<string, unknown>).wordAnnotations as { comments: Array<{ text: string }> }
    expect(before.comments[0].text).toBe('First')
    expect(after.comments[0].text).toBe('Canon')
    expect(acknowledgeCanonicalWordCatalogPreparation(plan, canonicalAck(plan))).toBe(plan)
  })

  it('revision acceptance updates the canonical body, advances the opaque checksum, keeps stable ids', () => {
    const { input, baselineModel } = canonicalInput({ op: 'revision-resolve', id: 'revision-7', action: 'accept' })
    const prepared = prepareCanonicalWordCatalogChange(input)
    const { plan, targetModel } = prepared
    const beforeBlocks = baselineModel.content as CanonNode[]
    const afterBlocks = targetModel.content as CanonNode[]
    expect(afterBlocks).toHaveLength(beforeBlocks.length)
    // Untouched blocks are exactly identical (same ids, same checksums).
    for (const index of [0, 1, 3, 4, 5, 6]) {
      expect(JSON.stringify(afterBlocks[index])).toBe(JSON.stringify(beforeBlocks[index]))
    }
    // Touched block: same stable identity, new source checksum, text absorbed.
    expect(afterBlocks[2].attrs?.blockId).toBe(beforeBlocks[2].attrs?.blockId)
    expect(afterBlocks[2].attrs?.checksum).not.toBe(beforeBlocks[2].attrs?.checksum)
    expect(String(afterBlocks[2].attrs?.checksum)).toMatch(/^sha256:[a-f0-9]{64}$/)
    const xml = prepared.candidateParts.find(part => part.name === 'word/document.xml')!.data.toString()
    expect(xml).not.toContain('<w:ins ')
    expect(xml).toContain('>new<')
    expect(xml).toContain('<w:del ')
    const annotations = (targetModel.attrs as Record<string, unknown>).wordAnnotations as
      { revisions: Array<{ id: string }> }
    expect(annotations.revisions.map(revision => revision.id)).toEqual(['revision-8'])
    expect(plan.requiresModelReprojection).toBe(true)
    expect(plan.rekeyedNodeIds).toContain(String(beforeBlocks[2].attrs?.blockId))
    expect(plan.freshNodeIds).toEqual([])
  })

  it('field cache refresh rebinds the preserved block checksum and story target refresh', () => {
    const { input, baselineModel } = canonicalInput({ op: 'field-cache', scope: { scope: 'body' }, id: 'field-1', cached: '4' })
    const prepared = prepareCanonicalWordCatalogChange(input)
    const beforeBlocks = baselineModel.content as CanonNode[]
    const afterBlocks = prepared.targetModel.content as CanonNode[]
    expect(plan_isRebind(prepared.plan)).toBe(true)
    expect(afterBlocks[3].attrs?.blockId).toBe(beforeBlocks[3].attrs?.blockId)
    expect(afterBlocks[3].attrs?.checksum).not.toBe(beforeBlocks[3].attrs?.checksum)
    for (const index of [0, 1, 2, 4, 5, 6]) {
      expect(JSON.stringify(afterBlocks[index])).toBe(JSON.stringify(beforeBlocks[index]))
    }
    const fields = (prepared.targetModel.attrs as Record<string, unknown>).wordFields as
      { fields: Array<{ id: string; cached: string | null }> }
    expect(fields.fields.find(field => field.id === 'field-1')!.cached).toBe('4')
  })

  it('citation authoring converts the target block to a checksummed carrier with stable id', () => {
    const { input, baselineModel } = canonicalInput({
      op: 'citation-author', blockId: String((importWordFidelity(writeZipParts(fixtureParts())).content as CanonNode[])[1].attrs!.blockId),
      source: { tag: 'Doe2020', sourceType: 'Book', title: 'A Title', author: 'Doe', year: '2020' },
      displayText: '(Doe, 2020)'
    })
    // Recompute against THIS input's baseline (ids differ per import).
    const targetBlock = (input.baselineModel.content as CanonNode[])[1]
    const prepared = prepareCanonicalWordCatalogChange({
      ...input,
      operation: { op: 'citation-author', blockId: String(targetBlock.attrs!.blockId),
        source: { tag: 'Doe2020', sourceType: 'Book', title: 'A Title', author: 'Doe', year: '2020' },
        displayText: '(Doe, 2020)' }
    })
    const after = (prepared.targetModel.content as CanonNode[])[1]
    expect(after.attrs?.blockId).toBe(targetBlock.attrs?.blockId)
    expect(after.type).toBe('wordPreservedBlock')
    expect(String(after.attrs?.checksum)).toMatch(/^sha256:/)
    expect(prepared.plan.authoredCitation?.sourceKey).toBe('Doe2020')
    const fields = (prepared.targetModel.attrs as Record<string, unknown>).wordFields as
      { fields: Array<{ kind: string }> }
    expect(fields.fields.some(field => field.kind === 'citation')).toBe(true)
    expect(acknowledgeCanonicalWordCatalogPreparation(prepared.plan, canonicalAck(prepared.plan)))
      .toBe(prepared.plan)
  })

  it('comment move keeps every id and updates only catalog anchors', () => {
    const probe = canonicalInput({ op: 'comment-text', id: 'comment-0', text: 'probe' })
    const targetId = String((probe.baselineModel.content as CanonNode[])[1].attrs!.blockId)
    const prepared = prepareCanonicalWordCatalogChange({
      ...probe.input,
      operation: { op: 'comment-move', id: 'comment-1', anchor: { blockId: targetId, start: 0, end: 2 } }
    })
    const baselineModel = probe.baselineModel
    expect(nodeIds(prepared.targetModel)).toEqual(nodeIds(baselineModel))
    const annotations = (prepared.targetModel.attrs as Record<string, unknown>).wordAnnotations as
      { comments: Array<{ id: string; anchors: Array<{ blockId: string }> }> }
    expect(annotations.comments.find(comment => comment.id === 'comment-1')!.anchors[0].blockId).toBe(targetId)
  })

  it('fails closed: stale package hash, stale model hash, model/source mismatch, bad nonce', () => {
    const { input, baselineModel } = canonicalInput({ op: 'comment-text', id: 'comment-0', text: 'X' })
    expect(() => prepareCanonicalWordCatalogChange({ ...input, expectedPackageHash: '0'.repeat(64) }))
      .toThrow(/Stale Word source package/)
    expect(() => prepareCanonicalWordCatalogChange({ ...input, expectedModelHash: '1'.repeat(64) }))
      .toThrow(/Stale Word canonical model/)
    const tampered = structuredClone(baselineModel)
    ;(tampered.content as CanonNode[])[1].content = [{ type: 'text', text: 'forged' }]
    expect(() => prepareCanonicalWordCatalogChange({
      ...input, baselineModel: tampered, expectedModelHash: sha256hex(JSON.stringify(tampered))
    })).toThrow(/does not match the source bytes/)
    const prepared = prepareCanonicalWordCatalogChange(input)
    expect(() => acknowledgeCanonicalWordCatalogPreparation(prepared.plan,
      canonicalAck(prepared.plan, { expectedNonce: 'renderer-nonce' }))).toThrow(/nonce mismatch/)
    expect(() => acknowledgeCanonicalWordCatalogPreparation(prepared.plan,
      canonicalAck(prepared.plan, { lastAcceptedSequence: prepared.plan.sequence })))
      .toThrow(/replayed or out of order/)
    const torn = { ...structuredClone(prepared.plan), targetModelHash: '9'.repeat(64) }
    expect(() => acknowledgeCanonicalWordCatalogPreparation(torn, canonicalAck(prepared.plan)))
      .toThrow(/digest mismatch|Invalid Word canonical preparation plan/)
  })

  it('is deterministic at exact-JSON level and distinguishes byte order from sorted parts', () => {
    const a = canonicalInput({ op: 'comment-text', id: 'comment-0', text: 'Det' })
    const first = prepareCanonicalWordCatalogChange(a.input)
    const second = prepareCanonicalWordCatalogChange(canonicalInput({ op: 'comment-text', id: 'comment-0', text: 'Det' }).input)
    // Node ids differ across independent imports, but hashes over parts do not;
    // same-import replays are exact.
    const again = prepareCanonicalWordCatalogChange(a.input)
    expect(JSON.stringify(again.plan)).toBe(JSON.stringify(first.plan))
    expect(JSON.stringify(again.targetModel)).toBe(JSON.stringify(first.targetModel))
    expect(second.plan.targetPartsDigest).toBe(first.plan.targetPartsDigest)
    // Byte order vs sorted parts: same parts, different order.
    const parts = fixtureParts()
    const reordered = [...parts].reverse()
    expect(wordCatalogPartsDigest(reordered)).toBe(wordCatalogPartsDigest(parts))
    expect(sha256hex(writeZipParts(reordered))).not.toBe(sha256hex(writeZipParts(parts)))
  })

  it('repeated prepare/publish chains on the acknowledged target', () => {
    const { input } = canonicalInput({ op: 'comment-text', id: 'comment-0', text: 'V1' })
    const first = prepareCanonicalWordCatalogChange(input)
    acknowledgeCanonicalWordCatalogPreparation(first.plan, canonicalAck(first.plan))
    const second = prepareCanonicalWordCatalogChange({
      documentId: 'doc-1', sequence: 8, nonce: 'main-nonce-2',
      sourceBytes: first.candidateBytes, baselineModel: first.targetModel,
      expectedPackageHash: first.plan.targetPackageHash,
      expectedModelHash: first.plan.targetModelHash,
      operation: { op: 'comment-text', id: 'comment-0', text: 'V2' }
    })
    expect(second.plan.sourcePackageHash).toBe(first.plan.targetPackageHash)
    expect(second.plan.modelHash).toBe(first.plan.targetModelHash)
    acknowledgeCanonicalWordCatalogPreparation(second.plan,
      canonicalAck(second.plan, { sequence: 8, lastAcceptedSequence: 7 }))
    // The first plan is now stale against the published package.
    expect(() => acknowledgeCanonicalWordCatalogPreparation(first.plan,
      canonicalAck(first.plan, { currentPackageHash: second.plan.sourcePackageHash })))
      .toThrow(/Stale Word canonical preparation: package/)
    void input
  })

  it('multi-block comment range reanchor is an explicit scoped refusal', () => {
    // The operation contract carries exactly one anchor; multi-block
    // reanchors are outside the contract and refuse at validation.
    expect(isWordCatalogOperation({ op: 'comment-move', id: 'comment-0',
      anchors: [{ blockId: 'a', start: 0, end: 1 }] })).toBe(false)
    const { input } = canonicalInput({ op: 'comment-delete', id: 'comment-0' })
    void input
  })
})

function plan_isRebind(plan: { rebindOnly: boolean }): boolean {
  return plan.rebindOnly
}

describe('canonical story field cache refresh', () => {
  const R = 'http://schemas.openxmlformats.org/officeDocument/2006/relationships'
  const STORY_DOC =
    `<w:document xmlns:w="${W}" xmlns:r="${R}"><w:body>` +
    `<w:p><w:r><w:t>Body</w:t></w:r></w:p>` +
    `<w:sectPr><w:headerReference w:type="default" r:id="h1"/></w:sectPr>` +
    `</w:body></w:document>`

  function storyParts(): OoxmlZipPart[] {
    return [
      { name: 'word/document.xml', data: Buffer.from(STORY_DOC) },
      { name: 'word/header1.xml', data: Buffer.from(HEADER) },
      { name: 'word/_rels/document.xml.rels', data: Buffer.from(
        `<Relationships xmlns="${RELS}">` +
        `<Relationship Id="h1" Type="${OFFICE}/header" Target="header1.xml"/>` +
        `</Relationships>`) },
      { name: '[Content_Types].xml', data: Buffer.from(
        `<Types xmlns="${TYPES}">` +
        `<Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/>` +
        `<Override PartName="/word/header1.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.header+xml"/>` +
        `</Types>`) }
    ]
  }

  it('advances the story checksum, keeps story paragraph ids, refreshes the target catalog', () => {
    const sourceBytes = writeZipParts(storyParts())
    const baselineModel = importWordFidelity(sourceBytes)
    const stories = (baselineModel.attrs as Record<string, unknown>).wordStories as
      { stories: Array<{ partName?: string; checksum?: string; model: { content: CanonNode[] } | null }> }
    expect(stories.stories[0].partName).toBe('word/header1.xml')
    // A field-bearing story is preservation-only: its model stays null and the
    // catalog scope binds to deterministic physical block labels instead.
    expect(stories.stories[0].model).toBeNull()
    const prepared = prepareCanonicalWordCatalogChange({
      documentId: 'doc-story', sequence: 1, nonce: 'main-nonce-s',
      sourceBytes, baselineModel,
      expectedPackageHash: sha256hex(sourceBytes),
      expectedModelHash: sha256hex(JSON.stringify(baselineModel)),
      operation: { op: 'field-cache', scope: STORY_SCOPE, id: 'field-1', cached: '12' }
    })
    const afterStories = (prepared.targetModel.attrs as Record<string, unknown>).wordStories as
      { stories: Array<{ checksum?: string; model: unknown }> }
    expect(afterStories.stories[0].checksum).not.toBe(stories.stories[0].checksum)
    const header = prepared.candidateParts.find(part => part.name === 'word/header1.xml')!
    expect(afterStories.stories[0].checksum).toBe(`sha256:${sha256hex(header.data)}`)
    expect(afterStories.stories[0].model).toBeNull()
    expect(header.data.toString()).toContain('>12<')
    // Body untouched; story catalog target refreshed.
    expect(JSON.stringify(prepared.targetModel.content)).toBe(JSON.stringify(baselineModel.content))
    expect(prepared.catalogs.storyFields![0].fields.fields[0].cached).toBe('12')
    expect(prepared.plan.refreshedFields).toEqual([{ scope: STORY_SCOPE, id: 'field-1' }])
    acknowledgeCanonicalWordCatalogPreparation(prepared.plan, {
      ...canonicalAck(prepared.plan), documentId: 'doc-story'
    })
  })
})
