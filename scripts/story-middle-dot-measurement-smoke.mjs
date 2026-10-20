// Real Chromium story geometry using the native harness's captured package/model.
import { _electron } from 'playwright-core'
import { build } from 'esbuild'
import AdmZip from 'adm-zip'
import { createHash } from 'node:crypto'
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import assert from 'node:assert/strict'
import { closeTestElectronWithoutSaving } from './test-electron-close.mjs'

const fixture = process.argv[2]
assert(fixture, 'Pass the native story-middle-dot proof artifact directory')
const root = mkdtempSync(join(tmpdir(), 'lexicon-story-middle-dot-measurement-'))
const bytes = readFileSync(join(fixture, 'middle-dot-stories.docx'))
const zip = new AdmZip(bytes)
const parts = zip.getEntries().filter(entry => !entry.isDirectory)
  .map(entry => ({ name: entry.entryName, data: entry.getData() }))
const snapshot = JSON.parse(readFileSync(join(fixture, 'captured-model.json'), 'utf8'))
const nodeDir = join(root, 'node')
await build({ entryPoints: [resolve('src/main/ooxml/story-preview.ts')], outdir: nodeDir,
  bundle: true, platform: 'node', format: 'esm', outExtension: { '.js': '.mjs' },
  external: ['electron', 'better-sqlite3'],
  banner: { js: "import {createRequire as __storyProofCreateRequire} from 'node:module'; const require=__storyProofCreateRequire(import.meta.url);" } })
const { renderSourceOwnedStoryPreview } = await import(pathToFileURL(join(nodeDir, 'story-preview.mjs')).href)
const before = JSON.stringify(snapshot)
const rendered = renderSourceOwnedStoryPreview(parts, snapshot.attrs.wordStories, createHash('sha256').update(bytes).digest('hex'))
assert.equal(rendered.html.length, 6)
assert.equal(JSON.stringify(snapshot), before)
const bundle = await build({ entryPoints: [resolve('src/renderer/utils/word-story-preview-fit.ts')],
  bundle: true, write: false, platform: 'browser', format: 'iife', globalName: 'storyFit' })
const bootstrap = join(root, 'bootstrap.cjs')
writeFileSync(bootstrap, `
const {app,BrowserWindow}=require('electron')
app.setPath('userData',process.env.LEXICON_USER_DATA_DIR)
app.whenReady().then(()=>new BrowserWindow({width:1200,height:900,show:true,
webPreferences:{nodeIntegration:false,contextIsolation:true,backgroundThrottling:false}})
.loadURL('data:text/html,<html><body></body></html>'))
app.on('window-all-closed',()=>app.quit())
`)
const sheet = (html, bold = false) => `<!doctype html><html><head><meta charset="utf-8"><style>
body{margin:0;font:14.6666666667px Arial}
.sheet{position:relative;width:816px;height:1056px;background:white}
.lexicon-page-content{position:absolute;left:96px;top:96px;width:624px}
${bold ? '.word-story-rich-preview,.word-story-rich-preview *{font-weight:bold!important}' : ''}
</style></head><body>` + html.map(story =>
  `<div class="sheet"><div class="lexicon-page-content">${story}</div></div>`).join('') + '</body></html>'
const report = { artifacts: root, fixture, checks: [] }
let app
try {
  app = await _electron.launch({ executablePath: resolve('node_modules/electron/dist/electron.exe'),
    args: [bootstrap], env: { ...process.env, LEXICON_USER_DATA_DIR: join(root, 'profile') } })
  const page = await app.firstWindow()
  await page.addScriptTag({ content: bundle.outputFiles[0].text })
  for (const zoom of [1, 1.25]) for (const bold of [false, true]) {
    await app.evaluate(({ BrowserWindow }, zoom) => BrowserWindow.getAllWindows()[0].webContents.setZoomFactor(zoom), zoom)
    const documentHtml = sheet(rendered.html, bold)
    await page.evaluate(async html => {
      await storyFit.verifyWordStoryPreviewFit(html, new AbortController().signal)
      document.querySelector('#proof')?.remove()
      const frame = document.createElement('iframe')
      frame.id = 'proof'; frame.style.cssText = 'width:1100px;height:800px;border:0'
      await new Promise(resolve => { frame.onload = resolve; frame.srcdoc = html; document.body.append(frame) })
      await frame.contentDocument.fonts.ready
    }, documentHtml)
    const measured = await page.evaluate(() => {
      const doc = document.querySelector('#proof').contentDocument
      return Array.from(doc.querySelectorAll('[data-word-tab-stops]')).map(p => {
        const box = p.getBoundingClientRect()
        const scale = box.width / parseFloat(doc.defaultView.getComputedStyle(p).width)
        const leader = p.querySelector('[data-word-tab-leader="middleDot"]')
        const target = p.querySelector('[data-word-tab-segment="1"]')
        const rect = target.getBoundingClientRect()
        const anchor = target.getAttribute('data-word-tab-anchor')
        const point = anchor === 'center' ? (rect.left + rect.right) / 2 : anchor === 'end' ? rect.right : rect.left
        const range = doc.createRange()
        range.selectNodeContents(leader)
        const glyphs = range.getBoundingClientRect(), gap = leader.getBoundingClientRect()
        const baseline = element => {
          const marker = doc.createElement('span')
          marker.style.cssText = 'display:inline-block;width:0;height:0;font-size:0;line-height:0;vertical-align:baseline;padding:0;margin:0;border:0'
          element.append(marker)
          try { return marker.getBoundingClientRect().top }
          finally { marker.remove() }
        }
        return { text: leader.textContent, gap: gap.width, glyphs: glyphs.width,
          baselineError: Math.abs(baseline(leader) - baseline(target)) / scale,
          actual: (point - box.left) / scale, stop: Number(target.getAttribute('data-word-tab-stop')) }
      })
    })
    assert.equal(measured.length, 6)
    for (const item of measured) {
      assert(/^\u00b7+$/.test(item.text) && item.gap > 0 && item.glyphs >= item.gap, JSON.stringify(item))
      assert(Math.abs(item.actual - item.stop) <= 1, JSON.stringify(item))
      assert(item.baselineError <= 1, JSON.stringify(item))
    }
    report.checks.push({ name: 'six captured story variants fit at actual loaded-font geometry', zoom, bold, measured })
  }
  await page.screenshot({ path: join(root, 'middle-dot-stories.png') })
  for (const [name, html] of [
    ['missing-middle-dot-glyphs', sheet(rendered.html.map(html =>
      html.replace(/(data-word-tab-leader="middleDot"[^>]*>)[^<]+/g, '$1')))],
    ['drifted-explicit-stop', sheet(rendered.html.map(html =>
      html.replace('grid-template-columns:96px', 'grid-template-columns:112px')))]
  ]) {
    const error = await page.evaluate(async html => {
      try { await storyFit.verifyWordStoryPreviewFit(html, new AbortController().signal); return null }
      catch (error) { return String(error) }
    }, html)
    assert(error && !/TypeError|ReferenceError|not a function/.test(error), `${name}: ${error}`)
    report.checks.push({ name, refused: error })
  }
  report.passed = true
  console.log('PASS: captured story variants, real fonts/zoom and explicit geometry/coverage refusals')
} catch (error) { report.error = String(error); throw error }
finally {
  try { if (app) await closeTestElectronWithoutSaving(app); report.closedNormally = true }
  finally { writeFileSync(join(root, 'report.json'), JSON.stringify(report, null, 2)); console.log(`Artifacts: ${root}`) }
}
