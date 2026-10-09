import { attribute, children, name, namespace, WORD_NAMESPACES, escapeXml, type XmlNode } from './xml'
import type { RunMark } from './run-format'
import { WORD_HIGHLIGHT_PALETTE, isWordHighlightToken, type WordHighlightToken } from '../../shared/ooxml-run-highlight'

/**
 * Native Word run highlighting adapter.
 *
 * Word stores two overlapping run background mechanisms:
 * - `w:highlight/@w:val`: a 16-color named palette (plus `none`).
 * - `w:shd`: RGB cell/character shading. Only flat fills (`w:val` absent,
 *   `clear` or `nil`) with a 6-digit `w:fill` and no theme controls are modeled.
 *
 * Precedence matches Word: a palette highlight is displayed over run shading,
 * so import prefers `w:highlight` when both are present. The canonical
 * representation is the existing TipTap `highlight` mark whose `color` attr is
 * either a palette token (round-trips to `w:highlight`) or a `#RRGGBB` hex
 * value (round-trips to flat `w:shd`). Pattern fills, theme fills and unknown
 * palette tokens are preserved but never silently replaced: requesting an edit
 * on such a run fails closed.
 */

export { WORD_HIGHLIGHT_PALETTE, type WordHighlightToken }

const isToken = (value: string): value is WordHighlightToken =>
  Object.prototype.hasOwnProperty.call(WORD_HIGHLIGHT_PALETTE, value)

function runProperties(run: XmlNode): XmlNode | undefined {
  return children(run).find(child => name(child) === 'w:rPr')
}

export function importRunHighlight(run: XmlNode): RunMark[] {
  const properties = runProperties(run)
  if (!properties) return []
  const highlight = children(properties).find(child => name(child) === 'w:highlight')
  const token = highlight && attribute(highlight, 'val')
  // Word draws a palette highlight over shading; unknown tokens stay unmodeled
  // so a later edit refuses instead of clobbering an unrepresentable value.
  if (highlight && token) {
    if (isToken(token)) return [{ type: 'highlight', attrs: { color: token } }]
    return []
  }
  const shading = children(properties).find(child => name(child) === 'w:shd')
  if (!shading) return []
  const pattern = attribute(shading, 'val')
  if ((pattern && !['clear', 'nil'].includes(pattern)) || attribute(shading, 'themeFill')) return []
  const fill = attribute(shading, 'fill')
  if (fill && /^[0-9a-f]{6}$/i.test(fill)) return [{ type: 'highlight', attrs: { color: '#' + fill.toUpperCase() } }]
  return []
}

/** Normalize the canonical highlight mark to one palette token or `#RRGGBB`. */
export function normalizedHighlight(marks: RunMark[]): { color: string | null } {
  const attrs = marks.find(mark => mark.type === 'highlight')?.attrs
  const value = attrs?.color
  if (isWordHighlightToken(attrs?.wordPalette) && typeof value === 'string' &&
    value.toUpperCase() === '#' + WORD_HIGHLIGHT_PALETTE[attrs.wordPalette]) return { color: attrs.wordPalette }
  if (value == null) return { color: null }
  if (typeof value === 'string' && isToken(value)) return { color: value }
  if (typeof value !== 'string' || value.length > 32) throw new Error('Unsupported Word highlight color')
  const hex = value.replace(/^#/, '')
  if (/^(?:[0-9a-f]{3}|[0-9a-f]{6})$/i.test(hex)) {
    return { color: '#' + (hex.length === 3 ? hex.split('').map(char => char + char).join('') : hex).toUpperCase() }
  }
  throw new Error('Unsupported Word highlight color')
}

function safeOriginal(element: XmlNode, controlled: string[]): { retained: string; removable: boolean } {
  if (children(element).some(child => !(child.type === 'text' && !child.data.trim()))) {
    throw new Error('Unsupported nonempty Word run formatting property')
  }
  if (namespace(element, 'w') && !WORD_NAMESPACES.has(namespace(element, 'w')!)) {
    throw new Error('Conflicting Word run formatting namespace alias')
  }
  const attrs = 'attribs' in element ? Object.entries(element.attribs).filter(([key]) => {
    const pieces = key.split(':')
    return pieces.length !== 2 || !WORD_NAMESPACES.has(namespace(element, pieces[0]) || '') || !controlled.includes(pieces[1])
  }) : []
  return {
    retained: attrs.map(([key, value]) => ` ${key}="${escapeXml(value)}"`).join(''),
    removable: !attrs.some(([key]) => key !== 'xmlns' && !key.startsWith('xmlns:'))
  }
}

/**
 * Compute the `w:highlight`/`w:shd` rewrite for a run whose highlight mark
 * changed. Callers merge `tags` into their retained-property filter exactly
 * like `styleChanges`. Unchanged marks produce no tags and no output, so
 * historical models that never represented highlighting keep exact bytes.
 */
export function highlightChanges(marks: RunMark[], sourceRun: XmlNode | undefined): {
  tags: string[]; added: string
} {
  const next = normalizedHighlight(marks)
  const before = normalizedHighlight(sourceRun ? importRunHighlight(sourceRun) : [])
  if (next.color === before.color) return { tags: [], added: '' }
  const properties = sourceRun && runProperties(sourceRun)
  const highlights = properties ? children(properties).filter(child => name(child) === 'w:highlight') : []
  const shadings = properties ? children(properties).filter(child => name(child) === 'w:shd') : []
  if (highlights.length > 1 || shadings.length > 1) throw new Error('Duplicate Word run formatting property')
  const highlight = highlights[0], shading = shadings[0]
  if (highlight) {
    const token = attribute(highlight, 'val')
    if (token && !isToken(token) && token !== 'none') throw new Error('Unsupported Word highlight palette token')
  }
  if (shading) {
    const pattern = attribute(shading, 'val')
    if (pattern && !['clear', 'nil'].includes(pattern)) throw new Error('Word pattern shading requires an adapter')
    if (['themeColor', 'themeFill', 'themeFillTint', 'themeFillShade'].some(key => attribute(shading, key) !== undefined)) {
      throw new Error('Word theme shading requires an adapter')
    }
  }
  const originalHighlight = highlight ? safeOriginal(highlight, ['val']) : { retained: '', removable: true }
  const originalShading = shading ? safeOriginal(shading, ['val', 'color', 'fill']) : { retained: '', removable: true }
  const checkRemovable = (removable: boolean) => {
    if (!removable) throw new Error('Removing extended Word run formatting requires an adapter')
  }
  let added = ''
  if (next.color && isToken(next.color)) {
    if (shading) checkRemovable(originalShading.removable)
    added = `<w:highlight${originalHighlight.retained} w:val="${next.color}"/>`
  } else if (next.color) {
    if (highlight) checkRemovable(originalHighlight.removable)
    added = `<w:shd${originalShading.retained} w:val="clear" w:color="auto" w:fill="${next.color.slice(1)}"/>`
  } else {
    if (highlight) checkRemovable(originalHighlight.removable)
    if (shading) checkRemovable(originalShading.removable)
  }
  return { tags: ['w:highlight', 'w:shd'], added }
}
