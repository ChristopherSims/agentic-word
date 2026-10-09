import { describe, expect, it } from 'vitest'
import { importWordFidelity, exportWordFidelity } from '../../src/main/word-fidelity'
import { canonicalModelHTML } from '../../src/main/canonical-model'
import { writeZipParts, readZipParts } from '../../src/main/ooxml-zip'

describe('inherited numbering editor projection', () => {
  it('derives labels without manufacturing direct numbering and preserves source style references', () => {
    const word = 'http://schemas.openxmlformats.org/wordprocessingml/2006/main'
    const paragraph = (text: string, extra = '') => `<w:p><w:pPr><w:pStyle w:val="ListStyle"/>${extra}</w:pPr><w:r><w:t>${text}</w:t></w:r></w:p>`
    const bytes = writeZipParts([
      { name: 'word/_rels/document.xml.rels', data: Buffer.from('<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">' +
        '<Relationship Id="styles" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/styles" Target="styles.xml"/>' +
        '<Relationship Id="numbering" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/numbering" Target="numbering.xml"/></Relationships>') },
      { name: 'word/document.xml', data: Buffer.from(`<w:document xmlns:w="${word}"><w:body>` +
        paragraph('First') + paragraph('Second') + paragraph('Suppressed', '<w:numPr><w:numId w:val="0"/></w:numPr>') +
        paragraph('Third') + '<w:sectPr/></w:body></w:document>') },
      { name: 'word/styles.xml', data: Buffer.from(`<w:styles xmlns:w="${word}"><w:style w:type="paragraph" w:styleId="ListStyle"><w:name w:val="List style"/><w:pPr><w:numPr><w:ilvl w:val="0"/><w:numId w:val="5"/></w:numPr></w:pPr></w:style></w:styles>`) },
      { name: 'word/numbering.xml', data: Buffer.from(`<w:numbering xmlns:w="${word}"><w:abstractNum w:abstractNumId="0"><w:lvl w:ilvl="0"><w:start w:val="1"/><w:numFmt w:val="decimal"/><w:lvlText w:val="%1."/></w:lvl></w:abstractNum><w:num w:numId="5"><w:abstractNumId w:val="0"/></w:num></w:numbering>`) }
    ])
    const baseline = importWordFidelity(bytes) as any
    expect(baseline.content.map((node: any) => node.attrs.wordNumberingLabel ?? null)).toEqual(['1.', '2.', null, '3.'])
    expect(baseline.content[0].attrs.wordNumbering).toBeNull()
    expect(canonicalModelHTML(baseline)).toContain('data-word-numbering="inherited"')
    expect(exportWordFidelity(bytes, baseline, baseline)).toEqual(bytes)
    const next = structuredClone(baseline)
    next.content[0].content[0].text = 'Edited first'
    const output = exportWordFidelity(bytes, baseline, next)
    const xml = readZipParts(output).find(part => part.name === 'word/document.xml')!.data.toString()
    expect(xml.match(/<w:numPr>/g)).toHaveLength(1)
    expect(xml).toContain('Edited first')
    expect((importWordFidelity(output) as any).content[3].attrs.wordNumberingLabel).toBe('3.')
  })
})
