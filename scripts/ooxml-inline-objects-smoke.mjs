// Headless mixed-object smoke: real main-process import/publication on a real
// .docx, driven through the same DocumentStore path the app uses. The only
// tooling is esbuild (already a devDependency) bundling the real TypeScript
// modules for node.exe, so no Electron build or new runtime is required.
//
// Run: node scripts/ooxml-inline-objects-smoke.mjs
import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, writeFileSync, rmSync } from 'node:fs'
import { createHash } from 'node:crypto'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { build } from 'esbuild'
import AdmZip from 'adm-zip'

const W = 'http://schemas.openxmlformats.org/wordprocessingml/2006/main'
const M = 'http://schemas.openxmlformats.org/officeDocument/2006/math'
const R = 'http://schemas.openxmlformats.org/officeDocument/2006/relationships'
const C = 'http://schemas.openxmlformats.org/drawingml/2006/chart'
const A = 'http://schemas.openxmlformats.org/drawingml/2006/main'
const WP = 'http://schemas.openxmlformats.org/drawingml/2006/wordprocessingDrawing'
const DGM = 'http://schemas.openxmlformats.org/drawingml/2006/diagram'
const PKG = 'http://schemas.openxmlformats.org/package/2006/relationships'
const OLE = 'urn:schemas-microsoft-com:office:office'

const chartXml = `<c:chartSpace xmlns:c="${C}" xmlns:r="${R}" xmlns:a="${A}"><c:chart>` +
  `<c:title><c:tx><c:rich><a:p><a:r><a:t>Sales</a:t></a:r></a:p></c:rich></c:tx></c:title>` +
  `<c:plotArea><c:barChart><c:ser>` +
  `<c:idx val="0"/><c:tx><c:strRef><c:strCache><c:pt idx="0"><c:v>North</c:v></c:pt></c:strCache></c:strRef></c:tx>` +
  `<c:val><c:numCache><c:ptCount val="2"/><c:pt idx="0"><c:v>4</c:v></c:pt><c:pt idx="1"><c:v>9</c:v></c:pt>` +
  `</c:numCache></c:val></c:ser></c:barChart></c:plotArea></c:chart></c:chartSpace>`
const chartDrawing = `<w:drawing><wp:inline><wp:extent cx="100" cy="100"/><wp:docPr id="21" name="Chart 1"/>` +
  `<a:graphic><a:graphicData uri="${C}"><c:chart xmlns:c="${C}" xmlns:r="${R}" r:id="rId3"/>` +
  `</a:graphicData></a:graphic></wp:inline></w:drawing>`
const diagramDrawing = `<w:drawing><wp:inline><wp:extent cx="100" cy="100"/><wp:docPr id="22" name="Diagram 1"/>` +
  `<a:graphic><a:graphicData uri="${DGM}"><dgm:relIds xmlns:dgm="${DGM}" xmlns:r="${R}" r:dm="rId4" r:lo="rId5" ` +
  `r:qs="rId6" r:cs="rId7"/></a:graphicData></a:graphic></wp:inline></w:drawing>`
const oleDrawing = `<w:drawing><wp:inline><wp:extent cx="100" cy="100"/><wp:docPr id="23" name="Object 1"/>` +
  `<a:graphic><a:graphicData uri="${OLE}"><o:OLEObject xmlns:o="${OLE}" Type="Embed" ProgID="Excel.Sheet.12" ` +
  `DrawAspect="Content" r:id="rId8"/></a:graphicData></a:graphic></wp:inline></w:drawing>`
const math = (text) => `<m:oMath><m:r><m:t>${text}</m:t></m:r></m:oMath>`
/** Complex field frame with a cached result and a lock (captured read-only slot). */
const fieldFrame = (cached) =>
  `<w:r><w:fldChar w:fldCharType="begin" w:fldLock="1"/></w:r>` +
  `<w:r><w:instrText xml:space="preserve"> REF target \\h </w:instrText></w:r>` +
  `<w:r><w:fldChar w:fldCharType="separate"/></w:r>` +
  `<w:r><w:t>${cached}</w:t></w:r>` +
  `<w:r><w:fldChar w:fldCharType="end"/></w:r>`
