import { describe, expect, it } from 'vitest'
import { readZipParts, writeZipParts } from '../../src/main/ooxml-zip'
import { importWordFidelity, exportWordFidelity } from '../../src/main/word-fidelity'
import { insertSectionChildren } from '../../src/main/ooxml/section-order'
import { renderPageLayout } from '../../src/main/ooxml/page-layout'
import { enableWordFlag } from '../../src/main/ooxml/story-publication'
import { children, find, name, parseXml } from '../../src/main/ooxml/xml'
import { prepareRichStoryMutation } from '../../src/main/ooxml/rich-story-integration'
import type { WordRichStoryOperation } from '../../src/shared/word-story-rich-request'
import type { WordPageLayout } from '../../src/shared/word-formatting'

const W = 'http://schemas.openxmlformats.org/wordprocessingml/2006/main'
const R = 'http://schemas.openxmlformats.org/officeDocument/2006/relationships'
const CONTENT_TYPES = 'http://schemas.openxmlformats.org/package/2006/content-types'
const RELS = 'http://schemas.openxmlformats.org/package/2006/relationships'
const PAGE = '<w:pgSz w:w="12240" w:h="15840"/>'
const MARGINS = '<w:pgMar w:top="1440" w:right="1440" w:bottom="1440" w:left="1440" w:header="720" w:footer="720"/>'

const documentBytes = (body: string, extra: Array<{ name: string; data: Buffer }> = []) => writeZipParts([
  { name: 'word/document.xml', data: Buffer.from(
    `<w:document xmlns:w="${W}" xmlns:r="${R}"><w:body>${body}</w:body></w:document>`) },
  ...extra
])
const documentXml = (bytes: Buffer) =>
  readZipParts(bytes).find(part => part.name === 'word/document.xml')!.data.toString()
/** Child tags of the captured section properties, in document order. */
const sectionTags = (xml: string): string[] => {
  const root = parseXml(xml).children.find(node => node.type === 'tag')!
  const section = name(root) === 'w:sectPr' ? root : find(root, 'w:sectPr')[0]
  return children(section).filter(node => name(node)).map(node => name(node))
}
const mutateStory = (bytes: Buffer, baseline: Record<string, unknown>, operation: WordRichStoryOperation) =>
  prepareRichStoryMutation({ bytes, baseline, operation, draftId: 'section-order' })

describe('ranked section property insertion', () => {
  it('places generated references before geometry and keeps untouched children byte-exact', () => {
    const section = `<w:sectPr xmlns:w="${W}">${PAGE}${MARGINS}<w:cols w:num="2"/><w:docGrid w:linePitch="360"/></w:sectPr>`
    const header = insertSectionChildren(section, '<w:headerReference w:type="default" r:id="rId9"/>')
    expect(sectionTags(header)).toEqual(['w:headerReference', 'w:pgSz', 'w:pgMar', 'w:cols', 'w:docGrid'])
    expect(header).toContain(PAGE)
    expect(header).toContain(MARGINS)
    expect(header).toContain('<w:cols w:num="2"/>')
    expect(header).toContain('<w:docGrid w:linePitch="360"/>')
    const both = insertSectionChildren(header, '<w:footerReference w:type="default" r:id="rId10"/>')
    expect(sectionTags(both)).toEqual(['w:headerReference', 'w:footerReference', 'w:pgSz', 'w:pgMar', 'w:cols', 'w:docGrid'])
  })

  it('inserts after same-ranked siblings and expands a self-closing section', () => {
    const section = `<w:sectPr xmlns:w="${W}"><w:headerReference w:type="even" r:id="rId1"/>${PAGE}${MARGINS}</w:sectPr>`
    const inserted = insertSectionChildren(section, '<w:headerReference w:type="default" r:id="rId2"/>')
    expect(sectionTags(inserted)).toEqual(['w:headerReference', 'w:headerReference', 'w:pgSz', 'w:pgMar'])
    const expanded = insertSectionChildren(`<w:sectPr xmlns:w="${W}"/>`, '<w:headerReference w:type="default" r:id="rId3"/>')
    expect(sectionTags(expanded)).toEqual(['w:headerReference'])
  })

  it('keeps activation flags at their own schema position', () => {
    const section = `<w:sectPr xmlns:w="${W}">${PAGE}${MARGINS}<w:cols w:num="2"/><w:docGrid w:linePitch="360"/></w:sectPr>`
    const flagged = enableWordFlag(section, 'w:titlePg', insertSectionChildren)
    expect(sectionTags(flagged)).toEqual(['w:pgSz', 'w:pgMar', 'w:cols', 'w:titlePg', 'w:docGrid'])
    // An existing flag is rewritten in place instead of being duplicated.
    const again = enableWordFlag(flagged, 'w:titlePg', insertSectionChildren)
    expect(sectionTags(again)).toEqual(['w:pgSz', 'w:pgMar', 'w:cols', 'w:titlePg', 'w:docGrid'])
  })

  it('resolves ranks for an alternate section prefix', () => {
    const section = `<q:sectPr xmlns:q="${W}" xmlns:w="${W}">` +
      '<q:pgSz w:w="12240" w:h="15840"/><q:pgMar w:top="1440" w:bottom="1440" w:left="1440" w:right="1440"/>' +
      '<q:docGrid w:linePitch="360"/></q:sectPr>'
    const inserted = insertSectionChildren(section, '<w:headerReference w:type="default" r:id="rId1"/>')
    expect(sectionTags(inserted)).toEqual(['w:headerReference', 'w:pgSz', 'w:pgMar', 'w:docGrid'])
  })

  it('refuses a non-section root instead of appending into unrelated XML', () => {
    expect(() => insertSectionChildren('<w:body xmlns:w="' + W + '"/>', '<w:headerReference w:type="default" r:id="rId1"/>'))
      .toThrow(/section properties/)
  })
})

