import { describe, expect, it } from 'vitest'
import { mkdtemp, readFile, writeFile, readdir, copyFile, unlink, mkdir } from 'fs/promises'
import { existsSync } from 'fs'
import { tmpdir } from 'os'
import { join, dirname } from 'path'
import { OoxmlPackage } from '../../src/main/ooxml/package-store'
import {
  PublicationJournal, journalDirectoryFor, ForeignPublicationError, CorruptPublicationError,
  type PublicationStage
} from '../../src/main/ooxml/publication-journal'
import { hashBytes } from '../../src/main/ooxml/publication-receipt'
import { writeZipParts } from '../../src/main/ooxml-zip'
import { saveWithSidecar, sidecarPath } from '../../src/main/document-sidecar'
import { canonicalModelHTML } from '../../src/main/canonical-model'
import { DocumentStore } from '../../src/main/document-store'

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

const model = { type: 'doc', content: [{ type: 'paragraph', content: [{ type: 'text', text: 'saved' }] }] }
const modelHash = hashBytes(JSON.stringify(model))
const sourceHash = hashBytes('captured-original-source')
const destination = async () => join(await mkdtemp(join(tmpdir(), 'lexicon-publish-')), 'document.docx')

/** Real sidecar publication through the existing staged pending/final writer. */
const sidecarPublisher = (path: string, pkg: OoxmlPackage) => () =>
  saveWithSidecar(path, pkg.original(), canonicalModelHTML(model), { documentId: 'document-a', model }, async () => {})

const publish = (path: string, pkg: OoxmlPackage, onStage?: (stage: PublicationStage) => void) =>
  new PublicationJournal(path).publish({
    documentId: 'document-a', pkg, modelHash, sourcePackageHash: sourceHash,
    publishSidecar: sidecarPublisher(path, pkg), onStage
  })

