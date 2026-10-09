import { createHash } from 'crypto'
import { describe, expect, it } from 'vitest'
import { readZipParts, writeZipParts } from '../../src/main/ooxml-zip'
import { importSections } from '../../src/main/ooxml/sections'
import { children, name, parseXml } from '../../src/main/ooxml/xml'
import {
  canonicalStructuralModelHash, canonicalStructuralPackageHash, prepareCanonicalStructuralSectionChange,
  type CanonicalStructuralArgs, type CanonicalStructuralIntents
} from '../../src/main/ooxml/canonical-structural-preparation'
import type { WordSections } from '../../src/shared/ooxml-sections'

const W = 'http://schemas.openxmlformats.org/wordprocessingml/2006/main'
const STRICT_W = 'http://purl.oclc.org/ooxml/wordprocessingml/main'
const R = 'http://schemas.openxmlformats.org/officeDocument/2006/relationships'
const RELS = 'http://schemas.openxmlformats.org/package/2006/relationships'
const TYPES = 'http://schemas.openxmlformats.org/package/2006/content-types'
const sha = (data: Buffer | string) => 'sha256:' + createHash('sha256').update(data).digest('hex')

const PORTRAIT = { version: 1 as const, width: 12240, height: 15840, top: 1440, right: 1440, bottom: 1440, left: 1440, header: 720, footer: 720, gutter: 0 }
const LANDSCAPE = { ...PORTRAIT, width: 15840, height: 12240 }
const HEADER_XML = `<w:hdr xmlns:w="${W}"><w:p><w:r><w:t>Running</w:t></w:r></w:p></w:hdr>`

const sectPr = (layout: typeof PORTRAIT, extra = '', p = 'w') =>
  `<${p}:sectPr><${p}:pgSz ${p}:w="${layout.width}" ${p}:h="${layout.height}"${layout.width > layout.height ? ` ${p}:orient="landscape"` : ''}/>` +
  `<${p}:pgMar ${p}:top="1440" ${p}:right="1440" ${p}:bottom="1440" ${p}:left="1440" ${p}:header="720" ${p}:footer="720" ${p}:gutter="0"/>${extra}<${p}:docGrid ${p}:linePitch="360"/></${p}:sectPr>`

function fixture(options: { strict?: boolean; emptyCarrier?: boolean } = {}) {
  const ns = options.strict ? STRICT_W : W
  const p = options.strict ? 'q' : 'w'
  const carrierSectPr = sectPr(LANDSCAPE, `<${p}:type ${p}:val="continuous"/>`, p)
  const carrier = options.emptyCarrier
    ? `<${p}:p><${p}:pPr>${carrierSectPr}</${p}:pPr></${p}:p>`
    : `<${p}:p><${p}:pPr>${carrierSectPr}</${p}:pPr><${p}:r><${p}:t>End one</${p}:t></${p}:r></${p}:p>`
  const document = `<${p}:document xmlns:${p}="${ns}" xmlns:r="${options.strict ? 'http://purl.oclc.org/ooxml/officeDocument/relationships' : R}"><${p}:body>${carrier}` +
    `<${p}:p><${p}:r><${p}:t>Middle</${p}:t></${p}:r></${p}:p><${p}:p><${p}:r><${p}:t>Last</${p}:t></${p}:r></${p}:p>` +
    `${sectPr(PORTRAIT, `<${p}:headerReference ${p}:type="default" r:id="h1"/>`, p)}</${p}:body></${p}:document>`
  const relNs = options.strict ? 'http://purl.oclc.org/ooxml/officeDocument/relationships' : R
  return writeZipParts([
    { name: 'word/document.xml', data: Buffer.from(document) },
    { name: 'word/_rels/document.xml.rels', data: Buffer.from(
      `<Relationships xmlns="${RELS}"><Relationship Id="h1" Type="${relNs}/header" Target="header1.xml"/></Relationships>`) },
    { name: 'word/header1.xml', data: Buffer.from(HEADER_XML) },
    { name: '[Content_Types].xml', data: Buffer.from(
      `<Types xmlns="${TYPES}"><Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/></Types>`) }
  ])
}

function bodyOf(bytes: Buffer) {
  const part = readZipParts(bytes).find(item => item.name === 'word/document.xml')!
  const xml = part.data.toString()
  const document = parseXml(xml).children.find(node => name(node) === 'w:document')!
  return { body: children(document).find(node => name(node) === 'w:body')!, xml, parts: readZipParts(bytes) }
}
const partText = (bytes: Buffer, partName: string) =>
  readZipParts(bytes).find(part => part.name === partName)?.data.toString()
const sectionCount = (bytes: Buffer) => {
  const { body, xml, parts } = bodyOf(bytes)
  return importSections({ body, xml, parts }).sections!.sections.length
}

