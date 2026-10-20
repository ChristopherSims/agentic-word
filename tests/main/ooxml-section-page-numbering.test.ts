import { describe, expect, it } from 'vitest'
import { readZipParts, writeZipParts } from '../../src/main/ooxml-zip'
import { importSections, renderSectionPr } from '../../src/main/ooxml/sections'
import { applyCanonicalSections } from '../../src/main/ooxml/section-authoring'
import { exportCanonicalDocx } from '../../src/main/ooxml/canonical-export'
import {
  compileStructuralSectionChange, prepareStructuralSectionChange,
  type StructuralSectionInput
} from '../../src/main/ooxml/structural-section-publication'
import {
  prepareCanonicalStructuralSectionChange, canonicalStructuralModelHash, canonicalStructuralPackageHash
} from '../../src/main/ooxml/canonical-structural-preparation'
import {
  effectivePageNumbering, isWordSection, normalizePageNumbering, sameSectionSemantics,
  type WordSection, type WordSections
} from '../../src/shared/ooxml-sections'
import { children, name, parseXml } from '../../src/main/ooxml/xml'

const W = 'http://schemas.openxmlformats.org/wordprocessingml/2006/main'
const STRICT_W = 'http://purl.oclc.org/ooxml/wordprocessingml/main'
const PORTRAIT = { version: 1 as const, width: 12240, height: 15840, top: 1440, right: 1440, bottom: 1440, left: 1440, header: 720, footer: 720, gutter: 0 }

function bodyOf(xml: string) {
  const document = parseXml(xml).children.find(node => name(node) === 'w:document')!
  return children(document).find(node => name(node) === 'w:body')!
}
const importBody = (xml: string) => importSections({ body: bodyOf(xml), xml, parts: [] }).sections!
const finalSection = (sectPrContent: string) =>
  `<w:document xmlns:w="${W}"><w:body><w:p><w:r><w:t>Body</w:t></w:r></w:p><w:sectPr>${sectPrContent}</w:sectPr></w:body></w:document>`
const GEOMETRY = '<w:pgSz w:w="12240" w:h="15840"/><w:pgMar w:top="1440" w:right="1440" w:bottom="1440" w:left="1440" w:header="720" w:footer="720" w:gutter="0"/>'

describe('native section page numbering contract', () => {
  it('validates bounded declarations and normalizes defaults for equality', () => {
    const base: WordSection = { version: 1, layout: PORTRAIT, anchor: -1 }
    expect(isWordSection({ ...base, pageNumbering: { start: 0 } })).toBe(true)
    expect(isWordSection({ ...base, pageNumbering: { start: 32767, format: 'lowerRoman' } })).toBe(true)
    expect(isWordSection({ ...base, pageNumbering: {} })).toBe(true)
    expect(isWordSection({ ...base, pageNumbering: { start: 32768 } })).toBe(false)
    expect(isWordSection({ ...base, pageNumbering: { start: -1 } })).toBe(false)
    expect(isWordSection({ ...base, pageNumbering: { start: 1.5 } })).toBe(false)
    expect(isWordSection({ ...base, pageNumbering: { format: 'cardinalText' } })).toBe(false)
    expect(isWordSection({ ...base, pageNumbering: { start: 1, chapter: 2 } })).toBe(false)
    // Empty equals absent; explicit decimal or zero must survive comparisons.
    expect(normalizePageNumbering(undefined)).toBeNull()
    expect(normalizePageNumbering({})).toBeNull()
    expect(normalizePageNumbering({ format: 'decimal' })).toEqual({ start: null, format: 'decimal' })
    expect(sameSectionSemantics(base, { ...base, pageNumbering: {} })).toBe(true)
    expect(sameSectionSemantics({ ...base, pageNumbering: { start: 1 } },
      { ...base, pageNumbering: { start: 1, format: 'decimal' } })).toBe(false)
    expect(sameSectionSemantics(base, { ...base, pageNumbering: { start: 0 } })).toBe(false)
  })

  it('resolves inherited formats and section-local restarts for layout', () => {
    const sections: WordSections = { version: 1, sections: [
      { version: 1, layout: PORTRAIT, anchor: 0, pageNumbering: { start: 1, format: 'lowerRoman' } },
      { version: 1, layout: PORTRAIT, anchor: 1 },
      { version: 1, layout: PORTRAIT, anchor: -1, pageNumbering: { start: 0 } }
    ] }
    expect(effectivePageNumbering(sections, 0)).toEqual({ start: 1, format: 'lowerRoman' })
    // Format carries forward; numbering continues sequentially without a start.
    expect(effectivePageNumbering(sections, 1)).toEqual({ start: null, format: 'lowerRoman' })
    expect(effectivePageNumbering(sections, 2)).toEqual({ start: 0, format: 'lowerRoman' })
    sections.sections[1].pageNumbering = { format: 'decimal' }
    expect(effectivePageNumbering(sections, 1)).toEqual({ start: null, format: 'decimal' })
    expect(effectivePageNumbering(sections, 2)).toEqual({ start: 0, format: 'decimal' })
  })
})

