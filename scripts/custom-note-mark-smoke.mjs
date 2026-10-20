// Real built Electron app, isolated profile, custom note marks (w:customMarkFollows).
//
// Proves the source reference + following literal mark never render twice, that
// the mark label is preserved without consuming a counter, that the live editor
// canvas shows the exact source-formatted labels (superscript + note section
// header) while hiding the duplicated literal mark run display-only, and that
// the in-app print preview and the exported PDF agree. Distinct from
// numbering-field-layout-smoke.mjs (which covers page/section note restarts and
// PAGE/NUMPAGES/TOC field caches).
//
// Run: node scripts/custom-note-mark-smoke.mjs   (after `npm run build`)
import { _electron } from 'playwright-core'
import { mkdtempSync, readFileSync, writeFileSync, existsSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { spawnSync } from 'node:child_process'
import assert from 'node:assert/strict'
import AdmZip from 'adm-zip'

const root = mkdtempSync(join(tmpdir(), 'lexicon-custom-note-mark-'))
const W = 'http://schemas.openxmlformats.org/wordprocessingml/2006/main'
const R = 'http://schemas.openxmlformats.org/officeDocument/2006/relationships'
const PDFTOTEXT = 'D:\\MiKTeX\\miktex\\bin\\x64\\pdftotext.exe'
const rels = entries => '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">' +
  entries.map(([id, type, target]) => `<Relationship Id="${id}" Type="${R}/${type}" Target="${target}"/>`).join('') +
  '</Relationships>'
const geometry = '<w:pgSz w:w="12240" w:h="15840"/><w:pgMar w:top="1440" w:bottom="1440" w:left="1440" w:right="1440" w:header="720" w:footer="720"/>'
const noteBody = (id, text) => `<w:footnote w:id="${id}"><w:p><w:r><w:rPr><w:rStyle w:val="FootnoteReference"/></w:rPr><w:footnoteRef/></w:r>` +
  `<w:r><w:t>${text}</w:t></w:r></w:p></w:footnote>`
const plain = (text, id) => `<w:p><w:r><w:t>${text}</w:t></w:r><w:r><w:footnoteReference w:id="${id}"/></w:r></w:p>`
/** A `w:customMarkFollows` reference: Word writes the literal mark in the next run. */
const marked = (text, id, mark) => `<w:p><w:r><w:t>${text}</w:t></w:r>` +
  `<w:r><w:footnoteReference w:id="${id}" w:customMarkFollows="1"/></w:r><w:r><w:t>${mark}</w:t></w:r></w:p>`

/** Two plain notes around two custom-mark notes: III † IV ‡ with the source start of 3. */
function fixture() {
  const zip = new AdmZip(), add = (path, text) => zip.addFile(path, Buffer.from(text))
  const types = [['document', 'document.main'], ['styles', 'styles'], ['settings', 'settings'], ['footnotes', 'footnotes']]
  add('[Content_Types].xml', '<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">' +
    '<Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>' +
    '<Default Extension="xml" ContentType="application/xml"/>' +
    types.map(([part, type]) => `<Override PartName="/word/${part}.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.${type}+xml"/>`).join('') +
    '</Types>')
  add('_rels/.rels', rels([['main', 'officeDocument', 'word/document.xml']]))
  add('word/_rels/document.xml.rels', rels([
    ['s', 'styles', 'styles.xml'], ['settings', 'settings', 'settings.xml'], ['notes', 'footnotes', 'footnotes.xml']
  ]))
  add('word/document.xml', `<w:document xmlns:w="${W}" xmlns:r="${R}"><w:body>` +
    plain('PLAIN_ONE', 1) + marked('MARKED_DAGGER', 2, '†') + plain('PLAIN_TWO', 3) + marked('MARKED_DOUBLE_DAGGER', 4, '‡') +
    `<w:sectPr>${geometry}</w:sectPr></w:body></w:document>`)
  add('word/styles.xml', `<w:styles xmlns:w="${W}">` +
    '<w:style w:type="paragraph" w:styleId="Normal"><w:name w:val="Normal"/></w:style>' +
    '<w:style w:type="character" w:styleId="FootnoteReference"><w:name w:val="footnote reference"/></w:style>' +
    '</w:styles>')
  add('word/settings.xml', `<w:settings xmlns:w="${W}"><w:footnotePr>` +
    '<w:numFmt w:val="upperRoman"/><w:numStart w:val="3"/></w:footnotePr></w:settings>')
  add('word/footnotes.xml', `<w:footnotes xmlns:w="${W}">` +
    '<w:footnote w:type="separator" w:id="-1"><w:p><w:r><w:separator/></w:r></w:p></w:footnote>' +
    noteBody(1, 'FIRST_NOTE') + noteBody(2, 'MARKED_NOTE') + noteBody(3, 'THIRD_NOTE') + noteBody(4, 'DOUBLE_MARKED_NOTE') +
    '</w:footnotes>')
  const path = join(root, 'custom-note-marks.docx')
  writeFileSync(path, zip.toBuffer())
  return path
}

const documentPath = fixture()
const configOutput = spawnSync('git', ['config', '--global', '--show-origin', '--get', 'user.name'], { encoding: 'utf8' })
const config = /^file:(.+?)\t/.exec(configOutput.stdout ?? '')?.[1]
if (!config) throw new Error('Existing Git identity required')

let app, page
const report = { artifacts: root, checks: [] }, pass = text => { report.checks.push(text); console.log(`PASS: ${text}`) }
const count = (text, token) => text.split(token).length - 1

async function launch() {
  app = await _electron.launch({
    executablePath: resolve('node_modules/electron/dist/electron.exe'), args: [resolve('out/main/index.js')],
    env: { ...process.env, GIT_CONFIG_GLOBAL: process.env.GIT_CONFIG_GLOBAL ?? resolve(config),
      LEXICON_USER_DATA_DIR: join(root, 'profile'), HOME: root, APPDATA: root, LOCALAPPDATA: root }, timeout: 60000
  })
  page = await app.firstWindow()
  await page.waitForFunction(() => document.querySelector('.tiptap')?.editor && window.wordapp?.file)
}
async function stop() {
  if (!app) return
  const child = app.process()
  await app.evaluate(({ dialog }) => {
    const showMessageBox = dialog.showMessageBox.bind(dialog)
    dialog.showMessageBox = async (...args) => {
      const options = args.length > 1 ? args[1] : args[0]
      const discard = options?.buttons?.indexOf("Don't Save") ?? -1
      if (options?.title === 'Unsaved changes' && discard >= 0) return { response: discard, checkboxChecked: false }
      return showMessageBox(...args)
    }
  }).catch(() => {})
  try {
    await Promise.race([app.close(), new Promise((_, reject) => setTimeout(() => reject(new Error('close deadline')), 8000))])
  } catch {
    if (child.exitCode === null) {
      spawnSync(join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'taskkill.exe'), ['/PID', String(child.pid), '/T', '/F'])
    }
  }
  app = undefined
}
async function open(path) {
  await app.evaluate(({ dialog }, path) => { dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [path] }) }, path)
  await page.getByRole('button', { name: 'Open Document', exact: true }).click()
  await page.waitForFunction(() => document.querySelector('.tiptap').editor.getJSON().attrs.wordNotes)
  await page.evaluate(path => { window.__currentFilePath = path }, path)
}
async function preview() {
  await page.getByRole('button', { name: 'Print Preview', exact: true }).click()
  await page.waitForFunction(() => !Array.from(document.querySelectorAll('#lexicon-print-preview button'))
    .find(button => button.textContent === 'Export PDF')?.disabled, {}, { timeout: 45000 })
}
/** Visible text of a rendered block, with reference/label elements removed. */
const blockText = (selector, needle, includeReferences = false) => page.evaluate(({ selector, needle, includeReferences }) => {
  const block = Array.from(document.querySelectorAll(selector)).find(item => item.textContent.includes(needle))
  if (!block) return null
  const clone = block.cloneNode(true)
  if (!includeReferences) clone.querySelectorAll('footnote-reference, endnote-reference, sup.footnote-ref, sup[data-ooxml-note-ref]')
    .forEach(element => element.remove())
  return clone.textContent
}, { selector, needle, includeReferences })

