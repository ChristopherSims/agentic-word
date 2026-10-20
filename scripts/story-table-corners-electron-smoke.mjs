// Source-owned table-corner feature proof, not release or migration closure.
import { _electron } from 'playwright-core'
import AdmZip from 'adm-zip'
import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { closeTestElectronWithoutSaving } from './test-electron-close.mjs'

const root = mkdtempSync(join(tmpdir(), 'lexicon-story-table-corners-'))
const source = join(root, 'corner-stories.docx')
const report = { artifacts: root, checks: [] }
const pass = text => { report.checks.push(text); console.log(`PASS: ${text}`) }
const W = 'http://schemas.openxmlformats.org/wordprocessingml/2006/main'
const R = 'http://schemas.openxmlformats.org/officeDocument/2006/relationships'
const REL = 'http://schemas.openxmlformats.org/package/2006/relationships'
const variants = ['first', 'even', 'default']
const parts = ['header', 'footer'].flatMap(kind =>
  variants.map((variant, index) => ({ kind, variant, part: `${kind}${index + 1}.xml`, id: `${kind}${index + 1}` })))
const zip = new AdmZip()
const add = (name, text) => zip.addFile(name, Buffer.from(text))
add('[Content_Types].xml', '<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">' +
  '<Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>' +
  '<Default Extension="xml" ContentType="application/xml"/>' +
  '<Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/>' +
  '<Override PartName="/word/styles.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.styles+xml"/>' +
  '<Override PartName="/word/settings.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.settings+xml"/>' +
  parts.map(item => `<Override PartName="/word/${item.part}" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.${item.kind}+xml"/>`).join('') +
  '</Types>')
add('_rels/.rels', `<Relationships xmlns="${REL}"><Relationship Id="document" Type="${R}/officeDocument" Target="word/document.xml"/></Relationships>`)
add('word/_rels/document.xml.rels', `<Relationships xmlns="${REL}">` +
  parts.map(item => `<Relationship Id="${item.id}" Type="${R}/${item.kind}" Target="${item.part}"/>`).join('') +
  `<Relationship Id="styles" Type="${R}/styles" Target="styles.xml"/><Relationship Id="settings" Type="${R}/settings" Target="settings.xml"/></Relationships>`)
add('word/settings.xml', `<w:settings xmlns:w="${W}"><w:evenAndOddHeaders/></w:settings>`)
const region = (type, fill, extra = '') =>
  `<w:tblStylePr w:type="${type}">${extra}<w:tcPr><w:shd w:val="clear" w:fill="${fill}"/></w:tcPr></w:tblStylePr>`
add('word/styles.xml', `<w:styles xmlns:w="${W}"><w:docDefaults>` +
  '<w:rPrDefault><w:rPr><w:rFonts w:ascii="Arial" w:hAnsi="Arial"/><w:sz w:val="20"/></w:rPr></w:rPrDefault>' +
  '<w:pPrDefault><w:pPr><w:spacing w:before="0" w:after="0"/></w:pPr></w:pPrDefault></w:docDefaults>' +
  '<w:style w:type="table" w:styleId="CornerBase"><w:name w:val="Corner base"/>' +
  region('band1Horz', 'CCDDEE') + region('band2Horz', 'DDEECC') +
  region('firstCol', 'CCAAFF') + region('lastCol', 'FFCCAA') +
  region('firstRow', 'FFEEAA') + region('lastRow', 'AACCFF') + '</w:style>' +
  '<w:style w:type="table" w:styleId="CornerTable"><w:name w:val="Corner table"/><w:basedOn w:val="CornerBase"/>' +
  [['nwCell', 'FF0000'], ['neCell', '00FF00'], ['swCell', '0000FF'], ['seCell', 'FFFF00']]
    .map(([type, fill]) => region(type, fill, '<w:pPr><w:jc w:val="center"/></w:pPr><w:rPr><w:b/></w:rPr>')).join('') +
  '</w:style></w:styles>')