describe('page numbering import', () => {
  it('imports recognized start/format namespace-aware, including explicit 0', () => {
    const sections = importBody(finalSection(`${GEOMETRY}<w:pgNumType w:start="3" w:fmt="lowerRoman"/>`))
    expect(sections.sections[0].pageNumbering).toEqual({ start: 3, format: 'lowerRoman' })
    const zero = importBody(finalSection(`${GEOMETRY}<w:pgNumType w:start="0"/>`))
    expect(zero.sections[0].pageNumbering).toEqual({ start: 0 })
    const strict = finalSection(`${GEOMETRY}<w:pgNumType w:start="7"/>`).split(W).join(STRICT_W)
      .split('xmlns:w=').join('xmlns:q=').split('<w:').join('<q:').split('</w:').join('</q:')
      .split(' w:').join(' q:')
    expect(importBody(strict).sections[0].pageNumbering).toEqual({ start: 7 })
  })

  it('keeps unsupported, malformed and chapter-composite sources unmanaged without inventing defaults', () => {
    for (const element of [
      '<w:pgNumType w:fmt="cardinalText"/>',
      '<w:pgNumType w:start="abc"/>',
      '<w:pgNumType w:start="32768"/>',
      '<w:pgNumType w:start="-1"/>',
      '<w:pgNumType w:chapStyle="1" w:chapSep="0"/>',
      '<w:pgNumType><w:ext/></w:pgNumType>',
      '<w:pgNumType/>'
    ]) {
      expect(importBody(finalSection(`${GEOMETRY}${element}`)).sections[0].pageNumbering).toBeUndefined()
    }
    expect(() => importBody(finalSection(`${GEOMETRY}<w:pgNumType w:start="1"/><w:pgNumType w:start="2"/>`)))
      .toThrow(/Duplicate/)
    // Duplicate managed attributes are ambiguous: the source is refused outright.
    expect(() => importBody(finalSection(`${GEOMETRY}<w:pgNumType w:start="1" w:start="2"/>`))).toThrow(/Duplicate/)
    expect(() => importBody(finalSection(`${GEOMETRY}<w:pgNumType w:fmt="decimal" w:fmt="decimal"/>`))).toThrow(/Duplicate/)
  })

  it('marks opaque source numbering (chapter composites, malformed, nonempty) for fail-closed layout', () => {
    // Chapter composites affect the displayed label beyond the formatter:
    // managed values still import, but the marker is set.
    const chapter = importBody(finalSection(`${GEOMETRY}<w:pgNumType w:start="2" w:fmt="lowerRoman" w:chapStyle="1" w:chapSep="0"/>`))
    expect(chapter.sections[0].pageNumbering).toEqual({ start: 2, format: 'lowerRoman' })
    expect(chapter.sections[0].pageNumberingOpaque).toBe(true)
    const chapterSep = importBody(finalSection(`${GEOMETRY}<w:pgNumType w:start="1" w:fmt="decimal" w:chapSep="1"/>`))
    expect(chapterSep.sections[0].pageNumbering).toEqual({ start: 1, format: 'decimal' })
    expect(chapterSep.sections[0].pageNumberingOpaque).toBe(true)
    // Unsupported formats, malformed starts and nonempty content: unmanaged
    // (numbering absent) AND opaque.
    for (const element of [
      '<w:pgNumType w:fmt="cardinalText"/>',
      '<w:pgNumType w:start="abc"/>',
      '<w:pgNumType><w:ext/></w:pgNumType>'
    ]) {
      const section = importBody(finalSection(`${GEOMETRY}${element}`)).sections[0]
      expect(section.pageNumbering).toBeUndefined()
      expect(section.pageNumberingOpaque).toBe(true)
    }
    // Harmless sources carry no marker: absent element, inert empty element,
    // clean managed values, foreign-namespace attributes.
    const foreign = `<w:document xmlns:w="${W}" xmlns:v="urn:schemas-openxmlformats:vml"><w:body>` +
      `<w:p><w:r><w:t>Body</w:t></w:r></w:p><w:sectPr>${GEOMETRY}<w:pgNumType w:start="4" v:note="x"/></w:sectPr></w:body></w:document>`
    expect(importBody(foreign).sections[0].pageNumbering).toEqual({ start: 4 })
    expect(importBody(foreign).sections[0].pageNumberingOpaque).toBeUndefined()
    expect(importBody(finalSection(GEOMETRY)).sections[0].pageNumberingOpaque).toBeUndefined()
    expect(importBody(finalSection(`${GEOMETRY}<w:pgNumType/>`)).sections[0].pageNumberingOpaque).toBeUndefined()
    // Strict-prefixed chapter composites mark too.
    const strict = finalSection(`${GEOMETRY}<w:pgNumType w:start="1" w:chapStyle="2"/>`).split(W).join(STRICT_W)
      .split('xmlns:w=').join('xmlns:q=').split('<w:').join('<q:').split('</w:').join('</q:')
      .split(' w:').join(' q:')
    expect(importBody(strict).sections[0].pageNumberingOpaque).toBe(true)
  })

  it('binds the marker strictly: only literal true is valid and only captured sources may carry it', () => {
    const base: WordSection = { version: 1, layout: PORTRAIT, anchor: -1 }
    expect(isWordSection({ ...base, pageNumberingOpaque: true })).toBe(true)
    expect(isWordSection({ ...base, pageNumberingOpaque: false as never })).toBe(false)
    expect(isWordSection({ ...base, pageNumberingOpaque: 1 as never })).toBe(false)
    // Marker equality participates in structural semantics.
    expect(sameSectionSemantics(base, { ...base, pageNumberingOpaque: true })).toBe(false)
    expect(sameSectionSemantics({ ...base, pageNumberingOpaque: true }, { ...base, pageNumberingOpaque: true })).toBe(true)
    // An authored (uncaptured) section can never declare the marker.
    expect(() => renderSectionPr({ ...base, pageNumberingOpaque: true }, undefined, '', W))
      .toThrow(/opaque marker requires captured source/)
  })
})

