// Built editor proof of style-level toggles, direct overrides and native persistence.
// This is not a Microsoft Word rendering certification.
import { _electron } from 'playwright-core'
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import AdmZip from 'adm-zip'
import { closeTestElectronWithoutSaving } from './test-electron-close.mjs'

mkdirSync(resolve('tmp'), { recursive: true })
const root = mkdtempSync(resolve('tmp/style-inheritance-native-'))
const source = join(root, 'source.docx'), saved = join(root, 'edited.docx')
const W = 'http://schemas.openxmlformats.org/wordprocessingml/2006/main'
const R = 'http://schemas.openxmlformats.org/officeDocument/2006/relationships'
const PKG = 'http://schemas.openxmlformats.org/package/2006/relationships'
const relationships = entries => `<Relationships xmlns="${PKG}">${entries.map(([id, type, target]) =>
  `<Relationship Id="${id}" Type="${R}/${type}" Target="${target}"/>`).join('')}</Relationships>`
const zip = new AdmZip()
const add = (name, xml) => zip.addFile(name, Buffer.from(xml))
add('[Content_Types].xml', '<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">' +
  '<Default Extension="xml" ContentType="application/xml"/><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>' +
  [['document', 'document.main'], ['styles', 'styles'], ['header1', 'header']].map(([name, type]) =>
    `<Override PartName="/word/${name}.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.${type}+xml"/>`).join('') + '</Types>')
add('_rels/.rels', relationships([['main', 'officeDocument', 'word/document.xml']]))
add('word/_rels/document.xml.rels', relationships([['styles', 'styles', 'styles.xml'], ['header', 'header', 'header1.xml']]))
add('word/document.xml', `<w:document xmlns:w="${W}" xmlns:r="${R}"><w:body>` +
  '<w:p><w:pPr><w:pStyle w:val="Derived"/></w:pPr><w:r><w:t>BODYTOKEN</w:t></w:r></w:p>' +
  '<w:sectPr><w:headerReference w:type="default" r:id="header"/><w:pgSz w:w="12240" w:h="15840"/>' +
  '<w:pgMar w:top="2160" w:bottom="1440" w:left="1440" w:right="1440" w:header="360" w:footer="360"/></w:sectPr></w:body></w:document>')
add('word/styles.xml', `<w:styles xmlns:w="${W}"><w:docDefaults><w:rPrDefault><w:rPr>` +
  '<w:rFonts w:ascii="Arial" w:hAnsi="Arial"/><w:sz w:val="32"/></w:rPr></w:rPrDefault></w:docDefaults>' +
  '<w:style w:type="paragraph" w:styleId="Base"><w:rPr><w:b/><w:i/></w:rPr></w:style>' +
  '<w:style w:type="paragraph" w:styleId="Derived"><w:basedOn w:val="Base"/><w:rPr><w:b/><w:i/></w:rPr></w:style>' +
  '<w:style w:type="character" w:styleId="AccentBase"><w:rPr><w:b/><w:i/></w:rPr></w:style>' +
  '<w:style w:type="character" w:styleId="Accent"><w:basedOn w:val="AccentBase"/><w:rPr><w:b/><w:i/></w:rPr></w:style></w:styles>')
add('word/header1.xml', `<w:hdr xmlns:w="${W}">` +
  [['TOGGLED', ''], ['DIRECTON', '<w:b/><w:i/>'], ['DIRECTOFF', '<w:b w:val="0"/><w:i w:val="0"/>']]
    .map(([text, direct]) => '<w:p><w:pPr><w:pStyle w:val="Derived"/></w:pPr><w:r><w:rPr>' +
      `<w:rStyle w:val="Accent"/>${direct}</w:rPr><w:t>${text}</w:t></w:r></w:p>`).join('') + '</w:hdr>')
