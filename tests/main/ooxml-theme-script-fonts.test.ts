/**
 * Supplemental theme script fonts (`a:font script="…" typeface="…"`):
 * source-derived reads and bounded authoring (insert/update/remove) with
 * byte-exact preservation of everything else.
 */
import { describe, expect, it } from 'vitest'
import { createHash } from 'crypto'
import { readZipParts, writeZipParts, type OoxmlZipPart } from '../../src/main/ooxml-zip'
import { readTheme, setThemeSupplementalFont, validateThemeAuthoringRegion } from '../../src/main/ooxml/theme'
import {
  planStyleAuthoringEdit, prepareStyleAuthoringMutation, importStyleCatalog
} from '../../src/main/ooxml/style-publication'
import { readNumberingCatalog } from '../../src/main/ooxml/numbering'
import { isWordStyleAuthoringPlan } from '../../src/shared/ooxml-style-authoring'

const W = 'http://schemas.openxmlformats.org/wordprocessingml/2006/main'
const REL_NS = 'http://schemas.openxmlformats.org/officeDocument/2006/relationships'
const P_REL_NS = 'http://schemas.openxmlformats.org/package/2006/relationships'
const A = 'http://schemas.openxmlformats.org/drawingml/2006/main'

const themeXml = `<a:theme xmlns:a="${A}"><a:themeElements><a:clrScheme name="Office">` +
  `<a:dk1><a:sysClr val="windowText" lastClr="000000"/></a:dk1><a:lt1><a:sysClr val="window" lastClr="FFFFFF"/></a:lt1>` +
  `<a:dk2><a:srgbClr val="1F497D"/></a:dk2><a:lt2><a:srgbClr val="EEECE1"/></a:lt2>` +
  `<a:accent1><a:srgbClr val="FF0000"/></a:accent1><a:accent2><a:srgbClr val="00FF00"/></a:accent2>` +
  `<a:accent3><a:srgbClr val="0000FF"/></a:accent3><a:accent4><a:srgbClr val="123456"/></a:accent4>` +
  `<a:accent5><a:srgbClr val="ABCDEF"/></a:accent5><a:accent6><a:srgbClr val="FEDCBA"/></a:accent6>` +
  `<a:hlink><a:srgbClr val="0000FF"/></a:hlink><a:folHlink><a:srgbClr val="800080"/></a:folHlink></a:clrScheme>` +
  `<a:fontScheme name="Office">` +
  `<a:majorFont><a:latin typeface="Cambria"/><a:ea typeface=""/><a:cs typeface=""/>` +
  `<a:font script="Jpan" typeface="MS Mincho"/><a:font script="Hang" typeface="맑은 고딕"/></a:majorFont>` +
  `<a:minorFont><a:latin typeface="Calibri"/><a:ea typeface=""/><a:cs typeface=""/></a:minorFont>` +
  `</a:fontScheme>` +
  `<a:fmtScheme name="Office"><a:fillStyleLst><a:solidFill><a:schemeClr val="phClr"/></a:solidFill>` +
  `<a:solidFill><a:schemeClr val="phClr"/></a:solidFill><a:solidFill><a:schemeClr val="phClr"/></a:solidFill></a:fillStyleLst>` +
  `<a:lnStyleLst><a:ln w="9525"><a:solidFill><a:schemeClr val="phClr"/></a:solidFill></a:ln></a:lnStyleLst>` +
  `<a:effectStyleLst><a:effectStyle><a:effectLst/></a:effectStyle></a:effectStyleLst>` +
  `<a:bgFillStyleLst><a:solidFill><a:schemeClr val="phClr"/></a:solidFill></a:bgFillStyleLst>` +
  `</a:fmtScheme>` +
  `<a:extLst><a:ext uri="{UNKNOWN}"><x:custom xmlns:x="urn:x" keep="1"/></a:ext></a:extLst></a:themeElements></a:theme>`

const stylesXml = Buffer.from(
  `<w:styles xmlns:w="${W}">` +
  `<w:style w:type="paragraph" w:default="1" w:styleId="Normal"><w:name w:val="Normal"/></w:style></w:styles>`)

function packageParts(): OoxmlZipPart[] {
  return [
    { name: '[Content_Types].xml', data: Buffer.from(
      `<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">` +
      `<Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>` +
      `<Default Extension="xml" ContentType="application/xml"/>` +
      `<Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/>` +
      `<Override PartName="/word/styles.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.styles+xml"/>` +
      `<Override PartName="/word/theme/theme1.xml" ContentType="application/vnd.openxmlformats-officedocument.theme+xml"/></Types>`) },
    { name: 'word/document.xml', data: Buffer.from(`<w:document xmlns:w="${W}"><w:body><w:p/></w:body></w:document>`) },
    { name: 'word/styles.xml', data: Buffer.from(stylesXml) },
    { name: 'word/theme/theme1.xml', data: Buffer.from(themeXml) },
    { name: 'word/_rels/document.xml.rels', data: Buffer.from(
      `<Relationships xmlns="${P_REL_NS}">` +
      `<Relationship Id="rIdStyles" Type="${REL_NS}/styles" Target="styles.xml"/>` +
      `<Relationship Id="rIdTheme" Type="${REL_NS}/theme" Target="theme/theme1.xml"/></Relationships>`) }
  ]
}

