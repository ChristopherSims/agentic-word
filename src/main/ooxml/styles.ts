import { createHash } from 'crypto'
import { posix } from 'path'
import { isNamedStyleId } from '../../shared/canonical-schema'
import { attribute, children, escapeXml, find, name, namespace, parseXml, raw, WORD_NAMESPACES, type XmlNode } from './xml'
import type { OoxmlZipPart } from '../ooxml-zip'

export function ensureNamedStyle(parts: OoxmlZipPart[], id: string): string {
  if (!isNamedStyleId(id)) throw new Error('Unsupported Word named style')
  const styleId = `lexicon-${id}`
  const part = findStylesPart(parts)
  if (!part) throw new Error('Word style authoring requires a captured styles part')
  const xml = part.data.toString('utf8'), parsed = parseXml(xml)
  const existing = find(parsed as unknown as XmlNode, 'w:style').filter(style => attribute(style, 'styleId') === styleId)
  if (existing.length > 1) throw new Error('Duplicate Word named style')
  if (existing.length) {
    const style = existing[0]
    const run = children(style).find(node => name(node) === 'w:rPr')
    const paragraph = children(style).find(node => name(node) === 'w:pPr')
    const expectedRun = id === 'title' ? ['w:b', 'w:sz'] : id === 'subtitle' ? ['w:sz'] :
      ['quote', 'intense-quote'].includes(id) ? ['w:i'] : []
    const allowedRun = [...expectedRun, ...expectedRun.map(tag => tag + 'Cs')]
    const runNodes = run ? children(run).filter(node => name(node)) : []
    const paragraphNodes = paragraph ? children(paragraph).filter(node => name(node)) : []
    const expectedParagraph = ['quote', 'intense-quote'].includes(id) ? ['w:ind'] : []
    if (attribute(style, 'type') !== 'paragraph' ||
      expectedRun.some(tag => !runNodes.some(node => name(node) === tag)) ||
      runNodes.some(node => !allowedRun.includes(name(node))) || new Set(runNodes.map(name)).size !== runNodes.length ||
      paragraphNodes.length !== expectedParagraph.length || paragraphNodes.some(node => !expectedParagraph.includes(name(node))) ||
      runNodes.some(node => ['w:sz', 'w:szCs'].includes(name(node)) ? attribute(node, 'val') !== (id === 'title' ? '56' : '32') :
        ['0', 'false', 'off'].includes(attribute(node, 'val') || '')) ||
      paragraphNodes.some(node => attribute(node, 'left') !== '720' || attribute(node, 'right') !== '720')) {
      throw new Error('Captured Word style conflicts with the requested Lexicon named style')
    }
    return styleId
  }
  const root = parsed.children.find(node => name(node) === 'w:styles')
  if (!root || root.endIndex == null) throw new Error('Word styles root missing')
  const prefix = 'name' in root && root.name.includes(':') ? root.name.split(':')[0] : ''
  const uri = namespace(root, prefix)
  const run = id === 'title' ? '<w:b/><w:sz w:val="56"/>' : id === 'subtitle' ? '<w:sz w:val="32"/>' :
    ['quote', 'intense-quote'].includes(id) ? '<w:i/>' : ''
  const paragraph = ['quote', 'intense-quote'].includes(id) ? '<w:ind w:left="720" w:right="720"/>' : ''
  const defaultStyle = children(root).find(node => name(node) === 'w:style' && attribute(node, 'type') === 'paragraph' &&
    ['1', 'true', 'on'].includes(attribute(node, 'default') || ''))
  const base = defaultStyle && attribute(defaultStyle, 'styleId')
  const definition = `<w:style xmlns:w="${uri}" w:type="paragraph" w:styleId="${styleId}"><w:name w:val="${escapeXml(id)}"/>` +
    (base ? `<w:basedOn w:val="${escapeXml(base)}"/>` : '') + `<w:rPr>${run}</w:rPr><w:pPr>${paragraph}</w:pPr></w:style>`
  const closing = xml.lastIndexOf('</', root.endIndex)
  if (closing < 0) throw new Error('Word styles closing range unavailable')
  part.data = Buffer.from(xml.slice(0, closing) + definition + xml.slice(closing))
  return styleId
}

// ─── Arbitrary captured style catalog ────────────────────────────────────────
//
// These adapters read and conservatively edit arbitrary captured styles,
// document defaults and basedOn metadata. Unknown style properties, unknown
// attributes and unrelated parts are never flattened or rewritten; every edit
// splices a bounded scalar range and leaves all other bytes untouched.

export type OoxmlStyleType = 'paragraph' | 'character' | 'table' | 'numbering'

export interface OoxmlStyleDefinition {
  styleId: string
  type: string
  name?: string
  basedOn?: string
  next?: string
  link?: string
  uiPriority?: number
  isDefault: boolean
  /** Raw `<w:rPr>...</w:rPr>` XML of the style, exactly as captured. */
  runProperties?: string
  /** Raw `<w:pPr>...</w:pPr>` XML of the style, exactly as captured. */
  paragraphProperties?: string
  /** Unknown captured child elements (raw XML) that adapters must retain. */
  preservedChildren: string[]
}

export interface OoxmlStyleCatalog {
  /** sha256 of the raw styles part, for binding/staleness checks. */
  checksum: string
  /** Resolved Word namespace URI (Transitional or Strict). */
  namespace: string
  /** Prefix that binds the Word namespace in this part ('' for a default namespace). */
  prefix: string
  docDefaults: { runProperties?: string; paragraphProperties?: string; preservedChildren: string[] }
  styles: OoxmlStyleDefinition[]
  defaultParagraphStyleId?: string
  defaultCharacterStyleId?: string
}

const digest = (bytes: Buffer) => createHash('sha256').update(bytes).digest('hex')

function stylesRoot(part: OoxmlZipPart): { xml: string; root: XmlNode; namespace: string } {
  const xml = part.data.toString('utf8')
  const parsed = parseXml(xml)
  const roots = parsed.children.filter(node => node.type === 'tag')
  if (roots.length !== 1 || name(roots[0]) !== 'w:styles') throw new Error('Unsupported Word styles root')
  const root = roots[0]
  const prefix = 'name' in root && root.name.includes(':') ? root.name.split(':')[0] : ''
  const uri = namespace(root, prefix)
  if (!uri || !WORD_NAMESPACES.has(uri)) throw new Error('Unsupported Word styles namespace')
  return { xml, root, namespace: uri }
}

/**
 * The styles part reached through an actual internal `word/document.xml`
 * relationship, or `null` when no styles relationship is declared at all.
 * External, duplicate, mistyped, unsafe or missing targets refuse. An orphan
 * conventional `word/styles.xml` is deliberately NOT returned: styles are only
 * effective Word source when the main document part references them, so
 * callers that need authority use this resolver instead of the fallback.
 */
