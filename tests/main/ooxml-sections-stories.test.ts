import { describe, it, expect } from 'vitest'
import {
  effectiveStorySlots, sectionsRequireEvenStories, type WordSection, type WordSections
} from '../../src/shared/ooxml-sections'
import { importSections, renderSectionPr } from '../../src/main/ooxml/sections'
import { parseXml, children, name, type XmlNode } from '../../src/main/ooxml/xml'

const W = 'http://schemas.openxmlformats.org/wordprocessingml/2006/main'
const R = 'http://schemas.openxmlformats.org/officeDocument/2006/relationships'
const mar = '<w:pgMar w:top="1440" w:right="1440" w:bottom="1440" w:left="1440" w:header="720" w:footer="720" w:gutter="0"/>'
const size = '<w:pgSz w:w="12240" w:h="15840"/>'

function bodyOf(xml: string): XmlNode {
  const document = parseXml(xml).children.find(node => name(node) === 'w:document')!
  return children(document).find(node => name(node) === 'w:body')!
}

const xml = `<w:document xmlns:w="${W}" xmlns:r="${R}"><w:body>` +
  '<w:p><w:r><w:t>Alpha</w:t></w:r></w:p>' +
  `<w:p><w:pPr><w:sectPr><w:headerReference w:type="default" r:id="h1"/>${size}${mar}</w:sectPr></w:pPr></w:p>` +
  '<w:p><w:r><w:t>Beta</w:t></w:r></w:p>' +
  `<w:sectPr><w:headerReference w:type="default" r:id="h2"/><w:footerReference w:type="first" r:id="f1"/><w:titlePg/>${size}${mar}</w:sectPr>` +
  '</w:body></w:document>'
const parts = [
  { name: 'word/document.xml', data: Buffer.from(xml) },
  { name: 'word/_rels/document.xml.rels', data: Buffer.from(
    '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">' +
    `<Relationship Id="h1" Target="header1.xml" Type="${R}/header"/>` +
    `<Relationship Id="h2" Target="header2.xml" Type="${R}/header"/>` +
    `<Relationship Id="f1" Target="footer1.xml" Type="${R}/footer"/>` +
    '</Relationships>') },
  { name: 'word/header1.xml', data: Buffer.from('<w:hdr/>') },
  { name: 'word/header2.xml', data: Buffer.from('<w:hdr/>') },
  { name: 'word/footer1.xml', data: Buffer.from('<w:ftr/>') }
]

describe('multi-section Word story placement', () => {
  it('imports per-section story references and resolves Word inheritance', () => {
    const { sections } = importSections({ body: bodyOf(xml), xml, parts })
    const model = sections!
    expect(model.sections.length).toBe(2)
    expect(model.sections[0].stories).toEqual([{ kind: 'header', variant: 'default', target: 'word/header1.xml' }])
    expect(model.sections[1].stories).toEqual([
      { kind: 'header', variant: 'default', target: 'word/header2.xml' },
      { kind: 'footer', variant: 'first', target: 'word/footer1.xml' }
    ])
    expect(model.sections[1].titlePage).toBe(true)
    // Section 2 inherits nothing from section 1 for the header slot: it declares its own.
    const effective = effectiveStorySlots(model, 1)
    expect(effective.find(slot => slot.kind === 'header')).toMatchObject({ target: 'word/header2.xml', declaredBy: 1 })
    expect(effective.find(slot => slot.kind === 'footer')).toMatchObject({ variant: 'first', declaredBy: 1 })
    expect(sectionsRequireEvenStories(model)).toBe(false)
  })
  it('retargets a section story slot while leaving sibling slots inheritable', () => {
    const { sections, nodes } = importSections({ body: bodyOf(xml), xml, parts })
    const next: WordSection = { ...sections!.sections[1],
      stories: [{ kind: 'header', variant: 'default', target: 'word/header1.xml' }] }
    const rendered = renderSectionPr(next, nodes[1], xml, W, slot => {
      expect(slot.target).toBe('word/header1.xml')
      return 'h1'
    })
    expect(rendered).toContain('<w:headerReference w:type="default" r:id="h1"/>')
    expect(rendered).not.toContain('footerReference')
    // The title-page flag is untouched because titlePage was not retargeted.
    expect(rendered).toContain('<w:titlePg/>')
    const document = `<w:document xmlns:w="${W}" xmlns:r="${R}"><w:body><w:p/>${rendered}</w:body></w:document>`
    const roundTrip = importSections({ body: bodyOf(document), xml: document, parts }).sections!
    expect(roundTrip.sections[0].stories).toEqual([{ kind: 'header', variant: 'default', target: 'word/header1.xml' }])
    expect(roundTrip.sections[0].titlePage).toBe(true)
  })
  it('removes explicit references so the section falls back to inheritance', () => {
    const { sections, nodes } = importSections({ body: bodyOf(xml), xml, parts })
    const next: WordSection = { ...sections!.sections[1], stories: [] }
    const rendered = renderSectionPr(next, nodes[1], xml, W, () => { throw new Error('must not resolve') })
    expect(rendered).not.toContain('Reference')
    const document = `<w:document xmlns:w="${W}" xmlns:r="${R}"><w:body><w:p/>${rendered}</w:body></w:document>`
    const roundTrip = importSections({ body: bodyOf(document), xml: document, parts }).sections!
    expect(roundTrip.sections[0].stories).toBeUndefined()
  })
  it('materializes inherited references for new-package generation', () => {
    // Canonical export must emit explicit references per section; the shared
    // resolver provides the effective set without renderer offsets.
    const model: WordSections = { version: 1, sections: [
      { version: 1, layout: sectionsLayout(), stories: [{ kind: 'footer', variant: 'even', target: 'model:footer:even' }] },
      { version: 1, layout: sectionsLayout() }
    ] }
    const materialized = effectiveStorySlots(model, 1)
    expect(materialized).toEqual([{ kind: 'footer', variant: 'even', target: 'model:footer:even', declaredBy: 0 }])
    expect(sectionsRequireEvenStories(model)).toBe(true)
  })
  it('refuses references to story parts missing from the captured package', () => {
    const broken = parts.map(part => part.name === 'word/_rels/document.xml.rels'
      ? { name: part.name, data: Buffer.from(part.data.toString().replace('header2.xml', 'header-missing.xml')) } : part)
    expect(() => importSections({ body: bodyOf(xml), xml, parts: broken })).toThrow(/part missing/)
    const mismatched = parts.map(part => part.name === 'word/_rels/document.xml.rels'
      ? { name: part.name, data: Buffer.from(part.data.toString().replace(`${R}/header"/>`, `${R}/footer"/>`)) } : part)
    expect(() => importSections({ body: bodyOf(xml), xml, parts: mismatched })).toThrow(/type mismatch/)
  })
})
function sectionsLayout() {
  return { version: 1 as const, width: 12240, height: 15840, top: 1440, right: 1440, bottom: 1440, left: 1440 }
}
