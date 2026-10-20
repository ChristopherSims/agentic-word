import { attribute, children, find, name, namespace, parseXml, WORD_NAMESPACES, type XmlNode } from './xml'
import { readStyleCatalog, resolveLinkedStylesPartName, type OoxmlStyleCatalog, type OoxmlStyleDefinition } from './styles'
import { readBodyTabDefaultsSource } from './body-tab-defaults'
import { readVerifiedBodyTabDecimalProfile } from './body-tab-decimal-profile'
import { styleChain } from './style-resolution'
import {
  WORD_BODY_TAB_LEADERS, WORD_BODY_TAB_STOP_LIMIT, WORD_BODY_TAB_MAX_POSITION, isWordBodyTabDefinition,
  type WordBodyTabContext, type WordBodyTabStop, type WordBodyTabStopLeader, type WordBodyTabDefinition
} from '../../shared/word-body-tab-context'
import type { WordBodyTabDefaults, WordBodyTabDefaultContext } from '../../shared/word-body-tab-defaults'
import type { WordBodyTabDecimalProfile, WordBodyTabDecimalContext } from '../../shared/word-body-tab-decimal'
import type { WordParagraphFormat } from '../../shared/word-formatting'

/**
 * Bounded source support for modeled body tab characters (`w:tab` run
 * payloads in ordinary top-level body paragraphs).
 *
 * A tab character becomes a `wordTab` atom only when its effective advance is
 * provable. The effective explicit stops are the merge of:
 *
 * - the paragraph's own `w:tabs` stops (each LEFT, RIGHT or CENTER, kinds
 *   freely mixed, leaders limited to
 *   absent/`none`/`dot`/`hyphen`/`underscore`/`middleDot`), which override an
 *   inherited stop at the same position; and
 * - style-INHERITED stops: the document defaults (`w:docDefaults`) and the
 *   effective paragraph style's `w:basedOn` chain root-to-leaf, later layers
 *   overriding earlier stops by position. The effective style is the
 *   paragraph's direct `w:pStyle` when present, else the document default
 *   paragraph style.
 *
 * Any inheritance that is not provable refuses instead of widening on an
 * assumption: a missing/cyclic/non-paragraph style, malformed/foreign/
 * duplicate layer stops, any unsupported applicable tab kind
 * (unverified decimal/heavy), or any inherited numbering/outline level/indent/
 * bidi/alignment. Unrelated, unused styles never poison a proven chain.
 */
export interface WordBodyTabProof {
  /** Direct explicit stop positions (twips), ascending and unique. */
  directStops: number[]
  /** Styles-only merged inherited stops (ascending, unique); never direct. */
  inheritedStops: WordBodyTabStop[]
  /** Direct `w:pStyle` reference (`null` = default style selection). */
  styleId: string | null
  /** `'sha256:' + 64 hex` of the styles part, or `null` when none exists. */
  stylesChecksum: string | null
  /** Effective merged stop positions (direct over inherited), ascending. */
  effectiveStops: number[]
  /**
   * Effective merged DECIMAL target positions (ascending). A decimal target is
   * only provable while the resolver carries a verified host decimal profile;
   * a direct clear can remove an inherited decimal target and restore the
   * default grid.
   */
  decimalStops: number[]
  /**
   * Proven package default tab interval, or `null` when defaults are
   * unprovable. When present, an empty `effectiveStops` set still advances
   * provably on the default grid.
   */
  defaults: WordBodyTabDefaults | null
}

export interface WordBodyTabInheritedProof {
  /** Resolved effective paragraph style id (`null` = no style applies). */
  styleId: string | null
  /** Merged styles-only explicit stops, ascending and unique. */
  stops: WordBodyTabStop[]
  /** `'sha256:' + 64 hex` of the styles part, or `null` when none exists. */
  stylesChecksum: string | null
}

export interface WordBodyTabSourceResolver {
  /** `'sha256:' + 64 hex` of the styles part, or `null` when none exists. */
  stylesChecksum: string | null
  /**
   * Proven package default tab interval, or `null` when defaults are
   * unprovable (a malformed/unprovable styles catalog, an orphan styles part,
   * or a bound settings part that cannot prove its interval).
   */
  defaults: WordBodyTabDefaults | null
  /**
   * Verified host decimal profile for this package, or `null` when the host
   * cannot prove one (non-win32, failed/timed-out registry read, or an
   * unaccepted value). Read at most once per resolver and memoized: it is only
   * touched when a paragraph actually proves an active decimal target, so a
   * package with no decimal stops never pays for the read. An unknown profile
   * only source-protects decimal targets; every left/right/center/default
   * proof is unaffected.
   */
  readonly decimalProfile: WordBodyTabDecimalProfile | null
  /**
   * Proven inherited stops for a direct `w:pStyle` reference (`null` = default
   * selection). Returns `null` when the chain is missing, cyclic,
   * non-paragraph, malformed or carries any unsupported/shadowing property.
   */
  inherited(styleId: string | null): WordBodyTabInheritedProof | null
  /** Conservative disclosure for unproven bar-only paragraphs: absence of tab characters is not absence of rules. */
  barRisk(styleId: string | null): boolean
}

