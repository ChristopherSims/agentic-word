// REAL Electron annotation smoke (distinct from the headless
// `annotation-structural-reply-smoke.mjs`): every case is driven through the
// live app — `native_document_edit` in the agent tool bridge, the native
// review queue (Approve then Accept All), the staged candidate, explicit
// publication with `ooxmlMutation.apply`, then a restart/reopen.
//
//   node scripts/annotation-native-electron-smoke.mjs
//
// Requires an existing build (`out/main/index.js`) and the repo's Electron.
// It never launches a provider and never writes to the repository: every
// fixture, profile and artifact lives under a fresh OS temp directory.
//
// Covers, for each case: the original source bytes are unchanged until the
// explicit publish, the published package matches the prepared candidate
// exactly, and a fresh process reopens it with the resolved semantics.
//   - row-delete: a proven deleted table row resolves (Accept All) and the
//     row plus its marker disappear from word/document.xml.
//   - section snapshot: a section property revision resolves by restoring the
//     exact previous `w:pgSz` snapshot.
//   - reply creation: a captured modern-comment reply is created with its
//     exact `w15:paraIdParent` linkage while the body part stays byte-identical.
//   - reply reanchoring: a proven leaf reply relocates its captured parent
//     linkage, and only that attribute span changes.
//   - paragraph-mark merge: rejecting a proven inserted mark joins the two
//     adjacent paragraphs into one block.
//   - compound numbering: a `w:numberingChange` backed by its `w:pPrChange`
//     snapshot restores the exact previous numbering on reject.
//   - classic reply bootstrap: replying to a classic comment migrates its
//     paragraph identity and creates the commentsExtended part.
//   - non-leaf reanchor: a reply with its own reply relocates; only the moved
//     root's linkage changes and the subtree travels with it.
import { _electron } from 'playwright-core'
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { spawnSync } from 'node:child_process'
import assert from 'node:assert/strict'
import AdmZip from 'adm-zip'
import { closeTestElectronWithoutSaving } from './test-electron-close.mjs'

const root = mkdtempSync(join(tmpdir(), 'lexicon-annotation-native-'))
const W = 'http://schemas.openxmlformats.org/wordprocessingml/2006/main'
const W14 = 'http://schemas.microsoft.com/office/word/2010/wordml'
const W15 = 'http://schemas.microsoft.com/office/word/2012/wordml'
const R = 'http://schemas.openxmlformats.org/officeDocument/2006/relationships'
const EXTENDED_REL = 'http://schemas.microsoft.com/office/2011/relationships/commentsExtended'
const relationships = entries => `<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">${entries.map(([id, type, target]) => `<Relationship Id="${id}" Type="${type}" Target="${target}"/>`).join('')}</Relationships>`

/** Minimal verified package; optional comment parts keep their exact rels. */
function fixture(name, { body, comments, extended, sectPr }) {
  const zip = new AdmZip()
  const add = (path, text) => zip.addFile(path, Buffer.from(text))
  add('[Content_Types].xml',
    '<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">' +
    '<Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>' +
    '<Default Extension="xml" ContentType="application/xml"/>' +
    '<Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/>' +
    (comments ? '<Override PartName="/word/comments.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.comments+xml"/>' : '') +
    (extended ? '<Override PartName="/word/commentsExtended.xml" ContentType="application/vnd.ms-word.commentsExtended+xml"/>' : '') +
    '</Types>')
  add('_rels/.rels', relationships([['main', `${R}/officeDocument`, 'word/document.xml']]))
  add('word/document.xml',
    `<w:document xmlns:w="${W}" xmlns:w14="${W14}"><w:body>${body}` +
    (sectPr ?? `<w:sectPr><w:pgSz w:w="12240" w:h="15840"/><w:pgMar w:top="1440" w:bottom="1440" w:left="1440" w:right="1440"/></w:sectPr>`) +
    `</w:body></w:document>`)
  if (comments) add('word/comments.xml', comments)
  if (extended) add('word/commentsExtended.xml', extended)
  add('word/_rels/document.xml.rels', relationships([
    ...(comments ? [['comments', `${R}/comments`, 'comments.xml']] : []),
    ...(extended ? [['extended', EXTENDED_REL, 'commentsExtended.xml']] : [])
  ]))
  const path = join(root, `${name}.docx`)
  writeFileSync(path, zip.toBuffer())
  return path
}

