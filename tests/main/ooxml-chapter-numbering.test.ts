import { describe, expect, it } from 'vitest'
import {
  chapterCompositeDisplay, chapterCompositeLabel, deriveChapterCounters, resolveChapterPageCounters,
  verifyChapterMetadataPreserved
} from '../../src/main/ooxml/chapter-numbering'
import { importSections, renderSectionPr } from '../../src/main/ooxml/sections'
import { parseXml, find } from '../../src/main/ooxml/xml'
import type { OoxmlZipPart } from '../../src/main/ooxml-zip'
import type { WordSection } from '../../src/shared/ooxml-sections'

const W = 'http://schemas.openxmlformats.org/wordprocessingml/2006/main'
const R = 'http://schemas.openxmlformats.org/officeDocument/2006/relationships'
const RELS = 'http://schemas.openxmlformats.org/package/2006/relationships'

const PG = `<w:pgSz w:w="12240" w:h="15840"/>` +
  `<w:pgMar w:top="1440" w:right="1440" w:bottom="1440" w:left="1440" w:header="720" w:footer="720" w:gutter="0"/>`

/** Heading1 style whose numbering is style-inherited (numId 5, ilvl 0). */
const STYLES = `<w:styles xmlns:w="${W}">` +
  `<w:style w:type="paragraph" w:styleId="Heading1"><w:name w:val="heading 1"/>` +
  `<w:pPr><w:numPr><w:ilvl w:val="0"/><w:numId w:val="5"/></w:numPr></w:pPr></w:style></w:styles>`

const numbering = (nums: string, abstractAttrs = '') =>
  `<w:numbering xmlns:w="${W}">` +
  `<w:abstractNum w:abstractNumId="0"><w:lvl w:ilvl="0"><w:start w:val="1"/><w:numFmt w:val="decimal"/>` +
  `<w:lvlText w:val="%1."/></w:lvl></w:abstractNum>${nums}</w:numbering>`

const NUMS = '<w:num w:numId="5"><w:abstractNumId w:val="0"/></w:num>'

function packageParts(document: string, options: { numberingXml?: string; styles?: string } = {}): OoxmlZipPart[] {
  const parts: OoxmlZipPart[] = [
    { name: 'word/_rels/document.xml.rels', data: Buffer.from(`<Relationships xmlns="${RELS}">` +
      `<Relationship Id="styles" Type="${R}/styles" Target="styles.xml"/>` +
      `<Relationship Id="numbering" Type="${R}/numbering" Target="numbering.xml"/></Relationships>`) },
    { name: 'word/document.xml', data: Buffer.from(document) }
  ]
  if (options.styles !== null) parts.push({ name: 'word/styles.xml', data: Buffer.from(options.styles ?? STYLES) })
  parts.push({ name: 'word/numbering.xml', data: Buffer.from(options.numberingXml ?? numbering(NUMS)) })
  return parts
}

interface HeadingSpec { style?: string; numPr?: string }

function documentXml(chapterAttrs: string, first: HeadingSpec = {}, second: HeadingSpec | null = {}): string {
  const heading = (text: string, spec: HeadingSpec) =>
    `<w:p><w:pPr><w:pStyle w:val="${spec.style ?? 'Heading1'}"/>${spec.numPr ?? ''}</w:pPr><w:r><w:t>${text}</w:t></w:r></w:p>`
  return `<w:document xmlns:w="${W}"><w:body>` +
    heading('One', first) +
    `<w:p><w:r><w:t>body</w:t></w:r></w:p>` +
    `<w:p><w:pPr><w:sectPr>${PG}<w:pgNumType ${chapterAttrs}/></w:sectPr></w:pPr></w:p>` +
    (second ? heading('Two', second) : '') +
    `<w:sectPr>${PG}<w:pgNumType ${chapterAttrs}/></w:sectPr>` +
    `</w:body></w:document>`
}

function importFrom(document: string, options: { numberingXml?: string; styles?: string } = {}) {
  const parts = packageParts(document, options)
  const parsed = parseXml(document)
  const body = find(parsed.children.find(node => node.type === 'tag')!, 'w:body')[0]
  const { sections, nodes } = importSections({ body, xml: document, parts })
  if (!sections) throw new Error('expected sections')
  return { parts, sections, nodes, xml: document }
}