/** Injectable decimal-profile provider (unit tests inject dot/comma). */
export type WordBodyTabDecimalProfileProvider = () => WordBodyTabDecimalProfile | null

const whitespaceOnly = (node: XmlNode): boolean => node.type === 'text' && !node.data.trim()

/** True when an element carries an attribute outside the allowed Word set
 *  (unprefixed or foreign-namespace payload attributes are never provable). */
const foreignAttributes = (node: XmlNode, allowed: string[]): boolean =>
  'attribs' in node && Object.keys(node.attribs).some(key => {
    if (key === 'xmlns' || key.startsWith('xmlns:')) return false
    const pieces = key.split(':')
    if (pieces.length !== 2) return true
    return !allowed.includes(pieces[1]) || !WORD_NAMESPACES.has(namespace(node, pieces[0]) || '')
  })

/**
 * Parse one `w:tabs` element into known stops, or `null` when it is malformed,
 * foreign, duplicated or carries any unsupported stop kind/leader. An empty
 * `w:tabs` yields `[]` (no definitions at this layer, not an inherited clear).
 */
export function parseTabStops(tabs: XmlNode): WordBodyTabDefinition[] | null {
  // The element itself must be Word-namespaced: a foreign or unprefixed
  // `tabs` payload is never a tab-stop definition.
  if (name(tabs) !== 'w:tabs') return null
  if ('attribs' in tabs && Object.keys(tabs.attribs).some(key => key !== 'xmlns' && !key.startsWith('xmlns:'))) return null
  if (children(tabs).some(node => name(node) !== 'w:tab' && !whitespaceOnly(node))) return null
  const stops: WordBodyTabDefinition[] = []
  const seen = new Set<number>()
  for (const stop of children(tabs).filter(node => name(node) === 'w:tab')) {
    if (children(stop).some(node => !whitespaceOnly(node))) return null
    if (foreignAttributes(stop, ['val', 'pos', 'leader'])) return null
    // Every stop must carry an explicit LEFT, RIGHT, CENTER or DECIMAL kind;
    // the kinds may mix in any order and combination. Clear removes a matching
    // inherited stop instead of supplying a target. Bar is nonconsuming, and
    // an absent w:val defaults to left in prose but stays unprovable here.
    // A DECIMAL stop is only a semantic token at this layer: whether it is
    // usable is decided later against the verified host decimal profile.
    const value = attribute(stop, 'val')
    if (value !== 'left' && value !== 'right' && value !== 'center' && value !== 'decimal' && value !== 'bar' && value !== 'clear') return null
    // Leaders are provable only when absent, 'none', 'dot', 'hyphen',
    // 'underscore' or 'middleDot': a patterned leader fills the stop's gap
    // without changing the stop geometry. Every other leader kind (heavy/...)
    // stays unprovable.
    const leader = attribute(stop, 'leader')
    if ((value === 'clear' || value === 'bar') && leader !== undefined && leader !== 'none') return null
    if (leader !== undefined && !(WORD_BODY_TAB_LEADERS as readonly string[]).includes(leader)) return null
    const pos = attribute(stop, 'pos')
    if (!pos || !/^\d+$/.test(pos)) return null
    const position = Number(pos)
    if (position <= 0 || position > WORD_BODY_TAB_MAX_POSITION || seen.has(position)) return null
    seen.add(position)
    if (value === 'clear') stops.push({ position, alignment: value, ...(leader === 'none' ? { leader } : {}) })
    else stops.push({ position, alignment: value, ...(leader !== undefined ? { leader: leader as WordBodyTabStopLeader } : {}) })
  }
  return stops.length <= WORD_BODY_TAB_STOP_LIMIT ? stops : null
}

/** The single explicit `w:tabs` set of a `w:pPr`, or `null` when ambiguous. */
function explicitStops(properties: XmlNode): WordBodyTabDefinition[] | null {
  const tabs = children(properties).filter(node => name(node) === 'w:tabs')
  if (tabs.length > 1) return null
  if (!tabs.length) return []
  return parseTabStops(tabs[0])
}

/**
 * True when a style/default `w:pPr` layer carries a property that would shadow
 * or shift inherited stops (numbering, outline level, any indent, truthy bidi
 * or an explicit alignment). Such a chain is never provable.
 */
