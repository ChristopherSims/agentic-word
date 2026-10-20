/**
 * Authoritative source-model reprojection preparation for Word annotation,
 * field and citation edits: the prepare/ack transaction the editor runs
 * before any package publication.
 *
 * Authority contract:
 * - `prepareWordCatalogChange` receives the verified current source package
 *   bytes (never a path), the document identity, the current package/model
 *   hashes and the exact trusted canonical baseline (annotation/field
 *   catalogs plus trusted block identities). Both hashes are recomputed and
 *   compared before anything is planned: a mismatch is a stale-source or
 *   stale-model refusal, never a silent rebase.
 * - The typed operation is applied through the catalog bridge (or the
 *   citation authoring adapter) and the candidate canonical target snapshot
 *   is re-imported from the resulting parts — never derived by mutating the
 *   baseline in memory. Canonical identities stay stable across the
 *   reprojection via exact sourceId mappings; allocated source identities
 *   come from the bridge receipt.
 * - The returned plan is sealed: `digest` binds document identity, sequence,
 *   nonce, both source hashes, both target hashes, the operation echo and
 *   every receipt/rebinding field. `acknowledgeWordCatalogPreparation`
 *   re-verifies the digest (torn/corrupt guard), the source hashes (stale
 *   guard), the acknowledged target hashes (no hidden package edits behind
 *   an unchanged model) and the monotonic sequence (replay/repeat guard).
 *   The main model is never mutated here; after an accepted receipt the
 *   parent must swap to the acknowledged target snapshot before further
 *   edits or publication.
 *
 * Nothing in this module reads files, selects paths, executes field
 * instructions or performs network/provider calls.
 */
import { createHash } from 'crypto'
import { readZipParts, writeZipParts, type OoxmlZipPart } from '../ooxml-zip'
import { importWordFidelity } from '../word-fidelity'
import { canonicalModelJSON } from '../canonical-model'
import { applyWordCatalogEdits, type WordCatalogReceipt } from './annotation-publication'
import {
  classicCommentParaId, commentAnchorsForRange, commentRangeTargetFromAnchors, importWordAnnotations,
  insertTrackedText,
  markTrackedDeletionRange, nextCommentParaId, nextRevisionSourceId,
  resolveCommentsExtendedPartName, resolveCommentsPartName, wordCommentParaIdPrefix
} from './annotations'
import {
  WORD_COMMENT_BODY_VERSION, flattenWordCommentBody,
  type WordCommentBody
} from '../../shared/ooxml-comment-body'
import { importWordFields, importWordStoryFields } from './fields'
import { authorWordCitation } from './citations'
import { children, name, parseXml } from './xml'
import {
  emptyWordAnnotations, isWordAnnotations, isWordCanonicalCatalogPlan, isWordCatalogOperation,
  isWordCatalogPreparationPlan, isWordFieldScope, isWordFields,
  WORD_CANONICAL_PREPARATION_FORMAT, WORD_CANONICAL_PREPARATION_VERSION,
  WORD_CATALOG_PREPARATION_FORMAT, WORD_CATALOG_PREPARATION_VERSION,
  type WordAnnotationAnchor, type WordAnnotations, type WordCanonicalCatalogPlan, type WordCatalogOperation,
  type WordCatalogPartRebinding, type WordCatalogPreparationPlan, type WordFieldScope, type WordFields
} from '../../shared/ooxml-annotations'
import { type WordStories, type WordStory } from '../../shared/word-stories'
import { isWordRichStories } from '../../shared/word-story-rich'

const sha256 = (bytes: Buffer | string): string => createHash('sha256').update(bytes).digest('hex')

const stableStringify = (value: unknown): string => {
  if (value === null || typeof value !== 'object') return JSON.stringify(value)
  if (Array.isArray(value)) return `[${value.map(stableStringify).join(',')}]`
  const entries = Object.entries(value as Record<string, unknown>)
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([key, entry]) => `${JSON.stringify(key)}:${stableStringify(entry)}`)
  return `{${entries.join(',')}}`
}

/**
 * Prepend wrapper attributes to a captured body's first paragraph. The
 * paragraph identity is allocated by the preparation (deterministically and
 * collision-free), so a draft body that already carries one is refused rather
 * than emitting a duplicate attribute.
 */
const withFirstParagraphAttributes = (body: WordCommentBody, attributes: string): WordCommentBody => {
  const first = body.paragraphs[0]
  if (first?.attributes != null && /(?:^|\s)(?:[A-Za-z_][\w.-]*:)?paraId\s*=/.test(first.attributes)) {
    throw new Error('Word comment body must not carry a paragraph identity')
  }
  return {
    version: WORD_COMMENT_BODY_VERSION,
    paragraphs: body.paragraphs.map((paragraph, index) => index === 0
      ? { ...paragraph, attributes: [attributes, paragraph.attributes]
          .filter((value): value is string => value !== null).join(' ') }
      : paragraph)
  }
}

/**
 * Deterministic digest over the exact verified part list (names + bytes).
 * This is the package hash the preparation contract uses; callers persist it
 * as the current package hash and recompute it after every save.
 */
export function wordCatalogPartsDigest(parts: readonly OoxmlZipPart[]): string {
  if (!Array.isArray(parts) || !parts.length ||
      parts.some(part => !part || typeof part.name !== 'string' || !Buffer.isBuffer(part.data))) {
    throw new Error('Invalid Word package parts')
  }
  const entries = parts.map(part => `${part.name}\n${part.data.length}\n${sha256(part.data)}`).sort()
  if (new Set(parts.map(part => part.name)).size !== parts.length) throw new Error('Duplicate Word package part names')
  return sha256(entries.join('\n'))
}

// ─── Public types ───

/** One referenced story's trusted baseline: scope, block identities, catalog. */
export interface WordStoryBaseline {
  scope: WordFieldScope
  blockIds: string[]
  fields: WordFields
}

/**
 * The exact trusted canonical baseline the operation is prepared against.
 * `modelHash` in the preparation input must equal the digest of this bundle,
 * so a silently drifted editor model refuses instead of rebasing.
 */
export interface WordCatalogBaseline {
  annotations: WordAnnotations
  fields?: WordFields
  storyFields?: WordStoryBaseline[]
}

export interface WordCatalogPreparationInput {
  /** Document identity; stable across restarts, path-free. */
  documentId: string
  /** Monotonic journal sequence this preparation runs under. */
  sequence: number
  /** Unique caller nonce (8–64 chars) making same-input preparations distinct. */
  nonce: string
  /** sha256 package digest the caller believes is current (stale-source guard). */
  sourcePackageHash: string
  /** Digest of the trusted baseline bundle (stale-model guard). */
  modelHash: string
  /** Verified current package bytes; immutable inputs. */
  parts: readonly OoxmlZipPart[]
  /** Trusted physical block identities for the main body, in block order. */
  blockIds: string[]
  baseline: WordCatalogBaseline
  operation: WordCatalogOperation
}

/** Candidate canonical target snapshot re-imported from the candidate parts. */
export interface WordCatalogTargetSnapshot {
  annotations: WordAnnotations
  fields?: WordFields
  storyFields?: WordStoryBaseline[]
}

export interface WordCatalogPreparedChange {
  /** Sealed plan; the only artifact `acknowledgeWordCatalogPreparation` accepts. */
  plan: WordCatalogPreparationPlan
  /** Candidate canonical target snapshot (bound by `plan.targetModelHash`). */
  target: WordCatalogTargetSnapshot
  /** Candidate package parts; unchanged entries are the original buffers. */
  parts: OoxmlZipPart[]
}

export interface WordCatalogAckInput {
  documentId: string
  /** Package digest at ack time; must equal the plan's source package hash. */
  currentPackageHash: string
  /** Model digest at ack time; must equal the plan's source model hash. */
  currentModelHash: string
  /** Package/model hashes the editor commits to after reprojection. */
  acknowledgedPackageHash: string
  acknowledgedModelHash: string
  /** Sequence of this ack; must equal the plan's sequence. */
  sequence: number
  /** Last accepted journal sequence; replay guard (plan must exceed it). */
  lastAcceptedSequence: number
}

// ─── Baseline digest ───

const bundleOf = (baseline: WordCatalogBaseline): unknown => ({
  annotations: baseline.annotations,
  fields: baseline.fields ?? null,
  storyFields: (baseline.storyFields ?? []).map(story => ({
    scope: story.scope, blockIds: story.blockIds, fields: story.fields
  }))
})

