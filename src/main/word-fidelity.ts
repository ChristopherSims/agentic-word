import { createHash, randomUUID } from 'crypto'
import { canonicalModelJSON } from './canonical-model'
import { writeZipParts } from './ooxml-zip'
import { OoxmlPackage } from './ooxml/package-store'
import { bindSource } from './ooxml/source-map'
import { attribute, children, name, find, text, raw, escapeXml, parseXml, assertXmlText, namespace, WORD_NAMESPACES, type XmlNode } from './ooxml/xml'
import { importRunStyle, normalizedStyle, styleChanges, type RunMark } from './ooxml/run-format'
import { importRunHighlight, normalizedHighlight, highlightChanges, WORD_HIGHLIGHT_PALETTE } from './ooxml/run-highlight'
import { importRunLanguage, normalizedLanguage, languageChanges } from './ooxml/run-language'
import { importParagraphFormat, paragraphFormatChanges, scalarProperty } from './ooxml/paragraph-format'
import { bodyTabContextForNode, bodyTabDecimalContextForNode, bodyTabDefaultContextForNode, bodyTabResolver, provenBodyTabStops, unprovenBodyTabBars, tabPayload, type WordBodyTabProof, type WordBodyTabSourceResolver } from './ooxml/body-tabs-source'
import type { WordParagraphFormat, WordPageLayout } from '../shared/word-formatting'
import { isWordBodyTabContext } from '../shared/word-body-tab-context'
import { isWordBodyTabDefaultContext } from '../shared/word-body-tab-defaults'
import { isWordBodyTabDecimalContext, isWordBodyTabDecimalProfile, type WordBodyTabDecimalProfile } from '../shared/word-body-tab-decimal'
import type { WordStyleDisplay } from '../shared/ooxml-style-metadata'
import { ensureNamedStyle } from './ooxml/styles'
import { importPageLayout, renderPageLayout } from './ooxml/page-layout'
import { posix } from 'path'
import type { WordStories } from '../shared/word-stories'
import { publishStoryPart, enableWordFlag, enableEvenStories } from './ooxml/story-publication'
import { insertSectionChildren } from './ooxml/section-order'
import { importSections, renderSectionPr } from './ooxml/sections'
import { isWordSections, sameSectionSemantics } from '../shared/ooxml-sections'
import { isWordNumbering } from '../shared/ooxml-numbering'
import { importStyleSummary } from './ooxml/styles'
import { readTheme } from './ooxml/theme'
import { readWordStyleAssets } from './ooxml/style-assets'
import { renderWordStoryPart } from './ooxml/story-authoring'
import { importRichWordStoryPart, wordStoryRichContext } from './ooxml/story-rich-authoring'
import { capturedStoryFieldBaselines } from './ooxml/story-field-baselines'
import { resolveEffectiveParagraphProperties, resolveEffectiveRunProperties } from './ooxml/style-resolution'
import {
  computeInheritedNumberingLabels, ensureNumberingPart, paragraphNumberingFragment, readNumberingCatalog, readParagraphNumbering
} from './ooxml/numbering'
import { importComplexTable, compileComplexTable, type ComplexTableAdapters } from './ooxml/complex-tables'
import {
  importObjectParagraph, compileObjectParagraphParts, applyObjectSidePartUpdates,
  applyCompiledObjectBindings, isObjectParagraphNode, comparableObjectParagraph,
  objectParagraphModeledText, withoutVolatileObjectCapture,
  rebaseObjectParagraph, type ObjectParagraphPublication,
  isStructuralObjectSource,
  type ObjectParagraphAdapters, type ObjectSidePartUpdate
} from './ooxml/inline-objects'
import { importImageBlock, compileImageEdit, renderNewImageParagraph, type ImagePackageContext } from './ooxml/images'
import { noteReference, renderNoteReferenceRun, type NoteAdapters, type ImportedNotes } from './ooxml/notes'
import {
  importMixedImageParagraph, importAnchoredImageBlock, compileMixedImageParagraphEdits, compileAnchoredImageEdit,
  captureMixedPublication
} from './ooxml/advanced-images'
import {
  renderNewAnchoredDrawingParagraph, compileInsertedAnchoredDrawingEdit,
  captureAnchoredDrawingPublication, verifyAnchoredDrawingRemoval
} from './ooxml/anchored-drawings'
import { isWordAnchoredDrawingPublication, type WordAnchoredDrawingPublication } from '../shared/ooxml-anchored-drawings'
import { importRichNotes, compileRichNotes, type RichNoteTableAdapters } from './ooxml/advanced-notes'
import {
  isWordImageBinding, isWordNotes, type WordImageBinding, type WordNoteKind, type WordNotes,
  type WordMixedParagraphPublication, type WordAnchoredPublication
} from '../shared/ooxml-complex-content'
import { isWordDerivedPublication, type WordDerivedPublication } from './ooxml/derived-publication'
import { importWordAnnotations, resolveCommentsPartName, resolveCommentsExtendedPartName } from './ooxml/annotations'
import { importWordFields } from './ooxml/fields'
import { applyWordCatalogEdits } from './ooxml/annotation-publication'
import { emptyWordAnnotations, emptyWordFields, type WordAnnotations, type WordFields } from '../shared/ooxml-annotations'

interface ModelNode {
  type: string; attrs?: Record<string, unknown>; text?: string
  marks?: unknown[]; content?: ModelNode[]
}
const runMarks: Record<string, string> = { bold: 'w:b', italic: 'w:i', underline: 'w:u', strike: 'w:strike' }
function directMarks(run: XmlNode): RunMark[] {
  const properties = children(run).find(node => name(node) === 'w:rPr')
  return Object.entries(runMarks).filter(([, tag]) => {
    const property = properties && children(properties).find(node => name(node) === tag)
    const value = property && attribute(property, 'val')
    return !!property && !['0', 'false', 'off', 'none'].includes(value || '')
  }).map(([type]) => ({ type })).concat(importRunStyle(run), importRunLanguage(run), importRunHighlight(run).map(mark => {
    const token = mark.attrs?.color as keyof typeof WORD_HIGHLIGHT_PALETTE
    return Object.prototype.hasOwnProperty.call(WORD_HIGHLIGHT_PALETTE, token)
      ? { type: 'highlight', attrs: { color: '#' + WORD_HIGHLIGHT_PALETTE[token], wordPalette: token } } : mark
  }))
}
/** A run whose only payload is a footnote/endnote reference element. */
function noteRun(run: XmlNode): { kind: WordNoteKind; noteId: number } | null {
  const payload = children(run).filter(node => !(node.type === 'text' && !node.data.trim()) && name(node) !== 'w:rPr')
  if (payload.length !== 1) return null
  return noteReference(payload[0])
}
/** A run whose only payload is a note-body mark (w:footnoteRef/w:endnoteRef). */
function noteMarkRun(run: XmlNode): boolean {
  const payload = children(run).filter(node => !(node.type === 'text' && !node.data.trim()) && name(node) !== 'w:rPr')
  return payload.length === 1 && ['w:footnoteRef', 'w:endnoteRef'].includes(name(payload[0]))
}
/** Note body paragraph without its leading mark run (the mark is never modeled). */
const withoutNoteMark = (block: XmlNode): XmlNode => {
  if (name(block) !== 'w:p') return block
  const runs = children(block).filter(node => name(node) === 'w:r')
  if (!runs.length || !noteMarkRun(runs[0])) return block
  return { ...block, children: children(block).filter(node => node !== runs[0]) } as XmlNode
}
type NoteReferenceIds = Record<WordNoteKind, Map<number, string>>
/**
 * Classify a w:br payload. 'line' breaks keep the legacy hardBreak semantics
 * (no w:type or textWrapping, attributes tolerated exactly as before). 'page'
 * breaks map to the inlinePageBreak atom, but only when w:type is their ONLY
 * attribute (w:clear and unknown or unbound attributes refuse) and only where
 * the caller opted in — ordinary body paragraphs. Column breaks and unknown
 * break types never flatten into line breaks: the paragraph stays preserved.
 */
function breakKind(node: XmlNode): 'line' | 'page' | null {
  if (name(node) !== 'w:br') return null
  const type = attribute(node, 'type')
  if (type === undefined || type === 'textWrapping') return 'line'
  if (type !== 'page') return null
  const extra = 'attribs' in node && Object.keys(node.attribs).some(key => {
    const pieces = key.split(':')
    return !(pieces.length === 2 && pieces[1] === 'type' && WORD_NAMESPACES.has(namespace(node, pieces[0]) || ''))
  })
  return extra ? null : 'page'
}
function inlineModel(block: XmlNode, noteIds?: NoteReferenceIds | null, allowInlinePageBreak = false): ModelNode[] {
  return children(block).filter(node => name(node) === 'w:r').flatMap(run => {
    const reference = noteRun(run)
    if (reference) {
      // Only reachable when editable() accepted the reference via noteIds.
      const id = noteIds?.[reference.kind]?.get(reference.noteId)
      if (!id) throw new Error('Unbound Word note reference')
      return [{ type: 'footnoteReference', attrs: { id, number: reference.noteId, content: '' } }]
    }
    const marks = directMarks(run)
    return children(run).filter(node => ['w:t', 'w:br', 'w:tab'].includes(name(node))).map<ModelNode>(node => {
      // editable() admits a w:tab payload only with proven explicit stops.
      if (name(node) === 'w:tab') return { type: 'wordTab', ...(marks.length ? { marks } : {}) }
      if (name(node) !== 'w:br') return { type: 'text', text: text(node), ...(marks.length ? { marks } : {}) }
      const kind = breakKind(node)
      if (kind === 'page' && allowInlinePageBreak) return { type: 'inlinePageBreak', ...(marks.length ? { marks } : {}) }
      // editable() gates unsupported break payloads first; never flatten one.
      if (kind !== 'line') throw new Error('Unsupported Word break payload')
      return { type: 'hardBreak', ...(marks.length ? { marks } : {}) }
    }).filter(node => node.type !== 'text' || !!node.text)
  })
}
const digest = (bytes: Buffer | string) => createHash('sha256').update(bytes).digest('hex')
const partsFor = (bytes: Buffer) => {
  const packageData = new OoxmlPackage(bytes)
  const parts = packageData.names().map(name => ({ name, data: packageData.part(name)! }))
  const part = parts.find(item => item.name === 'word/document.xml')
  if (!part || part.data.length > 16 * 1024 * 1024) throw new Error('Word document body unavailable or oversized')
  const xml = part.data.toString('utf8')
  const parsed = parseXml(xml)
  const documents = parsed.children.filter(node => name(node) === 'w:document')
  const bodies = documents.length === 1 ? children(documents[0]).filter(node => name(node) === 'w:body') : []
  if (bodies.length !== 1) throw new Error('Word document must have exactly one body')
  const blocks = children(bodies[0]).filter(node => (name(node) || node.type === 'comment') && name(node) !== 'w:sectPr')
  if (blocks.length > 10000) throw new Error('Word block limit exceeded')
  const prefix = 'name' in documents[0] && documents[0].name.includes(':') ? documents[0].name.split(':')[0] : ''
  return { parts, part, xml, blocks, body: bodies[0], prefix, wordNamespace: namespace(documents[0], prefix)! }
}
const relationshipNamespaceFor = (wordNamespace: string) =>
  wordNamespace.includes('purl.oclc.org')
    ? 'http://purl.oclc.org/ooxml/officeDocument/relationships'
    : 'http://schemas.openxmlformats.org/officeDocument/2006/relationships'
/** Shared verified-package context handed to the complex content adapters. */
const packageContext = (source: ReturnType<typeof partsFor>): ImagePackageContext => ({
  parts: source.parts, relationshipsPart: 'word/_rels/document.xml.rels',
  wordNamespace: source.wordNamespace, relationshipNamespace: relationshipNamespaceFor(source.wordNamespace)
})
/**
 * Read the `w:evenAndOddHeaders` activation flag from the relationship-resolved
 * settings part. Returns undefined when settings cannot be resolved or parsed
 * (unknown activation), false when the flag is absent or explicitly disabled.
 */
