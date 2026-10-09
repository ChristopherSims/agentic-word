import { createHash } from 'crypto'
import { describe, expect, it } from 'vitest'
import { readZipParts, writeZipParts, type OoxmlZipPart } from '../../src/main/ooxml-zip'
import { importWordFidelity } from '../../src/main/word-fidelity'
import { importWordStoryFields } from '../../src/main/ooxml/fields'
import {
  deriveBookmarkText, deriveTocLabels, isWordStoryFieldTrustedLayout, prepareWordStoryFieldChange,
  prepareWordStoryFieldRequest, verifyTocProjection, wordStoryFieldGeometryDigest, wordStoryFieldPartsDigest,
  type WordStoryFieldBaseline, type WordStoryFieldPreparationInput, type WordStoryFieldTrustedLayout
} from '../../src/main/ooxml/story-field-preparation'
import { applyStoryFieldOperation, checkStoryBlockIds } from '../../src/main/ooxml/story-field-edit'
import {
  bridgeStoryFieldBlockIds, isWordStoryFieldCacheBinding, isWordStoryFieldOperation, isWordStoryFieldReason,
  isWordStoryFieldRequest, storyFieldBlockIdsForScheme, storyFieldCacheRequiresTrustedLayout,
  WORD_STORY_FIELD_OPERATION_KINDS
} from '../../src/shared/word-story-fields'
import { isWordStories } from '../../src/shared/word-stories'

import { children, name, parseXml } from '../../src/main/ooxml/xml'

const W = 'http://schemas.openxmlformats.org/wordprocessingml/2006/main'
const R = 'http://schemas.openxmlformats.org/officeDocument/2006/relationships'
const RELS = 'http://schemas.openxmlformats.org/package/2006/relationships'
const CT = 'http://schemas.openxmlformats.org/package/2006/content-types'
const hex = (value: Buffer | string) => createHash('sha256').update(value).digest('hex')

const DOCUMENT =
  `<w:document xmlns:w="${W}" xmlns:r="${R}"><w:body>` +
  `<w:p><w:pPr><w:pStyle w:val="Heading1"/></w:pPr><w:r><w:t>Introduction</w:t></w:r></w:p>` +
  `<w:p><w:r><w:t>Body </w:t></w:r><w:bookmarkStart w:id="1" w:name="Target"/>` +
  `<w:r><w:t>Chapter One</w:t></w:r><w:bookmarkEnd w:id="1"/><w:r><w:t> tail</w:t></w:r></w:p>` +
  `<w:p><w:pPr><w:pStyle w:val="Heading2"/></w:pPr><w:r><w:t>Details</w:t></w:r></w:p>` +
  `<w:sectPr><w:pgSz w:w="12240" w:h="15840"/>` +
  `<w:pgMar w:top="1440" w:right="1440" w:bottom="1440" w:left="1440" w:header="720" w:footer="720" w:gutter="0"/>` +
  `<w:headerReference w:type="default" r:id="h1"/></w:sectPr>` +
  `</w:body></w:document>`

const PAGE_FIELD =
  `<w:r><w:fldChar w:fldCharType="begin"/></w:r>` +
  `<w:r><w:instrText xml:space="preserve"> PAGE </w:instrText></w:r>` +
  `<w:r><w:fldChar w:fldCharType="separate"/></w:r><w:r><w:t>1</w:t></w:r>` +
  `<w:r><w:fldChar w:fldCharType="end"/></w:r>`
const REF_FIELD =
  `<w:r><w:fldChar w:fldCharType="begin"/></w:r>` +
  `<w:r><w:instrText xml:space="preserve"> REF Target \\h </w:instrText></w:r>` +
  `<w:r><w:fldChar w:fldCharType="separate"/></w:r><w:r><w:t>Chapter One</w:t></w:r>` +
  `<w:r><w:fldChar w:fldCharType="end"/></w:r>`
const TOC_FIELD =
  `<w:r><w:fldChar w:fldCharType="begin"/></w:r>` +
  `<w:r><w:instrText xml:space="preserve"> TOC \\o "1-2" \\z \\u </w:instrText></w:r>` +
  `<w:r><w:fldChar w:fldCharType="separate"/></w:r>` +
  `<w:r><w:t>Introduction</w:t></w:r><w:r><w:t xml:space="preserve">\t1</w:t></w:r>` +
  `<w:r><w:t>Details</w:t></w:r><w:r><w:t xml:space="preserve">\t2</w:t></w:r>` +
  `<w:r><w:fldChar w:fldCharType="end"/></w:r>`

const HEADER = `<w:hdr xmlns:w="${W}"><w:p><w:r><w:t>Page </w:t></w:r>${PAGE_FIELD}</w:p>` +
  `<w:p>${REF_FIELD}</w:p><w:p>${TOC_FIELD}</w:p><w:p><w:r><w:t>Plain</w:t></w:r></w:p></w:hdr>`
