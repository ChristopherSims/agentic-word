// Real Ollama Cloud native tool + real Approve/Accept All in an isolated profile.
import { _electron } from 'playwright-core'
import { mkdtempSync, mkdirSync, readFileSync, writeFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import assert from 'node:assert/strict'
import AdmZip from 'adm-zip'
const root = mkdtempSync(join(tmpdir(), 'lexicon-live-native-')), profile = join(root, 'profile')
mkdirSync(profile)
const originalConfig = JSON.parse(readFileSync(join(process.env.APPDATA, 'lexicon', 'agent-config.json'), 'utf8'))
if (new URL(originalConfig.endpoint).hostname !== 'ollama.com' || !originalConfig.apiKey?.startsWith('__SAFESTORAGE__:')) throw new Error('Authorized encrypted Ollama Cloud credential not available')
const model = process.argv.includes('--gemma') ? 'gemma4:31b' : 'deepseek-v4.1-flash'
const configPath = join(profile, 'agent-config.json')
writeFileSync(configPath, JSON.stringify({ providerId: originalConfig.providerId,
  endpoint: 'https://ollama.com/v1/chat/completions', apiKey: originalConfig.apiKey, model, fastModel: model, smartModel: model,
  consent: originalConfig.consent }), { mode: 0o600 })
const W = 'http://schemas.openxmlformats.org/wordprocessingml/2006/main', zip = new AdmZip()
zip.addFile('[Content_Types].xml', Buffer.from('<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="xml" ContentType="application/xml"/><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/><Override PartName="/word/comments.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.comments+xml"/></Types>'))
zip.addFile('_rels/.rels', Buffer.from('<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="main" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="word/document.xml"/></Relationships>'))
zip.addFile('word/_rels/document.xml.rels', Buffer.from('<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="comments" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/comments" Target="comments.xml"/></Relationships>'))
zip.addFile('word/document.xml', Buffer.from(`<w:document xmlns:w="${W}"><w:body><w:p><w:commentRangeStart w:id="0"/><w:r><w:t>Generated live-provider test body</w:t></w:r><w:commentRangeEnd w:id="0"/><w:r><w:commentReference w:id="0"/></w:r></w:p><w:sectPr><w:pgSz w:w="12240" w:h="15840"/><w:pgMar w:top="1440" w:bottom="1440" w:left="1440" w:right="1440"/></w:sectPr></w:body></w:document>`))
zip.addFile('word/comments.xml', Buffer.from(`<w:comments xmlns:w="${W}"><w:comment w:id="0" w:author="Release QA"><w:p><w:r><w:t>Original QA comment</w:t></w:r></w:p></w:comment></w:comments>`))
const source = join(root, 'live.docx'); writeFileSync(source, zip.toBuffer()); const original = readFileSync(source)
const app = await _electron.launch({ executablePath: resolve('node_modules/electron/dist/electron.exe'), args: [resolve('out/main/index.js')],
  env: { ...process.env, LEXICON_USER_DATA_DIR: profile }, timeout: 60000 })
const report = { artifacts: root, provider: 'Ollama Cloud', model, approved: false, accepted: false }
let page
try {
  report.credentialDecryptionSucceeded = await app.evaluate(({ safeStorage }, path) => {
    try {
      const config = JSON.parse(require('node:fs').readFileSync(path, 'utf8'))
      return safeStorage.decryptString(Buffer.from(config.apiKey.slice('__SAFESTORAGE__:'.length), 'hex')).length > 0
    } catch { return false }
  }, configPath)
  assert(report.credentialDecryptionSucceeded, 'Encrypted credential cannot be decrypted in the isolated profile')
  page = await app.firstWindow()
  await page.waitForFunction(() => document.querySelector('.tiptap')?.editor && window.wordapp?.file)
  await app.evaluate(({ dialog }, source) => { dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [source] }) }, source)
  await page.getByRole('button', { name: 'Open Document', exact: true }).click()
  await page.waitForFunction(() => document.querySelector('.tiptap').editor.getJSON().attrs.wordAnnotations?.comments.length === 1)
  const id = await page.evaluate(() => document.querySelector('.tiptap').editor.getJSON().attrs.wordAnnotations.comments[0].id)
  await page.getByPlaceholder('Ask the AI...').fill(`This is an authorized generated native DOCX release test. Call native_document_edit exactly once with {"version":1,"domain":"annotation","operation":{"op":"comment-text","id":"${id}","text":"LIVE_NATIVE_APPROVED"}}. Use no other tools. Do not replace the document. After the tool acknowledges approval, stop.`)
  await page.getByPlaceholder('Ask the AI...').press('Enter')
  const deadline = Date.now() + 150000
  while (Date.now() < deadline) {
    const dialog = page.getByRole('dialog').filter({ hasText: 'Agent Approval Required' })
    if (!report.approved && await dialog.isVisible().catch(() => false)) {
      assert.match(await dialog.innerText(), /execute:\s*native_document_edit\b/)
      const args = JSON.parse(await dialog.locator('pre').innerText())
      assert.deepEqual(args, { version: 1, domain: 'annotation', operation: { op: 'comment-text', id, text: 'LIVE_NATIVE_APPROVED' } })
      await dialog.getByRole('button', { name: 'Approve', exact: true }).click(); report.approved = true
    }
    const accept = page.getByRole('button', { name: 'Accept All', exact: true })
    if (report.approved && !report.accepted && await accept.isVisible().catch(() => false)) { await accept.click(); report.accepted = true }
    const changed = await page.evaluate(() => document.querySelector('.tiptap').editor.getJSON().attrs.wordAnnotations?.comments[0]?.text === 'LIVE_NATIVE_APPROVED')
    if (report.accepted && changed) break
    await page.waitForTimeout(200)
  }
  assert(report.approved && report.accepted, 'Real provider did not complete native approval/review')
  assert(readFileSync(source).equals(original), 'Source changed before publication')
  const applied = await page.evaluate(source => window.wordapp.ooxmlMutation.apply(source), source)
  assert.equal(applied.status, 'saved')
  assert(new AdmZip(readFileSync(source)).getEntry('word/comments.xml').getData().toString().includes('LIVE_NATIVE_APPROVED'))
  report.published = true
  await page.screenshot({ path: join(root, 'approved.png') })
  console.log('PASS: real Ollama Cloud native_document_edit, exact Approve/Accept All and native publication')
} catch (error) {
  report.error = String(error)
  if (page && !page.isClosed()) report.pageText = await page.locator('body').innerText().catch(() => '')
  throw error
}
finally {
  writeFileSync(join(root, 'report.json'), JSON.stringify(report, null, 2))
  console.log(`Artifacts: ${root}`)
  try { await app.close() } finally { rmSync(configPath, { force: true }) }
}
