// Source-level mirror of the native `--inherited` proof fixture
// (`scripts/mixed-body-tab-electron-smoke.mjs`): one paragraph whose effective
// explicit stops come from four ownership layers (docDefaults, the default
// paragraph style, a `w:basedOn` chain and a direct override). The native
// harness asserts the same shapes in a real window; these tests pin the source
// resolver so a harness failure is diagnosable without launching Electron.
import { describe, expect, it } from 'vitest'
import { readZipParts, writeZipParts } from '../../src/main/ooxml-zip'
import { importWordFidelity, exportWordFidelity } from '../../src/main/word-fidelity'

const NS = 'http://schemas.openxmlformats.org/wordprocessingml/2006/main'
const REL_NS = 'http://schemas.openxmlformats.org/officeDocument/2006/relationships'
const PKG_REL_NS = 'http://schemas.openxmlformats.org/package/2006/relationships'
const CONTENT_TYPES = '<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">' +
  '<Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>' +
  '<Default Extension="xml" ContentType="application/xml"/>' +
  '<Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/>' +
  '<Override PartName="/word/styles.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.styles+xml"/></Types>'
const STYLES_RELS = `<Relationships xmlns="${PKG_REL_NS}">` +
  `<Relationship Id="styles" Type="${REL_NS}/styles" Target="styles.xml"/></Relationships>`

/** docDefaults 96/left, Normal 288/center/dot, TabBase 480/right, leaf 576/left. */
const DOC_DEFAULT_TAB = '<w:tab w:val="left" w:pos="1440" w:leader="underscore"/>'
const NORMAL_TAB = '<w:tab w:val="center" w:pos="4320" w:leader="dot"/>'
const BASE_TAB = '<w:tab w:val="right" w:pos="7200" w:leader="underscore"/>'
const INHERITED_TAB = '<w:tab w:val="left" w:pos="8640" w:leader="middleDot"/>'
const DIRECT_TAB = '<w:tab w:val="center" w:pos="4320" w:leader="underscore"/>'

interface Model { type: string; attrs?: Record<string, unknown>; text?: string; marks?: unknown[]; content?: Model[] }

/**
 * The harness fixture: `rels: false` deletes the styles relationship,
 * `property` injects one extra docDefaults property, `columns` injects a
 * section column declaration and `styleId: 'MissingStyle'` breaks the
 * reference.
 */
function fixture(options: { rels?: boolean; direct?: boolean; columns?: string; property?: string; styleId?: string } = {}) {
  const styleId = options.styleId ?? 'InheritedTabs'
  const parts = [
    { name: '[Content_Types].xml', data: Buffer.from(CONTENT_TYPES) },
    { name: 'word/document.xml', data: Buffer.from(
      `<w:document xmlns:w="${NS}"><w:body><w:p w:rsidR="00112233"><w:pPr>` +
      `<w:pStyle w:val="${styleId}"/>` +
      (options.direct === false ? '' : `<w:tabs>${DIRECT_TAB}</w:tabs>`) +
      '<w:spacing w:after="240"/></w:pPr>' +
      '<w:r><w:t>Before</w:t><w:tab/><w:t>Left</w:t><w:tab/><w:t>Center</w:t><w:tab/><w:t>Right</w:t></w:r>' +
      `</w:p><w:sectPr><w:pgSz w:w="12240" w:h="15840"/>${options.columns ?? ''}</w:sectPr></w:body></w:document>`) },
    { name: 'word/styles.xml', data: Buffer.from(`<w:styles xmlns:w="${NS}">` +
      `<w:docDefaults><w:pPrDefault><w:pPr><w:tabs>${DOC_DEFAULT_TAB}</w:tabs>${options.property ?? ''}</w:pPr></w:pPrDefault></w:docDefaults>` +
      `<w:style w:type="paragraph" w:default="1" w:styleId="Normal"><w:name w:val="Normal"/>` +
      `<w:pPr><w:tabs>${NORMAL_TAB}</w:tabs></w:pPr></w:style>` +
      `<w:style w:type="paragraph" w:styleId="TabBase"><w:name w:val="Tab base"/><w:basedOn w:val="Normal"/>` +
      `<w:pPr><w:tabs>${BASE_TAB}</w:tabs></w:pPr></w:style>` +
      `<w:style w:type="paragraph" w:styleId="InheritedTabs"><w:name w:val="Inherited tabs"/><w:basedOn w:val="TabBase"/>` +
      `<w:pPr><w:tabs>${INHERITED_TAB}</w:tabs></w:pPr></w:style>` +
      '</w:styles>') }
  ]
  if (options.rels !== false) parts.push({ name: 'word/_rels/document.xml.rels', data: Buffer.from(STYLES_RELS) })
  return writeZipParts(parts)
}

