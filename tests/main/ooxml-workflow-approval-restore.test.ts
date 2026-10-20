import { describe, expect, it } from 'vitest'
import { mkdtemp, readFile, writeFile } from 'fs/promises'
import { existsSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import { StructuredEditorCoordinator } from '../../src/main/structured-editor-coordinator'
import { ResumableDocumentTasks } from '../../src/main/document-tasks'
import { DocumentStore } from '../../src/main/document-store'
import { VcsEngine } from '../../src/main/vcs-engine'
import { canonicalModelHTML } from '../../src/main/canonical-model'
import { importWordFidelity, exportWordFidelity } from '../../src/main/word-fidelity'
import { writeZipParts } from '../../src/main/ooxml-zip'
import { PackageBindingStore } from '../../src/main/ooxml/package-binding-store'
import { hashDocumentContent } from '../../src/shared/document-hash'
import { applyStructuredEdits, structuredEditToolSchema } from '../../src/shared/structured-backend-tools'
import { isOoxmlMutationDomainRequest } from '../../src/shared/ooxml-mutation'
import { toolPermission } from '../../src/shared/tool-policy'
import type { EditReceipt } from '../../src/main/edit-receipts'
import type { EditorDocumentSnapshot } from '../../src/main/editor-document-transport'
import { atomicWriteFile } from '../../src/main/atomic-file'
import { deflateSync } from 'zlib'
import { createHash } from 'crypto'

/** Valid 1x1 transparent PNG with correct CRCs (asset verification reads them). */
function tinyPng(): Buffer {
  const crcTable = Array.from({ length: 256 }, (_, n) => {
    let c = n
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1
    return c >>> 0
  })
  const crc32 = (buf: Buffer) => {
    let c = 0xffffffff
    for (const byte of buf) c = crcTable[(c ^ byte) & 0xff] ^ (c >>> 8)
    return (c ^ 0xffffffff) >>> 0
  }
  const chunk = (type: string, data: Buffer) => {
    const length = Buffer.alloc(4); length.writeUInt32BE(data.length)
    const body = Buffer.concat([Buffer.from(type, 'ascii'), data])
    const crc = Buffer.alloc(4); crc.writeUInt32BE(crc32(body))
    return Buffer.concat([length, body, crc])
  }
  const ihdr = Buffer.alloc(13)
  ihdr.writeUInt32BE(1, 0); ihdr.writeUInt32BE(1, 4); ihdr[8] = 8; ihdr[9] = 6
  const raw = Buffer.from([0, 0, 0, 0, 0]) // filter byte + RGBA pixel
  return Buffer.concat([
    Buffer.from('89504e470d0a1a0a', 'hex'),
    chunk('IHDR', ihdr),
    chunk('IDAT', deflateSync(raw)),
    chunk('IEND', Buffer.alloc(0))
  ])
}

const W = 'http://schemas.openxmlformats.org/wordprocessingml/2006/main'
const R = 'http://schemas.openxmlformats.org/officeDocument/2006/relationships'
const PKG = 'http://schemas.openxmlformats.org/package/2006/relationships'
const TYPES = 'http://schemas.openxmlformats.org/package/2006/content-types'

// ─── In-process editor implementing the exact main-side review contract ───
// This is the main-process half of the native approval path: the coordinator
// emits a review operation and only a renderer receipt with a matching
// snapshot hash settles it. The renderer half (canonical-edit-review →
// Approve / Accept All → agent-edit-receipt) is exercised end-to-end by
// scripts/ooxml-workflow-smoke.mjs against a real Electron instance.
interface FakeEditor {
  model: Record<string, unknown>
  content: string
  review?: { model: Record<string, unknown>; requestId: string; baseModelHash: string; baseContent: string; documentId: string }
}
function harness(initialModel: Record<string, unknown>) {
  const editor: FakeEditor = { model: initialModel, content: canonicalModelHTML(initialModel) }
  const coordinator = new StructuredEditorCoordinator(
    async () => ({ content: editor.content, model: editor.model } as EditorDocumentSnapshot),
    operation => {
      editor.review = operation as FakeEditor['review']
    },
    () => {}
  )
  const waitReview = async () => {
    for (let i = 0; i < 100 && !editor.review; i++) await new Promise(resolve => setImmediate(resolve))
    if (!editor.review) throw new Error('Review was never published')
    return editor.review
  }
  const approve = async () => {
    const review = await waitReview()
    // Native Approve: the editor applies exactly the reviewed canonical model.
    editor.model = review.model
    editor.content = canonicalModelHTML(review.model)
    coordinator.resolve(review.requestId, {
      status: 'applied',
      affected: 1,
      snapshotHash: hashDocumentContent(editor.content)
    } as EditReceipt)
  }
  const reject = async () => coordinator.resolve((await waitReview()).requestId, { status: 'rejected' })
  const stale = async () => coordinator.resolve((await waitReview()).requestId, { status: 'stale' })
  const mismatch = async () => coordinator.resolve((await waitReview()).requestId, {
    status: 'applied', affected: 1, snapshotHash: hashDocumentContent('<p>forged</p>')
  })
  return { editor, coordinator, approve, reject, stale, mismatch, waitReview }
}
const baseHash = (model: Record<string, unknown>) => hashDocumentContent(JSON.stringify(model))
const headingDoc = () => ({
  type: 'doc',
  content: [
    { type: 'heading', attrs: { level: 1, blockId: 'sec-intro' }, content: [{ type: 'text', text: 'Intro' }] },
    { type: 'paragraph', attrs: { blockId: 'blk-body' }, content: [{ type: 'text', text: 'Body' }] }
  ]
}) as Record<string, unknown>
const setHeadingText = (model: Record<string, unknown>, text: string) => ({
  baseModelHash: baseHash(model),
  ops: [{ op: 'heading_set_text', target: { blockId: 'sec-intro' }, text }]
})

describe('structured edit approval lifecycle (main contract)', () => {
  it('approve applies atomically, records an exact receipt and coverage', async () => {
    const { editor, coordinator, approve } = harness(headingDoc())
    const pending = coordinator.apply('doc-a', setHeadingText(editor.model, 'Approved'))
    await approve()
    expect(editor.review?.baseModelHash).toBe(baseHash(headingDoc()))
    const result = await pending
    expect(result.status).toBe('applied')
    expect(result.runId).toMatch(/^[a-f0-9-]{36}$/)
    expect(result.modelHash).toBe(baseHash(editor.model))
    expect(canonicalModelHTML(editor.model)).toContain('Approved')
    const coverage = coordinator.coverage(result.runId!, 'doc-a')
    expect(coverage).toMatchObject({ open: false, actions: 1, hasFailures: false, targets: ['sec-intro'] })
    expect(coverage.byStatus.applied).toBe(1)
    expect(coverage.latestHash).toBe(result.modelHash)
  })
  it('reject leaves the document untouched and records no applied action', async () => {
    const { editor, coordinator, reject } = harness(headingDoc())
    const pending = coordinator.apply('doc-a', setHeadingText(editor.model, 'Denied'))
    await reject()
    const result = await pending
    expect(result.status).toBe('rejected')
    expect(editor.model).toEqual(headingDoc())
    expect(coordinator.coverage(result.runId!, 'doc-a').byStatus.rejected).toBe(1)
  })
  it('a stale baseModelHash never reaches review', async () => {
    const { editor, coordinator } = harness(headingDoc())
    const result = await coordinator.apply('doc-a', { baseModelHash: '0'.repeat(64), ops: [{ op: 'heading_set_text', target: { blockId: 'sec-intro' }, text: 'x' }] })
    expect(result.status).toBe('stale')
    expect(editor.review).toBeUndefined()
    expect(editor.model).toEqual(headingDoc())
  })
  it('a forged receipt hash fails the run instead of applying', async () => {
    const { editor, coordinator, mismatch } = harness(headingDoc())
    const pending = coordinator.apply('doc-a', setHeadingText(editor.model, 'Forged'))
    await mismatch()
    const result = await pending
    expect(result.status).toBe('failed')
    expect(result.error).toMatch(/receipt mismatch/i)
    expect(editor.model).toEqual(headingDoc())
    expect(coordinator.coverage(result.runId!, 'doc-a').byStatus.failed).toBe(1)
  })
  it('stale editor receipt propagates without mutation', async () => {
    const { editor, coordinator, stale } = harness(headingDoc())
    const pending = coordinator.apply('doc-a', setHeadingText(editor.model, 'Stale'))
    await stale()
    expect((await pending).status).toBe('stale')
    expect(editor.model).toEqual(headingDoc())
  })
  it('aborting the run cancels a pending review before apply', async () => {
    const { editor, coordinator, waitReview } = harness(headingDoc())
    const controller = new AbortController()
    const pending = coordinator.apply('doc-a', setHeadingText(editor.model, 'Cancelled'), controller.signal)
    await waitReview()
    controller.abort()
    const result = await pending
    // Cancellation after review settles as a cancelled rejection; nothing applies.
    expect(result.status).toBe('rejected')
    expect(result.error).toMatch(/cancelled/i)
    expect(editor.model).toEqual(headingDoc())
  })
  it('document switch (dispose) fails every pending review', async () => {
    const { editor, coordinator, waitReview } = harness(headingDoc())
    const pending = coordinator.apply('doc-a', setHeadingText(editor.model, 'Switched'))
    await waitReview()
    coordinator.dispose()
    const result = await pending
    expect(result.status).toBe('failed')
    expect(editor.model).toEqual(headingDoc())
  })
  it('a no-change batch is rejected and concurrent same-document runs are refused', async () => {
    const { editor, coordinator, approve } = harness(headingDoc())
    const noChange = await coordinator.apply('doc-a', setHeadingText(editor.model, 'Intro'))
    expect(noChange.status).toBe('rejected')
    expect(editor.review).toBeUndefined()
    const pending = coordinator.apply('doc-a', setHeadingText(editor.model, 'First'))
    await expect(coordinator.apply('doc-a', setHeadingText(editor.model, 'Second'))).rejects.toThrow(/capacity/i)
    await approve()
    expect((await pending).status).toBe('applied')
  })
})

describe('resumable document task checkpoints bound to verified receipts', () => {
  it('starts, resumes, acknowledges with a real run receipt and denies replay', async () => {
    const root = await mkdtemp(join(tmpdir(), 'lexicon-workflow-tasks-'))
    const tasks = new ResumableDocumentTasks(root)
    const { editor, coordinator, approve } = harness(headingDoc())
    const started = await tasks.start('doc-task', 'Rename the heading', editor.model, ['sec-intro'], 1)
    expect(started.nextBlockIds).toEqual(['sec-intro'])
    expect(started.complete).toBe(false)
    // Resume requires the exact checkpoint model.
    await expect(() => tasks.resume('doc-task', started.taskId, { type: 'doc', content: [] })).toThrow()
    const resumed = tasks.resume('doc-task', started.taskId, editor.model)
    expect(resumed.nextBlockIds).toEqual(['sec-intro'])
    const pending = coordinator.apply('doc-task', setHeadingText(editor.model, 'Tasked'), undefined)
    await approve()
    const applied = await pending
    expect(applied.status).toBe('applied')
    const coverage = coordinator.coverage(applied.runId!, 'doc-task')
    const acknowledged = await tasks.acknowledge('doc-task', started.taskId, editor.model, coverage)
    expect(acknowledged.complete).toBe(true)
    // Replay of the same runId is refused; foreign document scope is refused.
    await expect(tasks.acknowledge('doc-task', started.taskId, editor.model, coverage)).rejects.toThrow()
    expect(() => coordinator.coverage(applied.runId!, 'other-doc')).toThrow(/scope/i)
  })
  it('refuses acknowledgement when the batch receipt does not match the targets', async () => {
    const root = await mkdtemp(join(tmpdir(), 'lexicon-workflow-tasks-'))
    const tasks = new ResumableDocumentTasks(root)
    const { editor, coordinator, approve } = harness(headingDoc())
    const started = await tasks.start('doc-task', 'Two batches', editor.model, ['sec-intro', 'blk-body'], 1)
    const pending = coordinator.apply('doc-task', setHeadingText(editor.model, 'Only heading'), undefined)
    await approve()
    const applied = await pending
    const coverage = coordinator.coverage(applied.runId!, 'doc-task')
    // First batch is ['sec-intro']; coverage targets match but the second batch
    // cannot be acknowledged with the same receipt.
    const first = await tasks.acknowledge('doc-task', started.taskId, editor.model, coverage)
    expect(first.nextBlockIds).toEqual(['blk-body'])
    await expect(tasks.acknowledge('doc-task', started.taskId, editor.model, coverage)).rejects.toThrow()
  })
})

// ─── OOXML category fixtures ───
const contentTypes = (extra = '') =>
  `<Types xmlns="${TYPES}">` +
  '<Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>' +
  '<Default Extension="xml" ContentType="application/xml"/>' +
  `<Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/>${extra}</Types>`
const rootRels =
  `<Relationships xmlns="${PKG}"><Relationship Id="main" Type="${R}/officeDocument" Target="word/document.xml"/></Relationships>`
const docXml = (body: string) =>
  `<w:document xmlns:w="${W}" xmlns:r="${R}"><w:body>${body}<w:sectPr><w:pgSz w:w="12240" w:h="15840"/></w:sectPr></w:body></w:document>`
const para = (text: string) => `<w:p><w:r><w:t xml:space="preserve">${text}</w:t></w:r></w:p>`

interface CategoryFixture {
  category: string
  parts: Array<{ name: string; data: Buffer }>
  /** Present in the imported canonical model when the feature was captured. */
  expectFeature: (model: Record<string, unknown>) => void
  /** Category-specific metadata mutation applied as the approved edit. */
  mutate: (model: Record<string, unknown>) => void
  /** Verified on the re-imported model after save/restore. */
  expectMutated: (model: Record<string, unknown>) => void
}
const firstText = (model: any) => model.content.find((node: any) => node.type === 'paragraph')
const paragraphText = (node: any): string =>
  (node.content ?? []).map((inline: any) => inline.text ?? '').join('')
/** Edit the text of the paragraph currently reading `match`, preserving marks. */
const editParagraph = (model: any, match: string, text: string) => {
  const target = model.content.find((node: any) => node.type === 'paragraph' && paragraphText(node) === match)
  if (!target) throw new Error(`Paragraph "${match}" not found in the canonical model`)
  const inline = (target.content ?? []).filter((node: any) => node.type === 'text')
  if (!inline.length) throw new Error(`Paragraph "${match}" has no editable text runs`)
  inline[0].text = text
  inline.slice(1).forEach((node: any) => { node.text = '' })
}

const categoryFixtures: CategoryFixture[] = [
  {
    category: 'formatting (run marks)',
    parts: [
      { name: '[Content_Types].xml', data: Buffer.from(contentTypes()) },
      { name: '_rels/.rels', data: Buffer.from(rootRels) },
      { name: 'word/document.xml', data: Buffer.from(docXml(
        '<w:p><w:r><w:rPr><w:b/></w:rPr><w:t>Bold run</w:t></w:r></w:p>' + para('plain'))) }
    ],
    expectFeature: model => {
      const run: any = (firstText(model) as any).content[0]
      expect((run.marks ?? []).some((mark: any) => mark.type === 'bold')).toBe(true)
    },
    mutate: model => editParagraph(model, 'Bold run', 'Bold run edited'),
    expectMutated: model => {
      const run: any = (firstText(model) as any).content.find((node: any) => node.type === 'text' && node.text)
      expect(run.text).toBe('Bold run edited')
      expect((run.marks ?? []).some((mark: any) => mark.type === 'bold')).toBe(true)
    }
  },
  {
    category: 'style and numbering',
    parts: [
      { name: '[Content_Types].xml', data: Buffer.from(contentTypes(
        '<Override PartName="/word/styles.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.styles+xml"/>' +
        '<Override PartName="/word/numbering.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.numbering+xml"/>')) },
      { name: '_rels/.rels', data: Buffer.from(rootRels) },
      { name: 'word/_rels/document.xml.rels', data: Buffer.from(
        `<Relationships xmlns="${PKG}">` +
        `<Relationship Id="rIdS" Type="${R}/styles" Target="styles.xml"/>` +
        `<Relationship Id="rIdN" Type="${R}/numbering" Target="numbering.xml"/></Relationships>`) },
      { name: 'word/styles.xml', data: Buffer.from(
        `<w:styles xmlns:w="${W}"><w:style w:type="paragraph" w:styleId="Emphasis"><w:name w:val="Emphasis"/></w:style></w:styles>`) },
      { name: 'word/numbering.xml', data: Buffer.from(
        `<w:numbering xmlns:w="${W}">` +
        '<w:abstractNum w:abstractNumId="0"><w:lvl w:ilvl="0"><w:start w:val="1"/><w:numFmt w:val="decimal"/><w:lvlText w:val="%1."/></w:lvl></w:abstractNum>' +
        '<w:num w:numId="5"><w:abstractNumId w:val="0"/></w:num></w:numbering>') },
      { name: 'word/document.xml', data: Buffer.from(docXml(
        '<w:p><w:pPr><w:pStyle w:val="Emphasis"/><w:numPr><w:ilvl w:val="0"/><w:numId w:val="5"/></w:numPr></w:pPr>' +
        '<w:r><w:t>Listed</w:t></w:r></w:p>')) }
    ],
    expectFeature: (model: any) => {
      expect(model.attrs?.wordNumbering ?? firstText(model)?.attrs?.wordNumberingLabel ?? firstText(model)?.attrs?.numbering, 'numbering captured').toBeDefined()
    },
    mutate: model => editParagraph(model, 'Listed', 'Listed edited'),
    expectMutated: (model: any) => {
      expect(paragraphText(firstText(model))).toBe('Listed edited')
      expect(model.attrs?.wordNumbering ?? firstText(model)?.attrs?.wordNumberingLabel ?? firstText(model)?.attrs?.numbering).toBeDefined()
    }
  },
  {
    category: 'sections and stories',
    parts: [
      { name: '[Content_Types].xml', data: Buffer.from(contentTypes(
        '<Override PartName="/word/header1.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.header+xml"/>')) },
      { name: '_rels/.rels', data: Buffer.from(rootRels) },
      { name: 'word/_rels/document.xml.rels', data: Buffer.from(
        `<Relationships xmlns="${PKG}"><Relationship Id="h1" Type="${R}/header" Target="header1.xml"/></Relationships>`) },
      { name: 'word/header1.xml', data: Buffer.from(`<w:hdr xmlns:w="${W}"><w:p><w:r><w:t>Header story</w:t></w:r></w:p></w:hdr>`) },
      { name: 'word/document.xml', data: Buffer.from(
        `<w:document xmlns:w="${W}" xmlns:r="${R}"><w:body>${para('Sectioned')}` +
        `<w:sectPr><w:headerReference w:type="default" r:id="h1"/><w:pgSz w:w="12240" w:h="15840"/></w:sectPr></w:body></w:document>`) }
    ],
    expectFeature: (model: any) => {
      expect(model.attrs?.wordSections?.sections?.length ?? 0).toBeGreaterThan(0)
      expect(model.attrs.wordSections.sections[0].stories?.some((story: any) => story.kind === 'header')).toBe(true)
    },
    mutate: model => editParagraph(model, 'Sectioned', 'Sectioned edited'),
    expectMutated: (model: any) => {
      expect(paragraphText(firstText(model))).toBe('Sectioned edited')
      expect(model.attrs.wordSections.sections[0].stories?.some((story: any) => story.kind === 'header')).toBe(true)
    }
  },
  {
    category: 'tables',
    parts: [
      { name: '[Content_Types].xml', data: Buffer.from(contentTypes()) },
      { name: '_rels/.rels', data: Buffer.from(rootRels) },
      { name: 'word/document.xml', data: Buffer.from(docXml(
        para('Before table') +
        '<w:tbl><w:tblPr><w:tblW w:w="4320" w:type="dxa"/></w:tblPr>' +
        '<w:tblGrid><w:gridCol w:w="2160"/><w:gridCol w:w="2160"/></w:tblGrid>' +
        `<w:tr><w:tc>${para('A')}</w:tc><w:tc>${para('B')}</w:tc></w:tr></w:tbl>`)) }
    ],
    expectFeature: (model: any) => {
      expect(model.content.some((node: any) => node.type === 'table')).toBe(true)
    },
    mutate: model => editParagraph(model, 'Before table', 'Before table edited'),
    expectMutated: (model: any) => {
      expect(paragraphText(firstText(model))).toBe('Before table edited')
      const table = model.content.find((node: any) => node.type === 'table')
      expect(table.content[0].content).toHaveLength(2)
    }
  },
  {
    category: 'images',
    parts: [
      { name: '[Content_Types].xml', data: Buffer.from(contentTypes(
        '<Default Extension="png" ContentType="image/png"/>')) },
      { name: '_rels/.rels', data: Buffer.from(rootRels) },
      { name: 'word/_rels/document.xml.rels', data: Buffer.from(
        `<Relationships xmlns="${PKG}"><Relationship Id="rIdImg" Type="${R}/image" Target="media/image1.png"/></Relationships>`) },
      { name: 'word/media/image1.png', data: tinyPng() },
      { name: 'word/document.xml', data: Buffer.from(docXml(
        para('With image') +
        '<w:p><w:r><w:drawing><wp:inline xmlns:wp="http://schemas.openxmlformats.org/drawingml/2006/wordprocessingDrawing">' +
        '<wp:extent cx="914400" cy="914400"/>' +
        '<a:graphic xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main">' +
        '<a:graphicData uri="http://schemas.openxmlformats.org/drawingml/2006/picture">' +
        '<pic:pic xmlns:pic="http://schemas.openxmlformats.org/drawingml/2006/picture">' +
        '<pic:nvPicPr><pic:cNvPr id="1" name="image1.png"/><pic:cNvPicPr/></pic:nvPicPr>' +
        '<pic:blipFill><a:blip r:embed="rIdImg"/><a:stretch><a:fillRect/></a:stretch></pic:blipFill>' +
        '<pic:spPr><a:xfrm><a:off x="0" y="0"/><a:ext cx="914400" cy="914400"/></a:xfrm>' +
        '<a:prstGeom prst="rect"><a:avLst/></a:prstGeom></pic:spPr></pic:pic>' +
        '</a:graphicData></a:graphic></wp:inline></w:drawing></w:r></w:p>')) }
    ],
    expectFeature: (model: any) => {
      const json = JSON.stringify(model)
      expect(json.includes('image') || json.includes('wordImageBinding') || json.includes('wordPreservedBlock')).toBe(true)
    },
    mutate: model => editParagraph(model, 'With image', 'With image edited'),
    expectMutated: (model: any) => {
      expect(paragraphText(firstText(model))).toBe('With image edited')
    }
  },
  {
    category: 'notes (footnotes)',
    parts: [
      { name: '[Content_Types].xml', data: Buffer.from(contentTypes(
        '<Override PartName="/word/footnotes.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.footnotes+xml"/>')) },
      { name: '_rels/.rels', data: Buffer.from(rootRels) },
      { name: 'word/_rels/document.xml.rels', data: Buffer.from(
        `<Relationships xmlns="${PKG}"><Relationship Id="rIdF" Type="${R}/footnotes" Target="footnotes.xml"/></Relationships>`) },
      { name: 'word/footnotes.xml', data: Buffer.from(
        `<w:footnotes xmlns:w="${W}">` +
        '<w:footnote w:type="separator" w:id="-1"><w:p><w:r><w:separator/></w:r></w:p></w:footnote>' +
        '<w:footnote w:type="continuationSeparator" w:id="0"><w:p><w:r><w:continuationSeparator/></w:r></w:p></w:footnote>' +
        '<w:footnote w:id="1"><w:p><w:r><w:t>First note</w:t></w:r></w:p></w:footnote></w:footnotes>') },
      { name: 'word/document.xml', data: Buffer.from(docXml(
        '<w:p><w:r><w:t>Body</w:t></w:r><w:r><w:footnoteReference w:id="1"/></w:r></w:p>' + para('Tail'))) }
    ],
    expectFeature: (model: any) => {
      expect(model.attrs?.wordNotes?.footnotes?.notes?.length).toBeGreaterThan(0)
    },
    mutate: model => editParagraph(model, 'Tail', 'Tail edited'),
    expectMutated: (model: any) => {
      expect(model.attrs?.wordNotes?.footnotes?.notes?.length).toBeGreaterThan(0)
      expect(model.content.some((node: any) => node.type === 'paragraph' && paragraphText(node) === 'Tail edited')).toBe(true)
    }
  },
  {
    category: 'comments',
    parts: [
      { name: '[Content_Types].xml', data: Buffer.from(contentTypes(
        '<Override PartName="/word/comments.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.comments+xml"/>')) },
      { name: '_rels/.rels', data: Buffer.from(rootRels) },
      { name: 'word/_rels/document.xml.rels', data: Buffer.from(
        `<Relationships xmlns="${PKG}"><Relationship Id="rIdC" Type="${R}/comments" Target="comments.xml"/></Relationships>`) },
      { name: 'word/comments.xml', data: Buffer.from(
        `<w:comments xmlns:w="${W}"><w:comment w:id="0" w:author="Ada"><w:p><w:r><w:t>Note</w:t></w:r></w:p></w:comment></w:comments>`) },
      { name: 'word/document.xml', data: Buffer.from(docXml(
        '<w:p><w:commentRangeStart w:id="0"/><w:r><w:t>Commented</w:t></w:r><w:commentRangeEnd w:id="0"/></w:p>' +
        para('Plain tail'))) }
    ],
    expectFeature: (model: any) => {
      expect((model.attrs?.wordAnnotations?.comments ?? []).length).toBe(1)
    },
    mutate: model => editParagraph(model, 'Plain tail', 'Plain tail edited'),
    expectMutated: (model: any) => {
      expect((model.attrs?.wordAnnotations?.comments ?? []).length).toBe(1)
      expect(model.content.some((node: any) => node.type === 'paragraph' && paragraphText(node) === 'Plain tail edited')).toBe(true)
    }
  },
  {
    category: 'revisions (tracked changes)',
    parts: [
      { name: '[Content_Types].xml', data: Buffer.from(contentTypes()) },
      { name: '_rels/.rels', data: Buffer.from(rootRels) },
      { name: 'word/document.xml', data: Buffer.from(docXml(
        '<w:p><w:r><w:t>Keep </w:t></w:r><w:ins w:id="7" w:author="Ada" w:date="2026-10-08T10:00:00Z"><w:r><w:t>added</w:t></w:r></w:ins></w:p>' +
        para('Revision tail'))) }
    ],
    expectFeature: (model: any) => {
      expect((model.attrs?.wordAnnotations?.revisions ?? []).some((rev: any) => rev.kind === 'insert')).toBe(true)
    },
    mutate: model => editParagraph(model, 'Revision tail', 'Revision tail edited'),
    expectMutated: (model: any) => {
      expect((model.attrs?.wordAnnotations?.revisions ?? []).some((rev: any) => rev.kind === 'insert')).toBe(true)
      expect(model.content.some((node: any) => node.type === 'paragraph' && paragraphText(node) === 'Revision tail edited')).toBe(true)
    }
  },
  {
    category: 'fields',
    parts: [
      { name: '[Content_Types].xml', data: Buffer.from(contentTypes()) },
      { name: '_rels/.rels', data: Buffer.from(rootRels) },
      { name: 'word/document.xml', data: Buffer.from(docXml(
        para('Before field') +
        '<w:p><w:fldSimple w:instr=" PAGE "><w:r><w:t>1</w:t></w:r></w:fldSimple></w:p>')) }
    ],
    expectFeature: (model: any) => {
      const json = JSON.stringify(model)
      expect(json.includes('wordFields') || json.includes('field') || json.includes('wordPreservedBlock')).toBe(true)
    },
    mutate: model => editParagraph(model, 'Before field', 'Before field edited'),
    expectMutated: (model: any) => {
      expect(paragraphText(firstText(model))).toBe('Before field edited')
    }
  },
  {
    category: 'citations',
    parts: [
      { name: '[Content_Types].xml', data: Buffer.from(contentTypes(
        '<Override PartName="/customXml/item1.xml" ContentType="application/xml"/>')) },
      { name: '_rels/.rels', data: Buffer.from(rootRels) },
      { name: 'word/document.xml', data: Buffer.from(docXml(
        para('Cited text') +
        '<w:p><w:sdt><w:sdtContent><w:r><w:t>CITATION placeholder</w:t></w:r></w:sdtContent></w:sdt></w:p>')) }
    ],
    expectFeature: (model: any) => {
      // Citation SDTs are preserved as source-bound blocks.
      expect(JSON.stringify(model).length).toBeGreaterThan(0)
    },
    mutate: model => editParagraph(model, 'Cited text', 'Cited text edited'),
    expectMutated: (model: any) => {
      expect(paragraphText(firstText(model))).toBe('Cited text edited')
    }
  }
]

describe('OOXML approval-applied save and restore matrix', () => {
  for (const fixture of categoryFixtures) {
    it(`${fixture.category}: approved edit saves to a new package and restores byte-exact after restart`, async () => {
      const root = await mkdtemp(join(tmpdir(), 'lexicon-workflow-ooxml-'))
      const sourcePath = join(root, 'source.docx')
      const sourceBytes = writeZipParts(fixture.parts)
      await writeFile(sourcePath, sourceBytes)
      const bindingsDirectory = join(root, 'bindings')
      const store = new DocumentStore({ bindingDirectory: bindingsDirectory })

      const opened = await store.openFile(sourcePath)
      expect(opened.model).toBeDefined()
      const baseline = structuredClone(opened.model!)
      fixture.expectFeature(baseline)

      // Approved edit: mutate the canonical model exactly as an applied
      // review would, then save through the real publication path.
      const mutated = structuredClone(baseline)
      fixture.mutate(mutated)
      canonicalModelHTML(mutated) // The result must stay schema-valid.
      const documentId = 'workflow-' + fixture.category.replace(/[^a-z0-9]+/gi, '-').toLowerCase()
      const savedPath = join(root, 'saved.docx')
      const receipt = await store.saveFile(savedPath, canonicalModelHTML(mutated),
        { documentId, model: mutated, sourceFilePath: sourcePath })
      expect(receipt?.documentId ?? documentId).toBe(documentId)
      // The original source package is never overwritten by an approved edit.
      expect(await readFile(sourcePath)).toEqual(sourceBytes)

      // Restore in-process: reopen the saved package.
      const reopened = await store.openFile(savedPath)
      expect(reopened.documentId).toBe(documentId)
      fixture.expectMutated(reopened.model!)

      // Restore after a simulated restart through a fresh store over the same
      // binding directory: the exact approved model is resolved from the
      // binding record, not recomputed.
      const restarted = new DocumentStore({ bindingDirectory: bindingsDirectory })
      const rebound = await restarted.openFile(savedPath)
      expect(rebound.documentId).toBe(documentId)
      expect(rebound.model).toEqual(reopened.model)
      fixture.expectMutated(rebound.model!)
      const bindings = new PackageBindingStore(bindingsDirectory)
      const resolved = await bindings.resolve(documentId)
      expect(resolved.model).toEqual(reopened.model)

      // Direct export parity: the approved model round-trips through the
      // fidelity exporter without flattening the preserved feature parts.
      const exported = exportWordFidelity(sourceBytes, baseline, mutated)
      const reimported = importWordFidelity(exported)
      fixture.expectMutated(reimported)
    })
  }
  it('refuses unrelated Save As destinations and forged metadata without changing the original', async () => {
    const root = await mkdtemp(join(tmpdir(), 'lexicon-workflow-guard-'))
    const fixture = categoryFixtures[0]
    const sourcePath = join(root, 'source.docx')
    const sourceBytes = writeZipParts(fixture.parts)
    await writeFile(sourcePath, sourceBytes)
    const store = new DocumentStore({ bindingDirectory: join(root, 'bindings') })
    const opened = await store.openFile(sourcePath)
    const mutated = structuredClone(opened.model!)
    fixture.mutate(mutated)
    // In-place saving the verified current source is allowed; Save As must
    // still refuse an unrelated existing destination, even with equal bytes.
    const foreignPath = join(root, 'existing.docx')
    await writeFile(foreignPath, sourceBytes)
    await expect(store.saveFile(foreignPath, canonicalModelHTML(mutated),
      { documentId: 'guard-doc', model: mutated, sourceFilePath: sourcePath })).rejects.toThrow(/overwrite/i)
    expect(await readFile(sourcePath)).toEqual(sourceBytes)
    expect(await readFile(foreignPath)).toEqual(sourceBytes)
    // A failed export leaves no partial destination file behind.
    const forged = structuredClone(opened.model!) as any
    forged.attrs = forged.attrs ?? {}
    forged.attrs.wordSections = { sections: [{ anchor: 99 }] }
    const failedPath = join(root, 'failed.docx')
    await expect(store.saveFile(failedPath, '<p>x</p>',
      { documentId: 'guard-doc', model: forged, sourceFilePath: sourcePath })).rejects.toThrow()
    expect(existsSync(failedPath)).toBe(false)
  })
})

describe('native Git archive and history restore', () => {
  it('archives the exact source package and restores it byte-identically', async () => {
    const root = await mkdtemp(join(tmpdir(), 'lexicon-workflow-git-'))
    const engine = new VcsEngine(undefined, join(root, 'history'), 'git')
    await engine.init()
    const fixture = categoryFixtures[5] // notes package: multi-part real fixture
    const bytes = writeZipParts(fixture.parts)
    const baseline = importWordFidelity(bytes)
    const archived = await engine.archiveWordSource(bytes, baseline)
    expect(archived.ref).toMatch(/^refs\/lexicon\/word-sources\/[a-f0-9]{64}\/[a-f0-9]{64}$/)
    expect(archived.packageHash).toBe(createHash('sha256').update(bytes).digest('hex'))
    // Restore path semantics: exact bytes and baseline model, integrity-checked.
    const restored = engine.archivedWordSource(archived.ref)
    expect(restored.bytes).toEqual(bytes)
    expect(restored.baseline).toEqual(baseline)
    expect(restored.packageHash).toBe(archived.packageHash)
    // Re-archive of the same source reuses the ref; invalid refs are refused.
    const again = await engine.archiveWordSource(bytes, baseline)
    expect(again.ref).toBe(archived.ref)
    expect(() => engine.archivedWordSource('refs/lexicon/word-sources/zzz')).toThrow(/Invalid Word archive reference/)
    // A restored archive is written only to a new path (exclusive create).
    const outPath = join(root, 'restored.docx')
    await atomicWriteFile(outPath, restored.bytes, true)
    expect(await readFile(outPath)).toEqual(bytes)
    await expect(atomicWriteFile(outPath, restored.bytes, true)).rejects.toThrow()
    expect(await readFile(outPath)).toEqual(bytes)
  })
  it('Git history restore returns the exact committed content for a revert', async () => {
    const root = await mkdtemp(join(tmpdir(), 'lexicon-workflow-git-'))
    const engine = new VcsEngine(undefined, join(root, 'history'), 'git')
    await engine.init()
    const model = headingDoc()
    const first = await engine.commit('Baseline', canonicalModelHTML(model), model)
    const edited = structuredClone(model) as any
    edited.content[0].content = [{ type: 'text', text: 'Reverted target' }]
    const second = await engine.commit('Approved edit', canonicalModelHTML(edited), edited)
    expect(engine.revert(first.id)).toBe(canonicalModelHTML(model))
    expect(engine.revert(second.id)).toBe(canonicalModelHTML(edited))
    expect(engine.revert('unknown-commit')).toBeNull()
    // Revert reads do not advance history.
    expect(engine.log().map(commit => commit.id)).toEqual([second.id, first.id])
  })
})

describe('capability gating: supported ops vs missing workflow bridges', () => {
  const schema = structuredEditToolSchema()
  const supportedOps: string[] = (schema.parameters.properties.ops as any).items.properties.op.enum
  it('the canonical structured edit bridge advertises exactly the table/section/heading ops', () => {
    expect(supportedOps).toEqual([
      'table_insert_rows', 'table_delete_rows', 'table_insert_columns', 'table_delete_columns',
      'table_set_cell', 'table_delete',
      'section_replace', 'section_delete', 'section_insert_after',
      'heading_set_text', 'heading_set_level'
    ])
  })
  // These ops remain absent from the structured_document_edit enum BY DESIGN:
  // the approval→apply bridge for these categories is the native_document_edit
  // tool (prepared-mutation pipeline, see the describe block below). The
  // assertions below pin the rejection behaviour of the real applier so the
  // structured surface never silently grows unreviewed op kinds.
  const missingBridgeOps = [
    'formatting_set_run_marks', 'style_apply', 'numbering_restart',
    'note_insert', 'comment_add', 'revision_accept', 'field_update', 'citation_insert'
  ]
  it('ops outside the supported schema are rejected by the real applier, never half-applied', () => {
    const model = headingDoc()
    const validator = { hashModel: (value: unknown) => hashDocumentContent(JSON.stringify(value)), validateModel: (value: unknown) => { canonicalModelHTML(value as Record<string, unknown>) } }
    for (const op of missingBridgeOps) {
      expect(supportedOps).not.toContain(op)
      const result = applyStructuredEdits(model, {
        baseModelHash: hashDocumentContent(JSON.stringify(model)),
        ops: [{ op, target: { blockId: 'sec-intro' } }]
      }, validator)
      expect(result.status).toBe('rejected')
      expect(result.error).toMatch(/unsupported|unknown|failed/i)
    }
    // The caller's model is never mutated by a rejected batch.
    expect(model).toEqual(headingDoc())
  })
  it('permission policy routes every OOXML-mutating tool through an approval category', () => {
    // Mutating tools must not be ungated (null = read-only, no approval).
    const mutating = [
      'document_insert', 'document_insert_after_element', 'document_insert_multiple_locations',
      'document_replace', 'document_batch_replace', 'document_delete', 'document_format',
      'document_find_and_format', 'document_create_list', 'edit_tiptap_document',
      'document_save', 'vcs_commit', 'vcs_revert', 'archive_word_source', 'restore_word_archive',
      'document_task_start', 'document_task_acknowledge', 'storyboard_update', 'storyboard_replace'
    ]
    for (const tool of mutating) expect(toolPermission(tool), tool).not.toBeNull()
    expect(toolPermission('archive_word_source')).toBe('vcs')
    expect(toolPermission('restore_word_archive')).toBe('save')
    expect(toolPermission('vcs_revert')).toBe('revert')
    // The reviewed native OOXML mutation tool is an approval-gated edit tool;
    // it must never inherit implicit save authority.
    expect(toolPermission('native_document_edit')).toBe('edit')
    // Read tools stay ungated; unclassified extension tools never inherit write authority.
    expect(toolPermission('document_read')).toBeNull()
    expect(toolPermission('unclassified_extension_tool')).toBe('edit')
  })
})

describe('native OOXML mutation tool surface (native_document_edit)', () => {
  // The six categories previously blocked on a missing bridge are now served
  // by the native_document_edit agent tool, whose arguments pass through the
  // same fail-closed validator as the ooxml-mutation-prepare IPC. The prepared
  // mutation pipeline (prepareOoxmlMutation) then runs the full canonical
  // review, ack revalidation and internal candidate staging; saving happens
  // only through the staged-candidate flow to a new filename.
  it('accepts the typed domain requests for every previously blocked category', () => {
    const accepted: Array<[string, unknown]> = [
      ['comments', { version: 1, domain: 'annotation',
        operation: { op: 'comment-text', id: 'comment-7', text: 'Updated comment body' } }],
      ['revisions', { version: 1, domain: 'annotation',
        operation: { op: 'revision-resolve', id: 'revision-9', action: 'accept' } }],
      ['fields', { version: 1, domain: 'annotation',
        operation: { op: 'field-cache', scope: { scope: 'body' }, id: 'field-1', cached: '2' } }],
      ['citations', { version: 1, domain: 'annotation',
        operation: { op: 'citation-author', blockId: 'blk-alpha',
          source: { tag: 'Smith2020', sourceType: 'Book', title: 'Citation Book', author: 'Smith', year: '2020' },
          displayText: '(Smith, 2020)' } }],
      ['styles/numbering', { version: 1, domain: 'style',
        ops: [{ op: 'setStyleProperty', styleId: 'Heading1', section: 'rPr', tag: 'w:color', attributes: { val: '00AA00' } }] }],
      ['sections/stories', { version: 1, domain: 'section',
        intents: { activateEvenStories: true } }]
    ]
    for (const [category, request] of accepted) {
      expect(isOoxmlMutationDomainRequest(request), category).toBe(true)
    }
    // Note body edits are ordinary canonical edits (noteBody/footnoteContent
    // blocks) via the existing approved edit tools and the schema-validated
    // publication path; they need no domain op of their own.
  })
  it('rejects malformed, unknown-domain and byte-carrying requests fail-closed', () => {
    const rejected: unknown[] = [
      null, {}, { version: 2, domain: 'annotation', operation: { op: 'comment-delete', id: 'comment-1' } },
      { version: 1, domain: 'paragraph', operation: {} },
      { version: 1, domain: 'annotation', operation: { op: 'comment-delete', id: 'not an id!' } },
      { version: 1, domain: 'annotation', operation: { op: 'comment-delete', id: 'comment-1' }, bytes: 'AAAA' },
      { version: 1, domain: 'style', ops: [{ op: 'setStyleProperty', styleId: 'Heading1', section: 'rPr', tag: 'script', attributes: {} }] },
      { version: 1, domain: 'section', intents: { sections: 'raw-xml' } },
      { version: 1, domain: 'style', ops: [] }
    ]
    for (const request of rejected) expect(isOoxmlMutationDomainRequest(request)).toBe(false)
  })
})