function readEvenStoriesSetting(source: ReturnType<typeof partsFor>): boolean | undefined {
  try {
    const relationships = source.parts.find(part => part.name === 'word/_rels/document.xml.rels')
    if (!relationships) return undefined
    const relations = children(parseXml(relationships.data.toString()).children.find(node =>
      'name' in node && node.name.split(':').pop() === 'Relationships')!)
    const settings = relations.filter(node => 'attribs' in node && node.attribs.TargetMode !== 'External' &&
      ['http://schemas.openxmlformats.org/officeDocument/2006/relationships/settings',
        'http://purl.oclc.org/ooxml/officeDocument/relationships/settings'].includes(node.attribs.Type))
    if (settings.length !== 1) return undefined
    const target = (settings[0] as { attribs: Record<string, string> }).attribs.Target
    if (!target || /\\|[\u0000- ]|[?#%]|^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(target) || target.split('/').includes('..')) return undefined
    const partName = posix.normalize(target.startsWith('/') ? target.slice(1) : posix.join('word', target))
    if (partName === '..' || partName.startsWith('../')) return undefined
    const part = source.parts.find(item => item.name === partName)
    if (!part) return undefined
    const root = parseXml(part.data.toString('utf8')).children.find(node => node.type === 'tag')
    if (!root || name(root) !== 'w:settings') return undefined
    const flag = children(root).find(node => name(node) === 'w:evenAndOddHeaders')
    if (!flag) return false
    return !['0', 'false', 'off'].includes(attribute(flag, 'val') || '')
  } catch {
    return undefined
  }
}
function importStories(source: ReturnType<typeof partsFor>): WordStories | null {
  const references = [...find(source.body, 'w:headerReference'), ...find(source.body, 'w:footerReference')]
  if (!references.length) {
    // Settings activation is meaningful even before any story is allocated.
    return readEvenStoriesSetting(source) === true
      ? { version: 1, stories: [], evenAndOddHeaders: true } : null
  }
  const relationships = source.parts.find(part => part.name === 'word/_rels/document.xml.rels')
  if (!relationships) throw new Error('Word story relationships are missing')
  const relations = children(parseXml(relationships.data.toString()).children.find(node =>
    'name' in node && node.name.split(':').pop() === 'Relationships')!)
  const result: WordStories = { version: 1, stories: [] }
  const seen = new Set<string>()
  for (const reference of references) {
    const id = 'attribs' in reference ? Object.entries(reference.attribs).find(([key]) => {
      const [prefix, local] = key.split(':')
      return local === 'id' && [
        'http://schemas.openxmlformats.org/officeDocument/2006/relationships',
        'http://purl.oclc.org/ooxml/officeDocument/relationships'
      ].includes(namespace(reference, prefix) || '')
    })?.[1] : undefined
    const kind = name(reference) === 'w:headerReference' ? 'header' : 'footer'
    const relation = relations.find(node => 'attribs' in node && node.attribs.Id === id)
    if (!id || !relation || !('attribs' in relation) || relation.attribs.TargetMode === 'External' ||
      !relation.attribs.Type.endsWith('/' + kind)) throw new Error('Invalid Word story relationship')
    const partName = posix.normalize(relation.attribs.Target.startsWith('/') ? relation.attribs.Target.slice(1) : posix.join('word', relation.attribs.Target))
    if (seen.has(partName)) continue
    seen.add(partName)
    const part = source.parts.find(part => part.name === partName)
    if (!part) throw new Error('Word story part missing')
    const parsed = parseXml(part.data.toString())
    const roots = parsed.children.filter(node => 'attribs' in node)
    if (roots.length !== 1 || name(roots[0]) !== (kind === 'header' ? 'w:hdr' : 'w:ftr')) throw new Error('Invalid Word story root')
    const blocks = children(roots[0]).filter(node => !(node.type === 'text' && !node.data.trim()))
    const variant = attribute(reference, 'type')
    if (!['default', 'first', 'even'].includes(variant || '')) throw new Error('Unsupported Word story variant')
    let model = blocks.every(block => editable(block)) ? canonicalModelJSON({ type: 'doc', content: blocks.length ?
      blocks.map(block => ({ type: 'paragraph', attrs: { blockId: randomUUID(), ...paragraphAttributes(block) }, content: inlineModel(block) })) :
      [{ type: 'paragraph', attrs: { blockId: randomUUID() } }] }) : null
    if (blocks.some(block => name(block) === 'w:tbl' || find(block, 'w:drawing').length ||
      find(block, 'w:pStyle').length || find(block, 'w:rStyle').length || find(block, 'w:tabs').length || find(block, 'w:tab').length || find(block, 'w:numPr').length ||
      find(block, 'w:fldSimple').length || find(block, 'w:fldChar').length)) {
      try {
        const rels = source.parts.find(item => item.name === `word/_rels/${partName.slice(5)}.rels`)
        model = importRichWordStoryPart(part.data, rels?.data.toString('utf8') ?? null,
          wordStoryRichContext(source.parts, source.wordNamespace))
      } catch {
        // Unsupported captured properties remain opaque and byte-preserved.
        model = null
      }
    }
    result.stories.push({ kind, variant: variant as 'default' | 'first' | 'even', relationshipId: id, partName,
      checksum: 'sha256:' + digest(part.data), model })
  }
  // Activation comes from the resolved settings part only, never from variant
  // presence; unknown activation stays absent so callers can block preview.
  const evenAndOdd = readEvenStoriesSetting(source)
  if (evenAndOdd !== undefined) result.evenAndOddHeaders = evenAndOdd
  return result
}

/** Only plain-text runs are editable; all XML properties remain in the package.
 *  When `noteIds` is supplied (trusted mapping from the note-story import), a run
 *  whose only payload is a resolvable footnote/endnote reference is also editable. */
function editable(block: XmlNode, allowSection = false, noteIds?: NoteReferenceIds | null, allowInlinePageBreak = false,
  tabProof?: WordBodyTabProof | null): boolean {
  if (name(block) !== 'w:p') return false
  if (children(block).some(node => !name(node) && !(node.type === 'text' && !node.data.trim()))) return false
  const p = children(block).filter(node => name(node))
  if (!p.every(node => ['w:pPr', 'w:r'].includes(name(node)))) return false
  if (!allowSection && find(block, 'w:sectPr').length) return false
  // Plain w:numPr (ilvl/numId scalars only) is editable; numbering-change
  // metadata and other numPr content stays preservation-only.
  if (readParagraphNumbering(children(block).find(node => name(node) === 'w:pPr')) === undefined) return false
  const runs = p.filter(node => name(node) === 'w:r')
  // Modeled tab characters need proven explicit LEFT/RIGHT/CENTER stops
  // (ordinary body paragraphs only; the kinds may mix per stop, leaders
  // limited to none/dot/hyphen/underscore/middleDot/heavy) and never mix with inline
  // page breaks; every other tab context stays source-preserved.
  if (runs.some(run => children(run).some(node => name(node) === 'w:tab')) &&
    (!tabProof || find(block, 'w:br').some(node => breakKind(node) === 'page'))) return false
  return runs.every(run => {
    const reference = noteRun(run)
    if (reference) return !!noteIds?.[reference.kind]?.has(reference.noteId)
    return children(run).every(node =>
      name(node) === 'w:rPr' || (name(node) === 'w:t' && children(node).every(child => child.type === 'text')) ||
      (breakKind(node) === 'line' || (allowInlinePageBreak && breakKind(node) === 'page')) ||
      (!!tabProof && tabPayload(node)) ||
      (node.type === 'text' && !node.data.trim()))
  })
}
function pageBreak(block: XmlNode): boolean {
  const runs = children(block).filter(node => name(node) !== '' && node.type !== 'text')
  return name(block) === 'w:p' && runs.length === 1 && name(runs[0]) === 'w:r' &&
    children(runs[0]).filter(node => node.type !== 'text').length === 1 &&
    children(runs[0]).some(node => name(node) === 'w:br' && attribute(node, 'type') === 'page')
}
function paragraphAttributes(block: XmlNode): Record<string, unknown> {
  const properties = children(block).find(node => name(node) === 'w:pPr')
  if (!properties) return {}
  const attrs: Record<string, unknown> = {}
  const format = importParagraphFormat(properties)
  if (format) attrs.wordParagraphFormat = format
  const style = children(properties).find(node => name(node) === 'w:pStyle')
  if (style) attrs.wordStyleId = attribute(style, 'val')
  const numbering = readParagraphNumbering(properties)
  if (numbering) attrs.wordNumbering = { version: 1, numId: numbering.numId, ilvl: numbering.ilvl }
  for (const [tag, key] of [['w:pageBreakBefore', 'pageBreakBefore'], ['w:keepNext', 'keepWithNext']]) {
    const property = children(properties).find(node => name(node) === tag)
    if (property) attrs[key] = !['0', 'false', 'off'].includes(attribute(property, 'val') || '')
  }
  const align = children(properties).find(node => name(node) === 'w:jc')
  const value = align && attribute(align, 'val')
  if (value && ['left', 'right', 'center', 'both'].includes(value)) attrs.textAlign = value === 'both' ? 'justify' : value
  return attrs
}
/**
 * Independently re-prove a paragraph's derived body-tab contexts against the
 * captured source on every compile. A context is derived display metadata and
 * never grants tab ownership: a forged, stale, style-mismatched or
 * source-mismatched context refuses instead of being trusted or flattened. The
 * decimal context additionally re-reads the verified host profile and requires
 * the captured paragraph to actually carry an active decimal target.
 */
function verifyBodyTabContext(parts: Array<{ name: string; data: Buffer }>, node: ModelNode,
  block: XmlNode | undefined): void {
  const display = node.attrs?.wordStyleDisplay
  if (!display || typeof display !== 'object' || Array.isArray(display)) return
  const record = display as Record<string, unknown>
  const styleId = typeof node.attrs?.wordStyleId === 'string' ? node.attrs.wordStyleId : null
  const resolver = bodyTabResolver(parts)
  if (record.bodyTabs !== undefined) {
    const context = record.bodyTabs
    if (!isWordBodyTabContext(context)) throw new Error('Invalid Word body tab context')
    if (context.paragraphStyleId !== styleId) throw new Error('Word body tab context style binding changed')
    const inherited = resolver.inherited(styleId)
    if (!inherited || inherited.stylesChecksum === null || inherited.stylesChecksum !== context.stylesChecksum) {
      throw new Error('Stale or foreign Word body tab context')
    }
    if (JSON.stringify(inherited.stops) !== JSON.stringify(context.inheritedStops)) {
      throw new Error('Word body tab context does not match the captured styles')
    }
  }
  if (record.bodyTabDefaults !== undefined) {
    const context = record.bodyTabDefaults
    if (!isWordBodyTabDefaultContext(context)) throw new Error('Invalid Word body tab default context')
    if (context.paragraphStyleId !== styleId) throw new Error('Word body tab default context style binding changed')
    const defaults = resolver.defaults
    if (!defaults || defaults.intervalTwips !== context.intervalTwips ||
      defaults.settingsChecksum !== context.settingsChecksum) {
      throw new Error('Stale or foreign Word body tab default context')
    }
    const inherited = resolver.inherited(styleId)
    if (!inherited || inherited.stylesChecksum !== context.stylesChecksum) {
      throw new Error('Stale or foreign Word body tab default context')
    }
  }
  if (record.bodyTabDecimal !== undefined) {
    const context = record.bodyTabDecimal
    if (!isWordBodyTabDecimalContext(context)) throw new Error('Invalid Word body tab decimal context')
    if (context.paragraphStyleId !== styleId) throw new Error('Word body tab decimal context style binding changed')
    // The host profile is re-read fresh on this compile (never reused from
    // import), so a locale change, a forged id or an unknown host refuses.
    const profile = resolver.decimalProfile
    if (!profile || profile.profileId !== context.profileId) {
      throw new Error('Stale or foreign Word body tab decimal context')
    }
    const inherited = resolver.inherited(styleId)
    if (!inherited || inherited.stylesChecksum !== context.stylesChecksum) {
      throw new Error('Stale or foreign Word body tab decimal context')
    }
    // The context is only meaningful when the captured paragraph really has an
    // active (post-clear) decimal target: metadata never grants ownership.
    const proof = block ? provenBodyTabStops(block, resolver) : null
    if (!proof || !proof.decimalStops.length) {
      throw new Error('Word body tab decimal context does not match the captured source')
    }
  }
}
/** Rectangular plain-run tables are editable without regenerating table/cell properties. */
function tableModel(block: XmlNode, index: number, objectInline?: (paragraph: XmlNode) => ModelNode[] | null): ModelNode | null {
  if (name(block) !== 'w:tbl' || children(block).some(node =>
    !['w:tblPr', 'w:tblGrid', 'w:tr'].includes(name(node)) && !(node.type === 'text' && !node.data.trim()))) return null
  const rows = children(block).filter(node => name(node) === 'w:tr')
  if (!rows.length || rows.length > 1000) return null
  const grid = children(block).find(node => name(node) === 'w:tblGrid')
  const widths = grid ? children(grid).filter(node => name(node) === 'w:gridCol').map(node => Number(attribute(node, 'w')) / 15) : []
  let columns = 0
  const content: ModelNode[] = []
  for (const row of rows) {
    if (children(row).some(node => !['w:trPr', 'w:tc'].includes(name(node)) && !(node.type === 'text' && !node.data.trim()))) return null
    const cells = children(row).filter(node => name(node) === 'w:tc')
    if (!cells.length || cells.length > 64 || (columns && columns !== cells.length)) return null
    columns = cells.length
    const header = !!find(row, 'w:tblHeader').find(node => !['0', 'false', 'off'].includes(attribute(node, 'val') || ''))
    const projected: ModelNode[] = []
    for (let column = 0; column < cells.length; column++) {
      const cell = cells[column]
      if (find(cell, 'w:gridSpan').some(span => attribute(span, 'val') !== '1') || find(cell, 'w:vMerge').length || find(cell, 'w:hMerge').length) return null
      if (children(cell).some(node => !['w:tcPr', 'w:p'].includes(name(node)) && !(node.type === 'text' && !node.data.trim()))) return null
      const paragraphs = children(cell).filter(node => name(node) === 'w:p')
      if (!paragraphs.length || !paragraphs.every(paragraph => editable(paragraph) || !!objectInline?.(paragraph))) return null
      projected.push({ type: header ? 'tableHeader' : 'tableCell', attrs: { blockId: randomUUID(),
        ...(Number.isInteger(widths[column]) && widths[column] > 0 && widths[column] <= 2112 ? { colwidth: [widths[column]] } : {}) },
      content: paragraphs.map(paragraph => ({ type: 'paragraph', attrs: { blockId: randomUUID(), ...paragraphAttributes(paragraph) },
        content: objectInline?.(paragraph) ?? inlineModel(paragraph) })) })
    }
    content.push({ type: 'tableRow', attrs: { blockId: randomUUID() }, content: projected })
  }
  return { type: 'table', attrs: { wordBlock: index, blockId: randomUUID() }, content }
}

export function importWordFidelity(bytes: Buffer): Record<string, unknown> {
  const source = partsFor(bytes)
  const { xml, blocks, body } = source
  let sectionData: ReturnType<typeof importSections> | null = null
  try { sectionData = importSections(source) } catch { /* Unsupported section semantics stay source-bound. */ }
  const ctx = packageContext(source)
  // Paragraph helpers shared with the complex-content adapters. Import never
  // renders; the render hook fails closed if it is ever reached.
  const importOnly = (): string => { throw new Error('Word paragraph rendering is unavailable during import') }
  // Source-bound objects (equations/charts/SmartArt/embedded OLE) inside table
  // cells and note bodies import through the object adapter, so the containing
  // table or note stays modeled instead of becoming an opaque preserved block.
  const objectParagraphAdapters: ObjectParagraphAdapters = { paragraphAttributes }
  const objectInline = (block: XmlNode): ModelNode[] | null => {
    const node = importObjectParagraph(block, { sourceBlock: null, allowSlotPayloads: true }, ctx, objectParagraphAdapters)
    return node ? node.content || [] : null
  }
  const tableAdapters: ComplexTableAdapters = {
    editableParagraph: block => editable(block) || !!objectInline(block),
    importInline: block => objectInline(block) ?? inlineModel(block),
    paragraphAttributes, renderParagraph: importOnly
  }
  const noteAdapters: NoteAdapters = {
    // Note bodies tolerate (and hide) their leading footnoteRef/endnoteRef mark run.
    editableParagraph: block => editable(withoutNoteMark(block)) || !!objectInline(block),
    importInline: block => objectInline(block) ?? inlineModel(withoutNoteMark(block)),
    paragraphAttributes, renderParagraph: importOnly
  }
  // Note stories are resolved through verified relationships; malformed note
  // parts stay source-bound (their referencing paragraphs import opaque).
  // Rich note bodies (multi-paragraph + tables) import through the advanced
  // adapter; all-paragraph bodies keep the legacy multipart representation.
  const richNoteTables: RichNoteTableAdapters = {
    structuralTables: true,
    importTable: (block, index) => importComplexTable(block, index, noteAdapters, { extendedProperties: true }),
    compileTable: () => { throw new Error('Word note table rendering is unavailable during import') }
  }
  let notesImported: ImportedNotes | null = null
  try { notesImported = importRichNotes(ctx, noteAdapters, richNoteTables) } catch { notesImported = null }
  const noteIds = notesImported?.referenceIds ?? null
  // One package-level resolver: direct explicit LEFT/RIGHT/CENTER stops
  // (kinds freely mixed per stop, leaders limited to
  // none/dot/hyphen/underscore/middleDot/heavy) merge with proven style-inherited
  // stops from the effective paragraph style and document defaults. The
  // styles part is parsed once and each effective style's proof is cached.
  const tabResolver = bodyTabResolver(source.parts)
  const content: ModelNode[] = blocks.map((block, index) => {
    const visible = find(block, 'w:t').map(text).join('')
    if (pageBreak(block)) return { type: 'pageBreak', attrs: { wordBlock: index, blockId: randomUUID() } }
    if (!unprovenBodyTabBars(block, tabResolver) &&
      editable(block, !!sectionData?.sections, noteIds, true, provenBodyTabStops(block, tabResolver))) {
      const inline = inlineModel(block, noteIds, true)
      return { type: 'paragraph', attrs: { wordBlock: index, blockId: randomUUID(), ...paragraphAttributes(block) },
        ...(inline.length ? { content: inline } : {}) }
    }
    const table = tableModel(block, index)
    if (table) return table
    // Fallback after the historical plain-table path: merged/nested tables
    // import with a layout binding; anything else stays opaque.
    const complex = importComplexTable(block, index, tableAdapters, { extendedProperties: true })
    if (complex) return complex
    // Standalone anchored pictures and mixed text+drawing paragraphs import
    // as ONE source-bound paragraph each, before the plain single-image and
    // preserved fallbacks.
    const anchored = importAnchoredImageBlock(block, index, ctx)
    if (anchored) return anchored
    const mixed = importMixedImageParagraph(block, index, ctx)
    if (mixed) return mixed
    // Exactly one verified inline image per physical paragraph; anything
    // else remains an opaque preserved block.
    const image = importImageBlock(block, index, ctx)
    if (image) return image
    // Source-bound objects (equations, charts, SmartArt, embedded OLE) import
    // as ONE model paragraph holding `wordObject` inline nodes with exact
    // captured provenance. Anything outside the bounded subset stays opaque.
    const object = importObjectParagraph(block, { sourceBlock: index, allowSlotPayloads: isStructuralObjectSource(block) }, ctx, objectParagraphAdapters)
    if (object) return object
    return { type: 'wordPreservedBlock', attrs: {
      wordBlock: index, blockId: randomUUID(), checksum: `sha256:${digest(raw(xml, block))}`,
      label: visible ? visible.slice(0, 500) : 'Preserved Word object'
    } }
  })
  if (!content.length) content.push({ type: 'paragraph', attrs: { blockId: randomUUID() } })
  // Annotation/field catalogs bind to the trusted physical block identities
  // (note bodies are canonical blocks but NOT physical body blocks).
  const blockIds = content.map(node => String(node.attrs?.blockId || ''))
  let annotations: WordAnnotations | null = null
  try {
    const commentsPartName = resolveCommentsPartName(source.parts)
    const commentsXml = commentsPartName
      ? source.parts.find(part => part.name === commentsPartName)!.data.toString('utf8') : null
    const extendedPartName = resolveCommentsExtendedPartName(source.parts)
    const extendedXml = extendedPartName
      ? source.parts.find(part => part.name === extendedPartName)!.data.toString('utf8') : null
    const catalog = importWordAnnotations(xml, commentsXml, blockIds, extendedXml)
    if (catalog.comments.length || catalog.revisions.length) annotations = catalog
  } catch { annotations = null }
  let fields: WordFields | null = null
  try {
    const catalog = importWordFields(xml, blockIds)
    if (catalog.fields.length) fields = catalog
  } catch { fields = null }
  // Note bodies are appended after the physical blocks so source-block
  // indexes stay aligned; they are filtered out of every physical mapping.
  if (notesImported) content.push(...notesImported.blocks)
  // Derived display metadata. Malformed styles/numbering/theme parts never
  // block import; the affected paragraphs simply carry no derived display.
  try {
    const paragraphs = blocks.map((block, index) => {
      if (name(block) !== 'w:p') return null
      const properties = children(block).find(node => name(node) === 'w:pPr')
      const direct = readParagraphNumbering(properties)
      if (direct === undefined) return null
      const style = properties && children(properties).find(node => name(node) === 'w:pStyle')
      return { index, item: { styleId: style ? attribute(style, 'val') : undefined, direct } }
    }).filter((entry): entry is NonNullable<typeof entry> => !!entry)
    computeInheritedNumberingLabels(source.parts, paragraphs.map(entry => entry.item)).forEach((result, position) => {
      const node = content[paragraphs[position].index]
      if (node.type === 'paragraph' && result.label !== null) node.attrs!.wordNumberingLabel = result.label
    })
  } catch { /* Unsupported numbering stays source-preserved without labels. */ }
  let styles: ReturnType<typeof importStyleSummary> | null = null
  try { styles = importStyleSummary(source.parts) } catch { styles = null /* Unsupported styles stay source-preserved. */ }
  // Derived display metadata is attached even when no styles part exists: the
  // package default tab interval can still be proven, and a pStyle-free
  // paragraph then carries a default context with a null styles checksum. A
  // package with neither a styles part nor a provable default interval still
  // gets the loop when the host decimal profile is verified (a decimal target
  // does not depend on either), which is the only case that pays for the read.
  let rootDecimalProfile: WordBodyTabDecimalProfile | null = null
  if (styles || tabResolver.defaults || tabResolver.decimalProfile !== null) {
    try {
      const theme = styles ? readTheme(source.parts) : null
      // Physical block binding by source index: derived contexts for note-body
      // paragraphs (no `wordBlock`) are emitted without a section guard.
      const sourceBlocks = new Map<number, XmlNode>()
      blocks.forEach((item, index) => sourceBlocks.set(index, item))
      for (const node of content) {
        if (node.type !== 'paragraph' || !node.attrs) continue
        const display: WordStyleDisplay = { version: 1 }
        if (styles) {
          let run: ReturnType<typeof resolveEffectiveRunProperties>, paragraph: ReturnType<typeof resolveEffectiveParagraphProperties>
          try {
            run = resolveEffectiveRunProperties(source.parts, { styleId: (node.attrs.wordStyleId as string) ?? null, theme: theme! })
            paragraph = resolveEffectiveParagraphProperties(source.parts, { styleId: (node.attrs.wordStyleId as string) ?? null })
          } catch { continue /* Unresolvable style chain: no derived display for this paragraph. */ }
          Object.assign(display, {
            ...(run.bold !== undefined ? { bold: run.bold } : {}), ...(run.italic !== undefined ? { italic: run.italic } : {}),
            ...(run.color ? { color: run.color } : {}), ...(run.fontFamily ? { fontFamily: run.fontFamily } : {}),
            ...(run.fontSize !== undefined ? { fontSize: run.fontSize } : {}),
            ...(paragraph.alignment ? { alignment: paragraph.alignment === 'both' ? 'justify' as const : paragraph.alignment as 'left' | 'right' | 'center' } : {}) })
        }
        const block = typeof node.attrs.wordBlock === 'number' ? sourceBlocks.get(node.attrs.wordBlock) : undefined
        const bodyTabs = bodyTabContextForNode(node, block, tabResolver)
        if (bodyTabs) display.bodyTabs = bodyTabs
        const bodyTabDefaults = bodyTabDefaultContextForNode(node, block, tabResolver)
        if (bodyTabDefaults) display.bodyTabDefaults = bodyTabDefaults
        const bodyTabDecimal = bodyTabDecimalContextForNode(node, block, tabResolver)
        if (bodyTabDecimal) {
          display.bodyTabDecimal = bodyTabDecimal
          // The root summary reports the actual verified host value (never a
          // field-code guess) and only when a paragraph binds it.
          rootDecimalProfile = tabResolver.decimalProfile
        }
        if (Object.keys(display).length > 1) node.attrs.wordStyleDisplay = display
      }
    } catch { /* Unsupported styles/theme stay source-preserved without display metadata. */ }
  }
  const layout = !find(body, 'w:pPr').some(node => find(node, 'w:sectPr').length)
    ? importPageLayout(children(body).find(node => name(node) === 'w:sectPr')) : null
  const stories = importStories(source)
  const storyFields = capturedStoryFieldBaselines(source.parts, stories)
  let styleAssets: ReturnType<typeof readWordStyleAssets> = null
  try { styleAssets = readWordStyleAssets(source.parts) } catch { /* Opaque catalogs remain source-preserved. */ }
  return canonicalModelJSON({ type: 'doc', attrs: { ...(layout ? { wordPageLayout: layout } : {}), ...(stories ? { wordStories: stories } : {}),
    ...(sectionData?.sections ? { wordSections: sectionData.sections } : {}), ...(styles ? { wordStyles: styles } : {}),
    ...(tabResolver.defaults ? { wordBodyTabDefaults: tabResolver.defaults } : {}),
    ...(rootDecimalProfile ? { wordBodyTabDecimalProfile: rootDecimalProfile } : {}),
    ...(notesImported ? { wordNotes: notesImported.metadata } : {}),
    ...(annotations ? { wordAnnotations: annotations } : {}), ...(fields ? { wordFields: fields } : {}),
    ...(styleAssets ? { wordStyleAssets: styleAssets } : {}),
    ...(storyFields.length ? { wordStoryFields: { version: 1, stories: storyFields } } : {}) }, content })
}

const withoutIdentity = (value: ModelNode): ModelNode => {
  const cloned = structuredClone(value)
  const walk = (node: ModelNode) => {
    if (node.attrs) delete node.attrs.blockId
    node.content?.forEach(walk)
  }
  walk(cloned)
  return cloned
}
/**
 * Model-text sentinel for inlinePageBreak: one position, distinct from the
 * hardBreak newline, so text diffs and output verification never confuse the
 * two break kinds. It is a private-use codepoint that assertXmlText tolerates
 * and is never rendered into run text.
 */
const INLINE_PAGE_BREAK_SENTINEL = '\uE000'
const plainModelText = (node: ModelNode): string =>
  (node.content ?? []).map(child => {
    // Note references occupy one sentinel position so run offsets stay aligned.
    if (child.type === 'footnoteReference') {
      if (child.marks?.length) throw new Error('Unsupported Word inline content or marks')
      return '\uFFFC'
    }
    if (!['text', 'hardBreak', 'inlinePageBreak', 'wordTab'].includes(child.type) || child.marks?.some(mark => !runMarks[(mark as { type: string }).type] &&
      !['textStyle', 'highlight', 'wordLanguage'].includes((mark as { type: string }).type))) {
      throw new Error('Unsupported Word inline content or marks')
    }
    // wordTab occupies one real tab position; a literal tab can never collide
    // with it because tab characters stay refused as unsupported controls.
    return child.type === 'hardBreak' ? '\n' : child.type === 'inlinePageBreak' ? INLINE_PAGE_BREAK_SENTINEL :
      child.type === 'wordTab' ? '\t' : child.text || ''
  }).join('')
function markSegments(node: ModelNode): Array<{ start: number; end: number; types: string[]; style: Record<string, unknown> }> {
  let offset = 0
  return (node.content ?? []).map(child => {
    const start = offset
    offset += ['hardBreak', 'inlinePageBreak', 'wordTab', 'footnoteReference'].includes(child.type) ? 1 : (child.text || '').length
    return { start, end: offset, types: (child.marks ?? []).map(mark => (mark as { type: string }).type).sort(),
      style: { ...normalizedStyle((child.marks || []) as RunMark[]),
        highlight: normalizedHighlight((child.marks || []) as RunMark[]),
        language: normalizedLanguage((child.marks || []) as RunMark[]) } }
  })
}
function hasMark(node: ModelNode | undefined, type: string): boolean {
  return !!node?.marks?.some(mark => (mark as RunMark).type === type) || !!node?.content?.some(child => hasMark(child, type))
}
function comparisonSegments(node: ModelNode, unmodeledStyle: boolean, unmodeledHighlight = false, unmodeledLanguage = false) {
  const ranges = markSegments(node).map(range => {
    const { highlight, language, ...style } = range.style
    const ignored = [unmodeledStyle && 'textStyle', unmodeledHighlight && 'highlight', unmodeledLanguage && 'wordLanguage']
    return { ...range, types: range.types.filter(type => !ignored.includes(type)),
      style: { ...(unmodeledStyle ? {} : style), ...(!unmodeledHighlight ? { highlight } : {}), ...(!unmodeledLanguage ? { language } : {}) } }
  })
  const merged: typeof ranges = []
  for (const range of ranges) {
    const prior = merged[merged.length - 1]
    if (prior && prior.end === range.start && JSON.stringify(prior.types) === JSON.stringify(range.types) &&
      JSON.stringify(prior.style) === JSON.stringify(range.style)) prior.end = range.end
    else merged.push({ ...range })
  }
  return merged
}
function verifyParagraphProperties(node: ModelNode, result: ModelNode, previous: ModelNode | undefined): void {
  for (const key of ['textAlign', 'pageBreakBefore', 'keepWithNext']) {
    if ((previous?.attrs?.[key] ?? null) === (node.attrs?.[key] ?? null)) continue
    const expected = key === 'textAlign' ? node.attrs?.[key] ?? null : node.attrs?.[key] === true
    if ((result.attrs?.[key] ?? null) !== expected) throw new Error('Word output paragraph properties do not match the canonical model')
  }
  const namedChanged = (previous?.attrs?.styleId ?? null) !== (node.attrs?.styleId ?? null)
  const styleChanged = namedChanged || (previous?.attrs?.wordStyleId ?? null) !== (node.attrs?.wordStyleId ?? null)
  const expectedStyle = namedChanged ? node.attrs?.styleId == null ? null : `lexicon-${node.attrs.styleId}` : node.attrs?.wordStyleId ?? null
  if (styleChanged && (result.attrs?.wordStyleId ?? null) !== expectedStyle) throw new Error('Word output style does not match the canonical model')
  // Numbering is authoritative only as a numId/ilvl reference; labels are derived.
  const numberingTouched = previous?.attrs && 'wordNumbering' in previous.attrs
    ? JSON.stringify(previous.attrs.wordNumbering ?? null) !== JSON.stringify(node.attrs?.wordNumbering ?? null)
    : (node.attrs?.wordNumbering ?? null) !== null
  if (numberingTouched) {
    const expected = node.attrs?.wordNumbering ?? null
    const actual = (result.attrs?.wordNumbering ?? null) as { numId?: number } | null
    // Clearing numbering may compile to an explicit w:numId=0 suppression.
    const matches = expected === null ? actual === null || actual.numId === 0 :
      JSON.stringify(actual) === JSON.stringify(expected)
    if (!matches) throw new Error('Word output numbering does not match the canonical model')
  }
  const before = (previous?.attrs?.wordParagraphFormat || {}) as Record<string, unknown>
  const after = (node.attrs?.wordParagraphFormat || {}) as Record<string, unknown>
  const projected = (result.attrs?.wordParagraphFormat || {}) as Record<string, unknown>
  for (const key of Array.from(new Set([...Object.keys(before), ...Object.keys(after)]))) {
    if (key === 'version' || JSON.stringify(before[key]) === JSON.stringify(after[key])) continue
    if (JSON.stringify(after[key]) !== JSON.stringify(projected[key])) throw new Error('Word output direct formatting does not match the canonical model')
  }
}
function writeStories(previous: WordStories | null, next: WordStories | null, source: ReturnType<typeof partsFor>): { references: string[]; first: boolean } | undefined {
  if (JSON.stringify(previous) === JSON.stringify(next)) return
  const oldStories = previous?.stories || []
  if (!next || oldStories.length > next.stories.length) throw new Error('Word story removal requires a relationship adapter')
  const captured = importStories(source)
  for (let index = 0; index < oldStories.length; index++) {
    const before = oldStories[index], after = next.stories[index]
    if (JSON.stringify({ ...before, model: null }) !== JSON.stringify({ ...after, model: null })) throw new Error('Word story source binding changed')
    const bound = captured?.stories.find(story => before.partName ? story.partName === before.partName :
      story.kind === before.kind && story.variant === before.variant)
    if (!bound || (before.partName && JSON.stringify({ ...bound, model: null, checksum: null }) !== JSON.stringify({ ...before, model: null, checksum: null })) ||
      (!before.model && before.checksum !== bound.checksum)) throw new Error('Word story source does not match its binding')
    if (JSON.stringify(before.model) === JSON.stringify(after.model)) continue
    if (!before.model || !after.model || !bound.model) throw new Error('Preserved Word stories cannot be edited')
    const oldModel = canonicalModelJSON(before.model) as unknown as ModelNode, model = canonicalModelJSON(after.model) as unknown as ModelNode
    const projected = bound.model as unknown as ModelNode
    if (oldModel.content?.length !== projected.content?.length || oldModel.content?.some((node, index) =>
      node.type !== projected.content![index].type || plainModelText(node) !== plainModelText(projected.content![index]) ||
      JSON.stringify(comparisonSegments(node, false, !hasMark(node, 'highlight'), !hasMark(node, 'wordLanguage'))) !==
      JSON.stringify(comparisonSegments(projected.content![index], false, !hasMark(node, 'highlight'), !hasMark(node, 'wordLanguage'))))) throw new Error('Word story baseline does not match source bytes')
    if (JSON.stringify(oldModel.attrs) !== JSON.stringify(model.attrs) || oldModel.content?.length !== model.content?.length) throw new Error('Word story structure requires an adapter')
    const part = source.parts.find(part => part.name === bound.partName)!
    const xml = part.data.toString(), root = parseXml(xml).children.find(node => 'attribs' in node)!
    const blocks = children(root).filter(node => name(node) === 'w:p')
    if (blocks.length !== oldModel.content!.length) throw new Error('Word story paragraph count mismatch')
    const prefix = 'name' in root && root.name.includes(':') ? root.name.split(':')[0] : ''
    const storySource = { ...source, xml, wordNamespace: namespace(root, prefix)! }
    const replacements: Array<{ start: number; end: number; value: string }> = []
    model.content!.forEach((node, paragraphIndex) => {
      const old = oldModel.content![paragraphIndex], block = blocks[paragraphIndex]
      if (node.type !== 'paragraph' || node.attrs?.blockId !== old.attrs?.blockId) throw new Error('Word story paragraph identity changed')
      if (JSON.stringify(node) !== JSON.stringify(old)) replacements.push({ start: block.startIndex!, end: block.endIndex! + 1,
        value: paragraphXml(node, old, block, storySource) })
    })
    let output = xml
    replacements.sort((a, b) => b.start - a.start).forEach(change => { output = output.slice(0, change.start) + change.value + output.slice(change.end) })
    part.data = Buffer.from(output)
    const resultRoot = parseXml(output).children.find(node => 'attribs' in node)!
    const results = children(resultRoot).filter(node => name(node) === 'w:p')
    model.content!.forEach((node, paragraphIndex) => {
      const result: ModelNode = { type: 'paragraph', attrs: paragraphAttributes(results[paragraphIndex]), content: inlineModel(results[paragraphIndex]) }
      const old = oldModel.content![paragraphIndex]
      const unmodeledHighlight = !hasMark(old, 'highlight') && !hasMark(node, 'highlight')
      const unmodeledLanguage = !hasMark(old, 'wordLanguage') && !hasMark(node, 'wordLanguage')
      if (plainModelText(node) !== plainModelText(result) ||
        JSON.stringify(comparisonSegments(node, false, unmodeledHighlight, unmodeledLanguage)) !==
        JSON.stringify(comparisonSegments(result, false, unmodeledHighlight, unmodeledLanguage))) throw new Error('Word story output does not match the canonical model')
      verifyParagraphProperties(node, result, oldModel.content![paragraphIndex])
    })
  }
  const added = next.stories.slice(oldStories.length)
  if (!added.length) return
  if (find(source.body, 'w:pPr').some(node => find(node, 'w:sectPr').length) ||
    children(source.body).filter(node => name(node) === 'w:sectPr').length > 1) throw new Error('Story creation requires a single section')
  const capturedKinds = new Set([...find(source.body, 'w:headerReference'), ...find(source.body, 'w:footerReference')]
    .map(node => `${name(node) === 'w:headerReference' ? 'header' : 'footer'}:${attribute(node, 'type')}`))
  const relationshipNs = source.wordNamespace.includes('purl.oclc.org') ?
    'http://purl.oclc.org/ooxml/officeDocument/relationships' : 'http://schemas.openxmlformats.org/officeDocument/2006/relationships'
  const references = added.map(story => {
    const key = `${story.kind}:${story.variant}`
    if (capturedKinds.has(key)) throw new Error('Story variant already exists')
    capturedKinds.add(key)
    if (!story.model || story.model.attrs && Object.values(story.model.attrs).some(value => value != null)) throw new Error('Unsupported new story properties')
    const xml = renderWordStoryPart(story, source.wordNamespace).toString('utf8')
    return publishStoryPart(source.parts, story, Buffer.from(xml), relationshipNs)
  })
  if (added.some(story => story.variant === 'even')) {
    enableEvenStories(source.parts, source.wordNamespace, relationshipNs)
  }
  return { references, first: added.some(story => story.variant === 'first') }
}
function tableXml(node: ModelNode, previous: ModelNode, block: XmlNode, source: ReturnType<typeof partsFor>,
  renderParagraph?: ComplexTableAdapters['renderParagraph']): string {
  const sameAttrs = (a: ModelNode, b: ModelNode) =>
    JSON.stringify(withoutIdentity({ ...a, content: [] })) === JSON.stringify(withoutIdentity({ ...b, content: [] }))
  if (!sameAttrs(node, previous) || node.content?.length !== previous.content?.length) throw new Error('Word table structure requires a grid adapter')
  const rows = children(block).filter(child => name(child) === 'w:tr')
  const replacements: Array<{ start: number; end: number; value: string }> = []
  node.content!.forEach((row, rowIndex) => {
    const oldRow = previous.content![rowIndex]
    if (!sameAttrs(row, oldRow) || row.content?.length !== oldRow.content?.length) throw new Error('Word table row structure changed')
    const cells = children(rows[rowIndex]).filter(child => name(child) === 'w:tc')
    row.content!.forEach((cell, cellIndex) => {
      const oldCell = oldRow.content![cellIndex]
      if (!sameAttrs(cell, oldCell) || cell.content?.length !== oldCell.content?.length) throw new Error('Word table cell geometry requires an adapter')
      const paragraphs = children(cells[cellIndex]).filter(child => name(child) === 'w:p')
      cell.content!.forEach((paragraph, paragraphIndex) => {
        const before = oldCell.content![paragraphIndex]
        if (paragraph.attrs?.blockId !== before.attrs?.blockId || paragraph.type !== 'paragraph') throw new Error('Word table paragraph identities changed')
        if (JSON.stringify(paragraph) === JSON.stringify(before)) return
        const original = paragraphs[paragraphIndex]
        replacements.push({ start: original.startIndex!, end: original.endIndex! + 1,
          value: renderParagraph ? renderParagraph(paragraph, before, original) : paragraphXml(paragraph, before, original, source) })
      })
    })
  })
  let xml = raw(source.xml, block)
  replacements.sort((a, b) => b.start - a.start).forEach(change => {
    const start = change.start - block.startIndex!, end = change.end - block.startIndex!
    xml = xml.slice(0, start) + change.value + xml.slice(end)
  })
  return xml
}
/**
 * Rebind authored note metadata with the accepted publication bindings from
 * the last verified compile (allocated note ids, part checksums). Pure: the
 * caller's authored object is never mutated.
 */
function rebindNoteMetadata(authored: WordNotes, prior: WordNotes): WordNotes {
  const rebound = structuredClone(authored)
  for (const key of ['footnotes', 'endnotes'] as const) {
    const story = rebound[key], accepted = prior[key]
    if (!story || !accepted) continue
    story.partName = accepted.partName
    story.checksum = accepted.checksum
    for (const note of story.notes) {
      const found = accepted.notes.find(entry => entry.id === note.id)
      if (!found) throw new Error('Derived Word note bindings do not match the authored baseline')
      if (found.noteId !== undefined) note.noteId = found.noteId
      if (found.readOnly) note.readOnly = true
    }
  }
  return rebound
}
/** Note bindings compared order-independent: caller order need not match part order. */
const normalizedNotes = (value: WordNotes | null): WordNotes | null => {
  if (!value) return null
  const cloned = structuredClone(value)
  for (const key of ['footnotes', 'endnotes'] as const) {
    const story = cloned[key]
    if (!story) continue
    story.notes.sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0))
    // Story settings serialize in a fixed key order (callers may assign
    // settings in any order; the importer always emits pos/numFmt/... order).
    cloned[key] = { partName: story.partName, checksum: story.checksum, notes: story.notes,
      ...(story.pos !== undefined ? { pos: story.pos } : {}),
      ...(story.numFmt !== undefined ? { numFmt: story.numFmt } : {}),
      ...(story.numStart !== undefined ? { numStart: story.numStart } : {}),
      ...(story.numRestart !== undefined ? { numRestart: story.numRestart } : {}) } as typeof story
  }
  return cloned
}
/** Paragraphs carrying advanced source-bound image bindings. */
const isMixedImageBlock = (node: ModelNode): boolean =>
  node.type === 'paragraph' && (node.attrs?.wordImageRuns != null || node.attrs?.wordAnchorStandalone != null)
