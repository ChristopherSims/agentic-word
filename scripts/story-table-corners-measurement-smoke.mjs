// Source-derived measurement proof for conditional table CORNER formatting
// (`nwCell`/`neCell`/`swCell`/`seCell`) in source-owned header/footer tables.
//
// Every layer is the real one:
//   * the DOCX is a real package assembled with the app's own `writeZipParts`;
//   * the canonical model comes from the real `importWordFidelity` importer;
//   * the preview HTML comes from the real main-process
//     `renderSourceOwnedStoryPreview` pipeline (no fabricated presentation
//     options are ever passed to the shared renderer);
//   * the DOM colors/geometry come from that exact HTML rendered in an
//     isolated Electron bootstrap, measured at zoom 1 and zoom 1.25;
//   * the fit gate is the real renderer `verifyWordStoryPreviewFit` module.
//
// This harness never launches the app, exports PDF, prints, builds the app,
// touches dependencies, switches native ABI, writes git state, or edits
// runtime/test/doc files. It only reads repo sources and writes into its own
// unique `mkdtemp` directory.
//
// Run: node scripts/story-table-corners-measurement-smoke.mjs
//
// Coverage:
//   * 3x3 all-edge tables (all four corners) and 4x4 first-row/first-column
//     tables (only the north-west corner) across default/first/even
//     header AND footer variants;
//   * corner background/border/run/paragraph typography with explicit
//     edge/interior contrasts and precedence over bands/edges;
//   * real normal + zoom 1.25 DOM colors and geometry;
//   * canonical model and package bytes unchanged by resolution;
//   * hostile-source, no-look, degenerate-dimension and margin-fit refusals.
import assert from 'node:assert/strict'
import { mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { createHash } from 'node:crypto'
import { build } from 'esbuild'
import { _electron } from 'playwright-core'
import { closeTestElectronWithoutSaving } from './test-electron-close.mjs'

const W = 'http://schemas.openxmlformats.org/wordprocessingml/2006/main'
const R = 'http://schemas.openxmlformats.org/officeDocument/2006/relationships'
const PKG_RELS = 'http://schemas.openxmlformats.org/package/2006/relationships'
const CONTENT_TYPES = 'http://schemas.openxmlformats.org/package/2006/content-types'

const ROOT = mkdtempSync(join(tmpdir(), 'lexicon-story-corners-'))
const report = { usage: 'node scripts/story-table-corners-measurement-smoke.mjs', artifacts: ROOT, checks: [], refusals: [], measurements: {} }
const pass = (name, extra) => {
  report.checks.push({ name, ...(extra === undefined ? {} : { extra }) })
  console.log(`PASS: ${name}`)
}

// ── Source DOCX construction (real package writer) ───────────────────────────

const wBorder = (edge, val, sz, color) => `<w:${edge} w:val="${val}" w:sz="${sz}" w:color="${color}"/>`

/** One conditional region (`w:tblStylePr`) with bounded shading/borders/rPr/pPr. */
const region = (type, { rpr, ppr, shd, borders } = {}) =>
  `<w:tblStylePr w:type="${type}">` +
  (rpr ? `<w:rPr>${rpr}</w:rPr>` : '') +
  (ppr ? `<w:pPr>${ppr}</w:pPr>` : '') +
  (shd || borders ? `<w:tcPr>${shd ? `<w:shd w:val="clear" w:fill="${shd}"/>` : ''}` +
    (borders ? `<w:tcBorders>${borders.join('')}</w:tcBorders>` : '') + '</w:tcPr>' : '') +
  '</w:tblStylePr>'

/**
 * A table style with whole-table borders/shading, bands, all four edge
 * regions and all four corner regions. Corner fills/borders/typography are
 * deliberately distinct so a corner that fails to override the bands/edges is
 * visible as the wrong color, border, weight, style or alignment.
 */
const CORNERS_STYLE = '<w:style w:type="table" w:styleId="Corners">' +
  '<w:tblPr><w:tblBorders>' +
  wBorder('top', 'single', 8, '101010') + wBorder('bottom', 'single', 8, '101010') +
  wBorder('left', 'single', 8, '101010') + wBorder('right', 'single', 8, '101010') +
  wBorder('insideH', 'single', 4, '202020') + wBorder('insideV', 'single', 4, '202020') +
  '</w:tblBorders><w:shd w:val="clear" w:fill="F0F0F0"/></w:tblPr>' +
  region('band1Horz', { rpr: '<w:color w:val="AABBCC"/>', shd: 'AABBCC' }) +
  region('band2Horz', { shd: 'CCDDEE' }) +
  region('firstCol', { rpr: '<w:color w:val="00AA00"/>', shd: '00AA00' }) +
  region('lastCol', { shd: 'AA00AA' }) +
  region('firstRow', { rpr: '<w:color w:val="0000FF"/>', shd: 'FF0000' }) +
  region('lastRow', { shd: 'FFFF00' }) +
  region('nwCell', { rpr: '<w:b/><w:color w:val="800080"/>', ppr: '<w:jc w:val="right"/>', shd: '112233',
    borders: [wBorder('top', 'double', 12, '0F0F0F'), wBorder('left', 'dotted', 6, '0A0A0A')] }) +
  region('neCell', { rpr: '<w:i/><w:color w:val="008080"/>', ppr: '<w:jc w:val="center"/>', shd: '223344',
    borders: [wBorder('top', 'dashed', 12, '1F1F1F'), wBorder('right', 'dotted', 6, '1A1A1A')] }) +
  region('swCell', { rpr: '<w:u w:val="single"/><w:color w:val="804000"/>', ppr: '<w:jc w:val="right"/>', shd: '334455',
    borders: [wBorder('bottom', 'double', 12, '2F2F2F'), wBorder('left', 'dashed', 6, '2A2A2A')] }) +
  region('seCell', { rpr: '<w:b/><w:i/><w:color w:val="400080"/>', ppr: '<w:jc w:val="center"/>', shd: '445566',
    borders: [wBorder('bottom', 'dashed', 12, '3F3F3F'), wBorder('right', 'double', 6, '3A3A3A')] }) +
  '</w:style>'

/** A table style with a source-owned vertical margin that overflows a page. */
const OVERFLOW_STYLE = '<w:style w:type="table" w:styleId="Overflow"><w:tblPr><w:tblCellMar>' +
  '<w:top w:w="14400" w:type="dxa"/><w:bottom w:w="14400" w:type="dxa"/>' +
  '</w:tblCellMar></w:tblPr></w:style>'

const STYLES = `<w:styles xmlns:w="${W}"><w:docDefaults><w:rPrDefault><w:rPr>` +
  '<w:rFonts w:ascii="Calibri"/><w:sz w:val="22"/></w:rPr></w:rPrDefault></w:docDefaults>' +
  CORNERS_STYLE + '</w:styles>'

const LOOK_ALL = '<w:tblLook w:firstRow="1" w:lastRow="1" w:firstColumn="1" w:lastColumn="1" w:noHBand="0" w:noVBand="0"/>'
const LOOK_NW = '<w:tblLook w:firstRow="1" w:lastRow="0" w:firstColumn="1" w:lastColumn="0" w:noHBand="0" w:noVBand="1"/>'

/** One source story part: a short note paragraph followed by a rectangular table. */
const storyPart = (tag, label, rows, cols, styleId, look) => {
  const grid = '<w:tblGrid>' + '<w:gridCol/>'.repeat(cols) + '</w:tblGrid>'
  const body = Array.from({ length: rows }, (_row, r) => '<w:tr>' + Array.from({ length: cols }, (_col, c) =>
    `<w:tc><w:tcPr><w:tcW w:w="0" w:type="auto"/></w:tcPr><w:p><w:r><w:t>${label}${r}${c}</w:t></w:r></w:p></w:tc>`).join('') + '</w:tr>').join('')
  return `<${tag} xmlns:w="${W}"><w:p><w:r><w:t>${label}NOTE</w:t></w:r></w:p>` +
    `<w:tbl><w:tblPr><w:tblStyle w:val="${styleId}"/><w:tblW w:w="0" w:type="auto"/>${look}</w:tblPr>${grid}${body}</w:tbl></${tag}>`
}

const DOCUMENT_XML = `<w:document xmlns:w="${W}" xmlns:r="${R}"><w:body>` +
  '<w:p><w:r><w:t>BODYCORNERS</w:t></w:r></w:p>' +
  '<w:sectPr>' +
  '<w:headerReference w:type="default" r:id="hs1"/>' +
  '<w:headerReference w:type="first" r:id="hs2"/>' +
  '<w:headerReference w:type="even" r:id="hs3"/>' +
  '<w:footerReference w:type="default" r:id="fs1"/>' +
  '<w:footerReference w:type="first" r:id="fs2"/>' +
  '<w:footerReference w:type="even" r:id="fs3"/>' +
  '<w:pgSz w:w="12240" w:h="15840"/>' +
  '<w:pgMar w:top="2880" w:bottom="2880" w:left="1440" w:right="1440" w:header="720" w:footer="720"/>' +
  '</w:sectPr></w:body></w:document>'

const relationship = (id, type, target) => `<Relationship Id="${id}" Type="${R}/${type}" Target="${target}"/>`
const DOCUMENT_RELS = `<Relationships xmlns="${PKG_RELS}">` +
  relationship('styles', 'styles', 'styles.xml') +
  relationship('numbering', 'numbering', 'numbering.xml') +
  relationship('settings', 'settings', 'settings.xml') +
  relationship('hs1', 'header', 'header1.xml') + relationship('hs2', 'header', 'header2.xml') + relationship('hs3', 'header', 'header3.xml') +
  relationship('fs1', 'footer', 'footer1.xml') + relationship('fs2', 'footer', 'footer2.xml') + relationship('fs3', 'footer', 'footer3.xml') +
  '</Relationships>'

const STORY_PARTS = ['header1', 'header2', 'header3', 'footer1', 'footer2', 'footer3']
const CONTENT_TYPES_XML = `<Types xmlns="${CONTENT_TYPES}">` +
  '<Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>' +
  '<Default Extension="xml" ContentType="application/xml"/>' +
  '<Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/>' +
  '<Override PartName="/word/styles.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.styles+xml"/>' +
  '<Override PartName="/word/numbering.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.numbering+xml"/>' +
  '<Override PartName="/word/settings.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.settings+xml"/>' +
  STORY_PARTS.map(name => `<Override PartName="/word/${name}.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.${name.startsWith('header') ? 'header' : 'footer'}+xml"/>`).join('') +
  '</Types>'

/** Build the full source package (real writer happens in `docxOf`). */
const packageParts = ({ header1, header2, header3, footer1, footer2, footer3, styles = STYLES }) => [
  { name: '[Content_Types].xml', data: Buffer.from(CONTENT_TYPES_XML) },
  { name: '_rels/.rels', data: Buffer.from(`<Relationships xmlns="${PKG_RELS}">${relationship('main', 'officeDocument', 'word/document.xml')}</Relationships>`) },
  { name: 'word/document.xml', data: Buffer.from(DOCUMENT_XML) },
  { name: 'word/_rels/document.xml.rels', data: Buffer.from(DOCUMENT_RELS) },
  { name: 'word/styles.xml', data: Buffer.from(styles) },
  { name: 'word/numbering.xml', data: Buffer.from(`<w:numbering xmlns:w="${W}"/>`) },
  { name: 'word/settings.xml', data: Buffer.from(`<w:settings xmlns:w="${W}"><w:evenAndOddHeaders/></w:settings>`) },
  { name: 'word/header1.xml', data: Buffer.from(header1) },
  { name: 'word/header2.xml', data: Buffer.from(header2) },
  { name: 'word/header3.xml', data: Buffer.from(header3) },
  { name: 'word/footer1.xml', data: Buffer.from(footer1) },
  { name: 'word/footer2.xml', data: Buffer.from(footer2) },
  { name: 'word/footer3.xml', data: Buffer.from(footer3) }
]

// ── Bundle the real modules ──────────────────────────────────────────────────

const nodeDir = join(ROOT, 'node')
await build({
  entryPoints: [resolve('src/main/word-fidelity.ts'), resolve('src/main/ooxml/story-preview.ts'), resolve('src/main/ooxml-zip.ts')],
  outdir: nodeDir, outbase: resolve('src'), outExtension: { '.js': '.mjs' }, bundle: true, platform: 'node', format: 'esm',
  target: 'node20', logLevel: 'silent', external: ['electron', 'better-sqlite3'],
  banner: { js: "import { createRequire as __createRequire } from 'module'; const require = __createRequire(import.meta.url);" }
})
const { importWordFidelity } = await import(pathToFileURL(join(nodeDir, 'main', 'word-fidelity.mjs')).href)
const { renderSourceOwnedStoryPreview } = await import(pathToFileURL(join(nodeDir, 'main', 'ooxml', 'story-preview.mjs')).href)
const { readZipParts, writeZipParts } = await import(pathToFileURL(join(nodeDir, 'main', 'ooxml-zip.mjs')).href)

// ── Import + real preview resolution ─────────────────────────────────────────

const resolvePackage = parts => {
  const bytes = writeZipParts(parts)
  const model = importWordFidelity(bytes)
  const stories = model?.attrs?.wordStories
  assert(stories && Array.isArray(stories.stories), 'the real importer did not capture Word stories')
  const packageHash = createHash('sha256').update(bytes).digest('hex')
  return { parts, bytes, model, stories, packageHash }
}

/** Resolve the real main preview while proving the model and package stay intact. */
const renderPackage = fixture => {
  const modelBefore = JSON.stringify(fixture.model)
  const partsBefore = fixture.parts.map(part => Buffer.from(part.data))
  const result = renderSourceOwnedStoryPreview(readZipParts(fixture.bytes), fixture.stories, fixture.packageHash)
  assert.equal(JSON.stringify(fixture.model), modelBefore, 'resolution mutated the canonical model')
  fixture.parts.forEach((part, index) => assert.deepEqual(part.data, partsBefore[index], 'resolution mutated package bytes'))
  assert.equal(createHash('sha256').update(fixture.bytes).digest('hex'), fixture.packageHash, 'resolution mutated the package')
  return result
}

const expectRefusal = (name, fn, pattern) => {
  let error
  try { fn() } catch (thrown) { error = String(thrown && thrown.message ? thrown.message : thrown) }
  assert(error, `${name}: expected a refusal, got success`)
  assert.match(error, pattern, `${name}: ${error}`)
  report.refusals.push({ name, error })
  pass(name, { refused: error })
}

// ── The primary fixture: six source stories across all variants ──────────────

const baseParts = packageParts({
  header1: storyPart('w:hdr', 'H1', 3, 3, 'Corners', LOOK_ALL),
  header2: storyPart('w:hdr', 'H2', 4, 4, 'Corners', LOOK_NW),
  header3: storyPart('w:hdr', 'H3', 4, 4, 'Corners', LOOK_ALL),
  footer1: storyPart('w:ftr', 'F1', 3, 3, 'Corners', LOOK_ALL),
  footer2: storyPart('w:ftr', 'F2', 4, 4, 'Corners', LOOK_NW),
  footer3: storyPart('w:ftr', 'F3', 4, 4, 'Corners', LOOK_ALL)
})
const baseFixture = resolvePackage(baseParts)
writeFileSync(join(ROOT, 'corners-source.docx'), baseFixture.bytes)
writeFileSync(join(ROOT, 'captured-model.json'), JSON.stringify(baseFixture.model, null, 2))

const expectedOrder = [
  ['header', 'default'], ['header', 'first'], ['header', 'even'],
  ['footer', 'default'], ['footer', 'first'], ['footer', 'even']
]
assert.deepEqual(baseFixture.stories.stories.map(story => [story.kind, story.variant]), expectedOrder,
  'captured story order/variants differ from the source references')
assert(baseFixture.stories.stories.every(story => story.model), 'a captured story model was left opaque')
for (const [index, [rows, cols]] of [[3, 3], [4, 4], [4, 4], [3, 3], [4, 4], [4, 4]].entries()) {
  const table = baseFixture.stories.stories[index].model.content.find(block => block.type === 'wordStoryTable')
  assert(table, `story ${index} lost its table`)
  assert.equal(table.attrs.styleId, 'Corners', `story ${index} table style changed`)
  assert.equal(table.content.length, rows, `story ${index} table row count changed`)
  assert.equal(table.content[0].content.length, cols, `story ${index} table column count changed`)
}
pass('real importer captures all six default/first/even header+footer table stories with their source geometry', {
  variants: expectedOrder.map(([kind, variant]) => `${kind}/${variant}`)
})

const baseRender = renderPackage(baseFixture)
assert.equal(baseRender.html.length, 6, 'real preview did not render every captured story')
assert(baseRender.html.every(html => html.includes('data-style="Corners"')), 'preview dropped the source table style')
pass('real main preview resolves every story and leaves the canonical model and package bytes unchanged')

// ── Isolated Electron + real fit gate ────────────────────────────────────────

const fitBundle = await build({
  entryPoints: [resolve('src/renderer/utils/word-story-preview-fit.ts')],
  bundle: true, write: false, platform: 'browser', format: 'iife', globalName: 'storyFit', target: 'chrome120', logLevel: 'silent'
})
const fitScript = fitBundle.outputFiles[0].text

const bootstrap = join(ROOT, 'bootstrap.cjs')
writeFileSync(bootstrap, `
const {app,BrowserWindow}=require('electron')
app.setPath('userData',process.env.LEXICON_USER_DATA_DIR)
app.whenReady().then(()=>new BrowserWindow({width:1400,height:1000,show:true,
webPreferences:{nodeIntegration:false,contextIsolation:true,backgroundThrottling:false}})
.loadURL('data:text/html,<html><body></body></html>'))
app.on('window-all-closed',()=>app.quit())
`)

/** Real print-surface sheet geometry: header 48..192, body 192..864, footer 864..1008. */
const sheetHtml = (header, footer) => `<!doctype html><html><head><meta charset="utf-8"><style>
html,body{margin:0;padding:0}
.sheet{position:relative;overflow:hidden;width:816px;height:1056px;background:#fff}
.lexicon-page-content{position:absolute;overflow:hidden;left:96px;top:192px;width:624px;height:672px}
header,footer{position:absolute;left:96px;right:96px;font:9px Georgia,serif;color:#666}
header{top:48px}
footer{bottom:48px}
</style></head><body><section class="sheet">
<header>${header}</header>
<div class="lexicon-page-content"><p>BODY</p></div>
<footer>${footer}</footer>
</section></body></html>`

const proofDocument = [0, 1, 2].map(index =>
  sheetHtml(baseRender.html[index], baseRender.html[index + 3])).join('')

const sleep = ms => new Promise(resolve => setTimeout(resolve, ms))
const rgbOf = hex => `rgb(${parseInt(hex.slice(0, 2), 16)}, ${parseInt(hex.slice(2, 4), 16)}, ${parseInt(hex.slice(4, 6), 16)})`
const backgroundMatrix = table => table.cells.map(row => row.map(cell => cell.background))

// All four edges enabled: every physical corner takes its own format, so the
// north-east corner overrides both the first-row and last-column regions.
const FULL3 = [
  ['112233', 'FF0000', '223344'],
  ['00AA00', 'AABBCC', 'AA00AA'],
  ['334455', 'FFFF00', '445566']
]
// 4x4 with all four edges enabled: all four corners apply, bands fill the
// interior and the formatted first/last rows and columns stay distinct.
const FULL4 = [
  ['112233', 'FF0000', 'FF0000', '223344'],
  ['00AA00', 'AABBCC', 'AABBCC', 'AA00AA'],
  ['00AA00', 'CCDDEE', 'CCDDEE', 'AA00AA'],
  ['334455', 'FFFF00', 'FFFF00', '445566']
]
// 4x4 with only firstRow+firstColumn enabled: only the north-west corner may
// apply; the other three physical corners keep their edge/band formatting.
const PARTIAL4 = [
  ['112233', 'FF0000', 'FF0000', 'FF0000'],
  ['00AA00', 'AABBCC', 'AABBCC', 'AABBCC'],
  ['00AA00', 'CCDDEE', 'CCDDEE', 'CCDDEE'],
  ['00AA00', 'AABBCC', 'AABBCC', 'AABBCC']
]

/** Corner typography expected from the source `w:rPr`/`w:pPr` fragments. */
const CORNER_TYPE = {
  nw: { color: '800080', weight: '700', fontStyle: 'normal', align: 'right', decoration: 'none' },
  ne: { color: '008080', weight: '400', fontStyle: 'italic', align: 'center', decoration: 'none' },
  sw: { color: '804000', weight: '400', fontStyle: 'normal', align: 'right', decoration: 'underline' },
  se: { color: '400080', weight: '700', fontStyle: 'italic', align: 'center', decoration: 'none' }
}

const assertCornerTypography = (label, cell, corner) => {
  const expected = CORNER_TYPE[corner]
  assert.equal(cell.color, rgbOf(expected.color), `${label} ${corner} paragraph color: ${JSON.stringify(cell)}`)
  assert.equal(cell.spanColor, rgbOf(expected.color), `${label} ${corner} run color: ${JSON.stringify(cell)}`)
  assert.equal(cell.weight, expected.weight, `${label} ${corner} run weight: ${JSON.stringify(cell)}`)
  assert.equal(cell.fontStyle, expected.fontStyle, `${label} ${corner} run style: ${JSON.stringify(cell)}`)
  assert.equal(cell.align, expected.align, `${label} ${corner} paragraph alignment: ${JSON.stringify(cell)}`)
  assert.equal(cell.spanDecoration, expected.decoration, `${label} ${corner} run decoration: ${JSON.stringify(cell)}`)
}

// `widths` is dropped under page zoom: Chromium snaps border widths to whole
// device pixels, so the CSS width scales while the style/color stay exact.
const assertCornerBorders = (label, cell, corner, { widths = true } = {}) => {
  const [vertical, horizontal] = corner === 'nw' ? ['left', 'top'] : corner === 'ne' ? ['right', 'top'] : corner === 'sw' ? ['left', 'bottom'] : ['right', 'bottom']
  const expected = {
    nw: { top: ['double', '2px', '0F0F0F'], left: ['dotted', '1px', '0A0A0A'] },
    ne: { top: ['dashed', '2px', '1F1F1F'], right: ['dotted', '1px', '1A1A1A'] },
    sw: { bottom: ['double', '2px', '2F2F2F'], left: ['dashed', '1px', '2A2A2A'] },
    se: { bottom: ['dashed', '2px', '3F3F3F'], right: ['double', '1px', '3A3A3A'] }
  }[corner]
  for (const [edge, [style, width, color]] of Object.entries(expected)) {
    const measured = cell[`border${edge[0].toUpperCase()}${edge.slice(1)}`]
    assert.equal(measured[0], style, `${label} ${corner} border-${edge} style: ${JSON.stringify(measured)}`)
    if (widths) assert.equal(measured[1], width, `${label} ${corner} border-${edge} width: ${JSON.stringify(measured)}`)
    assert.equal(measured[2], rgbOf(color), `${label} ${corner} border-${edge} color: ${JSON.stringify(measured)}`)
  }
  assert(vertical && horizontal, 'corner edge selection')
}

let app
try {
  app = await _electron.launch({
    executablePath: resolve('node_modules/electron/dist', process.platform === 'win32' ? 'electron.exe' : 'electron'),
    args: [bootstrap],
    env: { ...process.env, LEXICON_USER_DATA_DIR: join(ROOT, 'profile') }
  })
  const page = await app.firstWindow()
  await page.addScriptTag({ content: fitScript })

  const measureAt = async zoom => {
    await app.evaluate(({ BrowserWindow }, factor) => BrowserWindow.getAllWindows()[0].webContents.setZoomFactor(factor), zoom)
    await sleep(200)
    const gate = await page.evaluate(async html => {
      try {
        await window.storyFit.verifyWordStoryPreviewFit(html, new AbortController().signal)
        return null
      } catch (error) { return String(error && error.message ? error.message : error) }
    }, proofDocument)
    const sheets = await page.evaluate(async html => {
      document.querySelector('#proof')?.remove()
      const frame = document.createElement('iframe')
      frame.id = 'proof'
      frame.style.cssText = 'width:1200px;height:1200px;border:0'
      await new Promise(done => { frame.onload = done; frame.srcdoc = html; document.body.append(frame) })
      await frame.contentDocument.fonts.ready
      const doc = frame.contentDocument
      const tableOf = table => {
        if (!table) return null
        const box = table.getBoundingClientRect()
        return {
          styleId: table.getAttribute('data-style'),
          width: box.width,
          height: box.height,
          cells: Array.from(table.rows, row => Array.from(row.cells, cell => {
            const css = getComputedStyle(cell)
            const paragraph = cell.querySelector('p')
            const paragraphCss = paragraph ? getComputedStyle(paragraph) : null
            const run = cell.querySelector('p span')
            const runCss = run ? getComputedStyle(run) : null
            const rect = cell.getBoundingClientRect()
            const border = edge => [css[`border${edge}Style`], css[`border${edge}Width`], css[`border${edge}Color`]]
            return {
              background: css.backgroundColor,
              borderTop: border('Top'), borderBottom: border('Bottom'), borderLeft: border('Left'), borderRight: border('Right'),
              color: paragraphCss && paragraphCss.color, weight: paragraphCss && paragraphCss.fontWeight,
              fontStyle: paragraphCss && paragraphCss.fontStyle, align: paragraphCss && paragraphCss.textAlign,
              spanColor: runCss && runCss.color, spanDecoration: runCss && runCss.textDecorationLine,
              rect: { left: rect.left - box.left, top: rect.top - box.top, width: rect.width, height: rect.height }
            }
          }))
        }
      }
      return Array.from(doc.querySelectorAll('.sheet'), sheet => ({
        header: tableOf(sheet.querySelector('header table')),
        footer: tableOf(sheet.querySelector('footer table'))
      }))
    }, proofDocument)
    return { zoom, gate, sheets }
  }

  const normal = await measureAt(1)
  const zoomed = await measureAt(1.25)
  assert.equal(normal.gate, null, `real fit gate refused the source corner tables: ${normal.gate}`)
  assert.equal(zoomed.gate, null, `real fit gate refused the source corner tables at zoom 1.25: ${zoomed.gate}`)
  pass('real verifyWordStoryPreviewFit accepts every corner table inside the captured page margins (zoom 1 and 1.25)')

  assert.equal(normal.sheets.length, 3, 'proof document did not contain three variant sheets')
  const [defaultSheet, firstSheet, evenSheet] = normal.sheets
  assert.equal(defaultSheet.header.styleId, 'Corners')
  assert.equal(defaultSheet.footer.styleId, 'Corners')

  // Variant 1: default header/footer, 3x3 all four edges -> every corner applies.
  assert.deepEqual(backgroundMatrix(defaultSheet.header), FULL3.map(row => row.map(rgbOf)), JSON.stringify(defaultSheet.header.cells))
  assert.deepEqual(backgroundMatrix(defaultSheet.footer), FULL3.map(row => row.map(rgbOf)), JSON.stringify(defaultSheet.footer.cells))
  pass('3x3 all-edge corner backgrounds override bands and edges in default header+footer DOM', {
    header: backgroundMatrix(defaultSheet.header)
  })

  // Variant 3: even header/footer, 4x4 all four edges -> all four corners apply.
  assert.deepEqual(backgroundMatrix(evenSheet.header), FULL4.map(row => row.map(rgbOf)), JSON.stringify(evenSheet.header.cells))
  assert.deepEqual(backgroundMatrix(evenSheet.footer), FULL4.map(row => row.map(rgbOf)), JSON.stringify(evenSheet.footer.cells))
  pass('4x4 all-edge corner backgrounds override bands and edges in even header+footer DOM', {
    header: backgroundMatrix(evenSheet.header)
  })

  // Variant 2: first header/footer, 4x4 with only firstRow+firstColumn -> nw only.
  assert.deepEqual(backgroundMatrix(firstSheet.header), PARTIAL4.map(row => row.map(rgbOf)), JSON.stringify(firstSheet.header.cells))
  assert.deepEqual(backgroundMatrix(firstSheet.footer), PARTIAL4.map(row => row.map(rgbOf)), JSON.stringify(firstSheet.footer.cells))
  pass('4x4 first-row/first-column look applies only the north-west corner (both corresponding flags required)', {
    header: backgroundMatrix(firstSheet.header)
  })

  // Corner borders (source `w:tcBorders`) with explicit edge/interior contrasts.
  const header3x3 = defaultSheet.header.cells
  assertCornerBorders('default header', header3x3[0][0], 'nw')
  assertCornerBorders('default header', header3x3[0][2], 'ne')
  assertCornerBorders('default header', header3x3[2][0], 'sw')
  assertCornerBorders('default header', header3x3[2][2], 'se')
  assertCornerBorders('default footer', defaultSheet.footer.cells[0][0], 'nw')
  // Edge cell keeps the table-level single border; the corner overrides it.
  assert.deepEqual([header3x3[0][1].borderTop[0], header3x3[0][1].borderTop[2]], ['solid', rgbOf('101010')], JSON.stringify(header3x3[0][1]))
  assert.deepEqual([header3x3[1][0].borderLeft[0], header3x3[1][0].borderLeft[2]], ['solid', rgbOf('101010')], JSON.stringify(header3x3[1][0]))
  // Interior cell keeps the table-level inside border.
  assert.deepEqual([header3x3[1][1].borderTop[0], header3x3[1][1].borderTop[2]], ['solid', rgbOf('202020')], JSON.stringify(header3x3[1][1]))
  pass('corner borders override the matching edge/interior borders from the table style')

  // Corner run/paragraph typography with contrasts against edge and interior.
  assertCornerTypography('default header', header3x3[0][0], 'nw')
  assertCornerTypography('default header', header3x3[0][2], 'ne')
  assertCornerTypography('default header', header3x3[2][0], 'sw')
  assertCornerTypography('default header', header3x3[2][2], 'se')
  assertCornerTypography('default footer', defaultSheet.footer.cells[2][2], 'se')
  assertCornerTypography('even header', evenSheet.header.cells[0][0], 'nw')
  assertCornerTypography('even header', evenSheet.header.cells[0][3], 'ne')
  assertCornerTypography('even header', evenSheet.header.cells[3][0], 'sw')
  assertCornerTypography('even header', evenSheet.header.cells[3][3], 'se')
  assertCornerTypography('even footer', evenSheet.footer.cells[0][3], 'ne')
  assertCornerTypography('even footer', evenSheet.footer.cells[3][0], 'sw')
  assertCornerBorders('even header', evenSheet.header.cells[3][3], 'se')
  assertCornerBorders('even footer', evenSheet.footer.cells[0][3], 'ne')
  assertCornerBorders('first header', firstSheet.header.cells[0][0], 'nw')
  // Edge/interior contrast: first row keeps the edge color, interior keeps the band color.
  assert.equal(header3x3[0][1].color, rgbOf('0000FF'), JSON.stringify(header3x3[0][1]))
  assert.equal(header3x3[0][1].weight, '400', JSON.stringify(header3x3[0][1]))
  assert.equal(header3x3[1][1].color, rgbOf('AABBCC'), JSON.stringify(header3x3[1][1]))
  assert.notEqual(header3x3[1][1].align, 'right')
  assert.notEqual(header3x3[1][1].align, 'center')
  pass('corner run/paragraph typography overrides the edge/band typography while edge and interior stay distinct')

  // The partial-look table proves the corner did NOT leak into the other cells.
  const partial = firstSheet.header.cells
  assertCornerTypography('first header', partial[0][0], 'nw')
  assert.equal(partial[0][3].color, rgbOf('0000FF'), JSON.stringify(partial[0][3]))
  assert.equal(partial[3][0].color, rgbOf('00AA00'), JSON.stringify(partial[3][0]))
  assert.equal(partial[3][3].color, rgbOf('AABBCC'), JSON.stringify(partial[3][3]))
  assert.equal(partial[0][3].background, rgbOf('FF0000'))
  assert.equal(partial[3][3].background, rgbOf('AABBCC'))
  pass('a corner never applies when either of its edge flags is disabled')

  // Real DOM geometry: corners occupy the physical table corners.
  const measureCornerGeometry = (label, table) => {
    const cells = table.cells
    const nw = cells[0][0].rect
    const se = cells[cells.length - 1][cells[cells.length - 1].length - 1].rect
    assert(Math.abs(nw.left) <= 1 && Math.abs(nw.top) <= 1, `${label} nw is not the top-left corner: ${JSON.stringify(nw)}`)
    assert(Math.abs((se.left + se.width) - table.width) <= 1 && Math.abs((se.top + se.height) - table.height) <= 1,
      `${label} se is not the bottom-right corner: ${JSON.stringify(se)} / ${table.width}x${table.height}`)
    assert(nw.width > 0 && nw.height > 0 && se.width > 0 && se.height > 0, `${label} corner cells have no area`)
    return { nw, se, width: table.width, height: table.height }
  }
  const geometry = {
    defaultHeader: measureCornerGeometry('default header', defaultSheet.header),
    defaultFooter: measureCornerGeometry('default footer', defaultSheet.footer),
    firstHeader: measureCornerGeometry('first header', firstSheet.header),
    evenFooter: measureCornerGeometry('even footer', evenSheet.footer)
  }
  pass('measured corner cells occupy the four physical table corners in real DOM geometry', geometry)

  // Zoom invariance: the resolved colors and CSS geometry must not drift at 1.25.
  assert.deepEqual(backgroundMatrix(zoomed.sheets[0].header), backgroundMatrix(normal.sheets[0].header), 'zoom 1.25 changed corner backgrounds')
  assert.deepEqual(backgroundMatrix(zoomed.sheets[1].header), backgroundMatrix(normal.sheets[1].header), 'zoom 1.25 changed partial-look backgrounds')
  assertCornerTypography('zoom 1.25 header', zoomed.sheets[0].header.cells[0][0], 'nw')
  assertCornerBorders('zoom 1.25 header', zoomed.sheets[0].header.cells[2][2], 'se', { widths: false })
  assertCornerBorders('zoom 1.25 header', zoomed.sheets[0].header.cells[0][0], 'nw', { widths: false })
  const zoomGeometry = measureCornerGeometry('zoom 1.25 default header', zoomed.sheets[0].header)
  // Page zoom changes the CSS-px-to-device-px mapping, so Chromium re-snaps
  // line boxes to device pixels; the resolved box may drift a few percent but
  // the corner cells must still be the physical corners (checked above).
  for (const key of ['width', 'height']) {
    const drift = Math.abs(zoomGeometry[key] - geometry.defaultHeader[key]) / geometry.defaultHeader[key]
    assert(drift <= 0.05, `zoom 1.25 drifted ${key} by ${(drift * 100).toFixed(2)}%: ${zoomGeometry[key]} vs ${geometry.defaultHeader[key]}`)
  }
  pass('real DOM corner colors, borders, typography and physical-corner geometry hold at zoom 1.25', {
    normal: { width: geometry.defaultHeader.width, height: geometry.defaultHeader.height },
    zoomed: { width: zoomGeometry.width, height: zoomGeometry.height }
  })
  report.measurements = { normal: normal.sheets, zoomed: zoomed.sheets, geometry, zoomGeometry }

  await page.screenshot({ path: join(ROOT, 'corners-zoom1.png') })
  await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].webContents.setZoomFactor(1.25))
  await sleep(200)
  await page.screenshot({ path: join(ROOT, 'corners-zoom125.png') })
  await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].webContents.setZoomFactor(1))

  // ── Refusals ───────────────────────────────────────────────────────────────

  // Hostile source: a corner region carrying a row-property payload.
  const hostileParts = packageParts({
    header1: storyPart('w:hdr', 'X1', 3, 3, 'Corners', LOOK_ALL),
    header2: storyPart('w:hdr', 'X2', 3, 3, 'Corners', LOOK_ALL),
    header3: storyPart('w:hdr', 'X3', 3, 3, 'Corners', LOOK_ALL),
    footer1: storyPart('w:ftr', 'X4', 3, 3, 'Corners', LOOK_ALL),
    footer2: storyPart('w:ftr', 'X5', 3, 3, 'Corners', LOOK_ALL),
    footer3: storyPart('w:ftr', 'X6', 3, 3, 'Corners', LOOK_ALL),
    styles: STYLES.replace('<w:tblStylePr w:type="nwCell">', '<w:tblStylePr w:type="nwCell"><w:trPr><w:tblHeader/></w:trPr>')
  })
  const hostile = resolvePackage(hostileParts)
  expectRefusal('hostile corner payload (conditional row properties) refuses', () => renderPackage(hostile),
    /Unsupported source table conditional row properties/)

  // No-look source: conditional corner regions without a captured w:tblLook.
  const noLookParts = packageParts({
    header1: storyPart('w:hdr', 'N1', 3, 3, 'Corners', ''),
    header2: storyPart('w:hdr', 'N2', 3, 3, 'Corners', ''),
    header3: storyPart('w:hdr', 'N3', 3, 3, 'Corners', ''),
    footer1: storyPart('w:ftr', 'N4', 3, 3, 'Corners', ''),
    footer2: storyPart('w:ftr', 'N5', 3, 3, 'Corners', ''),
    footer3: storyPart('w:ftr', 'N6', 3, 3, 'Corners', '')
  })
  const noLook = resolvePackage(noLookParts)
  expectRefusal('corner regions without captured table-look authority refuse', () => renderPackage(noLook),
    /table-look authority/)

  // Degenerate source: a 1x1 table that still defines corner regions.
  const degenerateParts = packageParts({
    header1: storyPart('w:hdr', 'D1', 1, 1, 'Corners', LOOK_ALL),
    header2: storyPart('w:hdr', 'D2', 3, 3, 'Corners', LOOK_ALL),
    header3: storyPart('w:hdr', 'D3', 3, 3, 'Corners', LOOK_ALL),
    footer1: storyPart('w:ftr', 'D4', 3, 3, 'Corners', LOOK_ALL),
    footer2: storyPart('w:ftr', 'D5', 3, 3, 'Corners', LOOK_ALL),
    footer3: storyPart('w:ftr', 'D6', 3, 3, 'Corners', LOOK_ALL)
  })
  const degenerate = resolvePackage(degenerateParts)
  expectRefusal('a 1x1 table defining corner regions refuses instead of guessing corner precedence', () => renderPackage(degenerate),
    /Degenerate source table dimensions for conditional corner regions/)

  // Margin-fit negative: a genuinely oversized source header table must fail
  // the real renderer gate rather than clipping into the body.
  const overflowParts = packageParts({
    header1: storyPart('w:hdr', 'O1', 3, 3, 'Overflow', ''),
    header2: storyPart('w:hdr', 'O2', 3, 3, 'Overflow', ''),
    header3: storyPart('w:hdr', 'O3', 3, 3, 'Overflow', ''),
    footer1: storyPart('w:ftr', 'O4', 3, 3, 'Overflow', ''),
    footer2: storyPart('w:ftr', 'O5', 3, 3, 'Overflow', ''),
    footer3: storyPart('w:ftr', 'O6', 3, 3, 'Overflow', ''),
    styles: STYLES.replace('</w:styles>', OVERFLOW_STYLE + '</w:styles>')
  })
  const overflow = resolvePackage(overflowParts)
  const overflowRender = renderPackage(overflow)
  const overflowDocument = sheetHtml(overflowRender.html[0], overflowRender.html[3])
  const overflowGate = await page.evaluate(async html => {
    try {
      await window.storyFit.verifyWordStoryPreviewFit(html, new AbortController().signal)
      return null
    } catch (error) { return String(error && error.message ? error.message : error) }
  }, overflowDocument)
  assert(overflowGate, 'an oversized source header table passed the real fit gate')
  assert.match(overflowGate, /Rich header exceeds its captured page margin/, overflowGate)
  report.refusals.push({ name: 'oversized source header table', error: overflowGate })
  pass('an oversized source header table is refused by the real print gate', { refused: overflowGate })
  await page.screenshot({ path: join(ROOT, 'corners-margin-fit-refusal.png') })

  report.passed = true
  console.log('STORY TABLE CORNERS SMOKE PASSED')
} catch (error) {
  report.error = String(error && error.stack ? error.stack : error)
  throw error
} finally {
  try {
    if (app) {
      await closeTestElectronWithoutSaving(app)
      report.closedNormally = true
    }
  } finally {
    writeFileSync(join(ROOT, 'report.json'), JSON.stringify(report, null, 2))
    console.log(`Artifacts: ${ROOT}`)
  }
}
