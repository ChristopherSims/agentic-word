import { describe, expect, it } from 'vitest'
import {
  importNotes, compileNotes, noteReference, renderNoteReferenceRun, noteRendererId,
  type NoteAdapters, type NotesPackageContext
} from '../../src/main/ooxml/notes'
import { isWordNotes } from '../../src/shared/ooxml-complex-content'
import { children, escapeXml, name, parseXml, type XmlNode } from '../../src/main/ooxml/xml'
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

const FOOTNOTES = '<w:footnotes xmlns:w="' + W + '">' +
  '<w:footnote w:type="separator" w:id="-1"><w:p><w:r><w:separator/></w:r></w:p></w:footnote>' +
  '<w:footnote w:type="continuationSeparator" w:id="0"><w:p><w:r><w:continuationSeparator/></w:r></w:p></w:footnote>' +
  '<w:footnotePr><w:numFmt w:val="lowerLetter"/><w:numStart w:val="2"/></w:footnotePr>' +
  '<w:footnote w:id="1"><w:p><w:r><w:t>First note</w:t></w:r></w:p></w:footnote>' +
  '<w:footnote w:id="2"><w:p><w:r><w:t>Complex</w:t></w:r></w:p><w:tbl/></w:footnote>' +
  '</w:footnotes>'

interface Fixture {
  parts: Array<{ name: string; data: Buffer }>
  ctx: NotesPackageContext
}

function fixture(options: { footnotes?: string; endnotes?: boolean; strict?: boolean } = {}): Fixture {
  const ns = options.strict ? 'http://purl.oclc.org/ooxml/wordprocessingml/main' : W
  const footnotes = options.footnotes === undefined ? FOOTNOTES : options.footnotes
  const documentXml = `<w:document xmlns:w="${ns}"><w:body>` +
    '<w:p><w:r><w:t>Body</w:t></w:r><w:r><w:footnoteReference w:id="1"/></w:r>' +
    '<w:r><w:footnoteReference w:id="2"/></w:r></w:p><w:sectPr/></w:body></w:document>'
  const relEntries = [
    footnotes ? `<Relationship Id="rId5" Type="${RELS}/footnotes" Target="footnotes.xml"/>` : '',
    options.endnotes ? `<Relationship Id="rId6" Type="${RELS}/endnotes" Target="endnotes.xml"/>` : ''
  ].join('')
  const parts = [
    { name: 'word/document.xml', data: Buffer.from(documentXml) },
    { name: 'word/_rels/document.xml.rels', data: Buffer.from(`<Relationships xmlns="${PKG_RELS}">${relEntries}</Relationships>`) },
    { name: '[Content_Types].xml', data: Buffer.from(
      '<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">' +
      '<Default Extension="xml" ContentType="application/xml"/></Types>') },
    ...(footnotes ? [{ name: 'word/footnotes.xml', data: Buffer.from(footnotes) }] : []),
    ...(options.endnotes ? [{ name: 'word/endnotes.xml', data: Buffer.from(
      `<w:endnotes xmlns:w="${ns}"><w:endnote w:id="1"><w:p><w:r><w:t>End</w:t></w:r></w:p></w:endnote></w:endnotes>`) }] : [])
  ]
  return { parts, ctx: { parts, relationshipsPart: 'word/_rels/document.xml.rels',
    wordNamespace: ns, relationshipNamespace: RELS } }
}

const blocksOf = (imported: NonNullable<ReturnType<typeof importNotes>>) => imported.blocks

