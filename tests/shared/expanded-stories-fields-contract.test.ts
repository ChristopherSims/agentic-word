import { describe, expect, it } from 'vitest'
import {
  WORD_STORY_FIELD_KINDS, WORD_STORY_FIELD_NUMBER_FORMATS, WORD_STORY_FIELD_SEPARATOR_LIMIT,
  isWordStoryFieldCache, isWordStoryFieldCacheBinding, isWordStoryFieldCaseFormat, isWordStoryFieldKind,
  isWordStoryFieldNode, isWordStoryFieldNumberFormat, isWordStoryFieldOperation, isWordStoryFieldParams,
  isWordStoryFieldScope, isWordStoryFieldSeparator, isWordStoryTocLevels, isWordStoryTocStyleMappings,
  storyFieldBlockIds,
  wordStoryFieldCachePolicy, wordStoryFieldInstruction,
  wordStoryFieldNodeForm, wordStoryFieldNodeInstruction, wordStoryFieldNodeParams,
  type WordStoryFieldNode
} from '../../src/shared/word-story-fields'
import {
  isBlankWordStoryModel, isWordStories, isWordStoryModel, storyModelBlockIds, storyModelFieldNodes,
  type WordStory
} from '../../src/shared/word-stories'
import {
  isWordChapterSeparator, isWordSectionPageNumberingChapter
} from '../../src/shared/ooxml-sections'

