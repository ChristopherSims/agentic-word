import { getSchema, Node, mergeAttributes } from '@tiptap/core'
import { StarterKit } from '../shared/editor-starter-kit'
import { Underline } from '@tiptap/extension-underline'
import { Link } from '@tiptap/extension-link'
import { CanonicalImage, CanonicalInlineImage, CanonicalAnchoredInlineImage, WordRunMark } from '../shared/ooxml-image'
import { PortableTable } from '../shared/portable-table'
import { TableRow } from '@tiptap/extension-table-row'
import { TableCell } from '@tiptap/extension-table-cell'
import { TableHeader } from '@tiptap/extension-table-header'
import { TextStyle } from '@tiptap/extension-text-style'
import { Color } from '@tiptap/extension-color'
import { FontFamily } from '@tiptap/extension-font-family'
import { WordHighlight, isWordHighlightToken } from '../shared/ooxml-run-highlight'
import { WordRunLanguageMark, isWordLanguageTag } from '../shared/ooxml-run-language'
import { TextAlign } from '@tiptap/extension-text-align'
import { DOMSerializer, type DOMOutputSpec, type Node as PmNode } from '@tiptap/pm/model'
import { FontSize, PageBreak, CommentMark } from '../renderer/extensions'
import { RevisionHistory } from '../renderer/extensions/revision-history'
import { BlockIdentities, isBlockIdentity } from '../shared/block-identities'
import { WordSourceReferences, WordPreservedBlock, WordNoteBody } from '../shared/word-fidelity'
import { isWordStyleId, isWordParagraphFormat, isWordPageLayout } from '../shared/word-formatting'
import { isWordRichStories, isWordStoryRichModel } from '../shared/word-story-rich'
import { isWordAuthoredPolygonWrap, isWordDrawingEffects } from '../shared/ooxml-anchored-drawings'
import { isWordSections } from '../shared/ooxml-sections'
import { isWordNumbering, isWordNumberingLabel } from '../shared/ooxml-numbering'
import { isWordStyleDisplay, isWordStyleSummary } from '../shared/ooxml-style-metadata'
import { isWordBodyTabDefaults } from '../shared/word-body-tab-defaults'
import { isWordBodyTabDecimalProfile } from '../shared/word-body-tab-decimal'
import { isWordStyleAssets } from '../shared/ooxml-style-assets'
import { WordFieldNode } from '../shared/story-field-node'
import { isWordStoryFields } from '../shared/ooxml-story-fields'
import {
  isWordTableLayout, isWordImageBinding, isWordNotes, isWordImageSize, isWordImageParagraph,
  isWordAnchoredImage, isWordImageRunBinding, isWordAnchoredRunImage, isWordNoteBodyRef,
  wordAnchorSafeWraps, MAX_ANCHOR_OFFSET_EMU,
  isWordRowProperties, isWordCellProperties, isWordAnchorGeometry, isWordAnchorEdit
} from '../shared/ooxml-complex-content'
import { isWordAnnotations, isWordFields } from '../shared/ooxml-annotations'
import {
  NamedStyles, SectionBreak, InlinePageBreak, WordTab, Citation, CitationSource, Bibliography, CompatibilityMetadata,
  AssetManifest, AssetEntry, AssetReferences,
  isNamedStyleId, isSectionBreakType, isSectionOrientation, isCitationKind, isCitationSourceId,
  isMetadataText, isSafeSourceUrl,
  isAssetId, isAssetKind, isAssetMediaType, isAssetByteSize, isAssetChecksum, isSafeAssetLocation
} from '../shared/canonical-schema'

