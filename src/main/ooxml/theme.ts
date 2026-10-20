import { posix } from 'path'
import { children, escapeXml, namespace, parseXml, type XmlNode } from './xml'
import type { OoxmlZipPart } from '../ooxml-zip'
import { isWordThemeColorTransformValue, WORD_THEME_COLOR_TRANSFORMS } from '../../shared/ooxml-style-authoring'

/**
 * OOXML theme (DrawingML) resolution and bounded authoring. Theme reads are
 * reference data for style/run property resolution and never treat an
 * unreferenced conventional path as authority; theme edits are conservative
 * bounded splices that preserve unknown DrawingML content byte-for-byte.
 */

const DRAWING_NAMESPACES = new Set([
  'http://schemas.openxmlformats.org/drawingml/2006/main',
  'http://purl.oclc.org/ooxml/drawingml/main'
])
const PACKAGE_REL_NS = 'http://schemas.openxmlformats.org/package/2006/relationships'

/**
 * The exact modeled subset of DrawingML palette-color transforms
 * (`EG_ColorTransform` in `CT_Color`), in application order. `tint`/`shade`/
 * `lumMod`/`lumOff` modulate HSL luminance; `sat`/`satMod`/`satOff` modify
 * HSL saturation; `alpha` is recorded metadata and
 * does not change the resolved RGB hex. All other DrawingML transforms are
 * preservation-only: a captured slot carrying one is omitted from `colors`
 * (so resolution refuses honestly) and rejects transform authoring.
 */
export const MODELED_COLOR_TRANSFORMS = WORD_THEME_COLOR_TRANSFORMS
export type ThemeColorTransformKind = (typeof MODELED_COLOR_TRANSFORMS)[number]
/** One modeled transform; integer thousandths, signed only for luminance/saturation offsets. */
export interface ThemeColorTransform {
  kind: ThemeColorTransformKind
  value: number
}

/** One resolved theme font collection (major or minor). */
export interface OoxmlThemeFontCollection {
  latin?: string
  ea?: string
  cs?: string
  /**
   * Supplemental script fonts (`a:font script="…" typeface="…"`): ISO 15924
   * script code → typeface. Absent when the collection carries no
   * supplemental entries (never an empty object, keeping the projection
   * JSON-stable).
   */
  supplemental?: Record<string, string>
}

export interface OoxmlTheme {
  /** Resolved package part name (relationship-bound). */
  partName: string
  /** Color scheme slots: dk1, lt1, dk2, lt2, accent1..accent6, hlink, folHlink. */
  colors: Record<string, string>
  /**
   * Modeled palette-color transforms per slot (application order), when the
   * captured choice carries any. Absent when no slot is transformed. Slots
   * whose captured transforms leave the modeled subset are omitted from
   * `colors` AND from this map, so nothing flattens them silently.
   */
  colorTransforms?: Record<string, ThemeColorTransform[]>
  fonts: { major?: OoxmlThemeFontCollection; minor?: OoxmlThemeFontCollection }
}

const localName = (node: XmlNode): string => ('name' in node ? node.name.split(':').pop()! : '')
function drawingNamespace(node: XmlNode): string | undefined {
  if (!('name' in node)) return undefined
  const prefix = node.name.includes(':') ? node.name.split(':')[0] : ''
  const uri = namespace(node, prefix)
  return uri && DRAWING_NAMESPACES.has(uri) ? uri : undefined
}
const drawingChildren = (node: XmlNode, local: string): XmlNode[] =>
  children(node).filter(child => localName(child) === local && !!drawingNamespace(child))
const drawingAttribute = (node: XmlNode, local: string): string | undefined =>
  'attribs' in node ? node.attribs[local] : undefined

