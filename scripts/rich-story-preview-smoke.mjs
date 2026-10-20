// Real built app, isolated profile, disposable native DOCX/PDF. Only OS file
// dialogs are directed; preview, source resolution and PDF export are real.
import { _electron } from 'playwright-core'
import { mkdtempSync, readFileSync, writeFileSync, existsSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import assert from 'node:assert/strict'
import AdmZip from 'adm-zip'

const root = mkdtempSync(join(tmpdir(), 'lexicon-rich-preview-'))
const source = join(root, 'rich.docx'), pdf = join(root, 'rich.pdf')
const W = 'http://schemas.openxmlformats.org/wordprocessingml/2006/main'
const R = 'http://schemas.openxmlformats.org/officeDocument/2006/relationships'
const wp = 'http://schemas.openxmlformats.org/drawingml/2006/wordprocessingDrawing'
const a = 'http://schemas.openxmlformats.org/drawingml/2006/main'
const pic = 'http://schemas.openxmlformats.org/drawingml/2006/picture'
const signedOffsets = process.env.LEXICON_SIGNED_THEME_OFFSETS === '1'
const groupedBands = process.env.LEXICON_STORY_TABLE_BANDS === '1'
const expandedLists = signedOffsets || process.env.LEXICON_EXPANDED_STORY_LISTS === '1'
const expectedThemeColor = signedOffsets ? 'rgb(96, 32, 32)' : expandedLists ? 'rgb(191, 64, 64)' : 'rgb(18, 52, 86)'
const listLabel = expandedLists ? '１５.' : 'AA.'
const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jRZkAAAAASUVORK5CYII=', 'base64')
const zip = new AdmZip()
const add = (path, value) => zip.addFile(path, Buffer.isBuffer(value) ? value : Buffer.from(value))
const rels = entries => `<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">${entries.map(([id, type, target]) => `<Relationship Id="${id}" Type="${R}/${type}" Target="${target}"/>`).join('')}</Relationships>`
add('[Content_Types].xml', `<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="png" ContentType="image/png"/><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/>${[['document', 'document.main'], ['header1', 'header'], ['footer1', 'footer'], ['styles', 'styles'], ['numbering', 'numbering']].map(([part, type]) => `<Override PartName="/word/${part}.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.${type}+xml"/>`).join('')}</Types>`)
add('_rels/.rels', rels([['main', 'officeDocument', 'word/document.xml']]))
add('word/_rels/document.xml.rels', rels([['h', 'header', 'header1.xml'], ['f', 'footer', 'footer1.xml'], ['s', 'styles', 'styles.xml'], ['n', 'numbering', 'numbering.xml']]))
add('word/document.xml', `<w:document xmlns:w="${W}" xmlns:r="${R}"><w:body><w:p><w:r><w:t>RICHBODYTOKEN</w:t></w:r></w:p><w:sectPr><w:headerReference w:type="default" r:id="h"/><w:footerReference w:type="default" r:id="f"/><w:pgSz w:w="12240" w:h="15840"/><w:pgMar w:top="2160" w:bottom="2160" w:left="1440" w:right="1440" w:header="360" w:footer="360"/></w:sectPr></w:body></w:document>`)
add('word/styles.xml', `<w:styles xmlns:w="${W}"><w:docDefaults><w:rPrDefault><w:rPr><w:rFonts w:ascii="Calibri"/><w:sz w:val="22"/></w:rPr></w:rPrDefault></w:docDefaults><w:style w:type="paragraph" w:styleId="Base"><w:rPr><w:b/><w:color w:val="123456"/></w:rPr><w:pPr><w:jc w:val="center"/></w:pPr></w:style><w:style w:type="paragraph" w:styleId="RichHeader"><w:basedOn w:val="Base"/><w:rPr><w:i/></w:rPr></w:style></w:styles>`)
add('word/numbering.xml', `<w:numbering xmlns:w="${W}"><w:abstractNum w:abstractNumId="0"><w:lvl w:ilvl="0"><w:start w:val="1"/><w:numFmt w:val="upperLetter"/><w:lvlText w:val="%1."/><w:suff w:val="space"/><w:pPr><w:ind w:left="360" w:hanging="180"/></w:pPr></w:lvl></w:abstractNum><w:num w:numId="1"><w:abstractNumId w:val="0"/><w:lvlOverride w:ilvl="0"><w:startOverride w:val="27"/></w:lvlOverride></w:num></w:numbering>`)
add('word/header1.xml', `<w:hdr xmlns:w="${W}" xmlns:r="${R}" xmlns:wp="${wp}" xmlns:a="${a}" xmlns:pic="${pic}"><w:p><w:pPr><w:pStyle w:val="RichHeader"/></w:pPr><w:r><w:t>RICHHEADERTOKEN</w:t></w:r><w:r><w:drawing><wp:inline><wp:extent cx="228600" cy="114300"/><wp:docPr id="1" name="Logo" descr="Source-owned logo"/><a:graphic><a:graphicData uri="${pic}"><pic:pic><pic:nvPicPr><pic:cNvPr id="0" name="Logo"/><pic:cNvPicPr/></pic:nvPicPr><pic:blipFill><a:blip r:embed="logo"/><a:stretch><a:fillRect/></a:stretch></pic:blipFill><pic:spPr><a:xfrm><a:off x="0" y="0"/><a:ext cx="228600" cy="114300"/></a:xfrm><a:prstGeom prst="rect"><a:avLst/></a:prstGeom></pic:spPr></pic:pic></a:graphicData></a:graphic></wp:inline></w:drawing></w:r></w:p><w:p><w:pPr><w:numPr><w:ilvl w:val="0"/><w:numId w:val="1"/></w:numPr></w:pPr><w:r><w:t>RICHLISTTOKEN</w:t></w:r></w:p><w:tbl><w:tblPr><w:tblW w:w="0" w:type="auto"/></w:tblPr><w:tblGrid><w:gridCol/></w:tblGrid><w:tr><w:tc><w:tcPr><w:tcW w:w="0" w:type="auto"/></w:tcPr><w:p><w:r><w:t>RICHCELLTOKEN</w:t></w:r></w:p></w:tc></w:tr></w:tbl></w:hdr>`)
add('word/_rels/header1.xml.rels', rels([['logo', 'image', 'media/logo.png']]))
add('word/footer1.xml', `<w:ftr xmlns:w="${W}"><w:p><w:r><w:t>RICHFOOTERTOKEN</w:t></w:r></w:p></w:ftr>`)
add('word/media/logo.png', png)
zip.updateFile('word/styles.xml', Buffer.from(zip.getEntry('word/styles.xml').getData().toString().replace('</w:styles>',
  '<w:style w:type="table" w:styleId="RichTable"><w:rPr><w:b/><w:color w:val="004422"/></w:rPr><w:tblPr><w:tblBorders><w:top w:val="single" w:sz="8" w:color="334455"/><w:bottom w:val="single" w:sz="8" w:color="334455"/><w:left w:val="single" w:sz="8" w:color="334455"/><w:right w:val="single" w:sz="8" w:color="334455"/></w:tblBorders><w:tblCellMar><w:top w:w="30" w:type="dxa"/></w:tblCellMar><w:shd w:val="clear" w:fill="EEEEEE"/></w:tblPr></w:style></w:styles>')))
zip.updateFile('word/header1.xml', Buffer.from(zip.getEntry('word/header1.xml').getData().toString()
  .replace('<w:tblPr><w:tblW', '<w:tblPr><w:tblStyle w:val="RichTable"/><w:tblW')))
zip.updateFile('word/styles.xml', Buffer.from(zip.getEntry('word/styles.xml').getData().toString()
  .replace('</w:styles>', '<w:style w:type="character" w:styleId="RichAccent"><w:rPr><w:color w:val="224466"/><w:i/></w:rPr></w:style></w:styles>')
  .replace('</w:tblPr></w:style>', '</w:tblPr><w:tblStylePr w:type="firstRow"><w:rPr><w:color w:val="2244AA"/></w:rPr><w:tcPr><w:shd w:val="clear" w:fill="FFF0DD"/></w:tcPr></w:tblStylePr></w:style>')))
zip.updateFile('word/header1.xml', Buffer.from(zip.getEntry('word/header1.xml').getData().toString()
  .replace('<w:tblW w:w="0" w:type="auto"/>', '<w:tblW w:w="0" w:type="auto"/><w:tblLook w:val="0420"/>')
  .replace('</w:hdr>', '<w:p><w:pPr><w:tabs><w:tab w:val="right" w:pos="5760"/></w:tabs></w:pPr><w:r><w:t>TABLEFTTOKEN</w:t><w:tab/></w:r><w:r><w:rPr><w:rStyle w:val="RichAccent"/></w:rPr><w:t>TABRIGHTTOKEN</w:t></w:r></w:p></w:hdr>')))
if (expandedLists) {
  // Full-width list labels with a source-owned saturation-transformed theme.
  // Keep the default smoke fixture unchanged for its repeated-letter proof.
  zip.updateFile('word/numbering.xml', Buffer.from(zip.getEntry('word/numbering.xml').getData().toString()
    .replace('upperLetter', 'decimalFullWidth').replace('w:val="27"', 'w:val="15"')))
  zip.updateFile('word/styles.xml', Buffer.from(zip.getEntry('word/styles.xml').getData().toString()
    .replace('<w:color w:val="123456"/>', '<w:color w:themeColor="accent1"/>')))
  zip.updateFile('word/_rels/document.xml.rels', Buffer.from(zip.getEntry('word/_rels/document.xml.rels').getData().toString()
    .replace('</Relationships>', `<Relationship Id="theme" Type="${R}/theme" Target="theme/theme1.xml"/></Relationships>`)))
  zip.updateFile('[Content_Types].xml', Buffer.from(zip.getEntry('[Content_Types].xml').getData().toString()
    .replace('</Types>', '<Override PartName="/word/theme/theme1.xml" ContentType="application/vnd.openxmlformats-officedocument.theme+xml"/></Types>')))
  const slots = ['dk1', 'lt1', 'dk2', 'lt2', 'accent1', 'accent2', 'accent3', 'accent4', 'accent5', 'accent6', 'hlink', 'folHlink']
  add('word/theme/theme1.xml', `<a:theme xmlns:a="${a}" name="Saturation"><a:themeElements>` +
    `<a:clrScheme name="Saturation">${slots.map(slot => `<a:${slot}><a:srgbClr val="FF0000">${slot === 'accent1' ?
      (signedOffsets ? '<a:satOff val="-50000"/><a:lumOff val="-25000"/>' : '<a:satMod val="50000"/>') : ''}</a:srgbClr></a:${slot}>`).join('')}</a:clrScheme>` +
    '<a:fontScheme name="Office"><a:majorFont><a:latin typeface="Cambria"/><a:ea typeface=""/><a:cs typeface=""/></a:majorFont>' +
    '<a:minorFont><a:latin typeface="Calibri"/><a:ea typeface=""/><a:cs typeface=""/></a:minorFont></a:fontScheme>' +
    '<a:fmtScheme name="Office"><a:fillStyleLst>' + '<a:solidFill><a:schemeClr val="phClr"/></a:solidFill>'.repeat(3) +
    '</a:fillStyleLst><a:lnStyleLst>' + '<a:ln w="9525"><a:solidFill><a:schemeClr val="phClr"/></a:solidFill></a:ln>'.repeat(3) +
    '</a:lnStyleLst><a:effectStyleLst>' + '<a:effectStyle><a:effectLst/></a:effectStyle>'.repeat(3) +
    '</a:effectStyleLst><a:bgFillStyleLst>' + '<a:solidFill><a:schemeClr val="phClr"/></a:solidFill>'.repeat(3) +
    '</a:bgFillStyleLst></a:fmtScheme></a:themeElements></a:theme>')
}
if (groupedBands) {
  zip.updateFile('word/document.xml', Buffer.from(zip.getEntry('word/document.xml').getData().toString()
    .replace('w:top="2160"', 'w:top="4320"')))
  zip.updateFile('word/styles.xml', Buffer.from(zip.getEntry('word/styles.xml').getData().toString()
    .replace('<w:style w:type="table" w:styleId="RichTable">',
      '<w:style w:type="table" w:styleId="BandBase"><w:tblPr><w:tblStyleRowBandSize w:val="2"/>' +
      '<w:tblStyleColBandSize w:val="2"/></w:tblPr></w:style>' +
      '<w:style w:type="table" w:styleId="RichTable"><w:basedOn w:val="BandBase"/>')
    .replace('<w:tblStylePr w:type="firstRow">',
      '<w:tblStylePr w:type="band1Horz"><w:tcPr><w:shd w:fill="DDEEFF"/></w:tcPr></w:tblStylePr>' +
      '<w:tblStylePr w:type="band2Horz"><w:tcPr><w:shd w:fill="EEFFDD"/></w:tcPr></w:tblStylePr>' +
      '<w:tblStylePr w:type="band1Vert"><w:rPr><w:color w:val="112233"/></w:rPr></w:tblStylePr>' +
      '<w:tblStylePr w:type="band2Vert"><w:rPr><w:color w:val="445566"/></w:rPr></w:tblStylePr>' +
      '<w:tblStylePr w:type="firstRow">')))
  const table = '<w:tbl><w:tblPr><w:tblStyle w:val="RichTable"/><w:tblW w:w="0" w:type="auto"/>' +
    '<w:tblLook w:val="0020"/></w:tblPr><w:tblGrid>' + '<w:gridCol/>'.repeat(4) + '</w:tblGrid>' +
    Array.from({ length: 4 }, (_, row) => '<w:tr>' + Array.from({ length: 4 }, (_, column) =>
      '<w:tc><w:p><w:r><w:t>' + (row === 0 && column === 0 ? 'RICHCELLTOKEN' : `BAND${row}${column}`) +
      '</w:t></w:r></w:p></w:tc>').join('') + '</w:tr>').join('') + '</w:tbl>'
  zip.updateFile('word/header1.xml', Buffer.from(zip.getEntry('word/header1.xml').getData().toString()
    .replace(/<w:tbl>[\s\S]*?<\/w:tbl>/, table)))
}
writeFileSync(source, zip.toBuffer())
const sourceHash = createHash('sha256').update(readFileSync(source)).digest('hex')
const identity = spawnSync('git', ['config', '--global', '--show-origin', '--get', 'user.name'], { encoding: 'utf8' })
const config = /^file:(.+?)\t/.exec(identity.stdout ?? '')?.[1]
if (!config) throw new Error('Existing Git identity required')
let app, page
const report = { artifacts: root, signedOffsets, groupedBands, expectedThemeColor, checks: [] }
const pass = name => { report.checks.push(name); console.log(`PASS: ${name}`) }
async function launch() {
  app = await _electron.launch({
    executablePath: resolve('node_modules/electron/dist', process.platform === 'win32' ? 'electron.exe' : 'electron'),
    args: [resolve('out/main/index.js')],
    env: { ...process.env, GIT_CONFIG_GLOBAL: process.env.GIT_CONFIG_GLOBAL ?? resolve(config), LEXICON_USER_DATA_DIR: join(root, 'profile'),
      HOME: root, APPDATA: root, LOCALAPPDATA: root, XDG_CONFIG_HOME: root }, timeout: 60000
  })
  page = await app.firstWindow()
  await page.waitForFunction(() => document.querySelector('.tiptap')?.editor && window.wordapp?.file)
  await app.evaluate(({ dialog }, paths) => {
    dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [paths.source] })
    dialog.showSaveDialog = async () => ({ canceled: false, filePath: paths.pdf })
  }, { source, pdf })
  await page.getByRole('button', { name: 'Open Document', exact: true }).click()
  await page.waitForFunction(() => document.querySelector('.tiptap').editor.state.doc.attrs.wordStories?.stories.length === 2)
  await page.getByRole('button', { name: 'Print Preview', exact: true }).click()
  await page.getByRole('button', { name: 'Export PDF', exact: true }).waitFor()
  await page.waitForFunction(() => !Array.from(document.querySelectorAll('#lexicon-print-preview button')).find(button => button.textContent === 'Export PDF')?.disabled, { }, { timeout: 30000 })
}
async function stop() {
  if (!app) return
  await app.evaluate(({ dialog }) => {
    const showMessageBox = dialog.showMessageBox.bind(dialog)
    dialog.showMessageBox = async (...args) => {
      const options = args.length > 1 ? args[1] : args[0]
      const discard = options?.buttons?.indexOf("Don't Save") ?? -1
      if (options?.title === 'Unsaved changes' && discard >= 0) return { response: discard, checkboxChecked: false }
      return showMessageBox(...args)
    }
  }).catch(() => {})
  try { await Promise.race([app.close(), new Promise((_, reject) => setTimeout(() => reject(new Error('close deadline')), 8000))]) }
  catch {
    const child = app.process()
    if (child.exitCode === null) spawnSync(join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'taskkill.exe'), ['/PID', String(child.pid), '/T', '/F'])
  }
  app = undefined
}
async function verifyGroupedBands() {
  const cells = await page.locator('.word-story-rich-preview table').first().evaluate(table =>
    Array.from(table.rows, row => Array.from(row.cells, cell => ({
      background: getComputedStyle(cell).backgroundColor,
      color: getComputedStyle(cell.querySelector('p')).color
    }))))
  assert.equal(cells.length, 4)
  for (let row = 0; row < 4; row++) {
    assert.equal(cells[row].length, 4)
    for (let column = 0; column < 4; column++) {
      assert.equal(cells[row][column].background,
        row === 0 ? 'rgb(255, 240, 221)' : row < 3 ? 'rgb(221, 238, 255)' : 'rgb(238, 255, 221)')
      assert.equal(cells[row][column].color,
        row === 0 ? 'rgb(34, 68, 170)' : column < 2 ? 'rgb(17, 34, 51)' : 'rgb(68, 85, 102)')
    }
  }
  report.groupedBandCells = cells
}
try {
  await launch()
  const rendered = await page.locator('#lexicon-print-pages').innerText()
  for (const token of ['RICHBODYTOKEN', 'RICHHEADERTOKEN', 'RICHFOOTERTOKEN', 'RICHLISTTOKEN', 'RICHCELLTOKEN', listLabel]) assert(rendered.includes(token), rendered)
  const style = await page.locator('.word-story-rich-preview [data-style="RichHeader"]').evaluate(element => {
    const css = getComputedStyle(element)
    return { weight: css.fontWeight, style: css.fontStyle, color: css.color, align: css.textAlign }
  })
  assert.equal(style.weight, '700'); assert.equal(style.style, 'italic'); assert.equal(style.color, expectedThemeColor); assert.equal(style.align, 'center')
  report.headerStyle = style
  assert(await page.locator('.word-story-rich-preview img').evaluate(image => image.complete && image.naturalWidth === 1))
  const imageSize = await page.locator('.word-story-rich-preview img').evaluate(image => {
    const rect = image.getBoundingClientRect()
    return { width: rect.width, height: rect.height }
  })
  assert.equal(imageSize.width, 24); assert.equal(imageSize.height, 12)
  const cell = await page.locator('.word-story-rich-preview td').first().evaluate(element => {
    const css = getComputedStyle(element), text = getComputedStyle(element.querySelector('p'))
    return { border: css.borderTopStyle, borderColor: css.borderTopColor, background: css.backgroundColor, weight: text.fontWeight, color: text.color }
  })
  assert.equal(cell.border, 'solid'); assert.equal(cell.borderColor, 'rgb(51, 68, 85)'); assert.equal(cell.background, 'rgb(255, 240, 221)')
  assert.equal(cell.weight, '700'); assert.equal(cell.color, 'rgb(34, 68, 170)')
  if (groupedBands) {
    await verifyGroupedBands()
    pass('Inherited two-row/two-column bands resolve every cell with first-row precedence')
  }
  const tab = await page.locator('.word-story-rich-preview [data-word-tab-stops]').evaluate(element => {
    const paragraph = element.getBoundingClientRect()
    const right = element.querySelector('[data-word-tab-anchor="end"]')
    const rect = right.getBoundingClientRect(), css = getComputedStyle(right.querySelector('span') ?? right)
    return { end: rect.right - paragraph.left, color: css.color, style: css.fontStyle }
  })
  assert(Math.abs(tab.end - 384) <= 1, JSON.stringify(tab))
  assert.equal(tab.color, 'rgb(34, 68, 102)'); assert.equal(tab.style, 'italic')
  pass('Actual measured tab stop, character style and conditional first-row table style share the printable geometry')
  pass('Actual preview resolves raster media, inherited typography/color/alignment, Word list override and table cells')
  await page.screenshot({ path: join(root, 'rich-preview.png') })
  await page.getByRole('button', { name: 'Export PDF', exact: true }).click()
  await page.waitForFunction(() => !Array.from(document.querySelectorAll('#lexicon-print-preview button')).find(button => button.textContent === 'Export PDF')?.disabled)
  assert(existsSync(pdf), await page.locator('body').innerText())
  const bytes = readFileSync(pdf)
  assert(bytes.subarray(0, 5).toString() === '%PDF-')
  assert(/\/Subtype\s*\/Image/.test(bytes.toString('latin1')))
  const extractor = 'D:\\MiKTeX\\miktex\\bin\\x64\\pdftotext.exe'
  const extracted = spawnSync(extractor, [pdf, '-'], { encoding: 'utf8' })
  assert.equal(extracted.status, 0, extracted.stderr || String(extracted.error))
  for (const token of ['RICHBODYTOKEN', 'RICHHEADERTOKEN', 'RICHFOOTERTOKEN', 'RICHLISTTOKEN', 'RICHCELLTOKEN', listLabel, 'TABLEFTTOKEN', 'TABRIGHTTOKEN']) assert(extracted.stdout.includes(token), extracted.stdout)
  report.pdfText = extracted.stdout
  if (groupedBands) assert(extracted.stdout.includes('BAND33'), extracted.stdout)
  pass('Actual Export PDF contains all rich header/footer/body/list/cell text and embedded raster output')
  assert.equal(createHash('sha256').update(readFileSync(source)).digest('hex'), sourceHash)
  pass('Preview and PDF export leave original DOCX bytes unchanged')
  await stop(); await launch()
  assert((await page.locator('#lexicon-print-pages').innerText()).includes('RICHHEADERTOKEN'))
  assert.equal(await page.locator('.word-story-rich-preview [data-style="RichHeader"]')
    .evaluate(element => getComputedStyle(element).color), expectedThemeColor)
  if (groupedBands) {
    await verifyGroupedBands()
    pass('Restart retains exact grouped table-band colors without renderer caches')
  }
  pass('Restart and reopen resolve source-owned rich preview again without saved renderer caches')
  await page.getByRole('button', { name: 'Close (Esc)', exact: true }).click()
  await page.locator('.tiptap').click()
  await page.keyboard.type('UNSAVEDBODYTOKEN')
  await page.getByRole('button', { name: 'Print Preview', exact: true }).click()
  await page.waitForFunction(() => !Array.from(document.querySelectorAll('#lexicon-print-preview button')).find(button => button.textContent === 'Export PDF')?.disabled, {}, { timeout: 30000 })
  assert((await page.locator('#lexicon-print-pages').innerText()).includes('UNSAVEDBODYTOKEN'))
  assert((await page.locator('#lexicon-print-pages').innerText()).includes('RICHHEADERTOKEN'))
  pass('Unpublished body edits materialize safely while source-owned rich stories remain printable')
  await page.getByRole('button', { name: 'Close (Esc)', exact: true }).click()
  const overflow = join(root, 'overflow.docx')
  const oversized = new AdmZip(readFileSync(source))
  oversized.updateFile('word/header1.xml', Buffer.from(oversized.getEntry('word/header1.xml').getData().toString()
    .replaceAll('cy="114300"', 'cy="4762500"')))
  writeFileSync(overflow, oversized.toBuffer())
  await app.evaluate(({ dialog }, path) => {
    dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [path] })
  }, overflow)
  await page.getByRole('button', { name: 'Open Document', exact: true }).click()
  await page.getByRole('button', { name: 'Print Preview', exact: true }).click()
  await page.getByText('Rich header exceeds its captured page margin', { exact: true }).waitFor()
  assert(await page.getByRole('button', { name: 'Export PDF', exact: true }).isDisabled())
  assert(await page.getByRole('button', { name: 'Print', exact: true }).isDisabled())
  assert.equal(createHash('sha256').update(readFileSync(source)).digest('hex'), sourceHash)
  pass('Oversized rich source stories visibly refuse printing/PDF instead of clipping or overlapping body')
} catch (error) {
  report.error = String(error)
  if (page && !page.isClosed()) {
    report.pageText = await page.locator('body').innerText().catch(() => '')
    await page.screenshot({ path: join(root, 'failure.png') }).catch(() => {})
  }
  throw error
} finally {
  writeFileSync(join(root, 'report.json'), JSON.stringify(report, null, 2))
  console.log(`Artifacts: ${root}`)
  await stop()
}
