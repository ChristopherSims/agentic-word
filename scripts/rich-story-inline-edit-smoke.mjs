// Real inline/range/cell controls, canonical acceptance and native save/reopen.
import { _electron } from 'playwright-core'
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import AdmZip from 'adm-zip'
import { closeTestElectronWithoutSaving } from './test-electron-close.mjs'
mkdirSync(resolve('tmp'), { recursive: true })
const layoutType = process.argv.find(arg => arg.startsWith('--table-layout='))?.split('=')[1]
const expanded = process.argv.includes('--expanded')
const overflow = process.argv.includes('--overflow')
if (overflow && !expanded) throw new Error('--overflow requires --expanded')
if (expanded && layoutType) throw new Error('Expanded merge smoke uses automatic source layout')
if (layoutType && !['dxa', 'pct'].includes(layoutType)) throw new Error('Expected --table-layout=dxa or pct')
const root = mkdtempSync(resolve(`tmp/rich-story-${expanded ? overflow ? 'expanded-overflow' : 'expanded' : layoutType ? `table-layout-${layoutType}` : 'inline-edit'}-`))
const source = join(root, 'source.docx'), saved = join(root, 'edited.docx')
const W = 'http://schemas.openxmlformats.org/wordprocessingml/2006/main'
const R = 'http://schemas.openxmlformats.org/officeDocument/2006/relationships'
const P = 'http://schemas.openxmlformats.org/package/2006/relationships'
const zip = new AdmZip(), add = (name, xml) => zip.addFile(name, Buffer.from(xml))
add('[Content_Types].xml', '<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="xml" ContentType="application/xml"/><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>' +
  [['document', 'document.main'], ['header1', 'header'], ['footer1', 'footer'], ['styles', 'styles']].map(([id, type]) =>
    `<Override PartName="/word/${id}.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.${type}+xml"/>`).join('') + '</Types>')
add('_rels/.rels', `<Relationships xmlns="${P}"><Relationship Id="main" Type="${R}/officeDocument" Target="word/document.xml"/></Relationships>`)
add('word/_rels/document.xml.rels', `<Relationships xmlns="${P}"><Relationship Id="header" Type="${R}/header" Target="header1.xml"/><Relationship Id="footer" Type="${R}/footer" Target="footer1.xml"/><Relationship Id="styles" Type="${R}/styles" Target="styles.xml"/></Relationships>`)
add('word/styles.xml', `<w:styles xmlns:w="${W}"><w:style w:type="paragraph" w:styleId="CellStyle"><w:name w:val="Cell paragraph"/></w:style><w:style w:type="table" w:styleId="TableGrid"><w:name w:val="Grid"/></w:style></w:styles>`)
add('word/document.xml', `<w:document xmlns:w="${W}" xmlns:r="${R}"><w:body><w:p><w:r><w:t>BODYTOKEN</w:t></w:r></w:p><w:sectPr><w:headerReference w:type="default" r:id="header"/><w:footerReference w:type="default" r:id="footer"/><w:pgSz w:w="12240" w:h="15840"/><w:pgMar w:top="2880" w:bottom="1440" w:left="1440" w:right="1440" w:header="360" w:footer="360"/></w:sectPr></w:body></w:document>`)
add('word/header1.xml', `<w:hdr xmlns:w="${W}"><w:p><w:r><w:rPr><w:b/></w:rPr><w:t>BEFORE</w:t><w:br/><w:t>AFTER</w:t></w:r><w:r><w:t>PLAIN</w:t></w:r>` +
  '<w:fldSimple w:instr="PAGE"><w:r><w:t>1</w:t></w:r></w:fldSimple><w:r><w:t>TAIL</w:t></w:r></w:p>' +
  '<w:tbl><w:tblPr><w:tblStyle w:val="TableGrid"/><w:tblLook w:val="04A0"/></w:tblPr><w:tr><w:tc>' +
  '<w:p><w:pPr><w:pStyle w:val="CellStyle"/><w:jc w:val="center"/></w:pPr><w:r><w:rPr><w:i/></w:rPr><w:t>CELLTOKEN</w:t></w:r></w:p>' +
  '<w:p><w:r><w:t>NEIGHBOR</w:t></w:r></w:p></w:tc></w:tr></w:tbl></w:hdr>')