for (const item of parts) {
  const tag = item.kind === 'header' ? 'hdr' : 'ftr'
  add(`word/${item.part}`, `<w:${tag} xmlns:w="${W}"><w:tbl><w:tblPr><w:tblStyle w:val="CornerTable"/>` +
    '<w:tblLook w:val="01E0" w:firstRow="1" w:lastRow="1" w:firstColumn="1" w:lastColumn="1" w:noHBand="0" w:noVBand="0"/>' +
    '</w:tblPr><w:tblGrid>' + '<w:gridCol w:w="2340"/>'.repeat(4) + '</w:tblGrid>' +
    Array.from({ length: 4 }, (_, row) => '<w:tr>' + Array.from({ length: 4 }, (_, column) =>
      `<w:tc><w:p><w:r><w:t>${item.kind}${item.variant}${row}${column}</w:t></w:r></w:p></w:tc>`).join('') + '</w:tr>').join('') +
    `</w:tbl></w:${tag}>`)
}
add('word/document.xml', `<w:document xmlns:w="${W}" xmlns:r="${R}"><w:body>` +
  ['BodyOne', 'BodyTwo', 'BodyThree'].map((text, index) => '<w:p>' +
    (index ? '<w:pPr><w:pageBreakBefore/></w:pPr>' : '') + `<w:r><w:t>${text}</w:t></w:r></w:p>`).join('') +
  '<w:sectPr>' + parts.map(item => `<w:${item.kind}Reference w:type="${item.variant}" r:id="${item.id}"/>`).join('') +
  '<w:pgSz w:w="12240" w:h="15840"/>' +
  '<w:pgMar w:top="2880" w:bottom="2880" w:left="1440" w:right="1440" w:header="720" w:footer="720"/>' +
  '<w:titlePg/></w:sectPr></w:body></w:document>')
