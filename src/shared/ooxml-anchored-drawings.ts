/**
 * Anchored drawing structural contracts (track 4). These types complement
 * `ooxml-complex-content.ts` (which stays untouched): they model the bounded
 * placement of NEW anchored drawings (`wp:anchor`) inserted by the editor,
 * and the durable derived publication that pins an inserted anchored block to
 * its published source bytes across consecutive saves.
 *
 * Bounds, by construction:
 * - Wrap polygons are AUTHORED-ONLY: `tight`/`through` wraps require an
 *   explicit `WordWrapPolygonAuthored` (bounded point count, bounded
 *   coordinates, explicit closure). Captured polygons
 *   (`WordAnchorGeometry.polygon`) stay read-only provenance; they are
 *   re-emitted byte-for-byte or not at all (never invented or normalized).
 * - Visual effects are a bounded `a:effectLst` subset (outer shadow, glow)
 *   with bounded color/opacity/radius/distance/direction; unknown effect
 *   XML is preserved untouched and effect edits on it refuse.
 * - Positions are one `align` OR one bounded `posOffset` per axis; wrap
 *   distances and effect extents reuse the shared EMU budgets.
 * - Placement identity is stable: the generated `wp:docPr` id plus the
 *   verified relationship/checksum locate the published paragraph again.
 */
import {
  wordWrapTexts,
  MAX_ANCHOR_OFFSET_EMU, MAX_WRAP_DISTANCE_EMU, MAX_EFFECT_EXTENT_EMU, MAX_WRAP_POLYGON_POINTS,
  EMU_PER_PIXEL,
  isWordAnchoredImage, isWordAnchoredRunImage,
  type WordWrapText, type WordImageWrap,
  type WordAnchorAlignH, type WordAnchorAlignV,
  type WordAnchoredImage, type WordAnchoredRunImage
} from './ooxml-complex-content'

/** `wp:positionH@relativeFrom` values generated for new anchored drawings. */
export const wordAnchorRelativeFromH = ['page', 'margin', 'column'] as const
export type WordAnchorRelativeFromH = (typeof wordAnchorRelativeFromH)[number]
/** `wp:positionV@relativeFrom` values generated for new anchored drawings. */
export const wordAnchorRelativeFromV = ['page', 'margin', 'paragraph', 'line'] as const
export type WordAnchorRelativeFromV = (typeof wordAnchorRelativeFromV)[number]

/** `wp:docPr` ids are unsigned 32-bit drawing-element identifiers. */
export const MAX_DOCPR_ID = 4294967295
const isDocPrId = (value: unknown): value is number =>
  Number.isInteger(value) && (value as number) >= 1 && (value as number) <= MAX_DOCPR_ID
/** `wp:anchor@relativeHeight` z-order budget (unsigned 32-bit). */
const isZOrder = (value: unknown): value is number =>
  Number.isInteger(value) && (value as number) >= 0 && (value as number) <= MAX_DOCPR_ID
const isOffset = (value: unknown): value is number =>
  Number.isInteger(value) && Math.abs(value as number) <= MAX_ANCHOR_OFFSET_EMU
const isDistance = (value: unknown): value is number =>
  Number.isInteger(value) && Math.abs(value as number) <= MAX_WRAP_DISTANCE_EMU
const isExtent = (value: unknown): value is number =>
  Number.isInteger(value) && Math.abs(value as number) <= MAX_EFFECT_EXTENT_EMU
const isChecksum = (value: unknown): value is string =>
  typeof value === 'string' && /^sha256:[0-9a-f]{64}$/.test(value)

/** One anchored position axis: exactly one of `align` / `offsetEmu`. */
export interface WordAnchoredAxisPosition<A extends string> {
  align?: A
  offsetEmu?: number
  /** Explicit bounded reference; absence in an edit preserves the source. */
  relativeFrom?: string
}

const isAxisPosition = (value: unknown, aligns: readonly string[], relatives: readonly string[]): boolean => {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false
  const entry = value as Record<string, unknown>
  if (Object.keys(entry).some(key => !['align', 'offsetEmu', 'relativeFrom'].includes(key))) return false
  // Exactly one of align/offsetEmu (a position element holds one child).
  if ((entry.align === undefined) === (entry.offsetEmu === undefined)) return false
  return (entry.align === undefined || aligns.includes(String(entry.align))) &&
    (entry.offsetEmu === undefined || isOffset(entry.offsetEmu)) &&
    (entry.relativeFrom === undefined || relatives.includes(String(entry.relativeFrom)))
}

const isCompleteRecord = (value: unknown, keys: readonly string[], guard: (entry: unknown) => boolean): boolean => {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false
  const entry = value as Record<string, unknown>
  return Object.keys(entry).length === keys.length && keys.every(key => guard(entry[key]))
}

