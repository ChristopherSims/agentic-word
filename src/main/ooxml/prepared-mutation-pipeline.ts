/**
 * Prepared-mutation pipeline: typed domain request → pinned preparation →
 * native canonical review → acknowledgement → internally staged candidate.
 *
 * The pipeline is the ONLY producer of staged Word candidates. It never
 * touches the user's physical source file, never trusts renderer-supplied
 * nonces/sequences/hashes, and registers a candidate only after the exact
 * full target model was reviewed through the StructuredEditorCoordinator and
 * the live editor receipt re-validated against the target hash.
 */
import { createHash, randomUUID } from 'crypto'
import { readFile } from 'fs/promises'
import { analyzeDocxPackage } from '../ooxml-preservation'
import { readZipParts, writeZipParts } from '../ooxml-zip'
import { exportWordFidelity, importWordFidelity, type WordDerivedPublication } from '../word-fidelity'
import { identityNodeTypes } from '../../shared/block-identities'
import { canonicalModelJSON } from '../canonical-model'
import type { EditorDocumentSnapshot } from '../editor-document-transport'
import type { StructuredEditorCoordinator } from '../structured-editor-coordinator'
import {
  acknowledgeCanonicalWordCatalogPreparation, prepareCanonicalWordCatalogChange
} from './annotation-preparation'
import type { WordCanonicalCatalogPlan } from '../../shared/ooxml-annotations'
import { prepareCanonicalStructuralSectionChange } from './canonical-structural-preparation'
import { prepareStyleAuthoringMutation, prepareStyleCatalogMutation, type PreparedStyleCatalogMutation } from './style-publication'
import { readWordStyleAssets } from './style-assets'
import { refreshBodyTabDerivedMetadata } from './body-tabs-source'
import { capturedStoryFieldBaselines } from './story-field-baselines'
import { prepareWordStoryFieldRequest } from './story-field-preparation'
import { resolveEffectiveParagraphProperties, resolveEffectiveRunProperties } from './style-resolution'
import { readTheme } from './theme'
import { isWordStyleSummary, type WordStyleDisplay } from '../../shared/ooxml-style-metadata'
import { isWordNumbering } from '../../shared/ooxml-numbering'
import type { OoxmlZipPart } from '../ooxml-zip'
import type {
  OoxmlMutationDomainRequest, OoxmlMutationPrepareResult
} from '../../shared/ooxml-mutation'
import { isOoxmlMutationDomainRequest } from '../../shared/ooxml-mutation'
import { isWordMeasuredLayout, type WordMeasuredLayout } from '../../shared/word-measured-layout'
import type { WordStoryFieldOperation } from '../../shared/word-story-fields'
import { PreparedMutationStore } from './prepared-mutation-store'
import { prepareRichStoryMutation } from './rich-story-integration'

const sha256 = (bytes: Buffer | string): string => createHash('sha256').update(bytes).digest('hex')
const modelHashOf = (model: Record<string, unknown>): string => sha256(JSON.stringify(model))

export interface OoxmlMutationPipelineDeps {
  prepared: PreparedMutationStore
  coordinator: Pick<StructuredEditorCoordinator, 'applyPreparedCanonical'>
  readSnapshot: (documentId: string) => Promise<EditorDocumentSnapshot | null>
  /**
   * Main-owned trusted captured baseline for the selected physical source
   * (DocumentStore.capturedWordBaseline). Required whenever the live editor
   * model carries unpublished ordinary edits; without it, materializing the
   * logical source fails closed.
   */
  capturedBaseline?: (physicalPath: string) =>
    { hash: string; baseline: Record<string, unknown>; derived?: WordDerivedPublication } | undefined
  /** Main-owned isolated measurement only. Never populated from request/IPC counts. */
  measureStoryLayout?: (input: {
    documentId: string
    revision: string
    sourceBytes: Buffer
    model: Record<string, unknown>
    operation: WordStoryFieldOperation
  }, signal?: AbortSignal) => Promise<WordMeasuredLayout>
}

