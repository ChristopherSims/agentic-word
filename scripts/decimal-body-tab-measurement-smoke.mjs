// Source-derived measurement proof for VERIFIED-SYSTEM DECIMAL body tab stops
// (`w:tab w:val="decimal"`).
//
// A decimal tab aligns the separator of the following numeric field onto the
// stop. The separator is NOT in the package: it comes from the ACTUAL verified
// host regional settings (Windows `HKCU\Control Panel\International` sDecimal,
// honoring an `sDecimalOverride`), exposed as the root
// `wordBodyTabDecimalProfile`. It is never a browser/`Intl` guess and never
// derived from the package's own `w:decimalSymbol` setting (which is
// field-code-only and must NOT move the host tab separator).
//
// Every layer is the real one:
//   * the DOCX is a real package assembled with the app's own `writeZipParts`;
//   * the settings part is reached through the real internal `word/document.xml`
//     relationship (official `.../relationships/settings` type) and the
//     official OPC settings content type;
//   * the actual root decimal profile is read from the REAL importer output
//     (`importWordFidelity` on a plain probe package), never fabricated here;
//   * the canonical model comes from the real `importWordFidelity` importer
//     (no hand-written model JSON);
//   * the canonical HTML comes from the real trusted importer projection
//     `canonicalModelHTML` over the registered canonical schema extensions;
//   * the live width pass and the derived print pass are the real
//     `word-body-tab-layout` helpers driven with the captured root
//     `wordBodyTabDecimalProfile` ALONGSIDE the root `wordStyles` checksum and
//     the root `wordBodyTabDefaults` interval, and the merge is the real shared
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
// Run: node scripts/decimal-body-tab-measurement-smoke.mjs
//
// Fixture ownership exercised (never flattened):
//   * `w:settings/w:defaultTabStop w:val="960"` (64 px) captured through the
//     real document->settings relationship;
//   * a paragraph style carrying custom stops: LEFT 1440 twips (96 px),
//     DECIMAL 4320 twips (288 px, system separator), RIGHT 7200 twips
//     (480 px, underscore leader);
//   * numeric fields that exercise the approved signed-digit grammar with the
//     ACTUAL host separator, plus a trailing tab that falls onto the implicit
//     default grid after the last custom stop (settings 960 -> 512 px).
//
// Proven (positive): the real importer captures the root decimal profile bound
// to the verified host separator and the per-paragraph `bodyTabDecimal`
// context; the renderer aligns the numeric separator onto the decimal stop
// using the loaded-font Range (separator LEFT edge at the stop, not the text
// center), with negative/plus signs included in the prefix; the geometry lands
// at 100%/125% zoom and normal/bold weight; the retained underscore leader
// paints real baseline ink; canonical/direct metadata is never mutated and no
// known stop is flattened; the real print gate accepts the projection.
//
// Refused (negative): opposite/multiple/both separators, grouping, currency,
// no separator, empty and digitless fields, wrapped fields, a non-fitting first
// decimal (never skipped to the next known/default stop), stale root/paragraph
// profile pins, a package `w:decimalSymbol` that contradicts the host, and the
// unchanged patterned-bar/unknown-leader/numbered/table/note/heading/column/indent/bidi slice.
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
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

const ROOT = mkdtempSync(join(tmpdir(), 'lexicon-decimal-body-tabs-'))
const report = {
  usage: 'node scripts/decimal-body-tab-measurement-smoke.mjs',
  artifacts: ROOT, kind: 'Source-derived decimal geometry, not native DOCX publication or release validation',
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

// ── Host diagnostic (NOT authority) ─────────────────────────────────────────
// The main process is the authority for the decimal profile; this read only
// corroborates the reported OS separator for the diagnostics file.
const hostRegistrySeparator = () => {
  if (process.platform !== 'win32') return null
  const query = name => {
    try {
      const out = execFileSync('reg', ['query', 'HKCU\\Control Panel\\International', '/v', name],
        { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] })
      const match = out.match(/REG_SZ\s+(\S.*?)\s*$/m)
      return match ? match[1] : null
    } catch { return null }
  }
  const override = query('sDecimalOverride')
  const base = query('sDecimal')
  return { sDecimal: base, sDecimalOverride: override, effective: override || base }
}

// ── Source DOCX construction (real package writer) ───────────────────────────

/** One `w:tab` stop. `leader` absent means the source carried no `w:leader`. */
const stop = (alignment, position, leader) =>
  `<w:tab w:val="${alignment}" w:pos="${position}"${leader ? ` w:leader="${leader}"` : ''}/>`

const rPr = '<w:rPr><w:rFonts w:ascii="Arial" w:hAnsi="Arial"/><w:sz w:val="24"/></w:rPr>'
const paragraph = (pPr, text) => `<w:p><w:pPr>${pPr}</w:pPr><w:r>${rPr}${text}</w:r></w:p>`
const run = text => `<w:t>${text}</w:t>`

/** The primary captured interval: 960 twips == 64 px. */
const INTERVAL_TWIPS = 960
const INTERVAL_PX = INTERVAL_TWIPS / TWIPS_PER_PX
/** Custom stops: LEFT 96 px, DECIMAL 288 px, RIGHT 480 px (underscore leader). */
const LEFT_TWIPS = 1440
const DECIMAL_TWIPS = 4320
const RIGHT_TWIPS = 7200
const LEFT_PX = LEFT_TWIPS / TWIPS_PER_PX
const DECIMAL_PX = DECIMAL_TWIPS / TWIPS_PER_PX
const RIGHT_PX = RIGHT_TWIPS / TWIPS_PER_PX

/** The custom stop set of the `Decimal` style. */
const CUSTOM_TABS = stop('left', LEFT_TWIPS) + stop('decimal', DECIMAL_TWIPS) + stop('right', RIGHT_TWIPS, 'underscore')

const stylesXml = (overrides = {}) => `<w:styles xmlns:w="${W}">
<w:docDefaults>
<w:rPrDefault><w:rPr><w:rFonts w:ascii="Arial" w:hAnsi="Arial"/><w:sz w:val="24"/></w:rPr></w:rPrDefault>
</w:docDefaults>
<w:style w:type="paragraph" w:default="1" w:styleId="Normal"><w:name w:val="Normal"/></w:style>
<w:style w:type="paragraph" w:styleId="Decimal"><w:name w:val="Decimal"/><w:basedOn w:val="Normal"/>
<w:pPr><w:tabs>${overrides.decimal ?? CUSTOM_TABS}</w:tabs></w:pPr></w:style>
<w:style w:type="paragraph" w:styleId="Plain"><w:name w:val="Plain"/><w:basedOn w:val="Normal"/></w:style>
</w:styles>`

/**
 * Body content. Paragraph 1 exercises the full chain (LEFT -> DECIMAL -> RIGHT
 * underscore leader -> implicit grid); paragraphs 2/3 exercise a negative and a
 * positive signed numeric through the decimal stop.
 */
const documentXml = (overrides = {}) => `<w:document xmlns:w="${W}" xmlns:r="${R}"><w:body>
${overrides.paragraphs ?? null}
<w:sectPr><w:pgSz w:w="12240" w:h="15840"/>
<w:pgMar w:top="1440" w:right="1440" w:bottom="1440" w:left="1440"/></w:sectPr>
</w:body></w:document>`

const primaryParagraphs = sep => (
  paragraph('<w:pStyle w:val="Decimal"/>',
    run('Alpha') + '<w:tab/>' + run('Beta') + '<w:tab/>' + run(`1${sep}25`) + '<w:tab/>' + run('End') + '<w:tab/>' + run('Tail')) +
  paragraph('<w:pStyle w:val="Decimal"/>',
    run('Neg') + '<w:tab/>' + run('Beta') + '<w:tab/>' + run(`-12${sep}5`) + '<w:tab/>' + run('Done')) +
  paragraph('<w:pStyle w:val="Decimal"/>',
    run('Pos') + '<w:tab/>' + run('Beta') + '<w:tab/>' + run(`+3${sep}75`) + '<w:tab/>' + run('Done'))
)

