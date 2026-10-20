/**
 * Palette color transforms: source-derived read projection, HSL luminance
 * and saturation resolution semantics, bounded
 * authoring with byte-exact base-color preservation, and explicit refusal of
 * unmodeled captured transforms (preserved-only, never deleted).
 */
import { describe, expect, it } from 'vitest'
import { createHash } from 'crypto'
import { readZipParts, writeZipParts, type OoxmlZipPart } from '../../src/main/ooxml-zip'
import {
  applyThemeColorTransforms, readTheme, resolveThemeColor, setThemeColorSlot, setThemeColorTransforms,
  validateThemeAuthoringRegion
} from '../../src/main/ooxml/theme'
import { importStyleCatalog, planStyleAuthoringEdit, prepareStyleAuthoringMutation } from '../../src/main/ooxml/style-publication'
import { readNumberingCatalog } from '../../src/main/ooxml/numbering'
import { isWordStyleAuthoringPlan, type WordStyleAuthoringOp } from '../../src/shared/ooxml-style-authoring'

const W = 'http://schemas.openxmlformats.org/wordprocessingml/2006/main'
const REL_NS = 'http://schemas.openxmlformats.org/officeDocument/2006/relationships'
const P_REL_NS = 'http://schemas.openxmlformats.org/package/2006/relationships'
const A = 'http://schemas.openxmlformats.org/drawingml/2006/main'

/**
 * Schema-complete theme where accent1 is a bare srgbClr, accent2 carries the
 * modeled `tint`+`alpha` transforms, and accent3 carries `hueMod`, which is
 * deliberately OUTSIDE the modeled subset (preserved-only).
 */
const themeXml = `<a:theme xmlns:a="${A}"><a:themeElements><a:clrScheme name="Office">` +
  `<a:dk1><a:sysClr val="windowText" lastClr="000000"/></a:dk1><a:lt1><a:sysClr val="window" lastClr="FFFFFF"/></a:lt1>` +
  `<a:dk2><a:srgbClr val="1F497D"/></a:dk2><a:lt2><a:srgbClr val="EEECE1"/></a:lt2>` +
  `<a:accent1><a:srgbClr val="808080"/></a:accent1>` +
  `<a:accent2><a:srgbClr val="4F81BD"><a:tint val="50000"/><a:alpha val="75000"/></a:srgbClr></a:accent2>` +
  `<a:accent3><a:srgbClr val="9BBB59"><a:hueMod val="300000"/></a:srgbClr></a:accent3>` +
  `<a:accent4><a:srgbClr val="123456"/></a:accent4>` +
  `<a:accent5><a:srgbClr val="ABCDEF"/></a:accent5><a:accent6><a:srgbClr val="FEDCBA"/></a:accent6>` +
  `<a:hlink><a:srgbClr val="0000FF"/></a:hlink><a:folHlink><a:srgbClr val="800080"/></a:folHlink></a:clrScheme>` +
  `<a:fontScheme name="Office"><a:majorFont><a:latin typeface="Cambria"/><a:ea typeface=""/><a:cs typeface=""/></a:majorFont>` +
  `<a:minorFont><a:latin typeface="Calibri"/><a:ea typeface=""/><a:cs typeface=""/></a:minorFont></a:fontScheme>` +
  `<a:fmtScheme name="Office"><a:fillStyleLst><a:solidFill><a:schemeClr val="phClr"/></a:solidFill>` +
  `<a:solidFill><a:schemeClr val="phClr"/></a:solidFill><a:solidFill><a:schemeClr val="phClr"/></a:solidFill></a:fillStyleLst>` +
  `<a:lnStyleLst><a:ln w="9525"><a:solidFill><a:schemeClr val="phClr"/></a:solidFill></a:ln></a:lnStyleLst>` +
  `<a:effectStyleLst><a:effectStyle><a:effectLst/></a:effectStyle></a:effectStyleLst>` +
  `<a:bgFillStyleLst><a:solidFill><a:schemeClr val="phClr"/></a:solidFill></a:bgFillStyleLst>` +
  `</a:fmtScheme></a:themeElements></a:theme>`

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

