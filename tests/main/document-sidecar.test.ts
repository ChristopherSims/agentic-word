import { describe, expect, it } from 'vitest'
import { mkdtemp, readFile, writeFile, copyFile } from 'fs/promises'
import { tmpdir } from 'os'
import { join } from 'path'
import { DocumentStore } from '../../src/main/document-store'
import { saveWithSidecar, sidecarPath } from '../../src/main/document-sidecar'
import { canonicalModelHTML } from '../../src/main/canonical-model'

const fixture = async (name = 'document.html') => join(await mkdtemp(join(tmpdir(), 'lexicon-sidecar-')), name)
const model = { type: 'doc', content: [{ type: 'paragraph', content: [{ type: 'text', text: 'saved' }] }] }

describe('versioned structured sidecars', () => {
  it('saves structured data and reopens a moved file/sidecar pair', async () => {
    const path = await fixture()
    await new DocumentStore().saveFile(path, '<p>saved</p>', { documentId: 'document-a', model })
    const metadata = JSON.parse(await readFile(sidecarPath(path), 'utf8'))
    expect(metadata.version).toBe(2)
    expect(metadata.model).toEqual(model)
    const moved = await fixture()
    await copyFile(path, moved)
    await copyFile(sidecarPath(path), sidecarPath(moved))
    const opened = await new DocumentStore().openFile(moved)
    expect(opened.content).toBe('<p>saved</p>')
    expect(opened.documentId).toBe('document-a')
    expect(opened.model).toEqual(model)
  })
  it('keeps rich content alongside Markdown without changing the exported bytes', async () => {
    const path = await fixture('document.md')
    const richModel = { type: 'doc', content: [{ type: 'paragraph', content: [
      { type: 'text', text: 'saved', marks: [{ type: 'underline' }] },
      { type: 'footnoteReference', attrs: { id: '1', number: 1, content: 'Note' } }
    ] }] }
    const html = canonicalModelHTML(richModel)
    await new DocumentStore().saveFile(path, html, { documentId: 'document-a', model: richModel })
    expect(await readFile(path, 'utf8')).not.toBe(html)
    expect((await new DocumentStore().openFile(path)).content).toBe(html)
    await writeFile(path, 'changed externally')
    const opened = await new DocumentStore().openFile(path)
    expect(opened.content).toContain('changed externally')
    expect(opened.warnings?.length).toBeGreaterThan(0)
    expect(opened.documentId).toBeUndefined()
  })
  it('recovers a matching staged sidecar after interrupted publication', async () => {
    const path = await fixture()
    const html = '<p>saved</p>'
    await expect(saveWithSidecar(path, html, html, { model, documentId: 'document-a' }, async () => {
      await writeFile(path, html)
      throw new Error('simulated interruption')
    })).rejects.toThrow('interruption')
    const opened = await new DocumentStore().openFile(path)
    expect(opened.documentId).toBe('document-a')
    expect(opened.warnings).toContain('Recovered structured metadata from an interrupted save.')
  })
  it('never overwrites an unrelated or newer-version sidecar', async () => {
    const path = await fixture()
    await writeFile(path, 'original')
    await writeFile(sidecarPath(path), 'user-owned file')
    await expect(new DocumentStore().saveFile(path, '<p>new</p>')).rejects.toThrow()
    expect(await readFile(path, 'utf8')).toBe('original')
    expect(await readFile(sidecarPath(path), 'utf8')).toBe('user-owned file')
    const opened = await new DocumentStore().openFile(path)
    expect(opened.content).toBe('original')
    expect(opened.warnings?.length).toBeGreaterThan(0)
  })
  it('serializes concurrent writers so sidecars match the last saved file', async () => {
    const path = await fixture()
    await Promise.all([
      new DocumentStore().saveFile(path, '<p>first</p>'),
      new DocumentStore().saveFile(path, '<p>second</p>')
    ])
    expect((await new DocumentStore().openFile(path)).content).toBe('<p>second</p>')
    expect(JSON.parse(await readFile(sidecarPath(path), 'utf8')).html).toBe('<p>second</p>')
  })
  it('preserves newer schema versions instead of downgrading them on save', async () => {
    const path = await fixture()
    const store = new DocumentStore()
    await store.saveFile(path, '<p>original</p>')
    const metadata = JSON.parse(await readFile(sidecarPath(path), 'utf8'))
    metadata.version = 99
    const future = JSON.stringify(metadata)
    await writeFile(sidecarPath(path), future)
    await expect(store.saveFile(path, '<p>changed</p>')).rejects.toThrow('unsupported')
    expect(await readFile(path, 'utf8')).toBe('<p>original</p>')
    expect(await readFile(sidecarPath(path), 'utf8')).toBe(future)
  })
  it('rejects invalid structured models before changing the document', async () => {
    const path = await fixture()
    await writeFile(path, 'original')
    await expect(new DocumentStore().saveFile(path, '<p>new</p>', {
      model: JSON.parse('{"type":"doc","content":[],"__proto__":{"polluted":true}}')
    })).rejects.toThrow('Unsafe')
    expect(await readFile(path, 'utf8')).toBe('original')
  })
  it('opens legacy documents without requiring a companion file', async () => {
    const path = await fixture()
    await writeFile(path, '<p>legacy</p>')
    const opened = await new DocumentStore().openFile(path)
    expect(opened.content).toBe('<p>legacy</p>')
    expect(opened.warnings).toEqual([])
  })
  it('uses the canonical model rather than mismatched caller HTML for saved bytes', async () => {
    const path = await fixture()
    await new DocumentStore().saveFile(path, '<p>Ignored stale projection</p>', { model })
    expect(await readFile(path, 'utf8')).toBe('<p>saved</p>')
    expect((await new DocumentStore().openFile(path)).model).toEqual(model)
  })
  it('refuses to downgrade a canonical sidecar when no model is provided', async () => {
    const path = await fixture()
    const store = new DocumentStore()
    await store.saveFile(path, '<p>saved</p>', { model })
    await expect(store.saveFile(path, '<p>legacy replacement</p>')).rejects.toThrow('canonical')
    expect(await readFile(path, 'utf8')).toBe('<p>saved</p>')
  })
})