/** Editing a transform must never discard extension attributes or content. */
function isModeledTransformNode(node: XmlNode): boolean {
  return !!drawingNamespace(node) && 'attribs' in node &&
    Object.keys(node.attribs).every(key => key === 'val' || key === 'xmlns' || key.startsWith('xmlns:')) &&
    children(node).every(child => child.type === 'text' && !child.data.trim())
}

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
  const colorTransforms: Record<string, ThemeColorTransform[]> = {}
  const schemes = drawingChildren(elements[0], 'clrScheme')
  if (schemes.length > 1) throw new Error('Duplicate Word theme color scheme')
  for (const slot of schemes.length ? children(schemes[0]) : []) {
    const local = localName(slot)
    if (!['dk1', 'lt1', 'dk2', 'lt2', 'accent1', 'accent2', 'accent3', 'accent4', 'accent5', 'accent6',
      'hlink', 'folHlink'].includes(local)) continue
    const srgb = drawingChildren(slot, 'srgbClr')[0]
    const system = drawingChildren(slot, 'sysClr')[0]
    const choice = srgb ?? system
    const value = srgb && drawingAttribute(srgb, 'val') || system && drawingAttribute(system, 'lastClr')
    if (!value || !/^[a-f0-9]{6}$/i.test(value)) continue
    // Transforms on the captured palette choice: the modeled subset is
    // projected (and applied by resolveThemeColor); anything else leaves the
    // slot unresolved rather than flattening unknown DrawingML content.
    const transformNodes = choice ? children(choice).filter(node => node.type === 'tag') : []
    if (transformNodes.some(node => !isModeledTransformNode(node) ||
      !MODELED_COLOR_TRANSFORMS.includes(localName(node) as ThemeColorTransformKind))) continue
    const transforms: ThemeColorTransform[] = []
    let malformed = false
    const seenKinds = new Set<string>()
    for (const node of transformNodes) {
      const kind = localName(node) as ThemeColorTransformKind
      const raw = drawingAttribute(node, 'val')
      if (seenKinds.has(kind) || raw === undefined || !/^-?\d+$/.test(raw) ||
        !isWordThemeColorTransformValue(kind, Number(raw)) ||
        children(node).some(child => child.type === 'tag')) {
        malformed = true
        break
      }
      seenKinds.add(kind)
      transforms.push({ kind, value: Number(raw) })
    }
    if (malformed) continue
    colors[local] = value.toUpperCase()
    if (transforms.length) colorTransforms[local] = transforms
  }
  const fonts: OoxmlTheme['fonts'] = {}
  const fontSchemes = drawingChildren(elements[0], 'fontScheme')
  if (fontSchemes.length > 1) throw new Error('Duplicate Word theme font scheme')
  // DrawingML font scripts are child elements (`a:latin`, `a:ea`, `a:cs`); the
  // reader also honours the legacy unqualified attributes some producers emit.
  const scriptTypeface = (font: XmlNode, script: string): string | undefined => {
    const matches = drawingChildren(font, script)
    if (matches.length > 1) throw new Error('Duplicate Word theme font script')
    if (matches.length) return drawingAttribute(matches[0], 'typeface') || undefined
    return drawingAttribute(font, script) || undefined
  }
  for (const [local, key] of [['majorFont', 'major'], ['minorFont', 'minor']] as const) {
    const font = fontSchemes.length ? drawingChildren(fontSchemes[0], local)[0] : undefined
    if (!font) continue
    // Omit absent scripts instead of writing `undefined` members: the parsed
    // theme is embedded in canonical source-derived projections, which reject
    // non-JSON values.
    const latin = scriptTypeface(font, 'latin'), ea = scriptTypeface(font, 'ea'), cs = scriptTypeface(font, 'cs')
    // Supplemental script fonts (`a:font script="…"`): a duplicate script code
    // is ambiguous and malformed entries are refused rather than flattened.
    const supplemental: Record<string, string> = {}
    for (const entry of drawingChildren(font, 'font')) {
      const script = drawingAttribute(entry, 'script')
      const typeface = drawingAttribute(entry, 'typeface')
      if (script === undefined || typeface === undefined || !SUPPLEMENTAL_SCRIPT.test(script)) {
        throw new Error('Malformed Word theme supplemental font')
      }
      if (supplemental[script] !== undefined) throw new Error(`Duplicate Word theme supplemental font script: ${script}`)
      supplemental[script] = typeface
    }
    fonts[key] = {
      ...(latin !== undefined ? { latin } : {}),
      ...(ea !== undefined ? { ea } : {}),
      ...(cs !== undefined ? { cs } : {}),
      ...(Object.keys(supplemental).length ? { supplemental } : {})
    }
  }
  return {
    partName, colors, fonts,
    ...(Object.keys(colorTransforms).length ? { colorTransforms } : {})
  }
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

// ─── Palette color transform resolution (modeled subset) ────────────────────

/** sRGB hex → HSL (h in degrees 0..360, s/l in 0..1). */
function hexToHsl(hex: string): { h: number; s: number; l: number } {
  const [r, g, b] = [0, 2, 4].map(index => parseInt(hex.slice(index, index + 2), 16) / 255)
  const max = Math.max(r, g, b), min = Math.min(r, g, b)
  const l = (max + min) / 2
  if (max === min) return { h: 0, s: 0, l }
  const d = max - min
  const s = l > 0.5 ? d / (2 - max - min) : d / (max + min)
  const h = max === r ? ((g - b) / d + (g < b ? 6 : 0)) * 60 : max === g ? ((b - r) / d + 2) * 60 : ((r - g) / d + 4) * 60
  return { h, s, l }
}

/** HSL → sRGB hex (uppercase). */
function hslToHex(h: number, s: number, l: number): string {
  const hue2rgb = (p: number, q: number, t: number): number => {
    let c = t
    if (c < 0) c += 1
    if (c > 1) c -= 1
    if (c < 1 / 6) return p + (q - p) * 6 * c
    if (c < 1 / 2) return q
    if (c < 2 / 3) return p + (q - p) * (2 / 3 - c) * 6
    return p
  }
  if (s === 0) return clampChannel(l * 255).toString(16).padStart(2, '0').toUpperCase().repeat(3)
  const q = l < 0.5 ? l * (1 + s) : l + s - l * s
  const p = 2 * l - q
  return [hue2rgb(p, q, h / 360 + 1 / 3), hue2rgb(p, q, h / 360), hue2rgb(p, q, h / 360 - 1 / 3)]
    .map(channel => clampChannel(channel * 255).toString(16).padStart(2, '0').toUpperCase()).join('')
}

