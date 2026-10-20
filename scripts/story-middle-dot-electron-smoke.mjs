// Bounded story feature proof, not migration closure or release validation.
import { _electron } from 'playwright-core'
import AdmZip from 'adm-zip'
import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { closeTestElectronWithoutSaving } from './test-electron-close.mjs'

const root = mkdtempSync(join(tmpdir(), 'lexicon-story-middle-dot-'))
const report = { artifacts: root, checks: [] }
const pass = text => { report.checks.push(text); console.log(`PASS: ${text}`) }
const W = 'http://schemas.openxmlformats.org/wordprocessingml/2006/main'
const R = 'http://schemas.openxmlformats.org/officeDocument/2006/relationships'
const variants = ['first', 'even', 'default']
const zip = new AdmZip()
const add = (name, xml) => zip.addFile(name, Buffer.from(xml))
const storyParts = []
for (const kind of ['header', 'footer']) for (const [index, variant] of variants.entries()) {
  const part = `${kind}${index + 1}.xml`, tag = kind === 'header' ? 'hdr' : 'ftr'
  const alignment = ['left', 'center', 'right'][index], position = [1440, 4320, 7200][index]
  const label = `${kind}${variant}`
  storyParts.push({ kind, variant, part, label, alignment, position })
  add(`word/${part}`, `<w:${tag} xmlns:w="${W}"><w:p w:rsidR="00112233"><w:pPr>` +
    `<w:tabs><w:tab w:val="${alignment}" w:pos="${position}" w:leader="middleDot"/>` +
    (alignment === 'left' ? '<w:tab w:val="right" w:pos="7200"/>' : '') + '</w:tabs>' +
    '<w:spacing w:after="0"/></w:pPr><w:r><w:rPr><w:rFonts w:ascii="Arial" w:hAnsi="Arial"/>' +
    `${index === 0 ? '<w:b/>' : ''}<w:sz w:val="22"/></w:rPr><w:t>${label}</w:t><w:tab/><w:t>Target</w:t>` +
    (alignment === 'left' ? '<w:tab/><w:t>End</w:t>' : '') + `</w:r></w:p></w:${tag}>`)
}
add('[Content_Types].xml', '<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">' +
  '<Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>' +
  '<Default Extension="xml" ContentType="application/xml"/>' +
  '<Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/>' +
  '<Override PartName="/word/settings.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.settings+xml"/>' +
  storyParts.map(({ kind, part }) => `<Override PartName="/word/${part}" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.${kind}+xml"/>`).join('') +
  '</Types>')
add('_rels/.rels', `<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="main" Type="${R}/officeDocument" Target="word/document.xml"/></Relationships>`)
add('word/_rels/document.xml.rels', '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">' +
  storyParts.map(({ kind, variant, part }) => `<Relationship Id="${kind}${variant}" Type="${R}/${kind}" Target="${part}"/>`).join('') +
  `<Relationship Id="settings" Type="${R}/settings" Target="settings.xml"/></Relationships>`)
add('word/settings.xml', `<w:settings xmlns:w="${W}"><w:evenAndOddHeaders/></w:settings>`)
add('word/document.xml', `<w:document xmlns:w="${W}" xmlns:r="${R}"><w:body>` +
  ['One', 'Two', 'Three'].map((word, index) => '<w:p>' + (index ? '<w:pPr><w:pageBreakBefore/></w:pPr>' : '') +
    `<w:r><w:t>Body${word}</w:t></w:r></w:p>`).join('') +
  '<w:sectPr>' + storyParts.map(({ kind, variant }) =>
    `<w:${kind}Reference w:type="${variant}" r:id="${kind}${variant}"/>`).join('') +
  '<w:pgSz w:w="12240" w:h="15840"/>' +
  '<w:pgMar w:top="2160" w:bottom="2160" w:left="1440" w:right="1440" w:header="360" w:footer="360"/>' +
  '<w:titlePg/></w:sectPr></w:body></w:document>')
