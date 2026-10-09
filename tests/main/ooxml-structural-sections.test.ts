import { describe, expect, it } from 'vitest'
import { readZipParts, writeZipParts } from '../../src/main/ooxml-zip'
import { importSections } from '../../src/main/ooxml/sections'
import { children, name, parseXml, type XmlNode } from '../../src/main/ooxml/xml'
import {
  compileStructuralSectionChange, isStructuralNoOp, prepareStructuralSectionChange,
  type StructuralSectionInput
} from '../../src/main/ooxml/structural-section-publication'
import type { WordSection, WordSections } from '../../src/shared/ooxml-sections'

const W = 'http://schemas.openxmlformats.org/wordprocessingml/2006/main'
const STRICT_W = 'http://purl.oclc.org/ooxml/wordprocessingml/main'
const R = 'http://schemas.openxmlformats.org/officeDocument/2006/relationships'
const RELS = 'http://schemas.openxmlformats.org/package/2006/relationships'
const PORTRAIT = { version: 1 as const, width: 12240, height: 15840, top: 1440, right: 1440, bottom: 1440, left: 1440, header: 720, footer: 720, gutter: 0 }
const LANDSCAPE = { ...PORTRAIT, width: 15840, height: 12240 }

const sectPr = (layout: typeof PORTRAIT, extra = '') =>
  `<w:sectPr><w:pgSz w:w="${layout.width}" w:h="${layout.height}"${layout.width > layout.height ? ' w:orient="landscape"' : ''}/>` +
  `<w:pgMar w:top="1440" w:right="1440" w:bottom="1440" w:left="1440" w:header="720" w:footer="720" w:gutter="0"/>${extra}<w:docGrid w:linePitch="360"/></w:sectPr>`

function fixture(options: { carrierRuns?: boolean; header?: boolean } = {}) {
  const carrier = options.carrierRuns === false
    ? `<w:p><w:pPr>${sectPr(LANDSCAPE, '<w:type w:val="continuous"/>')}</w:pPr></w:p>`
    : `<w:p><w:pPr>${sectPr(LANDSCAPE, '<w:type w:val="continuous"/>')}</w:pPr><w:r><w:t>End of section one</w:t></w:r></w:p>`
  const document =
    `<w:document xmlns:w="${W}" xmlns:r="${R}"><w:body>${carrier}` +
    `<w:p><w:r><w:t>Middle</w:t></w:r></w:p><w:p><w:r><w:t>Last</w:t></w:r></w:p>` +
    `${sectPr(PORTRAIT, options.header ? '<w:headerReference w:type="default" r:id="h1"/>' : '')}</w:body></w:document>`
  const parts = [{ name: 'word/document.xml', data: Buffer.from(document) }]
  if (options.header) {
    parts.push({ name: 'word/_rels/document.xml.rels', data: Buffer.from(
      `<Relationships xmlns="${RELS}"><Relationship Id="h1" Type="${R}/header" Target="header1.xml"/></Relationships>`) })
    parts.push({ name: 'word/header1.xml', data: Buffer.from(`<w:hdr xmlns:w="${W}"><w:p><w:r><w:t>Head</w:t></w:r></w:p></w:hdr>`) })
  }
  return writeZipParts(parts)
}

function bodyOf(bytes: Buffer) {
  const part = readZipParts(bytes).find(item => item.name === 'word/document.xml')!
  const xml = part.data.toString()
  const document = parseXml(xml).children.find(node => name(node) === 'w:document')!
  const body = children(document).find(node => name(node) === 'w:body')!
  return { body, xml, parts: readZipParts(bytes) }
}
const paragraphs = (bytes: Buffer) => children(bodyOf(bytes).body).filter(node => name(node) === 'w:p')
const sectPrCount = (bytes: Buffer) => (bodyOf(bytes).xml.match(/<w:sectPr[ >]/g) || []).length

function input(bytes: Buffer, blockIds: string[], mutate?: (sections: WordSections) => WordSections): StructuralSectionInput {
  const { body, xml, parts } = bodyOf(bytes)
  const imported = importSections({ body, xml, parts }).sections
  if (!imported) throw new Error('fixture must carry sections')
  return { blockIds, sections: mutate ? mutate(imported) : imported }
}
const clone = (sections: WordSections): WordSections => structuredClone(sections)
const withAnchors = (sections: WordSection[], anchors: number[]): WordSections => ({
  version: 1, sections: sections.map((section, index) => ({ ...section, anchor: anchors[index] ?? section.anchor }))
})

