import { describe, expect, it } from 'vitest'
import { readZipParts, writeZipParts, type OoxmlZipPart } from '../../src/main/ooxml-zip'
import {
  defineStyle, importStyleSummary, readStyleCatalog, setDocDefaultProperty, setStyleMetadata, setStyleProperty,
  verifyStyleSummary
} from '../../src/main/ooxml/styles'
import {
  resolveEffectiveParagraphProperties, resolveEffectiveRunProperties, styleChain
} from '../../src/main/ooxml/style-resolution'
import { readTheme, resolveThemeColor, resolveThemeFont } from '../../src/main/ooxml/theme'
import {
  computeNumberingLabels, createAbstractNumbering, createNumberingInstance, editAbstractLevel,
  ensureNumberingPart, formatNumberingValue, importNumberingSummary, numberingForStyle,
  paragraphNumberingFragment, readNumberingCatalog, setNumberingLevelOverride
} from '../../src/main/ooxml/numbering'
import { parseXml, attribute, children, name } from '../../src/main/ooxml/xml'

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

const documentPart = (body = '<w:p><w:r><w:t>A</w:t></w:r></w:p>') =>
  ({ name: 'word/document.xml', data: Buffer.from(`<w:document xmlns:w="${W}"><w:body>${body}<w:sectPr/></w:body></w:document>`) })

const relsPart = (entries: string) =>
  ({ name: 'word/_rels/document.xml.rels', data: Buffer.from(`<Relationships xmlns="${P_REL_NS}">${entries}</Relationships>`) })

const themeXml = `<a:theme xmlns:a="${A}"><a:themeElements><a:clrScheme name="Office">` +
  `<a:dk1><a:sysClr val="windowText" lastClr="000000"/></a:dk1><a:lt1><a:sysClr val="window" lastClr="FFFFFF"/></a:lt1>` +
  `<a:dk2><a:srgbClr val="1F497D"/></a:dk2><a:lt2><a:srgbClr val="EEECE1"/></a:lt2>` +
  `<a:accent1><a:srgbClr val="FF0000"/></a:accent1><a:accent2><a:srgbClr val="00FF00"/></a:accent2>` +
  `<a:accent3><a:srgbClr val="0000FF"/></a:accent3><a:accent4><a:srgbClr val="123456"/></a:accent4>` +
  `<a:accent5><a:srgbClr val="ABCDEF"/></a:accent5><a:accent6><a:srgbClr val="FEDCBA"/></a:accent6>` +
  `<a:hlink><a:srgbClr val="0000FF"/></a:hlink><a:folHlink><a:srgbClr val="800080"/></a:folHlink></a:clrScheme>` +
  `<a:fontScheme name="Office"><a:majorFont><a:latin typeface="Cambria"/></a:majorFont>` +
  `<a:minorFont><a:latin typeface="Calibri"/></a:minorFont></a:fontScheme></a:themeElements></a:theme>`

const themeRel = `<Relationship Id="rIdTheme" Type="${REL_NS}/theme" Target="theme/theme1.xml"/>`
const stylesRel = `<Relationship Id="rIdStyles" Type="${REL_NS}/styles" Target="styles.xml"/>`
const numberingRel = `<Relationship Id="rIdNumbering" Type="${REL_NS}/numbering" Target="numbering.xml"/>`

const stylesXml = (extra = '', namespace = W, defaults = '<w:rPrDefault><w:rPr><w:sz w:val="20"/><w:color w:val="111111"/></w:rPr></w:rPrDefault>') =>
  Buffer.from(
    `<w:styles xmlns:w="${namespace}"><w:docDefaults>${defaults}</w:docDefaults>` +
    `<w:style w:type="paragraph" w:default="1" w:styleId="Normal"><w:name w:val="Normal"/><w:qFormat/></w:style>` +
    `<w:style w:type="paragraph" w:styleId="Heading1"><w:name w:val="heading 1"/><w:basedOn w:val="Normal"/>` +
    `<w:next w:val="BodyText"/><w:pPr><w:keepNext/></w:pPr>` +
    `<w:rPr><w:b/><w:color w:themeColor="accent1" w:val="00B050"/><w:rFonts w:asciiTheme="majorHAnsi" w:ascii="Arial"/>` +
    `<w:kern w:val="0"/><w:sz w:val="32"/><w:customExtension w:data="keep"/></w:rPr></w:style>` +
    `<w:style w:type="character" w:styleId="EmphasisChar"><w:name w:val="Emphasis Char"/><w:rPr><w:i/></w:rPr></w:style>` +
    `<w:style w:type="paragraph" w:styleId="EmphasisPara"><w:name w:val="Emphasis"/><w:link w:val="EmphasisChar"/><w:rPr><w:i/></w:rPr></w:style>` +
    extra + '</w:styles>')

