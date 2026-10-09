import { describe, expect, it } from 'vitest'
import { importWordFidelity } from '../../src/main/word-fidelity'
import { readZipParts, writeZipParts } from '../../src/main/ooxml-zip'
import { prepareRichStoryMutation, readRichStoryCatalogs } from '../../src/main/ooxml/rich-story-integration'
import { isWordRichStories } from '../../src/shared/word-story-rich'
import { isOoxmlMutationDomainRequest } from '../../src/shared/ooxml-mutation'

const W = 'http://schemas.openxmlformats.org/wordprocessingml/2006/main'
const R = 'http://schemas.openxmlformats.org/officeDocument/2006/relationships'
function source(): Buffer {
  return writeZipParts([
    { name: '[Content_Types].xml', data: Buffer.from('<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/><Override PartName="/word/styles.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.styles+xml"/></Types>') },
    { name: 'word/_rels/document.xml.rels', data: Buffer.from(`<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="s1" Type="${R}/styles" Target="styles.xml"/></Relationships>`) },
    { name: 'word/styles.xml', data: Buffer.from(`<w:styles xmlns:w="${W}"><w:style w:type="paragraph" w:styleId="Heading1"><w:name w:val="Heading 1"/></w:style></w:styles>`) },
    { name: 'word/document.xml', data: Buffer.from(`<w:document xmlns:w="${W}" xmlns:r="${R}"><w:body><w:p><w:r><w:t>Original body</w:t></w:r></w:p><w:sectPr><w:pgSz w:w="12240" w:h="15840"/><w:pgMar w:top="1440" w:right="1440" w:bottom="1440" w:left="1440" w:header="720" w:footer="720"/></w:sectPr></w:body></w:document>`) }
  ])
}
function model(text: string): Record<string, unknown> {
  return { type: 'doc', content: [
    { type: 'paragraph', attrs: { styleId: 'Heading1' }, content: [{ type: 'text', text }] },
    { type: 'wordStoryTable', content: [{ type: 'wordStoryTableRow', content: [
      { type: 'wordStoryTableCell', content: [{ type: 'paragraph', content: [{ type: 'text', text: 'Cell' }] }] }
    ] }] }
  ] }
}
describe('reviewed rich story integration', () => {
  it('admits only the versioned reviewed rich request', () => {
    const request = { version: 1, domain: 'storyRich', operation: { op: 'create', kind: 'header', variant: 'default', model: model('Title') } }
    expect(isOoxmlMutationDomainRequest(request)).toBe(true)
    expect(isOoxmlMutationDomainRequest({ ...request, bytes: 'renderer package' })).toBe(false)
  })
  it('projects source-owned catalogs without package paths', () => {
    const catalogs = readRichStoryCatalogs(readZipParts(source()))
    expect(catalogs.styles).toContainEqual({ styleId: 'Heading1', type: 'paragraph', name: 'Heading 1' })
    expect(JSON.stringify(catalogs)).not.toContain('word/')
  })
  it('creates, reimports and updates a bound rich part without changing media or relationships', () => {
    const bytes = source(), baseline = importWordFidelity(bytes)
    const created = prepareRichStoryMutation({ bytes, baseline, draftId: 'rich-test',
      operation: { op: 'create', kind: 'header', variant: 'default', model: model('Title') } })
    const stories = (created.model.attrs as Record<string, unknown>).wordStories
    expect(isWordRichStories(stories)).toBe(true)
    const imported = importWordFidelity(created.bytes)
    const reimported = (imported.attrs as Record<string, unknown>).wordStories
    expect(isWordRichStories(reimported)).toBe(true)
    expect(JSON.stringify(reimported)).toContain('wordStoryTable')
    expect(JSON.stringify(reimported)).toContain('Title')
    const updated = prepareRichStoryMutation({ bytes: created.bytes, baseline: created.model, draftId: 'unused',
      operation: { op: 'update', kind: 'header', variant: 'default', model: model('Changed') } })
    const before = readZipParts(created.bytes), after = readZipParts(updated.bytes)
    expect(after.find(part => part.name === 'word/_rels/document.xml.rels')?.data)
      .toEqual(before.find(part => part.name === 'word/_rels/document.xml.rels')?.data)
    expect(after.find(part => part.name === 'word/document.xml')?.data)
      .toEqual(before.find(part => part.name === 'word/document.xml')?.data)
    expect(JSON.stringify(updated.model)).toContain('Changed')
    expect(() => prepareRichStoryMutation({ bytes: created.bytes, baseline: created.model, draftId: 'duplicate',
      operation: { op: 'create', kind: 'header', variant: 'default', model: model('Duplicate') } })).toThrow(/already exists/)
  })
})
