import { describe, expect, it, beforeEach, vi } from 'vitest'
import { readZipParts, writeZipParts, type OoxmlZipPart } from '../../src/main/ooxml-zip'
import { importWordFidelity, exportWordFidelity } from '../../src/main/word-fidelity'
import { exportCanonicalDocx } from '../../src/main/ooxml/canonical-export'
import { refreshBodyTabDerivedMetadata } from '../../src/main/ooxml/body-tabs-source'
import { wordBodyTabDecimalProfileId } from '../../src/shared/word-body-tab-decimal'

/**
 * Unit-test injection of the verified host decimal profile. The production
 * reader queries the real current-user registry override; these tests inject
 * dot/comma/null so both verified separators and the unknown-host path are
 * exercised deterministically. No browser/native profile is ever fabricated:
 * the real reader is asserted separately in `body-tab-decimal-profile.test.ts`.
 */
const injected = vi.hoisted(() => ({ separator: '.' as '.' | ',' | null, reads: 0 }))
vi.mock('../../src/main/ooxml/body-tab-decimal-profile', async importOriginal => {
  const actual = await importOriginal<typeof import('../../src/main/ooxml/body-tab-decimal-profile')>()
  return {
    ...actual,
    readVerifiedBodyTabDecimalProfile: () => {
      injected.reads += 1
      return injected.separator === null
        ? null : actual.createWordBodyTabDecimalProfile(injected.separator)
    }
  }
})

const NS = 'http://schemas.openxmlformats.org/wordprocessingml/2006/main'
const STRICT_NS = 'http://purl.oclc.org/ooxml/wordprocessingml/main'
const REL_NS = 'http://schemas.openxmlformats.org/officeDocument/2006/relationships'
const PKG_REL_NS = 'http://schemas.openxmlformats.org/package/2006/relationships'

const CONTENT_TYPES = '<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">' +
  '<Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>' +
  '<Default Extension="xml" ContentType="application/xml"/>' +
  '<Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/>' +
  '<Override PartName="/word/footnotes.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.footnotes+xml"/>' +
  '</Types>'

const styles = (inner: string, namespace = NS) => `<w:styles xmlns:w="${namespace}">${inner}</w:styles>`
const NORMAL_STYLE = '<w:style w:type="paragraph" w:default="1" w:styleId="Normal"><w:name w:val="Normal"/></w:style>'
const RUNS = '<w:r><w:t>A</w:t></w:r><w:r><w:tab/></w:r><w:r><w:t>B</w:t></w:r>'
const paragraph = (body: string, pPr = '') => `<w:p>${pPr}${body}</w:p>`
const decimalTabs = (...positions: number[]) =>
  `<w:tabs>${positions.map(position => `<w:tab w:val="decimal" w:pos="${position}"/>`).join('')}</w:tabs>`

interface PackageOptions {
  body: string
  styles?: string
  stylesRel?: 'linked' | 'none'
  settings?: string
  settingsRel?: 'linked' | 'none'
  namespace?: string
  sectPr?: string
  footnotes?: string
}

function pkg(options: PackageOptions): Buffer {
  const namespace = options.namespace ?? NS
  const parts: OoxmlZipPart[] = [
    { name: '[Content_Types].xml', data: Buffer.from(CONTENT_TYPES) },
    { name: 'word/document.xml', data: Buffer.from(
      `<w:document xmlns:w="${namespace}"><w:body>${options.body}` +
      `${options.sectPr ?? '<w:sectPr><w:pgSz w:w="12240"/></w:sectPr>'}</w:body></w:document>`) }
  ]
  const rels: string[] = []
  if (options.styles !== undefined) {
    parts.push({ name: 'word/styles.xml', data: Buffer.from(options.styles) })
    if ((options.stylesRel ?? 'linked') === 'linked') rels.push(`<Relationship Id="rIdStyles" Type="${REL_NS}/styles" Target="styles.xml"/>`)
  }
  if (options.settings !== undefined) {
    parts.push({ name: 'word/settings.xml', data: Buffer.from(options.settings) })
    if ((options.settingsRel ?? 'linked') === 'linked') rels.push(`<Relationship Id="rIdSettings" Type="${REL_NS}/settings" Target="settings.xml"/>`)
  }
  if (options.footnotes !== undefined) {
    parts.push({ name: 'word/footnotes.xml', data: Buffer.from(options.footnotes) })
    rels.push(`<Relationship Id="rIdNotes" Type="${REL_NS}/footnotes" Target="footnotes.xml"/>`)
  }
  if (rels.length) parts.push({ name: 'word/_rels/document.xml.rels',
    data: Buffer.from(`<Relationships xmlns="${PKG_REL_NS}">${rels.join('')}</Relationships>`) })
  return writeZipParts(parts)
}