// ─── Style target assembly (full immutable baseline wrap) ───────────────────

type CanonNode = { type: string; attrs?: Record<string, unknown>; content?: CanonNode[]; marks?: unknown[]; text?: string }

/**
 * Refresh one paragraph's derived display from the candidate package, exactly
 * mirroring the import-time resolution (docDefaults apply when no style is
 * referenced). Unresolvable chains drop the display, as import does.
 */
function refreshedDisplay(parts: OoxmlZipPart[], styleId: string | null): WordStyleDisplay | undefined {
  try {
    const theme = readTheme(parts)
    const run = resolveEffectiveRunProperties(parts, { styleId, theme })
    const paragraph = resolveEffectiveParagraphProperties(parts, { styleId })
    const display: WordStyleDisplay = { version: 1,
      ...(run.bold !== undefined ? { bold: run.bold } : {}),
      ...(run.italic !== undefined ? { italic: run.italic } : {}),
      ...(run.color ? { color: run.color } : {}),
      ...(run.fontFamily ? { fontFamily: run.fontFamily } : {}),
      ...(run.fontSize !== undefined ? { fontSize: run.fontSize } : {}),
      ...(paragraph.alignment ? { alignment: paragraph.alignment === 'both' ? 'justify' as const : paragraph.alignment as 'left' | 'right' | 'center' } : {}) }
    return Object.keys(display).length > 1 ? display : undefined
  } catch { return undefined }
}

/**
 * Wrap the derived style-mutation target (summary + display + labels) into a
 * FULL baseline canonical model, immutably and BEFORE acceptance: every
 * derived field the mutation affects is refreshed on the clone while block
 * identities stay stable. Nothing is adopted after the accepted hash exists.
 */
function assembleStyleTargetModel(baseline: Record<string, unknown>, candidateParts: OoxmlZipPart[],
  target: PreparedStyleCatalogMutation['target']): Record<string, unknown> {
  const model = structuredClone(baseline)
  const attrs = { ...((model.attrs ?? {}) as Record<string, unknown>) }
  if (target.wordStyles) attrs.wordStyles = target.wordStyles
  else delete attrs.wordStyles
  const assets = readWordStyleAssets(candidateParts)
  if (assets) attrs.wordStyleAssets = assets
  else delete attrs.wordStyleAssets
  model.attrs = attrs
  const labels = target.numberingLabels
  let labelIndex = 0
  for (const node of (model.content ?? []) as CanonNode[]) {
    if (!node || node.type !== 'paragraph' || !node.attrs) continue
    const styleId = typeof node.attrs.wordStyleId === 'string' ? node.attrs.wordStyleId : null
    const display = refreshedDisplay(candidateParts, styleId)
    if (display) node.attrs.wordStyleDisplay = display
    else delete node.attrs.wordStyleDisplay
    if (labels) {
      const label = labels[labelIndex++]
      if (label == null) delete node.attrs.wordNumberingLabel
      else node.attrs.wordNumberingLabel = label
    }
  }
  if (labels && labelIndex !== labels.length) throw new Error('Word style target labels do not cover the baseline paragraphs')
  // The package default tab interval and every per-paragraph body-tab context
  // are derived from the candidate package exactly like `wordStyles`: a styles
  // mutation changes the bound styles checksum, so both the root summary and
  // the paragraph pins are re-proven (never carried stale).
  return refreshBodyTabDerivedMetadata(model, candidateParts)
}

