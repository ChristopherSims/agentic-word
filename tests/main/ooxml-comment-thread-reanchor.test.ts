import { describe, expect, it } from 'vitest'
import { createHash } from 'node:crypto'
import { importWordAnnotations, reanchorWordCommentReply } from '../../src/main/ooxml/annotations'
import {
  acknowledgeCanonicalWordCatalogPreparation, applyWordCatalogOperation,
  prepareCanonicalWordCatalogChange, reprojectWordCatalogTarget
} from '../../src/main/ooxml/annotation-preparation'
import { readZipParts, writeZipParts, type OoxmlZipPart } from '../../src/main/ooxml-zip'
import { importWordFidelity } from '../../src/main/word-fidelity'
import { isWordCanonicalCatalogPlan } from '../../src/shared/ooxml-annotations'

const W = 'http://schemas.openxmlformats.org/wordprocessingml/2006/main'
const W14 = 'http://schemas.microsoft.com/office/word/2010/wordml'
const W15 = 'http://schemas.microsoft.com/office/word/2012/wordml'
const TYPES = 'http://schemas.openxmlformats.org/package/2006/content-types'
const RELS = 'http://schemas.openxmlformats.org/package/2006/relationships'
const OFFICE = 'http://schemas.openxmlformats.org/officeDocument/2006/relationships'
const EXTENDED_REL = 'http://schemas.microsoft.com/office/2011/relationships/commentsExtended'

const sha256hex = (value: Buffer | string): string => createHash('sha256').update(value).digest('hex')
const BODY = `<w:document xmlns:w="${W}"><w:body><w:p><w:r><w:t>Body text</w:t></w:r></w:p></w:body></w:document>`

/** Root A + leaf reply B + root C + leaf reply D, plus one classic comment. */
const COMMENTS =
  `<w:comments xmlns:w="${W}" xmlns:w14="${W14}">` +
  `<w:comment w:id="0" w:author="Ann"><w:p w14:paraId="AABBCC01"><w:r><w:t>Root A</w:t></w:r></w:p></w:comment>` +
  `<w:comment w:id="1" w:author="Ann"><w:p w14:paraId="AABBCC02"><w:r><w:t>Reply B</w:t></w:r></w:p></w:comment>` +
  `<w:comment w:id="2" w:author="Ann"><w:p w14:paraId="AABBCC03"><w:r><w:t>Root C</w:t></w:r></w:p></w:comment>` +
  `<w:comment w:id="3" w:author="Ann"><w:p w14:paraId="AABBCC04"><w:r><w:t>Reply D</w:t></w:r></w:p></w:comment>` +
  `<w:comment w:id="5" w:author="Ann"><w:p><w:r><w:t>Classic</w:t></w:r></w:p></w:comment>` +
  `</w:comments>`

const EXTENDED =
  `<w15:commentsEx xmlns:w15="${W15}">` +
  `<w15:commentEx w15:paraId="AABBCC01"/>` +
  `<w15:commentEx w15:paraId="AABBCC02" w15:paraIdParent="AABBCC01"/>` +
  `<w15:commentEx w15:paraId="AABBCC03"/>` +
  `<w15:commentEx w15:paraId="AABBCC04" w15:paraIdParent="AABBCC03"/>` +
  `<!--keep--></w15:commentsEx>`

/** Root A + reply B + reply E hanging from B (so B is not a leaf) + root C. */
const NESTED_COMMENTS =
  `<w:comments xmlns:w="${W}" xmlns:w14="${W14}">` +
  `<w:comment w:id="0" w:author="Ann"><w:p w14:paraId="AABBCC01"><w:r><w:t>Root A</w:t></w:r></w:p></w:comment>` +
  `<w:comment w:id="1" w:author="Ann"><w:p w14:paraId="AABBCC02"><w:r><w:t>Reply B</w:t></w:r></w:p></w:comment>` +
  `<w:comment w:id="2" w:author="Ann"><w:p w14:paraId="AABBCC05"><w:r><w:t>Reply E</w:t></w:r></w:p></w:comment>` +
  `<w:comment w:id="3" w:author="Ann"><w:p w14:paraId="AABBCC06"><w:r><w:t>Root C</w:t></w:r></w:p></w:comment>` +
  `</w:comments>`