export function resolveLinkedStylesPartName(parts: OoxmlZipPart[]): string | null {
  const relations = parts.find(part => part.name === 'word/_rels/document.xml.rels')
  if (!relations) return null
  const parsed = parseXml(relations.data.toString('utf8'))
  const roots = parsed.children.filter(node => node.type === 'tag')
  const packageElement = (node: XmlNode, local: string): boolean => {
    if (!('name' in node)) return false
    const pieces = node.name.split(':')
    return pieces[pieces.length - 1] === local &&
      namespace(node, pieces.length === 2 ? pieces[0] : '') === 'http://schemas.openxmlformats.org/package/2006/relationships'
  }
  if (roots.length !== 1 || !packageElement(roots[0], 'Relationships')) throw new Error('Invalid Word relationship root')
  const types = new Set(['http://schemas.openxmlformats.org/officeDocument/2006/relationships/styles',
    'http://purl.oclc.org/ooxml/officeDocument/relationships/styles'])
  const matches = children(roots[0]).filter(node => packageElement(node, 'Relationship') &&
    'attribs' in node && types.has(node.attribs.Type))
  if (matches.length > 1) throw new Error('Ambiguous Word styles relationships')
  if (!matches.length) return null
  const relationship = matches[0]
  if (!('attribs' in relationship)) throw new Error('Invalid Word styles relationship')
  if (relationship.attribs.TargetMode === 'External') throw new Error('External Word styles are never resolved')
  if (relationship.attribs.TargetMode !== undefined && relationship.attribs.TargetMode !== 'Internal') {
    throw new Error('Non-internal Word styles are never resolved')
  }
  const target = relationship.attribs.Target
  if (!target || /\\|[?#%]|^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(target) || /[\u0000-\u0020]/.test(target)) {
    throw new Error('Unsafe Word styles target')
  }
  const filename = posix.normalize(target.startsWith('/') ? target.slice(1) : posix.join('word', target))
  if (filename === '..' || filename.startsWith('../')) throw new Error('Unsafe Word styles target')
  if (!parts.some(part => part.name === filename)) throw new Error('Word styles relationship target missing')
  return filename
}

/**
 * Resolve the styles part through the main document relationships whenever a
 * styles relationship exists: external, duplicate, missing, mistyped or unsafe
 * targets refuse. Only when *no* styles relationship is declared does the
 * conventional `word/styles.xml` fallback apply, for existing historical
 * synthetic fixtures; an unreferenced conventional part is otherwise never
 * treated as authority over a declared relationship.
 */
export function resolveStylesPartName(parts: OoxmlZipPart[]): string | null {
  const linked = resolveLinkedStylesPartName(parts)
  if (linked) return linked
  return parts.some(part => part.name === 'word/styles.xml') ? 'word/styles.xml' : null
}

export function findStylesPart(parts: OoxmlZipPart[]): OoxmlZipPart | undefined {
  const partName = resolveStylesPartName(parts)
  return partName ? parts.find(part => part.name === partName) : undefined
}

const truthy = (value: string | undefined) => ['1', 'true', 'on'].includes(value || '')

function scalarValue(element: XmlNode, tag: string): string | undefined {
  const matches = children(element).filter(node => name(node) === tag)
  if (matches.length > 1) throw new Error(`Duplicate Word style property ${tag}`)
  const match = matches[0]
  if (!match) return undefined
  if (children(match).some(node => !(node.type === 'text' && !node.data.trim()))) {
    throw new Error(`Unsupported nonempty Word style property ${tag}`)
  }
  return attribute(match, 'val')
}

/** Parse every captured style and document defaults; throws on ambiguity. */
export function readStyleCatalog(parts: OoxmlZipPart[]): OoxmlStyleCatalog | null {
  const part = findStylesPart(parts)
  if (!part) return null
  const { xml, root, namespace: uri } = stylesRoot(part)
  const knownStyleChildren = new Set(['w:name', 'w:aliases', 'w:basedOn', 'w:next', 'w:link', 'w:uiPriority', 'w:rPr', 'w:pPr'])
  const defaultsNode = children(root).find(node => name(node) === 'w:docDefaults')
  const docDefaults: OoxmlStyleCatalog['docDefaults'] = { preservedChildren: [] }
  if (defaultsNode) {
    const runDefaults = children(defaultsNode).filter(node => name(node) === 'w:rPrDefault')
    const paragraphDefaults = children(defaultsNode).filter(node => name(node) === 'w:pPrDefault')
    if (runDefaults.length > 1 || paragraphDefaults.length > 1) throw new Error('Duplicate Word document defaults')
    const run = runDefaults[0] && children(runDefaults[0]).filter(node => name(node) === 'w:rPr')
    const paragraph = paragraphDefaults[0] && children(paragraphDefaults[0]).filter(node => name(node) === 'w:pPr')
    if ((run && run.length > 1) || (paragraph && paragraph.length > 1)) throw new Error('Duplicate Word default properties')
    if (run && run.length) docDefaults.runProperties = raw(xml, run[0])
    if (paragraph && paragraph.length) docDefaults.paragraphProperties = raw(xml, paragraph[0])
    docDefaults.preservedChildren = children(defaultsNode)
      .filter(node => !['w:rPrDefault', 'w:pPrDefault'].includes(name(node)) && !(node.type === 'text' && !node.data.trim()))
      .map(node => raw(xml, node))
  }
  const styles: OoxmlStyleDefinition[] = []
  const ids = new Set<string>()
  for (const style of children(root).filter(node => name(node) === 'w:style')) {
    const styleId = attribute(style, 'styleId')
    if (!styleId || ids.has(styleId)) throw new Error('Duplicate or missing Word style identifier')
    ids.add(styleId)
    const runProperties = children(style).filter(node => name(node) === 'w:rPr')
    const paragraphProperties = children(style).filter(node => name(node) === 'w:pPr')
    if (runProperties.length > 1 || paragraphProperties.length > 1) throw new Error('Duplicate Word style properties')
    const priority = scalarValue(style, 'w:uiPriority')
    styles.push({
      styleId,
      type: attribute(style, 'type') || 'paragraph',
      name: scalarValue(style, 'w:name'),
      basedOn: scalarValue(style, 'w:basedOn'),
      next: scalarValue(style, 'w:next'),
      link: scalarValue(style, 'w:link'),
      uiPriority: priority && /^\d+$/.test(priority) ? Number(priority) : undefined,
      isDefault: truthy(attribute(style, 'default')),
      runProperties: runProperties.length ? raw(xml, runProperties[0]) : undefined,
      paragraphProperties: paragraphProperties.length ? raw(xml, paragraphProperties[0]) : undefined,
      preservedChildren: children(style)
        .filter(node => !knownStyleChildren.has(name(node)) && !(node.type === 'text' && !node.data.trim()))
        .map(node => raw(xml, node))
    })
  }
  const rootPrefix = 'name' in root && root.name.includes(':') ? root.name.split(':')[0] : ''
  return {
    checksum: digest(part.data),
    namespace: uri,
    prefix: rootPrefix,
    docDefaults,
    styles,
    defaultParagraphStyleId: styles.find(style => style.type === 'paragraph' && style.isDefault)?.styleId,
    defaultCharacterStyleId: styles.find(style => style.type === 'character' && style.isDefault)?.styleId
  }
}

/** JSON-safe summary for canonical metadata (parent-owned schema integration). */
export function importStyleSummary(parts: OoxmlZipPart[]): Record<string, unknown> | null {
  const catalog = readStyleCatalog(parts)
  if (!catalog) return null
  return {
    version: 1,
    checksum: 'sha256:' + catalog.checksum,
    defaultParagraphStyleId: catalog.defaultParagraphStyleId ?? null,
    defaultCharacterStyleId: catalog.defaultCharacterStyleId ?? null,
    styles: catalog.styles.map(style => ({
      styleId: style.styleId, type: style.type, name: style.name ?? null,
      basedOn: style.basedOn ?? null, next: style.next ?? null, link: style.link ?? null,
      isDefault: style.isDefault
    }))
  }
}

/** Verify a previously imported summary still matches the captured part bytes. */
export function verifyStyleSummary(parts: OoxmlZipPart[], summary: Record<string, unknown>): void {
  const catalog = readStyleCatalog(parts)
  if (!catalog || catalog.checksum !== String((summary as { checksum?: string }).checksum || '').replace(/^sha256:/, '')) {
    throw new Error('Word styles part does not match its imported summary')
  }
}

// ─── Conservative style editing ──────────────────────────────────────────────

/**
 * XML-safe text: no disallowed control characters and no unpaired UTF-16
 * surrogates. Paired supplementary characters are legal XML and pass.
 */
export const isXmlSafeText = (value: string): boolean =>
  !/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f-\u0084\u0086-\u009f\ufffe\uffff]/.test(value) &&
  !/[\ud800-\udbff](?![\udc00-\udfff])|(?<![\ud800-\udbff])[\udc00-\udfff]/.test(value)

