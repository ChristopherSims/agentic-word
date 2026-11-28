// Real section creation, suppression and shared-owner isolation, with native review/save/reopen.
import { _electron } from 'playwright-core'
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import AdmZip from 'adm-zip'
import { closeTestElectronWithoutSaving } from './test-electron-close.mjs'

mkdirSync(resolve('tmp'), { recursive: true })
const root = mkdtempSync(resolve('tmp/section-story-authoring-'))
const source = join(root, 'source.docx'), isolatedFile = join(root, 'isolated.docx')
const editedFile = join(root, 'edited.docx'), createdFile = join(root, 'created.docx')
const suppressedFile = join(root, 'suppressed.docx')
const W = 'http://schemas.openxmlformats.org/wordprocessingml/2006/main'
const R = 'http://schemas.openxmlformats.org/officeDocument/2006/relationships'
const P = 'http://schemas.openxmlformats.org/package/2006/relationships'
const zip = new AdmZip()
const add = (name, xml) => zip.addFile(name, Buffer.from(xml))
add('[Content_Types].xml', '<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="xml" ContentType="application/xml"/><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>' +
  [['document', 'document.main'], ['header1', 'header'], ['footer1', 'footer']].map(([id, type]) =>
    `<Override PartName="/word/${id}.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.${type}+xml"/>`).join('') + '</Types>')
add('_rels/.rels', `<Relationships xmlns="${P}"><Relationship Id="main" Type="${R}/officeDocument" Target="word/document.xml"/></Relationships>`)
add('word/_rels/document.xml.rels', `<Relationships xmlns="${P}"><Relationship Id="h1" Type="${R}/header" Target="header1.xml"/><Relationship Id="f1" Type="${R}/footer" Target="footer1.xml"/></Relationships>`)
const sect = explicit => '<w:sectPr>' + (explicit ?
  '<w:headerReference w:type="default" r:id="h1"/><w:footerReference w:type="default" r:id="f1"/>' : '') +
  '<w:type w:val="nextPage"/><w:pgSz w:w="12240" w:h="15840"/><w:pgMar w:top="1440" w:bottom="1440" w:left="1440" w:right="1440" w:header="360" w:footer="360"/><w:docGrid w:linePitch="360"/></w:sectPr>'
add('word/document.xml', `<w:document xmlns:w="${W}" xmlns:r="${R}"><w:body>` +
  [true, false, false].map((explicit, i) => `<w:p><w:pPr>${sect(explicit)}</w:pPr><w:r><w:t>BODY${i + 1}</w:t></w:r></w:p>`).join('') +
  `<w:p><w:r><w:t>BODY4</w:t></w:r></w:p>${sect(true)}</w:body></w:document>`)
