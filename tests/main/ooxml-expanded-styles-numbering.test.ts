import { describe, expect, it } from 'vitest'
import { readZipParts, writeZipParts, type OoxmlZipPart } from '../../src/main/ooxml-zip'
import {
  defineStyle, linkStyles, readStyleCatalog, setStyleProperty, validateStylePropertyEdit
} from '../../src/main/ooxml/styles'
import {
  readTheme, resolveThemeColor, resolveThemeFont, setThemeColorSlot, setThemeFont, THEME_COLOR_SLOTS,
  validateThemeAuthoringRegion
} from '../../src/main/ooxml/theme'
import {
  computeInheritedNumberingLabels, computeNumberingLabels, createAbstractNumbering, createNumberingInstance,
  editAbstractLevel, importNumberingSummary, numberingForStyle, readNumberingCatalog, setNumberingContinuation,
  setNumberingLevelOverride, setNumberingLevelStyleLink, setNumberingOverrideLevel
} from '../../src/main/ooxml/numbering'
import {
  buildLinkStylesOp, buildNumberingContinuationOp, buildNumberingLevelOverrideOp, buildNumberingOverrideLevelOp,
  buildNumberingStyleLinkOp, buildRemoveStylePropertyOp, buildStylePropertyOp, buildThemeColorOp, buildThemeFontOp,
  isWordNumberingLevelSpec, isWordStyleAuthoringOp, isWordStyleAuthoringPlan, isWordStyleAuthoringRequest
} from '../../src/shared/ooxml-style-authoring'
import { isWordStyleEditPlan } from '../../src/shared/ooxml-style-edit'
import { isOoxmlMutationDomainRequest } from '../../src/shared/ooxml-mutation'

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

/**
 * A schema-complete DrawingML theme, matching what Word itself emits: all twelve
 * `CT_ColorScheme` palette slots in schema order, both `CT_FontScheme`
 * collections with mandatory `latin`/`ea`/`cs` scripts (plus an optional
 * script-specific `a:font`), a required `a:fmtScheme`, and a trailing unknown
 * `a:extLst` that authoring must preserve byte-for-byte.
 */
const fmtSchemeXml = `<a:fmtScheme name="Office">` +
  `<a:fillStyleLst><a:solidFill><a:schemeClr val="phClr"/></a:solidFill>` +
  `<a:solidFill><a:schemeClr val="phClr"/></a:solidFill>` +
  `<a:solidFill><a:schemeClr val="phClr"/></a:solidFill></a:fillStyleLst>` +
  `<a:lnStyleLst><a:ln w="9525" cap="flat" cmpd="sng" algn="ctr"><a:solidFill><a:schemeClr val="phClr"/></a:solidFill>` +
  `<a:prstDash val="solid"/></a:ln><a:ln w="25400" cap="flat" cmpd="sng" algn="ctr"><a:solidFill><a:schemeClr val="phClr"/></a:solidFill>` +
  `<a:prstDash val="solid"/></a:ln><a:ln w="38100" cap="flat" cmpd="sng" algn="ctr"><a:solidFill><a:schemeClr val="phClr"/></a:solidFill>` +
  `<a:prstDash val="solid"/></a:ln></a:lnStyleLst>` +
  `<a:effectStyleLst><a:effectStyle><a:effectLst/></a:effectStyle><a:effectStyle><a:effectLst/></a:effectStyle>` +
  `<a:effectStyle><a:effectLst/></a:effectStyle></a:effectStyleLst>` +
  `<a:bgFillStyleLst><a:solidFill><a:schemeClr val="phClr"/></a:solidFill>` +
  `<a:solidFill><a:schemeClr val="phClr"/></a:solidFill>` +
  `<a:solidFill><a:schemeClr val="phClr"/></a:solidFill></a:bgFillStyleLst>` +
  `</a:fmtScheme>`

const themeXml = `<a:theme xmlns:a="${A}"><a:themeElements><a:clrScheme name="Office">` +
  `<a:dk1><a:sysClr val="windowText" lastClr="000000"/></a:dk1><a:lt1><a:sysClr val="window" lastClr="FFFFFF"/></a:lt1>` +
  `<a:dk2><a:srgbClr val="1F497D"/></a:dk2><a:lt2><a:srgbClr val="EEECE1"/></a:lt2>` +
  `<a:accent1><a:srgbClr val="FF0000"/></a:accent1><a:accent2><a:srgbClr val="00FF00"/></a:accent2>` +
  `<a:accent3><a:srgbClr val="0000FF"/></a:accent3><a:accent4><a:srgbClr val="123456"/></a:accent4>` +
  `<a:accent5><a:srgbClr val="ABCDEF"/></a:accent5><a:accent6><a:srgbClr val="FEDCBA"/></a:accent6>` +
  `<a:hlink><a:srgbClr val="0000FF"/></a:hlink><a:folHlink><a:srgbClr val="800080"/></a:folHlink></a:clrScheme>` +
  `<a:fontScheme name="Office"><a:majorFont><a:latin typeface="Cambria"/><a:ea typeface=""/><a:cs typeface=""/>` +
  `<a:font script="Jpan" typeface="MS Mincho"/></a:majorFont>` +
  `<a:minorFont><a:latin typeface="Calibri"/><a:ea typeface=""/><a:cs typeface=""/></a:minorFont></a:fontScheme>` +
  fmtSchemeXml +
  `<a:extLst><a:ext uri="{UNKNOWN}"><x:custom xmlns:x="urn:x" keep="1"/></a:ext></a:extLst></a:themeElements></a:theme>`

/**
 * The element structure and attribute values of a real Word-authored theme,
 * extracted verbatim from `word/theme/theme1.xml` of a Word-generated `.docx`
 * (`node_modules/mammoth/test/test-data/tables.docx`); only whitespace was
 * reflowed for readability. It is the authoritative reference for the required
 * DrawingML shape: `a:objectDefaults`/`a:extraClrSchemeLst` are siblings of
 * `a:themeElements` (not children), each font collection carries mandatory
 * `latin`/`ea`/`cs` — with Word emitting `typeface=""` for unset scripts —
 * followed by optional `a:font` entries, and the palette is the twelve slots in
 * schema order.
 */
