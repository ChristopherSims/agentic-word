/**
 * Native print/PDF comparison harness for the measured OOXML layout engine.
 *
 * Real-browser geometry proof, no mocked measurements:
 *   1. Bundles the real renderer layout modules (paginateOoxmlSections,
 *      buildOoxmlPrintDocument, print validators) with esbuild.
 *   2. Runs them inside an isolated, hidden Electron BrowserWindow (real
 *      Chromium layout) over three fixtures:
 *        - two explicit pages (page-break marker), Letter 612x792pt
 *        - mixed page sizes 612x792pt + 810x612pt in one print job
 *        - multi-column section + oddPage blank page + page-number restart
 *          + footnote reflow + trailing endnote flow
 *   3. Renders each assembled print document to PDF natively (Electron
 *      printToPDF, preferCSSPageSize) and verifies with MiKTeX pdfinfo /
 *      pdftotext: page count, per-page physical sizes, and exact token
 *      coverage through the real `validateExtractedPrintOutput` validator.
 *   4. Optionally renders a LibreOffice REFERENCE PDF of the same sheets
 *      (reported for humans only; no parity is asserted or claimed).
 *   5. Observes native printers read-only. Spool/output comparison runs only
 *      with `--allow-spool` AND a known non-interactive virtual file printer;
 *      physical printers are never targeted and no system setting is changed.
 *      Otherwise the harness reports the spool comparison as BLOCKED.
 *
 * Usage:
 *   node scripts/layout-native-comparison.mjs [--soft] [--allow-spool] [--keep]
 *
 * Exit code 0 on pass (or soft skip), 1 on assertion failure.
 */

import { spawnSync, spawn } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { createRequire } from 'node:module'

const require = createRequire(import.meta.url)
const SOFT = process.argv.includes('--soft')
const KEEP = process.argv.includes('--keep')
const ALLOW_SPOOL = process.argv.includes('--allow-spool')

const MIKTEX_BIN = 'D:\\MiKTeX\\miktex\\bin\\x64'
const PDFINFO = join(MIKTEX_BIN, 'pdfinfo.exe')
const PDFTOTEXT = join(MIKTEX_BIN, 'pdftotext.exe')
const SOFFICE = 'C:\\Program Files\\LibreOffice\\program\\soffice.com'

const OUT_DIR = resolve('tmp', 'layout-native-comparison')
mkdirSync(OUT_DIR, { recursive: true })

const failures = []
const notes = []
const ok = (msg) => console.log(`✓ ${msg}`)
const fail = (msg) => { failures.push(msg); console.error(`✗ ${msg}`) }
const note = (msg) => { notes.push(msg); console.log(`… ${msg}`) }

function findElectronBinary() {
  const candidate = join('node_modules', 'electron', 'dist', 'electron.exe')
  return existsSync(candidate) ? resolve(candidate) : null
}

/** Word geometries in twips: Letter 612x792pt, and a custom 810x612pt sheet. */
const LETTER = { version: 1, width: 12240, height: 15840, top: 1440, right: 1440, bottom: 1440, left: 1440, header: 720, footer: 720 }
const WIDE = { version: 1, width: 16200, height: 12240, top: 1440, right: 1440, bottom: 1440, left: 1440, header: 720, footer: 720 }

/** Deterministic unique-word note bodies for the continuation fixture. */
const noteWords = (prefix, count) => Array.from({ length: count }, (_, i) => `${prefix}${String(i).padStart(3, '0')}`).join(' ')
const LONG_NOTE_BLOCK = Array.from({ length: 7 }, (_, p) => `<p>${noteWords(`nw${p}_`, 100)}</p>`).join('')
const LONG_NOTE_PARAGRAPH = `<p>${noteWords('np_', 350)}</p>`