/** Digest of the trusted canonical baseline bundle (the `modelHash`). */
export function wordCatalogBaselineDigest(baseline: WordCatalogBaseline): string {
  return sha256(stableStringify(bundleOf(baseline)))
}

// ─── Operation application ───

const findComment = (annotations: WordAnnotations, id: string) => {
  const comment = annotations.comments.find(entry => entry.id === id)
  if (!comment) throw new Error('Word catalog operation targets an unknown comment')
  return comment
}

const sameScope = (a: WordFieldScope, b: WordFieldScope): boolean =>
  stableStringify(a) === stableStringify(b)

export interface WordCatalogBridgeApplication {
  parts: OoxmlZipPart[]
  receipt: WordCatalogReceipt
  authoredCitation: { sourceKey: string; sourcesPart: string; createdPart: boolean } | null
}

/**
 * Apply one typed operation against verified parts and a trusted catalog
 * baseline through the catalog bridge. Shared by the catalog-level and the
 * full canonical preparation APIs. Pure: inputs are cloned, never mutated.
 */
export function applyWordCatalogOperation(
  sourceParts: readonly OoxmlZipPart[], blockIds: string[],
  baseline: WordCatalogBaseline, operation: WordCatalogOperation
): WordCatalogBridgeApplication {
  if ((operation.op === 'comment-create' || operation.op === 'comment-create-range' || operation.op === 'comment-reply') &&
      operation.body?.paragraphs.some(paragraph => paragraph.attributes !== null)) {
    throw new Error('Word comment body must not carry a paragraph identity or other captured metadata')
  }
  const annotations = structuredClone(baseline.annotations)
  const fields = baseline.fields ? structuredClone(baseline.fields) : undefined
  const storyFields = (baseline.storyFields ?? []).map(story => structuredClone(story))

  let receipt: WordCatalogReceipt
  let parts = sourceParts.map(part => ({ name: part.name, data: part.data }))
  let authoredCitation: WordCatalogBridgeApplication['authoredCitation'] = null

  if (operation.op === 'citation-author') {
    // Verify the trusted baseline against the verified bytes first (the exact
    // no-op bridge path performs the same staleness checks as a real edit).
    const check = applyWordCatalogEdits({
      parts: sourceParts, blockIds,
      beforeAnnotations: annotations, afterAnnotations: structuredClone(annotations),
      ...(fields ? { beforeFields: fields, afterFields: structuredClone(fields) } : {}),
      storyFields: storyFields.map(story => ({
        scope: story.scope, blockIds: story.blockIds, before: story.fields, after: structuredClone(story.fields)
      }))
    })
    if (check.receipt.changedParts.length) throw new Error('Word catalog baseline verification changed package bytes')
    const blockIndex = blockIds.indexOf(operation.blockId)
    if (blockIndex === -1) throw new Error('Word citation target block is not in the trusted block list')
    const authored = authorWordCitation(check.parts, { blockIndex }, operation.source, operation.displayText)
    parts = authored.parts
    authoredCitation = { sourceKey: authored.sourceKey, sourcesPart: authored.sourcesPart, createdPart: authored.createdPart }
    receipt = {
      commentTextEdits: [], commentBodyEdits: [], createdComments: [], removedComments: [], movedComments: [], reanchoredComments: [],
      bootstrappedThreads: [],
      resolvedComments: [],
      createdRevisions: [], resolvedRevisions: [], refreshedFields: [], changedParts: authored.changedParts,
      bodyChanged: true, bodyModelPreserved: false,
      requiresModelReprojection: true, rebindOnly: false, touchedBlockIds: [operation.blockId],
      removedBlockIds: [], mergedParagraphs: 0
    }
    return { parts, receipt, authoredCitation }
  }

  if (operation.op === 'revision-insert' || operation.op === 'revision-delete-range') {
    // Tracked-change authoring: verify the trusted baseline against the
    // verified bytes first (same staleness checks as a real edit), then apply
    // the native w:ins / multi-block w:del edit directly. The generic
    // before/after annotation diff stays closed for revision creation: the
    // inserted text never transits the canonical model.
    const check = applyWordCatalogEdits({
      parts: sourceParts, blockIds,
      beforeAnnotations: annotations, afterAnnotations: structuredClone(annotations),
      ...(fields ? { beforeFields: fields, afterFields: structuredClone(fields) } : {}),
      storyFields: storyFields.map(story => ({
        scope: story.scope, blockIds: story.blockIds, before: story.fields, after: structuredClone(story.fields)
      }))
    })
    if (check.receipt.changedParts.length) throw new Error('Word catalog baseline verification changed package bytes')
    if (baseline.annotations.comments.some(comment => comment.id === operation.id) ||
        baseline.annotations.revisions.some(revision => revision.id === operation.id)) {
      throw new Error('Word revision identity already exists')
    }
    const documentXml = (() => {
      const part = check.parts.find(entry => entry.name === 'word/document.xml')
      if (!part) throw new Error('Word package part missing: word/document.xml')
      return part.data.toString('utf8')
    })()
    const sourceId = nextRevisionSourceId(documentXml)
    const draft = { sourceId, author: operation.author ?? null, date: operation.date ?? null }
    let nextDocument: string
    let anchors: WordAnnotationAnchor[]
    if (operation.op === 'revision-insert') {
      const blockIndex = blockIds.indexOf(operation.blockId)
      if (blockIndex === -1) throw new Error('Word revision target block is not in the trusted block list')
      nextDocument = insertTrackedText(documentXml, blockIndex, operation.offset, operation.text, draft)
      anchors = [{
        blockId: operation.blockId,
        start: operation.offset,
        end: operation.offset + operation.text.length
      }]
    } else {
      // Canonical anchor derivation + proven range validation, exactly as for
      // comment ranges: boundaries land in the single owning paragraphs,
      // intermediates must be plain paragraphs; tables refuse.
      anchors = commentAnchorsForRange(documentXml, blockIds, operation)
      const target = commentRangeTargetFromAnchors(documentXml, blockIds, anchors)
      nextDocument = markTrackedDeletionRange(documentXml, target, draft)
    }
    parts = check.parts.map(part =>
      part.name === 'word/document.xml' ? { name: part.name, data: Buffer.from(nextDocument) } : part)
    const touchedBlockIds = Array.from(new Set(anchors.map(anchor => anchor.blockId)))
    receipt = {
      commentTextEdits: [], commentBodyEdits: [], createdComments: [], removedComments: [], movedComments: [], reanchoredComments: [],
      resolvedComments: [],
      bootstrappedThreads: [],
      createdRevisions: [{ id: operation.id, sourceId, anchors }],
      resolvedRevisions: [], refreshedFields: [], changedParts: ['word/document.xml'],
      bodyChanged: true, bodyModelPreserved: false,
      requiresModelReprojection: true, rebindOnly: false, touchedBlockIds,
      removedBlockIds: [], mergedParagraphs: 0
    }
    return { parts, receipt, authoredCitation }
  }

  const afterAnnotations = structuredClone(annotations)
  const afterFields = fields ? structuredClone(fields) : undefined
  const afterStories = storyFields.map(story => structuredClone(story))
  // Rich comment bodies ride the canonical catalog: the after-model carries
  // the bounded captured body beside its flat projection, so a formatting-only
  // edit is a real canonical change (a new target model hash), and the bridge
  // proves each published definition reimports to exactly the requested body.
  const createdCommentBodies = new Map<string, WordCommentBody>()
  const commentBodyEdits = new Map<string, WordCommentBody>()
  const documentXmlOf = (): string => {
    const part = sourceParts.find(entry => entry.name === 'word/document.xml')
    if (!part) throw new Error('Word package part missing: word/document.xml')
    return part.data.toString('utf8')
  }

  switch (operation.op) {
    case 'comment-create':
    case 'comment-create-range': {
      if (afterAnnotations.comments.some(comment => comment.id === operation.id)) {
        throw new Error('Word comment identity already exists')
      }
      const anchors = operation.op === 'comment-create'
        ? [operation.anchor]
        : commentAnchorsForRange(documentXmlOf(), blockIds, operation)
      const body = operation.body ?? null
      if (body !== null) createdCommentBodies.set(operation.id, body)
      afterAnnotations.comments.push({
        id: operation.id, sourceId: null, author: operation.author, initials: operation.initials,
        date: operation.date, status: 'open', text: body ? flattenWordCommentBody(body) : operation.text,
        body, editableBody: true, bodyChecksum: null, anchors, thread: null
      })
      break
    }
    case 'comment-reply': {
      // Reply creation: definition-only. The parent must carry a captured
      // thread; a classic parent (no thread in the catalog) gains its exact
      // paragraph identity through the deterministic bootstrap — a valid,
      // unambiguous `w14:paraId` on its first paragraph is reused, otherwise
      // a single-paragraph classic comment gets a freshly allocated identity
      // and a sealed `bootstrappedThreads` entry. The reply's own identity is
      // allocated deterministically across the comments, commentsExtended and
      // body parts so it can never collide.
      if (afterAnnotations.comments.some(comment => comment.id === operation.id)) {
        throw new Error('Word comment identity already exists')
      }
      const parent = findComment(afterAnnotations, operation.parentId)
      const commentsPartName = resolveCommentsPartName(sourceParts)
      const extendedPartName = resolveCommentsExtendedPartName(sourceParts)
      const commentsXml = commentsPartName
        ? sourceParts.find(part => part.name === commentsPartName)?.data.toString('utf8') ?? null
        : null
      const extendedXml = extendedPartName
        ? sourceParts.find(part => part.name === extendedPartName)?.data.toString('utf8') ?? null
        : null
      if (commentsXml === null) {
        throw new Error('Word comment replies require the comments part')
      }
      let parentParaId: string
      if (parent.thread) {
        parentParaId = parent.thread.paraId
      } else {
        if (parent.sourceId === null) throw new Error('Word comment replies require a source-bound parent')
        const classic = classicCommentParaId(commentsXml, parent.sourceId)
        if (classic.paraId) {
          parentParaId = classic.paraId
        } else if (classic.allocatable) {
          parentParaId = nextCommentParaId(commentsXml, extendedXml, documentXmlOf())
        } else {
          throw new Error('Word comment replies to a classic comment require an exact single-paragraph thread identity')
        }
        // The bootstrap surfaces in the sealed plan through the bridge
        // receipt (the parent gains a captured thread in the after catalog).
        parent.thread = { paraId: parentParaId, paraIdParent: null, done: false }
      }
      // The freshly allocated parent identity is not in any part yet, so the
      // reply's own allocation must exclude it explicitly.
      const paraId = nextCommentParaId(commentsXml, extendedXml, documentXmlOf(), `w14:paraId="${parentParaId}"`)
      if (paraId === parentParaId) throw new Error('Word comment paragraph identity allocation collided')
      const draftBody = operation.body ?? null
      // The reply's first paragraph carries the allocated identity, so the
      // rendered definition (and the reprojected catalog) mirror each other
      // byte-for-byte.
      const replyBody = draftBody
        ? withFirstParagraphAttributes(draftBody, `${wordCommentParaIdPrefix(commentsXml)}:paraId="${paraId}"`)
        : null
      if (replyBody !== null) createdCommentBodies.set(operation.id, replyBody)
      afterAnnotations.comments.push({
        id: operation.id, sourceId: null, author: operation.author, initials: operation.initials,
        date: operation.date, status: 'open', text: replyBody ? flattenWordCommentBody(replyBody) : operation.text,
        body: replyBody, editableBody: true, bodyChecksum: null, anchors: [],
        thread: { paraId, paraIdParent: parentParaId, done: false }
      })
      break
    }
    case 'comment-reanchor': {
      // Reply reanchoring: definition-only. A captured reply relocates its
      // captured parent linkage onto another captured comment of the same
      // package; a non-leaf reply carries its entire captured subtree along,
      // so the subtree must be acyclic, within the chain-depth budget, and
      // the new parent must not hang inside it. The new parent's fully
      // captured ancestor chain must reach a root without passing through the
      // reply. Everything else refuses rather than rethreading ambiguously.
      const reply = findComment(afterAnnotations, operation.id)
      if (!reply.thread || reply.thread.paraIdParent === null) {
        throw new Error('Word comment reanchoring requires a captured modern-comment reply')
      }
      const parent = findComment(afterAnnotations, operation.parentId)
      if (!parent.thread) {
        throw new Error('Word comment reanchoring requires a captured modern-comment parent')
      }
      if (parent.thread.paraId === reply.thread.paraId) {
        throw new Error('A Word comment reply cannot be its own parent')
      }
      if (parent.thread.paraId === reply.thread.paraIdParent) {
        throw new Error('Word comment reply already has this captured parent')
      }
      const childrenOf = new Map<string, string[]>()
      for (const comment of afterAnnotations.comments) {
        if (!comment.thread?.paraIdParent) continue
        const list = childrenOf.get(comment.thread.paraIdParent) ?? []
        list.push(comment.thread.paraId)
        childrenOf.set(comment.thread.paraIdParent, list)
      }
      const subtree = new Set<string>([reply.thread.paraId])
      const frontier = [reply.thread.paraId]
      while (frontier.length) {
        for (const paraId of childrenOf.get(frontier.pop()!) ?? []) {
          if (subtree.has(paraId)) throw new Error('Word comment thread cycle in the catalog')
          subtree.add(paraId)
          frontier.push(paraId)
          if (subtree.size > 1000) throw new Error('Word comment thread chain budget exceeded')
        }
      }
      if (subtree.has(parent.thread.paraId)) {
        throw new Error('Word comment reanchoring would create a thread cycle')
      }
      const byParaId = new Map(afterAnnotations.comments.map(comment => [comment.thread?.paraId, comment]))
      const seen = new Set<string>(subtree)
      let cursor: string | null = parent.thread.paraId
      while (cursor !== null) {
        if (seen.has(cursor)) throw new Error('Word comment reanchoring would create a thread cycle')
        const ancestor = byParaId.get(cursor)
        if (!ancestor?.thread) throw new Error('Word comment reanchoring requires a captured parent chain')
        seen.add(cursor)
        cursor = ancestor.thread.paraIdParent
      }
      reply.thread = { ...reply.thread, paraIdParent: parent.thread.paraId }
      break
    }
    case 'comment-delete': {
      const index = afterAnnotations.comments.findIndex(comment => comment.id === operation.id)
      if (index === -1) throw new Error('Word catalog operation targets an unknown comment')
      afterAnnotations.comments.splice(index, 1)
      break
    }
    case 'comment-text': {
      const comment = findComment(afterAnnotations, operation.id)
      if (comment.text !== operation.text) {
        // The flat rewrite re-renders the definition from text alone; the
        // previous canonical body no longer describes it, so the after-model
        // carries no body claim and the reprojected reimport recaptures it.
        comment.body = null
      }
      comment.text = operation.text
      break
    }
    case 'comment-body': {
      // Rich body replacement: the definition is re-rendered from the typed
      // model beside the catalog, and the flat projection is what the
      // reprojected catalog will carry. Whether the captured body is modeled
      // at all is proven against the verified source bytes by the bridge.
      const comment = findComment(afterAnnotations, operation.id)
      if (comment.sourceId === null) throw new Error('Word comment body edit requires a source-bound comment')
      commentBodyEdits.set(operation.id, operation.body)
      comment.text = flattenWordCommentBody(operation.body)
      // The after-model carries the requested body as its canonical claim;
      // source-owned paragraph wrappers are re-attached by the bridge.
      comment.body = operation.body
      break
    }
    case 'comment-move': {
      findComment(afterAnnotations, operation.id).anchors = [operation.anchor]
      break
    }
    case 'comment-move-range': {
      findComment(afterAnnotations, operation.id).anchors =
        commentAnchorsForRange(documentXmlOf(), blockIds, operation)
      break
    }
    case 'comment-status': {
      // Modern-comment resolve/reopen: the bridge verifies the captured
      // thread linkage and rewrites `w15:done` byte-precisely; the model
      // mirrors both the status and the thread's done flag so the reprojected
      // reimport matches exactly.
      const comment = findComment(afterAnnotations, operation.id)
      if (!comment.thread && operation.status === 'resolved') {
        if (comment.sourceId === null || !comment.editableBody) {
          throw new Error('Classic comment resolution requires a source-bound plain comment')
        }
        const commentsName = resolveCommentsPartName(parts)
        const commentsXml = commentsName ? parts.find(part => part.name === commentsName)!.data.toString() : null
        if (!commentsXml) throw new Error('Word comments part is missing')
        const classic = classicCommentParaId(commentsXml, comment.sourceId)
        if (!classic.paraId && !classic.allocatable) {
          throw new Error('Classic comment resolution requires a single-paragraph thread identity')
        }
        const extendedName = resolveCommentsExtendedPartName(parts)
        const extendedXml = extendedName ? parts.find(part => part.name === extendedName)!.data.toString() : null
        const paraId = classic.paraId ?? nextCommentParaId(commentsXml, extendedXml, documentXmlOf())
        comment.thread = { paraId, paraIdParent: null, done: false }
      }
      comment.status = operation.status
      if (comment.thread) comment.thread = { ...comment.thread, done: operation.status === 'resolved' }
      break
    }
    case 'revision-resolve': {
      const revision = afterAnnotations.revisions.find(entry => entry.id === operation.id)
      if (!revision) throw new Error('Word catalog operation targets an unknown revision')
      revision.state = operation.action === 'accept' ? 'accepted' : 'rejected'
      if (revision.pairedSourceId) {
        const paired = afterAnnotations.revisions.find(entry => entry.sourceId === revision.pairedSourceId)
        if (!paired || paired.pairedSourceId !== revision.sourceId || paired.readOnly) throw new Error('Move pair lost its source correspondence')
        paired.state = revision.state
      }
      break
    }
    case 'field-cache': {
      if (operation.scope.scope === 'body') {
        if (!afterFields) throw new Error('Word field operation requires a trusted field baseline')
        const field = afterFields.fields.find(entry => entry.id === operation.id)
        if (!field) throw new Error('Word catalog operation targets an unknown field')
        field.cached = operation.cached
      } else {
        const story = afterStories.find(entry => sameScope(entry.scope, operation.scope))
        if (!story) throw new Error('Word field operation targets an untrusted story scope')
        const field = story.fields.fields.find(entry => entry.id === operation.id)
        if (!field) throw new Error('Word catalog operation targets an unknown story field')
        field.cached = operation.cached
      }
      break
    }
  }

  const result = applyWordCatalogEdits({
    parts: sourceParts, blockIds,
    beforeAnnotations: annotations, afterAnnotations,
    ...(fields && afterFields ? { beforeFields: fields, afterFields } : {}),
    ...(createdCommentBodies.size ? { createdCommentBodies } : {}),
    ...(commentBodyEdits.size ? { commentBodyEdits } : {}),
    storyFields: storyFields.map((story, index) => ({
      scope: story.scope, blockIds: story.blockIds,
      before: story.fields, after: afterStories[index].fields
    }))
  })
  return { parts: result.parts, receipt: result.receipt, authoredCitation }
}