/** Trusted baseline canonical model: real imported sections + bound story metadata. */
function baselineModel(bytes: Buffer, blockIds: string[]): Record<string, unknown> {
  const { body, xml, parts } = bodyOf(bytes)
  const sections = importSections({ body, xml, parts }).sections!
  return {
    type: 'doc',
    attrs: {
      wordSections: sections,
      wordStories: { version: 1, stories: [{ kind: 'header', variant: 'default', relationshipId: 'h1',
        partName: 'word/header1.xml', checksum: sha(HEADER_XML),
        model: { type: 'doc', content: [{ type: 'paragraph', attrs: { blockId: 'hdr-a' },
          content: [{ type: 'text', text: 'Running' }] }] } }] }
    },
    content: blockIds.map((blockId, index) => ({ type: 'paragraph', attrs: { blockId },
      content: [{ type: 'text', text: ['End one', 'Middle', 'Last'][index] }] }))
  }
}
const draft = (kind: 'header' | 'footer', variant: 'default' | 'first' | 'even', text: string) => ({
  kind, variant, model: { type: 'doc', content: text ?
    [{ type: 'paragraph', attrs: { blockId: `draft-${variant}` }, content: [{ type: 'text', text }] }] :
    [{ type: 'paragraph', attrs: { blockId: `draft-${variant}` } }] }
})
function planArgs(bytes: Buffer, baseline: Record<string, unknown>, intents: CanonicalStructuralIntents): CanonicalStructuralArgs {
  return { bytes, baseline, intents,
    expectedPackageHash: canonicalStructuralPackageHash(bytes), expectedModelHash: canonicalStructuralModelHash(baseline) }
}