/** Paragraph numbering/style references in physical body order, as accepted. */
function styleBaselineParagraphs(baseline: Record<string, unknown>):
  Array<{ styleId?: string | null; numbering?: import('../../shared/ooxml-numbering').WordNumbering | null }> {
  const paragraphs: Array<{ styleId: string | null; numbering: import('../../shared/ooxml-numbering').WordNumbering | null }> = []
  for (const node of ((baseline.content ?? []) as CanonNode[])) {
    if (!node || node.type !== 'paragraph' || !node.attrs) continue
    const numbering = node.attrs.wordNumbering
    if (numbering !== undefined && numbering !== null && !isWordNumbering(numbering)) {
      throw new Error('Invalid Word numbering reference in the accepted model')
    }
    paragraphs.push({
      styleId: typeof node.attrs.wordStyleId === 'string' ? node.attrs.wordStyleId : null,
      numbering: (numbering ?? null) as import('../../shared/ooxml-numbering').WordNumbering | null
    })
  }
  return paragraphs
}

// ─── Candidate equivalence guard (style domain) ─────────────────────────────

const stableStringify = (value: unknown): string => {
  if (value === null || typeof value !== 'object') return JSON.stringify(value)
  if (Array.isArray(value)) return `[${value.map(stableStringify).join(',')}]`
  const entries = Object.entries(value as Record<string, unknown>)
    .filter(([, entry]) => entry !== undefined)
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
    .map(([key, entry]) => `${JSON.stringify(key)}:${stableStringify(entry)}`)
  return `{${entries.join(',')}}`
}

const ROOT_DERIVED = ['wordPageLayout', 'wordStories', 'wordSections', 'wordStyles', 'wordBodyTabDefaults', 'wordBodyTabDecimalProfile', 'wordNotes', 'wordAnnotations', 'wordFields', 'wordStyleAssets', 'wordStoryFields']
const NODE_DERIVED = ['wordStyleDisplay', 'wordNumberingLabel']

/** Identity- and derived-metadata-free comparison shape (nulls ≡ absent). */
function equivalenceShape(model: Record<string, unknown>): string {
  const clone = JSON.parse(JSON.stringify(model)) as Record<string, unknown>
  const attrs = Object.fromEntries(Object.entries((clone.attrs ?? {}) as Record<string, unknown>)
    .filter(([key, value]) => value !== null && !ROOT_DERIVED.includes(key)))
  clone.attrs = attrs
  const walk = (node: CanonNode): void => {
    if (node.attrs) {
      delete node.attrs.blockId
      for (const key of NODE_DERIVED) delete node.attrs[key]
      for (const key of Object.keys(node.attrs)) if (node.attrs[key] === null) delete node.attrs[key]
    }
    node.content?.forEach(walk)
  }
  ;((clone.content ?? []) as CanonNode[]).forEach(walk)
  return stableStringify(clone)
}

// ─── Logical-source materialization (ordinary edits before a native op) ─────
//
// The domain preparation adapters rightfully refuse a baseline that is not a
// fresh import of the pinned source bytes. Ordinary unpublished edits (typed
// text, marks, paragraph insert/delete) are therefore first compiled — purely,
// never publishing a file — into a logical source package through the same
// `exportWordFidelity` used by saves, then canonically re-imported. The live
// model's stable block identities are rebound onto the re-imported model by a
// main-owned alignment (exact-subtree matches first; edited blocks pair
// positionally within a bounded lookahead so paragraph identity survives text
// edits; deleted blocks drop; genuinely new blocks receive fresh identities).
// Deeper note/image binding changes require a dedicated core adapter and fail
// closed here until it exists.

const IDENTITY_TYPES = new Set(identityNodeTypes)

/** Identity/derived-free subtree signature for alignment. */
function nodeSignature(node: CanonNode): string {
  const clone = JSON.parse(JSON.stringify(node)) as CanonNode
  const walk = (entry: CanonNode): void => {
    if (entry.attrs) {
      delete entry.attrs.blockId
      for (const key of NODE_DERIVED) delete entry.attrs[key]
    }
    entry.content?.forEach(walk)
  }
  walk(clone)
  return stableStringify(clone)
}

const plainText = (node: { content?: CanonNode[]; text?: string }): string =>
  (node.content ?? []).map(child => child.type === 'hardBreak' ? '\n' : (child.text ?? '') + plainText(child)).join('')