/** Raw part bytes, or null when the part does not exist. */
const zipEntry = (path, name) => new AdmZip(readFileSync(path)).getEntry(name)?.getData() ?? null
const textOf = (path, name) => zipEntry(path, name)?.toString('utf8') ?? null

// ── Fixtures ──
const droppedRow =
  '<w:tbl><w:tblPr/>' +
  '<w:tr><w:trPr><w:del w:id="1" w:author="Ann" w:date="2026-01-01T00:00:00Z"/></w:trPr>' +
  '<w:tc><w:p><w:r><w:t>DROPPED_ROW</w:t></w:r></w:p></w:tc></w:tr>' +
  '<w:tr><w:tc><w:p><w:r><w:t>KEPT_ROW</w:t></w:r></w:p></w:tc></w:tr></w:tbl>'
const margins = '<w:pgMar w:top="1440" w:bottom="1440" w:left="1440" w:right="1440"/>'
const sectionBody = '<w:p><w:r><w:t>Section body</w:t></w:r></w:p>'
const sectionSectPr =
  '<w:sectPr><w:pgSz w:w="11906" w:h="16838"/>' + margins +
  '<w:sectPrChange w:id="4" w:author="Ann"><w:sectPr><w:pgSz w:w="12240" w:h="15840"/>' + margins + '</w:sectPr></w:sectPrChange>' +
  '</w:sectPr>'

const rootComments =
  `<w:comments xmlns:w="${W}" xmlns:w14="${W14}">` +
  `<w:comment w:id="0" w:author="Ann"><w:p w14:paraId="AABBCC01"><w:r><w:t>Root comment</w:t></w:r></w:p></w:comment>` +
  `</w:comments>`
const rootExtended =
  `<w15:commentsEx xmlns:w15="${W15}"><w15:commentEx w15:paraId="AABBCC01"/></w15:commentsEx>`

const threadComments =
  `<w:comments xmlns:w="${W}" xmlns:w14="${W14}">` +
  `<w:comment w:id="0" w:author="Ann"><w:p w14:paraId="AABBCC01"><w:r><w:t>Root A</w:t></w:r></w:p></w:comment>` +
  `<w:comment w:id="1" w:author="Bea"><w:p w14:paraId="AABBCC02"><w:r><w:t>Reply B</w:t></w:r></w:p></w:comment>` +
  `<w:comment w:id="2" w:author="Cid"><w:p w14:paraId="AABBCC03"><w:r><w:t>Root C</w:t></w:r></w:p></w:comment>` +
  `</w:comments>`
const threadExtended =
  `<w15:commentsEx xmlns:w15="${W15}">` +
  `<w15:commentEx w15:paraId="AABBCC01"/>` +
  `<w15:commentEx w15:paraId="AABBCC02" w15:paraIdParent="AABBCC01"/>` +
  `<w15:commentEx w15:paraId="AABBCC03"/>` +
  `</w15:commentsEx>`

// Paragraph-mark insertion between two compatible paragraphs; rejecting it
// merges them back into one.
const markMerge =
  '<w:p><w:pPr><w:rPr><w:ins w:id="7" w:author="Ann"/></w:rPr></w:pPr><w:r><w:t>FIRST_HALF </w:t></w:r></w:p>' +
  '<w:p><w:r><w:t>SECOND_HALF</w:t></w:r></w:p>'

// A `w:numberingChange` backed by a full `w:pPrChange` snapshot of the exact
// previous paragraph properties.
const numberingBody =
  '<w:p><w:pPr><w:numPr><w:ilvl w:val="1"/><w:numId w:val="9"/>' +
  '<w:numberingChange w:id="8" w:author="Ann" w:original="1."/></w:numPr>' +
  '<w:pPrChange w:id="9" w:author="Ann"><w:pPr><w:numPr><w:ilvl w:val="0"/><w:numId w:val="4"/></w:numPr></w:pPr></w:pPrChange>' +
  '</w:pPr><w:r><w:t>NUMBERED_ITEM</w:t></w:r></w:p>'

// A classic comment: no w14:paraId, no commentsExtended part at all.
const classicComments =
  `<w:comments xmlns:w="${W}">` +
  `<w:comment w:id="0" w:author="Ann"><w:p><w:r><w:t>Classic root</w:t></w:r></w:p></w:comment>` +
  `</w:comments>`

