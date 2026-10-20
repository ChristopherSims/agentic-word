// Headless native smoke: proven structural revisions and comment replies go
// through the real prepare/ack transaction and the published package is
// validated by a real external converter. No Electron, no build step.
//
//   node scripts/annotation-structural-reply-smoke.mjs
//
// Covers:
//   - a proven inserted table row resolves against its exact row (accept keeps
//     the row, reject drops it) with a sealed canonical plan;
//   - a comment reply is created in comments.xml + commentsExtended.xml with an
//     exact parent linkage while the body part stays byte-identical;
//   - the published candidate bytes are re-imported and converted by
//     LibreOffice, so the result is a real Word package.
import { build } from 'esbuild'
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, existsSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import assert from 'node:assert/strict'
import AdmZip from 'adm-zip'

const repo = resolve(import.meta.dirname, '..')
mkdirSync(join(repo, 'tmp'), { recursive: true })
const root = mkdtempSync(join(repo, 'tmp', 'annotation-structural-reply-'))
const modulePath = join(root, 'annotation-native.mjs')
await build({
  stdin: {
    contents: [
      "export { readZipParts, writeZipParts } from './src/main/ooxml-zip'",
      "export { importWordFidelity } from './src/main/word-fidelity'",
      "export { prepareCanonicalWordCatalogChange, acknowledgeCanonicalWordCatalogPreparation } from './src/main/ooxml/annotation-preparation'"
    ].join(';'),
    resolveDir: repo, loader: 'ts'
  },
  outfile: modulePath, bundle: true, platform: 'node', format: 'esm', packages: 'external'
})
const {
  readZipParts, writeZipParts, importWordFidelity,
  prepareCanonicalWordCatalogChange, acknowledgeCanonicalWordCatalogPreparation
} = await import(pathToFileURL(modulePath).href)

const W = 'http://schemas.openxmlformats.org/wordprocessingml/2006/main'
const R = 'http://schemas.openxmlformats.org/officeDocument/2006/relationships'
const W14 = 'http://schemas.microsoft.com/office/word/2010/wordml'
const W15 = 'http://schemas.microsoft.com/office/word/2012/wordml'
const sha256 = value => createHash('sha256').update(value).digest('hex')
const relationships = entries => `<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">${entries.map(([id, type, target]) => `<Relationship Id="${id}" Type="${type}" Target="${target}"/>`).join('')}</Relationships>`

function packageWith({ body, comments, extended }) {
  const zip = new AdmZip()
  const add = (path, text) => zip.addFile(path, Buffer.from(text))
  add('[Content_Types].xml', '<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/><Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/><Override PartName="/word/comments.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.comments+xml"/><Override PartName="/word/commentsExtended.xml" ContentType="application/vnd.ms-word.commentsExtended+xml"/></Types>')
  add('_rels/.rels', relationships([['main', `${R}/officeDocument`, 'word/document.xml']]))
  add('word/document.xml', `<w:document xmlns:w="${W}" xmlns:w14="${W14}"><w:body>${body}<w:sectPr><w:pgSz w:w="12240" w:h="15840"/><w:pgMar w:top="1440" w:bottom="1440" w:left="1440" w:right="1440"/></w:sectPr></w:body></w:document>`)
  if (comments) add('word/comments.xml', comments)
  if (extended) add('word/commentsExtended.xml', extended)
  add('word/_rels/document.xml.rels', relationships([
    ...(comments ? [['comments', `${R}/comments`, 'comments.xml']] : []),
    ...(extended ? [['extended', 'http://schemas.microsoft.com/office/2011/relationships/commentsExtended', 'commentsExtended.xml']] : [])
  ]))
  return zip.toBuffer()
}