const PLAIN_HEADER = `<w:hdr xmlns:w="${W}"><w:p><w:r><w:t>Header</w:t></w:r></w:p></w:hdr>`

function packageParts(header: string, document = DOCUMENT): OoxmlZipPart[] {
  return [
    { name: 'word/document.xml', data: Buffer.from(document) },
    { name: 'word/_rels/document.xml.rels',
      data: Buffer.from(`<Relationships xmlns="${RELS}"><Relationship Id="h1" Type="${R}/header" Target="header1.xml"/></Relationships>`) },
    { name: 'word/header1.xml', data: Buffer.from(header) },
    { name: '[Content_Types].xml',
      data: Buffer.from(`<Types xmlns="${CT}"><Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/></Types>`) }
  ]
}

const SCOPE = { scope: 'story' as const, kind: 'header' as const, variant: 'default' as const, partName: 'word/header1.xml' }

/** Digest of the exact part bytes, so any in-place mutation of a caller buffer shows up. */
const fingerprint = (bytes: Buffer) =>
  readZipParts(bytes).map(part => `${part.name}:${hex(part.data)}`).join('|')

function harness(header = HEADER, options: { scheme?: 'story' | 'annotation'; document?: string } = {}) {
  const scheme = options.scheme ?? 'story'
  const document = options.document ?? DOCUMENT
  const bytes = writeZipParts(packageParts(header, document))
  const headerXml = readZipParts(bytes).find(part => part.name === 'word/header1.xml')!.data.toString('utf8')
  const blockCount = children(parseXml(headerXml).children.find(node => node.type === 'tag')!)
    .filter(node => name(node) === 'w:p').length
  const blockIds = storyFieldBlockIdsForScheme(blockCount, scheme, 'header', 'default')
  const baseline: WordStoryFieldBaseline = { scope: SCOPE, blockIds, fields: importWordStoryFields(headerXml, blockIds) }
  const baselineModel = importWordFidelity(bytes)
  const base: Omit<WordStoryFieldPreparationInput, 'operation'> = {
    documentId: 'doc-1', sequence: 1, nonce: 'nonce-00000001',
    sourceBytes: bytes, expectedPackageHash: hex(bytes),
    baselineModel, expectedModelHash: hex(JSON.stringify(baselineModel)),
    stories: [baseline], currentRevision: 'rev-1'
  }
  const layout = (cached: string, fieldId = 'field-1'): WordStoryFieldTrustedLayout => ({
    revision: 'rev-1', sourceGeometryDigest: wordStoryFieldGeometryDigest(bytes), fields: [{ fieldId, cached }]
  })
  return {
    bytes, document, headerXml, baseline, baselineModel, base, layout, fingerprint: fingerprint(bytes),
    prepare: (operation: unknown, extra: Partial<WordStoryFieldPreparationInput> = {}) =>
      prepareWordStoryFieldChange({ ...base, operation, ...extra } as WordStoryFieldPreparationInput),
    request: (operation: unknown, extra: Partial<WordStoryFieldPreparationInput> = {}) =>
      prepareWordStoryFieldRequest({ version: 1, domain: 'storyField', operation },
        { ...base, ...extra } as Omit<WordStoryFieldPreparationInput, 'operation'>)
  }
}

const candidateHeader = (result: { bytes: Buffer }) =>
  readZipParts(result.bytes).find(part => part.name === 'word/header1.xml')!.data.toString('utf8')

