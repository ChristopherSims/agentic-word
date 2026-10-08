// Real renderer/IPC release gate. All documents and application state are disposable.
import { _electron } from 'playwright-core'
import { mkdtempSync, readFileSync, writeFileSync, rmSync, mkdirSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import assert from 'node:assert/strict'
import { spawnSync, spawn } from 'node:child_process'
import { createHash } from 'node:crypto'
import AdmZip from 'adm-zip'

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
    editor.commands.setContent(opened.model)
    editor.commands.insertContentAt(1, 'Edited ')
    await window.wordapp.file.saveDialog()
    const result = await window.wordapp.file.saveFile(wordCopy, editor.getHTML(), {
      documentId: opened.documentId, sourceFilePath: wordPath, model: editor.getJSON()
    })
    editor.commands.setContent(previous)
    return result
  }, { wordPath, wordCopy })
  assert.equal(wordResult.success, true, JSON.stringify(wordResult))
  const outputZip = new AdmZip(readFileSync(wordCopy))
  assert.match(outputZip.readAsText('word/document.xml'), /Edited Before/)
  assert.match(outputZip.readAsText('word/document.xml'), /<w:rPr><w:b\/><\/w:rPr>/)
  assert.match(outputZip.readAsText('word/document.xml'), /w:commentRangeStart w:id="4"/)
  assert.equal(outputZip.readAsText('word/header1.xml'), 'unchanged header fixture')
  assert.deepEqual(readFileSync(wordPath), originalWord)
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
  // Stop only this owned disposable process tree, including Windows profile-lock holders.
  await stopOwnedProcess(app)
  try { await app?.close() } catch { /* already stopped */ }
  try { rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 }) } catch (error) {
    console.error('Owned smoke profile cleanup failed:', error.code, root)
    if (!testFailure) throw error
  }
}
