/**
 * Expanded style/numbering authoring contracts (source-native publication).
 *
 * This module is deliberately separate from `ooxml-style-edit.ts`: the ops
 * here reach parts the base style plan never touched — the theme part
 * (color/font schemes) and the numbering part (bounded multilevel overrides,
 * restarts, continuation and style-linked numbering) — plus reciprocal
 * paragraph/character style linking. They are validated fail-closed as plain
 * JSON (no raw XML, no package bytes, no paths) and applied by the owned main
 * modules through bounded splices that preserve unknown XML.
 *
 * Integration contract (parent-owned wiring, applied later):
 * - A plan is `{ version: 1, checksum: 'sha256:<package hash>', ops }`; the
 *   checksum binds the whole source package (all parts), not one part.
 * - `prepareStyleAuthoringMutation` (main) accepts these ops and returns the
 *   candidate parts plus exact target fields, mirroring the style-domain
 *   prepare/ack/save flow. Until the parent extends `OoxmlMutationDomain` and
 *   the tool/preload seams with this op union, only the exported builders for
 *   the *existing* base ops (`buildStyleLinkOp`, `buildStylePropertyOp`,
 *   `buildRemoveStylePropertyOp`) are reachable through the current bridge.
 */

import type { WordStyleEditOp, WordStyleEditSection } from './ooxml-style-edit'

export const WORD_STYLE_AUTHORING_VERSION = 1

const STYLE_ID = /^[A-Za-z0-9_][A-Za-z0-9_ .-]{0,254}$/
const SAFE_TEXT = /^[^\u0000-\u001f\u007f<>;{}]{1,255}$/
const HEX_RGB = /^[0-9a-fA-F]{6}$/

export const WORD_THEME_COLOR_SLOTS = ['dk1', 'lt1', 'dk2', 'lt2', 'accent1', 'accent2', 'accent3',
  'accent4', 'accent5', 'accent6', 'hlink', 'folHlink'] as const
export type WordThemeColorSlot = (typeof WORD_THEME_COLOR_SLOTS)[number]

export const WORD_THEME_FONT_SCRIPTS = ['latin', 'ea', 'cs'] as const
export type WordThemeFontScript = (typeof WORD_THEME_FONT_SCRIPTS)[number]

/**
 * ISO 15924 script code of an optional supplemental font-scheme entry
 * (`a:font script="…" typeface="…"`, DrawingML `CT_FontCollection`). The
 * pattern is authoritative (Word emits four-letter codes, first uppercase,
 * e.g. `Jpan`, `Hang`, `Hans`, `Hant`, `Arab`, `Hebr`, `Thai`, `Viet`);
 * `WORD_THEME_SUPPLEMENTAL_SCRIPT_PRESETS` is only a curated UI list.
 */
export const WORD_THEME_SUPPLEMENTAL_SCRIPT = /^[A-Z][a-z]{3}$/
export const WORD_THEME_SUPPLEMENTAL_SCRIPT_PRESETS = ['Jpan', 'Hang', 'Hans', 'Hant', 'Arab', 'Hebr', 'Thai',
  'Deva', 'Beng', 'Guru', 'Knda', 'Mlym', 'Taml', 'Telu', 'Khmr', 'Laoo', 'Mymr', 'Tibt', 'Viet', 'Geor', 'Armn',
  'Grek', 'Cyrl', 'Cher', 'Cans', 'Mong', 'Syrc'] as const

export const WORD_NUMBERING_FORMATS = ['none', 'bullet', 'decimal', 'decimalZero', 'upperLetter', 'lowerLetter',
  'upperRoman', 'lowerRoman', 'ordinal', 'cardinalText', 'ordinalText',
  'hex', 'decimalFullWidth', 'decimalEnclosedCircle'] as const
export type WordNumberingFormat = (typeof WORD_NUMBERING_FORMATS)[number]

export const WORD_NUMBERING_SUFFIXES = ['tab', 'space', 'nothing'] as const
export type WordNumberingSuffix = (typeof WORD_NUMBERING_SUFFIXES)[number]

