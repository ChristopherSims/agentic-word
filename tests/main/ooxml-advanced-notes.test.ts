import { describe, expect, it } from 'vitest'
import { importRichNotes, compileRichNotes, type RichNoteTableAdapters } from '../../src/main/ooxml/advanced-notes'
import { compileNotes, type NoteAdapters, type NotesPackageContext } from '../../src/main/ooxml/notes'
import { importComplexTable, compileComplexTable, type ComplexTableAdapters, type ModelNode } from '../../src/main/ooxml/complex-tables'
import { isWordNotes, isWordNoteBodyRef } from '../../src/shared/ooxml-complex-content'
import { children, escapeXml, name, type XmlNode } from '../../src/main/ooxml/xml'
import { readZipParts, writeZipParts } from '../../src/main/ooxml-zip'
import { OoxmlPackage } from '../../src/main/ooxml/package-store'

const W = 'http://schemas.openxmlformats.org/wordprocessingml/2006/main'
const RELS = 'http://schemas.openxmlformats.org/officeDocument/2006/relationships'
const PKG_RELS = 'http://schemas.openxmlformats.org/package/2006/relationships'

const testAdapters: NoteAdapters = {
  editableParagraph(block) {
    const elements = children(block).filter(node => !(node.type === 'text' && !node.data.trim()))
    return elements.every(node => {
      if (name(node) === 'w:pPr') return true
      if (name(node) !== 'w:r') return false
      return children(node).filter(child => !(child.type === 'text' && !child.data.trim()))
        .every(child => name(child) === 'w:rPr' || name(child) === 'w:t')
    })
  },
  importInline(block) {
    return children(block).filter(node => name(node) === 'w:r').flatMap(run =>
      children(run).filter(node => name(node) === 'w:t').map(node => {
        const text = (n: XmlNode): string => n.type === 'text' ? n.data : children(n).map(text).join('')
        return { type: 'text', text: text(node) }
      })).filter(node => !!node.text)
  },
  paragraphAttributes() { return {} },
  renderParagraph(node) {
    const inline = (node.content || [])
      .map(child => `<w:r><w:t xml:space="preserve">${escapeXml(child.text || '')}</w:t></w:r>`).join('')
    return `<w:p>${inline}</w:p>`
  }
}

const SEPARATORS =
  '<w:footnote w:type="separator" w:id="-1"><w:p><w:r><w:separator/></w:r></w:p></w:footnote>' +
  '<w:footnote w:type="continuationSeparator" w:id="0"><w:p><w:r><w:continuationSeparator/></w:r></w:p></w:footnote>'

const RICH_FOOTNOTES = '<w:footnotes xmlns:w="' + W + '">' +
  '<w:footnotePr><w:pos w:val="pageEnd"/><w:numFmt w:val="decimal"/><w:numStart w:val="1"/></w:footnotePr>' +
  SEPARATORS +
  '<w:footnote w:id="1">' +
  '<w:p><w:r><w:t>First paragraph</w:t></w:r></w:p>' +
  '<w:p><w:r><w:t>Second paragraph</w:t></w:r></w:p>' +
  '</w:footnote>' +
  '<w:footnote w:id="2"><w:p><w:r><w:t>Complex</w:t></w:r></w:p>' +
  '<w:tbl><w:tblPr><w:tblW w:w="2160" w:type="dxa"/></w:tblPr><w:tblGrid><w:gridCol w:w="2160"/></w:tblGrid>' +
  '<w:tr><w:tc><w:p><w:r><w:t>Cell A</w:t></w:r></w:p></w:tc></w:tr></w:tbl></w:footnote>' +
  '<w:footnote w:id="3"><w:p><w:r><w:t>Plain</w:t></w:r></w:p></w:footnote>' +
  '</w:footnotes>'

interface Fixture {
  parts: Array<{ name: string; data: Buffer }>
  ctx: NotesPackageContext
}