function unsafeInheritedLayer(properties: XmlNode): boolean {
  for (const node of children(properties)) {
    const tag = name(node)
    if (['w:numPr', 'w:outlineLvl', 'w:ind', 'w:jc', ...unsupportedBodyTabFlow].includes(tag)) return true
    if (tag === 'w:bidi' && !['0', 'false', 'off'].includes(attribute(node, 'val') || '')) return true
  }
  return false
}

// These properties change the paragraph's host, direction or baseline rather
// than merely providing explicit stops. Their layout is outside this slice.
const unsupportedBodyTabFlow = ['w:framePr', 'w:textDirection', 'w:textAlignment',
  'w:textboxTightWrap', 'w:mirrorIndents', 'w:adjustRightInd']

/**
 * True when one `w:sectPr` declares anything other than a single column.
 * Explicit tab stops are measured from the column margin, so a multi-column
 * (or custom/ambiguous/malformed column) section is never provable.
 */
function unsafeColumns(section: XmlNode): boolean {
  const sets = children(section).filter(node => name(node) === 'w:cols')
  if (!sets.length) return false
  if (sets.length > 1) return true
  const columns = sets[0]
  // Custom column widths imply a real multi-column layout.
  if (children(columns).some(node => name(node) === 'w:col')) return true
  const num = attribute(columns, 'num')
  if (num === undefined) return false
  return !/^\d+$/.test(num) || Number(num) !== 1
}

/** The `w:sectPr` elements a block ends, or `[]` when it ends no section. */
function sectionEnds(block: XmlNode): XmlNode[] {
  if (name(block) === 'w:sectPr') return [block]
  return children(block).filter(node => name(node) === 'w:pPr')
    .flatMap(properties => children(properties).filter(node => name(node) === 'w:sectPr'))
}

interface SectionColumnsScan {
  /** Every child of the scanned parent → its index. */
  order: Map<XmlNode, number>
  /** Per child index: whether the enclosing section declares unsafe columns. */
  sections: Array<boolean | null>
}

const sectionColumnsScans = new WeakMap<object, SectionColumnsScan>()

/**
 * Per-parent column scan (cached by node identity): for every child, whether
 * the section ending at or after it declares unsafe columns (`null` = no
 * section end at or after that child in this parent).
 */
function sectionColumnsScan(parent: XmlNode): SectionColumnsScan {
  const cached = sectionColumnsScans.get(parent)
  if (cached) return cached
  const list = children(parent)
  const order = new Map<XmlNode, number>()
  list.forEach((node, index) => order.set(node, index))
  const sections: Array<boolean | null> = new Array(list.length).fill(null)
  let next: boolean | null = null
  for (let index = list.length - 1; index >= 0; index--) {
    const ends = sectionEnds(list[index])
    if (ends.length) next = ends.length > 1 ? true : unsafeColumns(ends[0])
    sections[index] = next
  }
  const scan = { order, sections }
  sectionColumnsScans.set(parent, scan)
  return scan
}

/**
 * True when the paragraph's enclosing section declares unsafe columns. The
 * block's ancestor chain is walked against cached per-parent scans, so the
 * check is precise (only the block's own section refuses) and bounded (each
 * parent is scanned once per parsed document).
 */
function unsafeSectionColumns(block: XmlNode): boolean {
  let current: XmlNode | null = block
  while (current && current.parent) {
    const parent = current.parent as XmlNode
    const scan = sectionColumnsScan(parent)
    const index = scan.order.get(current)
    // An unknown position (detached/foreign node) is never provable.
    if (index === undefined) return true
    const columns = scan.sections[index]
    if (columns !== null) return columns
    current = parent
  }
  return false
}

/**
 * Re-bind and parse a captured `w:pPr` fragment (styles part fragments omit
 * their inherited namespace declarations) against the catalog's namespace.
 */
function fragmentProperties(fragment: string, catalog: OoxmlStyleCatalog): XmlNode | null {
  const alias = catalog.prefix || 'w'
  let parsed: ReturnType<typeof parseXml>
  try {
    parsed = parseXml(`<${alias}:fragment xmlns:${alias}="${catalog.namespace}"` +
      (alias !== 'w' ? ` xmlns:w="${catalog.namespace}"` : '') + `>${fragment}</${alias}:fragment>`)
  } catch { return null }
  const root = parsed.children.find(node => node.type === 'tag')
  if (!root) return null
  if (name(root) !== 'w:fragment') return ['w:pPr', 'w:rPr'].includes(name(root)) ? root : null
  const elements = children(root).filter(node => node.type === 'tag')
  return elements.length === 1 && ['w:pPr', 'w:rPr'].includes(name(elements[0])) ? elements[0] : null
}

