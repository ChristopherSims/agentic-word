import { describe, expect, it } from 'vitest'
import { exportDocx } from '../../src/main/docx-export'
const AdmZip = require('adm-zip')

describe('structured DOCX export', () => {
  it('preserves nested marks, whitespace, links, tables, numbering, color, breaks and notes', async () => {
    const html = `<p style="text-align: center">before <strong>bold <em>both</em></strong> after <a href="https://example.com">link</a><span style="color: #ff0000; font-size: 16pt">red</span><mark data-color="#ffff00">highlight</mark></p>
      <table><tbody><tr><th><p>Header</p></th><td colspan="2"><p>Cell</p></td></tr></tbody></table>
      <ol><li><p>First</p><ul><li><p>Nested</p></li></ul></li></ol>
      <div data-page-break="true"></div><p>Note<footnote-reference id="fn1" number="1" content="Stored body"></footnote-reference></p>`
    const zip = new AdmZip(await exportDocx(html))
    const xml = zip.readAsText('word/document.xml')
    expect(xml).toContain('<w:tbl>')
    expect(xml).toContain('<w:gridSpan w:val="2"')
    expect(xml).toContain('before ')
    expect(xml).toContain(' after ')
    expect(xml).toMatch(/<w:rPr><w:b\/>[^<]*(?:<w:bCs\/>)?<w:i\/>[\s\S]*?<\/w:rPr><w:t[^>]*>both<\/w:t>/)
    expect(xml).toContain('w:color w:val="ff0000"')
    expect(xml).toContain('w:fill="ffff00"')
    expect(xml).toContain('w:type="page"')
    expect(xml).toContain('w:footnoteReference')
    expect(zip.readAsText('word/footnotes.xml')).toContain('Stored body')
    expect(zip.readAsText('word/_rels/document.xml.rels')).toContain('https://example.com')
    expect(zip.readAsText('word/numbering.xml')).toContain('decimal')
  })
  it('embeds image bytes instead of discarding them', async () => {
    const png = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVQIHWP4z8DwHwAFgAI/ScLbtAAAAABJRU5ErkJggg=='
    const zip = new AdmZip(await exportDocx(`<p><img src="data:image/png;base64,${png}"></p>`))
    expect(zip.getEntries().some((entry: { entryName: string }) => entry.entryName.startsWith('word/media/') && entry.entryName.endsWith('.png'))).toBe(true)
    expect(zip.readAsText('word/document.xml')).toContain('w:drawing')
  })
  it('refuses unsupported comments and remote image downloads', async () => {
    await expect(exportDocx('<p><span data-comment-id="c">Comment</span></p>')).rejects.toThrow('comment')
    await expect(exportDocx('<p><img src="file:///private.png"></p>')).rejects.toThrow('embedded')
  })
})
