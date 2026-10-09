/**
 * Structural Word section publication for captured packages.
 *
 * Structural edits — splitting a section, joining/removing sections and
 * moving `w:sectPr` carriers — are expressed entirely through stable block
 * identities from the canonical model. Renderer offsets are never trusted:
 * every anchor is rebound through the `blockId` order the caller supplies and
 * the package body is proven to match that order before any byte changes.
 *
 * Retention rules:
 * - Carrier moves relocate the captured `w:sectPr` bytes verbatim, so unknown
 *   children, attributes and namespace aliases survive at their schema
 *   position; only semantic changes re-render the managed elements.
 * - Removing a joined section detaches its carrier `w:sectPr` (and an emptied
 *   `w:pPr` wrapper) and never adds blank paragraphs: a carrier paragraph is
 *   dropped only when it is provably empty and the canonical model dropped
 *   its identity.
 * - The final body-level `w:sectPr` is never detached or moved.
 *
 * The API is split for the canonical prepare/ack/save flow:
 * `prepareStructuralSectionChange` is pure and returns the exact canonical
 * target snapshot (stable identities + rebound anchors) for acknowledgement;
 * `compileStructuralSectionChange` re-validates the acknowledged preparation
 * against the source package and only then rewrites `word/document.xml`.
 */
import { createHash } from 'crypto'
import { writeZipParts } from '../ooxml-zip'
import { OoxmlPackage } from './package-store'
import { children, name, raw, type XmlNode } from './xml'
import { documentContext, type DocumentContext } from './section-authoring'
import { importSections, renderSectionPr, storyRelationshipIds } from './sections'
import {
  isWordSections, normalizePageNumbering, sameSectionSemantics,
  type WordSection, type WordSectionStorySlot, type WordSections
} from '../../shared/ooxml-sections'

const isBlockId = (value: unknown): value is string =>
  typeof value === 'string' && /^[a-zA-Z0-9_-]{1,128}$/.test(value)
const sha256 = (bytes: Buffer | string): string => createHash('sha256').update(bytes).digest('hex')

/** Canonical body identity order plus the section catalog indexing into it. */
export interface StructuralSectionInput {
  /** Stable block identities in body order, parallel to the package body blocks. */
  blockIds: string[]
  /** Canonical sections; non-final anchors index into `blockIds`, the final section anchors to -1. */
  sections: WordSections
}

export type StructuralSectionChangeKind = 'retain' | 'semantics' | 'split' | 'join' | 'carrier-move' | 'remove'

export interface StructuralSectionChange {
  kind: StructuralSectionChangeKind
  /** Section index in the catalog the change refers to (target for split/move/retain, source for join/remove). */
  section: number
  /** Carrier paragraph identity; null for the body-level final section. */
  hostBlockId: string | null
}

/** Pairing of a detached source carrier with a target section reusing its raw bytes. */
export interface StructuralCarrierMove { target: number; sourceHost: string }

export interface StructuralSectionProvenance {
  sourceSections: number
  targetSections: number
  removedCarriers: number
  moves: number
}

export interface StructuralSectionPreparation {
  /** Exact canonical target snapshot: validated sections with anchors rebound through stable identities. */
  sections: WordSections
  /** Resulting body block identity order (obsolete empty carriers dropped). */
  blockIds: string[]
  /** Carrier paragraph identities removed from the body; each must compile to a provably empty paragraph. */
  removedCarrierBlockIds: string[]
  changes: StructuralSectionChange[]
  moves: StructuralCarrierMove[]
  /** True when any retained section's semantics change, not only the structure. */
  semanticsChanged: boolean
  provenance: StructuralSectionProvenance
}

interface CarrierMap { hosts: string[] }

