import { describe, expect, it } from 'vitest'
import { readZipParts, writeZipParts } from '../../src/main/ooxml-zip'
import { importWordFidelity, exportWordFidelity, type WordDerivedPublication } from '../../src/main/word-fidelity'
import { isWordDerivedPublication } from '../../src/main/ooxml/derived-publication'
import { canonicalModelJSON, canonicalModelHTML } from '../../src/main/canonical-model'
import { exportCanonicalDocx } from '../../src/main/ooxml/canonical-export'
import type { ModelNode } from '../../src/main/ooxml/complex-tables'
import { materializeLogicalSource } from '../../src/main/ooxml/prepared-mutation-pipeline'

const W = 'http://schemas.openxmlformats.org/wordprocessingml/2006/main'
const RELS = 'http://schemas.openxmlformats.org/officeDocument/2006/relationships'
const WP = 'http://schemas.openxmlformats.org/drawingml/2006/wordprocessingDrawing'
const A = 'http://schemas.openxmlformats.org/drawingml/2006/main'
const PIC = 'http://schemas.openxmlformats.org/drawingml/2006/picture'
const PNG = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.from('advanced-png')])
const PNG2 = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.from('advanced-png-2')])
const PNG_SRC = `data:image/png;base64,${PNG.toString('base64')}`

interface Part { name: string; data: Buffer }
function buildPackage(body: string, options: { rels?: string; types?: string; extras?: Part[] } = {}): Buffer {
  const parts: Part[] = [
    { name: 'word/document.xml', data: Buffer.from(
      `<w:document xmlns:w="${W}" xmlns:r="${RELS}"><w:body>${body}<w:sectPr><w:pgSz w:w="12240"/></w:sectPr></w:body></w:document>`) },
    { name: 'word/_rels/document.xml.rels', data: Buffer.from(
      `<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">${options.rels ?? ''}</Relationships>`) },
    { name: '[Content_Types].xml', data: Buffer.from(
      '<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">' +
      '<Default Extension="xml" ContentType="application/xml"/><Default Extension="png" ContentType="image/png"/>' +
      (options.types ?? '') + '</Types>') },
    ...(options.extras ?? [])
  ]
  return writeZipParts(parts)
}
const part = (bytes: Buffer, name: string) => readZipParts(bytes).find(item => item.name === name)!.data
const clone = <T>(value: T): T => structuredClone(value)
const deepFreeze = (value: any): any => {
  if (value && typeof value === 'object') {
    Object.values(value).forEach(deepFreeze)
    Object.freeze(value)
  }
  return value
}

const textRun = (value: string, rPr = '') =>
  `<w:r>${rPr}<w:t xml:space="preserve">${value}</w:t></w:r>`
const inlineRun = (id: string, alt: string, cx = 1905000, cy = 952500) =>
  '<w:r><w:drawing>' +
  `<wp:inline xmlns:wp="${WP}">` +
  `<wp:extent cx="${cx}" cy="${cy}"/>` +
  `<wp:docPr id="1" name="Picture" descr="${alt}"/>` +
  `<a:graphic xmlns:a="${A}"><a:graphicData uri="${PIC}">` +
  `<pic:pic xmlns:pic="${PIC}">` +
  '<pic:nvPicPr><pic:cNvPr id="0" name="image.png"/><pic:cNvPicPr/></pic:nvPicPr>' +
  `<pic:blipFill><a:blip xmlns:r="${RELS}" r:embed="${id}"/><a:stretch><a:fillRect/></a:stretch></pic:blipFill>` +
  `<pic:spPr><a:xfrm><a:off x="0" y="0"/><a:ext cx="${cx}" cy="${cy}"/></a:xfrm>` +
  '<a:prstGeom prst="rect"><a:avLst/></a:prstGeom></pic:spPr></pic:pic>' +
  '</a:graphicData></a:graphic></wp:inline></w:drawing></w:r>'
