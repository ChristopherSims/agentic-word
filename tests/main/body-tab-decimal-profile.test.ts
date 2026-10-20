import { describe, expect, it } from 'vitest'
import {
  createWordBodyTabDecimalProfile, parseBodyTabDecimalRegistryOutput, readVerifiedBodyTabDecimalProfile
} from '../../src/main/ooxml/body-tab-decimal-profile'
import { isWordBodyTabDecimalProfile, wordBodyTabDecimalProfileId } from '../../src/shared/word-body-tab-decimal'

/** The exact shape `reg.exe query … /v sDecimal` prints for an accepted value. */
const regOutput = (value: string, type = 'REG_SZ') =>
  '\r\nHKEY_CURRENT_USER\\Control Panel\\International\r\n' +
  `    sDecimal    ${type}    ${value}\r\n\r\n`

describe('parseBodyTabDecimalRegistryOutput', () => {
  it('accepts exactly one dot or comma REG_SZ value', () => {
    expect(parseBodyTabDecimalRegistryOutput(regOutput('.'))).toBe('.')
    expect(parseBodyTabDecimalRegistryOutput(regOutput(','))).toBe(',')
    // A plain LF-separated stream (no CR) parses identically.
    expect(parseBodyTabDecimalRegistryOutput(regOutput('.').replace(/\r/g, ''))).toBe('.')
  })

  it('fails closed on multi-character, foreign, empty and missing values', () => {
    for (const stdout of [
      regOutput('..'), regOutput('.,'), regOutput('1'), regOutput(' '), regOutput(''), regOutput('\u066B'),
      regOutput('. '), regOutput(' .'), regOutput(',\t'), regOutput('.\n'), regOutput('.\r\n'),
      regOutput('.', 'REG_MULTI_SZ'), regOutput('.', 'REG_DWORD'),
      // No value line at all (an error/warning banner or an empty stream).
      '', '\r\n', 'ERROR: The system was unable to find the specified registry key or value.\r\n',
      // Another value on the same key must never be picked up.
      '    sThousand    REG_SZ    ,\r\n'
    ]) expect(parseBodyTabDecimalRegistryOutput(stdout)).toBeNull()
  })

  it('fails closed when the value line appears more than once', () => {
    expect(parseBodyTabDecimalRegistryOutput(`${regOutput('.')}    sDecimal    REG_SZ    ,\r\n`)).toBeNull()
    expect(parseBodyTabDecimalRegistryOutput(`${regOutput('.')}    sDecimal    REG_DWORD    1\r\n`)).toBeNull()
  })
})

describe('createWordBodyTabDecimalProfile', () => {
  it('builds a valid profile whose id matches the separator', () => {
    for (const separator of ['.', ','] as const) {
      const profile = createWordBodyTabDecimalProfile(separator)
      expect(isWordBodyTabDecimalProfile(profile)).toBe(true)
      expect(profile.separator).toBe(separator)
      expect(profile.profileId).toBe(wordBodyTabDecimalProfileId('win32', separator))
    }
  })
})

describe('readVerifiedBodyTabDecimalProfile', () => {
  it('returns a verified profile or null, never a fabricated one', () => {
    const profile = readVerifiedBodyTabDecimalProfile()
    if (process.platform !== 'win32') {
      // Only Windows regional settings are verified today: another host must
      // fail closed instead of guessing from Node's Intl.
      expect(profile).toBeNull()
      return
    }
    // On Windows the read either verifies the actual current-user override or
    // fails closed; it never returns an unverified separator.
    if (profile !== null) {
      expect(isWordBodyTabDecimalProfile(profile)).toBe(true)
      expect(['.', ',']).toContain(profile.separator)
      expect(profile.profileId).toBe(wordBodyTabDecimalProfileId('win32', profile.separator))
    }
  })
})
