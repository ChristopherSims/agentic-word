/**
 * Word `w:tblLook` authority for source-owned rich stories.
 *
 * Table style conditional regions (`w:tblStylePr`) are only applied when the
 * table's own look flags enable them, so conditional formatting is never
 * guessed: the flags come either from the captured story table's `w:tblLook`
 * (byte-verified package authority) or, for tables this renderer authors, from
 * the exact look it emits itself (`WORD_STORY_AUTHORED_TABLE_LOOK`, mirrored
 * by `renderRichTable`).
 *
 * Bounded parsing:
 * - The redundant `w:val` bitmask and the six named flags must agree when both
 *   are present; a disagreement refuses instead of choosing one.
 * - Unknown attributes, child content or unbounded values refuse.
 * - A captured table without `w:tblLook` yields `null` (absence is preserved
 *   by the editor and is what a caller must not invent a look for).
 */
import { attribute, children, name, type XmlNode } from './xml'

export interface WordTableLook {
  firstRow: boolean
  lastRow: boolean
  firstColumn: boolean
  lastColumn: boolean
  noHBand: boolean
  noVBand: boolean
}

export const WORD_TABLE_LOOK_ATTRIBUTES = ['firstRow', 'lastRow', 'firstColumn', 'lastColumn', 'noHBand', 'noVBand'] as const

/** ST_TblLook bit positions for the six modeled flags. */
const WORD_TABLE_LOOK_BITS: Record<(typeof WORD_TABLE_LOOK_ATTRIBUTES)[number], number> = {
  firstRow: 0x0020, lastRow: 0x0040, firstColumn: 0x0080, lastColumn: 0x0100, noHBand: 0x0200, noVBand: 0x0400
}

/** The table look the rich story renderer emits for newly authored tables (byte-stable). */
export const WORD_STORY_AUTHORED_TABLE_LOOK: WordTableLook = {
  firstRow: true, lastRow: false, firstColumn: true, lastColumn: false, noHBand: false, noVBand: true
}

const ON = new Set(['1', 'true', 'on'])
const OFF = new Set(['0', 'false', 'off'])

/** Canonical `w:tblLook` element for a resolved look (six named flags, no derived bitmask). */
export function wordTableLookXml(look: WordTableLook): string {
  return '<w:tblLook' + WORD_TABLE_LOOK_ATTRIBUTES.map(key => ` w:${key}="${look[key] ? '1' : '0'}"`).join('') + '/>'
}

/** Bitmask form of a resolved look, used to cross-check a captured `w:val`. */
export function wordTableLookBitmask(look: WordTableLook): number {
  return WORD_TABLE_LOOK_ATTRIBUTES.reduce((bits, key) => bits | (look[key] ? WORD_TABLE_LOOK_BITS[key] : 0), 0)
}

/** Parse a captured `w:tblLook` element; `null` when the table has none. */
export function parseWordTableLook(tableProperties: XmlNode | undefined): WordTableLook | null {
  const candidates = tableProperties
    ? children(tableProperties).filter(node => name(node) === 'w:tblLook') : []
  if (candidates.length > 1) throw new Error('Duplicate Word table look')
  if (!candidates.length) return null
  const element = candidates[0]
  if (children(element).some(child => !(child.type === 'text' && !child.data.trim()))) {
    throw new Error('Unsupported Word table look content')
  }
  const named: Partial<WordTableLook> = {}
  if ('attribs' in element) {
    for (const key of Object.keys(element.attribs)) {
      if (key.startsWith('xmlns')) continue
      const pieces = key.split(':')
      if (pieces.length !== 2 || pieces[1] === 'val') continue
      if (!(WORD_TABLE_LOOK_ATTRIBUTES as readonly string[]).includes(pieces[1])) {
        throw new Error(`Unsupported Word table look attribute: ${pieces[1]}`)
      }
      const value = attribute(element, pieces[1])
      if (value === undefined) throw new Error('Unsupported Word table look attribute namespace')
      if (ON.has(value)) named[pieces[1] as (typeof WORD_TABLE_LOOK_ATTRIBUTES)[number]] = true
      else if (OFF.has(value)) named[pieces[1] as (typeof WORD_TABLE_LOOK_ATTRIBUTES)[number]] = false
      else throw new Error(`Unsupported Word table look value: ${value}`)
    }
  }
  const bitmask = attribute(element, 'val')
  let fromBitmask: WordTableLook | null = null
  if (bitmask !== undefined) {
    if (!/^[0-9a-fA-F]{1,4}$/.test(bitmask)) throw new Error('Unsupported Word table look bitmask')
    const bits = parseInt(bitmask, 16)
    fromBitmask = Object.fromEntries(WORD_TABLE_LOOK_ATTRIBUTES.map(key =>
      [key, (bits & WORD_TABLE_LOOK_BITS[key]) !== 0])) as unknown as WordTableLook
    for (const key of WORD_TABLE_LOOK_ATTRIBUTES) {
      if (named[key] !== undefined && named[key] !== fromBitmask[key]) {
        throw new Error('Word table look bitmask does not match the named flags')
      }
    }
  }
  if (!fromBitmask && WORD_TABLE_LOOK_ATTRIBUTES.some(key => named[key] === undefined)) {
    throw new Error('Incomplete Word table look flags')
  }
  const resolved = fromBitmask ?? (Object.fromEntries(WORD_TABLE_LOOK_ATTRIBUTES.map(key =>
    [key, named[key]])) as unknown as WordTableLook)
  for (const key of WORD_TABLE_LOOK_ATTRIBUTES) {
    if (typeof resolved[key] !== 'boolean') throw new Error('Incomplete Word table look flags')
  }
  return resolved
}
