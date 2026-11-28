// Native multi-section story placement proof, not external Word certification.
import { _electron } from 'playwright-core'
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync, existsSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { spawnSync } from 'node:child_process'
import AdmZip from 'adm-zip'
import { closeTestElectronWithoutSaving } from './test-electron-close.mjs'

mkdirSync(resolve('tmp'), { recursive: true })
const root = mkdtempSync(resolve('tmp/section-story-placement-'))
const source = join(root, 'source.docx'), saved = join(root, 'unchanged.docx'), pdf = join(root, 'variants.pdf')
const W = 'http://schemas.openxmlformats.org/wordprocessingml/2006/main'
const R = 'http://schemas.openxmlformats.org/officeDocument/2006/relationships'
const PKG = 'http://schemas.openxmlformats.org/package/2006/relationships'
const zip = new AdmZip(), relationships = []
const add = (name, xml) => zip.addFile(name, Buffer.from(xml))
const types = [['document', 'document.main'], ['settings', 'settings']]
function story(id, kind, text) {
  add(`word/${id}.xml`, `<w:${kind === 'header' ? 'hdr' : 'ftr'} xmlns:w="${W}"><w:p><w:r><w:t>${text}</w:t></w:r></w:p></w:${kind === 'header' ? 'hdr' : 'ftr'}>`)
  relationships.push([id, kind, `${id}.xml`]); types.push([id, kind])
}
story('header0', 'header', 'HEADERZERO')
story('header2', 'header', 'HEADERLAST')
story('header4', 'header', 'HEADERFIRST')
story('footer0', 'footer', 'FOOTERDEFAULT')
story('footerFirst', 'footer', 'FOOTERFIRST')
story('footerEven', 'footer', 'FOOTEREVEN')
const ref = (id, kind, variant = 'default') => `<w:${kind}Reference w:type="${variant}" r:id="${id}"/>`
const sect = (extra, type = 'continuous') => `<w:sectPr>${extra}<w:type w:val="${type}"/><w:pgSz w:w="12240" w:h="15840"/><w:pgMar w:top="1440" w:bottom="1440" w:left="1440" w:right="1440" w:header="360" w:footer="360"/></w:sectPr>`
add('word/document.xml', `<w:document xmlns:w="${W}" xmlns:r="${R}"><w:body>` +
  `<w:p><w:pPr>${sect(ref('header0', 'header') + ref('footer0', 'footer') + ref('footerFirst', 'footer', 'first') + ref('footerEven', 'footer', 'even'), 'nextPage')}</w:pPr><w:r><w:t>BODYZERO</w:t></w:r></w:p>` +
  `<w:p><w:pPr>${sect('')}</w:pPr><w:r><w:t>BODYONE</w:t></w:r></w:p>` +
  `<w:p><w:pPr>${sect(ref('header2', 'header'))}</w:pPr><w:r><w:t>BODYTWO</w:t></w:r></w:p>` +
  '<w:p><w:r><w:t>BODYTHREE</w:t></w:r></w:p><w:p><w:pPr><w:pageBreakBefore/></w:pPr><w:r><w:t>BODYFOUR</w:t></w:r></w:p>' +
  '<w:p><w:pPr><w:pageBreakBefore/></w:pPr><w:r><w:t>BODYFIVE</w:t></w:r></w:p>' +
  sect(ref('header4', 'header', 'first') + '<w:titlePg/><w:pgNumType w:start="4"/>', 'nextPage') + '</w:body></w:document>')
add('word/settings.xml', `<w:settings xmlns:w="${W}"><w:evenAndOddHeaders/></w:settings>`)
relationships.push(['settings', 'settings', 'settings.xml'])
add('word/_rels/document.xml.rels', `<Relationships xmlns="${PKG}">` + relationships.map(([id, kind, target]) =>
  `<Relationship Id="${id}" Type="${R}/${kind}" Target="${target}"/>`).join('') + '</Relationships>')
add('_rels/.rels', `<Relationships xmlns="${PKG}"><Relationship Id="main" Type="${R}/officeDocument" Target="word/document.xml"/></Relationships>`)
add('[Content_Types].xml', '<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="xml" ContentType="application/xml"/><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>' +
  types.map(([id, type]) => `<Override PartName="/word/${id}.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.${type}+xml"/>`).join('') + '</Types>')
