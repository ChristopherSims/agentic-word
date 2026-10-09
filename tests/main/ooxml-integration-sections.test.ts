import { describe, expect, it } from 'vitest'
import { importWordFidelity, exportWordFidelity } from '../../src/main/word-fidelity'
import { writeZipParts, readZipParts } from '../../src/main/ooxml-zip'

function fixture() {
  const section = (extra = '') => `<w:sectPr><w:pgSz w:w="12240" w:h="15840"/><w:pgMar w:top="1440" w:right="1440" w:bottom="1440" w:left="1440"/>${extra}<w:docGrid w:linePitch="360"/></w:sectPr>`
  return writeZipParts([{ name: 'word/document.xml', data: Buffer.from(
    '<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:body>' +
    '<w:p><w:pPr>' + section('<w:titlePg/>') + '</w:pPr><w:r><w:t>First section</w:t></w:r></w:p>' +
    '<w:p><w:r><w:t>Second section</w:t></w:r></w:p>' + section() + '</w:body></w:document>') }])
}
describe('integrated captured multi-section semantics', () => {
  it('imports section-owned geometry and edits paragraph and final section properties without flattening unknown XML', () => {
    const bytes = fixture(), baseline = importWordFidelity(bytes) as any
    expect(baseline.attrs.wordSections.sections).toHaveLength(2)
    expect(baseline.content[0].type).toBe('paragraph')
    expect(exportWordFidelity(bytes, baseline, baseline)).toEqual(bytes)
    const next = structuredClone(baseline)
    next.attrs.wordSections.sections[0].columns = { count: 2, space: 720 }
    next.attrs.wordSections.sections[1].layout.width = 15840
    next.attrs.wordSections.sections[1].layout.height = 12240
    const output = exportWordFidelity(bytes, baseline, next), result = importWordFidelity(output) as any
    expect(result.attrs.wordSections.sections[0].columns).toMatchObject({ count: 2, space: 720 })
    expect(result.attrs.wordSections.sections[1].layout).toMatchObject({ width: 15840, height: 12240 })
    const xml = readZipParts(output)[0].data.toString()
    expect(xml.match(/<w:docGrid w:linePitch="360"\/>/g)).toHaveLength(2)
    const following = structuredClone(next)
    following.attrs.wordSections.sections[0].titlePage = false
    const secondOutput = exportWordFidelity(output, next, following)
    expect(!!(importWordFidelity(secondOutput) as any).attrs.wordSections.sections[0].titlePage).toBe(false)
    expect(readZipParts(secondOutput)[0].data.toString()).toContain('<w:titlePg w:val="0"/>')
  })
  it('refuses renderer reassignment of section anchors and unsafe structural catalog changes', () => {
    const bytes = fixture(), baseline = importWordFidelity(bytes) as any
    const forged = structuredClone(baseline)
    forged.attrs.wordSections.sections[0].anchor = 1
    expect(() => exportWordFidelity(bytes, baseline, forged)).toThrow(/anchor/)
    const removed = structuredClone(baseline)
    removed.attrs.wordSections.sections.pop()
    expect(() => exportWordFidelity(bytes, baseline, removed)).toThrow(/catalog/)
  })
})