function validateInput(input: StructuralSectionInput, label: string): CarrierMap {
  if (!Array.isArray(input.blockIds) || !input.blockIds.length || input.blockIds.length > 10000 ||
    input.blockIds.some(id => !isBlockId(id)) || new Set(input.blockIds).size !== input.blockIds.length) {
    throw new Error(`Invalid ${label} Word block identities`)
  }
  if (!isWordSections(input.sections)) throw new Error(`Invalid ${label} Word sections`)
  const last = input.sections.sections.length - 1
  const hosts: string[] = []
  input.sections.sections.forEach((section, index) => {
    if (index === last) {
      if (section.anchor !== -1) throw new Error(`${label} final Word section must anchor to the body-level properties`)
      return
    }
    if (!Number.isInteger(section.anchor) || (section.anchor as number) < 0 ||
      (section.anchor as number) >= input.blockIds.length) {
      throw new Error(`${label} Word section anchor falls outside the body`)
    }
    if (index > 0 && (section.anchor as number) <= (input.sections.sections[index - 1].anchor as number)) {
      throw new Error(`${label} Word section anchors overlap`)
    }
    hosts.push(input.blockIds[section.anchor as number])
  })
  if (new Set(hosts).size !== hosts.length) throw new Error(`${label} Word section carriers are not distinct`)
  return { hosts }
}

/**
 * Pure structural planning over two canonical snapshots. The next body order
 * must be the previous order minus removed carrier identities; no reordering,
 * no renderer offsets. The returned snapshot is exactly what the caller must
 * acknowledge and persist as canonical metadata.
 */
export function prepareStructuralSectionChange(
  before: StructuralSectionInput, next: StructuralSectionInput
): StructuralSectionPreparation {
  const source = validateInput(before, 'source')
  const target = validateInput(next, 'target')
  const beforeIds = new Set(before.blockIds)
  const nextIds = new Set(next.blockIds)
  const removedIds = before.blockIds.filter(id => !nextIds.has(id))
  const removed = new Set(removedIds)
  const expected = before.blockIds.filter(id => !removed.has(id))
  if (expected.length !== next.blockIds.length || expected.some((id, index) => next.blockIds[index] !== id) ||
    next.blockIds.some(id => !beforeIds.has(id))) {
    throw new Error('Word body identity order changed beyond structural carrier removal')
  }
  const sourceCarriers = new Set(source.hosts)
  const targetCarriers = new Set(target.hosts)
  for (const id of removedIds) {
    if (!sourceCarriers.has(id)) throw new Error('Only empty Word section carrier paragraphs may be removed')
  }
  // Pair detached source carriers with identically-semanticed target sections
  // on fresh hosts: those are carrier moves and keep the captured raw bytes.
  const detached = source.hosts.filter(host => !targetCarriers.has(host))
  const pairedSources = new Set<string>()
  const moves: StructuralCarrierMove[] = []
  const changes: StructuralSectionChange[] = []
  let semanticsChanged = false
  const lastBefore = before.sections.sections.length - 1
  next.sections.sections.forEach((section, index) => {
    const host = index === next.sections.sections.length - 1 ? null : target.hosts[index]
    if (host === null) {
      const matched = before.sections.sections[lastBefore]
      if (!sameSectionSemantics(section, matched)) {
        semanticsChanged = true
        changes.push({ kind: 'semantics', section: index, hostBlockId: null })
      } else changes.push({ kind: 'retain', section: index, hostBlockId: null })
      return
    }
    const sourceIndex = source.hosts.indexOf(host)
    if (sourceIndex !== -1) {
      if (!sameSectionSemantics(section, before.sections.sections[sourceIndex])) {
        semanticsChanged = true
        changes.push({ kind: 'semantics', section: index, hostBlockId: host })
      } else changes.push({ kind: 'retain', section: index, hostBlockId: host })
      return
    }
    const moveSource = detached.find(candidate => !pairedSources.has(candidate) &&
      sameSectionSemantics(section, before.sections.sections[source.hosts.indexOf(candidate)]))
    if (moveSource) {
      pairedSources.add(moveSource)
      moves.push({ target: index, sourceHost: moveSource })
      changes.push({ kind: 'carrier-move', section: index, hostBlockId: host })
      return
    }
    changes.push({ kind: 'split', section: index, hostBlockId: host })
  })
  detached.forEach(host => {
    const sourceIndex = source.hosts.indexOf(host)
    if (pairedSources.has(host)) return
    changes.push({ kind: removed.has(host) ? 'remove' : 'join', section: sourceIndex, hostBlockId: host })
  })
  changes.sort((a, b) => a.section - b.section)
  return {
    sections: next.sections,
    blockIds: [...next.blockIds],
    removedCarrierBlockIds: removedIds,
    changes,
    moves,
    semanticsChanged,
    provenance: {
      sourceSections: before.sections.sections.length,
      targetSections: next.sections.sections.length,
      removedCarriers: removedIds.length,
      moves: moves.length
    }
  }
}

