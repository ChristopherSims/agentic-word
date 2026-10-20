// REAL Electron smoke for the *combined* comment-scope workflows (distinct
// from `annotation-native-electron-smoke.mjs`, which covers the base comment /
// revision operations one at a time):
//
//   node scripts/annotation-scope-combination-electron-smoke.mjs
//   node scripts/annotation-scope-combination-electron-smoke.mjs --fixtures-only
//   node scripts/annotation-scope-combination-electron-smoke.mjs --case=comment-review-ui
//
// Every case is driven through the live app: `native_document_edit` in the
// agent tool bridge, the native review queue (Approve then Accept All), the
// staged candidate, explicit publication with `ooxmlMutation.apply`, then a
// restart/reopen. Requires an existing build (`out/main/index.js`) and the
// repo's Electron. It never launches a provider and never writes to the
// repository: every fixture, profile and artifact lives under a fresh OS temp
// directory, and teardown always closes the app and explicitly chooses
// "Don't Save" through `scripts/test-electron-close.mjs`.
//
// Existing reviewed paths on
// documents that already carry combined comment/revision scopes:
//   - combined-range-accept: a comment range that wraps a tracked insertion is
//     preserved byte-for-byte while the insertion is accepted; the range then
//     still reimports with its exact anchors and no orphaned marker half.
//   - combined-range-reject: rejecting the insertion removes the inserted text
//     and shrinks the comment range without dropping the comment or a marker.
//   - independent-chains: two independent comments and two independent
//     revisions in one package, decided one at a time in separate review
//     cycles, each publish leaving the other chain's bytes untouched.
//
// Structured-scope publication is wired into the production bridge. All cases
// run by default, including rich-body and formatting-only replacement, modern
// thread wrapper preservation, rich reply creation, nested histories in both
// decision orders, and rich comment creation in a bookmark-bearing paragraph.
//   - bookmark-scope-create: create a comment inside a bookmark-bearing
//     paragraph (bookmark bytes must survive verbatim).
//   - bookmark-scope-move: move an existing comment onto a bookmark-bearing
//     paragraph, relocating the exact reference run.
//   - revision-edge-anchor: create a range whose boundaries sit exactly at an
//     insertion span's edges (anchoring strictly inside must stay refused).
import { _electron } from 'playwright-core'
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { spawnSync } from 'node:child_process'
import assert from 'node:assert/strict'
import AdmZip from 'adm-zip'
import { parseDocument } from 'htmlparser2'
import { closeTestElectronWithoutSaving } from './test-electron-close.mjs'

const root = mkdtempSync(join(tmpdir(), 'lexicon-annotation-scope-'))
const W = 'http://schemas.openxmlformats.org/wordprocessingml/2006/main'
const W14 = 'http://schemas.microsoft.com/office/word/2010/wordml'
const W15 = 'http://schemas.microsoft.com/office/word/2012/wordml'
const EXTENDED_REL = 'http://schemas.microsoft.com/office/2011/relationships/commentsExtended'
const R = 'http://schemas.openxmlformats.org/officeDocument/2006/relationships'
const relationships = entries => `<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">${entries.map(([id, type, target]) => `<Relationship Id="${id}" Type="${type}" Target="${target}"/>`).join('')}</Relationships>`

