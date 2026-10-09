import { Highlight } from '@tiptap/extension-highlight'

export const WORD_HIGHLIGHT_PALETTE = {
  black: '000000', blue: '0000FF', cyan: '00FFFF', green: '00FF00',
  magenta: 'FF00FF', red: 'FF0000', yellow: 'FFFF00', white: 'FFFFFF',
  darkBlue: '000080', darkCyan: '008080', darkGreen: '008000', darkMagenta: '800080',
  darkRed: '800000', darkYellow: '808000', darkGray: '808080', lightGray: 'C0C0C0'
} as const
export type WordHighlightToken = keyof typeof WORD_HIGHLIGHT_PALETTE
export const isWordHighlightToken = (value: unknown): value is WordHighlightToken =>
  typeof value === 'string' && Object.prototype.hasOwnProperty.call(WORD_HIGHLIGHT_PALETTE, value)

/** Display native palette colors as CSS RGB; retain the token only as metadata. */
export const WordHighlight = Highlight.extend({
  addAttributes() {
    return { ...this.parent?.(), wordPalette: { default: null, rendered: false } }
  }
})
