// Bounded mixed-stop native proof, not release or migration-closure validation.
import { _electron } from 'playwright-core'
import { execFileSync } from 'node:child_process'
import AdmZip from 'adm-zip'
import assert from 'node:assert/strict'
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { closeTestElectronWithoutSaving } from './test-electron-close.mjs'
import { assertHeavyTabInk, assertUnderscoreTabInk } from './test-body-tab-ink.mjs'

const heavy = process.argv.includes('--heavy')
const patterns = process.argv.includes('--patterns')
const clear = process.argv.includes('--clear')
const decimal = process.argv.includes('--decimal')
const barMode = process.argv.includes('--bar')
const defaults = process.argv.includes('--defaults') || decimal
let decimalSeparator = null
if (decimal) {
  assert.equal(process.platform, 'win32', 'Decimal native proof requires a verified Windows regional profile')
  const regional = execFileSync(join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'reg.exe'),
    ['query', 'HKCU\\Control Panel\\International', '/v', 'sDecimal'], { encoding: 'utf8', timeout: 5000 })
  decimalSeparator = regional.match(/^\s*sDecimal\s+REG_SZ\s+([.,])\s*$/m)?.[1] ?? null
  assert(decimalSeparator, 'The actual system decimal separator is not a proven dot or comma')
}
const middleText = decimal ? `12${decimalSeparator}34` : 'Center'
const sourceText = `BeforeLeft${middleText}Right`
const editedText = `PriorLeft${middleText}Right`
const inherited = process.argv.includes('--inherited') || clear || defaults
const underscore = process.argv.includes('--underscore') || inherited
const dot = process.argv.includes('--dot') || patterns || underscore || heavy
if (heavy) mkdirSync(resolve('tmp'), { recursive: true })
const root = mkdtempSync(join(heavy ? resolve('tmp') : tmpdir(), heavy ? 'body-heavy-tabs-' : barMode ? 'lexicon-body-bar-tabs-' : decimal ? 'lexicon-body-decimal-tabs-' : defaults ? 'lexicon-body-default-tabs-' : clear ? 'lexicon-body-clear-tabs-' : inherited ? 'lexicon-body-inherited-tabs-' : underscore ? 'lexicon-body-underscore-leaders-' : patterns ? 'lexicon-body-pattern-leaders-'
  : dot ? 'lexicon-body-dot-leaders-' : 'lexicon-mixed-body-tabs-'))
const report = { artifacts: root, checks: [] }
const pass = text => { report.checks.push(text); console.log(`PASS: ${text}`) }
const stops = [[96, 'left', heavy ? 'heavy' : underscore ? 'underscore' : patterns ? 'hyphen' : dot ? 'dot' : undefined],
  [288, decimal ? 'decimal' : 'center', heavy ? 'heavy' : underscore ? 'underscore' : patterns ? 'middleDot' : dot ? 'dot' : undefined],
  [480, 'right', heavy ? 'heavy' : underscore ? 'underscore' : undefined],
  [defaults ? 512 : 576, 'left', defaults ? undefined : underscore ? 'middleDot' : patterns ? 'middleDot' : dot ? 'dot' : undefined]]
const leaderKinds = stops.map(([, , leader]) => leader ?? null)
function fixture(name, definitions, pieces, styled = false, direct = true) {
  const zip = new AdmZip()
  const directDefinitions = direct ? (styled ? [definitions[1]] : [...definitions]) : []
  if (styled && clear) directDefinitions.push([192, 'clear'])
  zip.addFile('[Content_Types].xml', Buffer.from(
    '<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">' +
    '<Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>' +
    '<Default Extension="xml" ContentType="application/xml"/>' +
    '<Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/>' +
    (styled ? '<Override PartName="/word/styles.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.styles+xml"/>' : '') +
    (styled && defaults ? '<Override PartName="/word/settings.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.settings+xml"/>' : '') + '</Types>'))
  zip.addFile('_rels/.rels', Buffer.from(
    '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">' +
    '<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="word/document.xml"/></Relationships>'))
  zip.addFile('word/document.xml', Buffer.from(
    '<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:body>' +
    '<w:p w:rsidR="00112233"><w:pPr>' + (styled ? '<w:pStyle w:val="InheritedTabs"/>' : '') +
    (directDefinitions.length ? '<w:tabs>' + directDefinitions.map(([px, kind, leader]) =>
      `<w:tab w:val="${kind}" w:pos="${px * 15}"${leader ? ` w:leader="${leader}"` : ''}/>`).join('') + '</w:tabs>' : '') +
    '<w:spacing w:after="240"/></w:pPr>' +
    '<w:r><w:rPr><w:rFonts w:ascii="Arial" w:hAnsi="Arial"/><w:b/><w:sz w:val="24"/></w:rPr>' +
    pieces.map(text => `<w:t>${text}</w:t>`).join('<w:tab/>') +
    '</w:r></w:p><w:sectPr><w:pgSz w:w="12240" w:h="15840"/>' +
    '<w:pgMar w:top="1440" w:right="1440" w:bottom="1440" w:left="1440"/></w:sectPr></w:body></w:document>'))
  if (styled) {
    const tab = ([px, kind, leader]) => `<w:tab w:val="${kind}" w:pos="${px * 15}"${leader ? ` w:leader="${leader}"` : ''}/>`
    zip.addFile('word/_rels/document.xml.rels', Buffer.from(
      '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">' +
      '<Relationship Id="styles" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/styles" Target="styles.xml"/>' +
      (defaults ? '<Relationship Id="settings" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/settings" Target="settings.xml"/>' : '') +
      '</Relationships>'))
    if (defaults) zip.addFile('word/settings.xml', Buffer.from(
      '<w:settings xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:defaultTabStop w:val="960"/></w:settings>'))
    zip.addFile('word/styles.xml', Buffer.from('<w:styles xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">' +
      `<w:docDefaults><w:pPrDefault><w:pPr><w:tabs>${clear ? tab([72, 'left', 'dot']) : ''}${tab(definitions[0])}</w:tabs></w:pPr></w:pPrDefault></w:docDefaults>` +
      `<w:style w:type="paragraph" w:default="1" w:styleId="Normal"><w:name w:val="Normal"/><w:pPr><w:tabs>${tab([288, decimal ? 'decimal' : 'center', 'dot'])}</w:tabs></w:pPr></w:style>` +
      `<w:style w:type="paragraph" w:styleId="TabBase"><w:name w:val="Tab base"/><w:basedOn w:val="Normal"/><w:pPr><w:tabs>${clear ? tab([192, 'left', 'underscore']) : ''}${tab(definitions[2])}</w:tabs></w:pPr></w:style>` +
      `<w:style w:type="paragraph" w:styleId="InheritedTabs"><w:name w:val="Inherited tabs"/><w:basedOn w:val="TabBase"/><w:pPr><w:tabs>${clear ? tab([72, 'clear']) : ''}${defaults ? '' : tab(definitions[3])}</w:tabs></w:pPr></w:style>` +
      '</w:styles>'))
  }
  zip.addFile('customXml/item1.xml', Buffer.from('<retained>Unrelated package data</retained>'))
  const path = join(root, `${name}.docx`)
  zip.writeZip(path)
  return path
}
const source = fixture('mixed-known-stops', stops, ['Before', 'Left', middleText, 'Right'], inherited)
const inheritedRefusals = []
if (inherited) {
  for (const kind of ['missing-style', 'unbound-styles-part', 'inherited-indent', 'inherited-numbering', 'inherited-heading', 'multiple-columns',
    ...(clear ? ['cleared-all-with-invalid-defaults'] : [])]) {
    const candidate = new AdmZip(readFileSync(source))
    if (kind === 'missing-style') {
      candidate.updateFile('word/document.xml', Buffer.from(candidate.readAsText('word/document.xml')
        .replace('<w:pStyle w:val="InheritedTabs"/>', '<w:pStyle w:val="MissingStyle"/>')))
    } else if (kind === 'unbound-styles-part') {
      candidate.deleteFile('word/_rels/document.xml.rels')
    } else if (kind === 'cleared-all-with-invalid-defaults') {
      candidate.updateFile('word/document.xml', Buffer.from(candidate.readAsText('word/document.xml')
        .replace(/<w:tabs>[\s\S]*?<\/w:tabs>/, '<w:tabs>' +
          [96, 192, 288, 480, 576].map(px => `<w:tab w:val="clear" w:pos="${px * 15}"/>`).join('') + '</w:tabs>')))
      candidate.addFile('word/settings.xml', Buffer.from(
        '<w:settings xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:defaultTabStop w:val="0"/></w:settings>'))
      candidate.updateFile('word/_rels/document.xml.rels', Buffer.from(candidate.readAsText('word/_rels/document.xml.rels')
        .replace('</Relationships>', '<Relationship Id="settings" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/settings" Target="settings.xml"/></Relationships>')))
      candidate.updateFile('[Content_Types].xml', Buffer.from(candidate.readAsText('[Content_Types].xml')
        .replace('</Types>', '<Override PartName="/word/settings.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.settings+xml"/></Types>')))
    } else if (kind === 'multiple-columns') {
      candidate.updateFile('word/document.xml', Buffer.from(candidate.readAsText('word/document.xml')
        .replace('</w:sectPr>', '<w:cols w:num="2"/></w:sectPr>')))
    } else {
      const property = kind === 'inherited-indent' ? '<w:ind w:left="720"/>'
        : kind === 'inherited-numbering' ? '<w:numPr><w:numId w:val="1"/></w:numPr>'
          : '<w:outlineLvl w:val="0"/>'
      const styles = candidate.readAsText('word/styles.xml')
      candidate.updateFile('word/styles.xml', Buffer.from(kind === 'inherited-numbering'
        ? styles.replace('<w:pPr><w:tabs>', `<w:pPr>${property}<w:tabs>`)
        : styles.replace('</w:tabs></w:pPr>', `</w:tabs>${property}</w:pPr>`)))
    }
    const path = join(root, `${kind}.docx`)
    candidate.writeZip(path)
    inheritedRefusals.push({ kind, path })
  }
}
const overlap = fixture('first-stop-cannot-fit',
  [[96, 'center', patterns ? 'hyphen' : dot ? 'dot' : undefined], [384, 'right']],
  ['Before', 'Unfitting trailing text'])