describe('story field request envelope', () => {
  it('accepts only the versioned storyField domain with a typed operation', () => {
    const operation = { op: 'story-field-author', scope: SCOPE, blockId: 'story-block-4',
      params: { kind: 'numPages' }, cached: '3', form: 'simple' } as const
    expect(isWordStoryFieldRequest({ version: 1, domain: 'storyField', operation })).toBe(true)
    expect(isWordStoryFieldRequest({ version: 1, domain: 'annotation', operation })).toBe(false)
    expect(isWordStoryFieldRequest({ version: 2, domain: 'storyField', operation })).toBe(false)
    expect(isWordStoryFieldRequest({ version: 1, domain: 'storyField', operation, extra: 1 })).toBe(false)
    expect(isWordStoryFieldRequest({ version: 1, domain: 'storyField', operation: { op: 'field-cache' } })).toBe(false)
    expect(isWordStoryFieldRequest(null)).toBe(false)
  })

  it('validates the manual cache operation and the bounded operator reason', () => {
    expect(WORD_STORY_FIELD_OPERATION_KINDS)
      .toEqual(['story-field-author', 'story-field-cache', 'story-field-cache-manual'])
    expect(isWordStoryFieldOperation({ op: 'story-field-cache-manual', scope: SCOPE, id: 'field-1',
      cached: '5', reason: 'operator override' })).toBe(true)
    expect(isWordStoryFieldOperation({ op: 'story-field-cache-manual', scope: SCOPE, id: 'field-1',
      cached: '5', reason: '' })).toBe(false)
    expect(isWordStoryFieldOperation({ op: 'story-field-cache-manual', scope: SCOPE, id: 'field-1',
      cached: '5', reason: 'bad\u0000reason' })).toBe(false)
    expect(isWordStoryFieldOperation({ op: 'story-field-cache-manual', scope: SCOPE, id: 'field-1',
      cached: '5', reason: 'x'.repeat(201) })).toBe(false)
    // A manual refresh may never claim a verified derivation.
    expect(isWordStoryFieldOperation({ op: 'story-field-cache-manual', scope: SCOPE, id: 'field-1',
      cached: '5', reason: 'ok', binding: { revision: 'rev-1', derivation: 'layout' } })).toBe(false)
    expect(isWordStoryFieldReason('ok')).toBe(true)
    expect(isWordStoryFieldReason('bad\u007Freason')).toBe(false)
    expect(isWordStoryFieldCacheBinding({ revision: 'rev-1', derivation: 'reference' })).toBe(true)
    expect(isWordStoryFieldCacheBinding({ revision: 'rev-1', derivation: 'invented' })).toBe(false)
    expect(isWordStoryFieldCacheBinding({ revision: 'rev-1', derivation: 'reference', proof: 'x' })).toBe(false)
  })

  it('states the trusted-layout requirement per field kind', () => {
    expect(storyFieldCacheRequiresTrustedLayout({ kind: 'page', readOnly: false })).toBe(true)
    expect(storyFieldCacheRequiresTrustedLayout({ kind: 'numPages', readOnly: false })).toBe(true)
    expect(storyFieldCacheRequiresTrustedLayout({ kind: 'ref', readOnly: false })).toBe(false)
    expect(storyFieldCacheRequiresTrustedLayout({ kind: 'toc', readOnly: false })).toBe(false)
    expect(storyFieldCacheRequiresTrustedLayout({ kind: 'page', readOnly: true })).toBe(false)
    expect(isWordStoryFieldTrustedLayout({ revision: 'rev-1', sourceGeometryDigest: 'sha256:' + 'a'.repeat(64),
      fields: [{ fieldId: 'field-1', cached: '5' }] })).toBe(true)
    expect(isWordStoryFieldTrustedLayout({ revision: 'rev-1', sourceGeometryDigest: 'sha256:' + 'a'.repeat(64),
      fields: [{ fieldId: 'field-1', cached: '5' }, { fieldId: 'field-1', cached: '6' }] })).toBe(false)
    expect(isWordStoryFieldTrustedLayout({ revision: 'rev-1', sourceGeometryDigest: 'deadbeef', fields: [] })).toBe(false)
    expect(isWordStoryFieldTrustedLayout({ revision: 'rev-1', sourceGeometryDigest: 'sha256:' + 'a'.repeat(64),
      fields: [{ fieldId: 'field-1', cached: '' }] })).toBe(false)
  })
})

describe('block identity bridge', () => {
  it('derives both naming schemes and bridges them index-aligned', () => {
    expect(storyFieldBlockIdsForScheme(2, 'story', 'header', 'default')).toEqual(['story-block-1', 'story-block-2'])
    expect(storyFieldBlockIdsForScheme(2, 'annotation', 'footer', 'first'))
      .toEqual(['story-footer-first-block-1', 'story-footer-first-block-2'])
    expect(bridgeStoryFieldBlockIds(['story-block-1', 'story-block-2'], 'story', 'annotation', 'header', 'default'))
      .toEqual(['story-header-default-block-1', 'story-header-default-block-2'])
    expect(bridgeStoryFieldBlockIds(['story-header-default-block-1'], 'annotation', 'story', 'header', 'default'))
      .toEqual(['story-block-1'])
    // A mixed or truncated sequence can never be silently reinterpreted.
    expect(() => bridgeStoryFieldBlockIds(['story-block-1', 'other'], 'story', 'annotation', 'header', 'default'))
      .toThrow(/source scheme/)
    expect(() => storyFieldBlockIdsForScheme(2, 'annotation', 'header', 'nope' as never)).toThrow(/scheme/)
    expect(checkStoryBlockIds(['a', 'b'], 2)).toEqual(['a', 'b'])
    expect(() => checkStoryBlockIds(['a'], 2)).toThrow(/identities/)
    expect(() => checkStoryBlockIds(['a', 'a'], 2)).toThrow(/identities/)
    expect(() => checkStoryBlockIds(['a', 'b c'], 2)).toThrow(/identities/)
  })

  it('honours caller-supplied identities so anchors stay aligned with a foreign catalog', () => {
    const { prepare, baseline, bytes, fingerprint: before } = harness(HEADER, { scheme: 'annotation' })
    const result = prepare({ op: 'story-field-author', scope: SCOPE, blockId: 'story-header-default-block-4',
      params: { kind: 'numPages' }, cached: '3', form: 'simple' })
    const added = result.receipt.fields.fields.find(field => field.id === result.plan.fieldId)!
    expect(added.anchor.blockId).toBe('story-header-default-block-4')
    expect(added.kind).toBe('numPages')
    // The foreign scheme is preserved through the refreshed derived catalog.
    expect(result.storyFields[0].blockIds).toEqual(baseline.blockIds)
    expect(result.storyFields[0].scope).toEqual(SCOPE)
    expect(fingerprint(bytes)).toBe(before)
  })
})

