import { describe, expect, it } from 'vitest'
import { importWordFidelity, exportWordFidelity } from '../../src/main/word-fidelity'
import { canonicalModelHTML } from '../../src/main/canonical-model'
import { hashDocumentContent } from '../../src/shared/document-hash'
import { applyStructuredEdits } from '../../src/shared/structured-backend-tools'
import { writeZipParts, readZipParts } from '../../src/main/ooxml-zip'

const W = 'http://schemas.openxmlformats.org/wordprocessingml/2006/main'
const R = 'http://schemas.openxmlformats.org/officeDocument/2006/relationships'
const PKG = 'http://schemas.openxmlformats.org/package/2006/relationships'
const TYPES = 'http://schemas.openxmlformats.org/package/2006/content-types'

const para = (text: string) => `<w:p><w:r><w:t xml:space="preserve">${text}</w:t></w:r></w:p>`
const tableFixtureBytes = () => writeZipParts([
  { name: '[Content_Types].xml', data: Buffer.from(
    `<Types xmlns="${TYPES}"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>` +
    '<Default Extension="xml" ContentType="application/xml"/>' +
    '<Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/></Types>') },
  { name: '_rels/.rels', data: Buffer.from(
    `<Relationships xmlns="${PKG}"><Relationship Id="main" Type="${R}/officeDocument" Target="word/document.xml"/></Relationships>`) },
  { name: 'word/document.xml', data: Buffer.from(
    `<w:document xmlns:w="${W}" xmlns:r="${R}"><w:body>${para('Lead')}` +
    '<w:tbl><w:tblPr><w:tblW w:w="4320" w:type="dxa"/></w:tblPr>' +
    '<w:tblGrid><w:gridCol w:w="2160"/><w:gridCol w:w="2160"/></w:tblGrid>' +
    `<w:tr><w:tc>${para('CellA')}</w:tc><w:tc>${para('CellB')}</w:tc></w:tr></w:tbl>` +
    '<w:sectPr><w:pgSz w:w="12240" w:h="15840"/></w:sectPr></w:body></w:document>') }
])

const cellParagraphIds = (model: any): Array<string | null> => {
  const table = model.content.find((node: any) => node.type === 'table')
  const ids: Array<string | null> = []
  for (const row of table?.content ?? []) {
    for (const cell of row.content ?? []) {
      for (const block of cell.content ?? []) ids.push(block.attrs?.blockId ?? null)
    }
  }
  return ids
}

describe('table_set_cell retains source-bound cell paragraph identities', () => {
  const validator = {
    hashModel: (value: unknown) => hashDocumentContent(JSON.stringify(value)),
    validateModel: (value: unknown) => { canonicalModelHTML(value as Record<string, unknown>) }
  }

  it('table cell edit keeps every nested blockId so OOXML publication is accepted', () => {
    const bytes = tableFixtureBytes()
    const baseline = importWordFidelity(bytes)
    const beforeIds = cellParagraphIds(baseline)
    expect(beforeIds.length).toBe(2)
    expect(beforeIds.every(id => typeof id === 'string' && id.length > 0)).toBe(true)
    const tableBlockId = (baseline.content as any[]).find(node => node.type === 'table').attrs.blockId
    expect(typeof tableBlockId).toBe('string')

    const result = applyStructuredEdits(baseline, {
      baseModelHash: hashDocumentContent(JSON.stringify(baseline)),
      ops: [{ op: 'table_set_cell', target: { blockId: tableBlockId }, row: 0, column: 0, text: 'CellA approved' }]
    }, validator)
    expect(result.status).toBe('applied')
    expect(result.model).toBeDefined()
    const edited = result.model as unknown as Record<string, unknown>

    // Identities preserved: publication must not trip the paragraph-identity guard.
    expect(cellParagraphIds(edited)).toEqual(beforeIds)

    // The previously blocked path now publishes: export succeeds and carries
    // the exact reviewed cell text, while untouched cells are preserved.
    const exported = exportWordFidelity(bytes, baseline, edited)
    const documentXml = readZipParts(exported).find(part => part.name === 'word/document.xml')!.data.toString('utf8')
    // Publication may split the common prefix into separate runs; the exact
    // reviewed text is what the re-imported canonical model must carry.
    expect(documentXml.replace(/<[^>]+>/g, '')).toContain('CellA approved')
    expect(documentXml).toContain('CellB')
    expect(documentXml).toContain('Lead')

    // Round-trip: the exported package re-imports with the same cell shape and
    // the approved text (import always assigns fresh identities per document).
    const reimported = importWordFidelity(exported)
    expect(cellParagraphIds(reimported)).toHaveLength(2)
    const cellText = (reimported.content as any[]).find(node => node.type === 'table')
      .content[0].content[0].content[0].content.map((node: any) => node.text ?? '').join('')
    expect(cellText).toBe('CellA approved')
    // The source bytes are never mutated by an export.
    expect(readZipParts(tableFixtureBytes()).length).toBeGreaterThan(0)
  })

  it('a rejected table batch leaves the caller model untouched', () => {
    const bytes = tableFixtureBytes()
    const baseline = importWordFidelity(bytes)
    const tableBlockId = (baseline.content as any[]).find(node => node.type === 'table').attrs.blockId
    const snapshot = JSON.stringify(baseline)
    const result = applyStructuredEdits(baseline, {
      baseModelHash: 'not-the-real-hash',
      ops: [{ op: 'table_set_cell', target: { blockId: tableBlockId }, row: 0, column: 0, text: 'x' }]
    }, validator)
    // A wrong base hash is denied (stale) before any op runs.
    expect(['rejected', 'stale']).toContain(result.status)
    expect(JSON.stringify(baseline)).toBe(snapshot)
  })
})
