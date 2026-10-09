import { describe, expect, it } from 'vitest'
import { createHash } from 'crypto'
import { mkdtemp, readFile, writeFile, stat } from 'fs/promises'
import { tmpdir } from 'os'
import { join } from 'path'
import { DocumentStore } from '../../src/main/document-store'
import { canonicalModelHTML } from '../../src/main/canonical-model'
import { sidecarPath } from '../../src/main/document-sidecar'
import { readZipParts, writeZipParts } from '../../src/main/ooxml-zip'
import { PublicationJournal } from '../../src/main/ooxml/publication-journal'
import { OoxmlPackage } from '../../src/main/ooxml/package-store'

const hash = (bytes: Buffer | string) => createHash('sha256').update(bytes).digest('hex')
async function historicalDocument() {
  const folder = await mkdtemp(join(tmpdir(), 'lexicon-ooxml-history-'))
  const path = join(folder, 'historical.docx')
  const opaque = '<w:p><w:fldSimple w:instr="PAGE"><w:r><w:t>1</w:t></w:r></w:fldSimple></w:p>'
  const bytes = writeZipParts([
    { name: '[Content_Types].xml', data: Buffer.from('<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/></Types>') },
    { name: '_rels/.rels', data: Buffer.from('<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="main" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="word/document.xml"/></Relationships>') },
    { name: 'word/document.xml', data: Buffer.from('<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:body>' +
      '<w:p><w:r><w:rPr><w:sz w:val="26"/><w:lang w:val="en-GB"/></w:rPr><w:t>Historic</w:t></w:r></w:p>' + opaque +
      '<w:sectPr/></w:body></w:document>') },
    { name: 'word/retained.bin', data: Buffer.from('Unmodeled historical part') }
  ])
  // Deliberately omit every newer root attribute and formerly unmodeled run property.
  const model = { type: 'doc', content: [
    { type: 'paragraph', attrs: { blockId: 'historical-paragraph', wordBlock: 0 }, content: [{ type: 'text', text: 'Historic' }] },
    { type: 'wordPreservedBlock', attrs: { blockId: 'historical-field', wordBlock: 1, checksum: 'sha256:' + hash(opaque), label: 'Preserved field' } }
  ] }
  const html = canonicalModelHTML(model)
  const metadata = JSON.stringify({ format: 'lexicon-document-sidecar', version: 2, documentId: 'historical-document',
    fileHash: hash(bytes), htmlHash: hash(html), modelHash: hash(JSON.stringify(model)), model, html, updatedAt: '2025-01-01T00:00:00.000Z' })
  await writeFile(path, bytes)
  await writeFile(sidecarPath(path), metadata)
  return { folder, path, bytes, model, metadata, opaque }
}
describe('OOXML cross-workstream historical integration guards', () => {
  it('recovers missing staged package bytes before open, but blocks editing without authoritative canonical metadata', async () => {
    const original = await historicalDocument(), destination = join(original.folder, 'interrupted.docx')
    await expect(new PublicationJournal(destination).publish({
      documentId: 'historical-document', pkg: new OoxmlPackage(original.bytes),
      modelHash: hash(JSON.stringify(original.model)), sourcePackageHash: hash(original.bytes),
      publishSidecar: async () => {},
      onStage: stage => { if (stage === 'package-staged') throw new Error('simulated crash after durable staging') }
    })).rejects.toThrow(/simulated crash/)
    await expect(new DocumentStore().openFile(destination)).rejects.toThrow(/canonical metadata restored before editing/)
    expect(await readFile(destination)).toEqual(original.bytes)
  })
  it('opens original v2 serialization and publishes an exact no-op package without migrating source metadata', async () => {
    const original = await historicalDocument(), store = new DocumentStore()
    const opened = await store.openFile(original.path)
    expect(opened.documentId).toBe('historical-document')
    expect(opened.model).toEqual(original.model)
    const target = join(original.folder, 'exact-copy.docx')
    const receipt = await store.saveFile(target, opened.content, { documentId: opened.documentId!, sourceFilePath: original.path, model: opened.model! })
    expect(receipt).toMatchObject({ documentId: 'historical-document', packageHash: hash(original.bytes),
      sourcePackageHash: hash(original.bytes), modelHash: hash(JSON.stringify(original.model)) })
    expect(JSON.parse(await readFile(join(`${target}.publish`, 'receipt.json'), 'utf8'))).toEqual(receipt)
    expect(await readFile(target)).toEqual(original.bytes)
    expect(await readFile(sidecarPath(original.path), 'utf8')).toBe(original.metadata)
    expect((await new DocumentStore().openFile(target)).model).toEqual(original.model)
  })
  it('refuses an unrelated destination sidecar before publishing package or journal bytes', async () => {
    const original = await historicalDocument(), store = new DocumentStore()
    const opened = await store.openFile(original.path), target = join(original.folder, 'foreign-metadata.docx')
    await writeFile(sidecarPath(target), 'User-owned metadata, not a Lexicon sidecar')
    await expect(store.saveFile(target, opened.content, {
      documentId: opened.documentId!, sourceFilePath: original.path, model: opened.model!
    })).rejects.toThrow()
    expect(await readFile(sidecarPath(target), 'utf8')).toBe('User-owned metadata, not a Lexicon sidecar')
    await expect(stat(target)).rejects.toMatchObject({ code: 'ENOENT' })
    await expect(stat(`${target}.publish`)).rejects.toMatchObject({ code: 'ENOENT' })
  })
  it('edits old-model text after restart while retaining formerly unmodeled formatting, opaque identity and source bytes', async () => {
    const original = await historicalDocument(), store = new DocumentStore()
    const opened = await store.openFile(original.path)
    const model = structuredClone(opened.model!) as any
    model.content[0].content[0].text = 'Updated historic text'
    const target = join(original.folder, 'edited-copy.docx')
    await store.saveFile(target, canonicalModelHTML(model), { documentId: opened.documentId!, sourceFilePath: original.path, model })
    const parts = readZipParts(await readFile(target))
    const xml = parts.find(part => part.name === 'word/document.xml')!.data.toString()
    expect(xml).toContain('<w:sz w:val="26"/>')
    expect(xml).toContain('<w:lang w:val="en-GB"/>')
    expect(xml).toContain(original.opaque)
    expect(parts.find(part => part.name === 'word/retained.bin')!.data.toString()).toBe('Unmodeled historical part')
    expect((await new DocumentStore().openFile(target)).model).toEqual(model)
    expect(await readFile(original.path)).toEqual(original.bytes)
    expect(await readFile(sidecarPath(original.path), 'utf8')).toBe(original.metadata)
  })
  it('restores the exact trusted baseline from app-owned bindings without reopening or relying on a sidecar cache', async () => {
    const original = await historicalDocument(), bindingDirectory = join(original.folder, 'app-owned-bindings')
    const first = new DocumentStore({ bindingDirectory })
    const opened = await first.openFile(original.path)
    const model = structuredClone(opened.model!) as any
    model.content[0].content[0].text = 'Recovered through durable baseline'
    const restarted = new DocumentStore({ bindingDirectory }), target = join(original.folder, 'restart-copy.docx')
    const receipt = await restarted.saveFile(target, canonicalModelHTML(model), {
      documentId: opened.documentId!, sourceFilePath: original.path, model
    })
    expect(receipt?.sourcePackageHash).toBe(hash(original.bytes))
    expect((await new DocumentStore().openFile(target)).model).toEqual(model)
    expect(await readFile(original.path)).toEqual(original.bytes)
  })
})