describe('native numbering chapter counters', () => {
  it('derives counters from style-inherited numbering, continuing across sections', () => {
    const { parts, sections } = importFrom(documentXml('w:chapStyle="1" w:chapSep="hyphen"'))
    expect(deriveChapterCounters(parts, sections, 1)).toEqual([1, 2])
    // A style with no headings resolves to null (no chapter seen yet).
    expect(deriveChapterCounters(parts, sections, 2)).toEqual([null, null])
  })

  it('honours per-level start overrides and per-instance restarts', () => {
    // startOverride 4 on numId 5: counters run 4, 5.
    const override = numbering('<w:num w:numId="5"><w:abstractNumId w:val="0"/>' +
      '<w:lvlOverride w:ilvl="0"><w:startOverride w:val="4"/></w:lvlOverride></w:num>')
    const { parts, sections } = importFrom(documentXml('w:chapStyle="1"'), { numberingXml: override })
    expect(deriveChapterCounters(parts, sections, 1)).toEqual([4, 5])
    // Second heading on a distinct instance (numId 6) of the same abstract:
    // instances are separate lists, so the chapter counter restarts at 1.
    const restart = numbering(NUMS + '<w:num w:numId="6"><w:abstractNumId w:val="0"/></w:num>')
    const restarted = importFrom(documentXml('w:chapStyle="1"', {},
      { numPr: '<w:numPr><w:ilvl w:val="0"/><w:numId w:val="6"/></w:numPr>' }), { numberingXml: restart })
    expect(deriveChapterCounters(restarted.parts, restarted.sections, 1)).toEqual([1, 1])
  })

  it('reports the own-level number format for composite display', () => {
    const roman = numbering(NUMS).replace('w:numFmt w:val="decimal"', 'w:numFmt w:val="upperRoman"')
    const { parts, sections } = importFrom(documentXml('w:chapStyle="1" w:chapSep="hyphen"'), { numberingXml: roman })
    const resolved = resolveChapterPageCounters(parts, sections)
    expect(resolved).toEqual([{ counter: 1, numFmt: 'upperRoman' }, { counter: 2, numFmt: 'upperRoman' }])
    expect(chapterCompositeLabel(sections.sections[1], resolved[1]!, '7')).toBe('II-7')
  })

  it('fails closed on suppressed, unnumbered or unmodeled numbering instead of guessing', () => {
    // Explicit numId 0 cancels the style-inherited chapter numbering.
    const suppressed = importFrom(documentXml('w:chapStyle="1"',
      { numPr: '<w:numPr><w:numId w:val="0"/></w:numPr>' }, null))
    expect(() => deriveChapterCounters(suppressed.parts, suppressed.sections, 1)).toThrow(/no effective numbering/)
    // No numbering behind the chapter style at all: nothing may be counted.
    const unnumbered = importFrom(documentXml('w:chapStyle="1"', {}, null),
      { numberingXml: numbering('<w:num w:numId="5"><w:abstractNumId w:val="0"/></w:num>'),
        styles: `<w:styles xmlns:w="${W}"><w:style w:type="paragraph" w:styleId="Heading1"><w:name w:val="heading 1"/></w:style></w:styles>` })
    expect(() => deriveChapterCounters(unnumbered.parts, unnumbered.sections, 1)).toThrow(/no effective numbering/)
    // Unmodeled numPr metadata (w:numberingChange) refuses the whole scan.
    const change = importFrom(documentXml('w:chapStyle="1"', {},
      { numPr: `<w:numPr><w:numId w:val="5"/><w:numberingChange w:id="1" w:author="a" w:date="2020-01-01T00:00:00Z"/></w:numPr>` }))
    expect(() => deriveChapterCounters(change.parts, change.sections, 1)).toThrow(/unmodeled/)
    expect(() => deriveChapterCounters([], change.sections, 1)).toThrow(/document.xml/)
    expect(() => deriveChapterCounters(change.parts, change.sections, 0)).toThrow(/chapter style/)
  })
})

describe('parent adapter', () => {
  it('resolves only sections with captured chapter metadata', () => {
    const { parts, sections } = importFrom(documentXml('w:chapStyle="1" w:chapSep="hyphen"'))
    const resolved = resolveChapterPageCounters(parts, sections)
    expect(resolved.map(entry => entry?.counter ?? null)).toEqual([1, 2])
    // A section without chapter metadata resolves to null even when counters exist.
    const plain = sections.sections.map(section => ({ ...section, pageNumberingChapter: undefined }))
    expect(resolveChapterPageCounters(parts, { version: 1, sections: plain })).toEqual([null, null])
  })
})

