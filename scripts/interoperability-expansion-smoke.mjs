// Isolated real Electron: source review, exact publication, restart and reopen.
import { _electron } from 'playwright-core'
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { spawnSync } from 'node:child_process'
import assert from 'node:assert/strict'
import AdmZip from 'adm-zip'
const root = mkdtempSync(join(tmpdir(), 'lexicon-interoperability-'))
const W = 'http://schemas.openxmlformats.org/wordprocessingml/2006/main'
const R = 'http://schemas.openxmlformats.org/officeDocument/2006/relationships'
const relationships = entries => `<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">${entries.map(([id, type, target]) => `<Relationship Id="${id}" Type="${R}/${type}" Target="${target}"/>`).join('')}</Relationships>`
function fixture(name, body) {
  const zip = new AdmZip(), add = (path, text) => zip.addFile(path, Buffer.from(text))
  add('[Content_Types].xml', '<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/><Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/></Types>')
  add('_rels/.rels', relationships([['main', 'officeDocument', 'word/document.xml']]))
  add('word/document.xml', `<w:document xmlns:w="${W}"><w:body>${body}<w:sectPr><w:pgSz w:w="12240" w:h="15840"/><w:pgMar w:top="1440" w:bottom="1440" w:left="1440" w:right="1440"/></w:sectPr></w:body></w:document>`)
  const path = join(root, `${name}.docx`); writeFileSync(path, zip.toBuffer()); return path
}
const half = (tag, id, range) => `<w:move${tag}RangeStart w:id="${range}" w:name="pair"/><w:move${tag} w:id="${id}" w:author="Ann"><w:r><w:t>MOVED_TEXT</w:t></w:r></w:move${tag}><w:move${tag}RangeEnd w:id="${range}"/>`
const files = [
  [fixture('move', `<w:p>${half('From', '1', '10')}</w:p><w:p>${half('To', '2', '20')}</w:p>`), 'revision-1', 'accept'],
  [fixture('format', '<w:p><w:r><w:rPr><w:b/><w:rPrChange w:id="3" w:author="Ann"><w:rPr><w:i/></w:rPr></w:rPrChange></w:rPr><w:t>FORMAT_TEXT</w:t></w:r></w:p>'), 'revision-3', 'reject']
]
const configOutput = spawnSync('git', ['config', '--global', '--show-origin', '--get', 'user.name'], { encoding: 'utf8' })
const config = /^file:(.+?)\t/.exec(configOutput.stdout ?? '')?.[1]
if (!config) throw new Error('Existing Git identity required')
let app, page
const report = { artifacts: root, checks: [] }
const pass = text => { report.checks.push(text); console.log(`PASS: ${text}`) }
async function launch() {
  app = await _electron.launch({ executablePath: resolve('node_modules/electron/dist/electron.exe'), args: [resolve('out/main/index.js')],
    env: { ...process.env, GIT_CONFIG_GLOBAL: process.env.GIT_CONFIG_GLOBAL ?? resolve(config), LEXICON_USER_DATA_DIR: join(root, 'profile'), HOME: root, APPDATA: root, LOCALAPPDATA: root }, timeout: 60000 })
  page = await app.firstWindow()
  await page.waitForFunction(() => document.querySelector('.tiptap')?.editor && window.wordapp?.file)
}
async function stop() {
  if (!app) return
  const child = app.process()
  await app.evaluate(({ dialog }) => {
    const showMessageBox = dialog.showMessageBox.bind(dialog)
    dialog.showMessageBox = async (...args) => {
      const options = args.length > 1 ? args[1] : args[0]
      const discard = options?.buttons?.indexOf("Don't Save") ?? -1
      if (options?.title === 'Unsaved changes' && discard >= 0) return { response: discard, checkboxChecked: false }
      return showMessageBox(...args)
    }
  }).catch(() => {})
  try { await Promise.race([app.close(), new Promise((_, reject) => setTimeout(() => reject(new Error('close deadline')), 8000))]) }
  catch { if (child.exitCode === null) spawnSync(join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'taskkill.exe'), ['/PID', String(child.pid), '/T', '/F']) }
  app = undefined
}
async function open(path, pending = false) {
  await app.evaluate(({ dialog }, path) => { dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [path] }) }, path)
  await page.getByRole('button', { name: 'Open Document', exact: true }).click()
  await page.waitForFunction(pending => {
    const model = document.querySelector('.tiptap').editor.getJSON()
    return model.attrs.wordSections && (!pending || model.attrs.wordAnnotations?.revisions.some(revision => revision.state === 'pending'))
  }, pending)
}
async function review(path, id, action) {
  await page.evaluate(({ path, id, action }) => {
    window.__done = false
    const editor = document.querySelector('.tiptap').editor
    window.wordapp.agent.executeTool('native_document_edit', { version: 1, domain: 'annotation', operation: { op: 'revision-resolve', id, action } },
      { documentId: localStorage.getItem('lexicon-active-document-id'), documentContent: editor.getHTML(), currentFilePath: path, currentBranch: 'main' })
      .then(result => { window.__result = result; window.__done = true })
  }, { path, id, action })
  const deadline = Date.now() + 45000
  let approved = false
  while (Date.now() < deadline && !await page.evaluate(() => window.__done)) {
    for (const name of ['Approve', 'Accept All']) {
      if (name === 'Approve' && approved) continue
      const button = page.getByRole('button', { name, exact: true })
      if (await button.isVisible().catch(() => false)) { if (name === 'Approve') approved = true; await button.click() }
    }
    await page.waitForTimeout(100)
  }
  assert.equal((await page.evaluate(() => window.__result))?.success, true, JSON.stringify(await page.evaluate(() => window.__result)))
}
try {
  await launch()
  for (const [path, id, action] of files) {
    const original = readFileSync(path)
    await open(path, true); await review(path, id, action)
    assert(readFileSync(path).equals(original))
    const applied = await page.evaluate(path => window.wordapp.ooxmlMutation.apply(path), path)
    assert.equal(applied.status, 'saved', JSON.stringify(applied))
    const xml = new AdmZip(readFileSync(path)).getEntry('word/document.xml').getData().toString()
    if (id === 'revision-1') { assert(!xml.includes('moveFrom')); assert(!xml.includes('moveTo')); assert.equal(xml.match(/MOVED_TEXT/g).length, 1) }
    else { assert(!xml.includes('rPrChange')); assert(xml.includes('<w:i/>')); assert(!xml.includes('<w:b/>')) }
    await page.screenshot({ path: join(root, `${id}.png`) })
    pass(`${id}: actual Approve/Accept All and exact prepared publication`)
    await stop(); await launch(); await open(path)
    const model = await page.evaluate(() => document.querySelector('.tiptap').editor.getJSON())
    assert(!model.attrs.wordAnnotations?.revisions.some(revision => revision.state === 'pending'))
    assert(JSON.stringify(model).includes(id === 'revision-1' ? 'MOVED_TEXT' : 'FORMAT_TEXT'))
    pass(`${id}: restart/reopen retains resolved source semantics`)
  }
} catch (error) {
  report.error = String(error)
  if (page && !page.isClosed()) {
    report.pageText = await page.locator('body').innerText().catch(() => '')
    report.model = await page.evaluate(() => document.querySelector('.tiptap').editor.getJSON()).catch(() => null)
  }
  throw error
} finally {
  writeFileSync(join(root, 'report.json'), JSON.stringify(report, null, 2)); console.log(`Artifacts: ${root}`)
  await stop()
}
