/**
 * Native print/PDF comparison harness for the measured OOXML layout engine.
 *
 * Real-browser geometry proof, no mocked measurements:
 *   1. Bundles the real renderer layout modules (paginateOoxmlSections,
 *      buildOoxmlPrintDocument, print validators) with esbuild.
 *   2. Runs them inside an isolated, hidden Electron BrowserWindow (real
 *      Chromium layout) over eight fixtures:
 *        - two explicit pages (page-break marker), Letter 612x792pt
 *        - mixed page sizes 612x792pt + 810x612pt in one print job
 *        - multi-column section + oddPage blank page + page-number restart
 *          + footnote reflow + trailing endnote flow
 *        - long footnotes continuing across pages (block- and word-level
 *          splits, exact token coverage on every continuation page)
 *        - three UNEQUAL-width columns (measured column-slot packing, word
 *          and table-row splits per slot width) + multiple footnotes with
 *          per-page heterogeneous reservations + long-note continuation,
 *          verified against PDF word x-positions (pdftotext -bbox column
 *          bands) and non-uniform per-page note reservations
 *        - heading/bookmark/named anchors pinned to exact physical pages by
 *          the measured anchor index (trusted-measurement producer API for
 *          the fields worker's PAGE/NUMPAGES/TOC contracts), each anchor's
 *          tokens verified on its pinned PDF page; a trusted measurement
 *          envelope (isolated-renderer producer + deterministic digest) is
 *          asserted for every fixture
 *   Fonts: declared families from section HTML + print CSS are checked
 *      against the real engine (document.fonts.check) and fallbacks are
 *      quantified with real canvas advance-width measurements — structured
 *      evidence, no parity claims. Font evidence passes an honesty gate:
 *      a fallback is only claimed when the requested family is measurably
 *      absent (unknown engine checks are reported as 'fallback-unverified'),
 *      and every substitution delta must match its own measured widths.
 *   Evidence: per fixture a structured comparison-evidence JSON (geometry
 *      twips/px/pt, token coverage, planned→physical page mapping, fonts,
 *      anchors, reference, printer) is built by the real validator module
 *      and written to <out>/<fixture>.evidence.json; validation errors fail.
 *      Every record carries an explicit per-axis provenance block
 *      (planned-browser-layout / extracted-electron-pdf / reference-render /
 *      printer-spool) plus a comparison scope, so the four comparisons are
 *      never conflated. After the run each persisted evidence file is
 *      re-validated from disk with a Node bundle of the same validator, and a
 *      machine-readable <out>/comparison-summary.json is written.
 *   3. Renders each assembled print document to PDF natively (Electron
 *      printToPDF, preferCSSPageSize) and verifies with MiKTeX pdfinfo /
 *      pdftotext: page count, per-page physical sizes, and exact token
 *      coverage through the real `validateExtractedPrintOutput` validator.
 *   4. Optionally renders a LibreOffice REFERENCE PDF of the same sheets
 *      (reported for humans only; no parity is asserted or claimed). A
 *      Microsoft Word install is detected read-only and reported honestly;
 *      Word reference renders are never fabricated.
 *   5. Observes native printers read-only. Spool/output comparison runs only
 *      with `--allow-spool` AND a known non-interactive virtual file printer;
 *      physical printers are never targeted and no system setting is changed.
 *      Otherwise the harness reports the spool comparison as BLOCKED, and a
 *      default run fails if the printer axis is anything other than blocked.
 *
 * Usage:
 *   node scripts/layout-native-comparison.mjs [--soft] [--allow-spool] [--keep] [--out <name>]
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

// --out <name> writes evidence under tmp/<name> so new runs never overwrite
// an earlier baseline's evidence directory.
const outFlagIndex = process.argv.indexOf('--out')
const OUT_NAME = outFlagIndex !== -1 && process.argv[outFlagIndex + 1] && !process.argv[outFlagIndex + 1].startsWith('--')
  ? process.argv[outFlagIndex + 1]
  : 'layout-native-comparison'
if (!/^[a-z0-9][a-z0-9-_]*$/i.test(OUT_NAME)) throw new Error('Invalid --out name')
const OUT_DIR = resolve('tmp', OUT_NAME)
mkdirSync(OUT_DIR, { recursive: true })

const failures = []
const notes = []
const ok = (msg) => console.log(`✓ ${msg}`)
const fail = (msg) => { failures.push(msg); console.error(`✗ ${msg}`) }
const note = (msg) => { notes.push(msg); console.log(`… ${msg}`) }

/** LibreOffice version label for reference-only evidence (never a backend). */
function sofficeLabel() {
  if (!existsSync(SOFFICE)) return 'LibreOffice (not installed; reference skipped)'
  try {
    const out = spawnSync(SOFFICE, ['--version'], { encoding: 'utf8', timeout: 30000 })
    const version = (out.stdout.match(/(\d+\.\d+[\d.]*)/) || [])[1]
    return `LibreOffice ${version || 'unknown'} (REFERENCE ONLY, not a shipping backend)`
  } catch {
    return 'LibreOffice (REFERENCE ONLY, not a shipping backend)'
  }
}

function findElectronBinary() {
  const candidate = join('node_modules', 'electron', 'dist', 'electron.exe')
  return existsSync(candidate) ? resolve(candidate) : null
}

/**
 * Read-only detection of a Microsoft Word install so the reference axis can be
 * reported honestly. Word is never launched here: producing a Word reference
 * PDF would need document automation on the source .docx, which is out of
 * scope for this harness. Missing Word is reported as unavailable, never
 * substituted with fabricated evidence.
 */