/** Model text of an object paragraph: objects contribute no `w:t` text. */
const objectModelText = (node: ModelNode): string =>
  (node.content ?? []).map(child => child.type === 'text' ? child.text || '' : '').join('')
const isAuthoredStandaloneAnchor = (node: ModelNode): boolean =>
  node.type === 'paragraph' && node.attrs?.wordImageRuns == null && node.attrs?.wordAnchorStandalone == null &&
  node.content?.length === 1 && node.content[0].type === 'anchoredImage' && node.content[0].attrs?.wordAnchorRun == null
/**
 * Renderer-independent comparison of a mixed/anchored paragraph: text plus
 * marks (provenance `wordRun` marks excluded) and per-image editable attrs
 * matched by content order. Bindings and run ordinals are provenance, not
 * authored state, and are verified separately against the package bytes.
 */
function comparableMixed(node: ModelNode): string {
  return JSON.stringify((node.content || []).map(child => {
    if (child.type === 'text') {
      const marks = (child.marks || []).map(mark => mark as RunMark)
        .filter(mark => mark.type !== 'wordRun')
        .map(mark => mark.type === 'textStyle' ? { type: 'textStyle', attrs: normalizedStyle([mark]) } : mark)
        .map(mark => `${mark.type}:${JSON.stringify(mark.attrs ?? null)}`).sort()
      return { text: child.text || '', marks }
    }
    if (child.type === 'inlineImage') {
      return { image: true, src: child.attrs?.src ?? null, alt: child.attrs?.alt ?? null,
        width: child.attrs?.width ?? null, height: child.attrs?.height ?? null }
    }
    if (child.type === 'anchoredImage') {
      const poly = child.attrs?.wordWrapPolygon as { wrap?: string; polygon?: { points?: unknown } } | null | undefined
      const geomPoly = (child.attrs?.wordAnchorGeometry as { polygon?: { points?: unknown } } | null | undefined)?.polygon
      return { anchored: true, src: child.attrs?.src ?? null, alt: child.attrs?.alt ?? null,
        width: child.attrs?.width ?? null, height: child.attrs?.height ?? null,
        wrap: poly?.wrap ?? child.attrs?.wrap ?? null, behindDoc: child.attrs?.behindDoc === true,
        positionH: child.attrs?.positionH ?? null, positionV: child.attrs?.positionV ?? null,
        polygonPoints: poly?.polygon?.points ?? (child.attrs?.wordWrapPolygon === null ? null : geomPoly?.points ?? null),
        effects: child.attrs?.wordEffects ?? null }
    }
    throw new Error('Unsupported Word inline content or marks')
  }))
}

