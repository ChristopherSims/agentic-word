/**
 * Canonical style catalog edit plan contracts.
 *
 * A plan is authored-model data: a bounded, JSON-safe list of style-edit
 * operations plus the sha256 checksum of the captured styles part it was
 * planned against. Plans are validated by `planStyleCatalogEdit` (main) and
 * applied byte-preservingly by `compileStyleCatalogEdit` (main); a stale
 * checksum, unknown style reference, cyclic basedOn, conflicting defaults or
 * unsafe identifier fails closed. Plans never carry raw XML: property edits
 * are scalar tag + attributes only, so the compiled package always retains
 * unknown captured bytes.
 */

export type WordStyleEditSection = 'rPr' | 'pPr'
export type WordStyleEditType = 'paragraph' | 'character' | 'table' | 'numbering'

export interface WordStyleDefinitionOp {
  op: 'defineStyle'
  styleId: string
  type: WordStyleEditType
  name: string
  basedOn?: string
  next?: string
  link?: string
  /** Scalar run properties as tag → attributes (e.g. `{ 'w:color': { val: 'FF0000' } }`). */
  runProperties?: Record<string, Record<string, string>>
  paragraphProperties?: Record<string, Record<string, string>>
}

export interface WordStyleMetadataOp {
  op: 'setStyleMetadata'
  styleId: string
  /** string replaces, null removes, undefined leaves untouched. */
  name?: string | null
  basedOn?: string | null
  next?: string | null
  link?: string | null
}

export interface WordStylePropertyOp {
  op: 'setStyleProperty' | 'removeStyleProperty'
  styleId: string
  section: WordStyleEditSection
  /** Scalar property tag, e.g. `w:color`, `w:sz`, `w:spacing`. */
  tag: string
  /** Present only on setStyleProperty; attribute local names without prefix. */
  attributes?: Record<string, string>
}

export interface WordDocDefaultPropertyOp {
  op: 'setDocDefaultProperty' | 'removeDocDefaultProperty'
  section: WordStyleEditSection
  tag: string
  attributes?: Record<string, string>
}

export interface WordStyleDefaultOp {
  op: 'setStyleDefault'
  styleId: string
  /** true makes this the single default of its type (clearing others); false clears the flag. */
  isDefault: boolean
}

export type WordStyleEditOp = WordStyleDefinitionOp | WordStyleMetadataOp | WordStylePropertyOp | WordDocDefaultPropertyOp | WordStyleDefaultOp

export interface WordStyleEditPlan {
  version: 1
  /** sha256 of the captured styles part this plan was validated against. */
  checksum: string
  ops: WordStyleEditOp[]
}

const STYLE_ID = /^[A-Za-z0-9_][A-Za-z0-9_ .-]{0,254}$/
const TAG = /^w:[A-Za-z]+$/
const SAFE_TEXT = /^[^\u0000-\u001f\u007f<>]{1,255}$/
const SAFE_ATTR_KEY = /^[A-Za-z][A-Za-z0-9]{0,31}$/
const SAFE_ATTR_VALUE = /^[^\u0000-\u001f\u007f<>]{0,255}$/

export const isWordStyleEditId = (value: unknown): value is string =>
  typeof value === 'string' && STYLE_ID.test(value)

const isAttributes = (value: unknown): value is Record<string, string> =>
  !!value && typeof value === 'object' && !Array.isArray(value) &&
  Object.keys(value as object).length <= 64 &&
  Object.entries(value as Record<string, unknown>).every(([key, entry]) =>
    SAFE_ATTR_KEY.test(key) && typeof entry === 'string' && SAFE_ATTR_VALUE.test(entry))

const isPropertyMap = (value: unknown): value is Record<string, Record<string, string>> =>
  !!value && typeof value === 'object' && !Array.isArray(value) &&
  Object.keys(value as object).length <= 64 &&
  Object.entries(value as Record<string, unknown>).every(([tag, attrs]) => TAG.test(tag) && isAttributes(attrs))

const isMetadataValue = (value: unknown): value is string | null | undefined =>
  value === undefined || value === null || (typeof value === 'string' && SAFE_TEXT.test(value))

/** Fail-closed structural validation of a canonical style edit plan. */
export const isWordStyleEditPlan = (value: unknown): value is WordStyleEditPlan => {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false
  const plan = value as Record<string, unknown>
  if (plan.version !== 1 || Object.keys(plan).some(key => !['version', 'checksum', 'ops'].includes(key))) return false
  if (typeof plan.checksum !== 'string' || !/^sha256:[a-f0-9]{64}$/.test(plan.checksum)) return false
  if (!Array.isArray(plan.ops) || plan.ops.length > 256) return false
  return plan.ops.every((op: unknown) => {
    if (!op || typeof op !== 'object' || Array.isArray(op)) return false
    const entry = op as Record<string, unknown>
    switch (entry.op) {
      case 'defineStyle':
        return Object.keys(entry).every(key =>
          ['op', 'styleId', 'type', 'name', 'basedOn', 'next', 'link', 'runProperties', 'paragraphProperties'].includes(key)) &&
          isWordStyleEditId(entry.styleId) &&
          ['paragraph', 'character', 'table', 'numbering'].includes(String(entry.type)) &&
          typeof entry.name === 'string' && SAFE_TEXT.test(entry.name) &&
          ['basedOn', 'next', 'link'].every(key => entry[key] === undefined || isWordStyleEditId(entry[key])) &&
          (entry.runProperties === undefined || isPropertyMap(entry.runProperties)) &&
          (entry.paragraphProperties === undefined || isPropertyMap(entry.paragraphProperties))
      case 'setStyleMetadata':
        return Object.keys(entry).every(key => ['op', 'styleId', 'name', 'basedOn', 'next', 'link'].includes(key)) &&
          isWordStyleEditId(entry.styleId) &&
          ['name', 'basedOn', 'next', 'link'].every(key => isMetadataValue(entry[key]))
      case 'setStyleProperty':
        return Object.keys(entry).every(key => ['op', 'styleId', 'section', 'tag', 'attributes'].includes(key)) &&
          isWordStyleEditId(entry.styleId) && ['rPr', 'pPr'].includes(String(entry.section)) &&
          typeof entry.tag === 'string' && TAG.test(entry.tag) && isAttributes(entry.attributes)
      case 'removeStyleProperty':
        return Object.keys(entry).every(key => ['op', 'styleId', 'section', 'tag'].includes(key)) &&
          isWordStyleEditId(entry.styleId) && ['rPr', 'pPr'].includes(String(entry.section)) &&
          typeof entry.tag === 'string' && TAG.test(entry.tag)
      case 'setDocDefaultProperty':
        return Object.keys(entry).every(key => ['op', 'section', 'tag', 'attributes'].includes(key)) &&
          ['rPr', 'pPr'].includes(String(entry.section)) &&
          typeof entry.tag === 'string' && TAG.test(entry.tag) && isAttributes(entry.attributes)
      case 'removeDocDefaultProperty':
        return Object.keys(entry).every(key => ['op', 'section', 'tag'].includes(key)) &&
          ['rPr', 'pPr'].includes(String(entry.section)) && typeof entry.tag === 'string' && TAG.test(entry.tag)
      case 'setStyleDefault':
        return Object.keys(entry).every(key => ['op', 'styleId', 'isDefault'].includes(key)) &&
          isWordStyleEditId(entry.styleId) && typeof entry.isDefault === 'boolean'
      default:
        return false
    }
  })
}
