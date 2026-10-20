// Source-derived measurement proof for CAPTURED body DEFAULT TAB INTERVALS
// (`w:defaultTabStop` in the relationship-resolved settings part).
//
// A body paragraph whose `w:tab` characters advance past every active explicit
// stop continues onto Word's implicit default-stop grid: left, leaderless
// targets at multiples of the captured interval, inserted only BEYOND the last
// active custom stop (never between an explicit target and the next tab). This
// harness proves that grid is derived from the real captured source, never
// fabricated.
//
// Every layer is the real one:
//   * the DOCX is a real package assembled with the app's own `writeZipParts`;
//   * the settings part is reached through the real internal `word/document.xml`
//     relationship (official `.../relationships/settings` type) and the
//     official OPC settings content type;
//   * the canonical model comes from the real `importWordFidelity` importer
//     (no hand-written model JSON);
//   * the canonical HTML comes from the real trusted importer projection
//     `canonicalModelHTML` over the registered canonical schema extensions
//     (`WordSourceReferences`, `WordTab`, `WordBodyTabDefaults`, ...);
//   * the live width pass and the derived print pass are the real
//     `word-body-tab-layout` helpers driven with the captured root
//     `wordBodyTabDefaults` ALONGSIDE the captured `wordStyles` checksum, and
//     the merge is the real shared `effectiveWordBodyTabFormat(direct, context)`;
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
// Run: node scripts/default-body-tab-measurement-smoke.mjs
//
// Fixture ownership exercised (never flattened):
//   * `w:settings/w:defaultTabStop w:val="960"` (64 px) captured through the
//     real document->settings relationship;
//   * a paragraph style carrying explicit custom stops at 1440 twips (96 px,
//     LEFT, underscore leader) and 4320 twips (288 px, CENTER, middleDot
//     leader);
//   * a plain body paragraph with `w:tab` characters that advance past the
//     last custom stop onto the implicit grid (320 px, 384 px, ...).
//
// Proven (positive): the real importer captures the root `wordBodyTabDefaults`
// (interval + settings/styles checksums) and the per-paragraph
// `wordStyleDisplay.bodyTabDefaults` context bound to it; the renderer resolves
// the explicit custom stops first (an explicit target before the last custom
// stop is never shadowed by a default), then the implicit leaderless grid
// beyond the last custom stop, using the actual loaded-font advance (long
// preceding text skips grid stops); the geometry lands text on the effective
// stops at 100%/125% zoom and normal/bold weight; led custom stops paint their
// leader ink and baseline; canonical/direct metadata is never mutated and no
// generated virtual stop is flattened into the model; the real print gate
// accepts the projection.
//
// Refused (negative): stale root/paragraph settings/style/default contexts,
// invalid settings intervals (0 / out of range / non-integer / duplicate /
// foreign / external-native), a non-fitting first eligible explicit stop that
// must not fall through to the default grid, stops over the content width or
// past the max position, and wrapped/bidi/numbered/headings/tables/notes/
// columns/indent paragraphs all stay source-protected.
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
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
const SETTINGS_REL_TYPE = `${R}/settings`
const SETTINGS_CONTENT_TYPE = 'application/vnd.openxmlformats-officedocument.wordprocessingml.settings+xml'
const TWIPS_PER_PX = 15