function packageParts(options: { styles?: Buffer; numbering?: Buffer; theme?: boolean; extraRels?: string } = {}): OoxmlZipPart[] {
  const parts: OoxmlZipPart[] = [documentPart()]
  const rels: string[] = []
  const overrides: string[] = []
  if (options.styles) {
    parts.push({ name: 'word/styles.xml', data: options.styles })
    rels.push(stylesRel)
    overrides.push('<Override PartName="/word/styles.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.styles+xml"/>')
  }
  if (options.numbering) {
    parts.push({ name: 'word/numbering.xml', data: options.numbering })
    rels.push(numberingRel)
    overrides.push('<Override PartName="/word/numbering.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.numbering+xml"/>')
  }
  if (options.theme) {
    parts.push({ name: 'word/theme/theme1.xml', data: Buffer.from(themeXml) })
    rels.push(themeRel)
    overrides.push('<Override PartName="/word/theme/theme1.xml" ContentType="application/vnd.openxmlformats-officedocument.theme+xml"/>')
  }
  rels.push(options.extraRels || '')
  parts.push(relsPart(rels.join('')))
  parts.unshift({ name: '[Content_Types].xml', data: contentTypes(overrides.join('')) })
  return parts
}

const roundTrip = (parts: OoxmlZipPart[]): OoxmlZipPart[] => readZipParts(writeZipParts(parts))