/** True when the preparation leaves every byte of the package unchanged. */
export function isStructuralNoOp(preparation: StructuralSectionPreparation): boolean {
  return !preparation.semanticsChanged && !preparation.removedCarrierBlockIds.length &&
    !preparation.moves.length && preparation.changes.every(change => change.kind === 'retain')
}

const contentChildren = (node: XmlNode): XmlNode[] =>
  children(node).filter(child => name(child) || (child.type === 'text' && child.data.trim()))

function carrierSectPr(paragraph: XmlNode): XmlNode | undefined {
  if (name(paragraph) !== 'w:p') throw new Error('Word section carriers must be paragraphs')
  const properties = children(paragraph).find(node => name(node) === 'w:pPr')
  const embedded = properties ? children(properties).filter(node => name(node) === 'w:sectPr') : []
  if (embedded.length > 1) throw new Error('Ambiguous Word section carrier paragraph')
  return embedded[0]
}

interface XmlEdit { start: number; end: number; text: string }

/**
 * Rebuild one carrier paragraph: detach its current `w:sectPr` when
 * `detach`, then attach `attachXml` at the schema position (before the
 * paragraph-mark `w:rPr`, else appended). A detached paragraph that is
 * provably an empty shell is removed outright when the canonical model
 * dropped its identity — never left behind as a blank paragraph.
 */
function rebuildCarrier(xml: string, paragraph: XmlNode, detach: boolean, attachXml: string | null,
  allowRemove: boolean): XmlEdit {
  const prefix = 'name' in paragraph && paragraph.name.includes(':') ? paragraph.name.split(':')[0] : 'w'
  const properties = children(paragraph).find(node => name(node) === 'w:pPr')
  const sectPr = carrierSectPr(paragraph)
  if (detach && !sectPr) throw new Error('Word section carrier properties missing')
  const runs = contentChildren(paragraph).filter(node => name(node) !== 'w:pPr')
  const residual = properties ? contentChildren(properties).filter(node => !(detach && node === sectPr)) : []
  if (detach && !attachXml && allowRemove && (runs.length > 0 || residual.length > 0)) {
    throw new Error('Nonempty Word section carrier paragraph is missing from the canonical model')
  }
  if (detach && !attachXml && allowRemove && !runs.length && !residual.length) {
    // Obsolete empty carrier: drop the paragraph entirely rather than leaving a blank line.
    return { start: paragraph.startIndex!, end: paragraph.endIndex! + 1, text: '' }
  }
  if (!properties) {
    if (!attachXml) throw new Error('Word section carrier properties missing')
    const paragraphRaw = raw(xml, paragraph)
    const opening = paragraphRaw.match(/^<[^>]+>/)![0]
    const wrapper = `<${prefix}:pPr>${attachXml}</${prefix}:pPr>`
    if (opening.endsWith('/>')) {
      const close = 'name' in paragraph ? paragraph.name : `${prefix}:p`
      return { start: paragraph.startIndex!, end: paragraph.endIndex! + 1,
        text: `${opening.slice(0, -2)}>${wrapper}</${close}>` }
    }
    return { start: paragraph.startIndex!, end: paragraph.startIndex! + opening.length, text: opening + wrapper }
  }
  const propertiesRaw = raw(xml, properties)
  const tag = 'name' in properties ? properties.name : `${prefix}:pPr`
  let inner = propertiesRaw.endsWith('/>') ? '' :
    propertiesRaw.slice(propertiesRaw.indexOf('>') + 1, propertiesRaw.lastIndexOf('</'))
  if (detach && sectPr) {
    const sectPrRaw = raw(xml, sectPr)
    const at = inner.indexOf(sectPrRaw)
    if (at < 0 || inner.indexOf(sectPrRaw, at + 1) >= 0) throw new Error('Word section carrier properties are ambiguous')
    inner = inner.slice(0, at) + inner.slice(at + sectPrRaw.length)
  }
  if (!residual.length && !attachXml) {
    // The wrapper held only the detached properties: remove it, keep the runs.
    const paragraphRaw = raw(xml, paragraph)
    return { start: paragraph.startIndex!, end: paragraph.endIndex! + 1,
      text: paragraphRaw.slice(0, properties.startIndex! - paragraph.startIndex!) +
        paragraphRaw.slice(properties.endIndex! + 1 - paragraph.startIndex!) }
  }
  if (attachXml) {
    // Schema order: `w:sectPr` precedes the paragraph-mark `w:rPr`.
    const mark = children(properties).find(node => name(node) === 'w:rPr' && node !== sectPr)
    if (mark && !(detach && sectPr && mark.startIndex! < sectPr.startIndex!)) {
      const markRaw = raw(xml, mark)
      const at = inner.indexOf(markRaw)
      if (at < 0) throw new Error('Word section carrier paragraph mark unavailable')
      inner = inner.slice(0, at) + attachXml + inner.slice(at)
    } else inner += attachXml
  }
  const opening = propertiesRaw.match(/^<[^>]+>/)![0].replace(/\/>$/, '>')
  return { start: properties.startIndex!, end: properties.endIndex! + 1, text: `${opening}${inner}</${tag}>` }
}