describe('structural section publication over stable block identities', () => {
  it('is an exact no-op when the structure is unchanged across repeated saves', () => {
    const bytes = fixture(), ids = ['p0', 'p1', 'p2']
    const before = input(bytes, ids)
    const preparation = prepareStructuralSectionChange(before, input(bytes, ids))
    expect(isStructuralNoOp(preparation)).toBe(true)
    const first = compileStructuralSectionChange(bytes, before, preparation)
    expect(first.bytes.equals(bytes)).toBe(true)
    expect(first.provenance.packageBefore).toBe(first.provenance.packageAfter)
    // Repeated save of the acknowledged snapshot stays a no-op.
    const second = compileStructuralSectionChange(first.bytes, input(first.bytes, ids), preparation)
    expect(second.bytes.equals(bytes)).toBe(true)
  })

  it('splits a section onto an existing paragraph without carrier paragraphs and retains unknown XML', () => {
    const bytes = fixture()
    const before = input(bytes, ['p0', 'p1', 'p2'])
    const nextSections = clone(before.sections)
    nextSections.sections = [
      nextSections.sections[0],
      { version: 1, breakType: 'nextPage', layout: PORTRAIT, anchor: 1 },
      { ...nextSections.sections[1], anchor: -1 }
    ]
    const next: StructuralSectionInput = { blockIds: ['p0', 'p1', 'p2'], sections: nextSections }
    const preparation = prepareStructuralSectionChange(before, next)
    expect(preparation.changes.map(change => change.kind)).toContain('split')
    expect(preparation.sections.sections[1].anchor).toBe(1)
    const result = compileStructuralSectionChange(bytes, before, preparation)
    expect(sectPrCount(result.bytes)).toBe(3)
    expect(paragraphs(result.bytes)).toHaveLength(3)
    // Both original carriers keep their unknown docGrid; the new carrier renders managed elements only.
    expect((bodyOf(result.bytes).xml.match(/<w:docGrid w:linePitch="360"\/>/g) || []).length).toBe(2)
    const reimported = input(result.bytes, ['p0', 'p1', 'p2'])
    expect(reimported.sections.sections).toHaveLength(3)
    expect(reimported.sections.sections[1].layout).toMatchObject({ width: 12240, height: 15840 })
    expect(reimported.sections.sections[1].breakType).toBe('nextPage')
    expect(reimported.sections.sections[0].layout).toMatchObject({ width: 15840 })
    // The split paragraph now carries the middle section properties.
    const hosts = paragraphs(result.bytes)
    expect(children(children(hosts[1]).find(node => name(node) === 'w:pPr')!).some(node => name(node) === 'w:sectPr')).toBe(true)
  })

  it('joins sections by detaching the carrier properties, keeping a non-empty carrier paragraph', () => {
    const bytes = fixture()
    const before = input(bytes, ['p0', 'p1', 'p2'])
    const next: StructuralSectionInput = {
      blockIds: ['p0', 'p1', 'p2'],
      sections: { version: 1, sections: [{ ...clone(before.sections).sections[1], anchor: -1 }] }
    }
    const preparation = prepareStructuralSectionChange(before, next)
    expect(preparation.changes.map(change => change.kind)).toEqual(['retain', 'join'])
    expect(preparation.removedCarrierBlockIds).toEqual([])
    const result = compileStructuralSectionChange(bytes, before, preparation)
    expect(sectPrCount(result.bytes)).toBe(1)
    const hosts = paragraphs(result.bytes)
    expect(hosts).toHaveLength(3)
    // The carrier paragraph survives as an ordinary paragraph; its pPr held only the sectPr and is gone.
    expect(children(hosts[0]).some(node => name(node) === 'w:pPr')).toBe(false)
    expect(bodyOf(result.bytes).xml).toContain('End of section one')
  })

  it('removes a section with its provably empty carrier paragraph, never adding blanks', () => {
    const bytes = fixture({ carrierRuns: false })
    const before = input(bytes, ['p0', 'p1', 'p2'])
    const next: StructuralSectionInput = {
      blockIds: ['p1', 'p2'],
      sections: { version: 1, sections: [{ ...clone(before.sections).sections[1], anchor: -1 }] }
    }
    const preparation = prepareStructuralSectionChange(before, next)
    expect(preparation.removedCarrierBlockIds).toEqual(['p0'])
    const result = compileStructuralSectionChange(bytes, before, preparation)
    expect(sectPrCount(result.bytes)).toBe(1)
    expect(paragraphs(result.bytes)).toHaveLength(2)
    expect(result.removedCarrierBlockIds).toEqual(['p0'])
  })

  it('refuses to drop a non-empty carrier paragraph from the body', () => {
    const bytes = fixture()
    const before = input(bytes, ['p0', 'p1', 'p2'])
    const next: StructuralSectionInput = {
      blockIds: ['p1', 'p2'],
      sections: { version: 1, sections: [{ ...clone(before.sections).sections[1], anchor: -1 }] }
    }
    const preparation = prepareStructuralSectionChange(before, next)
    expect(() => compileStructuralSectionChange(bytes, before, preparation)).toThrow(/canonical model/)
  })

  it('moves a carrier verbatim to another paragraph, preserving raw properties byte-for-byte', () => {
    const bytes = fixture()
    const before = input(bytes, ['p0', 'p1', 'p2'])
    const moved = withAnchors(clone(before.sections).sections, [1, -1])
    const next: StructuralSectionInput = { blockIds: ['p0', 'p1', 'p2'], sections: moved }
    const preparation = prepareStructuralSectionChange(before, next)
    expect(preparation.changes.map(change => change.kind)).toContain('carrier-move')
    expect(preparation.moves).toEqual([{ target: 0, sourceHost: 'p0' }])
    const result = compileStructuralSectionChange(bytes, before, preparation)
    const xml = bodyOf(result.bytes).xml
    expect(sectPrCount(result.bytes)).toBe(2)
    // The captured carrier bytes, including the unknown docGrid, moved verbatim.
    expect(xml).toContain('<w:sectPr><w:pgSz w:w="15840" w:h="12240" w:orient="landscape"/>')
    expect((xml.match(/<w:docGrid w:linePitch="360"\/>/g) || []).length).toBe(2)
    const hosts = paragraphs(result.bytes)
    expect(children(hosts[0]).some(node => name(node) === 'w:pPr')).toBe(false)
    expect(children(children(hosts[1]).find(node => name(node) === 'w:pPr')!).some(node => name(node) === 'w:sectPr')).toBe(true)
    const reimported = input(result.bytes, ['p0', 'p1', 'p2'])
    expect(reimported.sections.sections[0].anchor).toBe(1)
    expect(reimported.sections.sections[0].layout).toMatchObject({ width: 15840 })
  })

  it('re-renders changed final body-level geometry while retaining unknown children', () => {
    const bytes = fixture()
    const before = input(bytes, ['p0', 'p1', 'p2'])
    const nextSections = clone(before.sections)
    nextSections.sections[1] = { ...nextSections.sections[1], layout: { ...PORTRAIT, width: 15840, height: 12240 } }
    const preparation = prepareStructuralSectionChange(before, { blockIds: ['p0', 'p1', 'p2'], sections: nextSections })
    expect(preparation.semanticsChanged).toBe(true)
    const result = compileStructuralSectionChange(bytes, before, preparation)
    const xml = bodyOf(result.bytes).xml
    expect(xml).toContain('w:orient="landscape"')
    expect((xml.match(/<w:docGrid w:linePitch="360"\/>/g) || []).length).toBe(2)
    expect(input(result.bytes, ['p0', 'p1', 'p2']).sections.sections[1].layout).toMatchObject({ width: 15840 })
  })

  it('places captured story references on split carriers and refuses unbound targets', () => {
    const bytes = fixture({ header: true })
    const before = input(bytes, ['p0', 'p1', 'p2'])
    const nextSections = clone(before.sections)
    nextSections.sections = [
      nextSections.sections[0],
      { version: 1, layout: PORTRAIT, anchor: 1, stories: [{ kind: 'header' as const, variant: 'default' as const, target: 'word/header1.xml' }] },
      { ...nextSections.sections[1], anchor: -1 }
    ]
    const result = compileStructuralSectionChange(bytes, before,
      prepareStructuralSectionChange(before, { blockIds: ['p0', 'p1', 'p2'], sections: nextSections }))
    const reimported = input(result.bytes, ['p0', 'p1', 'p2'])
    expect(reimported.sections.sections[1].stories).toEqual([{ kind: 'header', variant: 'default', target: 'word/header1.xml' }])
    expect(bodyOf(result.bytes).xml).toContain('<w:headerReference w:type="default" r:id="h1"/>')
    // Authored model targets have no captured relationship and are refused.
    const forged = clone(nextSections)
    forged.sections[1] = { ...forged.sections[1], stories: [{ kind: 'header', variant: 'default', target: 'model:header:default' }] }
    expect(() => compileStructuralSectionChange(bytes, before,
      prepareStructuralSectionChange(before, { blockIds: ['p0', 'p1', 'p2'], sections: forged }))).toThrow(/captured relationship/)
  })

  it('refuses reordered identities, non-carrier removal and stale baselines', () => {
    const bytes = fixture()
    const before = input(bytes, ['p0', 'p1', 'p2'])
    expect(() => prepareStructuralSectionChange(before, { blockIds: ['p1', 'p0', 'p2'], sections: before.sections }))
      .toThrow(/identity order/)
    expect(() => prepareStructuralSectionChange(before, {
      blockIds: ['p0', 'p2'],
      sections: { version: 1, sections: [{ ...before.sections.sections[1], anchor: -1 }] }
    })).toThrow(/carrier/)
    // A preparation acknowledged against another package fails the baseline check.
    const other = fixture({ header: true })
    const split = clone(before.sections)
    split.sections = [split.sections[0], { version: 1, layout: PORTRAIT, anchor: 1 }, { ...split.sections[1], anchor: -1 }]
    const splitPreparation = prepareStructuralSectionChange(before, { blockIds: ['p0', 'p1', 'p2'], sections: split })
    expect(() => compileStructuralSectionChange(other, before, splitPreparation)).toThrow(/baseline/)
    expect(() => compileStructuralSectionChange(bytes,
      { blockIds: ['p0', 'p1'], sections: before.sections }, splitPreparation)).toThrow(/block identities/)
  })

  it('supports Strict-namespace and prefixed packages', () => {
    const document =
      `<q:document xmlns:q="${STRICT_W}"><q:body>` +
      `<q:p><q:pPr><q:sectPr><q:pgSz q:w="12240" q:h="15840"/><q:pgMar q:top="1440" q:right="1440" q:bottom="1440" q:left="1440" q:header="720" q:footer="720" q:gutter="0"/></q:sectPr></q:pPr><q:r><q:t>One</q:t></q:r></q:p>` +
      `<q:p><q:r><q:t>Two</q:t></q:r></q:p>` +
      `<q:sectPr><q:pgSz q:w="12240" q:h="15840"/><q:pgMar q:top="1440" q:right="1440" q:bottom="1440" q:left="1440" q:header="720" q:footer="720" q:gutter="0"/></q:sectPr>` +
      `</q:body></q:document>`
    const bytes = writeZipParts([{ name: 'word/document.xml', data: Buffer.from(document) }])
    const before = input(bytes, ['s0', 's1'])
    const next = clone(before.sections)
    next.sections = [next.sections[0], { version: 1, layout: LANDSCAPE, anchor: 1 }, { ...next.sections[1], anchor: -1 }]
    const result = compileStructuralSectionChange(bytes, before,
      prepareStructuralSectionChange(before, { blockIds: ['s0', 's1'], sections: next }))
    const xml = bodyOf(result.bytes).xml
    expect((xml.match(/<w:sectPr[ >]/g) || []).length).toBe(1)
    expect(xml.match(/sectPr/g)!.length).toBeGreaterThanOrEqual(6)
    expect(input(result.bytes, ['s0', 's1']).sections.sections).toHaveLength(3)
    expect(input(result.bytes, ['s0', 's1']).sections.sections[1].layout).toMatchObject({ width: 15840 })
  })
})
