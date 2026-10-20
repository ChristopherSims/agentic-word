/**
 * Bounded anchored-drawing placement controls (track 4). Presentational
 * only: the parent applies authored values through canonical editor
 * transactions; native publication validates them against source XML. Editable surface:
 * - polygon-free wrap modes (none / square / topAndBottom), wrap side
 *   selection, behindDoc, wrap distances and effect extents → emitted as a
 *   validated `WordAnchorEdit`;
 * - authored tight/through wrap polygons (bounded point count, bounded EMU
 *   coordinates, explicit closure) and the bounded visual effects subset
 *   (outer shadow, glow: hex color / opacity / radius / blur / distance /
 *   direction) → emitted as a validated `WordAnchoredStructuralEdit`.
 * Captured `wordAnchorGeometry` stays read-only; unknown effect XML is
 * preserved and refuses edits in the main-process adapter. Every emission is
 * validated against the shared contracts before `onApply` is called.
 */
import { useState } from 'react'
import {
  isWordAnchorEdit, wordAnchorSafeWraps, wordWrapTexts, emuToPixels, pixelsToEmu,
  MAX_WRAP_DISTANCE_EMU, MAX_EFFECT_EXTENT_EMU,
  type WordAnchorEdit, type WordAnchorSafeWrap, type WordWrapText
} from '../../shared/ooxml-complex-content'
import {
  isWordAnchoredStructuralEdit, isWordWrapPolygonAuthored, isWordDrawingEffects,
  MAX_AUTHORED_POLYGON_POINTS, MAX_EFFECT_DIRECTION,
  type WordAnchoredStructuralEdit, type WordAuthoredPolygonWrap,
  type WordDrawingEffects, type WordWrapPolygonAuthored
} from '../../shared/ooxml-anchored-drawings'

export interface AnchoredDrawingControlsProps {
  wrap: WordAnchorSafeWrap
  behindDoc: boolean
  wrapText: WordWrapText
  /** Wrap distances in pixels (converted to bounded EMU on apply). */
  distance: { top: number; bottom: number; left: number; right: number }
  /** Effect extents in pixels (may be negative). */
  effectExtent: { left: number; top: number; right: number; bottom: number }
  /** Authored polygon wrap currently on the node (null = polygon-free). */
  polygon?: WordAuthoredPolygonWrap | null
  /** Captured polygons are kept verbatim unless explicitly replaced/cleared. */
  capturedPolygonWrap?: 'tight' | 'through'
  /** Bounded visual effects currently on the node (null = none). */
  effects?: WordDrawingEffects | null
  disabled?: boolean
  onApply: (edit: WordAnchorEdit, structural?: WordAnchoredStructuralEdit) => void
}

const DISTANCE_PX_LIMIT = emuToPixels(MAX_WRAP_DISTANCE_EMU)
const EXTENT_PX_LIMIT = emuToPixels(MAX_EFFECT_EXTENT_EMU)

const rowStyle: Record<string, string | number> = { display: 'flex', gap: 8, alignItems: 'center', marginBottom: 6 }
const inputStyle = { width: 64 } as const

const pointsToText = (polygon: WordWrapPolygonAuthored): string =>
  polygon.points.map(point => `${point.x},${point.y}`).join('\n')

const parsePoints = (text: string): Array<{ x: number; y: number }> | null => {
  const points: Array<{ x: number; y: number }> = []
  for (const line of text.split('\n')) {
    const trimmed = line.trim()
    if (!trimmed) continue
    const match = trimmed.match(/^(-?\d+)\s*,\s*(-?\d+)$/)
    if (!match) return null
    points.push({ x: Number(match[1]), y: Number(match[2]) })
  }
  return points.length ? points : null
}