const wordAuthoredThemeXml =
  `<a:theme xmlns:a="${A}" name="Office Theme"><a:themeElements>` +
  `<a:clrScheme name="Office">` +
  `<a:dk1><a:sysClr val="windowText" lastClr="000000"/></a:dk1><a:lt1><a:sysClr val="window" lastClr="FFFFFF"/></a:lt1>` +
  `<a:dk2><a:srgbClr val="1F497D"/></a:dk2><a:lt2><a:srgbClr val="EEECE1"/></a:lt2>` +
  `<a:accent1><a:srgbClr val="4F81BD"/></a:accent1><a:accent2><a:srgbClr val="C0504D"/></a:accent2>` +
  `<a:accent3><a:srgbClr val="9BBB59"/></a:accent3><a:accent4><a:srgbClr val="8064A2"/></a:accent4>` +
  `<a:accent5><a:srgbClr val="4BACC6"/></a:accent5><a:accent6><a:srgbClr val="F79646"/></a:accent6>` +
  `<a:hlink><a:srgbClr val="0000FF"/></a:hlink><a:folHlink><a:srgbClr val="800080"/></a:folHlink></a:clrScheme>` +
  `<a:fontScheme name="Office"><a:majorFont><a:latin typeface="Cambria"/><a:ea typeface=""/><a:cs typeface=""/>` +
  `<a:font script="Jpan" typeface="ＭＳ ゴシック"/><a:font script="Hang" typeface="맑은 고딕"/><a:font script="Hans" typeface="宋体"/>` +
  `<a:font script="Hant" typeface="新細明體"/><a:font script="Arab" typeface="Times New Roman"/><a:font script="Hebr" typeface="Times New Roman"/>` +
  `<a:font script="Thai" typeface="Angsana New"/><a:font script="Viet" typeface="Times New Roman"/></a:majorFont>` +
  `<a:minorFont><a:latin typeface="Calibri"/><a:ea typeface=""/><a:cs typeface=""/>` +
  `<a:font script="Jpan" typeface="ＭＳ 明朝"/><a:font script="Hang" typeface="맑은 고딕"/><a:font script="Hans" typeface="宋体"/>` +
  `<a:font script="Hant" typeface="新細明體"/><a:font script="Arab" typeface="Arial"/><a:font script="Hebr" typeface="Arial"/>` +
  `<a:font script="Thai" typeface="Cordia New"/><a:font script="Viet" typeface="Arial"/></a:minorFont></a:fontScheme>` +
  `<a:fmtScheme name="Office"><a:fillStyleLst><a:solidFill><a:schemeClr val="phClr"/></a:solidFill>` +
  `<a:gradFill rotWithShape="1"><a:gsLst><a:gs pos="0"><a:schemeClr val="phClr"><a:tint val="50000"/><a:satMod val="300000"/></a:schemeClr></a:gs>` +
  `<a:gs pos="100000"><a:schemeClr val="phClr"><a:tint val="15000"/><a:satMod val="350000"/></a:schemeClr></a:gs></a:gsLst>` +
  `<a:lin ang="16200000" scaled="1"/></a:gradFill><a:gradFill rotWithShape="1"><a:gsLst>` +
  `<a:gs pos="0"><a:schemeClr val="phClr"><a:shade val="51000"/><a:satMod val="130000"/></a:schemeClr></a:gs>` +
  `<a:gs pos="100000"><a:schemeClr val="phClr"><a:shade val="94000"/><a:satMod val="135000"/></a:schemeClr></a:gs></a:gsLst>` +
  `<a:lin ang="16200000" scaled="0"/></a:gradFill></a:fillStyleLst>` +
  `<a:lnStyleLst><a:ln w="9525" cap="flat" cmpd="sng" algn="ctr"><a:solidFill><a:schemeClr val="phClr"><a:shade val="95000"/><a:satMod val="105000"/></a:schemeClr></a:solidFill>` +
  `<a:prstDash val="solid"/></a:ln><a:ln w="25400" cap="flat" cmpd="sng" algn="ctr"><a:solidFill><a:schemeClr val="phClr"/></a:solidFill>` +
  `<a:prstDash val="solid"/></a:ln><a:ln w="38100" cap="flat" cmpd="sng" algn="ctr"><a:solidFill><a:schemeClr val="phClr"/></a:solidFill>` +
  `<a:prstDash val="solid"/></a:ln></a:lnStyleLst>` +
  `<a:effectStyleLst><a:effectStyle><a:effectLst><a:outerShdw blurRad="40000" dist="20000" dir="5400000" rotWithShape="0">` +
  `<a:srgbClr val="000000"><a:alpha val="38000"/></a:srgbClr></a:outerShdw></a:effectLst></a:effectStyle>` +
  `<a:effectStyle><a:effectLst/></a:effectStyle><a:effectStyle><a:effectLst/></a:effectStyle></a:effectStyleLst>` +
  `<a:bgFillStyleLst><a:solidFill><a:schemeClr val="phClr"/></a:solidFill>` +
  `<a:gradFill rotWithShape="1"><a:gsLst><a:gs pos="0"><a:schemeClr val="phClr"><a:tint val="40000"/><a:satMod val="350000"/></a:schemeClr></a:gs>` +
  `<a:gs pos="100000"><a:schemeClr val="phClr"><a:shade val="20000"/><a:satMod val="255000"/></a:schemeClr></a:gs></a:gsLst>` +
  `<a:path path="circle"><a:fillToRect l="50000" t="-80000" r="50000" b="180000"/></a:path></a:gradFill>` +
  `<a:gradFill rotWithShape="1"><a:gsLst><a:gs pos="0"><a:schemeClr val="phClr"><a:tint val="80000"/><a:satMod val="300000"/></a:schemeClr></a:gs>` +
  `<a:gs pos="100000"><a:schemeClr val="phClr"><a:shade val="30000"/><a:satMod val="200000"/></a:schemeClr></a:gs></a:gsLst>` +
  `<a:path path="circle"><a:fillToRect l="50000" t="50000" r="50000" b="50000"/></a:path></a:gradFill></a:bgFillStyleLst>` +
  `</a:fmtScheme></a:themeElements><a:objectDefaults/><a:extraClrSchemeLst/></a:theme>`

const stylesXml = (extra = '', namespace = W) => Buffer.from(
  `<w:styles xmlns:w="${namespace}">` +
  `<w:docDefaults><w:rPrDefault><w:rPr><w:sz w:val="20"/><w:color w:val="111111"/></w:rPr></w:rPrDefault></w:docDefaults>` +
  `<w:style w:type="paragraph" w:default="1" w:styleId="Normal"><w:name w:val="Normal"/></w:style>` +
  `<w:style w:type="paragraph" w:styleId="Heading1"><w:name w:val="heading 1"/><w:basedOn w:val="Normal"/>` +
  `<w:pPr><w:keepNext/></w:pPr>` +
  `<w:rPr><w:b/><w:color w:val="00B050"/><w:rFonts w:ascii="Arial"/><w:kern w:val="0"/><w:sz w:val="32"/>` +
  `<w:customExtension w:data="keep"/></w:rPr></w:style>` +
  `<w:style w:type="character" w:styleId="EmphasisChar"><w:name w:val="Emphasis Char"/><w:rPr><w:i/></w:rPr></w:style>` +
  `<w:style w:type="paragraph" w:styleId="EmphasisPara"><w:name w:val="Emphasis"/><w:link w:val="EmphasisChar"/><w:rPr><w:i/></w:rPr></w:style>` +
  extra + '</w:styles>')

