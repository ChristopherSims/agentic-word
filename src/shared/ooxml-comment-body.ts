/**
 * Bounded rich comment-body contract: the typed, bounded projection of a
 * native Word comment definition (`w:comment`) body.
 *
 * Scope (deliberately narrow, everything else stays preserved read-only):
 * - paragraphs, each carrying its captured wrapper attribute text verbatim
 *   (so paragraph identities such as `w14:paraId`, `w14:textId` and proofing
 *   attributes survive an edit byte-for-byte and thread linkage stays intact);
 * - inline runs of `w:t` text, `w:tab` tabs and `w:br` line breaks;
 * - the inline marks `w:b` (bold), `w:i` (italic), `w:u` (underline, `single`
 *   only) and `w:strike` (strike-through), plus the source-proven run
 *   properties `w:color` (six hex digits) and `w:sz` (half-points, 1–1638pt);
 * - the paragraph property `w:jc` alignment (`left`/`center`/`right`/`both`
 *   only, as the sole `w:pPr` child).
 *
 * Anything outside that subset (paragraph properties, other run properties,
 * drawings, fields, unknown elements or unknown mark values) is never
 * flattened or rewritten: a body the importer cannot capture exactly is
 * preserved verbatim and refuses rich edits. The catalog's `text` stays the
 * authoritative bounded plain projection; a captured `WordCommentBody` travels
 * beside the catalog (keyed by canonical comment id) and mirrors the captured
 * definition XML for the same content.
 *
 * This module is pure: no XML parsing, no I/O, no document access. The main
 * process owns capture/render/projection under strict namespace and value
 * validation.
 */

/** Version of the captured rich-body contract. */
export const WORD_COMMENT_BODY_VERSION = 1

/** Maximum captured paragraphs in one comment body. */
export const COMMENT_BODY_PARAGRAPH_LIMIT = 64
/** Maximum captured inline pieces (text/tab/break) in one comment body. */
export const COMMENT_BODY_INLINE_LIMIT = 256
/** Maximum length of one captured paragraph attribute string. */
export const COMMENT_BODY_ATTRIBUTE_LIMIT = 512
/** Maximum plain text length of one inline or of the flattened body. */
export const COMMENT_BODY_TEXT_LIMIT = 20000

const hasForbiddenTextChars = (value: string, allowWhitespace = false): boolean => {
  for (const ch of value) {
    const code = ch.codePointAt(0)!
    if ((code < 32 && !(allowWhitespace && [9, 10, 13].includes(code))) || code === 127 ||
        (code >= 0xd800 && code <= 0xdfff)) return true
  }
  return false
}

/** Captured paragraph wrapper attribute text (`name="value"` pairs, verbatim). */
const ATTRIBUTES_PATTERN = /^(?:[A-Za-z_][\w.-]*(?::[A-Za-z_][\w.-]*)?\s*=\s*"[^"<>]{0,512}"\s*)+$/
export const isWordCommentBodyAttributes = (value: unknown): value is string => {
  if (typeof value !== 'string' || value.length < 1 || value.length > COMMENT_BODY_ATTRIBUTE_LIMIT ||
      !ATTRIBUTES_PATTERN.test(value) || hasForbiddenTextChars(value, true)) return false
  const names = Array.from(value.matchAll(/([A-Za-z_][\w.-]*(?::[A-Za-z_][\w.-]*)?)\s*=\s*"[^"<>]*"\s*/g),
    match => match[1])
  return new Set(names).size === names.length
}

/** The bounded inline mark set shared by every captured text piece. */
export interface WordCommentBodyMarks {
  bold: boolean
  italic: boolean
  underline: boolean
  strike: boolean
}

/**
 * Paragraph alignment captured from `w:pPr/w:jc`. Only the four canonical
 * source-proven values are modeled; anything else refuses capture.
 */
export const wordCommentBodyAlignments = ['left', 'center', 'right', 'both'] as const
export type WordCommentBodyAlignment = typeof wordCommentBodyAlignments[number]
export const isWordCommentBodyAlignment = (value: unknown): value is WordCommentBodyAlignment =>
  typeof value === 'string' && (wordCommentBodyAlignments as readonly string[]).includes(value)