const anchorRun = (id: string, opts: { wrap?: string; behindDoc?: string; posH?: string; posV?: string; alt?: string } = {}) =>
  '<w:r><w:drawing>' +
  `<wp:anchor xmlns:wp="${WP}" behindDoc="${opts.behindDoc ?? '0'}">` +
  '<wp:simplePos x="0" y="0"/>' +
  `<wp:positionH relativeFrom="page">${opts.posH ?? '<wp:posOffset>9525</wp:posOffset>'}</wp:positionH>` +
  `<wp:positionV relativeFrom="margin">${opts.posV ?? '<wp:align>top</wp:align>'}</wp:positionV>` +
  '<wp:extent cx="1905000" cy="952500"/>' +
  (opts.wrap ?? '<wp:wrapSquare wrapText="bothSides"/>') +
  `<wp:docPr id="2" name="Anchored"${opts.alt ? ` descr="${opts.alt}"` : ''}/>` +
  `<a:graphic xmlns:a="${A}"><a:graphicData uri="${PIC}">` +
  `<pic:pic xmlns:pic="${PIC}">` +
  '<pic:nvPicPr><pic:cNvPr id="0" name="image.png"/><pic:cNvPicPr/></pic:nvPicPr>' +
  `<pic:blipFill><a:blip xmlns:r="${RELS}" r:embed="${id}"/><a:stretch><a:fillRect/></a:stretch></pic:blipFill>` +
  '<pic:spPr><a:xfrm><a:off x="0" y="0"/><a:ext cx="1905000" cy="952500"/></a:xfrm>' +
  '<a:prstGeom prst="rect"><a:avLst/></a:prstGeom></pic:spPr></pic:pic>' +
  '</a:graphicData></a:graphic></wp:anchor></w:drawing></w:r>'

const IMAGE_RELS =
  `<Relationship Id="rId10" Type="${RELS}/image" Target="media/image1.png"/>` +
  `<Relationship Id="rId11" Type="${RELS}/image" Target="media/image2.png"/>`
const MEDIA: Part[] = [
  { name: 'word/media/image1.png', data: PNG },
  { name: 'word/media/image2.png', data: PNG2 }
]

/** Mixed paragraph: text + inline drawing + text + anchored drawing + text. */
const MIXED_BODY = '<w:p><w:r><w:t>Intro</w:t></w:r></w:p>' +
  `<w:p>${textRun('before ')}${inlineRun('rId10', 'First')}${textRun(' mid ')}${anchorRun('rId11')}${textRun(' after')}</w:p>`
const mixedPackage = () => buildPackage(MIXED_BODY, { rels: IMAGE_RELS, extras: MEDIA })

const mixedBlock = (model: any): ModelNode =>
  model.content.find((node: any) => node.attrs?.wordImageRuns != null)
const textAt = (block: ModelNode, text: string): ModelNode =>
  (block.content || []).find(child => child.type === 'text' && child.text === text)!