zip.writeZip(source)
let app, page, launches = 0
const report = { artifacts: root, checks: [], wordParityVerified: false }
const pass = text => { report.checks.push(text); console.log(`PASS: ${text}`) }
async function launch(path) {
  app = await _electron.launch({ executablePath: resolve('node_modules/electron/dist/electron.exe'),
    args: [resolve('out/main/index.js')], env: { ...process.env, LEXICON_USER_DATA_DIR: join(root, `profile-${launches++}`) }, timeout: 60000 })
  page = await app.firstWindow()
  await page.waitForFunction(() => document.querySelector('.tiptap')?.editor && window.wordapp?.file)
  await app.evaluate(({ dialog }, path) => { dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [path] }) }, path)
  await page.getByRole('button', { name: 'Open Document', exact: true }).click()
  await page.waitForFunction(() => document.querySelector('.tiptap')?.editor.state.doc.attrs.wordSections?.sections.length === 4)
}
async function stop() { if (app) { await closeTestElectronWithoutSaving(app); app = undefined } }
async function preview() {
  const before = await page.evaluate(() => document.querySelector('.tiptap').editor.getJSON())
  await page.getByRole('button', { name: 'Print Preview', exact: true }).click()
  await page.waitForFunction(() => document.querySelector('#lexicon-print-pages')?.textContent.includes('BODYZERO') &&
    ![...document.querySelectorAll('#lexicon-print-preview button')].find(button => button.textContent === 'Export PDF')?.disabled)
  for (const [index, tokens] of [['HEADERLAST', 'FOOTERDEFAULT', 'BODYZERO'],
    ['HEADERFIRST', 'FOOTERFIRST', 'BODYTHREE'], ['HEADERLAST', 'FOOTERDEFAULT', 'BODYFOUR'],
    ['', 'FOOTEREVEN', 'BODYFIVE']].entries()) {
    await page.waitForFunction(token => document.querySelector('#lexicon-print-pages')?.textContent.includes(token), tokens[2])
    const text = await page.locator('#lexicon-print-pages').innerText()
    for (const token of tokens) assert(text.includes(token), text)
    assert(!text.includes('HEADERZERO'), text)
    if (index === 3) assert(!/HEADER(?:LAST|FIRST)/.test(text), text)
    await page.screenshot({ path: join(root, `preview-${launches}-${index + 1}.png`) })
    if (index < 3) await page.getByRole('button', { name: 'Next page', exact: true }).click()
  }
  assert.deepEqual(await page.evaluate(() => document.querySelector('.tiptap').editor.getJSON()), before)
}
try {
  await launch(source); await preview()
  await page.screenshot({ path: join(root, 'preview.png') })
  await app.evaluate(({ dialog }, pdf) => { dialog.showSaveDialog = async () => ({ canceled: false, filePath: pdf }) }, pdf)
  await page.getByRole('button', { name: 'Export PDF', exact: true }).click()
  await page.waitForFunction(() => ![...document.querySelectorAll('#lexicon-print-preview button')].find(button => button.textContent === 'Export PDF')?.disabled)
  assert(existsSync(pdf), await page.locator('body').innerText())
  const extracted = spawnSync('D:\\MiKTeX\\miktex\\bin\\x64\\pdftotext.exe', ['-layout', pdf, '-'], { encoding: 'utf8' })
  assert.equal(extracted.status, 0, extracted.stderr || String(extracted.error))
  const pages = extracted.stdout.split('\f').filter(text => text.trim())
  assert.equal(pages.length, 4, extracted.stdout)
  for (const [index, tokens] of [['HEADERLAST', 'FOOTERDEFAULT', 'BODYZERO', 'BODYONE', 'BODYTWO'],
    ['HEADERFIRST', 'FOOTERFIRST', 'BODYTHREE'], ['HEADERLAST', 'FOOTERDEFAULT', 'BODYFOUR'],
    ['FOOTEREVEN', 'BODYFIVE']].entries()) {
    for (const token of tokens) assert(pages[index].includes(token), `Page ${index + 1}: missing ${token}\n${pages[index]}`)
  }
  assert(!extracted.stdout.includes('HEADERZERO'))
  assert(!pages[1].includes('FOOTEREVEN'), 'First-page variant must override even displayed page 4')
  assert(!/HEADER(?:LAST|FIRST)/.test(pages[3]), 'A missing even header stays blank, never default')
  report.pdfPages = pages
  pass('Actual four-page PDF places ending-section stories, inherited slots, first-before-even variants and missing-even blanks')
  await page.getByRole('button', { name: 'Close (Esc)', exact: true }).click()
  await app.evaluate(({ dialog }, saved) => { dialog.showSaveDialog = async () => ({ canceled: false, filePath: saved }) }, saved)
  await page.getByText('File', { exact: true }).click()
  await page.getByRole('menuitem', { name: /^Save As\b/ }).click()
  await page.waitForFunction(path => document.body.innerText.includes(path), saved)
  assert(readFileSync(saved).equals(readFileSync(source)))
  pass('Multi-section measurement, preview and PDF export preserve exact native archive bytes')
  await stop(); await launch(saved); await preview()
  pass('Fresh-profile restart re-resolves section-specific and inherited variants')
  report.passed = true
} catch (error) {
  report.error = String(error)
  if (page) await page.screenshot({ path: join(root, 'failure.png') }).catch(() => {})
  throw error
} finally {
  try { await stop(); report.closedNormally = true }
  finally { writeFileSync(join(root, 'report.json'), JSON.stringify(report, null, 2)); console.log(`Artifacts: ${root}`) }
}