const BOOLEAN_VALUES = new Set(['1', '0', 'true', 'false', 'on', 'off'])
const THEME_COLOR_NAMES = new Set(['dark1', 'light1', 'dark2', 'light2', 'text1', 'background1', 'text2',
  'background2', 'accent1', 'accent2', 'accent3', 'accent4', 'accent5', 'accent6', 'hyperlink', 'followedHyperlink'])
const THEME_FONT_KEYS = new Set(['majorAscii', 'majorHAnsi', 'majorEastAsia', 'majorBidi', 'majorCs',
  'minorAscii', 'minorHAnsi', 'minorEastAsia', 'minorBidi', 'minorCs'])
const UNDERLINE_VALUES = new Set(['none', 'single', 'words', 'double', 'thick', 'dotted', 'dottedHeavy', 'dash',
  'dashedHeavy', 'dashLong', 'dashLongHeavy', 'dotDash', 'dashDotHeavy', 'dotDotDash', 'dashDotDotHeavy', 'wave',
  'wavyHeavy', 'wavyDouble'])
const HIGHLIGHT_VALUES = new Set(['none', 'black', 'blue', 'cyan', 'green', 'magenta', 'red', 'yellow', 'white',
  'darkBlue', 'darkCyan', 'darkGreen', 'darkMagenta', 'darkRed', 'darkYellow', 'darkGray', 'lightGray'])
const JC_VALUES = new Set(['left', 'center', 'right', 'both', 'mediumKashida', 'distribute', 'numTab', 'highKashida',
  'lowKashida', 'thaiDistribute', 'start', 'end'])
const VERT_ALIGN_VALUES = new Set(['baseline', 'superscript', 'subscript'])
const TEXT_ALIGNMENT_VALUES = new Set(['top', 'center', 'baseline', 'bottom', 'auto'])
const EFFECT_VALUES = new Set(['none', 'blinkBackground', 'lights', 'antsBlack', 'antsRed', 'shimmer', 'sparkle'])
const EM_VALUES = new Set(['none', 'dot', 'comma', 'circle', 'underDot'])
const LINE_RULE_VALUES = new Set(['auto', 'exact', 'atLeast'])
const BORDER_VALUES = new Set(['nil', 'none', 'single', 'thick', 'double', 'dotted', 'dashed', 'dotDash', 'dotDotDash',
  'triple', 'thinThickSmallGap', 'thickThinSmallGap', 'thinThickThinSmallGap', 'thinThickMediumGap', 'thickThinMediumGap',
  'thinThickThinMediumGap', 'thinThickLargeGap', 'thickThinLargeGap', 'thinThickThinLargeGap', 'wave', 'doubleWave',
  'dashSmallGap', 'dashDotStroked', 'threeDEmboss', 'threeDEngrave', 'outset', 'inset'])
const TEXT_DIRECTION_VALUES = new Set(['lrTb', 'tbRl', 'btLr', 'lrTbV', 'tbRlV', 'tbLrV'])
const COMBINE_BRACKET_VALUES = new Set(['none', 'round', 'square', 'angle', 'curly'])

type AttrSpec =
  | { kind: 'boolean' } | { kind: 'color' } | { kind: 'themeColor' } | { kind: 'tintShade' }
  | { kind: 'int'; min: number; max: number } | { kind: 'text'; max: number }
  | { kind: 'enum'; values: Set<string> } | { kind: 'font' } | { kind: 'themeFont' }

interface StylePropertySpec {
  /** Allowed attribute local names; attributes are always optional (empty element = toggle on). */
  attrs: Record<string, AttrSpec>
  /** Attribute groups where at most one member may be set (e.g. val vs themeColor). */
  exclusive?: string[][]
}

const flag = (): AttrSpec => ({ kind: 'boolean' })
const int = (min: number, max: number): AttrSpec => ({ kind: 'int', min, max })
const text = (max: number): AttrSpec => ({ kind: 'text', max })
const enumeration = (values: Set<string>): AttrSpec => ({ kind: 'enum', values })

const FLAG_SPEC: StylePropertySpec = { attrs: { val: flag() } }
const COLOR_SPEC: StylePropertySpec = {
  attrs: { val: { kind: 'color' }, themeColor: { kind: 'themeColor' }, themeTint: { kind: 'tintShade' }, themeShade: { kind: 'tintShade' } },
  exclusive: [['val', 'themeColor'], ['themeTint', 'themeShade']]
}

