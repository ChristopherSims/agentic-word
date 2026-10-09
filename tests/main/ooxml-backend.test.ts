import { describe, expect, it } from 'vitest'
import { OoxmlPackage } from '../../src/main/ooxml/package-store'
import { bindSource } from '../../src/main/ooxml/source-map'
import { importWordFidelity, exportWordFidelity } from '../../src/main/word-fidelity'
import { readZipParts, writeZipParts } from '../../src/main/ooxml-zip'
import { exportCanonicalDocx } from '../../src/main/ooxml/canonical-export'
import { DocumentStore } from '../../src/main/document-store'
import { mkdtemp, readFile, rm } from 'fs/promises'
import { tmpdir } from 'os'
import { join } from 'path'
import { canonicalModelHTML } from '../../src/main/canonical-model'

const namespace = 'http://schemas.openxmlformats.org/wordprocessingml/2006/main'
const packageFor = (body: string, prefix = 'w', uri = namespace) => writeZipParts([
  { name: 'word/document.xml', data: Buffer.from(`<${prefix}:document xmlns:${prefix}="${uri}"><${prefix}:body>${body}<${prefix}:sectPr/></${prefix}:body></${prefix}:document>`) }
])
const xml = (bytes: Buffer) => readZipParts(bytes).find(part => part.name === 'word/document.xml')!.data.toString()
const plain = (model: any) => model.content.map((node: any) => node.type === 'pageBreak' ? '[break]' : node.content?.map((run: any) => run.text).join('') || '')