const NESTED_EXTENDED =
  `<w15:commentsEx xmlns:w15="${W15}">` +
  `<w15:commentEx w15:paraId="AABBCC01"/>` +
  `<w15:commentEx w15:paraId="AABBCC02" w15:paraIdParent="AABBCC01"/>` +
  `<w15:commentEx w15:paraId="AABBCC05" w15:paraIdParent="AABBCC02"/>` +
  `<w15:commentEx w15:paraId="AABBCC06"/>` +
  `</w15:commentsEx>`

function packageWith(comments: string, extended: string | null): Buffer {
  const parts: OoxmlZipPart[] = [
    { name: 'word/document.xml', data: Buffer.from(BODY) },
    { name: 'word/comments.xml', data: Buffer.from(comments) },
    { name: '_rels/.rels', data: Buffer.from(
      `<Relationships xmlns="${RELS}"><Relationship Id="doc" Type="${OFFICE}/officeDocument" Target="word/document.xml"/></Relationships>`) },
    { name: 'word/_rels/document.xml.rels', data: Buffer.from(
      `<Relationships xmlns="${RELS}"><Relationship Id="c1" Type="${OFFICE}/comments" Target="comments.xml"/>` +
      (extended === null ? '' : `<Relationship Id="c2" Type="${EXTENDED_REL}" Target="commentsExtended.xml"/>`) +
      `</Relationships>`) },
    { name: '[Content_Types].xml', data: Buffer.from(
      `<Types xmlns="${TYPES}"><Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/>` +
      `<Override PartName="/word/comments.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.comments+xml"/>` +
      (extended === null ? '' : `<Override PartName="/word/commentsExtended.xml" ContentType="application/vnd.ms-word.commentsExtended+xml"/>`) +
      `</Types>`) }
  ]
  if (extended !== null) parts.push({ name: 'word/commentsExtended.xml', data: Buffer.from(extended) })
  return writeZipParts(parts)
}

const partOf = (bytes: Buffer, name: string): string =>
  readZipParts(bytes).find(part => part.name === name)!.data.toString('utf8')

const prepare = (bytes: Buffer, operation: unknown, sequence = 1) => {
  const model = importWordFidelity(bytes)
  return {
    model,
    prepared: prepareCanonicalWordCatalogChange({
      documentId: 'doc-thread', sequence, nonce: `main-nonce-thread-${sequence}`,
      sourceBytes: bytes, baselineModel: model,
      expectedPackageHash: sha256hex(bytes), expectedModelHash: sha256hex(JSON.stringify(model)),
      operation: operation as never
    })
  }
}

it('accepts legacy version-1 plan shapes without granting missing reanchor evidence', () => {
  const bytes = packageWith(COMMENTS, EXTENDED)
  const ordinary = prepare(bytes, { op: 'comment-text', id: 'comment-0', text: 'Updated root' }).prepared.plan
  const legacy = { ...ordinary } as Record<string, unknown>
  delete legacy.reanchoredComments
  expect(isWordCanonicalCatalogPlan(legacy)).toBe(true)
  const reanchor = prepare(bytes, { op: 'comment-reanchor', id: 'comment-1', parentId: 'comment-2' }).prepared.plan
  const missing = { ...reanchor } as Record<string, unknown>
  delete missing.reanchoredComments
  expect(isWordCanonicalCatalogPlan(missing)).toBe(false)
  expect(isWordCanonicalCatalogPlan({ ...reanchor, reanchoredComments: [] })).toBe(false)
})

const blockIdsOf = (model: Record<string, unknown>): string[] =>
  (model.content as Array<{ attrs?: { blockId?: unknown } }>).map(node => String(node.attrs?.blockId))