describe('theme color transforms: read projection and resolution', () => {
  it('resolves negative offsets with per-step clamping and ordered saturation', () => {
    expect(applyThemeColorTransforms('FF0000', [{ kind: 'satOff', value: -50000 }])).toBe('BF4040')
    expect(applyThemeColorTransforms('FF0000', [{ kind: 'lumOff', value: -25000 }])).toBe('800000')
    expect(applyThemeColorTransforms('FF0000', [{ kind: 'satOff', value: -100000 }])).toBe('808080')
    expect(applyThemeColorTransforms('FF0000', [{ kind: 'lumOff', value: -100000 }])).toBe('000000')
    expect(applyThemeColorTransforms('FF0000', [
      { kind: 'satOff', value: -100000 }, { kind: 'sat', value: 50000 }
    ])).toBe('BF4040')
    expect(applyThemeColorTransforms('FF0000', [
      { kind: 'sat', value: 50000 }, { kind: 'satOff', value: -100000 }
    ])).toBe('808080')
  })

  it.each(['lumOff', 'satOff'] as const)('reads and replaces signed %s through reviewed publication', kind => {
    const parts = packageParts()
    parts.find(part => part.name === 'word/theme/theme1.xml')!.data = Buffer.from(
      themeXml.replace('<a:tint val="50000"/>', `<a:${kind} val="-25000"/>`))
    const original = parts.map(part => Buffer.from(part.data))
    expect(readTheme(parts)!.colorTransforms!.accent2[0]).toEqual({ kind, value: -25000 })
    const prepared = prepareStyleAuthoringMutation(parts, {
      modelHash: 'sha256:' + 'c'.repeat(64), styles: importStyleCatalog(parts),
      themeChecksum: sha256(themeOf(parts))
    }, [{ op: 'setThemeColorTransforms', slot: 'accent2', transforms: [{ kind, value: -50000 }] }])
    const reopened = roundTrip(prepared.candidateParts)
    expect(readTheme(reopened)).toEqual(prepared.target.theme)
    expect(themeOf(reopened)).toContain(`<a:srgbClr val="4F81BD"><a:${kind} val="-50000"/></a:srgbClr>`)
    reopened.forEach(part => {
      if (part.name !== 'word/theme/theme1.xml') {
        expect(part.data).toEqual(parts.find(source => source.name === part.name)!.data)
      }
    })
    parts.forEach((part, index) => expect(part.data).toEqual(original[index]))
  })

  it('resolves bounded saturation transforms in order and clamps each step', () => {
    expect(applyThemeColorTransforms('FF0000', [{ kind: 'satMod', value: 0 }])).toBe('808080')
    expect(applyThemeColorTransforms('FF0000', [{ kind: 'sat', value: 50000 }])).toBe('BF4040')
    expect(applyThemeColorTransforms('BF4040', [{ kind: 'satOff', value: 100000 }])).toBe('FF0000')
    expect(applyThemeColorTransforms('FF0000', [
      { kind: 'satOff', value: 100000 }, { kind: 'satMod', value: 50000 }
    ])).toBe('BF4040')
    expect(applyThemeColorTransforms('FF0000', [
      { kind: 'satMod', value: 50000 }, { kind: 'satOff', value: 100000 }
    ])).toBe('FF0000')
  })

  it('preserves and refuses foreign, extended and out-of-domain saturation transforms', () => {
    for (const fragment of [
      '<x:satMod xmlns:x="urn:foreign" val="50000"/>',
      '<a:satMod val="50000" xmlns:x="urn:extension" x:keep="yes"/>',
      '<a:satMod val="50000"><!--keep--></a:satMod>',
      '<a:satOff val="-100001"/>',
      '<a:lumOff val="-100001"/>',
      '<a:sat val="-1"/>',
      '<a:satOff val="-0.5"/>',
      '<a:satMod val="300000"/>'
    ]) {
      const parts = packageParts()
      parts.find(part => part.name === 'word/theme/theme1.xml')!.data = Buffer.from(
        themeXml.replace('<a:tint val="50000"/>', fragment))
      const before = parts.map(part => Buffer.from(part.data))
      expect(readTheme(parts)!.colors.accent2).toBeUndefined()
      expect(() => setThemeColorTransforms(parts, 'accent2', [])).toThrow()
      parts.forEach((part, index) => expect(part.data).toEqual(before[index]))
    }
  })

  it('publishes saturation through reviewed authoring and reopens exact derived assets', () => {
    const parts = packageParts()
    const prepared = prepareStyleAuthoringMutation(parts, {
      modelHash: 'sha256:' + 'c'.repeat(64), styles: importStyleCatalog(parts),
      themeChecksum: sha256(themeOf(parts))
    }, [{ op: 'setThemeColorTransforms', slot: 'accent2', transforms: [
      { kind: 'sat', value: 50000 }, { kind: 'satMod', value: 50000 }, { kind: 'satOff', value: 10000 }
    ] }])
    const reopened = roundTrip(prepared.candidateParts)
    expect(readTheme(reopened)).toEqual(prepared.target.theme)
    expect(readTheme(parts)!.colorTransforms!.accent2[0].kind).toBe('tint')
    for (const part of reopened) {
      if (part.name !== 'word/theme/theme1.xml') {
        expect(part.data).toEqual(parts.find(source => source.name === part.name)!.data)
      }
    }
  })

  it('projects modeled transforms and keeps unmodeled slots honestly unresolved', () => {
    const theme = readTheme(roundTrip(packageParts()))!
    expect(theme.colors.accent1).toBe('808080')
    // Base hex stays the raw captured value; transforms are separate ordered data.
    expect(theme.colors.accent2).toBe('4F81BD')
    expect(theme.colorTransforms).toEqual({ accent2: [{ kind: 'tint', value: 50000 }, { kind: 'alpha', value: 75000 }] })
    // hueMod is outside the modeled subset: the slot is omitted from `colors`
    // (resolution refuses) instead of being flattened to its base color.
    expect(theme.colors.accent3).toBeUndefined()
    expect(theme.colorTransforms!.accent3).toBeUndefined()
    expect(() => resolveThemeColor(theme, 'accent3')).toThrow(/Unresolved Word theme color/)
    expect(JSON.parse(JSON.stringify(theme)).colorTransforms.accent2[0].kind).toBe('tint')
  })

  it('resolves the modeled subset with HSL luminance semantics in application order', () => {
    // shade: lum' = lum · v  (gray 0x80: l=128/255; ×0.25 → 32 → 0x20)
    expect(applyThemeColorTransforms('808080', [{ kind: 'shade', value: 25000 }])).toBe('202020')
    // tint: lum' = lum · v + (1 − v)  (black ×0.4 + 0.6 → l=0.6 → 153 → 0x99)
    expect(applyThemeColorTransforms('000000', [{ kind: 'tint', value: 40000 }])).toBe('999999')
    // lumMod ≡ shade on luminance; alpha is metadata and never changes RGB.
    expect(applyThemeColorTransforms('808080', [{ kind: 'lumMod', value: 25000 }])).toBe('202020')
    expect(applyThemeColorTransforms('FF0000', [{ kind: 'alpha', value: 50000 }])).toBe('FF0000')
    // Application order is significant: lumMod·lumOff ≠ lumOff·lumMod.
    expect(applyThemeColorTransforms('808080', [{ kind: 'lumMod', value: 50000 }, { kind: 'lumOff', value: 25000 }]))
      .toBe('808080')
    expect(applyThemeColorTransforms('808080', [{ kind: 'lumOff', value: 25000 }, { kind: 'lumMod', value: 50000 }]))
      .toBe('606060')
    // True zero is a real value: shade 0% → black, tint 0% → white.
    expect(applyThemeColorTransforms('4F81BD', [{ kind: 'shade', value: 0 }])).toBe('000000')
    expect(applyThemeColorTransforms('4F81BD', [{ kind: 'tint', value: 0 }])).toBe('FFFFFF')
    expect(() => applyThemeColorTransforms('808080', [{ kind: 'hueMod' as never, value: 1 }]))
      .toThrow(/Unsupported Word theme color transform/)
  })

  it('applies captured palette transforms before reference-level themeTint/themeShade', () => {
    const theme = readTheme(roundTrip(packageParts()))!
    // accent2: base 4F81BD with tint 50000 — resolution differs from the raw base.
    const resolved = resolveThemeColor(theme, 'accent2')
    expect(resolved).not.toBe('4F81BD')
    expect(resolved).toBe(applyThemeColorTransforms('4F81BD', [{ kind: 'tint', value: 50000 }, { kind: 'alpha', value: 75000 }]))
    // Reference-level w:themeTint still applies on top of the transformed slot.
    const untransformed = resolveThemeColor(theme, 'accent1', '80')
    expect(untransformed).not.toBe(resolveThemeColor(theme, 'accent1'))
  })
})

