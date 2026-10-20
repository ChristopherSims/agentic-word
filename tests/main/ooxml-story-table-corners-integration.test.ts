/**
 * Source-bound integration proof for conditional corner formatting
 * (`nwCell`/`neCell`/`swCell`/`seCell`) in header/footer story tables.
 *
 * The resolver unit contract lives in `ooxml-story-table-corners.test.ts`;
 * this file proves the *whole* source-owned preview path: a captured header or
 * footer part owns the table, its `w:tblLook` (not the model) decides which
 * corners Word would apply, and the resolved corner cell presentation flows
 * through the shared renderer for every story kind/variant without touching
 * the package bytes or the story model.
 *
 * Corner regions are admitted only when both of the corner's edge flags are
 * set (Word's conditional-formatting precedence puts corners last), and a
 * degenerate (<2x2) corner table still refuses instead of guessing a grid.
 */
import { describe, expect, it } from 'vitest'
import { readStyleCatalog } from '../../src/main/ooxml/styles'
import { renderSourceOwnedStoryPreview } from '../../src/main/ooxml/story-preview'
import { resolveStoryTablePreview } from '../../src/main/ooxml/story-table-preview'
import type { OoxmlZipPart } from '../../src/main/ooxml-zip'

const W = 'http://schemas.openxmlformats.org/wordprocessingml/2006/main'
const R = 'http://schemas.openxmlformats.org/officeDocument/2006/relationships'
const PIN = 'a'.repeat(64)

/** All four edge flags set, vertical banding disabled: every corner is admitted. */
const LOOK_ALL = '<w:tblLook w:firstRow="1" w:lastRow="1" w:firstColumn="1" w:lastColumn="1" w:noHBand="0" w:noVBand="1"/>'
/** Only the row edges: no corner can be admitted. */
const LOOK_ROWS = '<w:tblLook w:firstRow="1" w:lastRow="1" w:firstColumn="0" w:lastColumn="0" w:noHBand="0" w:noVBand="1"/>'
/** Only the column edges: no corner can be admitted. */
const LOOK_COLUMNS = '<w:tblLook w:firstRow="0" w:lastRow="0" w:firstColumn="1" w:lastColumn="1" w:noHBand="0" w:noVBand="1"/>'

/** Distinct per-corner fill / run / border colors keep every count unambiguous. */
const FILL = { nwCell: 'A10001', neCell: 'A10002', swCell: 'A10003', seCell: 'A10004' } as const
const RUN = { nwCell: 'B10001', neCell: 'B10002', swCell: 'B10003', seCell: 'B10004' } as const
const BORDER = { nwCell: 'C10001', neCell: 'C10002', swCell: 'C10003', seCell: 'C10004' } as const

/** Edge + band regions plus one region per physical corner. */
function cornerRegions(extra = ''): string {
  const corner = (type: keyof typeof FILL, edge: string): string =>
    `<w:tblStylePr w:type="${type}">` +
    `<w:tcPr><w:shd w:val="clear" w:fill="${FILL[type]}"/>` +
    `<w:tcBorders><w:${edge} w:val="double" w:sz="12" w:color="${BORDER[type]}"/></w:tcBorders></w:tcPr>` +
    `<w:rPr><w:b/><w:color w:val="${RUN[type]}"/></w:rPr>` +
    `<w:pPr><w:jc w:val="center"/></w:pPr>` +
    `</w:tblStylePr>`
  return (
    '<w:tblStylePr w:type="firstRow"><w:tcPr><w:shd w:val="clear" w:fill="111111"/></w:tcPr>' +
    '<w:rPr><w:color w:val="778899"/></w:rPr></w:tblStylePr>' +
    '<w:tblStylePr w:type="lastRow"><w:tcPr><w:shd w:val="clear" w:fill="222222"/></w:tcPr></w:tblStylePr>' +
    '<w:tblStylePr w:type="firstCol"><w:tcPr><w:shd w:val="clear" w:fill="333333"/></w:tcPr></w:tblStylePr>' +
    '<w:tblStylePr w:type="lastCol"><w:tcPr><w:shd w:val="clear" w:fill="444444"/></w:tcPr></w:tblStylePr>' +
    '<w:tblStylePr w:type="band1Horz"><w:tcPr><w:shd w:val="clear" w:fill="555555"/></w:tcPr></w:tblStylePr>' +
    '<w:tblStylePr w:type="band2Horz"><w:tcPr><w:shd w:val="clear" w:fill="666666"/></w:tcPr></w:tblStylePr>' +
    corner('nwCell', 'top') + corner('neCell', 'right') + corner('swCell', 'left') + corner('seCell', 'bottom') +
    extra
  )
}

