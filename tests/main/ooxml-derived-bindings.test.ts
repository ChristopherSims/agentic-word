import { describe, expect, it } from 'vitest'
import { mkdtemp, readFile, writeFile, readdir, mkdir } from 'fs/promises'
import { tmpdir } from 'os'
import { join } from 'path'
import { DocumentStore } from '../../src/main/document-store'
import { canonicalModelHTML } from '../../src/main/canonical-model'
import { readZipParts, writeZipParts } from '../../src/main/ooxml-zip'
import { OoxmlPackage } from '../../src/main/ooxml/package-store'
import { PackageBindingStore, CorruptBindingError, parseBinding } from '../../src/main/ooxml/package-binding-store'
import { hashBytes, hashJson } from '../../src/main/ooxml/publication-receipt'
import { isWordDerivedPublication } from '../../src/main/ooxml/derived-publication'

const W = 'http://schemas.openxmlformats.org/wordprocessingml/2006/main'
const RELS = 'http://schemas.openxmlformats.org/officeDocument/2006/relationships'

const FOOTNOTES =
  `<w:footnotes xmlns:w="${W}">` +
  '<w:footnote w:type="separator" w:id="-1"><w:p><w:r><w:separator/></w:r></w:p></w:footnote>' +
  '<w:footnote w:type="continuationSeparator" w:id="0"><w:p><w:r><w:continuationSeparator/></w:r></w:p></w:footnote>' +
  '<w:footnote w:id="1"><w:p><w:r><w:t>First note</w:t></w:r></w:p></w:footnote>' +
  '</w:footnotes>'

/** Real ZIP Word package with one referenced footnote. */
const notesPackage = () => writeZipParts([
  { name: '[Content_Types].xml', data: Buffer.from(
    '<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">' +
    '<Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>' +
    '<Default Extension="xml" ContentType="application/xml"/>' +
    '<Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/>' +
    '<Override PartName="/word/footnotes.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.footnotes+xml"/></Types>') },
  { name: '_rels/.rels', data: Buffer.from(
    `<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="main" Type="${RELS}/officeDocument" Target="word/document.xml"/></Relationships>`) },
  { name: 'word/document.xml', data: Buffer.from(
    `<w:document xmlns:w="${W}" xmlns:r="${RELS}"><w:body>` +
    `<w:p><w:r><w:t>Body</w:t></w:r><w:r><w:footnoteReference w:id="1"/></w:r></w:p>` +
    '<w:p><w:r><w:t>Tail</w:t></w:r></w:p>' +
    `<w:sectPr><w:pgSz w:w="12240"/></w:sectPr></w:body></w:document>`) },
  { name: 'word/_rels/document.xml.rels', data: Buffer.from(
    '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">' +
    `<Relationship Id="rId5" Type="${RELS}/footnotes" Target="footnotes.xml"/></Relationships>`) },
  { name: 'word/footnotes.xml', data: Buffer.from(FOOTNOTES) }
])

const clone = <T>(value: T): T => structuredClone(value)
const partMap = (bytes: Buffer) => new Map(readZipParts(bytes).map(part => [part.name, part.data.toString()]))
const footnoteIds = (bytes: Buffer) =>
  Array.from(partMap(bytes).get('word/footnotes.xml')!.matchAll(/<w:footnote w:id="(\d+)">/g)).map(match => match[1])

const addNote = (model: any, text: string) => {
  const next = clone(model)
  next.content[1].content.push({ type: 'footnoteReference', attrs: { id: 'fn-new-1', number: 2, content: '' } })
  next.content.push({ type: 'footnoteContent', attrs: { id: 'fn-new-1', number: 2 }, content: [{ type: 'text', text }] })
  next.attrs.wordNotes.footnotes.notes.push({ id: 'fn-new-1' })
  return next
}
const editNote = (model: any, id: string, text: string) => {
  const next = clone(model)
  next.content.find((node: any) => node.type === 'footnoteContent' && node.attrs.id === id)
    .content = [{ type: 'text', text }]
  return next
}

