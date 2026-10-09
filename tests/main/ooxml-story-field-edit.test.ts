import { createHash } from 'crypto'
import { describe, expect, it } from 'vitest'
import { writeZipParts, readZipParts, type OoxmlZipPart } from '../../src/main/ooxml-zip'
import {
  authorStoryField, readStoryFieldCatalog, refreshStoryFieldCache, replaceStoryOrdinaryText
} from '../../src/main/ooxml/story-field-edit'
import { isBlankWordStoryModel, wordStoryTarget, isWordStories, type WordStory } from '../../src/shared/word-stories'
import { storyPublicationSectionMetadata } from '../../src/main/ooxml/story-publication'
import { isWordSections } from '../../src/shared/ooxml-sections'
import { applyCanonicalSections } from '../../src/main/ooxml/section-authoring'
import { exportCanonicalDocx } from '../../src/main/ooxml/canonical-export'

const PORTRAIT = { version: 1 as const, width: 12240, height: 15840, top: 1440, right: 1440, bottom: 1440, left: 1440, header: 720, footer: 720 }

const W = 'http://schemas.openxmlformats.org/wordprocessingml/2006/main'
const R = 'http://schemas.openxmlformats.org/officeDocument/2006/relationships'
const RELS = 'http://schemas.openxmlformats.org/package/2006/relationships'
const sha = (data: Buffer | string) => 'sha256:' + createHash('sha256').update(data).digest('hex')

const HEADER =
  `<w:hdr xmlns:w="${W}">` +
  `<w:p><w:r><w:t>Page </w:t></w:r>` +
  `<w:r><w:fldChar w:fldCharType="begin"/></w:r>` +
  `<w:r><w:instrText xml:space="preserve"> PAGE </w:instrText></w:r>` +
  `<w:r><w:fldChar w:fldCharType="separate"/></w:r>` +
  `<w:r><w:t>1</w:t></w:r>` +
  `<w:r><w:fldChar w:fldCharType="end"/></w:r>` +
  `<w:r><w:t> of 12</w:t></w:r></w:p>` +
  `<w:p><w:fldSimple w:instr=" DOCPROPERTY Title "><w:r><w:t>Doc Title</w:t></w:r></w:fldSimple></w:p>` +
  `<w:p><w:r><w:t>Plain</w:t></w:r></w:p>` +
  `</w:hdr>`

function fixture() {
  const parts: OoxmlZipPart[] = [
    { name: 'word/document.xml', data: Buffer.from(`<w:document xmlns:w="${W}" xmlns:r="${R}"><w:body><w:p><w:r><w:t>Body</w:t></w:r></w:p><w:sectPr><w:headerReference w:type="default" r:id="h1"/></w:sectPr></w:body></w:document>`) },
    { name: 'word/_rels/document.xml.rels', data: Buffer.from(`<Relationships xmlns="${RELS}"><Relationship Id="h1" Type="${R}/header" Target="header1.xml"/></Relationships>`) },
    { name: 'word/header1.xml', data: Buffer.from(HEADER) }
  ]
  return parts
}
const story: WordStory = {
  kind: 'header', variant: 'default', relationshipId: 'h1', partName: 'word/header1.xml', checksum: sha(HEADER), model: null
}
const headerXml = (parts: OoxmlZipPart[]) => parts.find(part => part.name === 'word/header1.xml')!.data.toString()

