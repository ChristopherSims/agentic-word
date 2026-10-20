// Real built Electron editor and guarded IPC. Only OS file dialogs are directed
// to disposable documents/images; editor, compiler, publication and reopen are real.
import { _electron } from 'playwright-core'
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import assert from 'node:assert/strict'
import AdmZip from 'adm-zip'

const root = mkdtempSync(join(tmpdir(), 'lexicon-anchored-drawing-'))
const source = join(root, 'source.docx'), target = join(root, 'saved.docx'), image = join(root, 'drawing.png')
const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jRZkAAAAASUVORK5CYII=', 'base64')
writeFileSync(image, png)
const W = 'http://schemas.openxmlformats.org/wordprocessingml/2006/main'
const zip = new AdmZip()
zip.addFile('[Content_Types].xml', Buffer.from('<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="xml" ContentType="application/xml"/><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="png" ContentType="image/png"/><Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/></Types>'))
zip.addFile('_rels/.rels', Buffer.from('<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="main" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="word/document.xml"/></Relationships>'))
zip.addFile('word/_rels/document.xml.rels', Buffer.from('<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"/>'))
zip.addFile('word/document.xml', Buffer.from(`<w:document xmlns:w="${W}"><w:body><w:p><w:r><w:t>Native body token</w:t></w:r></w:p><w:sectPr><w:pgSz w:w="12240" w:h="15840"/><w:pgMar w:top="1440" w:bottom="1440" w:left="1440" w:right="1440"/></w:sectPr></w:body></w:document>`))
zip.addFile('word/media/preserved.png', png)
writeFileSync(source, zip.toBuffer())
const originalHash = createHash('sha256').update(readFileSync(source)).digest('hex')
const identity = spawnSync('git', ['config', '--global', '--show-origin', '--get', 'user.name'], { encoding: 'utf8' })
const config = /^file:(.+?)\t/.exec(identity.stdout ?? '')?.[1]
if (!config) throw new Error('Configured Git identity is required, no identity will be synthesized')
let app, page
const report = { artifacts: root, checks: [] }
const pass = name => { report.checks.push(name); console.log(`PASS: ${name}`) }
async function launch() {
  app = await _electron.launch({
    executablePath: resolve('node_modules/electron/dist', process.platform === 'win32' ? 'electron.exe' : 'electron'),
    args: [resolve('out/main/index.js')],
    env: { ...process.env, GIT_CONFIG_GLOBAL: process.env.GIT_CONFIG_GLOBAL ?? resolve(config),
      LEXICON_USER_DATA_DIR: join(root, 'profile'), HOME: root, APPDATA: root, LOCALAPPDATA: root, XDG_CONFIG_HOME: root },
    timeout: 60000
  })
  page = await app.firstWindow()
  await page.waitForFunction(() => document.querySelector('.tiptap')?.editor && window.wordapp?.file)
}
async function dialogs(open) {
  await app.evaluate(({ dialog }, paths) => {
    dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [paths.open] })
    dialog.showSaveDialog = async () => ({ canceled: false, filePath: paths.target })
  }, { open, target })
}
async function open(path) {
  await dialogs(path)
  await page.getByRole('button', { name: 'Open Document', exact: true }).click()
  await page.waitForFunction(() => document.querySelector('.tiptap').editor.state.doc.attrs.wordSections)
  await page.waitForTimeout(300)
}
const model = () => page.evaluate(() => document.querySelector('.tiptap').editor.getJSON())
const anchors = value => value.content.filter(node => node.type === 'paragraph' &&
  node.content?.length === 1 && node.content[0].type === 'anchoredImage')