/** Drive the exact prepare/ack transaction the app uses, then publish. */
function prepareAndAcknowledge(bytes, operation, sequence) {
  const model = importWordFidelity(bytes)
  const prepared = prepareCanonicalWordCatalogChange({
    documentId: 'smoke-document', sequence, nonce: `smoke-nonce-${sequence}0000`,
    sourceBytes: bytes, baselineModel: model,
    expectedPackageHash: sha256(bytes), expectedModelHash: sha256(JSON.stringify(model)),
    operation
  })
  acknowledgeCanonicalWordCatalogPreparation(prepared.plan, {
    documentId: 'smoke-document',
    currentPackageHash: prepared.plan.sourcePackageHash,
    currentModelHash: prepared.plan.modelHash,
    acknowledgedPackageHash: prepared.plan.targetPackageHash,
    acknowledgedModelHash: prepared.plan.targetModelHash,
    sequence, lastAcceptedSequence: sequence - 1,
    expectedNonce: prepared.plan.nonce
  })
  const published = writeZipParts(prepared.candidateParts)
  assert.deepEqual(published, prepared.candidateBytes, 'published bytes must equal the acknowledged candidate')
  return { model, prepared, published }
}

const checks = []
const pass = text => { checks.push(text); console.log(`PASS: ${text}`) }

// ── 1. Proven structural revision: a deleted table row ──
const rows = `<w:tbl><w:tblPr/><w:tr><w:trPr><w:del w:id="1" w:author="Ann" w:date="2026-01-01T00:00:00Z"/></w:trPr><w:tc><w:p><w:r><w:t>DROPPED_ROW</w:t></w:r></w:p></w:tc></w:tr><w:tr><w:tc><w:p><w:r><w:t>KEPT_ROW</w:t></w:r></w:p></w:tc></w:tr></w:tbl>`
const structuralBytes = packageWith({ body: rows })
const structuralModel = importWordFidelity(structuralBytes)
const revisions = structuralModel.attrs.wordAnnotations.revisions
assert.equal(revisions.length, 1)
assert.equal(revisions[0].kind, 'row-delete')
assert.equal(revisions[0].readOnly, false)
const structural = prepareAndAcknowledge(structuralBytes, { op: 'revision-resolve', id: revisions[0].id, action: 'accept' }, 1)
assert.deepEqual(structural.prepared.plan.resolvedRevisions, [{ id: revisions[0].id, sourceId: '1', action: 'accept' }])
assert.equal(structural.prepared.plan.requiresModelReprojection, true)
const structuralXml = structural.prepared.candidateParts.find(part => part.name === 'word/document.xml').data.toString('utf8')
assert(!structuralXml.includes('DROPPED_ROW'))
assert(structuralXml.includes('KEPT_ROW'))
assert(!structuralXml.includes('w:del'))
const structuralReimport = importWordFidelity(structural.published)
assert.deepEqual(structuralReimport.attrs.wordAnnotations?.revisions ?? [], [])
pass('proven row-delete revision: prepare/ack sealed a plan and accept dropped exactly the source-owned row')

