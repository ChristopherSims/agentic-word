import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { mkdtempSync, rmSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import { execFileSync } from 'child_process'
import { GitHistoryStore } from '../../src/main/git-history-store'
import { hashDocumentContent } from '../../src/shared/document-hash'

let root: string
beforeEach(() => { root = mkdtempSync(join(tmpdir(), 'lexicon-word-archive-')) })
afterEach(() => rmSync(root, { recursive: true, force: true }))
describe('independent Git Word source archives', () => {
  it('retains exact original binary bytes and baseline after the source/caches disappear', async () => {
    const archive = new GitHistoryStore(root)
    const bytes = Buffer.from([0x50, 0x4b, 3, 4, 0, 0xff, 0, 0x80])
    const baseline = { type: 'doc', content: [{ type: 'paragraph', content: [{ type: 'text', text: 'Original' }] }] }
    const result = await archive.archiveWordSource(bytes, baseline)
    const git = (args: string[]) => execFileSync('git', ['--git-dir', archive.repositoryPath, ...args])
    expect(git(['show', result.ref + ':original.docx'])).toEqual(bytes)
    expect(JSON.parse(git(['show', result.ref + ':baseline.json']).toString())).toEqual(baseline)
    expect(JSON.parse(git(['show', result.ref + ':manifest.json']).toString())).toMatchObject({
      packageHash: result.packageHash, modelHash: hashDocumentContent(JSON.stringify(baseline))
    })
    expect(await new GitHistoryStore(root).archiveWordSource(bytes, baseline)).toEqual(result)
    expect(new GitHistoryStore(root).readWordSourceArchive(result.ref)).toMatchObject({ bytes, baseline, packageHash: result.packageHash })
    expect(() => archive.readWordSourceArchive('HEAD:../../escape')).toThrow('reference')
    git(['fsck', '--full'])
  })
})
