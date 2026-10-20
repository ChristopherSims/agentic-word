// Exactly one explicitly authorized, generated non-sensitive physical test page.
import { _electron } from 'playwright-core'
import { mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
const printer = process.argv[process.argv.indexOf('--printer') + 1]
if (!process.argv.includes('--print-one') || printer !== 'HPI0BD7A9 (HP Envy 6500e series)') throw new Error('Exact approved printer and --print-one required')
const root = mkdtempSync(join(tmpdir(), 'lexicon-approved-print-'))
const token = `LEXICON-RELEASE-20261014-${root.split('-').at(-1)}`
const html = `<!doctype html><html><head><title>${token}</title><style>@page{size:letter;margin:1in}body{font:12pt Arial;color:black}h1{font-size:20pt}table{border-collapse:collapse}td{border:1px solid black;padding:8px}</style></head><body><h1>Lexicon release print verification</h1><p>${token}</p><p>One generated test page. No user document or credentials.</p><p>Check clear text, intact borders and unclipped margins.</p><table><tr><td>Native Electron</td><td>Windows printer driver</td></tr><tr><td>One copy</td><td>One page only</td></tr></table></body></html>`
const app = await _electron.launch({ executablePath: resolve('node_modules/electron/dist/electron.exe'), args: [resolve('out/main/index.js')],
  env: { ...process.env, LEXICON_USER_DATA_DIR: join(root, 'profile') }, timeout: 60000 })
let result
try {
  result = await app.evaluate(async ({ BrowserWindow }, { printer, html }) => {
    const probe = new BrowserWindow({ show: false, webPreferences: { sandbox: true, contextIsolation: true, nodeIntegration: false } })
    try {
      const printers = await probe.webContents.getPrintersAsync()
      if (!printers.some(entry => entry.name === printer)) throw new Error('Approved printer not available to Electron')
      await probe.loadURL(`data:text/html;charset=utf-8,${encodeURIComponent(html)}`)
      return await new Promise(resolve => probe.webContents.print({ silent: true, deviceName: printer, copies: 1, color: false,
        printBackground: true, pageRanges: [{ from: 0, to: 0 }] }, (success, reason) => resolve({ success, reason })))
    } finally { probe.destroy() }
  }, { printer, html })
  console.log(JSON.stringify({ printer, token, result, artifacts: root }))
  if (!result.success) throw new Error(`Print dispatch failed: ${result.reason}`)
} finally {
  writeFileSync(join(root, 'report.json'), JSON.stringify({ printer, token, result, physicalOutputConfirmed: false }, null, 2))
  await app.close()
}