async function save(as = false) {
  if (as) {
    await page.getByText('File', { exact: true }).click()
    await page.getByRole('menuitem', { name: /^Save As/ }).click()
  } else await page.getByRole('button', { name: 'Save (Ctrl+S)', exact: true }).click()
  await page.waitForFunction(() => /Saved locally|Save failed/.test(document.body.innerText))
  await page.waitForTimeout(250)
  assert(!await page.getByText(/Save failed:/).count(), await page.locator('body').innerText())
}
async function stop() {
  if (!app) return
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
  catch {
    const child = app.process()
    if (child.exitCode === null) spawnSync(join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'taskkill.exe'), ['/PID', String(child.pid), '/T', '/F'])
  }
  app = undefined
}
try {
  await launch()
  await open(source)
  const body = (await model()).content[0]
  await page.getByRole('button', { name: 'Floating drawing', exact: true }).click()
  await dialogs(image)
  await page.getByRole('button', { name: 'Choose image from disk' }).click()
  await page.getByLabel('Alternative text', { exact: true }).fill('Lifecycle drawing')
  await page.getByLabel('Width (px)', { exact: true }).fill('40')
  await page.getByLabel('Height (px)', { exact: true }).fill('20')
  await page.getByLabel('Horizontal placement', { exact: true }).click()
  await page.getByRole('option', { name: 'center', exact: true }).click()
  await page.getByLabel('Wrap mode', { exact: true }).selectOption('topAndBottom')
  await page.getByLabel('Glow enabled', { exact: true }).check()
  await page.getByRole('button', { name: /Apply/ }).click()
  const inserted = await model()
  report.insertedModel = inserted
  assert.equal(anchors(inserted).length, 1)
  assert.deepEqual(inserted.content[0], body)
  report.glowPreview = await page.locator('.tiptap img[src]').first().evaluate(image => ({ html: image.outerHTML, filter: getComputedStyle(image).filter }))
  assert(report.glowPreview.filter.includes('drop-shadow'))
  pass('Toolbar dialog inserts a standalone anchored drawing with placement, wrapping and glow')
  await dialogs(source)
  await save(true)
  const xml = new AdmZip(target).getEntry('word/document.xml').getData().toString()
  assert(xml.includes('<wp:anchor') && xml.includes('wrapTopAndBottom') && xml.includes('glow'))
  assert(xml.includes('<wp:align>center</wp:align>'))
  await open(target)
  assert.deepEqual(await model(), inserted)
  pass('Save As and reopen retain the exact canonical drawing model and native XML')
  await page.screenshot({ path: join(root, 'saved-drawing.png') })
  await stop(); await launch(); await open(target)
  assert.deepEqual(await model(), inserted)
  pass('Restart and reopen restore exact source-bound drawing publication')
  await page.getByRole('button', { name: 'Floating drawing', exact: true }).click()
  // Reopen places the cursor in body text, so select the captured drawing.
  await page.getByLabel('Drawing', { exact: true }).click()
  await page.getByRole('option', { name: /Lifecycle drawing/ }).click()
  await page.getByLabel('Alternative text', { exact: true }).fill('Edited after restart')
  await page.getByLabel('Width (px)', { exact: true }).fill('60')
  await page.getByLabel('Vertical placement', { exact: true }).click()
  await page.getByRole('option', { name: 'Pixel offset', exact: true }).click()
  await page.getByLabel('Vertical offset (px)', { exact: true }).fill('12')
  await page.getByLabel('Horizontal reference', { exact: true }).click()
  await page.getByRole('option', { name: 'margin', exact: true }).click()
  await page.getByLabel('Vertical reference', { exact: true }).click()
  await page.getByRole('option', { name: 'line', exact: true }).click()
  await page.getByLabel('Polygon wrap mode', { exact: true }).selectOption('tight')
  await page.getByLabel('polygon-width', { exact: true }).fill('19050')
  await page.getByLabel('polygon-height', { exact: true }).fill('19050')
  await page.getByLabel('Polygon points', { exact: true }).fill('0,0\n19050,0\n19050,19050\n0,19050\n0,0')
  await page.getByLabel('Glow enabled', { exact: true }).uncheck()
  await page.getByLabel('Shadow enabled', { exact: true }).check()
  await page.getByRole('button', { name: /Apply/ }).click()
  const edited = await model()
  await save()
  await open(target)
  assert.deepEqual(await model(), edited)
  const editedXml = new AdmZip(target).getEntry('word/document.xml').getData().toString()
  assert(editedXml.includes('wrapTight') && editedXml.includes('wrapPolygon') && editedXml.includes('outerShdw'))
  assert(!editedXml.includes('<a:glow'))
  assert((await page.locator('.tiptap img[src]').first().evaluate(image => getComputedStyle(image).filter)).includes('drop-shadow'))
  assert(editedXml.includes('<wp:posOffset>114300</wp:posOffset>'))
  assert(editedXml.includes('<wp:positionH relativeFrom="margin">'))
  assert(editedXml.includes('<wp:positionV relativeFrom="line">'))
  assert.equal(anchors(edited)[0].content[0].attrs.positionH.relativeFrom, 'margin')
  assert.equal(anchors(edited)[0].content[0].attrs.positionV.relativeFrom, 'line')
  report.referenceEditedModel = edited
  report.referenceEditedXml = editedXml
  pass('Post-insertion reference selectors publish explicit margin/line references and reopen with the exact authored model')
  pass('Post-restart offset, polygon wrap and shadow edits save in place and reopen exactly; glow clears')
  await stop(); await launch(); await open(target)
  assert.deepEqual(await model(), edited)
  pass('A further restart restores edited reference bindings before continued drawing edits')
  await page.getByRole('button', { name: 'Floating drawing', exact: true }).click()
  await page.getByLabel('Drawing', { exact: true }).click()
  await page.getByRole('option', { name: /Edited after restart/ }).click()
  await page.getByLabel('Polygon wrap mode', { exact: true }).selectOption('')
  await page.getByLabel('Wrap mode', { exact: true }).selectOption('square')
  await page.getByLabel('Shadow enabled', { exact: true }).uncheck()
  await page.getByRole('button', { name: /Apply/ }).click()
  const cleared = await model()
  await save(); await open(target)
  assert.deepEqual(await model(), cleared)
  const clearedXml = new AdmZip(target).getEntry('word/document.xml').getData().toString()
  assert(clearedXml.includes('wrapSquare') && !clearedXml.includes('wrapPolygon') && !clearedXml.includes('outerShdw'))
  pass('Clearing polygon wrapping and effects is an explicit reversible native edit')
  await page.getByRole('button', { name: 'Floating drawing', exact: true }).click()
  await page.getByLabel('Drawing', { exact: true }).click()
  await page.getByRole('option', { name: /Edited after restart/ }).click()
  await page.getByRole('button', { name: 'Delete drawing', exact: true }).click()
  const deleted = await model()
  assert.equal(anchors(deleted).length, 0)
  await save(); await open(target)
  assert.deepEqual(await model(), deleted)
  assert(!new AdmZip(target).getEntry('word/document.xml').getData().toString().includes('<wp:anchor'))
  assert.deepEqual(new AdmZip(target).getEntry('word/media/preserved.png').getData(), png)
  assert.equal(createHash('sha256').update(readFileSync(source)).digest('hex'), originalHash)
  pass('Delete, save and reopen remove only the drawing while preserving the original archive and existing media')
  await page.locator('.tiptap').click()
  await page.keyboard.press('Control+End')
  await page.keyboard.type(' After deletion')
  const continued = await model()
  await save()
  await stop(); await launch(); await open(target)
  assert.deepEqual(await model(), continued)
  assert.equal(anchors(continued).length, 0)
  pass('Ordinary edits and saves remain usable after deletion and another restart')
} catch (error) {
  report.error = String(error)
  if (page) writeFileSync(join(root, 'failure.txt'), await page.locator('body').innerText().catch(() => 'unavailable'))
  if (page) await page.screenshot({ path: join(root, 'failure.png') }).catch(() => {})
  throw error
} finally {
  writeFileSync(join(root, 'report.json'), JSON.stringify(report, null, 2))
  await stop()
  console.log(`Artifacts: ${root}`)
}