/** Scalar style properties these adapters author; anything else refuses rather than guessing semantics. */
const SUPPORTED_STYLE_PROPERTIES: Record<'rPr' | 'pPr', Record<string, StylePropertySpec>> = {
  rPr: {
    'w:b': FLAG_SPEC, 'w:bCs': FLAG_SPEC, 'w:i': FLAG_SPEC, 'w:iCs': FLAG_SPEC, 'w:caps': FLAG_SPEC,
    'w:smallCaps': FLAG_SPEC, 'w:strike': FLAG_SPEC, 'w:dstrike': FLAG_SPEC, 'w:outline': FLAG_SPEC,
    'w:shadow': FLAG_SPEC, 'w:emboss': FLAG_SPEC, 'w:imprint': FLAG_SPEC, 'w:noProof': FLAG_SPEC,
    'w:snapToGrid': FLAG_SPEC, 'w:vanish': FLAG_SPEC, 'w:webHidden': FLAG_SPEC, 'w:rtl': FLAG_SPEC,
    'w:cs': FLAG_SPEC, 'w:specVanish': FLAG_SPEC,
    'w:rFonts': {
      attrs: { ascii: { kind: 'font' }, hAnsi: { kind: 'font' }, eastAsia: { kind: 'font' }, cs: { kind: 'font' },
        asciiTheme: { kind: 'themeFont' }, hAnsiTheme: { kind: 'themeFont' }, eastAsiaTheme: { kind: 'themeFont' }, cstheme: { kind: 'themeFont' } },
      exclusive: [['ascii', 'asciiTheme'], ['hAnsi', 'hAnsiTheme']]
    },
    'w:color': COLOR_SPEC,
    'w:shd': {
      attrs: { val: enumeration(new Set(['nil', 'clear', 'solid'])), color: { kind: 'color' }, fill: { kind: 'color' },
        themeColor: { kind: 'themeColor' }, themeFill: { kind: 'themeColor' },
        themeTint: { kind: 'tintShade' }, themeShade: { kind: 'tintShade' } },
      exclusive: [['color', 'themeColor'], ['fill', 'themeFill'], ['themeTint', 'themeShade']]
    },
    'w:spacing': { attrs: { val: int(-31680, 31680) } },
    'w:w': { attrs: { val: int(1, 32767) } },
    'w:kern': { attrs: { val: int(0, 32767) } },
    'w:position': { attrs: { val: int(-1584, 1584) } },
    'w:sz': { attrs: { val: int(2, 32767) } },
    'w:szCs': { attrs: { val: int(2, 32767) } },
    'w:highlight': { attrs: { val: enumeration(HIGHLIGHT_VALUES) } },
    'w:u': { attrs: { val: enumeration(UNDERLINE_VALUES) } },
    'w:effect': { attrs: { val: enumeration(EFFECT_VALUES) } },
    'w:em': { attrs: { val: enumeration(EM_VALUES) } },
    'w:vertAlign': { attrs: { val: enumeration(VERT_ALIGN_VALUES) } },
    'w:lang': { attrs: { val: text(84), bidi: text(84), eastAsia: text(84) } },
    'w:bdr': {
      attrs: { val: enumeration(BORDER_VALUES), sz: int(0, 96), space: int(0, 31), color: { kind: 'color' },
        themeColor: { kind: 'themeColor' }, themeTint: { kind: 'tintShade' }, themeShade: { kind: 'tintShade' },
        shadow: flag(), frame: flag() },
      exclusive: [['color', 'themeColor'], ['themeTint', 'themeShade']]
    },
    'w:fitText': { attrs: { val: int(-31680, 31680), id: int(0, 31680) } },
    'w:eastAsianLayout': {
      attrs: { id: int(0, 2147483647), combine: flag(), combineBrackets: enumeration(COMBINE_BRACKET_VALUES),
        vert: flag(), vertCompress: flag() }
    },
    'w:oMath': FLAG_SPEC
  },
  pPr: {
    'w:keepNext': FLAG_SPEC, 'w:keepLines': FLAG_SPEC, 'w:pageBreakBefore': FLAG_SPEC, 'w:widowControl': FLAG_SPEC,
    'w:suppressLineNumbers': FLAG_SPEC, 'w:suppressAutoHyphens': FLAG_SPEC, 'w:bidi': FLAG_SPEC,
    'w:adjustRightInd': FLAG_SPEC, 'w:contextualSpacing': FLAG_SPEC, 'w:snapToGrid': FLAG_SPEC,
    'w:kinsoku': FLAG_SPEC, 'w:wordWrap': FLAG_SPEC, 'w:overflowPunct': FLAG_SPEC, 'w:topLinePunct': FLAG_SPEC,
    'w:autoSpaceDE': FLAG_SPEC, 'w:autoSpaceDN': FLAG_SPEC, 'w:mirrorIndents': FLAG_SPEC, 'w:suppressOverlap': FLAG_SPEC,
    'w:jc': { attrs: { val: enumeration(JC_VALUES) } },
    'w:textDirection': { attrs: { val: enumeration(TEXT_DIRECTION_VALUES) } },
    'w:textAlignment': { attrs: { val: enumeration(TEXT_ALIGNMENT_VALUES) } },
    'w:outlineLvl': { attrs: { val: int(0, 9) } },
    'w:spacing': {
      attrs: { before: int(0, 31680), after: int(0, 31680), line: int(0, 31680), lineRule: enumeration(LINE_RULE_VALUES) }
    },
    'w:ind': { attrs: { left: int(-31680, 31680), right: int(-31680, 31680), firstLine: int(0, 31680), hanging: int(0, 31680) } },
    'w:shd': COLOR_SPEC
  }
}

/** Complex properties hold child elements; authoring them through the scalar adapters is never supported. */
const COMPLEX_STYLE_PROPERTIES = new Set(['w:tabs', 'w:numPr', 'w:pBdr', 'w:framePr', 'w:sectPr', 'w:rPr', 'w:pPr'])

/**
 * Validate a scalar style property edit against the supported OOXML subset.
 * Unknown tags, complex (child-bearing) properties, unknown attributes,
 * out-of-range values, conflicting attribute groups (e.g. `val` together with
 * `themeColor`) and XML-unsafe strings refuse with a precise reason. Captured
 * unknown XML is never validated here — this gates authored edits only.
 */
