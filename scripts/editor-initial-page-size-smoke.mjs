// Verify the first painted Word sheet, before deferred pagination can resize it.
import { _electron } from 'playwright-core'
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import assert from 'node:assert/strict'
import AdmZip from 'adm-zip'
import { closeTestElectronWithoutSaving } from './test-electron-close.mjs'

const root = mkdtempSync(join(tmpdir(), 'lexicon-initial-page-size-'))
const W = 'http://schemas.openxmlformats.org/wordprocessingml/2006/main'
const report = { artifacts: root, checks: [], frames: [] }
function fixture(name, width, height) {
  const zip = new AdmZip()
  zip.addFile('[Content_Types].xml', Buffer.from(
    '<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">' +
    '<Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>' +
    '<Default Extension="xml" ContentType="application/xml"/>' +
    '<Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/></Types>'))
  zip.addFile('_rels/.rels', Buffer.from(
    '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">' +
    '<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="word/document.xml"/></Relationships>'))
  zip.addFile('word/document.xml', Buffer.from(
    `<w:document xmlns:w="${W}"><w:body><w:p><w:r><w:t>${name}</w:t></w:r></w:p>` +
    `<w:sectPr><w:pgSz w:w="${width}" w:h="${height}"/><w:pgMar w:top="1440" w:right="1440" w:bottom="1440" w:left="1440"/></w:sectPr>` +
    '</w:body></w:document>'))
  const path = join(root, `${name}.docx`)
  zip.writeZip(path)
  return { path, name, width, height }
}

let app
try {
  app = await _electron.launch({
    executablePath: resolve('node_modules/electron/dist/electron.exe'),
    args: [resolve('out/main/index.js')],
    env: { ...process.env, LEXICON_USER_DATA_DIR: join(root, 'profile') },
    timeout: 60000
  })
  const page = await app.firstWindow()
  await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].setSize(1680, 1000))
  await page.waitForFunction(() => document.querySelector('.tiptap')?.editor && window.wordapp?.file)
  for (const item of [fixture('First landscape', 15840, 12240), fixture('Then portrait', 12240, 15840)]) {
    const original = readFileSync(item.path)
    await app.evaluate(({ dialog }, path) => {
      dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [path] })
    }, item.path)
    await page.evaluate(expected => {
      window.__initialPageFrame = null
      const sample = () => {
        const element = document.querySelector('.tiptap')
        const model = element?.editor?.getJSON()
        if (model?.attrs?.wordPageLayout?.width === expected.width &&
            element.editor.state.doc.textContent === expected.name) {
          const box = element.getBoundingClientRect()
          window.__initialPageFrame = {
            width: box.width, height: box.height,
            minHeight: element.style.minHeight,
            pageWidth: element.style.getPropertyValue('--editor-page-width'),
            model: JSON.stringify(model)
          }
        } else requestAnimationFrame(sample)
      }
      requestAnimationFrame(sample)
    }, item)
    await page.getByRole('button', { name: 'Open Document', exact: true }).click()
    await page.waitForFunction(() => window.__initialPageFrame !== null)
    const first = await page.evaluate(() => window.__initialPageFrame)
    assert(Math.abs(first.width - item.width / 15) < 1, JSON.stringify(first))
    assert(first.height >= item.height / 15, JSON.stringify(first))
    assert.equal(first.minHeight, `${item.height / 15}px`)
    assert.equal(first.pageWidth, `${item.width / 15}px`)
    await page.waitForFunction(() => document.querySelector('.tiptap').dataset.editorPageCount === '1')
    assert.equal(await page.evaluate(() => JSON.stringify(document.querySelector('.tiptap').editor.getJSON())), first.model)
    assert(readFileSync(item.path).equals(original))
    report.frames.push({ name: item.name, ...first })
    report.checks.push(`${item.name}: full source page geometry on the first frame; canonical model and package unchanged`)
    console.log(`PASS: ${report.checks.at(-1)}`)
  }
} catch (error) {
  report.error = String(error)
  throw error
} finally {
  try {
    if (app) await closeTestElectronWithoutSaving(app)
    report.closedNormally = true
  } finally {
    writeFileSync(join(root, 'report.json'), JSON.stringify(report, null, 2))
    console.log(`Artifacts: ${root}`)
  }
}