/** Captured text color (`w:color w:val`): six hex digits, `auto` is never modeled. */
export const isWordCommentBodyColor = (value: unknown): value is string =>
  typeof value === 'string' && /^[0-9A-Fa-f]{6}$/.test(value)

/** Captured font size (`w:sz w:val`) in half-points: 1pt through 1638pt. */
export const COMMENT_BODY_FONT_SIZE_MIN = 2
export const COMMENT_BODY_FONT_SIZE_MAX = 3276
export const isWordCommentBodyFontSize = (value: unknown): value is number =>
  typeof value === 'number' && Number.isInteger(value) &&
  value >= COMMENT_BODY_FONT_SIZE_MIN && value <= COMMENT_BODY_FONT_SIZE_MAX

/** One captured text piece with its resolved inline marks and run properties. */
export interface WordCommentBodyText extends WordCommentBodyMarks {
  kind: 'text'
  /** Run text, control-character free (tabs and breaks are their own pieces). */
  text: string
  /** Captured `w:color` hex value; absent or null when the run sets none. */
  color?: string | null
  /** Captured `w:sz` half-point size; absent or null when the run sets none. */
  fontSize?: number | null
}

/** One captured `w:tab` tab character. */
export interface WordCommentBodyTab {
  kind: 'tab'
}

/** One captured `w:br` line break. */
export interface WordCommentBodyBreak {
  kind: 'break'
}

export type WordCommentBodyInline = WordCommentBodyText | WordCommentBodyTab | WordCommentBodyBreak

export interface WordCommentBodyParagraph {
  kind: 'paragraph'
  /** Captured wrapper attribute text, re-emitted verbatim; null when bare. */
  attributes: string | null
  /** Captured `w:jc` alignment; absent or null when the paragraph sets none. */
  alignment?: WordCommentBodyAlignment | null
  inlines: WordCommentBodyInline[]
}

export interface WordCommentBody {
  version: typeof WORD_COMMENT_BODY_VERSION
  paragraphs: WordCommentBodyParagraph[]
}

const hasExactKeys = (value: Record<string, unknown>, keys: readonly string[]): boolean =>
  Object.keys(value).length === keys.length && Object.keys(value).every(key => keys.includes(key))

const hasKeys = (value: Record<string, unknown>, required: readonly string[], optional: readonly string[]): boolean =>
  required.every(key => key in value) &&
  Object.keys(value).every(key => required.includes(key) || optional.includes(key))

export const isWordCommentBodyText = (value: unknown): value is WordCommentBodyText => {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false
  const inline = value as Record<string, unknown>
  if (!hasKeys(inline, ['kind', 'text', 'bold', 'italic', 'underline', 'strike'], ['color', 'fontSize'])) return false
  if (inline.color !== undefined && inline.color !== null && !isWordCommentBodyColor(inline.color)) return false
  if (inline.fontSize !== undefined && inline.fontSize !== null && !isWordCommentBodyFontSize(inline.fontSize)) return false
  return inline.kind === 'text' && typeof inline.text === 'string' &&
    inline.text.length <= COMMENT_BODY_TEXT_LIMIT && !hasForbiddenTextChars(inline.text) &&
    typeof inline.bold === 'boolean' && typeof inline.italic === 'boolean' &&
    typeof inline.underline === 'boolean' && typeof inline.strike === 'boolean'
}

export const isWordCommentBodyInline = (value: unknown): value is WordCommentBodyInline => {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false
  const inline = value as Record<string, unknown>
  if (inline.kind === 'tab' || inline.kind === 'break') return hasExactKeys(inline, ['kind'])
  return isWordCommentBodyText(value)
}