function cornerStyles(extra = '', tableRunProperties = ''): string {
  return `<w:styles xmlns:w="${W}">` +
    '<w:docDefaults><w:rPrDefault><w:rPr><w:rFonts w:ascii="Calibri"/><w:sz w:val="22"/></w:rPr></w:rPrDefault></w:docDefaults>' +
    '<w:style w:type="table" w:styleId="CornerGrid">' +
    '<w:tblPr><w:tblBorders><w:top w:val="single" w:sz="6" w:color="101010"/></w:tblBorders></w:tblPr>' +
    (tableRunProperties ? `<w:rPr>${tableRunProperties}</w:rPr>` : '') +
    cornerRegions(extra) +
    '</w:style></w:styles>'
}

function parts(stylesXml = cornerStyles()): OoxmlZipPart[] {
  return [
    { name: '[Content_Types].xml', data: Buffer.from(
      '<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">' +
      '<Default Extension="xml" ContentType="application/xml"/></Types>') },
    { name: 'word/document.xml', data: Buffer.from(`<w:document xmlns:w="${W}"><w:body/></w:document>`) },
    { name: 'word/_rels/document.xml.rels', data: Buffer.from(
      '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">' +
      `<Relationship Id="s" Type="${R}/styles" Target="styles.xml"/></Relationships>`) },
    { name: 'word/styles.xml', data: Buffer.from(stylesXml) }
  ]
}

/** Captured header/footer part owning a table with the given shape and look. */
function sourceTable(rows: number, columns: number, look = LOOK_ALL, styleId = 'CornerGrid'): string {
  const body = Array.from({ length: rows }, (_row, row) =>
    '<w:tr>' + Array.from({ length: columns }, (_col, column) =>
      `<w:tc><w:p><w:r><w:t>R${row}C${column}</w:t></w:r></w:p></w:tc>`).join('') + '</w:tr>').join('')
  return `<w:hdr xmlns:w="${W}"><w:tbl><w:tblPr><w:tblStyle w:val="${styleId}"/>${look}</w:tblPr>` +
    `<w:tblGrid>${'<w:gridCol/>'.repeat(columns)}</w:tblGrid>${body}</w:tbl></w:hdr>`
}

interface StoryModel { version: number; stories: Array<Record<string, unknown>> }

function storyModel(kind: string, variant: string, rows: number, columns: number,
  options: { styleId?: string; partName?: string } = {}): StoryModel {
  const content = [{
    type: 'wordStoryTable', attrs: { styleId: options.styleId ?? 'CornerGrid' },
    content: Array.from({ length: rows }, (_row, row) => ({
      type: 'wordStoryTableRow',
      content: Array.from({ length: columns }, (_col, column) => ({
        type: 'wordStoryTableCell',
        content: [{ type: 'paragraph', content: [{ type: 'text', text: `R${row}C${column}` }] }]
      }))
    }))
  }]
  return { version: 1, stories: [{
    kind, variant,
    ...(options.partName ? { partName: options.partName, relationshipId: 'h', checksum: 'sha256:' + PIN } : {}),
    model: { type: 'doc', content }
  }] }
}

function boundSource(rows = 3, columns = 3, look = LOOK_ALL, stylesXml = cornerStyles()) {
  const source = parts(stylesXml)
  source.push({ name: 'word/header1.xml', data: Buffer.from(sourceTable(rows, columns, look)) })
  return source
}

function project(source: OoxmlZipPart[], story: unknown): string {
  return renderSourceOwnedStoryPreview(source, story, PIN).html[0]
}

function count(html: string, pattern: RegExp): number {
  return (html.match(pattern) || []).length
}

/** The corner-cell paragraph node inside a freshly built story model. */
function cornerParagraph(story: StoryModel, row: number, column: number): Record<string, unknown> {
  const table = (story.stories[0].model as { content: Array<Record<string, unknown>> }).content[0]
  const rows = table.content as Array<Record<string, unknown>>
  const cells = rows[row].content as Array<Record<string, unknown>>
  const paragraphs = cells[column].content as Array<Record<string, unknown>>
  return paragraphs[0]
}

