/**
 * Versioned canonical metadata contracts for complex OOXML content:
 * merged/nested tables, verified embedded images and footnote/endnote stories.
 *
 * These validators are the shared boundary between the main-process OOXML
 * adapters and the renderer/canonical schema. They describe metadata only;
 * source bytes and package relationships remain authoritative in the main
 * process. Nothing here grants filesystem, network or package access.
 */

export const EMU_PER_PIXEL = 9525
export const emuToPixels = (emu: number): number => Math.round(emu / EMU_PER_PIXEL)
export const pixelsToEmu = (pixels: number): number => pixels * EMU_PER_PIXEL
/** Validated pixel-dimension contract for renderer width/height attrs on image nodes. */
export const isWordImageSize = (value: unknown): value is number =>
  Number.isInteger(value) && (value as number) > 0 && (value as number) <= 10000

const isChecksum = (value: unknown): value is string =>
  typeof value === 'string' && /^sha256:[a-f0-9]{64}$/.test(value)
const isRelationshipId = (value: unknown): value is string =>
  typeof value === 'string' && /^[a-zA-Z0-9_.-]{1,128}$/.test(value)
const isPartName = (value: unknown): value is string =>
  typeof value === 'string' && /^word\/[a-zA-Z0-9_./-]+\.(xml|png|jpe?g|gif|webp)$/.test(value) &&
  !value.split('/').some(piece => !piece || piece === '.' || piece === '..')
export const imageMediaTypes = ['image/png', 'image/jpeg', 'image/gif', 'image/webp'] as const
export type ImageMediaType = (typeof imageMediaTypes)[number]
const isMediaType = (value: unknown): value is ImageMediaType =>
  typeof value === 'string' && (imageMediaTypes as readonly string[]).includes(value)
const isEmu = (value: unknown): value is number =>
  Number.isInteger(value) && (value as number) > 0 && (value as number) <= EMU_PER_PIXEL * 10000
