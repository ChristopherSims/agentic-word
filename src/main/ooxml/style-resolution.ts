import { attribute, children, name, parseXml, type XmlNode } from './xml'
import { readStyleCatalog, type OoxmlStyleCatalog, type OoxmlStyleDefinition } from './styles'
import { readTheme, resolveThemeColor, resolveThemeFont, type OoxmlTheme } from './theme'
import type { OoxmlZipPart } from '../ooxml-zip'
import { isComplexScript, isEastAsianScript } from './script-font-selection'

/**
 * Style inheritance and effective-property resolution.
 *
 * Precedence (lowest to highest), matching ECMA-376 §17.7.2: document defaults
 * → table style → table style conditional region → paragraph style basedOn
 * chain (root to leaf) → character style basedOn chain → direct formatting.
 * Theme references are resolved against the relationship-bound captured theme.
 * Nothing here mutates parts.
 */

/** basedOn chain for a style, root first (lowest precedence). Cycles refuse. */
export function styleChain(catalog: OoxmlStyleCatalog, styleId: string): OoxmlStyleDefinition[] {
  const byId = new Map(catalog.styles.map(style => [style.styleId, style]))
  const chain: OoxmlStyleDefinition[] = []
  const seen = new Set<string>()
  let current: string | undefined = styleId
  while (current) {
    if (seen.has(current)) throw new Error('Cyclic Word style inheritance')
    seen.add(current)
    const definition = byId.get(current)
    if (!definition) throw new Error(`Word style inherits from an undefined style: ${current}`)
    if (definition.type !== byId.get(styleId)?.type) throw new Error('Word style inheritance crosses style types')
    chain.unshift(definition)
    current = definition.basedOn
    if (chain.length > 100) throw new Error('Word style inheritance depth exceeded')
  }
  return chain
}

/** Resolve an optional style reference to the effective style id (paragraph default when omitted). */
export function resolveStyleId(catalog: OoxmlStyleCatalog, styleId: string | null | undefined): string | undefined {
  if (styleId == null) return catalog.defaultParagraphStyleId
  if (!catalog.styles.some(style => style.styleId === styleId)) throw new Error(`Word style is not defined: ${styleId}`)
  return styleId
}

/**
 * Character-style inheritance chain (root first). The referenced style must
 * exist and be a character style: a paragraph/table/numbering style reference
 * in `w:rStyle` refuses instead of silently reusing paragraph semantics.
 */
export function characterStyleChain(catalog: OoxmlStyleCatalog, styleId: string): OoxmlStyleDefinition[] {
  const definition = catalog.styles.find(style => style.styleId === styleId)
  if (!definition) throw new Error(`Word style is not defined: ${styleId}`)
  if (definition.type !== 'character') throw new Error(`Word style is not a character style: ${styleId}`)
  return styleChain(catalog, styleId)
}

/**
 * Bounded `w:rStyle` reference from a captured `<w:rPr>` fragment. Duplicate
 * references, unmodeled attributes, child content and unbounded values refuse
 * rather than being ignored — a dropped character style silently changes the
 * resolved typography.
 */
export function directCharacterStyleId(fragment: string, catalog: OoxmlStyleCatalog): string | undefined {
  const references = propertyElements(fragment, catalog).filter(element => name(element) === 'w:rStyle')
  if (references.length > 1) throw new Error('Duplicate Word character style reference')
  if (!references.length) return undefined
  const reference = references[0]
  if (children(reference).some(child => !(child.type === 'text' && !child.data.trim()))) {
    throw new Error('Unsupported Word character style reference content')
  }
  if ('attribs' in reference) {
    for (const key of Object.keys(reference.attribs)) {
      if (key.startsWith('xmlns')) continue
      const pieces = key.split(':')
      if (pieces.length !== 2 || pieces[1] !== 'val') throw new Error('Unsupported Word character style reference attribute')
    }
  }
  const value = attribute(reference, 'val')
  if (!value || value.length > 128 || /[\u0000-\u001F\u007F]/.test(value)) {
    throw new Error('Invalid Word character style reference')
  }
  return value
}