/** Minimal verified package; a comments part keeps its exact relationship. */
function fixture(name, { body, comments, extended }) {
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
    `<w:document xmlns:w="${W}"><w:body>${body}` +
    `<w:sectPr><w:pgSz w:w="12240" w:h="15840"/><w:pgMar w:top="1440" w:bottom="1440" w:left="1440" w:right="1440"/></w:sectPr>` +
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

// A comment range that wraps a tracked insertion: the markers stay outside the
// span, so accept keeps them and reject must not orphan one half.
const wrappedInsertionBody =
  '<w:p><w:commentRangeStart w:id="0"/><w:r><w:t>before </w:t></w:r>' +
  '<w:ins w:id="7" w:author="Ann" w:date="2026-10-01T00:00:00Z"><w:r><w:t>INSERTED</w:t></w:r></w:ins>' +
  '<w:r><w:t> after</w:t></w:r><w:commentRangeEnd w:id="0"/>' +
  '<w:r><w:commentReference w:id="0"/></w:r></w:p>'

const wrappedComments =
  `<w:comments xmlns:w="${W}">` +
  `<w:comment w:id="0" w:author="Ann"><w:p><w:r><w:t>Scope note</w:t></w:r></w:p></w:comment>` +
  `</w:comments>`

// Two independent comment/revision chains plus a deletion in a third block.
const independentChainsBody =
  '<w:p><w:commentRangeStart w:id="0"/><w:r><w:t>alpha</w:t></w:r><w:commentRangeEnd w:id="0"/>' +
  '<w:r><w:commentReference w:id="0"/></w:r></w:p>' +
  '<w:p><w:commentRangeStart w:id="1"/><w:r><w:t>beta</w:t></w:r>' +
  '<w:ins w:id="7" w:author="Bea"><w:r><w:t>INS</w:t></w:r></w:ins>' +
  '<w:commentRangeEnd w:id="1"/><w:r><w:commentReference w:id="1"/></w:r></w:p>' +
  '<w:p><w:del w:id="8" w:author="Cid"><w:r><w:delText xml:space="preserve">GONE</w:delText></w:r></w:del>' +
  '<w:r><w:t>omega</w:t></w:r></w:p>'

const independentChainsComments =
  `<w:comments xmlns:w="${W}">` +
  `<w:comment w:id="0" w:author="Ann"><w:p><w:r><w:t>First chain</w:t></w:r></w:p></w:comment>` +
  `<w:comment w:id="1" w:author="Bea"><w:p><w:r><w:t>Second chain</w:t></w:r></w:p></w:comment>` +
  `</w:comments>`

const richBody = {
  version: 1, paragraphs: [
    { kind: 'paragraph', attributes: null, inlines: [
      { kind: 'text', text: 'Edited', bold: true, italic: false, underline: false, strike: false },
      { kind: 'tab' },
      { kind: 'text', text: ' detail', bold: false, italic: true, underline: false, strike: false },
      { kind: 'break' },
      { kind: 'text', text: 'line', bold: false, italic: false, underline: true, strike: false }
    ] },
    { kind: 'paragraph', attributes: null, inlines: [
      { kind: 'text', text: 'Second', bold: false, italic: false, underline: false, strike: true }
    ] }
  ]
}
const richText = 'Edited\t detail\nline\nSecond'
const scopeBody = bold => ({
  version: 1, paragraphs: [{ kind: 'paragraph', attributes: null, inlines: [
    { kind: 'text', text: 'Scope note', bold, italic: false, underline: false, strike: false }
  ] }]
})
const nestedBody = '<w:p><w:commentRangeStart w:id="0"/><w:r><w:t>lead</w:t></w:r>' +
  '<w:ins w:id="10" w:author="Ada"><w:r><w:t>new</w:t></w:r>' +
  '<w:del w:id="11" w:author="Ben"><w:r><w:delText xml:space="preserve"> old</w:delText></w:r></w:del></w:ins>' +
  '<w:r><w:t>tail</w:t></w:r><w:commentRangeEnd w:id="0"/><w:r><w:commentReference w:id="0"/></w:r></w:p>'
const reversedBody = '<w:p><w:commentRangeStart w:id="0"/><w:r><w:t>lead</w:t></w:r>' +
  '<w:del w:id="10" w:author="Ada"><w:r><w:delText>old</w:delText></w:r>' +
  '<w:ins w:id="11" w:author="Ben"><w:r><w:delText>NEW</w:delText></w:r></w:ins></w:del>' +
  '<w:r><w:t>tail</w:t></w:r><w:commentRangeEnd w:id="0"/><w:r><w:commentReference w:id="0"/></w:r></w:p>'
const deeperBody = '<w:p><w:commentRangeStart w:id="0"/><w:r><w:t>lead</w:t></w:r>' +
  '<w:ins w:id="10" w:author="Ada"><w:r><w:t>A</w:t></w:r>' +
  '<w:del w:id="11" w:author="Ben"><w:r><w:delText>B</w:delText></w:r>' +
  '<w:ins w:id="12" w:author="Cid"><w:r><w:delText>C</w:delText></w:r></w:ins></w:del></w:ins>' +
  '<w:r><w:t>tail</w:t></w:r><w:commentRangeEnd w:id="0"/><w:r><w:commentReference w:id="0"/></w:r></w:p>'
const closureBody = '<w:p><w:commentRangeStart w:id="0"/><w:r><w:t>lead</w:t></w:r>' +
  '<w:ins w:id="10" w:author="Ada"><w:ins w:id="11" w:author="Ben">' +
  '<w:del w:id="12" w:author="Cid"><w:r><w:delText>x</w:delText></w:r></w:del></w:ins></w:ins>' +
  '<w:r><w:t>tail</w:t></w:r><w:commentRangeEnd w:id="0"/><w:r><w:commentReference w:id="0"/></w:r></w:p>'
const selfClosingBody = '<w:p><w:commentRangeStart w:id="0"/><w:r><w:t>lead</w:t></w:r>' +
  '<w:ins w:id="10" w:author="Ada"><w:del w:id="11" w:author="Ben"/></w:ins>' +
  '<w:r><w:t>tail</w:t></w:r><w:commentRangeEnd w:id="0"/><w:r><w:commentReference w:id="0"/></w:r></w:p>'

// Extended fixtures: boundary paragraphs that only the structured scope
// layer can splice into.
const bookmarkedBody =
  '<w:p><w:bookmarkStart w:id="1" w:name="TARGET"/><w:r><w:t>target text</w:t></w:r>' +
  '<w:bookmarkEnd w:id="1"/></w:p>'
const bookmarkedMoveBody =
  '<w:p><w:commentRangeStart w:id="0"/><w:r><w:t>alpha</w:t></w:r><w:commentRangeEnd w:id="0"/>' +
  '<w:r><w:commentReference w:id="0"/></w:r></w:p>' + bookmarkedBody

/** Combined rich-body and revision-history lifecycles. */
const cases = [
  {
    name: 'combined-range-accept',
    path: fixture('combined-range-accept', { body: wrappedInsertionBody, comments: wrappedComments }),
    operations: () => [{ op: 'revision-resolve', id: 'revision-7', action: 'accept' }],
    pending: true,
    revisionsAfter: 0
  },
  {
    name: 'combined-range-reject',
    path: fixture('combined-range-reject', { body: wrappedInsertionBody, comments: wrappedComments }),
    operations: () => [{ op: 'revision-resolve', id: 'revision-7', action: 'reject' }],
    pending: true,
    revisionsAfter: 0
  },
  {
    name: 'independent-chains',
    path: fixture('independent-chains', { body: independentChainsBody, comments: independentChainsComments }),
    // Two separate review cycles: each decision publishes on its own.
    operations: () => [
      { op: 'revision-resolve', id: 'revision-7', action: 'accept' },
      { op: 'revision-resolve', id: 'revision-8', action: 'accept' }
    ],
    pending: true,
    revisionsAfter: 0
  },
  {
    name: 'rich-body-edit',
    path: fixture('rich-body-edit', {
      body: wrappedInsertionBody,
      comments: `<w:comments xmlns:w="${W}"><w:comment w:id="0" w:author="Ann"><w:p>` +
        '<w:r><w:rPr><w:b/></w:rPr><w:t>Bold</w:t></w:r>' +
        '<w:r><w:rPr><w:i/></w:rPr><w:t>Italic</w:t></w:r></w:p></w:comment></w:comments>'
    }),
    operations: () => [{ op: 'comment-body', id: 'comment-0', body: richBody }],
    pending: false,
    revisionsAfter: 1
  },
  {
    name: 'rich-format-only',
    path: fixture('rich-format-only', { body: wrappedInsertionBody, comments: wrappedComments }),
    operations: () => [{ op: 'comment-body', id: 'comment-0', body: scopeBody(true) }],
    pending: false,
    revisionsAfter: 1
  },
  {
    name: 'rich-body-noop',
    path: fixture('rich-body-noop', { body: wrappedInsertionBody, comments: wrappedComments }),
    operations: () => [{ op: 'comment-body', id: 'comment-0', body: scopeBody(false) }],
    pending: false,
    expectedRefusal: true,
    revisionsAfter: 1
  },
  {
    name: 'rich-properties-format-only',
    path: fixture('rich-properties-format-only', { body: wrappedInsertionBody, comments: wrappedComments }),
    operations: () => {
      const body = scopeBody(false)
      body.paragraphs[0].alignment = 'right'
      Object.assign(body.paragraphs[0].inlines[0], { color: '336699', fontSize: 28 })
      return [{ op: 'comment-body', id: 'comment-0', body }]
    },
    pending: false,
    revisionsAfter: 1
  },
  {
    name: 'rich-thread-edit',
    path: fixture('rich-thread-edit', {
      body: wrappedInsertionBody,
      comments: `<w:comments xmlns:w="${W}" xmlns:w14="${W14}"><w:comment w:id="0" w:author="Ann">` +
        '<w:p w14:paraId="12345678" w14:textId="ABCDEF12"><w:r><w:t>First</w:t></w:r></w:p><w:p/></w:comment></w:comments>',
      extended: `<w15:commentsEx xmlns:w15="${W15}"><w15:commentEx w15:paraId="12345678" w15:done="0"/></w15:commentsEx>`
    }),
    operations: () => [{ op: 'comment-body', id: 'comment-0', body: richBody }],
    pending: false,
    revisionsAfter: 1
  },
  {
    name: 'rich-thread-edit-and-resolve',
    path: fixture('rich-thread-edit-and-resolve', {
      body: wrappedInsertionBody,
      comments: `<w:comments xmlns:w="${W}" xmlns:w14="${W14}"><w:comment w:id="0" w:author="Ann">` +
        '<w:p w14:paraId="12345678" w14:textId="ABCDEF12"><w:r><w:t>First</w:t></w:r></w:p><w:p/></w:comment></w:comments>',
      extended: `<w15:commentsEx xmlns:w15="${W15}"><w15:commentEx w15:paraId="12345678" w15:done="0"/></w15:commentsEx>`
    }),
    operations: () => [
      { op: 'comment-body', id: 'comment-0', body: richBody },
      { op: 'comment-status', id: 'comment-0', status: 'resolved' }
    ],
    pending: false,
    revisionsAfter: 1
  },
  {
    name: 'rich-reply',
    path: fixture('rich-reply', { body: wrappedInsertionBody, comments: wrappedComments }),
    operations: () => [{
      op: 'comment-reply', id: 'comment-answer', parentId: 'comment-0', author: 'Bea', initials: null,
      date: null, text: richText, body: richBody
    }],
    pending: false,
    revisionsAfter: 1
  },
  {
    name: 'nested-history-inner-first',
    path: fixture('nested-history-inner-first', { body: nestedBody, comments: wrappedComments }),
    operations: () => [
      { op: 'revision-resolve', id: 'revision-11', action: 'reject' },
      { op: 'revision-resolve', id: 'revision-10', action: 'accept' }
    ],
    pending: true,
    revisionsAfter: 0
  },
  {
    name: 'nested-history-outer-first',
    path: fixture('nested-history-outer-first', { body: nestedBody, comments: wrappedComments }),
    operations: () => [
      { op: 'revision-resolve', id: 'revision-10', action: 'accept' },
      { op: 'revision-resolve', id: 'revision-11', action: 'accept' }
    ],
    pending: true,
    revisionsAfter: 0
  },
  {
    name: 'reversed-history-outer-first',
    path: fixture('reversed-history-outer-first', { body: reversedBody, comments: wrappedComments }),
    operations: () => [
      { op: 'revision-resolve', id: 'revision-10', action: 'reject' },
      { op: 'revision-resolve', id: 'revision-11', action: 'accept' }
    ],
    pending: true,
    revisionsAfter: 0,
    expectedAnchorEnd: 14
  },
  {
    name: 'reversed-history-parent-refusal',
    path: fixture('reversed-history-parent-refusal', { body: reversedBody, comments: wrappedComments }),
    operations: () => [{ op: 'revision-resolve', id: 'revision-10', action: 'accept' }],
    pending: true,
    revisionsAfter: 2,
    expectedRefusal: true,
    refusalPattern: 'preserved read-only|does not support|not allowed|supports only|cannot.*accept'
  },
  {
    name: 'reversed-history-inner-first',
    path: fixture('reversed-history-inner-first', { body: reversedBody, comments: wrappedComments }),
    operations: () => [
      { op: 'revision-resolve', id: 'revision-11', action: 'reject' },
      { op: 'revision-resolve', id: 'revision-10', action: 'reject' }
    ],
    pending: true,
    revisionsAfter: 0,
    expectedAnchorEnd: 11
  },
  {
    name: 'deeper-history-mixed-order',
    path: fixture('deeper-history-mixed-order', { body: deeperBody, comments: wrappedComments }),
    operations: () => [
      { op: 'revision-resolve', id: 'revision-11', action: 'reject' },
      { op: 'revision-resolve', id: 'revision-10', action: 'accept' },
      { op: 'revision-resolve', id: 'revision-12', action: 'accept' }
    ],
    pending: true,
    revisionsAfter: 0,
    expectedAnchorEnd: 11
  },
  {
    name: 'rich-format-and-history',
    path: fixture('rich-format-and-history', { body: nestedBody, comments: wrappedComments }),
    operations: () => [
      { op: 'comment-body', id: 'comment-0', body: scopeBody(true) },
      { op: 'revision-resolve', id: 'revision-11', action: 'reject' },
      { op: 'revision-resolve', id: 'revision-10', action: 'accept' }
    ],
    pending: true,
    revisionsAfter: 0,
    expectedAnchorEnd: 15
  },
  {
    name: 'empty-history-closure',
    path: fixture('empty-history-closure', { body: closureBody, comments: wrappedComments }),
    operations: () => [
      { op: 'revision-resolve', id: 'revision-12', action: 'accept' },
      { op: 'revision-resolve', id: 'revision-10', action: 'accept' },
      { op: 'revision-resolve', id: 'revision-11', action: 'accept' }
    ],
    pending: true,
    revisionsAfter: 0,
    expectedAnchorEnd: 8
  },
  {
    name: 'self-closing-history',
    path: fixture('self-closing-history', { body: selfClosingBody, comments: wrappedComments }),
    operations: () => [
      { op: 'revision-resolve', id: 'revision-10', action: 'accept' },
      { op: 'revision-resolve', id: 'revision-11', action: 'reject' }
    ],
    pending: true,
    revisionsAfter: 0,
    expectedAnchorEnd: 8
  },
  {
    name: 'comment-review-ui',
    otherPath: fixture('comment-review-ui-other', {
      body: '<w:p><w:commentRangeStart w:id="0"/><w:r><w:t>Other text</w:t></w:r>' +
        '<w:commentRangeEnd w:id="0"/><w:r><w:commentReference w:id="0"/></w:r></w:p>',
      comments: wrappedComments
    }),
    path: fixture('comment-review-ui', {
      body: '<w:p><w:commentRangeStart w:id="0"/><w:r><w:t xml:space="preserve">Hello </w:t></w:r>' +
        '<w:commentRangeStart w:id="1"/><w:r><w:t>world</w:t></w:r><w:commentRangeEnd w:id="0"/>' +
        '<w:r><w:commentReference w:id="0"/></w:r><w:commentRangeEnd w:id="1"/>' +
        '<w:r><w:commentReference w:id="1"/></w:r><w:r><w:t>!</w:t></w:r>' +
        '<w:commentRangeStart w:id="2"/><w:commentRangeEnd w:id="2"/><w:r><w:commentReference w:id="2"/></w:r></w:p>',
      comments: `<w:comments xmlns:w="${W}" xmlns:w14="${W14}">` +
        [['0', 'Ada', 'Root discussion', '000000A0'], ['1', 'Bea', 'Overlapping note', '000000A1'],
          ['2', 'Cid', 'Point note', '000000A2'], ['3', 'Dee', 'Reply detail', '000000A3']]
          .map(([id, author, text, paraId]) => `<w:comment w:id="${id}" w:author="${author}">` +
            `<w:p w14:paraId="${paraId}"><w:r><w:t>${text}</w:t></w:r></w:p></w:comment>`).join('') +
        '</w:comments>',
      extended: `<w15:commentsEx xmlns:w15="${W15}">` +
        ['000000A0', '000000A1', '000000A2', '000000A3'].map(paraId =>
          `<w15:commentEx w15:paraId="${paraId}"${paraId === '000000A3' ? ' w15:paraIdParent="000000A0"' : ''} w15:done="0"/>`
        ).join('') + '</w15:commentsEx>'
    }),
    operations: () => [],
    pending: false,
    revisionsAfter: 0,
    commentUI: true
  }
]

/** Structured-scope lifecycles through the production publication bridge. */
const wiringCases = [
  {
    name: 'rich-bookmark-create',
    path: fixture('rich-bookmark-create', { body: bookmarkedBody, comments: wrappedComments }),
    operations: () => [{
      op: 'comment-create-range', id: 'comment-rich-new', startBlockId: 'block-1', startOffset: 0,
      endBlockId: 'block-1', endOffset: 6, author: 'Ann', initials: null, date: null, text: richText, body: richBody
    }],
    pending: false,
    revisionsAfter: 0
  },
  {
    name: 'bookmark-scope-create',
    path: fixture('bookmark-scope-create', { body: bookmarkedBody, comments: wrappedComments }),
    operations: () => [{
      op: 'comment-create-range', id: 'comment-9', startBlockId: 'block-1', startOffset: 0,
      endBlockId: 'block-1', endOffset: 6, author: 'Ann', initials: null, date: null, text: 'New note'
    }],
    pending: false,
    revisionsAfter: 0
  },
  {
    name: 'bookmark-scope-move',
    path: fixture('bookmark-scope-move', { body: bookmarkedMoveBody, comments: wrappedComments }),
    operations: () => [{
      op: 'comment-move-range', id: 'comment-0', startBlockId: 'block-2', startOffset: 0,
      endBlockId: 'block-2', endOffset: 11
    }],
    pending: false,
    revisionsAfter: 0
  },
  {
    name: 'revision-edge-anchor',
    path: fixture('revision-edge-anchor', {
      body: '<w:p><w:r><w:t>a</w:t></w:r><w:ins w:id="7" w:author="Ann"><w:r><w:t>INS</w:t></w:r></w:ins>' +
        '<w:r><w:t>z</w:t></w:r></w:p>',
      comments: wrappedComments
    }),
    operations: () => [{
      op: 'comment-create-range', id: 'comment-9', startBlockId: 'block-1', startOffset: 1,
      endBlockId: 'block-1', endOffset: 4, author: 'Ann', initials: null, date: null, text: 'New note'
    }],
    pending: false,
    revisionsAfter: 1
  }
]

const extendedWiring = true
const caseFilter = process.argv.find(argument => argument.startsWith('--case='))?.slice('--case='.length)
const activeCases = [...cases, ...wiringCases].filter(item => !caseFilter || item.name === caseFilter)
assert(activeCases.length, `Unknown annotation case: ${caseFilter}`)

// Pre-flight: materialize the fixtures without launching Electron so the exact
// packages can be inspected or validated by another harness.
if (process.argv.includes('--fixtures-only')) {
  for (const item of activeCases) console.log(`${item.name}\t${item.path}`)
  console.log(`Extended wiring enabled: ${extendedWiring}`)
  console.log(`Artifacts: ${root}`)
  process.exit(0)
}

const configOutput = spawnSync('git', ['config', '--global', '--show-origin', '--get', 'user.name'], { encoding: 'utf8' })
const config = /^file:(.+?)\t/.exec(configOutput.stdout ?? '')?.[1]
if (!config) throw new Error('Existing Git identity required')
let app, page
let profileName = 'profile'
const report = { artifacts: root, extendedWiring, cases: activeCases.map(item => item.name), checks: [], pendingWiring: [] }
const pass = text => { report.checks.push(text); console.log(`PASS: ${text}`) }

async function launch() {
  app = await _electron.launch({
    executablePath: resolve('node_modules/electron/dist/electron.exe'),
    args: [resolve('out/main/index.js')],
    env: { ...process.env, GIT_CONFIG_GLOBAL: process.env.GIT_CONFIG_GLOBAL ?? resolve(config),
      LEXICON_USER_DATA_DIR: join(root, profileName), HOME: root, APPDATA: root, LOCALAPPDATA: root },
    timeout: 60000
  })
  page = await app.firstWindow()
  await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].setSize(1680, 1000))
  await page.waitForFunction(() => document.querySelector('.tiptap')?.editor && window.wordapp?.file)
}