export function validateStylePropertyEdit(section: 'rPr' | 'pPr', tag: string, attributes: Record<string, string>): void {
  if (!/^w:[A-Za-z]+$/.test(tag)) throw new Error(`Unsupported Word style property name: ${tag}`)
  if (COMPLEX_STYLE_PROPERTIES.has(tag)) {
    throw new Error(`Complex Word style property ${tag} cannot be authored as a scalar; removal of plain captures is supported`)
  }
  const spec = SUPPORTED_STYLE_PROPERTIES[section][tag]
  if (!spec) throw new Error(`Unsupported Word style property for authoring: ${tag} (captured values are preserved, not editable)`)
  const keys = Object.keys(attributes)
  if (keys.length > 16) throw new Error('Word style property attribute budget exceeded')
  for (const [key, value] of Object.entries(attributes)) {
    if (!/^[A-Za-z][A-Za-z0-9]*$/.test(key)) {
      throw new Error(`Invalid Word style property attribute: ${key} (namespaced or prefixed attributes refuse)`)
    }
    const attrSpec = spec.attrs[key]
    if (!attrSpec) throw new Error(`Unsupported attribute ${key} on Word style property ${tag}`)
    if (typeof value !== 'string' || !isXmlSafeText(value)) throw new Error(`XML-unsafe value for ${tag} ${key}`)
    switch (attrSpec.kind) {
      case 'boolean':
        if (!BOOLEAN_VALUES.has(value)) throw new Error(`Invalid boolean value "${value}" for ${tag}`)
        break
      case 'color':
        if (value !== 'auto' && !/^[0-9a-fA-F]{6}$/.test(value)) throw new Error(`Invalid Word color value: ${value}`)
        break
      case 'themeColor':
        if (!THEME_COLOR_NAMES.has(value)) throw new Error(`Unknown Word theme color: ${value}`)
        break
      case 'tintShade':
        if (!/^[0-9a-fA-F]{2}$/.test(value)) throw new Error(`Invalid Word theme tint/shade: ${value}`)
        break
      case 'themeFont':
        if (!THEME_FONT_KEYS.has(value)) throw new Error(`Unknown Word theme font key: ${value}`)
        break
      case 'int':
        if (!/^-?\d+$/.test(value) || Number(value) < attrSpec.min || Number(value) > attrSpec.max) {
          throw new Error(`Word style property ${tag} ${key} out of range: ${value}`)
        }
        break
      case 'enum':
        if (!attrSpec.values.has(value)) throw new Error(`Unsupported value "${value}" for ${tag}`)
        break
      case 'font':
        if (!value.length || value.length > 128) throw new Error(`Invalid font value for ${tag} ${key}`)
        break
      case 'text':
        if (!value.length || value.length > attrSpec.max) throw new Error(`Invalid text value for ${tag} ${key}`)
        break
    }
  }
  for (const group of spec.exclusive || []) {
    const present = group.filter(key => keys.includes(key))
    if (present.length > 1) throw new Error(`Conflicting Word style attributes on ${tag}: ${present.join(' vs ')}`)
  }
}

/** Validate a removal target: any well-formed scalar/complex tag may be removed (nonempty captures still refuse at edit time). */
export function validateStylePropertyRemoval(tag: string): void {
  if (!/^w:[A-Za-z]+$/.test(tag)) throw new Error(`Unsupported Word style property name: ${tag}`)
}

/** Validate every authored property map of a style definition (run and paragraph sections). */
export function validateStyleAuthoringProperties(definition: OoxmlStyleAuthoring): void {
  for (const [tag, attrs] of Object.entries(definition.runProperties || {})) validateStylePropertyEdit('rPr', tag, attrs)
  for (const [tag, attrs] of Object.entries(definition.paragraphProperties || {})) validateStylePropertyEdit('pPr', tag, attrs)
}


/** Schema order used only to place newly inserted scalar elements. */
const STYLE_CHILD_ORDER = ['w:name', 'w:aliases', 'w:basedOn', 'w:next', 'w:link', 'w:autoRedefine', 'w:hidden',
  'w:uiPriority', 'w:semiHidden', 'w:unhideWhenUsed', 'w:qFormat', 'w:locked', 'w:personal', 'w:rsid', 'w:pPr', 'w:rPr']
const RUN_PROPERTY_ORDER = ['w:rStyle', 'w:rFonts', 'w:b', 'w:bCs', 'w:i', 'w:iCs', 'w:caps', 'w:smallCaps', 'w:strike',
  'w:dstrike', 'w:outline', 'w:shadow', 'w:emboss', 'w:imprint', 'w:noProof', 'w:snapToGrid', 'w:vanish', 'w:webHidden',
  'w:color', 'w:spacing', 'w:w', 'w:kern', 'w:position', 'w:sz', 'w:szCs', 'w:highlight', 'w:u', 'w:effect', 'w:bdr',
  'w:shd', 'w:fitText', 'w:vertAlign', 'w:rtl', 'w:cs', 'w:em', 'w:lang', 'w:eastAsianLayout', 'w:specVanish', 'w:oMath']
const PARAGRAPH_PROPERTY_ORDER = ['w:pStyle', 'w:keepNext', 'w:keepLines', 'w:pageBreakBefore', 'w:framePr', 'w:widowControl',
  'w:numPr', 'w:suppressLineNumbers', 'w:pBdr', 'w:shd', 'w:tabs', 'w:suppressAutoHyphens', 'w:kinsoku', 'w:wordWrap',
  'w:overflowPunct', 'w:topLinePunct', 'w:autoSpaceDE', 'w:autoSpaceDN', 'w:bidi', 'w:adjustRightInd', 'w:snapToGrid',
  'w:spacing', 'w:ind', 'w:contextualSpacing', 'w:mirrorIndents', 'w:suppressOverlap', 'w:jc', 'w:textDirection',
  'w:textAlignment', 'w:outlineLvl', 'w:rPr', 'w:sectPr']

/** Append a fragment at the end of an element, expanding self-closing tags safely. */
function appendToElement(xml: string, node: XmlNode, fragment: string): string {
  const nodeXml = raw(xml, node)
  const opening = nodeXml.match(/^<[^>]+>/)?.[0]
  if (!opening) throw new Error('Word XML element range unavailable')
  if (opening.endsWith('/>')) {
    return xml.slice(0, node.startIndex!) + opening.slice(0, -2) + '>' + fragment +
      `</${'name' in node ? node.name : ''}>` + xml.slice(node.endIndex! + 1)
  }
  const closing = xml.lastIndexOf('</', node.endIndex!)
  if (closing < 0) throw new Error('Word styles closing range unavailable')
  return xml.slice(0, closing) + fragment + xml.slice(closing)
}

function orderedInsert(xml: string, parent: XmlNode, order: string[], fragment: string): string {
  const siblings = children(parent).filter(node => name(node))
  const index = order.indexOf(fragment.match(/^<([\w:]+)/)![1])
  const after = index < 0 ? [] : siblings.filter(node => {
    const siblingIndex = order.indexOf(name(node))
    return siblingIndex > index
  })
  const anchor = after[0]
  if (anchor) return xml.slice(0, anchor.startIndex!) + fragment + xml.slice(anchor.startIndex!)
  return appendToElement(xml, parent, fragment)
}