describe('derived publication bindings in the package binding store', () => {
  const fixture = (text: string): OoxmlPackage => new OoxmlPackage(writeZipParts([
    { name: '[Content_Types].xml', data: Buffer.from(
      '<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">' +
      '<Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/></Types>') },
    { name: 'word/document.xml', data: Buffer.from(
      `<w:document xmlns:w="${W}"><w:body><w:p><w:r><w:t>${text}</w:t></w:r></w:p></w:body></w:document>`) }
  ]))
  const model = (text: string) => ({ type: 'doc', content: [
    { type: 'paragraph', attrs: { blockId: `block-${text}` }, content: [{ type: 'text', text }] }
  ] })
  const derivedNotes = {
    notes: { version: 1, footnotes: { partName: 'word/footnotes.xml', checksum: `sha256:${'a'.repeat(64)}`,
      notes: [{ id: 'fn-word-footnote-1', noteId: 1 }] } }
  }

  it('captures and resolves a separately hashed derived blob alongside the exact model', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'lexicon-bindings-'))
    const pkg = fixture('derived')
    const captured = await new PackageBindingStore(directory).capture('document-a', pkg, model('derived'), hashBytes('src'),
      { derived: derivedNotes })
    expect(captured.derivedHash).toBe(hashBytes(JSON.stringify(derivedNotes)))
    expect(captured.derivedRef).toBe(`derived/${captured.derivedHash}.json`)
    // Exact bytes on disk; re-hashed on resolve.
    expect(await readFile(join(directory, 'derived', `${captured.derivedHash}.json`), 'utf8')).toBe(JSON.stringify(derivedNotes))
    const resolved = await new PackageBindingStore(directory).resolve('document-a', { packageHash: pkg.hash })
    expect(resolved.derived).toEqual(derivedNotes)
    expect(resolved.model).toEqual(model('derived'))
    expect(isWordDerivedPublication(resolved.derived)).toBe(true)
    // Re-capture without derived state drops the reference (fresh truth).
    const again = await new PackageBindingStore(directory).capture('document-a', pkg, model('derived'), hashBytes('src'))
    expect(again.derivedHash).toBeUndefined()
  })

  it('keeps historical version-1 manifests without derived keys readable byte-identically', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'lexicon-bindings-'))
    const pkg = fixture('historical')
    const baseline = model('historical')
    const modelJson = JSON.stringify(baseline)
    const core = {
      format: 'lexicon-package-binding', version: 1, documentId: 'document-h',
      packageHash: pkg.hash, modelHash: hashBytes(modelJson), sourcePackageHash: hashBytes('src'),
      packageRef: `packages/${pkg.hash}.docx`, modelRef: `models/${hashBytes(modelJson)}.json`,
      packageBytes: pkg.original().length, modelBytes: Buffer.byteLength(modelJson),
      updatedAt: '2026-01-01T00:00:00.000Z'
    }
    const record = JSON.stringify({ ...core, checksum: hashJson(core) })
    await mkdir(join(directory, 'bindings'), { recursive: true })
    await mkdir(join(directory, 'packages'), { recursive: true })
    await mkdir(join(directory, 'models'), { recursive: true })
    await writeFile(join(directory, 'bindings', 'document-h.json'), record)
    await writeFile(join(directory, 'packages', `${pkg.hash}.docx`), pkg.original())
    await writeFile(join(directory, 'models', `${core.modelHash}.json`), modelJson)
    // Historical checksum semantics: no derived keys participate.
    expect(parseBinding(record)).toMatchObject({ documentId: 'document-h', packageHash: pkg.hash })
    const resolved = await new PackageBindingStore(directory).resolve('document-h')
    expect(resolved.derived).toBeUndefined()
    expect(resolved.model).toEqual(baseline)
    expect(await readFile(join(directory, 'bindings', 'document-h.json'), 'utf8')).toBe(record)
  })

  it('refuses corrupt, tampered or missing derived blobs and invalid derived captures', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'lexicon-bindings-'))
    const store = new PackageBindingStore(directory)
    const captured = await store.capture('document-a', fixture('d'), model('d'), hashBytes('src'), { derived: derivedNotes })
    // Unsafe structured values refuse capture; semantic shape is enforced by
    // the DocumentStore/word-fidelity layer via isWordDerivedPublication.
    await expect(store.capture('document-b', fixture('x'), model('x'), hashBytes('src'),
      { derived: JSON.parse('{"__proto__":{"polluted":true}}') })).rejects.toThrow('Unsafe')
    // Tampered derived blob: resolve quarantines, never guesses.
    await writeFile(join(directory, 'derived', `${captured.derivedHash}.json`), JSON.stringify({ notes: null }))
    await expect(new PackageBindingStore(directory).resolve('document-a')).rejects.toBeInstanceOf(CorruptBindingError)
    expect(await new PackageBindingStore(directory).load('document-a')).toBeUndefined()
    expect((await readdir(join(directory, 'quarantine'))).some(name => name.startsWith('binding-document-a'))).toBe(true)
  })
})

