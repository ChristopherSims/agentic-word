import { describe, expect, it } from 'vitest'
import { importWordFidelity } from '../../src/main/word-fidelity'
import { writeZipParts, type OoxmlZipPart } from '../../src/main/ooxml-zip'
import { projectSourceNumberingLayout } from '../../src/main/ooxml/numbering-layout-projection'
import { canonicalModelHTML, canonicalModelJSON } from '../../src/main/canonical-model'
import { splitWordScriptRuns, isRtlScript, isComplexScript } from '../../src/main/ooxml/script-font-selection'
import { resolveThemeFont, type OoxmlTheme } from '../../src/main/ooxml/theme'

const W = 'http://schemas.openxmlformats.org/wordprocessingml/2006/main'
const R = 'http://schemas.openxmlformats.org/officeDocument/2006/relationships'

/**
 * Captured note story with the leading body-mark run Word always writes.
 */
const footnotes = (body: string): string => `<w:footnotes xmlns:w="${W}">` +
  `<w:footnote w:type="separator" w:id="-1"><w:p><w:r><w:separator/></w:r></w:p></w:footnote>` +
  `<w:footnote w:id="1"><w:p>` +
  `<w:r><w:rPr><w:rStyle w:val="FootnoteReference"/></w:rPr><w:footnoteRef/></w:r>` +
  `<w:r><w:t>${body}</w:t></w:r></w:p></w:footnote></w:footnotes>`

/** Supplemental (script-specific) theme font on the complex-script slot. */
const THEME = '<a:theme xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main"><a:themeElements>' +
  '<a:fontScheme name="Fonts">' +
  '<a:majorFont><a:latin typeface="LatinTheme"/><a:ea typeface=""/><a:cs typeface=""/><a:font script="Arab" typeface="ArabicTheme"/></a:majorFont>' +
  '<a:minorFont><a:latin typeface="LatinTheme"/><a:ea typeface=""/><a:cs typeface=""/></a:minorFont>' +
  '</a:fontScheme></a:themeElements></a:theme>'

function source(body: string): OoxmlZipPart[] {
  const values = {
    '[Content_Types].xml': '<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">' +
      '<Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>' +
      '<Default Extension="xml" ContentType="application/xml"/>' +
      '<Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/>' +
      '<Override PartName="/word/footnotes.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.footnotes+xml"/>' +
      '</Types>',
    '_rels/.rels': `<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="main" Type="${R}/officeDocument" Target="word/document.xml"/></Relationships>`,
    'word/_rels/document.xml.rels': `<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">` +
      `<Relationship Id="s" Type="${R}/styles" Target="styles.xml"/>` +
      `<Relationship Id="notes" Type="${R}/footnotes" Target="footnotes.xml"/>` +
      `<Relationship Id="theme" Type="${R}/theme" Target="theme/theme1.xml"/></Relationships>`,
    'word/styles.xml': `<w:styles xmlns:w="${W}"><w:docDefaults><w:rPrDefault><w:rPr>` +
      `<w:rFonts w:asciiTheme="majorAscii" w:hAnsiTheme="majorHAnsi" w:csTheme="majorBidi"/></w:rPr></w:rPrDefault></w:docDefaults>` +
      `<w:style w:type="paragraph" w:styleId="FootnoteText"><w:name w:val="footnote text"/></w:style>` +
      `<w:style w:type="character" w:styleId="FootnoteReference"><w:name w:val="footnote reference"/></w:style>` +
      `</w:styles>`,
    'word/theme/theme1.xml': THEME,
    'word/footnotes.xml': footnotes(body),
    'word/document.xml': `<w:document xmlns:w="${W}"><w:body>` +
      `<w:p><w:r><w:t>Body</w:t></w:r><w:r><w:footnoteReference w:id="1"/></w:r></w:p>` +
      `<w:sectPr><w:pgSz w:w="12240" w:h="15840"/><w:pgMar w:top="1440" w:bottom="1440" w:left="1440" w:right="1440" w:header="720" w:footer="720"/></w:sectPr>` +
      `</w:body></w:document>`
  }
  return Object.entries(values).map(([name, xml]) => ({ name, data: Buffer.from(xml) }))
}

/** Note-body fragment of the projected HTML (note bodies are the last blocks). */
const noteHtml = (html: string): string => html.slice(html.indexOf('footnote-content'))
const textOnly = (html: string): string => html.replace(/<[^>]*>/g, '')

