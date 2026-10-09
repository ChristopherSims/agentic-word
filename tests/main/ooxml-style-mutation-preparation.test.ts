import { describe, expect, it } from 'vitest'
import { readZipParts, writeZipParts, type OoxmlZipPart } from '../../src/main/ooxml-zip'
import {
  defineStyle, readStyleCatalog, setDocDefaultProperty, setStyleDefault, setStyleMetadata, setStyleProperty,
  validateStylePropertyEdit
} from '../../src/main/ooxml/styles'
import {
  compileStyleCatalogEdit, importStyleCatalog, planStyleCatalogEdit, prepareStyleCatalogMutation,
  type WordStyleMutationBaseline
} from '../../src/main/ooxml/style-publication'

const W = 'http://schemas.openxmlformats.org/wordprocessingml/2006/main'
const REL_NS = 'http://schemas.openxmlformats.org/officeDocument/2006/relationships'
const P_REL_NS = 'http://schemas.openxmlformats.org/package/2006/relationships'
const A = 'http://schemas.openxmlformats.org/drawingml/2006/main'
const MODEL_HASH = 'sha256:' + 'ab'.repeat(32)

const contentTypes = (extras = '') => Buffer.from(
  `<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">` +
  `<Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>` +
  `<Default Extension="xml" ContentType="application/xml"/>` +
  `<Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/>` +
  `${extras}</Types>`)

const documentPart = () =>
  ({ name: 'word/document.xml', data: Buffer.from(`<w:document xmlns:w="${W}"><w:body><w:p/></w:body></w:document>`) })

const themeXml = `<a:theme xmlns:a="${A}"><a:themeElements><a:clrScheme name="Office">` +
  `<a:accent1><a:srgbClr val="FF0000"/></a:accent1></a:clrScheme>` +
  `<a:fontScheme name="Office"><a:majorFont><a:latin typeface="Cambria"/></a:majorFont>` +
  `<a:minorFont><a:latin typeface="Calibri"/></a:minorFont></a:fontScheme></a:themeElements></a:theme>`

const stylesXml = (extra = '', defaults = '<w:rPrDefault><w:rPr><w:sz w:val="20"/><w:color w:val="111111"/></w:rPr></w:rPrDefault>') =>
  Buffer.from(
    `<w:styles xmlns:w="${W}"><w:docDefaults>${defaults}</w:docDefaults>` +
    `<w:style w:type="paragraph" w:default="1" w:styleId="Normal"><w:name w:val="Normal"/></w:style>` +
    `<w:style w:type="paragraph" w:styleId="Heading1"><w:name w:val="heading 1"/><w:basedOn w:val="Normal"/>` +
    `<w:rPr><w:b/><w:color w:themeColor="accent1"/><w:sz w:val="32"/><w:customExtension w:data="keep"/></w:rPr></w:style>` +
    `<w:style w:type="character" w:styleId="EmphasisChar"><w:name w:val="Emphasis Char"/><w:rPr><w:i/></w:rPr></w:style>` +
    `<w:style w:type="numbering" w:styleId="NumStyle"><w:name w:val="Num Style"/></w:style>` +
    extra + '</w:styles>')

const listStyles =
  `<w:style w:type="paragraph" w:styleId="ListNum"><w:name w:val="List Num"/><w:basedOn w:val="Normal"/>` +
  `<w:pPr><w:numPr><w:ilvl w:val="0"/><w:numId w:val="5"/></w:numPr></w:pPr></w:style>`

const numberingXml = Buffer.from(
  `<w:numbering xmlns:w="${W}"><w:abstractNum w:abstractNumId="0">` +
  '<w:lvl w:ilvl="0"><w:start w:val="1"/><w:numFmt w:val="decimal"/><w:lvlText w:val="%1."/></w:lvl>' +
  '</w:abstractNum><w:num w:numId="5"><w:abstractNumId w:val="0"/></w:num></w:numbering>')

function packageParts(options: { styles?: Buffer; numbering?: Buffer; theme?: boolean } = {}): OoxmlZipPart[] {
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
  parts.push({ name: 'word/_rels/document.xml.rels', data: Buffer.from(`<Relationships xmlns="${P_REL_NS}">${rels.join('')}</Relationships>`) })
  parts.unshift({ name: '[Content_Types].xml', data: contentTypes(overrides.join('')) })
  return parts
}