/**
 * Normal teardown: close the app and explicitly choose "Don't Save" when the
 * real close command raises the unsaved-changes dialog. No abrupt termination:
 * a stuck close is a failure, never a silent success.
 */
async function stop() {
  if (!app) return
  const closing = app
  app = undefined
  await closeTestElectronWithoutSaving(closing)
}

async function open(path, _pending = false) {
  const sourceComments = parseDocument(textOf(path, 'word/comments.xml') ?? '<w:comments/>', { xmlMode: true })
  const descendants = node => [node, ...(node.children ?? []).flatMap(descendants)]
  const plain = node => node.name === 'w:tab' ? '\t' : node.name === 'w:br' ? '\n'
    : node.type === 'text' ? node.data : (node.children ?? []).map(plain).join('')
  const comments = descendants(sourceComments).filter(node => node.name === 'w:comment').map(node => ({
    sourceId: node.attribs['w:id'],
    text: node.children.filter(child => child.name === 'w:p').map(plain).join('\n')
  })).sort((a, b) => a.sourceId.localeCompare(b.sourceId))
  const revisions = Array.from(new Set(Array.from(textOf(path, 'word/document.xml').matchAll(
    /<w:(?:ins|del)\b[^>]*\bw:id="(\d+)"/g), match => match[1]))).sort()
  await app.evaluate(({ dialog }, target) => { dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [target] }) }, path)
  await page.getByRole('button', { name: 'Open Document', exact: true }).click()
  await page.waitForFunction(expected => {
    const model = document.querySelector('.tiptap').editor.getJSON()
    const catalog = model.attrs.wordAnnotations
    const comments = (catalog?.comments ?? []).map(comment => ({ sourceId: comment.sourceId, text: comment.text }))
      .sort((a, b) => a.sourceId.localeCompare(b.sourceId))
    const revisions = (catalog?.revisions ?? []).filter(revision => revision.state === 'pending')
      .map(revision => revision.sourceId).sort()
    return document.body.innerText.includes(expected.path) && model.attrs.wordSections &&
      JSON.stringify(comments) === JSON.stringify(expected.comments) &&
      JSON.stringify(revisions) === JSON.stringify(expected.revisions)
  }, { path, comments, revisions }, { timeout: 60000 })
  await page.locator('.tiptap.lexicon-paginated-editor').waitFor()
  await page.evaluate(() => new Promise(resolve =>
    requestAnimationFrame(() => requestAnimationFrame(() => resolve()))))
}

