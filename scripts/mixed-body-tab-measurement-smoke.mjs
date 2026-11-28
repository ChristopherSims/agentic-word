// Real Chromium mixed-stop geometry, separate from native DOCX publication.
import { _electron } from 'playwright-core'
import { build } from 'esbuild'
import { mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import assert from 'node:assert/strict'
import { closeTestElectronWithoutSaving } from './test-electron-close.mjs'
import { assertUnderscoreTabInk } from './test-body-tab-ink.mjs'

const patterns = process.argv.includes('--patterns')
const underscore = process.argv.includes('--underscore')
const dot = process.argv.includes('--dot') || patterns || underscore
const root = mkdtempSync(join(tmpdir(), underscore ? 'lexicon-underscore-leader-measurement-' : patterns ? 'lexicon-pattern-leader-measurement-'
  : dot ? 'lexicon-dot-leader-measurement-' : 'lexicon-mixed-tab-measurement-'))
const bootstrap = join(root, 'bootstrap.cjs')
writeFileSync(bootstrap, `
const {app,BrowserWindow}=require('electron')
require('fs').mkdirSync(process.env.LEXICON_USER_DATA_DIR,{recursive:true})
app.setPath('userData',process.env.LEXICON_USER_DATA_DIR)
app.whenReady().then(()=>{
 const window=new BrowserWindow({width:1200,height:800,show:true,webPreferences:{
  nodeIntegration:false,contextIsolation:true,backgroundThrottling:false}})
 window.loadURL('data:text/html,<html><body></body></html>')
})
app.on('window-all-closed',()=>app.quit())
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
  await page.setContent(`<style>body{font:16px Arial}p{width:624px;margin:0;white-space:pre-wrap}
    .tiptap{margin-left:200px}span[data-word-tab="true"]{display:inline-block;white-space:pre;overflow:hidden;width:0}
    </style><div class="tiptap lexicon-paginated-editor"></div>`)
  await page.addScriptTag({ content: bundle.outputFiles[0].text })
  await page.evaluate(() => {
    const style = document.createElement('style')
    style.textContent = bodyTabGeometry.WORD_BODY_TAB_LEADER_CSS
    document.head.append(style)
  })
  async function check(definitions, pieces, targets, { bold = false, zoom = 1, refuse = false, name = 'mixed' } = {}) {
    const result = await page.evaluate(async ({ definitions, pieces, targets, bold, zoom }) => {
      await document.fonts.ready
      const holder = document.querySelector('.tiptap')
      holder.style.transform = `scale(${zoom})`
      holder.style.transformOrigin = 'top left'
      const p = document.createElement('p')
      // Pin the fixture font on the paragraph so the isolated print probe
      // does not inherit its production default instead of this Arial test.
      p.style.font = '16px Arial'
      p.style.fontWeight = bold ? 'bold' : 'normal'
      p.setAttribute('data-word-format', JSON.stringify({ version: 1,
        tabs: definitions.map(([px, alignment, leader]) =>
          ({ position: px * 15, alignment, ...(leader ? { leader } : {}) })) }))
      p.innerHTML = pieces.join('<span data-word-tab="true">\t</span>')
      const input = p.outerHTML
      const derived = bodyTabGeometry.applyWordBodyTabsInHtml(input, { contentWidthPx: 624 })
      holder.innerHTML = derived.html
      let rendered = holder.querySelector('p')
      const box = rendered.getBoundingClientRect()
      const readTargets = () => targets.map(([word, kind]) => {
        const walker = document.createTreeWalker(rendered, NodeFilter.SHOW_TEXT)
        while (walker.nextNode()) {
          const at = walker.currentNode.textContent.indexOf(word)
          if (at < 0) continue
          const range = document.createRange()
          range.setStart(walker.currentNode, at); range.setEnd(walker.currentNode, at + word.length)
          const r = range.getBoundingClientRect()
          const point = kind === 'center' ? (r.left + r.right) / 2 : r[kind]
          return (point - box.left) / (box.width / 624)
        }
        return null
      })
      const actual = readTargets()
      const readPaint = () => Array.from(rendered.querySelectorAll('span[data-word-tab="true"]')).map(span => {
        const run = span.querySelector('[data-word-body-tab-leader-run]')
        let baselineErrorPx = null
        if (span.hasAttribute('data-word-body-tab-leader')) {
          const referenceRange = document.createRange()
          referenceRange.selectNodeContents(rendered.firstChild)
          const reference = referenceRange.getBoundingClientRect()
          let top, bottom
          if (run) {
            const range = document.createRange()
            range.selectNodeContents(run)
            const rect = range.getBoundingClientRect()
            top = rect.top; bottom = rect.bottom
          } else {
            const css = getComputedStyle(span, '::after')
            const probe = document.createElement('span')
            probe.style.cssText = 'all:initial;position:fixed;left:0;top:0;visibility:hidden;display:inline-block;white-space:pre'
            for (const key of ['font', 'fontStyle', 'fontWeight', 'fontSize', 'fontFamily', 'fontStretch',
              'lineHeight', 'letterSpacing', 'fontKerning', 'fontFeatureSettings',
              'fontVariationSettings', 'fontVariantCaps', 'fontStretch']) probe.style[key] = css[key]
            probe.textContent = { dot: '.', hyphen: '-', middleDot: '\u00b7', underscore: '_' }[
              span.getAttribute('data-word-body-tab-leader')]
            document.body.append(probe)
            try {
              const range = document.createRange()
              range.selectNodeContents(probe)
              const rect = range.getBoundingClientRect()
              const origin = probe.getBoundingClientRect()
              const scale = box.width / 624
              const offset = parseFloat(css.top)
              top = span.getBoundingClientRect().top + (offset + rect.top - origin.top) * scale
              bottom = span.getBoundingClientRect().top + (offset + rect.bottom - origin.top) * scale
            } finally { probe.remove() }
          }
          baselineErrorPx = Math.max(Math.abs(top - reference.top), Math.abs(bottom - reference.bottom)) / (box.width / 624)
        }
        return {
          kind: span.getAttribute('data-word-body-tab-leader'),
          count: Number(span.getAttribute('data-word-body-tab-leader-glyphs')),
          text: run?.textContent ?? span.getAttribute('data-word-body-tab-leader-text') ?? '',
          clipping: getComputedStyle(span).overflowX,
          positioned: getComputedStyle(span).position,
          runPositioned: run ? getComputedStyle(run).position : getComputedStyle(span, '::after').position,
          pseudoContent: run ? null : getComputedStyle(span, '::after').content,
          baselineErrorPx,
          width: span.getBoundingClientRect().width / (box.width / 624)
        }
      })
      const paint = readPaint()
      let live = null, liveActual = null, liveRepeat = null
      if (derived.applied === 1 && derived.refused.length === 0) {
        // Print copies own extra glyph children. Live ProseMirror atoms do not:
        // measure pristine canonical spans, then apply the live decoration contract.
        holder.innerHTML = input
        rendered = holder.querySelector('p')
        const sequence = definitions.map(([stopPx, alignment, leader]) =>
          ({ stopPx, alignment, ...(leader ? { leader } : {}) }))
          .sort((a, b) => a.stopPx - b.stopPx)
        live = bodyTabGeometry.measureWordBodyTabParagraph(rendered, sequence.map(stop => stop.stopPx), { stops: sequence })
        const stampLive = measurement => {
          Array.from(rendered.querySelectorAll('span[data-word-tab="true"]')).forEach((span, index) => {
            const leader = measurement.leaders?.[index]
            if (!leader) return
            span.style.cssText = bodyTabGeometry.wordBodyTabLeaderSpanCss(measurement.widthsPx[index], leader.inkDescentPx)
            span.style.setProperty('--word-body-tab-leader-baseline', `${leader.baselineOffsetPx}px`)
            if (leader.inkDescentPx > 0) {
              span.style.setProperty('--word-body-tab-leader-ink', `${leader.inkDescentPx}px`)
              span.setAttribute('data-word-body-tab-leader-ink', String(leader.inkDescentPx))
            }
            span.setAttribute('data-word-body-tab-leader', leader.kind)
            span.setAttribute('data-word-body-tab-leader-glyphs', String(leader.glyphs))
            span.setAttribute('data-word-body-tab-leader-baseline', String(leader.baselineOffsetPx))
            span.setAttribute('data-word-body-tab-leader-text',
              { dot: '.', hyphen: '-', middleDot: '\u00b7', underscore: '_' }[leader.kind].repeat(leader.glyphs))
          })
        }
        if (live.ok) {
          stampLive(live)
          liveRepeat = bodyTabGeometry.measureWordBodyTabParagraph(rendered,
            sequence.map(stop => stop.stopPx), { stops: sequence })
          if (liveRepeat.ok) stampLive(liveRepeat)
        }
        liveActual = readTargets()
      }
      return { derived, actual, live, liveActual, liveRepeat, paint, livePaint: readPaint(),
        inputUnchanged: p.outerHTML === input }
    }, { definitions, pieces, targets, bold, zoom })
    report.checks.push({ name, bold, zoom, ...result })
    assert(result.inputUnchanged)
    if (refuse) {
      assert.equal(result.derived.applied, 0, JSON.stringify(result))
      assert.equal(result.derived.refused.length, 1, JSON.stringify(result))
    } else {
      assert.equal(result.derived.applied, 1, JSON.stringify(result))
      assert.equal(result.derived.refused.length, 0, JSON.stringify(result))
      assert.equal(result.live?.ok, true, JSON.stringify(result))
      assert.equal(result.liveRepeat?.ok, true, JSON.stringify(result))
      targets.forEach(([, , expected], i) => assert(result.actual[i] !== null &&
        Math.abs(result.actual[i] - expected) <= 1 && result.liveActual[i] !== null &&
        Math.abs(result.liveActual[i] - expected) <= 1, JSON.stringify(result)))
      for (const entries of [result.paint, result.livePaint]) entries.forEach((entry, index) => {
        const used = result.live?.stopsPx?.[index]
        const kind = definitions.find(([position]) => position === used)?.[2]
        const glyph = { dot: '.', hyphen: '-', middleDot: '\u00b7', underscore: '_' }[kind]
        const expected = Boolean(glyph) && entry.width > 0.5
        if (expected) {
          assert.equal(entry.kind, kind, JSON.stringify(result))
          assert(entry.count > 0 && entry.text === glyph.repeat(entry.count), JSON.stringify(result))
          assert.equal(entry.clipping, 'hidden')
          assert.equal(entry.positioned, 'relative')
          assert.equal(entry.runPositioned, 'absolute')
          assert(entry.baselineErrorPx <= 0.75, JSON.stringify(result))
          if (entry.pseudoContent !== null) assert.equal(entry.pseudoContent, `"${entry.text}"`)
        } else assert.equal(entry.kind, null, JSON.stringify(result))
      })
      if (underscore) {
        report.checks.at(-1).ink = await assertUnderscoreTabInk(page, '.tiptap span[data-word-tab="true"]')
        const liveHtml = await page.locator('.tiptap').innerHTML()
        await page.locator('.tiptap').evaluate((element, html) => { element.innerHTML = html }, result.derived.html)
        try {
          report.checks.at(-1).printInk = await assertUnderscoreTabInk(page, '.tiptap span[data-word-tab="true"]')
        } finally {
          await page.locator('.tiptap').evaluate((element, html) => { element.innerHTML = html }, liveHtml)
        }
      }
    }
  }
  const definitions = [[96, 'left', underscore ? 'underscore' : patterns ? 'hyphen' : dot ? 'dot' : undefined],
    [288, 'center', underscore ? 'underscore' : patterns ? 'middleDot' : dot ? 'dot' : undefined],
    [480, 'right', underscore ? 'underscore' : patterns ? 'hyphen' : dot ? 'dot' : undefined]]
  const pieces = ['Before', 'Left', 'Center', 'Right']
  const targets = [['Left', 'left', 96], ['Center', 'center', 288], ['Right', 'right', 480]]
  for (const zoom of [1, 1.25]) for (const bold of [false, true]) await check(definitions, pieces, targets, { bold, zoom })
  await page.screenshot({ path: join(root, 'mixed-stops.png') })
  await check(underscore ? [[480, 'right', 'middleDot'], [96, 'left', 'underscore'], [288, 'center', 'hyphen']]
    : [[480, 'right'], [96, 'left'], [288, 'center']], pieces, targets, { name: 'sorting-preserves-kind-position-pairs' })
  await check([[24, 'left', underscore ? 'underscore' : patterns ? 'hyphen' : undefined],
    [192, 'center', underscore ? 'underscore' : patterns ? 'middleDot' : undefined],
    [384, 'right', underscore ? 'underscore' : patterns ? 'hyphen' : undefined]], ['Before', 'Center', 'Right'],
    [['Center', 'center', 192], ['Right', 'right', 384]], { name: 'passed-stop-is-not-tab-ordinal' })
  await check([[96, 'center', underscore ? 'underscore' : patterns ? 'hyphen' : dot ? 'dot' : undefined], [384, 'right']],
    ['Before', 'Unfitting trailing text'], [],
    { name: 'no-skip-to-later-fitting-kind', refuse: true })
  await check([[96, 'left', underscore ? 'underscore' : patterns ? 'middleDot' : dot ? 'dot' : undefined],
    [576, 'center', underscore ? 'underscore' : patterns ? 'hyphen' : dot ? 'dot' : undefined]],
    ['Before', 'Left', 'Long trailing segment'], [],
    { name: 'right-edge-overflow', refuse: true })
  await check([[96, 'left'], [288, 'decimal']], ['Before', 'After'], [],
    { name: 'unsupported-kind-mixture', refuse: true })
  if (dot) {
    await check([[96, 'left', 'dot'], [288, 'center'], [480, 'right', 'dot']], pieces, targets,
      { name: 'mixed-dot-and-no-leader' })
    await check([[96, 'left', 'dot'], [288, 'center', 'wave']], ['Before', 'After'], [],
      { name: 'unsupported-leader-mixture', refuse: true })
    await check([[96, 'left', underscore ? 'underscore' : 'dot']], ['Before', 'Words '.repeat(30)], [],
      { name: `${underscore ? 'underscore' : 'dot'}-led-left-wrap-refuses`, refuse: true })
  }
  if (patterns || underscore) for (const kind of ['left', 'center', 'right']) for (const leader of underscore ? ['underscore'] : ['hyphen', 'middleDot']) {
    await check([[192, kind, leader]], ['Before', 'After'], [['After', kind, 192]],
      { name: `${leader}-${kind}` })
  }
  if (underscore) {
    const selector = '.tiptap span[data-word-tab="true"]'
    const first = page.locator(`${selector}[data-word-body-tab-leader="underscore"]`).first()
    const text = await first.getAttribute('data-word-body-tab-leader-text')
    await first.evaluate(element => element.setAttribute('data-word-body-tab-leader-text', ''))
    try {
      await assert.rejects(() => assertUnderscoreTabInk(page, selector), /not visibly painted/)
      report.inkNegativeControl = 'Missing underscore paint rejected despite unchanged gap geometry'
    } finally {
      await first.evaluate((element, text) => element.setAttribute('data-word-body-tab-leader-text', text), text)
    }
  }
  report.passed = true
  console.log('PASS: mixed fonts/scales, paired sorting, passed-stop selection and bounded refusals')
} catch (error) {
  report.error = String(error)
  throw error
} finally {
  try { if (app) await closeTestElectronWithoutSaving(app); report.closedNormally = true }
  finally { writeFileSync(join(root, 'report.json'), JSON.stringify(report, null, 2)); console.log(`Artifacts: ${root}`) }
}
