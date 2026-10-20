import { describe, expect, it } from 'vitest'
import { createHash } from 'node:crypto'
import {
  addWordCommentReply, importWordAnnotations, nextCommentParaId, resolveWordRevision
} from '../../src/main/ooxml/annotations'
import {
  acknowledgeCanonicalWordCatalogPreparation, applyWordCatalogOperation, prepareCanonicalWordCatalogChange
} from '../../src/main/ooxml/annotation-preparation'
import { writeZipParts } from '../../src/main/ooxml-zip'
import { importWordFidelity } from '../../src/main/word-fidelity'
import { isWordAnnotations } from '../../src/shared/ooxml-annotations'

const W = 'http://schemas.openxmlformats.org/wordprocessingml/2006/main'
const W14 = 'http://schemas.microsoft.com/office/word/2010/wordml'
const W15 = 'http://schemas.microsoft.com/office/word/2012/wordml'
const TYPES = 'http://schemas.openxmlformats.org/package/2006/content-types'
const RELS = 'http://schemas.openxmlformats.org/package/2006/relationships'
const OFFICE = 'http://schemas.openxmlformats.org/officeDocument/2006/relationships'
const doc = (body: string) => `<w:document xmlns:w="${W}"><w:body>${body}</w:body></w:document>`
const ids = ['block-1', 'block-2', 'block-3']
const sha256hex = (value: Buffer | string): string => createHash('sha256').update(value).digest('hex')

/** Minimal verified package for the full canonical preparation path. */
const packageWith = (body: string): Buffer => writeZipParts([
  { name: 'word/document.xml', data: Buffer.from(doc(body)) },
  { name: '_rels/.rels', data: Buffer.from(
    `<Relationships xmlns="${RELS}"><Relationship Id="doc" Type="${OFFICE}/officeDocument" Target="word/document.xml"/></Relationships>`) },
  { name: '[Content_Types].xml', data: Buffer.from(
    `<Types xmlns="${TYPES}"><Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/></Types>`) }
])

const row = (text: string, marker = '') =>
  `<w:tr>${marker}<w:tc><w:p><w:r><w:t>${text}</w:t></w:r></w:p></w:tc></w:tr>`
const cell = (text: string, marker = '') => `<w:tc>${marker}<w:p><w:r><w:t>${text}</w:t></w:r></w:p></w:tc>`

it.each(['accept', 'reject'] as const)('prepares exact valid section geometry on snapshot %s', action => {
  const margins = '<w:pgMar w:top="1440" w:bottom="1440" w:left="1440" w:right="1440"/>'
  const bytes = packageWith('<w:p><w:r><w:t>Section body</w:t></w:r></w:p>' +
    '<w:sectPr><w:pgSz w:w="11906" w:h="16838"/>' + margins +
    '<w:sectPrChange w:id="4" w:author="Ann"><w:sectPr><w:pgSz w:w="12240" w:h="15840"/>' +
    margins + '</w:sectPr></w:sectPrChange></w:sectPr>')
  const baseline = importWordFidelity(bytes) as any
  const revision = baseline.attrs.wordAnnotations.revisions.find((entry: any) => entry.kind === 'section-format')
  const prepared = prepareCanonicalWordCatalogChange({
    documentId: 'doc-section', sequence: 1, nonce: 'section-geometry-nonce', sourceBytes: bytes,
    baselineModel: baseline, expectedPackageHash: sha256hex(bytes),
    expectedModelHash: sha256hex(JSON.stringify(baseline)),
    operation: { op: 'revision-resolve', id: revision.id, action }
  })
  const expected = action === 'reject' ? { width: 12240, height: 15840 } : { width: 11906, height: 16838 }
  expect((prepared.targetModel.attrs as any).wordPageLayout).toMatchObject(expected)
  expect((prepared.targetModel.attrs as any).wordSections.sections[0].layout).toMatchObject(expected)
  expect((importWordFidelity(prepared.candidateBytes).attrs as any).wordPageLayout).toMatchObject(expected)
  expect(prepared.plan.targetModelHash).toBe(sha256hex(JSON.stringify(prepared.targetModel)))
})

