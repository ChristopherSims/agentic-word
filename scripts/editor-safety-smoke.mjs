// Real renderer/IPC release gate. All documents and application state are disposable.
import { _electron } from 'playwright-core'
import { mkdtempSync, readFileSync, writeFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'

const root = mkdtempSync(join(tmpdir(), 'lexicon-editor-safety-'))
const savePath = join(root, 'saved.html')
const unselectedPath = join(root, 'unselected.html')
writeFileSync(unselectedPath, 'private fixture')
let app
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
  app = await _electron.launch({
    executablePath: resolve('node_modules/electron/dist', binary),
    args: [resolve('out/main/index.js')],
    env: { ...process.env, LEXICON_USER_DATA_DIR: join(root, 'profile'), APPDATA: root, LOCALAPPDATA: root, HOME: root, XDG_CONFIG_HOME: root },
    timeout: 60000
  })
  const page = await app.firstWindow()
  assert.equal(await app.evaluate(({ app }) => app.getPath('userData')), join(root, 'profile'))
  await page.waitForFunction(() => document.querySelector('.tiptap')?.editor && window.wordapp?.file)
  await page.evaluate(() => localStorage.setItem('aw-autoBackupEnabled', 'true'))
  await page.reload()
  await page.waitForFunction(() => document.querySelector('.tiptap')?.editor && window.wordapp?.file)
  const toolBoundary = await page.evaluate(async () => ({
    unscoped: await window.wordapp.agent.executeTool('scratchpad_read', {}),
    scoped: await window.wordapp.agent.executeTool('scratchpad_read', {}, {
      documentId: localStorage.getItem('lexicon-active-document-id') || 'default',
      documentContent: document.querySelector('.tiptap').editor.getHTML(), protectedDocument: true
    }),
    multi: await window.wordapp.agent.multiRun('default', 'Write', ['Writer'])
  }))
  assert.equal(toolBoundary.unscoped.success, false)
  assert.match(toolBoundary.unscoped.error, /document context is required/)
  assert.equal(typeof toolBoundary.scoped.content, 'string')
  assert.equal(toolBoundary.multi.success, false)
  console.log('PASS: actual agent IPC requires explicit document snapshots for direct and multi-agent calls')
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
  assert.equal(initialSidecar.version, 1)
  assert.equal(initialSidecar.model.type, 'doc')
  assert.match(JSON.stringify(initialSidecar.model), /"type":"bold"/)
  const reopened = await page.evaluate((path) => window.wordapp.file.importDocx(path), savePath)
  assert.equal(reopened.documentId, initialSidecar.documentId)
  assert.match(reopened.content, /<strong>strong<\/strong>/)
  console.log('PASS: immediate formatting save preserves marks through actual IPC')
  console.log('PASS: structured sidecar saves and reopens through actual IPC')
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
  await page.locator('.find-bar').getByRole('button', { name: 'All', exact: true }).click()
  assert.equal(await page.evaluate(() => document.querySelector('.tiptap').editor.getHTML()), '<p><strong>safe</strong> and safe</p>')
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
    const commit = await window.wordapp.vcs.commit('Editor smoke', content)
    if (!commit?.id) throw new Error(JSON.stringify(commit))
    return window.wordapp.vcs.log()
  })
  assert.equal(originalHistory[0].message, 'Editor smoke')
  await page.evaluate(() => window.dispatchEvent(new KeyboardEvent('keydown', { key: 't', ctrlKey: true, bubbles: true })))
  await page.getByRole('tab').nth(2).waitFor()
  assert.deepEqual(await page.evaluate(() => window.wordapp.vcs.log()), [])
  console.log('PASS: preload routes version history to the originating document')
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
    env: { ...process.env, LEXICON_USER_DATA_DIR: join(root, 'profile'), APPDATA: root, LOCALAPPDATA: root, HOME: root, XDG_CONFIG_HOME: root },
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
      checkpoints: (await window.wordapp.recovery.load()).documents.map((doc) => ({ title: doc.title, containsDraft: doc.content.includes('Crash recovery draft') }))
    })))
  } catch { /* process may already be unavailable */ }
  throw error
} finally {
  // Stop only this owned disposable process tree, including Windows profile-lock holders.
  await stopOwnedProcess(app)
  try { await app?.close() } catch { /* already stopped */ }
  rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 })
}
