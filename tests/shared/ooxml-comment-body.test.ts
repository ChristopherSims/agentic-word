import { describe, expect, it } from 'vitest'
import {
  COMMENT_BODY_FONT_SIZE_MAX, COMMENT_BODY_FONT_SIZE_MIN, COMMENT_BODY_INLINE_LIMIT, COMMENT_BODY_PARAGRAPH_LIMIT,
  COMMENT_BODY_TEXT_LIMIT, WORD_COMMENT_BODY_VERSION,
  flattenWordCommentBody, isPlainLosslessWordCommentBody, isWordCommentBody, isWordCommentBodyAttributes,
  isWordCommentBodyInline, isWordCommentBodyParagraph, wordCommentBodyInlineCount, wordCommentBodyMarks,
  type WordCommentBody, type WordCommentBodyText
} from '../../src/shared/ooxml-comment-body'

const text = (
  value: string, marks: Partial<{ bold: boolean; italic: boolean; underline: boolean; strike: boolean }> = {}
): WordCommentBodyText => ({ kind: 'text', text: value, bold: false, italic: false, underline: false, strike: false, ...marks })

const body = (paragraphs: unknown[]): unknown => ({ version: WORD_COMMENT_BODY_VERSION, paragraphs })

describe('bounded rich comment body contract', () => {
  it('validates the exact bounded shape and refuses unknown fields or values', () => {
    const good: WordCommentBody = {
      version: WORD_COMMENT_BODY_VERSION,
      paragraphs: [
        { kind: 'paragraph', attributes: 'w14:paraId="1A2B3C4D"', inlines: [text('a', { bold: true }), { kind: 'tab' }] },
        { kind: 'paragraph', attributes: null, inlines: [] }
      ]
    }
    expect(isWordCommentBody(good)).toBe(true)
    expect(isWordCommentBody({ ...good, extra: 1 })).toBe(false)
    expect(isWordCommentBody({ ...good, version: 2 })).toBe(false)
    expect(isWordCommentBody(body([]))).toBe(false)
    expect(isWordCommentBody(body([{ kind: 'paragraph', attributes: null, inlines: [], extra: 1 }]))).toBe(false)
    expect(isWordCommentBody(body([{ kind: 'paragraph', attributes: 3, inlines: [] }]))).toBe(false)
    expect(isWordCommentBody(body([{ kind: 'paragraph', attributes: null, inlines: [{ kind: 'nope' }] }]))).toBe(false)
    expect(isWordCommentBody(body([{ kind: 'paragraph', attributes: null, inlines: [text('a', { bold: 'yes' as never })] }]))).toBe(false)
    expect(isWordCommentBody(body([{ kind: 'paragraph', attributes: null, inlines: [text('a', {})].map(entry => ({ ...entry, kind: 'tab' })) }]))).toBe(false)
    expect(isWordCommentBodyInline({ kind: 'tab' })).toBe(true)
    expect(isWordCommentBodyInline({ kind: 'break', extra: 1 })).toBe(false)
    expect(isWordCommentBodyParagraph({ kind: 'paragraph', attributes: null, inlines: [] })).toBe(true)
    expect(isWordCommentBodyParagraph({ kind: 'paragraph', attributes: null })).toBe(false)
  })

  it('bounds paragraphs, inline pieces, text and paragraph attributes', () => {
    const paragraph = { kind: 'paragraph', attributes: null, inlines: [text('x')] }
    expect(isWordCommentBody(body(Array.from({ length: COMMENT_BODY_PARAGRAPH_LIMIT }, () => paragraph)))).toBe(true)
    expect(isWordCommentBody(body(Array.from({ length: COMMENT_BODY_PARAGRAPH_LIMIT + 1 }, () => paragraph)))).toBe(false)
    const manyInlines = { kind: 'paragraph', attributes: null,
      inlines: Array.from({ length: COMMENT_BODY_INLINE_LIMIT + 1 }, () => ({ kind: 'tab' })) }
    expect(isWordCommentBody(body([manyInlines]))).toBe(false)
    expect(isWordCommentBody(body([{ kind: 'paragraph', attributes: null,
      inlines: [text('x'.repeat(COMMENT_BODY_TEXT_LIMIT + 1))] }]))).toBe(false)
    expect(isWordCommentBody(body([{ kind: 'paragraph', attributes: null,
      inlines: [{ kind: 'text', text: 'x\ty', bold: false, italic: false, underline: false, strike: false }] }]))).toBe(false)
    expect(isWordCommentBodyAttributes('w:rsidR="00AB" w14:paraId="1A2B3C4D"')).toBe(true)
    expect(isWordCommentBodyAttributes('a="1" b="2"')).toBe(true)
    expect(isWordCommentBodyAttributes('a=1')).toBe(false)
    expect(isWordCommentBodyAttributes('a="' + 'x'.repeat(513) + '"')).toBe(false)
    expect(isWordCommentBodyAttributes('a="1"\n')).toBe(true)
  })

  it('projects flat text and reports plain-lossless bodies and inline counts', () => {
    const rich: WordCommentBody = {
      version: WORD_COMMENT_BODY_VERSION,
      paragraphs: [
        { kind: 'paragraph', attributes: null, inlines: [text('a', { bold: true }), { kind: 'tab' }, { kind: 'break' }, text('b')] },
        { kind: 'paragraph', attributes: null, inlines: [] }
      ]
    }
    expect(flattenWordCommentBody(rich)).toBe('a\t\nb\n')
    expect(wordCommentBodyInlineCount(rich)).toBe(4)
    expect(isPlainLosslessWordCommentBody(rich)).toBe(false)
    expect(isPlainLosslessWordCommentBody({
      version: WORD_COMMENT_BODY_VERSION,
      paragraphs: [{ kind: 'paragraph', attributes: 'w:rsidR="00AB"', inlines: [text('a', { bold: true }), text('b', { bold: true })] }]
    })).toBe(true)
    expect(isPlainLosslessWordCommentBody({
      version: WORD_COMMENT_BODY_VERSION,
      paragraphs: [{ kind: 'paragraph', attributes: null, inlines: [text('a', { bold: true }), text('b')] }]
    })).toBe(false)
    expect(wordCommentBodyMarks(rich)).toEqual({ bold: true, italic: false, underline: false, strike: false })
    expect(wordCommentBodyMarks({ version: WORD_COMMENT_BODY_VERSION, paragraphs: [] }))
      .toEqual({ bold: false, italic: false, underline: false, strike: false })
  })

  it('validates the bounded color, font size and alignment properties', () => {
    const styled: WordCommentBody = {
      version: WORD_COMMENT_BODY_VERSION,
      paragraphs: [
        { kind: 'paragraph', attributes: null, alignment: 'center',
          inlines: [{ ...text('a'), color: 'FF0000', fontSize: 24 }] },
        { kind: 'paragraph', attributes: null, inlines: [text('b')] }
      ]
    }
    expect(isWordCommentBody(styled)).toBe(true)
    // Optional properties accept an explicit null (unset), matching absence.
    expect(isWordCommentBody({
      version: WORD_COMMENT_BODY_VERSION,
      paragraphs: [{ kind: 'paragraph', attributes: null, alignment: null,
        inlines: [{ ...text('a'), color: null, fontSize: null }] }]
    })).toBe(true)
    // Colors: exactly six hex digits; names, `auto` and bad lengths refuse.
    for (const color of ['red', 'auto', 'FFF', 'FFFFFFF', 'GG0000', '#FF0000', '']) {
      expect(isWordCommentBody({
        version: WORD_COMMENT_BODY_VERSION,
        paragraphs: [{ kind: 'paragraph', attributes: null, inlines: [{ ...text('a'), color }] }]
      }), color).toBe(false)
    }
    // Font sizes: integers in half-points, 1pt through 1638pt.
    expect(isWordCommentBody(body([{ kind: 'paragraph', attributes: null, inlines: [{ ...text('a'), fontSize: COMMENT_BODY_FONT_SIZE_MIN }] }]))).toBe(true)
    expect(isWordCommentBody(body([{ kind: 'paragraph', attributes: null, inlines: [{ ...text('a'), fontSize: COMMENT_BODY_FONT_SIZE_MAX }] }]))).toBe(true)
    for (const fontSize of [0, 1, COMMENT_BODY_FONT_SIZE_MAX + 1, 24.5, -24, '24' as never]) {
      expect(isWordCommentBody(body([{ kind: 'paragraph', attributes: null, inlines: [{ ...text('a'), fontSize: fontSize as never }] }])), String(fontSize)).toBe(false)
    }
    // Alignment: the four source-proven values only; unknown values or keys refuse.
    for (const alignment of ['left', 'center', 'right', 'both'] as const) {
      expect(isWordCommentBody(body([{ kind: 'paragraph', attributes: null, alignment, inlines: [text('a')] }]))).toBe(true)
    }
    for (const alignment of ['start', 'end', 'justify', '', 'CENTER']) {
      expect(isWordCommentBody(body([{ kind: 'paragraph', attributes: null, alignment, inlines: [text('a')] }])), alignment).toBe(false)
    }
    expect(isWordCommentBody(body([{ kind: 'paragraph', attributes: null, inlines: [text('a')], jc: 'center' }]))).toBe(false)
    expect(isWordCommentBody(body([{ kind: 'paragraph', attributes: null, inlines: [{ ...text('a'), sz: 24 }] }]))).toBe(false)
    // Tabs and breaks never carry run properties (shape unchanged).
    expect(isWordCommentBodyInline({ kind: 'tab', color: 'FF0000' })).toBe(false)
  })

  it('treats alignment and run-property mixes as rich-only for the flat rewrite', () => {
    expect(isPlainLosslessWordCommentBody({
      version: WORD_COMMENT_BODY_VERSION,
      paragraphs: [{ kind: 'paragraph', attributes: null, alignment: 'center', inlines: [text('a')] }]
    })).toBe(false)
    expect(isPlainLosslessWordCommentBody({
      version: WORD_COMMENT_BODY_VERSION,
      paragraphs: [{ kind: 'paragraph', attributes: null,
        inlines: [{ ...text('a'), color: 'FF0000' }, { ...text('b'), color: '0000FF' }] }]
    })).toBe(false)
    expect(isPlainLosslessWordCommentBody({
      version: WORD_COMMENT_BODY_VERSION,
      paragraphs: [{ kind: 'paragraph', attributes: null,
        inlines: [{ ...text('a'), color: 'FF0000', fontSize: 24 }, { ...text('b'), color: 'FF0000', fontSize: 24 }] }]
    })).toBe(true)
    expect(isPlainLosslessWordCommentBody({
      version: WORD_COMMENT_BODY_VERSION,
      paragraphs: [{ kind: 'paragraph', attributes: null,
        inlines: [{ ...text('a'), color: null, fontSize: undefined }, text('b')] }]
    })).toBe(true)
  })

  it('refuses lone surrogates and duplicate metadata names while retaining valid Unicode', () => {
    for (const value of ['\ud800', '\udfff', 'before\ud800after']) {
      expect(isWordCommentBody(body([{ kind: 'paragraph', attributes: null, inlines: [text(value)] }]))).toBe(false)
      expect(isWordCommentBodyAttributes(`a="${value}"`)).toBe(false)
    }
    expect(isWordCommentBody(body([{ kind: 'paragraph', attributes: null, inlines: [text('😀')] }]))).toBe(true)
    expect(isWordCommentBodyAttributes('a="1" a="2"')).toBe(false)
    expect(isWordCommentBodyAttributes('a="text b=2" b="3"')).toBe(true)
  })
})