/**
 * Build a per-package tab resolver once: the styles catalog is parsed a single
 * time and each effective style's inherited proof is cached, so a paragraph
 * loop never re-parses styles. Styles are only effective Word source when the
 * main document part references them through an unambiguous internal styles
 * relationship: an orphan conventional `word/styles.xml` never grants
 * inherited stops (any paragraph whose stops would come from it stays
 * source-protected), while a package whose unreferenced styles carry no
 * applicable stops keeps the legacy direct-only proof.
 *
 * The package default tab interval (`w:defaultTabStop`) is likewise resolved
 * through an actual internal settings relationship and cached here. It is
 * exposed only when both the settings interval and the styles catalog are
 * provable; otherwise `defaults` is `null` and the resolver falls back to the
 * legacy explicit-only proof (an empty or fully cleared explicit set never
 * advances on an assumed interval).
 */
export function createBodyTabResolver(parts: Array<{ name: string; data: Buffer }>,
  decimalProfileProvider: WordBodyTabDecimalProfileProvider = readVerifiedBodyTabDecimalProfile): WordBodyTabSourceResolver {
  let catalog: OoxmlStyleCatalog | null = null
  let linked = false
  let linkedPart: string | null = null
  let unprovable = false
  try {
    linkedPart = resolveLinkedStylesPartName(parts)
    linked = linkedPart !== null
    catalog = readStyleCatalog(parts)
  } catch { unprovable = true }
  const orphanStyles = !unprovable && !linked && catalog !== null
  const stylesProvable = !unprovable && !orphanStyles
  const stylesChecksum = linked && catalog ? 'sha256:' + catalog.checksum : null
  // The default interval is only provable through a bound settings part (or the
  // spec default when no settings relationship exists) AND a provable styles
  // catalog: an unprovable/orphan styles part leaves the style chain
  // unprovable, so no default grid may be assumed for any paragraph.
  let settingsChecksum: string | null = null
  let intervalTwips: number | null = null
  let settingsProvable = true
  try {
    const settings = readBodyTabDefaultsSource(parts)
    settingsChecksum = settings.settingsChecksum
    intervalTwips = settings.intervalTwips
    settingsProvable = settings.intervalTwips !== null
  } catch { settingsProvable = false }
  const defaults: WordBodyTabDefaults | null = settingsProvable && stylesProvable && intervalTwips !== null
    ? { version: 1, intervalTwips, settingsChecksum, stylesChecksum }
    : null
  // The host decimal profile is read at most once per resolver and only when a
  // paragraph actually proves an active decimal target (lazy memoization).
  let decimalProfileRead = false
  let decimalProfile: WordBodyTabDecimalProfile | null = null
  const cache = new Map<string, WordBodyTabInheritedProof | null>()
  const barRiskCache = new Map<string, boolean>()
  const fragmentHasBar = (xml: string | undefined): boolean => {
    if (!xml) return false
    if (!catalog) return true
    const properties = fragmentProperties(xml, catalog)
    return !properties || find(properties, 'w:tab').some(stop => attribute(stop, 'val') === 'bar')
  }
  let unknownBarRisk: boolean | undefined
  const unknownChainBarRisk = (): boolean => {
    if (unknownBarRisk !== undefined) return unknownBarRisk
    if (catalog) return unknownBarRisk = fragmentHasBar(catalog.docDefaults.paragraphProperties) ||
      catalog.styles.some(style => fragmentHasBar(style.paragraphProperties))
    return unknownBarRisk = parts.filter(part => part.name === linkedPart ||
      (/\.xml$/i.test(part.name) && /<(?:[^\s<>/:]+:)?styles(?:\s|>)/.test(part.data.toString()))).some(part => {
      try {
        const parsed = parseXml(part.data.toString())
        const root = children(parsed).find(node => node.type === 'tag')
        return !!root && name(root) === 'w:styles' && find(root, 'w:tab').some(stop => attribute(stop, 'val') === 'bar')
      }
      catch { return true }
    })
  }
  const fromCatalog = (source: OoxmlStyleCatalog, styleId: string | null): WordBodyTabInheritedProof | null => {
    const resolved = styleId == null ? (source.defaultParagraphStyleId ?? null) : styleId
    const fragments: string[] = []
    if (source.docDefaults.paragraphProperties) fragments.push(source.docDefaults.paragraphProperties)
    if (resolved != null) {
      let chain: OoxmlStyleDefinition[]
      try { chain = styleChain(source, resolved) } catch { return null }
      for (const style of chain) {
        // A paragraph style reference must resolve through paragraph styles
        // only; a character/table/numbering style never contributes pPr stops.
        if (style.type !== 'paragraph') return null
        // Reduced captured definitions can omit outlineLvl on a built-in
        // heading. Its known id/name still must not widen ordinary-body tabs.
        const heading = /^(?:heading\s*[1-9]|title|subtitle)$/i
        if (heading.test(style.styleId) || (style.name && heading.test(style.name))) return null
        if (style.paragraphProperties) fragments.push(style.paragraphProperties)
      }
    }
    const merged = new Map<number, WordBodyTabStop>()
    for (const fragment of fragments) {
      const properties = fragmentProperties(fragment, source)
      if (!properties) return null
      if (unsafeInheritedLayer(properties)) return null
      const stops = explicitStops(properties)
      if (stops === null) return null
      for (const stop of stops) {
        if (stop.alignment === 'clear') merged.delete(stop.position)
        else merged.set(stop.position, stop)
      }
    }
    if (merged.size > WORD_BODY_TAB_STOP_LIMIT) return null
    return { styleId: resolved, stops: Array.from(merged.values()).sort((a, b) => a.position - b.position), stylesChecksum }
  }
  const compute = (styleId: string | null): WordBodyTabInheritedProof | null => {
    if (unprovable) return null
    const source = catalog
    // A referenced style with no styles part is missing (unprovable); a
    // pStyle-free paragraph simply inherits nothing.
    if (!source) return styleId == null ? { styleId: null, stops: [], stylesChecksum: null } : null
    const proof = fromCatalog(source, styleId)
    if (linked) return proof
    // Orphan styles are never authority: an unprovable orphan chain, or one
    // whose applicable stops would apply, refuses instead of granting them.
    if (!proof || proof.stops.length) return null
    return { styleId: proof.styleId, stops: [], stylesChecksum: null }
  }
  return {
    stylesChecksum,
    defaults,
    barRisk: (styleId: string | null): boolean => {
      const key = styleId ?? '\u0000default'
      if (barRiskCache.has(key)) return barRiskCache.get(key)!
      let risk = unknownChainBarRisk()
      if (catalog) {
        try {
          const selected = styleId ?? catalog.defaultParagraphStyleId
          risk = fragmentHasBar(catalog.docDefaults.paragraphProperties) ||
            (selected != null && styleChain(catalog, selected).some(style => fragmentHasBar(style.paragraphProperties)))
        } catch { /* An unknown applicable chain cannot prove absence of bars. */ }
      }
      barRiskCache.set(key, risk)
      return risk
    },
    inherited: (styleId: string | null): WordBodyTabInheritedProof | null => {
      const key = styleId == null ? '\u0000default' : styleId
      if (cache.has(key)) return cache.get(key)!
      const proof = compute(styleId)
      cache.set(key, proof)
      return proof
    },
    get decimalProfile(): WordBodyTabDecimalProfile | null {
      if (!decimalProfileRead) {
        decimalProfileRead = true
        try { decimalProfile = decimalProfileProvider() } catch { decimalProfile = null }
      }
      return decimalProfile
    }
  }
}