// ─── Candidate target reprojection ───

/**
 * Re-import the catalogs from the candidate parts and rebind stable canonical
 * identities through the exact sourceId mapping (baseline plus receipt).
 * Resolved revisions disappear from the catalog; untouched comments,
 * revisions and fields keep both their canonical identities and their
 * captured source identities/marks.
 */
export function reprojectWordCatalogTarget(
  parts: OoxmlZipPart[], blockIds: string[],
  baseline: WordCatalogBaseline, receipt: WordCatalogReceipt
): WordCatalogTargetSnapshot {
  const documentXml = parts.find(part => part.name === 'word/document.xml')!.data.toString('utf8')
  const commentsPartName = resolveCommentsPartName(parts)
  const commentsPart = commentsPartName ? parts.find(part => part.name === commentsPartName) : undefined
  const extendedPartName = resolveCommentsExtendedPartName(parts)
  const extendedPart = extendedPartName ? parts.find(part => part.name === extendedPartName) : undefined
  const reimported = importWordAnnotations(
    documentXml, commentsPart?.data.toString('utf8') ?? null, blockIds,
    extendedPart?.data.toString('utf8') ?? null)
  const commentIds = new Map<string, string>()
  for (const comment of baseline.annotations.comments) {
    if (comment.sourceId !== null) commentIds.set(comment.sourceId, comment.id)
  }
  for (const created of receipt.createdComments) commentIds.set(created.sourceId, created.id)
  for (const comment of reimported.comments) {
    if (comment.sourceId !== null && commentIds.has(comment.sourceId)) comment.id = commentIds.get(comment.sourceId)!
  }
  const revisionIds = new Map<string, string>()
  for (const revision of baseline.annotations.revisions) {
    if (revision.sourceId !== null) revisionIds.set(revision.sourceId, revision.id)
  }
  for (const created of receipt.createdRevisions) revisionIds.set(created.sourceId, created.id)
  for (const revision of reimported.revisions) {
    if (revision.sourceId !== null && revisionIds.has(revision.sourceId)) revision.id = revisionIds.get(revision.sourceId)!
  }
  // Authored tracked changes must round-trip exactly to the requested
  // anchors under the allocated source identity — proven by the reimport.
  for (const created of receipt.createdRevisions) {
    const revision = reimported.revisions.find(entry => entry.id === created.id)
    if (!revision || revision.state !== 'pending' ||
        stableStringify(revision.anchors) !== stableStringify(created.anchors)) {
      throw new Error('Word revision creation reprojection mismatch')
    }
  }
  // Created and moved comment ranges must round-trip exactly to the requested
  // anchors: the source-bound range is proven by the reimport, never assumed.
  for (const created of receipt.createdComments) {
    const comment = reimported.comments.find(entry => entry.id === created.id)
    if (!comment || stableStringify(comment.anchors) !== stableStringify(created.anchors)) {
      throw new Error('Word comment creation reprojection mismatch')
    }
    // Replies additionally prove the captured parent linkage round-trips.
    if (created.thread && stableStringify(comment.thread ?? null) !== stableStringify(created.thread)) {
      throw new Error('Word comment reply reprojection mismatch')
    }
  }
  for (const moved of receipt.movedComments) {
    const comment = reimported.comments.find(entry => entry.id === moved.id)
    if (!comment || stableStringify(comment.anchors) !== stableStringify(moved.anchors)) {
      throw new Error('Word comment range reprojection mismatch')
    }
  }
  // Reanchored replies must reimport with exactly the requested parent linkage:
  // the byte-precise `w15:paraIdParent` round-trip is proven, never assumed.
  for (const reanchored of receipt.reanchoredComments) {
    const comment = reimported.comments.find(entry => entry.id === reanchored.id)
    if (!comment || comment.thread?.paraId !== reanchored.paraId ||
        comment.thread?.paraIdParent !== reanchored.paraIdParent) {
      throw new Error('Word comment reanchoring reprojection mismatch')
    }
  }
  // Resolved/reopened comments must reimport with exactly the requested
  // status: the w15:done round-trip is proven by the reimport, never assumed.
  for (const resolved of receipt.resolvedComments) {
    const comment = reimported.comments.find(entry => entry.id === resolved.id)
    if (!comment || comment.status !== resolved.status) {
      throw new Error('Word comment status reprojection mismatch')
    }
  }
  const annotations: WordAnnotations = { version: 1, comments: reimported.comments, revisions: reimported.revisions }
  if (!isWordAnnotations(annotations)) throw new Error('Reprojected Word annotations failed validation')

  let fields: WordFields | undefined
  if (baseline.fields) {
    fields = importWordFields(documentXml, blockIds)
    if (!isWordFields(fields)) throw new Error('Reprojected Word fields failed validation')
  }
  const storyFields = (baseline.storyFields ?? []).map(story => {
    const xml = parts.find(part => part.name === (story.scope as { partName?: string }).partName)
    if (!xml) throw new Error(`Word story part missing after reprojection`)
    const reimportedStory = importWordStoryFields(xml.data.toString('utf8'), story.blockIds)
    if (!isWordFields(reimportedStory)) throw new Error('Reprojected Word story fields failed validation')
    return { scope: story.scope, blockIds: story.blockIds, fields: reimportedStory }
  })
  return { annotations, fields, storyFields: storyFields.length ? storyFields : undefined }
}