const roundTrip = (parts: OoxmlZipPart[]): OoxmlZipPart[] => readZipParts(writeZipParts(parts))

describe('OOXML style property value validation', () => {
  const parts = () => roundTrip(packageParts({ styles: stylesXml(), theme: true }))

  it('accepts the supported scalar subset and preserves capture order on inserts', () => {
    const target = parts()
    setStyleProperty(target, 'EmphasisChar', 'rPr', 'w:b', {})
    // Schema-ordered insertion: w:b precedes the captured w:i.
    expect(target.find(part => part.name === 'word/styles.xml')!.data.toString())
      .toContain('<w:rPr><w:b/><w:i/></w:rPr>')
    setStyleProperty(target, 'Heading1', 'rPr', 'w:color', { val: '00B050' })
    setStyleProperty(target, 'Heading1', 'rPr', 'w:rFonts', { asciiTheme: 'majorHAnsi' })
    setStyleProperty(target, 'Heading1', 'pPr', 'w:ind', { left: '-720', hanging: '360' })
    setStyleProperty(target, 'Heading1', 'pPr', 'w:spacing', { before: '120', line: '360', lineRule: 'exact' })
    setStyleProperty(target, 'Heading1', 'pPr', 'w:jc', { val: 'both' })
    setStyleProperty(target, 'Heading1', 'rPr', 'w:u', { val: 'wavyHeavy' })
    setStyleProperty(target, 'Heading1', 'rPr', 'w:lang', { val: 'en-US' })
    setStyleProperty(target, 'Heading1', 'rPr', 'w:vertAlign', { val: 'superscript' })
    setDocDefaultProperty(target, 'pPr', 'w:outlineLvl', { val: '1' })
    const catalog = readStyleCatalog(target)!
    expect(catalog.styles.find(style => style.styleId === 'Heading1')!.runProperties).toContain('w:val="00B050"')
    // Paired supplementary-plane characters are legal XML text.
    setStyleProperty(target, 'Heading1', 'rPr', 'w:rFonts', { ascii: 'Acme 𐍈nest' })
    expect(readStyleCatalog(target)!.styles.find(style => style.styleId === 'Heading1')!.runProperties).toContain('𐍈nest')
  })

  it('refuses invalid colors, sizes, enums, booleans and conflicting attribute groups', () => {
    const target = parts()
    expect(() => setStyleProperty(target, 'Heading1', 'rPr', 'w:color', { val: 'red' })).toThrow(/color/)
    expect(() => setStyleProperty(target, 'Heading1', 'rPr', 'w:color', { val: 'GGGGGG' })).toThrow(/color/)
    expect(() => setStyleProperty(target, 'Heading1', 'rPr', 'w:color', { val: '123456', themeColor: 'accent1' }))
      .toThrow(/Conflicting/)
    expect(() => setStyleProperty(target, 'Heading1', 'rPr', 'w:color', { themeTint: '80', themeShade: '80' }))
      .toThrow(/Conflicting/)
    expect(() => setStyleProperty(target, 'Heading1', 'rPr', 'w:color', { themeColor: 'chartreuse' }))
      .toThrow(/theme color/)
    expect(() => setStyleProperty(target, 'Heading1', 'rPr', 'w:color', { themeTint: '8' })).toThrow(/tint/)
    expect(() => setStyleProperty(target, 'Heading1', 'rPr', 'w:sz', { val: '0' })).toThrow(/range/)
    expect(() => setStyleProperty(target, 'Heading1', 'rPr', 'w:sz', { val: '-12' })).toThrow(/range/)
    expect(() => setStyleProperty(target, 'Heading1', 'rPr', 'w:sz', { val: '99999' })).toThrow(/range/)
    expect(() => setStyleProperty(target, 'Heading1', 'rPr', 'w:sz', { val: 'abc' })).toThrow(/range/)
    expect(() => setStyleProperty(target, 'Heading1', 'pPr', 'w:jc', { val: 'sideways' })).toThrow(/Unsupported value/)
    expect(() => setStyleProperty(target, 'Heading1', 'rPr', 'w:u', { val: 'triple' })).toThrow(/Unsupported value/)
    expect(() => setStyleProperty(target, 'Heading1', 'rPr', 'w:b', { val: 'yes' })).toThrow(/boolean/)
    expect(() => setStyleProperty(target, 'Heading1', 'pPr', 'w:spacing', { after: '-1' })).toThrow(/range/)
    expect(() => setStyleProperty(target, 'Heading1', 'pPr', 'w:spacing', { lineRule: 'sometimes' }))
      .toThrow(/Unsupported value/)
    expect(() => setStyleProperty(target, 'Heading1', 'pPr', 'w:outlineLvl', { val: '10' })).toThrow(/range/)
    expect(() => setStyleProperty(target, 'Heading1', 'rPr', 'w:rFonts', { asciiTheme: 'fancyTheme' }))
      .toThrow(/theme font/)
    // The failed edits above left the part untouched.
    expect(readStyleCatalog(target)!.styles.find(style => style.styleId === 'Heading1')!.runProperties)
      .toContain('w:themeColor="accent1"')
  })

  it('refuses complex properties, unsupported tags, prefixed attributes and XML-unsafe strings', () => {
    const target = parts()
    for (const tag of ['w:tabs', 'w:numPr', 'w:pBdr', 'w:sectPr']) {
      expect(() => setStyleProperty(target, 'Heading1', 'pPr', tag, {})).toThrow(/Complex/)
    }
    expect(() => setStyleProperty(target, 'Heading1', 'rPr', 'w:customExtension', { data: 'x' }))
      .toThrow(/Unsupported Word style property/)
    // Prefixed/namespaced attribute keys refuse (no alias confusion possible).
    expect(() => setStyleProperty(target, 'Heading1', 'rPr', 'w:color', { 'w:val': '123456' } as Record<string, string>))
      .toThrow(/attribute/)
    expect(() => setStyleProperty(target, 'Heading1', 'rPr', 'w:color', { 'xml:lang': 'en' } as Record<string, string>))
      .toThrow(/attribute/)
    // Unpaired surrogates and control characters refuse everywhere.
    expect(() => setStyleProperty(target, 'Heading1', 'rPr', 'w:rFonts', { ascii: 'Bad\ud800Font' }))
      .toThrow(/XML-unsafe/)
    expect(() => setStyleProperty(target, 'Heading1', 'rPr', 'w:rFonts', { ascii: 'Bad' + String.fromCharCode(0xdc00) + 'Font' }))
      .toThrow(/XML-unsafe/)
    expect(() => setStyleProperty(target, 'Heading1', 'rPr', 'w:rFonts', { ascii: 'Bad\tFont' }))
      .not.toThrow() // tab is legal XML 1.0 character data in attributes after normalization
    expect(() => setStyleMetadata(target, 'Heading1', { name: 'Bad\udc00Name' })).toThrow(/Invalid/)
    expect(() => defineStyle(target, { styleId: 'Fresh', type: 'paragraph', name: 'Fresh\ud800' })).toThrow(/Invalid/)
    expect(() => defineStyle(target, {
      styleId: 'Fresh2', type: 'paragraph', name: 'Fresh Two', runProperties: { 'w:sz': { val: '1' } }
    })).toThrow(/range/)
    // The same rules apply to document defaults.
    expect(() => setDocDefaultProperty(target, 'rPr', 'w:color', { val: 'nothex' })).toThrow(/color/)
    expect(() => validateStylePropertyEdit('pPr', 'w:tabs', {})).toThrow(/Complex/)
    // Unknown content stays preserved: the refused edits changed nothing.
    expect(target.find(part => part.name === 'word/styles.xml')!.data.toString()).toContain('w:customExtension')
  })
})

