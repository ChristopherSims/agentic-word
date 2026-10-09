import { describe, expect, it } from 'vitest'
import { mkdtemp, readFile, writeFile, mkdir, readdir, unlink, copyFile } from 'fs/promises'
import { existsSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import { OoxmlPackage } from '../../src/main/ooxml/package-store'
import {
  PackageBindingStore, StaleBindingError, ForeignBindingError, CorruptBindingError
} from '../../src/main/ooxml/package-binding-store'
import { createReceipt, parseReceipt, hashBytes, hashJson } from '../../src/main/ooxml/publication-receipt'
import { canonicalModelHTML } from '../../src/main/canonical-model'
import { writeZipParts } from '../../src/main/ooxml-zip'

const word = 'http://schemas.openxmlformats.org/wordprocessingml/2006/main'
const office = 'http://schemas.openxmlformats.org/officeDocument/2006/relationships'
const packageNs = 'http://schemas.openxmlformats.org/package/2006/relationships'
const contentNs = 'http://schemas.openxmlformats.org/package/2006/content-types'

const fixturePackage = (text: string): OoxmlPackage => new OoxmlPackage(writeZipParts([
  { name: '[Content_Types].xml', data: Buffer.from(
    `<Types xmlns="${contentNs}"><Override PartName="/word/document.xml" ` +
    `ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/></Types>`) },
  { name: '_rels/.rels', data: Buffer.from(
    `<Relationships xmlns="${packageNs}"><Relationship Id="rId1" Type="${office}/officeDocument" Target="word/document.xml"/></Relationships>`) },
  { name: 'word/document.xml', data: Buffer.from(
    `<w:document xmlns:w="${word}"><w:body><w:p><w:r><w:t>${text}</w:t></w:r></w:p></w:body></w:document>`) },
  { name: 'word/_rels/document.xml.rels', data: Buffer.from(`<Relationships xmlns="${packageNs}"/>`) }
]))

const model = (text: string) => ({ type: 'doc', content: [
  { type: 'paragraph', attrs: { blockId: `block-${text}` }, content: [{ type: 'text', text }] }
] })
const store = async (maxBindings?: number) =>
  new PackageBindingStore(await mkdtemp(join(tmpdir(), 'lexicon-bindings-')), maxBindings ? { maxBindings } : undefined)
const directoryOf = (bindings: PackageBindingStore) => (bindings as unknown as { directory: string }).directory
const sourceHash = hashBytes('original-source-package')

describe('restart-safe package bindings', () => {
  it('refuses capture over a foreign, future or corrupt record without overwriting it', async () => {
    const bindings = await store(), pkg = fixturePackage('guard'), baseline = model('guard')
    const record = await bindings.capture('document-a', pkg, baseline, sourceHash)
    const path = join(directoryOf(bindings), 'bindings', 'document-a.json')
    const { checksum: _checksum, ...core } = record
    const foreign = { ...core, documentId: 'document-b' }
    for (const value of [{ ...foreign, checksum: hashJson(foreign) }, { ...record, version: 99 }, { ...record, checksum: '0'.repeat(64) }]) {
      const bytes = JSON.stringify(value)
      await writeFile(path, bytes)
      await expect(bindings.capture('document-a', pkg, baseline, sourceHash)).rejects.toThrow()
      expect(await readFile(path, 'utf8')).toBe(bytes)
    }
  })
  it('captures a binding and resolves verified bytes and the exact baseline model after a restart', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'lexicon-bindings-'))
    const pkg = fixturePackage('bound')
    const baseline = model('bound')
    const source = new PackageBindingStore(directory)
    const captured = await source.capture('document-a', pkg, baseline, sourceHash)
    expect(captured.packageHash).toBe(pkg.hash)
    expect(captured.modelHash).toBe(hashBytes(JSON.stringify(baseline)))
    expect(captured.modelRef).toBe(`models/${captured.modelHash}.json`)
    // The stored model is the exact historical JSON bytes, not a rewrite.
    const storedModel = await readFile(join(directory, 'models', `${captured.modelHash}.json`), 'utf8')
    expect(storedModel).toBe(JSON.stringify(baseline))
    // Simulate a restart: a brand-new store over the same directory rebuilds
    // trusted block identities from the persisted baseline model alone.
    const reopened = new PackageBindingStore(directory)
    const resolved = await reopened.resolve('document-a', {
      packageHash: pkg.hash, modelHash: captured.modelHash, sourcePackageHash: sourceHash
    })
    expect(resolved.bytes).toEqual(pkg.original())
    expect(resolved.model).toEqual(baseline)
    expect((resolved.model.content as Array<{ attrs?: { blockId?: string } }>)[0].attrs?.blockId).toBe('block-bound')
    expect(canonicalModelHTML(resolved.model as Parameters<typeof canonicalModelHTML>[0])).toBe(canonicalModelHTML(baseline))
    expect(resolved.binding.checksum).toBe(captured.checksum)
  })
  it('refuses stale expectations and foreign source packages', async () => {
    const bindings = await store()
    const pkg = fixturePackage('bound')
    const captured = await bindings.capture('document-a', pkg, model('bound'), sourceHash)
    await expect(bindings.resolve('document-a', { packageHash: hashBytes('newer') })).rejects.toBeInstanceOf(StaleBindingError)
    await expect(bindings.resolve('document-a', { modelHash: hashBytes('newer') })).rejects.toBeInstanceOf(StaleBindingError)
    await expect(bindings.resolve('document-a', { sourcePackageHash: hashBytes('foreign') }))
      .rejects.toBeInstanceOf(ForeignBindingError)
    await expect(bindings.resolve('missing-document')).rejects.toBeInstanceOf(StaleBindingError)
    expect(await bindings.resolve('document-a', { packageHash: captured.packageHash })).toBeDefined()
  })
  it('rejects a checksummed record copied from another document identity', async () => {
    const bindings = await store()
    await bindings.capture('document-a', fixturePackage('bound'), model('bound'), sourceHash)
    const directory = directoryOf(bindings)
    // A perfectly valid record forged into another document's scope.
    await copyFile(join(directory, 'bindings', 'document-a.json'), join(directory, 'bindings', 'document-b.json'))
    await expect(bindings.load('document-b')).rejects.toBeInstanceOf(ForeignBindingError)
    expect(existsSync(join(directory, 'bindings', 'document-b.json'))).toBe(false) // Quarantined.
    expect((await readdir(join(directory, 'quarantine'))).some(name => name.startsWith('binding-document-b'))).toBe(true)
    // The original binding is unaffected.
    expect((await bindings.resolve('document-a')).binding.documentId).toBe('document-a')
  })
  it('quarantines a binding whose package blob was tampered with', async () => {
    const bindings = await store()
    const pkg = fixturePackage('bound')
    await bindings.capture('document-a', pkg, model('bound'), sourceHash)
    await writeFile(join(directoryOf(bindings), 'packages', `${pkg.hash}.docx`), fixturePackage('tampered').original())
    await expect(bindings.resolve('document-a')).rejects.toBeInstanceOf(CorruptBindingError)
    expect(await bindings.load('document-a')).toBeUndefined()
    expect((await readdir(join(directoryOf(bindings), 'quarantine'))).some(name => name.startsWith('binding-document-a'))).toBe(true)
  })
  it('quarantines a binding whose baseline model blob was tampered with or removed', async () => {
    const bindings = await store()
    const pkg = fixturePackage('bound')
    const captured = await bindings.capture('document-a', pkg, model('bound'), sourceHash)
    const modelFile = join(directoryOf(bindings), 'models', `${captured.modelHash}.json`)
    await writeFile(modelFile, JSON.stringify(model('tampered')))
    await expect(bindings.resolve('document-a')).rejects.toBeInstanceOf(CorruptBindingError)
    expect(await bindings.load('document-a')).toBeUndefined()
    // Missing model blob: also quarantined, never guessed.
    const again = await store()
    const second = await again.capture('document-b', fixturePackage('b'), model('b'), sourceHash)
    await unlink(join(directoryOf(again), 'models', `${second.modelHash}.json`))
    await expect(again.resolve('document-b')).rejects.toBeInstanceOf(CorruptBindingError)
    expect(await again.load('document-b')).toBeUndefined()
  })
  it('quarantines a corrupt or oversized binding manifest instead of loading it', async () => {
    const bindings = await store()
    const pkg = fixturePackage('bound')
    await bindings.capture('document-a', pkg, model('bound'), sourceHash)
    const recordPath = join(directoryOf(bindings), 'bindings', 'document-a.json')
    const record = JSON.parse(await readFile(recordPath, 'utf8'))
    record.packageBytes += 1 // Tamper: checksum no longer matches.
    await writeFile(recordPath, JSON.stringify(record))
    await expect(bindings.load('document-a')).rejects.toBeInstanceOf(CorruptBindingError)
    expect(existsSync(recordPath)).toBe(false)
    expect((await readdir(join(directoryOf(bindings), 'quarantine'))).length).toBe(1)
    // Oversized manifest: bounded lstat cap rejects before reading.
    await writeFile(recordPath, 'x'.repeat(17 * 1024))
    await expect(bindings.load('document-a')).rejects.toBeInstanceOf(CorruptBindingError)
    expect(existsSync(recordPath)).toBe(false)
  })
  it('validates impostor content-addressed entries instead of reusing them', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'lexicon-bindings-'))
    const bindings = new PackageBindingStore(directory)
    const pkg = fixturePackage('reuse-check')
    const baseline = model('reuse-check')
    const modelHash = hashBytes(JSON.stringify(baseline))
    // Pre-place impostor bytes under the exact names the capture will use.
    await mkdir(join(directory, 'packages'), { recursive: true })
    await mkdir(join(directory, 'models'), { recursive: true })
    await writeFile(join(directory, 'packages', `${pkg.hash}.docx`), fixturePackage('impostor').original())
    await writeFile(join(directory, 'models', `${modelHash}.json`), JSON.stringify(model('impostor')))
    await bindings.capture('document-a', pkg, baseline, sourceHash)
    const resolved = await bindings.resolve('document-a')
    expect(resolved.bytes).toEqual(pkg.original()) // Real bytes won; impostors were quarantined.
    expect(resolved.model).toEqual(baseline)
    expect((await readdir(join(directory, 'quarantine'))).filter(name => name.startsWith('impostor-')).length).toBe(2)
    // A second capture of identical content reuses the now-verified entries.
    await bindings.capture('document-b', pkg, baseline, sourceHash)
    expect((await bindings.resolve('document-b')).bytes).toEqual(pkg.original())
  })
  it('refuses unsafe directory and entry impostors without following them', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'lexicon-bindings-'))
    // A scoped subdirectory replaced by a regular file: capture refuses.
    await writeFile(join(directory, 'packages'), 'impostor')
    const bindings = new PackageBindingStore(directory)
    await expect(bindings.capture('document-a', fixturePackage('x'), model('x'), sourceHash))
      .rejects.toBeInstanceOf(CorruptBindingError)
    // A binding entry replaced by a directory: bounded reads reject non-files.
    const safe = await store()
    const pkg = fixturePackage('guarded')
    await safe.capture('document-a', pkg, model('guarded'), sourceHash)
    await unlink(join(directoryOf(safe), 'bindings', 'document-a.json'))
    await mkdir(join(directoryOf(safe), 'bindings', 'document-a.json'))
    await expect(safe.load('document-a')).rejects.toBeInstanceOf(CorruptBindingError)
    // A package blob replaced by a directory: resolve refuses and quarantines.
    const target = await store()
    const targetPkg = fixturePackage('target')
    await target.capture('document-a', targetPkg, model('target'), sourceHash)
    await unlink(join(directoryOf(target), 'packages', `${targetPkg.hash}.docx`))
    await mkdir(join(directoryOf(target), 'packages', `${targetPkg.hash}.docx`))
    await expect(target.resolve('document-a')).rejects.toBeInstanceOf(CorruptBindingError)
    expect(await target.load('document-a')).toBeUndefined()
  })
  it('sweeps orphans without deleting bytes and stays bounded', async () => {
    const bindings = await store()
    await bindings.capture('document-a', fixturePackage('a'), model('a'), sourceHash)
    await bindings.capture('document-b', fixturePackage('b'), model('b'), sourceHash)
    const directory = directoryOf(bindings)
    const orphanPackage = fixturePackage('orphan')
    const orphanModelHash = hashBytes(JSON.stringify(model('orphan')))
    await writeFile(join(directory, 'packages', `${orphanPackage.hash}.docx`), orphanPackage.original())
    await writeFile(join(directory, 'models', `${orphanModelHash}.json`), JSON.stringify(model('orphan')))
    const swept = await bindings.sweepOrphans(['document-a'])
    expect(swept.quarantined).toEqual(['document-b'])
    expect(swept.unreferencedBlobs.sort()).toEqual([orphanPackage.hash, fixturePackage('b').hash].sort())
    expect(swept.unreferencedModels.sort()).toEqual([orphanModelHash, hashBytes(JSON.stringify(model('b')))].sort())
    expect(existsSync(join(directory, 'packages', `${orphanPackage.hash}.docx`))).toBe(true) // Reported, never deleted.
    expect(existsSync(join(directory, 'models', `${orphanModelHash}.json`))).toBe(true)
    expect(await bindings.load('document-a')).toBeDefined()
  })
  it('quarantines bindings whose referenced content went missing during the sweep', async () => {
    const bindings = await store()
    const pkg = fixturePackage('gone')
    await bindings.capture('document-a', pkg, model('gone'), sourceHash)
    await unlink(join(directoryOf(bindings), 'packages', `${pkg.hash}.docx`))
    const swept = await bindings.sweepOrphans()
    expect(swept.quarantined).toEqual(['document-a'])
    expect(await bindings.load('document-a')).toBeUndefined()
    expect(swept.unreferencedBlobs).toEqual([])
  })
  it('rejects invalid identities, models, foreign hashes and over-capacity stores', async () => {
    const bindings = await store(1)
    await expect(bindings.capture('../escape', fixturePackage('x'), model('x'), sourceHash)).rejects.toThrow()
    await expect(bindings.capture('document-a', fixturePackage('x'), model('x'), 'not-a-hash')).rejects.toThrow()
    await expect(bindings.capture('document-a', fixturePackage('x'), { type: 'not-a-doc' }, sourceHash)).rejects.toThrow()
    await expect(bindings.capture('document-a', fixturePackage('x'),
      JSON.parse('{"type":"doc","content":[],"__proto__":{"polluted":true}}'), sourceHash)).rejects.toThrow('Unsafe')
    await bindings.capture('document-a', fixturePackage('x'), model('x'), sourceHash)
    await expect(bindings.capture('document-b', fixturePackage('y'), model('y'), sourceHash))
      .rejects.toThrow('capacity')
    // Re-capturing the same document is an update, not a new entry.
    await bindings.capture('document-a', fixturePackage('z'), model('z'), sourceHash)
    const updated = await bindings.resolve('document-a')
    expect(updated.bytes).toEqual(fixturePackage('z').original())
    expect(updated.model).toEqual(model('z'))
  })
  it('keeps model and package receipt hashes independent', async () => {
    const pkg = fixturePackage('same')
    const receipt = createReceipt({
      documentId: 'document-a', packageHash: pkg.hash,
      modelHash: hashBytes(JSON.stringify(model('same'))), sourcePackageHash: sourceHash, journalSequence: 3
    })
    expect(receipt.packageHash).not.toBe(receipt.modelHash)
    expect(receipt.modelHash).not.toBe(receipt.sourcePackageHash)
    const parsed = parseReceipt(JSON.stringify(receipt))
    expect(parsed).toEqual(receipt)
    const tampered = { ...receipt, journalSequence: 4 }
    expect(() => parseReceipt(JSON.stringify(tampered))).toThrow('checksum')
    expect(() => parseReceipt(JSON.stringify({ ...receipt, documentId: '../bad' }))).toThrow()
    expect(() => parseReceipt('x'.repeat(17 * 1024))).toThrow('size limit')
  })
})