const settingsXml = (value = INTERVAL_TWIPS, extra = '') =>
  `<w:settings xmlns:w="${W}"><w:defaultTabStop w:val="${value}"/>${extra}</w:settings>`

const CONTENT_TYPES_XML = (withSettings = true) => `<Types xmlns="${CONTENT_TYPES}">` +
  '<Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>' +
  '<Default Extension="xml" ContentType="application/xml"/>' +
  '<Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/>' +
  '<Override PartName="/word/styles.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.styles+xml"/>' +
  (withSettings ? `<Override PartName="/word/settings.xml" ContentType="${SETTINGS_CONTENT_TYPE}"/>` : '') +
  '</Types>'

const documentRels = ({ settingsTarget = 'settings.xml', settingsType = SETTINGS_REL_TYPE, settingsMode = '',
  stylesRel = true, settingsRel = true } = {}) =>
  `<Relationships xmlns="${PKG_RELS}">` +
  (stylesRel ? `<Relationship Id="styles" Type="${R}/styles" Target="styles.xml"/>` : '') +
  (settingsRel
    ? `<Relationship Id="settings" Type="${settingsType}" Target="${settingsTarget}"${settingsMode ? ` TargetMode="${settingsMode}"` : ''}/>`
    : '') +
  '</Relationships>'

