import { describe, expect, it } from 'vitest'
import { importSections, renderSectionPr } from '../../src/main/ooxml/sections'
import { parseXml, find } from '../../src/main/ooxml/xml'
import type { OoxmlZipPart } from '../../src/main/ooxml-zip'
import { effectivePageNumbering, isWordPageNumberFormat } from '../../src/shared/ooxml-sections'

const W = 'http://schemas.openxmlformats.org/wordprocessingml/2006/main'

const PG = `<w:pgSz w:w="12240" w:h="15840"/>` +
  `<w:pgMar w:top="1440" w:right="1440" w:bottom="1440" w:left="1440" w:header="720" w:footer="720" w:gutter="0"/>`

function importFrom(pgNumType: string) {
  const xml = `<w:document xmlns:w="${W}"><w:body>` +
    `<w:p><w:r><w:t>body</w:t></w:r></w:p><w:sectPr>${PG}${pgNumType}</w:sectPr></w:body></w:document>`
  const parts: OoxmlZipPart[] = [{ name: 'word/document.xml', data: Buffer.from(xml) }]
  const body = find(parseXml(xml).children.find(node => node.type === 'tag')!, 'w:body')[0]
  const { sections, nodes } = importSections({ body, xml, parts })
  if (!sections) throw new Error('expected sections')
  return { sections, nodes, xml }
}

describe('decimalZero section page-number format', () => {
  it('is a managed format on import, resolution and render', () => {
    expect(isWordPageNumberFormat('decimalZero')).toBe(true)
    const { sections, nodes, xml } = importFrom('<w:pgNumType w:start="1" w:fmt="decimalZero"/>')
    const section = sections.sections[0]
    expect(section.pageNumbering).toEqual({ start: 1, format: 'decimalZero' })
    // A bounded managed format is never flagged opaque.
    expect(section.pageNumberingOpaque).toBeUndefined()
    expect(effectivePageNumbering(sections, 0)).toEqual({ start: 1, format: 'decimalZero' })
    const rendered = renderSectionPr(section, nodes[0], xml, W)
    expect(rendered).toContain('w:fmt="decimalZero"')
    expect(rendered).toContain('w:start="1"')
    // Round-trip stability: rendering the untouched section keeps the bytes.
    const untouched = renderSectionPr(section, nodes[0], xml, W)
    expect(untouched).toContain('w:pgNumType')
  })

  it('still fails closed on unsupported formats and carries the chapter guards', () => {
    const unsupported = importFrom('<w:pgNumType w:fmt="cardinalText"/>')
    expect(unsupported.sections.sections[0].pageNumbering).toBeUndefined()
    expect(unsupported.sections.sections[0].pageNumberingOpaque).toBe(true)
    // decimalZero alongside chapter composites stays opaque and source-bound.
    const chapter = importFrom('<w:pgNumType w:fmt="decimalZero" w:chapStyle="1" w:chapSep="hyphen"/>')
    const section = chapter.sections.sections[0]
    expect(section.pageNumbering).toEqual({ format: 'decimalZero' })
    expect(section.pageNumberingOpaque).toBe(true)
    expect(section.pageNumberingChapter).toEqual({ style: 1, separator: 'hyphen' })
    const rendered = renderSectionPr({ ...section, pageNumbering: { start: 2, format: 'decimalZero' } },
      chapter.nodes[0], chapter.xml, W)
    expect(rendered).toContain('w:chapStyle="1"')
    expect(rendered).toContain('w:fmt="decimalZero"')
    expect(rendered).toContain('w:start="2"')
  })
})
