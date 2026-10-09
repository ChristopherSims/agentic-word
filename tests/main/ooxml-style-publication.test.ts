import { describe, expect, it } from 'vitest'
import { readZipParts, writeZipParts, type OoxmlZipPart } from '../../src/main/ooxml-zip'
import { readStyleCatalog, setStyleProperty } from '../../src/main/ooxml/styles'
import {
  compileStyleCatalogEdit, importStyleCatalog, planStyleCatalogEdit, refreshStyleDisplay
} from '../../src/main/ooxml/style-publication'
import { computeInheritedNumberingLabels, readNumberingCatalog } from '../../src/main/ooxml/numbering'
import { isWordStyleDisplay, isWordStyleSummary, wordStyleDisplayCss } from '../../src/shared/ooxml-style-metadata'
import { isWordStyleEditPlan, type WordStyleEditOp } from '../../src/shared/ooxml-style-edit'

const W = 'http://schemas.openxmlformats.org/wordprocessingml/2006/main'
const STRICT_W = 'http://purl.oclc.org/ooxml/wordprocessingml/main'
const REL_NS = 'http://schemas.openxmlformats.org/officeDocument/2006/relationships'
const P_REL_NS = 'http://schemas.openxmlformats.org/package/2006/relationships'
const A = 'http://schemas.openxmlformats.org/drawingml/2006/main'

const contentTypes = (extras = '') => Buffer.from(
  `<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">` +
  `<Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>` +
  `<Default Extension="xml" ContentType="application/xml"/>` +
  `<Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/>` +
  `${extras}</Types>`)

const documentPart = () =>
  ({ name: 'word/document.xml', data: Buffer.from(`<w:document xmlns:w="${W}"><w:body><w:p/></w:body></w:document>`) })

const relsPart = (entries: string) =>
  ({ name: 'word/_rels/document.xml.rels', data: Buffer.from(`<Relationships xmlns="${P_REL_NS}">${entries}</Relationships>`) })

const themeXml = `<a:theme xmlns:a="${A}"><a:themeElements><a:clrScheme name="Office">` +
  `<a:dk1><a:sysClr val="windowText" lastClr="000000"/></a:dk1><a:lt1><a:sysClr val="window" lastClr="FFFFFF"/></a:lt1>` +
  `<a:accent1><a:srgbClr val="FF0000"/></a:accent1><a:accent2><a:srgbClr val="00FF00"/></a:accent2>` +
  `</a:clrScheme><a:fontScheme name="Office"><a:majorFont><a:latin typeface="Cambria"/></a:majorFont>` +
  `<a:minorFont><a:latin typeface="Calibri"/></a:minorFont></a:fontScheme></a:themeElements></a:theme>`

const stylesXml = (extra = '', namespace = W) => Buffer.from(
  `<w:styles xmlns:w="${namespace}">` +
  `<w:docDefaults><w:rPrDefault><w:rPr><w:sz w:val="20"/><w:color w:val="111111"/></w:rPr></w:rPrDefault></w:docDefaults>` +
  `<w:style w:type="paragraph" w:default="1" w:styleId="Normal"><w:name w:val="Normal"/></w:style>` +
  `<w:style w:type="paragraph" w:styleId="Heading1"><w:name w:val="heading 1"/><w:basedOn w:val="Normal"/>` +
  `<w:pPr><w:keepNext/></w:pPr>` +
  `<w:rPr><w:b/><w:color w:themeColor="accent1"/><w:rFonts w:asciiTheme="majorHAnsi"/><w:sz w:val="32"/>` +
  `<w:kern w:val="0"/><w:customExtension w:data="keep"/></w:rPr></w:style>` +
  `<w:style w:type="paragraph" w:styleId="Justified"><w:name w:val="Justified"/><w:pPr><w:jc w:val="both"/></w:pPr></w:style>` +
  extra + '</w:styles>')

