import { describe, expect, it } from 'vitest'
import { importWordFidelity, exportWordFidelity } from '../../src/main/word-fidelity'
import { exportCanonicalDocx } from '../../src/main/ooxml/canonical-export'
import { canonicalModelHTML, canonicalModelJSON } from '../../src/main/canonical-model'
import { readZipParts, writeZipParts, type OoxmlZipPart } from '../../src/main/ooxml-zip'
import { setStyleProperty } from '../../src/main/ooxml/styles'

const W = 'http://schemas.openxmlformats.org/wordprocessingml/2006/main'
const REL_NS = 'http://schemas.openxmlformats.org/officeDocument/2006/relationships'
const P_REL_NS = 'http://schemas.openxmlformats.org/package/2006/relationships'
const A = 'http://schemas.openxmlformats.org/drawingml/2006/main'

const documentXml =
  `<w:document xmlns:w="${W}"><w:body>` +
  '<w:p><w:pPr><w:numPr><w:ilvl w:val="0"/><w:numId w:val="5"/></w:numPr></w:pPr><w:r><w:t>First</w:t></w:r></w:p>' +
  '<w:p><w:pPr><w:numPr><w:ilvl w:val="0"/><w:numId w:val="5"/></w:numPr></w:pPr><w:r><w:t>Second</w:t></w:r></w:p>' +
  '<w:p><w:pPr><w:numPr><w:ilvl w:val="0"/><w:numId w:val="7"/></w:numPr></w:pPr><w:r><w:t>Other list</w:t></w:r></w:p>' +
  '<w:p><w:pPr><w:pStyle w:val="Heading1"/></w:pPr><w:r><w:t>Heading</w:t></w:r></w:p>' +
  '<w:p><w:pPr><w:pStyle w:val="ListPara"/></w:pPr><w:r><w:t>Styled item</w:t></w:r></w:p>' +
  '<w:p><w:pPr><w:pStyle w:val="ListPara"/><w:numPr><w:ilvl w:val="0"/><w:numId w:val="5"/></w:numPr></w:pPr><w:r><w:t>Styled numbered</w:t></w:r></w:p>' +
  '<w:p><w:pPr><w:numPr><w:ilvl w:val="0"/><w:numId w:val="5"/><w:numberingChange w:id="3" w:author="a"/></w:numPr></w:pPr><w:r><w:t>Dirty</w:t></w:r></w:p>' +
  '<w:p><w:r><w:t>Plain</w:t></w:r></w:p>' +
  '<w:sectPr/></w:body></w:document>'

const stylesXml =
  `<w:styles xmlns:w="${W}">` +
  '<w:style w:type="paragraph" w:default="1" w:styleId="Normal"><w:name w:val="Normal"/></w:style>' +
  '<w:style w:type="paragraph" w:styleId="Heading1"><w:name w:val="heading 1"/><w:basedOn w:val="Normal"/>' +
  '<w:rPr><w:b/><w:color w:themeColor="accent1"/><w:sz w:val="32"/></w:rPr></w:style>' +
  '<w:style w:type="paragraph" w:styleId="ListPara"><w:name w:val="List Paragraph"/><w:basedOn w:val="Normal"/>' +
  '<w:pPr><w:numPr><w:ilvl w:val="0"/><w:numId w:val="5"/></w:numPr></w:pPr></w:style>' +
  '</w:styles>'

const numberingXml =
  `<w:numbering xmlns:w="${W}">` +
  '<w:abstractNum w:abstractNumId="0">' +
  '<w:lvl w:ilvl="0"><w:start w:val="1"/><w:numFmt w:val="decimal"/><w:lvlText w:val="%1."/></w:lvl>' +
  '<w:lvl w:ilvl="1"><w:start w:val="1"/><w:numFmt w:val="lowerLetter"/><w:lvlText w:val="%2)"/></w:lvl>' +
  '</w:abstractNum>' +
  '<w:num w:numId="5"><w:abstractNumId w:val="0"/></w:num>' +
  '<w:num w:numId="7"><w:abstractNumId w:val="0"><w:ext/></w:abstractNumId><w:lvlOverride w:ilvl="0"><w:startOverride w:val="3"/></w:lvlOverride></w:num>' +
  '</w:numbering>'

