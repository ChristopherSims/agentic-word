import { describe, expect, it } from 'vitest'
import {
  formatWordChapterComposite, isWordMeasuredChapterCounter, isWordMeasuredFieldValue, isWordMeasuredLayout,
  isWordMeasuredTocPage, WORD_CHAPTER_SEPARATOR_GLYPHS, WORD_MEASURED_LAYOUT_VERSION
} from '../../src/shared/word-measured-layout'
import { formatWordNoteNumber, formatWordPageNumber, isWordNoteNumberFormat,
  isWordPageNumberLabel } from '../../src/shared/ooxml-page-number'

const DIGEST = 'sha256:' + 'a'.repeat(64)

const payload = () => ({
  version: WORD_MEASURED_LAYOUT_VERSION, revision: 'rev-1', sourceGeometryDigest: DIGEST,
  fields: [{ fieldId: 'field-1', cached: '3' }],
  tocPages: [{ heading: 1, page: 1 }, { heading: 2, page: 4 }],
  chapters: [{ section: 0, counter: 1 }]
})

describe('measured layout contract', () => {
  it('accepts a bounded payload and rejects unknown keys and out-of-domain values', () => {
    expect(isWordMeasuredLayout(payload())).toBe(true)
    expect(isWordMeasuredLayout({ ...payload(), extra: 1 })).toBe(false)
    expect(isWordMeasuredLayout({ ...payload(), version: 2 })).toBe(false)
    expect(isWordMeasuredLayout({ ...payload(), revision: '' })).toBe(false)
    expect(isWordMeasuredLayout({ ...payload(), sourceGeometryDigest: 'deadbeef' })).toBe(false)
    expect(isWordMeasuredLayout({ ...payload(), fields: undefined })).toBe(false)
    expect(isWordMeasuredLayout(null)).toBe(false)
  })

  it('rejects duplicate identities and unbounded measurements', () => {
    expect(isWordMeasuredLayout({ ...payload(),
      fields: [{ fieldId: 'field-1', cached: '3' }, { fieldId: 'field-1', cached: '4' }] })).toBe(false)
    expect(isWordMeasuredLayout({ ...payload(), fields: [{ fieldId: 'page-1', cached: '3' }] })).toBe(false)
    expect(isWordMeasuredLayout({ ...payload(), fields: [{ fieldId: 'field-1', cached: '' }] })).toBe(false)
    expect(isWordMeasuredLayout({ ...payload(),
      tocPages: [{ heading: 1, page: 1 }, { heading: 1, page: 2 }] })).toBe(false)
    expect(isWordMeasuredLayout({ ...payload(), tocPages: [{ heading: 0, page: 1 }] })).toBe(false)
    expect(isWordMeasuredLayout({ ...payload(), tocPages: [{ heading: 1, page: 1_000_001 }] })).toBe(false)
    expect(isWordMeasuredLayout({ ...payload(), chapters: [{ section: 0, counter: 0 }] })).toBe(false)
    expect(isWordMeasuredLayout({ ...payload(), chapters: [{ section: 0, counter: 32768 }] })).toBe(false)
    expect(isWordMeasuredLayout({ ...payload(), chapters: [{ section: -1, counter: 1 }] })).toBe(false)
    expect(isWordMeasuredLayout({ ...payload(),
      chapters: [{ section: 0, counter: 1 }, { section: 0, counter: 2 }] })).toBe(false)
    expect(isWordMeasuredFieldValue({ fieldId: 'field-1', cached: '1', display: '1' })).toBe(false)
    expect(isWordMeasuredTocPage({ heading: 1, page: 2, label: 'x' })).toBe(false)
    expect(isWordMeasuredChapterCounter({ section: 0, counter: 1, style: 1 })).toBe(false)
  })

  it('carries an optional bounded raw source number for format-switched fields', () => {
    expect(isWordMeasuredFieldValue({ fieldId: 'field-1', cached: 'IV', page: 4 })).toBe(true)
    expect(isWordMeasuredFieldValue({ fieldId: 'field-1', cached: 'IV', page: 0 })).toBe(true)
    expect(isWordMeasuredLayout({ ...payload(), fields: [{ fieldId: 'field-1', cached: 'IV', page: 4 }] })).toBe(true)
    expect(isWordMeasuredFieldValue({ fieldId: 'field-1', cached: 'IV', page: -1 })).toBe(false)
    expect(isWordMeasuredFieldValue({ fieldId: 'field-1', cached: 'IV', page: 1_000_001 })).toBe(false)
    expect(isWordMeasuredFieldValue({ fieldId: 'field-1', cached: 'IV', page: 1.5 })).toBe(false)
    expect(isWordMeasuredFieldValue({ fieldId: 'field-1', cached: 'IV', page: '4' })).toBe(false)
    expect(isWordMeasuredLayout({ ...payload(), fields: [{ fieldId: 'field-1', cached: 'IV', page: 4, raw: 4 }] })).toBe(false)
  })

  it('carries an optional bounded TOC level for selection cross-checks', () => {
    expect(isWordMeasuredTocPage({ heading: 1, page: 2, level: 1 })).toBe(true)
    expect(isWordMeasuredTocPage({ heading: 1, page: 2, level: 9 })).toBe(true)
    expect(isWordMeasuredLayout({ ...payload(),
      tocPages: [{ heading: 1, page: 1, displayNumber: '1', level: 1 }] })).toBe(true)
    expect(isWordMeasuredTocPage({ heading: 1, page: 2, level: 0 })).toBe(false)
    expect(isWordMeasuredTocPage({ heading: 1, page: 2, level: 10 })).toBe(false)
    expect(isWordMeasuredTocPage({ heading: 1, page: 2, level: 1.5 })).toBe(false)
    expect(isWordMeasuredTocPage({ heading: 1, page: 2, level: '1' })).toBe(false)
    expect(isWordMeasuredTocPage({ heading: 1, page: 2, level: 1, extra: 1 })).toBe(false)
  })
})