describe('OOXML package backend and native authoring', () => {
  it('keeps bytes immutable and binds identities to the baseline hash', () => {
    const bytes = packageFor('<w:p><w:r><w:t>A</w:t></w:r></w:p>')
    const pkg = new OoxmlPackage(bytes)
    const baseline = importWordFidelity(bytes)
    const binding = bindSource('document-a', pkg.hash, baseline)
    expect(binding.documentId).toBe('document-a')
    expect(binding.blocks.size).toBe(1)
    const retrieved = pkg.part('word/document.xml')!
    retrieved.fill(0)
    expect(pkg.original()).toEqual(bytes)
    expect(pkg.part('word/document.xml')!.toString()).toContain('A')
  })
  it('validates internal relationships without fetching external resources', () => {
    const rels = (target: string) => writeZipParts([
      { name: 'word/document.xml', data: Buffer.from('<doc/>') },
      { name: '_rels/.rels', data: Buffer.from(`<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="r1" Type="document" Target="${target}"/></Relationships>`) }
    ])
    expect(() => new OoxmlPackage(rels('word/document.xml'))).not.toThrow()
    expect(() => new OoxmlPackage(rels('../outside.xml'))).toThrow('outside')
    expect(() => new OoxmlPackage(rels('https://example.test/file'))).toThrow('Unsafe')
  })
  it('reads alternative and Strict namespace prefixes and authors partial-run formatting', () => {
    for (const uri of [namespace, 'http://purl.oclc.org/ooxml/wordprocessingml/main']) {
      const bytes = packageFor('<a:p><a:r><a:rPr><a:b/></a:rPr><a:t>AB</a:t></a:r></a:p>', 'a', uri)
      const baseline = importWordFidelity(bytes) as any
      const next = structuredClone(baseline)
      next.content[0].content = [{ type: 'text', text: 'A', marks: [{ type: 'bold' }] }, { type: 'text', text: 'B', marks: [{ type: 'italic' }] }]
      const output = exportWordFidelity(bytes, baseline, next)
      expect(xml(output)).toContain('w:i')
      expect(plain(importWordFidelity(output))).toEqual(['AB'])
      expect(exportWordFidelity(bytes, baseline, baseline)).toEqual(bytes)
    }
  })
  it('inserts, reorders, deletes paragraphs and compiles again after rebinding', () => {
    const bytes = packageFor('<w:p><w:r><w:t>A</w:t></w:r></w:p><w:p><w:r><w:t>B</w:t></w:r></w:p>')
    const baseline = importWordFidelity(bytes) as any
    const next = structuredClone(baseline)
    next.content = [next.content[1], { type: 'paragraph', attrs: { blockId: 'new-paragraph' }, content: [{ type: 'text', text: 'C' }] }, next.content[0]]
    const output = exportWordFidelity(bytes, baseline, next)
    expect(plain(importWordFidelity(output))).toEqual(['B', 'C', 'A'])
    next.content.pop()
    const second = exportWordFidelity(output, { ...next, content: [...next.content, baseline.content[0]] }, next)
    expect(plain(importWordFidelity(second))).toEqual(['B', 'C'])
    const commented = packageFor('<w:p><w:r><w:t>A</w:t></w:r></w:p><!--retain body metadata-->')
    const commentModel = importWordFidelity(commented) as any
    const edited = structuredClone(commentModel)
    edited.content.unshift({ type: 'paragraph', attrs: { blockId: 'insert-before-comment' }, content: [{ type: 'text', text: 'New' }] })
    expect(xml(exportWordFidelity(commented, commentModel, edited))).toContain('<!--retain body metadata-->')
  })
  it('imports/exports native explicit page breaks and paragraph flags', () => {
    const bytes = packageFor('<w:p><w:r><w:t>A</w:t></w:r></w:p><w:p><w:r><w:br w:type="page"/></w:r></w:p><w:p><w:pPr><w:pageBreakBefore/><w:keepNext/></w:pPr><w:r><w:t>B</w:t></w:r></w:p>')
    const baseline = importWordFidelity(bytes) as any
    expect(plain(baseline)).toEqual(['A', '[break]', 'B'])
    expect(baseline.content[2].attrs.pageBreakBefore).toBe(true)
    const next = structuredClone(baseline)
    next.content[0].attrs.pageBreakBefore = true
    next.content[0].attrs.textAlign = 'center'
    const output = exportWordFidelity(bytes, baseline, next)
    expect(xml(output)).toContain('<w:br w:type="page"/>')
    expect((importWordFidelity(output) as any).content[0].attrs.textAlign).toBe('center')
  })
  it('refuses undeclared fake Word namespaces, duplicate IDs and unbound references', () => {
    expect(() => importWordFidelity(packageFor('<w:p/>', 'w', 'urn:not-word'))).toThrow('body')
    const bytes = packageFor('<w:p><w:r><w:t>A</w:t></w:r></w:p>')
    const baseline = importWordFidelity(bytes) as any
    const next = structuredClone(baseline)
    next.content.push(structuredClone(next.content[0]))
    expect(() => exportWordFidelity(bytes, baseline, next)).toThrow('duplicate')
    next.content[1].attrs.blockId = 'new-block'
    next.content[1].attrs.wordBlock = 999
    expect(() => exportWordFidelity(bytes, baseline, next)).toThrow('Unbound')
  })
  it('authors font properties while retaining script font settings', () => {
    const bytes = packageFor('<w:p><w:r><w:rPr><w:rFonts w:ascii="Arial" w:hAnsi="Arial" w:eastAsia="MS Mincho"/><w:sz w:val="24"/><w:color w:val="FF0000"/></w:rPr><w:t>A</w:t></w:r></w:p>')
    const baseline = importWordFidelity(bytes) as any
    const next = structuredClone(baseline)
    next.content[0].content[0].marks = [{ type: 'textStyle', attrs: { fontFamily: 'Calibri', fontSize: '16pt', color: '#00ff00' } }]
    const output = exportWordFidelity(bytes, baseline, next)
    expect(xml(output)).toContain('w:eastAsia="MS Mincho"')
    expect(xml(output)).toContain('w:ascii="Calibri"')
    expect(xml(output)).toContain('w:sz w:val="32"')
    expect(xml(output)).toContain('w:color w:val="00FF00"')
  })
  it('exports canonical JSON directly with native breaks, flags and footnote stories', async () => {
    const bytes = await exportCanonicalDocx({ type: 'doc', content: [
      { type: 'paragraph', attrs: { blockId: 'p-a', pageBreakBefore: true, keepWithNext: true },
        content: [{ type: 'text', text: 'A', marks: [{ type: 'bold' }] }, { type: 'footnoteReference', attrs: { id: 'note-a' } }] },
      { type: 'pageBreak', attrs: { blockId: 'break-a' } },
      { type: 'paragraph', attrs: { blockId: 'p-b' }, content: [{ type: 'text', text: 'B' }] },
      { type: 'footnoteContent', attrs: { id: 'note-a', blockId: 'note-body' }, content: [{ type: 'text', text: 'Actual note body' }] }
    ] })
    const pkg = new OoxmlPackage(bytes)
    expect(pkg.part('word/document.xml')!.toString()).toContain('w:br w:type="page"')
    expect(pkg.part('word/footnotes.xml')!.toString()).toContain('Actual note body')
    expect(pkg.part('word/document.xml')!.toString()).not.toContain('Actual note body')
    await expect(exportCanonicalDocx({ type: 'doc', content: [{ type: 'revisionHistory', attrs: { records: [] } }] })).rejects.toThrow('Unsupported')
  })
  it('saves, reopens and saves a native authored paragraph with a bound page break', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'lexicon-ooxml-backend-'))
    try {
      const first = join(directory, 'first.docx'), second = join(directory, 'second.docx')
      const store = new DocumentStore()
      const model = { type: 'doc', content: [
        { type: 'paragraph', attrs: { blockId: 'p-a' }, content: [{ type: 'text', text: 'A' }] },
        { type: 'pageBreak', attrs: { blockId: 'break-a' } },
        { type: 'paragraph', attrs: { blockId: 'p-b' }, content: [{ type: 'text', text: 'B' }] }
      ] }
      await store.saveFile(first, '<p>Not authoritative</p>', { documentId: 'document-a', model })
      const opened = await store.openFile(first)
      const changed = structuredClone(opened.model) as any
      changed.content[2].content[0].text = 'Changed'
      await store.saveFile(second, '', { documentId: 'document-a', model: changed, sourceFilePath: first })
      expect(plain(importWordFidelity(await readFile(second)))).toEqual(['A', '[break]', 'Changed'])
      expect((await store.openFile(second)).model).toEqual(changed)
    } finally { await rm(directory, { recursive: true, force: true }) }
  })
  it('preserves the historical unbound v2 page-break projection', () => {
    expect(canonicalModelHTML({ type: 'doc', content: [{ type: 'pageBreak', attrs: { blockId: 'historical-break' } }] }))
      .toBe('<div data-page-break="true" style="page-break-after: always" contenteditable="false">--- Page Break ---</div>')
  })
  it('keeps older unmodeled direct font properties during a legacy text edit', () => {
    const bytes = packageFor('<w:p><w:r><w:rPr><w:sz w:val="26"/></w:rPr><w:t>A</w:t></w:r></w:p>')
    const baseline = importWordFidelity(bytes) as any
    delete baseline.content[0].content[0].marks
    const next = structuredClone(baseline)
    next.content[0].content[0].text = 'B'
    expect(xml(exportWordFidelity(bytes, baseline, next))).toContain('<w:sz w:val="26"/>')
    next.content[0].content[0].marks = [{ type: 'italic' }]
    expect(xml(exportWordFidelity(bytes, baseline, next))).toContain('<w:sz w:val="26"/>')
  })
  it('imports and authors inline line breaks without turning them into page breaks', () => {
    const bytes = packageFor('<w:p><w:r><w:t>A</w:t><w:br/><w:t>B</w:t></w:r></w:p>')
    const baseline = importWordFidelity(bytes) as any
    expect(baseline.content[0].content[1].type).toBe('hardBreak')
    const next = structuredClone(baseline)
    next.content[0].content.push({ type: 'hardBreak' }, { type: 'text', text: 'C' })
    const output = exportWordFidelity(bytes, baseline, next)
    expect(xml(output)).toContain('<w:br/>')
    expect((importWordFidelity(output) as any).content[0].content.filter((child: any) => child.type === 'hardBreak')).toHaveLength(2)
  })
})
