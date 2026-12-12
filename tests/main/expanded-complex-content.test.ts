/**
 * Expanded complex-content track: authored (source-free) table rendering,
 * captured note table structure edits (opt-in) and native canonical export
 * for vertical merges and table-bearing note bodies.
 */
import { describe, expect, it } from 'vitest'
import { renderAuthoredTable, renderAuthoredNoteBody } from '../../src/main/ooxml/expanded-complex-content'
import { importComplexTable, compileComplexTable, type ComplexTableAdapters, type ModelNode }
  from '../../src/main/ooxml/complex-tables'
import { importRichNotes, compileRichNotes, type RichNoteTableAdapters } from '../../src/main/ooxml/advanced-notes'
import type { NoteAdapters, NotesPackageContext } from '../../src/main/ooxml/notes'
import type { WordNotes } from '../../src/shared/ooxml-complex-content'
import { exportCanonicalDocx } from '../../src/main/ooxml/canonical-export'
import { canonicalModelJSON } from '../../src/main/canonical-model'
import { children, escapeXml, name, parseXml, type XmlNode } from '../../src/main/ooxml/xml'
const AdmZip = require('adm-zip')

const W = 'http://schemas.openxmlformats.org/wordprocessingml/2006/main'
const RELS = 'http://schemas.openxmlformats.org/officeDocument/2006/relationships'
const PKG_RELS = 'http://schemas.openxmlformats.org/package/2006/relationships'

const paragraph = (value: string): ModelNode =>
  ({ type: 'paragraph', attrs: { blockId: 'p-' + value }, content: [{ type: 'text', text: value }] })
const cell = (value: string, attrs: Record<string, unknown> = {}): ModelNode =>
  ({ type: 'tableCell', attrs: { blockId: 'c-' + value, ...attrs }, content: [paragraph(value)] })

/** Two columns, a vertical merge in column 0 and a shaded wrapped cell. */
const authoredTable = (): ModelNode => ({
  type: 'table',
  attrs: { wordTableLayout: { version: 1, columns: [2160, 2160], width: 4320, alignment: 'center', layout: 'fixed' } },
  content: [
    { type: 'tableRow', attrs: { blockId: 'r0', wordRepeatHeader: true,
      wordRowProperties: { version: 1, cantSplit: true, height: { twips: 300, rule: 'atLeast' } } },
      content: [cell('Merged', { rowspan: 2 }),
        cell('Right', { wordCellProperties: { version: 1, shading: '#eeeeee', verticalAlign: 'center', noWrap: true } })] },
    { type: 'tableRow', attrs: { blockId: 'r1' }, content: [cell('Lower')] }
  ]
})

const authoredCtx = (depth?: number) => ({ wordNamespace: W,
  renderParagraph: (node: ModelNode) => `<w:p><w:r><w:t xml:space="preserve">${escapeXml(
    (node.content || []).map(child => child.text || '').join(''))}</w:t></w:r></w:p>`, depth })