const FIXTURES = [
  {
    name: 'two-explicit-pages',
    expectPages: 2,
    expectSizes: [[612, 792], [612, 792]],
    options: {
      sections: [{
        contentHtml: '<p>AlphaPageOneToken bravo charlie</p><div data-page-break="true"></div><p>DeltaPageTwoToken echo foxtrot</p>',
        geometry: LETTER, startType: 'nextPage'
      }]
    },
    sourceTokens: ['AlphaPageOneToken', 'bravo', 'charlie', 'DeltaPageTwoToken', 'echo', 'foxtrot']
  },
  {
    name: 'mixed-612x792-810x612',
    expectPages: 2,
    expectSizes: [[612, 792], [810, 612]],
    options: {
      sections: [
        { contentHtml: '<p>PortraitSectionToken one two</p>', geometry: LETTER, startType: 'nextPage' },
        { contentHtml: '<p>WideSectionToken three four</p>', geometry: WIDE, startType: 'nextPage' }
      ]
    },
    sourceTokens: ['PortraitSectionToken', 'one', 'two', 'WideSectionToken', 'three', 'four']
  },
  {
    name: 'columns-notes-oddpage',
    // Section 1 (1 page) then an oddPage section: upcoming physical page 2 is
    // even, so exactly one explicit blank sheet is inserted before it.
    expectPages: 4, // s1 + blank + s2 (column flow fits one page) + endnote flow
    expectSizes: [[612, 792], [612, 792], [612, 792], [612, 792]],
    expectBlankSheets: 1,
    options: {
      sections: [
        {
          contentHtml: '<p>FirstSectionToken with end <endnote-reference id="e1" number="1"></endnote-reference></p>' +
            '<div class="endnote-content" data-endnote-id="e1"><p>EndnoteBodyToken collected</p></div>',
          geometry: LETTER, startType: 'nextPage'
        },
        {
          contentHtml: '<p>ColumnSectionToken alpha beta <footnote-reference id="f1" number="1"></footnote-reference> gamma delta epsilon zeta eta theta</p>' +
            '<div class="footnote-content" data-footnote-id="f1"><p>FootnoteBodyToken short</p></div>',
          geometry: LETTER, startType: 'oddPage', pageNumberStart: 1, columns: { count: 2, separator: true }
        }
      ]
    },
    // Note reference markers print as "1"; allowed to repeat (ref + marker).
    repeatableTokens: ['1'],
    sourceTokens: ['FirstSectionToken', 'with', 'note', 'and', 'end', 'FootnoteBodyToken', 'short',
      'ColumnSectionToken', 'alpha', 'beta', 'gamma', 'delta', 'epsilon', 'zeta', 'eta', 'theta',
      'EndnoteBodyToken', 'collected']
  },
  {
    name: 'longnote-continuation',
    // Two long footnotes referenced at the end of the body: f1 is seven
    // 100-word paragraphs (block-boundary splitting), f2 one 350-word
    // paragraph (measured word-level line splitting). Both exceed one page's
    // note area, so both must continue across pages with exact coverage.
    expectMinPages: 4,
    expectSizesUniform: [612, 792],
    expectContinuations: true,
    options: {
      sections: [{
        contentHtml:
          '<p>LongNoteDocToken intro body paragraph one</p>'.repeat(1) +
          '<p>BodyParaToken bravo charlie delta</p>'.repeat(6) +
          `<p>FinalBodyToken references <footnote-reference id="f1" number="1"></footnote-reference> and <footnote-reference id="f2" number="2"></footnote-reference> end</p>` +
          `<div class="footnote-content" data-footnote-id="f1">${LONG_NOTE_BLOCK}</div>` +
          `<div class="footnote-content" data-footnote-id="f2">${LONG_NOTE_PARAGRAPH}</div>`,
        geometry: LETTER, startType: 'nextPage'
      }]
    },
    repeatableTokens: ['1', '2']
  }
]