describe('recoverable package publication', () => {
  it('recovers an interrupted verified replacement of the current destination', async () => {
    const path = await destination(), old = fixturePackage('old'), next = fixturePackage('next')
    await publish(path, old)
    const input = { documentId: 'document-a', pkg: next, modelHash, sourcePackageHash: old.hash,
      exclusiveDestination: false, expectedDestinationHash: old.hash, publishSidecar: sidecarPublisher(path, next) }
    await expect(new PublicationJournal(path).publish({ ...input, onStage: stage => {
      if (stage === 'package-staged') throw new Error('replacement crash')
    } })).rejects.toThrow('replacement crash')
    expect(await readFile(path)).toEqual(old.original())
    expect((await new PublicationJournal(path).recover('document-a')).status).toBe('needs-sidecar')
    expect(await readFile(path)).toEqual(next.original())
    const receipt = await new PublicationJournal(path).publish(input)
    expect(receipt.journalSequence).toBe(2)
  })
  it('refuses a destination changed between replacement preparation and publication', async () => {
    const path = await destination(), old = fixturePackage('old'), next = fixturePackage('next'), foreign = fixturePackage('foreign')
    await publish(path, old)
    await expect(new PublicationJournal(path).publish({
      documentId: 'document-a', pkg: next, modelHash, sourcePackageHash: old.hash,
      exclusiveDestination: false, expectedDestinationHash: old.hash, publishSidecar: sidecarPublisher(path, next),
      onStage: async stage => { if (stage === 'package-staged') await writeFile(path, foreign.original()) }
    })).rejects.toThrow('changed since opening')
    expect(await readFile(path)).toEqual(foreign.original())
    expect((await new PublicationJournal(path).recover('document-a')).status).toBe('quarantined')
    expect(await readFile(path)).toEqual(foreign.original())
  })
  it('promotes verified replacement metadata over the previous sidecar after a crash', async () => {
    const path = await destination(), old = fixturePackage('old'), next = fixturePackage('next')
    await publish(path, old)
    await expect(new PublicationJournal(path).publish({
      documentId: 'document-a', pkg: next, modelHash, sourcePackageHash: old.hash,
      exclusiveDestination: false, expectedDestinationHash: old.hash,
      publishSidecar: () => saveWithSidecar(path, next.original(), canonicalModelHTML(model),
        { documentId: 'document-a', model }, async () => { throw new Error('sidecar replacement crash') })
    })).rejects.toThrow('sidecar replacement crash')
    expect((await new PublicationJournal(path).recover('document-a')).status).toBe('committed')
    expect((await new DocumentStore().openFile(path)).model).toEqual(model)
  })
  it('publishes package and sidecar with a durable receipt holding separate hashes', async () => {
    const path = await destination()
    const pkg = fixturePackage('published')
    const receipt = await publish(path, pkg)
    expect(receipt.packageHash).toBe(pkg.hash)
    expect(receipt.modelHash).toBe(modelHash)
    expect(receipt.sourcePackageHash).toBe(sourceHash)
    expect(new Set([receipt.packageHash, receipt.modelHash, receipt.sourcePackageHash]).size).toBe(3)
    expect(await readFile(path)).toEqual(pkg.original())
    const opened = await new DocumentStore().openFile(path)
    expect(opened.model).toEqual(model)
    // Restart-proof: a fresh journal instance replays the committed receipt.
    const recovered = await new PublicationJournal(path).recover('document-a')
    expect(recovered).toMatchObject({ status: 'committed', replayed: true })
    if (recovered.status === 'committed') expect(recovered.receipt).toEqual(receipt)
    // A byte-identical replay publish is a no-op returning the same receipt.
    expect(await publish(path, pkg)).toEqual(receipt)
  })
  it('refuses to overwrite a foreign destination package', async () => {
    const path = await destination()
    const foreignBytes = fixturePackage('someone-else').original()
    await writeFile(path, foreignBytes)
    await expect(publish(path, fixturePackage('mine'))).rejects.toBeInstanceOf(ForeignPublicationError)
    expect(await readFile(path)).toEqual(foreignBytes)
  })
  it('recovers a crash after the package stage by resuming publication', async () => {
    const path = await destination()
    const pkg = fixturePackage('resumed')
    await expect(publish(path, pkg, stage => {
      if (stage === 'package-staged') throw new Error('simulated crash')
    })).rejects.toThrow('simulated crash')
    expect(existsSync(path)).toBe(false)
    // Restart: recovery finishes the package write but cannot invent the sidecar.
    const recovered = await new PublicationJournal(path).recover('document-a')
    expect(recovered.status).toBe('needs-sidecar')
    expect(await readFile(path)).toEqual(pkg.original())
    // Re-running the same save resumes from the journaled stage and commits.
    const receipt = await publish(path, pkg)
    expect(receipt.packageHash).toBe(pkg.hash)
    expect((await new DocumentStore().openFile(path)).model).toEqual(model)
  })
  it('recovers a crash during sidecar publication from the staged pending sidecar', async () => {
    const path = await destination()
    const pkg = fixturePackage('interrupted')
    await expect(new PublicationJournal(path).publish({
      documentId: 'document-a', pkg, modelHash, sourcePackageHash: sourceHash,
      publishSidecar: () => saveWithSidecar(path, pkg.original(), canonicalModelHTML(model),
        { documentId: 'document-a', model }, async () => { throw new Error('simulated crash') })
    })).rejects.toThrow('simulated crash')
    expect(existsSync(`${sidecarPath(path)}.pending`)).toBe(true)
    expect(existsSync(sidecarPath(path))).toBe(false)
    const recovered = await new PublicationJournal(path).recover('document-a')
    expect(recovered).toMatchObject({ status: 'committed', replayed: false })
    const opened = await new DocumentStore().openFile(path)
    expect(opened.model).toEqual(model)
    expect(opened.documentId).toBe('document-a')
  })
  it('replays recovery idempotently after it already committed', async () => {
    const path = await destination()
    const pkg = fixturePackage('stable')
    const first = await publish(path, pkg)
    const again = await new PublicationJournal(path).recover('document-a')
    expect(again).toMatchObject({ status: 'committed', replayed: true })
    const third = await new PublicationJournal(path).recover('document-a')
    expect(third).toMatchObject({ status: 'committed', replayed: true })
    if (again.status === 'committed' && third.status === 'committed') {
      expect(third.receipt).toEqual(again.receipt)
      expect(again.receipt).toEqual(first)
    }
  })
  it('quarantines a journal belonging to a foreign document instead of resuming it', async () => {
    const path = await destination()
    const pkg = fixturePackage('interrupted')
    await expect(publish(path, pkg, stage => {
      if (stage === 'package-published') throw new Error('simulated crash')
    })).rejects.toThrow('simulated crash')
    // A different document attempts to save to the same destination.
    await expect(new PublicationJournal(path).publish({
      documentId: 'document-b', pkg, modelHash, sourcePackageHash: sourceHash,
      publishSidecar: sidecarPublisher(path, pkg)
    })).rejects.toBeInstanceOf(ForeignPublicationError)
    expect(existsSync(journalDirectoryFor(path))).toBe(false)
    expect((await readdir(dirname(path))).some(name => name.includes('.publish.quarantine-'))).toBe(true)
    const recovered = await new PublicationJournal(path).recover('document-b')
    expect(recovered.status).toBe('none')
  })
  it('quarantines a stale interrupted attempt when the package changed', async () => {
    const path = await destination()
    await expect(publish(path, fixturePackage('first'), stage => {
      if (stage === 'package-staged') throw new Error('simulated crash')
    })).rejects.toThrow('simulated crash')
    await expect(publish(path, fixturePackage('second'))).rejects.toBeInstanceOf(CorruptPublicationError)
    expect(existsSync(journalDirectoryFor(path))).toBe(false)
  })
  it('quarantines a corrupt journal manifest without touching the destination', async () => {
    const path = await destination()
    const pkg = fixturePackage('kept')
    await publish(path, pkg)
    const before = await readFile(path)
    const record = JSON.parse(await readFile(join(journalDirectoryFor(path), 'journal.json'), 'utf8'))
    record.packageHash = record.modelHash // Tamper: checksum mismatch.
    await writeFile(join(journalDirectoryFor(path), 'journal.json'), JSON.stringify(record))
    const recovered = await new PublicationJournal(path).recover('document-a')
    expect(recovered.status).toBe('quarantined')
    expect(await readFile(path)).toEqual(before)
    expect((await new DocumentStore().openFile(path)).model).toEqual(model)
  })
  it('quarantines an interrupted attempt whose staged package was corrupted', async () => {
    const path = await destination()
    const pkg = fixturePackage('damaged')
    await expect(publish(path, pkg, stage => {
      if (stage === 'package-staged') throw new Error('simulated crash')
    })).rejects.toThrow('simulated crash')
    await writeFile(join(journalDirectoryFor(path), 'package.staged'), fixturePackage('other').original())
    const recovered = await new PublicationJournal(path).recover('document-a')
    expect(recovered.status).toBe('quarantined')
    expect(existsSync(path)).toBe(false) // Corrupt bytes were never published.
  })
  it('quarantines a committed journal whose destination was replaced', async () => {
    const path = await destination()
    await publish(path, fixturePackage('original'))
    await writeFile(path, fixturePackage('replaced-externally').original())
    const recovered = await new PublicationJournal(path).recover('document-a')
    expect(recovered.status).toBe('quarantined')
  })
  it('re-verifies sidecar hashes and the canonical projection instead of trusting claims', async () => {
    const path = await destination()
    const pkg = fixturePackage('verify-me')
    await expect(publish(path, pkg, stage => {
      if (stage === 'package-published') throw new Error('simulated crash')
    })).rejects.toThrow('simulated crash')
    // A staged sidecar whose claimed hashes do not match its real content.
    const pending = `${sidecarPath(path)}.pending`
    const forged = {
      format: 'lexicon-document-sidecar', version: 2, documentId: 'document-a',
      fileHash: pkg.hash, htmlHash: hashBytes('<p>real</p>'), html: '<p>forged</p>',
      model, modelHash, updatedAt: new Date().toISOString()
    }
    await writeFile(pending, JSON.stringify(forged))
    const recovered = await new PublicationJournal(path).recover('document-a')
    expect(recovered.status).toBe('quarantined')
    expect(JSON.parse(await readFile(pending, 'utf8')).html).toBe('<p>forged</p>') // Preserved, not promoted.
    expect(existsSync(sidecarPath(path))).toBe(false)
  })
  it('refuses a staged sidecar whose model claim does not match the journaled model', async () => {
    const path = await destination()
    const pkg = fixturePackage('model-check')
    await expect(publish(path, pkg, stage => {
      if (stage === 'package-published') throw new Error('simulated crash')
    })).rejects.toThrow('simulated crash')
    const foreignModel = { type: 'doc', content: [{ type: 'paragraph', content: [{ type: 'text', text: 'other' }] }] }
    const html = canonicalModelHTML(foreignModel)
    const pending = `${sidecarPath(path)}.pending`
    await writeFile(pending, JSON.stringify({
      format: 'lexicon-document-sidecar', version: 2, documentId: 'document-a',
      fileHash: pkg.hash, htmlHash: hashBytes(html), html,
      model: foreignModel, modelHash: hashBytes(JSON.stringify(foreignModel)), updatedAt: new Date().toISOString()
    }))
    const recovered = await new PublicationJournal(path).recover('document-a')
    expect(recovered.status).toBe('quarantined') // Internally consistent but not this publication's model.
    expect(existsSync(sidecarPath(path))).toBe(false)
    expect(existsSync(pending)).toBe(true) // Foreign staged bytes are preserved.
  })
  it('never promotes a pending sidecar over an unrecognized or foreign final sidecar', async () => {
    const path = await destination()
    const pkg = fixturePackage('protected')
    await expect(publish(path, pkg, stage => {
      if (stage === 'package-published') throw new Error('simulated crash')
    })).rejects.toThrow('simulated crash')
    // Unrecognized bytes at the final sidecar path (user-owned, future version, ...).
    await writeFile(sidecarPath(path), 'user-owned unrecognized metadata')
    const recovered = await new PublicationJournal(path).recover('document-a')
    expect(recovered.status).toBe('quarantined')
    expect(await readFile(sidecarPath(path), 'utf8')).toBe('user-owned unrecognized metadata')
    // A fully valid but foreign-document sidecar is preserved exactly the same way.
    const other = await destination()
    const otherPkg = fixturePackage('other')
    await new PublicationJournal(other).publish({
      documentId: 'document-b', pkg: otherPkg, modelHash, sourcePackageHash: sourceHash,
      publishSidecar: () => saveWithSidecar(other, otherPkg.original(), canonicalModelHTML(model),
        { documentId: 'document-b', model }, async () => {})
    })
    const second = await destination()
    const secondPkg = fixturePackage('protected-too')
    await expect(publish(second, secondPkg, stage => {
      if (stage === 'package-published') throw new Error('simulated crash')
    })).rejects.toThrow('simulated crash')
    await copyFile(sidecarPath(other), sidecarPath(second))
    const again = await new PublicationJournal(second).recover('document-a')
    expect(again.status).toBe('quarantined')
    expect(JSON.parse(await readFile(sidecarPath(second), 'utf8')).documentId).toBe('document-b')
  })
  it('revalidates destination and sidecar before replaying a committed receipt', async () => {
    const path = await destination()
    const pkg = fixturePackage('replay-check')
    const receipt = await publish(path, pkg)
    // Altered destination bytes: a cached receipt must not vouch for them.
    await writeFile(path, fixturePackage('swapped').original())
    await expect(publish(path, pkg)).rejects.toBeInstanceOf(ForeignPublicationError)
    expect(existsSync(journalDirectoryFor(path))).toBe(false) // Journal quarantined.
    // Altered sidecar bytes: committed recovery must refuse too.
    const second = await destination()
    await publish(second, fixturePackage('intact'))
    const sidecar = JSON.parse(await readFile(sidecarPath(second), 'utf8'))
    sidecar.html = '<p>tampered</p>' // htmlHash no longer matches real HTML.
    await writeFile(sidecarPath(second), JSON.stringify(sidecar))
    const recovered = await new PublicationJournal(second).recover('document-a')
    expect(recovered.status).toBe('quarantined')
    expect(JSON.parse(await readFile(sidecarPath(second), 'utf8')).html).toBe('<p>tampered</p>')
    void receipt
  })
  it('reports committed recovery as failed when the final sidecar disappeared', async () => {
    const path = await destination()
    await publish(path, fixturePackage('lost-sidecar'))
    await unlink(sidecarPath(path))
    await unlink(`${sidecarPath(path)}.pending`).catch(() => {})
    const recovered = await new PublicationJournal(path).recover('document-a')
    expect(recovered.status).toBe('quarantined')
  })
  it('refuses a stale retry whose model or source hash drifted from the journal', async () => {
    const path = await destination()
    const pkg = fixturePackage('same-package')
    await expect(publish(path, pkg, stage => {
      if (stage === 'package-staged') throw new Error('simulated crash')
    })).rejects.toThrow('simulated crash')
    let sidecarCalled = false
    await expect(new PublicationJournal(path).publish({
      documentId: 'document-a', pkg, modelHash: hashBytes('a-newer-model-revision'),
      sourcePackageHash: sourceHash,
      publishSidecar: async () => { sidecarCalled = true }
    })).rejects.toBeInstanceOf(CorruptPublicationError)
    expect(sidecarCalled).toBe(false) // The mismatching callback was never invoked.
    expect(existsSync(journalDirectoryFor(path))).toBe(false) // Quarantined, destination untouched.
    expect(existsSync(path)).toBe(false)
    // Same protection when the source package hash drifts instead.
    const second = await destination()
    await expect(publish(second, pkg, stage => {
      if (stage === 'package-staged') throw new Error('simulated crash')
    })).rejects.toThrow('simulated crash')
    await expect(new PublicationJournal(second).publish({
      documentId: 'document-a', pkg, modelHash, sourcePackageHash: hashBytes('a-different-source'),
      publishSidecar: async () => { sidecarCalled = true }
    })).rejects.toBeInstanceOf(CorruptPublicationError)
    expect(sidecarCalled).toBe(false)
    expect(existsSync(journalDirectoryFor(second))).toBe(false)
  })
  it('refuses impostor journal entries and unsafe scoped directories', async () => {
    // Journal directory replaced by a regular file: no writes follow it.
    const path = await destination()
    await writeFile(journalDirectoryFor(path), 'impostor')
    const recovered = await new PublicationJournal(path).recover('document-a')
    expect(recovered.status).toBe('quarantined')
    await writeFile(journalDirectoryFor(path), 'impostor') // The impostor was quarantined; place it again.
    await expect(publish(path, fixturePackage('x'))).rejects.toBeInstanceOf(CorruptPublicationError)
    // Journal record replaced by a directory: bounded reads reject non-files.
    const second = await destination()
    await publish(second, fixturePackage('guarded'))
    await unlink(join(journalDirectoryFor(second), 'journal.json'))
    await mkdir(join(journalDirectoryFor(second), 'journal.json'))
    expect((await new PublicationJournal(second).recover('document-a')).status).toBe('quarantined')
    // A corrupt or oversized staged package is never published during recovery.
    const third = await destination()
    const pkg = fixturePackage('staged-guard')
    await expect(publish(third, pkg, stage => {
      if (stage === 'package-staged') throw new Error('simulated crash')
    })).rejects.toThrow('simulated crash')
    await unlink(join(journalDirectoryFor(third), 'package.staged'))
    await mkdir(join(journalDirectoryFor(third), 'package.staged'))
    const thirdRecovery = await new PublicationJournal(third).recover('document-a')
    expect(thirdRecovery.status).toBe('quarantined')
    expect(existsSync(third)).toBe(false)
  })
  it('refuses mismatched identities and enforces record size bounds', async () => {
    const path = await destination()
    await publish(path, fixturePackage('bounded'))
    await writeFile(join(journalDirectoryFor(path), 'journal.json'), 'x'.repeat(17 * 1024))
    const recovered = await new PublicationJournal(path).recover('document-a')
    expect(recovered.status).toBe('quarantined')
    const fresh = await destination()
    await expect(new PublicationJournal(fresh).publish({
      documentId: '../escape', pkg: fixturePackage('x'), modelHash,
      sourcePackageHash: sourceHash, publishSidecar: async () => {}
    })).rejects.toThrow()
    expect(existsSync(fresh)).toBe(false)
  })
})
