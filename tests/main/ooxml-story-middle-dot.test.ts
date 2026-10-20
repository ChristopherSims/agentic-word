import { createHash } from 'crypto'
import { describe, expect, it } from 'vitest'
import type { OoxmlZipPart } from '../../src/main/ooxml-zip'
import { readZipParts, writeZipParts } from '../../src/main/ooxml-zip'
import {
  assertRichStoryReimportEquality, authorRichWordStoryPart, importRichWordStoryPart,
  proveRichWordStoryPart, richStoryModelProjection, wordStoryRichContext
} from '../../src/main/ooxml/story-rich-authoring'
import { applyRichWordStoryEdit, prepareRichWordStoryEdit } from '../../src/main/ooxml/story-rich-edit'
import { renderSourceOwnedStoryPreview } from '../../src/main/ooxml/story-preview'
import { prepareRichStoryMutation } from '../../src/main/ooxml/rich-story-integration'
import { importWordFidelity, exportWordFidelity } from '../../src/main/word-fidelity'
import type { WordStory } from '../../src/shared/word-stories'

const W = 'http://schemas.openxmlformats.org/wordprocessingml/2006/main'
const W_STRICT = 'http://purl.oclc.org/ooxml/wordprocessingml/main'
const R = 'http://schemas.openxmlformats.org/officeDocument/2006/relationships'
const RELS = 'http://schemas.openxmlformats.org/package/2006/relationships'
const CT = 'http://schemas.openxmlformats.org/package/2006/content-types'
const sha = (data: Buffer | string) => 'sha256:' + createHash('sha256').update(data).digest('hex')
const projection = richStoryModelProjection

// A captured default header whose first paragraph carries a middleDot leader
// stop beside a dot stop, one modeled tab character, and a literal U+00B7 in
// the second paragraph's ordinary text (never confused with a leader).
const capturedHeader = (ns: string) =>
  `<w:hdr xmlns:w="${ns}"><w:p><w:pPr><w:tabs>` +
  '<w:tab w:val="left" w:pos="1440" w:leader="middleDot"/>' +
  '<w:tab w:val="right" w:pos="4680" w:leader="dot"/>' +
  '</w:tabs></w:pPr><w:r><w:t>Left</w:t><w:tab/><w:t>Right</w:t></w:r></w:p>' +
  '<w:p><w:r><w:t>Literal · dot</w:t></w:r></w:p></w:hdr>'
const capturedFooter = (ns: string) =>
  `<w:ftr xmlns:w="${ns}"><w:p><w:pPr><w:tabs>` +
  '<w:tab w:val="right" w:pos="9360" w:leader="middleDot"/>' +
  '</w:tabs></w:pPr><w:r><w:t>Page</w:t><w:tab/><w:t>1</w:t></w:r></w:p></w:ftr>'

function fixture(ns = W): OoxmlZipPart[] {
  return [
    { name: 'word/document.xml', data: Buffer.from(`<w:document xmlns:w="${ns}" xmlns:r="${R}">` +
      '<w:body><w:p><w:r><w:t>Body</w:t></w:r></w:p>' +
      '<w:sectPr><w:headerReference w:type="default" r:id="h1"/><w:footerReference w:type="default" r:id="f1"/></w:sectPr>' +
      '</w:body></w:document>') },
    { name: 'word/_rels/document.xml.rels', data: Buffer.from(`<Relationships xmlns="${RELS}">` +
      `<Relationship Id="rIdS" Type="${R}/styles" Target="styles.xml"/>` +
      `<Relationship Id="rIdN" Type="${R}/numbering" Target="numbering.xml"/>` +
      `<Relationship Id="h1" Type="${R}/header" Target="header1.xml"/>` +
      `<Relationship Id="f1" Type="${R}/footer" Target="footer1.xml"/>` +
      '</Relationships>') },
    { name: '[Content_Types].xml', data: Buffer.from(`<Types xmlns="${CT}">` +
      '<Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/>' +
      '<Override PartName="/word/styles.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.styles+xml"/>' +
      '<Override PartName="/word/numbering.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.numbering+xml"/>' +
      '<Override PartName="/word/header1.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.header+xml"/>' +
      '<Override PartName="/word/footer1.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.footer+xml"/>' +
      '</Types>') },
    { name: 'word/styles.xml', data: Buffer.from(`<w:styles xmlns:w="${ns}">` +
      '<w:style w:type="paragraph" w:styleId="Heading1"><w:name w:val="heading 1"/></w:style>' +
      '</w:styles>') },
    { name: 'word/numbering.xml', data: Buffer.from(`<w:numbering xmlns:w="${ns}">` +
      '<w:abstractNum w:abstractNumId="0"><w:lvl w:ilvl="0"><w:start w:val="1"/>' +
      '<w:numFmt w:val="decimal"/><w:lvlText w:val="%1."/></w:lvl></w:abstractNum>' +
      '<w:num w:numId="1"><w:abstractNumId w:val="0"/></w:num></w:numbering>') },
    { name: 'word/header1.xml', data: Buffer.from(capturedHeader(ns)) },
    { name: 'word/footer1.xml', data: Buffer.from(capturedFooter(ns)) },
    // Unrelated captured content that must survive every edit byte-for-byte.
    { name: 'customXml/item1.xml', data: Buffer.from('<payload xmlns="urn:example">keep me</payload>') }
  ]
}

