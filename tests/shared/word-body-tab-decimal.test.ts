import { describe, expect, it } from 'vitest'
import {
  isWordBodyTabDecimalContext, isWordBodyTabDecimalProfile, wordBodyTabDecimalProfileId,
  type WordBodyTabDecimalContext, type WordBodyTabDecimalProfile
} from '../../src/shared/word-body-tab-decimal'
import { isWordStyleDisplay } from '../../src/shared/ooxml-style-metadata'

const CHECKSUM = 'sha256:' + 'a'.repeat(64)
const dotProfile: WordBodyTabDecimalProfile = { version: 1, authority: 'system-regional', platform: 'win32',
  separator: '.', profileId: 'system-regional:v1:win32:dot' }
const context = (overrides: Record<string, unknown> = {}): Record<string, unknown> =>
  ({ version: 1, profileId: 'system-regional:v1:win32:dot', stylesChecksum: CHECKSUM, paragraphStyleId: null, ...overrides })

describe('wordBodyTabDecimalProfileId', () => {
  it('is exactly system-regional:v1:win32:dot or :comma', () => {
    expect(wordBodyTabDecimalProfileId('win32', '.')).toBe('system-regional:v1:win32:dot')
    expect(wordBodyTabDecimalProfileId('win32', ',')).toBe('system-regional:v1:win32:comma')
  })
})

describe('isWordBodyTabDecimalProfile', () => {
  it('accepts the two verified win32 profiles', () => {
    expect(isWordBodyTabDecimalProfile(dotProfile)).toBe(true)
    expect(isWordBodyTabDecimalProfile({ ...dotProfile, separator: ',', profileId: 'system-regional:v1:win32:comma' })).toBe(true)
  })

  it('requires the profile id to describe exactly this platform and separator', () => {
    // A comma id on a dot separator (or the reverse) is a forged pairing.
    expect(isWordBodyTabDecimalProfile({ ...dotProfile, profileId: 'system-regional:v1:win32:comma' })).toBe(false)
    expect(isWordBodyTabDecimalProfile({ ...dotProfile, separator: ',', profileId: 'system-regional:v1:win32:dot' })).toBe(false)
  })

  it('rejects unknown keys, foreign authorities/platforms/separators and malformed ids', () => {
    for (const value of [
      { ...dotProfile, extra: true },
      { ...dotProfile, version: 2 },
      { ...dotProfile, authority: 'node-intl' },
      { ...dotProfile, platform: 'linux' },
      { ...dotProfile, separator: ';' },
      { ...dotProfile, separator: '..' },
      { ...dotProfile, profileId: 'system-regional:v1:win32' },
      { ...dotProfile, profileId: 'system-regional:v1:win32:dot:' },
      { ...dotProfile, profileId: 'system-regional:v2:win32:dot' },
      { ...dotProfile, profileId: 3 },
      { ...dotProfile, profileId: undefined },
      null, [], 'x', 1
    ]) expect(isWordBodyTabDecimalProfile(value)).toBe(false)
  })
})

describe('isWordBodyTabDecimalContext', () => {
  it('accepts a verified profile id with a bound or absent styles checksum', () => {
    expect(isWordBodyTabDecimalContext(context())).toBe(true)
    expect(isWordBodyTabDecimalContext(context({ stylesChecksum: null }))).toBe(true)
    expect(isWordBodyTabDecimalContext(context({ paragraphStyleId: 'Body' }))).toBe(true)
    expect(isWordBodyTabDecimalContext(context({ profileId: 'system-regional:v1:win32:comma' }))).toBe(true)
  })

  it('rejects unknown keys, malformed ids/checksums and unsafe style ids', () => {
    for (const value of [
      context({ extra: true }),
      context({ version: 2 }),
      context({ profileId: 'system-regional:v1:win32' }),
      context({ profileId: '' }),
      context({ profileId: 7 }),
      context({ stylesChecksum: 'a'.repeat(64) }),
      context({ stylesChecksum: 'sha256:zz' }),
      context({ paragraphStyleId: '' }),
      context({ paragraphStyleId: 'x'.repeat(129) }),
      context({ paragraphStyleId: 'bad\u0000id' }),
      context({ paragraphStyleId: undefined }),
      context({ profileId: undefined }),
      null, [], 'x'
    ]) expect(isWordBodyTabDecimalContext(value)).toBe(false)
  })

  it('survives a JSON recreation like the HTML data attribute roundtrip', () => {
    const value: WordBodyTabDecimalContext = { version: 1, profileId: 'system-regional:v1:win32:comma',
      stylesChecksum: CHECKSUM, paragraphStyleId: 'Body' }
    expect(isWordBodyTabDecimalContext(JSON.parse(JSON.stringify(value)))).toBe(true)
  })
})

describe('isWordStyleDisplay with bodyTabDecimal', () => {
  it('accepts a valid decimal context and rejects a malformed one', () => {
    expect(isWordStyleDisplay({ version: 1, color: '4472C4', bodyTabDecimal: context() })).toBe(true)
    expect(isWordStyleDisplay({ version: 1, bodyTabDecimal: context({ stylesChecksum: null }) })).toBe(true)
    expect(isWordStyleDisplay({ version: 1, bodyTabDecimal: { version: 1 } })).toBe(false)
    expect(isWordStyleDisplay({ version: 1, bodyTabDecimal: { ...context(), profileId: 'nope' } })).toBe(false)
    expect(isWordStyleDisplay({ version: 1, bodyTabDecimal: null })).toBe(false)
  })
})