add('word/footer1.xml', `<w:ftr xmlns:w="${W}"><w:p><w:r><w:t>FOOTERTOKEN</w:t></w:r></w:p></w:ftr>`)
add('customXml/item1.xml', '<retained>source</retained>')
if (expanded) {
  zip.updateFile('word/document.xml', Buffer.from(zip.readAsText('word/document.xml').replace('w:top="2880"', `w:top="${overflow ? '1440' : '3600'}"`)))
  zip.updateFile('[Content_Types].xml', Buffer.from(zip.readAsText('[Content_Types].xml').replace('</Types>',
    '<Default Extension="png" ContentType="image/png"/></Types>')))
  zip.addFile('word/media/reused.png', Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=', 'base64'))
  const plainCell = text => `<w:tc><w:p><w:r><w:t>${text}</w:t></w:r></w:p></w:tc>`
  zip.updateFile('word/header1.xml', Buffer.from(zip.readAsText('word/header1.xml').replace('</w:tc></w:tr></w:tbl>',
    `</w:tc>${plainCell('ROW0B')}</w:tr><w:tr>${plainCell('ROW1C')}${plainCell('ROW1D')}</w:tr></w:tbl>`)))
}
const expectedLayout = layoutType ? {
  algorithm: layoutType === 'pct' ? 'autofit' : 'fixed',
  width: { type: layoutType, value: layoutType === 'pct' ? '3750' : '3600' }, grid: ['3600'],
  cells: [[{ type: 'dxa', value: '3600' }]],
  rows: [{ cantSplit: true, height: { value: '480', rule: 'exact' }, header: false, hidden: false }]
} : undefined
if (expectedLayout) {
  zip.updateFile('word/header1.xml', Buffer.from(zip.readAsText('word/header1.xml')
    .replace('<w:tblStyle w:val="TableGrid"/>',
      `<w:tblStyle w:val="TableGrid"/><w:tblW w:w="${expectedLayout.width.value}" w:type="${layoutType}"/><w:tblLayout w:type="${expectedLayout.algorithm}"/>`)
    .replace('</w:tblPr><w:tr>', '</w:tblPr><w:tblGrid><w:gridCol w:w="3600"/></w:tblGrid><w:tr>' +
      '<w:trPr><w:cantSplit w:val="1"/><w:trHeight w:val="480" w:hRule="exact"/><w:tblHeader w:val="0"/><w:hidden w:val="0"/></w:trPr>')
    .replace('<w:tc>', '<w:tc><w:tcPr><w:tcW w:w="3600" w:type="dxa"/></w:tcPr>')))
}
const layoutFragments = archive => [...archive.readAsText('word/header1.xml')
  .matchAll(/<w:(?:tblW|tblLayout|gridCol|tcW)\b[^>]*\/>|<w:trPr>[\s\S]*?<\/w:trPr>/g)].map(match => match[0])
zip.writeZip(source)
const sourceBytes = readFileSync(source), report = { artifacts: root, checks: [] }
const pass = text => { report.checks.push(text); console.log(`PASS: ${text}`) }
let app, page, launches = 0
async function launch(path) {
  app = await _electron.launch({ executablePath: resolve('node_modules/electron/dist/electron.exe'),
    args: [resolve('out/main/index.js')], env: { ...process.env, LEXICON_USER_DATA_DIR: join(root, `profile-${launches++}`) }, timeout: 60000 })
  page = await app.firstWindow()
  await page.waitForFunction(() => document.querySelector('.tiptap')?.editor && window.wordapp?.file)
  await page.evaluate(() => localStorage.setItem('aw-inlineSuggestionsEnabled', 'false'))
  await page.reload()
  await page.waitForFunction(() => document.querySelector('.tiptap')?.editor && window.wordapp?.file)
  await app.evaluate(({ dialog }, path) => { dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [path] }) }, path)
  await page.getByRole('button', { name: 'Open Document', exact: true }).click()
  await page.waitForFunction(() => document.querySelector('.tiptap')?.editor.state.doc.attrs.wordStories?.stories.length === 2)
}
async function stop() { if (app) { await closeTestElectronWithoutSaving(app); app = undefined } }
const model = () => page.evaluate(() => document.querySelector('.tiptap').editor.getJSON())
const header = doc => doc.attrs.wordStories.stories.find(story => story.kind === 'header').model
async function openStory() {
  await page.getByRole('button', { name: 'Print Preview', exact: true }).click()
  await page.getByRole('button', { name: 'Native rich stories…', exact: true }).click()
  await page.getByTestId('rich-story-inline-0').waitFor()
}
try {
  await launch(source)
  const before = await model(), original = header(before)
  assert.equal(original.content[0].content[0].text, 'BEFORE')
  assert.equal(original.content[0].content[2].text, 'AFTER')
  assert.deepEqual(original.content[0].content[1], { type: 'hardBreak', marks: [{ type: 'bold' }] })
  if (expectedLayout) assert.deepEqual(original.content[1].attrs.layout, expectedLayout)
  await openStory()
  if (expectedLayout) {
    for (const id of ['rich-story-table-rows-1', 'rich-story-table-columns-1', 'rich-story-remove-1']) {
      assert(await page.getByTestId(id).isDisabled())
    }
  }
  await page.getByTestId('rich-story-inline-0-text-2').fill('EDITEDAFTER')
  await page.getByTestId('rich-story-inline-0-insert-3').click()
  await page.getByTestId('rich-story-inline-0-text-3').fill('INSERTED')
  await page.getByTestId('rich-story-inline-0-down-3').click()
  await page.getByTestId('rich-story-inline-0-from').fill('0')
  await page.getByTestId('rich-story-inline-0-to').fill('3')
  await page.getByRole('combobox', { name: 'Range format', exact: true }).click()
  await page.getByRole('option', { name: 'italic', exact: true }).press('Enter')
  await page.waitForFunction(() => document.querySelector('[data-testid="rich-story-inline-0-format"]')?.value === 'italic')
  await page.getByTestId('rich-story-inline-0-apply').click()
  await page.getByTestId('rich-story-edit-cell-1-0-0').click()
  const cell = page.getByRole('dialog', { name: 'Table cell paragraphs', exact: true })
  assert(await cell.getByTestId('rich-story-pagefield-0').isDisabled())
  assert(await cell.getByTestId('rich-story-add-table').isDisabled())
  await cell.getByTestId('rich-story-text-0').fill('EDITEDCELL')
  await cell.getByRole('combobox', { name: 'Align', exact: true }).first().click()
  await page.getByRole('option', { name: 'right', exact: true }).press('Enter')
  await cell.getByTestId('rich-story-advanced-0').click()
  await cell.getByTestId('rich-story-inline-0-to').fill('6')
  await cell.getByTestId('rich-story-inline-0-apply').click()
  await cell.getByRole('button', { name: 'Apply cell changes', exact: true }).click()
  if (expanded) {
    for (const [format, value] of [['color', '#123456'], ['fontFamily', 'Calibri'], ['fontSize', '12.5pt'], ['highlight', '#FFFF00']]) {
      await page.getByRole('combobox', { name: 'Range format', exact: true }).click()
      await page.getByRole('option', { name: format, exact: true }).press('Enter')
      await page.getByTestId('rich-story-inline-0-value').fill(value)
      await page.getByTestId('rich-story-inline-0-apply').click()
    }
    await page.getByTestId('rich-story-inline-0-object-at').fill('8')
    await page.getByRole('combobox', { name: 'Verified image', exact: true }).click()
    await page.getByRole('option', { name: 'reused.png', exact: true }).press('Enter')
    await page.getByTestId('rich-story-inline-0-object-insert').click()
    await page.getByTestId('rich-story-inline-0-object-up-8').click()
    await page.getByRole('combobox', { name: 'Insert object', exact: true }).click()
    await page.getByRole('option', { name: 'NUMPAGES', exact: true }).press('Enter')
    await page.getByTestId('rich-story-inline-0-object-insert').click()
    await page.getByTestId('rich-story-inline-0-object-up-8').click()
    await page.getByTestId('rich-story-cells-1-end-row').fill('1')
    await page.getByTestId('rich-story-cells-1-merge').click()
    await page.getByTestId('rich-story-cells-1-shade').click()
    await page.getByTestId('rich-story-cells-1-border').click()
  }
  assert.deepEqual(await model(), before, 'Local cell edits changed canonical content')
  await page.screenshot({ path: join(root, 'controls.png') })
  await page.getByTestId('rich-story-submit').click()
  await page.getByRole('button', { name: 'Accept All', exact: true }).waitFor({ timeout: 45000 })
  assert.deepEqual(await model(), before, 'Unaccepted review changed canonical content')
  assert(readFileSync(source).equals(sourceBytes))
  await page.getByRole('button', { name: 'Accept All', exact: true }).click()
  await page.waitForFunction(() => JSON.stringify(document.querySelector('.tiptap').editor.getJSON().attrs.wordStories).includes('EDITEDAFTER'))
  const accepted = header(await model())
  if (expectedLayout) assert.deepEqual(accepted.content[1].attrs.layout, expectedLayout)
  const content = accepted.content[0].content
  assert.deepEqual(content[0].marks, expanded ? [
    { type: 'bold' }, { type: 'italic' },
    { type: 'textStyle', attrs: { color: '#123456', fontFamily: 'Calibri', fontSize: '12.5pt' } },
    { type: 'highlight', attrs: { color: '#FFFF00' } }
  ] : [{ type: 'bold' }, { type: 'italic' }])
  assert.deepEqual(content.filter(node => node.type === 'hardBreak' || node.type === 'wordField' && node.attrs.kind === 'page'),
    original.content[0].content.filter(node => node.type === 'hardBreak' || node.type === 'wordField'))
  assert.equal(content.filter(node => node.type === 'text').map(node => node.text).join(''), 'BEFOREEDITEDAFTERPLAININSERTEDTAIL')
  const changedCell = accepted.content[1].content[0].content[0]
  assert.equal(changedCell.content[0].attrs.styleId, 'CellStyle')
  assert.equal(changedCell.content[0].attrs.textAlign, 'right')
  assert.equal(changedCell.content[0].content[0].text, 'EDITED')
  assert.deepEqual(changedCell.content[0].content[0].marks, [{ type: 'italic' }, { type: 'bold' }])
  assert.deepEqual(changedCell.content[1], original.content[1].content[0].content[0].content[1])
  if (expanded) {
    assert.deepEqual(content.slice(-3).map(node => node.type), ['wordField', 'wordStoryImage', 'text'])
    assert.equal(content.at(-3).attrs.kind, 'numPages')
    assert.deepEqual(changedCell.attrs, { colSpan: 2, verticalMerge: 'restart',
      shading: { fill: '#FFFF00', color: 'auto', pattern: 'clear' },
      borders: Object.fromEntries(['top', 'left', 'bottom', 'right'].map(edge => [edge, { style: 'single', size: 4, color: '#000000' }])) })
    assert.deepEqual(changedCell.content.slice(2).map(p => p.content[0].text), ['ROW0B', 'ROW1C', 'ROW1D'])
    pass('Actual range properties, package-image reuse/movement, NUMPAGES insertion/movement, shading/borders and combined rectangular merge accepted together')
  }
  pass('Actual controls edit around marked breaks/fields, insert and reorder text, format ranges and edit styled multi-paragraph cells only after review')
  await app.evaluate(({ dialog }, path) => { dialog.showSaveDialog = async () => ({ canceled: false, filePath: path }) }, saved)
  await page.getByText('File', { exact: true }).click()
  await page.getByRole('menuitem', { name: /^Save As\b/ }).click()
  await page.waitForFunction(path => document.body.innerText.includes(path), saved)
  const output = new AdmZip(readFileSync(saved))
  if (expanded) {
    assert(output.readAsText('word/_rels/header1.xml.rels').includes('Target="media/reused.png"'))
    assert.deepEqual(output.getEntries().map(entry => entry.entryName).filter(name => !zip.getEntry(name)), ['word/_rels/header1.xml.rels'])
  }
  if (expectedLayout) {
    assert.deepEqual(layoutFragments(output), layoutFragments(zip))
    pass(`Source ${layoutType} table/cell widths, explicit column width and row properties remain exact through native Save As`)
  }
  for (const entry of zip.getEntries().filter(entry => entry.entryName !== 'word/header1.xml')) {
    assert(output.readFile(entry.entryName).equals(zip.readFile(entry.entryName)), entry.entryName)
  }
  assert(readFileSync(source).equals(sourceBytes))
  pass(expanded ? 'Native Save As changes the header and adds its verified image relationship only; every other original entry stays exact' :
    'Native Save As changes only the supported header part, preserving original source, body, footer, styles and package graph')
  await stop(); await launch(saved)
  const reopened = header(await model()), reopenedContent = reopened.content[0].content
  if (expectedLayout) assert.deepEqual(reopened.content[1].attrs.layout, expectedLayout)
  assert.equal(reopenedContent.filter(node => node.type === 'text').map(node => node.text).join(''), 'BEFOREEDITEDAFTERPLAININSERTEDTAIL')
  assert.deepEqual(reopenedContent.filter(node => node.type === 'hardBreak' || node.type === 'wordField' && node.attrs.kind === 'page'),
    original.content[0].content.filter(node => node.type === 'hardBreak' || node.type === 'wordField'))
  assert.equal(reopened.content[1].content[0].content[0].content[0].attrs.textAlign, 'right')
  await openStory()
  await page.getByRole('dialog', { name: 'Rich header/footer story', exact: true }).getByTestId('rich-story-cancel').click()
  if (overflow) {
    await page.getByText('Rich header exceeds its captured page margin', { exact: true }).first().waitFor()
    assert(await page.getByRole('button', { name: 'Export PDF', exact: true }).isDisabled())
    pass('Merged-table vertical overflow refuses printing instead of overlapping the body silently')
  } else await page.waitForFunction(() => ![...document.querySelectorAll('#lexicon-print-preview button')].find(button => button.textContent === 'Export PDF')?.disabled)
  const style = await page.locator('.word-story-rich-preview span').filter({ hasText: /^BEF$/ }).last()
    .evaluate(node => ({ weight: getComputedStyle(node).fontWeight, style: getComputedStyle(node).fontStyle }))
  assert.deepEqual(style, { weight: '700', style: 'italic' })
  if (expanded) {
    assert.deepEqual(reopened.content[1].content[0].content[0].attrs, changedCell.attrs)
    assert.equal(reopenedContent.find(node => node.type === 'wordStoryImage').attrs.checksum,
      content.find(node => node.type === 'wordStoryImage').attrs.checksum)
    const merged = page.locator('.word-story-rich-preview td[colspan="2"][rowspan="2"]').last()
    const actual = await merged.evaluate(node => ({ fill: getComputedStyle(node).backgroundColor,
      border: getComputedStyle(node).borderTopStyle, text: node.textContent }))
    assert.equal(actual.fill, 'rgb(255, 255, 0)')
    assert.equal(actual.border, 'solid')
    assert(actual.text.includes('ROW1D'))
    assert(await page.locator('.word-story-rich-preview img').last().evaluate(node => node.complete && node.naturalWidth > 0))
    report.mergedPreview = actual
    pass('Fresh-profile preview has actual row/column spans, border/shading and a loaded reused image; all modeled content survives')
  }
  report.reopenedStyle = style
  await page.screenshot({ path: join(root, 'reopened-preview.png') })
  pass('Fresh-profile reopen retains marked breaks, protected fields, edited text order, styled cells and actual bold/italic range typography')
  report.passed = true
} catch (error) {
  report.error = String(error)
  if (page) {
    report.visibleText = await page.locator('body').innerText().catch(() => '')
    await page.screenshot({ path: join(root, 'failure.png') }).catch(() => {})
  }
  throw error
} finally {
  try { await stop(); report.closedNormally = true }
  finally { writeFileSync(join(root, 'report.json'), JSON.stringify(report, null, 2)); console.log(`Artifacts: ${root}`) }
}