describe('chapter composite display', () => {
  it('formats the modeled separators and refuses unbounded input', () => {
    expect(WORD_CHAPTER_SEPARATOR_GLYPHS).toEqual({
      hyphen: '-', period: '.', colon: ':', emDash: '—', enDash: '–'
    })
    expect(formatWordChapterComposite(2, '7', 'hyphen')).toBe('2-7')
    expect(formatWordChapterComposite(12, 'iv', 'period')).toBe('12.iv')
    expect(formatWordChapterComposite(1, '3', 'emDash')).toBe('1—3')
    expect(() => formatWordChapterComposite(0, '7', 'hyphen')).toThrow(/chapter counter/)
    expect(() => formatWordChapterComposite(32768, '7', 'hyphen')).toThrow(/chapter counter/)
    expect(() => formatWordChapterComposite(1.5, '7', 'hyphen')).toThrow(/chapter counter/)
    expect(() => formatWordChapterComposite(1, '', 'hyphen')).toThrow(/page label/)
    expect(() => formatWordChapterComposite(1, 'x'.repeat(65), 'hyphen')).toThrow(/page label/)
    expect(() => formatWordChapterComposite(1, '7', 'comma' as never)).toThrow(/separator/)
  })
})

describe('note number formats', () => {
  it('projects the page formats and the bounded chicago symbol sequence', () => {
    expect(isWordNoteNumberFormat('chicago')).toBe(true)
    expect(isWordNoteNumberFormat('lowerRoman')).toBe(true)
    expect(isWordNoteNumberFormat('ordinal')).toBe(false)
    expect(formatWordNoteNumber(4, 'decimal')).toBe('4')
    expect(formatWordNoteNumber(4, 'upperRoman')).toBe('IV')
    expect(formatWordNoteNumber(1, 'chicago')).toBe('*')
    expect(formatWordNoteNumber(2, 'chicago')).toBe('†')
    expect(formatWordNoteNumber(6, 'chicago')).toBe('¶')
    expect(formatWordNoteNumber(7, 'chicago')).toBe('**')
    expect(formatWordNoteNumber(12, 'chicago')).toBe('¶¶')
    expect(formatWordNoteNumber(48, 'chicago')).toBe('¶'.repeat(8))
    expect(() => formatWordNoteNumber(0, 'chicago')).toThrow(/positive/)
    expect(() => formatWordNoteNumber(-1, 'chicago')).toThrow(/positive/)
    // 6 symbols x 8 repeats is the display budget; 49 needs 9 repeats.
    expect(() => formatWordNoteNumber(49, 'chicago')).toThrow(/budget/)
  })

  it('keeps the page-number domain rules for the shared formats', () => {
    expect(formatWordPageNumber(27, 'upperLetter')).toBe('AA')
    expect(() => formatWordPageNumber(0, 'lowerRoman')).toThrow(/positive/)
    expect(() => formatWordPageNumber(1_000_001)).toThrow(/Invalid/)
  })

  it('supports bounded decimalZero in both page and note formatters', () => {
    expect(isWordPageNumberLabel('decimalZero')).toBe(true)
    expect(isWordPageNumberLabel('ordinal')).toBe(false)
    expect(formatWordPageNumber(0, 'decimalZero')).toBe('00')
    expect(formatWordPageNumber(3, 'decimalZero')).toBe('03')
    expect(formatWordPageNumber(42, 'decimalZero')).toBe('42')
    expect(formatWordPageNumber(123, 'decimalZero')).toBe('123')
    expect(() => formatWordPageNumber(-1, 'decimalZero')).toThrow(/Invalid/)
    expect(() => formatWordPageNumber(1_000_001, 'decimalZero')).toThrow(/Invalid/)
    expect(isWordNoteNumberFormat('decimalZero')).toBe(true)
    expect(formatWordNoteNumber(7, 'decimalZero')).toBe('07')
  })
})