async function bundleHarness() {
  const esbuild = require('esbuild')
  const entry = resolve(OUT_DIR, 'harness-entry.ts')
  writeFileSync(entry, [
    `import { paginateOoxmlSections, buildOoxmlPrintDocument, describeOoxmlRenderRequirements } from '../../src/renderer/utils/ooxml-print'`,
    `import { validateExtractedPrintOutput, partitionLayoutWarnings } from '../../src/renderer/utils/ooxml-print-validation'`,
    `import { extractTextTokens } from '../../src/renderer/utils/ooxml-layout-dom'`,
    `async function run(options) {`,
    `  const result = await paginateOoxmlSections(options)`,
    `  const html = buildOoxmlPrintDocument(result, { title: 'Native Comparison', stories: options.stories })`,
    `  return { html, requirements: describeOoxmlRenderRequirements(result), warnings: result.warnings,`,
    `    partition: partitionLayoutWarnings(result.warnings).fatal.map(w => w.code),`,
    `    placements: (result.notePlacements || []).map(p => ({ id: p.id, pageIndex: p.pageIndex,`,
    `      segmentIndex: p.segmentIndex, continuation: p.continuation, html: p.html })),`,
    `    notes: result.notes.map(n => ({ id: n.id, html: n.html, kind: n.kind || 'footnote', pageIndex: n.pageIndex })),`,
    `    pages: result.pages.map(p => ({ index: p.index, pageNumber: p.pageNumber, blank: p.blank === true,`,
    `      flowIndex: p.flowIndex, columnIndex: p.columnIndex, footnoteIds: p.footnoteIds })) }`,
    `}`,
    `function coverage(sourceTokens, pageTexts, repeatableTokens) {`,
    `  return validateExtractedPrintOutput(sourceTokens, pageTexts, { repeatableTokens })`,
    `}`,
    `function tokens(html) { return extractTextTokens(html) }`,
    `(window).__ooxmlHarness = { run, coverage, tokens }`,
    `export {}`
  ].join('\n'))
  const built = esbuild.buildSync({
    entryPoints: [entry], bundle: true, format: 'iife', platform: 'browser',
    write: false, logLevel: 'silent', target: 'chrome120'
  })
  return built.outputFiles[0].text
}