/** One authored multilevel list level; `ilvl` is bound by the operation context. */
export interface WordNumberingLevelSpec {
  numFmt: WordNumberingFormat
  lvlText: string
  start?: number
  suffix?: WordNumberingSuffix
  /** Legal numbering substitution (`w:isLgl`). */
  isLgl?: boolean
  /** Restart after the given level (0 = never); absent = restart on any higher level. */
  restart?: number
  /** Paragraph style linked to this level (`w:pStyle`). */
  pStyle?: string
  indent?: { left: number; hanging?: number }
}

export interface WordLinkStylesOp {
  op: 'linkStyles'
  paragraphStyleId: string
  /** Character style to link, or null to unlink the current pairing. */
  characterStyleId: string | null
}

export interface WordThemeColorOp {
  op: 'setThemeColor'
  slot: WordThemeColorSlot
  /**
   * Hex RGB (with or without '#'), or `null` to request clearing the slot. The
   * main process refuses `null`: every DrawingML `CT_ColorScheme` palette slot
   * is required, so clearing one would publish an invalid theme.
   */
  color: string | null
}

/**
 * The exact modeled subset of DrawingML color transforms (`CT_Color`
 * `EG_ColorTransform`) that authoring supports, in application order.
 * `tint`/`shade`/`lumMod`/`lumOff` modulate HSL luminance; `alpha` is
 * recorded metadata (it does not change the resolved RGB hex).
 * `sat`/`satMod`/`satOff` set, scale or offset HSL saturation. Every other
 * DrawingML transform (hue, comp, gamma, scrgb channels, …) is
 * deliberately NOT in this subset: a captured slot carrying one stays
 * preserved-only and any transform edit on it refuses explicitly.
 */
export const WORD_THEME_COLOR_TRANSFORMS = ['tint', 'shade', 'lumMod', 'lumOff', 'alpha',
  'sat', 'satMod', 'satOff'] as const
export type WordThemeColorTransformKind = (typeof WORD_THEME_COLOR_TRANSFORMS)[number]

/**
 * One modeled palette-color transform. `value` is a DrawingML `ST_Percentage`
 * in integer thousandths of a percent (e.g. 50000 = 50%), exactly as
 * serialized in `val`. Offsets admit -100000..100000; other kinds 0..100000.
 */
export interface WordThemeColorTransform {
  kind: WordThemeColorTransformKind
  value: number
}

/** Bounded signed offsets; scale, alpha and absolute-value transforms stay nonnegative. */
export const wordThemeColorTransformMinimum = (kind: WordThemeColorTransformKind): number =>
  kind === 'lumOff' || kind === 'satOff' ? -100000 : 0

export const isWordThemeColorTransformValue = (kind: WordThemeColorTransformKind, value: unknown): value is number =>
  Number.isInteger(value) && (value as number) >= wordThemeColorTransformMinimum(kind) && (value as number) <= 100000

export interface WordThemeColorTransformsOp {
  op: 'setThemeColorTransforms'
  slot: WordThemeColorSlot
  /**
   * Full replacement transform list for the slot's color choice, applied in
   * the given order; `[]` clears all transforms. Each kind at most once. The
   * base color (srgbClr val / sysClr val+lastClr and any unknown base
   * attributes) is never touched; a slot whose captured choice carries
   * transforms outside the modeled subset refuses rather than dropping them.
   */
  transforms: WordThemeColorTransform[]
}

export interface WordThemeFontOp {
  op: 'setThemeFont'
  scheme: 'major' | 'minor'
  script: WordThemeFontScript
  /**
   * Typeface name, or `null` to reset the mandatory script entry to the
   * schema-valid empty typeface (`typeface=""`). The required `latin`/`ea`/`cs`
   * element is never deleted.
   */
  typeface: string | null
}

export interface WordThemeSupplementalFontOp {
  op: 'setThemeSupplementalFont'
  scheme: 'major' | 'minor'
  /** ISO 15924 script code (e.g. `Jpan`); never `latin`/`ea`/`cs` — those are the mandatory scripts. */
  script: string
  /**
   * Typeface name, or `null` to REMOVE the entry. Unlike the mandatory
   * `latin`/`ea`/`cs` scripts, supplemental `a:font` entries are optional
   * (`minOccurs="0"` in `CT_FontCollection`), so removal publishes a
   * schema-valid theme; setting one inserts or updates in place.
   */
  typeface: string | null
}

