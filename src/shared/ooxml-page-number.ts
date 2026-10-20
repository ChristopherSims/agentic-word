/** Bounded display projection, never a field instruction interpreter. */
export const WORD_PAGE_NUMBER_FORMATS = ['decimal', 'decimalZero', 'upperRoman', 'lowerRoman', 'upperLetter', 'lowerLetter',
  'hex', 'decimalFullWidth', 'decimalEnclosedCircle'] as const
export type WordPageNumberFormat = typeof WORD_PAGE_NUMBER_FORMATS[number]

export const isWordPageNumberLabel = (value: unknown): value is WordPageNumberFormat =>
  typeof value === 'string' && (WORD_PAGE_NUMBER_FORMATS as readonly string[]).includes(value)

export function formatWordPageNumber(value: number, format: WordPageNumberFormat = 'decimal'): string {
  if (!Number.isSafeInteger(value) || value < 0 || value > 1_000_000) throw new Error('Invalid Word page number')
  if (format === 'decimal') return String(value)
  // Word's decimalZero pads to a two-digit minimum (01, 02, …); 0 is legal.
  if (format === 'decimalZero') return String(value).padStart(2, '0')
  if (format === 'hex') return value.toString(16).toUpperCase()
  if (format === 'decimalFullWidth') return String(value).replace(/[0-9]/g, digit => String.fromCharCode(0xFF10 + Number(digit)))
  if (format === 'decimalEnclosedCircle') {
    if (value < 1 || value > 20) throw new Error('Circled Word page-number format supports counters 1..20')
    return String.fromCharCode(0x2460 + value - 1)
  }
  if (value === 0) throw new Error('Nondecimal page-number formats require a positive counter')
  let label: string
  if (format === 'upperLetter' || format === 'lowerLetter') {
    // Word alphabetic numbering repeats a letter after Z: AA, BB, …, ZZ,
    // AAA. Excel-style AA, AB is a different numbering system.
    const repeats = Math.ceil(value / 26)
    if (repeats > 64) throw new Error('Word page-number label exceeds display budget')
    label = String.fromCharCode(65 + (value - 1) % 26).repeat(repeats)
  } else if (format === 'upperRoman' || format === 'lowerRoman') {
    let remaining = value
    label = ''
    const digits: Array<[number, string]> = [
      [1000, 'M'], [900, 'CM'], [500, 'D'], [400, 'CD'], [100, 'C'], [90, 'XC'],
      [50, 'L'], [40, 'XL'], [10, 'X'], [9, 'IX'], [5, 'V'], [4, 'IV'], [1, 'I']
    ]
    for (const [amount, digit] of digits) {
      const count = Math.floor(remaining / amount)
      if (label.length + count * digit.length > 64) throw new Error('Word page-number label exceeds display budget')
      label += digit.repeat(count)
      remaining %= amount
    }
  } else {
    throw new Error('Unsupported Word page-number format')
  }
  return format === 'lowerRoman' || format === 'lowerLetter' ? label.toLowerCase() : label
}

/**
 * Footnote/endnote number formats (`w:numFmt` domain this editor projects for
 * display): the page-number set plus Word's `chicago` symbol sequence
 * (*, †, ‡, §, ‖, ¶, then doubled: **, ††, …). Bounded projection, never a
 * renumbering engine — symbol sequences longer than the display budget refuse
 * instead of degrading into a numeric fallback.
 */
export type WordNoteNumberFormat = WordPageNumberFormat | 'chicago'

const CHICAGO_SYMBOLS = ['*', '†', '‡', '§', '‖', '¶'] as const

export const isWordNoteNumberFormat = (value: unknown): value is WordNoteNumberFormat =>
  value === 'chicago' || isWordPageNumberLabel(value)

export function formatWordNoteNumber(value: number, format: WordNoteNumberFormat = 'decimal'): string {
  if (format !== 'chicago') return formatWordPageNumber(value, format)
  if (!Number.isSafeInteger(value) || value < 1) {
    throw new Error('Chicago note numbers require a positive counter')
  }
  const repeats = Math.ceil(value / CHICAGO_SYMBOLS.length)
  if (repeats > 8) throw new Error('Chicago note label exceeds display budget')
  return CHICAGO_SYMBOLS[(value - 1) % CHICAGO_SYMBOLS.length].repeat(repeats)
}
