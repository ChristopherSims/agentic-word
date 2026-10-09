import { posix } from 'path'
import { readZipParts, writeZipParts, type OoxmlZipPart } from '../ooxml-zip'
import { OoxmlPackage } from './package-store'
import { attribute, children, name, namespace, parseXml, raw, type XmlNode } from './xml'
import { importSections, renderSectionPr, storyRelationshipNamespace } from './sections'
import { isWordPageLayout } from '../../shared/word-formatting'
import {
  effectiveStorySlots, isWordSections, normalizePageNumbering,
  type WordSection, type WordSectionStorySlot, type WordSections
} from '../../shared/ooxml-sections'

const RELATIONSHIP_NAMESPACES = [
  'http://schemas.openxmlformats.org/officeDocument/2006/relationships',
  'http://purl.oclc.org/ooxml/officeDocument/relationships'
]

/** Office `r:id` attribute lookup (mirrors the sections adapter's private helper). */
function relationshipId(node: XmlNode): string | undefined {
  if (!('attribs' in node)) return undefined
  for (const [key, value] of Object.entries(node.attribs)) {
    const pieces = key.split(':')
    if (pieces.length === 2 && pieces[1] === 'id' && RELATIONSHIP_NAMESPACES.includes(namespace(node, pieces[0]) || '')) return value
  }
  return undefined
}

export interface DocumentContext {
  parts: OoxmlZipPart[]
  part: OoxmlZipPart
  xml: string
  body: XmlNode
  blocks: XmlNode[]
  bodyLevel: XmlNode | undefined
  wordNamespace: string
}

export function documentContext(bytes: Buffer): DocumentContext {
  const parts = readZipParts(bytes).map(part => ({ name: part.name, data: Buffer.from(part.data) }))
  const part = parts.find(item => item.name === 'word/document.xml')
  if (!part) throw new Error('Word document body unavailable')
  const xml = part.data.toString('utf8')
  const documents = parseXml(xml).children.filter(node => name(node) === 'w:document')
  if (documents.length !== 1) throw new Error('Word document must have exactly one root')
  const bodies = children(documents[0]).filter(node => name(node) === 'w:body')
  if (bodies.length !== 1) throw new Error('Word document must have exactly one body')
  const prefix = 'name' in documents[0] && documents[0].name.includes(':') ? documents[0].name.split(':')[0] : ''
  const wordNamespace = namespace(documents[0], prefix)
  if (!wordNamespace) throw new Error('Word document namespace unavailable')
  const blocks = children(bodies[0]).filter(node => (name(node) || node.type === 'comment') && name(node) !== 'w:sectPr')
  const bodyLevelSiblings = children(bodies[0]).filter(node => name(node) === 'w:sectPr')
  if (bodyLevelSiblings.length > 1) throw new Error('Ambiguous Word body section properties')
  return { parts, part, xml, body: bodies[0], blocks, bodyLevel: bodyLevelSiblings[0], wordNamespace }
}

/**
 * Catalog of `kind:variant -> relationship id` for the stories the single-section
 * canonical export already generated on the body-level `w:sectPr`. Every id is
 * verified against `word/_rels/document.xml.rels` (existence, internal target and
 * matching relationship type) before it can be reused for section placement.
 */
function storyCatalog(context: DocumentContext): Map<string, string> {
  const catalog = new Map<string, string>()
  if (!context.bodyLevel) return catalog
  const relationships = context.parts.find(part => part.name === 'word/_rels/document.xml.rels')
  const relEntries: Array<{ id: string; type: string; mode?: string }> = []
  if (relationships) {
    const root = parseXml(relationships.data.toString()).children.find(node => node.type === 'tag')
    if (!root) throw new Error('Generated Word story relationships are invalid')
    for (const node of children(root).filter(node => 'attribs' in node)) {
      const attrs = (node as { attribs: Record<string, string> }).attribs
      relEntries.push({ id: attrs.Id, type: attrs.Type || '', mode: attrs.TargetMode })
    }
  }
  for (const reference of children(context.bodyLevel).filter(node => ['w:headerReference', 'w:footerReference'].includes(name(node)))) {
    const kind = name(reference) === 'w:headerReference' ? 'header' : 'footer'
    const variant = attribute(reference, 'type') || 'default'
    const id = relationshipId(reference)
    const relationship = relEntries.find(entry => entry.id === id)
    if (!id || !relationship || relationship.mode === 'External' || !relationship.type.endsWith('/' + kind)) {
      throw new Error('Generated Word story relationship is invalid')
    }
    const key = `${kind}:${variant}`
    if (catalog.has(key)) throw new Error('Duplicate generated Word story slot')
    catalog.set(key, id)
  }
  return catalog
}

