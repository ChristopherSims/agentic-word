import { describe, expect, it } from 'vitest'
import { exportCanonicalDocx } from '../../src/main/ooxml/canonical-export'
import { importWordFidelity, exportWordFidelity } from '../../src/main/word-fidelity'
import { readZipParts, writeZipParts } from '../../src/main/ooxml-zip'
import { canonicalModelHTML } from '../../src/main/canonical-model'
const xml = (bytes: Buffer, part = 'word/document.xml') => readZipParts(bytes).find(item => item.name === part)!.data.toString()
describe('OOXML styles and paragraph format adapters', () => {
  it('refuses captured style identifiers that conflict with Lexicon formatting rather than reusing them silently', async () => {
    const original = await exportCanonicalDocx({ type: 'doc', content: [{ type: 'paragraph', content: [{ type: 'text', text: 'A' }] }] })
    const parts = readZipParts(original)
    const styles = parts.find(part => part.name === 'word/styles.xml')!
    styles.data = Buffer.from(styles.data.toString().replace(
      /<w:style[^>]*w:styleId="lexicon-title"[\s\S]*?<\/w:style>/,
      definition => definition.replace('w:val="56"', 'w:val="20"')))
    const bytes = writeZipParts(parts), baseline = importWordFidelity(bytes) as any
    const next = structuredClone(baseline)
    next.content[0].attrs.styleId = 'title'
    expect(() => exportWordFidelity(bytes, baseline, next)).toThrow(/conflicts/)
  })
  it('imports and edits spacing, indentation, tabs and keep flags without losing unrelated attributes', () => {
    const bytes = writeZipParts([{ name: 'word/document.xml', data: Buffer.from(
      '<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:body><w:p><w:pPr><w:spacing w:after="240" w:beforeAutospacing="1"/><w:ind w:left="720"/><w:tabs><w:tab w:val="right" w:pos="1440" w:leader="dot"/></w:tabs><w:keepLines/></w:pPr><w:r><w:t>A</w:t></w:r></w:p><w:sectPr/></w:body></w:document>') }])
    const baseline = importWordFidelity(bytes) as any
    expect(baseline.content[0].attrs.wordParagraphFormat).toMatchObject({ after: 240, left: 720, keepLines: true })
    const next = structuredClone(baseline)
    next.content[0].attrs.wordParagraphFormat.after = 480
    next.content[0].attrs.wordParagraphFormat.firstLine = 360
    next.content[0].attrs.wordParagraphFormat.keepLines = false
    const output = exportWordFidelity(bytes, baseline, next)
    expect(xml(output)).toContain('w:beforeAutospacing="1"')
    expect((importWordFidelity(output) as any).content[0].attrs.wordParagraphFormat).toMatchObject({ after: 480, firstLine: 360, keepLines: false })
  })
  it('exports named styles and native paragraph formatting directly from canonical JSON', async () => {
    const model = { type: 'doc', content: [{ type: 'paragraph', attrs: { blockId: 'paragraph-a', styleId: 'quote',
      wordParagraphFormat: { version: 1, after: 240, left: 720, line: 360, lineRule: 'auto' } },
      content: [{ type: 'text', text: 'Styled paragraph' }] }] }
    const bytes = await exportCanonicalDocx(model)
    expect(xml(bytes)).toContain('w:pStyle w:val="lexicon-quote"')
    expect(xml(bytes, 'word/styles.xml')).toContain('w:styleId="lexicon-quote"')
    expect(xml(bytes)).toContain('w:after="240"')
    expect(canonicalModelHTML(model)).toContain('margin-left:36pt')
  })
  it('updates captured style references and inserts a native named style without rewriting existing definitions', async () => {
    const bytes = await exportCanonicalDocx({ type: 'doc', content: [{ type: 'paragraph', attrs: { blockId: 'p-a' }, content: [{ type: 'text', text: 'A' }] }] })
    const baseline = importWordFidelity(bytes) as any
    const next = structuredClone(baseline)
    next.content[0].attrs.styleId = 'title'
    const output = exportWordFidelity(bytes, baseline, next)
    expect(xml(output)).toContain('w:pStyle w:val="lexicon-title"')
    const unknown = structuredClone(baseline)
    unknown.content[0].attrs.wordStyleId = 'NotInPackage'
    // The derived body-tab display still pins the captured style binding, so a
    // lone style reference change refuses as a stale pin before resolution.
    expect(() => exportWordFidelity(bytes, baseline, unknown)).toThrow('body tab context style binding')
    const unbound = structuredClone(baseline)
    delete unbound.content[0].attrs.wordStyleDisplay
    unbound.content[0].attrs.wordStyleId = 'NotInPackage'
    expect(() => exportWordFidelity(bytes, baseline, unbound)).toThrow('not defined')
    next.content[0].attrs.wordParagraphFormat = { version: 1, tabs: [{ position: -1, alignment: 'left' }] }
    expect(() => exportWordFidelity(bytes, baseline, next)).toThrow('formatting')
  })
  it('authors single-section page geometry and preserves unrelated section properties', async () => {
    const bytes = await exportCanonicalDocx({ type: 'doc', content: [{ type: 'paragraph', attrs: { blockId: 'p-a' }, content: [{ type: 'text', text: 'A' }] }] })
    const baseline = importWordFidelity(bytes) as any
    const next = structuredClone(baseline)
    next.attrs.wordPageLayout = { version: 1, width: 15840, height: 12240, top: 1000, left: 1200, bottom: 1000, right: 1200 }
    const output = exportWordFidelity(bytes, baseline, next)
    expect((importWordFidelity(output) as any).attrs.wordPageLayout).toEqual(next.attrs.wordPageLayout)
    expect(xml(output)).toContain('w:orient="landscape"')
  })
})