describe('note story import', () => {
  it('imports footnotes with editable bodies, read-only previews and numbering metadata', () => {
    const { ctx } = fixture()
    const imported = importNotes(ctx, testAdapters)!
    expect(isWordNotes(imported.metadata)).toBe(true)
    const footnotes = imported.metadata.footnotes!
    expect(footnotes.partName).toBe('word/footnotes.xml')
    expect(footnotes.numFmt).toBe('lowerLetter')
    expect(footnotes.numStart).toBe(2)
    expect(footnotes.notes).toHaveLength(2)
    const [editable, complex] = footnotes.notes
    expect(editable).toEqual({ id: 'fn-word-footnote-1', noteId: 1 })
    expect(complex.readOnly).toBe(true)
    const blocks = blocksOf(imported)
    expect(blocks).toHaveLength(2)
    expect(blocks[0].content?.[0].text).toBe('First note')
    expect(blocks[1].content?.[0].text).toBe('Complex') // read-only preview
    expect(imported.referenceIds.footnote.get(1)).toBe('fn-word-footnote-1')
  })

  it('imports endnotes and returns null when no note parts exist', () => {
    const { ctx } = fixture({ endnotes: true })
    const imported = importNotes(ctx, testAdapters)!
    expect(imported.metadata.endnotes?.notes[0]).toEqual({ id: 'fn-word-endnote-1', noteId: 1 })
    expect(importNotes(fixture({ footnotes: '' }).ctx, testAdapters)).toBeNull()
  })

  it('recognizes and renders note references', () => {
    const parsed = parseXml(`<w:r xmlns:w="${W}"><w:footnoteReference w:id="7"/></w:r>`)
    const run = parsed.children.find(node => name(node) === 'w:r')!
    expect(noteReference(children(run)[0])).toEqual({ kind: 'footnote', noteId: 7 })
    expect(noteReference(run)).toBeNull()
    expect(renderNoteReferenceRun('endnote', 3)).toBe('<w:r><w:endnoteReference w:id="3"/></w:r>')
    expect(noteRendererId('footnote', 7)).toBe('fn-word-footnote-7')
  })

  it('refuses unsafe relationship targets and duplicate identities', () => {
    const duplicate = fixture({ footnotes: `<w:footnotes xmlns:w="${W}">` +
      '<w:footnote w:id="1"><w:p/></w:footnote><w:footnote w:id="1"><w:p/></w:footnote></w:footnotes>' })
    expect(() => importNotes(duplicate.ctx, testAdapters)).toThrow(/duplicate/i)
    const unsafe = fixture()
    unsafe.parts.find(part => part.name === 'word/_rels/document.xml.rels')!.data =
      Buffer.from(`<Relationships xmlns="${PKG_RELS}">` +
        `<Relationship Id="rId5" Type="${RELS}/footnotes" Target="../escape.xml"/></Relationships>`)
    expect(() => importNotes(unsafe.ctx, testAdapters)).toThrow(/Unsafe/)
  })
})