function comparableTable(node: ModelNode, historical?: ModelNode): ModelNode {
  // Word-object capture views that follow an edit (equation tokens/tree,
  // chart caches, diagram texts, drawing frame values) compare through
  // their edit-invariant pins only.
  const value = withoutVolatileObjectCapture(withoutIdentity(node))
  delete value.attrs?.wordBlock
  const represented = (node: ModelNode, type: string): boolean =>
    !!node.marks?.some(mark => (mark as RunMark).type === type) || !!node.content?.some(child => represented(child, type))
  const ignored = historical ? ['highlight', 'wordLanguage'].filter(type => !represented(historical, type)) : []
  const normalize = (node: ModelNode) => {
    if (node.marks) node.marks = node.marks.filter(mark => !ignored.includes((mark as RunMark).type)).map(mark => {
      const item = mark as RunMark
      return item.type === 'highlight' ? { type: item.type, attrs: normalizedHighlight([item]) } :
        item.type === 'wordLanguage' ? { type: item.type, attrs: normalizedLanguage([item]) } : item
    })
    node.content?.forEach(normalize)
    if (node.type === 'paragraph' && !isObjectParagraphNode(node) && node.content) {
      const content: ModelNode[] = []
      for (const child of node.content) {
        if (child.type === 'text') {
          child.marks = child.marks?.filter(mark => (mark as RunMark).type !== 'wordRun')
          if (!child.marks?.length) delete child.marks
        }
        const last = content.at(-1)
        if (child.type === 'text' && last?.type === 'text' &&
          JSON.stringify(child.marks) === JSON.stringify(last.marks)) last.text = (last.text || '') + (child.text || '')
        else content.push(child)
      }
      node.content = content
    }
  }
  normalize(value)
  return value
}

/** A table can become plain when its last inline object is removed. Retain
 * the richer source projection for proof, rather than discarding its grid. */
function objectTableProjection(expected: ModelNode, projected: ModelNode, block: XmlNode,
  ctx: ImagePackageContext): ModelNode {
  if (expected.type !== 'table' || !!expected.attrs?.wordTableLayout === !!projected.attrs?.wordTableLayout) return projected
  const object = (paragraph: XmlNode) => importObjectParagraph(paragraph, { sourceBlock: null, allowSlotPayloads: true }, ctx, { paragraphAttributes })
  const rich = !expected.attrs?.wordTableLayout
    ? tableModel(block, Number(expected.attrs?.wordBlock ?? 0), paragraph => object(paragraph)?.content ?? null)
    : importComplexTable(block, Number(expected.attrs.wordBlock ?? 0), {
    editableParagraph: paragraph => editable(paragraph) || !!object(paragraph),
    importInline: paragraph => object(paragraph)?.content ?? inlineModel(paragraph),
    paragraphAttributes, renderParagraph: () => { throw new Error('Import-only table projection') }
  }, { extendedProperties: true })
  return rich ? (canonicalModelJSON({ type: 'doc', content: [rich] }) as unknown as ModelNode).content![0] : projected
}

function paragraphXml(node: ModelNode, previous: ModelNode | undefined, block: XmlNode | undefined,
  source: ReturnType<typeof partsFor>, notes?: ReadonlyMap<string, { kind: WordNoteKind; noteId: number }>): string {
  if (node.type === 'pageBreak') {
    if (node.attrs?.wordParagraphFormat != null || node.attrs?.wordStyleId != null || node.attrs?.wordNumbering != null) {
      throw new Error('Page-break formatting must belong to a paragraph')
    }
    return `<w:p xmlns:w="${source.wordNamespace}"><w:r><w:br w:type="page"/></w:r></w:p>`
  }
  if (node.type !== 'paragraph') throw new Error('Unsupported Word structural block')
  // A derived body-tab context is re-proven against the captured styles on
  // every compile; it never grants ownership and is never compiled into XML.
  verifyBodyTabContext(source.parts, node, block)
  // wordNumberingLabel/wordStyleDisplay are derived display metadata and are
  // never compiled; only wordNumbering is an authoritative reference.
  const allowed = new Set(['blockId', 'wordBlock', 'pageBreakBefore', 'keepWithNext', 'textAlign', 'styleId', 'wordStyleId',
    'wordParagraphFormat', 'wordNumbering', 'wordNumberingLabel', 'wordStyleDisplay'])
  for (const [key, value] of Object.entries(node.attrs || {})) {
    if (!allowed.has(key) && value !== null) throw new Error('Unsupported Word paragraph property')
  }
  const namedChanged = (node.attrs?.styleId ?? null) !== (previous?.attrs?.styleId ?? null)
  const requestedStyle = namedChanged ? node.attrs?.styleId == null ? null : ensureNamedStyle(source.parts, String(node.attrs.styleId)) : node.attrs?.wordStyleId
  const pPr = block && children(block).find(child => name(child) === 'w:pPr')
  const format = paragraphFormatChanges((previous?.attrs?.wordParagraphFormat ?? null) as WordParagraphFormat | null,
    (node.attrs?.wordParagraphFormat ?? null) as WordParagraphFormat | null, pPr, source.xml)
  const styleChanged = namedChanged || (node.attrs?.wordStyleId ?? null) !== (previous?.attrs?.wordStyleId ?? null)
  if (styleChanged && requestedStyle != null) {
    const styles = source.parts.find(part => part.name === 'word/styles.xml')
    const defined = styles && find(parseXml(styles.data.toString('utf8')) as unknown as XmlNode, 'w:style')
      .some(style => attribute(style, 'styleId') === requestedStyle)
    if (!defined) throw new Error('Word style reference is not defined in the captured package')
  }
  // Numbering change detection is tolerant of historical baselines that lack
  // the attribute entirely: those fall back to the captured source value.
  const sourceNumbering = block ? readParagraphNumbering(pPr) : undefined
  const previousNumbering = previous?.attrs && 'wordNumbering' in previous.attrs
    ? previous.attrs.wordNumbering ?? null
    : (sourceNumbering ? { version: 1, numId: sourceNumbering.numId, ilvl: sourceNumbering.ilvl } : null)
  const nextNumbering = node.attrs?.wordNumbering ?? null
  if (nextNumbering !== null && !isWordNumbering(nextNumbering)) throw new Error('Invalid Word numbering reference')
  const numberingChanged = JSON.stringify(nextNumbering) !== JSON.stringify(previousNumbering ?? null)
  let numberingFragment = ''
  if (numberingChanged) {
    const existingNumPr = pPr && children(pPr).find(child => name(child) === 'w:numPr')
    if (nextNumbering === null || nextNumbering.numId === 0) {
      if (nextNumbering !== null && nextNumbering.numId === 0 && nextNumbering.ilvl !== 0) {
        throw new Error('Word numbering suppression does not carry a level')
      }
      // Clearing numbering must still suppress numbering inherited from the
      // effective paragraph style; an explicit w:numId=0 cancels it.
      let inherited = false
      if (nextNumbering === null) {
        try {
          inherited = !!resolveEffectiveParagraphProperties(source.parts,
            { styleId: requestedStyle == null ? null : String(requestedStyle) }).numbering
        } catch { inherited = false }
      }
      if (existingNumPr) {
        // Reuse the strict adapter validation for removal (dirty numPr refuses).
        paragraphNumberingFragment(source.parts, existingNumPr, null)
      }
      numberingFragment = nextNumbering !== null || inherited
        ? '<w:numPr><w:ilvl w:val="0"/><w:numId w:val="0"/></w:numPr>' : ''
    } else {
      if (!readNumberingCatalog(source.parts)) {
        const relationshipNs = source.wordNamespace.includes('purl.oclc.org')
          ? 'http://purl.oclc.org/ooxml/officeDocument/relationships'
          : 'http://schemas.openxmlformats.org/officeDocument/2006/relationships'
        ensureNumberingPart(source.parts, source.wordNamespace, relationshipNs)
      }
      numberingFragment = paragraphNumberingFragment(source.parts, existingNumPr || undefined,
        { numId: nextNumbering.numId, ilvl: nextNumbering.ilvl })
    }
  }
  const paragraphFlags: Array<[string, string]> = [['pageBreakBefore', 'w:pageBreakBefore'], ['keepWithNext', 'w:keepNext'], ['textAlign', 'w:jc']]
  const changed = paragraphFlags.filter(([key]) => (node.attrs?.[key] ?? null) !== (previous?.attrs?.[key] ?? null))
  let properties = pPr ? raw(source.xml, pPr) : ''
  if (changed.length || format.tags.length || styleChanged || numberingChanged) {
    const retained = pPr ? children(pPr).filter(child => !format.tags.includes(name(child)) && !(styleChanged && name(child) === 'w:pStyle') &&
      !(numberingChanged && name(child) === 'w:numPr') &&
      !changed.some(([, tag]) => name(child) === tag)).map(child => raw(source.xml, child)).join('') : ''
    const added = changed.map(([key, tag]) => {
      const value = node.attrs?.[key]
      if (key === 'textAlign') {
        if (value == null) return ''
        if (!['left', 'right', 'center', 'justify'].includes(String(value))) throw new Error('Unsupported Word alignment')
        return scalarProperty(tag, value === 'justify' ? 'both' : String(value), pPr)
      }
      return scalarProperty(tag, value === true ? '1' : '0', pPr)
    }).join('')
    const opening = pPr ? raw(source.xml, pPr).match(/^<[^>]+>/)![0].replace(/\/>$/, '>') : '<w:pPr>'
    const close = pPr && 'name' in pPr ? pPr.name : 'w:pPr'
    properties = `${opening}${retained}${added}${numberingFragment}${format.added}${styleChanged ? scalarProperty('w:pStyle', requestedStyle == null ? undefined : String(requestedStyle), pPr) : ''}</${close}>`
  }
  const originalRuns = block ? children(block).filter(child => name(child) === 'w:r') : []
  let cursor = 0
  const runs = originalRuns.map(run => {
    const start = cursor
    cursor += children(run).map(child => name(child) === 'w:t' ? text(child) :
      name(child) === 'w:br' ? '\n' : name(child) === 'w:tab' ? '\t' : noteReference(child) ? '\uFFFC' : '').join('').length
    return { run, start, end: cursor }
  })
  const oldText = previous ? plainModelText(previous) : ''
  const unmodeledStyle = !!previous?.attrs?.blockId && !(previous.content || []).some(child =>
    child.marks?.some(mark => (mark as RunMark).type === 'textStyle'))
  const unmodeledHighlight = !!previous && !hasMark(previous, 'highlight') && !hasMark(node, 'highlight')
  const unmodeledLanguage = !!previous && !hasMark(previous, 'wordLanguage') && !hasMark(node, 'wordLanguage')
  const newText = plainModelText(node)
  assertXmlText(newText)
  if ((node.content || []).some(child => child.type === 'text' && /[\n\r\t]/.test(child.text || ''))) throw new Error('Word run text contains unsupported controls')
  let prefix = 0, suffix = 0
  while (prefix < oldText.length && prefix < newText.length && oldText[prefix] === newText[prefix]) prefix++
  while (suffix < oldText.length - prefix && suffix < newText.length - prefix &&
    oldText[oldText.length - suffix - 1] === newText[newText.length - suffix - 1]) suffix++
  const oldEnd = oldText.length - suffix, newEnd = newText.length - suffix
  const sourceOffset = (position: number) => position < prefix ? position : position >= newEnd
    ? position + oldEnd - newEnd : Math.min(prefix === oldEnd ? Math.max(0, prefix - 1) : prefix, Math.max(0, oldText.length - 1))
  const upperBound = (values: number[], value: number): number => {
    let low = 0, high = values.length
    while (low < high) {
      const mid = (low + high) >>> 1
      if (values[mid] <= value) low = mid + 1
      else high = mid
    }
    return low
  }
  const runEnds = runs.map(range => range.end)
  const runAt = (offset: number) => runs[upperBound(runEnds, offset)] || runs[runs.length - 1]
  const mappedEnds = runs.map(range => range.end <= prefix ? range.end :
    range.end >= oldEnd ? range.end + newEnd - oldEnd : -1).filter(position => position >= 0)
  const renderRun = (value: string, marks: RunMark[], sourceRun?: XmlNode, breakPayload?: 'line' | 'page' | 'tab'): string => {
    const types = marks.map(mark => mark.type)
    const rPr = sourceRun && children(sourceRun).find(child => name(child) === 'w:rPr')
    const original = sourceRun ? directMarks(sourceRun).map(mark => mark.type) : []
    const changedMarks = Object.entries(runMarks).filter(([type]) => original.includes(type) !== types.includes(type))
    const styles = styleChanges(unmodeledStyle && !marks.some(mark => mark.type === 'textStyle') && sourceRun
      ? [...marks, ...importRunStyle(sourceRun)] : marks, sourceRun)
    const highlighting = highlightChanges(unmodeledHighlight && sourceRun ? [...marks, ...importRunHighlight(sourceRun)] : marks, sourceRun)
    const language = languageChanges(unmodeledLanguage && sourceRun ? [...marks, ...importRunLanguage(sourceRun)] : marks, sourceRun)
    const changedTags = [...styles.tags, ...highlighting.tags, ...language.tags]
    let properties = rPr ? raw(source.xml, rPr) : ''
    if (changedMarks.length || changedTags.length) {
      const retained = rPr ? children(rPr).filter(child => !changedTags.includes(name(child)) && !changedMarks.some(([, tag]) => name(child) === tag))
        .map(child => raw(source.xml, child)).join('') : ''
      const controls = changedMarks.map(([type, tag]) =>
        `<${tag} w:val="${types.includes(type) ? (type === 'underline' ? 'single' : '1') : (type === 'underline' ? 'none' : '0')}"/>`).join('')
      const opening = rPr ? raw(source.xml, rPr).match(/^<[^>]+>/)![0].replace(/\/>$/, '>') : '<w:rPr>'
      const close = rPr && 'name' in rPr ? rPr.name : 'w:rPr'
      properties = `${opening}${retained}${controls}${styles.added}${highlighting.added}${language.added}</${close}>`
    }
    const opening = sourceRun ? raw(source.xml, sourceRun).match(/^<[^>]+>/)![0].replace(/\/>$/, '>') : '<w:r>'
    const close = sourceRun && 'name' in sourceRun ? sourceRun.name : 'w:r'
    return `${opening}${properties}${breakPayload ? (breakPayload === 'page' ? '<w:br w:type="page"/>' : breakPayload === 'tab' ? '<w:tab/>' : '<w:br/>') : `<w:t xml:space="preserve">${escapeXml(value)}</w:t>`}</${close}>`
  }
  let position = 0
  const rendered = (node.content || []).map((child, childIndex) => {
    const value = child.text || ''
    const marks = (child.marks || []) as RunMark[]
    if (child.type === 'footnoteReference') {
      // Reference kind/id come from the trusted note binding, never the renderer.
      const reference = notes?.get(String(child.attrs?.id ?? ''))
      if (!reference) throw new Error('Unbound Word note reference')
      const sourceRun = runAt(sourceOffset(position))?.run
      const previousChild = previous?.content?.[childIndex]
      const sourceRef = sourceRun ? noteRun(sourceRun) : null
      position++
      if (previousChild && JSON.stringify(previousChild) === JSON.stringify(child) &&
        sourceRef && sourceRef.kind === reference.kind && sourceRef.noteId === reference.noteId) {
        return raw(source.xml, sourceRun!)
      }
      return renderNoteReferenceRun(reference.kind, reference.noteId)
    }
    if (child.type === 'hardBreak' || child.type === 'inlinePageBreak' || child.type === 'wordTab') {
      const result = renderRun('', marks, runAt(sourceOffset(position))?.run,
        child.type === 'hardBreak' ? 'line' : child.type === 'inlinePageBreak' ? 'page' : 'tab')
      position++
      return result
    }
    const start = position; position += value.length
    const boundaries = new Set([start, position])
    for (let index = upperBound(mappedEnds, start); index < mappedEnds.length && mappedEnds[index] < position; index++) boundaries.add(mappedEnds[index])
    if (prefix > start && prefix < position) boundaries.add(prefix)
    if (newEnd > start && newEnd < position) boundaries.add(newEnd)
    const points = Array.from(boundaries).sort((a, b) => a - b)
    return points.slice(0, -1).map((point, index) => renderRun(value.slice(point - start, points[index + 1] - start),
      marks, runAt(sourceOffset(point))?.run)).join('')
  }).join('')
  const declarations = block && 'attribs' in block ? Object.entries(block.attribs).filter(([key]) => /^xmlns(?::|$)/.test(key))
    .map(([key, value]) => ` ${key}="${escapeXml(value)}"`).join('') : ''
  const opening = block && previous?.attrs?.blockId === node.attrs?.blockId
    ? raw(source.xml, block).match(/^<[^>]+>/)![0].replace(/\/>$/, '>') : `<w:p${declarations}>`
  const close = block && previous?.attrs?.blockId === node.attrs?.blockId && 'name' in block ? block.name : 'w:p'
  // Bind generated w: elements locally; arbitrary source prefixes remain intact.
  const boundOpening = opening.includes('xmlns:w=') ? opening : opening.replace(/>$/, ` xmlns:w="${source.wordNamespace}">`)
  return `${boundOpening}${properties}${rendered}</${close}>`
}