/**
 * Ordered-insert into a raw captured `<w:rPr>`/`<w:pPr>` fragment. The
 * fragment is re-parsed inside a wrapper that re-binds the captured Word
 * namespace, so sibling names resolve (an unbound fragment prefix would parse
 * as `other:*` and break ordering); wrapper offsets are then stripped.
 */
function orderedInsertIntoSection(sectionXml: string, uri: string, order: string[], fragment: string): string {
  const wrapOpen = `<w:wrap xmlns:w="${escapeXml(uri)}">`
  const wrapClose = '</w:wrap>'
  const wrapped = wrapOpen + sectionXml + wrapClose
  const parsed = parseXml(wrapped)
  const wrap = children(parsed as unknown as XmlNode).find(node => name(node) === 'w:wrap')
  const section = wrap && children(wrap).find(node => name(node))
  if (!wrap || !section || !['w:rPr', 'w:pPr'].includes(name(section))) throw new Error('Word style section range unavailable')
  const updated = orderedInsert(wrapped, section, order, fragment)
  if (!updated.startsWith(wrapOpen) || !updated.endsWith(wrapClose)) throw new Error('Word style section range unavailable')
  return updated.slice(wrapOpen.length, updated.length - wrapClose.length)
}

/** Word attributes that conflict semantically when a sibling attribute is set explicitly. */
const CONTROLLED_ATTRIBUTES: Record<string, string[]> = {
  'w:color': ['val', 'themeColor', 'themeTint', 'themeShade'],
  'w:rFonts': ['ascii', 'hAnsi', 'asciiTheme', 'hAnsiTheme'],
  'w:shd': ['val', 'color', 'fill', 'themeColor', 'themeFill', 'themeTint', 'themeShade', 'themeFillTint', 'themeFillShade'],
  'w:bdr': ['val', 'color', 'themeColor', 'themeTint', 'themeShade']
}

/** Rebuild a scalar property element, replacing controlled Word attributes and retaining all others. */
function rebuildScalar(tag: string, attributes: Record<string, string | undefined>, original: XmlNode | undefined): string {
  if (original && children(original).some(node => !(node.type === 'text' && !node.data.trim()))) {
    throw new Error('Unsupported nonempty Word style property')
  }
  const controlled = new Set([...Object.keys(attributes), ...(CONTROLLED_ATTRIBUTES[tag] || [])])
  const attrs = original && 'attribs' in original ? { ...original.attribs } : {}
  for (const key of Object.keys(attrs)) {
    const [prefix, local] = key.split(':')
    if (original && controlled.has(local) && WORD_NAMESPACES.has(namespace(original, prefix) || '')) delete attrs[key]
  }
  for (const [local, value] of Object.entries(attributes)) {
    if (value !== undefined) attrs[`w:${local}`] = value
  }
  return `<${tag}${Object.entries(attrs).map(([key, value]) => ` ${key}="${escapeXml(value)}"`).join('')}/>`
}

function locateStyle(parts: OoxmlZipPart[], styleId: string): { part: OoxmlZipPart; xml: string; root: XmlNode; style: XmlNode; namespace: string } {
  const part = findStylesPart(parts)
  if (!part) throw new Error('Word style editing requires a captured styles part')
  const { xml, root, namespace: uri } = stylesRoot(part)
  const matches = children(root).filter(node => name(node) === 'w:style' && attribute(node, 'styleId') === styleId)
  if (matches.length !== 1) throw new Error(matches.length ? 'Duplicate Word style identifier' : 'Word style is not defined in the captured package')
  return { part, xml, root, style: matches[0], namespace: uri }
}

/**
 * Replace or remove scalar run/paragraph properties of an arbitrary captured
 * style (e.g. `w:color`, `w:sz`, `w:spacing`). Unknown sibling properties and
 * uncontrolled attributes are retained byte-for-byte. `attributes === null`
 * removes the property; nonempty unknown property content refuses.
 */
export function setStyleProperty(parts: OoxmlZipPart[], styleId: string, section: 'rPr' | 'pPr', tag: string,
  attributes: Record<string, string | undefined> | null): void {
  if (attributes === null) validateStylePropertyRemoval(tag)
  else {
    const concrete: Record<string, string> = {}
    for (const [key, value] of Object.entries(attributes)) if (value !== undefined) concrete[key] = value
    validateStylePropertyEdit(section, tag, concrete)
  }
  const { part, xml, style, namespace: uri } = locateStyle(parts, styleId)
  const order = section === 'rPr' ? RUN_PROPERTY_ORDER : PARAGRAPH_PROPERTY_ORDER
  const sectionTag = section === 'rPr' ? 'w:rPr' : 'w:pPr'
  const sections = children(style).filter(node => name(node) === sectionTag)
  if (sections.length > 1) throw new Error('Duplicate Word style properties')
  let sectionNode = sections[0]
  if (!sectionNode && attributes === null) return
  if (!sectionNode) {
    const fragment = `<${sectionTag}>${rebuildScalar(tag, attributes!, undefined)}</${sectionTag}>`
    const updated = orderedInsert(xml, style, STYLE_CHILD_ORDER, fragment)
    part.data = Buffer.from(updated)
    return
  }
  const matches = children(sectionNode).filter(node => name(node) === tag)
  if (matches.length > 1) throw new Error('Duplicate Word style property')
  const original = matches[0]
  if (original && children(original).some(node => !(node.type === 'text' && !node.data.trim()))) {
    throw new Error('Unsupported nonempty Word style property')
  }
  const sectionXml = raw(xml, sectionNode)
  let replaced: string
  if (attributes === null) {
    if (!original) return
    replaced = sectionXml.slice(0, original.startIndex! - sectionNode.startIndex!) +
      sectionXml.slice(original.endIndex! + 1 - sectionNode.startIndex!)
  } else if (original) {
    replaced = sectionXml.slice(0, original.startIndex! - sectionNode.startIndex!) +
      rebuildScalar(tag, attributes, original) + sectionXml.slice(original.endIndex! + 1 - sectionNode.startIndex!)
  } else {
    replaced = orderedInsertIntoSection(sectionXml, uri, order, rebuildScalar(tag, attributes, undefined))
  }
  part.data = Buffer.from(xml.slice(0, sectionNode.startIndex!) + replaced + xml.slice(sectionNode.endIndex! + 1))
}

/**
 * Update style metadata scalars (`w:name`, `w:basedOn`, `w:next`, `w:link`).
 * A `null` value removes the scalar when it has no unknown content.
 */