export interface WordNumberingLevelOverrideOp {
  op: 'setNumberingLevelOverride'
  numId: number
  ilvl: number
  /** startOverride value, or null to clear it (continue the list). */
  startOverride: number | null
}

export interface WordNumberingOverrideLevelOp {
  op: 'setNumberingOverrideLevel'
  numId: number
  ilvl: number
  /** Full replacement level for this instance, or null to remove it. */
  level: WordNumberingLevelSpec | null
}

export interface WordNumberingContinuationOp {
  op: 'setNumberingContinuation'
  numId: number
  ilvl: number
  /** `continue` keeps the running counter; `restart` pins the next value. */
  mode: 'continue' | 'restart'
  /** Required (and only valid) for `restart`. */
  restartAt?: number
}

export interface WordNumberingStyleLinkOp {
  op: 'linkNumberingStyle'
  abstractNumId: number
  ilvl: number
  /** Paragraph style id bound to the level (`w:pStyle`), or null to clear it. */
  styleId: string | null
}

export type WordStyleAuthoringOp =
  | WordLinkStylesOp
  | WordThemeColorOp
  | WordThemeColorTransformsOp
  | WordThemeFontOp
  | WordThemeSupplementalFontOp
  | WordNumberingLevelOverrideOp
  | WordNumberingOverrideLevelOp
  | WordNumberingContinuationOp
  | WordNumberingStyleLinkOp