const contextOf = (model: Model) =>
  (model.content![0].attrs?.wordStyleDisplay as { bodyTabs?: Record<string, unknown> } | undefined)?.bodyTabs

describe('style-inherited body tabs in the native --inherited fixture', () => {
  it('merges all four ownership layers and keeps the direct override separate', () => {
    const bytes = fixture()
    const model = importWordFidelity(bytes) as unknown as Model
    expect(model.content![0].type).toBe('paragraph')
    expect(model.content![0].content!.filter(child => child.type === 'wordTab')).toHaveLength(3)
    const context = contextOf(model)!
    expect(context.paragraphStyleId).toBe('InheritedTabs')
    expect(context.stylesChecksum).toBe((model.attrs as { wordStyles: { checksum: string } }).wordStyles.checksum)
    expect(context.inheritedStops).toEqual([
      { position: 1440, alignment: 'left', leader: 'underscore' },
      { position: 4320, alignment: 'center', leader: 'dot' },
      { position: 7200, alignment: 'right', leader: 'underscore' },
      { position: 8640, alignment: 'left', leader: 'middleDot' }])
    // The direct stop set stays separate (never flattened into the context).
    const direct = (model.content![0].attrs?.wordParagraphFormat as { tabs: Array<{ position: number }> }).tabs
    expect(direct).toEqual([{ position: 4320, alignment: 'center', leader: 'underscore' }])
    const combined = new Map((context.inheritedStops as Array<{ position: number }>).map(stop => [stop.position, stop]))
    for (const stop of direct) combined.set(stop.position, stop)
    expect([...combined.values()].sort((left, right) => left.position - right.position))
      .toHaveLength(4)
    expect(exportWordFidelity(bytes, model as never, model as never)).toEqual(bytes)
  })

  it('protects every refusal mutation with an exact unchanged copy', () => {
    const cases: Array<[string, Buffer]> = [
      ['missing style', fixture({ styleId: 'MissingStyle' })],
      ['unbound styles part', fixture({ rels: false })],
      ['inherited indent', fixture({ property: '<w:ind w:left="720"/>' })],
      ['inherited numbering', fixture({ property: '<w:numPr><w:numId w:val="1"/></w:numPr>' })],
      ['inherited heading', fixture({ property: '<w:outlineLvl w:val="0"/>' })],
      ['multiple columns', fixture({ columns: '<w:cols w:num="2"/>' })]
    ]
    for (const [label, bytes] of cases) {
      const model = importWordFidelity(bytes) as unknown as Model
      expect(model.content![0].type, label).toBe('wordPreservedBlock')
      expect(contextOf(model), label).toBeUndefined()
      expect(exportWordFidelity(bytes, model as never, model as never), label).toEqual(bytes)
    }
  })

  it('supports insertion into the styled paragraph without direct stops', () => {
    const bytes = fixture({ direct: false })
    const model = importWordFidelity(bytes) as unknown as Model
    expect(model.content![0].type).toBe('paragraph')
    expect(contextOf(model)?.inheritedStops).toHaveLength(4)
    const next = structuredClone(model)
    next.content![0].content = [{ type: 'text', text: 'Before' }, { type: 'wordTab' }, { type: 'text', text: 'Left' }]
    const output = exportWordFidelity(bytes, model as never, next as never)
    const part = (name: string) => readZipParts(output).find(item => item.name === name)!.data
    const xml = part('word/document.xml').toString()
    // The inherited stops are never flattened into the paragraph, and the
    // styles part is untouched.
    expect(xml.match(/<w:tab\s/g) ?? []).toHaveLength(0)
    expect(part('word/styles.xml')).toEqual(readZipParts(bytes).find(item => item.name === 'word/styles.xml')!.data)
    expect(part('word/_rels/document.xml.rels')).toEqual(readZipParts(bytes).find(item => item.name === 'word/_rels/document.xml.rels')!.data)
  })
})