try {
  const original = readFileSync(documentPath)
  await launch()
  await open(documentPath)
  await preview()

  // ─── canonical editor content: the literal source mark is never duplicated ───
  const canonical = await page.evaluate(() => document.querySelector('.tiptap').editor.getHTML().replace(/<[^>]*>/g, ''))
  assert.equal(count(canonical, '†'), 1, canonical)
  assert.equal(count(canonical, '‡'), 1, canonical)
  pass('Canonical editor content carries each source literal mark exactly once')

  // ─── editor canvas: the mark appears once in the paragraph flow ───
  const canvasLabels = {}
  for (const [needle, mark] of [['MARKED_DAGGER', '†'], ['MARKED_DOUBLE_DAGGER', '‡']]) {
    const text = await blockText('.tiptap p', needle)
    assert(text !== null, `editor canvas is missing ${needle}`)
    assert.equal(count(text, mark), 1, `${needle} canvas text: ${JSON.stringify(text)}`)
    canvasLabels[needle] = await page.evaluate(needle => {
      const block = Array.from(document.querySelectorAll('.tiptap p')).find(item => item.textContent.includes(needle))
      return Array.from(block.querySelectorAll('sup.footnote-ref, footnote-reference')).map(element => element.textContent)
    }, needle)
  }
  report.canvasReferenceLabels = canvasLabels
  pass('Editor canvas keeps the literal mark once in the paragraph flow')

  // ─── editor canvas: source-formatted labels own the superscript display ───
  assert.deepEqual(canvasLabels['MARKED_DAGGER'], ['†'], JSON.stringify(canvasLabels))
  assert.deepEqual(canvasLabels['MARKED_DOUBLE_DAGGER'], ['‡'], JSON.stringify(canvasLabels))
  for (const [needle, wanted] of [['PLAIN_ONE', 'III'], ['PLAIN_TWO', 'IV']]) {
    const got = await page.evaluate(needle => {
      const block = Array.from(document.querySelectorAll('.tiptap p')).find(item => item.textContent.includes(needle))
      return Array.from(block.querySelectorAll('sup.footnote-ref, footnote-reference')).map(element => element.textContent)
    }, needle)
    assert.deepEqual(got, [wanted], `${needle} canvas superscript: ${JSON.stringify(got)}`)
  }
  pass('Editor canvas superscripts show the exact source-formatted labels (III † IV ‡)')

  // The adjacent literal mark run is hidden by a display-only decoration; the
  // canonical textContent above still carried it exactly once.
  const hidden = await page.evaluate(() =>
    Array.from(document.querySelectorAll('.tiptap [data-note-custom-mark="display-owned-by-reference"]'))
      .map(element => ({ text: element.textContent, display: getComputedStyle(element).display })))
  assert.equal(hidden.length, 2, JSON.stringify(hidden))
  assert.deepEqual(hidden.map(run => run.text).sort(), ['†', '‡'])
  assert(hidden.every(run => run.display === 'none'), JSON.stringify(hidden))
  pass('Editor canvas hides the duplicated literal mark run display-only')

  // The footnote section headers carry the same source-formatted labels.
  const sectionLabels = await page.evaluate(() =>
    Array.from(document.querySelectorAll('.footnotes-section .footnote-entry sup')).map(element => element.textContent))
  assert.deepEqual(sectionLabels, ['III', '†', 'IV', '‡'], JSON.stringify(sectionLabels))
  pass('Editor canvas note section headers show the source-formatted labels')

  // ─── print preview: marks are preserved and never consume a counter ───
  const labels = await page.locator('#lexicon-print-pages sup[data-ooxml-note-ref]').evaluateAll(elements => {
    const content = document.querySelector('#lexicon-print-pages')
    return elements.filter(element => {
      const body = element.closest('.lexicon-page-content'), rect = element.getBoundingClientRect(), clip = body?.getBoundingClientRect()
      return !clip || (rect.top >= clip.top - 0.5 && rect.bottom <= clip.bottom + 0.5)
    }).map(element => element.textContent)
  })
  assert.deepEqual(labels, ['III', '†', 'IV', '‡'], JSON.stringify(labels))
  pass('Print preview labels custom marks verbatim and keeps the source counter stream (III † IV ‡)')

  for (const [needle, mark] of [['MARKED_DAGGER', '†'], ['MARKED_DOUBLE_DAGGER', '‡']]) {
    const text = await blockText('#lexicon-print-pages p', needle, true)
    assert(text !== null, `print preview is missing ${needle}`)
    assert.equal(count(text, mark), 1, `${needle} preview text: ${JSON.stringify(text)}`)
  }
  for (const needle of ['PLAIN_ONE', 'PLAIN_TWO']) {
    const text = await blockText('#lexicon-print-pages p', needle, true)
    assert(text !== null, `print preview is missing ${needle}`)
    assert.equal(count(text, '†') + count(text, '‡'), 0, `${needle} preview text: ${JSON.stringify(text)}`)
  }
  pass('Print preview renders each custom mark exactly once and never adds one to a plain reference')

  // Packed and fixed-column flows use different note wrappers. Verify the
  // visible label immediately precedes its unique generated body token.
  const noteBodies = (await page.locator('#lexicon-print-pages').innerText()).replace(/\s+/g, '')
  assert(noteBodies.includes('†MARKED_NOTE'), noteBodies)
  assert(noteBodies.includes('‡DOUBLE_MARKED_NOTE'), noteBodies)
  assert(noteBodies.includes('IIIFIRST_NOTE'), noteBodies)
  pass('Print preview note bodies carry the mark label and the source-formatted counter')

  // ─── PDF: the exported artifact agrees with the preview ───
  const pdf = join(root, 'custom-note-marks.pdf')
  await app.evaluate(({ dialog }, pdf) => { dialog.showSaveDialog = async () => ({ canceled: false, filePath: pdf }) }, pdf)
  await page.getByRole('button', { name: 'Export PDF', exact: true }).click()
  await page.waitForFunction(() => !Array.from(document.querySelectorAll('#lexicon-print-preview button'))
    .find(button => button.textContent === 'Export PDF')?.disabled)
  assert(existsSync(pdf))
  assert(existsSync(PDFTOTEXT), `pdftotext is required at ${PDFTOTEXT}`)
  const extracted = spawnSync(PDFTOTEXT, [pdf, '-'], { encoding: 'utf8' })
  assert.equal(extracted.status, 0, extracted.stderr)
  report.pdfText = extracted.stdout
  for (const token of ['MARKED_DAGGER', 'MARKED_DOUBLE_DAGGER', 'MARKED_NOTE', 'DOUBLE_MARKED_NOTE', 'FIRST_NOTE']) {
    assert(extracted.stdout.includes(token), extracted.stdout)
  }
  // One reference label plus one note-body label per custom mark; a duplicated
  // mark would produce three.
  assert.equal(count(extracted.stdout, '†'), 2, 'one dagger reference and one body label')
  assert.equal(count(extracted.stdout, '‡'), 2, 'one double-dagger reference and one body label')
  report.pdfMarkCounts = { dagger: count(extracted.stdout, '†'), doubleDagger: count(extracted.stdout, '‡') }
  pass('Exported PDF shows the custom marks without duplicating them')

  assert(readFileSync(documentPath).equals(original), 'the captured document must stay byte-identical')
  pass('Previewing and exporting never rewrites the captured document')

  await page.screenshot({ path: join(root, 'custom-note-marks.png') })
  await page.getByRole('button', { name: 'Close (Esc)', exact: true }).click()
} catch (error) {
  report.error = String(error)
  if (page && !page.isClosed()) {
    report.pageText = await page.locator('body').innerText().catch(() => '')
    report.previewText = await page.locator('#lexicon-print-pages').innerText().catch(() => '')
    report.editorHtml = await page.evaluate(() => document.querySelector('.tiptap').editor.getHTML()).catch(() => null)
  }
  throw error
} finally {
  writeFileSync(join(root, 'report.json'), JSON.stringify(report, null, 2))
  console.log(`Artifacts: ${root}`)
  await stop()
}
