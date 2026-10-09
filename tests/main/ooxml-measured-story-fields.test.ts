import { createHash } from 'crypto'
import { describe, expect, it } from 'vitest'
import { readZipParts, writeZipParts, type OoxmlZipPart } from '../../src/main/ooxml-zip'
import { importWordFidelity } from '../../src/main/word-fidelity'
import { importWordStoryFields } from '../../src/main/ooxml/fields'
import {
  prepareWordStoryFieldChange, verifyTocPageNumbers, wordStoryFieldGeometryDigest,
  type WordStoryFieldBaseline, type WordStoryFieldPreparationInput
} from '../../src/main/ooxml/story-field-preparation'
import { storyFieldBlockIdsForScheme } from '../../src/shared/word-story-fields'
import { isWordMeasuredLayout, type WordMeasuredLayout } from '../../src/shared/word-measured-layout'

const W = 'http://schemas.openxmlformats.org/wordprocessingml/2006/main'
const R = 'http://schemas.openxmlformats.org/officeDocument/2006/relationships'
const RELS = 'http://schemas.openxmlformats.org/package/2006/relationships'
const CT = 'http://schemas.openxmlformats.org/package/2006/content-types'
const hex = (value: Buffer | string) => createHash('sha256').update(value).digest('hex')

const DOCUMENT =
  `<w:document xmlns:w="${W}" xmlns:r="${R}"><w:body>` +
  `<w:p><w:pPr><w:pStyle w:val="Heading1"/></w:pPr><w:r><w:t>Introduction</w:t></w:r></w:p>` +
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
const TOC_FIELD =
  `<w:r><w:fldChar w:fldCharType="begin"/></w:r>` +
  `<w:r><w:instrText xml:space="preserve"> TOC \\o "1-2" \\z \\u </w:instrText></w:r>` +
  `<w:r><w:fldChar w:fldCharType="separate"/></w:r>` +
  `<w:r><w:t>Introduction</w:t></w:r><w:r><w:t xml:space="preserve">\t1</w:t></w:r>` +
  `<w:r><w:t>Details</w:t></w:r><w:r><w:t xml:space="preserve">\t2</w:t></w:r>` +
  `<w:r><w:fldChar w:fldCharType="end"/></w:r>`

const HEADER = `<w:hdr xmlns:w="${W}"><w:p><w:r><w:t>Page </w:t></w:r>${PAGE_FIELD}</w:p><w:p>${TOC_FIELD}</w:p></w:hdr>`

function packageParts(): OoxmlZipPart[] {
  return [
    { name: 'word/document.xml', data: Buffer.from(DOCUMENT) },
    { name: 'word/_rels/document.xml.rels',
      data: Buffer.from(`<Relationships xmlns="${RELS}"><Relationship Id="h1" Type="${R}/header" Target="header1.xml"/></Relationships>`) },
    { name: 'word/header1.xml', data: Buffer.from(HEADER) },
    { name: '[Content_Types].xml',
      data: Buffer.from(`<Types xmlns="${CT}"><Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/></Types>`) }
  ]
}

const SCOPE = { scope: 'story' as const, kind: 'header' as const, variant: 'default' as const, partName: 'word/header1.xml' }

function harness() {
  const bytes = writeZipParts(packageParts())
  const headerXml = readZipParts(bytes).find(part => part.name === 'word/header1.xml')!.data.toString('utf8')
  const blockIds = storyFieldBlockIdsForScheme(2, 'story', 'header', 'default')
  const baseline: WordStoryFieldBaseline = { scope: SCOPE, blockIds, fields: importWordStoryFields(headerXml, blockIds) }
  const baselineModel = importWordFidelity(bytes)
  const base: Omit<WordStoryFieldPreparationInput, 'operation'> = {
    documentId: 'doc-1', sequence: 1, nonce: 'nonce-00000001',
    sourceBytes: bytes, expectedPackageHash: hex(bytes),
    baselineModel, expectedModelHash: hex(JSON.stringify(baselineModel)),
    stories: [baseline], currentRevision: 'rev-1'
  }
  const measured = (overrides: Partial<WordMeasuredLayout> = {}): WordMeasuredLayout => ({
    version: 1, revision: 'rev-1', sourceGeometryDigest: wordStoryFieldGeometryDigest(bytes),
    fields: [{ fieldId: 'field-1', cached: '7' }],
    tocPages: [{ heading: 1, page: 1 }, { heading: 2, page: 2 }],
    chapters: [], ...overrides
  })
  return {
    bytes, measured,
    prepare: (operation: unknown, extra: Partial<WordStoryFieldPreparationInput> = {}) =>
      prepareWordStoryFieldChange({ ...base, operation, ...extra } as WordStoryFieldPreparationInput)
  }
}

const cacheOp = (id: string, cached: string, derivation: 'layout' | 'recalculation') => ({
  op: 'story-field-cache', scope: SCOPE, id, cached, binding: { revision: 'rev-1', derivation }
})