describe('structural insertion and deletion revisions', () => {
  const twoRows = `<w:tbl><w:tblPr/><w:tr><w:trPr><w:ins w:id="1" w:author="Ann" w:date="2026-01-01T00:00:00Z"/></w:trPr><w:tc><w:p><w:r><w:t>A</w:t></w:r></w:p></w:tc></w:tr><w:tr><w:tc><w:p><w:r><w:t>B</w:t></w:r></w:p></w:tc></w:tr></w:tbl>`

  it('proves an inserted table row and resolves it against its own row', () => {
    const source = doc(twoRows)
    expect(importWordAnnotations(source, null, [ids[0]]).revisions).toMatchObject([
      { kind: 'row-insert', readOnly: false }
    ])
    // Accept keeps the row and drops only the marker.
    const accepted = resolveWordRevision(source, '1', 'accept')
    expect(accepted).toContain('>A<')
    expect(accepted).not.toContain('w:ins')
    expect(importWordAnnotations(accepted, null, [ids[0]]).revisions).toEqual([])
    // Reject drops the inserted row itself.
    const rejected = resolveWordRevision(source, '1', 'reject')
    expect(rejected).not.toContain('>A<')
    expect(rejected).toContain('>B<')
    expect(importWordAnnotations(rejected, null, [ids[0]]).revisions).toEqual([])
  })

  it('proves a deleted table row and refuses to empty its table', () => {
    const source = doc(twoRows.replace('w:ins w:id="1"', 'w:del w:id="1"'))
    expect(importWordAnnotations(source, null, [ids[0]]).revisions).toMatchObject([
      { kind: 'row-delete', readOnly: false }
    ])
    expect(resolveWordRevision(source, '1', 'accept')).not.toContain('>A<')
    expect(resolveWordRevision(source, '1', 'reject')).not.toContain('w:del')
    const onlyRow = doc(twoRows.replace(row('B'), '').replace('w:ins w:id="1"', 'w:del w:id="1"'))
    expect(importWordAnnotations(onlyRow, null, [ids[0]]).revisions[0].readOnly).toBe(false)
    expect(() => resolveWordRevision(onlyRow, '1', 'accept')).toThrow(/empty table/)
  })

  it('proves inserted and deleted table cells', () => {
    const twoCells = `<w:tbl><w:tr>${cell('A', '<w:tcPr><w:cellIns w:id="2" w:author="Ann"/></w:tcPr>')}${cell('B')}</w:tr></w:tbl>`
    const source = doc(twoCells)
    expect(importWordAnnotations(source, null, [ids[0]]).revisions).toMatchObject([
      { kind: 'cell-insert', readOnly: false }
    ])
    const accepted = resolveWordRevision(source, '2', 'accept')
    expect(accepted).toContain('>A<')
    expect(accepted).not.toContain('cellIns')
    const rejected = resolveWordRevision(source, '2', 'reject')
    expect(rejected).not.toContain('>A<')
    expect(rejected).toContain('>B<')
    const single = doc(`<w:tbl><w:tr>${cell('A', '<w:tcPr><w:cellDel w:id="2"/></w:tcPr>')}</w:tr></w:tbl>`)
    expect(importWordAnnotations(single, null, [ids[0]]).revisions[0].readOnly).toBe(false)
    expect(() => resolveWordRevision(single, '2', 'accept')).toThrow(/empty row/)
    expect(resolveWordRevision(single, '2', 'reject')).not.toContain('cellDel')
  })

  it('proves a paragraph-mark insertion and merges the adjacent paragraphs on reject', () => {
    const source = doc('<w:p><w:pPr><w:rPr><w:ins w:id="3" w:author="Ann"/></w:rPr></w:pPr><w:r><w:t>X</w:t></w:r></w:p><w:p><w:r><w:t>Y</w:t></w:r></w:p>')
    const twoIds = ids.slice(0, 2)
    expect(importWordAnnotations(source, null, twoIds).revisions).toMatchObject([
      { kind: 'paragraph-mark-insert', readOnly: false }
    ])
    const accepted = resolveWordRevision(source, '3', 'accept')
    expect(accepted).toContain('>X<')
    expect(accepted).toContain('>Y<')
    expect(accepted).not.toContain('w:ins')
    expect(importWordAnnotations(accepted, null, twoIds).revisions).toEqual([])
    // Rejecting an inserted paragraph mark merges the two paragraphs: the
    // following sibling's inline content lands inside the owner, which keeps
    // its own (cleaned) properties, and the emptied sibling disappears.
    const rejected = resolveWordRevision(source, '3', 'reject')
    expect(rejected).toContain('>X<')
    expect(rejected).toContain('>Y<')
    expect(rejected).not.toContain('w:ins')
    expect(rejected.match(/<w:p[ >]/g)?.length).toBe(1)
    expect(rejected).toContain('<w:p><w:pPr><w:rPr></w:rPr></w:pPr><w:r><w:t>X</w:t></w:r><w:r><w:t>Y</w:t></w:r></w:p>')
    expect(importWordAnnotations(rejected, null, twoIds.slice(0, 1)).revisions).toEqual([])
    // Accepting a deleted paragraph mark merges the same proven way.
    const deleted = doc('<w:p><w:pPr><w:rPr><w:del w:id="3" w:author="Ann"/></w:rPr></w:pPr><w:r><w:t>X</w:t></w:r></w:p><w:p><w:r><w:t>Y</w:t></w:r></w:p>')
    expect(importWordAnnotations(deleted, null, twoIds).revisions).toMatchObject([
      { kind: 'paragraph-mark-delete', readOnly: false }
    ])
    const merged = resolveWordRevision(deleted, '3', 'accept')
    expect(merged).toMatch(/<w:t>X<\/w:t><\/w:r><w:r><w:t>Y<\/w:t><\/w:r>/)
    expect(merged).not.toContain('w:del')
    // Rejecting the deletion only drops the marker; both paragraphs survive.
    const kept = resolveWordRevision(deleted, '3', 'reject')
    expect(kept.match(/<w:p[ >]/g)?.length).toBe(2)
    expect(kept).not.toContain('w:del')
  })

  it('keeps ambiguous paragraph-mark merges fail-closed', () => {
    const twoIds = ids.slice(0, 2)
    // Different surviving paragraph properties: no proven merge target.
    const mismatched = doc('<w:p><w:pPr><w:pStyle w:val="A"/><w:rPr><w:ins w:id="3"/></w:rPr></w:pPr><w:r><w:t>X</w:t></w:r></w:p><w:p><w:pPr><w:pStyle w:val="B"/></w:pPr><w:r><w:t>Y</w:t></w:r></w:p>')
    expect(importWordAnnotations(mismatched, null, twoIds).revisions).toMatchObject([
      { kind: 'paragraph-mark-insert', readOnly: false, resolvableActions: ['accept'] }
    ])
    expect(resolveWordRevision(mismatched, '3', 'accept')).toContain('>X<')
    expect(() => resolveWordRevision(mismatched, '3', 'reject')).toThrow(/read-only|adjacent paragraphs/)
    // A section boundary between the paragraphs refuses.
    const sectioned = doc('<w:p><w:pPr><w:rPr><w:ins w:id="3"/></w:rPr></w:pPr><w:r><w:t>X</w:t></w:r></w:p><w:p><w:pPr><w:sectPr/></w:pPr><w:r><w:t>Y</w:t></w:r></w:p>')
    expect(importWordAnnotations(sectioned, null, twoIds).revisions).toMatchObject([
      { kind: 'paragraph-mark-insert', readOnly: false, resolvableActions: ['accept'] }
    ])
    expect(() => resolveWordRevision(sectioned, '3', 'reject')).toThrow(/read-only|sectPr|adjacent/)
    // No following paragraph at all refuses.
    const last = doc('<w:p><w:r><w:t>Y</w:t></w:r></w:p><w:p><w:pPr><w:rPr><w:ins w:id="3"/></w:rPr></w:pPr><w:r><w:t>X</w:t></w:r></w:p>')
    expect(importWordAnnotations(last, null, twoIds).revisions).toMatchObject([
      { kind: 'paragraph-mark-insert', readOnly: false, resolvableActions: ['accept'] }
    ])
    expect(() => resolveWordRevision(last, '3', 'reject')).toThrow(/read-only|adjacent/)
    // A competing revision on the owner refuses the merge but keeps the
    // marker-only direction provable.
    const competing = doc('<w:p><w:pPr><w:rPr><w:ins w:id="3"/><w:del w:id="4"/></w:rPr></w:pPr><w:r><w:t>X</w:t></w:r></w:p><w:p><w:r><w:t>Y</w:t></w:r></w:p>')
    expect(importWordAnnotations(competing, null, twoIds).revisions).toMatchObject([
      { kind: 'paragraph-mark-insert', readOnly: false, resolvableActions: ['accept'] },
      { kind: 'paragraph-mark-delete', readOnly: false, resolvableActions: ['reject'] }
    ])
    expect(resolveWordRevision(competing, '3', 'accept')).toContain('>Y<')
    expect(() => resolveWordRevision(competing, '3', 'reject')).toThrow(/competes with other tracked changes/)
  })

  it('keeps competing, nested or oddly placed markers fail-closed in the drop direction', () => {
    // Competing markers on one row: keeping the row drops only the marker and
    // stays provable; dropping the row is preserved read-only.
    const competing = doc(`<w:tbl><w:tr><w:trPr><w:ins w:id="1"/><w:del w:id="9"/></w:trPr><w:tc><w:p><w:r><w:t>A</w:t></w:r></w:p></w:tc></w:tr></w:tbl>`)
    expect(importWordAnnotations(competing, null, [ids[0]]).revisions).toMatchObject([
      { kind: 'row-insert', readOnly: false, resolvableActions: ['accept'] },
      { kind: 'row-delete', readOnly: false, resolvableActions: ['reject'] }
    ])
    expect(resolveWordRevision(competing, '1', 'accept')).not.toContain('w:id="1"')
    expect(resolveWordRevision(competing, '9', 'reject')).not.toContain('w:id="9"')
    expect(() => resolveWordRevision(competing, '1', 'reject')).toThrow(/read-only/)
    expect(() => resolveWordRevision(competing, '9', 'accept')).toThrow(/read-only/)
    // A row carrying a nested cell marker never owns the row exactly; the cell
    // marker still owns its own cell.
    const nested = doc(`<w:tbl><w:tr><w:trPr><w:ins w:id="1"/></w:trPr><w:tc><w:tcPr><w:cellDel w:id="2"/></w:tcPr><w:p><w:r><w:t>A</w:t></w:r></w:p></w:tc><w:tc><w:p><w:r><w:t>B</w:t></w:r></w:p></w:tc></w:tr></w:tbl>`)
    expect(importWordAnnotations(nested, null, [ids[0]]).revisions).toMatchObject([
      { kind: 'row-insert', readOnly: false, resolvableActions: ['accept'] },
      { kind: 'cell-delete', readOnly: false }
    ])
    expect(() => resolveWordRevision(nested, '1', 'reject')).toThrow(/read-only/)
    expect(resolveWordRevision(nested, '1', 'accept')).not.toContain('<w:ins w:id="1"')
    expect(resolveWordRevision(nested, '2', 'accept')).not.toContain('>A<')
    // A row marker inside a cell properties container never owns a row.
    const misplaced = doc(`<w:tbl><w:tr><w:tc><w:tcPr><w:ins w:id="1"/></w:tcPr><w:p/></w:tc></w:tr></w:tbl>`)
    expect(importWordAnnotations(misplaced, null, [ids[0]]).revisions[0].readOnly).toBe(true)
    // Nonempty markers carry content and are never structural.
    const nonempty = doc(`<w:tbl><w:tr><w:trPr><w:ins w:id="1"><w:r><w:t>Z</w:t></w:r></w:ins></w:trPr><w:tc><w:p/></w:tc></w:tr><w:tr><w:tc><w:p/></w:tc></w:tr></w:tbl>`)
    expect(importWordAnnotations(nonempty, null, [ids[0]]).revisions[0].readOnly).toBe(true)
  })

  it('resolves compound numbering revisions atomically with their snapshot', () => {
    // A `w:numberingChange` backed by a full `w:pPrChange` snapshot: accept
    // keeps the current numbering and drops both records; reject restores the
    // exact previous paragraph properties (prior `w:numPr` included).
    const source = doc('<w:p><w:pPr><w:numPr><w:ilvl w:val="1"/><w:numId w:val="9"/>' +
      '<w:numberingChange w:id="5" w:author="Ann" w:original="1."/></w:numPr>' +
      '<w:spacing w:after="120"/>' +
      '<w:pPrChange w:id="6" w:author="Ann"><w:pPr><w:numPr><w:ilvl w:val="0"/><w:numId w:val="4"/></w:numPr>' +
      '<w:spacing w:after="120"/></w:pPr></w:pPrChange></w:pPr><w:r><w:t>Item</w:t></w:r></w:p>')
    const revisions = importWordAnnotations(source, null, [ids[0]]).revisions
    expect(revisions).toMatchObject([
      { kind: 'numbering', readOnly: false, pairedSourceId: '6' },
      { kind: 'paragraph-format', readOnly: false, pairedSourceId: '5' }
    ])
    expect(revisions.every(revision => revision.resolvableActions === undefined)).toBe(true)
    // Accept drops both records and keeps the current numbering.
    const accepted = resolveWordRevision(source, '5', 'accept')
    expect(accepted).toContain('w:numId w:val="9"')
    expect(accepted).not.toContain('numberingChange')
    expect(accepted).not.toContain('pPrChange')
    expect(accepted).toContain('<w:spacing w:after="120"/>')
    expect(importWordAnnotations(accepted, null, [ids[0]]).revisions).toEqual([])
    // Resolving through the snapshot identity is the same atomic resolution.
    expect(resolveWordRevision(source, '6', 'accept')).toBe(accepted)
    // Reject restores the exact previous properties and drops both records.
    const rejected = resolveWordRevision(source, '5', 'reject')
    expect(rejected).toContain('w:numId w:val="4"')
    expect(rejected).toContain('w:ilvl w:val="0"')
    expect(rejected).toContain('<w:spacing w:after="120"/>')
    expect(rejected).not.toContain('numberingChange')
    expect(rejected).not.toContain('pPrChange')
    expect(rejected).not.toContain('w:numId w:val="9"')
    expect(resolveWordRevision(source, '6', 'reject')).toBe(rejected)
    expect(importWordAnnotations(rejected, null, [ids[0]]).revisions).toEqual([])
  })

  it('keeps a bare numbering marker accept-only and fails compound proof closed', () => {
    // Only the `@w:original` display label survives in a bare marker: accept
    // is exact, reject can never reconstruct the previous numbering.
    const bare = doc('<w:p><w:pPr><w:numPr><w:ilvl w:val="1"/><w:numId w:val="9"/>' +
      '<w:numberingChange w:id="5" w:author="Ann" w:original="1."/></w:numPr></w:pPr><w:r><w:t>Item</w:t></w:r></w:p>')
    expect(importWordAnnotations(bare, null, [ids[0]]).revisions).toMatchObject([
      { kind: 'numbering', readOnly: false, resolvableActions: ['accept'] }
    ])
    expect(resolveWordRevision(bare, '5', 'accept')).not.toContain('numberingChange')
    expect(() => resolveWordRevision(bare, '5', 'reject')).toThrow(/display label/)
    // A snapshot whose non-numbering core differs from the current properties
    // is not a proven companion: both records degrade to accept-only/read-only.
    const drifted = doc('<w:p><w:pPr><w:numPr><w:numId w:val="9"/><w:numberingChange w:id="5"/></w:numPr>' +
      '<w:spacing w:after="120"/>' +
      '<w:pPrChange w:id="6"><w:pPr><w:numPr><w:numId w:val="4"/></w:numPr><w:spacing w:after="240"/></w:pPr></w:pPrChange></w:pPr><w:r><w:t>Item</w:t></w:r></w:p>')
    // Neither record can be attributed safely on its own (the marker competes
    // with the unattributable snapshot in the same paragraph), so both stay
    // fully read-only.
    expect(importWordAnnotations(drifted, null, [ids[0]]).revisions).toMatchObject([
      { kind: 'numbering', readOnly: true },
      { kind: 'paragraph-format', readOnly: true }
    ])
    expect(() => resolveWordRevision(drifted, '5', 'accept')).toThrow(/read-only/)
    expect(() => resolveWordRevision(drifted, '5', 'reject')).toThrow(/read-only|display label/)
    // A competing record anywhere in the paragraph defeats the compound proof.
    const competing = doc('<w:p><w:pPr><w:numPr><w:numId w:val="9"/><w:numberingChange w:id="5"/></w:numPr>' +
      '<w:pPrChange w:id="6"><w:pPr><w:numPr><w:numId w:val="4"/></w:numPr></w:pPr></w:pPrChange></w:pPr>' +
      '<w:r><w:rPr><w:rPrChange w:id="7"><w:rPr/></w:rPrChange></w:rPr><w:t>Item</w:t></w:r></w:p>')
    expect(importWordAnnotations(competing, null, [ids[0]]).revisions).toMatchObject([
      { kind: 'numbering', readOnly: true },
      { kind: 'paragraph-format', readOnly: true },
      { kind: 'run-format', readOnly: false }
    ])
    expect(() => resolveWordRevision(competing, '5', 'accept')).toThrow(/read-only/)
  })

  it('resolves compound histories: snapshots coexisting with run and structural revisions', () => {
    // A cell merge (vMerge) captured by `w:tcPrChange` coexists with a
    // run-level insertion and a paragraph-mark insertion; each history keeps
    // its own identity and resolves independently.
    const source = doc(
      '<w:tbl><w:tr>' +
      `<w:tc><w:tcPr><w:tcW w:w="100"/><w:vMerge/>` +
      '<w:tcPrChange w:id="10" w:author="Ann"><w:tcPr><w:tcW w:w="100"/></w:tcPr></w:tcPrChange></w:tcPr>' +
      '<w:p><w:pPr><w:rPr><w:ins w:id="11"/></w:rPr></w:pPr><w:r><w:t>A</w:t></w:r><w:ins w:id="12"><w:r><w:t>B</w:t></w:r></w:ins></w:p>' +
      '</w:tc>' +
      '<w:tc><w:p><w:r><w:t>C</w:t></w:r></w:p></w:tc>' +
      '</w:tr></w:tbl>' +
      '<w:p><w:r><w:t>D</w:t></w:r></w:p>')
    const revisions = importWordAnnotations(source, null, [ids[0], ids[1]]).revisions
    expect(revisions.map(revision => revision.kind)).toEqual(['cell-format', 'paragraph-mark-insert', 'insert'])
    expect(revisions.every(revision => !revision.readOnly)).toBe(true)
    // Reject restores the previous cell properties exactly (the merge is
    // undone) while the run and mark histories stay pending.
    const rejected = resolveWordRevision(source, '10', 'reject')
    expect(rejected).not.toContain('w:vMerge')
    expect(rejected).not.toContain('tcPrChange')
    expect(rejected).toContain('<w:ins w:id="12"')
    expect(rejected).toContain('<w:ins w:id="11"')
    // Accept keeps the merge and drops only the snapshot record.
    const accepted = resolveWordRevision(source, '10', 'accept')
    expect(accepted).toContain('w:vMerge')
    expect(accepted).not.toContain('tcPrChange')
    // The paragraph mark merges the absorbed paragraph into the cell's
    // paragraph: the run-level insertion inside the owner defeats the merge
    // proof, so the mark stays keep-only.
    expect(revisions[1].resolvableActions).toEqual(['accept'])
  })

  it('resolves proven structural revisions atomically through the catalog bridge', () => {
    const parts = [
      { name: 'word/document.xml', data: Buffer.from(doc(twoRows)) }
    ]
    const annotations = importWordAnnotations(parts[0].data.toString('utf8'), null, [ids[0]])
    const snapshot = JSON.stringify(annotations)
    const result = applyWordCatalogOperation(parts, [ids[0]], { annotations },
      { op: 'revision-resolve', id: 'revision-1', action: 'reject' })
    const xml = result.parts[0].data.toString('utf8')
    expect(xml).not.toContain('>A<')
    expect(result.receipt.resolvedRevisions).toEqual([{ id: 'revision-1', sourceId: '1', action: 'reject' }])
    expect(result.receipt.touchedBlockIds).toEqual([ids[0]])
    expect(JSON.stringify(annotations)).toBe(snapshot)
    expect(importWordAnnotations(xml, null, [ids[0]]).revisions).toEqual([])
  })

  it('reprojects a paragraph-mark merge without inventing block identities', () => {
    const marked = '<w:p><w:pPr><w:rPr><w:ins w:id="3" w:author="Ann"/></w:rPr></w:pPr><w:r><w:t>X</w:t></w:r></w:p><w:p><w:r><w:t>Y</w:t></w:r></w:p>'
    const bytes = packageWith(marked)
    const imported = importWordFidelity(bytes)
    const content = imported.content as Array<{ attrs?: Record<string, unknown> }>
    const [firstId, secondId] = content.map(node => String(node.attrs?.blockId))
    const revisionId = (imported.attrs as { wordAnnotations: { revisions: Array<{ id: string }> } })
      .wordAnnotations.revisions[0].id
    const prepared = prepareCanonicalWordCatalogChange({
      documentId: 'doc-merge', sequence: 1, nonce: 'main-nonce-merge',
      sourceBytes: bytes, baselineModel: imported,
      expectedPackageHash: sha256hex(bytes), expectedModelHash: sha256hex(JSON.stringify(imported)),
      operation: { op: 'revision-resolve', id: revisionId, action: 'reject' }
    })
    expect(prepared.plan.resolvedRevisions).toEqual([{ id: revisionId, sourceId: '3', action: 'reject' }])
    // The absorbed block's identity leaves the model; the surviving block
    // keeps its own identity and nothing fresh is invented.
    expect(prepared.plan.freshNodeIds).toEqual([])
    const target = prepared.targetModel.content as Array<{ attrs?: Record<string, unknown>; content?: unknown[] }>
    expect(target.length).toBe(1)
    expect(String(target[0].attrs?.blockId)).toBe(firstId)
    expect(JSON.stringify(prepared.targetModel)).toContain('"text":"XY"')
    expect(JSON.stringify(prepared.targetModel)).not.toContain(secondId)
    const ack = acknowledgeCanonicalWordCatalogPreparation(prepared.plan, {
      documentId: 'doc-merge',
      currentPackageHash: prepared.plan.sourcePackageHash,
      currentModelHash: prepared.plan.modelHash,
      acknowledgedPackageHash: prepared.plan.targetPackageHash,
      acknowledgedModelHash: prepared.plan.targetModelHash,
      sequence: 1, lastAcceptedSequence: 0, expectedNonce: prepared.plan.nonce
    })
    expect(ack.digest).toBe(prepared.plan.digest)
    const reimported = importWordFidelity(prepared.candidateBytes)
    const reimportedContent = reimported.content as Array<{ attrs?: Record<string, unknown> }>
    expect(reimportedContent.length).toBe(1)
    expect((reimported.attrs as { wordAnnotations?: { revisions: unknown[] } | null })
      .wordAnnotations?.revisions ?? []).toEqual([])
  })

  it('reprojects a structural resolution onto the exact surviving identities', () => {
    const bytes = packageWith(twoRows.replace('w:ins w:id="1"', 'w:del w:id="1"'))
    const imported = importWordFidelity(bytes)
    const content = imported.content as Array<{ attrs?: Record<string, unknown>; content?: unknown[] }>
    const tableBlockId = String(content[0].attrs?.blockId)
    const rowIds = (content[0].content as Array<{ attrs?: Record<string, unknown> }>).map(row => String(row.attrs?.blockId))
    const revisionId = (imported.attrs as { wordAnnotations: { revisions: Array<{ id: string }> } })
      .wordAnnotations.revisions[0].id
    const prepared = prepareCanonicalWordCatalogChange({
      documentId: 'doc-structural', sequence: 1, nonce: 'main-nonce-structural',
      sourceBytes: bytes, baselineModel: imported,
      expectedPackageHash: sha256hex(bytes), expectedModelHash: sha256hex(JSON.stringify(imported)),
      operation: { op: 'revision-resolve', id: revisionId, action: 'accept' }
    })
    expect(prepared.plan.resolvedRevisions).toEqual([{ id: revisionId, sourceId: '1', action: 'accept' }])
    expect(prepared.plan.touchedBlockIds).toEqual([tableBlockId])
    // The dropped row's identity disappears; the surviving row keeps its own.
    expect(prepared.plan.freshNodeIds).toEqual([])
    const target = prepared.targetModel.content as Array<{ attrs?: Record<string, unknown>; content?: unknown[] }>
    expect(String(target[0].attrs?.blockId)).toBe(tableBlockId)
    expect((target[0].content as Array<{ attrs?: Record<string, unknown> }>).map(row => String(row.attrs?.blockId)))
      .toEqual([rowIds[1]])
    expect(JSON.stringify(prepared.targetModel)).not.toContain('"text":"A"')
    const ack = acknowledgeCanonicalWordCatalogPreparation(prepared.plan, {
      documentId: 'doc-structural',
      currentPackageHash: prepared.plan.sourcePackageHash,
      currentModelHash: prepared.plan.modelHash,
      acknowledgedPackageHash: prepared.plan.targetPackageHash,
      acknowledgedModelHash: prepared.plan.targetModelHash,
      sequence: 1, lastAcceptedSequence: 0, expectedNonce: prepared.plan.nonce
    })
    expect(ack.digest).toBe(prepared.plan.digest)
    const reimported = importWordFidelity(prepared.candidateBytes)
    const reimportedAttrs = reimported.attrs as { wordAnnotations?: { revisions: unknown[] } | null }
    expect(reimportedAttrs.wordAnnotations?.revisions ?? []).toEqual([])
    expect(JSON.stringify(reimported)).not.toContain('"text":"A"')
  })
})