describe('author preparation', () => {
  it('produces an exact candidate model, refreshed catalogs and bound digests', () => {
    const { prepare, bytes, baselineModel, fingerprint: before } = harness()
    const operation = { op: 'story-field-author', scope: SCOPE, blockId: 'story-block-4',
      params: { kind: 'numPages' }, cached: '3', form: 'simple' }
    const result = prepare(operation)
    // Candidate bytes are a real package with the derived instruction present.
    expect(candidateHeader(result)).toContain('NUMPAGES')
    expect(result.bytes.equals(bytes)).toBe(false)
    expect(result.plan.changedParts).toEqual(['word/header1.xml'])
    expect(result.plan.requiresTrustedLayout).toBe(false)
    expect(result.proof).toEqual({ level: 'none', derivation: null, reason: 'author' })
    expect(result.plan.instruction).toBe(' NUMPAGES ')
    expect(result.plan.fieldId).toBe('field-4')
    // Exact target model: body untouched, story checksum advanced.
    const target = result.model as { attrs: Record<string, unknown>; content: Array<{ attrs?: { blockId?: string } }> }
    expect(isWordStories(target.attrs.wordStories)).toBe(true)
    const baselineStories = (importWordFidelity(bytes) as any).attrs.wordStories
    const nextStories = (target.attrs.wordStories as any).stories
    expect(nextStories[0].partName).toBe('word/header1.xml')
    expect(nextStories[0].model).toBeNull()
    expect(nextStories[0].checksum).toBe('sha256:' + hex(candidateHeader(result)))
    expect(nextStories[0].checksum).not.toBe(baselineStories.stories[0].checksum)
    // The body keeps the accepted stable identities (a fresh import allocates new ones).
    expect(target.content.map(node => node.attrs!.blockId))
      .toEqual((baselineModel as any).content.map((node: any) => node.attrs.blockId))
    expect(target.content.map(node => node.attrs!.blockId))
      .not.toEqual((importWordFidelity(bytes) as any).content.map((node: any) => node.attrs.blockId))
    // Digests bind the exact candidate bytes and model JSON.
    expect(result.plan.targetPackageHash).toBe(hex(result.bytes))
    expect(result.plan.targetModelHash).toBe(hex(JSON.stringify(result.model)))
    expect(result.plan.sourcePackageHash).toBe(hex(bytes))
    expect(result.plan.sourcePartsDigest).toBe(wordStoryFieldPartsDigest(readZipParts(bytes)))
    expect(result.plan.targetPartsDigest).toBe(wordStoryFieldPartsDigest(readZipParts(result.bytes)))
    // The refreshed derived catalog covers every captured story part.
    expect(result.storyFields).toHaveLength(1)
    expect(result.storyFields[0].fields.fields).toHaveLength(4)
    expect(result.plan.storyModelPreserved).toEqual([])
    // Deterministic, and sensitive to the nonce that distinguishes preparations.
    expect(prepare(operation).plan.digest).toBe(result.plan.digest)
    expect(prepare(operation, { nonce: 'nonce-00000002' }).plan.digest).not.toBe(result.plan.digest)
    expect(prepare(operation, { nonce: 'nonce-00000002' }).bytes.equals(result.bytes)).toBe(true)
    // The caller's buffers are never mutated.
    expect(fingerprint(bytes)).toBe(before)
  })

  it('accepts the request envelope and reports a story model that became source-preserved', () => {
    const plain = harness(PLAIN_HEADER)
    const baselineModel = plain.baselineModel
    expect(plain.baseline.blockIds).toEqual(['story-block-1'])
    expect((baselineModel as any).attrs.wordStories.stories[0].model).not.toBeNull()
    const result = plain.request({ op: 'story-field-author', scope: SCOPE, blockId: 'story-block-1',
      params: { kind: 'page' }, cached: '1', form: 'complex' })
    expect((result.model as any).attrs.wordStories.stories[0].model).toBeNull()
    expect(result.plan.storyModelPreserved).toEqual(['word/header1.xml'])
    expect(result.plan.instruction).toBe(' PAGE ')
    expect(fingerprint(plain.bytes)).toBe(plain.fingerprint)
    // A foreign domain is refused before anything is planned.
    expect(() => prepareWordStoryFieldRequest({ version: 1, domain: 'annotation', operation: {
      op: 'story-field-author', scope: SCOPE, blockId: 'story-block-1', params: { kind: 'page' },
      cached: '1', form: 'complex' } }, plain.base)).toThrow(/envelope/)
  })
})