const overflow = fixture('right-edge-overflow',
  [[96, 'left', patterns ? 'middleDot' : dot ? 'dot' : undefined],
    [576, 'center', patterns ? 'hyphen' : dot ? 'dot' : undefined]],
  ['Before', 'Left', 'Long trailing segment'])
const unsupported = fixture('mixed-unknown-stop', [[96, 'left'], [288, 'right', 'wave']], ['Before', 'After'])
const unsupportedLeader = dot
  ? fixture('unsupported-leader', [[96, 'left', 'wave'], [288, 'center', 'dot']], ['Before', 'After']) : null
let app, page
async function launch(profile) {
  app = await _electron.launch({
    executablePath: resolve('node_modules/electron/dist/electron.exe'), args: [resolve('out/main/index.js')],
    env: { ...process.env, LEXICON_USER_DATA_DIR: join(root, profile) }, timeout: 60000
  })
  page = await app.firstWindow()
  await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].setSize(1680, 1000))
  await page.waitForFunction(() => document.querySelector('.tiptap')?.editor && window.wordapp?.file)
  // Keep unrelated AI ghost completions out of the isolated geometry proof.
  const reload = await page.evaluate(() => {
    const previous = localStorage.getItem('aw-inlineSuggestionsEnabled')
    localStorage.setItem('aw-inlineSuggestionsEnabled', 'false')
    return previous !== 'false'
  })
  if (reload) {
    await page.reload()
    await page.waitForFunction(() => document.querySelector('.tiptap')?.editor && window.wordapp?.file)
  }
  // The default-open agent dock selects the slim toolbar, hiding tab controls.
  // Close it through the real UI, rather than mutating application state.
  const workspace = page.getByText('Agent Workspace', { exact: true })
  if (await workspace.isVisible()) await workspace.locator('..').locator('..').getByRole('button').last().click()
}
async function stop() {
  if (app) { await closeTestElectronWithoutSaving(app); app = undefined }
}
async function open(path, count) {
  await app.evaluate(({ dialog }, path) => { dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [path] }) }, path)
  await page.getByRole('button', { name: 'Open Document', exact: true }).click()
  await page.waitForFunction(({ path, count }) => {
    const editor = document.querySelector('.tiptap')?.editor
    let tabs = 0
    editor?.state.doc.descendants(node => { if (node.type.name === 'wordTab') tabs++ })
    return document.body.innerText.includes(path) && editor?.getJSON().attrs.wordSections && tabs === count
  }, { path, count })
  const workspace = page.getByText('Agent Workspace', { exact: true })
  if (await workspace.isVisible()) await workspace.locator('..').locator('..').getByRole('button').last().click()
  await page.getByRole('button', { name: /^Insert tab at (?:explicit stop|next Word stop)$/ }).waitFor()
}
const model = () => page.evaluate(() => document.querySelector('.tiptap').editor.getJSON())
const canonicalHtml = () => page.evaluate(() => document.querySelector('.tiptap').editor.getHTML())
function paragraph(snapshot, count, text) {
  assert.equal(snapshot.content.length, 1)
  assert.equal(snapshot.content[0].type, 'paragraph')
  assert.equal(snapshot.content[0].content.filter(node => node.type === 'wordTab').length, count)
  assert.equal(snapshot.content[0].content.map(node => node.text ?? '').join(''), text)
  for (const node of snapshot.content[0].content.filter(node => node.type === 'wordTab')) {
    assert(!node.attrs || Object.keys(node.attrs).length === 0)
  }
}
async function saveAs(path) {
  await app.evaluate(({ dialog }, path) => { dialog.showSaveDialog = async () => ({ canceled: false, filePath: path }) }, path)
  await page.getByText('File', { exact: true }).click()
  await page.getByRole('menuitem', { name: /^Save As\b/ }).click()
  await page.waitForFunction(path => document.body.innerText.includes(path), path)
  return new AdmZip(readFileSync(path))
}
function positions({ preview, tail = false, tailStop = 576, decimalText = null }) {
  const p = document.querySelector(preview
    ? '.lexicon-page-content .lexicon-page-flow p[data-word-format]' : '.tiptap p[data-word-format]')
  if (!p) return false
  const rect = p.getBoundingClientRect()
  const targets = [['Left', 'left', 96], [decimalText || 'Center', decimalText ? 'decimal' : 'center', 288], ['Right', 'right', 480]]
  if (tail) targets.push(['Tail', 'left', tailStop])
  return targets.every(([word, kind, expected]) => {
    const walker = document.createTreeWalker(p, NodeFilter.SHOW_TEXT)
    while (walker.nextNode()) {
      const at = walker.currentNode.textContent.indexOf(word)
      if (at < 0) continue
      const range = document.createRange()
      const anchor = kind === 'decimal' ? at + word.search(/[.,]/) : at
      range.setStart(walker.currentNode, anchor); range.setEnd(walker.currentNode, kind === 'decimal' ? anchor + 1 : at + word.length)
      const r = range.getBoundingClientRect()
      const point = kind === 'center' ? (r.left + r.right) / 2 : kind === 'decimal' ? r.left : r[kind]
      return Math.abs((point - rect.left) / (rect.width / 624) - expected) <= 1.5
    }
    return false
  })
}
function implicitPosition({ beforeText, followingText, intervalPx, preview = false }) {
  const p = document.querySelector(preview ? '.lexicon-page-content .lexicon-page-flow p' : '.tiptap p')
  if (!p) return false
  const rect = p.getBoundingClientRect(), scale = rect.width / 624
  const bounds = word => {
    const walker = document.createTreeWalker(p, NodeFilter.SHOW_TEXT)
    while (walker.nextNode()) {
      const at = walker.currentNode.textContent.indexOf(word)
      if (at < 0) continue
      const range = document.createRange()
      range.setStart(walker.currentNode, at); range.setEnd(walker.currentNode, at + word.length)
      return range.getBoundingClientRect()
    }
    return null
  }
  const before = bounds(beforeText), after = bounds(followingText)
  if (!before || !after) return false
  const advance = (before.right - rect.left) / scale
  const expected = (Math.floor(advance / intervalPx) + 1) * intervalPx
  const span = p.querySelector('[data-word-tab="true"]')
  return span && !span.hasAttribute('data-word-body-tab-leader') &&
    Math.abs((after.left - rect.left) / scale - expected) <= 1.5 &&
    Math.abs(Number(span.getAttribute('data-word-body-tab-stop')) - expected) <= 0.5
}
function decimalPosition({ text, separator, expected = 288, preview = false }) {
  const p = document.querySelector(preview ? '.lexicon-page-content .lexicon-page-flow p' : '.tiptap p')
  if (!p) return false
  const box = p.getBoundingClientRect(), scale = box.width / 624
  const walker = document.createTreeWalker(p, NodeFilter.SHOW_TEXT)
  while (walker.nextNode()) {
    const at = walker.currentNode.textContent.indexOf(text)
    if (at < 0) continue
    const offset = at + text.indexOf(separator)
    if (offset < at) return false
    const range = document.createRange()
    range.setStart(walker.currentNode, offset); range.setEnd(walker.currentNode, offset + separator.length)
    const span = p.querySelector('[data-word-tab="true"]')
    return span && Math.abs((range.getBoundingClientRect().left - box.left) / scale - expected) <= 1.5 &&
      Math.abs(Number(span.getAttribute('data-word-body-tab-stop')) - expected) <= 0.5
  }
  return false
}
function leaderPaint({ preview, tail = false, kinds }) {
  const p = document.querySelector(preview
    ? '.lexicon-page-content .lexicon-page-flow p[data-word-format]' : '.tiptap p[data-word-format]')
  if (!p) return false
  const spans = Array.from(p.querySelectorAll('span[data-word-tab="true"]'))
  const walker = document.createTreeWalker(p, NodeFilter.SHOW_TEXT)
  const referenceNodes = []
  while (walker.nextNode()) if (/[A-Za-z]/.test(walker.currentNode.textContent)) {
    referenceNodes.push(walker.currentNode)
  }
  const scale = p.getBoundingClientRect().width / 624
  window.__dotLeaderPaintDiagnostics = []
  return spans.length === (tail ? 4 : 3) && spans.every((span, index) => {
    const expected = kinds[index]
    if (!expected) return !span.hasAttribute('data-word-body-tab-leader')
    if (span.getAttribute('data-word-body-tab-leader') !== expected) return false
    if (expected === 'heavy') {
      const run = span.querySelector('[data-word-body-tab-leader-run]')
      const css = run ? getComputedStyle(run) : getComputedStyle(span, '::after')
      return Number(span.getAttribute('data-word-body-tab-leader-glyphs')) === 0 &&
        (preview ? run?.textContent === '' : span.getAttribute('data-word-body-tab-leader-text') === '') &&
        css.position === 'absolute' && css.height === '2px' && css.bottom === '0px' &&
        span.getBoundingClientRect().width > 0 && getComputedStyle(span).overflowX === 'hidden'
    }
    const glyph = { dot: '.', hyphen: '-', middleDot: '\u00b7', underscore: '_' }[expected]
    if (!glyph) return false
    const count = Number(span.getAttribute('data-word-body-tab-leader-glyphs'))
    const run = span.querySelector('[data-word-body-tab-leader-run]')
    const text = preview ? run?.textContent : span.getAttribute('data-word-body-tab-leader-text')
    if (!(count > 0) || text !== glyph.repeat(count) || span.getBoundingClientRect().width <= 0) return false
    const style = getComputedStyle(span)
    if (style.overflowX !== 'hidden' || style.position !== 'relative') return false
    const fontKeys = ['fontStyle', 'fontWeight', 'fontSize', 'fontFamily', 'fontStretch', 'fontVariantCaps']
    const matching = referenceNodes.filter(node =>
      fontKeys.every(key => getComputedStyle(node.parentElement)[key] === style[key]))
    const referenceNode = matching.find(node =>
      span.compareDocumentPosition(node) & Node.DOCUMENT_POSITION_FOLLOWING) ?? matching[0]
    if (!referenceNode) return false
    const referenceRange = document.createRange()
    referenceRange.selectNodeContents(referenceNode)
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
      for (const key of ['font', ...fontKeys, 'lineHeight', 'letterSpacing', 'fontKerning', 'fontFeatureSettings',
        'fontVariationSettings', 'fontVariantCaps', 'fontStretch']) probe.style[key] = css[key]
      probe.textContent = glyph
      document.body.append(probe)
      try {
        const range = document.createRange()
        range.selectNodeContents(probe)
        const rect = range.getBoundingClientRect()
        const origin = probe.getBoundingClientRect()
        const offset = parseFloat(css.top)
        top = span.getBoundingClientRect().top + (offset + rect.top - origin.top) * scale
        bottom = span.getBoundingClientRect().top + (offset + rect.bottom - origin.top) * scale
      } finally { probe.remove() }
    }
    const baselineErrorPx = Math.max(Math.abs(top - reference.top), Math.abs(bottom - reference.bottom)) / scale
    window.__dotLeaderPaintDiagnostics.push({ index, baselineErrorPx, count })
    if (!(baselineErrorPx <= 0.75)) return false
    return preview ? getComputedStyle(run).position === 'absolute'
      : getComputedStyle(span, '::after').content === `"${text}"` && !/\.\.\./.test(span.textContent)
  })
}
async function refusal(path, count, profile) {
  await stop(); await launch(profile); await open(path, count)
  const before = await model()
  const beforeHtml = await canonicalHtml()
  await page.getByRole('button', { name: 'Print Preview', exact: true }).click()
  await page.waitForFunction(() => Array.from(document.querySelectorAll('#lexicon-print-pages > .MuiTypography-root'))
    .some(element => /tab/i.test(element.textContent) && /stop|fit|overflow|overlap/i.test(element.textContent) &&
      !/calculating|TypeError|ReferenceError|cannot read|undefined|not a function/i.test(element.textContent)))
  assert(await page.getByRole('button', { name: 'Export PDF', exact: true }).isDisabled())
  assert.deepEqual(await model(), before)
  assert.equal(await canonicalHtml(), beforeHtml)
  assert(!/\.\.\./.test(beforeHtml))
}
function barPositions({ expected, tabs = 0, preview = false }) {
  const p = document.querySelector(preview ? '.lexicon-page-content .lexicon-page-flow p' : '.tiptap p')
  if (!p || p.querySelectorAll('[data-word-tab="true"]').length !== tabs) return false
  const rules = [...p.querySelectorAll('[data-word-body-tab-bar]')]
  const box = p.getBoundingClientRect(), scale = box.width / 624
  return rules.length === expected.length && rules.every((rule, index) => {
    const r = rule.getBoundingClientRect()
    return Number(rule.getAttribute('data-word-body-tab-bar')) === expected[index] &&
      Math.abs((r.left - box.left) / scale - expected[index]) <= 0.75 &&
      Math.abs(r.width / scale - 1) <= 0.1 && Math.abs(r.height - box.height) / scale <= 0.75
  })
}
async function barProof() {
  const plain = fixture('bar-only', [[192, 'bar']], ['Before'])
  await launch('bar-only-profile'); await open(plain, 0)
  await page.waitForFunction(barPositions, { expected: [192] })
  const before = await model(), beforeHtml = await canonicalHtml()
  paragraph(before, 0, 'Before')
  assert.equal(beforeHtml.includes('data-word-body-tab-bar'), false)
  const untouched = join(root, 'unchanged-bar-only.docx')
  await saveAs(untouched)
  assert(readFileSync(untouched).equals(readFileSync(plain)))
  pass('a source-owned bar-only paragraph paints a one-pixel live rule with no tab atom and exact no-op bytes')
  await page.getByRole('button', { name: 'Print Preview', exact: true }).click()
  await page.waitForFunction(barPositions, { expected: [192], preview: true })
  assert(await page.getByRole('button', { name: 'Export PDF', exact: true }).isEnabled())
  assert.deepEqual(await model(), before)
  assert.equal(await canonicalHtml(), beforeHtml)
  await page.screenshot({ path: join(root, 'preview-bar-only.png') })
  await page.getByRole('button', { name: 'Close (Esc)', exact: true }).click()
  pass('bar-only preview uses measured line height and leaves the canonical model and HTML unchanged')
  await page.evaluate(() => document.querySelector('.tiptap').editor.chain()
    .setTextSelection({ from: 1, to: 7 }).insertContent('Changed').run())
  const edited = join(root, 'edited-bar-only.docx')
  const editedZip = await saveAs(edited)
  assert.equal((editedZip.readAsText('word/document.xml').match(/<w:tab(?:\s|\/|>)/g) ?? []).length, 1)
  await stop(); await launch('bar-restart-profile'); await open(edited, 0)
  paragraph(await model(), 0, 'Changed')
  await page.waitForFunction(barPositions, { expected: [192] })
  pass('ordinary text edits save and restart with the native bar declaration and no generated run tab')
  await page.evaluate(() => {
    const editor = document.querySelector('.tiptap').editor
    editor.commands.setTextSelection(editor.state.doc.content.size - 1)
  })
  await page.getByRole('button', { name: 'Insert tab at next Word stop', exact: true }).click()
  await page.evaluate(() => document.querySelector('.tiptap').editor.commands.insertContent('Tail'))
  await page.waitForFunction(implicitPosition, { beforeText: 'Changed', followingText: 'Tail', intervalPx: 48 })
  await page.waitForFunction(barPositions, { expected: [192], tabs: 1 })
  const inserted = await model()
  paragraph(inserted, 1, 'ChangedTail')
  assert.deepEqual(inserted.content[0].attrs.wordParagraphFormat.tabs, [{ position: 2880, alignment: 'bar' }])
  const insertedPath = join(root, 'authored-tab-with-bar.docx')
  const insertedZip = await saveAs(insertedPath)
  assert.equal((insertedZip.readAsText('word/document.xml').match(/w:val="bar"/g) ?? []).length, 1)
  assert(!/w:val="left"/.test(insertedZip.readAsText('word/document.xml')))
  await stop(); await launch('bar-tab-restart-profile'); await open(insertedPath, 1)
  await page.waitForFunction(implicitPosition, { beforeText: 'Changed', followingText: 'Tail', intervalPx: 48 })
  await page.waitForFunction(barPositions, { expected: [192], tabs: 1 })
  pass('fresh insertion advances to the default grid, never the bar, and saves/restarts without a flattened target')
  for (const cleared of [false, true]) {
    const source = fixture(cleared ? 'cleared-bar' : 'inherited-bar', [[192, 'bar']], [cleared ? 'Cleared' : 'Inherited'])
    const zip = new AdmZip(readFileSync(source))
    zip.updateFile('word/document.xml', Buffer.from(zip.readAsText('word/document.xml')
      .replace('<w:pPr>', '<w:pPr><w:pStyle w:val="BarStyle"/>')
      .replace(/<w:tabs>[\s\S]*?<\/w:tabs>/, cleared ? '<w:tabs><w:tab w:val="clear" w:pos="2880"/></w:tabs>' : '')))
    zip.addFile('word/styles.xml', Buffer.from('<w:styles xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">' +
      '<w:style w:type="paragraph" w:styleId="BarStyle"><w:name w:val="Bar style"/><w:pPr><w:tabs>' +
      '<w:tab w:val="bar" w:pos="2880"/></w:tabs></w:pPr></w:style></w:styles>'))
    zip.updateFile('[Content_Types].xml', Buffer.from(zip.readAsText('[Content_Types].xml').replace('</Types>',
      '<Override PartName="/word/styles.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.styles+xml"/></Types>')))
    zip.addFile('word/_rels/document.xml.rels', Buffer.from('<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">' +
      '<Relationship Id="styles" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/styles" Target="styles.xml"/></Relationships>'))
    zip.writeZip(source)
    await stop(); await launch(cleared ? 'bar-clear-profile' : 'bar-inherited-profile'); await open(source, 0)
    await page.waitForFunction(barPositions, { expected: cleared ? [] : [192] })
    const captured = await model()
    assert.deepEqual(captured.content[0].attrs.wordStyleDisplay.bodyTabs.inheritedStops, [{ position: 2880, alignment: 'bar' }])
    await page.getByRole('button', { name: 'Print Preview', exact: true }).click()
    await page.waitForFunction(barPositions, { expected: cleared ? [] : [192], preview: true })
    assert(await page.getByRole('button', { name: 'Export PDF', exact: true }).isEnabled())
    await page.getByRole('button', { name: 'Close (Esc)', exact: true }).click()
    const saved = join(root, cleared ? 'saved-cleared-bar.docx' : 'saved-inherited-bar.docx')
    const savedZip = await saveAs(saved)
    assert.equal(savedZip.readAsText('word/styles.xml'), zip.readAsText('word/styles.xml'))
    assert.equal(savedZip.readAsText('word/document.xml'), zip.readAsText('word/document.xml'))
    pass(cleared ? 'a direct clear removes only the effective rule; inherited metadata and native parts remain intact'
      : 'an inherited bar paints in live and preview without becoming a direct stop or tab atom')
  }
  const outside = fixture('outside-bar', [[700, 'bar']], ['Outside'])
  await stop(); await launch('bar-outside-profile'); await open(outside, 0)
  await page.getByRole('button', { name: 'Print Preview', exact: true }).click()
  await page.waitForFunction(() => /body tab paragraph\(s\) refused/.test(document.querySelector('#lexicon-print-pages')?.textContent ?? ''))
  assert(await page.getByRole('button', { name: 'Export PDF', exact: true }).isDisabled())
  assert(await page.getByRole('button', { name: 'Print', exact: true }).isDisabled())
  pass('a bar outside the physical content box refuses printing rather than clipping or dropping its rule')
}
try {
  if (barMode) {
    await barProof()
  } else {
  await launch('supported-profile'); await open(source, 3)
  const original = readFileSync(source)
  const opened = await model()
  const directStops = opened.content[0].attrs.wordParagraphFormat.tabs
  let effectiveStops = directStops
  if (inherited) {
    const context = opened.content[0].attrs.wordStyleDisplay?.bodyTabs
    assert(context)
    assert.equal(context.stylesChecksum, opened.attrs.wordStyles.checksum)
    assert.equal(context.paragraphStyleId, 'InheritedTabs')
    assert.equal(directStops.length, clear ? 2 : 1)
    const combined = new Map(context.inheritedStops.map(stop => [stop.position, stop]))
    for (const stop of directStops) {
      if (stop.alignment === 'clear') combined.delete(stop.position)
      else combined.set(stop.position, stop)
    }
    effectiveStops = [...combined.values()].sort((a, b) => a.position - b.position)
    assert.equal(effectiveStops.length, defaults ? 3 : 4)
    if (defaults) {
      assert.equal(opened.attrs.wordBodyTabDefaults.intervalTwips, 960)
      assert.equal(opened.content[0].attrs.wordStyleDisplay.bodyTabDefaults.settingsChecksum,
        opened.attrs.wordBodyTabDefaults.settingsChecksum)
      assert(!effectiveStops.some(stop => stop.position === 512 * 15), 'Implicit grid stops must not be materialized')
    }
    if (clear) {
      assert(!context.inheritedStops.some(stop => stop.position === 72 * 15))
      assert(context.inheritedStops.some(stop => stop.position === 192 * 15))
      assert(!effectiveStops.some(stop => stop.position === 192 * 15))
    }
    writeFileSync(join(root, 'captured-model.json'), JSON.stringify(opened, null, 2))
  }
  if (dot) for (const [px, kind, leader] of defaults ? stops.slice(0, 3) : stops) {
    const stop = effectiveStops.find(stop => stop.position === px * 15)
    assert.equal(stop.alignment, kind)
    assert.equal(stop.leader ?? 'none', leader ?? 'none')
  }
  paragraph(opened, 3, sourceText)
  if (decimal) {
    assert.equal(opened.attrs.wordBodyTabDecimalProfile.separator, decimalSeparator)
    assert.equal(opened.content[0].attrs.wordStyleDisplay.bodyTabDecimal.profileId,
      opened.attrs.wordBodyTabDecimalProfile.profileId)
    report.decimalProfile = opened.attrs.wordBodyTabDecimalProfile
  }
  await page.waitForFunction(positions, { preview: false, decimalText: decimal ? middleText : null })
  if (dot) await page.waitForFunction(leaderPaint, { preview: false, kinds: leaderKinds })
  if (heavy) report.heavyLiveInk = await assertHeavyTabInk(page, '.tiptap span[data-word-tab="true"]')
  if (underscore) report.liveInk = await assertUnderscoreTabInk(page, '.tiptap span[data-word-tab="true"]')
  await page.screenshot({ path: join(root, 'live-mixed-stops.png') })
  // Capture after the initial measured frame, not during native-open identity
  // hydration. Preview must still preserve the complete model, including IDs.
  const before = await model()
  const beforeHtml = await canonicalHtml()
  paragraph(before, 3, sourceText)
  await page.getByRole('button', { name: 'Print Preview', exact: true }).click()
  await page.waitForFunction(positions, { preview: true, decimalText: decimal ? middleText : null })
  if (dot) await page.waitForFunction(leaderPaint, { preview: true, kinds: leaderKinds })
  if (heavy) report.heavyPreviewInk = await assertHeavyTabInk(page, '#lexicon-print-pages span[data-word-tab="true"]')
  if (underscore) report.previewInk = await assertUnderscoreTabInk(page, '#lexicon-print-pages span[data-word-tab="true"]')
  await page.screenshot({ path: join(root, 'preview-mixed-stops.png') })
  await page.getByRole('button', { name: 'Close (Esc)', exact: true }).click()
  assert.deepEqual(await model(), before)
  assert.equal(await canonicalHtml(), beforeHtml)
  assert(!/\.\.\./.test(beforeHtml))
  pass(`one paragraph uses actual left, ${decimal ? 'system-decimal' : 'center'} and right targets in live and preview without canonical mutation`)
  if (dot) pass('leaders visibly fill only selected gaps in live and preview without canonical HTML changes')
  const unchanged = join(root, 'unchanged-mixed.docx')
  await saveAs(unchanged)
  assert(readFileSync(unchanged).equals(original))
  pass('unchanged mixed-stop save preserves the exact original archive')
  await page.evaluate(() => {
    const editor = document.querySelector('.tiptap').editor
    editor.commands.setTextSelection({ from: 1, to: 7 }); editor.view.focus()
  })
  await page.keyboard.type('Prior')
  const edited = join(root, 'edited-mixed.docx')
  const zip = await saveAs(edited)
  const xml = zip.readAsText('word/document.xml')
  assert(xml.includes('Prior') && xml.includes('w:rsidR="00112233"') && xml.includes('w:after="240"'))
  for (const [px, kind, leader] of inherited ? [stops[1]] : stops) assert(xml.includes(
    `<w:tab w:val="${kind}" w:pos="${px * 15}"${leader ? ` w:leader="${leader}"` : ''}/>`))
  if (inherited) {
    const originalZip = new AdmZip(original)
    assert(zip.readFile('word/styles.xml').equals(originalZip.readFile('word/styles.xml')))
    assert(zip.readFile('word/_rels/document.xml.rels').equals(originalZip.readFile('word/_rels/document.xml.rels')))
    if (defaults) assert(zip.readFile('word/settings.xml').equals(originalZip.readFile('word/settings.xml')))
    assert.equal(xml.match(/<w:pPr>[\s\S]*?<\/w:pPr>/)?.[0],
      originalZip.readAsText('word/document.xml').match(/<w:pPr>[\s\S]*?<\/w:pPr>/)?.[0])
    assert.equal((xml.match(/<w:tab\s/g) ?? []).length, clear ? 2 : 1, 'Inherited stops must not be flattened into the paragraph')
  }
  assert(xml.includes('w:ascii="Arial"') && xml.includes('w:hAnsi="Arial"'))
  assert.equal(zip.readAsText('customXml/item1.xml'), new AdmZip(original).readAsText('customXml/item1.xml'))
  assert(readFileSync(source).equals(original))
  await stop(); await launch('supported-profile'); await open(edited, 3)
  paragraph(await model(), 3, editedText)
  await page.waitForFunction(positions, { preview: false, decimalText: decimal ? middleText : null })
  pass('source-owned edits save and reopen across restart retaining kinds, stops, marks and unrelated parts')
  await page.evaluate(() => {
    const editor = document.querySelector('.tiptap').editor
    editor.commands.setTextSelection(editor.state.doc.content.size - 1)
  })
  const loaded = await model()
  await page.getByRole('button', { name: /^Insert tab at (?:explicit stop|next Word stop)$/ }).click()
  paragraph(await model(), 4, editedText)
  await page.waitForFunction(() => document.querySelector('.tiptap').contains(document.activeElement))
  await page.keyboard.press('Control+z')
  assert.deepEqual(await model(), loaded)
  await page.keyboard.press('Control+y')
  paragraph(await model(), 4, editedText)
  await page.keyboard.type('Tail')
  const authored = join(root, 'authored-mixed.docx')
  await saveAs(authored)
  await stop(); await launch('supported-profile'); await open(authored, 4)
  paragraph(await model(), 4, editedText + 'Tail')
  await page.waitForFunction(positions, { preview: false, tail: true, tailStop: defaults ? 512 : 576,
    decimalText: decimal ? middleText : null })
  if (dot) await page.waitForFunction(leaderPaint, { preview: false, tail: true, kinds: leaderKinds })
  if (heavy) report.heavyReopenedInk = await assertHeavyTabInk(page, '.tiptap span[data-word-tab="true"]')
  if (underscore) report.reopenedInk = await assertUnderscoreTabInk(page, '.tiptap span[data-word-tab="true"]')
  pass(`${defaults ? 'implicit default-grid' : 'explicit'} insertion has isolated undo/redo and all four fields survive continued typing and restart`)
  if (defaults) {
    const snapshot = await model(), html = await canonicalHtml()
    await page.screenshot({ path: join(root, 'live-custom-and-implicit-default.png') })
    await page.getByRole('button', { name: 'Print Preview', exact: true }).click()
    await page.waitForFunction(positions, { preview: true, tail: true, tailStop: 512,
      decimalText: decimal ? middleText : null })
    await page.waitForFunction(leaderPaint, { preview: true, tail: true, kinds: leaderKinds })
    await page.screenshot({ path: join(root, 'preview-custom-and-implicit-default.png') })
    await page.getByRole('button', { name: 'Close (Esc)', exact: true }).click()
    assert.deepEqual(await model(), snapshot)
    assert.equal(await canonicalHtml(), html)
    const authoredZip = new AdmZip(readFileSync(authored))
    assert(authoredZip.readFile('word/settings.xml').equals(new AdmZip(original).readFile('word/settings.xml')))
    assert.equal((authoredZip.readAsText('word/document.xml').match(/<w:tab\s/g) ?? []).length, 1)
    pass('real native live/print place the leaderless fourth field on captured 960-twip grid at 512px, without canonical mutation or flattened targets')
  }
  await refusal(overlap, 1, 'overlap-profile')
  pass('first eligible stop refuses a nonfitting segment instead of skipping to a different alignment')
  await refusal(overflow, 2, 'overflow-profile')
  pass('a centered mixed segment past the content edge blocks Print/PDF')
  await stop(); await launch('unsupported-profile'); await open(unsupported, 0)
  assert(await page.getByRole('button', { name: /^Insert tab at (?:explicit stop|next Word stop)$/ }).isDisabled())
  const preserved = join(root, 'preserved-unknown.docx')
  await saveAs(preserved)
  assert(readFileSync(preserved).equals(readFileSync(unsupported)))
  pass('a mixture containing an unsupported stop stays protected with an exact unchanged copy')
  if (unsupportedLeader) {
    await stop(); await launch('unsupported-leader-profile'); await open(unsupportedLeader, 0)
    assert(await page.getByRole('button', { name: /^Insert tab at (?:explicit stop|next Word stop)$/ }).isDisabled())
    const preservedLeader = join(root, 'preserved-unsupported-leader.docx')
    await saveAs(preservedLeader)
    assert(readFileSync(preservedLeader).equals(readFileSync(unsupportedLeader)))
    pass('unsupported leader kinds stay protected and unchanged copies retain the exact archive')
  }
  if (inherited) {
    const fresh = fixture('styled-without-tabs', stops, ['Before'], true, false)
    await stop(); await launch('fresh-styled-profile'); await open(fresh, 0)
    await page.evaluate(() => {
      const editor = document.querySelector('.tiptap').editor
      editor.commands.setTextSelection(editor.state.doc.content.size - 1)
    })
    const loaded = await model()
    await page.getByRole('button', { name: /^Insert tab at (?:explicit stop|next Word stop)$/ }).click()
    paragraph(await model(), 1, 'Before')
    await page.waitForFunction(() => document.querySelector('.tiptap').contains(document.activeElement))
    await page.keyboard.press('Control+z')
    assert.deepEqual(await model(), loaded)
    await page.keyboard.press('Control+y')
    await page.keyboard.type('Left')
    const authoredFresh = join(root, 'authored-fresh-style.docx')
    const output = await saveAs(authoredFresh)
    assert(output.readFile('word/styles.xml').equals(new AdmZip(readFileSync(fresh)).readFile('word/styles.xml')))
    assert.equal((output.readAsText('word/document.xml').match(/<w:tab\s/g) ?? []).length, clear ? 1 : 0)
    await stop(); await launch('fresh-styled-profile'); await open(authoredFresh, 1)
    paragraph(await model(), 1, 'BeforeLeft')
    pass('a styled paragraph without existing tab atoms supports isolated insertion and restart without flattening inherited stops')
    for (const { kind, path } of inheritedRefusals) {
      await stop(); await launch(`${kind}-profile`); await open(path, 0)
      assert(await page.getByRole('button', { name: /^Insert tab at (?:explicit stop|next Word stop)$/ }).isDisabled())
      const copy = join(root, `preserved-${kind}.docx`)
      await saveAs(copy)
      assert(readFileSync(copy).equals(readFileSync(path)))
    }
    pass('unknown/unbound styles, inherited indents/numbering/headings and multi-column paragraphs remain protected with exact unchanged copies')
  }
  if (defaults) {
    const freshPlain = fixture('plain-without-tabs', [], ['Before'], false, false)
    await stop(); await launch('fresh-default-profile'); await open(freshPlain, 0)
    const freshBaseline = await model()
    assert.equal(freshBaseline.attrs.wordBodyTabDefaults.intervalTwips, 720)
    assert.equal(freshBaseline.content[0].attrs.wordParagraphFormat.tabs, undefined)
    await page.evaluate(() => {
      const editor = document.querySelector('.tiptap').editor
      editor.commands.setTextSelection(editor.state.doc.content.size - 1)
    })
    await page.getByRole('button', { name: 'Insert tab at next Word stop', exact: true }).click()
    paragraph(await model(), 1, 'Before')
    await page.keyboard.press('Control+z')
    assert.deepEqual(await model(), freshBaseline)
    await page.keyboard.press('Control+y')
    await page.keyboard.type('Left')
    await page.waitForFunction(implicitPosition, { beforeText: 'Before', followingText: 'Left', intervalPx: 48 })
    const freshDefaultPath = join(root, 'authored-fresh-default.docx')
    const freshDefaultOutput = await saveAs(freshDefaultPath)
    assert(!freshDefaultOutput.readAsText('word/document.xml').includes('<w:tabs'))
    await stop(); await launch('fresh-default-profile'); await open(freshDefaultPath, 1)
    await page.waitForFunction(implicitPosition, { beforeText: 'Before', followingText: 'Left', intervalPx: 48 })
    pass('a plain captured paragraph with no stops or tab atoms supports default insertion, isolated undo/redo, typing and non-flattened restart')

    const plain = fixture('implicit-spec-720', [], ['Before', 'Left'], false, false)
    await stop(); await launch('implicit-spec-profile'); await open(plain, 1)
    const captured = await model()
    assert.deepEqual(captured.attrs.wordBodyTabDefaults, {
      version: 1, intervalTwips: 720, settingsChecksum: null, stylesChecksum: null
    })
    await page.waitForFunction(implicitPosition, { beforeText: 'Before', followingText: 'Left', intervalPx: 48 })
    await page.getByRole('button', { name: 'Print Preview', exact: true }).click()
    await page.waitForFunction(implicitPosition, { beforeText: 'Before', followingText: 'Left', intervalPx: 48, preview: true })
    await page.screenshot({ path: join(root, 'preview-default-only-720.png') })
    await page.getByRole('button', { name: 'Close (Esc)', exact: true }).click()
    const unchangedDefault = join(root, 'unchanged-default-only.docx')
    await saveAs(unchangedDefault)
    assert(readFileSync(unchangedDefault).equals(readFileSync(plain)))
    await page.evaluate(() => {
      const editor = document.querySelector('.tiptap').editor
      editor.commands.setTextSelection({ from: 1, to: 7 }); editor.view.focus()
    })
    await page.keyboard.type('Prior')
    await page.waitForFunction(implicitPosition, { beforeText: 'Prior', followingText: 'Left', intervalPx: 48 })
    const savedDefault = join(root, 'edited-default-only.docx')
    const output = await saveAs(savedDefault)
    assert(!output.readAsText('word/document.xml').includes('<w:tabs'))
    await stop(); await launch('implicit-spec-profile'); await open(savedDefault, 1)
    paragraph(await model(), 1, 'PriorLeft')
    await page.waitForFunction(implicitPosition, { beforeText: 'Prior', followingText: 'Left', intervalPx: 48 })
    pass('source without settings uses 720-twip intervals based on actual text advance, with exact no-op and non-flattened edit/restart')

    const orphan = new AdmZip(original)
    orphan.updateFile('word/_rels/document.xml.rels', Buffer.from(orphan.readAsText('word/_rels/document.xml.rels')
      .replace(/<Relationship Id="settings"[^>]*\/>/, '')))
    const orphanPath = join(root, 'orphan-custom-settings.docx')
    orphan.writeZip(orphanPath)
    await stop(); await launch('orphan-settings-profile'); await open(orphanPath, 3)
    assert.equal((await model()).attrs.wordBodyTabDefaults.intervalTwips, 720)
    assert.equal((await model()).attrs.wordBodyTabDefaults.settingsChecksum, null)
    await page.evaluate(() => {
      const editor = document.querySelector('.tiptap').editor
      editor.commands.setTextSelection(editor.state.doc.content.size - 1)
    })
    await page.getByRole('button', { name: /^Insert tab at (?:explicit stop|next Word stop)$/ }).click()
    await page.waitForFunction(() => document.querySelector('.tiptap').contains(document.activeElement))
    await page.keyboard.type('Tail')
    await page.waitForFunction(positions, { preview: false, tail: true, tailStop: 528,
      decimalText: decimal ? middleText : null })
    const orphanSaved = join(root, 'authored-orphan-settings.docx')
    const orphanOutput = await saveAs(orphanSaved)
    assert(orphanOutput.readFile('word/settings.xml').equals(orphan.readFile('word/settings.xml')))
    assert.equal((orphanOutput.readAsText('word/document.xml').match(/<w:tab\s/g) ?? []).length, 1)
    await stop(); await launch('orphan-settings-profile'); await open(orphanSaved, 4)
    await page.waitForFunction(positions, { preview: false, tail: true, tailStop: 528,
      decimalText: decimal ? middleText : null })
    pass('unreferenced custom settings never supply authority: the 720-twip grid wins and orphan bytes survive insertion/restart')

    for (const [label, payload] of [
      ['zero', '<w:defaultTabStop w:val="0"/>'],
      ['duplicate', '<w:defaultTabStop w:val="960"/><w:defaultTabStop w:val="720"/>'],
      ['foreign', '<w:defaultTabStop xmlns:x="urn:foreign" x:val="960"/>']
    ]) {
      const invalid = new AdmZip(readFileSync(plain))
      invalid.addFile('word/settings.xml', Buffer.from(
        `<w:settings xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">${payload}</w:settings>`))
      invalid.addFile('word/_rels/document.xml.rels', Buffer.from(
        '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">' +
        '<Relationship Id="settings" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/settings" Target="settings.xml"/></Relationships>'))
      invalid.updateFile('[Content_Types].xml', Buffer.from(invalid.readAsText('[Content_Types].xml')
        .replace('</Types>', '<Override PartName="/word/settings.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.settings+xml"/></Types>')))
      const path = join(root, `invalid-settings-${label}.docx`)
      invalid.writeZip(path)
      await stop(); await launch(`invalid-settings-${label}-profile`); await open(path, 0)
      assert(await page.getByRole('button', { name: /^Insert tab at (?:explicit stop|next Word stop)$/ }).isDisabled())
      const copy = join(root, `preserved-invalid-settings-${label}.docx`)
      await saveAs(copy)
      assert(readFileSync(copy).equals(readFileSync(path)))
    }
    pass('unprovable zero/duplicate/foreign settings never silently enable default intervals and preserve exact archives')
  }
  if (decimal) {
    const fresh = fixture('fresh-decimal-field', [[288, 'decimal', 'underscore']], ['Before'])
    await stop(); await launch('fresh-decimal-profile'); await open(fresh, 0)
    const baseline = await model()
    assert.equal(baseline.attrs.wordBodyTabDecimalProfile.separator, decimalSeparator)
    await page.evaluate(() => {
      const editor = document.querySelector('.tiptap').editor
      editor.commands.setTextSelection(editor.state.doc.content.size - 1)
    })
    await page.getByRole('button', { name: /^Insert tab at (?:explicit stop|next Word stop)$/ }).click()
    paragraph(await model(), 1, 'Before')
    await page.waitForFunction(() => document.querySelector('.tiptap').contains(document.activeElement))
    await page.keyboard.press('Control+z')
    assert.deepEqual(await model(), baseline)
    await page.keyboard.press('Control+y')
    let number = `-12${decimalSeparator}50`
    await page.keyboard.type(number)
    await page.waitForFunction(decimalPosition, { text: number, separator: decimalSeparator })
    await page.getByRole('button', { name: 'Print Preview', exact: true }).click()
    await page.waitForFunction(decimalPosition, { text: number, separator: decimalSeparator, preview: true })
    await page.screenshot({ path: join(root, 'preview-fresh-system-decimal.png') })
    await page.getByRole('button', { name: 'Close (Esc)', exact: true }).click()
    await page.evaluate(({ from, to }) => {
      const editor = document.querySelector('.tiptap').editor
      editor.commands.setTextSelection({ from, to }); editor.view.focus()
    }, { from: 8, to: 8 + number.length })
    number = `-1234${decimalSeparator}50`
    await page.keyboard.type(number)
    await page.waitForFunction(decimalPosition, { text: number, separator: decimalSeparator })
    const saved = join(root, 'authored-decimal-field.docx')
    const output = await saveAs(saved)
    assert.equal((output.readAsText('word/document.xml').match(/<w:tab\s/g) ?? []).length, 1)
    assert(output.readAsText('word/document.xml').includes('w:val="decimal"'))
    const numericCheckpoint = join(root, 'verified-numeric-checkpoint.docx')
    copyFileSync(saved, numericCheckpoint)
    await stop(); await launch('fresh-decimal-profile'); await open(saved, 1)
    paragraph(await model(), 1, 'Before' + number)
    await page.waitForFunction(decimalPosition, { text: number, separator: decimalSeparator })
    pass('fresh decimal insertion has isolated history and actual separator landing survives prefix reflow, preview, native save and restart')
    const valid = await model()
    for (const invalid of [`12${decimalSeparator === '.' ? ',' : '.'}50`, `$12${decimalSeparator}50`,
      `1${decimalSeparator}2${decimalSeparator}3`, '1234']) {
      await page.evaluate(({ from, to }) => {
        const editor = document.querySelector('.tiptap').editor
        editor.commands.setTextSelection({ from, to }); editor.view.focus()
      }, { from: 8, to: 8 + number.length })
      await page.keyboard.type(invalid)
      number = invalid
      await page.getByRole('button', { name: 'Print Preview', exact: true }).click()
      await page.waitForFunction(() => {
        const buttons = Array.from(document.querySelectorAll('button'))
        return buttons.some(button => button.textContent?.trim() === 'Export PDF' && button.disabled)
      })
      assert(await page.getByRole('button', { name: 'Print', exact: true }).isDisabled())
      await page.getByRole('button', { name: 'Close (Esc)', exact: true }).click()
    }
    pass('wrong regional separator, currency text, repeated separators and integer-only fields refuse instead of inventing a decimal anchor')
    // The app may autosave ordinary text edits. Preserve and reopen an
    // independent native checkpoint, rather than claiming those edits were
    // unsaved or silently discarding them.
    await stop(); await launch('fresh-decimal-profile'); await open(numericCheckpoint, 1)
    assert.deepEqual((await model()).content[0].content, valid.content[0].content)
    await page.waitForFunction(decimalPosition, { text: `-1234${decimalSeparator}50`, separator: decimalSeparator })
    pass('a separately preserved native numeric checkpoint reopens with its original field and verified anchor after refused examples')
  }
  }
} catch (error) {
  report.error = String(error)
  if (page && !page.isClosed()) {
    report.model = await model().catch(() => null)
    report.pageText = await page.locator('body').innerText().catch(() => '')
    report.paintDiagnostics = await page.evaluate(() => window.__dotLeaderPaintDiagnostics).catch(() => null)
    await page.screenshot({ path: join(root, 'failure.png') }).catch(() => {})
  }
  throw error
} finally {
  try { await stop(); report.closedNormally = true }
  finally { writeFileSync(join(root, 'report.json'), JSON.stringify(report, null, 2)); console.log(`Artifacts: ${root}`) }
}