interface Model { type: string; attrs?: Record<string, unknown>; text?: string; marks?: unknown[]; content?: Model[] }
const first = (model: Model): Model => model.content![0]
const displayOf = (model: Model, block = 0) => model.content![block].attrs?.wordStyleDisplay as
  { bodyTabs?: Record<string, unknown>; bodyTabDefaults?: Record<string, unknown>; bodyTabDecimal?: Record<string, unknown> } | undefined
const decimalOf = (model: Model, block = 0) => displayOf(model, block)?.bodyTabDecimal
const rootProfile = (model: Model) => model.attrs?.wordBodyTabDecimalProfile
const stylesChecksumOf = (model: Model) => (model.attrs?.wordStyles as { checksum?: string } | undefined)?.checksum
const collectDecimals = (root: Model): Array<Record<string, unknown>> => {
  const found: Array<Record<string, unknown>> = []
  const walk = (node: Model) => {
    const value = (node.attrs?.wordStyleDisplay as { bodyTabDecimal?: Record<string, unknown> } | undefined)?.bodyTabDecimal
    if (value) found.push(value)
    node.content?.forEach(walk)
  }
  walk(root)
  return found
}
const body = (bytes: Buffer) => readZipParts(bytes).find(part => part.name === 'word/document.xml')!.data.toString()
const clone = (value: unknown) => structuredClone(value) as Model

const dotProfile = { version: 1, authority: 'system-regional', platform: 'win32',
  separator: '.', profileId: 'system-regional:v1:win32:dot' }
const commaProfile = { version: 1, authority: 'system-regional', platform: 'win32',
  separator: ',', profileId: 'system-regional:v1:win32:comma' }

beforeEach(() => { injected.separator = '.'; injected.reads = 0 })