/**
 * Apply the modeled DrawingML palette transforms (`tint`, `shade`, `lumMod`,
 * `lumOff`, `alpha`, `sat`, `satMod`, `satOff`) in captured application order.
 * Semantics (ECMA-376 `EG_ColorTransform`): `shade`/`lumMod` scale HSL
 * luminance (`lum' = lum · v`), `tint` lightens towards white
 * (`lum' = lum · v + (1 − v)`), `lumOff` offsets it (`lum' = lum + v`), each
 * clamped to [0,1] after every step; `alpha` is recorded metadata and does not
 * alter the resolved RGB hex. Unknown transform kinds never reach this
 * function (the reader and the authoring adapter refuse them).
 */
export function applyThemeColorTransforms(base: string, transforms: ThemeColorTransform[]): string {
  if (!/^[0-9a-fA-F]{6}$/.test(base)) throw new Error('Invalid Word theme color value')
  let { h, s, l } = hexToHsl(base.toUpperCase())
  for (const transform of transforms) {
    if (!MODELED_COLOR_TRANSFORMS.includes(transform.kind)) {
      throw new Error(`Unsupported Word theme color transform: ${transform.kind}`)
    }
    if (!isWordThemeColorTransformValue(transform.kind, transform.value)) {
      throw new Error('Invalid Word theme color transform value')
    }
    const v = transform.value / 100000
    switch (transform.kind) {
      case 'tint': l = l * v + (1 - v); break
      case 'shade':
      case 'lumMod': l = l * v; break
      case 'lumOff': l = l + v; break
      case 'sat': s = v; break
      case 'satMod': s *= v; break
      case 'satOff': s += v; break
      case 'alpha': break // metadata only; the resolved RGB hex is unchanged
    }
    l = Math.max(0, Math.min(1, l))
    s = Math.max(0, Math.min(1, s))
  }
  return hslToHex(h, s, l)
}

/**
 * Resolve a theme color reference to a hex RGB value, applying the OOXML
 * `themeTint` (towards white) / `themeShade` (towards black) luminance
 * transforms. Unknown color names refuse rather than inventing a color.
 */