describe('page geometry publication order', () => {
  it('re-emits captured columns and title page after geometry', () => {
    const xml = `<w:document xmlns:w="${W}"><w:body><w:p/>` +
      `<w:sectPr><w:cols w:num="2"/><w:titlePg/>${PAGE}${MARGINS}</w:sectPr></w:body></w:document>`
    const root = parseXml(xml).children.find(node => node.type === 'tag')!
    const section = find(root, 'w:sectPr')[0]
    const layout: WordPageLayout = { version: 1, width: 12240, height: 15840, top: 1440, right: 1440, bottom: 1440, left: 1800, header: 720, footer: 720 }
    const rendered = renderPageLayout(layout, section, xml, W)
    expect(sectionTags(rendered)).toEqual(['w:pgSz', 'w:pgMar', 'w:cols', 'w:titlePg'])
    expect(rendered).toContain('w:left="1800"')
    expect(rendered).toContain('<w:cols w:num="2"/>')
  })

  it('publishes a geometry-only edit in sequence order and preserves the other section properties', () => {
    const section = `<w:sectPr>${PAGE}${MARGINS}<w:pgNumType w:start="3"/><w:cols w:num="2"/><w:titlePg/><w:docGrid w:linePitch="360"/></w:sectPr>`
    const bytes = documentBytes(`<w:p><w:r><w:t>Body</w:t></w:r></w:p>${section}`)
    const baseline = importWordFidelity(bytes) as unknown as Record<string, unknown>
    const next = structuredClone(baseline) as any
    next.attrs.wordPageLayout = { ...(baseline.attrs as any).wordPageLayout, left: 1800 }
    const output = exportWordFidelity(bytes, baseline as any, next)
    const xml = documentXml(output)
    expect(sectionTags(xml)).toEqual(['w:pgSz', 'w:pgMar', 'w:pgNumType', 'w:cols', 'w:titlePg', 'w:docGrid'])
    expect(xml).toContain('<w:pgNumType w:start="3"/>')
    expect(xml).toContain('<w:cols w:num="2"/>')
    expect(xml).toContain('<w:titlePg/>')
    expect(xml).toContain('<w:docGrid w:linePitch="360"/>')
    expect(xml).toMatch(/<w:pgMar[^>]*w:left="1800"/)
    const reopened = importWordFidelity(output) as any
    expect(reopened.attrs.wordPageLayout).toEqual(next.attrs.wordPageLayout)
  })
})

describe('story reference publication order', () => {
  const storyPackage = () => writeZipParts([
    { name: '[Content_Types].xml', data: Buffer.from(`<Types xmlns="${CONTENT_TYPES}">` +
      '<Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/>' +
      '</Types>') },
    { name: 'word/document.xml', data: Buffer.from(`<w:document xmlns:w="${W}" xmlns:r="${R}"><w:body>` +
      `<w:p><w:r><w:t>Body</w:t></w:r></w:p>` +
      `<w:sectPr>${PAGE}${MARGINS}<w:pgNumType w:start="3"/><w:cols w:num="2"/><w:docGrid w:linePitch="360"/></w:sectPr>` +
      '</w:body></w:document>') },
    { name: 'word/_rels/document.xml.rels', data: Buffer.from(`<Relationships xmlns="${RELS}"/>`) }
  ])

  it('inserts a newly created story reference ahead of captured geometry', () => {
    const bytes = storyPackage(), baseline = importWordFidelity(bytes) as unknown as Record<string, unknown>
    const result = mutateStory(bytes, baseline, { op: 'create', kind: 'header', variant: 'default', section: 0,
      model: { type: 'doc', content: [{ type: 'paragraph', content: [{ type: 'text', text: 'First header' }] }] } })
    expect(sectionTags(documentXml(result.bytes)))
      .toEqual(['w:headerReference', 'w:pgSz', 'w:pgMar', 'w:pgNumType', 'w:cols', 'w:docGrid'])
    expect(() => importWordFidelity(result.bytes)).not.toThrow()
  })

  it('orders a batch of new footer and header stories independently', () => {
    const bytes = storyPackage()
    const baseline = importWordFidelity(bytes) as any
    const next = structuredClone(baseline)
    next.attrs.wordStories = { version: 1, stories: ['footer', 'header'].map(kind => ({
      kind, variant: 'default',
      model: { type: 'doc', content: [{ type: 'paragraph', content: [{ type: 'text', text: kind }] }] }
    })) }
    const output = exportWordFidelity(bytes, baseline, next)
    expect(sectionTags(documentXml(output))).toEqual([
      'w:headerReference', 'w:footerReference', 'w:pgSz', 'w:pgMar', 'w:pgNumType', 'w:cols', 'w:docGrid'
    ])
  })

  it('keeps the first-page activation flag between columns and the document grid', () => {
    const bytes = storyPackage()
    const baseline = importWordFidelity(bytes) as any
    const next = structuredClone(baseline)
    const stories = baseline.attrs.wordStories?.stories ?? []
    next.attrs.wordStories = { version: 1, stories: [...stories, { kind: 'header', variant: 'first',
      model: { type: 'doc', content: [{ type: 'paragraph', content: [{ type: 'text', text: 'First page header' }] }] } }] }
    const output = exportWordFidelity(bytes, baseline, next)
    expect(sectionTags(documentXml(output)))
      .toEqual(['w:headerReference', 'w:pgSz', 'w:pgMar', 'w:pgNumType', 'w:cols', 'w:titlePg', 'w:docGrid'])
    expect(() => importWordFidelity(output)).not.toThrow()
  })
})
