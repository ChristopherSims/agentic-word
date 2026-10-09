/**
 * Safe HTML preview for rich header/footer story models
 * (`isWordStoryRichModel`). Pure and renderer-side: no main-process imports,
 * no DOM writes — returns a fully escaped HTML string the caller can place
 * inside a sandboxed preview surface.
 *
 * Resolution discipline (never silently omits):
 * - Every `wordStoryImage` requires a main/source-owned raster data URI in
 *   `options.media` keyed by its full `sha256:` checksum, with a MIME type
 *   matching the model's declared media type; anything missing or
 *   mismatched throws.
 * - Every paragraph/table `styleId` requires an entry in `options.styles`
 *   when a style presentation map is supplied; without the map the style id
 *   is carried as a `data-style` attribute only (presentation optional,
 *   identity never dropped).
 * - Every `wordNumbering` binding requires a resolved level presentation in
 *   `options.lists` (numFmt + lvlText); markers are computed with bounded
 *   counters. Missing resolutions throw.
 * - Typed fields render their cached display only; instructions are never
 *   shown or re-executed. Unknown node types/marks fail closed.
 *
 * This is a bounded semantic preview, not Word layout parity.
 */
import {
  isWordStoryRichModel, WORD_STORY_IMAGE_NODE, WORD_STORY_TABLE_NODE, type WordStoryImageMediaType
} from '../../shared/word-story-rich'

export interface WordStoryRichPreviewStylePresentation {
  bold?: boolean
  italic?: boolean
  underline?: boolean
  strike?: boolean
  /** `#RGB`/`#RRGGBB`. */
  color?: string
  /** Pixels, 1..512. */
  fontSizePx?: number
  fontFamily?: string
}
export interface WordStoryRichPreviewListLevel {
  /** decimal | lowerLetter | upperLetter | lowerRoman | upperRoman | bullet */
  numFmt: string
  /** e.g. `%1.` — `%N` placeholders reference level counters. */
  lvlText: string
}
export interface WordStoryRichPreviewOptions {
  /** checksum (`sha256:<hex>`) → raster data URI. Required when images are used. */
  media: Record<string, string>
  styles?: Record<string, WordStoryRichPreviewStylePresentation>
  lists?: Record<string, { levels: WordStoryRichPreviewListLevel[] }>
}

const esc = (value: string): string =>
  value.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;').replace(/'/g, '&#39;')