function findWordBinary() {
  const candidates = [
    join(process.env.ProgramFiles || 'C:\\Program Files', 'Microsoft Office', 'root', 'Office16', 'WINWORD.EXE'),
    join(process.env['ProgramFiles(x86)'] || 'C:\\Program Files (x86)', 'Microsoft Office', 'root', 'Office16', 'WINWORD.EXE'),
    join(process.env.ProgramFiles || 'C:\\Program Files', 'Microsoft Office', 'Office16', 'WINWORD.EXE'),
    join(process.env['ProgramFiles(x86)'] || 'C:\\Program Files (x86)', 'Microsoft Office', 'Office16', 'WINWORD.EXE')
  ]
  for (const candidate of candidates) if (existsSync(candidate)) return candidate
  try {
    const located = spawnSync('where', ['winword.exe'], { encoding: 'utf8', timeout: 15000 })
    const first = String(located.stdout || '').split(/\r?\n/).map(line => line.trim()).filter(Boolean)[0]
    return first && existsSync(first) ? first : null
  } catch {
    return null
  }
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
  },
  {
    name: 'unequal-columns-notes',
    // Three unequal-width columns (3960/2376/1584 twips, 720-twip gaps →
    // exactly the 9360-twip content box). A long paragraph forces word-level
    // splits across differently-sized slots; a 12-row table forces row-level
    // splits; a keep-with-next pair must move together. Two footnotes on the
    // first page: f1 (500 words → word-level continuation onto page 2),
    // f2 (short, deferred start). Per-page note reservations must be
    // heterogeneous (some pages zero, not a uniform max). Column geometry is
    // verified against actual PDF word x-positions (pdftotext -bbox bands),
    // not just token presence.
    expectMinPages: 2,
    expectSizesUniform: [612, 792],
    expectContinuations: true,
    expectNonUniformNotes: true,
    // Packed column slots paint in slot order; -raw preserves content-stream
    // order so the token stream matches document order (default layout mode
    // interleaves columns by visual line, which is not document order).
    rawText: true,
    // Actual packed column widths (CSS px): 3960/2376/1584 twips at 96 DPI.
    expectColumnWidths: [264, 158.4, 105.6],
    // Column x-bands in PDF points (72pt left margin; widths 198/118.8/79.2pt,
    // gaps 36pt). Only body tokens are band-checked (notes span full width).
    columnBands: [[72, 270], [306, 424.8], [460.8, 540]],
    options: {
      sections: [{
        contentHtml:
          `<p>UnequalDocToken intro <footnote-reference id="f1" number="1"></footnote-reference> and <footnote-reference id="f2" number="2"></footnote-reference> end</p>` +
          `<p>${noteWords('up_', 600)}</p>` +
          `<table>${Array.from({ length: 12 }, (_, r) => `<tr><td>Tk${r}a</td><td>Tk${r}b</td></tr>`).join('')}</table>` +
          `<p data-keep-with-next="true">KeepAlpha stays</p><p>KeepBeta together</p>` +
          `<p>${noteWords('uq_', 200)}</p>` +
          `<div class="footnote-content" data-footnote-id="f1"><p>${noteWords('uf_', 500)}</p></div>` +
          `<div class="footnote-content" data-footnote-id="f2"><p>ShortNoteToken small</p></div>`,
        geometry: LETTER, startType: 'nextPage',
        columns: {
          count: 3, space: 720, separator: true,
          widths: [{ width: 3960 }, { width: 2376 }, { width: 1584 }]
        }
      }]
    },
    repeatableTokens: ['1', '2']
  },
  {
    name: 'heading-bookmark-anchors',
    // Measured producer proof for the fields worker's trusted
    // PAGE/NUMPAGES/TOC contracts: headings, bookmarks and named anchors are
    // pinned to exact physical pages (index + displayed number) and each
    // anchor's own tokens must be extracted from exactly that PDF page.
    expectPages: 2,
    expectSizes: [[612, 792], [612, 792]],
    expectAnchors: { chOne: 0, bmMiddle: 0, secTwo: 1, namedEnd: 1 },
    // Font comparison proof: a deliberately missing family must resolve to
    // the authored fallback with a real canvas-measured substitution delta.
    expectFonts: [{ requested: 'TrackSixMissingFont', resolved: 'Georgia' }],
    options: {
      sections: [{
        contentHtml:
          '<h1 id="chOne">ChapterOneToken begins</h1><p>intro alpha beta</p>' +
          '<p><span data-bookmark="bmMiddle"></span>middle gamma</p>' +
          '<p style="font-family:TrackSixMissingFont, Georgia, serif">StyledFontToken omega</p>' +
          '<div data-page-break="true"></div>' +
          '<h2 id="secTwo">SecondHeadingToken here</h2><p>tail delta <a name="namedEnd"></a>omega</p>',
        geometry: LETTER, startType: 'nextPage'
      }]
    },
    sourceTokens: ['ChapterOneToken', 'begins', 'intro', 'alpha', 'beta', 'middle', 'gamma',
      'StyledFontToken', 'omega',
      'SecondHeadingToken', 'here', 'tail', 'delta', 'omega']
  },
  {
    name: 'repeated-single-column-headers',
    expectPages: 3,
    expectSizesUniform: [612, 792],
    rawText: true,
    repeatedHeaderToken: 'SINGLEHEADER',
    options: {
      sections: [{
        contentHtml: '<p>Intro <footnote-reference id="f1" number="1"></footnote-reference></p>' +
          '<table><thead><tr><th>SINGLEHEADER</th></tr></thead><tbody>' +
          Array.from({ length: 60 }, (_, row) => `<tr><td>SingleRow${row}</td></tr>`).join('') +
          '</tbody></table><div class="footnote-content" data-footnote-id="f1"><p>SingleNote</p></div>',
        geometry: LETTER, startType: 'nextPage'
      }]
    },
    repeatableTokens: ['1']
  },
  {
    name: 'repeated-column-headers',
    expectMinPages: 2,
    expectSizesUniform: [612, 792],
    rawText: true,
    repeatedHeaderToken: 'RHDR',
    options: {
      sections: [{
        contentHtml: '<table><thead><tr><th>RHDR</th></tr></thead><tbody>' +
          Array.from({ length: 180 }, (_, row) => `<tr><td>HB${row} stays in its physical table row</td></tr>`).join('') +
          '</tbody></table>',
        geometry: LETTER, startType: 'nextPage',
        columns: { count: 3, space: 720, widths: [{ width: 3960 }, { width: 2376 }, { width: 1584 }] }
      }]
    },
    repeatableTokens: []
  }
]