describe('note story compile', () => {
  function baseline(ctx: NotesPackageContext) {
    const imported = importNotes(ctx, testAdapters)!
    return { metadata: imported.metadata, blocks: imported.blocks,
      referenced: { footnote: new Set(imported.metadata.footnotes!.notes.map(note => note.id)),
        endnote: new Set<string>() } }
  }

  it('edits an editable note body, preserving separators and other notes', () => {
    const { ctx } = fixture()
    const before = baseline(ctx)
    const nextMetadata = structuredClone(before.metadata)
    const nextBlocks = structuredClone(before.blocks)
    nextBlocks[0].content = [{ type: 'text', text: 'Edited note' }]
    const result = compileNotes(before.metadata, nextMetadata, before.blocks, nextBlocks, before.referenced, ctx, testAdapters)
    expect(result.allocated.size).toBe(0)
    const xml = ctx.parts.find(part => part.name === 'word/footnotes.xml')!.data.toString()
    expect(xml).toContain('Edited note')
    expect(xml).toContain('<w:separator/>') // special notes preserved byte-for-byte
    expect(xml).toContain('<w:footnote w:id="2"><w:p><w:r><w:t>Complex</w:t></w:r></w:p><w:tbl/></w:footnote>')
    // Derived durable bindings carry the new checksum; the caller's snapshot is unchanged.
    expect(result.metadata!.footnotes!.checksum).not.toBe(before.metadata.footnotes!.checksum)
    expect(nextMetadata.footnotes!.checksum).toBe(before.metadata.footnotes!.checksum)
    // Reimport verifies the compiled part.
    const reimported = importNotes(ctx, testAdapters)!
    expect(reimported.blocks[0].content?.[0].text).toBe('Edited note')
  })

  it('never mutates frozen caller metadata or blocks', () => {
    const { ctx } = fixture()
    const before = baseline(ctx)
    const nextMetadata = structuredClone(before.metadata)
    const nextBlocks = structuredClone(before.blocks)
    nextBlocks[0].content = [{ type: 'text', text: 'Frozen edit' }]
    const freeze = (value: any): any => {
      if (value && typeof value === 'object') Object.values(value).forEach(freeze)
      return Object.freeze(value)
    }
    freeze(before.metadata); freeze(before.blocks); freeze(nextMetadata); freeze(nextBlocks)
    const result = compileNotes(before.metadata, nextMetadata, before.blocks, nextBlocks, before.referenced, ctx, testAdapters)
    expect(result.metadata!.footnotes!.checksum).not.toBe(before.metadata.footnotes!.checksum)
    expect(ctx.parts.find(part => part.name === 'word/footnotes.xml')!.data.toString()).toContain('Frozen edit')
  })

  it('fails explicitly when bodies lack binding metadata or bindings lack bodies', () => {
    const { ctx } = fixture()
    const before = baseline(ctx)
    const orphanBlocks = [...before.blocks,
      { type: 'footnoteContent', attrs: { id: 'fn-unbound' }, content: [{ type: 'text', text: 'Orphan' }] }]
    expect(() => compileNotes(before.metadata, structuredClone(before.metadata), before.blocks, orphanBlocks,
      before.referenced, ctx, testAdapters)).toThrow(/no binding metadata/)
    const metadataMissingBody = structuredClone(before.metadata)
    ;(metadataMissingBody.footnotes!.notes as any[]).push({ id: 'fn-word-footnote-1-x' })
    expect(() => compileNotes(before.metadata, metadataMissingBody, before.blocks, before.blocks,
      { footnote: new Set([...before.referenced.footnote, 'fn-word-footnote-1-x']), endnote: new Set() }, ctx, testAdapters))
      .toThrow(/missing its body/)
  })

  it('publishes consecutively from the same authored unbound metadata without reallocating', () => {
    const { ctx } = fixture({ footnotes: '' })
    const authored = { version: 1 as const, footnotes: { notes: [{ id: 'fn-new-note' }] } }
    const authoredBlocks = [{ type: 'footnoteContent', attrs: { id: 'fn-new-note' },
      content: [{ type: 'text', text: 'Authored' }] }]
    const referenced = { footnote: new Set(['fn-new-note']), endnote: new Set<string>() }
    // First publication allocates a durable binding.
    const first = compileNotes(null, structuredClone(authored), [], authoredBlocks, referenced, ctx, testAdapters)
    expect(first.allocated.get('fn-new-note')).toEqual({ kind: 'footnote', noteId: 1 })
    const partAfterFirst = ctx.parts.find(part => part.name === 'word/footnotes.xml')!.data.toString()
    // Second publication from the same authored snapshot: no reallocation, no byte changes.
    const second = compileNotes(first.metadata, structuredClone(authored), authoredBlocks, authoredBlocks,
      referenced, ctx, testAdapters)
    expect(second.allocated.size).toBe(0)
    expect(second.metadata!.footnotes!.notes[0].noteId).toBe(1)
    expect(ctx.parts.find(part => part.name === 'word/footnotes.xml')!.data.toString()).toBe(partAfterFirst)
    // Third publication edits the same bound note in place.
    const editedBlocks = structuredClone(authoredBlocks)
    editedBlocks[0].content = [{ type: 'text', text: 'Third save' }]
    const third = compileNotes(second.metadata, structuredClone(authored), authoredBlocks, editedBlocks,
      referenced, ctx, testAdapters)
    expect(third.allocated.size).toBe(0)
    const xml = ctx.parts.find(part => part.name === 'word/footnotes.xml')!.data.toString()
    expect(xml).toContain('Third save')
    expect((xml.match(/<w:footnote w:id="/g) || []).length).toBe(1) // no duplicate note
    expect(third.metadata!.footnotes!.notes[0].noteId).toBe(1)
  })

  it('refuses read-only edits, numbering changes and checksum mismatches', () => {
    const { ctx } = fixture()
    const before = baseline(ctx)
    const readOnlyEdit = structuredClone(before.blocks)
    readOnlyEdit[1].content = [{ type: 'text', text: 'Tampered' }]
    expect(() => compileNotes(before.metadata, structuredClone(before.metadata), before.blocks, readOnlyEdit,
      before.referenced, ctx, testAdapters)).toThrow(/[Rr]ead-only/)
    const numbering = structuredClone(before.metadata)
    numbering.footnotes!.numFmt = 'decimal'
    expect(() => compileNotes(before.metadata, numbering, before.blocks, before.blocks, before.referenced, ctx, testAdapters))
      .toThrow(/read-only/)
    const mismatched = structuredClone(before.metadata)
    mismatched.footnotes!.checksum = 'sha256:' + '0'.repeat(64)
    const blocksChanged = structuredClone(before.blocks)
    blocksChanged[0].content = [{ type: 'text', text: 'X' }]
    expect(() => compileNotes(before.metadata, mismatched, before.blocks, blocksChanged, before.referenced, ctx, testAdapters))
      .toThrow(/binding/)
  })

  it('removes unreferenced editable notes and refuses removing referenced or read-only ones', () => {
    const { ctx } = fixture()
    const before = baseline(ctx)
    const nextMetadata = structuredClone(before.metadata)
    nextMetadata.footnotes!.notes = nextMetadata.footnotes!.notes.filter(note => note.noteId !== 1)
    const nextBlocks = before.blocks.filter(block => block.attrs?.id !== 'fn-word-footnote-1')
    const referenced = { footnote: new Set(['fn-word-footnote-2']), endnote: new Set<string>() }
    compileNotes(before.metadata, nextMetadata, before.blocks, nextBlocks, referenced, ctx, testAdapters)
    const xml = ctx.parts.find(part => part.name === 'word/footnotes.xml')!.data.toString()
    expect(xml).not.toContain('First note')
    expect(xml).toContain('w:id="2"')
    // Still referenced -> refuse.
    const { ctx: ctx2 } = fixture()
    const before2 = baseline(ctx2)
    const meta2 = structuredClone(before2.metadata)
    meta2.footnotes!.notes = meta2.footnotes!.notes.filter(note => note.noteId !== 1)
    expect(() => compileNotes(before2.metadata, meta2, before2.blocks, before2.blocks.filter(b => b.attrs?.id !== 'fn-word-footnote-1'),
      before2.referenced, ctx2, testAdapters)).toThrow(/references/)
    // Read-only -> refuse.
    const { ctx: ctx3 } = fixture()
    const before3 = baseline(ctx3)
    const meta3 = structuredClone(before3.metadata)
    meta3.footnotes!.notes = meta3.footnotes!.notes.filter(note => note.noteId !== 2)
    expect(() => compileNotes(before3.metadata, meta3, before3.blocks,
      before3.blocks.filter(b => b.attrs?.id !== 'fn-word-footnote-2'),
      { footnote: new Set(['fn-word-footnote-1']), endnote: new Set() }, ctx3, testAdapters)).toThrow(/[Rr]ead-only/)
  })

  it('adds new notes with allocated ids and reference-run support', () => {
    const { ctx } = fixture()
    const before = baseline(ctx)
    const nextMetadata = structuredClone(before.metadata)
    nextMetadata.footnotes!.notes.push({ id: 'fn-new-note' })
    const nextBlocks = [...structuredClone(before.blocks),
      { type: 'footnoteContent', attrs: { id: 'fn-new-note' }, content: [{ type: 'text', text: 'Added' }] }]
    const published = compileNotes(before.metadata, nextMetadata, before.blocks, nextBlocks,
      { footnote: new Set([...before.referenced.footnote, 'fn-new-note']), endnote: new Set() }, ctx, testAdapters)
    expect(published.allocated.get('fn-new-note')).toEqual({ kind: 'footnote', noteId: 3 })
    const xml = ctx.parts.find(part => part.name === 'word/footnotes.xml')!.data.toString()
    expect(xml).toContain('<w:footnote w:id="3">')
    expect(xml).toContain('<w:footnoteRef/>')
    expect(xml).toContain('Added')
    expect(renderNoteReferenceRun('footnote', published.allocated.get('fn-new-note')!.noteId)).toContain('w:id="3"')
    const reimported = importNotes(ctx, testAdapters)!
    expect(reimported.metadata.footnotes!.notes).toHaveLength(3)
    // Package validity after mutation.
    expect(() => new OoxmlPackage(writeZipParts(ctx.parts.map(part => ({ name: part.name, data: part.data }))))).not.toThrow()
  })

  it('creates a missing footnotes part additively and refuses Strict creation', () => {
    const { ctx } = fixture({ footnotes: '' })
    const metadata = { version: 1 as const, footnotes: { notes: [{ id: 'fn-new-note' }] } }
    const blocks = [{ type: 'footnoteContent', attrs: { id: 'fn-new-note' }, content: [{ type: 'text', text: 'Fresh' }] }]
    const published = compileNotes(null, structuredClone(metadata), [], blocks,
      { footnote: new Set(['fn-new-note']), endnote: new Set() }, ctx, testAdapters)
    expect(published.allocated.get('fn-new-note')).toEqual({ kind: 'footnote', noteId: 1 })
    const part = ctx.parts.find(item => item.name === 'word/footnotes.xml')
    expect(part).toBeDefined()
    expect(part!.data.toString()).toContain('w:type="separator"')
    expect(part!.data.toString()).toContain('Fresh')
    expect(ctx.parts.find(item => item.name === 'word/_rels/document.xml.rels')!.data.toString()).toContain('/footnotes')
    expect(() => new OoxmlPackage(writeZipParts(readZipParts(writeZipParts(ctx.parts))))).not.toThrow()
    const strict = fixture({ footnotes: '', strict: true })
    expect(() => compileNotes(null, structuredClone(metadata), [], blocks,
      { footnote: new Set(['fn-new-note']), endnote: new Set() }, strict.ctx, testAdapters)).toThrow(/Strict/)
  })

  it('is a no-op when nothing changed', () => {
    const { ctx } = fixture()
    const before = baseline(ctx)
    const bytesBefore = ctx.parts.find(part => part.name === 'word/footnotes.xml')!.data.toString()
    const published = compileNotes(before.metadata, structuredClone(before.metadata), before.blocks,
      structuredClone(before.blocks), before.referenced, ctx, testAdapters)
    expect(published.allocated.size).toBe(0)
    expect(ctx.parts.find(part => part.name === 'word/footnotes.xml')!.data.toString()).toBe(bytesBefore)
  })
})