describe('DocumentStore restart rebinding of derived publication state', () => {
  it('persists allocated note bindings across multi-save and restart, model byte-exact', async () => {
    const folder = await mkdtemp(join(tmpdir(), 'lexicon-derived-'))
    const bindingDirectory = join(folder, 'bindings')
    const sourceA = join(folder, 'a.docx')
    await writeFile(sourceA, notesPackage())
    const store = new DocumentStore({ bindingDirectory })
    const opened = await store.openFile(sourceA)
    const openedModel = clone(opened.model)!

    // Save 1: body edit plus a newly allocated note.
    const edit1 = addNote(opened.model, 'Brand new note')
    edit1.content[0].content[0].text = 'Body edited'
    const edit1Json = JSON.stringify(edit1)
    const pathB = join(folder, 'b.docx')
    await store.saveFile(pathB, canonicalModelHTML(edit1), { documentId: 'doc-notes', sourceFilePath: sourceA, model: edit1 })
    // The exact authored model is never mutated or re-keyed by publication.
    expect(JSON.stringify(edit1)).toBe(edit1Json)
    expect(edit1.attrs.wordNotes.footnotes.notes.find((note: any) => note.id === 'fn-new-1').noteId).toBeUndefined()

    // The binding record carries the exact authored model hash plus a derived blob.
    const record = JSON.parse(await readFile(join(bindingDirectory, 'bindings', 'doc-notes.json'), 'utf8'))
    expect(record.modelHash).toBe(hashBytes(edit1Json))
    expect(record.derivedHash).toMatch(/^[a-f0-9]{64}$/)
    const derived = JSON.parse(await readFile(join(bindingDirectory, 'derived', `${record.derivedHash}.json`), 'utf8'))
    const allocated = derived.notes.footnotes.notes.find((note: any) => note.id === 'fn-new-1')
    expect(allocated.noteId).toBeGreaterThanOrEqual(2)
    const idsB = footnoteIds(await readFile(pathB))
    expect(idsB).toContain(String(allocated.noteId))

    // Save 2 (same session): edit the newly allocated note. The allocated
    // identity must persist instead of reallocating.
    const edit2 = editNote(edit1, 'fn-new-1', 'Second revision')
    const pathC = join(folder, 'c.docx')
    await store.saveFile(pathC, canonicalModelHTML(edit2), { documentId: 'doc-notes', sourceFilePath: pathB, model: edit2 })
    const footnotesC = partMap(await readFile(pathC)).get('word/footnotes.xml')!
    expect(footnotesC.replace(/<[^>]+>/g, '')).toContain('Second revision')
    expect(footnotesC).toContain(`<w:footnote w:id="${allocated.noteId}">`)
    expect(footnoteIds(await readFile(pathC))).toEqual(idsB)

    // Restart: a fresh DocumentStore with an empty in-memory map resolves the
    // baseline and derived bindings from the app-owned store by source hash.
    const restarted = new DocumentStore({ bindingDirectory })
    const edit3 = editNote(edit2, 'fn-new-1', 'Third revision')
    const pathD = join(folder, 'd.docx')
    await restarted.saveFile(pathD, canonicalModelHTML(edit3), { documentId: 'doc-notes', sourceFilePath: pathC, model: edit3 })
    const partsC = partMap(await readFile(pathC))
    const partsD = partMap(await readFile(pathD))
    expect([...partsD.keys()].sort()).toEqual([...partsC.keys()].sort())
    // Only the authorized note part changed; body, relationships and every
    // other part are byte-identical.
    for (const [name, data] of partsC) {
      if (name === 'word/footnotes.xml') continue
      expect(partsD.get(name)).toBe(data)
    }
    expect(partsD.get('word/footnotes.xml')!.replace(/<[^>]+>/g, '')).toContain('Third revision')
    expect(partsD.get('word/footnotes.xml')).toContain(`<w:footnote w:id="${allocated.noteId}">`)

    // Existing imported note saved twice, once across another restart.
    const edit4 = editNote(edit3, 'fn-word-footnote-1', 'Imported edit one')
    const pathE = join(folder, 'e.docx')
    await restarted.saveFile(pathE, canonicalModelHTML(edit4), { documentId: 'doc-notes', sourceFilePath: pathD, model: edit4 })
    const restartedAgain = new DocumentStore({ bindingDirectory })
    const edit5 = editNote(edit4, 'fn-word-footnote-1', 'Imported edit two')
    const pathF = join(folder, 'f.docx')
    await restartedAgain.saveFile(pathF, canonicalModelHTML(edit5), { documentId: 'doc-notes', sourceFilePath: pathE, model: edit5 })
    const footnotesF = partMap(await readFile(pathF)).get('word/footnotes.xml')!
    expect(footnotesF.replace(/<[^>]+>/g, '')).toContain('Imported edit two')
    expect(footnotesF).toContain('<w:footnote w:id="1">')
    expect(footnotesF).toContain(`<w:footnote w:id="${allocated.noteId}">`)
    // Reopen yields the authored model exactly as last accepted.
    expect(JSON.stringify((await new DocumentStore().openFile(pathF)).model)).toBe(JSON.stringify(edit5))
  })

  it('refuses a corrupt or foreign derived blob instead of rebinding to it', async () => {
    const folder = await mkdtemp(join(tmpdir(), 'lexicon-derived-'))
    const bindingDirectory = join(folder, 'bindings')
    const sourceA = join(folder, 'a.docx')
    await writeFile(sourceA, notesPackage())
    const store = new DocumentStore({ bindingDirectory })
    const opened = await store.openFile(sourceA)
    const edit1 = addNote(opened.model, 'Brand new note')
    const pathB = join(folder, 'b.docx')
    await store.saveFile(pathB, canonicalModelHTML(edit1), { documentId: 'doc-notes', sourceFilePath: sourceA, model: edit1 })
    const recordPath = join(bindingDirectory, 'bindings', 'doc-notes.json')
    const record = JSON.parse(await readFile(recordPath, 'utf8'))

    // Corrupt derived blob: restart save refuses, binding quarantined.
    await writeFile(join(bindingDirectory, 'derived', `${record.derivedHash}.json`), '{"notes":null}')
    const corrupt = new DocumentStore({ bindingDirectory })
    const edit2 = editNote(edit1, 'fn-new-1', 'Must not publish')
    await expect(corrupt.saveFile(join(folder, 'c.docx'), canonicalModelHTML(edit2), {
      documentId: 'doc-notes', sourceFilePath: pathB, model: edit2
    })).rejects.toThrow()

    // Foreign derived blob: a hash-valid record pointing at another
    // document's derived state resolves, but export refuses the mismatch.
    const otherStore = new DocumentStore({ bindingDirectory })
    const otherSource = join(folder, 'other.docx')
    await writeFile(otherSource, notesPackage())
    const otherOpened = await otherStore.openFile(otherSource)
    const otherEdit = addNote(otherOpened.model, 'Other note')
    const otherPath = join(folder, 'other-out.docx')
    await otherStore.saveFile(otherPath, canonicalModelHTML(otherEdit), {
      documentId: 'doc-other', sourceFilePath: otherSource, model: otherEdit })
    const otherRecord = JSON.parse(await readFile(join(bindingDirectory, 'bindings', 'doc-other.json'), 'utf8'))
    const { checksum: _drop, ...core } = record
    const foreign = { ...core, derivedHash: otherRecord.derivedHash, derivedRef: otherRecord.derivedRef, derivedBytes: otherRecord.derivedBytes }
    await writeFile(recordPath, JSON.stringify({ ...foreign, checksum: hashJson(foreign) }))
    const restarted = new DocumentStore({ bindingDirectory })
    // The foreign blob fails closed: either the authored-baseline
    // correspondence check or the source-package checksum enforcement.
    await expect(restarted.saveFile(join(folder, 'd.docx'), canonicalModelHTML(edit2), {
      documentId: 'doc-notes', sourceFilePath: pathB, model: edit2
    })).rejects.toThrow(/Derived Word note bindings do not match|Word note source does not match/)
  })
})