const resolverCache = new WeakMap<object, WordBodyTabSourceResolver>()

/**
 * Cached resolver for one package's parts array (built at most once). A caller
 * that injects a provider bypasses the cache so the injected profile is never
 * aliased onto another caller's package.
 */
export function bodyTabResolver(parts: Array<{ name: string; data: Buffer }>,
  decimalProfileProvider?: WordBodyTabDecimalProfileProvider): WordBodyTabSourceResolver {
  if (decimalProfileProvider) return createBodyTabResolver(parts, decimalProfileProvider)
  const cached = resolverCache.get(parts)
  if (cached) return cached
  const resolver = createBodyTabResolver(parts)
  resolverCache.set(parts, resolver)
  return resolver
}

/**
 * Prove the effective explicit tab stops of an ordinary body paragraph (direct
 * plus proven style-inherited), or return null when any inheritance,
 * shadowing or formatting factor is not provable (the paragraph then stays
 * source-preserved). When the package default interval is itself proven and
 * the effective explicit set is empty (no stops, or every inherited stop
 * cleared), the proof still succeeds with an empty `effectiveStops`: the tab
 * advances on the proven default grid.
 */
export function provenBodyTabStops(block: XmlNode, resolver: WordBodyTabSourceResolver): WordBodyTabProof | null {
  if (name(block) !== 'w:p') return null
  // Explicit stops are measured from the column margin, so a paragraph in a
  // multi-column (or ambiguous/custom-column) section is never provable.
  if (unsafeSectionColumns(block)) return null
  // Duplicate paragraph properties are ambiguous: never pick the first.
  const propertySets = children(block).filter(node => name(node) === 'w:pPr')
  if (propertySets.length > 1) return null
  // A pPr-free paragraph has no direct formatting, but may still inherit
  // proven stops from the default paragraph style / document defaults.
  const properties = propertySets[0]
  // Numbering can contribute or shadow stops; numbered paragraphs stay
  // preservation-only for tab paragraphs.
  if (properties && children(properties).some(node => name(node) === 'w:numPr')) return null
  const bidi = properties && children(properties).find(node => name(node) === 'w:bidi')
  if (bidi && !['0', 'false', 'off'].includes(attribute(bidi, 'val') || '')) return null
  // An explicit outline level or alignment shifts/overrides the stop geometry
  // exactly like an inherited layer does; both refuse.
  if (properties && children(properties).some(node => ['w:outlineLvl', 'w:jc', ...unsupportedBodyTabFlow].includes(name(node)))) return null
  const ind = properties && children(properties).find(node => name(node) === 'w:ind')
  if (ind) {
    if (children(ind).some(node => !whitespaceOnly(node))) return null
    if (foreignAttributes(ind, ['left', 'right', 'firstLine', 'hanging',
      'leftChars', 'rightChars', 'firstLineChars', 'hangingChars', 'start', 'end', 'startChars', 'endChars'])) return null
    // Only zero-valued indents keep the explicit stops provably unshifted.
    for (const [key, value] of Object.entries('attribs' in ind ? ind.attribs : {})) {
      if (key === 'xmlns' || key.startsWith('xmlns:')) continue
      if (!/^0+$/.test(value)) return null
    }
  }
  // Duplicate style references are ambiguous, and a malformed reference
  // (empty/foreign attributes or a payload) never falls back to the default
  // style selection.
  const styleNodes = properties ? children(properties).filter(node => name(node) === 'w:pStyle') : []
  if (styleNodes.length > 1) return null
  let styleId: string | null = null
  if (styleNodes.length) {
    const styleNode = styleNodes[0]
    if (children(styleNode).some(node => !whitespaceOnly(node))) return null
    if (foreignAttributes(styleNode, ['val'])) return null
    const value = attribute(styleNode, 'val')
    if (!value) return null
    styleId = value
  }
  // Duplicate direct stop sets are ambiguous: never merge or pick the first.
  const tabSets = properties ? children(properties).filter(node => name(node) === 'w:tabs') : []
  if (tabSets.length > 1) return null
  let directStops: WordBodyTabDefinition[] = []
  if (tabSets.length) {
    const parsed = parseTabStops(tabSets[0])
    if (parsed === null) return null
    directStops = parsed
  }
  const inherited = resolver.inherited(styleId)
  if (!inherited) return null
  const effective = new Map<number, WordBodyTabStop>()
  for (const stop of inherited.stops) effective.set(stop.position, stop)
  for (const stop of directStops) {
    if (stop.alignment === 'clear') effective.delete(stop.position)
    else effective.set(stop.position, stop)
  }
  // Each layer is individually bounded; the merged set is bounded too.
  if (effective.size > WORD_BODY_TAB_STOP_LIMIT) return null
  // A decimal target is a host-locale-dependent semantic token: it is only
  // provable while this resolver carries a verified host decimal profile. An
  // unknown profile source-protects exactly those paragraphs (and the whole
  // paragraph stays preservation-only) without touching any left/right/center
  // or default proof. A direct clear removes an inherited decimal target, so a
  // cleared set restores the default grid instead of requiring a profile.
  const decimalStops = Array.from(effective.values())
    .filter(stop => stop.alignment === 'decimal').map(stop => stop.position).sort((a, b) => a - b)
  if (decimalStops.length && !resolver.decimalProfile) return null
  // Bars are nonconsuming rules. This slice requires the existing physical
  // default-context binding even for bar-only paragraphs with zero tab atoms.
  if (Array.from(effective.values()).some(stop => stop.alignment === 'bar') && !resolver.defaults) return null
  // An empty effective explicit set only advances provably when the package's
  // default interval grid is itself proven: otherwise the paragraph stays
  // source-preserved instead of assuming a default interval.
  if (!effective.size && !resolver.defaults) return null
  return {
    directStops: directStops.filter(stop => stop.alignment !== 'clear').map(stop => stop.position),
    inheritedStops: inherited.stops,
    styleId,
    stylesChecksum: inherited.stylesChecksum,
    effectiveStops: Array.from(effective.values()).filter(stop => stop.alignment !== 'bar')
      .map(stop => stop.position).sort((a, b) => a - b),
    decimalStops,
    defaults: resolver.defaults
  }
}