describe('comment reply creation', () => {
  const comments = `<w:comments xmlns:w="${W}" xmlns:w14="${W14}"><w:comment w:id="0" w:author="Ann"><w:p w14:paraId="AABBCC01"><w:r><w:t>Root</w:t></w:r></w:p></w:comment><w:comment w:id="1" w:author="Ann"><w:p w14:paraId="AABBCC02"><w:r><w:t>Reply</w:t></w:r></w:p></w:comment></w:comments>`
  const extended = `<w15:commentsEx xmlns:w15="${W15}"><w15:commentEx w15:paraId="AABBCC01"/><w15:commentEx w15:paraId="AABBCC02" w15:paraIdParent="AABBCC01"/><!--keep--></w15:commentsEx>`
  const body = doc('<w:p><w:r><w:t>Body</w:t></w:r></w:p>')

  it('allocates the lowest unused paragraph identity across every part', () => {
    expect(nextCommentParaId(null)).toBe('00000001')
    expect(nextCommentParaId(comments, extended)).toBe('00000001')
    expect(nextCommentParaId('x w14:paraId="00000001" y')).toBe('00000002')
    expect(nextCommentParaId(extended, 'x w15:paraIdParent="00000002"')).toBe('00000001')
  })

  it('appends a reply definition and its exact parent linkage', () => {
    const result = addWordCommentReply(comments, extended, { parentParaId: 'AABBCC01', paraId: '00000003' },
      { author: 'Bea', initials: 'B', date: '2026-01-02T00:00:00Z', text: 'Answer' })
    expect(result.sourceId).toBe('2')
    expect(result.commentsXml).toContain('<w:comment w:id="2" w:author="Bea" w:date="2026-01-02T00:00:00Z" w:initials="B">')
    expect(result.commentsXml).toContain('w14:paraId="00000003"')
    expect(result.commentsXml).toContain('>Answer<')
    expect(result.commentsExtendedXml).toContain('<w15:commentEx w15:paraId="00000003" w15:paraIdParent="AABBCC01"/>')
    expect(result.commentsExtendedXml).toContain('<!--keep-->')
    // The linkage is captured on reimport and the parent is untouched.
    const annotations = importWordAnnotations(body, result.commentsXml, [ids[0]], result.commentsExtendedXml)
    expect(isWordAnnotations(annotations)).toBe(true)
    expect(annotations.comments.find(comment => comment.id === 'comment-2')?.thread)
      .toEqual({ paraId: '00000003', paraIdParent: 'AABBCC01', done: false })
    expect(annotations.comments.find(comment => comment.id === 'comment-0')?.thread)
      .toEqual({ paraId: 'AABBCC01', paraIdParent: null, done: false })
  })

  it('refuses an unowned parent, a reused identity or a missing linkage', () => {
    expect(() => addWordCommentReply(comments, extended, { parentParaId: 'AABBCC09', paraId: '00000003' }, { text: 'x' }))
      .toThrow(/parent paragraph/)
    expect(() => addWordCommentReply(comments, extended, { parentParaId: 'AABBCC01', paraId: 'AABBCC02' }, { text: 'x' }))
      .toThrow(/already exists/)
    expect(() => addWordCommentReply(comments, extended, { parentParaId: 'AABBCC01', paraId: 'AABBCC01' }, { text: 'x' }))
      .toThrow(/reply identity/)
    const unlinked = extended.replace('<w15:commentEx w15:paraId="AABBCC02" w15:paraIdParent="AABBCC01"/>', '')
    expect(() => addWordCommentReply(comments, unlinked, { parentParaId: 'AABBCC02', paraId: '00000003' }, { text: 'x' }))
      .toThrow(/parent thread entry/)
  })

  it('creates a reply through the catalog bridge without touching the body model', () => {
    const parts = [
      { name: 'word/document.xml', data: Buffer.from(body) },
      { name: 'word/comments.xml', data: Buffer.from(comments) },
      { name: 'word/commentsExtended.xml', data: Buffer.from(extended) },
      {
        name: 'word/_rels/document.xml.rels',
        data: Buffer.from('<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="comments" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/comments" Target="comments.xml"/><Relationship Id="extended" Type="http://schemas.microsoft.com/office/2011/relationships/commentsExtended" Target="commentsExtended.xml"/></Relationships>')
      }
    ]
    const annotations = importWordAnnotations(body, comments, [ids[0]], extended)
    const result = applyWordCatalogOperation(parts, [ids[0]], { annotations },
      { op: 'comment-reply', id: 'comment-9', parentId: 'comment-1', author: 'Bea', initials: null, date: null, text: 'Answer' })
    expect(result.receipt.createdComments).toEqual([
      { id: 'comment-9', sourceId: '2', anchors: [], thread: { paraId: '00000001', paraIdParent: 'AABBCC02', done: false } }
    ])
    expect(result.receipt.bodyChanged).toBe(false)
    expect(result.receipt.bodyModelPreserved).toBe(true)
    expect(result.receipt.touchedBlockIds).toEqual([])
    expect(result.receipt.changedParts).toContain('word/comments.xml')
    expect(result.receipt.changedParts).toContain('word/commentsExtended.xml')
    const nextComments = result.parts.find(part => part.name === 'word/comments.xml')!.data.toString('utf8')
    const nextExtended = result.parts.find(part => part.name === 'word/commentsExtended.xml')!.data.toString('utf8')
    const nextDocument = result.parts.find(part => part.name === 'word/document.xml')!.data.toString('utf8')
    expect(nextDocument).toBe(body)
    expect(nextComments).toContain('>Answer<')
    expect(nextExtended).toContain('w15:paraIdParent="AABBCC02"')
    const reimported = importWordAnnotations(nextDocument, nextComments, [ids[0]], nextExtended)
    expect(isWordAnnotations(reimported)).toBe(true)
    expect(reimported.comments.map(comment => comment.id)).toEqual(['comment-0', 'comment-1', 'comment-2'])
    expect(reimported.comments[2]).toMatchObject({ sourceId: '2', status: 'open', text: 'Answer', anchors: [] })
  })

  it('refuses a reply to a comment without a captured thread', () => {
    const rels = '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="comments" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/comments" Target="comments.xml"/><Relationship Id="extended" Type="http://schemas.microsoft.com/office/2011/relationships/commentsExtended" Target="commentsExtended.xml"/></Relationships>'
    const parts = [
      { name: 'word/document.xml', data: Buffer.from(body) },
      { name: 'word/comments.xml', data: Buffer.from(comments) },
      { name: 'word/commentsExtended.xml', data: Buffer.from(extended) },
      { name: 'word/_rels/document.xml.rels', data: Buffer.from(rels) }
    ]
    const annotations = importWordAnnotations(body, comments, [ids[0]], extended)
    expect(() => applyWordCatalogOperation(parts, [ids[0]], { annotations },
      { op: 'comment-reply', id: 'comment-9', parentId: 'comment-3', author: null, initials: null, date: null, text: 'x' }))
      .toThrow(/unknown comment/)
    // A classic parent whose paragraph identity is ambiguous (a multi-
    // paragraph comment body) cannot be bootstrapped safely.
    const rich = comments.replace(
      '<w:p w14:paraId="AABBCC01"><w:r><w:t>Root</w:t></w:r></w:p>',
      '<w:p><w:r><w:t>One</w:t></w:r></w:p><w:p><w:r><w:t>Two</w:t></w:r></w:p>')
    const richClassic = importWordAnnotations(body, rich, [ids[0]], null)
    const richParts = parts.map(part =>
      part.name === 'word/comments.xml' ? { ...part, data: Buffer.from(rich) } : part)
    expect(() => applyWordCatalogOperation(richParts, [ids[0]], { annotations: richClassic },
      { op: 'comment-reply', id: 'comment-9', parentId: 'comment-0', author: null, initials: null, date: null, text: 'x' }))
      .toThrow(/single-paragraph thread identity/)
  })

  it('bootstraps a classic comment thread so a reply can be created', () => {
    const classicComments = `<w:comments xmlns:w="${W}"><w:comment w:id="0" w:author="Ann"><w:p><w:r><w:t>Root</w:t></w:r></w:p></w:comment></w:comments>`
    const rels = '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="comments" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/comments" Target="comments.xml"/></Relationships>'
    const parts = [
      { name: 'word/document.xml', data: Buffer.from(body) },
      { name: 'word/comments.xml', data: Buffer.from(classicComments) },
      { name: 'word/_rels/document.xml.rels', data: Buffer.from(rels) },
      { name: '[Content_Types].xml', data: Buffer.from(
        `<Types xmlns="${TYPES}"><Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/></Types>`) }
    ]
    const annotations = importWordAnnotations(body, classicComments, [ids[0]], null)
    expect(annotations.comments[0].thread).toBeNull()
    const result = applyWordCatalogOperation(parts, [ids[0]], { annotations },
      { op: 'comment-reply', id: 'comment-9', parentId: 'comment-0', author: 'Bea', initials: null, date: null, text: 'Answer' })
    // The classic parent gained a deterministic paragraph identity and a root
    // thread entry in a freshly published commentsExtended part.
    expect(result.receipt.bootstrappedThreads).toEqual([
      { id: 'comment-0', sourceId: '0', paraId: '00000001' }
    ])
    expect(result.receipt.createdComments).toEqual([
      { id: 'comment-9', sourceId: '1', anchors: [], thread: { paraId: '00000002', paraIdParent: '00000001', done: false } }
    ])
    expect(result.receipt.bodyChanged).toBe(false)
    expect(result.receipt.changedParts).toContain('word/comments.xml')
    expect(result.receipt.changedParts).toContain('word/commentsExtended.xml')
    expect(result.receipt.changedParts).toContain('word/_rels/document.xml.rels')
    expect(result.receipt.changedParts).toContain('[Content_Types].xml')
    const nextComments = result.parts.find(part => part.name === 'word/comments.xml')!.data.toString('utf8')
    const nextExtended = result.parts.find(part => part.name === 'word/commentsExtended.xml')!.data.toString('utf8')
    const nextDocument = result.parts.find(part => part.name === 'word/document.xml')!.data.toString('utf8')
    expect(nextDocument).toBe(body)
    expect(nextComments).toContain('w14:paraId="00000001"')
    expect(nextComments).toContain('>Answer<')
    expect(nextExtended).toContain('<w15:commentEx w15:paraId="00000001"/>')
    expect(nextExtended).toContain('w15:paraIdParent="00000001"')
    const reimported = importWordAnnotations(nextDocument, nextComments, [ids[0]], nextExtended)
    expect(isWordAnnotations(reimported)).toBe(true)
    expect(reimported.comments.map(comment => comment.id)).toEqual(['comment-0', 'comment-1'])
    expect(reimported.comments[0].thread).toEqual({ paraId: '00000001', paraIdParent: null, done: false })
    expect(reimported.comments[1].thread).toEqual({ paraId: '00000002', paraIdParent: '00000001', done: false })
    // A classic comment that already carries a valid paragraph identity
    // reuses it; no definition migration is needed.
    const migratedParts = [
      { name: 'word/document.xml', data: Buffer.from(body) },
      { name: 'word/comments.xml', data: Buffer.from(comments) },
      { name: 'word/_rels/document.xml.rels', data: Buffer.from(rels) },
      { name: '[Content_Types].xml', data: Buffer.from(
        `<Types xmlns="${TYPES}"><Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/></Types>`) }
    ]
    const migrated = importWordAnnotations(body, comments, [ids[0]], null)
    const second = applyWordCatalogOperation(migratedParts, [ids[0]], { annotations: migrated },
      { op: 'comment-reply', id: 'comment-9', parentId: 'comment-0', author: null, initials: null, date: null, text: 'Re' })
    expect(second.receipt.bootstrappedThreads).toEqual([
      { id: 'comment-0', sourceId: '0', paraId: 'AABBCC01' }
    ])
    const secondComments = second.parts.find(part => part.name === 'word/comments.xml')!.data.toString('utf8')
    expect(secondComments.match(/paraId="AABBCC01"/g)?.length).toBe(1)
  })
})