describe('OOXML style default-flag authoring', () => {
  it('toggles defaults with per-type uniqueness through a real ZIP', () => {
    const parts = roundTrip(packageParts({ styles: stylesXml() }))
    setStyleDefault(parts, 'Heading1', true)
    let catalog = readStyleCatalog(parts)!
    expect(catalog.defaultParagraphStyleId).toBe('Heading1')
    expect(catalog.styles.find(style => style.styleId === 'Normal')!.isDefault).toBe(false)
    const xml = parts.find(part => part.name === 'word/styles.xml')!.data.toString()
    expect(xml).toMatch(/<w:style w:type="paragraph" w:styleId="Heading1" w:default="1">|<w:style w:default="1" w:type="paragraph" w:styleId="Heading1">|<w:style w:type="paragraph" w:default="1" w:styleId="Heading1">/)
    expect(xml).not.toMatch(/w:styleId="Normal"[^>]*w:default/)
    // Toggling off leaves the type without a default; other types unaffected.
    setStyleDefault(parts, 'Heading1', false)
    catalog = readStyleCatalog(roundTrip(parts))!
    expect(catalog.defaultParagraphStyleId).toBeUndefined()
    // Numbering styles can never be defaults.
    expect(() => setStyleDefault(parts, 'NumStyle', true)).toThrow(/numbering/)
    expect(() => setStyleDefault(parts, 'Nope', true)).toThrow(/not defined/)
  })

  it('plans and compiles setStyleDefault with uniqueness simulation', () => {
    const parts = roundTrip(packageParts({ styles: stylesXml(), theme: true }))
    const summary = importStyleCatalog(parts)!
    const plan = planStyleCatalogEdit(summary, [{ op: 'setStyleDefault', styleId: 'Heading1', isDefault: true }])
    const result = compileStyleCatalogEdit(parts, plan)
    expect(result.summary.defaultParagraphStyleId).toBe('Heading1')
    expect(result.summary.styles.filter(style => style.type === 'paragraph' && style.isDefault)).toHaveLength(1)
    expect(() => planStyleCatalogEdit(summary, [{ op: 'setStyleDefault', styleId: 'NumStyle', isDefault: true }]))
      .toThrow(/numbering/)
    expect(() => planStyleCatalogEdit(summary, [{ op: 'setStyleDefault', styleId: 'Nope', isDefault: true }]))
      .toThrow(/not defined/)
  })
})

