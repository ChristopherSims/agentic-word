import { Mark, mergeAttributes } from '@tiptap/core'

/**
 * Bounded Word run language metadata (`w:lang`) shared between the editor
 * schema, canonical validation and the main-process OOXML adapters.
 *
 * Only the three script slots Word stores on a run are modeled:
 * - `latin`    -> `w:lang/@w:val`      (Latin-script language, e.g. "en-US")
 * - `eastAsia` -> `w:lang/@w:eastAsia` (East Asian language, e.g. "ja-JP")
 * - `bidi`     -> `w:lang/@w:bidi`     (complex/bidi script language, e.g. "ar-SA")
 *
 * Unknown `w:lang` attributes and extension attributes are never represented
 * here; the main-process adapter retains or refuses them (see
 * `src/main/ooxml/run-language.ts`). Direction flags (`w:rtl`, paragraph
 * `w:bidi`) are separate properties and intentionally out of scope.
 */

export interface WordRunLanguageData {
  version: 1
  latin?: string
  eastAsia?: string
  bidi?: string
}

/** BCP-47-shaped tags Word writes: language plus up to three subtags. */
export const WORD_LANGUAGE_TAG_PATTERN = /^[a-zA-Z]{2,3}(?:-[a-zA-Z0-9]{2,8}){0,3}$/

export function isWordLanguageTag(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0 && value.length <= 35 &&
    WORD_LANGUAGE_TAG_PATTERN.test(value) && value.toLowerCase() !== 'none'
}

export function isWordRunLanguage(value: unknown): value is WordRunLanguageData {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false
  const attrs = value as Record<string, unknown>
  if (attrs.version !== 1 || Object.keys(attrs).some(key => !['version', 'latin', 'eastAsia', 'bidi'].includes(key))) return false
  return ['latin', 'eastAsia', 'bidi'].every(key => attrs[key] === undefined || isWordLanguageTag(attrs[key]))
}

/** TipTap mark carrying per-run Word language metadata through canonical JSON. */
export const WordRunLanguageMark = Mark.create({
  name: 'wordLanguage',
  inclusive: false,
  addAttributes: () => ({
    latin: { default: null },
    eastAsia: { default: null },
    bidi: { default: null }
  }),
  parseHTML: () => [{
    tag: 'span[data-word-language]',
    getAttrs: element => {
      const parse = (key: string): string | null => {
        const value = element.getAttribute(`data-word-language-${key}`)
        return value !== null && isWordLanguageTag(value) ? value : null
      }
      const attrs = { latin: parse('latin'), eastAsia: parse('east-asia'), bidi: parse('bidi') }
      return attrs.latin || attrs.eastAsia || attrs.bidi ? attrs : false
    }
  }],
  renderHTML: ({ HTMLAttributes }) => {
    const attrs: Record<string, string> = { 'data-word-language': '1' }
    if (isWordLanguageTag(HTMLAttributes.latin)) attrs['data-word-language-latin'] = HTMLAttributes.latin
    if (isWordLanguageTag(HTMLAttributes.eastAsia)) attrs['data-word-language-east-asia'] = HTMLAttributes.eastAsia
    if (isWordLanguageTag(HTMLAttributes.bidi)) attrs['data-word-language-bidi'] = HTMLAttributes.bidi
    return ['span', mergeAttributes(attrs), 0]
  },
  addCommands() {
    return {
      setWordLanguage: language => ({ chain }) => {
        const attrs: Record<string, string | null> = {}
        for (const key of ['latin', 'eastAsia', 'bidi'] as const) {
          const value = language[key]
          if (value === undefined) continue
          if (value !== null && !isWordLanguageTag(value)) throw new Error('Invalid Word language tag')
          attrs[key] = value
        }
        return chain().setMark('wordLanguage', attrs).run()
      },
      unsetWordLanguage: () => ({ chain }) => chain().unsetMark('wordLanguage').run()
    }
  }
})

declare module '@tiptap/core' {
  interface Commands<ReturnType> {
    wordLanguage: {
      /** Set bounded Word run language metadata; null clears individual scripts. */
      setWordLanguage: (language: { latin?: string | null; eastAsia?: string | null; bidi?: string | null }) => ReturnType
      unsetWordLanguage: () => ReturnType
    }
  }
}