/** A rule is visible even without w:tab payloads; never silently drop unproven inherited rules. */
export function unprovenBodyTabBars(block: XmlNode, resolver: WordBodyTabSourceResolver): boolean {
  if (name(block) !== 'w:p' || provenBodyTabStops(block, resolver)) return false
  const properties = children(block).filter(node => name(node) === 'w:pPr')
  const directBar = properties.some(property => children(property).filter(node => name(node) === 'w:tabs')
    .some(tabs => children(tabs).some(tab => name(tab) === 'w:tab' && attribute(tab, 'val') === 'bar')))
  if (directBar) return true
  const references = properties.flatMap(property => children(property).filter(node => name(node) === 'w:pStyle'))
  return references.length ? references.some(reference => resolver.barRisk(attribute(reference, 'val') ?? null))
    : resolver.barRisk(null)
}

/** A run-level `w:tab` payload: a URI-aware, exact empty element. */
export function tabPayload(node: XmlNode): boolean {
  return name(node) === 'w:tab' && children(node).every(whitespaceOnly) &&
    !('attribs' in node && Object.keys(node.attribs).some(key => key !== 'xmlns' && !key.startsWith('xmlns:')))
}

/** Structural view of a canonical node used by the derived body-tab contexts. */
export interface WordBodyTabCandidateNode {
  type?: string
  attrs?: Record<string, unknown>
}

