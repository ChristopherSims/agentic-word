import { describe, expect, it } from 'vitest'
import { SafeRegex } from '../../src/shared/safe-regex'

describe('linear-time bounded regular expressions', () => {
  it('handles pathological backtracking patterns without native RegExp execution', () => {
    expect(new SafeRegex('(a+)+$').test('a'.repeat(100000) + '!')).toBe(false)
    expect(new SafeRegex('(a|aa)+$').test('a'.repeat(100000) + '!')).toBe(false)
  })
  it('preserves UTF-16 positions and JavaScript capture replacements', () => {
    const expression = new SafeRegex('(alpha)', 'gi')
    const match = expression.exec('✍ alpha alpha')
    expect(match?.index).toBe(2)
    expect(match?.[1]).toBe('alpha')
    expect('alpha alpha'.replace(expression, '$1-safe')).toBe('alpha-safe alpha-safe')
    expect('one one'.match(new SafeRegex('one', 'g'))).toEqual(['one', 'one'])
  })
  it('rejects unsupported constructs and oversized input', () => {
    expect(() => new SafeRegex('(a)\\1')).toThrow()
    expect(() => new SafeRegex('(?=x)')).toThrow()
    expect(() => new SafeRegex('x').test('x'.repeat(2 * 1024 * 1024 + 1))).toThrow('limit')
    expect(() => 'a'.repeat(10001).replace(new SafeRegex('a', 'g'), 'b')).toThrow('Too many')
    expect(() => 'a'.repeat(1000).replace(new SafeRegex('a', 'g'), 'b'.repeat(20000))).toThrow('output')
    const zero = new SafeRegex('^', 'g')
    expect('abc'.match(zero)).toEqual([''])
  })
})
