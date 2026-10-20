import { describe, expect, it } from 'vitest'
import { readStyleCatalog } from '../../src/main/ooxml/styles'
import { resolveStoryTablePreview } from '../../src/main/ooxml/story-table-preview'
import type { WordTableLook } from '../../src/main/ooxml/story-table-look'
import type { OoxmlZipPart } from '../../src/main/ooxml-zip'

const W = 'http://schemas.openxmlformats.org/wordprocessingml/2006/main'
const look: WordTableLook = {
  firstRow: true, lastRow: true, firstColumn: true, lastColumn: true, noHBand: false, noVBand: false
}
function fixture(properties = '<w:tblStyleRowBandSize w:val="2"/><w:tblStyleColBandSize w:val="2"/>', derived = '') {
  const parts: OoxmlZipPart[] = [
    { name: 'word/_rels/document.xml.rels', data: Buffer.from(
      '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">' +
      '<Relationship Id="s" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/styles" Target="styles.xml"/></Relationships>') },
    { name: 'word/styles.xml', data: Buffer.from(`<w:styles xmlns:w="${W}">` +
      `<w:style w:type="table" w:styleId="Base"><w:tblPr>${properties}</w:tblPr></w:style>` +
      '<w:style w:type="table" w:styleId="Grid"><w:basedOn w:val="Base"/>' + derived +
      '<w:tblStylePr w:type="band1Horz"><w:tcPr><w:shd w:fill="112233"/></w:tcPr></w:tblStylePr>' +
      '<w:tblStylePr w:type="band2Horz"><w:tcPr><w:shd w:fill="AABBCC"/></w:tcPr></w:tblStylePr>' +
      '<w:tblStylePr w:type="band1Vert"><w:rPr><w:color w:val="224466"/></w:rPr></w:tblStylePr>' +
      '<w:tblStylePr w:type="band2Vert"><w:rPr><w:color w:val="668822"/></w:rPr></w:tblStylePr>' +
      '</w:style></w:styles>') }
  ]
  return { parts, catalog: readStyleCatalog(parts)! }
}
function resolve(properties?: string, derived?: string, tableLook: WordTableLook | null = look) {
  const { catalog } = fixture(properties, derived)
  return resolveStoryTablePreview(catalog, 'Grid', { rows: 8, columns: 8, look: tableLook })
}
describe('source-owned table-style band sizes', () => {
  it('inherits grouped rows/columns and excludes formatted edge rows/columns', () => {
    const result = resolve()
    expect(result.cells.map(row => row[1].background)).toEqual([
      undefined, '#112233', '#112233', '#AABBCC', '#AABBCC', '#112233', '#112233', undefined
    ])
    const columns = result.cells[1].map(cell => cell.runProperties.join(''))
    expect(columns[0]).toBe('')
    expect(columns[7]).toBe('')
    expect(columns.slice(1, 7).map(value => value.includes('224466'))).toEqual([true, true, false, false, true, true])
    expect(result.table.cells![3][1].background).toBe('#AABBCC')
  })

  it('overrides only the specified inherited axis and defaults omitted sizes to one', () => {
    const result = resolve(undefined, '<w:tblPr><w:tblStyleRowBandSize w:val="3"/></w:tblPr>')
    expect(result.cells.slice(1, 7).map(row => row[1].background)).toEqual([
      '#112233', '#112233', '#112233', '#AABBCC', '#AABBCC', '#AABBCC'
    ])
    expect(result.cells[1][2].runProperties.join('')).toContain('224466')
    const defaults = resolve('')
    expect(defaults.cells.slice(1, 4).map(row => row[1].background)).toEqual(['#112233', '#AABBCC', '#112233'])
  })

  it('starts groups at the first physical cell when edge formatting is disabled', () => {
    const result = resolve(undefined, undefined, { ...look, firstRow: false, lastRow: false, firstColumn: false, lastColumn: false })
    expect(result.cells.slice(0, 4).map(row => row[0].background)).toEqual(['#112233', '#112233', '#AABBCC', '#AABBCC'])
    expect(result.cells[0][0].runProperties.join('')).toContain('224466')
    expect(result.cells[0][2].runProperties.join('')).toContain('668822')
  })

  it('honours disabled banding without inventing table-look authority', () => {
    const result = resolve(undefined, undefined, { ...look, noHBand: true, noVBand: true })
    expect(result.cells.every(row => row.every(cell => !cell.background && !cell.runProperties.length))).toBe(true)
    expect(() => resolve(undefined, undefined, null)).toThrow(/table-look authority/)
  })

  it.each(['0', '65', '-1', '1.5', 'NaN'])('refuses out-of-domain band size %s', value => {
    expect(() => resolve(`<w:tblStyleRowBandSize w:val="${value}"/>`)).toThrow(/band size/)
  })

  it('accepts bounded endpoints and refuses duplicate, foreign or extended sizes', () => {
    expect(() => resolve('<w:tblStyleRowBandSize w:val="1"/><w:tblStyleColBandSize w:val="64"/>')).not.toThrow()
    for (const properties of [
      '<w:tblStyleRowBandSize w:val="2"/><w:tblStyleRowBandSize w:val="3"/>',
      '<w:tblStyleRowBandSize w:val="2" w:extra="1"/>',
      '<w:tblStyleRowBandSize w:val="2" xmlns:x="urn:foreign" x:val="2"/>',
      '<w:tblStyleRowBandSize xmlns:x="urn:foreign" x:val="2"/>',
      '<w:tblStyleRowBandSize w:val="2"><w:keep/></w:tblStyleRowBandSize>'
    ]) expect(() => resolve(properties)).toThrow(/band size/)
  })

  it('keeps source bytes and captured catalogs unchanged across repeated projection', () => {
    const { parts, catalog } = fixture()
    const bytes = parts.map(part => Buffer.from(part.data))
    const snapshot = JSON.stringify(catalog)
    for (let index = 0; index < 2; index++) {
      resolveStoryTablePreview(catalog, 'Grid', { rows: 8, columns: 8, look })
    }
    expect(JSON.stringify(catalog)).toBe(snapshot)
    parts.forEach((part, index) => expect(part.data).toEqual(bytes[index]))
  })
})