export interface StructuralSectionResult {
  bytes: Buffer
  /** Echo of the acknowledged target snapshot actually realized. */
  sections: WordSections
  removedCarrierBlockIds: string[]
  provenance: StructuralSectionProvenance & {
    documentXmlBefore: string
    documentXmlAfter: string
    packageBefore: string
    packageAfter: string
  }
}

/** Resolve a captured story slot target to its relationship id; authored targets are refused. */
function capturedStoryResolver(context: DocumentContext): (slot: WordSectionStorySlot) => string {
  const catalog = storyRelationshipIds(context.parts)
  return slot => {
    const binding = catalog.get(slot.target)
    if (!binding || binding.kind !== slot.kind) {
      throw new Error(`Word section story target requires a captured relationship: ${slot.target}`)
    }
    return binding.id
  }
}

function renderTarget(context: DocumentContext, section: WordSection, original: XmlNode | undefined): string {
  if (!section.layout && !original) {
    throw new Error('Captured Word section semantics require explicit geometry; move the carrier without edits instead')
  }
  return renderSectionPr(section, original, context.xml, context.wordNamespace, capturedStoryResolver(context))
}

/**
 * Compile an acknowledged preparation against the captured source package.
 * The captured catalog must match `before` exactly (anchors and semantics);
 * the output is re-imported and proven against the target snapshot before the
 * bytes leave this module. An exact no-op returns a byte copy unchanged.
 */
