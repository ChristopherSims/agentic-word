import { build } from 'esbuild'
import { Document, Packer, Paragraph, TextRun, Header } from 'docx'
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { spawnSync } from 'node:child_process'
import assert from 'node:assert/strict'

const repo = resolve(import.meta.dirname, '..')
mkdirSync(join(repo, 'tmp'), { recursive: true })
const root = mkdtempSync(join(repo, 'tmp', 'word-authoring-render-'))
const modulePath = join(root, 'word-authoring.mjs')
await build({ stdin: { contents: "export { importWordFidelity, exportWordFidelity } from './src/main/word-fidelity'; export { readZipParts } from './src/main/ooxml-zip'; export { GitHistoryStore } from './src/main/git-history-store';",
  resolveDir: repo, loader: 'ts' }, outfile: modulePath, bundle: true, platform: 'node', format: 'esm', packages: 'external' })
const { importWordFidelity, exportWordFidelity, readZipParts, GitHistoryStore } = await import(pathToFileURL(modulePath).href)
const bytes = await Packer.toBuffer(new Document({ sections: [{
  headers: { default: new Header({ children: [new Paragraph('Preserved authoring-test header')] }) },
  children: [new Paragraph({ children: [new TextRun({ text: 'Source-bound bold and italic authoring', bold: true })] }),
    new Paragraph('Unchanged paragraph and package properties.')]
}] }))
const baseline = importWordFidelity(bytes)
const model = structuredClone(baseline)
model.content[0].content[0].marks.push({ type: 'italic' })
const edited = exportWordFidelity(bytes, baseline, model)
for (const part of readZipParts(bytes).filter(part => part.name !== 'word/document.xml')) {
  assert.deepEqual(readZipParts(edited).find(next => next.name === part.name)?.data, part.data,
    `Unedited package part changed: ${part.name}`)
}
const history = new GitHistoryStore(join(root, 'archive'))
const archived = await history.archiveWordSource(bytes, baseline)
const recovered = new GitHistoryStore(join(root, 'archive')).readWordSourceArchive(archived.ref)
assert.deepEqual(recovered.bytes, bytes)
const fsck = spawnSync('git', ['--git-dir', history.repositoryPath, 'fsck', '--full'], { encoding: 'utf8', windowsHide: true })
assert.equal(fsck.status, 0)
writeFileSync(join(root, 'original.docx'), recovered.bytes, { flag: 'wx' })
const source = join(root, 'authored.docx')
writeFileSync(source, edited, { flag: 'wx' })
const profile = mkdtempSync(join(root, 'profile-'))
const executable = process.platform === 'win32' ? 'C:\\Program Files\\LibreOffice\\program\\soffice.com' : 'soffice'
const result = spawnSync(executable, [`-env:UserInstallation=${pathToFileURL(profile).href}`, '--headless', '--nologo',
  '--nodefault', '--norestore', '--convert-to', 'pdf', '--outdir', root, source],
{ encoding: 'utf8', windowsHide: true, timeout: 60000 })
assert.equal(result.error, undefined)
assert.equal(result.status, 0)
const pdf = join(root, 'authored.pdf')
assert.equal(readFileSync(pdf).subarray(0, 5).toString(), '%PDF-')
console.log('PASS: actual DOCX original/baseline retained independently in Git, recovered exactly, and native fsck passed')
console.log('PASS: source-bound authored run marks preserve other package parts and render with real LibreOffice')
console.log(`Render output: ${pdf}`)