// Root A, non-leaf reply B (with reply E hanging from it) and root C.
const nestedComments =
  `<w:comments xmlns:w="${W}" xmlns:w14="${W14}">` +
  `<w:comment w:id="0" w:author="Ann"><w:p w14:paraId="AABBCC01"><w:r><w:t>Root A</w:t></w:r></w:p></w:comment>` +
  `<w:comment w:id="1" w:author="Bea"><w:p w14:paraId="AABBCC02"><w:r><w:t>Reply B</w:t></w:r></w:p></w:comment>` +
  `<w:comment w:id="2" w:author="Cid"><w:p w14:paraId="AABBCC05"><w:r><w:t>Reply E</w:t></w:r></w:p></w:comment>` +
  `<w:comment w:id="3" w:author="Dee"><w:p w14:paraId="AABBCC06"><w:r><w:t>Root C</w:t></w:r></w:p></w:comment>` +
  `</w:comments>`
const nestedExtended =
  `<w15:commentsEx xmlns:w15="${W15}">` +
  `<w15:commentEx w15:paraId="AABBCC01"/>` +
  `<w15:commentEx w15:paraId="AABBCC02" w15:paraIdParent="AABBCC01"/>` +
  `<w15:commentEx w15:paraId="AABBCC05" w15:paraIdParent="AABBCC02"/>` +
  `<w15:commentEx w15:paraId="AABBCC06"/>` +
  `</w15:commentsEx>`

const cases = [
  {
    name: 'classic-resolve',
    path: fixture('classic-resolve', { body: '<w:p><w:r><w:t>Classic status body</w:t></w:r></w:p>', comments: classicComments, extended: null }),
    operation: () => ({ op: 'comment-status', id: 'comment-0', status: 'resolved' }),
    pending: false
  },
  {
    name: 'row-delete',
    path: fixture('row-delete', { body: droppedRow }),
    operation: id => ({ op: 'revision-resolve', id, action: 'accept' }),
    pending: true
  },
  {
    name: 'paragraph-mark-merge',
    path: fixture('paragraph-mark-merge', { body: markMerge }),
    operation: id => ({ op: 'revision-resolve', id, action: 'reject' }),
    pending: true
  },
  {
    name: 'numbering-compound',
    path: fixture('numbering-compound', { body: numberingBody }),
    operation: id => ({ op: 'revision-resolve', id, action: 'reject' }),
    pending: true
  },
  {
    name: 'classic-reply-bootstrap',
    path: fixture('classic-reply-bootstrap', { body: '<w:p><w:r><w:t>Body paragraph</w:t></w:r></w:p>', comments: classicComments, extended: null }),
    operation: () => ({ op: 'comment-reply', id: 'comment-9', parentId: 'comment-0', author: 'Bea', initials: null, date: null, text: 'Answer' }),
    pending: false
  },
  {
    name: 'subtree-reanchor',
    path: fixture('subtree-reanchor', { body: '<w:p><w:r><w:t>Body paragraph</w:t></w:r></w:p>', comments: nestedComments, extended: nestedExtended }),
    operation: () => ({ op: 'comment-reanchor', id: 'comment-1', parentId: 'comment-3' }),
    pending: false
  },
  {
    name: 'section-snapshot',
    path: fixture('section-snapshot', { body: sectionBody, sectPr: sectionSectPr }),
    operation: id => ({ op: 'revision-resolve', id, action: 'reject' }),
    pending: true
  },
  {
    name: 'reply-creation',
    path: fixture('reply-creation', { body: '<w:p><w:r><w:t>Body paragraph</w:t></w:r></w:p>', comments: rootComments, extended: rootExtended }),
    operation: () => ({ op: 'comment-reply', id: 'comment-9', parentId: 'comment-0', author: 'Bea', initials: null, date: null, text: 'Answer' }),
    pending: false
  },
  {
    name: 'reply-reanchor',
    path: fixture('reply-reanchor', { body: '<w:p><w:r><w:t>Body paragraph</w:t></w:r></w:p>', comments: threadComments, extended: threadExtended }),
    operation: () => ({ op: 'comment-reanchor', id: 'comment-1', parentId: 'comment-2' }),
    pending: false
  }
]

// Pre-flight: materialize the fixtures without launching Electron so the
// exact packages can be inspected or validated by another harness.
if (process.argv.includes('--fixtures-only')) {
  for (const item of cases) console.log(`${item.name}\t${item.path}`)
  console.log(`Artifacts: ${root}`)
  process.exit(0)
}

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
  await closeTestElectronWithoutSaving(app)
  app = undefined
}