describe('measured layout PAGE refresh', () => {
  it('refreshes PAGE from the shared measured-layout payload with a trusted-layout proof', () => {
    const { prepare, measured } = harness()
    const result = prepare(cacheOp('field-1', '7', 'layout'), { measuredLayout: measured() })
    expect(result.proof).toEqual({
      level: 'trusted-layout', derivation: 'layout', evidence: 'layout:rev-1',
      revision: 'rev-1', sourceGeometryDigest: measured().sourceGeometryDigest
    })
    expect(result.requiresTrustedLayout).toBe(true)
    expect(result.plan.changedParts).toEqual(['word/header1.xml'])
  })

  it('accepts legacy and measured payloads only when they agree', () => {
    const { prepare, measured, bytes } = harness()
    const legacy = { revision: 'rev-1', sourceGeometryDigest: wordStoryFieldGeometryDigest(bytes),
      fields: [{ fieldId: 'field-1', cached: '7' }] }
    const agreed = prepare(cacheOp('field-1', '7', 'layout'), { layout: legacy, measuredLayout: measured() })
    expect(agreed.proof.level).toBe('trusted-layout')
    const conflict = { ...legacy, fields: [{ fieldId: 'field-1', cached: '9' }] }
    expect(() => prepare(cacheOp('field-1', '7', 'layout'), { layout: conflict, measuredLayout: measured() }))
      .toThrow(/conflict/)
  })

  it('refuses stale revisions, foreign geometry, missing measurements and invalid payloads', () => {
    const { prepare, measured, bytes } = harness()
    expect(() => prepare(cacheOp('field-1', '7', 'layout'),
      { measuredLayout: measured({ revision: 'rev-2' }) })).toThrow(/revision/)
    expect(() => prepare(cacheOp('field-1', '7', 'layout'),
      { measuredLayout: measured({ sourceGeometryDigest: 'sha256:' + 'b'.repeat(64) }) })).toThrow(/geometry/)
    expect(() => prepare(cacheOp('field-1', '7', 'layout'),
      { measuredLayout: measured({ fields: [] }) })).toThrow(/no measurement/)
    expect(() => prepare(cacheOp('field-1', '9', 'layout'),
      { measuredLayout: measured() })).toThrow(/does not match the trusted layout/)
    expect(() => prepare(cacheOp('field-1', '7', 'layout'),
      { measuredLayout: { ...measured(), version: 2 } as never })).toThrow(/Invalid Word measured layout/)
    // The legacy path alone still works and binds the same geometry.
    const legacyOnly = prepare(cacheOp('field-1', '7', 'layout'), {
      layout: { revision: 'rev-1', sourceGeometryDigest: wordStoryFieldGeometryDigest(bytes),
        fields: [{ fieldId: 'field-1', cached: '7' }] }
    })
    expect(legacyOnly.proof.level).toBe('trusted-layout')
    expect(isWordMeasuredLayout(measured())).toBe(true)
  })
})

describe('measured TOC page-number verification', () => {
  const TOC_CACHED = 'Introduction\t1Details\t2'

  it('upgrades a TOC refresh to fully verified when measured pages match', () => {
    const { prepare, measured } = harness()
    const result = prepare(cacheOp('field-2', TOC_CACHED, 'recalculation'), { measuredLayout: measured() })
    expect(result.proof).toEqual({ level: 'derived', derivation: 'recalculation',
      evidence: 'headings:2 toc-pages:2', pageNumbersUnverified: false })
  })

  it('stays honestly unverified without a measured payload', () => {
    const { prepare } = harness()
    const result = prepare(cacheOp('field-2', TOC_CACHED, 'recalculation'))
    expect(result.proof).toEqual({ level: 'derived', derivation: 'recalculation',
      evidence: 'headings:2', pageNumbersUnverified: true })
  })

  it('refuses measured pages that mismatch, under-cover or come from a stale layout', () => {
    const { prepare, measured } = harness()
    expect(() => prepare(cacheOp('field-2', TOC_CACHED, 'recalculation'),
      { measuredLayout: measured({ tocPages: [{ heading: 1, page: 1 }, { heading: 2, page: 9 }] }) }))
      .toThrow(/page number does not match the measured layout/)
    expect(() => prepare(cacheOp('field-2', TOC_CACHED, 'recalculation'),
      { measuredLayout: measured({ tocPages: [{ heading: 1, page: 1 }] }) }))
      .toThrow(/do not cover the captured headings/)
    expect(() => prepare(cacheOp('field-2', TOC_CACHED, 'recalculation'),
      { measuredLayout: measured({ revision: 'rev-old' }) })).toThrow(/revision/)
  })
})

describe('verifyTocPageNumbers', () => {
  const labels = ['Introduction', 'Details']
  it('verifies each tab column against the measured page and refuses gaps', () => {
    expect(() => verifyTocPageNumbers('Introduction\t1Details\t2', labels,
      [{ heading: 1, page: 1 }, { heading: 2, page: 2 }])).not.toThrow()
    expect(() => verifyTocPageNumbers('Introduction\t1Details', labels,
      [{ heading: 1, page: 1 }, { heading: 2, page: 2 }])).toThrow(/page column/)
    expect(() => verifyTocPageNumbers('Introduction\t1Details\t2', labels,
      [{ heading: 1, page: 1 }, { heading: 3, page: 2 }])).toThrow(/Invalid Word measured TOC pages/)
    expect(() => verifyTocPageNumbers('Introduction\t1Details\t2', labels,
      [{ heading: 1, page: 1 }, { heading: 2, page: 2 }, { heading: 2, page: 3 }] as never))
      .toThrow(/Invalid Word measured TOC pages/)
    expect(() => verifyTocPageNumbers('Introduction\t3Details\t2', labels,
      [{ heading: 1, page: 1 }, { heading: 2, page: 2 }])).toThrow(/does not match/)
  })
})
