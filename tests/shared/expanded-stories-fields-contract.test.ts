import { describe, expect, it } from 'vitest'
import {
  WORD_STORY_FIELD_KINDS, isWordStoryFieldCache, isWordStoryFieldCacheBinding, isWordStoryFieldKind,
  isWordStoryFieldNode, isWordStoryFieldOperation, isWordStoryFieldParams, isWordStoryFieldScope,
  isWordStoryTocLevels, storyFieldBlockIds, wordStoryFieldCachePolicy, wordStoryFieldInstruction,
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