const olePayload = Buffer.concat([Buffer.from([0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1]), Buffer.alloc(24, 0x5a)])

const documentXml = `<w:document xmlns:w="${W}" xmlns:m="${M}" xmlns:r="${R}" xmlns:a="${A}" xmlns:c="${C}" ` +
  `xmlns:dgm="${DGM}" xmlns:o="${OLE}" xmlns:wp="${WP}"><w:body>` +
  `<w:p><w:r><w:t>Intro</w:t></w:r></w:p>` +
  `<w:p><w:r><w:t xml:space="preserve">Area </w:t></w:r>${math('A=pi*r^2')}<w:r><w:t xml:space="preserve"> end</w:t></w:r></w:p>` +
  `<w:tbl><w:tblPr/><w:tblGrid><w:gridCol w:w="4000"/></w:tblGrid><w:tr><w:tc><w:tcPr><w:tcW w:w="4000" w:type="dxa"/></w:tcPr>` +
  `<w:p><w:r><w:t xml:space="preserve">Sales </w:t></w:r><w:r>${chartDrawing}</w:r>${fieldFrame('99')}` +
  `<w:bookmarkStart w:id="7" w:name="target"/></w:p></w:tc></w:tr></w:tbl>` +
  `<w:tbl><w:tblPr/><w:tblGrid><w:gridCol w:w="2000"/><w:gridCol w:w="2000"/></w:tblGrid><w:tr>` +
  `<w:tc><w:tcPr><w:tcW w:w="2000" w:type="dxa"/></w:tcPr>` +
  `<w:p><w:r><w:t xml:space="preserve">Shapes </w:t></w:r><w:r>${diagramDrawing}</w:r></w:p></w:tc>` +
  `<w:tc><w:tcPr><w:tcW w:w="2000" w:type="dxa"/></w:tcPr><w:p><w:r>${oleDrawing}</w:r></w:p></w:tc>` +
  `</w:tr></w:tbl>` +
  `<w:p><w:r><w:t>Note</w:t></w:r><w:r><w:footnoteReference w:id="1"/></w:r></w:p>` +
  `<w:sectPr/></w:body></w:document>`
const footnotesXml = `<w:footnotes xmlns:w="${W}" xmlns:m="${M}">` +
  `<w:footnote w:id="-1" w:type="separator"><w:p><w:r><w:separator/></w:r></w:p></w:footnote>` +
  `<w:footnote w:id="1"><w:p><w:r><w:t xml:space="preserve">Mass </w:t></w:r>${math('E=mc^2')}` +
  `<w:ins w:id="3" w:author="Ann"><w:r><w:t xml:space="preserve">revised</w:t></w:r></w:ins></w:p></w:footnote>` +
  `</w:footnotes>`
const relationships = `<Relationships xmlns="${PKG}">` +
  `<Relationship Id="rId3" Type="${R}/chart" Target="charts/chart1.xml"/>` +
  `<Relationship Id="rId4" Type="${R}/diagramData" Target="diagrams/data1.xml"/>` +
  `<Relationship Id="rId5" Type="${R}/diagramLayout" Target="diagrams/layout1.xml"/>` +
  `<Relationship Id="rId6" Type="${R}/diagramQuickStyle" Target="diagrams/quickStyle1.xml"/>` +
  `<Relationship Id="rId7" Type="${R}/diagramColors" Target="diagrams/colors1.xml"/>` +
  `<Relationship Id="rId8" Type="${R}/oleObject" Target="embeddings/oleObject1.bin"/>` +
  `<Relationship Id="rId9" Type="${R}/footnotes" Target="footnotes.xml"/></Relationships>`

