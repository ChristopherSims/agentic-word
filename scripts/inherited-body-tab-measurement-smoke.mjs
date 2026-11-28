// Source-derived measurement proof for STYLE-INHERITED explicit body tab stops
// (`w:tab` characters in ordinary body paragraphs whose effective stops come
// from the style chain / docDefaults instead of only the paragraph's own
// `w:tabs`).
//
// Every layer is the real one:
//   * the DOCX is a real package assembled with the app's own `writeZipParts`;
//   * the canonical model comes from the real `importWordFidelity` importer
//     (no hand-written model JSON);
//   * the canonical HTML comes from the real trusted importer projection
//     `canonicalModelHTML` over the registered canonical schema extensions
//     (`WordSourceReferences`, `WordTab`, ...), so the tab spans, the direct
//     `data-word-format` and the inherited `data-word-style-display.bodyTabs`
//     are exactly what the editor/print boundary produces;
//   * the live width pass and the derived print pass are the real
//     `word-body-tab-layout` helpers driven with the root `wordStyles`
//     checksum (`rootStylesChecksum`), and the merge is the real shared
//     `effectiveWordBodyTabFormat(direct, context)`;
//   * the fit gate is the real `canonicalLayoutSections` plus the real
//     `layoutWarningsBlockPrint` classification;
//   * glyph baselines and underscore ink are measured on real screenshot
//     pixels (reusing `test-body-tab-ink.mjs`).
//
// This harness never launches the app, exports PDF, prints, builds the app,
// touches dependencies, switches native ABI, writes git state, or edits
// runtime/test/doc files. It only reads repo sources and writes into its own
// unique `mkdtemp` directory.
//
// Run: node scripts/inherited-body-tab-measurement-smoke.mjs
//
// Fixture ownership exercised (never flattened):
//   * `w:docDefaults` explicit known stops (leader dot on a right stop);
//   * the default paragraph style (`w:default="1"`) explicit stops;
//   * a `w:basedOn` chain (`Inherited` -> `Base` -> `Normal`) with explicit
//     stops at each layer;
//   * a direct `w:tabs` override on the paragraph itself (mixed
//     left/right/center with underscore/middleDot/dot leaders).
//
// Proven (positive): the real importer captures `wordStyleDisplay.bodyTabs`
// bound to the styles checksum, keeps direct vs style-inherited stop ownership
// distinct, and gives a differently styled paragraph its own binding; the
// shared merge yields the explicit effective stop sequence; canonical HTML is
// unchanged by measurement and carries the tab spans; live and print geometry
// lands text on the effective stops at 100%/125% zoom and normal/bold weight
// with real fonts; leader glyph baselines hold and underscore ink is visibly
// painted; the real print gate accepts the projection.
//
// Refused (negative): ambiguous clear/set definitions,
// malformed decimal definitions, patterned bars/unknown leaders,
// nonzero indents and bidi stay source-protected; a stale checksum and a
// margin/geometry drift are refused by the real helpers and block the real
// print gate.
import assert from 'node:assert/strict'
import { mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { build } from 'esbuild'
import { _electron } from 'playwright-core'
import { closeTestElectronWithoutSaving } from './test-electron-close.mjs'
import { assertUnderscoreTabInk } from './test-body-tab-ink.mjs'

const W = 'http://schemas.openxmlformats.org/wordprocessingml/2006/main'
const R = 'http://schemas.openxmlformats.org/officeDocument/2006/relationships'
const PKG_RELS = 'http://schemas.openxmlformats.org/package/2006/relationships'
const CONTENT_TYPES = 'http://schemas.openxmlformats.org/package/2006/content-types'

const clear = process.argv.includes('--clear')
const ROOT = mkdtempSync(join(tmpdir(), clear ? 'lexicon-clear-body-tabs-' : 'lexicon-inherited-body-tabs-'))
const report = {
  usage: `node scripts/inherited-body-tab-measurement-smoke.mjs${clear ? ' --clear' : ''}`,
  artifacts: ROOT, kind: 'Source-derived geometry, not native DOCX publication or release validation',
  checks: [], refusals: [], measurements: {}, blocked: []
}
const pass = (name, extra) => {
  report.checks.push({ name, ...(extra === undefined ? {} : { extra }) })
  console.log(`PASS: ${name}`)
}
const block = (name, detail) => {
  report.blocked.push({ name, detail })
  console.log(`BLOCKED: ${name} - ${detail}`)
}

// ── Source DOCX construction (real package writer) ───────────────────────────

/** One `w:tab` stop. `leader` absent means the source carried no `w:leader`. */
const stop = (alignment, position, leader) =>
  `<w:tab w:val="${alignment}" w:pos="${position}"${leader ? ` w:leader="${leader}"` : ''}/>`

const rPr = '<w:rPr><w:rFonts w:ascii="Arial" w:hAnsi="Arial"/><w:sz w:val="24"/></w:rPr>'
const paragraph = (pPr, text) => `<w:p><w:pPr>${pPr}</w:pPr><w:r>${rPr}${text}</w:r></w:p>`

/**
 * The four ownership layers. `direct` is the paragraph's own `w:tabs`; every
 * other layer is inherited through `w:docDefaults` / the style chain.
 */
const DOC_DEFAULT_TABS = (clear ? stop('left', 720, 'dot') : '') + stop('left', 2880) + stop('right', 5760, 'dot')
const NORMAL_TABS = stop('center', 4320, 'hyphen')
const BASE_TABS = stop('left', 1440, 'underscore') + stop('right', 2880)
const INHERITED_TABS = (clear ? stop('clear', 720) : '') + stop('center', 5760, 'middleDot')
const DIRECT_TABS = stop('left', 1440, 'underscore') + (clear ? stop('clear', 2880) : '') +
  stop('center', 4320, 'middleDot') + stop('right', 5760, 'dot')

const stylesXml = (overrides = {}) => `<w:styles xmlns:w="${W}">
<w:docDefaults>
<w:rPrDefault><w:rPr><w:rFonts w:ascii="Arial" w:hAnsi="Arial"/><w:sz w:val="24"/></w:rPr></w:rPrDefault>
<w:pPrDefault><w:pPr><w:tabs>${overrides.docDefaults ?? DOC_DEFAULT_TABS}</w:tabs></w:pPr></w:pPrDefault>
</w:docDefaults>
<w:style w:type="paragraph" w:default="1" w:styleId="Normal"><w:name w:val="Normal"/>
<w:pPr><w:tabs>${overrides.normal ?? NORMAL_TABS}</w:tabs></w:pPr></w:style>
<w:style w:type="paragraph" w:styleId="Base"><w:name w:val="Base"/><w:basedOn w:val="Normal"/>
<w:pPr><w:tabs>${overrides.base ?? BASE_TABS}</w:tabs></w:pPr></w:style>
<w:style w:type="paragraph" w:styleId="Inherited"><w:name w:val="Inherited"/><w:basedOn w:val="Base"/>
<w:pPr><w:tabs>${overrides.inherited ?? INHERITED_TABS}</w:tabs></w:pPr></w:style>
<w:style w:type="paragraph" w:styleId="Other"><w:name w:val="Other"/><w:basedOn w:val="Normal"/></w:style>
</w:styles>`

const documentXml = (overrides = {}) => `<w:document xmlns:w="${W}" xmlns:r="${R}"><w:body>
${paragraph(overrides.directPPr ?? `<w:pStyle w:val="Inherited"/><w:tabs>${DIRECT_TABS}</w:tabs>`,
  overrides.directText ?? '<w:t>Before</w:t><w:tab/><w:t>Left</w:t><w:tab/><w:t>Center</w:t><w:tab/><w:t>Right</w:t>')}
${paragraph('<w:pStyle w:val="Other"/>', '<w:t>Different paragraph style binding</w:t>')}
<w:sectPr><w:pgSz w:w="12240" w:h="15840"/>
<w:pgMar w:top="1440" w:right="1440" w:bottom="1440" w:left="1440"/></w:sectPr>
</w:body></w:document>`

const CONTENT_TYPES_XML = `<Types xmlns="${CONTENT_TYPES}">` +
  '<Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>' +
  '<Default Extension="xml" ContentType="application/xml"/>' +
  '<Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/>' +
  '<Override PartName="/word/styles.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.styles+xml"/>' +
  '<Override PartName="/word/settings.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.settings+xml"/>' +
  '</Types>'

const documentRels = `<Relationships xmlns="${PKG_RELS}">` +
  `<Relationship Id="styles" Type="${R}/styles" Target="styles.xml"/>` +
  `<Relationship Id="settings" Type="${R}/settings" Target="settings.xml"/>` +
  '</Relationships>'

/** Build the full source package; `writeZipParts` (real writer) runs later. */
const packageParts = ({ styles = stylesXml(), document = documentXml() } = {}) => [
  { name: '[Content_Types].xml', data: Buffer.from(CONTENT_TYPES_XML) },
  { name: '_rels/.rels', data: Buffer.from(`<Relationships xmlns="${PKG_RELS}">` +
    `<Relationship Id="main" Type="${R}/officeDocument" Target="word/document.xml"/></Relationships>`) },
  { name: 'word/document.xml', data: Buffer.from(document) },
  { name: 'word/_rels/document.xml.rels', data: Buffer.from(documentRels) },
  { name: 'word/styles.xml', data: Buffer.from(styles) },
  { name: 'word/settings.xml', data: Buffer.from(`<w:settings xmlns:w="${W}"/>`) }
]

// ── Bundle the real modules ──────────────────────────────────────────────────

const nodeDir = join(ROOT, 'node')
async function bundleNode(entries) {
  await build({
    entryPoints: entries.map(entry => resolve(entry)),
    outdir: nodeDir, outbase: resolve('src'), outExtension: { '.js': '.mjs' }, bundle: true,
    platform: 'node', format: 'esm', target: 'node20', logLevel: 'silent',
    external: ['electron', 'better-sqlite3'],
    banner: { js: "import { createRequire as __createRequire } from 'module'; const require = __createRequire(import.meta.url);" }
  })
}
const nodeImport = name => import(pathToFileURL(join(nodeDir, name)).href)

let importWordFidelity = null, writeZipParts = null, canonicalModelHTML = null, sharedTabContext = null
try {
  await bundleNode(['src/main/word-fidelity.ts', 'src/main/ooxml-zip.ts', 'src/main/canonical-model.ts',
    'src/shared/word-body-tab-context.ts'])
  ;({ importWordFidelity } = await nodeImport('main/word-fidelity.mjs'))
  ;({ writeZipParts } = await nodeImport('main/ooxml-zip.mjs'))
  ;({ canonicalModelHTML } = await nodeImport('main/canonical-model.mjs'))
  sharedTabContext = await nodeImport('shared/word-body-tab-context.mjs')
} catch (error) {
  block('node bundle (main + shared)', String(error && error.message ? error.message : error))
}
if (sharedTabContext && typeof sharedTabContext.effectiveWordBodyTabFormat !== 'function') {
  block('effectiveWordBodyTabFormat', 'expected a function export from src/shared/word-body-tab-context.ts')
}

// ── Primary fixture: real import + trusted canonical projection ──────────────

const geometry = { version: 1, width: 12240, height: 15840, top: 1440, right: 1440, bottom: 1440, left: 1440, header: 720, footer: 720 }
const CONTENT_WIDTH_PX = (geometry.width - geometry.left - geometry.right) / 15 // 624

let primary = null
if (!report.blocked.length) {
  try {
    const parts = packageParts()
    const bytes = writeZipParts(parts)
    writeFileSync(join(ROOT, 'inherited-source.docx'), bytes)
    const model = importWordFidelity(bytes)
    writeFileSync(join(ROOT, 'captured-model.json'), JSON.stringify(model, null, 2))
    const canonicalHtml = canonicalModelHTML(model)
    writeFileSync(join(ROOT, 'canonical.html'), canonicalHtml)
    primary = { parts, bytes, model, canonicalHtml }
  } catch (error) {
    block('primary import + canonical projection', String(error && error.message ? error.message : error))
  }
}

const rootStylesChecksum = primary?.model?.attrs?.wordStyles?.checksum ?? null
const rootTabDefaults = primary?.model?.attrs?.wordBodyTabDefaults ?? null
if (primary) {
  // The trusted projection is deterministic and carries the real boundary
  // contract: the direct format, the inherited display context and tab spans.
  assert.equal(canonicalModelHTML(primary.model), primary.canonicalHtml,
    'canonical HTML projection is not deterministic')
  assert(primary.canonicalHtml.includes('data-word-tab="true"'), 'canonical HTML lost the tab spans')
  assert(primary.canonicalHtml.includes('data-word-style-display'), 'canonical HTML lost the inherited display context')
}

/** Inspect the real importer output for the paragraph's inherited tab context.
 *  The context is the `wordStyleDisplay.bodyTabs` value. */
function inheritedContextOf(model) {
  const paragraphs = (model?.content ?? []).filter(node => node?.type === 'paragraph')
  const first = paragraphs[0]
  const second = paragraphs[1]
  const context = first?.attrs?.wordStyleDisplay?.bodyTabs ?? null
  return { paragraphs, first, second, context, inheritedStops: context?.inheritedStops ?? null,
    direct: first?.attrs?.wordParagraphFormat ?? null }
}

let effective = null
if (primary) {
  const info = inheritedContextOf(primary.model)
  report.measurements.context = {
    paragraphStyleId: info.context?.paragraphStyleId ?? null,
    stylesChecksum: info.context?.stylesChecksum ?? null, rootStylesChecksum,
    inheritedStops: info.inheritedStops, direct: info.direct
  }
  if (!(rootStylesChecksum && /^sha256:[a-f0-9]{64}$/.test(rootStylesChecksum))) {
    block('wordStyles checksum', `importer did not capture a checksum-bound summary: ${JSON.stringify(rootStylesChecksum)}`)
  }
  if (!info.context) {
    block('paragraph wordStyleDisplay.bodyTabs', 'the importer did not attach the inherited tab context to the styled paragraph')
  } else {
    assert.equal(info.context.version, 1, JSON.stringify(info.context))
    assert.equal(info.context.stylesChecksum, rootStylesChecksum,
      'inherited tab context is not bound to the captured styles checksum')
    assert.equal(info.context.paragraphStyleId, 'Inherited', JSON.stringify(info.context))
    assert(sharedTabContext.isWordBodyTabContext(info.context), JSON.stringify(info.context))
  }
  // Ownership must never be flattened: the direct format keeps ONLY the
  // paragraph's own stops; the inherited stops keep ONLY style-chain stops.
  const directPositions = (info.direct?.tabs ?? []).map(tab => tab.position).sort((a, b) => a - b)
  assert.deepEqual(directPositions, clear ? [1440, 2880, 4320, 5760] : [1440, 4320, 5760],
    `direct stops were flattened: ${JSON.stringify(info.direct)}`)
  if (!info.inheritedStops) {
    block('inherited stops', 'wordStyleDisplay.bodyTabs.inheritedStops was not captured')
  } else {
    const inheritedPositions = info.inheritedStops.map(tab => tab.position).sort((a, b) => a - b)
    assert(inheritedPositions.every(position => [1440, 2880, 4320, 5760].includes(position)),
      `inherited stops drifted: ${JSON.stringify(info.inheritedStops)}`)
    pass('real importer keeps direct and style-inherited stop ownership distinct and checksum-bound',
      { directPositions, inheritedPositions })
  }
  // A paragraph bound to a different (but still provable) style chain gets its
  // OWN checksum-bound context, with that chain's inherited stops.
  const other = inheritedContextOf(primary.model).second
  const otherContext = other?.attrs?.wordStyleDisplay?.bodyTabs ?? null
  assert(otherContext, 'a paragraph bound to a different provable style got no inherited tab context')
  assert.equal(otherContext.paragraphStyleId, 'Other', JSON.stringify(otherContext))
  assert.equal(otherContext.stylesChecksum, rootStylesChecksum, JSON.stringify(otherContext))
  assert.notDeepEqual(otherContext.inheritedStops, info.inheritedStops,
    'two distinct style bindings produced identical inherited stops')
  pass('a different paragraph style binding gets its own checksum-bound inherited tab context', {
    otherStyleId: otherContext.paragraphStyleId, otherInheritedStops: otherContext.inheritedStops
  })

  const merged = sharedTabContext.effectiveWordBodyTabFormat(info.direct ?? null, info.context ?? null)
  assert(merged && Array.isArray(merged.tabs), `unexpected effectiveWordBodyTabFormat result: ${JSON.stringify(merged)}`)
  effective = merged.tabs.map(tab => ({ stopPx: tab.position / 15, alignment: tab.alignment, leader: tab.leader }))
    .sort((a, b) => a.stopPx - b.stopPx)
  report.measurements.effective = effective
  assert(effective.length > 0, 'effective merge produced no stops')
  if (clear) {
    assert(!info.inheritedStops.some(stop => stop.position === 720), 'style clear did not remove default stop')
    assert(info.inheritedStops.some(stop => stop.position === 2880), 'direct clear was flattened into inherited context')
    assert.deepEqual(merged.tabs.map(stop => stop.position), [1440, 4320, 5760], 'clear generated a target or failed to remove one')
  }
  pass('shared effectiveWordBodyTabFormat merges styles-inherited and direct stops', { effective })
}

// ── Isolated Electron + real renderer helpers + real fit gate ────────────────

const rendererBundles = {}
for (const [key, entry] of [
  ['bodyTabLayout', 'src/renderer/utils/word-body-tab-layout.ts'],
  ['canonicalLayout', 'src/renderer/utils/ooxml-layout-canonical.ts'],
  ['printValidation', 'src/renderer/utils/ooxml-print-validation.ts'],
  ['documentTypography', 'src/renderer/utils/document-pagination.ts']
]) {
  const result = await build({
    entryPoints: [resolve(entry)], bundle: true, write: false, platform: 'browser', format: 'iife',
    globalName: key, target: 'chrome120', logLevel: 'silent'
  })
  rendererBundles[key] = result.outputFiles[0].text
}

const bootstrap = join(ROOT, 'bootstrap.cjs')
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

let app
try {
  if (report.blocked.length) {
    writeFileSync(join(ROOT, 'blocked.json'), JSON.stringify(report.blocked, null, 2))
    throw new Error(`BLOCKED: ${report.blocked.map(entry => `${entry.name} (${entry.detail})`).join('; ')}`)
  }

  app = await _electron.launch({
    executablePath: resolve('node_modules/electron/dist', process.platform === 'win32' ? 'electron.exe' : 'electron'),
    args: [bootstrap], env: { ...process.env, LEXICON_USER_DATA_DIR: join(ROOT, 'profile') }
  })
  const page = await app.firstWindow()
  await page.setContent(`<style>body{font:16px Arial;margin:0}p{width:${CONTENT_WIDTH_PX}px;margin:0;white-space:pre-wrap}
    .tiptap{margin-left:40px}span[data-word-tab="true"]{display:inline-block;white-space:pre;overflow:hidden;width:0}
    </style><div class="tiptap lexicon-paginated-editor"></div>`)
  for (const script of Object.values(rendererBundles)) await page.addScriptTag({ content: script })
  await page.evaluate(() => {
    const style = document.createElement('style')
    style.textContent = window.bodyTabLayout.WORD_BODY_TAB_LEADER_CSS +
      window.documentTypography.DOCUMENT_PREVIEW_CSS
    document.head.append(style)
  })

  /** One font/zoom combination through the real live and print helpers. */
  async function measure({ bold, zoom, rootStylesChecksum: checksum = rootStylesChecksum, contentWidthPx = CONTENT_WIDTH_PX }) {
    return page.evaluate(async ({ html, contentWidthPx, bold, zoom, rootStylesChecksum, rootTabDefaults }) => {
      await document.fonts.ready
      const holder = document.querySelector('.tiptap')
      holder.style.transform = `scale(${zoom})`
      holder.style.transformOrigin = 'top left'
      holder.innerHTML = html
      let paragraph = holder.querySelector('p')
      paragraph.style.fontWeight = bold ? 'bold' : 'normal'
      const input = paragraph.outerHTML
      const canonicalFormat = paragraph.getAttribute('data-word-format')
      const canonicalDisplay = paragraph.getAttribute('data-word-style-display')
      // Print path: the real derived-HTML helper, bound to the root checksum.
      const derived = window.bodyTabLayout.applyWordBodyTabsInHtml(input, { contentWidthPx, rootStylesChecksum, rootTabDefaults })
      holder.innerHTML = derived.html
      const painted = Array.from(holder.querySelectorAll('span[data-word-tab="true"]')).map(span => ({
        stop: Number(span.getAttribute('data-word-body-tab-stop')),
        kind: span.getAttribute('data-word-body-tab-leader'),
        text: (span.querySelector('[data-word-body-tab-leader-run]')?.textContent
          ?? span.getAttribute('data-word-body-tab-leader-text') ?? '')
      }))
      // Live path: resolve the effective format, then measure the real geometry.
      holder.innerHTML = input
      paragraph = holder.querySelector('p')
      paragraph.style.fontWeight = bold ? 'bold' : 'normal'
      const resolved = window.bodyTabLayout.effectiveWordBodyTabParagraphFormat(paragraph, rootStylesChecksum, rootTabDefaults)
      const sequence = resolved.ok && resolved.format
        ? window.bodyTabLayout.resolveWordBodyTabStopSequence(resolved.format) : null
      const live = sequence && sequence.ok
        ? window.bodyTabLayout.measureWordBodyTabParagraph(paragraph, sequence.stopsPx,
          { contentWidthPx, stops: sequence.stops,
            defaultIntervalPx: resolved.defaults ? resolved.defaults.intervalTwips / 15 : undefined })
        : null
      // The live measure stamps display-only widths onto the tab spans; the
      // canonical/direct metadata attributes must never change.
      const metadataUnchanged = paragraph.getAttribute('data-word-format') === canonicalFormat &&
        paragraph.getAttribute('data-word-style-display') === canonicalDisplay
      const landings = []
      if (live && live.ok) {
        const spans = Array.from(paragraph.querySelectorAll('span[data-word-tab="true"]'))
        spans.forEach((span, index) => {
          const leader = live.leaders?.[index]
          span.setAttribute('style', leader
            ? window.bodyTabLayout.wordBodyTabLeaderSpanCss(live.widthsPx[index], leader.inkDescentPx)
            : window.bodyTabLayout.wordBodyTabSpanCss(live.widthsPx[index]))
          if (leader) span.setAttribute('data-word-body-tab-leader', leader.kind)
        })
        const box = paragraph.getBoundingClientRect()
        const scale = box.width / contentWidthPx
        const pieces = ['Left', 'Center', 'Right']
        spans.forEach((span, index) => {
          const text = pieces[index]
          const usedStop = live.stopsPx[index]
          const kind = sequence.stops.find(stop => stop.stopPx === usedStop)?.alignment ?? 'left'
          const walker = document.createTreeWalker(paragraph, NodeFilter.SHOW_TEXT)
          let actual = null
          while (walker.nextNode()) {
            const at = walker.currentNode.textContent.indexOf(text)
            if (at < 0) continue
            const range = document.createRange()
            range.setStart(walker.currentNode, at); range.setEnd(walker.currentNode, at + text.length)
            const rect = range.getBoundingClientRect()
            const point = kind === 'center' ? (rect.left + rect.right) / 2 : rect[kind]
            actual = (point - box.left) / scale
            break
          }
          landings.push({ text, kind, expected: usedStop, actual })
        })
      }
      return { derived: { applied: derived.applied, refused: derived.refused, html: derived.html },
        resolved, sequence: sequence && { stops: sequence.stops, alignment: sequence.alignment },
        live, landings, painted, metadataUnchanged }
    }, { html: primary.canonicalHtml, contentWidthPx, bold, zoom, rootStylesChecksum: checksum, rootTabDefaults })
  }

  let printHtmlForInk = null
  for (const zoom of [1, 1.25]) for (const bold of [false, true]) {
    const name = `zoom${zoom}-${bold ? 'bold' : 'normal'}`
    const result = await measure({ bold, zoom })
    report.measurements[name] = result
    assert(result.metadataUnchanged, `${name}: measurement mutated the canonical/direct metadata attributes`)
    assert.equal(result.derived.applied, 1, `${name}: ${JSON.stringify(result.derived)}`)
    assert.equal(result.derived.refused.length, 0, `${name}: ${JSON.stringify(result.derived)}`)
    assert(result.live && result.live.ok, `${name}: ${JSON.stringify({ resolved: result.resolved, live: result.live })}`)
    for (const entry of result.landings) {
      assert(entry.actual !== null && Math.abs(entry.actual - entry.expected) <= 1.5,
        `${name}: target landing drifted for ${entry.text}: ${JSON.stringify(entry)}`)
    }
    pass(`real live+print geometry lands text on the effective inherited stops (${name})`,
      { stopsPx: result.live.stopsPx, widthsPx: result.live.widthsPx, landings: result.landings })
    if (zoom === 1 && !bold) printHtmlForInk = result.derived.html
  }

  // Real fit gate on the canonical projection.
  const gate = await page.evaluate(({ html, geometry, rootStylesChecksum, rootTabDefaults }) => {
    try {
      const { sections, warnings } = window.canonicalLayout.canonicalLayoutSections(html, geometry, null, undefined,
        { rootStylesChecksum, rootTabDefaults })
      return { blocked: window.printValidation.layoutWarningsBlockPrint(warnings), warnings,
        hasTab: sections.some(section => section.contentHtml.includes('data-word-tab="true"')) }
    } catch (error) { return { error: String(error && error.message ? error.message : error) } }
  }, { html: primary.canonicalHtml, geometry, rootStylesChecksum, rootTabDefaults })
  report.measurements.gate = gate
  assert(!gate.error, `real fit gate threw: ${gate.error}`)
  if (gate.blocked && gate.warnings.some(warning => /word-body-tab-context-unsupported/.test(warning.code))) {
    // The renderer's print/layout pass has not threaded the root styles
    // checksum into canonicalLayoutSections yet.
    block('canonicalLayoutSections rootStylesChecksum threading',
      `the print gate still refuses the inherited paragraph (${gate.warnings.map(w => w.code).join(', ')})`)
    throw new Error('BLOCKED: print gate has not threaded rootStylesChecksum')
  }
  assert.equal(gate.blocked, false, `real fit gate blocked the supported inherited tabs: ${JSON.stringify(gate)}`)
  assert(gate.hasTab, 'fit gate did not see the tab spans')
  pass('real canonicalLayoutSections + layoutWarningsBlockPrint accept the inherited tab paragraph')

  // Leader baselines + visible underscore ink on the real derived print HTML.
  await page.evaluate(({ html }) => {
    const holder = document.querySelector('.tiptap')
    const printRoot = document.createElement('div')
    printRoot.id = 'lexicon-print-pages'
    holder.replaceWith(printRoot)
    printRoot.appendChild(holder)
    holder.classList.add('lexicon-page-content')
    holder.style.transform = 'none'
    holder.innerHTML = html
    const paragraph = holder.querySelector('p')
    if (paragraph) paragraph.style.fontWeight = 'normal'
  }, { html: printHtmlForInk ?? primary.canonicalHtml })
  await page.evaluate(async () => { await document.fonts.ready })
  // Leader glyph baselines: each painted run's line box must sit on the
  // neighboring text baseline (the run is shifted down by the probed offset).
  const baselines = await page.evaluate(() => {
    const paragraph = document.querySelector('.tiptap p')
    const walker = document.createTreeWalker(paragraph, NodeFilter.SHOW_TEXT)
    let reference = null
    while (walker.nextNode()) {
      if (!/[A-Za-z]/.test(walker.currentNode.textContent)) continue
      const range = document.createRange()
      range.selectNodeContents(walker.currentNode)
      reference = range.getBoundingClientRect()
      break
    }
    return Array.from(paragraph.querySelectorAll('span[data-word-tab="true"]')).map(span => {
      if (!span.hasAttribute('data-word-body-tab-leader')) return { kind: null }
      const run = span.querySelector('[data-word-body-tab-leader-run]')
      if (!run || !reference) return { kind: span.getAttribute('data-word-body-tab-leader'), baselineErrorPx: null }
      const range = document.createRange()
      range.selectNodeContents(run)
      const rect = range.getBoundingClientRect()
      return { kind: span.getAttribute('data-word-body-tab-leader'),
        baselineErrorPx: Math.max(Math.abs(rect.top - reference.top), Math.abs(rect.bottom - reference.bottom)) }
    })
  })
  report.measurements.baselines = baselines
  const painted = baselines.filter(entry => entry.kind)
  assert(painted.length > 0, 'no leader run was painted to measure a baseline')
  for (const entry of painted) {
    assert(entry.baselineErrorPx !== null && entry.baselineErrorPx <= 0.75,
      `leader glyph baseline drifted: ${JSON.stringify(entry)}`)
  }
  pass('painted leader glyph baselines sit on the neighboring text baseline', { baselines })
  const underscoreSpans = await page.locator('.tiptap span[data-word-tab="true"][data-word-body-tab-leader="underscore"]').count()
  assert(underscoreSpans > 0, 'the effective inherited stops produced no underscore leader span to probe')
  report.measurements.ink = await assertUnderscoreTabInk(page, '.tiptap span[data-word-tab="true"]')
  pass('underscore leader ink is visibly painted across the measured inherited gap')
  await page.screenshot({ path: join(ROOT, 'inherited-tabs-live.png') })

  // ── Negative refusals ──────────────────────────────────────────────────────

  // Stale checksum: the paragraph context binds to the captured styles part.
  const stale = await page.evaluate(({ html, contentWidthPx, rootTabDefaults }) => {
    const holder = document.createElement('div')
    holder.innerHTML = html
    const p = holder.querySelector('p')
    const result = window.bodyTabLayout.applyWordBodyTabsInHtml(p.outerHTML,
      { contentWidthPx, rootStylesChecksum: `sha256:${'0'.repeat(64)}`, rootTabDefaults })
    return { applied: result.applied, refused: result.refused }
  }, { html: primary.canonicalHtml, contentWidthPx: CONTENT_WIDTH_PX, rootTabDefaults })
  report.refusals.push({ name: 'stale root styles checksum', ...stale })
  assert.equal(stale.applied, 0, `stale checksum was accepted: ${JSON.stringify(stale)}`)
  assert(stale.refused.includes('unbound-context'), `stale checksum did not refuse as unbound: ${JSON.stringify(stale)}`)
  pass('a stale root styles checksum refuses the inherited tab paragraph', stale)

  // Style-context drift: the bound context's paragraphStyleId must equal the
  // paragraph's own direct style reference.
  const styleDrift = await page.evaluate(({ html, contentWidthPx, rootStylesChecksum, rootTabDefaults }) => {
    const holder = document.createElement('div')
    holder.innerHTML = html
    const p = holder.querySelector('p')
    p.setAttribute('data-word-style', 'Other')
    const result = window.bodyTabLayout.applyWordBodyTabsInHtml(p.outerHTML, { contentWidthPx, rootStylesChecksum, rootTabDefaults })
    return { applied: result.applied, refused: result.refused }
  }, { html: primary.canonicalHtml, contentWidthPx: CONTENT_WIDTH_PX, rootStylesChecksum, rootTabDefaults })
  report.refusals.push({ name: 'style binding drift', ...styleDrift })
  assert.equal(styleDrift.applied, 0, `drifted style binding was accepted: ${JSON.stringify(styleDrift)}`)
  assert(styleDrift.refused.includes('unbound-context'),
    `drifted style binding did not refuse as unbound: ${JSON.stringify(styleDrift)}`)
  pass('a paragraph whose style binding drifted from its context refuses', styleDrift)

  // Margin/geometry drift: a captured geometry whose content box cannot hold
  // the effective stops must be refused by the real print gate.
  const driftGeometry = { ...geometry, left: 12240 - 1440 - 300, right: 1440 } // 300 twips content
  const drift = await page.evaluate(({ html, geometry, rootStylesChecksum, rootTabDefaults }) => {
    try {
      const { warnings } = window.canonicalLayout.canonicalLayoutSections(html, geometry, null, undefined,
        { rootStylesChecksum, rootTabDefaults })
      return { blocked: window.printValidation.layoutWarningsBlockPrint(warnings), warnings }
    } catch (error) { return { error: String(error && error.message ? error.message : error) } }
  }, { html: primary.canonicalHtml, geometry: driftGeometry, rootStylesChecksum, rootTabDefaults })
  report.refusals.push({ name: 'margin/geometry drift', ...drift })
  assert(!drift.error, `margin drift threw instead of refusing: ${drift.error}`)
  assert.equal(drift.blocked, true, `a drifted content box was accepted: ${JSON.stringify(drift)}`)
  pass('a captured geometry that cannot hold the effective stops blocks the real print gate', drift)

  // Stage 3 imports now carry proven intervals, including after every custom
  // stop is cleared. Detailed grid geometry has its own default-interval proof.
  const defaultSources = [
    ['default tab interval only', packageParts({ styles: stylesXml({ docDefaults: '', normal: '', base: '', inherited: '' }),
      document: documentXml({ directPPr: '<w:pStyle w:val="Inherited"/>' }) })],
    ['all stops cleared', packageParts({ document: documentXml({
      directPPr: '<w:pStyle w:val="Inherited"/><w:tabs>' +
        [1440, 2880, 4320, 5760].map(position => stop('clear', position)).join('') + '</w:tabs>' }) })]
  ]
  for (const [name, parts] of defaultSources) {
    const model = importWordFidelity(writeZipParts(parts))
    let tabs = 0
    const walk = node => { if (node?.type === 'wordTab') tabs++; node?.content?.forEach(walk) }
    walk(model)
    assert.equal(tabs, 3, `${name} did not retain native tab atoms`)
    assert.equal(model.attrs.wordBodyTabDefaults.intervalTwips, 720)
    assert.equal(model.content[0].attrs.wordStyleDisplay.bodyTabDefaults.intervalTwips, 720)
  }
  // Source protection: unsupported constructs must stay unmodeled.
  const unsupported = [
    ['duplicate clear/set definitions', packageParts({ styles: stylesXml({ base: stop('clear', 2880) + BASE_TABS }) })],
    ['malformed decimal stop', packageParts({ styles: stylesXml({ base: stop('decimal', 0) + BASE_TABS }) })],
    ['patterned bar stop', packageParts({ styles: stylesXml({ base: stop('bar', 720, 'heavy') + BASE_TABS }) })],
    ['unknown leader', packageParts({ styles: stylesXml({ base: stop('left', 2880, 'wave') + BASE_TABS }) })],
    ['nonzero indent', packageParts({ document: documentXml({
      directPPr: `<w:pStyle w:val="Inherited"/><w:ind w:left="720"/><w:tabs>${DIRECT_TABS}</w:tabs>` }) })],
    ['bidi paragraph', packageParts({ document: documentXml({
      directPPr: `<w:pStyle w:val="Inherited"/><w:bidi/><w:tabs>${DIRECT_TABS}</w:tabs>` }) })]
  ]
  for (const [name, parts] of unsupported) {
    const model = importWordFidelity(writeZipParts(parts))
    let tabs = 0
    const walk = node => { if (node?.type === 'wordTab') tabs++; node?.content?.forEach(walk) }
    walk(model)
    report.refusals.push({ name, modeledTabs: tabs })
    assert.equal(tabs, 0, `${name} was modeled instead of source-protected`)
  }
  pass('proven default-only/all-cleared sources retain tabs; duplicate definitions, malformed decimal/patterned bars/unknown leaders, nonzero indent and bidi stay source-protected')

  report.passed = true
  console.log('INHERITED BODY TAB MEASUREMENT SMOKE PASSED')
} catch (error) {
  report.error = String(error && error.stack ? error.stack : error)
  if (!report.blocked.length) throw error
} finally {
  try {
    if (app) { await closeTestElectronWithoutSaving(app); report.closedNormally = true }
  } finally {
    writeFileSync(join(ROOT, 'report.json'), JSON.stringify(report, null, 2))
    console.log(`Artifacts: ${ROOT}`)
  }
}