describe('source-bound story table corner integration', () => {
  it.each([
    ['header', 'default'], ['header', 'first'], ['header', 'even'],
    ['footer', 'default'], ['footer', 'first'], ['footer', 'even']
  ] as const)('projects every corner region for the %s %s story', (kind, variant) => {
    const source = boundSource()
    const html = project(source, storyModel(kind, variant, 3, 3, { partName: 'word/header1.xml' }))
    for (const color of Object.values(FILL)) expect(html).toContain(`background-color:#${color}`)
    for (const color of Object.values(BORDER)) expect(html).toContain(`#${color}`)
    expect(count(html, /text-align:center/g)).toBe(4)
  })

  it('maps every physical corner to its own cell and leaves edges and interior to their regions', () => {
    const catalog = readStyleCatalog(parts())!
    const look = { firstRow: true, lastRow: true, firstColumn: true, lastColumn: true, noHBand: false, noVBand: true }
    const result = resolveStoryTablePreview(catalog, 'CornerGrid', { rows: 3, columns: 3, look })
    expect(result.cellPresentation).toBe(true)
    // Each corner owns exactly one physical cell.
    expect(result.cells[0][0].background).toBe('#' + FILL.nwCell)
    expect(result.cells[0][2].background).toBe('#' + FILL.neCell)
    expect(result.cells[2][0].background).toBe('#' + FILL.swCell)
    expect(result.cells[2][2].background).toBe('#' + FILL.seCell)
    // Edge and interior cells keep their edge/band fills (no corner bleed).
    expect(result.cells[0][1].background).toBe('#111111')
    expect(result.cells[2][1].background).toBe('#222222')
    expect(result.cells[1][0].background).toBe('#333333')
    expect(result.cells[1][2].background).toBe('#444444')
    expect(result.cells[1][1].background).toBe('#555555')
    // The shared preview overrides mirror the resolved grid.
    expect(result.table.cells![0][0].background).toBe('#' + FILL.nwCell)
    expect(result.table.cells![2][2].background).toBe('#' + FILL.seCell)
    expect(result.table.cells![0][1].background).toBe('#111111')
    // Corner run/paragraph fragments travel with the corner cell only.
    expect(result.cells[0][0].runProperties.join('')).toContain(RUN.nwCell)
    expect(result.cells[0][0].paragraphProperties.join('')).toContain('center')
    expect(result.cells[1][1].runProperties.join('')).toBe('')
    expect(result.cells[1][1].paragraphProperties.join('')).toBe('')
  })

  it('renders each corner fill, border, run color and alignment exactly once per corner', () => {
    const html = project(boundSource(), storyModel('header', 'default', 3, 3, { partName: 'word/header1.xml' }))
    // Corner fills replace the edge/band fill on their own cell.
    for (const color of Object.values(FILL)) expect(count(html, new RegExp(`background-color:#${color}`, 'g'))).toBe(1)
    // The remaining edge/band cells are unchanged; band2 has no interior row here.
    for (const color of ['111111', '222222', '333333', '444444', '555555'])
      expect(count(html, new RegExp(`background-color:#${color}`, 'g'))).toBe(1)
    expect(count(html, /background-color:#666666/g)).toBe(0)
    // Corner borders override the table edge on exactly the corner cells.
    expect(count(html, /border-top:2px double #C10001/g)).toBe(1)
    expect(count(html, /border-right:2px double #C10002/g)).toBe(1)
    expect(count(html, /border-left:2px double #C10003/g)).toBe(1)
    expect(count(html, /border-bottom:2px double #C10004/g)).toBe(1)
    expect(count(html, /border-top:1px solid #101010/g)).toBe(2)
    // Corner run properties win over the first-row edge run color on the corner
    // cells and appear on the paragraph default presentation and the run.
    // (The shared renderer lowercases resolved run colors.)
    expect(count(html, /color:#b10001/g)).toBe(2)
    expect(count(html, /color:#b10002/g)).toBe(2)
    expect(count(html, /color:#778899/g)).toBe(2)
    expect(count(html, /text-align:center/g)).toBe(4)
  })

  it('supports the minimum 2x2 corner table where every cell is a corner', () => {
    const html = project(boundSource(2, 2), storyModel('header', 'default', 2, 2, { partName: 'word/header1.xml' }))
    for (const color of Object.values(FILL)) expect(count(html, new RegExp(`background-color:#${color}`, 'g'))).toBe(1)
    // Every physical cell is a corner, so no plain edge fill survives.
    for (const color of ['111111', '222222', '333333', '444444'])
      expect(count(html, new RegExp(`background-color:#${color}`, 'g'))).toBe(0)
    expect(count(html, /text-align:center/g)).toBe(4)
  })

  it('admits a corner only when both of its edge flags are set', () => {
    const rowsOnly = project(boundSource(3, 3, LOOK_ROWS),
      storyModel('header', 'default', 3, 3, { partName: 'word/header1.xml' }))
    expect(rowsOnly).toContain('background-color:#111111')
    for (const color of Object.values(FILL)) expect(rowsOnly).not.toContain(`background-color:#${color}`)
    const columnsOnly = project(boundSource(3, 3, LOOK_COLUMNS),
      storyModel('header', 'default', 3, 3, { partName: 'word/header1.xml' }))
    expect(columnsOnly).toContain('background-color:#333333')
    for (const color of Object.values(FILL)) expect(columnsOnly).not.toContain(`background-color:#${color}`)
  })

  it('derives corner admission from the captured look, never from the model', () => {
    const all = project(boundSource(), storyModel('header', 'default', 3, 3, { partName: 'word/header1.xml' }))
    expect(all).toContain('background-color:#A10001')
    const columnsOnly = project(boundSource(3, 3, LOOK_COLUMNS),
      storyModel('header', 'default', 3, 3, { partName: 'word/header1.xml' }))
    expect(columnsOnly).not.toContain('background-color:#A10001')
  })

  it('layers corner run and paragraph properties below paragraph styles and above table/edge regions', () => {
    const stylesXml = cornerStyles('', '<w:color w:val="778899"/>').replace('</w:styles>',
      '<w:style w:type="paragraph" w:styleId="Body"><w:rPr><w:color w:val="123456"/></w:rPr>' +
      '<w:pPr><w:jc w:val="right"/></w:pPr></w:style></w:styles>')
    const source = boundSource(3, 3, LOOK_ALL, stylesXml)
    const story = storyModel('header', 'default', 3, 3, { partName: 'word/header1.xml' })
    cornerParagraph(story, 0, 0).attrs = { styleId: 'Body' }
    const html = project(source, story)
    // Corner bold applies (the paragraph style does not set bold).
    expect(html).toContain('font-weight:bold')
    // The paragraph style color beats the corner run color and the table style.
    expect(html).toContain('color:#123456')
    expect(html).not.toContain('#b10001')
    // The paragraph style alignment beats the corner paragraph alignment; the
    // other three corners keep their own centered alignment.
    expect(count(html, /text-align:right/g)).toBe(1)
    expect(count(html, /text-align:center/g)).toBe(3)
  })

  it('keeps the existing band projection intact beside corner regions', () => {
    const html = project(boundSource(), storyModel('header', 'default', 3, 3, { partName: 'word/header1.xml' }))
    // Band 1 lands on the single interior row, band 2 has no remaining row.
    expect(count(html, /background-color:#555555/g)).toBe(1)
    expect(count(html, /background-color:#666666/g)).toBe(0)
    const disabled = boundSource(3, 3,
      '<w:tblLook w:firstRow="1" w:lastRow="1" w:firstColumn="1" w:lastColumn="1" w:noHBand="1" w:noVBand="1"/>')
    const disabledHtml = project(disabled, storyModel('header', 'default', 3, 3, { partName: 'word/header1.xml' }))
    expect(disabledHtml).not.toContain('background-color:#555555')
    expect(disabledHtml).toContain('background-color:#A10001')
  })

  it('leaves the source package and story model untouched and projects deterministically', () => {
    const source = boundSource()
    const story = storyModel('header', 'default', 3, 3, { partName: 'word/header1.xml' })
    const bytes = source.map(part => Buffer.from(part.data))
    const model = JSON.stringify(story)
    const first = project(source, story)
    const second = project(source, story)
    expect(second).toBe(first)
    expect(JSON.stringify(story)).toBe(model)
    source.forEach((part, index) => expect(part.data).toEqual(bytes[index]))
  })

  it('admits only the north-west corner for an unbound table using the authored look', () => {
    const html = project(parts(), storyModel('header', 'default', 3, 3))
    expect(html).toContain('background-color:#A10001')
    for (const type of ['neCell', 'swCell', 'seCell'] as const)
      expect(html).not.toContain(`background-color:#${FILL[type]}`)
  })

  it('refuses a missing captured story part', () => {
    expect(() => project(parts(), storyModel('header', 'default', 3, 3, { partName: 'word/missing.xml' })))
      .toThrow(/Missing captured story part/)
  })

  it('refuses a forged source table style or shape', () => {
    const styled = parts()
    styled.push({ name: 'word/header1.xml', data: Buffer.from(sourceTable(3, 3, LOOK_ALL, 'Other')) })
    expect(() => project(styled, storyModel('header', 'default', 3, 3, { partName: 'word/header1.xml' })))
      .toThrow(/style correspondence changed/)
    const shaped = parts()
    shaped.push({ name: 'word/header1.xml', data: Buffer.from(sourceTable(4, 3)) })
    expect(() => project(shaped, storyModel('header', 'default', 3, 3, { partName: 'word/header1.xml' })))
      .toThrow(/correspondence changed/)
  })

  it.each([
    ['row properties', '<w:tblStylePr w:type="nwCell"><w:trPr/></w:tblStylePr>', /conditional row properties/],
    ['table properties', '<w:tblStylePr w:type="nwCell"><w:tblPr/></w:tblStylePr>', /conditional table properties/],
    ['an unknown child', '<w:tblStylePr w:type="nwCell"><w:foo/></w:tblStylePr>', /Unsupported source table conditional property/],
    ['a cnfStyle cell mask', '<w:tblStylePr w:type="nwCell"><w:tcPr><w:cnfStyle w:firstRow="1" w:firstColumn="1"/></w:tcPr></w:tblStylePr>', /cnfStyle/],
    ['a duplicate region', '<w:tblStylePr w:type="nwCell"/><w:tblStylePr w:type="nwCell"/>', /Duplicate source table conditional region/]
  ])('refuses a corner region carrying %s', (_label, extra, pattern) => {
    const source = parts(cornerStyles(extra as string))
    source.push({ name: 'word/header1.xml', data: Buffer.from(sourceTable(3, 3)) })
    expect(() => project(source, storyModel('header', 'default', 3, 3, { partName: 'word/header1.xml' })))
      .toThrow(pattern as RegExp)
  })

  it('refuses a merged source table that cannot correspond to the story grid', () => {
    const source = parts()
    const merged = `<w:hdr xmlns:w="${W}"><w:tbl><w:tblPr><w:tblStyle w:val="CornerGrid"/>${LOOK_ALL}</w:tblPr>` +
      '<w:tblGrid><w:gridCol/><w:gridCol/><w:gridCol/></w:tblGrid>' +
      '<w:tr><w:tc><w:tcPr><w:gridSpan w:val="2"/></w:tcPr><w:p><w:r><w:t>R0C0</w:t></w:r></w:p></w:tc>' +
      '<w:tc><w:p><w:r><w:t>R0C2</w:t></w:r></w:p></w:tc></w:tr>' +
      '<w:tr>' + [0, 1, 2].map(column => `<w:tc><w:p><w:r><w:t>R1C${column}</w:t></w:r></w:p></w:tc>`).join('') + '</w:tr>' +
      '<w:tr>' + [0, 1, 2].map(column => `<w:tc><w:p><w:r><w:t>R2C${column}</w:t></w:r></w:p></w:tc>`).join('') + '</w:tr>' +
      '</w:tbl></w:hdr>'
    source.push({ name: 'word/header1.xml', data: Buffer.from(merged) })
    expect(() => project(source, storyModel('header', 'default', 3, 3, { partName: 'word/header1.xml' })))
      .toThrow(/correspondence changed/)
  })

  it.each([
    ['single-row', 1, 3],
    ['single-column', 3, 1]
  ])('refuses a degenerate %s corner table', (_label, rows, columns) => {
    const source = parts()
    source.push({ name: 'word/header1.xml', data: Buffer.from(sourceTable(rows as number, columns as number)) })
    expect(() => project(source, storyModel('header', 'default', rows as number, columns as number,
      { partName: 'word/header1.xml' }))).toThrow(/corner|degenerate/i)
  })
})