export const isWordCommentBodyParagraph = (value: unknown): value is WordCommentBodyParagraph => {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false
  const paragraph = value as Record<string, unknown>
  if (!hasKeys(paragraph, ['kind', 'attributes', 'inlines'], ['alignment'])) return false
  if (paragraph.kind !== 'paragraph') return false
  if (paragraph.alignment !== undefined && paragraph.alignment !== null &&
      !isWordCommentBodyAlignment(paragraph.alignment)) return false
  if (paragraph.attributes !== null && !isWordCommentBodyAttributes(paragraph.attributes)) return false
  return Array.isArray(paragraph.inlines) && paragraph.inlines.length <= COMMENT_BODY_INLINE_LIMIT &&
    paragraph.inlines.every(isWordCommentBodyInline)
}

/** Total captured inline pieces across the body. */
export const wordCommentBodyInlineCount = (body: WordCommentBody): number =>
  body.paragraphs.reduce((count, paragraph) => count + paragraph.inlines.length, 0)

/**
 * Plain text projection of a captured body: paragraph separators, tabs and
 * line breaks all become `\n`/`\t` exactly as the flat model has always
 * represented them. Bounded by `COMMENT_BODY_TEXT_LIMIT`.
 */
export const flattenWordCommentBody = (body: WordCommentBody): string =>
  body.paragraphs.map(paragraph => paragraph.inlines.map(inline =>
    inline.kind === 'text' ? inline.text : inline.kind === 'tab' ? '\t' : '\n').join('')).join('\n')

/**
 * A body the plain-text API can rewrite without losing captured content: no
 * tabs or breaks, and at most one distinct set of inline marks across the
 * whole body (the flat rewrite re-applies a single run's properties, so any
 * richer mix would silently drop marks).
 */
export const isPlainLosslessWordCommentBody = (body: WordCommentBody): boolean => {
  const marks = new Set<string>()
  for (const paragraph of body.paragraphs) {
    // The flat rewrite re-emits bare paragraphs, so a captured alignment
    // would silently drop; aligned bodies require the rich body operation.
    if (paragraph.alignment != null) return false
    for (const inline of paragraph.inlines) {
      if (inline.kind !== 'text') return false
      marks.add(`${inline.bold ? 1 : 0}${inline.italic ? 1 : 0}${inline.underline ? 1 : 0}${inline.strike ? 1 : 0}` +
        `|${inline.color ?? ''}|${inline.fontSize ?? ''}`)
      if (marks.size > 1) return false
    }
  }
  return true
}

/** The single mark set of a body's first text piece (all false when it has none). */
export const wordCommentBodyMarks = (body: WordCommentBody): WordCommentBodyMarks => {
  for (const paragraph of body.paragraphs) {
    for (const inline of paragraph.inlines) {
      if (inline.kind === 'text') {
        return { bold: inline.bold, italic: inline.italic, underline: inline.underline, strike: inline.strike }
      }
    }
  }
  return { bold: false, italic: false, underline: false, strike: false }
}

export const isWordCommentBody = (value: unknown): value is WordCommentBody => {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false
  const body = value as Record<string, unknown>
  if (!hasExactKeys(body, ['version', 'paragraphs'])) return false
  if (body.version !== WORD_COMMENT_BODY_VERSION) return false
  if (!Array.isArray(body.paragraphs) || body.paragraphs.length < 1 ||
      body.paragraphs.length > COMMENT_BODY_PARAGRAPH_LIMIT) return false
  if (!body.paragraphs.every(isWordCommentBodyParagraph)) return false
  const typed = value as WordCommentBody
  if (wordCommentBodyInlineCount(typed) > COMMENT_BODY_INLINE_LIMIT) return false
  return flattenWordCommentBody(typed).length <= COMMENT_BODY_TEXT_LIMIT
}

/**
 * Build the plain body for a flat text body (`\n`-separated paragraphs) with
 * no captured paragraph metadata and no marks — the exact shape the plain-text
 * rewrite produces. Callers that need captured metadata preserve it themselves.
 */
export const plainTextWordCommentBody = (text: string): WordCommentBody => ({
  version: WORD_COMMENT_BODY_VERSION,
  paragraphs: text.split('\n').map(line => ({
    kind: 'paragraph',
    attributes: null,
    inlines: line ? [{ kind: 'text', text: line, bold: false, italic: false, underline: false, strike: false }] : []
  }))
})