add('customXml/item1.xml', '<retained>Unrelated story fixture data</retained>')
const source = join(root, 'middle-dot-stories.docx')
zip.writeZip(source)
let app, page
async function launch(profile) {
  app = await _electron.launch({ executablePath: resolve('node_modules/electron/dist/electron.exe'),
    args: [resolve('out/main/index.js')], env: { ...process.env, LEXICON_USER_DATA_DIR: join(root, profile) }, timeout: 60000 })
  page = await app.firstWindow()
  await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].setSize(1680, 1000))
  await page.waitForFunction(() => document.querySelector('.tiptap')?.editor && window.wordapp?.file)
  const reload = await page.evaluate(() => {
    const previous = localStorage.getItem('aw-inlineSuggestionsEnabled')
    localStorage.setItem('aw-inlineSuggestionsEnabled', 'false')
    return previous !== 'false'
  })
  if (reload) { await page.reload(); await page.waitForFunction(() => document.querySelector('.tiptap')?.editor && window.wordapp?.file) }
}
async function stop() { if (app) { await closeTestElectronWithoutSaving(app); app = undefined } }
async function open(path) {
  await app.evaluate(({ dialog }, path) => { dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [path] }) }, path)
  await page.getByRole('button', { name: 'Open Document', exact: true }).click()
  await page.waitForFunction(path => document.body.innerText.includes(path) &&
    document.querySelector('.tiptap')?.editor.getJSON().attrs.wordStories?.stories?.length === 6, path)
}
const model = () => page.evaluate(() => document.querySelector('.tiptap').editor.getJSON())
async function preview() {
  const before = await model()
  const visible = []
  await page.getByRole('button', { name: 'Print Preview', exact: true }).click()
  await page.waitForFunction(() => {
    const button = Array.from(document.querySelectorAll('#lexicon-print-preview button')).find(button => button.textContent === 'Export PDF')
    return button && !button.disabled && document.querySelectorAll('#lexicon-print-pages [data-word-tab-leader="middleDot"]').length >= 2
  })
  for (const [index, variant] of variants.entries()) {
    if (index) await page.getByRole('button', { name: 'Next page', exact: true }).click()
    await page.waitForFunction(variant => {
      const text = document.querySelector('#lexicon-print-pages')?.textContent ?? ''
      return text.includes(`header${variant}`) && text.includes(`footer${variant}`)
    }, variant)
    const painted = await page.locator('#lexicon-print-pages [data-word-tab-leader="middleDot"]').evaluateAll(elements =>
      elements.map(element => ({ text: element.textContent, width: element.getBoundingClientRect().width,
        overflow: getComputedStyle(element).overflowX })))
    assert.equal(painted.length, 2)
    assert(painted.every(item => /^\u00b7+$/.test(item.text) && item.width > 0 && item.overflow === 'hidden'))
    visible.push(await page.locator('#lexicon-print-pages').innerText())
    await page.screenshot({ path: join(root, `${JSON.stringify(before).includes('Changed') ? 'edited' : 'source'}-${variant}-preview.png`) })
  }
  assert.deepEqual(await model(), before)
  assert(!JSON.stringify(before).includes('\u00b7'))
  return visible
}
async function saveAs(path) {
  await app.evaluate(({ dialog }, path) => { dialog.showSaveDialog = async () => ({ canceled: false, filePath: path }) }, path)
  await page.getByText('File', { exact: true }).click()
  await page.getByRole('menuitem', { name: /^Save As\b/ }).click()
  await page.waitForFunction(path => document.body.innerText.includes(path), path)
}
try {
  await launch('profile'); await open(source)
  writeFileSync(join(root, 'captured-model.json'), JSON.stringify(await model(), null, 2))
  await preview()
  await page.screenshot({ path: join(root, 'middle-dot-preview.png') })
  pass('actual default/first/even header/footer preview paints middle-dot glyphs without canonical text mutation')
  await page.getByRole('button', { name: 'Close (Esc)', exact: true }).click()
  const unchanged = join(root, 'unchanged.docx')
  await saveAs(unchanged)
  assert(readFileSync(unchanged).equals(readFileSync(source)))
  pass('unchanged story save retains the exact native archive')
  await page.evaluate(path => {
    const editor = document.querySelector('.tiptap').editor
    const stories = structuredClone(editor.state.doc.attrs.wordStories)
    const story = stories.stories.find(story => story.kind === 'header' && story.variant === 'first')
    const replace = node => {
      if (typeof node.text === 'string') node.text = node.text.replace('Target', 'Changed')
      for (const child of node.content ?? []) replace(child)
    }
    replace(story.model)
    window.__storyToolDone = false
    window.wordapp.agent.executeTool('native_document_edit', {
      version: 1, domain: 'storyRich',
      operation: { op: 'update', kind: 'header', variant: 'first', model: story.model }
    }, {
      documentId: localStorage.getItem('lexicon-active-document-id') || 'default',
      documentContent: editor.getHTML(), currentFilePath: path, currentBranch: 'main'
    }).then(result => { window.__storyToolResult = result; window.__storyToolDone = true })
      .catch(error => { window.__storyToolResult = { success: false, error: String(error) }; window.__storyToolDone = true })
  }, unchanged)
  const deadline = Date.now() + 60000
  let approved = false
  while (Date.now() < deadline) {
    const approve = page.getByRole('button', { name: 'Approve', exact: true })
    if (await approve.isVisible().catch(() => false)) { await approve.click(); approved = true }
    const accept = page.getByRole('button', { name: 'Accept All', exact: true })
    if (await accept.isVisible().catch(() => false)) await accept.click()
    if (await page.evaluate(() => window.__storyToolDone &&
      (window.__storyToolResult?.success !== true ||
        JSON.stringify(document.querySelector('.tiptap').editor.getJSON().attrs.wordStories).includes('Changed')))) break
    await page.waitForTimeout(100)
  }
  report.toolResult = await page.evaluate(() => window.__storyToolResult)
  assert(approved && report.toolResult?.success === true, JSON.stringify(report.toolResult))
  const edited = join(root, 'edited.docx')
  await saveAs(edited)
  const after = new AdmZip(readFileSync(edited))
  assert(after.readAsText('word/header1.xml').includes('Changed'))
  for (const part of ['word/document.xml', 'word/_rels/document.xml.rels', 'customXml/item1.xml',
    ...storyParts.filter(story => story.part !== 'header1.xml').map(story => `word/${story.part}`)]) {
    assert(after.readFile(part).equals(zip.readFile(part)), part)
  }
  assert(after.readAsText('word/header1.xml').includes('w:leader="middleDot"'))
  await stop(); await launch('profile'); await open(edited)
  assert((await preview()).join('\n').includes('Changed'))
  pass('native story text edits save and reopen retaining stops and unrelated package parts')
} catch (error) {
  report.error = String(error)
  if (page && !page.isClosed()) {
    report.pageText = await page.locator('body').innerText().catch(() => '')
    await page.screenshot({ path: join(root, 'failure.png') }).catch(() => {})
  }
  throw error
} finally {
  try { await stop(); report.closedNormally = true }
  finally { writeFileSync(join(root, 'report.json'), JSON.stringify(report, null, 2)); console.log(`Artifacts: ${root}`) }
}