function fixture(options: { footnotes?: string; strict?: boolean } = {}): Fixture {
  const ns = options.strict ? 'http://purl.oclc.org/ooxml/wordprocessingml/main' : W
  const footnotes = (options.footnotes === undefined ? RICH_FOOTNOTES : options.footnotes)
    .split('xmlns:w="' + W + '"').join(`xmlns:w="${ns}"`)
  const documentXml = `<w:document xmlns:w="${ns}"><w:body>` +
    '<w:p><w:r><w:footnoteReference w:id="1"/></w:r><w:r><w:footnoteReference w:id="2"/></w:r>' +
    '<w:r><w:footnoteReference w:id="3"/></w:r></w:p><w:sectPr/></w:body></w:document>'
  const parts = footnotes
    ? [
        { name: 'word/document.xml', data: Buffer.from(documentXml) },
        { name: 'word/_rels/document.xml.rels', data: Buffer.from(
          `<Relationships xmlns="${PKG_RELS}"><Relationship Id="rId5" Type="${RELS}/footnotes" Target="footnotes.xml"/></Relationships>`) },
        { name: '[Content_Types].xml', data: Buffer.from(
          '<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">' +
          '<Default Extension="xml" ContentType="application/xml"/></Types>') },
        { name: 'word/footnotes.xml', data: Buffer.from(footnotes) }
      ]
    : [
        { name: 'word/document.xml', data: Buffer.from(documentXml) },
        { name: 'word/_rels/document.xml.rels', data: Buffer.from(`<Relationships xmlns="${PKG_RELS}"></Relationships>`) },
        { name: '[Content_Types].xml', data: Buffer.from(
          '<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">' +
          '<Default Extension="xml" ContentType="application/xml"/></Types>') }
      ]
  return { parts, ctx: { parts, relationshipsPart: 'word/_rels/document.xml.rels',
    wordNamespace: ns, relationshipNamespace: RELS } }
}

// Complex-table wiring injected into the rich note adapter.
const tableAdapters: ComplexTableAdapters = {
  editableParagraph: testAdapters.editableParagraph,
  importInline: testAdapters.importInline,
  paragraphAttributes: testAdapters.paragraphAttributes,
  renderParagraph: testAdapters.renderParagraph
}
const tables: RichNoteTableAdapters = {
  importTable: (block, index) => importComplexTable(block, index, tableAdapters),
  compileTable: (node, previous, block, ctx) => compileComplexTable(node, previous, block, ctx, tableAdapters)
}
const deepFreeze = (value: any): any => {
  if (value && typeof value === 'object') {
    Object.values(value).forEach(deepFreeze)
    Object.freeze(value)
  }
  return value
}

const footnotesXml = (f: Fixture) => f.parts.find(part => part.name === 'word/footnotes.xml')!.data.toString('utf8')
const clone = <T>(value: T): T => JSON.parse(JSON.stringify(value))
const referencedAll = (imported: NonNullable<ReturnType<typeof importRichNotes>>) => ({
  footnote: new Set(imported.metadata.footnotes?.notes.map(note => note.id) || []),
  endnote: new Set<string>()
})

