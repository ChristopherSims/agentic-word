import { describe, expect, it } from 'vitest'
import { mkdtemp, readFile, writeFile } from 'fs/promises'
import { join } from 'path'
import { tmpdir } from 'os'
import { DocumentStore } from '../../src/main/document-store'
import { importWordFidelity } from '../../src/main/word-fidelity'

describe('document save safety', () => {
  it('writes editable plain text, escapes literal markup on reopen and refuses fake PDF bytes', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'lexicon-formats-'))
    const store = new DocumentStore()
    const path = join(dir, 'notes.txt')
    await store.saveFile(path, '<p>One <strong>&amp; two</strong></p><p></p><p>&lt;tag&gt;<br>four</p>')
    expect(await readFile(path, 'utf8')).toBe('One & two\n\n<tag>\nfour')
    const reopened = await store.openFile(path)
    expect(reopened.content).toBe('<p>One &amp; two<br><br>&lt;tag&gt;<br>four</p>')
    await store.saveFile(path, reopened.content)
    expect(await readFile(path, 'utf8')).toBe('One & two\n\n<tag>\nfour')
    await store.saveFile(path, '<ul><li><p>First</p></li><li><p>Second</p></li></ul><table><tr><td><p>A</p></td><td><p>B</p></td></tr></table>')
    expect(await readFile(path, 'utf8')).toBe('First\nSecond\nA\tB')
    const pdf = join(dir, 'existing.PDF')
    await writeFile(pdf, 'original')
    await expect(store.saveFile(pdf, '<p>wrong format</p>')).rejects.toThrow('Print Preview')
    expect(await readFile(pdf, 'utf8')).toBe('original')
  })
  it('never overwrites an existing DOCX package', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'lexicon-save-'))
    const path = join(dir, 'original.docx')
    await writeFile(path, 'original package')
    await expect(new DocumentStore().saveFile(path, '<p>changed</p>')).rejects.toThrow('overwrite')
    expect(await readFile(path, 'utf8')).toBe('original package')
  })
  it('refuses lossy exports and saves rich HTML atomically', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'lexicon-save-'))
    const store = new DocumentStore()
    const html = '<p><img src="https://example.com/image.png"></p>'
    await expect(store.saveFile(join(dir, 'new.docx'), html)).rejects.toThrow('embedded')
    await store.saveFile(join(dir, 'safe.html'), html)
    expect(await readFile(join(dir, 'safe.html'), 'utf8')).toBe(html)
  })
  it('keeps the legacy HTML-only fresh DOCX export but never falls back to it for a captured source', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'lexicon-save-'))
    const store = new DocumentStore()
    // Legacy compatibility boundary: a brand-new destination with no canonical
    // model and no captured package is still exported through the bounded HTML
    // subset (see DocumentStore.exportLegacyHtmlOnlyDocx), and the result is a
    // package the native importer can read back.
    const fresh = join(dir, 'fresh.docx')
    await store.saveFile(fresh, '<p>fresh <strong>html</strong></p>')
    expect((await store.openFile(fresh)).content).toContain('fresh')
    expect(JSON.stringify(importWordFidelity(await readFile(fresh)))).toContain('fresh')
    // Captured-source content never falls back to that converter: an
    // uncaptured Word source is refused instead.
    await expect(store.saveFile(join(dir, 'unbound.docx'), '<p>x</p>', {
      documentId: 'legacy-boundary', sourceFilePath: join(dir, 'gone.docx')
    })).rejects.toThrow('no longer captured')
  })
})