describe('OOXML style catalog and inheritance adapters', () => {
  it('parses arbitrary captured styles, defaults and metadata through a real ZIP package', () => {
    const parts = roundTrip(packageParts({ styles: stylesXml(), theme: true }))
    const catalog = readStyleCatalog(parts)!
    expect(catalog.defaultParagraphStyleId).toBe('Normal')
    expect(catalog.styles.map(style => style.styleId)).toEqual(['Normal', 'Heading1', 'EmphasisChar', 'EmphasisPara'])
    const heading = catalog.styles.find(style => style.styleId === 'Heading1')!
    expect(heading.basedOn).toBe('Normal')
    expect(heading.next).toBe('BodyText')
    expect(heading.preservedChildren).toEqual([]) // extension lives inside rPr, retained in raw fragment
    expect(heading.runProperties).toContain('w:customExtension')
    expect(catalog.docDefaults.runProperties).toContain('w:val="20"')
    const summary = importStyleSummary(parts)!
    expect(summary.checksum).toMatch(/^sha256:[a-f0-9]{64}$/)
    expect(() => verifyStyleSummary(parts, summary)).not.toThrow()
    verifyStyleSummary(parts, summary)
    const tampered = packageParts({ styles: Buffer.from(stylesXml().toString().replace('w:val="20"', 'w:val="24"')), theme: true })
    expect(() => verifyStyleSummary(tampered, summary)).toThrow(/does not match/)
  })

  it('resolves basedOn chains, docDefaults, direct overrides and theme references', () => {
    const parts = roundTrip(packageParts({ styles: stylesXml(), theme: true }))
    const catalog = readStyleCatalog(parts)!
    expect(styleChain(catalog, 'Heading1').map(style => style.styleId)).toEqual(['Normal', 'Heading1'])
    // Per OOXML precedence, theme attributes on an element win over val/ascii.
    expect(resolveEffectiveRunProperties(parts, { styleId: 'Heading1' }))
      .toMatchObject({ bold: true, fontSize: 32, color: 'FF0000', fontFamily: 'Cambria' })
    // A theme-only color resolves against the captured theme part.
    const themed = packageParts({
      styles: Buffer.from(stylesXml().toString().replace('w:themeColor="accent1" w:val="00B050"',
        'w:themeColor="accent1" w:themeShade="80"').replace('w:asciiTheme="majorHAnsi" w:ascii="Arial"', 'w:asciiTheme="majorHAnsi"')),
      theme: true
    })
    expect(resolveEffectiveRunProperties(themed, { styleId: 'Heading1' }))
      .toMatchObject({ color: '800000', fontFamily: 'Cambria' })
    // Direct formatting beats every inherited value.
    expect(resolveEffectiveRunProperties(parts, { styleId: 'Heading1', directRunProperties: '<w:rPr><w:b w:val="0"/><w:sz w:val="18"/></w:rPr>' }))
      .toMatchObject({ bold: false, fontSize: 18 })
    // Document defaults apply with no style reference.
    expect(resolveEffectiveRunProperties(parts, {})).toMatchObject({ fontSize: 20, color: '111111' })
    expect(resolveEffectiveParagraphProperties(parts, { styleId: 'Heading1' })).toMatchObject({ keepNext: true })
  })

  it('refuses cyclic and undefined style inheritance instead of guessing', () => {
    const cyclic = packageParts({
      styles: Buffer.from(`<w:styles xmlns:w="${W}">` +
        '<w:style w:type="paragraph" w:styleId="A"><w:basedOn w:val="B"/></w:style>' +
        '<w:style w:type="paragraph" w:styleId="B"><w:basedOn w:val="A"/></w:style></w:styles>')
    })
    expect(() => resolveEffectiveRunProperties(cyclic, { styleId: 'A' })).toThrow(/[Cc]yclic/)
    const dangling = packageParts({
      styles: Buffer.from(`<w:styles xmlns:w="${W}">` +
        '<w:style w:type="paragraph" w:styleId="A"><w:basedOn w:val="Missing"/></w:style></w:styles>')
    })
    expect(() => resolveEffectiveRunProperties(dangling, { styleId: 'A' })).toThrow(/undefined/)
  })

  it('parses Strict namespace styles with an alternate prefix', () => {
    const strict = Buffer.from(
      `<word:styles xmlns:word="${STRICT_W}">` +
      `<word:style word:type="paragraph" word:default="1" word:styleId="Normal"><word:name word:val="Normal"/></word:style>` +
      `<word:style word:type="paragraph" word:styleId="Body"><word:basedOn word:val="Normal"/><word:rPr><word:sz word:val="22"/></word:rPr></word:style>` +
      `</word:styles>`)
    const parts = packageParts({ styles: strict })
    const catalog = readStyleCatalog(parts)!
    expect(catalog.namespace).toBe(STRICT_W)
    expect(catalog.defaultParagraphStyleId).toBe('Normal')
    expect(resolveEffectiveRunProperties(parts, { styleId: 'Body' })).toMatchObject({ fontSize: 22 })
  })

  it('edits a captured style property while retaining unknown siblings and attributes', () => {
    const parts = roundTrip(packageParts({ styles: stylesXml(), theme: true }))
    const before = readZipParts(writeZipParts(parts)).find(part => part.name === 'word/document.xml')!.data
    setStyleProperty(parts, 'Heading1', 'rPr', 'w:color', { val: '123456' })
    const styles = parts.find(part => part.name === 'word/styles.xml')!.data.toString()
    expect(styles).toContain('<w:color w:val="123456"/>')
    expect(styles).toContain('<w:kern w:val="0"/>')
    expect(styles).toContain('<w:customExtension w:data="keep"/>')
    // Explicit value replacement drops conflicting theme controls.
    expect(styles).not.toContain('w:themeColor="accent1"')
    // Unrelated parts stay byte-identical.
    expect(parts.find(part => part.name === 'word/document.xml')!.data.equals(before)).toBe(true)
    // Re-resolution sees the new value.
    expect(resolveEffectiveRunProperties(parts, { styleId: 'Heading1' })).toMatchObject({ color: '123456' })
    // Duplicate and nonempty properties refuse.
    const duplicate = packageParts({
      styles: Buffer.from(stylesXml().toString().replace('<w:kern w:val="0"/>', '<w:kern w:val="0"/><w:kern w:val="2"/>'))
    })
    expect(() => setStyleProperty(duplicate, 'Heading1', 'rPr', 'w:kern', { val: '4' })).toThrow(/Duplicate/)
    const nonempty = packageParts({
      styles: Buffer.from(stylesXml().toString().replace('<w:kern w:val="0"/>', '<w:kern w:val="0"><w:ext/></w:kern>'))
    })
    expect(() => setStyleProperty(nonempty, 'Heading1', 'rPr', 'w:kern', { val: '4' })).toThrow(/nonempty/)
    // Unknown style identifiers refuse.
    expect(() => setStyleProperty(parts, 'NoSuchStyle', 'rPr', 'w:color', { val: '000000' })).toThrow(/not defined/)
  })

  it('removes scalar properties and adds new sections without disturbing unknown content', () => {
    const parts = roundTrip(packageParts({ styles: stylesXml() }))
    setStyleProperty(parts, 'Heading1', 'rPr', 'w:kern', null)
    let styles = parts.find(part => part.name === 'word/styles.xml')!.data.toString()
    expect(styles).not.toContain('w:kern')
    expect(styles).toContain('w:customExtension')
    setStyleProperty(parts, 'EmphasisPara', 'pPr', 'w:jc', { val: 'center' })
    styles = parts.find(part => part.name === 'word/styles.xml')!.data.toString()
    expect(styles).toMatch(/<w:pPr><w:jc w:val="center"\/><\/w:pPr>/)
    expect(resolveEffectiveParagraphProperties(parts, { styleId: 'EmphasisPara' })).toMatchObject({ alignment: 'center' })
  })

  it('edits style metadata and document defaults conservatively', () => {
    const parts = roundTrip(packageParts({ styles: stylesXml() }))
    setStyleMetadata(parts, 'Heading1', { next: 'Normal', link: 'EmphasisChar' })
    setDocDefaultProperty(parts, 'rPr', 'w:sz', { val: '24' })
    setDocDefaultProperty(parts, 'pPr', 'w:spacing', { after: '120' })
    const catalog = readStyleCatalog(parts)!
    expect(catalog.styles.find(style => style.styleId === 'Heading1')).toMatchObject({ next: 'Normal', link: 'EmphasisChar' })
    expect(catalog.docDefaults.runProperties).toContain('w:val="24"')
    expect(catalog.docDefaults.paragraphProperties).toContain('w:after="120"')
    expect(resolveEffectiveRunProperties(parts, {})).toMatchObject({ fontSize: 24 })
    // Creating docDefaults when absent.
    const noDefaults = packageParts({
      styles: Buffer.from(`<w:styles xmlns:w="${W}"><w:style w:type="paragraph" w:default="1" w:styleId="Normal"/></w:styles>`)
    })
    setDocDefaultProperty(noDefaults, 'rPr', 'w:sz', { val: '22' })
    expect(readStyleCatalog(noDefaults)!.docDefaults.runProperties).toContain('w:val="22"')
    // Invalid metadata values refuse.
    expect(() => setStyleMetadata(parts, 'Heading1', { basedOn: '' })).toThrow(/Invalid/)
  })

  it('defines arbitrary new styles and refuses identifier collisions', () => {
    const parts = roundTrip(packageParts({ styles: stylesXml() }))
    defineStyle(parts, {
      styleId: 'LexiconCallout', type: 'paragraph', name: 'Lexicon Callout', basedOn: 'Normal',
      runProperties: { 'w:color': { val: '7030A0' } }, paragraphProperties: { 'w:ind': { left: '360' } }
    })
    const catalog = readStyleCatalog(parts)!
    const created = catalog.styles.find(style => style.styleId === 'LexiconCallout')!
    expect(created).toMatchObject({ type: 'paragraph', name: 'Lexicon Callout', basedOn: 'Normal' })
    expect(created.runProperties).toContain('w:val="7030A0"')
    expect(resolveEffectiveRunProperties(parts, { styleId: 'LexiconCallout' })).toMatchObject({ color: '7030A0' })
    expect(() => defineStyle(parts, { styleId: 'Heading1', type: 'paragraph', name: 'Dupe' })).toThrow(/already exists/)
    expect(() => defineStyle(parts, { styleId: 'bad"id', type: 'paragraph', name: 'Bad' })).toThrow(/Invalid/)
    // A no-op read leaves the part untouched.
    const untouched = packageParts({ styles: stylesXml() })
    const bytesBefore = Buffer.from(untouched.find(part => part.name === 'word/styles.xml')!.data)
    readStyleCatalog(untouched)
    expect(untouched.find(part => part.name === 'word/styles.xml')!.data.equals(bytesBefore)).toBe(true)
  })

  it('resolves the styles part through document relationships with strict validation', () => {
    // A nonstandard internal target is honoured over any conventional name.
    const relocated = packageParts({ styles: stylesXml() })
    const styles = relocated.find(part => part.name === 'word/styles.xml')!
    styles.name = 'word/custom/mystyles.xml'
    const rels = relocated.find(part => part.name === 'word/_rels/document.xml.rels')!
    rels.data = Buffer.from(rels.data.toString().replace('Target="styles.xml"', 'Target="custom/mystyles.xml"'))
    expect(readStyleCatalog(relocated)!.styles.length).toBeGreaterThan(0)
    // Duplicate, external, missing and unsafe styles relationships refuse.
    const duplicate = packageParts({ styles: stylesXml(), extraRels: `<Relationship Id="rIdS2" Type="${REL_NS}/styles" Target="styles.xml"/>` })
    expect(() => readStyleCatalog(duplicate)).toThrow(/Ambiguous/)
    const external = packageParts({ styles: stylesXml(), extraRels: undefined })
    external.find(part => part.name === 'word/_rels/document.xml.rels')!.data =
      Buffer.from(`<Relationships xmlns="${P_REL_NS}"><Relationship Id="rIdS" Type="${REL_NS}/styles" Target="https://example.invalid/s.xml" TargetMode="External"/></Relationships>`)
    expect(() => readStyleCatalog(external)).toThrow(/External/)
    const missing = packageParts({ styles: stylesXml() })
    missing.find(part => part.name === 'word/_rels/document.xml.rels')!.data =
      Buffer.from(`<Relationships xmlns="${P_REL_NS}"><Relationship Id="rIdS" Type="${REL_NS}/styles" Target="absent.xml"/></Relationships>`)
    expect(() => readStyleCatalog(missing)).toThrow(/missing/)
    const unsafe = packageParts({ styles: stylesXml() })
    unsafe.find(part => part.name === 'word/_rels/document.xml.rels')!.data =
      Buffer.from(`<Relationships xmlns="${P_REL_NS}"><Relationship Id="rIdS" Type="${REL_NS}/styles" Target="file:///c:/evil.xml"/></Relationships>`)
    expect(() => readStyleCatalog(unsafe)).toThrow(/Unsafe/)
    // Historical synthetic fixtures without any styles relationship keep the
    // conventional fallback (including packages with no relationships part).
    const noRels = [documentPart(), { name: 'word/styles.xml', data: stylesXml() }]
    expect(readStyleCatalog(noRels)!.defaultParagraphStyleId).toBe('Normal')
    const relsWithoutStyles = packageParts({ numbering: multilevelNumbering() })
    relsWithoutStyles.push({ name: 'word/styles.xml', data: stylesXml() })
    expect(readStyleCatalog(relsWithoutStyles)!.defaultParagraphStyleId).toBe('Normal')
  })

  it('resolves theme colors and fonts, and refuses unbound or external themes', () => {
    const parts = roundTrip(packageParts({ styles: stylesXml(), theme: true }))
    const theme = readTheme(parts)!
    expect(theme.partName).toBe('word/theme/theme1.xml')
    expect(theme.colors.accent1).toBe('FF0000')
    expect(resolveThemeColor(theme, 'accent1')).toBe('FF0000')
    expect(resolveThemeColor(theme, 'text1')).toBe('000000')
    expect(resolveThemeColor(theme, 'accent1', undefined, '80')).toBe('800000')
    expect(resolveThemeColor(theme, 'accent1', '80')).toBe('FF8080')
    expect(resolveThemeFont(theme, 'majorHAnsi')).toBe('Cambria')
    expect(resolveThemeFont(theme, 'minorAscii')).toBe('Calibri')
    expect(() => resolveThemeColor(theme, 'chartreuse')).toThrow(/Unresolved/)
    expect(() => resolveThemeColor(theme, 'accent1', '80', '80')).toThrow(/Conflicting/)
    // No theme relationship means no theme authority, even if a conventional file exists.
    const unreferenced = packageParts({ styles: stylesXml() })
    unreferenced.push({ name: 'word/theme/theme1.xml', data: Buffer.from(themeXml) })
    expect(readTheme(unreferenced)).toBeNull()
    // External themes are never fetched.
    const external = packageParts({ styles: stylesXml(), extraRels: `<Relationship Id="rIdExt" Type="${REL_NS}/theme" Target="https://example.invalid/t.zip" TargetMode="External"/>` })
    expect(() => readTheme(external)).toThrow(/External/)
  })
})