/** Authored wrap-polygon point budget (start point + lineTo vertices). */
export const MAX_AUTHORED_POLYGON_POINTS = MAX_WRAP_POLYGON_POINTS
/** Authored polygon coordinate bound, EMU (may be negative). */
export const MAX_AUTHORED_POLYGON_COORDINATE_EMU = EMU_PER_PIXEL * 20000
/** Authored polygon local-space extent bound, EMU. */
export const MAX_AUTHORED_POLYGON_EXTENT_EMU = EMU_PER_PIXEL * 10000

/**
 * Authored wrap polygon for `tight`/`through` wraps. Explicitly bounded:
 * 4..64 points, bounded coordinates, and EXPLICIT closure (the last point
 * repeats the first). Captured polygons are never reinterpreted into this
 * shape — authoring is the only way a polygon is written.
 */
export interface WordWrapPolygonAuthored {
  /** Local coordinate space (`wp:wrapPolygon` start point space), EMU. */
  width: number
  height: number
  /** Closed outline vertices: the last point MUST equal the first. */
  points: Array<{ x: number; y: number }>
}

export function isWordWrapPolygonAuthored(value: unknown): value is WordWrapPolygonAuthored {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false
  const attrs = value as Record<string, unknown>
  if (Object.keys(attrs).some(key => !['width', 'height', 'points'].includes(key))) return false
  if (!Number.isInteger(attrs.width) || (attrs.width as number) < 0 ||
    (attrs.width as number) > MAX_AUTHORED_POLYGON_EXTENT_EMU) return false
  if (!Number.isInteger(attrs.height) || (attrs.height as number) < 0 ||
    (attrs.height as number) > MAX_AUTHORED_POLYGON_EXTENT_EMU) return false
  if (!Array.isArray(attrs.points) || attrs.points.length < 4 ||
    attrs.points.length > MAX_AUTHORED_POLYGON_POINTS) return false
  const points = attrs.points as Array<{ x: number; y: number }>
  const valid = points.every(point => point && typeof point === 'object' && !Array.isArray(point) &&
    Object.keys(point).length === 2 &&
    Number.isInteger(point.x) && Math.abs(point.x) <= MAX_AUTHORED_POLYGON_COORDINATE_EMU &&
    Number.isInteger(point.y) && Math.abs(point.y) <= MAX_AUTHORED_POLYGON_COORDINATE_EMU)
  if (!valid) return false
  // Explicit closure: the outline must end exactly where it started.
  const first = points[0], last = points[points.length - 1]
  return first.x === last.x && first.y === last.y
}

/** Authored polygon wrap selection carried on the `wordWrapPolygon` attr. */
export interface WordAuthoredPolygonWrap {
  version: 1
  wrap: 'tight' | 'through'
  wrapText?: WordWrapText
  polygon: WordWrapPolygonAuthored
}

export function isWordAuthoredPolygonWrap(value: unknown): value is WordAuthoredPolygonWrap {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false
  const attrs = value as Record<string, unknown>
  if (attrs.version !== 1 ||
    Object.keys(attrs).some(key => !['version', 'wrap', 'wrapText', 'polygon'].includes(key))) return false
  if (attrs.wrap !== 'tight' && attrs.wrap !== 'through') return false
  if (attrs.wrapText !== undefined && !wordWrapTexts.includes(String(attrs.wrapText) as WordWrapText)) return false
  return isWordWrapPolygonAuthored(attrs.polygon)
}

/** Effect direction bound (`dir` in 60000ths of a degree: 0..360°). */
export const MAX_EFFECT_DIRECTION = 21600000
/** Effect opacity (`a:alpha@val`), 0..100000 (0%..100%). */
export const MAX_EFFECT_ALPHA = 100000
const isHexColor = (value: unknown): value is string =>
  typeof value === 'string' && /^[0-9a-fA-F]{6}$/.test(value)
const isAlpha = (value: unknown): value is number =>
  Number.isInteger(value) && (value as number) >= 0 && (value as number) <= MAX_EFFECT_ALPHA
const isRadius = (value: unknown): value is number =>
  Number.isInteger(value) && (value as number) >= 0 && (value as number) <= MAX_EFFECT_EXTENT_EMU

/** Bounded effect color: sRGB hex plus optional opacity (`a:alpha`). */
export interface WordEffectColor {
  /** Six hex digits, no `#`. */
  hex: string
  /** Opacity 0..100000 (`a:alpha@val`); omitted = fully opaque. */
  alpha?: number
}

const isEffectColor = (value: unknown): value is WordEffectColor => {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false
  const entry = value as Record<string, unknown>
  if (Object.keys(entry).some(key => !['hex', 'alpha'].includes(key))) return false
  return isHexColor(entry.hex) && (entry.alpha === undefined || isAlpha(entry.alpha))
}