/** Electron main-process script: real measurement, native PDF, extraction, coverage. */
function buildMainScript(bundle) {
  return `
const { app, BrowserWindow, session } = require('electron')
const { randomUUID } = require('crypto')
const { writeFileSync } = require('fs')
const { spawnSync } = require('child_process')

const BUNDLE = ${JSON.stringify(bundle)}
const FIXTURES = ${JSON.stringify(FIXTURES.map(({ options, name, repeatableTokens }) => ({ name, options, repeatableTokens: repeatableTokens || [] })))}
const OUT_DIR = ${JSON.stringify(OUT_DIR)}
const PDFINFO = ${JSON.stringify(PDFINFO)}
const PDFTOTEXT = ${JSON.stringify(PDFTOTEXT)}
const ALLOW_SPOOL = ${ALLOW_SPOOL}

function classifyVirtualFilePrinter(name) {
  return /pdf|xps|document\\s*writer|print\\s*to\\s*file|image\\s*writer|cutepdf|bullzip|dopdf|pdfcreator|foxit/i.test(name || '')
}
function isNonInteractiveFilePrinter(name) {
  return classifyVirtualFilePrinter(name) && /pdfcreator|bullzip|dopdf|cutepdf|pdf24|pdf995|nova\\s*pdf|win2pdf/i.test(name || '')
}

async function renderPdf(html) {
  const isolated = session.fromPartition('ooxml-harness-' + randomUUID())
  isolated.webRequest.onBeforeRequest((details, callback) => callback({ cancel: !/^(?:data:|about:)/i.test(details.url) }))
  const win = new BrowserWindow({ show: false, webPreferences: { sandbox: true, contextIsolation: true, nodeIntegration: false, session: isolated } })
  win.webContents.setWindowOpenHandler(() => ({ action: 'deny' }))
  win.webContents.on('will-navigate', event => event.preventDefault())
  try {
    await win.loadURL('data:text/html;base64,' + Buffer.from(html).toString('base64'))
    await win.webContents.executeJavaScript(\`(async () => {
      await document.fonts.ready;
      await Promise.all(Array.from(document.images).map(image => image.complete ? Promise.resolve() :
        new Promise(resolve => { image.onload = resolve; image.onerror = resolve; })));
    })()\`)
    return await win.webContents.printToPDF({ printBackground: true, preferCSSPageSize: true })
  } finally { win.destroy(); isolated.webRequest.onBeforeRequest(null) }
}

app.whenReady().then(async () => {
  const report = { fixtures: [], printers: null, spool: null }
  const isolated = session.fromPartition('ooxml-harness-measure-' + randomUUID())
  const win = new BrowserWindow({ show: false, webPreferences: { sandbox: true, contextIsolation: true, nodeIntegration: false, session: isolated } })
  try {
    await win.loadURL('about:blank')
    console.log('stage:bundle')
    await win.webContents.executeJavaScript(BUNDLE)
    console.log('stage:bundle-ready')
    for (const fixture of FIXTURES) {
      console.log('stage:measure:' + fixture.name)
      const measured = await win.webContents.executeJavaScript(
        'window.__ooxmlHarness.run(' + JSON.stringify(fixture.options) + ')')
      console.log('stage:measured:' + fixture.name)
      const pdf = await renderPdf(measured.html)
      console.log('stage:pdf:' + fixture.name)
      const pdfPath = OUT_DIR + '\\\\' + fixture.name + '.pdf'
      writeFileSync(pdfPath, pdf)
      writeFileSync(OUT_DIR + '\\\\' + fixture.name + '.html', measured.html)

      const info = spawnSync(PDFINFO, ['-f', '1', '-l', '512', pdfPath], { encoding: 'utf8', timeout: 30000 })
      const pages = Number((info.stdout.match(/^Pages:\\s*(\\d+)/m) || [])[1] || 0)
      const sizes = [...info.stdout.matchAll(/^Page\\s+(\\d+)\\s+size:\\s*([\\d.]+) x ([\\d.]+) pts/gm)]
        .map(m => [Number(m[2]), Number(m[3])])
      const pageTexts = []
      for (let page = 1; page <= pages; page++) {
        const text = spawnSync(PDFTOTEXT, ['-f', String(page), '-l', String(page), pdfPath, '-'], { encoding: 'utf8', timeout: 30000 })
        pageTexts.push(text.stdout || '')
      }
      // Expected tokens: body tokens in section order (note bodies are
      // excluded by the coverage tokenizer), then note bodies in placement
      // order (footnotes on their reference page, then the endnote flow).
      const bodyTokens = await win.webContents.executeJavaScript(
        'window.__ooxmlHarness.tokens(' + JSON.stringify(fixture.options.sections.map(s => s.contentHtml).join('')) + ')')
      const noteTokens = []
      const placedNotes = measured.notes.filter(n => n.pageIndex !== null).sort((a, b) => a.pageIndex - b.pageIndex)
      for (const placed of placedNotes) {
        const tokens = await win.webContents.executeJavaScript(
          'window.__ooxmlHarness.tokens(' + JSON.stringify('<p>' + placed.html.replace(/<[^>]+>/g, ' ') + '</p>') + ')')
        noteTokens.push(...tokens)
      }
      const sourceTokens = [...bodyTokens, ...noteTokens]
      const coverage = await win.webContents.executeJavaScript(
        'window.__ooxmlHarness.coverage(' + JSON.stringify(sourceTokens) + ', ' + JSON.stringify(pageTexts) + ', ' + JSON.stringify(fixture.repeatableTokens) + ')')
      const blankSheets = pageTexts.filter(text => text.trim().length === 0).length
      report.fixtures.push({
        name: fixture.name, pdfPath, pages, sizes, blankSheets, coverage,
        plannedPages: measured.pages, requirements: measured.requirements,
        notes: measured.notes,
        placements: (measured.placements || []).map(p => ({ id: p.id, pageIndex: p.pageIndex, continuation: p.continuation })),
        fatalWarnings: measured.partition || [],
        warningCodes: measured.warnings.map(w => w.code)
      })
    }

    // Read-only native printer observation.
    const printers = (await win.webContents.getPrintersAsync()).map(p => ({
      name: String(p.name || ''), isDefault: p.isDefault === true,
      virtualFilePrinter: classifyVirtualFilePrinter(String(p.name || '')),
      acceptsUnattendedJob: isNonInteractiveFilePrinter(String(p.name || ''))
    }))
    report.printers = printers

    // Spool comparison: only a known non-interactive virtual file printer,
    // only with --allow-spool. Physical printers are never targeted.
    const target = printers.find(p => p.acceptsUnattendedJob)
    if (ALLOW_SPOOL && target) {
      const html = require('fs').readFileSync(OUT_DIR + '\\\\' + report.fixtures[0].name + '.html', 'utf8')
      const printWin = new BrowserWindow({ show: false, webPreferences: { sandbox: true, contextIsolation: true, nodeIntegration: false, session: isolated } })
      try {
        await printWin.loadURL('data:text/html;base64,' + Buffer.from(html).toString('base64'))
        const spooled = await new Promise(resolveSpool => {
          printWin.webContents.print({ silent: true, deviceName: target.name, printBackground: true },
            (success, failureReason) => resolveSpool({ success, failureReason: failureReason || null }))
        })
        report.spool = { printer: target.name, ...spooled }
      } finally { printWin.destroy() }
    } else {
      report.spool = {
        blocked: true,
        reason: target
          ? 'virtual file printer present but --allow-spool not given; no jobs sent'
          : 'no controlled non-interactive virtual file printer found; no jobs sent'
      }
    }
  } catch (error) {
    report.error = String(error && error.message || error)
  } finally {
    console.log('===HARNESS-REPORT===')
    console.log(JSON.stringify(report))
    console.log('===END-REPORT===')
    win.destroy()
    app.exit(report.error ? 2 : 0)
  }
})
`
}