async function bundleHarness() {
  const esbuild = require('esbuild')
  const entry = resolve(OUT_DIR, 'harness-entry.ts')
  writeFileSync(entry, [
    `import { paginateOoxmlSections, buildOoxmlPrintDocument, describeOoxmlRenderRequirements } from '../../src/renderer/utils/ooxml-print'`,
    `import { validateExtractedPrintOutput, partitionLayoutWarnings } from '../../src/renderer/utils/ooxml-print-validation'`,
    `import { extractTextTokens } from '../../src/renderer/utils/ooxml-layout-dom'`,
    `import { buildMeasuredAnchorIndex, createMeasurementEnvelope, digestAnchorIndex, findUnplacedAnchors, isTrustedMeasurement } from '../../src/renderer/utils/ooxml-measured-anchor-index'`,
    `import { measureAnchorPositionsInPrintDocument } from '../../src/renderer/utils/ooxml-anchor-measure'`,
    `import { collectDeclaredFontFamilies, buildFontComparison, buildFontSubstitutionEvidence, validateFontComparison, validateFontSubstitutionEvidence } from '../../src/renderer/utils/ooxml-font-evidence'`,
    `import { buildComparisonEvidence, validateComparisonEvidence } from '../../src/renderer/utils/ooxml-comparison-evidence'`,
    `import { DOCUMENT_PRINT_CSS } from '../../src/renderer/utils/document-pagination'`,
    `const GENERIC_FAMILIES = new Set(['serif', 'sans-serif', 'monospace', 'cursive', 'fantasy', 'system-ui'])`,
    `const quoteFont = family => GENERIC_FAMILIES.has(family) ? family : JSON.stringify(family)`,
    `const FONT_SAMPLE = 'Hamburgefonstiv 0123456789'`,
    `let lastRun = null`,
    `function fontEvidence(options) {`,
    `  const css = DOCUMENT_PRINT_CSS + '\\n' + (options.css || '')`,
    `  const declared = collectDeclaredFontFamilies(options.sections.map(s => s.contentHtml).join(''), css)`,
    `  const context2d = document.createElement('canvas').getContext('2d')`,
    `  // Real availability probe: document.fonts.check() cannot detect missing`,
    `  // system fonts (Chromium reports fallback as available), so measure the`,
    `  // sample width with '<family>, monospace' — a missing family measures`,
    `  // exactly like the monospace baseline. Measured evidence, honestly`,
    `  // heuristic (metric-identical fonts are indistinguishable).`,
    `  const probeWidth = fontSpec => {`,
    `    if (!context2d) return null`,
    `    try { context2d.font = fontSpec; const w = context2d.measureText(FONT_SAMPLE).width; return Number.isFinite(w) ? w : null } catch { return null }`,
    `  }`,
    `  const baseMono = probeWidth('16px monospace')`,
    `  const baseSerif = probeWidth('16px serif')`,
    `  const availability = family => {`,
    `    if (GENERIC_FAMILIES.has(family)) return true`,
    `    // Present only when the family wins over BOTH fallback baselines: a`,
    `    // missing family measures exactly like the declared fallback.`,
    `    const viaMono = probeWidth('16px ' + quoteFont(family) + ', monospace')`,
    `    const viaSerif = probeWidth('16px ' + quoteFont(family) + ', serif')`,
    `    if (viaMono === null || viaSerif === null || baseMono === null || baseSerif === null) return null`,
    `    return Math.abs(viaMono - baseMono) > 0.01 && Math.abs(viaSerif - baseSerif) > 0.01`,
    `  }`,
    `  const comparison = buildFontComparison(declared, availability, { engineChecked: true })`,
    `  const measure = (text, family) => {`,
    `    if (!context2d) return null`,
    `    try {`,
    `      context2d.font = '16px ' + quoteFont(family)`,
    `      const width = context2d.measureText(text).width`,
    `      return Number.isFinite(width) && width > 0 ? { widthPx: width } : null`,
    `    } catch { return null }`,
    `  }`,
    `  const substitutions = comparison.entries`,
    `    .filter(entry => entry.status === 'fallback' && entry.resolved)`,
    `    .map(entry => buildFontSubstitutionEvidence(FONT_SAMPLE, entry.requested, entry.resolved, measure))`,
    `  // Machine-checkable honesty gates: the comparison must never claim a`,
    `  // fallback without a confirmed-absent family, and every substitution delta`,
    `  // must match its own measured widths. Unverified fallbacks are surfaced`,
    `  // explicitly (a null engine check), never folded into a fallback claim.`,
    `  const validation = [`,
    `    ...validateFontComparison(comparison),`,
    `    ...substitutions.flatMap(entry => validateFontSubstitutionEvidence(entry))`,
    `  ]`,
    `  const unverified = comparison.entries.filter(entry => entry.status === 'fallback-unverified').map(entry => entry.requested)`,
    `  return { comparison, substitutions, validation, unverified }`,
    `}`,
    `async function run(options) {`,
    `  const result = await paginateOoxmlSections(options)`,
    `  const html = buildOoxmlPrintDocument(result, { title: 'Native Comparison', stories: options.stories })`,
    `  // Expected extraction stream in PHYSICAL page order: per page, the page's`,
    `  // body fragment tokens (packed per-page / per-column fragments; CSS flows`,
    `  // attribute their whole content at the flow's first page) followed by that`,
    `  // page's note-segment tokens in placement order. This mirrors the assembled`,
    `  // sheet exactly (notes paint below body) instead of assuming all body text`,
    `  // precedes all notes — which continuation pages violate.`,
    `  const flowFirstPage = new Map()`,
    `  for (const page of result.pages) {`,
    `    if (!page.blank && !flowFirstPage.has(page.flowIndex)) flowFirstPage.set(page.flowIndex, page.index)`,
    `  }`,
    `  const placementsByPage = new Map()`,
    `  for (const placement of result.notePlacements || []) {`,
    `    const list = placementsByPage.get(placement.pageIndex) || []`,
    `    list.push(placement)`,
    `    placementsByPage.set(placement.pageIndex, list)`,
    `  }`,
    `  const expectedTokens = []`,
    `  for (const page of result.pages) {`,
    `    if (!page.blank) {`,
    `      const flow = result.flows[page.flowIndex]`,
    `      if (flow.packed) {`,
    `        const fragments = flow.pagination.columnPages`,
    `          ? (flow.pagination.columnPages[page.columnIndex] || [])`,
    `          : [flow.pagination.pages[page.columnIndex] || '']`,
    `        for (const fragment of fragments) expectedTokens.push(...extractTextTokens(fragment, { includeRepeatedHeaders: true }))`,
    `      } else if (flowFirstPage.get(page.flowIndex) === page.index) {`,
    `        expectedTokens.push(...extractTextTokens(flow.pagination.content))`,
    `      }`,
    `    }`,
    `    for (const placement of placementsByPage.get(page.index) || []) {`,
    `      expectedTokens.push(...extractTextTokens(placement.html))`,
    `    }`,
    `  }`,
    `  // Measured producer artifacts: anchor index pinned to canonical sections`,
  `  // (source twips + measured px) and font comparison with real engine checks.`,
  `  // Anchor positions are REALLY measured: mount the assembled print`,
  `  // document in this hidden window, settle fonts, read getBoundingClientRect.`,
  `  const mount = document.createElement('div')`,
  `  mount.setAttribute('data-ooxml-anchor-measure', 'true')`,
  `  mount.style.cssText = 'position:absolute;left:0;top:0;visibility:hidden;pointer-events:none'`,
  `  document.body.appendChild(mount)`,
  `  let anchorPositions = []`,
  `  try {`,
  `    mount.innerHTML = html`,
  `    await document.fonts.ready`,
  `    anchorPositions = measureAnchorPositionsInPrintDocument(mount, result)`,
  `  } finally { mount.remove() }`,
  `  const anchorIndex = buildMeasuredAnchorIndex(result, { sections: options.sections, positions: anchorPositions })`,
  `  const unplacedAnchors = findUnplacedAnchors(anchorIndex, { sections: options.sections })`,
  `  const fonts = fontEvidence(options)`,
  `  lastRun = { options, result, anchorIndex, unplacedAnchors, fonts, sourceTokenCount: expectedTokens.length }`,
  `  return { html, requirements: describeOoxmlRenderRequirements(result), warnings: result.warnings, expectedTokens,`,
  `    partition: partitionLayoutWarnings(result.warnings).fatal.map(w => w.code),`,
  `    anchors: anchorIndex.anchors.map(a => ({ id: a.anchorId, kind: a.kind, level: a.level || null,`,
  `      pageIndex: a.pageIndex, pageNumber: a.pageNumber, displayNumber: a.displayNumber, preview: a.textPreview,`,
  `      xPx: a.xPx ?? null, yPx: a.yPx ?? null })),`,
  `    unmeasuredAnchors: anchorIndex.unmeasuredAnchors,`,
  `    anchorDigest: digestAnchorIndex(anchorIndex),`,
  `    unplacedAnchors,`,
  `    fonts: { entries: fonts.comparison.entries, unresolved: fonts.comparison.unresolved, engineChecked: fonts.comparison.engineChecked, substitutions: fonts.substitutions, validation: fonts.validation, unverified: fonts.unverified },`,
    `    placements: (result.notePlacements || []).map(p => ({ id: p.id, pageIndex: p.pageIndex,`,
    `      segmentIndex: p.segmentIndex, continuation: p.continuation, html: p.html })),`,
    `    notes: result.notes.map(n => ({ id: n.id, html: n.html, kind: n.kind || 'footnote', pageIndex: n.pageIndex })),`,
    `    pages: result.pages.map(p => ({ index: p.index, pageNumber: p.pageNumber, displayNumber: p.displayNumber || null, blank: p.blank === true,`,
    `      flowIndex: p.flowIndex, columnIndex: p.columnIndex, footnoteIds: p.footnoteIds })),`,
    `    flows: result.flows.map(f => ({ packed: f.packed === true, synthetic: f.synthetic || null,`,
    `      noteReservationsPx: f.noteReservationsPx || null,`,
    `      columnWidths: f.columns ? (f.columns.widths || [f.columns.columnWidth]) : null,`,
    `      columnCount: f.columns ? f.columns.perPage : 1 })) }`,
    `}`,
    `function coverage(sourceTokens, pageTexts, repeatableTokens) {`,
    `  return validateExtractedPrintOutput(sourceTokens, pageTexts, { repeatableTokens })`,
    `}`,
    `function tokens(html) { return extractTextTokens(html) }`,
    `// Trusted-measurement envelope for the fields worker. This runs inside the`,
    `// parent-owned isolated hidden window, so producer 'isolated-renderer' is`,
    `// honest here; the workspace renderer must never pass that producer.`,
    `function envelope(runId, deterministic) {`,
    `  if (!lastRun) throw new Error('no measured run for envelope')`,
    `  const env = createMeasurementEnvelope(lastRun.anchorIndex, { producer: 'isolated-renderer', runId, deterministic })`,
    `  return { envelope: env, trusted: isTrustedMeasurement(env) }`,
    `}`,
    `// Structured comparison evidence (geometry/tokens/page mapping/fonts),`,
    `// finalized with real extracted PDF data plus reference/printer context.`,
    `function evidence(fixture, extracted, reference, printer) {`,
    `  if (!lastRun) throw new Error('no measured run for evidence')`,
    `  const record = buildComparisonEvidence({`,
    `    fixture, result: lastRun.result, sections: lastRun.options.sections,`,
    `    sourceTokenCount: lastRun.sourceTokenCount,`,
    `    anchorIndex: lastRun.anchorIndex, unplacedAnchors: lastRun.unplacedAnchors,`,
    `    fonts: lastRun.fonts.comparison, fontSubstitutions: lastRun.fonts.substitutions, extracted, reference, printer`,
    `  })`,
    `  const errors = validateComparisonEvidence(record)`,
    `  if (lastRun.fonts.unverified.length) errors.push('unverified font fallback(s): ' + lastRun.fonts.unverified.join(', '))`,
    `  return { evidence: record, errors }`,
    `}`,
    `(window).__ooxmlHarness = { run, coverage, tokens, envelope, evidence }`,
    `export {}`
  ].join('\n'))
  const built = esbuild.buildSync({
    entryPoints: [entry], bundle: true, format: 'iife', platform: 'browser',
    write: false, logLevel: 'silent', target: 'chrome120'
  })
  return built.outputFiles[0].text
}