const listStyles =
  `<w:style w:type="paragraph" w:styleId="ListNum"><w:name w:val="List Num"/><w:basedOn w:val="Normal"/>` +
  `<w:pPr><w:numPr><w:ilvl w:val="0"/><w:numId w:val="5"/></w:numPr></w:pPr></w:style>` +
  `<w:style w:type="paragraph" w:styleId="ListNumSub"><w:name w:val="List Num Sub"/><w:basedOn w:val="ListNum"/>` +
  `<w:pPr><w:numPr><w:ilvl w:val="1"/><w:numId w:val="5"/></w:numPr></w:pPr></w:style>` +
  `<w:style w:type="paragraph" w:styleId="ListNumOff"><w:name w:val="List Num Off"/><w:basedOn w:val="ListNum"/>` +
  `<w:pPr><w:numPr><w:numId w:val="0"/></w:numPr></w:pPr></w:style>`

const numberingXml = Buffer.from(
  `<w:numbering xmlns:w="${W}"><w:abstractNum w:abstractNumId="0">` +
  '<w:lvl w:ilvl="0"><w:start w:val="1"/><w:numFmt w:val="decimal"/><w:lvlText w:val="%1."/></w:lvl>' +
  '<w:lvl w:ilvl="1"><w:start w:val="1"/><w:numFmt w:val="lowerLetter"/><w:lvlText w:val="%2)"/></w:lvl>' +
  '</w:abstractNum>' +
  '<w:num w:numId="5"><w:abstractNumId w:val="0"/></w:num>' +
  '<w:num w:numId="7"><w:abstractNumId w:val="0"/><w:lvlOverride w:ilvl="0"><w:startOverride w:val="10"/></w:lvlOverride></w:num>' +
  '</w:numbering>')

function packageParts(options: { styles?: Buffer; numbering?: Buffer; theme?: boolean; extraRels?: string } = {}): OoxmlZipPart[] {
  const parts: OoxmlZipPart[] = [documentPart()]
  const rels: string[] = []
  const overrides: string[] = []
  if (options.styles) {
    parts.push({ name: 'word/styles.xml', data: options.styles })
    rels.push(`<Relationship Id="rIdStyles" Type="${REL_NS}/styles" Target="styles.xml"/>`)
    overrides.push('<Override PartName="/word/styles.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.styles+xml"/>')
  }
  if (options.numbering) {
    parts.push({ name: 'word/numbering.xml', data: options.numbering })
    rels.push(`<Relationship Id="rIdNumbering" Type="${REL_NS}/numbering" Target="numbering.xml"/>`)
    overrides.push('<Override PartName="/word/numbering.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.numbering+xml"/>')
  }
  if (options.theme) {
    parts.push({ name: 'word/theme/theme1.xml', data: Buffer.from(themeXml) })
    rels.push(`<Relationship Id="rIdTheme" Type="${REL_NS}/theme" Target="theme/theme1.xml"/>`)
    overrides.push('<Override PartName="/word/theme/theme1.xml" ContentType="application/vnd.openxmlformats-officedocument.theme+xml"/>')
  }
  rels.push(options.extraRels || '')
  parts.push(relsPart(rels.join('')))
  parts.unshift({ name: '[Content_Types].xml', data: contentTypes(overrides.join('')) })
  return parts
}

const roundTrip = (parts: OoxmlZipPart[]): OoxmlZipPart[] => readZipParts(writeZipParts(parts))