add('customXml/item1.xml', '<retained>unrelated</retained>')
zip.writeZip(source)
const report = { artifacts: root, checks: [], wordParityVerified: false }
const pass = message => { report.checks.push(message); console.log(`PASS: ${message}`) }
let app, page, launches = 0
async function launch(path) {
  app = await _electron.launch({ executablePath: resolve('node_modules/electron/dist/electron.exe'),
    args: [resolve('out/main/index.js')],
    env: { ...process.env, LEXICON_USER_DATA_DIR: join(root, `profile-${launches++}`) } })
  page = await app.firstWindow()
  await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].setSize(1440, 1000))
  await page.waitForFunction(() => document.querySelector('.tiptap')?.editor && window.wordapp?.file)
  await page.evaluate(() => localStorage.setItem('aw-inlineSuggestionsEnabled', 'false'))
  await page.reload()
  await page.waitForFunction(() => document.querySelector('.tiptap')?.editor && window.wordapp?.file)
  await app.evaluate(({ dialog }, path) => { dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [path] }) }, path)
  await page.getByRole('button', { name: 'Open Document', exact: true }).click()
  await page.waitForFunction(() => document.querySelector('.tiptap')?.editor.state.doc.attrs.wordStories?.stories.length === 1)
}
async function stop() { if (app) { await closeTestElectronWithoutSaving(app); app = undefined } }
const model = () => page.evaluate(() => document.querySelector('.tiptap').editor.getJSON())
async function preview() {
  await page.getByRole('button', { name: 'Print Preview', exact: true }).click()
  await page.waitForFunction(() => {
    const root = document.querySelector('#lexicon-print-pages')
    return root?.textContent.includes('DIRECTOFF') && ![...document.querySelectorAll('#lexicon-print-preview button')]
      .find(button => button.textContent === 'Export PDF')?.disabled
  })
  const styles = await page.locator('.word-story-rich-preview span').evaluateAll(spans =>
    Object.fromEntries(spans.filter(span => ['TOGGLED', 'DIRECTON', 'DIRECTOFF'].includes(span.textContent))
      .map(span => [span.textContent, { weight: getComputedStyle(span).fontWeight, style: getComputedStyle(span).fontStyle }])))
  assert.deepEqual(styles, { TOGGLED: { weight: '400', style: 'normal' },
    DIRECTON: { weight: '700', style: 'italic' }, DIRECTOFF: { weight: '400', style: 'normal' } })
  return styles
}
async function saveAs(path) {
  await app.evaluate(({ dialog }, path) => { dialog.showSaveDialog = async () => ({ canceled: false, filePath: path }) }, path)
  await page.getByText('File', { exact: true }).click()
  await page.getByRole('menuitem', { name: /^Save As\b/ }).click()
  await page.waitForFunction(path => document.body.innerText.includes(path), path)
}
try {
  await launch(source)
  await page.waitForFunction(() => getComputedStyle(document.querySelector('.tiptap p')).fontWeight === '700')
  const before = await model()
  report.preview = await preview()
  assert.deepEqual(await model(), before)
  await page.screenshot({ path: join(root, 'preview.png') })
  await page.getByRole('button', { name: 'Close (Esc)', exact: true }).click()
  assert.deepEqual(await model(), before)
  pass('Real inherited paragraph typography stays bold; paragraph/character levels toggle to normal while direct overrides stay absolute')
  const unchanged = join(root, 'unchanged.docx')
  await saveAs(unchanged)
  assert(readFileSync(unchanged).equals(readFileSync(source)))
  pass('Preview changes neither the canonical model nor exact no-op DOCX bytes')
  await page.evaluate(() => document.querySelector('.tiptap').editor.chain().setTextSelection({ from: 1, to: 10 }).insertContent('EDITEDTOKEN').run())
  await saveAs(saved)
  const output = new AdmZip(readFileSync(saved))
  for (const name of ['word/styles.xml', 'word/header1.xml', 'customXml/item1.xml']) {
    assert(output.readFile(name).equals(zip.readFile(name)), `${name} must not be flattened or rewritten`)
  }
  assert(!/w:(?:b|i)(?:\s|\/|>)/.test(output.readAsText('word/document.xml')), 'Derived bold/italic must not become direct run formatting')
  pass('Body text saves without flattening inherited formatting or rewriting header, styles or unrelated parts')
  await stop(); await launch(saved)
  assert(JSON.stringify(await model()).includes('EDITEDTOKEN'))
  await preview()
  await page.screenshot({ path: join(root, 'reopened-preview.png') })
  pass('Fresh-profile restart re-resolves the same toggle and direct override typography from native source')
  report.passed = true
} catch (error) {
  report.error = String(error)
  if (page) await page.screenshot({ path: join(root, 'failure.png') }).catch(() => {})
  throw error
} finally {
  try { await stop(); report.closedNormally = true }
  finally { writeFileSync(join(root, 'report.json'), JSON.stringify(report, null, 2)); console.log(`Artifacts: ${root}`) }
}
