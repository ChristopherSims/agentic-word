// REAL Electron smoke for captured and structural Word object editing. Distinct from the
// headless `ooxml-inline-objects-smoke.mjs` (which bundles the main-process
// modules into node.exe): every case here is driven through the live app — the
// captured-objects dialog, the real editor transaction, the real `docx-save`
// IPC and a real restart/reopen.
//
//   node scripts/word-object-edit-smoke.mjs [--fixtures-only]
//
// Requires an existing build (`out/main/index.js`), the repo's Electron and the
// accessible toolbar control named "Captured Word objects".
// No user documents are touched: every fixture, profile and
// artifact lives under a fresh OS temp directory.
//
// Covers:
//   - a body equation, a table-cell equation and a note-body equation are all
//     listed as editable, edited through the dialog and published by the real
//     save IPC, while the captured chart, picture, bookmark, field frame and
//     tracked change in the same paragraphs stay byte-identical;
//   - a restart reopens the published package and applies a second edit;
//   - a text value forged onto a read-only slot refuses in the main process
//     and leaves the file untouched;
//   - a read-only equation (no `m:t`) has no text-edit surface but may be removed;
//   - equations, charts and SmartArt are inserted through the actual dialog in
//     body/table/note paragraphs, saved repeatedly, reordered after restart and
//     deleted while original objects, immutable slots and media stay intact.
import { _electron } from 'playwright-core'
import { createHash } from 'node:crypto'
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { spawnSync } from 'node:child_process'
import assert from 'node:assert/strict'
import AdmZip from 'adm-zip'

const root = mkdtempSync(join(tmpdir(), 'lexicon-word-object-'))
const W = 'http://schemas.openxmlformats.org/wordprocessingml/2006/main'
const M = 'http://schemas.openxmlformats.org/officeDocument/2006/math'
const R = 'http://schemas.openxmlformats.org/officeDocument/2006/relationships'
const C = 'http://schemas.openxmlformats.org/drawingml/2006/chart'
const A = 'http://schemas.openxmlformats.org/drawingml/2006/main'
const PIC = 'http://schemas.openxmlformats.org/drawingml/2006/picture'
const WP = 'http://schemas.openxmlformats.org/drawingml/2006/wordprocessingDrawing'
const PKG = 'http://schemas.openxmlformats.org/package/2006/relationships'
const relationships = entries => `<Relationships xmlns="${PKG}">` +
  entries.map(([id, type, target]) => `<Relationship Id="${id}" Type="${type}" Target="${target}"/>`).join('') + '</Relationships>'

const math = text => `<m:oMath><m:r><m:t>${text}</m:t></m:r></m:oMath>`
const symbolicMath = '<m:oMath><m:r><m:rPr><m:sty m:val="p"/></m:rPr><m:sym m:char="222B"/></m:r></m:oMath>'
/** Complex field frame with a cached result and a lock. */
const fieldFrame = cached =>
  '<w:r><w:fldChar w:fldCharType="begin" w:fldLock="1"/></w:r>' +
  '<w:r><w:instrText xml:space="preserve"> REF target \\h </w:instrText></w:r>' +
  '<w:r><w:fldChar w:fldCharType="separate"/></w:r>' +
  `<w:r><w:t>${cached}</w:t></w:r>` +
  '<w:r><w:fldChar w:fldCharType="end"/></w:r>'
const chartPart = `<c:chartSpace xmlns:c="${C}" xmlns:r="${R}"><c:chart><c:plotArea><c:barChart><c:ser>` +
  '<c:idx val="0"/><c:val><c:numCache><c:ptCount val="2"/>' +
  '<c:pt idx="0"><c:v>1</c:v></c:pt><c:pt idx="1"><c:v>2</c:v></c:pt>' +
  '</c:numCache></c:val></c:ser></c:barChart></c:plotArea></c:chart></c:chartSpace>'
const chartDrawing = `<w:drawing><wp:inline><wp:extent cx="100" cy="100"/><wp:docPr id="21" name="Chart 1"/>` +
  `<a:graphic><a:graphicData uri="${C}"><c:chart xmlns:c="${C}" xmlns:r="${R}" r:id="rId3"/>` +
  '</a:graphicData></a:graphic></wp:inline></w:drawing>'
