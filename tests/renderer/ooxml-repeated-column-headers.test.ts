// @vitest-environment jsdom
import { describe, expect, it } from 'vitest'
import { directTableRows, extractTextTokens, splitTableAtRow } from '../../src/renderer/utils/ooxml-layout-dom'

const table = '<table><thead><tr><th>HeaderToken</th></tr></thead><tbody><tr><td>BodyOne</td></tr><tr><td>BodyTwo</td></tr><tr><td>BodyThree</td></tr></tbody></table>'

describe('derived repeated table headers', () => {
  it('repeats the header in a continuation while partitioning authoritative tokens once', () => {
    const [head, tail] = splitTableAtRow(table, 2, { repeatHeader: true })
    expect(tail).toContain('data-ooxml-repeat-header="true"')
    expect([...extractTextTokens(head), ...extractTextTokens(tail)]).toEqual(extractTextTokens(table))
    expect(extractTextTokens(tail, { includeRepeatedHeaders: true })).toEqual(['HeaderToken', 'BodyTwo', 'BodyThree'])
    expect(table).not.toContain('data-ooxml-repeat-header')
  })

  it('keeps exactly one header in subsequent continuations', () => {
    const [, tail] = splitTableAtRow(table, 2, { repeatHeader: true })
    const [next, last] = splitTableAtRow(tail, 2, { repeatHeader: true })
    expect(extractTextTokens(next)).toEqual(['BodyTwo'])
    expect(extractTextTokens(last)).toEqual(['BodyThree'])
    expect(extractTextTokens(last, { includeRepeatedHeaders: true })).toEqual(['HeaderToken', 'BodyThree'])
  })

  it('does not duplicate an existing tail header or invent a header on a headerless outer table', () => {
    expect(splitTableAtRow(table, 0, { repeatHeader: true })[1]).not.toContain('data-ooxml-repeat-header')
    const nested = '<table><tbody><tr><td><table><thead><tr><th>NestedHeader</th></tr></thead><tbody><tr><td>NestedBody</td></tr></tbody></table></td></tr><tr><td>OuterTail</td></tr></tbody></table>'
    const source = new DOMParser().parseFromString(nested, 'text/html').querySelector('table')!
    expect(directTableRows(source)).toHaveLength(2)
    const [head, tail] = splitTableAtRow(nested, 1, { repeatHeader: true })
    expect(extractTextTokens(head)).toEqual(['NestedHeader', 'NestedBody'])
    expect(extractTextTokens(tail)).toEqual(['OuterTail'])
    expect(tail).not.toContain('data-ooxml-repeat-header')
  })

  it('refuses a split crossing a vertical merge but permits its completed boundary', () => {
    const merged = '<table><tbody><tr><td rowspan="2">Merged</td><td>One</td></tr><tr><td>Two</td></tr><tr><td>Three</td></tr></tbody></table>'
    expect(() => splitTableAtRow(merged, 1)).toThrow(/vertically merged/)
    const [head, tail] = splitTableAtRow(merged, 2)
    expect([...extractTextTokens(head), ...extractTextTokens(tail)]).toEqual(extractTextTokens(merged))
  })

  it('does not repeat a header into an empty continuation', () => {
    expect(splitTableAtRow(table, 4, { repeatHeader: true })[1]).not.toContain('HeaderToken')
  })

  it('refuses to manufacture repeated note references', () => {
    const notes = table.replace('HeaderToken', 'HeaderToken<sup data-ooxml-note-ref="note">1</sup>')
    expect(() => splitTableAtRow(notes, 2, { repeatHeader: true })).toThrow(/note references/)
  })
})