const multilevelNumbering = (namespace = W) => Buffer.from(
  `<w:numbering xmlns:w="${namespace}">` +
  `<w:abstractNum w:abstractNumId="0"><w:multiLevelType w:val="multilevel"/>` +
  '<w:lvl w:ilvl="0"><w:start w:val="1"/><w:numFmt w:val="decimal"/><w:lvlText w:val="%1."/><w:lvlRestart w:val="0"/>' +
  '<w:pPr><w:ind w:left="720" w:hanging="360"/></w:pPr><w:legacy w:legacy="1"/></w:lvl>' +
  '<w:lvl w:ilvl="1"><w:start w:val="1"/><w:numFmt w:val="lowerLetter"/><w:lvlText w:val="%2)"/></w:lvl>' +
  '</w:abstractNum>' +
  `<w:num w:numId="5"><w:abstractNumId w:val="0"/></w:num>` +
  `<w:num w:numId="7"><w:abstractNumId w:val="0"/><w:lvlOverride w:ilvl="0"><w:startOverride w:val="10"/></w:lvlOverride></w:num>` +
  '</w:numbering>')

function packageParts(options: { styles?: Buffer; numbering?: Buffer; theme?: Buffer } = {}): OoxmlZipPart[] {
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
    parts.push({ name: 'word/theme/theme1.xml', data: options.theme })
    rels.push(`<Relationship Id="rIdTheme" Type="${REL_NS}/theme" Target="theme/theme1.xml"/>`)
    overrides.push('<Override PartName="/word/theme/theme1.xml" ContentType="application/vnd.openxmlformats-officedocument.theme+xml"/>')
  }
  parts.push(relsPart(rels.join('')))
  parts.unshift({ name: '[Content_Types].xml', data: contentTypes(overrides.join('')) })
  return parts
}

const roundTrip = (parts: OoxmlZipPart[]): OoxmlZipPart[] => readZipParts(writeZipParts(parts))
const stylesOf = (parts: OoxmlZipPart[]): string => parts.find(part => part.name === 'word/styles.xml')!.data.toString()
const themeOf = (parts: OoxmlZipPart[]): string => parts.find(part => part.name === 'word/theme/theme1.xml')!.data.toString()

describe('expanded style property authoring', () => {
  it('accepts the expanded scalar subset and preserves unknown siblings byte-for-byte', () => {
    const parts = roundTrip(packageParts({ styles: stylesXml(), theme: Buffer.from(themeXml) }))
    setStyleProperty(parts, 'Heading1', 'rPr', 'w:bdr', { val: 'single', sz: '4', space: '0', color: '123456' })
    setStyleProperty(parts, 'Heading1', 'rPr', 'w:eastAsianLayout', { combine: '1', combineBrackets: 'angle' })
    setStyleProperty(parts, 'Heading1', 'rPr', 'w:oMath', {})
    setStyleProperty(parts, 'Heading1', 'rPr', 'w:fitText', { val: '1200', id: '3' })
    setStyleProperty(parts, 'Heading1', 'pPr', 'w:kinsoku', {})
    setStyleProperty(parts, 'Heading1', 'pPr', 'w:textDirection', { val: 'tbRl' })
    const xml = stylesOf(parts)
    expect(xml).toContain('<w:bdr w:val="single" w:sz="4" w:space="0" w:color="123456"/>')
    expect(xml).toContain('<w:eastAsianLayout w:combine="1" w:combineBrackets="angle"/>')
    expect(xml).toContain('<w:oMath/>')
    expect(xml).toContain('<w:fitText w:val="1200" w:id="3"/>')
    expect(xml).toContain('<w:kinsoku/>')
    expect(xml).toContain('<w:textDirection w:val="tbRl"/>')
    // Unknown captured siblings survive every insert.
    expect(xml).toContain('<w:customExtension w:data="keep"/>')
    // The part still round-trips through a real ZIP and reparses.
    const reloaded = readZipParts(writeZipParts(parts))
    expect(readStyleCatalog(reloaded)!.styles.find(style => style.styleId === 'Heading1')!.runProperties)
      .toContain('w:bdr')
  })

  it('refuses unmodeled values, conflicting attributes and complex properties', () => {
    const parts = roundTrip(packageParts({ styles: stylesXml() }))
    expect(() => setStyleProperty(parts, 'Heading1', 'rPr', 'w:bdr', { val: 'wavy' })).toThrow(/Unsupported value/)
    expect(() => setStyleProperty(parts, 'Heading1', 'rPr', 'w:bdr', { color: 'FF0000', themeColor: 'accent1' }))
      .toThrow(/Conflicting/)
    expect(() => setStyleProperty(parts, 'Heading1', 'rPr', 'w:fitText', { val: '40000' })).toThrow(/out of range/)
    expect(() => setStyleProperty(parts, 'Heading1', 'rPr', 'w:eastAsianLayout', { combineBrackets: 'wavy' }))
      .toThrow(/Unsupported value/)
    expect(() => setStyleProperty(parts, 'Heading1', 'pPr', 'w:textDirection', { val: 'sideways' })).toThrow(/Unsupported value/)
    expect(() => setStyleProperty(parts, 'Heading1', 'pPr', 'w:numPr', { val: '1' })).toThrow(/Complex/)
    expect(() => setStyleProperty(parts, 'Heading1', 'pPr', 'w:tabs', { val: '1' })).toThrow(/Complex/)
    expect(() => setStyleProperty(parts, 'Heading1', 'rPr', 'w:madeUp', { val: '1' })).toThrow(/Unsupported Word style property/)
    // Direct validation agrees with the adapter.
    expect(() => validateStylePropertyEdit('rPr', 'w:bdr', { val: 'nonsense' })).toThrow(/Unsupported value/)
    expect(() => validateStylePropertyEdit('rPr', 'w:oMath', {})).not.toThrow()
  })

  it('keeps the expanded subset inside the canonical plan validator', () => {
    const plan = {
      version: 1 as const, checksum: 'sha256:' + '0'.repeat(64),
      ops: [
        buildStylePropertyOp('Heading1', 'rPr', 'w:bdr', { val: 'double', sz: '6', color: 'AABBCC' }),
        buildRemoveStylePropertyOp('Heading1', 'pPr', 'w:kinsoku')
      ]
    }
    expect(isWordStyleEditPlan(plan)).toBe(true)
    expect(isWordStyleEditPlan({ ...plan, ops: [{ op: 'setStyleProperty', styleId: 'X', section: 'rPr', tag: 'w:bdr', attributes: { val: 'nope' } }] }))
      .toBe(true) // structural shape only; enum validation happens in the main planner
  })
})

