/**
 * Source-bound rich editing of an EXISTING captured header/footer story
 * (track 2 reachability gap closure).
 *
 * Unlike `authorRichWordStoryPart` (new-story-only), this adapter operates on
 * a bound story: the captured part must exist, its live bytes must match the
 * story's checksum (staleness binding), and its current content must fully
 * reimport into the rich model — captured parts carrying unmodeled XML
 * (unknown properties, anchored drawings, structured document tags, nested
 * fields, foreign blocks) refuse rather than being flattened.
 *
 * Preservation guarantees:
 * - The story part's relationship graph is NEVER modified: images in the
 *   edited model must resolve to media already referenced by the story
 *   part's own `.rels` (matched by verified content checksum); referencing
 *   media the story does not already trust refuses.
 * - `[Content_Types].xml`, `document.xml.rels`, all media and every
 *   unrelated part stay byte-for-byte intact; only the story part's own
 *   bytes change, and only after the full candidate/reimport correspondence
 *   proof passes (`verifyRichStoryModelCorrespondence`).
 */
import { createHash } from 'crypto'
import type { OoxmlZipPart } from '../ooxml-zip'
import {
  isWordStoryImageSpec, isWordStoryRichModel, richStoryModelBlockIds, type WordStoryImageSpec
} from '../../shared/word-story-rich'
import { parseXml } from './xml'
import type { WordStory } from '../../shared/word-stories'
import {
  importRichWordStoryPart, proveRichWordStoryPart, renderRichWordStoryPartBound,
  verifyRichStoryModelCorrespondence, type WordStoryRichContext, type WordStoryRichProof
} from './story-rich-authoring'

const sha256 = (bytes: Buffer | string): string => 'sha256:' + createHash('sha256').update(bytes).digest('hex')

/** Media reachable through the captured story part's own relationships. */
export interface WordStoryBoundMedia {
  relationshipId: string
  target: string
  partName: string
  checksum: string
  mediaType: WordStoryImageSpec['mediaType']
}

export interface WordStoryRichEditPreparation {
  kind: 'header' | 'footer'
  variant: 'default' | 'first' | 'even'
  partName: string
  /** sha256 of the live captured bytes — the staleness binding for apply. */
  checksum: string
  /** The story part's relationships part name, when it has one. */
  relationshipsPart: string | null
  /** Semantically reimported rich model — the editable source of truth. */
  model: Record<string, unknown>
  /** Media the edited model may reference (checksum-bound, story-rel-owned). */
  media: WordStoryBoundMedia[]
}

function boundStoryPart(parts: OoxmlZipPart[], story: WordStory): { part: OoxmlZipPart; partName: string } {
  if (!story || typeof story !== 'object' || (story.kind !== 'header' && story.kind !== 'footer')) {
    throw new Error('Invalid Word story kind')
  }
  if (!story.partName || !story.relationshipId || !story.checksum) {
    throw new Error('Rich story editing requires a bound captured story')
  }
  const part = parts.find(item => item.name === story.partName)
  if (!part) throw new Error('Captured Word story part is missing from the package')
  return { part, partName: story.partName }
}

function storyRelationshipsXml(parts: OoxmlZipPart[], partName: string): { name: string; xml: string } | null {
  const relsName = `word/_rels/${partName.slice('word/'.length)}.rels`
  const rels = parts.find(item => item.name === relsName)
  return rels ? { name: relsName, xml: rels.data.toString('utf8') } : null
}

function boundMedia(parts: OoxmlZipPart[], relsXml: string | null, ctx: WordStoryRichContext): WordStoryBoundMedia[] {
  if (!relsXml) return []
  const root = parseXml(relsXml).children.find(node => node.type === 'tag')
  if (!root || !('children' in root)) throw new Error('Invalid Word story relationships')
  const entries: WordStoryBoundMedia[] = []
  for (const node of root.children) {
    if (node.type !== 'tag' || !('attribs' in node)) continue
    const { Id, Type, Target, TargetMode } = node.attribs
    if (!Type || !Type.endsWith('/image')) continue
    if (!Id || !Target || TargetMode !== undefined) throw new Error('Unsupported Word story image relationship')
    const partName = `word/${Target}`
    const trusted = ctx.media.find(entry => entry.partName === partName)
    const part = parts.find(item => item.name === partName)
    if (!trusted || !part || sha256(part.data) !== trusted.checksum) {
      throw new Error('Captured Word story references untrusted media')
    }
    entries.push({ relationshipId: Id, target: Target, partName, checksum: trusted.checksum, mediaType: trusted.mediaType })
  }
  return entries
}