describe('OOXML style catalog publication', () => {
  it('imports a typed canonical summary bound to the captured part checksum', () => {
    const parts = roundTrip(packageParts({ styles: stylesXml(), theme: true }))
    const summary = importStyleCatalog(parts)!
    expect(isWordStyleSummary(summary)).toBe(true)
    expect(summary.checksum).toMatch(/^sha256:[a-f0-9]{64}$/)
    expect(summary.defaultParagraphStyleId).toBe('Normal')
    expect(summary.styles.map(style => style.styleId)).toEqual(['Normal', 'Heading1', 'Justified'])
    expect(importStyleCatalog(packageParts({}))).toBeNull()
  })

  it('plans bounded edits and fails closed on cycles, collisions, dangling references and unsafe input', () => {
    const parts = roundTrip(packageParts({ styles: stylesXml() }))
    const summary = importStyleCatalog(parts)!
    const valid: WordStyleEditOp[] = [
      { op: 'defineStyle', styleId: 'CalloutBox', type: 'paragraph', name: 'Callout Box', basedOn: 'Heading1' },
      { op: 'setStyleProperty', styleId: 'CalloutBox', section: 'rPr', tag: 'w:sz', attributes: { val: '28' } },
      { op: 'removeStyleProperty', styleId: 'Heading1', section: 'rPr', tag: 'w:b' },
      { op: 'setStyleMetadata', styleId: 'Justified', name: 'Justified Text', next: null },
      { op: 'setDocDefaultProperty', section: 'rPr', tag: 'w:sz', attributes: { val: '22' } },
      { op: 'removeDocDefaultProperty', section: 'rPr', tag: 'w:color' }
    ]
    const plan = planStyleCatalogEdit(summary, valid)
    expect(isWordStyleEditPlan(plan)).toBe(true)
    expect(plan.checksum).toBe(summary.checksum)
    // Unknown style targets refuse.
    expect(() => planStyleCatalogEdit(summary,
      [{ op: 'setStyleProperty', styleId: 'Nope', section: 'rPr', tag: 'w:b', attributes: {} }])).toThrow(/not defined/)
    expect(() => planStyleCatalogEdit(summary,
      [{ op: 'setStyleMetadata', styleId: 'Nope', name: 'x' }])).toThrow(/not defined/)
    // Duplicate identifiers and UI-name (alias) collisions refuse.
    expect(() => planStyleCatalogEdit(summary,
      [{ op: 'defineStyle', styleId: 'Heading1', type: 'paragraph', name: 'Another' }])).toThrow(/already exists/)
    expect(() => planStyleCatalogEdit(summary,
      [{ op: 'defineStyle', styleId: 'Fresh', type: 'paragraph', name: 'heading 1' }])).toThrow(/collides/)
    expect(() => planStyleCatalogEdit(summary,
      [{ op: 'setStyleMetadata', styleId: 'Justified', name: 'Normal' }])).toThrow(/collides/)
    // Dangling basedOn and cycles refuse, including cycles formed mid-plan.
    expect(() => planStyleCatalogEdit(summary,
      [{ op: 'defineStyle', styleId: 'Fresh', type: 'paragraph', name: 'Fresh', basedOn: 'Nope' }])).toThrow(/undefined style/)
    expect(() => planStyleCatalogEdit(summary,
      [{ op: 'setStyleMetadata', styleId: 'Normal', basedOn: 'Heading1' }])).toThrow(/cyclic/)
    expect(() => planStyleCatalogEdit(summary, [
      { op: 'defineStyle', styleId: 'A1', type: 'paragraph', name: 'A One' },
      { op: 'defineStyle', styleId: 'A2', type: 'paragraph', name: 'A Two', basedOn: 'A1' },
      { op: 'setStyleMetadata', styleId: 'A1', basedOn: 'A2' }
    ])).toThrow(/cyclic/)
    // Unsafe identifiers and overlong plans fail structural validation.
    expect(() => planStyleCatalogEdit(summary,
      [{ op: 'defineStyle', styleId: 'bad;id', type: 'paragraph', name: 'Bad' }])).toThrow(/Invalid/)
    expect(() => planStyleCatalogEdit(summary, new Array(257).fill(valid[4]))).toThrow(/Invalid/)
    // Conflicting captured defaults are ambiguous and refuse before any edit.
    const conflict = importStyleCatalog(packageParts({
      styles: stylesXml('<w:style w:type="paragraph" w:default="1" w:styleId="OtherDefault"><w:name w:val="Other"/></w:style>')
    }))!
    expect(() => planStyleCatalogEdit(conflict, [])).toThrow(/Conflicting/)
  })

  it('compiles a plan byte-preservingly through a real ZIP and refreshes derived display', () => {
    const parts = roundTrip(packageParts({ styles: stylesXml(), theme: true }))
    const plan = planStyleCatalogEdit(importStyleCatalog(parts)!, [
      { op: 'defineStyle', styleId: 'CalloutBox', type: 'paragraph', name: 'Callout Box', basedOn: 'Heading1' },
      { op: 'defineStyle', styleId: 'EmphasisRed', type: 'character', name: 'Emphasis Red',
        runProperties: { 'w:i': {}, 'w:color': { val: '0000FF' } } },
      { op: 'setStyleProperty', styleId: 'Heading1', section: 'rPr', tag: 'w:sz', attributes: { val: '40' } },
      { op: 'removeStyleProperty', styleId: 'Heading1', section: 'rPr', tag: 'w:color' },
      { op: 'setStyleMetadata', styleId: 'Justified', name: 'Justified Text' },
      { op: 'setDocDefaultProperty', section: 'rPr', tag: 'w:sz', attributes: { val: '22' } }
    ])
    const result = compileStyleCatalogEdit(parts, plan)
    expect(result.changed).toBe(true)
    // The refreshed summary is bound to the new bytes and structurally valid.
    expect(isWordStyleSummary(result.summary)).toBe(true)
    expect(result.summary.checksum).not.toBe(plan.checksum)
    expect(result.summary.styles.map(style => style.styleId))
      .toEqual(['Normal', 'Heading1', 'Justified', 'CalloutBox', 'EmphasisRed'])
    expect(result.summary.styles.find(style => style.styleId === 'Justified')!.name).toBe('Justified Text')
    // Unknown captured XML survived the edits byte-for-byte.
    const xml = parts.find(part => part.name === 'word/styles.xml')!.data.toString()
    expect(xml).toContain('<w:customExtension w:data="keep"/>')
    expect(xml).toContain('<w:kern w:val="0"/>')
    // Derived display reflects inheritance and theme resolution only.
    expect(isWordStyleDisplay(result.display.Heading1)).toBe(true)
    expect(result.display.Heading1).toEqual({
      version: 1, bold: true, color: '111111', fontFamily: 'Cambria', fontSize: 40
    })
    // A defined child inherits the edited chain (color removal falls back to defaults).
    expect(result.display.CalloutBox).toEqual(result.display.Heading1)
    expect(result.display.Normal).toMatchObject({ color: '111111', fontSize: 22 })
    expect(result.display.Justified.alignment).toBe('justify')
    expect(wordStyleDisplayCss(result.display.Heading1)).toContain('font-size:20pt')
    // Character styles carry no paragraph display entry.
    expect(result.display.EmphasisRed).toBeUndefined()
  })

  it('refuses stale plans and keeps no-op saves byte-identical across repeated saves', () => {
    const parts = roundTrip(packageParts({ styles: stylesXml(), theme: true }))
    const summary = importStyleCatalog(parts)!
    const plan = planStyleCatalogEdit(summary,
      [{ op: 'setStyleProperty', styleId: 'Heading1', section: 'rPr', tag: 'w:sz', attributes: { val: '40' } }])
    // The captured part moved on: the planned checksum is stale.
    setStyleProperty(parts, 'Heading1', 'rPr', 'w:i', {})
    expect(() => compileStyleCatalogEdit(parts, plan)).toThrow(/stale/)
    // A no-op plan against the live part changes nothing, even through a ZIP round-trip.
    const reloaded = roundTrip(parts)
    const before = Buffer.from(reloaded.find(part => part.name === 'word/styles.xml')!.data)
    const noop = compileStyleCatalogEdit(reloaded, planStyleCatalogEdit(importStyleCatalog(reloaded)!, []))
    expect(noop.changed).toBe(false)
    expect(reloaded.find(part => part.name === 'word/styles.xml')!.data.equals(before)).toBe(true)
    expect(noop.summary.checksum).toBe(importStyleCatalog(parts)!.checksum)
    // Repeated save: the same package bytes serialize and reparse identically.
    const again = roundTrip(reloaded)
    expect(again.find(part => part.name === 'word/styles.xml')!.data.equals(before)).toBe(true)
  })

  it('compiles against Strict-namespace styles and refuses external or unsafe relationships', () => {
    const strict = packageParts({ styles: stylesXml('', STRICT_W), theme: true })
    const summary = importStyleCatalog(strict)!
    const result = compileStyleCatalogEdit(strict, planStyleCatalogEdit(summary, [
      { op: 'defineStyle', styleId: 'StrictNew', type: 'paragraph', name: 'Strict New', basedOn: 'Normal' }
    ]))
    expect(result.summary.styles.some(style => style.styleId === 'StrictNew')).toBe(true)
    expect(readStyleCatalog(strict)!.namespace).toBe(STRICT_W)
    // External/unsafe styles relationships fail closed at import and compile.
    const external = packageParts({
      extraRels: `<Relationship Id="rIdExt" Type="${REL_NS}/styles" Target="https://evil.example/x.xml" TargetMode="External"/>`
    })
    expect(() => importStyleCatalog(external)).toThrow(/External/)
    const unsafe = packageParts({
      extraRels: `<Relationship Id="rIdBad" Type="${REL_NS}/styles" Target="..\\outside.xml"/>`
    })
    expect(() => importStyleCatalog(unsafe)).toThrow(/Unsafe/)
  })
})

