import { describe, expect, it } from 'vitest'
import { readStyleCatalog } from '../../src/main/ooxml/styles'
import { resolveStoryTablePreview } from '../../src/main/ooxml/story-table-preview'
import type { WordTableLook } from '../../src/main/ooxml/story-table-look'
import type { OoxmlZipPart } from '../../src/main/ooxml-zip'

const TRANSITIONAL = 'http://schemas.openxmlformats.org/wordprocessingml/2006/main'
const STRICT = 'http://purl.oclc.org/ooxml/wordprocessingml/main'

const allOn: WordTableLook = {
  firstRow: true, lastRow: true, firstColumn: true, lastColumn: true, noHBand: false, noVBand: false
}
const allOff: WordTableLook = {
  firstRow: false, lastRow: false, firstColumn: false, lastColumn: false, noHBand: false, noVBand: false
}

const RELATIONSHIPS = '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">' +
  '<Relationship Id="s" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/styles"' +
  ' Target="styles.xml"/></Relationships>'

/** Build a source-owned style catalog whose `word/styles.xml` root uses the given prefix/namespace. */
function catalog(inner: string, prefix = 'w', namespace = TRANSITIONAL) {
  const p = prefix ? `${prefix}:` : ''
  const parts: OoxmlZipPart[] = [
    { name: 'word/_rels/document.xml.rels', data: Buffer.from(RELATIONSHIPS) },
    { name: 'word/styles.xml', data: Buffer.from(
      `<${p}styles xmlns:${prefix}="${namespace}">${inner}</${p}styles>`) }
  ]
  return readStyleCatalog(parts)!
}

function tableStyle(prefix: string, styleId: string, body: string, basedOn?: string): string {
  return `<${prefix}:style ${prefix}:type="table" ${prefix}:styleId="${styleId}">` +
    (basedOn ? `<${prefix}:basedOn ${prefix}:val="${basedOn}"/>` : '') + body + `</${prefix}:style>`
}
function region(prefix: string, type: string, inner: string): string {
  return `<${prefix}:tblStylePr ${prefix}:type="${type}">${inner}</${prefix}:tblStylePr>`
}
function shading(prefix: string, fill: string): string {
  return `<${prefix}:tcPr><${prefix}:shd ${prefix}:fill="${fill}"/></${prefix}:tcPr>`
}
function runColor(prefix: string, color: string): string {
  return `<${prefix}:rPr><${prefix}:color ${prefix}:val="${color}"/></${prefix}:rPr>`
}

/** Distinct fill per conditional region so precedence is directly observable. */
const SPECTRUM: Array<[string, string]> = [
  ['wholeTable', '000001'], ['band1Horz', '000002'], ['band2Horz', '000003'],
  ['band1Vert', '000004'], ['band2Vert', '000005'], ['firstCol', '000010'],
  ['lastCol', '000011'], ['firstRow', '000012'], ['lastRow', '000013'],
  ['nwCell', '000020'], ['neCell', '000021'], ['swCell', '000022'], ['seCell', '000023']
]
function spectrumStyle(prefix = 'w'): string {
  return tableStyle(prefix, 'Grid',
    SPECTRUM.map(([type, fill]) => region(prefix, type, shading(prefix, fill))).join(''))
}
function resolveSpectrum(rows: number, columns: number, look: WordTableLook, prefix = 'w', namespace = TRANSITIONAL) {
  return resolveStoryTablePreview(catalog(spectrumStyle(prefix), prefix, namespace), 'Grid',
    { rows, columns, look })
}
function fills(rows: number, columns: number, look: WordTableLook, prefix = 'w', namespace = TRANSITIONAL) {
  return resolveSpectrum(rows, columns, look, prefix, namespace).cells
    .map(row => row.map(cell => (cell.background ?? '').replace('#', '')))
}

