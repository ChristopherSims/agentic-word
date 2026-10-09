import { attribute, children, name, parseXml, type XmlNode } from './xml'
import { readStyleCatalog, type OoxmlStyleCatalog, type OoxmlStyleDefinition } from './styles'
import { readTheme, resolveThemeColor, resolveThemeFont, type OoxmlTheme } from './theme'
import type { OoxmlZipPart } from '../ooxml-zip'

/**
 * Style inheritance and effective-property resolution.
 *
 * Precedence (lowest to highest): document defaults → basedOn chain (root to
 * leaf) → the style itself → direct formatting. Theme references are resolved
 * against the relationship-bound captured theme. Nothing here mutates parts.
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
}

const FLAGS: Array<[keyof ResolvedRunProperties, string]> = [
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
 * `<w:rPr>` fragment. Later fragments override earlier ones per property;
 * themeColor/themeFont references resolve through the captured theme.
 */
export function resolveEffectiveRunProperties(parts: OoxmlZipPart[], options: {
  styleId?: string | null
  directRunProperties?: string
  catalog?: OoxmlStyleCatalog
  theme?: OoxmlTheme | null
}): ResolvedRunProperties {
  const catalog = options.catalog || readStyleCatalog(parts)
  if (!catalog) {
    if (options.directRunProperties) throw new Error('Direct run properties require a captured styles namespace')
    return {}
  }
  const theme = options.theme !== undefined ? options.theme : readTheme(parts)
  const fragments = [...effectivePropertyFragments(catalog, options.styleId, 'rPr')]
  if (options.directRunProperties) fragments.push(options.directRunProperties)
  const resolved: ResolvedRunProperties = {}
  for (const fragment of fragments) {
    for (const element of propertyElements(fragment, catalog)) {
      const tag = name(element)
      const flag = FLAGS.find(([, flagTag]) => flagTag === tag)
      if (flag) {
        resolved[flag[0]] = !offValue(attribute(element, 'val')) as never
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
          const themeFont = attribute(element, 'asciiTheme') || attribute(element, 'hAnsiTheme')
          const value = attribute(element, 'ascii') || attribute(element, 'hAnsi')
          if (themeFont) {
            if (!theme) throw new Error('Word theme font reference without a captured theme')
            const typeface = resolveThemeFont(theme, themeFont)
            if (typeface) resolved.fontFamily = typeface
          } else if (value) resolved.fontFamily = value
          break
        }
        case 'w:sz': {
          const value = attribute(element, 'val')
          if (value && /^\d+$/.test(value) && Number(value) > 0) resolved.fontSize = Number(value)
          break
        }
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
