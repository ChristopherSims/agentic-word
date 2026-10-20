// Real built Electron, isolated profile/native documents, UI review and PDF.
import { _electron } from 'playwright-core'
import { mkdtempSync, readFileSync, writeFileSync, existsSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import assert from 'node:assert/strict'
import AdmZip from 'adm-zip'
const root = mkdtempSync(join(tmpdir(), 'lexicon-numbering-layout-'))
const W = 'http://schemas.openxmlformats.org/wordprocessingml/2006/main', R = 'http://schemas.openxmlformats.org/officeDocument/2006/relationships'
const rels = entries => `<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">${entries.map(([id, type, target]) => `<Relationship Id="${id}" Type="${R}/${type}" Target="${target}"/>`).join('')}</Relationships>`
const geometry = '<w:pgSz w:w="12240" w:h="15840"/><w:pgMar w:top="2160" w:bottom="2160" w:left="1440" w:right="1440" w:header="360" w:footer="360"/>'
const heading = text => `<w:p><w:pPr><w:pStyle w:val="Chapter"/></w:pPr><w:r><w:t>${text}</w:t></w:r></w:p>`
const paragraph = (text, id) => `<w:p><w:r><w:t>${text}</w:t></w:r><w:r><w:footnoteReference w:id="${id}"/></w:r></w:p>`
function fixture(restart, kind = 'footnotes') {
  const zip = new AdmZip(), add = (path, text) => zip.addFile(path, Buffer.from(text))
  const types = [['document', 'document.main'], ['footer1', 'footer'], ['styles', 'styles'], ['numbering', 'numbering'], ['settings', 'settings'], ['footnotes', 'footnotes']]
  add('[Content_Types].xml', `<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/>${types.map(([part, type]) => `<Override PartName="/word/${part}.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.${type}+xml"/>`).join('')}</Types>`)
  add('_rels/.rels', rels([['main', 'officeDocument', 'word/document.xml']]))
  add('word/_rels/document.xml.rels', rels([['f', 'footer', 'footer1.xml'], ['s', 'styles', 'styles.xml'], ['n', 'numbering', 'numbering.xml'], ['settings', 'settings', 'settings.xml'], ['notes', 'footnotes', 'footnotes.xml']]))
  const pageNum = start => `<w:pgNumType w:fmt="upperRoman"${start ? ' w:start="4"' : ''} w:chapStyle="1" w:chapSep="hyphen"/>`
  add('word/document.xml', `<w:document xmlns:w="${W}" xmlns:r="${R}"><w:body>${heading('ChapterOne')}${paragraph('BODY_A', 1)}${paragraph('BODY_B', 2)}<w:p><w:r><w:br w:type="page"/></w:r></w:p>${paragraph('BODY_C', 3)}<w:p><w:pPr><w:sectPr><w:footerReference w:type="default" r:id="f"/>${geometry}${pageNum(true)}</w:sectPr></w:pPr></w:p>${heading('ChapterTwo')}${paragraph('BODY_D', 4)}<w:sectPr>${geometry}${pageNum(false)}${restart === 'eachSect' ? '<w:footnotePr><w:numStart w:val="7"/></w:footnotePr>' : ''}</w:sectPr></w:body></w:document>`)
  add('word/styles.xml', `<w:styles xmlns:w="${W}"><w:style w:type="paragraph" w:styleId="Heading1"><w:name w:val="heading 1"/><w:pPr><w:numPr><w:ilvl w:val="0"/><w:numId w:val="1"/></w:numPr></w:pPr></w:style><w:style w:type="paragraph" w:styleId="Chapter"><w:basedOn w:val="Heading1"/></w:style></w:styles>`)
  add('word/numbering.xml', `<w:numbering xmlns:w="${W}"><w:abstractNum w:abstractNumId="0"><w:lvl w:ilvl="0"><w:start w:val="1"/><w:numFmt w:val="decimal"/><w:lvlText w:val="%1."/></w:lvl></w:abstractNum><w:num w:numId="1"><w:abstractNumId w:val="0"/></w:num></w:numbering>`)
  add('word/settings.xml', `<w:settings xmlns:w="${W}"><w:footnotePr><w:numFmt w:val="upperRoman"/><w:numStart w:val="3"/><w:numRestart w:val="${restart}"/></w:footnotePr></w:settings>`)
  add('word/footnotes.xml', `<w:footnotes xmlns:w="${W}">${[1, 2, 3, 4].map(id => `<w:footnote w:id="${id}"><w:p><w:r><w:footnoteRef/></w:r><w:r><w:t>NOTE_${id}</w:t></w:r></w:p></w:footnote>`).join('')}</w:footnotes>`)
  // Explicit bounded separator: default tab intervals are not modeled for
  // rich-story printing and must not be silently approximated.
  add('word/footer1.xml', `<w:ftr xmlns:w="${W}"><w:p><w:r><w:t>PAGE_TOKEN </w:t></w:r><w:fldSimple w:instr="PAGE"><w:r><w:t>STALEPAGE</w:t></w:r></w:fldSimple></w:p><w:p><w:r><w:t>COUNT_TOKEN </w:t></w:r><w:fldSimple w:instr="NUMPAGES"><w:r><w:t>99</w:t></w:r></w:fldSimple></w:p><w:p><w:fldSimple w:instr="TOC \\o &quot;1-3&quot; \\p &quot; - &quot; \\z \\u"><w:r><w:t>OLD_TOC</w:t></w:r></w:fldSimple></w:p></w:ftr>`)
  if (kind === 'endnotes') {
    for (const part of ['[Content_Types].xml', 'word/_rels/document.xml.rels', 'word/document.xml', 'word/settings.xml']) {
      zip.updateFile(part, Buffer.from(zip.getEntry(part).getData().toString().replaceAll('footnote', 'endnote')))
    }
    zip.addFile('word/endnotes.xml', Buffer.from(zip.getEntry('word/footnotes.xml').getData().toString().replaceAll('footnote', 'endnote')))
    zip.deleteFile('word/footnotes.xml')
  }
  const path = join(root, `${kind}-${restart}.docx`); writeFileSync(path, zip.toBuffer()); return path
}
const files = [fixture('eachPage'), fixture('eachSect'), fixture('eachSect', 'endnotes'), fixture('eachPage', 'endnotes')]
const configOutput = spawnSync('git', ['config', '--global', '--show-origin', '--get', 'user.name'], { encoding: 'utf8' })
const config = /^file:(.+?)\t/.exec(configOutput.stdout ?? '')?.[1]
if (!config) throw new Error('Existing Git identity required')
let app, page
const report = { artifacts: root, checks: [] }, pass = text => { report.checks.push(text); console.log(`PASS: ${text}`) }
async function launch() {
  app = await _electron.launch({ executablePath: resolve('node_modules/electron/dist/electron.exe'), args: [resolve('out/main/index.js')],
    env: { ...process.env, GIT_CONFIG_GLOBAL: process.env.GIT_CONFIG_GLOBAL ?? resolve(config), LEXICON_USER_DATA_DIR: join(root, 'profile'), HOME: root, APPDATA: root, LOCALAPPDATA: root }, timeout: 60000 })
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
  try { await Promise.race([app.close(), new Promise((_, reject) => setTimeout(() => reject(new Error('close deadline')), 8000))]) }
  catch { if (child.exitCode === null) spawnSync(join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'taskkill.exe'), ['/PID', String(child.pid), '/T', '/F']) }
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
  await page.waitForFunction(() => !Array.from(document.querySelectorAll('#lexicon-print-preview button')).find(button => button.textContent === 'Export PDF')?.disabled, {}, { timeout: 45000 })
}
async function reviewToc() {
  const { scope, id, model } = await page.evaluate(() => {
    const model = document.querySelector('.tiptap').editor.getJSON()
    const story = model.attrs.wordStoryFields.stories.find(story => story.fields.fields.some(field => field.kind === 'toc'))
    return { scope: story.scope, id: story.fields.fields.find(field => field.kind === 'toc').id, model: JSON.stringify(model) }
  })
  const cached = 'ChapterOne - 1-IVChapterTwo - 2-VI'
  const revision = createHash('sha256').update(model).digest('hex')
  await page.evaluate(({ scope, id, cached, revision }) => {
    window.__done = false
    const editor = document.querySelector('.tiptap').editor
    window.wordapp.agent.executeTool('native_document_edit', { version: 1, domain: 'storyField', operation: { op: 'story-field-cache', scope, id, cached, binding: { revision, derivation: 'recalculation' } } },
      { documentId: localStorage.getItem('lexicon-active-document-id'), documentContent: editor.getHTML(), currentFilePath: window.__currentFilePath, currentBranch: 'main' })
      .then(result => { window.__result = result; window.__done = true })
  }, { scope, id, cached, revision })
  const until = Date.now() + 45000
  let approved = false
  while (Date.now() < until && !await page.evaluate(() => window.__done)) {
    for (const name of ['Approve', 'Accept All']) {
      if (name === 'Approve' && approved) continue
      const button = page.getByRole('button', { name, exact: true })
      if (await button.isVisible().catch(() => false)) {
        if (name === 'Approve') approved = true
        await button.click()
      }
    }
    await page.waitForTimeout(100)
  }
  assert.equal((await page.evaluate(() => window.__result))?.success, true, JSON.stringify(await page.evaluate(() => window.__result)))
  assert.equal(await page.evaluate(() => document.querySelector('.tiptap').editor.getJSON().attrs.wordStoryFields.stories.flatMap(story => story.fields.fields).find(field => field.kind === 'toc').cached), cached)
}
try {
  await launch()
  for (const [index, path] of files.entries()) {
    const original = readFileSync(path)
    await open(path); await preview()
    const labels = [], footers = [], counts = []
    for (let physical = 0; physical < 10; physical++) {
      labels.push(...await page.locator('#lexicon-print-pages sup[data-ooxml-note-ref]').evaluateAll(elements => elements.filter(element => {
        const body = element.closest('.lexicon-page-content'), rect = element.getBoundingClientRect(), clip = body?.getBoundingClientRect()
        return !clip || (rect.top >= clip.top - 0.5 && rect.bottom <= clip.bottom + 0.5 && rect.left >= clip.left - 0.5 && rect.right <= clip.right + 0.5)
      }).map(element => element.textContent)))
      footers.push(...await page.locator('#lexicon-print-pages [data-word-page-dynamic="true"][data-kind="page"]').allTextContents())
      counts.push(...await page.locator('#lexicon-print-pages [data-word-page-dynamic="true"][data-kind="numPages"]').allTextContents())
      const next = page.getByRole('button', { name: 'Next page', exact: true })
      if (await next.isDisabled()) break
      await next.click()
    }
    assert.deepEqual(labels, index === 0 || index === 3 ? ['III', 'IV', 'III', 'III'] : ['III', 'IV', 'V', 'VII'])
    assert.deepEqual(footers, ['1-IV', '1-V', '2-VI', ...(footers.length === 4 ? ['2-VII'] : [])])
    assert.deepEqual(counts, Array(footers.length).fill(String(footers.length)))
    pass(`${index === 3 ? 'Endnote page' : index === 2 ? 'Endnote section' : index ? 'Footnote section' : 'Footnote page'} restarts resolve source policies, measured chapters and per-page PAGE/NUMPAGES`)
    const pdf = join(root, `${index}.pdf`)
    await app.evaluate(({ dialog }, pdf) => { dialog.showSaveDialog = async () => ({ canceled: false, filePath: pdf }) }, pdf)
    await page.getByRole('button', { name: 'Export PDF', exact: true }).click()
    await page.waitForFunction(() => !Array.from(document.querySelectorAll('#lexicon-print-preview button')).find(button => button.textContent === 'Export PDF')?.disabled)
    assert(existsSync(pdf))
    const text = spawnSync('D:\\MiKTeX\\miktex\\bin\\x64\\pdftotext.exe', [pdf, '-'], { encoding: 'utf8' })
    assert.equal(text.status, 0)
    for (const token of ['1-IV', '1-V', '2-VI', 'NOTE_1', 'NOTE_4']) assert(text.stdout.includes(token), text.stdout)
    report[`pdf${index}`] = text.stdout
    assert(readFileSync(path).equals(original))
    await page.screenshot({ path: join(root, `${index}.png`) })
    await page.getByRole('button', { name: 'Close (Esc)', exact: true }).click()
    if (index === 0) {
      await reviewToc(); assert(readFileSync(path).equals(original))
      pass('Actual Approve/Accept All verifies inherited-heading correspondence and chapter/Roman TOC columns')
      // The reviewed edit must also be recorded as a version commit: the
      // editor HTML is the CSSOM-normalized serialization of the same canonical
      // model (page break + inherited style display), so the history boundary
      // must accept it instead of warning "Canonical version snapshot does not
      // match the editor content".
      const historyDeadline = Date.now() + 30000
      let history
      do {
        history = await page.evaluate(async () => {
          const text = document.body.innerText
          const commits = await window.wordapp.vcs.log().then(log => log?.length ?? 0).catch(() => -1)
          return { text, commits }
        })
        if (/Canonical version snapshot|version recording failed/i.test(history.text) || history.commits > 0) break
        await page.waitForTimeout(100)
      } while (Date.now() < historyDeadline)
      report.history = history
      assert(!/Canonical version snapshot|version recording failed/i.test(history.text), history.text)
      assert(history.commits > 0, `version history recorded ${history.commits} commit(s)`)
      report.historyCommits = history.commits
      pass('Reviewed field cache records a version commit without a canonical snapshot warning')
      const applied = await page.evaluate(path => window.wordapp.ooxmlMutation.apply(path), path)
      assert.equal(applied.status, 'saved', JSON.stringify(applied))
      assert(new AdmZip(readFileSync(path)).getEntry('word/footer1.xml').getData().toString().includes('2-VI'))
      await stop(); await launch(); await open(path); await preview()
      assert((await page.locator('#lexicon-print-pages').innerText()).includes('2-VI'))
      pass('Prepared target publishes, restarts and reopens with exact formatted TOC cache')
      await page.getByRole('button', { name: 'Close (Esc)', exact: true }).click()
    }
  }
} catch (error) {
  report.error = String(error)
  if (page && !page.isClosed()) {
    report.pageText = await page.locator('body').innerText().catch(() => '')
    report.model = await page.evaluate(() => document.querySelector('.tiptap').editor.getJSON()).catch(() => null)
    report.editorHtml = await page.evaluate(() => document.querySelector('.tiptap').editor.getHTML()).catch(() => null)
    report.story = await page.evaluate(async () => window.wordapp.ooxmlMutation.storyPreview(JSON.stringify(document.querySelector('.tiptap').editor.getJSON().attrs.wordStories))).catch(error => String(error))
  }
  throw error
} finally {
  writeFileSync(join(root, 'report.json'), JSON.stringify(report, null, 2)); console.log(`Artifacts: ${root}`)
  await stop()
}