describe('linked style authoring', () => {
  it('links and unlinks paragraph/character styles reciprocally', () => {
    const parts = roundTrip(packageParts({ styles: stylesXml() }))
    // EmphasisPara already declares a one-sided link; linking repairs it.
    linkStyles(parts, 'EmphasisPara', 'EmphasisChar')
    let catalog = readStyleCatalog(parts)!
    expect(catalog.styles.find(style => style.styleId === 'EmphasisPara')!.link).toBe('EmphasisChar')
    expect(catalog.styles.find(style => style.styleId === 'EmphasisChar')!.link).toBe('EmphasisPara')
    // The rest of the captured styles part is untouched.
    expect(stylesOf(parts)).toContain('<w:customExtension w:data="keep"/>')
    expect(readStyleCatalog(parts)!.styles).toHaveLength(4)
    linkStyles(parts, 'EmphasisPara', null)
    catalog = readStyleCatalog(parts)!
    expect(catalog.styles.find(style => style.styleId === 'EmphasisPara')!.link ?? null).toBeNull()
    expect(catalog.styles.find(style => style.styleId === 'EmphasisChar')!.link ?? null).toBeNull()
    // Linking a new paragraph style to the freed character style works.
    defineStyle(parts, { styleId: 'QuotePara', type: 'paragraph', name: 'Quote' })
    linkStyles(parts, 'QuotePara', 'EmphasisChar')
    catalog = readStyleCatalog(parts)!
    expect(catalog.styles.find(style => style.styleId === 'QuotePara')!.link).toBe('EmphasisChar')
    expect(catalog.styles.find(style => style.styleId === 'EmphasisChar')!.link).toBe('QuotePara')
  })

  it('refuses wrong types, self links, dangling targets and conflicting pairings', () => {
    const parts = roundTrip(packageParts({ styles: stylesXml() }))
    expect(() => linkStyles(parts, 'EmphasisChar', 'EmphasisPara')).toThrow(/paragraph style source/)
    expect(() => linkStyles(parts, 'EmphasisPara', 'EmphasisPara')).toThrow(/cannot link to itself/)
    expect(() => linkStyles(parts, 'EmphasisPara', 'Normal')).toThrow(/character style target/)
    expect(() => linkStyles(parts, 'EmphasisPara', 'Missing')).toThrow(/not defined/)
    expect(() => linkStyles(parts, 'Missing', 'EmphasisChar')).toThrow(/not defined/)
    // One-to-one: a character style already paired elsewhere refuses.
    const paired = roundTrip(packageParts({
      styles: stylesXml(
        `<w:style w:type="paragraph" w:styleId="ParaA"><w:name w:val="Para A"/></w:style>` +
        `<w:style w:type="paragraph" w:styleId="ParaB"><w:name w:val="Para B"/></w:style>` +
        `<w:style w:type="character" w:styleId="CharA"><w:name w:val="Char A"/><w:link w:val="ParaA"/></w:style>`)
    }))
    expect(() => linkStyles(paired, 'ParaB', 'CharA')).toThrow(/already linked/)
    // Relinking the *same* paragraph style clears the previous reciprocal pair.
    linkStyles(paired, 'ParaA', null)
    linkStyles(paired, 'ParaA', 'EmphasisChar')
    const catalog = readStyleCatalog(paired)!
    expect(catalog.styles.find(style => style.styleId === 'EmphasisChar')!.link).toBe('ParaA')
  })
})

