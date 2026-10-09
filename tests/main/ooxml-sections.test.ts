import { describe, it, expect } from 'vitest'
import {
  isWordColumns, isWordSections, isWordSection, sectionOrientation, effectiveStorySlots,
  sectionsRequireEvenStories, sectionUsesTitlePage, sameSectionSemantics,
  type WordSection, type WordSections
} from '../../src/shared/ooxml-sections'
import {
  importSections, renderSectionPr, renderSectionBreakParagraph, sectionContentRanges, storyRelationshipNamespace
} from '../../src/main/ooxml/sections'
import { parseXml, children, name, type XmlNode } from '../../src/main/ooxml/xml'

const W = 'http://schemas.openxmlformats.org/wordprocessingml/2006/main'
const R = 'http://schemas.openxmlformats.org/officeDocument/2006/relationships'
const WS = 'http://purl.oclc.org/ooxml/wordprocessingml/main'
const RS = 'http://purl.oclc.org/ooxml/officeDocument/relationships'

const mar = '<w:pgMar w:top="1440" w:right="1440" w:bottom="1440" w:left="1440" w:header="720" w:footer="720" w:gutter="0"/>'

function bodyOf(xml: string): XmlNode {
  const document = parseXml(xml).children.find(node => name(node) === 'w:document')!
  return children(document).find(node => name(node) === 'w:body')!
}
const relsPart = (entries: string) => ({
  name: 'word/_rels/document.xml.rels',
  data: Buffer.from(`<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">${entries}</Relationships>`)
})
const headerPart = { name: 'word/header1.xml', data: Buffer.from('<w:hdr/>') }

const twoSectionXml = `<w:document xmlns:w="${W}" xmlns:r="${R}"><w:body>` +
  '<w:p><w:r><w:t>One</w:t></w:r></w:p>' +
  '<w:p><w:pPr><w:sectPr><w:type w:val="continuous"/><w:pgSz w:w="15840" w:h="12240"/>' + mar +
  '<w:cols w:num="2" w:space="720" w:sep="1"/></w:sectPr></w:pPr><w:r><w:t>Break</w:t></w:r></w:p>' +
  '<w:p><w:r><w:t>Two</w:t></w:r></w:p>' +
  `<w:sectPr><w:headerReference w:type="default" r:id="head"/><w:pgSz w:w="12240" w:h="15840"/>${mar}` +
  '<w:pgNumType w:start="3"/><w:docGrid w:linePitch="360"/></w:sectPr>' +
  '</w:body></w:document>'
const twoSectionParts = [
  { name: 'word/document.xml', data: Buffer.from(twoSectionXml) },
  relsPart(`<Relationship Id="head" Target="header1.xml" Type="${R}/header"/>`),
  headerPart
]

