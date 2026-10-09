import { describe, expect, it } from 'vitest'
import { importWordFidelity, exportWordFidelity } from '../../src/main/word-fidelity'
import { canonicalModelHTML } from '../../src/main/canonical-model'
import { exportCanonicalDocx } from '../../src/main/ooxml/canonical-export'
import { readZipParts, writeZipParts } from '../../src/main/ooxml-zip'

const fixture = () => writeZipParts([{ name: 'word/document.xml', data: Buffer.from(
  '<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main" xmlns:x="urn:extension"><w:body><w:p><w:r><w:rPr>' +
  '<w:highlight w:val="darkYellow"/><w:lang w:val="en-GB" w:eastAsia="ja-JP" w:bidi="ar-SA" x:keep="yes"/>' +
  '</w:rPr><w:t>ABCD</w:t></w:r></w:p><w:sectPr/></w:body></w:document>') }])
const xml = (bytes: Buffer) => readZipParts(bytes).find(part => part.name === 'word/document.xml')!.data.toString()
describe('integrated native highlight/language authoring', () => {
  it('renders native palette colors correctly and preserves exact no-op packages', () => {
    const bytes = fixture(), model = importWordFidelity(bytes)
    expect(canonicalModelHTML(model)).toContain('#808000')
    expect(exportWordFidelity(bytes, model, model)).toEqual(bytes)
  })
  it('edits partial-run RGB highlight and per-script language with metadata retained', () => {
    const bytes = fixture(), baseline = importWordFidelity(bytes) as any, next = structuredClone(baseline)
    const original = next.content[0].content[0]
    const edited = structuredClone(original)
    edited.text = 'BC'
    edited.marks.find((mark: any) => mark.type === 'highlight').attrs.color = '#f00'
    edited.marks.find((mark: any) => mark.type === 'wordLanguage').attrs.latin = 'fr-FR'
    next.content[0].content = [{ ...structuredClone(original), text: 'A' }, edited, { ...structuredClone(original), text: 'D' }]
    const output = exportWordFidelity(bytes, baseline, next), result = importWordFidelity(output) as any
    expect(xml(output)).toContain('w:fill="FF0000"')
    expect(xml(output).match(/x:keep="yes"/g)).toHaveLength(3)
    const middle = result.content[0].content.find((node: any) => node.text === 'BC')
    expect(middle.marks.find((mark: any) => mark.type === 'wordLanguage').attrs).toMatchObject({ latin: 'fr-FR', eastAsia: 'ja-JP', bidi: 'ar-SA' })
  })
  it('retains formerly unmodeled highlighting/language in historical canonical models', () => {
    const bytes = fixture(), baseline = importWordFidelity(bytes) as any
    baseline.content[0].content[0].marks = []
    const next = structuredClone(baseline)
    next.content[0].content[0].text = 'Historical edit'
    const output = exportWordFidelity(bytes, baseline, next)
    expect(xml(output)).toContain('<w:highlight w:val="darkYellow"/>')
    expect(xml(output)).toContain('w:val="en-GB"')
    expect(xml(output)).toContain('x:keep="yes"')
  })
  it('authors native palette and language properties directly from canonical models', async () => {
    const bytes = await exportCanonicalDocx({ type: 'doc', content: [{ type: 'paragraph', content: [{
      type: 'text', text: 'Native', marks: [{ type: 'highlight', attrs: { color: '#808000', wordPalette: 'darkYellow' } },
        { type: 'wordLanguage', attrs: { latin: 'en-GB', eastAsia: 'ja-JP', bidi: 'ar-SA' } }]
    }] }] })
    expect(xml(bytes)).toContain('w:highlight w:val="darkYellow"')
    expect(xml(bytes)).toContain('w:eastAsia="ja-JP"')
    expect(xml(bytes)).toContain('w:bidi="ar-SA"')
  })
})
