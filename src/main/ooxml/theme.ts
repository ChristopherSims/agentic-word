import { posix } from 'path'
import { children, parseXml, type XmlNode } from './xml'
import type { OoxmlZipPart } from '../ooxml-zip'

/**
 * OOXML theme (DrawingML) resolution. Themes are read-only reference data for
 * style/run property resolution; this adapter never modifies theme parts and
 * never treats an unreferenced conventional path as authority.
 */

const DRAWING_NAMESPACES = new Set([
  'http://schemas.openxmlformats.org/drawingml/2006/main',
  'http://purl.oclc.org/ooxml/drawingml/main'
])
const PACKAGE_REL_NS = 'http://schemas.openxmlformats.org/package/2006/relationships'

export interface OoxmlTheme {
  /** Resolved package part name (relationship-bound). */
  partName: string
  /** Color scheme slots: dk1, lt1, dk2, lt2, accent1..accent6, hlink, folHlink. */
  colors: Record<string, string>
  fonts: { major?: { latin?: string; ea?: string; cs?: string }; minor?: { latin?: string; ea?: string; cs?: string } }
}

const localName = (node: XmlNode): string => ('name' in node ? node.name.split(':').pop()! : '')
function drawingNamespace(node: XmlNode): string | undefined {
  let current: XmlNode | null = node
  while (current) {
    if ('attribs' in current) {
      for (const [key, value] of Object.entries(current.attribs)) {
        if ((key === 'xmlns' || key.startsWith('xmlns:')) && DRAWING_NAMESPACES.has(value)) return value
      }
    }
    current = current.parent as XmlNode | null
  }
  return undefined
}
const drawingChildren = (node: XmlNode, local: string): XmlNode[] =>
  children(node).filter(child => localName(child) === local && !!drawingNamespace(child))
const drawingAttribute = (node: XmlNode, local: string): string | undefined =>
  'attribs' in node ? Object.entries(node.attribs).find(([key]) => key.split(':').pop() === local)?.[1] : undefined