const story = (model: unknown, kind: 'header' | 'footer' = 'header',
  variant: 'default' | 'first' | 'even' = 'default'): WordStory =>
  ({ kind, variant, model: model as Record<string, unknown> })

const boundHeader = (parts: OoxmlZipPart[], ns = W): WordStory =>
  ({ kind: 'header', variant: 'default', relationshipId: 'h1', partName: 'word/header1.xml',
    checksum: sha(capturedHeader(ns)), model: null })

const MIDDLE_DOT_MODEL = {
  type: 'doc',
  content: [
    { type: 'paragraph', attrs: { blockId: 'p-1', wordParagraphFormat: { version: 1, tabs: [
      { position: 1440, alignment: 'left', leader: 'middleDot' },
      { position: 4680, alignment: 'right', leader: 'dot' }
    ] } }, content: [{ type: 'text', text: 'Left\tRight' }] },
    { type: 'paragraph', attrs: { blockId: 'p-2' }, content: [{ type: 'text', text: 'Literal · dot' }] }
  ]
}

describe('middleDot story tab leaders: source-backed import', () => {
  it('imports captured header and footer middleDot stops as paragraph metadata, never as text', () => {
    const parts = fixture()
    const ctx = wordStoryRichContext(parts, W)
    const headerModel = importRichWordStoryPart(Buffer.from(capturedHeader(W)), null, ctx) as {
      content: Array<{ attrs?: Record<string, unknown>; content?: Array<{ text?: string }> }> }
    expect(headerModel.content[0].attrs?.wordParagraphFormat).toEqual({ version: 1, tabs: [
      { position: 1440, alignment: 'left', leader: 'middleDot' },
      { position: 4680, alignment: 'right', leader: 'dot' }
    ] })
    // The modeled tab character stays a tab; no leader glyph is materialized.
    expect(headerModel.content[0].content?.map(node => node.text).join('')).toBe('Left\tRight')
    // The literal U+00B7 in the second paragraph stays ordinary text.
    expect(headerModel.content[1].content?.[0].text).toBe('Literal · dot')
    const footerModel = importRichWordStoryPart(Buffer.from(capturedFooter(W)), null, ctx) as {
      content: Array<{ attrs?: Record<string, unknown> }> }
    expect(footerModel.content[0].attrs?.wordParagraphFormat).toEqual({ version: 1, tabs: [
      { position: 9360, alignment: 'right', leader: 'middleDot' }
    ] })
    // The proof exposes the middleDot stop and the tab character count.
    const proof = proveRichWordStoryPart(Buffer.from(capturedHeader(W)), 'header', ['b1', 'b2'], null)
    expect(proof.tabs).toEqual([
      [{ position: 1440, alignment: 'left', leader: 'middleDot' }, { position: 4680, alignment: 'right', leader: 'dot' }],
      null
    ])
    expect(proof.tabCharacters).toEqual([1, 0])
    expect(proof.text).not.toContain('\t')
  })

  it('imports middleDot stops under the Strict (purl.oclc.org) namespace', () => {
    const parts = fixture(W_STRICT)
    const ctx = wordStoryRichContext(parts, W_STRICT)
    const model = importRichWordStoryPart(Buffer.from(capturedHeader(W_STRICT)), null, ctx) as {
      content: Array<{ attrs?: Record<string, unknown> }> }
    expect(model.content[0].attrs?.wordParagraphFormat).toEqual({ version: 1, tabs: [
      { position: 1440, alignment: 'left', leader: 'middleDot' },
      { position: 4680, alignment: 'right', leader: 'dot' }
    ] })
  })

  it('keeps refusing unknown/heavy/wave leaders without a silent downgrade', () => {
    const parts = fixture()
    const ctx = wordStoryRichContext(parts, W)
    for (const leader of ['heavy', 'wave', 'thick', 'unknownKind']) {
      const forged = capturedHeader(W).replace('w:leader="middleDot"', `w:leader="${leader}"`)
      expect(() => importRichWordStoryPart(Buffer.from(forged), null, ctx)).toThrow(/Unsupported Word story tab stops/)
    }
    // Malformed stop attributes (a missing position) still refuse.
    expect(() => importRichWordStoryPart(Buffer.from(
      `<w:hdr xmlns:w="${W}"><w:p><w:pPr><w:tabs><w:tab w:val="left" w:leader="middleDot"/></w:tabs></w:pPr>` +
      '<w:r><w:t>x</w:t></w:r></w:p></w:hdr>'), null, ctx)).toThrow(/Unsupported Word story tab stops/)
    // A non-numeric stop position is malformed and refuses the same way.
    expect(() => importRichWordStoryPart(Buffer.from(
      capturedHeader(W).replace('w:pos="1440"', 'w:pos="soon"')), null, ctx))
      .toThrow(/Unsupported Word story tab stops/)
  })
})

