/**
 * Full canonical preparation for structural section and story publication on
 * captured packages.
 *
 * This is the multi-section successor of the single-section `writeStories`
 * path: the caller supplies immutable captured bytes, the trusted full
 * baseline canonical model and typed intents (target section catalog, empty
 * carrier drops, unbound story drafts with per-section placements, explicit
 * even/odd activation). Everything is allocated in CLONED candidate parts —
 * the input package and the already-accepted baseline model are never
 * mutated — and the function returns the exact canonical target model (stable
 * identities preserved, published story bindings and actual native flags
 * described) plus the candidate bytes and a verification proof, all BEFORE
 * editor acknowledgement. The parent accepts the returned model and persists
 * the returned bytes; nothing is patched after acceptance.
 *
 * Trust boundaries:
 * - `expectedPackageHash`/`expectedModelHash` bind the request to the exact
 *   accepted baseline (stale replays are refused).
 * - The package body order is the trusted physical order; the baseline
 *   model's stable `blockId`s must match it exactly (stale source hints in
 *   the model are not consulted).
 * - Story drafts are data: plain paragraph/text/hardBreak models with basic
 *   marks only; blank drafts are the supported suppression mechanism.
 * - `w:evenAndOddHeaders` activation is an explicit request resolved through
 *   the settings relationship, never inferred from variant presence.
 */
import { createHash } from 'crypto'
import { readZipParts, writeZipParts, type OoxmlZipPart } from '../ooxml-zip'
import { OoxmlPackage } from './package-store'
import { documentContext } from './section-authoring'
import { importSections, storyRelationshipIds, storyRelationshipNamespace } from './sections'
import { enableEvenStories, publishStoryPartBound, publishCapturedStoryClone } from './story-publication'
import { refreshBodyTabDerivedMetadata } from './body-tabs-source'
import {
  compileStructuralSectionChange, prepareStructuralSectionChange,
  type StructuralSectionPreparation, type StructuralSectionProvenance
} from './structural-section-publication'
import { isWordSection, isWordSections, normalizePageNumbering, type WordSections } from '../../shared/ooxml-sections'
import { type WordStories, type WordStory } from '../../shared/word-stories'
import { attribute, children, name, parseXml } from './xml'
import { proveWordStoryPart, renderWordStoryPart } from './story-authoring'
import { authorRichWordStoryPart, wordStoryRichContext } from './story-rich-authoring'
import { isWordRichStories } from '../../shared/word-story-rich'
import { storyFieldBlockIds } from '../../shared/word-story-fields'

const sha256 = (bytes: Buffer | string): string => createHash('sha256').update(bytes).digest('hex')
const isBlockId = (value: unknown): value is string =>
  typeof value === 'string' && /^[a-zA-Z0-9_-]{1,128}$/.test(value)

/** Deterministic hash scope for the accepted canonical model JSON. */
export const canonicalStructuralModelHash = (model: Record<string, unknown>): string =>
  'sha256:' + sha256(JSON.stringify(model))
export const canonicalStructuralPackageHash = (bytes: Buffer): string => 'sha256:' + sha256(bytes)

export interface CanonicalStoryPlacement {
  /** Section index in the TARGET catalog receiving an explicit slot. */
  section: number
  kind: 'header' | 'footer'
  variant: 'default' | 'first' | 'even'
}

export interface CanonicalStoryDraft {
  /** Caller-chosen draft identity, echoed in the plan for acknowledgement. */
  draftId: string
  /** Unbound story draft; `model` may be an explicit blank (suppression). */
  story: WordStory
  placements: CanonicalStoryPlacement[]
  /** Main-only captured part identity; clone exact source bytes instead of serializing a draft. */
  cloneOf?: string
}

export interface CanonicalStructuralIntents {
  /** Target section catalog (splits/joins/carrier moves/retargets). Defaults to the baseline catalog. */
  sections?: WordSections
  /** Empty carrier paragraph identities dropped from the body (joins/removals). */
  dropCarrierBlockIds?: string[]
  /** New story drafts published into the candidate with per-section placements. */
  newStories?: CanonicalStoryDraft[]
  /** Explicit `w:evenAndOddHeaders` activation request (relationship-bound). */
  activateEvenStories?: boolean
}