export function compileStructuralSectionChange(
  bytes: Buffer, before: StructuralSectionInput, preparation: StructuralSectionPreparation
): StructuralSectionResult {
  const source = validateInput(before, 'source')
  if (!isWordSections(preparation.sections)) throw new Error('Invalid prepared Word sections')
  const context = documentContext(bytes)
  if (context.blocks.length !== before.blockIds.length) {
    throw new Error('Word package body does not match the acknowledged block identities')
  }
  const captured = importSections({ body: context.body, xml: context.xml, parts: context.parts })
  if (!captured.sections || captured.sections.sections.length !== before.sections.sections.length) {
    throw new Error('Word section baseline does not match the source package')
  }
  captured.sections.sections.forEach((section, index) => {
    if (section.anchor !== before.sections.sections[index].anchor ||
      !sameSectionSemantics(section, before.sections.sections[index])) {
      throw new Error('Word section baseline does not match the source package')
    }
  })
  const targetSections = preparation.sections.sections
  const targetHosts = targetSections.slice(0, -1).map(section => preparation.blockIds[section.anchor as number])
  if (targetHosts.some(host => !isBlockId(host))) throw new Error('Prepared Word section anchors do not resolve')
  if (isStructuralNoOp(preparation)) {
    const copy = new OoxmlPackage(bytes).original()
    return { bytes: copy, sections: preparation.sections, removedCarrierBlockIds: [], provenance: {
      ...preparation.provenance, documentXmlBefore: sha256(context.xml), documentXmlAfter: sha256(context.xml),
      packageBefore: sha256(bytes), packageAfter: sha256(copy)
    } }
  }
  const sourceIndexByHost = new Map(source.hosts.map((host, index) => [host, index]))
  const targetHostSet = new Set(targetHosts)
  const moves = new Map(preparation.moves.map(move => [move.target, move.sourceHost]))
  const edits: XmlEdit[] = []
  const detachedRaw = new Map<string, string>()
  const detachedHosts = source.hosts.filter(host => !targetHostSet.has(host))
  // Pass 1: detach obsolete carriers, dropping provably empty paragraphs.
  for (const host of detachedHosts) {
    const paragraph = context.blocks[before.blockIds.indexOf(host)]
    const sectPr = carrierSectPr(paragraph)
    if (!sectPr) throw new Error('Word section carrier mismatch')
    detachedRaw.set(host, raw(context.xml, sectPr))
    edits.push(rebuildCarrier(context.xml, paragraph, true, null, preparation.removedCarrierBlockIds.includes(host)))
  }
  // Pass 2: retain, re-render, move or create target carriers.
  targetSections.forEach((section, index) => {
    if (index === targetSections.length - 1) {
      if (!sameSectionSemantics(section, before.sections.sections[before.sections.sections.length - 1])) {
        const original = captured.nodes[captured.nodes.length - 1]
        edits.push({ start: original.startIndex!, end: original.endIndex! + 1, text: renderTarget(context, section, original) })
      }
      return
    }
    const host = targetHosts[index]
    const paragraph = context.blocks[before.blockIds.indexOf(host)]
    if (name(paragraph) !== 'w:p') throw new Error('Word section anchors must reference a paragraph block')
    const sourceIndex = sourceIndexByHost.get(host)
    if (sourceIndex !== undefined) {
      // In-place carrier: identical semantics keep the raw bytes untouched.
      if (sameSectionSemantics(section, before.sections.sections[sourceIndex])) return
      edits.push(rebuildCarrier(context.xml, paragraph, true,
        renderTarget(context, section, captured.nodes[sourceIndex]), false))
      return
    }
    if (carrierSectPr(paragraph)) throw new Error('Word section host paragraph already carries section properties')
    const movedHost = moves.get(index)
    if (movedHost) {
      const retained = detachedRaw.get(movedHost)
      const movedSource = before.sections.sections[sourceIndexByHost.get(movedHost)!]
      if (!retained || !sameSectionSemantics(section, movedSource)) throw new Error('Word section carrier move mismatch')
      edits.push(rebuildCarrier(context.xml, paragraph, false, retained, false))
      return
    }
    // Split: a fresh carrier rendered from the acknowledged section semantics.
    edits.push(rebuildCarrier(context.xml, paragraph, false, renderTarget(context, section, undefined), false))
  })
  edits.sort((a, b) => b.start - a.start)
  const xml = edits.reduce((acc, edit) => acc.slice(0, edit.start) + edit.text + acc.slice(edit.end), context.xml)
  context.part.data = Buffer.from(xml, 'utf8')
  const output = new OoxmlPackage(writeZipParts(context.parts)).original()
  verify(output, before, preparation)
  return { bytes: output, sections: preparation.sections,
    removedCarrierBlockIds: [...preparation.removedCarrierBlockIds],
    provenance: { ...preparation.provenance, documentXmlBefore: sha256(context.xml), documentXmlAfter: sha256(xml),
      packageBefore: sha256(bytes), packageAfter: sha256(output) } }
}