// ─── Plan sealing and acknowledgement ───

const planDigest = (plan: unknown): string => sha256(stableStringify(plan))

/**
 * Prepare one typed catalog operation against verified source bytes and the
 * trusted canonical baseline. Returns the sealed plan, the candidate canonical
 * target snapshot and the candidate package parts. Nothing is published and
 * no model is mutated; publication requires `acknowledgeWordCatalogPreparation`.
 */
export function prepareWordCatalogChange(input: WordCatalogPreparationInput): WordCatalogPreparedChange {
  if (!input || typeof input !== 'object') throw new Error('Invalid Word catalog preparation input')
  if (typeof input.documentId !== 'string' || !/^[a-zA-Z0-9_-]{1,128}$/.test(input.documentId)) {
    throw new Error('Invalid Word document identity')
  }
  if (!Number.isSafeInteger(input.sequence) || input.sequence < 1) throw new Error('Invalid Word journal sequence')
  if (typeof input.nonce !== 'string' || !/^[a-zA-Z0-9_-]{8,64}$/.test(input.nonce)) {
    throw new Error('Invalid Word preparation nonce')
  }
  if (!/^[a-f0-9]{64}$/.test(input.sourcePackageHash) || !/^[a-f0-9]{64}$/.test(input.modelHash)) {
    throw new Error('Invalid Word preparation hashes')
  }
  if (!isWordAnnotations(input.baseline?.annotations)) throw new Error('Invalid Word annotation baseline')
  if (input.baseline.fields !== undefined && !isWordFields(input.baseline.fields)) {
    throw new Error('Invalid Word field baseline')
  }
  for (const story of input.baseline.storyFields ?? []) {
    if (!isWordFieldScope(story.scope) || story.scope.scope !== 'story' || !isWordFields(story.fields)) {
      throw new Error('Invalid Word story field baseline')
    }
  }
  if (!isWordCatalogOperation(input.operation)) throw new Error('Invalid Word catalog operation')

  // Stale-source and stale-model guards: refuse before planning anything.
  if (wordCatalogPartsDigest(input.parts) !== input.sourcePackageHash) {
    throw new Error('Stale Word source package: hash mismatch')
  }
  if (wordCatalogBaselineDigest(input.baseline) !== input.modelHash) {
    throw new Error('Stale Word canonical baseline: model hash mismatch')
  }

  const { parts, receipt, authoredCitation } =
    applyWordCatalogOperation(input.parts, input.blockIds, input.baseline, input.operation)
  const target = reprojectWordCatalogTarget(parts, input.blockIds, input.baseline, receipt)
  const targetModelHash = wordCatalogBaselineDigest({
    annotations: target.annotations, fields: target.fields, storyFields: target.storyFields
  })
  const targetPackageHash = wordCatalogPartsDigest(parts)

  const rebindings: WordCatalogPartRebinding[] = parts.map(part => {
    const original = input.parts.find(entry => entry.name === part.name)
    const afterHash = sha256(part.data)
    if (!original) return { name: part.name, change: 'added', beforeHash: null, afterHash }
    if (original.data.equals(part.data)) {
      return { name: part.name, change: 'unchanged', beforeHash: afterHash, afterHash }
    }
    return { name: part.name, change: 'changed', beforeHash: sha256(original.data), afterHash }
  })

  const core: Omit<WordCatalogPreparationPlan, 'digest'> = {
    format: WORD_CATALOG_PREPARATION_FORMAT,
    version: WORD_CATALOG_PREPARATION_VERSION,
    documentId: input.documentId,
    sequence: input.sequence,
    nonce: input.nonce,
    sourcePackageHash: input.sourcePackageHash,
    modelHash: input.modelHash,
    targetPackageHash,
    targetModelHash,
    operation: input.operation,
    createdComments: receipt.createdComments.map(({ id, sourceId, thread }) => ({ id, sourceId,
      ...(thread !== undefined ? { thread } : {}) })),
    removedComments: receipt.removedComments.map(({ id, sourceId }) => ({ id, sourceId })),
    movedComments: receipt.movedComments.map(({ id, sourceId }) => ({ id, sourceId })),
    reanchoredComments: receipt.reanchoredComments.map(({ id, sourceId, paraId, paraIdParent }) =>
      ({ id, sourceId, paraId, paraIdParent })),
    ...(receipt.bootstrappedThreads.length ? {
      bootstrappedThreads: receipt.bootstrappedThreads.map(({ id, sourceId, paraId }) => ({ id, sourceId, paraId }))
    } : {}),
    resolvedComments: receipt.resolvedComments,
    createdRevisions: receipt.createdRevisions.map(({ id, sourceId }) => ({ id, sourceId })),
    resolvedRevisions: receipt.resolvedRevisions,
    refreshedFields: receipt.refreshedFields,
    authoredCitation,
    touchedBlockIds: receipt.touchedBlockIds,
    changedParts: receipt.changedParts,
    rebindings,
    bodyChanged: receipt.bodyChanged,
    bodyModelPreserved: receipt.bodyModelPreserved,
    requiresModelReprojection: receipt.requiresModelReprojection,
    rebindOnly: receipt.rebindOnly
  }
  const plan: WordCatalogPreparationPlan = { ...core, digest: planDigest(core) }
  if (!isWordCatalogPreparationPlan(plan)) throw new Error('Word catalog preparation plan failed validation')
  return { plan, target, parts }
}