describe('stale and untrusted input guards', () => {
  it('refuses stale package, stale model, drifted catalog and unknown scope', () => {
    const { base, prepare, bytes, fingerprint: before } = harness()
    const operation = { op: 'story-field-author', scope: SCOPE, blockId: 'story-block-4',
      params: { kind: 'numPages' }, cached: '3', form: 'simple' } as const
    expect(() => prepareWordStoryFieldChange({ ...base, operation, expectedPackageHash: hex('other') }))
      .toThrow(/Stale Word source package/)
    expect(() => prepareWordStoryFieldChange({ ...base, operation, expectedModelHash: hex('other') }))
      .toThrow(/Stale Word canonical model/)
    // A baseline catalog that does not match a fresh import of these bytes refuses.
    expect(() => prepareWordStoryFieldChange({ ...base, operation,
      stories: [{ ...base.stories[0], fields: { version: 1 as const, fields: [] } }] }))
      .toThrow(/does not match the source bytes/)
    // An operation scope with no trusted baseline refuses.
    expect(() => prepareWordStoryFieldChange({ ...base, operation,
      stories: [{ ...base.stories[0], scope: { ...SCOPE, variant: 'first' } }] })).toThrow(/no trusted baseline/)
    // Block identities must cover the part exactly.
    expect(() => prepareWordStoryFieldChange({ ...base, operation,
      stories: [{ ...base.stories[0], blockIds: ['story-block-1'] }] })).toThrow(/identities/)
    // Envelope shape and revision token are validated, not coerced.
    expect(() => prepareWordStoryFieldChange({ ...base, operation, currentRevision: 'not a revision' }))
      .toThrow(/trusted live revision/)
    expect(() => prepareWordStoryFieldChange({ ...base, operation: { op: 'story-field-cache', scope: SCOPE,
      id: 'field-1', cached: '5' } as never })).toThrow(/operation/)
    expect(() => prepareWordStoryFieldChange({ ...base, operation, nonce: 'short' })).toThrow(/nonce/)
    expect(() => prepareWordStoryFieldChange({ ...base, operation, sourceBytes: Buffer.alloc(0) }))
      .toThrow(/source package bytes/)
    expect(fingerprint(bytes)).toBe(before)
    expect(prepare(operation).plan.digest).toBe(prepare(operation).plan.digest)
  })

  it('refuses a cache binding whose revision is not the trusted live revision', () => {
    const { prepare } = harness()
    expect(() => prepare({ op: 'story-field-cache', scope: SCOPE, id: 'field-2', cached: 'Chapter One',
      binding: { revision: 'rev-stale', derivation: 'reference' } })).toThrow(/trusted live revision/)
    // An unknown field refuses before any derivation.
    expect(() => prepare({ op: 'story-field-cache', scope: SCOPE, id: 'field-9', cached: 'x',
      binding: { revision: 'rev-1', derivation: 'reference' } })).toThrow(/unknown field/)
  })
})