describe('direct decimal targets on the verified host profile', () => {
  const direct = () => pkg({ body: paragraph(RUNS, `<w:pPr>${decimalTabs(1440)}</w:pPr>`), styles: styles(NORMAL_STYLE) })

  it('models a direct decimal stop and binds the profile, styles checksum and direct style', () => {
    const bytes = direct()
    const model = importWordFidelity(bytes) as unknown as Model
    expect(first(model).type).toBe('paragraph')
    expect(first(model).attrs?.wordParagraphFormat).toEqual({ version: 1, tabs: [{ position: 1440, alignment: 'decimal' }] })
    expect(decimalOf(model)).toEqual({ version: 1, profileId: 'system-regional:v1:win32:dot',
      stylesChecksum: stylesChecksumOf(model), paragraphStyleId: null })
    expect(rootProfile(model)).toEqual(dotProfile)
    expect(exportWordFidelity(bytes, model as never, model as never)).toEqual(bytes)
  })

  it('never reads the host profile for a package without an active decimal target', () => {
    const bytes = pkg({ body: paragraph(RUNS, '<w:pPr><w:tabs><w:tab w:val="left" w:pos="1440"/></w:tabs></w:pPr>'),
      styles: styles(NORMAL_STYLE) })
    const model = importWordFidelity(bytes) as unknown as Model
    expect(rootProfile(model)).toBeNull()
    expect(decimalOf(model)).toBeUndefined()
    expect(exportWordFidelity(bytes, model as never, model as never)).toEqual(bytes)
    // The verified-profile read is lazy: left/right/center/default-only packages
    // never pay for (or depend on) a regional probe.
    expect(injected.reads).toBe(0)
  })

  it('reports the actual comma profile and never a settings field-code or language guess', () => {
    injected.separator = ','
    // w:decimalSymbol is a FIELD-CODE radix and w:lang is prose metadata: neither
    // is the tab locale authority, so the verified profile still wins.
    const bytes = pkg({ body: paragraph(RUNS, `<w:pPr>${decimalTabs(1440)}</w:pPr>`),
      styles: styles(NORMAL_STYLE),
      settings: `<w:settings xmlns:w="${NS}"><w:decimalSymbol w:val="."/><w:lang w:val="de-DE"/></w:settings>` })
    const model = importWordFidelity(bytes) as unknown as Model
    expect(decimalOf(model)?.profileId).toBe(wordBodyTabDecimalProfileId('win32', ','))
    expect(rootProfile(model)).toEqual(commaProfile)
    expect(exportWordFidelity(bytes, model as never, model as never)).toEqual(bytes)
    // And the reverse pairing: a comma field code with a verified dot host.
    injected.separator = '.'
    const flipped = pkg({ body: paragraph(RUNS, `<w:pPr>${decimalTabs(1440)}</w:pPr>`),
      styles: styles(NORMAL_STYLE),
      settings: `<w:settings xmlns:w="${NS}"><w:decimalSymbol w:val=","/></w:settings>` })
    const flippedModel = importWordFidelity(flipped) as unknown as Model
    expect(decimalOf(flippedModel)?.profileId).toBe('system-regional:v1:win32:dot')
    expect(rootProfile(flippedModel)).toEqual(dotProfile)
  })

  it('emits the context for a paragraph with an active decimal target and zero tab atoms', () => {
    const bytes = pkg({ body: paragraph('<w:r><w:t>Only text</w:t></w:r>', `<w:pPr>${decimalTabs(2880)}</w:pPr>`),
      styles: styles(NORMAL_STYLE) })
    const model = importWordFidelity(bytes) as unknown as Model
    expect(first(model).type).toBe('paragraph')
    expect(first(model).attrs?.wordParagraphFormat).toEqual({ version: 1, tabs: [{ position: 2880, alignment: 'decimal' }] })
    expect(decimalOf(model)).toBeDefined()
    expect(rootProfile(model)).toEqual(dotProfile)
    expect(exportWordFidelity(bytes, model as never, model as never)).toEqual(bytes)
  })

  it('resolves the Strict namespace and alternate prefixes for decimal import and edit', () => {
    const bytes = pkg({ body: paragraph(RUNS, `<w:pPr>${decimalTabs(1440)}</w:pPr>`),
      styles: styles(NORMAL_STYLE, STRICT_NS), namespace: STRICT_NS })
    const model = importWordFidelity(bytes) as unknown as Model
    expect(first(model).type).toBe('paragraph')
    expect(decimalOf(model)?.profileId).toBe('system-regional:v1:win32:dot')
    const next = clone(model)
    first(next).content![0]!.text = 'Changed'
    const output = exportWordFidelity(bytes, model as never, next as never)
    expect(body(output)).toContain('<w:tab w:val="decimal" w:pos="1440"/>')
    expect((importWordFidelity(output) as unknown as Model).content![0]!.content![0]!.text).toBe('Changed')
  })

  it('source-protects decimal targets on an unknown host without poisoning existing support', () => {
    injected.separator = null
    const decimal = paragraph(RUNS, `<w:pPr>${decimalTabs(1440)}</w:pPr>`)
    const left = paragraph(RUNS, '<w:pPr><w:tabs><w:tab w:val="left" w:pos="1440"/></w:tabs></w:pPr>')
    const defaults = paragraph(RUNS)
    const bytes = pkg({ body: `${decimal}${left}${defaults}`, styles: styles(NORMAL_STYLE) })
    const model = importWordFidelity(bytes) as unknown as Model
    expect(model.content!.map(node => node.type)).toEqual(['wordPreservedBlock', 'paragraph', 'paragraph'])
    // The unknown host removes only the decimal proof: left/right/center and the
    // proven default grid stay exactly as they were, and no profile is emitted.
    expect(rootProfile(model)).toBeNull()
    expect(collectDecimals(model)).toEqual([])
    expect(displayOf(model, 1)?.bodyTabs).toBeDefined()
    expect(displayOf(model, 2)?.bodyTabDefaults).toBeDefined()
    expect(exportWordFidelity(bytes, model as never, model as never)).toEqual(bytes)
  })

  it('never takes a decimal target from an orphan styles part or from an OPC-unbound settings part', () => {
    // An inherited decimal stop in an OPC-orphan styles part is not authority.
    const orphanStyles = pkg({ body: paragraph(RUNS, '<w:pPr><w:pStyle w:val="Body"/></w:pPr>'),
      styles: styles(`<w:style w:type="paragraph" w:styleId="Body"><w:pPr>${decimalTabs(720)}</w:pPr></w:style>`),
      stylesRel: 'none' })
    const orphanModel = importWordFidelity(orphanStyles) as unknown as Model
    expect(first(orphanModel).type).toBe('wordPreservedBlock')
    expect(rootProfile(orphanModel)).toBeNull()
    expect(collectDecimals(orphanModel)).toEqual([])
    // A DIRECT decimal stop is document-level source authority, so it is proven
    // even with no reachable styles part (the context then pins a null styles
    // checksum).
    const direct = pkg({ body: paragraph(RUNS, `<w:pPr>${decimalTabs(1440)}</w:pPr>`),
      styles: styles(NORMAL_STYLE), stylesRel: 'none' })
    const directModel = importWordFidelity(direct) as unknown as Model
    expect(first(directModel).type).toBe('paragraph')
    expect(decimalOf(directModel)).toEqual({ version: 1, profileId: 'system-regional:v1:win32:dot',
      stylesChecksum: null, paragraphStyleId: null })
    expect(rootProfile(directModel)).toEqual(dotProfile)
    expect(exportWordFidelity(direct, directModel as never, directModel as never)).toEqual(direct)
  })
})