export interface CanonicalStructuralArgs {
  /** Immutable captured source package bytes. */
  bytes: Buffer
  /** Trusted full baseline canonical model (already accepted by the editor). */
  baseline: Record<string, unknown>
  intents: CanonicalStructuralIntents
  expectedPackageHash: string
  expectedModelHash: string
}

export interface CanonicalStoryPublication {
  draftId: string
  relationshipId: string
  partName: string
  checksum: string
  blank: boolean
}

export interface CanonicalStructuralProof {
  sourcePackageHash: string
  candidatePackageHash: string
  targetModelHash: string
  sectionProvenance: StructuralSectionProvenance
  /** Original parts proven byte-identical in the candidate. */
  untouchedParts: string[]
  /** Original parts the candidate legitimately rewrote. */
  modifiedParts: string[]
  /** Newly allocated parts. */
  publishedParts: string[]
  /** Actual resulting `w:evenAndOddHeaders` activation of the candidate. */
  evenAndOddHeaders: boolean
}

export interface CanonicalStructuralPlan {
  /** Exact canonical target model with stable identities and realized native flags. */
  model: Record<string, unknown>
  /** Candidate package bytes; persisted only after the model is acknowledged. */
  bytes: Buffer
  preparation: StructuralSectionPreparation
  published: CanonicalStoryPublication[]
  proof: CanonicalStructuralProof
}

// ─── Baseline extraction ───

interface BaselineBody { blockIds: string[]; content: Array<Record<string, unknown>> }

function baselineBody(baseline: Record<string, unknown>): BaselineBody {
  const content = baseline.content
  if (baseline.type !== 'doc' || !Array.isArray(content)) throw new Error('Invalid canonical baseline document')
  const blocks = (content as Array<Record<string, unknown>>).filter(node =>
    node && !['assetManifest', 'footnoteContent'].includes(String(node.type)))
  const blockIds = blocks.map(node => (node.attrs as Record<string, unknown> | undefined)?.blockId)
  if (blockIds.some(id => !isBlockId(id)) || new Set(blockIds).size !== blockIds.length) {
    throw new Error('Canonical baseline body identities are invalid')
  }
  return { blockIds: blockIds as string[], content: content as Array<Record<string, unknown>> }
}

function baselineStories(baseline: Record<string, unknown>): WordStories {
  const stories = (baseline.attrs as Record<string, unknown> | undefined)?.wordStories
  if (stories === undefined || stories === null) return { version: 1, stories: [] }
  if (!isWordRichStories(stories)) throw new Error('Invalid canonical baseline Word stories')
  return stories
}

/**
 * Prepare a full structural section + story publication plan against the
 * captured source package. Pure from the caller's perspective: the input
 * bytes and baseline model are treated as immutable, all allocations happen
 * in cloned candidate parts, and the returned target model is ready to be
 * acknowledged verbatim (no post-acceptance metadata mutation).
 */
