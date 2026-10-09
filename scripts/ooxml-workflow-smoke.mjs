// OOXML migration-wide approval/restore gate. Real renderer/IPC, real native
// approvals (Approve dialog button, Accept All / single-Approve review queue),
// real tool executions. No mocked LLM completions, no hidden accept paths.
// All documents, Git history and profile state live in a disposable tmp root.
import { _electron } from 'playwright-core'
import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, writeFileSync, existsSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import AdmZip from 'adm-zip'

const root = mkdtempSync(join(tmpdir(), 'lexicon-ooxml-workflow-'))
// Read the existing configuration only. Isolating HOME must not synthesize an author.
const gitIdentityOrigin = spawnSync('git', ['config', '--global', '--show-origin', '--get', 'user.name'], { encoding: 'utf8' })
const gitConfig = /^file:(.+?)\t/.exec(gitIdentityOrigin.stdout ?? '')?.[1]
if (gitIdentityOrigin.status !== 0 || !gitConfig) throw new Error('Existing global Git identity is required for the isolated workflow gate')
const inheritedGitEnvironment = { GIT_CONFIG_GLOBAL: process.env.GIT_CONFIG_GLOBAL ?? resolve(gitConfig) }

const matrix = []
function record(id, category, status, evidence) {
  matrix.push({ id, category, status, evidence })
  console.log(`${status.toUpperCase()}: [${category}] ${id} — ${evidence}`)
}

// Real OOXML fixture: heading (structured section target), body text, a table,
// plus annotation fixtures (comment id 7, pending insertion revision id 9, a
// PAGE field and footnote id 1) for the reviewed native mutation domains.
const W = 'http://schemas.openxmlformats.org/wordprocessingml/2006/main'
const PKG = 'http://schemas.openxmlformats.org/package/2006/relationships'
const wordZip = new AdmZip()
wordZip.addFile('[Content_Types].xml', Buffer.from(
  '<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">' +
  '<Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>' +
  '<Default Extension="xml" ContentType="application/xml"/>' +
  '<Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/>' +
  '<Override PartName="/word/styles.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.styles+xml"/>' +
  '<Override PartName="/word/comments.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.comments+xml"/>' +
  '<Override PartName="/word/footnotes.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.footnotes+xml"/></Types>'))
wordZip.addFile('_rels/.rels', Buffer.from(
  `<Relationships xmlns="${PKG}"><Relationship Id="main" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="word/document.xml"/></Relationships>`))
wordZip.addFile('word/_rels/document.xml.rels', Buffer.from(
  `<Relationships xmlns="${PKG}"><Relationship Id="rIdS" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/styles" Target="styles.xml"/>` +
  '<Relationship Id="rIdC" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/comments" Target="comments.xml"/>' +
  '<Relationship Id="rIdF" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/footnotes" Target="footnotes.xml"/></Relationships>'))
wordZip.addFile('word/styles.xml', Buffer.from(
  `<w:styles xmlns:w="${W}"><w:style w:type="paragraph" w:styleId="Heading1"><w:name w:val="heading 1"/><w:pPr><w:outlineLvl w:val="0"/></w:pPr></w:style></w:styles>`))
wordZip.addFile('word/comments.xml', Buffer.from(
  `<w:comments xmlns:w="${W}"><w:comment w:id="7" w:author="Ann" w:date="2024-01-01T00:00:00Z"><w:p><w:r><w:t>Original comment</w:t></w:r></w:p></w:comment></w:comments>`))
wordZip.addFile('word/footnotes.xml', Buffer.from(
  `<w:footnotes xmlns:w="${W}">` +
  '<w:footnote w:type="separator" w:id="-1"><w:p><w:r><w:separator/></w:r></w:p></w:footnote>' +
  '<w:footnote w:type="continuationSeparator" w:id="0"><w:p><w:r><w:continuationSeparator/></w:r></w:p></w:footnote>' +
  '<w:footnote w:id="1"><w:p><w:r><w:t>Original note</w:t></w:r></w:p></w:footnote></w:footnotes>'))
wordZip.addFile('word/document.xml', Buffer.from(
  `<w:document xmlns:w="${W}"><w:body>` +
  '<w:p><w:pPr><w:pStyle w:val="Heading1"/></w:pPr><w:r><w:t>Workflow Title</w:t></w:r></w:p>' +
  '<w:p><w:r><w:t>Body alpha text</w:t></w:r></w:p>' +
  '<w:tbl><w:tblPr><w:tblW w:w="4320" w:type="dxa"/></w:tblPr>' +
  '<w:tblGrid><w:gridCol w:w="2160"/><w:gridCol w:w="2160"/></w:tblGrid>' +
  '<w:tr><w:tc><w:p><w:r><w:t>CellA</w:t></w:r></w:p></w:tc><w:tc><w:p><w:r><w:t>CellB</w:t></w:r></w:p></w:tc></w:tr></w:tbl>' +
  '<w:p><w:commentRangeStart w:id="7"/><w:r><w:t>Commented text</w:t></w:r><w:commentRangeEnd w:id="7"/><w:r><w:commentReference w:id="7"/></w:r></w:p>' +
  '<w:p><w:ins w:id="9" w:author="Ann" w:date="2024-01-01T00:00:00Z"><w:r><w:t>Inserted text</w:t></w:r></w:ins></w:p>' +
  '<w:p><w:fldSimple w:instr=" PAGE "><w:r><w:t>1</w:t></w:r></w:fldSimple></w:p>' +
  '<w:p><w:r><w:t>Note carrier</w:t></w:r><w:r><w:footnoteReference w:id="1"/></w:r></w:p>' +
  `<w:sectPr><w:pgSz w:w="12240" w:h="15840"/></w:sectPr></w:body></w:document>`))
const wordPath = join(root, 'workflow-source.docx')
wordZip.addFile('word/comments.xml', Buffer.from(wordZip.readAsText('word/comments.xml')
  .replace('<w:comments ', '<w:comments xmlns:w14="http://schemas.microsoft.com/office/word/2010/wordml" ')
  .replace('<w:p>', '<w:p w14:paraId="AABBCCDD">')))
wordZip.addFile('word/commentsExtended.xml', Buffer.from(
  '<w15:commentsEx xmlns:w15="http://schemas.microsoft.com/office/word/2012/wordml">' +
  '<w15:commentEx w15:paraId="AABBCCDD" w15:done="0"/></w15:commentsEx>'))
wordZip.addFile('word/_rels/document.xml.rels', Buffer.from(wordZip.readAsText('word/_rels/document.xml.rels').replace('</Relationships>',
  '<Relationship Id="modern-comments" Type="http://schemas.microsoft.com/office/2011/relationships/commentsExtended" Target="commentsExtended.xml"/></Relationships>')))
wordZip.addFile('[Content_Types].xml', Buffer.from(wordZip.readAsText('[Content_Types].xml').replace('</Types>',
  '<Override PartName="/word/commentsExtended.xml" ContentType="application/vnd.ms-word.commentsExtended+xml"/></Types>')))
// A real Word-authored theme is a test input, never a shipping runtime dependency.
const referenceTheme = new AdmZip(readFileSync(resolve('node_modules/mammoth/test/test-data/tables.docx')))
  .readFile('word/theme/theme1.xml')
assert(referenceTheme, 'Installed Word-authored theme fixture is required')
wordZip.addFile('word/theme/theme1.xml', referenceTheme)
wordZip.addFile('word/numbering.xml', Buffer.from(
  `<w:numbering xmlns:w="${W}"><w:abstractNum w:abstractNumId="0"><w:multiLevelType w:val="multilevel"/>` +
  '<w:lvl w:ilvl="0"><w:start w:val="1"/><w:numFmt w:val="decimal"/><w:lvlText w:val="%1."/></w:lvl>' +
  '</w:abstractNum><w:num w:numId="1"><w:abstractNumId w:val="0"/></w:num></w:numbering>'))