const MEDIA_MIME: Record<WordStoryImageMediaType, string> = {
  'image/png': 'png', 'image/jpeg': 'jpeg', 'image/gif': 'gif', 'image/webp': 'webp'
}
const DATA_URI = /^data:image\/(png|jpeg|gif|webp);base64,([A-Za-z0-9+/]{4})*([A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/

const HIGHLIGHT_COLORS = new Set([
  'yellow', 'green', 'cyan', 'magenta', 'red', 'blue', 'darkYellow', 'darkGreen', 'darkCyan', 'darkMagenta',
  'darkRed', 'darkBlue', 'darkGray', 'lightGray', 'black', 'white'
])
const LANGUAGE_TAG = /^[a-zA-Z]{2,8}(-[a-zA-Z0-9]{1,8}){0,3}$/

/** Bounded, validated CSS declarations for a resolved style presentation. */
function styleCss(presentation: WordStoryRichPreviewStylePresentation): string {
  const css: string[] = []
  if (presentation.bold) css.push('font-weight:bold')
  if (presentation.italic) css.push('font-style:italic')
  if (presentation.underline) css.push('text-decoration:underline')
  if (presentation.strike) css.push('text-decoration:line-through')
  if (presentation.color !== undefined) {
    if (!/^#(?:[a-f0-9]{3}|[a-f0-9]{6})$/i.test(presentation.color)) throw new Error('Unsupported style color')
    css.push(`color:${presentation.color.toLowerCase()}`)
  }
  if (presentation.fontSizePx !== undefined) {
    if (!Number.isInteger(presentation.fontSizePx) || presentation.fontSizePx < 1 || presentation.fontSizePx > 512) {
      throw new Error('Unsupported style font size')
    }
    css.push(`font-size:${presentation.fontSizePx}px`)
  }
  if (presentation.fontFamily !== undefined) {
    const family = presentation.fontFamily
    if (typeof family !== 'string' || !family.length || family.length > 256 ||
      /[<>;"'\\\u0000-\u001F]/.test(family)) throw new Error('Unsupported style font family')
    css.push(`font-family:${family}`)
  }
  return css.join(';')
}

function formatCounter(format: string, value: number): string {
  if (format === 'decimal') return String(value)
  if (format === 'lowerLetter' || format === 'upperLetter') {
    if (value < 1 || value > 702) throw new Error('List counter is out of range')
    let letters = '', remaining = value
    while (remaining > 0) {
      remaining--
      letters = String.fromCharCode(97 + (remaining % 26)) + letters
      remaining = Math.floor(remaining / 26)
    }
    return format === 'upperLetter' ? letters.toUpperCase() : letters
  }
  if (format === 'lowerRoman' || format === 'upperRoman') {
    if (value < 1 || value > 3999) throw new Error('List counter is out of range')
    const table: Array<[number, string]> = [[1000, 'm'], [900, 'cm'], [500, 'd'], [400, 'cd'], [100, 'c'],
      [90, 'xc'], [50, 'l'], [40, 'xl'], [10, 'x'], [9, 'ix'], [5, 'v'], [4, 'iv'], [1, 'i']]
    let roman = '', remaining = value
    for (const [magnitude, glyph] of table) while (remaining >= magnitude) { roman += glyph; remaining -= magnitude }
    return format === 'upperRoman' ? roman.toUpperCase() : roman
  }
  if (format === 'bullet') return ''
  throw new Error(`Unsupported list number format: ${format}`)
}

interface PreviewState {
  options: WordStoryRichPreviewOptions
  counters: Map<string, number>
}

function listMarker(binding: { numId: number; ilvl: number }, state: PreviewState): string {
  const lists = state.options.lists
  const list = lists && lists[String(binding.numId)]
  if (!list) throw new Error(`Missing list resolution for numbering instance ${binding.numId}`)
  const level = list.levels[binding.ilvl]
  if (!level) throw new Error(`Missing list level ${binding.ilvl} for numbering instance ${binding.numId}`)
  if (!/^[%0-9.a-zA-Z)\]-]{0,32}$/.test(level.lvlText)) throw new Error('Unsupported list level text')
  const key = `${binding.numId}:${binding.ilvl}`
  const next = (state.counters.get(key) || 0) + 1
  state.counters.set(key, next)
  if (level.numFmt === 'bullet') return esc(level.lvlText || '•')
  return esc(level.lvlText.replace(/%([1-9])/g, (match, digit) => {
    const depth = Number(digit) - 1
    if (depth > binding.ilvl) return match
    const counter = depth === binding.ilvl ? next : state.counters.get(`${binding.numId}:${depth}`) || 1
    return formatCounter(level.numFmt, counter)
  }))
}

function renderMarks(text: string, marks: Array<Record<string, unknown>> | undefined): string {
  let html = esc(text)
  for (const mark of marks || []) {
    switch (mark.type) {
      case 'bold': html = `<strong>${html}</strong>`; break
      case 'italic': html = `<em>${html}</em>`; break
      case 'underline': html = `<span style="text-decoration:underline">${html}</span>`; break
      case 'strike': html = `<s>${html}</s>`; break
      case 'textStyle': {
        const attrs = (mark.attrs || {}) as Record<string, unknown>
        const presentation: WordStoryRichPreviewStylePresentation = {}
        if (attrs.color !== undefined) presentation.color = String(attrs.color)
        if (attrs.fontSize !== undefined) {
          const match = String(attrs.fontSize).match(/^(\d+(?:\.\d+)?)(pt|px)$/)
          if (!match) throw new Error('Unsupported run font size')
          const points = Number(match[1])
          const px = match[2] === 'px' ? points : Math.round(points * 96 / 72)
          if (px < 1 || px > 512) throw new Error('Unsupported run font size')
          presentation.fontSizePx = px
        }
        if (attrs.fontFamily !== undefined) presentation.fontFamily = String(attrs.fontFamily)
        const css = styleCss(presentation)
        if (css) html = `<span style="${css}">${html}</span>`
        break
      }
      case 'highlight': {
        const color = String((mark.attrs as Record<string, unknown> | undefined)?.color ?? '')
        const css = HIGHLIGHT_COLORS.has(color) ? color
          : /^#[a-f0-9]{6}$/i.test(color) ? color.toLowerCase() : null
        if (!css) throw new Error('Unsupported highlight color')
        html = `<span style="background-color:${css}">${html}</span>`
        break
      }
      case 'wordLanguage': {
        const attrs = (mark.attrs || {}) as Record<string, unknown>
        const latin = attrs.latin
        if (latin !== undefined) {
          if (typeof latin !== 'string' || !LANGUAGE_TAG.test(latin)) throw new Error('Unsupported run language')
          html = `<span lang="${latin}">${html}</span>`
        }
        break
      }
      default:
        throw new Error(`Unsupported story run mark: ${String(mark.type)}`)
    }
  }
  return html
}

function renderInline(content: Array<Record<string, unknown>> | undefined, state: PreviewState): string {
  return (content || []).map(node => {
    if (node.type === 'text') return renderMarks(typeof node.text === 'string' ? node.text : '',
      node.marks as Array<Record<string, unknown>> | undefined)
    if (node.type === 'hardBreak') return '<br/>'
    if (node.type === 'wordField') {
      const attrs = (node.attrs || {}) as Record<string, unknown>
      if (!['page', 'numPages', 'ref', 'toc'].includes(String(attrs.kind))) {
        throw new Error(`Unsupported story field kind: ${String(attrs.kind)}`)
      }
      return `<span class="word-story-field" data-kind="${esc(String(attrs.kind))}">${esc(String(attrs.cached ?? ''))}</span>`
    }
    if (node.type === WORD_STORY_IMAGE_NODE) {
      const spec = node.attrs as { checksum: string; mediaType: WordStoryImageMediaType; width: number; height: number; alt?: string }
      const source = state.options.media[spec.checksum]
      if (!source) throw new Error(`Missing media resolution for image ${spec.checksum.slice(0, 23)}…`)
      const match = source.match(DATA_URI)
      if (!match || match[1] !== MEDIA_MIME[spec.mediaType]) {
        throw new Error('Image media resolution is not a matching raster data URI')
      }
      const alt = spec.alt ? ` alt="${esc(spec.alt)}"` : ' alt=""'
      return `<img${alt} width="${spec.width}" height="${spec.height}" src="${source}"/>`
    }
    throw new Error(`Unsupported story inline node: ${String(node.type)}`)
  }).join('')
}

function renderParagraph(block: Record<string, unknown>, state: PreviewState): string {
  const attrs = (block.attrs || {}) as Record<string, unknown>
  const css: string[] = []
  let dataset = ''
  if (attrs.styleId != null) {
    const presentation = state.options.styles?.[attrs.styleId as string]
    if (state.options.styles && !presentation) {
      throw new Error(`Missing style resolution for "${String(attrs.styleId)}"`)
    }
    if (presentation) {
      const resolved = styleCss(presentation)
      if (resolved) css.push(resolved)
    }
    dataset = ` data-style="${esc(String(attrs.styleId))}"`
  }
  if (attrs.textAlign != null) css.push(`text-align:${String(attrs.textAlign)}`)
  let marker = ''
  if (attrs.wordNumbering != null) {
    const binding = attrs.wordNumbering as { numId: number; ilvl: number }
    marker = `<span class="word-story-list-marker">${listMarker(binding, state)}</span> `
    css.push(`margin-left:${(binding.ilvl + 1) * 24}px`)
  }
  const style = css.length ? ` style="${css.filter(Boolean).join(';')}"` : ''
  return `<p${style}${dataset}>${marker}${renderInline(block.content as Array<Record<string, unknown>> | undefined, state)}</p>`
}

function renderTable(block: Record<string, unknown>, state: PreviewState): string {
  const attrs = (block.attrs || {}) as Record<string, unknown>
  let dataset = ''
  if (attrs.styleId != null) {
    if (state.options.styles && !state.options.styles[attrs.styleId as string]) {
      throw new Error(`Missing style resolution for "${String(attrs.styleId)}"`)
    }
    dataset = ` data-style="${esc(String(attrs.styleId))}"`
  }
  const rows = (block.content || []) as Array<{ content?: Array<Record<string, unknown>> }>
  const body = rows.map(row => '<tr>' + (row.content || []).map(cell => {
    const paragraphs = (cell.content || []) as Array<Record<string, unknown>>
    const inner = paragraphs.length
      ? paragraphs.map(paragraph => renderParagraph(paragraph, state)).join('')
      : '<p></p>'
    return `<td>${inner}</td>`
  }).join('') + '</tr>').join('')
  return `<table${dataset}><tbody>${body}</tbody></table>`
}

/**
 * Render a rich story model to a safe HTML string. Throws on any unresolved
 * image/style/list binding or unsupported content — never omits.
 */
export function renderWordStoryRichPreview(model: unknown, options: WordStoryRichPreviewOptions): string {
  if (!isWordStoryRichModel(model)) throw new Error('Invalid rich Word story model')
  if (!options || typeof options !== 'object' || !options.media || typeof options.media !== 'object') {
    throw new Error('A media resolution map is required')
  }
  for (const [checksum, uri] of Object.entries(options.media)) {
    if (!/^sha256:[a-f0-9]{64}$/.test(checksum) || !DATA_URI.test(uri)) {
      throw new Error('Invalid media resolution entry')
    }
  }
  const state: PreviewState = { options, counters: new Map() }
  const blocks = ((model as Record<string, unknown>).content || []) as Array<Record<string, unknown>>
  const html = blocks.map(block => {
    if (block.type === 'paragraph') return renderParagraph(block, state)
    if (block.type === WORD_STORY_TABLE_NODE) return renderTable(block, state)
    throw new Error(`Unsupported story block: ${String(block.type)}`)
  }).join('')
  return `<div class="word-story-rich-preview">${html || '<p></p>'}</div>`
}