describe('rich note import', () => {
  it('imports multi-paragraph bodies as ordered blocks sharing one id', () => {
    const { ctx } = fixture()
    const imported = importRichNotes(ctx, testAdapters)!
    expect(isWordNotes(imported.metadata)).toBe(true)
    expect(imported.metadata.footnotes).toMatchObject({ partName: 'word/footnotes.xml', pos: 'pageEnd',
      numFmt: 'decimal', numStart: 1 })
    const bindings = imported.metadata.footnotes!.notes
    expect(bindings).toHaveLength(3)
    expect(bindings.find(note => note.noteId === 1)!.readOnly).toBeUndefined()
    expect(bindings.find(note => note.noteId === 2)!.readOnly).toBe(true) // table body stays read-only
    const blocks = imported.blocks.filter(block => block.attrs?.id === 'fn-word-footnote-1')
    expect(blocks).toHaveLength(2)
    expect(blocks.map(block => block.attrs?.notePart)).toEqual([0, 1])
    expect(blocks[0].content?.[0].text).toBe('First paragraph')
    expect(blocks[1].content?.[0].text).toBe('Second paragraph')
  })

  it('read-only preview covers table bodies; pos capture is bounded', () => {
    const { ctx } = fixture()
    const imported = importRichNotes(ctx, testAdapters)!
    const complex = imported.blocks.find(block => block.attrs?.id === 'fn-word-footnote-2')!
    expect(complex.attrs?.notePart).toBe(0)
    expect(complex.content?.[0].text).toBe('ComplexCell A')
    const badPos = fixture({ footnotes: '<w:footnotes xmlns:w="' + W + '">' +
      '<w:footnotePr><w:pos w:val="bogus"/></w:footnotePr>' + SEPARATORS +
      '<w:footnote w:id="1"><w:p><w:r><w:t>A</w:t></w:r></w:p></w:footnote></w:footnotes>' })
    const importedBad = importRichNotes(badPos.ctx, testAdapters)!
    expect(importedBad.metadata.footnotes!.pos).toBeUndefined()
  })
})

describe('rich note compile: bodies', () => {
  it('edits one paragraph of a multi-paragraph body in place', () => {
    const f = fixture()
    const imported = importRichNotes(f.ctx, testAdapters)!
    const nextBlocks = clone(imported.blocks)
    nextBlocks.find(block => block.attrs?.id === 'fn-word-footnote-1' && block.attrs?.notePart === 1)!
      .content = [{ type: 'text', text: 'Second edited' }]
    const result = compileRichNotes(imported.metadata, clone(imported.metadata),
      imported.blocks, nextBlocks, referencedAll(imported), f.ctx, testAdapters)
    expect(result.metadata?.footnotes?.checksum).not.toBe(imported.metadata.footnotes?.checksum)
    const xml = footnotesXml(f)
    expect(xml).toContain('First paragraph')
    expect(xml).toContain('Second edited')
    expect(xml).toContain('<w:tbl>') // read-only table note untouched
  })

  it('supports paragraph-count changes with the reference-mark run preserved', () => {
    const f = fixture()
    const imported = importRichNotes(f.ctx, testAdapters)!
    const nextBlocks = clone(imported.blocks)
      .filter(block => !(block.attrs?.id === 'fn-word-footnote-1' && block.attrs?.notePart === 1))
    const result = compileRichNotes(imported.metadata, clone(imported.metadata),
      imported.blocks, nextBlocks, referencedAll(imported), f.ctx, testAdapters)
    expect(result.allocated.size).toBe(0)
    const xml = footnotesXml(f)
    const noteOne = xml.slice(xml.indexOf('w:id="1"'), xml.indexOf('w:id="2"'))
    expect(noteOne).toContain('First paragraph')
    expect(noteOne).not.toContain('Second paragraph')
    // Growing: add a third paragraph to note 3.
    const f2 = fixture()
    const imported2 = importRichNotes(f2.ctx, testAdapters)!
    const grown = clone(imported2.blocks)
    grown.push({ type: 'footnoteContent', attrs: { id: 'fn-word-footnote-3', number: 3, notePart: 1 },
      content: [{ type: 'text', text: 'Appended' }] })
    compileRichNotes(imported2.metadata, clone(imported2.metadata),
      imported2.blocks, grown, referencedAll(imported2), f2.ctx, testAdapters)
    const xml2 = footnotesXml(f2)
    const noteThree = xml2.slice(xml2.indexOf('w:id="3"'))
    expect(noteThree).toContain('Plain')
    expect(noteThree).toContain('Appended')
  })

  it('refuses read-only body edits and non-consecutive parts; caller inputs stay frozen-safe', () => {
    const f = fixture()
    const imported = importRichNotes(f.ctx, testAdapters)!
    const tampered = clone(imported.blocks)
    tampered.find(block => block.attrs?.id === 'fn-word-footnote-2')!.content = [{ type: 'text', text: 'hacked' }]
    expect(() => compileRichNotes(imported.metadata, clone(imported.metadata),
      imported.blocks, tampered, referencedAll(imported), f.ctx, testAdapters)).toThrow(/[Rr]ead-only/)
    const gapped = clone(imported.blocks)
    gapped.find(block => block.attrs?.id === 'fn-word-footnote-1' && block.attrs?.notePart === 1)!.attrs!.notePart = 5
    expect(() => compileRichNotes(imported.metadata, clone(imported.metadata),
      imported.blocks, gapped, referencedAll(imported), f.ctx, testAdapters)).toThrow(/consecutive/)
    // Purity: inputs unchanged.
    expect(imported.metadata.footnotes?.notes.find(note => note.noteId === 1)).toEqual({
      id: 'fn-word-footnote-1', noteId: 1 })
  })
})