describe('middleDot story tab leaders: native authoring and proof', () => {
  it('authors middleDot stops and tab characters natively, proves them and reimports the exact model', () => {
    const parts = fixture()
    const ctx = wordStoryRichContext(parts, W)
    const authored = authorRichWordStoryPart(parts, story(MIDDLE_DOT_MODEL), ctx)
    const xml = authored.bytes.toString('utf8')
    // w:leader="middleDot" stays paragraph metadata; U+00B7 is never inserted
    // for the leader, and modeled tab characters stay w:tab elements.
    expect(xml).toContain('<w:tab w:pos="1440" w:val="left" w:leader="middleDot"/>')
    expect(xml).toContain('<w:t>Left</w:t><w:tab/><w:t>Right</w:t>')
    expect(xml).not.toContain('·</w:t><w:tab')
    expect(authored.proof.tabs).toEqual([
      [{ position: 1440, alignment: 'left', leader: 'middleDot' }, { position: 4680, alignment: 'right', leader: 'dot' }],
      null
    ])
    expect(authored.proof.tabCharacters).toEqual([1, 0])
    expect(projection(importRichWordStoryPart(authored.bytes, null, ctx))).toEqual(projection(MIDDLE_DOT_MODEL))
  })

  it('authors middleDot stops under the Strict namespace and in footers', () => {
    const strictParts = fixture(W_STRICT)
    const strict = authorRichWordStoryPart(strictParts, story(MIDDLE_DOT_MODEL), wordStoryRichContext(strictParts, W_STRICT))
    expect(strict.bytes.toString('utf8')).toContain(
      `<w:hdr xmlns:w="${W_STRICT}"><w:p><w:pPr><w:tabs><w:tab w:pos="1440" w:val="left" w:leader="middleDot"/>`)
    const footerParts = fixture()
    const footer = authorRichWordStoryPart(footerParts, story(MIDDLE_DOT_MODEL, 'footer'), wordStoryRichContext(footerParts, W))
    expect(footer.bytes.toString('utf8')).toContain('<w:ftr')
    expect(footer.bytes.toString('utf8')).toContain('w:leader="middleDot"')
  })

  it('refuses a forged native model whose declared leader is unmodeled', () => {
    const parts = fixture()
    const ctx = wordStoryRichContext(parts, W)
    const forged = structuredClone(MIDDLE_DOT_MODEL)
    ;(forged.content[0]!.attrs!.wordParagraphFormat!.tabs![0]! as { leader: string }).leader = 'heavy'
    expect(() => authorRichWordStoryPart(parts, story(forged), ctx)).toThrow(/Invalid Word paragraph formatting/)
    // Bytes that drift from the candidate model fail the reimport correspondence.
    const authoredParts = fixture()
    const authored = authorRichWordStoryPart(authoredParts, story(MIDDLE_DOT_MODEL), wordStoryRichContext(authoredParts, W))
    const tampered = Buffer.from(authored.bytes.toString('utf8').replace('w:leader="middleDot"', 'w:leader="dot"'))
    expect(() => assertRichStoryReimportEquality(MIDDLE_DOT_MODEL as unknown as Record<string, unknown>,
      importRichWordStoryPart(tampered, null, wordStoryRichContext(fixture(), W)))).toThrow()
  })
})