const ROOT = mkdtempSync(join(tmpdir(), 'lexicon-default-body-tabs-'))
const report = {
  usage: 'node scripts/default-body-tab-measurement-smoke.mjs',
  artifacts: ROOT, kind: 'Source-derived default-interval geometry, not native DOCX publication or release validation',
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
const sha256 = bytes => 'sha256:' + createHash('sha256').update(bytes).digest('hex')

// ── Source DOCX construction (real package writer) ───────────────────────────

/** One `w:tab` stop. `leader` absent means the source carried no `w:leader`. */
const stop = (alignment, position, leader) =>
  `<w:tab w:val="${alignment}" w:pos="${position}"${leader ? ` w:leader="${leader}"` : ''}/>`

const rPr = '<w:rPr><w:rFonts w:ascii="Arial" w:hAnsi="Arial"/><w:sz w:val="24"/></w:rPr>'
const paragraph = (pPr, text) => `<w:p><w:pPr>${pPr}</w:pPr><w:r>${rPr}${text}</w:r></w:p>`

/** The primary captured interval: 960 twips == 64 px. */
const INTERVAL_TWIPS = 960
const INTERVAL_PX = INTERVAL_TWIPS / TWIPS_PER_PX
/** Custom style stops: 1440 twips (96 px, LEFT underscore) and 4320 twips (288 px, CENTER middleDot). */
const CUSTOM_LEFT_TWIPS = 1440
const CUSTOM_CENTER_TWIPS = 4320
const CUSTOM_TABS = stop('left', CUSTOM_LEFT_TWIPS, 'underscore') + stop('center', CUSTOM_CENTER_TWIPS, 'middleDot')

/** Paragraph style with the two custom stops (leader dot on neither). */
const stylesXml = (overrides = {}) => `<w:styles xmlns:w="${W}">
<w:docDefaults>
<w:rPrDefault><w:rPr><w:rFonts w:ascii="Arial" w:hAnsi="Arial"/><w:sz w:val="24"/></w:rPr></w:rPrDefault>
</w:docDefaults>
<w:style w:type="paragraph" w:default="1" w:styleId="Normal"><w:name w:val="Normal"/></w:style>
<w:style w:type="paragraph" w:styleId="Gridded"><w:name w:val="Gridded"/><w:basedOn w:val="Normal"/>
<w:pPr><w:tabs>${overrides.gridded ?? CUSTOM_TABS}</w:tabs></w:pPr></w:style>
</w:styles>`

/**
 * Body content. Paragraph 1 exercises both custom stops then one implicit grid
 * stop; paragraph 2 has long preceding text that must skip grid stops;
 * paragraph 3 advances between the custom stops and must NOT be given a
 * default stop before the 288 px custom target.
 */
const documentXml = (overrides = {}) => `<w:document xmlns:w="${W}" xmlns:r="${R}"><w:body>
${overrides.paragraphs ?? (
  paragraph('<w:pStyle w:val="Gridded"/>', '<w:t>One</w:t><w:tab/><w:t>Two</w:t><w:tab/><w:t>Three</w:t><w:tab/><w:t>Four</w:t>') +
  paragraph('<w:pStyle w:val="Gridded"/>',
    '<w:t>Long preceding text skips several default grid stops</w:t><w:tab/><w:t>Tail</w:t>') +
  paragraph('<w:pStyle w:val="Gridded"/>', '<w:t>Preceding text here</w:t><w:tab/><w:t>Mid</w:t>')
)}
<w:sectPr><w:pgSz w:w="12240" w:h="15840"/>
<w:pgMar w:top="1440" w:right="1440" w:bottom="1440" w:left="1440"/></w:sectPr>
</w:body></w:document>`

const settingsXml = (value = INTERVAL_TWIPS) =>
  `<w:settings xmlns:w="${W}"><w:defaultTabStop w:val="${value}"/></w:settings>`

const CONTENT_TYPES_XML = (withSettings = true) => `<Types xmlns="${CONTENT_TYPES}">` +
  '<Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>' +
  '<Default Extension="xml" ContentType="application/xml"/>' +
  '<Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/>' +
  '<Override PartName="/word/styles.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.styles+xml"/>' +
  (withSettings ? `<Override PartName="/word/settings.xml" ContentType="${SETTINGS_CONTENT_TYPE}"/>` : '') +
  '</Types>'

/**
 * Real document relationships. The settings relationship uses the official OPC
 * relationship type; `stylesRel: false` leaves `word/styles.xml` orphaned
 * (present but never referenced), which is deliberately not default authority.
 */
const documentRels = ({
  settingsTarget = 'settings.xml', settingsType = SETTINGS_REL_TYPE, settingsMode = '',
  stylesRel = true, settingsRel = true
} = {}) =>
  `<Relationships xmlns="${PKG_RELS}">` +
  (stylesRel ? `<Relationship Id="styles" Type="${R}/styles" Target="styles.xml"/>` : '') +
  (settingsRel
    ? `<Relationship Id="settings" Type="${settingsType}" Target="${settingsTarget}"${settingsMode ? ` TargetMode="${settingsMode}"` : ''}/>`
    : '') +
  '</Relationships>'

/**
 * Build the full source package; `writeZipParts` (real writer) runs later.
 * `settings: null` omits the settings part entirely; `settingsPartName` /
 * `settingsTarget` support the relocated-settings case; `withSettings` toggles
 * the content-type override so malformed packages can be produced too.
 */
const packageParts = ({
  styles = stylesXml(), document = documentXml(), settings = settingsXml(),
  settingsPartName = 'word/settings.xml', settingsTarget = 'settings.xml',
  settingsType = SETTINGS_REL_TYPE, settingsMode = '', withSettings = settings !== null, withStyles = true,
  stylesRel = true, settingsRel = settings !== null, stylesPartName = 'word/styles.xml'
} = {}) => {
  const parts = [
    { name: '[Content_Types].xml', data: Buffer.from(CONTENT_TYPES_XML(withSettings)) },
    { name: '_rels/.rels', data: Buffer.from(`<Relationships xmlns="${PKG_RELS}">` +
      `<Relationship Id="main" Type="${R}/officeDocument" Target="word/document.xml"/></Relationships>`) },
    { name: 'word/document.xml', data: Buffer.from(document) },
    { name: 'word/_rels/document.xml.rels', data: Buffer.from(documentRels({ settingsTarget, settingsType, settingsMode, stylesRel, settingsRel })) }
  ]
  if (withStyles) parts.push({ name: stylesPartName, data: Buffer.from(styles) })
  if (settings !== null) parts.push({ name: settingsPartName, data: Buffer.from(settings) })
  return parts
}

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

let importWordFidelity = null, writeZipParts = null, canonicalModelHTML = null
let defaultsModule = null, sharedTabContext = null
try {
  await bundleNode(['src/main/word-fidelity.ts', 'src/main/ooxml-zip.ts', 'src/main/canonical-model.ts',
    'src/shared/word-body-tab-context.ts'])
  ;({ importWordFidelity } = await nodeImport('main/word-fidelity.mjs'))
  ;({ writeZipParts } = await nodeImport('main/ooxml-zip.mjs'))
  ;({ canonicalModelHTML } = await nodeImport('main/canonical-model.mjs'))
  sharedTabContext = await nodeImport('shared/word-body-tab-context.mjs')
} catch (error) {
  block('node bundle (main + shared tab context)', String(error && error.message ? error.message : error))
}

// The shared default-interval contract is a prerequisite owned by the
// source/default geometry workstream. Its absence blocks the whole proof but
// never weakens it.
try {
  await bundleNode(['src/shared/word-body-tab-defaults.ts'])
  defaultsModule = await nodeImport('shared/word-body-tab-defaults.mjs')
} catch (error) {
  block('src/shared/word-body-tab-defaults.ts',
    `the shared default-interval contract has not landed yet: ${String(error && error.message ? error.message : error)}`)
}
for (const name of ['isWordBodyTabDefaults', 'isWordBodyTabDefaultContext']) {
  if (defaultsModule && typeof defaultsModule[name] !== 'function') {
    block(`shared ${name}`, 'expected a function export from src/shared/word-body-tab-defaults.ts')
  }
}
if (sharedTabContext && typeof sharedTabContext.effectiveWordBodyTabFormat !== 'function') {
  block('effectiveWordBodyTabFormat', 'expected a function export from src/shared/word-body-tab-context.ts')
}

// ── Primary fixture: real import + trusted canonical projection ──────────────

const geometry = { version: 1, width: 12240, height: 15840, top: 1440, right: 1440, bottom: 1440, left: 1440, header: 720, footer: 720 }
const CONTENT_WIDTH_PX = (geometry.width - geometry.left - geometry.right) / TWIPS_PER_PX // 624

/** Import one source package with the real importer and projection. */
function importFixture(parts) {
  const bytes = writeZipParts(parts)
  const model = importWordFidelity(bytes)
  const canonicalHtml = canonicalModelHTML(model)
  return { parts, bytes, model, canonicalHtml }
}

let primary = null
if (importWordFidelity && writeZipParts && canonicalModelHTML) {
  try {
    primary = importFixture(packageParts())
    writeFileSync(join(ROOT, 'primary.docx'), primary.bytes)
    writeFileSync(join(ROOT, 'captured-model.json'), JSON.stringify(primary.model, null, 2))
    writeFileSync(join(ROOT, 'canonical.html'), primary.canonicalHtml)
  } catch (error) {
    block('primary import + canonical projection', String(error && error.message ? error.message : error))
  }
}

const rootDefaults = primary?.model?.attrs?.wordBodyTabDefaults ?? null
const rootStylesChecksum = primary?.model?.attrs?.wordStyles?.checksum ?? null
const primarySettingsBytes = primary?.parts.find(part => part.name === 'word/settings.xml')?.data ?? null
const expectedSettingsChecksum = primarySettingsBytes ? sha256(primarySettingsBytes) : null

/** The per-paragraph default-interval context (the `wordStyleDisplay.bodyTabDefaults` value). */
function defaultsContextOf(model, index = 0) {
  const paragraphs = (model?.content ?? []).filter(node => node?.type === 'paragraph')
  const target = paragraphs[index]
  return {
    paragraphs, target,
    context: target?.attrs?.wordStyleDisplay?.bodyTabDefaults ?? null,
    display: target?.attrs?.wordStyleDisplay ?? null,
    direct: target?.attrs?.wordParagraphFormat ?? null
  }
}

if (primary) {
  assert.equal(canonicalModelHTML(primary.model), primary.canonicalHtml, 'canonical HTML projection is not deterministic')
  assert(primary.canonicalHtml.includes('data-word-tab="true"'), 'canonical HTML lost the tab spans')
  if (!rootDefaults) {
    block('root wordBodyTabDefaults attribute',
      'the importer did not attach the captured default-interval summary to the canonical root')
  }
}

if (primary && rootDefaults) {
  report.measurements.rootDefaults = rootDefaults
  assert(defaultsModule.isWordBodyTabDefaults(rootDefaults), `invalid root wordBodyTabDefaults: ${JSON.stringify(rootDefaults)}`)
  assert.equal(rootDefaults.version, 1, JSON.stringify(rootDefaults))
  assert.equal(rootDefaults.intervalTwips, INTERVAL_TWIPS, JSON.stringify(rootDefaults))
  assert.equal(rootDefaults.settingsChecksum, expectedSettingsChecksum,
    `settings checksum is not bound to the real relationship-resolved settings part: ${JSON.stringify(rootDefaults)}`)
  assert.equal(rootDefaults.stylesChecksum, rootStylesChecksum,
    `styles checksum is not bound to the captured wordStyles summary: ${JSON.stringify(rootDefaults)}`)
  pass('real importer captures the root default-interval summary bound to the settings and styles parts',
    { intervalTwips: rootDefaults.intervalTwips, intervalPx: rootDefaults.intervalTwips / TWIPS_PER_PX,
      settingsChecksum: rootDefaults.settingsChecksum, stylesChecksum: rootDefaults.stylesChecksum })

  const info = defaultsContextOf(primary.model)
  report.measurements.context = { paragraphStyleId: info.context?.paragraphStyleId ?? null, context: info.context }
  if (!info.context) {
    block('paragraph wordStyleDisplay.bodyTabDefaults', 'the importer did not attach the default-interval context to the styled paragraph')
  } else {
    assert(defaultsModule.isWordBodyTabDefaultContext(info.context), `invalid paragraph bodyTabDefaults: ${JSON.stringify(info.context)}`)
    assert.equal(info.context.paragraphStyleId, 'Gridded', JSON.stringify(info.context))
    assert.equal(info.context.intervalTwips, rootDefaults.intervalTwips, JSON.stringify(info.context))
    assert.equal(info.context.settingsChecksum, rootDefaults.settingsChecksum, JSON.stringify(info.context))
    assert.equal(info.context.stylesChecksum, rootDefaults.stylesChecksum, JSON.stringify(info.context))
    pass('a styled paragraph carries its own default-interval context bound exactly to the root summary', info.context)
  }

  // No generated virtual stop is ever flattened into the canonical model: the
  // paragraph keeps NO direct stops and the inherited context keeps ONLY the
  // source custom stops (the implicit grid is computed per layout pass).
  assert.equal((info.direct?.tabs ?? []).length, 0,
    `a generated virtual stop was flattened into the canonical direct format: ${JSON.stringify(info.direct)}`)
  assert.deepEqual((info.display?.bodyTabs?.inheritedStops ?? []).map(stop => stop.position),
    [CUSTOM_LEFT_TWIPS, CUSTOM_CENTER_TWIPS],
    `the implicit grid leaked into the inherited context: ${JSON.stringify(info.display?.bodyTabs)}`)
  pass('canonical direct metadata keeps only source stops and no generated virtual stop is flattened')
}

// ── Isolated Electron + real renderer helpers + real fit gate ────────────────

const rendererBundles = {}
try {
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
} catch (error) {
  block('renderer bundle (word-body-tab-layout + canonical layout + print validation)',
    String(error && error.message ? error.message : error))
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

  // The renderer option that carries the captured default interval must exist
  // before the geometry proof can run. Its absence is a hard blocker.
  const api = await page.evaluate(() => ({
    apply: typeof window.bodyTabLayout.applyWordBodyTabsInHtml,
    effective: typeof window.bodyTabLayout.effectiveWordBodyTabParagraphFormat,
    sequence: typeof window.bodyTabLayout.resolveWordBodyTabStopSequence,
    measure: typeof window.bodyTabLayout.measureWordBodyTabParagraph,
    sections: typeof window.canonicalLayout.canonicalLayoutSections,
    gate: typeof window.printValidation.layoutWarningsBlockPrint
  }))
  report.measurements.api = api
  if (api.apply !== 'function' || api.effective !== 'function' || api.measure !== 'function' ||
    api.sections !== 'function' || api.gate !== 'function') {
    block('renderer body-tab API', `the real helpers are not all present: ${JSON.stringify(api)}`)
  }
  if (!rootDefaults) {
    block('renderer rootTabDefaults threading', 'no captured root wordBodyTabDefaults to thread into the helpers')
  }
  if (report.blocked.length) throw new Error('BLOCKED: renderer default-interval API not available')

  /**
   * One font/zoom combination through the real live and print helpers. The
   * captured root default-interval summary is threaded exactly alongside the
   * root styles checksum (`rootTabDefaults`), never read from the paragraph
   * metadata.
   */
  async function measure({ bold, zoom, rootTabDefaults: tabDefaults = rootDefaults, rootStylesChecksum: checksum = rootStylesChecksum,
    contentWidthPx = CONTENT_WIDTH_PX }) {
    return page.evaluate(async ({ html, contentWidthPx, bold, zoom, rootStylesChecksum, rootTabDefaults }) => {
      await document.fonts.ready
      const holder = document.querySelector('.tiptap')
      holder.style.transform = `scale(${zoom})`
      holder.style.transformOrigin = 'top left'
      holder.innerHTML = html
      const L = window.bodyTabLayout
      // Print path: the real derived-HTML helper, bound to the root checksum
      // and the captured default interval.
      const derived = L.applyWordBodyTabsInHtml(html, { contentWidthPx, rootStylesChecksum, rootTabDefaults })
      // Live path: resolve the effective format, then measure the real geometry.
      const results = []
      const paragraphs = Array.from(holder.querySelectorAll('p'))
        .filter(node => node.querySelector('span[data-word-tab="true"]'))
      for (const paragraph of paragraphs) {
        paragraph.style.fontWeight = bold ? 'bold' : 'normal'
        const canonicalFormat = paragraph.getAttribute('data-word-format')
        const canonicalDisplay = paragraph.getAttribute('data-word-style-display')
        const resolved = L.effectiveWordBodyTabParagraphFormat(paragraph, rootStylesChecksum, rootTabDefaults)
        const sequence = resolved.ok && resolved.format
          ? L.resolveWordBodyTabStopSequence(resolved.format) : null
        // A BOUND default context carries the interval in twips; the live
        // measurement takes it in CSS px exactly like `applyWordBodyTabsInHtml`.
        const defaultIntervalPx = resolved.ok && resolved.defaults
          ? resolved.defaults.intervalTwips / 15 : undefined
        const stops = sequence && sequence.ok ? sequence.stops : []
        // With a bound default context an empty explicit stop set is legal (the
        // tab advances to the implicit grid); every other refusal stays fatal.
        const measureable = resolved.ok && (sequence === null || sequence.ok ||
          (resolved.defaults !== undefined && sequence && sequence.reason === 'no-explicit-stops'))
        const live = measureable
          ? L.measureWordBodyTabParagraph(paragraph, stops.map(entry => entry.stopPx),
            { contentWidthPx, stops, ...(defaultIntervalPx !== undefined ? { defaultIntervalPx } : {}) })
          : null
        const metadataUnchanged = paragraph.getAttribute('data-word-format') === canonicalFormat &&
          paragraph.getAttribute('data-word-style-display') === canonicalDisplay
        const landings = []
        if (live && live.ok) {
          const spans = Array.from(paragraph.querySelectorAll('span[data-word-tab="true"]'))
          const box = paragraph.getBoundingClientRect()
          const scale = box.width / contentWidthPx
          // Each tab span's left edge IS the real advance before that tab (its
          // own measured width extends to the right), so grid-skipping can be
          // proven from the actual font advance, not the tab ordinal.
          const advances = spans.map(span => (span.getBoundingClientRect().left - box.left) / scale)
          spans.forEach((span, index) => {
            const leader = live.leaders?.[index]
            span.setAttribute('style', leader
              ? L.wordBodyTabLeaderSpanCss(live.widthsPx[index], leader.inkDescentPx)
              : L.wordBodyTabSpanCss(live.widthsPx[index]))
            if (leader) span.setAttribute('data-word-body-tab-leader', leader.kind)
            const usedStop = live.stopsPx[index]
            const stopKind = sequence && sequence.ok ? sequence.stops.find(entry => entry.stopPx === usedStop) : undefined
            const kind = stopKind?.alignment ?? 'left'
            const isDefault = stopKind === undefined
            // The following segment is the next text node after the tab span in
            // document order (canonical runs wrap text and the tab atom in
            // sibling run spans, so a plain nextSibling walk is not enough).
            const walker = document.createTreeWalker(paragraph, NodeFilter.SHOW_TEXT)
            let node = null
            let candidate
            while ((candidate = walker.nextNode())) {
              if (span.contains(candidate)) continue
              if (span.compareDocumentPosition(candidate) & Node.DOCUMENT_POSITION_FOLLOWING) { node = candidate; break }
            }
            let actual = null
            let segment = null
            if (node) {
              segment = node.textContent
              const range = document.createRange()
              range.selectNodeContents(node)
              const rect = range.getBoundingClientRect()
              const point = kind === 'center' ? (rect.left + rect.right) / 2 : rect[kind]
              actual = (point - box.left) / scale
            }
            landings.push({ index, advancePx: advances[index], usedStop, kind, isDefault,
              leader: leader?.kind ?? null, segment, actual })
          })
        }
        results.push({ resolved: { ok: resolved.ok, reason: resolved.reason },
          sequence: sequence && { ok: sequence.ok, stops: sequence.stops }, metadataUnchanged,
          live: live && { ok: live.ok, reason: live.reason, stopsPx: live.stopsPx, widthsPx: live.widthsPx }, landings })
      }
      return { derived: { applied: derived.applied, refused: derived.refused, html: derived.html }, results }
    }, { html: primary.canonicalHtml, contentWidthPx, bold, zoom, rootStylesChecksum: checksum, rootTabDefaults: tabDefaults })
  }

  let printHtmlForInk = null
  for (const zoom of [1, 1.25]) for (const bold of [false, true]) {
    const name = `zoom${zoom}-${bold ? 'bold' : 'normal'}`
    const result = await measure({ bold, zoom })
    report.measurements[name] = result
    assert.equal(result.derived.applied > 0, true, `${name}: ${JSON.stringify(result.derived)}`)
    assert.equal(result.derived.refused.length, 0, `${name}: ${JSON.stringify(result.derived)}`)
    const [first, second, third] = result.results
    for (const [index, entry] of result.results.entries()) {
      assert(entry.metadataUnchanged, `${name}: paragraph ${index} measurement mutated the canonical metadata attributes`)
      assert(entry.live && entry.live.ok, `${name}: paragraph ${index}: ${JSON.stringify(entry)}`)
    }
    // Paragraph 1: custom 96 (underscore) -> custom 288 (middleDot) -> implicit 320.
    assert.equal(first.landings[0].usedStop, CUSTOM_LEFT_TWIPS / TWIPS_PER_PX, `${name}: ${JSON.stringify(first.landings)}`)
    assert.equal(first.landings[0].kind, 'left', `${name}: ${JSON.stringify(first.landings[0])}`)
    assert.equal(first.landings[0].leader, 'underscore', `${name}: ${JSON.stringify(first.landings[0])}`)
    assert.equal(first.landings[1].usedStop, CUSTOM_CENTER_TWIPS / TWIPS_PER_PX, `${name}: ${JSON.stringify(first.landings)}`)
    assert.equal(first.landings[1].kind, 'center', `${name}: ${JSON.stringify(first.landings[1])}`)
    assert.equal(first.landings[1].leader, 'middleDot', `${name}: ${JSON.stringify(first.landings[1])}`)
    // The third tab exhausts the explicit stops and lands on the implicit grid.
    assert.equal(first.landings[2].isDefault, true, `${name}: the third tab did not reach the implicit grid: ${JSON.stringify(first.landings[2])}`)
    assert.equal(first.landings[2].kind, 'left', `${name}: implicit stops must be leaderless left targets: ${JSON.stringify(first.landings[2])}`)
    assert.equal(first.landings[2].leader, null, `${name}: implicit stops must not paint a leader: ${JSON.stringify(first.landings[2])}`)
    assert.equal(first.landings[2].usedStop, 5 * INTERVAL_PX,
      `${name}: implicit grid stop drifted: ${JSON.stringify(first.landings[2])}`)
    assert.equal(first.landings[2].usedStop % INTERVAL_PX, 0,
      `${name}: implicit grid stop is not an interval multiple: ${JSON.stringify(first.landings[2])}`)
    assert(first.landings[2].usedStop > first.landings[2].advancePx + 0.5,
      `${name}: implicit grid stop is not strictly forward of the advance: ${JSON.stringify(first.landings[2])}`)
    // Paragraph 2: long preceding text skips grid stops (actual advance, not ordinal).
    assert.equal(second.landings[0].isDefault, true, `${name}: long-preceding tab did not use the implicit grid: ${JSON.stringify(second.landings[0])}`)
    const expectedSecond = (Math.floor(second.landings[0].advancePx / INTERVAL_PX) + 1) * INTERVAL_PX
    assert(Math.abs(second.landings[0].usedStop - expectedSecond) <= INTERVAL_PX / 2,
      `${name}: implicit grid did not follow the actual advance: ${JSON.stringify(second.landings[0])}`)
    assert(second.landings[0].advancePx > 2 * INTERVAL_PX,
      `${name}: the long-preceding fixture did not actually skip grid stops: ${JSON.stringify(second.landings[0])}`)
    // Paragraph 3: an explicit target before the last custom stop wins; no
    // default stop is inserted between the advance and the explicit target.
    assert.equal(third.landings[0].isDefault, false,
      `${name}: a default stop was inserted before the last explicit custom stop: ${JSON.stringify(third.landings[0])}`)
    assert.equal(third.landings[0].usedStop, CUSTOM_CENTER_TWIPS / TWIPS_PER_PX, `${name}: ${JSON.stringify(third.landings[0])}`)
    for (const entry of [...first.landings, ...second.landings, ...third.landings]) {
      assert(entry.actual !== null && Math.abs(entry.actual - entry.usedStop) <= 1.5,
        `${name}: target landing drifted: ${JSON.stringify(entry)}`)
    }
    pass(`real live+print geometry lands text on the custom stops then the implicit default grid (${name})`,
      { first: first.landings, second: second.landings, third: third.landings })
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
  }, { html: primary.canonicalHtml, geometry, rootStylesChecksum, rootTabDefaults: rootDefaults })
  report.measurements.gate = gate
  assert(!gate.error, `real fit gate threw: ${gate.error}`)
  if (gate.blocked && gate.warnings.some(warning => /word-body-tab-context-unsupported/.test(warning.code))) {
    block('canonicalLayoutSections rootTabDefaults threading',
      `the print gate still refuses the default-interval paragraph (${gate.warnings.map(w => w.code).join(', ')})`)
    throw new Error('BLOCKED: print gate has not threaded rootTabDefaults')
  }
  assert.equal(gate.blocked, false, `real fit gate blocked the supported default-interval tabs: ${JSON.stringify(gate)}`)
  assert(gate.hasTab, 'fit gate did not see the tab spans')
  pass('real canonicalLayoutSections + layoutWarningsBlockPrint accept the default-interval tab paragraph')

  // Leader baselines + visible underscore ink on the real derived print HTML.
  writeFileSync(join(ROOT, 'derived-print.html'), printHtmlForInk ?? '')
  await page.evaluate(({ html }) => {
    const holder = document.querySelector('.tiptap')
    const printRoot = document.createElement('div')
    printRoot.id = 'lexicon-print-pages'
    holder.replaceWith(printRoot)
    printRoot.appendChild(holder)
    holder.classList.add('lexicon-page-content')
    holder.style.transform = 'none'
    holder.innerHTML = html
    for (const paragraph of holder.querySelectorAll('p')) paragraph.style.fontWeight = 'normal'
  }, { html: printHtmlForInk ?? primary.canonicalHtml })
  await page.evaluate(async () => { await document.fonts.ready })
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
  assert(underscoreSpans > 0, 'the led custom stop produced no underscore leader span to probe')
  report.measurements.ink = await assertUnderscoreTabInk(page, '.tiptap span[data-word-tab="true"]')
  pass('underscore leader ink is visibly painted across the measured custom-stop gap')
  await page.screenshot({ path: join(ROOT, 'default-tabs-live.png') })

  // ── Negative refusals (renderer) ───────────────────────────────────────────

  // Stale root styles checksum: the paragraph context binds to the captured styles part.
  const staleStyles = await page.evaluate(({ html, contentWidthPx, rootTabDefaults }) => {
    const holder = document.createElement('div')
    holder.innerHTML = html
    const p = holder.querySelector('p')
    const result = window.bodyTabLayout.applyWordBodyTabsInHtml(p.outerHTML,
      { contentWidthPx, rootStylesChecksum: `sha256:${'0'.repeat(64)}`, rootTabDefaults })
    return { applied: result.applied, refused: result.refused }
  }, { html: primary.canonicalHtml, contentWidthPx: CONTENT_WIDTH_PX, rootTabDefaults: rootDefaults })
  report.refusals.push({ name: 'stale root styles checksum', ...staleStyles })
  assert.equal(staleStyles.applied, 0, `stale styles checksum was accepted: ${JSON.stringify(staleStyles)}`)
  assert(staleStyles.refused.includes('unbound-context'), `stale styles checksum did not refuse as unbound: ${JSON.stringify(staleStyles)}`)
  pass('a stale root styles checksum refuses the default-interval paragraph', staleStyles)

  // Stale root default-interval summary: the settings checksum must bind.
  const staleDefaults = await page.evaluate(({ html, contentWidthPx, rootStylesChecksum, rootTabDefaults }) => {
    const holder = document.createElement('div')
    holder.innerHTML = html
    const p = holder.querySelector('p')
    const forged = { ...rootTabDefaults, settingsChecksum: `sha256:${'1'.repeat(64)}` }
    const result = window.bodyTabLayout.applyWordBodyTabsInHtml(p.outerHTML,
      { contentWidthPx, rootStylesChecksum, rootTabDefaults: forged })
    return { applied: result.applied, refused: result.refused }
  }, { html: primary.canonicalHtml, contentWidthPx: CONTENT_WIDTH_PX, rootStylesChecksum, rootTabDefaults: rootDefaults })
  report.refusals.push({ name: 'stale root default-interval summary', ...staleDefaults })
  assert.equal(staleDefaults.applied, 0, `a forged settings checksum was accepted: ${JSON.stringify(staleDefaults)}`)
  assert(staleDefaults.refused.includes('unbound-context'), `a forged settings checksum did not refuse: ${JSON.stringify(staleDefaults)}`)
  pass('a stale root default-interval summary refuses the paragraph', staleDefaults)

  // Stale paragraph default context: the paragraph's own bodyTabDefaults must match the root.
  const staleParagraph = await page.evaluate(({ html, contentWidthPx, rootStylesChecksum, rootTabDefaults }) => {
    const holder = document.createElement('div')
    holder.innerHTML = html
    const p = holder.querySelector('p')
    const display = JSON.parse(p.getAttribute('data-word-style-display'))
    display.bodyTabDefaults = { ...display.bodyTabDefaults, intervalTwips: 1440 }
    p.setAttribute('data-word-style-display', JSON.stringify(display))
    const result = window.bodyTabLayout.applyWordBodyTabsInHtml(p.outerHTML,
      { contentWidthPx, rootStylesChecksum, rootTabDefaults })
    return { applied: result.applied, refused: result.refused }
  }, { html: primary.canonicalHtml, contentWidthPx: CONTENT_WIDTH_PX, rootStylesChecksum, rootTabDefaults: rootDefaults })
  report.refusals.push({ name: 'stale paragraph default context', ...staleParagraph })
  assert.equal(staleParagraph.applied, 0, `a drifted paragraph default context was accepted: ${JSON.stringify(staleParagraph)}`)
  assert(staleParagraph.refused.includes('unbound-context'), `a drifted paragraph default context did not refuse: ${JSON.stringify(staleParagraph)}`)
  pass('a paragraph default context that drifted from the root summary refuses', staleParagraph)

  // Margin/geometry drift: a captured geometry that cannot hold the stops blocks print.
  const driftGeometry = { ...geometry, left: 12240 - 1440 - 300, right: 1440 }
  const drift = await page.evaluate(({ html, geometry, rootStylesChecksum, rootTabDefaults }) => {
    try {
      const { warnings } = window.canonicalLayout.canonicalLayoutSections(html, geometry, null, undefined,
        { rootStylesChecksum, rootTabDefaults })
      return { blocked: window.printValidation.layoutWarningsBlockPrint(warnings), warnings }
    } catch (error) { return { error: String(error && error.message ? error.message : error) } }
  }, { html: primary.canonicalHtml, geometry: driftGeometry, rootStylesChecksum, rootTabDefaults: rootDefaults })
  report.refusals.push({ name: 'margin/geometry drift', ...drift })
  assert(!drift.error, `margin drift threw instead of refusing: ${drift.error}`)
  assert.equal(drift.blocked, true, `a drifted content box was accepted: ${JSON.stringify(drift)}`)
  pass('a captured geometry that cannot hold the effective stops blocks the real print gate', drift)

  // ── Import-level cases and refusals ────────────────────────────────────────

  /** Count modeled `wordTab` atoms in a model. */
  const countTabs = model => {
    let tabs = 0
    const walk = node => { if (node?.type === 'wordTab') tabs++; node?.content?.forEach(walk) }
    walk(model)
    return tabs
  }

  // 720 fallback: no settings part at all, no custom stops.
  const noSettings = importFixture(packageParts({
    settings: null, withSettings: false,
    styles: stylesXml({ gridded: '' }),
    document: documentXml({ paragraphs: paragraph('<w:pStyle w:val="Gridded"/>', '<w:t>Plain</w:t><w:tab/><w:t>Body</w:t>') })
  }))
  const noSettingsDefaults = noSettings.model?.attrs?.wordBodyTabDefaults ?? null
  report.measurements.noSettings = noSettingsDefaults
  assert(noSettingsDefaults && defaultsModule.isWordBodyTabDefaults(noSettingsDefaults),
    `no-settings package produced no valid root defaults: ${JSON.stringify(noSettingsDefaults)}`)
  assert.equal(noSettingsDefaults.intervalTwips, 720, `Word's 720 fallback interval was not used: ${JSON.stringify(noSettingsDefaults)}`)
  assert.equal(noSettingsDefaults.settingsChecksum, null, JSON.stringify(noSettingsDefaults))
  assert.equal(countTabs(noSettings.model) > 0, true, 'a plain body tab on the 720 fallback grid was not modeled')
  pass('no settings part falls back to the captured 720 twips interval and still models a plain body tab',
    { intervalTwips: noSettingsDefaults.intervalTwips, tabs: countTabs(noSettings.model) })

  // Linked settings with no w:defaultTabStop -> 720, settings checksum still bound.
  const noDefault = importFixture(packageParts({
    settings: `<w:settings xmlns:w="${W}"/>`,
    styles: stylesXml({ gridded: '' }),
    document: documentXml({ paragraphs: paragraph('<w:pStyle w:val="Gridded"/>', '<w:t>Plain</w:t><w:tab/><w:t>Body</w:t>') })
  }))
  const noDefaultDefaults = noDefault.model?.attrs?.wordBodyTabDefaults ?? null
  const noDefaultSettingsBytes = noDefault.parts.find(part => part.name === 'word/settings.xml')?.data ?? null
  report.measurements.noDefault = noDefaultDefaults
  assert(noDefaultDefaults && noDefaultDefaults.intervalTwips === 720,
    `linked settings without a defaultTabStop did not fall back to 720: ${JSON.stringify(noDefaultDefaults)}`)
  assert.equal(noDefaultDefaults.settingsChecksum, noDefaultSettingsBytes ? sha256(noDefaultSettingsBytes) : null,
    `linked settings checksum was not bound: ${JSON.stringify(noDefaultDefaults)}`)
  pass('a linked settings part without w:defaultTabStop falls back to 720 with a bound settings checksum')

  // Relocated settings part reached through the real relationship.
  const relocated = importFixture(packageParts({
    settingsPartName: 'word/custom-settings.xml', settingsTarget: 'custom-settings.xml'
  }))
  const relocatedDefaults = relocated.model?.attrs?.wordBodyTabDefaults ?? null
  const relocatedBytes = relocated.parts.find(part => part.name === 'word/custom-settings.xml')?.data ?? null
  report.measurements.relocated = relocatedDefaults
  assert(relocatedDefaults && relocatedDefaults.intervalTwips === INTERVAL_TWIPS,
    `a relocated settings part was not honored: ${JSON.stringify(relocatedDefaults)}`)
  assert.equal(relocatedDefaults.settingsChecksum, relocatedBytes ? sha256(relocatedBytes) : null,
    `a relocated settings checksum was not bound: ${JSON.stringify(relocatedDefaults)}`)
  pass('a relocated settings part reached through the real relationship is honored', { intervalTwips: relocatedDefaults.intervalTwips })

  // All custom targets cleared -> the implicit grid is restored.
  const cleared = importFixture(packageParts({
    document: documentXml({
      paragraphs: paragraph('<w:pStyle w:val="Gridded"/><w:tabs>' +
        stop('clear', CUSTOM_LEFT_TWIPS) + stop('clear', CUSTOM_CENTER_TWIPS) + '</w:tabs>',
        '<w:t>One</w:t><w:tab/><w:t>Two</w:t>')
    })
  }))
  const clearedContext = defaultsContextOf(cleared.model)
  const clearedTabs = countTabs(cleared.model)
  report.measurements.cleared = { tabs: clearedTabs, bodyTabs: clearedContext.display?.bodyTabs ?? null }
  assert(clearedTabs > 0, 'clearing every custom target did not restore the implicit default grid')
  pass('clearing every custom target restores the implicit default grid', { tabs: clearedTabs })

  // No styles part: null styles checksum, null paragraph style id and no bodyTabs.
  const noStyles = importFixture(packageParts({
    withStyles: false, stylesRel: false,
    document: documentXml({ paragraphs: paragraph('', '<w:t>Plain</w:t><w:tab/><w:t>Body</w:t>') })
  }))
  const noStylesDefaults = noStyles.model?.attrs?.wordBodyTabDefaults ?? null
  const noStylesDisplay = defaultsContextOf(noStyles.model).display
  report.measurements.noStyles = { defaults: noStylesDefaults, display: noStylesDisplay }
  assert(noStylesDefaults && noStylesDefaults.stylesChecksum === null,
    `a styles-free package did not report a null styles checksum: ${JSON.stringify(noStylesDefaults)}`)
  assert.equal(noStylesDisplay?.bodyTabs ?? null, null,
    `a styles-free paragraph must not carry a bodyTabs context: ${JSON.stringify(noStylesDisplay)}`)
  pass('a styles-free package reports a null styles checksum and no inherited bodyTabs context')

  // Orphan styles are never default authority.
  const orphan = importFixture(packageParts({ stylesRel: false }))
  report.refusals.push({ name: 'orphan styles default stops', modeledTabs: countTabs(orphan.model) })
  assert.equal(countTabs(orphan.model), 0, 'an orphan styles part granted default-stop authority')
  pass('orphan styles default stops stay unproven and the tab paragraph stays source-protected')

  // Invalid settings intervals (0 / out of range / non-integer / duplicate /
  // foreign / external) refuse the default grid; legacy VALID explicit stops
  // stay modeled. These fixtures carry NO custom stops, so the default grid is
  // the only tab source and an invalid interval must protect the paragraph.
  const plainStyles = stylesXml({ gridded: '' })
  const plainDocument = documentXml({ paragraphs: paragraph('<w:pStyle w:val="Gridded"/>', '<w:t>Plain</w:t><w:tab/><w:t>Body</w:t>') })
  const invalidSettings = [
    ['interval 0', packageParts({ settings: settingsXml(0), styles: plainStyles, document: plainDocument })],
    ['interval out of range', packageParts({ settings: settingsXml(999999), styles: plainStyles, document: plainDocument })],
    ['interval non-integer', packageParts({ settings: settingsXml('960.5'), styles: plainStyles, document: plainDocument })],
    ['duplicate defaultTabStop', packageParts({
      styles: plainStyles, document: plainDocument,
      settings: `<w:settings xmlns:w="${W}"><w:defaultTabStop w:val="960"/><w:defaultTabStop w:val="720"/></w:settings>`
    })],
    ['foreign defaultTabStop attribute', packageParts({
      styles: plainStyles, document: plainDocument,
      settings: `<w:settings xmlns:w="${W}"><w:defaultTabStop xmlns:x="urn:foreign" x:val="960"/></w:settings>`
    })],
    ['external settings relationship', packageParts({ styles: plainStyles, document: plainDocument, settingsMode: 'External' })]
  ]
  for (const [name, parts] of invalidSettings) {
    const model = importWordFidelity(writeZipParts(parts))
    report.refusals.push({ name: `invalid default settings: ${name}`, modeledTabs: countTabs(model),
      defaults: model?.attrs?.wordBodyTabDefaults ?? null })
    assert.equal(countTabs(model), 0, `an invalid default settings fixture (${name}) was modeled instead of source-protected`)
  }
  pass('invalid default settings intervals (0/out-of-range/non-integer/duplicate/foreign/external) stay source-protected')

  // Valid legacy explicit stops stay modeled even when the default settings are invalid.
  const explicitWithBadDefaults = importFixture(packageParts({
    settings: settingsXml(0),
    document: documentXml({ paragraphs: paragraph(
      `<w:pStyle w:val="Gridded"/><w:tabs>${stop('left', CUSTOM_LEFT_TWIPS)}</w:tabs>`,
      '<w:t>One</w:t><w:tab/><w:t>Two</w:t>') })
  }))
  report.measurements.explicitWithBadDefaults = { tabs: countTabs(explicitWithBadDefaults.model) }
  assert(countTabs(explicitWithBadDefaults.model) > 0,
    'a valid explicit stop was dropped because the default settings were invalid')
  pass('legacy valid explicit stops stay modeled when only the default settings are invalid',
    { tabs: countTabs(explicitWithBadDefaults.model) })

  // Source protection: constructs outside the default-interval slice stay unmodeled.
  const unsupported = [
    ['wrapped/bidi', packageParts({ document: documentXml({
      paragraphs: paragraph('<w:pStyle w:val="Gridded"/><w:bidi/>', '<w:t>One</w:t><w:tab/><w:t>Two</w:t>') }) })],
    ['numbered', packageParts({ document: documentXml({
      paragraphs: paragraph('<w:pStyle w:val="Gridded"/><w:numPr><w:ilvl w:val="0"/><w:numId w:val="1"/></w:numPr>',
        '<w:t>One</w:t><w:tab/><w:t>Two</w:t>') }) })],
    ['heading', packageParts({ document: documentXml({
      paragraphs: paragraph('<w:pStyle w:val="Heading1"/><w:outlineLvl w:val="0"/>', '<w:t>One</w:t><w:tab/><w:t>Two</w:t>') }) })],
    ['nonzero indent', packageParts({ document: documentXml({
      paragraphs: paragraph(`<w:pStyle w:val="Gridded"/><w:ind w:left="720"/>`, '<w:t>One</w:t><w:tab/><w:t>Two</w:t>') }) })],
    ['stop past max position', packageParts({
      styles: stylesXml({ gridded: stop('left', 32000) }),
      document: documentXml({ paragraphs: paragraph('<w:pStyle w:val="Gridded"/>', '<w:t>One</w:t><w:tab/><w:t>Two</w:t>') }) })],
    ['table cell', packageParts({ document: `<w:document xmlns:w="${W}" xmlns:r="${R}"><w:body><w:tbl><w:tblGrid><w:gridCol w:w="9000"/></w:tblGrid>` +
      '<w:tr><w:tc>' + paragraph('<w:pStyle w:val="Gridded"/>', '<w:t>One</w:t><w:tab/><w:t>Two</w:t>') + '</w:tc></w:tr></w:tbl>' +
      '<w:sectPr><w:pgSz w:w="12240" w:h="15840"/><w:pgMar w:top="1440" w:right="1440" w:bottom="1440" w:left="1440"/></w:sectPr></w:body></w:document>' })],
    ['note body', packageParts({ document: `<w:document xmlns:w="${W}" xmlns:r="${R}"><w:body>` +
      paragraph('<w:pStyle w:val="Gridded"/>', '<w:t>One</w:t><w:footnoteReference w:id="2"/><w:tab/><w:t>Two</w:t>') +
      '<w:sectPr><w:pgSz w:w="12240" w:h="15840"/><w:pgMar w:top="1440" w:right="1440" w:bottom="1440" w:left="1440"/></w:sectPr></w:body></w:document>' })],
    ['multi-column section', packageParts({ document: `<w:document xmlns:w="${W}" xmlns:r="${R}"><w:body>` +
      paragraph('<w:pStyle w:val="Gridded"/>', '<w:t>One</w:t><w:tab/><w:t>Two</w:t>') +
      '<w:sectPr><w:pgSz w:w="12240" w:h="15840"/><w:pgMar w:top="1440" w:right="1440" w:bottom="1440" w:left="1440"/>' +
      '<w:cols w:num="2"/></w:sectPr></w:body></w:document>' })]
  ]
  for (const [name, parts] of unsupported) {
    let tabs = 0
    let error = null
    try { tabs = countTabs(importWordFidelity(writeZipParts(parts))) }
    catch (cause) { error = String(cause && cause.message ? cause.message : cause) }
    report.refusals.push({ name: `outside default-interval slice: ${name}`, modeledTabs: tabs, ...(error ? { error } : {}) })
    assert.equal(tabs, 0, `${name} was modeled instead of source-protected`)
  }
  pass('wrapped/bidi, numbered, headings, tables, notes, columns and indents stay outside the default-interval slice')

  // Non-fitting first eligible explicit stop must not fall through to the default grid.
  const narrowGeometry = { ...geometry, left: 12240 - 1440 - 600, right: 1440 } // 600 twips == 40 px content
  const nonFitting = await page.evaluate(({ html, geometry, rootStylesChecksum, rootTabDefaults }) => {
    try {
      const { warnings } = window.canonicalLayout.canonicalLayoutSections(html, geometry, null, undefined,
        { rootStylesChecksum, rootTabDefaults })
      return { blocked: window.printValidation.layoutWarningsBlockPrint(warnings), warnings }
    } catch (error) { return { error: String(error && error.message ? error.message : error) } }
  }, { html: primary.canonicalHtml, geometry: narrowGeometry, rootStylesChecksum, rootTabDefaults: rootDefaults })
  report.refusals.push({ name: 'non-fitting explicit stop must not fall through to the default grid', ...nonFitting })
  assert(!nonFitting.error, `non-fitting explicit stop threw instead of refusing: ${nonFitting.error}`)
  assert.equal(nonFitting.blocked, true, `a non-fitting explicit stop fell through to the default grid: ${JSON.stringify(nonFitting)}`)
  pass('a non-fitting first eligible explicit stop refuses instead of falling through to the default grid')

  // A wrapped (multi-line) tab paragraph refuses rather than advancing a
  // default stop across lines.
  const wrapped = await page.evaluate(({ html, contentWidthPx, rootStylesChecksum, rootTabDefaults }) => {
    const holder = document.createElement('div')
    holder.innerHTML = html
    const p = holder.querySelector('p')
    const lead = p.querySelector('span')
    lead.textContent = 'Wrapped preceding run that must overflow the content box. '.repeat(20)
    const result = window.bodyTabLayout.applyWordBodyTabsInHtml(p.outerHTML,
      { contentWidthPx, rootStylesChecksum, rootTabDefaults })
    return { applied: result.applied, refused: result.refused }
  }, { html: primary.canonicalHtml, contentWidthPx: CONTENT_WIDTH_PX, rootStylesChecksum, rootTabDefaults: rootDefaults })
  report.refusals.push({ name: 'wrapped multi-line tab paragraph', ...wrapped })
  assert.equal(wrapped.applied, 0, `a wrapped tab paragraph was measured: ${JSON.stringify(wrapped)}`)
  assert(wrapped.refused.length > 0, `a wrapped tab paragraph did not refuse: ${JSON.stringify(wrapped)}`)
  pass('a wrapped multi-line tab paragraph refuses instead of advancing a default stop across lines', wrapped)

  report.passed = true
  console.log('DEFAULT BODY TAB MEASUREMENT SMOKE PASSED')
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