export function resolveThemeColor(theme: OoxmlTheme, colorName: string, tint?: string, shade?: string): string {
  const slot = COLOR_SLOTS[colorName]
  const captured = slot ? theme.colors[slot] : undefined
  if (!slot || !captured) throw new Error(`Unresolved Word theme color: ${colorName}`)
  // Palette-level DrawingML transforms (modeled subset) apply to the slot
  // base BEFORE the WordprocessingML reference-level themeTint/themeShade.
  const slotTransforms = theme.colorTransforms?.[slot]
  const base = slotTransforms?.length ? applyThemeColorTransforms(captured, slotTransforms) : captured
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
/**
 * ISO 15924 script tags producers interchange for the same OpenType shaping
 * coverage: kana runs are tagged `Jpan` by some producers and `Hrkt`
 * (Katakana_Or_Hiragana) by others. Both resolve to the same supplemental
 * font; a theme carrying both with different typefaces is ambiguous and
 * refuses instead of picking one.
 */
const SUPPLEMENTAL_SCRIPT_ALIASES: Record<string, readonly string[]> = {
  Jpan: ['Jpan', 'Hrkt'],
  Hrkt: ['Hrkt', 'Jpan']
}
function resolveSupplementalScriptFont(scheme: OoxmlThemeFontCollection, script: string): string | undefined {
  const aliases = SUPPLEMENTAL_SCRIPT_ALIASES[script] ?? [script]
  const found = aliases.filter(alias => scheme.supplemental?.[alias] !== undefined)
  if (found.length > 1) {
    throw new Error(`Ambiguous Word theme supplemental font script: ${found.join('/')}`)
  }
  return found.length ? scheme.supplemental![found[0]] : undefined
}

export function resolveThemeFont(theme: OoxmlTheme, themeAttribute: string, script?: string): string | undefined {
  const match = themeAttribute.match(/^(major|minor)(Ascii|HAnsi|EastAsia|Bidi|Cs)$/)
  if (!match) throw new Error(`Unsupported Word theme font attribute: ${themeAttribute}`)
  const scheme = theme.fonts[match[1].toLowerCase() as 'major' | 'minor']
  if (!scheme) return undefined
  if (script === 'Hani' && Object.keys(scheme.supplemental ?? {}).some(key => ['Hans', 'Hant', 'Jpan', 'Hang'].includes(key))) {
    throw new Error('Han theme font selection requires a captured East Asian language')
  }
  if (script) {
    const supplemental = resolveSupplementalScriptFont(scheme, script)
    if (supplemental) return supplemental
  }
  const kind = match[2]
  if (kind === 'EastAsia') return scheme.ea || scheme.latin
  if (kind === 'Bidi' || kind === 'Cs') return scheme.cs || scheme.latin
  return scheme.latin
}

// ─── Bounded theme authoring ─────────────────────────────────────────────────

/** Color-scheme slots in schema order (DrawingML CT_ColorScheme). */
export const THEME_COLOR_SLOTS = ['dk1', 'lt1', 'dk2', 'lt2', 'accent1', 'accent2', 'accent3', 'accent4', 'accent5',
  'accent6', 'hlink', 'folHlink'] as const
export type ThemeColorSlot = (typeof THEME_COLOR_SLOTS)[number]
/** Font-scheme script entries in schema order (DrawingML CT_FontCollection). */
export const THEME_FONT_SCRIPTS = ['latin', 'ea', 'cs'] as const
export type ThemeFontScript = (typeof THEME_FONT_SCRIPTS)[number]
/**
 * ISO 15924 script code of an optional supplemental `a:font` entry (kept in
 * parity with `WORD_THEME_SUPPLEMENTAL_SCRIPT` in shared/ooxml-style-authoring).
 */
export const SUPPLEMENTAL_SCRIPT = /^[A-Z][a-z]{3}$/

const COLOR_CHOICE_KINDS = new Set(['srgbClr', 'sysClr', 'scrgbClr', 'hslClr', 'prstClr', 'schemeClr'])

/**
 * DrawingML schema constants for the controlled theme regions (ECMA-376
 * `CT_BaseStyles` / `CT_ColorScheme` / `CT_FontScheme` / `CT_FontCollection`,
 * cross-checked against a real Word-authored `word/theme/theme1.xml`). Every
 * entry below is `minOccurs="1"`: an absent member makes the theme invalid for
 * Word, so authoring must refuse a captured theme that lacks one rather than
 * splice a package Word rejects.
 */
const REQUIRED_THEME_ELEMENTS = ['clrScheme', 'fontScheme', 'fmtScheme'] as const
const REQUIRED_FONT_COLLECTIONS = ['majorFont', 'minorFont'] as const
/** `a:ea`/`a:cs` are mandatory but Word itself emits `typeface=""` as "unset". */
const EMPTY_TYPEFACE = ''

const isXmlSafeText = (value: string): boolean =>
  !/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f-\u0084\u0086-\u009f\ufffe\uffff]/.test(value) &&
  !/[\ud800-\udbff](?![\udc00-\udfff])|(?<![\ud800-\udbff])[\udc00-\udfff]/.test(value)

function drawingPrefixFor(node: XmlNode, uri: string): string {
  let current: XmlNode | null = node
  while (current) {
    if ('attribs' in current) {
      for (const [key, value] of Object.entries(current.attribs)) {
        if (value !== uri) continue
        if (key === 'xmlns') return ''
        if (key.startsWith('xmlns:')) return key.slice(6)
      }
    }
    current = current.parent as XmlNode | null
  }
  return ''
}

function themeRoot(parts: OoxmlZipPart[]): { part: OoxmlZipPart; xml: string; root: XmlNode; prefix: string } {
  const partName = resolveThemePartName(parts)
  if (!partName) throw new Error('Word theme editing requires a captured theme part')
  const part = parts.find(part => part.name === partName)!
  const xml = part.data.toString('utf8')
  const roots = parseXml(xml).children.filter(node => node.type === 'tag')
  if (roots.length !== 1 || localName(roots[0]) !== 'theme' || !drawingNamespace(roots[0])) {
    throw new Error('Unsupported Word theme root')
  }
  const root = roots[0]
  const prefix = drawingPrefixFor(root, drawingNamespace(root)!)
  return { part, xml, root, prefix }
}

const elementOpen = (xml: string, node: XmlNode): { text: string; end: number } => {
  const slice = xml.slice(node.startIndex!, node.endIndex! + 1)
  const text = slice.match(/^<[^>]+>/)?.[0]
  if (!text) throw new Error('Word theme element range unavailable')
  return { text, end: node.startIndex! + text.length }
}

/** Every DrawingML-namespaced element child of a node, in document order. */
const drawingTagChildren = (node: XmlNode): XmlNode[] =>
  children(node).filter(child => child.type === 'tag' && !!drawingNamespace(child))

/**
 * Resolve the controlled theme regions and refuse a captured theme whose
 * DrawingML structure is incomplete or reordered. `CT_BaseStyles` requires
 * `clrScheme`, `fontScheme` and `fmtScheme` in that order; the optional trailing
 * `extLst` is preserved. Unmodeled children refuse rather than being dropped.
 */