describe('story field instruction derivation', () => {
  it('represents TOC whitespace switches exactly and refuses unrepresentable or misplaced values', () => {
    expect(wordStoryFieldInstruction({ kind: 'toc', preserveTabs: true, preserveLineBreaks: true }))
      .toBe(' TOC \\w \\x \\z \\u ')
    for (const params of [
      { kind: 'toc', preserveTabs: false }, { kind: 'toc', preserveLineBreaks: 'yes' },
      { kind: 'page', preserveTabs: true }, { kind: 'ref', bookmark: 'Target', preserveLineBreaks: true }
    ]) {
      expect(isWordStoryFieldParams(params)).toBe(false)
    }
  })
  it('derives only canonical, non-executable instructions from typed parameters', () => {
    expect(WORD_STORY_FIELD_KINDS).toEqual(['page', 'numPages', 'ref', 'toc'])
    expect(wordStoryFieldInstruction({ kind: 'page' })).toBe(' PAGE ')
    expect(wordStoryFieldInstruction({ kind: 'numPages' })).toBe(' NUMPAGES ')
    expect(wordStoryFieldInstruction({ kind: 'ref', bookmark: 'Target' })).toBe(' REF Target ')
    expect(wordStoryFieldInstruction({ kind: 'ref', bookmark: 'Target', hyperlink: true })).toBe(' REF Target \\h ')
    expect(wordStoryFieldInstruction({ kind: 'toc' })).toBe(' TOC \\z \\u ')
    expect(wordStoryFieldInstruction({ kind: 'toc', levels: { from: 1, to: 3 }, hyperlink: true }))
      .toBe(' TOC \\o "1-3" \\h \\z \\u ')
    expect(isWordStoryFieldParams({ kind: 'toc', levels: { from: 1, to: 3 } })).toBe(true)
  })

  it('derives bounded TOC page-number omission and entry/page separators', () => {
    expect(wordStoryFieldInstruction({ kind: 'toc', pageNumbers: false })).toBe(' TOC \\n \\z \\u ')
    expect(wordStoryFieldInstruction({ kind: 'toc', pageNumbers: true })).toBe(' TOC \\z \\u ')
    expect(wordStoryFieldInstruction({ kind: 'toc', separator: ' - ' })).toBe(' TOC \\p " - " \\z \\u ')
    expect(wordStoryFieldInstruction({ kind: 'toc', separator: '…' })).toBe(' TOC \\p "…" \\z \\u ')
    expect(wordStoryFieldInstruction({ kind: 'toc', levels: { from: 2, to: 4 }, hyperlink: true, pageNumbers: false }))
      .toBe(' TOC \\o "2-4" \\h \\n \\z \\u ')
    expect(wordStoryFieldInstruction({ kind: 'toc', levels: { from: 1, to: 1 }, separator: ':' }))
      .toBe(' TOC \\o "1-1" \\p ":" \\z \\u ')
  })

  it('derives bounded display number formats for PAGE and NUMPAGES', () => {
    expect(WORD_STORY_FIELD_NUMBER_FORMATS).toEqual(['Arabic', 'ALPHABETIC', 'alphabetic', 'ROMAN', 'roman', 'Hex'])
    for (const numberFormat of WORD_STORY_FIELD_NUMBER_FORMATS) {
      expect(wordStoryFieldInstruction({ kind: 'page', numberFormat })).toBe(` PAGE \\* ${numberFormat} `)
      expect(wordStoryFieldInstruction({ kind: 'numPages', numberFormat })).toBe(` NUMPAGES \\* ${numberFormat} `)
    }
    // Parameter sets that predate the switches stay byte-identical.
    expect(wordStoryFieldInstruction({ kind: 'page' })).toBe(' PAGE ')
    expect(wordStoryFieldInstruction({ kind: 'numPages' })).toBe(' NUMPAGES ')
    expect(wordStoryFieldInstruction({ kind: 'page', hyperlink: false })).toBe(' PAGE ')
  })

  it('refuses any parameter the derived instruction cannot represent', () => {
    for (const params of [
      { kind: 'page', pageNumbers: false }, { kind: 'page', separator: ' - ' },
      { kind: 'page', levels: { from: 1, to: 2 } }, { kind: 'page', numberFormat: 'Ordinal' },
      { kind: 'page', numberFormat: 'arabic' }, { kind: 'page', numberFormat: 1 },
      { kind: 'numPages', hyperlink: true }, { kind: 'numPages', separator: ':' },
      { kind: 'ref', numberFormat: 'ROMAN' }, { kind: 'ref', pageNumbers: false },
      { kind: 'ref', separator: '-' }, { kind: 'ref', hyperlink: true, separator: '-' },
      { kind: 'toc', numberFormat: 'roman' }, { kind: 'toc', pageNumbers: 'no' },
      { kind: 'toc', pageNumbers: false, separator: ' - ' },
      { kind: 'toc', separator: '' }, { kind: 'toc', separator: 'x'.repeat(WORD_STORY_FIELD_SEPARATOR_LIMIT + 1) },
      { kind: 'toc', separator: 'a"b' }, { kind: 'toc', separator: 'a\\b' }, { kind: 'toc', separator: 'a\u0000b' }
    ]) {
      expect(isWordStoryFieldParams(params), JSON.stringify(params)).toBe(false)
      expect(() => wordStoryFieldInstruction(params as never)).toThrow(/Invalid/)
    }
    // The separator is bounded so it can never break out of `\p "…"`.
    expect(WORD_STORY_FIELD_SEPARATOR_LIMIT).toBe(8)
    expect(isWordStoryFieldSeparator(' - ')).toBe(true)
    expect(isWordStoryFieldSeparator('x'.repeat(WORD_STORY_FIELD_SEPARATOR_LIMIT))).toBe(true)
    expect(isWordStoryFieldSeparator('x'.repeat(WORD_STORY_FIELD_SEPARATOR_LIMIT + 1))).toBe(false)
    expect(isWordStoryFieldNumberFormat('Arabic')).toBe(true)
    expect(isWordStoryFieldNumberFormat('Arabic ')).toBe(false)
  })

  it('normalizes absent and null switch attributes identically for nodes', () => {
    const omission = { type: 'wordField' as const,
      attrs: { kind: 'toc' as const, levels: { from: 1, to: 2 }, pageNumbers: false, cached: 'Intro\t1' } }
    expect(isWordStoryFieldNode(omission)).toBe(true)
    expect(wordStoryFieldNodeParams(omission.attrs)).toEqual({ kind: 'toc', levels: { from: 1, to: 2 }, pageNumbers: false })
    expect(wordStoryFieldNodeInstruction(omission)).toBe(' TOC \\o "1-2" \\n \\z \\u ')

    const separated = { type: 'wordField' as const,
      attrs: { kind: 'toc' as const, levels: { from: 1, to: 2 }, separator: ' - ', cached: 'Intro\t1' } }
    expect(wordStoryFieldNodeInstruction(separated)).toBe(' TOC \\o "1-2" \\p " - " \\z \\u ')

    const formatted = { type: 'wordField' as const,
      attrs: { kind: 'numPages' as const, numberFormat: 'roman' as const, cached: 'iv' } }
    expect(wordStoryFieldNodeInstruction(formatted)).toBe(' NUMPAGES \\* roman ')

    // Editor schemas materialize an absent optional attribute as `null`.
    const nulled = { kind: 'page' as const, pageNumbers: null, separator: null, numberFormat: null, cached: '1' }
    expect(wordStoryFieldNodeParams(nulled)).toEqual({ kind: 'page' })
    expect(isWordStoryFieldNode({ type: 'wordField', attrs: nulled })).toBe(true)
    // Legacy nodes (no switch attributes at all) stay valid and unchanged.
    expect(wordStoryFieldNodeParams({ kind: 'page', cached: '1' })).toEqual({ kind: 'page' })
    expect(wordStoryFieldNodeParams({ kind: 'ref', bookmark: 'Target', hyperlink: true, cached: 'Target' }))
      .toEqual({ kind: 'ref', bookmark: 'Target', hyperlink: true })

    for (const invalid of [
      { kind: 'page' as const, numberFormat: 'Ordinal', cached: '1' },
      { kind: 'page' as const, separator: ':', cached: '1' },
      { kind: 'toc' as const, pageNumbers: false, separator: ' - ', cached: 'x' },
      { kind: 'toc' as const, numberFormat: 'ROMAN' as const, cached: 'x' },
      { kind: 'ref' as const, bookmark: 'Target', pageNumbers: false, cached: 'x' }
    ]) {
      expect(isWordStoryFieldNode({ type: 'wordField', attrs: invalid }), JSON.stringify(invalid)).toBe(false)
    }
  })

  it('refuses unknown kinds, malformed parameters and verbatim instructions', () => {
    for (const params of [
      { kind: 'unknown' }, { kind: 'citation' }, { kind: 'page', bookmark: 'Target' },
      { kind: 'ref' }, { kind: 'ref', bookmark: '1bad' }, { kind: 'ref', bookmark: 'x'.repeat(41) },
      { kind: 'ref', bookmark: 'Target', levels: { from: 1, to: 2 } },
      { kind: 'toc', bookmark: 'Target' }, { kind: 'toc', levels: { from: 3, to: 1 } },
      { kind: 'toc', levels: { from: 0, to: 3 } }, { kind: 'toc', levels: { from: 1, to: 10 } },
      { kind: 'page', hyperlink: 'yes' },
      { kind: 'page', instruction: ' DDE excel sheet ' },
      { kind: 'page', instruction: ' PAGE ' }
    ]) {
      expect(isWordStoryFieldParams(params)).toBe(false)
      expect(() => wordStoryFieldInstruction(params as never)).toThrow(/Invalid/)
    }
    expect(isWordStoryTocLevels({ from: 2, to: 2 })).toBe(true)
    expect(isWordStoryTocLevels({ from: 2, to: 2, extra: 1 })).toBe(false)
    expect(isWordStoryFieldKind('page')).toBe(true)
    expect(isWordStoryFieldKind('DDE')).toBe(false)
  })

  it('validates field nodes with a bounded cached projection and representation', () => {
    const node: WordStoryFieldNode = { type: 'wordField', attrs: { kind: 'page', cached: '1' } }
    expect(isWordStoryFieldNode(node)).toBe(true)
    expect(wordStoryFieldNodeInstruction(node)).toBe(' PAGE ')
    expect(wordStoryFieldNodeParams(node.attrs)).toEqual({ kind: 'page' })
    expect(wordStoryFieldNodeForm(node.attrs)).toBe('complex')
    expect(wordStoryFieldNodeForm({ kind: 'page', cached: '1', form: 'simple' })).toBe('simple')
    // The cached projection is display text only: bounded and control-free.
    expect(isWordStoryFieldCache('Page 1\u0009ok')).toBe(true)
    expect(isWordStoryFieldCache('bad\u0000value')).toBe(false)
    expect(isWordStoryFieldCache('x'.repeat(20001))).toBe(false)
    for (const invalid of [
      { type: 'wordField', attrs: { kind: 'page', cached: '1', marks: [] } },
      { type: 'wordField', attrs: { kind: 'page', cached: '1', content: [] } },
      { type: 'wordField', attrs: { kind: 'page', cached: '1', form: 'rich' } },
      { type: 'wordField', attrs: { kind: 'page', cached: '1', instruction: ' PAGE ' } },
      { type: 'wordField', attrs: { kind: 'page', cached: 1 } },
      { type: 'wordField', attrs: { kind: 'page' } },
      { type: 'wordField' }
    ]) {
      expect(isWordStoryFieldNode(invalid)).toBe(false)
    }
  })
})

