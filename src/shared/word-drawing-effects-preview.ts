import { EMU_PER_PIXEL, MAX_EFFECT_EXTENT_EMU } from './ooxml-complex-content'
import { MAX_EFFECT_ALPHA, MAX_EFFECT_DIRECTION, type WordEffectColor } from './ooxml-anchored-drawings'

// ─── sRGB ↔ linear-RGB transfer (IEC 61966-2-1, exact gamma) ────────────────

/** One sRGB channel (0..1) to linear light (0..1). Exact piecewise transfer. */
export const srgbChannelToLinear = (value: number): number =>
  value <= 0.04045 ? value / 12.92 : Math.pow((value + 0.055) / 1.055, 2.4)
/** One linear-light channel (0..1) to sRGB (0..1). Exact piecewise transfer. */
export const srgbChannelFromLinear = (value: number): number =>
  value <= 0.0031308 ? value * 12.92 : 1.055 * Math.pow(value, 1 / 2.4) - 0.055

/** `a:scrgbClr` channel: linear light in 1000ths of a percent (0..100000). */
export interface WordScrgbColor { r: number; g: number; b: number }

/**
 * Preview-side effect color: the captured sRGB hex form, or an `a:scrgbClr`
 * linear-RGB capture converted to sRGB with the exact gamma transfer above.
 */
export type WordPreviewEffectColor = WordEffectColor | { scrgb: WordScrgbColor; alpha?: number }

const isScrgbChannel = (value: unknown): value is number =>
  Number.isInteger(value) && (value as number) >= 0 && (value as number) <= MAX_EFFECT_ALPHA

/** Convert a bounded `a:scrgbClr` capture to an sRGB hex triplet (uppercase). */
export function scrgbToSrgbHex(scrgb: WordScrgbColor): string {
  if (!scrgb || ![scrgb.r, scrgb.g, scrgb.b].every(isScrgbChannel)) {
    throw new Error('Unsupported drawing effects: scrgbClr channels must be bounded integers 0..100000')
  }
  return [scrgb.r, scrgb.g, scrgb.b]
    .map(channel => Math.max(0, Math.min(255, Math.round(srgbChannelFromLinear(channel / 100000) * 255)))
      .toString(16).padStart(2, '0').toUpperCase())
    .join('')
}

/** sRGB hex triplet to an `a:scrgbClr` linear capture (inverse of the above). */
export function srgbHexToScrgb(hex: string): WordScrgbColor {
  if (!/^[0-9a-fA-F]{6}$/.test(hex)) throw new Error('Unsupported drawing effects: sRGB colors must be six hex digits')
  const [r, g, b] = [0, 2, 4].map(offset =>
    Math.round(srgbChannelToLinear(parseInt(hex.slice(offset, offset + 2), 16) / 255) * 100000))
  return { r, g, b }
}

// ─── Preview-side bounded effect model ───────────────────────────────────────

/** Bounded shadow capture (`a:outerShdw` / `a:innerShdw`). */
export interface WordPreviewShadow {
  color: WordPreviewEffectColor
  blurRadiusEmu: number
  distanceEmu: number
  /** 60000ths of a degree, 0..21600000. */
  direction: number
  /**
   * `algn` anchor. Only `ctr` (or absent) is expressible in the CSS filter
   * model: every other anchor requires the shape size, which this bounded
   * projection never guesses — it refuses instead.
   */
  alignment?: string
  /** `sx`/`sy` scaling in 1000ths of a percent; only 100000 (no scaling) is expressible. */
  scaleX?: number
  scaleY?: number
}

/**
 * Bounded, deterministic effect subset this module can project to CSS:
 * `a:glow`, `a:outerShdw`, `a:innerShdw`, `a:softEdge`, `a:reflection`,
 * `a:blur`. Unmodeled kinds (3-D, effect DAGs, blip effects) stay fail-closed
 * with explicit reasons.
 */
export interface WordDrawingEffectsPreviewModel {
  version: 1
  glow?: { color: WordPreviewEffectColor; radiusEmu: number }
  outerShadow?: WordPreviewShadow
  innerShadow?: WordPreviewShadow
  softEdge?: { radiusEmu: number }
  reflection?: {
    distanceEmu: number
    /** 60000ths of a degree; only 5400000 (straight below) is expressible. */
    direction: number
    /** Reflection start opacity (`stA`), 0..100000. */
    startAlpha: number
    endAlpha?: number
    blurRadiusEmu?: number
  }
  blur?: { radiusEmu: number }
}

