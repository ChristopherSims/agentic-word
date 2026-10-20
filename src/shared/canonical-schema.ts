import { Extension, Node, mergeAttributes } from '@tiptap/core'
import { type Node as PmNode } from '@tiptap/pm/model'
import { closeHistory } from '@tiptap/pm/history'

/**
 * Canonical schema additions: named styles, paragraph/page section markers,
 * asset/citation/source objects and document compatibility metadata.
 *
 * The ProseMirror JSON model is authoritative. The HTML produced by
 * canonicalModelHTML is only a deterministic boundary projection, and the
 * validators here plus the checks in src/main/canonical-model.ts fail closed
 * on unknown or unsafe metadata. These additions intentionally model document
 * semantics only; they do not attempt full Word layout/visual fidelity.
 */

export const CANONICAL_SCHEMA_VERSION = 2

// ─── Named styles ───

export interface NamedStyleDefinition {
  id: string
  label: string
  appliesTo: readonly string[]
}

/** Substantive, deliberately small registry of supported named styles. */
export const supportedNamedStyles: readonly NamedStyleDefinition[] = [
  { id: 'normal', label: 'Normal', appliesTo: ['paragraph', 'heading'] },
  { id: 'title', label: 'Title', appliesTo: ['paragraph'] },
  { id: 'subtitle', label: 'Subtitle', appliesTo: ['paragraph'] },
  { id: 'quote', label: 'Quote', appliesTo: ['paragraph'] },
  { id: 'intense-quote', label: 'Intense Quote', appliesTo: ['paragraph'] },
  { id: 'list-paragraph', label: 'List Paragraph', appliesTo: ['paragraph'] },
  { id: 'caption', label: 'Caption', appliesTo: ['paragraph'] }
]

export const namedStyleNodeTypes = ['paragraph', 'heading'] as const

export const isNamedStyleId = (value: unknown): value is string =>
  typeof value === 'string' && supportedNamedStyles.some(style => style.id === value)

// ─── Paragraph/page sections ───

export const sectionBreakTypes = ['nextPage', 'continuous'] as const
export type SectionBreakType = typeof sectionBreakTypes[number]
export const sectionOrientations = ['portrait', 'landscape'] as const
export type SectionOrientation = typeof sectionOrientations[number]

export const isSectionBreakType = (value: unknown): value is SectionBreakType =>
  typeof value === 'string' && (sectionBreakTypes as readonly string[]).includes(value)
export const isSectionOrientation = (value: unknown): value is SectionOrientation =>
  typeof value === 'string' && (sectionOrientations as readonly string[]).includes(value)

// ─── Citations and sources ───

export const citationSourceKinds = ['book', 'article', 'journal', 'web', 'report', 'other'] as const
export type CitationSourceKind = typeof citationSourceKinds[number]

export const isCitationKind = (value: unknown): value is CitationSourceKind =>
  typeof value === 'string' && (citationSourceKinds as readonly string[]).includes(value)
export const isCitationSourceId = (value: unknown): value is string =>
  typeof value === 'string' && /^[a-zA-Z0-9_-]{1,128}$/.test(value)