describe('inherited, mixed and cleared decimal targets', () => {
  it('models an inherited decimal stop from docDefaults and the basedOn chain', () => {
    const bytes = pkg({ body: paragraph(RUNS, '<w:pPr><w:pStyle w:val="Body"/></w:pPr>'),
      styles: styles('<w:docDefaults><w:pPrDefault><w:pPr>' + decimalTabs(720) + '</w:pPr></w:pPrDefault></w:docDefaults>' +
        '<w:style w:type="paragraph" w:styleId="Base"><w:pPr>' + decimalTabs(1440) + '</w:pPr></w:style>' +
        '<w:style w:type="paragraph" w:styleId="Body"><w:basedOn w:val="Base"/></w:style>') })
    const model = importWordFidelity(bytes) as unknown as Model
    expect(first(model).type).toBe('paragraph')
    expect(displayOf(model)?.bodyTabs?.inheritedStops).toEqual([
      { position: 720, alignment: 'decimal' }, { position: 1440, alignment: 'decimal' }])
    expect(decimalOf(model)).toEqual({ version: 1, profileId: 'system-regional:v1:win32:dot',
      stylesChecksum: stylesChecksumOf(model), paragraphStyleId: 'Body' })
    expect(rootProfile(model)).toEqual(dotProfile)
    expect(exportWordFidelity(bytes, model as never, model as never)).toEqual(bytes)
  })

  it('lets a direct stop redefine an inherited decimal target at the same position', () => {
    const redefine = pkg({ body: paragraph(RUNS, '<w:pPr><w:pStyle w:val="Body"/><w:tabs><w:tab w:val="left" w:pos="720"/></w:tabs></w:pPr>'),
      styles: styles(`<w:style w:type="paragraph" w:styleId="Body"><w:pPr>${decimalTabs(720)}</w:pPr></w:style>`) })
    const redefined = importWordFidelity(redefine) as unknown as Model
    // The only inherited decimal target is redefined as LEFT, so no decimal
    // target survives and no decimal context or root profile is emitted.
    expect(first(redefined).type).toBe('paragraph')
    expect(decimalOf(redefined)).toBeUndefined()
    expect(rootProfile(redefined)).toBeNull()
    expect(displayOf(redefined)?.bodyTabs?.inheritedStops).toEqual([{ position: 720, alignment: 'decimal' }])
    expect(exportWordFidelity(redefine, redefined as never, redefined as never)).toEqual(redefine)
    // A direct decimal target at a different position still binds the profile.
    const mixed = pkg({ body: paragraph(RUNS, `<w:pPr><w:pStyle w:val="Body"/><w:tabs><w:tab w:val="left" w:pos="720"/><w:tab w:val="decimal" w:pos="2880"/></w:tabs></w:pPr>`),
      styles: styles(`<w:style w:type="paragraph" w:styleId="Body"><w:pPr>${decimalTabs(720)}</w:pPr></w:style>`) })
    const mixedModel = importWordFidelity(mixed) as unknown as Model
    expect(first(mixedModel).attrs?.wordParagraphFormat).toEqual({ version: 1, tabs: [
      { position: 720, alignment: 'left' }, { position: 2880, alignment: 'decimal' }] })
    expect(decimalOf(mixedModel)).toBeDefined()
    expect(rootProfile(mixedModel)).toEqual(dotProfile)
    expect(exportWordFidelity(mixed, mixedModel as never, mixedModel as never)).toEqual(mixed)
  })

  it('restores the default grid when a clear removes the only decimal target', () => {
    const bytes = pkg({ body: paragraph(RUNS, '<w:pPr><w:pStyle w:val="Body"/><w:tabs><w:tab w:val="clear" w:pos="720"/></w:tabs></w:pPr>'),
      styles: styles(`<w:style w:type="paragraph" w:styleId="Body"><w:pPr>${decimalTabs(720)}</w:pPr></w:style>`) })
    const model = importWordFidelity(bytes) as unknown as Model
    expect(first(model).type).toBe('paragraph')
    expect(decimalOf(model)).toBeUndefined()
    expect(rootProfile(model)).toBeNull()
    expect(displayOf(model)?.bodyTabDefaults?.intervalTwips).toBe(720)
    expect(exportWordFidelity(bytes, model as never, model as never)).toEqual(bytes)
    // Clearing the decimal target beside another inherited stop keeps the
    // remaining non-decimal target and still needs no profile.
    const beside = pkg({ body: paragraph(RUNS, '<w:pPr><w:pStyle w:val="Body"/><w:tabs><w:tab w:val="clear" w:pos="720"/></w:tabs></w:pPr>'),
      styles: styles('<w:style w:type="paragraph" w:styleId="Body"><w:pPr><w:tabs>' +
        '<w:tab w:val="decimal" w:pos="720"/><w:tab w:val="right" w:pos="1440"/></w:tabs></w:pPr></w:style>') })
    const besideModel = importWordFidelity(beside) as unknown as Model
    expect(first(besideModel).type).toBe('paragraph')
    expect(decimalOf(besideModel)).toBeUndefined()
    expect(displayOf(besideModel)?.bodyTabs?.inheritedStops).toEqual([
      { position: 720, alignment: 'decimal' }, { position: 1440, alignment: 'right' }])
    expect(exportWordFidelity(beside, besideModel as never, besideModel as never)).toEqual(beside)
  })

  it('rejects patterned bar stops beside a decimal target instead of widening', () => {
    const bytes = pkg({ body: paragraph(RUNS, `<w:pPr><w:tabs><w:tab w:val="decimal" w:pos="1440"/><w:tab w:val="bar" w:pos="2880" w:leader="heavy"/></w:tabs></w:pPr>`),
      styles: styles(NORMAL_STYLE) })
    const model = importWordFidelity(bytes) as unknown as Model
    expect(first(model).type).toBe('wordPreservedBlock')
    expect(rootProfile(model)).toBeNull()
    expect(exportWordFidelity(bytes, model as never, model as never)).toEqual(bytes)
  })

  it('gives no decimal context to note bodies, headings, multi-column sections or table cells', () => {
    const notes = pkg({ body: '<w:p><w:r><w:t>Body</w:t></w:r><w:r><w:footnoteReference w:id="1"/></w:r></w:p>',
      styles: styles(NORMAL_STYLE),
      footnotes: `<w:footnotes xmlns:w="${NS}">` +
        '<w:footnote w:id="-1" w:type="separator"/><w:footnote w:id="0" w:type="continuationSeparator"/>' +
        `<w:footnote w:id="1">${paragraph(RUNS, `<w:pPr>${decimalTabs(1440)}</w:pPr>`)}</w:footnote></w:footnotes>` })
    const noteModel = importWordFidelity(notes) as unknown as Model
    // The note body is never a physical body block, so it never carries a
    // decimal context; the referencing body paragraph has no decimal target.
    expect(noteModel.content!.find(node => node.type === 'footnoteContent')).toBeDefined()
    expect(collectDecimals(noteModel)).toEqual([])
    expect(rootProfile(noteModel)).toBeNull()
    expect(exportWordFidelity(notes, noteModel as never, noteModel as never)).toEqual(notes)

    const heading = pkg({ body: paragraph(RUNS, `<w:pPr><w:pStyle w:val="Heading1"/>${decimalTabs(1440)}</w:pPr>`),
      styles: styles('<w:style w:type="paragraph" w:styleId="Heading1"><w:name w:val="heading 1"/></w:style>') })
    const headingModel = importWordFidelity(heading) as unknown as Model
    expect(first(headingModel).type).toBe('wordPreservedBlock')
    expect(rootProfile(headingModel)).toBeNull()

    const columns = pkg({ body: paragraph(RUNS, `<w:pPr>${decimalTabs(1440)}</w:pPr>`),
      styles: styles(NORMAL_STYLE), sectPr: '<w:sectPr><w:cols w:num="2"/></w:sectPr>' })
    const columnsModel = importWordFidelity(columns) as unknown as Model
    expect(first(columnsModel).type).toBe('wordPreservedBlock')
    expect(rootProfile(columnsModel)).toBeNull()

    const table = pkg({ body: `<w:tbl><w:tr><w:tc>${paragraph(RUNS, `<w:pPr>${decimalTabs(1440)}</w:pPr>`)}</w:tc></w:tr></w:tbl>`,
      styles: styles(NORMAL_STYLE) })
    const tableModel = importWordFidelity(table) as unknown as Model
    expect(collectDecimals(tableModel)).toEqual([])
    expect(rootProfile(tableModel)).toBeNull()
  })
})

