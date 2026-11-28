import { describe, expect, it } from 'vitest'
import {
  effectiveWordBodyTabFormat, isWordBodyTabContext, isWordBodyTabStop, WORD_BODY_TAB_STOP_LIMIT,
  type WordBodyTabContext, type WordBodyTabStop
} from '../../src/shared/word-body-tab-context'
import { isWordStyleDisplay } from '../../src/shared/ooxml-style-metadata'
import type { WordParagraphFormat } from '../../src/shared/word-formatting'

const CHECKSUM = 'sha256:' + 'a'.repeat(64)
const context = (inheritedStops: WordBodyTabStop[], paragraphStyleId: string | null = null): WordBodyTabContext =>
  ({ version: 1, stylesChecksum: CHECKSUM, paragraphStyleId, inheritedStops })

describe('isWordBodyTabStop', () => {
  it('accepts bounded left/right/center/decimal stops with allowed leaders', () => {
    expect(isWordBodyTabStop({ position: 1440, alignment: 'left' })).toBe(true)
    expect(isWordBodyTabStop({ position: 31680, alignment: 'center', leader: 'middleDot' })).toBe(true)
    expect(isWordBodyTabStop({ position: 720, alignment: 'right', leader: 'none' })).toBe(true)
    // A decimal target is a semantic tab token: whether it is usable is decided
    // against the verified host decimal profile, never by this validator.
    expect(isWordBodyTabStop({ position: 1440, alignment: 'decimal' })).toBe(true)
    expect(isWordBodyTabStop({ position: 1440, alignment: 'decimal', leader: 'dot' })).toBe(true)
  })

  it('rejects unsupported kinds, positions and unknown keys', () => {
    for (const value of [
      { position: 0, alignment: 'left' },
      { position: -1, alignment: 'left' },
      { position: 31681, alignment: 'left' },
      { position: 1440.5, alignment: 'left' },
      { position: 1440, alignment: 'bar', leader: 'heavy' },
      { position: 1440, alignment: 'clear' },
      { position: 1440, alignment: 'left', leader: 'unproven' },
      { position: 1440, alignment: 'left', extra: true },
      null, 'x', 3
    ]) expect(isWordBodyTabStop(value)).toBe(false)
  })
})

describe('isWordBodyTabContext', () => {
  it('accepts an empty inherited stop set and a default selection', () => {
    expect(isWordBodyTabContext(context([]))).toBe(true)
    expect(isWordBodyTabContext(context([{ position: 1440, alignment: 'left' }], 'Body'))).toBe(true)
  })

  it('rejects malformed checksums, unsafe style ids and unknown keys', () => {
    for (const value of [
      { ...context([]), stylesChecksum: 'sha256:zz' },
      { ...context([]), stylesChecksum: 'a'.repeat(64) },
      { ...context([]), paragraphStyleId: '' },
      { ...context([]), paragraphStyleId: 'x'.repeat(129) },
      { ...context([]), paragraphStyleId: 'bad\u0000id' },
      { ...context([]), version: 2 },
      { ...context([]), extra: true },
      { ...context([]), inheritedStops: undefined },
      null, [], 'x'
    ]) expect(isWordBodyTabContext(value)).toBe(false)
  })

  it('requires unique, ascending and bounded inherited stops', () => {
    expect(isWordBodyTabContext(context([
      { position: 1440, alignment: 'left' }, { position: 2880, alignment: 'right' }]))).toBe(true)
    expect(isWordBodyTabContext(context([
      { position: 2880, alignment: 'left' }, { position: 1440, alignment: 'left' }]))).toBe(false)
    expect(isWordBodyTabContext(context([
      { position: 1440, alignment: 'left' }, { position: 1440, alignment: 'right' }]))).toBe(false)
    const many = Array.from({ length: WORD_BODY_TAB_STOP_LIMIT + 1 }, (_, index) => ({ position: index + 1, alignment: 'left' as const }))
    expect(isWordBodyTabContext(context(many))).toBe(false)
    expect(isWordBodyTabContext(context(many.slice(0, WORD_BODY_TAB_STOP_LIMIT)))).toBe(true)
  })

  it('survives a JSON recreation like the HTML data attribute roundtrip', () => {
    const value = context([{ position: 1440, alignment: 'left', leader: 'dot' }], 'Body')
    const recreated = JSON.parse(JSON.stringify(value))
    expect(isWordBodyTabContext(recreated)).toBe(true)
    expect(recreated).toEqual(value)
  })
})

describe('isWordStyleDisplay with bodyTabs', () => {
  it('accepts a valid context and rejects a malformed one', () => {
    expect(isWordStyleDisplay({ version: 1, color: '4472C4', bodyTabs: context([{ position: 720, alignment: 'left' }]) })).toBe(true)
    expect(isWordStyleDisplay({ version: 1, bodyTabs: context([]) })).toBe(true)
    expect(isWordStyleDisplay({ version: 1, bodyTabs: { version: 1 } })).toBe(false)
    expect(isWordStyleDisplay({ version: 1, bodyTabs: { ...context([]), stylesChecksum: 'nope' } })).toBe(false)
  })
})

