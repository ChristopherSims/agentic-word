import { describe, expect, it } from 'vitest'
import { readZipParts, writeZipParts } from '../../src/main/ooxml-zip'
import { importWordFidelity, exportWordFidelity } from '../../src/main/word-fidelity'
import { exportCanonicalDocx } from '../../src/main/ooxml/canonical-export'
import { canonicalModelHTML } from '../../src/main/canonical-model'

const NS = 'http://schemas.openxmlformats.org/wordprocessingml/2006/main'
const STRICT_NS = 'http://purl.oclc.org/ooxml/wordprocessingml/main'
const document = (bodyXml: string, namespace: string = NS, prefix = 'w') => writeZipParts([
  { name: 'word/document.xml', data: Buffer.from(
    `<${prefix}:document xmlns:${prefix}="${namespace}"><${prefix}:body>${bodyXml}` +
    `<${prefix}:sectPr><${prefix}:pgSz ${prefix}:w="12240"/></${prefix}:sectPr></${prefix}:body></${prefix}:document>`) }
])
const body = (bytes: Buffer) => readZipParts(bytes).find(part => part.name === 'word/document.xml')!.data.toString()

interface Model { type: string; attrs?: Record<string, unknown>; text?: string; marks?: unknown[]; content?: Model[] }
const clone = (value: unknown): Model => structuredClone(value) as Model
const firstParagraph = (model: Model): Model => model.content![0]
const inlineTypes = (model: Model, block = 0) => (model.content![block].content ?? []).map(child => child.type)