const acknowledge = (plan: unknown, overrides: Record<string, unknown> = {}) => {
  const value = plan as Record<string, unknown>
  return acknowledgeCanonicalWordCatalogPreparation(plan, {
    documentId: 'doc-thread',
    currentPackageHash: value.sourcePackageHash,
    currentModelHash: value.modelHash,
    acknowledgedPackageHash: value.targetPackageHash,
    acknowledgedModelHash: value.targetModelHash,
    sequence: value.sequence as number,
    lastAcceptedSequence: (value.sequence as number) - 1,
    expectedNonce: value.nonce,
    ...overrides
  } as never)
}

describe('reply creation seals the captured thread into the plan and its digest', () => {
  it('binds the exact parent linkage in createdComments and rejects tampering', () => {
    const bytes = packageWith(COMMENTS, EXTENDED)
    const { prepared } = prepare(bytes, {
      op: 'comment-reply', id: 'comment-new', parentId: 'comment-0',
      author: 'Bea', initials: null, date: null, text: 'Answer'
    })
    const plan = prepared.plan
    expect(plan.createdComments).toEqual([{
      id: 'comment-new', sourceId: '4',
      thread: { paraId: '00000001', paraIdParent: 'AABBCC01', done: false }
    }])
    expect(isWordCanonicalCatalogPlan(plan)).toBe(true)
    expect(acknowledge(plan).digest).toBe(plan.digest)

    // A relocated parent identity is a different plan: the digest no longer
    // matches, so the acknowledgement refuses the tampered linkage.
    const tampered = {
      ...plan,
      createdComments: [{
        ...plan.createdComments[0],
        thread: { paraId: '00000001', paraIdParent: 'AABBCC03', done: false }
      }]
    }
    expect(() => acknowledge(tampered)).toThrow(/digest mismatch/)
    // A dropped linkage changes the digest too.
    expect(() => acknowledge({ ...plan, createdComments: [{ id: 'comment-new', sourceId: '4' }] }))
      .toThrow(/digest mismatch/)
    // A malformed linkage is refused by the shape guard before any digest work.
    expect(() => acknowledge({
      ...plan,
      createdComments: [{ id: 'comment-new', sourceId: '4', thread: { paraId: 'AABBCC01', paraIdParent: 'nope', done: false } }]
    })).toThrow(/Invalid Word canonical preparation plan/)
    expect(isWordCanonicalCatalogPlan({
      ...plan, createdComments: [{ id: 'comment-new', sourceId: '4', thread: { paraId: '00000001', paraIdParent: null, done: false } }]
    })).toBe(true)
    expect(isWordCanonicalCatalogPlan({
      ...plan, createdComments: [{ id: 'comment-new', sourceId: '4', extra: true }]
    })).toBe(false)
    expect(isWordCanonicalCatalogPlan({
      ...plan,
      createdComments: [{ id: 'comment-new', sourceId: '4', thread: { paraId: '00000001', paraIdParent: 'AABBCC01', done: 'yes' } }]
    })).toBe(false)
  })

  it('proves the linkage round-trips into the candidate and the target model', () => {
    const bytes = packageWith(COMMENTS, EXTENDED)
    const { prepared } = prepare(bytes, {
      op: 'comment-reply', id: 'comment-new', parentId: 'comment-1',
      author: null, initials: null, date: null, text: 'Nested answer'
    })
    expect(prepared.plan.createdComments[0].thread).toEqual({
      paraId: '00000001', paraIdParent: 'AABBCC02', done: false
    })
    const reimported = importWordFidelity(prepared.candidateBytes)
    const attrs = reimported.attrs as {
      wordAnnotations?: { comments: Array<{ sourceId: string | null; thread: unknown }> }
    }
    expect(attrs.wordAnnotations!.comments.find(comment => comment.sourceId === '4')?.thread)
      .toEqual({ paraId: '00000001', paraIdParent: 'AABBCC02', done: false })
    expect(partOf(prepared.candidateBytes, 'word/document.xml')).toBe(BODY)
    // The reimported thread is exactly the model the plan's digest committed to.
    expect(JSON.stringify(prepared.targetModel)).toContain('"paraIdParent":"AABBCC02"')
  })

  it('bootstraps a classic root whose commentsExtended entry is missing', () => {
    // Root A has no commentsExtended entry, so no thread is captured for it:
    // its valid paragraph identity is reused and the root entry is added.
    const bytes = packageWith(COMMENTS, EXTENDED.replace('<w15:commentEx w15:paraId="AABBCC01"/>', ''))
    const { prepared } = prepare(bytes, {
      op: 'comment-reply', id: 'comment-new', parentId: 'comment-0',
      author: null, initials: null, date: null, text: 'x'
    })
    expect(prepared.plan.bootstrappedThreads).toEqual([
      { id: 'comment-0', sourceId: '0', paraId: 'AABBCC01' }
    ])
    expect(prepared.plan.createdComments[0].thread).toMatchObject({ paraIdParent: 'AABBCC01' })
    expect(partOf(prepared.candidateBytes, 'word/commentsExtended.xml'))
      .toContain('<w15:commentEx w15:paraId="AABBCC01"/>')
  })

  it('refuses a reply whose parent linkage is not captured', () => {
    // A dangling parent identity drops the reply's own captured thread.
    const dangling = packageWith(COMMENTS, EXTENDED.replace('w15:paraIdParent="AABBCC01"', 'w15:paraIdParent="DEADBEEF"'))
    expect(() => prepare(dangling, { op: 'comment-reanchor', id: 'comment-1', parentId: 'comment-2' }))
      .toThrow(/captured modern-comment reply/)
    // No commentsExtended part at all: nothing is reanchorable.
    const classic = packageWith(COMMENTS, null)
    expect(() => prepare(classic, { op: 'comment-reanchor', id: 'comment-1', parentId: 'comment-2' }))
      .toThrow(/captured modern-comment reply/)
  })
})