const themeXml =
  `<a:theme xmlns:a="${A}"><a:themeElements>` +
  '<a:clrScheme name="Office"><a:dk1><a:sysClr val="windowText" lastClr="000000"/></a:dk1>' +
  '<a:lt1><a:sysClr val="window" lastClr="FFFFFF"/></a:lt1><a:dk2><a:srgbClr val="1F497D"/></a:dk2>' +
  '<a:lt2><a:srgbClr val="EEECE1"/></a:lt2><a:accent1><a:srgbClr val="4472C4"/></a:accent1>' +
  '<a:accent2><a:srgbClr val="ED7D31"/></a:accent2><a:accent3><a:srgbClr val="A5A5A5"/></a:accent3>' +
  '<a:accent4><a:srgbClr val="FFC000"/></a:accent4><a:accent5><a:srgbClr val="5B9BD5"/></a:accent5>' +
  '<a:accent6><a:srgbClr val="70AD47"/></a:accent6><a:hlink><a:srgbClr val="0563C1"/></a:hlink>' +
  '<a:folHlink><a:srgbClr val="954F72"/></a:folHlink></a:clrScheme>' +
  '<a:fontScheme name="Office"><a:majorFont><a:latin typeface="Cambria"/></a:majorFont>' +
  '<a:minorFont><a:latin typeface="Calibri"/></a:minorFont></a:fontScheme></a:themeElements></a:theme>'

const part = (name: string, data: string): OoxmlZipPart => ({ name, data: Buffer.from(data) })
const fixture = (): Buffer => writeZipParts([
  part('[Content_Types].xml', '<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">' +
    '<Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>' +
    '<Default Extension="xml" ContentType="application/xml"/>' +
    '<Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/>' +
    '<Override PartName="/word/styles.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.styles+xml"/>' +
    '<Override PartName="/word/numbering.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.numbering+xml"/>' +
    '<Override PartName="/word/theme/theme1.xml" ContentType="application/vnd.openxmlformats-officedocument.theme+xml"/></Types>'),
  part('_rels/.rels', `<Relationships xmlns="${P_REL_NS}"><Relationship Id="rId1" Type="${REL_NS}/officeDocument" Target="word/document.xml"/></Relationships>`),
  part('word/document.xml', documentXml),
  part('word/_rels/document.xml.rels', `<Relationships xmlns="${P_REL_NS}">` +
    `<Relationship Id="rId2" Type="${REL_NS}/styles" Target="styles.xml"/>` +
    `<Relationship Id="rId3" Type="${REL_NS}/numbering" Target="numbering.xml"/>` +
    `<Relationship Id="rId4" Type="${REL_NS}/theme" Target="theme/theme1.xml"/></Relationships>`),
  part('word/styles.xml', stylesXml),
  part('word/numbering.xml', numberingXml),
  part('word/theme/theme1.xml', themeXml)
])
const partXml = (bytes: Buffer, name: string) => readZipParts(bytes).find(part => part.name === name)!.data.toString()