describe('fidelity integration: mixed-image paragraphs', () => {
  it('imports one physical mixed paragraph as ONE source-bound model block', () => {
    const model = importWordFidelity(mixedPackage()) as any
    const block = mixedBlock(model)
    expect(block.type).toBe('paragraph')
    expect(block.content!.map((child: ModelNode) => child.type))
      .toEqual(['text', 'inlineImage', 'text', 'anchoredImage', 'text'])
    expect((block.content![0].marks as any[]).some(mark => mark.type === 'wordRun')).toBe(true)
    // The renderer projection must not leak bindings (model-only attrs).
    const html = canonicalModelHTML(model)
    expect(html).not.toContain('wordImageRun')
    expect(html).not.toContain('wordAnchorRun')
    // No-op round-trip is byte-identical.
    const bytes = mixedPackage()
    expect(exportWordFidelity(bytes, model, model)).toEqual(bytes)
  })

  it('types around a drawing across saves and restarts without reimport (exact model identity)', () => {
    const bytes = mixedPackage()
    const baseline = importWordFidelity(bytes) as any
    // Save 1: plain text edit inside a canonical run.
    const model1 = clone(baseline)
    textAt(mixedBlock(model1), 'before ').text = 'before! '
    let derived: WordDerivedPublication | undefined
    const save1 = exportWordFidelity(bytes, baseline, model1, { captureDerived: value => { derived = value } })
    expect(part(save1, 'word/document.xml').toString()).toContain('>before! <')
    expect(derived?.mixedParagraphs).toBeDefined()
    const blockId = String(mixedBlock(model1).attrs?.blockId)
    expect(derived!.mixedParagraphs![blockId].segments.map(segment => segment.canonical))
      .toEqual([0, 1, 2, 3, 4])
    // Save 2 (restart): SAME accepted model identity (no reimport), derived
    // sidecar rebinds. Insert unmarked text after the anchored drawing.
    const model2 = clone(model1)
    mixedBlock(model2).content!.push({ type: 'text', text: ' tail', marks: [{ type: 'bold' }] } as ModelNode)
    textAt(mixedBlock(model2), ' mid ').text = ' between '
    let derived2: WordDerivedPublication | undefined
    const save2 = exportWordFidelity(save1, model1, model2,
      { priorDerived: derived, captureDerived: value => { derived2 = value } })
    const xml2 = part(save2, 'word/document.xml').toString()
    expect(xml2).toContain(' between ')
    expect(xml2).toContain(' tail<')
    expect(xml2).toContain('r:embed="rId10"')
    expect(xml2).toContain('r:embed="rId11"')
    expect(derived2!.mixedParagraphs![blockId].segments.some(segment => segment.canonical === null)).toBe(true)
    // Save 3 (another restart): edit the inserted text (still unmarked) and a
    // canonical run; the derived segment map keeps aligning.
    const model3 = clone(model2)
    const inserted = mixedBlock(model3).content!.find(child => child.type === 'text' && child.text === ' tail')!
    inserted.text = ' longer tail'
    textAt(mixedBlock(model3), ' after').text = ' after.'
    const save3 = exportWordFidelity(save2, model2, model3, { priorDerived: derived2 })
    const xml3 = part(save3, 'word/document.xml').toString()
    expect(xml3).toContain(' longer tail<')
    expect(xml3).toContain(' after.')
    expect(xml3).toContain('between')
    // The published output imports cleanly and shows the same text.
    const reimported = importWordFidelity(save3) as any
    expect(mixedBlock(reimported).content!.map((child: ModelNode) => child.text ?? child.type).join('|'))
      .toBe('before! |inlineImage| between |anchoredImage| after.| longer tail')
  })

  it('splits partial-run formatting consecutively across a restart', () => {
    const bytes = mixedPackage()
    const baseline = importWordFidelity(bytes) as any
    const splitRun = (block: ModelNode, text: string, first: string, second: string) => {
      const target = textAt(block, text)
      const marks = (target.marks || []) as Array<{ type: string }>
      const provenance = marks.filter(mark => mark.type === 'wordRun')
      const index = block.content!.indexOf(target)
      block.content!.splice(index, 1,
        { type: 'text', text: first, marks: [...provenance] } as ModelNode,
        { type: 'text', text: second, marks: [...provenance, { type: 'bold' }] } as ModelNode)
    }
    const model1 = clone(baseline)
    splitRun(mixedBlock(model1), 'before ', 'bef', 'ore ')
    let derived: WordDerivedPublication | undefined
    const save1 = exportWordFidelity(bytes, baseline, model1, { captureDerived: value => { derived = value } })
    expect(part(save1, 'word/document.xml').toString()).toContain('<w:b/>')
    // Restart: split ANOTHER run of the same paragraph using only the derived map.
    const model2 = clone(model1)
    splitRun(mixedBlock(model2), ' mid ', 'm', 'id ')
    const save2 = exportWordFidelity(save1, model1, model2, { priorDerived: derived })
    const xml2 = part(save2, 'word/document.xml').toString()
    expect(xml2.match(/<w:b\/>/g)!.length).toBe(2)
    expect(xml2).toContain('>bef<')
    expect(xml2).toContain('>id <')
  })

  it('edits inline and anchored drawings in one paragraph across restarts', () => {
    const bytes = mixedPackage()
    const baseline = importWordFidelity(bytes) as any
    const model1 = clone(baseline)
    const inline = mixedBlock(model1).content!.find(child => child.type === 'inlineImage')!
    inline.attrs = { ...inline.attrs, width: 400, height: 200, alt: 'Resized' }
    const anchored = mixedBlock(model1).content!.find(child => child.type === 'anchoredImage')!
    anchored.attrs = { ...anchored.attrs, wrap: 'none', behindDoc: true }
    let derived: WordDerivedPublication | undefined
    const save1 = exportWordFidelity(bytes, baseline, model1, { captureDerived: value => { derived = value } })
    const xml1 = part(save1, 'word/document.xml').toString()
    expect(xml1).toContain('descr="Resized"')
    expect(xml1).toContain('<wp:wrapNone/>')
    expect(xml1).toContain('behindDoc="1"')
    // Restart with the SAME model identity: anchored placement edit again.
    const model2 = clone(model1)
    const anchored2 = mixedBlock(model2).content!.find(child => child.type === 'anchoredImage')!
    anchored2.attrs = { ...anchored2.attrs, positionH: { align: 'right' } }
    const save2 = exportWordFidelity(save1, model1, model2, { priorDerived: derived })
    const xml2 = part(save2, 'word/document.xml').toString()
    expect(xml2).toContain('<wp:align>right</wp:align>')
    expect(xml2).toContain('descr="Resized"')
  })

  it('treats frozen baseline, model and derived inputs as read-only', () => {
    const bytes = mixedPackage()
    const baseline = importWordFidelity(bytes) as any
    const model1 = clone(baseline)
    textAt(mixedBlock(model1), 'before ').text = 'frozen? '
    let derived: WordDerivedPublication | undefined
    const save1 = exportWordFidelity(bytes, deepFreeze(baseline), deepFreeze(model1),
      { captureDerived: value => { derived = value } })
    const model2 = clone(model1)
    textAt(mixedBlock(model2), ' mid ').text = ' again '
    const save2 = exportWordFidelity(save1, deepFreeze(model1), deepFreeze(model2),
      { priorDerived: deepFreeze(derived) })
    expect(part(save2, 'word/document.xml').toString()).toContain(' again ')
  })

  it('refuses malformed, foreign or drifted derived publications', () => {
    const bytes = mixedPackage()
    const baseline = importWordFidelity(bytes) as any
    const model1 = clone(baseline)
    textAt(mixedBlock(model1), 'before ').text = 'first '
    let derived: WordDerivedPublication | undefined
    const save1 = exportWordFidelity(bytes, baseline, model1, { captureDerived: value => { derived = value } })
    const model2 = clone(model1)
    textAt(mixedBlock(model2), ' mid ').text = ' twice '
    const attempt = (prior: unknown) =>
      exportWordFidelity(save1, model1, model2, { priorDerived: prior as WordDerivedPublication })
    expect(isWordDerivedPublication(derived)).toBe(true)
    expect(() => attempt({ bogus: true })).toThrow(/Invalid derived Word publication/)
    expect(() => attempt({ mixedParagraphs: 'nope' })).toThrow(/Invalid derived Word publication/)
    // Foreign blockId: not the baseline's mixed paragraph.
    const foreign = clone(derived!)
    foreign.mixedParagraphs = { 'ffffffff-0000-4000-8000-000000000000': Object.values(foreign.mixedParagraphs!)[0] }
    expect(() => attempt(foreign)).toThrow(/do not match the authored baseline/)
    // Drifted source hash.
    const drifted = clone(derived!)
    const entry = Object.values(drifted.mixedParagraphs!)[0]
    entry.sourceHash = entry.sourceHash.replace(/[0-9a-f]{4}$/, '0000')
    expect(() => attempt(drifted)).toThrow(/does not match source bytes/)
    // Tampered segment checksum.
    const tampered = clone(derived!)
    Object.values(tampered.mixedParagraphs!)[0].segments[0].checksum = 'sha256:' + '0'.repeat(64)
    expect(() => attempt(tampered)).toThrow(/does not match source bytes/)
    // Tampered segment text.
    const tamperedText = clone(derived!)
    Object.values(tamperedText.mixedParagraphs!)[0].segments[0].text = 'forged'
    expect(() => attempt(tamperedText)).toThrow(/does not match source bytes/)
  })
})

