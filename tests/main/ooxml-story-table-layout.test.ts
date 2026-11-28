import { describe, expect, it } from 'vitest'
import {
  importRichWordStoryPart, renderRichWordStoryPartBound, richStoryModelProjection, wordStoryRichContext
} from '../../src/main/ooxml/story-rich-authoring'
const W = 'http://schemas.openxmlformats.org/wordprocessingml/2006/main'
const S = 'http://purl.oclc.org/ooxml/wordprocessingml/main'
const fixture = `<w:hdr xmlns:w="${W}"><w:tbl><w:tblPr><w:tblW w:type="pct" w:w="75%"/><w:tblLayout w:type="fixed"/></w:tblPr>` +
  '<w:tblGrid><w:gridCol w:w="2.5cm"/><w:gridCol/></w:tblGrid>' +
  '<w:tr><w:trPr><w:jc w:val="right"/><w:tblCellSpacing w:w="20" w:type="dxa"/><w:cantSplit/>' +
  '<w:trHeight w:val="400" w:hRule="atLeast"/><w:tblHeader w:val="on"/><w:hidden w:val="off"/></w:trPr>' +
  '<w:tc><w:tcPr><w:tcW w:w="2000" w:type="dxa"/></w:tcPr><w:p><w:r><w:t>A</w:t></w:r></w:p></w:tc>' +
  '<w:tc><w:tcPr><w:tcW w:w="2500" w:type="pct"/></w:tcPr><w:p/></w:tc></w:tr>' +
  '<w:tr><w:tc><w:tcPr><w:tcW w:w="0" w:type="nil"/></w:tcPr><w:p/></w:tc><w:tc><w:p/></w:tc></w:tr></w:tbl></w:hdr>'

describe('source story table layout XML', () => {
  it.each([W, S])('round-trips a mixed 2x2 layout and all supported row properties in %s with alternate prefixes', wordNamespace => {
    const ctx = wordStoryRichContext([], wordNamespace)
    const model = importRichWordStoryPart(Buffer.from(fixture.replaceAll(W, wordNamespace)
      .replaceAll('w:', 'q:').replaceAll('xmlns:w', 'xmlns:q')), null, ctx)
    const table = (model.content as any[])[0]
    expect(table.attrs.layout).toEqual({
      algorithm: 'fixed',
      width: { type: 'pct', value: '75%' }, grid: ['2.5cm', null],
      cells: [[{ type: 'dxa', value: '2000' }, { type: 'pct', value: '2500' }], [{ type: 'nil', value: '0' }, null]],
      rows: [{ alignment: 'right', cellSpacing: { type: 'dxa', value: '20' }, cantSplit: true,
        height: { value: '400', rule: 'atLeast' }, header: true, hidden: false }, null]
    })
    const rendered = renderRichWordStoryPartBound({ kind: 'header', variant: 'default', model }, ctx,
      undefined, { preserveTableLayouts: true })
    expect(richStoryModelProjection(importRichWordStoryPart(rendered.bytes, null, ctx))).toEqual(richStoryModelProjection(model))
  })
  it.each([
    ['w:type="fixed"', 'w:type="unknown"'],
    ['<w:tblLayout w:type="fixed"/>', '<w:tblLayout w:type="fixed"/><w:tblLayout w:type="autofit"/>'],
    ['w:hRule="atLeast"', 'w:hRule=""'],
    ['w:hRule="atLeast"', 'w:hRule="unknown"'],
    ['w:val="on"', 'w:val="maybe"'],
    ['<w:cantSplit/>', '<w:cantSplit/><w:cantSplit w:val="0"/>'],
    ['<w:cantSplit/>', '<w:cantSplit xmlns:x="urn:foreign" x:val="0"/>'],
    ['<w:cantSplit/>', '<w:cantSplit><w:unknown/></w:cantSplit>'],
    ['<w:trPr>', '<w:trPr><w:gridAfter w:val="1"/>'],
    ['<w:tcPr>', '<w:tcPr foreign="data">'],
    ['w:w="75%"', `w:w="75%" xmlns:q="${W}" q:w="5000"`],
    ['<w:gridCol/>', '<w:gridCol foreign="data"/>']
  ])('refuses unsupported or ambiguous layout %s -> %s', (from, to) => {
    expect(() => importRichWordStoryPart(Buffer.from(fixture.replace(from, to)), null,
      wordStoryRichContext([], W))).toThrow(/Unsupported|Duplicate/)
  })
})