function requireThemeElements(root: XmlNode): { scheme: XmlNode; fontScheme: XmlNode } {
  const elements = drawingChildren(root, 'themeElements')
  if (elements.length !== 1) throw new Error('Word theme elements missing')
  const entries = drawingTagChildren(elements[0])
  const nodes = new Map<string, XmlNode>()
  const order: string[] = []
  let sawExtLst = false
  for (let position = 0; position < entries.length; position++) {
    const entry = entries[position]
    const local = localName(entry)
    if (local === 'extLst') {
      if (sawExtLst || position !== entries.length - 1) throw new Error('Unsupported Word theme elements structure')
      sawExtLst = true
      continue
    }
    if (sawExtLst) throw new Error('Unsupported Word theme elements structure')
    if (nodes.has(local)) throw new Error(`Duplicate Word theme element: ${local}`)
    if (!REQUIRED_THEME_ELEMENTS.includes(local as 'clrScheme')) {
      throw new Error(`Unsupported Word theme element: ${local}`)
    }
    nodes.set(local, entry)
    order.push(local)
  }
  if (nodes.size !== REQUIRED_THEME_ELEMENTS.length) {
    throw new Error('Word theme is missing a required element (clrScheme, fontScheme, fmtScheme)')
  }
  if (order.join(',') !== REQUIRED_THEME_ELEMENTS.join(',')) {
    throw new Error('Word theme elements are out of schema order')
  }
  return { scheme: nodes.get('clrScheme')!, fontScheme: nodes.get('fontScheme')! }
}

/**
 * Validate the controlled color-scheme region: `CT_ColorScheme` requires all
 * twelve palette slots, each exactly once and in schema order, followed only by
 * an optional `extLst`. Returns the slot nodes keyed by slot name.
 */
function requireCompleteColorScheme(scheme: XmlNode): Map<ThemeColorSlot, XmlNode> {
  const entries = drawingTagChildren(scheme)
  const slots = new Map<ThemeColorSlot, XmlNode>()
  const order: string[] = []
  let sawExtLst = false
  for (let position = 0; position < entries.length; position++) {
    const entry = entries[position]
    const local = localName(entry)
    if (local === 'extLst') {
      if (sawExtLst || position !== entries.length - 1) throw new Error('Unsupported Word theme color scheme structure')
      sawExtLst = true
      continue
    }
    if (sawExtLst) throw new Error('Unsupported Word theme color scheme structure')
    if (!THEME_COLOR_SLOTS.includes(local as ThemeColorSlot)) {
      throw new Error(`Unsupported Word theme color scheme child: ${local}`)
    }
    if (slots.has(local as ThemeColorSlot)) throw new Error(`Duplicate Word theme color slot: ${local}`)
    slots.set(local as ThemeColorSlot, entry)
    order.push(local)
  }
  if (slots.size !== THEME_COLOR_SLOTS.length) {
    throw new Error('Word theme color scheme is missing a required palette slot')
  }
  if (order.join(',') !== THEME_COLOR_SLOTS.join(',')) {
    throw new Error('Word theme color slots are out of schema order')
  }
  return slots
}

/**
 * Validate one `CT_FontCollection`: `latin`, `ea` and `cs` are required, in that
 * order, followed by optional script-specific `font` entries and an optional
 * `extLst`. Returns the three mandatory script nodes.
 */
function requireCompleteFontCollection(font: XmlNode): Map<ThemeFontScript, XmlNode> {
  const entries = drawingTagChildren(font)
  const scripts = new Map<ThemeFontScript, XmlNode>()
  const order: string[] = []
  let sawExtLst = false
  // Number of mandatory scripts seen when the first optional `a:font` appeared;
  // the optional entries may only follow all three required scripts.
  let firstFontScriptCount: number | null = null
  for (let position = 0; position < entries.length; position++) {
    const entry = entries[position]
    const local = localName(entry)
    if (local === 'extLst') {
      if (sawExtLst || position !== entries.length - 1) throw new Error('Unsupported Word theme font collection structure')
      sawExtLst = true
      continue
    }
    if (sawExtLst) throw new Error('Unsupported Word theme font collection structure')
    if (local === 'font') {
      // Optional script-specific fonts (`a:font script="..." typeface="..."`).
      if (firstFontScriptCount === null) firstFontScriptCount = scripts.size
      continue
    }
    if (!THEME_FONT_SCRIPTS.includes(local as ThemeFontScript)) {
      throw new Error(`Unsupported Word theme font collection child: ${local}`)
    }
    if (scripts.has(local as ThemeFontScript)) throw new Error(`Duplicate Word theme font script: ${local}`)
    scripts.set(local as ThemeFontScript, entry)
    order.push(local)
  }
  if (scripts.size !== THEME_FONT_SCRIPTS.length) throw new Error('Word theme font collection is missing a required script')
  if (order.join(',') !== THEME_FONT_SCRIPTS.join(',') ||
    (firstFontScriptCount !== null && firstFontScriptCount !== THEME_FONT_SCRIPTS.length)) {
    throw new Error('Word theme font scripts are out of schema order')
  }
  return scripts
}