export function prepareCanonicalStructuralSectionChange(args: CanonicalStructuralArgs): CanonicalStructuralPlan {
  const { bytes, baseline, intents } = args
  if (canonicalStructuralPackageHash(bytes) !== args.expectedPackageHash) {
    throw new Error('Canonical structural preparation does not match the accepted package')
  }
  if (canonicalStructuralModelHash(baseline) !== args.expectedModelHash) {
    throw new Error('Canonical structural preparation does not match the accepted model')
  }
  if (!intents || typeof intents !== 'object') throw new Error('Invalid canonical structural intents')
  const context = documentContext(bytes)
  const body = baselineBody(baseline)
  if (context.blocks.length !== body.blockIds.length) {
    throw new Error('Canonical baseline body does not match the trusted package body order')
  }
  const baseSectionsValue = (baseline.attrs as Record<string, unknown> | undefined)?.wordSections
  if (!isWordSections(baseSectionsValue)) throw new Error('Canonical structural preparation requires a baseline section catalog')
  const baseSections = baseSectionsValue
  const baseStories = baselineStories(baseline)

  // 1. Clone candidate parts and publish new story drafts (collision-checked
  //    part/relationship/content-type allocation; existing entries untouched).
  const candidateParts: OoxmlZipPart[] = context.parts.map(part => ({ name: part.name, data: Buffer.from(part.data) }))
  const relationshipNamespace = storyRelationshipNamespace(context.wordNamespace)
  const captured = storyRelationshipIds(candidateParts)
  const drafts = intents.newStories || []
  if (!Array.isArray(drafts) || drafts.length > 32) throw new Error('Invalid canonical story drafts')
  const draftIds = new Set<string>()
  const published: CanonicalStoryPublication[] = []
  for (const draft of drafts) {
    if (!draft || !isBlockId(draft.draftId) || draftIds.has(draft.draftId)) throw new Error('Invalid canonical story draft identity')
    draftIds.add(draft.draftId)
    const story = draft.story
    // A captured source part may be referenced by section slots under a
    // different variant than the catalog recorded for it (one part, several
    // `w:type`s), so the clone resolves by part identity and kind and is then
    // re-published under the placement's variant. Everything except the
    // variant must still match the captured baseline story exactly.
    const capturedClone = draft.cloneOf === undefined ? undefined :
      baseStories.stories.find(existing => existing.partName === draft.cloneOf &&
        existing.kind === story?.kind)
    if (draft.cloneOf !== undefined && (!capturedClone ||
      JSON.stringify({ ...story, variant: capturedClone.variant }) !== JSON.stringify(capturedClone))) {
      throw new Error('Story clone is not the captured baseline story')
    }
    if (!story || (!capturedClone && (story.partName || story.relationshipId || story.checksum || !story.model))) {
      throw new Error('Canonical story drafts must be unbound with an explicit model')
    }
    if (baseStories.stories.some(existing =>
      !existing.partName && existing.kind === story.kind && existing.variant === story.variant)) {
      throw new Error('Canonical story draft duplicates an authored story variant')
    }
    if (!Array.isArray(draft.placements) || !draft.placements.length) {
      throw new Error('Canonical story drafts require at least one section placement')
    }
    if (capturedClone) {
      // Publish from the draft so a source part referenced under another
      // variant is cloned under the placement's variant; the model, bytes and
      // relationship binding still come from the verified captured source.
      const assigned = publishCapturedStoryClone(candidateParts, story, relationshipNamespace)
      published.push({ draftId: draft.draftId, ...assigned, blank: false })
      continue
    }
    if (!story.model) throw new Error('Story draft requires an editable model')
    const carriesRichBinding = (node: unknown): boolean => {
      if (!node || typeof node !== 'object') return false
      if (Array.isArray(node)) return node.some(carriesRichBinding)
      const record = node as Record<string, unknown>
      if (record.type === 'wordStoryImage' || record.type === 'wordStoryTable') return true
      const attrs = record.attrs as Record<string, unknown> | undefined
      if (attrs && (attrs.styleId != null || attrs.wordNumbering != null)) return true
      const format = attrs?.wordParagraphFormat as { tabs?: unknown[] } | undefined
      if (Array.isArray(format?.tabs) && format.tabs.length) return true
      if (Array.isArray(record.marks) && record.marks.some(mark => {
        const value = mark as { type?: string; attrs?: Record<string, unknown> } | null
        return value?.type === 'textStyle' && value.attrs?.characterStyleId != null
      })) return true
      return Array.isArray(record.content) && record.content.some(carriesRichBinding)
    }
    const rich = carriesRichBinding(story.model)
    if (rich) {
      const assigned = authorRichWordStoryPart(candidateParts, story, wordStoryRichContext(candidateParts, context.wordNamespace))
      published.push({ draftId: draft.draftId, relationshipId: assigned.relationshipId, partName: assigned.partName,
        checksum: assigned.checksum, blank: assigned.proof.blank && !assigned.proof.fields.fields.length &&
          !assigned.proof.images.length && !assigned.proof.tables.length })
    } else {
      const partBytes = renderWordStoryPart(story, context.wordNamespace)
      const storyProof = proveWordStoryPart(partBytes, story.kind,
        storyFieldBlockIds(Math.max(1, ((story.model.content || []) as unknown[]).length)))
      const assigned = publishStoryPartBound(candidateParts, story, partBytes, relationshipNamespace)
      published.push({ draftId: draft.draftId, relationshipId: assigned.relationshipId, partName: assigned.partName,
        checksum: 'sha256:' + sha256(partBytes), blank: storyProof.blank && !storyProof.fields.fields.length })
    }
  }

  // 2. Target section catalog: intent catalog or baseline, then placements.
  const targetValue = intents.sections ?? baseSections
  if (!isWordSections(targetValue)) throw new Error('Invalid canonical target sections')
  const targetSections: WordSections = structuredClone(targetValue)
  const placementSeen = new Set<string>()
  for (const draft of drafts) {
    const assignment = published.find(entry => entry.draftId === draft.draftId)!
    for (const placement of draft.placements) {
      if (!Number.isInteger(placement.section) || placement.section < 0 ||
        placement.section >= targetSections.sections.length ||
        placement.kind !== draft.story.kind || placement.variant !== draft.story.variant) {
        throw new Error('Invalid canonical story placement')
      }
      const key = `${placement.section}:${placement.kind}:${placement.variant}`
      if (placementSeen.has(key)) throw new Error('Duplicate canonical story placement')
      placementSeen.add(key)
      const section = targetSections.sections[placement.section]
      const retained = (section.stories || []).filter(slot =>
        !(slot.kind === placement.kind && slot.variant === placement.variant))
      targetSections.sections[placement.section] = { ...section, stories: [...retained,
        { kind: placement.kind, variant: placement.variant, target: assignment.partName }] }
    }
  }
  if (!isWordSections(targetSections)) throw new Error('Invalid canonical target sections')
  // Captured retargets must resolve against the existing relationship graph.
  for (const section of targetSections.sections) {
    for (const slot of section.stories || []) {
      if (published.some(entry => entry.partName === slot.target)) continue
      const binding = captured.get(slot.target)
      if (!binding || binding.kind !== slot.kind) {
        throw new Error(`Canonical story target requires a captured relationship: ${slot.target}`)
      }
    }
  }

  // 3. Structural preparation + compile over the candidate bytes.
  const drops = new Set(intents.dropCarrierBlockIds || [])
  if (Array.from(drops).some(id => !isBlockId(id))) throw new Error('Invalid canonical carrier drop identities')
  const nextBlockIds = body.blockIds.filter(id => !drops.has(id))
  const preparation = prepareStructuralSectionChange(
    { blockIds: body.blockIds, sections: baseSections },
    { blockIds: nextBlockIds, sections: targetSections })
  const compiled = compileStructuralSectionChange(
    writeZipParts(candidateParts), { blockIds: body.blockIds, sections: baseSections }, preparation)

  // 4. Explicit even/odd activation through the settings relationship.
  let finalBytes = compiled.bytes
  let evenActivated = readEvenActivation(finalBytes)
  if (intents.activateEvenStories === true && !evenActivated) {
    const parts = readZipParts(finalBytes).map(part => ({ name: part.name, data: Buffer.from(part.data) }))
    enableEvenStories(parts, context.wordNamespace, relationshipNamespace)
    finalBytes = writeZipParts(parts)
    evenActivated = true
  } else if (intents.activateEvenStories !== undefined && intents.activateEvenStories !== true) {
    throw new Error('Canonical even/odd activation must be an explicit true request')
  }

  // 5. Exact canonical target model: stable identities preserved, dropped
  //    carriers removed, published bindings and actual flags described.
  const dropped = new Set(preparation.removedCarrierBlockIds)
  const targetContent = body.content.filter(node =>
    !dropped.has(String((node.attrs as Record<string, unknown> | undefined)?.blockId)))
  const targetStories: WordStories = {
    ...baseStories,
    stories: [...baseStories.stories, ...published.map(entry => {
      const draft = drafts.find(draft => draft.draftId === entry.draftId)!.story
      return { kind: draft.kind, variant: draft.variant, relationshipId: entry.relationshipId,
        partName: entry.partName, checksum: entry.checksum, model: draft.model }
    })],
    ...(intents.activateEvenStories === true ? { evenAndOddHeaders: true } : {})
  }
  if (!isWordRichStories(targetStories)) throw new Error('Canonical target stories failed validation')
  const model: Record<string, unknown> = { ...baseline,
    attrs: { ...(baseline.attrs as Record<string, unknown> | undefined),
      wordSections: preparation.sections, wordStories: targetStories },
    content: targetContent }
  // The candidate may have rewritten the bound settings part (explicit
  // even/odd activation), which re-pins every derived body-tab default. The
  // accepted model must describe the candidate bytes, never a stale pin; the
  // refresh is pure because `targetContent` still shares the baseline nodes.
  const refreshed = refreshBodyTabDerivedMetadata(model, readZipParts(finalBytes).map(part => ({ name: part.name, data: Buffer.from(part.data) })))

  const proof = provePlan(bytes, finalBytes, refreshed, preparation, published, evenActivated)
  return { model: refreshed, bytes: finalBytes, preparation, published, proof }
}