describe('rich note compile: numbering settings', () => {
  it('applies numFmt/numStart/numRestart/pos edits source-preservingly', () => {
    const f = fixture()
    const imported = importRichNotes(f.ctx, testAdapters)!
    const next = clone(imported.metadata)
    next.footnotes!.numFmt = 'lowerLetter'
    next.footnotes!.numStart = 5
    next.footnotes!.numRestart = 'eachPage'
    next.footnotes!.pos = 'beneathText'
    const result = compileRichNotes(imported.metadata, next,
      imported.blocks, clone(imported.blocks), referencedAll(imported), f.ctx, testAdapters)
    const xml = footnotesXml(f)
    expect(xml).toContain('<w:numFmt w:val="lowerLetter"/>')
    expect(xml).toContain('<w:numStart w:val="5"/>')
    expect(xml).toContain('<w:numRestart w:val="eachPage"/>')
    expect(xml).toContain('<w:pos w:val="beneathText"/>')
    expect(xml.indexOf('<w:pos')).toBeLessThan(xml.indexOf('<w:numFmt'))
    expect(xml).toContain('<w:separator/>') // unrelated XML preserved
    expect(result.metadata?.footnotes).toMatchObject({ numFmt: 'lowerLetter', numStart: 5,
      numRestart: 'eachPage', pos: 'beneathText' })
    // Consecutive publication with derived bindings: no-op, byte-identical.
    const second = compileRichNotes(result.metadata, clone(result.metadata!),
      imported.blocks, clone(imported.blocks), referencedAll(imported), f.ctx, testAdapters)
    expect(footnotesXml(f)).toBe(xml)
    expect(second.metadata?.footnotes?.checksum).toBe(result.metadata?.footnotes?.checksum)
  })

  it('removes cleared settings and inserts missing ones in schema order', () => {
    const f = fixture()
    const imported = importRichNotes(f.ctx, testAdapters)!
    const next = clone(imported.metadata)
    delete next.footnotes!.numFmt
    delete next.footnotes!.pos
    next.footnotes!.numRestart = 'eachSect'
    compileRichNotes(imported.metadata, next, imported.blocks, clone(imported.blocks),
      referencedAll(imported), f.ctx, testAdapters)
    const xml = footnotesXml(f)
    expect(xml).not.toContain('numFmt')
    expect(xml).not.toContain('w:pos')
    expect(xml).toContain('<w:numRestart w:val="eachSect"/>')
    expect(xml).toContain('<w:numStart w:val="1"/>')
    // Insert into a story whose props element exists but lacks numStart.
    const sparse = fixture({ footnotes: '<w:footnotes xmlns:w="' + W + '">' +
      '<w:footnotePr><w:numFmt w:val="decimal"/></w:footnotePr>' + SEPARATORS +
      '<w:footnote w:id="1"><w:p><w:r><w:t>A</w:t></w:r></w:p></w:footnote></w:footnotes>' })
    const sparseImport = importRichNotes(sparse.ctx, testAdapters)!
    const sparseNext = clone(sparseImport.metadata)
    sparseNext.footnotes!.numStart = 3
    compileRichNotes(sparseImport.metadata, sparseNext, sparseImport.blocks, clone(sparseImport.blocks),
      { footnote: new Set(['fn-word-footnote-1']), endnote: new Set() }, sparse.ctx, testAdapters)
    const sparseXml = footnotesXml(sparse)
    expect(sparseXml).toContain('<w:numFmt w:val="decimal"/><w:numStart w:val="3"/>')
  })

  it('baseline compileNotes still refuses numbering changes (compatibility)', () => {
    const f = fixture()
    const imported = importRichNotes(f.ctx, testAdapters)!
    const next = clone(imported.metadata)
    next.footnotes!.numFmt = 'lowerLetter'
    expect(() => compileNotes(imported.metadata, next, imported.blocks, clone(imported.blocks),
      referencedAll(imported), f.ctx, testAdapters)).toThrow(/read-only/)
  })

  it('refuses numbering edits against tampered package bytes', () => {
    const f = fixture()
    const imported = importRichNotes(f.ctx, testAdapters)!
    f.parts.find(part => part.name === 'word/footnotes.xml')!.data =
      Buffer.from(footnotesXml(f).replace('decimal', 'upperRoman'), 'utf8')
    const next = clone(imported.metadata)
    next.footnotes!.numFmt = 'lowerLetter'
    expect(() => compileRichNotes(imported.metadata, next, imported.blocks, clone(imported.blocks),
      referencedAll(imported), f.ctx, testAdapters)).toThrow(/does not match its binding/)
  })
})

