import { describe, expect, it } from 'vitest'
import { createHash } from 'crypto'
import { readZipParts, writeZipParts, type OoxmlZipPart } from '../../src/main/ooxml-zip'
import { importStyleCatalog, planStyleAuthoringEdit, prepareStyleAuthoringMutation } from '../../src/main/ooxml/style-publication'
import { readStyleCatalog } from '../../src/main/ooxml/styles'
import { readNumberingCatalog } from '../../src/main/ooxml/numbering'
import { readTheme } from '../../src/main/ooxml/theme'
import { isWordStyleAuthoringPlan, type WordStyleAuthoringOp } from '../../src/shared/ooxml-style-authoring'

const W = 'http://schemas.openxmlformats.org/wordprocessingml/2006/main'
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

/** A schema-complete DrawingML theme (12 palette slots, latin/ea/cs, fmtScheme). */
const themeXml = `<a:theme xmlns:a="${A}"><a:themeElements><a:clrScheme name="Office">` +
  `<a:dk1><a:sysClr val="windowText" lastClr="000000"/></a:dk1><a:lt1><a:sysClr val="window" lastClr="FFFFFF"/></a:lt1>` +
  `<a:dk2><a:srgbClr val="1F497D"/></a:dk2><a:lt2><a:srgbClr val="EEECE1"/></a:lt2>` +
  `<a:accent1><a:srgbClr val="FF0000"/></a:accent1><a:accent2><a:srgbClr val="00FF00"/></a:accent2>` +
  `<a:accent3><a:srgbClr val="0000FF"/></a:accent3><a:accent4><a:srgbClr val="123456"/></a:accent4>` +
  `<a:accent5><a:srgbClr val="ABCDEF"/></a:accent5><a:accent6><a:srgbClr val="FEDCBA"/></a:accent6>` +
  `<a:hlink><a:srgbClr val="0000FF"/></a:hlink><a:folHlink><a:srgbClr val="800080"/></a:folHlink></a:clrScheme>` +
  `<a:fontScheme name="Office"><a:majorFont><a:latin typeface="Cambria"/><a:ea typeface=""/><a:cs typeface=""/></a:majorFont>` +
  `<a:minorFont><a:latin typeface="Calibri"/><a:ea typeface=""/><a:cs typeface=""/></a:minorFont></a:fontScheme>` +
  `<a:fmtScheme name="Office"><a:fillStyleLst><a:solidFill><a:schemeClr val="phClr"/></a:solidFill>` +
  `<a:solidFill><a:schemeClr val="phClr"/></a:solidFill><a:solidFill><a:schemeClr val="phClr"/></a:solidFill></a:fillStyleLst>` +
  `<a:lnStyleLst><a:ln w="9525" cap="flat" cmpd="sng" algn="ctr"><a:solidFill><a:schemeClr val="phClr"/></a:solidFill>` +
  `<a:prstDash val="solid"/></a:ln><a:ln w="25400" cap="flat" cmpd="sng" algn="ctr"><a:solidFill><a:schemeClr val="phClr"/></a:solidFill>` +
  `<a:prstDash val="solid"/></a:ln><a:ln w="38100" cap="flat" cmpd="sng" algn="ctr"><a:solidFill><a:schemeClr val="phClr"/></a:solidFill>` +
  `<a:prstDash val="solid"/></a:ln></a:lnStyleLst>` +
  `<a:effectStyleLst><a:effectStyle><a:effectLst/></a:effectStyle><a:effectStyle><a:effectLst/></a:effectStyle>` +
  `<a:effectStyle><a:effectLst/></a:effectStyle></a:effectStyleLst>` +
  `<a:bgFillStyleLst><a:solidFill><a:schemeClr val="phClr"/></a:solidFill>` +
  `<a:solidFill><a:schemeClr val="phClr"/></a:solidFill><a:solidFill><a:schemeClr val="phClr"/></a:solidFill></a:bgFillStyleLst>` +
  `</a:fmtScheme></a:themeElements></a:theme>`