/** Relationship-resolved `w:evenAndOddHeaders` state of a candidate package. */
function readEvenActivation(bytes: Buffer): boolean {
  const parts = readZipParts(bytes)
  const relationships = parts.find(part => part.name === 'word/_rels/document.xml.rels')
  if (!relationships) return false
  const root = parseXml(relationships.data.toString()).children.find(node => node.type === 'tag')
  if (!root) return false
  const settings = children(root).filter(node => 'attribs' in node &&
    node.attribs.TargetMode !== 'External' &&
    ['officeDocument/2006/relationships/settings', 'officeDocument/relationships/settings']
      .some(suffix => (node.attribs.Type || '').endsWith('/settings')))
  if (settings.length !== 1) return false
  const target = (settings[0] as { attribs: Record<string, string> }).attribs.Target
  if (!target || target.includes('..')) return false
  const partName = target.startsWith('/') ? target.slice(1) : `word/${target}`
  const part = parts.find(item => item.name === partName)
  if (!part) return false
  const settingsRoot = parseXml(part.data.toString()).children.find(node => node.type === 'tag')
  const flag = settingsRoot ? children(settingsRoot).find(node => name(node) === 'w:evenAndOddHeaders') : undefined
  if (!flag) return false
  return !['0', 'false', 'off'].includes(attribute(flag, 'val') || '')
}