/**
 * Acknowledge a sealed plan before package publication. Every guard is
 * fail-closed and pure: digest integrity, document identity, source
 * staleness, acknowledged target equality (the editor must commit to exactly
 * the prepared target — no hidden package edits behind an unchanged model)
 * and the monotonic sequence replay guard. Returns the validated plan.
 */
export function acknowledgeWordCatalogPreparation(
  plan: unknown, ack: WordCatalogAckInput
): WordCatalogPreparationPlan {
  if (!isWordCatalogPreparationPlan(plan)) throw new Error('Invalid Word catalog preparation plan')
  if (!ack || typeof ack !== 'object') throw new Error('Invalid Word catalog acknowledgement')
  const { digest, ...core } = plan
  if (planDigest(core) !== digest) throw new Error('Word catalog preparation plan digest mismatch')
  if (!/^[a-f0-9]{64}$/.test(ack.currentPackageHash) || !/^[a-f0-9]{64}$/.test(ack.currentModelHash) ||
      !/^[a-f0-9]{64}$/.test(ack.acknowledgedPackageHash) || !/^[a-f0-9]{64}$/.test(ack.acknowledgedModelHash)) {
    throw new Error('Invalid Word catalog acknowledgement hashes')
  }
  if (ack.documentId !== plan.documentId) throw new Error('Word catalog preparation document mismatch')
  // Stale guards: the world must not have moved since preparation.
  if (ack.currentPackageHash !== plan.sourcePackageHash) {
    throw new Error('Stale Word catalog preparation: package changed')
  }
  if (ack.currentModelHash !== plan.modelHash) {
    throw new Error('Stale Word catalog preparation: model changed')
  }
  // Exact-target guard: the acknowledged post-publication hashes must be the
  // prepared candidate's hashes; no other package or model may be committed.
  if (ack.acknowledgedPackageHash !== plan.targetPackageHash ||
      ack.acknowledgedModelHash !== plan.targetModelHash) {
    throw new Error('Word catalog acknowledgement does not match the prepared target')
  }
  // Replay/repeat guard: strict monotonic sequence and exact echo.
  if (!Number.isSafeInteger(ack.sequence) || !Number.isSafeInteger(ack.lastAcceptedSequence)) {
    throw new Error('Invalid Word catalog acknowledgement sequence')
  }
  if (ack.sequence !== plan.sequence || plan.sequence <= ack.lastAcceptedSequence) {
    throw new Error('Word catalog preparation replayed or out of order')
  }
  return plan
}

// ─── Full canonical source-model reprojection (main-ready prepare/ack) ───

type CanonNode = {
  type: string
  attrs?: Record<string, unknown>
  text?: string
  marks?: unknown[]
  content?: CanonNode[]
}

const HASH_RE = /^[a-f0-9]{64}$/
const modelJsonHash = (model: unknown): string => sha256(JSON.stringify(model))

/** Deep clone via JSON with every `attrs.blockId` removed (identity-free comparison). */
const stripNodeIds = (value: unknown): unknown => {
  if (value === null || typeof value !== 'object') return value
  if (Array.isArray(value)) return value.map(stripNodeIds)
  const out: Record<string, unknown> = {}
  for (const [key, entry] of Object.entries(value as Record<string, unknown>)) {
    if (key === 'blockId') continue
    out[key] = stripNodeIds(entry)
  }
  return out
}

const sameStripped = (a: unknown, b: unknown): boolean =>
  stableStringify(stripNodeIds(a)) === stableStringify(stripNodeIds(b))

/** Collect every `attrs.blockId` in a subtree. */
function collectNodeIds(node: CanonNode, into: Set<string>): void {
  const id = node.attrs?.blockId
  if (typeof id === 'string') into.add(id)
  for (const child of node.content ?? []) collectNodeIds(child, into)
}