const FootnoteReference = Node.create({
  name: 'footnoteReference', group: 'inline', inline: true, atom: true,
  addAttributes: () => ({ id: { default: null }, number: { default: 1 }, content: { default: '' } }),
  renderHTML: ({ HTMLAttributes }) => ['footnote-reference', mergeAttributes(HTMLAttributes)]
})
const FootnoteContent = Node.create({
  name: 'footnoteContent', group: 'block', content: 'inline*', defining: true,
  // notePart: ordinal of this part inside a multi-paragraph note body.
  addAttributes: () => ({ id: { default: null }, number: { default: 1 }, notePart: { default: null, rendered: false } }),
  renderHTML: ({ HTMLAttributes }) => ['div', mergeAttributes({ class: 'footnote-content', 'data-footnote-id': HTMLAttributes.id }, HTMLAttributes), 0]
})
const schema = getSchema([
  StarterKit.configure({ heading: { levels: [1, 2, 3] } }), Underline,
  Link.configure({ openOnClick: false }), CanonicalImage.configure({ allowBase64: true }),
  CanonicalInlineImage.configure({ allowBase64: true }), CanonicalAnchoredInlineImage.configure({ allowBase64: true }),
  WordRunMark, WordNoteBody, WordFieldNode,
  PortableTable, TableRow, TableCell, TableHeader, TextStyle, Color, FontFamily,
  FontSize, WordHighlight.configure({ multicolor: true }), WordRunLanguageMark, TextAlign.configure({ types: ['heading', 'paragraph'] }),
  FootnoteReference, FootnoteContent, PageBreak, CommentMark, RevisionHistory, BlockIdentities,
  NamedStyles, SectionBreak, InlinePageBreak, WordTab, Citation, CitationSource, Bibliography, CompatibilityMetadata,
  AssetManifest, AssetEntry, AssetReferences, WordSourceReferences, WordPreservedBlock
])
const serializer = DOMSerializer.fromSchema(schema)
const escape = (value: string): string => value.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;')
const voidTags = new Set(['img', 'br', 'hr', 'col'])

function render(spec: DOMOutputSpec, content: string): string {
  if (typeof spec === 'string') return escape(spec)
  if (!Array.isArray(spec) || typeof spec[0] !== 'string') throw new Error('Unsupported canonical HTML output')
  const tag = spec[0]
  if (!/^[a-z][a-z0-9-]*$/.test(tag)) throw new Error('Unsupported canonical HTML tag')
  let index = 1
  let attributes = ''
  const value = spec[1]
  if (value && typeof value === 'object' && !Array.isArray(value) && !('nodeType' in value)) {
    for (const [key, entry] of Object.entries(value)) {
      if (!/^[a-zA-Z][a-zA-Z0-9:_-]*$/.test(key) || /^on/i.test(key)) throw new Error('Unsafe canonical HTML attribute')
      if (entry !== null && entry !== undefined) attributes += ` ${key}="${escape(String(entry))}"`
    }
    index++
  }
  let inner = ''
  for (; index < spec.length; index++) inner += spec[index] === 0 ? content : render(spec[index] as DOMOutputSpec, content)
  return `<${tag}${attributes}>${voidTags.has(tag) ? '' : `${inner}</${tag}>`}`
}

function serialize(node: PmNode): string {
  let content = ''
  node.forEach(child => { content += serialize(child) })
  let html = node.isText ? escape(node.text!) : render(serializer.nodes[node.type.name](node), content)
  for (let index = node.marks.length - 1; index >= 0; index--) {
    const mark = node.marks[index]
    html = render(serializer.marks[mark.type.name](mark, true), html)
  }
  return html
}

function validate(value: unknown, depth = 0, budget = { count: 0, characters: 0 }): void {
  if (depth > 64 || ++budget.count > 500000) throw new Error('Canonical model exceeds complexity limits')
  if (typeof value === 'string') {
    budget.characters += value.length
    if (budget.characters > 32 * 1024 * 1024) throw new Error('Canonical model exceeds text limits')
    return
  }
  if (value === null || typeof value === 'boolean') return
  if (typeof value === 'number' && Number.isFinite(value)) return
  if (Array.isArray(value)) { value.forEach(entry => validate(entry, depth + 1, budget)); return }
  if (!value || typeof value !== 'object') throw new Error('Invalid canonical model value')
  for (const [key, entry] of Object.entries(value)) {
    if (['__proto__', 'prototype', 'constructor'].includes(key)) throw new Error('Unsafe canonical model key')
    validate(entry, depth + 1, budget)
  }
}

/** Validated JSON is authoritative; HTML is a deterministic boundary projection. */
export function canonicalModelJSON(model: Record<string, unknown>): Record<string, unknown> {
  canonicalModelHTML(model)
  return schema.nodeFromJSON(model).toJSON()
}