describe('decimal compilation, immutability and forgery refusal', () => {
  const source = () => pkg({ body: paragraph(RUNS, `<w:pPr><w:pStyle w:val="Body"/>${decimalTabs(1440)}</w:pPr>`),
    styles: styles('<w:style w:type="paragraph" w:styleId="Body"><w:pPr><w:tab w:val="left" w:pos="720"/></w:pPr></w:style>') })

  it('keeps the captured decimal stop and never flattens it into formatting', () => {
    const bytes = source()
    const baseline = importWordFidelity(bytes) as unknown as Model
    const next = clone(baseline)
    first(next).content![2]!.text = 'Bolder'
    const output = exportWordFidelity(bytes, baseline as never, next as never)
    const xml = body(output)
    expect(xml).toContain('<w:tab w:val="decimal" w:pos="1440"/>')
    // The profile and the separator are never written into package XML.
    expect(xml).not.toContain('defaultTabStop')
    expect(xml).not.toContain('decimalSymbol')
    const reopened = importWordFidelity(output) as unknown as Model
    expect(first(reopened).content![2]!.text).toBe('Bolder')
    expect(decimalOf(reopened)).toEqual(decimalOf(baseline))
    expect(rootProfile(reopened)).toEqual(rootProfile(baseline))
  })

  it('re-imports identical derived bindings across a restart-like re-export', () => {
    const bytes = source()
    const baseline = importWordFidelity(bytes) as unknown as Model
    const firstExport = exportWordFidelity(bytes, baseline as never, baseline as never)
    expect(firstExport).toEqual(bytes)
    const reimported = importWordFidelity(firstExport) as unknown as Model
    expect(decimalOf(reimported)).toEqual(decimalOf(baseline))
    expect(rootProfile(reimported)).toEqual(rootProfile(baseline))
    expect(exportWordFidelity(firstExport, reimported as never, reimported as never)).toEqual(firstExport)
  })

  it('refuses a stale root profile, a forged context and a source-mismatched context', () => {
    const bytes = source()
    const baseline = importWordFidelity(bytes) as unknown as Model
    expect(rootProfile(baseline)).toEqual(dotProfile)

    // A locale change between import and export: the fresh compile refuses.
    injected.separator = ','
    expect(() => exportWordFidelity(bytes, baseline as never, baseline as never)).toThrow(/decimal profile/)
    injected.separator = '.'

    // An edited root profile is derived metadata and cannot be changed.
    const editedRoot = clone(baseline)
    editedRoot.attrs!.wordBodyTabDecimalProfile = commaProfile
    expect(() => exportWordFidelity(bytes, baseline as never, editedRoot as never)).toThrow(/derived from the host/)

    // A removed root profile is a change too.
    const removedRoot = clone(baseline)
    delete removedRoot.attrs!.wordBodyTabDecimalProfile
    expect(() => exportWordFidelity(bytes, baseline as never, removedRoot as never)).toThrow(/derived from the host/)

    // A forged context profile id / checksum / style id refuses; an unknown key
    // is rejected by the schema validator before the binding re-proof.
    const forgery: Array<{ mutate: (value: Record<string, unknown>) => void; message: RegExp }> = [
      { mutate: value => { value.profileId = 'system-regional:v1:win32:comma' }, message: /decimal/ },
      { mutate: value => { value.stylesChecksum = 'sha256:' + 'b'.repeat(64) }, message: /decimal/ },
      { mutate: value => { value.paragraphStyleId = 'Other' }, message: /decimal/ },
      { mutate: value => { value.extra = true }, message: /style display metadata/ }
    ]
    for (const { mutate, message } of forgery) {
      const forged = clone(baseline)
      mutate(decimalOf(forged)!)
      expect(() => exportWordFidelity(bytes, baseline as never, forged as never)).toThrow(message)
    }

    // A context injected on a paragraph whose source has no decimal target
    // refuses: metadata never grants ownership.
    const plain = pkg({ body: paragraph(RUNS, '<w:pPr><w:tabs><w:tab w:val="left" w:pos="1440"/></w:tabs></w:pPr>'),
      styles: styles(NORMAL_STYLE) })
    const plainModel = importWordFidelity(plain) as unknown as Model
    const forgedPlain = clone(plainModel)
    forgedPlain.content![0]!.attrs!.wordStyleDisplay = { ...displayOf(plainModel),
      bodyTabDecimal: { version: 1, profileId: 'system-regional:v1:win32:dot',
        stylesChecksum: stylesChecksumOf(plainModel) ?? null, paragraphStyleId: null } }
    expect(() => exportWordFidelity(plain, plainModel as never, forgedPlain as never))
      .toThrow(/does not match the captured source/)
  })

  it('refuses a forged root profile where the source proves none', () => {
    const plain = pkg({ body: paragraph(RUNS, '<w:pPr><w:tabs><w:tab w:val="left" w:pos="1440"/></w:tabs></w:pPr>'),
      styles: styles(NORMAL_STYLE) })
    const baseline = importWordFidelity(plain) as unknown as Model
    expect(rootProfile(baseline)).toBeNull()
    const forged = clone(baseline)
    forged.attrs!.wordBodyTabDecimalProfile = dotProfile
    expect(() => exportWordFidelity(plain, baseline as never, forged as never)).toThrow(/derived from the host/)
  })

  it('validates the root profile and paragraph context in the canonical schema', () => {
    const bytes = source()
    const model = importWordFidelity(bytes) as unknown as Model
    expect(() => exportWordFidelity(bytes, model as never, model as never)).not.toThrow()
    const brokenRoot = clone(model)
    brokenRoot.attrs!.wordBodyTabDecimalProfile = { version: 1, authority: 'system-regional', platform: 'win32',
      separator: '.', profileId: 'system-regional:v1:win32:comma' }
    expect(() => exportWordFidelity(bytes, model as never, brokenRoot as never)).toThrow()
    const brokenContext = clone(model)
    ;(brokenContext.content![0]!.attrs!.wordStyleDisplay as Record<string, unknown>).bodyTabDecimal = { version: 1 }
    expect(() => exportWordFidelity(bytes, model as never, brokenContext as never)).toThrow()
  })

  it('keeps the standalone canonical export decimal-free', async () => {
    const content = [{ type: 'text', text: 'A' }, { type: 'wordTab' }, { type: 'text', text: 'B' }]
    const tabParagraph = (attrs: Record<string, unknown>) => ({ type: 'paragraph', attrs, content })
    const plainDoc = { type: 'paragraph', attrs: { blockId: 'p-a' }, content: [{ type: 'text', text: 'A' }] }
    await expect(exportCanonicalDocx({ type: 'doc', attrs: { wordBodyTabDecimalProfile: dotProfile }, content: [plainDoc] } as never))
      .rejects.toThrow(/decimal profile/)
    await expect(exportCanonicalDocx({ type: 'doc', content: [tabParagraph(
      { wordParagraphFormat: { version: 1, tabs: [{ position: 1440, alignment: 'decimal' }] } })] } as never))
      .rejects.toThrow(/tab stops/)
    // The legacy left/right/center writer path is untouched.
    await expect(exportCanonicalDocx({ type: 'doc', content: [tabParagraph(
      { wordParagraphFormat: { version: 1, tabs: [{ position: 1440, alignment: 'left' }] } })] } as never)).resolves.toBeInstanceOf(Buffer)
  })
})