/** Rebind baseline identities onto a semantically identical candidate subtree. */
function copySubtreeIds(baseline: CanonNode, candidate: CanonNode): CanonNode {
  const out: CanonNode = { ...candidate, content: undefined }
  if (candidate.attrs || baseline.attrs) {
    out.attrs = { ...(candidate.attrs ?? {}) }
    if (baseline.attrs?.blockId !== undefined) out.attrs.blockId = baseline.attrs.blockId
  }
  const bChildren = baseline.content ?? []
  const cChildren = candidate.content ?? []
  if (bChildren.length !== cChildren.length) throw new Error('Word canonical reprojection structure mismatch')
  out.content = cChildren.map((child, index) => {
    const before = bChildren[index]
    if (before.type !== child.type) throw new Error('Word canonical reprojection structure mismatch')
    return copySubtreeIds(before, child)
  })
  if (!out.content.length) delete out.content
  return out
}

/**
 * Rekey one top-level or nested node pair. Untouched nodes must be
 * semantically identical modulo identities; touched nodes accept the
 * candidate's new semantics (resolved revision text, refreshed opaque
 * checksums/labels, a paragraph turning into a preserved carrier after field
 * authoring) while keeping the stable baseline `blockId`. Only genuinely new
 * candidate nodes keep freshly allocated identities.
 */
function rekeyNode(
  baseline: CanonNode, candidate: CanonNode, touched: ReadonlySet<string>, fresh: Set<string>
): CanonNode {
  const baselineId = baseline.attrs?.blockId as string | undefined
  if (baseline.attrs?.wordBlock !== undefined || candidate.attrs?.wordBlock !== undefined) {
    if (baseline.attrs?.wordBlock !== candidate.attrs?.wordBlock) {
      throw new Error('Word canonical block source reference changed during reprojection')
    }
  }
  const isTouched = baselineId !== undefined && touched.has(baselineId)
  if (!isTouched) {
    if (baseline.type !== candidate.type || !sameStripped(baseline, candidate)) {
      throw new Error('Untouched canonical node changed during Word reprojection')
    }
    return copySubtreeIds(baseline, candidate)
  }
  // Touched node: candidate semantics win; the stable identity stays.
  const out: CanonNode = { ...candidate, content: undefined }
  if (candidate.attrs || baseline.attrs) {
    out.attrs = { ...(candidate.attrs ?? {}) }
    if (baselineId !== undefined) out.attrs.blockId = baselineId
  }
  const bChildren = baseline.content ?? []
  const cChildren = candidate.content ?? []
  // A structural resolution (a table row or cell removed by accept/reject)
  // changes how many children the touched block has. Index pairing would then
  // bind every following node to the wrong baseline identity, so survivors are
  // paired to their own baseline node by semantic identity instead — and a
  // candidate node that matches no baseline node refuses rather than silently
  // becoming a "new" node.
  const structural = bChildren.length !== cChildren.length
  const consumed = new Set<number>()
  out.content = cChildren.map((child, index) => {
    const childId = child.attrs?.blockId as string | undefined
    let before = bChildren[index]
    if (structural && childId !== undefined) {
      const match = bChildren.findIndex((entry, position) => !consumed.has(position) &&
        entry.type === child.type && sameStripped(entry, child))
      if (match === -1) {
        throw new Error('Word canonical structural reprojection could not match a nested block to the baseline')
      }
      consumed.add(match)
      before = bChildren[match]
    }
    if (before && before.type === child.type && childId !== undefined &&
        before.attrs?.blockId !== undefined) {
      return rekeyNode(before, child, touched, fresh)
    }
    if (childId !== undefined) {
      // No baseline counterpart: a genuinely new node keeps its fresh id.
      collectNodeIds(child, fresh)
    }
    return child
  })
  if (!out.content.length) delete out.content
  return out
}

/** Merge story bindings: referenced stories take fresh checksums with rekeyed
 *  story-model identities; authored model-owned stories are preserved verbatim. */
function mergeStoryBindings(
  baseline: WordStories | undefined, candidate: WordStories | undefined
): WordStories | undefined {
  if (!baseline && !candidate) return undefined
  if (!baseline || !candidate || baseline.version !== candidate.version ||
      baseline.evenAndOddHeaders !== candidate.evenAndOddHeaders) {
    throw new Error('Word story bindings changed during reprojection')
  }
  const remaining = new Map(candidate.stories.filter(story => story.partName)
    .map(story => [story.partName as string, story]))
  const stories: WordStory[] = baseline.stories.map(story => {
    if (!story.partName) return structuredClone(story) // authored, model-owned: preserved
    const fresh = remaining.get(story.partName)
    if (!fresh) throw new Error('Word story binding missing after reprojection')
    remaining.delete(story.partName)
    if (fresh.kind !== story.kind || fresh.variant !== story.variant) {
      throw new Error('Word story identity changed during reprojection')
    }
    let model = fresh.model
    if (story.model || fresh.model) {
      if (!story.model || !fresh.model || !sameStripped(story.model, fresh.model)) {
        throw new Error('Word story model changed during catalog reprojection')
      }
      const beforeParagraphs = (story.model.content ?? []) as CanonNode[]
      const afterParagraphs = (fresh.model.content ?? []) as CanonNode[]
      model = { ...fresh.model, content: afterParagraphs.map((paragraph, index) =>
        copySubtreeIds(beforeParagraphs[index], paragraph)) }
    }
    return { ...fresh, model }
  })
  if (remaining.size) throw new Error('Word story binding added during reprojection')
  return { ...candidate, stories }
}

/** Physical body blocks are the content prefix carrying `wordBlock` source references. */
function physicalSplit(content: CanonNode[]): { physical: CanonNode[]; notes: CanonNode[] } {
  const index = content.findIndex(node => node.attrs?.wordBlock === undefined ||
    node.type === 'footnoteContent' || node.type === 'wordNoteBody')
  const physical = index === -1 ? content : content.slice(0, index)
  const notes = index === -1 ? [] : content.slice(index)
  physical.forEach((node, position) => {
    if (node.attrs?.wordBlock !== position) throw new Error('Word canonical block order mismatch')
  })
  return { physical, notes }
}

export interface WordCanonicalPreparationInput {
  documentId: string
  sequence: number
  /** Main-issued nonce; the ack must echo it back exactly. */
  nonce: string
  /** Verified current source package ZIP bytes (never a path). */
  sourceBytes: Buffer
  /** Exact accepted canonical model bound to `sourceBytes`. */
  baselineModel: Record<string, unknown>
  /** sha256 of the exact source ZIP bytes (stale-source guard). */
  expectedPackageHash: string
  /** sha256 of `JSON.stringify(baselineModel)` (stale-model guard). */
  expectedModelHash: string
  operation: WordCatalogOperation
}

export interface WordCanonicalPreparedChange {
  plan: WordCanonicalCatalogPlan
  /** Full exact canonical target model with stable identities rebound. */
  targetModel: Record<string, unknown>
  /** Candidate package ZIP bytes (publish only after a successful ack). */
  candidateBytes: Buffer
  /** Candidate parts (unchanged entries are the source's buffer objects). */
  candidateParts: OoxmlZipPart[]
  /** Reprojected catalog target (bound by `plan.targetCatalogDigest`). */
  catalogs: WordCatalogTargetSnapshot
}

export interface WordCanonicalAckInput {
  documentId: string
  /** sha256 of the current source ZIP bytes at ack time. */
  currentPackageHash: string
  /** sha256 of the current accepted model JSON at ack time. */
  currentModelHash: string
  acknowledgedPackageHash: string
  acknowledgedModelHash: string
  sequence: number
  /** Last accepted journal sequence held by the main process. */
  lastAcceptedSequence: number
  /** The main-issued nonce this ack answers; renderer-supplied nonces are ignored. */
  expectedNonce: string
}

