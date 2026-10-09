import { describe, expect, it } from 'vitest'
import { getSchema } from '@tiptap/core'
import { Document } from '@tiptap/extension-document'
import { Paragraph } from '@tiptap/extension-paragraph'
import { Text } from '@tiptap/extension-text'
import { find, name, children, raw, parseXml, type XmlNode } from '../../src/main/ooxml/xml'
import { importRunLanguage, normalizedLanguage, languageChanges } from '../../src/main/ooxml/run-language'
import {
  WordRunLanguageMark, isWordLanguageTag, isWordRunLanguage, WORD_LANGUAGE_TAG_PATTERN
} from '../../src/shared/ooxml-run-language'
import type { RunMark } from '../../src/main/ooxml/run-format'
import { readZipParts, writeZipParts } from '../../src/main/ooxml-zip'

const word = 'http://schemas.openxmlformats.org/wordprocessingml/2006/main'
const strict = 'http://purl.oclc.org/ooxml/wordprocessingml/main'

function runFor(properties: string, namespace = word): { xml: string; run: XmlNode } {
  // xmlns:w is also bound so adapter-generated w: elements re-import correctly.
  const xml = `<q:document xmlns:q="${namespace}" xmlns:w="${namespace}" xmlns:x="urn:extension"><q:body><q:p><q:r><q:rPr>${properties}</q:rPr><q:t>AB</q:t></q:r></q:p></q:body></q:document>`
  return { xml, run: find(parseXml(xml) as unknown as XmlNode, 'w:r')[0] }
}
const mark = (attrs: Record<string, unknown>): RunMark[] => [{ type: 'wordLanguage', attrs }]

/** Mirror the run renderer's retained-property filter for adapter verification. */
function applyLanguage(xml: string, run: XmlNode, marks: RunMark[]): string {
  const properties = children(run).find(child => name(child) === 'w:rPr')!
  const { tags, added } = languageChanges(marks, run)
  const retained = children(properties).filter(child => !tags.includes(name(child)))
    .map(child => raw(xml, child)).join('')
  const opening = raw(xml, properties).match(/^<[^>]+>/)![0].replace(/\/>$/, '>')
  const close = 'name' in properties ? properties.name : 'w:rPr'
  return xml.slice(0, properties.startIndex!) + `${opening}${retained}${added}</${close}>` +
    xml.slice(properties.endIndex! + 1)
}
const language = (run: XmlNode) => normalizedLanguage(importRunLanguage(run))

describe('shared Word run language metadata', () => {
  it('validates bounded BCP-47-shaped tags', () => {
    for (const tag of ['en', 'en-US', 'ja-JP', 'ar-SA', 'zh-Hant-TW', 'fil-PH']) {
      expect(isWordLanguageTag(tag)).toBe(true)
    }
    for (const tag of ['', 'e', 'english', 'en_us', 'en US', 'x'.repeat(36), 'en-<script>', 42, null, {}, 'EN--US'.replace('--', '-]').slice(0, -1) + ']']) {
      expect(isWordLanguageTag(tag)).toBe(false)
    }
    expect(WORD_LANGUAGE_TAG_PATTERN.test('a-BB-cc-dddddddd'.replace('a', 'ab'))).toBe(true)
  })
  it('validates the versioned language record shape', () => {
    expect(isWordRunLanguage({ version: 1 })).toBe(true)
    expect(isWordRunLanguage({ version: 1, latin: 'en-US', eastAsia: 'ja-JP', bidi: 'ar-SA' })).toBe(true)
    for (const value of [null, [], 'en-US', { version: 2 }, { version: 1, latin: '!!' },
      { version: 1, extra: 'en' }, { version: 1, latin: 'en-US', bidi: 7 }]) {
      expect(isWordRunLanguage(value)).toBe(false)
    }
  })
  it('round-trips the TipTap mark through canonical JSON and HTML specs', () => {
    const schema = getSchema([Document, Paragraph, Text, WordRunLanguageMark])
    const json = { type: 'doc', content: [{ type: 'paragraph', content: [
      { type: 'text', text: 'A', marks: [{ type: 'wordLanguage', attrs: { latin: 'en-US', eastAsia: null, bidi: 'ar-SA' } }] }] }] }
    expect(schema.nodeFromJSON(json).toJSON()).toEqual(json)
    const spec = (WordRunLanguageMark.config.renderHTML as unknown as (props: {
      HTMLAttributes: Record<string, unknown>
    }) => unknown)({ HTMLAttributes: { latin: 'en-US', eastAsia: null, bidi: 'ar-SA' } })
    expect(spec).toEqual(['span', {
      'data-word-language': '1', 'data-word-language-latin': 'en-US', 'data-word-language-bidi': 'ar-SA'
    }, 0])
    // Malformed values fail closed at adapter validation, never reaching XML.
    expect(() => normalizedLanguage(mark({ latin: 'bad tag!' }))).toThrow(/Unsupported Word language tag/)
  })
})

describe('Word run language import', () => {
  it.each([word, strict])('imports latin, eastAsia and bidi slots across namespaces (%s)', namespace => {
    const { run } = runFor('<q:lang q:val="en-US" q:eastAsia="ja-JP" q:bidi="ar-SA"/>', namespace)
    expect(importRunLanguage(run)).toEqual([{ type: 'wordLanguage', attrs: { latin: 'en-US', eastAsia: 'ja-JP', bidi: 'ar-SA' } }])
  })
  it('imports partial slots and leaves malformed values unmodeled', () => {
    expect(language(runFor('<q:lang q:eastAsia="ja-JP"/>').run)).toEqual({ latin: null, eastAsia: 'ja-JP', bidi: null })
    expect(importRunLanguage(runFor('<q:lang q:val="not a tag"/>').run)).toEqual([])
    expect(importRunLanguage(runFor('').run)).toEqual([])
  })
})