describe('OOXML inline page breaks in ordinary body paragraphs', () => {
  it('does not accept private-use text as the captured page-break node kind', () => {
    const bytes = document('<w:p><w:r><w:t>A</w:t><w:br w:type="page"/><w:t>B</w:t></w:r></w:p>')
    const forged = clone(importWordFidelity(bytes))
    firstParagraph(forged).content![1] = { ...firstParagraph(forged).content![1], type: 'text', text: '\uE000' }
    const next = clone(forged)
    firstParagraph(next).content![0].text = 'Changed'
    expect(() => exportWordFidelity(bytes, forged as never, next as never)).toThrow(/baseline.*source/i)
  })

  it('does not serialize a literal private-use character as a page break', () => {
    const bytes = document('<w:p><w:r><w:t>A</w:t><w:br w:type="page"/><w:t>B</w:t></w:r></w:p>')
    const baseline = clone(importWordFidelity(bytes))
    const next = clone(baseline)
    firstParagraph(next).content![1] = { ...firstParagraph(next).content![1], type: 'text', text: '\uE000' }
    const output = exportWordFidelity(bytes, baseline as never, next as never)
    expect(body(output)).not.toContain('<w:br')
    expect(body(output)).toContain('\uE000')
    const reopened = clone(importWordFidelity(output))
    expect(inlineTypes(reopened)).not.toContain('inlinePageBreak')
    expect(firstParagraph(reopened).content!.map(node => node.text ?? '').join('')).toBe('A\uE000B')
  })

  it('imports an embedded w:br w:type="page" as an inlinePageBreak atom instead of an opaque block', () => {
    const bytes = document('<w:p><w:r><w:t>Before</w:t></w:r><w:r><w:br w:type="page"/></w:r><w:r><w:t>After</w:t></w:r></w:p>')
    const model = importWordFidelity(bytes) as unknown as Model
    expect(model.content![0].type).toBe('paragraph')
    expect(inlineTypes(model)).toEqual(['text', 'inlinePageBreak', 'text'])
    expect(canonicalModelHTML(model as never)).toContain('<br data-inline-page-break="true">')
  })

  it('keeps a standalone page-break paragraph as the legacy block pageBreak, byte-exact on unchanged export', () => {
    const bytes = document('<w:p><w:r><w:br w:type="page"/></w:r></w:p>')
    const model = importWordFidelity(bytes) as unknown as Model
    expect(model.content![0].type).toBe('pageBreak')
    expect(canonicalModelHTML(model as never)).not.toContain('data-inline-page-break')
    expect(exportWordFidelity(bytes, model as never, model as never)).toEqual(bytes)
  })

  it('returns the exact original archive for unchanged models carrying inline page breaks', () => {
    const bytes = document('<w:p><w:r><w:rPr><w:b/></w:rPr><w:t>Before</w:t></w:r><w:r><w:br w:type="page"/></w:r><w:r><w:t>After</w:t></w:r></w:p>')
    const model = importWordFidelity(bytes)
    expect(exportWordFidelity(bytes, model, model)).toEqual(bytes)
  })

  it('edits text around the break without rebuilding the break run or unrelated bytes', () => {
    const bytes = document('<w:p><w:pPr><w:spacing w:after="240"/></w:pPr><w:r><w:rPr><w:b/><w:sz w:val="26"/></w:rPr><w:t>Before</w:t></w:r>' +
      '<w:r><w:rPr><w:i/></w:rPr><w:br w:type="page"/></w:r><w:r><w:t>After</w:t></w:r></w:p>')
    const baseline = importWordFidelity(bytes) as unknown as Model
    expect(inlineTypes(baseline)).toEqual(['text', 'inlinePageBreak', 'text'])
    const next = clone(baseline)
    firstParagraph(next).content![0].text = 'Changed'
    const output = exportWordFidelity(bytes, baseline as never, next as never)
    const xml = body(output)
    expect(xml).toContain('<w:br w:type="page"/>')
    expect(xml).toContain('<w:rPr><w:i/></w:rPr><w:br w:type="page"/>')
    expect(xml).toContain('Changed')
    expect(xml).toContain('<w:spacing w:after="240"/>')
    expect(canonicalModelHTML(importWordFidelity(output) as never)).toContain('<br data-inline-page-break="true">')
  })

  it('preserves the source run properties of the break across an unrelated text edit', () => {
    const bytes = document('<w:p><w:r><w:t>A</w:t></w:r><w:r><w:rPr w:rsidRPr="00AB"><w:u w:val="double"/></w:rPr><w:br w:type="page"/></w:r><w:r><w:t>B</w:t></w:r></w:p>')
    const baseline = importWordFidelity(bytes) as unknown as Model
    const next = clone(baseline)
    firstParagraph(next).content![2].text = 'C'
    const xml = body(exportWordFidelity(bytes, baseline as never, next as never))
    expect(xml).toContain('w:rsidRPr="00AB"')
    expect(xml).toContain('<w:u w:val="double"/>')
    expect(xml).toContain('<w:br w:type="page"/>')
  })

  it('authors insertion of an inline page break into an ordinary paragraph', () => {
    const bytes = document('<w:p><w:r><w:t>Alpha</w:t></w:r><w:r><w:t>Beta</w:t></w:r></w:p>')
    const baseline = importWordFidelity(bytes) as unknown as Model
    // Adjacent unmarked source runs merge into one canonical text child.
    expect(inlineTypes(baseline)).toEqual(['text'])
    const next = clone(baseline)
    firstParagraph(next).content = [{ type: 'text', text: 'Alpha' }, { type: 'inlinePageBreak' }, { type: 'text', text: 'Beta' }]
    const output = exportWordFidelity(bytes, baseline as never, next as never)
    const xml = body(output)
    expect(xml).toContain('<w:br w:type="page"/>')
    const reparsed = importWordFidelity(output) as unknown as Model
    expect(inlineTypes(reparsed)).toEqual(['text', 'inlinePageBreak', 'text'])
  })

  it('authors removal of an inline page break without disturbing the remaining text', () => {
    const bytes = document('<w:p><w:r><w:t>Before</w:t></w:r><w:r><w:br w:type="page"/></w:r><w:r><w:t>After</w:t></w:r></w:p>')
    const baseline = importWordFidelity(bytes) as unknown as Model
    const next = clone(baseline)
    firstParagraph(next).content = firstParagraph(next).content!.filter(child => child.type !== 'inlinePageBreak')
    const output = exportWordFidelity(bytes, baseline as never, next as never)
    const xml = body(output)
    expect(xml).not.toContain('w:type="page"')
    expect(xml).toContain('Before')
    expect(xml).toContain('After')
  })

  it('authors relocation of an inline page break within the paragraph', () => {
    const bytes = document('<w:p><w:r><w:t>Before</w:t></w:r><w:r><w:br w:type="page"/></w:r><w:r><w:t>After</w:t></w:r></w:p>')
    const baseline = importWordFidelity(bytes) as unknown as Model
    const next = clone(baseline)
    firstParagraph(next).content = [
      { type: 'text', text: 'BeforeA' }, { type: 'inlinePageBreak' }, { type: 'text', text: 'fter' }]
    const output = exportWordFidelity(bytes, baseline as never, next as never)
    const xml = body(output)
    // The compiler may split text at source-run boundaries; order is what matters.
    const textIndex = xml.indexOf('Before')
    const breakIndex = xml.indexOf('<w:br w:type="page"/>')
    const tailIndex = xml.indexOf('fter</w:t>')
    expect(textIndex).toBeGreaterThanOrEqual(0)
    expect(breakIndex).toBeGreaterThan(textIndex)
    expect(tailIndex).toBeGreaterThan(breakIndex)
    const reparsed = importWordFidelity(output) as unknown as Model
    expect(inlineTypes(reparsed)).toEqual(['text', 'inlinePageBreak', 'text'])
  })

  it('converts a hardBreak to an inlinePageBreak and back without drift', () => {
    const bytes = document('<w:p><w:r><w:t>A</w:t><w:br/><w:t>B</w:t></w:r></w:p>')
    const baseline = importWordFidelity(bytes) as unknown as Model
    expect(inlineTypes(baseline)).toEqual(['text', 'hardBreak', 'text'])
    const forward = clone(baseline)
    firstParagraph(forward).content![1] = { type: 'inlinePageBreak' }
    const paged = exportWordFidelity(bytes, baseline as never, forward as never)
    expect(body(paged)).toContain('<w:br w:type="page"/>')
    expect(body(paged)).not.toContain('<w:br/>')
    const reparsed = importWordFidelity(paged) as unknown as Model
    expect(inlineTypes(reparsed)).toEqual(['text', 'inlinePageBreak', 'text'])
    const back = clone(reparsed)
    firstParagraph(back).content![1] = { type: 'hardBreak' }
    const lined = exportWordFidelity(paged, reparsed as never, back as never)
    expect(body(lined)).toContain('<w:br/>')
    expect(body(lined)).not.toContain('w:type="page"')
  })

  it('carries supported marks on the atom and authors combined text+format edits', () => {
    const bytes = document('<w:p><w:r><w:t>Before</w:t></w:r><w:r><w:rPr><w:b/></w:rPr><w:br w:type="page"/></w:r><w:r><w:t>After</w:t></w:r></w:p>')
    const baseline = importWordFidelity(bytes) as unknown as Model
    const breakNode = firstParagraph(baseline).content![1]
    expect(breakNode.type).toBe('inlinePageBreak')
    expect(breakNode.marks).toEqual([{ type: 'bold' }])
    const next = clone(baseline)
    firstParagraph(next).content![2] = { type: 'text', text: 'Afterwards', marks: [{ type: 'italic' }] }
    const output = exportWordFidelity(bytes, baseline as never, next as never)
    const xml = body(output)
    expect(xml).toContain('<w:rPr><w:b/></w:rPr><w:br w:type="page"/>')
    expect(xml).toContain('<w:i w:val="1"/>')
    expect(xml).toContain('wards')
    const reparsed = importWordFidelity(output) as unknown as Model
    expect(firstParagraph(reparsed).content![1].marks).toEqual([{ type: 'bold' }])
  })

  it('refuses column breaks, clear attributes and unknown break types instead of flattening them', () => {
    for (const br of ['<w:br w:type="column"/>', '<w:br w:type="page" w:clear="left"/>', '<w:br w:type="nextEvenPage"/>']) {
      const bytes = document(`<w:p><w:r><w:t>Before</w:t></w:r><w:r>${br}</w:r><w:r><w:t>After</w:t></w:r></w:p>`)
      const model = importWordFidelity(bytes) as unknown as Model
      expect(model.content![0].type).toBe('wordPreservedBlock')
      // Unsupported breaks stay source-preserved and byte-exact.
      expect(exportWordFidelity(bytes, model as never, model as never)).toEqual(bytes)
    }
  })

  it('refuses page breaks under unsupported wrappers (tracked changes) rather than flattening', () => {
    const bytes = document('<w:p><w:ins w:author="A"><w:r><w:br w:type="page"/></w:r></w:ins></w:p>')
    const model = importWordFidelity(bytes) as unknown as Model
    expect(model.content![0].type).toBe('wordPreservedBlock')
    expect(exportWordFidelity(bytes, model as never, model as never)).toEqual(bytes)
  })

  it('keeps table cell paragraphs with embedded page breaks source-preserved', () => {
    const bytes = document('<w:tbl><w:tr><w:tc><w:p><w:r><w:t>Cell</w:t></w:r><w:r><w:br w:type="page"/></w:r></w:p></w:tc></w:tr></w:tbl>')
    const model = importWordFidelity(bytes) as unknown as Model
    expect(model.content![0].type).toBe('wordPreservedBlock')
    expect(exportWordFidelity(bytes, model as never, model as never)).toEqual(bytes)
  })

  it('protects table contexts from injected inline page breaks at export time', () => {
    const bytes = document('<w:tbl><w:tr><w:tc><w:p><w:r><w:t>Cell</w:t></w:r></w:p></w:tc></w:tr></w:tbl>')
    const model = importWordFidelity(bytes) as unknown as Model
    expect(model.content![0].type).toBe('table')
    const tampered = clone(model)
    const cellParagraph = tampered.content![0].content![0].content![0].content![0]
    cellParagraph.content = [...(cellParagraph.content ?? []), { type: 'inlinePageBreak' }]
    expect(() => exportWordFidelity(bytes, model as never, tampered as never)).toThrow()
  })

  it('resolves the Strict namespace and alternate prefixes for break import and edit', () => {
    const strict = document('<w:p><w:r><w:t>Before</w:t></w:r><w:r><w:br w:type="page"/></w:r><w:r><w:t>After</w:t></w:r></w:p>', STRICT_NS)
    const strictModel = importWordFidelity(strict) as unknown as Model
    expect(inlineTypes(strictModel)).toEqual(['text', 'inlinePageBreak', 'text'])
    const strictEdit = clone(strictModel)
    firstParagraph(strictEdit).content![0].text = 'Changed'
    const strictOut = body(exportWordFidelity(strict, strictModel as never, strictEdit as never))
    expect(strictOut).toContain(STRICT_NS)
    expect(strictOut).toContain('<w:br w:type="page"/>')

    const alternate = document('<wx:p><wx:r><wx:t>Before</wx:t></wx:r><wx:r><wx:br wx:type="page"/></wx:r><wx:r><wx:t>After</wx:t></wx:r></wx:p>', NS, 'wx')
    const altModel = importWordFidelity(alternate) as unknown as Model
    expect(inlineTypes(altModel)).toEqual(['text', 'inlinePageBreak', 'text'])
    const altEdit = clone(altModel)
    firstParagraph(altEdit).content![0].text = 'Changed'
    const altOutBytes = exportWordFidelity(alternate, altModel as never, altEdit as never)
    const altOut = body(altOutBytes)
    expect(altOut).toContain('<wx:p')
    expect(altOut).toContain('<w:br w:type="page"/>')
    expect(inlineTypes(importWordFidelity(altOutBytes) as unknown as Model)).toEqual(['text', 'inlinePageBreak', 'text'])
  })
})