/** Re-import the candidate and prove the acknowledged snapshot without carrier drift. */
function verify(output: Buffer, before: StructuralSectionInput, preparation: StructuralSectionPreparation): void {
  const result = documentContext(output)
  if (result.blocks.length !== preparation.blockIds.length) {
    throw new Error('Word structural edit changed the body block count unexpectedly')
  }
  const imported = importSections({ body: result.body, xml: result.xml, parts: result.parts })
  if (!imported.sections || imported.sections.sections.length !== preparation.sections.sections.length) {
    throw new Error('Word structural edit produced an unexpected section count')
  }
  const sourceIndexByHost = new Map(
    before.sections.sections.slice(0, -1).map((section, index) =>
      [before.blockIds[section.anchor as number], index] as const))
  preparation.sections.sections.forEach((requested, index) => {
    const actual = imported.sections!.sections[index]
    if (requested.layout && JSON.stringify(actual.layout) !== JSON.stringify(requested.layout)) {
      throw new Error('Word structural edit output geometry does not match the acknowledged snapshot')
    }
    if ((actual.breakType ?? null) !== (requested.breakType ?? null) ||
      JSON.stringify(actual.columns ?? null) !== JSON.stringify(requested.columns ?? null)) {
      throw new Error('Word structural edit output does not match the acknowledged snapshot')
    }
    // Declared page numbering is verified only when the snapshot manages it;
    // unmanaged sections keep their raw `w:pgNumType` bytes (legacy catalogs).
    if (requested.pageNumbering !== undefined &&
      JSON.stringify(normalizePageNumbering(actual.pageNumbering)) !==
      JSON.stringify(normalizePageNumbering(requested.pageNumbering))) {
      throw new Error('Word structural edit output page numbering does not match the acknowledged snapshot')
    }
    // The opaque marker is imported source truth and must match exactly;
    // clearing it to smuggle a managed edit over opaque bytes is refused.
    if ((actual.pageNumberingOpaque === true) !== (requested.pageNumberingOpaque === true)) {
      throw new Error('Word structural edit output page numbering opacity does not match the acknowledged snapshot')
    }
    if (JSON.stringify(actual.pageNumberingChapter ?? null) !== JSON.stringify(requested.pageNumberingChapter ?? null)) {
      throw new Error('Word structural edit output chapter page numbering does not match the acknowledged snapshot')
    }
    if (requested.titlePage !== undefined && (actual.titlePage ?? false) !== requested.titlePage) {
      throw new Error('Word structural edit output title-page flag does not match the acknowledged snapshot')
    }
    const expectedSlots = (requested.stories || []).map(slot => `${slot.kind}:${slot.variant}:${slot.target}`).sort()
    if (expectedSlots.length &&
      JSON.stringify((actual.stories || []).map(slot => `${slot.kind}:${slot.variant}:${slot.target}`).sort()) !==
      JSON.stringify(expectedSlots)) {
      throw new Error('Word structural edit output story placement does not match the acknowledged snapshot')
    }
    if (index < preparation.sections.sections.length - 1) {
      // Raw-moved and retained carriers (geometry-less captured sections) must
      // re-import with exactly the source semantics of their origin carrier.
      const host = preparation.blockIds[requested.anchor as number]
      const move = preparation.moves.find(entry => entry.target === index)
      const origin = move ? sourceIndexByHost.get(move.sourceHost) : sourceIndexByHost.get(host)
      if (origin !== undefined && !requested.layout &&
        !sameSectionSemantics(actual, before.sections.sections[origin])) {
        throw new Error('Word structural edit changed a retained section')
      }
    }
  })
  const removedParagraphs = before.blockIds.length - preparation.blockIds.length
  if (removedParagraphs !== preparation.removedCarrierBlockIds.length) {
    throw new Error('Word structural edit removed unexpected paragraphs')
  }
}