function canonicalBlockCount(model: Record<string, unknown>): number {
  const content = model.content
  if (model.type !== 'doc' || !Array.isArray(content)) throw new Error('Invalid canonical document for section authoring')
  return (content as Array<{ type?: string }>).filter(node =>
    node && !['assetManifest', 'footnoteContent'].includes(String(node.type))).length
}

/** Key-order independent JSON comparison for layout/column geometry. */
function stableStringify(value: unknown): string {
  return JSON.stringify(value, (key, entry) =>
    entry && typeof entry === 'object' && !Array.isArray(entry)
      ? Object.fromEntries(Object.entries(entry as Record<string, unknown>).sort(([a], [b]) => a.localeCompare(b))) : entry)
}

interface Boundary { section: WordSection; host: XmlNode | undefined; index: number }

/** Validated, non-overlapping section boundaries against the generated package body. */
function sectionBoundaries(sections: WordSections, context: DocumentContext, expectedBlocks: number): Boundary[] {
  if (context.blocks.length !== expectedBlocks) {
    throw new Error('Word section boundaries do not match the canonical body block count')
  }
  const last = sections.sections.length - 1
  return sections.sections.map((section, index) => {
    if (index === last) {
      if (section.anchor !== undefined && section.anchor !== -1) {
        throw new Error('Final Word section must anchor to the body-level properties')
      }
      return { section, host: undefined, index: context.blocks.length - 1 }
    }
    if (section.anchor === undefined || section.anchor === -1) {
      throw new Error('Non-final Word sections require a host paragraph anchor')
    }
    const previous = index > 0 ? (sections.sections[index - 1].anchor as number) : -1
    if (!Number.isInteger(section.anchor) || section.anchor <= previous || section.anchor >= context.blocks.length) {
      throw new Error('Word section anchors overlap or fall outside the body')
    }
    const host = context.blocks[section.anchor]
    if (name(host) !== 'w:p') throw new Error('Word section anchors must reference a paragraph block')
    if (find1(host).length) throw new Error('Word section host paragraph already carries section properties')
    return { section, host, index: section.anchor }
  })
}
function find1(host: XmlNode): XmlNode[] {
  const properties = children(host).find(node => name(node) === 'w:pPr')
  return properties ? children(properties).filter(node => name(node) === 'w:sectPr') : []
}

interface XmlEdit { start: number; end: number; text: string }

/** Attach a rendered `w:sectPr` to a host paragraph, preserving its runs and properties. */
function hostEdit(context: DocumentContext, host: XmlNode, rendered: string): XmlEdit {
  const hostRaw = raw(context.xml, host)
  const prefix = 'name' in host && host.name.includes(':') ? host.name.split(':')[0] : 'w'
  const properties = children(host).find(node => name(node) === 'w:pPr')
  if (!properties) {
    const opening = hostRaw.match(/^<[^>]+>/)![0]
    const wrapper = `<${prefix}:pPr>${rendered}</${prefix}:pPr>`
    if (opening.endsWith('/>')) {
      const close = 'name' in host ? host.name : `${prefix}:p`
      return { start: host.startIndex!, end: host.endIndex!,
        text: `${opening.slice(0, -2)}>${wrapper}</${close}>` }
    }
    return { start: host.startIndex!, end: host.startIndex! + opening.length - 1, text: opening + wrapper }
  }
  const propertiesRaw = raw(context.xml, properties)
  const tag = 'name' in properties ? properties.name : `${prefix}:pPr`
  const text = propertiesRaw.endsWith('/>')
    ? `${propertiesRaw.slice(0, -2)}>${rendered}</${tag}>`
    : `${propertiesRaw.slice(0, propertiesRaw.lastIndexOf('</'))}${rendered}${propertiesRaw.slice(propertiesRaw.lastIndexOf('</'))}`
  return { start: properties.startIndex!, end: properties.endIndex!, text }
}

