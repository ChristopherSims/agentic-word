import { createHash } from 'crypto'
import { mkdtemp, readFile, writeFile } from 'fs/promises'
import { writeFileSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import { describe, expect, it } from 'vitest'
import { DocumentStore } from '../../src/main/document-store'
import { StructuredEditorCoordinator } from '../../src/main/structured-editor-coordinator'
import { canonicalModelHTML } from '../../src/main/canonical-model'
import { PreparedMutationStore } from '../../src/main/ooxml/prepared-mutation-store'
import { cancelOoxmlMutation, prepareOoxmlMutation } from '../../src/main/ooxml/prepared-mutation-pipeline'
import { readZipParts, writeZipParts, type OoxmlZipPart } from '../../src/main/ooxml-zip'
import { hashDocumentContent } from '../../src/shared/document-hash'
import { isOoxmlMutationDomainRequest } from '../../src/shared/ooxml-mutation'

const W = 'http://schemas.openxmlformats.org/wordprocessingml/2006/main'
const OFFICE = 'http://schemas.openxmlformats.org/officeDocument/2006/relationships'
const RELS = 'http://schemas.openxmlformats.org/package/2006/relationships'
const TYPES = 'http://schemas.openxmlformats.org/package/2006/content-types'
const sha256 = (bytes: Buffer | string) => createHash('sha256').update(bytes).digest('hex')

// Body: comment-anchored paragraphs, a plain paragraph, tracked changes,
// fields — plus a body-level sectPr (section catalog) and a styles part so
// every prepared-mutation domain has real package authority.
const DOCUMENT =
  `<w:document xmlns:w="${W}"><w:body>` +
  `<w:p><w:commentRangeStart w:id="0"/><w:r><w:t>al</w:t></w:r>` +
  `<w:commentRangeStart w:id="1"/><w:r><w:t>ph</w:t></w:r><w:commentRangeEnd w:id="0"/>` +
  `<w:r><w:t>a</w:t></w:r><w:commentRangeEnd w:id="1"/>` +
  `<w:r><w:commentReference w:id="0"/></w:r><w:r><w:commentReference w:id="1"/></w:r></w:p>` +
  `<w:p><w:r><w:t>plain text</w:t></w:r></w:p>` +
  `<w:p><w:ins w:id="7" w:author="Ada" w:date="2026-10-08T10:00:00Z"><w:r><w:t>new</w:t></w:r></w:ins></w:p>` +
  `<w:p><w:fldSimple w:instr=" PAGE "><w:r><w:t>2</w:t></w:r></w:fldSimple></w:p>` +
  `<w:sectPr><w:pgSz w:w="12240" w:h="15840"/>` +
  `<w:pgMar w:top="1440" w:right="1440" w:bottom="1440" w:left="1440" w:header="720" w:footer="720" w:gutter="0"/>` +
  `</w:sectPr></w:body></w:document>`
const COMMENTS =
  `<w:comments xmlns:w="${W}">` +
  `<w:comment w:id="0" w:author="Ada" w:date="2026-10-08T09:00:00Z"><w:p><w:r><w:t>First</w:t></w:r></w:p></w:comment>` +
  `<w:comment w:id="1" w:author="Ben"><w:p><w:r><w:t>Second</w:t></w:r></w:p></w:comment>` +
  `</w:comments>`
const HEADER = `<w:hdr xmlns:w="${W}"><w:p><w:r><w:t>Running</w:t></w:r></w:p></w:hdr>`
const STYLES =
  `<w:styles xmlns:w="${W}">` +
  `<w:docDefaults><w:rPrDefault><w:rPr><w:rFonts w:ascii="Calibri"/><w:sz w:val="22"/></w:rPr></w:rPrDefault><w:pPrDefault/></w:docDefaults>` +
  `<w:style w:type="paragraph" w:default="1" w:styleId="Normal"><w:name w:val="Normal"/></w:style>` +
  `<w:style w:type="paragraph" w:styleId="Emphasis"><w:name w:val="Emphasis"/><w:basedOn w:val="Normal"/><w:rPr><w:i/></w:rPr></w:style>` +
  `</w:styles>`

function fixtureParts(): OoxmlZipPart[] {
  return [
    { name: 'word/document.xml', data: Buffer.from(DOCUMENT) },
    { name: 'word/comments.xml', data: Buffer.from(COMMENTS) },
    { name: 'word/header1.xml', data: Buffer.from(HEADER) },
    { name: 'word/styles.xml', data: Buffer.from(STYLES) },
    { name: '_rels/.rels', data: Buffer.from(
      `<Relationships xmlns="${RELS}">` +
      `<Relationship Id="doc" Type="${OFFICE}/officeDocument" Target="word/document.xml"/>` +
      `</Relationships>`) },
    { name: 'word/_rels/document.xml.rels', data: Buffer.from(
      `<Relationships xmlns="${RELS}">` +
      `<Relationship Id="c1" Type="${OFFICE}/comments" Target="comments.xml"/>` +
      `<Relationship Id="h1" Type="${OFFICE}/header" Target="header1.xml"/>` +
      `<Relationship Id="s1" Type="${OFFICE}/styles" Target="styles.xml"/>` +
      `</Relationships>`) },
    { name: '[Content_Types].xml', data: Buffer.from(
      `<Types xmlns="${TYPES}">` +
      `<Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>` +
      `<Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/>` +
      `<Override PartName="/word/comments.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.comments+xml"/>` +
      `<Override PartName="/word/header1.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.header+xml"/>` +
      `<Override PartName="/word/styles.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.styles+xml"/>` +
      `</Types>`) }
  ]
}

const IDENTITY_TYPES = new Set([
  'paragraph', 'heading', 'blockquote', 'codeBlock', 'horizontalRule', 'image',
  'table', 'tableRow', 'tableCell', 'tableHeader', 'footnoteContent', 'pageBreak',
  'sectionBreak', 'bibliography', 'citationSource', 'assetManifest', 'assetEntry', 'wordPreservedBlock'
])
let idCounter = 0
const assignIds = (node: any): void => {
  if (node && IDENTITY_TYPES.has(node.type) && !node.attrs?.blockId) {
    node.attrs = { ...(node.attrs ?? {}), blockId: `blk-${++idCounter}` }
  }
  node?.content?.forEach(assignIds)
}
const withBlockIds = (model: Record<string, unknown>): Record<string, unknown> => {
  const clone = structuredClone(model) as any
  assignIds(clone)
  return clone
}

type ReviewDecision = 'apply' | 'reject' | 'tamper'
/** Editor double: review adopts the reviewed model verbatim unless told otherwise. */
function makeEditor(startModel: Record<string, unknown>, decision: ReviewDecision = 'apply') {
  const state = { current: { model: startModel, content: canonicalModelHTML(startModel) } }
  let coordinator!: StructuredEditorCoordinator
  coordinator = new StructuredEditorCoordinator(
    async () => state.current,
    operation => {
      let next = operation.model as Record<string, unknown>
      if (decision === 'tamper') {
        // Schema-valid but different from the reviewed target (receipt forgery).
        next = structuredClone(next) as any
        const first = (next.content as any[])[0]
        if (first?.type === 'wordPreservedBlock') first.attrs = { ...first.attrs, label: 'forged content' }
        else if (first) first.content = [{ type: 'text', text: 'forged content' }]
      }
      if (decision === 'reject') {
        coordinator.resolve(String(operation.requestId), { status: 'rejected', error: 'user declined' })
        return
      }
      state.current = { model: next, content: canonicalModelHTML(next) }
      coordinator.resolve(String(operation.requestId), {
        status: 'applied', snapshotHash: hashDocumentContent(state.current.content) })
    },
    () => {})
  return { state, coordinator }
}

async function fixture(decision: ReviewDecision = 'apply', withDirectory = true) {
  const root = await mkdtemp(join(tmpdir(), 'lexicon-prepared-mutation-'))
  const source = join(root, 'original.docx')
  const bytes = writeZipParts(fixtureParts())
  await writeFile(source, bytes)
  const prepared = new PreparedMutationStore(withDirectory ? join(root, 'prepared') : undefined)
  const store = new DocumentStore({ bindingDirectory: join(root, 'bindings'), preparedMutations: prepared })
  const opened = await store.openFile(source)
  const baseline = withBlockIds(opened.model!)
  const editor = makeEditor(baseline, decision)
  return { root, source, bytes, prepared, store, baseline, editor }
}

const deps = (f: Awaited<ReturnType<typeof fixture>>) => ({
  prepared: f.prepared, coordinator: f.editor.coordinator,
  readSnapshot: async () => f.editor.state.current,
  capturedBaseline: (path: string) => f.store.capturedWordBaseline(path)
})

/** Simulate ordinary unpublished typing in the first editable paragraph. */
const typeInFirstParagraph = (model: Record<string, unknown>, text: string): void => {
  const paragraph = (model.content as any[]).find(node => node.type === 'paragraph')
  paragraph.content = [{ type: 'text', text }]
}

const ANNOTATION_REQUEST = {
  version: 1 as const, domain: 'annotation' as const,
  operation: { op: 'comment-create' as const, id: 'comment-new',
    anchor: { blockId: 'unused', start: 0, end: 1 }, author: 'Ada', initials: null, date: null, text: 'Reviewed note' }
}
const STYLE_REQUEST = {
  version: 1 as const, domain: 'style' as const,
  ops: [{ op: 'setStyleProperty' as const, styleId: 'Emphasis', section: 'rPr' as const,
    tag: 'w:color', attributes: { val: 'FF0000' } }]
}
const SECTION_REQUEST = {
  version: 1 as const, domain: 'section' as const,
  intents: { newStories: [{ draftId: 'draft-footer',
    story: { kind: 'footer' as const, variant: 'default' as const,
      model: { type: 'doc', content: [{ type: 'paragraph', content: [{ type: 'text', text: 'Prepared footer' }] }] } },
    placements: [{ section: 0, kind: 'footer' as const, variant: 'default' as const }] }] }
}

describe('prepared mutation request contracts', () => {
  it('validates typed domain requests fail-closed', () => {
    expect(isOoxmlMutationDomainRequest(ANNOTATION_REQUEST)).toBe(true)
    expect(isOoxmlMutationDomainRequest(STYLE_REQUEST)).toBe(true)
    expect(isOoxmlMutationDomainRequest(SECTION_REQUEST)).toBe(true)
    expect(isOoxmlMutationDomainRequest({ version: 1, domain: 'annotation' })).toBe(false)
    expect(isOoxmlMutationDomainRequest({ version: 2, domain: 'style', ops: [] })).toBe(false)
    expect(isOoxmlMutationDomainRequest({ version: 1, domain: 'style', ops: [] })).toBe(false)
    expect(isOoxmlMutationDomainRequest({ version: 1, domain: 'section',
      intents: { newStories: [{ draftId: 'd', story: { kind: 'header', variant: 'default', partName: 'word/evil.xml', model: {} },
        placements: [{ section: 0, kind: 'header', variant: 'default' }] }] } })).toBe(false)
    expect(isOoxmlMutationDomainRequest({ version: 1, domain: 'unknown', operation: {} })).toBe(false)
  })
})

describe('structured coordinator prepared canonical target', () => {
  const model = { type: 'doc', content: [{ type: 'paragraph', attrs: { blockId: 'p1' }, content: [{ type: 'text', text: 'Before' }] }] }
  const target = { type: 'doc', content: [{ type: 'paragraph', attrs: { blockId: 'p1' }, content: [{ type: 'text', text: 'After' }] }] }
  const pins = () => ({
    modelHash: hashDocumentContent(JSON.stringify(target)),
    baseModelHash: hashDocumentContent(JSON.stringify(model))
  })
  it('applies a verbatim target only through a matching review receipt', async () => {
    const editor = makeEditor(model)
    const result = await editor.coordinator.applyPreparedCanonical('doc-1', { model: target, ...pins() })
    expect(result.status).toBe('applied')
    expect(result.modelHash).toBe(pins().modelHash)
    expect(editor.state.current.model).toEqual(target)
    expect(editor.coordinator.coverage(result.runId!, 'doc-1').byTool.ooxml_prepared_mutation).toBe(1)
  })
  it('refuses stale baselines, rejected reviews, forged targets and tampered receipts', async () => {
    const editor = makeEditor(model)
    await expect(editor.coordinator.applyPreparedCanonical('doc-1',
      { model: target, modelHash: '0'.repeat(64), baseModelHash: pins().baseModelHash })).rejects.toThrow(/hash mismatch/)
    const stale = await editor.coordinator.applyPreparedCanonical('doc-1',
      { model: target, modelHash: pins().modelHash, baseModelHash: '1'.repeat(64) })
    expect(stale.status).toBe('stale')
    const rejected = await makeEditor(model, 'reject').coordinator.applyPreparedCanonical('doc-1', { model: target, ...pins() })
    expect(rejected.status).toBe('rejected')
    const tampered = await makeEditor(model, 'tamper').coordinator.applyPreparedCanonical('doc-1', { model: target, ...pins() })
    expect(tampered.status).toBe('failed')
    expect(tampered.error).toMatch(/receipt/i)
    const noChange = await makeEditor(model).coordinator.applyPreparedCanonical('doc-1',
      { model, modelHash: pins().baseModelHash, baseModelHash: pins().baseModelHash })
    expect(noChange.status).toBe('rejected')
  })
})

describe('prepared mutation store authority', () => {
  it('issues main-owned nonce/sequence, enforces per-doc and global budgets', async () => {
    const prepared = new PreparedMutationStore()
    const first = prepared.begin('doc-1', 'style')
    expect(first.sequence).toBe(1)
    expect(() => prepared.begin('doc-1', 'style')).toThrow(/already being prepared/)
    for (let i = 0; i < 15; i++) prepared.begin(`doc-b${i}`, 'style')
    expect(() => prepared.begin('doc-overflow', 'style')).toThrow(/capacity/)
    prepared.abortPending('doc-1')
    expect(() => prepared.begin('doc-1', 'style').sequence).not.toThrow
  })
  it('accepts only a matching pending slot and refuses replays', async () => {
    const root = await mkdtemp(join(tmpdir(), 'lexicon-prepared-store-'))
    const prepared = new PreparedMutationStore(join(root, 'prepared'))
    const candidateBytes = writeZipParts(fixtureParts())
    const targetModel = { type: 'doc', content: [] }
    const entry = {
      domain: 'style' as const, sourcePath: join(root, 'original.docx'), physicalHash: 'a'.repeat(64),
      candidateBytes, candidateHash: sha256(candidateBytes),
      targetModel, targetModelHash: sha256(JSON.stringify(targetModel))
    }
    await expect(prepared.accept('doc-1', entry, 'forged-nonce', 1)).rejects.toThrow(/pending preparation/)
    const slot = prepared.begin('doc-1', 'style')
    await expect(prepared.accept('doc-1', entry, slot.nonce, slot.sequence + 1)).rejects.toThrow(/pending preparation/)
    const accepted = await prepared.accept('doc-1', entry, slot.nonce, slot.sequence)
    expect(prepared.accepted('doc-1')).toEqual(accepted)
    expect(prepared.lastAcceptedSequence('doc-1')).toBe(slot.sequence)
    const slot2 = prepared.begin('doc-1', 'style')
    await expect(prepared.accept('doc-1', entry, slot2.nonce, slot.sequence)).rejects.toThrow(/pending preparation/)
    prepared.abortPending('doc-1')
    // Tampered candidate bytes are refused before registration.
    const slot3 = prepared.begin('doc-2', 'style')
    const forged = { ...entry, candidateBytes: Buffer.from(candidateBytes) }
    forged.candidateBytes[10] = forged.candidateBytes[10] ^ 0xff
    await expect(prepared.accept('doc-2', forged, slot3.nonce, slot3.sequence)).rejects.toThrow(/do not match their hash/)
  })
  it('recovers persisted provenance only when every hash and the physical pin verify', async () => {
    const root = await mkdtemp(join(tmpdir(), 'lexicon-prepared-recover-'))
    const source = join(root, 'original.docx')
    const sourceBytes = writeZipParts(fixtureParts())
    await writeFile(source, sourceBytes)
    const directory = join(root, 'prepared')
    const prepared = new PreparedMutationStore(directory)
    const candidateBytes = writeZipParts([...fixtureParts(), { name: 'word/extra.xml', data: Buffer.from('<x/>') }])
    const targetModel = { type: 'doc', content: [{ type: 'paragraph', attrs: { blockId: 'p1' } }] }
    const slot = prepared.begin('doc-1', 'annotation')
    await prepared.accept('doc-1', {
      domain: 'annotation', sourcePath: source, physicalHash: sha256(sourceBytes),
      candidateBytes, candidateHash: sha256(candidateBytes),
      targetModel, targetModelHash: sha256(JSON.stringify(targetModel))
    }, slot.nonce, slot.sequence)
    const restored = new PreparedMutationStore(directory)
    const recovered = await restored.recover(async (path, hash) =>
      path === source && sha256(await readFile(path)) === hash)
    expect(recovered).toEqual(['doc-1'])
    expect(restored.accepted('doc-1')!.candidateHash).toBe(sha256(candidateBytes))
    expect(restored.accepted('doc-1')!.targetModel).toEqual(targetModel)
    expect(restored.lastAcceptedSequence('doc-1')).toBe(slot.sequence)
    // A changed physical source invalidates staged provenance on recovery.
    await writeFile(source, writeZipParts(fixtureParts().slice(1)))
    const stale = new PreparedMutationStore(directory)
    const kept = await stale.recover(async (path, hash) => sha256(await readFile(path)) === hash)
    expect(kept).toEqual([])
    expect(stale.accepted('doc-1')).toBeUndefined()
  })
})

describe('prepared mutation pipeline end to end', () => {
  it('prepares, reviews, stages and saves an annotation change without touching the source', async () => {
    const f = await fixture()
    // Anchor on the already-preserved comment block so the plain paragraph
    // (content[1]) stays an editable paragraph for the subsequent-edit save.
    const anchorBlock = (f.baseline.content as any[])[0]
    const request = { ...ANNOTATION_REQUEST,
      operation: { ...ANNOTATION_REQUEST.operation,
        anchor: { blockId: String(anchorBlock.attrs.blockId), start: 0, end: 2 } } }
    const result = await prepareOoxmlMutation(deps(f), { documentId: 'doc-1', physicalPath: f.source, request })
    expect(result.status).toBe('prepared')
    expect(result.sequence).toBe(1)
    const staged = f.prepared.accepted('doc-1')!
    expect(staged.targetModelHash).toBe(result.targetModelHash)
    expect(staged.candidateHash).toBe(result.candidatePackageHash)
    expect(staged.physicalHash).toBe(sha256(f.bytes))
    expect(f.editor.state.current.model).toEqual(staged.targetModel)
    // Save to a NEW filename publishes the exact candidate; source untouched.
    const target = join(f.root, 'copy.docx')
    const receipt = await f.store.saveFile(target, '<p></p>', {
      documentId: 'doc-1', sourceFilePath: f.source, model: f.editor.state.current.model })
    expect(receipt?.packageHash).toBe(staged.candidateHash)
    expect(await readFile(f.source)).toEqual(f.bytes)
    expect(await readFile(target)).toEqual(staged.candidateBytes)
    expect(f.prepared.accepted('doc-1')).toBeUndefined() // candidate consumed by the save
    const reopened = await f.store.openFile(target)
    expect(reopened.model).toEqual(f.editor.state.current.model)
    // Subsequent edits export through the saved candidate as the new source.
    const edited = structuredClone(f.editor.state.current.model) as any
    edited.content[1].content = [{ type: 'text', text: 'edited text' }]
    const third = join(f.root, 'third.docx')
    await f.store.saveFile(third, '<p></p>', { documentId: 'doc-1', sourceFilePath: target, model: edited })
    const thirdModel = (await f.store.openFile(third)).model as any
    expect(thirdModel.content[1].content[0].text).toBe('edited text')
    expect(await readFile(f.source)).toEqual(f.bytes)
  })
  it('chains a second mutation on the unsaved candidate while pinning the physical source', async () => {
    const f = await fixture()
    const anchorBlock = (f.baseline.content as any[])[0]
    const first = await prepareOoxmlMutation(deps(f), { documentId: 'doc-1', physicalPath: f.source,
      request: { ...ANNOTATION_REQUEST, operation: { ...ANNOTATION_REQUEST.operation,
        anchor: { blockId: String(anchorBlock.attrs.blockId), start: 0, end: 2 } } } })
    expect(first.status).toBe('prepared')
    const firstCandidate = f.prepared.accepted('doc-1')!.candidateHash
    const second = await prepareOoxmlMutation(deps(f), { documentId: 'doc-1', physicalPath: f.source,
      request: { version: 1, domain: 'annotation',
        operation: { op: 'comment-text', id: 'comment-new', text: 'Revised note' } } })
    expect(second.status).toBe('prepared')
    expect(second.sequence).toBe(2)
    const staged = f.prepared.accepted('doc-1')!
    expect(staged.candidateHash).not.toBe(firstCandidate)
    expect(staged.physicalHash).toBe(sha256(f.bytes)) // still pinned to the original
    const target = join(f.root, 'chained.docx')
    await f.store.saveFile(target, '<p></p>', {
      documentId: 'doc-1', sourceFilePath: f.source, model: f.editor.state.current.model })
    expect(sha256(await readFile(target))).toBe(staged.candidateHash)
    const reopened = await f.store.openFile(target)
    const comments = (reopened.model!.attrs as any).wordAnnotations.comments
    expect(comments.find((c: any) => c.id === 'comment-new').text).toBe('Revised note')
  })
  it('prepares a style catalog mutation with full immutable target and refreshed derived display', async () => {
    const f = await fixture()
    const beforeSummary = (f.baseline.attrs as any).wordStyles
    expect(beforeSummary?.styles?.some((s: any) => s.styleId === 'Emphasis')).toBe(true)
    const result = await prepareOoxmlMutation(deps(f), { documentId: 'doc-1', physicalPath: f.source, request: STYLE_REQUEST })
    expect(result.status).toBe('prepared')
    const staged = f.prepared.accepted('doc-1')!
    const afterSummary = (staged.targetModel.attrs as any).wordStyles
    expect(afterSummary.checksum).not.toBe(beforeSummary.checksum)
    // Stable identities: physical block ids carried through unchanged.
    expect((staged.targetModel.content as any[]).map(node => node.attrs.blockId))
      .toEqual((f.baseline.content as any[]).map(node => node.attrs.blockId))
    const parts = readZipParts(staged.candidateBytes)
    expect(parts.find(part => part.name === 'word/styles.xml')!.data.toString()).toContain('w:val="FF0000"')
    const target = join(f.root, 'styled.docx')
    await f.store.saveFile(target, '<p></p>', {
      documentId: 'doc-1', sourceFilePath: f.source, model: f.editor.state.current.model })
    expect(sha256(await readFile(target))).toBe(staged.candidateHash)
    // The saved baseline accepts the new summary; a later plain edit saves fine.
    const edited = structuredClone(f.editor.state.current.model) as any
    edited.content[1].content = [{ type: 'text', text: 'post style edit' }]
    const fourth = join(f.root, 'styled-again.docx')
    await f.store.saveFile(fourth, '<p></p>', { documentId: 'doc-1', sourceFilePath: target, model: edited })
    expect(((await f.store.openFile(fourth)).model!.attrs as any).wordStyles.checksum).toBe(afterSummary.checksum)
  })
  it('prepares a structural section story publication with new story parts', async () => {
    const f = await fixture()
    expect((f.baseline.attrs as any).wordSections?.sections?.length).toBe(1)
    const result = await prepareOoxmlMutation(deps(f), { documentId: 'doc-1', physicalPath: f.source, request: SECTION_REQUEST })
    expect(result.status).toBe('prepared')
    const staged = f.prepared.accepted('doc-1')!
    const stories = (staged.targetModel.attrs as any).wordStories.stories
    expect(stories.some((s: any) => s.kind === 'footer' && s.variant === 'default')).toBe(true)
    const parts = readZipParts(staged.candidateBytes)
    const footer = stories.find((s: any) => s.kind === 'footer')
    expect(parts.find(part => part.name === footer.partName)?.data.toString()).toContain('Prepared footer')
    const target = join(f.root, 'sectioned.docx')
    await f.store.saveFile(target, '<p></p>', {
      documentId: 'doc-1', sourceFilePath: f.source, model: f.editor.state.current.model })
    expect(sha256(await readFile(target))).toBe(staged.candidateHash)
    const reopened = await f.store.openFile(target)
    expect((reopened.model!.attrs as any).wordStories.stories.some((s: any) => s.kind === 'footer')).toBe(true)
  })
  it('stages nothing when review rejects, the editor tampers, or the baseline is stale', async () => {
    const rejected = await fixture('reject')
    const anchor = String(((rejected.baseline.content as any[])[1]).attrs.blockId)
    const outcome = await prepareOoxmlMutation(deps(rejected), { documentId: 'doc-1', physicalPath: rejected.source,
      request: { ...ANNOTATION_REQUEST, operation: { ...ANNOTATION_REQUEST.operation, anchor: { blockId: anchor, start: 0, end: 2 } } } })
    expect(outcome.status).toBe('rejected')
    expect(rejected.prepared.accepted('doc-1')).toBeUndefined()
    expect(rejected.prepared.pendingFor('doc-1')).toBeUndefined()
    const tampered = await fixture('tamper')
    const forged = await prepareOoxmlMutation(deps(tampered), { documentId: 'doc-1', physicalPath: tampered.source,
      request: { ...ANNOTATION_REQUEST, operation: { ...ANNOTATION_REQUEST.operation,
        anchor: { blockId: String(((tampered.baseline.content as any[])[1]).attrs.blockId), start: 0, end: 2 } } } })
    expect(forged.status).toBe('failed')
    expect(tampered.prepared.accepted('doc-1')).toBeUndefined()
    // Stale pin: the physical source changes while the review is in flight.
    const moving = await fixture()
    let coordinator!: StructuredEditorCoordinator
    const state = { current: { model: moving.baseline, content: canonicalModelHTML(moving.baseline) } }
    coordinator = new StructuredEditorCoordinator(async () => state.current, operation => {
      const next = operation.model as Record<string, unknown>
      state.current = { model: next, content: canonicalModelHTML(next) }
      // Concurrent external modification of the selected physical source.
      writeFileSync(moving.source, writeZipParts(fixtureParts().slice(1)))
      coordinator.resolve(String(operation.requestId), {
        status: 'applied', snapshotHash: hashDocumentContent(state.current.content) })
    }, () => {})
    const stale = await prepareOoxmlMutation({
      prepared: moving.prepared, coordinator, readSnapshot: async () => state.current,
      capturedBaseline: (path: string) => moving.store.capturedWordBaseline(path)
    }, { documentId: 'doc-1', physicalPath: moving.source,
      request: { ...ANNOTATION_REQUEST, operation: { ...ANNOTATION_REQUEST.operation,
        anchor: { blockId: String(((moving.baseline.content as any[])[0]).attrs.blockId), start: 0, end: 2 } } } })
    expect(stale.status).toBe('stale')
    expect(stale.error).toMatch(/physical/i)
    expect(moving.prepared.accepted('doc-1')).toBeUndefined()
    expect(moving.prepared.pendingFor('doc-1')).toBeUndefined()
  })
  it('refuses tampered staged provenance at save time instead of exporting', async () => {
    const f = await fixture()
    const result = await prepareOoxmlMutation(deps(f), { documentId: 'doc-1', physicalPath: f.source,
      request: { ...ANNOTATION_REQUEST, operation: { ...ANNOTATION_REQUEST.operation,
        anchor: { blockId: String(((f.baseline.content as any[])[1]).attrs.blockId), start: 0, end: 5 } } } })
    expect(result.status).toBe('prepared')
    const staged = f.prepared.accepted('doc-1')!
    staged.candidateBytes[20] = staged.candidateBytes[20] ^ 0xff // forged candidate bytes
    await expect(f.store.saveFile(join(f.root, 'forged.docx'), '<p></p>', {
      documentId: 'doc-1', sourceFilePath: f.source, model: f.editor.state.current.model }))
      .rejects.toThrow(/provenance is corrupt/)
    expect(f.prepared.accepted('doc-1')).toBeUndefined()
  })
})

describe('logical source materialization for unpublished ordinary edits', () => {
  const typeAndSync = (f: Awaited<ReturnType<typeof fixture>>, text: string) => {
    typeInFirstParagraph(f.editor.state.current.model, text)
    f.editor.state.current = { model: f.editor.state.current.model, content: canonicalModelHTML(f.editor.state.current.model) }
  }
  const paragraphId = (model: Record<string, unknown>) =>
    String((model.content as any[]).find(node => node.type === 'paragraph').attrs.blockId)

  it('prepares an annotation op over unpublished typed text and saves the combined result', async () => {
    const f = await fixture()
    const typedId = paragraphId(f.baseline)
    typeAndSync(f, 'typed before the native op')
    const result = await prepareOoxmlMutation(deps(f), { documentId: 'doc-1', physicalPath: f.source,
      request: { ...ANNOTATION_REQUEST, operation: { ...ANNOTATION_REQUEST.operation,
        anchor: { blockId: String(((f.baseline.content as any[])[0]).attrs.blockId), start: 0, end: 2 } } } })
    expect(result.status).toBe('prepared')
    const staged = f.prepared.accepted('doc-1')!
    // Ordinary edit survived with its exact identity through the combined target.
    const targetParagraph = (staged.targetModel.content as any[]).find(node => node.type === 'paragraph')
    expect(targetParagraph.attrs.blockId).toBe(typedId)
    expect(targetParagraph.content[0].text).toBe('typed before the native op')
    expect(staged.preModelHash).toBe(sha256(JSON.stringify(f.baseline)))
    const target = join(f.root, 'combined.docx')
    await f.store.saveFile(target, '<p></p>', {
      documentId: 'doc-1', sourceFilePath: f.source, model: f.editor.state.current.model })
    expect(await readFile(f.source)).toEqual(f.bytes) // physical original untouched
    const reopened = await f.store.openFile(target)
    const comments = (reopened.model!.attrs as any).wordAnnotations.comments
    expect(comments.some((c: any) => c.id === 'comment-new')).toBe(true)
    expect((reopened.model!.content as any[]).find(n => n.type === 'paragraph').content[0].text)
      .toBe('typed before the native op')
  })
  it('chains: native accept, ordinary typing, second native op, one save', async () => {
    const f = await fixture()
    const first = await prepareOoxmlMutation(deps(f), { documentId: 'doc-1', physicalPath: f.source,
      request: { ...ANNOTATION_REQUEST, operation: { ...ANNOTATION_REQUEST.operation,
        anchor: { blockId: String(((f.baseline.content as any[])[0]).attrs.blockId), start: 0, end: 2 } } } })
    expect(first.status).toBe('prepared')
    typeAndSync(f, 'typed between native ops')
    const second = await prepareOoxmlMutation(deps(f), { documentId: 'doc-1', physicalPath: f.source,
      request: { version: 1, domain: 'annotation',
        operation: { op: 'comment-text', id: 'comment-new', text: 'Chained revision' } } })
    expect(second.status).toBe('prepared')
    const staged = f.prepared.accepted('doc-1')!
    expect((staged.targetModel.content as any[]).find(n => n.type === 'paragraph').content[0].text)
      .toBe('typed between native ops')
    const target = join(f.root, 'chained-typing.docx')
    await f.store.saveFile(target, '<p></p>', {
      documentId: 'doc-1', sourceFilePath: f.source, model: f.editor.state.current.model })
    expect(sha256(await readFile(target))).toBe(staged.candidateHash)
    expect(await readFile(f.source)).toEqual(f.bytes)
    const comments = ((await f.store.openFile(target)).model!.attrs as any).wordAnnotations.comments
    expect(comments.find((c: any) => c.id === 'comment-new').text).toBe('Chained revision')
  })
  it('prepares a style mutation over unpublished typed text', async () => {
    const f = await fixture()
    const typedId = paragraphId(f.baseline)
    typeAndSync(f, 'styled typing')
    const result = await prepareOoxmlMutation(deps(f), { documentId: 'doc-1', physicalPath: f.source, request: STYLE_REQUEST })
    expect(result.status).toBe('prepared')
    const staged = f.prepared.accepted('doc-1')!
    const paragraph = (staged.targetModel.content as any[]).find(node => node.type === 'paragraph')
    expect(paragraph.attrs.blockId).toBe(typedId)
    expect(paragraph.content[0].text).toBe('styled typing')
    const target = join(f.root, 'styled-typing.docx')
    await f.store.saveFile(target, '<p></p>', {
      documentId: 'doc-1', sourceFilePath: f.source, model: f.editor.state.current.model })
    expect(sha256(await readFile(target))).toBe(staged.candidateHash)
  })
  it('prepares a section story over an ordinary inserted paragraph, preserving body order and ids', async () => {
    const f = await fixture()
    const beforeIds = (f.baseline.content as any[]).map(node => String(node.attrs.blockId))
    const insertedId = 'inserted-paragraph-1'
    ;(f.baseline.content as any[]).splice(1, 0, { type: 'paragraph', attrs: { blockId: insertedId },
      content: [{ type: 'text', text: 'inserted before sections' }] })
    f.editor.state.current = { model: f.baseline, content: canonicalModelHTML(f.baseline) }
    const result = await prepareOoxmlMutation(deps(f), { documentId: 'doc-1', physicalPath: f.source, request: SECTION_REQUEST })
    expect(result.status).toBe('prepared')
    const staged = f.prepared.accepted('doc-1')!
    const afterIds = (staged.targetModel.content as any[]).map(node => String(node.attrs.blockId))
    expect(afterIds).toEqual([...beforeIds.slice(0, 1), insertedId, ...beforeIds.slice(1)])
    expect((staged.targetModel.content as any[])[1].content[0].text).toBe('inserted before sections')
    const stories = (staged.targetModel.attrs as any).wordStories.stories
    expect(stories.some((s: any) => s.kind === 'footer')).toBe(true)
  })
  it('fails closed when out-of-band catalog metadata diverges from the captured source', async () => {
    const f = await fixture()
    // Simulate an unauthorized direct catalog change (never produced by typing).
    ;(f.baseline.attrs as any).wordAnnotations = { version: 1, comments: [], revisions: [] }
    f.editor.state.current = { model: f.baseline, content: canonicalModelHTML(f.baseline) }
    await expect(prepareOoxmlMutation(deps(f), { documentId: 'doc-1', physicalPath: f.source,
      request: { ...ANNOTATION_REQUEST, operation: { ...ANNOTATION_REQUEST.operation,
        anchor: { blockId: String(((f.baseline.content as any[])[0]).attrs.blockId), start: 0, end: 2 } } } }))
      .rejects.toThrow(/Word/)
    expect(f.prepared.accepted('doc-1')).toBeUndefined()
  })
  it('rejection of a combined target leaves the typed baseline and source untouched', async () => {
    const f = await fixture('reject')
    typeAndSync(f, 'typed but review rejects')
    const result = await prepareOoxmlMutation(deps(f), { documentId: 'doc-1', physicalPath: f.source,
      request: { ...ANNOTATION_REQUEST, operation: { ...ANNOTATION_REQUEST.operation,
        anchor: { blockId: String(((f.baseline.content as any[])[0]).attrs.blockId), start: 0, end: 2 } } } })
    expect(result.status).toBe('rejected')
    expect(f.prepared.accepted('doc-1')).toBeUndefined()
    expect(f.prepared.pendingFor('doc-1')).toBeUndefined()
    expect((f.editor.state.current.model.content as any[]).find(n => n.type === 'paragraph').content[0].text)
      .toBe('typed but review rejects')
    expect(await readFile(f.source)).toEqual(f.bytes)
  })
})

describe('cancel semantics and crash audit', () => {
  it('cancel after accept keeps the staged candidate and ordinary saves keep working', async () => {
    const f = await fixture()
    const result = await prepareOoxmlMutation(deps(f), { documentId: 'doc-1', physicalPath: f.source,
      request: { ...ANNOTATION_REQUEST, operation: { ...ANNOTATION_REQUEST.operation,
        anchor: { blockId: String(((f.baseline.content as any[])[0]).attrs.blockId), start: 0, end: 2 } } } })
    expect(result.status).toBe('prepared')
    const cancelled = await cancelOoxmlMutation({ prepared: f.prepared, readSnapshot: async () => f.editor.state.current }, 'doc-1')
    expect(cancelled.stage).toBe('accepted-kept')
    expect(f.prepared.accepted('doc-1')).toBeDefined()
    // Ordinary edit afterwards, then save to a new filename through the stage.
    typeInFirstParagraph(f.editor.state.current.model, 'typed after cancel')
    f.editor.state.current = { model: f.editor.state.current.model, content: canonicalModelHTML(f.editor.state.current.model) }
    const target = join(f.root, 'after-cancel.docx')
    await f.store.saveFile(target, '<p></p>', {
      documentId: 'doc-1', sourceFilePath: f.source, model: f.editor.state.current.model })
    const reopened = await f.store.openFile(target)
    expect((reopened.model!.content as any[]).find(n => n.type === 'paragraph').content[0].text).toBe('typed after cancel')
    expect(((reopened.model!.attrs as any).wordAnnotations.comments).some((c: any) => c.id === 'comment-new')).toBe(true)
    expect(await readFile(f.source)).toEqual(f.bytes)
    expect(f.prepared.accepted('doc-1')).toBeUndefined() // consumed by the save
  })
  it('cancel with a verified exact pre-mutation model clears the stage safely', async () => {
    const f = await fixture()
    const result = await prepareOoxmlMutation(deps(f), { documentId: 'doc-1', physicalPath: f.source,
      request: { ...ANNOTATION_REQUEST, operation: { ...ANNOTATION_REQUEST.operation,
        anchor: { blockId: String(((f.baseline.content as any[])[0]).attrs.blockId), start: 0, end: 2 } } } })
    expect(result.status).toBe('prepared')
    // Trusted inversion: the live model is exactly the pre-mutation image.
    const preImage = structuredClone(f.baseline)
    f.editor.state.current = { model: preImage, content: canonicalModelHTML(preImage) }
    const cancelled = await cancelOoxmlMutation({ prepared: f.prepared, readSnapshot: async () => f.editor.state.current }, 'doc-1')
    expect(cancelled.stage).toBe('accepted-cleared-reverted')
    expect(f.prepared.accepted('doc-1')).toBeUndefined()
    // Saves return to the plain physical-source path and still work.
    const target = join(f.root, 'reverted.docx')
    await f.store.saveFile(target, '<p></p>', { documentId: 'doc-1', sourceFilePath: f.source, model: preImage })
    expect(await readFile(f.source)).toEqual(f.bytes)
    expect((await f.store.openFile(target)).model).toBeDefined()
  })
  it('never promotes an interrupted pending-review record on recovery', async () => {
    const f = await fixture()
    // Stage a pending-review record without completing the review.
    const slot = f.prepared.begin('doc-1', 'annotation')
    const candidateBytes = writeZipParts(fixtureParts())
    const targetModel = { type: 'doc', content: [] }
    await f.prepared.stagePendingReview('doc-1', {
      domain: 'annotation', sourcePath: f.source, physicalHash: sha256(f.bytes),
      candidateBytes, candidateHash: sha256(candidateBytes),
      targetModel, targetModelHash: sha256(JSON.stringify(targetModel)),
      preModelHash: sha256(JSON.stringify(f.baseline))
    }, slot.nonce, slot.sequence)
    // Simulated crash: a brand-new store recovers the same directory.
    const restored = new PreparedMutationStore(join(f.root, 'prepared'))
    const recovered = await restored.recover(async (path, hash) => sha256(await readFile(path)) === hash)
    expect(recovered).toEqual([])
    expect(restored.accepted('doc-1')).toBeUndefined()
    expect(restored.pendingFor('doc-1')).toBeUndefined()
  })
})