async function open(path, pending = false) {
  await app.evaluate(({ dialog }, path) => { dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [path] }) }, path)
  await page.getByRole('button', { name: 'Open Document', exact: true }).click()
  await page.waitForFunction(pending => {
    const model = document.querySelector('.tiptap').editor.getJSON()
    return model.attrs.wordSections && (!pending || model.attrs.wordAnnotations?.revisions.some(revision => revision.state === 'pending'))
  }, pending)
}

const model = () => page.evaluate(() => document.querySelector('.tiptap').editor.getJSON())
const pendingRevisionId = async () => {
  const id = await page.evaluate(() => document.querySelector('.tiptap').editor.getJSON()
    .attrs.wordAnnotations?.revisions?.find(revision => revision.state === 'pending')?.id)
  assert.ok(id, 'the opened document must expose one pending revision')
  return id
}

/**
 * Run one operation through the live agent bridge: the reviewed tool call is
 * approved, the prepared canonical target is accepted in the review list, and
 * only then is the staged candidate published.
 */
async function review(path, operation) {
  await page.evaluate(({ path, operation }) => {
    window.__done = false
    const editor = document.querySelector('.tiptap').editor
    window.wordapp.agent.executeTool('native_document_edit',
      { version: 1, domain: 'annotation', operation },
      { documentId: localStorage.getItem('lexicon-active-document-id'), documentContent: editor.getHTML(),
        currentFilePath: path, currentBranch: 'main' })
      .then(result => { window.__result = result; window.__done = true })
  }, { path, operation })
  const deadline = Date.now() + 45000
  let approved = false
  while (Date.now() < deadline && !await page.evaluate(() => window.__done)) {
    for (const name of ['Approve', 'Accept All']) {
      if (name === 'Approve' && approved) continue
      const button = page.getByRole('button', { name, exact: true })
      if (await button.isVisible().catch(() => false)) { if (name === 'Approve') approved = true; await button.click() }
    }
    await page.waitForTimeout(100)
  }
  const result = await page.evaluate(() => window.__result)
  assert.equal(result?.success, true, JSON.stringify(result))
  return result
}

/** Publish the staged candidate and return the raw parts of the result. */
async function publish(path) {
  const applied = await page.evaluate(path => window.wordapp.ooxmlMutation.apply(path), path)
  assert.equal(applied.status, 'saved', JSON.stringify(applied))
  return { document: textOf(path, 'word/document.xml'), comments: textOf(path, 'word/comments.xml'), extended: textOf(path, 'word/commentsExtended.xml') }
}