describe('fidelity integration: standalone anchored images', () => {
  const anchoredPackage = () => buildPackage(
    `<w:p>${anchorRun('rId10', { alt: 'Logo' })}</w:p><w:p><w:r><w:t>Text</w:t></w:r></w:p>`,
    { rels: IMAGE_RELS, extras: MEDIA })

  it('edits placement across restarts through derived anchored bindings', () => {
    const bytes = anchoredPackage()
    const baseline = importWordFidelity(bytes) as any
    const block = baseline.content[0]
    expect(block.type).toBe('paragraph')
    expect(block.attrs.wordAnchorStandalone).toBeDefined()
    expect(block.content[0].type).toBe('anchoredImage')
    const model1 = clone(baseline)
    model1.content[0].content[0].attrs = { ...model1.content[0].content[0].attrs, wrap: 'topAndBottom', width: 300 }
    let derived: WordDerivedPublication | undefined
    const save1 = exportWordFidelity(bytes, baseline, model1, { captureDerived: value => { derived = value } })
    expect(part(save1, 'word/document.xml').toString()).toContain('<wp:wrapTopAndBottom/>')
    expect(derived?.anchoredRuns).toBeDefined()
    // Restart: same model identity, further placement edit via derived binding.
    const model2 = clone(model1)
    model2.content[0].content[0].attrs = { ...model2.content[0].content[0].attrs, alt: 'Logo v2', behindDoc: true }
    const save2 = exportWordFidelity(save1, model1, model2, { priorDerived: derived })
    const xml2 = part(save2, 'word/document.xml').toString()
    expect(xml2).toContain('descr="Logo v2"')
    expect(xml2).toContain('behindDoc="1"')
    expect(xml2).toContain('<wp:wrapTopAndBottom/>')
    // Foreign anchored derived refuses.
    const foreign = clone(derived!)
    foreign.anchoredRuns = { 'ffffffff-0000-4000-8000-000000000000': Object.values(foreign.anchoredRuns!)[0] }
    const model3 = clone(model2)
    model3.content[1].content[0].text = 'Other'
    expect(() => exportWordFidelity(save2, model2, model3, { priorDerived: foreign })).toThrow(/authored baseline/)
  })
})

