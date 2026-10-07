import { describe, expect, it } from 'vitest'
import { mkdtemp, readFile, writeFile } from 'fs/promises'
import { join } from 'path'
import { tmpdir } from 'os'
import { DocumentStore } from '../../src/main/document-store'

describe('document save safety', () => {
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
})