describe('bounded theme authoring', () => {
  it('edits color slots and font scripts while preserving unknown theme content', () => {
    const parts = roundTrip(packageParts({ styles: stylesXml(), theme: Buffer.from(themeXml) }))
    setThemeColorSlot(parts, 'accent1', '00FF00')
    expect(readTheme(parts)!.colors.accent1).toBe('00FF00')
    // A sysClr slot is replaced by an explicit srgbClr.
    setThemeColorSlot(parts, 'dk1', '101010')
    expect(resolveThemeColor(readTheme(parts)!, 'text1')).toBe('101010')
    const theme = readTheme(parts)!
    expect(THEME_COLOR_SLOTS.every(slot => theme.colors[slot] !== undefined)).toBe(true)
    // Every palette slot is required by CT_ColorScheme: clearing one refuses and
    // leaves the captured value untouched (no invalid theme is published).
    expect(() => setThemeColorSlot(parts, 'accent2', null)).toThrow(/required by the DrawingML color scheme/)
    expect(readTheme(parts)!.colors.accent2).toBe('00FF00')
    // Font scripts: replace, and reset `null` to the schema-valid empty typeface.
    setThemeFont(parts, 'major', 'latin', 'Georgia')
    expect(resolveThemeFont(readTheme(parts)!, 'majorHAnsi')).toBe('Georgia')
    setThemeFont(parts, 'minor', 'ea', 'MS Gothic')
    expect(readTheme(parts)!.fonts.minor!.ea).toBe('MS Gothic')
    setThemeFont(parts, 'major', 'latin', null)
    expect(readTheme(parts)!.fonts.major!.latin).toBeUndefined()
    // The mandatory latin element survives as `typeface=""`, never deleted.
    expect(themeOf(parts)).toContain('<a:latin typeface=""/>')
    expect(themeOf(parts)).toContain('<a:ea typeface=""/>')
    expect(themeOf(parts)).toContain('<a:cs typeface=""/>')
    // Unknown script fonts, fmtScheme and theme extensions survive byte-for-byte.
    expect(themeOf(parts)).toContain('<a:extLst><a:ext uri="{UNKNOWN}"><x:custom xmlns:x="urn:x" keep="1"/></a:ext></a:extLst>')
    expect(themeOf(parts)).toContain('<a:font script="Jpan" typeface="MS Mincho"/>')
    expect(themeOf(parts)).toContain('<a:fmtScheme name="Office">')
    expect(readZipParts(writeZipParts(parts)).find(part => part.name === 'word/styles.xml')!.data.toString())
      .toContain('w:customExtension')
  })

  it('refuses transformed or ambiguous slots, malformed values and absent themes', () => {
    const transformed = roundTrip(packageParts({
      styles: stylesXml(),
      theme: Buffer.from(themeXml.replace('<a:srgbClr val="FF0000"/>', '<a:srgbClr val="FF0000"><a:alpha val="50000"/></a:srgbClr>'))
    }))
    expect(() => setThemeColorSlot(transformed, 'accent1', '00FF00')).toThrow(/transforms/)
    const ambiguous = roundTrip(packageParts({
      styles: stylesXml(),
      theme: Buffer.from(themeXml.replace('<a:accent1><a:srgbClr val="FF0000"/></a:accent1>',
        '<a:accent1><a:srgbClr val="FF0000"/><a:sysClr val="x" lastClr="000000"/></a:accent1>'))
    }))
    expect(() => setThemeColorSlot(ambiguous, 'accent1', '00FF00')).toThrow(/Ambiguous/)
    const emptySlot = roundTrip(packageParts({
      styles: stylesXml(),
      theme: Buffer.from(themeXml.replace('<a:accent1><a:srgbClr val="FF0000"/></a:accent1>', '<a:accent1/>'))
    }))
    expect(() => setThemeColorSlot(emptySlot, 'accent1', '00FF00')).toThrow(/no color definition/)
    const withoutTheme = roundTrip(packageParts({ styles: stylesXml() }))
    expect(() => setThemeColorSlot(withoutTheme, 'accent1', '00FF00')).toThrow(/requires a captured theme part/)
    expect(() => setThemeFont(withoutTheme, 'major', 'latin', 'Georgia')).toThrow(/requires a captured theme part/)
    const parts = roundTrip(packageParts({ styles: stylesXml(), theme: Buffer.from(themeXml) }))
    expect(() => setThemeColorSlot(parts, 'accent1', 'not-a-color')).toThrow(/Invalid Word theme color/)
    expect(() => setThemeColorSlot(parts, 'madeUp' as never, '00FF00')).toThrow(/Unsupported Word theme color slot/)
    expect(() => setThemeFont(parts, 'major', 'latin', 'bad\u0000typeface')).toThrow(/Invalid Word theme typeface/)
  })

  it('accepts a real Word-authored theme and authors it without breaking the required shape', () => {
    const parts = roundTrip(packageParts({ styles: stylesXml(), theme: Buffer.from(wordAuthoredThemeXml) }))
    expect(validateThemeAuthoringRegion(parts, 'color')).toBeUndefined()
    expect(validateThemeAuthoringRegion(parts, 'font')).toBeUndefined()
    const before = readTheme(parts)!
    expect(before.colors.accent1).toBe('4F81BD')
    expect(resolveThemeColor(before, 'accent1')).toBe('4F81BD')
    expect(resolveThemeFont(before, 'majorHAnsi')).toBe('Cambria')
    // Word emits `typeface=""` for an unset script; resolution falls back to latin.
    expect(before.fonts.major!.ea).toBeUndefined()
    expect(resolveThemeFont(before, 'majorEastAsia')).toBe('Cambria')
    // Authoring keeps every required slot/script and preserves fmtScheme + script fonts.
    setThemeColorSlot(parts, 'accent1', '123456')
    setThemeFont(parts, 'major', 'latin', 'Georgia')
    const after = readTheme(parts)!
    expect(after.colors.accent1).toBe('123456')
    expect(resolveThemeFont(after, 'majorHAnsi')).toBe('Georgia')
    expect(THEME_COLOR_SLOTS.every(slot => after.colors[slot] !== undefined)).toBe(true)
    expect(themeOf(parts)).toContain('<a:fmtScheme name="Office">')
    expect(themeOf(parts)).toContain('<a:font script="Jpan"')
    expect(themeOf(parts)).toContain('<a:objectDefaults/>')
    // The re-authored theme still passes the same strict preflight.
    expect(validateThemeAuthoringRegion(parts, 'color')).toBeUndefined()
    expect(validateThemeAuthoringRegion(parts, 'font')).toBeUndefined()
  })

  it('refuses authoring a captured theme whose required DrawingML region is incomplete', () => {
    const mutate = (edit: (xml: string) => string) =>
      roundTrip(packageParts({ styles: stylesXml(), theme: Buffer.from(edit(themeXml)) }))
    const complete = roundTrip(packageParts({ styles: stylesXml(), theme: Buffer.from(themeXml) }))
    expect(validateThemeAuthoringRegion(complete, 'color')).toBeUndefined()
    expect(validateThemeAuthoringRegion(complete, 'font')).toBeUndefined()
    // A missing required palette slot refuses color authoring (its own region)...
    const missingSlot = mutate(xml => xml.replace('<a:accent3><a:srgbClr val="0000FF"/></a:accent3>', ''))
    expect(() => setThemeColorSlot(missingSlot, 'accent1', '00FF00')).toThrow(/missing a required palette slot/)
    expect(() => validateThemeAuthoringRegion(missingSlot, 'color')).toThrow(/missing a required palette slot/)
    // ...and does not silently affect the independent font region.
    expect(() => setThemeFont(missingSlot, 'major', 'latin', 'Georgia')).not.toThrow()
    expect(validateThemeAuthoringRegion(missingSlot, 'font')).toBeUndefined()
    // A duplicated palette slot is malformed, not silently collapsed.
    const duplicateSlot = mutate(xml => xml.replace('<a:accent1><a:srgbClr val="FF0000"/></a:accent1>',
      '<a:accent1><a:srgbClr val="FF0000"/></a:accent1><a:accent1><a:srgbClr val="111111"/></a:accent1>'))
    expect(() => setThemeColorSlot(duplicateSlot, 'accent2', '00FF00')).toThrow(/Duplicate Word theme color slot/)
    // Palette slots out of schema order refuse.
    const reordered = mutate(xml => xml.replace(
      '<a:accent1><a:srgbClr val="FF0000"/></a:accent1><a:accent2><a:srgbClr val="00FF00"/></a:accent2>',
      '<a:accent2><a:srgbClr val="00FF00"/></a:accent2><a:accent1><a:srgbClr val="FF0000"/></a:accent1>'))
    expect(() => setThemeColorSlot(reordered, 'accent1', '00FF00')).toThrow(/out of schema order/)
    // A missing mandatory font script (latin/ea/cs) refuses font authoring.
    const missingScript = mutate(xml => xml.replace('<a:ea typeface=""/>', ''))
    expect(() => setThemeFont(missingScript, 'major', 'latin', 'Georgia')).toThrow(/missing a required script/)
    expect(() => validateThemeAuthoringRegion(missingScript, 'font')).toThrow(/missing a required script/)
    // A script-specific font before the mandatory scripts refuses.
    const fontFirst = mutate(xml => xml.replace('<a:latin typeface="Cambria"/>',
      '<a:font script="Jpan" typeface="MS Mincho"/><a:latin typeface="Cambria"/>'))
    expect(() => setThemeFont(fontFirst, 'major', 'latin', 'Georgia')).toThrow(/out of schema order/)
    // A missing fmtScheme (required by CT_BaseStyles) refuses every theme region.
    const missingFmt = mutate(xml => xml.replace(fmtSchemeXml, ''))
    expect(() => setThemeColorSlot(missingFmt, 'accent1', '00FF00')).toThrow(/missing a required element/)
    expect(() => setThemeFont(missingFmt, 'major', 'latin', 'Georgia')).toThrow(/missing a required element/)
  })
})

