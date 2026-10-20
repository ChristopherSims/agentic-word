import { describe, expect, it } from 'vitest'
import { readZipParts, writeZipParts } from '../../src/main/ooxml-zip'
import { exportWordFidelity, importWordFidelity } from '../../src/main/word-fidelity'
import { exportCanonicalDocx } from '../../src/main/ooxml/canonical-export'
import { bodyTabResolver, provenBodyTabStops, refreshBodyTabDerivedMetadata } from '../../src/main/ooxml/body-tabs-source'
import { children, parseXml } from '../../src/main/ooxml/xml'

const NS = 'http://schemas.openxmlformats.org/wordprocessingml/2006/main'
type Model = Record<string, unknown> & { type: string; attrs?: Record<string, unknown>; content?: Model[]; text?: string }
const importModel = (bytes: Buffer) => importWordFidelity(bytes) as Model
const tab = (kind = 'bar', pos = 1440, extra = '') => `<w:tab w:val="${kind}" w:pos="${pos}"${extra}/>`
function fixture(stops: string, text = '<w:r><w:t>Before</w:t></w:r>', inherited?: string) {
  return writeZipParts([
    { name: '[Content_Types].xml', data: Buffer.from('<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="xml" ContentType="application/xml"/><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/></Types>') },
    { name: 'word/document.xml', data: Buffer.from(`<w:document xmlns:w="${NS}"><w:body><w:p><w:pPr>${inherited !== undefined ? '<w:pStyle w:val="Body"/>' : ''}<w:tabs>${stops}</w:tabs></w:pPr>${text}</w:p><w:sectPr/></w:body></w:document>`) },
    ...(inherited === undefined ? [] : [
      { name: 'word/styles.xml', data: Buffer.from(`<w:styles xmlns:w="${NS}"><w:style w:type="paragraph" w:styleId="Body"><w:name w:val="Body"/><w:pPr><w:tabs>${inherited}</w:tabs></w:pPr></w:style></w:styles>`) },
      { name: 'word/_rels/document.xml.rels', data: Buffer.from('<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="styles" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/styles" Target="styles.xml"/></Relationships>') }
    ])
  ])
}
describe('native source bar body tabs', () => {
  it.each([false, true])('captures bar formatting with tab characters=%s, without creating a bar atom', hasTab => {
    const bytes = fixture(tab() + tab('left', 2880), '<w:r><w:t>Before</w:t></w:r>' +
      (hasTab ? '<w:r><w:tab/><w:t>After</w:t></w:r>' : ''))
    const model = importModel(bytes)
    expect(model.content![0].type).toBe('paragraph')
    expect(model.content![0].content?.filter(node => node.type === 'wordTab')).toHaveLength(hasTab ? 1 : 0)
    expect(model.content![0].attrs?.wordStyleDisplay).toHaveProperty('bodyTabDefaults')
    expect(exportWordFidelity(bytes, model, model)).toEqual(bytes)
  })
  it('excludes bars from native advance targets and never queries the regional separator', () => {
    const parts = readZipParts(fixture(tab() + tab('left', 2880), undefined, tab('bar', 4320)))
    const resolver = bodyTabResolver(parts, () => { throw new Error('Bars must not query the host separator') })
    const root = parseXml(parts.find(part => part.name === 'word/document.xml')!.data.toString())
    const body = children(children(root)[0])[0]
    const proof = provenBodyTabStops(children(body)[0], resolver)
    expect(proof?.effectiveStops).toEqual([2880])
    expect(proof?.inheritedStops).toEqual([{ position: 4320, alignment: 'bar' }])
  })
  it('retains inherited metadata when direct clears remove a bar', () => {
    const bytes = fixture(tab('clear'), undefined, tab())
    const model = importModel(bytes)
    expect(model.content![0].attrs?.wordParagraphFormat).toMatchObject({ tabs: [{ alignment: 'clear' }] })
    expect(model.content![0].attrs?.wordStyleDisplay).toMatchObject({
      bodyTabs: { inheritedStops: [{ position: 1440, alignment: 'bar' }] }
    })
    expect(exportWordFidelity(bytes, model, model)).toEqual(bytes)
  })
  it('writes ordinary edits without generating run tabs or flattening inherited rules', () => {
    const bytes = fixture('', undefined, tab())
    const base = importModel(bytes), edited = structuredClone(base)
    edited.content![0].content![0].text = 'Changed'
    const output = exportWordFidelity(bytes, base, edited)
    const parts = readZipParts(output)
    expect(parts.find(part => part.name === 'word/styles.xml')?.data).toEqual(readZipParts(bytes).find(part => part.name === 'word/styles.xml')?.data)
    const xml = parts.find(part => part.name === 'word/document.xml')!.data.toString()
    expect(xml).toContain('Changed')
    expect(xml).not.toMatch(/<w:tab(?:\s|\/|>)/)
    expect(importModel(output).content![0].type).toBe('paragraph')
  })
  it('rejects source-free bar authoring and forged derived bindings', async () => {
    const bytes = fixture(tab()), base = importModel(bytes), edited = structuredClone(base)
    await expect(exportCanonicalDocx({ type: 'doc', content: [{ type: 'paragraph',
      attrs: { wordParagraphFormat: { version: 1, tabs: [{ position: 1440, alignment: 'bar' }] } },
      content: [{ type: 'text', text: 'Text' }] }] })).rejects.toThrow()
    const display = edited.content![0].attrs!.wordStyleDisplay as { bodyTabDefaults: { intervalTwips: number } }
    display.bodyTabDefaults.intervalTwips = 1
    expect(() => exportWordFidelity(bytes, base, edited)).toThrow()
  })
  it.each([' w:leader="heavy"', ' w:leader="dot"'])('preserves unsupported bars%s with tab payloads', extra => {
    const bytes = fixture(tab('bar', 1440, extra), '<w:r><w:t>A</w:t><w:tab/><w:t>B</w:t></w:r>')
    expect(importModel(bytes).content![0].type).toBe('wordPreservedBlock')
  })
  it.each([tab(), tab().replace('val="bar"', 'val="b&#x61;r"')])('source-protects unproven inherited rules, including XML-escaped definitions: %s', definition => {
    const bytes = fixture('', undefined, definition)
    const parts = readZipParts(bytes).map(part => part.name === 'word/styles.xml'
      ? { ...part, data: Buffer.from(part.data.toString().replace('<w:pPr>', '<w:pPr><w:bidi/>')) } : part)
    expect(importModel(writeZipParts(parts)).content![0].type).toBe('wordPreservedBlock')
  })
  it('does not poison unrelated tab-free paragraphs with unused bar styles', () => {
    const parts = readZipParts(fixture('', undefined, '')).map(part => part.name === 'word/styles.xml'
      ? { ...part, data: Buffer.from(part.data.toString().replace('</w:styles>',
        '<w:style w:type="paragraph" w:styleId="Unused"><w:pPr><w:tabs>' + tab() + '</w:tabs></w:pPr></w:style></w:styles>')) }
      : part.name === 'word/document.xml' ? { ...part, data: Buffer.from(part.data.toString().replace('<w:pPr>', '<w:pPr><w:bidi/>')) } : part)
    expect(importModel(writeZipParts(parts)).content![0].type).toBe('paragraph')
  })
  it('refuses a candidate style mutation that would silently introduce unproven inherited rules', () => {
    const parts = readZipParts(fixture('', undefined, '')).map(part => part.name === 'word/document.xml'
      ? { ...part, data: Buffer.from(part.data.toString().replace('<w:pPr>', '<w:pPr><w:bidi/>')) } : part)
    const model = importModel(writeZipParts(parts)), snapshot = structuredClone(model)
    const changed = parts.map(part => part.name === 'word/styles.xml'
      ? { ...part, data: Buffer.from(part.data.toString().replace('<w:tabs></w:tabs>', `<w:tabs>${tab()}</w:tabs>`)) } : part)
    expect(() => refreshBodyTabDerivedMetadata(model, changed)).toThrow(/bar rules/)
    expect(model).toEqual(snapshot)
  })
  it('protects bar-only source when custom-named styles relationships are ambiguous', () => {
    const parts = readZipParts(fixture('', undefined, tab())).map(part => part.name === 'word/styles.xml'
      ? { ...part, name: 'word/custom.xml' }
      : part.name === 'word/_rels/document.xml.rels' ? { ...part, data: Buffer.from(part.data.toString()
        .replace('Target="styles.xml"', 'Target="custom.xml"')
        .replace('</Relationships>', '<Relationship Id="otherStyles" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/styles" Target="other.xml"/></Relationships>')) }
      : part)
    parts.splice(2, 0, { name: 'word/other.xml', data: Buffer.from(`<w:styles xmlns:w="${NS}"></w:styles>`) })
    expect(importModel(writeZipParts(parts)).content![0].type).toBe('wordPreservedBlock')
  })
})