describe('source-owned table-style corner regions', () => {
  it('applies the four corners at their physical positions in a 3x3 table', () => {
    expect(fills(3, 3, allOn)).toEqual([
      ['000020', '000012', '000021'],
      ['000010', '000004', '000011'],
      ['000022', '000013', '000023']
    ])
  })

  it('applies the four corners at their physical positions in a 4x4 table', () => {
    expect(fills(4, 4, allOn)).toEqual([
      ['000020', '000012', '000012', '000021'],
      ['000010', '000004', '000005', '000011'],
      ['000010', '000004', '000005', '000011'],
      ['000022', '000013', '000013', '000023']
    ])
  })

  it('overrides bands and the matching edge regions with the corner fill', () => {
    const cells = resolveSpectrum(4, 4, allOn).cells
    // Corners beat first/last row, first/last column and both band axes.
    expect(cells[0][0].background).toBe('#000020')
    expect(cells[0][3].background).toBe('#000021')
    expect(cells[3][0].background).toBe('#000022')
    expect(cells[3][3].background).toBe('#000023')
    // A non-corner edge cell still shows the edge region, and interior cells
    // still show the bands.
    expect(cells[0][1].background).toBe('#000012')
    expect(cells[1][0].background).toBe('#000010')
    expect(cells[1][1].background).toBe('#000004')
  })

  it('lets a corner override the edge borders per edge and keep the untouched edges', () => {
    const style = tableStyle('w', 'Grid',
      region('w', 'firstRow', '<w:tcPr><w:tcBorders><w:top w:val="single" w:sz="6" w:color="111111"/>' +
        '<w:bottom w:val="single" w:sz="6" w:color="333333"/></w:tcBorders></w:tcPr>') +
      region('w', 'nwCell', '<w:tcPr><w:tcBorders><w:top w:val="double" w:sz="12" w:color="222222"/></w:tcBorders></w:tcPr>'))
    const result = resolveStoryTablePreview(catalog(style), 'Grid', { rows: 3, columns: 3, look: allOn })
    expect(result.cells[0][0].borders.top).toEqual({ style: 'double', width: 2, color: '#222222' })
    expect(result.cells[0][0].borders.bottom).toEqual({ style: 'solid', width: 1, color: '#333333' })
    expect(result.cells[0][1].borders.top).toEqual({ style: 'solid', width: 1, color: '#111111' })
    expect(result.table.cells![0][0].borders!.top).toEqual({ style: 'double', width: 2, color: '#222222' })
  })

  it('orders corner run and paragraph fragments last (highest precedence)', () => {
    const style = tableStyle('w', 'Grid',
      region('w', 'firstRow', runColor('w', '111111')) +
      region('w', 'nwCell', runColor('w', '222222') + '<w:pPr><w:jc w:val="center"/></w:pPr>'))
    const result = resolveStoryTablePreview(catalog(style), 'Grid', { rows: 2, columns: 2, look: allOn })
    expect(result.cells[0][0].runProperties.join('')).toContain('111111')
    expect(result.cells[0][0].runProperties.at(-1)).toContain('222222')
    expect(result.cells[0][0].paragraphProperties.at(-1)).toContain('center')
    // A corner with only run/paragraph properties still contributes them but
    // does not invent cell-layer borders.
    expect(result.cells[0][0].borders).toEqual({})
  })

  it('activates a corner only when both of its edge flags are enabled', () => {
    const corners: Array<[string, string, string, number, number, Partial<WordTableLook>]> = [
      ['nwCell', 'firstRow', 'firstColumn', 0, 0, { firstRow: true, firstColumn: true }],
      ['neCell', 'firstRow', 'lastColumn', 0, 1, { firstRow: true, lastColumn: true }],
      ['swCell', 'lastRow', 'firstColumn', 1, 0, { lastRow: true, firstColumn: true }],
      ['seCell', 'lastRow', 'lastColumn', 1, 1, { lastRow: true, lastColumn: true }]
    ]
    for (const [type, rowFlag, columnFlag, row, column, flags] of corners) {
      const style = tableStyle('w', 'Grid', region('w', type, shading('w', 'ABCDEF')))
      const look = (override: Partial<WordTableLook>): WordTableLook => ({ ...allOff, ...override })
      // Both flags on: the physical corner takes the format.
      const on = resolveStoryTablePreview(catalog(style), 'Grid', { rows: 2, columns: 2, look: look(flags) })
      expect(on.cells[row][column].background, `${type} both flags`).toBe('#ABCDEF')
      // Either flag alone: the corner never applies.
      const rowOnly = resolveStoryTablePreview(catalog(style), 'Grid',
        { rows: 2, columns: 2, look: look({ [rowFlag]: true } as Partial<WordTableLook>) })
      expect(rowOnly.cells[row][column].background, `${type} row flag only`).toBeUndefined()
      const columnOnly = resolveStoryTablePreview(catalog(style), 'Grid',
        { rows: 2, columns: 2, look: look({ [columnFlag]: true } as Partial<WordTableLook>) })
      expect(columnOnly.cells[row][column].background, `${type} column flag only`).toBeUndefined()
      const neither = resolveStoryTablePreview(catalog(style), 'Grid', { rows: 2, columns: 2, look: allOff })
      expect(neither.cells[row][column].background, `${type} no flags`).toBeUndefined()
    }
  })

  it('keeps a corner independent of the band-disable flags', () => {
    const style = tableStyle('w', 'Grid', region('w', 'nwCell', shading('w', 'ABCDEF')))
    const result = resolveStoryTablePreview(catalog(style), 'Grid',
      { rows: 2, columns: 2, look: { ...allOn, noHBand: true, noVBand: true } })
    expect(result.cells[0][0].background).toBe('#ABCDEF')
  })

  it('combines nonoverlapping corners inherited across a basedOn chain', () => {
    const style = tableStyle('w', 'Base', region('w', 'nwCell', shading('w', '101010'))) +
      tableStyle('w', 'Grid',
        region('w', 'seCell', shading('w', '202020')) + region('w', 'band1Horz', shading('w', '303030')),
        'Base')
    const result = resolveStoryTablePreview(catalog(style), 'Grid', { rows: 3, columns: 3, look: allOn })
    expect(result.cells[0][0].background).toBe('#101010')
    expect(result.cells[2][2].background).toBe('#202020')
    expect(result.cells[1][1].background).toBe('#303030')
  })

  it('refuses a corner region redefined across an inheritance chain', () => {
    const style = tableStyle('w', 'Base', region('w', 'nwCell', shading('w', '101010'))) +
      tableStyle('w', 'Grid', region('w', 'nwCell', shading('w', '202020')), 'Base')
    expect(() => resolveStoryTablePreview(catalog(style), 'Grid', { rows: 2, columns: 2, look: allOn }))
      .toThrow(/Duplicate source table conditional region/)
  })

  it('resolves corners under a Strict namespace and an alternate prefix', () => {
    expect(fills(2, 2, allOn, 'w', STRICT)[0][0]).toBe('000020')
    expect(fills(2, 2, allOn, 'x', TRANSITIONAL)[0][0]).toBe('000020')
    expect(fills(2, 2, allOn, 'x', STRICT)[1][1]).toBe('000023')
  })

  it('requires captured table-look authority for a corner region', () => {
    const style = tableStyle('w', 'Grid', region('w', 'nwCell', shading('w', 'ABCDEF')))
    expect(() => resolveStoryTablePreview(catalog(style), 'Grid', { rows: 2, columns: 2, look: null }))
      .toThrow(/table-look authority/)
  })

  it('refuses degenerate dimensions whenever a corner is defined', () => {
    const nw = tableStyle('w', 'Grid', region('w', 'nwCell', shading('w', 'ABCDEF')))
    const se = tableStyle('w', 'Grid', region('w', 'seCell', shading('w', 'ABCDEF')))
    for (const [rows, columns] of [[1, 1], [1, 2], [2, 1]] as Array<[number, number]>) {
      expect(() => resolveStoryTablePreview(catalog(nw), 'Grid', { rows, columns, look: allOn }))
        .toThrow(/Degenerate source table dimensions/)
      expect(() => resolveStoryTablePreview(catalog(se), 'Grid', { rows, columns, look: allOn }))
        .toThrow(/Degenerate source table dimensions/)
    }
    // Degenerate dimensions are refused on the definition alone, even when the
    // activating flags are all off.
    expect(() => resolveStoryTablePreview(catalog(nw), 'Grid', { rows: 1, columns: 2, look: allOff }))
      .toThrow(/Degenerate source table dimensions/)
    // The 2x2 boundary is admitted.
    expect(() => resolveStoryTablePreview(catalog(nw), 'Grid', { rows: 2, columns: 2, look: allOn })).not.toThrow()
    // Degenerate dimensions without a corner definition still resolve.
    const bandOnly = tableStyle('w', 'Grid', region('w', 'band1Horz', shading('w', 'ABCDEF')))
    expect(() => resolveStoryTablePreview(catalog(bandOnly), 'Grid', { rows: 1, columns: 2, look: allOn })).not.toThrow()
  })

  it('refuses malformed, foreign and unknown conditional regions', () => {
    const cases: Array<[string, RegExp]> = [
      [region('w', 'bogusCell', shading('w', 'ABCDEF')), /conditional region: bogusCell/],
      [region('w', '', shading('w', 'ABCDEF')), /conditional region: /],
      ['<w:tblStylePr><w:tcPr><w:shd w:fill="ABCDEF"/></w:tcPr></w:tblStylePr>', /conditional region: /],
      ['<w:tblStylePr xmlns:x="urn:foreign" x:type="nwCell"><w:tcPr><w:shd w:fill="ABCDEF"/></w:tcPr></w:tblStylePr>',
        /conditional region: /]
    ]
    for (const [markup, pattern] of cases) {
      expect(() => resolveStoryTablePreview(catalog(tableStyle('w', 'Grid', markup)), 'Grid',
        { rows: 2, columns: 2, look: allOn })).toThrow(pattern)
    }
  })

  it('refuses hostile properties inside a corner region', () => {
    const cases: Array<[string, RegExp]> = [
      [region('w', 'nwCell', '<w:trPr><w:cantSplit/></w:trPr>'), /conditional row properties/],
      [region('w', 'nwCell', '<w:tblPr><w:tblW w:w="0" w:type="auto"/></w:tblPr>'), /conditional table properties/],
      [region('w', 'nwCell', '<w:cnfStyle w:val="100000000000"/>'), /conditional property: w:cnfStyle/],
      [region('w', 'nwCell', '<w:tcPr><w:vAlign w:val="center"/></w:tcPr>'), /cell property: w:vAlign/],
      [region('w', 'nwCell', '<w:tcPr><w:tcBorders><w:insideH w:val="single"/></w:tcBorders></w:tcPr>'),
        /cell border edge/],
      [region('w', 'nwCell', '<w:tcPr><w:shd w:val="solid" w:fill="ABCDEF"/></w:tcPr>'), /shading/],
      [region('w', 'nwCell', '<w:tcPr><w:shd w:fill="nothex"/></w:tcPr>'), /shading/]
    ]
    for (const [markup, pattern] of cases) {
      expect(() => resolveStoryTablePreview(catalog(tableStyle('w', 'Grid', markup)), 'Grid',
        { rows: 2, columns: 2, look: allOn })).toThrow(pattern)
    }
  })

  it('refuses a duplicated corner region within one style', () => {
    const style = tableStyle('w', 'Grid',
      region('w', 'seCell', shading('w', '101010')) + region('w', 'seCell', shading('w', '202020')))
    expect(() => resolveStoryTablePreview(catalog(style), 'Grid', { rows: 2, columns: 2, look: allOn }))
      .toThrow(/Duplicate source table conditional region/)
  })

  it('leaves the captured catalog and source bytes unchanged across repeated projection', () => {
    const parts: OoxmlZipPart[] = [
      { name: 'word/_rels/document.xml.rels', data: Buffer.from(RELATIONSHIPS) },
      { name: 'word/styles.xml', data: Buffer.from(
        `<w:styles xmlns:w="${TRANSITIONAL}">${spectrumStyle()}</w:styles>`) }
    ]
    const catalogSnapshot = JSON.stringify(readStyleCatalog(parts))
    const bytes = parts.map(part => Buffer.from(part.data))
    const parsed = readStyleCatalog(parts)!
    for (let index = 0; index < 2; index++) {
      resolveStoryTablePreview(parsed, 'Grid', { rows: 4, columns: 4, look: allOn })
    }
    expect(JSON.stringify(parsed)).toBe(catalogSnapshot)
    parts.forEach((part, index) => expect(part.data).toEqual(bytes[index]))
  })
})
