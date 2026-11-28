// Real Chromium proof of the bounded heavy solid-rule policy, not Word parity.
import { _electron } from 'playwright-core'
import { build } from 'esbuild'
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { assertHeavyTabInk } from './test-body-tab-ink.mjs'
import { closeTestElectronWithoutSaving } from './test-electron-close.mjs'

mkdirSync(resolve('tmp'), { recursive: true })
const root = mkdtempSync(resolve('tmp/body-heavy-measurement-'))
const bootstrap = join(root, 'bootstrap.cjs')
writeFileSync(bootstrap, `
const { app, BrowserWindow } = require('electron')
app.setPath('userData', process.env.LEXICON_USER_DATA_DIR)
app.whenReady().then(() => new BrowserWindow({ width:1200, height:800,
  webPreferences:{contextIsolation:true,nodeIntegration:false} }).loadURL('data:text/html,<html></html>'))
app.on('window-all-closed', () => app.quit())
`)
const bundle = await build({ entryPoints: [resolve('src/renderer/utils/word-body-tab-layout.ts')],
  bundle: true, write: false, platform: 'browser', format: 'iife', globalName: 'tabs' })
const report = { artifacts: root, wordParityVerified: false, checks: [] }
let app
try {
  app = await _electron.launch({ executablePath: resolve('node_modules/electron/dist/electron.exe'),
    args: [bootstrap], env: { ...process.env, LEXICON_USER_DATA_DIR: join(root, 'profile') } })
  const page = await app.firstWindow()
  await page.setContent('<style>body{background:white;color:black}p{width:624px;margin:0;white-space:pre-wrap}</style><main></main>')
  await page.addScriptTag({ content: bundle.outputFiles[0].text })
  await page.evaluate(() => {
    const style = document.createElement('style')
    style.textContent = tabs.WORD_BODY_TAB_LEADER_CSS
    document.head.append(style)
  })
  for (const font of ['Arial', 'Times New Roman']) for (const weight of [400, 700]) for (const zoom of [1, 1.25]) {
    const result = await page.evaluate(async ({ font, weight, zoom }) => {
      document.body.style.font = `${weight} 16px "${font}"`
      await document.fonts.ready
      const holder = document.querySelector('main')
      holder.style.cssText = `transform:scale(${zoom});transform-origin:top left;margin:100px`
      const stops = [[96, 'left'], [288, 'center'], [480, 'right']].map(([stopPx, alignment]) =>
        ({ stopPx, alignment, leader: 'heavy' }))
      const p = document.createElement('p')
      p.style.font = `${weight} 16px "${font}"`
      p.setAttribute('data-word-format', JSON.stringify({ version: 1, tabs: stops.map(stop =>
        ({ position: stop.stopPx * 15, alignment: stop.alignment, leader: 'heavy' })) }))
      p.innerHTML = ['Before', 'Left', 'Center', 'Right'].join('<span data-word-tab="true">\t</span>')
      const canonical = p.outerHTML
      const derived = tabs.applyWordBodyTabsInHtml(canonical, { contentWidthPx: 624 })
      holder.innerHTML = canonical
      const live = holder.querySelector('p')
      const measured = tabs.measureWordBodyTabParagraph(live, [96, 288, 480], { stops })
      if (!measured.ok) return { derived, measured }
      for (const [i, span] of [...live.querySelectorAll('[data-word-tab]')].entries()) {
        span.style.cssText = tabs.wordBodyTabLeaderSpanCss(measured.widthsPx[i])
        span.setAttribute('data-word-body-tab-leader', 'heavy')
        // A zero-size inline marker exposes the ACTUAL neighboring text
        // baseline. It is test DOM only, never canonical editor content.
        const baseline = document.createElement('i')
        baseline.style.cssText = 'display:inline-block;width:0;height:0;padding:0;margin:0'
        span.after(baseline)
        if (Math.abs(span.getBoundingClientRect().bottom - baseline.getBoundingClientRect().top) > 0.1) {
          throw new Error('Heavy gap does not share the text baseline')
        }
      }
      const positions = () => {
        const paragraph = holder.querySelector('p'), box = paragraph.getBoundingClientRect()
        return [['Left', 'left', 96], ['Center', 'center', 288], ['Right', 'right', 480]].every(([word, kind, expected]) => {
          const walker = document.createTreeWalker(paragraph, NodeFilter.SHOW_TEXT)
          while (walker.nextNode()) {
            if (walker.currentNode.textContent !== word) continue
            const range = document.createRange()
            range.selectNodeContents(walker.currentNode)
            const r = range.getBoundingClientRect()
            const point = kind === 'center' ? (r.left + r.right) / 2 : r[kind]
            return Math.abs((point - box.left) / (box.width / 624) - expected) < 0.75
          }
          return false
        })
      }
      const livePositions = positions()
      const liveHtml = holder.innerHTML
      holder.innerHTML = derived.html
      const printPositions = positions()
      const printBaselines = [...holder.querySelectorAll('[data-word-tab]')].every(span => {
        const rule = span.querySelector('[data-word-body-tab-leader-run]')
        return rule.textContent === '' && Math.abs(rule.getBoundingClientRect().bottom - span.getBoundingClientRect().bottom) < 0.1
      })
      holder.innerHTML = liveHtml
      return { derived, measured, livePositions, printPositions, printBaselines, canonicalUnchanged: p.outerHTML === canonical }
    }, { font, weight, zoom })
    assert.equal(result.derived.applied, 1, JSON.stringify(result))
assert(result.measured.ok && result.livePositions && result.printPositions && result.printBaselines && result.canonicalUnchanged, JSON.stringify(result))
    const liveInk = await assertHeavyTabInk(page, 'main [data-word-tab]')
    const liveHtml = await page.locator('main').innerHTML()
    await page.locator('main').evaluate((node, html) => { node.innerHTML = html }, result.derived.html)
    const printInk = await assertHeavyTabInk(page, 'main [data-word-tab]')
    await page.screenshot({ path: join(root, `heavy-${font}-${weight}-${zoom}.png`) })
    await page.locator('main').evaluate((node, html) => { node.innerHTML = html }, liveHtml)
    report.checks.push({ font, weight, zoom, liveInk, printInk, ...result })
  }
  await page.addStyleTag({ content: '[data-word-body-tab-leader="heavy"]::after{background:transparent!important}' })
  await assert.rejects(() => assertHeavyTabInk(page, 'main [data-word-tab]'), /not visibly continuous/)
  report.negativeControl = 'Missing rule paint rejected with unchanged gap geometry'
  report.passed = true
  console.log('PASS: real font/weight/zoom geometry, baseline, live/print thick continuous ink and negative control')
} catch (error) {
  report.error = String(error)
  throw error
} finally {
  try { if (app) await closeTestElectronWithoutSaving(app); report.closedNormally = true }
  finally { writeFileSync(join(root, 'report.json'), JSON.stringify(report, null, 2)); console.log(`Artifacts: ${root}`) }
}