/** Copy identities through an exact (sans-identity) subtree match. */
function copyDeepIds(from: CanonNode, into: CanonNode): void {
  if (typeof from.attrs?.blockId === 'string') into.attrs = { ...(into.attrs ?? {}), blockId: from.attrs.blockId }
  const a = from.content ?? []
  const b = into.content ?? []
  for (let index = 0; index < a.length && index < b.length; index++) copyDeepIds(a[index], b[index])
}

function assignFreshIds(node: CanonNode, assigned: Set<string>): void {
  if (IDENTITY_TYPES.has(node.type)) {
    const id = node.attrs?.blockId
    if (typeof id !== 'string' || assigned.has(id)) {
      let fresh = randomUUID()
      while (assigned.has(fresh)) fresh = randomUUID()
      node.attrs = { ...(node.attrs ?? {}), blockId: fresh }
      assigned.add(fresh)
    } else assigned.add(id)
  }
  node.content?.forEach(child => assignFreshIds(child, assigned))
}

const pairable = (a: CanonNode, b: CanonNode): boolean =>
  a.type === b.type || (['paragraph', 'heading'].includes(a.type) && ['paragraph', 'heading'].includes(b.type))

function alignContent(current: CanonNode[], fresh: CanonNode[], assigned: Set<string>): void {
  const WINDOW = 8
  let i = 0
  let j = 0
  while (i < current.length || j < fresh.length) {
    if (i < current.length && j < fresh.length && nodeSignature(current[i]) === nodeSignature(fresh[j])) {
      copyDeepIds(current[i], fresh[j]); i++; j++; continue
    }
    let fj = -1
    let ci = -1
    if (i < current.length) {
      for (let k = j + 1; k < Math.min(fresh.length, j + 1 + WINDOW); k++) {
        if (nodeSignature(current[i]) === nodeSignature(fresh[k])) { fj = k; break }
      }
    }
    if (j < fresh.length) {
      for (let k = i + 1; k < Math.min(current.length, i + 1 + WINDOW); k++) {
        if (nodeSignature(current[k]) === nodeSignature(fresh[j])) { ci = k; break }
      }
    }
    if (fj !== -1 && (ci === -1 || fj - j <= ci - i)) {
      for (; j < fj; j++) assignFreshIds(fresh[j], assigned) // fresh-only blocks
      continue
    }
    if (ci !== -1) { i = ci; continue } // current-only blocks: deleted
    if (i >= current.length) { assignFreshIds(fresh[j], assigned); j++; continue }
    if (j >= fresh.length) break // trailing current-only deletions
    // Edited block: paragraph identity survives text/mark changes.
    if (!pairable(current[i], fresh[j])) {
      throw new Error('Word logical source materialization diverged from the live model')
    }
    if (typeof current[i].attrs?.blockId === 'string') {
      fresh[j].attrs = { ...(fresh[j].attrs ?? {}), blockId: current[i].attrs!.blockId }
    }
    if (Array.isArray(current[i].content) && Array.isArray(fresh[j].content)) {
      alignContent(current[i].content!, fresh[j].content!, assigned)
    }
    i++; j++
  }
}

/**
 * Rebind the live model's stable identities onto a fresh canonical import of
 * the materialized logical source. Enforces, BEFORE any review: root source
 * metadata/catalog reconciliation (exact), plaintext preservation, identity
 * uniqueness, and construction soundness. Fail-closed on any divergence.
 */