/**
 * Bounded visual effect subset for `a:effectLst` on the picture shape
 * properties (`a:glow`, `a:outerShdw` — CT_ShapeProperties order). Anything
 * outside this subset is unmodeled: preserved untouched when unedited, and
 * any effect edit on unknown effect XML refuses.
 */
export interface WordDrawingEffects {
  version: 1
  glow?: { color: WordEffectColor; radiusEmu: number }
  outerShadow?: {
    color: WordEffectColor
    blurRadiusEmu: number
    distanceEmu: number
    /** 60000ths of a degree, 0..21600000. */
    direction: number
  }
}

export function isWordDrawingEffects(value: unknown): value is WordDrawingEffects {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false
  const attrs = value as Record<string, unknown>
  if (attrs.version !== 1 || Object.keys(attrs).some(key => !['version', 'glow', 'outerShadow'].includes(key))) {
    return false
  }
  if (attrs.glow !== undefined) {
    const glow = attrs.glow
    if (!glow || typeof glow !== 'object' || Array.isArray(glow)) return false
    const entry = glow as Record<string, unknown>
    if (Object.keys(entry).length !== 2 || !isEffectColor(entry.color) || !isRadius(entry.radiusEmu)) return false
  }
  if (attrs.outerShadow !== undefined) {
    const shadow = attrs.outerShadow
    if (!shadow || typeof shadow !== 'object' || Array.isArray(shadow)) return false
    const entry = shadow as Record<string, unknown>
    if (Object.keys(entry).length !== 4 || !isEffectColor(entry.color) ||
      !isRadius(entry.blurRadiusEmu) || !isRadius(entry.distanceEmu) ||
      !Number.isInteger(entry.direction) || (entry.direction as number) < 0 ||
      (entry.direction as number) > MAX_EFFECT_DIRECTION) return false
  }
  return attrs.glow !== undefined || attrs.outerShadow !== undefined
}

/**
 * Bounded structural edit extension for standalone anchored drawings:
 * authored polygon wrap (`tight`/`through`, or clearing a polygon back to a
 * polygon-free mode) and the bounded visual effects subset. Rides alongside
 * the shared `WordAnchorEdit`; mixed-paragraph anchored runs refuse it.
 */
export interface WordAnchoredStructuralEdit {
  version: 1
  wrap?: WordImageWrap
  wrapText?: WordWrapText
  /** Authored polygon; null clears the polygon (wrap must be polygon-free). */
  polygon?: WordWrapPolygonAuthored | null
  /** Bounded effects; null clears `a:effectLst`. */
  effects?: WordDrawingEffects | null
}

export function isWordAnchoredStructuralEdit(value: unknown): value is WordAnchoredStructuralEdit {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false
  const attrs = value as Record<string, unknown>
  if (attrs.version !== 1 ||
    Object.keys(attrs).some(key => !['version', 'wrap', 'wrapText', 'polygon', 'effects'].includes(key))) return false
  if (attrs.wrap !== undefined &&
    !['none', 'square', 'tight', 'through', 'topAndBottom'].includes(String(attrs.wrap))) return false
  const wrap = String(attrs.wrap ?? '')
  if (attrs.wrapText !== undefined) {
    if (!wordWrapTexts.includes(String(attrs.wrapText) as WordWrapText)) return false
    if (attrs.wrap !== undefined && !['square', 'tight', 'through'].includes(wrap)) return false
  }
  // tight/through require a polygon; clearing a polygon requires a safe wrap.
  if ((wrap === 'tight' || wrap === 'through') && attrs.polygon === undefined) return false
  if (attrs.polygon === null && (wrap === 'tight' || wrap === 'through')) return false
  if (attrs.polygon !== undefined && attrs.polygon !== null && !isWordWrapPolygonAuthored(attrs.polygon)) return false
  if (attrs.effects !== undefined && attrs.effects !== null && !isWordDrawingEffects(attrs.effects)) return false
  return attrs.wrap !== undefined || attrs.wrapText !== undefined ||
    attrs.polygon !== undefined || attrs.effects !== undefined
}

/**
 * Bounded authored placement of a NEW anchored drawing. Polygon wraps are
 * authored-only: `wrap` may be `tight`/`through` exactly when `polygon`
 * carries an explicit bounded closed outline; `polygon` is forbidden on
 * polygon-free wraps.
 */