describe('authored (source-free) table rendering', () => {
  it('renders grid, merges, layout, alignment and row/cell properties', () => {
    const xml = renderAuthoredTable(authoredTable(), authoredCtx())
    expect(xml).toContain('<w:tblPr><w:tblW w:w="4320" w:type="dxa"/><w:jc w:val="center"/><w:tblLayout w:type="fixed"/></w:tblPr>')
    expect(xml).toContain('<w:tblGrid><w:gridCol w:w="2160"/><w:gridCol w:w="2160"/></w:tblGrid>')
    expect(xml).toContain('<w:trPr><w:cantSplit/><w:trHeight w:val="300" w:hRule="atLeast"/><w:tblHeader/></w:trPr>')
    expect(xml).toContain('<w:vMerge w:val="restart"/>')
    expect(xml).toContain('<w:tcPr><w:tcW w:w="2160" w:type="dxa"/><w:vMerge/></w:tcPr>')
    expect(xml).toContain('<w:shd w:val="clear" w:color="auto" w:fill="eeeeee"/>')
    expect(xml).toContain('<w:noWrap/>')
    expect(xml).toContain('<w:vAlign w:val="center"/>')
    expect(xml).toContain('>Merged<')
    expect(xml).toContain('>Lower<')
  })

  it('refuses out-of-subset content and unresolvable geometry', () => {
    const withImage = authoredTable()
    withImage.content![0].content![1].content = [{ type: 'image', attrs: { src: 'data:image/png;base64,AAAA' } }]
    expect(() => renderAuthoredTable(withImage, authoredCtx())).toThrow(/Unsupported authored Word table cell content/)
    const badGeometry = authoredTable()
    badGeometry.content![0].content![0].attrs = { ...badGeometry.content![0].content![0].attrs, rowspan: 0 }
    expect(() => renderAuthoredTable(badGeometry, authoredCtx())).toThrow(/inconsistent/)
    const gridMismatch = authoredTable()
    gridMismatch.content![1].content = [cell('a'), cell('b')]
    expect(() => renderAuthoredTable(gridMismatch, authoredCtx())).toThrow(/inconsistent|declared grid/)
    expect(() => renderAuthoredTable({ type: 'table', attrs: { blockId: 't' }, content: [] }, authoredCtx()))
      .toThrow(/row budget/)
    expect(() => renderAuthoredTable(authoredTable(), authoredCtx(5))).toThrow(/nesting budget/)
  })

  it('renders a note body with the reference mark in the first paragraph', () => {
    const xml = renderAuthoredNoteBody('footnote', [paragraph('Lead'), authoredTable()], authoredCtx())
    expect(xml.startsWith('<w:p>')).toBe(true)
    expect(xml.indexOf('<w:footnoteRef/>')).toBeLessThan(xml.indexOf('<w:tbl>'))
    expect(xml).toContain('<w:rStyle w:val="FootnoteReference"/>')
    expect(xml.indexOf('>Lead<')).toBeLessThan(xml.indexOf('<w:tbl>'))
    const endnote = renderAuthoredNoteBody('endnote', [paragraph('Lead')], authoredCtx())
    expect(endnote).toContain('<w:endnoteRef/>')
    expect(endnote).toContain('<w:rStyle w:val="EndnoteReference"/>')
    expect(() => renderAuthoredNoteBody('footnote', [], authoredCtx())).toThrow(/require a body/)
    expect(() => renderAuthoredNoteBody('footnote', [authoredTable()], authoredCtx())).toThrow(/at least one paragraph/)
    expect(() => renderAuthoredNoteBody('footnote', [authoredTable(), paragraph('Lead')], authoredCtx()))
      .toThrow(/must begin with a paragraph/)
  })
})

const textOf = (node: XmlNode): string => node.type === 'text' ? node.data : children(node).map(textOf).join('')
const blockOf = (xml: string): XmlNode => {
  const document = parseXml(`<w:document xmlns:w="${W}"><w:body>${xml}</w:body></w:document>`)
    .children.find(node => name(node) === 'w:document')!
  const body = children(document).find(node => name(node) === 'w:body')!
  return children(body).filter(node => !(node.type === 'text' && !node.data.trim()))[0]
}

const testAdapters: ComplexTableAdapters = {
  editableParagraph(block) {
    return children(block).filter(node => !(node.type === 'text' && !node.data.trim())).every(node =>
      name(node) === 'w:pPr' || (name(node) === 'w:r' && children(node)
        .filter(child => !(child.type === 'text' && !child.data.trim()))
        .every(child => ['w:rPr', 'w:t'].includes(name(child)))))
  },
  importInline(block) {
    return children(block).filter(node => name(node) === 'w:r').flatMap(run =>
      children(run).filter(node => name(node) === 'w:t').map(node => ({ type: 'text', text: textOf(node) })))
      .filter(node => !!node.text)
  },
  paragraphAttributes() { return {} },
  renderParagraph(node) {
    return `<w:p>${(node.content || []).map(child =>
      `<w:r><w:t xml:space="preserve">${escapeXml(child.text || '')}</w:t></w:r>`).join('')}</w:p>`
  }
}

