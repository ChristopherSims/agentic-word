import { describe, expect, it } from 'vitest'
import { createHash } from 'crypto'
import { importWordFidelity, exportWordFidelity } from '../../src/main/word-fidelity'
import { canonicalModelJSON } from '../../src/main/canonical-model'
import { readZipParts, writeZipParts } from '../../src/main/ooxml-zip'
const table = '<w:tbl><w:tblPr><w:tblStyle w:val="OriginalTable"/></w:tblPr><w:tblGrid><w:gridCol w:w="2160"/></w:tblGrid>' +
  '<w:tr><w:trPr><w:tblHeader/></w:trPr><w:tc><w:tcPr><w:shd w:fill="EEEEEE"/></w:tcPr><w:p>' +
  '<w:pPr><w:spacing w:after="120"/></w:pPr><w:r><w:rPr><w:b/><w:lang w:val="en-US"/></w:rPr><w:t>Cell</w:t></w:r></w:p></w:tc></w:tr></w:tbl>'
const document = (body: string) => writeZipParts([
  { name: 'word/document.xml', data: Buffer.from(`<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:body>${body}<w:sectPr/></w:body></w:document>`) },
  { name: 'word/header1.xml', data: Buffer.from('<retained>Header bytes</retained>') }
])
const body = (bytes: Buffer) => readZipParts(bytes).find(part => part.name === 'word/document.xml')!.data.toString()
describe('source-preserving native tables', () => {
  it('imports editable cells and updates partial marks/text without replacing table, cell or unrelated package properties', () => {
    const bytes = document(table), baseline = importWordFidelity(bytes) as any
    const node = baseline.content[0]
    expect(node.type).toBe('table')
    expect(node.content[0].content[0].type).toBe('tableHeader')
    expect(node.content[0].content[0].attrs.colwidth).toEqual([144])
    expect(exportWordFidelity(bytes, baseline, baseline)).toEqual(bytes)
    const next = structuredClone(baseline)
    const language = node.content[0].content[0].content[0].content[0].marks.filter((mark: any) => mark.type === 'wordLanguage')
    next.content[0].content[0].content[0].content[0].content = [
      { type: 'text', text: 'Edited ', marks: [{ type: 'bold' }, ...language] },
      { type: 'text', text: 'cell', marks: [{ type: 'italic' }, ...language] }
    ]
    const output = exportWordFidelity(bytes, baseline, next)
    expect(body(output)).toContain('<w:tblPr><w:tblStyle w:val="OriginalTable"/></w:tblPr>')
    expect(body(output)).toContain('<w:tcPr><w:shd w:fill="EEEEEE"/></w:tcPr>')
    expect(body(output)).toContain('<w:lang w:val="en-US"/>')
    expect(body(output)).toContain('Edited ')
    expect(readZipParts(output).find(part => part.name === 'word/header1.xml')!.data)
      .toEqual(readZipParts(bytes).find(part => part.name === 'word/header1.xml')!.data)
  })
  it('refuses unsupported cell geometry and changed paragraph identities', () => {
    const bytes = document(table), baseline = importWordFidelity(bytes) as any
    const resized = structuredClone(baseline)
    resized.content[0].content[0].content[0].attrs.colwidth = [180]
    expect(() => exportWordFidelity(bytes, baseline, resized)).toThrow(/geometry/)
    const changed = structuredClone(baseline)
    changed.content[0].content[0].content[0].content[0].attrs.blockId = 'foreign'
    expect(() => exportWordFidelity(bytes, baseline, changed)).toThrow(/identities/)
  })
  it('keeps merged or field-bearing tables opaque and accepts historical opaque table sidecars without rewriting them', () => {
    const merged = document(table.replace('<w:shd', '<w:vMerge/><w:shd'))
    expect((importWordFidelity(merged) as any).content[0].type).toBe('wordPreservedBlock')
    const bytes = document(table + '<w:p><w:r><w:t>Other</w:t></w:r></w:p>')
    const baseline = importWordFidelity(bytes) as any
    baseline.content[0] = { type: 'wordPreservedBlock', attrs: {
      wordBlock: 0, blockId: 'legacy-table', label: 'Cell',
      checksum: 'sha256:' + createHash('sha256').update(table).digest('hex')
    } }
    const old = canonicalModelJSON(baseline) as any
    const next = structuredClone(old)
    next.content[1].content[0].text = 'Changed'
    const output = exportWordFidelity(bytes, old, next)
    expect(body(output)).toContain(table)
    expect(body(output)).toContain('Changed')
  })
  it('retains paragraphs containing only line breaks through subsequent edits', () => {
    const bytes = document('<w:p><w:r><w:br/></w:r></w:p>')
    const baseline = importWordFidelity(bytes) as any
    expect(baseline.content[0].content[0].type).toBe('hardBreak')
    const next = structuredClone(baseline)
    next.content[0].content.push({ type: 'text', text: 'Following' })
    const output = exportWordFidelity(bytes, baseline, next)
    expect(body(output)).toContain('<w:br/>')
    expect((importWordFidelity(output) as any).content[0].content.map((node: any) => node.type)).toEqual(['hardBreak', 'text'])
  })
  it('edits plain text with an alternate namespace prefix without generating unbound tags', () => {
    const original = document('<w:p><w:r><w:t>Before</w:t></w:r></w:p>')
    const parts = readZipParts(original)
    parts.find(part => part.name === 'word/document.xml')!.data = Buffer.from(body(original).replace(/w:/g, 'q:').replace('xmlns:w=', 'xmlns:q='))
    const bytes = writeZipParts(parts), baseline = importWordFidelity(bytes) as any
    const next = structuredClone(baseline)
    next.content[0].content[0].text = 'After'
    const output = exportWordFidelity(bytes, baseline, next)
    expect((importWordFidelity(output) as any).content[0].content[0].text).toBe('After')
  })
})
