// Actual section controls, canonical review, Save As and fresh-profile reopen.
import { _electron } from 'playwright-core'
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import AdmZip from 'adm-zip'
import { closeTestElectronWithoutSaving } from './test-electron-close.mjs'
mkdirSync(resolve('tmp'), { recursive: true })
const root = mkdtempSync(resolve('tmp/section-story-links-'))
const source = join(root, 'source.docx'), unlinked = join(root, 'unlinked.docx')
const edited = join(root, 'edited.docx'), linked = join(root, 'linked.docx')
const W = 'http://schemas.openxmlformats.org/wordprocessingml/2006/main'
const R = 'http://schemas.openxmlformats.org/officeDocument/2006/relationships'
const P = 'http://schemas.openxmlformats.org/package/2006/relationships'
const zip = new AdmZip()
const add = (name, xml) => zip.addFile(name, Buffer.from(xml))
add('[Content_Types].xml', '<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="xml" ContentType="application/xml"/><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>' +
  [['document', 'document.main'], ['header1', 'header'], ['header2', 'header'], ['footer1', 'footer']].map(([id, type]) =>
    `<Override PartName="/word/${id}.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.${type}+xml"/>`).join('') + '</Types>')
add('_rels/.rels', `<Relationships xmlns="${P}"><Relationship Id="main" Type="${R}/officeDocument" Target="word/document.xml"/></Relationships>`)
add('word/_rels/document.xml.rels', `<Relationships xmlns="${P}"><Relationship Id="h1" Type="${R}/header" Target="header1.xml"/><Relationship Id="h2" Type="${R}/header" Target="header2.xml"/><Relationship Id="f1" Type="${R}/footer" Target="footer1.xml"/></Relationships>`)
const sect = id => '<w:sectPr>' + (id ? `<w:headerReference w:type="default" r:id="${id}"/>` : '') +
  (id === 'h1' ? '<w:footerReference w:type="default" r:id="f1"/>' : '') +
  '<w:type w:val="nextPage"/><w:pgSz w:w="12240" w:h="15840"/><w:pgMar w:top="1440" w:bottom="1440" w:left="1440" w:right="1440" w:header="360" w:footer="360"/><w:docGrid w:linePitch="360"/></w:sectPr>'
add('word/document.xml', `<w:document xmlns:w="${W}" xmlns:r="${R}"><w:body>` +
  ['h1', undefined, undefined].map((id, i) => `<w:p><w:pPr>${sect(id)}</w:pPr><w:r><w:t>BODY${i + 1}</w:t></w:r></w:p>`).join('') +
  `<w:p><w:r><w:t>BODY4</w:t></w:r></w:p>${sect('h2')}</w:body></w:document>`)