describe('page numbering rendering', () => {
  it('imports and reauthors new formats while preserving unrelated section XML', () => {
    for (const format of ['hex', 'decimalFullWidth', 'decimalEnclosedCircle'] as const) {
      const xml = finalSection(`${GEOMETRY}<w:pgNumType w:start="1" w:fmt="${format}"/><w:docGrid w:linePitch="360"/>`)
      const imported = importSections({ body: bodyOf(xml), xml, parts: [] })
      expect(imported.sections!.sections[0].pageNumbering).toEqual({ start: 1, format })
      expect(imported.sections!.sections[0].pageNumberingOpaque).toBeUndefined()
      const rendered = renderSectionPr({ ...imported.sections!.sections[0], pageNumbering: { start: 2, format } },
        imported.nodes[0], xml, W)
      expect(rendered).toContain(`w:fmt="${format}"`)
      expect(rendered).toContain('w:start="2"')
      expect(rendered).toContain('<w:docGrid w:linePitch="360"/>')
      expect(importBody(finalSection(rendered.slice(rendered.indexOf('>') + 1, rendered.lastIndexOf('</'))))
        .sections[0].pageNumbering).toEqual({ start: 2, format })
    }
  })
  it('inserts managed elements at schema rank and preserves unknown native attributes byte-exactly', () => {
    const xml = finalSection(`${GEOMETRY}<w:pgNumType w:start="1" w:chapStyle="2" w:chapSep="0"/><w:cols w:num="1"/>`
      .replace('<w:cols w:num="1"/>', '') + '<w:docGrid w:linePitch="360"/>')
    const sections = importBody(xml)
    const rendered = renderSectionPr({ ...sections.sections[0], pageNumbering: { start: 5, format: 'upperLetter' } },
      importSections({ body: bodyOf(xml), xml, parts: [] }).nodes[0], xml, W)
    expect(rendered).toContain('w:chapStyle="2"')
    expect(rendered).toContain('w:chapSep="0"')
    expect(rendered).toContain('w:start="5"')
    expect(rendered).toContain('w:fmt="upperLetter"')
    expect(rendered).toContain('<w:docGrid w:linePitch="360"/>')
    // Schema order: pgMar (6) < pgNumType (10) < docGrid (19).
    expect(rendered.indexOf('<w:pgMar')).toBeLessThan(rendered.indexOf('<w:pgNumType'))
    expect(rendered.indexOf('<w:pgNumType')).toBeLessThan(rendered.indexOf('<w:docGrid'))
    expect(rendered).not.toContain('w:start="1"')
  })

  it('removal means inherit/sequential, never a forced restart at 1', () => {
    const xml = finalSection(`${GEOMETRY}<w:pgNumType w:start="9"/>`)
    const { sections, nodes } = importSections({ body: bodyOf(xml), xml, parts: [] })
    const rendered = renderSectionPr({ ...sections!.sections[0], pageNumbering: {} }, nodes[0], xml, W)
    expect(rendered).not.toContain('pgNumType')
    expect(rendered).not.toContain('w:start')
    // Unknown attributes keep the element alive with managed attributes stripped.
    const rich = finalSection(`${GEOMETRY}<w:pgNumType w:start="9" w:chapStyle="3"/>`)
    const imported = importSections({ body: bodyOf(rich), xml: rich, parts: [] })
    const stripped = renderSectionPr({ ...imported.sections!.sections[0], pageNumbering: {} }, imported.nodes[0], rich, W)
    expect(stripped).toContain('<w:pgNumType w:chapStyle="3"/>')
    expect(stripped).not.toContain('w:start')
  })

  it('fails closed on unsupported source formats, malformed starts and duplicate managed attributes', () => {
    for (const element of [
      '<w:pgNumType w:fmt="cardinalText"/>',
      '<w:pgNumType w:start="abc"/>'
    ]) {
      const xml = finalSection(`${GEOMETRY}${element}`)
      const { sections, nodes } = importSections({ body: bodyOf(xml), xml, parts: [] })
      expect(sections!.sections[0].pageNumbering).toBeUndefined()
      // Unmanaged source stays raw byte-for-byte under unrelated edits.
      const retained = renderSectionPr({ ...sections!.sections[0], breakType: 'continuous' }, nodes[0], xml, W)
      expect(retained).toContain(element)
      // A managed edit over the opaque source refuses rather than inventing values.
      expect(() => renderSectionPr({ ...sections!.sections[0], pageNumbering: { start: 2 } }, nodes[0], xml, W)).toThrow(/Unsupported/)
    }
  })
})