const isAltText = (value: unknown): value is string =>
  typeof value === 'string' && value.length <= 500 && !/[\u0000-\u0008\u000B\u000C\u000E-\u001F\uFFFE\uFFFF]/.test(value) &&
  !/[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/.test(value)
/** Table-level Word metadata carried on `table` node attrs as `wordTableLayout`. */
export interface WordTableLayout {
  version: 1
  /** Twips per logical grid column. Empty when the source had no tblGrid. */
  columns: number[]
  layout?: 'fixed' | 'autofit'
  /** Preferred table width in twips; `pct` widths are preserved but not modeled. */
  width?: number
  styleId?: string
  /** `w:jc` table alignment. Absent means the source value is preserved. */
  alignment?: WordTableAlignment
}
export function isWordTableLayout(value: unknown): value is WordTableLayout {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false
  const attrs = value as Record<string, unknown>
  if (attrs.version !== 1 || Object.keys(attrs).some(key =>
    !['version', 'columns', 'layout', 'width', 'styleId', 'alignment'].includes(key))) return false
  if (!Array.isArray(attrs.columns) || attrs.columns.length > 64 ||
    !attrs.columns.every(column => Number.isInteger(column) && (column as number) > 0 && (column as number) <= 31680)) return false
  if (attrs.layout !== undefined && !['fixed', 'autofit'].includes(String(attrs.layout))) return false
  if (attrs.width !== undefined && (!Number.isInteger(attrs.width) || (attrs.width as number) <= 0 || (attrs.width as number) > 31680)) return false
  if (attrs.styleId !== undefined &&
    (typeof attrs.styleId !== 'string' || !attrs.styleId.length || attrs.styleId.length > 128 || /[\u0000-\u001F\u007F]/.test(attrs.styleId))) return false
  if (attrs.alignment !== undefined && !wordTableAlignments.includes(String(attrs.alignment) as WordTableAlignment)) return false
  return true
}

export const wordTableAlignments = ['left', 'center', 'right'] as const
export type WordTableAlignment = (typeof wordTableAlignments)[number]

/** Bounded `w:trPr` row properties carried on a `tableRow` node. */
export interface WordRowHeight {
  /** `w:trHeight w:val`, twips. */
  twips: number
  rule: 'auto' | 'atLeast' | 'exact'
}
export interface WordRowProperties {
  version: 1
  height?: WordRowHeight
  /** `w:cantSplit`: the row may not break across pages. */
  cantSplit?: true
}
export function isWordRowProperties(value: unknown): value is WordRowProperties {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false
  const attrs = value as Record<string, unknown>
  if (attrs.version !== 1 || Object.keys(attrs).some(key => !['version', 'height', 'cantSplit'].includes(key))) return false
  if (attrs.height !== undefined) {
    const height = attrs.height
    if (!height || typeof height !== 'object' || Array.isArray(height)) return false
    const entry = height as Record<string, unknown>
    if (Object.keys(entry).some(key => !['twips', 'rule'].includes(key))) return false
    if (!Number.isInteger(entry.twips) || (entry.twips as number) < 1 || (entry.twips as number) > 31680) return false
    if (!['auto', 'atLeast', 'exact'].includes(String(entry.rule))) return false
  }
  if (attrs.cantSplit !== undefined && attrs.cantSplit !== true) return false
  return true
}

/** Bounded `w:tcPr` cell properties carried on a `tableCell`/`tableHeader` node. */
export interface WordCellProperties {
  version: 1
  /** `w:vAlign`. */
  verticalAlign?: 'top' | 'center' | 'bottom'
  /** `w:shd w:fill` as `#rrggbb`; `auto`/pattern values stay unmodeled. */
  shading?: string
  /** `w:noWrap`: the cell content never wraps. */
  noWrap?: true
}
export function isWordCellProperties(value: unknown): value is WordCellProperties {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false
  const attrs = value as Record<string, unknown>
  if (attrs.version !== 1 || Object.keys(attrs).some(key =>
    !['version', 'verticalAlign', 'shading', 'noWrap'].includes(key))) return false
  if (attrs.verticalAlign !== undefined && !['top', 'center', 'bottom'].includes(String(attrs.verticalAlign))) return false
  if (attrs.shading !== undefined && (typeof attrs.shading !== 'string' || !/^#[0-9a-f]{6}$/.test(attrs.shading))) return false
  if (attrs.noWrap !== undefined && attrs.noWrap !== true) return false
  return true
}

/** Verified inline-image binding carried on `image` node attrs as `wordImage`. */
export interface WordImageBinding {
  version: 1
  relationshipId: string
  partName: string
  /** sha256 fingerprint of the media bytes the binding was verified against. */
  checksum: string
  mediaType: ImageMediaType
  widthEmu: number
  heightEmu: number
  alt?: string
}
export function isWordImageBinding(value: unknown): value is WordImageBinding {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false
  const attrs = value as Record<string, unknown>
  if (attrs.version !== 1 || Object.keys(attrs).some(key =>
    !['version', 'relationshipId', 'partName', 'checksum', 'mediaType', 'widthEmu', 'heightEmu', 'alt'].includes(key))) return false
  return isRelationshipId(attrs.relationshipId) && isPartName(attrs.partName) && isChecksum(attrs.checksum) &&
    isMediaType(attrs.mediaType) && isEmu(attrs.widthEmu) && isEmu(attrs.heightEmu) &&
    (attrs.alt === undefined || isAltText(attrs.alt))
}

/** Anchored-image summary. Anchored placement is read-only metadata; never edited. */
export type WordImageWrap = 'none' | 'square' | 'tight' | 'through' | 'topAndBottom'
export interface WordAnchoredImage {
  version: 1
  relationshipId: string
  partName: string
  checksum: string
  mediaType: ImageMediaType
  widthEmu: number
  heightEmu: number
  wrap: WordImageWrap
  behindDoc: boolean
  alt?: string
}
export function isWordAnchoredImage(value: unknown): value is WordAnchoredImage {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false
  const attrs = value as Record<string, unknown>
  if (attrs.version !== 1 || Object.keys(attrs).some(key =>
    !['version', 'relationshipId', 'partName', 'checksum', 'mediaType', 'widthEmu', 'heightEmu', 'wrap', 'behindDoc', 'alt'].includes(key))) return false
  return isRelationshipId(attrs.relationshipId) && isPartName(attrs.partName) && isChecksum(attrs.checksum) &&
    isMediaType(attrs.mediaType) && isEmu(attrs.widthEmu) && isEmu(attrs.heightEmu) &&
    ['none', 'square', 'tight', 'through', 'topAndBottom'].includes(String(attrs.wrap)) &&
    typeof attrs.behindDoc === 'boolean' && (attrs.alt === undefined || isAltText(attrs.alt))
}

const isRunOrdinal = (value: unknown): value is number =>
  Number.isInteger(value) && (value as number) >= 0 && (value as number) <= 255

/** Run-level binding for one inline drawing inside a mixed-content paragraph. */
export interface WordImageRunBinding {
  version: 1
  /** Ordinal of the `w:r` among all runs of the source paragraph. Stable per
   *  captured source block; renderer offsets are never used. */
  runOrdinal: number
  relationshipId: string
  partName: string
  checksum: string
  mediaType: ImageMediaType
  widthEmu: number
  heightEmu: number
  alt?: string
}
export function isWordImageRunBinding(value: unknown): value is WordImageRunBinding {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false
  const attrs = value as Record<string, unknown>
  if (attrs.version !== 1 || Object.keys(attrs).some(key =>
    !['version', 'runOrdinal', 'relationshipId', 'partName', 'checksum', 'mediaType', 'widthEmu', 'heightEmu', 'alt'].includes(key))) return false
  return isRunOrdinal(attrs.runOrdinal) && isRelationshipId(attrs.relationshipId) && isPartName(attrs.partName) &&
    isChecksum(attrs.checksum) && isMediaType(attrs.mediaType) && isEmu(attrs.widthEmu) && isEmu(attrs.heightEmu) &&
    (attrs.alt === undefined || isAltText(attrs.alt))
}

/**
 * Paragraph-level binding for one physical source paragraph that mixes
 * ordinary text with multiple drawings. Exactly one model block per source
 * block; per-run bindings carry the run-level provenance.
 */
export interface WordImageParagraph {
  version: 1
  /** Captured source block ordinal; matches the node attrs `wordBlock`. */
  sourceBlock: number
  /** Total w:r count of the captured source paragraph; guards stale ordinals. */
  sourceRunCount: number
  /** Set by publication when text edits changed the run count: further
   *  non-no-op edits require a trusted reimport before they can bind. */
  sealed?: true
  runs: WordImageRunBinding[]
}
export function isWordImageParagraph(value: unknown): value is WordImageParagraph {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false
  const attrs = value as Record<string, unknown>
  if (attrs.version !== 1 || Object.keys(attrs).some(key =>
    !['version', 'sourceBlock', 'sourceRunCount', 'sealed', 'runs'].includes(key))) return false
  if (!Number.isInteger(attrs.sourceBlock) || (attrs.sourceBlock as number) < 0 || (attrs.sourceBlock as number) > 1000000) return false
  if (!Number.isInteger(attrs.sourceRunCount) || (attrs.sourceRunCount as number) < 1 || (attrs.sourceRunCount as number) > 64) return false
  if (attrs.sealed !== undefined && attrs.sealed !== true) return false
  // Empty is valid: a mixed paragraph of text plus only anchored runs keeps
  // its (run-level) bindings on the anchoredImage nodes instead.
  if (!Array.isArray(attrs.runs) || attrs.runs.length > 16) return false
  const ordinals = new Set<number>()
  return (attrs.runs as unknown[]).every(run => {
    if (!isWordImageRunBinding(run) || ordinals.has(run.runOrdinal)) return false
    ordinals.add(run.runOrdinal)
    return true
  })
}

/**
 * Derived restart segment for a mixed-image paragraph: one canonical
 * `wordRun` ordinal (`canonical`, null for an inserted unmarked-text group)
 * mapped to the physical source runs it currently owns, pinned by the
 * sha256 of their concatenated raw XML and their exact text. After run
 * splits/inserts/deletes the physical ordinals shift; this map keeps the
 * canonical provenance bound without a reimport.
 */
export interface WordMixedRunSegment {
  version: 1
  /** Canonical provenance ordinal, or null for inserted unmarked text. */
  canonical: number | null
  /** Physical source run range [start, end) currently owned. */
  start: number
  end: number
  /** sha256 of the concatenated raw XML of the owned runs. */
  checksum: string
  /** Exact concatenated text of the owned runs (alignment verification). */
  text: string
}
export function isWordMixedRunSegment(value: unknown): value is WordMixedRunSegment {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false
  const attrs = value as Record<string, unknown>
  if (attrs.version !== 1 || Object.keys(attrs).some(key =>
    !['version', 'canonical', 'start', 'end', 'checksum', 'text'].includes(key))) return false
  if (attrs.canonical !== null && !isRunOrdinal(attrs.canonical)) return false
  if (!Number.isInteger(attrs.start) || (attrs.start as number) < 0 || (attrs.start as number) > 10000) return false
  if (!Number.isInteger(attrs.end) || (attrs.end as number) < (attrs.start as number) ||
    (attrs.end as number) > 10000 || (attrs.end as number) - (attrs.start as number) > 64) return false
  if (!isChecksum(attrs.checksum)) return false
  return typeof attrs.text === 'string' && (attrs.text as string).length <= 1000000
}

/**
 * Derived per-paragraph restart binding for a mixed-image paragraph: the
 * immutable post-publication binding plus the canonical→physical segment
 * map and the published source-paragraph hash. Persisted in the derived
 * publication sidecar; never part of the authored model.
 */
export interface WordMixedParagraphPublication {
  version: 1
  blockId: string
  /** sha256 of the published source paragraph XML this map binds to. */
  sourceHash: string
  /** Post-publication paragraph binding (fresh checksums/sizes/run count). */
  binding: WordImageParagraph
  /** Anchored run bindings (keyed by runOrdinal), when the paragraph has any. */
  anchoredRuns?: WordAnchoredRunImage[]
  /** Ordered segments covering every physical source run. */
  segments: WordMixedRunSegment[]
  /**
   * Durable bindings for drawings INSERTED into the paragraph (no canonical
   * provenance). Keyed by the index of their canonical-null segment so the
   * next compile can re-verify the media and edit size/alt/media without a
   * reimport. Absent for paragraphs with no inserted drawings.
   */
  insertedRuns?: WordInsertedRunBinding[]
}
/** Durable binding of one inserted (canonical-null) drawing run. */
export interface WordInsertedRunBinding {
  version: 1
  /** Index into the publication `segments` array of this drawing. */
  segment: number
  binding: WordImageRunBinding
}
export function isWordInsertedRunBinding(value: unknown): value is WordInsertedRunBinding {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false
  const attrs = value as Record<string, unknown>
  if (attrs.version !== 1 || Object.keys(attrs).some(key => !['version', 'segment', 'binding'].includes(key))) return false
  return Number.isInteger(attrs.segment) && (attrs.segment as number) >= 0 && (attrs.segment as number) < 64 &&
    isWordImageRunBinding(attrs.binding)
}
export function isWordMixedParagraphPublication(value: unknown): value is WordMixedParagraphPublication {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false
  const attrs = value as Record<string, unknown>
  if (attrs.version !== 1 || Object.keys(attrs).some(key =>
    !['version', 'blockId', 'sourceHash', 'binding', 'anchoredRuns', 'segments', 'insertedRuns'].includes(key))) return false
  if (typeof attrs.blockId !== 'string' || !attrs.blockId.length || attrs.blockId.length > 200) return false
  if (!isChecksum(attrs.sourceHash) || !isWordImageParagraph(attrs.binding)) return false
  if (attrs.anchoredRuns !== undefined &&
    (!Array.isArray(attrs.anchoredRuns) || attrs.anchoredRuns.length > 16 ||
      !(attrs.anchoredRuns as unknown[]).every(isWordAnchoredRunImage))) return false
  if (!Array.isArray(attrs.segments) || !attrs.segments.length || attrs.segments.length > 64 ||
    !(attrs.segments as unknown[]).every(isWordMixedRunSegment)) return false
  const canonicals = new Set<number>()
  for (const segment of attrs.segments as WordMixedRunSegment[]) {
    if (segment.canonical === null) continue
    if (canonicals.has(segment.canonical)) return false
    canonicals.add(segment.canonical)
  }
  if (attrs.insertedRuns !== undefined) {
    if (!Array.isArray(attrs.insertedRuns) || attrs.insertedRuns.length > 16 ||
      !(attrs.insertedRuns as unknown[]).every(isWordInsertedRunBinding)) return false
    const segments = attrs.segments as WordMixedRunSegment[]
    const seen = new Set<number>()
    for (const entry of attrs.insertedRuns as WordInsertedRunBinding[]) {
      // Each binding must key a distinct canonical-null single-run segment.
      const segment = segments[entry.segment]
      if (!segment || segment.canonical !== null || segment.end !== segment.start + 1 || seen.has(entry.segment)) return false
      seen.add(entry.segment)
    }
  }
  return true
}

/** Derived restart binding for a standalone anchored-image paragraph. */
export interface WordAnchoredPublication {
  version: 1
  blockId: string
  standalone: WordAnchoredImage
  run: WordAnchoredRunImage
}
export function isWordAnchoredPublication(value: unknown): value is WordAnchoredPublication {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false
  const attrs = value as Record<string, unknown>
  if (attrs.version !== 1 || Object.keys(attrs).some(key =>
    !['version', 'blockId', 'standalone', 'run'].includes(key))) return false
  return typeof attrs.blockId === 'string' && !!attrs.blockId.length && attrs.blockId.length <= 200 &&
    isWordAnchoredImage(attrs.standalone) && isWordAnchoredRunImage(attrs.run)
}

/** Provenance mark binding a model text node to its captured source run. */
export const WORD_RUN_MARK = 'wordRun'
export function isWordRunMark(value: unknown): boolean {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false
  const mark = value as Record<string, unknown>
  if (mark.type !== WORD_RUN_MARK || !mark.attrs || typeof mark.attrs !== 'object' || Array.isArray(mark.attrs)) return false
  const attrs = mark.attrs as Record<string, unknown>
  return Object.keys(attrs).length === 1 && isRunOrdinal(attrs.runOrdinal)
}

/** Anchored image bound to a specific run inside a mixed-content paragraph. */
export interface WordAnchoredRunImage {
  version: 1
  runOrdinal: number
  relationshipId: string
  partName: string
  checksum: string
  mediaType: ImageMediaType
  widthEmu: number
  heightEmu: number
  wrap: WordImageWrap
  behindDoc: boolean
  alt?: string
}
export function isWordAnchoredRunImage(value: unknown): value is WordAnchoredRunImage {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false
  const attrs = value as Record<string, unknown>
  if (attrs.version !== 1 || Object.keys(attrs).some(key =>
    !['version', 'runOrdinal', 'relationshipId', 'partName', 'checksum', 'mediaType', 'widthEmu', 'heightEmu', 'wrap', 'behindDoc', 'alt'].includes(key))) return false
  const { runOrdinal, ...rest } = attrs
  return isRunOrdinal(runOrdinal) && isWordAnchoredImage(rest)
}

/** Wrap modes that are safe to switch between (no wrap polygon required). */
export const wordAnchorSafeWraps = ['none', 'square', 'topAndBottom'] as const
export type WordAnchorSafeWrap = (typeof wordAnchorSafeWraps)[number]
export type WordAnchorAlignH = 'left' | 'center' | 'right' | 'inside' | 'outside'
export type WordAnchorAlignV = 'top' | 'center' | 'bottom' | 'inside' | 'outside'
/** Anchored position offsets are bounded to +/-40000 px of travel. */
export const MAX_ANCHOR_OFFSET_EMU = EMU_PER_PIXEL * 40000
const isAnchorOffset = (value: unknown): value is number =>
  Number.isInteger(value) && Math.abs(value as number) <= MAX_ANCHOR_OFFSET_EMU

/** `w:wrapText` side selection shared by wrapSquare/wrapTight/wrapThrough. */
export const wordWrapTexts = ['bothSides', 'left', 'right', 'largest'] as const
export type WordWrapText = (typeof wordWrapTexts)[number]
/** Wrap distance attributes (`wp:anchor` distT/distB/distL/distR) in EMU. */
export const MAX_WRAP_DISTANCE_EMU = EMU_PER_PIXEL * 1000
/** `wp:effectExtent` overflow allowance in EMU (may be negative). */
export const MAX_EFFECT_EXTENT_EMU = EMU_PER_PIXEL * 1000
/** Bounded wrap-polygon point budget (start point + lineTo vertices). */
export const MAX_WRAP_POLYGON_POINTS = 64
const isDistance = (value: unknown): value is number =>
  Number.isInteger(value) && Math.abs(value as number) <= MAX_WRAP_DISTANCE_EMU
const isEffectExtent = (value: unknown): value is number =>
  Number.isInteger(value) && Math.abs(value as number) <= MAX_EFFECT_EXTENT_EMU

/**
 * Read-only anchored drawing geometry: the wrap side selection, wrap
 * distances, effect extents and the wrap polygon of a captured drawing.
 * Captured for inspection and preservation; polygon edits always refuse.
 */
export interface WordWrapPolygon {
  /** Local coordinate space (`wp:wrapPolygon` start point space), EMU. */
  width: number
  height: number
  /** Closed outline vertices in local coordinates (bounded, may be negative). */
  points: Array<{ x: number; y: number }>
}
export interface WordAnchorGeometry {
  version: 1
  wrapText?: WordWrapText
  distance?: { top: number; bottom: number; left: number; right: number }
  effectExtent?: { left: number; top: number; right: number; bottom: number }
  polygon?: WordWrapPolygon
}
export function isWordAnchorGeometry(value: unknown): value is WordAnchorGeometry {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false
  const attrs = value as Record<string, unknown>
  if (attrs.version !== 1 || Object.keys(attrs).some(key =>
    !['version', 'wrapText', 'distance', 'effectExtent', 'polygon'].includes(key))) return false
  if (attrs.wrapText !== undefined && !wordWrapTexts.includes(String(attrs.wrapText) as WordWrapText)) return false
  if (attrs.distance !== undefined) {
    const distance = attrs.distance
    if (!distance || typeof distance !== 'object' || Array.isArray(distance)) return false
    const entry = distance as Record<string, unknown>
    if (Object.keys(entry).length !== 4 || Object.keys(entry).some(key => !['top', 'bottom', 'left', 'right'].includes(key))) return false
    if (!['top', 'bottom', 'left', 'right'].every(key => isDistance(entry[key]))) return false
  }
  if (attrs.effectExtent !== undefined) {
    const extent = attrs.effectExtent
    if (!extent || typeof extent !== 'object' || Array.isArray(extent)) return false
    const entry = extent as Record<string, unknown>
    if (Object.keys(entry).length !== 4 || Object.keys(entry).some(key => !['left', 'top', 'right', 'bottom'].includes(key))) return false
    if (!['left', 'top', 'right', 'bottom'].every(key => isEffectExtent(entry[key]))) return false
  }
  if (attrs.polygon !== undefined) {
    const polygon = attrs.polygon
    if (!polygon || typeof polygon !== 'object' || Array.isArray(polygon)) return false
    const entry = polygon as Record<string, unknown>
    if (Object.keys(entry).some(key => !['width', 'height', 'points'].includes(key))) return false
    if (!Number.isInteger(entry.width) || (entry.width as number) < 0 || (entry.width as number) > EMU_PER_PIXEL * 10000) return false
    if (!Number.isInteger(entry.height) || (entry.height as number) < 0 || (entry.height as number) > EMU_PER_PIXEL * 10000) return false
    if (!Array.isArray(entry.points) || entry.points.length < 3 || entry.points.length > MAX_WRAP_POLYGON_POINTS) return false
    return (entry.points as unknown[]).every(point => {
      if (!point || typeof point !== 'object' || Array.isArray(point)) return false
      const vertex = point as Record<string, unknown>
      return Object.keys(vertex).length === 2 &&
        Number.isInteger(vertex.x) && Math.abs(vertex.x as number) <= EMU_PER_PIXEL * 20000 &&
        Number.isInteger(vertex.y) && Math.abs(vertex.y as number) <= EMU_PER_PIXEL * 20000
    })
  }
  return true
}

/**
 * Bounded anchored-image edit contract. Only placement, wrap (polygon-free
 * modes), size, behindDoc, alt text and the polygon-free geometry attributes
 * (`wrapText`, `distance`, `effectExtent`) are modeled; any new shape
 * semantics (rotation, cropping, polygons, tight/through) refuse.
 */
export interface WordAnchorEdit {
  version: 1
  wrap?: WordAnchorSafeWrap
  behindDoc?: boolean
  widthEmu?: number
  heightEmu?: number
  /** Null clears the alt text. */
  alt?: string | null
  positionH?: { align?: WordAnchorAlignH; offsetEmu?: number; relativeFrom?: 'page' | 'margin' | 'column' }
  positionV?: { align?: WordAnchorAlignV; offsetEmu?: number; relativeFrom?: 'page' | 'margin' | 'paragraph' | 'line' }
  /** Wrap side selection; only valid on the polygon-free wrap modes. */
  wrapText?: WordWrapText
  /** Partial wrap-distance edits (attributes of `wp:anchor`). */
  distance?: { top?: number; bottom?: number; left?: number; right?: number }
  /** Partial `wp:effectExtent` edits. */
  effectExtent?: { left?: number; top?: number; right?: number; bottom?: number }
}
const partial = (value: unknown, keys: readonly string[], guard: (entry: unknown) => boolean): boolean => {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false
  const entry = value as Record<string, unknown>
  const present = Object.keys(entry)
  if (!present.length || present.some(key => !keys.includes(key))) return false
  return present.every(key => guard(entry[key]))
}
export function isWordAnchorEdit(value: unknown): value is WordAnchorEdit {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false
  const attrs = value as Record<string, unknown>
  if (attrs.version !== 1 || Object.keys(attrs).some(key =>
    !['version', 'wrap', 'behindDoc', 'widthEmu', 'heightEmu', 'alt', 'positionH', 'positionV',
      'wrapText', 'distance', 'effectExtent'].includes(key))) return false
  if (attrs.wrap !== undefined && !(wordAnchorSafeWraps as readonly string[]).includes(String(attrs.wrap))) return false
  if (attrs.behindDoc !== undefined && typeof attrs.behindDoc !== 'boolean') return false
  if (attrs.widthEmu !== undefined && !isEmu(attrs.widthEmu)) return false
  if (attrs.heightEmu !== undefined && !isEmu(attrs.heightEmu)) return false
  if (attrs.alt !== undefined && attrs.alt !== null && !isAltText(attrs.alt)) return false
  if (attrs.wrapText !== undefined && !wordWrapTexts.includes(String(attrs.wrapText) as WordWrapText)) return false
  if (attrs.distance !== undefined && !partial(attrs.distance, ['top', 'bottom', 'left', 'right'], isDistance)) return false
  if (attrs.effectExtent !== undefined && !partial(attrs.effectExtent, ['left', 'top', 'right', 'bottom'], isEffectExtent)) return false
  const position = (entry: unknown, aligns: readonly string[], references: readonly string[]): boolean => {
    if (entry === undefined) return true
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)) return false
    const pos = entry as Record<string, unknown>
    if (Object.keys(pos).some(key => !['align', 'offsetEmu', 'relativeFrom'].includes(key))) return false
    // Exactly one of align/offsetEmu (a position element holds one child).
    if ((pos.align === undefined) === (pos.offsetEmu === undefined)) return false
    return (pos.align === undefined || aligns.includes(String(pos.align))) &&
      (pos.offsetEmu === undefined || isAnchorOffset(pos.offsetEmu)) &&
      (pos.relativeFrom === undefined || (typeof pos.relativeFrom === 'string' && references.includes(pos.relativeFrom)))
  }
  return position(attrs.positionH, ['left', 'center', 'right', 'inside', 'outside'], ['page', 'margin', 'column']) &&
    position(attrs.positionV, ['top', 'center', 'bottom', 'inside', 'outside'], ['page', 'margin', 'paragraph', 'line'])
}

export type WordNoteKind = 'footnote' | 'endnote'
/** Placement of a note story (`w:pos` inside `w:footnotePr`/`w:endnotePr`). */
export const wordNotePositions = ['pageEnd', 'beneathText', 'sectEnd', 'docEnd'] as const
export type WordNotePosition = (typeof wordNotePositions)[number]

/**
 * Versioned reference carried on a `wordNoteBody` block node's attrs
 * (`wordNoteBody`). Rich note bodies (paragraphs + tables) are modeled as
 * ONE block node whose content holds `paragraph`/`table` blocks in source
 * child order; the renderer `id` (not any filesystem/package path) is the
 * identity, matched against the `WordNotes` doc-level binding.
 */
export interface WordNoteBodyRef {
  version: 1
  /** Renderer-side note identity (`fn-…`), matches the WordNotes binding. */
  id: string
  kind: WordNoteKind
  /** Number of modeled source children (paragraphs + tables) at import. */
  parts: number
}
export function isWordNoteBodyRef(value: unknown): value is WordNoteBodyRef {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false
  const attrs = value as Record<string, unknown>
  if (attrs.version !== 1 || Object.keys(attrs).some(key => !['version', 'id', 'kind', 'parts'].includes(key))) return false
  return typeof attrs.id === 'string' && /^fn-[a-zA-Z0-9_-]{1,64}$/.test(attrs.id) &&
    (attrs.kind === 'footnote' || attrs.kind === 'endnote') &&
    Number.isInteger(attrs.parts) && (attrs.parts as number) >= 1 && (attrs.parts as number) <= 64
}
/** Binding between a renderer `footnoteContent`/`footnoteReference` id and an OOXML note. */
export interface WordNoteBinding {
  /** Renderer-side identity (`fn-…`), matching footnoteReference/footnoteContent attrs. */
  id: string
  /** OOXML `w:id` of the note element. Undefined until publication allocates one. */
  noteId?: number
  /** True when the source note body was not plain editable text; edits refuse. */
  readOnly?: boolean
}
export interface WordNoteStorySettings {
  partName?: string
  checksum?: string
  /** Numbering settings. The legacy `compileNotes` treats them read-only;
   *  the advanced note adapter applies bounded source-preserving edits. */
  numFmt?: string
  numStart?: number
  numRestart?: 'continuous' | 'eachSect' | 'eachPage'
  /** Story placement (`w:pos`); editable through the advanced note adapter. */
  pos?: WordNotePosition
  notes: WordNoteBinding[]
}
export interface WordNotes {
  version: 1
  footnotes?: WordNoteStorySettings
  endnotes?: WordNoteStorySettings
}
const isNoteKind = (value: unknown): value is WordNoteKind => value === 'footnote' || value === 'endnote'
function isNoteStory(value: unknown): value is WordNoteStorySettings {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false
  const attrs = value as Record<string, unknown>
  if (Object.keys(attrs).some(key => !['partName', 'checksum', 'numFmt', 'numStart', 'numRestart', 'pos', 'notes'].includes(key))) return false
  if (attrs.partName !== undefined && !isPartName(attrs.partName)) return false
  if (attrs.checksum !== undefined && !isChecksum(attrs.checksum)) return false
  if ((attrs.partName === undefined) !== (attrs.checksum === undefined)) return false
  if (attrs.numFmt !== undefined &&
    (typeof attrs.numFmt !== 'string' || !/^[a-zA-Z]{1,32}$/.test(attrs.numFmt))) return false
  if (attrs.numStart !== undefined && (!Number.isInteger(attrs.numStart) || (attrs.numStart as number) < 0 || (attrs.numStart as number) > 32767)) return false
  if (attrs.numRestart !== undefined && !['continuous', 'eachSect', 'eachPage'].includes(String(attrs.numRestart))) return false
  if (attrs.pos !== undefined && !(wordNotePositions as readonly string[]).includes(String(attrs.pos))) return false
  if (!Array.isArray(attrs.notes) || attrs.notes.length > 1000) return false
  const ids = new Set<string>(), noteIds = new Set<number>()
  return (attrs.notes as unknown[]).every(note => {
    if (!note || typeof note !== 'object' || Array.isArray(note)) return false
    const binding = note as Record<string, unknown>
    if (Object.keys(binding).some(key => !['id', 'noteId', 'readOnly'].includes(key))) return false
    if (typeof binding.id !== 'string' || !/^fn-[a-zA-Z0-9_-]{1,64}$/.test(binding.id) || ids.has(binding.id)) return false
    ids.add(binding.id)
    if (binding.noteId !== undefined) {
      if (!Number.isInteger(binding.noteId) || (binding.noteId as number) < 1 || (binding.noteId as number) > 9999 ||
        noteIds.has(binding.noteId as number)) return false
      noteIds.add(binding.noteId as number)
    }
    return binding.readOnly === undefined || binding.readOnly === true
  })
}
export function isWordNotes(value: unknown): value is WordNotes {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false
  const attrs = value as Record<string, unknown>
  if (attrs.version !== 1 || Object.keys(attrs).some(key => !['version', 'footnotes', 'endnotes'].includes(key))) return false
  if (attrs.footnotes === undefined && attrs.endnotes === undefined) return false
  if (JSON.stringify(attrs).length > 1024 * 1024) return false
  return (attrs.footnotes === undefined || isNoteStory(attrs.footnotes)) &&
    (attrs.endnotes === undefined || isNoteStory(attrs.endnotes))
}
export { isNoteKind }
