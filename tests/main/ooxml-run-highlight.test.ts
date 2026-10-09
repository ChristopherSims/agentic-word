import { describe, expect, it } from 'vitest'
import { find, name, children, raw, parseXml, type XmlNode } from '../../src/main/ooxml/xml'
import { importRunHighlight, normalizedHighlight, highlightChanges, WORD_HIGHLIGHT_PALETTE } from '../../src/main/ooxml/run-highlight'
import type { RunMark } from '../../src/main/ooxml/run-format'
import { readZipParts, writeZipParts } from '../../src/main/ooxml-zip'

const word = 'http://schemas.openxmlformats.org/wordprocessingml/2006/main'
const strict = 'http://purl.oclc.org/ooxml/wordprocessingml/main'

function runFor(properties: string, namespace = word): { xml: string; run: XmlNode } {
  const xml = `<q:document xmlns:q="${namespace}" xmlns:x="urn:extension"><q:body><q:p><q:r><q:rPr>${properties}</q:rPr><q:t>AB</q:t></q:r></q:p></q:body></q:document>`
  const parsed = parseXml(xml)
  return { xml, run: find(parsed as unknown as XmlNode, 'w:r')[0] }
}
const mark = (color: unknown): RunMark[] => [{ type: 'highlight', attrs: { color } }]

/** Mirror the run renderer's retained-property filter for adapter verification. */
function applyHighlight(xml: string, run: XmlNode, marks: RunMark[]): string {
  const properties = children(run).find(child => name(child) === 'w:rPr')!
  const { tags, added } = highlightChanges(marks, run)
  const retained = children(properties).filter(child => !tags.includes(name(child)))
    .map(child => raw(xml, child)).join('')
  const opening = raw(xml, properties).match(/^<[^>]+>/)![0].replace(/\/>$/, '>')
  const close = 'name' in properties ? properties.name : 'w:rPr'
  return xml.slice(0, properties.startIndex!) + `${opening}${retained}${added}</${close}>` +
    xml.slice(properties.endIndex! + 1)
}
const color = (run: XmlNode) => normalizedHighlight(importRunHighlight(run)).color

describe('Word run highlight import', () => {
  it.each([word, strict])('imports palette highlights across namespace variants (%s)', namespace => {
    const { run } = runFor('<q:highlight q:val="darkYellow"/>', namespace)
    expect(importRunHighlight(run)).toEqual([{ type: 'highlight', attrs: { color: 'darkYellow' } }])
    expect(color(run)).toBe('darkYellow')
  })
  it('imports flat RGB shading as a hex highlight', () => {
    expect(color(runFor('<q:shd q:val="clear" q:color="auto" q:fill="1a2b3c"/>').run)).toBe('#1A2B3C')
    expect(color(runFor('<q:shd q:fill="ABCDEF"/>').run)).toBe('#ABCDEF')
  })
  it('prefers the palette highlight over shading when both are present', () => {
    expect(color(runFor('<q:shd q:val="clear" q:fill="FF0000"/><q:highlight q:val="yellow"/>').run)).toBe('yellow')
  })
  it('leaves none, pattern, theme and unknown-token highlighting unmodeled', () => {
    for (const properties of ['<q:highlight q:val="none"/>', '<q:shd q:val="pct50" q:fill="FF0000"/>',
      '<q:shd q:val="clear" q:themeFill="accent1" q:fill="FF0000"/>', '<q:highlight q:val="brand"/>',
      '<q:shd q:val="clear" q:fill="auto"/>']) {
      expect(importRunHighlight(runFor(properties).run)).toEqual([])
    }
  })
  it('normalizes three-digit hex and rejects malformed or unbounded colors', () => {
    expect(normalizedHighlight(mark('#abC'))).toEqual({ color: '#AABBCC' })
    expect(normalizedHighlight(mark('ff0000'))).toEqual({ color: '#FF0000' })
    expect(normalizedHighlight([])).toEqual({ color: null })
    for (const value of ['rgb(1,2,3)', 'yellowish', '#12345', 'x'.repeat(33), 'red\0', 42, { hex: '#fff' }, 'url(x)']) {
      expect(() => normalizedHighlight(mark(value))).toThrow(/Unsupported Word highlight color/)
    }
  })
  it('exposes every palette token with a 6-digit RGB mapping for the renderer', () => {
    for (const [token, rgb] of Object.entries(WORD_HIGHLIGHT_PALETTE)) {
      expect(rgb).toMatch(/^[0-9A-F]{6}$/)
      expect(normalizedHighlight(mark(token))).toEqual({ color: token })
    }
  })
})