/** Known-but-unmodeled effect kinds refuse with their own reason. */
const UNMODELED_EFFECTS: Record<string, string> = {
  scene3d: '3-D scene effects are not modeled',
  sp3d: '3-D shape effects are not modeled',
  effectDag: 'effect DAGs are not modeled (ordered effect lists only)',
  blip: 'blip fills are picture effects, not shape effects',
  fillOverlay: 'fill overlays are not modeled'
}

const isBoundedRadius = (value: unknown): value is number =>
  Number.isInteger(value) && (value as number) >= 0 && (value as number) <= MAX_EFFECT_EXTENT_EMU
const isBoundedAlpha = (value: unknown): value is number =>
  Number.isInteger(value) && (value as number) >= 0 && (value as number) <= MAX_EFFECT_ALPHA
const isBoundedDirection = (value: unknown): value is number =>
  Number.isInteger(value) && (value as number) >= 0 && (value as number) <= MAX_EFFECT_DIRECTION

function assertColor(value: unknown, effect: string): WordPreviewEffectColor {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new Error(`Unsupported drawing effects: ${effect} requires a captured color`)
  }
  const entry = value as Record<string, unknown>
  if ('scrgb' in entry) {
    if (Object.keys(entry).some(key => !['scrgb', 'alpha'].includes(key))) {
      throw new Error(`Unsupported drawing effects: ${effect} scrgbClr color has unmodeled channels`)
    }
    const scrgb = entry.scrgb as WordScrgbColor
    scrgbToSrgbHex(scrgb) // validates the bounded channels
    if (entry.alpha !== undefined && !isBoundedAlpha(entry.alpha)) {
      throw new Error(`Unsupported drawing effects: ${effect} alpha must be 0..100000`)
    }
    return value as WordPreviewEffectColor
  }
  if (Object.keys(entry).some(key => !['hex', 'alpha'].includes(key)) ||
    typeof entry.hex !== 'string' || !/^[0-9a-fA-F]{6}$/.test(entry.hex) ||
    (entry.alpha !== undefined && !isBoundedAlpha(entry.alpha))) {
    throw new Error(`Unsupported drawing effects: ${effect} requires a bounded sRGB or scrgbClr color`)
  }
  return value as WordPreviewEffectColor
}

function assertShadow(value: unknown, effect: string): WordPreviewShadow {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new Error(`Unsupported drawing effects: ${effect} requires a captured shadow`)
  }
  const entry = value as Record<string, unknown>
  if (Object.keys(entry).some(key =>
    !['color', 'blurRadiusEmu', 'distanceEmu', 'direction', 'alignment', 'scaleX', 'scaleY'].includes(key))) {
    throw new Error(`Unsupported drawing effects: ${effect} carries unmodeled shadow attributes`)
  }
  if (!isBoundedRadius(entry.blurRadiusEmu) || !isBoundedRadius(entry.distanceEmu) || !isBoundedDirection(entry.direction)) {
    throw new Error(`Unsupported drawing effects: ${effect} requires bounded blur, distance and direction`)
  }
  // CSS has no shadow anchor or spread/scale term: only centered alignment and
  // unscaled geometry are expressible; everything else refuses explicitly.
  if (entry.alignment !== undefined && entry.alignment !== 'ctr') {
    throw new Error(`Unsupported drawing effects: ${effect} alignment "${String(entry.alignment)}" requires the shape size; only centered alignment is expressible`)
  }
  for (const scale of ['scaleX', 'scaleY'] as const) {
    if (entry[scale] !== undefined && entry[scale] !== 100000) {
      throw new Error(`Unsupported drawing effects: ${effect} ${scale} scaling is not expressible in the CSS filter model`)
    }
  }
  assertColor(entry.color, effect)
  return value as WordPreviewShadow
}