describe('captured complex tables with extended properties', () => {
  const TABLE = '<w:tbl><w:tblPr><w:tblW w:w="4320" w:type="dxa"/><w:jc w:val="center"/>' +
    '<w:tblLayout w:type="fixed"/></w:tblPr><w:tblGrid><w:gridCol w:w="2160"/><w:gridCol w:w="2160"/></w:tblGrid>' +
    '<w:tr><w:trPr><w:cantSplit/><w:trHeight w:val="300" w:hRule="atLeast"/></w:trPr>' +
    '<w:tc><w:tcPr><w:vMerge w:val="restart"/><w:shd w:fill="EEEEEE"/></w:tcPr><w:p><w:r><w:t>Merged</w:t></w:r></w:p></w:tc>' +
    '<w:tc><w:tcPr><w:vAlign w:val="center"/><w:noWrap/></w:tcPr><w:p><w:r><w:t>Right</w:t></w:r></w:p></w:tc></w:tr>' +
    '<w:tr><w:tc><w:tcPr><w:vMerge/></w:tcPr><w:p/></w:tc>' +
    '<w:tc><w:p><w:r><w:t>Lower</w:t></w:r></w:p></w:tc></w:tr></w:tbl>'
  const sourceXml = `<w:document xmlns:w="${W}"><w:body>${TABLE}</w:body></w:document>`
  it.each([
    '<w:shd w:fill="EEEEEE" w:themeFill="accent1"/>',
    '<w:shd w:fill="EEEEEE" w:val="solid"/>',
    '<w:shd w:fill="EEEEEE"><w:unmodeled/></w:shd>'
  ])('preserves unmodeled shading metadata untouched and refuses destructive edits: %s', shading => {
    const table = TABLE.replace('<w:shd w:fill="EEEEEE"/>', shading)
    const block = blockOf(table)
    const model = importComplexTable(block, 0, testAdapters, { extendedProperties: true })!
    const ctx = { xml: `<w:document xmlns:w="${W}"><w:body>${table}</w:body></w:document>`, wordNamespace: W }
    expect(compileComplexTable(structuredClone(model), model, block, ctx, testAdapters,
      { extendedProperties: true })).toBe(table)
    const edited = structuredClone(model)
    edited.content![0].content![0].attrs!.wordCellProperties = { version: 1, shading: '#123456' }
    expect(() => compileComplexTable(edited, model, block, ctx, testAdapters,
      { extendedProperties: true })).toThrow(/Unsupported captured Word table property metadata/)
  })

  it('captures row/cell/alignment properties only when enabled', () => {
    const block = blockOf(TABLE)
    expect(importComplexTable(block, 0, testAdapters)!.attrs?.wordTableLayout)
      .toEqual({ version: 1, columns: [2160, 2160], width: 4320, layout: 'fixed' })
    const model = importComplexTable(block, 0, testAdapters, { extendedProperties: true })!
    expect(model.attrs?.wordTableLayout).toEqual({ version: 1, columns: [2160, 2160], width: 4320,
      alignment: 'center', layout: 'fixed' })
    expect(model.content![0].attrs?.wordRowProperties).toEqual({ version: 1, cantSplit: true,
      height: { twips: 300, rule: 'atLeast' } })
    expect(model.content![0].content![0].attrs?.wordCellProperties).toEqual({ version: 1, shading: '#eeeeee' })
    expect(model.content![0].content![1].attrs?.wordCellProperties).toEqual({ version: 1, noWrap: true,
      verticalAlign: 'center' })
  })

  it('compiles a no-op edit byte-identically and edited properties back into place', () => {
    const block = blockOf(TABLE)
    const model = importComplexTable(block, 0, testAdapters, { extendedProperties: true })!
    const ctx = { xml: sourceXml, wordNamespace: W }
    expect(compileComplexTable(structuredClone(model), structuredClone(model), block, ctx, testAdapters,
      { extendedProperties: true })).toBe(TABLE)
    const edited = structuredClone(model)
    edited.attrs!.wordTableLayout = { version: 1, columns: [2160, 2160], alignment: 'right' }
    edited.content![0].attrs!.wordRowProperties = { version: 1, height: { twips: 500, rule: 'exact' } }
    edited.content![0].content![0].attrs!.wordCellProperties = { version: 1, shading: '#123456', verticalAlign: 'bottom' }
    const output = compileComplexTable(edited, model, block, ctx, testAdapters, { extendedProperties: true })
    expect(output).toContain('<w:jc w:val="right"/>')
    expect(output).toContain('<w:trHeight w:val="500" w:hRule="exact"/>')
    expect(output).not.toContain('<w:cantSplit/>')
    expect(output).toContain('<w:shd w:val="clear" w:color="auto" w:fill="123456"/>')
    expect(output).toContain('<w:vAlign w:val="bottom"/>')
    expect(output).not.toContain('<w:tblLayout') // dropped from the model, dropped from the output
    expect(output).toContain('<w:vMerge w:val="restart"/>') // captured merge retained
  })
})