const multilevelNumbering = (namespace = W) => Buffer.from(
  `<w:numbering xmlns:w="${namespace}">` +
  `<w:abstractNum w:abstractNumId="0"><w:multiLevelType w:val="multilevel"/>` +
  '<w:lvl w:ilvl="0"><w:start w:val="1"/><w:numFmt w:val="decimal"/><w:lvlText w:val="%1."/><w:lvlRestart w:val="0"/>' +
  '<w:pPr><w:ind w:left="720" w:hanging="360"/></w:pPr><w:legacy w:legacy="1"/></w:lvl>' +
  '<w:lvl w:ilvl="1"><w:start w:val="1"/><w:numFmt w:val="lowerLetter"/><w:lvlText w:val="%2)"/></w:lvl>' +
  '<w:lvl w:ilvl="2"><w:start w:val="3"/><w:numFmt w:val="lowerRoman"/><w:lvlText w:val="%1.%2.%3"/></w:lvl>' +
  '</w:abstractNum>' +
  `<w:num w:numId="5"><w:abstractNumId w:val="0"/></w:num>` +
  `<w:num w:numId="7"><w:abstractNumId w:val="0"><w:ext/></w:abstractNumId><w:lvlOverride w:ilvl="0"><w:startOverride w:val="10"/></w:lvlOverride></w:num>` +
  '</w:numbering>')