/** Validate the bounded preview model; unknown kinds refuse with a reason. */
export function assertWordDrawingEffectsPreviewModel(value: unknown): WordDrawingEffectsPreviewModel {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new Error('Unsupported drawing effects cannot be previewed')
  }
  const attrs = value as Record<string, unknown>
  if (attrs.version !== 1) throw new Error('Unsupported drawing effects cannot be previewed')
  for (const key of Object.keys(attrs)) {
    if (key === 'version') continue
    if (!['glow', 'outerShadow', 'innerShadow', 'softEdge', 'reflection', 'blur'].includes(key)) {
      throw new Error(`Unsupported drawing effect "${key}": ${UNMODELED_EFFECTS[key] ?? 'unmodeled effect kind'}`)
    }
  }
  if (attrs.glow !== undefined) {
    const glow = attrs.glow as Record<string, unknown> | null
    if (!glow || typeof glow !== 'object' || Array.isArray(glow) ||
      Object.keys(glow).some(key => !['color', 'radiusEmu'].includes(key)) || !isBoundedRadius(glow.radiusEmu)) {
      throw new Error('Unsupported drawing effects: a:glow requires a bounded radius and color')
    }
    assertColor(glow.color, 'a:glow')
  }
  if (attrs.outerShadow !== undefined) assertShadow(attrs.outerShadow, 'a:outerShdw')
  if (attrs.innerShadow !== undefined) assertShadow(attrs.innerShadow, 'a:innerShdw')
  if (attrs.softEdge !== undefined) {
    const soft = attrs.softEdge as Record<string, unknown> | null
    if (!soft || typeof soft !== 'object' || Array.isArray(soft) ||
      Object.keys(soft).some(key => key !== 'radiusEmu') || !isBoundedRadius(soft.radiusEmu)) {
      throw new Error('Unsupported drawing effects: a:softEdge requires a bounded radius')
    }
  }
  if (attrs.reflection !== undefined) {
    const reflection = attrs.reflection as Record<string, unknown> | null
    if (!reflection || typeof reflection !== 'object' || Array.isArray(reflection) ||
      Object.keys(reflection).some(key => !['distanceEmu', 'direction', 'startAlpha', 'endAlpha', 'blurRadiusEmu'].includes(key)) ||
      !isBoundedRadius(reflection.distanceEmu) || !isBoundedDirection(reflection.direction) ||
      !isBoundedAlpha(reflection.startAlpha) ||
      (reflection.endAlpha !== undefined && !isBoundedAlpha(reflection.endAlpha)) ||
      (reflection.blurRadiusEmu !== undefined && !isBoundedRadius(reflection.blurRadiusEmu))) {
      throw new Error('Unsupported drawing effects: a captured reflection requires explicit bounded distance, direction and start alpha')
    }
    if (reflection.direction !== 5400000) {
      throw new Error(`Unsupported drawing effects: reflection direction ${reflection.direction} is not expressible; only straight-below (5400000) is modeled`)
    }
  }
  if (attrs.blur !== undefined) {
    const blur = attrs.blur as Record<string, unknown> | null
    if (!blur || typeof blur !== 'object' || Array.isArray(blur) ||
      Object.keys(blur).some(key => key !== 'radiusEmu') || !isBoundedRadius(blur.radiusEmu)) {
      throw new Error('Unsupported drawing effects: a:blur requires a bounded radius')
    }
  }
  if (!['glow', 'outerShadow', 'innerShadow', 'softEdge', 'reflection', 'blur'].some(key => attrs[key] !== undefined)) {
    throw new Error('Unsupported drawing effects cannot be previewed')
  }
  return value as WordDrawingEffectsPreviewModel
}

// ─── CSS projection ──────────────────────────────────────────────────────────

const rgba = (color: WordPreviewEffectColor): string => {
  const hex = 'scrgb' in color ? scrgbToSrgbHex(color.scrgb) : color.hex
  const channels = [0, 2, 4].map(offset => parseInt(hex.slice(offset, offset + 2), 16))
  return `rgba(${channels.join(',')},${(color.alpha ?? 100000) / 100000})`
}
const decimal = (value: number): string => String(Math.round(value * 1000) / 1000)
/** Maximum CSS filter terms one drawing may project (bounds the style string). */
const MAX_FILTERS = 8
/** Maximum projected CSS style string length. */
const MAX_LENGTH = 1024

const shadowOffset = (shadow: WordPreviewShadow): { x: string; y: string; blur: string } => {
  const radians = shadow.direction / 60000 * Math.PI / 180
  const distance = shadow.distanceEmu / EMU_PER_PIXEL
  return {
    x: decimal(Math.cos(radians) * distance),
    y: decimal(Math.sin(radians) * distance),
    blur: decimal(shadow.blurRadiusEmu / EMU_PER_PIXEL / 2)
  }
}

