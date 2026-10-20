import { describe, expect, it } from 'vitest'
import { importWordFidelity } from '../../src/main/word-fidelity'
import { writeZipParts, type OoxmlZipPart } from '../../src/main/ooxml-zip'
import { projectSourceNumberingLayout } from '../../src/main/ooxml/numbering-layout-projection'

const W = 'http://schemas.openxmlformats.org/wordprocessingml/2006/main'
const R = 'http://schemas.openxmlformats.org/officeDocument/2006/relationships'

const FOOTNOTES = `<w:footnotes xmlns:w="${W}">` +
  `<w:footnote w:type="separator" w:id="-1"><w:p><w:r><w:separator/></w:r></w:p></w:footnote>` +
  `<w:footnote w:type="continuationSeparator" w:id="0"><w:p><w:r><w:continuationSeparator/></w:r></w:p></w:footnote>` +
  `<w:footnote w:id="1"><w:p><w:r><w:t>First note</w:t></w:r></w:p></w:footnote>` +
  `<w:footnote w:id="2"><w:p><w:r><w:t>Second note</w:t></w:r></w:p></w:footnote>` +
  `</w:footnotes>`

/** Body carrying a plain footnote reference and one custom-mark reference. */
function source(options: { mark?: string | null; markRun?: boolean; tail?: string } = {}): OoxmlZipPart[] {
  const mark = options.mark === undefined ? '†' : options.mark
  const custom = mark === null ? `<w:r><w:footnoteReference w:id="2" w:customMarkFollows="1"/></w:r>` :
    `<w:r><w:footnoteReference w:id="2" w:customMarkFollows="1"/></w:r>` +
    (options.markRun === false ? '' : `<w:r><w:t>${mark}</w:t></w:r>`) +
    (options.tail ? `<w:r><w:t>${options.tail}</w:t></w:r>` : '')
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
      `<Relationship Id="notes" Type="${R}/footnotes" Target="footnotes.xml"/></Relationships>`,
    'word/styles.xml': `<w:styles xmlns:w="${W}"><w:style w:type="paragraph" w:styleId="Heading1"><w:name w:val="heading 1"/></w:style></w:styles>`,
    'word/footnotes.xml': FOOTNOTES,
    'word/document.xml': `<w:document xmlns:w="${W}"><w:body>` +
      `<w:p><w:pPr><w:pStyle w:val="Heading1"/></w:pPr><w:r><w:t>Title</w:t></w:r>` +
      `<w:r><w:footnoteReference w:id="1"/></w:r></w:p>` +
      `<w:p><w:r><w:t>Marked</w:t></w:r>${custom}</w:p>` +
      `<w:sectPr><w:pgSz w:w="12240" w:h="15840"/><w:pgMar w:top="1440" w:bottom="1440" w:left="1440" w:right="1440" w:header="720" w:footer="720"/></w:sectPr>` +
      `</w:body></w:document>`
  }
  return Object.entries(values).map(([name, xml]) => ({ name, data: Buffer.from(xml) }))
}

describe('custom note marks', () => {
  /** Visible text of an HTML fragment: tags and their attributes are stripped. */
  const textOnly = (html: string): string => html.replace(/<[^>]*>/g, '')
  const markCount = (html: string): number => (textOnly(html).match(/†/g) ?? []).length

  it('captures the verbatim bounded mark and stamps it without changing canonical JSON', () => {
    const parts = source(), model = importWordFidelity(writeZipParts(parts)), before = JSON.stringify(model)
    const projection = projectSourceNumberingLayout(parts, model)
    expect(projection.noteCustomMarks).toEqual([{ anchorId: 'lexicon-note-reference-2', mark: '†' }])
    expect(projection.html).toContain('data-ooxml-note-custom-mark="†"')
    // The plain reference still carries a measured identity and section.
    expect(projection.html).toContain('data-word-measured-id="lexicon-note-reference-1"')
    expect(JSON.stringify(model)).toBe(before)
  })

  it('owns the mark display on the reference and consumes the literal source run exactly once', () => {
    const parts = source(), model = importWordFidelity(writeZipParts(parts)), before = JSON.stringify(model)
    const projection = projectSourceNumberingLayout(parts, model)
    // Exactly one display owner for the mark...
    expect((projection.html.match(/data-ooxml-note-custom-mark="†"/g) ?? []).length).toBe(1)
    // ...and the literal mark run no longer contributes flow text, so the mark
    // can never be rendered twice by the measured print pipeline.
    expect(markCount(projection.html)).toBe(0)
    // The canonical model keeps the source mark text: nothing is dropped.
    expect(before).toContain('†')
    expect(JSON.stringify(model)).toBe(before)
  })

  it('keeps the text that follows the literal mark run', () => {
    const parts = source({ tail: ' tail' }), model = importWordFidelity(writeZipParts(parts))
    const projection = projectSourceNumberingLayout(parts, model)
    expect(markCount(projection.html)).toBe(0)
    expect(textOnly(projection.html)).toContain('Marked tail')
  })

  it('refuses a moved, replaced or missing source mark instead of duplicating or dropping it', () => {
    const parts = source(), model = importWordFidelity(writeZipParts(parts))
    for (const replacement of [null, 'x']) {
      const changed = structuredClone(model) as any
      const paragraph = changed.content.find((node: any) => node.type === 'paragraph' &&
        node.content?.some((child: any) => child.type === 'text' && child.text === '†'))
      const index = paragraph.content.findIndex((child: any) => child.type === 'text' && child.text === '†')
      expect(index).toBeGreaterThan(-1)
      if (replacement === null) paragraph.content.splice(index, 1)
      else paragraph.content[index].text = replacement
      expect(() => projectSourceNumberingLayout(parts, changed)).toThrow(/Custom note mark/)
    }
  })

  it('refuses a custom mark without a following plain mark run', () => {
    const parts = source({ markRun: false }), model = importWordFidelity(writeZipParts(source({ markRun: false })))
    expect(() => projectSourceNumberingLayout(parts, model)).toThrow(/Custom note marks/)
  })

  it('refuses an unbounded or empty literal mark instead of normalizing it', () => {
    for (const mark of ['x'.repeat(33), '']) {
      const parts = source({ mark }), model = importWordFidelity(writeZipParts(source({ mark })))
      expect(() => projectSourceNumberingLayout(parts, model)).toThrow(/bounded literal mark/)
    }
  })
})