add('customXml/item1.xml', '<preserve>corner-fixture-sentinel</preserve>')
const original = zip.toBuffer()
writeFileSync(source, original)
let app, page
async function launch() {
  app = await _electron.launch({ executablePath: resolve('node_modules/electron/dist/electron.exe'),
    args: [resolve('out/main/index.js')], env: { ...process.env, LEXICON_USER_DATA_DIR: join(root, 'profile') } })
  page = await app.firstWindow()
  await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].setSize(1680, 1100))
  await page.waitForFunction(() => document.querySelector('.tiptap')?.editor && window.wordapp?.file)
  const reload = await page.evaluate(() => {
    const old = localStorage.getItem('aw-inlineSuggestionsEnabled')
    localStorage.setItem('aw-inlineSuggestionsEnabled', 'false')
    return old !== 'false'
  })
  if (reload) {
    await page.reload()
    await page.waitForFunction(() => document.querySelector('.tiptap')?.editor && window.wordapp?.file)
  }
}
async function stop() {
  if (app) { await closeTestElectronWithoutSaving(app); app = undefined }
}
const model = () => page.evaluate(() => document.querySelector('.tiptap').editor.getJSON())
async function open(path) {
  await app.evaluate(({ dialog }, path) => { dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [path] }) }, path)
  await page.getByRole('button', { name: 'Open Document', exact: true }).click()
  await page.waitForFunction(path => document.body.innerText.includes(path) &&
    document.querySelector('.tiptap')?.editor.getJSON().attrs.wordStories?.stories?.length === 6, path)
}
async function saveAs(path) {
  await app.evaluate(({ dialog }, path) => { dialog.showSaveDialog = async () => ({ canceled: false, filePath: path }) }, path)
  await page.getByText('File', { exact: true }).click()
  await page.getByRole('menuitem', { name: /^Save As\b/ }).click()
  await page.waitForFunction(path => document.body.innerText.includes(path), path)
}
async function preview(prefix) {
  const before = await model()
  await page.getByRole('button', { name: 'Print Preview', exact: true }).click()
  await page.waitForFunction(() => Array.from(document.querySelectorAll('button'))
    .some(button => button.textContent === 'Export PDF' && !button.disabled))
  for (const [index, variant] of variants.entries()) {
    if (index) await page.getByRole('button', { name: 'Next page', exact: true }).click()
    await page.waitForFunction(variant => {
      const text = document.querySelector('#lexicon-print-pages')?.textContent ?? ''
      return text.includes(`header${variant}00`) && text.includes(`footer${variant}00`)
    }, variant)
    const tables = await page.locator('#lexicon-print-pages table').evaluateAll(elements => elements.map(table =>
      Array.from(table.querySelectorAll('td')).map(cell => {
        const paragraph = cell.querySelector('p')
        const walker = document.createTreeWalker(paragraph, NodeFilter.SHOW_TEXT)
        let textParent = paragraph
        while (walker.nextNode()) if (walker.currentNode.textContent.trim()) {
          textParent = walker.currentNode.parentElement; break
        }
        return { text: cell.textContent, background: getComputedStyle(cell).backgroundColor,
          weight: getComputedStyle(textParent).fontWeight, align: getComputedStyle(paragraph).textAlign }
      })))
    assert.equal(tables.length, 2)
    for (const cells of tables) {
      assert.equal(cells.length, 16)
      for (const [position, color] of [[0, 'rgb(255, 0, 0)'], [3, 'rgb(0, 255, 0)'],
        [12, 'rgb(0, 0, 255)'], [15, 'rgb(255, 255, 0)']]) {
        assert.equal(cells[position].background, color)
        assert(Number(cells[position].weight) >= 600, JSON.stringify(cells[position]))
        assert.equal(cells[position].align, 'center')
      }
      assert.equal(cells[1].background, 'rgb(255, 238, 170)')
      assert.equal(cells[4].background, 'rgb(204, 170, 255)')
      assert.equal(cells[5].background, 'rgb(204, 221, 238)')
      assert.equal(cells[9].background, 'rgb(221, 238, 204)')
    }
    report[`${prefix}-${variant}`] = tables
    await page.screenshot({ path: join(root, `${prefix}-${variant}.png`) })
    for (const [tableIndex, kind] of ['header', 'footer'].entries()) {
      for (let attempt = 0; ; attempt++) {
        try {
          await page.locator('#lexicon-print-pages table').nth(tableIndex)
            .screenshot({ path: join(root, `${prefix}-${variant}-${kind}-table.png`) })
          break
        } catch (error) {
          // Loaded-font fit can replace preview DOM while an element capture
          // is waiting. Reacquire only for that race, never for failed checks.
          if (attempt >= 2 || !/not attached|detached/i.test(String(error))) throw error
          await page.waitForFunction(variant => {
            const text = document.querySelector('#lexicon-print-pages')?.textContent ?? ''
            return text.includes(`header${variant}00`) && text.includes(`footer${variant}00`) &&
              document.fonts.status === 'loaded'
          }, variant)
        }
      }
    }
  }
  await page.getByRole('button', { name: 'Close (Esc)', exact: true }).click()
  assert.deepEqual(await model(), before)
}
try {
  await launch(); await open(source); await preview('source')
  pass('all six story variants paint actual corner, edge and band formatting without canonical mutation')
  const saved = join(root, 'unchanged-corners.docx')
  await saveAs(saved)
  assert(readFileSync(saved).equals(readFileSync(source)))
  pass('unchanged native save retains the complete exact source archive')
  await stop(); await launch(); await open(saved); await preview('reopened')
  assert(readFileSync(source).equals(original))
  pass('save and restart retain source-owned corner formatting and unchanged package')
  await page.evaluate(() => {
    const editor = document.querySelector('.tiptap').editor
    let found = false
    editor.state.doc.descendants((node, position) => {
      if (!found && node.isText && node.text === 'BodyOne') {
        editor.view.dispatch(editor.state.tr.insertText('Changed', position, position + node.text.length))
        found = true
      }
    })
    if (!found) throw new Error('Source-owned body text not found')
  })
  const edited = join(root, 'edited-corners.docx')
  await saveAs(edited)
  const after = new AdmZip(readFileSync(edited))
  assert(after.readAsText('word/document.xml').includes('Changed'))
  assert.deepEqual(after.getEntries().map(entry => entry.entryName).sort(), zip.getEntries().map(entry => entry.entryName).sort())
  for (const entry of zip.getEntries()) if (entry.entryName !== 'word/document.xml') {
    assert(after.readFile(entry.entryName).equals(zip.readFile(entry.entryName)), entry.entryName)
  }
  await stop(); await launch(); await open(edited); await preview('body-edited')
  assert(await page.evaluate(() => document.querySelector('.tiptap').editor.state.doc.textContent.includes('Changed')))
  pass('ordinary body edits save and restart without changing story, style, relationship or custom package parts')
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
