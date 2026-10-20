import { describe, expect, it } from 'vitest'
import { importRichWordStoryPart, wordStoryRichContext } from '../../src/main/ooxml/story-rich-authoring'
import { importWordFidelity } from '../../src/main/word-fidelity'
import { writeZipParts, type OoxmlZipPart } from '../../src/main/ooxml-zip'
import { projectSourceNumberingLayout } from '../../src/main/ooxml/numbering-layout-projection'
import { sourceTocHeadings } from '../../src/main/ooxml/heading-correspondence'
import { verifyTocPageNumbers } from '../../src/main/ooxml/story-field-preparation'
const W = 'http://schemas.openxmlformats.org/wordprocessingml/2006/main'
const R = 'http://schemas.openxmlformats.org/officeDocument/2006/relationships'
function source(): OoxmlZipPart[] {
  const values = {
    '[Content_Types].xml': '<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/><Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/></Types>',
    '_rels/.rels': `<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="main" Type="${R}/officeDocument" Target="word/document.xml"/></Relationships>`,
    'word/_rels/document.xml.rels': `<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="s" Type="${R}/styles" Target="styles.xml"/><Relationship Id="settings" Type="${R}/settings" Target="/word/settings.xml"/></Relationships>`,
    'word/styles.xml': `<w:styles xmlns:w="${W}"><w:style w:type="paragraph" w:styleId="Heading1"><w:name w:val="heading 1"/></w:style><w:style w:type="paragraph" w:styleId="Custom"><w:basedOn w:val="Heading1"/></w:style></w:styles>`,
    'word/settings.xml': `<w:settings xmlns:w="${W}"><w:footnotePr><w:numFmt w:val="upperRoman"/><w:numStart w:val="3"/><w:numRestart w:val="eachPage"/></w:footnotePr></w:settings>`,
    'word/document.xml': `<w:document xmlns:w="${W}"><w:body><w:p><w:pPr><w:pStyle w:val="Custom"/></w:pPr><w:r><w:t>Inherited heading</w:t></w:r></w:p><w:tbl><w:tblPr/><w:tblGrid><w:gridCol w:w="2000"/></w:tblGrid><w:tr><w:tc><w:tcPr/><w:p><w:pPr><w:outlineLvl w:val="2"/></w:pPr><w:r><w:t>Nested outline</w:t></w:r></w:p></w:tc></w:tr></w:tbl><w:sectPr><w:pgSz w:w="12240" w:h="15840"/><w:pgMar w:top="1440" w:bottom="1440" w:left="1440" w:right="1440" w:header="720" w:footer="720"/></w:sectPr></w:body></w:document>`
  }
  return Object.entries(values).map(([name, xml]) => ({ name, data: Buffer.from(xml) }))
}
describe('numbered story field layout', () => {
  it('imports simple PAGE, NUMPAGES and bounded TOC fields together', () => {
    const xml = `<w:ftr xmlns:w="${W}"><w:p><w:r><w:t>PAGE_TOKEN </w:t></w:r><w:fldSimple w:instr="PAGE"><w:r><w:t>STALEPAGE</w:t></w:r></w:fldSimple></w:p><w:p><w:r><w:t>COUNT_TOKEN </w:t></w:r><w:fldSimple w:instr="NUMPAGES"><w:r><w:t>99</w:t></w:r></w:fldSimple></w:p><w:p><w:fldSimple w:instr="TOC \\o &quot;1-3&quot; \\z \\u"><w:r><w:t>OLD_TOC</w:t></w:r></w:fldSimple></w:p></w:ftr>`
    const context = wordStoryRichContext([{ name: '[Content_Types].xml', data: Buffer.from('<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"/>') }], W)
    expect(importRichWordStoryPart(Buffer.from(xml), null, context).content).toHaveLength(3)
  })
  it('audits inherited and nested outline headings with stable source identities', () => {
    const headings = sourceTocHeadings(source(), { from: 1, to: 3 })
    expect(headings.map(heading => [heading.level, heading.label, heading.anchorId])).toEqual([
      [1, 'Inherited heading', 'lexicon-source-heading-1'], [3, 'Nested outline', 'lexicon-source-heading-2']
    ])
  })
  it('projects exact source headings and standard note policy without changing canonical JSON', () => {
    const parts = source(), model = importWordFidelity(writeZipParts(parts)), before = JSON.stringify(model)
    const projection = projectSourceNumberingLayout(parts, model)
    expect(projection.html).toContain('lexicon-source-heading-2')
    expect(projection.notePolicies[0].footnotes).toEqual({ numFmt: 'upperRoman', numStart: 3, numRestart: 'eachPage' })
    expect(projection.notePolicies[0].endnotes.numFmt).toBe('lowerRoman')
    expect(JSON.stringify(model)).toBe(before)
    const changed = structuredClone(model) as any
    changed.content[0].content[0].text = 'Wrong heading'
    expect(() => projectSourceNumberingLayout(parts, changed)).toThrow(/text correspondence/)
  })
  it('verifies formatted columns exactly, including Word letters, zero and chapter prefixes', () => {
    for (const displayNumber of ['IV', 'AA', '00', '3-IV']) {
      expect(() => verifyTocPageNumbers(`Title\t${displayNumber}`, ['Title'], [{ heading: 1, page: 4, displayNumber }])).not.toThrow()
      expect(() => verifyTocPageNumbers('Title\t4', ['Title'], [{ heading: 1, page: 4, displayNumber }])).toThrow()
    }
  })
  it('writes stable candidate ZIP timestamps for exact repeatable target hashes', () => {
    const parts = source()
    expect(writeZipParts(parts).equals(writeZipParts(parts))).toBe(true)
  })
  it('refuses custom marks and unsupported note placement rather than guessing page occurrences', () => {
    const parts = source(), model = importWordFidelity(writeZipParts(parts))
    const settings = parts.find(part => part.name === 'word/settings.xml')!
    settings.data = Buffer.from(settings.data.toString().replace('<w:numFmt', '<w:pos w:val="beneathText"/><w:numFmt'))
    expect(() => projectSourceNumberingLayout(parts, model)).toThrow(/placement/)
    const custom = source()
    const document = custom.find(part => part.name === 'word/document.xml')!
    document.data = Buffer.from(document.data.toString().replace('<w:t>Inherited', '<w:footnoteReference w:id="1" w:customMarkFollows="1"/><w:t>Inherited'))
    expect(() => projectSourceNumberingLayout(custom, model)).toThrow(/Custom note marks/)
  })
})
