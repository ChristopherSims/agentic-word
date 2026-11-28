import { createHash } from 'crypto'
import { describe, expect, it } from 'vitest'
import { renderSourceOwnedStoryPreview } from '../../src/main/ooxml/story-preview'
import { wordTableLookBitmask } from '../../src/main/ooxml/story-table-look'
import type { OoxmlZipPart } from '../../src/main/ooxml-zip'

const W = 'http://schemas.openxmlformats.org/wordprocessingml/2006/main'
const R = 'http://schemas.openxmlformats.org/officeDocument/2006/relationships'
const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jRZkAAAAASUVORK5CYII=', 'base64')
const checksum = 'sha256:' + createHash('sha256').update(png).digest('hex')
function parts(): OoxmlZipPart[] {
  return [
    { name: '[Content_Types].xml', data: Buffer.from('<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="png" ContentType="image/png"/></Types>') },
    { name: 'word/document.xml', data: Buffer.from(`<w:document xmlns:w="${W}"><w:body/></w:document>`) },
    { name: 'word/_rels/document.xml.rels', data: Buffer.from(`<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="s" Type="${R}/styles" Target="styles.xml"/><Relationship Id="n" Type="${R}/numbering" Target="numbering.xml"/></Relationships>`) },
    { name: 'word/styles.xml', data: Buffer.from(`<w:styles xmlns:w="${W}"><w:docDefaults><w:rPrDefault><w:rPr><w:rFonts w:ascii="Calibri"/><w:sz w:val="22"/></w:rPr></w:rPrDefault></w:docDefaults><w:style w:type="paragraph" w:styleId="Base"><w:rPr><w:b/><w:color w:val="123456"/></w:rPr><w:pPr><w:jc w:val="center"/><w:spacing w:before="120"/></w:pPr></w:style><w:style w:type="paragraph" w:styleId="Header"><w:basedOn w:val="Base"/><w:rPr><w:i/></w:rPr><w:pPr><w:numPr><w:numId w:val="1"/></w:numPr></w:pPr></w:style></w:styles>`) },
    { name: 'word/numbering.xml', data: Buffer.from(`<w:numbering xmlns:w="${W}"><w:abstractNum w:abstractNumId="0"><w:lvl w:ilvl="0"><w:start w:val="1"/><w:numFmt w:val="upperLetter"/><w:lvlText w:val="%1."/><w:pPr><w:ind w:left="360" w:hanging="180"/></w:pPr></w:lvl></w:abstractNum><w:num w:numId="1"><w:abstractNumId w:val="0"/><w:lvlOverride w:ilvl="0"><w:startOverride w:val="26"/></w:lvlOverride></w:num></w:numbering>`) },
    { name: 'word/media/logo.png', data: png }
  ]
}
function stories() {
  return { version: 1, stories: [{ kind: 'header', variant: 'default', model: { type: 'doc', content: [
    { type: 'paragraph', attrs: { styleId: 'Header' }, content: [{ type: 'text', text: 'Owned <header>' },
      { type: 'wordStoryImage', attrs: { checksum, mediaType: 'image/png', width: 24, height: 12, alt: 'Logo' } }] },
    { type: 'paragraph', attrs: { styleId: 'Header', wordParagraphFormat: { version: 1, before: 60 }, textAlign: 'right' }, content: [{ type: 'text', text: 'Next' }] },
    { type: 'wordStoryTable', content: [{ type: 'wordStoryTableRow', content: [
      { type: 'wordStoryTableCell', content: [{ type: 'paragraph', content: [{ type: 'text', text: 'Cell' }] }] }
    ] }] }
  ] } }] }
}
describe('source-owned rich story preview', () => {
  it.each([
    ['hex', 15, ['F.', '10.']],
    ['decimalFullWidth', 9, ['９.', '１０.']],
    ['decimalEnclosedCircle', 19, ['⑲.', '⑳.']]
  ] as const)('resolves %s list counters from source in headers and footers', (format, start, labels) => {
    const source = parts()
    const numbering = source.find(part => part.name === 'word/numbering.xml')!
    numbering.data = Buffer.from(numbering.data.toString().replace('upperLetter', format)
      .replace('w:val="26"', `w:val="${start}"`))
    for (const kind of ['header', 'footer']) {
      const model = stories()
      model.stories[0].kind = kind
      const html = renderSourceOwnedStoryPreview(source, model, 'a'.repeat(64)).html[0]
      labels.forEach(label => expect(html).toContain(`>${label}</span>`))
    }
    if (format === 'decimalEnclosedCircle') {
      numbering.data = Buffer.from(numbering.data.toString().replace('w:val="19"', 'w:val="20"'))
      expect(() => renderSourceOwnedStoryPreview(source, stories(), 'a'.repeat(64))).toThrow(/1\.\.20/)
    }
  })

  it('approves source-bound formatted page fields but refuses chapter PAGE and forged formats', () => {
    for (const kind of ['page', 'numPages'] as const) {
      const source = parts()
      const instruction = `${kind === 'page' ? 'PAGE' : 'NUMPAGES'} \\* Hex`
      source.push({ name: 'word/header1.xml', data: Buffer.from(`<w:hdr xmlns:w="${W}"><w:p>` +
        `<w:fldSimple w:instr="${instruction}"><w:r><w:t>A</w:t></w:r></w:fldSimple></w:p></w:hdr>`) })
      const model = { version: 1, stories: [{ kind: 'header', variant: 'default',
        partName: 'word/header1.xml', relationshipId: 'h', checksum: 'sha256:' + 'a'.repeat(64),
        model: { type: 'doc', content: [{ type: 'paragraph', content: [
          { type: 'wordField', attrs: { kind, numberFormat: 'Hex', cached: 'A', form: 'simple' } }
        ] }] } }] }
      const html = renderSourceOwnedStoryPreview(source, model, 'a'.repeat(64)).html[0]
      expect(html).toContain('data-word-page-dynamic="true" data-word-page-number-format="Hex"')
      const forged = structuredClone(model)
      forged.stories[0].model.content[0].content[0].attrs.numberFormat = 'ROMAN'
      expect(() => renderSourceOwnedStoryPreview(source, forged, 'a'.repeat(64))).toThrow(/instruction correspondence/)
      source.find(part => part.name === 'word/_rels/document.xml.rels')!.data = Buffer.from(
        `<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">` +
        `<Relationship Id="h" Type="${R}/header" Target="header1.xml"/></Relationships>`)
      source.find(part => part.name === 'word/document.xml')!.data = Buffer.from(
        `<w:document xmlns:w="${W}" xmlns:r="${R}"><w:body><w:p/><w:sectPr>` +
        `<w:headerReference w:type="default" r:id="h"/><w:pgNumType w:chapStyle="1" w:chapSep="hyphen"/>` +
        `</w:sectPr></w:body></w:document>`)
      if (kind === 'page') expect(() => renderSourceOwnedStoryPreview(source, model, 'a'.repeat(64))).toThrow(/chapter/)
      else expect(() => renderSourceOwnedStoryPreview(source, model, 'a'.repeat(64))).not.toThrow()
    }
  })
  it('resolves exact raster bytes, inherited style/default typography and ordinary tables', () => {
    const source = parts(), story = stories(), before = JSON.stringify(story), bytes = source.map(part => Buffer.from(part.data))
    const result = renderSourceOwnedStoryPreview(source, story, 'a'.repeat(64))
    expect(result.storiesIdentity).toBe(before)
    expect(result.html[0]).toContain(`src="data:image/png;base64,${png.toString('base64')}"`)
    expect(result.html[0]).toContain('font-weight:bold;font-style:italic')
    expect(result.html[0]).toContain('font-size:14.666666666666666px;font-family:Calibri')
    expect(result.html[0]).toContain('color:#123456')
    expect(result.html[0]).toContain('text-align:center')
    expect(result.html[0]).toContain('Owned &lt;header&gt;')
    expect(result.html[0]).toContain('<table style=')
    expect(JSON.stringify(story)).toBe(before)
    source.forEach((part, index) => expect(part.data).toEqual(bytes[index]))
  })
  it('uses real numbering overrides and Word repeated-letter labels, including style inheritance', () => {
    const html = renderSourceOwnedStoryPreview(parts(), stories(), 'a'.repeat(64)).html[0]
    expect(html).toContain('>Z.</span>')
    expect(html).toContain('>AA.</span>')
    expect(html).toContain('margin-left:24px')
    expect(html).toContain('text-indent:-12px')
    expect(html).toContain('margin-top:4px')
    expect(html).toContain('text-align:right')
  })
  it('refuses forged/missing image identity and changed asset bytes', () => {
    const missing = parts().filter(part => !part.name.includes('/media/'))
    expect(() => renderSourceOwnedStoryPreview(missing, stories(), 'a'.repeat(64))).toThrow(/verified package media/)
    const changed = parts()
    changed.find(part => part.name.includes('/media/'))!.data = Buffer.from(png).fill(0, png.length - 5)
    expect(() => renderSourceOwnedStoryPreview(changed, stories(), 'a'.repeat(64))).toThrow(/verified package media/)
  })
  it('refuses unknown styles and numbering rather than printing guessed presentations', () => {
    const style = stories()
    style.stories[0].model.content[0].attrs!.styleId = 'NotOwned'
    expect(() => renderSourceOwnedStoryPreview(parts(), style, 'a'.repeat(64))).toThrow(/style.*defined|source-owned paragraph style/)
    const source = parts().filter(part => part.name !== 'word/numbering.xml')
    expect(() => renderSourceOwnedStoryPreview(source, stories(), 'a'.repeat(64))).toThrow()
  })
  it('renders bar tab stops as rules and unsupported inherited effects refuse while carrying inert stops', () => {
    const story = stories()
    story.stories[0].model.content[1].attrs =
      { textAlign: 'right', wordParagraphFormat: { version: 1, tabs: [{ position: 720, alignment: 'bar' }] } } as any
    const barred = renderSourceOwnedStoryPreview(parts(), story, 'a'.repeat(64)).html[0]
    // A bar stop draws its rule even without a tab character.
    expect(barred).toContain('data-word-tab-bars="48"')
    expect(barred).toContain('data-word-tab-stops=""')
    expect(barred).toContain('data-word-tab-bar="48"')
    // A modeled stop with no tab character cannot move text: it is carried and
    // validated, not refused, and no measured layout is emitted for it.
    const inert = stories()
    inert.stories[0].model.content[1].attrs =
      { textAlign: 'right', wordParagraphFormat: { version: 1, tabs: [{ position: 720, alignment: 'left' }] } } as any
    const inertHtml = renderSourceOwnedStoryPreview(parts(), inert, 'a'.repeat(64)).html[0]
    expect(inertHtml).toContain('text-align:right')
    expect(inertHtml).not.toContain('data-word-tab-stops')
    const source = parts()
    source.find(part => part.name === 'word/styles.xml')!.data = Buffer.from(source.find(part => part.name === 'word/styles.xml')!.data.toString().replace('<w:b/>', '<w:vanish/>'))
    expect(() => renderSourceOwnedStoryPreview(source, stories(), 'a'.repeat(64))).toThrow(/inherited story run/)
  })
  it('maps source run overrides without losing inherited typography or rounding font sizes', () => {
    const source = parts(), story = stories()
    Object.assign(story.stories[0], { partName: 'word/header1.xml', relationshipId: 'h', checksum: 'sha256:' + 'a'.repeat(64) })
    source.push({ name: 'word/header1.xml', data: Buffer.from(`<w:hdr xmlns:w="${W}"><w:p><w:r><w:t>Owned &lt;header&gt;</w:t></w:r></w:p><w:p><w:r><w:rPr><w:b w:val="0"/><w:sz w:val="21"/></w:rPr><w:t>Next</w:t></w:r></w:p><w:tbl><w:tr><w:tc><w:p><w:r><w:t>Cell</w:t></w:r></w:p></w:tc></w:tr></w:tbl></w:hdr>`) })
    const html = renderSourceOwnedStoryPreview(source, story, 'a'.repeat(64)).html[0]
    expect(html).toContain('font-weight:normal;font-style:italic;color:#123456;font-size:14px')
    expect(html).toContain('font-size:14.666666666666666px')
    const changed = source.find(part => part.name === 'word/header1.xml')!
    changed.data = Buffer.from(changed.data.toString().replace('Next', 'Foreign'))
    expect(() => renderSourceOwnedStoryPreview(source, story, 'a'.repeat(64))).toThrow(/run text changed/)
  })
  it('refuses missing captured parts, cyclic styles, unsupported table styles and invalid package pins', () => {
    const story = stories()
    Object.assign(story.stories[0], { partName: 'word/missing.xml', relationshipId: 'h', checksum: 'sha256:' + 'a'.repeat(64) })
    expect(() => renderSourceOwnedStoryPreview(parts(), story, 'a'.repeat(64))).toThrow(/Missing captured/)
    expect(() => renderSourceOwnedStoryPreview(parts(), stories(), 'not-a-pin')).toThrow(/package pin/)
    const source = parts()
    const style = source.find(part => part.name === 'word/styles.xml')!
    style.data = Buffer.from(style.data.toString().replace('<w:rPr><w:b/>', '<w:basedOn w:val="Header"/><w:rPr><w:b/>'))
    expect(() => renderSourceOwnedStoryPreview(source, stories(), 'a'.repeat(64))).toThrow(/Cyclic/)
    const table = stories()
    Object.assign(table.stories[0].model.content[2], { attrs: { styleId: 'NotOwned' } })
    expect(() => renderSourceOwnedStoryPreview(parts(), table, 'a'.repeat(64))).toThrow(/table style/)
  })
  it('resolves source table inheritance, borders, margins, shading and run typography', () => {
    const source = parts(), story = stories(), style = source.find(part => part.name === 'word/styles.xml')!
    Object.assign(story.stories[0].model.content[2], { attrs: { styleId: 'Grid' } })
    style.data = Buffer.from(style.data.toString().replace('</w:styles>', `<w:style w:type="table" w:styleId="TableBase"><w:rPr><w:color w:val="778899"/></w:rPr><w:tblPr><w:tblCellMar><w:left w:type="dxa" w:w="150"/></w:tblCellMar></w:tblPr></w:style><w:style w:type="table" w:styleId="Grid"><w:basedOn w:val="TableBase"/><w:rPr><w:b/></w:rPr><w:tblPr><w:tblBorders><w:top w:val="single" w:sz="6" w:color="112233"/></w:tblBorders><w:shd w:val="clear" w:fill="EEEEEE"/></w:tblPr></w:style></w:styles>`))
    const html = renderSourceOwnedStoryPreview(source, story, 'a'.repeat(64)).html[0]
    expect(html).toContain('data-style="Grid"')
    expect(html).toContain('border-top:1px solid #112233')
    expect(html).toContain('padding-left:10px')
    expect(html).toContain('background-color:#EEEEEE')
    expect(html).toContain('font-weight:bold;color:#778899')
    // Corner regions now resolve for source-owned tables, but this table is
    // 1x1: a degenerate table that defines a corner still refuses rather than
    // guessing an overlapping-corner precedence.
    style.data = Buffer.from(style.data.toString().replace('</w:style></w:styles>',
      '<w:tblStylePr w:type="neCell"><w:rPr><w:b/></w:rPr></w:tblStylePr></w:style></w:styles>'))
    expect(() => renderSourceOwnedStoryPreview(source, story, 'a'.repeat(64)))
      .toThrow(/Degenerate source table dimensions for conditional corner regions/)
  })

  /** Bound captured header whose table style carries conditional regions. */
  function tableFixture(options: { look?: string; rows?: number; modelRows?: number } = {}) {
    const source = parts()
    const style = source.find(part => part.name === 'word/styles.xml')!
    style.data = Buffer.from(style.data.toString().replace('</w:styles>',
      '<w:style w:type="table" w:styleId="Grid"><w:tblPr><w:tblBorders>' +
      '<w:top w:val="single" w:sz="6" w:color="112233"/></w:tblBorders></w:tblPr>' +
      '<w:tblStylePr w:type="firstRow"><w:rPr><w:b/><w:color w:val="990000"/></w:rPr>' +
      '<w:tcPr><w:shd w:val="clear" w:fill="DDEEFF"/></w:tcPr></w:tblStylePr>' +
      '<w:tblStylePr w:type="band1Horz"><w:tcPr><w:shd w:val="clear" w:fill="EEEEEE"/></w:tcPr></w:tblStylePr>' +
      '<w:tblStylePr w:type="band2Horz"><w:tcPr><w:shd w:val="clear" w:fill="FFFFF0"/></w:tcPr></w:tblStylePr>' +
      '</w:style></w:styles>'))
    const rows = options.rows ?? 3
    const modelRows = options.modelRows ?? rows
    const look = options.look === undefined
      ? '<w:tblLook w:val="0420" w:firstRow="1" w:lastRow="0" w:firstColumn="0" w:lastColumn="0" w:noHBand="0" w:noVBand="1"/>'
      : options.look
    const tableRows = Array.from({ length: rows }, (_item, row) =>
      '<w:tr>' + [0, 1].map(column => `<w:tc><w:p><w:r><w:t>C${row}${column}</w:t></w:r></w:p></w:tc>`).join('') + '</w:tr>').join('')
    source.push({ name: 'word/header1.xml', data: Buffer.from(`<w:hdr xmlns:w="${W}">` +
      '<w:p><w:r><w:t>First</w:t></w:r></w:p><w:p><w:r><w:t>Second</w:t></w:r></w:p>' +
      `<w:tbl><w:tblPr><w:tblStyle w:val="Grid"/>${look}</w:tblPr>` +
      '<w:tblGrid><w:gridCol/><w:gridCol/></w:tblGrid>' + tableRows + '</w:tbl></w:hdr>') })
    const story = { version: 1, stories: [{ kind: 'header', variant: 'default',
      partName: 'word/header1.xml', relationshipId: 'h', checksum: 'sha256:' + 'a'.repeat(64),
      model: { type: 'doc', content: [
        { type: 'paragraph', content: [{ type: 'text', text: 'First' }] },
        { type: 'paragraph', content: [{ type: 'text', text: 'Second' }] },
        { type: 'wordStoryTable', attrs: { styleId: 'Grid' }, content: Array.from({ length: modelRows }, (_row, row) => ({
          type: 'wordStoryTableRow', content: [0, 1].map(column => ({
            type: 'wordStoryTableCell',
            content: [{ type: 'paragraph', content: [{ type: 'text', text: `C${row}${column}` }] }]
          }))
        })) }
      ] } }] }
    return { source, story }
  }

  it('applies conditional table regions from the captured table look and bands', () => {
    const { source, story } = tableFixture()
    const html = renderSourceOwnedStoryPreview(source, story, 'a'.repeat(64)).html[0]
    // firstRow: shading and run properties on the first row only (each of the
    // two first-row cells carries the conditional color on its paragraph
    // default presentation and on its resolved run presentation).
    expect((html.match(/background-color:#DDEEFF/g) || []).length).toBe(2)
    expect((html.match(/color:#990000/g) || []).length).toBe(4)
    expect(html).toMatch(/font-weight:bold;color:#990000/)
    // Banding starts after the formatted first row: band1 on row 1, band2 on row 2.
    expect((html.match(/background-color:#EEEEEE/g) || []).length).toBe(2)
    expect((html.match(/background-color:#FFFFF0/g) || []).length).toBe(2)
    // Table-level borders still apply to the conditional cells.
    expect(html).toContain('border-top:1px solid #112233')
    expect(html).toContain('C00')
  })

  it('honours disabled banding and refuses missing or ambiguous table-look authority', () => {
    const disabled = tableFixture({ look: '<w:tblLook w:val="0620" w:firstRow="1" w:lastRow="0" w:firstColumn="0" w:lastColumn="0" w:noHBand="1" w:noVBand="1"/>' })
    const html = renderSourceOwnedStoryPreview(disabled.source, disabled.story, 'a'.repeat(64)).html[0]
    expect(html).toContain('background-color:#DDEEFF')
    expect(html).not.toContain('#EEEEEE')
    expect(html).not.toContain('#FFFFF0')
    const missing = tableFixture({ look: '' })
    expect(() => renderSourceOwnedStoryPreview(missing.source, missing.story, 'a'.repeat(64)))
      .toThrow(/table-look authority/)
    const ambiguous = tableFixture({ look: '<w:tblLook w:val="0000" w:firstRow="1" w:lastRow="0" w:firstColumn="0" w:lastColumn="0" w:noHBand="0" w:noVBand="1"/>' })
    expect(() => renderSourceOwnedStoryPreview(ambiguous.source, ambiguous.story, 'a'.repeat(64)))
      .toThrow(/bitmask does not match/)
    const mismatched = tableFixture({ modelRows: 2 })
    expect(() => renderSourceOwnedStoryPreview(mismatched.source, mismatched.story, 'a'.repeat(64)))
      .toThrow(/correspondence changed/)
  })

  it('projects grouped source table bands without mutating the story or package', () => {
    const { source, story } = tableFixture({ rows: 5 })
    const style = source.find(part => part.name === 'word/styles.xml')!
    style.data = Buffer.from(style.data.toString().replace('<w:tblPr><w:tblBorders>',
      '<w:tblPr><w:tblStyleRowBandSize w:val="2"/><w:tblBorders>'))
    const original = source.map(part => Buffer.from(part.data))
    const model = JSON.stringify(story)
    const html = renderSourceOwnedStoryPreview(source, story, 'a'.repeat(64)).html[0]
    expect((html.match(/background-color:#DDEEFF/g) || []).length).toBe(2)
    expect((html.match(/background-color:#EEEEEE/g) || []).length).toBe(4)
    expect((html.match(/background-color:#FFFFF0/g) || []).length).toBe(4)
    expect(JSON.stringify(story)).toBe(model)
    source.forEach((part, index) => expect(part.data).toEqual(original[index]))
  })

  it('resolves a bitmask-only table look and refuses incomplete flag sets', () => {
    const look = { firstRow: true, lastRow: false, firstColumn: false, lastColumn: false, noHBand: false, noVBand: true }
    const bitmask = tableFixture({ look: `<w:tblLook w:val="${wordTableLookBitmask(look).toString(16).padStart(4, '0')}"/>` })
    const html = renderSourceOwnedStoryPreview(bitmask.source, bitmask.story, 'a'.repeat(64)).html[0]
    expect(html).toContain('background-color:#DDEEFF')
    expect(html).toContain('background-color:#EEEEEE')
    const partial = tableFixture({ look: '<w:tblLook w:firstRow="1"/>' })
    expect(() => renderSourceOwnedStoryPreview(partial.source, partial.story, 'a'.repeat(64)))
      .toThrow(/Incomplete Word table look/)
  })

  it('resolves captured character-style runs through the character style chain', () => {
    const source = parts()
    const style = source.find(part => part.name === 'word/styles.xml')!
    style.data = Buffer.from(style.data.toString().replace('</w:styles>',
      '<w:style w:type="character" w:styleId="EmphBase"><w:rPr><w:b/><w:color w:val="112233"/></w:rPr></w:style>' +
      '<w:style w:type="character" w:styleId="Emph"><w:basedOn w:val="EmphBase"/><w:rPr><w:i/><w:sz w:val="28"/></w:rPr></w:style>' +
      '</w:styles>'))
    const story = stories()
    Object.assign(story.stories[0], { partName: 'word/header1.xml', relationshipId: 'h', checksum: 'sha256:' + 'a'.repeat(64) })
    const header = (reference: string) => `<w:hdr xmlns:w="${W}">` +
      `<w:p><w:r><w:rPr>${reference}</w:rPr><w:t>Owned &lt;header&gt;</w:t></w:r></w:p>` +
      '<w:p><w:r><w:t>Next</w:t></w:r></w:p>' +
      '<w:tbl><w:tr><w:tc><w:p><w:r><w:t>Cell</w:t></w:r></w:p></w:tc></w:tr></w:tbl></w:hdr>'
    source.push({ name: 'word/header1.xml', data: Buffer.from(header('<w:rStyle w:val="Emph"/>')) })
    const html = renderSourceOwnedStoryPreview(source, story, 'a'.repeat(64)).html[0]
    // Bold/italic toggle across paragraph and character levels. Color remains
    // an ordinary scalar override; basedOn is merged within each level.
    expect(html).toMatch(/font-weight:normal;font-style:normal;color:#112233/)
    const originalStyles = Buffer.from(style.data)
    const headerPart = source.find(part => part.name === 'word/header1.xml')!
    const originalHeader = Buffer.from(headerPart.data)
    renderSourceOwnedStoryPreview(source, story, 'a'.repeat(64))
    expect(headerPart.data).toEqual(originalHeader)
    expect(style.data).toEqual(originalStyles)
    headerPart.data = Buffer.from(header('<w:rStyle w:val="Emph"/><w:b/><w:i/>'))
    expect(renderSourceOwnedStoryPreview(source, story, 'a'.repeat(64)).html[0])
      .toMatch(/font-weight:bold;font-style:italic;color:#112233/)
    expect(html).toContain('font-size:18.666666666666668px')
    const changed = source.find(part => part.name === 'word/header1.xml')!
    changed.data = Buffer.from(header('<w:rStyle w:val="Missing"/>'))
    expect(() => renderSourceOwnedStoryPreview(source, story, 'a'.repeat(64))).toThrow(/not defined/)
    changed.data = Buffer.from(header('<w:rStyle w:val="Header"/>'))
    expect(() => renderSourceOwnedStoryPreview(source, story, 'a'.repeat(64))).toThrow(/not a character style/)
    changed.data = Buffer.from(header('<w:rStyle w:val="Emph"/><w:rStyle w:val="Emph"/>'))
    expect(() => renderSourceOwnedStoryPreview(source, story, 'a'.repeat(64))).toThrow(/Duplicate/)
  })

  it('measures a source-bound tabbed paragraph from its style-inherited stops', () => {
    const source = parts()
    const style = source.find(part => part.name === 'word/styles.xml')!
    style.data = Buffer.from(style.data.toString().replace('</w:styles>',
      '<w:style w:type="paragraph" w:styleId="Tabs"><w:pPr><w:tabs><w:tab w:val="left" w:pos="1440"/>' +
      '<w:tab w:val="right" w:pos="4320"/></w:tabs></w:pPr></w:style></w:styles>'))
    const story = { version: 1, stories: [{ kind: 'header', variant: 'default', partName: 'word/header1.xml',
      relationshipId: 'h', checksum: 'sha256:' + 'a'.repeat(64), model: { type: 'doc', content: [
        { type: 'paragraph', attrs: { styleId: 'Tabs' }, content: [{ type: 'text', text: 'Left\tMid\tRight' }] }
      ] } }] }
    const header = (tabs: number) => `<w:hdr xmlns:w="${W}"><w:p><w:pPr><w:pStyle w:val="Tabs"/></w:pPr>` +
      `<w:r><w:t>Left</w:t></w:r>${'<w:r><w:tab/></w:r><w:r><w:t>Mid</w:t></w:r>'.repeat(tabs)}` +
      `${tabs ? '<w:r><w:tab/></w:r>' : ''}<w:r><w:t>Right</w:t></w:r></w:p></w:hdr>`
    source.push({ name: 'word/header1.xml', data: Buffer.from(header(1)) })
    const html = renderSourceOwnedStoryPreview(source, story, 'a'.repeat(64)).html[0]
    // Style-inherited stops, consumed in ascending order: the first tab lands on
    // the 1440-twip left stop (96px) and the second on the 4320-twip right stop
    // (288px), so the measured intervals are 96px, 192px and open-ended.
    expect(html).toContain('display:grid;grid-template-columns:96px 192px auto')
    expect(html).toContain('data-word-tab-stops="96:left,288:right"')
    expect(html).toContain('data-word-tab-cell="0" data-word-tab-start="0" data-word-tab-end="96"')
    expect(html).toContain('data-word-tab-cell="1" data-word-tab-start="96" data-word-tab-end="288"')
    expect(html).toContain('data-word-tab-cell="2" data-word-tab-start="288"')
    expect(html).toContain('data-word-tab-anchor="start" data-word-tab-stop="0"')
    expect(html).toContain('data-word-tab-anchor="start" data-word-tab-stop="96"')
    expect(html).toContain('data-word-tab-anchor="end" data-word-tab-stop="288" style="flex:0 0 auto;margin-inline-start:auto"')
    expect(html).toContain('>Left</span>')
    expect(html).toContain('>Right</span>')
    // The source tabs are pinned to the model text: dropping one refuses instead
    // of silently re-flowing the line.
    const changed = source.find(part => part.name === 'word/header1.xml')!
    changed.data = Buffer.from(header(0))
    expect(() => renderSourceOwnedStoryPreview(source, story, 'a'.repeat(64))).toThrow(/run text changed/)
  })

  it('advances past the modeled stops with the package default tab interval', () => {
    const source = parts()
    source.push({ name: 'word/settings.xml', data: Buffer.from(`<w:settings xmlns:w="${W}"><w:defaultTabStop w:val="1440"/></w:settings>`) })
    source.push({ name: 'word/header1.xml', data: Buffer.from(`<w:hdr xmlns:w="${W}"><w:p>` +
      '<w:r><w:t>A</w:t></w:r><w:r><w:tab/></w:r><w:r><w:t>B</w:t></w:r><w:r><w:tab/></w:r><w:r><w:t>C</w:t></w:r>' +
      '</w:p></w:hdr>') })
    const story = { version: 1, stories: [{ kind: 'header', variant: 'default', partName: 'word/header1.xml',
      relationshipId: 'h', checksum: 'sha256:' + 'a'.repeat(64), model: { type: 'doc', content: [
        { type: 'paragraph', attrs: {}, content: [{ type: 'text', text: 'A\tB\tC' }] }
      ] } }] }
    const html = renderSourceOwnedStoryPreview(source, story, 'a'.repeat(64)).html[0]
    // No modeled stops: each tab consumes the next multiple of the package
    // interval (1440 twips = 96px).
    expect(html).toContain('data-word-tab-stops="96:left,192:left"')
    expect(html).toContain('data-word-tab-default-interval="96"')
    // Without word/settings.xml the spec default 720 twips (48px) applies.
    const unspecified = source.filter(part => part.name !== 'word/settings.xml')
    const fallback = renderSourceOwnedStoryPreview(unspecified, story, 'a'.repeat(64)).html[0]
    expect(fallback).toContain('data-word-tab-stops="48:left,96:left"')
    // A malformed package interval refuses instead of guessing.
    const malformed = parts()
    malformed.push({ name: 'word/settings.xml', data: Buffer.from(`<w:settings xmlns:w="${W}"><w:defaultTabStop w:val="0"/></w:settings>`) })
    malformed.push(source.find(part => part.name === 'word/header1.xml')!)
    expect(() => renderSourceOwnedStoryPreview(malformed, story, 'a'.repeat(64))).toThrow(/default tab stop/i)
  })

  it('resolves cleared tab stops against the style-inherited stop set', () => {
    const source = parts()
    const style = source.find(part => part.name === 'word/styles.xml')!
    style.data = Buffer.from(style.data.toString().replace('</w:styles>',
      '<w:style w:type="paragraph" w:styleId="Tabs"><w:pPr><w:tabs><w:tab w:val="left" w:pos="1440"/>' +
      '<w:tab w:val="right" w:pos="4320"/></w:tabs></w:pPr></w:style></w:styles>'))
    source.push({ name: 'word/header1.xml', data: Buffer.from(`<w:hdr xmlns:w="${W}">` +
      '<w:p><w:pPr><w:pStyle w:val="Tabs"/><w:tabs><w:tab w:val="clear" w:pos="1440"/></w:tabs></w:pPr>' +
      '<w:r><w:t>A</w:t></w:r><w:r><w:tab/></w:r><w:r><w:t>B</w:t></w:r></w:p></w:hdr>') })
    const story = { version: 1, stories: [{ kind: 'header', variant: 'default', partName: 'word/header1.xml',
      relationshipId: 'h', checksum: 'sha256:' + 'a'.repeat(64), model: { type: 'doc', content: [
        { type: 'paragraph', attrs: { styleId: 'Tabs', wordParagraphFormat: { version: 1, tabs: [
          { position: 1440, alignment: 'clear' }
        ] } }, content: [{ type: 'text', text: 'A\tB' }] }
      ] } }] }
    const html = renderSourceOwnedStoryPreview(source, story, 'a'.repeat(64)).html[0]
    // The paragraph-level clear removes the inherited 1440-twip stop, so the
    // single tab lands on the inherited 4320-twip right stop.
    expect(html).toContain('data-word-tab-stops="288:right"')
    expect(html).toContain('data-word-tab-anchor="end" data-word-tab-stop="288"')
  })
})