const parts = () => [
  { name: '[Content_Types].xml', data: Buffer.from('<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">' +
    '<Default Extension="xml" ContentType="application/xml"/><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>' +
    '<Default Extension="bin" ContentType="application/vnd.openxmlformats-officedocument.oleObject"/>' +
    '<Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/></Types>') },
  { name: '_rels/.rels', data: Buffer.from(`<Relationships xmlns="${PKG}">` +
    `<Relationship Id="main" Type="${R}/officeDocument" Target="word/document.xml"/></Relationships>`) },
  { name: 'word/_rels/document.xml.rels', data: Buffer.from(relationships) },
  { name: 'word/charts/chart1.xml', data: Buffer.from(chartXml) },
  { name: 'word/diagrams/data1.xml', data: Buffer.from(`<dgm:dataModel xmlns:dgm="${DGM}" xmlns:a="${A}">` +
    `<dgm:ptLst><dgm:pt modelId="1"><a:t>Alpha</a:t></dgm:pt><dgm:pt modelId="2"><a:t>Beta</a:t></dgm:pt>` +
    `</dgm:ptLst></dgm:dataModel>`) },
  { name: 'word/diagrams/drawing1.xml', data: Buffer.from(
    `<dsp:drawing xmlns:dsp="http://schemas.microsoft.com/office/drawing/2008/diagram" xmlns:a="${A}">` +
    `<a:t>Alpha</a:t><a:t>Beta</a:t></dsp:drawing>`) },
  { name: 'word/diagrams/layout1.xml', data: Buffer.from(`<dgm:layoutDef xmlns:dgm="${DGM}"/>`) },
  { name: 'word/diagrams/quickStyle1.xml', data: Buffer.from(`<dgm:styleDef xmlns:dgm="${DGM}"/>`) },
  { name: 'word/diagrams/colors1.xml', data: Buffer.from(`<dgm:colorsDef xmlns:dgm="${DGM}"/>`) },
  { name: 'word/embeddings/oleObject1.bin', data: olePayload },
  { name: 'word/footnotes.xml', data: Buffer.from(footnotesXml) },
  { name: 'word/document.xml', data: Buffer.from(documentXml) }
]
const zipFixture = () => {
  const zip = new AdmZip()
  for (const part of parts()) zip.addFile(part.name, part.data)
  return zip.toBuffer()
}

const root = mkdtempSync(join(tmpdir(), 'lexicon-objects-smoke-'))
const checks = []
const pass = (name) => { checks.push(name); console.log(`PASS: ${name}`) }
const partXml = (bytes, partName) => new AdmZip(bytes).getEntry(partName).getData().toString()
const partBytes = (bytes, partName) => new AdmZip(bytes).getEntry(partName).getData()
const modelText = (value) => JSON.stringify(value)
const objectOf = (node) => (node?.content || []).find(child => child.type === 'wordObject')
const bindingOf = (node) => objectOf(node).attrs.wordObject