const stylesXml = () => Buffer.from(
  `<w:styles xmlns:w="${W}">` +
  `<w:docDefaults><w:rPrDefault><w:rPr><w:sz w:val="20"/></w:rPr></w:rPrDefault></w:docDefaults>` +
  `<w:style w:type="paragraph" w:default="1" w:styleId="Normal"><w:name w:val="Normal"/></w:style>` +
  `<w:style w:type="paragraph" w:styleId="Heading1"><w:name w:val="heading 1"/><w:basedOn w:val="Normal"/></w:style>` +
  `<w:style w:type="paragraph" w:styleId="Themed"><w:name w:val="Themed"/><w:rPr><w:color w:themeColor="accent1"/></w:rPr></w:style>` +
  `<w:style w:type="character" w:styleId="EmphasisChar"><w:name w:val="Emphasis Char"/><w:rPr><w:i/></w:rPr></w:style>` +
  `<w:style w:type="paragraph" w:styleId="EmphasisPara"><w:name w:val="Emphasis"/><w:rPr><w:i/></w:rPr></w:style>` +
  `</w:styles>`)

const numberingXml = Buffer.from(
  `<w:numbering xmlns:w="${W}"><w:abstractNum w:abstractNumId="0"><w:multiLevelType w:val="multilevel"/>` +
  '<w:lvl w:ilvl="0"><w:start w:val="1"/><w:numFmt w:val="decimal"/><w:lvlText w:val="%1."/></w:lvl>' +
  '<w:lvl w:ilvl="1"><w:start w:val="1"/><w:numFmt w:val="lowerLetter"/><w:lvlText w:val="%2)"/></w:lvl>' +
  '</w:abstractNum><w:num w:numId="5"><w:abstractNumId w:val="0"/></w:num></w:numbering>')

function packageParts(options: { theme?: boolean } = {}): OoxmlZipPart[] {
  const withTheme = options.theme !== false
  const parts: OoxmlZipPart[] = [documentPart()]
  const rels: string[] = []
  const overrides: string[] = []
  parts.push({ name: 'word/styles.xml', data: stylesXml() })
  rels.push(`<Relationship Id="rIdStyles" Type="${REL_NS}/styles" Target="styles.xml"/>`)
  overrides.push('<Override PartName="/word/styles.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.styles+xml"/>')
  parts.push({ name: 'word/numbering.xml', data: numberingXml })
  rels.push(`<Relationship Id="rIdNumbering" Type="${REL_NS}/numbering" Target="numbering.xml"/>`)
  overrides.push('<Override PartName="/word/numbering.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.numbering+xml"/>')
  if (withTheme) {
    parts.push({ name: 'word/theme/theme1.xml', data: Buffer.from(themeXml) })
    rels.push(`<Relationship Id="rIdTheme" Type="${REL_NS}/theme" Target="theme/theme1.xml"/>`)
    overrides.push('<Override PartName="/word/theme/theme1.xml" ContentType="application/vnd.openxmlformats-officedocument.theme+xml"/>')
  }
  parts.push(relsPart(rels.join('')))
  parts.unshift({ name: '[Content_Types].xml', data: contentTypes(overrides.join('')) })
  return parts
}

const roundTrip = (parts: OoxmlZipPart[]): OoxmlZipPart[] => readZipParts(writeZipParts(parts))
const sha256 = (bytes: Buffer | string): string => createHash('sha256').update(bytes).digest('hex')
const partBytes = (parts: OoxmlZipPart[]): Map<string, Buffer> => new Map(parts.map(part => [part.name, Buffer.from(part.data)]))

describe('expanded deterministic list formats', () => {
  it.each(['hex', 'decimalFullWidth', 'decimalEnclosedCircle'] as const)(
    'publishes a %s override without changing unrelated package bytes', numFmt => {
      const parts = packageParts()
      const prepared = prepareStyleAuthoringMutation(parts, {
        modelHash: 'sha256:' + 'c'.repeat(64), styles: importStyleCatalog(parts),
        numberingChecksum: readNumberingCatalog(parts)!.checksum,
        themeChecksum: sha256(themeXml)
      }, [{ op: 'setNumberingOverrideLevel', numId: 5, ilvl: 0,
        level: { numFmt, lvlText: '%1.', start: 19 } }])
      const reopened = roundTrip(prepared.candidateParts)
      expect(readNumberingCatalog(reopened)!.nums[0].overrides[0].level!.numFmt).toBe(numFmt)
      for (const part of reopened) {
        if (part.name !== 'word/numbering.xml') {
          expect(part.data).toEqual(parts.find(source => source.name === part.name)!.data)
        }
      }
      expect(readNumberingCatalog(parts)!.nums[0].overrides).toEqual([])
    })
})

