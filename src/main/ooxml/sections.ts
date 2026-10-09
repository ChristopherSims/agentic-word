import { posix } from 'path'
import type { OoxmlZipPart } from '../ooxml-zip'
import { attribute, children, escapeXml, name, namespace, parseXml, raw, WORD_NAMESPACES, type XmlNode } from './xml'
import { importPageLayout } from './page-layout'
import {
  isWordChapterSeparator, isWordColumns, isWordPageNumberFormat, isWordSection, isWordSectionPageNumbering,
  isWordSections, WORD_SECTION_PAGE_START_MAX,
  type WordColumnWidth, type WordColumns, type WordSection, type WordSectionPageNumbering,
  type WordSectionPageNumberingChapter, type WordSectionStorySlot, type WordSections
} from '../../shared/ooxml-sections'

const RELATIONSHIP_NAMESPACES = [
  'http://schemas.openxmlformats.org/officeDocument/2006/relationships',
  'http://purl.oclc.org/ooxml/officeDocument/relationships'
]
const UNSAFE_TARGET = /\\|[\u0000-\u0020]|[?#%]|^[a-zA-Z][a-zA-Z0-9+.-]*:/

/** Relationship namespace matching the document's Transitional/Strict word namespace. */
export function storyRelationshipNamespace(wordNamespace: string): string {
  if (wordNamespace === 'http://schemas.openxmlformats.org/wordprocessingml/2006/main') return RELATIONSHIP_NAMESPACES[0]
  if (wordNamespace === 'http://purl.oclc.org/ooxml/wordprocessingml/main') return RELATIONSHIP_NAMESPACES[1]
  throw new Error('Unsupported Word document namespace')
}

/** Office `r:id` style attribute lookup (not covered by the word-namespace helper). */
function relationshipAttribute(node: XmlNode, localName: string): string | undefined {
  if (!('attribs' in node)) return undefined
  for (const [key, value] of Object.entries(node.attribs)) {
    const pieces = key.split(':')
    if (pieces.length === 2 && pieces[1] === localName && RELATIONSHIP_NAMESPACES.includes(namespace(node, pieces[0]) || '')) return value
  }
  return undefined
}

interface StoryRelationship { id: string; target: string; type: string }

/** Resolve `word/_rels/document.xml.rels`; external story relationships are refused. */
function storyRelationships(parts: OoxmlZipPart[], requirePresent: boolean): StoryRelationship[] {
  const part = parts.find(item => item.name === 'word/_rels/document.xml.rels')
  if (!part) {
    if (requirePresent) throw new Error('Word section story relationships are missing')
    return []
  }
  const root = parseXml(part.data.toString()).children.find(node => node.type === 'tag')
  if (!root) throw new Error('Invalid Word section story relationships')
  return children(root).filter(node => 'attribs' in node).map(node => {
    const attrs = (node as { attribs: Record<string, string> }).attribs
    if (attrs.TargetMode === 'External') throw new Error('External Word section story relationships are not editable')
    return { id: attrs.Id, target: attrs.Target, type: attrs.Type || '' }
  })
}

function storyTargetPart(relationship: StoryRelationship): string {
  const target = relationship.target
  if (!target || UNSAFE_TARGET.test(target) ||
    target.split('/').some(segment => !segment || segment === '.' || segment === '..')) {
    throw new Error('Unsafe Word section story target')
  }
  const partName = posix.normalize(target.startsWith('/') ? target.slice(1) : posix.join('word', target))
  if (partName === '..' || partName.startsWith('../')) throw new Error('Unsafe Word section story target')
  return partName
}

export interface StoryPartBinding { id: string; kind: 'header' | 'footer' }

/**
 * Catalog of captured story parts (`word/header1.xml` → relationship binding),
 * resolved through `word/_rels/document.xml.rels`. External relationships are
 * refused and targets are normalized; non-story relationships are skipped.
 */
export function storyRelationshipIds(parts: OoxmlZipPart[]): Map<string, StoryPartBinding> {
  const catalog = new Map<string, StoryPartBinding>()
  for (const relationship of storyRelationships(parts, false)) {
    const kind = relationship.type.endsWith('/header') ? 'header' as const :
      relationship.type.endsWith('/footer') ? 'footer' as const : undefined
    if (!kind) continue
    const partName = storyTargetPart(relationship)
    if (catalog.has(partName)) throw new Error('Duplicate Word story part relationship')
    catalog.set(partName, { id: relationship.id, kind })
  }
  return catalog
}

function importColumns(cols: XmlNode | undefined): WordColumns | undefined {
  if (!cols) return undefined
  const entries = children(cols).filter(node => name(node) || !(node.type === 'text' && !node.data.trim()))
  if (entries.some(node => name(node) !== 'w:col')) throw new Error('Unsupported Word column definition content')
  const num = attribute(cols, 'num')
  const space = attribute(cols, 'space')
  const separator = attribute(cols, 'sep')
  const equalWidth = attribute(cols, 'equalWidth')
  const result: Record<string, unknown> = { count: num === undefined ? 1 : Number(num) }
  if (space !== undefined) result.space = Number(space)
  if (separator !== undefined) result.separator = !OFF_VALUES.includes(separator)
  const equal = equalWidth === undefined || !OFF_VALUES.includes(equalWidth)
  if (!equal) result.equalWidth = false
  const widths: WordColumnWidth[] = entries.map(col => ({
    width: Number(attribute(col, 'w')),
    ...(attribute(col, 'space') !== undefined ? { space: Number(attribute(col, 'space')) } : {})
  }))
  if (widths.length) result.widths = widths
  if (!isWordColumns(result)) throw new Error('Unsupported Word column geometry')
  if ((result as WordColumns).widths && (result as WordColumns).widths!.length !== result.count) {
    throw new Error('Word column count does not match explicit widths')
  }
  return result as WordColumns
}

function importStoryReferences(section: XmlNode, relationships: StoryRelationship[], parts: OoxmlZipPart[]): WordSectionStorySlot[] | undefined {
  const references = children(section).filter(node => ['w:headerReference', 'w:footerReference'].includes(name(node)))
  if (!references.length) return undefined
  const slots: WordSectionStorySlot[] = []
  const seen = new Set<string>()
  for (const reference of references) {
    const kind = name(reference) === 'w:headerReference' ? 'header' : 'footer'
    const variant = attribute(reference, 'type') || 'default'
    if (!['default', 'first', 'even'].includes(variant)) throw new Error('Unsupported Word section story variant')
    if (children(reference).some(node => !(node.type === 'text' && !node.data.trim()))) {
      throw new Error('Unsupported Word section story reference content')
    }
    const id = relationshipAttribute(reference, 'id')
    const relationship = relationships.find(entry => entry.id === id)
    if (!id || !relationship) throw new Error('Invalid Word section story relationship')
    if (!relationship.type.endsWith('/' + kind)) throw new Error('Word section story relationship type mismatch')
    const partName = storyTargetPart(relationship)
    if (!parts.some(part => part.name === partName)) throw new Error('Word section story part missing')
    const key = `${kind}:${variant}`
    if (seen.has(key)) throw new Error('Duplicate Word section story slot')
    seen.add(key)
    slots.push({ kind, variant: variant as WordSectionStorySlot['variant'], target: partName })
  }
  return slots
}

/**
 * Import the managed `w:pgNumType` attributes plus the source-bound opaque
 * marker. Unsupported formats, malformed starts, nonempty content or chapter
 * composites (`w:chapStyle`/`w:chapSep` — these change the displayed label
 * beyond the formatter, even with valid managed values) mark the section
 * `pageNumberingOpaque` so layout fails closed instead of inventing decimal
 * output; the raw bytes stay preserved and ordinary edits remain possible.
 * A bounded `w:chapStyle` (1-9) additionally captures read-only chapter
 * metadata (`pageNumberingChapter`) so the composite is explicit, proven and
 * preserved rather than an anonymous opaque blob; an unmodeled separator token
 * is reported as `null` and keeps its raw bytes. Foreign-namespace attributes
 * are harmless and carry no marker. Absence is never invented as an explicit
 * declaration.
 */
function importPageNumbering(pgNumType: XmlNode | undefined, xml: string):
  { numbering: WordSectionPageNumbering | undefined; opaque: boolean;
    chapter: WordSectionPageNumberingChapter | undefined } {
  const none = { numbering: undefined, opaque: false, chapter: undefined }
  if (!pgNumType) return none
  // The parser collapses duplicate attributes; refuse them from the raw tag.
  const opening = raw(xml, pgNumType).match(/^<[^>]+>/)![0]
  for (const local of ['start', 'fmt']) {
    if ((opening.match(new RegExp(`[a-zA-Z0-9_]+:${local}=`, 'g')) || []).length > 1) {
      throw new Error('Duplicate Word page numbering attribute')
    }
  }
  if (children(pgNumType).some(node => name(node) || (node.type === 'text' && node.data.trim()))) {
    return { numbering: undefined, opaque: true, chapter: undefined }
  }
  if (!('attribs' in pgNumType)) return none
  let opaque = false
  let invalidManaged = false
  let chapterStyle: number | null = null
  let chapterSeparator: string | null = null
  const result: Record<string, unknown> = {}
  for (const [key, value] of Object.entries(pgNumType.attribs)) {
    const [prefix, local] = key.split(':')
    if (!local || !WORD_NAMESPACES.has(namespace(pgNumType, prefix) || '')) continue
    if (local === 'chapStyle') {
      opaque = true
      if (/^[1-9]$/.test(value)) chapterStyle = Number(value)
      continue
    }
    if (local === 'chapSep') { opaque = true; chapterSeparator = value; continue }
    if (!['start', 'fmt'].includes(local)) continue
    if (local === 'start') {
      if (!/^\d{1,5}$/.test(value) || Number(value) > WORD_SECTION_PAGE_START_MAX) { opaque = true; invalidManaged = true; continue }
      result.start = Number(value)
    } else {
      if (!isWordPageNumberFormat(value)) { opaque = true; invalidManaged = true; continue }
      result.format = value
    }
  }
  // Any invalid managed value keeps the whole element unmanaged so unrelated
  // edits retain the raw bytes instead of tripping the fail-closed renderer.
  const chapter: WordSectionPageNumberingChapter | undefined = chapterStyle === null ? undefined : {
    style: chapterStyle,
    separator: isWordChapterSeparator(chapterSeparator) ? chapterSeparator : null
  }
  return {
    numbering: !invalidManaged && isWordSectionPageNumbering(result) && Object.keys(result).length
      ? result as WordSectionPageNumbering : undefined,
    opaque,
    chapter
  }
}

function importSectionPr(node: XmlNode, anchor: number, relationships: StoryRelationship[], parts: OoxmlZipPart[], xml: string): WordSection {
  const type = children(node).find(child => name(child) === 'w:type')
  if (type && children(type).some(child => !(child.type === 'text' && !child.data.trim()))) {
    throw new Error('Unsupported Word section break content')
  }
  const breakValue = type ? attribute(type, 'val') || 'nextPage' : undefined
  if (breakValue !== undefined && !['nextPage', 'continuous', 'evenPage', 'oddPage'].includes(breakValue)) {
    throw new Error(`Unsupported Word section break type: ${breakValue}`)
  }
  const title = children(node).find(child => name(child) === 'w:titlePg')
  if (title && children(title).some(child => !(child.type === 'text' && !child.data.trim()))) {
    throw new Error('Unsupported Word title-page flag content')
  }
  const columns = importColumns(children(node).find(child => name(child) === 'w:cols'))
  const stories = importStoryReferences(node, relationships, parts)
  const pgNumTypes = children(node).filter(child => name(child) === 'w:pgNumType')
  if (pgNumTypes.length > 1) throw new Error('Duplicate Word page numbering element')
  const { numbering, opaque, chapter } = importPageNumbering(pgNumTypes[0], xml)
  const section: WordSection = {
    version: 1,
    ...(breakValue ? { breakType: breakValue as WordSection['breakType'] } : {}),
    layout: importPageLayout(node),
    ...(columns ? { columns } : {}),
    ...(title && !OFF_VALUES.includes(attribute(title, 'val') || '') ? { titlePage: true } : {}),
    ...(stories ? { stories } : {}),
    ...(numbering ? { pageNumbering: numbering } : {}),
    ...(opaque ? { pageNumberingOpaque: true as const } : {}),
    ...(chapter ? { pageNumberingChapter: chapter } : {}),
    anchor
  }
  if (!isWordSection(section)) throw new Error('Unsupported Word section semantics')
  return section
}

export interface SectionSource {
  /** Parsed `w:body` element. */
  body: XmlNode
  /** Full `word/document.xml` text (for raw preservation ranges). */
  xml: string
  /** Package parts (relationship resolution and story part existence checks). */
  parts: OoxmlZipPart[]
}

export interface ImportedSections {
  /** Canonical multi-section model; null when the body carries no `w:sectPr` at all. */
  sections: WordSections | null
  /** Source `w:sectPr` nodes in document order, parallel to `sections.sections`. */
  nodes: XmlNode[]
}

/**
 * Import every section of a captured document body. Paragraph-level `w:sectPr`
 * elements end their section; the final body-level element ends the last
 * section. Anchors use the same body-block indexing as `wordBlock` source
 * references, so structural compilation can recompute mappings.
 */
export function importSections(source: SectionSource): ImportedSections {
  const blocks = children(source.body).filter(node => (name(node) || node.type === 'comment') && name(node) !== 'w:sectPr')
  const nodes: XmlNode[] = []
  const anchors: number[] = []
  blocks.forEach((block, index) => {
    if (name(block) !== 'w:p') return
    const properties = children(block).find(node => name(node) === 'w:pPr')
    const embedded = properties ? children(properties).filter(node => name(node) === 'w:sectPr') : []
    if (embedded.length > 1) throw new Error('Ambiguous Word section paragraph')
    if (embedded.length) {
      nodes.push(embedded[0])
      anchors.push(index)
    }
  })
  const bodyLevel = children(source.body).filter(node => name(node) === 'w:sectPr')
  if (bodyLevel.length > 1) throw new Error('Ambiguous Word body section properties')
  if (bodyLevel.length) {
    nodes.push(bodyLevel[0])
    anchors.push(-1)
  }
  if (!nodes.length) return { sections: null, nodes: [] }
  if (nodes.length > 256) throw new Error('Word section count exceeds the supported budget')
  const relationships = storyRelationships(source.parts, nodes.some(node =>
    children(node).some(child => ['w:headerReference', 'w:footerReference'].includes(name(child)))))
  const sections: WordSections = {
    version: 1,
    sections: nodes.map((node, index) => importSectionPr(node, anchors[index], relationships, source.parts, source.xml))
  }
  if (!isWordSections(sections)) throw new Error('Unsupported Word section collection')
  return { sections, nodes }
}

/** Body-block index ranges covered by each section, parallel to `sections.sections`. */
export function sectionContentRanges(sections: WordSections, blockCount: number): Array<{ start: number; end: number }> {
  if (!isWordSections(sections) || !Number.isInteger(blockCount) || blockCount < 0) throw new Error('Invalid Word section ranges')
  const ranges: Array<{ start: number; end: number }> = []
  let start = 0
  sections.sections.forEach((section, index) => {
    const last = sections.sections.length - 1
    if (section.anchor === undefined) throw new Error('Unbound Word section anchor')
    if (index !== last && (section.anchor === -1 || (section.anchor as number) < start)) throw new Error('Unbound Word section anchor')
    const end = index === last ? blockCount - 1 : (section.anchor as number)
    if (index === last && section.anchor !== -1 && end !== blockCount - 1) throw new Error('Word section anchors do not cover the body')
    ranges.push({ start, end: Math.max(start - 1, end) })
    start = end + 1
  })
  return ranges
}

/** Schema order of `w:sectPr` children (ECMA-376 CT_SectPr sequence). */
const SECTION_ORDER: Record<string, number> = {
  'w:headerReference': 0, 'w:footerReference': 1, 'w:footnotePr': 2, 'w:endnotePr': 3, 'w:type': 4,
  'w:pgSz': 5, 'w:pgMar': 6, 'w:paperSrc': 7, 'w:pgBorders': 8, 'w:lnNumType': 9, 'w:pgNumType': 10,
  'w:cols': 11, 'w:formProt': 12, 'w:vAlign': 13, 'w:noEndnote': 14, 'w:titlePg': 15, 'w:textDirection': 16,
  'w:bidi': 17, 'w:rtlGutter': 18, 'w:docGrid': 19, 'w:printerSettings': 20
}
const OFF_VALUES = ['0', 'false', 'off']

/** Scalar flag rebuild (`w:titlePg`); `undefined` keeps the original raw element. */
function renderTitlePage(value: boolean | undefined, original: XmlNode | undefined, xml: string): string | undefined {
  if (value === undefined) return original ? raw(xml, original) : undefined
  if (original && children(original).some(node => !(node.type === 'text' && !node.data.trim()))) {
    throw new Error('Unsupported nonempty Word title-page element')
  }
  const attrs = original && 'attribs' in original ? { ...original.attribs } : {}
  for (const key of Object.keys(attrs)) {
    const [prefix, local] = key.split(':')
    if (local === 'val' && original && WORD_NAMESPACES.has(namespace(original, prefix) || '')) delete attrs[key]
  }
  if (!value) attrs['w:val'] = '0'
  return `<w:titlePg${Object.entries(attrs).map(([key, entry]) => ` ${key}="${escapeXml(entry)}"`).join('')}/>`
}

function renderBreakType(breakType: string, original: XmlNode | undefined): string {
  if (original && children(original).some(node => !(node.type === 'text' && !node.data.trim()))) {
    throw new Error('Unsupported nonempty Word section break element')
  }
  const attrs = original && 'attribs' in original ? { ...original.attribs } : {}
  for (const key of Object.keys(attrs)) {
    const [prefix, local] = key.split(':')
    if (local === 'val' && original && WORD_NAMESPACES.has(namespace(original, prefix) || '')) delete attrs[key]
  }
  attrs['w:val'] = breakType
  return `<w:type${Object.entries(attrs).map(([key, value]) => ` ${key}="${escapeXml(value)}"`).join('')}/>`
}

function renderColumns(columns: WordColumns, original: XmlNode | undefined): string {
  if (!isWordColumns(columns)) throw new Error('Invalid Word column geometry')
  if (original) {
    if (children(original).some(node => name(node) && name(node) !== 'w:col')) {
      throw new Error('Unsupported Word column definition content')
    }
    for (const col of children(original).filter(node => name(node) === 'w:col')) {
      if (children(col).some(node => !(node.type === 'text' && !node.data.trim())) ||
        ('attribs' in col && Object.keys(col.attribs).some(key => {
          if (key === 'xmlns' || key.startsWith('xmlns:')) return false
          const [prefix, local] = key.split(':')
          return !['w', 'space'].includes(local) || !WORD_NAMESPACES.has(namespace(col, prefix) || '')
        }))) throw new Error('Unsupported Word column properties')
    }
  }
  const attrs = original && 'attribs' in original ? { ...original.attribs } : {}
  for (const key of Object.keys(attrs)) {
    const [prefix, local] = key.split(':')
    if (['num', 'space', 'sep', 'equalWidth'].includes(local) && original && WORD_NAMESPACES.has(namespace(original, prefix) || '')) delete attrs[key]
  }
  attrs['w:num'] = String(columns.count)
  if (columns.space !== undefined) attrs['w:space'] = String(columns.space)
  if (columns.separator) attrs['w:sep'] = '1'
  if (columns.equalWidth === false) attrs['w:equalWidth'] = '0'
  const opening = `<w:cols${Object.entries(attrs).map(([key, value]) => ` ${key}="${escapeXml(value)}"`).join('')}`
  if (columns.equalWidth === false && columns.widths) {
    return `${opening}>${columns.widths.map(column =>
      `<w:col w:w="${column.width}"${column.space !== undefined ? ` w:space="${column.space}"` : ''}/>`).join('')}</w:cols>`
  }
  return `${opening}/>`
}

/**
 * Managed `w:pgNumType` rebuild. Unknown native attributes (chapter
 * composites such as `w:chapStyle`/`w:chapSep`, foreign namespaces) are
 * preserved byte-exactly; managed attributes with malformed or unsupported
 * source values and duplicated managed attributes fail closed. An explicit
 * empty declaration removes the managed attributes and — when nothing
 * remains — the element itself: removal means inherit/sequential, never a
 * forced restart at 1.
 */
function renderPageNumbering(pageNumbering: WordSectionPageNumbering, original: XmlNode | undefined, xml: string): string | undefined {
  if (!isWordSectionPageNumbering(pageNumbering)) throw new Error('Invalid Word section page numbering')
  if (original && children(original).some(node => name(node) || (node.type === 'text' && node.data.trim()))) {
    throw new Error('Unsupported Word page numbering content')
  }
  const opening = original ? raw(xml, original).match(/^<[^>]+>/)![0] : ''
  // The parser collapses duplicate attributes; refuse them from the raw tag.
  for (const local of ['start', 'fmt']) {
    if ((opening.match(new RegExp(`[a-zA-Z0-9_]+:${local}=`, 'g')) || []).length > 1) {
      throw new Error('Duplicate Word page numbering attribute')
    }
  }
  const attrs = original && 'attribs' in original ? { ...original.attribs } : {}
  for (const [key, value] of Object.entries(attrs)) {
    const [prefix, local] = key.split(':')
    if (!['start', 'fmt'].includes(local) || !original || !WORD_NAMESPACES.has(namespace(original, prefix) || '')) continue
    if (local === 'start' && (!/^\d{1,5}$/.test(value) || Number(value) > WORD_SECTION_PAGE_START_MAX)) {
      throw new Error('Unsupported Word page numbering start in source')
    }
    if (local === 'fmt' && !isWordPageNumberFormat(value)) {
      throw new Error('Unsupported Word page numbering format in source')
    }
    delete attrs[key]
  }
  if (pageNumbering.start !== undefined) attrs['w:start'] = String(pageNumbering.start)
  if (pageNumbering.format !== undefined) attrs['w:fmt'] = pageNumbering.format
  const entries = Object.entries(attrs)
  if (!entries.length) return undefined
  return `<w:pgNumType${entries.map(([key, value]) => ` ${key}="${escapeXml(value)}"`).join('')}/>`
}

function renderPageProperty(tag: 'w:pgSz' | 'w:pgMar', entries: Record<string, number | string | undefined>, original: XmlNode | undefined): string {
  if (original && children(original).length) throw new Error('Unsupported Word page property content')
  const attrs = original && 'attribs' in original ? { ...original.attribs } : {}
  for (const key of Object.keys(attrs)) {
    const [prefix, local] = key.split(':')
    if (Object.prototype.hasOwnProperty.call(entries, local) && original && WORD_NAMESPACES.has(namespace(original, prefix) || '')) delete attrs[key]
  }
  for (const [key, value] of Object.entries(entries)) if (value !== undefined) attrs[`w:${key}`] = String(value)
  return `<${tag}${Object.entries(attrs).map(([key, value]) => ` ${key}="${escapeXml(value)}"`).join('')}/>`
}

/**
 * Render one section's `w:sectPr`. Managed elements are regenerated from the
 * canonical section; every unknown child, attribute and namespace declaration
 * of the captured element is preserved byte-for-byte at its schema position.
 * `resolveStoryId` maps a canonical story slot to a relationship id owned by
 * the caller (captured id or freshly published part) — this module never
 * creates package parts itself.
 *
 * Retargeting semantics: `stories !== undefined` replaces all header/footer
 * references of the section; `breakType`/`columns`/`titlePage` replace their
 * element only when defined. Geometry (`w:pgSz`/`w:pgMar`) is always rendered
 * from the canonical layout, which is why callers must keep unchanged
 * sections on the raw source path.
 */
export function renderSectionPr(section: WordSection, original: XmlNode | undefined, xml: string, wordNamespace: string,
  resolveStoryId?: (slot: WordSectionStorySlot) => string): string {
  if (!isWordSection(section)) throw new Error('Invalid Word section')
  if (!section.layout && !original) {
    throw new Error('Word section geometry edits require explicit page size and margins; captured defaults are not reinterpreted')
  }
  const originals = original ? children(original) : []
  const byTag = (tag: string) => originals.find(node => name(node) === tag)
  // The opaque marker is source-bound import truth; an authored section
  // without a captured source element can never declare it.
  if (section.pageNumberingOpaque === true && !byTag('w:pgNumType')) {
    throw new Error('Word section page numbering opaque marker requires captured source XML')
  }
  // Captured chapter-composite metadata is source-bound truth as well: the
  // declared style (and modeled separator) must match the captured element, so
  // it can never be forged, invented on an authored section or silently
  // cleared while the raw attributes survive.
  if (section.pageNumberingChapter) {
    const element = byTag('w:pgNumType')
    const style = element ? attribute(element, 'chapStyle') : undefined
    const separator = element ? attribute(element, 'chapSep') : undefined
    if (!element || style !== String(section.pageNumberingChapter.style) ||
      (section.pageNumberingChapter.separator !== null && separator !== section.pageNumberingChapter.separator)) {
      throw new Error('Word section page numbering chapter requires matching captured source XML')
    }
    // Anti-forge: a modeled `null` separator means "the captured token is
    // outside the modeled set"; declaring it over a captured token that IS
    // modeled would silently reinterpret the separator, so refuse.
    if (section.pageNumberingChapter.separator === null && separator !== undefined &&
      isWordChapterSeparator(separator)) {
      throw new Error('Word section page numbering chapter requires matching captured source XML')
    }
  }
  const managed = new Set(['w:headerReference', 'w:footerReference', 'w:type', 'w:pgSz', 'w:pgMar', 'w:cols', 'w:titlePg', 'w:pgNumType'])
  const items: Array<{ rank: number; order: number; xml: string }> = []
  originals.forEach((node, order) => {
    const tag = name(node)
    if (!tag) {
      if (node.type === 'text' && !node.data.trim()) return
      throw new Error('Unsupported Word section property content')
    }
    const regenerated = ['w:headerReference', 'w:footerReference'].includes(tag) ? section.stories !== undefined :
      tag === 'w:type' ? section.breakType !== undefined :
      tag === 'w:cols' ? section.columns !== undefined :
      tag === 'w:titlePg' ? section.titlePage !== undefined :
      tag === 'w:pgNumType' ? section.pageNumbering !== undefined :
      ['w:pgSz', 'w:pgMar'].includes(tag) ? section.layout != null :
      true
    if (managed.has(tag) && regenerated) return
    items.push({ rank: SECTION_ORDER[tag] ?? 100, order, xml: raw(xml, node) })
  })
  if (section.stories !== undefined) {
    if (!resolveStoryId) throw new Error('Word section story placement requires relationship resolution')
    section.stories.forEach((slot, order) => {
      const tag = slot.kind === 'header' ? 'w:headerReference' : 'w:footerReference'
      items.push({ rank: SECTION_ORDER[tag], order, xml: `<${tag} w:type="${slot.variant}" r:id="${escapeXml(resolveStoryId(slot))}"/>` })
    })
  }
  if (section.breakType !== undefined) items.push({ rank: SECTION_ORDER['w:type'], order: 0, xml: renderBreakType(section.breakType, byTag('w:type')) })
  // Geometry is managed only with an explicit layout; geometry-less captured
  // sections retain their raw `w:pgSz`/`w:pgMar` bytes untouched.
  if (section.layout) {
    items.push({ rank: SECTION_ORDER['w:pgSz'], order: 0, xml: renderPageProperty('w:pgSz', {
      w: section.layout.width, h: section.layout.height, orient: section.layout.width > section.layout.height ? 'landscape' : 'portrait'
    }, byTag('w:pgSz')) })
    items.push({ rank: SECTION_ORDER['w:pgMar'], order: 0, xml: renderPageProperty('w:pgMar', {
      top: section.layout.top, right: section.layout.right, bottom: section.layout.bottom, left: section.layout.left,
      header: section.layout.header, footer: section.layout.footer, gutter: section.layout.gutter
    }, byTag('w:pgMar')) })
  }
  if (section.pageNumbering !== undefined) {
    const numbering = renderPageNumbering(section.pageNumbering, byTag('w:pgNumType'), xml)
    if (numbering !== undefined) items.push({ rank: SECTION_ORDER['w:pgNumType'], order: 0, xml: numbering })
  }
  if (section.columns !== undefined) items.push({ rank: SECTION_ORDER['w:cols'], order: 0, xml: renderColumns(section.columns, byTag('w:cols')) })
  const title = renderTitlePage(section.titlePage, byTag('w:titlePg'), xml)
  if (title !== undefined) items.push({ rank: SECTION_ORDER['w:titlePg'], order: 0, xml: title })
  items.sort((a, b) => a.rank - b.rank || a.order - b.order)
  let opening = original ? raw(xml, original).match(/^<[^>]+>/)![0].replace(/\/>$/, '>') : '<w:sectPr>'
  if (!opening.includes('xmlns:w=')) opening = opening.replace(/>$/, ` xmlns:w="${escapeXml(wordNamespace)}">`)
  if (section.stories !== undefined && section.stories.length) {
    const relationshipNamespace = storyRelationshipNamespace(wordNamespace)
    const scoped = original ? namespace(original, 'r') : undefined
    if (scoped && scoped !== relationshipNamespace) {
      throw new Error('Conflicting Word section relationship namespace alias')
    }
    if (!scoped && !opening.includes('xmlns:r=')) opening = opening.replace(/>$/, ` xmlns:r="${escapeXml(relationshipNamespace)}">`)
  }
  const close = original && 'name' in original ? original.name : 'w:sectPr'
  return `${opening}${items.map(item => item.xml).join('')}</${close}>`
}

/** Wrap a rendered section in its authoring paragraph form for non-final sections. */
export function renderSectionBreakParagraph(section: WordSection, wordNamespace: string,
  resolveStoryId?: (slot: WordSectionStorySlot) => string): string {
  return `<w:p><w:pPr>${renderSectionPr(section, undefined, '', wordNamespace, resolveStoryId)}</w:pPr></w:p>`
}