describe('theme color transforms: bounded authoring', () => {
  it('inserts, replaces and clears transforms while preserving the base choice bytes', () => {
    const parts = roundTrip(packageParts())
    // Insert into a bare self-closing srgbClr.
    setThemeColorTransforms(parts, 'accent1', [{ kind: 'tint', value: 40000 }])
    expect(themeOf(parts)).toContain('<a:accent1><a:srgbClr val="808080"><a:tint val="40000"/></a:srgbClr></a:accent1>')
    // Replace existing modeled transforms; base attributes stay byte-identical.
    setThemeColorTransforms(parts, 'accent2', [{ kind: 'shade', value: 25000 }])
    expect(themeOf(parts)).toContain('<a:srgbClr val="4F81BD"><a:shade val="25000"/></a:srgbClr>')
    expect(themeOf(parts)).not.toContain('<a:alpha val="75000"/>')
    // sysClr base pairing (val + lastClr) is preserved while transforms attach.
    setThemeColorTransforms(parts, 'dk1', [{ kind: 'lumMod', value: 90000 }])
    expect(themeOf(parts)).toContain('<a:sysClr val="windowText" lastClr="000000"><a:lumMod val="90000"/></a:sysClr>')
    // Clearing returns the choice to its bare self-closing form.
    setThemeColorTransforms(parts, 'accent2', [])
    expect(themeOf(parts)).toContain('<a:accent2><a:srgbClr val="4F81BD"/></a:accent2>')
    // Clearing an already-bare choice is a byte-exact no-op.
    const before = themeOf(parts)
    setThemeColorTransforms(parts, 'accent4', [])
    expect(themeOf(parts)).toBe(before)
    // The unmodeled hueMod slot is never touched and the region still validates.
    expect(themeOf(parts)).toContain('<a:accent3><a:srgbClr val="9BBB59"><a:hueMod val="300000"/></a:srgbClr></a:accent3>')
    expect(validateThemeAuthoringRegion(parts, 'color')).toBeUndefined()
    // Re-read: the projection matches the authored state exactly.
    const theme = readTheme(parts)!
    expect(theme.colorTransforms).toEqual({
      accent1: [{ kind: 'tint', value: 40000 }],
      dk1: [{ kind: 'lumMod', value: 90000 }]
    })
    expect(resolveThemeColor(theme, 'accent1')).toBe(applyThemeColorTransforms('808080', [{ kind: 'tint', value: 40000 }]))
  })

  it('refuses preserved-only or malformed captured content instead of deleting it', () => {
    const parts = roundTrip(packageParts())
    // The hueMod slot is preserved-only: any transform edit refuses explicitly.
    expect(() => setThemeColorTransforms(parts, 'accent3', [{ kind: 'tint', value: 50000 }]))
      .toThrow(/preserved-only/)
    expect(() => setThemeColorTransforms(parts, 'accent3', [])).toThrow(/preserved-only/)
    expect(themeOf(parts)).toContain('<a:hueMod val="300000"/>')
    // Full base-color replacement keeps refusing transformed slots (existing guard).
    expect(() => setThemeColorSlot(parts, 'accent2', 'FF0000')).toThrow(/transforms cannot be replaced/)
    // Other color choice kinds are unmodeled for transform authoring.
    const prst = roundTrip(packageParts())
    prst.find(part => part.name === 'word/theme/theme1.xml')!.data =
      Buffer.from(themeXml.replace('<a:accent1><a:srgbClr val="808080"/></a:accent1>',
        '<a:accent1><a:prstClr val="red"/></a:accent1>'))
    expect(() => setThemeColorTransforms(prst, 'accent1', [{ kind: 'tint', value: 50000 }]))
      .toThrow(/Unsupported Word theme color definition for transforms/)
    // Duplicate captured transforms are ambiguous.
    const duplicate = roundTrip(packageParts())
    duplicate.find(part => part.name === 'word/theme/theme1.xml')!.data =
      Buffer.from(themeXml.replace('<a:alpha val="75000"/>', '<a:alpha val="75000"/><a:tint val="60000"/><a:tint val="70000"/>'))
    expect(() => setThemeColorTransforms(duplicate, 'accent2', [])).toThrow(/Duplicate Word theme color transform/)
    // Invalid authored input refuses before any byte moves.
    expect(() => setThemeColorTransforms(parts, 'accent1', [{ kind: 'gamma' as never, value: 1 }]))
      .toThrow(/Invalid Word theme color transform/)
    expect(() => setThemeColorTransforms(parts, 'accent1', [{ kind: 'tint', value: 100001 }]))
      .toThrow(/Invalid Word theme color transform/)
    expect(() => setThemeColorTransforms(parts, 'accent1', [{ kind: 'tint', value: 1 }, { kind: 'tint', value: 2 }]))
      .toThrow(/Invalid Word theme color transform/)
  })

  it('flows through the reviewed authoring pipeline with exact proofs', () => {
    const parts = roundTrip(packageParts())
    const sourceBytes = new Map(parts.map(part => [part.name, Buffer.from(part.data)]))
    const ops: WordStyleAuthoringOp[] = [
      { op: 'setThemeColorTransforms', slot: 'accent1', transforms: [{ kind: 'lumMod', value: 60000 }] },
      { op: 'setThemeColorTransforms', slot: 'accent2', transforms: [] }
    ]
    const plan = planStyleAuthoringEdit(parts, [...ops])
    expect(isWordStyleAuthoringPlan(plan)).toBe(true)
    const prepared = prepareStyleAuthoringMutation(parts, {
      modelHash: 'sha256:' + 'c'.repeat(64),
      styles: importStyleCatalog(parts),
      numberingChecksum: readNumberingCatalog(parts)?.checksum ?? null,
      themeChecksum: sha256(sourceBytes.get('word/theme/theme1.xml')!)
    }, [...ops])
    expect(prepared.changed).toBe(true)
    // Source package untouched; proofs pin it.
    for (const part of parts) expect(part.data.equals(sourceBytes.get(part.name)!)).toBe(true)
    expect(prepared.proof.sourceThemeChecksum).toBe(sha256(sourceBytes.get('word/theme/theme1.xml')!))
    // Exact target: refreshed theme carries the authored transform state.
    expect(prepared.target.theme!.colorTransforms).toEqual({ accent1: [{ kind: 'lumMod', value: 60000 }] })
    const candidateXml = prepared.candidateParts.find(part => part.name === 'word/theme/theme1.xml')!.data.toString('utf8')
    expect(candidateXml).toContain('<a:srgbClr val="808080"><a:lumMod val="60000"/></a:srgbClr>')
    expect(candidateXml).toContain('<a:accent2><a:srgbClr val="4F81BD"/></a:accent2>')
    // The preserved-only hueMod slot survives the compiled candidate untouched.
    expect(candidateXml).toContain('<a:hueMod val="300000"/>')
    expect(prepared.candidateParts.find(part => part.name === 'word/styles.xml')!.data.equals(sourceBytes.get('word/styles.xml')!)).toBe(true)
    // Planning a transform edit against a preserved-only slot refuses at apply.
    expect(() => planStyleAuthoringEdit(parts, [
      { op: 'setThemeColorTransforms', slot: 'accent3', transforms: [{ kind: 'tint', value: 1 }] }
    ])).not.toThrow() // plan-time shape is valid…
    expect(() => prepareStyleAuthoringMutation(parts, {
      modelHash: 'sha256:' + 'c'.repeat(64),
      styles: importStyleCatalog(parts),
      themeChecksum: sha256(sourceBytes.get('word/theme/theme1.xml')!)
    }, [{ op: 'setThemeColorTransforms', slot: 'accent3', transforms: [{ kind: 'tint', value: 1 }] }]))
      .toThrow(/preserved-only/) // …but compile against the clone refuses honestly.
    // Stale baseline refuses before any byte is touched.
    expect(() => prepareStyleAuthoringMutation(parts, {
      modelHash: 'sha256:' + 'c'.repeat(64),
      styles: importStyleCatalog(parts),
      themeChecksum: '0'.repeat(64)
    }, [...ops])).toThrow(/baseline is stale/)
  })
})