export interface WordAnchoredPlacement {
  version: 1
  wrap: WordImageWrap
  behindDoc: boolean
  positionH: WordAnchoredAxisPosition<WordAnchorAlignH>
  positionV: WordAnchoredAxisPosition<WordAnchorAlignV>
  /** Wrap side selection; only valid on `square`/`tight`/`through`. */
  wrapText?: WordWrapText
  /** Authored wrap polygon; required on `tight`/`through`, else forbidden. */
  polygon?: WordWrapPolygonAuthored
  /** Bounded visual effects subset (`a:effectLst`). */
  effects?: WordDrawingEffects
  /** Complete wrap distances (`wp:anchor` distT/distB/distL/distR), EMU. */
  distance?: { top: number; bottom: number; left: number; right: number }
  /** Complete `wp:effectExtent` overflow allowance, EMU (may be negative). */
  effectExtent?: { left: number; top: number; right: number; bottom: number }
  /** `wp:anchor@relativeHeight` z-order; defaults to 0 when omitted. */
  zOrder?: number
}

const ALIGNS_H = ['left', 'center', 'right', 'inside', 'outside'] as const
const ALIGNS_V = ['top', 'center', 'bottom', 'inside', 'outside'] as const
const POLYGON_WRAPS = ['tight', 'through'] as const

export function isWordAnchoredPlacement(value: unknown): value is WordAnchoredPlacement {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false
  const attrs = value as Record<string, unknown>
  if (attrs.version !== 1 || Object.keys(attrs).some(key =>
    !['version', 'wrap', 'behindDoc', 'positionH', 'positionV', 'wrapText', 'polygon', 'effects',
      'distance', 'effectExtent', 'zOrder'].includes(key))) return false
  const wrap = String(attrs.wrap)
  if (!['none', 'square', 'tight', 'through', 'topAndBottom'].includes(wrap)) return false
  if (typeof attrs.behindDoc !== 'boolean') return false
  if (!isAxisPosition(attrs.positionH, ALIGNS_H, wordAnchorRelativeFromH)) return false
  if (!isAxisPosition(attrs.positionV, ALIGNS_V, wordAnchorRelativeFromV)) return false
  // The wrap side selection only exists on the side-aware wrap modes.
  if (attrs.wrapText !== undefined &&
    (!['square', 'tight', 'through'].includes(wrap) ||
      !wordWrapTexts.includes(String(attrs.wrapText) as WordWrapText))) return false
  // Polygons are authored-only: required by polygon wraps, forbidden otherwise.
  if ((POLYGON_WRAPS as readonly string[]).includes(wrap)) {
    if (!isWordWrapPolygonAuthored(attrs.polygon)) return false
  } else if (attrs.polygon !== undefined) return false
  if (attrs.effects !== undefined && !isWordDrawingEffects(attrs.effects)) return false
  if (attrs.distance !== undefined &&
    !isCompleteRecord(attrs.distance, ['top', 'bottom', 'left', 'right'], isDistance)) return false
  if (attrs.effectExtent !== undefined &&
    !isCompleteRecord(attrs.effectExtent, ['left', 'top', 'right', 'bottom'], isExtent)) return false
  return attrs.zOrder === undefined || isZOrder(attrs.zOrder)
}

/**
 * Durable derived mapping for an anchored drawing INSERTED by the editor
 * (no canonical source provenance). Persisted in the derived publication
 * sidecar keyed by `blockId`; the next save re-locates the published
 * paragraph by `docPrId` + `sourceHash` and re-verifies the media against
 * `standalone`/`run` before any further bounded edit. Never part of the
 * authored model; never mutated after acceptance.
 */
export interface WordAnchoredDrawingPublication {
  version: 1
  /** Stable model block identity of the inserted anchored paragraph. */
  blockId: string
  /** Collision-checked `wp:docPr` id allocated at insertion. */
  docPrId: number
  /** sha256 of the published source `w:p` bytes this mapping pins to. */
  sourceHash: string
  /** Paragraph-level anchored binding (post-publication checksums/sizes). */
  standalone: WordAnchoredImage
  /** Run-level anchored binding for the single inline `anchoredImage` node. */
  run: WordAnchoredRunImage
  /** Placement the drawing was published with (edits merge over this). */
  placement: WordAnchoredPlacement
}

export function isWordAnchoredDrawingPublication(value: unknown): value is WordAnchoredDrawingPublication {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false
  const attrs = value as Record<string, unknown>
  if (attrs.version !== 1 || Object.keys(attrs).some(key =>
    !['version', 'blockId', 'docPrId', 'sourceHash', 'standalone', 'run', 'placement'].includes(key))) return false
  if (typeof attrs.blockId !== 'string' || !attrs.blockId.length || attrs.blockId.length > 200) return false
  if (!isDocPrId(attrs.docPrId) || !isChecksum(attrs.sourceHash)) return false
  return isWordAnchoredImage(attrs.standalone) && isWordAnchoredRunImage(attrs.run) &&
    isWordAnchoredPlacement(attrs.placement)
}