// ── 2. Comment reply creation (definition-only) ──
const comments = `<w:comments xmlns:w="${W}" xmlns:w14="${W14}"><w:comment w:id="0" w:author="Ann"><w:p w14:paraId="AABBCC01"><w:r><w:t>Root comment</w:t></w:r></w:p></w:comment></w:comments>`
const extended = `<w15:commentsEx xmlns:w15="${W15}"><w15:commentEx w15:paraId="AABBCC01"/></w15:commentsEx>`
const replyBytes = packageWith({ body: '<w:p><w:r><w:t>Body paragraph</w:t></w:r></w:p>', comments, extended })
const replyModel = importWordFidelity(replyBytes)
const reply = prepareAndAcknowledge(replyBytes, {
  op: 'comment-reply', id: 'comment-42', parentId: 'comment-0',
  author: 'Bea', initials: null, date: null, text: 'Reply text'
}, 1)
const replyReceipt = reply.prepared.plan
assert.equal(replyReceipt.bodyChanged, false)
assert.equal(replyReceipt.bodyModelPreserved, true)
assert.equal(replyReceipt.requiresModelReprojection, false)
assert.deepEqual(replyReceipt.createdComments, [{
  id: 'comment-42', sourceId: '1',
  thread: { paraId: '00000001', paraIdParent: 'AABBCC01', done: false }
}])
assert.deepEqual(replyReceipt.changedParts.sort(), ['word/comments.xml', 'word/commentsExtended.xml'])
const bodyBefore = readZipParts(replyBytes).find(part => part.name === 'word/document.xml').data
const bodyAfter = reply.prepared.candidateParts.find(part => part.name === 'word/document.xml').data
assert(bodyBefore.equals(bodyAfter), 'reply creation must not touch the body part')
const replyComments = reply.prepared.candidateParts.find(part => part.name === 'word/comments.xml').data.toString('utf8')
const replyExtended = reply.prepared.candidateParts.find(part => part.name === 'word/commentsExtended.xml').data.toString('utf8')
assert(replyComments.includes('>Reply text<'))
assert(/w14:paraId="00000001"/.test(replyComments))
assert(replyExtended.includes('w15:paraId="00000001" w15:paraIdParent="AABBCC01"'))
const replyReimport = importWordFidelity(reply.published)
const reimportedReply = replyReimport.attrs.wordAnnotations.comments.find(comment => comment.sourceId === '1')
assert.deepEqual(reimportedReply.thread, { paraId: '00000001', paraIdParent: 'AABBCC01', done: false })
assert.equal(reimportedReply.text, 'Reply text')
assert.equal(replyModel.attrs.wordAnnotations.comments.length, 1)
pass('comment reply: exact parent linkage written, body part byte-identical, reimport proves the thread')

// ── 2b. Reply reanchoring (definition-only, one attribute span) ──
const threadComments = `<w:comments xmlns:w="${W}" xmlns:w14="${W14}">` +
  `<w:comment w:id="0"><w:p w14:paraId="AABBCC01"><w:r><w:t>Root A</w:t></w:r></w:p></w:comment>` +
  `<w:comment w:id="1"><w:p w14:paraId="AABBCC02"><w:r><w:t>Reply B</w:t></w:r></w:p></w:comment>` +
  `<w:comment w:id="2"><w:p w14:paraId="AABBCC03"><w:r><w:t>Root C</w:t></w:r></w:p></w:comment>` +
  `</w:comments>`
const threadExtended = `<w15:commentsEx xmlns:w15="${W15}">` +
  `<w15:commentEx w15:paraId="AABBCC01"/>` +
  `<w15:commentEx w15:paraId="AABBCC02" w15:paraIdParent="AABBCC01"/>` +
  `<w15:commentEx w15:paraId="AABBCC03"/>` +
  `</w15:commentsEx>`
const reanchorBytes = packageWith({ body: '<w:p><w:r><w:t>Body paragraph</w:t></w:r></w:p>', comments: threadComments, extended: threadExtended })
const reanchor = prepareAndAcknowledge(reanchorBytes, { op: 'comment-reanchor', id: 'comment-1', parentId: 'comment-2' }, 1)
const reanchorPlan = reanchor.prepared.plan
assert.deepEqual(reanchorPlan.reanchoredComments, [
  { id: 'comment-1', sourceId: '1', paraId: 'AABBCC02', paraIdParent: 'AABBCC03' }
])
assert.equal(reanchorPlan.bodyChanged, false)
assert.equal(reanchorPlan.bodyModelPreserved, true)
assert.equal(reanchorPlan.requiresModelReprojection, false)
assert.deepEqual(reanchorPlan.changedParts, ['word/commentsExtended.xml'])
const reanchorParts = name => reanchor.prepared.candidateParts.find(part => part.name === name).data
const reanchorSource = readZipParts(reanchorBytes)
assert(reanchorParts('word/document.xml').equals(reanchorSource.find(part => part.name === 'word/document.xml').data))
assert(reanchorParts('word/comments.xml').equals(reanchorSource.find(part => part.name === 'word/comments.xml').data))
assert.equal(reanchorParts('word/commentsExtended.xml').toString('utf8'),
  threadExtended.replace('w15:paraIdParent="AABBCC01"', 'w15:paraIdParent="AABBCC03"'))