export interface WordStyleAuthoringPlan {
  version: typeof WORD_STYLE_AUTHORING_VERSION
  /** sha256 of the source package (part names + bytes, in order). */
  checksum: string
  ops: WordStyleAuthoringOp[]
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  !!value && typeof value === 'object' && !Array.isArray(value)

const isStyleId = (value: unknown): value is string => typeof value === 'string' && STYLE_ID.test(value)
const isSafeTypeface = (value: unknown): value is string => typeof value === 'string' && SAFE_TEXT.test(value)
const isLevelIndex = (value: unknown): value is number =>
  Number.isInteger(value) && (value as number) >= 0 && (value as number) <= 8
const isPositiveId = (value: unknown, min: number): value is number =>
  Number.isInteger(value) && (value as number) >= min && (value as number) <= 32767
const isCounter = (value: unknown): value is number =>
  Number.isInteger(value) && (value as number) >= 0 && (value as number) <= 32767

const isIndent = (value: unknown): boolean => {
  if (value === undefined) return true
  if (!isRecord(value)) return false
  if (Object.keys(value).some(key => !['left', 'hanging'].includes(key))) return false
  if (value.left !== undefined && (!Number.isInteger(value.left) || (value.left as number) < 0 || (value.left as number) > 31680)) return false
  if (value.hanging !== undefined && (!Number.isInteger(value.hanging) || (value.hanging as number) < 0 || (value.hanging as number) > 31680)) return false
  return value.left !== undefined || value.hanging !== undefined
}

/** Fail-closed validation: unique modeled kinds and bounded integer percentages. */
export const isWordThemeColorTransformList = (value: unknown): value is WordThemeColorTransform[] => {
  if (!Array.isArray(value) || value.length > WORD_THEME_COLOR_TRANSFORMS.length) return false
  const seen = new Set<string>()
  return value.every(entry => {
    if (!isRecord(entry)) return false
    if (Object.keys(entry).some(key => !['kind', 'value'].includes(key))) return false
    if (!WORD_THEME_COLOR_TRANSFORMS.includes(entry.kind as WordThemeColorTransformKind)) return false
    if (seen.has(entry.kind as string)) return false
    seen.add(entry.kind as string)
    return isWordThemeColorTransformValue(entry.kind as WordThemeColorTransformKind, entry.value)
  })
}

export const isWordNumberingLevelSpec = (value: unknown): value is WordNumberingLevelSpec => {
  if (!isRecord(value)) return false
  const level = value
  if (Object.keys(level).some(key =>
    !['numFmt', 'lvlText', 'start', 'suffix', 'isLgl', 'restart', 'pStyle', 'indent'].includes(key))) return false
  if (!WORD_NUMBERING_FORMATS.includes(level.numFmt as WordNumberingFormat)) return false
  if (typeof level.lvlText !== 'string' || level.lvlText.length > 32 || /[\u0000-\u001f\u007f<>]/.test(level.lvlText)) return false
  if (level.numFmt === 'bullet' && level.lvlText.length !== 1) return false
  if (level.start !== undefined && !isCounter(level.start)) return false
  if (level.suffix !== undefined && !WORD_NUMBERING_SUFFIXES.includes(level.suffix as WordNumberingSuffix)) return false
  if (level.isLgl !== undefined && typeof level.isLgl !== 'boolean') return false
  if (level.restart !== undefined && (!Number.isInteger(level.restart) || (level.restart as number) < 0 || (level.restart as number) > 9)) return false
  if (level.pStyle !== undefined && !isStyleId(level.pStyle)) return false
  return isIndent(level.indent)
}

/** Fail-closed structural validation of one expanded authoring operation. */
export const isWordStyleAuthoringOp = (value: unknown): value is WordStyleAuthoringOp => {
  if (!isRecord(value)) return false
  switch (value.op) {
    case 'linkStyles':
      return Object.keys(value).every(key => ['op', 'paragraphStyleId', 'characterStyleId'].includes(key)) &&
        isStyleId(value.paragraphStyleId) &&
        (value.characterStyleId === null || isStyleId(value.characterStyleId))
    case 'setThemeColor':
      return Object.keys(value).every(key => ['op', 'slot', 'color'].includes(key)) &&
        WORD_THEME_COLOR_SLOTS.includes(value.slot as WordThemeColorSlot) &&
        (value.color === null || (typeof value.color === 'string' && HEX_RGB.test(value.color)))
    case 'setThemeColorTransforms': {
      if (!Object.keys(value).every(key => ['op', 'slot', 'transforms'].includes(key))) return false
      if (!WORD_THEME_COLOR_SLOTS.includes(value.slot as WordThemeColorSlot)) return false
      return isWordThemeColorTransformList(value.transforms)
    }
    case 'setThemeFont':
      return Object.keys(value).every(key => ['op', 'scheme', 'script', 'typeface'].includes(key)) &&
        (value.scheme === 'major' || value.scheme === 'minor') &&
        WORD_THEME_FONT_SCRIPTS.includes(value.script as WordThemeFontScript) &&
        (value.typeface === null || isSafeTypeface(value.typeface))
    case 'setThemeSupplementalFont':
      return Object.keys(value).every(key => ['op', 'scheme', 'script', 'typeface'].includes(key)) &&
        (value.scheme === 'major' || value.scheme === 'minor') &&
        typeof value.script === 'string' && WORD_THEME_SUPPLEMENTAL_SCRIPT.test(value.script) &&
        (value.typeface === null || isSafeTypeface(value.typeface))
    case 'setNumberingLevelOverride':
      return Object.keys(value).every(key => ['op', 'numId', 'ilvl', 'startOverride'].includes(key)) &&
        isPositiveId(value.numId, 1) && isLevelIndex(value.ilvl) &&
        (value.startOverride === null || isCounter(value.startOverride))
    case 'setNumberingOverrideLevel':
      return Object.keys(value).every(key => ['op', 'numId', 'ilvl', 'level'].includes(key)) &&
        isPositiveId(value.numId, 1) && isLevelIndex(value.ilvl) &&
        (value.level === null || isWordNumberingLevelSpec(value.level))
    case 'setNumberingContinuation': {
      if (!Object.keys(value).every(key => ['op', 'numId', 'ilvl', 'mode', 'restartAt'].includes(key))) return false
      if (!isPositiveId(value.numId, 1) || !isLevelIndex(value.ilvl)) return false
      if (value.mode === 'continue') return value.restartAt === undefined
      return value.mode === 'restart' && isCounter(value.restartAt)
    }
    case 'linkNumberingStyle':
      return Object.keys(value).every(key => ['op', 'abstractNumId', 'ilvl', 'styleId'].includes(key)) &&
        Number.isInteger(value.abstractNumId) && (value.abstractNumId as number) >= 0 && (value.abstractNumId as number) <= 100000 &&
        isLevelIndex(value.ilvl) && (value.styleId === null || isStyleId(value.styleId))
    default:
      return false
  }
}

/** Fail-closed structural validation of an expanded authoring plan. */
export const isWordStyleAuthoringPlan = (value: unknown): value is WordStyleAuthoringPlan => {
  if (!isRecord(value)) return false
  if (value.version !== WORD_STYLE_AUTHORING_VERSION) return false
  if (Object.keys(value).some(key => !['version', 'checksum', 'ops'].includes(key))) return false
  if (typeof value.checksum !== 'string' || !/^sha256:[a-f0-9]{64}$/.test(value.checksum)) return false
  if (!Array.isArray(value.ops) || value.ops.length > 256) return false
  return value.ops.every(isWordStyleAuthoringOp)
}

// ─── Request contract for the new `styleAuthoring` mutation domain ───────────

/** Domain tag for the expanded authoring request (parent extends the union). */
export const WORD_STYLE_AUTHORING_DOMAIN = 'styleAuthoring'

export interface WordStyleAuthoringRequest {
  version: typeof WORD_STYLE_AUTHORING_VERSION
  domain: typeof WORD_STYLE_AUTHORING_DOMAIN
  ops: WordStyleAuthoringOp[]
}

/**
 * Fail-closed structural validation of a `styleAuthoring` domain request.
 * Mirrors the base `style` domain (1-256 ops, unknown keys refuse). The main
 * process re-validates authoritatively against the captured package.
 */
export const isWordStyleAuthoringRequest = (value: unknown): value is WordStyleAuthoringRequest => {
  if (!isRecord(value)) return false
  if (value.version !== WORD_STYLE_AUTHORING_VERSION || value.domain !== WORD_STYLE_AUTHORING_DOMAIN) return false
  if (Object.keys(value).some(key => !['version', 'domain', 'ops'].includes(key))) return false
  if (!Array.isArray(value.ops) || value.ops.length === 0 || value.ops.length > 256) return false
  return value.ops.every(isWordStyleAuthoringOp)
}

// ─── Real builders for the expanded `styleAuthoring` operations ─────────────

const assertAuthoringOp = (op: WordStyleAuthoringOp, label: string): WordStyleAuthoringOp => {
  if (!isWordStyleAuthoringOp(op)) throw new Error(`Invalid ${label} operation`)
  return op
}

const normalizeHexColor = (value: string): string => {
  const normalized = value.trim().replace(/^#/, '')
  if (!HEX_RGB.test(normalized)) throw new Error('Theme color must be a 6-digit hex value (e.g. #1F4E79)')
  return normalized.toUpperCase()
}

/**
 * Reciprocal paragraph/character style link through the real `linkStyles`
 * authoring operation (never a raw `setStyleMetadata` write): the main process
 * enforces type compatibility and one-to-one reciprocity. `null` unlinks.
 */
export const buildLinkStylesOp = (paragraphStyleId: string, characterStyleId: string | null): WordStyleAuthoringOp =>
  assertAuthoringOp({ op: 'linkStyles', paragraphStyleId, characterStyleId }, 'linked style')

/**
 * Set a theme color-scheme slot. `null` is structurally representable but the
 * main process refuses it: all twelve DrawingML palette slots are required.
 */
export const buildThemeColorOp = (slot: WordThemeColorSlot, color: string | null): WordStyleAuthoringOp =>
  assertAuthoringOp({ op: 'setThemeColor', slot, color: color === null ? null : normalizeHexColor(color) }, 'theme color')

/** Set a theme font-scheme script typeface, or reset it to `typeface=""` with `null`. */
export const buildThemeFontOp = (scheme: 'major' | 'minor', script: WordThemeFontScript,
  typeface: string | null): WordStyleAuthoringOp =>
  assertAuthoringOp({ op: 'setThemeFont', scheme, script, typeface: typeface === null ? null : typeface.trim() }, 'theme font')

/**
 * Replace the modeled transform list of a theme palette slot's color choice
 * (`[]` clears all transforms). The base color is untouched; captured slots
 * carrying transforms outside the modeled subset refuse in the main process.
 */
export const buildThemeColorTransformsOp = (slot: WordThemeColorSlot,
  transforms: WordThemeColorTransform[]): WordStyleAuthoringOp =>
  assertAuthoringOp({ op: 'setThemeColorTransforms', slot, transforms }, 'theme color transforms')

/**
 * Set a supplemental script font (`a:font script="…"`) in a theme font
 * collection, or remove the optional entry with `null`. Removal is
 * schema-valid because supplemental entries are `minOccurs="0"`; the mandatory
 * `latin`/`ea`/`cs` scripts are never touched by this operation.
 */
export const buildThemeSupplementalFontOp = (scheme: 'major' | 'minor', script: string,
  typeface: string | null): WordStyleAuthoringOp =>
  assertAuthoringOp({ op: 'setThemeSupplementalFont', scheme, script, typeface: typeface === null ? null : typeface.trim() },
    'theme supplemental font')

/** Set or clear (`null`) a numbering-instance level start override. */
export const buildNumberingLevelOverrideOp = (numId: number, ilvl: number,
  startOverride: number | null): WordStyleAuthoringOp =>
  assertAuthoringOp({ op: 'setNumberingLevelOverride', numId, ilvl, startOverride }, 'numbering level override')

/** Continue a list (running counter) or restart it at an explicit value. */
export const buildNumberingContinuationOp = (numId: number, ilvl: number, mode: 'continue' | 'restart',
  restartAt?: number): WordStyleAuthoringOp =>
  assertAuthoringOp(mode === 'continue'
    ? { op: 'setNumberingContinuation', numId, ilvl, mode }
    : { op: 'setNumberingContinuation', numId, ilvl, mode, restartAt }, 'numbering continuation')

/** Author, replace or clear (`null`) a full replacement level inside an instance override. */
export const buildNumberingOverrideLevelOp = (numId: number, ilvl: number, level: {
  numFmt: string
  lvlText: string
  start?: number
  suffix?: string
  isLgl?: boolean
  restart?: number
  pStyle?: string
} | null): WordStyleAuthoringOp => {
  if (level === null) {
    return assertAuthoringOp({ op: 'setNumberingOverrideLevel', numId, ilvl, level: null }, 'numbering override level')
  }
  const spec: WordNumberingLevelSpec = {
    numFmt: level.numFmt as WordNumberingFormat,
    lvlText: level.lvlText
  }
  if (level.start !== undefined) spec.start = level.start
  if (level.suffix !== undefined) spec.suffix = level.suffix as WordNumberingSuffix
  if (level.isLgl !== undefined) spec.isLgl = level.isLgl
  if (level.restart !== undefined) spec.restart = level.restart
  if (level.pStyle !== undefined) spec.pStyle = level.pStyle
  return assertAuthoringOp({ op: 'setNumberingOverrideLevel', numId, ilvl, level: spec }, 'numbering override level')
}

/** Bind or clear (`null`) the paragraph style that inherits an abstract level's numbering. */
export const buildNumberingStyleLinkOp = (abstractNumId: number, ilvl: number,
  styleId: string | null): WordStyleAuthoringOp =>
  assertAuthoringOp({ op: 'linkNumberingStyle', abstractNumId, ilvl, styleId }, 'numbering style link')

// ─── Builders for base ops reachable through the existing `style` bridge ────

/** Bounded scalar style property edit (base `setStyleProperty` op). */
export const buildStylePropertyOp = (styleId: string, section: WordStyleEditSection, tag: string,
  attributes: Record<string, string>): WordStyleEditOp =>
  ({ op: 'setStyleProperty', styleId, section, tag, attributes })

/** Remove a captured scalar style property (base `removeStyleProperty` op). */
export const buildRemoveStylePropertyOp = (styleId: string, section: WordStyleEditSection, tag: string): WordStyleEditOp =>
  ({ op: 'removeStyleProperty', styleId, section, tag })