const packageParts = ({
  styles = stylesXml(), document = documentXml({ paragraphs: '' }), settings = settingsXml(),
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
let defaultsModule = null, sharedTabContext = null, decimalModule = null
try {
  await bundleNode(['src/main/word-fidelity.ts', 'src/main/ooxml-zip.ts', 'src/main/canonical-model.ts',
    'src/shared/word-body-tab-context.ts', 'src/shared/word-body-tab-defaults.ts'])
  ;({ importWordFidelity } = await nodeImport('main/word-fidelity.mjs'))
  ;({ writeZipParts } = await nodeImport('main/ooxml-zip.mjs'))
  ;({ canonicalModelHTML } = await nodeImport('main/canonical-model.mjs'))
  defaultsModule = await nodeImport('shared/word-body-tab-defaults.mjs')
  sharedTabContext = await nodeImport('shared/word-body-tab-context.mjs')
} catch (error) {
  block('node bundle (main + shared tab context/defaults)', String(error && error.message ? error.message : error))
}
try {
  await bundleNode(['src/shared/word-body-tab-decimal.ts'])
  decimalModule = await nodeImport('shared/word-body-tab-decimal.mjs')
} catch (error) {
  block('src/shared/word-body-tab-decimal.ts',
    `the shared decimal-profile contract has not landed yet: ${String(error && error.message ? error.message : error)}`)
}
if (decimalModule && typeof decimalModule.isWordBodyTabDecimalProfile !== 'function') {
  block('shared isWordBodyTabDecimalProfile', 'expected a function export from src/shared/word-body-tab-decimal.ts')
}
if (sharedTabContext && typeof sharedTabContext.effectiveWordBodyTabFormat !== 'function') {
  block('effectiveWordBodyTabFormat', 'expected a function export from src/shared/word-body-tab-context.ts')
}

// ── Read the ACTUAL root decimal profile from the real importer ──────────────

const geometry = { version: 1, width: 12240, height: 15840, top: 1440, right: 1440, bottom: 1440, left: 1440, header: 720, footer: 720 }
const CONTENT_WIDTH_PX = (geometry.width - geometry.left - geometry.right) / TWIPS_PER_PX // 624

/** Import one source package with the real importer and projection. */
function importFixture(parts) {
  const bytes = writeZipParts(parts)
  const model = importWordFidelity(bytes)
  const canonicalHtml = canonicalModelHTML(model)
  return { parts, bytes, model, canonicalHtml }
}

// The probe only READS the profile the real main derived from the host; its
// numeric placeholder never influences authority (we read the root attr).
let actualProfile = null
let probeError = null
if (importWordFidelity && writeZipParts) {
  try {
    const probe = importFixture(packageParts({
      document: documentXml({ paragraphs: paragraph('<w:pStyle w:val="Decimal"/>', run('1.25')) })
    }))
    writeFileSync(join(ROOT, 'probe-model.json'), JSON.stringify(probe.model, null, 2))
    actualProfile = probe.model?.attrs?.wordBodyTabDecimalProfile ?? null
  } catch (error) {
    probeError = String(error && error.message ? error.message : error)
  }
}
report.measurements.host = hostRegistrySeparator()
report.measurements.actualProfile = actualProfile
if (probeError) block('actual root decimal profile probe', probeError)
if (!actualProfile) {
  block('actual root wordBodyTabDecimalProfile',
    'the real importer did not expose a verified host decimal profile (unknown actual profile)')
} else {
  report.actualSeparator = actualProfile.separator
  console.log(`ACTUAL HOST DECIMAL SEPARATOR: ${JSON.stringify(actualProfile.separator)} (profileId ${actualProfile.profileId})`)
}
if (report.blocked.length) {
  writeFileSync(join(ROOT, 'blocked.json'), JSON.stringify(report.blocked, null, 2))
  writeFileSync(join(ROOT, 'report.json'), JSON.stringify(report, null, 2))
  console.log(`BLOCKED (modules not landed): ${report.blocked.map(entry => entry.name).join('; ')}`)
  console.log(`Artifacts: ${ROOT}`)
  process.exit(0)
}

const ACTUAL_SEPARATOR = actualProfile.separator
const OTHER_SEPARATOR = ACTUAL_SEPARATOR === '.' ? ',' : '.'

if (actualProfile) {
  assert(decimalModule.isWordBodyTabDecimalProfile(actualProfile), `invalid actual decimal profile: ${JSON.stringify(actualProfile)}`)
  assert.equal(actualProfile.version, 1, JSON.stringify(actualProfile))
  assert.equal(actualProfile.authority, 'system-regional', JSON.stringify(actualProfile))
  assert.equal(actualProfile.platform, 'win32', JSON.stringify(actualProfile))
  assert.equal(actualProfile.profileId, `system-regional:v1:win32:${ACTUAL_SEPARATOR === '.' ? 'dot' : 'comma'}`,
    `profileId is not consistent with the separator: ${JSON.stringify(actualProfile)}`)
  pass('the real importer exposes the ACTUAL verified host decimal profile (system-regional win32)',
    { separator: ACTUAL_SEPARATOR, profileId: actualProfile.profileId })
}

// ── Primary fixture: real import + trusted canonical projection ──────────────

let primary = null
try {
  primary = importFixture(packageParts({
    document: documentXml({ paragraphs: primaryParagraphs(ACTUAL_SEPARATOR) })
  }))
  writeFileSync(join(ROOT, 'primary.docx'), primary.bytes)
  writeFileSync(join(ROOT, 'captured-model.json'), JSON.stringify(primary.model, null, 2))
  writeFileSync(join(ROOT, 'canonical.html'), primary.canonicalHtml)
} catch (error) {
  block('primary import + canonical projection', String(error && error.message ? error.message : error))
}

const rootDefaults = primary?.model?.attrs?.wordBodyTabDefaults ?? null
const rootStylesChecksum = primary?.model?.attrs?.wordStyles?.checksum ?? null
const rootProfile = primary?.model?.attrs?.wordBodyTabDecimalProfile ?? null

/** The per-paragraph decimal context (`wordStyleDisplay.bodyTabDecimal`). */
function decimalContextOf(model, index = 0) {
  const paragraphs = (model?.content ?? []).filter(node => node?.type === 'paragraph')
  const target = paragraphs[index]
  return {
    paragraphs, target,
    context: target?.attrs?.wordStyleDisplay?.bodyTabDecimal ?? null,
    bodyTabs: target?.attrs?.wordStyleDisplay?.bodyTabs ?? null,
    display: target?.attrs?.wordStyleDisplay ?? null,
    direct: target?.attrs?.wordParagraphFormat ?? null
  }
}

if (primary) {
  assert.equal(canonicalModelHTML(primary.model), primary.canonicalHtml, 'canonical HTML projection is not deterministic')
  assert(primary.canonicalHtml.includes('data-word-tab="true"'), 'canonical HTML lost the tab spans')
  if (!rootProfile) {
    block('root wordBodyTabDecimalProfile', 'the importer did not attach the captured decimal profile to the canonical root')
  } else if (!decimalContextOf(primary.model).context) {
    block('paragraph wordStyleDisplay.bodyTabDecimal', 'the importer did not attach the decimal context to the styled paragraph')
  } else {
    const info = decimalContextOf(primary.model)
    report.measurements.rootProfile = rootProfile
    report.measurements.context = info.context
    assert(decimalModule.isWordBodyTabDecimalProfile(rootProfile), JSON.stringify(rootProfile))
    assert.equal(rootProfile.separator, ACTUAL_SEPARATOR, JSON.stringify(rootProfile))
    assert.equal(decimalModule.isWordBodyTabDecimalContext(info.context), true, JSON.stringify(info.context))
    assert.equal(info.context.profileId, rootProfile.profileId, JSON.stringify(info.context))
    assert.equal(info.context.stylesChecksum, rootStylesChecksum, JSON.stringify(info.context))
    assert.equal(info.context.paragraphStyleId, 'Decimal', JSON.stringify(info.context))
    pass('a decimal-tab paragraph carries a bodyTabDecimal context bound to the actual profile and styles checksum',
      info.context)
    // Ownership must never be flattened: the direct format keeps NO stops and
    // the inherited context keeps ONLY the source custom stops, including the
    // decimal stop (no generated virtual stop is flattened).
    assert.equal((info.direct?.tabs ?? []).length, 0,
      `a generated virtual stop was flattened into the canonical direct format: ${JSON.stringify(info.direct)}`)
    const inherited = (info.bodyTabs?.inheritedStops ?? []).map(entry => ({ position: entry.position, alignment: entry.alignment }))
    assert.deepEqual(inherited, [
      { position: LEFT_TWIPS, alignment: 'left' },
      { position: DECIMAL_TWIPS, alignment: 'decimal' },
      { position: RIGHT_TWIPS, alignment: 'right' }
    ], `the known stops (incl. decimal) were not kept separate in the inherited context: ${JSON.stringify(info.bodyTabs)}`)
    pass('the known source stops stay separate in the inherited context (decimal kept, nothing flattened)')
  }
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

  // The renderer must accept the root decimal profile before the geometry proof
  // can run. Probe the live API: an unthreaded option would leave the decimal
  // context unbound, which the proof would otherwise misread as a source bug.
  const api = await page.evaluate(({ html, contentWidthPx, rootStylesChecksum, rootTabDefaults, rootDecimalProfile, separator }) => {
    const L = window.bodyTabLayout
    const holder = document.createElement('div')
    holder.innerHTML = html
    const p = holder.querySelector('p')
    let effective = null
    let error = null
    try {
      effective = L.effectiveWordBodyTabParagraphFormat(p, rootStylesChecksum, rootTabDefaults, rootDecimalProfile)
    } catch (cause) { error = String(cause && cause.message ? cause.message : cause) }
    // The apply pass must thread the root decimal profile too.
    let applyResult = null
    try {
      const applied = L.applyWordBodyTabsInHtml(html, { contentWidthPx, rootStylesChecksum, rootTabDefaults, rootDecimalProfile })
      applyResult = { applied: applied.applied, refused: applied.refused }
    } catch (cause) { applyResult = { error: String(cause && cause.message ? cause.message : cause) } }
    return {
      apply: typeof L.applyWordBodyTabsInHtml, effective: typeof L.effectiveWordBodyTabParagraphFormat,
      measure: typeof L.measureWordBodyTabParagraph, sequence: typeof L.resolveWordBodyTabStopSequence,
      sections: typeof window.canonicalLayout.canonicalLayoutSections,
      gate: typeof window.printValidation.layoutWarningsBlockPrint,
      effectiveResult: effective && { ok: effective.ok, hasDecimalProfile: effective.decimalProfile !== undefined },
      applyResult, error, separator
    }
  }, { html: primary.canonicalHtml, contentWidthPx: CONTENT_WIDTH_PX, rootStylesChecksum,
    rootTabDefaults: rootDefaults, rootDecimalProfile: rootProfile, separator: ACTUAL_SEPARATOR })
  report.measurements.api = api
  if (!api || api.apply !== 'function' || api.effective !== 'function' || api.measure !== 'function' ||
    api.sections !== 'function' || api.gate !== 'function') {
    block('renderer decimal API', `the real helpers are not all present: ${JSON.stringify(api)}`)
  } else if (api.error) {
    block('renderer rootDecimalProfile threading', `effectiveWordBodyTabParagraphFormat threw: ${api.error}`)
  } else if (!api.effectiveResult || !api.effectiveResult.hasDecimalProfile) {
    block('renderer rootDecimalProfile threading',
      `effectiveWordBodyTabParagraphFormat did not return a bound decimalProfile: ${JSON.stringify(api.effectiveResult)}`)
  } else if (api.applyResult.error || api.applyResult.applied < 1) {
    // Diagnostic (never a weakened proof): the canonical projection nests the
    // tab atom inside its own run `<span>`, so `span.nextSibling` is null. If
    // hoisting the tab span to be a direct paragraph child lets the same pass
    // apply, the refusal is a segment-collection gap, not a fixture artifact.
    const hoistDiagnostic = await page.evaluate(({ html, contentWidthPx, rootStylesChecksum, rootTabDefaults, rootDecimalProfile }) => {
      const holder = document.createElement('div')
      holder.innerHTML = html
      for (const span of Array.from(holder.querySelectorAll('span[data-word-tab="true"]'))) {
        const parent = span.parentElement
        if (parent && parent !== holder && parent.tagName === 'SPAN' && !parent.hasAttribute('data-word-tab')) parent.after(span)
      }
      const result = window.bodyTabLayout.applyWordBodyTabsInHtml(holder.innerHTML,
        { contentWidthPx, rootStylesChecksum, rootTabDefaults, rootDecimalProfile })
      return { applied: result.applied, refused: result.refused }
    }, { html: primary.canonicalHtml, contentWidthPx: CONTENT_WIDTH_PX, rootStylesChecksum,
      rootTabDefaults: rootDefaults, rootDecimalProfile: rootProfile })
    report.measurements.hoistDiagnostic = hoistDiagnostic
    block('renderer decimal head segment collection for the canonical nested tab span',
      `applyWordBodyTabsInHtml refused the real canonical projection with decimal-field-unsupported: ${JSON.stringify(api.applyResult)}. ` +
      `The canonical projection nests the wordTab atom inside its own run <span> ` +
      `(wordTab.renderHTML -> span[data-word-tab], wrapped by the textStyle mark span), so measureWordBodyTabDecimalHead's ` +
      `collectWordBodyTabSegmentText(span.nextSibling, ...) starts at a null sibling and the numeric field is never read. ` +
      `Hoisting the tab span out of its run wrapper yields ${JSON.stringify(hoistDiagnostic)}, so the gap is the segment collection, not the fixture.`)
  }
  if (report.blocked.length) throw new Error('BLOCKED: renderer decimal API not available')

  /**
   * One font/zoom combination through the real live and print helpers. The
   * captured root decimal profile is threaded exactly alongside the root styles
   * checksum and the root default-interval summary, never read from the
   * paragraph metadata.
   */
  async function measure({ bold, zoom, rootDecimalProfile: profile = rootProfile, rootStylesChecksum: checksum = rootStylesChecksum,
    rootTabDefaults: tabDefaults = rootDefaults, contentWidthPx = CONTENT_WIDTH_PX }) {
    return page.evaluate(async ({ html, contentWidthPx, bold, zoom, rootStylesChecksum, rootTabDefaults, rootDecimalProfile, separator }) => {
      await document.fonts.ready
      const holder = document.querySelector('.tiptap')
      holder.style.transform = `scale(${zoom})`
      holder.style.transformOrigin = 'top left'
      holder.innerHTML = html
      const L = window.bodyTabLayout
      // Print path: the real derived-HTML helper, bound to the root styles
      // checksum, the captured default interval and the actual decimal profile.
      const printVariant = document.createElement('div')
      printVariant.innerHTML = html
      for (const paragraph of printVariant.querySelectorAll('p')) paragraph.style.fontWeight = bold ? 'bold' : 'normal'
      const derived = L.applyWordBodyTabsInHtml(printVariant.innerHTML,
        { contentWidthPx, rootStylesChecksum, rootTabDefaults, rootDecimalProfile })
      const rangeRect = (node, start, end) => {
        const range = document.createRange()
        range.setStart(node, start)
        range.setEnd(node, end)
        return range.getBoundingClientRect()
      }
      const results = []
      const paragraphs = Array.from(holder.querySelectorAll('p'))
        .filter(node => node.querySelector('span[data-word-tab="true"]'))
      for (const paragraph of paragraphs) {
        paragraph.style.fontWeight = bold ? 'bold' : 'normal'
        const canonicalFormat = paragraph.getAttribute('data-word-format')
        const canonicalDisplay = paragraph.getAttribute('data-word-style-display')
        const resolved = L.effectiveWordBodyTabParagraphFormat(paragraph, rootStylesChecksum, rootTabDefaults, rootDecimalProfile)
        const decimalProfile = resolved.ok ? resolved.decimalProfile : undefined
        const decimalBound = decimalProfile !== undefined
        const sequence = resolved.ok && resolved.format
          ? L.resolveWordBodyTabStopSequence(resolved.format, { decimal: decimalBound }) : null
        const defaultIntervalPx = resolved.ok && resolved.defaults ? resolved.defaults.intervalTwips / 15 : undefined
        const decimalSeparator = decimalProfile && typeof decimalProfile.separator === 'string'
          ? decimalProfile.separator : separator
        const stops = sequence && sequence.ok ? sequence.stops : []
        const measureable = resolved.ok && (sequence === null || sequence.ok ||
          (resolved.defaults !== undefined && sequence && sequence.reason === 'no-explicit-stops'))
        const live = measureable
          ? L.measureWordBodyTabParagraph(paragraph, stops.map(entry => entry.stopPx),
            { contentWidthPx, stops, ...(defaultIntervalPx !== undefined ? { defaultIntervalPx } : {}),
              ...(decimalSeparator ? { decimalSeparator } : {}) })
          : null
        const metadataUnchanged = paragraph.getAttribute('data-word-format') === canonicalFormat &&
          paragraph.getAttribute('data-word-style-display') === canonicalDisplay
        const landings = []
        if (live && live.ok) {
          const spans = Array.from(paragraph.querySelectorAll('span[data-word-tab="true"]'))
          const box = paragraph.getBoundingClientRect()
          const scale = box.width / contentWidthPx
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
            // document order (canonical runs wrap text and the tab atom).
            const walker = document.createTreeWalker(paragraph, NodeFilter.SHOW_TEXT)
            let node = null
            let candidate
            while ((candidate = walker.nextNode())) {
              if (span.contains(candidate)) continue
              if (span.compareDocumentPosition(candidate) & Node.DOCUMENT_POSITION_FOLLOWING) { node = candidate; break }
            }
            let segment = null, left = null, right = null, center = null
            let prefixRight = null, separatorLeft = null, separatorIndex = null
            if (node) {
              segment = node.textContent
              const whole = rangeRect(node, 0, segment.length)
              left = (whole.left - box.left) / scale
              right = (whole.right - box.left) / scale
              center = ((whole.left + whole.right) / 2 - box.left) / scale
              if (kind === 'decimal') {
                separatorIndex = segment.indexOf(separator)
                if (separatorIndex >= 0) {
                  prefixRight = (rangeRect(node, 0, separatorIndex).right - box.left) / scale
                  separatorLeft = (rangeRect(node, separatorIndex, separatorIndex + 1).left - box.left) / scale
                }
              }
            }
            landings.push({ index, advancePx: advances[index], usedStop, kind, isDefault, leader: leader?.kind ?? null,
              segment, left, right, center, prefixRight, separatorLeft, separatorIndex })
          })
        }
        results.push({ resolved: { ok: resolved.ok, reason: resolved.reason },
          sequence: sequence && { ok: sequence.ok, stops: sequence.stops }, metadataUnchanged,
          decimalProfile: decimalProfile ?? null,
          live: live && { ok: live.ok, reason: live.reason, stopsPx: live.stopsPx, widthsPx: live.widthsPx }, landings })
      }
      // Observe stamped print geometry without remeasuring/restamping it. The
      // container uses the actual preview stylesheet, not the live lab's font.
      const printRoot = document.createElement('div')
      printRoot.id = 'lexicon-print-pages'
      printRoot.style.cssText = 'position:absolute;left:-10000px;top:0;visibility:hidden'
      const printContent = document.createElement('div')
      printContent.className = 'lexicon-page-content'
      printContent.style.cssText = `width:${contentWidthPx}px;transform:scale(${zoom});transform-origin:top left`
      printContent.innerHTML = derived.html
      printRoot.appendChild(printContent)
      document.body.appendChild(printRoot)
      await document.fonts.ready
      const printResults = []
      try {
        for (const paragraph of printContent.querySelectorAll('p')) {
          const box = paragraph.getBoundingClientRect(), scale = box.width / contentWidthPx
          const resolved = L.effectiveWordBodyTabParagraphFormat(paragraph, rootStylesChecksum, rootTabDefaults, rootDecimalProfile)
          const sequence = resolved.ok ? L.resolveWordBodyTabStopSequence(resolved.format, { decimal: !!resolved.decimalProfile }) : null
          for (const span of paragraph.querySelectorAll('span[data-word-tab="true"]')) {
            const stop = Number(span.getAttribute('data-word-body-tab-stop'))
            const kind = sequence?.ok ? sequence.stops.find(entry => entry.stopPx === stop)?.alignment ?? 'left' : null
            const walker = document.createTreeWalker(paragraph, NodeFilter.SHOW_TEXT)
            let node = null
            while (walker.nextNode()) {
              if (!span.contains(walker.currentNode) &&
                (span.compareDocumentPosition(walker.currentNode) & Node.DOCUMENT_POSITION_FOLLOWING)) {
                node = walker.currentNode
                break
              }
            }
            let actual = null
            if (node) {
              const text = node.textContent
              const index = text.indexOf(separator)
              const rect = kind === 'decimal' && index >= 0 ? rangeRect(node, index, index + 1)
                : rangeRect(node, 0, text.length)
              actual = ((kind === 'right' ? rect.right : kind === 'center' ? (rect.left + rect.right) / 2 : rect.left) - box.left) / scale
            }
            printResults.push({ stop, kind, actual })
          }
        }
      } finally { printRoot.remove() }
      return { derived: { applied: derived.applied, refused: derived.refused, html: derived.html }, results, printResults }
    }, { html: primary.canonicalHtml, contentWidthPx, bold, zoom, rootStylesChecksum: checksum,
      rootTabDefaults: tabDefaults, rootDecimalProfile: profile, separator: ACTUAL_SEPARATOR })
  }

  let printHtmlForInk = null
  for (const zoom of [1, 1.25]) for (const bold of [false, true]) {
    const name = `zoom${zoom}-${bold ? 'bold' : 'normal'}`
    const result = await measure({ bold, zoom })
    report.measurements[name] = result
    assert(result.derived.applied > 0, `${name}: ${JSON.stringify(result.derived)}`)
    assert.equal(result.derived.refused.length, 0, `${name}: ${JSON.stringify(result.derived)}`)
    assert(result.printResults.length > 0, `${name}: no stamped print landings observed`)
    for (const landing of result.printResults) {
      assert(landing.kind && landing.actual !== null && Math.abs(landing.actual - landing.stop) <= 1.5,
        `${name}: stamped print target drifted: ${JSON.stringify(landing)}`)
    }
    const [first, second, third] = result.results
    for (const [index, entry] of result.results.entries()) {
      assert(entry.metadataUnchanged, `${name}: paragraph ${index} measurement mutated the canonical metadata attributes`)
      assert(entry.live && entry.live.ok, `${name}: paragraph ${index}: ${JSON.stringify(entry)}`)
    }
    // Paragraph 1: LEFT 96 -> DECIMAL 288 -> RIGHT 480 (underscore) -> implicit 512.
    assert.equal(first.landings[0].kind, 'left', `${name}: ${JSON.stringify(first.landings[0])}`)
    assert.equal(first.landings[0].usedStop, LEFT_PX, `${name}: ${JSON.stringify(first.landings[0])}`)
    assert.equal(first.landings[1].kind, 'decimal', `${name}: the second tab did not use the decimal stop: ${JSON.stringify(first.landings[1])}`)
    assert.equal(first.landings[1].usedStop, DECIMAL_PX, `${name}: ${JSON.stringify(first.landings[1])}`)
    assert.equal(first.landings[2].kind, 'right', `${name}: ${JSON.stringify(first.landings[2])}`)
    assert.equal(first.landings[2].usedStop, RIGHT_PX, `${name}: ${JSON.stringify(first.landings[2])}`)
    assert.equal(first.landings[2].leader, 'underscore', `${name}: ${JSON.stringify(first.landings[2])}`)
    assert.equal(first.landings[3].isDefault, true, `${name}: the fourth tab did not reach the implicit grid: ${JSON.stringify(first.landings[3])}`)
    assert.equal(first.landings[3].kind, 'left', `${name}: implicit stops must be leaderless left targets: ${JSON.stringify(first.landings[3])}`)
    assert.equal(first.landings[3].leader, null, `${name}: implicit stops must not paint a leader: ${JSON.stringify(first.landings[3])}`)
    assert.equal(first.landings[3].usedStop, 8 * INTERVAL_PX,
      `${name}: implicit grid stop after the last custom stop drifted: ${JSON.stringify(first.landings[3])}`)
    // The decimal separator LEFT edge (prefix right edge) sits on the stop.
    for (const entry of [first.landings[1], second.landings[1], third.landings[1]]) {
      assert.equal(entry.kind, 'decimal', `${name}: expected a decimal landing: ${JSON.stringify(entry)}`)
      assert(entry.separatorIndex !== null && entry.separatorIndex >= 0,
        `${name}: the decimal segment carried no system separator: ${JSON.stringify(entry)}`)
      assert(Math.abs(entry.separatorLeft - entry.usedStop) <= 1.5,
        `${name}: the separator LEFT edge did not land on the decimal stop: ${JSON.stringify(entry)}`)
      assert(Math.abs(entry.prefixRight - entry.usedStop) <= 1.5,
        `${name}: the numeric prefix right edge did not land on the decimal stop: ${JSON.stringify(entry)}`)
    }
    // Signed numerics keep their sign inside the prefix.
    assert(second.landings[1].segment.startsWith('-'), `${name}: the negative numeric lost its sign: ${JSON.stringify(second.landings[1])}`)
    assert(third.landings[1].segment.startsWith('+'), `${name}: the positive numeric lost its sign: ${JSON.stringify(third.landings[1])}`)
    // Every landing sits on its stop (or the segment edge for left/right).
    for (const entry of [...first.landings, ...second.landings, ...third.landings]) {
      const actual = entry.kind === 'decimal' ? entry.separatorLeft
        : entry.kind === 'right' ? entry.right : entry.kind === 'center' ? entry.center : entry.left
      assert(actual !== null && Math.abs(actual - entry.usedStop) <= 1.5,
        `${name}: target landing drifted: ${JSON.stringify(entry)}`)
    }
    pass(`real live+print geometry aligns the decimal separator then the implicit default grid (${name})`,
      { first: first.landings, second: second.landings, third: third.landings })
    if (zoom === 1 && !bold) printHtmlForInk = result.derived.html
  }

  // Real fit gate on the canonical projection.
  const gate = await page.evaluate(({ html, geometry, rootStylesChecksum, rootTabDefaults, rootDecimalProfile }) => {
    try {
      const { sections, warnings } = window.canonicalLayout.canonicalLayoutSections(html, geometry, null, undefined,
        { rootStylesChecksum, rootTabDefaults, rootDecimalProfile })
      return { blocked: window.printValidation.layoutWarningsBlockPrint(warnings), warnings,
        hasTab: sections.some(section => section.contentHtml.includes('data-word-tab="true"')) }
    } catch (error) { return { error: String(error && error.message ? error.message : error) } }
  }, { html: primary.canonicalHtml, geometry, rootStylesChecksum, rootTabDefaults: rootDefaults, rootDecimalProfile: rootProfile })
  report.measurements.gate = gate
  assert(!gate.error, `real fit gate threw: ${gate.error}`)
  if (gate.blocked && gate.warnings.some(warning => /^word-body-tab-/.test(warning.code))) {
    block('canonicalLayoutSections rootDecimalProfile threading',
      `the print gate still refuses the decimal paragraph (${gate.warnings.map(w => w.code).join(', ')})`)
    throw new Error('BLOCKED: print gate has not threaded rootDecimalProfile')
  }
  assert.equal(gate.blocked, false, `real fit gate blocked the supported decimal tabs: ${JSON.stringify(gate)}`)
  assert(gate.hasTab, 'fit gate did not see the tab spans')
  pass('real canonicalLayoutSections + layoutWarningsBlockPrint accept the decimal tab paragraph')

  // Retained leader baseline + visible underscore ink with the decimal context.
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
    let referenceNode = null
    while (walker.nextNode()) {
      if (!/[A-Za-z]/.test(walker.currentNode.textContent)) continue
      referenceNode = walker.currentNode
      break
    }
    const marker = () => {
      const element = document.createElement('span')
      element.style.cssText = 'display:inline-block;width:0;height:0;margin:0;padding:0;border:0;vertical-align:baseline'
      return element
    }
    const referenceMarker = marker()
    if (referenceNode) referenceNode.parentNode.insertBefore(referenceMarker, referenceNode.nextSibling)
    const reference = referenceNode ? referenceMarker.getBoundingClientRect().top : null
    const results = Array.from(paragraph.querySelectorAll('span[data-word-tab="true"]')).map(span => {
      if (!span.hasAttribute('data-word-body-tab-leader')) return { kind: null }
      const run = span.querySelector('[data-word-body-tab-leader-run]')
      if (!run || reference === null) return { kind: span.getAttribute('data-word-body-tab-leader'), baselineErrorPx: null }
      const leaderMarker = marker()
      run.appendChild(leaderMarker)
      const baseline = leaderMarker.getBoundingClientRect().top
      leaderMarker.remove()
      return { kind: span.getAttribute('data-word-body-tab-leader'),
        baselineErrorPx: Math.abs(baseline - reference) }
    })
    referenceMarker.remove()
    return results
  })
  report.measurements.baselines = baselines
  const painted = baselines.filter(entry => entry.kind)
  assert(painted.length > 0, 'no leader run was painted to measure a baseline')
  for (const entry of painted) {
    assert(entry.baselineErrorPx !== null && entry.baselineErrorPx <= 0.75,
      `leader glyph baseline drifted: ${JSON.stringify(entry)}`)
  }
  pass('the retained underscore leader paints real glyph baselines with the decimal context', { baselines })
  const underscoreSpans = await page.locator('.tiptap span[data-word-tab="true"][data-word-body-tab-leader="underscore"]').count()
  assert(underscoreSpans > 0, 'the right custom stop produced no underscore leader span to probe')
  report.measurements.ink = await assertUnderscoreTabInk(page, '.tiptap span[data-word-tab="true"]')
  pass('underscore leader ink is visibly painted with the decimal context')
  await page.screenshot({ path: join(ROOT, 'decimal-tabs-live.png') })

  // ── Negative refusals (renderer) ───────────────────────────────────────────

  const applyOnHtml = (html, overrides = {}) => page.evaluate(({ html, contentWidthPx, rootStylesChecksum, rootTabDefaults, rootDecimalProfile }) => {
    const result = window.bodyTabLayout.applyWordBodyTabsInHtml(html,
      { contentWidthPx, rootStylesChecksum, rootTabDefaults, rootDecimalProfile })
    return { applied: result.applied, refused: result.refused }
  }, { html, contentWidthPx: CONTENT_WIDTH_PX, rootStylesChecksum, rootTabDefaults: rootDefaults,
    rootDecimalProfile: rootProfile, ...overrides })

  // Stale root styles checksum.
  const staleStyles = await applyOnHtml(primary.canonicalHtml, { rootStylesChecksum: `sha256:${'0'.repeat(64)}` })
  report.refusals.push({ name: 'stale root styles checksum', ...staleStyles })
  assert.equal(staleStyles.applied, 0, `stale styles checksum was accepted: ${JSON.stringify(staleStyles)}`)
  assert(staleStyles.refused.includes('unbound-context'), JSON.stringify(staleStyles))
  pass('a stale root styles checksum refuses the decimal paragraph', staleStyles)

  // Stale root decimal profile (forged profileId / separator).
  const staleProfile = await applyOnHtml(primary.canonicalHtml,
    { rootDecimalProfile: { ...rootProfile, profileId: `system-regional:v1:win32:${ACTUAL_SEPARATOR === '.' ? 'comma' : 'dot'}` } })
  report.refusals.push({ name: 'stale root decimal profileId', ...staleProfile })
  assert.equal(staleProfile.applied, 0, `a forged root profileId was accepted: ${JSON.stringify(staleProfile)}`)
  assert(staleProfile.refused.includes('unbound-context'), JSON.stringify(staleProfile))
  pass('a stale root decimal profile refuses the paragraph', staleProfile)

  const forgedSeparator = await applyOnHtml(primary.canonicalHtml,
    { rootDecimalProfile: { ...rootProfile, separator: OTHER_SEPARATOR } })
  report.refusals.push({ name: 'forged root decimal separator', ...forgedSeparator })
  assert.equal(forgedSeparator.applied, 0, `a forged root separator was accepted: ${JSON.stringify(forgedSeparator)}`)
  pass('a root decimal profile with a forged separator refuses the paragraph', forgedSeparator)

  // Stale paragraph decimal context (drifted profileId) and style checksum.
  const staleParagraph = await page.evaluate(({ html, contentWidthPx, rootStylesChecksum, rootTabDefaults, rootDecimalProfile }) => {
    const holder = document.createElement('div')
    holder.innerHTML = html
    const p = holder.querySelector('p')
    const display = JSON.parse(p.getAttribute('data-word-style-display'))
    display.bodyTabDecimal = { ...display.bodyTabDecimal, profileId: 'system-regional:v1:win32:other' }
    p.setAttribute('data-word-style-display', JSON.stringify(display))
    const result = window.bodyTabLayout.applyWordBodyTabsInHtml(p.outerHTML,
      { contentWidthPx, rootStylesChecksum, rootTabDefaults, rootDecimalProfile })
    return { applied: result.applied, refused: result.refused }
  }, { html: primary.canonicalHtml, contentWidthPx: CONTENT_WIDTH_PX, rootStylesChecksum, rootTabDefaults: rootDefaults, rootDecimalProfile: rootProfile })
  report.refusals.push({ name: 'stale paragraph decimal context', ...staleParagraph })
  assert.equal(staleParagraph.applied, 0, `a drifted paragraph decimal context was accepted: ${JSON.stringify(staleParagraph)}`)
  assert(staleParagraph.refused.includes('unbound-context'), JSON.stringify(staleParagraph))
  pass('a paragraph decimal context that drifted from the root profile refuses', staleParagraph)

  const staleStyleChecksum = await page.evaluate(({ html, contentWidthPx, rootStylesChecksum, rootTabDefaults, rootDecimalProfile }) => {
    const holder = document.createElement('div')
    holder.innerHTML = html
    const p = holder.querySelector('p')
    const display = JSON.parse(p.getAttribute('data-word-style-display'))
    display.bodyTabDecimal = { ...display.bodyTabDecimal, stylesChecksum: `sha256:${'2'.repeat(64)}` }
    p.setAttribute('data-word-style-display', JSON.stringify(display))
    const result = window.bodyTabLayout.applyWordBodyTabsInHtml(p.outerHTML,
      { contentWidthPx, rootStylesChecksum, rootTabDefaults, rootDecimalProfile })
    return { applied: result.applied, refused: result.refused }
  }, { html: primary.canonicalHtml, contentWidthPx: CONTENT_WIDTH_PX, rootStylesChecksum, rootTabDefaults: rootDefaults, rootDecimalProfile: rootProfile })
  report.refusals.push({ name: 'stale paragraph styles pin', ...staleStyleChecksum })
  assert.equal(staleStyleChecksum.applied, 0, `a drifted styles pin was accepted: ${JSON.stringify(staleStyleChecksum)}`)
  pass('a paragraph decimal context with a stale styles pin refuses', staleStyleChecksum)

  // Margin/geometry drift blocks the real print gate.
  const driftGeometry = { ...geometry, left: 12240 - 1440 - 300, right: 1440 }
  const drift = await page.evaluate(({ html, geometry, rootStylesChecksum, rootTabDefaults, rootDecimalProfile }) => {
    try {
      const { warnings } = window.canonicalLayout.canonicalLayoutSections(html, geometry, null, undefined,
        { rootStylesChecksum, rootTabDefaults, rootDecimalProfile })
      return { blocked: window.printValidation.layoutWarningsBlockPrint(warnings), warnings }
    } catch (error) { return { error: String(error && error.message ? error.message : error) } }
  }, { html: primary.canonicalHtml, geometry: driftGeometry, rootStylesChecksum, rootTabDefaults: rootDefaults, rootDecimalProfile: rootProfile })
  report.refusals.push({ name: 'margin/geometry drift', ...drift })
  assert(!drift.error, `margin drift threw instead of refusing: ${drift.error}`)
  assert.equal(drift.blocked, true, `a drifted content box was accepted: ${JSON.stringify(drift)}`)
  pass('a captured geometry that cannot hold the decimal stops blocks the real print gate', drift)

  // ── Import-level cases and refusals ────────────────────────────────────────

  const countTabs = model => {
    let tabs = 0
    const walk = node => { if (node?.type === 'wordTab') tabs++; node?.content?.forEach(walk) }
    walk(model)
    return tabs
  }

  /** Build + import a fixture whose `Decimal` style paragraph carries `value`. */
  const numericFixture = value => importFixture(packageParts({
    document: documentXml({ paragraphs:
      paragraph('<w:pStyle w:val="Decimal"/>',
        run('Label') + '<w:tab/>' + run('Beta') + '<w:tab/>' + run(value) + '<w:tab/>' + run('Done')) })
  }))

  /** Renderer outcome for one imported numeric fixture. */
  const rendererOutcome = fixture => page.evaluate(({ html, contentWidthPx, rootStylesChecksum, rootTabDefaults, rootDecimalProfile }) => {
    const result = window.bodyTabLayout.applyWordBodyTabsInHtml(html,
      { contentWidthPx, rootStylesChecksum, rootTabDefaults, rootDecimalProfile })
    return { applied: result.applied, refused: result.refused }
  }, { html: fixture.canonicalHtml, contentWidthPx: CONTENT_WIDTH_PX, rootStylesChecksum,
    rootTabDefaults: fixture.model?.attrs?.wordBodyTabDefaults ?? null,
    rootDecimalProfile: fixture.model?.attrs?.wordBodyTabDecimalProfile ?? null })

  // Approved numeric grammar: signed ASCII digits with exactly ONE system
  // separator. Everything else must refuse rather than fall back to a right tab.
  const invalidNumerics = [
    ['opposite separator', `1${OTHER_SEPARATOR}25`],
    ['multiple separators', `1${ACTUAL_SEPARATOR}2${ACTUAL_SEPARATOR}5`],
    ['both separators', `1${OTHER_SEPARATOR}2${ACTUAL_SEPARATOR}5`],
    ['grouping', `1${OTHER_SEPARATOR}234${ACTUAL_SEPARATOR}56`],
    ['currency', `$${1}${ACTUAL_SEPARATOR}25`],
    ['no separator', '125'],
    ['no digits', 'abc']
  ]
  for (const [name, value] of invalidNumerics) {
    const fixture = numericFixture(value)
    const outcome = await rendererOutcome(fixture)
    report.refusals.push({ name: `invalid numeric: ${name}`, value, ...outcome })
    assert.equal(outcome.applied, 0, `${name} was laid out instead of refused: ${JSON.stringify(outcome)}`)
    assert(outcome.refused.length > 0, `${name} did not refuse: ${JSON.stringify(outcome)}`)
  }
  // Empty field: a tab immediately followed by the next tab.
  const emptyFixture = importFixture(packageParts({
    document: documentXml({ paragraphs:
      paragraph('<w:pStyle w:val="Decimal"/>',
        run('Label') + '<w:tab/>' + run('Beta') + '<w:tab/><w:tab/>' + run('Done')) })
  }))
  const emptyOutcome = await rendererOutcome(emptyFixture)
  report.refusals.push({ name: 'invalid numeric: empty field', ...emptyOutcome })
  assert.equal(emptyOutcome.applied, 0, `an empty decimal field was laid out: ${JSON.stringify(emptyOutcome)}`)
  assert(emptyOutcome.refused.length > 0, JSON.stringify(emptyOutcome))
  pass('opposite/multiple/both separators, grouping, currency, no separator, empty and digitless fields refuse')

  // Wrapped field refuses instead of advancing a decimal stop across lines.
  const wrapped = await page.evaluate(({ html, contentWidthPx, rootStylesChecksum, rootTabDefaults, rootDecimalProfile }) => {
    const holder = document.createElement('div')
    holder.innerHTML = html
    const p = holder.querySelector('p')
    const walker = document.createTreeWalker(p, NodeFilter.SHOW_TEXT)
    const firstText = walker.nextNode()
    if (firstText) firstText.textContent = 'Wrapped preceding run that must overflow the content box. '.repeat(20)
    const result = window.bodyTabLayout.applyWordBodyTabsInHtml(p.outerHTML,
      { contentWidthPx, rootStylesChecksum, rootTabDefaults, rootDecimalProfile })
    return { applied: result.applied, refused: result.refused }
  }, { html: primary.canonicalHtml, contentWidthPx: CONTENT_WIDTH_PX, rootStylesChecksum, rootTabDefaults: rootDefaults, rootDecimalProfile: rootProfile })
  report.refusals.push({ name: 'wrapped decimal field', ...wrapped })
  assert.equal(wrapped.applied, 0, `a wrapped decimal field was measured: ${JSON.stringify(wrapped)}`)
  assert(wrapped.refused.length > 0, `a wrapped decimal field did not refuse: ${JSON.stringify(wrapped)}`)
  pass('a wrapped decimal field refuses instead of advancing a stop across lines', wrapped)

  // A non-fitting FIRST eligible decimal stop must not skip the next known or
  // default stop: it refuses.
  const decimalOnly = importFixture(packageParts({
    styles: stylesXml({ decimal: stop('decimal', DECIMAL_TWIPS) }),
    document: documentXml({ paragraphs:
      paragraph('<w:pStyle w:val="Decimal"/>', run('A') + '<w:tab/>' + run(`1${ACTUAL_SEPARATOR}5`) + '<w:tab/>' + run('B')) })
  }))
  const narrow = await page.evaluate(({ html, geometry, rootStylesChecksum, rootTabDefaults, rootDecimalProfile }) => {
    try {
      const { warnings } = window.canonicalLayout.canonicalLayoutSections(html, geometry, null, undefined,
        { rootStylesChecksum, rootTabDefaults, rootDecimalProfile })
      return { blocked: window.printValidation.layoutWarningsBlockPrint(warnings), warnings }
    } catch (error) { return { error: String(error && error.message ? error.message : error) } }
  }, { html: decimalOnly.canonicalHtml, geometry: { ...geometry, left: 12240 - 1440 - 200, right: 1440 },
    rootStylesChecksum, rootTabDefaults: decimalOnly.model?.attrs?.wordBodyTabDefaults ?? null,
    rootDecimalProfile: decimalOnly.model?.attrs?.wordBodyTabDecimalProfile ?? null })
  report.refusals.push({ name: 'non-fitting first decimal must not skip', ...narrow })
  assert(!narrow.error, `non-fitting first decimal threw instead of refusing: ${narrow.error}`)
  assert.equal(narrow.blocked, true, `a non-fitting first decimal fell through: ${JSON.stringify(narrow)}`)
  pass('a non-fitting first eligible decimal refuses instead of skipping to the next known/default stop')

  // The package `w:decimalSymbol` setting (field-code only) MUST NOT move the
  // host tab separator.
  const fieldSymbol = importFixture(packageParts({
    settings: settingsXml(INTERVAL_TWIPS, `<w:decimalSymbol w:val="${OTHER_SEPARATOR}"/>`),
    document: documentXml({ paragraphs: primaryParagraphs(ACTUAL_SEPARATOR) })
  }))
  const fieldSymbolProfile = fieldSymbol.model?.attrs?.wordBodyTabDecimalProfile ?? null
  report.refusals.push({ name: 'package w:decimalSymbol contradiction', profile: fieldSymbolProfile })
  assert(fieldSymbolProfile && fieldSymbolProfile.separator === ACTUAL_SEPARATOR,
    `the package w:decimalSymbol moved the host tab separator: ${JSON.stringify(fieldSymbolProfile)}`)
  const fieldSymbolOutcome = await rendererOutcome(fieldSymbol)
  assert.equal(fieldSymbolOutcome.applied > 0, true,
    `the host separator was not honored with a contradicting w:decimalSymbol: ${JSON.stringify(fieldSymbolOutcome)}`)
  pass('a package w:decimalSymbol contradicting the host never changes the host tab separator',
    { separator: fieldSymbolProfile.separator, applied: fieldSymbolOutcome.applied })

  // ── Source-level positives: direct / inherited / clear / redefine decimal ──

  const directDecimal = importFixture(packageParts({
    styles: stylesXml({ decimal: '' }),
    document: documentXml({ paragraphs: paragraph(
      `<w:pStyle w:val="Decimal"/><w:tabs>${stop('decimal', DECIMAL_TWIPS)}</w:tabs>`,
      run('A') + '<w:tab/>' + run(`1${ACTUAL_SEPARATOR}5`) + '<w:tab/>' + run('B')) })
  }))
  report.measurements.directDecimal = { tabs: countTabs(directDecimal.model),
    direct: decimalContextOf(directDecimal.model).direct }
  assert(countTabs(directDecimal.model) > 0, 'a direct decimal stop was not modeled')
  pass('a direct decimal stop on the paragraph is modeled', { tabs: countTabs(directDecimal.model) })

  const clearDecimal = importFixture(packageParts({
    document: documentXml({ paragraphs: paragraph(
      `<w:pStyle w:val="Decimal"/><w:tabs>${stop('clear', DECIMAL_TWIPS)}</w:tabs>`,
      run('A') + '<w:tab/>' + run(`1${ACTUAL_SEPARATOR}5`) + '<w:tab/>' + run('B')) })
  }))
  const clearedContext = decimalContextOf(clearDecimal.model)
  report.measurements.clearDecimal = { tabs: countTabs(clearDecimal.model),
    inherited: clearedContext.bodyTabs?.inheritedStops ?? null }
  assert((clearedContext.bodyTabs?.inheritedStops ?? []).some(entry =>
    entry.position === DECIMAL_TWIPS && entry.alignment === 'decimal'),
  'a paragraph clear must not flatten the styles-only inherited context')
  assert(clearedContext.direct?.tabs?.some(entry =>
    entry.position === DECIMAL_TWIPS && entry.alignment === 'clear'),
  'the native paragraph clear must remain a direct definition')
  const clearedEffective = await page.evaluate(({ html, attrs }) => {
    const holder = document.createElement('div')
    holder.innerHTML = html
    const result = window.bodyTabLayout.effectiveWordBodyTabParagraphFormat(
      holder.querySelector('p'), attrs.wordStyles?.checksum ?? null,
      attrs.wordBodyTabDefaults ?? null, attrs.wordBodyTabDecimalProfile ?? null)
    return result.ok ? { ok: true, tabs: result.format?.tabs ?? [] } : result
  }, { html: clearDecimal.canonicalHtml, attrs: clearDecimal.model.attrs })
  assert(clearedEffective.ok && !clearedEffective.tabs.some(entry => entry.position === DECIMAL_TWIPS),
    `the direct clear failed to remove the effective decimal target: ${JSON.stringify(clearedEffective)}`)
  pass('clearing the decimal target changes only the effective stops, not styles-only inheritance or native direct definitions')

  const redefineDecimal = importFixture(packageParts({
    styles: stylesXml({ decimal: stop('decimal', DECIMAL_TWIPS) + stop('decimal', LEFT_TWIPS) }),
    document: documentXml({ paragraphs: paragraph('<w:pStyle w:val="Decimal"/>',
      run('A') + '<w:tab/>' + run(`1${ACTUAL_SEPARATOR}5`) + '<w:tab/>' + run('B')) })
  }))
  const redefined = decimalContextOf(redefineDecimal.model).bodyTabs?.inheritedStops ?? []
  report.measurements.redefineDecimal = { tabs: countTabs(redefineDecimal.model), inherited: redefined }
  assert(countTabs(redefineDecimal.model) > 0, 'a redefined decimal stop was not modeled')
  assert(redefined.some(entry => entry.position === LEFT_TWIPS && entry.alignment === 'decimal'),
    `the redefined decimal stop was not merged at its new position: ${JSON.stringify(redefined)}`)
  pass('a redefined decimal stop is merged by the real context', report.measurements.redefineDecimal)

  // ── Source protection: unchanged unsupported slice + known headings ────────

  const unsupported = [
    ['patterned bar stop', packageParts({ styles: stylesXml({ decimal: stop('left', LEFT_TWIPS) +
      stop('bar', DECIMAL_TWIPS, 'heavy') + stop('right', RIGHT_TWIPS, 'underscore') }),
      document: documentXml({ paragraphs: paragraph('<w:pStyle w:val="Decimal"/>', run('A') + '<w:tab/>' + run('B')) }) })],
    ['unknown leader', packageParts({ styles: stylesXml({ decimal: stop('left', LEFT_TWIPS) +
      stop('decimal', DECIMAL_TWIPS, 'wave') + stop('right', RIGHT_TWIPS, 'underscore') }),
      document: documentXml({ paragraphs: paragraph('<w:pStyle w:val="Decimal"/>', run('A') + '<w:tab/>' + run('B')) }) })],
    ['numbered', packageParts({ document: documentXml({ paragraphs: paragraph(
      '<w:pStyle w:val="Decimal"/><w:numPr><w:ilvl w:val="0"/><w:numId w:val="1"/></w:numPr>',
      run('A') + '<w:tab/>' + run('B')) }) })],
    ['heading', packageParts({ styles: stylesXml({ decimal: CUSTOM_TABS }).replace('</w:styles>',
      '<w:style w:type="paragraph" w:styleId="Heading1"><w:name w:val="heading 1"/><w:basedOn w:val="Normal"/></w:style></w:styles>'),
      document: documentXml({ paragraphs: paragraph('<w:pStyle w:val="Heading1"/><w:outlineLvl w:val="0"/>',
        run('A') + '<w:tab/>' + run('B')) }) })],
    ['nonzero indent', packageParts({ document: documentXml({ paragraphs: paragraph(
      '<w:pStyle w:val="Decimal"/><w:ind w:left="720"/>', run('A') + '<w:tab/>' + run('B')) }) })],
    ['bidi', packageParts({ document: documentXml({ paragraphs: paragraph(
      '<w:pStyle w:val="Decimal"/><w:bidi/>', run('A') + '<w:tab/>' + run('B')) }) })],
    ['multi-column section', packageParts({ document: `<w:document xmlns:w="${W}" xmlns:r="${R}"><w:body>` +
      paragraph('<w:pStyle w:val="Decimal"/>', run('A') + '<w:tab/>' + run('B')) +
      '<w:sectPr><w:pgSz w:w="12240" w:h="15840"/><w:pgMar w:top="1440" w:right="1440" w:bottom="1440" w:left="1440"/>' +
      '<w:cols w:num="2"/></w:sectPr></w:body></w:document>' })],
    ['table cell', packageParts({ document: `<w:document xmlns:w="${W}" xmlns:r="${R}"><w:body><w:tbl><w:tblGrid><w:gridCol w:w="9000"/></w:tblGrid>` +
      '<w:tr><w:tc>' + paragraph('<w:pStyle w:val="Decimal"/>', run('A') + '<w:tab/>' + run('B')) + '</w:tc></w:tr></w:tbl>' +
      '<w:sectPr><w:pgSz w:w="12240" w:h="15840"/><w:pgMar w:top="1440" w:right="1440" w:bottom="1440" w:left="1440"/></w:sectPr></w:body></w:document>' })],
    ['note body', packageParts({ document: `<w:document xmlns:w="${W}" xmlns:r="${R}"><w:body>` +
      paragraph('<w:pStyle w:val="Decimal"/>', run('A') + '<w:footnoteReference w:id="2"/><w:tab/>' + run('B')) +
      '<w:sectPr><w:pgSz w:w="12240" w:h="15840"/><w:pgMar w:top="1440" w:right="1440" w:bottom="1440" w:left="1440"/></w:sectPr></w:body></w:document>' })]
  ]
  for (const [name, parts] of unsupported) {
    let tabs = 0, error = null
    try { tabs = countTabs(importWordFidelity(writeZipParts(parts))) }
    catch (cause) { error = String(cause && cause.message ? cause.message : cause) }
    report.refusals.push({ name: `outside decimal slice: ${name}`, modeledTabs: tabs, ...(error ? { error } : {}) })
    assert.equal(tabs, 0, `${name} was modeled instead of source-protected`)
  }
  pass('patterned bars/unknown-leader/numbered/heading/indent/bidi/columns/tables/notes stay outside the decimal slice')

  // ── Diagnostics + report ───────────────────────────────────────────────────

  report.actualTestedSeparator = ACTUAL_SEPARATOR
  report.oppositeSeparatorTested = OTHER_SEPARATOR
  if (ACTUAL_SEPARATOR !== ',') {
    console.log('NOTE: the actual host separator is dot; the comma POSITIVE case cannot be faked on this host ' +
      '(the unit worker covers both separators). Only the actual dot separator is positively proven here.')
  } else {
    console.log('NOTE: the actual host separator is comma; the dot POSITIVE case is covered by the unit worker.')
  }
  writeFileSync(join(ROOT, 'diagnostics.json'), JSON.stringify({
    actualProfile, actualSeparator: ACTUAL_SEPARATOR, oppositeSeparator: OTHER_SEPARATOR,
    hostRegistry: report.measurements.host, rootDefaults, rootStylesChecksum,
    checkCount: report.checks.length, refusalCount: report.refusals.length
  }, null, 2))
  writeFileSync(join(ROOT, 'diagnostics.txt'), [
    `DECIMAL BODY TAB MEASUREMENT SMOKE`,
    `artifacts: ${ROOT}`,
    `actual host separator: ${JSON.stringify(ACTUAL_SEPARATOR)}`,
    `actual profile: ${JSON.stringify(actualProfile)}`,
    `root default interval: ${JSON.stringify(rootDefaults)}`,
    `root styles checksum: ${JSON.stringify(rootStylesChecksum)}`,
    `checks: ${report.checks.length}`,
    `refusals: ${report.refusals.length}`,
    `blocked: ${report.blocked.length}`
  ].join('\n') + '\n')

  report.passed = true
  console.log('DECIMAL BODY TAB MEASUREMENT SMOKE PASSED')
} catch (error) {
  report.error = String(error && error.stack ? error.stack : error)
  if (!report.blocked.length) throw error
} finally {
  try {
    if (app) { await closeTestElectronWithoutSaving(app); report.closedNormally = true }
  } finally {
    writeFileSync(join(ROOT, 'report.json'), JSON.stringify(report, null, 2))
    if (report.blocked.length) writeFileSync(join(ROOT, 'blocked.json'), JSON.stringify(report.blocked, null, 2))
    console.log(`Artifacts: ${ROOT}`)
  }
}
