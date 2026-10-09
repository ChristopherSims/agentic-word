import { describe, expect, it } from 'vitest'
import { enableEvenStories, enableWordFlag } from '../../src/main/ooxml/story-publication'
import { OoxmlPackage } from '../../src/main/ooxml/package-store'
import { importWordFidelity, exportWordFidelity } from '../../src/main/word-fidelity'
import { writeZipParts } from '../../src/main/ooxml-zip'

const word = 'http://schemas.openxmlformats.org/wordprocessingml/2006/main'
const office = 'http://schemas.openxmlformats.org/officeDocument/2006/relationships'
const packageNs = 'http://schemas.openxmlformats.org/package/2006/relationships'
const content = 'http://schemas.openxmlformats.org/package/2006/content-types'
function fixture(strict = false) {
  const wordNs = strict ? 'http://purl.oclc.org/ooxml/wordprocessingml/main' : word
  return [
    { name: 'word/document.xml', data: Buffer.from(`<q:document xmlns:q="${wordNs}"><q:body><q:p><q:r><q:t>Body</q:t></q:r></q:p><q:sectPr/></q:body></q:document>`) },
    { name: 'word/_rels/document.xml.rels', data: Buffer.from(`<?xml version="1.0"?><p:Relationships xmlns:p="${packageNs}"/>`) },
    { name: '[Content_Types].xml', data: Buffer.from(`<?xml version="1.0"?><c:Types xmlns:c="${content}"><c:Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/></c:Types>`) }
  ]
}
describe('relationship-bound story settings publication', () => {
  it.each([false, true])('creates missing settings with prefixed package roots and strict=%s, preserving orphan parts and surviving another save', strict => {
    const parts = fixture(strict)
    const orphan = Buffer.from(`<w:settings xmlns:w="${word}"><w:zoom w:percent="123"/></w:settings>`)
    parts.push({ name: 'word/settings.xml', data: orphan })
    parts.push({ name: 'word/lexicon-settings-1.xml', data: Buffer.from('Reserved opaque bytes') })
    const bytes = writeZipParts(parts), baseline = importWordFidelity(bytes) as any, next = structuredClone(baseline)
    next.attrs.wordStories = { version: 1, stories: ['first', 'even'].map(variant => ({
      kind: 'header', variant, model: { type: 'doc', content: [{ type: 'paragraph', attrs: { blockId: `new-${variant}` },
        content: [{ type: 'text', text: variant }] }] }
    })) }
    const output = exportWordFidelity(bytes, baseline, next), pkg = new OoxmlPackage(output)
    expect(pkg.part('word/settings.xml')).toEqual(orphan)
    expect(pkg.part('word/lexicon-settings-1.xml')).toEqual(Buffer.from('Reserved opaque bytes'))
    expect(pkg.part('word/lexicon-settings-2.xml')!.toString()).toContain('evenAndOddHeaders')
    const relXml = pkg.part('word/_rels/document.xml.rels')!.toString()
    expect(relXml).toContain('<p:Relationship ')
    expect(relXml).toContain(`${strict ? 'http://purl.oclc.org/ooxml/officeDocument/relationships' : office}/settings`)
    expect(pkg.part('[Content_Types].xml')!.toString()).toContain('<c:Override PartName="/word/lexicon-settings-2.xml"')
    const reopened = importWordFidelity(output) as any, following = structuredClone(reopened)
    following.attrs.wordStories.stories[0].model.content[0].content[0].text = 'Next save'
    const subsequent = new OoxmlPackage(exportWordFidelity(output, reopened, following))
    expect(subsequent.part('word/lexicon-settings-2.xml')).toEqual(pkg.part('word/lexicon-settings-2.xml'))
  })
  it('updates the actual settings target without touching a conventional orphan or unrelated settings XML', () => {
    const parts = fixture()
    parts[1].data = Buffer.from(`<p:Relationships xmlns:p="${packageNs}"><p:Relationship Id="cfg" Type="${office}/settings" Target="config/preferences.xml"/></p:Relationships>`)
    const original = `<q:settings xmlns:q="${word}" xmlns:x="urn:unknown"><q:zoom q:percent="97"/><q:evenAndOddHeaders q:val="0" x:retain="yes"/><!--retain--><x:opaque/></q:settings>`
    parts.push({ name: 'word/config/preferences.xml', data: Buffer.from(original) })
    parts.push({ name: 'word/settings.xml', data: Buffer.from('Orphan untouched') })
    const beforeRelationships = Buffer.from(parts[1].data), beforeTypes = Buffer.from(parts[2].data)
    enableEvenStories(parts, word, office)
    const pkg = new OoxmlPackage(writeZipParts(parts)), updated = pkg.part('word/config/preferences.xml')!.toString()
    expect(updated).toContain('w:val="1"')
    expect(updated).toContain('x:retain="yes"')
    expect(updated).toContain('<q:zoom q:percent="97"/>')
    expect(updated).toContain('<!--retain--><x:opaque/>')
    expect(pkg.part('word/settings.xml')!.toString()).toBe('Orphan untouched')
    expect(pkg.part('word/_rels/document.xml.rels')).toEqual(beforeRelationships)
    expect(pkg.part('[Content_Types].xml')).toEqual(beforeTypes)
  })
  it('refuses external, duplicate, unsafe and missing settings targets without modifying input parts', () => {
    for (const relationships of [
      `<Relationship Id="cfg" Type="${office}/settings" Target="https://example.com/settings" TargetMode="External"/>`,
      `<Relationship Id="cfg" Type="${office}/settings" Target="../../outside.xml"/>`,
      `<Relationship Id="cfg" Type="${office}/settings" Target="missing.xml"/>`,
      `<Relationship Id="cfg" Type="${office}/settings" Target="settings.xml"/><Relationship Id="cfg2" Type="${office}/settings" Target="settings.xml"/>`
    ]) {
      const parts = fixture()
      parts[1].data = Buffer.from(`<Relationships xmlns="${packageNs}">${relationships}</Relationships>`)
      const before = parts.map(part => ({ name: part.name, data: Buffer.from(part.data) }))
      expect(() => enableEvenStories(parts, word, office)).toThrow()
      expect(parts).toEqual(before)
    }
  })
  it('refuses duplicate activation flags and conflicting Word aliases', () => {
    expect(() => enableWordFlag(`<w:settings xmlns:w="${word}"><w:evenAndOddHeaders/><w:evenAndOddHeaders/></w:settings>`,
      'w:evenAndOddHeaders')).toThrow(/Duplicate/)
    expect(() => enableWordFlag(`<q:settings xmlns:q="${word}" xmlns:w="urn:unrelated"><q:evenAndOddHeaders w:retain="yes"/></q:settings>`,
      'w:evenAndOddHeaders')).toThrow(/Conflicting/)
  })
})
