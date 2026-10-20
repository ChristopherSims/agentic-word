// Real Chromium geometry only; not a substitute for the full editor/DOCX proof.
import { _electron } from 'playwright-core'
import { build } from 'esbuild'
import { mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import assert from 'node:assert/strict'
import { closeTestElectronWithoutSaving } from './test-electron-close.mjs'

const right = process.argv.includes('--right')
const center = process.argv.includes('--center')
assert(!(right && center), 'Choose one tab alignment')
const aligned = right || center
const alignment = center ? 'center' : right ? 'right' : 'left'
const root = mkdtempSync(join(tmpdir(), aligned ? `lexicon-${alignment}-tab-measurement-` : 'lexicon-body-tab-measurement-'))
const bootstrap = join(root, 'bootstrap.cjs')
writeFileSync(bootstrap, `
const { app, BrowserWindow } = require('electron')
require('fs').mkdirSync(process.env.LEXICON_USER_DATA_DIR, { recursive: true })
app.setPath('userData', process.env.LEXICON_USER_DATA_DIR)
app.whenReady().then(() => {
  const window = new BrowserWindow({ width: 1200, height: 800, show: true,
    webPreferences: { nodeIntegration: false, contextIsolation: true, backgroundThrottling: false } })
  window.loadURL('data:text/html,<html><body></body></html>')
})
app.on('window-all-closed', () => app.quit())
`)
const bundle = await build({
  entryPoints: [resolve('src/renderer/utils/word-body-tab-layout.ts')],
  bundle: true, write: false, platform: 'browser', format: 'iife', globalName: 'bodyTabGeometry'
})
const report = { artifacts: root, kind: 'Real Chromium geometry, not native DOCX publication', checks: [] }
let app
try {
  app = await _electron.launch({
    executablePath: resolve('node_modules/electron/dist/electron.exe'), args: [bootstrap],
    env: { ...process.env, LEXICON_USER_DATA_DIR: join(root, 'profile') }
  })
  const page = await app.firstWindow()
  await page.setContent(`<style>
    body { font:16px Arial; } p { width:624px; margin:0; white-space:pre-wrap; }
    .tiptap { margin-left:200px; }
    span[data-word-tab="true"] { display:inline-block; white-space:pre; overflow:hidden; width:0; }
  </style><div class="tiptap lexicon-paginated-editor"></div>`)
  await page.addScriptTag({ content: bundle.outputFiles[0].text })
  for (const zoom of [1, 1.25]) for (const bold of [false, true]) {
    const result = await page.evaluate(async ({ bold, zoom, right, center, alignment, aligned }) => {
      await document.fonts.ready
      const holder = document.querySelector('.tiptap')
      holder.style.transform = `scale(${zoom})`
      holder.style.transformOrigin = 'top left'
      const format = { version: 1, tabs: [
        { alignment, position: aligned ? 2880 : 1440 },
        { alignment, position: aligned ? 5760 : 2880 }
      ] }
      let paragraph = document.createElement('p')
      paragraph.setAttribute('data-word-format', JSON.stringify(format))
      paragraph.innerHTML = `Before<span data-word-tab="true">\t</span>After<span data-word-tab="true">\t</span>Tail`
      paragraph.style.fontWeight = bold ? 'bold' : 'normal'
      holder.replaceChildren(paragraph)
      let measured
      if (aligned) {
        const derived = bodyTabGeometry.applyWordBodyTabsInHtml(paragraph.outerHTML, { contentWidthPx: 624 })
        holder.innerHTML = derived.html
        paragraph = holder.querySelector('p')
        const live = bodyTabGeometry.measureWordBodyTabParagraph(paragraph, [192, 384], { alignment })
        measured = { ok: derived.applied === 1 && derived.refused.length === 0 && live.ok, derived, live }
      } else {
        const stops = bodyTabGeometry.wordBodyTabStopsPx(format)
        if (!stops.ok) throw new Error(JSON.stringify(stops))
        measured = bodyTabGeometry.measureWordBodyTabParagraph(paragraph, stops.stopsPx, { contentWidthPx: 624 })
      }
      const textLeft = word => {
        const walker = document.createTreeWalker(paragraph, NodeFilter.SHOW_TEXT)
        while (walker.nextNode()) {
          if (!walker.currentNode.textContent.includes(word)) continue
          const range = document.createRange()
          range.selectNodeContents(walker.currentNode)
          const rect = range.getBoundingClientRect()
          return center && word !== 'Before' ? (rect.left + rect.right) / 2
            : rect[right && word !== 'Before' ? 'right' : 'left']
        }
        throw new Error(`Missing ${word}`)
      }
      return { measured, first: textLeft('After') - textLeft('Before'), second: textLeft('Tail') - textLeft('Before') }
    }, { bold, zoom, right, center, alignment, aligned })
    report.checks.push({ bold, zoom, ...result })
    assert.equal(result.measured.ok, true, JSON.stringify(result))
    assert(Math.abs(result.first / zoom - (aligned ? 192 : 96)) <= 1, JSON.stringify(result))
    assert(Math.abs(result.second / zoom - (aligned ? 384 : 192)) <= 1, JSON.stringify(result))
  }
  await page.screenshot({ path: join(root, 'measured-tabs.png') })
  if (aligned) {
    for (const mixed of [false, true]) {
      const refused = await page.evaluate(({ mixed, alignment }) => {
        const p = document.createElement('p')
        p.setAttribute('data-word-format', JSON.stringify({ version: 1, tabs: [
          { alignment: mixed ? 'decimal' : alignment, position: 1440 },
          { alignment, position: 5760 }
        ] }))
        p.innerHTML = 'Before<span data-word-tab="true">\t</span>Unfitting trailing text'
        return bodyTabGeometry.applyWordBodyTabsInHtml(p.outerHTML, { contentWidthPx: 624 })
      }, { mixed, alignment })
      report.checks.push({ mixed, refused })
      assert.equal(refused.applied, 0, JSON.stringify(refused))
      assert.equal(refused.refused.length, 1, JSON.stringify(refused))
    }
    if (center) {
      const refused = await page.evaluate(() => {
        const p = document.createElement('p')
        p.setAttribute('data-word-format', JSON.stringify({ version: 1, tabs: [{ alignment: 'center', position: 8640 }] }))
        p.innerHTML = 'Before<span data-word-tab="true">\t</span>Long trailing segment'
        return bodyTabGeometry.applyWordBodyTabsInHtml(p.outerHTML, { contentWidthPx: 624 })
      })
      report.checks.push({ rightEdgeOverflow: refused })
      assert.equal(refused.applied, 0, JSON.stringify(refused))
      assert.equal(refused.refused.length, 1, JSON.stringify(refused))
    }
  } else {
    const staleWidth = await page.evaluate(() => {
      const holder = document.querySelector('.tiptap')
      holder.style.transform = 'none'
      const p = document.createElement('p')
      p.innerHTML = `${'x '.repeat(49)}x<span data-word-tab="true">\t</span>Tail`
      holder.replaceChildren(p)
      p.querySelector('span').style.cssText = bodyTabGeometry.wordBodyTabSpanCss(80)
      return bodyTabGeometry.measureWordBodyTabParagraph(p, [96, 192])
    })
    report.checks.push({ staleWidth })
    assert.deepEqual(staleWidth, { ok: false, reason: 'out-of-stops' },
      'An old decorated gap must not wrap a tab onto a new line and hide exhausted stops')
  }
  report.passed = true
  console.log(aligned
    ? `PASS: ${alignment} segments, real zoom/font geometry and bounded overflow/mixed-stop refusal`
    : 'PASS: normal/bold stops at 100%/125% zoom and stale-gap overflow refusal')
} catch (error) {
  report.error = String(error)
  throw error
} finally {
  try { if (app) await closeTestElectronWithoutSaving(app); report.closedNormally = true }
  finally { writeFileSync(join(root, 'report.json'), JSON.stringify(report, null, 2)); console.log(`Artifacts: ${root}`) }
}