const model = () => page.evaluate(() => document.querySelector('.tiptap').editor.getJSON())
const pendingRevisionIds = () => page.evaluate(() => (document.querySelector('.tiptap').editor.getJSON()
  .attrs.wordAnnotations?.revisions ?? []).filter(revision => revision.state === 'pending').map(revision => revision.id))

/** Run one operation through the live agent bridge: approve, accept, then publish. */
async function review(path, operation, expectSuccess = true) {
  await page.evaluate(({ path, operation }) => {
    window.__done = false
    window.__result = null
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
  assert(await page.evaluate(() => window.__done), 'Native annotation review did not complete before its deadline')
  const result = await page.evaluate(() => window.__result)
  if (expectSuccess) assert.equal(result?.success, true, JSON.stringify(result))
  else assert(result && result.success !== true &&
    (result.success === false || (typeof result.error === 'string' && result.error.length > 0)), JSON.stringify(result))
  return result
}

/** Publish the staged candidate and return the raw parts of the result. */
async function publish(path) {
  const applied = await page.evaluate(target => window.wordapp.ooxmlMutation.apply(target), path)
  assert.equal(applied.status, 'saved', JSON.stringify(applied))
  return { document: textOf(path, 'word/document.xml'), comments: textOf(path, 'word/comments.xml') }
}

/** Exactly one balanced marker pair must survive every decision. */
function assertBalancedRange(document, name, count = 1) {
  assert.equal((document.match(/commentRangeStart/g) ?? []).length, count, `${name}: start markers unbalanced`)
  assert.equal((document.match(/commentRangeEnd/g) ?? []).length, count, `${name}: end markers unbalanced`)
  assert.equal((document.match(/commentReference/g) ?? []).length, count, `${name}: reference runs unbalanced`)
}

/** Derived review UI must never become document content or publication authority. */
async function verifyCommentUI(label, verifyNarrow = false) {
  const workspaceClose = page.getByText('Agent Workspace', { exact: true })
    .locator('..').locator('..').getByRole('button')
  if (await workspaceClose.isVisible().catch(() => false)) await workspaceClose.click()
  // Display pagination applies after its idle budget; measure the actual
  // paginated surface, not the temporary intrinsic-width loading layout.
  await page.locator('.tiptap.lexicon-paginated-editor').waitFor()
  const before = await model()
  const rail = page.getByTestId('native-comment-rail')
  await rail.waitFor({ state: 'visible' })
  if (before.attrs.wordAnnotations.comments.find(comment => comment.sourceId === '0')?.status === 'resolved') {
    await rail.getByRole('checkbox', { name: 'Show resolved', exact: true }).check()
  }
  await rail.getByText('Root discussion', { exact: true }).waitFor()
  await rail.getByText('Reply detail', { exact: true }).waitFor()
  await rail.getByText('Overlapping note', { exact: true }).waitFor()
  await rail.getByText('Point note', { exact: true }).waitFor()
  const highlight = page.locator('[data-testid="native-comment-highlight"][data-native-comment-id="comment-0"]').first()
  const overlap = page.locator('[data-testid="native-comment-highlight"][data-native-comment-id="comment-1"]').first()
  await highlight.waitFor({ state: 'visible' })
  await overlap.waitFor({ state: 'visible' })
  const point = page.locator('[data-testid="native-comment-highlight"][data-native-comment-id="comment-2"]').first()
  await point.waitFor({ state: 'visible' })
  const editorBox = await page.locator('.tiptap').boundingBox()
  const scrollBox = await page.locator('.editor-scroll').boundingBox()
  const railBox = await rail.boundingBox()
  assert(railBox && editorBox && scrollBox &&
    railBox.x >= Math.min(editorBox.x + editorBox.width, scrollBox.x + scrollBox.width) - 2,
    'comments need their own right-hand column, not an overlay on document text')
  await highlight.hover()
  const bubble = page.getByTestId('native-comment-bubble')
  await bubble.waitFor({ state: 'visible' })
  assert((await bubble.innerText()).includes('Root discussion'), 'hover must expose the matching source comment')
  await overlap.hover()
  await bubble.getByText('Overlapping note', { exact: true }).waitFor()
  await point.focus()
  await bubble.getByText('Point note', { exact: true }).waitFor()
  await page.screenshot({ path: join(root, `${label.replaceAll(' ', '-')}.png`), fullPage: true })
  pass(`${label}: overlapping/point highlights, hover bubble and threaded right-hand column display source comments`)

  const rootCard = rail.locator('[data-testid="native-comment-card"][data-comment-id="comment-0"]')
  await rootCard.click()
  const selected = await page.evaluate(() => {
    const editor = document.querySelector('.tiptap').editor
    return {
      text: editor.state.doc.textBetween(editor.state.selection.from, editor.state.selection.to),
      node: editor.state.selection.node?.type.name,
      highlighted: Array.from(document.querySelectorAll('[data-testid="native-comment-highlight"].is-active'))
        .map(element => element.textContent).join('')
    }
  })
  assert(selected.text === 'Hello world' ||
    (selected.node === 'wordPreservedBlock' && selected.highlighted.includes('Hello world')),
  `selecting a card must focus its exact text range or its precisely highlighted read-only source range: ${JSON.stringify(selected)}`)
  assert.deepEqual(await model(), before, 'hover and comment navigation must not mutate canonical content')
  const html = await page.evaluate(() => document.querySelector('.tiptap').editor.getHTML())
  assert(!html.includes('data-native-comment-id'), 'decorations must not enter serialized document HTML')
  assert.equal((await page.locator('.tiptap').boundingBox()).width, editorBox.width,
    'comment interaction must not change measured document width')
  await page.emulateMedia({ media: 'print' })
  assert.equal(await rail.isVisible(), false, 'comment column must be excluded from print')
  await page.emulateMedia({ media: 'screen' })
  pass(`${label}: card navigation retains exact canonical content, document width and print isolation`)
  if (!verifyNarrow) return
  await page.setViewportSize({ width: 800, height: 1000 })
  await page.waitForFunction(() => document.querySelector('[data-testid="native-comment-rail"]')?.classList.contains('is-collapsed'))
  await rail.getByTestId('native-comment-rail-toggle').click()
  assert.equal(await rail.evaluate(element => getComputedStyle(element).position), 'absolute',
    'only an explicitly expanded narrow column may overlay the editor')
  assert.deepEqual(await model(), before)
  pass(`${label}: narrow view collapses automatically and opens an explicit drawer without changing the document`)
}

/** Exercise the actual sidebar action, not a replacement agent invocation. */
async function resolveCommentFromRail(path) {
  const original = readFileSync(path)
  const comments = zipEntry(path, 'word/comments.xml')
  const rail = page.getByTestId('native-comment-rail')
  await rail.getByRole('checkbox', { name: 'Show resolved', exact: true }).check()
  await rail.locator('[data-testid="native-comment-card"][data-comment-id="comment-0"]')
    .getByTestId('native-comment-resolve').click()
  const ready = () => page.evaluate(() => {
    const catalog = document.querySelector('.tiptap').editor.getJSON().attrs.wordAnnotations
    const button = document.querySelector(
      '[data-testid="native-comment-card"][data-comment-id="comment-0"] [data-testid="native-comment-resolve"]')
    return catalog.comments.find(comment => comment.sourceId === '0')?.status === 'resolved' &&
      button && !button.disabled && button.textContent.includes('Reopen')
  })
  const deadline = Date.now() + 45000
  let approved = false
  while (Date.now() < deadline && !await ready()) {
    for (const name of ['Approve', 'Accept All']) {
      if (name === 'Approve' && approved) continue
      const button = page.getByRole('button', { name, exact: true })
      if (await button.isVisible().catch(() => false)) {
        if (name === 'Approve') approved = true
        await button.click()
      }
    }
    await page.waitForTimeout(100)
  }
  assert(await ready(), await rail.innerText())
  assert(readFileSync(path).equals(original), 'sidebar review must leave the physical source untouched')
  await publish(path)
  assert(zipEntry(path, 'word/comments.xml').equals(comments), 'sidebar resolve must retain exact body definitions')
  assert(textOf(path, 'word/commentsExtended.xml').includes('w15:done="1"'))
  pass('comment-review-ui: actual sidebar Resolve uses approval/review and explicit publication with exact bodies retained')
}

async function verifyScopedReplyDrafts(path, otherPath) {
  const firstBytes = readFileSync(path), otherBytes = readFileSync(otherPath)
  const card = () => page.getByTestId('native-comment-rail')
    .locator('[data-testid="native-comment-card"][data-comment-id="comment-0"]')
  await card().getByTestId('native-comment-reply').click()
  await card().getByTestId('native-comment-reply-input').fill('First document draft')
  await open(otherPath)
  assert.equal(await page.getByTestId('native-comment-reply-input').count(), 0, 'a draft must not leak to another document')
  await card().getByTestId('native-comment-reply').click()
  assert.equal(await card().getByTestId('native-comment-reply-input').inputValue(), '')
  await card().getByTestId('native-comment-reply-input').fill('Other document draft')
  await open(path)
  await page.waitForFunction(() => document.querySelector('[data-testid="native-comment-reply-input"]')?.value === 'First document draft')
  await card().getByRole('button', { name: 'Cancel', exact: true }).click()
  await open(otherPath)
  await page.waitForFunction(() => document.querySelector('[data-testid="native-comment-reply-input"]')?.value === 'Other document draft')
  await card().getByRole('button', { name: 'Cancel', exact: true }).click()
  await open(path)
  assert.equal(await page.getByTestId('native-comment-reply-input').count(), 0)
  assert(readFileSync(path).equals(firstBytes) && readFileSync(otherPath).equals(otherBytes))
  pass('comment-review-ui: reply drafts survive tab switches without leaking across matching comment IDs or changing source bytes')
}

try {
  for (const item of activeCases) {
    // Keep cases independent; each case's publication/restart still reuses
    // its own profile, and the dedicated UI case tests real file switching.
    await stop()
    profileName = `profile-${item.name}`
    await launch()
    const originalDocument = zipEntry(item.path, 'word/document.xml')
    const originalComments = zipEntry(item.path, 'word/comments.xml')
    const originalExtended = zipEntry(item.path, 'word/commentsExtended.xml')
    await open(item.path, item.pending)
    if (item.commentUI) {
      await verifyCommentUI(item.name)
      await verifyScopedReplyDrafts(item.path, item.otherPath)
      await resolveCommentFromRail(item.path)
    }
    const operations = item.operations()
    if (item.expectedRefusal) {
      const beforeBytes = readFileSync(item.path)
      const beforeModel = await model()
      if (item.name === 'reversed-history-parent-refusal') {
        assert.deepEqual(beforeModel.attrs.wordAnnotations.revisions.find(revision => revision.sourceId === '10').resolvableActions, ['reject'])
      }
      const refused = await review(item.path, operations[0], false)
      assert(new RegExp(item.refusalPattern ?? 'Prepared canonical target made no change', 'i').test(JSON.stringify(refused)),
        JSON.stringify(refused))
      assert.deepEqual(await model(), beforeModel, 'refused no-op must not alter the canonical model')
      const absent = await page.evaluate(path => window.wordapp.ooxmlMutation.apply(path), item.path)
      assert.notEqual(absent.status, 'saved', 'a refused edit must not leave a publishable candidate')
      assert(readFileSync(item.path).equals(beforeBytes), 'refused no-op must leave source bytes unchanged')
      pass(`${item.name}: source-owned refusal leaves no staged or published candidate`)
      await stop(); await launch(); await open(item.path)
      const sourceCatalog = catalog => JSON.stringify(catalog, (key, value) => key === 'blockId' ? null : value)
      assert.equal(sourceCatalog((await model()).attrs.wordAnnotations), sourceCatalog(beforeModel.attrs.wordAnnotations))
      assert(zipEntry(item.path, 'word/comments.xml').equals(originalComments))
      pass(`${item.name}: restart/reopen retains the unchanged source annotation catalog`)
      continue
    }
    let published = null
    for (const [index, draft] of operations.entries()) {
      // Each decision is reviewed from a freshly opened document state, so a
      // multi-operation case can never rely on an uncommitted editor model.
      if (index > 0) await open(item.path, item.pending)
      const snapshot = await model()
      const blocks = snapshot.content.filter(node => Number.isInteger(node.attrs?.wordBlock))
      const resolveBlock = value => {
        const match = /^block-(\d+)$/.exec(value ?? '')
        if (!match) return value
        const id = blocks[Number(match[1]) - 1]?.attrs?.blockId
        assert(id, `${item.name}: missing physical block for ${value}`)
        return id
      }
      const operation = { ...draft }
      if ('startBlockId' in operation) operation.startBlockId = resolveBlock(operation.startBlockId)
      if ('endBlockId' in operation) operation.endBlockId = resolveBlock(operation.endBlockId)
      if (item.pending && operation.op === 'revision-resolve') {
        const ids = await pendingRevisionIds()
        assert(ids.includes(operation.id), `${item.name}: expected pending revision ${operation.id}`)
      }
      const reviewBytes = readFileSync(item.path)
      const reviewComments = zipEntry(item.path, 'word/comments.xml')
      await review(item.path, operation)
      // Nothing is written until the explicit publish.
      assert(readFileSync(item.path).equals(reviewBytes), `${item.name}: source bytes changed during review`)
      if (['rich-format-only', 'rich-properties-format-only'].includes(item.name)) {
        const accepted = await model()
        assert.equal(accepted.attrs.wordAnnotations.comments[0].text, snapshot.attrs.wordAnnotations.comments[0].text)
        assert.notDeepEqual(accepted.attrs.wordAnnotations, snapshot.attrs.wordAnnotations,
          'formatting-only edits must change canonical annotations, not bypass no-change review')
        assert.equal(await page.evaluate(() => document.querySelector('.tiptap').editor.commands.undo()), true)
        await page.waitForFunction(expected => JSON.stringify(document.querySelector('.tiptap').editor.getJSON()) === expected,
          JSON.stringify(snapshot))
        assert.equal(await page.evaluate(() => document.querySelector('.tiptap').editor.commands.redo()), true)
        await page.waitForFunction(expected => JSON.stringify(document.querySelector('.tiptap').editor.getJSON()) === expected,
          JSON.stringify(accepted))
        assert(readFileSync(item.path).equals(reviewBytes), 'format-only undo/redo must not publish source changes')
        pass(`${item.name}: real editor undo/redo restores exact canonical bodies without touching the source`)
      }
      published = await publish(item.path)
      assertBalancedRange(published.document, `${item.name}#${index}`, item.name === 'independent-chains' ? 2 : 1)
      // A revision decision is definition-only: the comments part must not move.
      if (operation.op === 'revision-resolve' && reviewComments) {
        assert(zipEntry(item.path, 'word/comments.xml').equals(reviewComments),
          `${item.name}: the comments definition changed during a revision decision`)
      }
      if (item.name === 'rich-thread-edit-and-resolve' && operation.op === 'comment-status') {
        assert(zipEntry(item.path, 'word/comments.xml').equals(reviewComments),
          'resolving a proven rich thread must preserve all body and wrapper bytes')
      }
      pass(`${item.name}: decision ${index + 1} published through real Approve/Accept All review with the source untouched until publish`)
    }

    if (item.name === 'combined-range-accept') {
      // Accept unwraps the insertion; the range markers and the reference run
      // are byte-identical and the wrapped text survives.
      assert(!published.document.includes('<w:ins'), 'the insertion wrapper must be gone')
      assert(published.document.includes('INSERTED'), 'the inserted text must survive accept')
      assert(published.document.includes('<w:commentRangeStart w:id="0"/><w:r><w:t>before </w:t></w:r>'),
        'the start marker must stay immediately before the preceding run')
      assert(published.document.includes('<w:commentRangeEnd w:id="0"/><w:r><w:commentReference w:id="0"/></w:r>'),
        'the end marker and its reference run must stay byte-identical')
      assert(zipEntry(item.path, 'word/document.xml').equals(originalDocument) === false,
        'the published body must differ from the original')
    }
    if (item.name === 'combined-range-reject') {
      // Reject drops the insertion and shrinks the range; no marker half is lost.
      assert(!published.document.includes('<w:ins'), 'the insertion wrapper must be gone')
      assert(!published.document.includes('INSERTED'), 'the inserted text must be gone after reject')
      assert(published.document.includes('before ') && published.document.includes(' after'),
        'the surrounding text must survive')
      assert(published.document.includes('<w:commentRangeStart w:id="0"/>') &&
        published.document.includes('<w:commentRangeEnd w:id="0"/>'), 'the marker pair must survive')
    }
    if (item.name === 'independent-chains') {
      // Only the two revisions were resolved; both comments survive verbatim.
      assert(!published.document.includes('<w:ins'), 'the insertion must be gone')
      assert(!published.document.includes('GONE'), 'the deleted text must be gone')
      assert(published.document.includes('alpha') && published.document.includes('beta') && published.document.includes('omega'),
        'every untouched block must survive')
      assert.equal((published.document.match(/commentRangeStart/g) ?? []).length, 2, 'both comment ranges must survive')
      assert.equal((published.document.match(/commentRangeStart w:id="0"/g) ?? []).length, 1)
      assert.equal((published.document.match(/commentRangeStart w:id="1"/g) ?? []).length, 1)
    }
    if (['rich-body-edit', 'rich-thread-edit', 'rich-thread-edit-and-resolve'].includes(item.name)) {
      assert(zipEntry(item.path, 'word/document.xml').equals(originalDocument), 'rich body edits must not change the document body')
      for (const tag of ['b', 'i', 'u', 'strike', 'tab', 'br']) {
        assert(new RegExp(`<w:${tag}(?:\\s|/|>)`).test(published.comments), `missing rich body construct ${tag}`)
      }
    }
    if (item.name === 'rich-thread-edit') {
      assert(zipEntry(item.path, 'word/commentsExtended.xml').equals(originalExtended), 'thread linkage must remain byte-identical')
      assert(published.comments.includes('w14:paraId="12345678" w14:textId="ABCDEF12"'), 'source paragraph metadata must survive')
    }
    if (item.name === 'rich-reply') {
      assert(zipEntry(item.path, 'word/document.xml').equals(originalDocument), 'rich replies must not change body ranges')
    }
    if (item.name === 'rich-format-only') {
      assert(zipEntry(item.path, 'word/document.xml').equals(originalDocument), 'format-only edits must not change the document body')
      assert(published.comments.includes('<w:b/>'), 'format-only marks must publish')
    }
    if (item.name === 'rich-properties-format-only') {
      assert(zipEntry(item.path, 'word/document.xml').equals(originalDocument))
      assert(published.comments.includes('<w:jc w:val="right"/>'))
      assert(published.comments.includes('<w:color w:val="336699"/>'))
      assert(published.comments.includes('<w:sz w:val="28"/>'))
    }

    await stop(); await launch(); await open(item.path)
    const reopened = await model()
    if (item.commentUI) {
      assert(zipEntry(item.path, 'word/document.xml').equals(originalDocument))
      assert(zipEntry(item.path, 'word/comments.xml').equals(originalComments))
      assert.equal(reopened.attrs.wordAnnotations.comments.find(comment => comment.sourceId === '0').status, 'resolved')
      await verifyCommentUI(`${item.name} restart`, caseFilter === 'comment-review-ui')
    }
    const annotations = reopened.attrs.wordAnnotations
    assert.equal((annotations?.revisions ?? []).length, item.revisionsAfter,
      `${item.name}: unexpected pending revision count after the decision`)
    const comments = annotations?.comments ?? []
    if (item.name === 'combined-range-accept') {
      assert.equal(comments.length, 1)
      assert.deepEqual(comments[0].anchors, [{ blockId: comments[0].anchors[0].blockId, start: 0, end: 21 }],
        'the reopened range must cover the surviving text exactly')
      assert.equal(comments[0].text, 'Scope note')
    }
    if (item.name === 'combined-range-reject') {
      assert.equal(comments.length, 1)
      assert.deepEqual(comments[0].anchors[0], { blockId: comments[0].anchors[0].blockId, start: 0, end: 13 },
        'the rejected insertion shrinks the range to "before  after"')
      assert.equal(comments[0].status, 'open')
    }
    if (item.name === 'independent-chains') {
      assert.equal(comments.length, 2, 'both comments must reopen')
      assert.equal(comments.find(comment => comment.sourceId === '0')?.anchors[0].end, 5)
      assert.equal(comments.find(comment => comment.sourceId === '1')?.anchors[0].end, 7)
      assert.equal(comments.find(comment => comment.sourceId === '0')?.text, 'First chain')
      assert.equal(comments.find(comment => comment.sourceId === '1')?.text, 'Second chain')
    }
    if (item.name === 'bookmark-scope-create') {
      const created = comments.find(comment => comment.text === 'New note')
      assert.ok(created, 'the created comment must reopen')
      assert.deepEqual(created.anchors, [{ blockId: created.anchors[0].blockId, start: 0, end: 6 }])
      const document = textOf(item.path, 'word/document.xml')
      assert(document.includes('<w:bookmarkStart w:id="1" w:name="TARGET"/>'), 'the bookmark start must survive verbatim')
      assert(document.includes('<w:bookmarkEnd w:id="1"/>'), 'the bookmark end must survive verbatim')
    }
    if (item.name === 'bookmark-scope-move') {
      assert.equal(comments.length, 1)
      assert.deepEqual(comments[0].anchors, [{ blockId: comments[0].anchors[0].blockId, start: 0, end: 11 }],
        'the moved range must cover the bookmark paragraph text')
      const document = textOf(item.path, 'word/document.xml')
      assert(document.includes('<w:bookmarkStart w:id="1" w:name="TARGET"/>'), 'the bookmark start must survive verbatim')
      assert(document.includes('<w:bookmarkEnd w:id="1"/>'), 'the bookmark end must survive verbatim')
    }
    if (item.name === 'revision-edge-anchor') {
      const created = comments.find(comment => comment.text === 'New note')
      assert.ok(created, 'the created comment must reopen')
      assert.deepEqual(created.anchors, [{ blockId: created.anchors[0].blockId, start: 1, end: 4 }],
        'the range must sit exactly at the insertion span edges')
      const document = textOf(item.path, 'word/document.xml')
      assert(document.includes('<w:ins w:id="7" w:author="Ann">'), 'the unrelated insertion must survive verbatim')
    }
    if (['rich-body-edit', 'rich-thread-edit', 'rich-thread-edit-and-resolve'].includes(item.name)) {
      assert.equal(comments.length, 1)
      assert.equal(comments[0].text, richText)
      assert.equal(comments[0].editableBody, false, 'mixed marks must never enter the flat-text rewrite adapter')
    }
    if (item.name === 'rich-thread-edit') {
      assert.equal(comments[0].thread?.paraId, '12345678')
      assert.equal(comments[0].thread?.done, false)
    }
    if (item.name === 'rich-thread-edit-and-resolve') {
      assert.equal(comments[0].status, 'resolved')
      assert.equal(comments[0].thread?.paraId, '12345678')
      assert.equal(comments[0].thread?.done, true)
      assert(published.comments.includes('w14:paraId="12345678" w14:textId="ABCDEF12"'))
    }
    if (item.name === 'rich-reply') {
      assert.equal(comments.length, 2)
      const reply = comments.find(comment => comment.text === richText)
      const parent = comments.find(comment => comment.sourceId === '0')
      assert(reply?.thread && parent?.thread)
      assert.equal(reply.thread.paraIdParent, parent.thread.paraId)
    }
    if (item.name === 'rich-bookmark-create') {
      const created = comments.find(comment => comment.text === richText)
      assert(created)
      assert.equal(created.anchors[0].end, 6)
      assert(published.document.includes('<w:bookmarkStart w:id="1" w:name="TARGET"/>'))
      assert(published.comments.includes('<w:strike/>') && published.comments.includes('<w:tab/>'))
    }
    if (item.name.startsWith('nested-history-')) {
      assert(!published.document.includes('<w:ins ') && !published.document.includes('<w:del '))
      assert.equal(comments.length, 1)
      assert.equal(comments[0].anchors[0].end, item.name.endsWith('inner-first') ? 15 : 11)
      assert.equal(comments[0].text, 'Scope note')
    }
    if (item.expectedAnchorEnd !== undefined) {
      assert(!published.document.includes('<w:ins ') && !published.document.includes('<w:del '))
      assert.equal(comments[0].anchors[0].end, item.expectedAnchorEnd)
      assert.equal(comments[0].text, 'Scope note')
    }
    if (item.name === 'rich-format-only' || item.name === 'rich-format-and-history') {
      assert.equal(comments[0].text, 'Scope note')
      assert(textOf(item.path, 'word/comments.xml').includes('<w:b/>'), 'format-only marks must survive restart and revision decisions')
    }
    if (item.name === 'rich-properties-format-only') {
      assert.equal(comments[0].text, 'Scope note')
      assert.equal(comments[0].body.paragraphs[0].alignment, 'right')
      assert.equal(comments[0].body.paragraphs[0].inlines[0].color, '336699')
      assert.equal(comments[0].body.paragraphs[0].inlines[0].fontSize, 28)
      await page.waitForFunction(() => {
        const card = document.querySelector('[data-testid="native-comment-card"][data-comment-id="comment-0"]')
        const text = Array.from(card?.querySelectorAll('span') ?? [])
          .find(element => !element.children.length && element.textContent === 'Scope note' && element.style.color)
        return text?.style.color === 'rgb(51, 102, 153)' && text.style.fontSize === '14pt' &&
          text.parentElement.style.textAlign === 'right'
      })
    }
    pass(`${item.name}: restart/reopen retains the exact published anchors, markers and comments`)
  }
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
  try {
    await stop()
    report.teardown = { closedNormally: true, unsavedChangesPolicy: "Don't Save" }
    writeFileSync(join(root, 'report.json'), JSON.stringify(report, null, 2))
  } catch (error) {
    // A stuck close is a failure, never a silent success: surface it loudly
    // (and keep the original failure as the thrown error).
    report.teardownError = String(error)
    writeFileSync(join(root, 'report.json'), JSON.stringify(report, null, 2))
    console.error(`TEARDOWN FAILED: ${error}`)
    process.exitCode = 1
  }
}