/**
 * Validate the controlled font-scheme region: `CT_FontScheme` requires
 * `majorFont` and `minorFont` in that order (plus an optional `extLst`), and
 * each collection must itself be complete.
 */
function requireCompleteFontScheme(fontScheme: XmlNode): Record<'major' | 'minor', Map<ThemeFontScript, XmlNode>> {
  const entries = drawingTagChildren(fontScheme)
  const collections = new Map<'major' | 'minor', Map<ThemeFontScript, XmlNode>>()
  const order: string[] = []
  let sawExtLst = false
  for (let position = 0; position < entries.length; position++) {
    const entry = entries[position]
    const local = localName(entry)
    if (local === 'extLst') {
      if (sawExtLst || position !== entries.length - 1) throw new Error('Unsupported Word theme font scheme structure')
      sawExtLst = true
      continue
    }
    if (sawExtLst) throw new Error('Unsupported Word theme font scheme structure')
    if (!REQUIRED_FONT_COLLECTIONS.includes(local as 'majorFont')) {
      throw new Error(`Unsupported Word theme font scheme child: ${local}`)
    }
    if (collections.has(local === 'majorFont' ? 'major' : 'minor')) {
      throw new Error(`Duplicate Word theme font collection: ${local}`)
    }
    collections.set(local === 'majorFont' ? 'major' : 'minor', requireCompleteFontCollection(entry))
    order.push(local)
  }
  if (collections.size !== REQUIRED_FONT_COLLECTIONS.length) {
    throw new Error('Word theme font scheme is missing a required font collection')
  }
  if (order.join(',') !== REQUIRED_FONT_COLLECTIONS.join(',')) {
    throw new Error('Word theme font collections are out of schema order')
  }
  return { major: collections.get('major')!, minor: collections.get('minor')! }
}

/**
 * Fail-closed preflight for the authoring plan: the captured theme must expose a
 * complete `themeElements` container plus the controlled region being mutated
 * (`color` or `font`), with every required child present, unique and in schema
 * order. A malformed captured region refuses instead of being treated as valid.
 */
export function validateThemeAuthoringRegion(parts: OoxmlZipPart[], region: 'color' | 'font'): void {
  const { root } = themeRoot(parts)
  const { scheme, fontScheme } = requireThemeElements(root)
  if (region === 'color') requireCompleteColorScheme(scheme)
  else requireCompleteFontScheme(fontScheme)
}

/**
 * Replace one color-scheme palette slot with an explicit `srgbClr`. Every
 * DrawingML palette slot is required by `CT_ColorScheme`, so `null` (clearing a
 * slot) refuses instead of publishing a theme Word rejects; so does a captured
 * theme that is missing a required slot. Existing color choices that carry
 * luminance/alpha transforms, or slots with more than one choice, refuse rather
 * than silently dropping DrawingML content. Unknown sibling slots, script fonts
 * and theme extensions are preserved byte-for-byte.
 */
export function setThemeColorSlot(parts: OoxmlZipPart[], slot: ThemeColorSlot, color: string | null): void {
  if (!THEME_COLOR_SLOTS.includes(slot)) throw new Error(`Unsupported Word theme color slot: ${slot}`)
  if (color !== null && !/^[0-9a-fA-F]{6}$/.test(color)) throw new Error('Invalid Word theme color value')
  const { part, xml, root, prefix } = themeRoot(parts)
  const tag = (local: string): string => prefix ? `${prefix}:${local}` : local
  const { scheme } = requireThemeElements(root)
  const slots = requireCompleteColorScheme(scheme)
  if (color === null) {
    throw new Error(`Word theme palette slot "${slot}" is required by the DrawingML color scheme and cannot be cleared`)
  }
  const slotNode = slots.get(slot)!
  const choices = drawingTagChildren(slotNode)
  if (choices.length > 1) throw new Error('Ambiguous Word theme color slot')
  if (!choices.length) throw new Error('Word theme color slot has no color definition')
  const choice = choices[0]
  if (!COLOR_CHOICE_KINDS.has(localName(choice))) throw new Error('Unsupported Word theme color definition')
  if (children(choice).some(node => node.type === 'tag')) {
    throw new Error('Word theme color transforms cannot be replaced')
  }
  const colorXml = `<${tag('srgbClr')} val="${color.toUpperCase()}"/>`
  part.data = Buffer.from(xml.slice(0, choice.startIndex!) + colorXml + xml.slice(choice.endIndex! + 1))
}

/**
 * Set the `typeface` of a mandatory `latin`/`ea`/`cs` font-scheme script entry.
 * `CT_TextFont` requires the attribute, so `null` is an explicit, schema-valid
 * reset to `typeface=""` (exactly what Word emits for an unset script) and never
 * deletes the required element. Missing containers, collections or scripts make
 * the captured theme malformed and refuse. Unknown script fonts, attributes and
 * theme extensions are preserved byte-for-byte.
 */