// ─── Rich note bodies through the package pipeline ───

const NOTE_TABLE =
  '<w:tbl><w:tblPr><w:tblW w:w="4320" w:type="dxa"/></w:tblPr>' +
  '<w:tblGrid><w:gridCol w:w="2160"/><w:gridCol w:w="2160"/></w:tblGrid>' +
  '<w:tr><w:tc><w:tcPr><w:tcW w:w="4320" w:type="dxa"/><w:gridSpan w:val="2"/></w:tcPr><w:p><w:r><w:t>Head cell</w:t></w:r></w:p></w:tc></w:tr>' +
  '<w:tr><w:tc><w:tcPr><w:tcW w:w="2160" w:type="dxa"/></w:tcPr><w:p><w:r><w:t>C1</w:t></w:r></w:p></w:tc>' +
  '<w:tc><w:tcPr><w:tcW w:w="2160" w:type="dxa"/></w:tcPr><w:p><w:r><w:t>C2</w:t></w:r></w:p></w:tc></w:tr></w:tbl>'
const RICH_FOOTNOTES =
  `<w:footnotes xmlns:w="${W}">` +
  '<w:footnote w:type="separator" w:id="-1"><w:p><w:r><w:separator/></w:r></w:p></w:footnote>' +
  '<w:footnote w:type="continuationSeparator" w:id="0"><w:p><w:r><w:continuationSeparator/></w:r></w:p></w:footnote>' +
  '<w:footnote w:id="1"><w:p><w:r><w:rPr><w:rStyle w:val="FootnoteReference"/></w:rPr><w:footnoteRef/></w:r>' +
  '<w:r><w:t>Plain note</w:t></w:r></w:p></w:footnote>' +
  '<w:footnote w:id="2"><w:p><w:r><w:rPr><w:rStyle w:val="FootnoteReference"/></w:rPr><w:footnoteRef/></w:r>' +
  `<w:r><w:t>Rich intro</w:t></w:r></w:p>${NOTE_TABLE}</w:footnote>` +
  '</w:footnotes>'