/** Settings part content, resolved through the relationship graph (never a bare filename guess). */
function settingsXml(parts: OoxmlZipPart[]): string | null {
  const relationships = parts.find(part => part.name === 'word/_rels/document.xml.rels')
  if (!relationships) return null
  const root = parseXml(relationships.data.toString()).children.find(node => node.type === 'tag')
  if (!root) return null
  const entries = children(root).filter(node => 'attribs' in node &&
    ['settings'].some(kind => ((node as { attribs: Record<string, string> }).attribs.Type || '')
      .endsWith('/' + kind)))
  if (entries.length !== 1) return null
  const target = (entries[0] as { attribs: Record<string, string> }).attribs.Target
  if (!target || target.includes('..')) return null
  const partName = posix.normalize(target.startsWith('/') ? target.slice(1) : posix.join('word', target))
  const part = parts.find(item => item.name === partName)
  return part ? part.data.toString() : null
}

/**
 * Post-process the single-section package produced by the canonical export into
 * a multi-section document. `attrs.wordSections` (validated) is the authority;
 * `attrs.wordPageLayout` must agree with the final section when both are present.
 * Section breaks attach to the last paragraph of each non-final section (no
 * unmodeled carrier paragraphs are added); the final section stays body-level.
 * Story slots resolve `model:<kind>:<variant>` targets against the relationship
 * ids of the stories the base export already generated; inheritance is
 * materialized explicitly per section. Anything else is refused, and the
 * resulting package is re-validated and re-imported before returning.
 */
