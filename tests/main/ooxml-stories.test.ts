import { describe, it, expect } from 'vitest'
import { importWordFidelity, exportWordFidelity } from '../../src/main/word-fidelity'
import { readZipParts, writeZipParts } from '../../src/main/ooxml-zip'
import { canonicalModelHTML } from '../../src/main/canonical-model'
import { exportCanonicalDocx } from '../../src/main/ooxml/canonical-export'
const fixture = (footer = '<w:p><w:r><w:t>Footer</w:t></w:r></w:p>') => writeZipParts([
  { name: 'word/document.xml', data: Buffer.from('<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"><w:body><w:p><w:r><w:t>Body</w:t></w:r></w:p><w:sectPr><w:headerReference w:type="default" r:id="head"/><w:footerReference w:type="default" r:id="foot"/></w:sectPr></w:body></w:document>') },
  { name: 'word/_rels/document.xml.rels', data: Buffer.from('<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="head" Target="header1.xml" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/header"/><Relationship Id="foot" Target="footer1.xml" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/footer"/></Relationships>') },
  { name: 'word/header1.xml', data: Buffer.from('<w:hdr xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:p><w:r><w:rPr><w:b/><w:lang w:val="en-US"/></w:rPr><w:t>Header</w:t></w:r></w:p></w:hdr>') },
  { name: 'word/footer1.xml', data: Buffer.from(`<w:ftr xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">${footer}</w:ftr>`) }
])
const part = (bytes: Buffer, name: string) => readZipParts(bytes).find(part => part.name === name)!.data
describe('document-owned source-bound Word stories', () => {
  it('preserves existing story bytes when adding a distinct variant and refuses multi-section creation', async () => {
    const bytes = await exportCanonicalDocx({ type: 'doc', attrs: { wordStories: { version: 1, stories: [{
      kind: 'header', variant: 'default', model: { type: 'doc', content: [{ type: 'paragraph', attrs: { blockId: 'head-a' },
        content: [{ type: 'text', text: 'Retain me' }] }] }
    }] } }, content: [{ type: 'paragraph', attrs: { blockId: 'body-a' }, content: [{ type: 'text', text: 'Body' }] }] })
    const baseline = importWordFidelity(bytes) as any, next = structuredClone(baseline)
    next.attrs.wordStories.stories.push({ kind: 'footer', variant: 'default',
      model: { type: 'doc', content: [{ type: 'paragraph', attrs: { blockId: 'foot-a' }, content: [{ type: 'text', text: 'Added footer' }] }] } })
    const output = exportWordFidelity(bytes, baseline, next)
    const originalHeader = baseline.attrs.wordStories.stories[0].partName
    expect(part(output, originalHeader)).toEqual(part(bytes, originalHeader))
    const parts = readZipParts(bytes), document = parts.find(part => part.name === 'word/document.xml')!
    document.data = Buffer.from(document.data.toString().replace('<w:p>', '<w:p><w:pPr><w:sectPr/></w:pPr>'))
    const multiple = writeZipParts(parts), before = importWordFidelity(multiple) as any, after = structuredClone(before)
    after.attrs.wordStories.stories.push(next.attrs.wordStories.stories[1])
    expect(() => exportWordFidelity(multiple, before, after)).toThrow(/single section/)
  })
  it('adds relationships, typed parts and first/even activation to captured single-section packages without changing existing stories', async () => {
    const bytes = await exportCanonicalDocx({ type: 'doc', content: [{ type: 'paragraph', attrs: { blockId: 'body-a' }, content: [{ type: 'text', text: 'Body' }] }] })
    const baseline = importWordFidelity(bytes) as any, next = structuredClone(baseline)
    next.attrs.wordStories = { version: 1, stories: ['first', 'even'].map(variant => ({
      kind: 'footer', variant, model: { type: 'doc', content: [{ type: 'paragraph', attrs: { blockId: `new-${variant}` },
        content: [{ type: 'text', text: `New ${variant}` }] }] }
    })) }
    const output = exportWordFidelity(bytes, baseline, next)
    const result = importWordFidelity(output) as any
    expect(result.attrs.wordStories.stories.map((story: any) => story.variant).sort()).toEqual(['even', 'first'])
    expect(part(output, '[Content_Types].xml').toString()).toContain('wordprocessingml.footer+xml')
    expect(part(output, 'word/document.xml').toString()).toContain('titlePg')
    expect(part(output, 'word/settings.xml').toString()).toContain('evenAndOddHeaders')
    expect(part(output, 'word/styles.xml')).toEqual(part(bytes, 'word/styles.xml'))
    const following = structuredClone(next)
    following.attrs.wordStories.stories[0].model.content[0].content[0].text = 'Updated first'
    expect((importWordFidelity(exportWordFidelity(output, next, following)) as any).attrs.wordStories.stories[0].model.content[0].content.map((node: any) => node.text || '').join('')).toBe('Updated first')
  })
  it('authors default/first/even native stories and retains editable authored bindings across a subsequent source-preserving publication', async () => {
    const model: any = { type: 'doc', attrs: { wordStories: { version: 1, stories: ['default', 'first', 'even'].map(variant => ({
      kind: 'header', variant, model: { type: 'doc', content: [{ type: 'paragraph', attrs: { blockId: `header-${variant}` },
        content: [{ type: 'text', text: `Header ${variant}` }] }] }
    })) } }, content: [{ type: 'paragraph', attrs: { blockId: 'body-a' }, content: [{ type: 'text', text: 'Body' }] }] }
    const bytes = await exportCanonicalDocx(model)
    const imported = importWordFidelity(bytes) as any
    expect(imported.attrs.wordStories.stories.map((story: any) => story.variant).sort()).toEqual(['default', 'even', 'first'])
    expect(part(bytes, 'word/settings.xml').toString()).toContain('evenAndOddHeaders')
    expect(part(bytes, 'word/document.xml').toString()).toContain('titlePg')
    const next = structuredClone(model)
    next.attrs.wordStories.stories[0].model.content[0].content[0].text = 'Changed default'
    const output = exportWordFidelity(bytes, model, next)
    const result = importWordFidelity(output) as any
    expect(result.attrs.wordStories.stories.find((story: any) => story.variant === 'default').model.content[0].content.map((node: any) => node.text || '').join('')).toBe('Changed default')
    expect(part(output, 'word/settings.xml')).toEqual(part(bytes, 'word/settings.xml'))
  })
  it('imports separate header/footer models without changing body projection and preserves exact no-op packages', () => {
    const bytes = fixture(), model = importWordFidelity(bytes) as any
    expect(model.attrs.wordStories.stories.map((story: any) => story.kind)).toEqual(['header', 'footer'])
    expect(canonicalModelHTML(model)).not.toContain('Header')
    expect(exportWordFidelity(bytes, model, model)).toEqual(bytes)
  })
  it('edits header text/marks while preserving root, unknown run properties, body and footer bytes; supports subsequent save rebinding', () => {
    const bytes = fixture(), model = importWordFidelity(bytes) as any, next = structuredClone(model)
    const language = model.attrs.wordStories.stories[0].model.content[0].content[0].marks.filter((mark: any) => mark.type === 'wordLanguage')
    next.attrs.wordStories.stories[0].model.content[0].content = [{ type: 'text', text: 'Edited header', marks: [{ type: 'italic' }, ...language] }]
    const output = exportWordFidelity(bytes, model, next)
    expect((importWordFidelity(output) as any).attrs.wordStories.stories[0].model.content[0].content.map((node: any) => node.text).join('')).toBe('Edited header')
    expect(part(output, 'word/header1.xml').toString()).toContain('<w:lang w:val="en-US"/>')
    expect(part(output, 'word/document.xml')).toEqual(part(bytes, 'word/document.xml'))
    expect(part(output, 'word/footer1.xml')).toEqual(part(bytes, 'word/footer1.xml'))
    const following = structuredClone(next)
    following.attrs.wordStories.stories[0].model.content[0].content[0].text = 'Following save'
    const final = importWordFidelity(exportWordFidelity(output, next, following)) as any
    expect(final.attrs.wordStories.stories[0].model.content[0].content.map((node: any) => node.text).join('')).toBe('Following save')
  })
  it('refuses changed bindings, paragraph identities and editing complex preserved stories', () => {
    const bytes = fixture('<w:p><w:fldSimple w:instr="DATE"><w:r><w:t>1</w:t></w:r></w:fldSimple></w:p>')
    const model = importWordFidelity(bytes) as any
    expect(model.attrs.wordStories.stories[1].model).toBeNull()
    const changed = structuredClone(model)
    changed.attrs.wordStories.stories[0].partName = 'word/footer1.xml'
    expect(() => exportWordFidelity(bytes, model, changed)).toThrow()
    const identity = structuredClone(model)
    identity.attrs.wordStories.stories[0].model.content[0].attrs.blockId = 'foreign'
    expect(() => exportWordFidelity(bytes, model, identity)).toThrow(/identity/)
    const forged = structuredClone(model)
    forged.attrs.wordStories.stories[1].model = forged.attrs.wordStories.stories[0].model
    expect(() => exportWordFidelity(bytes, model, forged)).toThrow(/Preserved/)
  })
})