const richNotesPackage = () => buildPackage(
  '<w:p><w:r><w:t>Body</w:t></w:r><w:r><w:footnoteReference w:id="1"/></w:r>' +
  '<w:r><w:footnoteReference w:id="2"/></w:r></w:p>',
  {
    rels: `<Relationship Id="rId5" Type="${RELS}/footnotes" Target="footnotes.xml"/>`,
    types: '<Override PartName="/word/footnotes.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.footnotes+xml"/>',
    extras: [{ name: 'word/footnotes.xml', data: Buffer.from(RICH_FOOTNOTES) }]
  })

describe('fidelity integration: rich note bodies', () => {
  it('does not rewrite unchanged notes when the editor adds schema-default attributes', () => {
    const bytes = richNotesPackage()
    const baseline = importWordFidelity(bytes)
    const current = canonicalModelJSON(baseline)
    const body = (current.content as any[]).find(node => node.type === 'footnoteContent')
    body.attrs.blockId = 'renderer-assigned-note-identity'
    const output = exportWordFidelity(bytes, baseline, current)
    expect(part(output, 'word/footnotes.xml')).toEqual(part(bytes, 'word/footnotes.xml'))
    expect(() => materializeLogicalSource({ sourceBytes: bytes, trustedBaseline: baseline, currentModel: current })).not.toThrow()
  })
  it('imports table-bearing notes as wordNoteBody and edits cells across restarts', () => {
    const bytes = richNotesPackage()
    const baseline = importWordFidelity(bytes) as any
    const bodies = baseline.content.filter((node: any) => ['footnoteContent', 'wordNoteBody'].includes(node.type))
    const rich = bodies.find((node: any) => node.type === 'wordNoteBody')
    const plain = bodies.find((node: any) => node.type === 'footnoteContent')
    expect(plain).toBeDefined() // single-paragraph note keeps the legacy block
    expect(rich).toBeDefined()
    expect(rich.content.map((child: ModelNode) => child.type)).toEqual(['paragraph', 'table'])
    expect(rich.attrs.wordNoteBody).toMatchObject({ version: 1, kind: 'footnote' })
    // Edit the table cell text and the intro paragraph in one publication.
    const model1 = clone(baseline)
    const richEdit = model1.content.find((node: any) => node.type === 'wordNoteBody')
    richEdit.content[0].content[0].text = 'Rich intro edited'
    richEdit.content[1].content[1].content[0].content[0].content[0].text = 'C1 edited'
    let derived: WordDerivedPublication | undefined
    const save1 = exportWordFidelity(bytes, baseline, model1, { captureDerived: value => { derived = value } })
    const notes1 = part(save1, 'word/footnotes.xml').toString()
    const flat1 = notes1.replace(/<[^>]+>/g, '')
    expect(flat1).toContain('Rich intro edited')
    expect(flat1).toContain('C1 edited')
    expect(notes1).toContain('<w:gridSpan w:val="2"/>')
    expect(derived?.notes).toBeDefined()
    // Restart with the same model identity: another cell edit via derived notes.
    const model2 = clone(model1)
    const richEdit2 = model2.content.find((node: any) => node.type === 'wordNoteBody')
    richEdit2.content[1].content[1].content[1].content[0].content[0].text = 'C2 edited'
    const save2 = exportWordFidelity(save1, model1, model2, { priorDerived: derived })
    const notes2 = part(save2, 'word/footnotes.xml').toString()
    const flat2 = notes2.replace(/<[^>]+>/g, '')
    expect(flat2).toContain('C2 edited')
    expect(flat2).toContain('C1 edited')
    expect(flat2).toContain('Rich intro edited')
    // The published package reimports to the same authored content.
    const reimported = importWordFidelity(save2) as any
    const reRich = reimported.content.find((node: any) => node.type === 'wordNoteBody')
    expect(reRich.content[0].content[0].text).toBe('Rich intro edited')
  })

  it('edits note numbering settings (pos/numFmt) derived-only through the same publication', () => {
    const bytes = richNotesPackage()
    const baseline = importWordFidelity(bytes) as any
    const model1 = clone(baseline)
    model1.attrs.wordNotes.footnotes.numFmt = 'upperRoman'
    model1.attrs.wordNotes.footnotes.pos = 'beneathText'
    const save1 = exportWordFidelity(bytes, baseline, model1)
    const notes1 = part(save1, 'word/footnotes.xml').toString()
    expect(notes1).toContain('<w:numFmt w:val="upperRoman"/>')
    expect(notes1).toContain('<w:pos w:val="beneathText"/>')
    // Clearing restores the original bytes.
    const save2 = exportWordFidelity(bytes, baseline, baseline)
    expect(save2).toEqual(bytes)
  })
})