describe('acknowledgement binds the exact candidate and model', () => {
  it('accepts only the exact target hashes, nonce and sequence', () => {
    const bytes = packageWith(COMMENTS, EXTENDED)
    const { prepared } = prepare(bytes, {
      op: 'comment-reply', id: 'comment-new', parentId: 'comment-0',
      author: null, initials: null, date: null, text: 'Answer'
    })
    const plan = prepared.plan
    // The plan's hashes describe exactly these bytes and this model.
    expect(sha256hex(prepared.candidateBytes)).toBe(plan.targetPackageHash)
    expect(sha256hex(JSON.stringify(prepared.targetModel))).toBe(plan.targetModelHash)
    expect(writeZipParts(prepared.candidateParts).equals(prepared.candidateBytes)).toBe(true)
    expect(acknowledge(plan).targetModelHash).toBe(plan.targetModelHash)

    expect(() => acknowledge(plan, { acknowledgedPackageHash: plan.sourcePackageHash }))
      .toThrow(/does not match the prepared target/)
    expect(() => acknowledge(plan, { acknowledgedModelHash: plan.sourcePackageHash }))
      .toThrow(/does not match the prepared target/)
    expect(() => acknowledge(plan, { acknowledgedModelHash: sha256hex('other') }))
      .toThrow(/does not match the prepared target/)
    expect(() => acknowledge(plan, { currentPackageHash: plan.targetPackageHash })).toThrow(/package changed/)
    expect(() => acknowledge(plan, { currentModelHash: plan.targetModelHash })).toThrow(/model changed/)
    expect(() => acknowledge(plan, { expectedNonce: 'main-nonce-other' })).toThrow(/nonce mismatch/)
    expect(() => acknowledge(plan, { sequence: (plan.sequence as number) + 1 })).toThrow(/replayed or out of order/)
    expect(() => acknowledge(plan, { lastAcceptedSequence: plan.sequence })).toThrow(/replayed or out of order/)
  })
})