/** Resolve the theme part through the main document relationships, never by filename convention. */
export function resolveThemePartName(parts: OoxmlZipPart[]): string | null {
  const relations = parts.find(part => part.name === 'word/_rels/document.xml.rels')
  if (!relations) return null
  const parsed = parseXml(relations.data.toString('utf8'))
  const roots = parsed.children.filter(node => node.type === 'tag')
  if (roots.length !== 1) throw new Error('Invalid Word relationship root')
  const matches = children(roots[0]).filter(node => 'attribs' in node &&
    typeof node.attribs.Type === 'string' && node.attribs.Type.endsWith('/theme'))
  if (matches.length > 1) throw new Error('Ambiguous Word theme relationships')
  if (!matches.length) return null
  const relationship = matches[0]
  if (!('attribs' in relationship)) throw new Error('Invalid Word theme relationship')
  if (relationship.attribs.TargetMode === 'External') throw new Error('External Word themes are never resolved')
  const target = relationship.attribs.Target
  if (!target || /\\|[?#%]|^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(target) || /[\u0000-\u0020]/.test(target)) throw new Error('Unsafe Word theme target')
  const filename = posix.normalize(target.startsWith('/') ? target.slice(1) : posix.join('word', target))
  if (filename === '..' || filename.startsWith('../')) throw new Error('Unsafe Word theme target')
  if (!parts.some(part => part.name === filename)) throw new Error('Word theme relationship target missing')
  return filename
}

/** Parse a captured theme part; returns null when no theme is related. */
export function readTheme(parts: OoxmlZipPart[]): OoxmlTheme | null {
  const partName = resolveThemePartName(parts)
  if (!partName) return null
  const part = parts.find(part => part.name === partName)!
  const parsed = parseXml(part.data.toString('utf8'))
  const roots = parsed.children.filter(node => node.type === 'tag')
  if (roots.length !== 1 || localName(roots[0]) !== 'theme' || !drawingNamespace(roots[0])) {
    throw new Error('Unsupported Word theme root')
  }
  const elements = drawingChildren(roots[0], 'themeElements')
  if (elements.length !== 1) throw new Error('Word theme elements missing')
  const colors: Record<string, string> = {}
  const schemes = drawingChildren(elements[0], 'clrScheme')
  if (schemes.length > 1) throw new Error('Duplicate Word theme color scheme')
  for (const slot of schemes.length ? children(schemes[0]) : []) {
    const local = localName(slot)
    if (!['dk1', 'lt1', 'dk2', 'lt2', 'accent1', 'accent2', 'accent3', 'accent4', 'accent5', 'accent6',
      'hlink', 'folHlink'].includes(local)) continue
    const srgb = drawingChildren(slot, 'srgbClr')[0]
    const system = drawingChildren(slot, 'sysClr')[0]
    const value = srgb && drawingAttribute(srgb, 'val') || system && drawingAttribute(system, 'lastClr')
    if (value && /^[a-f0-9]{6}$/i.test(value)) colors[local] = value.toUpperCase()
  }
  const fonts: OoxmlTheme['fonts'] = {}
  const fontSchemes = drawingChildren(elements[0], 'fontScheme')
  if (fontSchemes.length > 1) throw new Error('Duplicate Word theme font scheme')
  for (const [local, key] of [['majorFont', 'major'], ['minorFont', 'minor']] as const) {
    const font = fontSchemes.length ? drawingChildren(fontSchemes[0], local)[0] : undefined
    if (!font) continue
    const latin = drawingChildren(font, 'latin')[0]
    fonts[key] = {
      latin: latin ? drawingAttribute(latin, 'typeface') || undefined : undefined,
      ea: drawingAttribute(font, 'ea') || undefined,
      cs: drawingAttribute(font, 'cs') || undefined
    }
  }
  return { partName, colors, fonts }
}

/** OOXML themeColor names to color-scheme slots. */
const COLOR_SLOTS: Record<string, string> = {
  dark1: 'dk1', light1: 'lt1', dark2: 'dk2', light2: 'lt2',
  text1: 'dk1', background1: 'lt1', text2: 'dk2', background2: 'lt2',
  accent1: 'accent1', accent2: 'accent2', accent3: 'accent3',
  accent4: 'accent4', accent5: 'accent5', accent6: 'accent6',
  hyperlink: 'hlink', followedHyperlink: 'folHlink'
}

const clampChannel = (value: number) => Math.max(0, Math.min(255, Math.round(value)))

/**
 * Resolve a theme color reference to a hex RGB value, applying the OOXML
 * `themeTint` (towards white) / `themeShade` (towards black) luminance
 * transforms. Unknown color names refuse rather than inventing a color.
 */
export function resolveThemeColor(theme: OoxmlTheme, colorName: string, tint?: string, shade?: string): string {
  const slot = COLOR_SLOTS[colorName]
  const base = slot && theme.colors[slot]
  if (!base) throw new Error(`Unresolved Word theme color: ${colorName}`)
  const fraction = (value: string | undefined): number | null => {
    if (value === undefined) return null
    // w:themeTint/w:themeShade are hex fractions in 1/255 increments.
    if (!/^[a-fA-F0-9]{1,2}$/.test(value)) throw new Error('Invalid Word theme tint or shade')
    return parseInt(value, 16) / 255
  }
  const tintFraction = fraction(tint), shadeFraction = fraction(shade)
  if (tintFraction !== null && shadeFraction !== null) throw new Error('Conflicting Word theme tint and shade')
  return [0, 2, 4].map(index => {
    const channel = parseInt(base.slice(index, index + 2), 16)
    const resolved = tintFraction !== null ? channel + (255 - channel) * tintFraction :
      shadeFraction !== null ? channel * shadeFraction : channel
    return clampChannel(resolved).toString(16).padStart(2, '0').toUpperCase()
  }).join('')
}

/**
 * Resolve an `rFonts` theme attribute (e.g. `majorAscii`, `minorHAnsi`) to a
 * concrete theme typeface. Unknown theme attributes or absent slots refuse.
 */
export function resolveThemeFont(theme: OoxmlTheme, themeAttribute: string): string | undefined {
  const match = themeAttribute.match(/^(major|minor)(Ascii|HAnsi|EastAsia|Bidi|Cs)$/)
  if (!match) throw new Error(`Unsupported Word theme font attribute: ${themeAttribute}`)
  const scheme = theme.fonts[match[1].toLowerCase() as 'major' | 'minor']
  if (!scheme) return undefined
  const kind = match[2]
  if (kind === 'EastAsia') return scheme.ea || scheme.latin
  if (kind === 'Bidi' || kind === 'Cs') return scheme.cs || scheme.latin
  return scheme.latin
}