const roundTrip = (parts: OoxmlZipPart[]): OoxmlZipPart[] => readZipParts(writeZipParts(parts))
const themeOf = (parts: OoxmlZipPart[]): string => parts.find(part => part.name === 'word/theme/theme1.xml')!.data.toString('utf8')
const sha256 = (bytes: Buffer | string): string => createHash('sha256').update(bytes).digest('hex')

describe('supplemental theme script fonts', () => {
  it('reads supplemental script fonts into the source-derived theme projection', () => {
    const theme = readTheme(roundTrip(packageParts()))!
    expect(theme.fonts.major!.latin).toBe('Cambria')
    expect(theme.fonts.major!.supplemental).toEqual({ Jpan: 'MS Mincho', Hang: '맑은 고딕' })
    // No supplemental entries in the minor collection: the key stays absent.
    expect(theme.fonts.minor!.supplemental).toBeUndefined()
    expect(JSON.parse(JSON.stringify(theme)).fonts.major.supplemental.Jpan).toBe('MS Mincho')
  })

  it('refuses duplicate or malformed captured supplemental entries explicitly', () => {
    const duplicate = roundTrip(packageParts())
    duplicate.find(part => part.name === 'word/theme/theme1.xml')!.data = Buffer.from(themeXml.replace(
      '<a:font script="Hang" typeface="맑은 고딕"/>', '<a:font script="Jpan" typeface="Other"/>'))
    expect(() => readTheme(duplicate)).toThrow(/Duplicate Word theme supplemental font script/)
    const malformed = roundTrip(packageParts())
    malformed.find(part => part.name === 'word/theme/theme1.xml')!.data = Buffer.from(themeXml.replace(
      '<a:font script="Hang" typeface="맑은 고딕"/>', '<a:font script="Hang"/>'))
    expect(() => readTheme(malformed)).toThrow(/Malformed Word theme supplemental font/)
    const badScript = roundTrip(packageParts())
    badScript.find(part => part.name === 'word/theme/theme1.xml')!.data = Buffer.from(themeXml.replace(
      '<a:font script="Hang" typeface="맑은 고딕"/>', '<a:font script="hangul" typeface="X"/>'))
    expect(() => readTheme(badScript)).toThrow(/Malformed Word theme supplemental font/)
  })

  it('inserts, updates and removes supplemental fonts with byte-exact preservation', () => {
    const parts = roundTrip(packageParts())
    // Update an existing entry in place.
    setThemeSupplementalFont(parts, 'major', 'Jpan', 'ＭＳ ゴシック')
    expect(themeOf(parts)).toContain('<a:font script="Jpan" typeface="ＭＳ ゴシック"/>')
    expect(readTheme(parts)!.fonts.major!.supplemental).toEqual({ Jpan: 'ＭＳ ゴシック', Hang: '맑은 고딕' })
    // Insert a new entry after the last supplemental font, before the extLst.
    setThemeSupplementalFont(parts, 'major', 'Viet', 'Times New Roman')
    const xml = themeOf(parts)
    const viet = '<a:font script="Viet" typeface="Times New Roman"/>'
    expect(xml).toContain(viet)
    expect(xml.indexOf(viet)).toBeGreaterThan(xml.indexOf('<a:font script="Hang"'))
    expect(xml.indexOf(viet)).toBeLessThan(xml.indexOf('</a:majorFont>'))
    // Insert into a collection with no supplemental entries: anchored after `cs`.
    setThemeSupplementalFont(parts, 'minor', 'Thai', 'Cordia New')
    const minor = themeOf(parts)
    const thai = '<a:font script="Thai" typeface="Cordia New"/>'
    expect(minor).toContain(thai)
    expect(minor.indexOf(thai)).toBeGreaterThan(minor.indexOf('<a:minorFont><a:latin typeface="Calibri"/><a:ea typeface=""/><a:cs typeface=""/>'))
    // Remove an entry; the splice keeps siblings and the extension intact.
    setThemeSupplementalFont(parts, 'major', 'Hang', null)
    const after = themeOf(parts)
    expect(after).not.toContain('script="Hang"')
    expect(after).toContain('<a:font script="Jpan" typeface="ＭＳ ゴシック"/>')
    expect(after).toContain(viet)
    expect(after).toContain('<a:extLst><a:ext uri="{UNKNOWN}"><x:custom xmlns:x="urn:x" keep="1"/></a:ext></a:extLst>')
    expect(after).toContain('<a:latin typeface="Cambria"/><a:ea typeface=""/><a:cs typeface=""/>')
    expect(after).toContain('<a:fmtScheme name="Office">')
    // Removing an absent entry is a no-op (bytes untouched).
    const before = themeOf(parts)
    setThemeSupplementalFont(parts, 'major', 'Hang', null)
    expect(themeOf(parts)).toBe(before)
    // The controlled region still validates and the projection re-reads exactly.
    expect(validateThemeAuthoringRegion(parts, 'font')).toBeUndefined()
    expect(readTheme(parts)!.fonts.major!.supplemental).toEqual({ Jpan: 'ＭＳ ゴシック', Viet: 'Times New Roman' })
    expect(readTheme(parts)!.fonts.minor!.supplemental).toEqual({ Thai: 'Cordia New' })
  })

  it('refuses invalid requests and malformed captured entries on edit', () => {
    const parts = roundTrip(packageParts())
    expect(() => setThemeSupplementalFont(parts, 'major', 'jpan', 'X')).toThrow(/Unsupported Word theme supplemental font script/)
    expect(() => setThemeSupplementalFont(parts, 'major', 'Jpan', '')).toThrow(/Invalid Word theme typeface value/)
    expect(() => setThemeSupplementalFont(parts, 'major', 'Jpan', 'BadFont')).toThrow(/Invalid Word theme typeface value/)
    expect(() => setThemeSupplementalFont(parts, 'side' as never, 'Jpan', 'X')).toThrow(/Unsupported Word theme font scheme/)
    const duplicate = roundTrip(packageParts())
    duplicate.find(part => part.name === 'word/theme/theme1.xml')!.data = Buffer.from(themeXml.replace(
      '<a:font script="Hang" typeface="맑은 고딕"/>', '<a:font script="Jpan" typeface="Other"/>'))
    expect(() => setThemeSupplementalFont(duplicate, 'major', 'Jpan', 'X')).toThrow(/Duplicate Word theme supplemental font script/)
  })

  it('flows through the reviewed authoring pipeline with exact proofs', () => {
    const parts = roundTrip(packageParts())
    const sourceBytes = new Map(parts.map(part => [part.name, Buffer.from(part.data)]))
    const ops = [
      { op: 'setThemeSupplementalFont', scheme: 'major', script: 'Hans', typeface: '宋体' } as const,
      { op: 'setThemeSupplementalFont', scheme: 'major', script: 'Hang', typeface: null } as const
    ]
    const plan = planStyleAuthoringEdit(parts, [...ops])
    expect(isWordStyleAuthoringPlan(plan)).toBe(true)
    const prepared = prepareStyleAuthoringMutation(parts, {
      modelHash: 'sha256:' + 'b'.repeat(64),
      styles: importStyleCatalog(parts),
      numberingChecksum: readNumberingCatalog(parts)?.checksum ?? null,
      themeChecksum: sha256(sourceBytes.get('word/theme/theme1.xml')!)
    }, [...ops])
    expect(prepared.changed).toBe(true)
    // The source package is never mutated; only the clone carries the edits.
    for (const part of parts) expect(part.data.equals(sourceBytes.get(part.name)!)).toBe(true)
    expect(prepared.proof.sourceThemeChecksum).toBe(sha256(sourceBytes.get('word/theme/theme1.xml')!))
    expect(prepared.proof.sourceStyleChecksum).toMatch(/^sha256:[a-f0-9]{64}$/)
    // Exact target: the refreshed theme carries the authored supplemental set.
    const targetTheme = prepared.target.theme!
    expect(targetTheme.fonts.major!.supplemental).toEqual({ Jpan: 'MS Mincho', Hans: '宋体' })
    const candidateXml = prepared.candidateParts.find(part => part.name === 'word/theme/theme1.xml')!.data.toString('utf8')
    expect(candidateXml).toContain('<a:font script="Hans" typeface="宋体"/>')
    expect(candidateXml).not.toContain('script="Hang"')
    // Unrelated parts are cloned byte-for-byte.
    expect(prepared.candidateParts.find(part => part.name === 'word/styles.xml')!.data.equals(sourceBytes.get('word/styles.xml')!)).toBe(true)
    // A stale theme checksum refuses before any byte is touched.
    expect(() => prepareStyleAuthoringMutation(parts, {
      modelHash: 'sha256:' + 'b'.repeat(64),
      styles: importStyleCatalog(parts),
      themeChecksum: '0'.repeat(64)
    }, [...ops])).toThrow(/baseline is stale/)
    // Planning against a dangling/invalid region refuses.
    const broken = roundTrip(packageParts())
    broken.find(part => part.name === 'word/theme/theme1.xml')!.data = Buffer.from(themeXml.replace('<a:cs typeface=""/>', ''))
    expect(() => planStyleAuthoringEdit(broken, [...ops])).toThrow(/missing a required script/)
  })
})