const baseBaseline = (parts: OoxmlZipPart[]) => ({
  modelHash: 'sha256:' + 'a'.repeat(64),
  styles: importStyleCatalog(parts),
  numberingChecksum: readNumberingCatalog(parts)?.checksum ?? null,
  themeChecksum: sha256(parts.find(part => part.name === 'word/theme/theme1.xml')!.data),
  paragraphs: [
    { styleId: 'Themed', numbering: null },
    { styleId: null, numbering: { version: 1 as const, numId: 5, ilvl: 0 } }
  ]
})

describe('expanded authoring plan validation', () => {
  it('plans against the live package and fails closed on dangling references', () => {
    const parts = roundTrip(packageParts())
    const ops: WordStyleAuthoringOp[] = [
      { op: 'linkStyles', paragraphStyleId: 'EmphasisPara', characterStyleId: 'EmphasisChar' },
      { op: 'setThemeColor', slot: 'accent1', color: '00FF00' },
      { op: 'setThemeFont', scheme: 'major', script: 'latin', typeface: 'Georgia' },
      { op: 'setNumberingLevelOverride', numId: 5, ilvl: 0, startOverride: 4 },
      { op: 'setNumberingOverrideLevel', numId: 5, ilvl: 1, level: { numFmt: 'upperLetter', lvlText: '%2.' } },
      { op: 'setNumberingContinuation', numId: 5, ilvl: 0, mode: 'continue' },
      { op: 'linkNumberingStyle', abstractNumId: 0, ilvl: 0, styleId: 'Heading1' }
    ]
    const plan = planStyleAuthoringEdit(parts, ops)
    expect(isWordStyleAuthoringPlan(plan)).toBe(true)
    expect(plan.checksum).toMatch(/^sha256:[a-f0-9]{64}$/)
    expect(() => planStyleAuthoringEdit(parts, [{ op: 'linkStyles', paragraphStyleId: 'Missing', characterStyleId: null }]))
      .toThrow(/not defined/)
    expect(() => planStyleAuthoringEdit(parts, [{ op: 'linkStyles', paragraphStyleId: 'EmphasisChar', characterStyleId: null }]))
      .toThrow(/paragraph style source/)
    expect(() => planStyleAuthoringEdit(parts, [{ op: 'setNumberingLevelOverride', numId: 99, ilvl: 0, startOverride: 1 }]))
      .toThrow(/instance is not defined/)
    expect(() => planStyleAuthoringEdit(parts, [{ op: 'linkNumberingStyle', abstractNumId: 99, ilvl: 0, styleId: null }]))
      .toThrow(/abstract numbering is not defined/)
    expect(() => planStyleAuthoringEdit(parts, [{ op: 'linkNumberingStyle', abstractNumId: 0, ilvl: 0, styleId: 'EmphasisChar' }]))
      .toThrow(/paragraph style/)
    const withoutTheme = roundTrip(packageParts({ theme: false }))
    expect(() => planStyleAuthoringEdit(withoutTheme, [{ op: 'setThemeColor', slot: 'accent1', color: '00FF00' }]))
      .toThrow(/requires a captured theme part/)
    // Structural validation refuses malformed ops before semantics run.
    expect(() => planStyleAuthoringEdit(parts, [{ op: 'setThemeColor', slot: 'accent9', color: '00FF00' } as never]))
      .toThrow(/Invalid Word style authoring plan/)
    expect(() => planStyleAuthoringEdit(parts, [{ op: 'madeUp' } as never])).toThrow(/Invalid Word style authoring plan/)
    // Every DrawingML palette slot is required: clearing one is refused at plan time.
    expect(() => planStyleAuthoringEdit(parts, [{ op: 'setThemeColor', slot: 'accent1', color: null }]))
      .toThrow(/required by the DrawingML color scheme/)
    // A captured theme with an incomplete controlled region refuses its region.
    const incomplete = roundTrip(packageParts())
    incomplete.find(part => part.name === 'word/theme/theme1.xml')!.data =
      Buffer.from(themeXml.replace('<a:accent6><a:srgbClr val="FEDCBA"/></a:accent6>', ''))
    expect(() => planStyleAuthoringEdit(incomplete, [{ op: 'setThemeColor', slot: 'accent1', color: '00FF00' }]))
      .toThrow(/missing a required palette slot/)
    const missingScript = roundTrip(packageParts())
    missingScript.find(part => part.name === 'word/theme/theme1.xml')!.data =
      Buffer.from(themeXml.replace('<a:cs typeface=""/>', ''))
    expect(() => planStyleAuthoringEdit(missingScript, [{ op: 'setThemeFont', scheme: 'major', script: 'latin', typeface: 'Georgia' }]))
      .toThrow(/missing a required script/)
  })
})