function rebindLogicalSourceModel(fresh: Record<string, unknown>, current: Record<string, unknown>): Record<string, unknown> {
  // Root metadata must reconcile modulo identity bindings (anchors carry
  // blockIds, which a canonical re-import re-keys); any other divergence
  // (styles/stories/annotations content) fails closed for a dedicated
  // catalog adapter instead of silently dropping metadata.
  const legacyAssets = ((current.attrs ?? {}) as Record<string, unknown>).wordStyleAssets == null
  const legacyStoryFields = ((current.attrs ?? {}) as Record<string, unknown>).wordStoryFields == null
  const normAttrs = (model: Record<string, unknown>): string =>
    stableStringify(Object.fromEntries(Object.entries((model.attrs ?? {}) as Record<string, unknown>)
      .filter(([key, value]) => value !== null && value !== undefined &&
        !(legacyAssets && key === 'wordStyleAssets') && !(legacyStoryFields && key === 'wordStoryFields'))))
      .replace(/"blockId":"[^"]*"/g, '"blockId":""')
      .replace(/"id":"[^"]*"/g, '"id":""')
  if (normAttrs(fresh) !== normAttrs(current)) {
    const freshAttrs = (fresh.attrs ?? {}) as Record<string, unknown>
    const currentAttrs = (current.attrs ?? {}) as Record<string, unknown>
    const changed = Array.from(new Set([...Object.keys(freshAttrs), ...Object.keys(currentAttrs)]))
      .filter(key => normAttrs({ attrs: { [key]: freshAttrs[key] } }) !== normAttrs({ attrs: { [key]: currentAttrs[key] } }))
    throw new Error(`Word logical source materialization changed source metadata (${changed.join(', ')}); a dedicated catalog adapter is required`)
  }
  const rebound = structuredClone(fresh)
  // Identity-bearing metadata follows the live current model's bindings.
  rebound.attrs = structuredClone((current.attrs ?? {}) as Record<string, unknown>)
  const assigned = new Set<string>()
  alignContent(((current.content ?? []) as CanonNode[]), ((rebound.content ?? []) as CanonNode[]), assigned)
  // Every identity node must carry a unique identity afterwards.
  const seen = new Set<string>()
  const verify = (node: CanonNode): void => {
    if (IDENTITY_TYPES.has(node.type)) {
      const id = node.attrs?.blockId
      if (typeof id !== 'string' || !/^[a-zA-Z0-9_-]{1,128}$/.test(id) || seen.has(id)) {
        throw new Error('Word logical source materialization produced invalid block identities')
      }
      seen.add(id)
    }
    node.content?.forEach(verify)
  }
  ;((rebound.content ?? []) as CanonNode[]).forEach(verify)
  if (plainText(rebound as CanonNode) !== plainText(current as CanonNode)) {
    throw new Error('Word logical source materialization lost live document text')
  }
  if (equivalenceShape(rebound) !== equivalenceShape(fresh)) {
    throw new Error('Word logical source materialization rebind is unsound')
  }
  return rebound
}

export interface LogicalSourceMaterialization {
  bytes: Buffer
  model: Record<string, unknown>
  derived?: WordDerivedPublication
}

/**
 * Canonically materialize the current authoritative model against the trusted
 * captured baseline of the pinned source: pure export (no file publication)
 * → canonical re-import → identity rebind. Returns the exact logical source
 * bytes and the live-ID-bearing model the domain preparation must use.
 */
export function materializeLogicalSource(args: {
  sourceBytes: Buffer
  trustedBaseline: Record<string, unknown>
  currentModel: Record<string, unknown>
  priorDerived?: WordDerivedPublication
}): LogicalSourceMaterialization {
  if (modelHashOf(args.currentModel) === modelHashOf(args.trustedBaseline)) {
    return { bytes: args.sourceBytes, model: args.currentModel,
      ...(args.priorDerived !== undefined ? { derived: args.priorDerived } : {}) }
  }
  let derivedOut: WordDerivedPublication | undefined
  const bytes = exportWordFidelity(args.sourceBytes, args.trustedBaseline, args.currentModel, {
    ...(args.priorDerived ? { priorDerived: args.priorDerived } : {}),
    captureDerived: derived => { derivedOut = derived }
  })
  const fresh = importWordFidelity(bytes)
  const model = rebindLogicalSourceModel(fresh, args.currentModel)
  return { bytes, model, derived: derivedOut ?? args.priorDerived }
}

// ─── Pipeline ───────────────────────────────────────────────────────────────

