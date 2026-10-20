// Feature-only body-tab proof. No release, physical-printer or closure checks.
import { _electron } from 'playwright-core'
import AdmZip from 'adm-zip'
import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { closeTestElectronWithoutSaving } from './test-electron-close.mjs'

const right = process.argv.includes('--right')
const center = process.argv.includes('--center')
assert(!(right && center), 'Choose one tab alignment')
const aligned = right || center
const alignment = center ? 'center' : right ? 'right' : 'left'
const firstStop = aligned ? 192 : 96
const root = mkdtempSync(join(tmpdir(), aligned ? `lexicon-${alignment}-body-tabs-` : 'lexicon-body-tabs-'))
const report = { artifacts: root, checks: [] }
const pass = text => { report.checks.push(text); console.log(`PASS: ${text}`) }
function fixture(name, before = 'Before', stopCount = 2, payload = '<w:tab/>', tail = 'After', mixed = false, stopOrigin = firstStop) {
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
    '<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:body>' +
    '<w:p w:rsidR="00112233"><w:pPr><w:tabs>' +
    Array.from({ length: stopCount }, (_, index) =>
      `<w:tab w:val="${mixed && index === 1 ? 'decimal' : alignment}" w:pos="${stopOrigin * 15 * (index + 1)}"/>`).join('') +
    '</w:tabs></w:pPr><w:r><w:rPr><w:rFonts w:ascii="Arial" w:hAnsi="Arial"/><w:b/><w:sz w:val="24"/></w:rPr>' +
    `<w:t>${before}</w:t>${payload}<w:t>${tail}</w:t></w:r></w:p>` +
    '<w:sectPr><w:pgSz w:w="12240" w:h="15840"/><w:pgMar w:top="1440" w:right="1440" w:bottom="1440" w:left="1440"/></w:sectPr>' +
    '</w:body></w:document>'))
  zip.addFile('customXml/item1.xml', Buffer.from('<retained>Unrelated package data</retained>'))
  const path = join(root, `${name}.docx`)
  zip.writeZip(path)
  return path
}
const source = fixture(`explicit-${alignment}-tabs`)
const malformed = fixture('malformed-tab', 'Before', 2, '<w:tab unexpected="true"/>')
const overflow = center
  ? fixture('overlapping-center-tail', 'Prefix already here', 2, '<w:tab/>', 'This trailing segment is too wide')
  : right
  ? fixture('unfitting-right-tail', 'Before', 2, '<w:tab/>', 'This trailing segment is too wide')
  : fixture('unfitting-tab', 'This text already extends beyond the only explicit stop', 1)
const mixed = aligned ? fixture(`unsupported-${alignment}-decimal-stops`, 'Before', 2, '<w:tab/>', 'After', true) : null
const rightOverflow = center
  ? fixture('center-tail-past-content-edge', 'Before', 1, '<w:tab/>', 'Long trailing segment', false, 576) : null