describe('captured note table structure (opt-in)', () => {
  const tableAdapters: ComplexTableAdapters = testAdapters
  const richTables = (structural: boolean): RichNoteTableAdapters => ({
    importTable: (block, index) => importComplexTable(block, index, tableAdapters),
    compileTable: (node, previous, block, ctx) => compileComplexTable(node, previous, block, ctx, tableAdapters),
    ...(structural ? { structuralTables: true } : {})
  })
  const FOOTNOTES = '<w:footnotes xmlns:w="' + W + '">' +
    '<w:footnote w:type="separator" w:id="-1"><w:p><w:r><w:separator/></w:r></w:p></w:footnote>' +
    '<w:footnote w:id="1"><w:p><w:r><w:t>Lead</w:t></w:r></w:p>' +
    '<w:tbl><w:tblPr><w:tblW w:w="2160" w:type="dxa"/></w:tblPr><w:tblGrid><w:gridCol w:w="2160"/></w:tblGrid>' +
    '<w:tr><w:tc><w:p><w:r><w:t>Cell A</w:t></w:r></w:p></w:tc></w:tr></w:tbl></w:footnote>' +
    '</w:footnotes>'
  /** Fresh package; `compile` chains the published metadata like the parent does. */
  function harness(structural: boolean) {
    const documentXml = `<w:document xmlns:w="${W}"><w:body><w:p><w:r><w:footnoteReference w:id="1"/></w:r></w:p>` +
      '<w:sectPr/></w:body></w:document>'
    const parts = [
      { name: 'word/document.xml', data: Buffer.from(documentXml) },
      { name: 'word/_rels/document.xml.rels', data: Buffer.from(
        `<Relationships xmlns="${PKG_RELS}"><Relationship Id="rId5" Type="${RELS}/footnotes" Target="footnotes.xml"/></Relationships>`) },
      { name: '[Content_Types].xml', data: Buffer.from(
        '<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">' +
        '<Default Extension="xml" ContentType="application/xml"/></Types>') },
      { name: 'word/footnotes.xml', data: Buffer.from(FOOTNOTES) }
    ]
    const ctx: NotesPackageContext = { parts, relationshipsPart: 'word/_rels/document.xml.rels',
      wordNamespace: W, relationshipNamespace: RELS }
    const imported = importRichNotes(ctx, testAdapters, richTables(structural))!
    let metadata: WordNotes = imported.metadata
    let blocks = imported.blocks
    /** Publish `next`, optionally allocating binding metadata for new notes. */
    const compile = (next: ModelNode[], options: { enabled?: boolean; newNotes?: string[] } = {}) => {
      const nextMetadata = options.newNotes?.length
        ? { ...clone(metadata), footnotes: { ...clone(metadata.footnotes!),
            notes: [...metadata.footnotes!.notes, ...options.newNotes.map(id => ({ id }))] } }
        : metadata
      const result = compileRichNotes(metadata, nextMetadata, blocks, next,
        { footnote: new Set(['fn-word-footnote-1']), endnote: new Set<string>() }, ctx, testAdapters,
        richTables(options.enabled ?? structural))
      metadata = result.metadata as WordNotes
      blocks = next
      return result
    }
    return { imported, compile, body: () => blocks.find(block => block.type === 'wordNoteBody')!,
      xml: () => parts.find(part => part.name === 'word/footnotes.xml')!.data.toString('utf8') }
  }
  const clone = <T>(value: T): T => JSON.parse(JSON.stringify(value))
  const bodyOf = (blocks: ModelNode[]) => blocks.find(block => block.type === 'wordNoteBody')!
  /** `tableCell` text at row/cell index of an imported table block. */
  const cellText = (table: ModelNode, row: number, column: number): string | undefined =>
    table.content![row].content![column].content![0].content![0].text

  it('imports table-bearing note bodies as rich wordNoteBody blocks with table adapters', () => {
    const h = harness(true)
    const body = h.imported.blocks.find(block => block.type === 'wordNoteBody')!
    expect(body.attrs?.id).toBe('fn-word-footnote-1')
    expect(body.content!.map(block => block.type)).toEqual(['paragraph', 'table'])
    expect(cellText(body.content![1], 0, 0)).toBe('Cell A')
    expect(h.imported.metadata.footnotes!.notes[0].readOnly).toBeUndefined()
  })

  it('edits paragraphs in place without the structural opt-in', () => {
    const h = harness(false)
    const edited = clone(h.imported.blocks)
    bodyOf(edited).content![0].content = [{ type: 'text', text: 'Lead edited' }]
    h.compile(edited)
    expect(h.xml()).toContain('Lead edited')
    expect(h.xml()).toContain('<w:tbl>') // captured table bytes untouched
  })

  it('refuses table insertion/removal without the structural opt-in', () => {
    const h = harness(false)
    const previous = clone(h.imported.blocks)
    const removed = clone(previous)
    bodyOf(removed).content = bodyOf(removed).content!.filter(block => block.type !== 'table')
    expect(() => h.compile(removed)).toThrow(/require an adapter/)
    const grown = clone(previous)
    bodyOf(grown).content!.push(authoredTable())
    expect(() => h.compile(grown)).toThrow(/require an adapter/)
  })

  it('removes and inserts tables when opted in', () => {
    const h = harness(true)
    const removed = clone(h.imported.blocks)
    bodyOf(removed).content = bodyOf(removed).content!.filter(block => block.type !== 'table')
    h.compile(removed)
    expect(h.xml()).not.toContain('<w:tbl>')
    expect(h.xml()).toContain('Lead')
    // A fresh publication appends a brand-new authored table after the captured one.
    const appended = harness(true)
    const grown = clone(appended.imported.blocks)
    bodyOf(grown).content!.push({ ...authoredTable(), attrs: { blockId: 'authored-1',
      wordTableLayout: { version: 1, columns: [2160, 2160] } } })
    appended.compile(grown)
    const xml = appended.xml()
    expect(xml.match(/<w:tbl>/g)).toHaveLength(2)
    expect(xml).toContain('>Cell A<')
    expect(xml).toContain('>Merged<')
    expect(xml.indexOf('>Lead<')).toBeLessThan(xml.indexOf('<w:tbl>'))
    expect(xml.indexOf('>Cell A<')).toBeLessThan(xml.indexOf('>Merged<'))
    // A table may not be inserted before the note's first paragraph.
    const leading = harness(true)
    const before = clone(leading.imported.blocks)
    bodyOf(before).content!.unshift({ ...authoredTable(), attrs: { blockId: 'authored-2' } })
    expect(() => leading.compile(before)).toThrow(/must begin with a paragraph/)
  })

  it('refuses emptying a note of its paragraphs', () => {
    const h = harness(true)
    const previous = clone(h.imported.blocks)
    const emptied = clone(previous)
    const body = bodyOf(emptied)
    body.content = body.content!.filter(block => block.type === 'table')
    expect(() => h.compile(emptied)).toThrow(/at least one paragraph/)
  })

  it('renders brand-new table-bearing notes only when opted in', () => {
    const h = harness(true)
    const body: ModelNode = { type: 'wordNoteBody',
      attrs: { id: 'fn-word-footnote-9', number: 9, kind: 'footnote',
        wordNoteBody: { version: 1, id: 'fn-word-footnote-9', kind: 'footnote', parts: 2 } },
      content: [paragraph('Fresh'), authoredTable()] }
    const result = h.compile([...h.imported.blocks, body], { newNotes: ['fn-word-footnote-9'] })
    expect(result.allocated.get('fn-word-footnote-9')?.noteId).toBeGreaterThan(0)
    const xml = h.xml()
    expect(xml).toContain('Fresh')
    expect(xml).toContain('<w:footnoteRef/>')
    expect(xml).toContain('>Merged<')
    // Without the opt-in the new table body refuses.
    const plain = harness(false)
    expect(() => plain.compile([...plain.imported.blocks, clone(body)],
      { enabled: false, newNotes: ['fn-word-footnote-9'] })).toThrow(/table bodies require an adapter/)
  })
})

