/**
 * Typed style catalog publication: import, plan, compile and derived display.
 *
 * - `importStyleCatalog` derives the canonical, checksum-bound
 *   `WordStyleSummary` (authored-model metadata; source-bound, never XML
 *   authority on its own).
 * - `planStyleCatalogEdit` validates a bounded edit plan against a summary:
 *   unknown styles, unsafe identifiers, name/alias collisions, cyclic or
 *   dangling basedOn chains and conflicting document defaults fail closed
 *   before any byte is touched.
 * - `compileStyleCatalogEdit` verifies the plan checksum against the live
 *   captured part (stale plans refuse), applies ops through the conservative
 *   `styles.ts` adapters (unknown XML retained byte-for-byte) and returns the
 *   refreshed summary plus a derived `WordStyleDisplay` map.
 * - `refreshStyleDisplay` recomputes derived inherited display per paragraph
 *   style. Display values are inherited-only: direct paragraph/run formatting
 *   is never folded in and always keeps precedence in the renderer.
 *
 * Source-bound catalog (captured part bytes) and derived caches (summary,
 * display) stay separate: nothing here mutates the accepted canonical model,
 * and derived values are recomputed from the package on every compile.
 */
import type { OoxmlZipPart } from '../ooxml-zip'
import { createHash } from 'crypto'
import {
  defineStyle, linkStyles, readStyleCatalog, setDocDefaultProperty, setStyleDefault, setStyleMetadata, setStyleProperty,
  validateStylePropertyEdit, type OoxmlStyleCatalog
} from './styles'
import { resolveEffectiveParagraphProperties, resolveEffectiveRunProperties } from './style-resolution'
import { readTheme, resolveThemePartName, setThemeColorSlot, setThemeColorTransforms, setThemeFont, setThemeSupplementalFont, validateThemeAuthoringRegion, type OoxmlTheme } from './theme'
import {
  computeInheritedNumberingLabels, importNumberingSummary, readNumberingCatalog,
  setNumberingContinuation, setNumberingLevelOverride, setNumberingLevelStyleLink, setNumberingOverrideLevel
} from './numbering'
import { isWordStyleSummary, type WordStyleDisplay, type WordStyleSummary, type WordStyleSummaryEntry } from '../../shared/ooxml-style-metadata'
import { isWordNumbering, type WordNumbering } from '../../shared/ooxml-numbering'
import { isWordStyleEditPlan, type WordStyleEditOp, type WordStyleEditPlan } from '../../shared/ooxml-style-edit'
import {
  isWordStyleAuthoringPlan, WORD_STYLE_AUTHORING_VERSION,
  type WordStyleAuthoringOp, type WordStyleAuthoringPlan
} from '../../shared/ooxml-style-authoring'

/** Derive the typed canonical style summary from the captured styles part. */
export function importStyleCatalog(parts: OoxmlZipPart[]): WordStyleSummary | null {
  const catalog = readStyleCatalog(parts)
  if (!catalog) return null
  return summaryOf(catalog)
}