/** A read-only picture frame slot: the image relationship sits on the blip fill. */
const pictureDrawing = `<w:drawing><wp:inline><wp:extent cx="100" cy="100"/><wp:docPr id="31" name="Picture 1"/>` +
  `<a:graphic><a:graphicData uri="${PIC}"><pic:pic xmlns:pic="${PIC}">` +
  '<pic:nvPicPr><pic:cNvPr id="31" name="Picture 1"/><pic:cNvPicPr/></pic:nvPicPr>' +
  `<pic:blipFill><a:blip r:embed="rId9"/><a:stretch><a:fillRect/></a:stretch></pic:blipFill>` +
  '<pic:spPr><a:prstGeom prst="rect"><a:avLst/></a:prstGeom></pic:spPr>' +
  '</pic:pic></a:graphicData></a:graphic></wp:inline></w:drawing>'
const pngBytes = Buffer.from('89504e470d0a1a0a0000000d494844520000000100000001080600000' +
  '01f15c4890000000a49444154789c63000100000500010d0a2db40000000049454e44ae426082', 'hex')

const BODY_EQUATION = 'A=pi*r^2'
const CELL_EQUATION = 'S=1'
const NOTE_EQUATION = 'E=mc^2'

/** One captured package with objects and slots in the body, a table cell and a note. */
function fixture(name, { symbolic = false } = {}) {
  const zip = new AdmZip()
  const add = (path, text) => zip.addFile(path, Buffer.from(text))
  add('[Content_Types].xml',
    '<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">' +
    '<Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>' +
    '<Default Extension="xml" ContentType="application/xml"/>' +
    '<Default Extension="png" ContentType="image/png"/>' +
    '<Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/>' +
    '<Override PartName="/word/footnotes.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.footnotes+xml"/>' +
    '<Override PartName="/word/charts/chart1.xml" ContentType="application/vnd.openxmlformats-officedocument.drawingml.chart+xml"/>' +
    '</Types>')
  add('_rels/.rels', relationships([['main', `${R}/officeDocument`, 'word/document.xml']]))
  add('word/_rels/document.xml.rels', relationships([
    ['rId3', `${R}/chart`, 'charts/chart1.xml'],
    ['rId5', `${R}/footnotes`, 'footnotes.xml'],
    ['rId9', `${R}/image`, 'media/image1.png']
  ]))
  add('word/charts/chart1.xml', chartPart)
  zip.addFile('word/media/image1.png', pngBytes)
  add('word/footnotes.xml',
    `<w:footnotes xmlns:w="${W}" xmlns:m="${M}">` +
    '<w:footnote w:id="-1" w:type="separator"><w:p><w:r><w:separator/></w:r></w:p></w:footnote>' +
    '<w:footnote w:id="1"><w:p><w:r><w:t xml:space="preserve">Mass </w:t></w:r>' +
    '<w:ins w:id="1" w:author="Ann"><w:r><w:t xml:space="preserve">revised </w:t></w:r></w:ins>' +
    `${symbolic ? symbolicMath : math(NOTE_EQUATION)}</w:p></w:footnote>` +
    '</w:footnotes>')
  add('word/document.xml',
    `<w:document xmlns:w="${W}" xmlns:m="${M}" xmlns:r="${R}" xmlns:a="${A}" xmlns:c="${C}" xmlns:wp="${WP}"><w:body>` +
    '<w:p><w:r><w:t>Intro</w:t></w:r></w:p>' +
    '<w:p><w:r><w:t xml:space="preserve">Area </w:t></w:r>' +
    (symbolic ? symbolicMath : math(BODY_EQUATION)) + '</w:p>' +
    '<w:tbl><w:tblPr/><w:tblGrid><w:gridCol w:w="4000"/></w:tblGrid><w:tr><w:tc>' +
    '<w:tcPr><w:tcW w:w="4000" w:type="dxa"/></w:tcPr>' +
    '<w:p><w:bookmarkStart w:id="0" w:name="cell"/>' +
    '<w:r><w:t xml:space="preserve">Total </w:t></w:r>' +
    (symbolic ? symbolicMath : math(CELL_EQUATION)) + fieldFrame('87654') +
    `<w:r>${chartDrawing}</w:r>` +
    '<w:r><w:t xml:space="preserve"> pages</w:t></w:r>' +
    '<w:bookmarkEnd w:id="0"/>' +
    `<w:r>${pictureDrawing}</w:r></w:p>` +
    '</w:tc></w:tr></w:tbl>' +
    '<w:p><w:r><w:t>Note</w:t></w:r><w:r><w:footnoteReference w:id="1"/></w:r></w:p>' +
    '<w:sectPr><w:pgSz w:w="12240" w:h="15840"/>' +
    '<w:pgMar w:top="1440" w:bottom="1440" w:left="1440" w:right="1440"/></w:sectPr>' +
    '</w:body></w:document>')
  const path = join(root, `${name}.docx`)
  writeFileSync(path, zip.toBuffer())
  return path
}

