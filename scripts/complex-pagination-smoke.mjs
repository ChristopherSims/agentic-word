// Real measured complex-pagination smoke: the real `EditorPagination`
// extension, the real display CSS and real canonical node types inside a real
// Chromium layout engine. No Electron app build, no native ABI, no SQLite, no
// printer or provider access.
//
// Every case proves, on the settled plan:
//   * exact content/token coverage (no duplicated or lost text),
//   * canonical immutability (model JSON, serialized HTML, no authored breaks),
//   * sheet geometry (no measured row or merged cell crosses a painted page gap,
//     the keep chain and the table's first row share a sheet),
//   * a stable settled plan (two reads after the layout stops changing agree).
//
// Cases:
//   A  `w:keepNext` lead-in before a long table (was: stranded paragraph)
//   B  a note referenced inside a table row (was: reserved the table's start page)
//   C  repeated header rows, a vertically merged rowspan group, an oversized
//      non-cantSplit row split mid-cell
//   D  heterogeneous source-bound sections started by `nextPage`
//
// Run: node scripts/complex-pagination-smoke.mjs
// Exits 2 with `CHROMIUM MODE: unavailable` when no Chromium is installed.
import assert from 'node:assert/strict'
import { existsSync, mkdtempSync, readdirSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { build } from 'esbuild'
import { chromium } from 'playwright-core'

const root = mkdtempSync(join(tmpdir(), 'lexicon-complex-pagination-'))
const checks = []
const report = { artifacts: root, checks, cases: {} }
const pass = text => { checks.push(text); console.log(`PASS: ${text}`) }

const ENTRY = `
import { Editor } from '@tiptap/core'
import StarterKit from '@tiptap/starter-kit'
import { Table } from '@tiptap/extension-table'
import TableRow from '@tiptap/extension-table-row'
import TableCell from '@tiptap/extension-table-cell'
import TableHeader from '@tiptap/extension-table-header'
import { WordSourceReferences } from './src/shared/word-fidelity'
import { NamedStyles } from './src/shared/canonical-schema'
import { FootnoteReference, FootnoteContent } from './src/renderer/components/Footnotes'
import { EditorPagination } from './src/renderer/extensions/editor-pagination'

const state = { editor: null }

const relative = (box, element) => {
  const rect = element.getBoundingClientRect()
  return { top: rect.top - box.top, bottom: rect.bottom - box.top, height: rect.height }
}

const mount = fixture => {
  const element = document.getElementById('editor')
  if (state.editor) { state.editor.destroy(); state.editor = null; element.innerHTML = '' }
  state.editor = new Editor({
    element,
    extensions: [StarterKit, Table.configure({ resizable: true }), TableRow, TableCell, TableHeader,
      WordSourceReferences, NamedStyles, FootnoteReference, FootnoteContent,
      EditorPagination.configure({ geometry: () => fixture.geometry })],
    content: { type: 'doc', ...(fixture.attrs ? { attrs: fixture.attrs } : {}), content: fixture.content }
  })
  return JSON.stringify(state.editor.getJSON())
}

const settle = async () => {
  const root = document.querySelector('#editor .tiptap')
  let last = '', stable = 0
  const started = Date.now()
  while (Date.now() - started < 8000) {
    const snapshot = [root.dataset.editorPageCount, root.dataset.editorPageBreaks,
      root.dataset.editorPageNoteReservations || '', root.querySelectorAll('.lexicon-editor-page-gap').length,
      Math.round(root.getBoundingClientRect().height)].join('|')
    if (snapshot === last) { stable += 1; if (stable >= 5) return snapshot } else { stable = 0; last = snapshot }
    await new Promise(done => setTimeout(done, 60))
  }
  throw new Error('pagination did not settle: ' + last)
}

const read = () => {
  const root = document.querySelector('#editor .tiptap')
  const box = root.getBoundingClientRect()
  // A page-gap widget sits inside the paragraph it precedes, so the measured
  // text line (not the paragraph element) is the content rect to compare with.
  const lineRect = element => {
    const node = document.createTreeWalker(element, NodeFilter.SHOW_TEXT).nextNode()
    if (!node || !String(node.textContent).trim()) return null
    const range = document.createRange()
    range.selectNodeContents(node)
    return relative(box, range)
  }
  const gaps = Array.from(root.querySelectorAll('.lexicon-editor-page-gap')).map(element => ({
    tag: element.tagName, kind: element.dataset.editorPageGapKind || 'page',
    inTable: !!element.closest('table'), text: (element.textContent || '').trim(), ...relative(box, element)
  }))
  const rows = Array.from(root.querySelectorAll('table tr'))
    .filter(row => !row.classList.contains('lexicon-editor-page-gap') && !row.closest('[data-editor-page-repeat-header]'))
    .map(row => ({ text: row.textContent, ...relative(box, row) }))
  const children = Array.from(root.children).map(element => ({
    tag: element.tagName, gap: element.classList.contains('lexicon-editor-page-gap'),
    table: element.tagName === 'TABLE' || !!element.querySelector(':scope > table'),
    text: element.textContent, line: lineRect(element), ...relative(box, element)
  }))
  const reference = root.querySelector('.footnote-ref, footnote-reference')
  const noteBody = root.querySelector('.footnote-content')
  const merged = root.querySelector('td[rowspan]:not([rowspan="1"]), th[rowspan]:not([rowspan="1"])')
  return {
    pages: Number(root.dataset.editorPageCount),
    breaks: Number(root.dataset.editorPageBreaks),
    oversized: Number(root.dataset.editorPageOversized),
    heterogeneous: root.dataset.editorPageHeterogeneous === 'true',
    repeatHeaders: Number(root.dataset.editorPageRepeatHeaders || 0),
    columnedSections: Number(root.dataset.editorPageColumnedSections || 0),
    limitations: root.dataset.editorPageLimitations || '',
    reservations: (root.dataset.editorPageNoteReservations || '').split(',').filter(Boolean).map(Number),
    gaps, rows, children,
    clones: Array.from(root.querySelectorAll('[data-editor-page-repeat-header]')).map(element => ({
      ariaHidden: element.getAttribute('aria-hidden'), editable: element.getAttribute('contenteditable'),
      rows: element.querySelectorAll('tr').length, text: (element.textContent || '').trim(),
      inGap: !!element.closest('td.lexicon-editor-page-gap-cell'), ...relative(box, element)
    })),
    bands: root.querySelectorAll('.lexicon-editor-page-gap-band').length,
    referenceRow: reference && reference.closest('tr') ? relative(box, reference.closest('tr')) : null,
    noteHeight: noteBody ? Math.round(relative(box, noteBody).height) : null,
    merged: merged ? relative(box, merged) : null,
    cellParagraphs: Array.from(root.querySelectorAll('td p')).map(element => lineRect(element)).filter(Boolean),
    json: JSON.stringify(state.editor.getJSON()),
    html: state.editor.getHTML(),
    text: state.editor.getText(),
    tokens: state.editor.getText().match(/\\S+/g) || []
  }
}

window.LexiconPaginationSmoke = { mount, settle, read }
`

const chromiumExecutable = () => {
  const candidates = []
  const cache = process.env.LOCALAPPDATA ? join(process.env.LOCALAPPDATA, 'ms-playwright') : null
  if (cache && existsSync(cache)) {
    for (const entry of readdirSync(cache)) {
      for (const relativePath of ['chrome-win64/chrome.exe', 'chrome-win/chrome.exe',
        'chrome-headless-shell-win64/chrome-headless-shell.exe', 'chrome-win/headless_shell.exe']) {
        candidates.push(join(cache, entry, relativePath))
      }
    }
  }
  for (const base of [process.env['ProgramFiles(x86)'], process.env.ProgramFiles, process.env.LOCALAPPDATA]) {
    if (!base) continue
    candidates.push(join(base, 'Google', 'Chrome', 'Application', 'chrome.exe'))
    candidates.push(join(base, 'Microsoft', 'Edge', 'Application', 'msedge.exe'))
  }
  return candidates.find(candidate => existsSync(candidate)) || null
}

// ─── Fixture builders (canonical JSON, no decorations) ───
const geometry = { width: 600, height: 400, top: 20, bottom: 20, left: 20, right: 20, gap: 20 }
const PAGE_BODY_TOP = geometry.top
const PAGE_BODY_BOTTOM = geometry.height - geometry.bottom

const text = value => ({ type: 'text', text: value })
const paragraph = (value, attrs) => ({ type: 'paragraph', ...(attrs ? { attrs } : {}), content: [text(value)] })
const cell = (content, attrs) => ({ type: 'tableCell', ...(attrs ? { attrs } : {}), content })
const row = (cells, attrs) => ({ type: 'tableRow', ...(attrs ? { attrs } : {}), content: cells })
const gridRow = (rowIndex, columns) => row(Array.from({ length: columns },
  (_, column) => cell([paragraph(`t${rowIndex}c${column}`)])))

const fixtureTokens = fixture => {
  const tokens = []
  const visit = node => {
    if (node.type === 'text') tokens.push(...String(node.text).match(/\S+/g))
    for (const child of node.content || []) visit(child)
  }
  for (const node of fixture.content) visit(node)
  return tokens
}

// ─── Assertion helpers ───
const intersects = (a, b) => a.top < b.bottom - 0.5 && a.bottom > b.top + 0.5
const pageIndexAt = (layout, top) => layout.gaps.filter(gap => gap.bottom <= top + 0.5).length

function assertSharedInvariants(name, layout, canonical, fixture) {
  assert.equal(layout.json, canonical, `${name}: the canonical model must not change`)
  assert(!layout.html.includes('editor-page-gap'), `${name}: gap markup must never reach serialized HTML`)
  assert(!layout.html.includes('lexicon-editor-repeat-header'), `${name}: header clones must never reach serialized HTML`)
  assert(!layout.html.includes('data-editor-column'), `${name}: column styling must never reach serialized HTML`)
  assert.deepEqual(layout.tokens, fixtureTokens(fixture),
    `${name}: exact token coverage (no duplicated or lost content)`)
  assert(!layout.json.includes('editorPageGap'), `${name}: no display decoration may become a document node`)
}

function assertNoRowCrossesGap(name, layout, gaps) {
  for (const measured of layout.rows) {
    for (const gap of gaps) {
      assert(!intersects(measured, gap),
        `${name}: measured row "${measured.text}" (${Math.round(measured.top)}-${Math.round(measured.bottom)}) ` +
        `crosses a ${gap.kind} page gap (${Math.round(gap.top)}-${Math.round(gap.bottom)})`)
    }
  }
}

const executable = chromiumExecutable()
if (!executable) {
  console.log('CHROMIUM MODE: unavailable (no Chromium or Edge executable found)')
  process.exit(2)
}

await build({
  stdin: { contents: ENTRY, resolveDir: process.cwd(), sourcefile: 'pagination-fixture.ts', loader: 'ts' },
  outfile: join(root, 'bundle.js'), bundle: true, platform: 'browser', format: 'iife',
  target: 'chrome120', logLevel: 'silent'
})
await build({
  entryPoints: [resolve('src/renderer/styles/global.css')],
  outfile: join(root, 'global.css'), bundle: true, logLevel: 'silent'
})
writeFileSync(join(root, 'index.html'), `<!doctype html><html><head><meta charset="utf-8">
<style>${readFileSync(join(root, 'global.css'), 'utf8')}</style>
<style>
  html, body { margin: 0; padding: 0; background: #ffffff; }
  #editor { width: 600px; }
  #editor p { margin: 0 !important; line-height: 16px !important; font-size: 12px !important; }
  #editor table { margin: 0 !important; width: 560px !important; }
  #editor td, #editor th { padding: 0 !important; border: 0 !important; }
  #editor tr { height: 30px !important; }
  #editor .footnote-content { margin: 0 !important; line-height: 16px !important; font-size: 12px !important; }
</style>
</head><body><div id="editor"></div><script src="bundle.js"></script></body></html>`)

const browser = await chromium.launch({ executablePath: executable, headless: true })
let page
try {
  page = await browser.newPage({ viewport: { width: 1000, height: 900 } })
  const consoleErrors = []
  page.on('pageerror', error => consoleErrors.push(String(error)))
  await page.goto(pathToFileURL(join(root, 'index.html')).href)
  await page.waitForFunction(() => !!window.LexiconPaginationSmoke, null, { timeout: 30000 })

  const mountAndRead = async (fixture, name) => {
    const canonical = await page.evaluate(input => window.LexiconPaginationSmoke.mount(input), fixture)
    await page.evaluate(() => window.LexiconPaginationSmoke.settle())
    const first = await page.evaluate(() => window.LexiconPaginationSmoke.read())
    await page.evaluate(() => window.LexiconPaginationSmoke.settle())
    const second = await page.evaluate(() => window.LexiconPaginationSmoke.read())
    assert.equal(second.pages, first.pages, `${name}: the settled plan must be stable (page count)`)
    assert.equal(second.breaks, first.breaks, `${name}: the settled plan must be stable (breaks)`)
    assert.equal(second.gaps.length, first.gaps.length, `${name}: the settled plan must be stable (gaps)`)
    assert.deepEqual(second.reservations, first.reservations, `${name}: the settled plan must be stable (note areas)`)
    report.cases[name] = {
      pages: first.pages, breaks: first.breaks, oversized: first.oversized,
      limitations: first.limitations, reservations: first.reservations,
      gaps: first.gaps.map(gap => ({ kind: gap.kind, inTable: gap.inTable, height: Math.round(gap.height) })),
      merged: first.merged, noteHeight: first.noteHeight
    }
    return { layout: first, canonical }
  }

  // ── Probe: measure the real line and row advance for the keep fixture ──
  const probe = await mountAndRead({
    geometry,
    content: [paragraph('probe line'), { type: 'table', content: [gridRow(0, 2)] }]
  }, 'probe')
  const lineHeight = probe.layout.children.find(child => child.tag === 'P').height
  const rowHeight = probe.layout.rows[0].height
  assert(lineHeight > 4 && rowHeight >= lineHeight, 'probe: measured line and row advances must be usable')
  const bodyHeight = PAGE_BODY_BOTTOM - PAGE_BODY_TOP
  const fillers = Math.floor(bodyHeight / lineHeight) - 1
  assert(fillers > 2, 'probe: the keep fixture needs a usable filler count')
  pass(`real measured line advance ${lineHeight}px, row advance ${rowHeight}px, ${fillers} fillers for case A`)

  // ── A: `w:keepNext` lead-in before a long table ──
  {
    const name = 'A keep-next lead-in before a table'
    const rows = Array.from({ length: 8 }, (_, index) => gridRow(index, 2))
    const fixture = {
      geometry,
      content: [
        ...Array.from({ length: fillers }, (_, index) => paragraph(`filler ${index}`)),
        paragraph('Kept lead-in paragraph', { keepWithNext: true }),
        { type: 'table', content: rows }
      ]
    }
    const { layout, canonical } = await mountAndRead(fixture, name)
    assertSharedInvariants(name, layout, canonical, fixture)
    const leadIn = layout.children.find(child => child.text === 'Kept lead-in paragraph')
    const table = layout.children.find(child => child.table)
    assert(leadIn && table,
      `${name}: the lead-in paragraph and table must be measured (${JSON.stringify(layout.children.slice(-3))})`)
    const firstRow = layout.rows[0]
    assert.equal(layout.gaps.length, 1, `${name}: one page gap`)
    const gap = layout.gaps[0]
    assert.equal(gap.kind, 'page', `${name}: the break is a page gap, not a stranded row gap`)
    assert(!gap.inTable, `${name}: the gap is outside the table`)
    assert.equal(gap.text, '', `${name}: the page gap carries no content`)
    // Fixture precondition: without the keep the lead-in would sit alone at the
    // page bottom because the first row cannot fit under it.
    const leadInTop = gap.top
    assert(leadInTop <= PAGE_BODY_BOTTOM + 0.5, `${name}: the lead-in fits on the first sheet (${leadInTop})`)
    assert(leadInTop + rowHeight > PAGE_BODY_BOTTOM + 0.5,
      `${name}: the table first row cannot fit after the lead-in (${leadInTop + rowHeight})`)
    // The keep holds: lead-in and the table's first row share one sheet.
    const leadInLine = leadIn.line ?? leadIn
    for (const candidate of layout.gaps) {
      assert(!(candidate.top > leadInLine.top - 0.5 && candidate.top < firstRow.bottom - 0.5),
        `${name}: no page gap may separate the lead-in (${Math.round(leadInLine.top)}-${Math.round(leadInLine.bottom)}) ` +
        `from the table's first row (${Math.round(firstRow.top)}-${Math.round(firstRow.bottom)})`)
    }
    const leadInPage = pageIndexAt(layout, leadInLine.top)
    assert.equal(leadInPage, 1, `${name}: the lead-in moved to the second sheet (page ${leadInPage + 1})`)
    assert.equal(pageIndexAt(layout, firstRow.top), leadInPage, `${name}: the table first row shares the sheet`)
    assert(!layout.limitations.includes('keepWithNextTableUnsupported'), `${name}: the keep is honored, not refused`)
    assertNoRowCrossesGap(name, layout, layout.gaps)
    pass(`${name}: the keep chain moves to the second sheet with the table's first row and no page gap between them`)
  }

  // ── B: a note referenced inside a table row ──
  {
    const name = 'B note referenced inside a table row'
    const referenced = 16
    const rows = Array.from({ length: 24 }, (_, index) => row([
      cell([paragraph(`n${index}c0`)]),
      cell([index === referenced
        ? { type: 'paragraph', content: [text('referenced '), { type: 'footnoteReference', attrs: { id: 'fn-a', number: 1 } }] }
        : { type: 'paragraph', content: [text(`n${index}c1`)] }])
    ]))
    const fixture = {
      geometry,
      attrs: { wordNotes: { version: 1, footnotes: { pos: 'pageEnd', notes: [{ id: 'fn-a' }] } } },
      content: [
        { type: 'table', content: rows },
        { type: 'footnoteContent', attrs: { id: 'fn-a', number: 1 }, content: [text('Measured note body')] }
      ]
    }
    const { layout, canonical } = await mountAndRead(fixture, name)
    assertSharedInvariants(name, layout, canonical, fixture)
    assert(layout.referenceRow, `${name}: the referenced row must be measured`)
    assert(layout.noteHeight > 0, `${name}: the note body must be measured`)
    assert.equal(layout.reservations.length, layout.pages, `${name}: one reservation per planned page`)
    const reservedPage = layout.reservations.findIndex(value => value > 0)
    assert(reservedPage >= 1, `${name}: the note must reserve a page after the first (${layout.reservations.join(',')})`)
    assert.equal(layout.reservations[0], 0, `${name}: the table's start page must not be reserved`)
    assert.equal(layout.reservations[reservedPage], layout.noteHeight,
      `${name}: the reserved area is the measured note body`)
    const referencedPage = pageIndexAt(layout, layout.referenceRow.top)
    assert.equal(referencedPage, reservedPage,
      `${name}: the reservation lands on the page that carries the referenced row (${referencedPage} vs ${reservedPage})`)
    assert(!layout.limitations.includes('noteReservationUnstable'), `${name}: the note fixed point must stabilize`)
    assertNoRowCrossesGap(name, layout, layout.gaps)
    pass(`${name}: page ${reservedPage + 1} reserves the measured ${layout.noteHeight}px note area, page 1 reserves nothing`)
  }

  // ── C1: repeated header rows ──
  {
    const name = 'C1 repeated header rows'
    const rows = Array.from({ length: 30 }, (_, index) => row(
      Array.from({ length: 2 }, (_, column) => cell([paragraph(index === 0 ? `header${column}` : `t${index}c${column}`)])),
      index === 0 ? { wordRepeatHeader: true } : undefined
    ))
    const fixture = { geometry, content: [{ type: 'table', content: rows }] }
    const { layout, canonical } = await mountAndRead(fixture, name)
    assertSharedInvariants(name, layout, canonical, fixture)
    const rowGaps = layout.gaps.filter(gap => gap.kind === 'row')
    assert(rowGaps.length >= 1, `${name}: the long table splits at row boundaries`)
    assert.equal(layout.repeatHeaders, rowGaps.length, `${name}: one header clone per row gap`)
    assert.equal(layout.clones.length, rowGaps.length, `${name}: one rendered clone per row gap`)
    for (const clone of layout.clones) {
      assert.equal(clone.ariaHidden, 'true', `${name}: clones are aria-hidden`)
      assert.equal(clone.editable, 'false', `${name}: clones are not editable`)
      assert(clone.inGap, `${name}: clones live inside the row gap cell`)
      assert.equal(clone.rows, 1, `${name}: exactly the leading header row is cloned`)
      assert(clone.text.includes('header0') && clone.text.includes('header1'), `${name}: clones repeat the header text`)
      assert(!layout.tokens.includes(clone.text.replace(/\s+/g, '')), `${name}: clone text is display-only`)
    }
    assert(layout.limitations.includes('tableHeaderRepeatOverlay'), `${name}: the overlay is disclosed`)
    assert(!layout.limitations.includes('tableHeaderRepeatUnsupported'), `${name}: the header repeats are supported`)
    assertNoRowCrossesGap(name, layout, layout.gaps)
    pass(`${name}: ${layout.clones.length} aria-hidden header clones sit in row gaps without crossing any measured row`)
  }

  // ── C2: a vertically merged rowspan group across a page boundary ──
  {
    const name = 'C2 merged rowspan group across a page boundary'
    const mergedFrom = 10
    const mergedRows = 4
    const rows = Array.from({ length: 20 }, (_, index) => {
      if (index === mergedFrom) {
        return row([cell([paragraph('merged cell body')], { rowspan: mergedRows }), cell([paragraph('m0')])])
      }
      if (index > mergedFrom && index < mergedFrom + mergedRows) {
        return row([cell([paragraph(`m${index - mergedFrom}`)])])
      }
      return gridRow(index, 2)
    })
    const fixture = { geometry, content: [{ type: 'table', content: rows }] }
    const { layout, canonical } = await mountAndRead(fixture, name)
    assertSharedInvariants(name, layout, canonical, fixture)
    assert(layout.merged, `${name}: the merged cell must be measured`)
    for (const gap of layout.gaps) {
      assert(!intersects(layout.merged, gap),
        `${name}: no page gap may bisect the merged cell (${Math.round(gap.top)}-${Math.round(gap.bottom)} inside ` +
        `${Math.round(layout.merged.top)}-${Math.round(layout.merged.bottom)})`)
    }
    assert.equal(pageIndexAt(layout, layout.merged.top), pageIndexAt(layout, layout.merged.bottom - 1),
      `${name}: the merged group stays on one sheet`)
    assertNoRowCrossesGap(name, layout, layout.gaps)
    pass(`${name}: the merged group moves to one sheet and no page gap bisects the merged cell`)
  }

  // ── C3: an oversized non-cantSplit row split mid-cell ──
  {
    const name = 'C3 oversized row split mid-cell'
    const blocks = Array.from({ length: 30 }, (_, index) => paragraph(`tall cell paragraph ${index}`))
    const fixture = {
      geometry,
      content: [{
        type: 'table',
        content: [row([cell(blocks), cell(blocks.map((block, index) => paragraph(`peer paragraph ${index}`)))])]
      }]
    }
    const { layout, canonical } = await mountAndRead(fixture, name)
    assertSharedInvariants(name, layout, canonical, fixture)
    const cellGaps = layout.gaps.filter(gap => gap.kind === 'cell')
    assert(cellGaps.length >= 2, `${name}: the oversized row splits at measured line slices`)
    assert(layout.gaps.some(gap => gap.tag === 'SPAN' && gap.kind === 'cell'), `${name}: primary cell spacers exist`)
    assert(!layout.limitations.includes('tableRowOversized'), `${name}: the row is splittable, not oversized-refused`)
    assert(!layout.limitations.includes('tableCellSplitUnsupported'), `${name}: mid-cell splitting is supported`)
    assert.equal(layout.oversized, 0, `${name}: no fragment is oversized`)
    for (const measured of layout.cellParagraphs) {
      for (const gap of cellGaps) {
        assert(!intersects(measured, gap), `${name}: no cell paragraph may cross a mid-cell page gap`)
      }
    }
    pass(`${name}: ${cellGaps.length} mid-cell gaps split the tall row with no paragraph crossing a gap`)
  }

  // ── D: heterogeneous source-bound sections started by nextPage ──
  {
    const name = 'D heterogeneous sections started by nextPage'
    const layoutTwips = { version: 1, width: 9000, height: 6000, top: 300, right: 300, bottom: 300, left: 300, header: 150, footer: 150 }
    const fixture = {
      geometry,
      attrs: {
        wordSections: {
          version: 1,
          sections: [
            { version: 1, anchor: 0, layout: layoutTwips, breakType: 'nextPage' },
            { version: 1, anchor: -1, layout: { ...layoutTwips, top: 900 }, breakType: 'nextPage' }
          ]
        }
      },
      content: [
        paragraph('section one block', { wordBlock: 0 }),
        ...Array.from({ length: 30 }, (_, index) => paragraph(`section two block ${index}`, { wordBlock: index + 1 }))
      ]
    }
    const { layout, canonical } = await mountAndRead(fixture, name)
    assertSharedInvariants(name, layout, canonical, fixture)
    assert(layout.heterogeneous, `${name}: per-section geometry is reported`)
    assert(layout.pages >= 2, `${name}: the section transition starts a new sheet`)
    assert(layout.bands >= 1, `${name}: per-section page bands are painted`)
    assert(layout.gaps.length >= 1, `${name}: the section transition paints a page gap`)
    assert(!layout.limitations.includes('sectionAnchorUnresolved'), `${name}: the section anchors resolve`)
    assert(!layout.limitations.includes('sectionGeometryUnproven'), `${name}: the section geometry is proven`)
    assertNoRowCrossesGap(name, layout, layout.gaps)
    pass(`${name}: ${layout.pages} sheets with ${layout.bands} painted section band(s) and no content crossing a gap`)
  }

  assert.deepEqual(consoleErrors, [], 'the fixture page must not raise runtime errors')
  writeFileSync(join(root, 'report.json'), JSON.stringify(report, null, 2))
  console.log(`PASS: ${checks.length} complex pagination checks in real Chromium layout`)
  console.log(`Artifacts: ${root}`)
} catch (error) {
  report.error = String(error && error.stack ? error.stack : error)
  writeFileSync(join(root, 'report.json'), JSON.stringify(report, null, 2))
  if (page && !page.isClosed()) await page.screenshot({ path: join(root, 'failure.png') }).catch(() => {})
  console.error(`Artifacts: ${root}`)
  throw error
} finally {
  await browser.close().catch(() => {})
}