describe('refreshBodyTabDerivedMetadata for decimal metadata', () => {
  it('re-derives the root profile and paragraph contexts without mutating the input', () => {
    const bytes = pkg({ body: paragraph(RUNS, `<w:pPr>${decimalTabs(1440)}</w:pPr>`), styles: styles(NORMAL_STYLE) })
    const model = importWordFidelity(bytes) as unknown as Model
    const stale = clone(model)
    stale.attrs!.wordBodyTabDecimalProfile = commaProfile
    ;(stale.content![0]!.attrs!.wordStyleDisplay as Record<string, unknown>).bodyTabDecimal = {
      version: 1, profileId: 'system-regional:v1:win32:comma', stylesChecksum: 'sha256:' + 'c'.repeat(64), paragraphStyleId: null }
    const before = JSON.stringify(stale)
    const refreshed = refreshBodyTabDerivedMetadata(stale as unknown as Record<string, unknown>,
      readZipParts(bytes).map(part => ({ name: part.name, data: Buffer.from(part.data) }))) as unknown as Model
    // Pure: the input model is never mutated, and the result carries the actual
    // host value plus the re-proven paragraph binding.
    expect(JSON.stringify(stale)).toBe(before)
    expect(refreshed).not.toBe(stale)
    expect(rootProfile(refreshed)).toEqual(dotProfile)
    expect(decimalOf(refreshed)).toEqual(decimalOf(model))
    expect(refreshed.attrs?.wordBodyTabDefaults).toEqual(model.attrs?.wordBodyTabDefaults)
  })

  it('drops the root profile and every tab context when the host profile is unknown', () => {
    const bytes = pkg({ body: paragraph(RUNS, `<w:pPr>${decimalTabs(1440)}</w:pPr>`), styles: styles(NORMAL_STYLE) })
    const model = importWordFidelity(bytes) as unknown as Model
    injected.separator = null
    const refreshed = refreshBodyTabDerivedMetadata(model as unknown as Record<string, unknown>,
      readZipParts(bytes).map(part => ({ name: part.name, data: Buffer.from(part.data) }))) as unknown as Model
    // The refreshed shallow model drops the key entirely (no schema
    // materialization happens here), which the compiler reads as absent.
    expect(refreshed.attrs?.wordBodyTabDecimalProfile ?? null).toBeNull()
    expect(collectDecimals(refreshed)).toEqual([])
    // Fail closed: without a verified profile the paragraph's whole tab proof is
    // unprovable, exactly as a fresh import under an unknown host would be, so
    // no tab context (decimal, styles-only or default) is claimed for it.
    expect(displayOf(refreshed)).toBeUndefined()
  })
})
