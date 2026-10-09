/**
 * Shared contract tests for the supplemental theme script font authoring op
 * (`setThemeSupplementalFont`): fail-closed structural validation, the real
 * builder, and plan/request integration through the existing authoring seams.
 */
import { describe, expect, it } from 'vitest'
import {
  buildThemeSupplementalFontOp, isWordStyleAuthoringOp, isWordStyleAuthoringPlan, isWordStyleAuthoringRequest,
  WORD_THEME_SUPPLEMENTAL_SCRIPT, WORD_THEME_SUPPLEMENTAL_SCRIPT_PRESETS,
  type WordStyleAuthoringOp
} from '../../src/shared/ooxml-style-authoring'
import { isOoxmlMutationDomainRequest } from '../../src/shared/ooxml-mutation'

const CHECKSUM = 'sha256:' + 'cd'.repeat(32)

describe('setThemeSupplementalFont shared contract', () => {
  it('accepts set and remove operations with ISO 15924 script codes', () => {
    expect(isWordStyleAuthoringOp({ op: 'setThemeSupplementalFont', scheme: 'major', script: 'Jpan', typeface: 'MS Mincho' })).toBe(true)
    expect(isWordStyleAuthoringOp({ op: 'setThemeSupplementalFont', scheme: 'minor', script: 'Viet', typeface: null })).toBe(true)
    // Every curated preset satisfies the authoritative pattern.
    for (const preset of WORD_THEME_SUPPLEMENTAL_SCRIPT_PRESETS) expect(WORD_THEME_SUPPLEMENTAL_SCRIPT.test(preset)).toBe(true)
  })

  it('refuses malformed operations closed', () => {
    const bad: unknown[] = [
      { op: 'setThemeSupplementalFont', scheme: 'major', script: 'jpan', typeface: 'MS Mincho' }, // lowercase
      { op: 'setThemeSupplementalFont', scheme: 'major', script: 'Japanese', typeface: 'MS Mincho' }, // not ISO 15924
      { op: 'setThemeSupplementalFont', scheme: 'major', script: 'Jp1n', typeface: 'MS Mincho' },
      { op: 'setThemeSupplementalFont', scheme: 'major', script: '', typeface: 'MS Mincho' },
      { op: 'setThemeSupplementalFont', scheme: 'body', script: 'Jpan', typeface: 'MS Mincho' },
      { op: 'setThemeSupplementalFont', scheme: 'major', script: 'Jpan', typeface: '' }, // empty typeface is only meaningful on mandatory scripts
      { op: 'setThemeSupplementalFont', scheme: 'major', script: 'Jpan', typeface: 'Bad<Font' },
      { op: 'setThemeSupplementalFont', scheme: 'major', script: 'Jpan', typeface: 'MS Mincho', extra: true },
      { op: 'setThemeSupplementalFont', scheme: 'major', script: 'Jpan' },
      { op: 'setThemeSupplementalFont', scheme: 'major', script: 'Jpan', typeface: 42 }
    ]
    for (const entry of bad) expect(isWordStyleAuthoringOp(entry)).toBe(false)
    // The mandatory scripts remain exclusive to setThemeFont.
    expect(isWordStyleAuthoringOp({ op: 'setThemeFont', scheme: 'major', script: 'Jpan', typeface: 'X' })).toBe(false)
  })

  it('builds validated ops and throws on invalid input', () => {
    expect(buildThemeSupplementalFontOp('major', 'Hant', '  PMingLiU  ')).toEqual({
      op: 'setThemeSupplementalFont', scheme: 'major', script: 'Hant', typeface: 'PMingLiU'
    })
    expect(buildThemeSupplementalFontOp('minor', 'Arab', null)).toEqual({
      op: 'setThemeSupplementalFont', scheme: 'minor', script: 'Arab', typeface: null
    })
    expect(() => buildThemeSupplementalFontOp('major', 'nope', 'X')).toThrow(/Invalid theme supplemental font/)
    expect(() => buildThemeSupplementalFontOp('major', 'Jpan', '')).toThrow(/Invalid theme supplemental font/)
  })

  it('flows through plan, request and the unified domain request validators', () => {
    const ops: WordStyleAuthoringOp[] = [
      buildThemeSupplementalFontOp('major', 'Jpan', 'MS Mincho'),
      buildThemeSupplementalFontOp('minor', 'Hang', null)
    ]
    expect(isWordStyleAuthoringPlan({ version: 1, checksum: CHECKSUM, ops })).toBe(true)
    expect(isWordStyleAuthoringRequest({ version: 1, domain: 'styleAuthoring', ops })).toBe(true)
    expect(isOoxmlMutationDomainRequest({ version: 1, domain: 'styleAuthoring', ops })).toBe(true)
    // Unknown op names still refuse.
    expect(isWordStyleAuthoringPlan({ version: 1, checksum: CHECKSUM, ops: [{ op: 'setThemeScriptFont' }] })).toBe(false)
  })
})