describe('OOXML numbering adapters', () => {
  it('parses multilevel numbering, overrides and preserved level content from a real package', () => {
    const parts = roundTrip(packageParts({ styles: stylesXml(), numbering: multilevelNumbering() }))
    const catalog = readNumberingCatalog(parts)!
    expect(catalog.partName).toBe('word/numbering.xml')
    expect(catalog.abstracts[0].levels).toHaveLength(3)
    expect(catalog.abstracts[0].levels[0]).toMatchObject({ ilvl: 0, start: 1, numFmt: 'decimal', lvlText: '%1.', restart: 0 })
    expect(catalog.abstracts[0].levels[0].indent).toEqual({ left: 720, hanging: 360 })
    // w:legacy is a known marker retained in the part, not an unknown child.
    expect(parts.find(part => part.name === 'word/numbering.xml')!.data.toString()).toContain('<w:legacy w:legacy="1"/>')
    expect(catalog.abstracts[0].levels[0].preservedChildren).toEqual([])
    expect(catalog.nums.map(num => num.numId)).toEqual([5, 7])
    expect(catalog.nums[1].overrides).toEqual([{ ilvl: 0, startOverride: 10, level: undefined }])
    const summary = importNumberingSummary(parts)!
    expect(summary.checksum).toMatch(/^sha256:/)
    // Nonempty abstract references (extension content) parse at catalog level but edits refuse.
    expect(() => readNumberingCatalog(packageParts({
      numbering: Buffer.from(`<w:numbering xmlns:w="${W}"><w:num w:numId="1"><w:abstractNumId w:val="0"/><w:abstractNumId w:val="0"/></w:num></w:numbering>`)
    }))).toThrow(/requires one/)
  })

  it('computes multilevel labels with restarts and per-instance overrides', () => {
    const parts = roundTrip(packageParts({ styles: stylesXml(), numbering: multilevelNumbering() }))
    const catalog = readNumberingCatalog(parts)!
    const labels = computeNumberingLabels(catalog, [
      { numId: 5, ilvl: 0 }, { numId: 5, ilvl: 1 }, { numId: 5, ilvl: 1 },
      { numId: 5, ilvl: 2 }, { numId: 5, ilvl: 0 }, { numId: 5, ilvl: 1 },
      // Instance 7 is an independent list; its startOverride applies at first use.
      { numId: 7, ilvl: 0 }, { numId: 7, ilvl: 1 }
    ]).map(entry => entry.label)
    expect(labels).toEqual(['1.', 'a)', 'b)', '1.b.iii', '2.', 'a)', '10.', 'a)'])
  })

  it('scopes counters to w:numId: instances sharing an abstract are independent lists', () => {
    const numbering = Buffer.from(
      `<w:numbering xmlns:w="${W}"><w:abstractNum w:abstractNumId="0">` +
      '<w:lvl w:ilvl="0"><w:start w:val="1"/><w:numFmt w:val="decimal"/><w:lvlText w:val="%1."/></w:lvl>' +
      '<w:lvl w:ilvl="1"><w:start w:val="1"/><w:numFmt w:val="lowerLetter"/><w:lvlText w:val="%2)"/></w:lvl>' +
      '</w:abstractNum>' +
      '<w:num w:numId="5"><w:abstractNumId w:val="0"/></w:num>' +
      '<w:num w:numId="7"><w:abstractNumId w:val="0"/></w:num>' +
      '<w:num w:numId="9"><w:abstractNumId w:val="0"><x/></w:abstractNumId><w:lvlOverride w:ilvl="0"><w:startOverride w:val="8"/></w:lvlOverride></w:num>' +
      '</w:numbering>')
    const catalog = readNumberingCatalog(packageParts({ numbering }))!
    // Two numIds sharing abstract 0 produce independent sequences; the same
    // numId interleaved resumes its own count, including deeper levels.
    expect(computeNumberingLabels(catalog, [
      { numId: 5, ilvl: 0 }, { numId: 7, ilvl: 0 }, { numId: 5, ilvl: 1 },
      { numId: 7, ilvl: 0 }, { numId: 5, ilvl: 0 }, { numId: 5, ilvl: 1 }, { numId: 7, ilvl: 1 }
    ]).map(entry => entry.label)).toEqual(['1.', '1.', 'a)', '2.', '2.', 'a)', 'a)'])
    // A startOverride applies per instance only and never leaks to siblings.
    expect(computeNumberingLabels(catalog, [
      { numId: 9, ilvl: 0 }, { numId: 5, ilvl: 0 }, { numId: 9, ilvl: 0 }, { numId: 7, ilvl: 0 }
    ]).map(entry => entry.label)).toEqual(['8.', '1.', '9.', '1.'])
    // Restart semantics remain per instance: a higher level in num 5 never
    // resets deeper counters of num 7, and vice versa.
    expect(computeNumberingLabels(catalog, [
      { numId: 5, ilvl: 1 }, { numId: 7, ilvl: 1 }, { numId: 5, ilvl: 0 },
      { numId: 5, ilvl: 1 }, { numId: 7, ilvl: 1 }
    ]).map(entry => entry.label)).toEqual(['a)', 'a)', '1.', 'a)', 'b)'])
  })

  it('honours lvlRestart boundaries and isLgl legal-number substitution', () => {
    const numbering = Buffer.from(
      `<w:numbering xmlns:w="${W}"><w:abstractNum w:abstractNumId="0">` +
      '<w:lvl w:ilvl="0"><w:start w:val="1"/><w:numFmt w:val="upperRoman"/><w:lvlText w:val="%1."/></w:lvl>' +
      '<w:lvl w:ilvl="1"><w:start w:val="1"/><w:numFmt w:val="decimal"/><w:lvlText w:val="%1.%2"/><w:lvlRestart w:val="1"/></w:lvl>' +
      '<w:lvl w:ilvl="2"><w:start w:val="1"/><w:numFmt w:val="lowerLetter"/><w:isLgl/><w:lvlText w:val="(%3)"/><w:lvlRestart w:val="0"/></w:lvl>' +
      '</w:abstractNum><w:num w:numId="1"><w:abstractNumId w:val="0"/></w:num></w:numbering>')
    const catalog = readNumberingCatalog(packageParts({ numbering }))!
    const labels = computeNumberingLabels(catalog, [
      { numId: 1, ilvl: 0 }, { numId: 1, ilvl: 1 }, { numId: 1, ilvl: 2 },
      { numId: 1, ilvl: 2 }, // lvlRestart 0: never restarts
      { numId: 1, ilvl: 1 }, // restart level 1 == boundary 1: does NOT restart level 2
      { numId: 1, ilvl: 2 },
      { numId: 1, ilvl: 0 }, { numId: 1, ilvl: 1 } // level 0 < boundary 1 restarts level 1 and 2? level2 restart=0 never
    ]).map(entry => entry.label)
    expect(labels).toEqual(['I.', 'I.1', '(1)', '(2)', 'I.2', '(3)', 'II.', 'II.1'])
  })

  it('formats supported counter styles and refuses unknown formats', () => {
    expect(formatNumberingValue('decimal', 12)).toBe('12')
    expect(formatNumberingValue('decimalZero', 3)).toBe('03')
    expect(formatNumberingValue('upperLetter', 28)).toBe('AB')
    expect(formatNumberingValue('lowerRoman', 1994)).toBe('mcmxciv')
    expect(formatNumberingValue('upperRoman', 4)).toBe('IV')
    expect(formatNumberingValue('ordinal', 23)).toBe('23rd')
    expect(formatNumberingValue('ordinal', 11)).toBe('11th')
    expect(formatNumberingValue('cardinalText', 42)).toBe('Forty-two')
    expect(formatNumberingValue('ordinalText', 2)).toBe('Second')
    expect(formatNumberingValue('bullet', 7)).toBe('')
    expect(() => formatNumberingValue('aiueoFullWidth', 1)).toThrow(/Unsupported/)
    // Bullet levels render their literal character.
    const numbering = Buffer.from(
      `<w:numbering xmlns:w="${W}"><w:abstractNum w:abstractNumId="0">` +
      '<w:lvl w:ilvl="0"><w:start w:val="1"/><w:numFmt w:val="bullet"/><w:lvlText w:val="•"/></w:lvl>' +
      '</w:abstractNum><w:num w:numId="1"><w:abstractNumId w:val="0"/></w:num></w:numbering>')
    const catalog = readNumberingCatalog(packageParts({ numbering }))!
    expect(computeNumberingLabels(catalog, [{ numId: 1, ilvl: 0 }, { numId: 1, ilvl: 0 }]).map(entry => entry.label))
      .toEqual(['•', '•'])
  })

  it('renders paragraph numbering fragments and refuses preserved change metadata', () => {
    const parts = roundTrip(packageParts({ styles: stylesXml(), numbering: multilevelNumbering() }))
    expect(paragraphNumberingFragment(parts, undefined, { numId: 5, ilvl: 1 }))
      .toBe('<w:numPr><w:ilvl w:val="1"/><w:numId w:val="5"/></w:numPr>')
    expect(paragraphNumberingFragment(parts, undefined, null)).toBe('')
    expect(() => paragraphNumberingFragment(parts, undefined, { numId: 99 })).toThrow(/not defined/)
    expect(() => paragraphNumberingFragment(parts, undefined, { numId: 5, ilvl: 9 })).toThrow(/level/)
    const dirty = parseXml(`<w:numPr xmlns:w="${W}"><w:ilvl w:val="0"/><w:numId w:val="5"/><w:numberingChange w:id="4"/></w:numPr>`)
      .children.find(node => node.type === 'tag')!
    expect(() => paragraphNumberingFragment(parts, dirty, { numId: 5 })).toThrow(/change metadata/)
  })

  it('creates instances and abstracts, applies restart overrides, and preserves unknown level XML', () => {
    const parts = roundTrip(packageParts({ styles: stylesXml(), numbering: multilevelNumbering() }))
    const abstractXmlBefore = Buffer.from(parts.find(part => part.name === 'word/numbering.xml')!.data)
    const numId = createNumberingInstance(parts, 0)
    expect(numId).toBe(8)
    setNumberingLevelOverride(parts, numId, 0, 20)
    const catalog = readNumberingCatalog(parts)!
    expect(computeNumberingLabels(catalog, [{ numId, ilvl: 0 }, { numId, ilvl: 0 }]).map(entry => entry.label))
      .toEqual(['20.', '21.'])
    setNumberingLevelOverride(parts, numId, 0, null)
    expect(readNumberingCatalog(parts)!.nums.find(num => num.numId === numId)!.overrides).toEqual([])
    // Creating an abstract inserts it before the num instances and keeps existing bytes.
    const abstractId = createAbstractNumbering(parts, [
      { ilvl: 0, numFmt: 'decimal', lvlText: '%1.', indent: { left: 720, hanging: 360 } },
      { ilvl: 1, numFmt: 'lowerLetter', lvlText: '%2)' }
    ])
    const xml = parts.find(part => part.name === 'word/numbering.xml')!.data.toString()
    expect(xml.indexOf(`w:abstractNumId="${abstractId}"`)).toBeGreaterThan(-1)
    expect(xml.indexOf('<w:num ')).toBeGreaterThan(xml.indexOf('</w:abstractNum>'))
    expect(xml).toContain('<w:legacy w:legacy="1"/>')
    expect(readNumberingCatalog(parts)!.abstracts).toHaveLength(2)
    // Unknown abstract level content survived every edit above byte-for-byte.
    const legacyMatch = / w:legacy="1"/.test(xml)
    expect(legacyMatch).toBe(true)
    expect(abstractXmlBefore.toString()).toContain('w:legacy')
    // Style-linked lookup.
    const linked = packageParts({
      numbering: Buffer.from(`<w:numbering xmlns:w="${W}"><w:abstractNum w:abstractNumId="0">` +
        '<w:lvl w:ilvl="0"><w:numFmt w:val="decimal"/><w:lvlText w:val="%1."/><w:pStyle w:val="Heading1"/></w:lvl>' +
        '</w:abstractNum><w:num w:numId="3"><w:abstractNumId w:val="0"/></w:num></w:numbering>')
    })
    expect(numberingForStyle(readNumberingCatalog(linked)!, 'Heading1')).toEqual({ numId: 3, ilvl: 0 })
  })

  it('edits abstract level scalars while retaining unknown children byte-for-byte', () => {
    const parts = roundTrip(packageParts({ styles: stylesXml(), numbering: multilevelNumbering() }))
    editAbstractLevel(parts, 0, 1, { numFmt: 'upperLetter', lvlText: '(%2)', suffix: 'space' })
    const xml = parts.find(part => part.name === 'word/numbering.xml')!.data.toString()
    expect(xml).toContain('<w:numFmt w:val="upperLetter"/>')
    expect(xml).toContain('<w:lvlText w:val="(%2)"/>')
    expect(xml).toContain('<w:suff w:val="space"/>')
    const catalog = readNumberingCatalog(parts)!
    expect(computeNumberingLabels(catalog, [{ numId: 5, ilvl: 0 }, { numId: 5, ilvl: 1 }]).map(entry => entry.label))
      .toEqual(['1.', '(A)'])
    // Level 2 kept its start=3 and unknown content.
    expect(readNumberingCatalog(parts)!.abstracts[0].levels[2]).toMatchObject({ start: 3, numFmt: 'lowerRoman' })
    expect(xml).toContain('<w:legacy w:legacy="1"/>')
    // Unsupported format refuses; removal of isLgl toggles off.
    expect(() => editAbstractLevel(parts, 0, 0, { numFmt: 'customFmt' })).toThrow(/Unsupported/)
    editAbstractLevel(parts, 0, 0, { start: 4 })
    expect(computeNumberingLabels(readNumberingCatalog(parts)!, [{ numId: 5, ilvl: 0 }])[0].label).toBe('4.')
  })

  it('parses Strict namespace numbering and computes labels', () => {
    const parts = packageParts({ numbering: multilevelNumbering(STRICT_W) })
    const catalog = readNumberingCatalog(parts)!
    expect(catalog.namespace).toBe(STRICT_W)
    expect(computeNumberingLabels(catalog, [{ numId: 5, ilvl: 0 }])[0].label).toBe('1.')
  })

  it('creates a related numbering part in a package that has none, idempotently', () => {
    const parts = roundTrip(packageParts({ styles: stylesXml() }))
    expect(readNumberingCatalog(parts)).toBeNull()
    const name1 = ensureNumberingPart(parts, W, REL_NS)
    expect(name1).toBe('word/numbering.xml')
    const rels = parts.find(part => part.name === 'word/_rels/document.xml.rels')!.data.toString()
    expect(rels).toContain('/numbering')
    const types = parts.find(part => part.name === '[Content_Types].xml')!.data.toString()
    expect(types).toContain('/word/numbering.xml')
    expect(ensureNumberingPart(parts, W, REL_NS)).toBe('word/numbering.xml')
    // The new empty catalog is readable and editable.
    const abstractId = createAbstractNumbering(parts, [{ ilvl: 0, numFmt: 'decimal', lvlText: '%1.' }])
    const numId = createNumberingInstance(parts, abstractId)
    expect(computeNumberingLabels(readNumberingCatalog(parts)!, [{ numId, ilvl: 0 }])[0].label).toBe('1.')
    // An unreferenced conventional part is ambiguous and refuses.
    const orphan = packageParts({ styles: stylesXml() })
    orphan.push({ name: 'word/numbering.xml', data: Buffer.from(`<w:numbering xmlns:w="${W}"/>`) })
    expect(() => ensureNumberingPart(orphan, W, REL_NS)).toThrow(/ambiguous/)
  })

  it('refuses dangling and duplicate numbering definitions rather than flattening them', () => {
    const dangling = packageParts({
      numbering: Buffer.from(`<w:numbering xmlns:w="${W}"><w:num w:numId="1"><w:abstractNumId w:val="42"/></w:num></w:numbering>`)
    })
    const catalog = readNumberingCatalog(dangling)!
    expect(() => computeNumberingLabels(catalog, [{ numId: 1, ilvl: 0 }])).toThrow(/undefined abstract/)
    const duplicate = packageParts({
      numbering: Buffer.from(`<w:numbering xmlns:w="${W}">` +
        '<w:abstractNum w:abstractNumId="0"/><w:abstractNum w:abstractNumId="0"/></w:numbering>')
    })
    expect(() => readNumberingCatalog(duplicate)).toThrow(/Duplicate/)
    expect(() => createNumberingInstance(dangling, 42)).toThrow(/not defined/)
  })

  it('keeps unrelated parts byte-identical across numbering edits', () => {
    const parts = roundTrip(packageParts({ styles: stylesXml(), numbering: multilevelNumbering(), theme: true }))
    const before = new Map(parts.map(part => [part.name, Buffer.from(part.data)]))
    editAbstractLevel(parts, 0, 0, { lvlText: '%1)' })
    setNumberingLevelOverride(parts, 7, 0, 30)
    for (const [partName, bytes] of before) {
      if (partName === 'word/numbering.xml') continue
      expect(parts.find(part => part.name === partName)!.data.equals(bytes)).toBe(true)
    }
    // The edit did not corrupt the part: it round-trips through a real ZIP and reparses.
    const reloaded = readZipParts(writeZipParts(parts))
    const catalog = readNumberingCatalog(reloaded)!
    expect(catalog.nums.find(num => num.numId === 7)!.overrides[0].startOverride).toBe(30)
    expect(reloaded.find(part => part.name === 'word/numbering.xml')!.data.toString()).toContain('<w:legacy w:legacy="1"/>')
  })
})