describe('rich note compile: allocation and strict packages', () => {
  it('allocates new notes and rebinds them on consecutive publication', () => {
    const f = fixture()
    const imported = importRichNotes(f.ctx, testAdapters)!
    const next = clone(imported.metadata)
    next.footnotes!.notes.push({ id: 'fn-new-note' })
    const nextBlocks = clone(imported.blocks)
    nextBlocks.push({ type: 'footnoteContent', attrs: { id: 'fn-new-note', number: 0, notePart: 0 },
      content: [{ type: 'text', text: 'Fresh note' }] })
    const referenced = referencedAll(imported)
    referenced.footnote.add('fn-new-note')
    const result = compileRichNotes(imported.metadata, next, imported.blocks, nextBlocks, referenced, f.ctx, testAdapters)
    const allocated = result.allocated.get('fn-new-note')!
    expect(allocated.noteId).toBe(4)
    const xml = footnotesXml(f)
    expect(xml).toContain('w:id="4"')
    expect(xml).toContain('w:footnoteRef')
    expect(xml).toContain('Fresh note')
    // Consecutive save: authored metadata without noteId inherits the derived one.
    const authoredAgain = clone(next)
    const second = compileRichNotes(result.metadata, authoredAgain, nextBlocks, clone(nextBlocks),
      referenced, f.ctx, testAdapters)
    expect(second.allocated.size).toBe(0)
    expect(second.metadata?.footnotes?.notes.find(note => note.id === 'fn-new-note')?.noteId).toBe(4)
  })

  it('refuses Strict packages for new note parts (unchanged boundary)', () => {
    const strict = fixture({ footnotes: '', strict: true })
    const next = { version: 1 as const, footnotes: { notes: [{ id: 'fn-new-note' }] } }
    const blocks = [{ type: 'footnoteContent', attrs: { id: 'fn-new-note', number: 0, notePart: 0 },
      content: [{ type: 'text', text: 'Fresh' }] }]
    expect(() => compileRichNotes(null, next, [], blocks,
      { footnote: new Set(['fn-new-note']), endnote: new Set() }, strict.ctx, testAdapters)).toThrow(/Strict/)
  })
})

