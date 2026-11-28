import { describe, expect, it } from 'vitest'
import { resolveEffectiveRunProperties, characterStyleChain } from '../../src/main/ooxml/style-resolution'
import { readStyleCatalog } from '../../src/main/ooxml/styles'
import { writeZipParts, readZipParts, type OoxmlZipPart } from '../../src/main/ooxml-zip'
import { importWordFidelity, exportWordFidelity } from '../../src/main/word-fidelity'

const W = 'http://schemas.openxmlformats.org/wordprocessingml/2006/main'
const STRICT = 'http://purl.oclc.org/ooxml/wordprocessingml/main'
const REL = 'http://schemas.openxmlformats.org/officeDocument/2006/relationships'
const PKG = 'http://schemas.openxmlformats.org/package/2006/relationships'
const flags = [['b', 'bold'], ['i', 'italic'], ['strike', 'strike'], ['caps', 'caps'],
  ['smallCaps', 'smallCaps'], ['vanish', 'vanish']] as const
const flag = (tag: string, value?: boolean) => `<w:${tag}${value === undefined ? '' : ` w:val="${value ? '1' : '0'}"`}/>`
const style = (id: string, type: string, properties: string, base?: string, extra = '') =>
  `<w:style w:type="${type}" w:styleId="${id}">${base ? `<w:basedOn w:val="${base}"/>` : ''}${extra}` +
  `<w:rPr>${properties}</w:rPr></w:style>`
function fixture(options: { defaults?: string; paragraph?: string; character?: string; extra?: string;
  namespace?: string; prefix?: string } = {}): OoxmlZipPart[] {
  const namespace = options.namespace ?? W, prefix = options.prefix ?? 'w'
  const styles = `<w:styles xmlns:w="${namespace}">` +
    `<w:docDefaults><w:rPrDefault><w:rPr>${options.defaults ?? ''}</w:rPr></w:rPrDefault></w:docDefaults>` +
    style('P', 'paragraph', options.paragraph ?? '') + style('C', 'character', options.character ?? '') +
    (options.extra ?? '') + '</w:styles>'
  return [
    { name: 'word/styles.xml', data: Buffer.from(styles.replaceAll('w:', `${prefix}:`).replaceAll('xmlns:w=', `xmlns:${prefix}=`)) },
    { name: 'word/document.xml', data: Buffer.from(`<w:document xmlns:w="${namespace}"><w:body>` +
      '<w:p><w:pPr><w:pStyle w:val="P"/></w:pPr><w:r><w:t>Before</w:t></w:r></w:p><w:sectPr/></w:body></w:document>') },
    { name: 'word/_rels/document.xml.rels', data: Buffer.from(`<Relationships xmlns="${PKG}">` +
      `<Relationship Id="styles" Type="${REL}/styles" Target="styles.xml"/></Relationships>`) },
    { name: '[Content_Types].xml', data: Buffer.from('<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">' +
      '<Default Extension="xml" ContentType="application/xml"/><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>' +
      '<Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/>' +
      '<Override PartName="/word/styles.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.styles+xml"/></Types>') }
  ]
}