describe('chapter composite display', () => {
  const section = (chapter?: WordSection['pageNumberingChapter']): WordSection => ({
    version: 1, layout: null, ...(chapter ? { pageNumberingChapter: chapter, pageNumberingOpaque: true as const } : {})
  })

  it('formats bounded composites and fails closed on every gap', () => {
    expect(chapterCompositeDisplay(section({ style: 1, separator: 'hyphen' }), 2, '7')).toBe('2-7')
    expect(chapterCompositeDisplay(section({ style: 1, separator: 'period' }), 12, 'iv')).toBe('12.iv')
    expect(chapterCompositeLabel(section({ style: 1, separator: 'colon' }),
      { counter: 3, numFmt: 'decimalZero' }, '5')).toBe('03:5')
    expect(() => chapterCompositeLabel(section({ style: 1, separator: 'hyphen' }),
      { counter: 2, numFmt: 'ordinalText' }, '7')).not.toThrow()
    // No captured chapter metadata: nothing to composite.
    expect(() => chapterCompositeDisplay(section(), 2, '7')).toThrow(/no chapter-composite/)
    // Unmodeled captured separator stays opaque, never substituted.
    expect(() => chapterCompositeDisplay(section({ style: 1, separator: null }), 2, '7'))
      .toThrow(/unmodeled/)
    expect(() => chapterCompositeDisplay(section({ style: 1, separator: 'hyphen' }), 0, '7'))
      .toThrow(/unresolved/)
  })
})

describe('chapter anti-clearing and anti-forge proofs', () => {
  it('rejects cleared, changed or invented chapter metadata', () => {
    const before: WordSection = { version: 1, layout: null, pageNumberingOpaque: true,
      pageNumberingChapter: { style: 1, separator: 'hyphen' } }
    expect(() => verifyChapterMetadataPreserved(before, { ...before })).not.toThrow()
    expect(() => verifyChapterMetadataPreserved(before, { version: 1, layout: null })).toThrow(/cleared/)
    expect(() => verifyChapterMetadataPreserved(before,
      { ...before, pageNumberingChapter: { style: 2, separator: 'hyphen' } })).toThrow(/cleared or changed/)
    expect(() => verifyChapterMetadataPreserved(before,
      { ...before, pageNumberingOpaque: undefined } as never)).toThrow(/opaque marker was cleared/)
    expect(() => verifyChapterMetadataPreserved({ version: 1, layout: null },
      { version: 1, layout: null, pageNumberingChapter: { style: 1, separator: 'hyphen' } }))
      .toThrow(/invented/)
  })

  it('renders page-numbering edits without clearing captured chapter attributes', () => {
    const { sections, nodes, xml } = importFrom(documentXml('w:chapStyle="1" w:chapSep="hyphen"'))
    const section = sections.sections[0]
    expect(section.pageNumberingChapter).toEqual({ style: 1, separator: 'hyphen' })
    expect(section.pageNumberingOpaque).toBe(true)
    const rendered = renderSectionPr({ ...section, pageNumbering: { start: 3 } }, nodes[0], xml, W)
    expect(rendered).toContain('w:chapStyle="1"')
    expect(rendered).toContain('w:chapSep="hyphen"')
    expect(rendered).toContain('w:start="3"')
  })

  it('refuses forged chapter metadata that contradicts the captured element', () => {
    const { sections, nodes, xml } = importFrom(documentXml('w:chapStyle="1" w:chapSep="hyphen"'))
    const section = sections.sections[0]
    expect(() => renderSectionPr({ ...section, pageNumberingChapter: { style: 1, separator: null } },
      nodes[0], xml, W)).toThrow(/chapter requires matching captured source XML/)
    expect(() => renderSectionPr({ ...section, pageNumberingChapter: { style: 2, separator: 'hyphen' } },
      nodes[0], xml, W)).toThrow(/chapter requires matching captured source XML/)
    expect(() => renderSectionPr({ ...section, pageNumberingChapter: { style: 1, separator: 'colon' } },
      nodes[0], xml, W)).toThrow(/chapter requires matching captured source XML/)
    // Authored section (no captured element) can never declare chapter metadata.
    const layout = sections.sections[0].layout!
    expect(() => renderSectionPr({ version: 1, layout,
      pageNumberingChapter: { style: 1, separator: 'hyphen' } }, undefined, '', W))
      .toThrow(/requires matching captured source XML/)
  })
})