describe('OOXML style mutation preparation', () => {
  const baselineFor = (parts: OoxmlZipPart[]): WordStyleMutationBaseline => ({
    modelHash: MODEL_HASH,
    styles: importStyleCatalog(parts),
    paragraphs: [
      { styleId: 'ListNum', numbering: null },
      { styleId: 'ListNum', numbering: null },
      { styleId: 'ListNum', numbering: { version: 1, numId: 0, ilvl: 0 } }, // direct suppression
      { styleId: 'Normal', numbering: null }
    ]
  })

  it('prepares a candidate package plus exact target fields without mutating the source', () => {
    const parts = roundTrip(packageParts({ styles: stylesXml(listStyles), numbering: numberingXml, theme: true }))
    const sourceBytes = new Map(parts.map(part => [part.name, Buffer.from(part.data)]))
    const prepared = prepareStyleCatalogMutation(parts, baselineFor(parts), [
      { op: 'setStyleProperty', styleId: 'Heading1', section: 'rPr', tag: 'w:sz', attributes: { val: '40' } },
      { op: 'setStyleDefault', styleId: 'Heading1', isDefault: true },
      { op: 'defineStyle', styleId: 'CalloutBox', type: 'paragraph', name: 'Callout Box', basedOn: 'Heading1' }
    ])
    // Source package and baseline are untouched; the candidate carries the edit.
    for (const [name, bytes] of sourceBytes) {
      expect(parts.find(part => part.name === name)!.data.equals(bytes)).toBe(true)
    }
    expect(prepared.candidateParts.find(part => part.name === 'word/styles.xml')!.data
      .equals(sourceBytes.get('word/styles.xml')!)).toBe(false)
    // Target fields are complete BEFORE acceptance: summary, display, labels.
    expect(prepared.target.wordStyles!.styles.some(style => style.styleId === 'CalloutBox')).toBe(true)
    expect(prepared.target.wordStyles!.defaultParagraphStyleId).toBe('Heading1')
    expect(prepared.target.wordStyles!.checksum).not.toBe(prepared.proof.sourceStyleChecksum)
    expect(prepared.target.display.Heading1).toMatchObject({ bold: true, fontSize: 40, color: 'FF0000' })
    expect(prepared.target.display.CalloutBox).toEqual(prepared.target.display.Heading1)
    expect(prepared.target.numberingLabels).toEqual(['1.', '2.', null, null])
    // Proof binds the exact source and operations.
    expect(prepared.proof.modelHash).toBe(MODEL_HASH)
    expect(prepared.proof.sourceStyleChecksum).toMatch(/^sha256:/)
    expect(prepared.proof.planDigest).toMatch(/^[a-f0-9]{64}$/)
    expect(prepared.proof.sourcePackageHash).toMatch(/^[a-f0-9]{64}$/)
    // The plan is immutable.
    expect(Object.isFrozen(prepared.plan)).toBe(true)
    expect(Object.isFrozen(prepared.plan.ops)).toBe(true)
    // The candidate is a valid package that round-trips through a real ZIP.
    const reloaded = roundTrip(prepared.candidateParts)
    expect(readStyleCatalog(reloaded)!.defaultParagraphStyleId).toBe('Heading1')
    // Publication then re-preparation with the OLD baseline refuses as stale.
    expect(() => prepareStyleCatalogMutation(reloaded, baselineFor(parts), [])).toThrow(/stale/)
    // Re-preparing under the NEW baseline (the accepted candidate) works.
    const accepted = prepareStyleCatalogMutation(reloaded, {
      modelHash: MODEL_HASH, styles: importStyleCatalog(reloaded)
    }, [])
    expect(accepted.target.wordStyles!.checksum).toBe(prepared.target.wordStyles!.checksum)
  })

  it('fails closed on stale, malformed or mismatched baselines', () => {
    const parts = roundTrip(packageParts({ styles: stylesXml() }))
    const baseline = baselineFor(parts)
    expect(() => prepareStyleCatalogMutation(parts, { ...baseline, modelHash: 'md5:abc' }, [])).toThrow(/model hash/)
    expect(() => prepareStyleCatalogMutation(parts, { ...baseline, styles: { version: 2 } as never }, []))
      .toThrow(/wordStyles/)
    expect(() => prepareStyleCatalogMutation(parts,
      { ...baseline, paragraphs: [{ numbering: { version: 1, numId: -1, ilvl: 0 } as never }] }, []))
      .toThrow(/numbering/)
    // Mutated source no longer matches the baseline checksum.
    setStyleProperty(parts, 'Heading1', 'rPr', 'w:i', {})
    expect(() => prepareStyleCatalogMutation(parts, baseline, [])).toThrow(/stale/)
    // A package without a styles part cannot accept style ops but prepares a pure refresh.
    const plain = packageParts({})
    expect(() => prepareStyleCatalogMutation(plain, { modelHash: MODEL_HASH, styles: null },
      [{ op: 'setDocDefaultProperty', section: 'rPr', tag: 'w:sz', attributes: { val: '22' } }])).toThrow(/captured styles/)
    const refresh = prepareStyleCatalogMutation(plain, { modelHash: MODEL_HASH, styles: null }, [])
    expect(refresh.target.wordStyles).toBeNull()
    expect(refresh.proof.sourceStyleChecksum).toBeNull()
    // Baseline claiming no styles part against a package that has one is stale too.
    const styled = packageParts({ styles: stylesXml() })
    expect(() => prepareStyleCatalogMutation(styled, { modelHash: MODEL_HASH, styles: null }, [])).toThrow(/stale/)
  })

  it('keeps a no-op preparation byte-identical and validates ops against the candidate rules', () => {
    const parts = roundTrip(packageParts({ styles: stylesXml(), theme: true }))
    const prepared = prepareStyleCatalogMutation(parts, baselineFor(parts).styles
      ? { modelHash: MODEL_HASH, styles: importStyleCatalog(parts) } : { modelHash: MODEL_HASH, styles: null }, [])
    expect(prepared.candidateParts.find(part => part.name === 'word/styles.xml')!.data
      .equals(parts.find(part => part.name === 'word/styles.xml')!.data)).toBe(true)
    expect(prepared.target.wordStyles!.checksum).toBe(prepared.proof.sourceStyleChecksum)
    // Invalid values are rejected at preparation time, before any candidate exists.
    expect(() => prepareStyleCatalogMutation(parts, { modelHash: MODEL_HASH, styles: importStyleCatalog(parts) },
      [{ op: 'setStyleProperty', styleId: 'Heading1', section: 'rPr', tag: 'w:sz', attributes: { val: '-1' } }]))
      .toThrow(/range/)
    expect(() => prepareStyleCatalogMutation(parts, { modelHash: MODEL_HASH, styles: importStyleCatalog(parts) },
      [{ op: 'setStyleProperty', styleId: 'Heading1', section: 'pPr', tag: 'w:tabs', attributes: {} }]))
      .toThrow(/Complex/)
  })
})