const reanchorReimport = importWordFidelity(reanchor.published)
const reanchorAttrs = reanchorReimport.attrs.wordAnnotations.comments
assert.deepEqual(reanchorAttrs.find(comment => comment.sourceId === '1').thread,
  { paraId: 'AABBCC02', paraIdParent: 'AABBCC03', done: false })
assert.equal(reanchorAttrs.find(comment => comment.sourceId === '0').thread.paraIdParent, null)
pass('reply reanchoring: only the captured parent linkage moved and the reimport proves the new thread')

// ── 2c. Proven paragraph-mark merge (reject of an inserted mark) ──
const markBytes = packageWith({
  body: '<w:p><w:pPr><w:rPr><w:ins w:id="7" w:author="Ann"/></w:rPr></w:pPr><w:r><w:t>FIRST_HALF</w:t></w:r></w:p>' +
    '<w:p><w:r><w:t>SECOND_HALF</w:t></w:r></w:p>'
})
const markModel = importWordFidelity(markBytes)
const markRevision = markModel.attrs.wordAnnotations.revisions[0]
assert.equal(markRevision.kind, 'paragraph-mark-insert')
assert.equal(markRevision.readOnly, false)
const markBlocksBefore = markModel.content.length
const mark = prepareAndAcknowledge(markBytes, { op: 'revision-resolve', id: markRevision.id, action: 'reject' }, 1)
assert.deepEqual(mark.prepared.plan.resolvedRevisions, [{ id: markRevision.id, sourceId: '7', action: 'reject' }])
assert.deepEqual(mark.prepared.plan.freshNodeIds, [])
const markXml = mark.prepared.candidateParts.find(part => part.name === 'word/document.xml').data.toString('utf8')
assert(!markXml.includes('w:ins'))
assert(markXml.includes('FIRST_HALF') && markXml.includes('SECOND_HALF'))
assert.equal((markXml.match(/<w:p>/g) ?? []).length, 1, 'the two paragraphs must merge into one')
const markReimport = importWordFidelity(mark.published)
assert.equal(markReimport.content.length, markBlocksBefore - 1)
assert.equal(markReimport.content.length, mark.prepared.targetModel.content.length)
assert.deepEqual(markReimport.attrs.wordAnnotations?.revisions ?? [], [])
pass('paragraph-mark merge: reject joined the two proven paragraphs with no fresh block identities')

// ── 2d. Compound numbering revision backed by a w:pPrChange snapshot ──
const numberingBody = '<w:p><w:pPr><w:numPr><w:ilvl w:val="1"/><w:numId w:val="9"/>' +
  '<w:numberingChange w:id="8" w:author="Ann" w:original="1."/></w:numPr>' +
  '<w:pPrChange w:id="9" w:author="Ann"><w:pPr><w:numPr><w:ilvl w:val="0"/><w:numId w:val="4"/></w:numPr></w:pPr></w:pPrChange>' +
  '</w:pPr><w:r><w:t>NUMBERED_ITEM</w:t></w:r></w:p>'
