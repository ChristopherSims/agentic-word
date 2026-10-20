import { describe, expect, it } from 'vitest'
import {
  isWordBodyTabDefaults, isWordBodyTabDefaultContext,
  WORD_BODY_TAB_DEFAULT_INTERVAL, WORD_BODY_TAB_MAX_INTERVAL, WORD_BODY_TAB_MIN_INTERVAL,
  type WordBodyTabDefaults, type WordBodyTabDefaultContext
} from '../../src/shared/word-body-tab-defaults'
import { isWordStyleDisplay } from '../../src/shared/ooxml-style-metadata'

const CHECKSUM = 'sha256:' + 'a'.repeat(64)
const defaults = (overrides: Partial<WordBodyTabDefaults> = {}): WordBodyTabDefaults =>
  ({ version: 1, intervalTwips: WORD_BODY_TAB_DEFAULT_INTERVAL, settingsChecksum: null, stylesChecksum: null, ...overrides })
const context = (overrides: Partial<WordBodyTabDefaultContext> = {}): WordBodyTabDefaultContext =>
  ({ ...defaults(), paragraphStyleId: null, ...overrides })

describe('isWordBodyTabDefaults', () => {
  it('accepts the spec default and bound checksums', () => {
    expect(isWordBodyTabDefaults(defaults())).toBe(true)
    expect(isWordBodyTabDefaults(defaults({ intervalTwips: WORD_BODY_TAB_MIN_INTERVAL,
      settingsChecksum: CHECKSUM, stylesChecksum: CHECKSUM }))).toBe(true)
    expect(isWordBodyTabDefaults(defaults({ intervalTwips: WORD_BODY_TAB_MAX_INTERVAL }))).toBe(true)
  })

  it('rejects out-of-range intervals, malformed checksums and unknown keys', () => {
    for (const value of [
      defaults({ intervalTwips: 0 }),
      defaults({ intervalTwips: -1 }),
      defaults({ intervalTwips: WORD_BODY_TAB_MAX_INTERVAL + 1 }),
      defaults({ intervalTwips: 7.5 }),
      defaults({ settingsChecksum: 'sha256:zz' }),
      defaults({ settingsChecksum: 'a'.repeat(64) }),
      defaults({ stylesChecksum: 'sha256:' + 'A'.repeat(64) }),
      { ...defaults(), version: 2 },
      { ...defaults(), paragraphStyleId: null },
      { ...defaults(), extra: true },
      null, [], 'x', 3
    ]) expect(isWordBodyTabDefaults(value)).toBe(false)
  })
})

describe('isWordBodyTabDefaultContext', () => {
  it('accepts a default selection and a bounded style id', () => {
    expect(isWordBodyTabDefaultContext(context())).toBe(true)
    expect(isWordBodyTabDefaultContext(context({ paragraphStyleId: 'Body' }))).toBe(true)
  })

  it('rejects malformed checksums, unsafe style ids and unknown keys', () => {
    for (const value of [
      context({ paragraphStyleId: '' }),
      context({ paragraphStyleId: 'x'.repeat(129) }),
      context({ paragraphStyleId: 'bad\u0000id' }),
      { ...context(), extra: true },
      { ...context(), intervalTwips: 0 },
      null, [], 'x'
    ]) expect(isWordBodyTabDefaultContext(value)).toBe(false)
  })

  it('survives a JSON recreation like the HTML data attribute roundtrip', () => {
    const value = context({ intervalTwips: 1440, settingsChecksum: CHECKSUM, stylesChecksum: CHECKSUM, paragraphStyleId: 'Body' })
    const recreated = JSON.parse(JSON.stringify(value))
    expect(isWordBodyTabDefaultContext(recreated)).toBe(true)
    expect(recreated).toEqual(value)
  })
})

describe('isWordStyleDisplay with bodyTabDefaults', () => {
  it('accepts a valid default context and rejects a malformed one', () => {
    expect(isWordStyleDisplay({ version: 1, color: '4472C4', bodyTabDefaults: context({ paragraphStyleId: 'Body' }) })).toBe(true)
    expect(isWordStyleDisplay({ version: 1, bodyTabDefaults: context() })).toBe(true)
    expect(isWordStyleDisplay({ version: 1, bodyTabDefaults: { version: 1 } })).toBe(false)
    expect(isWordStyleDisplay({ version: 1, bodyTabDefaults: { ...context(), intervalTwips: 0 } })).toBe(false)
    expect(isWordStyleDisplay({ version: 1, bodyTabDefaults: { ...context(), paragraphStyleId: '' } })).toBe(false)
  })
})
