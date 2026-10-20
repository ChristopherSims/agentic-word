// Source-derived bar geometry/ink proof. No PDF, OS settings writes or canonical fixtures.
import assert from 'node:assert/strict'
import { mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import AdmZip from 'adm-zip'
import { build } from 'esbuild'
import { _electron } from 'playwright-core'
import { closeTestElectronWithoutSaving } from './test-electron-close.mjs'

const ROOT = mkdtempSync(join(tmpdir(), 'lexicon-bar-body-tabs-'))
const report = { artifacts: ROOT, checks: [], measurements: [], blocked: [] }
const pass = name => { report.checks.push(name); console.log(`PASS: ${name}`) }
const W = 'http://schemas.openxmlformats.org/wordprocessingml/2006/main'
const R = 'http://schemas.openxmlformats.org/officeDocument/2006/relationships'
const stop = (kind, px, leader) => `<w:tab w:val="${kind}" w:pos="${px * 15}"${leader ? ` w:leader="${leader}"` : ''}/>`
const run = text => `<w:r><w:rPr><w:rFonts w:ascii="Arial" w:hAnsi="Arial"/><w:sz w:val="24"/></w:rPr>${text}</w:r>`
function source(name, definitions, text, { inherited = false, clear = false, settings = 720, extra = '' } = {}) {
  const zip = new AdmZip()
  zip.addFile('[Content_Types].xml', Buffer.from('<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">' +
    '<Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/>' +
    '<Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/>' +
    '<Override PartName="/word/settings.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.settings+xml"/>' +
    (inherited ? '<Override PartName="/word/styles.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.styles+xml"/>' : '') + '</Types>'))
  zip.addFile('_rels/.rels', Buffer.from(`<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="doc" Type="${R}/officeDocument" Target="word/document.xml"/></Relationships>`))
  zip.addFile('word/_rels/document.xml.rels', Buffer.from(`<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="settings" Type="${R}/settings" Target="settings.xml"/>` +
    (inherited ? `<Relationship Id="styles" Type="${R}/styles" Target="styles.xml"/>` : '') + '</Relationships>'))
  zip.addFile('word/settings.xml', Buffer.from(`<w:settings xmlns:w="${W}"><w:defaultTabStop w:val="${settings}"/></w:settings>`))
  if (inherited) zip.addFile('word/styles.xml', Buffer.from(`<w:styles xmlns:w="${W}"><w:style w:type="paragraph" w:styleId="Bars"><w:name w:val="Bars"/><w:pPr><w:tabs>${definitions}</w:tabs></w:pPr></w:style></w:styles>`))
  zip.addFile('word/document.xml', Buffer.from(`<w:document xmlns:w="${W}"><w:body><w:p><w:pPr>` +
    (inherited ? '<w:pStyle w:val="Bars"/>' : '') + extra +
    (!inherited || clear ? `<w:tabs>${clear ? stop('clear', 192) : definitions}</w:tabs>` : '') +
    `</w:pPr>${run(text)}</w:p><w:sectPr><w:pgSz w:w="12240" w:h="15840"/><w:pgMar w:top="1440" w:right="1440" w:bottom="1440" w:left="1440"/></w:sectPr></w:body></w:document>`))
  const bytes = zip.toBuffer()
  writeFileSync(join(ROOT, `${name}.docx`), bytes)
  return bytes
}

let app
try {
  const nodeDir = join(ROOT, 'node')
  await build({ entryPoints: ['src/main/word-fidelity.ts', 'src/main/canonical-model.ts', 'src/main/ooxml/body-tab-decimal-profile.ts'].map(entry => resolve(entry)),
    outdir: nodeDir, outbase: resolve('src'), outExtension: { '.js': '.mjs' }, bundle: true, platform: 'node', format: 'esm',
    external: ['electron', 'better-sqlite3'], logLevel: 'silent',
    banner: { js: "import { createRequire as __createRequire } from 'module'; const require = __createRequire(import.meta.url);" } })
  const { importWordFidelity } = await import(pathToFileURL(join(nodeDir, 'main/word-fidelity.mjs')).href)
  const { canonicalModelHTML } = await import(pathToFileURL(join(nodeDir, 'main/canonical-model.mjs')).href)
  const { readVerifiedBodyTabDecimalProfile } = await import(pathToFileURL(join(nodeDir, 'main/ooxml/body-tab-decimal-profile.mjs')).href)
  const actualProfile = readVerifiedBodyTabDecimalProfile()
  report.actualDecimalCoexistenceProfile = actualProfile
  const cases = [
    { name: 'direct-bar-only', bytes: source('direct-bar-only', stop('bar', 192), '<w:t>Before</w:t>'), bars: [192], targets: [] },
    { name: 'inherited-bars', bytes: source('inherited-bars', stop('bar', 192) + stop('bar', 384), '<w:t>Inherited</w:t>', { inherited: true }), bars: [192, 384], targets: [] },
    { name: 'cleared-inherited-bar', bytes: source('cleared-inherited-bar', stop('bar', 192), '<w:t>Cleared</w:t>', { inherited: true, clear: true }), bars: [], targets: [] },
    { name: 'bar-with-custom-and-default', bytes: source('bar-with-custom-and-default', stop('left', 96) + stop('bar', 384), '<w:t>A</w:t><w:tab/><w:t>B</w:t><w:tab/><w:t>C</w:t>'), bars: [384], targets: [96, 144] }
  ]
  if (actualProfile) cases.push({ name: 'bar-with-verified-decimal',
    bytes: source('bar-with-verified-decimal', stop('bar', 192) + stop('decimal', 288), `<w:t>A</w:t><w:tab/><w:t>12${actualProfile.separator}50</w:t>`),
    bars: [192], targets: [288], separator: actualProfile.separator })
  else report.decimalCoexistenceNotRun = 'Host decimal profile unverified; no fabricated positive profile'
  for (const item of cases) {
    item.model = importWordFidelity(item.bytes)
    item.html = canonicalModelHTML(item.model)
    assert.equal(item.model.content[0].type, 'paragraph')
    assert(item.model.content[0].attrs.wordStyleDisplay.bodyTabDefaults)
    assert(!item.html.includes('data-word-body-tab-bar'))
    writeFileSync(join(ROOT, `${item.name}-model.json`), JSON.stringify(item.model, null, 2))
  }
  assert.deepEqual(cases[1].model.content[0].attrs.wordStyleDisplay.bodyTabs.inheritedStops,
    [{ position: 2880, alignment: 'bar' }, { position: 5760, alignment: 'bar' }])
  assert(!cases[1].model.content[0].attrs.wordParagraphFormat?.tabs)
  assert.equal(cases[2].model.content[0].attrs.wordParagraphFormat.tabs[0].alignment, 'clear')
  pass('actual DOCX import keeps direct, inherited and cleared bars distinct and source-bound, with no bar atoms')
  const bootstrap = join(ROOT, 'bootstrap.cjs')
  writeFileSync(bootstrap, `const {app,BrowserWindow}=require('electron');app.setPath('userData',${JSON.stringify(join(ROOT, 'profile'))});app.whenReady().then(()=>{const w=new BrowserWindow({width:1360,height:900,webPreferences:{sandbox:false}});w.loadURL('about:blank')});`)
  app = await _electron.launch({ executablePath: resolve('node_modules/electron/dist/electron.exe'), args: [bootstrap] })
  const page = await app.firstWindow()
  await page.setContent('<style>body{margin:0;background:white}p{width:624px;white-space:pre-wrap}#surface{width:624px;margin-left:40px}</style><div id="lexicon-print-pages"><div id="surface" class="lexicon-page-content"></div></div>')
  for (const [key, entry] of [['L', 'word-body-tab-layout'], ['C', 'ooxml-layout-canonical'], ['V', 'ooxml-print-validation'], ['T', 'document-pagination']]) {
    const bundle = await build({ entryPoints: [resolve(`src/renderer/utils/${entry}.ts`)], bundle: true, write: false, platform: 'browser', format: 'iife', globalName: key, logLevel: 'silent' })
    await page.addScriptTag({ content: bundle.outputFiles[0].text })
  }
  await page.evaluate(() => { const style = document.createElement('style'); style.textContent = T.DOCUMENT_PREVIEW_CSS; document.head.append(style) })
  const geometry = { version: 1, width: 12240, height: 15840, top: 1440, right: 1440, bottom: 1440, left: 1440, header: 720, footer: 720 }
  async function render(item, zoom = 1, bold = false, overrideDefaults) {
    return page.evaluate(async ({ html, attrs, zoom, bold, geometry, overrideDefaults }) => {
      const variant = document.createElement('div'); variant.innerHTML = html
      for (const p of variant.querySelectorAll('p')) p.style.fontWeight = bold ? 'bold' : 'normal'
      const options = { contentWidthPx: 624, rootStylesChecksum: attrs.wordStyles?.checksum ?? null,
        rootTabDefaults: overrideDefaults ?? attrs.wordBodyTabDefaults, rootDecimalProfile: attrs.wordBodyTabDecimalProfile }
      await document.fonts.ready
      const derived = L.applyWordBodyTabsInHtml(variant.innerHTML, options)
      const holder = document.querySelector('#surface')
      holder.style.transform = `scale(${zoom})`; holder.style.transformOrigin = 'top left'
      holder.innerHTML = derived.html
      await document.fonts.ready
      const p = holder.querySelector('p'), box = p?.getBoundingClientRect(), scale = box ? box.width / 624 : 1
      const bars = [...holder.querySelectorAll('[data-word-body-tab-bar]')].map(rule => {
        const r = rule.getBoundingClientRect()
        return { declared: Number(rule.getAttribute('data-word-body-tab-bar')), x: (r.left - box.left) / scale,
          top: (r.top - box.top) / scale, width: r.width / scale, height: r.height / scale, paragraphHeight: box.height / scale }
      })
      const tabs = [...holder.querySelectorAll('[data-word-tab="true"]')].map(span => {
        const walker = document.createTreeWalker(p, NodeFilter.SHOW_TEXT)
        let node
        while (walker.nextNode()) {
          if (!span.contains(walker.currentNode) && (span.compareDocumentPosition(walker.currentNode) & Node.DOCUMENT_POSITION_FOLLOWING)) { node = walker.currentNode; break }
        }
        const target = Number(span.getAttribute('data-word-body-tab-stop'))
        let point = null
        if (node) {
          const range = document.createRange(), separator = options.rootDecimalProfile?.separator
          const at = separator ? node.textContent.indexOf(separator) : -1
          range.setStart(node, at >= 0 ? at : 0); range.setEnd(node, at >= 0 ? at + 1 : node.textContent.length)
          point = (range.getBoundingClientRect().left - box.left) / scale
        }
        return { target, point }
      })
      const gate = C.canonicalLayoutSections(variant.innerHTML, geometry, attrs.wordSections, undefined, options)
      return { applied: derived.applied, refused: derived.refused, bars, tabs,
        printBlocked: V.layoutWarningsBlockPrint(gate.warnings), warnings: gate.warnings.map(w => w.code) }
    }, { html: item.html, attrs: item.model.attrs, zoom, bold, geometry, overrideDefaults })
  }
  for (const item of cases) for (const zoom of [1, 1.25]) for (const bold of [false, true]) {
    const result = await render(item, zoom, bold)
    report.measurements.push({ name: item.name, zoom, bold, ...result })
    assert.deepEqual(result.refused, [], JSON.stringify(result))
    assert.equal(result.printBlocked, false, JSON.stringify(result))
    assert.deepEqual(result.bars.map(bar => bar.declared), item.bars)
    assert.deepEqual(result.tabs.map(tab => tab.target), item.targets)
    for (const bar of result.bars) {
      assert(Math.abs(bar.x - bar.declared) <= 0.75 && Math.abs(bar.top) <= 0.75)
      assert(Math.abs(bar.width - 1) <= 0.1 && Math.abs(bar.height - bar.paragraphHeight) <= 0.75)
    }
    for (const tab of result.tabs) assert(tab.point !== null && Math.abs(tab.point - tab.target) <= 1.5)
    pass(`${item.name}: actual stamped rule/target geometry and print gate, zoom ${zoom}, ${bold ? 'bold' : 'normal'}`)
  }
  await render(cases[0])
  const box = await page.locator('[data-word-body-tab-bar]').boundingBox()
  const image = await page.screenshot({ clip: { x: Math.floor(box.x) - 2, y: Math.floor(box.y), width: 5, height: Math.floor(box.height) } })
  const ink = await page.evaluate(async base64 => {
    const image = new Image(); image.src = `data:image/png;base64,${base64}`; await image.decode()
    const canvas = document.createElement('canvas'); canvas.width = image.width; canvas.height = image.height
    const ctx = canvas.getContext('2d'); ctx.drawImage(image, 0, 0)
    const pixels = ctx.getImageData(0, 0, canvas.width, canvas.height).data
    let rows = 0
    for (let y = 0; y < canvas.height; y++) {
      let dark = false
      for (let x = 0; x < canvas.width; x++) { const i = (y * canvas.width + x) * 4; if (Math.max(pixels[i], pixels[i + 1], pixels[i + 2]) < 150) dark = true }
      if (dark) rows++
    }
    return { rows, height: canvas.height }
  }, image.toString('base64'))
  assert(ink.rows >= ink.height * 0.8, JSON.stringify(ink))
  report.ink = ink
  writeFileSync(join(ROOT, 'bar-ink.png'), image)
  await page.screenshot({ path: join(ROOT, 'bar-only-print.png') })
  pass('real screenshot pixels prove visible vertical rule ink, not merely a correctly positioned transparent box')
  for (const [name, bytes] of [
    ['outside', source('outside', stop('bar', 700), '<w:t>Outside</w:t>')],
    ['wrapped', source('wrapped', stop('bar', 192), `<w:t>${'Long words '.repeat(100)}</w:t>`)]
  ]) {
    const model = importWordFidelity(bytes)
    const result = await render({ model, html: canonicalModelHTML(model) })
    assert(result.refused.length && result.printBlocked, JSON.stringify(result))
    assert.equal(result.bars.length, 0)
    pass(`${name} bar paragraph refuses geometry and printing without clipping or silently dropping the rule`)
  }
  const other = importWordFidelity(source('other-settings', stop('bar', 192), '<w:t>Other</w:t>', { settings: 960 }))
  const mismatch = await render(cases[0], 1, false, other.attrs.wordBodyTabDefaults)
  assert(mismatch.refused.length && mismatch.printBlocked)
  pass('a different real package settings binding cannot authorize bar-only geometry')
  for (const [name, bytes] of [
    ['heavy', source('heavy', stop('bar', 192, 'heavy'), '<w:t>Heavy</w:t>')],
    ['bidi', source('bidi', stop('bar', 192), '<w:t>Bidi</w:t>', { inherited: true, extra: '<w:bidi/>' })]
  ]) {
    assert.equal(importWordFidelity(bytes).content[0].type, 'wordPreservedBlock')
    pass(`${name} bar-only source stays protected even with zero tab characters`)
  }
  report.passed = true
} catch (error) {
  report.error = String(error)
  if (app) await (await app.firstWindow()).screenshot({ path: join(ROOT, 'failure.png') }).catch(() => {})
  throw error
} finally {
  try { if (app) await closeTestElectronWithoutSaving(app); report.closedNormally = true }
  finally { writeFileSync(join(ROOT, 'report.json'), JSON.stringify(report, null, 2)); console.log(`Artifacts: ${ROOT}`) }
}