/**
 * Raw property fragments in ascending precedence: docDefaults first, then the
 * basedOn chain root-to-leaf. `section` selects `rPr` or `pPr` fragments.
 */
export function effectivePropertyFragments(catalog: OoxmlStyleCatalog, styleId: string | null | undefined,
  section: 'rPr' | 'pPr'): string[] {
  const fragments: string[] = []
  const defaults = section === 'rPr' ? catalog.docDefaults.runProperties : catalog.docDefaults.paragraphProperties
  if (defaults) fragments.push(defaults)
  const resolved = resolveStyleId(catalog, styleId)
  if (resolved) {
    if (catalog.styles.find(style => style.styleId === resolved)?.type !== 'paragraph') {
      throw new Error('Word paragraph style reference is not a paragraph style')
    }
    for (const style of styleChain(catalog, resolved)) {
      const fragment = section === 'rPr' ? style.runProperties : style.paragraphProperties
      if (fragment) fragments.push(fragment)
    }
  }
  return fragments
}

export interface ResolvedRunProperties {
  bold?: boolean
  italic?: boolean
  strike?: boolean
  caps?: boolean
  smallCaps?: boolean
  vanish?: boolean
  underline?: string
  /** Concrete hex RGB (uppercase, no '#') after theme resolution. */
  color?: string
  /** Concrete typeface after theme font resolution. */
  fontFamily?: string
  /** Font size in half-points. */
  fontSize?: number
  highlight?: string
  vertAlign?: string
  eastAsianLanguage?: string
}

type RunToggleProperty = 'bold' | 'italic' | 'strike' | 'caps' | 'smallCaps' | 'vanish'
type RunPropertyLevel = 'defaults' | 'table' | 'paragraph' | 'character' | 'direct'
const FLAGS: Array<[RunToggleProperty, string]> = [
  ['bold', 'w:b'], ['italic', 'w:i'], ['strike', 'w:strike'], ['caps', 'w:caps'], ['smallCaps', 'w:smallCaps'], ['vanish', 'w:vanish']
]

/** Parse a captured `<w:rPr>` fragment into its child property elements, re-binding the captured prefix. */
function propertyElements(fragment: string, catalog: OoxmlStyleCatalog): XmlNode[] {
  const alias = catalog.prefix || 'w'
  const parsed = parseXml(`<${alias}:fragment xmlns:${alias}="${catalog.namespace}"` +
    (alias !== 'w' ? ` xmlns:w="${catalog.namespace}"` : '') + `>${fragment}</${alias}:fragment>`)
  const root = parsed.children.find(node => node.type === 'tag')
  if (!root) throw new Error('Invalid Word property fragment')
  // The fragment may itself be a full <w:rPr> element or bare children.
  const inner = name(root) === 'w:fragment' && children(root).length === 1 && ['w:rPr', 'w:pPr'].includes(name(children(root)[0]))
    ? children(root)[0] : root
  return children(inner).filter(node => name(node))
}

const offValue = (value: string | undefined) => ['0', 'false', 'off', 'none'].includes(value || '')

/**
 * Compute effective run properties for a paragraph style and optional direct
 * `<w:rPr>` fragment. Scalars override in precedence order. Toggle properties
 * merge within each basedOn chain and combine across style levels (17.7.3,
 * with Word's document-default parity from MS-OI29500 2.1.230); direct
 * formatting always sets an absolute value. Theme references stay source-bound.
 */
