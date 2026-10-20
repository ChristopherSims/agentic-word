// Real renderer/IPC release gate. All documents and application state are disposable.
import { _electron } from 'playwright-core'
import { mkdtempSync, readFileSync, writeFileSync, rmSync, mkdirSync, existsSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import assert from 'node:assert/strict'
import { spawnSync, spawn } from 'node:child_process'
import { createHash } from 'node:crypto'
import AdmZip from 'adm-zip'
import { closeTestElectronWithoutSaving } from './test-electron-close.mjs'

const root = mkdtempSync(join(tmpdir(), 'lexicon-editor-safety-'))
// Read the existing configuration only. Isolating HOME must not synthesize an author.
const gitIdentityOrigin = spawnSync('git', ['config', '--global', '--show-origin', '--get', 'user.name'], { encoding: 'utf8' })
const gitConfig = /^file:(.+?)\t/.exec(gitIdentityOrigin.stdout ?? '')?.[1]
if (gitIdentityOrigin.status !== 0 || !gitConfig) throw new Error('Existing global Git identity is required for the isolated history gate')
const inheritedGitEnvironment = { GIT_CONFIG_GLOBAL: process.env.GIT_CONFIG_GLOBAL ?? resolve(gitConfig) }
async function waitForIpc(page, predicate) {
  const expires = Date.now() + 30000
  while (Date.now() < expires) {
    if (await page.evaluate(predicate)) return
    await page.waitForTimeout(100)
  }
  throw new Error('Timed out waiting for the owned IPC/editor predicate')
}
const savePath = join(root, 'saved.html')
const unselectedPath = join(root, 'unselected.html')
writeFileSync(unselectedPath, 'private fixture')
let app
let testFailure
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
try {
  const binary = process.platform === 'win32' ? 'electron.exe'
    : process.platform === 'darwin' ? 'Electron.app/Contents/MacOS/Electron' : 'electron'
  const startupStarted = performance.now()
  app = await _electron.launch({
    executablePath: resolve('node_modules/electron/dist', binary),
    args: [resolve('out/main/index.js')],
    env: { ...process.env, ...inheritedGitEnvironment, LEXICON_USER_DATA_DIR: join(root, 'profile'), APPDATA: root, LOCALAPPDATA: root, HOME: root, XDG_CONFIG_HOME: root },
    timeout: 60000
  })
  const page = await app.firstWindow()
  page.on('pageerror', error => console.error('Owned renderer error:', error.message))
  page.on('console', message => { if (message.type() === 'error') console.error('Owned renderer console:', message.text()) })
  console.log(`PASS: first Electron window opened in ${Math.round(performance.now() - startupStarted)} ms`)
  assert.equal(await app.evaluate(({ app }) => app.getPath('userData')), join(root, 'profile'))
  await page.waitForFunction(() => document.querySelector('.tiptap')?.editor && window.wordapp?.file)
  await page.evaluate(() => localStorage.setItem('aw-autoBackupEnabled', 'true'))
  await page.reload()
  await page.waitForFunction(() => document.querySelector('.tiptap')?.editor && window.wordapp?.file)
  const toolBoundary = await page.evaluate(async () => ({
    unboundApproval: await window.wordapp.agent.confirmToolApproval(false, {}),
    unscoped: await window.wordapp.agent.executeTool('scratchpad_read', {}),
    scoped: await window.wordapp.agent.executeTool('scratchpad_read', {}, {
      documentId: localStorage.getItem('lexicon-active-document-id') || 'default',
      documentContent: document.querySelector('.tiptap').editor.getHTML(), protectedDocument: true
    }),
    multi: await window.wordapp.agent.multiRun('default', 'Write', ['Writer'])
  }))
  assert.equal(toolBoundary.unscoped.success, false)
  assert.equal(toolBoundary.unboundApproval.success, false)
  assert.match(toolBoundary.unscoped.error, /document context is required/)
  assert.equal(typeof toolBoundary.scoped.content, 'string')
  assert.equal(toolBoundary.multi.success, false)
  console.log('PASS: actual agent IPC requires explicit document snapshots for direct and multi-agent calls')
  const integratedBoundaries = await page.evaluate(async () => {
    const documentId = localStorage.getItem('lexicon-active-document-id') || 'default'
    const session = await window.wordapp.agent.sessionGetOrCreate(documentId, 'Safety fixture')
    const wrongSession = await window.wordapp.agent.sessionMessages('foreign-document:Safety fixture')
    const context = await window.wordapp.backendTools.context()
    const attach = JSON.parse(await window.wordapp.liveMcp.message(JSON.stringify({
      jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'live_document_attach', arguments: { documentId } }
    })))
    const invalidEdit = await window.wordapp.backendTools.edit({ baseModelHash: '0'.repeat(64), ops: [] })
    const diagnosis = await window.wordapp.recovery.diagnose()
    await window.wordapp.agent.sessionDelete(session.id)
    return { session, wrongSession, context, attach, invalidEdit, diagnosis }
  })
  assert.equal(typeof integratedBoundaries.session.id, 'string')
  assert.equal(integratedBoundaries.wrongSession.success, false)
  assert.match(integratedBoundaries.wrongSession.error, /scope mismatch/)
  assert.equal(integratedBoundaries.context.success !== false, true, JSON.stringify(integratedBoundaries.context))
  assert.match(integratedBoundaries.context.baseModelHash, /^[0-9a-f]{64}$/)
  assert.equal(integratedBoundaries.attach.result.canonical, true)
  assert.equal(integratedBoundaries.attach.result.model.type, 'doc')
  assert.notEqual(integratedBoundaries.invalidEdit.status, 'applied')
  assert.equal(Array.isArray(integratedBoundaries.diagnosis.checkpoints), true)
  console.log('PASS: integrated live canonical reads, bounded planning, scoped sessions and recovery diagnosis use real IPC')
  await page.evaluate(() => {
    window.__ownedApproval = null
    window.__approvalUnsubscribe = window.wordapp.on('agent:tool-approval-request', (request) => { window.__ownedApproval = request })
    window.__approvalResult = window.wordapp.agent.executeTool('document_insert', { content: 'Denied fixture', position: 'cursor' }, {
      documentId: localStorage.getItem('lexicon-active-document-id') || 'default',
      documentContent: document.querySelector('.tiptap').editor.getHTML(), currentBranch: 'main', protectedDocument: true
    })
  })
  await page.waitForFunction(() => !!window.__ownedApproval?.approvalId)
  const approvalBoundary = await page.evaluate(async () => {
    const request = window.__ownedApproval
    const wrong = await window.wordapp.agent.confirmToolApproval(true, { ...request, approvalId: 'wrong-approval' })
    const denied = await window.wordapp.agent.confirmToolApproval(false, request)
    const result = await window.__approvalResult
    const replay = await window.wordapp.agent.confirmToolApproval(true, request)
    window.__approvalUnsubscribe()
    return { wrong, denied, replay, result }
  })
  assert.equal(approvalBoundary.wrong, false)
  assert.equal(approvalBoundary.denied, true)
  assert.equal(approvalBoundary.replay, false)
  assert.match(approvalBoundary.result.error, /rejected/)
  console.log('PASS: real approval IPC rejects wrong identities and replay while denying only its exact pending tool')
  const completionBoundary = await page.evaluate(async () => {
    const context = { documentId: 'completion-fixture', documentContent: '<p>Fixture</p>', requestId: 'completion-fixture-request' }
    return {
      unscoped: await window.wordapp.ai.translate('Fixture', 'French'),
      option: await window.wordapp.ai.adjustTone('Fixture', 'invalid-tone', context),
      snapshot: await window.wordapp.agent.summarize('<p>Different</p>', 'executive', 200, context),
      unknown: await window.wordapp.agent.cancelCompletion('absent-completion-request'),
      chat: await window.wordapp.agent.chatStream([], {}),
      chatIdentity: await window.wordapp.agent.chatStream([], { documentId: 'chat-fixture', documentContent: '' })
    }
  })
  assert.match(completionBoundary.unscoped.error, /context is required/)
  assert.match(completionBoundary.option.error, /Invalid completion option/)
  assert.match(completionBoundary.snapshot.error, /snapshot does not match/)
  assert.equal(completionBoundary.unknown, false)
  assert.match(completionBoundary.chat.error, /documentId|context/)
  assert.match(completionBoundary.chatIdentity.error, /Chat request identity is required/)
  console.log('PASS: actual completion IPC requires scoped identity, validates options and snapshots, and refuses absent cancellation')
  const denied = await page.evaluate(async (path) => ({
    read: await window.wordapp.file.importDocx(path),
    write: await window.wordapp.file.saveFile(path, 'unauthorized replacement')
  }), unselectedPath)
  assert.equal(denied.read.success, false)
  assert.equal(denied.write.success, false)
  assert.equal(readFileSync(unselectedPath, 'utf8'), 'private fixture')
  console.log('PASS: actual IPC denies unselected file reads and writes')
  await app.evaluate(({ dialog }, filePath) => {
    dialog.showSaveDialog = async () => ({ canceled: false, filePath })
  }, savePath)
  await page.evaluate(() => {
    const editor = document.querySelector('.tiptap').editor
    editor.commands.setContent('<p>alpha strong</p>')
    editor.commands.setTextSelection({ from: 7, to: 13 })
    editor.commands.setBold()
    window.dispatchEvent(new Event('lexicon:save-document'))
  })
  await page.waitForFunction(() => document.body.textContent.includes('Saved locally'))
  assert.match(readFileSync(savePath, 'utf8'), /<strong>strong<\/strong>/)
  const initialSidecar = JSON.parse(readFileSync(`${savePath}.lexicon.json`, 'utf8'))
  assert.equal(initialSidecar.format, 'lexicon-document-sidecar')
  assert.equal(initialSidecar.version, 2)
  assert.equal(initialSidecar.model.type, 'doc')
  assert.match(JSON.stringify(initialSidecar.model), /"type":"bold"/)
  const reopened = await page.evaluate((path) => window.wordapp.file.importDocx(path), savePath)
  assert.equal(reopened.documentId, initialSidecar.documentId)
  assert.match(reopened.content, /<strong>strong<\/strong>/)
  console.log('PASS: immediate formatting save preserves marks through actual IPC')
  console.log('PASS: structured sidecar saves and reopens through actual IPC')
  const wordPath = join(root, 'original-word.docx')
  const wordCopy = join(root, 'preserved-word.docx')
  const wordZip = new AdmZip()
  const wordBody = '<w:p><w:pPr><w:spacing w:after="240"/></w:pPr><w:r><w:rPr><w:b/></w:rPr><w:t>Before</w:t></w:r></w:p><w:p><w:commentRangeStart w:id="4"/><w:r><w:t>Commented</w:t></w:r><w:commentRangeEnd w:id="4"/></w:p>'
  wordZip.addFile('[Content_Types].xml', Buffer.from('<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/></Types>'))
  wordZip.addFile('word/document.xml', Buffer.from(`<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:body>${wordBody}<w:sectPr/></w:body></w:document>`))
  wordZip.addFile('word/comments.xml', Buffer.from('<w:comments xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"/>'))
  wordZip.addFile('word/header1.xml', Buffer.from('unchanged header fixture'))
  const originalWord = wordZip.toBuffer()
  writeFileSync(wordPath, originalWord)
  await app.evaluate(({ dialog }, paths) => {
    dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [paths.wordPath] })
    dialog.showSaveDialog = async () => ({ canceled: false, filePath: paths.wordCopy })
  }, { wordPath, wordCopy })
  const wordResult = await page.evaluate(async ({ wordPath, wordCopy }) => {
    const editor = document.querySelector('.tiptap').editor
    const previous = editor.getJSON()
    await window.wordapp.file.openDialog()
    const opened = await window.wordapp.file.importDocx(wordPath)
    editor.commands.command(({ tr }) => {
      const root = editor.schema.nodeFromJSON(opened.model)
      tr.replaceWith(0, tr.doc.content.size, root.content)
      for (const [key, value] of Object.entries(root.attrs)) tr.setDocAttribute(key, value)
      return true
    })
    editor.commands.insertContentAt(1, 'Edited ')
    await window.wordapp.file.saveDialog()
    const result = await window.wordapp.file.saveFile(wordCopy, editor.getHTML(), {
      documentId: opened.documentId, sourceFilePath: wordPath, model: editor.getJSON()
    })
    editor.commands.command(({ tr }) => {
      const root = editor.schema.nodeFromJSON(previous)
      tr.replaceWith(0, tr.doc.content.size, root.content)
      for (const [key, value] of Object.entries(root.attrs)) tr.setDocAttribute(key, value)
      return true
    })
    return result
  }, { wordPath, wordCopy })
  assert.equal(wordResult.success, true, JSON.stringify(wordResult))
  const outputZip = new AdmZip(readFileSync(wordCopy))
  assert.match(outputZip.readAsText('word/document.xml'), /Edited Before/)
  assert.match(outputZip.readAsText('word/document.xml'), /<w:rPr><w:b\/><\/w:rPr>/)
  assert.match(outputZip.readAsText('word/document.xml'), /w:commentRangeStart w:id="4"/)
  assert.equal(outputZip.readAsText('word/header1.xml'), 'unchanged header fixture')
  assert.deepEqual(readFileSync(wordPath), originalWord)
  const nativeWordCopy = join(root, 'native-ooxml-word.docx')
  await app.evaluate(({ dialog }, path) => { dialog.showSaveDialog = async () => ({ canceled: false, filePath: path }) }, nativeWordCopy)
  const nativeWord = await page.evaluate(async ({ wordPath, nativeWordCopy }) => {
    const editor = document.querySelector('.tiptap').editor
    const previous = editor.getJSON()
    const opened = await window.wordapp.file.importDocx(wordPath)
    editor.commands.command(({ tr }) => {
      const root = editor.schema.nodeFromJSON(opened.model)
      tr.replaceWith(0, tr.doc.content.size, root.content)
      for (const [key, value] of Object.entries(root.attrs)) tr.setDocAttribute(key, value)
      return true
    })
    editor.commands.setTextSelection({ from: 1, to: 3 })
    editor.commands.setItalic()
    editor.commands.insertContentAt(editor.state.doc.firstChild.nodeSize, [
      { type: 'pageBreak' },
      { type: 'paragraph', content: [{ type: 'text', text: 'Native inserted paragraph' }] }
    ])
    await window.wordapp.file.saveDialog()
    const result = await window.wordapp.file.saveFile(nativeWordCopy, editor.getHTML(), {
      documentId: opened.documentId, sourceFilePath: wordPath, model: editor.getJSON()
    })
    const reopened = result.success ? await window.wordapp.file.importDocx(nativeWordCopy) : null
    editor.commands.command(({ tr }) => {
      const root = editor.schema.nodeFromJSON(previous)
      tr.replaceWith(0, tr.doc.content.size, root.content)
      for (const [key, value] of Object.entries(root.attrs)) tr.setDocAttribute(key, value)
      return true
    })
    return { result, model: reopened?.model }
  }, { wordPath, nativeWordCopy })
  assert.equal(nativeWord.result.success, true, JSON.stringify(nativeWord.result))
  const nativeZip = new AdmZip(readFileSync(nativeWordCopy))
  assert.match(nativeZip.readAsText('word/document.xml'), /<w:br w:type="page"\/>/)
  assert.match(nativeZip.readAsText('word/document.xml'), /Native inserted paragraph/)
  assert.match(nativeZip.readAsText('word/document.xml'), /w:i w:val="1"/)
  assert.equal(nativeZip.readAsText('word/header1.xml'), 'unchanged header fixture')
  assert(nativeWord.model.content.some(node => node.type === 'pageBreak'))
  assert.deepEqual(readFileSync(wordPath), originalWord)
  console.log('PASS: real editor partial-run formatting, paragraph insertion and native page breaks export/reopen through guarded OOXML IPC')
  const runFormatPath = join(root, 'source-run-format.docx'), runFormatCopy = join(root, 'edited-run-format.docx')
  const runFormatZip = new AdmZip(originalWord)
  runFormatZip.updateFile('word/document.xml', Buffer.from('<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main" xmlns:x="urn:extension"><w:body><w:p><w:r><w:rPr>' +
    '<w:rFonts w:ascii="Old" w:hAnsi="Old" w:eastAsia="MS Mincho" w:cs="Arial" x:retain="fonts"/>' +
    '<w:color w:val="123456" x:retain="color"/><w:sz w:val="24" x:retain="size"/><w:lang w:val="ja-JP"/>' +
    '</w:rPr><w:t>ABCD</w:t></w:r></w:p><w:sectPr/></w:body></w:document>'))
  const originalRunFormat = runFormatZip.toBuffer()
  writeFileSync(runFormatPath, originalRunFormat)
  await app.evaluate(({ dialog }, { source, target }) => {
    dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [source] })
    dialog.showSaveDialog = async () => ({ canceled: false, filePath: target })
  }, { source: runFormatPath, target: runFormatCopy })
  const runFormatResult = await page.evaluate(async ({ source, target }) => {
    const editor = document.querySelector('.tiptap').editor, previous = editor.getJSON()
    await window.wordapp.file.openDialog()
    const opened = await window.wordapp.file.importDocx(source)
    editor.commands.command(({ tr }) => {
      const root = editor.schema.nodeFromJSON(opened.model)
      tr.replaceWith(0, tr.doc.content.size, root.content)
      for (const [key, value] of Object.entries(root.attrs)) tr.setDocAttribute(key, value)
      return true
    })
    editor.commands.setTextSelection({ from: 2, to: 4 })
    editor.chain().setFontFamily('New Family').setFontSize('16pt').setColor('#ff0000').run()
    await window.wordapp.file.saveDialog()
    const result = await window.wordapp.file.saveFile(target, editor.getHTML(), {
      documentId: opened.documentId, sourceFilePath: source, model: editor.getJSON()
    })
    const reopened = result.success ? await window.wordapp.file.importDocx(target) : null
    editor.commands.command(({ tr }) => {
      const root = editor.schema.nodeFromJSON(previous)
      tr.replaceWith(0, tr.doc.content.size, root.content)
      for (const [key, value] of Object.entries(root.attrs)) tr.setDocAttribute(key, value)
      return true
    })
    return { result, model: reopened?.model }
  }, { source: runFormatPath, target: runFormatCopy })
  assert.equal(runFormatResult.result.success, true, JSON.stringify(runFormatResult.result))
  const savedRunFormat = new AdmZip(readFileSync(runFormatCopy)), runFormatXml = savedRunFormat.readAsText('word/document.xml')
  for (const attr of ['w:eastAsia="MS Mincho"', 'w:cs="Arial"', 'x:retain="fonts"', 'x:retain="color"', 'x:retain="size"']) {
    assert.equal(runFormatXml.split(attr).length - 1, 3, `Run splitting must retain ${attr}`)
  }
  const changedRun = runFormatResult.model.content[0].content.find(node => node.text === 'BC')
  assert.deepEqual(Object.fromEntries(Object.entries(changedRun.marks.find(mark => mark.type === 'textStyle').attrs)
    .filter(([key]) => ['fontFamily', 'fontSize', 'color'].includes(key))), { color: '#ff0000', fontFamily: 'New Family', fontSize: '16pt' })
  assert.match(runFormatXml, /w:color[^>]*w:val="FF0000"/)
  assert.equal(savedRunFormat.readAsText('word/header1.xml'), 'unchanged header fixture')
  assert.deepEqual(readFileSync(runFormatPath), originalRunFormat)
  console.log('PASS: real editor partial-run font/color/size changes retain extension attributes and script fonts through guarded save/reopen')
  const tablePath = join(root, 'source-table.docx'), tableCopy = join(root, 'edited-table.docx')
  const tableZip = new AdmZip(originalWord)
  tableZip.addFile('word/document.xml', Buffer.from('<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:body>' +
    '<w:tbl><w:tblPr><w:tblStyle w:val="OriginalTable"/></w:tblPr><w:tblGrid><w:gridCol w:w="2160"/></w:tblGrid><w:tr><w:tc>' +
    '<w:tcPr><w:shd w:fill="EEEEEE"/></w:tcPr><w:p><w:r><w:rPr><w:b/></w:rPr><w:t>Cell</w:t></w:r></w:p></w:tc></w:tr></w:tbl><w:sectPr/></w:body></w:document>'))
  const originalTable = tableZip.toBuffer()
  writeFileSync(tablePath, originalTable)
  await app.evaluate(({ dialog }, paths) => {
    dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [paths.tablePath] })
    dialog.showSaveDialog = async () => ({ canceled: false, filePath: paths.tableCopy })
  }, { tablePath, tableCopy })
  const tableResult = await page.evaluate(async ({ tablePath, tableCopy }) => {
    const editor = document.querySelector('.tiptap').editor
    const previous = editor.getJSON()
    await window.wordapp.file.openDialog()
    const opened = await window.wordapp.file.importDocx(tablePath)
    editor.commands.command(({ tr }) => {
      const root = editor.schema.nodeFromJSON(opened.model)
      tr.replaceWith(0, tr.doc.content.size, root.content)
      for (const [key, value] of Object.entries(root.attrs)) tr.setDocAttribute(key, value)
      return true
    })
    editor.commands.setTextSelection({ from: 4, to: 8 })
    editor.commands.setItalic()
    editor.commands.insertContentAt(4, 'Edited ')
    await window.wordapp.file.saveDialog()
    const result = await window.wordapp.file.saveFile(tableCopy, editor.getHTML(), {
      documentId: opened.documentId, sourceFilePath: tablePath, model: editor.getJSON()
    })
    const reopened = result.success ? await window.wordapp.file.importDocx(tableCopy) : null
    editor.commands.command(({ tr }) => {
      const root = editor.schema.nodeFromJSON(previous)
      tr.replaceWith(0, tr.doc.content.size, root.content)
      for (const [key, value] of Object.entries(root.attrs)) tr.setDocAttribute(key, value)
      return true
    })
    return { result, model: reopened?.model }
  }, { tablePath, tableCopy })
  assert.equal(tableResult.result.success, true, JSON.stringify(tableResult.result))
  assert.equal(tableResult.model.content[0].type, 'table')
  const savedTable = new AdmZip(readFileSync(tableCopy))
  assert.match(savedTable.readAsText('word/document.xml'), /Edited /)
  assert.match(savedTable.readAsText('word/document.xml'), /w:i w:val="1"/)
  assert.match(savedTable.readAsText('word/document.xml'), /<w:tcPr><w:shd w:fill="EEEEEE"\/><\/w:tcPr>/)
  assert.equal(savedTable.readAsText('word/header1.xml'), 'unchanged header fixture')
  assert.deepEqual(readFileSync(tablePath), originalTable)
  console.log('PASS: real editor native table cell text/mark edits save and reopen without replacing table/cell properties or original bytes')
  const beforePreview = await page.evaluate(() => {
    const editor = document.querySelector('.tiptap').editor
    const previous = editor.getJSON()
    editor.commands.setContent({ type: 'doc', content: [
      { type: 'paragraph', content: [{ type: 'text', text: 'Preview first page' }] },
      { type: 'pageBreak' },
      { type: 'paragraph', content: [{ type: 'text', text: 'Preview second page' }] }
    ] })
    editor.commands.command(({ tr }) => {
      for (const [key, value] of Object.entries(editor.schema.topNodeType.defaultAttrs)) tr.setDocAttribute(key, value)
      return true
    })
    return previous
  })
  await page.getByRole('button', { name: 'Print Preview', exact: true }).click()
  await page.waitForSelector('#lexicon-print-pages .lexicon-page-flow')
  const firstPreview = await page.evaluate(() => {
    const flow = document.querySelector('#lexicon-print-pages .lexicon-page-flow')
    const viewport = flow.parentElement.parentElement.getBoundingClientRect()
    return Array.from(flow.querySelectorAll('p')).filter(node => {
      const rect = node.getBoundingClientRect()
      return rect.right > viewport.left && rect.left < viewport.right
    }).map(node => node.textContent)
  })
  assert.deepEqual(firstPreview, ['Preview first page'])
  await page.locator('#lexicon-print-preview').getByRole('button', { name: 'Next page', exact: true }).click()
  await page.waitForFunction(() => document.querySelector('#lexicon-print-pages .lexicon-page-flow')?.style.left.startsWith('-'))
  const secondPreview = await page.evaluate(() => {
    const flow = document.querySelector('#lexicon-print-pages .lexicon-page-flow')
    const viewport = flow.parentElement.parentElement.getBoundingClientRect()
    return Array.from(flow.querySelectorAll('p')).filter(node => {
      const rect = node.getBoundingClientRect()
      return rect.right > viewport.left && rect.left < viewport.right
    }).map(node => node.textContent)
  })
  assert.deepEqual(secondPreview, ['Preview second page'])
  const measuredPdfPath = join(root, 'measured-pages.pdf')
  await app.evaluate(({ dialog }, path) => { dialog.showSaveDialog = async () => ({ canceled: false, filePath: path }) }, measuredPdfPath)
  await page.getByRole('button', { name: 'Export PDF', exact: true }).click()
  const pdfDeadline = Date.now() + 30000
  while (!existsSync(measuredPdfPath) && Date.now() < pdfDeadline) await page.waitForTimeout(100)
  assert.equal(existsSync(measuredPdfPath), true, await page.locator('#lexicon-print-preview').innerText())
  assert.equal(readFileSync(measuredPdfPath).subarray(0, 5).toString(), '%PDF-')
  const extractedPdf = spawnSync('pdftotext', ['-layout', measuredPdfPath, '-'], { encoding: 'utf8' })
  assert.equal(extractedPdf.status, 0, extractedPdf.stderr || String(extractedPdf.error))
  const pdfPages = extractedPdf.stdout.split('\f').filter(text => text.trim())
  assert.equal(pdfPages.length, 2)
  assert.match(pdfPages[0], /Preview first page/)
  assert.doesNotMatch(pdfPages[0], /Preview second page/)
  assert.match(pdfPages[1], /Preview second page/)
  assert.doesNotMatch(extractedPdf.stdout, /Sessions|Accept All|Chat with AI/)
  console.log('PASS: actual Electron PDF export contains exactly the two measured document pages, not application UI')
  await page.getByRole('button', { name: 'Close (Esc)', exact: true }).click()
  await page.evaluate(previous => document.querySelector('.tiptap').editor.commands.setContent(previous), beforePreview)
  console.log('PASS: real browser-measured preview displays distinct content on both sides of an explicit page break')
  await page.evaluate(() => {
    const editor = document.querySelector('.tiptap').editor
    editor.commands.setContent('<p>Mixed portrait section</p><p>Mixed landscape section</p>')
    editor.commands.command(({ tr }) => {
      for (const [key, value] of Object.entries(editor.schema.topNodeType.defaultAttrs)) tr.setDocAttribute(key, value)
      const portrait = { version: 1, width: 12240, height: 15840, top: 1440, right: 1440, bottom: 1440, left: 1440, header: 720, footer: 720 }
      tr.setDocAttribute('wordSections', { version: 1, sections: [
        { version: 1, anchor: 0, layout: portrait },
        { version: 1, anchor: -1, layout: { ...portrait, width: 15840, height: 12240 } }
      ] })
      return true
    })
  })
  await page.getByRole('button', { name: 'Print Preview', exact: true }).click()
  await page.waitForSelector('#lexicon-print-pages .lexicon-page-flow')
  const mixedPdfPath = join(root, 'mixed-sections.pdf')
  await page.getByRole('button', { name: 'Section settings', exact: true }).click()
  await page.getByLabel('Page-number restart', { exact: true }).fill('14')
  await page.getByRole('combobox', { name: 'Page-number format', exact: true }).click()
  await page.getByRole('option', { name: 'i, ii, iii', exact: true }).click()
  await page.getByRole('button', { name: 'Apply section settings', exact: true }).click()
  // Closed preview unmounts its expensive layout. Reopening starts on page 1,
  // so explicitly select the landscape section instead of relying on stale UI.
  await page.getByRole('button', { name: 'Next page', exact: true }).click()
  await page.getByRole('button', { name: 'Section settings', exact: true }).click()
  await page.getByLabel('Width (twips)', { exact: true }).fill('16200')
  await page.getByLabel('Page-number restart', { exact: true }).fill('28')
  await page.getByRole('combobox', { name: 'Page-number format', exact: true }).click()
  await page.getByRole('option', { name: 'a, b, c', exact: true }).click()
  await page.getByRole('button', { name: 'Apply section settings', exact: true }).click()
  await page.waitForFunction(() => document.querySelector('.tiptap').editor.getJSON().attrs.wordSections.sections[1].layout.width === 16200)
  await page.getByRole('button', { name: 'Export PDF', exact: true }).waitFor({ state: 'visible' })
  await app.evaluate(({ dialog }, path) => { dialog.showSaveDialog = async () => ({ canceled: false, filePath: path }) }, mixedPdfPath)
  await page.getByRole('button', { name: 'Export PDF', exact: true }).click()
  const mixedDeadline = Date.now() + 30000
  while (!existsSync(mixedPdfPath) && Date.now() < mixedDeadline) await page.waitForTimeout(100)
  assert.equal(existsSync(mixedPdfPath), true, await page.locator('#lexicon-print-preview').innerText())
  const mixedText = spawnSync('pdftotext', ['-layout', mixedPdfPath, '-'], { encoding: 'utf8' })
  assert.equal(mixedText.status, 0, mixedText.stderr)
  const mixedPages = mixedText.stdout.split('\f').filter(text => text.trim())
  assert.equal(mixedPages.length, 2)
  assert.match(mixedPages[0], /Mixed portrait section/)
  assert.match(mixedPages[1], /Mixed landscape section/)
  assert.match(mixedPages[0], /xiv/, 'First section footer must use its Roman counter, not physical page 1')
  assert.match(mixedPages[1], /bb/, 'Second section restart must use Word repeated-letter numbering, not physical page 2 or Excel ab')
  const mixedInfo = spawnSync('pdfinfo', ['-f', '1', '-l', '2', mixedPdfPath], { encoding: 'utf8' })
  assert.equal(mixedInfo.status, 0, mixedInfo.stderr)
  assert.match(mixedInfo.stdout, /Page\s+1 size:\s+612 x 792 pts/)
  assert.match(mixedInfo.stdout, /Page\s+2 size:\s+810 x 612 pts/)
  await page.evaluate(() => {
    const editor = document.querySelector('.tiptap').editor
    const catalog = structuredClone(editor.getJSON().attrs.wordSections)
    catalog.sections[1].breakType = 'oddPage'
    catalog.sections[1].columns = { count: 2, space: 720, separator: true }
    editor.commands.command(({ tr }) => { tr.setDocAttribute('wordSections', catalog); return true })
  })
  await page.waitForFunction(() => {
    const preview = document.querySelector('#lexicon-print-preview')
    return preview?.textContent.includes('2 / 3') && !preview.querySelector('.lexicon-page-content')
  })
  assert.equal(await page.getByRole('button', { name: 'Export PDF', exact: true }).isEnabled(), true,
    'Informational blank-page warnings must not block verified printing')
  const parityPdfPath = join(root, 'parity-columns.pdf')
  await app.evaluate(({ dialog }, path) => { dialog.showSaveDialog = async () => ({ canceled: false, filePath: path }) }, parityPdfPath)
  await page.getByRole('button', { name: 'Export PDF', exact: true }).click()
  const parityDeadline = Date.now() + 30000
  while (!existsSync(parityPdfPath) && Date.now() < parityDeadline) await page.waitForTimeout(100)
  assert.equal(existsSync(parityPdfPath), true, await page.locator('#lexicon-print-preview').innerText())
  const parityText = spawnSync('pdftotext', ['-layout', parityPdfPath, '-'], { encoding: 'utf8' })
  assert.equal(parityText.status, 0, parityText.stderr)
  const parityPages = parityText.stdout.split('\f')
  assert.match(parityPages[0], /Mixed portrait section/)
  assert.equal(parityPages[1].trim(), '')
  assert.match(parityPages[2], /Mixed landscape section/)
  await page.getByRole('button', { name: 'Next page', exact: true }).click()
  await page.waitForFunction(() => document.querySelector('.lexicon-page-content [style]')?.getAttribute('style')?.includes('column'))
  console.log('PASS: live odd-page blank and multi-column preview export a token-verified PDF without default-story substitution or informational-warning refusal')
  await page.getByRole('button', { name: 'Close (Esc)', exact: true }).click()
  await page.evaluate(previous => {
    const editor = document.querySelector('.tiptap').editor
    editor.commands.command(({ tr }) => {
      const root = editor.schema.nodeFromJSON(previous)
      tr.replaceWith(0, tr.doc.content.size, root.content)
      for (const [key, value] of Object.entries(root.attrs)) tr.setDocAttribute(key, value)
      return true
    })
  }, beforePreview)
  console.log('PASS: section settings and native mixed-section PDF preserve ordered pages with verified portrait and edited landscape sizes')
  const nativeCommentPath = join(root, 'native-comment.docx'), nativeCommentCopy = join(root, 'edited-native-comment.docx')
  const commentZip = new AdmZip(originalWord)
  const commentBody = '<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:body><w:p><w:commentRangeStart w:id="7"/><w:r><w:t>Commented text</w:t></w:r><w:commentRangeEnd w:id="7"/><w:r><w:commentReference w:id="7"/></w:r></w:p><w:sectPr><w:pgSz w:w="12240" w:h="15840"/><w:pgMar w:top="1440" w:right="1440" w:bottom="1440" w:left="1440"/></w:sectPr></w:body></w:document>'
  commentZip.addFile('word/document.xml', Buffer.from(commentBody))
  commentZip.addFile('word/comments.xml', Buffer.from('<w:comments xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:comment w:id="7" w:author="Owned author" w:initials="O"><w:p><w:r><w:t>Original native comment</w:t></w:r></w:p></w:comment></w:comments>'))
  commentZip.addFile('word/_rels/document.xml.rels', Buffer.from('<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="owned-comment" Target="comments.xml" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/comments"/></Relationships>'))
  commentZip.addFile('[Content_Types].xml', Buffer.from(commentZip.readAsText('[Content_Types].xml').replace('</Types>', '<Override PartName="/word/comments.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.comments+xml"/></Types>')))
  const originalNativeComment = commentZip.toBuffer()
  writeFileSync(nativeCommentPath, originalNativeComment)
  await app.evaluate(({ dialog }, paths) => {
    dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [paths.source] })
    dialog.showSaveDialog = async () => ({ canceled: false, filePath: paths.target })
  }, { source: nativeCommentPath, target: nativeCommentCopy })
  const commentOwner = await page.evaluate(async path => {
    const editor = document.querySelector('.tiptap').editor, previous = editor.getJSON()
    await window.wordapp.file.openDialog()
    const opened = await window.wordapp.file.importDocx(path)
    editor.commands.command(({ tr }) => {
      const root = editor.schema.nodeFromJSON(opened.model)
      tr.replaceWith(0, tr.doc.content.size, root.content)
      for (const [key, value] of Object.entries(root.attrs)) tr.setDocAttribute(key, value)
      return true
    })
    return { previous, documentId: opened.documentId }
  }, nativeCommentPath)
  await page.getByRole('button', { name: 'Print Preview', exact: true }).click()
  await page.getByRole('button', { name: 'Native Word annotations', exact: true }).click()
  await page.getByLabel('Native comment 1', { exact: true }).fill('Edited native comment')
  await page.getByRole('button', { name: 'Apply comment text', exact: true }).click()
  await page.getByRole('button', { name: 'Close (Esc)', exact: true }).click()
  const nativeCommentSave = await page.evaluate(async ({ source, target, owner }) => {
    const editor = document.querySelector('.tiptap').editor
    await window.wordapp.file.saveDialog()
    const saved = await window.wordapp.file.saveFile(target, editor.getHTML(), {
      documentId: owner, sourceFilePath: source, model: editor.getJSON()
    })
    return { saved, reopened: saved.success ? await window.wordapp.file.importDocx(target) : null }
  }, { source: nativeCommentPath, target: nativeCommentCopy, owner: commentOwner.documentId })
  assert.equal(nativeCommentSave.saved.success, true, JSON.stringify(nativeCommentSave.saved))
  assert.equal(nativeCommentSave.reopened.model.attrs.wordAnnotations.comments[0].text, 'Edited native comment')
  const editedComment = new AdmZip(readFileSync(nativeCommentCopy))
  assert.equal(editedComment.readAsText('word/document.xml'), commentBody)
  assert.match(editedComment.readAsText('word/comments.xml'), /Edited native comment/)
  assert.deepEqual(readFileSync(nativeCommentPath), originalNativeComment)
  await page.evaluate(previous => {
    const editor = document.querySelector('.tiptap').editor
    editor.commands.command(({ tr }) => {
      const root = editor.schema.nodeFromJSON(previous)
      tr.replaceWith(0, tr.doc.content.size, root.content)
      for (const [key, value] of Object.entries(root.attrs)) tr.setDocAttribute(key, value)
      return true
    })
  }, commentOwner.previous)
  console.log('PASS: native comment dialog edits only comment text through guarded save/reopen while preserving body ranges and original bytes')
  const inlineImagePath = join(root, 'native-inline-image.docx'), inlineImageCopy = join(root, 'edited-native-inline-image.docx')
  const imageZip = new AdmZip(originalWord)
  const imageBytes = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=', 'base64')
  imageZip.addFile('word/media/owned.png', imageBytes)
  imageZip.addFile('word/_rels/document.xml.rels', Buffer.from('<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="owned-image" Target="media/owned.png" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/image"/></Relationships>'))
  imageZip.addFile('word/document.xml', Buffer.from('<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships" xmlns:wp="http://schemas.openxmlformats.org/drawingml/2006/wordprocessingDrawing" xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main" xmlns:pic="http://schemas.openxmlformats.org/drawingml/2006/picture"><w:body><w:p><w:r><w:drawing><wp:inline><wp:extent cx="952500" cy="476250"/><wp:docPr id="1" name="Owned image" descr="Original alt"/><a:graphic><a:graphicData uri="http://schemas.openxmlformats.org/drawingml/2006/picture"><pic:pic><pic:blipFill><a:blip r:embed="owned-image"/></pic:blipFill><pic:spPr><a:xfrm><a:ext cx="952500" cy="476250"/></a:xfrm></pic:spPr></pic:pic></a:graphicData></a:graphic></wp:inline></w:drawing></w:r></w:p><w:sectPr><w:pgSz w:w="12240" w:h="15840"/><w:pgMar w:top="1440" w:right="1440" w:bottom="1440" w:left="1440"/></w:sectPr></w:body></w:document>'))
  if (!/Extension="png"/.test(imageZip.readAsText('[Content_Types].xml'))) imageZip.addFile('[Content_Types].xml',
    Buffer.from(imageZip.readAsText('[Content_Types].xml').replace('</Types>', '<Default Extension="png" ContentType="image/png"/></Types>')))
  const originalInlineImage = imageZip.toBuffer()
  writeFileSync(inlineImagePath, originalInlineImage)
  await app.evaluate(({ dialog }, paths) => {
    dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [paths.source] })
    dialog.showSaveDialog = async () => ({ canceled: false, filePath: paths.target })
  }, { source: inlineImagePath, target: inlineImageCopy })
  const imageResult = await page.evaluate(async ({ source, target }) => {
    const editor = document.querySelector('.tiptap').editor, previous = editor.getJSON()
    await window.wordapp.file.openDialog()
    const opened = await window.wordapp.file.importDocx(source)
    editor.commands.command(({ tr }) => {
      const root = editor.schema.nodeFromJSON(opened.model)
      tr.replaceWith(0, tr.doc.content.size, root.content)
      for (const [key, value] of Object.entries(root.attrs)) tr.setDocAttribute(key, value)
      return true
    })
    const importedDimensions = editor.getJSON().content[0].attrs
    editor.commands.setNodeSelection(0)
    editor.commands.updateAttributes('image', { width: 200, height: 100, alt: 'Edited alt' })
    await window.wordapp.file.saveDialog()
    const saved = await window.wordapp.file.saveFile(target, editor.getHTML(), { documentId: opened.documentId, sourceFilePath: source, model: editor.getJSON() })
    const reopened = saved.success ? await window.wordapp.file.importDocx(target) : null
    editor.commands.command(({ tr }) => {
      const root = editor.schema.nodeFromJSON(previous)
      tr.replaceWith(0, tr.doc.content.size, root.content)
      for (const [key, value] of Object.entries(root.attrs)) tr.setDocAttribute(key, value)
      return true
    })
    return { importedDimensions, saved, reopened }
  }, { source: inlineImagePath, target: inlineImageCopy })
  assert.equal(imageResult.importedDimensions.width, 100)
  assert.equal(imageResult.importedDimensions.height, 50)
  assert.equal(imageResult.saved.success, true, JSON.stringify(imageResult.saved))
  assert.equal(imageResult.reopened.model.content[0].attrs.width, 200)
  assert.equal(imageResult.reopened.model.content[0].attrs.height, 100)
  assert.equal(imageResult.reopened.model.content[0].attrs.alt, 'Edited alt')
  assert.deepEqual(new AdmZip(readFileSync(inlineImageCopy)).readFile('word/media/owned.png'), imageBytes)
  assert.deepEqual(readFileSync(inlineImagePath), originalInlineImage)
  console.log('PASS: real editor retains imported image dimensions and publishes alt/resize edits without changing verified media or original bytes')
  const mixedDrawingSource = join(root, 'native-mixed-drawings.docx')
  const mixedDrawingCopy = join(root, 'edited-mixed-drawings.docx')
  const mixedDrawingSecond = join(root, 'edited-mixed-drawings-second.docx')
  const mixedDrawingZip = new AdmZip(originalInlineImage)
  mixedDrawingZip.addFile('word/document.xml', Buffer.from(mixedDrawingZip.readAsText('word/document.xml')
    .replace('<w:p><w:r><w:drawing>', '<w:p><w:r><w:t>Before </w:t></w:r><w:r><w:drawing>')
    .replace('</w:drawing></w:r></w:p>', '</w:drawing></w:r><w:r><w:t> After</w:t></w:r></w:p>')))
  const mixedDrawingOriginal = mixedDrawingZip.toBuffer()
  writeFileSync(mixedDrawingSource, mixedDrawingOriginal)
  await app.evaluate(({ dialog }, paths) => {
    dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [paths.source] })
    const targets = [paths.first, paths.second]
    dialog.showSaveDialog = async () => ({ canceled: false, filePath: targets.shift() })
  }, { source: mixedDrawingSource, first: mixedDrawingCopy, second: mixedDrawingSecond })
  const mixedDrawingResult = await page.evaluate(async ({ source, first, second }) => {
    const editor = document.querySelector('.tiptap').editor, previous = editor.getJSON()
    await window.wordapp.file.openDialog()
    const install = model => editor.commands.command(({ tr }) => {
      const root = editor.schema.nodeFromJSON(model)
      tr.replaceWith(0, tr.doc.content.size, root.content)
      for (const [key, value] of Object.entries(root.attrs)) tr.setDocAttribute(key, value)
      return true
    })
    const opened = await window.wordapp.file.importDocx(source)
    const model = structuredClone(opened.model)
    const paragraph = model.content.find(block => block.content?.some(node => node.type === 'inlineImage'))
    if (!paragraph) throw new Error('Expected a source-bound mixed inline drawing paragraph')
    const original = paragraph.content.find(node => node.type === 'inlineImage')
    paragraph.content.push({ type: 'inlineImage', attrs: {
      runOrdinal: paragraph.content.length, src: original.attrs.src,
      width: original.attrs.width, height: original.attrs.height, alt: 'Inserted inline drawing'
    } })
    install(model)
    const firstModel = editor.getJSON()
    await window.wordapp.file.saveDialog()
    const saved = await window.wordapp.file.saveFile(first, editor.getHTML(), {
      documentId: opened.documentId, sourceFilePath: source, model: firstModel
    })
    if (!saved.success) return { saved }
    const reopened = await window.wordapp.file.importDocx(first)
    const next = structuredClone(reopened.model)
    const nextParagraph = next.content.find(block => block.content?.some(node => node.type === 'inlineImage'))
    // Delete the original drawing and move the inserted drawing before the text.
    const inserted = nextParagraph.content.find(node => node.type === 'inlineImage' && node.attrs.alt === 'Inserted inline drawing')
    nextParagraph.content = [inserted, ...nextParagraph.content.filter(node => node.type !== 'inlineImage')]
    install(next)
    await window.wordapp.file.saveDialog()
    const secondSaved = await window.wordapp.file.saveFile(second, editor.getHTML(), {
      documentId: reopened.documentId, sourceFilePath: first, model: editor.getJSON()
    })
    const twice = secondSaved.success ? await window.wordapp.file.importDocx(second) : null
    install(previous)
    return { saved, secondSaved, firstModel, reopened: reopened.model, twice: twice?.model }
  }, { source: mixedDrawingSource, first: mixedDrawingCopy, second: mixedDrawingSecond })
  assert.equal(mixedDrawingResult.saved.success, true, JSON.stringify(mixedDrawingResult.saved))
  assert.equal(mixedDrawingResult.secondSaved.success, true, JSON.stringify(mixedDrawingResult.secondSaved))
  assert.deepEqual(mixedDrawingResult.reopened, mixedDrawingResult.firstModel, 'Inserted drawing must retain the exact accepted model on reopen')
  const firstDrawings = new AdmZip(readFileSync(mixedDrawingCopy)).readAsText('word/document.xml')
  const secondDrawings = new AdmZip(readFileSync(mixedDrawingSecond)).readAsText('word/document.xml')
  assert.equal((firstDrawings.match(/<wp:inline\b/g) ?? []).length, 2)
  assert.equal((secondDrawings.match(/<wp:inline\b/g) ?? []).length, 1)
  assert(secondDrawings.indexOf('<w:drawing>') < secondDrawings.indexOf('Before'), 'Inserted drawing must move ahead of text')
  assert.deepEqual(new AdmZip(readFileSync(mixedDrawingSecond)).readFile('word/media/owned.png'), imageBytes)
  assert.deepEqual(readFileSync(mixedDrawingSource), mixedDrawingOriginal)
  console.log('PASS: real editor inserts, reopens, deletes and reorders inline drawings with exact models and unchanged captured media/source')
  const mergedTablePath = join(root, 'native-merged-table.docx'), mergedTableCopy = join(root, 'edited-native-merged-table.docx')
  const mergedZip = new AdmZip(originalWord)
  const cell = (text, span = '') => `<w:tc><w:tcPr>${span}</w:tcPr><w:p><w:r><w:t>${text}</w:t></w:r></w:p></w:tc>`
  mergedZip.addFile('word/document.xml', Buffer.from('<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:body><w:tbl><w:tblPr><w:tblLayout w:type="fixed"/></w:tblPr><w:tblGrid><w:gridCol w:w="1440"/><w:gridCol w:w="1440"/></w:tblGrid><w:tr>' +
    cell('Merged before', '<w:gridSpan w:val="2"/>') + '</w:tr><w:tr>' + cell('Left') + cell('Right') +
    '</w:tr></w:tbl><w:sectPr/></w:body></w:document>'))
  const originalMergedTable = mergedZip.toBuffer()
  writeFileSync(mergedTablePath, originalMergedTable)
  await app.evaluate(({ dialog }, paths) => {
    dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [paths.source] })
    dialog.showSaveDialog = async () => ({ canceled: false, filePath: paths.target })
  }, { source: mergedTablePath, target: mergedTableCopy })
  const mergedResult = await page.evaluate(async ({ source, target }) => {
    const editor = document.querySelector('.tiptap').editor, previous = editor.getJSON()
    await window.wordapp.file.openDialog()
    const opened = await window.wordapp.file.importDocx(source)
    editor.commands.command(({ tr }) => {
      const root = editor.schema.nodeFromJSON(opened.model)
      tr.replaceWith(0, tr.doc.content.size, root.content)
      for (const [key, value] of Object.entries(root.attrs)) tr.setDocAttribute(key, value)
      return true
    })
    let firstTextPosition
    editor.state.doc.descendants((node, pos) => { if (firstTextPosition === undefined && node.type.name === 'paragraph') firstTextPosition = pos + 1 })
    editor.commands.insertContentAt(firstTextPosition, 'Edited ')
    editor.commands.command(({ tr }) => {
      let rowPosition, cellPosition
      tr.doc.descendants((node, pos) => {
        if (rowPosition === undefined && node.type.name === 'tableRow') rowPosition = pos
        if (cellPosition === undefined && node.type.name === 'tableCell') cellPosition = pos
      })
      const row = tr.doc.nodeAt(rowPosition), cell = tr.doc.nodeAt(cellPosition)
      tr.setNodeMarkup(rowPosition, undefined, { ...row.attrs,
        wordRowProperties: { version: 1, height: { twips: 480, rule: 'exact' }, cantSplit: true } })
      tr.setNodeMarkup(cellPosition, undefined, { ...cell.attrs,
        wordCellProperties: { version: 1, verticalAlign: 'center', shading: '#b4c6e7', noWrap: true } })
      return true
    })
    await window.wordapp.file.saveDialog()
    const saved = await window.wordapp.file.saveFile(target, editor.getHTML(), { documentId: opened.documentId, sourceFilePath: source, model: editor.getJSON() })
    const reopened = saved.success ? await window.wordapp.file.importDocx(target) : null
    editor.commands.command(({ tr }) => {
      const root = editor.schema.nodeFromJSON(previous)
      tr.replaceWith(0, tr.doc.content.size, root.content)
      for (const [key, value] of Object.entries(root.attrs)) tr.setDocAttribute(key, value)
      return true
    })
    return { saved, reopened }
  }, { source: mergedTablePath, target: mergedTableCopy })
  assert.equal(mergedResult.saved.success, true, JSON.stringify(mergedResult.saved))
  assert.equal(mergedResult.reopened.model.content[0].content[0].content[0].attrs.colspan, 2)
  assert.equal(mergedResult.reopened.model.content[0].content[0].content[0].content[0].content[0].text, 'Edited Merged before')
  assert.match(new AdmZip(readFileSync(mergedTableCopy)).readAsText('word/document.xml'), /w:gridSpan w:val="2"/)
  assert.deepEqual(mergedResult.reopened.model.content[0].content[0].attrs.wordRowProperties,
    { version: 1, height: { twips: 480, rule: 'exact' }, cantSplit: true })
  assert.deepEqual(mergedResult.reopened.model.content[0].content[0].content[0].attrs.wordCellProperties,
    { version: 1, verticalAlign: 'center', shading: '#b4c6e7', noWrap: true })
  assert.deepEqual(readFileSync(mergedTablePath), originalMergedTable)
  console.log('PASS: real editor merged-cell text edits save/reopen with the native span and original source intact')
  const notePath = join(root, 'native-footnote.docx'), noteCopy = join(root, 'edited-native-footnote.docx')
  const noteZip = new AdmZip(originalWord)
  noteZip.addFile('word/document.xml', Buffer.from('<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:body><w:p><w:r><w:t>Body with native note</w:t></w:r><w:r><w:footnoteReference w:id="1"/></w:r></w:p><w:sectPr/></w:body></w:document>'))
  noteZip.addFile('word/footnotes.xml', Buffer.from('<w:footnotes xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:footnote w:id="1"><w:p><w:r><w:footnoteRef/></w:r><w:r><w:t>Original note body</w:t></w:r></w:p></w:footnote></w:footnotes>'))
  noteZip.addFile('word/_rels/document.xml.rels', Buffer.from('<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="owned-note" Target="footnotes.xml" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/footnotes"/></Relationships>'))
  noteZip.addFile('[Content_Types].xml', Buffer.from(noteZip.readAsText('[Content_Types].xml').replace('</Types>', '<Override PartName="/word/footnotes.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.footnotes+xml"/></Types>')))
  const originalNativeNote = noteZip.toBuffer()
  writeFileSync(notePath, originalNativeNote)
  await app.evaluate(({ dialog }, paths) => {
    dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [paths.source] })
    dialog.showSaveDialog = async () => ({ canceled: false, filePath: paths.target })
  }, { source: notePath, target: noteCopy })
  const noteResult = await page.evaluate(async ({ source, target }) => {
    const editor = document.querySelector('.tiptap').editor, previous = editor.getJSON()
    await window.wordapp.file.openDialog()
    const opened = await window.wordapp.file.importDocx(source)
    editor.commands.command(({ tr }) => {
      const root = editor.schema.nodeFromJSON(opened.model)
      tr.replaceWith(0, tr.doc.content.size, root.content)
      for (const [key, value] of Object.entries(root.attrs)) tr.setDocAttribute(key, value)
      return true
    })
    let notePosition
    editor.state.doc.descendants((node, pos) => { if (notePosition === undefined && node.type.name === 'footnoteContent') notePosition = pos + 1 })
    if (notePosition === undefined) throw new Error('Native footnote body was not exposed by the real editor schema')
    await new Promise(resolve => setTimeout(resolve, 100))
    const noteButton = [...document.querySelectorAll('.footnotes-section button')]
      .find(button => button.textContent.trim() === 'Edit note body')
    if (!noteButton) throw new Error('Imported note panel must navigate to its canonical body')
    noteButton.click()
    if (!editor.state.selection.$from.parent.textContent.includes('Original note body')) {
      throw new Error('Note panel did not select the canonical native note body')
    }
    editor.commands.insertContentAt(notePosition, 'Edited ')
    await window.wordapp.file.saveDialog()
    const saved = await window.wordapp.file.saveFile(target, editor.getHTML(), { documentId: opened.documentId, sourceFilePath: source, model: editor.getJSON() })
    const reopened = saved.success ? await window.wordapp.file.importDocx(target) : null
    editor.commands.command(({ tr }) => {
      const root = editor.schema.nodeFromJSON(previous)
      tr.replaceWith(0, tr.doc.content.size, root.content)
      for (const [key, value] of Object.entries(root.attrs)) tr.setDocAttribute(key, value)
      return true
    })
    return { saved, reopened }
  }, { source: notePath, target: noteCopy })
  assert.equal(noteResult.saved.success, true, JSON.stringify(noteResult.saved))
  assert.equal(noteResult.reopened.model.content.find(node => node.type === 'footnoteContent').content.map(node => node.text || '').join(''), 'Edited Original note body')
  const editedNote = new AdmZip(readFileSync(noteCopy))
  assert.match(editedNote.readAsText('word/footnotes.xml'), /<w:footnoteRef\/>/)
  assert.match(editedNote.readAsText('word/footnotes.xml'), /<w:t[^>]*>Edited <\/w:t>/)
  assert.match(editedNote.readAsText('word/footnotes.xml'), /<w:t[^>]*>Original note body<\/w:t>/)
  assert.equal(editedNote.readAsText('word/document.xml'), noteZip.readAsText('word/document.xml'))
  assert.deepEqual(readFileSync(notePath), originalNativeNote)
  console.log('PASS: real editor native footnote body edits save/reopen while retaining reference runs, body bytes and original source')
  const storyPath = join(root, 'source-stories.docx'), storyCopy = join(root, 'edited-stories.docx')
  const storyZip = new AdmZip(originalWord)
  storyZip.addFile('word/document.xml', Buffer.from('<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"><w:body><w:p><w:r><w:t>Story body</w:t></w:r></w:p><w:sectPr><w:headerReference w:type="default" r:id="owned-header"/><w:pgSz w:w="12240" w:h="15840"/><w:pgMar w:top="1440" w:right="1440" w:bottom="1440" w:left="1440"/></w:sectPr></w:body></w:document>'))
  storyZip.addFile('word/header1.xml', Buffer.from('<w:hdr xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:p><w:r><w:rPr><w:b/><w:lang w:val="en-US"/></w:rPr><w:t>Owned header</w:t></w:r></w:p></w:hdr>'))
  storyZip.addFile('word/_rels/document.xml.rels', Buffer.from('<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="owned-header" Target="header1.xml" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/header"/></Relationships>'))
  const originalStory = storyZip.toBuffer()
  writeFileSync(storyPath, originalStory)
  await app.evaluate(({ dialog }, paths) => {
    dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [paths.storyPath] })
    dialog.showSaveDialog = async () => ({ canceled: false, filePath: paths.storyCopy })
  }, { storyPath, storyCopy })
  const beforeStory = await page.evaluate(async storyPath => {
    const editor = document.querySelector('.tiptap').editor, previous = editor.getJSON()
    await window.wordapp.file.openDialog()
    const opened = await window.wordapp.file.importDocx(storyPath)
    editor.commands.command(({ tr }) => {
      const root = editor.schema.nodeFromJSON(opened.model)
      tr.replaceWith(0, tr.doc.content.size, root.content)
      for (const [key, value] of Object.entries(root.attrs)) tr.setDocAttribute(key, value)
      return true
    })
    let transaction = editor.state.tr
    Object.entries(opened.model.attrs || {}).forEach(([key, value]) => { transaction = transaction.setDocAttribute(key, value) })
    editor.view.dispatch(transaction)
    return { previous, documentId: opened.documentId }
  }, storyPath)
  await page.getByRole('button', { name: 'Print Preview', exact: true }).click()
  await page.waitForSelector('#lexicon-print-pages .lexicon-page-flow')
  await page.getByRole('button', { name: 'Header / Footer Settings', exact: true }).click()
  await page.getByLabel('header default paragraph 1', { exact: true }).fill('Edited owned header')
  await page.getByRole('dialog').getByRole('button', { name: 'Save', exact: true }).click()
  await page.waitForFunction(() => document.querySelector('.tiptap').editor.getJSON().attrs?.wordStories?.stories[0].model.content[0].content.map(node => node.text || '').join('') === 'Edited owned header')
  await page.getByRole('button', { name: 'Close (Esc)', exact: true }).click()
  const storyResult = await page.evaluate(async ({ storyPath, storyCopy, documentId }) => {
    const editor = document.querySelector('.tiptap').editor
    await window.wordapp.file.saveDialog()
    const result = await window.wordapp.file.saveFile(storyCopy, editor.getHTML(), {
      documentId, sourceFilePath: storyPath, model: editor.getJSON()
    })
    return { result, reopened: result.success ? await window.wordapp.file.importDocx(storyCopy) : null }
  }, { storyPath, storyCopy, documentId: beforeStory.documentId })
  assert.equal(storyResult.result.success, true, JSON.stringify(storyResult.result))
  assert.equal(storyResult.reopened.model.attrs.wordStories.stories[0].model.content[0].content.map(node => node.text || '').join(''), 'Edited owned header')
  const savedStories = new AdmZip(readFileSync(storyCopy))
  assert.match(savedStories.readAsText('word/header1.xml'), /w:lang w:val="en-US"/)
  assert.equal(savedStories.readAsText('word/document.xml'), storyZip.readAsText('word/document.xml'))
  assert.deepEqual(readFileSync(storyPath), originalStory)
  await page.evaluate(previous => {
    const editor = document.querySelector('.tiptap').editor
    editor.commands.command(({ tr }) => {
      const root = editor.schema.nodeFromJSON(previous)
      tr.replaceWith(0, tr.doc.content.size, root.content)
      for (const [key, value] of Object.entries(root.attrs)) tr.setDocAttribute(key, value)
      return true
    })
    let transaction = editor.state.tr
    Object.entries(previous.attrs || {}).forEach(([key, value]) => { transaction = transaction.setDocAttribute(key, value) })
    editor.view.dispatch(transaction)
  }, beforeStory.previous)
  console.log('PASS: actual header/footer settings edit document-owned stories, preserve body/original bytes and save/reopen through guarded IPC')
  const authoredStoryPath = join(root, 'authored-story-variants.docx')
  await app.evaluate(({ dialog }, path) => { dialog.showSaveDialog = async () => ({ canceled: false, filePath: path }) }, authoredStoryPath)
  await page.getByRole('button', { name: 'Print Preview', exact: true }).click()
  await page.waitForSelector('#lexicon-print-pages .lexicon-page-flow')
  await page.getByRole('button', { name: 'Header / Footer Settings', exact: true }).click()
  await page.getByRole('button', { name: 'Create document-owned header/footer', exact: true }).click()
  await page.getByRole('button', { name: 'Add default footer', exact: true }).click()
  await page.getByLabel('footer default paragraph 1', { exact: true }).fill('Authored default footer')
  await page.getByRole('button', { name: 'Add first header', exact: true }).click()
  await page.getByLabel('header first paragraph 1', { exact: true }).fill('Authored first header')
  await page.getByRole('button', { name: 'Add even header', exact: true }).click()
  await page.getByLabel('header even paragraph 1', { exact: true }).fill('Authored even header')
  await page.getByRole('dialog').getByRole('button', { name: 'Save', exact: true }).click()
  await page.getByRole('button', { name: 'Close (Esc)', exact: true }).click()
  const authoredStories = await page.evaluate(async path => {
    const editor = document.querySelector('.tiptap').editor
    await window.wordapp.file.saveDialog()
    const result = await window.wordapp.file.saveFile(path, editor.getHTML(), {
      documentId: localStorage.getItem('lexicon-active-document-id'), model: editor.getJSON()
    })
    return { result, opened: result.success ? await window.wordapp.file.importDocx(path) : null }
  }, authoredStoryPath)
  assert.equal(authoredStories.result.success, true, JSON.stringify(authoredStories.result))
  assert.equal(authoredStories.opened.model.attrs.wordStories.stories.length, 3)
  const authoredStoryBytes = readFileSync(authoredStoryPath)
  const authoredStoryZip = new AdmZip(authoredStoryBytes)
  assert.match(authoredStoryZip.readAsText('word/document.xml'), /w:titlePg/)
  assert.match(authoredStoryZip.readAsText('word/settings.xml'), /w:evenAndOddHeaders/)
  const extendedStoryPath = join(root, 'extended-story-variants.docx')
  await app.evaluate(({ dialog }, path) => { dialog.showSaveDialog = async () => ({ canceled: false, filePath: path }) }, extendedStoryPath)
  await page.getByRole('button', { name: 'Print Preview', exact: true }).click()
  await page.waitForSelector('#lexicon-print-pages .lexicon-page-flow')
  await page.getByRole('button', { name: 'Header / Footer Settings', exact: true }).click()
  await page.getByRole('button', { name: 'Add default header', exact: true }).click()
  await page.getByLabel('header default paragraph 1', { exact: true }).fill('Additive captured header')
  await page.getByRole('dialog').getByRole('button', { name: 'Save', exact: true }).click()
  await page.getByRole('button', { name: 'Close (Esc)', exact: true }).click()
  const extendedStories = await page.evaluate(async ({ source, target }) => {
    const editor = document.querySelector('.tiptap').editor
    await window.wordapp.file.saveDialog()
    const result = await window.wordapp.file.saveFile(target, editor.getHTML(), {
      documentId: localStorage.getItem('lexicon-active-document-id'), sourceFilePath: source, model: editor.getJSON()
    })
    return { result, opened: result.success ? await window.wordapp.file.importDocx(target) : null }
  }, { source: authoredStoryPath, target: extendedStoryPath })
  assert.equal(extendedStories.result.success, true, JSON.stringify(extendedStories.result))
  assert.equal(extendedStories.opened.model.attrs.wordStories.stories.length, 4)
  const extendedZip = new AdmZip(readFileSync(extendedStoryPath))
  for (const entry of authoredStoryZip.getEntries().filter(entry => /^word\/(?:header|footer)\d+\.xml$/.test(entry.entryName))) {
    assert.deepEqual(extendedZip.readFile(entry.entryName), authoredStoryZip.readFile(entry.entryName))
  }
  assert.deepEqual(readFileSync(authoredStoryPath), authoredStoryBytes)
  const missingSettingsPath = join(root, 'stories-without-settings.docx')
  const createdSettingsPath = join(root, 'stories-created-settings.docx')
  const missingSettingsZip = new AdmZip(authoredStoryBytes)
  missingSettingsZip.deleteFile('word/settings.xml')
  missingSettingsZip.updateFile('word/_rels/document.xml.rels', Buffer.from(
    missingSettingsZip.readAsText('word/_rels/document.xml.rels').replace(/<Relationship\b[^>]*Type="[^"]*\/settings"[^>]*\/>/g, '')))
  missingSettingsZip.updateFile('[Content_Types].xml', Buffer.from(
    missingSettingsZip.readAsText('[Content_Types].xml').replace(/<Override\b[^>]*PartName="\/word\/settings.xml"[^>]*\/>/g, '')))
  const missingSettingsBytes = missingSettingsZip.toBuffer()
  writeFileSync(missingSettingsPath, missingSettingsBytes)
  await app.evaluate(({ dialog }, { source, target }) => {
    dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [source] })
    dialog.showSaveDialog = async () => ({ canceled: false, filePath: target })
  }, { source: missingSettingsPath, target: createdSettingsPath })
  const settingsDocumentId = await page.evaluate(async source => {
    const editor = document.querySelector('.tiptap').editor
    await window.wordapp.file.openDialog()
    const opened = await window.wordapp.file.importDocx(source)
    if (!opened.model) throw new Error('Missing canonical import model')
    editor.commands.command(({ tr }) => {
      const root = editor.schema.nodeFromJSON(opened.model)
      tr.replaceWith(0, tr.doc.content.size, root.content)
      for (const [key, value] of Object.entries(root.attrs)) tr.setDocAttribute(key, value)
      return true
    })
    let transaction = editor.state.tr
    Object.keys(editor.schema.nodes.doc.spec.attrs || {}).forEach(key => {
      transaction = transaction.setDocAttribute(key, opened.model.attrs?.[key] ?? editor.schema.nodes.doc.spec.attrs[key].default)
    })
    editor.view.dispatch(transaction)
    return opened.documentId
  }, missingSettingsPath)
  await page.getByRole('button', { name: 'Print Preview', exact: true }).click()
  await page.waitForSelector('#lexicon-print-pages .lexicon-page-flow')
  await page.getByRole('button', { name: 'Header / Footer Settings', exact: true }).click()
  await page.getByRole('button', { name: 'Add even footer', exact: true }).click()
  await page.getByLabel('footer even paragraph 1', { exact: true }).fill('Even footer with native settings')
  await page.getByRole('dialog').getByRole('button', { name: 'Save', exact: true }).click()
  await page.getByRole('button', { name: 'Close (Esc)', exact: true }).click()
  const createdSettings = await page.evaluate(async ({ source, target, documentId }) => {
    const editor = document.querySelector('.tiptap').editor
    await window.wordapp.file.saveDialog()
    const result = await window.wordapp.file.saveFile(target, editor.getHTML(), { documentId, sourceFilePath: source, model: editor.getJSON() })
    return { result, opened: result.success ? await window.wordapp.file.importDocx(target) : null }
  }, { source: missingSettingsPath, target: createdSettingsPath, documentId: settingsDocumentId })
  assert.equal(createdSettings.result.success, true, JSON.stringify(createdSettings.result))
  assert.equal(createdSettings.opened.model.attrs.wordStories.stories.length, 4)
  const createdSettingsZip = new AdmZip(readFileSync(createdSettingsPath))
  const settingsEntry = createdSettingsZip.getEntries().find(entry => /^word\/lexicon-settings-\d+\.xml$/.test(entry.entryName))
  assert.ok(settingsEntry, 'Missing settings must be created as a new native package part')
  assert.match(createdSettingsZip.readAsText(settingsEntry.entryName), /evenAndOddHeaders/)
  assert.match(createdSettingsZip.readAsText('word/_rels/document.xml.rels'), /relationships\/settings/)
  for (const entry of authoredStoryZip.getEntries().filter(entry => /^word\/(?:header|footer)\d+\.xml$/.test(entry.entryName))) {
    assert.deepEqual(createdSettingsZip.readFile(entry.entryName), authoredStoryZip.readFile(entry.entryName))
  }
  assert.deepEqual(readFileSync(missingSettingsPath), missingSettingsBytes)
  console.log('PASS: actual settings adds an even footer to a package without settings, creating a typed relationship-bound settings part and preserving existing stories')
  await page.evaluate(previous => {
    const editor = document.querySelector('.tiptap').editor
    editor.commands.command(({ tr }) => {
      const root = editor.schema.nodeFromJSON(previous)
      tr.replaceWith(0, tr.doc.content.size, root.content)
      for (const [key, value] of Object.entries(root.attrs)) tr.setDocAttribute(key, value)
      return true
    })
    let transaction = editor.state.tr
    Object.entries(previous.attrs || {}).forEach(([key, value]) => { transaction = transaction.setDocAttribute(key, value) })
    editor.view.dispatch(transaction)
  }, beforeStory.previous)
  console.log('PASS: actual settings create native first/even/default stories, then add a captured-package story while retaining existing parts and original bytes')
  const badAssetPath = join(root, 'bad-asset.html')
  await app.evaluate(({ dialog }, filePath) => { dialog.showSaveDialog = async () => ({ canceled: false, filePath }) }, badAssetPath)
  const badAsset = await page.evaluate(async filePath => {
    await window.wordapp.file.saveDialog()
    const location = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII='
    return window.wordapp.file.saveFile(filePath, '', { documentId: 'asset-fixture', model: { type: 'doc', content: [
      { type: 'image', attrs: { src: location, assetId: 'asset' } },
      { type: 'assetManifest', content: [{ type: 'assetEntry', attrs: { assetId: 'asset', location, checksum: `sha256:${'0'.repeat(64)}` } }] }
    ] } })
  }, badAssetPath)
  assert.equal(badAsset.success, false)
  assert.match(badAsset.error, /checksum/)
  assert.throws(() => readFileSync(badAssetPath))
  assert.throws(() => readFileSync(`${badAssetPath}.lexicon.json`))
  console.log('PASS: real Word import/edit/copy preserves object XML and formatting; false asset claims cannot publish')
  await app.evaluate(({ dialog }, filePath) => { dialog.showSaveDialog = async () => ({ canceled: false, filePath }) }, savePath)
  await app.evaluate(({ dialog }) => {
    dialog.showMessageBox = async (_window, options) => ({ response: options.buttons?.includes('Enable local MCP') ? 1 : 0 })
  })
  const liveEnabled = await page.evaluate(() => window.wordapp.liveMcp.startTransport(true))
  assert.equal(liveEnabled.enabled, true, JSON.stringify(liveEnabled))
  const external = spawn(process.execPath, [resolve('out/main/mcp-server.js'), '--mode', 'live', '--connection', liveEnabled.connectionFile], { stdio: 'pipe' })
  let externalBuffer = '', externalId = 0
  const externalWaiters = new Map()
  external.stdout.on('data', bytes => {
    externalBuffer += String(bytes)
    let newline
    while ((newline = externalBuffer.indexOf('\n')) !== -1) {
      const response = JSON.parse(externalBuffer.slice(0, newline)); externalBuffer = externalBuffer.slice(newline + 1)
      externalWaiters.get(response.id)?.(response); externalWaiters.delete(response.id)
    }
  })
  const externalCall = (method, params) => new Promise((done, fail) => {
    const id = ++externalId
    const deadline = setTimeout(() => fail(new Error('External MCP response timed out')), 15000)
    externalWaiters.set(id, response => { clearTimeout(deadline); done(response) })
    external.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n`)
  })
  try {
    const original = await page.evaluate(() => document.querySelector('.tiptap').editor.getJSON())
    const initialized = await externalCall('initialize')
    assert.match(initialized.result.instructions, /authorized documentId/)
    const attached = await externalCall('tools/call', { name: 'live_document_attach', arguments: { documentId: liveEnabled.documentId } })
    assert.equal(attached.result.canonical, true)
    const mutation = externalCall('tools/call', { name: 'live_document_mutate', arguments: {
      sessionId: attached.result.sessionId, baseRevision: attached.result.revision,
      operation: { name: 'document_replace', arguments: { search: 'alpha', replace: 'external', replaceAll: true } }
    } })
    await page.getByRole('button', { name: 'Accept All', exact: true }).click()
    const applied = await mutation
    assert.equal(applied.result.acknowledged, true, JSON.stringify(applied))
    const persisted = await page.evaluate(async path => {
      const editor = document.querySelector('.tiptap').editor
      return window.wordapp.file.saveFile(path, editor.getHTML(), {
        documentId: localStorage.getItem('lexicon-active-document-id') || 'default', model: editor.getJSON()
      })
    }, savePath)
    assert.equal(persisted.success, true)
    assert.match(readFileSync(savePath, 'utf8'), /external/)
    const opened = await page.evaluate(path => window.wordapp.file.importDocx(path), savePath)
    assert.match(JSON.stringify(opened.model), /external/)
    await page.evaluate(model => document.querySelector('.tiptap').editor.commands.setContent(model), original)
    await page.evaluate(() => window.wordapp.liveMcp.stopTransport())
    assert.throws(() => readFileSync(liveEnabled.connectionFile))
    console.log('PASS: external stdio MCP reaches real editor review, receipts and canonical save/reopen; disable removes credentials')
  } finally {
    await page.evaluate(() => window.wordapp.liveMcp.stopTransport())
    if (external.exitCode === null) {
      const closed = new Promise(done => external.once('close', done))
      external.stdin.end()
      await closed
    }
  }
  const transactionLogPath = join(root, 'profile', 'document-recovery.transactions')
  const foreignEdit = await page.evaluate(() => window.wordapp.recovery.recordEdit({
    id: crypto.randomUUID(), editorId: crypto.randomUUID(), documentId: 'foreign-document', ordinal: 1, documents: []
  }))
  assert.equal(foreignEdit.success, false)
  assert.match(foreignEdit.error, /scope mismatch/)
  await page.evaluate(() => window.wordapp.recovery.load())
  const journalBefore = JSON.parse(readFileSync(transactionLogPath, 'utf8').trim().split('\n').at(-1)).sequence
  await page.evaluate(async () => {
    const editor = document.querySelector('.tiptap').editor
    editor.commands.insertContentAt(1, 'one ')
    editor.commands.insertContentAt(1, 'two ')
    editor.commands.setTextSelection({ from: 1, to: 4 })
    editor.commands.setItalic()
    await window.wordapp.recovery.load()
  })
  const journalEdits = readFileSync(transactionLogPath, 'utf8').trim().split('\n')
    .map(line => JSON.parse(line)).filter(record => record.sequence > journalBefore && record.edit)
  if (journalEdits.length !== 3) console.error('Per-edit journal diagnostics:', {
    before: journalBefore,
    frames: readFileSync(transactionLogPath, 'utf8').trim().split('\n').map(line => {
      const record = JSON.parse(line)
      return { sequence: record.sequence, edit: record.edit }
    }),
    renderer: await page.evaluate(() => ({
      available: typeof window.wordapp.recovery.recordEdit,
      notices: document.body.innerText.split('\n').filter(line => /recovery|journal|manually/i.test(line))
    }))
  })
  assert.equal(journalEdits.length, 3)
  assert.equal(new Set(journalEdits.map(record => record.edit.id)).size, 3)
  assert.equal(journalEdits[1].edit.ordinal, journalEdits[0].edit.ordinal + 1)
  assert.equal(journalEdits[2].edit.ordinal, journalEdits[1].edit.ordinal + 1)
  assert.match(journalEdits[0].documents.find(doc => doc.documentId === journalEdits[0].edit.documentId).content, /one /)
  assert.doesNotMatch(journalEdits[0].documents.find(doc => doc.documentId === journalEdits[0].edit.documentId).content, /two /)
  console.log('PASS: actual editor IPC durably records each rapid typing and formatting transaction without coalescing')
  const childWindow = app.waitForEvent('window')
  const childId = await app.evaluate(async ({ BrowserWindow }, preload) => {
    const child = new BrowserWindow({ show: false, webPreferences: { preload, contextIsolation: true, sandbox: false } })
    await child.loadURL('about:blank')
    return child.id
  }, resolve('out/preload/index.js'))
  const childPage = await childWindow
  await childPage.waitForFunction(() => !!window.wordapp?.file)
  const deniedChild = await childPage.evaluate((path) => window.wordapp.file.importDocx(path), savePath)
  assert.equal(deniedChild.success, false)
  assert.match(deniedChild.error, /IPC access denied/)
  await app.evaluate(({ BrowserWindow }, id) => BrowserWindow.fromId(id)?.destroy(), childId)
  console.log('PASS: secondary renderer cannot reuse the main renderer file bridge')

  await page.evaluate(() => {
    document.querySelector('.tiptap').editor.commands.insertContentAt(1, 'rapid ')
    window.dispatchEvent(new KeyboardEvent('keydown', { key: 't', ctrlKey: true, bubbles: true }))
  })
  await page.getByRole('tab').nth(1).waitFor()
  await page.getByRole('tab').nth(0).click()
  await page.waitForFunction(() => document.querySelector('.tiptap')?.editor?.getText().startsWith('rapid '))
  const returned = await page.evaluate(() => document.querySelector('.tiptap').editor.getHTML())
  assert.match(returned, /<strong>strong<\/strong>/)
  console.log('PASS: rapid tab switch preserves recent text and formatting')

  await page.evaluate(() => document.querySelector('.tiptap').editor.commands.setContent('<p><strong>strong</strong> and strong</p>'))
  await page.keyboard.press('Control+h')
  await page.locator('.find-input').nth(0).fill('strong')
  await page.locator('.find-input').nth(1).fill('safe')
  const findBlockId = await page.evaluate(() => document.querySelector('.tiptap').editor.state.doc.firstChild.attrs.blockId)
  await page.locator('.find-bar').getByRole('button', { name: 'All', exact: true }).click()
  assert.equal(await page.evaluate(() => document.querySelector('.tiptap').editor.getHTML()), `<p data-block-id="${findBlockId}"><strong>safe</strong> and safe</p>`)
  console.log('PASS: actual Replace All changes visible text without corrupting tags')
  await page.keyboard.press('Escape')

  await page.evaluate(() => {
    const editor = document.querySelector('.tiptap').editor
    editor.commands.setTextSelection({ from: 1, to: 5 })
    if (!editor.commands.setCommentMark('smoke-comment')) throw new Error('Comment mark failed')
    editor.commands.setTextSelection(editor.state.doc.content.size - 1)
    if (!editor.commands.insertPageBreak()) throw new Error('Page break failed')
    editor.commands.insertFootnote()
  })
  await page.locator('.footnote-text').fill('Footnote retained')
  await page.locator('.tiptap').click()
  await page.evaluate(() => document.querySelector('.tiptap').editor.commands.insertContentAt(1, 'update '))
  assert.match(await page.evaluate(() => document.querySelector('.tiptap').editor.getHTML()), /Footnote retained/)
  console.log('PASS: schema comments/page breaks and footnote bodies survive editor updates')

  await page.evaluate(() => document.querySelector('.tiptap').editor.commands.setContent('<p>base</p>'))
  await page.getByRole('button', { name: 'Track Changes', exact: true }).click()
  await page.evaluate(async (path) => {
    const editor = document.querySelector('.tiptap').editor
    editor.commands.insertContentAt(5, ' tracked')
    const result = await window.wordapp.file.saveFile(path, editor.getHTML(), { model: editor.getJSON() })
    if (!result?.success) throw new Error(JSON.stringify(result))
  }, savePath)
  const savedRevision = readFileSync(savePath, 'utf8')
  assert.match(savedRevision, /data-revision-history/)
  await page.getByRole('tab').nth(1).click()
  await page.getByRole('tab').nth(0).click()
  await page.waitForFunction(() => document.querySelector('.tiptap')?.editor?.getText().includes('base tracked'))
  await page.locator('.MuiListItem-root button.MuiIconButton-colorError').last().click()
  await page.waitForFunction(() => document.querySelector('.tiptap')?.editor?.getText().trim() === 'base')
  assert.match(await page.evaluate(() => document.querySelector('.tiptap').editor.getHTML()), /&quot;rejected&quot;:true/)
  await page.getByRole('button', { name: 'Track Changes', exact: true }).click()
  console.log('PASS: tracked revisions persist through IPC and reject exactly after editor recreation')

  const originalHistory = await page.evaluate(async () => {
    const content = document.querySelector('.tiptap').editor.getHTML()
    const commit = await window.wordapp.vcs.commit('Editor smoke', content, document.querySelector('.tiptap').editor.getJSON())
    if (!commit?.id) throw new Error(JSON.stringify(commit))
    return window.wordapp.vcs.log()
  })
  assert.equal(originalHistory[0].message, 'Editor smoke')
  const historyDocumentId = await page.evaluate(() => localStorage.getItem('lexicon-active-document-id'))
  const historyRoot = join(root, 'profile', 'document-history', createHash('sha256').update(historyDocumentId).digest('hex'))
  const orphanContent = 'Interrupted publication retained'
  const orphanHash = createHash('sha256').update(orphanContent).digest('hex')
  const orphanPath = join(historyRoot, 'content', `${orphanHash}.html`)
  mkdirSync(join(historyRoot, 'content'), { recursive: true })
  writeFileSync(orphanPath, orphanContent)
  const cleanup = await page.evaluate(() => window.wordapp.vcs.quarantineOrphanedBlobs())
  assert.equal(cleanup.quarantined.length, 1)
  assert.equal(readFileSync(join(historyRoot, cleanup.quarantined[0]), 'utf8'), orphanContent)
  assert.throws(() => readFileSync(orphanPath), { code: 'ENOENT' })
  assert.deepEqual(await page.evaluate(() => window.wordapp.vcs.log()), originalHistory)
  console.log('PASS: scoped VCS cleanup quarantines orphan bytes without deleting or changing published history')
  const sourceSession = await page.evaluate(async () => {
    const documentId = localStorage.getItem('lexicon-active-document-id')
    const session = await window.wordapp.agent.sessionGetOrCreate(documentId, 'Document isolation fixture')
    await window.wordapp.agent.sessionAddMessage(session.id, 'user', 'Private source session fixture')
    return session.id
  })
  await page.evaluate(() => window.dispatchEvent(new KeyboardEvent('keydown', { key: 't', ctrlKey: true, bubbles: true })))
  await page.getByRole('tab').nth(2).waitFor()
  assert.deepEqual(await page.evaluate(() => window.wordapp.vcs.log()), [])
  console.log('PASS: preload routes version history to the originating document')
  await page.getByRole('tab', { name: 'Sessions', exact: true }).click()
  await page.getByText('Document isolation fixture', { exact: true }).waitFor({ state: 'hidden' })
  assert.equal((await page.evaluate(() => window.wordapp.agent.sessionList())).length, 0)
  assert.equal((await page.evaluate(id => window.wordapp.agent.sessionMessages(id), sourceSession)).success, false)
  await page.getByRole('tab').nth(0).click()
  await page.getByText('Document isolation fixture', { exact: true }).waitFor()
  await page.locator('.MuiCard-root').filter({ has: page.getByText('Document isolation fixture', { exact: true }) }).getByRole('button', { name: 'Load', exact: true }).click()
  await page.getByRole('tab', { name: 'Chat', exact: true }).click()
  await page.getByText('Private source session fixture', { exact: true }).waitFor()
  await page.getByRole('tab').nth(2).click()
  await page.getByText('Private source session fixture', { exact: true }).waitFor({ state: 'hidden' })
  await page.getByRole('tab', { name: 'Sessions', exact: true }).click()
  await page.getByText('Document isolation fixture', { exact: true }).waitFor({ state: 'hidden' })
  console.log('PASS: real Sessions UI reloads only the active document; new tabs hide prior sessions/chat and reject foreign loads')
  await page.evaluate(async () => {
    await window.wordapp.vcs.commit('Tag smoke', '<p>Tag fixture</p>')
    await window.wordapp.vcs.createTag('existing')
  })
  const aggregate = await page.evaluate(() => window.wordapp.vcs.historySnapshot('graph'))
  assert.equal(aggregate.branches.find((branch) => branch.current).head, aggregate.commits[0].id)
  assert.equal(aggregate.tags[0].commitId, aggregate.commits[0].id)
  assert.equal(aggregate.graph.nodes.length, 1)
  assert.equal(typeof aggregate.revision, 'string')
  assert.equal((await page.evaluate(() => window.wordapp.vcs.historySnapshot('invalid'))).success, false)
  console.log('PASS: scoped aggregate history IPC returns consistent commit/branch/tag/graph state and rejects invalid views')
  await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].webContents.send('vcs-log'))
  await page.getByRole('tab', { name: 'Tags', exact: true }).click()
  await page.getByPlaceholder('Tag name...').fill('existing')
  await page.getByRole('button', { name: 'Create', exact: true }).click()
  await page.getByText('Tag name is empty, too long, or already exists', { exact: true }).waitFor()
  assert.equal(await page.getByPlaceholder('Tag name...').inputValue(), 'existing')
  assert.equal((await page.evaluate(() => window.wordapp.vcs.listTags())).length, 1)
  console.log('PASS: duplicate tag failure preserves input and reports the real IPC error')
  await page.getByRole('tab', { name: 'Log', exact: true }).click()
  await page.getByRole('button', { name: 'Revert', exact: true }).waitFor()
  await page.evaluate(() => {
    document.querySelector('button[aria-label="Revert"]').click()
    window.dispatchEvent(new KeyboardEvent('keydown', { key: 't', ctrlKey: true, bubbles: true }))
  })
  await page.getByText('Document or branch changed while the version-control operation was pending; its result was not applied', { exact: true }).waitFor()
  await page.waitForFunction(() => document.querySelector('.tiptap')?.editor?.getText().trim() === '')
  assert.deepEqual(await page.evaluate(() => window.wordapp.vcs.log()), [])
  await page.getByText('No commits yet.', { exact: true }).waitFor()
  console.log('PASS: real revert response cannot overwrite a newly opened tab or leak its history')
  await page.evaluate(async () => {
    const editor = document.querySelector('.tiptap').editor
    editor.commands.setContent('<p>merge base</p>', true)
    const baseModel = editor.getJSON(), baseContent = editor.getHTML()
    await window.wordapp.vcs.commit('Merge base', baseContent, baseModel)
    await window.wordapp.vcs.createBranch('feature')
    await window.wordapp.vcs.switchBranch('feature')
    editor.commands.setContent('<p>merged feature</p>', true)
    await window.wordapp.vcs.commit('Feature result', editor.getHTML(), editor.getJSON())
    await window.wordapp.vcs.switchBranch('main')
    editor.commands.setContent(baseModel, true)
  })
  await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].webContents.send('vcs-log'))
  await page.getByText('Merge base', { exact: true }).waitFor()
  await page.getByRole('tab', { name: 'Merge', exact: true }).click()
  await page.getByText('Select branch...', { exact: true }).click()
  await page.getByRole('option', { name: 'feature', exact: true }).click()
  await page.getByRole('button', { name: 'Merge', exact: true }).click()
  await page.waitForFunction(() => document.querySelector('.tiptap')?.editor?.getText().trim() === 'merged feature')
  await waitForIpc(page, async () => {
    const history = await window.wordapp.vcs.historySnapshot('history')
    return history.applications.recent.some(record => record.summary === 'Merge feature' && record.status === 'applied')
  })
  await page.locator('[role="tab"][title="Stash"]').click()
  await page.getByRole('button', { name: 'Stash', exact: true }).click()
  await waitForIpc(page, async () => (await window.wordapp.vcs.stashList()).length === 1)
  await page.evaluate(() => document.querySelector('.tiptap').editor.commands.setContent('<p>temporary edit</p>', true))
  await page.getByRole('button', { name: 'Pop', exact: true }).click()
  await waitForIpc(page, async () => document.querySelector('.tiptap')?.editor?.getText().trim() === 'merged feature' &&
    (await window.wordapp.vcs.stashList()).length === 0)
  await page.getByRole('tab', { name: 'Log', exact: true }).click()
  await page.getByText('Feature result', { exact: true }).locator('..').locator('..').getByRole('button', { name: 'Cherry-pick', exact: true }).click()
  await waitForIpc(page, async () => (await window.wordapp.vcs.historySnapshot('history')).applications.recent
    .some(record => record.summary === 'Cherry-pick commit' && record.status === 'applied'))
  const livePatch = await page.evaluate(async () => {
    const before = (await window.wordapp.vcs.log())[0].id
    const afterContent = document.querySelector('.tiptap').editor.getHTML().replace('merged feature', 'patched feature')
    const after = await window.wordapp.vcs.commit('Patch target', afterContent)
    return window.wordapp.vcs.exportPatch(before, after.id)
  })
  await page.locator('[role="tab"][title="Patches"]').click()
  await page.getByPlaceholder('Paste patch content here...').fill(livePatch)
  await page.getByRole('button', { name: 'Apply Patch', exact: true }).click()
  await waitForIpc(page, async () => document.querySelector('.tiptap')?.editor?.getText().trim() === 'patched feature' &&
    (await window.wordapp.vcs.historySnapshot('history')).applications.recent.some(record => record.summary === 'Import patch' && record.status === 'applied'))
  await page.getByRole('tab', { name: 'Branches', exact: true }).click()
  await page.locator('.MuiListItem-root').filter({ has: page.getByText('feature', { exact: true }) }).getByRole('button', { name: 'Switch', exact: true }).click()
  await waitForIpc(page, async () => document.querySelector('.tiptap')?.editor?.getText().trim() === 'merged feature' &&
    (await window.wordapp.vcs.historySnapshot('history')).applications.recent.some(record => record.summary === 'Switch branch to feature' && record.status === 'applied'))
  await page.locator('.MuiListItem-root').filter({ has: page.getByText('main', { exact: true }) }).getByRole('button', { name: 'Switch', exact: true }).click()
  await waitForIpc(page, async () => document.querySelector('.tiptap')?.editor?.getText().trim() === 'patched feature' &&
    (await window.wordapp.vcs.historySnapshot('history')).currentBranch === 'main')
  const gitDocumentId = await page.evaluate(() => localStorage.getItem('lexicon-active-document-id'))
  const repository = join(root, 'profile', 'document-history', createHash('sha256').update(gitDocumentId).digest('hex'), 'history.git')
  const checkedGit = spawnSync('git', ['--git-dir', repository, '-c', 'core.longpaths=true', 'fsck', '--full'], { encoding: 'utf8' })
  assert.equal(checkedGit.status, 0, 'Native document repository failed Git fsck')
  console.log('PASS: actual Git-backed merge/cherry-pick/patch/checkout and canonical stash pop require matching editor receipts and pass native fsck')
  await page.locator('.tiptap').click()
  await page.keyboard.press('Control+b')
  await page.keyboard.type('Crash recovery draft')
  await page.keyboard.press('Control+b')
  let checkpointed = false
  for (let attempt = 0; attempt < 100; attempt++) {
    checkpointed = await page.evaluate(async () => (await window.wordapp.recovery.load()).documents.some((doc) => doc.content.includes('Crash recovery draft')))
    if (checkpointed) break
    await page.waitForTimeout(100)
  }
  assert.equal(checkpointed, true, 'the dirty draft must reach a completed durable checkpoint')
  const recoveryPath = await app.evaluate(({ app }) => app.getPath('userData'))
  assert.equal(recoveryPath, join(root, 'profile'))
  assert.equal([0, 1].every((slot) => JSON.parse(readFileSync(join(recoveryPath, `document-recovery-${slot}.json`), 'utf8')).documents.some((doc) => doc.content.includes('Crash recovery draft'))), true)
  await stopOwnedProcess(app)
  app = await _electron.launch({
    executablePath: resolve('node_modules/electron/dist', binary),
    args: [resolve('out/main/index.js')],
    env: { ...process.env, ...inheritedGitEnvironment, LEXICON_USER_DATA_DIR: join(root, 'profile'), APPDATA: root, LOCALAPPDATA: root, HOME: root, XDG_CONFIG_HOME: root },
    timeout: 60000
  })
  const recovered = await app.firstWindow()
  assert.equal(await app.evaluate(({ app }) => app.getPath('userData')), join(root, 'profile'))
  await recovered.waitForFunction(() => document.querySelector('.tiptap')?.editor?.getText().includes('Crash recovery draft'))
  assert.match(await recovered.evaluate(() => document.querySelector('.tiptap').editor.getHTML()), /<strong>Crash recovery draft<\/strong>/)
  assert.equal(await recovered.evaluate(() => localStorage.getItem('aw-autoBackupEnabled')), 'true')
  assert.equal(readFileSync(savePath, 'utf8').includes('Crash recovery draft'), false)
  console.log('PASS: abrupt owned-process termination restores rich unsaved content without overwriting the source file')
  console.log('EDITOR SAFETY SMOKE PASSED')
} catch (error) {
  testFailure = error
  try {
    console.error('Owned Electron startup state:', await app.evaluate(({ app, BrowserWindow }) => ({
      userData: app.getPath('userData'),
      windows: BrowserWindow.getAllWindows().map((window) => ({ url: window.webContents.getURL(), loading: window.webContents.isLoading() }))
    })))
    const page = await app.firstWindow()
    console.error('Recovery diagnostics:', await page.evaluate(async () => ({
      html: document.querySelector('.tiptap')?.editor?.getHTML(),
      modelAttrs: document.querySelector('.tiptap')?.editor?.getJSON()?.attrs,
      dialogLabels: Array.from(document.querySelectorAll('[role="dialog"] label')).map(node => node.textContent),
      backupSetting: localStorage.getItem('aw-autoBackupEnabled'),
      protection: localStorage.getItem('lexicon-protected-docs'),
      warnings: [...document.querySelectorAll('.MuiAlert-message')].map((node) => node.textContent),
      vcs: (await window.wordapp.vcs.historySnapshot('history')).branches,
      applications: (await window.wordapp.vcs.applicationSnapshot()).recent.map(record => ({ summary: record.summary, status: record.status, reason: record.abortReason })),
      checkpoints: (await window.wordapp.recovery.load()).documents.map((doc) => ({ title: doc.title, containsDraft: doc.content.includes('Crash recovery draft') }))
    })))
  } catch { /* process may already be unavailable */ }
  throw error
} finally {
  // Normal teardown closes and explicitly discards fixture edits. The earlier
  // crash-recovery checkpoint deliberately terminates its owned process instead.
  let closeFailure
  try { await closeTestElectronWithoutSaving(app) } catch (error) {
    closeFailure = error
    await stopOwnedProcess(app)
    try { await app?.close() } catch { /* already stopped */ }
  }
  try { rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 }) } catch (error) {
    console.error('Owned smoke profile cleanup failed:', error.code, root)
    if (!testFailure) throw error
  }
  if (closeFailure && !testFailure) throw closeFailure
}