describe('expanded multilevel numbering authoring', () => {
  it('authors restart, suffix, legal and style-linked levels in schema order', () => {
    const parts = roundTrip(packageParts({ styles: stylesXml(), numbering: multilevelNumbering() }))
    const abstractId = createAbstractNumbering(parts, [
      { ilvl: 0, numFmt: 'decimal', lvlText: '%1.', restart: 0, suffix: 'space', pStyle: 'Heading1' },
      { ilvl: 1, numFmt: 'lowerLetter', lvlText: '(%2)', isLgl: true, restart: 2, indent: { left: 720, hanging: 360 } }
    ])
    const xml = parts.find(part => part.name === 'word/numbering.xml')!.data.toString()
    const level = readNumberingCatalog(parts)!.abstracts.find(abstract => abstract.abstractNumId === abstractId)!
    expect(level.levels[0]).toMatchObject({ restart: 0, suffix: 'space', pStyle: 'Heading1' })
    expect(level.levels[1]).toMatchObject({ isLgl: true, restart: 2, indent: { left: 720, hanging: 360 } })
    expect(xml).toContain('<w:lvlRestart w:val="0"/><w:pStyle w:val="Heading1"/><w:suff w:val="space"/><w:lvlText w:val="%1."/>')
    expect(xml).toContain('<w:isLgl/><w:lvlText w:val="(%2)"/>')
    // Style-linked lookup resolves through the authored level.
    const numId = createNumberingInstance(parts, abstractId)
    expect(numberingForStyle(readNumberingCatalog(parts)!, 'Heading1')).toEqual({ numId, ilvl: 0 })
    // Unknown legacy content survived every insert.
    expect(xml).toContain('<w:legacy w:legacy="1"/>')
    // Unmodeled authored values refuse.
    expect(() => createAbstractNumbering(parts, [{ ilvl: 0, numFmt: 'decimal', lvlText: '%1.', suffix: 'comma' }]))
      .toThrow(/Unsupported Word numbering suffix/)
    expect(() => createAbstractNumbering(parts, [{ ilvl: 0, numFmt: 'decimal', lvlText: '%1.', restart: 12 }]))
      .toThrow(/restart/)
    expect(() => createAbstractNumbering(parts, [{ ilvl: 0, numFmt: 'decimal', lvlText: '%1.', indent: { left: -5 } }]))
      .toThrow(/indent/)
    expect(() => createAbstractNumbering(parts, [{ ilvl: 0, numFmt: 'decimal', lvlText: '%1.', pStyle: 'bad"style' }]))
      .toThrow(/style reference/)
  })

  it('sets, replaces and clears full replacement level overrides with explicit continuation', () => {
    const parts = roundTrip(packageParts({ styles: stylesXml(), numbering: multilevelNumbering() }))
    const numId = createNumberingInstance(parts, 0)
    setNumberingOverrideLevel(parts, numId, 0, { numFmt: 'upperRoman', lvlText: '%1.', start: 5, restart: 0, suffix: 'space' })
    let catalog = readNumberingCatalog(parts)!
    let override = catalog.nums.find(num => num.numId === numId)!.overrides[0]
    expect(override.startOverride).toBeUndefined()
    expect(override.level).toMatchObject({ numFmt: 'upperRoman', start: 5, restart: 0, suffix: 'space' })
    expect(computeNumberingLabels(catalog, [{ numId, ilvl: 0 }, { numId, ilvl: 0 }]).map(entry => entry.label))
      .toEqual(['V.', 'VI.'])
    // Continuation pins the next counter without changing the replacement format.
    setNumberingContinuation(parts, numId, 0, 3)
    catalog = readNumberingCatalog(parts)!
    override = catalog.nums.find(num => num.numId === numId)!.overrides[0]
    expect(override.startOverride).toBe(3)
    expect(override.level).toBeDefined()
    expect(computeNumberingLabels(catalog, [{ numId, ilvl: 0 }, { numId, ilvl: 0 }]).map(entry => entry.label))
      .toEqual(['III.', 'IV.'])
    // Continuing again clears only the startOverride and keeps the level.
    setNumberingContinuation(parts, numId, 0, null)
    catalog = readNumberingCatalog(parts)!
    override = catalog.nums.find(num => num.numId === numId)!.overrides[0]
    expect(override.startOverride).toBeUndefined()
    expect(override.level).toBeDefined()
    expect(computeNumberingLabels(catalog, [{ numId, ilvl: 0 }, { numId, ilvl: 0 }]).map(entry => entry.label))
      .toEqual(['V.', 'VI.'])
    // Removing the replacement level drops the now-empty override entirely.
    setNumberingOverrideLevel(parts, numId, 0, null)
    catalog = readNumberingCatalog(parts)!
    expect(catalog.nums.find(num => num.numId === numId)!.overrides).toEqual([])
    expect(computeNumberingLabels(catalog, [{ numId, ilvl: 0 }, { numId, ilvl: 0 }]).map(entry => entry.label))
      .toEqual(['1.', '2.'])
    expect(parts.find(part => part.name === 'word/numbering.xml')!.data.toString()).toContain('<w:legacy w:legacy="1"/>')
  })

  it('preserves unknown override children and startOverride scalars on replacement edits', () => {
    const numbering = Buffer.from(
      `<w:numbering xmlns:w="${W}"><w:abstractNum w:abstractNumId="0">` +
      '<w:lvl w:ilvl="0"><w:start w:val="1"/><w:numFmt w:val="decimal"/><w:lvlText w:val="%1."/></w:lvl>' +
      '</w:abstractNum><w:num w:numId="3"><w:abstractNumId w:val="0"/>' +
      '<w:lvlOverride w:ilvl="0"><w:startOverride w:val="10"/><w:ext/></w:lvlOverride></w:num></w:numbering>')
    const parts = roundTrip(packageParts({ numbering }))
    setNumberingOverrideLevel(parts, 3, 0, { numFmt: 'lowerRoman', lvlText: '%1)' })
    let xml = parts.find(part => part.name === 'word/numbering.xml')!.data.toString()
    expect(xml).toContain('<w:startOverride w:val="10"/>')
    expect(xml).toContain('<w:ext/>')
    // Schema order: startOverride precedes the replacement level.
    expect(xml).toContain('<w:startOverride w:val="10"/><w:lvl w:ilvl="0">')
    const catalog = readNumberingCatalog(parts)!
    expect(computeNumberingLabels(catalog, [{ numId: 3, ilvl: 0 }, { numId: 3, ilvl: 0 }]).map(entry => entry.label))
      .toEqual(['x)', 'xi)'])
    // Removing the replacement keeps the unknown child, so the override survives.
    setNumberingOverrideLevel(parts, 3, 0, null)
    xml = parts.find(part => part.name === 'word/numbering.xml')!.data.toString()
    expect(xml).toContain('<w:ext/>')
    expect(xml).toContain('<w:lvlOverride w:ilvl="0"><w:startOverride w:val="10"/><w:ext/></w:lvlOverride>')
  })

  it('links and clears a paragraph style on an abstract level', () => {
    const parts = roundTrip(packageParts({ styles: stylesXml(), numbering: multilevelNumbering() }))
    setNumberingLevelStyleLink(parts, 0, 0, 'Heading1')
    expect(numberingForStyle(readNumberingCatalog(parts)!, 'Heading1')).toEqual({ numId: 5, ilvl: 0 })
    setNumberingLevelStyleLink(parts, 0, 0, null)
    expect(numberingForStyle(readNumberingCatalog(parts)!, 'Heading1')).toBeNull()
    expect(() => setNumberingLevelStyleLink(parts, 0, 0, 'bad"id')).toThrow(/style reference/)
    expect(() => editAbstractLevel(parts, 0, 0, { pStyle: 'Heading1' })).not.toThrow()
    expect(numberingForStyle(readNumberingCatalog(parts)!, 'Heading1')).toEqual({ numId: 5, ilvl: 0 })
  })

  it('summarizes expanded level metadata and override replacement flags', () => {
    const parts = roundTrip(packageParts({ numbering: multilevelNumbering() }))
    const numId = createNumberingInstance(parts, 0)
    setNumberingOverrideLevel(parts, numId, 1, { numFmt: 'upperLetter', lvlText: '%2.' })
    setNumberingContinuation(parts, numId, 1, 4)
    const summary = importNumberingSummary(parts)!
    const abstracts = summary.abstracts as Array<Record<string, unknown>>
    const levels = abstracts[0].levels as Array<Record<string, unknown>>
    expect(levels[0]).toMatchObject({ restart: 0, suffix: null, isLgl: false })
    const nums = summary.nums as Array<Record<string, unknown>>
    const overrides = (nums.find(num => num.numId === numId)!.overrides) as Array<Record<string, unknown>>
    expect(overrides[0]).toMatchObject({ ilvl: 1, startOverride: 4, replacesLevel: true })
    expect(summary.checksum).toMatch(/^sha256:/)
  })

  it('parses and authors expanded levels under the Strict namespace', () => {
    const parts = roundTrip(packageParts({ numbering: multilevelNumbering(STRICT_W) }))
    const abstractId = createAbstractNumbering(parts, [
      { ilvl: 0, numFmt: 'decimal', lvlText: '%1.', restart: 1, suffix: 'tab' }
    ])
    const numId = createNumberingInstance(parts, abstractId)
    const catalog = readNumberingCatalog(parts)!
    expect(catalog.namespace).toBe(STRICT_W)
    expect(computeNumberingLabels(catalog, [{ numId, ilvl: 0 }])[0].label).toBe('1.')
    expect(catalog.abstracts.find(abstract => abstract.abstractNumId === abstractId)!.levels[0])
      .toMatchObject({ restart: 1, suffix: 'tab' })
  })
})

