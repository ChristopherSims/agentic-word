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
  it('refuses unrelated overwrite and source changes instead of losing Word data', async () => {
    const { store, source, target, bytes } = await fixture()
    const snapshot = { documentId: 'word', sourceFilePath: source, model }
    await writeFile(target, bytes)
    await expect(store.saveFile(target, '', snapshot)).rejects.toThrow('overwrite')
    expect(await readFile(source)).toEqual(bytes)
    await writeFile(source, Buffer.from(await exportDocx('<p>external change</p>')))
    await expect(store.saveFile(join(target, '..', 'new.docx'), '', snapshot)).rejects.toThrow('changed since opening')
  })
  it('saves edits repeatedly to the first saved copy and after reopening it', async () => {
    const { store, source, target, bytes, capturedModel } = await fixture()
    await store.saveFile(target, '', { documentId: 'word', sourceFilePath: source, model: capturedModel })
    capturedModel.content[0].content[0].text = 'second edit'
    const second = await store.saveFile(target, '', { documentId: 'word', sourceFilePath: target, model: capturedModel })
    expect(second?.journalSequence).toBe(2)
    expect((await store.openFile(target)).model).toEqual(capturedModel)
    const reopened = new DocumentStore()
    const opened = await reopened.openFile(target)
    const thirdModel = structuredClone(opened.model!) as any
    thirdModel.content[0].content[0].text = 'third edit'
    await reopened.saveFile(target, '', { documentId: 'word', sourceFilePath: target, model: thirdModel })
    expect((await reopened.openFile(target)).model).toEqual(thirdModel)
    expect(await readFile(source)).toEqual(bytes)
  })
  it('refuses external changes when saving the current source in place', async () => {
    const { store, source, capturedModel } = await fixture()
    const foreign = Buffer.from(await exportDocx('<p>external edit</p>'))
    await writeFile(source, foreign)
    await expect(store.saveFile(source, '', { documentId: 'word', sourceFilePath: source, model: capturedModel }))
      .rejects.toThrow('changed since opening')
    expect(await readFile(source)).toEqual(foreign)
  })
})