describe('source-bound story field edits', () => {
  it('imports complex and unknown story fields verbatim with deterministic anchors', () => {
    const catalog = readStoryFieldCatalog(fixture(), story)
    expect(catalog.fields).toHaveLength(2)
    const [page, property] = catalog.fields
    expect(page).toMatchObject({ kind: 'page', form: 'complex', instruction: 'PAGE', cached: '1', readOnly: false })
    expect(page.anchor.blockId).toBe('story-block-1')
    expect(property).toMatchObject({ kind: 'unknown', form: 'simple', instruction: ' DOCPROPERTY Title ', cached: 'Doc Title', readOnly: true })
    expect(property.anchor.blockId).toBe('story-block-2')
  })

  it('authors a complex NUMPAGES field into a plain story paragraph and keeps it editable', () => {
    const parts = fixture()
    const result = authorStoryField(parts, story, 'story-block-3', 'numPages', 'complex')
    const xml = headerXml(parts)
    expect(xml).toContain('NUMPAGES')
    expect(xml).toContain('fldCharType="separate"')
    expect(result.fields.fields).toHaveLength(3)
    const added = result.fields.fields.find(field => field.id === result.fieldId)!
    expect(added).toMatchObject({ kind: 'numPages', form: 'complex', cached: '1', readOnly: false })
    expect(added.anchor.blockId).toBe('story-block-3')
    // The refreshed cache round-trips without touching the instruction.
    const refreshed = refreshStoryFieldCache(parts, story, result.fieldId, '12')
    expect(refreshed.fields.fields.find(field => field.id === result.fieldId)!.cached).toBe('12')
    expect(headerXml(parts)).toContain(' NUMPAGES ')
    expect(refreshed.checksum).toBe(sha(headerXml(parts)))
  })

  it('refreshes complex PAGE caches explicitly and refuses unknown/locked instructions', () => {
    const parts = fixture()
    const catalog = readStoryFieldCatalog(parts, story)
    const page = catalog.fields[0]
    const result = refreshStoryFieldCache(parts, story, page.id, '7')
    expect(result.fields.fields[0]).toMatchObject({ instruction: 'PAGE', cached: '7' })
    expect(headerXml(parts)).toContain('<w:t xml:space="preserve">7</w:t>')
    expect(() => refreshStoryFieldCache(parts, story, catalog.fields[1].id, 'Forged')).toThrow(/read-only/)
    expect(() => refreshStoryFieldCache(parts, story, 'field-99', 'x')).toThrow(/not found/)
  })

  it('edits ordinary text around fields while preserving instructions and caches byte-exactly', () => {
    const parts = fixture()
    // Block 1 text: "Page " (0..5) + "1" cache (5..6) + " of 12" (6..12).
    const result = replaceStoryOrdinaryText(parts, story, 'story-block-1', [
      { start: 0, end: 5, text: 'Seite ' },
      { start: 10, end: 12, text: '13' }
    ])
    const xml = headerXml(parts)
    expect(xml).toContain('<w:t xml:space="preserve">Seite </w:t>')
    expect(xml).toContain(' of 13')
    expect(xml).toContain(' PAGE ')
    expect(result.fields.fields[0]).toMatchObject({ instruction: 'PAGE', cached: '1' })
    expect(result.fields.fields[1]).toMatchObject({ instruction: ' DOCPROPERTY Title ', cached: 'Doc Title' })
    // Insertions at ordinary boundaries work; insertions into field regions refuse.
    const again = replaceStoryOrdinaryText(parts, story, 'story-block-1', [{ start: 0, end: 0, text: '* ' }])
    expect(headerXml(parts)).toContain('<w:t xml:space="preserve">* Seite </w:t>')
    expect(again.fields.fields).toHaveLength(2)
  })

  it('refuses text edits intersecting field instruction or cache regions', () => {
    const parts = fixture()
    // Cache of the PAGE field occupies offsets 5..6; the instruction runs sit before it.
    expect(() => replaceStoryOrdinaryText(parts, story, 'story-block-1', [{ start: 4, end: 6, text: 'x' }])).toThrow(/preserved/)
    expect(() => replaceStoryOrdinaryText(parts, story, 'story-block-1', [{ start: 5, end: 5, text: 'x' }])).toThrow(/preserved/)
    // The unknown simple field's display text is protected as well.
    expect(() => replaceStoryOrdinaryText(parts, story, 'story-block-2', [{ start: 0, end: 3, text: 'x' }])).toThrow(/preserved/)
    expect(headerXml(parts)).toBe(HEADER)
    expect(() => replaceStoryOrdinaryText(parts, story, 'story-block-1', [{ start: 0, end: 99, text: 'x' }])).toThrow(/range/)
  })

  it('refuses unbound, mismatched and external story bindings without mutating parts', () => {
    const parts = fixture()
    const before = headerXml(parts)
    expect(() => readStoryFieldCatalog(parts, { ...story, relationshipId: 'nope' })).toThrow(/missing/)
    expect(() => readStoryFieldCatalog(parts, { ...story, partName: 'word/header9.xml' })).toThrow(/relationship/)
    expect(() => readStoryFieldCatalog(parts, { ...story, kind: 'footer' })).toThrow(/mismatch/)
    expect(() => readStoryFieldCatalog(parts, { kind: 'header', variant: 'default', model: null })).toThrow(/captured/)
    const external = fixture()
    external[1].data = Buffer.from(`<Relationships xmlns="${RELS}"><Relationship Id="h1" Type="${R}/header" Target="https://example.com/h.xml" TargetMode="External"/></Relationships>`)
    expect(() => readStoryFieldCatalog(external, { ...story, partName: 'word/https:/example.com/h.xml' })).toThrow()
    expect(headerXml(parts)).toBe(before)
  })
})

describe('blank story models and slot targets', () => {
  it('treats empty documents and single empty paragraphs as explicit blank suppression', () => {
    expect(isBlankWordStoryModel(null)).toBe(false)
    expect(isBlankWordStoryModel({ type: 'doc', content: [] })).toBe(true)
    expect(isBlankWordStoryModel({ type: 'doc', content: [{ type: 'paragraph', attrs: { blockId: 'a' } }] })).toBe(true)
    expect(isBlankWordStoryModel({ type: 'doc', content: [{ type: 'paragraph', content: [{ type: 'text', text: '' }] }] })).toBe(true)
    expect(isBlankWordStoryModel({ type: 'doc', content: [{ type: 'paragraph', content: [{ type: 'text', text: 'x' }] }] })).toBe(false)
    expect(isBlankWordStoryModel({ type: 'doc', content: [{ type: 'paragraph', attrs: { textAlign: 'center' } }] })).toBe(false)
    expect(isBlankWordStoryModel({ type: 'doc', content: [{ type: 'paragraph' }, { type: 'paragraph' }] })).toBe(false)
  })

  it('maps stories to section slot targets and validates blank models in the catalog', () => {
    expect(wordStoryTarget(story)).toBe('word/header1.xml')
    expect(wordStoryTarget({ kind: 'footer', variant: 'first', model: null })).toBe('model:footer:first')
    expect(isWordStories({ version: 1, stories: [{ kind: 'footer', variant: 'default',
      model: { type: 'doc', content: [{ type: 'paragraph', attrs: { blockId: 'blank-1' } }] } }] })).toBe(true)
  })

  it('packages survive an unchanged zip round-trip through the story field module', () => {
    const parts = fixture()
    const bytes = writeZipParts(parts)
    const reopened = readZipParts(bytes)
    expect(readStoryFieldCatalog(reopened, story).fields).toHaveLength(2)
    expect(headerXml(reopened)).toBe(HEADER)
  })
})