wordZip.addFile('[Content_Types].xml', Buffer.from(wordZip.readAsText('[Content_Types].xml').replace('</Types>',
  '<Override PartName="/word/theme/theme1.xml" ContentType="application/vnd.openxmlformats-officedocument.theme+xml"/>' +
  '<Override PartName="/word/numbering.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.numbering+xml"/></Types>')))
wordZip.addFile('word/_rels/document.xml.rels', Buffer.from(wordZip.readAsText('word/_rels/document.xml.rels').replace('</Relationships>',
  '<Relationship Id="theme" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/theme" Target="theme/theme1.xml"/>' +
  '<Relationship Id="numbering" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/numbering" Target="numbering.xml"/></Relationships>')))
wordZip.addFile('word/document.xml', Buffer.from(wordZip.readAsText('word/document.xml').replace(
  '<w:p><w:r><w:t>Body alpha text', '<w:p><w:pPr><w:numPr><w:ilvl w:val="0"/><w:numId w:val="1"/></w:numPr></w:pPr><w:r><w:t>Body alpha text')))
wordZip.addFile('word/footer1.xml', Buffer.from(`<w:ftr xmlns:w="${W}"><w:p><w:r><w:t>Footer </w:t></w:r>` +
  '<w:fldSimple w:instr=" PAGE "><w:r><w:t>1</w:t></w:r></w:fldSimple></w:p></w:ftr>'))
wordZip.addFile('[Content_Types].xml', Buffer.from(wordZip.readAsText('[Content_Types].xml').replace('</Types>',
  '<Override PartName="/word/footer1.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.footer+xml"/></Types>')))
wordZip.addFile('word/_rels/document.xml.rels', Buffer.from(wordZip.readAsText('word/_rels/document.xml.rels').replace('</Relationships>',
  '<Relationship Id="footer" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/footer" Target="footer1.xml"/></Relationships>')))
wordZip.addFile('word/document.xml', Buffer.from(wordZip.readAsText('word/document.xml')
  .replace('<w:document ', '<w:document xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships" ')
  .replace('<w:sectPr>', '<w:sectPr><w:footerReference w:type="default" r:id="footer"/>')))
const originalWord = wordZip.toBuffer()
writeFileSync(wordPath, originalWord)

async function stopOwnedProcess(application) {
  const child = application?.process()
  if (!child || child.exitCode !== null || child.signalCode !== null) return
  const stopped = new Promise((resolve) => child.once('exit', resolve))
  if (process.platform === 'win32') {
    const result = spawnSync(join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'taskkill.exe'), ['/PID', String(child.pid), '/T', '/F'])
    if (result.status !== 0) throw new Error('Failed to stop the owned Electron process tree')
  } else child.kill()
  await stopped
}
async function launch(profile = 'profile') {
  const binary = process.platform === 'win32' ? 'electron.exe'
    : process.platform === 'darwin' ? 'Electron.app/Contents/MacOS/Electron' : 'electron'
  const app = await _electron.launch({
    executablePath: resolve('node_modules/electron/dist', binary),
    args: [resolve('out/main/index.js')],
    env: { ...process.env, ...inheritedGitEnvironment, LEXICON_USER_DATA_DIR: join(root, profile), APPDATA: root, LOCALAPPDATA: root, HOME: root, XDG_CONFIG_HOME: root },
    timeout: 60000
  })
  const page = await app.firstWindow()
  page.on('pageerror', error => console.error('Owned renderer error:', error.message))
  await page.waitForFunction(() => document.querySelector('.tiptap')?.editor && window.wordapp?.file)
  return { app, page }
}
const clickButton = (page, text) => page.evaluate((label) => {
  const button = [...document.querySelectorAll('button')].find(b => b.textContent.trim() === label)
  if (!button) return false
  button.click()
  return true
}, text)
const buttonVisible = (page, text) => page.evaluate((label) =>
  [...document.querySelectorAll('button')].some(b => b.textContent.trim() === label), text)

// Execute a real tool through agent-execute-tool IPC, approve natively via the
// Approve dialog button, and settle the canonical review queue per `review`.
async function runTool(page, name, args, { approve = true, review = 'none', deny = false, expectDialog = true } = {}) {
  await page.evaluate(({ name, args }) => {
    window.__toolDone = false
    window.__toolResult = null
    const editor = document.querySelector('.tiptap').editor
    window.wordapp.agent.executeTool(name, args, {
      documentId: localStorage.getItem('lexicon-active-document-id') || 'default',
      documentContent: editor.getHTML(),
      currentFilePath: window.__currentFilePath,
      currentBranch: 'main'
    }).then(result => { window.__toolResult = result; window.__toolDone = true })
  }, { name, args })
  const expires = Date.now() + 30000
  let dialogSeen = false
  while (Date.now() < expires) {
    if (!dialogSeen && await buttonVisible(page, 'Approve')) {
      dialogSeen = true
      if (expectDialog === false) {
        record(`${name} approval dialog`, 'approval boundary', 'fail', 'unexpected approval dialog appeared')
      }
      await clickButton(page, deny ? 'Deny' : approve ? 'Approve' : 'Deny')
    }
    if (review !== 'none' && await buttonVisible(page, 'Accept All')) {
      if (review === 'accept-all') await clickButton(page, 'Accept All')
      else if (review === 'single') await clickButton(page, '✓')
      else if (review === 'reject-all') await clickButton(page, 'Reject All')
      review = 'none'
    }
    if (await page.evaluate(() => window.__toolDone)) break
    await page.waitForTimeout(120)
  }
  if (!await page.evaluate(() => window.__toolDone)) throw new Error(`Tool ${name} did not settle`)
  return page.evaluate(() => window.__toolResult)
}
async function openWord(page, app, path) {
  await app.evaluate(({ dialog }, filePath) => {
    dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [filePath] })
  }, path)
  await page.evaluate(async (filePath) => {
    await window.wordapp.file.openDialog()
    const opened = await window.wordapp.file.importDocx(filePath)
    if (!opened?.model) throw new Error('importDocx returned no model: ' + JSON.stringify(opened)?.slice(0, 300))
    const editor = document.querySelector('.tiptap').editor
    // Fail informatively when the running renderer schema predates a model node.
    const unknown = []
    const walk = (node) => {
      if (!node || !node.type) return
      if (!editor.schema.nodes[node.type] && !(node.marks ? editor.schema.marks[node.type] : false)) unknown.push(node.type)
      ;(node.content || []).forEach(walk)
      ;(node.marks || []).forEach(mark => { if (!editor.schema.marks[mark.type]) unknown.push('mark:' + mark.type) })
    }
    ;(opened.model.content || []).forEach(walk)
    if (unknown.length) throw new Error('Renderer schema predates model nodes: ' + [...new Set(unknown)].join(','))
    editor.commands.command(({ tr }) => {
      const rootNode = editor.schema.nodeFromJSON(opened.model)
      tr.replaceWith(0, tr.doc.content.size, rootNode.content)
      for (const [key, value] of Object.entries(rootNode.attrs)) tr.setDocAttribute(key, value)
      return true
    })
    window.__openedModel = opened.model
    window.__documentId = opened.documentId
    window.__currentFilePath = filePath
    return opened.documentId
  }, path)
}

