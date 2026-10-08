import { describe, it, expect } from 'vitest'
import { mkdtemp, readFile, writeFile } from 'fs/promises'
import { tmpdir } from 'os'
import { join } from 'path'
import { DocumentStore } from '../../src/main/document-store'
import { exportDocx } from '../../src/main/docx-export'
import { analyzeDocxPackage } from '../../src/main/ooxml-preservation'

const model = { type: 'doc', content: [{ type: 'paragraph', content: [{ type: 'text', text: 'edited' }] }] }

describe('Word source preservation integration', () => {
  async function fixture() {
    const root = await mkdtemp(join(tmpdir(), 'lexicon-word-source-'))
    const source = join(root, 'original.docx')
    const target = join(root, 'copy.docx')
    const bytes = Buffer.from(await exportDocx('<p>original</p>'))
    await writeFile(source, bytes)
    const store = new DocumentStore()
    const opened = await store.openFile(source)
    const capturedModel = structuredClone(opened.model!) as any
    capturedModel.content[0].content = [{ type: 'text', text: 'edited' }]
    return { store, source, target, bytes, capturedModel }
  }
  it('exports a preserved copy without changing the selected original', async () => {
    const { store, source, target, bytes, capturedModel } = await fixture()
    await store.saveFile(target, '<p>ignored</p>', { documentId: 'word', sourceFilePath: source, model: capturedModel })
    expect(await readFile(source)).toEqual(bytes)
    expect(analyzeDocxPackage(await readFile(target)).mergeable).toBe(true)
    expect((await store.openFile(target)).model).toEqual(capturedModel)
  })
  it('refuses overwrite and source changes instead of losing Word data', async () => {
    const { store, source, target, bytes } = await fixture()
    const snapshot = { documentId: 'word', sourceFilePath: source, model }
    await expect(store.saveFile(source, '', snapshot)).rejects.toThrow('overwrite')
    expect(await readFile(source)).toEqual(bytes)
    await writeFile(source, Buffer.from(await exportDocx('<p>external change</p>')))
    await expect(store.saveFile(target, '', snapshot)).rejects.toThrow('changed since opening')
  })
})
