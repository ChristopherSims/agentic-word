import { describe, expect, it } from 'vitest'
import { mkdtemp, readFile, writeFile } from 'fs/promises'
import { tmpdir } from 'os'
import { join } from 'path'
import { createHash } from 'crypto'
import { wordStoryFieldGeometryDigest } from '../../src/main/ooxml/story-field-preparation'
import type { OoxmlMutationPipelineDeps } from '../../src/main/ooxml/prepared-mutation-pipeline'
import { StructuredEditorCoordinator } from '../../src/main/structured-editor-coordinator'
import { canonicalModelHTML } from '../../src/main/canonical-model'
import { importWordFidelity } from '../../src/main/word-fidelity'
import { writeZipParts, readZipParts } from '../../src/main/ooxml-zip'
import { hashDocumentContent } from '../../src/shared/document-hash'
import { prepareOoxmlMutation } from '../../src/main/ooxml/prepared-mutation-pipeline'
import { PreparedMutationStore } from '../../src/main/ooxml/prepared-mutation-store'
import type { EditReceipt } from '../../src/main/edit-receipts'
import type { EditorDocumentSnapshot } from '../../src/main/editor-document-transport'

const W = 'http://schemas.openxmlformats.org/wordprocessingml/2006/main'
const R = 'http://schemas.openxmlformats.org/officeDocument/2006/relationships'
const PKG = 'http://schemas.openxmlformats.org/package/2006/relationships'
const TYPES = 'http://schemas.openxmlformats.org/package/2006/content-types'

const contentTypes = (extra = '') =>
  `<Types xmlns="${TYPES}"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>` +
  '<Default Extension="xml" ContentType="application/xml"/>' +
  `<Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/>${extra}</Types>`
const rootRels =
  `<Relationships xmlns="${PKG}"><Relationship Id="main" Type="${R}/officeDocument" Target="word/document.xml"/></Relationships>`

const stylesOverride = '<Override PartName="/word/styles.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.styles+xml"/>'
const commentsOverride = '<Override PartName="/word/comments.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.comments+xml"/>'
const footnotesOverride = '<Override PartName="/word/footnotes.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.footnotes+xml"/>'

/** Annotated fixture: style Heading1, comment id 7, pending insertion 9, PAGE field, footnote 1. */
const annotatedParts = () => [
  { name: '[Content_Types].xml', data: Buffer.from(contentTypes(stylesOverride + commentsOverride + footnotesOverride)) },
  { name: '_rels/.rels', data: Buffer.from(rootRels) },
  { name: 'word/_rels/document.xml.rels', data: Buffer.from(
    `<Relationships xmlns="${PKG}"><Relationship Id="rIdS" Type="${R}/styles" Target="styles.xml"/>` +
    `<Relationship Id="rIdC" Type="${R}/comments" Target="comments.xml"/>` +
    `<Relationship Id="rIdF" Type="${R}/footnotes" Target="footnotes.xml"/></Relationships>`) },
  { name: 'word/styles.xml', data: Buffer.from(
    `<w:styles xmlns:w="${W}"><w:style w:type="paragraph" w:styleId="Heading1"><w:name w:val="heading 1"/><w:pPr><w:outlineLvl w:val="0"/></w:pPr></w:style></w:styles>`) },
  { name: 'word/comments.xml', data: Buffer.from(
    `<w:comments xmlns:w="${W}"><w:comment w:id="7" w:author="Ann" w:date="2024-01-01T00:00:00Z"><w:p><w:r><w:t>Original comment</w:t></w:r></w:p></w:comment></w:comments>`) },
  { name: 'word/footnotes.xml', data: Buffer.from(
    `<w:footnotes xmlns:w="${W}">` +
    '<w:footnote w:type="separator" w:id="-1"><w:p><w:r><w:separator/></w:r></w:p></w:footnote>' +
    '<w:footnote w:type="continuationSeparator" w:id="0"><w:p><w:r><w:continuationSeparator/></w:r></w:p></w:footnote>' +
    '<w:footnote w:id="1"><w:p><w:r><w:t>Original note</w:t></w:r></w:p></w:footnote></w:footnotes>') },
  { name: 'word/document.xml', data: Buffer.from(
    `<w:document xmlns:w="${W}" xmlns:r="${R}"><w:body>` +
    '<w:p><w:pPr><w:pStyle w:val="Heading1"/></w:pPr><w:r><w:t>Title</w:t></w:r></w:p>' +
    '<w:p><w:r><w:t>Body alpha text</w:t></w:r></w:p>' +
    '<w:p><w:commentRangeStart w:id="7"/><w:r><w:t>Commented text</w:t></w:r><w:commentRangeEnd w:id="7"/><w:r><w:commentReference w:id="7"/></w:r></w:p>' +
    '<w:p><w:ins w:id="9" w:author="Ann" w:date="2024-01-01T00:00:00Z"><w:r><w:t>Inserted text</w:t></w:r></w:ins></w:p>' +
    '<w:p><w:fldSimple w:instr=" PAGE "><w:r><w:t>1</w:t></w:r></w:fldSimple></w:p>' +
    '<w:p><w:r><w:t>Note carrier</w:t></w:r><w:r><w:footnoteReference w:id="1"/></w:r></w:p>' +
    '<w:sectPr><w:pgSz w:w="12240" w:h="15840"/></w:sectPr></w:body></w:document>') }
]