// ─── Canonical (new document) export ───

describe('canonical export: advanced nodes in new documents', () => {
  const dataImage = PNG_SRC
  it('renders authored inlineImage and anchoredImage natively', async () => {
    const model = canonicalModelJSON({ type: 'doc', content: [
      { type: 'paragraph', content: [
        { type: 'text', text: 'A ' },
        { type: 'inlineImage', attrs: { src: dataImage, width: 100, height: 50 } },
        { type: 'text', text: ' B' }
      ] },
      { type: 'paragraph', content: [
        { type: 'anchoredImage', attrs: { src: dataImage, width: 100, height: 50,
          wrap: 'square', behindDoc: false, positionH: { align: 'right' } } }
      ] }
    ] })
    const bytes = await exportCanonicalDocx(model)
    const xml = part(bytes, 'word/document.xml').toString()
    expect(xml).toContain('<wp:inline')
    expect(xml).toContain('<wp:anchor')
    expect(readZipParts(bytes).some(item => item.name.startsWith('word/media/'))).toBe(true)
  })

  it('renders paragraphs-only wordNoteBody notes and refuses tables in new notes', async () => {
    const model = canonicalModelJSON({ type: 'doc', content: [
      { type: 'paragraph', content: [
        { type: 'text', text: 'Ref' },
        { type: 'footnoteReference', attrs: { id: 'n1' } }
      ] },
      { type: 'wordNoteBody', attrs: { id: 'n1' }, content: [
        { type: 'paragraph', content: [{ type: 'text', text: 'Note one' }] },
        { type: 'paragraph', content: [{ type: 'text', text: 'Note two' }] }
      ] }
    ] })
    const bytes = await exportCanonicalDocx(model)
    const notes = part(bytes, 'word/footnotes.xml').toString()
    expect(notes).toContain('Note one')
    expect(notes).toContain('Note two')
    const withTable = canonicalModelJSON({ type: 'doc', content: [
      { type: 'paragraph', content: [
        { type: 'footnoteReference', attrs: { id: 'n1' } }
      ] },
      { type: 'wordNoteBody', attrs: { id: 'n1' }, content: [
        { type: 'table', content: [
          { type: 'tableRow', content: [
            { type: 'tableCell', content: [{ type: 'paragraph', content: [{ type: 'text', text: 'x' }] }] }
          ] }
        ] }
      ] }
    ] })
    await expect(exportCanonicalDocx(withTable)).rejects.toThrow(/tables inside new note bodies/)
  })

  it('refuses source-bound advanced bindings in new documents', async () => {
    const bound = (attrs: Record<string, unknown>) => canonicalModelJSON({ type: 'doc', content: [
      { type: 'paragraph', attrs, content: [{ type: 'text', text: 'x' }] }
    ] })
    const fakeParagraphBinding = { version: 1, sourceBlock: 0, sourceRunCount: 1, runs: [] }
    await expect(exportCanonicalDocx(bound({ wordImageRuns: fakeParagraphBinding })))
      .rejects.toThrow(/Source-bound Word bindings/)
    const fakeAnchor = { version: 1, relationshipId: 'rId1', partName: 'word/media/a.png',
      checksum: 'sha256:' + '0'.repeat(64), mediaType: 'image/png', widthEmu: 1, heightEmu: 1, wrap: 'none', behindDoc: false }
    await expect(exportCanonicalDocx(bound({ wordAnchorStandalone: fakeAnchor })))
      .rejects.toThrow(/Source-bound Word bindings/)
    const boundRun = canonicalModelJSON({ type: 'doc', content: [
      { type: 'paragraph', content: [
        { type: 'inlineImage', attrs: { src: dataImage, width: 10, height: 10, wordImageRun: {
          version: 1, runOrdinal: 0, relationshipId: 'rId1', partName: 'word/media/a.png',
          checksum: 'sha256:' + '0'.repeat(64), mediaType: 'image/png', widthEmu: 1, heightEmu: 1 } } }
      ] }
    ] })
    await expect(exportCanonicalDocx(boundRun)).rejects.toThrow(/Source-bound Word bindings/)
    const marked = canonicalModelJSON({ type: 'doc', content: [
      { type: 'paragraph', content: [{ type: 'text', text: 'x', marks: [{ type: 'wordRun', attrs: { runOrdinal: 0 } }] }] }
    ] })
    await expect(exportCanonicalDocx(marked)).rejects.toThrow(/Unsupported OOXML mark/)
  })
})

