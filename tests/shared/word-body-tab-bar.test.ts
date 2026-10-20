import { describe, expect, it } from 'vitest'
import { effectiveWordBodyTabFormat, isWordBodyTabContext, isWordBodyTabStop } from '../../src/shared/word-body-tab-context'

describe('nonconsuming source-owned bar definitions', () => {
  it('accepts bounded leaderless bars but never patterned or heavy leaders', () => {
    expect(isWordBodyTabStop({ alignment: 'bar', position: 1440 })).toBe(true)
    expect(isWordBodyTabStop({ alignment: 'bar', position: 1440, leader: 'none' })).toBe(true)
    for (const leader of ['dot', 'hyphen', 'underscore', 'middleDot', 'heavy']) {
      expect(isWordBodyTabStop({ alignment: 'bar', position: 1440, leader })).toBe(false)
    }
    for (const position of [0, -1, 31681, 1.5]) expect(isWordBodyTabStop({ alignment: 'bar', position })).toBe(false)
  })
  it('keeps styles-only bars separate while direct clears remove their effective position', () => {
    const context = { version: 1 as const, stylesChecksum: `sha256:${'a'.repeat(64)}`,
      paragraphStyleId: null, inheritedStops: [{ position: 1440, alignment: 'bar' as const }] }
    expect(isWordBodyTabContext(context)).toBe(true)
    expect(effectiveWordBodyTabFormat({ version: 1, tabs: [{ position: 1440, alignment: 'clear' }] }, context))
      .toEqual({ version: 1 })
    expect(context.inheritedStops).toEqual([{ position: 1440, alignment: 'bar' }])
    expect(effectiveWordBodyTabFormat({ version: 1, tabs: [{ position: 1440, alignment: 'left' }] }, context)?.tabs)
      .toEqual([{ position: 1440, alignment: 'left' }])
  })
})