describe('OOXML style-inherited numbering labels', () => {
  it('derives labels from effective style chains with suppression, overrides and instance counters', () => {
    const parts = roundTrip(packageParts({ styles: stylesXml(listStyles), numbering: numberingXml }))
    const results = computeInheritedNumberingLabels(parts, [
      { styleId: 'ListNum' },                                   // 1.
      { styleId: 'ListNumSub' },                                // a) (deeper level of instance 5)
      { styleId: 'ListNum' },                                   // 2.
      { styleId: 'ListNumOff' },                                // chain numId=0 suppresses → unnumbered
      { styleId: 'ListNum', direct: { numId: 0 } },             // direct suppression wins over style
      { styleId: 'Normal' },                                    // no numbering anywhere
      { styleId: 'ListNumOff', direct: { numId: 7 } },          // direct reference wins; startOverride 10
      { direct: { numId: 5 } },                                 // default style + direct → continues instance 5
      { styleId: 'ListNumSub' }                                 // deeper level restarted by the 3. item → a)
    ])
    expect(results.map(entry => entry.label))
      .toEqual(['1.', 'a)', '2.', null, null, null, '10.', '3.', 'a)'])
    expect(results.map(entry => entry.numbering)).toEqual([
      { numId: 5, ilvl: 0 }, { numId: 5, ilvl: 1 }, { numId: 5, ilvl: 0 },
      null, null, null,
      { numId: 7, ilvl: 0 }, { numId: 5, ilvl: 0 }, { numId: 5, ilvl: 1 }
    ])
  })

  it('fails closed on dangling instances, undefined styles and invalid direct references', () => {
    const parts = roundTrip(packageParts({ styles: stylesXml(listStyles), numbering: numberingXml }))
    expect(() => computeInheritedNumberingLabels(parts, [{ direct: { numId: 99 } }])).toThrow(/not defined/)
    expect(() => computeInheritedNumberingLabels(parts, [{ direct: { numId: -1 } }])).toThrow(/Invalid/)
    expect(() => computeInheritedNumberingLabels(parts, [{ direct: { numId: 5, ilvl: 9 } }])).toThrow(/Invalid/)
    expect(() => computeInheritedNumberingLabels(parts, [{ styleId: 'Nope' }])).toThrow(/not defined/)
    // Style-numbering without a numbering part refuses rather than inventing labels.
    const noNumbering = packageParts({ styles: stylesXml(listStyles) })
    expect(() => computeInheritedNumberingLabels(noNumbering, [{ styleId: 'ListNum' }])).toThrow(/numbering part/)
    // Fully unnumbered items need no numbering part at all.
    expect(computeInheritedNumberingLabels(noNumbering, [{ styleId: 'Normal' }, {}]))
      .toEqual([{ numbering: null, label: null }, { numbering: null, label: null }])
  })

  it('keeps every unrelated part byte-identical while computing labels', () => {
    const parts = roundTrip(packageParts({ styles: stylesXml(listStyles), numbering: numberingXml, theme: true }))
    const before = new Map(parts.map(part => [part.name, Buffer.from(part.data)]))
    computeInheritedNumberingLabels(parts, [{ styleId: 'ListNum' }, { styleId: 'ListNumSub' }])
    for (const [partName, bytes] of before) {
      expect(parts.find(part => part.name === partName)!.data.equals(bytes)).toBe(true)
    }
    expect(readNumberingCatalog(parts)!.checksum).toBeTruthy()
  })
})