describe('story model validation with authored fields', () => {
  const story = (content: unknown): WordStory => ({ kind: 'header', variant: 'default',
    model: { type: 'doc', content: content as never } })

  it('accepts field nodes and rejects unknown inline content, marks and metadata', () => {
    const valid = { type: 'paragraph', attrs: { blockId: 'h-1', textAlign: 'center' }, content: [
      { type: 'text', text: 'Page ' }, { type: 'wordField', attrs: { kind: 'page', cached: '1' } },
      { type: 'hardBreak' }, { type: 'text', text: 'x', marks: [{ type: 'bold' }, { type: 'textStyle', attrs: { color: '#fff' } }] }
    ] }
    expect(isWordStoryModel({ type: 'doc', content: [valid] })).toBe(true)
    expect(isWordStories({ version: 1, stories: [story([valid])] })).toBe(true)
    expect(isWordStoryModel({ type: 'doc', content: [{ type: 'paragraph', content: [{ type: 'table' }] }] })).toBe(false)
    expect(isWordStoryModel({ type: 'doc', content: [{ type: 'paragraph', content: [{ type: 'text', text: 'x', marks: [{ type: 'link' }] }] }] })).toBe(false)
    expect(isWordStoryModel({ type: 'doc', content: [{ type: 'paragraph', content: [{ type: 'wordField', attrs: { kind: 'page', cached: '1', instruction: ' DDE x ' } }] }] })).toBe(false)
    expect(isWordStoryModel({ type: 'doc', attrs: { wordStories: { version: 1, stories: [] } }, content: [] })).toBe(false)
    // A field-only paragraph is content, never a blank suppression.
    expect(isBlankWordStoryModel({ type: 'doc', content: [{ type: 'paragraph',
      content: [{ type: 'wordField', attrs: { kind: 'numPages', cached: '1' } }] }] })).toBe(false)
  })

  it('enumerates authored fields and stable block identities in document order', () => {
    const model = { type: 'doc', content: [
      { type: 'paragraph', attrs: { blockId: 'h-1' }, content: [
        { type: 'text', text: 'Page ' }, { type: 'wordField', attrs: { kind: 'page', cached: '1' } }
      ] },
      { type: 'paragraph', content: [{ type: 'wordField', attrs: { kind: 'ref', bookmark: 'T', cached: 'T' } }] }
    ] }
    expect(storyModelBlockIds(model)).toEqual(['h-1', 'story-block-2'])
    expect(storyModelFieldNodes(model)).toEqual([
      { blockId: 'h-1', index: 1, attrs: { kind: 'page', cached: '1' } },
      { blockId: 'story-block-2', index: 0, attrs: { kind: 'ref', bookmark: 'T', cached: 'T' } }
    ])
    expect(storyFieldBlockIds(2)).toEqual(['story-block-1', 'story-block-2'])
  })
})

