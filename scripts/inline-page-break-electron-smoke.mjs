// Feature-only native proof: mixed-paragraph page breaks, not release validation.
import { _electron } from 'playwright-core'
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import assert from 'node:assert/strict'
import AdmZip from 'adm-zip'
import { closeTestElectronWithoutSaving } from './test-electron-close.mjs'

const root = mkdtempSync(join(tmpdir(), 'lexicon-inline-page-break-'))
const W = 'http://schemas.openxmlformats.org/wordprocessingml/2006/main'
const report = { artifacts: root, checks: [] }
const pass = text => { report.checks.push(text); console.log(`PASS: ${text}`) }
function fixture(name, content) {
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
    `<w:document xmlns:w="${W}"><w:body><w:p w:rsidR="00112233">` +
    '<w:pPr><w:spacing w:before="120" w:after="80"/></w:pPr>' +
    `<w:r><w:rPr><w:b/></w:rPr>${content}</w:r></w:p>` +
    '<w:sectPr><w:pgSz w:w="12240" w:h="15840"/><w:pgMar w:top="1440" w:right="1440" w:bottom="1440" w:left="1440"/></w:sectPr>' +
    '</w:body></w:document>'))
  zip.addFile('customXml/item1.xml', Buffer.from('<retained>Unrelated package data</retained>'))
  const path = join(root, `${name}.docx`)
  zip.writeZip(path)
  return path
}
const mixed = fixture('mixed-paragraph', '<w:t>Before inline boundary</w:t><w:br w:type="page"/><w:t>After inline boundary</w:t>')
const plain = fixture('author-inline-break', '<w:t>First part second part</w:t>')
const unsupported = fixture('unsupported-column-break', '<w:t>Before column</w:t><w:br w:type="column"/><w:t>After column</w:t>')
let app, page
async function launch(profile) {
  app = await _electron.launch({
    executablePath: resolve('node_modules/electron/dist/electron.exe'),
    args: [resolve('out/main/index.js')],
    env: { ...process.env, LEXICON_USER_DATA_DIR: join(root, profile) }, timeout: 60000
  })
  page = await app.firstWindow()
  await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].setSize(1680, 1000))
  await page.waitForFunction(() => document.querySelector('.tiptap')?.editor && window.wordapp?.file)
}
async function stop() {
  if (!app) return
  const closing = app
  await closeTestElectronWithoutSaving(closing)
  app = undefined
}
async function open(path, text) {
  await app.evaluate(({ dialog }, target) => {
    dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [target] })
  }, path)
  await page.getByRole('button', { name: 'Open Document', exact: true }).click()
  await page.waitForFunction(expected => {
    const el = document.querySelector('.tiptap')
    const snapshot = el?.editor?.getJSON()
    return document.body.innerText.includes(expected.path) && snapshot?.attrs.wordSections &&
      (expected.text === null ? snapshot.content.some(node => node.type === 'wordPreservedBlock')
        : el.editor.state.doc.textContent === expected.text)
  }, { path, text })
  await page.locator('.tiptap.lexicon-paginated-editor').waitFor()
}
const model = () => page.evaluate(() => document.querySelector('.tiptap').editor.getJSON())
function oneParagraph(snapshot, breaks) {
  assert.equal(snapshot.content.length, 1)
  assert.equal(snapshot.content[0].type, 'paragraph')
  assert.equal(snapshot.content[0].content.filter(node => node.type === 'inlinePageBreak').length, breaks)
}
async function save(source, target) {
  assert((await page.locator('body').innerText()).includes(source))
  await app.evaluate(({ dialog }, path) => {
    dialog.showSaveDialog = async () => ({ canceled: false, filePath: path })
  }, target)
  await page.getByText('File', { exact: true }).click()
  await page.getByRole('menuitem', { name: /^Save As\b/ }).click()
  await page.waitForFunction(path => document.body.innerText.includes(path), target)
  return new AdmZip(readFileSync(target))
}
function visiblePreviewText(expected) {
  const box = document.querySelector('.lexicon-page-content')
  const flow = box?.querySelector('.lexicon-page-flow')
  if (!box || !flow) return false
  const clip = box.getBoundingClientRect()
  const walker = document.createTreeWalker(flow, NodeFilter.SHOW_TEXT)
  let text = ''
  while (walker.nextNode()) {
    const range = document.createRange()
    range.selectNodeContents(walker.currentNode)
    if (Array.from(range.getClientRects()).some(rect =>
      rect.right > clip.left + 0.5 && rect.left < clip.right - 0.5 &&
      rect.bottom > clip.top + 0.5 && rect.top < clip.bottom - 0.5)) text += walker.currentNode.textContent
  }
  return expected === undefined ? text : text.includes(expected)
}
async function preview(first, second) {
  await page.getByRole('button', { name: 'Print Preview', exact: true }).click()
  const flow = page.locator('.lexicon-page-content:visible .lexicon-page-flow')
  await flow.waitFor()
  await page.waitForFunction(visiblePreviewText, first)
  assert(!(await page.evaluate(visiblePreviewText)).includes(second))
  await page.screenshot({ path: join(root, 'preview-before-boundary.png') })
  await page.getByRole('button', { name: 'Next page', exact: true }).click()
  await page.waitForFunction(visiblePreviewText, second)
  assert(!(await page.evaluate(visiblePreviewText)).includes(first))
  await page.screenshot({ path: join(root, 'preview-after-boundary.png') })
  await page.getByRole('button', { name: 'Close (Esc)', exact: true }).click()
}
try {
  await launch('mixed-profile')
  const original = readFileSync(mixed)
  await open(mixed, 'Before inline boundaryAfter inline boundary')
  const before = await model()
  oneParagraph(before, 1)
  assert(before.content[0].content.filter(node => node.type === 'text')
    .every(node => (node.marks ?? []).some(mark => mark.type === 'bold')))
  await page.waitForFunction(() => document.querySelector('.tiptap').dataset.editorPageCount === '2')
  await page.waitForFunction(() => {
    const editor = document.querySelector('.tiptap').editor
    let boundary = -1
    editor.state.doc.descendants((node, pos) => { if (node.type.name === 'inlinePageBreak') boundary = pos })
    return boundary > 0 && editor.view.coordsAtPos(boundary + 1, 1).top - editor.view.coordsAtPos(1, 1).top >= 1000
  })
  await page.screenshot({ path: join(root, 'live-inline-break.png') })
  assert.deepEqual(await model(), before)
  await preview('Before inline boundary', 'After inline boundary')
  assert.deepEqual(await model(), before)
  pass('mixed import stays one formatted paragraph; live and preview pages split at the exact inline boundary')
  await page.evaluate(() => document.querySelector('.tiptap').editor.commands.insertContentAt(1, 'Edited '))
  const copy = join(root, 'edited-mixed.docx')
  const zip = await save(mixed, copy)
  const documentXml = zip.readAsText('word/document.xml')
  assert.equal((documentXml.match(/<w:p(?:\s|>)/g) ?? []).length, 1)
  assert.equal((documentXml.match(/<w:br\b[^>]*w:type="page"/g) ?? []).length, 1)
  assert(documentXml.includes('Edited ') && documentXml.includes('w:rsidR="00112233"'))
  assert(documentXml.includes('<w:spacing w:before="120" w:after="80"/>'))
  assert.equal(zip.readAsText('customXml/item1.xml'), new AdmZip(original).readAsText('customXml/item1.xml'))
  assert(readFileSync(mixed).equals(original))
  await stop(); await launch('mixed-profile')
  await open(copy, 'Edited Before inline boundaryAfter inline boundary')
  oneParagraph(await model(), 1)
  pass('mixed paragraph text edits save/restart/reopen with the original paragraph, break, properties and unrelated part retained')
  await page.evaluate(() => {
    const editor = document.querySelector('.tiptap').editor
    let position = -1
    editor.state.doc.descendants((node, pos) => { if (node.type.name === 'inlinePageBreak') position = pos })
    if (position < 0) throw new Error('Inline break unavailable')
    editor.commands.setTextSelection(position + 1)
    editor.view.focus()
  })
  await page.keyboard.press('Backspace')
  oneParagraph(await model(), 0)
  await page.waitForFunction(() => document.querySelector('.tiptap').dataset.editorPageCount === '1')
  const deleted = join(root, 'deleted-inline-break.docx')
  const deletedZip = await save(copy, deleted)
  assert(!/<w:br\b[^>]*w:type="page"/.test(deletedZip.readAsText('word/document.xml')))
  pass('actual Backspace removes only the inline break without splitting or deleting its paragraph')
  await stop(); await launch('author-profile')
  await open(plain, 'First part second part')
  await page.evaluate(() => document.querySelector('.tiptap').editor.commands.setTextSelection(11))
  await page.getByRole('button', { name: 'Insert page break within paragraph', exact: true }).click()
  oneParagraph(await model(), 1)
  await page.waitForFunction(() => document.querySelector('.tiptap').contains(document.activeElement))
  await page.keyboard.press('Control+z')
  oneParagraph(await model(), 0)
  await page.keyboard.press('Control+y')
  oneParagraph(await model(), 1)
  const authored = join(root, 'authored-inline-break.docx')
  await save(plain, authored)
  await stop(); await launch('author-profile')
  await open(authored, 'First part second part')
  oneParagraph(await model(), 1)
  pass('the explicit inline-break toolbar control supports undo/redo and publishes across restart without replacing legacy block breaks')
  await stop(); await launch('unsupported-profile')
  const unsupportedBytes = readFileSync(unsupported)
  await open(unsupported, null)
  assert((await model()).content.some(node => node.type === 'wordPreservedBlock'))
  await page.evaluate(() => document.querySelector('.tiptap').editor.commands.setNodeSelection(0))
  assert(await page.getByRole('button', { name: 'Insert page break within paragraph', exact: true }).isDisabled())
  const preserved = join(root, 'preserved-column-break.docx')
  await save(unsupported, preserved)
  assert(readFileSync(preserved).equals(unsupportedBytes))
  pass('unsupported column breaks stay read-only and no-op copy preserves the exact original archive')
} catch (error) {
  report.error = String(error)
  if (page && !page.isClosed()) {
    report.model = await model().catch(() => null)
    report.pageText = await page.locator('body').innerText().catch(() => '')
    await page.screenshot({ path: join(root, 'failure.png') }).catch(() => {})
  }
  throw error
} finally {
  try { await stop(); report.closedNormally = true }
  finally {
    writeFileSync(join(root, 'report.json'), JSON.stringify(report, null, 2))
    console.log(`Artifacts: ${root}`)
  }
}