/**
 * Bundle the pure evidence validators for Node so the harness can re-validate
 * the exact JSON it persisted to disk — a round-trip gate that is independent
 * of the renderer window which produced the record.
 */
function bundleEvidenceValidator() {
  const esbuild = require('esbuild')
  const entry = resolve(OUT_DIR, 'evidence-validator-entry.ts')
  writeFileSync(entry, [
    `export { validateComparisonEvidence, inferReferenceEngineKind } from '../../src/renderer/utils/ooxml-comparison-evidence'`,
    `export { validateFontComparison, validateFontSubstitutionEvidence } from '../../src/renderer/utils/ooxml-font-evidence'`
  ].join('\n'))
  const built = esbuild.buildSync({
    entryPoints: [entry], bundle: true, format: 'cjs', platform: 'node',
    write: false, logLevel: 'silent', target: 'node18'
  })
  const outPath = resolve(OUT_DIR, 'evidence-validator.cjs')
  writeFileSync(outPath, built.outputFiles[0].text)
  return require(outPath)
}

/** Electron main-process script: real measurement, native PDF, extraction, coverage. */
function buildMainScript(bundle) {
  return `
const { app, BrowserWindow, session } = require('electron')
const { randomUUID } = require('crypto')
const { writeFileSync } = require('fs')
const { spawnSync } = require('child_process')

const BUNDLE = ${JSON.stringify(bundle)}
const FIXTURES = ${JSON.stringify(FIXTURES.map(({ options, name, repeatableTokens, columnBands, rawText, repeatedHeaderToken, expectAnchors }) => ({ name, options, repeatableTokens: repeatableTokens || [], columnBands: columnBands || null, rawText: rawText === true, repeatedHeaderToken: repeatedHeaderToken || null, expectAnchors: expectAnchors || null })))}
const OUT_DIR = ${JSON.stringify(OUT_DIR)}
const PDFINFO = ${JSON.stringify(PDFINFO)}
const PDFTOTEXT = ${JSON.stringify(PDFTOTEXT)}
const SOFFICE = ${JSON.stringify(SOFFICE)}
const SOFFICE_LABEL = ${JSON.stringify(sofficeLabel())}
const WORD_BINARY = ${JSON.stringify(findWordBinary())}
const RUN_ID = randomUUID()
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

    // Read-only native printer observation, up front: enumerate only, never
    // send jobs, never change defaults or any system setting. The spool
    // decision is precomputed so per-fixture evidence records can carry an
    // honest printer block (blocked unless a controlled virtual file printer
    // is present AND --allow-spool was given).
    const printers = (await win.webContents.getPrintersAsync()).map(p => ({
      name: String(p.name || ''), isDefault: p.isDefault === true,
      virtualFilePrinter: classifyVirtualFilePrinter(String(p.name || '')),
      acceptsUnattendedJob: isNonInteractiveFilePrinter(String(p.name || ''))
    }))
    report.printers = printers
    const spoolTarget = printers.find(p => p.acceptsUnattendedJob)
    const printerEvidence = {
      observedPrinters: printers.length,
      spoolComparison: (ALLOW_SPOOL && spoolTarget) ? 'performed' : 'blocked',
      reason: (ALLOW_SPOOL && spoolTarget)
        ? 'controlled non-interactive virtual file printer: ' + spoolTarget.name
        : spoolTarget
          ? 'virtual file printer present but --allow-spool not given; no jobs sent'
          : 'no controlled non-interactive virtual file printer found; no jobs sent'
    }

    const extractedByFixture = []
    for (const fixture of FIXTURES) {
      console.log('stage:measure:' + fixture.name)
      const measured = await win.webContents.executeJavaScript(
        'window.__ooxmlHarness.run(' + JSON.stringify(fixture.options) + ')')
      console.log('stage:measured:' + fixture.name)
      // Determinism proof: a second identical measured run must produce the
      // exact same page plan, placements, reservations AND anchor index.
      const measuredAgain = await win.webContents.executeJavaScript(
        'window.__ooxmlHarness.run(' + JSON.stringify(fixture.options) + ')')
      const digest = m => JSON.stringify({ pages: m.pages, placements: (m.placements || []).map(p => [p.id, p.pageIndex, p.segmentIndex]), reservations: m.flows.map(f => f.noteReservationsPx), anchors: m.anchorDigest })
      const deterministic = digest(measured) === digest(measuredAgain)
      // Trusted measurement envelope (producer: this isolated hidden window).
      const envelope = await win.webContents.executeJavaScript(
        'window.__ooxmlHarness.envelope(' + JSON.stringify(RUN_ID) + ', ' + deterministic + ')')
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
        const args = fixture.rawText
          ? ['-raw', '-f', String(page), '-l', String(page), pdfPath, '-']
          : ['-f', String(page), '-l', String(page), pdfPath, '-']
        const text = spawnSync(PDFTOTEXT, args, { encoding: 'utf8', timeout: 30000 })
        pageTexts.push(text.stdout || '')
      }
      // Body tokens of the authored sections (for column-band checks).
      const bodyTokens = await win.webContents.executeJavaScript(
        'window.__ooxmlHarness.tokens(' + JSON.stringify(fixture.options.sections.map(s => s.contentHtml).join('')) + ')')
      // Expected extraction stream: per physical page, body fragments then
      // that page's note segments (built by the measured run itself).
      const sourceTokens = measured.expectedTokens
      const coverage = await win.webContents.executeJavaScript(
        'window.__ooxmlHarness.coverage(' + JSON.stringify(sourceTokens) + ', ' + JSON.stringify(pageTexts) + ', ' + JSON.stringify(fixture.repeatableTokens) + ')')
      // Column-band geometry proof: body-token words must START inside one of
      // the expected column x-bands (pdftotext -bbox, real PDF coordinates).
      let columnBandCheck = null
      if (fixture.columnBands) {
        const bbox = spawnSync(PDFTOTEXT, ['-bbox', '-f', '1', '-l', '512', pdfPath, '-'], { encoding: 'utf8', timeout: 30000 })
        const words = []
        const wordRe = /<word xMin="([\\d.]+)" yMin="([\\d.]+)" xMax="([\\d.]+)" yMax="([\\d.]+)">([^<]+)<\\/word>/g
        let match
        while ((match = wordRe.exec(bbox.stdout || ''))) {
          words.push({ xMin: Number(match[1]), xMax: Number(match[3]), text: match[5] })
        }
        const bodySet = new Set(bodyTokens)
        const bodyWords = words.filter(w => bodySet.has(w.text))
        const outside = bodyWords.filter(w =>
          !fixture.columnBands.some(([min, max]) => w.xMin >= min - 2 && w.xMin <= max + 2))
        const hitBands = fixture.columnBands.map(([min, max], index) =>
          bodyWords.some(w => w.xMin >= min - 2 && w.xMin <= max + 2) ? index : -1).filter(index => index >= 0)
        columnBandCheck = {
          bodyWordsChecked: bodyWords.length, outside: outside.slice(0, 8).map(w => w.text + '@' + w.xMin),
          ok: bodyWords.length > 0 && outside.length === 0 && hitBands.length === fixture.columnBands.length,
          hitBands: hitBands.length, expectedBands: fixture.columnBands.length
        }
      }
      const blankSheets = pageTexts.filter(text => text.trim().length === 0).length
      const repeatedHeaderCheck = fixture.repeatedHeaderToken ? {
        expected: sourceTokens.filter(token => token === fixture.repeatedHeaderToken).length,
        actual: pageTexts.join(' ').split(/\\s+/).filter(token => token === fixture.repeatedHeaderToken).length
      } : null
      // Anchor placement proof against the REAL extracted PDF: every measured
      // anchor's own first token must appear on the page the index pins.
      const anchors = measured.anchors || []
      const misplaced = []
      for (const anchor of anchors) {
        if (anchor.pageIndex === null || anchor.pageIndex === undefined) continue
        const firstToken = String(anchor.preview || '').split(/\\s+/)[0]
        const text = pageTexts[anchor.pageIndex] || ''
        if (firstToken && !text.split(/\\s+/).includes(firstToken)) {
          misplaced.push({ id: anchor.id, pageIndex: anchor.pageIndex, firstToken })
        }
      }
      const anchorsCheck = anchors.length
        ? { checked: anchors.length, misplaced, ok: misplaced.length === 0 }
        : null
      extractedByFixture.push({ pageTexts, sizesPt: sizes, coverage, expectedTokens: sourceTokens })
      report.fixtures.push({
        name: fixture.name, pdfPath, pages, sizes, blankSheets, coverage,
        deterministic, columnBandCheck, repeatedHeaderCheck,
        anchors, anchorDigest: measured.anchorDigest,
        unplacedAnchors: measured.unplacedAnchors || [],
        envelopeTrusted: envelope.trusted === true,
        fonts: measured.fonts || null,
        anchorsCheck,
        plannedPages: measured.pages, requirements: measured.requirements,
        flows: measured.flows,
        notes: measured.notes,
        placements: (measured.placements || []).map(p => ({ id: p.id, pageIndex: p.pageIndex, continuation: p.continuation })),
        fatalWarnings: measured.partition || [],
        warningCodes: measured.warnings.map(w => w.code)
      })
    }

    // LibreOffice REFERENCE render of the first fixture's print document,
    // with real token coverage against OUR expected stream. Reported for
    // humans only; no parity is asserted and it is never a shipping backend.
    let reference = null
    {
      const refDir = OUT_DIR + '\\\\libreoffice-reference'
      require('fs').mkdirSync(refDir, { recursive: true })
      const htmlSource = OUT_DIR + '\\\\' + FIXTURES[0].name + '.html'
      const converted = spawnSync(SOFFICE, ['--headless', '--convert-to', 'pdf', '--outdir', refDir, htmlSource],
        { encoding: 'utf8', timeout: 120000 })
      const refPdf = refDir + '\\\\' + FIXTURES[0].name + '.pdf'
      if (require('fs').existsSync(refPdf)) {
        const info = spawnSync(PDFINFO, [refPdf], { encoding: 'utf8', timeout: 30000 })
        const refPages = Number((info.stdout.match(/^Pages:\\s*(\\d+)/m) || [])[1] || 0)
        const refTexts = []
        for (let page = 1; page <= refPages; page++) {
          const text = spawnSync(PDFTOTEXT, ['-f', String(page), '-l', String(page), refPdf, '-'], { encoding: 'utf8', timeout: 30000 })
          refTexts.push(text.stdout || '')
        }
        // Real token coverage of the reference render against OUR expected
        // extraction stream (same validator, reference-only reporting).
        let coverageOk = null
        try {
          const cov = await win.webContents.executeJavaScript(
            'window.__ooxmlHarness.coverage(' + JSON.stringify(extractedByFixture[0].expectedTokens) + ', ' +
            JSON.stringify(refTexts) + ', ' + JSON.stringify(FIXTURES[0].repeatableTokens) + ')')
          coverageOk = cov.ok === true
        } catch { coverageOk = null }
        reference = { engine: SOFFICE_LABEL, engineKind: 'libreoffice', pages: refPages, coverageOk, pdfPath: refPdf }
        report.reference = { ...reference, note: 'reference render only; no parity asserted or claimed' }
      } else {
        reference = { engine: SOFFICE_LABEL, engineKind: 'libreoffice', pages: null, coverageOk: null, pdfPath: null }
        report.reference = { ...reference, error: String((converted.stderr || converted.stdout || '')).slice(-200), note: 'reference render failed; reference only' }
      }
    }
    // Microsoft Word reference: detected read-only and reported honestly. No
    // Word automation is attempted here, so a missing (or present) Word is
    // never turned into fabricated reference evidence.
    report.wordReference = WORD_BINARY
      ? {
          available: true, performed: false, binary: WORD_BINARY,
          reason: 'Microsoft Word detected; no controlled Word reference render was performed (requires document automation on the source .docx, not authorized here)'
        }
      : {
          available: false, performed: false, binary: null,
          reason: 'Microsoft Word not detected on this machine; no Word reference render performed'
        }

    // Spool comparison: only the precomputed controlled non-interactive
    // virtual file printer, only with --allow-spool. Physical printers are
    // never targeted and no printer/system setting is ever changed.
    if (ALLOW_SPOOL && spoolTarget) {
      const html = require('fs').readFileSync(OUT_DIR + '\\\\' + report.fixtures[0].name + '.html', 'utf8')
      const printWin = new BrowserWindow({ show: false, webPreferences: { sandbox: true, contextIsolation: true, nodeIntegration: false, session: isolated } })
      try {
        await printWin.loadURL('data:text/html;base64,' + Buffer.from(html).toString('base64'))
        const spooled = await new Promise(resolveSpool => {
          printWin.webContents.print({ silent: true, deviceName: spoolTarget.name, printBackground: true },
            (success, failureReason) => resolveSpool({ success, failureReason: failureReason || null }))
        })
        report.spool = { printer: spoolTarget.name, ...spooled }
      } finally { printWin.destroy() }
    } else {
      report.spool = { blocked: true, reason: printerEvidence.reason }
    }

    // Finalize structured comparison evidence per fixture (geometry, tokens,
    // page mapping, fonts, anchors, reference, printer). A third measured
    // run restores each fixture's window state and re-proves determinism.
    for (let index = 0; index < FIXTURES.length; index++) {
      const fixture = FIXTURES[index]
      const extracted = extractedByFixture[index]
      await win.webContents.executeJavaScript('window.__ooxmlHarness.run(' + JSON.stringify(fixture.options) + ')')
      const finalized = await win.webContents.executeJavaScript(
        'window.__ooxmlHarness.evidence(' + JSON.stringify(fixture.name) + ', ' +
        JSON.stringify({ pageTexts: extracted.pageTexts, sizesPt: extracted.sizesPt, coverage: extracted.coverage }) + ', ' +
        JSON.stringify(index === 0 ? reference : null) + ', ' + JSON.stringify(printerEvidence) + ')')
      report.fixtures[index].evidenceErrors = finalized.errors || []
      report.fixtures[index].sources = finalized.evidence.sources
      report.fixtures[index].comparisonScope = finalized.evidence.comparisonScope
      writeFileSync(OUT_DIR + '\\\\' + fixture.name + '.evidence.json', JSON.stringify(finalized.evidence, null, 2))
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
    if (expected.expectNonUniformNotes) {
      // Per-page heterogeneous reservations: at least one noteless page with
      // zero reservation AND at least one page with a positive reservation —
      // a uniform maximum reservation would fail this check by design.
      const flows = result.flows || []
      const packed = flows.filter(f => f.packed && !f.synthetic)
      const reservations = packed.flatMap(f => f.noteReservationsPx || [])
      const hasZero = reservations.some(value => Math.abs(value) < 0.5)
      const hasPositive = reservations.some(value => value > 0.5)
      if (!packed.length || !hasZero || !hasPositive) {
        fail(`${label}: expected heterogeneous per-page note reservations (zero on noteless pages), got ${JSON.stringify(reservations.map(Math.round))}`)
      } else ok(`${label}: per-page heterogeneous note reservations verified (${JSON.stringify(reservations.map(Math.round))}; noteless pages reserve 0)`)
    }
    if (expected.expectColumnWidths) {
      const actual = ((result.flows || []).find(f => f.columnWidths && f.columnWidths.length > 1) || {}).columnWidths || []
      const match = actual.length === expected.expectColumnWidths.length &&
        actual.every((width, index) => Math.abs(width - expected.expectColumnWidths[index]) < 0.5)
      if (!match) {
        fail(`${label}: expected packed column widths ${JSON.stringify(expected.expectColumnWidths)}px, got ${JSON.stringify(actual)}`)
      } else ok(`${label}: columns packed at their actual unequal widths (${actual.join('/')}px)`)
    }
    if (expected.columnBands) {
      const check = result.columnBandCheck
      if (!check || !check.ok) {
        fail(`${label}: column-band geometry check failed: ${JSON.stringify(check)}`)
      } else ok(`${label}: all ${check.bodyWordsChecked} body words land in the ${check.expectedBands} expected column x-bands (pdftotext -bbox)`)
    }
    if (result.deterministic !== true) {
      fail(`${label}: repeated measured layout was not deterministic`)
    }
    if ((result.unplacedAnchors || []).length > 0) {
      fail(`${label}: authored anchors missing from measured pages: ${JSON.stringify(result.unplacedAnchors)}`)
    }
    if ((result.unmeasuredAnchors || 0) > 0) {
      fail(`${label}: ${result.unmeasuredAnchors} anchor(s) could not be pinned to a measured physical page`)
    }
    if (result.envelopeTrusted !== true) {
      fail(`${label}: isolated-renderer measurement envelope did not pass the trust gate`)
    }
    if (expected.expectAnchors) {
      const actual = new Map((result.anchors || []).map(anchor => [anchor.id, anchor.pageIndex]))
      const wrong = Object.entries(expected.expectAnchors).filter(([id, page]) => actual.get(id) !== page)
      if (wrong.length) {
        fail(`${label}: anchor page pins wrong: ${JSON.stringify(wrong.map(([id, page]) => `${id}: expected p${page}, got ${actual.get(id) ?? 'missing'}`))}`)
      } else ok(`${label}: ${actual.size} anchors pinned to exact physical pages (${Object.keys(expected.expectAnchors).join(', ')})`)
    }
    if (result.anchorsCheck && result.anchorsCheck.ok !== true) {
      fail(`${label}: anchor tokens not on their pinned PDF pages: ${JSON.stringify(result.anchorsCheck.misplaced)}`)
    } else if (result.anchorsCheck) {
      ok(`${label}: all ${result.anchorsCheck.checked} anchor tokens verified on their pinned physical PDF pages`)
    }
    if ((result.evidenceErrors || []).length > 0) {
      fail(`${label}: comparison evidence invalid: ${JSON.stringify(result.evidenceErrors)}`)
    } else if (result.evidenceErrors) {
      ok(`${label}: structured comparison evidence valid (geometry/tokens/page-mapping/fonts/anchors)`)
    }
    if (result.fonts?.validation && result.fonts.validation.length > 0) {
      fail(`${label}: font evidence failed its honesty gate: ${JSON.stringify(result.fonts.validation)}`)
    } else if (result.fonts?.validation) {
      ok(`${label}: font evidence consistent (no unbacked fallback claim, substitution deltas match their widths)`)
    }
    if ((result.fonts?.unverified || []).length > 0) {
      note(`${label}: ${result.fonts.unverified.length} font fallback(s) could not be verified by the engine (reported as unverified, not as substitutions): ${result.fonts.unverified.join(', ')}`)
    }
    if (result.sources) {
      const expectedKinds = ['planned-browser-layout', 'extracted-electron-pdf', 'reference-render', 'printer-spool']
      const kinds = result.sources.map(source => source.kind)
      if (JSON.stringify(kinds) !== JSON.stringify(expectedKinds)) {
        fail(`${label}: comparison axes are not explicitly distinguished: ${JSON.stringify(kinds)}`)
      } else {
        ok(`${label}: four comparison axes distinguished (${result.sources.map(source => `${source.kind}=${source.verdict}`).join(', ')})`)
      }
      const printerSource = result.sources.find(source => source.kind === 'printer-spool')
      if (printerSource && printerSource.verdict !== 'blocked') {
        fail(`${label}: printer/spool axis must stay blocked without an authorized controlled job, got "${printerSource.verdict}"`)
      }
    }
    if (expected.expectFonts) {
      for (const expectation of expected.expectFonts) {
        const entry = (result.fonts?.entries || []).find(candidate => candidate.requested === expectation.requested)
        if (!entry) {
          fail(`${label}: expected font evidence for "${expectation.requested}"`)
          continue
        }
        if (entry.status !== 'fallback' || entry.resolved !== expectation.resolved) {
          fail(`${label}: font "${expectation.requested}" expected fallback→${expectation.resolved}, got ${entry.status}→${entry.resolved}`)
          continue
        }
        const substitution = (result.fonts.substitutions || []).find(candidate => candidate.requested === expectation.requested)
        if (!substitution || substitution.deltaPx === null) {
          fail(`${label}: font "${expectation.requested}" lacks a real measured substitution delta`)
          continue
        }
        ok(`${label}: missing font "${expectation.requested}" resolves to ${entry.resolved} (engine-checked) with measured substitution Δ${substitution.deltaPx.toFixed(1)}px`)
      }
    }
    if (result.fonts && result.fonts.entries) {
      const fallbacks = result.fonts.entries.filter(entry => entry.status === 'fallback')
      note(`${label}: fonts: ${result.fonts.entries.length} declared, ${fallbacks.length} resolved via fallback` +
        (fallbacks.length ? ` (${fallbacks.map(entry => `${entry.requested}→${entry.resolved}`).join(', ')})` : '') +
        (result.fonts.substitutions?.length ? `; substitution widths ${result.fonts.substitutions.map(s => `${s.requested} Δ${s.deltaPx === null ? 'n/a' : s.deltaPx.toFixed(1) + 'px'}`).join(', ')}` : ''))
    }
    if (expected.repeatedHeaderToken) {
      const check = result.repeatedHeaderCheck
      if (!check || check.expected < 2 || check.actual !== check.expected ||
          (expected.name === 'repeated-single-column-headers' && check.actual !== 3)) {
        fail(`${label}: repeated header counts do not match the actual column fragments: ${JSON.stringify(check)}`)
      } else ok(`${label}: ${check.actual} physical column headers verified in extracted PDF, all body tokens exact`)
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

  // LibreOffice reference render result (produced inside the isolated
  // harness with real token coverage; reference only, never a backend).
  if (report.reference) {
    const ref = report.reference
    if (ref.pages !== null && ref.pages !== undefined) {
      note(`${ref.engine}: reference render produced ${ref.pages} page(s); token coverage vs our expected stream: ${ref.coverageOk === null ? 'n/a' : ref.coverageOk ? 'covered' : 'DIFFERS (reference only, no parity claimed)'}`)
    } else {
      note(`${ref.engine}: reference render produced no PDF${ref.error ? ` (${ref.error})` : ''}; reference only`)
    }
  } else {
    note('LibreOffice reference render not present in the harness report')
  }
  // Microsoft Word reference honesty (detected read-only; never fabricated).
  if (report.wordReference) {
    const word = report.wordReference
    if (word.available) note(`Microsoft Word detected at ${word.binary}; no Word reference render performed (${word.reason})`)
    else note(`Microsoft Word reference UNAVAILABLE: ${word.reason}`)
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
  if (!ALLOW_SPOOL) {
    if (!report.spool || report.spool.blocked !== true) {
      fail('real printer/spool comparison must stay blocked unless --allow-spool explicitly authorizes a controlled job')
    } else {
      note('real printer/spool comparison remains blocked pending an explicitly authorized controlled job')
    }
  }

  // Persisted-evidence round-trip: re-read every evidence JSON written to disk
  // and re-validate it with the real validator module (Node bundle), then emit
  // one machine-readable comparison summary. This is independent of the
  // renderer window that produced the records.
  let evidenceValidator = null
  try {
    evidenceValidator = bundleEvidenceValidator()
  } catch (error) {
    note(`persisted-evidence re-validation unavailable: ${error.message}`)
  }
  const comparisonSummary = {
    kind: 'ooxml-layout-comparison-summary', version: 1,
    outDir: OUT_DIR,
    reference: report.reference
      ? {
          engine: report.reference.engine, engineKind: report.reference.engineKind,
          pages: report.reference.pages, coverageOk: report.reference.coverageOk,
          referenceOnly: true
        }
      : null,
    wordReference: report.wordReference || null,
    printer: {
      blocked: report.spool?.blocked === true,
      reason: report.spool?.reason || null,
      physicalJobSent: false
    },
    fixtures: []
  }
  for (const result of report.fixtures) {
    const evidencePath = join(OUT_DIR, `${result.name}.evidence.json`)
    let parsed = null
    let errors = []
    try {
      parsed = JSON.parse(readFileSync(evidencePath, 'utf8'))
    } catch (error) {
      errors = [`unreadable evidence: ${error.message}`]
    }
    if (parsed && evidenceValidator) errors = evidenceValidator.validateComparisonEvidence(parsed)
    if (errors.length) {
      fail(`${result.name}: persisted evidence failed re-validation from disk: ${JSON.stringify(errors)}`)
    } else if (evidenceValidator) {
      ok(`${result.name}: persisted evidence re-validated from disk (four comparison axes distinct)`)
    }
    const fallbacks = (parsed?.fonts?.entries || []).filter(entry => entry.status === 'fallback')
    comparisonSummary.fixtures.push({
      fixture: result.name,
      evidencePath,
      pdfPath: result.pdfPath,
      pages: result.pages,
      sources: parsed?.sources || null,
      comparisonScope: parsed?.comparisonScope || null,
      fonts: parsed?.fonts
        ? {
            declared: parsed.fonts.entries.length,
            engineChecked: parsed.fonts.engineChecked === true,
            fallbacks: fallbacks.map(entry => ({
              requested: entry.requested, resolved: entry.resolved,
              requestedAvailability: entry.requestedAvailability,
              substitutionConfirmed: entry.substitutionConfirmed
            })),
            substitutions: (parsed.fontSubstitutions || []).map(substitution => ({
              requested: substitution.requested, resolved: substitution.resolved, deltaPx: substitution.deltaPx
            }))
          }
        : null,
      validationOk: errors.length === 0
    })
  }
  writeFileSync(join(OUT_DIR, 'comparison-summary.json'), JSON.stringify(comparisonSummary, null, 2))
  ok(`machine-readable comparison summary written to ${join(OUT_DIR, 'comparison-summary.json')}`)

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