describe('source-owned note script fonts', () => {
  it('keeps styled note paragraphs typed and preserves their formatting projection', () => {
    const parts = source('Styled note')
    const notePart = parts.find(part => part.name === 'word/footnotes.xml')!
    notePart.data = Buffer.from(notePart.data.toString('utf8').replace(
      '<w:footnote w:id="1"><w:p>',
      '<w:footnote w:id="1"><w:p><w:pPr><w:pStyle w:val="FootnoteText"/><w:jc w:val="center"/><w:keepNext/></w:pPr>'
    ))
    const model = importWordFidelity(writeZipParts(parts)) as any
    expect(model.attrs.wordNotes?.footnotes?.notes).toHaveLength(1)
    const body = model.content.find((node: any) => node.type === 'footnoteContent')
    expect(body.attrs).toMatchObject({ wordStyleId: 'FootnoteText', textAlign: 'center', keepWithNext: true })
    expect(() => canonicalModelJSON(model)).not.toThrow()
    const html = canonicalModelHTML(model)
    expect(html).toContain('data-word-style="FootnoteText"')
    expect(html).toContain('text-align:center')
    expect(html).toContain('data-keep-with-next="true"')
  })
  it('projects a supplemental-font note body from its captured paragraph', () => {
    const parts = source('مرحبا'), model = importWordFidelity(writeZipParts(parts))
    const projection = projectSourceNumberingLayout(parts, model)
    const note = noteHtml(projection.html)
    // The captured Arabic run resolves to the script-specific theme typeface
    // instead of refusing the whole preview.
    expect(note).toContain('ArabicTheme')
    expect(note).toContain('مرحبا')
    // Exact text correspondence: the note body text is neither duplicated nor lost.
    expect((textOnly(projection.html).match(/مرحبا/g) ?? []).length).toBe(1)
  })

  it('leaves a note that stays on the base typeface untouched', () => {
    const parts = source('Αθήνα'), model = importWordFidelity(writeZipParts(parts))
    const projection = projectSourceNumberingLayout(parts, model)
    const note = noteHtml(projection.html)
    expect(note).toContain('Αθήνα')
    expect(note).not.toContain('<span')
  })

  it('refuses a note body that no longer matches the captured paragraph', () => {
    const parts = source('مرحبا'), model = importWordFidelity(writeZipParts(parts))
    const changed = structuredClone(model) as any
    const body = changed.content.find((node: any) => node.type === 'footnoteContent')
    body.content = [{ type: 'text', text: 'Edited' }]
    expect(() => projectSourceNumberingLayout(parts, changed)).toThrow(/correspondence/)
  })
})

describe('expanded script coverage and shaping', () => {
  it('classifies Cherokee, Canadian syllabics and the Indic/Southeast-Asian scripts', () => {
    expect(splitWordScriptRuns('ᏣᎳᎩ')[0].script).toBe('Cher')
    expect(splitWordScriptRuns('ᐃᓄᒃᑎᑐᑦ')[0].script).toBe('Cans')
    for (const [sample, script] of [
      ['नमस्ते', 'Deva'], ['বাংলা', 'Beng'], ['ਪੰਜਾਬੀ', 'Guru'], ['ગુજરાતી', 'Gujr'],
      ['தமிழ்', 'Taml'], ['తెలుగు', 'Telu'], ['ಕನ್ನಡ', 'Knda'], ['മലയാളം', 'Mlym'],
      ['සිංහල', 'Sinh'], ['ไทย', 'Thai'], ['ລາວ', 'Laoo'], ['བོད', 'Tibt'],
      ['မြန်မာ', 'Mymr'], ['ខ្មែរ', 'Khmr'], ['ქართული', 'Geor'], ['հայերեն', 'Armn'],
      ['አማርኛ', 'Ethi'], ['ܣܘܪܝܝܐ', 'Syrc'], ['ދިވެހި', 'Thaa'], ['Монгол', 'Cyrl'],
      ['Ελληνικά', 'Grek'], ['한국어', 'Hang'], ['עברית', 'Hebr'], ['العربية', 'Arab']
    ] as const) {
      expect(splitWordScriptRuns(sample)[0].script).toBe(script)
    }
    expect(isRtlScript('Arab')).toBe(true)
    expect(isRtlScript('Hebr')).toBe(true)
    expect(isRtlScript('Latn')).toBe(false)
    expect(isComplexScript('Deva')).toBe(true)
    expect(isComplexScript('Cher')).toBe(false)
  })
  it('resolves kana theme fonts through the Jpan/Hrkt script-tag alias, refusing ambiguity', () => {
    const theme = (supplemental: Record<string, string>): OoxmlTheme => ({
      partName: 'word/theme/theme1.xml', colors: {},
      fonts: { major: { latin: 'LatinTheme', supplemental } }
    })
    expect(resolveThemeFont(theme({ Hrkt: 'KanaTheme' }), 'majorAscii', 'Jpan')).toBe('KanaTheme')
    expect(resolveThemeFont(theme({ Jpan: 'KanaTheme' }), 'majorAscii', 'Hrkt')).toBe('KanaTheme')
    expect(resolveThemeFont(theme({ Hans: 'SimpTheme' }), 'majorAscii', 'Hans')).toBe('SimpTheme')
    expect(() => resolveThemeFont(theme({ Jpan: 'A', Hrkt: 'B' }), 'majorAscii', 'Jpan')).toThrow(/Ambiguous/)
  })
  it('projects a Devanagari note body with complex-script shaping pinned and no bidi override', () => {
    const parts = source('नमस्ते')
    const themePart = parts.find(part => part.name === 'word/theme/theme1.xml')!
    themePart.data = Buffer.from(themePart.data.toString('utf8').replace(
      '<a:font script="Arab" typeface="ArabicTheme"/>',
      '<a:font script="Arab" typeface="ArabicTheme"/><a:font script="Deva" typeface="DevanagariTheme"/>'
    ))
    const model = importWordFidelity(writeZipParts(parts))
    const projection = projectSourceNumberingLayout(parts, model)
    const note = noteHtml(projection.html)
    expect(note).toContain('DevanagariTheme')
    expect(note).toContain('font-feature-settings')
    expect(note).not.toContain('direction:rtl')
    // The Arabic story keeps its bidi isolation.
    const arabic = noteHtml(projectSourceNumberingLayout(source('مرحبا'), importWordFidelity(writeZipParts(source('مرحبا')))).html)
    expect(arabic).toContain('direction:rtl')
    expect(arabic).toContain('unicode-bidi:isolate')
  })
})