export function resolveEffectiveRunProperties(parts: OoxmlZipPart[], options: {
  styleId?: string | null
  directRunProperties?: string
  catalog?: OoxmlStyleCatalog
  theme?: OoxmlTheme | null
  /** Main-owned table-style chain, before paragraph styles (one toggle level). */
  inheritedRunProperties?: string[]
  /** Main-owned table conditional-region properties (after the table style, before paragraph styles). */
  conditionalRunProperties?: string[]
  /** Source-bound character style for this exact run: its chain sits between paragraph styles and direct formatting. */
  characterStyleId?: string | null
  /** Main-owned Unicode script for this exact display text segment. */
  script?: string
  ascii?: boolean
}): ResolvedRunProperties {
  const catalog = options.catalog || readStyleCatalog(parts)
  if (!catalog) {
    if (options.directRunProperties) throw new Error('Direct run properties require a captured styles namespace')
    return {}
  }
  const theme = options.theme !== undefined ? options.theme : readTheme(parts)
  const paragraphFragments = effectivePropertyFragments(catalog, options.styleId, 'rPr')
  const fragments: Array<{ xml: string; level: RunPropertyLevel }> = []
  if (catalog.docDefaults.runProperties) {
    fragments.push({ xml: paragraphFragments.shift()!, level: 'defaults' })
  }
  for (const xml of [...(options.inheritedRunProperties ?? []), ...(options.conditionalRunProperties ?? [])]) {
    fragments.push({ xml, level: 'table' })
  }
  for (const xml of paragraphFragments) fragments.push({ xml, level: 'paragraph' })
  if (options.characterStyleId) {
    for (const style of characterStyleChain(catalog, options.characterStyleId)) {
      if (style.runProperties) fragments.push({ xml: style.runProperties, level: 'character' })
    }
  }
  if (options.directRunProperties) fragments.push({ xml: options.directRunProperties, level: 'direct' })
  const toggles: Record<RunPropertyLevel, Partial<Record<RunToggleProperty, boolean>>> = {
    defaults: {}, table: {}, paragraph: {}, character: {}, direct: {}
  }
  const resolved: ResolvedRunProperties = {}
  const complex = !!options.script && isComplexScript(options.script)
  if (complex) { resolved.bold = false; resolved.italic = false }
  const hasComplexSize = complex && fragments.some(fragment => propertyElements(fragment.xml, catalog).some(node => name(node) === 'w:szCs'))
  for (const { xml: fragment, level } of fragments) {
    for (const element of propertyElements(fragment, catalog)) {
      const tag = name(element)
      const flag = FLAGS.find(([, flagTag]) => flagTag === tag)
      if (flag) {
        if (complex && ['bold', 'italic'].includes(flag[0])) continue
        toggles[level][flag[0]] = !offValue(attribute(element, 'val'))
        continue
      }
      switch (tag) {
        case 'w:u': {
          const value = attribute(element, 'val') || 'single'
          if (value === 'none') delete resolved.underline
          else resolved.underline = value
          break
        }
        case 'w:color': {
          const themeColor = attribute(element, 'themeColor')
          const value = attribute(element, 'val')
          if (themeColor) {
            if (!theme) throw new Error('Word theme color reference without a captured theme')
            resolved.color = resolveThemeColor(theme, themeColor, attribute(element, 'themeTint'), attribute(element, 'themeShade'))
          } else if (value) {
            if (value === 'auto') delete resolved.color
            else if (/^[a-f0-9]{6}$/i.test(value)) resolved.color = value.toUpperCase()
            else throw new Error(`Unsupported Word color value: ${value}`)
          }
          break
        }
        case 'w:rFonts': {
          const slot = options.script && isEastAsianScript(options.script) ? 'eastAsia' :
            complex ? 'cs' : options.ascii === false || options.script && options.script !== 'Latn' ? 'hAnsi' : 'ascii'
          const directTheme = attribute(element, `${slot}Theme`) || (slot === 'cs' ? attribute(element, 'cstheme') : undefined)
          const directValue = attribute(element, slot)
          if (options.script && !directTheme && !directValue) break
          const themeFont = directTheme || (!directValue ? attribute(element, 'hAnsiTheme') || attribute(element, 'asciiTheme') : undefined)
          const value = directValue || attribute(element, 'hAnsi') || attribute(element, 'ascii')
          if (themeFont) {
            if (!theme) throw new Error('Word theme font reference without a captured theme')
            const typeface = resolveThemeFont(theme, themeFont, options.script)
            if (typeface) resolved.fontFamily = typeface
          } else if (value) resolved.fontFamily = value
          break
        }
        case 'w:sz': {
          if (hasComplexSize) break
          const value = attribute(element, 'val')
          if (value && /^\d+$/.test(value) && Number(value) > 0) resolved.fontSize = Number(value)
          break
        }
        case 'w:szCs': {
          const value = attribute(element, 'val')
          if (options.script && isComplexScript(options.script) && value && /^\d+$/.test(value) && Number(value) > 0) resolved.fontSize = Number(value)
          break
        }
        case 'w:bCs':
        case 'w:iCs':
          if (complex) toggles[level][tag === 'w:bCs' ? 'bold' : 'italic'] = !offValue(attribute(element, 'val'))
          break
        case 'w:lang': {
          const language = attribute(element, 'eastAsia')
          if (language) resolved.eastAsianLanguage = language
          break
        }
        case 'w:cs':
        case 'w:rtl':
          if (options.script && !complex && !offValue(attribute(element, 'val'))) throw new Error('Forced complex-script text requires a captured complex script')
          break
        case 'w:highlight': {
          const value = attribute(element, 'val')
          if (value === 'none') delete resolved.highlight
          else if (value) resolved.highlight = value
          break
        }
        case 'w:vertAlign': {
          const value = attribute(element, 'val')
          if (value === 'none' || value === 'baseline') delete resolved.vertAlign
          else if (value) resolved.vertAlign = value
          break
        }
        default:
          // Unknown run properties are preserved in the part, not resolved here.
          break
      }
    }
  }
  for (const [property] of FLAGS) {
    if (!Object.values(toggles).some(values => values[property] !== undefined)) continue
    const baseline = toggles.defaults[property] ?? false
    let value = baseline
    // A missing property inherits the document default for that level. Only
    // a differing effective value flips it; basedOn nodes are NOT levels.
    for (const level of ['table', 'paragraph', 'character'] as const) {
      if (toggles[level][property] !== undefined && toggles[level][property] !== baseline) value = !value
    }
    resolved[property] = toggles.direct[property] ?? value
  }
  return resolved
}