/** Compile a captured canonical revision against verified source identities. */
export interface WordExportOptions {
  /**
   * Prior accepted derived publication for restart rebinding (allocated note
   * ids, derived image bindings). Never mutated; provenance-checked against
   * the authored baseline and the source package bytes before use.
   */
  priorDerived?: WordDerivedPublication
  /**
   * Receives the full derived publication state after the output is verified.
   * The authored model is never mutated; callers persist this separately.
   */
  captureDerived?: (derived: WordDerivedPublication) => void
}
export type { WordDerivedPublication } from './ooxml/derived-publication'

export function exportWordFidelity(bytes: Buffer, baseline: Record<string, unknown>, model: Record<string, unknown>,
  options?: WordExportOptions): Buffer {
  if (options?.priorDerived !== undefined && !isWordDerivedPublication(options.priorDerived)) {
    throw new Error('Invalid derived Word publication state')
  }
  const priorDerived = options?.priorDerived
  const before = canonicalModelJSON(baseline) as unknown as ModelNode
  const next = canonicalModelJSON(model) as unknown as ModelNode
  const stripDerived = (attrs: ModelNode['attrs']) => ({
    ...attrs, wordPageLayout: null, wordStories: null, wordSections: null, wordStyles: null,
    wordBodyTabDefaults: null, wordBodyTabDecimalProfile: null,
    wordNotes: null, wordAnnotations: null, wordFields: null, wordStyleAssets: null, wordStoryFields: null
  })
  if (JSON.stringify(stripDerived(before.attrs)) !== JSON.stringify(stripDerived(next.attrs))) {
    throw new Error('Word document properties require a fidelity adapter')
  }
  // wordStyles is derived from the captured package (bound by the verified
  // package hash above); it is compared between revisions exactly once and
  // never re-checksummed against the source, so saved baselines stay valid.
  if (JSON.stringify(before.attrs?.wordStyles ?? null) !== JSON.stringify(next.attrs?.wordStyles ?? null)) {
    throw new Error('Word style metadata is derived from the source package and cannot be edited directly')
  }
  // The package default tab interval proof is derived from the source package
  // too: it is stripped from the property comparison above and rejected here
  // when an edit changes it.
  if (JSON.stringify(before.attrs?.wordBodyTabDefaults ?? null) !== JSON.stringify(next.attrs?.wordBodyTabDefaults ?? null)) {
    throw new Error('Word body tab defaults are derived from the source package and cannot be edited directly')
  }
  // The verified host decimal profile is derived metadata too: it is stripped
  // from the property comparison above and rejected here when an edit changes
  // it. The root value must also still match the profile verified for this
  // compile, so a stale or forged root refuses instead of being trusted.
  if (JSON.stringify(before.attrs?.wordBodyTabDecimalProfile ?? null) !== JSON.stringify(next.attrs?.wordBodyTabDecimalProfile ?? null)) {
    throw new Error('Word body tab decimal profile is derived from the host and cannot be edited directly')
  }
  if (JSON.stringify(before.attrs?.wordStyleAssets ?? null) !== JSON.stringify(next.attrs?.wordStyleAssets ?? null)) {
    throw new Error('Word style assets are derived from the source package and cannot be edited directly')
  }
  if (JSON.stringify(before.attrs?.wordStoryFields ?? null) !== JSON.stringify(next.attrs?.wordStoryFields ?? null)) {
    throw new Error('Word story fields require their source-bound preparation adapter')
  }
  const source = partsFor(bytes)
  if (source.parts.some(part => /(?:^|\/)vbaProject\.bin$/i.test(part.name))) throw new Error('Macro-bearing Word packages cannot be exported')
  // Compile-time tab proof mirrors import: only paragraphs whose effective
  // explicit LEFT/RIGHT/CENTER stops (kinds freely mixed per stop, leaders
  // limited to none/dot/hyphen/underscore/middleDot/heavy) — direct plus proven
  // style-inherited — are provably effective can compile tab characters.
  const tabResolver = bodyTabResolver(source.parts)
  // Root decimal profile re-proof: the host profile is read independently fresh
  // for this compile (the resolver is built for this compile's parts), so a
  // locale change, a forged profile or an unknown host refuses the model
  // instead of compiling a decimal alignment against an unverified separator.
  const rootDecimalProfile = before.attrs?.wordBodyTabDecimalProfile ?? null
  if (rootDecimalProfile !== null &&
    (!isWordBodyTabDecimalProfile(rootDecimalProfile) ||
      tabResolver.decimalProfile?.profileId !== rootDecimalProfile.profileId)) {
    throw new Error('Word body tab decimal profile does not match the verified host profile')
  }
  // footnoteContent bodies are canonical blocks but NOT physical body blocks;
  // they are bound through the trusted note metadata instead.
  const physicalBlock = (node: ModelNode) =>
    !['assetManifest', 'footnoteContent', 'wordNoteBody'].includes(node.type)
  const objectKey = (node: ModelNode): string | null =>
    node.type === 'paragraph' && typeof node.attrs?.blockId === 'string' ? `block:${node.attrs.blockId}` :
      node.type === 'footnoteContent' && typeof node.attrs?.id === 'string'
        ? `note:${node.attrs.id}:${node.attrs.notePart ?? 0}` : null
  const collectObjectParagraphs = (root: ModelNode): Map<string, ModelNode> => {
    const result = new Map<string, ModelNode>()
    const visit = (node: ModelNode) => {
      const key = objectKey(node)
      if (key) {
        if (result.has(key)) throw new Error('Duplicate Word paragraph identity')
        result.set(key, node)
      }
      node.content?.forEach(visit)
    }
    visit(root)
    return result
  }
  const authoredParagraphs = collectObjectParagraphs(next)
  const previousParagraphs = collectObjectParagraphs(before)
  const rebasedPrevious = new Map<string, ModelNode>(), rebasedNext = new Map<string, ModelNode>()
  const objectPublications: Record<string, ObjectParagraphPublication> = {}
  for (const [key, entry] of Object.entries(priorDerived?.objectParagraphs || {})) {
    const prior = previousParagraphs.get(key)
    if (!prior) throw new Error('Word object publication names a foreign paragraph')
    const part = source.parts.find(item => item.name === entry.sourcePart)
    if (!part || !find(parseXml(part.data.toString('utf8')), 'w:p').some(paragraph =>
      `sha256:${digest(raw(part.data.toString('utf8'), paragraph))}` === entry.checksum)) {
      throw new Error('Word object publication source checksum changed')
    }
    const requested = authoredParagraphs.get(key)
    const rebased = rebaseObjectParagraph(prior, requested ?? prior, entry)
    rebasedPrevious.set(key, rebased.previous)
    if (requested) {
      rebasedNext.set(key, rebased.node)
      objectPublications[key] = entry
    }
  }
  const rebaseTree = (node: ModelNode, entries: Map<string, ModelNode>): ModelNode => {
    const replacement = entries.get(objectKey(node) || '') ?? node
    return replacement.content ? { ...replacement, content: replacement.content.map(child => rebaseTree(child, entries)) } : replacement
  }
  before.content = before.content?.map(child => rebaseTree(child, rebasedPrevious))
  next.content = next.content?.map(child => rebaseTree(child, rebasedNext))
  let oldBlocks = (before.content || []).filter(physicalBlock)
  let newBlocks = (next.content || []).filter(physicalBlock)
  if (oldBlocks.length !== source.blocks.length) throw new Error('Word baseline does not match source block count')
  const binding = bindSource('captured-word-source', digest(bytes),
    { ...before, content: oldBlocks } as unknown as Record<string, unknown>)
  const imported = importWordFidelity(bytes) as unknown as ModelNode
  // Restart rebinding: derived image bindings (fresh media checksums/sizes
  // from the last accepted compile) substitute the stale authored bindings.
  // Substitution is confined to blockIds the baseline already carries — no
  // binding reassignment is accepted — and a wrong/foreign binding still fails
  // the exact baseline-vs-source comparison below.
  if (priorDerived?.images) {
    const derivedImages = priorDerived.images
    const substitutedOld = new Map<string, string>()
    oldBlocks = oldBlocks.map(node => {
      if (node.type !== 'image') return node
      const id = String(node.attrs?.blockId || '')
      const derivedBinding = derivedImages[id]
      if (!derivedBinding) return node
      substitutedOld.set(id, JSON.stringify(node.attrs?.wordImage ?? null))
      return { ...node, attrs: { ...node.attrs, wordImage: derivedBinding } }
    })
    newBlocks = newBlocks.map(node => {
      if (node.type !== 'image') return node
      const id = String(node.attrs?.blockId || '')
      // The caller still carries the baseline's original (stale) binding.
      if (!substitutedOld.has(id) || JSON.stringify(node.attrs?.wordImage ?? null) !== substitutedOld.get(id)) return node
      return { ...node, attrs: { ...node.attrs, wordImage: derivedImages[id] } }
    })
  }
  // Derived advanced-image publications are accepted only for blockIds the
  // authored baseline already carries with the matching binding kind;
  // segment checksums/hashes are additionally pinned to the package bytes
  // by the compile adapters themselves. Anything else is a foreign blob.
  for (const [id, entry] of Object.entries(priorDerived?.mixedParagraphs ?? {})) {
    const base = oldBlocks.find(node => String(node.attrs?.blockId || '') === id)
    if (!base || base.attrs?.wordImageRuns == null || entry.blockId !== id) {
      throw new Error('Derived Word image paragraph bindings do not match the authored baseline')
    }
  }
  const ctx = packageContext(source)
  for (const [id, entry] of Object.entries(priorDerived?.anchoredRuns ?? {})) {
    const base = oldBlocks.find(node => String(node.attrs?.blockId || '') === id)
    if (!base || entry.blockId !== id ||
      (base.attrs?.wordAnchorStandalone == null && !(isAuthoredStandaloneAnchor(base) && isWordAnchoredDrawingPublication(entry)))) {
      throw new Error('Derived Word anchored bindings do not match the authored baseline')
    }
  }
  oldBlocks.forEach((node, index) => {
    const projected = objectTableProjection(node, imported.content![index], source.blocks[index], ctx)
    if (isAuthoredStandaloneAnchor(node)) {
      const publication = priorDerived?.anchoredRuns?.[String(node.attrs?.blockId)]
      if (!isWordAnchoredDrawingPublication(publication)) throw new Error('Authored anchored drawing requires prior publication provenance')
      captureAnchoredDrawingPublication(source.xml, node, source.blocks[index], ctx, publication)
      return
    }
    // Historical sidecars may still expose a newly supported object as opaque.
    if (node.type === 'wordPreservedBlock' && node.attrs?.checksum === `sha256:${digest(raw(source.xml, source.blocks[index]))}`) return
    if (isObjectParagraphNode(node)) {
      // Object paragraphs compare exactly: their bindings are re-derived from
      // the captured bytes by the importer, so any drift refuses.
      if (!isObjectParagraphNode(projected) ||
        comparableObjectParagraph(node) !== comparableObjectParagraph(projected)) {
        throw new Error('Word baseline does not match source bytes')
      }
      return
    }
    if (isMixedImageBlock(node)) {
      // Mixed/anchored paragraphs compare authored content (bindings and run
      // ordinals are derived provenance, pinned by the compile adapters).
      if (node.type !== projected.type || !isMixedImageBlock(projected) ||
        (node.attrs?.wordImageRuns != null) !== (projected.attrs?.wordImageRuns != null) ||
        (node.attrs?.wordAnchorStandalone != null) !== (projected.attrs?.wordAnchorStandalone != null) ||
        comparableMixed(node) !== comparableMixed(projected)) throw new Error('Word baseline does not match source bytes')
      return
    }
    if (node.type !== projected.type || (node.type === 'paragraph' && plainModelText(node) !== plainModelText(projected)) ||
      (node.type === 'table' && JSON.stringify(comparableTable(node, node)) !== JSON.stringify(comparableTable(projected, node))) ||
      (node.type === 'image' && JSON.stringify(withoutIdentity(node)) !== JSON.stringify(withoutIdentity(projected))) ||
      (node.type === 'wordPreservedBlock' && node.attrs?.checksum !== projected.attrs?.checksum)) throw new Error('Word baseline does not match source bytes')
  })
  const retained = new Set(newBlocks.map(node => node.attrs?.blockId))
  oldBlocks.forEach((node, index) => {
    if (!isAuthoredStandaloneAnchor(node) || retained.has(node.attrs?.blockId)) return
    const publication = priorDerived?.anchoredRuns?.[String(node.attrs?.blockId)]
    if (!isWordAnchoredDrawingPublication(publication)) throw new Error('Authored anchored removal requires publication provenance')
    verifyAnchoredDrawingRemoval(source.xml, source.blocks[index], publication, ctx)
  })
  if (oldBlocks.some(node => node.type === 'wordPreservedBlock' && !retained.has(node.attrs?.blockId))) throw new Error('Word structure cannot delete preserved objects')
  const oldOpaque = oldBlocks.filter(node => node.type === 'wordPreservedBlock').map(node => node.attrs?.blockId)
  const newOpaque = newBlocks.filter(node => node.type === 'wordPreservedBlock').map(node => node.attrs?.blockId)
  if (JSON.stringify(oldOpaque) !== JSON.stringify(newOpaque)) throw new Error('Word preserved object order cannot change')
  if (JSON.stringify(before) === JSON.stringify(next)) return Buffer.from(bytes)
  // ── Annotation/field catalogs (comments, revisions, field caches) ──
  // Historical baselines may predate the catalog attributes; their effective
  // baseline is the catalog freshly imported from the verified source bytes,
  // carried forward unless the model supplies its own catalog.
  const baselineAnnotations = (before.attrs?.wordAnnotations ?? null) as WordAnnotations | null
  const previousAnnotations = baselineAnnotations ?? ((imported.attrs?.wordAnnotations ?? null) as WordAnnotations | null)
  const nextAnnotations = (baselineAnnotations === null
    ? (next.attrs?.wordAnnotations ?? previousAnnotations)
    : (next.attrs?.wordAnnotations ?? null)) as WordAnnotations | null
  const baselineFields = (before.attrs?.wordFields ?? null) as WordFields | null
  const previousFields = baselineFields ?? ((imported.attrs?.wordFields ?? null) as WordFields | null)
  const nextFields = (baselineFields === null
    ? (next.attrs?.wordFields ?? previousFields)
    : (next.attrs?.wordFields ?? null)) as WordFields | null
  const annotationsChanged = JSON.stringify(previousAnnotations) !== JSON.stringify(nextAnnotations)
  const fieldsChanged = JSON.stringify(previousFields) !== JSON.stringify(nextFields)
  if (annotationsChanged || fieldsChanged) {
    if (annotationsChanged && (!previousAnnotations || !nextAnnotations)) {
      throw new Error('Word annotation catalogs cannot be created or removed wholesale')
    }
    if (fieldsChanged && (!previousFields || !nextFields)) {
      throw new Error('Word field catalogs cannot be created or removed wholesale')
    }
    const result = applyWordCatalogEdits({
      parts: source.parts, blockIds: oldBlocks.map(node => String(node.attrs?.blockId || '')),
      ...(annotationsChanged ? { beforeAnnotations: previousAnnotations!, afterAnnotations: nextAnnotations! } : {}),
      ...(fieldsChanged ? { beforeFields: previousFields!, afterFields: nextFields! } : {})
    })
    // Authority boundary: only comment-definition-only edits leave the accepted
    // body model authoritative. Comment create/delete, revision resolution and
    // field-cache refreshes change body bytes behind the canonical model; they
    // refuse here until canonical reprojection/rebind authority is wired.
    if (!result.receipt.bodyModelPreserved) {
      throw new Error('Word catalog edit changes body bytes ' +
        `(${result.receipt.changedParts.join(', ')}); canonical reprojection authority is not wired, refusing publication`)
    }
    for (const partName of result.receipt.changedParts) {
      const target = source.parts.find(part => part.name === partName)
      if (!target) throw new Error('Word catalog edit returned an unknown package part')
      target.data = result.parts.find(part => part.name === partName)!.data
    }
  }
  // ── Note stories (footnotes/endnotes) ──
  // Legacy multi-paragraph bodies are footnoteContent parts; rich bodies
  // (tables, structure edits) are single wordNoteBody blocks. Both are
  // canonical note bodies, never physical body blocks.
  const isNoteBody = (node: ModelNode) => ['footnoteContent', 'wordNoteBody'].includes(node.type)
  const oldNoteBlocks = (before.content || []).filter(isNoteBody)
  const rawNewNoteBlocks = (next.content || []).filter(isNoteBody)
  // Historical baselines predate note support: the effective previous state is
  // the trusted fresh import, carried forward when the model has no note state.
  const baselineCarriesNotes = before.attrs?.wordNotes != null || oldNoteBlocks.length > 0
  const previousNotes = (baselineCarriesNotes ? before.attrs?.wordNotes ?? null :
    imported.attrs?.wordNotes ?? null) as WordNotes | null
  const previousNoteBlocks = baselineCarriesNotes ? oldNoteBlocks
    : (imported.content || []).filter(isNoteBody)
  const nextNotes = (baselineCarriesNotes ? next.attrs?.wordNotes ?? null :
    next.attrs?.wordNotes ?? previousNotes) as WordNotes | null
  const newNoteBlocks = baselineCarriesNotes || rawNewNoteBlocks.length ? rawNewNoteBlocks : previousNoteBlocks
  const notesChanged = JSON.stringify(previousNotes) !== JSON.stringify(nextNotes) ||
    JSON.stringify(previousNoteBlocks) !== JSON.stringify(newNoteBlocks)
  if (notesChanged && !nextNotes) throw new Error('Word note metadata cannot be removed')
  // Derived prior publication bindings (restart rebinding) are accepted only
  // when they correspond exactly to the authored baseline AND pin to the
  // verified source package bytes; anything else is a foreign derived blob.
  const priorNotes = priorDerived?.notes ?? null
  if (priorNotes) {
    const foreign = () => new Error('Derived Word note bindings do not match the authored baseline')
    for (const key of ['footnotes', 'endnotes'] as const) {
      const authored = previousNotes?.[key]
      const prior = priorNotes[key]
      if (!authored) {
        if (prior?.notes.length) throw foreign()
        continue
      }
      if (!prior) throw foreign()
      if (authored.partName !== undefined && prior.partName !== authored.partName) throw foreign()
      // Story checksums legitimately advance with each compiled note edit
      // (the authored model keeps its pre-publication checksum); the prior
      // checksum is instead enforced against the package bytes by compileNotes
      // and the final output verification below.
      const priorById = new Map(prior.notes.map(note => [note.id, note]))
      if (prior.notes.length !== authored.notes.length || authored.notes.some(note => !priorById.has(note.id))) throw foreign()
      for (const note of authored.notes) {
        const found = priorById.get(note.id)!
        if (note.noteId !== undefined && found.noteId !== note.noteId) throw foreign()
        if ((note.readOnly ?? false) !== (found.readOnly ?? false)) throw foreign()
      }
    }
    // Pin allocated noteIds to source bytes: each bound prior note must
    // resolve to a source note whose body equals the authored previous body.
    const importedNotes = (imported.attrs?.wordNotes ?? null) as WordNotes | null
    const importedByNoteId = new Map<number, { id: string; readOnly?: boolean }>()
    for (const key of ['footnotes', 'endnotes'] as const) {
      for (const note of importedNotes?.[key]?.notes ?? []) {
        if (note.noteId !== undefined) importedByNoteId.set(note.noteId, note)
      }
    }
    // Rich note bodies carry per-block identities that are re-minted on every
    // import; compare bodies with identities stripped. Multi-paragraph bodies
    // are consecutive blocks sharing one note id, so aggregate per id.
    // Volatile object capture views compare through their edit-invariant
    // pins: the persisted model may predate the last publication's re-derive.
    const bodyJson = (node: ModelNode) =>
      JSON.stringify((node.content ?? []).map(child => withoutVolatileObjectCapture(withoutIdentity(child))))
    const bodiesById = (list: ModelNode[]) => {
      const map = new Map<string, string>()
      for (const block of list) {
        const id = String(block.attrs?.id || '')
        map.set(id, (map.get(id) ?? '') + '|' + bodyJson(block))
      }
      return map
    }
    const importedBodies = bodiesById((imported.content || []).filter(isNoteBody))
    const authoredBodies = bodiesById(previousNoteBlocks)
    for (const key of ['footnotes', 'endnotes'] as const) {
      for (const note of priorNotes[key]?.notes ?? []) {
        if (note.noteId === undefined) continue
        const sourceNote = importedByNoteId.get(note.noteId)
        if (!sourceNote || (sourceNote.readOnly ?? false) !== (note.readOnly ?? false)) throw foreign()
        if (!authoredBodies.has(note.id) || importedBodies.get(sourceNote.id) !== authoredBodies.get(note.id)) throw foreign()
      }
    }
  }
  const effectiveNextNotes = priorNotes && nextNotes ? rebindNoteMetadata(nextNotes, priorNotes) : nextNotes
  // Trusted renderer-id → OOXML note mapping; reference kinds/ids never come
  // from renderer-supplied nodes.
  const notesMap = new Map<string, { kind: WordNoteKind; noteId: number }>()
  let derivedNotes = effectiveNextNotes
  /** Resolve the note part XML a source paragraph belongs to (verified by text). */
  const notePartXml = (block: XmlNode, previous: ModelNode | undefined): string => {
    const candidates = new Set<string>()
    for (const catalog of [previousNotes, nextNotes]) {
      for (const key of ['footnotes', 'endnotes'] as const) {
        const partName = catalog?.[key]?.partName
        if (partName) candidates.add(partName)
      }
    }
    const matches: string[] = []
    for (const partName of Array.from(candidates)) {
      const part = source.parts.find(item => item.name === partName)
      if (!part) continue
      const partXml = part.data.toString('utf8')
      if (block.startIndex! < 0 || block.endIndex! >= partXml.length) continue
      const fragment = raw(partXml, block)
      if (!/^<[^\s/>]+[>\s/]/.test(fragment)) continue
      if (previous) {
        // Object paragraphs may carry unmodeled source text (a field's cached
        // result, text inside a tracked change), so they are identified by
        // their modeled text: the `w:t` content outside those captured slots.
        const fragmentText = isObjectParagraphNode(previous)
          ? objectParagraphModeledText(fragment, source.wordNamespace)
          : find(parseXml(`<w:document xmlns:w="${source.wordNamespace}">${fragment}</w:document>`), 'w:t')
            .map(text).join('')
        // Object paragraphs carry no modeled `w:t` text for their objects.
        const expected = isObjectParagraphNode(previous) ? objectModelText(previous) : plainModelText(previous)
        if (fragmentText !== expected) continue
      }
      matches.push(partXml)
    }
    if (matches.length !== 1) throw new Error('Word note body source is missing or ambiguous')
    return matches[0]
  }
  const objectParagraphAdapters: ObjectParagraphAdapters = { paragraphAttributes }
  const objectSideParts: ObjectSidePartUpdate[] = []
  const refreshedObjectNodes = new Map<ModelNode, ModelNode>()
  const refreshedObjectContent = new Map<ModelNode[], ModelNode[]>()
  const refreshedObjectKeys = new Map<string, ModelNode[]>()
  const contentKeys = new Map<ModelNode[], string>()
  for (const [key, paragraph] of Array.from(collectObjectParagraphs(next))) {
    if (paragraph.content) contentKeys.set(paragraph.content, key)
  }
  const objectDocPrIds = new Set<number>()
  const compileObjectParagraphInExport = (xml: string, node: ModelNode, previous: ModelNode | undefined,
    block: XmlNode | undefined): string => {
    if (!block || name(block) !== 'w:p') throw new Error('Word object paragraphs require their captured source block')
    if (!previous) throw new Error('New Word object paragraphs cannot be authored into a captured package')
    const compiled = compileObjectParagraphParts(xml, node, previous, block, ctx,
      { pending: objectSideParts, usedDocPrIds: objectDocPrIds })
    objectSideParts.push(...compiled.sideParts)
    if (compiled.bindings.length || compiled.content) {
      let refreshed = { ...applyCompiledObjectBindings(node, compiled.bindings),
        ...(compiled.content ? { content: compiled.content } : {}) }
      let publishedContent: ModelNode[] | undefined
      if (compiled.content) {
        refreshed = (canonicalModelJSON({ type: 'doc', content: [refreshed] }) as unknown as ModelNode).content![0]
        publishedContent = refreshed.content || []
        if (!isObjectParagraphNode(refreshed)) {
          const plain = { ...refreshed }
          if (plain.content) plain.content = plain.content.map(child => ({ ...child,
            ...(child.marks ? { marks: child.marks.filter(mark => (mark as RunMark).type !== 'wordRun') } : {}) }))
          refreshed = (canonicalModelJSON({ type: 'doc', content: [plain] }) as unknown as ModelNode).content![0]
        }
      }
      refreshedObjectNodes.set(node, refreshed)
      if (compiled.content) {
        if (node.content) refreshedObjectContent.set(node.content, refreshed.content || [])
        let key = node.content ? contentKeys.get(node.content) : undefined
        if (!key) key = objectKey(node) ?? undefined
        if (!key || !authoredParagraphs.has(key)) {
          const siblings = block.parent ? children(block.parent).filter(child => name(child) === 'w:p') : []
          key = `note:${node.attrs?.blockId}:${siblings.indexOf(block)}`
        }
        if (!key || !compiled.ownerPart) throw new Error('Word object publication paragraph identity is missing')
        if (!authoredParagraphs.has(key)) throw new Error('Word object publication paragraph identity is foreign')
        refreshedObjectKeys.set(key, refreshed.content || [])
        objectPublications[key] = { sourcePart: compiled.ownerPart, checksum: `sha256:${digest(compiled.xml)}`,
          authored: structuredClone(authoredParagraphs.get(key)?.content || []), published: structuredClone(publishedContent || []) }
      }
      const beforeChildren = node.content || []
      const afterChildren = refreshed.content || []
      beforeChildren.forEach((child, index) => {
        if (child.type === 'wordObject' && afterChildren[index] && afterChildren[index] !== child) {
          refreshedObjectNodes.set(child, afterChildren[index])
        }
      })
    }
    return compiled.xml
  }
  const withRefreshedObjects = (value: ModelNode): ModelNode => {
    const direct = refreshedObjectNodes.get(value)
    if (direct && value.type === 'wordObject') return direct
    if (direct) return direct
    const content = refreshedObjectKeys.get(objectKey(value) || '') ??
      (value.content && (refreshedObjectContent.get(value.content) ?? value.content.map(withRefreshedObjects)))
    if (!content) return value
    const attrs = { ...value.attrs }
    delete attrs.wordObjectStructural
    return { ...value, attrs, content }
  }
  const objectInline = (block: XmlNode): ModelNode[] | null => {
    const node = importObjectParagraph(block, { sourceBlock: null, allowSlotPayloads: true }, ctx, objectParagraphAdapters)
    return node ? node.content || [] : null
  }
  const noteAdapters: NoteAdapters = {
    // Object paragraphs stay editable note/table bodies; the compiler
    // re-derives their provenance from the captured bytes.
    editableParagraph: block => editable(withoutNoteMark(block)) || !!objectInline(withoutNoteMark(block)),
    importInline: block => objectInline(block) ?? inlineModel(withoutNoteMark(block)),
    paragraphAttributes,
    renderParagraph: (node, previous, block) => {
      // Source-bound object paragraphs compile against the note part XML.
      if (node.attrs?.wordObjectStructural === true || isObjectParagraphNode(node) || isObjectParagraphNode(previous)) {
        return compileObjectParagraphInExport(notePartXml(block!, previous), node, previous, block)
      }
      if (!block) return paragraphXml(node, previous, undefined, source, notesMap)
      const partXml = notePartXml(block, previous)
      const rendered = paragraphXml(node, previous, block, { ...source, xml: partXml }, notesMap)
      // Retain the source's leading note-mark run; it is preserved package
      // content and never part of the editable body model.
      const runs = children(block).filter(child => name(child) === 'w:r')
      if (runs.length && noteMarkRun(runs[0])) {
        return rendered.replace(/^<w:p(\s[^>]*)?>/, open => open + raw(partXml, runs[0]))
      }
      return rendered
    }
  }
  const tableAdapters: ComplexTableAdapters = {
    editableParagraph: block => editable(block),
    importInline: block => inlineModel(block),
    paragraphAttributes,
    renderParagraph: (node, previous, block) => node.attrs?.wordObjectStructural === true || isObjectParagraphNode(node) || isObjectParagraphNode(previous)
      ? compileObjectParagraphInExport(source.xml, node, previous, block)
      : paragraphXml(node, previous, block, source, notesMap)
  }
  // Complex tables inside rich note bodies compile against the note part XML
  // (the compiler passes it as ctx.xml); paragraph renders reuse the trusted
  // note-aware paragraph compiler.
  const richNoteTables: RichNoteTableAdapters = {
    structuralTables: true,
    importTable: (block, index) => importComplexTable(block, index, noteAdapters, { extendedProperties: true }),
    compileTable: (node, previous, block, tableCtx) => compileComplexTable(node, previous, block, tableCtx, {
      editableParagraph: item => editable(withoutNoteMark(item)) || !!objectInline(item),
      importInline: item => objectInline(item) ?? inlineModel(withoutNoteMark(item)),
      paragraphAttributes,
      renderParagraph: (child, prior, item) => child.attrs?.wordObjectStructural === true || isObjectParagraphNode(child) || isObjectParagraphNode(prior)
        ? compileObjectParagraphInExport(tableCtx.xml, child, prior, item)
        : paragraphXml(child, prior, item, { ...source, xml: tableCtx.xml }, notesMap)
    }, { extendedProperties: true, structuralNestedTables: true })
  }
  if (notesChanged) {
    const kindById = new Map<string, WordNoteKind>()
    for (const kind of ['footnote', 'endnote'] as const) {
      for (const note of nextNotes![kind === 'footnote' ? 'footnotes' : 'endnotes']?.notes || []) kindById.set(note.id, kind)
    }
    const referenced: Record<WordNoteKind, Set<string>> = { footnote: new Set(), endnote: new Set() }
    const collectReferences = (node: ModelNode) => {
      if (node.type === 'footnoteReference') {
        const kind = kindById.get(String(node.attrs?.id || ''))
        if (!kind) throw new Error('Unbound Word note reference')
        referenced[kind].add(String(node.attrs?.id))
      }
      node.content?.forEach(collectReferences)
    }
    newBlocks.forEach(collectReferences)
    newNoteBlocks.forEach(collectReferences)
    // Change detection above uses authored previous/next exact provenance; the
    // compiler receives the derived prior publication metadata so allocated
    // identities persist across restarts (its source checksums stay enforced).
    derivedNotes = compileRichNotes(priorNotes ?? previousNotes, effectiveNextNotes, previousNoteBlocks, newNoteBlocks,
      referenced, ctx, noteAdapters, richNoteTables).metadata
  }
  for (const kind of ['footnote', 'endnote'] as const) {
    for (const note of derivedNotes?.[kind === 'footnote' ? 'footnotes' : 'endnotes']?.notes || []) {
      if (note.noteId !== undefined) notesMap.set(note.id, { kind, noteId: note.noteId })
    }
  }
  /** Durable image bindings derived during publication (caller models stay untouched). */
  const imageBindings = new Map<string, unknown>()
  /** Durable advanced-image restart bindings derived during publication. */
  const mixedDerived = new Map<string, WordMixedParagraphPublication>()
  const anchoredDerived = new Map<string, WordAnchoredPublication | WordAnchoredDrawingPublication>()
  let anchorReservationXml = source.xml
  // Keep the existing minimal XML text-range path when it can faithfully apply.
  const legacy = oldBlocks.length === newBlocks.length && oldBlocks.every((node, index) =>
    ['paragraph', 'wordPreservedBlock'].includes(node.type) && node.attrs?.wordBlock === index && node.attrs?.blockId === newBlocks[index].attrs?.blockId &&
    node.attrs?.wordImageRuns == null && node.attrs?.wordAnchorStandalone == null &&
    newBlocks[index].attrs?.wordImageRuns == null && newBlocks[index].attrs?.wordAnchorStandalone == null &&
    !(node.content || []).some(child => ['hardBreak', 'inlinePageBreak', 'wordTab', 'footnoteReference', 'inlineImage', 'anchoredImage', 'wordObject'].includes(child.type)) &&
    !(newBlocks[index].content || []).some(child => ['hardBreak', 'inlinePageBreak', 'wordTab', 'footnoteReference', 'inlineImage', 'anchoredImage', 'wordObject'].includes(child.type)) &&
    JSON.stringify({ ...node, content: [] }) === JSON.stringify({ ...newBlocks[index], content: [] }) &&
    JSON.stringify(markSegments(node).map(range => range.style)) === JSON.stringify(markSegments(newBlocks[index]).map(range => range.style)) &&
    JSON.stringify(markSegments(node).map(range => range.types)) === JSON.stringify(markSegments(newBlocks[index]).map(range => range.types)))
  const layoutChanged = JSON.stringify(before.attrs?.wordPageLayout ?? null) !== JSON.stringify(next.attrs?.wordPageLayout ?? null)
  if (layoutChanged && (next.attrs?.wordPageLayout == null || find(source.body, 'w:pPr').some(node => find(node, 'w:sectPr').length))) throw new Error('Multi-section Word page layout requires a section adapter')
  const storiesChanged = JSON.stringify(before.attrs?.wordStories ?? null) !== JSON.stringify(next.attrs?.wordStories ?? null)
  const sectionsChanged = JSON.stringify(before.attrs?.wordSections ?? null) !== JSON.stringify(next.attrs?.wordSections ?? null)
  if (storiesChanged) {
    const beforeStories = before.attrs?.wordStories as WordStories | null | undefined
    const nextStories = next.attrs?.wordStories as WordStories | null | undefined
    if ((beforeStories?.evenAndOddHeaders ?? null) !== (nextStories?.evenAndOddHeaders ?? null) &&
      JSON.stringify({ ...beforeStories, evenAndOddHeaders: undefined }) ===
      JSON.stringify({ ...nextStories, evenAndOddHeaders: undefined })) {
      throw new Error('Word even/odd story activation is derived from package settings and cannot be edited directly')
    }
  }
  if (legacy && !layoutChanged && !storiesChanged && !sectionsChanged && !notesChanged && !annotationsChanged && !fieldsChanged &&
    source.prefix === 'w' &&
    !find(source.body, 'w:pPr').some(node => find(node, 'w:sectPr').length)) return exportLegacyWordFidelity(bytes, baseline, model)
  if (source.parts.some(part => part.name.startsWith('_xmlsignatures/'))) throw new Error('Signed Word packages cannot be edited without invalidating signatures')
  const newStories = writeStories((before.attrs?.wordStories ?? null) as WordStories | null, (next.attrs?.wordStories ?? null) as WordStories | null, source)
  const outputBlocks = newBlocks.map(node => {
    const id = String(node.attrs?.blockId || '')
    const index = binding.blocks.get(id)
    const previous = index === undefined ? undefined : oldBlocks[index]
    const block = index === undefined ? undefined : source.blocks[index]
    if (previous && node.attrs?.wordBlock !== previous.attrs?.wordBlock) throw new Error('Word source reference changed')
    if (node.type === 'wordPreservedBlock') {
      if (!previous || JSON.stringify(withoutIdentity(previous)) !== JSON.stringify(withoutIdentity(node))) throw new Error('Preserved Word block properties changed')
      return raw(source.xml, block!)
    }
    if (previous?.type === 'wordPreservedBlock') throw new Error('Preserved Word objects cannot be changed')
    // ── Source-bound object paragraphs (equations/charts/SmartArt/embedded) ──
    // Objects are never authored into a captured package: the paragraph must
    // bind to its captured source block, and the compiler re-derives every
    // binding from those bytes before applying a bounded equation text edit.
    if (node.attrs?.wordObjectStructural === true || isObjectParagraphNode(node)) {
      if (!previous || previous.type !== 'paragraph' || !block || name(block) !== 'w:p') {
        throw new Error('Word object paragraphs require their captured source block')
      }
      return compileObjectParagraphInExport(source.xml, node, previous, block)
    }
    if (previous && isObjectParagraphNode(previous)) throw new Error('Word object paragraphs cannot be replaced')
    if (isAuthoredStandaloneAnchor(node)) {
      const publication = priorDerived?.anchoredRuns?.[id]
      if (previous && block) {
        if (!isWordAnchoredDrawingPublication(publication)) throw new Error('Authored anchored drawing requires prior publication provenance')
        const edited = compileInsertedAnchoredDrawingEdit(source.xml, node, previous, block, ctx, publication)
        anchoredDerived.set(id, edited.derived)
        const delta = edited.xml.length - source.xml.length
        return edited.xml.slice(block.startIndex!, block.endIndex! + 1 + delta)
      }
      if (previous || block || node.attrs?.wordBlock != null || publication) throw new Error('Foreign authored anchored drawing binding')
      const inserted = renderNewAnchoredDrawingParagraph(node, ctx, anchorReservationXml)
      anchorReservationXml += inserted.paragraph
      anchoredDerived.set(id, inserted.derived)
      return inserted.paragraph
    }
    // ── Advanced source-bound image paragraphs (mixed runs / standalone anchored) ──
    if (isMixedImageBlock(node)) {
      if (!previous || previous.type !== 'paragraph' || !block || name(block) !== 'w:p') {
        throw new Error('Word image paragraph source binding mismatch')
      }
      if (node.attrs?.wordAnchorStandalone != null) {
        let prior = previous
        const derivedAnchor = priorDerived?.anchoredRuns?.[id]
        if (derivedAnchor) {
          // Restart rebinding: fresh post-publication bindings substitute the
          // baseline's stale ones (compile re-verifies them against bytes).
          prior = { ...previous, attrs: { ...previous.attrs, wordAnchorStandalone: derivedAnchor.standalone },
            content: (previous.content || []).map((child, childIndex) => childIndex === 0
              ? { ...child, attrs: { ...child.attrs, wordAnchorRun: derivedAnchor.run } } : child) }
        }
        if (JSON.stringify(node) === JSON.stringify(prior)) {
          const child = node.content?.[0]
          if (child?.type !== 'anchoredImage') throw new Error('Word anchored paragraphs contain exactly one anchoredImage node')
          anchoredDerived.set(id, derivedAnchor ?? { version: 1, blockId: id,
            standalone: structuredClone(node.attrs.wordAnchorStandalone) as WordAnchoredPublication['standalone'],
            run: structuredClone(child.attrs?.wordAnchorRun) as WordAnchoredPublication['run'] })
          return raw(source.xml, block)
        }
        const edited = compileAnchoredImageEdit(source.xml, node, prior, block, ctx)
        anchoredDerived.set(id, { version: 1, blockId: id, standalone: edited.binding, run: edited.runBinding })
        const anchorDelta = edited.xml.length - source.xml.length
        return edited.xml.slice(block.startIndex!, block.endIndex! + 1 + anchorDelta)
      }
      const priorMixed = priorDerived?.mixedParagraphs?.[id]
      if (JSON.stringify(node) === JSON.stringify(previous)) {
        if (priorMixed) {
          if (priorMixed.sourceHash !== `sha256:${digest(raw(source.xml, block))}`) {
            throw new Error('Derived Word image paragraph does not match source bytes')
          }
          mixedDerived.set(id, priorMixed)
        } else {
          mixedDerived.set(id, captureMixedPublication(source.xml, node, block, source.wordNamespace, priorMixed))
        }
        return raw(source.xml, block)
      }
      const edited = compileMixedImageParagraphEdits(source.xml, node, previous, block, ctx,
        { structuralDrawings: true, ...(priorMixed ? { derived: priorMixed } : {}) })
      mixedDerived.set(id, edited.derived)
      const mixedDelta = edited.xml.length - source.xml.length
      return edited.xml.slice(block.startIndex!, block.endIndex! + 1 + mixedDelta)
    }
    let template = block
    if (!previous && node.attrs?.wordBlock != null) {
      // Enter/paste may retain a paragraph's formatting hint after its ID changes.
      // This is confined to the already captured package, never filesystem authority.
      const origin = oldBlocks.findIndex(item => item.attrs?.wordBlock === node.attrs?.wordBlock && item.type === 'paragraph')
      if (origin < 0 || unprovenBodyTabBars(source.blocks[origin], tabResolver) ||
        !editable(source.blocks[origin], false, null, true, provenBodyTabStops(source.blocks[origin], tabResolver))) throw new Error('Unbound Word source reference')
      template = source.blocks[origin]
    }
    if (previous && JSON.stringify(node) === JSON.stringify(previous)) return raw(source.xml, block!)
    if (node.type === 'image') {
      if (!previous) {
        // New source images are additive: fresh media part, relationship and
        // content-type entries; existing package entries are never replaced.
        if (node.attrs?.wordBlock != null || node.attrs?.wordImage != null) throw new Error('Unbound Word image source reference')
        const created = renderNewImageParagraph(node, ctx)
        imageBindings.set(String(node.attrs?.blockId || ''), created.binding)
        return created.paragraph
      }
      if (previous.type !== 'image' || !block || name(block) !== 'w:p') throw new Error('Word image source binding mismatch')
      const edited = compileImageEdit(source.xml, node, previous, block, ctx)
      imageBindings.set(String(node.attrs?.blockId || ''), edited.binding)
      // All adapter replacements are confined to the block's byte range.
      const delta = edited.xml.length - source.xml.length
      return edited.xml.slice(block.startIndex!, block.endIndex! + 1 + delta)
    }
    if (node.type === 'table') {
      if (previous?.type !== 'table' || !block) throw new Error('New Word tables require a structural adapter')
      const layout = node.attrs?.wordTableLayout
      const beforeLayout = previous.attrs?.wordTableLayout
      if (layout != null || beforeLayout != null) {
        if (layout == null || beforeLayout == null) throw new Error('Word table layout binding changed')
        return compileComplexTable(node, previous, block, { xml: source.xml, wordNamespace: source.wordNamespace }, tableAdapters, { extendedProperties: true, structuralNestedTables: true })
      }
      return tableXml(node, previous, block, source, tableAdapters.renderParagraph)
    }
    const templateModel = !previous && template ? { type: 'paragraph', attrs: paragraphAttributes(template), content: [] } : undefined
    return paragraphXml(node, previous?.type === 'paragraph' ? previous : templateModel, template && !unprovenBodyTabBars(template, tabResolver) &&
      editable(template, !!before.attrs?.wordSections, null, true, provenBodyTabStops(template, tabResolver)) ? template : undefined, source, notesMap)
  })
  const bodyOpening = raw(source.xml, source.body).match(/^<[^>]+>/)![0].replace(/\/>$/, '>')
  const originalSections = children(source.body).filter(node => name(node) === 'w:sectPr')
  let sections = layoutChanged ? renderPageLayout(next.attrs!.wordPageLayout as WordPageLayout, originalSections[0], source.xml, source.wordNamespace)
    : originalSections.map(node => raw(source.xml, node)).join('')
  if (newStories) {
    sections = sections || `<w:sectPr xmlns:w="${source.wordNamespace}"/>`
    // Generated w: references are bound locally, including alternate-prefix packages.
    const inherited: Record<string, string> = {}
    let ancestor: XmlNode | null = originalSections[0] || source.body
    while (ancestor) {
      if ('attribs' in ancestor) Object.entries(ancestor.attribs).forEach(([key, value]) => {
        if ((key === 'xmlns' || key.startsWith('xmlns:')) && inherited[key] === undefined) inherited[key] = value
      })
      ancestor = ancestor.parent as XmlNode | null
    }
    if (inherited['xmlns:w'] && inherited['xmlns:w'] !== source.wordNamespace) throw new Error('Conflicting Word namespace alias')
    inherited['xmlns:w'] = source.wordNamespace
    const root = parseXml(sections).children.find(node => 'attribs' in node)!
    const opening = raw(sections, root).match(/^<[^>]+>/)![0]
    const namespaces = Object.entries(inherited).filter(([key]) => !('attribs' in root) || root.attribs[key] === undefined)
      .map(([key, value]) => ` ${key}="${escapeXml(value)}"`).join('')
    sections = sections.replace(opening, opening.replace(/\/?>$/, end => namespaces + end))
    for (const reference of newStories.references) sections = insertSectionChildren(sections, reference)
    if (newStories.first) sections = enableWordFlag(sections, 'w:titlePg', insertSectionChildren)
  }
  if (sectionsChanged) {
    const old = before.attrs?.wordSections, updated = next.attrs?.wordSections
    if (!isWordSections(old) || !isWordSections(updated) || old.sections.length !== updated.sections.length) {
      throw new Error('Word section structure requires a stable captured section catalog')
    }
    if (layoutChanged || newStories || JSON.stringify(oldBlocks.map(node => node.attrs?.blockId)) !== JSON.stringify(newBlocks.map(node => node.attrs?.blockId))) {
      throw new Error('Section edits must be separate from geometry aliases, new stories or body structure edits')
    }
    const captured = importSections(source)
    if (!captured.sections || captured.sections.sections.length !== old.sections.length) throw new Error('Word section baseline does not match source')
    const resolveStory = (slot: { kind: 'header' | 'footer'; variant: 'default' | 'first' | 'even'; target: string }): string => {
      const story = ((next.attrs?.wordStories as WordStories | null)?.stories || []).find(story => story.partName === slot.target ||
        (!story.partName && slot.target === `model:${story.kind}:${story.variant}`))
      if (!story?.relationshipId) throw new Error('Section story target requires a captured relationship')
      return story.relationshipId
    }
    updated.sections.forEach((section, index) => {
      if (section.anchor !== old.sections[index].anchor) throw new Error('Word section source anchor changed')
      if (!sameSectionSemantics(old.sections[index], captured.sections!.sections[index])) throw new Error('Word section baseline does not match source semantics')
      if (sameSectionSemantics(section, old.sections[index])) return
      const original = captured.nodes[index]
      const replacement = renderSectionPr(section, original, source.xml, source.wordNamespace, resolveStory)
      if (section.anchor === -1) { sections = replacement; return }
      const carrier = oldBlocks.find(node => node.attrs?.wordBlock === section.anchor)
      const outputIndex = oldBlocks.indexOf(carrier!)
      if (!carrier || carrier.type !== 'paragraph' || outputIndex < 0) throw new Error('Historical opaque section carriers require reopening before section edits')
      const fragment = outputBlocks[outputIndex], originalXml = raw(source.xml, original)
      const start = fragment.indexOf(originalXml)
      if (start < 0 || fragment.indexOf(originalXml, start + originalXml.length) >= 0) throw new Error('Word section carrier is missing or ambiguous')
      outputBlocks[outputIndex] = fragment.slice(0, start) + replacement + fragment.slice(start + originalXml.length)
    })
  }
  const close = 'name' in source.body ? source.body.name : 'w:body'
  const xml = source.xml.slice(0, source.body.startIndex!) + bodyOpening + outputBlocks.join('') + sections + `</${close}>` +
    source.xml.slice(source.body.endIndex! + 1)
  source.part.data = Buffer.from(xml, 'utf8')
  applyObjectSidePartUpdates(source.parts, objectSideParts)
  const output = new OoxmlPackage(writeZipParts(source.parts)).original()
  const projected = importWordFidelity(output) as unknown as ModelNode
  const projectedSource = partsFor(output)
  if (layoutChanged && Object.entries(next.attrs!.wordPageLayout as Record<string, unknown>).some(([key, value]) =>
    (projected.attrs?.wordPageLayout as Record<string, unknown> | undefined)?.[key] !== value)) throw new Error('Word output page layout does not match the canonical model')
  newBlocks.forEach((node, index) => {
    const result = objectTableProjection(node, projected.content![index], projectedSource.blocks[index], packageContext(projectedSource))
    if (isAuthoredStandaloneAnchor(node)) {
      const publication = anchoredDerived.get(String(node.attrs?.blockId))
      if (!isWordAnchoredDrawingPublication(publication)) throw new Error('Authored anchored output lost its publication provenance')
      captureAnchoredDrawingPublication(projectedSource.xml, node, projectedSource.blocks[index],
        packageContext(projectedSource), publication)
      return
    }
    if (node.type === 'wordPreservedBlock' && node.attrs?.checksum === `sha256:${digest(raw(projectedSource.xml, projectedSource.blocks[index]))}`) return
    const previousIndex = binding.blocks.get(String(node.attrs?.blockId || ''))
    const previous = previousIndex === undefined ? undefined : oldBlocks[previousIndex]
    if (node.attrs?.wordObjectStructural === true || isObjectParagraphNode(node)) {
      // Object paragraphs must round-trip exactly: provenance bindings are
      // re-derived from the published bytes, so a drifted object refuses.
      const verifiedNode = withRefreshedObjects(node)
      if (!result || comparableObjectParagraph(verifiedNode) !== comparableObjectParagraph(result)) {
        throw new Error('Word output object paragraph does not match the canonical model')
      }
      return
    }
    if (node.type === 'image') {
      // Derived bindings (fresh checksums/ids) substitute the caller's model
      // for verification; the caller's snapshot itself is never mutated.
      const binding = imageBindings.get(String(node.attrs?.blockId || ''))
      const expected: ModelNode = { ...node, attrs: { ...node.attrs, wordBlock: index, ...(binding ? { wordImage: binding } : {}) } }
      if (result?.type !== 'image' || result.attrs?.wordBlock !== index ||
        JSON.stringify(withoutIdentity(result)) !== JSON.stringify(withoutIdentity(expected))) {
        throw new Error('Word output image does not match the canonical model')
      }
      return
    }
    if (isMixedImageBlock(node)) {
      // Authored content must round-trip exactly (bindings/ordinals are
      // derived provenance, verified by the compile adapters).
      if (result?.type !== 'paragraph' || !isMixedImageBlock(result) ||
        (node.attrs?.wordImageRuns != null) !== (result.attrs?.wordImageRuns != null) ||
        (node.attrs?.wordAnchorStandalone != null) !== (result.attrs?.wordAnchorStandalone != null) ||
        comparableMixed(node) !== comparableMixed(result)) {
        throw new Error('Word output image paragraph does not match the canonical model')
      }
      return
    }
    if (node.type === 'paragraph') verifyParagraphProperties(node, result, previous)
    const unmodeledStyle = !!previous && !(previous.content || []).some(child =>
      child.marks?.some(mark => (mark as RunMark).type === 'textStyle')) &&
      !(node.content || []).some(child => child.marks?.some(mark => (mark as RunMark).type === 'textStyle'))
    if (node.type !== result?.type || (node.type === 'table' && JSON.stringify(comparableTable(withRefreshedObjects(node), previous && !hasMark(node, 'highlight') && !hasMark(node, 'wordLanguage') ? previous : undefined)) !==
      JSON.stringify(comparableTable(result, previous && !hasMark(node, 'highlight') && !hasMark(node, 'wordLanguage') ? previous : undefined))) ||
      (node.type === 'paragraph' && (plainModelText(node) !== plainModelText(result) ||
      JSON.stringify(comparisonSegments(node, unmodeledStyle, !!previous && !hasMark(previous, 'highlight') && !hasMark(node, 'highlight'),
        !!previous && !hasMark(previous, 'wordLanguage') && !hasMark(node, 'wordLanguage'))) !==
      JSON.stringify(comparisonSegments(result, unmodeledStyle, !!previous && !hasMark(previous, 'highlight') && !hasMark(node, 'highlight'),
        !!previous && !hasMark(previous, 'wordLanguage') && !hasMark(node, 'wordLanguage')))))) throw new Error('Word output formatting does not match the canonical editor model')
  })
  // Note bodies and catalogs are verified against the published package with
  // the model's own trusted block identities.
  if (nextNotes || previousNotes || newNoteBlocks.length) {
    const projectedNotes = (projected.attrs?.wordNotes ?? null) as WordNotes | null
    // A fresh import derives note identities from the package scheme
    // (fn-word-<kind>-<noteId>); caller-authored ids (new notes) differ.
    // Rekey projected notes by (kind, noteId) to the caller's trusted ids
    // before comparing, and verify note references by resolved noteId.
    const idFor = new Map<string, string>()
    const mismatched: string[] = []
    if (projectedNotes && derivedNotes) {
      for (const key of ['footnotes', 'endnotes'] as const) {
        const derivedById = new Map((derivedNotes[key]?.notes ?? [])
          .filter(note => note.noteId !== undefined).map(note => [`${key}:${note.noteId}`, note]))
        for (const note of projectedNotes[key]?.notes ?? []) {
          const derived = derivedById.get(`${key}:${note.noteId}`)
          if (!derived) { mismatched.push(`${key}:${note.noteId}`); continue }
          idFor.set(note.id, derived.id)
          if ((note.readOnly ?? false) !== (derived.readOnly ?? false)) mismatched.push(`${key}:${note.noteId}:readOnly`)
        }
        const projectedIds = new Set((projectedNotes[key]?.notes ?? []).map(note => note.noteId))
        for (const note of derivedNotes[key]?.notes ?? []) {
          if (note.noteId !== undefined && !projectedIds.has(note.noteId)) mismatched.push(`${key}:${note.noteId}:missing`)
        }
      }
    }
    const rekeyed = projectedNotes && structuredClone(projectedNotes)
    if (rekeyed) {
      for (const key of ['footnotes', 'endnotes'] as const) {
        for (const note of rekeyed[key]?.notes ?? []) note.id = idFor.get(note.id) ?? note.id
      }
    }
    if (mismatched.length || JSON.stringify(normalizedNotes(rekeyed)) !== JSON.stringify(normalizedNotes(derivedNotes))) {
      throw new Error('Word output notes do not match the canonical model')
    }
    // Note bodies compare with per-block identities stripped (re-minted on
    // every import) and nested note references rekeyed to caller ids.
    const slimContent = (nodes: ModelNode[] | undefined): unknown[] => (nodes ?? []).map(child => {
      const { blockId, ...attrs } = (child.attrs ?? {}) as Record<string, unknown>
      if (child.type === 'footnoteReference' && typeof attrs.id === 'string') {
        attrs.id = idFor.get(attrs.id) ?? attrs.id
      }
      return { type: child.type, ...(child.text !== undefined ? { text: child.text } : {}),
        ...(Object.keys(attrs).length ? { attrs } : {}),
        ...(child.marks?.length ? { marks: child.marks } : {}),
        ...(child.content ? { content: slimContent(child.content) } : {}) }
    })
    const slim = (list: ModelNode[]) => list
      .map(block => ({ type: block.type, id: idFor.get(String(block.attrs?.id ?? '')) ?? block.attrs?.id ?? null,
        content: slimContent(block.content) }))
      .sort((a, b) => String(a.id) < String(b.id) ? -1 : 1)
    const projectedNoteBlocks = (projected.content || []).filter(isNoteBody)
    // Object bindings compare through their edit-invariant pins: volatile
    // capture views are re-derived from the published bytes on re-import.
    if (JSON.stringify(slim(projectedNoteBlocks.map(withoutVolatileObjectCapture))) !==
      JSON.stringify(slim(newNoteBlocks.map(block => withoutVolatileObjectCapture(withRefreshedObjects(block)))))) {
      throw new Error('Word output note bodies do not match the canonical model')
    }
    // Reference runs must resolve to the same noteIds the model names.
    const referenceChildren = (node: ModelNode) => (node.content || []).filter(child => child.type === 'footnoteReference')
    const projectedReferences = (projected.content || [])
      .filter(node => node.type === 'paragraph' || node.type === 'heading')
      .map(node => referenceChildren(node).map(child => child.attrs?.number ?? null))
    const modelReferences = newBlocks
      .filter(node => node.type === 'paragraph' || node.type === 'heading')
      .map(node => referenceChildren(node).map(child => {
        const id = String(child.attrs?.id || '')
        const note = [...(derivedNotes?.footnotes?.notes ?? []), ...(derivedNotes?.endnotes?.notes ?? [])]
          .find(entry => entry.id === id)
        return note?.noteId ?? null
      }))
    if (JSON.stringify(projectedReferences) !== JSON.stringify(modelReferences)) {
      throw new Error('Word output note references do not match the canonical model')
    }
  }
  const newBlockIds = newBlocks.map(node => String(node.attrs?.blockId || ''))
  if (nextAnnotations || previousAnnotations) {
    const commentsPartName = resolveCommentsPartName(projectedSource.parts)
    const commentsXml = commentsPartName
      ? projectedSource.parts.find(part => part.name === commentsPartName)!.data.toString('utf8') : null
    const extendedPartName = resolveCommentsExtendedPartName(projectedSource.parts)
    const extendedXml = extendedPartName
      ? projectedSource.parts.find(part => part.name === extendedPartName)!.data.toString('utf8') : null
    const projectedAnnotations = importWordAnnotations(projectedSource.xml, commentsXml, newBlockIds, extendedXml)
    // Canonical rich-body claims are proven exactly whenever the model makes
    // one. A claim the model drops (the plain text rewrite re-renders the
    // definition from text alone) is recaptured by this very reimport, so the
    // comparison ignores bodies only where the model side makes no claim; the
    // catalog bridge has already refused a dropped claim with unchanged text.
    const dropUnclaimedBodies = (catalog: WordAnnotations, claims: WordAnnotations): WordAnnotations => ({
      ...catalog,
      comments: catalog.comments.map(comment => {
        const claim = claims.comments.find(entry => entry.id === comment.id)
        if (comment.body == null || claim?.body != null) return comment
        const copy = { ...comment }
        delete copy.body
        return copy
      })
    })
    const expectedAnnotations = nextAnnotations ?? emptyWordAnnotations()
    if (JSON.stringify(dropUnclaimedBodies(projectedAnnotations, expectedAnnotations)) !==
        JSON.stringify(dropUnclaimedBodies(expectedAnnotations, projectedAnnotations))) {
      throw new Error('Word output annotations do not match the canonical model')
    }
  }
  if (nextFields || previousFields) {
    const projectedFields = importWordFields(projectedSource.xml, newBlockIds)
    if (JSON.stringify(projectedFields) !== JSON.stringify(nextFields ?? emptyWordFields())) {
      throw new Error('Word output fields do not match the canonical model')
    }
  }
  // Derived publication state (allocated note bindings, verified image
  // bindings) is captured separately; the exact authored model is never
  // mutated. Only reached after the published package verifies in full.
  if (options?.captureDerived) {
    const derived: WordDerivedPublication = {}
    if (derivedNotes) derived.notes = structuredClone(derivedNotes)
    const images: Record<string, WordImageBinding> = {}
    for (const node of newBlocks) {
      if (node.type !== 'image') continue
      const id = String(node.attrs?.blockId || '')
      const binding = imageBindings.get(id) ?? node.attrs?.wordImage
      if (binding !== undefined) {
        if (!isWordImageBinding(binding)) throw new Error('Word output image binding is invalid')
        images[id] = structuredClone(binding as WordImageBinding)
      }
    }
    if (Object.keys(images).length) derived.images = images
    if (mixedDerived.size) derived.mixedParagraphs = Object.fromEntries(mixedDerived)
    if (anchoredDerived.size) derived.anchoredRuns = Object.fromEntries(anchoredDerived)
    if (Object.keys(objectPublications).length) derived.objectParagraphs = objectPublications
    // An empty result clears stale provenance when the last authored drawing
    // is removed; absence of a callback must not preserve its old bindings.
    options.captureDerived(derived)
  }
  return output
}

