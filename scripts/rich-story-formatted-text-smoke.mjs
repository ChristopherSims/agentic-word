// Real rich-story dialog, review queue and native save/reopen, no mutation mocks.
import { _electron } from 'playwright-core'
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import AdmZip from 'adm-zip'
import { closeTestElectronWithoutSaving } from './test-electron-close.mjs'
mkdirSync(resolve('tmp'), { recursive: true })
const root = mkdtempSync(resolve('tmp/rich-story-formatted-text-'))
const source = join(root, 'source.docx'), saved = join(root, 'edited.docx')
const W = 'http://schemas.openxmlformats.org/wordprocessingml/2006/main'
const R = 'http://schemas.openxmlformats.org/officeDocument/2006/relationships'
const PKG = 'http://schemas.openxmlformats.org/package/2006/relationships'
const zip = new AdmZip()
const add = (name, xml) => zip.addFile(name, Buffer.from(xml))
add('[Content_Types].xml', '<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="xml" ContentType="application/xml"/><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>' +
  [['document', 'document.main'], ['header1', 'header'], ['footer1', 'footer']].map(([id, type]) =>
    `<Override PartName="/word/${id}.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.${type}+xml"/>`).join('') + '</Types>')
add('_rels/.rels', `<Relationships xmlns="${PKG}"><Relationship Id="main" Type="${R}/officeDocument" Target="word/document.xml"/></Relationships>`)
add('word/_rels/document.xml.rels', `<Relationships xmlns="${PKG}"><Relationship Id="header" Type="${R}/header" Target="header1.xml"/><Relationship Id="footer" Type="${R}/footer" Target="footer1.xml"/></Relationships>`)
add('word/document.xml', `<w:document xmlns:w="${W}" xmlns:r="${R}"><w:body><w:p><w:r><w:t>BODYTOKEN</w:t></w:r></w:p><w:sectPr><w:headerReference w:type="default" r:id="header"/><w:footerReference w:type="default" r:id="footer"/><w:pgSz w:w="12240" w:h="15840"/><w:pgMar w:top="2160" w:bottom="1440" w:left="1440" w:right="1440" w:header="360" w:footer="360"/></w:sectPr></w:body></w:document>`)
add('word/header1.xml', `<w:hdr xmlns:w="${W}"><w:p><w:r><w:rPr><w:b/><w:i/><w:u w:val="single"/><w:color w:val="345678"/><w:rFonts w:ascii="Arial" w:hAnsi="Arial"/><w:sz w:val="24"/><w:lang w:val="en-US"/></w:rPr><w:t>UNIFORMTOKEN</w:t></w:r></w:p>` +
  '<w:p><w:r><w:rPr><w:b/></w:rPr><w:t>MIXEDBOLD</w:t></w:r><w:r><w:t>MIXEDPLAIN</w:t></w:r></w:p>' +
  '<w:p>' + Array.from({ length: 65 }, (_, i) =>
    `<w:r>${i % 2 ? '' : '<w:rPr><w:b/></w:rPr>'}<w:t>X</w:t></w:r>`).join('') + '</w:p></w:hdr>')