describe('bounded dynamic cache policy and operation contract', () => {
  it('states the derivation and refreshability per field kind', () => {
    expect(wordStoryFieldCachePolicy({ kind: 'page', readOnly: false }))
      .toEqual({ refreshable: true, derivation: 'layout', requiresPlainCacheRegion: true, reason: 'supported' })
    expect(wordStoryFieldCachePolicy({ kind: 'numPages', readOnly: false }).derivation).toBe('layout')
    expect(wordStoryFieldCachePolicy({ kind: 'ref', readOnly: false }).derivation).toBe('reference')
    expect(wordStoryFieldCachePolicy({ kind: 'toc', readOnly: false }).derivation).toBe('recalculation')
    expect(wordStoryFieldCachePolicy({ kind: 'citation', readOnly: false }))
      .toMatchObject({ refreshable: false, derivation: null, reason: 'unmodeled-kind' })
    expect(wordStoryFieldCachePolicy({ kind: 'unknown', readOnly: true }).reason).toBe('locked')
    expect(wordStoryFieldCachePolicy({ kind: 'unknown', readOnly: false }).reason).toBe('unknown-instruction')
  })

  it('requires a bounded revision/derivation binding for cache refreshes', () => {
    expect(isWordStoryFieldCacheBinding({ revision: 'layout-2026-10-09T10:00', derivation: 'layout' })).toBe(true)
    for (const invalid of [
      {}, { revision: 'r', derivation: 'guess' }, { revision: '', derivation: 'layout' },
      { revision: 'a b', derivation: 'layout' }, { revision: 'x'.repeat(129), derivation: 'layout' },
      { revision: 'r', derivation: 'layout', extra: 1 }
    ]) expect(isWordStoryFieldCacheBinding(invalid)).toBe(false)
  })

  it('validates typed story field operations for the catalog adapter', () => {
    const scope = { scope: 'story', kind: 'header', variant: 'default', partName: 'word/header1.xml' }
    expect(isWordStoryFieldScope(scope)).toBe(true)
    expect(isWordStoryFieldScope({ ...scope, partName: 'word/../secret.xml' })).toBe(false)
    expect(isWordStoryFieldScope({ ...scope, kind: 'body' })).toBe(false)
    expect(isWordStoryFieldOperation({ op: 'story-field-author', scope, blockId: 'h-1',
      params: { kind: 'ref', bookmark: 'Target' }, cached: 'Target', form: 'complex' })).toBe(true)
    expect(isWordStoryFieldOperation({ op: 'story-field-cache', scope, id: 'field-2',
      cached: '7', binding: { revision: 'rev-1', derivation: 'layout' } })).toBe(true)
    expect(isWordStoryFieldOperation({ op: 'story-field-author', scope, blockId: 'h-1',
      params: { kind: 'page', instruction: ' DDE x ' }, cached: '1', form: 'complex' })).toBe(false)
    expect(isWordStoryFieldOperation({ op: 'story-field-cache', scope, id: 'field-2', cached: '7' })).toBe(false)
    expect(isWordStoryFieldOperation({ op: 'field-cache', scope, id: 'field-2', cached: '7' })).toBe(false)
    expect(isWordStoryFieldOperation({ op: 'story-field-author', scope, blockId: 'h-1',
      params: { kind: 'page' }, cached: '1', form: 'rich' })).toBe(false)
  })
})

