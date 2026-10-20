import { createHash } from 'crypto'
import { describe, expect, it } from 'vitest'
import { readZipParts, writeZipParts, type OoxmlZipPart } from '../../src/main/ooxml-zip'
import { importWordFidelity } from '../../src/main/word-fidelity'
import { importWordStoryFields } from '../../src/main/ooxml/fields'
import { projectSourceNumberingLayout } from '../../src/main/ooxml/numbering-layout-projection'
import {
  applyWordFieldCaseFormat, deriveBookmarkText, deriveTocEntries, deriveTocLabels, isWordStoryFieldTrustedLayout,
  parseFieldNumberFormat, parseRefDisplaySwitch, parseTocInstruction,
  parseTocLevels, prepareWordStoryFieldChange,
  prepareWordStoryFieldRequest, verifyTocPageNumbers, verifyTocProjection, verifyTocStructuredPageNumbers,
  verifyTocStructuredProjection, wordStoryFieldGeometryDigest, wordStoryFieldPartsDigest,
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
// A tab inside a cached field result mirrors as `<w:tab/>` (see the default-tab
// cache test below); the fixture caches its labels as bare runs so the story stays
// a typed model, and the tab-separated projection is exercised at the
// operation/proof level below.
const TOC_FIELD =
  `<w:r><w:fldChar w:fldCharType="begin"/></w:r>` +
  `<w:r><w:instrText xml:space="preserve"> TOC \\o "1-2" \\z \\u </w:instrText></w:r>` +
  `<w:r><w:fldChar w:fldCharType="separate"/></w:r>` +
  `<w:r><w:t>Introduction</w:t></w:r><w:r><w:t>1</w:t></w:r>` +
  `<w:r><w:t>Details</w:t></w:r><w:r><w:t>2</w:t></w:r>` +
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

function harness(header = HEADER, options: { scheme?: 'story' | 'annotation'; document?: string; parts?: OoxmlZipPart[] } = {}) {
  const scheme = options.scheme ?? 'story'
  const document = options.document ?? DOCUMENT
  const bytes = writeZipParts(options.parts ?? packageParts(header, document))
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
    expect(nextStories[0].model.content[3].content.at(-1).attrs).toMatchObject({ kind: 'numPages', cached: '3' })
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

  it('accepts the request envelope and retains the supported typed story model', () => {
    const plain = harness(PLAIN_HEADER)
    const baselineModel = plain.baselineModel
    expect(plain.baseline.blockIds).toEqual(['story-block-1'])
    expect((baselineModel as any).attrs.wordStories.stories[0].model).not.toBeNull()
    const result = plain.request({ op: 'story-field-author', scope: SCOPE, blockId: 'story-block-1',
      params: { kind: 'page' }, cached: '1', form: 'complex' })
    expect((result.model as any).attrs.wordStories.stories[0].model.content[0].content.at(-1).attrs).toMatchObject({ kind: 'page', cached: '1' })
    expect(result.plan.storyModelPreserved).toEqual([])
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

describe('TOC switch and field number-format expansion', () => {
  it('preserves tabs and line breaks only when requested, with independently measured page columns', () => {
    const document = DOCUMENT.replace('<w:t>Introduction</w:t>', '<w:t>Intro</w:t><w:tab/><w:t>A</w:t><w:br/><w:t>B</w:t>')
    for (const preserve of [false, true]) {
      const header = HEADER.replace('TOC \\o "1-2" \\z \\u', `TOC \\o "1-2"${preserve ? ' \\w \\x' : ''} \\z \\u`)
      const h = harness(header, { document })
      // Body tab runs remain opaque to the canonical layout adapter. Cache
      // derivation must not grant them a guessed physical page measurement.
      expect(() => projectSourceNumberingLayout(readZipParts(h.bytes), h.baselineModel)).toThrow(/not represented/)
      const cached = `${preserve ? 'Intro\tA\nB' : 'Intro A B'}\t1\nDetails\t2`
      const operation = { op: 'story-field-cache', scope: SCOPE, id: 'field-3', cached,
        binding: { revision: 'rev-1', derivation: 'recalculation' } }
      const measuredLayout = { version: 1 as const, revision: 'rev-1',
        sourceGeometryDigest: wordStoryFieldGeometryDigest(h.bytes), fields: [], chapters: [],
        tocPages: [{ heading: 1, page: 1 }, { heading: 2, page: 2 }] }
      const result = h.prepare(operation, { measuredLayout })
      expect(result.proof).toMatchObject({ level: 'derived', pageNumbersUnverified: false })
      expect(result.storyFields[0].fields.fields[2].cached).toBe(cached)
      expect(readZipParts(result.bytes).find(part => part.name === 'word/document.xml')!.data.toString()).toBe(document)
      expect(() => h.prepare({ ...operation, cached: cached.replace('Details\t2', 'Details\t9') }, { measuredLayout }))
        .toThrow(/page number does not match/)
      expect(fingerprint(h.bytes)).toBe(h.fingerprint)
    }
    const lineBreakOnly = harness(HEADER, { document: document.replace('<w:tab/>', '<w:t> </w:t>') })
    expect(projectSourceNumberingLayout(readZipParts(lineBreakOnly.bytes), lineBreakOnly.baselineModel).headings[0].label)
      .toBe('Intro A\nB')
    expect(parseTocInstruction('TOC \\w \\x \\* MERGEFORMAT')).toMatchObject({ preserveTabs: true, preserveLineBreaks: true })
    for (const instruction of ['TOC \\w \\w', 'TOC \\x "x"', 'TOC \\w extra',
      'TOC \\* MERGEFORMAT \\* CHARFORMAT', 'TOC \\* Hex']) {
      expect(() => parseTocInstruction(instruction)).toThrow()
    }
  })

  it('refuses semantic wrappers and page breaks rather than flattening selected headings', () => {
    for (const content of ['<w:r><w:br w:type="page"/><w:t>Introduction</w:t></w:r>',
      '<w:ins w:id="4"><w:r><w:t>Introduction</w:t></w:r></w:ins>',
      '<w:r><w:t>Introduction</w:t><w:sym w:font="Symbol" w:char="F061"/></w:r>']) {
      const parts = [{ name: 'word/document.xml',
        data: Buffer.from(DOCUMENT.replace('<w:r><w:t>Introduction</w:t></w:r>', content)) }]
      expect(() => deriveTocEntries(parts, { from: 1, to: 9 })).toThrow(/unmodeled/)
    }
  })

  it('keeps bookmark-scoped table entries within the marked paragraphs, not the entire table', () => {
    const p = (label: string) => `<w:p><w:pPr><w:pStyle w:val="Heading1"/></w:pPr><w:r><w:t>${label}</w:t></w:r></w:p>`
    const document = `<w:document xmlns:w="${W}"><w:body><w:tbl><w:tr><w:tc>${p('Outside')}` +
      `<w:bookmarkStart w:id="7" w:name="Scope"/>${p('Inside')}<w:bookmarkEnd w:id="7"/>` +
      `</w:tc><w:tc>${p('Neighbor')}</w:tc></w:tr></w:tbl></w:body></w:document>`
    const parts = [{ name: 'word/document.xml', data: Buffer.from(document) }]
    expect(deriveTocEntries(parts, { from: 1, to: 9, scopeBookmark: 'Scope' }))
      .toEqual([{ label: 'Inside', level: 1 }])
    const malformed = document.replace('<w:bookmarkEnd w:id="7"/>', '<w:bookmarkEnd w:id="7"/><w:bookmarkEnd w:id="7"/>')
    expect(() => deriveTocEntries([{ name: 'word/document.xml', data: Buffer.from(malformed) }],
      { from: 1, to: 9, scopeBookmark: 'Scope' })).toThrow(/malformed/)
  })

  it('rejects unsupported REF semantics and bounded scans that could hide a second target', () => {
    for (const tail of ['\\p', '\\n', '\\r', '\\w', '\\# "0.0"', '\\*', '\\h \\h', '\\* Upper garbage']) {
      const h = harness(HEADER.replace(' REF Target \\h ', ` REF Target ${tail} `))
      expect(() => h.prepare({ op: 'story-field-cache', scope: SCOPE, id: 'field-2', cached: 'Chapter One',
        binding: { revision: 'rev-1', derivation: 'reference' } })).toThrow(/switch|argument/)
      expect(fingerprint(h.bytes)).toBe(h.fingerprint)
    }
    expect(parseRefDisplaySwitch('REF "Target" \\* Upper \\* MERGEFORMAT')).toEqual({ caseFormat: 'Upper' })
    const parts = [{ name: 'word/document.xml', data: Buffer.from(DOCUMENT) },
      ...Array.from({ length: 128 }, (_, index) => ({ name: `word/story${index}.xml`, data: Buffer.from(`<w:hdr xmlns:w="${W}"/>`) }))]
    expect(() => deriveBookmarkText(parts, 'Target')).toThrow(/budget/)
  })

  it('verifies Hex caches with formatting modifiers while preserving original instructions', () => {
    const h = harness(HEADER.replace(' PAGE ', ' PAGE \\* Hex \\* MERGEFORMAT '))
    const result = h.prepare({ op: 'story-field-cache', scope: SCOPE, id: 'field-1', cached: '1F',
      binding: { revision: 'rev-1', derivation: 'layout' } }, { measuredLayout: {
      version: 1, revision: 'rev-1', sourceGeometryDigest: wordStoryFieldGeometryDigest(h.bytes),
      fields: [{ fieldId: 'field-1', cached: '1F', page: 31 }], tocPages: [], chapters: []
    } })
    expect(candidateHeader(result)).toContain(' PAGE \\* Hex \\* MERGEFORMAT ')
    expect(result.proof.level).toBe('trusted-layout')
    expect(fingerprint(h.bytes)).toBe(h.fingerprint)
  })

  it('permits NUMPAGES formats and unrelated PAGE story formats in chapter-bearing documents', () => {
    for (const numPages of [false, true]) {
      const header = HEADER.replace(' PAGE ', ` ${numPages ? 'NUMPAGES' : 'PAGE'} \\* Hex `)
      const firstSection = '<w:p><w:pPr><w:sectPr><w:headerReference w:type="default" r:id="h1"/></w:sectPr></w:pPr></w:p>'
      const document = DOCUMENT.replace('<w:sectPr>', `${firstSection}<w:sectPr><w:pgNumType w:chapStyle="1" w:chapSep="hyphen"/>`)
        .replace('<w:headerReference w:type="default" r:id="h1"/></w:sectPr></w:body>',
          '<w:headerReference w:type="default" r:id="h2"/></w:sectPr></w:body>')
      const parts = packageParts(header, document)
      parts.find(part => part.name.endsWith('document.xml.rels'))!.data = Buffer.from(
        `<Relationships xmlns="${RELS}"><Relationship Id="h1" Type="${R}/header" Target="header1.xml"/>` +
        `<Relationship Id="h2" Type="${R}/header" Target="${numPages ? 'header1.xml' : 'header2.xml'}"/></Relationships>`)
      parts.push({ name: 'word/header2.xml', data: Buffer.from(PLAIN_HEADER) })
      const h = harness(header, { document, parts })
      const result = h.prepare({ op: 'story-field-cache', scope: SCOPE, id: 'field-1', cached: 'A',
        binding: { revision: 'rev-1', derivation: 'layout' } }, { measuredLayout: {
        version: 1, revision: 'rev-1', sourceGeometryDigest: wordStoryFieldGeometryDigest(h.bytes),
        fields: [{ fieldId: 'field-1', cached: 'A', page: 10 }], tocPages: [], chapters: []
      } })
      expect(result.proof.level).toBe('trusted-layout')
      expect(readZipParts(result.bytes).find(part => part.name === 'word/document.xml')!.data.toString()).toBe(document)
    }
  })

  it('parses only the modeled TOC switches and refuses every other switch', () => {
    expect(parseTocInstruction(' TOC \\o "2-4" \\h \\z \\u '))
      .toEqual({ from: 2, to: 4, pageNumbers: true, separator: '\t' })
    expect(parseTocInstruction(' TOC \\n ')).toEqual({ from: 1, to: 9, pageNumbers: false, separator: '\t' })
    expect(parseTocInstruction(' TOC \\p " - " ')).toEqual({ from: 1, to: 9, pageNumbers: true, separator: ' - ' })
    expect(parseTocInstruction(' TOC ')).toEqual({ from: 1, to: 9, pageNumbers: true, separator: '\t' })
    expect(parseTocLevels(' TOC \\o "2-4" ')).toEqual({ from: 2, to: 4 })
    for (const bad of [' TOC \\l "1-3" ', ' TOC \\o "3-1" ',
      ' TOC \\p "" ', ' TOC \\* CardText ', ' TOC \\o "1-3" \\o "2-4" ', ' TOC text ',
      // Malformed forms of the new switches refuse rather than being approximated.
      ' TOC \\t Custom,1 ', ' TOC \\t "" ', ' TOC \\t "Custom" ', ' TOC \\t "Custom,0" ', ' TOC \\t "Custom,10" ',
      ' TOC \\t "Bad,Style,1" ', ' TOC \\t "One,1,One,2" ', ' TOC \\t "Custom,1" \\t "Other,2" ',
      ' TOC \\b ', ' TOC \\b "has space" ', ' TOC \\b 1bad ', ' TOC \\b One \\b Two ',
      ' TOC \\n 3-1 ', ' TOC \\n 0-2 ', ' TOC \\n a-b ', ' TOC \\n \\n ']) {
      expect(() => parseTocInstruction(bad)).toThrow()
    }
    // The new switches parse into the bounded projection.
    expect(parseTocInstruction(' TOC \\o "1-3" \\n 2-3 \\z \\u '))
      .toEqual({ from: 1, to: 3, pageNumbers: true, omitLevels: { from: 2, to: 3 }, separator: '\t' })
    expect(parseTocInstruction(' TOC \\t "Custom Head,1,Sidebar,2" \\z \\u '))
      .toEqual({ from: 1, to: 9, pageNumbers: true, separator: '\t',
        styleMappings: [{ style: 'Custom Head', level: 1 }, { style: 'Sidebar', level: 2 }] })
    expect(parseTocInstruction(' TOC \\b PartTwo \\z \\u '))
      .toEqual({ from: 1, to: 9, pageNumbers: true, separator: '\t', scopeBookmark: 'PartTwo' })
    expect(parseTocInstruction(' TOC \\b "PartTwo" '))
      .toEqual({ from: 1, to: 9, pageNumbers: true, separator: '\t', scopeBookmark: 'PartTwo' })
    expect(parseTocInstruction(' TOC \\n "2-4" '))
      .toEqual({ from: 1, to: 9, pageNumbers: true, omitLevels: { from: 2, to: 4 }, separator: '\t' })
  })

  it('projects a page-number-less TOC exactly and refuses an invented column', () => {
    const pageLess = harness(HEADER.replace('TOC \\o "1-2" \\z \\u', 'TOC \\n \\z \\u'))
    const result = pageLess.prepare({ op: 'story-field-cache', scope: SCOPE, id: 'field-3',
      cached: 'IntroductionDetails', binding: { revision: 'rev-1', derivation: 'recalculation' } })
    expect(result.proof).toEqual({ level: 'derived', derivation: 'recalculation',
      evidence: 'headings:2 page-numbers:omitted', pageNumbersUnverified: false })
    expect(() => pageLess.prepare({ op: 'story-field-cache', scope: SCOPE, id: 'field-3',
      cached: 'Introduction\t1Details\t2', binding: { revision: 'rev-1', derivation: 'recalculation' } }))
      .toThrow(/omits them/)
    expect(verifyTocProjection('IntroductionDetails', ['Introduction', 'Details'], { pageNumbers: false }))
      .toEqual({ pageNumbersUnverified: false })
    expect(() => verifyTocProjection('Introduction\t1Details\t2', ['Introduction', 'Details'], { pageNumbers: false }))
      .toThrow(/omits them/)
  })

  it('verifies a custom entry/page separator against the measured layout', () => {
    const separated = harness(HEADER.replace('TOC \\o "1-2" \\z \\u', 'TOC \\o "1-2" \\p " - "'))
    const measured = {
      version: 1 as const, revision: 'rev-1', sourceGeometryDigest: wordStoryFieldGeometryDigest(separated.bytes),
      fields: [], tocPages: [{ heading: 1, page: 1, displayNumber: '1' }, { heading: 2, page: 2, displayNumber: '2' }],
      chapters: []
    }
    const result = separated.prepare({ op: 'story-field-cache', scope: SCOPE, id: 'field-3',
      cached: 'Introduction - 1Details - 2', binding: { revision: 'rev-1', derivation: 'recalculation' } },
      { measuredLayout: measured })
    expect(result.proof).toMatchObject({ level: 'derived', derivation: 'recalculation', pageNumbersUnverified: false })
    expect(() => separated.prepare({ op: 'story-field-cache', scope: SCOPE, id: 'field-3',
      cached: 'Introduction\t1Details\t2', binding: { revision: 'rev-1', derivation: 'recalculation' } },
      { measuredLayout: measured })).toThrow(/page column|page number/)
    expect(() => verifyTocPageNumbers('Title - 4', ['Title'],
      [{ heading: 1, page: 4, displayNumber: '4' }], { separator: ' - ' })).not.toThrow()
    expect(() => verifyTocPageNumbers('Title\t4', ['Title'],
      [{ heading: 1, page: 4, displayNumber: '4' }], { separator: ' - ' })).toThrow(/page column/)
  })

  it('re-derives a format-switched PAGE value only from the raw measured number', () => {
    const switched = harness(HEADER.replace(' PAGE ', ' PAGE \\* ROMAN '))
    const operation = { op: 'story-field-cache', scope: SCOPE, id: 'field-1', cached: 'IV',
      binding: { revision: 'rev-1', derivation: 'layout' } }
    const measured = (page: number) => ({ version: 1 as const, revision: 'rev-1',
      sourceGeometryDigest: wordStoryFieldGeometryDigest(switched.bytes),
      fields: [{ fieldId: 'field-1', cached: 'IV', page }], tocPages: [], chapters: [] })
    const result = switched.prepare(operation, { measuredLayout: measured(4) })
    expect(result.proof.level).toBe('trusted-layout')
    expect(result.proof.derivation).toBe('layout')
    // A payload whose raw number does not format to the claimed value refuses.
    expect(() => switched.prepare(operation, { measuredLayout: measured(5) })).toThrow(/number-format switch/)
    // A legacy payload without the raw number cannot prove a switched field.
    expect(() => switched.prepare(operation, { layout: switched.layout('IV') })).toThrow(/no raw number/)
    // Without a format switch the payload stays authoritative as before.
    const plain = harness()
    expect(plain.prepare({ op: 'story-field-cache', scope: SCOPE, id: 'field-1', cached: '5',
      binding: { revision: 'rev-1', derivation: 'layout' } }, { layout: plain.layout('5') }).proof.level)
      .toBe('trusted-layout')
    // A format switch on a chapter-composite page refuses instead of dropping the captured chapter.
    const patched = structuredClone(switched.baselineModel) as any
    patched.attrs.wordSections.sections[0].pageNumberingChapter = { style: 1, separator: 'hyphen' }
    expect(() => switched.prepare(operation, { baselineModel: patched,
      expectedModelHash: hex(JSON.stringify(patched)), measuredLayout: measured(4) }))
      .toThrow(/chapter-composite/)
  })

  it('parses bounded field number-format switches and ignores no-op format switches', () => {
    expect(parseFieldNumberFormat(' PAGE \\* ROMAN ')).toBe('upperRoman')
    expect(parseFieldNumberFormat(' PAGE \\* roman ')).toBe('lowerRoman')
    expect(parseFieldNumberFormat(' PAGE \\* Arabic ')).toBe('decimal')
    expect(parseFieldNumberFormat(' PAGE \\* ALPHABETIC ')).toBe('upperLetter')
    expect(parseFieldNumberFormat(' PAGE \\* alphabetic ')).toBe('lowerLetter')
    expect(parseFieldNumberFormat(' PAGE \\* MERGEFORMAT ')).toBeNull()
    expect(parseFieldNumberFormat(' PAGE \\* CHARFORMAT ')).toBeNull()
    expect(parseFieldNumberFormat(' PAGE ')).toBeNull()
    expect(parseFieldNumberFormat(' PAGE \\* Hex ')).toBe('hex')
    expect(parseFieldNumberFormat(' PAGE \\* ROMAN \\* MERGEFORMAT ')).toBe('upperRoman')
    for (const bad of [' PAGE \\* Ordinal ', ' PAGE \\* CardText ', ' PAGE \\* ROMAN \\* roman ',
      'PAGE \\# "0.00"', 'PAGE \\*', 'PAGE \\* ROMAN junk', 'PAGE \\* ROMAN \\* ROMAN',
      'PAGE \\* MERGEFORMAT \\* CHARFORMAT', 'PAGE \\h', 'PAGE \\* Hex \\p']) {
      expect(() => parseFieldNumberFormat(bad)).toThrow()
    }
  })
})

describe('structured TOC selection, omission windows and multi-line caches', () => {
  const SCOPED_DOCUMENT = DOCUMENT.replace(
    `<w:p><w:pPr><w:pStyle w:val="Heading2"/></w:pPr><w:r><w:t>Details</w:t></w:r></w:p>`,
    `<w:p><w:bookmarkStart w:id="7" w:name="Scope"/><w:pPr><w:pStyle w:val="Heading2"/></w:pPr>` +
    `<w:r><w:t>Details</w:t></w:r><w:bookmarkEnd w:id="7"/></w:p>`)
  const STYLES = `<w:styles xmlns:w="${W}">` +
    `<w:style w:type="paragraph" w:styleId="Heading1"><w:name w:val="heading 1"/></w:style>` +
    `<w:style w:type="paragraph" w:styleId="Heading2"><w:name w:val="heading 2"/></w:style>` +
    `<w:style w:type="paragraph" w:styleId="CustomHead"><w:name w:val="Custom Head"/></w:style>` +
    `</w:styles>`
  const STYLED_DOCUMENT = DOCUMENT.replace(
    `<w:p><w:pPr><w:pStyle w:val="Heading2"/></w:pPr><w:r><w:t>Details</w:t></w:r></w:p>`,
    `<w:p><w:pPr><w:pStyle w:val="Heading2"/></w:pPr><w:r><w:t>Details</w:t></w:r></w:p>` +
    `<w:p><w:pPr><w:pStyle w:val="CustomHead"/></w:pPr><w:r><w:t>Sidebar</w:t></w:r></w:p>`)
  const styledParts = [
    { name: 'word/document.xml', data: Buffer.from(STYLED_DOCUMENT) },
    { name: 'word/styles.xml', data: Buffer.from(STYLES) }
  ]

  it('derives `\t`-mapped entries at their mapped level in addition to the window', () => {
    expect(deriveTocEntries(styledParts, { from: 1, to: 1 }))
      .toEqual([{ label: 'Introduction', level: 1 }])
    expect(deriveTocEntries(styledParts, { from: 1, to: 1, styleMappings: [{ style: 'Custom Head', level: 3 }] }))
      .toEqual([{ label: 'Introduction', level: 1 }, { label: 'Sidebar', level: 3 }])
    // The captured style id is an exact-match alias of the name; unknown names select nothing.
    expect(deriveTocEntries(styledParts, { from: 1, to: 1, styleMappings: [{ style: 'CustomHead', level: 3 }] }))
      .toEqual([{ label: 'Introduction', level: 1 }, { label: 'Sidebar', level: 3 }])
    expect(deriveTocEntries(styledParts, { from: 1, to: 1, styleMappings: [{ style: 'Unknown Style', level: 3 }] }))
      .toEqual([{ label: 'Introduction', level: 1 }])
    // Without a styles part the mapping cannot resolve and selects nothing extra.
    expect(deriveTocEntries([{ name: 'word/document.xml', data: Buffer.from(DOCUMENT) }],
      { from: 1, to: 1, styleMappings: [{ style: 'Custom Head', level: 3 }] }))
      .toEqual([{ label: 'Introduction', level: 1 }])
  })

  it('restricts entry collection to the `\b` bookmark span and refuses bad scopes', () => {
    const parts = [{ name: 'word/document.xml', data: Buffer.from(SCOPED_DOCUMENT) }]
    expect(deriveTocEntries(parts, { from: 1, to: 9, scopeBookmark: 'Scope' }))
      .toEqual([{ label: 'Details', level: 2 }])
    expect(deriveTocEntries(parts, { from: 1, to: 9, scopeBookmark: 'Target' }))
      .toEqual([])
    expect(() => deriveTocEntries(parts, { from: 1, to: 9, scopeBookmark: 'Missing' })).toThrow(/not present/)
    const duplicated = SCOPED_DOCUMENT.replace('<w:sectPr>',
      '<w:p><w:bookmarkStart w:id="8" w:name="Scope"/><w:bookmarkEnd w:id="8"/></w:p><w:sectPr>')
    expect(() => deriveTocEntries([{ name: 'word/document.xml', data: Buffer.from(duplicated) }],
      { from: 1, to: 9, scopeBookmark: 'Scope' })).toThrow(/ambiguous/)
    const open = SCOPED_DOCUMENT.replace('<w:bookmarkEnd w:id="7"/>', '')
    expect(() => deriveTocEntries([{ name: 'word/document.xml', data: Buffer.from(open) }],
      { from: 1, to: 9, scopeBookmark: 'Scope' })).toThrow(/unterminated/)
  })

  it('proves a bookmark-scoped TOC cache against the captured span only', () => {
    const scoped = harness(HEADER.replace('TOC \\o "1-2" \\z \\u', 'TOC \\o "1-2" \\b Scope \\z \\u'),
      { document: SCOPED_DOCUMENT })
    const result = scoped.prepare({ op: 'story-field-cache', scope: SCOPE, id: 'field-3',
      cached: 'Details\t2', binding: { revision: 'rev-1', derivation: 'recalculation' } })
    expect(result.proof).toEqual({ level: 'derived', derivation: 'recalculation',
      evidence: 'headings:1', pageNumbersUnverified: true })
    // The out-of-scope heading can never be part of this cache.
    expect(() => scoped.prepare({ op: 'story-field-cache', scope: SCOPE, id: 'field-3',
      cached: 'Introduction\t1Details\t2', binding: { revision: 'rev-1', derivation: 'recalculation' } }))
      .toThrow(/does not match the captured heading labels/)
  })

  it('verifies a ranged page-omission window per entry, with and without measurement', () => {
    const ranged = harness(HEADER.replace('TOC \\o "1-2" \\z \\u', 'TOC \\o "1-2" \\n 2-2 \\z \\u'))
    const operation = (cached: string) => ({ op: 'story-field-cache' as const, scope: SCOPE, id: 'field-3',
      cached, binding: { revision: 'rev-1', derivation: 'recalculation' as const } })
    // Level 2 omits its page column; level 1's column is reported unverified.
    const result = ranged.prepare(operation('Introduction\t1Details'))
    expect(result.proof).toMatchObject({ level: 'derived', derivation: 'recalculation', pageNumbersUnverified: true })
    // The omitted entry must not carry a column; the covered entry may (then fully verified by measurement).
    expect(() => ranged.prepare(operation('Introduction\t1Details\t2'))).toThrow(/omits them/)
    const measured = {
      version: 1 as const, revision: 'rev-1', sourceGeometryDigest: wordStoryFieldGeometryDigest(ranged.bytes),
      fields: [], chapters: [],
      tocPages: [{ heading: 1, page: 1, displayNumber: '1', level: 1 },
        { heading: 2, page: 2, displayNumber: '2', level: 2 }]
    }
    const verified = ranged.prepare(operation('Introduction\t1Details'), { measuredLayout: measured })
    expect(verified.proof).toMatchObject({ pageNumbersUnverified: false })
    // A payload level that disagrees with the derived selection refuses.
    expect(() => ranged.prepare(operation('Introduction\t1Details'), { measuredLayout: {
      ...measured, tocPages: [{ heading: 1, page: 1, displayNumber: '1', level: 1 },
        { heading: 2, page: 2, displayNumber: '2', level: 3 }] } }))
      .toThrow(/level does not match/)
    // Direct projection contract.
    expect(verifyTocStructuredProjection('A\t1B', [{ label: 'A', level: 1 }, { label: 'B', level: 2 }],
      { omitLevels: { from: 2, to: 2 } })).toEqual({ pageNumbersUnverified: true })
    expect(() => verifyTocStructuredProjection('A\t1B\t2',
      [{ label: 'A', level: 1 }, { label: 'B', level: 2 }], { omitLevels: { from: 2, to: 2 } })).toThrow(/omits them/)
    expect(verifyTocStructuredPageNumbers('A\t1B', [{ label: 'A', level: 1 }, { label: 'B', level: 2 }],
      [{ heading: 1, page: 1, displayNumber: '1' }, { heading: 2, page: 2, displayNumber: '2' }],
      { omitLevels: { from: 2, to: 2 } })).toBeUndefined()
  })

  it('verifies default-tab and multi-line TOC caches and mirrors them byte-exactly', () => {
    const { prepare, bytes, fingerprint: before } = harness()
    const measured = {
      version: 1 as const, revision: 'rev-1', sourceGeometryDigest: wordStoryFieldGeometryDigest(bytes),
      fields: [], chapters: [],
      tocPages: [{ heading: 1, page: 1, displayNumber: '1', level: 1 },
        { heading: 2, page: 2, displayNumber: '2', level: 2 }]
    }
    // A default-tab (`\t`) multi-entry cache verifies fully against the measured layout.
    const result = prepare({ op: 'story-field-cache', scope: SCOPE, id: 'field-3',
      cached: 'Introduction\t1Details\t2', binding: { revision: 'rev-1', derivation: 'recalculation' } },
      { measuredLayout: measured })
    expect(result.proof).toMatchObject({ level: 'derived', pageNumbersUnverified: false })
    // The mirror survives the candidate package: `<w:tab/>`, never raw control text.
    const headerXml = candidateHeader(result)
    expect(headerXml).toContain('<w:tab/>')
    expect(result.storyFields[0].fields.fields[2].cached).toBe('Introduction\t1Details\t2')
    // A wrong page number on any entry refuses.
    expect(() => prepare({ op: 'story-field-cache', scope: SCOPE, id: 'field-3',
      cached: 'Introduction\t1Details\t9', binding: { revision: 'rev-1', derivation: 'recalculation' } },
      { measuredLayout: measured })).toThrow(/page number does not match/)
    expect(fingerprint(bytes)).toBe(before)
    // Multi-line (`w:br`-separated) caches verify at the projection level…
    expect(verifyTocProjection('A\t1\nB\t2', ['A', 'B'])).toEqual({ pageNumbersUnverified: true })
    expect(verifyTocStructuredPageNumbers('A\t1\nB\t2', [{ label: 'A', level: 1 }, { label: 'B', level: 2 }],
      [{ heading: 1, page: 1, displayNumber: '1' }, { heading: 2, page: 2, displayNumber: '2' }])).toBeUndefined()
    expect(() => verifyTocPageNumbers('A\t1\nB\t2', ['A', 'B'],
      [{ heading: 1, page: 1 }, { heading: 2, page: 9 }])).toThrow(/page number does not match/)
    // …and both the package mirror (`fields.ts`) and the rich story model
    // boundary (`story-rich-authoring.ts`) round-trip `<w:br/>` inside the
    // cached field run end-to-end.
    const multiLineResult = prepare({ op: 'story-field-cache', scope: SCOPE, id: 'field-3',
      cached: 'Introduction\t1\nDetails\t2', binding: { revision: 'rev-1', derivation: 'recalculation' } },
      { measuredLayout: measured })
    expect(multiLineResult.proof).toMatchObject({ level: 'derived', pageNumbersUnverified: false })
    const multiLineHeaderXml = candidateHeader(multiLineResult)
    expect(multiLineHeaderXml).toContain('<w:tab/>')
    expect(multiLineHeaderXml).toContain('<w:br/>')
    expect(multiLineResult.storyFields[0].fields.fields[2].cached).toBe('Introduction\t1\nDetails\t2')
  })

  it('derives REF display switches deterministically from the bookmark text', () => {
    expect(parseRefDisplaySwitch(' REF Target ')).toBeNull()
    expect(parseRefDisplaySwitch(' REF Target \\* MERGEFORMAT ')).toBeNull()
    expect(parseRefDisplaySwitch(' REF Target \\h \\* Upper ')).toEqual({ caseFormat: 'Upper' })
    expect(parseRefDisplaySwitch(' REF Target \\* roman ')).toEqual({ numberFormat: 'lowerRoman' })
    expect(() => parseRefDisplaySwitch(' REF Target \\* Upper \\* roman ')).toThrow(/Ambiguous/)
    expect(() => parseRefDisplaySwitch(' REF Target \\* Ordinal ')).toThrow(/Unsupported/)
    expect(applyWordFieldCaseFormat('chapter one', 'Upper')).toBe('CHAPTER ONE')
    expect(applyWordFieldCaseFormat('Chapter One', 'Lower')).toBe('chapter one')
    expect(applyWordFieldCaseFormat('chapter one', 'FirstCap')).toBe('Chapter one')
    expect(applyWordFieldCaseFormat('chapter one', 'Caps')).toBe('Chapter One')

    const cased = harness(HEADER.replace(' REF Target \\h ', ' REF Target \\h \\* Upper '))
    const result = cased.prepare({ op: 'story-field-cache', scope: SCOPE, id: 'field-2',
      cached: 'CHAPTER ONE', binding: { revision: 'rev-1', derivation: 'reference' } })
    expect(result.proof).toEqual({ level: 'derived', derivation: 'reference',
      evidence: 'bookmark:Target \\* Upper', pageNumbersUnverified: false })
    expect(() => cased.prepare({ op: 'story-field-cache', scope: SCOPE, id: 'field-2',
      cached: 'Chapter One', binding: { revision: 'rev-1', derivation: 'reference' } }))
      .toThrow(/does not match the captured bookmark text/)

    // A number format is provable only against a bounded numeric target.
    const numericDocument = DOCUMENT.replace('<w:r><w:t>Chapter One</w:t></w:r>', '<w:r><w:t>5</w:t></w:r>')
    const numeric = harness(HEADER.replace(' REF Target \\h ', ' REF Target \\* roman '), { document: numericDocument })
    expect(numeric.prepare({ op: 'story-field-cache', scope: SCOPE, id: 'field-2', cached: 'v',
      binding: { revision: 'rev-1', derivation: 'reference' } }).proof).toMatchObject({ level: 'derived' })
    const nonNumeric = harness(HEADER.replace(' REF Target \\h ', ' REF Target \\* roman '))
    expect(() => nonNumeric.prepare({ op: 'story-field-cache', scope: SCOPE, id: 'field-2', cached: 'v',
      binding: { revision: 'rev-1', derivation: 'reference' } })).toThrow(/numeric bookmark target/)
  })
})