try {
  await launch()
  for (const item of cases) {
    const original = readFileSync(item.path)
    const originalDocument = zipEntry(item.path, 'word/document.xml')
    const originalComments = zipEntry(item.path, 'word/comments.xml')
    const originalExtended = zipEntry(item.path, 'word/commentsExtended.xml')
    await open(item.path, item.pending)
    const id = item.pending ? await pendingRevisionId() : null
    await review(item.path, item.operation(id))
    // Nothing is written until the explicit publish.
    assert(readFileSync(item.path).equals(original), `${item.name}: source bytes changed during review`)
    const published = await publish(item.path)
    await page.screenshot({ path: join(root, `${item.name}.png`) })

    if (item.name === 'row-delete') {
      assert(!published.document.includes('DROPPED_ROW'), 'the deleted row must be gone')
      assert(published.document.includes('KEPT_ROW'), 'the surviving row must remain')
      assert(!published.document.includes('w:del'), 'the row marker must be gone')
    }
    if (item.name === 'section-snapshot') {
      // Reject restores the exact previous snapshot and drops the change record.
      assert(published.document.includes('w:w="12240"'), 'the previous page size must be restored')
      assert(published.document.includes('w:h="15840"'), 'the previous page height must be restored')
      assert(!published.document.includes('sectPrChange'), 'the section change record must be gone')
      assert(!published.document.includes('w:w="11906"'), 'the revised page size must be gone')
    }
    if (item.name === 'reply-creation') {
      assert(zipEntry(item.path, 'word/document.xml').equals(originalDocument), 'the body part must stay byte-identical')
      assert(originalComments && !originalComments.toString('utf8').includes('>Answer<'), 'the fixture starts with a root but without the new reply')
      assert(published.comments.includes('>Answer<'), 'the reply definition must be written')
      assert(/w14:paraId="00000001"/.test(published.comments), 'the reply paragraph identity must be allocated')
      assert(published.extended.includes('<w15:commentEx w15:paraId="00000001" w15:paraIdParent="AABBCC01"/>'),
        'the exact captured parent linkage must be written')
    }
    if (item.name === 'reply-reanchor') {
      assert(zipEntry(item.path, 'word/document.xml').equals(originalDocument), 'the body part must stay byte-identical')
      assert(zipEntry(item.path, 'word/comments.xml').equals(originalComments), 'the definition part must stay byte-identical')
      assert.equal(published.extended,
        originalExtended.toString('utf8').replace('w15:paraIdParent="AABBCC01"', 'w15:paraIdParent="AABBCC03"'),
        'only the captured parent linkage may change')
    }
    if (item.name === 'paragraph-mark-merge') {
      assert(!published.document.includes('w:ins'), 'the mark insertion marker must be gone')
      assert(published.document.includes('FIRST_HALF') && published.document.includes('SECOND_HALF'),
        'both paragraph halves must survive the merge')
      assert.equal((published.document.match(/<w:p>/g) ?? []).length, 1, 'the two paragraphs must merge into one')
    }
    if (item.name === 'numbering-compound') {
      // Reject restores the exact previous numbering and drops both records.
      assert(published.document.includes('w:numId w:val="4"'), 'the previous numbering must be restored')
      assert(published.document.includes('w:ilvl w:val="0"'), 'the previous level must be restored')
      assert(!published.document.includes('w:numId w:val="9"'), 'the revised numbering must be gone')
      assert(!published.document.includes('numberingChange'), 'the numbering marker must be gone')
      assert(!published.document.includes('pPrChange'), 'the snapshot record must be gone')
    }
    if (item.name === 'classic-reply-bootstrap') {
      assert(zipEntry(item.path, 'word/document.xml').equals(originalDocument), 'the body part must stay byte-identical')
      assert.equal(originalExtended, null, 'the fixture starts without a commentsExtended part')
      assert(published.extended, 'the bootstrap must create the commentsExtended part')
      assert(published.comments.includes('w14:paraId="00000001"'), 'the classic root paragraph identity must be migrated')
      assert(published.comments.includes('>Answer<'), 'the reply definition must be written')
      assert(published.extended.includes('<w15:commentEx w15:paraId="00000001"/>'), 'the root thread entry must be created')
      assert(published.extended.includes('w15:paraIdParent="00000001"'), 'the reply linkage must hang from the bootstrapped root')
    }
    if (item.name === 'classic-resolve') {
      assert(zipEntry(item.path, 'word/document.xml').equals(originalDocument))
      assert.equal(originalExtended, null)
      assert(published.comments.includes('w14:paraId="00000001"'))
      assert(published.comments.includes('<w:t>Classic root</w:t>'))
      assert(published.extended.includes('w15:done="1"'))
      report.classicResolved = published
    }
    if (item.name === 'subtree-reanchor') {
      assert(zipEntry(item.path, 'word/document.xml').equals(originalDocument), 'the body part must stay byte-identical')
      assert(zipEntry(item.path, 'word/comments.xml').equals(originalComments), 'the definition part must stay byte-identical')
      // Only the moved root's parent linkage changed; the child E still hangs
      // from the moved reply B (the subtree traveled with it).
      assert(published.extended.includes('<w15:commentEx w15:paraId="AABBCC02" w15:paraIdParent="AABBCC06"/>'),
        'the moved root linkage must point at the new parent')
      assert(published.extended.includes('<w15:commentEx w15:paraId="AABBCC05" w15:paraIdParent="AABBCC02"/>'),
        'the subtree linkage must stay byte-identical')
    }
    pass(`${item.name}: real Approve/Accept All review, exact publication, source untouched until publish`)

    await stop(); await launch(); await open(item.path)
    const reopened = await model()
    const annotations = reopened.attrs.wordAnnotations
    if (item.pending) {
      assert.equal((annotations?.revisions ?? []).length, 0, `${item.name}: no revision may survive the resolution`)
      assert(JSON.stringify(reopened).includes('Section body') || JSON.stringify(reopened).includes('KEPT_ROW') ||
        JSON.stringify(reopened).includes('FIRST_HALF') || JSON.stringify(reopened).includes('NUMBERED_ITEM'))
      assert(!JSON.stringify(reopened).includes('DROPPED_ROW'))
      if (item.name === 'section-snapshot') {
        // The reopened section geometry is exactly the restored snapshot.
        assert.deepEqual(reopened.attrs.wordSections?.sections?.[0]?.layout?.width, 12240)
        assert.deepEqual(reopened.attrs.wordSections?.sections?.[0]?.layout?.height, 15840)
      }
      if (item.name === 'paragraph-mark-merge') {
        // One merged paragraph carries both halves under one block identity.
        assert.equal((reopened.content ?? []).length, 1, 'the merged body must have one block')
        assert(JSON.stringify(reopened).includes('SECOND_HALF'))
      }
      if (item.name === 'numbering-compound') {
        // The reopened paragraph numbering is the restored snapshot.
        const paragraph = (reopened.content ?? [])[0]
        assert.equal(paragraph?.attrs?.wordNumbering?.numId, 4)
        assert.equal(paragraph?.attrs?.wordNumbering?.ilvl, 0)
      }
    } else {
      const comments = annotations?.comments ?? []
      if (item.name === 'classic-resolve') {
        assert.equal(comments.length, 1)
        assert.equal(comments[0].status, 'resolved')
        assert.deepEqual(comments[0].thread, { paraId: '00000001', paraIdParent: null, done: true })
        const resolvedComments = zipEntry(item.path, 'word/comments.xml')
        await review(item.path, { op: 'comment-status', id: comments[0].id, status: 'open' })
        const opened = await publish(item.path)
        assert(zipEntry(item.path, 'word/document.xml').equals(originalDocument))
        assert(zipEntry(item.path, 'word/comments.xml').equals(resolvedComments))
        assert(opened.extended.includes('w15:done="0"'))
        await stop(); await launch(); await open(item.path)
        const restored = (await model()).attrs.wordAnnotations.comments[0]
        assert.equal(restored.status, 'open')
        assert.deepEqual(restored.thread, { paraId: '00000001', paraIdParent: null, done: false })
        pass('classic-resolve: reopen through real review and a second restart preserves body, definition and thread identity')
      } else if (item.name === 'classic-reply-bootstrap') {
        assert.equal(comments.length, 2, 'the reopened thread must contain the bootstrapped root and the reply')
        assert.deepEqual(comments.find(comment => comment.sourceId === '0')?.thread,
          { paraId: '00000001', paraIdParent: null, done: false })
        const reply = comments.find(comment => comment.text === 'Answer')
        assert.deepEqual(reply?.thread, { paraId: '00000002', paraIdParent: '00000001', done: false })
      } else if (item.name === 'subtree-reanchor') {
        assert.equal(comments.length, 4, 'the reopened thread must keep every comment')
        assert.deepEqual(comments.find(comment => comment.sourceId === '1')?.thread,
          { paraId: 'AABBCC02', paraIdParent: 'AABBCC06', done: false })
        assert.deepEqual(comments.find(comment => comment.sourceId === '2')?.thread,
          { paraId: 'AABBCC05', paraIdParent: 'AABBCC02', done: false })
      } else if (item.name === 'reply-creation') {
        assert.equal(comments.length, 2, 'the reopened thread must contain the root and the reply')
        const reply = comments.find(comment => comment.text === 'Answer')
        assert.deepEqual(reply?.thread, { paraId: '00000001', paraIdParent: 'AABBCC01', done: false })
        assert.equal(reply?.sourceId, '1')
        assert.equal(comments.find(comment => comment.sourceId === '0')?.thread?.paraIdParent, null)
      } else {
        assert.equal(comments.length, 3, 'the reopened thread must keep every comment')
        assert.deepEqual(comments.find(comment => comment.sourceId === '1')?.thread,
          { paraId: 'AABBCC02', paraIdParent: 'AABBCC03', done: false })
        assert.equal(comments.find(comment => comment.sourceId === '1')?.text, 'Reply B')
        assert.deepEqual(comments.find(comment => comment.sourceId === '0')?.thread,
          { paraId: 'AABBCC01', paraIdParent: null, done: false })
      }
    }
    pass(`${item.name}: restart/reopen retains the exact published semantics and identity`)
  }
} catch (error) {
  report.error = String(error)
  if (page && !page.isClosed()) {
    report.pageText = await page.locator('body').innerText().catch(() => '')
    report.model = await model().catch(() => null)
  }
  throw error
} finally {
  try {
    await stop()
    report.teardown = { closedNormally: true, unsavedChangesPolicy: "Don't Save" }
  } catch (error) {
    report.teardown = { closedNormally: false, error: error.message }
    throw error
  } finally {
    writeFileSync(join(root, 'report.json'), JSON.stringify(report, null, 2))
    console.log(`Artifacts: ${root}`)
  }
}
