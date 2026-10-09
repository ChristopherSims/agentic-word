import { createHash } from 'crypto'
import { posix } from 'path'
import { attribute, children, escapeXml, name, namespace, parseXml, raw, WORD_NAMESPACES, type XmlNode } from './xml'
import { resolveEffectiveParagraphProperties } from './style-resolution'
import type { OoxmlZipPart } from '../ooxml-zip'

/**
 * OOXML numbering (list) adapters: multilevel abstract definitions, numbering
 * instances, level overrides/restarts, continuation and label computation.
 *
 * All edits splice bounded scalar ranges into the captured part; unknown level
 * properties (pPr, rPr, legacy markers, extension elements) and unrelated
 * parts are preserved byte-for-byte. Unsupported formats refuse rather than
 * inventing a label.
 */

export interface OoxmlNumberingLevel {
  ilvl: number
  start: number
  numFmt: string
  lvlText: string
  /** w:suff (tab/space/nothing). */
  suffix?: string
  isLgl: boolean
  /** Level restarts after any level strictly lower than this value; null = never. */
  restart: number | null
  /** Linked paragraph style id (style-linked numbering). */
  pStyle?: string
  indent?: { left?: number; hanging?: number }
  /** Unknown captured children (raw XML) retained on edits. */
  preservedChildren: string[]
}

export interface OoxmlAbstractNumbering {
  abstractNumId: number
  multiLevelType?: string
  /** w:styleLink — numbering-owned style link. */
  styleLink?: string
  levels: OoxmlNumberingLevel[]
}

export interface OoxmlLevelOverride {
  ilvl: number
  startOverride?: number
  /** Full replacement level definition, when captured. */
  level?: OoxmlNumberingLevel
}

export interface OoxmlNumberingInstance {
  numId: number
  abstractNumId: number
  overrides: OoxmlLevelOverride[]
}

export interface OoxmlNumberingCatalog {
  /** sha256 of the raw numbering part. */
  checksum: string
  namespace: string
  partName: string
  abstracts: OoxmlAbstractNumbering[]
  nums: OoxmlNumberingInstance[]
}

const digest = (bytes: Buffer) => createHash('sha256').update(bytes).digest('hex')