const numberingBytes = packageWith({ body: numberingBody })
const numberingRevisions = importWordFidelity(numberingBytes).attrs.wordAnnotations.revisions
const marker = numberingRevisions.find(revision => revision.kind === 'numbering')
const snapshot = numberingRevisions.find(revision => revision.kind === 'paragraph-format')
assert.equal(marker.readOnly, false)
assert.equal(marker.pairedSourceId, snapshot.sourceId)
assert.equal(snapshot.pairedSourceId, marker.sourceId)
// Reject restores the exact previous numbering and drops both records.
const restored = prepareAndAcknowledge(numberingBytes, { op: 'revision-resolve', id: marker.id, action: 'reject' }, 1)
// The paired snapshot resolves atomically with the marker (one decision).
assert.deepEqual(restored.prepared.plan.resolvedRevisions, [
  { id: marker.id, sourceId: '8', action: 'reject' },
  { id: snapshot.id, sourceId: '9', action: 'reject' }
])
const restoredXml = restored.prepared.candidateParts.find(part => part.name === 'word/document.xml').data.toString('utf8')
assert(restoredXml.includes('w:numId w:val="4"'))
assert(!restoredXml.includes('w:numId w:val="9"'))
assert(!restoredXml.includes('numberingChange') && !restoredXml.includes('pPrChange'))
assert.deepEqual(importWordFidelity(restored.published).attrs.wordAnnotations?.revisions ?? [], [])
// Accept of the snapshot record is the same atomic history.
const kept = prepareAndAcknowledge(numberingBytes, { op: 'revision-resolve', id: snapshot.id, action: 'accept' }, 1)
const keptXml = kept.prepared.candidateParts.find(part => part.name === 'word/document.xml').data.toString('utf8')
assert(keptXml.includes('w:numId w:val="9"'))
assert(!keptXml.includes('numberingChange') && !keptXml.includes('pPrChange'))
pass('compound numbering: reject restored the snapshot exactly; accept via the paired snapshot dropped both records')

// ── 2e. Classic comment reply bootstrap (fresh commentsExtended part) ──
const classicComments = `<w:comments xmlns:w="${W}"><w:comment w:id="0" w:author="Ann"><w:p><w:r><w:t>Classic root</w:t></w:r></w:p></w:comment></w:comments>`
const classicBytes = packageWith({ body: '<w:p><w:r><w:t>Body paragraph</w:t></w:r></w:p>', comments: classicComments, extended: null })
const classicModel = importWordFidelity(classicBytes)
assert.equal(classicModel.attrs.wordAnnotations.comments[0].thread, null)
const classicReply = prepareAndAcknowledge(classicBytes, {
  op: 'comment-reply', id: 'comment-7', parentId: 'comment-0',
  author: 'Bea', initials: null, date: null, text: 'Bootstrapped reply'
}, 1)
assert.deepEqual(classicReply.prepared.plan.bootstrappedThreads, [
  { id: 'comment-0', sourceId: '0', paraId: '00000001' }
])
assert.deepEqual(classicReply.prepared.plan.createdComments, [{
  id: 'comment-7', sourceId: '1',
  thread: { paraId: '00000002', paraIdParent: '00000001', done: false }
}])
const classicParts = name => classicReply.prepared.candidateParts.find(part => part.name === name)
assert(classicParts('word/commentsExtended.xml'), 'the bootstrap must publish a commentsExtended part')
assert(classicReply.prepared.plan.changedParts.includes('[Content_Types].xml'))
const classicExtendedXml = classicParts('word/commentsExtended.xml').data.toString('utf8')
assert(classicExtendedXml.includes('<w15:commentEx w15:paraId="00000001"/>'))
assert(classicExtendedXml.includes('w15:paraIdParent="00000001"'))
const classicCommentsXml = classicParts('word/comments.xml').data.toString('utf8')
assert(classicCommentsXml.includes('w14:paraId="00000001"'))
const classicReimport = importWordFidelity(classicReply.published)
const classicCatalog = classicReimport.attrs.wordAnnotations.comments
assert.deepEqual(classicCatalog.find(comment => comment.sourceId === '0').thread,
  { paraId: '00000001', paraIdParent: null, done: false })
assert.deepEqual(classicCatalog.find(comment => comment.sourceId === '1').thread,
  { paraId: '00000002', paraIdParent: '00000001', done: false })
pass('classic reply bootstrap: paragraph identity migrated, commentsExtended part created, thread reimports')