const combination = fixture('combination')
const readOnlyEquation = fixture('read-only-equation', { symbolic: true })
const structuralObjects = fixture('structural-objects')
const cases = [{ name: 'combination', path: combination }, { name: 'read-only-equation', path: readOnlyEquation },
  { name: 'structural-objects', path: structuralObjects }]

if (process.argv.includes('--fixtures-only')) {
  for (const item of cases) console.log(`${item.name}\t${item.path}`)
  console.log(`Artifacts: ${root}`)
  process.exit(0)
}

const partText = (path, name) => new AdmZip(readFileSync(path)).getEntry(name)?.getData()?.toString('utf8') ?? null
const partBytes = (path, name) => new AdmZip(readFileSync(path)).getEntry(name)?.getData() ?? null
const fileHash = path => createHash('sha256').update(readFileSync(path)).digest('hex')

const configOutput = spawnSync('git', ['config', '--global', '--show-origin', '--get', 'user.name'], { encoding: 'utf8' })
const config = /^file:(.+?)\t/.exec(configOutput.stdout ?? '')?.[1]
if (!config) throw new Error('Existing Git identity required')
let app, page
const report = { artifacts: root, checks: [] }
const pass = text => { report.checks.push(text); console.log(`PASS: ${text}`) }

async function launch() {
  app = await _electron.launch({
    executablePath: resolve('node_modules/electron/dist/electron.exe'),
    args: [resolve('out/main/index.js')],
    env: { ...process.env, GIT_CONFIG_GLOBAL: process.env.GIT_CONFIG_GLOBAL ?? resolve(config),
      LEXICON_USER_DATA_DIR: join(root, 'profile'), HOME: root, APPDATA: root, LOCALAPPDATA: root },
    timeout: 60000
  })
  page = await app.firstWindow()
  await page.waitForFunction(() => document.querySelector('.tiptap')?.editor && window.wordapp?.file)
}

async function stop() {
  if (!app) return
  const child = app.process()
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
  catch { if (child.exitCode === null) spawnSync(join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'taskkill.exe'), ['/PID', String(child.pid), '/T', '/F']) }
  app = undefined
}

async function open(path) {
  await app.evaluate(({ dialog }, path) => { dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [path] }) }, path)
  await page.getByRole('button', { name: 'Open Document', exact: true }).click()
  await page.waitForFunction(() => document.querySelector('.tiptap').editor.getJSON().attrs.wordSections)
}

const model = () => page.evaluate(() => document.querySelector('.tiptap').editor.getJSON())
/** The captured equation `wordObject` nodes, in document order. */
const equations = value => {
  const found = []
  const walk = node => {
    if (!node || typeof node !== 'object') return
    if (Array.isArray(node)) return node.forEach(walk)
    if (node.type === 'wordObject' && node.attrs?.wordObject?.kind === 'equation') found.push(node)
    if (Array.isArray(node.content)) node.content.forEach(walk)
  }
  walk(value)
  return found
}
const objects = value => {
  const found = []
  const walk = node => {
    if (!node || typeof node !== 'object') return
    if (Array.isArray(node)) return node.forEach(walk)
    if (node.type === 'wordObject' && node.attrs?.wordObject?.kind) found.push(node)
    if (Array.isArray(node.content)) node.content.forEach(walk)
  }
  walk(value)
  return found
}