/**
 * Build the derived styles-only body-tab context for one imported paragraph,
 * or null when the paragraph is not eligible (numbered, bidi/nonzero-indent,
 * multi-column section, unprovable style chain, no effective stops, or a
 * direct unsupported kind). The context is display-only: it carries the
 * styles-only merged stops and the styles-part checksum so the renderer can
 * merge direct tabs and offer insertion without re-parsing styles. When the
 * package default interval is proven, the styles-only chain is emitted even
 * with no stops at all, so the renderer knows the chain is provably tab-free.
 */
export function bodyTabContextForNode(node: WordBodyTabCandidateNode, block: XmlNode | undefined,
  resolver: WordBodyTabSourceResolver): WordBodyTabContext | null {
  if (node.type !== 'paragraph' || !node.attrs) return null
  // Fresh insertion requires the same physical source/flow proof as existing
  // tab atoms, even when the imported paragraph has no tab characters yet.
  if (block && !provenBodyTabStops(block, resolver)) return null
  if (node.attrs.wordNumbering != null) return null
  const format = node.attrs.wordParagraphFormat as WordParagraphFormat | null | undefined
  if (format?.bidi === true) return null
  if (format && [format.left, format.right, format.firstLine, format.hanging].some(entry => entry !== undefined && entry !== 0)) return null
  const styleId = typeof node.attrs.wordStyleId === 'string' ? node.attrs.wordStyleId : null
  const inherited = resolver.inherited(styleId)
  if (!inherited || inherited.stylesChecksum === null) return null
  const directStops = format?.tabs ?? []
  // Clears remove definitions; bars require the physical/default proof and
  // heavy leaders stay unprovable. A decimal
  // direct stop is admitted here only because the physical proof above already
  // required a verified host decimal profile for any active decimal target.
  if (directStops.some(stop => !isWordBodyTabDefinition(stop))) return null
  // With a proven default grid the styles-only chain is still emitted when it
  // is provably tab-free, so the renderer knows no style stop shadows the grid.
  if (!inherited.stops.length && !directStops.length && !resolver.defaults) return null
  return { version: 1, stylesChecksum: inherited.stylesChecksum, paragraphStyleId: styleId, inheritedStops: inherited.stops }
}

/**
 * Build the derived default-interval context for one imported paragraph, or
 * null when the paragraph is not eligible. Defaults apply only to actual
 * ordinary top-level body source blocks (`block` present) with the same
 * number/heading/indent/bidi/flow/alignment/duplicate guards as a modeled tab
 * paragraph; note bodies, unbound synthetic blocks and every other unsupported
 * context never receive a default context.
 */
export function bodyTabDefaultContextForNode(node: WordBodyTabCandidateNode, block: XmlNode | undefined,
  resolver: WordBodyTabSourceResolver): WordBodyTabDefaultContext | null {
  const defaults = resolver.defaults
  if (!defaults || !block) return null
  if (node.type !== 'paragraph' || !node.attrs) return null
  // The physical source proof carries every guard (single-column section,
  // numbering, bidi/indent/alignment/flow, duplicate properties/tabs/pStyle).
  if (!provenBodyTabStops(block, resolver)) return null
  if (node.attrs.wordNumbering != null) return null
  const format = node.attrs.wordParagraphFormat as WordParagraphFormat | null | undefined
  if (format?.bidi === true) return null
  if (format && [format.left, format.right, format.firstLine, format.hanging].some(entry => entry !== undefined && entry !== 0)) return null
  const styleId = typeof node.attrs.wordStyleId === 'string' ? node.attrs.wordStyleId : null
  const inherited = resolver.inherited(styleId)
  if (!inherited) return null
  return { version: 1, intervalTwips: defaults.intervalTwips, settingsChecksum: defaults.settingsChecksum,
    stylesChecksum: inherited.stylesChecksum, paragraphStyleId: styleId }
}