/** Trusted story catalog baselines derived from verified bytes + story model ids. */
function deriveStoryBaselines(parts: readonly OoxmlZipPart[], stories: WordStories | undefined): WordStoryBaseline[] {
  const baselines: WordStoryBaseline[] = []
  for (const story of stories?.stories ?? []) {
    if (!story.partName) continue // authored model-owned story: no package scope
    const part = parts.find(entry => entry.name === story.partName)
    if (!part) throw new Error(`Word story part missing from source package: ${story.partName}`)
    if (story.checksum !== `sha256:${sha256(part.data)}`) {
      throw new Error('Word story checksum does not match the verified source bytes')
    }
    let blockIds: string[]
    if (story.model) {
      const paragraphs = (story.model.content ?? []) as CanonNode[]
      if (paragraphs.some(paragraph => paragraph.type !== 'paragraph' ||
          typeof paragraph.attrs?.blockId !== 'string')) {
        throw new Error('Word story model does not carry trusted block identities')
      }
      blockIds = paragraphs.map(paragraph => String(paragraph.attrs!.blockId))
    } else {
      // Source-bound story without an editable model (e.g. it carries fields):
      // deterministic physical block labels, verified against the verified
      // story bytes below. They never persist into the canonical model.
      const xml = part.data.toString('utf8')
      const parsed = parseXml(xml)
      const root = parsed.children.find(node => node.type === 'tag')
      if (!root) throw new Error('Invalid Word story part')
      const blockCount = children(root).filter(node =>
        (name(node) || node.type === 'comment') && name(node) !== 'w:sectPr').length
      blockIds = Array.from({ length: blockCount }, (_, index) =>
        `story-${story.kind}-${story.variant}-block-${index + 1}`)
    }
    baselines.push({
      scope: { scope: 'story', kind: story.kind, variant: story.variant, partName: story.partName },
      blockIds,
      fields: importWordStoryFields(part.data.toString('utf8'), blockIds)
    })
  }
  return baselines
}

/** Catalog baseline extracted from the trusted full canonical model. */
function canonicalCatalogBaseline(
  model: Record<string, unknown>, parts: readonly OoxmlZipPart[]
): WordCatalogBaseline {
  const attrs = (model.attrs ?? {}) as Record<string, unknown>
  const annotations = attrs.wordAnnotations == null
    ? emptyWordAnnotations() : attrs.wordAnnotations
  if (!isWordAnnotations(annotations)) throw new Error('Invalid Word annotation baseline in canonical model')
  let fields: WordFields | undefined
  if (attrs.wordFields != null) {
    if (!isWordFields(attrs.wordFields)) throw new Error('Invalid Word field baseline in canonical model')
    fields = attrs.wordFields
  }
  let stories: WordStories | undefined
  if (attrs.wordStories != null) {
    if (!isWordRichStories(attrs.wordStories)) throw new Error('Invalid Word stories in canonical model')
    stories = attrs.wordStories
  }
  return { annotations, fields, storyFields: deriveStoryBaselines(parts, stories) }
}

/**
 * Authoritative full-model preparation: verifies the raw source ZIP hash and
 * the exact accepted-model hash, applies the typed operation through the
 * catalog bridge, re-imports the candidate package via the central read-only
 * `importWordFidelity`, rekeys every unchanged canonical identity through the
 * trusted physical/tree correspondence, and seals a plan with distinct raw
 * ZIP, sorted-parts, model and catalog digests. Pure: `sourceBytes` and
 * `baselineModel` are never mutated and nothing is published.
 */