describe('shared Word section contract', () => {
  const layout = { version: 1 as const, width: 12240, height: 15840, top: 1440, right: 1440, bottom: 1440, left: 1440 }
  it('accepts a bounded multi-section model and derives orientation', () => {
    const sections: WordSections = { version: 1, sections: [
      { version: 1, breakType: 'continuous', layout, columns: { count: 2, space: 720, separator: true }, anchor: 1 },
      { version: 1, layout: { ...layout, width: 15840, height: 12240 }, titlePage: true, anchor: -1,
        stories: [{ kind: 'header', variant: 'first', target: 'word/header1.xml' }] }
    ] }
    expect(isWordSections(sections)).toBe(true)
    expect(sectionOrientation(sections.sections[0])).toBe('portrait')
    expect(sectionOrientation(sections.sections[1])).toBe('landscape')
    expect(sectionUsesTitlePage(sections.sections[1])).toBe(true)
    expect(sameSectionSemantics(sections.sections[0], { ...sections.sections[0], anchor: 7 })).toBe(true)
    expect(sameSectionSemantics(sections.sections[0], sections.sections[1])).toBe(false)
  })
  it('rejects invalid geometry, slots, duplicates and oversized collections', () => {
    expect(isWordColumns({ count: 0 })).toBe(false)
    expect(isWordColumns({ count: 46 })).toBe(false)
    expect(isWordColumns({ count: 2, equalWidth: false })).toBe(false)
    expect(isWordColumns({ count: 2, equalWidth: false, widths: [{ width: 2880 }, { width: 2880, space: 720 }] })).toBe(true)
    expect(isWordColumns({ count: 2, widths: [{ width: 2880 }, { width: 2880 }] })).toBe(false)
    const base = { version: 1 as const, layout }
    expect(isWordSection({ ...base, breakType: 'diagonal' })).toBe(false)
    expect(isWordSection({ ...base, stories: [{ kind: 'header', variant: 'default', target: '../evil.xml' }] })).toBe(false)
    expect(isWordSection({ ...base, stories: [
      { kind: 'header', variant: 'default', target: 'word/a.xml' },
      { kind: 'header', variant: 'default', target: 'word/b.xml' }
    ] })).toBe(false)
    expect(isWordSections({ version: 1, sections: [] })).toBe(false)
    expect(isWordSections({ version: 1, sections: Array.from({ length: 257 }, () => ({ ...base })) })).toBe(false)
  })
  it('resolves header/footer inheritance across sections', () => {
    const sections: WordSections = { version: 1, sections: [
      { version: 1, layout, stories: [{ kind: 'header', variant: 'default', target: 'word/a.xml' }] },
      { version: 1, layout, stories: [{ kind: 'footer', variant: 'default', target: 'word/b.xml' }] },
      { version: 1, layout, stories: [{ kind: 'header', variant: 'default', target: 'word/c.xml' }] }
    ] }
    expect(effectiveStorySlots(sections, 0).map(slot => slot.target)).toEqual(['word/a.xml'])
    expect(effectiveStorySlots(sections, 1).map(slot => `${slot.kind}:${slot.target}@${slot.declaredBy}`).sort())
      .toEqual(['footer:word/b.xml@1', 'header:word/a.xml@0'])
    expect(effectiveStorySlots(sections, 2).map(slot => `${slot.kind}:${slot.target}@${slot.declaredBy}`).sort())
      .toEqual(['footer:word/b.xml@1', 'header:word/c.xml@2'])
    expect(() => effectiveStorySlots(sections, 3)).toThrow()
    expect(sectionsRequireEvenStories(sections)).toBe(false)
    const even: WordSections = { version: 1, sections: [
      { version: 1, layout },
      { version: 1, layout, stories: [{ kind: 'footer', variant: 'even', target: 'word/e.xml' }] },
      { version: 1, layout }
    ] }
    expect(sectionsRequireEvenStories(even)).toBe(true)
  })
})

describe('main Word section import', () => {
  it('imports break types, geometry, columns, orientation, stories and anchors in document order', () => {
    const { sections, nodes } = importSections({ body: bodyOf(twoSectionXml), xml: twoSectionXml, parts: twoSectionParts })
    expect(nodes.length).toBe(2)
    expect(sections!.sections.length).toBe(2)
    const [first, second] = sections!.sections
    expect(first.breakType).toBe('continuous')
    expect(first.layout).toMatchObject({ width: 15840, height: 12240 })
    expect(sectionOrientation(first)).toBe('landscape')
    expect(first.columns).toEqual({ count: 2, space: 720, separator: true })
    expect(first.anchor).toBe(1)
    expect(first.stories).toBeUndefined()
    expect(second.anchor).toBe(-1)
    expect(second.layout).toMatchObject({ width: 12240, height: 15840 })
    expect(second.stories).toEqual([{ kind: 'header', variant: 'default', target: 'word/header1.xml' }])
    expect(sectionContentRanges(sections!, 3)).toEqual([{ start: 0, end: 1 }, { start: 2, end: 2 }])
  })
  it('returns null when the body has no section properties at all', () => {
    const xml = `<w:document xmlns:w="${W}"><w:body><w:p/></w:body></w:document>`
    expect(importSections({ body: bodyOf(xml), xml, parts: [] }).sections).toBeNull()
  })
  it('imports Strict-namespace documents with the strict relationship namespace', () => {
    const xml = twoSectionXml.split(W).join(WS).split(R).join(RS)
    const parts = [
      { name: 'word/document.xml', data: Buffer.from(xml) },
      relsPart(`<Relationship Id="head" Target="header1.xml" Type="${RS}/header"/>`),
      headerPart
    ]
    const { sections } = importSections({ body: bodyOf(xml), xml, parts })
    expect(sections!.sections[1].stories).toEqual([{ kind: 'header', variant: 'default', target: 'word/header1.xml' }])
    expect(storyRelationshipNamespace(WS)).toBe(RS)
    expect(storyRelationshipNamespace(W)).toBe(R)
    expect(() => storyRelationshipNamespace('urn:other')).toThrow()
  })
  it('refuses unsupported break types, story relationships and column geometry', () => {
    const withType = (type: string) => `<w:document xmlns:w="${W}"><w:body><w:p/>` +
      `<w:sectPr><w:type w:val="${type}"/><w:pgSz w:w="12240" w:h="15840"/>${mar}</w:sectPr></w:body></w:document>`
    expect(() => importSections({ body: bodyOf(withType('diagonal')), xml: withType('diagonal'), parts: [] }))
      .toThrow(/break type/)
    expect(importSections({ body: bodyOf(withType('evenPage')), xml: withType('evenPage'), parts: [] })
      .sections!.sections[0].breakType).toBe('evenPage')
    const external = relsPart(`<Relationship Id="head" Target="https://evil.example/x.xml" TargetMode="External" Type="${R}/header"/>`)
    expect(() => importSections({ body: bodyOf(twoSectionXml), xml: twoSectionXml, parts: [twoSectionParts[0], external, headerPart] }))
      .toThrow(/External/)
    const traversal = relsPart(`<Relationship Id="head" Target="../escape.xml" Type="${R}/header"/>`)
    expect(() => importSections({ body: bodyOf(twoSectionXml), xml: twoSectionXml, parts: [twoSectionParts[0], traversal, headerPart] }))
      .toThrow(/Unsafe/)
    expect(() => importSections({ body: bodyOf(twoSectionXml), xml: twoSectionXml, parts: [twoSectionParts[0]] }))
      .toThrow(/relationships are missing/)
    const wide = withType('nextPage').replace(mar, mar + '<w:cols w:num="99"/>')
    expect(() => importSections({ body: bodyOf(wide), xml: wide, parts: [] })).toThrow(/column/i)
    const nested = withType('nextPage').replace(mar, mar + '<w:cols w:num="2"><w:tbl/></w:cols>')
    expect(() => importSections({ body: bodyOf(nested), xml: nested, parts: [] })).toThrow(/column/i)
  })
})

