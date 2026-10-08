// A real LibreOffice render, using generated documents and a separate profile.
import { Document, Packer, Paragraph, TextRun, Table, TableRow, TableCell, Header, Footer, AlignmentType, WidthType } from 'docx'
import { mkdtempSync, writeFileSync, readFileSync, mkdirSync, existsSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { spawnSync } from 'node:child_process'
import assert from 'node:assert/strict'

const args = process.argv.slice(2)
const option = name => { const index = args.indexOf(name); return index >= 0 ? args[index + 1] : undefined }
const soffice = option('--soffice') ?? (process.platform === 'win32' ? 'C:\\Program Files\\LibreOffice\\program\\soffice.com' : 'soffice')
const root = option('--output') ? resolve(option('--output')) : mkdtempSync(join(tmpdir(), 'lexicon-word-render-'))
mkdirSync(root, { recursive: true })
const paragraph = text => new Paragraph({ children: [new TextRun(text)] })
const cell = text => new TableCell({ width: { size: 4500, type: WidthType.DXA }, children: [paragraph(text)] })
const document = new Document({
  sections: [{
    properties: { page: { size: { width: 11906, height: 16838 }, margin: { top: 1440, bottom: 1440, left: 1440, right: 1440 } } },
    headers: { default: new Header({ children: [paragraph('Lexicon rendering test header')] }) },
    footers: { default: new Footer({ children: [new Paragraph({ alignment: AlignmentType.CENTER, children: [new TextRun('Rendering test footer')] })] }) },
    children: [
      new Paragraph({ children: [new TextRun({ text: 'LibreOffice renderer verification', bold: true })] }),
      paragraph('Unicode: Résumé, 世界. This is a generated test document, not a user document.'),
      new Table({ width: { size: 9000, type: WidthType.DXA }, columnWidths: [4500, 4500],
        rows: [new TableRow({ children: [cell('Cell one'), cell('Cell two')] })] }),
      new Paragraph({ pageBreakBefore: true, children: [new TextRun('Second rendering-test page')] })
    ]
  }]
})
const source = join(root, 'renderer-check.docx'), pdf = join(root, 'renderer-check.pdf')
assert.equal(existsSync(pdf), false, 'Refusing to overwrite an existing rendered PDF')
writeFileSync(source, await Packer.toBuffer(document), { flag: 'wx' })
const profile = mkdtempSync(join(root, 'profile-'))
const result = spawnSync(soffice, [`-env:UserInstallation=${pathToFileURL(profile).href}`,
  '--headless', '--nologo', '--nodefault', '--norestore', '--convert-to', 'pdf', '--outdir', root, source],
{ encoding: 'utf8', windowsHide: true, timeout: 60000 })
assert.equal(result.error, undefined, 'LibreOffice failed to start')
assert.equal(result.status, 0, 'LibreOffice failed to render')
const bytes = readFileSync(pdf)
assert.equal(bytes.subarray(0, 5).toString(), '%PDF-', 'Rendered output is not PDF')
const pages = bytes.toString('latin1').match(/\/Type\s*\/Page\b/g)?.length ?? 0
assert.equal(pages, 2, 'Explicit page break did not produce two pages')
console.log(`PASS: real LibreOffice rendered a generated DOCX into ${pages} PDF pages`)
console.log(`Render output: ${pdf}`)
// Retain owned artifacts for visual/text inspection, not a claimed fidelity score.