/**
 * Prepare, review, acknowledge and stage one typed mutation.
 *
 * `physicalPath` must be the capability-asserted, currently selected .docx
 * source of the document. The physical source is re-hashed at prepare AND at
 * ack; any change, cancellation, rejection, replay or tamper fails closed and
 * stages nothing.
 */
export async function prepareOoxmlMutation(deps: OoxmlMutationPipelineDeps, args: {
  documentId: string
  physicalPath: string
  request: unknown
  signal?: AbortSignal
}): Promise<OoxmlMutationPrepareResult> {
  const { documentId, physicalPath, request, signal } = args
  if (!isOoxmlMutationDomainRequest(request)) throw new Error('Invalid OOXML mutation request')
  const domain = request.domain

  // Physical source pin: signature/corrupt packages and macros refuse here.
  const physicalBytes = await readFile(physicalPath)
  let analysis: ReturnType<typeof analyzeDocxPackage>
  try { analysis = analyzeDocxPackage(physicalBytes) } catch { throw new Error('Word source package is corrupt or unreadable') }
  if (analysis.features.macros) throw new Error('Macro-bearing Word packages cannot be mutated')
  const physicalHash = sha256(physicalBytes)

  // Canonical editor context: the exact live authoritative model.
  const snapshot = await deps.readSnapshot(documentId)
  if (!snapshot?.model) throw new Error('Canonical editor unavailable')
  const liveModel = snapshot.model
  const liveModelHash = modelHashOf(liveModel) // review base + pre-mutation image

  // Chained mutations on an unsaved document build on the previously accepted
  // candidate; the physical pin must still be the original selected source.
  const staged = deps.prepared.accepted(documentId)
  if (staged && staged.physicalHash !== physicalHash) {
    await deps.prepared.purge(documentId)
    throw new Error('Staged Word mutation no longer matches the physical source; reopen the document')
  }
  const sourceBytes = staged ? staged.candidateBytes : physicalBytes

  // Trusted captured baseline: the previously accepted target, else the
  // DocumentStore-captured baseline of the selected physical source — never
  // renderer-manufactured.
  const captured = staged
    ? { hash: staged.candidateHash, baseline: staged.targetModel, derived: staged.derived }
    : deps.capturedBaseline?.(physicalPath)
  if (!captured) throw new Error('Word source baseline is not captured; reopen the document')
  if (captured.hash !== (staged ? staged.candidateHash : physicalHash)) {
    throw new Error('Captured Word baseline does not match the pinned source')
  }

  // Materialize the logical source: unpublished ordinary edits are compiled
  // into cloned candidate bytes (never published) and canonically re-imported
  // with the live stable identities rebound BEFORE domain preparation.
  const logical = materializeLogicalSource({
    sourceBytes, trustedBaseline: captured.baseline, currentModel: liveModel,
    ...(captured.derived !== undefined ? { priorDerived: captured.derived } : {})
  })
  const baselineModel = logical.model
  const baselineModelHash = modelHashOf(logical.model)
  const sourcePackageHash = sha256(logical.bytes)

  const slot = deps.prepared.begin(documentId, domain)
  let plan: WordCanonicalCatalogPlan | undefined
  try {
    signal?.throwIfAborted()
    let targetModel: Record<string, unknown>
    let candidateBytes: Buffer
    let derived: WordDerivedPublication | undefined = logical.derived

    if (domain === 'annotation') {
      const prepared = prepareCanonicalWordCatalogChange({
        documentId, sequence: slot.sequence, nonce: slot.nonce,
        sourceBytes: logical.bytes, baselineModel,
        expectedPackageHash: sourcePackageHash, expectedModelHash: baselineModelHash,
        operation: request.operation
      })
      plan = prepared.plan
      targetModel = prepared.targetModel
      candidateBytes = prepared.candidateBytes
    } else if (domain === 'section') {
      const prepared = prepareCanonicalStructuralSectionChange({
        bytes: logical.bytes, baseline: baselineModel, intents: request.intents,
        expectedPackageHash: 'sha256:' + sourcePackageHash,
        expectedModelHash: 'sha256:' + baselineModelHash
      })
      targetModel = prepared.model
      candidateBytes = prepared.bytes
    } else if (domain === 'storyRich') {
      const prepared = prepareRichStoryMutation({
        bytes: logical.bytes, baseline: baselineModel, operation: request.operation,
        draftId: `rich-story-${slot.nonce}`
      })
      targetModel = prepared.model
      candidateBytes = prepared.bytes
    } else if (domain === 'storyField') {
      const operation = request.operation
      const needsMeasurement = operation.op === 'story-field-cache' &&
        ['layout', 'recalculation'].includes(operation.binding.derivation)
      const measuredLayout = needsMeasurement && deps.measureStoryLayout
        ? await deps.measureStoryLayout({
          documentId, revision: liveModelHash, sourceBytes: Buffer.from(logical.bytes),
          model: structuredClone(liveModel), operation: structuredClone(operation)
        }, signal)
        : undefined
      signal?.throwIfAborted()
      if (measuredLayout !== undefined && !isWordMeasuredLayout(measuredLayout)) {
        throw new Error('Invalid main-owned story layout measurement')
      }
      const prepared = prepareWordStoryFieldRequest(request, {
        documentId, sequence: slot.sequence, nonce: slot.nonce,
        sourceBytes: logical.bytes, baselineModel,
        expectedPackageHash: sourcePackageHash, expectedModelHash: baselineModelHash,
        stories: capturedStoryFieldBaselines(readZipParts(logical.bytes),
          (baselineModel.attrs as Record<string, unknown> | undefined)?.wordStories),
        currentRevision: liveModelHash,
        ...(measuredLayout ? { measuredLayout } : {})
      })
      targetModel = prepared.model
      candidateBytes = prepared.bytes
    } else {
      const parts = readZipParts(logical.bytes)
      const styles = (baselineModel.attrs as Record<string, unknown> | undefined)?.wordStyles ?? null
      if (styles !== null && !isWordStyleSummary(styles)) throw new Error('Invalid wordStyles summary in the accepted model')
      const styleBaseline = {
        modelHash: 'sha256:' + baselineModelHash,
        styles: styles as import('../../shared/ooxml-style-metadata').WordStyleSummary | null,
        paragraphs: styleBaselineParagraphs(baselineModel)
      }
      const assets = readWordStyleAssets(parts)
      const prepared = domain === 'styleAuthoring'
        ? prepareStyleAuthoringMutation(parts, {
          ...styleBaseline,
          numberingChecksum: assets?.numbering ? String(assets.numbering.checksum).replace(/^sha256:/, '') : null,
          themeChecksum: assets?.theme?.checksum ?? null
        }, request.ops)
        : prepareStyleCatalogMutation(parts, styleBaseline, request.ops)
      candidateBytes = writeZipParts(prepared.candidateParts)
      targetModel = assembleStyleTargetModel(baselineModel, prepared.candidateParts, prepared.target)
      // Round-trip equivalence: the assembled target must differ from the
      // candidate's fresh import only by identities and derived metadata.
      const reimport = importWordFidelity(candidateBytes)
      if (equivalenceShape(baselineModel) !== equivalenceShape(reimport)) {
        throw new Error('Word style mutation changed source-bound content')
      }
      if (equivalenceShape(targetModel) !== equivalenceShape(reimport)) {
        throw new Error('Word style target model does not match the candidate package')
      }
      if (stableStringify((targetModel.attrs as Record<string, unknown>).wordStyleAssets ?? null) !==
        stableStringify((reimport.attrs as Record<string, unknown>).wordStyleAssets ?? null)) {
        throw new Error('Word style asset target does not match the candidate package')
      }
    }

    // Materialize schema defaults BEFORE review and hashing, never after ack.
    targetModel = canonicalModelJSON(targetModel)
    const targetModelHash = modelHashOf(targetModel)
    const candidateHash = sha256(candidateBytes)

    // Crash audit: persist the candidate as pending-review BEFORE the native
    // review. Recovery never promotes these records; only the completed
    // acknowledgement below (main-issued nonce + sequence) promotes one.
    await deps.prepared.stagePendingReview(documentId, {
      domain, sourcePath: physicalPath, physicalHash,
      candidateBytes, candidateHash, targetModel, targetModelHash,
      preModelHash: liveModelHash
    }, slot.nonce, slot.sequence)

    // Native review: the FULL combined target model (ordinary edits + native
    // op) goes through the same canonical review queue as structured edits,
    // based on the exact LIVE model; the live after-model receipt must match
    // the target hash exactly. Rejection/cancel/stale stages nothing.
    const result = await deps.coordinator.applyPreparedCanonical(documentId, {
      model: targetModel, modelHash: targetModelHash, baseModelHash: liveModelHash
    }, signal)
    if (result.status !== 'applied') {
      deps.prepared.abortPending(documentId)
      return { status: result.status === 'cancelled' ? 'cancelled' : result.status === 'stale' ? 'stale'
        : result.status === 'rejected' ? 'rejected' : 'failed',
        documentId, domain, runId: result.runId, error: result.error }
    }

    // Ack-time revalidation: physical pin and every hash recomputed now.
    const physicalNow = sha256(await readFile(physicalPath))
    if (physicalNow !== physicalHash) {
      deps.prepared.abortPending(documentId)
      return { status: 'stale', documentId, domain, runId: result.runId,
        error: 'Physical Word source changed during review; nothing was staged' }
    }
    if (modelHashOf(targetModel) !== targetModelHash || sha256(candidateBytes) !== candidateHash) {
      throw new Error('Word mutation target drifted during review')
    }
    if (domain === 'annotation' && plan) {
      // Cryptographic ack: digest, nonce, sequence and replay guards.
      acknowledgeCanonicalWordCatalogPreparation(plan, {
        documentId,
        currentPackageHash: sourcePackageHash,
        currentModelHash: baselineModelHash,
        acknowledgedPackageHash: candidateHash,
        acknowledgedModelHash: targetModelHash,
        sequence: slot.sequence,
        lastAcceptedSequence: deps.prepared.lastAcceptedSequence(documentId),
        expectedNonce: slot.nonce
      })
    }

    // Stage the candidate internally (never the user's source) for the next
    // save-to-new-filename; provenance persists for restart recovery.
    await deps.prepared.accept(documentId, {
      domain, sourcePath: physicalPath, physicalHash,
      candidateBytes, candidateHash, targetModel, targetModelHash,
      preModelHash: liveModelHash,
      ...(derived !== undefined ? { derived } : {})
    }, slot.nonce, slot.sequence)
    return { status: 'prepared', documentId, domain, sequence: slot.sequence,
      targetModelHash, candidatePackageHash: candidateHash, runId: result.runId }
  } catch (error) {
    deps.prepared.abortPending(documentId)
    throw error
  }
}

/**
 * Cancel the pending review for a document. An already-accepted candidate is
 * KEPT (dropping it would strand the document's source proof); it is cleared
 * only when the live model verifiably equals the exact pre-mutation image
 * (trusted inversion of the mutation).
 */
export async function cancelOoxmlMutation(deps: Pick<OoxmlMutationPipelineDeps, 'prepared' | 'readSnapshot'>,
  documentId: string): Promise<import('../../shared/ooxml-mutation').OoxmlMutationCancelResult> {
  const staged = deps.prepared.accepted(documentId)
  let reverted = false
  if (staged?.preModelHash) {
    const snapshot = await deps.readSnapshot(documentId)
    reverted = !!snapshot?.model && modelHashOf(snapshot.model) === staged.preModelHash
  }
  const result = await deps.prepared.cancel(documentId, { revertedToPreImage: reverted })
  return { cancelled: result.cancelled, stage: result.stage }
}