describe('source-preserving Word highlight edits', () => {
  it('emits no tags and no output when the mark is unchanged, including runs without highlight', () => {
    for (const properties of ['', '<q:highlight q:val="yellow"/>', '<q:shd q:val="clear" q:fill="123456"/>']) {
      const { run } = runFor(properties)
      const result = highlightChanges(importRunHighlight(run), run)
      expect(result).toEqual({ tags: [], added: '' })
    }
    const { run } = runFor('')
    expect(highlightChanges([], run)).toEqual({ tags: [], added: '' })
  })
  it('writes palette tokens as w:highlight and hex colors as flat w:shd', () => {
    expect(highlightChanges(mark('yellow'), runFor('').run)).toEqual({
      tags: ['w:highlight', 'w:shd'], added: '<w:highlight w:val="yellow"/>' })
    expect(highlightChanges(mark('#abc'), runFor('').run)).toEqual({
      tags: ['w:highlight', 'w:shd'], added: '<w:shd w:val="clear" w:color="auto" w:fill="AABBCC"/>' })
  })
  it('retains extension attributes on edited elements and keeps unrelated properties intact', () => {
    const { xml, run } = runFor('<q:sz q:val="24"/><q:highlight q:val="yellow" x:retain="hl"/><q:shd q:val="clear" q:fill="FF0000"/>')
    const output = applyHighlight(xml, run, mark('green'))
    expect(output).toContain('x:retain="hl"')
    expect(output).toContain('<q:sz q:val="24"/>')
    expect(output).toContain('<w:highlight')
    expect(output).not.toContain('<q:shd')
    // Generated w: elements are bound by the caller's paragraph-level xmlns:w.
    expect(output).toContain('<w:highlight x:retain="hl" w:val="green"/>')
  })
  it('round-trips palette, hex and cleared highlights through real XML and ZIP bytes', () => {
    const fixture = writeZipParts([
      { name: 'word/document.xml', data: Buffer.from(
        `<w:document xmlns:w="${word}" xmlns:x="urn:extension"><w:body><w:p><w:r><w:rPr><w:sz w:val="24"/><w:highlight w:val="yellow" x:retain="yes"/></w:rPr><w:t>AB</w:t></w:r></w:p><w:sectPr/></w:body></w:document>`) },
      { name: 'word/untouched.bin', data: Buffer.from('Unrelated bytes') }
    ])
    const originalXml = readZipParts(fixture).find(part => part.name === 'word/document.xml')!.data.toString()
    const { run } = { run: find(parseXml(originalXml) as unknown as XmlNode, 'w:r')[0] }
    // Hex edit replaces the palette element; extension attributes refuse removal.
    expect(() => highlightChanges(mark('#112233'), run)).toThrow(/Removing extended/)
    // Palette-to-palette edits retain extensions and unrelated properties.
    const edited = applyHighlight(originalXml, run, mark('cyan'))
    const output = writeZipParts([
      { name: 'word/document.xml', data: Buffer.from(edited) },
      ...readZipParts(fixture).filter(part => part.name !== 'word/document.xml')
    ])
    expect(readZipParts(output).find(part => part.name === 'word/untouched.bin')!.data.toString()).toBe('Unrelated bytes')
    const reopened = readZipParts(output).find(part => part.name === 'word/document.xml')!.data.toString()
    expect(reopened).toContain('<w:sz w:val="24"/>')
    expect(reopened).toContain('x:retain="yes"')
    const rerun = find(parseXml(reopened) as unknown as XmlNode, 'w:r')[0]
    expect(color(rerun)).toBe('cyan')
    // Clearing still refuses while extension attributes would be discarded.
    expect(() => highlightChanges([], rerun)).toThrow(/Removing extended/)
    // A further palette edit keeps the retained attribute and unrelated bytes.
    const recolored = applyHighlight(reopened, rerun, mark('magenta'))
    expect(recolored).toContain('x:retain="yes"')
    expect(recolored).toContain('<w:sz w:val="24"/>')
    expect(color(find(parseXml(recolored) as unknown as XmlNode, 'w:r')[0])).toBe('magenta')
  })
  it('refuses duplicate, nonempty, namespace-conflicting, pattern, theme or unknown-token originals', () => {
    const cases: Array<[string, RegExp]> = [
      ['<q:highlight q:val="yellow"/><q:highlight q:val="red"/>', /Duplicate/],
      ['<q:shd q:val="clear" q:fill="111111"/><q:shd q:val="clear" q:fill="222222"/>', /Duplicate/],
      ['<q:highlight q:val="yellow"><x:opaque/></q:highlight>', /nonempty/],
      ['<q:highlight xmlns:w="urn:other" q:val="yellow" w:retain="yes"/>', /Conflicting/],
      ['<q:shd q:val="pct25" q:fill="FF0000"/>', /pattern shading/],
      ['<q:shd q:val="clear" q:themeFill="accent1"/>', /theme shading/],
      ['<q:highlight q:val="brand"/>', /palette token/]
    ]
    for (const [properties, error] of cases) {
      const { run } = runFor(properties)
      expect(() => highlightChanges(mark('red'), run)).toThrow(error)
      // Failing closed leaves the source interpretation untouched.
      expect(highlightChanges(importRunHighlight(run), run)).toEqual({ tags: [], added: '' })
    }
  })
  it('clears plain highlights and flat shading by removing the elements', () => {
    for (const properties of ['<q:highlight q:val="yellow"/>', '<q:shd q:val="clear" q:fill="112233"/>']) {
      const { xml, run } = runFor(properties)
      const result = highlightChanges([], run)
      expect(result).toEqual({ tags: ['w:highlight', 'w:shd'], added: '' })
      expect(applyHighlight(xml, run, [])).not.toMatch(/highlight|q:shd/)
    }
  })
  it('refuses to clear highlighting that carries extension attributes', () => {
    for (const properties of ['<q:highlight q:val="yellow" x:retain="1"/>', '<q:shd q:val="clear" q:fill="112233" x:retain="1"/>']) {
      const { run } = runFor(properties)
      expect(() => highlightChanges([], run)).toThrow(/Removing extended/)
    }
  })
  it('retains shading extension attributes when replacing a flat fill with hex', () => {
    const { run } = runFor('<q:shd q:val="clear" q:fill="112233" x:retain="shd"/>')
    const result = highlightChanges(mark('#445566'), run)
    expect(result.added).toBe('<w:shd x:retain="shd" w:val="clear" w:color="auto" w:fill="445566"/>')
  })
})