describe('canonical structural section + story preparation plans', () => {
  it('prepares rich footer properties and typed fields before review without blank suppression', () => {
    const bytes = fixture(), baseline = baselineModel(bytes, ['b0', 'b1', 'b2'])
    const plan = prepareCanonicalStructuralSectionChange(planArgs(bytes, baseline, {
      newStories: [{
        draftId: 'rich-footer', story: {
          kind: 'footer', variant: 'default', model: { type: 'doc', content: [{
            type: 'paragraph', attrs: { blockId: 'rich-p', textAlign: 'center' },
            content: [
              { type: 'text', text: 'Page ', marks: [{ type: 'textStyle', attrs: { color: '#AABBCC', fontFamily: 'Arial' } }] },
              { type: 'wordField', attrs: { kind: 'page', cached: '1', form: 'complex' } }
            ]
          }] }
        }, placements: [{ section: 1, kind: 'footer', variant: 'default' }]
      }]
    }))
    expect(plan.published[0].blank).toBe(false)
    const xml = partText(plan.bytes, plan.published[0].partName)!
    expect(xml).toContain('w:val="center"')
    expect(xml).toContain('w:val="AABBCC"')
    expect(xml).toContain('PAGE')
    expect(xml).toContain('fldChar')
    expect(partText(bytes, 'word/header1.xml')).toBe(HEADER_XML)
  })
  it('publishes a new story into a multi-section package with cloned parts and full proof', () => {
    const bytes = fixture(), baseline = baselineModel(bytes, ['b0', 'b1', 'b2'])
    const sourceCopy = Buffer.from(bytes), baselineCopy = structuredClone(baseline)
    const intents: CanonicalStructuralIntents = { newStories: [
      { draftId: 'draft-foot', story: draft('footer', 'default', 'Footer text') as any,
        placements: [{ section: 1, kind: 'footer', variant: 'default' }] }
    ] }
    const plan = prepareCanonicalStructuralSectionChange(planArgs(bytes, baseline, intents))
    // Inputs untouched: immutable bytes and the accepted baseline model.
    expect(bytes.equals(sourceCopy)).toBe(true)
    expect(baseline).toEqual(baselineCopy)
    // New collision-checked part, relationship and content type in the candidate.
    const [publication] = plan.published
    expect(publication.partName).toBe('word/lexicon-footer-default-1.xml')
    expect(partText(plan.bytes, publication.partName)).toContain('Footer text')
    expect(partText(plan.bytes, 'word/_rels/document.xml.rels')).toContain(`Id="${publication.relationshipId}"`)
    expect(partText(plan.bytes, '[Content_Types].xml')).toContain(`/word/${publication.partName.slice(5)}`)
    // The final section references the new part; the captured header is retained.
    const xml = bodyOf(plan.bytes).xml
    expect(xml).toContain(`<w:footerReference w:type="default" r:id="${publication.relationshipId}"/>`)
    expect(xml).toContain('<w:headerReference w:type="default" r:id="h1"/>')
    expect((xml.match(/<w:docGrid w:linePitch="360"\/>/g) || []).length).toBe(2)
    // The returned target model describes the actual result with stable identities.
    const stories = (plan.model.attrs as any).wordStories.stories
    expect(stories).toHaveLength(2)
    expect(stories[1]).toMatchObject({ kind: 'footer', variant: 'default',
      relationshipId: publication.relationshipId, partName: publication.partName })
    expect((plan.model.content as any[]).map(node => node.attrs.blockId)).toEqual(['b0', 'b1', 'b2'])
    expect(plan.proof.targetModelHash).toBe(canonicalStructuralModelHash(plan.model))
    expect(plan.proof.candidatePackageHash).toBe(canonicalStructuralPackageHash(plan.bytes))
    expect(plan.proof.untouchedParts).toContain('word/header1.xml')
    expect(plan.proof.modifiedParts.sort()).toEqual(['[Content_Types].xml', 'word/_rels/document.xml.rels', 'word/document.xml'])
    expect(plan.proof.publishedParts).toEqual([publication.partName])
    // Deterministic replay of the same acknowledged request.
    const replay = prepareCanonicalStructuralSectionChange(planArgs(bytes, baseline, intents))
    expect(replay.bytes.equals(plan.bytes)).toBe(true)
  })

  it('suppresses inheritance on a split section via an explicit blank story draft', () => {
    const bytes = fixture(), baseline = baselineModel(bytes, ['b0', 'b1', 'b2'])
    const baseSections = structuredClone((baseline.attrs as any).wordSections) as WordSections
    const target: WordSections = { version: 1, sections: [
      baseSections.sections[0],
      { version: 1, breakType: 'nextPage', layout: PORTRAIT, anchor: 1 },
      { ...baseSections.sections[1], anchor: -1 }
    ] }
    const plan = prepareCanonicalStructuralSectionChange(planArgs(bytes, baseline, {
      sections: target,
      newStories: [{ draftId: 'draft-blank', story: draft('header', 'default', '') as any,
        placements: [{ section: 1, kind: 'header', variant: 'default' }] }]
    }))
    expect(sectionCount(plan.bytes)).toBe(3)
    const blank = plan.published[0]
    expect(blank.blank).toBe(true)
    const blankXml = partText(plan.bytes, blank.partName)!
    expect(blankXml).toContain('<w:hdr')
    expect(blankXml).not.toMatch(/<w:t[^>]*>[^<]+/)
    // Section 1 explicitly references the blank part (suppression), not the running header.
    const { body, xml, parts } = bodyOf(plan.bytes)
    const imported = importSections({ body, xml, parts }).sections!
    expect(imported.sections[1].stories).toEqual([{ kind: 'header', variant: 'default', target: blank.partName }])
    expect(imported.sections[2].stories).toEqual([{ kind: 'header', variant: 'default', target: 'word/header1.xml' }])
    expect(partText(plan.bytes, 'word/header1.xml')).toBe(HEADER_XML)
    expect(plan.proof.untouchedParts).toContain('word/header1.xml')
  })

  it('activates evenAndOddHeaders only as an explicit request and describes it in the target model', () => {
    const bytes = fixture(), baseline = baselineModel(bytes, ['b0', 'b1', 'b2'])
    // Even variant placed without activation: no settings flag appears.
    const dormant = prepareCanonicalStructuralSectionChange(planArgs(bytes, baseline, { newStories: [
      { draftId: 'draft-even', story: draft('footer', 'even', 'Even pages') as any,
        placements: [{ section: 1, kind: 'footer', variant: 'even' }] }
    ] }))
    expect(dormant.proof.evenAndOddHeaders).toBe(false)
    expect((dormant.model.attrs as any).wordStories.evenAndOddHeaders).toBeUndefined()
    expect(partText(dormant.bytes, 'word/settings.xml')).toBeUndefined()
    // Explicit request: relationship-bound settings part and flag in the model.
    const active = prepareCanonicalStructuralSectionChange(planArgs(bytes, baseline, {
      activateEvenStories: true,
      newStories: [{ draftId: 'draft-even', story: draft('footer', 'even', 'Even pages') as any,
        placements: [{ section: 1, kind: 'footer', variant: 'even' }] }]
    }))
    expect(active.proof.evenAndOddHeaders).toBe(true)
    expect((active.model.attrs as any).wordStories.evenAndOddHeaders).toBe(true)
    const settingsPart = readZipParts(active.bytes).find(part => /settings.*\.xml$/.test(part.name))!
    expect(settingsPart.data.toString()).toContain('evenAndOddHeaders')
    expect(active.proof.modifiedParts).toContain('[Content_Types].xml')
    // The settings part is newly allocated (collision-checked), never a rewrite.
    expect(active.proof.publishedParts.some(part => part.includes('settings'))).toBe(true)
    // Rejecting a non-true activation value keeps the flag request explicit.
    expect(() => prepareCanonicalStructuralSectionChange(planArgs(bytes, baseline, { activateEvenStories: false as any })))
      .toThrow(/explicit/)
  })

  it('keeps first-variant drafts dormant without titlePage and activates only on request', () => {
    const bytes = fixture(), baseline = baselineModel(bytes, ['b0', 'b1', 'b2'])
    const plan = prepareCanonicalStructuralSectionChange(planArgs(bytes, baseline, { newStories: [
      { draftId: 'draft-first', story: draft('header', 'first', 'First page') as any,
        placements: [{ section: 1, kind: 'header', variant: 'first' }] }
    ] }))
    const xml = bodyOf(plan.bytes).xml
    expect(xml).toContain(`<w:headerReference w:type="first" r:id="${plan.published[0].relationshipId}"/>`)
    expect(xml).not.toContain('<w:titlePg/>')
    expect(xml).not.toContain('w:titlePg')
    // Requesting activation through the section catalog turns it on.
    const sections = structuredClone((baseline.attrs as any).wordSections) as WordSections
    sections.sections[1] = { ...sections.sections[1], titlePage: true }
    const activePlan = prepareCanonicalStructuralSectionChange(planArgs(bytes, baseline, {
      sections,
      newStories: [{ draftId: 'draft-first', story: draft('header', 'first', 'First page') as any,
        placements: [{ section: 1, kind: 'header', variant: 'first' }] }]
    }))
    expect(bodyOf(activePlan.bytes).xml).toContain('<w:titlePg/>')
    expect((activePlan.model.attrs as any).wordSections.sections[1].titlePage).toBe(true)
  })

  it('drops sanctioned empty carriers from the target model with identities preserved', () => {
    const bytes = fixture({ emptyCarrier: true }), baseline = baselineModel(bytes, ['b0', 'b1', 'b2'])
    const sections = structuredClone((baseline.attrs as any).wordSections) as WordSections
    const target: WordSections = { version: 1, sections: [{ ...sections.sections[1], anchor: -1 }] }
    const plan = prepareCanonicalStructuralSectionChange(planArgs(bytes, baseline, {
      sections: target, dropCarrierBlockIds: ['b0'] }))
    expect((plan.model.content as any[]).map(node => node.attrs.blockId)).toEqual(['b1', 'b2'])
    expect(plan.preparation.removedCarrierBlockIds).toEqual(['b0'])
    expect(sectionCount(plan.bytes)).toBe(1)
    expect((bodyOf(plan.bytes).xml.match(/<w:p[ >]/g) || []).length).toBe(2)
  })

  it('refuses stale package/model hashes and foreign parts without touching the source', () => {
    const bytes = fixture(), baseline = baselineModel(bytes, ['b0', 'b1', 'b2'])
    const args = planArgs(bytes, baseline, {})
    expect(() => prepareCanonicalStructuralSectionChange({ ...args, expectedPackageHash: 'sha256:' + '0'.repeat(64) }))
      .toThrow(/accepted package/)
    expect(() => prepareCanonicalStructuralSectionChange({ ...args, expectedModelHash: 'sha256:' + '0'.repeat(64) }))
      .toThrow(/accepted model/)
    const truncated = { ...baseline, content: (baseline.content as unknown[]).slice(1) } as Record<string, unknown>
    expect(() => prepareCanonicalStructuralSectionChange({ ...args, baseline: truncated,
      expectedModelHash: canonicalStructuralModelHash(truncated) })).toThrow(/body order|identities/)
    // An empty intent plan is an exact package no-op.
    const idle = prepareCanonicalStructuralSectionChange(args)
    expect(idle.bytes.equals(bytes)).toBe(true)
    expect(idle.proof.modifiedParts).toEqual([])
    expect(idle.proof.targetModelHash).toBe(canonicalStructuralModelHash(idle.model))
  })

  it('publishes into prefixed Strict packages with unknown XML retained', () => {
    const bytes = fixture({ strict: true }), baseline = baselineModel(bytes, ['s0', 's1', 's2'])
    const plan = prepareCanonicalStructuralSectionChange(planArgs(bytes, baseline, { newStories: [
      { draftId: 'draft-foot', story: draft('footer', 'default', 'Strict footer') as any,
        placements: [{ section: 1, kind: 'footer', variant: 'default' }] }
    ] }))
    const xml = bodyOf(plan.bytes).xml
    expect(xml).toContain(`<w:footerReference w:type="default" r:id="${plan.published[0].relationshipId}"/>`)
    expect(xml).toContain('http://purl.oclc.org/ooxml/officeDocument/relationships')
    expect(partText(plan.bytes, plan.published[0].partName)).toContain('Strict footer')
    expect((xml.match(/<q:docGrid q:linePitch="360"\/>/g) || []).length).toBe(2)
    expect(plan.proof.untouchedParts).toContain('word/header1.xml')
  })
})