export function canonicalModelHTML(model: Record<string, unknown>): string {
  validate(model)
  if (Buffer.byteLength(JSON.stringify(model)) > 32 * 1024 * 1024 || model.type !== 'doc') throw new Error('Invalid canonical document')
  const identities = new Set<string>()
  const citationSourceIds = new Set<string>()
  const citationRefs = new Set<string>()
  const assetIds = new Set<string>()
  const assetRefs = new Set<string>()
  const check = (value: Record<string, unknown>, mark = false): void => {
    const type = String(value.type)
    const definition = mark ? schema.marks[type] : schema.nodes[type]
    if (!definition) throw new Error(`Unsupported canonical ${mark ? 'mark' : 'node'} type`)
    const fields = mark ? ['type', 'attrs'] : type === 'text' ? ['type', 'text', 'marks'] : ['type', 'attrs', 'content', 'marks']
    if (Object.keys(value).some(key => !fields.includes(key))) throw new Error('Unsupported canonical model field')
    const attrs = (value.attrs ?? {}) as Record<string, unknown>
    for (const [key, entry] of Object.entries(attrs)) {
      if (!Object.prototype.hasOwnProperty.call(definition.spec.attrs ?? {}, key)) throw new Error(`Unsupported canonical model attribute: ${type}.${key}`)
      if (key === 'blockId' && entry !== null) {
        if (!isBlockIdentity(entry) || identities.has(entry)) throw new Error('Invalid or duplicate canonical block identity')
        identities.add(entry)
      }
      if (entry !== null && ['href', 'src', 'color', 'backgroundColor', 'fontFamily', 'fontSize', 'textAlign', 'id', 'content', 'alt', 'title', 'target', 'rel', 'class',
          'styleId', 'sourceId', 'locator', 'author', 'kind', 'year', 'url', 'sectionType', 'orientation', 'generator', 'sourceFormat',
          'assetId', 'location', 'mediaType', 'checksum', 'label'].includes(key) &&
          typeof entry !== 'string') throw new Error('Invalid canonical text attribute')
      if (entry !== null && ['level', 'number', 'colspan', 'rowspan', 'start', 'schemaVersion'].includes(key) &&
          (!Number.isInteger(entry) || (entry as number) < 1 || (entry as number) > 100000)) throw new Error('Invalid canonical numeric attribute')
      if (entry !== null && ['pageBreakBefore', 'keepWithNext'].includes(key) &&
          typeof entry !== 'boolean') throw new Error('Invalid canonical boolean attribute')
      if (key === 'level' && ![1, 2, 3].includes(entry as number)) throw new Error('Unsupported canonical heading level')
      if (typeof entry === 'string' && ['href', 'src'].includes(key) &&
          !/^(https?:|mailto:|data:image\/(?:png|jpeg|gif|webp);base64,|#)/i.test(entry)) throw new Error('Unsafe canonical media/link URL')
      if (typeof entry === 'string' && ['color', 'backgroundColor', 'fontFamily', 'fontSize', 'textAlign'].includes(key) &&
          /[;{}<>]|url\s*\(|expression\s*\(/i.test(entry)) throw new Error('Unsafe canonical style')
      if (entry !== null && key === 'styleId' && !isNamedStyleId(entry)) throw new Error('Unsupported canonical named style')
      if (entry !== null && key === 'sectionType' && !isSectionBreakType(entry)) throw new Error('Unsupported canonical section break type')
      if (entry !== null && key === 'orientation' && !isSectionOrientation(entry)) throw new Error('Unsupported canonical section orientation')
      if (entry !== null && key === 'kind' && type === 'citationSource' && !isCitationKind(entry)) throw new Error('Unsupported canonical citation kind')
      if (entry !== null && key === 'kind' && type === 'assetEntry' && !isAssetKind(entry)) throw new Error('Unsupported canonical asset kind')
      if (entry !== null && key === 'sourceId' && !isCitationSourceId(entry)) throw new Error('Invalid canonical citation source reference')
      if (type === 'citationSource' && key === 'id' && entry !== null) {
        if (!isCitationSourceId(entry) || citationSourceIds.has(entry)) throw new Error('Invalid or duplicate canonical citation source identity')
        citationSourceIds.add(entry)
      }
      if (typeof entry === 'string' && key === 'url' && !isSafeSourceUrl(entry)) throw new Error('Unsafe canonical source URL')
      if (typeof entry === 'string' && ['locator', 'author', 'title', 'year', 'generator'].includes(key) && !isMetadataText(entry)) {
        throw new Error('Invalid canonical metadata text')
      }
      if (typeof entry === 'string' && key === 'sourceFormat' && !/^[a-z0-9._-]{1,64}$/i.test(entry)) throw new Error('Invalid canonical source format metadata')
      if (entry !== null && key === 'assetId' && !isAssetId(entry)) throw new Error('Invalid canonical asset identity')
      if (type === 'assetEntry' && key === 'assetId' && entry !== null) {
        if (assetIds.has(entry as string)) throw new Error('Duplicate canonical asset identity')
        assetIds.add(entry as string)
      }
      if (entry !== null && key === 'location' && !isSafeAssetLocation(entry)) throw new Error('Unsafe canonical asset location')
      if (entry !== null && key === 'mediaType' && !isAssetMediaType(entry)) throw new Error('Unsupported canonical asset media type')
      if (entry !== null && key === 'byteSize' && !isAssetByteSize(entry)) throw new Error('Invalid canonical asset byte size')
      if (entry !== null && key === 'checksum' && !isAssetChecksum(entry)) throw new Error('Invalid canonical checksum')
      if (entry !== null && key === 'wordBlock' && (!Number.isInteger(entry) || (entry as number) < 0 || (entry as number) > 10000)) throw new Error('Invalid Word source reference')
      if (entry !== null && key === 'wordStyleId' && !isWordStyleId(entry)) throw new Error('Invalid Word style identity')
      if (entry !== null && key === 'wordPalette' && !isWordHighlightToken(entry)) throw new Error('Invalid Word highlight token')
      if (entry !== null && type === 'wordLanguage' && ['latin', 'eastAsia', 'bidi'].includes(key) &&
        !isWordLanguageTag(entry)) throw new Error('Invalid Word run language')
      if (entry !== null && key === 'wordParagraphFormat' && !isWordParagraphFormat(entry)) throw new Error('Invalid Word paragraph formatting')
      if (entry !== null && key === 'wordPageLayout' && !isWordPageLayout(entry)) throw new Error('Invalid Word page layout')
      if (entry !== null && key === 'wordSections' && !isWordSections(entry)) throw new Error('Invalid Word sections')
      if (entry !== null && key === 'wordNumbering' && !isWordNumbering(entry)) throw new Error('Invalid Word numbering reference')
      if (entry !== null && key === 'wordNumberingLabel' && !isWordNumberingLabel(entry)) throw new Error('Invalid Word numbering label')
      if (entry !== null && key === 'wordStyleDisplay' && !isWordStyleDisplay(entry)) throw new Error('Invalid Word style display metadata')
      if (entry !== null && key === 'wordStyles' && !isWordStyleSummary(entry)) throw new Error('Invalid Word style summary')
      if (entry !== null && key === 'wordBodyTabDefaults' && !isWordBodyTabDefaults(entry)) throw new Error('Invalid Word body tab defaults')
      if (entry !== null && key === 'wordBodyTabDecimalProfile' && !isWordBodyTabDecimalProfile(entry)) throw new Error('Invalid Word body tab decimal profile')
      if (entry !== null && key === 'wordStyleAssets' && !isWordStyleAssets(entry)) throw new Error('Invalid Word style assets')
      if (entry !== null && key === 'wordRowProperties' && !isWordRowProperties(entry)) throw new Error('Invalid Word row properties')
      if (entry !== null && key === 'wordCellProperties' && !isWordCellProperties(entry)) throw new Error('Invalid Word cell properties')
      if (entry !== null && key === 'wordAnchorGeometry' && !isWordAnchorGeometry(entry)) throw new Error('Invalid captured anchor geometry')
      if (entry !== null && key === 'wordWrapPolygon' && !isWordAuthoredPolygonWrap(entry)) throw new Error('Invalid authored anchor polygon')
      if (entry !== null && key === 'wordEffects' && !isWordDrawingEffects(entry)) throw new Error('Invalid authored drawing effects')
      if (entry !== null && ['wrapText', 'distance', 'effectExtent'].includes(key) &&
        !isWordAnchorEdit({ version: 1, [key]: entry })) throw new Error('Invalid Word anchor geometry edit')
      if (entry !== null && key === 'wordStoryFields' && !isWordStoryFields(entry)) throw new Error('Invalid Word story field catalog')
      if (entry !== null && key === 'wordTableLayout' && !isWordTableLayout(entry)) throw new Error('Invalid Word table layout')
      if (entry !== null && key === 'wordImageRuns' && !isWordImageParagraph(entry)) throw new Error('Invalid Word image paragraph binding')
      if (entry !== null && key === 'wordAnchorStandalone' && !isWordAnchoredImage(entry)) throw new Error('Invalid Word anchored image binding')
      if (entry !== null && key === 'wordObjectStructural' && entry !== true) throw new Error('Invalid Word structural object flag')
      if (entry !== null && key === 'wordNoteBody' && !isWordNoteBodyRef(entry)) throw new Error('Invalid Word note body binding')
      if (entry !== null && key === 'wordImageRun' && !isWordImageRunBinding(entry)) throw new Error('Invalid Word image run binding')
      if (entry !== null && key === 'wordAnchorRun' && !isWordAnchoredRunImage(entry)) throw new Error('Invalid Word anchored run binding')
      if (entry !== null && key === 'runOrdinal' &&
        (!Number.isInteger(entry) || (entry as number) < 0 || (entry as number) > 10000)) throw new Error('Invalid Word run ordinal')
      if (entry !== null && key === 'wrap' && !wordAnchorSafeWraps.includes(entry as never) &&
          !(type === 'anchoredImage' && ['tight', 'through'].includes(String(entry)) &&
            ((attrs.wordWrapPolygon as { polygon?: unknown } | undefined)?.polygon ||
              (attrs.wordAnchorGeometry as { polygon?: unknown } | undefined)?.polygon))) throw new Error('Invalid Word anchor wrap')
      if (entry !== null && key === 'behindDoc' && typeof entry !== 'boolean') throw new Error('Invalid Word anchor flag')
      if (entry !== null && ['positionH', 'positionV'].includes(key)) {
        const position = entry as Record<string, unknown>
        const alignments = key === 'positionH'
          ? ['left', 'center', 'right', 'inside', 'outside'] : ['top', 'center', 'bottom', 'inside', 'outside']
        const axisKeys = Object.keys(position ?? {}).filter(field => field !== 'relativeFrom')
        const relatives = key === 'positionH' ? ['page', 'margin', 'column'] : ['page', 'margin', 'paragraph', 'line']
        const valid = !!position && typeof position === 'object' && !Array.isArray(position) &&
          (position.relativeFrom === undefined || (typeof position.relativeFrom === 'string' && relatives.includes(position.relativeFrom))) &&
          ((axisKeys.length === 1 && typeof position.align === 'string' && alignments.includes(position.align)) ||
            (axisKeys.length === 1 && Number.isInteger(position.offsetEmu) &&
              Math.abs(position.offsetEmu as number) <= MAX_ANCHOR_OFFSET_EMU))
        if (!valid) throw new Error('Invalid Word anchor position')
      }
      if (entry !== null && key === 'wordRepeatHeader' && typeof entry !== 'boolean') throw new Error('Invalid Word repeat-header flag')
      if (entry !== null && key === 'wordImage' && !isWordImageBinding(entry)) throw new Error('Invalid Word image binding')
      if (entry !== null && key === 'wordNotes' && !isWordNotes(entry)) throw new Error('Invalid Word notes metadata')
      if (entry !== null && key === 'wordAnnotations' && !isWordAnnotations(entry)) throw new Error('Invalid Word annotation catalog')
      if (entry !== null && key === 'wordFields' && !isWordFields(entry)) throw new Error('Invalid Word field catalog')
      if (entry !== null && ['image', 'inlineImage', 'anchoredImage'].includes(type) &&
          ['width', 'height'].includes(key) && !isWordImageSize(entry)) {
        throw new Error('Invalid canonical image size')
      }
      if (entry !== null && key === 'wordStories') {
        if (!isWordRichStories(entry)) throw new Error('Invalid Word stories')
        entry.stories.forEach(story => {
          if (story.model && !isWordStoryRichModel(story.model)) canonicalModelJSON(story.model)
        })
      }
      if (typeof entry === 'string' && key === 'label' && !isMetadataText(entry, 500)) throw new Error('Invalid canonical asset label')
    }
    if (type === 'image') {
      const assetId = (value.attrs as Record<string, unknown> | undefined)?.assetId
      if (typeof assetId === 'string') assetRefs.add(assetId)
    }
    if (type === 'citation') {
      const sourceId = (value.attrs as Record<string, unknown> | undefined)?.sourceId
      if (typeof sourceId === 'string') citationRefs.add(sourceId)
    }
    for (const child of (value.content ?? []) as Array<Record<string, unknown>>) check(child)
    for (const child of (value.marks ?? []) as Array<Record<string, unknown>>) check(child, true)
  }
  check(model)
  citationRefs.forEach(ref => {
    if (!citationSourceIds.has(ref)) throw new Error('Unresolved canonical citation source reference')
  })
  assetRefs.forEach(ref => {
    if (!assetIds.has(ref)) throw new Error('Unresolved canonical asset reference')
  })
  const node = schema.nodeFromJSON(model)
  node.check()
  let html = ''
  node.forEach(child => { html += serialize(child) })
  return html
}
