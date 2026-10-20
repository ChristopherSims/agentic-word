import { describe, expect, it } from 'vitest'
import { hasNestedWordRunRevisions, wordNestedInsertionPlan } from '../../src/main/ooxml/revision-history'
import { parseXml } from '../../src/main/ooxml/xml'

const W = 'http://schemas.openxmlformats.org/wordprocessingml/2006/main'
const nested = (inner: string) => parseXml(`<w:document xmlns:w="${W}"><w:body>${inner}</w:body></w:document>`).children

describe('nested revision lazy dispatch', () => {
  it.each([
    '<w:p><w:ins><w:del/></w:ins></w:p>',
    '<w:p><w:del><w:ins/></w:del></w:p>',
    '<w:p><w:ins><w:ins/></w:ins></w:p>',
    '<w:p><w:del><w:del/></w:del></w:p>',
    '<w:tbl><w:tr><w:tc><w:p><w:del><w:r/><w:ins/></w:del></w:p></w:tc></w:tr></w:tbl>'
  ])('detects a candidate tree without granting it proof: %s', inner => {
    expect(hasNestedWordRunRevisions(nested(inner))).toBe(true)
    expect(wordNestedInsertionPlan(`<w:document xmlns:w="${W}"><w:body>${inner}</w:body></w:document>`).rootMarkerIds.size).toBe(0)
  })

  it('does not confuse independent siblings or ordinary text with nesting', () => {
    expect(hasNestedWordRunRevisions(nested('<w:p><w:ins/><w:del/><w:r><w:t>ins del</w:t></w:r></w:p>'))).toBe(false)
  })

  it('does not recognize foreign-namespace lookalikes', () => {
    expect(hasNestedWordRunRevisions(nested('<w:p><w:ins><x:del xmlns:x="urn:not-word"/></w:ins></w:p>'))).toBe(false)
  })

  it('recognizes alternate prefixes in the Strict Word namespace', () => {
    const source = '<q:document xmlns:q="http://purl.oclc.org/ooxml/wordprocessingml/main"><q:body>' +
      '<q:p><q:del><q:ins/></q:del></q:p></q:body></q:document>'
    expect(hasNestedWordRunRevisions(parseXml(source).children)).toBe(true)
  })
})