describe('numbering counters treat explicit zero as a real value (no unset sentinel)', () => {
  // Two independent instances share one abstract so intervening paragraphs of a
  // sibling list can be interleaved without coupling their counters.
  const zeroNumbering = Buffer.from(
    `<w:numbering xmlns:w="${W}">` +
    '<w:abstractNum w:abstractNumId="0"><w:multiLevelType w:val="multilevel"/>' +
    '<w:lvl w:ilvl="0"><w:start w:val="1"/><w:numFmt w:val="decimal"/><w:lvlText w:val="%1."/></w:lvl>' +
    '<w:lvl w:ilvl="1"><w:start w:val="1"/><w:numFmt w:val="decimal"/><w:lvlText w:val="%1.%2"/></w:lvl>' +
    '</w:abstractNum>' +
    '<w:num w:numId="5"><w:abstractNumId w:val="0"/></w:num>' +
    '<w:num w:numId="7"><w:abstractNumId w:val="0"/></w:num>' +
    '</w:numbering>')

  it('emits 0 for an explicit restartAt/startOverride of 0 and continues 1, 2, ...', () => {
    const parts = roundTrip(packageParts({ numbering: zeroNumbering }))
    // Continue: no override, the counter simply advances from the level start.
    setNumberingContinuation(parts, 5, 0, null)
    let catalog = readNumberingCatalog(parts)!
    expect(computeNumberingLabels(catalog, [{ numId: 5, ilvl: 0 }, { numId: 5, ilvl: 0 }]).map(entry => entry.label))
      .toEqual(['1.', '2.'])
    // Restart at an explicit 0 must emit a literal 0 label, not the level start.
    setNumberingContinuation(parts, 5, 0, 0)
    catalog = readNumberingCatalog(parts)!
    expect(catalog.nums.find(num => num.numId === 5)!.overrides[0].startOverride).toBe(0)
    const zeroLabels = computeNumberingLabels(catalog, [{ numId: 5, ilvl: 0 }, { numId: 5, ilvl: 0 }, { numId: 5, ilvl: 0 }])
    expect(zeroLabels.map(entry => entry.label)).toEqual(['0.', '1.', '2.'])
    expect(zeroLabels[0].value).toBe(0)
    // An explicit restartAt of 0 via the raw override adapter behaves the same.
    const viaOverride = roundTrip(packageParts({ numbering: zeroNumbering }))
    setNumberingLevelOverride(viaOverride, 5, 0, 0)
    expect(computeNumberingLabels(readNumberingCatalog(viaOverride)!, [{ numId: 5, ilvl: 0 }, { numId: 5, ilvl: 0 }])
      .map(entry => entry.label)).toEqual(['0.', '1.'])
  })

  it('emits 0 for a full replacement level whose start is 0', () => {
    const parts = roundTrip(packageParts({ numbering: zeroNumbering }))
    setNumberingOverrideLevel(parts, 5, 0, { numFmt: 'decimal', lvlText: '%1.', start: 0 })
    const catalog = readNumberingCatalog(parts)!
    expect(catalog.nums.find(num => num.numId === 5)!.overrides[0].level!.start).toBe(0)
    expect(computeNumberingLabels(catalog, [{ numId: 5, ilvl: 0 }, { numId: 5, ilvl: 0 }]).map(entry => entry.label))
      .toEqual(['0.', '1.'])
  })

  it('combines an explicit-zero override with multilevel and sibling-instance paragraphs', () => {
    const parts = roundTrip(packageParts({ numbering: zeroNumbering }))
    setNumberingLevelOverride(parts, 5, 0, 0)
    const catalog = readNumberingCatalog(parts)!
    // A zero parent counter is substituted as 0 in deeper level text.
    expect(computeNumberingLabels(catalog, [
      { numId: 5, ilvl: 0 }, { numId: 5, ilvl: 1 }, { numId: 5, ilvl: 1 }, { numId: 5, ilvl: 0 }, { numId: 5, ilvl: 1 }
    ]).map(entry => entry.label)).toEqual(['0.', '0.1', '0.2', '1.', '1.1'])
    // Intervening paragraphs of a sibling instance never touch num 5's counter.
    expect(computeNumberingLabels(catalog, [
      { numId: 5, ilvl: 0 }, { numId: 7, ilvl: 0 }, { numId: 5, ilvl: 0 }, { numId: 7, ilvl: 0 }, { numId: 5, ilvl: 0 }
    ]).map(entry => entry.label)).toEqual(['0.', '1.', '1.', '2.', '2.'])
  })

  it('suppresses inherited style numbering with a direct numId 0 without advancing the counter', () => {
    const listStyles = Buffer.from(
      `<w:styles xmlns:w="${W}">` +
      '<w:docDefaults/>' +
      `<w:style w:type="paragraph" w:default="1" w:styleId="Normal"><w:name w:val="Normal"/></w:style>` +
      `<w:style w:type="paragraph" w:styleId="ListStyle"><w:name w:val="List"/><w:basedOn w:val="Normal"/>` +
      '<w:pPr><w:numPr><w:ilvl w:val="0"/><w:numId w:val="5"/></w:numPr></w:pPr></w:style>' +
      '</w:styles>')
    const parts = roundTrip(packageParts({ styles: listStyles, numbering: zeroNumbering }))
    const results = computeInheritedNumberingLabels(parts, [
      { styleId: 'ListStyle' },
      { styleId: 'ListStyle', direct: { numId: 0 } },
      { styleId: 'ListStyle' }
    ])
    expect(results.map(result => result.label)).toEqual(['1.', null, '2.'])
    expect(results[1].numbering).toBeNull()
    expect(results[2].numbering).toEqual({ numId: 5, ilvl: 0 })
  })
})