describe('canonical schema: advanced node validation', () => {
  it('accepts valid advanced attrs and rejects forged bindings', () => {
    const valid = canonicalModelJSON({ type: 'doc', content: [
      { type: 'paragraph', attrs: { wordAnchorStandalone: { version: 1, relationshipId: 'rId1',
        partName: 'word/media/a.png', checksum: 'sha256:' + '0'.repeat(64), mediaType: 'image/png',
        widthEmu: 10, heightEmu: 10, wrap: 'square', behindDoc: false } }, content: [
        { type: 'anchoredImage', attrs: { src: PNG_SRC, width: 10, height: 10, runOrdinal: 0,
          wrap: 'square', behindDoc: false, positionV: { offsetEmu: 9525 } } }
      ] }
    ] })
    expect(canonicalModelHTML(valid)).toContain('img')
    const bad = (mutate: (model: any) => void) => {
      const model = clone(valid) as any
      mutate(model)
      return model
    }
    expect(() => canonicalModelJSON(bad(model => {
      model.content[0].attrs.wordAnchorStandalone.checksum = 'not-a-hash'
    }))).toThrow(/Invalid Word anchored image binding/)
    expect(() => canonicalModelJSON(bad(model => {
      model.content[0].content[0].attrs.runOrdinal = 999999
    }))).toThrow(/Invalid Word run ordinal/)
    expect(() => canonicalModelJSON(bad(model => {
      model.content[0].content[0].attrs.wrap = 'tight'
    }))).toThrow(/Invalid Word anchor wrap/)
    expect(() => canonicalModelJSON(bad(model => {
      model.content[0].content[0].attrs.positionV = { align: 'left' }
    }))).toThrow(/Invalid Word anchor position/)
    expect(() => canonicalModelJSON({ type: 'doc', content: [
      { type: 'wordNoteBody', attrs: { id: 'fn-x1', wordNoteBody: { version: 1, id: 'fn-x1', kind: 'footnote', parts: 1 } },
        content: [{ type: 'paragraph', content: [{ type: 'text', text: 'ok' }] }] }
    ] })).not.toThrow()
    expect(() => canonicalModelJSON({ type: 'doc', content: [
      { type: 'wordNoteBody', attrs: { id: 'fn-x1', wordNoteBody: { version: 1, id: 'fn-x1', kind: 'bogus', parts: 1 } },
        content: [{ type: 'paragraph' }] }
    ] })).toThrow(/Invalid Word note body binding/)
  })
})