describe('derived REF cache (bookmark target text)', () => {
  it('accepts only the value derived from the captured bookmark text', () => {
    const { prepare, bytes, fingerprint: before } = harness()
    const result = prepare({ op: 'story-field-cache', scope: SCOPE, id: 'field-2', cached: 'Chapter One',
      binding: { revision: 'rev-1', derivation: 'reference' } })
    expect(result.proof).toEqual({ level: 'derived', derivation: 'reference',
      evidence: 'bookmark:Target', pageNumbersUnverified: false })
    expect(result.receipt.manual).toBe(false)
    expect(result.receipt.binding).toEqual({ revision: 'rev-1', derivation: 'reference' })
    expect(candidateHeader(result)).toContain(' REF Target ')
    expect(result.storyFields[0].fields.fields[1].cached).toBe('Chapter One')
    expect(() => prepare({ op: 'story-field-cache', scope: SCOPE, id: 'field-2', cached: 'Invented',
      binding: { revision: 'rev-1', derivation: 'reference' } }))
      .toThrow(/does not match the captured bookmark text/)
    expect(fingerprint(bytes)).toBe(before)
  })

  it('refuses NOTEREF, missing and ambiguous bookmark targets', () => {
    const noteref = harness(HEADER.replace(' REF Target \\h ', ' NOTEREF Target \\f '))
    expect(() => noteref.prepare({ op: 'story-field-cache', scope: SCOPE, id: 'field-2', cached: 'Chapter One',
      binding: { revision: 'rev-1', derivation: 'reference' } })).toThrow(/NOTEREF caches are not derivable/)
    const missing = harness(HEADER.replace(' REF Target \\h ', ' REF Absent '))
    expect(() => missing.prepare({ op: 'story-field-cache', scope: SCOPE, id: 'field-2', cached: 'Chapter One',
      binding: { revision: 'rev-1', derivation: 'reference' } })).toThrow(/not present in the captured package/)
    // Two bookmarks with the same name make the target ambiguous.
    const duplicated = writeZipParts(packageParts(HEADER).map(part => part.name === 'word/document.xml'
      ? { ...part, data: Buffer.from(DOCUMENT.replace('w:name="Target"',
        'w:name="Target"/><w:bookmarkStart w:id="9" w:name="Target"')) } : part))
    expect(() => deriveBookmarkText(readZipParts(duplicated), 'Target')).toThrow(/ambiguous/)
    expect(() => deriveBookmarkText([{ name: 'word/document.xml', data: Buffer.from(DOCUMENT) }], 'Absent'))
      .toThrow(/not present/)
  })

  it('derives nested bookmark text and refuses unmodeled or unterminated regions', () => {
    const nested = `<w:document xmlns:w="${W}"><w:body><w:p>` +
      `<w:bookmarkStart w:id="1" w:name="A"/><w:r><w:t>Outer </w:t></w:r>` +
      `<w:bookmarkStart w:id="2" w:name="B"/><w:r><w:t>Inner</w:t></w:r><w:bookmarkEnd w:id="2"/>` +
      `<w:r><w:t> tail</w:t></w:r><w:bookmarkEnd w:id="1"/></w:p></w:body></w:document>`
    const parts: OoxmlZipPart[] = [{ name: 'word/document.xml', data: Buffer.from(nested) }]
    expect(deriveBookmarkText(parts, 'A')).toBe('Outer Inner tail')
    expect(deriveBookmarkText(parts, 'B')).toBe('Inner')
    const fieldy = nested.replace('<w:r><w:t>Inner</w:t></w:r>', '<w:r><w:instrText> PAGE </w:instrText></w:r>')
    expect(() => deriveBookmarkText([{ name: 'word/document.xml', data: Buffer.from(fieldy) }], 'B'))
      .toThrow(/unmodeled content/)
    const unterminated = nested.replace('<w:bookmarkEnd w:id="1"/>', '')
    expect(() => deriveBookmarkText([{ name: 'word/document.xml', data: Buffer.from(unterminated) }], 'A'))
      .toThrow(/unterminated/)
    const empty = nested.replace('<w:r><w:t>Inner</w:t></w:r>', '')
    expect(() => deriveBookmarkText([{ name: 'word/document.xml', data: Buffer.from(empty) }], 'B'))
      .toThrow(/is empty/)
    expect(() => deriveBookmarkText(parts, '1bad')).toThrow(/Invalid Word bookmark target/)
    expect(() => deriveBookmarkText(parts, 'Absent')).toThrow(/not present/)
  })
})