describe('authored export page numbering authority', () => {
  const paragraph = (id: string, text: string) => ({ type: 'paragraph', attrs: { blockId: id }, content: [{ type: 'text', text }] })
  it('declares managed numbering only from the explicit section catalog', async () => {
    const model: Record<string, unknown> = {
      type: 'doc',
      attrs: { wordSections: { version: 1, sections: [
        { version: 1, layout: PORTRAIT, anchor: 0, pageNumbering: { start: 0, format: 'lowerRoman' } },
        { version: 1, layout: PORTRAIT, anchor: -1 }
      ] } },
      content: [paragraph('a', 'Front'), paragraph('b', 'Body')]
    }
    const output = await exportCanonicalDocx(model)
    const xml = readZipParts(output).find(part => part.name === 'word/document.xml')!.data.toString()
    expect(xml).toContain('<w:pgNumType w:start="0" w:fmt="lowerRoman"/>')
    expect((xml.match(/<w:pgNumType/g) || []).length).toBe(1)
    // Re-import proves the declared metadata, and the final section stays undeclared.
    const document = parseXml(xml).children.find(node => name(node) === 'w:document')!
    const body = children(document).find(node => name(node) === 'w:body')!
    const imported = importSections({ body, xml, parts: readZipParts(output) }).sections!
    expect(imported.sections[0].pageNumbering).toEqual({ start: 0, format: 'lowerRoman' })
    expect(imported.sections[1].pageNumbering).toBeUndefined()
    // The base renderer emits an inert empty default; it imports as absent
    // (never an invented declaration) and the catalog strips it when applied.
    const plain = await exportCanonicalDocx({ type: 'doc', content: [paragraph('a', 'Only')] })
    const plainXml = readZipParts(plain).find(part => part.name === 'word/document.xml')!.data.toString()
    const plainBody = children(parseXml(plainXml).children.find(node => name(node) === 'w:document')!)
      .find(node => name(node) === 'w:body')!
    expect(importSections({ body: plainBody, xml: plainXml, parts: readZipParts(plain) })
      .sections!.sections[0].pageNumbering).toBeUndefined()
    // Second application of the same model stays refused as non-idempotent postprocessing.
    expect(() => applyCanonicalSections(output, model)).toThrow()
    // Authored catalogs can never declare the source-bound opaque marker.
    const forged: Record<string, unknown> = { type: 'doc',
      attrs: { wordSections: { version: 1, sections: [
        { version: 1, layout: PORTRAIT, anchor: -1, pageNumberingOpaque: true }
      ] } },
      content: [paragraph('a', 'Only')] }
    await expect(exportCanonicalDocx(forged)).rejects.toThrow(/opaque source page numbering/)
    const plainBytes = await exportCanonicalDocx({ type: 'doc', content: [paragraph('a', 'Only')] })
    expect(() => applyCanonicalSections(plainBytes, forged)).toThrow(/opaque source page numbering/)
  })
})

