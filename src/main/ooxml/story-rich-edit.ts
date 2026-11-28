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
 * - Existing relationships are never removed/rebound. Newly reused, verified
 *   package images receive collision-free entries in this story's own graph.
 * - All media, document relationships and unrelated parts remain byte-identical.
 *   Only the story, required appended image relationships and (if necessary)
 *   their content-type declaration change, after candidate/reimport proof.
 */
import { createHash } from 'crypto'
import { isDeepStrictEqual } from 'node:util'
import { storyRowColumns, type StoryCellProperties } from '../../shared/word-story-cells'
import type { OoxmlZipPart } from '../ooxml-zip'
import {
  isWordStoryImageSpec, isWordStoryRichModel, richStoryModelBlockIds, WORD_STORY_TABLE_NODE,
  type WordStoryImageSpec
} from '../../shared/word-story-rich'
import { attribute, children, name, parseXml, escapeXml } from './xml'
import type { WordStory } from '../../shared/word-stories'
import {
  assertRichStoryReimportEquality, importRichWordStoryPart, proveRichWordStoryPart, renderRichWordStoryPartBound,
  verifyRichStoryCharacterStyles, verifyRichStoryModelCorrespondence,
  type WordStoryRichContext, type WordStoryRichProof
} from './story-rich-authoring'
import {
  parseWordTableLook, WORD_STORY_AUTHORED_TABLE_LOOK, type WordTableLook
} from './story-table-look'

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
  if (!/^word\/[a-zA-Z0-9_.-]+\.xml$/.test(story.partName)) throw new Error('Rich story editing requires a top-level Word story part')
  const part = parts.find(item => item.name === story.partName)
  if (!part) throw new Error('Captured Word story part is missing from the package')
  return { part, partName: story.partName }
}

function storyRelationshipsXml(parts: OoxmlZipPart[], partName: string): { name: string; xml: string } | null {
  const relsName = `word/_rels/${partName.slice('word/'.length)}.rels`
  const rels = parts.find(item => item.name === relsName)
  return rels ? { name: relsName, xml: rels.data.toString('utf8') } : null
}