/** Re-import the candidate and prove sections, stories, flags and untouched parts. */
function provePlan(source: Buffer, candidate: Buffer, model: Record<string, unknown>,
  preparation: StructuralSectionPreparation, published: CanonicalStoryPublication[],
  evenActivated: boolean): CanonicalStructuralProof {
  // Package-level validation (relationship targets, duplicates, safety).
  const pkg = new OoxmlPackage(candidate)
  const context = documentContext(candidate)
  const imported = importSections({ body: context.body, xml: context.xml, parts: context.parts })
  if (!imported.sections || imported.sections.sections.length !== preparation.sections.sections.length) {
    throw new Error('Canonical structural proof found an unexpected section count')
  }
  if (context.blocks.length !== preparation.blockIds.length) {
    throw new Error('Canonical structural proof found an unexpected body block count')
  }
  const catalog = storyRelationshipIds(context.parts)
  preparation.sections.sections.forEach((requested, index) => {
    const actual = imported.sections!.sections[index]
    if (!isWordSection(actual)) throw new Error('Canonical structural proof found an invalid section')
    if (requested.titlePage !== undefined && (actual.titlePage ?? false) !== requested.titlePage) {
      throw new Error('Canonical structural proof found a stale title-page flag')
    }
    // Declared page numbering is compared before review; unmanaged sections
    // keep their raw source bytes and stay absent in metadata.
    if (requested.pageNumbering !== undefined &&
      JSON.stringify(normalizePageNumbering(actual.pageNumbering)) !==
      JSON.stringify(normalizePageNumbering(requested.pageNumbering))) {
      throw new Error('Canonical structural proof found stale page-numbering metadata')
    }
    if ((actual.pageNumberingOpaque === true) !== (requested.pageNumberingOpaque === true)) {
      throw new Error('Canonical structural proof found a stale page-numbering opaque marker')
    }
    if (JSON.stringify(actual.pageNumberingChapter ?? null) !== JSON.stringify(requested.pageNumberingChapter ?? null)) {
      throw new Error('Canonical structural proof found stale chapter page-numbering metadata')
    }
    // Captured packages keep inheritance implicit; explicit slots must be
    // present with their exact targets and resolvable relationships.
    for (const slot of requested.stories || []) {
      const found = (actual.stories || []).some(entry =>
        entry.kind === slot.kind && entry.variant === slot.variant && entry.target === slot.target)
      if (!found) throw new Error(`Canonical structural proof missed story slot ${slot.kind}:${slot.variant}`)
      const binding = catalog.get(slot.target)
      if (!binding || binding.kind !== slot.kind) throw new Error('Canonical structural proof found an unbound story slot')
    }
  })
  // Published parts exist with matching roots; blank drafts produce text-free parts.
  for (const entry of published) {
    const part = pkg.part(entry.partName)
    if (!part || 'sha256:' + sha256(part) !== entry.checksum) throw new Error('Canonical structural proof found a stale story part')
    const root = parseXml(part.toString('utf8')).children.filter(node => node.type === 'tag')
    if (root.length !== 1 || !['w:hdr', 'w:ftr'].includes(name(root[0]))) {
      throw new Error('Canonical structural proof found an invalid story part root')
    }
    const textContent = (node: typeof root[number]): string =>
      children(node).map(child => name(child) === 'w:t' && child.type === 'tag' ?
        children(child).map(leaf => leaf.type === 'text' ? leaf.data : '').join('') : textContent(child)).join('')
    if (entry.blank && textContent(root[0])) {
      throw new Error('Canonical structural proof found text in a blank story part')
    }
  }
  if (readEvenActivation(candidate) !== evenActivated) {
    throw new Error('Canonical structural proof found a stale even/odd activation flag')
  }
  const sourceParts = new Map(readZipParts(source).map(part => [part.name, part.data]))
  const untouched: string[] = []
  const modified: string[] = []
  for (const [partName, data] of Array.from(sourceParts)) {
    const next = pkg.part(partName)
    if (!next) throw new Error(`Canonical structural proof lost the captured part ${partName}`)
    ;(next.equals(data) ? untouched : modified).push(partName)
  }
  // Newly allocated parts (story drafts, relationship-bound settings).
  const allocated = pkg.names().filter(partName => !sourceParts.has(partName)).sort()
  const allowed = new Set(['word/document.xml', 'word/_rels/document.xml.rels', '[Content_Types].xml'])
  for (const partName of modified) {
    if (!allowed.has(partName) && !/^word\/[^/]*settings[^/]*\.xml$/.test(partName)) {
      throw new Error(`Canonical structural proof rewrote ${partName}`)
    }
  }
  return {
    sourcePackageHash: canonicalStructuralPackageHash(source),
    candidatePackageHash: canonicalStructuralPackageHash(candidate),
    targetModelHash: canonicalStructuralModelHash(model),
    sectionProvenance: preparation.provenance,
    untouchedParts: untouched.sort(),
    modifiedParts: modified.sort(),
    publishedParts: allocated,
    evenAndOddHeaders: evenActivated
  }
}