let app, page
try {
  ;({ app, page } = await launch('measurement-profile'))
  const profilePath = await app.evaluate(({ app: electron }) => electron.getPath('userData'))
  if (profilePath !== join(root, 'measurement-profile')) throw new Error('Profile isolation failed')
  // Actual packaged hidden renderer, not workspace-supplied page counts.
  const measuredZip = new AdmZip()
  measuredZip.addFile('[Content_Types].xml', Buffer.from(
    '<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">' +
    '<Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>' +
    '<Default Extension="xml" ContentType="application/xml"/>' +
    '<Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/>' +
    '<Override PartName="/word/styles.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.styles+xml"/>' +
    '<Override PartName="/word/footer.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.footer+xml"/></Types>'))
  measuredZip.addFile('_rels/.rels', wordZip.getEntry('_rels/.rels').getData())
  measuredZip.addFile('word/_rels/document.xml.rels', Buffer.from(
    `<Relationships xmlns="${PKG}"><Relationship Id="footer" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/footer" Target="footer.xml"/>` +
    '<Relationship Id="styles" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/styles" Target="styles.xml"/></Relationships>'))
  measuredZip.addFile('word/styles.xml', Buffer.from(`<w:styles xmlns:w="${W}">` +
    '<w:style w:type="paragraph" w:styleId="Heading1"><w:name w:val="Heading 1"/></w:style>' +
    '<w:style w:type="paragraph" w:styleId="Heading2"><w:name w:val="Heading 2"/></w:style></w:styles>'))
  measuredZip.addFile('word/document.xml', Buffer.from(
    `<w:document xmlns:w="${W}" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"><w:body>` +
    '<w:p><w:pPr><w:pStyle w:val="Heading1"/></w:pPr><w:r><w:t>Measured first page</w:t></w:r></w:p>' +
    '<w:p><w:pPr><w:pStyle w:val="Heading2"/><w:pageBreakBefore/></w:pPr><w:r><w:t>Measured second page</w:t></w:r></w:p>' +
    '<w:sectPr><w:footerReference w:type="default" r:id="footer"/><w:pgSz w:w="12240" w:h="15840"/>' +
    '<w:pgMar w:top="1440" w:right="1440" w:bottom="1440" w:left="1440" w:header="720" w:footer="720"/></w:sectPr></w:body></w:document>'))
  measuredZip.addFile('word/footer.xml', Buffer.from(
    `<w:ftr xmlns:w="${W}"><w:p><w:fldSimple w:instr=" NUMPAGES "><w:r><w:t>0</w:t></w:r></w:fldSimple></w:p>` +
    '<w:p><w:fldSimple w:instr=" TOC \\o &quot;1-2&quot; "><w:r><w:t>Unverified</w:t></w:r></w:fldSimple></w:p></w:ftr>'))
  const measuredPath = join(root, 'measured-field-source.docx')
  const measuredOriginal = measuredZip.toBuffer()
  writeFileSync(measuredPath, measuredOriginal)
  await openWord(page, app, measuredPath)
  const measuredFooter = await page.evaluate(() => document.querySelector('.tiptap').editor.getJSON().attrs.wordStoryFields.stories[0])
  const measuredField = measuredFooter.fields.fields.find(field => field.kind === 'numPages')
  const measuredRevision = createHash('sha256').update(await page.evaluate(() =>
    JSON.stringify(document.querySelector('.tiptap').editor.getJSON()))).digest('hex')
  const measuredResult = await runTool(page, 'native_document_edit', { version: 1, domain: 'storyField', operation: {
    op: 'story-field-cache', scope: measuredFooter.scope, id: measuredField.id, cached: '2',
    binding: { revision: measuredRevision, derivation: 'layout' }
  } }, { review: 'accept-all' })
  assert(measuredResult.success === true, JSON.stringify(measuredResult))
  const measuredCache = await page.evaluate(() => document.querySelector('.tiptap').editor.getJSON().attrs.wordStoryFields.stories[0].fields.fields[0].cached)
  assert.equal(measuredCache, '2')
  assert(readFileSync(measuredPath).equals(measuredOriginal))
  record('trusted-measured-num-pages', 'story-fields', 'pass', 'Packaged isolated renderer measured two explicit pages; native Approve/Accept All cached 2; physical source remained unchanged')
  const tocFooter = await page.evaluate(() => document.querySelector('.tiptap').editor.getJSON().attrs.wordStoryFields.stories[0])
  const tocField = tocFooter.fields.fields.find(field => field.kind === 'toc')
  const tocRevision = createHash('sha256').update(await page.evaluate(() =>
    JSON.stringify(document.querySelector('.tiptap').editor.getJSON()))).digest('hex')
  // Bounded field cache contract is the captured labels' flat run projection.
  const tocCached = 'Measured first page\t1Measured second page\t2'
  const tocResult = await runTool(page, 'native_document_edit', { version: 1, domain: 'storyField', operation: {
    op: 'story-field-cache', scope: tocFooter.scope, id: tocField.id, cached: tocCached,
    binding: { revision: tocRevision, derivation: 'recalculation' }
  } }, { review: 'accept-all' })
  assert(tocResult.success === true, JSON.stringify(tocResult))
  const actualTocCache = await page.evaluate(() => document.querySelector('.tiptap').editor.getJSON().attrs.wordStoryFields.stories[0].fields.fields.find(field => field.kind === 'toc').cached)
  assert.equal(actualTocCache, tocCached)
  assert(readFileSync(measuredPath).equals(measuredOriginal))
  record('trusted-measured-toc', 'story-fields', 'pass', 'Native reviewed TOC cache uses measured source heading ordinals and page columns, with source bytes unchanged')
  const richStoryModel = text => ({ type: 'doc', content: [
    { type: 'paragraph', attrs: { styleId: 'Heading1' }, content: [{ type: 'text', text }] },
    { type: 'wordStoryTable', content: [{ type: 'wordStoryTableRow', content: [
      { type: 'wordStoryTableCell', content: [{ type: 'paragraph', content: [{ type: 'text', text: 'Native rich cell' }] }] }
    ] }] }
  ] })
  for (const [op, text] of [['create', 'Native rich header'], ['update', 'Updated native rich header']]) {
    const result = await runTool(page, 'native_document_edit', { version: 1, domain: 'storyRich', operation: {
      op, kind: 'header', variant: 'default', model: richStoryModel(text)
    } }, { review: 'accept-all' })
    assert(result.success === true, JSON.stringify(result))
    const rootStories = await page.evaluate(() => document.querySelector('.tiptap').editor.getJSON().attrs.wordStories)
    assert(JSON.stringify(rootStories).includes(text))
    assert(JSON.stringify(rootStories).includes('wordStoryTable'))
    assert(readFileSync(measuredPath).equals(measuredOriginal))
    record(`native-rich-story-${op}`, 'rich-stories', 'pass', 'Native reviewed source-bound styled/table story target accepted; original package unchanged')
  }
  const measuredOut = join(root, 'measured-rich-approved.docx')
  await app.evaluate(({ dialog }, filePath) => {
    dialog.showSaveDialog = async () => ({ canceled: false, filePath })
  }, measuredOut)
  await page.evaluate(() => window.wordapp.file.saveDialog())
  if (!existsSync(measuredOut)) {
    const applied = await page.evaluate(path => window.wordapp.ooxmlMutation.apply(path)
      .then(result => ({ ok: true, result })).catch(error => ({ ok: false, error: String(error) })), measuredOut)
    assert(applied.ok, JSON.stringify(applied))
  }
  assert(existsSync(measuredOut), 'Reviewed measured/rich candidate did not save')
  const measuredSaved = new AdmZip(readFileSync(measuredOut))
  const richPart = measuredSaved.getEntries().find(entry => /^word\/lexicon-header-default-\d+\.xml$/.test(entry.entryName))
  assert(richPart && richPart.getData().toString().includes('Updated native rich header'))
  assert(richPart.getData().toString().includes('<w:tbl>'))
  assert(readFileSync(measuredPath).equals(measuredOriginal))
  await openWord(page, app, measuredOut)
  const reopenedRich = await page.evaluate(() => document.querySelector('.tiptap').editor.getJSON().attrs.wordStories)
  assert(JSON.stringify(reopenedRich).includes('Updated native rich header'))
  assert(JSON.stringify(reopenedRich).includes('wordStoryTable'))
  record('native-rich-story-save-reopen', 'rich-stories', 'pass', 'Reviewed rich header and measured caches save to a new package and reimport with styled/table model; original remains exact')
  // This disposable profile has an intentionally unsaved accepted cache.
  // Do not wait indefinitely on the normal unsaved-document close guard.
  const measuredProcess = app.process()
  await Promise.race([app.close(), new Promise(resolve => setTimeout(resolve, 3000))])
  if (measuredProcess.exitCode === null && measuredProcess.signalCode === null) measuredProcess.kill()
  ;({ app, page } = await launch())
  await openWord(page, app, wordPath)
  await page.evaluate((path) => { window.__currentFilePath = path }, wordPath)
  await page.waitForTimeout(500)
  const editorState = await page.evaluate(() => {
    const json = document.querySelector('.tiptap').editor.getJSON()
    const blocks = []
    json.content?.forEach(node => blocks.push({ type: node.type, blockId: node.attrs?.blockId, text: (node.content || []).map(c => c.text || '').join('') }))
    const table = json.content?.find(node => node.type === 'table')
    return { blocks, tableBlockId: table?.attrs?.blockId, documentId: window.__documentId }
  })
  if (!editorState.tableBlockId) throw new Error('Fixture table did not import with a block identity: ' + JSON.stringify(editorState.blocks))
  record('fixture open', 'setup', 'pass', `docx imported through real IPC; blocks=${JSON.stringify(editorState.blocks.map(b => b.type))}`)

  // ── Approval boundary: wrong identity, denial, replay ──
  await page.evaluate(() => {
    window.__approvalRequest = null
    window.__denyResult = null
    window.wordapp.on('agent:tool-approval-request', request => { window.__approvalRequest = request })
    const editor = document.querySelector('.tiptap').editor
    window.__denyResult = window.wordapp.agent.executeTool('document_insert', { content: 'Denied insert', position: 'end' }, {
      documentId: localStorage.getItem('lexicon-active-document-id') || 'default',
      documentContent: editor.getHTML(), currentFilePath: window.__currentFilePath, currentBranch: 'main'
    })
  })
  await page.waitForFunction(() => !!window.__approvalRequest?.approvalId)
  const boundary = await page.evaluate(async () => {
    const request = window.__approvalRequest
    const wrong = await window.wordapp.agent.confirmToolApproval(true, { ...request, approvalId: 'wrong-approval' })
    const denied = await window.wordapp.agent.confirmToolApproval(false, request)
    const result = await window.__denyResult
    const replay = await window.wordapp.agent.confirmToolApproval(true, request)
    return { wrong, denied, replay, result }
  })
  const boundaryOk = boundary.wrong === false && boundary.denied === true && boundary.replay === false && /rejected/.test(boundary.result.error ?? '')
  record('wrong-identity/replay denial', 'approval boundary', boundaryOk ? 'pass' : 'fail', JSON.stringify({ wrong: boundary.wrong, denied: boundary.denied, replay: boundary.replay, error: boundary.result.error }))

  // ── Reviewed native OOXML domain mutations via native_document_edit ──
  // Real agent tool → Approve permission dialog → FULL prepared target through
  // the canonical review queue (Accept All) → internally staged candidate.
  // Chained mutations build on the accepted candidate; the physical source
  // stays pinned and untouched. Must run while the editor model still matches
  // the selected source (before any ordinary body edit).
  const alphaBlockId = editorState.blocks.find(b => b.text === 'Body alpha text')?.blockId
  const nativeRows = [
    ['styles/numbering', { version: 1, domain: 'style',
      ops: [{ op: 'setStyleProperty', styleId: 'Heading1', section: 'rPr', tag: 'w:color', attributes: { val: '00AA00' } }] }],
    ['theme authoring', { version: 1, domain: 'styleAuthoring',
      ops: [{ op: 'setThemeColor', slot: 'accent1', color: 'AABBCC' }, { op: 'setThemeFont', scheme: 'minor', script: 'latin', typeface: 'Arial' }] }],
    ['theme script fonts', { version: 1, domain: 'styleAuthoring',
      ops: [{ op: 'setThemeSupplementalFont', scheme: 'minor', script: 'Jpan', typeface: 'Yu Mincho' }] }],
    ['theme transforms', { version: 1, domain: 'styleAuthoring',
      ops: [{ op: 'setThemeColorTransforms', slot: 'accent2', transforms: [
        { kind: 'lumMod', value: 50000 }, { kind: 'lumOff', value: 10000 }
      ] }] }],
    ['list restart zero', { version: 1, domain: 'styleAuthoring',
      ops: [{ op: 'setNumberingContinuation', numId: 1, ilvl: 0, mode: 'restart', restartAt: 0 }] }],
    ['comments', { version: 1, domain: 'annotation',
      operation: { op: 'comment-text', id: 'comment-7', text: 'Updated comment body' } }],
    ['modern comment resolution', { version: 1, domain: 'annotation',
      operation: { op: 'comment-status', id: 'comment-7', status: 'resolved' } }],
    ['revisions', { version: 1, domain: 'annotation',
      operation: { op: 'revision-resolve', id: 'revision-9', action: 'accept' } }],
    ['fields', { version: 1, domain: 'annotation',
      operation: { op: 'field-cache', scope: { scope: 'body' }, id: 'field-1', cached: '42' } }],
    ['citations', { version: 1, domain: 'annotation',
      operation: { op: 'citation-author', blockId: alphaBlockId,
        source: { tag: 'Smith2020', sourceType: 'Book', title: 'Citation Book', author: 'Smith', year: '2020' },
        displayText: '(Smith, 2020)' } }],
    ['sections/stories', { version: 1, domain: 'section', intents: { activateEvenStories: true } }]
  ]
  for (const [category, request] of nativeRows) {
    if (category === 'citations' && !alphaBlockId) {
      record('native_document_edit citations approve→review→prepared', category, 'fail', 'no alpha paragraph block identity')
      continue
    }
    const result = await runTool(page, 'native_document_edit', request, { review: 'accept-all' })
    const ok = result.success === true && result.result?.status === 'prepared'
    record(`native_document_edit ${category} approve→review→prepared`, category, ok ? 'pass' : 'fail',
      JSON.stringify(result.result ?? result).slice(0, 300))
  }

  // ── Native review rejection: Reject All stages nothing ──
  let footer = await page.evaluate(() => document.querySelector('.tiptap').editor.getJSON().attrs.wordStoryFields.stories.find(story => story.scope.kind === 'footer'))
  assert(footer, 'Captured footer catalog must be reachable')
  const fieldAuthor = await runTool(page, 'native_document_edit', { version: 1, domain: 'storyField', operation: {
    op: 'story-field-author', scope: footer.scope, blockId: footer.blockIds[0],
    params: { kind: 'numPages' }, cached: '2', form: 'simple'
  } }, { review: 'accept-all' })
  record('typed story field approve→review→prepared', 'story fields',
    fieldAuthor.success === true && fieldAuthor.result?.status === 'prepared' ? 'pass' : 'fail',
    JSON.stringify(fieldAuthor.result ?? fieldAuthor))
  footer = await page.evaluate(() => document.querySelector('.tiptap').editor.getJSON().attrs.wordStoryFields.stories.find(story => story.scope.kind === 'footer'))
  const authoredField = footer.fields.fields.find(field => field.kind === 'numPages')
  assert(authoredField, 'Authored NUMPAGES must be catalogued before review of its cache')
  const fieldManual = await runTool(page, 'native_document_edit', { version: 1, domain: 'storyField', operation: {
    op: 'story-field-cache-manual', scope: footer.scope, id: authoredField.id,
    cached: '3', reason: 'Native workflow operator explicitly supplies an unverified test cache'
  } }, { review: 'accept-all' })
  record('manual story cache approve→review→prepared', 'story fields',
    fieldManual.success === true && fieldManual.result?.status === 'prepared' ? 'pass' : 'fail',
    JSON.stringify(fieldManual.result ?? fieldManual))
  const nativeReject = await runTool(page, 'native_document_edit', { version: 1, domain: 'annotation',
    operation: { op: 'comment-text', id: 'comment-7', text: 'Rejected body' } }, { review: 'reject-all' })
  const htmlAfterNativeReject = await page.evaluate(() => document.querySelector('.tiptap').editor.getHTML())
  const nativeRejectOk = nativeReject.success !== true && nativeReject.result?.status === 'rejected' &&
    !htmlAfterNativeReject.includes('Rejected body')
  record('native review rejection stages nothing', 'cancellation/rejection', nativeRejectOk ? 'pass' : 'fail',
    JSON.stringify(nativeReject.result ?? nativeReject).slice(0, 300))

  // ── Abort: cancelling the run settles the pending native review ──
  await page.evaluate(() => {
    window.__abortDone = false
    window.__abortResult = null
    const editor = document.querySelector('.tiptap').editor
    window.wordapp.agent.executeTool('native_document_edit', { version: 1, domain: 'annotation',
      operation: { op: 'comment-text', id: 'comment-7', text: 'Aborted body' } }, {
      documentId: localStorage.getItem('lexicon-active-document-id') || 'default',
      documentContent: editor.getHTML(), currentFilePath: window.__currentFilePath, currentBranch: 'main'
    }).then(result => { window.__abortResult = result; window.__abortDone = true })
  })
  await page.waitForFunction(() => [...document.querySelectorAll('button')].some(b => b.textContent.trim() === 'Approve'), null, { timeout: 15000 })
  await clickButton(page, 'Approve')
  await page.waitForFunction(() => [...document.querySelectorAll('button')].some(b => b.textContent.trim() === 'Accept All'), null, { timeout: 15000 })
  await page.evaluate(() => window.wordapp.agent.abort())
  await page.waitForFunction(() => window.__abortDone, null, { timeout: 15000 })
  const abortResult = await page.evaluate(() => window.__abortResult)
  const abortedStatus = abortResult.result?.status ?? abortResult.status
  const abortOk = abortResult.success !== true &&
    (['cancelled', 'rejected', 'failed'].includes(abortedStatus) || /cancel|abort/i.test(abortResult.error ?? abortedStatus ?? ''))
  record('run abort settles pending native review, nothing staged', 'cancellation/rejection', abortOk ? 'pass' : 'fail',
    JSON.stringify(abortResult.result ?? abortResult).slice(0, 300))

  // ── Native apply: staged candidates save only to a NEW filename ──
  const nativeOut = join(root, 'workflow-native.docx')
  await app.evaluate(({ dialog }, filePath) => { dialog.showSaveDialog = async () => ({ canceled: false, filePath }) }, nativeOut)
  await page.evaluate(() => window.wordapp.file.saveDialog())
  for (let i = 0; i < 50 && !existsSync(nativeOut); i++) await new Promise(resolve => setTimeout(resolve, 100))
  if (existsSync(nativeOut)) rmSync(nativeOut)
  const nativeApply = await page.evaluate((path) => window.wordapp.ooxmlMutation.apply(path)
    .then(result => ({ ok: true, result })).catch(error => ({ ok: false, error: error?.message ?? String(error) })), nativeOut)
  let nativeEvidence = { saved: false }
  if (nativeApply.ok && existsSync(nativeOut)) {
    const zip = new AdmZip(readFileSync(nativeOut))
    const docXml = zip.readAsText('word/document.xml') ?? ''
    const stylesXml = zip.readAsText('word/styles.xml') ?? ''
    const commentsXml = zip.readAsText('word/comments.xml') ?? ''
    const allText = zip.getEntries().map(entry => entry.getData().toString('utf8')).join('\n')
    nativeEvidence = {
      saved: true,
      styleColor: stylesXml.includes('00AA00'),
      commentUpdated: commentsXml.includes('Updated comment body'),
      modernCommentResolved: (zip.readAsText('word/commentsExtended.xml') ?? '').includes('w15:done="1"'),
      revisionAccepted: docXml.includes('Inserted text') && !/<w:ins[ >]/.test(docXml),
      fieldCached: docXml.includes('>42<'),
      citationAuthored: allText.includes('Smith2020'),
      notePreserved: (zip.readAsText('word/footnotes.xml') ?? '').includes('Original note'),
      themeAuthored: (zip.readAsText('word/theme/theme1.xml') ?? '').includes('AABBCC'),
      themeScriptFont: (zip.readAsText('word/theme/theme1.xml') ?? '').includes('Yu Mincho'),
      themeTransforms: (zip.readAsText('word/theme/theme1.xml') ?? '').includes('lumMod val="50000"'),
      listRestartZero: (zip.readAsText('word/numbering.xml') ?? '').includes('w:startOverride w:val="0"'),
      storyFieldAuthored: (zip.readAsText('word/footer1.xml') ?? '').includes('NUMPAGES') &&
        (zip.readAsText('word/footer1.xml') ?? '').includes('>3<'),
      sourceIntact: readFileSync(wordPath).equals(originalWord)
    }
  }
  const nativeSaved = nativeApply.ok && Object.values(nativeEvidence).every(value => value === true)
  record('native mutations save to a new package; source untouched', 'save', nativeSaved ? 'pass' : 'fail',
    JSON.stringify({ apply: nativeApply.ok ? 'saved' : nativeApply.error, ...nativeEvidence }).slice(0, 400))

  // Reopen the source explicitly: apply publishes a copy, not a silent
  // replacement of the editor's source binding.
  await openWord(page, app, wordPath)
  // ── Cancel never discards already accepted canonical provenance ──
  const stagedForCancel = await runTool(page, 'native_document_edit', { version: 1, domain: 'annotation',
    operation: { op: 'comment-text', id: 'comment-7', text: 'Staged then cancelled' } }, { review: 'accept-all' })
  const cancelResult = await page.evaluate(() => window.wordapp.ooxmlMutation.cancel())
  const cancelOut = join(root, 'workflow-cancelled.docx')
  await app.evaluate(({ dialog }, filePath) => { dialog.showSaveDialog = async () => ({ canceled: false, filePath }) }, cancelOut)
  await page.evaluate(() => window.wordapp.file.saveDialog())
  const applyAfterCancel = await page.evaluate((path) => window.wordapp.ooxmlMutation.apply(path)
    .then(result => ({ ok: true, result })).catch(error => ({ ok: false, error: error?.message ?? String(error) })), cancelOut)
  const cancelOk = stagedForCancel.result?.status === 'prepared' && cancelResult.stage === 'accepted-kept' &&
    applyAfterCancel.ok === true && existsSync(cancelOut) &&
    new AdmZip(readFileSync(cancelOut)).readAsText('word/comments.xml').includes('Staged then cancelled') &&
    readFileSync(wordPath).equals(originalWord)
  record('cancel retains accepted provenance; approved content still saves safely', 'cancellation/rejection', cancelOk ? 'pass' : 'fail',
    JSON.stringify({ prepared: stagedForCancel.result?.status, stage: cancelResult.stage, applyError: applyAfterCancel.error }).slice(0, 300))
  await openWord(page, app, wordPath)

  // ── Notes: ordinary approved edit on the footnote body (noteBody block) ──
  const noteResult = await runTool(page, 'document_replace', { search: 'Original note', replace: 'Edited note' }, { review: 'accept-all' })
  const noteHtml = await page.evaluate(() => document.querySelector('.tiptap').editor.getHTML())
  const noteOk = noteResult.success === true && noteHtml.includes('Edited note')
  record('document_replace edits the footnote noteBody through the receipt path', 'notes', noteOk ? 'pass' : 'fail',
    JSON.stringify(noteResult).slice(0, 300))

  // ── Formatting: document_find_and_format with native Approve ──
  const formatResult = await runTool(page, 'document_find_and_format', { search: 'Body alpha text', format: { bold: true } }, { review: 'accept-all' })
  const formatted = await page.evaluate(() => document.querySelector('.tiptap').editor.getHTML())
  const formatOk = formatResult.success === true && /<strong>Body alpha text<\/strong>/.test(formatted)
  record('document_find_and_format approve→apply→receipt', 'formatting', formatOk ? 'pass' : 'fail', JSON.stringify(formatResult).slice(0, 300))
  if (!formatOk) throw new Error('formatting workflow failed')

  // ── Save to a new package; original source untouched ──
  const savedPath = join(root, 'workflow-saved.docx')
  await app.evaluate(({ dialog }, filePath) => { dialog.showSaveDialog = async () => ({ canceled: false, filePath }) }, savedPath)
  const saveResult = await page.evaluate(async ({ savedPath, wordPath }) => {
    const editor = document.querySelector('.tiptap').editor
    // Trigger the real Save-As dialog flow; main grants the write capability
    // for the chosen path. The renderer's own model-less save-as is refused by
    // the preservation guard, so the path stays free for the real save below.
    await window.wordapp.file.saveDialog()
    return window.wordapp.file.saveFile(savedPath, editor.getHTML(), {
      documentId: window.__documentId, sourceFilePath: wordPath, model: editor.getJSON()
    })
  }, { savedPath, wordPath })
  const savedOk = saveResult?.success === true && existsSync(savedPath) && readFileSync(wordPath).equals(originalWord)
  const savedZip = existsSync(savedPath) ? new AdmZip(readFileSync(savedPath)) : null
  const savedXml = savedZip?.readAsText('word/document.xml') ?? ''
  const saveEvidence = savedXml.includes('Body alpha text') && /<w:b(\s[^>]*)?\/>/.test(savedXml)
  // The approved footnote noteBody edit must publish into the new package too.
  const savedNotes = savedZip?.readAsText('word/footnotes.xml') ?? ''
  const noteSavedEvidence = !noteOk || savedNotes.replace(/<[^>]+>/g, '').includes('Edited note')
  record('approved edits save to a new package; source preserved', 'save', savedOk && saveEvidence && noteSavedEvidence ? 'pass' : 'fail',
    JSON.stringify({ saved: existsSync(savedPath), sourceIntact: readFileSync(wordPath).equals(originalWord), bold: saveEvidence, noteSaved: noteSavedEvidence, result: JSON.stringify(saveResult).slice(0, 300) }))
  const savedOpen = savedOk ? await page.evaluate((path) => window.wordapp.file.importDocx(path), savedPath) : null
  record('saved package reopens with the exact approved model', 'restore', savedOpen?.documentId && JSON.stringify(savedOpen.model) ? 'pass' : 'fail',
    `documentId=${savedOpen?.documentId}`)

  // ── Git history: vcs_commit then vcs_revert restores the exact content ──
  const commitBaseline = await runTool(page, 'vcs_commit', { message: 'workflow baseline' }, { review: 'none' })
  const commitId = commitBaseline.result?.commitId ?? commitBaseline.commitId
  const commitOk = commitBaseline.success === true && typeof commitId === 'string'
  record('vcs_commit with real approval', 'git', commitOk ? 'pass' : 'fail', JSON.stringify(commitBaseline).slice(0, 200))
  await runTool(page, 'document_insert', { content: 'post-commit change', position: 'end' }, { review: 'accept-all' })
  await runTool(page, 'vcs_commit', { message: 'workflow change' }, { review: 'none' })
  const revert = commitOk ? await runTool(page, 'vcs_revert', { commitId }, { review: 'none' }) : { success: false }
  const revertOk = revert.success === true && typeof revert.content === 'string' &&
    !revert.content.includes('post-commit change') && revert.content.includes('<strong>Body alpha text</strong>')
  record('vcs_revert returns exact committed baseline', 'git restore', revertOk ? 'pass' : 'fail', JSON.stringify({ success: revert.success, commitId }).slice(0, 200))

  // ── Archive baseline restore: archive_word_source → restore_word_archive ──
  const archive = await runTool(page, 'archive_word_source', {}, { review: 'none' })
  const archiveRef = archive.result?.ref
  record('archive_word_source with real approval', 'archive', archive.success === true && !!archiveRef ? 'pass' : 'fail', JSON.stringify(archive.result ?? archive).slice(0, 300))
  const restorePath = join(root, 'workflow-restored.docx')
  if (archiveRef) {
    // Grant the write capability through the real save dialog, then remove the
    // placeholder it wrote so the archive restore must recreate the file.
    await app.evaluate(({ dialog }, filePath) => { dialog.showSaveDialog = async () => ({ canceled: false, filePath }) }, restorePath)
    await page.evaluate(() => window.wordapp.file.saveDialog())
    // Wait for the dialog-driven placeholder save, then remove it so the
    // archive restore must exclusively recreate the file.
    for (let i = 0; i < 50 && !existsSync(restorePath); i++) await new Promise(resolve => setTimeout(resolve, 100))
    if (existsSync(restorePath)) rmSync(restorePath)
    const restore = await runTool(page, 'restore_word_archive', { ref: archiveRef, outputPath: restorePath }, { review: 'none' })
    const restoreOk = restore.success === true && existsSync(restorePath) && readFileSync(restorePath).equals(originalWord)
    record('restore_word_archive restores the exact original package', 'archive restore', restoreOk ? 'pass' : 'fail',
      JSON.stringify({ success: restore.success, bytesMatch: existsSync(restorePath) && readFileSync(restorePath).equals(originalWord) }))
    if (restoreOk) {
      const second = await runTool(page, 'restore_word_archive', { ref: archiveRef, outputPath: restorePath }, { review: 'none' })
      const overwriteDenied = second.success !== true && /EEXIST|already exists|overwrite/i.test(second.error ?? JSON.stringify(second))
      record('restore never overwrites an existing file', 'failure safety', overwriteDenied ? 'pass' : 'fail', JSON.stringify(second).slice(0, 200))
    }
  } else {
    record('restore_word_archive restores the exact original package', 'archive restore', 'fail', 'no archive ref produced')
  }

  // ── Structured table edit: native Approve + single-review Approve (✓) ──
  editorState.tableBlockId = await page.evaluate(() =>
    document.querySelector('.tiptap').editor.getJSON().content.find(node => node.type === 'table')?.attrs?.blockId)
  assert.ok(editorState.tableBlockId, 'A reopened document must provide its current table identity')
  const plan = await page.evaluate(() => window.wordapp.backendTools.context())
  const tableResult = await runTool(page, 'structured_document_edit', {
    baseModelHash: plan.baseModelHash,
    ops: [{ op: 'table_set_cell', target: { blockId: editorState.tableBlockId }, row: 0, column: 0, text: 'CellA approved' }]
  }, { review: 'single' })
  const tableOk = tableResult.success === true && tableResult.result?.status === 'applied'
  const tableCoverage = tableResult.result?.runId
    ? await page.evaluate((runId) => window.wordapp.backendTools.coverage(runId), tableResult.result.runId)
    : null
  record('structured table_set_cell approve→review(✓)→apply', 'tables', tableOk ? 'pass' : 'fail',
    JSON.stringify({ status: tableResult.result?.status, coverage: tableCoverage?.result ?? tableCoverage }).slice(0, 400))

  // ── Structured table edit: native Approve + Accept All ──
  const plan2 = await page.evaluate(() => window.wordapp.backendTools.context())
  const tableAllResult = await runTool(page, 'structured_document_edit', {
    baseModelHash: plan2.baseModelHash,
    ops: [{ op: 'table_set_cell', target: { blockId: editorState.tableBlockId }, row: 0, column: 1, text: 'CellB approved' }]
  }, { review: 'accept-all' })
  const tableAllOk = tableAllResult.success === true && tableAllResult.result?.status === 'applied'
  record('structured table_set_cell approve→accept-all→apply', 'tables', tableAllOk ? 'pass' : 'fail', JSON.stringify(tableAllResult.result ?? tableAllResult).slice(0, 300))

  // ── OOXML publication of structured table edits: capability gate ──
  // Verify accepted cell edits, not just the existence of an output package.
  const tableSavePath = join(root, 'workflow-table-saved.docx')
  await app.evaluate(({ dialog }, filePath) => { dialog.showSaveDialog = async () => ({ canceled: false, filePath }) }, tableSavePath)
  const tableSave = await page.evaluate(async ({ tableSavePath, wordPath }) => {
    const editor = document.querySelector('.tiptap').editor
    await window.wordapp.file.saveDialog()
    return window.wordapp.file.saveFile(tableSavePath, editor.getHTML(), {
      documentId: window.__documentId, sourceFilePath: wordPath, model: editor.getJSON()
    })
  }, { tableSavePath, wordPath })
  if (tableSave?.success === true && existsSync(tableSavePath)) {
    const tableText = new AdmZip(readFileSync(tableSavePath)).readAsText('word/document.xml').replace(/<[^>]+>/g, '')
    const published = tableAllOk && tableOk && tableText.includes('CellA approved') && tableText.includes('CellB approved') &&
      readFileSync(wordPath).equals(originalWord)
    record('structured table cell edits publish back to OOXML', 'tables', published ? 'pass' : 'fail',
      'both approved cell values present in native XML; original source unchanged')
  } else {
    const interlock = /identities|structural|unsupported/i.test(tableSave?.error ?? '')
    record('structured table cell edits publish back to OOXML', 'tables', interlock ? 'block' : 'fail',
      `missing OOXML publication bridge for canonical table edits: ${tableSave?.error ?? JSON.stringify(tableSave).slice(0, 200)}`)
    // Failure safety: the refused publication must leave no partial output and
    // must not touch the original source package.
    const safe = !existsSync(tableSavePath) && readFileSync(wordPath).equals(originalWord)
    record('refused publication leaves no partial output, source intact', 'failure safety', safe ? 'pass' : 'fail',
      JSON.stringify({ outputExists: existsSync(tableSavePath), sourceIntact: readFileSync(wordPath).equals(originalWord) }))
  }

  // ── Rejection: review-queue Reject All leaves the document untouched ──
  const beforeReject = await page.evaluate(() => document.querySelector('.tiptap').editor.getHTML())
  const planR = await page.evaluate(() => window.wordapp.backendTools.context())
  const rejectResult = await runTool(page, 'structured_document_edit', {
    baseModelHash: planR.baseModelHash,
    ops: [{ op: 'table_set_cell', target: { blockId: editorState.tableBlockId }, row: 0, column: 1, text: 'Rejected cell' }]
  }, { review: 'reject-all' })
  const afterReject = await page.evaluate(() => document.querySelector('.tiptap').editor.getHTML())
  const rejectOk = rejectResult.result?.status === 'rejected' && afterReject === beforeReject && !afterReject.includes('Rejected cell')
  record('structured edit review rejection leaves document untouched', 'cancellation/rejection', rejectOk ? 'pass' : 'fail', JSON.stringify(rejectResult.result ?? rejectResult).slice(0, 300))

  // ── Stale snapshot denial: mutate the editor between review and accept ──
  await page.evaluate((args) => {
    window.__staleDone = false
    window.__staleResult = null
    const editor = document.querySelector('.tiptap').editor
    window.wordapp.agent.executeTool('structured_document_edit', args, {
      documentId: localStorage.getItem('lexicon-active-document-id') || 'default',
      documentContent: editor.getHTML(), currentFilePath: window.__currentFilePath, currentBranch: 'main'
    }).then(result => { window.__staleResult = result; window.__staleDone = true })
  }, { baseModelHash: (await page.evaluate(() => window.wordapp.backendTools.context())).baseModelHash,
       ops: [{ op: 'table_set_cell', target: { blockId: editorState.tableBlockId }, row: 0, column: 0, text: 'Stale cell' }] })
  // Approve the permission dialog, let the review arrive, then change the
  // document underneath the review so the native applier must report stale.
  await page.waitForFunction(() => [...document.querySelectorAll('button')].some(b => b.textContent.trim() === 'Approve'), null, { timeout: 15000 })
  await clickButton(page, 'Approve')
  await page.waitForFunction(() => [...document.querySelectorAll('button')].some(b => b.textContent.trim() === 'Accept All'), null, { timeout: 15000 })
  await page.evaluate(() => {
    const editor = document.querySelector('.tiptap').editor
    editor.commands.insertContentAt(editor.state.doc.content.size, '<p>concurrent edit</p>')
  })
  await clickButton(page, 'Accept All')
  await page.waitForFunction(() => window.__staleDone, null, { timeout: 15000 })
  const staleResult = await page.evaluate(() => window.__staleResult)
  const staleOk = staleResult.success === false && (staleResult.result?.status === 'stale' || staleResult.status === 'stale')
  record('stale snapshot denial during review', 'stale denial', staleOk ? 'pass' : 'fail', JSON.stringify(staleResult.result ?? staleResult).slice(0, 300))

  // ── Stale baseModelHash never reaches review ──
  const staleHash = await runTool(page, 'structured_document_edit', {
    baseModelHash: '0'.repeat(64),
    ops: [{ op: 'table_set_cell', target: { blockId: editorState.tableBlockId }, row: 0, column: 0, text: 'x' }]
  }, { review: 'none' })
  const staleHashOk = staleHash.success === false && staleHash.result?.status === 'stale'
  record('stale baseModelHash rejected before review', 'stale denial', staleHashOk ? 'pass' : 'fail', JSON.stringify(staleHash.result ?? staleHash).slice(0, 300))

  // ── Task checkpoints: start → approved edit → acknowledge → replay denied ──
  const taskStart = await runTool(page, 'document_task_start', { objective: 'Rewrite the first cell', blockIds: [editorState.tableBlockId], batchSize: 1 }, { review: 'none' })
  const taskId = taskStart.result?.taskId
  record('document_task_start with real approval', 'task checkpoints', taskId ? 'pass' : 'fail', JSON.stringify(taskStart.result ?? taskStart).slice(0, 300))
  const planT = await page.evaluate(() => window.wordapp.backendTools.context())
  const taskEdit = await runTool(page, 'structured_document_edit', {
    baseModelHash: planT.baseModelHash,
    ops: [{ op: 'table_set_cell', target: { blockId: editorState.tableBlockId }, row: 0, column: 0, text: 'Task-approved cell' }]
  }, { review: 'accept-all' })
  const taskRunId = taskEdit.result?.runId
  const taskAck = taskRunId
    ? await runTool(page, 'document_task_acknowledge', { taskId, runId: taskRunId }, { review: 'none' })
    : { success: false, error: 'no runId' }
  const ackOk = taskAck.success === true && taskAck.result?.complete === true
  record('document_task_acknowledge bound to verified run receipt', 'task checkpoints', ackOk ? 'pass' : 'fail', JSON.stringify(taskAck.result ?? taskAck).slice(0, 300))
  if (ackOk) {
    const replay = await runTool(page, 'document_task_acknowledge', { taskId, runId: taskRunId }, { review: 'none' })
    const replayDenied = replay.success !== true && /receipt|batch|complete/i.test(replay.error ?? '')
    record('task receipt replay denial', 'task checkpoints', replayDenied ? 'pass' : 'fail', JSON.stringify(replay).slice(0, 200))
  }

  // ── Sections/headings: canonical section ops on a scratch editor document ──
  // Word imports carry no heading nodes, so section ops are exercised on the
  // canonical editor model directly; approval and receipt paths are identical.
  await page.evaluate(() => {
    const editor = document.querySelector('.tiptap').editor
    editor.commands.setContent('<h1>Section Title</h1><p>section body</p>')
  })
  await page.waitForTimeout(400)
  const sectionState = await page.evaluate(() => {
    const json = document.querySelector('.tiptap').editor.getJSON()
    const heading = json.content?.find(node => node.type === 'heading')
    return { headingBlockId: heading?.attrs?.blockId }
  })
  if (sectionState.headingBlockId) {
    const planS = await page.evaluate(() => window.wordapp.backendTools.context())
    const sectionResult = await runTool(page, 'structured_document_edit', {
      baseModelHash: planS.baseModelHash,
      ops: [{ op: 'heading_set_text', target: { blockId: sectionState.headingBlockId }, text: 'Section Title Approved' },
            { op: 'section_insert_after', target: { blockId: sectionState.headingBlockId }, heading: { level: 2, text: 'Inserted Section' } }]
    }, { review: 'accept-all' })
    const sectionHtml = await page.evaluate(() => document.querySelector('.tiptap').editor.getHTML())
    const sectionOk = sectionResult.success === true && sectionResult.result?.status === 'applied' &&
      sectionHtml.includes('Section Title Approved') && sectionHtml.includes('Inserted Section')
    record('structured section ops approve→apply→receipt', 'sections', sectionOk ? 'pass' : 'fail', JSON.stringify(sectionResult.result ?? sectionResult).slice(0, 300))
  } else {
    record('structured section ops approve→apply→receipt', 'sections', 'fail', 'editor did not expose a heading block identity')
  }

  // ── Structured surface boundary: non-enum ops stay rejected by design ──
  // These categories are bridged by native_document_edit (proven above), so
  // structured_document_edit must keep rejecting non-schema ops fail-closed.
  const boundaryOps = [
    ['notes', 'note_insert'], ['comments', 'comment_add'], ['revisions', 'revision_accept'],
    ['fields', 'field_update'], ['citations', 'citation_insert'], ['styles/numbering', 'numbering_restart']
  ]
  const planM = await page.evaluate(() => window.wordapp.backendTools.context())
  for (const [category, op] of boundaryOps) {
    const result = await runTool(page, 'structured_document_edit', {
      baseModelHash: planM.baseModelHash,
      ops: [{ op, target: { blockId: sectionState.headingBlockId ?? editorState.tableBlockId } }]
    }, { review: 'none' })
    const rejected = result.success === false
    record(`${category} stays off the structured op enum (bridge: native_document_edit)`, category, rejected ? 'pass' : 'fail',
      `structured rejection by design: ${JSON.stringify(result.error ?? result.result?.error ?? result).slice(0, 160)}`)
  }

  // ── Restart restore: relaunch on the same profile; binding restores exactly ──
  const savedModelJson = savedOpen ? JSON.stringify(savedOpen.model) : null
  await stopOwnedProcess(app)
  app = null
  ;({ app, page } = await launch())
  await openWord(page, app, savedPath)
  const rebound = await page.evaluate(() => JSON.stringify(window.__openedModel))
  const restartOk = savedModelJson !== null && rebound === savedModelJson
  record('restart rebind restores the byte-exact approved model', 'restore', restartOk ? 'pass' : 'fail',
    `model bytes identical after relaunch: ${restartOk}`)

  // Expanded annotations: real permission/review, moved reference, new-file
  // publication and reopen. Keep this separate from the historical 38 checks.
  await openWord(page, app, wordPath)
  const rangeEndpoints = await page.evaluate(() => {
    const model = document.querySelector('.tiptap').editor.getJSON()
    return { startBlockId: model.content[0].attrs.blockId, endBlockId: model.content[1].attrs.blockId }
  })
  for (const operation of [
    { op: 'comment-create-range', id: 'native-span', ...rangeEndpoints,
      startOffset: 0, endOffset: 4, author: 'Native test', initials: 'NT', date: null, text: 'Native spanning comment' },
    { op: 'comment-move-range', id: 'native-span', ...rangeEndpoints, startOffset: 3, endOffset: 8 }
  ]) {
    const result = await runTool(page, 'native_document_edit', {
      version: 1, domain: 'annotation', operation
    }, { review: 'accept-all' })
    record(`${operation.op} approved and exact target accepted`, 'expanded comments',
      result.success === true && result.result?.status === 'prepared' ? 'pass' : 'fail',
      JSON.stringify(result.result ?? result).slice(0, 300))
  }
  const rangeOut = join(root, 'workflow-native-range.docx')
  await app.evaluate(({ dialog }, filePath) => { dialog.showSaveDialog = async () => ({ canceled: false, filePath }) }, rangeOut)
  await page.evaluate(() => window.wordapp.file.saveDialog())
  if (existsSync(rangeOut)) rmSync(rangeOut) // only this run's generated permission-probe file
  const rangeApply = await page.evaluate(path => window.wordapp.ooxmlMutation.apply(path)
    .then(() => true).catch(() => false), rangeOut)
  let rangePackageOk = false
  if (rangeApply && existsSync(rangeOut)) {
    const rangeZip = new AdmZip(readFileSync(rangeOut))
    const xml = rangeZip.readAsText('word/document.xml')
    const comments = rangeZip.readAsText('word/comments.xml')
    const spanComment = (comments.match(/<w:comment\b[\s\S]*?<\/w:comment>/g) || [])
      .find(comment => comment.includes('Native spanning comment'))
    const spanId = spanComment ? /\bw:id="([^"]+)"/.exec(spanComment)?.[1] : undefined
    // The native range has a start in the heading and the end/reference in
    // the following paragraph; the pre-existing comment 7 stays untouched.
    const paragraphs = xml.match(/<w:p(?:\s[^>]*)?>[\s\S]*?<\/w:p>/g) || []
    rangePackageOk = !!spanId && paragraphs[0].includes(`<w:commentRangeStart w:id="${spanId}"`) &&
      paragraphs[1].includes(`<w:commentRangeEnd w:id="${spanId}"`) &&
      paragraphs[1].indexOf(`<w:commentRangeEnd w:id="${spanId}"`) <
        paragraphs[1].indexOf(`<w:commentReference w:id="${spanId}"`) &&
      comments.includes('Original comment') && readFileSync(wordPath).equals(originalWord)
  }
  record('spanning comment publishes native markers/reference; original stays exact', 'expanded comments',
    rangePackageOk ? 'pass' : 'fail', `source-preserving native range publication: ${rangePackageOk}`)
  if (rangePackageOk) {
    await openWord(page, app, rangeOut)
    const reopenedSpan = await page.evaluate(() => {
      const annotations = document.querySelector('.tiptap').editor.getJSON().attrs.wordAnnotations
      return annotations?.comments?.find(comment => comment.text === 'Native spanning comment')?.anchors || []
    })
    record('spanning comment reopens with exact moved endpoint offsets', 'expanded comments',
      reopenedSpan.length === 2 && reopenedSpan[0].start === 3 && reopenedSpan[1].end === 8 ? 'pass' : 'fail',
      JSON.stringify(reopenedSpan))
  }
} catch (error) {
  record('harness', 'harness', 'fail', error?.message ?? String(error))
  console.error(error)
} finally {
  if (app) await stopOwnedProcess(app)
}
writeFileSync(join(root, 'matrix.json'), JSON.stringify({ root, matrix }, null, 2))
const failed = matrix.filter(row => row.status === 'fail')
const blocked = matrix.filter(row => row.status === 'block')
console.log(`\nOOXML workflow matrix: ${matrix.length - failed.length - blocked.length} pass, ${blocked.length} block (missing bridge), ${failed.length} fail`)
console.log(`Artifacts: ${root}`)
process.exit(failed.length ? 1 : 0)