export function setStyleMetadata(parts: OoxmlZipPart[], styleId: string,
  metadata: { name?: string | null; basedOn?: string | null; next?: string | null; link?: string | null }): void {
  const { part, xml, style } = locateStyle(parts, styleId)
  let current = xml
  let offset = 0
  for (const [key, tag] of [['name', 'w:name'], ['basedOn', 'w:basedOn'], ['next', 'w:next'], ['link', 'w:link']] as const) {
    const value = metadata[key]
    if (value === undefined) continue
    if (value !== null && (value.length > 255 || !value.trim() || !isXmlSafeText(value))) {
      throw new Error('Invalid Word style metadata value')
    }
    const matches = children(style).filter(node => name(node) === tag)
    if (matches.length > 1) throw new Error('Duplicate Word style metadata')
    const original = matches[0]
    if (original && children(original).some(node => !(node.type === 'text' && !node.data.trim()))) {
      throw new Error('Unsupported nonempty Word style metadata')
    }
    if (value === null) {
      if (!original) continue
      current = current.slice(0, original.startIndex! + offset) + current.slice(original.endIndex! + 1 + offset)
      offset -= original.endIndex! + 1 - original.startIndex!
    } else if (original) {
      const fragment = rebuildScalar(tag, { val: value }, original)
      current = current.slice(0, original.startIndex! + offset) + fragment + current.slice(original.endIndex! + 1 + offset)
      offset += fragment.length - (original.endIndex! + 1 - original.startIndex!)
    } else {
      const fragment = rebuildScalar(tag, { val: value }, undefined)
      const reparsed = parseXml(current)
      const restyled = find(reparsed as unknown as XmlNode, 'w:style').find(node => attribute(node, 'styleId') === styleId)!
      const before = current.length
      current = orderedInsert(current, restyled, STYLE_CHILD_ORDER, fragment)
      offset += current.length - before
    }
  }
  part.data = Buffer.from(current)
}

/**
 * Reciprocal paragraph/character style linking (Word "linked styles").
 *
 * A paragraph style may link to at most one character style and vice versa
 * (`w:link` on both sides). `characterStyleId === null` unlinks the pairing:
 * the reciprocal `w:link` is cleared only when it points back at this
 * paragraph style, so an unrelated pairing is never silently broken. Type
 * mismatches (non-paragraph source, non-character target), self-links and
 * targets already linked to a different paragraph style refuse; every other
 * captured metadata byte is retained. Relinking clears the previous
 * reciprocal link first, keeping the invariant that a link is one-to-one.
 */
export function linkStyles(parts: OoxmlZipPart[], paragraphStyleId: string, characterStyleId: string | null): void {
  const catalog = readStyleCatalog(parts)
  if (!catalog) throw new Error('Word style linking requires a captured styles part')
  const paragraph = catalog.styles.find(style => style.styleId === paragraphStyleId)
  if (!paragraph) throw new Error('Word style is not defined in the captured package')
  if (paragraph.type !== 'paragraph') throw new Error('Word linked styles require a paragraph style source')
  if (characterStyleId === null) {
    const current = paragraph.link ?? null
    if (current) {
      const linked = catalog.styles.find(style => style.styleId === current)
      if (linked && (linked.link ?? null) === paragraphStyleId) setStyleMetadata(parts, current, { link: null })
    }
    setStyleMetadata(parts, paragraphStyleId, { link: null })
    return
  }
  if (!/^[A-Za-z0-9_][A-Za-z0-9_ .-]{0,254}$/.test(characterStyleId)) throw new Error('Invalid Word style reference')
  if (characterStyleId === paragraphStyleId) throw new Error('Word style cannot link to itself')
  const character = catalog.styles.find(style => style.styleId === characterStyleId)
  if (!character) throw new Error('Word style is not defined in the captured package')
  if (character.type !== 'character') throw new Error('Word linked styles require a character style target')
  const characterLink = character.link ?? null
  if (characterLink !== null && characterLink !== paragraphStyleId) {
    throw new Error('Word character style is already linked to another paragraph style')
  }
  const current = paragraph.link ?? null
  if (current && current !== characterStyleId) {
    const previous = catalog.styles.find(style => style.styleId === current)
    if (previous && (previous.link ?? null) === paragraphStyleId) setStyleMetadata(parts, current, { link: null })
  }
  setStyleMetadata(parts, paragraphStyleId, { link: characterStyleId })
  setStyleMetadata(parts, characterStyleId, { link: paragraphStyleId })
}

export interface OoxmlStyleAuthoring {
  styleId: string
  type: OoxmlStyleType
  name: string
  basedOn?: string
  next?: string
  link?: string
  /** Scalar run properties as tag → attributes (e.g. `{ 'w:color': { val: 'FF0000' } }`). */
  runProperties?: Record<string, Record<string, string>>
  paragraphProperties?: Record<string, Record<string, string>>
}

/** Add a brand-new arbitrary style definition; existing identifiers refuse. */
export function defineStyle(parts: OoxmlZipPart[], definition: OoxmlStyleAuthoring): void {
  const part = findStylesPart(parts)
  if (!part) throw new Error('Word style authoring requires a captured styles part')
  if (!/^[A-Za-z0-9_][A-Za-z0-9_ .-]{0,254}$/.test(definition.styleId)) throw new Error('Invalid Word style identifier')
  if (!definition.name.trim() || definition.name.length > 255 || !isXmlSafeText(definition.name)) {
    throw new Error('Invalid Word style name')
  }
  for (const ref of [definition.basedOn, definition.next, definition.link]) {
    if (ref !== undefined && !/^[A-Za-z0-9_][A-Za-z0-9_ .-]{0,254}$/.test(ref)) throw new Error('Invalid Word style reference')
  }
  validateStyleAuthoringProperties(definition)
  const { xml, root, namespace: uri } = stylesRoot(part)
  if (children(root).some(node => name(node) === 'w:style' && attribute(node, 'styleId') === definition.styleId)) {
    throw new Error('Word style identifier already exists')
  }
  const render = (tag: string, attrs: Record<string, string>) =>
    `<${tag}${Object.entries(attrs).map(([key, value]) => ` w:${key}="${escapeXml(value)}"`).join('')}/>`
  const run = Object.entries(definition.runProperties || {}).map(([tag, attrs]) => render(tag, attrs)).join('')
  const paragraph = Object.entries(definition.paragraphProperties || {}).map(([tag, attrs]) => render(tag, attrs)).join('')
  const fragment = `<w:style xmlns:w="${escapeXml(uri)}" w:type="${definition.type}" w:styleId="${escapeXml(definition.styleId)}">` +
    `<w:name w:val="${escapeXml(definition.name)}"/>` +
    (definition.basedOn ? `<w:basedOn w:val="${escapeXml(definition.basedOn)}"/>` : '') +
    (definition.next ? `<w:next w:val="${escapeXml(definition.next)}"/>` : '') +
    (definition.link ? `<w:link w:val="${escapeXml(definition.link)}"/>` : '') +
    (paragraph ? `<w:pPr>${paragraph}</w:pPr>` : '') + (run ? `<w:rPr>${run}</w:rPr>` : '') + '</w:style>'
  const closing = xml.lastIndexOf('</', root.endIndex!)
  if (closing < 0) throw new Error('Word styles closing range unavailable')
  part.data = Buffer.from(xml.slice(0, closing) + fragment + xml.slice(closing))
}