export function prepareCanonicalWordCatalogChange(
  input: WordCanonicalPreparationInput
): WordCanonicalPreparedChange {
  if (!input || typeof input !== 'object') throw new Error('Invalid Word canonical preparation input')
  if (typeof input.documentId !== 'string' || !/^[a-zA-Z0-9_-]{1,128}$/.test(input.documentId)) {
    throw new Error('Invalid Word document identity')
  }
  if (!Number.isSafeInteger(input.sequence) || input.sequence < 1) throw new Error('Invalid Word journal sequence')
  if (typeof input.nonce !== 'string' || !/^[a-zA-Z0-9_-]{8,64}$/.test(input.nonce)) {
    throw new Error('Invalid Word preparation nonce')
  }
  if (!Buffer.isBuffer(input.sourceBytes) || !input.sourceBytes.length) {
    throw new Error('Invalid Word source package bytes')
  }
  if (!HASH_RE.test(input.expectedPackageHash) || !HASH_RE.test(input.expectedModelHash)) {
    throw new Error('Invalid Word canonical preparation hashes')
  }
  if (!isWordCatalogOperation(input.operation)) throw new Error('Invalid Word catalog operation')
  if (!input.baselineModel || typeof input.baselineModel !== 'object' ||
      Array.isArray(input.baselineModel) || input.baselineModel.type !== 'doc' ||
      !Array.isArray(input.baselineModel.content)) {
    throw new Error('Invalid Word canonical baseline model')
  }

  // Stale guards on the exact source bytes and the exact accepted model JSON.
  const sourcePackageHash = sha256(input.sourceBytes)
  if (sourcePackageHash !== input.expectedPackageHash) {
    throw new Error('Stale Word source package: hash mismatch')
  }
  const baselineJson = JSON.stringify(input.baselineModel)
  const modelHash = sha256(baselineJson)
  if (modelHash !== input.expectedModelHash) {
    throw new Error('Stale Word canonical model: hash mismatch')
  }
  const baselineModel = JSON.parse(baselineJson) as Record<string, unknown>

  const sourceParts = readZipParts(input.sourceBytes)
  if (!sourceParts.some(part => part.name === 'word/document.xml')) {
    throw new Error('Word package part missing: word/document.xml')
  }
  const sourcePartsDigest = wordCatalogPartsDigest(sourceParts)

  // Trusted correspondence: the accepted model must equal a fresh import of
  // the exact source bytes modulo node identities and the catalog attrs
  // (catalog canonical ids are verified separately by the bridge).
  const sourceImport = importWordFidelity(input.sourceBytes)
  const stripCatalogs = (model: Record<string, unknown>): unknown => {
    // Catalog attrs are verified through the bridge (canonical id mapping);
    // schema-defaulted null attrs are equivalent to absent ones.
    const attrs = Object.fromEntries(
      Object.entries((model.attrs ?? {}) as Record<string, unknown>)
        .filter(([key, value]) => value !== null &&
          !['wordAnnotations', 'wordFields'].includes(key)))
    return stripNodeIds({ ...model, attrs })
  }
  if (stableStringify(stripCatalogs(baselineModel)) !== stableStringify(stripCatalogs(sourceImport))) {
    throw new Error('Word canonical baseline model does not match the source bytes')
  }

  const baselineContent = baselineModel.content as CanonNode[]
  const { physical, notes } = physicalSplit(baselineContent)
  const blockIds = physical.map(node => String(node.attrs!.blockId))
  if (blockIds.some(id => !/^[a-zA-Z0-9_-]{1,128}$/.test(id)) || new Set(blockIds).size !== blockIds.length) {
    throw new Error('Word canonical baseline carries invalid block identities')
  }
  const baselineCatalogs = canonicalCatalogBaseline(baselineModel, sourceParts)
  const catalogDigest = wordCatalogBaselineDigest(baselineCatalogs)

  const applied = applyWordCatalogOperation(sourceParts, blockIds, baselineCatalogs, input.operation)
  // Rebind the trusted block list onto the candidate package: a proven
  // paragraph-mark merge absorbs the following sibling, so its block
  // identity leaves the top-level list.
  const mergedAway = new Set(applied.receipt.removedBlockIds)
  const candidateBlockIds = mergedAway.size ? blockIds.filter(id => !mergedAway.has(id)) : blockIds
  if (mergedAway.size && candidateBlockIds.length === 0) {
    throw new Error('Word paragraph-mark merge removed every body block')
  }
  const catalogs = reprojectWordCatalogTarget(applied.parts, candidateBlockIds, baselineCatalogs, applied.receipt)

  // Round-trip through real ZIP bytes and the central read-only importer.
  const candidateBytes = writeZipParts(applied.parts)
  const candidateModel = importWordFidelity(candidateBytes)
  const candidateContent = candidateModel.content as CanonNode[]
  const candidateSplit = physicalSplit(candidateContent)
  if (candidateSplit.physical.length !== physical.length - mergedAway.size ||
      candidateSplit.notes.length !== notes.length) {
    throw new Error('Word canonical block count changed during reprojection')
  }

  const touched = new Set(applied.receipt.touchedBlockIds)
  const fresh = new Set<string>()
  // Skip merged-away baseline blocks; the surviving order must align
  // one-to-one with the candidate content.
  const content: CanonNode[] = []
  let candidateIndex = 0
  for (const baselineNode of baselineContent) {
    const baselineId = String((baselineNode.attrs ?? {}).blockId ?? '')
    if (mergedAway.has(baselineId)) continue
    const candidateNode = candidateContent[candidateIndex++]
    if (!candidateNode) throw new Error('Word canonical block count changed during reprojection')
    content.push(rekeyNode(baselineNode, candidateNode, touched, fresh))
  }
  if (candidateIndex !== candidateContent.length) {
    throw new Error('Word canonical block count changed during reprojection')
  }
  const rekeyed = new Set<string>()
  content.forEach(node => collectNodeIds(node, rekeyed))
  fresh.forEach(id => rekeyed.delete(id))

  // Only a captured section revision can advance section/page geometry.
  // The candidate values above come from the verified candidate package.
  const baselineAttrs = (baselineModel.attrs ?? {}) as Record<string, unknown>
  const candidateAttrs = { ...((candidateModel.attrs ?? {}) as Record<string, unknown>) }
  const operation = input.operation
  const sectionResolution = operation.op === 'revision-resolve' &&
    baselineCatalogs.annotations?.revisions.some(revision =>
      revision.id === operation.id && revision.kind === 'section-format' &&
      revision.state === 'pending' && !revision.readOnly)
  for (const key of ['wordPageLayout', 'wordSections', 'wordStyles', 'wordBodyTabDefaults', 'wordBodyTabDecimalProfile', 'wordNotes'] as const) {
    if (sectionResolution && (key === 'wordPageLayout' || key === 'wordSections')) continue
    if (JSON.stringify(baselineAttrs[key] ?? null) !== JSON.stringify(candidateAttrs[key] ?? null)) {
      throw new Error(`Word canonical root metadata changed during reprojection: ${key}`)
    }
  }
  const expectedStories = structuredClone(baselineAttrs.wordStories) as WordStories | undefined
  if (input.operation.op === 'field-cache' && input.operation.scope.scope === 'story') {
    const operation = input.operation
    const partName = input.operation.scope.partName
    const catalog = baselineCatalogs.storyFields?.find(entry => sameScope(entry.scope, operation.scope))
    const fieldIndex = catalog?.fields.fields.findIndex(field => field.id === operation.id)
    const expected = expectedStories?.stories.find(story => story.partName === partName)
    let ordinal = 0
    const update = (node: CanonNode): void => {
      if (node.type === 'wordField') {
        if (ordinal === fieldIndex) node.attrs = { ...node.attrs, cached: operation.cached }
        ordinal++
      }
      node.content?.forEach(update)
    }
    if (expected?.model) update(expected.model as CanonNode)
  }
  const stories = mergeStoryBindings(
    expectedStories,
    (candidateAttrs.wordStories ?? undefined) as WordStories | undefined)
  delete candidateAttrs.wordAnnotations
  delete candidateAttrs.wordFields
  delete candidateAttrs.wordStories
  const attrs: Record<string, unknown> = { ...candidateAttrs }
  if (stories) attrs.wordStories = stories
  if (catalogs.annotations.comments.length || catalogs.annotations.revisions.length) {
    attrs.wordAnnotations = catalogs.annotations
  }
  if (catalogs.fields?.fields.length) attrs.wordFields = catalogs.fields
  const targetModel: Record<string, unknown> = canonicalModelJSON({ type: 'doc', attrs, content })

  const targetPackageHash = sha256(candidateBytes)
  const targetPartsDigest = wordCatalogPartsDigest(applied.parts)
  const targetModelHash = modelJsonHash(targetModel)
  const targetCatalogDigest = wordCatalogBaselineDigest({
    annotations: catalogs.annotations, fields: catalogs.fields, storyFields: catalogs.storyFields
  })

  const rebindings: WordCatalogPartRebinding[] = applied.parts.map(part => {
    const original = sourceParts.find(entry => entry.name === part.name)
    const afterHash = sha256(part.data)
    if (!original) return { name: part.name, change: 'added', beforeHash: null, afterHash }
    if (original.data.equals(part.data)) {
      return { name: part.name, change: 'unchanged', beforeHash: afterHash, afterHash }
    }
    return { name: part.name, change: 'changed', beforeHash: sha256(original.data), afterHash }
  })

  const core: Omit<WordCanonicalCatalogPlan, 'digest'> = {
    format: WORD_CANONICAL_PREPARATION_FORMAT,
    version: WORD_CANONICAL_PREPARATION_VERSION,
    documentId: input.documentId,
    sequence: input.sequence,
    nonce: input.nonce,
    sourcePackageHash,
    sourcePartsDigest,
    modelHash,
    catalogDigest,
    targetPackageHash,
    targetPartsDigest,
    targetModelHash,
    targetCatalogDigest,
    operation: input.operation,
    createdComments: applied.receipt.createdComments.map(({ id, sourceId, thread }) => ({ id, sourceId,
      ...(thread !== undefined ? { thread } : {}) })),
    removedComments: applied.receipt.removedComments.map(({ id, sourceId }) => ({ id, sourceId })),
    movedComments: applied.receipt.movedComments.map(({ id, sourceId }) => ({ id, sourceId })),
    reanchoredComments: applied.receipt.reanchoredComments.map(({ id, sourceId, paraId, paraIdParent }) =>
      ({ id, sourceId, paraId, paraIdParent })),
    ...(applied.receipt.bootstrappedThreads.length ? {
      bootstrappedThreads: applied.receipt.bootstrappedThreads.map(({ id, sourceId, paraId }) => ({ id, sourceId, paraId }))
    } : {}),
    resolvedComments: applied.receipt.resolvedComments,
    createdRevisions: applied.receipt.createdRevisions.map(({ id, sourceId }) => ({ id, sourceId })),
    resolvedRevisions: applied.receipt.resolvedRevisions,
    refreshedFields: applied.receipt.refreshedFields,
    authoredCitation: applied.authoredCitation,
    touchedBlockIds: applied.receipt.touchedBlockIds,
    changedParts: applied.receipt.changedParts,
    rebindings,
    rekeyedNodeIds: Array.from(rekeyed).sort(),
    freshNodeIds: Array.from(fresh).sort(),
    bodyChanged: applied.receipt.bodyChanged,
    bodyModelPreserved: applied.receipt.bodyModelPreserved,
    requiresModelReprojection: applied.receipt.requiresModelReprojection,
    rebindOnly: applied.receipt.rebindOnly
  }
  const plan: WordCanonicalCatalogPlan = { ...core, digest: planDigest(core) }
  if (!isWordCanonicalCatalogPlan(plan)) throw new Error('Word canonical preparation plan failed validation')
  return { plan, targetModel, candidateBytes, candidateParts: applied.parts, catalogs }
}

/**
 * Acknowledge a sealed canonical plan before publishing the candidate bytes.
 * Full target hashes (raw ZIP + exact model JSON) must be echoed; the nonce
 * must be the main-issued one; the sequence must exceed the main-held last
 * accepted sequence. Fail-closed on any mismatch.
 */
export function acknowledgeCanonicalWordCatalogPreparation(
  plan: unknown, ack: WordCanonicalAckInput
): WordCanonicalCatalogPlan {
  if (!isWordCanonicalCatalogPlan(plan)) throw new Error('Invalid Word canonical preparation plan')
  if (!ack || typeof ack !== 'object') throw new Error('Invalid Word canonical acknowledgement')
  const { digest, ...core } = plan
  if (planDigest(core) !== digest) throw new Error('Word canonical preparation plan digest mismatch')
  for (const value of [ack.currentPackageHash, ack.currentModelHash,
    ack.acknowledgedPackageHash, ack.acknowledgedModelHash]) {
    if (typeof value !== 'string' || !HASH_RE.test(value)) {
      throw new Error('Invalid Word canonical acknowledgement hashes')
    }
  }
  if (ack.documentId !== plan.documentId) throw new Error('Word canonical preparation document mismatch')
  if (ack.expectedNonce !== plan.nonce) throw new Error('Word canonical preparation nonce mismatch')
  if (ack.currentPackageHash !== plan.sourcePackageHash) {
    throw new Error('Stale Word canonical preparation: package changed')
  }
  if (ack.currentModelHash !== plan.modelHash) {
    throw new Error('Stale Word canonical preparation: model changed')
  }
  if (ack.acknowledgedPackageHash !== plan.targetPackageHash ||
      ack.acknowledgedModelHash !== plan.targetModelHash) {
    throw new Error('Word canonical acknowledgement does not match the prepared target')
  }
  if (!Number.isSafeInteger(ack.sequence) || !Number.isSafeInteger(ack.lastAcceptedSequence)) {
    throw new Error('Invalid Word canonical acknowledgement sequence')
  }
  if (ack.sequence !== plan.sequence || plan.sequence <= ack.lastAcceptedSequence) {
    throw new Error('Word canonical preparation replayed or out of order')
  }
  return plan
}
