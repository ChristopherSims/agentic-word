import { describe, it, expect } from 'vitest'
import { exportCanonicalDocx as exportIntegratedDocx } from '../../src/main/ooxml/canonical-export'
import { applyCanonicalSections } from '../../src/main/ooxml/section-authoring'
import { importSections } from '../../src/main/ooxml/sections'
import { readZipParts } from '../../src/main/ooxml-zip'
import { parseXml, children, name, type XmlNode } from '../../src/main/ooxml/xml'

const PORTRAIT = { version: 1 as const, width: 12240, height: 15840, top: 1440, right: 1440, bottom: 1440, left: 1440, header: 720, footer: 720 }
const LANDSCAPE = { ...PORTRAIT, width: 15840, height: 12240 }
// Exercise the postprocessor independently on a genuine single-section Packer baseline.
const exportCanonicalDocx = (model: Record<string, any>) =>
  exportIntegratedDocx({ ...model, attrs: { ...model.attrs, wordSections: null } })

const paragraph = (id: string, text: string) => ({
  type: 'paragraph', attrs: { blockId: id }, content: [{ type: 'text', text }]
})
const story = (kind: string, variant: string, text: string) => ({
  kind, variant, model: { type: 'doc', content: [paragraph(`story-${variant}`, text)] }
})

function bodyOf(bytes: Buffer): { body: XmlNode; xml: string; parts: ReturnType<typeof readZipParts> } {
  const parts = readZipParts(bytes)
  const part = parts.find(item => item.name === 'word/document.xml')!
  const xml = part.data.toString()
  const document = parseXml(xml).children.find(node => name(node) === 'w:document')!
  return { body: children(document).find(node => name(node) === 'w:body')!, xml, parts }
}
const bodyParagraphs = (bytes: Buffer) => children(bodyOf(bytes).body).filter(node => name(node) === 'w:p')
const documentXml = (bytes: Buffer) => readZipParts(bytes).find(part => part.name === 'word/document.xml')!.data.toString()

