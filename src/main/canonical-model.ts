import { getSchema, Node, mergeAttributes } from '@tiptap/core'
import { StarterKit } from '@tiptap/starter-kit'
import { Underline } from '@tiptap/extension-underline'
import { Link } from '@tiptap/extension-link'
import { Image } from '@tiptap/extension-image'
import { Table } from '@tiptap/extension-table'
import { TableRow } from '@tiptap/extension-table-row'
import { TableCell } from '@tiptap/extension-table-cell'
import { TableHeader } from '@tiptap/extension-table-header'
import { TextStyle } from '@tiptap/extension-text-style'
import { Color } from '@tiptap/extension-color'
import { FontFamily } from '@tiptap/extension-font-family'
import { Highlight } from '@tiptap/extension-highlight'
import { TextAlign } from '@tiptap/extension-text-align'
import { DOMSerializer, type DOMOutputSpec, type Node as PmNode } from '@tiptap/pm/model'
import { FontSize, PageBreak, CommentMark } from '../renderer/extensions'
import { RevisionHistory } from '../renderer/extensions/revision-history'
import { BlockIdentities, isBlockIdentity } from '../shared/block-identities'
import { WordSourceReferences, WordPreservedBlock } from '../shared/word-fidelity'
import {
  NamedStyles, SectionBreak, Citation, CitationSource, Bibliography, CompatibilityMetadata,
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
  addAttributes: () => ({ id: { default: null }, number: { default: 1 } }),
  renderHTML: ({ HTMLAttributes }) => ['div', mergeAttributes({ class: 'footnote-content', 'data-footnote-id': HTMLAttributes.id }, HTMLAttributes), 0]
})
// Server serialization must not instantiate the browser table node view.
const PortableTable = Table.extend({
  renderHTML: ({ HTMLAttributes }) => ['table', mergeAttributes(HTMLAttributes), ['tbody', 0]]
})
const schema = getSchema([
  StarterKit.configure({ heading: { levels: [1, 2, 3] } }), Underline,
  Link.configure({ openOnClick: false }), Image.configure({ allowBase64: true }),
  PortableTable, TableRow, TableCell, TableHeader, TextStyle, Color, FontFamily,
  FontSize, Highlight.configure({ multicolor: true }), TextAlign.configure({ types: ['heading', 'paragraph'] }),
  FootnoteReference, FootnoteContent, PageBreak, CommentMark, RevisionHistory, BlockIdentities,
  NamedStyles, SectionBreak, Citation, CitationSource, Bibliography, CompatibilityMetadata,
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
    for (const [key, entry] of Object.entries((value.attrs ?? {}) as Record<string, unknown>)) {
      if (!Object.prototype.hasOwnProperty.call(definition.spec.attrs ?? {}, key)) throw new Error('Unsupported canonical model attribute')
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