let app, page
async function launch(profile) {
  app = await _electron.launch({
    executablePath: resolve('node_modules/electron/dist/electron.exe'), args: [resolve('out/main/index.js')],
    env: { ...process.env, LEXICON_USER_DATA_DIR: join(root, profile) }, timeout: 60000
  })
  page = await app.firstWindow()
  await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].setSize(1680, 1000))
  await page.waitForFunction(() => document.querySelector('.tiptap')?.editor && window.wordapp?.file)
}
async function stop() {
  if (!app) return
  await closeTestElectronWithoutSaving(app)
  app = undefined
}
async function open(path, tabs) {
  await app.evaluate(({ dialog }, path) => {
    dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [path] })
  }, path)
  await page.getByRole('button', { name: 'Open Document', exact: true }).click()
  await page.waitForFunction(({ path, tabs }) => {
    const editor = document.querySelector('.tiptap')?.editor
    let count = 0
    editor?.state.doc.descendants(node => { if (node.type.name === 'wordTab') count++ })
    return document.body.innerText.includes(path) && editor?.getJSON().attrs.wordSections && count === tabs
  }, { path, tabs })
}
const model = () => page.evaluate(() => document.querySelector('.tiptap').editor.getJSON())
function paragraph(snapshot, count, text) {
  assert.equal(snapshot.content.length, 1)
  assert.equal(snapshot.content[0].type, 'paragraph')
  assert.equal(snapshot.content[0].content.filter(node => node.type === 'wordTab').length, count)
  if (text !== undefined) assert.equal(snapshot.content[0].content.map(node => node.text ?? '').join(''), text)
}
async function saveAs(target) {
  await app.evaluate(({ dialog }, path) => {
    dialog.showSaveDialog = async () => ({ canceled: false, filePath: path })
  }, target)
  await page.getByText('File', { exact: true }).click()
  await page.getByRole('menuitem', { name: /^Save As\b/ }).click()
  await page.waitForFunction(path => document.body.innerText.includes(path), target)
  return new AdmZip(readFileSync(target))
}
async function liveStop(word = 'After', expected = firstStop) {
  if (aligned) {
    await page.waitForFunction(({ word, expected, center }) => {
      const p = document.querySelector('.tiptap p[data-word-format]')
      if (!p) return false
      const walker = document.createTreeWalker(p, NodeFilter.SHOW_TEXT)
      while (walker.nextNode()) {
        const at = walker.currentNode.textContent.indexOf(word)
        if (at < 0) continue
        const range = document.createRange()
        range.setStart(walker.currentNode, at); range.setEnd(walker.currentNode, at + word.length)
        const rect = range.getBoundingClientRect()
        const edge = ((center ? (rect.left + rect.right) / 2 : rect.right) - p.getBoundingClientRect().left) /
          (p.getBoundingClientRect().width / 624)
        return Math.abs(edge - expected) <= 1.5
      }
      return false
    }, { word, expected, center })
    return
  }
  await page.waitForFunction(() => {
    const editor = document.querySelector('.tiptap').editor
    let position = -1
    editor.state.doc.descendants((node, pos) => {
      if (node.type.name === 'wordTab' && position < 0) position = pos
    })
    return position > 0 && Math.abs(editor.view.coordsAtPos(position + 1, 1).left -
      editor.view.coordsAtPos(1, 1).left - 96) <= 1.5
  })
}
// The preview is a clipped column surface. Read actual text rectangles, not
// innerText of content that belongs to another column or physical page.
function previewGap(input) {
  const { expected, right = false, center = false } = typeof input === 'object' && input !== null
    ? input : { expected: input }
  const flow = document.querySelector('.lexicon-page-content .lexicon-page-flow')
  const box = flow?.parentElement
  if (!box) return null
  const positions = {}
  const walker = document.createTreeWalker(flow, NodeFilter.SHOW_TEXT)
  while (walker.nextNode()) {
    for (const word of ['Before', 'After']) {
      const at = walker.currentNode.textContent.indexOf(word)
      if (at < 0) continue
      const range = document.createRange()
      range.setStart(walker.currentNode, at); range.setEnd(walker.currentNode, at + word.length)
      const rect = range.getBoundingClientRect()
      positions[word] = center && word === 'After' ? (rect.left + rect.right) / 2
        : rect[right && word === 'After' ? 'right' : 'left']
    }
  }
  const gap = positions.Before != null && positions.After != null
    ? (positions.After - positions.Before) / (box.getBoundingClientRect().width / 624) : null
  return expected === undefined ? gap : gap !== null && Math.abs(gap - expected) <= 1.5
}
async function refusePrint(path, profile) {
  await stop(); await launch(profile); await open(path, 1)
  const before = await model()
  await page.getByRole('button', { name: 'Print Preview', exact: true }).click()
  await page.waitForFunction(() => Array.from(
    document.querySelectorAll('#lexicon-print-pages > .MuiTypography-root')
  ).some(element => /tab/i.test(element.textContent) && /stop|fit|overflow|overlap/i.test(element.textContent) &&
    !/calculating|TypeError|ReferenceError|cannot read|undefined|not a function/i.test(element.textContent)))
  assert(await page.getByRole('button', { name: 'Export PDF', exact: true }).isDisabled())
  assert.deepEqual(await model(), before)
}
try {
  await launch('supported-profile')
  const original = readFileSync(source)
  await open(source, 1)
  const before = await model()
  paragraph(before, 1, 'BeforeAfter')
  await liveStop()
  await page.evaluate(() => document.querySelector('.tiptap').editor.view.focus())
  await page.keyboard.press('Tab')
  // The existing capture handler inserts literal tab text. This feature must
  // not turn that key into the new structural atom or alter legacy navigation.
  paragraph(await model(), 1, 'BeforeAfter\t')
  await page.keyboard.press('Backspace')
  assert.deepEqual(await model(), before)
  await page.screenshot({ path: join(root, 'live-explicit-tab.png') })
  assert.deepEqual(await model(), before)
  await page.getByRole('button', { name: 'Print Preview', exact: true }).click()
  await page.waitForFunction(previewGap, { expected: firstStop, right, center })
  const gap = await page.evaluate(previewGap, { right, center })
  assert(Math.abs(gap - firstStop) <= 1.5, `Preview stop ${gap}`)
  await page.screenshot({ path: join(root, 'preview-explicit-tab.png') })
  await page.getByRole('button', { name: 'Close (Esc)', exact: true }).click()
  assert.deepEqual(await model(), before)
  pass('live and measured preview use the same explicit stop without changing canonical JSON')
  await page.evaluate(() => {
    const editor = document.querySelector('.tiptap').editor
    editor.commands.setTextSelection({ from: 1, to: 7 }); editor.view.focus()
  })
  await page.keyboard.type('Prior')
  const edited = join(root, 'edited-tabs.docx')
  const zip = await saveAs(edited)
  const xml = zip.readAsText('word/document.xml')
  assert(xml.includes('Prior') && xml.includes('w:rsidR="00112233"'))
  assert(xml.includes('<w:tabs>') && xml.includes(`w:pos="${firstStop * 15}"`) &&
    xml.includes(`w:pos="${firstStop * 30}"`))
  if (aligned) assert(xml.includes(`w:val="${alignment}"`))
  assert(xml.includes('w:ascii="Arial"') && xml.includes('w:hAnsi="Arial"'))
  assert.equal(zip.readAsText('customXml/item1.xml'), new AdmZip(original).readAsText('customXml/item1.xml'))
  assert(readFileSync(source).equals(original))
  await stop(); await launch('supported-profile'); await open(edited, 1)
  paragraph(await model(), 1, 'PriorAfter')
  pass('source-bound text editing saves/restarts/reopens with tab stops, run properties and unrelated parts retained')
  await page.evaluate(() => {
    const editor = document.querySelector('.tiptap').editor
    editor.commands.setTextSelection(editor.state.doc.content.size - 1)
  })
  const loaded = await model()
  await page.getByRole('button', { name: 'Insert tab at explicit stop', exact: true }).click()
  paragraph(await model(), 2, 'PriorAfter')
  await page.waitForFunction(() => document.querySelector('.tiptap').contains(document.activeElement))
  await page.keyboard.press('Control+z')
  assert.deepEqual(await model(), loaded)
  await page.keyboard.press('Control+y')
  paragraph(await model(), 2)
  await page.keyboard.type('Tail')
  const authored = join(root, 'authored-tabs.docx')
  await saveAs(authored)
  await stop(); await launch('supported-profile'); await open(authored, 2)
  paragraph(await model(), 2, 'PriorAfterTail')
  if (aligned) { await liveStop(); await liveStop('Tail', firstStop * 2) }
  pass('explicit toolbar insertion has isolated undo/redo and continued typing survives source-owned save/restart')
  await refusePrint(overflow, 'overflow-profile')
  pass('running past the explicit stop set refuses Print/PDF rather than guessing a default stop')
  if (rightOverflow) {
    await refusePrint(rightOverflow, 'right-edge-overflow-profile')
    pass('centered trailing text beyond the content edge refuses Print/PDF')
  }
  await stop(); await launch('malformed-profile'); await open(malformed, 0)
  assert(await page.getByRole('button', { name: 'Insert tab at explicit stop', exact: true }).isDisabled())
  const preserved = join(root, 'preserved-malformed.docx')
  await saveAs(preserved)
  assert(readFileSync(preserved).equals(readFileSync(malformed)))
  pass('malformed tab payload stays protected and unchanged save preserves the exact archive')
  if (mixed) {
    await stop(); await launch('mixed-profile'); await open(mixed, 0)
    assert(await page.getByRole('button', { name: 'Insert tab at explicit stop', exact: true }).isDisabled())
    const preservedMixed = join(root, 'preserved-mixed.docx')
    await saveAs(preservedMixed)
    assert(readFileSync(preservedMixed).equals(readFileSync(mixed)))
    pass('unsupported stop mixtures stay protected and unchanged copies retain the exact archive')
  }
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
  finally { writeFileSync(join(root, 'report.json'), JSON.stringify(report, null, 2)); console.log(`Artifacts: ${root}`) }
}
