import { describe, expect, it } from 'vitest'
import { readZipParts, writeZipParts } from '../../src/main/ooxml-zip'
import { importWordFidelity, exportWordFidelity } from '../../src/main/word-fidelity'
import { canonicalModelHTML } from '../../src/main/canonical-model'
const document = (body: string, extra: Array<{ name: string; data: Buffer }> = []) => writeZipParts([
  { name: 'word/document.xml', data: Buffer.from(`<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:body>${body}<w:sectPr><w:pgSz w:w="12240"/></w:sectPr></w:body></w:document>`) },
  ...extra
])
const body = (bytes: Buffer) => readZipParts(bytes).find(part => part.name === 'word/document.xml')!.data.toString()
const change = (model: Record<string, unknown>, text: string) => {
  const result = structuredClone(model) as any
  const original = result.content[0].content
  if (original.length === 1) result.content[0].content = [{ ...original[0], text }]
  else if (text.startsWith('Before') && text.endsWith(' end')) {
    result.content[0].content = [{ ...original[0], text: text.slice(0, -4) }, { ...original[1], text: ' end' }]
  } else result.content[0].content = [{ type: 'text', text }]
  return result
}
describe('source-bound lossless Word body editing', () => {
  it('returns the exact original archive for unchanged models, including opaque objects', () => {
    const bytes = document('<w:p><w:r><w:t>Before</w:t></w:r></w:p><w:tbl><w:tr/></w:tbl><w:p><w:commentRangeStart w:id="3"/></w:p>')
    const model = importWordFidelity(bytes)
    expect(canonicalModelHTML(model)).toContain('data-word-preserved')
    expect(exportWordFidelity(bytes, model, model)).toEqual(bytes)
  })
  it('edits text without rebuilding run formatting, sections or package parts', () => {
    const bytes = document('<w:p><w:pPr><w:spacing w:after="240"/></w:pPr><w:r><w:rPr><w:b/><w:sz w:val="26"/></w:rPr><w:t>Before</w:t></w:r></w:p><w:p><w:fldSimple w:instr="PAGE"/></w:p>', [
      { name: 'word/header1.xml', data: Buffer.from('header bytes') },
      { name: 'word/comments.xml', data: Buffer.from('comment bytes') }
    ])
    const baseline = importWordFidelity(bytes)
    const output = exportWordFidelity(bytes, baseline, change(baseline, 'After & <escaped>'))
    expect(body(output)).toContain('<w:rPr><w:b/><w:sz w:val="26"/></w:rPr>')
    expect(body(output)).toContain('After &amp; &lt;escaped&gt;')
    expect(body(output)).toContain('<w:p><w:fldSimple w:instr="PAGE"/></w:p>')
    for (const part of readZipParts(bytes).filter(part => part.name !== 'word/document.xml')) {
      expect(readZipParts(output).find(item => item.name === part.name)!.data).toEqual(part.data)
    }
    expect(body(output)).toContain('<w:sectPr><w:pgSz w:w="12240"/></w:sectPr>')
  })
  it('authors combined text/format replacements but refuses preserved object deletion and mutation', () => {
    const bytes = document('<w:p><w:r><w:rPr><w:b/></w:rPr><w:t>Before</w:t></w:r><w:r><w:t> end</w:t></w:r></w:p><w:tbl/>')
    const model = importWordFidelity(bytes)
    expect(body(exportWordFidelity(bytes, model, change(model, 'replacement')))).toContain('replacement')
    const deleted = structuredClone(model) as any
    deleted.content.pop()
    expect(() => exportWordFidelity(bytes, model, deleted)).toThrow('structure')
    const changed = structuredClone(model) as any
    changed.content[1].attrs.label = 'changed'
    expect(() => exportWordFidelity(bytes, model, changed)).toThrow('properties')
  })
  it('preserves signed archives unchanged but refuses signed body edits', () => {
    const bytes = document('<w:p><w:r><w:t>Before</w:t></w:r></w:p>', [{ name: '_xmlsignatures/sig1.xml', data: Buffer.from('signature') }])
    const model = importWordFidelity(bytes)
    expect(exportWordFidelity(bytes, model, model)).toEqual(bytes)
    expect(() => exportWordFidelity(bytes, model, change(model, 'After'))).toThrow('Signed')
  })
  it('preserves complex Word features unchanged while editing a separate safe paragraph', () => {
    const complex = [
      '<w:p><w:bookmarkStart w:id="1" w:name="anchor"/><w:r><w:t>Bookmarked</w:t></w:r><w:bookmarkEnd w:id="1"/></w:p>',
      '<w:p><w:ins w:author="Author"><w:r><w:t>Revision</w:t></w:r></w:ins></w:p>',
      '<w:sdt><w:sdtContent><w:p><w:r><w:t>Control</w:t></w:r></w:p></w:sdtContent></w:sdt>',
      '<w:p><w:r><w:drawing/></w:r><w:r><w:footnoteReference w:id="4"/></w:r></w:p>',
      '<w:p><w:pPr><w:sectPr><w:type w:val="nextPage"/></w:sectPr></w:pPr></w:p>'
    ].join('')
    const bytes = document('<w:p><w:r><w:t>Before</w:t></w:r></w:p>' + complex)
    const model = importWordFidelity(bytes)
    const output = exportWordFidelity(bytes, model, change(model, 'After'))
    expect(body(output)).toContain(complex)
  })
  it('handles insertion at a formatting boundary and refuses control characters', () => {
    const bytes = document('<w:p><w:r><w:rPr><w:b/></w:rPr><w:t>Before</w:t></w:r><w:r><w:t> end</w:t></w:r></w:p>')
    const model = importWordFidelity(bytes)
    expect(body(exportWordFidelity(bytes, model, change(model, 'Before! end')))).toContain('Before!')
    expect(() => exportWordFidelity(bytes, model, change(model, 'Before\tend'))).toThrow('controls')
  })
  it('imports explicit run marks and authors whole-run changes without losing unrelated properties', () => {
    const bytes = document('<w:p><w:r><w:rPr w:rsidRPr="00AB"><w:b/><w:u w:val="double"/><w:sz w:val="26"/></w:rPr><w:t>Before</w:t></w:r></w:p>')
    const baseline = importWordFidelity(bytes)
    expect(canonicalModelHTML(baseline)).toContain('<strong>')
    const next = structuredClone(baseline) as any
    next.content[0].content[0].marks.push({ type: 'italic' })
    const output = exportWordFidelity(bytes, baseline, next)
    expect(body(output)).toContain('<w:u w:val="double"/>')
    expect(body(output)).toContain('w:rsidRPr="00AB"')
    expect(body(output)).toContain('<w:sz w:val="26"/>')
    expect(body(output)).toContain('<w:i w:val="1"/>')
    expect(canonicalModelHTML(importWordFidelity(output))).toContain('<em>')
    const partial = structuredClone(baseline) as any
    const run = partial.content[0].content[0]
    partial.content[0].content = [{ ...run, text: 'Befo' }, { ...run, text: 're', marks: [{ type: 'bold' }] }]
    const split = exportWordFidelity(bytes, baseline, partial)
    expect(body(split)).toContain('<w:u w:val="none"/>')
    expect(canonicalModelHTML(importWordFidelity(split))).toContain('Befo')
    const removed = structuredClone(baseline) as any
    removed.content[0].content[0].marks = [{ type: 'underline' }]
    expect(body(exportWordFidelity(bytes, baseline, removed))).toContain('<w:b w:val="0"/>')
  })
})