describe('source-preserving Word language edits', () => {
  it('emits no tags and no output when the mark is unchanged', () => {
    for (const properties of ['', '<q:lang q:val="en-US"/>', '<q:lang q:val="en-US" q:bidi="ar-SA"/>']) {
      const { run } = runFor(properties)
      expect(languageChanges(importRunLanguage(run), run)).toEqual({ tags: [], added: '' })
    }
  })
  it('writes new language metadata with bounded tags', () => {
    expect(languageChanges(mark({ latin: 'fr-FR', bidi: 'he-IL' }), runFor('').run)).toEqual({
      tags: ['w:lang'], added: '<w:lang w:val="fr-FR" w:bidi="he-IL"/>' })
  })
  it('edits one script while retaining the others, unknown props and extension attributes', () => {
    const { xml, run } = runFor('<q:sz q:val="24"/><q:lang q:val="en-US" q:eastAsia="ja-JP" x:retain="lang" x:other="1"/>')
    const output = applyLanguage(xml, run, mark({ latin: 'de-DE', eastAsia: 'ja-JP' }))
    expect(output).toContain('<w:lang x:retain="lang" x:other="1" w:val="de-DE" w:eastAsia="ja-JP"/>')
    expect(output).toContain('<q:sz q:val="24"/>')
    expect(language(find(parseXml(output) as unknown as XmlNode, 'w:r')[0]))
      .toEqual({ latin: 'de-DE', eastAsia: 'ja-JP', bidi: null })
  })
  it('clears a single script slot without dropping the others', () => {
    const { run } = runFor('<q:lang q:val="en-US" q:eastAsia="ja-JP" q:bidi="ar-SA"/>')
    const result = languageChanges(mark({ eastAsia: 'ja-JP', bidi: 'ar-SA' }), run)
    expect(result).toEqual({ tags: ['w:lang'], added: '<w:lang w:eastAsia="ja-JP" w:bidi="ar-SA"/>' })
  })
  it('removes the element when every script clears, unless extension attributes would be lost', () => {
    const { xml, run } = runFor('<q:lang q:val="en-US"/>')
    expect(languageChanges([], run)).toEqual({ tags: ['w:lang'], added: '' })
    expect(applyLanguage(xml, run, [])).not.toContain('lang')
    const extended = runFor('<q:lang q:val="en-US" x:retain="1"/>')
    expect(() => languageChanges([], extended.run)).toThrow(/Removing extended/)
  })
  it('refuses malformed captured values, duplicates, nonempty or conflicting elements', () => {
    const cases: Array<[string, RegExp]> = [
      ['<q:lang q:val="not a tag"/>', /Unsupported Word language tag/],
      ['<q:lang q:val="en-US"/><q:lang q:val="fr-FR"/>', /Duplicate/],
      ['<q:lang q:val="en-US"><x:opaque/></q:lang>', /nonempty/],
      ['<q:lang xmlns:w="urn:other" q:val="en-US" w:retain="yes"/>', /Conflicting/]
    ]
    for (const [properties, error] of cases) {
      const { run } = runFor(properties)
      expect(() => languageChanges(mark({ latin: 'fr-FR' }), run)).toThrow(error)
      expect(languageChanges(importRunLanguage(run), run)).toEqual({ tags: [], added: '' })
    }
  })
  it('rejects malformed or unbounded model language tags', () => {
    for (const attrs of [{ latin: 'not a tag' }, { latin: 'x'.repeat(36) }, { eastAsia: 12 }, { bidi: 'en US' }, { latin: { tag: 'en' } }]) {
      expect(() => normalizedLanguage(mark(attrs))).toThrow(/Unsupported Word language tag/)
    }
  })
  it('round-trips language edits through real XML and ZIP bytes', () => {
    const fixture = writeZipParts([
      { name: 'word/document.xml', data: Buffer.from(
        `<w:document xmlns:w="${word}" xmlns:x="urn:extension"><w:body><w:p><w:r><w:rPr><w:lang w:val="en-US" x:retain="keep"/></w:rPr><w:t>AB</w:t></w:r></w:p><w:sectPr/></w:body></w:document>`) },
      { name: 'word/untouched.bin', data: Buffer.from('Unrelated bytes') }
    ])
    const xml = readZipParts(fixture).find(part => part.name === 'word/document.xml')!.data.toString()
    const run = find(parseXml(xml) as unknown as XmlNode, 'w:r')[0]
    const edited = applyLanguage(xml, run, mark({ latin: 'en-GB', eastAsia: 'ja-JP' }))
    const output = writeZipParts([
      { name: 'word/document.xml', data: Buffer.from(edited) },
      ...readZipParts(fixture).filter(part => part.name !== 'word/document.xml')
    ])
    expect(readZipParts(output).find(part => part.name === 'word/untouched.bin')!.data.toString()).toBe('Unrelated bytes')
    const reopened = readZipParts(output).find(part => part.name === 'word/document.xml')!.data.toString()
    expect(reopened).toContain('x:retain="keep"')
    expect(language(find(parseXml(reopened) as unknown as XmlNode, 'w:r')[0]))
      .toEqual({ latin: 'en-GB', eastAsia: 'ja-JP', bidi: null })
  })
})