describe('reply reanchoring within captured modern threads', () => {
  const source = () => {
    const bytes = packageWith(COMMENTS, EXTENDED)
    const model = importWordFidelity(bytes)
    const blockIds = blockIdsOf(model)
    const parts = readZipParts(bytes)
    const annotations = importWordAnnotations(
      partOf(bytes, 'word/document.xml'), partOf(bytes, 'word/comments.xml'), blockIds, partOf(bytes, 'word/commentsExtended.xml'))
    return { bytes, model, blockIds, parts, annotations }
  }

  it('relocates exactly one captured parent linkage and nothing else', () => {
    const { bytes } = source()
    const { prepared } = prepare(bytes, { op: 'comment-reanchor', id: 'comment-1', parentId: 'comment-2' })
    const plan = prepared.plan
    expect(plan.reanchoredComments).toEqual([
      { id: 'comment-1', sourceId: '1', paraId: 'AABBCC02', paraIdParent: 'AABBCC03' }
    ])
    expect(plan.changedParts).toEqual(['word/commentsExtended.xml'])
    expect(plan.bodyChanged).toBe(false)
    expect(plan.bodyModelPreserved).toBe(true)
    expect(plan.requiresModelReprojection).toBe(false)
    expect(plan.touchedBlockIds).toEqual([])
    expect(plan.rebindings.filter(rebinding => rebinding.change === 'changed').map(rebinding => rebinding.name))
      .toEqual(['word/commentsExtended.xml'])
    // Definition-only: not a field-cache rebind, and no body reprojection.
    expect(plan.rebindOnly).toBe(false)
    // Only the one attribute span moved; every other byte survives verbatim.
    expect(partOf(prepared.candidateBytes, 'word/commentsExtended.xml'))
      .toBe(EXTENDED.replace('w15:paraIdParent="AABBCC01"', 'w15:paraIdParent="AABBCC03"'))
    expect(partOf(prepared.candidateBytes, 'word/comments.xml')).toBe(partOf(bytes, 'word/comments.xml'))
    expect(partOf(prepared.candidateBytes, 'word/document.xml')).toBe(BODY)
    // The reimport proves the new linkage; text, status and identity stay.
    const reimported = importWordFidelity(prepared.candidateBytes)
    const attrs = reimported.attrs as {
      wordAnnotations?: { comments: Array<{ sourceId: string | null; text: string; status: string; thread: unknown }> }
    }
    const moved = attrs.wordAnnotations!.comments.find(comment => comment.sourceId === '1')
    expect(moved?.thread).toEqual({ paraId: 'AABBCC02', paraIdParent: 'AABBCC03', done: false })
    expect(moved?.text).toBe('Reply B')
    expect(moved?.status).toBe('open')
    // Unrelated replies keep their own captured parents.
    expect(attrs.wordAnnotations!.comments.find(comment => comment.sourceId === '3')?.thread)
      .toEqual({ paraId: 'AABBCC04', paraIdParent: 'AABBCC03', done: false })
    expect(acknowledge(plan).digest).toBe(plan.digest)
  })

  it('reprojects the relocation onto the exact captured identity and refuses tampering', () => {
    const { parts, blockIds, annotations } = source()
    const result = applyWordCatalogOperation(parts, blockIds, { annotations },
      { op: 'comment-reanchor', id: 'comment-1', parentId: 'comment-2' })
    expect(result.receipt.reanchoredComments).toEqual([
      { id: 'comment-1', sourceId: '1', paraId: 'AABBCC02', paraIdParent: 'AABBCC03' }
    ])
    const reprojected = reprojectWordCatalogTarget(result.parts, blockIds, { annotations }, result.receipt)
    expect(reprojected.annotations.comments.find(comment => comment.sourceId === '1')?.thread)
      .toEqual({ paraId: 'AABBCC02', paraIdParent: 'AABBCC03', done: false })
    // A receipt that claims a linkage the candidate bytes do not carry is
    // refused rather than accepted as proof of reprojection.
    expect(() => reprojectWordCatalogTarget(result.parts, blockIds, { annotations }, {
      ...result.receipt,
      reanchoredComments: [{ ...result.receipt.reanchoredComments[0], paraIdParent: 'AABBCC04' }]
    })).toThrow(/reanchoring reprojection mismatch/)
    expect(() => reprojectWordCatalogTarget(result.parts, blockIds, { annotations }, {
      ...result.receipt,
      reanchoredComments: [{ ...result.receipt.reanchoredComments[0], id: 'comment-3', sourceId: '3' }]
    })).toThrow(/reanchoring reprojection mismatch/)
    expect(() => reprojectWordCatalogTarget(result.parts, blockIds, { annotations }, {
      ...result.receipt,
      reanchoredComments: [{ ...result.receipt.reanchoredComments[0], paraId: 'AABBCC04' }]
    })).toThrow(/reanchoring reprojection mismatch/)
  })

  it('supports reanchoring onto another reply and refuses unprovable relocations', () => {
    const { bytes } = source()
    // Reply D relocates onto reply B: both chains are captured end to end.
    const nested = prepare(bytes, { op: 'comment-reanchor', id: 'comment-3', parentId: 'comment-1' })
    expect(nested.prepared.plan.reanchoredComments).toEqual([
      { id: 'comment-3', sourceId: '3', paraId: 'AABBCC04', paraIdParent: 'AABBCC02' }
    ])
    expect(partOf(nested.prepared.candidateBytes, 'word/commentsExtended.xml'))
      .toBe(EXTENDED.replace('w15:paraIdParent="AABBCC03"/>', 'w15:paraIdParent="AABBCC02"/>'))

    const refuse = (operation: unknown, pattern: RegExp) =>
      expect(() => prepare(bytes, operation)).toThrow(pattern)
    refuse({ op: 'comment-reanchor', id: 'comment-1', parentId: 'comment-1' }, /Invalid Word catalog operation/)
    refuse({ op: 'comment-reanchor', id: 'comment-1', parentId: 'comment-9' }, /unknown comment/)
    refuse({ op: 'comment-reanchor', id: 'comment-9', parentId: 'comment-1' }, /unknown comment/)
    // A root comment is not a reply.
    refuse({ op: 'comment-reanchor', id: 'comment-0', parentId: 'comment-2' }, /captured modern-comment reply/)
    // The current parent is a no-op, never a silent plan.
    refuse({ op: 'comment-reanchor', id: 'comment-1', parentId: 'comment-0' }, /already has this captured parent/)
    // A classic comment carries no captured thread to reanchor onto.
    refuse({ op: 'comment-reanchor', id: 'comment-1', parentId: 'comment-5' }, /captured modern-comment parent/)

    const nestedBytes = packageWith(NESTED_COMMENTS, NESTED_EXTENDED)
    // Reply B has its own reply E: reanchoring B carries the entire captured
    // subtree along — only B's own parent linkage changes; E keeps hanging
    // from B.
    const subtree = prepare(nestedBytes, { op: 'comment-reanchor', id: 'comment-1', parentId: 'comment-3' })
    expect(subtree.prepared.plan.reanchoredComments).toEqual([
      { id: 'comment-1', sourceId: '1', paraId: 'AABBCC02', paraIdParent: 'AABBCC06' }
    ])
    const subtreeExtended = partOf(subtree.prepared.candidateBytes, 'word/commentsExtended.xml')
    expect(subtreeExtended).toContain('<w15:commentEx w15:paraId="AABBCC02" w15:paraIdParent="AABBCC06"/>')
    expect(subtreeExtended).toContain('<w15:commentEx w15:paraId="AABBCC05" w15:paraIdParent="AABBCC02"/>')
    const subtreeModel = importWordFidelity(subtree.prepared.candidateBytes)
    const subtreeComments = (subtreeModel.attrs as {
      wordAnnotations?: { comments: Array<{ sourceId: string | null; thread: unknown }> }
    }).wordAnnotations!.comments
    expect(subtreeComments.find(comment => comment.sourceId === '1')?.thread)
      .toEqual({ paraId: 'AABBCC02', paraIdParent: 'AABBCC06', done: false })
    expect(subtreeComments.find(comment => comment.sourceId === '2')?.thread)
      .toEqual({ paraId: 'AABBCC05', paraIdParent: 'AABBCC02', done: false })
    // Reanchoring a reply onto its own descendant would create a cycle.
    expect(() => prepare(nestedBytes, { op: 'comment-reanchor', id: 'comment-1', parentId: 'comment-2' }))
      .toThrow(/thread cycle/)
    // The leaf of that chain reanchors, and the reply it hangs from stays put.
    const leaf = prepare(nestedBytes, { op: 'comment-reanchor', id: 'comment-2', parentId: 'comment-3' })
    expect(leaf.prepared.plan.reanchoredComments).toEqual([
      { id: 'comment-2', sourceId: '2', paraId: 'AABBCC05', paraIdParent: 'AABBCC06' }
    ])
    expect(partOf(leaf.prepared.candidateBytes, 'word/commentsExtended.xml'))
      .toContain('<w15:commentEx w15:paraId="AABBCC02" w15:paraIdParent="AABBCC01"/>')
  })

  it('keeps the byte-level relocation strictly owned', () => {
    expect(reanchorWordCommentReply(EXTENDED, 'AABBCC02', 'AABBCC01')).toBe(EXTENDED)
    expect(reanchorWordCommentReply(EXTENDED, 'AABBCC02', 'AABBCC03'))
      .toBe(EXTENDED.replace('w15:paraIdParent="AABBCC01"', 'w15:paraIdParent="AABBCC03"'))
    expect(reanchorWordCommentReply(EXTENDED, 'AABBCC02', 'AABBCC04'))
      .toBe(EXTENDED.replace('w15:paraIdParent="AABBCC01"', 'w15:paraIdParent="AABBCC04"'))
    expect(() => reanchorWordCommentReply(EXTENDED, 'AABBCC01', 'AABBCC03'))
      .toThrow(/Only a Word comment reply can be reanchored/)
    expect(() => reanchorWordCommentReply(EXTENDED, 'AABBCC02', 'DEADBEEF'))
      .toThrow(/parent entry not found/)
    expect(() => reanchorWordCommentReply(EXTENDED, 'AABBCC02', 'AABBCC02'))
      .toThrow(/cannot be its own parent/)
    expect(() => reanchorWordCommentReply(EXTENDED, 'zz', 'AABBCC01')).toThrow(/Invalid Word comment thread identity/)
    expect(() => reanchorWordCommentReply(EXTENDED, 'AABBCC09', 'AABBCC01')).toThrow(/entry not found/)
    // A reply that another entry hangs from reanchors with its subtree: only
    // the moved root's parent attribute changes; the child's linkage is
    // byte-identical.
    expect(reanchorWordCommentReply(NESTED_EXTENDED, 'AABBCC02', 'AABBCC06'))
      .toBe(NESTED_EXTENDED.replace('w15:paraIdParent="AABBCC01"', 'w15:paraIdParent="AABBCC06"'))
    // Reanchoring onto the reply's own descendant would create a cycle.
    expect(() => reanchorWordCommentReply(NESTED_EXTENDED, 'AABBCC02', 'AABBCC05'))
      .toThrow(/thread cycle/)
    // A parent chain that is not fully captured refuses rather than guessing.
    const dangling = EXTENDED
      .replace('<w15:commentEx w15:paraId="AABBCC03"/>', '<w15:commentEx w15:paraId="AABBCC03" w15:paraIdParent="AABBCC09"/>')
    expect(() => reanchorWordCommentReply(dangling, 'AABBCC04', 'AABBCC03'))
      .toThrow(/parent chain is not captured/)
    // An unreadable extension part refuses.
    expect(() => reanchorWordCommentReply('<w15:commentsEx xmlns:w15="urn:other"/>', 'AABBCC02', 'AABBCC01'))
      .toThrow(/Invalid Word commentsExtended part/)
  })
})