/** Captured tables of a story part, in document order (top-level `w:tbl`). */
function capturedTables(parts: OoxmlZipPart[], partName: string): Array<{ look: WordTableLook | null; rows: number; columns: number }> {
  const part = parts.find(item => item.name === partName)
  if (!part) throw new Error('Captured Word story part is missing from the package')
  const root = parseXml(part.data.toString('utf8')).children.find(node => node.type === 'tag')
  if (!root) throw new Error('Invalid captured Word story part')
  return children(root).filter(node => name(node) === 'w:tbl').map(table => {
    const rows = children(table).filter(node => name(node) === 'w:tr')
    return {
      look: parseWordTableLook(children(table).find(node => name(node) === 'w:tblPr')),
      rows: rows.length,
      columns: rows.length ? children(rows[0]).filter(node => name(node) === 'w:tc').reduce((total, cell) => {
        const pr = children(cell).find(node => name(node) === 'w:tcPr')
        const span = pr && children(pr).find(node => name(node) === 'w:gridSpan')
        return total + Number(span ? attribute(span, 'val') : 1)
      }, 0) : 0
    }
  })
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
 * content checksum, each captured table's `w:tblLook` is preserved for the
 * table at the same position (new tables get the authored look, and a grown
 * table set must keep the captured prefix's geometry so a look is never
 * reattributed to a different table). Source-specific table layouts additionally
 * pin the table identity, position, dimensions and all modeled layout values.
 * The rendered bytes are proved against
 * the exact model (fields/styles/numbering/tables/images/character
 * styles/tab stops), and only then is the part replaced in place. The
 * relationship graph and all other parts are never touched.
 */
export function applyRichWordStoryEdit(parts: OoxmlZipPart[], story: WordStory,
  model: Record<string, unknown>, ctx: WordStoryRichContext): AppliedRichWordStoryEdit {
  if (ctx.parts !== parts) throw new Error('Word story rich context must be bound to the package under edit')
  if (!isWordStoryRichModel(model)) throw new Error('Invalid rich Word story model')
  const preparation = prepareRichWordStoryEdit(parts, story, ctx)
  const captured = capturedTables(parts, preparation.partName)
  const candidateTables = ((model.content || []) as Array<Record<string, unknown>>)
    .filter(block => block.type === WORD_STORY_TABLE_NODE)
  const sourceTables = (preparation.model.content as Array<Record<string, unknown>>)
    .filter(block => block.type === WORD_STORY_TABLE_NODE)
  // Layout belongs to the pinned source, not the renderer. Keep its table's
  // identity, table position and dimensions fixed; don't graft it onto another.
  for (let index = 0; index < Math.max(sourceTables.length, candidateTables.length); index++) {
    const source = sourceTables[index], candidate = candidateTables[index]
    const sourceAttrs = source?.attrs as Record<string, unknown> | undefined
    const candidateAttrs = candidate?.attrs as Record<string, unknown> | undefined
    if (!sourceAttrs?.layout && !candidateAttrs?.layout) continue
    const sourceRows = source?.content as Array<{ content: unknown[] }> | undefined
    const candidateRows = candidate?.content as Array<{ content: unknown[] }> | undefined
    const topology = (rows: typeof sourceRows) => rows?.map(row => row.content.map(cell => {
      const attrs = (cell as { attrs?: StoryCellProperties }).attrs
      return [attrs?.colSpan ?? 1, attrs?.verticalMerge ?? null]
    }))
    if (!isDeepStrictEqual(sourceAttrs?.layout, candidateAttrs?.layout) ||
      sourceAttrs?.blockId !== candidateAttrs?.blockId ||
      sourceRows?.length !== candidateRows?.length || !isDeepStrictEqual(topology(sourceRows), topology(candidateRows))) {
      throw new Error('Captured story table layout or ownership changed')
    }
  }
  const modelTables = ((model.content || []) as Array<Record<string, unknown>>)
    .filter(block => block.type === WORD_STORY_TABLE_NODE)
    .map(block => {
      const rows = (block.content || []) as Array<{ content?: Array<{ attrs?: StoryCellProperties }> }>
      return { rows: rows.length, columns: storyRowColumns(rows[0]?.content ?? []) }
    })
  if (modelTables.length > captured.length && captured.length) {
    for (let index = 0; index < captured.length; index++) {
      if (captured[index].rows !== modelTables[index].rows || captured[index].columns !== modelTables[index].columns) {
        throw new Error('Captured story table geometry changed; refusing to reattribute the table look')
      }
    }
  }
  const tableLooks: Array<WordTableLook | null> = modelTables.map((_table, index) =>
    index < captured.length ? captured[index].look : WORD_STORY_AUTHORED_TABLE_LOOK)
  const byChecksum = new Map(preparation.media.map(entry => [`${entry.checksum}:${entry.mediaType}`, entry]))
  const originalRels = storyRelationshipsXml(parts, preparation.partName)
  const relXml = originalRels?.xml ?? '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"/>'
  const relRoot = parseXml(relXml).children.find(node => node.type === 'tag')
  if (!relRoot || !('name' in relRoot)) throw new Error('Invalid captured story relationships')
  const ids = new Set(children(relRoot).flatMap(node => 'attribs' in node ? [node.attribs.Id] : []))
  const additions: string[] = []
  const relPrefix = relRoot.name.includes(':') ? relRoot.name.split(':')[0] + ':' : ''
  const rendered = renderRichWordStoryPartBound(
    { kind: story.kind, variant: story.variant, model }, ctx,
    (spec, mediaPartName) => {
      if (!isWordStoryImageSpec(spec)) throw new Error('Invalid Word story image')
      const key = `${spec.checksum}:${spec.mediaType}`
      let bound = byChecksum.get(key)
      if (!bound) {
        let index = 1
        while (ids.has(`lexicon-story-image-${index}`)) index++
        const relationshipId = `lexicon-story-image-${index}`
        ids.add(relationshipId)
        bound = { relationshipId, target: mediaPartName.slice(5), partName: mediaPartName,
          checksum: spec.checksum, mediaType: spec.mediaType }
        byChecksum.set(key, bound)
        additions.push(`<${relPrefix}Relationship Id="${relationshipId}" Type="${ctx.relationshipNamespace}/image" Target="${escapeXml(bound.target)}"/>`)
      }
      if (bound.partName !== mediaPartName) throw new Error('Word story media binding changed')
      return { relationshipId: bound.relationshipId, target: bound.target }
    },
    { tableLooks, preserveTableLayouts: true })
  const append = (xml: string, rootName: string, value: string): string => {
    const close = xml.lastIndexOf(`</${rootName}>`)
    if (close >= 0) return xml.slice(0, close) + value + xml.slice(close)
    const selfClose = xml.lastIndexOf('/>')
    if (selfClose < 0) throw new Error('Invalid XML publication root')
    return xml.slice(0, selfClose) + '>' + value + `</${rootName}>` + xml.slice(selfClose + 2)
  }
  const relsXml = additions.length ? append(relXml, relRoot.name, additions.join('')) : originalRels?.xml ?? null
  const blockIds = richStoryModelBlockIds(model)
  const proof = proveRichWordStoryPart(rendered.bytes, story.kind, blockIds, relsXml)
  verifyRichStoryModelCorrespondence(model, proof, rendered.images)
  verifyRichStoryCharacterStyles(proof, ctx)
  if (JSON.stringify(proof.tableLooks) !== JSON.stringify(tableLooks)) {
    throw new Error('Word story table look does not match the captured table look')
  }
  // Reimport correspondence: the candidate bytes re-read as the same model.
  assertRichStoryReimportEquality(model, importRichWordStoryPart(rendered.bytes, relsXml, ctx))
  if (additions.length) {
    const relsName = `word/_rels/${preparation.partName.slice(5)}.rels`
    const types = parts.find(part => part.name === '[Content_Types].xml')
    if (!types) throw new Error('Missing package content types')
    const typesXml = types.data.toString()
    const root = parseXml(typesXml).children.find(node => node.type === 'tag')
    if (!root || !('name' in root)) throw new Error('Invalid package content types')
    const declared = children(root).some(node => 'attribs' in node &&
      (node.attribs.Extension === 'rels' || node.attribs.PartName === '/' + relsName) &&
      node.attribs.ContentType === 'application/vnd.openxmlformats-package.relationships+xml')
    const prefix = root.name.includes(':') ? root.name.split(':')[0] + ':' : ''
    const nextTypes = declared ? typesXml : append(typesXml, root.name,
      `<${prefix}Override PartName="/${relsName}" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>`)
    const relsPart = parts.find(part => part.name === relsName)
    if (relsPart) relsPart.data = Buffer.from(relsXml!)
    else parts.push({ name: relsName, data: Buffer.from(relsXml!) })
    if (!declared) types.data = Buffer.from(nextTypes)
  }
  // All checks passed: replace only the story part's bytes.
  const part = parts.find(item => item.name === preparation.partName)!
  part.data = rendered.bytes
  return {
    partName: preparation.partName, previousChecksum: preparation.checksum,
    checksum: proof.checksum, bytes: rendered.bytes, proof
  }
}