describe('expanded authoring source-native preparation', () => {
  it('prepares a candidate plus exact target fields without mutating the source', () => {
    const parts = roundTrip(packageParts())
    const before = partBytes(parts)
    const baseline = baseBaseline(parts)
    const ops: WordStyleAuthoringOp[] = [
      { op: 'setThemeColor', slot: 'accent1', color: '00FF00' },
      { op: 'linkStyles', paragraphStyleId: 'EmphasisPara', characterStyleId: 'EmphasisChar' },
      { op: 'setNumberingOverrideLevel', numId: 5, ilvl: 1, level: { numFmt: 'upperLetter', lvlText: '%2.' } },
      { op: 'setNumberingContinuation', numId: 5, ilvl: 0, mode: 'restart', restartAt: 7 },
      { op: 'linkNumberingStyle', abstractNumId: 0, ilvl: 0, styleId: 'Heading1' }
    ]
    const prepared = prepareStyleAuthoringMutation(parts, baseline, ops)
    expect(prepared.changed).toBe(true)
    expect(Object.isFrozen(prepared.plan)).toBe(true)
    // Source package and accepted model are untouched.
    for (const [name, bytes] of before) {
      expect(parts.find(part => part.name === name)!.data.equals(bytes)).toBe(true)
    }
    expect(importStyleCatalog(parts)!.styles.find(style => style.styleId === 'EmphasisPara')!.link ?? null).toBeNull()
    // Candidate carries every edit.
    const candidateStyles = readStyleCatalog(prepared.candidateParts)!
    expect(candidateStyles.styles.find(style => style.styleId === 'EmphasisPara')!.link).toBe('EmphasisChar')
    expect(candidateStyles.styles.find(style => style.styleId === 'EmphasisChar')!.link).toBe('EmphasisPara')
    expect(readTheme(prepared.candidateParts)!.colors.accent1).toBe('00FF00')
    expect(readTheme(prepared.candidateParts)!.fonts.major!.latin).toBe('Cambria')
    const candidateNumbering = readNumberingCatalog(prepared.candidateParts)!
    const override = candidateNumbering.nums.find(num => num.numId === 5)!.overrides
    expect(override.find(entry => entry.ilvl === 1)!.level).toMatchObject({ numFmt: 'upperLetter' })
    expect(override.find(entry => entry.ilvl === 0)!.startOverride).toBe(7)
    expect(candidateNumbering.abstracts[0].levels[0].pStyle).toBe('Heading1')
    // Exact target fields are derived from the candidate.
    expect(prepared.target.wordStyles!.checksum).toBe('sha256:' + candidateStyles.checksum)
    expect(prepared.target.wordStyles!.styles.find(style => style.styleId === 'EmphasisChar')!.link).toBe('EmphasisPara')
    expect(prepared.target.display.Themed).toMatchObject({ color: '00FF00' })
    expect(prepared.target.theme!.colors.accent1).toBe('00FF00')
    const numberingTarget = prepared.target.numbering as { abstracts: Array<{ levels: Array<{ pStyle: string | null }> }> }
    expect(numberingTarget.abstracts[0].levels[0].pStyle).toBe('Heading1')
    expect(prepared.target.numberingLabels).toEqual([null, '7.'])
    // Proof pins the source the mutation was prepared under.
    expect(prepared.proof.modelHash).toBe(baseline.modelHash)
    expect(prepared.proof.sourceStyleChecksum).toBe(importStyleCatalog(parts)!.checksum)
    expect(prepared.proof.sourceNumberingChecksum).toBe(readNumberingCatalog(parts)!.checksum)
    expect(prepared.proof.sourceThemeChecksum).toBe(sha256(parts.find(part => part.name === 'word/theme/theme1.xml')!.data))
    expect(prepared.proof.sourcePackageHash).toMatch(/^[a-f0-9]{64}$/)
    expect(prepared.proof.planDigest).toBe(sha256(JSON.stringify(prepared.plan.ops)))
    // A numbering-only edit never rewrites the styles part.
    const numberingOnly = prepareStyleAuthoringMutation(parts, baseline,
      [{ op: 'setNumberingContinuation', numId: 5, ilvl: 0, mode: 'restart', restartAt: 2 }])
    expect(numberingOnly.candidateParts.find(part => part.name === 'word/styles.xml')!.data.equals(before.get('word/styles.xml')!)).toBe(true)
  })

  it('fails closed on stale, malformed or mismatched baselines', () => {
    const parts = roundTrip(packageParts())
    const baseline = baseBaseline(parts)
    expect(() => prepareStyleAuthoringMutation(parts, { ...baseline, modelHash: 'nope' }, []))
      .toThrow(/Invalid canonical model hash/)
    expect(() => prepareStyleAuthoringMutation(parts, { ...baseline, numberingChecksum: 'f'.repeat(64) }, []))
      .toThrow(/numbering part changed/)
    expect(() => prepareStyleAuthoringMutation(parts, { ...baseline, themeChecksum: 'f'.repeat(64) }, []))
      .toThrow(/theme part changed/)
    expect(() => prepareStyleAuthoringMutation(parts, { ...baseline, styles: { ...baseline.styles!, checksum: 'sha256:' + '0'.repeat(64) } }, []))
      .toThrow(/styles part changed/)
    // Mutating the captured numbering part invalidates the pinned baseline.
    parts.find(part => part.name === 'word/numbering.xml')!.data =
      Buffer.from(numberingXml.toString().replace('<w:start w:val="1"/>', '<w:start w:val="2"/>'))
    expect(() => prepareStyleAuthoringMutation(parts, baseline, [])).toThrow(/stale/)
  })

  it('keeps a no-op preparation byte-identical and reimports through a real ZIP', () => {
    const parts = roundTrip(packageParts())
    const before = partBytes(parts)
    const prepared = prepareStyleAuthoringMutation(parts, baseBaseline(parts), [])
    expect(prepared.changed).toBe(false)
    expect(prepared.proof.planDigest).toBe(sha256('[]'))
    for (const [name, bytes] of before) {
      expect(prepared.candidateParts.find(part => part.name === name)!.data.equals(bytes)).toBe(true)
    }
    // Candidate survives a real ZIP round trip with identical derived fields.
    const reimported = roundTrip(prepared.candidateParts)
    expect(importStyleCatalog(reimported)).toEqual(prepared.target.wordStyles)
    expect(readNumberingCatalog(reimported)!.checksum).toBe(readNumberingCatalog(prepared.candidateParts)!.checksum)
    // Raw ZIP bytes and the model JSON hash are separate, stable domains.
    const rawZipHash = sha256(writeZipParts(prepared.candidateParts))
    const modelJsonHash = sha256(JSON.stringify(prepared.target.wordStyles))
    expect(rawZipHash).not.toBe(modelJsonHash)
    expect(sha256(writeZipParts(prepared.candidateParts))).toBe(rawZipHash)
  })
})