export function applyCanonicalSections(bytes: Buffer, canonicalModel: Record<string, unknown>): Buffer {
  const attrs = (canonicalModel?.attrs ?? {}) as Record<string, unknown>
  if (attrs.wordSections === undefined || attrs.wordSections === null) return Buffer.from(bytes)
  if (!isWordSections(attrs.wordSections)) throw new Error('Invalid canonical Word sections')
  const sections = attrs.wordSections
  if (attrs.wordPageLayout !== undefined && attrs.wordPageLayout !== null) {
    if (!isWordPageLayout(attrs.wordPageLayout)) throw new Error('Invalid canonical Word page layout')
    const authority = sections.sections[sections.sections.length - 1].layout
    if (!authority || stableStringify(attrs.wordPageLayout) !== stableStringify(authority)) {
      throw new Error('Canonical Word page layout conflicts with the section geometry authority')
    }
  }
  if (sections.sections.some(section => !section.layout)) {
    throw new Error('Authored Word sections require explicit page size and margins')
  }
  // The opaque page-numbering marker is source-bound import truth; freshly
  // authored catalogs have no captured raw element to preserve, so they can
  // never declare it.
  if (sections.sections.some(section => section.pageNumberingOpaque === true)) {
    throw new Error('Authored Word sections cannot declare opaque source page numbering')
  }
  const context = documentContext(bytes)
  const boundaries = sectionBoundaries(sections, context, canonicalBlockCount(canonicalModel))
  const catalog = storyCatalog(context)
  const resolveStoryId = (slot: WordSectionStorySlot): string => {
    if (slot.target !== `model:${slot.kind}:${slot.variant}`) {
      throw new Error(`Unresolvable authored Word story target: ${slot.target}`)
    }
    const id = catalog.get(`${slot.kind}:${slot.variant}`)
    if (!id) throw new Error(`Canonical Word story was not generated: ${slot.kind}:${slot.variant}`)
    return id
  }
  const materialized = sections.sections.map((section, index) =>
    effectiveStorySlots(sections, index).map(({ kind, variant, target }) => ({ kind, variant, target })))
  // The requested catalog is the title-page authority: the base Packer export
  // infers `w:titlePg` from first-variant story presence, which is wrong for
  // dormant first slots (reference retained, default story active). Requested
  // flags therefore override the inference — the final section inherits the
  // generated body-level element and always gets an explicit flag.
  const resolved = sections.sections.map((section, index) => ({
    ...section,
    stories: materialized[index],
    titlePage: section.titlePage !== undefined ? section.titlePage :
      index === sections.sections.length - 1 ? false : undefined
  }))
  if (materialized.some(slots => slots.some(slot => slot.variant === 'even')) &&
    !(settingsXml(context.parts) || '').includes('evenAndOddHeaders')) {
    throw new Error('Even Word section stories require the generated evenAndOddHeaders setting')
  }
  // Packer sometimes generates a default empty `w:pgNumType` on the
  // body-level element; the requested catalog is the sole authority for
  // declared page counters, so undeclared numbering strips generated defaults
  // rather than letting the base renderer's inference leak through.
  if (context.bodyLevel && sections.sections[sections.sections.length - 1].pageNumbering === undefined) {
    (context.bodyLevel as unknown as { children: unknown[] }).children =
      children(context.bodyLevel).filter(node => name(node) !== 'w:pgNumType')
  }
  const edits: XmlEdit[] = boundaries.map(({ host }, index) => {
    const rendered = renderSectionPr(
      resolved[index],
      index === boundaries.length - 1 ? context.bodyLevel : undefined,
      context.xml, context.wordNamespace, resolveStoryId)
    if (host) return hostEdit(context, host, rendered)
    if (context.bodyLevel) return { start: context.bodyLevel.startIndex!, end: context.bodyLevel.endIndex!, text: rendered }
    const close = context.xml.slice(0, context.body.endIndex! + 1).lastIndexOf('</')
    return { start: context.body.startIndex! + close, end: context.body.startIndex! + close - 1, text: rendered }
  })
  edits.sort((a, b) => b.start - a.start)
  const xml = edits.reduce((acc, edit) => acc.slice(0, edit.start) + edit.text + acc.slice(edit.end + 1), context.xml)
  context.part.data = Buffer.from(xml, 'utf8')
  const output = new OoxmlPackage(writeZipParts(context.parts)).original()
  verify(output, sections, resolved.map(section => section.titlePage === true), materialized, context.blocks.length)
  return output
}

/** Re-import the candidate and prove the requested semantics without carrier paragraphs. */
function verify(output: Buffer, sections: WordSections, titlePages: boolean[], materialized: WordSectionStorySlot[][], blockCount: number): void {
  const stable = stableStringify
  const context = documentContext(output)
  if (context.blocks.length !== blockCount) throw new Error('Word section authoring changed the body block count')
  const imported = importSections({ body: context.body, xml: context.xml, parts: context.parts })
  if (!imported.sections || imported.sections.sections.length !== sections.sections.length) {
    throw new Error('Word section authoring produced an unexpected section count')
  }
  sections.sections.forEach((requested, index) => {
    const actual = imported.sections!.sections[index]
    const comparable = (section: WordSection) => stable({
      breakType: section.breakType ?? null, layout: section.layout, columns: section.columns ?? null,
      pageNumbering: normalizePageNumbering(section.pageNumbering),
      pageNumberingOpaque: section.pageNumberingOpaque === true
    })
    if (comparable(actual) !== comparable(requested)) {
      throw new Error('Word output section geometry does not match the canonical model')
    }
    // The requested catalog is authoritative for activation, never variant
    // presence: dormant first slots must not surface an active title page.
    if ((actual.titlePage ?? false) !== titlePages[index]) {
      throw new Error('Word output title-page setting does not match the canonical model')
    }
    const expectedSlots = materialized[index].map(slot => `${slot.kind}:${slot.variant}`).sort()
    const actualSlots = (actual.stories || []).map(slot => `${slot.kind}:${slot.variant}`).sort()
    if (JSON.stringify(actualSlots) !== JSON.stringify(expectedSlots)) {
      throw new Error('Word output section story placement does not match the canonical model')
    }
  })
  // Relationship namespace sanity for the generated references.
  storyRelationshipNamespace(context.wordNamespace)
}