describe('canonical export: native complex content', () => {
  const modelOf = (content: unknown[]) => canonicalModelJSON({ type: 'doc', content }) as Record<string, unknown>
  const docxOf = async (model: Record<string, unknown>, options?: { nativeComplexContent?: boolean }) => {
    const zip = new AdmZip(await exportCanonicalDocx(model, options))
    return { zip, xml: zip.readAsText('word/document.xml'), footnotes: zip.readAsText('word/footnotes.xml') }
  }

  it('exports vertical merges as restart/continue cells', async () => {
    const model = modelOf([{ type: 'table', content: [
      { type: 'tableRow', content: [
        { type: 'tableCell', attrs: { rowspan: 2 }, content: [paragraph('Merged')] },
        { type: 'tableCell', content: [paragraph('Right')] }] },
      { type: 'tableRow', content: [
        { type: 'tableCell', content: [paragraph('Lower')] }] }
    ] }])
    const { xml } = await docxOf(model)
    expect(xml).toContain('<w:vMerge w:val="restart"/>')
    expect(xml).toMatch(/<w:vMerge w:val="(continue|"\/>)/)
    expect(xml).toContain('Merged')
    expect(xml).toContain('Lower')
  })

  it('preserves declared grids, continuation spans and supported cell properties', async () => {
    const model = modelOf([{ type: 'table', attrs: {
      wordTableLayout: { version: 1, columns: [1000, 2000, 3000] }
    }, content: [
      { type: 'tableRow', content: [
        { type: 'tableCell', attrs: { rowspan: 2, colspan: 2 }, content: [paragraph('Merged')] },
        { type: 'tableCell', attrs: { wordCellProperties: {
          version: 1, shading: '#eeeeee', noWrap: true, verticalAlign: 'center'
        } }, content: [paragraph('Right')] }] },
      { type: 'tableRow', content: [
        { type: 'tableCell', content: [paragraph('Lower')] }] },
      { type: 'tableRow', content: [
        { type: 'tableCell', content: [paragraph('One')] },
        { type: 'tableCell', content: [paragraph('Two')] },
        { type: 'tableCell', content: [paragraph('Three')] }] }
    ] }])
    const { xml } = await docxOf(model, { nativeComplexContent: true })
    expect(xml).toContain('<w:tblGrid><w:gridCol w:w="1000"/><w:gridCol w:w="2000"/><w:gridCol w:w="3000"/></w:tblGrid>')
    expect(xml.match(/<w:gridSpan w:val="2"\/>/g)).toHaveLength(2)
    expect(xml).toContain('<w:tcPr><w:tcW w:type="dxa" w:w="3000"/><w:gridSpan w:val="2"/><w:vMerge w:val="continue"/></w:tcPr>')
    expect(xml).toContain('<w:shd w:fill="eeeeee" w:val="clear"/><w:noWrap/><w:vAlign w:val="center"/>')
    expect(xml).toContain('<w:tcW w:type="dxa" w:w="1000"/>')
    expect(xml).toContain('<w:tcW w:type="dxa" w:w="2000"/>')
  })

  it('refuses rows that do not match their declared grid', async () => {
    const model = modelOf([{ type: 'table', attrs: {
      wordTableLayout: { version: 1, columns: [1000, 2000] }
    }, content: [{ type: 'tableRow', content: [
      { type: 'tableCell', content: [paragraph('TooShort')] }
    ] }] }])
    await expect(exportCanonicalDocx(model)).rejects.toThrow(/does not match the declared grid/)
  })

  it('exports tables inside newly authored note bodies only when opted in', async () => {
    const model = modelOf([
      { type: 'paragraph', content: [
        { type: 'text', text: 'Note' },
        { type: 'footnoteReference', attrs: { id: 'fn-word-footnote-1' } }] },
      { type: 'wordNoteBody', attrs: { id: 'fn-word-footnote-1' }, content: [paragraph('Lead'),
        { type: 'table', content: [{ type: 'tableRow', content: [
          { type: 'tableCell', content: [paragraph('Cell')] }] }] }] }
    ])
    await expect(exportCanonicalDocx(model)).rejects.toThrow(/tables inside new note bodies/)
    const { footnotes } = await docxOf(model, { nativeComplexContent: true })
    expect(footnotes).toContain('Lead')
    expect(footnotes).toContain('<w:tbl>')
    expect(footnotes).toContain('Cell')
    expect(footnotes).toContain('<w:footnoteRef/>')
  })

  it('still refuses captured note-body bindings in new documents', async () => {
    const model = modelOf([
      { type: 'paragraph', content: [
        { type: 'text', text: 'Note' },
        { type: 'footnoteReference', attrs: { id: 'fn-word-footnote-1' } }] },
      { type: 'wordNoteBody', attrs: { id: 'fn-word-footnote-1',
        wordNoteBody: { version: 1, id: 'fn-word-footnote-1', kind: 'footnote', parts: 1 } },
        content: [paragraph('Lead')] }
    ])
    await expect(exportCanonicalDocx(model, { nativeComplexContent: true }))
      .rejects.toThrow(/Source-bound Word bindings/)
  })

  it('round-trips newly integrated row/cell attributes through the canonical schema', () => {
    expect(canonicalModelJSON({ type: 'doc', content: [{ type: 'table', content: [
      { type: 'tableRow', attrs: { wordRowProperties: { version: 1, cantSplit: true } }, content: [
        { type: 'tableCell', attrs: { wordCellProperties: { version: 1, verticalAlign: 'center' } },
          content: [paragraph('Cell')] }] }
    ] }] })).toMatchObject({ content: [{ content: [{ attrs: { wordRowProperties: { cantSplit: true } },
      content: [{ attrs: { wordCellProperties: { verticalAlign: 'center' } } }] }] }] })
  })
})