export interface ResolvedParagraphProperties {
  alignment?: string
  pageBreakBefore?: boolean
  keepNext?: boolean
  keepLines?: boolean
  outlineLevel?: number
  /** Numbering inherited from the style's pPr, if any. */
  numbering?: { numId: number; ilvl: number }
}

/**
 * Compute effective paragraph properties from docDefaults and the basedOn
 * chain. Direct paragraph formatting remains the caller's concern and always
 * wins over these resolved values.
 */
export function resolveEffectiveParagraphProperties(parts: OoxmlZipPart[], options: {
  styleId?: string | null
  catalog?: OoxmlStyleCatalog
}): ResolvedParagraphProperties {
  const catalog = options.catalog || readStyleCatalog(parts)
  if (!catalog) return {}
  const resolved: ResolvedParagraphProperties = {}
  for (const fragment of effectivePropertyFragments(catalog, options.styleId, 'pPr')) {
    for (const element of propertyElements(fragment, catalog)) {
      switch (name(element)) {
        case 'w:jc': {
          const value = attribute(element, 'val')
          if (value && ['left', 'right', 'center', 'both'].includes(value)) resolved.alignment = value
          break
        }
        case 'w:pageBreakBefore': resolved.pageBreakBefore = !offValue(attribute(element, 'val')); break
        case 'w:keepNext': resolved.keepNext = !offValue(attribute(element, 'val')); break
        case 'w:keepLines': resolved.keepLines = !offValue(attribute(element, 'val')); break
        case 'w:outlineLvl': {
          const value = attribute(element, 'val')
          if (value && /^\d$/.test(value)) resolved.outlineLevel = Number(value)
          break
        }
        case 'w:numPr': {
          const ilvl = children(element).find(node => name(node) === 'w:ilvl')
          const numId = children(element).find(node => name(node) === 'w:numId')
          const ilvlValue = ilvl && attribute(ilvl, 'val'), numIdValue = numId && attribute(numId, 'val')
          if (numIdValue && /^\d+$/.test(numIdValue) && Number(numIdValue) > 0) {
            resolved.numbering = { numId: Number(numIdValue), ilvl: ilvlValue && /^\d$/.test(ilvlValue) ? Number(ilvlValue) : 0 }
          } else delete resolved.numbering
          break
        }
        default: break
      }
    }
  }
  return resolved
}