describe('rich note bodies with tables (wordNoteBody)', () => {
  it('imports table-bearing bodies as one wordNoteBody block with a versioned ref', () => {
    const { ctx } = fixture()
    const imported = importRichNotes(ctx, testAdapters, tables)!
    expect(imported.metadata.footnotes!.notes.find(note => note.noteId === 2)!.readOnly).toBeUndefined()
    const body = imported.blocks.find(block => block.type === 'wordNoteBody')!
    expect(isWordNoteBodyRef(body.attrs?.wordNoteBody)).toBe(true)
    expect(body.attrs?.wordNoteBody).toMatchObject({ id: 'fn-word-footnote-2', kind: 'footnote', parts: 2 })
    expect(body.content!.map(block => block.type)).toEqual(['paragraph', 'table'])
    const table = body.content![1]
    expect(table.content![0].content![0].content![0].content![0].text).toBe('Cell A')
    // Legacy single/multi-paragraph notes keep the footnoteContent shape.
    expect(imported.blocks.filter(block => block.type === 'footnoteContent').length).toBeGreaterThan(0)
  })

  it('edits table cell text and body paragraphs in place through the injected table compiler', () => {
    const f = fixture()
    const imported = importRichNotes(f.ctx, testAdapters, tables)!
    const nextBlocks = clone(imported.blocks)
    const body = nextBlocks.find(block => block.type === 'wordNoteBody')!
    body.content![1].content![0].content![0].content![0].content![0].text = 'Cell B'
    body.content![0].content = [{ type: 'text', text: 'Complex edited' }]
    const result = compileRichNotes(imported.metadata, clone(imported.metadata),
      imported.blocks, nextBlocks, referencedAll(imported), f.ctx, testAdapters, tables)
    expect(result.allocated.size).toBe(0)
    const xml = footnotesXml(f)
    expect(xml).toContain('Cell B')
    expect(xml).toContain('Complex edited')
    expect(xml).toContain('<w:tblGrid><w:gridCol w:w="2160"/></w:tblGrid>') // grid retained
    expect(result.metadata?.footnotes?.checksum).not.toBe(imported.metadata.footnotes?.checksum)
  })

  it('supports structural paragraph insert/delete in note bodies and preserves table bytes', () => {
    const f = fixture()
    const imported = importRichNotes(f.ctx, testAdapters, tables)!
    const before = footnotesXml(f)
    const tableXml = before.slice(before.indexOf('<w:tbl>'), before.indexOf('</w:tbl>') + 8)
    const nextBlocks = clone(imported.blocks)
    const body = nextBlocks.find(block => block.type === 'wordNoteBody')!
    const appended: ModelNode = { type: 'paragraph', attrs: { blockId: 'note-new-para' },
      content: [{ type: 'text', text: 'Appended paragraph' }] }
    body.content = [appended, ...body.content!.slice(1)] // replace first paragraph with a fresh one
    compileRichNotes(imported.metadata, clone(imported.metadata),
      imported.blocks, nextBlocks, referencedAll(imported), f.ctx, testAdapters, tables)
    const xml = footnotesXml(f)
    expect(xml).toContain('Appended paragraph')
    expect(xml).not.toContain('>Complex<')
    expect(xml.slice(xml.indexOf('<w:tbl>'), xml.indexOf('</w:tbl>') + 8)).toBe(tableXml) // untouched
  })

  it('refuses table insertion/removal and requires one surviving paragraph', () => {
    const f = fixture()
    const imported = importRichNotes(f.ctx, testAdapters, tables)!
    const noPara = clone(imported.blocks)
    const body = noPara.find(block => block.type === 'wordNoteBody')!
    body.content = body.content!.filter(block => block.type === 'table')
    expect(() => compileRichNotes(imported.metadata, clone(imported.metadata),
      imported.blocks, noPara, referencedAll(imported), f.ctx, testAdapters, tables)).toThrow(/at least one paragraph/)
    const g = fixture()
    const imported2 = importRichNotes(g.ctx, testAdapters, tables)!
    const noTable = clone(imported2.blocks)
    const body2 = noTable.find(block => block.type === 'wordNoteBody')!
    body2.content = body2.content!.filter(block => block.type === 'paragraph')
    expect(() => compileRichNotes(imported2.metadata, clone(imported2.metadata),
      imported2.blocks, noTable, referencedAll(imported2), g.ctx, testAdapters, tables)).toThrow(/table structure/)
  })

  it('combines numbering settings and table body edits in one publication; frozen inputs stay untouched', () => {
    const f = fixture()
    const imported = importRichNotes(f.ctx, testAdapters, tables)!
    const next = clone(imported.metadata)
    next.footnotes!.numFmt = 'upperRoman'
    const nextBlocks = clone(imported.blocks)
    nextBlocks.find(block => block.type === 'wordNoteBody')!
      .content![1].content![0].content![0].content![0].content![0].text = 'Frozen safe'
    const result = compileRichNotes(deepFreeze(clone(imported.metadata)), deepFreeze(next),
      deepFreeze(imported.blocks), deepFreeze(clone(nextBlocks)),
      referencedAll(imported), f.ctx, testAdapters, tables)
    const xml = footnotesXml(f)
    expect(xml).toContain('<w:numFmt w:val="upperRoman"/>')
    expect(xml).toContain('Frozen safe')
    // Consecutive publication with derived bindings: no-op, byte-identical.
    const second = compileRichNotes(result.metadata, clone(result.metadata!),
      nextBlocks, clone(nextBlocks), referencedAll(imported), f.ctx, testAdapters, tables)
    expect(footnotesXml(f)).toBe(xml)
    expect(second.metadata?.footnotes?.checksum).toBe(result.metadata?.footnotes?.checksum)
  })

  it('round-trips a real ZIP package: import, edit table, reimport stays consistent', () => {
    const f = fixture()
    const zipped = writeZipParts(f.parts.map(part => ({ name: part.name, data: part.data })))
    expect(() => new OoxmlPackage(zipped)).not.toThrow()
    const reread = readZipParts(zipped)
    const ctx2: NotesPackageContext = { parts: reread, relationshipsPart: 'word/_rels/document.xml.rels',
      wordNamespace: W, relationshipNamespace: RELS }
    const imported = importRichNotes(ctx2, testAdapters, tables)!
    const nextBlocks = clone(imported.blocks)
    nextBlocks.find(block => block.type === 'wordNoteBody')!
      .content![1].content![0].content![0].content![0].content![0].text = 'Zip cell'
    const result = compileRichNotes(imported.metadata, clone(imported.metadata),
      imported.blocks, nextBlocks, referencedAll(imported), ctx2, testAdapters, tables)
    const rezipped = writeZipParts(ctx2.parts.map(part => ({ name: part.name, data: part.data })))
    expect(() => new OoxmlPackage(rezipped)).not.toThrow()
    const ctx3: NotesPackageContext = { parts: readZipParts(rezipped), relationshipsPart: 'word/_rels/document.xml.rels',
      wordNamespace: W, relationshipNamespace: RELS }
    const reimported = importRichNotes(ctx3, testAdapters, tables)!
    expect(reimported.metadata.footnotes!.notes).toHaveLength(3)
    expect(reimported.metadata.footnotes?.checksum).toBe(result.metadata?.footnotes?.checksum)
    const rebody = reimported.blocks.find(block => block.type === 'wordNoteBody')!
    expect(rebody.content![1].content![0].content![0].content![0].content![0].text).toBe('Zip cell')
  })
})