describe('native canonical DOCX export of inline page breaks', () => {
  it('renders a marked inline page break run into a new document', async () => {
    const model = { type: 'doc', content: [{ type: 'paragraph', content: [
      { type: 'text', text: 'Before' },
      { type: 'inlinePageBreak', marks: [{ type: 'bold' }] },
      { type: 'text', text: 'After' }
    ] }] }
    const zip = readZipParts(await exportCanonicalDocx(model))
    const xml = zip.find(part => part.name === 'word/document.xml')!.data.toString()
    expect(xml).toContain('<w:br w:type="page"/>')
    expect(xml.match(/<w:r>(?:(?!<\/w:r>).)*<w:b\/>(?:(?!<\/w:r>).)*<w:br w:type="page"\/>/)?.length).toBe(1)
    expect(xml).toContain('Before')
    expect(xml).toContain('After')
  })

  it('keeps hardBreak and legacy block pageBreak output unchanged', async () => {
    const model = { type: 'doc', content: [
      { type: 'paragraph', content: [{ type: 'text', text: 'A' }, { type: 'hardBreak' }, { type: 'text', text: 'B' }] },
      { type: 'pageBreak' }
    ] }
    const xml = readZipParts(await exportCanonicalDocx(model)).find(part => part.name === 'word/document.xml')!.data.toString()
    expect(xml).toContain('<w:br/>')
    expect(xml).toContain('<w:br w:type="page"/>')
  })

  it('refuses unsupported marks on the inline page break atom', async () => {
    const model = { type: 'doc', content: [{ type: 'paragraph', content: [
      { type: 'inlinePageBreak', marks: [{ type: 'link', attrs: { href: 'javascript:alert(1)' } }] }
    ] }] }
    await expect(exportCanonicalDocx(model)).rejects.toThrow('Unsafe canonical media/link URL')
  })
})