describe('OOXML numbering/style canonical integration', () => {
  it('imports numbered paragraphs as editable blocks with derived per-instance labels', () => {
    const model = importWordFidelity(fixture()) as any
    expect(model.content.map((node: any) => node.type)).toEqual([
      'paragraph', 'paragraph', 'paragraph', 'paragraph', 'paragraph', 'paragraph', 'wordPreservedBlock', 'paragraph'])
    expect(model.content[0].attrs.wordNumbering).toEqual({ version: 1, numId: 5, ilvl: 0 })
    expect(model.content[0].attrs.wordNumberingLabel).toBe('1.')
    expect(model.content[1].attrs.wordNumberingLabel).toBe('2.')
    // numId 7 is an independent list with a startOverride restart at 3.
    expect(model.content[2].attrs.wordNumbering).toEqual({ version: 1, numId: 7, ilvl: 0 })
    expect(model.content[2].attrs.wordNumberingLabel).toBe('3.')
    // The style-only item participates in the same list counter.
    expect(model.content[4].attrs.wordNumberingLabel).toBe('3.')
    expect(model.content[5].attrs.wordNumberingLabel).toBe('4.')
    // The numberingChange metadata paragraph stays preserved/read-only.
    expect(model.content[6].attrs.checksum).toMatch(/^sha256:/)
    // Style summary is document-level derived metadata bound to the source part.
    expect(model.attrs.wordStyles.checksum).toMatch(/^sha256:[a-f0-9]{64}$/)
    expect(model.attrs.wordStyles.styles.map((style: any) => style.styleId)).toEqual(['Normal', 'Heading1', 'ListPara'])
  })

  it('derives inherited style/theme display without manufacturing direct marks', () => {
    const model = importWordFidelity(fixture()) as any
    const heading = model.content[3]
    expect(heading.attrs.wordStyleDisplay).toEqual({ version: 1, bold: true, color: '4472C4', fontSize: 32 })
    // Heading1 remains outside ordinary-body tabs even when the captured
    // reduced style definition omits its outline level.
    // No authoritative marks were invented: the text carries no bold mark.
    expect(heading.content[0].marks ?? []).toEqual([])
    // A plain paragraph keeps no inherited formatting but still describes the
    // provable default grid so insertion needs no re-parse of styles.
    expect(model.content[7].attrs.wordStyleDisplay).toMatchObject({ version: 1, bodyTabDefaults: { intervalTwips: 720 } })
    // A style whose inherited layer carries numbering stays unprovable.
    expect(model.content[4].attrs.wordStyleDisplay).toBeNull()
    // The HTML projection exposes data attributes only; no visible prefix text.
    const html = canonicalModelHTML(model)
    expect(html).toContain('data-numbering-label="1."')
    expect(html).toContain('data-word-style-display')
    expect(html).not.toContain('>1. First')
    expect(html).not.toContain('1.<!--')
  })

  it('edits numbered paragraph text through export while retaining numPr and labels', () => {
    const bytes = fixture()
    const baseline = importWordFidelity(bytes) as any
    const next = structuredClone(baseline)
    next.content[1].content[0].text = 'Second edited'
    const output = exportWordFidelity(bytes, baseline, next)
    const reloaded = importWordFidelity(output) as any
    expect(reloaded.content[1].content[0].text).toBe('Second edited')
    expect(reloaded.content[1].attrs.wordNumbering).toEqual({ version: 1, numId: 5, ilvl: 0 })
    expect(reloaded.content[1].attrs.wordNumberingLabel).toBe('2.')
    // Unrelated parts stay byte-identical.
    for (const name of ['word/styles.xml', 'word/numbering.xml', 'word/theme/theme1.xml']) {
      expect(Buffer.from(partXml(output, name)).equals(Buffer.from(partXml(bytes, name)))).toBe(true)
    }
  })

  it('compiles numbering moves, removals and style-inheritance suppression', () => {
    const bytes = fixture()
    const baseline = importWordFidelity(bytes) as any
    // Move paragraph 1 to the other (restart-overridden) list instance.
    const moved = structuredClone(baseline)
    moved.content[1].attrs.wordNumbering = { version: 1, numId: 7, ilvl: 0 }
    const movedOut = importWordFidelity(exportWordFidelity(bytes, baseline, moved)) as any
    expect(movedOut.content[1].attrs.wordNumberingLabel).toBe('3.')
    expect(movedOut.content[2].attrs.wordNumberingLabel).toBe('4.')
    // Clearing numbering on a plainly styled paragraph removes numPr outright.
    const cleared = structuredClone(baseline)
    cleared.content[1].attrs.wordNumbering = null
    const clearedOut = exportWordFidelity(bytes, baseline, cleared)
    expect(partXml(clearedOut, 'word/document.xml')).not.toContain('w:val="5"/></w:numPr></w:pPr><w:r><w:t>Second')
    const clearedReload = importWordFidelity(clearedOut) as any
    expect(clearedReload.content[1].attrs.wordNumbering).toBeNull()
    expect(clearedReload.content[1].attrs.wordNumberingLabel).toBeNull()
    // Clearing numbering on a style-numbered paragraph writes w:numId=0 suppression.
    const suppressed = structuredClone(baseline)
    suppressed.content[5].attrs.wordNumbering = null
    const suppressedOut = exportWordFidelity(bytes, baseline, suppressed)
    const suppressParagraph = partXml(suppressedOut, 'word/document.xml')
      .match(/<w:p\b[^>]*>(?:(?!<\/w:p>)[\s\S])*Styled numbered[\s\S]*?<\/w:p>/)![0]
    expect(suppressParagraph).toContain('<w:numId w:val="0"/>')
    const suppressedReload = importWordFidelity(suppressedOut) as any
    expect(suppressedReload.content[5].attrs.wordNumbering).toEqual({ version: 1, numId: 0, ilvl: 0 })
    expect(suppressedReload.content[5].attrs.wordNumberingLabel).toBeNull()
    // Invalid references refuse rather than inventing numbering.
    const invalid = structuredClone(baseline)
    invalid.content[7].attrs.wordNumbering = { version: 1, numId: 99, ilvl: 0 }
    expect(() => exportWordFidelity(bytes, baseline, invalid)).toThrow(/not defined/)
    invalid.content[7].attrs.wordNumbering = { version: 1, numId: 5, ilvl: 9 }
    expect(() => exportWordFidelity(bytes, baseline, invalid)).toThrow(/numbering|level|Invalid/)
  })

  it('keeps preserved numbering-change metadata opaque and refuses its edits', () => {
    const bytes = fixture()
    const baseline = importWordFidelity(bytes) as any
    expect(exportWordFidelity(bytes, baseline, structuredClone(baseline)).equals(bytes)).toBe(true)
    const edited = structuredClone(baseline)
    edited.content[6].attrs.label = 'tampered'
    expect(() => exportWordFidelity(bytes, baseline, edited)).toThrow(/Preserved|preserved|cannot/)
  })

  it('accepts historical baselines lacking numbering/display metadata', () => {
    const bytes = fixture()
    const baseline = importWordFidelity(bytes) as any
    // Simulate a historical sidecar imported before numbering/display support.
    const historical = structuredClone(baseline)
    delete historical.attrs.wordStyles
    for (const node of historical.content) {
      delete node.attrs?.wordNumbering
      delete node.attrs?.wordNumberingLabel
      delete node.attrs?.wordStyleDisplay
    }
    const next = structuredClone(historical)
    next.content[0].content[0].text = 'First edited'
    const output = exportWordFidelity(bytes, historical, next)
    const reloaded = importWordFidelity(output) as any
    expect(reloaded.content[0].content[0].text).toBe('First edited')
    expect(reloaded.content[0].attrs.wordNumbering).toEqual({ version: 1, numId: 5, ilvl: 0 })
    expect(reloaded.content[0].attrs.wordNumberingLabel).toBe('1.')
  })

  it('replays root style metadata once without stale checksum rejection across saves', () => {
    const bytes = fixture()
    const baseline = importWordFidelity(bytes) as any
    // Direct metadata edits refuse: summaries are derived, not authored.
    const tampered = structuredClone(baseline)
    tampered.attrs.wordStyles.checksum = 'sha256:' + '0'.repeat(64)
    expect(() => exportWordFidelity(bytes, baseline, tampered)).toThrow(/derived/)
    // A style-part edit by an approved tool changes the package between saves;
    // the stale summary in the baseline must not block an unrelated text edit.
    const parts = readZipParts(bytes)
    setStyleProperty(parts, 'Heading1', 'rPr', 'w:sz', { val: '36' })
    const restyled = writeZipParts(parts)
    const edit = structuredClone(baseline)
    edit.content[7].content[0].text = 'Plain edited'
    const output = exportWordFidelity(restyled, baseline, edit)
    // Reimport produces a fresh summary; a subsequent save replays cleanly.
    const baseline2 = importWordFidelity(output) as any
    expect(baseline2.attrs.wordStyles.checksum).not.toBe(baseline.attrs.wordStyles.checksum)
    const edit2 = structuredClone(baseline2)
    edit2.content[7].content[0].text = 'Plain edited again'
    const output2 = exportWordFidelity(output, baseline2, edit2)
    expect((importWordFidelity(output2) as any).content[7].content[0].text).toBe('Plain edited again')
  })

  it('refuses source-bound numbering/style metadata in new-document export', async () => {
    await expect(exportCanonicalDocx({ type: 'doc', content: [{ type: 'paragraph',
      attrs: { wordNumbering: { version: 1, numId: 5, ilvl: 0 } }, content: [{ type: 'text', text: 'A' }] }] }))
      .rejects.toThrow(/original package/)
    const model = importWordFidelity(fixture()) as any
    await expect(exportCanonicalDocx({ type: 'doc', attrs: { wordStyles: model.attrs.wordStyles },
      content: [{ type: 'paragraph', content: [{ type: 'text', text: 'A' }] }] })).rejects.toThrow(/original package/)
    // New-document lists still export natively.
    const bytes = await exportCanonicalDocx({ type: 'doc', content: [{ type: 'orderedList',
      content: [{ type: 'listItem', content: [{ type: 'paragraph', content: [{ type: 'text', text: 'One' }] }] }] }] })
    expect(partXml(bytes, 'word/numbering.xml')).toContain('w:numbering')
  })

  it('validates numbering metadata in the canonical schema', () => {
    const doc = (attrs: Record<string, unknown>) => ({ type: 'doc', content: [{ type: 'paragraph', attrs,
      content: [{ type: 'text', text: 'A' }] }] })
    expect(() => canonicalModelJSON(doc({ wordNumbering: { version: 1, numId: 5, ilvl: 0 } }))).not.toThrow()
    expect(() => canonicalModelJSON(doc({ wordNumbering: { version: 1, numId: 40000, ilvl: 0 } }))).toThrow(/numbering/)
    expect(() => canonicalModelJSON(doc({ wordNumbering: { version: 1, numId: 5, ilvl: 12 } }))).toThrow(/numbering/)
    expect(() => canonicalModelJSON(doc({ wordNumberingLabel: '1.' }))).not.toThrow()
    expect(() => canonicalModelJSON(doc({ wordNumberingLabel: 'x'.repeat(100) }))).toThrow(/label/)
    expect(() => canonicalModelJSON(doc({ wordStyleDisplay: { version: 1, bold: true, color: '4472C4' } }))).not.toThrow()
    expect(() => canonicalModelJSON(doc({ wordStyleDisplay: { version: 1, color: 'red' } }))).toThrow(/display/)
  })
})