describe('effectiveWordBodyTabFormat', () => {
  const direct: WordParagraphFormat = { version: 1, after: 240, left: 0,
    tabs: [{ position: 1440, alignment: 'left' }] }

  it('returns the legacy direct format unchanged when no context is supplied', () => {
    expect(effectiveWordBodyTabFormat(direct, null)).toEqual(direct)
    expect(effectiveWordBodyTabFormat(direct, undefined)).toBe(direct)
    expect(effectiveWordBodyTabFormat(null, null)).toBeNull()
    expect(effectiveWordBodyTabFormat(undefined, undefined)).toBeNull()
  })

  it('merges inherited stops with direct stops by position, direct winning', () => {
    const merged = effectiveWordBodyTabFormat(direct, context([
      { position: 720, alignment: 'right', leader: 'dot' },
      { position: 1440, alignment: 'right' },
      { position: 2880, alignment: 'center' }
    ]))
    expect(merged).toEqual({ version: 1, after: 240, left: 0, tabs: [
      { position: 720, alignment: 'right', leader: 'dot' },
      { position: 1440, alignment: 'left' },
      { position: 2880, alignment: 'center' }
    ] })
  })

  it('preserves direct non-tab fields and drops an empty tab set', () => {
    const noTabs: WordParagraphFormat = { version: 1, keepLines: true, line: 240, lineRule: 'auto' }
    expect(effectiveWordBodyTabFormat(noTabs, context([]))).toEqual({ version: 1, keepLines: true, line: 240, lineRule: 'auto' })
    expect(effectiveWordBodyTabFormat(null, context([{ position: 720, alignment: 'left' }])))
      .toEqual({ version: 1, tabs: [{ position: 720, alignment: 'left' }] })
    expect(effectiveWordBodyTabFormat(null, context([]))).toEqual({ version: 1 })
  })

  it('refuses unsupported direct kinds or invalid inherited context instead of dropping them', () => {
    const withUnknown: WordParagraphFormat = { version: 1, tabs: [
      { position: 1440, alignment: 'left' },
      { position: 2880, alignment: 'bar', leader: 'heavy' as never },
      { position: 3600, alignment: 'clear' }
    ] }
    // Context supplies the unsupported kinds defensively; the validator would
    // never let them through, but the pure merge must still ignore them.
    const hostile = { version: 1, stylesChecksum: CHECKSUM, paragraphStyleId: null,
      inheritedStops: [{ position: 720, alignment: 'bar', leader: 'heavy' }, { position: 9000, alignment: 'center' }] } as unknown as WordBodyTabContext
    expect(effectiveWordBodyTabFormat(withUnknown, hostile)).toBeNull()
    expect(effectiveWordBodyTabFormat(withUnknown, context([]))).toBeNull()
  })

  it('merges a decimal target from the context and the direct stops like any other kind', () => {
    // The pure merge is alignment-agnostic: whether a decimal target is usable
    // is the caller's (host-profile-bound) decision, never the merge's.
    expect(effectiveWordBodyTabFormat({ version: 1, tabs: [{ position: 1440, alignment: 'left' }] },
      context([{ position: 720, alignment: 'decimal' }]))).toEqual({ version: 1, tabs: [
      { position: 720, alignment: 'decimal' }, { position: 1440, alignment: 'left' }] })
    expect(effectiveWordBodyTabFormat({ version: 1, tabs: [{ position: 1440, alignment: 'decimal' }] }, null))
      .toEqual({ version: 1, tabs: [{ position: 1440, alignment: 'decimal' }] })
  })

  it('bounds the merged stop set to the shared limit', () => {
    const many = Array.from({ length: WORD_BODY_TAB_STOP_LIMIT }, (_, index) => ({ position: index + 1, alignment: 'left' as const }))
    const overflow: WordParagraphFormat = { version: 1, tabs: [
      { position: 1, alignment: 'right' },
      { position: 9999, alignment: 'right' }
    ] }
    const merged = effectiveWordBodyTabFormat(overflow, context(many))
    expect(merged).toBeNull()
  })

  it('removes matching inherited stops without materializing a target or leader', () => {
    const input: WordParagraphFormat = { version: 1, after: 240, tabs: [
      { position: 1440, alignment: 'clear' }, { position: 9999, alignment: 'clear', leader: 'none' }
    ] }
    const inherited = context([{ position: 1440, alignment: 'left', leader: 'underscore' },
      { position: 2880, alignment: 'right', leader: 'dot' }])
    const before = JSON.stringify({ input, inherited })
    expect(effectiveWordBodyTabFormat(input, inherited)).toEqual({ version: 1, after: 240,
      tabs: [{ position: 2880, alignment: 'right', leader: 'dot' }] })
    expect(JSON.stringify({ input, inherited })).toBe(before)
  })

  it('resolves unmatched direct-only clears as no-ops and refuses duplicate definitions', () => {
    expect(effectiveWordBodyTabFormat({ version: 1, tabs: [
      { position: 720, alignment: 'clear' }, { position: 1440, alignment: 'left' }
    ] }, null)).toEqual({ version: 1, tabs: [{ position: 1440, alignment: 'left' }] })
    expect(effectiveWordBodyTabFormat({ version: 1, tabs: [{ position: 720, alignment: 'clear' }] }, null))
      .toEqual({ version: 1 })
    expect(effectiveWordBodyTabFormat({ version: 1, tabs: [
      { position: 1440, alignment: 'clear' }, { position: 1440, alignment: 'left' }
    ] }, context([]))).toBeNull()
  })

  it('does not mutate its inputs', () => {
    const source: WordParagraphFormat = { version: 1, tabs: [{ position: 1440, alignment: 'left' }] }
    const stops = context([{ position: 720, alignment: 'right' }])
    const snapshot = JSON.stringify({ source, stops })
    effectiveWordBodyTabFormat(source, stops)
    expect(JSON.stringify({ source, stops })).toBe(snapshot)
  })
})
