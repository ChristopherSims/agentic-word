import { describe, expect, it } from 'vitest'
import { exportWordFidelity, importWordFidelity } from '../../src/main/word-fidelity'
import { writeZipParts, readZipParts } from '../../src/main/ooxml-zip'
import { isWordDerivedPublication, type WordDerivedPublication } from '../../src/main/ooxml/derived-publication'
const W = 'http://schemas.openxmlformats.org/wordprocessingml/2006/main'
function fixture() {
  return writeZipParts([
    { name: '[Content_Types].xml', data: Buffer.from('<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="xml" ContentType="application/xml"/><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/></Types>') },
    { name: '_rels/.rels', data: Buffer.from('<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="main" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="word/document.xml"/></Relationships>') },
    { name: 'word/_rels/document.xml.rels', data: Buffer.from('<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"/>') },
    { name: 'word/document.xml', data: Buffer.from(`<w:document xmlns:w="${W}"><w:body><w:p><w:r><w:t>Body</w:t></w:r></w:p><w:sectPr/></w:body></w:document>`) }
  ])
}
const image = () => 'data:image/png;base64,' + Buffer.concat([Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]), Buffer.alloc(24, 7)]).toString('base64')
const anchor = (id: string) => ({ type: 'paragraph', attrs: { blockId: id }, content: [{
  type: 'anchoredImage', attrs: { src: image(), width: 32, height: 16, alt: 'Authored',
    wrap: 'square', wrapText: 'bothSides', behindDoc: false,
    positionH: { align: 'center' }, positionV: { align: 'top' } }
}] })
describe('authored anchored canonical export integration', () => {
  it('inserts multiple drawings, edits after publication, reorders/removes and retains exact model snapshots', () => {
    const bytes = fixture(), baseline = importWordFidelity(bytes)
    const model = structuredClone(baseline)
    ;(model.content as unknown[]).push(anchor('authored-a'), anchor('authored-b'))
    const exact = JSON.stringify(model)
    let derived: WordDerivedPublication | undefined
    const first = exportWordFidelity(bytes, baseline, model, { captureDerived: value => { derived = value } })
    expect(JSON.stringify(model)).toBe(exact)
    expect(isWordDerivedPublication(derived)).toBe(true)
    const xml = readZipParts(first).find(part => part.name === 'word/document.xml')!.data.toString()
    expect(xml.match(/<wp:anchor\b/g)).toHaveLength(2)
    const ids = [...xml.matchAll(/<wp:docPr id="(\d+)"/g)].map(match => match[1])
    expect(new Set(ids).size).toBe(2)
    const edited = structuredClone(model)
    const content = edited.content as Array<{ attrs?: Record<string, unknown>; content?: Array<{ attrs: Record<string, unknown> }> }>
    content[1].content![0].attrs.alt = 'Changed'
    edited.content = [content[0], content[2], content[1]]
    const second = exportWordFidelity(first, model, edited, { priorDerived: derived, captureDerived: value => { derived = value } })
    const reorderedXml = readZipParts(second).find(part => part.name === 'word/document.xml')!.data.toString()
    expect(reorderedXml).toContain('descr="Changed"')
    expect([...reorderedXml.matchAll(/<wp:docPr id="(\d+)"/g)].map(match => match[1])).toEqual([...ids].reverse())
    const removed = structuredClone(edited)
    ;(removed.content as unknown[]).splice(1, 1)
    const third = exportWordFidelity(second, edited, removed, { priorDerived: derived })
    expect(readZipParts(third).find(part => part.name === 'word/document.xml')!.data.toString().match(/<wp:anchor\b/g)).toHaveLength(1)
    expect(() => exportWordFidelity(first, model, edited)).toThrow(/publication provenance/)
  })
  it('reserves unique drawing identifiers across inline and anchored allocation', () => {
    const bytes = fixture(), baseline = importWordFidelity(bytes), model = structuredClone(baseline)
    ;(model.content as unknown[]).push(anchor('authored-a'), { type: 'image',
      attrs: { blockId: 'inline-between', src: image(), width: 32, height: 16, alt: 'Inline' } }, anchor('authored-b'))
    const output = exportWordFidelity(bytes, baseline, model)
    const xml = readZipParts(output).find(part => part.name === 'word/document.xml')!.data.toString()
    const ids = [...xml.matchAll(/<wp:docPr id="(\d+)"/g)].map(match => match[1])
    expect(ids).toHaveLength(3)
    expect(new Set(ids).size).toBe(3)
  })
  it('refuses paragraph properties that would otherwise be silently dropped', () => {
    const bytes = fixture(), baseline = importWordFidelity(bytes), model = structuredClone(baseline)
    const block = anchor('invalid'); (block.attrs as Record<string, unknown>).textAlign = 'center'
    ;(model.content as unknown[]).push(block)
    expect(() => exportWordFidelity(bytes, baseline, model)).toThrow(/paragraph properties/)
  })
})
