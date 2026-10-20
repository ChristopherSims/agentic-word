// Real ordinary Save/Save As, exact disk checks and owned-process crash recovery.
import { _electron } from 'playwright-core'
import { mkdtempSync, readFileSync, writeFileSync, existsSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { spawnSync } from 'node:child_process'
import assert from 'node:assert/strict'
import AdmZip from 'adm-zip'
const root = mkdtempSync(join(tmpdir(), 'lexicon-repeat-save-'))
const executableArg = process.argv.indexOf('--executable')
const packagedExecutable = executableArg >= 0 ? process.argv[executableArg + 1] : null
const source = join(root, 'source.docx'), target = join(root, 'saved.docx')
const zip = new AdmZip(), W = 'http://schemas.openxmlformats.org/wordprocessingml/2006/main'
zip.addFile('[Content_Types].xml', Buffer.from('<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="xml" ContentType="application/xml"/><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/></Types>'))
zip.addFile('_rels/.rels', Buffer.from('<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="main" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="word/document.xml"/></Relationships>'))
zip.addFile('word/document.xml', Buffer.from(`<w:document xmlns:w="${W}"><w:body><w:p><w:r><w:t>SOURCE_TOKEN</w:t></w:r></w:p><w:sectPr><w:pgSz w:w="12240" w:h="15840"/><w:pgMar w:top="1440" w:bottom="1440" w:left="1440" w:right="1440"/></w:sectPr></w:body></w:document>`))
writeFileSync(source, zip.toBuffer())
const original = readFileSync(source)
let app, page
const report = { artifacts: root, checks: [] }
const pass = text => { report.checks.push(text); console.log(`PASS: ${text}`) }
async function launch() {
  app = await _electron.launch({ executablePath: packagedExecutable ? resolve(packagedExecutable) : resolve('node_modules/electron/dist/electron.exe'), args: packagedExecutable ? [] : [resolve('out/main/index.js')],
    env: { ...process.env, LEXICON_USER_DATA_DIR: join(root, 'profile') }, timeout: 60000 })
  page = await app.firstWindow()
  await page.waitForFunction(() => document.querySelector('.tiptap')?.editor && window.wordapp?.file)
  if (await page.evaluate(() => localStorage.getItem('aw-autoBackupEnabled') !== 'true')) {
    await page.evaluate(() => localStorage.setItem('aw-autoBackupEnabled', 'true'))
    await page.reload()
    await page.waitForFunction(() => document.querySelector('.tiptap')?.editor && window.wordapp?.file)
  }
  await app.evaluate(({ dialog }, paths) => {
    dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [paths.source] })
    dialog.showSaveDialog = async () => ({ canceled: false, filePath: paths.target })
  }, { source, target })
}
const disk = () => new AdmZip(readFileSync(target)).getEntry('word/document.xml').getData().toString()
async function token(value) {
  await page.evaluate(value => {
    const editor = document.querySelector('.tiptap').editor
    editor.commands.insertContentAt(1, value)
  }, value)
}
async function save(value, as = false) {
  if (as) {
    await page.getByText('File', { exact: true }).click()
    await page.getByRole('menuitem', { name: /^Save As/ }).click()
  } else await page.getByRole('button', { name: 'Save (Ctrl+S)', exact: true }).click()
  const deadline = Date.now() + 30000
  while (Date.now() < deadline && (!existsSync(target) || !disk().includes(value))) await page.waitForTimeout(100)
  assert(disk().includes(value), `Ordinary save did not publish ${value}`)
  assert(readFileSync(source).equals(original), 'Original source changed')
}
async function stop(crash = false) {
  if (!app) return
  if (crash) {
    const result = spawnSync(join(process.env.SystemRoot, 'System32', 'taskkill.exe'), ['/PID', String(app.process().pid), '/T', '/F'])
    assert.equal(result.status, 0)
  } else {
    try { await Promise.race([app.close(), new Promise((_, reject) => setTimeout(() => reject(new Error('close deadline')), 8000))]) }
    catch { spawnSync(join(process.env.SystemRoot, 'System32', 'taskkill.exe'), ['/PID', String(app.process().pid), '/T', '/F']) }
  }
  app = undefined
}
try {
  await launch()
  await page.getByRole('button', { name: 'Open Document', exact: true }).click()
  await page.waitForFunction(() => document.querySelector('.tiptap').editor.getText().includes('SOURCE_TOKEN'))
  await token('SAVE_ONE_'); await save('SAVE_ONE_', true)
  await token('SAVE_TWO_'); await save('SAVE_TWO_')
  await token('SAVE_THREE_'); await save('SAVE_THREE_')
  pass('Unused Save As followed by two ordinary same-destination saves publishes exact edits')
  await stop(); await launch()
  await app.evaluate(({ dialog }, target) => { dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [target] }) }, target)
  await page.getByRole('button', { name: 'Open Document', exact: true }).click()
  await page.waitForFunction(() => document.querySelector('.tiptap').editor.getText().includes('SAVE_THREE_'))
  await page.waitForTimeout(350)
  await token('SAVE_FOUR_'); await save('SAVE_FOUR_')
  pass('Restart/reopen restores replacement authority and another ordinary save succeeds')
  const committedSidecar = readFileSync(`${target}.lexicon.json`)
  assert(existsSync(`${target}.lexicon.json.pending`), 'Verified previous-sidecar receipt is missing')
  await stop()
  writeFileSync(join(root, 'committed-sidecar-before-interruption.json'), committedSidecar)
  writeFileSync(`${target}.lexicon.json`, '{"interrupted":')
  await launch()
  await app.evaluate(({ dialog }, target) => { dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [target] }) }, target)
  await page.getByRole('button', { name: 'Open Document', exact: true }).click()
  await page.waitForFunction(() => document.querySelector('.tiptap').editor.getText().includes('SAVE_FOUR_'))
  await page.waitForTimeout(350)
  assert.equal(readFileSync(`${target}.lexicon.json`, 'utf8'), '{"interrupted":',
    'Committed-journal open silently replaced externally corrupted metadata')
  pass('Post-commit external sidecar corruption is not silently promoted from an older receipt')
  // Restore only this generated test fixture's exact backup, not user metadata.
  await stop()
  writeFileSync(`${target}.lexicon.json`, committedSidecar)
  await launch()
  await app.evaluate(({ dialog }, target) => { dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [target] }) }, target)
  await page.getByRole('button', { name: 'Open Document', exact: true }).click()
  await page.waitForTimeout(350)
  const saved = readFileSync(target)
  await token('UNSAVED_RECOVERY_')
  const deadline = Date.now() + 30000
  let durable = false
  while (Date.now() < deadline && !durable) {
    durable = [0, 1].every(slot => {
      try { return JSON.parse(readFileSync(join(root, 'profile', `document-recovery-${slot}.json`), 'utf8')).documents.some(doc => doc.content.includes('UNSAVED_RECOVERY_')) } catch { return false }
    })
    await page.waitForTimeout(100)
  }
  assert(durable, 'Unsaved edit did not reach both durable recovery checkpoints')
  await stop(true); await launch()
  await page.waitForFunction(() => document.querySelector('.tiptap').editor.getText().includes('UNSAVED_RECOVERY_'), undefined, { timeout: 30000 })
  assert(readFileSync(target).equals(saved), 'Recovery overwrote saved destination')
  const recoveredModel = await page.evaluate(() => document.querySelector('.tiptap').editor.getJSON())
  await app.evaluate(({ dialog }, target) => { dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [target] }) }, target)
  await page.getByRole('button', { name: 'Open Document', exact: true }).click()
  await page.waitForTimeout(350)
  await page.evaluate(model => document.querySelector('.tiptap').editor.commands.setContent(model, true), recoveredModel)
  await save('UNSAVED_RECOVERY_')
  pass('Abrupt termination restores exact unsaved model without changing disk; reopened verified destination accepts recovery and ordinary save')
} catch (error) {
  report.error = String(error)
  if (page && !page.isClosed()) {
    report.pageText = await page.locator('body').innerText().catch(() => '')
    report.model = await page.evaluate(() => document.querySelector('.tiptap').editor.getJSON()).catch(() => null)
  }
  throw error
}
finally { writeFileSync(join(root, 'report.json'), JSON.stringify(report, null, 2)); console.log(`Artifacts: ${root}`); await stop() }