describe('story publication canonical metadata', () => {
  it('materializes explicit slots and title-page activation so wordSections never goes stale', () => {
    const sections = { version: 1 as const, sections: [
      { version: 1 as const, layout: PORTRAIT, anchor: -1 }
    ] }
    expect(storyPublicationSectionMetadata(null, [{ kind: 'header', variant: 'first', partName: 'word/lexicon-header-first-1.xml' }])).toBeNull()
    expect(storyPublicationSectionMetadata(sections, [])).toBe(sections)
    const updated = storyPublicationSectionMetadata(sections, [
      { kind: 'header', variant: 'first', partName: 'word/lexicon-header-first-1.xml' },
      { kind: 'footer', variant: 'default', partName: 'word/lexicon-footer-default-2.xml' }
    ])!
    expect(updated.sections[0].titlePage).toBe(true)
    expect(updated.sections[0].stories).toEqual([
      { kind: 'header', variant: 'first', target: 'word/lexicon-header-first-1.xml' },
      { kind: 'footer', variant: 'default', target: 'word/lexicon-footer-default-2.xml' }
    ])
    // A republished slot replaces the stale target rather than duplicating it.
    const republished = storyPublicationSectionMetadata(updated, [
      { kind: 'footer', variant: 'default', partName: 'word/lexicon-footer-default-3.xml' }
    ])!
    expect(republished.sections[0].stories).toHaveLength(2)
    expect(republished.sections[0].stories!.find(slot => slot.kind === 'footer')!.target).toBe('word/lexicon-footer-default-3.xml')
    expect(isWordSections(republished)).toBe(true)
  })

  it('keeps first variants dormant unless the section catalog activates the title page', async () => {
    const storyModel = (variant: string) => ({ kind: 'header', variant,
      model: { type: 'doc', content: [{ type: 'paragraph', attrs: { blockId: `h-${variant}` }, content: [{ type: 'text', text: variant }] }] } })
    const base = { type: 'doc', content: [{ type: 'paragraph', attrs: { blockId: 'body-a' }, content: [{ type: 'text', text: 'Body' }] }] }
    const documentXml = (bytes: Buffer) => readZipParts(bytes).find(part => part.name === 'word/document.xml')!.data.toString()
    const stories = { version: 1, stories: [storyModel('default'), storyModel('first')] }
    const baseBytes = await exportCanonicalDocx({ ...base, attrs: { wordStories: stories } })
    // Dormant: the first reference is retained while the default stays active;
    // the Packer-inferred title page is overridden by the requested catalog.
    const dormant: Record<string, unknown> = { ...base, attrs: { wordStories: stories,
      wordSections: { version: 1, sections: [{ version: 1, layout: PORTRAIT, anchor: -1, titlePage: false,
        stories: [
          { kind: 'header', variant: 'default', target: 'model:header:default' },
          { kind: 'header', variant: 'first', target: 'model:header:first' }
        ] }] } } }
    const dormantXml = documentXml(applyCanonicalSections(baseBytes, dormant))
    expect(dormantXml).toContain('<w:titlePg w:val="0"/>')
    expect(dormantXml).not.toContain('<w:titlePg/>')
    expect(dormantXml).toContain('<w:headerReference w:type="first"')
    expect(dormantXml).toContain('<w:headerReference w:type="default"')
    // Active: the explicit flag produces the active title page.
    const active: Record<string, unknown> = structuredClone(dormant)
    ;(active.attrs as any).wordSections.sections[0].titlePage = true
    expect(documentXml(applyCanonicalSections(baseBytes, active))).toContain('<w:titlePg/>')
    // Active with no first story: the first page renders blank, never inferred.
    const blank: Record<string, unknown> = { ...base, attrs: { wordStories: { version: 1, stories: [storyModel('default')] },
      wordSections: { version: 1, sections: [{ version: 1, layout: PORTRAIT, anchor: -1, titlePage: true,
        stories: [{ kind: 'header', variant: 'default', target: 'model:header:default' }] }] } } }
    const blankBytes = await exportCanonicalDocx({ ...base, attrs: { wordStories: { version: 1, stories: [storyModel('default')] } } })
    const blankXml = documentXml(applyCanonicalSections(blankBytes, blank))
    expect(blankXml).toContain('<w:titlePg/>')
    expect(blankXml).not.toContain('w:type="first"')
  })
})