export const isSafeSourceUrl = (value: string): boolean => /^(https?:|mailto:|#)/i.test(value)

export interface CitationSourceAttributes {
  id: string
  kind?: CitationSourceKind | null
  author?: string | null
  title?: string | null
  year?: string | null
  url?: string | null
}

const METADATA_TEXT_LIMIT = 2000
export const isMetadataText = (value: unknown, limit = METADATA_TEXT_LIMIT): value is string =>
  typeof value === 'string' && value.length <= limit && !/[\u0000-\u001f\u007f]/.test(value)

// ─── Asset manifest and references ───
//
// Manifest entries are validated *metadata only*: location, media type, byte
// size and checksum describe an external resource, but nothing here loads,
// fetches or verifies resource bytes. Checksums are unverified claims until a
// capability-integrated storage layer actually hashes fetched bytes.

export const assetKinds = ['image'] as const
export type AssetKind = typeof assetKinds[number]
export const assetMediaTypes = ['image/png', 'image/jpeg', 'image/gif', 'image/webp'] as const
export type AssetMediaType = typeof assetMediaTypes[number]

/** Bounded so hostile manifests cannot claim unbounded payloads. */
export const MAX_ASSET_BYTES = 64 * 1024 * 1024

export const isAssetId = (value: unknown): value is string =>
  typeof value === 'string' && /^[a-zA-Z0-9_-]{1,128}$/.test(value)
export const isAssetKind = (value: unknown): value is AssetKind =>
  typeof value === 'string' && (assetKinds as readonly string[]).includes(value)
export const isAssetMediaType = (value: unknown): value is AssetMediaType =>
  typeof value === 'string' && (assetMediaTypes as readonly string[]).includes(value)
export const isAssetByteSize = (value: unknown): value is number =>
  Number.isInteger(value) && (value as number) >= 0 && (value as number) <= MAX_ASSET_BYTES
export const isAssetChecksum = (value: unknown): value is string =>
  typeof value === 'string' && /^(?:sha256:[a-f0-9]{64}|sha384:[a-f0-9]{96}|sha512:[a-f0-9]{128})$/.test(value)

/**
 * Explicit safe locations only: absolute https URL, a bounded data:image URL,
 * or a portable relative path (no scheme, drive, traversal, backslashes or
 * leading separator). Everything else fails closed.
 */
export const isSafeAssetLocation = (value: unknown): value is string => {
  if (typeof value !== 'string' || value.length === 0) return false
  if (value.startsWith('data:')) return value.length <= 12 * 1024 * 1024 && /^data:image\/(?:png|jpeg|gif|webp);base64,[a-z0-9+/=]+$/i.test(value)
  if (value.length > 4096) return false
  if (/^https:\/\//i.test(value)) return true
  if (/^data:image\/(?:png|jpeg|gif|webp);base64,[a-z0-9+/=]+$/i.test(value)) return true
  return /^[a-z0-9_\-./]+$/i.test(value) &&
    !value.startsWith('/') && !value.startsWith('.') &&
    !value.includes('..') && !value.includes('\\') && !/^[a-z]:/i.test(value)
}

export interface AssetEntryAttributes {
  assetId: string
  kind?: AssetKind | null
  location: string
  mediaType?: AssetMediaType | null
  byteSize?: number | null
  checksum?: string | null
  label?: string | null
}

// ─── Compatibility metadata (authoritative on the PM JSON doc node) ───

export interface CanonicalCompatibilityMetadata {
  schemaVersion?: number | null
  generator?: string | null
  sourceFormat?: string | null
}

const isSourceFormat = (value: unknown): value is string =>
  typeof value === 'string' && /^[a-z0-9._-]{1,64}$/i.test(value)

/** Returns a new model with validated compatibility metadata on the doc node; fails closed. */
export function withCompatibilityMetadata(
  model: Record<string, unknown>,
  metadata: CanonicalCompatibilityMetadata
): Record<string, unknown> {
  if (!model || model.type !== 'doc') throw new Error('Invalid canonical document')
  const attrs: Record<string, unknown> = { ...((model.attrs ?? {}) as Record<string, unknown>) }
  if ('schemaVersion' in metadata) {
    const value = metadata.schemaVersion
    if (value !== null && value !== undefined && (!Number.isInteger(value) || value < 1 || value > 100000)) {
      throw new Error('Invalid canonical schema version')
    }
    attrs.schemaVersion = value ?? null
  }
  if ('generator' in metadata) {
    const value = metadata.generator
    if (value !== null && value !== undefined && !isMetadataText(value, 200)) throw new Error('Invalid canonical generator metadata')
    attrs.generator = value ?? null
  }
  if ('sourceFormat' in metadata) {
    const value = metadata.sourceFormat
    if (value !== null && value !== undefined && !isSourceFormat(value)) throw new Error('Invalid canonical source format metadata')
    attrs.sourceFormat = value ?? null
  }
  return { ...model, attrs }
}

/** Reads compatibility metadata defensively; unknown shapes degrade to null. */
export function readCompatibilityMetadata(model: Record<string, unknown>): Required<CanonicalCompatibilityMetadata> {
  const attrs = (model?.attrs ?? {}) as Record<string, unknown>
  return {
    schemaVersion: Number.isInteger(attrs.schemaVersion) ? attrs.schemaVersion as number : null,
    generator: typeof attrs.generator === 'string' ? attrs.generator : null,
    sourceFormat: typeof attrs.sourceFormat === 'string' ? attrs.sourceFormat : null
  }
}

// ─── TipTap extensions ───

declare module '@tiptap/core' {
  interface Commands<ReturnType> {
    namedStyles: {
      setNamedStyle: (styleId: string) => ReturnType
      unsetNamedStyle: () => ReturnType
      setParagraphSectionFlags: (flags: { pageBreakBefore?: boolean | null; keepWithNext?: boolean | null }) => ReturnType
    }
    sectionBreak: {
      insertSectionBreak: (attrs?: { sectionType?: SectionBreakType; orientation?: SectionOrientation }) => ReturnType
    }
    inlinePageBreak: {
      insertInlinePageBreak: () => ReturnType
    }
    wordTab: {
      insertWordTab: () => ReturnType
    }
    citation: {
      insertCitation: (attrs: { sourceId: string; locator?: string | null }) => ReturnType
    }
    bibliography: {
      insertBibliography: () => ReturnType
      upsertCitationSource: (source: CitationSourceAttributes) => ReturnType
      removeCitationSource: (id: string) => ReturnType
    }
    assetManifest: {
      insertAssetManifest: () => ReturnType
      upsertAssetEntry: (entry: AssetEntryAttributes) => ReturnType
      removeAssetEntry: (assetId: string) => ReturnType
    }
    assetReferences: {
      setImageAsset: (assetId: string | null) => ReturnType
    }
  }
}

function styleTargets(state: { doc: PmNode; selection: { from: number; to: number } }): number[] {
  const positions: number[] = []
  state.doc.nodesBetween(state.selection.from, state.selection.to, (node, pos) => {
    if ((namedStyleNodeTypes as readonly string[]).includes(node.type.name)) positions.push(pos)
    return true
  })
  return positions
}

/** Named paragraph styles plus paragraph section flags, stored as block attributes. */
export const NamedStyles = Extension.create({
  name: 'namedStyles',
  addGlobalAttributes() {
    return [{
      types: [...namedStyleNodeTypes],
      attributes: {
        styleId: {
          default: null,
          parseHTML: (element: HTMLElement) => element.getAttribute('data-style-id'),
          renderHTML: (attrs: Record<string, unknown>) =>
            isNamedStyleId(attrs.styleId) ? { 'data-style-id': attrs.styleId, class: `style-${attrs.styleId}` } : {}
        },
        pageBreakBefore: {
          default: null,
          parseHTML: (element: HTMLElement) => element.getAttribute('data-page-break-before') === 'true' ? true : null,
          renderHTML: (attrs: Record<string, unknown>) => attrs.pageBreakBefore === true ? { 'data-page-break-before': 'true' } : {}
        },
        keepWithNext: {
          default: null,
          parseHTML: (element: HTMLElement) => element.getAttribute('data-keep-with-next') === 'true' ? true : null,
          renderHTML: (attrs: Record<string, unknown>) => attrs.keepWithNext === true ? { 'data-keep-with-next': 'true' } : {}
        }
      }
    }]
  },
  addCommands() {
    return {
      setNamedStyle: (styleId: string) => ({ tr, state, dispatch }) => {
        if (!isNamedStyleId(styleId)) return false
        const positions = styleTargets(state)
        if (!positions.length) return false
        if (dispatch) {
          for (const pos of positions) {
            const node = tr.doc.nodeAt(pos)
            if (node) tr.setNodeMarkup(pos, undefined, { ...node.attrs, styleId })
          }
        }
        return true
      },
      unsetNamedStyle: () => ({ tr, state, dispatch }) => {
        const positions = styleTargets(state)
        if (!positions.length) return false
        if (dispatch) {
          for (const pos of positions) {
            const node = tr.doc.nodeAt(pos)
            if (node) tr.setNodeMarkup(pos, undefined, { ...node.attrs, styleId: null })
          }
        }
        return true
      },
      setParagraphSectionFlags: (flags) => ({ tr, state, dispatch }) => {
        if (flags.pageBreakBefore === undefined && flags.keepWithNext === undefined) return false
        const positions = styleTargets(state)
        if (!positions.length) return false
        if (dispatch) {
          for (const pos of positions) {
            const node = tr.doc.nodeAt(pos)
            if (!node) continue
            const attrs: Record<string, unknown> = { ...node.attrs }
            if (flags.pageBreakBefore !== undefined) attrs.pageBreakBefore = flags.pageBreakBefore
            if (flags.keepWithNext !== undefined) attrs.keepWithNext = flags.keepWithNext
            tr.setNodeMarkup(pos, undefined, attrs)
          }
        }
        return true
      }
    }
  }
})

/** Atomic section boundary marker carrying pagination semantics, not layout. */
export const SectionBreak = Node.create({
  name: 'sectionBreak',
  group: 'block',
  atom: true,
  selectable: true,
  addAttributes() {
    return {
      sectionType: { default: 'nextPage' },
      orientation: { default: 'portrait' }
    }
  },
  parseHTML() { return [{ tag: 'div[data-section-break]' }] },
  renderHTML({ HTMLAttributes }) {
    return ['div', mergeAttributes(HTMLAttributes, {
      'data-section-break': 'true', class: 'section-break', contenteditable: 'false'
    }), '--- Section Break ---']
  },
  addCommands() {
    return {
      insertSectionBreak: (attrs = {}) => ({ commands }) => {
        const sectionType = attrs.sectionType ?? 'nextPage'
        const orientation = attrs.orientation ?? 'portrait'
        if (!isSectionBreakType(sectionType) || !isSectionOrientation(orientation)) return false
        return commands.insertContent([
          { type: this.name, attrs: { sectionType, orientation } },
          { type: 'paragraph' }
        ])
      }
    }
  }
})

/**
 * Editable inline manual page break inside ordinary body paragraphs.
 *
 * This is an attributeless inline atom, distinct from both the block-level
 * pageBreak marker and the plain hardBreak line break. Its deterministic HTML
 * projection is <br data-inline-page-break="true">; the parse rule is given
 * explicit priority over StarterKit hardBreak's generic 'br' rule so marked
 * breaks never degrade to line breaks on roundtrip, while plain <br> elements
 * continue to parse as hardBreak. The atom retains supported marks, so source
 * run correspondence can carry run marks exactly like hardBreak does.
 */
export const InlinePageBreak = Node.create({
  name: 'inlinePageBreak',
  group: 'inline',
  inline: true,
  atom: true,
  selectable: true,
  priority: 1000,
  parseHTML() { return [{ tag: 'br[data-inline-page-break="true"]', priority: 100 }] },
  renderHTML() { return ['br', { 'data-inline-page-break': 'true' }] },
  addCommands() {
    return {
      insertInlinePageBreak: () => ({ chain }) => chain()
        .command(({ tr }) => { closeHistory(tr); return true })
        .insertContent({ type: this.name })
        .run()
    }
  }
})

/**
 * Explicit OOXML body tab character (w:tab) inside ordinary body paragraphs.
 *
 * This is an attributeless inline atom: tab stops and widths are paragraph
 * metadata (WordParagraphFormat.tabs) and layout concerns, never node data.
 * Its deterministic HTML projection is <span data-word-tab="true">\t</span>
 * with a real tab character inside the span; the high-priority exact-marker
 * parse rule claims only marked spans and ignores any serialized children, so
 * marked spans never flatten into literal text while ordinary spans or plain
 * literal tabs keep parsing as plain text. The atom retains supported marks
 * for source run correspondence exactly like hardBreak/inlinePageBreak. There
 * is deliberately no keyboard binding: Tab/Shift+Tab stay with focus, list
 * and table navigation. Explicit insertion runs in its own undo event via
 * closeHistory so an insertion right after an external load cannot undo the
 * whole loaded document.
 */
export const WordTab = Node.create({
  name: 'wordTab',
  group: 'inline',
  inline: true,
  atom: true,
  selectable: true,
  priority: 1000,
  parseHTML() { return [{ tag: 'span[data-word-tab="true"]', priority: 100 }] },
  renderHTML() { return ['span', { 'data-word-tab': 'true' }, '\t'] },
  renderText() { return '\t' },
  addCommands() {
    return {
      insertWordTab: () => ({ chain }) => chain()
        .command(({ tr }) => { closeHistory(tr); return true })
        .insertContent({ type: this.name })
        .run()
    }
  }
})

/** Inline citation anchor referencing a citationSource by id. */
export const Citation = Node.create({
  name: 'citation',
  group: 'inline',
  inline: true,
  atom: true,
  addAttributes() {
    return {
      sourceId: { default: null },
      locator: { default: null }
    }
  },
  parseHTML() { return [{ tag: 'span[data-citation]' }] },
  renderHTML({ HTMLAttributes }) {
    return ['span', mergeAttributes(HTMLAttributes, { 'data-citation': 'true', class: 'citation' })]
  },
  addCommands() {
    return {
      insertCitation: (attrs) => ({ state, commands }) => {
        if (!isCitationSourceId(attrs.sourceId)) return false
        if (attrs.locator !== undefined && attrs.locator !== null && !isMetadataText(attrs.locator)) return false
        let sourceExists = false
        state.doc.descendants(node => {
          if (node.type.name === 'citationSource' && node.attrs.id === attrs.sourceId) { sourceExists = true; return false }
          return true
        })
        if (!sourceExists) return false
        return commands.insertContent({
          type: this.name,
          attrs: { sourceId: attrs.sourceId, locator: attrs.locator ?? null }
        })
      }
    }
  }
})

/** One bibliographic source entry; id must be unique within the document. */
export const CitationSource = Node.create({
  name: 'citationSource',
  group: 'block',
  content: 'inline*',
  defining: true,
  addAttributes() {
    return {
      id: { default: null },
      kind: { default: null },
      author: { default: null },
      title: { default: null },
      year: { default: null },
      url: { default: null }
    }
  },
  parseHTML() { return [{ tag: 'div[data-citation-source]' }] },
  renderHTML({ HTMLAttributes }) {
    return ['div', mergeAttributes(HTMLAttributes, { 'data-citation-source': 'true', class: 'citation-source' }), 0]
  }
})

/** Container for the document's citation sources, conventionally placed last. */
export const Bibliography = Node.create({
  name: 'bibliography',
  group: 'block',
  content: 'citationSource+',
  parseHTML() { return [{ tag: 'div[data-bibliography]' }] },
  renderHTML({ HTMLAttributes }) {
    return ['div', mergeAttributes(HTMLAttributes, { 'data-bibliography': 'true', class: 'bibliography' }), 0]
  },
  addCommands() {
    const cleanSource = (source: CitationSourceAttributes): Record<string, string | null> | null => {
      if (!isCitationSourceId(source.id)) return null
      for (const key of ['author', 'title', 'year', 'locator'] as const) {
        const value = source[key as keyof CitationSourceAttributes]
        if (value !== undefined && value !== null && !isMetadataText(value)) return null
      }
      if (source.kind !== undefined && source.kind !== null && !isCitationKind(source.kind)) return null
      if (source.url !== undefined && source.url !== null && !isSafeSourceUrl(source.url)) return null
      return {
        id: source.id,
        kind: source.kind ?? null,
        author: source.author ?? null,
        title: source.title ?? null,
        year: source.year ?? null,
        url: source.url ?? null
      }
    }
    return {
      insertBibliography: () => ({ state, tr, dispatch }) => {
        let exists = false
        state.doc.descendants(node => { if (node.type.name === this.name) { exists = true; return false } return true })
        if (exists) return false
        if (dispatch) {
          const placeholder = state.schema.nodes.citationSource.create({ id: crypto.randomUUID() })
          tr.insert(state.doc.content.size, state.schema.nodes[this.name].create(null, placeholder))
        }
        return true
      },
      upsertCitationSource: (source) => ({ state, tr, dispatch }) => {
        const attrs = cleanSource(source)
        if (!attrs) return false
        let existing: { pos: number; node: PmNode } | null = null
        let bibliography: { pos: number; node: PmNode } | null = null
        state.doc.descendants((node, pos) => {
          if (node.type.name === 'citationSource' && node.attrs.id === attrs.id) { existing = { pos, node }; return false }
          if (node.type.name === this.name && !bibliography) bibliography = { pos, node }
          return true
        })
        if (!dispatch) return true
        if (existing) {
          const target = existing as { pos: number; node: PmNode }
          tr.setNodeMarkup(target.pos, undefined, { ...target.node.attrs, ...attrs })
          return true
        }
        const display = [attrs.author, attrs.title, attrs.year].filter(Boolean).join(', ') || (attrs.id as string)
        const sourceNode = state.schema.nodes.citationSource.create(attrs, state.schema.text(display))
        if (bibliography) {
          const target = bibliography as { pos: number; node: PmNode }
          tr.insert(target.pos + target.node.nodeSize - 1, sourceNode)
        } else {
          tr.insert(state.doc.content.size, state.schema.nodes[this.name].create(null, sourceNode))
        }
        return true
      },
      removeCitationSource: (id: string) => ({ state, tr, dispatch }) => {
        if (!isCitationSourceId(id)) return false
        let target: { pos: number; node: PmNode } | null = null
        let bibliography: { pos: number; node: PmNode } | null = null
        state.doc.descendants((node, pos) => {
          if (node.type.name === 'citationSource' && node.attrs.id === id) { target = { pos, node }; return false }
          if (node.type.name === this.name && !bibliography) bibliography = { pos, node }
          return true
        })
        if (!target) return false
        if (dispatch) {
          const entry = target as { pos: number; node: PmNode }
          tr.delete(entry.pos, entry.pos + entry.node.nodeSize)
          const container = bibliography as { pos: number; node: PmNode } | null
          if (container && container.node.childCount === 1) {
            tr.delete(container.pos, container.pos + container.node.nodeSize - entry.node.nodeSize)
          }
        }
        return true
      }
    }
  }
})

/** One manifest entry describing an external asset; metadata only, bytes never loaded. */
export const AssetEntry = Node.create({
  name: 'assetEntry',
  atom: true,
  defining: true,
  addAttributes() {
    return {
      assetId: { default: null },
      kind: { default: 'image' },
      location: { default: null },
      mediaType: { default: null },
      byteSize: { default: null },
      checksum: { default: null },
      label: { default: null }
    }
  },
  parseHTML() { return [{ tag: 'div[data-asset-entry]' }] },
  renderHTML({ HTMLAttributes }) {
    return ['div', mergeAttributes(HTMLAttributes, { 'data-asset-entry': 'true', class: 'asset-entry' })]
  }
})

/** Document-scoped manifest of known assets; assetIds must be unique within it. */
export const AssetManifest = Node.create({
  name: 'assetManifest',
  group: 'block',
  content: 'assetEntry+',
  parseHTML() { return [{ tag: 'div[data-asset-manifest]' }] },
  renderHTML({ HTMLAttributes }) {
    return ['div', mergeAttributes(HTMLAttributes, { 'data-asset-manifest': 'true', class: 'asset-manifest', contenteditable: 'false' }), 0]
  },
  addCommands() {
    const cleanEntry = (entry: AssetEntryAttributes): Record<string, string | number | null> | null => {
      if (!isAssetId(entry.assetId)) return null
      if (!isSafeAssetLocation(entry.location)) return null
      if (entry.kind !== undefined && entry.kind !== null && !isAssetKind(entry.kind)) return null
      if (entry.mediaType !== undefined && entry.mediaType !== null && !isAssetMediaType(entry.mediaType)) return null
      if (entry.byteSize !== undefined && entry.byteSize !== null && !isAssetByteSize(entry.byteSize)) return null
      if (entry.checksum !== undefined && entry.checksum !== null && !isAssetChecksum(entry.checksum)) return null
      if (entry.label !== undefined && entry.label !== null && !isMetadataText(entry.label, 500)) return null
      return {
        assetId: entry.assetId,
        kind: entry.kind ?? 'image',
        location: entry.location,
        mediaType: entry.mediaType ?? null,
        byteSize: entry.byteSize ?? null,
        checksum: entry.checksum ?? null,
        label: entry.label ?? null
      }
    }
    return {
      insertAssetManifest: () => ({ state, tr, dispatch }) => {
        let exists = false
        state.doc.descendants(node => { if (node.type.name === this.name) { exists = true; return false } return true })
        if (exists) return false
        if (dispatch) {
          const placeholder = state.schema.nodes.assetEntry.create({ assetId: crypto.randomUUID(), location: 'data:image/png;base64,AAAA' })
          tr.insert(state.doc.content.size, state.schema.nodes[this.name].create(null, placeholder))
        }
        return true
      },
      upsertAssetEntry: (entry) => ({ state, tr, dispatch }) => {
        const attrs = cleanEntry(entry)
        if (!attrs) return false
        let existing: { pos: number; node: PmNode } | null = null
        let manifest: { pos: number; node: PmNode } | null = null
        state.doc.descendants((node, pos) => {
          if (node.type.name === 'assetEntry' && node.attrs.assetId === attrs.assetId) { existing = { pos, node }; return false }
          if (node.type.name === this.name && !manifest) manifest = { pos, node }
          return true
        })
        if (!dispatch) return true
        if (existing) {
          const target = existing as { pos: number; node: PmNode }
          tr.setNodeMarkup(target.pos, undefined, { ...target.node.attrs, ...attrs })
          return true
        }
        const entryNode = state.schema.nodes.assetEntry.create(attrs)
        if (manifest) {
          const target = manifest as { pos: number; node: PmNode }
          tr.insert(target.pos + target.node.nodeSize - 1, entryNode)
        } else {
          tr.insert(state.doc.content.size, state.schema.nodes[this.name].create(null, entryNode))
        }
        return true
      },
      removeAssetEntry: (assetId: string) => ({ state, tr, dispatch }) => {
        if (!isAssetId(assetId)) return false
        let target: { pos: number; node: PmNode } | null = null
        let manifest: { pos: number; node: PmNode } | null = null
        state.doc.descendants((node, pos) => {
          if (node.type.name === 'assetEntry' && node.attrs.assetId === assetId) { target = { pos, node }; return false }
          if (node.type.name === this.name && !manifest) manifest = { pos, node }
          return true
        })
        if (!target) return false
        if (dispatch) {
          const entry = target as { pos: number; node: PmNode }
          tr.delete(entry.pos, entry.pos + entry.node.nodeSize)
          const container = manifest as { pos: number; node: PmNode } | null
          if (container && container.node.childCount === 1) {
            tr.delete(container.pos, container.pos + container.node.nodeSize - entry.node.nodeSize)
          }
        }
        return true
      }
    }
  }
})

/** Adds the assetId reference attribute to image nodes, plus a validated setter command. */
export const AssetReferences = Extension.create({
  name: 'assetReferences',
  addGlobalAttributes() {
    return [{
      types: ['image'],
      attributes: {
        assetId: {
          default: null,
          parseHTML: (element: HTMLElement) => element.getAttribute('data-asset-id'),
          renderHTML: (attrs: Record<string, unknown>) =>
            isAssetId(attrs.assetId) ? { 'data-asset-id': attrs.assetId } : {}
        }
      }
    }]
  },
  addCommands() {
    return {
      setImageAsset: (assetId: string | null) => ({ tr, state, dispatch }) => {
        if (assetId !== null && !isAssetId(assetId)) return false
        if (assetId !== null) {
          let known = false
          state.doc.descendants(node => {
            if (node.type.name === 'assetEntry' && node.attrs.assetId === assetId) { known = true; return false }
            return true
          })
          if (!known) return false
        }
        let target: { pos: number; node: PmNode } | null = null
        state.doc.nodesBetween(state.selection.from, state.selection.to, (node, pos) => {
          if (node.type.name === 'image' && !target) { target = { pos, node }; return false }
          return true
        })
        if (!target) return false
        if (dispatch) {
          const image = target as { pos: number; node: PmNode }
          tr.setNodeMarkup(image.pos, undefined, { ...image.node.attrs, assetId })
        }
        return true
      }
    }
  }
})

/** Document-level compatibility metadata, kept on the authoritative PM JSON doc node. */
export const CompatibilityMetadata = Extension.create({
  name: 'compatibilityMetadata',
  addGlobalAttributes() {
    return [{
      types: ['doc'],
      attributes: {
        schemaVersion: {
          default: null,
          parseHTML: () => null,
          renderHTML: () => ({})
        },
        generator: {
          default: null,
          parseHTML: () => null,
          renderHTML: () => ({})
        },
        sourceFormat: {
          default: null,
          parseHTML: () => null,
          renderHTML: () => ({})
        }
      }
    }]
  }
})

/** All canonical schema additions, for renderer and server schema registration. */
export const CanonicalSchemaExtensions = [
  NamedStyles, SectionBreak, InlinePageBreak, WordTab, Citation, CitationSource, Bibliography,
  AssetManifest, AssetEntry, AssetReferences, CompatibilityMetadata
]