describe('canonical multi-section authoring postprocessor', () => {
  it('splits a generated single-section package at validated anchors without carrier paragraphs', async () => {
    const model: Record<string, unknown> = {
      type: 'doc',
      attrs: {
        wordStories: { version: 1, stories: [story('header', 'default', 'Running head'), story('footer', 'first', 'First footer')] },
        wordSections: { version: 1, sections: [
          { version: 1, breakType: 'continuous', layout: LANDSCAPE, columns: { count: 2, space: 720 }, anchor: 1,
            stories: [{ kind: 'header', variant: 'default', target: 'model:header:default' }] },
          { version: 1, layout: PORTRAIT, titlePage: true, anchor: -1,
            stories: [{ kind: 'footer', variant: 'first', target: 'model:footer:first' }] }
        ] }
      },
      content: [paragraph('a', 'Alpha'), paragraph('b', 'Beta'), paragraph('c', 'Gamma')]
    }
    const base = await exportCanonicalDocx(model)
    const output = applyCanonicalSections(base, model)
    expect(documentXml(await exportIntegratedDocx(model))).toContain('w:val="continuous"')
    expect(output.equals(base)).toBe(false)
    const { body, xml, parts } = bodyOf(output)
    // Exactly two sections, no additional carrier paragraphs.
    expect((xml.match(/<w:sectPr[ >]/g) || []).length).toBe(2)
    expect(children(body).filter(node => name(node) === 'w:p').length).toBe(3)
    expect(xml).toContain('Alpha')
    // The break rides on the second paragraph's properties.
    const hosts = children(body).filter(node => name(node) === 'w:p')
    const hostProps = children(hosts[1]).find(node => name(node) === 'w:pPr')!
    expect(children(hostProps).some(node => name(node) === 'w:sectPr')).toBe(true)
    expect(xml).toContain('w:val="continuous"')
    expect(xml).toContain('w:orient="landscape"')
    expect(xml).toContain('<w:cols w:num="2" w:space="720"/>')
    // Final section: title page plus materialized inherited header and explicit first footer.
    const { sections } = importSections({ body, xml, parts })
    expect(sections!.sections.length).toBe(2)
    expect(sections!.sections[0].layout).toMatchObject({ width: 15840, height: 12240 })
    expect(sections!.sections[0].columns).toEqual({ count: 2, space: 720 })
    expect(sections!.sections[1].titlePage).toBe(true)
    const finalSlots = (sections!.sections[1].stories || []).map(slot => `${slot.kind}:${slot.variant}`).sort()
    expect(finalSlots).toEqual(['footer:first', 'header:default'])
    // The inherited header reference reuses the generated relationship id.
    const baselineRefs = documentXml(base).match(/<w:headerReference[^>]+r:id="([^"]+)"/)!
    expect(documentXml(output).match(/<w:headerReference[^>]+r:id="([^"]+)"/g)!.every(ref => ref.includes(baselineRefs[1]))).toBe(true)
    // A second application of the same model is stable.
    expect(() => applyCanonicalSections(output, model)).toThrow()
  })
  it('returns exact no-op bytes when the model carries no wordSections metadata', async () => {
    const model: Record<string, unknown> = { type: 'doc', content: [paragraph('a', 'Only')] }
    const base = await exportCanonicalDocx(model)
    expect(applyCanonicalSections(base, model).equals(base)).toBe(true)
  })
  it('places first/even story variants and requires the even-stories setting', async () => {
    const model: Record<string, unknown> = {
      type: 'doc',
      attrs: {
        wordStories: { version: 1, stories: [story('header', 'first', 'First head'), story('footer', 'even', 'Even foot')] },
        wordSections: { version: 1, sections: [{ version: 1, layout: PORTRAIT, titlePage: true, anchor: -1,
          stories: [
            { kind: 'header', variant: 'first', target: 'model:header:first' },
            { kind: 'footer', variant: 'even', target: 'model:footer:even' }
          ] }] }
      },
      content: [paragraph('a', 'Body')]
    }
    const output = applyCanonicalSections(await exportCanonicalDocx(model), model)
    const xml = documentXml(output)
    expect(xml).toContain('<w:titlePg/>')
    expect(xml).toContain('<w:headerReference w:type="first"')
    expect(xml).toContain('<w:footerReference w:type="even"')
    expect(readZipParts(output).find(part => part.name === 'word/settings.xml')!.data.toString()).toContain('evenAndOddHeaders')
    expect(bodyParagraphs(output).length).toBe(1)
  })
  it('refuses invalid boundaries, unknown targets, geometry conflicts and missing stories', async () => {
    const twoParagraphs: Record<string, unknown> = { type: 'doc', content: [paragraph('a', 'A'), paragraph('b', 'B')] }
    const base = await exportCanonicalDocx(twoParagraphs)
    const withSections = (sections: unknown, extraAttrs: Record<string, unknown> = {}) =>
      ({ ...twoParagraphs, attrs: { ...extraAttrs, wordSections: { version: 1, sections } } })
    const valid = (anchor: number | undefined, extra: Record<string, unknown> = {}) =>
      [{ version: 1, layout: PORTRAIT, anchor, ...extra }, { version: 1, layout: PORTRAIT, anchor: -1 }]
    // Missing non-final anchor.
    expect(() => applyCanonicalSections(base, withSections([{ version: 1, layout: PORTRAIT }, { version: 1, layout: PORTRAIT, anchor: -1 }])))
      .toThrow(/host paragraph anchor/)
    // Out-of-range anchor.
    expect(() => applyCanonicalSections(base, withSections(valid(9)))).toThrow(/overlap|outside/)
    // Overlapping/duplicate anchors.
    expect(() => applyCanonicalSections(base, withSections([
      { version: 1, layout: PORTRAIT, anchor: 1 }, { version: 1, layout: PORTRAIT, anchor: 1 }, { version: 1, layout: PORTRAIT, anchor: -1 }
    ]))).toThrow(/overlap|outside/)
    // Final section must stay body-level.
    expect(() => applyCanonicalSections(base, withSections([{ version: 1, layout: PORTRAIT, anchor: 0 }, { version: 1, layout: PORTRAIT, anchor: 1 }])))
      .toThrow(/body-level/)
    // Block-count mismatch against the actual package body.
    expect(() => applyCanonicalSections(base, withSections(valid(2)))).toThrow(/overlap|outside|block count/)
    // Null geometry is refused, never defaulted.
    expect(() => applyCanonicalSections(base, withSections([{ version: 1, layout: null, anchor: 0 }, { version: 1, layout: PORTRAIT, anchor: -1 }])))
      .toThrow(/explicit page size/)
    // Legacy page-layout metadata must agree with the section authority.
    expect(() => applyCanonicalSections(base, withSections([{ version: 1, layout: PORTRAIT, anchor: -1 }], { wordPageLayout: LANDSCAPE })))
      .toThrow(/conflicts/)
    expect(() => applyCanonicalSections(base, withSections([{ version: 1, layout: PORTRAIT, anchor: -1 }], { wordPageLayout: PORTRAIT })))
      .not.toThrow()
    // Unknown or unresolvable story targets.
    expect(() => applyCanonicalSections(base, withSections([{ version: 1, layout: PORTRAIT, anchor: -1,
      stories: [{ kind: 'header', variant: 'default', target: 'word/captured.xml' }] }]))).toThrow(/Unresolvable/)
    expect(() => applyCanonicalSections(base, withSections([{ version: 1, layout: PORTRAIT, anchor: -1,
      stories: [{ kind: 'header', variant: 'even', target: 'model:header:even' }] }]))).toThrow(/was not generated/)
  })
  it('refuses anchors on non-paragraph blocks', async () => {
    const tableModel: Record<string, unknown> = { type: 'doc', content: [
      paragraph('a', 'Before'),
      { type: 'table', attrs: { blockId: 'tbl' }, content: [{ type: 'tableRow', attrs: { blockId: 'row' },
        content: [{ type: 'tableCell', attrs: { blockId: 'cell' }, content: [paragraph('cell-p', 'Cell')] }] }] },
      paragraph('b', 'After')
    ] }
    const base = await exportCanonicalDocx(tableModel)
    const model = { ...tableModel, attrs: { wordSections: { version: 1, sections: [
      { version: 1, layout: PORTRAIT, anchor: 1 }, { version: 1, layout: PORTRAIT, anchor: -1 }
    ] } } }
    expect(() => applyCanonicalSections(base, model)).toThrow(/paragraph block/)
    // A paragraph anchor on the same model succeeds and keeps the table intact.
    const fixed = { ...tableModel, attrs: { wordSections: { version: 1, sections: [
      { version: 1, layout: PORTRAIT, anchor: 0, breakType: 'oddPage' as const }, { version: 1, layout: PORTRAIT, anchor: -1 }
    ] } } }
    const output = applyCanonicalSections(base, fixed)
    const { body, xml, parts } = bodyOf(output)
    expect(children(body).filter(node => name(node) === 'w:tbl').length).toBe(1)
    expect(importSections({ body, xml, parts }).sections!.sections[0].breakType).toBe('oddPage')
  })
})