/**
 * Toggle the `w:default` flag of a style, preserving uniqueness per type.
 * Setting a style as default clears the flag on every other captured style of
 * the same type (Word semantics: exactly one default per style type);
 * clearing removes the attribute only. Only paragraph/character/table styles
 * may be defaults — numbering styles refuse. Edits splice bounded attribute
 * ranges on style opening tags; all other bytes are retained. The result can
 * legitimately leave a type with no default (Word then applies docDefaults).
 */
export function setStyleDefault(parts: OoxmlZipPart[], styleId: string, isDefault: boolean): void {
  const { part, xml, root, style } = locateStyle(parts, styleId)
  const type = attribute(style, 'type') || 'paragraph'
  if (type === 'numbering') throw new Error('Word numbering styles cannot be document defaults')
  const edits: Array<{ start: number; end: number; replacement: string }> = []
  const openingTag = (node: XmlNode): { text: string; start: number; end: number } => {
    const nodeXml = raw(xml, node)
    const opening = nodeXml.match(/^<[^>]+>/)?.[0]
    if (!opening) throw new Error('Word style element range unavailable')
    return { text: opening, start: node.startIndex!, end: node.startIndex! + opening.length }
  }
  const rewriteFlag = (node: XmlNode, enable: boolean): void => {
    const prefix = 'name' in node && node.name.includes(':') ? node.name.split(':')[0] + ':' : ''
    const target = openingTag(node)
    const attrPattern = new RegExp(`\\s${prefix}default="[^"]*"`)
    const stripped = target.text.replace(attrPattern, '')
    const next = enable
      ? (attrPattern.test(target.text)
        ? target.text.replace(attrPattern, ` ${prefix}default="1"`)
        : stripped.replace(/^(<[\w:]+)/, `$1 ${prefix}default="1"`))
      : stripped
    if (next !== target.text) edits.push({ start: target.start, end: target.end, replacement: next })
  }
  if (isDefault) {
    for (const other of children(root).filter(node => name(node) === 'w:style')) {
      if (attribute(other, 'styleId') !== styleId &&
        (attribute(other, 'type') || 'paragraph') === type && truthy(attribute(other, 'default'))) {
        rewriteFlag(other, false)
      }
    }
    rewriteFlag(style, true)
  } else {
    rewriteFlag(style, false)
  }
  // Apply edits from last to first so captured offsets stay valid.
  let current = xml
  for (const edit of edits.sort((a, b) => b.start - a.start)) {
    current = current.slice(0, edit.start) + edit.replacement + current.slice(edit.end)
  }
  part.data = Buffer.from(current)
}

/**
 * Replace or remove a scalar property of the document defaults
 * (`w:docDefaults/w:rPrDefault/w:rPr` or the paragraph equivalent).
 * Missing containers are created; unknown defaults content is preserved.
 */
export function setDocDefaultProperty(parts: OoxmlZipPart[], section: 'rPr' | 'pPr', tag: string,
  attributes: Record<string, string | undefined> | null): void {
  if (attributes === null) validateStylePropertyRemoval(tag)
  else {
    const concrete: Record<string, string> = {}
    for (const [key, value] of Object.entries(attributes)) if (value !== undefined) concrete[key] = value
    validateStylePropertyEdit(section, tag, concrete)
  }
  const part = findStylesPart(parts)
  if (!part) throw new Error('Word default editing requires a captured styles part')
  const { xml, root, namespace: uri } = stylesRoot(part)
  const order = section === 'rPr' ? RUN_PROPERTY_ORDER : PARAGRAPH_PROPERTY_ORDER
  const wrapperTag = section === 'rPr' ? 'w:rPrDefault' : 'w:pPrDefault'
  const sectionTag = section === 'rPr' ? 'w:rPr' : 'w:pPr'
  let defaults = children(root).filter(node => name(node) === 'w:docDefaults')
  if (defaults.length > 1) throw new Error('Duplicate Word document defaults')
  if (!defaults.length) {
    if (attributes === null) return
    const fragment = `<w:docDefaults><${wrapperTag}><${sectionTag}>${rebuildScalar(tag, attributes, undefined)}</${sectionTag}></${wrapperTag}></w:docDefaults>`
    const first = children(root).find(node => name(node))
    const updated = first ? xml.slice(0, first.startIndex!) + fragment + xml.slice(first.startIndex!)
      : appendToElement(xml, root, fragment)
    part.data = Buffer.from(updated)
    return
  }
  const defaultsNode = defaults[0]
  const wrappers = children(defaultsNode).filter(node => name(node) === wrapperTag)
  if (wrappers.length > 1) throw new Error('Duplicate Word document defaults')
  if (!wrappers.length) {
    if (attributes === null) return
    const fragment = `<${wrapperTag}><${sectionTag}>${rebuildScalar(tag, attributes, undefined)}</${sectionTag}></${wrapperTag}>`
    part.data = Buffer.from(appendToElement(xml, defaultsNode, fragment))
    return
  }
  const sections = children(wrappers[0]).filter(node => name(node) === sectionTag)
  if (sections.length > 1) throw new Error('Duplicate Word default properties')
  if (!sections.length) {
    if (attributes === null) return
    const fragment = `<${sectionTag}>${rebuildScalar(tag, attributes, undefined)}</${sectionTag}>`
    part.data = Buffer.from(appendToElement(xml, wrappers[0], fragment))
    return
  }
  const sectionNode = sections[0]
  const sectionXml = raw(xml, sectionNode)
  const matches = children(sectionNode).filter(node => name(node) === tag)
  if (matches.length > 1) throw new Error('Duplicate Word default property')
  const original = matches[0]
  if (original && children(original).some(node => !(node.type === 'text' && !node.data.trim()))) {
    throw new Error('Unsupported nonempty Word default property')
  }
  let replaced: string
  if (attributes === null) {
    if (!original) return
    replaced = sectionXml.slice(0, original.startIndex! - sectionNode.startIndex!) +
      sectionXml.slice(original.endIndex! + 1 - sectionNode.startIndex!)
  } else if (original) {
    replaced = sectionXml.slice(0, original.startIndex! - sectionNode.startIndex!) +
      rebuildScalar(tag, attributes, original) + sectionXml.slice(original.endIndex! + 1 - sectionNode.startIndex!)
  } else {
    replaced = orderedInsertIntoSection(sectionXml, uri, order, rebuildScalar(tag, attributes, undefined))
  }
  part.data = Buffer.from(xml.slice(0, sectionNode.startIndex!) + replaced + xml.slice(sectionNode.endIndex! + 1))
}