/**
 * Prepare a captured story for rich editing: verify the staleness binding,
 * semantically reimport its bytes against its own relationship graph and the
 * trusted package context, and return the editable model plus the media the
 * story may reference. Throws (refuses) on stale bytes, missing parts or any
 * unmodeled content.
 */
export function prepareRichWordStoryEdit(parts: OoxmlZipPart[], story: WordStory,
  ctx: WordStoryRichContext): WordStoryRichEditPreparation {
  if (ctx.parts !== parts) throw new Error('Word story rich context must be bound to the package under edit')
  const { part, partName } = boundStoryPart(parts, story)
  if (sha256(part.data) !== story.checksum) {
    throw new Error('Captured Word story bytes do not match the story checksum')
  }
  const rels = storyRelationshipsXml(parts, partName)
  const model = importRichWordStoryPart(part.data, rels?.xml ?? null, ctx)
  return {
    kind: story.kind, variant: story.variant, partName, checksum: story.checksum!,
    relationshipsPart: rels?.name ?? null, model, media: boundMedia(parts, rels?.xml ?? null, ctx)
  }
}

export interface AppliedRichWordStoryEdit {
  partName: string
  previousChecksum: string
  checksum: string
  bytes: Buffer
  proof: WordStoryRichProof
}

/**
 * Apply a reviewed rich model to a captured story part. The candidate model
 * is validated, every image resolves to a pre-existing story relationship by
 * content checksum, the rendered bytes are proved against the exact model
 * (fields/styles/numbering/tables/images), and only then is the part
 * replaced in place. The relationship graph and all other parts are never
 * touched.
 */
export function applyRichWordStoryEdit(parts: OoxmlZipPart[], story: WordStory,
  model: Record<string, unknown>, ctx: WordStoryRichContext): AppliedRichWordStoryEdit {
  if (ctx.parts !== parts) throw new Error('Word story rich context must be bound to the package under edit')
  if (!isWordStoryRichModel(model)) throw new Error('Invalid rich Word story model')
  const preparation = prepareRichWordStoryEdit(parts, story, ctx)
  const byChecksum = new Map(preparation.media.map(entry => [`${entry.checksum}:${entry.mediaType}`, entry]))
  const rendered = renderRichWordStoryPartBound(
    { kind: story.kind, variant: story.variant, model }, ctx,
    (spec, mediaPartName) => {
      if (!isWordStoryImageSpec(spec)) throw new Error('Invalid Word story image')
      const bound = byChecksum.get(`${spec.checksum}:${spec.mediaType}`)
      if (!bound || bound.partName !== mediaPartName) {
        throw new Error('Word story image is not referenced by the captured story relationships')
      }
      return { relationshipId: bound.relationshipId, target: bound.target }
    })
  const relsXml = storyRelationshipsXml(parts, preparation.partName)?.xml ?? null
  const blockIds = richStoryModelBlockIds(model)
  const proof = proveRichWordStoryPart(rendered.bytes, story.kind, blockIds, relsXml)
  verifyRichStoryModelCorrespondence(model, proof, rendered.images)
  // Reimport correspondence: the candidate bytes re-read as the same model.
  const reimported = importRichWordStoryPart(rendered.bytes, relsXml, ctx)
  const strip = (value: unknown): unknown => JSON.parse(JSON.stringify(value, (key, entry) => {
    if (key === 'blockId') return undefined
    if (key === 'marks' && Array.isArray(entry)) {
      return [...entry].sort((a, b) => String(a.type).localeCompare(String(b.type)))
    }
    return entry
  }))
  const clean = (node: unknown): void => {
    if (!node || typeof node !== 'object') return
    if (Array.isArray(node)) return node.forEach(clean)
    const record = node as Record<string, unknown>
    if (record.attrs && typeof record.attrs === 'object' && !Object.keys(record.attrs as object).length) {
      delete record.attrs
    }
    Object.values(record).forEach(clean)
  }
  const candidateProjection = strip(model), reimportedProjection = strip(reimported)
  clean(candidateProjection); clean(reimportedProjection)
  if (JSON.stringify(candidateProjection) !== JSON.stringify(reimportedProjection)) {
    throw new Error('Word story reimport does not match the candidate model')
  }
  // All checks passed: replace only the story part's bytes.
  const part = parts.find(item => item.name === preparation.partName)!
  part.data = rendered.bytes
  return {
    partName: preparation.partName, previousChecksum: preparation.checksum,
    checksum: proof.checksum, bytes: rendered.bytes, proof
  }
}