describe('structured TOC switches and REF display formats', () => {
  it('derives ranged page omission, style mappings and bookmark scope for TOC', () => {
    expect(wordStoryFieldInstruction({ kind: 'toc', omitLevels: { from: 2, to: 4 } }))
      .toBe(' TOC \\n 2-4 \\z \\u ')
    expect(wordStoryFieldInstruction({ kind: 'toc', levels: { from: 1, to: 3 }, omitLevels: { from: 2, to: 3 } }))
      .toBe(' TOC \\o "1-3" \\n 2-3 \\z \\u ')
    expect(wordStoryFieldInstruction({ kind: 'toc', styleMappings: [{ style: 'Custom Head', level: 1 }] }))
      .toBe(' TOC \\t "Custom Head,1" \\z \\u ')
    expect(wordStoryFieldInstruction({ kind: 'toc',
      styleMappings: [{ style: 'A', level: 1 }, { style: 'B', level: 2 }], scopeBookmark: 'PartTwo' }))
      .toBe(' TOC \\t "A,1,B,2" \\b PartTwo \\z \\u ')
    expect(wordStoryFieldInstruction({ kind: 'toc', levels: { from: 1, to: 2 }, hyperlink: true,
      separator: ' - ', styleMappings: [{ style: 'X', level: 9 }], scopeBookmark: 'S' }))
      .toBe(' TOC \\o "1-2" \\h \\p " - " \\t "X,9" \\b S \\z \\u ')
    // Parameter sets that predate the switches stay byte-identical.
    expect(wordStoryFieldInstruction({ kind: 'toc', levels: { from: 1, to: 3 }, hyperlink: true }))
      .toBe(' TOC \\o "1-3" \\h \\z \\u ')
  })

  it('derives REF display switches after the hyperlink flag', () => {
    expect(wordStoryFieldInstruction({ kind: 'ref', bookmark: 'Target', caseFormat: 'Upper' }))
      .toBe(' REF Target \\* Upper ')
    expect(wordStoryFieldInstruction({ kind: 'ref', bookmark: 'Target', hyperlink: true, caseFormat: 'Caps' }))
      .toBe(' REF Target \\h \\* Caps ')
    expect(wordStoryFieldInstruction({ kind: 'ref', bookmark: 'Target', numberFormat: 'roman' }))
      .toBe(' REF Target \\* roman ')
    expect(wordStoryFieldInstruction({ kind: 'ref', bookmark: 'Target', hyperlink: true }))
      .toBe(' REF Target \\h ')
  })

  it('refuses unrepresentable combinations of the new switches', () => {
    for (const params of [
      { kind: 'toc', pageNumbers: false, omitLevels: { from: 1, to: 2 } },
      { kind: 'toc', omitLevels: { from: 3, to: 1 } },
      { kind: 'toc', omitLevels: { from: 0, to: 2 } },
      { kind: 'toc', styleMappings: [] },
      { kind: 'toc', styleMappings: [{ style: 'A', level: 0 }] },
      { kind: 'toc', styleMappings: [{ style: 'A', level: 10 }] },
      { kind: 'toc', styleMappings: [{ style: 'A,B', level: 1 }] },
      { kind: 'toc', styleMappings: [{ style: 'A;B', level: 1 }] },
      { kind: 'toc', styleMappings: [{ style: 'A"b', level: 1 }] },
      { kind: 'toc', styleMappings: [{ style: 'A', level: 1 }, { style: 'A', level: 2 }] },
      { kind: 'toc', scopeBookmark: '1bad' },
      { kind: 'toc', scopeBookmark: 'has space' },
      { kind: 'toc', caseFormat: 'Upper' },
      { kind: 'ref', bookmark: 'T', caseFormat: 'SmallCaps' },
      { kind: 'ref', bookmark: 'T', caseFormat: 'Upper', numberFormat: 'roman' },
      { kind: 'ref', bookmark: 'T', styleMappings: [{ style: 'A', level: 1 }] },
      { kind: 'ref', bookmark: 'T', scopeBookmark: 'S' },
      { kind: 'ref', bookmark: 'T', omitLevels: { from: 1, to: 2 } },
      { kind: 'page', caseFormat: 'Upper' },
      { kind: 'page', omitLevels: { from: 1, to: 2 } },
      { kind: 'page', scopeBookmark: 'S' },
      { kind: 'numPages', styleMappings: [{ style: 'A', level: 1 }] }
    ]) {
      expect(isWordStoryFieldParams(params), JSON.stringify(params)).toBe(false)
      expect(() => wordStoryFieldInstruction(params as never)).toThrow(/Invalid/)
    }
    expect(isWordStoryTocStyleMappings([{ style: 'A', level: 1 }, { style: 'B', level: 9 }])).toBe(true)
    expect(isWordStoryFieldCaseFormat('FirstCap')).toBe(true)
    expect(isWordStoryFieldCaseFormat('upper')).toBe(false)
  })

  it('normalizes the new switch attributes on nodes identically (absent and null)', () => {
    const mapped = { type: 'wordField' as const, attrs: { kind: 'toc' as const,
      styleMappings: [{ style: 'Custom Head', level: 1 }], scopeBookmark: 'Part', omitLevels: null, cached: 'A\t1' } }
    expect(isWordStoryFieldNode(mapped)).toBe(true)
    expect(wordStoryFieldNodeParams(mapped.attrs)).toEqual({ kind: 'toc',
      styleMappings: [{ style: 'Custom Head', level: 1 }], scopeBookmark: 'Part' })
    expect(wordStoryFieldNodeInstruction(mapped)).toBe(' TOC \\t "Custom Head,1" \\b Part \\z \\u ')
    const cased = { type: 'wordField' as const, attrs: { kind: 'ref' as const, bookmark: 'T',
      caseFormat: 'Upper' as const, numberFormat: null, cached: 'X' } }
    expect(wordStoryFieldNodeParams(cased.attrs))
      .toEqual({ kind: 'ref', bookmark: 'T', caseFormat: 'Upper' })
    expect(wordStoryFieldNodeInstruction(cased)).toBe(' REF T \\* Upper ')
    for (const invalid of [
      { kind: 'toc' as const, styleMappings: [{ style: 'A,B', level: 1 }], cached: 'x' },
      { kind: 'toc' as const, scopeBookmark: 'no space allowed', cached: 'x' },
      { kind: 'ref' as const, bookmark: 'T', caseFormat: 'SmallCaps', cached: 'x' },
      { kind: 'ref' as const, bookmark: 'T', caseFormat: 'Upper', numberFormat: 'roman' as const, cached: 'x' },
      { kind: 'page' as const, caseFormat: 'Caps', cached: '1' }
    ]) {
      expect(isWordStoryFieldNode({ type: 'wordField', attrs: invalid }), JSON.stringify(invalid)).toBe(false)
    }
  })
})

describe('chapter-composite page numbering capture contract', () => {
  it('bounds the captured chapter style and separator domain', () => {
    expect(isWordSectionPageNumberingChapter({ style: 1, separator: 'hyphen' })).toBe(true)
    expect(isWordSectionPageNumberingChapter({ style: 9, separator: null })).toBe(true)
    for (const invalid of [
      { style: 0, separator: null }, { style: 10, separator: null }, { style: 1.5, separator: null },
      { style: 1, separator: '0' }, { style: 1 }, { style: 1, separator: null, extra: 1 }, null
    ]) expect(isWordSectionPageNumberingChapter(invalid)).toBe(false)
    expect(isWordChapterSeparator('emDash')).toBe(true)
    expect(isWordChapterSeparator('0')).toBe(false)
  })
})