describe('middleDot story tab leaders: captured-story edits and leader transitions', () => {
  it('keeps middleDot metadata through text and mark edits; only the story part changes', () => {
    const parts = fixture()
    const before = new Map(parts.map(part => [part.name, Buffer.from(part.data)]))
    const ctx = wordStoryRichContext(parts, W)
    const preparation = prepareRichWordStoryEdit(parts, boundHeader(parts), ctx)
    // Prepare is read-only and imports the middleDot stops.
    expect((preparation.model as { content: Array<{ attrs?: Record<string, unknown> }> })
      .content[0].attrs?.wordParagraphFormat).toEqual({ version: 1, tabs: [
        { position: 1440, alignment: 'left', leader: 'middleDot' },
        { position: 4680, alignment: 'right', leader: 'dot' }
      ] })
    expect(parts.find(part => part.name === 'word/header1.xml')!.data.toString('utf8')).toBe(capturedHeader(W))
    const edited = structuredClone(preparation.model) as {
      content: Array<{ content?: Array<{ text?: string; marks?: unknown[] }> }> }
    // Marks change; the modeled tab character and middleDot stop stay.
    edited.content[0].content![0].marks = [{ type: 'bold' }]
    const applied = applyRichWordStoryEdit(parts, boundHeader(parts), edited, ctx)
    const xml = applied.bytes.toString('utf8')
    expect(xml).toContain('w:leader="middleDot"')
    expect(xml).toContain('<w:b/>')
    expect(xml).toContain('<w:t>Left</w:t><w:tab/><w:t>Right</w:t>')
    expect(applied.previousChecksum).toBe(sha(capturedHeader(W)))
    expect(applied.checksum).toBe(sha(applied.bytes))
    for (const [partName, data] of before) {
      if (partName === 'word/header1.xml') continue
      expect(parts.find(part => part.name === partName)!.data.equals(data)).toBe(true)
    }
    expect(projection(importRichWordStoryPart(applied.bytes, null, ctx))).toEqual(projection(edited))
  })

  it('transitions dot/hyphen/underscore/none leaders to and from middleDot in place', () => {
    const parts = fixture()
    const ctx = wordStoryRichContext(parts, W)
    let handle = boundHeader(parts)
    const model = prepareRichWordStoryEdit(parts, handle, ctx).model as {
      content: Array<{ attrs: { wordParagraphFormat: { version: 1; tabs: Array<{ position: number; alignment: string; leader?: string }> } } }>
    }
    for (const leader of ['hyphen', 'underscore', 'none', 'middleDot', 'dot', 'middleDot'] as const) {
      const next = structuredClone(model)
      next.content[0].attrs.wordParagraphFormat.tabs[0].leader = leader
      const applied = applyRichWordStoryEdit(parts, handle, next, ctx)
      expect(applied.bytes.toString('utf8')).toContain(`<w:tab w:pos="1440" w:val="left" w:leader="${leader}"/>`)
      expect(applied.proof.tabs[0]).toEqual([
        { position: 1440, alignment: 'left', leader }, { position: 4680, alignment: 'right', leader: 'dot' }
      ])
      handle = { ...handle, checksum: applied.checksum }
    }
    // Dropping the leader attribute entirely also round-trips.
    const bare = structuredClone(model)
    delete bare.content[0].attrs.wordParagraphFormat.tabs[0].leader
    const applied = applyRichWordStoryEdit(parts, handle, bare, ctx)
    expect(applied.bytes.toString('utf8')).toContain('<w:tab w:pos="1440" w:val="left"/>')
    expect(applied.bytes.toString('utf8')).not.toContain('w:leader="middleDot"')
    expect(applied.proof.tabs[0]).toEqual([
      { position: 1440, alignment: 'left' }, { position: 4680, alignment: 'right', leader: 'dot' }
    ])
  })
})