describe('expanded authoring shared contracts', () => {
  it('builds reachable base ops and validates expanded ops fail-closed', () => {
    expect(buildStylePropertyOp('A', 'pPr', 'w:kinsoku', {})).toEqual({ op: 'setStyleProperty', styleId: 'A', section: 'pPr', tag: 'w:kinsoku', attributes: {} })
    expect(buildRemoveStylePropertyOp('A', 'rPr', 'w:bdr')).toEqual({ op: 'removeStyleProperty', styleId: 'A', section: 'rPr', tag: 'w:bdr' })
    expect(isWordStyleEditPlan({ version: 1, checksum: 'sha256:' + '0'.repeat(64), ops: [buildStylePropertyOp('A', 'rPr', 'w:oMath', {})] })).toBe(true)

    // Real authoring builders normalize and validate before any request exists.
    expect(buildLinkStylesOp('Para', 'Char')).toEqual({ op: 'linkStyles', paragraphStyleId: 'Para', characterStyleId: 'Char' })
    expect(buildLinkStylesOp('Para', null)).toEqual({ op: 'linkStyles', paragraphStyleId: 'Para', characterStyleId: null })
    expect(buildThemeColorOp('accent1', '#00ff00')).toEqual({ op: 'setThemeColor', slot: 'accent1', color: '00FF00' })
    expect(buildThemeColorOp('accent1', null)).toEqual({ op: 'setThemeColor', slot: 'accent1', color: null })
    expect(() => buildThemeColorOp('accent1', 'red')).toThrow(/hex/)
    expect(buildThemeFontOp('major', 'latin', ' Georgia ')).toEqual({ op: 'setThemeFont', scheme: 'major', script: 'latin', typeface: 'Georgia' })
    expect(buildThemeFontOp('minor', 'ea', null)).toEqual({ op: 'setThemeFont', scheme: 'minor', script: 'ea', typeface: null })
    // Explicit zero restart/override values survive the builders (no falsy drop).
    expect(buildNumberingLevelOverrideOp(5, 0, 0)).toEqual({ op: 'setNumberingLevelOverride', numId: 5, ilvl: 0, startOverride: 0 })
    expect(buildNumberingContinuationOp(5, 0, 'restart', 0)).toEqual({ op: 'setNumberingContinuation', numId: 5, ilvl: 0, mode: 'restart', restartAt: 0 })
    expect(buildNumberingContinuationOp(5, 0, 'continue')).toEqual({ op: 'setNumberingContinuation', numId: 5, ilvl: 0, mode: 'continue' })
    expect(buildNumberingOverrideLevelOp(5, 1, { numFmt: 'decimal', lvlText: '%2.', start: 0, suffix: 'space' }))
      .toEqual({ op: 'setNumberingOverrideLevel', numId: 5, ilvl: 1, level: { numFmt: 'decimal', lvlText: '%2.', start: 0, suffix: 'space' } })
    expect(buildNumberingOverrideLevelOp(5, 1, null)).toEqual({ op: 'setNumberingOverrideLevel', numId: 5, ilvl: 1, level: null })
    expect(buildNumberingStyleLinkOp(0, 0, 'Heading1')).toEqual({ op: 'linkNumberingStyle', abstractNumId: 0, ilvl: 0, styleId: 'Heading1' })
    expect(buildNumberingStyleLinkOp(0, 0, null)).toEqual({ op: 'linkNumberingStyle', abstractNumId: 0, ilvl: 0, styleId: null })

    // The dialog's authoring ops pass the live shared mutation-domain validator.
    const authoringOps = [buildLinkStylesOp('Para', 'Char'), buildThemeColorOp('accent1', '00FF00'),
      buildThemeFontOp('major', 'latin', 'Georgia'), buildNumberingLevelOverrideOp(5, 0, 0),
      buildNumberingContinuationOp(5, 0, 'restart', 0), buildNumberingOverrideLevelOp(5, 1, { numFmt: 'decimal', lvlText: '%2.' }),
      buildNumberingStyleLinkOp(0, 0, 'Heading1')]
    const request = { version: 1 as const, domain: 'styleAuthoring' as const, ops: authoringOps }
    expect(isWordStyleAuthoringRequest(request)).toBe(true)
    expect(isOoxmlMutationDomainRequest(request)).toBe(true)
    expect(isWordStyleAuthoringRequest({ ...request, ops: [] })).toBe(false)
    expect(isOoxmlMutationDomainRequest({ version: 1, domain: 'styleAuthoring', ops: [] })).toBe(false)
    expect(isOoxmlMutationDomainRequest({ ...request, extra: 1 })).toBe(false)
    // Base style domain still validates its own ops.
    expect(isOoxmlMutationDomainRequest({ version: 1, domain: 'style', ops: [buildStylePropertyOp('A', 'rPr', 'w:oMath', {})] })).toBe(true)

    expect(isWordNumberingLevelSpec({ numFmt: 'decimal', lvlText: '%1.', restart: 0, suffix: 'space' })).toBe(true)
    expect(isWordNumberingLevelSpec({ numFmt: 'bullet', lvlText: 'xy' })).toBe(false)
    expect(isWordNumberingLevelSpec({ numFmt: 'customFmt', lvlText: '%1.' })).toBe(false)
    expect(isWordStyleAuthoringOp({ op: 'linkStyles', paragraphStyleId: 'A', characterStyleId: null })).toBe(true)
    expect(isWordStyleAuthoringOp({ op: 'linkStyles', paragraphStyleId: 'A', characterStyleId: 'A', extra: 1 })).toBe(false)
    expect(isWordStyleAuthoringOp({ op: 'setThemeColor', slot: 'accent1', color: '00FF00' })).toBe(true)
    expect(isWordStyleAuthoringOp({ op: 'setThemeColor', slot: 'accent9', color: '00FF00' })).toBe(false)
    expect(isWordStyleAuthoringOp({ op: 'setNumberingContinuation', numId: 5, ilvl: 0, mode: 'continue' })).toBe(true)
    expect(isWordStyleAuthoringOp({ op: 'setNumberingContinuation', numId: 5, ilvl: 0, mode: 'restart' })).toBe(false)
    expect(isWordStyleAuthoringOp({ op: 'setNumberingContinuation', numId: 5, ilvl: 0, mode: 'restart', restartAt: 0 })).toBe(true)
    expect(isWordStyleAuthoringOp({ op: 'linkNumberingStyle', abstractNumId: 0, ilvl: 0, styleId: 'Heading1' })).toBe(true)
    expect(isWordStyleAuthoringOp({ op: 'madeUp' })).toBe(false)
    expect(isWordStyleAuthoringPlan({ version: 1, checksum: 'sha256:' + 'a'.repeat(64), ops: [] })).toBe(true)
    expect(isWordStyleAuthoringPlan({ version: 1, checksum: 'nope', ops: [] })).toBe(false)
  })
})