export function setThemeFont(parts: OoxmlZipPart[], scheme: 'major' | 'minor', script: ThemeFontScript,
  typeface: string | null): void {
  if (scheme !== 'major' && scheme !== 'minor') throw new Error(`Unsupported Word theme font scheme: ${scheme}`)
  if (!THEME_FONT_SCRIPTS.includes(script)) throw new Error(`Unsupported Word theme font script: ${script}`)
  if (typeface !== null && (!typeface.length || typeface.length > 255 || !isXmlSafeText(typeface))) {
    throw new Error('Invalid Word theme typeface value')
  }
  const { part, xml, root } = themeRoot(parts)
  const { fontScheme } = requireThemeElements(root)
  const scripts = requireCompleteFontScheme(fontScheme)[scheme]
  const scriptNode = scripts.get(script)!
  const opening = elementOpen(xml, scriptNode)
  const value = typeface === null ? EMPTY_TYPEFACE : typeface
  const attrPattern = /\s+typeface=(?:"[^"]*"|'[^']*')/
  const next = attrPattern.test(opening.text)
    ? opening.text.replace(attrPattern, ` typeface="${escapeXml(value)}"`)
    : opening.text.replace(/^(<[\w:.-]+)/, `$1 typeface="${escapeXml(value)}"`)
  part.data = Buffer.from(xml.slice(0, scriptNode.startIndex!) + next + xml.slice(opening.end))
}

/**
 * Replace the ordered transform list of a palette slot's color choice with the
 * modeled subset (`tint`/`shade`/`lumMod`/`lumOff`/`alpha`, each at most once,
 * bounded ST_Percentage (signed for lumOff/satOff); `[]` clears all transforms). The base color choice
 * (`srgbClr`/`sysClr`) keeps its own attributes byte-for-byte — including
 * `sysClr`'s `val`/`lastClr` pairing and any unknown attributes. A captured
 * slot whose choice is another DrawingML color kind (`scrgbClr`, `hslClr`,
 * `prstClr`, `schemeClr`), carries transforms OUTSIDE the modeled subset, or
 * has any other element content refuses explicitly: unknown DrawingML content
 * is preserved-only, never deleted. Full base-color replacement remains the
 * job of `setThemeColorSlot`, which keeps refusing transformed slots.
 */
export function setThemeColorTransforms(parts: OoxmlZipPart[], slot: ThemeColorSlot,
  transforms: ThemeColorTransform[]): void {
  if (!THEME_COLOR_SLOTS.includes(slot)) throw new Error(`Unsupported Word theme color slot: ${slot}`)
  if (!Array.isArray(transforms) || transforms.length > MODELED_COLOR_TRANSFORMS.length) {
    throw new Error('Invalid Word theme color transform list')
  }
  const seen = new Set<string>()
  for (const transform of transforms) {
    if (!transform || typeof transform !== 'object' ||
      !MODELED_COLOR_TRANSFORMS.includes(transform.kind) || seen.has(transform.kind) ||
      !isWordThemeColorTransformValue(transform.kind, transform.value)) {
      throw new Error('Invalid Word theme color transform')
    }
    seen.add(transform.kind)
  }
  const { part, xml, root } = themeRoot(parts)
  const { scheme } = requireThemeElements(root)
  const slots = requireCompleteColorScheme(scheme)
  const slotNode = slots.get(slot)!
  const choices = drawingTagChildren(slotNode)
  if (choices.length > 1) throw new Error('Ambiguous Word theme color slot')
  if (!choices.length) throw new Error('Word theme color slot has no color definition')
  const choice = choices[0]
  const choiceLocal = localName(choice)
  if (choiceLocal !== 'srgbClr' && choiceLocal !== 'sysClr') {
    throw new Error(`Unsupported Word theme color definition for transforms: ${choiceLocal}`)
  }
  if (children(choice).some(node => node.type === 'text' && node.data.trim())) {
    throw new Error('Unsupported Word theme color content')
  }
  const existing = children(choice).filter(node => node.type === 'tag')
  const existingKinds = new Set<string>()
  for (const node of existing) {
    const local = localName(node)
    if (!isModeledTransformNode(node) || !MODELED_COLOR_TRANSFORMS.includes(local as ThemeColorTransformKind)) {
      // Unknown captured transforms are never deleted by an edit.
      throw new Error(`Word theme color transform is preserved-only and cannot be edited: ${local}`)
    }
    if (existingKinds.has(local)) throw new Error(`Duplicate Word theme color transform: ${local}`)
    existingKinds.add(local)
    const rawValue = drawingAttribute(node, 'val')
    if (rawValue === undefined || !/^-?\d+$/.test(rawValue) ||
      !isWordThemeColorTransformValue(local as ThemeColorTransformKind, Number(rawValue)) ||
      children(node).some(child => child.type === 'tag')) {
      throw new Error('Malformed Word theme color transform')
    }
  }
  const inner = transforms.map(transform => {
    const prefix = drawingPrefixFor(choice, drawingNamespace(choice)!)
    const tagName = prefix ? `${prefix}:${transform.kind}` : transform.kind
    return `<${tagName} val="${transform.value}"/>`
  }).join('')
  const opening = elementOpen(xml, choice)
  if (!inner && !existing.length) return // clearing a bare choice is a byte-exact no-op
  const choiceName = 'name' in choice ? choice.name : choiceLocal
  const rebuilt = !inner
    ? (opening.text.endsWith('/>') ? opening.text : opening.text.replace(/>$/, '/>'))
    : (opening.text.endsWith('/>') ? opening.text.slice(0, -2) + '>' : opening.text) + inner + `</${choiceName}>`
  part.data = Buffer.from(xml.slice(0, choice.startIndex!) + rebuilt + xml.slice(choice.endIndex! + 1))
}