// ── 2f. Non-leaf reply reanchoring carries the whole captured subtree ──
const nestedComments = `<w:comments xmlns:w="${W}" xmlns:w14="${W14}">` +
  `<w:comment w:id="0"><w:p w14:paraId="AABBCC01"><w:r><w:t>Root A</w:t></w:r></w:p></w:comment>` +
  `<w:comment w:id="1"><w:p w14:paraId="AABBCC02"><w:r><w:t>Reply B</w:t></w:r></w:p></w:comment>` +
  `<w:comment w:id="2"><w:p w14:paraId="AABBCC05"><w:r><w:t>Reply E</w:t></w:r></w:p></w:comment>` +
  `<w:comment w:id="3"><w:p w14:paraId="AABBCC06"><w:r><w:t>Root C</w:t></w:r></w:p></w:comment>` +
  `</w:comments>`
const nestedExtended = `<w15:commentsEx xmlns:w15="${W15}">` +
  `<w15:commentEx w15:paraId="AABBCC01"/>` +
  `<w15:commentEx w15:paraId="AABBCC02" w15:paraIdParent="AABBCC01"/>` +
  `<w15:commentEx w15:paraId="AABBCC05" w15:paraIdParent="AABBCC02"/>` +
  `<w15:commentEx w15:paraId="AABBCC06"/>` +
  `</w15:commentsEx>`
const nestedBytes = packageWith({ body: '<w:p><w:r><w:t>Body paragraph</w:t></w:r></w:p>', comments: nestedComments, extended: nestedExtended })
const subtree = prepareAndAcknowledge(nestedBytes, { op: 'comment-reanchor', id: 'comment-1', parentId: 'comment-3' }, 1)
assert.deepEqual(subtree.prepared.plan.reanchoredComments, [
  { id: 'comment-1', sourceId: '1', paraId: 'AABBCC02', paraIdParent: 'AABBCC06' }
])
const subtreeExtendedXml = subtree.prepared.candidateParts
  .find(part => part.name === 'word/commentsExtended.xml').data.toString('utf8')
// Only the moved root's parent attribute changed; the child's linkage to the
// moved reply is byte-identical (the subtree travels with it).
assert(subtreeExtendedXml.includes('<w15:commentEx w15:paraId="AABBCC02" w15:paraIdParent="AABBCC06"/>'))
assert(subtreeExtendedXml.includes('<w15:commentEx w15:paraId="AABBCC05" w15:paraIdParent="AABBCC02"/>'))
const subtreeReimport = importWordFidelity(subtree.published).attrs.wordAnnotations.comments
assert.deepEqual(subtreeReimport.find(comment => comment.sourceId === '2').thread,
  { paraId: 'AABBCC05', paraIdParent: 'AABBCC02', done: false })
pass('non-leaf reanchoring: only the moved root linkage changed; the subtree traveled with it')

// ── 3. The published packages are real Word packages (LibreOffice) ──
const convertible = [
  ['structural', structural.published],
  ['reply', reply.published],
  ['reanchor', reanchor.published],
  ['paragraph-mark-merge', mark.published],
  ['numbering-compound-restore', restored.published],
  ['classic-reply-bootstrap', classicReply.published],
  ['subtree-reanchor', subtree.published]
]
for (const [name, bytes] of convertible) {
  const source = join(root, `${name}.docx`)
  writeFileSync(source, bytes, { flag: 'wx' })
  const profile = mkdtempSync(join(root, `profile-${name}-`))
  const result = spawnSync('C:\\Program Files\\LibreOffice\\program\\soffice.com',
    [`-env:UserInstallation=${pathToFileURL(profile).href}`, '--headless', '--nologo', '--nodefault', '--norestore',
      '--convert-to', 'pdf', '--outdir', root, source],
    { encoding: 'utf8', windowsHide: true, timeout: 120000 })
  assert.equal(result.error, undefined)
  assert.equal(result.status, 0, result.stderr)
  const pdf = join(root, `${name}.pdf`)
  assert(existsSync(pdf))
  assert.equal(readFileSync(pdf).subarray(0, 5).toString(), '%PDF-')
  pass(`${name}: published package converts with real LibreOffice (${pdf})`)
}

console.log(`Artifacts: ${root}`)
console.log(`${checks.length} checks passed`)
