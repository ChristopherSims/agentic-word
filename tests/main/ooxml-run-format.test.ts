import { describe, expect, it } from 'vitest'
import { importWordFidelity, exportWordFidelity } from '../../src/main/word-fidelity'
import { readZipParts, writeZipParts } from '../../src/main/ooxml-zip'
import { normalizedStyle } from '../../src/main/ooxml/run-format'
import { exportCanonicalDocx } from '../../src/main/ooxml/canonical-export'

const word = 'http://schemas.openxmlformats.org/wordprocessingml/2006/main'
function fixture(properties: string, strict = false) {
  const uri = strict ? 'http://purl.oclc.org/ooxml/wordprocessingml/main' : word
  return writeZipParts([
    { name: 'word/document.xml', data: Buffer.from(`<q:document xmlns:q="${uri}" xmlns:x="urn:extension"><q:body><q:p><q:r><q:rPr>${properties}</q:rPr><q:t>ABCD</q:t></q:r></q:p><q:sectPr/></q:body></q:document>`) },
    { name: 'word/untouched.bin', data: Buffer.from('Unrelated bytes') }
  ])
}
const documentXml = (bytes: Buffer) => readZipParts(bytes).find(part => part.name === 'word/document.xml')!.data.toString()
const style = (model: any) => model.content[0].content[0].marks.find((mark: any) => mark.type === 'textStyle').attrs
describe('source-preserving native run formatting', () => {
  it.each([false, true])('edits known properties while retaining script fonts and extension attributes (strict=%s)', strict => {
    const bytes = fixture('<q:rFonts q:ascii="Old" q:hAnsi="Old" q:asciiTheme="minorHAnsi" q:hAnsiTheme="minorHAnsi" q:eastAsia="MS Mincho" q:cs="Arial" q:hint="eastAsia" x:retain="fonts"/>' +
      '<q:color q:val="123456" q:themeColor="accent1" q:themeTint="AA" q:themeShade="BB" x:retain="color"/>' +
      '<q:sz q:val="24" x:retain="size"/><q:lang q:val="ja-JP"/>', strict)
    const baseline = importWordFidelity(bytes) as any, next = structuredClone(baseline)
    Object.assign(style(next), { fontFamily: 'New & Family', color: '#abc', fontSize: '16pt' })
    const output = exportWordFidelity(bytes, baseline, next), xml = documentXml(output)
    expect(xml).toContain('w:ascii="New &amp; Family"')
    for (const attribute of ['q:eastAsia="MS Mincho"', 'q:cs="Arial"', 'q:hint="eastAsia"',
      'x:retain="fonts"', 'x:retain="color"', 'x:retain="size"', '<q:lang q:val="ja-JP"/>']) expect(xml).toContain(attribute)
    for (const attribute of ['asciiTheme=', 'hAnsiTheme=', 'themeColor=', 'themeTint=', 'themeShade=']) expect(xml).not.toContain(attribute)
    expect(style(importWordFidelity(output))).toMatchObject({ fontFamily: 'New & Family', color: '#AABBCC', fontSize: '16pt' })
    expect(readZipParts(output).find(part => part.name === 'word/untouched.bin')!.data.toString()).toBe('Unrelated bytes')
    expect(exportWordFidelity(bytes, baseline, baseline)).toEqual(bytes)
  })
  it('clears an ASCII family without discarding independent script fonts and allows subsequent edits', () => {
    const bytes = fixture('<q:rFonts q:ascii="Old" q:hAnsi="Old" q:eastAsia="MS Mincho" q:cs="Arial" x:retain="yes"/><q:sz q:val="24"/>')
    const baseline = importWordFidelity(bytes) as any, next = structuredClone(baseline)
    delete style(next).fontFamily
    const output = exportWordFidelity(bytes, baseline, next), xml = documentXml(output)
    expect(xml).toContain('q:eastAsia="MS Mincho"')
    expect(xml).toContain('q:cs="Arial"')
    expect(xml).not.toMatch(/(?:w|q):(?:ascii|hAnsi)=/)
    const reopened = importWordFidelity(output) as any, following = structuredClone(reopened)
    expect(style(reopened).fontFamily).toBeNull()
    style(following).fontFamily = 'Restored'
    expect(documentXml(exportWordFidelity(output, reopened, following))).toContain('q:eastAsia="MS Mincho"')
  })
  it('retains run extension attributes during partial-run formatting', () => {
    const bytes = fixture('<q:color q:val="123456" x:retain="yes"/>')
    const baseline = importWordFidelity(bytes) as any, next = structuredClone(baseline)
    const old = next.content[0].content[0]
    next.content[0].content = [{ ...structuredClone(old), text: 'A' },
      { type: 'text', text: 'BC', marks: [{ type: 'textStyle', attrs: { color: '#ff0000' } }] },
      { ...structuredClone(old), text: 'D' }]
    const output = exportWordFidelity(bytes, baseline, next), xml = documentXml(output)
    expect(xml.match(/x:retain="yes"/g)).toHaveLength(3)
    expect((importWordFidelity(output) as any).content[0].content.map((node: any) => node.text).join('')).toBe('ABCD')
  })
  it('refuses removing extended scalar properties instead of dropping metadata or inventing inheritance', () => {
    for (const [property, key] of [['<q:color q:val="123456" x:retain="yes"/>', 'color'],
      ['<q:sz q:val="24" x:retain="yes"/>', 'fontSize']]) {
      const bytes = fixture(property), baseline = importWordFidelity(bytes) as any, next = structuredClone(baseline)
      delete style(next)[key]
      expect(() => exportWordFidelity(bytes, baseline, next)).toThrow(/Removing extended/)
    }
  })
  it('refuses duplicate, nonempty or namespace-conflicting properties when changing them', () => {
    for (const property of [
      '<q:color q:val="123456"/><q:color q:val="654321"/>',
      '<q:color q:val="123456"><x:opaque/></q:color>',
      '<q:color xmlns:w="urn:other" q:val="123456" w:retain="yes"/>'
    ]) {
      const bytes = fixture(property), baseline = importWordFidelity(bytes) as any, next = structuredClone(baseline)
      style(next).color = '#ff0000'
      expect(() => exportWordFidelity(bytes, baseline, next)).toThrow(/Duplicate|nonempty|Conflicting/)
      expect(exportWordFidelity(bytes, baseline, baseline)).toEqual(bytes)
    }
  })
  it('rejects malformed or unbounded font family values in both source edits and new documents', async () => {
    for (const fontFamily of ['', 'x'.repeat(257), 'Bad\u0000Name', 'Bad\uD800Name', { font: 'not a string' }]) {
      expect(() => normalizedStyle([{ type: 'textStyle', attrs: { fontFamily } }])).toThrow()
      await expect(exportCanonicalDocx({ type: 'doc', content: [{ type: 'paragraph',
        content: [{ type: 'text', text: 'A', marks: [{ type: 'textStyle', attrs: { fontFamily } }] }] }] })).rejects.toThrow()
    }
  })
})