/**
 * Validate the optional supplemental script fonts of one `CT_FontCollection`
 * (`a:font script="…" typeface="…"`). Both attributes are required by
 * `CT_SupplementalFont`; duplicates are ambiguous; child content is unmodeled
 * (the schema allows none) and refuses rather than being dropped. Returns the
 * entry nodes keyed by script code.
 */
function requireSupplementalFonts(font: XmlNode): Map<string, XmlNode> {
  const entries = new Map<string, XmlNode>()
  for (const entry of drawingChildren(font, 'font')) {
    const script = 'attribs' in entry ? drawingAttribute(entry, 'script') : undefined
    const typeface = 'attribs' in entry ? drawingAttribute(entry, 'typeface') : undefined
    if (script === undefined || typeface === undefined || !SUPPLEMENTAL_SCRIPT.test(script)) {
      throw new Error('Malformed Word theme supplemental font')
    }
    if (entries.has(script)) throw new Error(`Duplicate Word theme supplemental font script: ${script}`)
    if (children(entry).some(node => node.type === 'tag')) {
      throw new Error('Unsupported Word theme supplemental font content')
    }
    entries.set(script, entry)
  }
  return entries
}

/**
 * Author one supplemental script font (`a:font script="…"`):
 * - a non-null typeface updates the existing entry's attribute in place, or
 *   inserts a new entry after the last supplemental font (or, when none, after
 *   the mandatory `cs` script), keeping schema order and any trailing `extLst`;
 * - `null` removes the entry, which is schema-valid because supplemental fonts
 *   are `minOccurs="0"` in `CT_FontCollection` (unlike the mandatory
 *   `latin`/`ea`/`cs` scripts, which this function never touches).
 * Unknown attributes on the entry, sibling supplemental fonts, the format
 * scheme and theme extensions are preserved byte-for-byte; a missing entry on
 * removal is a no-op. Malformed or duplicated captured entries refuse.
 */
export function setThemeSupplementalFont(parts: OoxmlZipPart[], scheme: 'major' | 'minor', script: string,
  typeface: string | null): void {
  if (scheme !== 'major' && scheme !== 'minor') throw new Error(`Unsupported Word theme font scheme: ${scheme}`)
  if (!SUPPLEMENTAL_SCRIPT.test(script)) throw new Error(`Unsupported Word theme supplemental font script: ${script}`)
  if (typeface !== null && (!typeface.length || typeface.length > 255 || !isXmlSafeText(typeface))) {
    throw new Error('Invalid Word theme typeface value')
  }
  const { part, xml, root, prefix } = themeRoot(parts)
  const tag = (local: string): string => prefix ? `${prefix}:${local}` : local
  const { fontScheme } = requireThemeElements(root)
  const scripts = requireCompleteFontScheme(fontScheme)[scheme]
  const collections = drawingChildren(fontScheme, scheme === 'major' ? 'majorFont' : 'minorFont')
  if (collections.length !== 1) throw new Error('Word theme font collection is not defined')
  const collection = collections[0]
  const supplemental = requireSupplementalFonts(collection)
  const existing = supplemental.get(script)
  if (typeface === null) {
    if (!existing) return
    part.data = Buffer.from(xml.slice(0, existing.startIndex!) + xml.slice(existing.endIndex! + 1))
    return
  }
  if (existing) {
    const opening = elementOpen(xml, existing)
    const attrPattern = /\s+typeface=(?:"[^"]*"|'[^']*')/
    // requireSupplementalFonts guarantees the required typeface attribute.
    if (!attrPattern.test(opening.text)) throw new Error('Malformed Word theme supplemental font')
    const next = opening.text.replace(attrPattern, ` typeface="${escapeXml(typeface)}"`)
    part.data = Buffer.from(xml.slice(0, existing.startIndex!) + next + xml.slice(opening.end))
    return
  }
  const fragment = `<${tag('font')} script="${script}" typeface="${escapeXml(typeface)}"/>`
  const anchor = supplemental.size ? Array.from(supplemental.values()).pop()! : scripts.get('cs')!
  part.data = Buffer.from(xml.slice(0, anchor.endIndex! + 1) + fragment + xml.slice(anchor.endIndex! + 1))
}