describe('Word inheritance levels and direct toggle overrides', () => {
  it.each(flags)('%s combines paragraph and character style levels, not last-wins', (tag, property) => {
    const parts = fixture({ paragraph: flag(tag), character: flag(tag) })
    expect(resolveEffectiveRunProperties(parts, { styleId: 'P', characterStyleId: 'C' })[property]).toBe(false)
    expect(resolveEffectiveRunProperties(parts, { styleId: 'P', characterStyleId: 'C',
      directRunProperties: `<w:rPr>${flag(tag, true)}</w:rPr>` })[property]).toBe(true)
    expect(resolveEffectiveRunProperties(parts, { styleId: 'P', characterStyleId: 'C',
      directRunProperties: `<w:rPr>${flag(tag, false)}</w:rPr>` })[property]).toBe(false)
  })

  it.each(flags)('%s uses the nearest value within basedOn, without toggling per node', (tag, property) => {
    const parts = fixture({ paragraph: flag(tag), extra:
      style('P2', 'paragraph', flag(tag), 'P') + style('C2', 'character', flag(tag), 'C') })
    expect(resolveEffectiveRunProperties(parts, { styleId: 'P2' })[property]).toBe(true)
    expect(resolveEffectiveRunProperties(parts, { styleId: 'P2', characterStyleId: 'C2' })[property]).toBe(false)
    const off = fixture({ paragraph: flag(tag), extra: style('P2', 'paragraph', flag(tag, false), 'P') })
    expect(resolveEffectiveRunProperties(off, { styleId: 'P2' })[property]).toBe(false)
  })

  it('uses Word document-default parity, and omitted values do not manufacture resets', () => {
    for (const defaultValue of [false, true]) for (const paragraph of [undefined, false, true]) {
      for (const character of [undefined, false, true]) {
        const parts = fixture({ defaults: flag('b', defaultValue),
          paragraph: paragraph === undefined ? '' : flag('b', paragraph),
          character: character === undefined ? '' : flag('b', character) })
        const differing = [paragraph, character].filter(value => value !== undefined && value !== defaultValue).length
        const expected = differing % 2 === 0 ? defaultValue : !defaultValue
        expect(resolveEffectiveRunProperties(parts, { styleId: 'P', characterStyleId: 'C' }).bold,
          JSON.stringify({ defaultValue, paragraph, character })).toBe(expected)
      }
    }
  })

  it('merges table base/conditional fragments as one level before paragraph and character levels', () => {
    const parts = fixture({ paragraph: flag('b'), character: flag('b') })
    expect(resolveEffectiveRunProperties(parts, { styleId: 'P',
      inheritedRunProperties: ['<w:rPr><w:b/></w:rPr>'],
      conditionalRunProperties: ['<w:rPr><w:b/></w:rPr>'] }).bold).toBe(false)
    expect(resolveEffectiveRunProperties(parts, { styleId: 'P', characterStyleId: 'C',
      inheritedRunProperties: ['<w:rPr><w:b/></w:rPr>'],
      conditionalRunProperties: ['<w:rPr><w:b w:val="0"/></w:rPr>'] }).bold).toBe(false)
  })

  it.each(['Arab', 'Hebr'])('keeps %s complex-script toggles separate from Latin toggles', script => {
    const parts = fixture({ paragraph: '<w:bCs/><w:iCs/><w:b/><w:i/>',
      character: '<w:bCs/><w:iCs/><w:b/><w:i/>' })
    expect(resolveEffectiveRunProperties(parts, { styleId: 'P', characterStyleId: 'C', script }))
      .toMatchObject({ bold: false, italic: false })
    expect(resolveEffectiveRunProperties(parts, { styleId: 'P', characterStyleId: 'C', script,
      directRunProperties: '<w:rPr><w:bCs/><w:iCs w:val="0"/></w:rPr>' }))
      .toMatchObject({ bold: true, italic: false })
  })

  it('retains ordinary scalar override/reset semantics and does not follow linked styles as basedOn', () => {
    const parts = fixture({ paragraph: '<w:color w:val="123456"/><w:u w:val="double"/><w:highlight w:val="yellow"/>',
      character: '<w:color w:val="ABCDEF"/><w:u w:val="none"/><w:highlight w:val="none"/>',
      extra: style('Linked', 'paragraph', '', undefined, '<w:link w:val="C"/>') })
    expect(resolveEffectiveRunProperties(parts, { styleId: 'P', characterStyleId: 'C' })).toEqual({ color: 'ABCDEF' })
    expect(resolveEffectiveRunProperties(parts, { styleId: 'Linked' })).toEqual({})
  })

  it('resolves Strict/alternate-prefix style fragments by namespace', () => {
    const parts = fixture({ namespace: STRICT, prefix: 'word', paragraph: '<w:b/>', character: '<w:b/>' })
    expect(resolveEffectiveRunProperties(parts, { styleId: 'P', characterStyleId: 'C' }).bold).toBe(false)
  })

  it('refuses cross-type basedOn and nonparagraph paragraph references', () => {
    const parts = fixture({ extra: style('WrongCharacter', 'character', '<w:b/>', 'P') +
      style('WrongParagraph', 'paragraph', '<w:b/>', 'C') })
    expect(() => characterStyleChain(readStyleCatalog(parts)!, 'WrongCharacter')).toThrow(/type|character/i)
    expect(() => resolveEffectiveRunProperties(parts, { styleId: 'WrongParagraph' })).toThrow(/type|paragraph/i)
    expect(() => resolveEffectiveRunProperties(parts, { styleId: 'C' })).toThrow(/paragraph/i)
  })

  it('keeps captured style bytes and canonical direct marks unchanged through body text save/reopen', () => {
    const bytes = writeZipParts(fixture({ paragraph: '<w:b/>', extra: style('Derived', 'paragraph', '<w:b/>', 'P') }))
    const model = importWordFidelity(bytes)
    expect(exportWordFidelity(bytes, model, model)).toEqual(bytes)
    const next = structuredClone(model) as { content: Array<{ content: Array<{ text: string }> }> }
    next.content[0].content[0].text = 'After'
    const saved = exportWordFidelity(bytes, model, next as never)
    expect(readZipParts(saved).find(part => part.name === 'word/styles.xml')!.data)
      .toEqual(readZipParts(bytes).find(part => part.name === 'word/styles.xml')!.data)
    const reopened = importWordFidelity(saved)
    expect(JSON.stringify(reopened)).toContain('After')
    expect(JSON.stringify(reopened)).not.toContain('"type":"bold"')
  })
})