/**
 * Bounded browser rendering, not a claim of Word's blur-kernel parity. CSS
 * filters approximate `a:effectLst`: `drop-shadow` has no spread/scale term,
 * `a:softEdge` maps to a bounded whole-element blur (CSS cannot feather only
 * edges), `a:innerShdw` maps to an inset `box-shadow` (CSS cannot clip an
 * inner shadow to alpha), and `a:reflection` maps to `-webkit-box-reflect`
 * straight below. Word's shadow scaling, non-centered alignment and 3-D/DAG/
 * blip effects are not modeled and refuse instead of being interpolated.
 * Consumers must label this projection as an approximation (see
 * {@link wordDrawingEffectsFidelity}) rather than treating it as fidelity
 * evidence.
 */
export const WORD_DRAWING_EFFECTS_APPROXIMATION =
  'CSS filter/box-shadow/box-reflect approximation of a:effectLst; not Word blur-kernel parity'

/** Explicit fidelity contract for consumers that display projected effects. */
export function wordDrawingEffectsFidelity(): { mode: 'approximate-browser-filter'; note: string } {
  return { mode: 'approximate-browser-filter', note: WORD_DRAWING_EFFECTS_APPROXIMATION }
}

/** Model-only effects never acquire authority from parsed HTML attributes. */
export function wordDrawingEffectsPreview(value: unknown): string {
  if (value === null || value === undefined) return ''
  const effects = assertWordDrawingEffectsPreviewModel(value)
  const filters: string[] = []
  const declarations: string[] = []
  // Fully transparent effects render nothing in Word; projecting a filter
  // would only tint neighbouring pixels.
  if (effects.glow && (effects.glow.color.alpha ?? 100000) > 0 && effects.glow.radiusEmu > 0) {
    filters.push(`drop-shadow(0px 0px ${decimal(effects.glow.radiusEmu / EMU_PER_PIXEL / 2)}px ${rgba(effects.glow.color)})`)
  }
  if (effects.outerShadow) {
    const shadow = effects.outerShadow
    // A zero-distance zero-blur shadow is a no-op (and zero-radius geometry
    // must never be projected as a visible blur).
    if ((shadow.color.alpha ?? 100000) > 0 && !(shadow.distanceEmu === 0 && shadow.blurRadiusEmu === 0)) {
      const { x, y, blur } = shadowOffset(shadow)
      filters.push(`drop-shadow(${x}px ${y}px ${blur}px ${rgba(shadow.color)})`)
    }
  }
  if (effects.softEdge && effects.softEdge.radiusEmu > 0) {
    // CSS cannot feather only the silhouette; a bounded quarter-radius blur is
    // the deterministic approximation (see the fidelity note).
    filters.push(`blur(${decimal(effects.softEdge.radiusEmu / EMU_PER_PIXEL / 4)}px)`)
  }
  if (effects.blur && effects.blur.radiusEmu > 0) {
    filters.push(`blur(${decimal(effects.blur.radiusEmu / EMU_PER_PIXEL)}px)`)
  }
  if (filters.length > MAX_FILTERS) throw new Error('Unsupported drawing effects exceed the filter budget')
  if (filters.length) declarations.push(`filter:${filters.join(' ')}`)
  if (effects.innerShadow) {
    const shadow = effects.innerShadow
    if ((shadow.color.alpha ?? 100000) > 0 && !(shadow.distanceEmu === 0 && shadow.blurRadiusEmu === 0)) {
      const { x, y, blur } = shadowOffset(shadow)
      declarations.push(`box-shadow:inset ${x}px ${y}px ${blur}px ${rgba(shadow.color)}`)
    }
  }
  if (effects.reflection) {
    const reflection = effects.reflection
    if (reflection.startAlpha > 0) {
      const distance = decimal(reflection.distanceEmu / EMU_PER_PIXEL)
      declarations.push(`-webkit-box-reflect:below ${distance}px linear-gradient(transparent, rgba(0,0,0,${decimal(reflection.startAlpha / 100000)}))`)
    }
  }
  const style = declarations.join(';')
  if (style.length > MAX_LENGTH) throw new Error('Unsupported drawing effects exceed the style budget')
  return style
}