describe('middleDot story tab leaders: publication, recapture and no-op archives', () => {
  const integrationSource = () => writeZipParts([
    { name: '[Content_Types].xml', data: Buffer.from(`<Types xmlns="${CT}">` +
      '<Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/>' +
      '<Override PartName="/word/styles.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.styles+xml"/></Types>') },
    { name: 'word/_rels/document.xml.rels', data: Buffer.from(`<Relationships xmlns="${RELS}">` +
      `<Relationship Id="s1" Type="${R}/styles" Target="styles.xml"/></Relationships>`) },
    { name: 'word/styles.xml', data: Buffer.from(`<w:styles xmlns:w="${W}">` +
      '<w:style w:type="paragraph" w:styleId="Heading1"><w:name w:val="Heading 1"/></w:style></w:styles>') },
    { name: 'word/document.xml', data: Buffer.from(`<w:document xmlns:w="${W}" xmlns:r="${R}">` +
      '<w:body><w:p><w:r><w:t>Original body</w:t></w:r></w:p>' +
      '<w:sectPr><w:pgSz w:w="12240" w:h="15840"/><w:pgMar w:top="1440" w:right="1440" w:bottom="1440" w:left="1440"' +
      ' w:header="720" w:footer="720"/></w:sectPr></w:body></w:document>') }
  ])

  it('publishes, reopens and updates middleDot stops through the reviewed mutation flow', () => {
    const bytes = integrationSource()
    const baseline = importWordFidelity(bytes)
    const created = prepareRichStoryMutation({ bytes, baseline, draftId: 'middle-dot',
      operation: { op: 'create', kind: 'header', variant: 'default', model: MIDDLE_DOT_MODEL } })
    const part = readZipParts(created.bytes).find(item => /^word\/lexicon-header-default-\d+\.xml$/.test(item.name))!
    expect(part.data.toString('utf8')).toContain('<w:tab w:pos="1440" w:val="left" w:leader="middleDot"/>')
    const reopened = (importWordFidelity(created.bytes).attrs as Record<string, unknown>).wordStories
    expect(JSON.stringify(reopened)).toContain('"leader":"middleDot"')
    const updated = prepareRichStoryMutation({ bytes: created.bytes, baseline: created.model, draftId: 'unused',
      operation: { op: 'update', kind: 'header', variant: 'default', model: MIDDLE_DOT_MODEL } })
    const before = readZipParts(created.bytes), after = readZipParts(updated.bytes)
    // Unrelated package parts (body, relationships) stay byte-identical.
    expect(after.find(item => item.name === 'word/document.xml')!.data)
      .toEqual(before.find(item => item.name === 'word/document.xml')!.data)
    expect(after.find(item => item.name === 'word/_rels/document.xml.rels')!.data)
      .toEqual(before.find(item => item.name === 'word/_rels/document.xml.rels')!.data)
    // Cross-story handles: a second story gets its own part; duplicates refuse.
    const footer = prepareRichStoryMutation({ bytes: created.bytes, baseline: created.model, draftId: 'middle-dot-footer',
      operation: { op: 'create', kind: 'footer', variant: 'default', model: MIDDLE_DOT_MODEL } })
    const footerPart = readZipParts(footer.bytes).find(item => /^word\/lexicon-footer-default-\d+\.xml$/.test(item.name))!
    expect(footerPart.data.toString('utf8')).toContain('w:leader="middleDot"')
    expect(() => prepareRichStoryMutation({ bytes: created.bytes, baseline: created.model, draftId: 'duplicate',
      operation: { op: 'create', kind: 'header', variant: 'default', model: MIDDLE_DOT_MODEL } })).toThrow(/already exists/)
  })

  it('publishes middleDot stops in default/first/even headers and footers and returns the exact archive unchanged', () => {
    const bytes = integrationSource()
    const baseline = importWordFidelity(bytes) as { attrs: Record<string, unknown> }
    const next = structuredClone(baseline)
    next.attrs.wordStories = { version: 1, stories: (
      [['header', 'default'], ['header', 'first'], ['header', 'even'],
        ['footer', 'default'], ['footer', 'first'], ['footer', 'even']] as const
    ).map(([kind, variant]) => ({ kind, variant, model: MIDDLE_DOT_MODEL })) }
    const output = exportWordFidelity(bytes, baseline, next)
    const parts = readZipParts(output)
    const storyParts = parts.filter(item => /^word\/lexicon-(header|footer)-(default|first|even)-\d+\.xml$/.test(item.name))
    expect(storyParts).toHaveLength(6)
    for (const part of storyParts) {
      expect(part.data.toString('utf8')).toContain('w:leader="middleDot"')
    }
    const reopened = importWordFidelity(output) as { attrs: Record<string, unknown> }
    const stories = JSON.stringify(reopened.attrs.wordStories)
    expect((stories.match(/"leader":"middleDot"/g) || []).length).toBe(6)
    // Recapture is stable: an unchanged export returns the exact same archive.
    const noop = exportWordFidelity(output, reopened, structuredClone(reopened))
    expect(Buffer.compare(noop, output)).toBe(0)
  })
})

