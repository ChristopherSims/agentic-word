// Real built Electron: formatted fields, measured multi-line TOC, notes,
// review/publication and restart. Every document/profile is isolated.
import { _electron } from 'playwright-core'
import { existsSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import assert from 'node:assert/strict'
import AdmZip from 'adm-zip'

const root = mkdtempSync(join(tmpdir(), 'lexicon-field-fidelity-'))
const W = 'http://schemas.openxmlformats.org/wordprocessingml/2006/main'
const R = 'http://schemas.openxmlformats.org/officeDocument/2006/relationships'
const P = 'http://schemas.openxmlformats.org/package/2006/relationships'
const zip = new AdmZip(), add = (path, xml) => zip.addFile(path, Buffer.from(xml))
const types = [['document', 'document.main'], ['footer1', 'footer'], ['styles', 'styles'], ['settings', 'settings'], ['footnotes', 'footnotes']]
add('[Content_Types].xml', `<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/>${types.map(([part, type]) => `<Override PartName="/word/${part}.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.${type}+xml"/>`).join('')}</Types>`)
add('_rels/.rels', `<Relationships xmlns="${P}"><Relationship Id="main" Type="${R}/officeDocument" Target="word/document.xml"/></Relationships>`)
add('word/_rels/document.xml.rels', `<Relationships xmlns="${P}">${[['f', 'footer', 'footer1'], ['s', 'styles', 'styles'], ['settings', 'settings', 'settings'], ['notes', 'footnotes', 'footnotes']].map(([id, kind, target]) => `<Relationship Id="${id}" Type="${R}/${kind}" Target="${target}.xml"/>`).join('')}</Relationships>`)
const heading = title => `<w:p><w:pPr><w:pStyle w:val="Heading1"/></w:pPr><w:r>${title}</w:r></w:p>`
const body = id => `<w:p><w:r><w:t>Body ${id}</w:t></w:r><w:r><w:footnoteReference w:id="${id}"/></w:r></w:p>`
const br = '<w:p><w:r><w:br w:type="page"/></w:r></w:p>'
add('word/document.xml', `<w:document xmlns:w="${W}" xmlns:r="${R}"><w:body>` +
  heading('<w:t>Intro A</w:t><w:br/><w:t>B</w:t>') + body(1) + br +
  heading('<w:t>Second</w:t>') + body(2) + br + heading('<w:t>Third</w:t>') + body(3) +
  '<w:sectPr><w:footerReference w:type="default" r:id="f"/><w:pgSz w:w="12240" w:h="15840"/>' +
  '<w:pgMar w:top="1440" w:right="1440" w:bottom="3600" w:left="1440" w:header="360" w:footer="360"/>' +
  '<w:pgNumType w:start="15" w:fmt="hex"/></w:sectPr></w:body></w:document>')
add('word/styles.xml', `<w:styles xmlns:w="${W}"><w:style w:type="paragraph" w:styleId="Heading1"><w:name w:val="heading 1"/></w:style></w:styles>`)
add('word/settings.xml', `<w:settings xmlns:w="${W}"><w:footnotePr><w:numFmt w:val="decimalFullWidth"/><w:numStart w:val="9"/></w:footnotePr></w:settings>`)
add('word/footnotes.xml', `<w:footnotes xmlns:w="${W}">${[1, 2, 3].map(id => `<w:footnote w:id="${id}"><w:p><w:r><w:footnoteRef/></w:r><w:r><w:t>NOTE_${id}</w:t></w:r></w:p></w:footnote>`).join('')}</w:footnotes>`)
const field = (instruction, cached) => `<w:p><w:fldSimple w:instr="${instruction}"><w:r><w:t>${cached}</w:t></w:r></w:fldSimple></w:p>`
add('word/footer1.xml', `<w:ftr xmlns:w="${W}">${field('PAGE \\* Hex', 'F')}${field('NUMPAGES \\* Hex', '3')}${field('TOC \\o &quot;1-1&quot; \\w \\x \\z \\u', 'OLD')}</w:ftr>`)
add('customXml/fidelity.xml', '<keep xmlns="urn:lexicon:fidelity-smoke">exact source bytes</keep>')
const path = join(root, 'fidelity.docx'), original = zip.toBuffer()
writeFileSync(path, original)
const configOutput = spawnSync('git', ['config', '--global', '--show-origin', '--get', 'user.name'], { encoding: 'utf8' })
const config = /^file:(.+?)\t/.exec(configOutput.stdout ?? '')?.[1]
if (!config) throw new Error('Existing configured Git identity required')
let app, page
const report = { artifacts: root, checks: [] }
const pass = text => { report.checks.push(text); console.log(`PASS: ${text}`) }
async function launch() {
  app = await _electron.launch({ executablePath: resolve('node_modules/electron/dist/electron.exe'), args: [resolve('out/main/index.js')],
    env: { ...process.env, GIT_CONFIG_GLOBAL: process.env.GIT_CONFIG_GLOBAL ?? resolve(config),
      LEXICON_USER_DATA_DIR: join(root, 'profile'), HOME: root, APPDATA: root, LOCALAPPDATA: root }, timeout: 60000 })
  page = await app.firstWindow()
  await page.waitForFunction(() => document.querySelector('.tiptap')?.editor && window.wordapp?.file)
  await app.evaluate(({ dialog }, path) => { dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [path] }) }, path)
  await page.getByRole('button', { name: 'Open Document', exact: true }).click()
  await page.waitForFunction(() => document.querySelector('.tiptap')?.editor.getJSON().attrs.wordNotes)
}
async function stop() {
  if (!app) return
  const child = app.process()
  await app.evaluate(({ dialog }) => {
    const original = dialog.showMessageBox.bind(dialog)
    dialog.showMessageBox = async (...args) => {
      const options = args.length > 1 ? args[1] : args[0], index = options?.buttons?.indexOf("Don't Save") ?? -1
      return options?.title === 'Unsaved changes' && index >= 0 ? { response: index, checkboxChecked: false } : original(...args)
    }
  }).catch(() => {})
  try { await Promise.race([app.close(), new Promise((_, reject) => setTimeout(() => reject(new Error('close deadline')), 8000))]) }
  catch { if (child.exitCode === null) spawnSync('taskkill.exe', ['/PID', String(child.pid), '/T', '/F']) }
  app = undefined
}
async function verifyPages(pdfName) {
  await page.getByRole('button', { name: 'Print Preview', exact: true }).click()
  await page.waitForFunction(() => {
    const button = Array.from(document.querySelectorAll('#lexicon-print-preview button')).find(button => button.textContent === 'Export PDF')
    return button && !button.disabled
  }, {}, { timeout: 45000 })
  const pages = [], counts = [], notes = []
  for (let index = 0; index < 3; index++) {
    pages.push(...await page.locator('#lexicon-print-pages [data-kind="page"][data-word-page-dynamic="true"]').allTextContents())
    counts.push(...await page.locator('#lexicon-print-pages [data-kind="numPages"][data-word-page-dynamic="true"]').allTextContents())
    notes.push(...await page.locator('#lexicon-print-pages sup[data-ooxml-note-ref]').allTextContents())
    const next = page.getByRole('button', { name: 'Next page', exact: true })
    if (await next.isDisabled()) break
    await next.click()
  }
  assert.deepEqual(pages, ['F', '10', '11'])
  assert.deepEqual(counts, ['3', '3', '3'])
  assert.deepEqual(notes, ['９', '１０', '１１'])
  const pdfPath = join(root, pdfName)
  await app.evaluate(({ dialog }, pdfPath) => { dialog.showSaveDialog = async () => ({ canceled: false, filePath: pdfPath }) }, pdfPath)
  await page.getByRole('button', { name: 'Export PDF', exact: true }).click()
  await page.waitForFunction(() => {
    const button = Array.from(document.querySelectorAll('#lexicon-print-preview button')).find(button => button.textContent === 'Export PDF')
    return button && !button.disabled
  })
  assert(existsSync(pdfPath))
  const converted = spawnSync('D:\\MiKTeX\\miktex\\bin\\x64\\pdftotext.exe', [pdfPath, '-'], { encoding: 'utf8' })
  assert.equal(converted.status, 0, converted.stderr)
  for (const token of ['９', '１０', '１１', 'NOTE_1', 'NOTE_3']) assert(converted.stdout.includes(token), converted.stdout)
  for (const token of ['F', '10', '11']) assert(new RegExp(`(?:^|\\n)\\s*${token}\\s*(?:\\n|$)`).test(converted.stdout), converted.stdout)
  report[pdfName] = converted.stdout
  await page.getByRole('button', { name: 'Close (Esc)', exact: true }).click()
}
try {
  await launch()
  await verifyPages('initial.pdf')
  pass('Real preview and exported PDF project hexadecimal PAGE/NUMPAGES and full-width note labels on three physical pages')
  const model = await page.evaluate(() => document.querySelector('.tiptap').editor.getJSON())
  const story = model.attrs.wordStoryFields.stories.find(story => story.fields.fields.some(field => field.kind === 'toc'))
  const cached = 'Intro A\nB\tF\nSecond\t10\nThird\t11'
  const revision = createHash('sha256').update(JSON.stringify(model)).digest('hex')
  await page.evaluate(({ scope, id, cached, revision, path }) => {
    window.__done = false
    const editor = document.querySelector('.tiptap').editor
    window.wordapp.agent.executeTool('native_document_edit', { version: 1, domain: 'storyField', operation: {
      op: 'story-field-cache', scope, id, cached, binding: { revision, derivation: 'recalculation' }
    } }, { documentId: localStorage.getItem('lexicon-active-document-id'), documentContent: editor.getHTML(),
      currentFilePath: path, currentBranch: 'main' }).then(result => { window.__result = result; window.__done = true })
      .catch(error => { window.__result = { error: String(error) }; window.__done = true })
  }, { scope: story.scope, id: story.fields.fields.find(field => field.kind === 'toc').id, cached, revision, path })
  const deadline = Date.now() + 60000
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
  assert(readFileSync(path).equals(original))
  pass('Approve/Accept All verifies preserved heading line breaks and measured hexadecimal TOC page columns')
  const applied = await page.evaluate(path => window.wordapp.ooxmlMutation.apply(path), path)
  assert.equal(applied.status, 'saved', JSON.stringify(applied))
  const saved = new AdmZip(readFileSync(path))
  assert.equal(saved.getEntries().length, zip.getEntries().length)
  for (const entry of zip.getEntries().filter(entry => entry.entryName !== 'word/footer1.xml')) {
    assert(saved.getEntry(entry.entryName)?.getData().equals(entry.getData()), entry.entryName)
  }
  await stop(); await launch()
  assert.equal(await page.evaluate(() => document.querySelector('.tiptap').editor.getJSON().attrs.wordStoryFields.stories
    .flatMap(story => story.fields.fields).find(field => field.kind === 'toc').cached), cached)
  await verifyPages('reopened.pdf')
  pass('Publication and restart retain the exact multi-line TOC cache, source parts and working formatted preview/PDF')
} catch (error) {
  report.error = String(error)
  if (page && !page.isClosed()) report.pageText = await page.locator('body').innerText().catch(() => '')
  throw error
} finally {
  writeFileSync(join(root, 'report.json'), JSON.stringify(report, null, 2))
  console.log(`Artifacts: ${root}`)
  await stop()
}