/** Resolve the numbering part through document relationships, never by convention alone. */
export function resolveNumberingPartName(parts: OoxmlZipPart[]): string | null {
  const relations = parts.find(part => part.name === 'word/_rels/document.xml.rels')
  const related = (() => {
    if (!relations) return []
    const parsed = parseXml(relations.data.toString('utf8'))
    const roots = parsed.children.filter(node => node.type === 'tag')
    if (roots.length !== 1) throw new Error('Invalid Word relationship root')
    return children(roots[0]).filter(node => 'attribs' in node &&
      typeof node.attribs.Type === 'string' && node.attribs.Type.endsWith('/numbering'))
  })()
  if (related.length > 1) throw new Error('Ambiguous Word numbering relationships')
  if (related.length) {
    const relationship = related[0]
    if (!('attribs' in relationship)) throw new Error('Invalid Word numbering relationship')
    if (relationship.attribs.TargetMode === 'External') throw new Error('External Word numbering is never editable')
    const target = relationship.attribs.Target
    if (!target || /\\|[?#%]|^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(target) || /[\u0000-\u0020]/.test(target)) {
      throw new Error('Unsafe Word numbering target')
    }
    const filename = posix.normalize(target.startsWith('/') ? target.slice(1) : posix.join('word', target))
    if (filename === '..' || filename.startsWith('../')) throw new Error('Unsafe Word numbering target')
    if (!parts.some(part => part.name === filename)) throw new Error('Word numbering relationship target missing')
    return filename
  }
  // Unreferenced parts are never treated as authority.
  return null
}

const integer = (value: string | undefined, fallback: number, max = 0x7fffffff): number => {
  if (value === undefined) return fallback
  if (!/^-?\d+$/.test(value)) throw new Error('Invalid Word numbering value')
  const parsed = Number(value)
  if (parsed < 0 || parsed > max) throw new Error('Word numbering value out of range')
  return parsed
}

const KNOWN_LEVEL_CHILDREN = new Set(['w:start', 'w:numFmt', 'w:lvlRestart', 'w:pStyle', 'w:isLgl', 'w:suff',
  'w:legacy', 'w:lvlText', 'w:lvlPicBulletId', 'w:lvlJc', 'w:pPr', 'w:rPr'])

function parseLevel(level: XmlNode, xml: string): OoxmlNumberingLevel {
  const ilvlValue = attribute(level, 'ilvl')
  if (!ilvlValue || !/^\d$/.test(ilvlValue) || Number(ilvlValue) > 8) throw new Error('Invalid Word numbering level')
  const scalar = (tag: string): string | undefined => {
    const matches = children(level).filter(node => name(node) === tag)
    if (matches.length > 1) throw new Error(`Duplicate Word numbering property ${tag}`)
    const match = matches[0]
    if (match && children(match).some(node => !(node.type === 'text' && !node.data.trim()))) {
      throw new Error(`Unsupported nonempty Word numbering property ${tag}`)
    }
    return match && attribute(match, 'val')
  }
  const restart = scalar('w:lvlRestart')
  const indent = children(level).filter(node => name(node) === 'w:pPr')
    .flatMap(node => children(node).filter(child => name(child) === 'w:ind'))[0]
  const left = indent && attribute(indent, 'left'), hanging = indent && attribute(indent, 'hanging')
  return {
    ilvl: Number(ilvlValue),
    start: integer(scalar('w:start'), 1),
    numFmt: scalar('w:numFmt') || 'decimal',
    lvlText: scalar('w:lvlText') ?? '',
    suffix: scalar('w:suff'),
    isLgl: children(level).some(node => name(node) === 'w:isLgl' && !['0', 'false', 'off'].includes(attribute(node, 'val') || '')),
    restart: restart === undefined ? null /* absent: restart on any higher level */ : integer(restart, 0, 9),
    pStyle: scalar('w:pStyle'),
    indent: left || hanging ? {
      left: left && /^-?\d+$/.test(left) ? Number(left) : undefined,
      hanging: hanging && /^-?\d+$/.test(hanging) ? Number(hanging) : undefined
    } : undefined,
    preservedChildren: children(level)
      .filter(node => !KNOWN_LEVEL_CHILDREN.has(name(node)) && !(node.type === 'text' && !node.data.trim()))
      .map(node => raw(xml, node))
  }
}

/** Parse the captured numbering part; returns null when no numbering is related. */
export function readNumberingCatalog(parts: OoxmlZipPart[]): OoxmlNumberingCatalog | null {
  const partName = resolveNumberingPartName(parts)
  if (!partName) return null
  const part = parts.find(part => part.name === partName)!
  const xml = part.data.toString('utf8')
  const parsed = parseXml(xml)
  const roots = parsed.children.filter(node => node.type === 'tag')
  if (roots.length !== 1 || name(roots[0]) !== 'w:numbering') throw new Error('Unsupported Word numbering root')
  const root = roots[0]
  const prefix = 'name' in root && root.name.includes(':') ? root.name.split(':')[0] : ''
  const uri = namespace(root, prefix)
  if (!uri || !WORD_NAMESPACES.has(uri)) throw new Error('Unsupported Word numbering namespace')
  const abstracts: OoxmlAbstractNumbering[] = []
  const abstractIds = new Set<number>()
  for (const node of children(root).filter(node => name(node) === 'w:abstractNum')) {
    const id = attribute(node, 'abstractNumId')
    if (!id || !/^\d+$/.test(id) || abstractIds.has(Number(id))) throw new Error('Duplicate or invalid Word abstract numbering')
    abstractIds.add(Number(id))
    const styleLink = children(node).filter(child => name(child) === 'w:styleLink')
    if (styleLink.length > 1) throw new Error('Duplicate Word numbering style link')
    const multiLevel = children(node).filter(child => name(child) === 'w:multiLevelType')
    if (multiLevel.length > 1) throw new Error('Duplicate Word numbering type')
    const levels = children(node).filter(child => name(child) === 'w:lvl').map(level => parseLevel(level, xml))
    if (new Set(levels.map(level => level.ilvl)).size !== levels.length) throw new Error('Duplicate Word numbering level')
    abstracts.push({
      abstractNumId: Number(id),
      multiLevelType: multiLevel.length ? attribute(multiLevel[0], 'val') : undefined,
      styleLink: styleLink.length ? attribute(styleLink[0], 'val') : undefined,
      levels: levels.sort((a, b) => a.ilvl - b.ilvl)
    })
  }
  const nums: OoxmlNumberingInstance[] = []
  const numIds = new Set<number>()
  for (const node of children(root).filter(node => name(node) === 'w:num')) {
    const id = attribute(node, 'numId')
    if (!id || !/^\d+$/.test(id) || Number(id) < 1 || numIds.has(Number(id))) throw new Error('Duplicate or invalid Word numbering instance')
    numIds.add(Number(id))
    const abstractRef = children(node).filter(child => name(child) === 'w:abstractNumId')
    if (abstractRef.length !== 1) throw new Error('Word numbering instance requires one abstract reference')
    const overrides: OoxmlLevelOverride[] = []
    for (const override of children(node).filter(child => name(child) === 'w:lvlOverride')) {
      const ilvl = attribute(override, 'ilvl')
      if (!ilvl || !/^\d$/.test(ilvl)) throw new Error('Invalid Word numbering override level')
      const startOverride = children(override).filter(child => name(child) === 'w:startOverride')
      if (startOverride.length > 1) throw new Error('Duplicate Word numbering start override')
      const replacement = children(override).filter(child => name(child) === 'w:lvl')
      if (replacement.length > 1) throw new Error('Duplicate Word numbering override level definition')
      overrides.push({
        ilvl: Number(ilvl),
        startOverride: startOverride.length ? integer(attribute(startOverride[0], 'val'), 1) : undefined,
        level: replacement.length ? parseLevel(replacement[0], xml) : undefined
      })
    }
    if (new Set(overrides.map(override => override.ilvl)).size !== overrides.length) throw new Error('Duplicate Word numbering override')
    nums.push({ numId: Number(id), abstractNumId: integer(attribute(abstractRef[0], 'val'), 0), overrides })
  }
  return { checksum: digest(part.data), namespace: uri, partName, abstracts, nums }
}

/** JSON-safe summary for canonical metadata (parent-owned schema integration). */
export function importNumberingSummary(parts: OoxmlZipPart[]): Record<string, unknown> | null {
  const catalog = readNumberingCatalog(parts)
  if (!catalog) return null
  return {
    version: 1,
    checksum: 'sha256:' + catalog.checksum,
    abstracts: catalog.abstracts.map(abstract => ({
      abstractNumId: abstract.abstractNumId,
      multiLevelType: abstract.multiLevelType ?? null,
      styleLink: abstract.styleLink ?? null,
      levels: abstract.levels.map(level => ({
        ilvl: level.ilvl, start: level.start, numFmt: level.numFmt, lvlText: level.lvlText,
        suffix: level.suffix ?? null, isLgl: level.isLgl, pStyle: level.pStyle ?? null, indent: level.indent ?? null
      }))
    })),
    nums: catalog.nums.map(num => ({
      numId: num.numId, abstractNumId: num.abstractNumId,
      overrides: num.overrides.map(override => ({ ilvl: override.ilvl, startOverride: override.startOverride ?? null }))
    }))
  }
}

// ─── Label computation ───────────────────────────────────────────────────────

const ROMAN: Array<[number, string]> = [[1000, 'M'], [900, 'CM'], [500, 'D'], [400, 'CD'], [100, 'C'], [90, 'XC'],
  [50, 'L'], [40, 'XL'], [10, 'X'], [9, 'IX'], [5, 'V'], [4, 'IV'], [1, 'I']]
const ONES = ['Zero', 'One', 'Two', 'Three', 'Four', 'Five', 'Six', 'Seven', 'Eight', 'Nine', 'Ten', 'Eleven', 'Twelve',
  'Thirteen', 'Fourteen', 'Fifteen', 'Sixteen', 'Seventeen', 'Eighteen', 'Nineteen']
const TENS = ['', '', 'Twenty', 'Thirty', 'Forty', 'Fifty', 'Sixty', 'Seventy', 'Eighty', 'Ninety']
const ORDINALS = ['Zeroth', 'First', 'Second', 'Third', 'Fourth', 'Fifth', 'Sixth', 'Seventh', 'Eighth', 'Ninth', 'Tenth',
  'Eleventh', 'Twelfth', 'Thirteenth', 'Fourteenth', 'Fifteenth', 'Sixteenth', 'Seventeenth', 'Eighteenth', 'Nineteenth',
  'Twentieth']

const cardinalText = (value: number): string =>
  value < 20 ? ONES[value] : value < 100 ? TENS[Math.floor(value / 10)] + (value % 10 ? '-' + ONES[value % 10].toLowerCase() : '') :
    (() => { throw new Error('Unsupported Word cardinal text range') })()

/** Format a counter per OOXML numbering formats; unknown formats refuse. */
export function formatNumberingValue(numFmt: string, value: number): string {
  if (!Number.isInteger(value) || value < 0 || value > 32767) throw new Error('Word numbering counter out of range')
  switch (numFmt) {
    case 'none': return ''
    case 'decimal': return String(value)
    case 'decimalZero': return String(value).padStart(2, '0')
    case 'bullet': return ''
    case 'upperLetter':
    case 'lowerLetter': {
      if (value < 1) throw new Error('Word letter numbering requires a positive counter')
      let letters = '', remaining = value
      while (remaining > 0) {
        remaining--
        letters = String.fromCharCode(65 + (remaining % 26)) + letters
        remaining = Math.floor(remaining / 26)
      }
      return numFmt === 'upperLetter' ? letters : letters.toLowerCase()
    }
    case 'upperRoman':
    case 'lowerRoman': {
      if (value < 1 || value > 3999) throw new Error('Word roman numbering out of range')
      let result = '', remaining = value
      for (const [magnitude, numeral] of ROMAN) while (remaining >= magnitude) { result += numeral; remaining -= magnitude }
      return numFmt === 'upperRoman' ? result : result.toLowerCase()
    }
    case 'ordinal': {
      const mod100 = value % 100
      const suffix = mod100 >= 11 && mod100 <= 13 ? 'th' : ['th', 'st', 'nd', 'rd'][value % 10] || 'th'
      return value + suffix
    }
    case 'cardinalText': return cardinalText(value)
    case 'ordinalText': {
      if (value < 20) return ORDINALS[value]
      if (value < 100) {
        const rest = value % 10
        if (!rest) return ['', '', 'Twentieth', 'Thirtieth', 'Fortieth', 'Fiftieth', 'Sixtieth', 'Seventieth', 'Eightieth', 'Ninetieth'][Math.floor(value / 10)]
        return TENS[Math.floor(value / 10)] + '-' + ORDINALS[rest].toLowerCase()
      }
      throw new Error('Unsupported Word ordinal text range')
    }
    default: throw new Error(`Unsupported Word numbering format: ${numFmt}`)
  }
}

export interface NumberedParagraphRef {
  numId: number
  ilvl?: number
}

export interface NumberingLabel {
  /** Fully substituted label text (e.g. `1.2.` or `•`). */
  label: string
  level: OoxmlNumberingLevel
  /** Counter value of the item's own level. */
  value: number
}

/**
 * Compute labels for a sequence of numbered paragraphs, implementing:
 * - multilevel counters with per-level start values and lvlText substitution,
 * - restarts after higher-level items (w:lvlRestart; absent = any higher level),
 * - per-instance startOverride (w:lvlOverride) and full level replacements.
 *
 * Counter scope contract: counters are scoped to the numbering *instance*
 * (`w:numId`). Distinct instances sharing one `w:abstractNumId` are separate
 * lists in Word and each starts at its own level start/startOverride values;
 * continuation happens within one numId only. Explicit cross-instance
 * continuation must be declared by the caller (e.g. by reusing a numId or by
 * applying a startOverride), never inferred from a shared abstract numbering.
 */
export function computeNumberingLabels(catalog: OoxmlNumberingCatalog, items: NumberedParagraphRef[]): NumberingLabel[] {
  if (items.length > 100000) throw new Error('Word numbering item budget exceeded')
  const abstracts = new Map(catalog.abstracts.map(abstract => [abstract.abstractNumId, abstract]))
  const nums = new Map(catalog.nums.map(num => [num.numId, num]))
  // Counters are scoped per numbering instance (w:numId), never per abstract.
  const counters = new Map<number, number[]>()
  const appliedOverrides = new Set<string>()
  return items.map(item => {
    if (!Number.isInteger(item.numId) || item.numId < 1) throw new Error('Invalid Word numbering reference')
    const num = nums.get(item.numId)
    if (!num) throw new Error(`Word numbering instance is not defined: ${item.numId}`)
    const abstract = abstracts.get(num.abstractNumId)
    if (!abstract) throw new Error('Word numbering instance references an undefined abstract numbering')
    const ilvl = item.ilvl ?? 0
    if (!Number.isInteger(ilvl) || ilvl < 0 || ilvl > 8) throw new Error('Invalid Word numbering level')
    const override = num.overrides.find(entry => entry.ilvl === ilvl)
    const level = override?.level || abstract.levels.find(entry => entry.ilvl === ilvl)
    if (!level) throw new Error('Word numbering level is not defined')
    let counter = counters.get(num.numId)
    if (!counter) {
      counter = new Array(9).fill(0)
      counters.set(num.numId, counter)
    }
    // Apply a startOverride at the first use of this instance/level.
    const overrideKey = `${num.numId}:${ilvl}`
    if (override?.startOverride !== undefined && !appliedOverrides.has(overrideKey)) {
      appliedOverrides.add(overrideKey)
      counter[ilvl] = override.startOverride
    } else {
      counter[ilvl] = counter[ilvl] === 0 ? level.start : counter[ilvl] + 1
    }
    // Restart deeper levels per w:lvlRestart semantics.
    for (let deeper = ilvl + 1; deeper < 9; deeper++) {
      if (counter[deeper] === 0) continue
      const deeperLevel = num.overrides.find(entry => entry.ilvl === deeper)?.level ||
        abstract.levels.find(entry => entry.ilvl === deeper)
      if (!deeperLevel) continue
      if (deeperLevel.restart === 0) continue // never restarts
      const boundary = deeperLevel.restart === null ? deeper : deeperLevel.restart
      if (ilvl < boundary) counter[deeper] = 0
    }
    const format = (levelIndex: number): string => {
      const entry = num.overrides.find(candidate => candidate.ilvl === levelIndex)?.level ||
        abstract.levels.find(candidate => candidate.ilvl === levelIndex)
      if (!entry) return ''
      const value = counter![levelIndex] === 0 ? entry.start : counter![levelIndex]
      return formatNumberingValue(level.isLgl || entry.isLgl ? 'decimal' : entry.numFmt, value)
    }
    if (level.numFmt === 'bullet' || !/%[1-9]/.test(level.lvlText)) {
      return { label: level.lvlText, level, value: counter[ilvl] }
    }
    const label = level.lvlText.replace(/%([1-9])/g, (_, digit) => format(Number(digit) - 1))
    return { label, level, value: counter[ilvl] }
  })
}

/** Find the numbering instance linked to a paragraph style (via w:pStyle levels or w:styleLink). */
export function numberingForStyle(catalog: OoxmlNumberingCatalog, styleId: string): { numId: number; ilvl: number } | null {
  for (const num of catalog.nums) {
    const abstract = catalog.abstracts.find(candidate => candidate.abstractNumId === num.abstractNumId)
    if (!abstract) throw new Error('Word numbering instance references an undefined abstract numbering')
    if (abstract.styleLink === styleId) return { numId: num.numId, ilvl: 0 }
    const level = abstract.levels.find(candidate => candidate.pStyle === styleId)
    if (level) return { numId: num.numId, ilvl: level.ilvl }
  }
  return null
}

// ─── Style-inherited numbering labels ───────────────────────────────────────

export interface InheritedNumberingItem {
  /** Paragraph style reference; null/undefined resolves to the default paragraph style. */
  styleId?: string | null
  /**
   * Direct paragraph `w:numPr`. A direct reference always wins over style
   * inheritance; `numId: 0` is the explicit suppression marker that cancels
   * numbering inherited from the style chain (Word semantics for
   * `<w:numId w:val="0"/>`). `null`/absent means no direct override.
   */
  direct?: { numId: number; ilvl?: number } | null
}

export interface InheritedNumberingResult {
  /** Effective numbering reference after suppression/inheritance, or null. */
  numbering: { numId: number; ilvl: number } | null
  /** Fully substituted display label (derived, never authoritative). */
  label: string | null
  level?: OoxmlNumberingLevel
}

/**
 * Compute display labels for paragraphs whose numbering may be inherited from
 * the effective paragraph style chain (docDefaults → basedOn chain → style).
 *
 * Precedence per paragraph: direct `numId > 0` wins; direct `numId = 0`
 * suppresses inherited style numbering; otherwise the style chain's effective
 * `w:numPr` applies (a chain entry with `numId = 0` cancels an ancestor's
 * numbering). Counter, restart and startOverride semantics are exactly
 * `computeNumberingLabels`: counters are scoped per numbering instance
 * (w:numId), shared across the whole item sequence in document order, so
 * style-inherited and direct items of one instance continue one list.
 */
export function computeInheritedNumberingLabels(parts: OoxmlZipPart[], items: InheritedNumberingItem[],
  options: { catalog?: OoxmlNumberingCatalog } = {}): InheritedNumberingResult[] {
  if (items.length > 100000) throw new Error('Word numbering item budget exceeded')
  const catalog = options.catalog || readNumberingCatalog(parts)
  const effective = items.map(item => {
    const direct = item.direct
    if (direct) {
      if (!Number.isInteger(direct.numId) || direct.numId < 0 || direct.numId > 32767) {
        throw new Error('Invalid Word numbering reference')
      }
      if (direct.numId === 0) return null // explicit suppression of inherited numbering
      const ilvl = direct.ilvl ?? 0
      if (!Number.isInteger(ilvl) || ilvl < 0 || ilvl > 8) throw new Error('Invalid Word numbering level')
      return { numId: direct.numId, ilvl }
    }
    // No styles part or an undefined style resolves to no inherited numbering.
    const resolved = resolveEffectiveParagraphProperties(parts, { styleId: item.styleId })
    return resolved.numbering ?? null
  })
  if (!effective.some(Boolean)) return effective.map(() => ({ numbering: null, label: null }))
  if (!catalog) {
    if (effective.some(Boolean)) throw new Error('Word numbering inheritance requires a captured numbering part')
    return effective.map(() => ({ numbering: null, label: null }))
  }
  // Label counters advance over numbered items only, in document order.
  const labels = computeNumberingLabels(catalog, effective.filter((entry): entry is { numId: number; ilvl: number } => !!entry))
  let cursor = 0
  return effective.map(numbering => {
    if (!numbering) return { numbering: null, label: null }
    const label = labels[cursor++]
    return { numbering, label: label.label, level: label.level }
  })
}

// ─── Editing adapters ────────────────────────────────────────────────────────

function numberingRoot(parts: OoxmlZipPart[]): { part: OoxmlZipPart; xml: string; root: XmlNode; namespace: string; catalog: OoxmlNumberingCatalog } {
  const catalog = readNumberingCatalog(parts)
  if (!catalog) throw new Error('Word numbering editing requires a captured numbering part')
  const part = parts.find(part => part.name === catalog.partName)!
  const xml = part.data.toString('utf8')
  const root = parseXml(xml).children.find(node => node.type === 'tag')!
  return { part, xml, root, namespace: catalog.namespace, catalog }
}

const LVL_ORDER = ['w:start', 'w:numFmt', 'w:lvlRestart', 'w:pStyle', 'w:isLgl', 'w:suff', 'w:legacy', 'w:lvlText',
  'w:lvlPicBulletId', 'w:lvlJc', 'w:pPr', 'w:rPr']

/** Append a fragment at the end of an element, expanding self-closing tags safely. */
function appendToElement(xml: string, node: XmlNode, fragment: string): string {
  const nodeXml = raw(xml, node)
  const opening = nodeXml.match(/^<[^>]+>/)?.[0]
  if (!opening) throw new Error('Word numbering element range unavailable')
  if (opening.endsWith('/>')) {
    return xml.slice(0, node.startIndex!) + opening.slice(0, -2) + '>' + fragment +
      `</${'name' in node ? node.name : ''}>` + xml.slice(node.endIndex! + 1)
  }
  const closing = xml.lastIndexOf('</', node.endIndex!)
  if (closing < 0) throw new Error('Word numbering closing range unavailable')
  return xml.slice(0, closing) + fragment + xml.slice(closing)
}

function scalar(tag: string, value: string | undefined): string {
  return value === undefined ? '' : `<${tag} w:val="${escapeXml(value)}"/>`
}

/**
 * Read a paragraph's direct `w:numPr`. Returns `null` when absent, a reference
 * when plain (only w:ilvl/w:numId scalars), or `undefined` when the element
 * carries unsupported metadata (e.g. w:numberingChange) and must stay
 * preservation-only. numId 0 (style-numbering suppression) round-trips.
 */
export function readParagraphNumbering(pPr: XmlNode | undefined): { numId: number; ilvl: number } | null | undefined {
  if (!pPr) return null
  const matches = children(pPr).filter(node => name(node) === 'w:numPr')
  if (!matches.length) return null
  if (matches.length > 1) return undefined
  const numPr = matches[0]
  const nodes = children(numPr).filter(node => name(node))
  if (nodes.some(node => !['w:ilvl', 'w:numId'].includes(name(node)))) return undefined
  const ilvl = nodes.filter(node => name(node) === 'w:ilvl')
  const numId = nodes.filter(node => name(node) === 'w:numId')
  if (ilvl.length > 1 || numId.length !== 1) return undefined
  for (const scalarNode of nodes) {
    if (children(scalarNode).some(node => !(node.type === 'text' && !node.data.trim()))) return undefined
  }
  const numIdValue = attribute(numId[0], 'val')
  const ilvlValue = ilvl.length ? attribute(ilvl[0], 'val') : undefined
  if (!numIdValue || !/^\d+$/.test(numIdValue) || Number(numIdValue) > 32767) return undefined
  if (ilvlValue !== undefined && (!/^\d$/.test(ilvlValue) || Number(ilvlValue) > 8)) return undefined
  return { numId: Number(numIdValue), ilvl: ilvlValue === undefined ? 0 : Number(ilvlValue) }
}

/**
 * Produce the `w:numPr` fragment for a paragraph numbering change, mirroring
 * the paragraphFormatChanges contract: the caller replaces/removes `w:numPr`
 * inside the paragraph properties and retains everything else. Returns the
 * replacement fragment ('' removes numbering). Existing numPr elements with
 * unknown children (e.g. w:numberingChange) refuse rather than being dropped.
 */
export function paragraphNumberingFragment(parts: OoxmlZipPart[], existingNumPr: XmlNode | undefined,
  next: { numId: number; ilvl?: number } | null): string {
  if (existingNumPr) {
    const allowed = new Set(['w:ilvl', 'w:numId'])
    const unexpected = children(existingNumPr).filter(node => name(node) && !allowed.has(name(node)))
    if (unexpected.length) throw new Error('Preserved Word numbering change metadata cannot be edited')
    const originals = children(existingNumPr).filter(node => name(node) === 'w:numId')
    if (originals.length > 1) throw new Error('Duplicate Word numbering reference')
  }
  if (next === null) return ''
  if (!Number.isInteger(next.numId) || next.numId < 1) throw new Error('Invalid Word numbering reference')
  const ilvl = next.ilvl ?? 0
  if (!Number.isInteger(ilvl) || ilvl < 0 || ilvl > 8) throw new Error('Invalid Word numbering level')
  const catalog = readNumberingCatalog(parts)
  if (!catalog || !catalog.nums.some(num => num.numId === next.numId)) {
    throw new Error('Word numbering instance is not defined in the captured package')
  }
  return `<w:numPr><w:ilvl w:val="${ilvl}"/><w:numId w:val="${next.numId}"/></w:numPr>`
}

/** Create a numbering instance referencing an abstract definition; returns the new numId. */
export function createNumberingInstance(parts: OoxmlZipPart[], abstractNumId: number,
  overrides: Array<{ ilvl: number; startOverride?: number }> = []): number {
  const { part, xml, root, catalog } = numberingRoot(parts)
  if (!catalog.abstracts.some(abstract => abstract.abstractNumId === abstractNumId)) {
    throw new Error('Word abstract numbering is not defined')
  }
  const numId = catalog.nums.reduce((max, num) => Math.max(max, num.numId), 0) + 1
  if (numId > 32767) throw new Error('Word numbering identifier budget exceeded')
  const seen = new Set<number>()
  const rendered = overrides.map(override => {
    if (!Number.isInteger(override.ilvl) || override.ilvl < 0 || override.ilvl > 8 || seen.has(override.ilvl)) {
      throw new Error('Invalid Word numbering override')
    }
    seen.add(override.ilvl)
    return `<w:lvlOverride w:ilvl="${override.ilvl}">${scalar('w:startOverride',
      override.startOverride === undefined ? undefined : String(integer(String(override.startOverride), 1)))}</w:lvlOverride>`
  }).join('')
  const fragment = `<w:num w:numId="${numId}"><w:abstractNumId w:val="${abstractNumId}"/>${rendered}</w:num>`
  part.data = Buffer.from(appendToElement(xml, root, fragment))
  return numId
}

export interface OoxmlAuthoredLevel {
  ilvl: number
  numFmt: string
  lvlText: string
  start?: number
  indent?: { left: number; hanging?: number }
  pStyle?: string
}

const AUTHORABLE_FORMATS = new Set(['bullet', 'decimal', 'decimalZero', 'upperLetter', 'lowerLetter', 'upperRoman',
  'lowerRoman', 'ordinal', 'cardinalText', 'ordinalText', 'none'])

/** Add a new abstract multilevel definition; returns the new abstractNumId. */
export function createAbstractNumbering(parts: OoxmlZipPart[], levels: OoxmlAuthoredLevel[]): number {
  const { part, xml, root, catalog } = numberingRoot(parts)
  if (!levels.length || levels.length > 9) throw new Error('Word abstract numbering requires one to nine levels')
  const seen = new Set<number>()
  for (const level of levels) {
    if (!Number.isInteger(level.ilvl) || level.ilvl < 0 || level.ilvl > 8 || seen.has(level.ilvl)) {
      throw new Error('Invalid Word numbering level')
    }
    seen.add(level.ilvl)
    if (!AUTHORABLE_FORMATS.has(level.numFmt)) throw new Error(`Unsupported Word numbering format: ${level.numFmt}`)
    if (level.numFmt === 'bullet' && level.lvlText.length !== 1) throw new Error('Word bullet levels require a single character')
    if (level.lvlText.length > 32) throw new Error('Word numbering text too long')
  }
  const abstractNumId = catalog.abstracts.reduce((max, abstract) => Math.max(max, abstract.abstractNumId), -1) + 1
  if (abstractNumId > 100000) throw new Error('Word abstract numbering budget exceeded')
  const rendered = levels.slice().sort((a, b) => a.ilvl - b.ilvl).map(level =>
    `<w:lvl w:ilvl="${level.ilvl}">` +
    scalar('w:start', String(integer(String(level.start ?? 1), 1))) +
    `<w:numFmt w:val="${level.numFmt}"/>` +
    (level.pStyle ? `<w:pStyle w:val="${escapeXml(level.pStyle)}"/>` : '') +
    `<w:lvlText w:val="${escapeXml(level.lvlText)}"/>` +
    (level.indent ? `<w:pPr><w:ind w:left="${level.indent.left}"${level.indent.hanging ? ` w:hanging="${level.indent.hanging}"` : ''}/></w:pPr>` : '') +
    '</w:lvl>').join('')
  // Abstract definitions precede numbering instances per schema order.
  const fragment = `<w:abstractNum w:abstractNumId="${abstractNumId}">${rendered}</w:abstractNum>`
  const firstNum = children(root).find(node => name(node) === 'w:num')
  if (firstNum) {
    part.data = Buffer.from(xml.slice(0, firstNum.startIndex!) + fragment + xml.slice(firstNum.startIndex!))
  } else {
    part.data = Buffer.from(appendToElement(xml, root, fragment))
  }
  return abstractNumId
}

/** Set or clear a startOverride (restart) on an existing numbering instance. */
export function setNumberingLevelOverride(parts: OoxmlZipPart[], numId: number, ilvl: number, startOverride: number | null): void {
  const { part, xml, root } = numberingRoot(parts)
  if (!Number.isInteger(ilvl) || ilvl < 0 || ilvl > 8) throw new Error('Invalid Word numbering level')
  const nums = children(root).filter(node => name(node) === 'w:num' && attribute(node, 'numId') === String(numId))
  if (nums.length !== 1) throw new Error('Word numbering instance is not defined in the captured package')
  const num = nums[0]
  const overrides = children(num).filter(node => name(node) === 'w:lvlOverride' && attribute(node, 'ilvl') === String(ilvl))
  if (overrides.length > 1) throw new Error('Duplicate Word numbering override')
  const override = overrides[0]
  if (startOverride === null) {
    if (!override) return
    const starts = children(override).filter(node => name(node) === 'w:startOverride')
    if (children(override).some(node => name(node) === 'w:lvl')) {
      // Keep a replacement-level override; drop only the startOverride scalar.
      if (!starts.length) return
      part.data = Buffer.from(xml.slice(0, starts[0].startIndex!) + xml.slice(starts[0].endIndex! + 1))
      return
    }
    part.data = Buffer.from(xml.slice(0, override.startIndex!) + xml.slice(override.endIndex! + 1))
    return
  }
  const fragment = `<w:lvlOverride w:ilvl="${ilvl}"><w:startOverride w:val="${integer(String(startOverride), 1)}"/></w:lvlOverride>`
  if (!override) {
    part.data = Buffer.from(appendToElement(xml, num, fragment))
    return
  }
  if (children(override).some(node => name(node) === 'w:lvl')) {
    // A full replacement level already fixes its own start; refuse ambiguity.
    throw new Error('Word numbering override replaces the level definition')
  }
  const starts = children(override).filter(node => name(node) === 'w:startOverride')
  if (starts.length > 1) throw new Error('Duplicate Word numbering start override')
  const start = starts[0]
  const value = `<w:startOverride w:val="${integer(String(startOverride), 1)}"/>`
  if (start) {
    if (children(start).some(node => !(node.type === 'text' && !node.data.trim()))) {
      throw new Error('Unsupported nonempty Word numbering override')
    }
    part.data = Buffer.from(xml.slice(0, start.startIndex!) + value + xml.slice(start.endIndex! + 1))
  } else {
    const opening = raw(xml, override).match(/^<[^>]+>/)![0]
    const insertionPoint = override.startIndex! + opening.length
    part.data = Buffer.from(xml.slice(0, insertionPoint) + value + xml.slice(insertionPoint))
  }
}

/**
 * Conservatively edit scalar properties of an existing abstract level
 * (start, numFmt, lvlText, suffix, restart, isLgl). Unknown level children
 * (pPr, rPr, legacy markers, extensions) are preserved byte-for-byte.
 */
export function editAbstractLevel(parts: OoxmlZipPart[], abstractNumId: number, ilvl: number, changes: {
  start?: number | null
  numFmt?: string | null
  lvlText?: string | null
  suffix?: string | null
  restart?: number | null
  isLgl?: boolean
}): void {
  const { part, xml, root } = numberingRoot(parts)
  const abstracts = children(root).filter(node => name(node) === 'w:abstractNum' && attribute(node, 'abstractNumId') === String(abstractNumId))
  if (abstracts.length !== 1) throw new Error('Word abstract numbering is not defined in the captured package')
  const levels = children(abstracts[0]).filter(node => name(node) === 'w:lvl' && attribute(node, 'ilvl') === String(ilvl))
  if (levels.length !== 1) throw new Error('Word numbering level is not defined in the captured package')
  const level = levels[0]
  let current = xml
  let offset = 0
  const apply = (tag: string, value: string | undefined | null) => {
    if (value === undefined) return
    const matches = children(level).filter(node => name(node) === tag)
    if (matches.length > 1) throw new Error(`Duplicate Word numbering property ${tag}`)
    const original = matches[0]
    if (original && children(original).some(node => !(node.type === 'text' && !node.data.trim()))) {
      throw new Error(`Unsupported nonempty Word numbering property ${tag}`)
    }
    if (value === null) {
      if (!original) return
      current = current.slice(0, original.startIndex! + offset) + current.slice(original.endIndex! + 1 + offset)
      offset -= original.endIndex! + 1 - original.startIndex!
      return
    }
    const fragment = scalar(tag, value)
    if (original) {
      current = current.slice(0, original.startIndex! + offset) + fragment + current.slice(original.endIndex! + 1 + offset)
      offset += fragment.length - (original.endIndex! + 1 - original.startIndex!)
      return
    }
    // Re-locate the level in the updated XML, then ordered-insert.
    const rootNow = parseXml(current).children.filter(node => node.type === 'tag')[0]
    const abstractNow = children(rootNow).filter(node => name(node) === 'w:abstractNum' && attribute(node, 'abstractNumId') === String(abstractNumId))[0]
    const levelNow = children(abstractNow).filter(node => name(node) === 'w:lvl' && attribute(node, 'ilvl') === String(ilvl))[0]
    const index = LVL_ORDER.indexOf(tag)
    const anchor = children(levelNow).filter(node => name(node)).find(node => {
      const siblingIndex = LVL_ORDER.indexOf(name(node))
      return index >= 0 && siblingIndex > index
    })
    const before = current.length
    if (anchor) {
      current = current.slice(0, anchor.startIndex!) + fragment + current.slice(anchor.startIndex!)
    } else {
      current = appendToElement(current, levelNow, fragment)
    }
    offset += current.length - before
  }
  if (changes.start !== undefined) apply('w:start', changes.start === null ? null : String(integer(String(changes.start), 1)))
  if (changes.numFmt !== undefined) {
    if (changes.numFmt !== null && !AUTHORABLE_FORMATS.has(changes.numFmt)) {
      throw new Error(`Unsupported Word numbering format: ${changes.numFmt}`)
    }
    apply('w:numFmt', changes.numFmt)
  }
  if (changes.restart !== undefined) {
    if (changes.restart !== null && (!Number.isInteger(changes.restart) || changes.restart < 0 || changes.restart > 9)) {
      throw new Error('Invalid Word numbering restart level')
    }
    apply('w:lvlRestart', changes.restart === null ? null : String(changes.restart))
  }
  if (changes.suffix !== undefined) {
    if (changes.suffix !== null && !['tab', 'space', 'nothing'].includes(changes.suffix)) throw new Error('Unsupported Word numbering suffix')
    apply('w:suff', changes.suffix)
  }
  if (changes.lvlText !== undefined) {
    if (changes.lvlText !== null && changes.lvlText.length > 32) throw new Error('Word numbering text too long')
    apply('w:lvlText', changes.lvlText)
  }
  if (changes.isLgl !== undefined) apply('w:isLgl', changes.isLgl ? '1' : null)
  part.data = Buffer.from(current)
}

// ─── Numbering part creation ─────────────────────────────────────────────────

const PACKAGE_REL_NS = 'http://schemas.openxmlformats.org/package/2006/relationships'
const CONTENT_NS = 'http://schemas.openxmlformats.org/package/2006/content-types'

function packageRootNode(xml: string, expectedLocal: string, uri: string): XmlNode {
  const roots = parseXml(xml).children.filter(node => node.type === 'tag')
  if (roots.length !== 1) throw new Error('Invalid package XML root')
  const root = roots[0]
  const prefix = 'name' in root && root.name.includes(':') ? root.name.split(':')[0] : ''
  const declared = namespace(root, prefix)
  if (!('name' in root) || root.name !== (prefix ? prefix + ':' : '') + expectedLocal) throw new Error('Unsupported package XML root')
  if (declared !== uri) throw new Error('Unsupported package XML root namespace')
  return root
}

function appendToRoot(xml: string, fragment: string): string {
  const root = parseXml(xml).children.find(node => node.type === 'tag')
  if (!root) throw new Error('Missing package XML root')
  const original = raw(xml, root)
  const opening = original.match(/^<[^>]+>/)?.[0]
  if (!opening) throw new Error('Package XML root range unavailable')
  const replacement = opening.endsWith('/>')
    ? opening.slice(0, -2) + '>' + fragment + `</${'name' in root ? root.name : ''}>`
    : original.slice(0, original.lastIndexOf('</')) + fragment + original.slice(original.lastIndexOf('</'))
  return xml.slice(0, root.startIndex!) + replacement + xml.slice(root.endIndex! + 1)
}

/**
 * Ensure a numbering part exists and is related from the main document part.
 * Creates `word/numbering.xml` with a relationship and content-type override
 * when absent; an existing unreferenced conventional part refuses as ambiguous.
 * Returns the authoritative part name. No existing bytes are rewritten.
 */
export function ensureNumberingPart(parts: OoxmlZipPart[], wordNamespace: string, relationshipNamespace: string): string {
  const existing = resolveNumberingPartName(parts)
  if (existing) return existing
  if (parts.some(part => part.name === 'word/numbering.xml')) {
    throw new Error('Unreferenced Word numbering part is ambiguous')
  }
  const types = parts.find(part => part.name === '[Content_Types].xml')
  if (!types) throw new Error('Numbering creation requires package content types')
  packageRootNode(types.data.toString('utf8'), 'Types', CONTENT_NS)
  let relations = parts.find(part => part.name === 'word/_rels/document.xml.rels')
  if (!relations) {
    relations = { name: 'word/_rels/document.xml.rels', data: Buffer.from(`<Relationships xmlns="${PACKAGE_REL_NS}"/>`) }
    parts.push(relations)
  }
  const relXml = relations.data.toString('utf8')
  const relRoot = packageRootNode(relXml, 'Relationships', PACKAGE_REL_NS)
  const relTag = 'name' in relRoot && relRoot.name.includes(':') ? relRoot.name.split(':')[0] + ':Relationship' : 'Relationship'
  const ids = new Set(children(relRoot).filter(node => 'attribs' in node).map(node => 'attribs' in node ? node.attribs.Id : ''))
  let number = 1
  let id: string
  do {
    if (number > 10000) throw new Error('Word numbering identifier budget exceeded')
    id = `lexicon-numbering-${number++}`
  } while (ids.has(id))
  parts.push({ name: 'word/numbering.xml', data: Buffer.from(`<w:numbering xmlns:w="${escapeXml(wordNamespace)}"/>`) })
  relations.data = Buffer.from(appendToRoot(relXml,
    `<${relTag} Id="${id}" Type="${escapeXml(relationshipNamespace)}/numbering" Target="numbering.xml"/>`))
  const typesXml = types.data.toString('utf8')
  const typesRoot = packageRootNode(typesXml, 'Types', CONTENT_NS)
  const overrideTag = 'name' in typesRoot && typesRoot.name.includes(':') ? typesRoot.name.split(':')[0] + ':Override' : 'Override'
  types.data = Buffer.from(appendToRoot(typesXml,
    `<${overrideTag} PartName="/word/numbering.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.numbering+xml"/>`))
  return 'word/numbering.xml'
}