describe('derived TOC cache (heading labels)', () => {
  it('projects the captured heading labels and flags unverified page numbers', () => {
    const { prepare, bytes, fingerprint: before } = harness()
    const result = prepare({ op: 'story-field-cache', scope: SCOPE, id: 'field-3',
      cached: 'Introduction\t1Details\t2', binding: { revision: 'rev-1', derivation: 'recalculation' } })
    expect(result.proof).toEqual({ level: 'derived', derivation: 'recalculation',
      evidence: 'headings:2', pageNumbersUnverified: true })
    expect(result.plan.requiresTrustedLayout).toBe(false)
    // A label-only projection is accepted too (no page-number column).
    expect(() => prepare({ op: 'story-field-cache', scope: SCOPE, id: 'field-3',
      cached: 'IntroductionDetails', binding: { revision: 'rev-1', derivation: 'recalculation' } })).not.toThrow()
    for (const bad of ['IntroDetails', 'Introduction\t1Missing\t2', 'Details\t2Introduction\t1',
      'Introduction\t1Details\t2extra', '']) {
      expect(() => prepare({ op: 'story-field-cache', scope: SCOPE, id: 'field-3',
        cached: bad, binding: { revision: 'rev-1', derivation: 'recalculation' } }))
        .toThrow(/does not match the captured heading labels|non-empty display text/)
    }
    expect(verifyTocProjection('Introduction', ['Introduction'])).toEqual({ pageNumbersUnverified: false })
    expect(() => verifyTocProjection('x', ['Introduction'])).toThrow(/heading labels/)
    expect(fingerprint(bytes)).toBe(before)
  })

  it('refuses hyperlinked results and heading sets that cannot be derived', () => {
    const hyperlinked = harness(HEADER.replace('<w:r><w:t>Introduction</w:t></w:r>',
      '<w:hyperlink w:anchor="_Toc1"><w:r><w:t>Introduction</w:t></w:r></w:hyperlink>'))
    expect(() => hyperlinked.prepare({ op: 'story-field-cache', scope: SCOPE, id: 'field-3',
      cached: 'Introduction\t1Details\t2', binding: { revision: 'rev-1', derivation: 'recalculation' } }))
      .toThrow(/structured and preserved/)
    // A document without headings cannot derive a TOC projection.
    const headingless = DOCUMENT.split('w:pStyle w:val="Heading1"').join('w:pStyle w:val="BodyText"')
      .split('w:pStyle w:val="Heading2"').join('w:pStyle w:val="BodyText"')
    const headinglessHarness = harness(HEADER, { document: headingless })
    expect(() => headinglessHarness.prepare({ op: 'story-field-cache', scope: SCOPE, id: 'field-3',
      cached: 'Introduction\t1Details\t2', binding: { revision: 'rev-1', derivation: 'recalculation' } }))
      .toThrow(/no captured headings/)
    expect(deriveTocLabels(readZipParts(headinglessHarness.bytes), { from: 1, to: 2 })).toEqual([])
    // A heading carrying field content is unmodeled.
    const fieldy = DOCUMENT.replace('<w:r><w:t>Details</w:t></w:r>', '<w:r><w:instrText> PAGE </w:instrText></w:r>')
    expect(() => deriveTocLabels([{ name: 'word/document.xml', data: Buffer.from(fieldy) }], { from: 1, to: 9 }))
      .toThrow(/unmodeled content/)
    // The level window is honoured, and an out-of-window set derives nothing.
    expect(deriveTocLabels([{ name: 'word/document.xml', data: Buffer.from(DOCUMENT) }], { from: 2, to: 2 }))
      .toEqual(['Details'])
    expect(deriveTocLabels([{ name: 'word/document.xml', data: Buffer.from(DOCUMENT) }], { from: 4, to: 9 }))
      .toEqual([])
  })
})

describe('PAGE/NUMPAGES trusted layout contract', () => {
  it('takes the value from the validated payload and never from the client alone', () => {
    const { prepare, layout, bytes, fingerprint: before } = harness()
    const operation = { op: 'story-field-cache', scope: SCOPE, id: 'field-1', cached: '5',
      binding: { revision: 'rev-1', derivation: 'layout' } }
    const result = prepare(operation, { layout: layout('5') })
    expect(result.proof).toEqual({ level: 'trusted-layout', derivation: 'layout', evidence: 'layout:rev-1',
      revision: 'rev-1', sourceGeometryDigest: layout('5').sourceGeometryDigest })
    expect(result.requiresTrustedLayout).toBe(true)
    expect(result.plan.requiresTrustedLayout).toBe(true)
    expect(result.storyFields[0].fields.fields[0].cached).toBe('5')
    // Without a payload there is no honest layout derivation.
    expect(() => prepare(operation)).toThrow(/requires a trusted layout payload or the manual operation/)
    // A payload that disagrees with the requested value refuses.
    expect(() => prepare(operation, { layout: layout('9') }))
      .toThrow(/does not match the trusted layout measurement/)
    // A payload without a measurement for this field refuses.
    expect(() => prepare(operation, { layout: layout('5', 'field-9') })).toThrow(/no measurement for this field/)
    // A payload measured at another revision or another geometry refuses.
    expect(() => prepare(operation, { layout: { ...layout('5'), revision: 'rev-2' } }))
      .toThrow(/does not match the trusted live revision/)
    expect(() => prepare(operation, { layout: { ...layout('5'), sourceGeometryDigest: 'sha256:' + 'b'.repeat(64) } }))
      .toThrow(/does not match the captured source geometry/)
    expect(fingerprint(bytes)).toBe(before)
  })

  it('refuses layout derivation for derivable kinds and for a mismatched field kind', () => {
    const { prepare, layout } = harness()
    expect(() => prepare({ op: 'story-field-cache', scope: SCOPE, id: 'field-2', cached: 'Chapter One',
      binding: { revision: 'rev-1', derivation: 'layout' } }, { layout: layout('Chapter One', 'field-2') }))
      .toThrow(/requires a PAGE\/NUMPAGES field/)
    expect(() => prepare({ op: 'story-field-cache', scope: SCOPE, id: 'field-1', cached: '5',
      binding: { revision: 'rev-1', derivation: 'reference' } })).toThrow(/requires a REF field/)
    expect(() => prepare({ op: 'story-field-cache', scope: SCOPE, id: 'field-3',
      cached: 'Introduction\t1Details\t2', binding: { revision: 'rev-1', derivation: 'reference' } }))
      .toThrow(/requires a REF field/)
    expect(() => prepare({ op: 'story-field-cache', scope: SCOPE, id: 'field-3',
      cached: 'Introduction\t1Details\t2', binding: { revision: 'rev-1', derivation: 'layout' } }))
      .toThrow(/requires a PAGE\/NUMPAGES field/)
  })

  it('digests the captured geometry deterministically and detects geometry changes', () => {
    const bytes = writeZipParts(packageParts(HEADER))
    const digest = wordStoryFieldGeometryDigest(bytes)
    expect(digest).toMatch(/^sha256:[a-f0-9]{64}$/)
    expect(wordStoryFieldGeometryDigest(bytes)).toBe(digest)
    const resized = writeZipParts(packageParts(HEADER).map(part => part.name === 'word/document.xml'
      ? { ...part, data: Buffer.from(DOCUMENT.replace('w:w="12240" w:h="15840"', 'w:w="15840" w:h="12240"')) } : part))
    expect(wordStoryFieldGeometryDigest(resized)).not.toBe(digest)
    // Missing geometry attributes are recorded as null, never invented.
    const bare = writeZipParts(packageParts(HEADER).map(part => part.name === 'word/document.xml'
      ? { ...part, data: Buffer.from(DOCUMENT.replace(
        '<w:pgMar w:top="1440" w:right="1440" w:bottom="1440" w:left="1440" w:header="720" w:footer="720" w:gutter="0"/>',
        '<w:pgMar w:top="1440"/>')) } : part))
    expect(wordStoryFieldGeometryDigest(bare)).not.toBe(digest)
    expect(() => wordStoryFieldGeometryDigest(Buffer.alloc(0))).toThrow(/source package bytes/)
    expect(() => wordStoryFieldPartsDigest([])).toThrow(/Invalid Word package parts/)
  })
})