/**
 * Build the derived decimal-alignment context for one imported paragraph, or
 * null when the paragraph has no provable active decimal target. A decimal
 * target is only provable while the resolver carries a verified host decimal
 * profile; the context pins that profile id plus the captured styles binding
 * and the paragraph's direct style reference. It is emitted for physical
 * ordinary body paragraphs that carry an active decimal target even when the
 * paragraph contains zero tab atoms (the target is source formatting, not a
 * tab character), and never for note bodies, tables, unbound synthetic blocks
 * or any context the strict proof refuses.
 *
 * When the package has a linked styles part, an active decimal target always
 * comes with a `bodyTabs` styles-only context too (the same proof requires a
 * provable chain), so a renderer that demands the styles binding never sees a
 * decimal context without it.
 */
export function bodyTabDecimalContextForNode(node: WordBodyTabCandidateNode, block: XmlNode | undefined,
  resolver: WordBodyTabSourceResolver): WordBodyTabDecimalContext | null {
  if (node.type !== 'paragraph' || !node.attrs || !block) return null
  const proof = provenBodyTabStops(block, resolver)
  if (!proof || !proof.decimalStops.length) return null
  const profile = resolver.decimalProfile
  if (!profile) return null
  return { version: 1, profileId: profile.profileId, stylesChecksum: proof.stylesChecksum, paragraphStyleId: proof.styleId }
}

/**
 * Re-derive the root `wordBodyTabDefaults`/`wordBodyTabDecimalProfile`
 * summaries and every top-level paragraph's derived body-tab contexts from
 * `parts`, exactly mirroring import. Preparation pipelines that may change the
 * bound settings or styles parts call this before a model is accepted so an
 * accepted model never carries a stale derived pin: the compiler re-proves
 * every binding from the source bytes and refuses a stale or forged context.
 * The input model is never mutated — a preparation pipeline may hold the
 * accepted baseline by reference — so the refreshed root attributes and
 * paragraph nodes are returned as a new shallow model.
 */
export function refreshBodyTabDerivedMetadata(model: Record<string, unknown>,
  parts: Array<{ name: string; data: Buffer }>): Record<string, unknown> {
  const resolver = bodyTabResolver(parts)
  const attrs = { ...((model.attrs as Record<string, unknown> | undefined) ?? {}) }
  if (resolver.defaults) attrs.wordBodyTabDefaults = resolver.defaults
  else delete attrs.wordBodyTabDefaults
  // The root decimal profile describes the host and is emitted only when a
  // paragraph actually binds it (never a field-code guess).
  let rootDecimalProfile: WordBodyTabDecimalProfile | null = null
  const documentPart = parts.find(part => part.name === 'word/document.xml')
  const documents = documentPart
    ? parseXml(documentPart.data.toString('utf8')).children.filter(node => name(node) === 'w:document') : []
  const bodies = documents.length === 1 ? children(documents[0]).filter(node => name(node) === 'w:body') : []
  const blocks = bodies.length === 1
    ? children(bodies[0]).filter(node => (name(node) || node.type === 'comment') && name(node) !== 'w:sectPr')
    : []
  const content = (Array.isArray(model.content) ? model.content : []).map(entry => {
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)) return entry
    const node = entry as WordBodyTabCandidateNode
    if (node.type !== 'paragraph' || !node.attrs) return entry
    const index = typeof node.attrs.wordBlock === 'number' ? node.attrs.wordBlock : undefined
    const block = index === undefined ? undefined : blocks[index]
    if (block && unprovenBodyTabBars(block, resolver)) {
      throw new Error('Unproven Word body bar rules require source preservation')
    }
    const bodyTabs = bodyTabContextForNode(node, block, resolver)
    const bodyTabDefaults = bodyTabDefaultContextForNode(node, block, resolver)
    const bodyTabDecimal = bodyTabDecimalContextForNode(node, block, resolver)
    if (bodyTabDecimal) rootDecimalProfile = resolver.decimalProfile
    const existing = node.attrs.wordStyleDisplay
    const display: Record<string, unknown> = existing && typeof existing === 'object' && !Array.isArray(existing)
      ? { ...(existing as Record<string, unknown>) } : { version: 1 }
    if (bodyTabs) display.bodyTabs = bodyTabs
    else delete display.bodyTabs
    if (bodyTabDefaults) display.bodyTabDefaults = bodyTabDefaults
    else delete display.bodyTabDefaults
    if (bodyTabDecimal) display.bodyTabDecimal = bodyTabDecimal
    else delete display.bodyTabDecimal
    const nextAttrs = { ...node.attrs }
    if (Object.keys(display).some(key => key !== 'version')) nextAttrs.wordStyleDisplay = display
    else delete nextAttrs.wordStyleDisplay
    return { ...(entry as Record<string, unknown>), attrs: nextAttrs }
  })
  if (rootDecimalProfile) attrs.wordBodyTabDecimalProfile = rootDecimalProfile
  else delete attrs.wordBodyTabDecimalProfile
  return { ...model, attrs, content }
}