describe('main Word section rendering', () => {
  const source = { body: bodyOf(twoSectionXml), xml: twoSectionXml, parts: twoSectionParts }
  it('re-renders geometry, columns and break types while preserving unknown XML byte-for-byte', () => {
    const { sections, nodes } = importSections(source)
    const next: WordSection = { ...sections!.sections[1], breakType: 'evenPage',
      layout: { ...sections!.sections[1].layout!, width: 15840, height: 12240 },
      columns: { count: 3, space: 360 }, titlePage: true }
    const rendered = renderSectionPr(next, nodes[1], twoSectionXml, W, () => 'head')
    expect(rendered).toContain('<w:pgNumType w:start="3"/>')
    expect(rendered).toContain('<w:docGrid w:linePitch="360"/>')
    expect(rendered).toContain('w:val="evenPage"')
    expect(rendered).toContain('w:orient="landscape"')
    expect(rendered).toContain('<w:cols w:num="3" w:space="360"/>')
    expect(rendered).toContain('<w:titlePg/>')
    // The document root already binds the correct r alias; no local redeclaration is added.
    expect(rendered).not.toContain('xmlns:r=')
    expect(rendered).toContain('<w:headerReference w:type="default" r:id="head"/>')
    // References precede pgSz per the CT_SectPr sequence.
    expect(rendered.indexOf('headerReference')).toBeLessThan(rendered.indexOf('pgSz'))
    const document = `<w:document xmlns:w="${W}" xmlns:r="${R}"><w:body><w:p/>${rendered}</w:body></w:document>`
    const roundTrip = importSections({ body: bodyOf(document), xml: document, parts: source.parts }).sections!
    expect(roundTrip.sections[0].breakType).toBe('evenPage')
    expect(roundTrip.sections[0].layout).toMatchObject({ width: 15840, height: 12240 })
    expect(roundTrip.sections[0].columns).toEqual({ count: 3, space: 360 })
    expect(roundTrip.sections[0].titlePage).toBe(true)
    expect(roundTrip.sections[0].stories).toEqual([{ kind: 'header', variant: 'default', target: 'word/header1.xml' }])
  })
  it('keeps untouched managed elements raw when the canonical field is undefined', () => {
    const { sections, nodes } = importSections(source)
    const base = sections!.sections[1]
    const rendered = renderSectionPr({ ...base, layout: { ...base.layout!, top: 1000 } }, nodes[1], twoSectionXml, W,
      slot => slot.target === 'word/header1.xml' ? 'head' : 'unknown')
    expect(rendered).toContain('<w:headerReference w:type="default" r:id="head"/>')
    expect(rendered).not.toContain('xmlns:r=')
    expect(rendered).toContain('<w:pgMar w:top="1000"')
    expect(rendered).toContain('<w:pgNumType w:start="3"/>')
  })
  it('renders unequal columns and authored section-break paragraphs', () => {
    const section: WordSection = { version: 1, breakType: 'nextPage',
      layout: { version: 1, width: 12240, height: 15840, top: 1440, right: 1440, bottom: 1440, left: 1440 },
      columns: { count: 2, equalWidth: false, widths: [{ width: 2880, space: 720 }, { width: 5760 }] } }
    const rendered = renderSectionBreakParagraph(section, W)
    expect(rendered).toMatch(/^<w:p><w:pPr><w:sectPr/)
    expect(rendered).toContain('<w:cols w:num="2" w:equalWidth="0"><w:col w:w="2880" w:space="720"/><w:col w:w="5760"/></w:cols>')
    const document = `<w:document xmlns:w="${W}"><w:body><w:p/>${rendered}<w:sectPr><w:pgSz w:w="12240" w:h="15840"/>${mar}</w:sectPr></w:body></w:document>`
    const imported = importSections({ body: bodyOf(document), xml: document, parts: [] }).sections!
    expect(imported.sections[0].columns).toEqual(section.columns)
    expect(imported.sections[0].breakType).toBe('nextPage')
    expect(sectionContentRanges(imported, 2)).toEqual([{ start: 0, end: 1 }, { start: 2, end: 1 }])
  })
  it('renders Strict-namespace references and refuses conflicting aliases', () => {
    const xml = twoSectionXml.split(W).join(WS).split(R).join(RS)
    const parts = [twoSectionParts[0], relsPart(`<Relationship Id="head" Target="header1.xml" Type="${RS}/header"/>`), headerPart]
    const { sections, nodes } = importSections({ body: bodyOf(xml), xml, parts })
    const rendered = renderSectionPr(sections!.sections[1], nodes[1], xml, WS, () => 'head')
    // The Strict r alias is inherited from the document root, so nothing is redeclared.
    expect(rendered).not.toContain('xmlns:r=')
    expect(rendered).toContain('r:id="head"')
    const conflicting = xml.replace(`xmlns:r="${RS}"`, `xmlns:r="${R}"`)
    const body = bodyOf(conflicting)
    const node = children(body).find(item => name(item) === 'w:sectPr')!
    expect(() => renderSectionPr(sections!.sections[1], node, conflicting, WS, () => 'head')).toThrow(/namespace alias/)
  })
  it('retains raw geometry on sections without explicit geometry and refuses geometry-less authoring', () => {
    const noGeometry = `<w:document xmlns:w="${W}"><w:body><w:p/><w:sectPr>${'<w:pgNumType w:start="1"/>'}</w:sectPr></w:body></w:document>`
    const { sections, nodes } = importSections({ body: bodyOf(noGeometry), xml: noGeometry, parts: [] })
    expect(sections!.sections[0].layout).toBeNull()
    // Geometry-less captured sections keep their raw bytes; requested managed
    // elements still re-render around them.
    const rendered = renderSectionPr({ ...sections!.sections[0], breakType: 'continuous' }, nodes[0], noGeometry, W)
    expect(rendered).toContain('<w:pgNumType w:start="1"/>')
    expect(rendered).toContain('<w:type w:val="continuous"/>')
    expect(rendered).not.toContain('w:pgSz')
    // Authoring without a captured original still requires explicit geometry.
    expect(() => renderSectionPr(sections!.sections[0], undefined, '', W)).toThrow(/explicit page size/)
    const rich = `<w:document xmlns:w="${W}"><w:body><w:p/><w:sectPr><w:pgSz w:w="12240" w:h="15840"><w:ext/></w:pgSz>${mar}</w:sectPr></w:body></w:document>`
    const imported = importSections({ body: bodyOf(rich), xml: rich, parts: [] })
    expect(() => renderSectionPr(imported.sections!.sections[0], imported.nodes[0], rich, W)).toThrow(/page property/)
  })
  it('refuses story retargeting without relationship resolution', () => {
    const { sections, nodes } = importSections(source)
    const retargeted: WordSection = { ...sections!.sections[1], stories: [{ kind: 'footer', variant: 'even', target: 'model:footer:even' }] }
    expect(() => renderSectionPr(retargeted, nodes[1], twoSectionXml, W)).toThrow(/relationship resolution/)
    const rendered = renderSectionPr(retargeted, nodes[1], twoSectionXml, W, slot => {
      expect(slot.target).toBe('model:footer:even')
      return 'fresh-id'
    })
    expect(rendered).toContain('<w:footerReference w:type="even" r:id="fresh-id"/>')
    expect(rendered).not.toContain('headerReference')
  })
})