describe('honest manual cache operation', () => {
  it('labels a manual refresh as manual and never as a verified derivation', () => {
    const { prepare, bytes, fingerprint: before } = harness()
    const result = prepare({ op: 'story-field-cache-manual', scope: SCOPE, id: 'field-1',
      cached: '7', reason: 'operator override after proofing' })
    expect(result.proof).toEqual({ level: 'manual', derivation: null, reason: 'operator override after proofing' })
    expect(result.receipt.manual).toBe(true)
    expect(result.receipt.binding).toBeNull()
    expect(result.plan.requiresTrustedLayout).toBe(false)
    expect(result.storyFields[0].fields.fields[0].cached).toBe('7')
    // A derivable field may still be refreshed manually, but never as verified.
    const ref = prepare({ op: 'story-field-cache-manual', scope: SCOPE, id: 'field-2',
      cached: 'Handwritten', reason: 'proofing pass' })
    expect(ref.proof.level).toBe('manual')
    expect(ref.receipt.manual).toBe(true)
    // Empty display text and read-only targets refuse.
    expect(() => prepare({ op: 'story-field-cache-manual', scope: SCOPE, id: 'field-1', cached: '', reason: 'x' }))
      .toThrow(/non-empty display text/)
    const locked = harness(HEADER
      .replace('<w:instrText xml:space="preserve"> PAGE </w:instrText>',
        '<w:instrText xml:space="preserve"> DDE excel sheet </w:instrText>')
      .replace('<w:r><w:fldChar w:fldCharType="begin"/></w:r>',
        '<w:r><w:fldChar w:fldCharType="begin" w:fldLock="true"/></w:r>'))
    expect(() => locked.prepare({ op: 'story-field-cache-manual', scope: SCOPE, id: 'field-1', cached: '7', reason: 'x' }))
      .toThrow(/preserved read-only/)
    expect(fingerprint(bytes)).toBe(before)
  })

  it('applies every operation kind through the shared executor', () => {
    const { bytes } = harness()
    const parts = readZipParts(bytes).map(part => ({ name: part.name, data: Buffer.from(part.data) }))
    const story = { kind: 'header' as const, variant: 'default' as const, relationshipId: 'h1',
      partName: 'word/header1.xml', checksum: 'sha256:' + hex(HEADER), model: null }
    const blockIds = storyFieldBlockIdsForScheme(4, 'story', 'header', 'default')
    const manual = applyStoryFieldOperation(parts, story, { op: 'story-field-cache-manual', scope: SCOPE,
      id: 'field-1', cached: '7', reason: 'x' }, blockIds)
    expect(manual.manual).toBe(true)
    expect(manual.fields.fields[0].cached).toBe('7')
    expect(manual.binding).toBeNull()
    const authored = applyStoryFieldOperation(parts, story, { op: 'story-field-author', scope: SCOPE,
      blockId: 'story-block-4', params: { kind: 'numPages' }, cached: '3', form: 'complex' }, blockIds)
    expect(authored.manual).toBe(false)
    expect(authored.instruction).toBe(' NUMPAGES ')
    expect(authored.fields.fields).toHaveLength(4)
  })
})