function runElectronHarness(mainScript) {
  const electron = findElectronBinary()
  if (!electron) return { skipped: 'Electron binary not found under node_modules' }
  const dir = mkdtempSync(join(tmpdir(), 'layout-native-comparison-'))
  const mainPath = join(dir, 'harness-main.cjs')
  writeFileSync(mainPath, mainScript)
  return new Promise(resolveRun => {
    const child = spawn(electron, [mainPath], { env: { ...process.env }, stdio: ['ignore', 'pipe', 'pipe'] })
    let stdout = ''
    let stderr = ''
    const timer = setTimeout(() => { child.kill('SIGKILL'); resolveRun({ skipped: `Electron harness timed out (stdout tail: ${stdout.slice(-600)}) (stderr tail: ${stderr.slice(-300)})` }) }, 180000)
    child.stdout.on('data', chunk => { stdout += chunk })
    child.stderr.on('data', chunk => { stderr += chunk })
    child.on('exit', () => {
      clearTimeout(timer)
      try { rmSync(dir, { recursive: true, force: true }) } catch { /* transient lock */ }
      const match = stdout.match(/===HARNESS-REPORT===\s*([\s\S]*?)\s*===END-REPORT===/)
      if (!match) return resolveRun({ skipped: `no harness report (stderr: ${stderr.slice(-400)})` })
      try { resolveRun({ report: JSON.parse(match[1]) }) }
      catch { resolveRun({ skipped: 'harness report was not valid JSON' }) }
    })
  })
}