// In-process editor implementing the exact review contract the coordinator
// uses for prepared canonical targets: the editor adopts the reviewed model
// verbatim and receipts the post-apply snapshot hash.
function editorHarness(initialModel: Record<string, unknown>) {
  const editor = {
    model: initialModel,
    content: canonicalModelHTML(initialModel),
    review: undefined as undefined | { model: Record<string, unknown>; requestId: string }
  }
  const coordinator = new StructuredEditorCoordinator(
    async (documentId: string) => documentId === 'doc-a'
      ? ({ content: editor.content, model: editor.model } as EditorDocumentSnapshot) : null,
    operation => { editor.review = operation as typeof editor.review },
    () => {}
  )
  const waitReview = async () => {
    for (let i = 0; i < 1000 && !editor.review; i++) await new Promise(resolve => setTimeout(resolve, 5))
    if (!editor.review) throw new Error('Review was never published')
    return editor.review
  }
  const approve = async (beforeResolve?: () => Promise<void>) => {
    const review = await waitReview()
    editor.model = review.model
    editor.content = canonicalModelHTML(review.model)
    editor.review = undefined
    if (beforeResolve) await beforeResolve()
    coordinator.resolve(review.requestId, {
      status: 'applied', affected: 1,
      snapshotHash: hashDocumentContent(editor.content)
    } as EditReceipt)
  }
  const reject = async () => {
    const review = await waitReview()
    editor.review = undefined
    coordinator.resolve(review.requestId, { status: 'rejected' })
  }
  return { editor, coordinator, approve, reject, waitReview }
}

const sha256Hex = (bytes: Buffer) => createHash('sha256').update(bytes).digest('hex')

/** Fixture on disk + editor live on the SAME main-captured baseline object. */
async function setup(bytes?: Buffer) {
  const root = await mkdtemp(join(tmpdir(), 'lexicon-native-mutation-'))
  const source = join(root, 'source.docx')
  const original = bytes ?? writeZipParts(annotatedParts())
  await writeFile(source, original)
  const prepared = new PreparedMutationStore(join(root, 'prepared'))
  const baseline = importWordFidelity(original)
  const harness = editorHarness(baseline)
  const deps = {
    prepared,
    coordinator: harness.coordinator,
    readSnapshot: async (documentId: string) => documentId === 'doc-a'
      ? ({ content: harness.editor.content, model: harness.editor.model } as EditorDocumentSnapshot) : null,
    // Trusted main-owned capture of the pinned source (DocumentStore.capturedWordBaseline).
    capturedBaseline: () => ({ hash: sha256Hex(original), baseline })
  }
  return { root, source, original, prepared, baseline, harness, deps }
}