export function AnchoredDrawingControls(props: AnchoredDrawingControlsProps) {
  const [wrap, setWrap] = useState<WordAnchorSafeWrap>(props.wrap)
  const [keepCapturedPolygon, setKeepCapturedPolygon] = useState(!!props.capturedPolygonWrap)
  const [behindDoc, setBehindDoc] = useState(props.behindDoc)
  const [wrapText, setWrapText] = useState<WordWrapText>(props.wrapText)
  const [distance, setDistance] = useState({ ...props.distance })
  const [effectExtent, setEffectExtent] = useState({ ...props.effectExtent })
  // Authored polygon wrap state (tight/through live here, not in `wrap`).
  const [polygonMode, setPolygonMode] = useState<'' | 'tight' | 'through'>(props.polygon?.wrap ?? '')
  const [polygonWrapText, setPolygonWrapText] = useState<WordWrapText>(props.polygon?.wrapText ?? 'bothSides')
  const [polygonSpace, setPolygonSpace] = useState({
    width: props.polygon?.polygon.width ?? 0,
    height: props.polygon?.polygon.height ?? 0
  })
  const [polygonText, setPolygonText] = useState(props.polygon ? pointsToText(props.polygon.polygon) : '')
  // Bounded effects state.
  const [glowOn, setGlowOn] = useState(!!props.effects?.glow)
  const [glowColor, setGlowColor] = useState(props.effects?.glow?.color.hex ?? 'FFD700')
  const [glowOpacity, setGlowOpacity] = useState(
    props.effects?.glow?.color.alpha !== undefined ? props.effects.glow.color.alpha / 1000 : 100)
  const [glowRadius, setGlowRadius] = useState(
    props.effects?.glow ? emuToPixels(props.effects.glow.radiusEmu) : 5)
  const [shadowOn, setShadowOn] = useState(!!props.effects?.outerShadow)
  const [shadowColor, setShadowColor] = useState(props.effects?.outerShadow?.color.hex ?? '000000')
  const [shadowOpacity, setShadowOpacity] = useState(
    props.effects?.outerShadow?.color.alpha !== undefined ? props.effects.outerShadow.color.alpha / 1000 : 50)
  const [shadowBlur, setShadowBlur] = useState(
    props.effects?.outerShadow ? emuToPixels(props.effects.outerShadow.blurRadiusEmu) : 4)
  const [shadowDistance, setShadowDistance] = useState(
    props.effects?.outerShadow ? emuToPixels(props.effects.outerShadow.distanceEmu) : 3)
  const [shadowDirection, setShadowDirection] = useState(
    props.effects?.outerShadow ? Math.round(props.effects.outerShadow.direction / 60000) : 45)
  const [error, setError] = useState<string | null>(null)

  const bounded = (value: number, limit: number) => Number.isInteger(value) && Math.abs(value) <= limit
  const percent = (value: number) => Number.isFinite(value) && value >= 0 && value <= 100
  const hex = /^[0-9a-fA-F]{6}$/

  const buildStructural = (): WordAnchoredStructuralEdit | undefined | 'invalid' => {
    const edit: WordAnchoredStructuralEdit = { version: 1 }
    // Polygon wrap authoring.
    if (polygonMode) {
      const points = parsePoints(polygonText)
      if (!points) {
        setError('Polygon points must be one "x,y" EMU pair per line')
        return 'invalid'
      }
      const polygon: WordWrapPolygonAuthored = {
        width: polygonSpace.width, height: polygonSpace.height, points
      }
      if (points.length > MAX_AUTHORED_POLYGON_POINTS) {
        setError(`Polygon exceeds the ${MAX_AUTHORED_POLYGON_POINTS} point budget`)
        return 'invalid'
      }
      if (!isWordWrapPolygonAuthored(polygon)) {
        setError('Polygon must have 4..64 bounded points and be explicitly closed (repeat the first point last)')
        return 'invalid'
      }
      edit.wrap = polygonMode
      edit.wrapText = polygonWrapText
      edit.polygon = polygon
    } else if (props.polygon) {
      // Clearing an authored polygon: explicit downgrade to a safe wrap.
      edit.wrap = wrap
      edit.polygon = null
    }
    // Bounded effects.
    const effects: WordDrawingEffects = { version: 1 }
    if (glowOn) {
      if (!hex.test(glowColor) || !percent(glowOpacity) || !bounded(glowRadius, EXTENT_PX_LIMIT)) {
        setError('Glow requires a hex color, 0..100% opacity and a bounded radius')
        return 'invalid'
      }
      effects.glow = { color: { hex: glowColor, alpha: Math.round(glowOpacity * 1000) },
        radiusEmu: pixelsToEmu(glowRadius) }
    }
    if (shadowOn) {
      const direction = Math.round(shadowDirection * 60000)
      if (!hex.test(shadowColor) || !percent(shadowOpacity) || !bounded(shadowBlur, EXTENT_PX_LIMIT) ||
        !bounded(shadowDistance, EXTENT_PX_LIMIT) || direction < 0 || direction > MAX_EFFECT_DIRECTION) {
        setError('Shadow requires a hex color, 0..100% opacity, bounded blur/distance and 0..360° direction')
        return 'invalid'
      }
      effects.outerShadow = { color: { hex: shadowColor, alpha: Math.round(shadowOpacity * 1000) },
        blurRadiusEmu: pixelsToEmu(shadowBlur), distanceEmu: pixelsToEmu(shadowDistance), direction }
    }
    const nextEffects = glowOn || shadowOn ? effects : null
    if (JSON.stringify(nextEffects) !== JSON.stringify(props.effects ?? null)) edit.effects = nextEffects
    if (edit.wrap === undefined && edit.polygon === undefined && edit.effects === undefined) return undefined
    if (!isWordAnchoredStructuralEdit(edit)) {
      setError('The polygon/effect edit is outside the supported Word drawing surface')
      return 'invalid'
    }
    return edit
  }

  const apply = () => {
    const edit: WordAnchorEdit = { version: 1 }
    if (!keepCapturedPolygon && (wrap !== props.wrap || props.capturedPolygonWrap)) edit.wrap = wrap
    if (behindDoc !== props.behindDoc) edit.behindDoc = behindDoc
    if (wrap === 'square' && wrapText !== props.wrapText) edit.wrapText = wrapText
    const distanceEdit: Record<string, number> = {}
    for (const side of ['top', 'bottom', 'left', 'right'] as const) {
      const value = distance[side]
      if (!bounded(value, DISTANCE_PX_LIMIT)) {
        setError(`Wrap distance ${side} must be an integer within ±${DISTANCE_PX_LIMIT}px`)
        return
      }
      if (value !== props.distance[side]) distanceEdit[side] = pixelsToEmu(value)
    }
    if (Object.keys(distanceEdit).length) edit.distance = distanceEdit
    const extentEdit: Record<string, number> = {}
    for (const side of ['left', 'top', 'right', 'bottom'] as const) {
      const value = effectExtent[side]
      if (!bounded(value, EXTENT_PX_LIMIT)) {
        setError(`Effect extent ${side} must be an integer within ±${EXTENT_PX_LIMIT}px`)
        return
      }
      if (value !== props.effectExtent[side]) extentEdit[side] = pixelsToEmu(value)
    }
    if (Object.keys(extentEdit).length) edit.effectExtent = extentEdit
    // The shared contracts are the final authority; the control never emits
    // anything it cannot validate.
    if (!isWordAnchorEdit(edit)) {
      setError('The placement edit is outside the supported Word anchor surface')
      return
    }
    const structural = buildStructural()
    if (structural === 'invalid') return
    setError(null)
    props.onApply(edit, structural)
  }

  const numberField = (label: string, value: number, set: (next: number) => void, title: string) => (
    <label key={title} style={rowStyle}>
      <span style={{ width: 110 }}>{label}</span>
      <input
        aria-label={title}
        style={inputStyle}
        type="number"
        step={1}
        disabled={props.disabled}
        value={Number.isNaN(value) ? '' : value}
        onChange={event => set(event.target.value === '' ? NaN : Math.round(Number(event.target.value)))}
      />
    </label>
  )

  return (
    <section aria-label="Anchored drawing placement" style={{ fontSize: 13 }}>
      {props.capturedPolygonWrap && <label style={rowStyle}>
        <input type="checkbox" aria-label="Keep captured polygon wrapping" checked={keepCapturedPolygon}
          disabled={props.disabled} onChange={event => setKeepCapturedPolygon(event.target.checked)} />
        Keep captured {props.capturedPolygonWrap} wrapping (source polygon stays read-only)
      </label>}
      <label style={rowStyle}>
        <span style={{ width: 110 }}>Wrap mode</span>
        <select
          aria-label="Wrap mode"
          disabled={props.disabled || !!polygonMode || keepCapturedPolygon}
          value={wrap}
          onChange={event => setWrap(event.target.value as WordAnchorSafeWrap)}
        >
          {wordAnchorSafeWraps.map(mode => <option key={mode} value={mode}>{mode}</option>)}
        </select>
      </label>
      {wrap === 'square' && !polygonMode && (
        <label style={rowStyle}>
          <span style={{ width: 110 }}>Wrap side</span>
          <select
            aria-label="Wrap side"
            disabled={props.disabled}
            value={wrapText}
            onChange={event => setWrapText(event.target.value as WordWrapText)}
          >
            {wordWrapTexts.map(side => <option key={side} value={side}>{side}</option>)}
          </select>
        </label>
      )}
      <label style={rowStyle}>
        <span style={{ width: 110 }}>Behind text</span>
        <input
          aria-label="Behind text"
          type="checkbox"
          disabled={props.disabled}
          checked={behindDoc}
          onChange={event => setBehindDoc(event.target.checked)}
        />
      </label>
      <fieldset style={{ border: '1px solid #ccc', marginBottom: 6 }}>
        <legend>Wrap polygon (tight/through)</legend>
        <label style={rowStyle}>
          <span style={{ width: 110 }}>Polygon wrap</span>
          <select
            aria-label="Polygon wrap mode"
            disabled={props.disabled}
            value={polygonMode}
            onChange={event => setPolygonMode(event.target.value as '' | 'tight' | 'through')}
          >
            <option value="">off (polygon-free)</option>
            <option value="tight">tight</option>
            <option value="through">through</option>
          </select>
        </label>
        {polygonMode && (
          <>
            <label style={rowStyle}>
              <span style={{ width: 110 }}>Polygon wrap side</span>
              <select
                aria-label="Polygon wrap side"
                disabled={props.disabled}
                value={polygonWrapText}
                onChange={event => setPolygonWrapText(event.target.value as WordWrapText)}
              >
                {wordWrapTexts.map(side => <option key={side} value={side}>{side}</option>)}
              </select>
            </label>
            {numberField('Space width (EMU)', polygonSpace.width,
              next => setPolygonSpace({ ...polygonSpace, width: next }), 'polygon-width')}
            {numberField('Space height (EMU)', polygonSpace.height,
              next => setPolygonSpace({ ...polygonSpace, height: next }), 'polygon-height')}
            <label style={rowStyle}>
              <span style={{ width: 110 }}>Points (x,y EMU)</span>
              <textarea
                aria-label="Polygon points"
                rows={Math.min(8, Math.max(4, polygonText.split('\n').length))}
                style={{ fontFamily: 'monospace', width: 180 }}
                disabled={props.disabled}
                value={polygonText}
                onChange={event => setPolygonText(event.target.value)}
              />
            </label>
            <p style={{ margin: '2px 0', color: '#666' }}>
              Closed outline: repeat the first point last; ≤{MAX_AUTHORED_POLYGON_POINTS} points.
            </p>
          </>
        )}
      </fieldset>
      <fieldset style={{ border: '1px solid #ccc', marginBottom: 6 }}>
        <legend>Visual effects</legend>
        <label style={rowStyle}>
          <span style={{ width: 110 }}>Glow</span>
          <input aria-label="Glow enabled" type="checkbox" disabled={props.disabled}
            checked={glowOn} onChange={event => setGlowOn(event.target.checked)} />
        </label>
        {glowOn && (
          <>
            <label style={rowStyle}>
              <span style={{ width: 110 }}>Glow color</span>
              <input aria-label="Glow color" style={inputStyle} disabled={props.disabled}
                value={glowColor} onChange={event => setGlowColor(event.target.value)} />
            </label>
            {numberField('Glow opacity %', glowOpacity, setGlowOpacity, 'glow-opacity')}
            {numberField('Glow radius px', glowRadius, setGlowRadius, 'glow-radius')}
          </>
        )}
        <label style={rowStyle}>
          <span style={{ width: 110 }}>Outer shadow</span>
          <input aria-label="Shadow enabled" type="checkbox" disabled={props.disabled}
            checked={shadowOn} onChange={event => setShadowOn(event.target.checked)} />
        </label>
        {shadowOn && (
          <>
            <label style={rowStyle}>
              <span style={{ width: 110 }}>Shadow color</span>
              <input aria-label="Shadow color" style={inputStyle} disabled={props.disabled}
                value={shadowColor} onChange={event => setShadowColor(event.target.value)} />
            </label>
            {numberField('Shadow opacity %', shadowOpacity, setShadowOpacity, 'shadow-opacity')}
            {numberField('Shadow blur px', shadowBlur, setShadowBlur, 'shadow-blur')}
            {numberField('Shadow distance px', shadowDistance, setShadowDistance, 'shadow-distance')}
            {numberField('Shadow direction °', shadowDirection, setShadowDirection, 'shadow-direction')}
          </>
        )}
      </fieldset>
      <fieldset style={{ border: '1px solid #ccc', marginBottom: 6 }}>
        <legend>Wrap distances (px)</legend>
        {(['top', 'bottom', 'left', 'right'] as const).map(side =>
          numberField(side, distance[side], next => setDistance({ ...distance, [side]: next }), `distance-${side}`))}
      </fieldset>
      <fieldset style={{ border: '1px solid #ccc', marginBottom: 6 }}>
        <legend>Effect extents (px)</legend>
        {(['left', 'top', 'right', 'bottom'] as const).map(side =>
          numberField(side, effectExtent[side], next => setEffectExtent({ ...effectExtent, [side]: next }), `extent-${side}`))}
      </fieldset>
      {error && <p role="alert" style={{ color: '#b00020' }}>{error}</p>}
      <button type="button" disabled={props.disabled} onClick={apply}>Apply placement</button>
    </section>
  )
}