async function main() {
  console.log('Layout native comparison harness')
  console.log(`Output directory: ${OUT_DIR}`)

  if (!existsSync(PDFINFO) || !existsSync(PDFTOTEXT)) {
    const msg = `MiKTeX pdfinfo/pdftotext not found at ${MIKTEX_BIN}`
    if (SOFT) { note(msg + '; skipping (--soft)'); process.exit(0) }
    fail(msg)
    process.exit(1)
  }
  ok(`pdfinfo/pdftotext available at ${MIKTEX_BIN}`)

  let bundle
  try {
    bundle = await bundleHarness()
    ok(`renderer layout harness bundled (${(bundle.length / 1024).toFixed(0)} KiB, real modules, no mocks)`)
  } catch (error) {
    fail(`failed to bundle the renderer layout modules: ${error.message}`)
    process.exit(1)
  }

  if (process.argv.includes('--dump-main')) {
    const dumpPath = join(OUT_DIR, 'harness-main.generated.cjs')
    writeFileSync(dumpPath, buildMainScript(bundle))
    console.log(`main script dumped to ${dumpPath}`)
    process.exit(0)
  }
  const { report, skipped } = await runElectronHarness(buildMainScript(bundle))
  if (!report) {
    if (SOFT) { note(`Electron harness skipped: ${skipped}`); process.exit(0) }
    fail(`Electron harness failed: ${skipped}`)
    process.exit(1)
  }
  if (report.error) {
    if (SOFT) { note(`Electron harness unavailable: ${report.error}`); process.exit(0) }
    fail(`Electron harness error: ${report.error}`)
    process.exit(1)
  }

  const expectations = new Map(FIXTURES.map(fixture => [fixture.name, fixture]))
  for (const result of report.fixtures) {
    const expected = expectations.get(result.name)
    const label = result.name
    if (!expected) { fail(`unexpected fixture ${label}`); continue }
    if (expected.expectPages !== undefined) {
      if (result.pages !== expected.expectPages) {
        fail(`${label}: expected ${expected.expectPages} PDF pages, got ${result.pages}`)
      } else ok(`${label}: ${result.pages} pages as expected`)
    }
    if (expected.expectMinPages !== undefined) {
      if (result.pages < expected.expectMinPages) {
        fail(`${label}: expected at least ${expected.expectMinPages} PDF pages, got ${result.pages}`)
      } else ok(`${label}: ${result.pages} pages (>= ${expected.expectMinPages} required for continuation)`)
    }
    if (expected.expectSizes) {
      const sizesOk = result.sizes.length === expected.expectSizes.length &&
        result.sizes.every((size, index) =>
          Math.abs(size[0] - expected.expectSizes[index][0]) <= 2 && Math.abs(size[1] - expected.expectSizes[index][1]) <= 2)
      if (!sizesOk) fail(`${label}: page sizes ${JSON.stringify(result.sizes)} != expected ${JSON.stringify(expected.expectSizes)}`)
      else ok(`${label}: per-page physical sizes match (${result.sizes.map(s => s.join('x') + 'pt').join(', ')})`)
    }
    if (expected.expectSizesUniform) {
      const uniformOk = result.sizes.length > 0 && result.sizes.every(size =>
        Math.abs(size[0] - expected.expectSizesUniform[0]) <= 2 && Math.abs(size[1] - expected.expectSizesUniform[1]) <= 2)
      if (!uniformOk) fail(`${label}: expected all pages ${expected.expectSizesUniform.join('x')}pt, got ${JSON.stringify(result.sizes)}`)
      else ok(`${label}: all ${result.sizes.length} pages are ${expected.expectSizesUniform.join('x')}pt`)
    }
    if (expected.expectContinuations) {
      const continuationPages = (result.requirements.continuationPages || [])
      const continued = (result.placements || []).filter(p => p.continuation)
      if (!continuationPages.length || !continued.length) {
        fail(`${label}: expected note continuation across pages (continuationPages=${JSON.stringify(continuationPages)}, continuedSegments=${continued.length})`)
      } else ok(`${label}: note continuation verified (segments continuing on pages ${JSON.stringify(continuationPages)}; ${continued.length} continuation segment(s))`)
    }
    if ((result.fatalWarnings || []).length > 0) {
      fail(`${label}: fatal layout warnings present: ${JSON.stringify(result.fatalWarnings)}`)
    } else ok(`${label}: no fatal layout warnings (informational: ${JSON.stringify((result.warningCodes || []))})`)
    if (expected.expectBlankSheets !== undefined) {
      if (result.blankSheets !== expected.expectBlankSheets) {
        fail(`${label}: expected ${expected.expectBlankSheets} blank extracted page(s), got ${result.blankSheets}`)
      } else ok(`${label}: ${result.blankSheets} explicit blank physical page(s) verified in extracted PDF`)
    }
    if (!result.coverage.ok) {
      fail(`${label}: token coverage failed: missing=${JSON.stringify(result.coverage.missing)} duplicated=${JSON.stringify(result.coverage.duplicated)} unexpected=${JSON.stringify(result.coverage.unexpected.slice(0, 8))}`)
    } else ok(`${label}: every source token extracted exactly once (references and note bodies covered once)`)
    const blankPlanned = result.plannedPages.filter(page => page.blank).length
    if (expected.expectBlankSheets !== undefined && blankPlanned !== expected.expectBlankSheets) {
      fail(`${label}: plan reported ${blankPlanned} blank page(s), expected ${expected.expectBlankSheets}`)
    }
    if (result.requirements.claimsWordParity !== false) fail(`${label}: render requirements must never claim Word pagination parity`)
    note(`${label}: warnings=${JSON.stringify(result.warningCodes)} plannedPages=${JSON.stringify(result.plannedPages.map(p => `${p.index}:${p.blank ? 'blank' : 'p' + p.pageNumber}`))}`)
  }

  // LibreOffice reference render (reference only; no parity asserted).
  if (existsSync(SOFFICE)) {
    try {
      const refDir = join(OUT_DIR, 'libreoffice-reference')
      mkdirSync(refDir, { recursive: true })
      const htmlSource = join(OUT_DIR, `${FIXTURES[0].name}.html`)
      const converted = spawnSync(SOFFICE, ['--headless', '--convert-to', 'pdf', '--outdir', refDir, htmlSource],
        { encoding: 'utf8', timeout: 120000 })
      const refPdf = join(refDir, `${FIXTURES[0].name}.pdf`)
      if (existsSync(refPdf)) {
        const info = spawnSync(PDFINFO, [refPdf], { encoding: 'utf8', timeout: 30000 })
        const refPages = (info.stdout.match(/^Pages:\s*(\d+)/m) || [])[1] || '?'
        note(`LibreOffice reference render (REFERENCE ONLY, no parity claim): ${refPages} page(s) at ${refPdf}`)
      } else {
        note(`LibreOffice reference conversion produced no PDF: ${(converted.stderr || converted.stdout || '').slice(-200)}`)
      }
    } catch (error) {
      note(`LibreOffice reference render failed (reference only): ${error.message}`)
    }
  } else {
    note('LibreOffice not installed; reference render skipped')
  }

  // Native printer observation (read-only) and spool decision.
  if (report.printers) {
    ok(`observed ${report.printers.length} native printer(s) (read-only; no defaults changed)`)
    for (const printer of report.printers) {
      note(`printer: "${printer.name}" default=${printer.isDefault} virtualFile=${printer.virtualFilePrinter} unattended=${printer.acceptsUnattendedJob}`)
    }
  }
  if (report.spool?.blocked) {
    note(`native spool/output comparison BLOCKED: ${report.spool.reason}`)
    note('no physical paper jobs were sent and no printer/system settings were changed; parent may seek permission for a controlled virtual-printer run (--allow-spool)')
  } else if (report.spool) {
    if (report.spool.success) ok(`controlled spool job accepted by virtual file printer "${report.spool.printer}"`)
    else fail(`spool to virtual file printer "${report.spool.printer}" failed: ${report.spool.failureReason}`)
  }

  writeFileSync(join(OUT_DIR, 'report.json'), JSON.stringify({ report, failures, notes }, null, 2))
  if (!KEEP) {
    // PDFs/HTML stay for inspection; only the report is required to persist.
  }
  if (failures.length) {
    console.log(`LAYOUT NATIVE COMPARISON FAILED (${failures.length} assertion(s)); report at ${join(OUT_DIR, 'report.json')}`)
    process.exit(1)
  }
  console.log(`LAYOUT NATIVE COMPARISON PASSED; report at ${join(OUT_DIR, 'report.json')}`)
}

main().catch(error => {
  console.error(`✗ harness crashed: ${error.message}`)
  process.exit(SOFT ? 0 : 1)
})