describe('structural publication page numbering', () => {
  const fixture = (pgNum = '<w:pgNumType w:start="2" w:fmt="upperRoman" w:chapStyle="1"/>') => writeZipParts([
    { name: 'word/document.xml', data: Buffer.from(
      `<w:document xmlns:w="${W}"><w:body>` +
      `<w:p><w:pPr><w:sectPr><w:pgSz w:w="15840" w:h="12240" w:orient="landscape"/>${GEOMETRY.slice(GEOMETRY.indexOf('<w:pgMar'))}</w:sectPr></w:pPr><w:r><w:t>One</w:t></w:r></w:p>` +
      `<w:p><w:r><w:t>Two</w:t></w:r></w:p>` +
      `<w:sectPr>${GEOMETRY}${pgNum}<w:docGrid w:linePitch="360"/></w:sectPr></w:body></w:document>`) }
  ])
  function input(bytes: Buffer, blockIds: string[]): StructuralSectionInput {
    const part = readZipParts(bytes).find(item => item.name === 'word/document.xml')!
    const xml = part.data.toString()
    const document = parseXml(xml).children.find(node => name(node) === 'w:document')!
    const body = children(document).find(node => name(node) === 'w:body')!
    const sections = importSections({ body, xml, parts: readZipParts(bytes) }).sections!
    return { blockIds, sections }
  }

  it('re-renders declared numbering on the final section, preserving unknown attributes and carrier XML', () => {
    const bytes = fixture()
    const before = input(bytes, ['p0', 'p1'])
    expect(before.sections.sections[1].pageNumbering).toEqual({ start: 2, format: 'upperRoman' })
    const next = structuredClone(before.sections)
    next.sections[1] = { ...next.sections[1], pageNumbering: { start: 10, format: 'decimal' } }
    const preparation = prepareStructuralSectionChange(before, { blockIds: ['p0', 'p1'], sections: next })
    expect(preparation.semanticsChanged).toBe(true)
    const result = compileStructuralSectionChange(bytes, before, preparation)
    const xml = readZipParts(result.bytes).find(part => part.name === 'word/document.xml')!.data.toString()
    expect(xml).toContain('w:chapStyle="1"')
    expect(xml).toContain('w:start="10"')
    expect(xml).toContain('<w:docGrid w:linePitch="360"/>')
    expect((xml.match(/<w:sectPr[ >]/g) || []).length).toBe(2)
    expect(input(result.bytes, ['p0', 'p1']).sections.sections[1].pageNumbering).toEqual({ start: 10, format: 'decimal' })
    // Numbering-only changes never drop carrier paragraphs or body content.
    expect((xml.match(/<w:p[ >]/g) || []).length).toBe(2)
    expect(xml).toContain('One')
  })

  it('moves carriers with raw numbering bytes and keeps unmanaged sources intact', () => {
    const bytes = fixture()
    const before = input(bytes, ['p0', 'p1'])
    const moved = structuredClone(before.sections)
    moved.sections[0] = { ...moved.sections[0], anchor: 1 }
    const result = compileStructuralSectionChange(bytes, before,
      prepareStructuralSectionChange(before, { blockIds: ['p0', 'p1'], sections: moved }))
    const xml = readZipParts(result.bytes).find(part => part.name === 'word/document.xml')!.data.toString()
    expect(xml).toContain('<w:pgNumType w:start="2" w:fmt="upperRoman" w:chapStyle="1"/>')
    // Opaque unsupported source: retargeting numbering fails closed, source untouched.
    const opaque = fixture('<w:pgNumType w:fmt="cardinalText" w:chapStyle="2"/>')
    const opaqueBefore = input(opaque, ['p0', 'p1'])
    expect(opaqueBefore.sections.sections[1].pageNumberingOpaque).toBe(true)
    const forged = structuredClone(opaqueBefore.sections)
    forged.sections[1] = { ...forged.sections[1], pageNumbering: { start: 4 } }
    expect(() => compileStructuralSectionChange(opaque, opaqueBefore,
      prepareStructuralSectionChange(opaqueBefore, { blockIds: ['p0', 'p1'], sections: forged }))).toThrow(/Unsupported/)
    expect(input(opaque, ['p0', 'p1']).sections.sections[1].pageNumbering).toBeUndefined()
  })

  it('keeps chapter composites preserved under managed edits and rejects cleared markers in proofs', () => {
    const bytes = fixture()
    const before = input(bytes, ['p0', 'p1'])
    expect(before.sections.sections[1].pageNumberingOpaque).toBe(true)
    // Managed start edit over a chapter composite: unknown attributes stay
    // byte-exact and the marker survives re-import (proof passes).
    const edited = structuredClone(before.sections)
    edited.sections[1] = { ...edited.sections[1], pageNumbering: { start: 6 } }
    const result = compileStructuralSectionChange(bytes, before,
      prepareStructuralSectionChange(before, { blockIds: ['p0', 'p1'], sections: edited }))
    const xml = readZipParts(result.bytes).find(part => part.name === 'word/document.xml')!.data.toString()
    expect(xml).toContain('w:chapStyle="1"')
    expect(xml).toContain('w:start="6"')
    const reimported = input(result.bytes, ['p0', 'p1']).sections.sections[1]
    expect(reimported.pageNumbering).toEqual({ start: 6 })
    expect(reimported.pageNumberingOpaque).toBe(true)
    // Clearing the marker from the acknowledged snapshot mismatches imported
    // source truth and is refused before any byte ships.
    const cleared = structuredClone(before.sections)
    cleared.sections[0] = { ...cleared.sections[0], breakType: 'continuous' }
    delete (cleared.sections[1] as unknown as Record<string, unknown>).pageNumberingOpaque
    expect(() => compileStructuralSectionChange(bytes, before,
      prepareStructuralSectionChange(before, { blockIds: ['p0', 'p1'], sections: cleared }))).toThrow(/opacity/)
  })

  it('preserves opaque sources byte-identically through unrelated section line changes', () => {
    const bytes = fixture('<w:pgNumType w:fmt="cardinalText" w:chapStyle="2"/>')
    const before = input(bytes, ['p0', 'p1'])
    const changed = structuredClone(before.sections)
    changed.sections[0] = { ...changed.sections[0], breakType: 'continuous' }
    const result = compileStructuralSectionChange(bytes, before,
      prepareStructuralSectionChange(before, { blockIds: ['p0', 'p1'], sections: changed }))
    const xml = readZipParts(result.bytes).find(part => part.name === 'word/document.xml')!.data.toString()
    expect(xml).toContain('<w:pgNumType w:fmt="cardinalText" w:chapStyle="2"/>')
    expect(xml).toContain('<w:type w:val="continuous"/>')
    const after = input(result.bytes, ['p0', 'p1']).sections.sections[1]
    expect(after.pageNumbering).toBeUndefined()
    expect(after.pageNumberingOpaque).toBe(true)
  })

  it('plans verify declared numbering metadata before acknowledgement with full hashes', () => {
    const bytes = fixture()
    const baseline: Record<string, unknown> = { type: 'doc',
      attrs: { wordSections: input(bytes, ['p0', 'p1']).sections },
      content: ['p0', 'p1'].map((blockId, index) => ({ type: 'paragraph', attrs: { blockId },
        content: [{ type: 'text', text: ['One', 'Two'][index] }] })) }
    const sections = structuredClone((baseline.attrs as any).wordSections) as WordSections
    sections.sections[1] = { ...sections.sections[1], pageNumbering: { start: 1, format: 'lowerLetter' } }
    const plan = prepareCanonicalStructuralSectionChange({ bytes, baseline, intents: { sections },
      expectedPackageHash: canonicalStructuralPackageHash(bytes), expectedModelHash: canonicalStructuralModelHash(baseline) })
    const target = (plan.model.attrs as any).wordSections.sections[1]
    expect(target.pageNumbering).toEqual({ start: 1, format: 'lowerLetter' })
    expect(plan.proof.targetModelHash).toBe(canonicalStructuralModelHash(plan.model))
    expect(plan.proof.modifiedParts).toEqual(['word/document.xml'])
    const xml = readZipParts(plan.bytes).find(part => part.name === 'word/document.xml')!.data.toString()
    expect(xml).toContain('w:start="1"')
    expect(xml).toContain('w:fmt="lowerLetter"')
    expect(xml).toContain('w:chapStyle="1"')
    // The acknowledged model re-imports with exactly the declared metadata.
    const reimported = input(plan.bytes, ['p0', 'p1']).sections.sections[1]
    expect(normalizePageNumbering(reimported.pageNumbering)).toEqual(normalizePageNumbering(target.pageNumbering))
  })
})