const openObjectsDialog = async () => {
  const button = page.getByRole('button', { name: 'Captured Word objects', exact: true })
  if (!await button.count()) {
    throw new Error('The "Captured Word objects" toolbar control is missing: apply the returned hookup patch before running this smoke.')
  }
  await button.click()
  await page.locator('[role="dialog"]').first().waitFor()
}
const dialogText = () => page.locator('[role="dialog"]').first().innerText()
/** Select the `index`-th editable equation and set its text (whole-text or single-token form). */
const editEquation = async (index, text) => {
  await openObjectsDialog()
  await page.getByRole('combobox', { name: 'Word object', exact: true }).click()
  await page.getByRole('option', { name: /^Equation at/ }).nth(index).click()
  const dialog = page.locator('[role="dialog"]').first()
  const wholeText = dialog.getByRole('textbox', { name: 'Equation text', exact: true })
  // Structured equations expose one bounded field per captured m:t slot.
  const field = await wholeText.count() ? wholeText : dialog.getByRole('textbox', { name: /run #1/ })
  await field.fill(text)
  await page.getByRole('button', { name: 'Apply object edit' }).click()
  await page.locator('[role="dialog"]').first().waitFor({ state: 'hidden' })
}
/** Save exactly as the app's Save does: the live editor model into the same package. */
const save = path => page.evaluate(async path => window.wordapp.file.saveFile(path, document.querySelector('.tiptap').editor.getHTML(), {
  documentId: localStorage.getItem('lexicon-active-document-id'),
  sourceFilePath: path,
  model: document.querySelector('.tiptap').editor.getJSON()
}), path)
const forgeSlotText = (index, text) => page.evaluate(({ index, text }) => {
  const editor = document.querySelector('.tiptap').editor
  const positions = []
  editor.state.doc.descendants((node, pos) => {
    if (node.type.name === 'wordObject') positions.push(pos)
    return true
  })
  const pos = positions[index]
  const node = editor.state.doc.nodeAt(pos)
  const transaction = editor.state.tr
  transaction.setNodeMarkup(pos, undefined, { ...node.attrs, text })
  editor.view.dispatch(transaction)
}, { index, text })

const insertStructuralObject = async (destinationIndex, kind) => {
  await openObjectsDialog()
  await page.getByRole('combobox', { name: 'Object destination', exact: true }).click()
  await page.getByRole('option').nth(destinationIndex + 1).click()
  await page.getByRole('combobox', { name: 'New object kind', exact: true }).click()
  await page.getByRole('option', { name: kind, exact: true }).click()
  if (kind === 'Equation') await page.getByLabel('New equation text', { exact: true }).fill('structural=x+1')
  if (kind === 'SmartArt') await page.getByLabel('SmartArt node texts (one per line)', { exact: true }).fill('First\nSecond')
  if (kind === 'Chart') {
    await page.getByLabel('New chart title', { exact: true }).fill('Structural chart')
    await page.getByLabel('New series name', { exact: true }).fill('Series')
    await page.getByLabel('Categories (comma-separated)', { exact: true }).fill('A, B')
    await page.getByLabel('Numeric values (comma-separated)', { exact: true }).fill('3, 7')
  }
  await page.getByRole('button', { name: 'Insert object', exact: true }).click()
  await page.locator('[role="dialog"]').first().waitFor({ state: 'hidden' })
}

const structuralAction = async (kind, index, action) => {
  const pos = await page.evaluate(({ kind, index }) => {
    const editor = document.querySelector('.tiptap').editor, positions = []
    editor.state.doc.descendants((node, pos) => {
      if (node.type.name === 'wordObject' && node.attrs.wordObject?.authored && node.attrs.wordObject.kind === kind) positions.push(pos)
    })
    return positions[index]
  }, { kind, index })
  assert(Number.isInteger(pos), 'authored structural target must exist')
  await openObjectsDialog()
  await page.getByRole('combobox', { name: 'Word object', exact: true }).click()
  await page.locator(`[role="option"][data-value="${pos}"]`).click()
  await page.getByRole('button', { name: action, exact: true }).click()
  await page.locator('[role="dialog"]').first().waitFor({ state: 'hidden' })
}

try {
  await launch()

  // ── Case 1: body + table-cell + note-body equations, slots preserved ──
  const original = readFileSync(combination)
  await open(combination)
  const baseline = await model()
  const baselineEquations = equations(baseline)
  assert.equal(baselineEquations.length, 3, 'body, table-cell and note-body equations must import')
  assert.deepEqual(baselineEquations.map(node => node.attrs.text), [BODY_EQUATION, CELL_EQUATION, NOTE_EQUATION])
  const baselineObjects = objects(baseline)
  const kinds = baselineObjects.map(node => node.attrs.wordObject.kind)
  assert.deepEqual(kinds, ['equation', 'marker', 'equation', 'field', 'chart', 'marker', 'drawing', 'revision', 'equation'])
  assert.equal(baselineObjects[3].attrs.wordObject.field.form, 'complex')
  assert.equal(baselineObjects[6].attrs.wordObject.drawing.frame, 'inline')
  assert.equal(baselineObjects[7].attrs.wordObject.revision.change, 'insert')
  pass('live import models the body/table/note equations plus bookmark, field, chart, picture and tracked-change slots')

  await openObjectsDialog()
  const listed = await dialogText()
  assert.match(listed, /9 captured objects/)
  assert.match(listed, /5 editable/)
  assert.match(listed, /4 preserved read-only/)
  assert.match(listed, /Bookmark at/)
  assert.match(listed, /Complex field at/)
  assert.match(listed, /Tracked change at/)
  assert.match(listed, /never opened, parsed or executed/)
  await page.getByRole('combobox', { name: 'Word object', exact: true }).click()
  assert.equal(await page.getByRole('option', { name: /^Chart at/ }).count(), 1)
  assert.equal(await page.getByRole('option', { name: /^Picture at/ }).count(), 1)
  await page.keyboard.press('Escape')
  await page.getByRole('button', { name: 'Cancel' }).click()
  await page.locator('[role="dialog"]').first().waitFor({ state: 'hidden' })
  await editEquation(0, `${BODY_EQUATION} (rounded)`)
  await editEquation(1, `${CELL_EQUATION} * 2`)
  await editEquation(2, 'E=m*c^2')
  const edited = await model()
  assert.deepEqual(equations(edited).map(node => node.attrs.text),
    [`${BODY_EQUATION} (rounded)`, `${CELL_EQUATION} * 2`, 'E=m*c^2'])
  const saved = await save(combination)
  assert.equal(saved.success, true, JSON.stringify(saved))
  const published = partText(combination, 'word/document.xml')
  const publishedNotes = partText(combination, 'word/footnotes.xml')
  assert.match(published, /<m:t>A=pi\*r\^2 \(rounded\)<\/m:t>/)
  assert.match(published, /<m:t>S=1 \* 2<\/m:t>/)
  assert.match(publishedNotes, /<m:t>E=m\*c\^2<\/m:t>/)
  // Every captured slot byte survives the equation edits exactly.
  assert.match(published, /<w:bookmarkStart w:id="0" w:name="cell"\/>/)
  assert.match(published, /<w:bookmarkEnd w:id="0"\/>/)
  assert.match(published, /<w:instrText xml:space="preserve"> REF target \\h <\/w:instrText>/)
  assert.match(published, /<w:t>87654<\/w:t>/)
  assert.match(published, /<wp:docPr id="21" name="Chart 1"\/>/)
  assert.equal(partText(combination, 'word/charts/chart1.xml'), chartPart)
  assert.match(published, /<wp:docPr id="31" name="Picture 1"\/>/)
  assert.match(published, /<a:blip r:embed="rId9"\/>/)
  assert.equal(partBytes(combination, 'word/media/image1.png')?.equals(pngBytes), true)
  assert.match(publishedNotes, /<w:ins w:id="1" w:author="Ann"><w:r><w:t xml:space="preserve">revised <\/w:t><\/w:r><\/w:ins>/)
  assert(!readFileSync(combination).equals(original), 'the published package must differ from the source')
  pass('dialog edits publish through the real save IPC while chart, bookmark, field, picture and revision bytes survive')

  // ── Case 2: restart, reopen, second edit ──
  await stop(); await launch(); await open(combination)
  const reopened = await model()
  assert.deepEqual(equations(reopened).map(node => node.attrs.text),
    [`${BODY_EQUATION} (rounded)`, `${CELL_EQUATION} * 2`, 'E=m*c^2'])
  await editEquation(2, 'E=m*c*c')
  const secondSave = await save(combination)
  assert.equal(secondSave.success, true, JSON.stringify(secondSave))
  assert.match(partText(combination, 'word/footnotes.xml'), /<m:t>E=m\*c\*c<\/m:t>/)
  assert.match(partText(combination, 'word/document.xml'), /<m:t>A=pi\*r\^2 \(rounded\)<\/m:t>/)
  pass('restart reopen re-derives provenance and applies a second bounded equation edit')

  // ── Case 3: a text value forged onto a read-only slot refuses ──
  const beforeForge = fileHash(combination)
  const objectIndex = objects(await model()).findIndex(node => node.attrs.wordObject.kind === 'field')
  assert(objectIndex > 0, 'the captured field slot must still be present')
  await forgeSlotText(objectIndex, 'forged')
  const refused = await save(combination)
  assert.equal(refused.success, false, JSON.stringify(refused))
  assert.match(String(refused.error ?? ''), /cannot carry a text value/)
  assert.equal(fileHash(combination), beforeForge, 'a refused save must leave the package untouched')
  pass('a text value forged onto a captured read-only slot refuses in the main process and writes nothing')

  // ── Case 4: a read-only equation has structural controls, not text editing ──
  await stop(); await launch(); await open(readOnlyEquation)
  await openObjectsDialog()
  const readOnlyDialog = await dialogText()
  assert.match(readOnlyDialog, /9 captured objects, 5 editable or structural, 4 preserved read-only/)
  assert.match(readOnlyDialog, /Preserved read-only/)
  await page.getByRole('combobox', { name: 'Word object', exact: true }).click()
  await page.getByRole('option', { name: /^Equation at/ }).first().click()
  assert.equal(await page.getByRole('button', { name: 'Apply object edit', exact: true }).isDisabled(), true)
  assert.equal(await page.getByRole('button', { name: 'Remove object', exact: true }).isEnabled(), true)
  pass('read-only equation content has no text edit surface but supports explicit structural removal')

  // ── Case 5: structural authoring via controls, save, restart, reorder/delete ──
  await stop(); await launch(); await open(structuralObjects)
  for (const destination of [0, 2, 3]) {
    for (const kind of ['Equation', 'Chart', 'SmartArt']) await insertStructuralObject(destination, kind)
  }
  const authored = objects(await model()).filter(node => node.attrs.wordObject.authored)
  assert.equal(authored.length, 9, 'three authored kinds in each body/table/note paragraph')
  const structuralSave = await save(structuralObjects)
  assert.equal(structuralSave.success, true, JSON.stringify(structuralSave))
  assert.match(partText(structuralObjects, 'word/_rels/footnotes.xml.rels'), /diagramData/)
  assert.equal(partText(structuralObjects, 'word/charts/chart1.xml'), chartPart)
  assert.equal((await save(structuralObjects)).success, true, 'repeat live save must rebind authored placeholders')
  pass('dialog insertion authors equations, charts and SmartArt in body/table/note paragraphs and survives repeated save IPC')

  await stop(); await launch(); await open(structuralObjects)
  assert.equal(objects(await model()).filter(node => node.attrs.wordObject.authored).length, 9)
  for (const index of [0, 1, 2]) await structuralAction('diagram', index, 'Move earlier')
  const reorderedSave = await save(structuralObjects)
  assert.equal(reorderedSave.success, true, JSON.stringify(reorderedSave))
  const assertOrder = node => {
    const local = (node.content || []).filter(child => child.type === 'wordObject' && child.attrs.wordObject.authored)
    if (local.length) assert.deepEqual(local.map(child => child.attrs.wordObject.kind), ['equation', 'diagram', 'chart'])
    ;(node.content || []).forEach(assertOrder)
  }
  assertOrder(await model())
  pass('restart restores authored correspondence and the dialog reorders SmartArt ahead of charts in each paragraph')

  for (const kind of ['diagram', 'chart', 'equation']) {
    for (let count = 0; count < 3; count++) await structuralAction(kind, 0, 'Remove object')
  }
  const deletionSave = await save(structuralObjects)
  assert.equal(deletionSave.success, true, JSON.stringify(deletionSave))
  await stop(); await launch(); await open(structuralObjects)
  assert.equal(objects(await model()).filter(node => node.attrs.wordObject.authored).length, 0)
  assert.deepEqual(objects(await model()).map(node => node.attrs.wordObject.kind), kinds)
  assert.equal(partText(structuralObjects, 'word/charts/chart1.xml'), chartPart)
  assert.equal(partBytes(structuralObjects, 'word/media/image1.png')?.equals(pngBytes), true)
  assert.match(partText(structuralObjects, 'word/document.xml'), /<w:t>87654<\/w:t>/)
  assert.match(partText(structuralObjects, 'word/footnotes.xml'), /<w:ins w:id="1" w:author="Ann">/)
  pass('dialog deletion publishes and reopens with original objects, immutable slots and media intact')
} catch (error) {
  report.error = String(error)
  if (page && !page.isClosed()) {
    report.pageText = await page.locator('body').innerText().catch(() => '')
    report.model = await model().catch(() => null)
  }
  throw error
} finally {
  writeFileSync(join(root, 'report.json'), JSON.stringify(report, null, 2))
  console.log(`Artifacts: ${root}`)
  await stop()
}