/** Source-bound text replacements preserve every unedited part and XML range. */
function exportLegacyWordFidelity(bytes: Buffer, baseline: Record<string, unknown>, model: Record<string, unknown>): Buffer {
  const before = canonicalModelJSON(baseline) as unknown as ModelNode
  const next = canonicalModelJSON(model) as unknown as ModelNode
  const oldBlocks = (before.content || []).filter(node => !['assetManifest', 'footnoteContent'].includes(node.type))
  const newBlocks = (next.content || []).filter(node => !['assetManifest', 'footnoteContent'].includes(node.type))
  if (JSON.stringify(before.attrs) !== JSON.stringify(next.attrs) || oldBlocks.length !== newBlocks.length) throw new Error('Word structure changes require a fidelity-aware editor')
  const source = partsFor(bytes)
  if (oldBlocks.some(node => node.attrs?.wordBlock != null)) {
    if (oldBlocks.length !== source.blocks.length) throw new Error('Word baseline does not match source block count')
    oldBlocks.forEach((node, index) => {
      const block = source.blocks[index]
      if (node.attrs?.wordBlock !== index) throw new Error('Word baseline source reference mismatch')
      if (node.type === 'wordPreservedBlock') {
        if (node.attrs.checksum !== `sha256:${digest(raw(source.xml, block))}`) throw new Error('Preserved Word checksum does not match source bytes')
      } else if (node.type !== 'paragraph' || !editable(block) || plainModelText(node) !== find(block, 'w:t').map(text).join('')) {
        throw new Error('Word baseline text does not match source bytes')
      }
    })
  }
  const replacements: Array<{ start: number; end: number; value: string }> = []
  newBlocks.forEach((node, index) => {
    const previous = oldBlocks[index]
    if (node.type !== previous.type || JSON.stringify(withoutIdentity({ ...node, content: [] })) !==
      JSON.stringify(withoutIdentity({ ...previous, content: [] }))) throw new Error('Word block properties or order changed')
    if (JSON.stringify(withoutIdentity(node)) === JSON.stringify(withoutIdentity(previous))) return
    const block = source.blocks[index]
    if (!block || previous.attrs?.wordBlock !== index || !editable(block) || node.type !== 'paragraph') throw new Error('Preserved Word objects cannot be changed')
    const oldText = plainModelText(previous)
    const newText = plainModelText(node)
    if (oldText === newText) {
      const ranges = markSegments(node)
      let offset = 0
      for (const run of children(block).filter(item => name(item) === 'w:r')) {
        const length = children(run).filter(item => name(item) === 'w:t').map(text).join('').length
        const start = offset; offset += length
        const applicable = ranges.filter(range => range.start < offset && range.end > start)
        if (!length) continue
        const choices = new Set(applicable.map(range => JSON.stringify(range.types)))
        if (choices.size !== 1) throw new Error('Partial Word run formatting requires run splitting')
        const types = applicable[0].types
        const original = directMarks(run).map(mark => mark.type)
        const changed = Object.entries(runMarks).filter(([type]) => types.includes(type) !== original.includes(type))
        if (!changed.length) continue
        const properties = children(run).find(item => name(item) === 'w:rPr')
        const retained = properties ? children(properties).filter(item => !changed.some(([, tag]) => tag === name(item)))
          .map(item => raw(source.xml, item)).join('') : ''
        const controls = changed.map(([type, tag]) =>
          `<${tag} w:val="${types.includes(type) ? (type === 'underline' ? 'single' : '1') : (type === 'underline' ? 'none' : '0')}"/>`).join('')
        const propertyOpening = properties
          ? raw(source.xml, properties).match(/^<w:rPr\b[^>]*>/)?.[0].replace(/\/>$/, '>') : '<w:rPr>'
        if (!propertyOpening) throw new Error('Word run properties range unavailable')
        const value = `${propertyOpening}${retained}${controls}</w:rPr>`
        if (properties) replacements.push({ start: properties.startIndex!, end: properties.endIndex! + 1, value })
        else {
          const opening = raw(source.xml, run).match(/^<w:r\b[^>]*>/)?.[0]
          if (!opening) throw new Error('Word run range unavailable')
          replacements.push({ start: run.startIndex! + opening.length, end: run.startIndex! + opening.length, value })
        }
      }
      return
    }
    if (/[\u0000-\u0008\u000B\u000C\u000E-\u001F\n\r\t\uFFFE\uFFFF]|[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/.test(newText)) throw new Error('Word run text contains unsupported controls')
    if (JSON.stringify(markSegments(previous).map(range => range.types)) !==
        JSON.stringify(markSegments(node).map(range => range.types))) throw new Error('Word text edit crosses incompatible run formatting or combines text and format edits')
    const runs = find(block, 'w:t')
    if (runs.map(text).join('') !== oldText || !runs.length) throw new Error('Word source text does not match the baseline')
    // Preserve formatting boundaries outside the edited range. Refuse edits
    // spanning runs with different properties rather than guessing formatting.
    let prefix = 0
    while (prefix < oldText.length && prefix < newText.length && oldText[prefix] === newText[prefix]) prefix++
    let suffix = 0
    while (suffix < oldText.length - prefix && suffix < newText.length - prefix &&
      oldText[oldText.length - 1 - suffix] === newText[newText.length - 1 - suffix]) suffix++
    const end = oldText.length - suffix
    let offset = 0
    const targets = runs.map(run => {
      const start = offset; offset += text(run).length
      return { run, start, end: offset }
    }).filter(range => prefix === end ? range.start <= prefix && range.end >= prefix : range.start < end && range.end > prefix)
    if (prefix === end && targets.length > 1) targets.splice(1)
    const properties = targets.map(range => {
      const parent = range.run.parent!
      return children(parent).filter(item => name(item) === 'w:rPr').map(item => raw(source.xml, item)).join('')
    })
    if (new Set(properties).size > 1) throw new Error('Word text edit crosses incompatible run formatting')
    const inserted = newText.slice(prefix, newText.length - suffix)
    targets.forEach((range, targetIndex) => {
      const value = text(range.run).slice(0, Math.max(0, prefix - range.start)) +
        (targetIndex === 0 ? inserted : '') + text(range.run).slice(Math.max(0, end - range.start))
      replacements.push({ start: range.run.startIndex!, end: range.run.endIndex! + 1,
        value: `<w:t xml:space="preserve">${escapeXml(value)}</w:t>` })
    })
  })
  if (!replacements.length) return Buffer.from(bytes)
  if (source.parts.some(part => part.name.startsWith('_xmlsignatures/'))) throw new Error('Signed Word packages cannot be edited without invalidating signatures')
  let xml = source.xml
  replacements.sort((a, b) => b.start - a.start).forEach(change => { xml = xml.slice(0, change.start) + change.value + xml.slice(change.end) })
  source.part.data = Buffer.from(xml, 'utf8')
  const output = writeZipParts(source.parts)
  const projected = importWordFidelity(output) as unknown as ModelNode
  newBlocks.forEach((node, index) => {
    const legacyUnmodeledStyle = !(oldBlocks[index].content || []).some(child =>
      child.marks?.some(mark => (mark as RunMark).type === 'textStyle'))
    const unmodeledHighlight = !hasMark(oldBlocks[index], 'highlight') && !hasMark(node, 'highlight')
    const unmodeledLanguage = !hasMark(oldBlocks[index], 'wordLanguage') && !hasMark(node, 'wordLanguage')
    if (node.type === 'paragraph' &&
      JSON.stringify(comparisonSegments(node, legacyUnmodeledStyle, unmodeledHighlight, unmodeledLanguage)) !==
      JSON.stringify(comparisonSegments(projected.content![index], legacyUnmodeledStyle, unmodeledHighlight, unmodeledLanguage))) {
      throw new Error('Word output formatting does not match the canonical editor model')
    }
  })
  return output
}