describe('middleDot story tab leaders: source-owned rich preview', () => {
  // The main-side boundary refusal is removed; the shared story tab layout
  // (src/shared/word-story-tab-layout.ts, owned by the shared worker) must
  // also admit middleDot before these render assertions can pass.
  const previewParts = (): OoxmlZipPart[] => [
    { name: '[Content_Types].xml', data: Buffer.from(`<Types xmlns="${CT}"/>`) },
    { name: 'word/document.xml', data: Buffer.from(`<w:document xmlns:w="${W}"><w:body/></w:document>`) },
    { name: 'word/_rels/document.xml.rels', data: Buffer.from(`<Relationships xmlns="${RELS}">` +
      `<Relationship Id="s" Type="${R}/styles" Target="styles.xml"/></Relationships>`) },
    { name: 'word/styles.xml', data: Buffer.from(`<w:styles xmlns:w="${W}">` +
      '<w:docDefaults><w:rPrDefault><w:rPr><w:rFonts w:ascii="Calibri"/><w:sz w:val="22"/></w:rPr></w:rPrDefault></w:docDefaults>' +
      '</w:styles>') }
  ]
  const previewStories = (leader: string) => ({ version: 1, stories: [{ kind: 'header', variant: 'default',
    model: { type: 'doc', content: [
      { type: 'paragraph', attrs: { wordParagraphFormat: { version: 1, tabs: [
        { position: 2880, alignment: 'right', leader }
      ] } }, content: [{ type: 'text', text: 'Left\tRight' }] }
    ] } }] })

  it('resolves source-backed middleDot leaders in the rich preview without text injection', () => {
    const before = previewStories('middleDot')
    const snapshot = JSON.stringify(before)
    const html = renderSourceOwnedStoryPreview(previewParts(), before, 'a'.repeat(64)).html[0]
    expect(html).toContain('data-word-tab-leader="middleDot"')
    // The leader renders as a clipped U+00B7 glyph run in the preview only;
    // the source-owned model is never mutated to carry the glyph as text.
    expect(html).toMatch(/data-word-tab-leader="middleDot"[^>]*>·+<\/span>/)
    expect(html).toContain('Left')
    expect(html).toContain('Right')
    expect(JSON.stringify(before)).toBe(snapshot)
  })

  it('still refuses unknown/heavy/wave leaders in the preview with no silent downgrade', () => {
    for (const leader of ['heavy', 'wave']) {
      expect(() => renderSourceOwnedStoryPreview(previewParts(), previewStories(leader), 'a'.repeat(64)))
        .toThrow(/Unsupported Word story tab leader/)
    }
  })
})