function summaryOf(catalog: OoxmlStyleCatalog): WordStyleSummary {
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

// ─── Plan validation ─────────────────────────────────────────────────────────

interface SimulatedStyle { styleId: string; type: string; name: string | null; basedOn: string | null; isDefault: boolean }

function assertAcyclic(styles: Map<string, SimulatedStyle>): void {
  for (const start of Array.from(styles.keys())) {
    const seen = new Set<string>()
    let current: string | undefined = start
    while (current) {
      if (seen.has(current)) throw new Error('Word style edit would create a cyclic basedOn chain')
      seen.add(current)
      if (seen.size > styles.size + 1 || seen.size > 1000) throw new Error('Word style inheritance depth exceeded')
      const style = styles.get(current)
      if (!style) throw new Error(`Word style edit references an undefined style: ${current}`)
      current = style.basedOn ?? undefined
    }
  }
}

/**
 * Validate a bounded edit plan against a summary and return the canonical
 * plan (checksum-bound). Semantic checks simulate the resulting catalog:
 * defineStyle ids must be new and safely named, names must not collide with a
 * different style (Word resolves styles by UI name as an alias), basedOn
 * targets must exist and stay acyclic, and the summary must not already carry
 * conflicting defaults (multiple default styles of one type), which no edit
 * here can disambiguate safely.
 */
export function planStyleCatalogEdit(summary: WordStyleSummary, ops: WordStyleEditOp[]): WordStyleEditPlan {
  const plan: WordStyleEditPlan = { version: 1, checksum: summary.checksum, ops }
  if (!isWordStyleEditPlan(plan)) throw new Error('Invalid Word style edit plan')
  const styles = new Map<string, SimulatedStyle>(summary.styles.map((style: WordStyleSummaryEntry) =>
    [style.styleId, { styleId: style.styleId, type: style.type, name: style.name, basedOn: style.basedOn, isDefault: style.isDefault }]))
  for (const type of ['paragraph', 'character'] as const) {
    if (summary.styles.filter(style => style.type === type && style.isDefault).length > 1) {
      throw new Error(`Conflicting Word default ${type} styles in the captured catalog`)
    }
  }
  const nameTaken = (name: string, except?: string) => {
    const normalized = name.trim().toLowerCase()
    for (const style of Array.from(styles.values())) {
      if (style.styleId !== except && style.name && style.name.trim().toLowerCase() === normalized) return style.styleId
    }
    return null
  }
  for (const op of ops) {
    switch (op.op) {
      case 'defineStyle': {
        if (styles.has(op.styleId)) throw new Error(`Word style identifier already exists: ${op.styleId}`)
        if (nameTaken(op.name)) throw new Error(`Word style name collides with an existing style: ${op.name}`)
        // Authored property maps must stay inside the supported scalar subset.
        for (const [tag, attrs] of Object.entries(op.runProperties || {})) validateStylePropertyEdit('rPr', tag, attrs)
        for (const [tag, attrs] of Object.entries(op.paragraphProperties || {})) validateStylePropertyEdit('pPr', tag, attrs)
        if (op.basedOn !== undefined && !styles.has(op.basedOn)) {
          throw new Error(`Word style inherits from an undefined style: ${op.basedOn}`)
        }
        for (const ref of [op.next, op.link]) {
          if (ref !== undefined && !styles.has(ref)) throw new Error(`Word style references an undefined style: ${ref}`)
        }
        styles.set(op.styleId, {
          styleId: op.styleId, type: op.type, name: op.name, basedOn: op.basedOn ?? null, isDefault: false
        })
        assertAcyclic(styles)
        break
      }
      case 'setStyleMetadata': {
        const style = styles.get(op.styleId)
        if (!style) throw new Error(`Word style is not defined: ${op.styleId}`)
        if (op.name !== undefined && op.name !== null && nameTaken(op.name, op.styleId)) {
          throw new Error(`Word style name collides with an existing style: ${op.name}`)
        }
        const next: SimulatedStyle = { ...style }
        if (op.name !== undefined) next.name = op.name
        if (op.basedOn !== undefined) next.basedOn = op.basedOn
        if (op.next !== undefined && op.next !== null && !styles.has(op.next)) {
          throw new Error(`Word style references an undefined style: ${op.next}`)
        }
        if (op.link !== undefined && op.link !== null && !styles.has(op.link)) {
          throw new Error(`Word style references an undefined style: ${op.link}`)
        }
        if (next.basedOn !== null && !styles.has(next.basedOn)) {
          throw new Error(`Word style inherits from an undefined style: ${next.basedOn}`)
        }
        styles.set(op.styleId, next)
        assertAcyclic(styles)
        break
      }
      case 'setStyleProperty':
        if (!styles.has(op.styleId)) throw new Error(`Word style is not defined: ${op.styleId}`)
        validateStylePropertyEdit(op.section, op.tag, op.attributes!)
        break
      case 'removeStyleProperty':
        if (!styles.has(op.styleId)) throw new Error(`Word style is not defined: ${op.styleId}`)
        break
      case 'setDocDefaultProperty':
        validateStylePropertyEdit(op.section, op.tag, op.attributes!)
        break
      case 'removeDocDefaultProperty':
        break
      case 'setStyleDefault': {
        const style = styles.get(op.styleId)
        if (!style) throw new Error(`Word style is not defined: ${op.styleId}`)
        if (style.type === 'numbering') throw new Error('Word numbering styles cannot be document defaults')
        if (op.isDefault) {
          // Simulate uniqueness: every other default of the same type clears.
          for (const candidate of Array.from(styles.values())) {
            if (candidate.styleId !== op.styleId && candidate.type === style.type) candidate.isDefault = false
          }
        }
        style.isDefault = op.isDefault
        break
      }
      default:
        throw new Error('Unsupported Word style edit operation')
    }
  }
  return plan
}

// ─── Compile ─────────────────────────────────────────────────────────────────

/** Map resolved inherited properties to the shared display-only metadata shape. */
function toDisplay(run: ReturnType<typeof resolveEffectiveRunProperties>,
  paragraph: ReturnType<typeof resolveEffectiveParagraphProperties>): WordStyleDisplay {
  const display: WordStyleDisplay = { version: 1 }
  if (run.bold !== undefined) display.bold = run.bold
  if (run.italic !== undefined) display.italic = run.italic
  if (run.color !== undefined) display.color = run.color
  if (run.fontFamily !== undefined) display.fontFamily = run.fontFamily
  if (run.fontSize !== undefined) display.fontSize = run.fontSize
  if (paragraph.alignment !== undefined) {
    display.alignment = paragraph.alignment === 'both' ? 'justify'
      : paragraph.alignment as WordStyleDisplay['alignment']
  }
  return display
}

/**
 * Recompute derived inherited display for every paragraph style (theme
 * resolved). Direct formatting is deliberately excluded: it lives on the
 * paragraph/run itself and always wins over these values in the renderer.
 * Returns null when no styles part is captured.
 */
export function refreshStyleDisplay(parts: OoxmlZipPart[],
  options: { catalog?: OoxmlStyleCatalog; theme?: OoxmlTheme | null } = {}): Record<string, WordStyleDisplay> | null {
  const catalog = options.catalog || readStyleCatalog(parts)
  if (!catalog) return null
  const theme = options.theme !== undefined ? options.theme : readTheme(parts)
  const display: Record<string, WordStyleDisplay> = {}
  for (const style of catalog.styles) {
    if (style.type !== 'paragraph') continue
    display[style.styleId] = toDisplay(
      resolveEffectiveRunProperties(parts, { styleId: style.styleId, catalog, theme }),
      resolveEffectiveParagraphProperties(parts, { styleId: style.styleId, catalog }))
  }
  return display
}

export interface WordStyleCompileResult {
  /** Refreshed typed summary bound to the post-compile part checksum. */
  summary: WordStyleSummary
  /** Derived inherited display per paragraph style id; direct formatting wins. */
  display: Record<string, WordStyleDisplay>
  /** False when the plan carried no ops (no-op save; part bytes untouched). */
  changed: boolean
}

/**
 * Apply a planned style catalog edit to the captured package. The plan's
 * checksum must match the live styles part (stale plans refuse); ops apply in
 * order through the bounded scalar adapters, so unknown styles, unknown
 * properties and unrelated parts survive byte-for-byte. Returns the refreshed
 * source-bound summary and derived display.
 */
export function compileStyleCatalogEdit(parts: OoxmlZipPart[], plan: WordStyleEditPlan): WordStyleCompileResult {
  if (!isWordStyleEditPlan(plan)) throw new Error('Invalid Word style edit plan')
  const before = readStyleCatalog(parts)
  if (!before) throw new Error('Word style editing requires a captured styles part')
  if ('sha256:' + before.checksum !== plan.checksum) {
    throw new Error('Word style edit plan is stale: the captured styles part changed')
  }
  // Re-validate semantics against the live catalog, not just the checksum.
  planStyleCatalogEdit(summaryOf(before), plan.ops)
  for (const op of plan.ops) {
    switch (op.op) {
      case 'defineStyle':
        defineStyle(parts, {
          styleId: op.styleId, type: op.type, name: op.name,
          basedOn: op.basedOn, next: op.next, link: op.link,
          runProperties: op.runProperties, paragraphProperties: op.paragraphProperties
        })
        break
      case 'setStyleMetadata':
        setStyleMetadata(parts, op.styleId, { name: op.name, basedOn: op.basedOn, next: op.next, link: op.link })
        break
      case 'setStyleProperty':
        setStyleProperty(parts, op.styleId, op.section, op.tag, op.attributes!)
        break
      case 'removeStyleProperty':
        setStyleProperty(parts, op.styleId, op.section, op.tag, null)
        break
      case 'setDocDefaultProperty':
        setDocDefaultProperty(parts, op.section, op.tag, op.attributes!)
        break
      case 'removeDocDefaultProperty':
        setDocDefaultProperty(parts, op.section, op.tag, null)
        break
      case 'setStyleDefault':
        setStyleDefault(parts, op.styleId, op.isDefault)
        break
    }
  }
  const after = readStyleCatalog(parts)!
  return { summary: summaryOf(after), display: refreshStyleDisplay(parts, { catalog: after })!, changed: plan.ops.length > 0 }
}

// ─── Reviewed mutation preparation ──────────────────────────────────────────

/**
 * The exact trusted canonical baseline the editor reviewed and accepted,
 * reduced to the fields a style mutation binds to. The full canonical model
 * is parent-owned; this contract carries the parent's model hash verbatim and
 * never reinterprets it.
 */
export interface WordStyleMutationBaseline {
  /** `sha256:<hex>` of the exact accepted canonical model snapshot. */
  modelHash: string
  /** The accepted model's `wordStyles` summary (null when the package captured no styles part). */
  styles: WordStyleSummary | null
  /**
   * Paragraph numbering references in document order, for derived labels:
   * `styleId` is the paragraph style reference and `numbering` the direct
   * w:numPr (numId 0 = explicit suppression), exactly as accepted.
   */
  paragraphs?: Array<{ styleId?: string | null; numbering?: WordNumbering | null }>
}

export interface PreparedStyleCatalogMutation {
  /**
   * Candidate package with the plan applied (deep clone; the source parts
   * passed in are never mutated). The parent saves these bytes only after
   * editor acceptance.
   */
  candidateParts: OoxmlZipPart[]
  /**
   * Exact target canonical fields, computed from the candidate BEFORE
   * acceptance: the new checksum-bound `wordStyles` summary, refreshed
   * inherited-only display map and (when the baseline carries paragraphs)
   * derived numbering labels. The parent assembles the full target snapshot
   * as `{ ...baselineModel, wordStyles, wordStyleDisplay, wordNumberingLabel }`
   * — this module never invents or rewrites parent-owned model state.
   */
  target: {
    wordStyles: WordStyleSummary | null
    display: Record<string, WordStyleDisplay>
    numberingLabels?: Array<string | null>
  }
  /** Binding proof: every hash pins the source the mutation was prepared under. */
  proof: {
    /** sha256 over the source package (part names + bytes, in order). */
    sourcePackageHash: string
    /** The baseline model hash, echoed for the parent's ack record. */
    modelHash: string
    /** sha256 of the source styles part the plan was validated against. */
    sourceStyleChecksum: string | null
    /** sha256 of the canonical JSON of the planned operations. */
    planDigest: string
  }
  /** The validated, deeply frozen plan. Reuse after publication refuses as stale. */
  plan: Readonly<WordStyleEditPlan>
}

const sha256 = (bytes: Buffer | string) => createHash('sha256').update(bytes).digest('hex')

const packageHash = (parts: OoxmlZipPart[]): string => {
  const hash = createHash('sha256')
  for (const part of parts) {
    hash.update(part.name)
    hash.update('\0')
    hash.update(createHash('sha256').update(part.data).digest())
  }
  return hash.digest('hex')
}

const deepFreeze = <T>(value: T): T => {
  if (value && typeof value === 'object') {
    for (const key of Object.keys(value as object)) deepFreeze((value as Record<string, unknown>)[key])
    Object.freeze(value)
  }
  return value
}

/**
 * Prepare a reviewed style catalog mutation under a pinned source.
 *
 * Flow: validate the baseline (`modelHash` format, `styles` structure),
 * prove the baseline styles summary still matches the live source part
 * (stale baselines refuse), validate the ops into a frozen plan, clone the
 * package, apply the plan to the CLONE only, and derive the exact target
 * canonical fields (summary + inherited-only display + numbering labels)
 * from the candidate. The result carries baseline proof (source package hash,
 * model hash, source style checksum, operation digest) so the parent can
 * prepare/review/ack/save without ever mutating the accepted model or source
 * buffers. A second prepare with the pre-edit baseline after publication
 * fails closed as stale. `compileStyleCatalogEdit` remains the low-level API.
 */
export function prepareStyleCatalogMutation(parts: OoxmlZipPart[], baseline: WordStyleMutationBaseline,
  ops: WordStyleEditOp[]): PreparedStyleCatalogMutation {
  if (!baseline || typeof baseline !== 'object') throw new Error('Invalid Word style mutation baseline')
  if (typeof baseline.modelHash !== 'string' || !/^sha256:[a-f0-9]{64}$/.test(baseline.modelHash)) {
    throw new Error('Invalid canonical model hash in style mutation baseline')
  }
  if (baseline.styles !== null && !isWordStyleSummary(baseline.styles)) {
    throw new Error('Invalid wordStyles summary in style mutation baseline')
  }
  if (baseline.paragraphs !== undefined) {
    if (!Array.isArray(baseline.paragraphs) || baseline.paragraphs.length > 100000) {
      throw new Error('Invalid paragraph references in style mutation baseline')
    }
    for (const paragraph of baseline.paragraphs) {
      if (!paragraph || typeof paragraph !== 'object') throw new Error('Invalid paragraph reference in style mutation baseline')
      if (paragraph.numbering !== undefined && paragraph.numbering !== null && !isWordNumbering(paragraph.numbering)) {
        throw new Error('Invalid paragraph numbering reference in style mutation baseline')
      }
    }
  }
  const current = importStyleCatalog(parts)
  if (baseline.styles === null) {
    if (current !== null) throw new Error('Word style mutation baseline is stale: the package now captures a styles part')
    if (ops.length) throw new Error('Word style editing requires a captured styles part')
  } else {
    if (!current || current.checksum !== baseline.styles.checksum) {
      throw new Error('Word style mutation baseline is stale: the captured styles part changed')
    }
  }
  const sourcePackageHash = packageHash(parts)
  const plan = deepFreeze(ops.length ? planStyleCatalogEdit(current!, ops)
    : { version: 1 as const, checksum: current ? current.checksum : 'sha256:' + sha256(''), ops: [] })
  const planDigest = sha256(JSON.stringify(plan.ops))
  // Clone first: the source package and its buffers are never mutated.
  const candidate = parts.map(part => ({ name: part.name, data: Buffer.from(part.data) }))
  const compiled = current ? compileStyleCatalogEdit(candidate, plan as WordStyleEditPlan) : null
  if (packageHash(parts) !== sourcePackageHash) throw new Error('Source package mutated during style mutation preparation')
  const target: PreparedStyleCatalogMutation['target'] = {
    wordStyles: compiled ? compiled.summary : null,
    display: compiled ? compiled.display : {}
  }
  if (baseline.paragraphs) {
    target.numberingLabels = computeInheritedNumberingLabels(candidate, baseline.paragraphs.map(paragraph => ({
      styleId: paragraph.styleId ?? null,
      direct: paragraph.numbering ? { numId: paragraph.numbering.numId, ilvl: paragraph.numbering.ilvl } : null
    }))).map(result => result.label)
  }
  return {
    candidateParts: candidate,
    target,
    proof: {
      sourcePackageHash,
      modelHash: baseline.modelHash,
      sourceStyleChecksum: current ? current.checksum : null,
      planDigest
    },
    plan
  }
}

// ─── Expanded authoring: linked styles, theme and numbering ──────────────────

/**
 * Validate an expanded authoring plan against the live captured package and
 * bind it to the whole-source package hash. References (styles, numbering
 * instances, abstract definitions, theme presence) are checked here so a
 * stale or dangling plan fails closed before any byte is touched.
 */
export function planStyleAuthoringEdit(parts: OoxmlZipPart[], ops: WordStyleAuthoringOp[]): WordStyleAuthoringPlan {
  if (!Array.isArray(ops) || ops.length > 256) throw new Error('Invalid Word style authoring operations')
  const plan: WordStyleAuthoringPlan = { version: WORD_STYLE_AUTHORING_VERSION, checksum: 'sha256:' + packageHash(parts), ops }
  if (!isWordStyleAuthoringPlan(plan)) throw new Error('Invalid Word style authoring plan')
  const catalog = readStyleCatalog(parts)
  const numbering = readNumberingCatalog(parts)
  const themePartName = resolveThemePartName(parts)
  for (const op of ops) {
    switch (op.op) {
      case 'linkStyles': {
        if (!catalog) throw new Error('Word style linking requires a captured styles part')
        const paragraph = catalog.styles.find(style => style.styleId === op.paragraphStyleId)
        if (!paragraph) throw new Error(`Word style is not defined: ${op.paragraphStyleId}`)
        if (paragraph.type !== 'paragraph') throw new Error('Word linked styles require a paragraph style source')
        if (op.characterStyleId !== null) {
          if (op.characterStyleId === op.paragraphStyleId) throw new Error('Word style cannot link to itself')
          const character = catalog.styles.find(style => style.styleId === op.characterStyleId)
          if (!character) throw new Error(`Word style is not defined: ${op.characterStyleId}`)
          if (character.type !== 'character') throw new Error('Word linked styles require a character style target')
          if ((character.link ?? null) !== null && character.link !== op.paragraphStyleId) {
            throw new Error('Word character style is already linked to another paragraph style')
          }
        }
        break
      }
      case 'setThemeColor':
        if (!themePartName) throw new Error('Word theme editing requires a captured theme part')
        // Every DrawingML palette slot is required by CT_ColorScheme: clearing one
        // would publish a theme Word rejects, so the plan refuses it up front.
        if (op.color === null) {
          throw new Error(`Word theme palette slot is required by the DrawingML color scheme and cannot be cleared: ${op.slot}`)
        }
        validateThemeAuthoringRegion(parts, 'color')
        break
      case 'setThemeFont':
        if (!themePartName) throw new Error('Word theme editing requires a captured theme part')
        // latin/ea/cs are mandatory script entries; the region must be complete.
        validateThemeAuthoringRegion(parts, 'font')
        break
      case 'setThemeSupplementalFont':
        if (!themePartName) throw new Error('Word theme editing requires a captured theme part')
        // Supplemental `a:font` entries are optional (minOccurs=0), so a `null`
        // typeface (removal) is valid here; the controlled region must still be
        // complete and in schema order before any splice.
        validateThemeAuthoringRegion(parts, 'font')
        break
      case 'setThemeColorTransforms':
        if (!themePartName) throw new Error('Word theme editing requires a captured theme part')
        // An empty list (clearing all transforms) is schema-valid: transforms
        // are optional children of the color choice. Slots carrying transforms
        // outside the modeled subset refuse at apply time, never dropped.
        validateThemeAuthoringRegion(parts, 'color')
        break
      case 'setNumberingLevelOverride':
      case 'setNumberingOverrideLevel':
      case 'setNumberingContinuation':
        if (!numbering) throw new Error('Word numbering editing requires a captured numbering part')
        if (!numbering.nums.some(num => num.numId === op.numId)) {
          throw new Error(`Word numbering instance is not defined: ${op.numId}`)
        }
        break
      case 'linkNumberingStyle': {
        if (!numbering) throw new Error('Word numbering editing requires a captured numbering part')
        if (!numbering.abstracts.some(abstract => abstract.abstractNumId === op.abstractNumId)) {
          throw new Error(`Word abstract numbering is not defined: ${op.abstractNumId}`)
        }
        if (op.styleId !== null) {
          if (!catalog) throw new Error('Word numbering style links require a captured styles part')
          const style = catalog.styles.find(candidate => candidate.styleId === op.styleId)
          if (!style) throw new Error(`Word style is not defined: ${op.styleId}`)
          if (style.type !== 'paragraph') throw new Error('Word numbering style links require a paragraph style')
        }
        break
      }
      default:
        throw new Error('Unsupported Word style authoring operation')
    }
  }
  return plan
}

/** Apply a validated expanded authoring plan in order; unknown XML is preserved by the underlying adapters. */
export function compileStyleAuthoringOps(parts: OoxmlZipPart[], plan: WordStyleAuthoringPlan): void {
  if (!isWordStyleAuthoringPlan(plan)) throw new Error('Invalid Word style authoring plan')
  for (const op of plan.ops) {
    switch (op.op) {
      case 'linkStyles':
        linkStyles(parts, op.paragraphStyleId, op.characterStyleId)
        break
      case 'setThemeColor':
        setThemeColorSlot(parts, op.slot, op.color)
        break
      case 'setThemeColorTransforms':
        setThemeColorTransforms(parts, op.slot, op.transforms)
        break
      case 'setThemeFont':
        setThemeFont(parts, op.scheme, op.script, op.typeface)
        break
      case 'setThemeSupplementalFont':
        setThemeSupplementalFont(parts, op.scheme, op.script, op.typeface)
        break
      case 'setNumberingLevelOverride':
        setNumberingLevelOverride(parts, op.numId, op.ilvl, op.startOverride)
        break
      case 'setNumberingOverrideLevel':
        setNumberingOverrideLevel(parts, op.numId, op.ilvl, op.level)
        break
      case 'setNumberingContinuation':
        setNumberingContinuation(parts, op.numId, op.ilvl, op.mode === 'restart' ? op.restartAt ?? null : null)
        break
      case 'linkNumberingStyle':
        setNumberingLevelStyleLink(parts, op.abstractNumId, op.ilvl, op.styleId)
        break
    }
  }
}

/** The accepted baseline a theme/numbering authoring mutation binds to. */
export interface WordStyleAuthoringBaseline extends WordStyleMutationBaseline {
  /** Pinned sha256 (bare hex) of the captured numbering part, or null when none is captured. */
  numberingChecksum?: string | null
  /** Pinned sha256 (bare hex) of the captured theme part, or null when none is captured. */
  themeChecksum?: string | null
}

export interface PreparedStyleAuthoringMutation {
  /** Candidate package with the plan applied (deep clone; the source parts are never mutated). */
  candidateParts: OoxmlZipPart[]
  /**
   * Exact target canonical fields computed from the candidate BEFORE acceptance.
   * `wordStyles`/`display` mirror the style-domain target; `numbering`/`theme`
   * are the refreshed source-bound summaries for the parent to publish under
   * its own model fields once those seams exist.
   */
  target: {
    wordStyles: WordStyleSummary | null
    display: Record<string, WordStyleDisplay>
    numberingLabels?: Array<string | null>
    numbering?: Record<string, unknown> | null
    theme?: OoxmlTheme | null
  }
  /** Binding proof: every hash pins the source the mutation was prepared under. */
  proof: {
    sourcePackageHash: string
    modelHash: string
    sourceStyleChecksum: string | null
    sourceNumberingChecksum: string | null
    sourceThemeChecksum: string | null
    planDigest: string
  }
  /** False when the plan carried no ops (no-op save; part bytes untouched). */
  changed: boolean
  /** The validated, deeply frozen plan. Reuse after publication refuses as stale. */
  plan: Readonly<WordStyleAuthoringPlan>
}

/**
 * Prepare a reviewed expanded authoring mutation under a pinned source.
 *
 * Validates the baseline (model hash, styles summary, optional numbering/theme
 * checksums, paragraph references), refuses stale baselines, validates the ops
 * against the live parts, clones the package and applies the plan to the CLONE
 * only, then derives the exact target fields. The source parts and the accepted
 * canonical model are never mutated. Reusing a plan after the package changed
 * fails closed (the plan is bound to the whole-source package hash).
 */
export function prepareStyleAuthoringMutation(parts: OoxmlZipPart[], baseline: WordStyleAuthoringBaseline,
  ops: WordStyleAuthoringOp[]): PreparedStyleAuthoringMutation {
  if (!baseline || typeof baseline !== 'object') throw new Error('Invalid Word style authoring baseline')
  if (typeof baseline.modelHash !== 'string' || !/^sha256:[a-f0-9]{64}$/.test(baseline.modelHash)) {
    throw new Error('Invalid canonical model hash in style authoring baseline')
  }
  if (baseline.styles !== null && !isWordStyleSummary(baseline.styles)) {
    throw new Error('Invalid wordStyles summary in style authoring baseline')
  }
  for (const key of ['numberingChecksum', 'themeChecksum'] as const) {
    const value = baseline[key]
    if (value !== undefined && value !== null && (typeof value !== 'string' || !/^[a-f0-9]{64}$/.test(value))) {
      throw new Error('Invalid source part checksum in style authoring baseline')
    }
  }
  if (baseline.paragraphs !== undefined) {
    if (!Array.isArray(baseline.paragraphs) || baseline.paragraphs.length > 100000) {
      throw new Error('Invalid paragraph references in style authoring baseline')
    }
    for (const paragraph of baseline.paragraphs) {
      if (!paragraph || typeof paragraph !== 'object') throw new Error('Invalid paragraph reference in style authoring baseline')
      if (paragraph.numbering !== undefined && paragraph.numbering !== null && !isWordNumbering(paragraph.numbering)) {
        throw new Error('Invalid paragraph numbering reference in style authoring baseline')
      }
    }
  }
  const liveStyles = importStyleCatalog(parts)
  const liveNumbering = readNumberingCatalog(parts)
  const themePartName = resolveThemePartName(parts)
  const liveThemeChecksum = themePartName ? sha256(parts.find(part => part.name === themePartName)!.data) : null
  if (baseline.styles === null) {
    if (liveStyles !== null) throw new Error('Word style authoring baseline is stale: the package now captures a styles part')
  } else if (!liveStyles || liveStyles.checksum !== baseline.styles.checksum) {
    throw new Error('Word style authoring baseline is stale: the captured styles part changed')
  }
  const liveNumberingChecksum = liveNumbering ? liveNumbering.checksum : null
  if (baseline.numberingChecksum !== undefined && baseline.numberingChecksum !== liveNumberingChecksum) {
    throw new Error('Word style authoring baseline is stale: the captured numbering part changed')
  }
  if (baseline.themeChecksum !== undefined && baseline.themeChecksum !== liveThemeChecksum) {
    throw new Error('Word style authoring baseline is stale: the captured theme part changed')
  }
  const sourcePackageHash = packageHash(parts)
  const plan = deepFreeze(planStyleAuthoringEdit(parts, ops))
  const planDigest = sha256(JSON.stringify(plan.ops))
  // Clone first: the source package and its buffers are never mutated.
  const candidate = parts.map(part => ({ name: part.name, data: Buffer.from(part.data) }))
  compileStyleAuthoringOps(candidate, plan)
  if (packageHash(parts) !== sourcePackageHash) throw new Error('Source package mutated during style authoring preparation')
  const afterStyles = readStyleCatalog(candidate)
  const target: PreparedStyleAuthoringMutation['target'] = {
    wordStyles: afterStyles ? summaryOf(afterStyles) : null,
    display: refreshStyleDisplay(candidate, { catalog: afterStyles ?? undefined }) ?? {},
    numbering: importNumberingSummary(candidate),
    theme: readTheme(candidate)
  }
  if (baseline.paragraphs) {
    target.numberingLabels = computeInheritedNumberingLabels(candidate, baseline.paragraphs.map(paragraph => ({
      styleId: paragraph.styleId ?? null,
      direct: paragraph.numbering ? { numId: paragraph.numbering.numId, ilvl: paragraph.numbering.ilvl } : null
    }))).map(result => result.label)
  }
  return {
    candidateParts: candidate,
    target,
    proof: {
      sourcePackageHash,
      modelHash: baseline.modelHash,
      sourceStyleChecksum: liveStyles ? liveStyles.checksum : null,
      sourceNumberingChecksum: liveNumberingChecksum,
      sourceThemeChecksum: liveThemeChecksum,
      planDigest
    },
    changed: plan.ops.length > 0,
    plan
  }
}