for (const [id, text] of [['header1', 'ORIGINALHEADER'], ['footer1', 'ORIGINALFOOTER']]) {
  const tag = id.startsWith('header') ? 'hdr' : 'ftr'
  add(`word/${id}.xml`, `<w:${tag} xmlns:w="${W}"><w:p><w:r><w:rPr><w:b/></w:rPr><w:t>${text}</w:t></w:r></w:p></w:${tag}>`)
}
add('customXml/item1.xml', '<retained>source ownership</retained>')
zip.writeZip(source)
const sourceBytes = readFileSync(source)
let app, page, sourceSections, launches = 0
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
async function openSections(index) {
  const workspace = page.getByText('Agent Workspace', { exact: true })
  if (await workspace.isVisible()) await workspace.locator('..').locator('..').getByRole('button').last().click()
  await page.getByRole('button', { name: 'Print Preview', exact: true }).click()
  await page.getByRole('button', { name: 'Section stories…', exact: true }).click()
  await page.getByRole('combobox', { name: 'Section', exact: true }).click()
  await page.getByRole('option', { name: `Section ${index + 1}`, exact: true }).click()
}
async function acceptReview(before) {
  await page.getByRole('button', { name: 'Accept All', exact: true }).waitFor({ timeout: 45000 })
  assert.deepEqual(await model(), before, 'Unaccepted review changed the canonical model')
  assert(readFileSync(source).equals(sourceBytes), 'Unaccepted review wrote the original file')
  await page.getByRole('button', { name: 'Accept All', exact: true }).click()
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
const sectionSemantics = doc => doc.attrs.wordSections.sections.map(({ stories, ...section }) => section)
function preserveSourceParts(output, current) {
  for (const name of ['word/header1.xml', 'word/footer1.xml', 'customXml/item1.xml', '_rels/.rels']) {
    assert(output.readFile(name).equals(zip.readFile(name)), name)
  }
  // Managed sectPr serialization can add an equivalent explicit portrait flag
  // and local namespace binding. Body XML outside those sections stays exact.
  const withoutSections = xml => xml.replace(/<w:sectPr\b[^>]*>[\s\S]*?<\/w:sectPr>/g, '')
  const outputXml = output.readAsText('word/document.xml'), sourceXml = zip.readAsText('word/document.xml')
  assert.equal(withoutSections(outputXml), withoutSections(sourceXml))
  assert.deepEqual(sectionSemantics(current), sourceSections)
  assert.deepEqual(outputXml.match(/<w:docGrid\b[^>]*\/>/g), sourceXml.match(/<w:docGrid\b[^>]*\/>/g))
  assert(readFileSync(source).equals(sourceBytes))
}
async function preview(expected) {
  await page.getByRole('button', { name: 'Print Preview', exact: true }).click()
  await page.waitForFunction(() => document.querySelector('#lexicon-print-pages')?.textContent.includes('BODY1') &&
    ![...document.querySelectorAll('#lexicon-print-preview button')].find(button => button.textContent === 'Export PDF')?.disabled)
  const before = await model()
  for (let index = 0; index < 4; index++) {
    const text = await page.locator('#lexicon-print-pages').innerText()
    if (expected[index]) assert(text.includes(expected[index]), text)
    else assert(!/ORIGINALHEADER|ISOLATEDHEADER|SECTIONCREATED/.test(text), text)
    assert(text.includes(`BODY${index + 1}`), text)
    assert(text.includes('ORIGINALFOOTER'), text)
    await page.screenshot({ path: join(root, `reopened-${index + 1}.png`) })
    if (index < 3) await page.getByRole('button', { name: 'Next page', exact: true }).click()
  }
  assert.deepEqual(await model(), before, 'Preview mutated canonical content')
  await page.getByRole('button', { name: 'Close (Esc)', exact: true }).click()
}

try {
  await launch(source)
  const original = await model()
  sourceSections = sectionSemantics(original)
  await openSections(0)
  assert(await page.getByRole('button', { name: 'Edit selected story', exact: true }).isDisabled())
  await page.getByRole('button', { name: 'Make independent copy', exact: true }).click()
  await acceptReview(original)
  const isolated = await model(), copy = slot(isolated, 0)
  assert.notEqual(copy, 'word/header1.xml')
  assert.equal(slot(isolated, 2), copy)
  assert.equal(slot(isolated, 3), 'word/header1.xml')
  await saveAs(isolatedFile)
  const isolatedZip = new AdmZip(readFileSync(isolatedFile))
  assert(isolatedZip.readFile(copy).equals(zip.readFile('word/header1.xml')))
  preserveSourceParts(isolatedZip, isolated)
  pass('First-section shared-owner isolation requires review, copies exact source bytes and preserves the other explicit owner')

  await openSections(0)
  await page.getByRole('button', { name: 'Edit selected story', exact: true }).click()
  await page.getByTestId('rich-story-text-0').fill('ISOLATEDHEADER')
  await page.getByTestId('rich-story-submit').click()
  await acceptReview(isolated)
  await saveAs(editedFile)
  const editedZip = new AdmZip(readFileSync(editedFile))
  assert(editedZip.readAsText(copy).includes('ISOLATEDHEADER'))
  preserveSourceParts(editedZip, await model())
  pass('An independently copied shared story becomes editable without changing its other source owner')

  const beforeCreate = await model()
  await openSections(1)
  await page.getByRole('button', { name: /^(?:New story|Create story|Create selected story)(?:…)?$/ }).click()
  await page.getByTestId('rich-story-text-0').fill('SECTIONCREATED')
  await page.getByTestId('rich-story-submit').click()
  await acceptReview(beforeCreate)
  const created = await model(), createdPart = slot(created, 1)
  assert.notEqual(createdPart, copy)
  assert.equal(slot(created, 0), copy)
  assert.equal(slot(created, 2), createdPart)
  assert.equal(slot(created, 3), 'word/header1.xml')
  await saveAs(createdFile)
  const createdZip = new AdmZip(readFileSync(createdFile))
  assert(createdZip.readAsText(createdPart).includes('SECTIONCREATED'))
  assert(createdZip.readFile(copy).equals(editedZip.readFile(copy)))
  preserveSourceParts(createdZip, created)
  pass('Selected-section creation publishes a fresh story for its inheritance chain, without changing the source or other explicit owners')

  await openSections(2)
  await page.getByRole('button', { name: /^Suppress/ }).click()
  await acceptReview(created)
  const suppressed = await model(), blankPart = slot(suppressed, 2)
  assert.notEqual(blankPart, createdPart)
  assert.equal(slot(suppressed, 1), createdPart)
  assert.equal(slot(suppressed, 3), 'word/header1.xml')
  await saveAs(suppressedFile)
  const suppressedZip = new AdmZip(readFileSync(suppressedFile))
  assert(!suppressedZip.readAsText(blankPart).includes('<w:t'))
  assert(suppressedZip.readFile(createdPart).equals(createdZip.readFile(createdPart)))
  assert(suppressedZip.readFile(copy).equals(editedZip.readFile(copy)))
  preserveSourceParts(suppressedZip, suppressed)
  pass('Suppression requires review and publishes an explicit blank while retaining inherited content and all source parts')

  await stop(); await launch(suppressedFile)
  await preview(['ISOLATEDHEADER', 'SECTIONCREATED', null, 'ORIGINALHEADER'])
  pass('Fresh-profile reopen renders isolated, newly created, suppressed and original shared-owner stories on their correct pages')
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