try {
  // ── Bundle the real main-process modules for node.exe ──
  const bundleDir = join(root, 'bundle')
  await build({
    entryPoints: [resolve('src/main/document-store.ts'), resolve('src/main/word-fidelity.ts'),
      resolve('src/main/ooxml/canonical-export.ts')],
    outdir: bundleDir, outExtension: { '.js': '.mjs' }, bundle: true, platform: 'node', format: 'esm',
    target: 'node20', logLevel: 'silent', external: ['electron', 'better-sqlite3'],
    // Bundled CommonJS dependencies (adm-zip) call require() for node builtins.
    banner: { js: "import { createRequire as __createRequire } from 'module'; const require = __createRequire(import.meta.url);" }
  })
  const load = async (name) => import(pathToFileURL(join(bundleDir, name)).href)
  const { DocumentStore } = await load('document-store.mjs')
  const { importWordFidelity, exportWordFidelity } = await load('word-fidelity.mjs')
  const { exportCanonicalDocx } = await load(join('ooxml', 'canonical-export.mjs'))

  const source = join(root, 'source.docx'), target = join(root, 'saved.docx')
  const original = zipFixture()
  writeFileSync(source, original)
  const originalHash = createHash('sha256').update(original).digest('hex')

  // ── Import through the real store ──
  const store = new DocumentStore({ bindingDirectory: join(root, 'bindings') })
  const opened = await store.openFile(source)
  const model = opened.model
  const equation = model.content[1], table = model.content[2], shapes = model.content[3]
  assert.equal(equation.type, 'paragraph')
  assert.equal(bindingOf(equation).kind, 'equation')
  assert.equal(equation.content[0].text, 'Area ')
  assert.equal(objectOf(equation).attrs.text, 'A=pi*r^2')
  assert.equal(bindingOf(equation).childOrdinal, 1)
  assert.deepEqual(bindingOf(equation).parts, [])
  // Structured equation capture: per-slot tokens plus a rendering tree.
  assert.deepEqual(bindingOf(equation).equation.tokens, [{ index: 0, text: 'A=pi*r^2', structure: 'run' }])
  assert.equal(JSON.stringify(bindingOf(equation).equation.tree),
    JSON.stringify({ type: 'group', children: [{ type: 'run', text: 'A=pi*r^2' }] }))
  const chartCell = table.content[0].content[0].content[0]
  assert.equal(bindingOf(chartCell).kind, 'chart')
  assert.equal(bindingOf(chartCell).docPrId, 21)
  assert.equal(bindingOf(chartCell).docPrName, 'Chart 1')
  assert.deepEqual(bindingOf(chartCell).relationshipIds, ['rId3'])
  assert.equal(bindingOf(chartCell).chart.partName, 'word/charts/chart1.xml')
  assert.equal(objectOf(chartCell).attrs.text, null)
  assert.match(bindingOf(chartCell).parts[0].checksum, /^sha256:[a-f0-9]{64}$/)
  // Bounded chart display capture: title, series caches, deterministic SVG.
  assert.equal(bindingOf(chartCell).chart.chartType, 'bar')
  assert.equal(bindingOf(chartCell).chart.title, 'Sales')
  assert.deepEqual(bindingOf(chartCell).chart.series, [{ name: 'North', categories: [], values: ['4', '9'] }])
  assert.match(bindingOf(chartCell).chart.svg, /^<svg/)
  const diagramCell = shapes.content[0].content[0].content[0]
  assert.equal(bindingOf(diagramCell).kind, 'diagram')
  assert.deepEqual(bindingOf(diagramCell).relationshipIds, ['rId4', 'rId5', 'rId6', 'rId7'])
  assert.equal(bindingOf(diagramCell).parts.length, 4)
  // SmartArt node texts with a proven text-synced cached drawing part.
  assert.deepEqual(bindingOf(diagramCell).diagram.nodeTexts, ['Alpha', 'Beta'])
  assert.equal(bindingOf(diagramCell).diagram.drawingSynced, true)
  assert.equal(bindingOf(diagramCell).diagram.drawingParts[0].partName, 'word/diagrams/drawing1.xml')
  const oleCell = shapes.content[0].content[1].content[0]
  assert.equal(bindingOf(oleCell).kind, 'embedded')
  assert.equal(bindingOf(oleCell).embedded.progId, 'Excel.Sheet.12')
  assert.equal(bindingOf(oleCell).embedded.drawAspect, 'Content')
  assert.equal(bindingOf(oleCell).embedded.byteLength, olePayload.length)
  const noteBody = model.content.find(node => ['wordNoteBody', 'footnoteContent'].includes(node.type))
  const noteParagraph = noteBody.type === 'wordNoteBody'
    ? noteBody.content.find(node => node.type === 'paragraph') : noteBody
  assert.equal(bindingOf(noteParagraph).kind, 'equation')
  assert.equal(objectOf(noteParagraph).attrs.text, 'E=mc^2')
  pass('real store import captures equation/chart/SmartArt/embedded provenance (body, table cells, note body)')

  // ── Read-only source slots captured alongside objects ──
  const slotOf = (node, kind) => (node?.content || []).find(child =>
    child.type === 'wordObject' && child.attrs.wordObject.kind === kind)
  const chartField = slotOf(chartCell, 'field')
  assert.equal(chartField.attrs.wordObject.field.form, 'complex')
  assert.equal(chartField.attrs.wordObject.field.locked, true)
  assert.equal(chartField.attrs.text, null)
  assert.match(chartField.attrs.wordObject.field.shapeChecksum, /^sha256:[a-f0-9]{64}$/)
  assert.equal(slotOf(chartCell, 'marker').attrs.wordObject.marker.role, 'bookmarkStart')
  const noteRevision = slotOf(noteParagraph, 'revision')
  assert.equal(noteRevision.attrs.wordObject.revision.change, 'insert')
  assert.match(noteRevision.attrs.wordObject.revision.checksum, /^sha256:[a-f0-9]{64}$/)
  pass('captured paragraphs carry read-only field/bookmark/tracked-change source slots')

  // ── Publish with bounded equation edits (per-token structured edit) ──
  const edited = structuredClone(model)
  objectOf(edited.content[1]).attrs.edit = { kind: 'equationTokens', tokens: ['A=pi*r^2 (rounded)'] }
  // The renderer keeps the flattened text attr in sync with the tokens.
  objectOf(edited.content[1]).attrs.text = 'A=pi*r^2 (rounded)'
  edited.content[1].content[0].text = 'Region '
  const editedNoteBody = edited.content.find(node => ['wordNoteBody', 'footnoteContent'].includes(node.type))
  const editedNoteParagraph = editedNoteBody.type === 'wordNoteBody'
    ? editedNoteBody.content.find(node => node.type === 'paragraph') : editedNoteBody
  objectOf(editedNoteParagraph).attrs.text = 'E=m*c^2'
  await store.saveFile(target, '', { documentId: 'objects-smoke', sourceFilePath: source, model: edited })
  const published = readFileSync(target)
  const publishedDocument = partXml(published, 'word/document.xml'), publishedFootnotes = partXml(published, 'word/footnotes.xml')
  assert.match(publishedDocument, /<m:t>A=pi\*r\^2 \(rounded\)<\/m:t>/)
  assert.match(publishedDocument, /<w:t xml:space="preserve">Region <\/w:t>/)
  assert.match(publishedFootnotes, /<m:t>E=m\*c\^2<\/m:t>/)
  // Unedited object bytes survive exactly.
  assert.equal(partXml(published, 'word/charts/chart1.xml'), chartXml)
  assert.equal(partBytes(published, 'word/embeddings/oleObject1.bin').equals(olePayload), true)
  assert.match(publishedDocument, /<wp:docPr id="21" name="Chart 1"\/>/)
  assert.match(publishedDocument, /r:dm="rId4" r:lo="rId5" r:qs="rId6" r:cs="rId7"/)
  assert.match(publishedDocument, /ProgID="Excel\.Sheet\.12"/)
  assert.match(publishedDocument, /<m:t>A=pi\*r\^2 \(rounded\)<\/m:t>/)
  assert.match(publishedDocument, /<w:t xml:space="preserve">Sales <\/w:t>/)
  assert.match(publishedDocument, /<w:t xml:space="preserve">Shapes <\/w:t>/)
  assert.match(publishedFootnotes, /<w:t xml:space="preserve">Mass <\/w:t>/)
  // Source slots are re-emitted byte-for-byte, including the never-parsed field
  // instruction and the tracked-change wrapper.
  assert.match(publishedDocument, /<w:fldChar w:fldCharType="begin" w:fldLock="1"\/>/)
  assert.match(publishedDocument, /<w:instrText xml:space="preserve"> REF target \\h <\/w:instrText>/)
  assert.match(publishedDocument, /<w:bookmarkStart w:id="7" w:name="target"\/>/)
  assert.match(publishedFootnotes, /<w:ins w:id="3" w:author="Ann"><w:r><w:t xml:space="preserve">revised<\/w:t><\/w:r><\/w:ins>/)
  pass('publication applies bounded equation text edits and preserves every other object byte')

  // ── Reopen across a fresh store (restart) and re-edit ──
  const restarted = new DocumentStore({ bindingDirectory: join(root, 'bindings') })
  const reopened = await restarted.openFile(target)
  assert.equal(objectOf(reopened.model.content[1]).attrs.text, 'A=pi*r^2 (rounded)')
  const again = structuredClone(reopened.model)
  // A whole-text edit supersedes the satisfied token edit (the renderer's
  // applyWordObjectText clears a pending edit request the same way).
  objectOf(again.content[1]).attrs.text = 'A=pi*r*r'
  objectOf(again.content[1]).attrs.edit = null
  await restarted.saveFile(target, '', { documentId: 'objects-smoke', sourceFilePath: target, model: again })
  assert.match(partXml(readFileSync(target), 'word/document.xml'), /<m:t>A=pi\*r\*r<\/m:t>/)
  assert.equal(partXml(readFileSync(target), 'word/charts/chart1.xml'), chartXml)
  pass('restart reopen re-derives provenance and applies a second bounded equation edit')

  // ── Refusals ──
  const baseline = importWordFidelity(original)
  const authored = structuredClone(baseline)
  const forged = structuredClone(authored.content[1])
  forged.attrs = { blockId: 'forged-object' }
  authored.content.push(forged)
  assert.throws(() => exportWordFidelity(original, baseline, authored), /require their captured source block/)
  const removed = structuredClone(baseline)
  removed.content[1].content.splice(1, 1)
  assert.throws(() => exportWordFidelity(original, baseline, removed), /cannot add, remove or reorder|object paragraphs cannot be replaced/)
  const readOnlyText = structuredClone(baseline)
  objectOf(readOnlyText.content[2].content[0].content[0].content[0]).attrs.text = 'not editable'
  assert.throws(() => exportWordFidelity(original, baseline, readOnlyText), /without editable text/)
  await assert.rejects(exportCanonicalDocx({ type: 'doc', content: [baseline.content[1]] }),
    /requires its original package|require their original package/)
  const forgedSlot = structuredClone(baseline)
  slotOf(forgedSlot.content[2].content[0].content[0].content[0], 'field').attrs.text = 'forged'
  assert.throws(() => exportWordFidelity(original, baseline, forgedSlot), /without editable text cannot carry a text value|source slots cannot carry a text value/)
  // Side-part edits (chart caches, SmartArt node texts) compile against the
  // captured bytes and publish through `exportWordFidelity` with updated
  // side parts and refreshed object bindings.
  const chartEdit = structuredClone(baseline)
  objectOf(chartEdit.content[2].content[0].content[0].content[0]).attrs.edit = { kind: 'chart', title: 'Costs' }
  const chartOut = exportWordFidelity(original, baseline, chartEdit)
  assert.equal(bindingOf(importWordFidelity(chartOut).content[2].content[0].content[0].content[0]).chart.title, 'Costs')
  const diagramEdit = structuredClone(baseline)
  objectOf(diagramEdit.content[3].content[0].content[0].content[0]).attrs.edit =
    { kind: 'diagram', nodeTexts: ['Gamma', 'Beta'] }
  const diagramOut = exportWordFidelity(original, baseline, diagramEdit)
  assert.deepEqual(bindingOf(importWordFidelity(diagramOut).content[3].content[0].content[0].content[0]).diagram.nodeTexts, ['Gamma', 'Beta'])
  pass('authored/removed/reordered/read-only object edits and new-document authoring refuse')
  pass('chart/diagram side-part edits publish and round-trip through exportWordFidelity')

  // ── Source package untouched ──
  assert.equal(createHash('sha256').update(readFileSync(source)).digest('hex'), originalHash)
  assert.equal(importWordFidelity(original).content.length, baseline.content.length)
  pass('source .docx is byte-identical after every publication')

  console.log(`MIXED OBJECT SMOKE PASSED (${checks.length} checks, artifacts ${root})`)
} finally {
  rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 })
}