add('word/footer1.xml', `<w:ftr xmlns:w="${W}"><w:p><w:r><w:t>FOOTERTOKEN</w:t></w:r></w:p></w:ftr>`)
add('customXml/item1.xml', '<retained>unrelated</retained>')
zip.writeZip(source)
let app, page, launches = 0
const report = { artifacts: root, checks: [] }
const pass = text => { report.checks.push(text); console.log(`PASS: ${text}`) }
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
  await page.waitForFunction(() => document.querySelector('.tiptap')?.editor.state.doc.attrs.wordStories?.stories.length === 2)
}
async function stop() { if (app) { await closeTestElectronWithoutSaving(app); app = undefined } }
const stories = () => page.evaluate(() => document.querySelector('.tiptap').editor.getJSON().attrs.wordStories)
async function openDialog() {
  await page.getByRole('button', { name: 'Print Preview', exact: true }).click()
  await page.getByRole('button', { name: 'Native rich stories…', exact: true }).click()
  await page.getByTestId('rich-story-text-0').waitFor()
}
async function saveAs(path) {
  await app.evaluate(({ dialog }, path) => { dialog.showSaveDialog = async () => ({ canceled: false, filePath: path }) }, path)
  await page.getByText('File', { exact: true }).click()
  await page.getByRole('menuitem', { name: /^Save As\b/ }).click()
  await page.waitForFunction(path => document.body.innerText.includes(path), path)
}
try {
  await launch(source)
  const before = await stories()
  const originalMarks = before.stories.find(story => story.kind === 'header').model.content[0].content[0].marks
  assert(originalMarks.some(mark => mark.type === 'bold'))
  await openDialog()
  assert(await page.getByTestId('rich-story-text-0').isEnabled())
  assert(await page.getByTestId('rich-story-run-1-0').isEnabled())
  assert(await page.getByTestId('rich-story-run-1-1').isEnabled())
  assert(await page.getByTestId('rich-story-text-2').isDisabled())
  assert.equal(await page.getByTestId('rich-story-text-0').inputValue(), 'UNIFORMTOKEN')
  await page.getByTestId('rich-story-text-0').fill('EDITEDTOKEN')
  await page.getByTestId('rich-story-run-1-1').fill('EDITEDPLAIN')
  await page.screenshot({ path: join(root, 'editable-and-locked.png') })
  await page.evaluate(() => {
    window.__richMessages = []
    window.__reviewSignals = []
    window.wordapp.on('canonical-edit-review', operation => window.__reviewSignals.push({
      documentId: operation.documentId,
      baseMatches: operation.baseContent === document.querySelector('.tiptap').editor.getHTML()
    }))
    new MutationObserver(() => {
      for (const line of document.body.innerText.split('\n')) {
        if (/failed|rejected|changed|stale|prepared|error|requires|unsupported|review/i.test(line) &&
          !window.__richMessages.includes(line)) window.__richMessages.push(line)
      }
    }).observe(document.body, { childList: true, subtree: true, characterData: true })
  })
  await page.getByTestId('rich-story-submit').click()
  const accept = page.getByRole('button', { name: 'Accept All', exact: true })
  await page.waitForFunction(() => document.body.innerText.includes('Accept All') ||
    window.__richMessages.some(line => line.startsWith('Rich story change failed:')), {}, { timeout: 45000 })
  assert(await accept.isVisible(), JSON.stringify(await page.evaluate(() => window.__richMessages)))
  assert.deepEqual(await stories(), before, 'Unaccepted review must not change the model')
  assert(readFileSync(source).equals(zip.toBuffer()), 'Review must not write source bytes')
  await accept.click()
  await page.waitForFunction(() => JSON.stringify(document.querySelector('.tiptap').editor.getJSON().attrs.wordStories).includes('EDITEDTOKEN'))
  const header = (await stories()).stories.find(story => story.kind === 'header')
  assert.deepEqual(header.model.content[0].content[0].marks, originalMarks)
  const mixedBefore = before.stories.find(story => story.kind === 'header').model.content[1]
  assert.deepEqual(header.model.content[1].content, [mixedBefore.content[0], { ...mixedBefore.content[1], text: 'EDITEDPLAIN' }])
  assert.equal(header.model.content[1].attrs.blockId, mixedBefore.attrs.blockId)
  assert.deepEqual(header.model.content[2].content, before.stories.find(story => story.kind === 'header').model.content[2].content)
  pass('Real controls edit uniform and mixed text independently, keep oversized mixed text locked, and require review')
  await saveAs(saved)
  const output = new AdmZip(readFileSync(saved)), xml = output.readAsText('word/header1.xml')
  assert(xml.includes('EDITEDTOKEN'))
  assert(xml.includes('EDITEDPLAIN'))
  for (const token of ['w:b', 'w:i', 'w:u', 'w:color', '345678', 'Arial', 'en-US']) assert(xml.includes(token), token)
  for (const name of ['word/document.xml', 'word/footer1.xml', 'word/_rels/document.xml.rels', '[Content_Types].xml', 'customXml/item1.xml']) {
    assert(output.readFile(name).equals(zip.readFile(name)), name)
  }
  assert(readFileSync(source).equals(zip.toBuffer()))
  pass('Native Save As retains formatting, other stories, body, relationships and unrelated parts without overwriting source')
  await stop(); await launch(saved); await openDialog()
  assert.equal(await page.getByTestId('rich-story-text-0').inputValue(), 'EDITEDTOKEN')
  assert(await page.getByTestId('rich-story-text-0').isEnabled())
  assert.equal(await page.getByTestId('rich-story-run-1-0').inputValue(), 'MIXEDBOLD')
  assert.equal(await page.getByTestId('rich-story-run-1-1').inputValue(), 'EDITEDPLAIN')
  assert(await page.getByTestId('rich-story-text-2').isDisabled())
  assert.deepEqual((await stories()).stories.find(story => story.kind === 'header').model.content[1].content,
    header.model.content[1].content)
  const reopenedMarks = (await stories()).stories.find(story => story.kind === 'header').model.content[0].content[0].marks
  assert.deepEqual(reopenedMarks, originalMarks)
  await page.getByRole('button', { name: 'Cancel', exact: true }).click()
  await page.waitForFunction(() => ![...document.querySelectorAll('#lexicon-print-preview button')].find(button => button.textContent === 'Export PDF')?.disabled)
  const style = await page.locator('.word-story-rich-preview span').filter({ hasText: 'EDITEDTOKEN' }).last().evaluate(element => {
    const css = getComputedStyle(element)
    return { weight: css.fontWeight, style: css.fontStyle, color: css.color }
  })
  assert.deepEqual(style, { weight: '700', style: 'italic', color: 'rgb(52, 86, 120)' })
  report.reopenedStyle = style
  report.mixedWeights = {}
  for (const [token, weight] of [['MIXEDBOLD', '700'], ['EDITEDPLAIN', '400']]) {
    const actual = await page.locator('.word-story-rich-preview span').filter({ hasText: token }).last()
      .evaluate(element => getComputedStyle(element).fontWeight)
    assert.equal(actual, weight)
    report.mixedWeights[token] = actual
  }
  await page.screenshot({ path: join(root, 'reopened-preview.png') })
  pass('Fresh-profile reopen retains exact run marks, mixed controls and independently bold/normal rendered text')
  report.passed = true
} catch (error) {
  report.error = String(error)
  if (page) report.messages = await page.evaluate(() => window.__richMessages)
  if (page) report.reviewSignals = await page.evaluate(() => window.__reviewSignals)
  if (page) await page.screenshot({ path: join(root, 'failure.png') }).catch(() => {})
  throw error
} finally {
  try { await stop(); report.closedNormally = true }
  finally { writeFileSync(join(root, 'report.json'), JSON.stringify(report, null, 2)); console.log(`Artifacts: ${root}`) }
}