describe('native OOXML mutation pipeline (agent tool backend)', () => {
  it('reviews and durably restores a rich-story target before publishing any source bytes', async () => {
    const { root, source, original, prepared, harness, deps } = await setup()
    const pending = prepareOoxmlMutation(deps, {
      documentId: 'doc-a', physicalPath: source,
      request: { version: 1, domain: 'storyRich', operation: {
        op: 'create', kind: 'footer', variant: 'default',
        model: { type: 'doc', content: [
          { type: 'paragraph', attrs: { styleId: 'Heading1' }, content: [{ type: 'text', text: 'Rich footer' }] },
          { type: 'wordStoryTable', content: [{ type: 'wordStoryTableRow', content: [
            { type: 'wordStoryTableCell', content: [{ type: 'paragraph', content: [{ type: 'text', text: 'Footer cell' }] }] }
          ] }] }
        ] }
      } }
    })
    await Promise.race([harness.approve(), pending])
    expect((await pending).status).toBe('prepared')
    const accepted = prepared.accepted('doc-a')!
    expect(accepted.domain).toBe('storyRich')
    expect(JSON.stringify(accepted.targetModel)).toContain('wordStoryTable')
    expect(JSON.stringify(importWordFidelity(accepted.candidateBytes))).toContain('Rich footer')
    const restored = new PreparedMutationStore(join(root, 'prepared'))
    await restored.recover(async (path, hash) => sha256Hex(await readFile(path)) === hash)
    expect(restored.accepted('doc-a')?.candidateBytes).toEqual(accepted.candidateBytes)
    expect(await readFile(source)).toEqual(original)
  })
  it('loads real Word modern-comment relationships and reviews resolution without dropping paragraph/thread identity', async () => {
    const parts = annotatedParts()
    const comments = parts.find(part => part.name === 'word/comments.xml')!
    comments.data = Buffer.from(comments.data.toString()
      .replace('<w:comments ', '<w:comments xmlns:w14="http://schemas.microsoft.com/office/word/2010/wordml" ')
      .replace('<w:p>', '<w:p w14:paraId="AABBCCDD">'))
    const rels = parts.find(part => part.name === 'word/_rels/document.xml.rels')!
    rels.data = Buffer.from(rels.data.toString().replace('</Relationships>',
      '<Relationship Id="modern" Type="http://schemas.microsoft.com/office/2011/relationships/commentsExtended" Target="commentsExtended.xml"/></Relationships>'))
    const types = parts.find(part => part.name === '[Content_Types].xml')!
    types.data = Buffer.from(types.data.toString().replace('</Types>',
      '<Override PartName="/word/commentsExtended.xml" ContentType="application/vnd.ms-word.commentsExtended+xml"/></Types>'))
    parts.push({ name: 'word/commentsExtended.xml', data: Buffer.from(
      '<w15:commentsEx xmlns:w15="http://schemas.microsoft.com/office/word/2012/wordml">' +
      '<w15:commentEx w15:paraId="AABBCCDD" w15:done="0"/></w15:commentsEx>') })
    const { source, original, prepared, harness, deps } = await setup(writeZipParts(parts))
    expect(harness.editor.model.attrs).toMatchObject({ wordAnnotations: {
      comments: [{ id: 'comment-7', thread: { paraId: 'AABBCCDD', done: false } }]
    } })
    const pending = prepareOoxmlMutation(deps, {
      documentId: 'doc-a', physicalPath: source, request: { version: 1, domain: 'annotation',
        operation: { op: 'comment-status', id: 'comment-7', status: 'resolved' } }
    })
    await Promise.race([harness.approve(), pending])
    expect((await pending).status).toBe('prepared')
    const candidate = prepared.accepted('doc-a')!.candidateBytes
    expect(importWordFidelity(candidate).attrs).toMatchObject({ wordAnnotations: {
      comments: [{ status: 'resolved', thread: { paraId: 'AABBCCDD', done: true } }]
    } })
    expect(await readFile(source)).toEqual(original)
  })
  it('prepares story-field authoring, manual caches and main-owned measurements through the full reviewed target bridge', async () => {
    const parts = annotatedParts()
    const relationship = parts.find(part => part.name === 'word/_rels/document.xml.rels')!
    relationship.data = Buffer.from(relationship.data.toString().replace('</Relationships>',
      `<Relationship Id="footer" Type="${R}/footer" Target="footer1.xml"/></Relationships>`))
    const body = parts.find(part => part.name === 'word/document.xml')!
    body.data = Buffer.from(body.data.toString().replace('<w:sectPr>',
      '<w:sectPr><w:footerReference w:type="default" r:id="footer"/>'))
    const types = parts.find(part => part.name === '[Content_Types].xml')!
    types.data = Buffer.from(types.data.toString().replace('</Types>',
      '<Override PartName="/word/footer1.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.footer+xml"/></Types>'))
    parts.push({ name: 'word/footer1.xml', data: Buffer.from(`<w:ftr xmlns:w="${W}"><w:p><w:r><w:t>Page </w:t></w:r></w:p></w:ftr>`) })
    const { source, original, prepared, harness, deps } = await setup(writeZipParts(parts))
    const scope = { scope: 'story', kind: 'footer', variant: 'default', partName: 'word/footer1.xml' }
    const author = prepareOoxmlMutation(deps, {
      documentId: 'doc-a', physicalPath: source, request: { version: 1, domain: 'storyField', operation: {
        op: 'story-field-author', scope, blockId: 'story-footer-default-block-1',
        params: { kind: 'page' }, form: 'complex', cached: '1'
      } }
    })
    await harness.approve()
    expect((await author).status).toBe('prepared')
    const manual = prepareOoxmlMutation(deps, {
      documentId: 'doc-a', physicalPath: source, request: { version: 1, domain: 'storyField', operation: {
        op: 'story-field-cache-manual', scope, id: 'field-1', cached: '17', reason: 'Explicit user-supplied display'
      } }
    })
    await harness.approve()
    expect((await manual).status).toBe('prepared')
    expect(readZipParts(prepared.accepted('doc-a')!.candidateBytes)
      .find(part => part.name === 'word/footer1.xml')!.data.toString()).toContain('>17<')
    const revision = sha256Hex(Buffer.from(JSON.stringify(harness.editor.model)))
    const measureStoryLayout: NonNullable<OoxmlMutationPipelineDeps['measureStoryLayout']> = async input => {
      expect(input.documentId).toBe('doc-a')
      expect(input.revision).toBe(revision)
      expect(input.model).toEqual(harness.editor.model)
      expect(input.model).not.toBe(harness.editor.model)
      return {
        version: 1, revision: input.revision, sourceGeometryDigest: wordStoryFieldGeometryDigest(input.sourceBytes),
        fields: [{ fieldId: 'field-1', cached: '3' }], tocPages: [], chapters: []
      }
    }
    const measured = prepareOoxmlMutation({ ...deps, measureStoryLayout }, {
      documentId: 'doc-a', physicalPath: source, request: { version: 1, domain: 'storyField', operation: {
        op: 'story-field-cache', scope, id: 'field-1', cached: '3', binding: { revision, derivation: 'layout' }
      } }
    })
    await harness.approve()
    expect((await measured).status).toBe('prepared')
    expect(readZipParts(prepared.accepted('doc-a')!.candidateBytes)
      .find(part => part.name === 'word/footer1.xml')!.data.toString()).toContain('>3<')
    expect(await readFile(source)).toEqual(original)
  })
  it('reviews theme changes as a full source-derived catalog and preserves the physical source', async () => {
    const parts = annotatedParts()
    const relationships = parts.find(part => part.name === 'word/_rels/document.xml.rels')!
    relationships.data = Buffer.from(relationships.data.toString().replace('</Relationships>',
      `<Relationship Id="theme" Type="${R}/theme" Target="theme/theme1.xml"/></Relationships>`))
    const types = parts.find(part => part.name === '[Content_Types].xml')!
    types.data = Buffer.from(types.data.toString().replace('</Types>',
      '<Override PartName="/word/theme/theme1.xml" ContentType="application/vnd.openxmlformats-officedocument.theme+xml"/></Types>'))
    const solid = '<a:solidFill><a:schemeClr val="phClr"/></a:solidFill>'
    const scheme = ['dk1', 'lt1', 'dk2', 'lt2', 'accent1', 'accent2', 'accent3', 'accent4', 'accent5', 'accent6', 'hlink', 'folHlink']
      .map(slot => `<a:${slot}><a:srgbClr val="112233"/></a:${slot}>`).join('')
    const font = '<a:latin typeface="Arial"/><a:ea typeface=""/><a:cs typeface=""/>'
    const line = `<a:ln w="9525" cap="flat" cmpd="sng" algn="ctr">${solid}<a:prstDash val="solid"/><a:miter lim="800000"/></a:ln>`
    parts.push({ name: 'word/theme/theme1.xml', data: Buffer.from(
      '<a:theme xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main" name="Native fixture"><a:themeElements>' +
      `<a:clrScheme name="Fixture">${scheme}</a:clrScheme><a:fontScheme name="Fixture">` +
      `<a:majorFont>${font}</a:majorFont><a:minorFont>${font}</a:minorFont></a:fontScheme>` +
      `<a:fmtScheme name="Fixture"><a:fillStyleLst>${solid.repeat(3)}</a:fillStyleLst><a:lnStyleLst>${line.repeat(3)}</a:lnStyleLst>` +
      `<a:effectStyleLst>${'<a:effectStyle><a:effectLst/></a:effectStyle>'.repeat(3)}</a:effectStyleLst>` +
      `<a:bgFillStyleLst>${solid.repeat(3)}</a:bgFillStyleLst></a:fmtScheme></a:themeElements></a:theme>`) })
    const { source, original, prepared, harness, deps } = await setup(writeZipParts(parts))
    const pending = prepareOoxmlMutation(deps, {
      documentId: 'doc-a', physicalPath: source,
      request: { version: 1, domain: 'styleAuthoring', ops: [{ op: 'setThemeColor', slot: 'accent1', color: 'AABBCC' }] }
    })
    await harness.approve()
    expect((await pending).status).toBe('prepared')
    const accepted = prepared.accepted('doc-a')!
    expect(accepted.targetModel.attrs).toMatchObject({ wordStyleAssets: {
      theme: { colors: { accent1: 'AABBCC' }, checksum: expect.stringMatching(/^[a-f0-9]{64}$/) }
    } })
    expect((importWordFidelity(accepted.candidateBytes).attrs as Record<string, unknown>).wordStyleAssets)
      .toEqual((accepted.targetModel.attrs as Record<string, unknown>).wordStyleAssets)
    expect(await readFile(source)).toEqual(original)
  })
  it('chains annotation review after enabling even stories without existing story references', async () => {
    const { source, original, prepared, harness, deps } = await setup()
    const activate = prepareOoxmlMutation(deps, {
      documentId: 'doc-a', physicalPath: source,
      request: { version: 1, domain: 'section', intents: { activateEvenStories: true } }
    })
    await harness.approve()
    expect((await activate).status).toBe('prepared')
    const comment = prepareOoxmlMutation(deps, {
      documentId: 'doc-a', physicalPath: source,
      request: { version: 1, domain: 'annotation',
        operation: { op: 'comment-text', id: 'comment-7', text: 'After even activation' } }
    })
    await harness.approve()
    expect((await comment).status).toBe('prepared')
    expect(prepared.accepted('doc-a')!.targetModel.attrs).toMatchObject({
      wordStories: { version: 1, stories: [], evenAndOddHeaders: true }
    })
    expect(await readFile(source)).toEqual(original)
  })
  it('style domain: approved review stages the candidate; source untouched; run coverage recorded', async () => {
    const { source, original, prepared, harness, deps } = await setup()
    const pending = prepareOoxmlMutation(deps, {
      documentId: 'doc-a', physicalPath: source,
      request: { version: 1, domain: 'style',
        ops: [{ op: 'setStyleProperty', styleId: 'Heading1', section: 'rPr', tag: 'w:color', attributes: { val: '00AA00' } }] }
    })
    pending.catch(error => console.log('PIPELINE ERROR:', error?.message))
    await harness.approve()
    const result = await pending
    expect(result.status).toBe('prepared')
    expect(result.runId).toBeTruthy()
    const staged = prepared.accepted('doc-a')
    expect(staged).toBeTruthy()
    expect(staged!.physicalHash).toBe(sha256Hex(original))
    const stylesPart = readZipParts(staged!.candidateBytes).find(part => part.name === 'word/styles.xml')!.data.toString('utf8')
    expect(stylesPart).toContain('00AA00')
    // Physical source is never mutated by prepare/stage.
    expect(await readFile(source)).toEqual(original)
    // The accepted model is hash-bound to the staged candidate.
    expect(staged!.targetModelHash).toBe(result.targetModelHash)
    // Run coverage: the native review receipt is recorded like any edit run.
    const coverage = harness.coordinator.coverage(result.runId!, 'doc-a')
    expect(coverage).toMatchObject({ open: false, hasFailures: false })
    expect(coverage.byStatus.applied).toBe(1)
  })

  it('annotation domain chains on the staged candidate (comment, revision, field)', async () => {
    const { source, original, prepared, harness, deps } = await setup()
    const run = async (request: unknown) => {
      const pending = prepareOoxmlMutation(deps, { documentId: 'doc-a', physicalPath: source, request })
      await harness.approve()
      return pending
    }
    const comment = await run({ version: 1, domain: 'annotation',
      operation: { op: 'comment-text', id: 'comment-7', text: 'Updated comment body' } })
    expect(comment.status).toBe('prepared')
    const revision = await run({ version: 1, domain: 'annotation',
      operation: { op: 'revision-resolve', id: 'revision-9', action: 'accept' } })
    expect(revision.status).toBe('prepared')
    const field = await run({ version: 1, domain: 'annotation',
      operation: { op: 'field-cache', scope: { scope: 'body' }, id: 'field-1', cached: '42' } })
    expect(field.status).toBe('prepared')
    const parts = readZipParts(prepared.accepted('doc-a')!.candidateBytes)
    const commentsXml = parts.find(part => part.name === 'word/comments.xml')!.data.toString('utf8')
    const documentXml = parts.find(part => part.name === 'word/document.xml')!.data.toString('utf8')
    expect(commentsXml).toContain('Updated comment body')
    expect(documentXml).toContain('Inserted text')
    expect(documentXml).not.toMatch(/<w:ins[ >]/)
    expect(documentXml).toContain('>42<')
    // Sequences are monotonic; the physical pin is still the original source.
    expect(comment.sequence).toBeLessThan(revision.sequence!)
    expect(revision.sequence).toBeLessThan(field.sequence!)
    expect(await readFile(source)).toEqual(original)
  })

  it('citation authoring writes a real bibliography source part', async () => {
    const { source, original, prepared, harness, deps } = await setup()
    const blockIds = (harness.editor.model.content as Array<{ attrs?: { blockId?: string } }>)
      .map(node => node.attrs?.blockId).filter(Boolean) as string[]
    const pending = prepareOoxmlMutation(deps, {
      documentId: 'doc-a', physicalPath: source,
      request: { version: 1, domain: 'annotation',
        operation: { op: 'citation-author', blockId: blockIds[1],
          source: { tag: 'Smith2020', sourceType: 'Book', title: 'Citation Book', author: 'Smith', year: '2020' },
          displayText: '(Smith, 2020)' } }
    })
    await harness.approve()
    const result = await pending
    expect(result.status).toBe('prepared')
    const parts = readZipParts(prepared.accepted('doc-a')!.candidateBytes)
    expect(parts.some(part => part.data.toString('utf8').includes('Smith2020'))).toBe(true)
    expect(await readFile(source)).toEqual(original)
  })

  it('review rejection stages nothing and reports rejected', async () => {
    const { source, original, prepared, harness, deps } = await setup()
    const pending = prepareOoxmlMutation(deps, {
      documentId: 'doc-a', physicalPath: source,
      request: { version: 1, domain: 'annotation', operation: { op: 'comment-text', id: 'comment-7', text: 'Rejected body' } }
    })
    await harness.reject()
    const result = await pending
    expect(result.status).toBe('rejected')
    expect(prepared.accepted('doc-a')).toBeUndefined()
    expect(prepared.pendingFor('doc-a')).toBeUndefined()
    expect(await readFile(source)).toEqual(original)
  })

  it('a physical source change during review fails closed as stale', async () => {
    const { source, prepared, harness, deps } = await setup()
    const pending = prepareOoxmlMutation(deps, {
      documentId: 'doc-a', physicalPath: source,
      request: { version: 1, domain: 'annotation', operation: { op: 'comment-text', id: 'comment-7', text: 'Stale body' } }
    })
    // The source mutates between preparation and acknowledgement (actually
    // different bytes: an extra paragraph changes the physical hash).
    await harness.approve(async () => {
      const mutated = annotatedParts()
      const document = mutated.find(part => part.name === 'word/document.xml')!
      document.data = Buffer.from(document.data.toString('utf8').replace(
        '<w:sectPr>', '<w:p><w:r><w:t>External edit</w:t></w:r></w:p><w:sectPr>'))
      await writeFile(source, writeZipParts(mutated))
    })
    const result = await pending
    expect(result.status).toBe('stale')
    expect(prepared.accepted('doc-a')).toBeUndefined()
  })

  it('run abort settles the pending review and stages nothing', async () => {
    const { source, original, prepared, harness, deps } = await setup()
    const abort = new AbortController()
    const pending = prepareOoxmlMutation(deps, {
      documentId: 'doc-a', physicalPath: source,
      request: { version: 1, domain: 'annotation', operation: { op: 'comment-text', id: 'comment-7', text: 'Aborted body' } },
      signal: abort.signal
    })
    await harness.waitReview()
    abort.abort()
    const result = await pending
    expect(['cancelled', 'rejected']).toContain(result.status)
    expect(prepared.accepted('doc-a')).toBeUndefined()
    expect(await readFile(source)).toEqual(original)
  })

  it('fail-closed: invalid requests, unknown blocks and macro packages never prepare', async () => {
    const { source, deps } = await setup()
    await expect(prepareOoxmlMutation(deps, { documentId: 'doc-a', physicalPath: source,
      request: { version: 1, domain: 'annotation', operation: { op: 'comment-delete', id: 'bad id!' } } }))
      .rejects.toThrow(/Invalid OOXML mutation request/)
    await expect(prepareOoxmlMutation(deps, { documentId: 'doc-a', physicalPath: source,
      request: { version: 1, domain: 'annotation', operation: { op: 'citation-author', blockId: 'not-a-real-block',
        source: { tag: 'X2024', sourceType: 'Book', title: 'T', author: null, year: null }, displayText: '(X, 2024)' } } }))
      .rejects.toThrow(/trusted block list/)
    // Cross-document: no live canonical snapshot for doc-b.
    await expect(prepareOoxmlMutation(deps, { documentId: 'doc-b', physicalPath: source,
      request: { version: 1, domain: 'annotation', operation: { op: 'comment-text', id: 'comment-7', text: 'x' } } }))
      .rejects.toThrow(/Canonical editor unavailable/)
    // Macro-bearing package refuses before any review.
    const macroParts = [...annotatedParts(),
      { name: 'word/vbaProject.bin', data: Buffer.from('vba') }]
    macroParts[0] = { name: '[Content_Types].xml', data: Buffer.from(contentTypes(
      stylesOverride + commentsOverride + footnotesOverride +
      '<Override PartName="/word/vbaProject.bin" ContentType="application/vnd.ms-office.vbaProject"/>')) }
    const macro = await setup(writeZipParts(macroParts))
    await expect(prepareOoxmlMutation(macro.deps, {
      documentId: 'doc-a', physicalPath: macro.source,
      request: { version: 1, domain: 'annotation', operation: { op: 'comment-text', id: 'comment-7', text: 'x' } } }))
      .rejects.toThrow(/Macro-bearing/)
  })

  it('rejects an exact canonical no-op without staging a candidate', async () => {
    const { source, original, prepared, harness, deps } = await setup()
    // Schema normalization is completed before hashing; it cannot manufacture
    // a change that would require a meaningless review.
    const pending = prepareOoxmlMutation(deps, {
      documentId: 'doc-a', physicalPath: source,
      request: { version: 1, domain: 'annotation', operation: { op: 'comment-text', id: 'comment-7', text: 'Original comment' } }
    })
    const result = await pending
    expect(result.status).toBe('rejected')
    expect(prepared.accepted('doc-a')).toBeUndefined()
    expect(await readFile(source)).toEqual(original)
  })
})