for (const [id, text] of [['header1', 'ORIGINALHEADER'], ['header2', 'BOUNDARYHEADER'], ['footer1', 'ORIGINALFOOTER']]) {
  const tag = id.startsWith('header') ? 'hdr' : 'ftr'
  add(`word/${id}.xml`, `<w:${tag} xmlns:w="${W}"><w:p><w:r><w:rPr><w:b/></w:rPr><w:t>${text}</w:t></w:r></w:p></w:${tag}>`)
}
add('customXml/item1.xml', '<retained>source ownership</retained>')
zip.writeZip(source)
const sourceBytes = readFileSync(source)
let app, page, launches = 0
const report = { artifacts: root, checks: [] }
const pass = text => { report.checks.push(text); console.log(`PASS: ${text}`) }
const model = () => page.evaluate(() => document.querySelector('.tiptap').editor.getJSON())
async function launch(path) {
  app = await _electron.launch({ executablePath: resolve('node_modules/electron/dist/electron.exe'),
    args: [resolve('out/main/index.js')], env: { ...process.env, LEXICON_USER_DATA_DIR: join(root, `profile-${launches++}`) }, timeout: 60000 })
  page = await app.firstWindow()
  await page.waitForFunction(() => document.querySelector('.tiptap')?.editor && window.wordapp?.file)
  await page.evaluate(() => localStorage.setItem('aw-inlineSuggestionsEnabled', 'false'))
  await page.reload()
  await page.waitForFunction(() => document.querySelector('.tiptap')?.editor && window.wordapp?.file)
  await app.evaluate(({ dialog }, path) => { dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [path] }) }, path)
  await page.getByRole('button', { name: 'Open Document', exact: true }).click()
  await page.waitForFunction(() => document.querySelector('.tiptap')?.editor.state.doc.attrs.wordSections?.sections.length === 4)
}
async function stop() { if (app) { await closeTestElectronWithoutSaving(app); app = undefined } }
async function openSections() {
  const workspace = page.getByText('Agent Workspace', { exact: true })
  if (await workspace.isVisible()) await workspace.locator('..').locator('..').getByRole('button').last().click()
  await page.getByRole('button', { name: 'Print Preview', exact: true }).click()
  await page.getByRole('button', { name: 'Section stories…', exact: true }).click()
  await page.getByRole('combobox', { name: 'Section', exact: true }).click()
  await page.getByRole('option', { name: 'Section 2', exact: true }).click()
}
async function acceptReview(before) {
  const accept = page.getByRole('button', { name: 'Accept All', exact: true })
  await accept.waitFor({ timeout: 45000 })
  assert.deepEqual(await model(), before, 'Unaccepted review changed the canonical model')
  assert(readFileSync(source).equals(sourceBytes))
  await accept.click()
  await page.waitForFunction(before => JSON.stringify(document.querySelector('.tiptap').editor.getJSON()) !== before, JSON.stringify(before))
}
async function saveAs(path) {
  await app.evaluate(({ dialog }, path) => { dialog.showSaveDialog = async () => ({ canceled: false, filePath: path }) }, path)
  await page.getByText('File', { exact: true }).click()
  await page.getByRole('menuitem', { name: /^Save As\b/ }).click()
  await page.waitForFunction(path => document.body.innerText.includes(path), path)
}
function slot(doc, index) {
  let target
  for (const section of doc.attrs.wordSections.sections.slice(0, index + 1)) {
    target = section.stories?.find(slot => slot.kind === 'header' && slot.variant === 'default')?.target ?? target
  }
  return target
}
async function preview(expected, suffix) {
  await page.getByRole('button', { name: 'Print Preview', exact: true }).click()
  await page.waitForFunction(() => document.querySelector('#lexicon-print-pages')?.textContent.includes('BODY1') &&
    ![...document.querySelectorAll('#lexicon-print-preview button')].find(button => button.textContent === 'Export PDF')?.disabled)
  for (let index = 0; index < 4; index++) {
    const text = await page.locator('#lexicon-print-pages').innerText()
    assert(text.includes(expected[index]), text)
    assert(text.includes(`BODY${index + 1}`), text)
    assert(text.includes('ORIGINALFOOTER'), text)
    await page.screenshot({ path: join(root, `${suffix}-${index + 1}.png`) })
    if (index < 3) await page.getByRole('button', { name: 'Next page', exact: true }).click()
  }
  await page.getByRole('button', { name: 'Close (Esc)', exact: true }).click()
}
try {
  await launch(source)
  const original = await model()
  await openSections()
  assert(await page.getByRole('button', { name: 'Edit selected story', exact: true }).isDisabled())
  await page.getByRole('button', { name: 'Unlink from previous', exact: true }).click()
  await acceptReview(original)
  const isolated = await model(), clone = slot(isolated, 1)
  assert.notEqual(clone, slot(original, 0))
  assert.equal(slot(isolated, 0), slot(original, 0))
  assert.equal(slot(isolated, 2), clone)
  assert.equal(slot(isolated, 3), slot(original, 3))
  await saveAs(unlinked)
  const firstSave = new AdmZip(readFileSync(unlinked))
  assert(firstSave.readFile(clone).equals(zip.readFile('word/header1.xml')))
  pass('Real unlink controls require acceptance, allocate an exact copy and change only the selected inheritance chain')
  await openSections()
  await page.getByRole('button', { name: 'Edit selected story', exact: true }).click()
  await page.getByTestId('rich-story-text-0').fill('INDEPENDENTHEADER')
  await page.getByTestId('rich-story-submit').click()
  await acceptReview(isolated)
  await saveAs(edited)
  const secondSave = new AdmZip(readFileSync(edited))
  assert(secondSave.readAsText(clone).includes('INDEPENDENTHEADER'))
  for (const name of ['word/header1.xml', 'word/header2.xml', 'word/footer1.xml', 'customXml/item1.xml']) {
    assert(secondSave.readFile(name).equals(zip.readFile(name)), name)
  }
  assert(secondSave.readFile('word/document.xml').equals(firstSave.readFile('word/document.xml')))
  assert(secondSave.readFile('word/_rels/document.xml.rels').equals(firstSave.readFile('word/_rels/document.xml.rels')))
  pass('Section-selected rich editing changes only the new part and retains the original source stories')
  await stop(); await launch(edited)
  await preview(['ORIGINALHEADER', 'INDEPENDENTHEADER', 'INDEPENDENTHEADER', 'BOUNDARYHEADER'], 'edited')
  pass('Fresh-profile reopen renders the independent story in sections 2 and 3 only')
  const beforeLink = await model()
  await openSections()
  await page.getByRole('button', { name: 'Link to previous', exact: true }).click()
  await acceptReview(beforeLink)
  const relinked = await model()
  assert.deepEqual([0, 1, 2].map(index => slot(relinked, index)), Array(3).fill('word/header1.xml'))
  assert.equal(slot(relinked, 3), 'word/header2.xml')
  await saveAs(linked)
  const lastSave = new AdmZip(readFileSync(linked))
  assert(lastSave.readFile(clone).equals(secondSave.readFile(clone)), 'Relinking must preserve the orphaned captured part')
  assert(readFileSync(source).equals(sourceBytes))
  await stop(); await launch(linked)
  await preview(['ORIGINALHEADER', 'ORIGINALHEADER', 'ORIGINALHEADER', 'BOUNDARYHEADER'], 'linked')
  pass('Relinking requires review, restores downstream inheritance, preserves orphan parts and survives a fresh-profile restart')
  report.passed = true
} catch (error) {
  report.error = String(error)
  if (page) {
    report.visibleText = await page.locator('body').innerText().catch(() => '')
    await page.screenshot({ path: join(root, 'failure.png') }).catch(() => {})
  }
  throw error
} finally {
  try { await stop(); report.closedNormally = true }
  finally { writeFileSync(join(root, 'report.json'), JSON.stringify(report, null, 2)); console.log(`Artifacts: ${root}`) }
}
