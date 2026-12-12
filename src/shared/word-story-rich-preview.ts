/**
 * Safe HTML preview for rich header/footer story models
 * (`isWordStoryRichModel`). Pure and shared: no main-process imports,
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
 * - Custom tab stops render as a measured layout: exact fixed-px grid
 *   intervals from the modeled stops plus flex placement of each tab segment
 *   (`word-story-tab-layout.ts`), with `dot`, `hyphen`, `underscore` and
 *   `middleDot` (U+00B7) leaders clipped into their exact gap. The isolated
 *   fit pass verifies the resulting geometry before anything is printed —
 *   including the real middle-dot advance with the loaded fonts — and
 *   ambiguous combinations refuse.
 *
 * This is a bounded semantic preview, not Word layout parity.
 */
import {
  isWordStoryRichModel, WORD_STORY_IMAGE_NODE, WORD_STORY_TABLE_NODE, type WordStoryImageMediaType
} from './word-story-rich'
import type { StoryCellProperties } from './word-story-cells'
import { isWordParagraphFormat, wordFirstLineOffsetTwips, type WordParagraphFormat } from './word-formatting'
import {
  planWordStoryTabLayout, wordStoryTabBarsAttribute, wordStoryTabPx, wordStoryTabStopsAttribute,
  WORD_STORY_TAB_LEADER_GLYPHS,
  type WordStoryTabCell, type WordStoryTabItem, type WordStoryTabLayout
} from './word-story-tab-layout'

export interface WordStoryRichPreviewStylePresentation {
  bold?: boolean
  italic?: boolean
  underline?: boolean
  strike?: boolean
  /** `#RGB`/`#RRGGBB`. */
  color?: string
  /** Pixels, 1..512; fractional sizes retain Word half-point precision. */
  fontSizePx?: number
  fontFamily?: string
  caps?: boolean
  smallCaps?: boolean
  backgroundColor?: string
  verticalAlign?: 'superscript' | 'subscript'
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
  /** Approved by main from exact bounded PAGE/NUMPAGES source instructions. */
  dynamicFields?: Array<'page' | 'numPages'>
  /**
   * Word's default tab interval in twips (`w:defaultTabStop` from
   * `word/settings.xml`), consumed when a tab advances past the modeled stops;
   * the spec default 720 twips applies when omitted.
   */
  defaultTabStopTwips?: number
  /** Main-resolved paragraphs in document order, including table cells. */
  paragraphs?: Array<{
    style: WordStoryRichPreviewStylePresentation
    alignment?: string
    format?: WordParagraphFormat
    marker?: string | null
    listIndent?: { left?: number; hanging?: number }
    suffix?: string
    markerStyle?: WordStoryRichPreviewStylePresentation
    runs?: Array<{ text: string; style: WordStoryRichPreviewStylePresentation }>
  }>
  tables?: Array<{
    borders: Partial<Record<'top' | 'bottom' | 'left' | 'right' | 'insideH' | 'insideV', { style: 'solid' | 'double' | 'dotted' | 'dashed' | 'none'; width: number; color: string }>>
    padding: { top: number; bottom: number; left: number; right: number }
    background?: string
    /**
     * Row-major per-cell overrides resolved from the table style's
     * whole-table cell properties and its conditional regions. Shape must
     * match the block's grid exactly; only the cell's own edges are accepted
     * and an edge present here overrides the table-level mapping for that
     * exact edge. Omitted cells keep the table-level presentation.
     */
    cells?: Array<Array<{
      borders?: Partial<Record<'top' | 'bottom' | 'left' | 'right', { style: 'solid' | 'double' | 'dotted' | 'dashed' | 'none'; width: number; color: string }>>
      background?: string
    }>>
  }>
}

export interface WordStoryPreviewResult {
  version: 1
  storiesIdentity: string
  packageHash: string
  html: string[]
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
const WORD_HIGHLIGHTS: Record<string, string> = {
  yellow: '#ffff00', green: '#00ff00', cyan: '#00ffff', magenta: '#ff00ff', red: '#ff0000', blue: '#0000ff',
  darkYellow: '#808000', darkGreen: '#008000', darkCyan: '#008080', darkMagenta: '#800080',
  darkRed: '#800000', darkBlue: '#000080', darkGray: '#808080', lightGray: '#c0c0c0', black: '#000000', white: '#ffffff'
}
export function wordStoryHighlightColor(value: string): string {
  const color = WORD_HIGHLIGHTS[value]
  if (!color) throw new Error('Unsupported source highlight color')
  return color
}

/** Bounded, validated CSS declarations for a resolved style presentation. */
function styleCss(presentation: WordStoryRichPreviewStylePresentation): string {
  const css: string[] = []
  if (presentation.bold !== undefined) css.push(`font-weight:${presentation.bold ? 'bold' : 'normal'}`)
  if (presentation.italic !== undefined) css.push(`font-style:${presentation.italic ? 'italic' : 'normal'}`)
  const decorations = [presentation.underline && 'underline', presentation.strike && 'line-through'].filter(Boolean)
  if (decorations.length) css.push(`text-decoration:${decorations.join(' ')}`)
  if (presentation.color !== undefined) {
    if (!/^#(?:[a-f0-9]{3}|[a-f0-9]{6})$/i.test(presentation.color)) throw new Error('Unsupported style color')
    css.push(`color:${presentation.color.toLowerCase()}`)
  }
  if (presentation.fontSizePx !== undefined) {
    if (!Number.isFinite(presentation.fontSizePx) || presentation.fontSizePx < 1 || presentation.fontSizePx > 512) {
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
  if (presentation.caps !== undefined) css.push(`text-transform:${presentation.caps ? 'uppercase' : 'none'}`)
  if (presentation.smallCaps !== undefined) css.push(`font-variant:${presentation.smallCaps ? 'small-caps' : 'normal'}`)
  if (presentation.backgroundColor !== undefined) {
    if (!/^#[a-f0-9]{6}$/i.test(presentation.backgroundColor)) throw new Error('Unsupported style background')
    css.push(`background-color:${presentation.backgroundColor}`)
  }
  if (presentation.verticalAlign !== undefined) {
    if (!['superscript', 'subscript'].includes(presentation.verticalAlign)) throw new Error('Unsupported run vertical alignment')
    css.push(`vertical-align:${presentation.verticalAlign === 'superscript' ? 'super' : 'sub'};font-size:smaller`)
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
  paragraphIndex: number
  runs?: Array<{ text: string; style: WordStoryRichPreviewStylePresentation }>
  runIndex: number
  runOffset: number
  tableIndex: number
}

function renderResolvedText(value: string, marks: Array<Record<string, unknown>> | undefined, state: PreviewState): string {
  if (!state.runs) return renderMarks(value, marks)
  let result = '', offset = 0
  while (offset < value.length) {
    const run = state.runs[state.runIndex]
    if (!run) throw new Error('Missing source story run presentation')
    const length = Math.min(run.text.length - state.runOffset, value.length - offset)
    const chunk = value.slice(offset, offset + length)
    if (!length || run.text.slice(state.runOffset, state.runOffset + length) !== chunk) throw new Error('Source story run text changed')
    const css = styleCss(run.style)
    result += `<span${css ? ` style="${css}"` : ''}>${renderMarks(chunk, marks)}</span>`
    offset += length; state.runOffset += length
    if (state.runOffset === run.text.length) { state.runIndex++; state.runOffset = 0 }
  }
  return result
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
          const px = match[2] === 'px' ? points : points * 96 / 72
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
        const css = HIGHLIGHT_COLORS.has(color) ? (/^dark|Gray$/.test(color) ? wordStoryHighlightColor(color) : color)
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

/**
 * One rendered inline piece. Tab characters become explicit `tab` markers so
 * the paragraph body can be split into tab segments without re-parsing HTML.
 * `render` re-renders a sub-range of the piece's own text with the same marks
 * and resolved run style (used to split a decimal-aligned segment).
 */
interface InlinePiece {
  html: string
  text: string
  tab?: true
  /** A hard line break: it ends the current measured line of the paragraph. */
  line?: true
  render?: (from: number, to: number) => string
}

/** A tab segment: rendered HTML, its plain text and whether it is pure text. */
interface TabSegment {
  html: string
  text: string
  textOnly: boolean
  /** Split the segment HTML at a plain-text offset; null when it is not pure text. */
  split: ((offset: number) => { head: string; tail: string }) | null
}

function collectTextPieces(value: string, marks: Array<Record<string, unknown>> | undefined,
  state: PreviewState, push: (piece: InlinePiece) => void): void {
  const emit = (part: string, wrap: (text: string) => string): void => {
    if (part) push({ html: wrap(part), text: part, render: (from, to) => wrap(part.slice(from, to)) })
  }
  /** Emit the text around each tab character as a piece plus a tab marker. */
  const emitText = (text: string, wrap: (value: string) => string): void => {
    const parts = text.split('\t')
    for (let index = 0; index < parts.length; index++) {
      if (index) push({ html: '', text: '', tab: true })
      emit(parts[index], wrap)
    }
  }
  if (!state.runs) {
    emitText(value, text => renderMarks(text, marks))
    return
  }
  let offset = 0
  while (offset < value.length) {
    const run = state.runs[state.runIndex]
    if (!run) throw new Error('Missing source story run presentation')
    const length = Math.min(run.text.length - state.runOffset, value.length - offset)
    const chunk = value.slice(offset, offset + length)
    if (!length || run.text.slice(state.runOffset, state.runOffset + length) !== chunk) throw new Error('Source story run text changed')
    const css = styleCss(run.style)
    const wrap = (text: string): string => `<span${css ? ` style="${css}"` : ''}>${renderMarks(text, marks)}</span>`
    emitText(chunk, wrap)
    offset += length; state.runOffset += length
    if (state.runOffset === run.text.length) { state.runIndex++; state.runOffset = 0 }
  }
}

function collectInlinePieces(content: Array<Record<string, unknown>> | undefined, state: PreviewState):
  { pieces: InlinePiece[]; breaks: number } {
  const pieces: InlinePiece[] = []
  let breaks = 0
  const push = (piece: InlinePiece): void => { pieces.push(piece) }
  for (const node of content || []) {
    if (node.type === 'text') {
      collectTextPieces(typeof node.text === 'string' ? node.text : '',
        node.marks as Array<Record<string, unknown>> | undefined, state, push)
      continue
    }
    if (node.type === 'hardBreak') {
      breaks++
      renderResolvedText('\n', undefined, state)
      push({ html: '<br/>', text: '', line: true })
      continue
    }
    if (node.type === 'wordField') {
      const attrs = (node.attrs || {}) as Record<string, unknown>
      if (!['page', 'numPages', 'ref', 'toc'].includes(String(attrs.kind))) {
        throw new Error(`Unsupported story field kind: ${String(attrs.kind)}`)
      }
      const cached = String(attrs.cached ?? '')
      const dynamic = state.options.dynamicFields?.includes(attrs.kind as 'page' | 'numPages')
        ? ` data-word-page-dynamic="true"${attrs.numberFormat ? ` data-word-page-number-format="${esc(String(attrs.numberFormat))}"` : ''}` : ''
      const field = (text: string): string =>
        `<span class="word-story-field" data-kind="${esc(String(attrs.kind))}"${dynamic}>${text}</span>`
      if (dynamic && /[\t\n]/.test(cached)) throw new Error('Structured dynamic page-field caches are not modeled')
      if (!/[\t\n]/.test(cached)) {
        push({ html: field(renderResolvedText(cached, undefined, state)), text: cached })
        continue
      }
      // A cached field result may carry tab characters (Word writes them for TOC
      // entries): they are tab characters of the line, so they split the
      // paragraph exactly like run tabs do. Each tab is consumed from the source
      // run text so the source correspondence stays exact, and the field's own
      // display text is never plain text, so decimal alignment inside it refuses.
      const parts = cached.split(/([\t\n])/)
      for (const part of parts) {
        if (part === '\t') {
          push({ html: '', text: '', tab: true })
          renderResolvedText('\t', undefined, state)
        } else if (part === '\n') {
          breaks++
          renderResolvedText('\n', undefined, state)
          push({ html: '<br/>', text: '', line: true })
        } else if (part) push({ html: field(renderResolvedText(part, undefined, state)), text: part })
      }
      continue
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
      push({ html: `<img${alt} width="${spec.width}" height="${spec.height}" style="width:${spec.width}px;height:${spec.height}px;max-width:none" src="${source}"/>`,
        text: '' })
      continue
    }
    throw new Error(`Unsupported story inline node: ${String(node.type)}`)
  }
  return { pieces, breaks }
}

/** Split collected pieces into tab segments (one per modeled tab character). */
function splitTabSegments(pieces: InlinePiece[]): TabSegment[] {
  const segments: Array<{ pieces: InlinePiece[] }> = [{ pieces: [] }]
  for (const piece of pieces) {
    if (piece.tab) segments.push({ pieces: [] })
    else segments[segments.length - 1].pieces.push(piece)
  }
  return segments.map(segment => {
    const textOnly = segment.pieces.every(piece => !!piece.render)
    const html = segment.pieces.map(piece => piece.html).join('')
    const text = segment.pieces.map(piece => piece.text).join('')
    const split = textOnly ? (offset: number) => {
      let consumed = 0, head = '', tail = ''
      for (const piece of segment.pieces) {
        const end = consumed + piece.text.length
        if (end <= offset) head += piece.html
        else if (consumed >= offset) tail += piece.html
        else {
          head += piece.render!(0, offset - consumed)
          tail += piece.render!(offset - consumed, piece.text.length)
        }
        consumed = end
      }
      return { head, tail }
    } : null
    return { html, text, textOnly, split }
  })
}

/** One interval of a measured tabbed line: fixed-px column, head/leader/tail. */
function renderTabCell(cell: WordStoryTabCell, index: number, segments: TabSegment[], rtl: boolean):
  { html: string; spans: number } {
  const part = (item: WordStoryTabItem): string => {
    const segment = segments[item.segment]
    if (!segment) throw new Error('Missing source story tab segment')
    if (item.offset === undefined) return segment.html
    if (!segment.split) throw new Error('Word story decimal tab alignment requires plain text')
    const halves = segment.split(item.offset)
    return item.part === 'head' ? halves.head : halves.tail
  }
  // Items keep their document order inside the interval: text anchored at the
  // interval start, then the leader filling the exact gap, then text anchored
  // at the interval end. `margin-inline-start:auto` pins the latter to the
  // interval's trailing edge (the stop) and a center stop then shifts it half
  // its own width so its center sits on the stop.
  const span = (item: WordStoryTabItem): string => {
    const html = part(item)
    if (!html) return ''
    const atEnd = item.anchor === 'end' || item.anchor === 'decimal-head' || item.anchor === 'center'
    const placement = item.anchor === 'center'
      ? `;margin-inline-start:auto;transform:translateX(${rtl ? '-' : ''}50%)`
      : atEnd ? ';margin-inline-start:auto' : ''
    const style = item.wrappable
      ? `flex:0 1 auto;min-width:0;white-space:pre-wrap;overflow-wrap:break-word` +
        (item.anchor === 'end' ? ';text-align:end;margin-inline-start:auto' : placement)
      : `flex:0 0 auto${placement}`
    return `<span class="word-story-tab-text" data-word-tab-segment="${item.segment}"` +
      ` data-word-tab-anchor="${item.anchor}" data-word-tab-stop="${wordStoryTabPx(item.position)}"` +
      (item.wrappable ? ' data-word-tab-wrappable="true"' : '') +
      ` style="${style}">${html}</span>`
  }
  const atStart = (item: WordStoryTabItem): boolean => item.anchor === 'start' || item.anchor === 'decimal-tail'
  const leaderFlex = cell.wrappable ? 'flex:1 1 0px' : 'flex:1 1 auto'
  const leader = cell.leader ? `<span class="word-story-tab-leader" data-word-tab-leader="${cell.leader}"` +
    ` style="${leaderFlex};min-width:0;overflow:hidden;white-space:nowrap">` +
    WORD_STORY_TAB_LEADER_GLYPHS[cell.leader].repeat(cell.leaderGlyphs) + '</span>' : ''
  const head = cell.items.filter(atStart).map(span).filter(Boolean)
  const tail = cell.items.filter(item => !atStart(item)).map(span).filter(Boolean)
  const bounds = ` data-word-tab-start="${wordStoryTabPx(cell.start)}"` +
    (cell.end === null ? '' : ` data-word-tab-end="${wordStoryTabPx(cell.end)}"`)
  const cellWhiteSpace = cell.wrappable ? 'white-space:pre-wrap;overflow-wrap:break-word' : 'white-space:nowrap'
  return {
    spans: head.length + tail.length,
    html: `<span class="word-story-tab-cell" data-word-tab-cell="${index}"${bounds}` +
      ` style="grid-column:${index + 1};display:flex;align-items:baseline;${cellWhiteSpace};min-width:0">` +
      `${[...head, leader, ...tail].filter(Boolean).join('')}</span>`
  }
}

/**
 * Render one measured tabbed line. The geometry is exactly the modeled stops:
 * fixed-px grid intervals from the line's leading content edge, with each tab
 * segment anchored at its stop, leaders clipped into the exact gap and bar
 * stops drawn as deterministic 1px rules. The isolated fit pass verifies the
 * result, and `data-word-tab-spans` declares how many placements it must find
 * so a broken contract can never verify vacuously.
 */
function renderTabLine(layout: WordStoryTabLayout, segments: TabSegment[], options: {
  rtl: boolean
  indentPx: number
}): string {
  const wrappableLine = layout.cells.some(cell => cell.wrappable)
  const columns = layout.cells.map(cell => cell.end === null
    ? (cell.wrappable ? 'minmax(0,auto)' : 'auto')
    : `${wordStoryTabPx(cell.end - cell.start)}px`)
  // The line spans the paragraph's full content width: modeled stops (and bar
  // rules) are absolute positions from the leading content edge, so nothing
  // about the paragraph's alignment may shrink or offset the line box.
  const style = ['display:grid', `grid-template-columns:${columns.join(' ')}`, 'align-items:baseline',
    'white-space:nowrap', 'position:relative',
    wrappableLine ? 'max-width:100%' : '',
    options.indentPx ? `margin-inline-start:${wordStoryTabPx(options.indentPx)}px` : '',
    options.rtl ? 'direction:rtl' : ''].filter(Boolean).join(';')
  const cells = layout.cells.map((cell, index) => renderTabCell(cell, index, segments, options.rtl))
  // A bar stop is a rule drawn at the modeled position; it never consumes a
  // tab character, so the rules tile the line independently of the grid.
  const bars = layout.bars.map(bar => `<span class="word-story-tab-bar" data-word-tab-bar="${wordStoryTabPx(bar.position)}"` +
    ` style="position:absolute;${options.rtl ? 'right' : 'left'}:${wordStoryTabPx(bar.position)}px;` +
    'top:0;bottom:0;width:1px;background-color:currentColor"></span>').join('')
  // A div would implicitly close the enclosing paragraph and lose its indentation.
  return `<span class="word-story-tab-line" style="${style}"` +
    ` data-word-tab-stops="${esc(wordStoryTabStopsAttribute(layout))}"` +
    ` data-word-tab-spans="${cells.reduce((total, cell) => total + cell.spans, 0)}"` +
    (layout.bars.length ? ` data-word-tab-bars="${wordStoryTabBarsAttribute(layout.bars)}"` : '') +
    (layout.defaultInterval !== undefined ? ` data-word-tab-default-interval="${wordStoryTabPx(layout.defaultInterval)}"` : '') +
    (options.rtl ? ' data-word-tab-rtl="true"' : '') +
    `>${cells.map(cell => cell.html).join('')}${bars}</span>`
}

function renderParagraph(block: Record<string, unknown>, state: PreviewState): string {
  const attrs = (block.attrs || {}) as Record<string, unknown>
  const css: string[] = []
  const resolved = state.options.paragraphs?.[state.paragraphIndex++]
  if (state.options.paragraphs && !resolved) throw new Error('Missing source paragraph presentation')
  if (resolved) css.push(styleCss(resolved.style))
  state.runs = resolved?.runs; state.runIndex = 0; state.runOffset = 0
  let dataset = ''
  if (attrs.styleId != null) {
    const presentation = state.options.styles?.[attrs.styleId as string]
    if (!resolved && state.options.styles && !presentation) {
      throw new Error(`Missing style resolution for "${String(attrs.styleId)}"`)
    }
    if (!resolved && presentation) {
      const resolved = styleCss(presentation)
      if (resolved) css.push(resolved)
    }
    dataset = ` data-style="${esc(String(attrs.styleId))}"`
  }
  const alignment = attrs.textAlign ?? resolved?.alignment
  if (alignment != null && !['left', 'right', 'center', 'justify'].includes(String(alignment))) {
    throw new Error('Unsupported story alignment')
  }
  const format = resolved?.format ?? attrs.wordParagraphFormat
  const typed = format as WordParagraphFormat | null | undefined
  if (format != null && (!isWordParagraphFormat(format) || format.tabs?.some(stop => stop.leader === 'heavy'))) throw new Error('Invalid story paragraph formatting')
  const px = (value: number) => value / 15
  // Spacing applies identically to plain and measured paragraphs; block
  // indents are emitted once the path is known, because a measured hanging
  // indent moves the paragraph's start edge (see below).
  if (typed) {
    if (typed.before !== undefined) css.push(`margin-top:${px(typed.before)}px`)
    if (typed.after !== undefined) css.push(`margin-bottom:${px(typed.after)}px`)
    if (typed.line !== undefined) {
      if (typed.lineRule === 'atLeast') css.push(`line-height:max(1em,${px(typed.line)}px)`)
      else css.push(`line-height:${typed.lineRule === 'exact' ? `${px(typed.line)}px` : typed.line / 240}`)
    }
    if (typed.keepLines) css.push('break-inside:avoid')
  }
  const { pieces } = collectInlinePieces(block.content as Array<Record<string, unknown>> | undefined, state)
  // Hard line breaks split the paragraph into lines; Word restarts the tab
  // stop sequence at every line start, so each line plans its own layout.
  const lines: InlinePiece[][] = [[]]
  for (const piece of pieces) {
    if (piece.line) lines.push([])
    else lines[lines.length - 1].push(piece)
  }
  const lineSegments = lines.map(splitTabSegments)
  const rtl = !!typed?.bidi
  // Word models `hanging` as a NEGATIVE first-line offset from the block
  // indent (the first line is outdented), while `firstLine` is a positive
  // offset; the two are mutually exclusive. Following lines sit at the block
  // indent itself, never a hanging amount past it.
  const firstLineOffset = wordFirstLineOffsetTwips(typed)
  const blockStartTwips = rtl ? (typed?.right ?? 0) : (typed?.left ?? 0)
  // Modeled tab stops are margin-relative in Word; a line's text origin is
  // the block indent plus its own first-line offset, so the stops a line
  // consumes are those past its origin, re-expressed relative to it. A stop
  // behind the origin is skipped exactly like a stop the text has already
  // passed in Word.
  const leaderFontSize = resolved?.style.fontSizePx === undefined ? {} : { leaderFontSizePx: resolved.style.fontSizePx }
  const layouts = lineSegments.map((segments, lineIndex) => {
    const origin = blockStartTwips + (lineIndex === 0 ? firstLineOffset : 0)
    const stops = (typed?.tabs ?? []).flatMap(stop => {
      // Heavy solid rules are supported only by the bounded body-tab path.
      if (stop.leader === 'heavy') throw new Error('Unsupported Word story tab leader')
      if (stop.position < origin) {
        // A bar rule behind the text origin would draw in the margin, which
        // this renderer does not own; a consumed stop behind the origin is
        // skipped exactly like a stop the text has already passed in Word.
        if (stop.alignment === 'bar') throw new Error('Word story bar tab rule precedes the indented text origin')
        return []
      }
      return [{ ...stop, position: stop.position - origin, leader: stop.leader }]
    })
    return planWordStoryTabLayout({
      stops,
      segments: segments.map(segment => ({ text: segment.text, textOnly: segment.textOnly })),
      ...(state.options.defaultTabStopTwips === undefined ? {} : { defaultTabStopTwips: state.options.defaultTabStopTwips }),
      ...leaderFontSize
    })
  })
  const measured = layouts.some(layout => layout !== null)
  // The plain path expresses the first-line offset with `text-indent`, which
  // may start outside the paragraph box. Measured lines are positioned one by
  // one and the print fit gate refuses any line box that leaves the paragraph
  // box, so a hanging outdent is carried by the paragraph's start margin and
  // each line then carries only its own remainder.
  const outdent = measured ? Math.min(0, firstLineOffset) : 0
  if (typed?.left !== undefined || (!rtl && outdent)) css.push(`margin-left:${px((typed?.left ?? 0) + (rtl ? 0 : outdent))}px`)
  if (typed?.right !== undefined || (rtl && outdent)) css.push(`margin-right:${px((typed?.right ?? 0) + (rtl ? outdent : 0))}px`)
  if (measured) {
    // A measured line is placed from exact margin-relative stop offsets, so
    // indents (block margins plus per-line first-line/hanging offsets) and
    // left/center/right alignment compose without moving the stops; the fit
    // pass verifies the exact geometry of every line.
    if (resolved?.marker != null || (!resolved && attrs.wordNumbering != null)) {
      throw new Error('List markers in a tabbed Word story paragraph require measured marker geometry')
    }
    if (String(alignment ?? 'left') === 'justify') {
      throw new Error('Justified tabbed Word story paragraphs require measured justification')
    }
    if (state.runs && (state.runIndex !== state.runs.length || state.runOffset)) throw new Error('Extra source story run text')
    const alignItems = alignment == null || String(alignment) === 'left' ? 'flex-start'
      : String(alignment) === 'center' ? 'center' : 'flex-end'
    const pCss = [...css, 'display:flex', 'flex-direction:column', `align-items:${alignItems}`,
      rtl ? 'direction:rtl' : ''].filter(Boolean).join(';')
    const body = lines.map((line, lineIndex) => {
      const layout = layouts[lineIndex]
      // Word: the first line carries the signed first-line offset, every
      // following line starts at the block indent; the block start margin
      // already moved by any outdent.
      const indentTwips = (lineIndex === 0 ? firstLineOffset : 0) - outdent
      if (layout) return renderTabLine(layout, lineSegments[lineIndex], { rtl, indentPx: px(indentTwips) })
      const indent = indentTwips ? ` style="margin-inline-start:${wordStoryTabPx(px(indentTwips))}px"` : ''
      const html = lineSegments[lineIndex].map(segment => segment.html).join('')
      return `<span${indent}>${html || '<br/>'}</span>`
    }).join('')
    return `<p style="${pCss}"${dataset}>${body}</p>`
  }
  if (alignment != null) css.push(`text-align:${alignment}`)
  if (typed) {
    if (typed.firstLine !== undefined || typed.hanging !== undefined) css.push(`text-indent:${px(firstLineOffset)}px`)
    if (typed.bidi) css.push('direction:rtl')
  }
  const segments = splitTabSegments(pieces)
  let marker = ''
  if (resolved?.marker != null) {
    const tab = (resolved.suffix ?? 'tab') === 'tab'
    const markerCss = [resolved.markerStyle ? styleCss(resolved.markerStyle) : '',
      tab ? `display:inline-block;min-width:${(resolved.listIndent?.hanging ?? 360) / 15}px;text-indent:0` : ''].filter(Boolean).join(';')
    marker = `<span class="word-story-list-marker"${markerCss ? ` style="${markerCss}"` : ''}>${esc(resolved.marker)}</span>${resolved.suffix === 'space' ? ' ' : ''}`
    if (resolved.listIndent?.left !== undefined && (format as WordParagraphFormat | undefined)?.left === undefined) {
      css.push(`margin-left:${resolved.listIndent.left / 15}px`)
    }
    if (resolved.listIndent?.hanging !== undefined && (format as WordParagraphFormat | undefined)?.hanging === undefined) {
      css.push(`text-indent:${-resolved.listIndent.hanging / 15}px`)
    }
  } else if (!resolved && attrs.wordNumbering != null) {
    const binding = attrs.wordNumbering as { numId: number; ilvl: number }
    marker = `<span class="word-story-list-marker">${listMarker(binding, state)}</span> `
    css.push(`margin-left:${(binding.ilvl + 1) * 24}px`)
  }
  const style = css.length ? ` style="${css.filter(Boolean).join(';')}"` : ''
  const inline = segments.map(segment => segment.html).join('')
  if (state.runs && (state.runIndex !== state.runs.length || state.runOffset)) throw new Error('Extra source story run text')
  return `<p${style}${dataset}>${marker}${inline}</p>`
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
  const presentation = state.options.tables?.[state.tableIndex++]
  if (state.options.tables && !presentation) throw new Error('Missing source table presentation')
  const overrides = presentation?.cells
  if (overrides && (overrides.length !== rows.length ||
    overrides.some((row, index) => row.length !== (rows[index].content?.length ?? 0)))) {
    throw new Error('Source table cell presentations do not match the table grid')
  }
  const borderCss = (edge: string, border: { style: string; width: number; color: string }): string => {
    if (!['solid', 'double', 'dotted', 'dashed', 'none'].includes(border.style) || !Number.isFinite(border.width) ||
      border.width < 0 || border.width > 32 || !/^#[a-f0-9]{6}$/i.test(border.color)) throw new Error('Invalid source table border')
    return `border-${edge}:${border.width}px ${border.style} ${border.color}`
  }
  const body = rows.map((row, rowIndex) => {
    let column = 0
    return '<tr>' + (row.content || []).map((cell, cellIndex) => {
    const properties = cell.attrs as StoryCellProperties | undefined
    const start = column
    column += properties?.colSpan ?? 1
    const paragraphs = (cell.content || []) as Array<Record<string, unknown>>
    const inner = paragraphs.length
      ? paragraphs.map(paragraph => renderParagraph(paragraph, state)).join('')
      : '<p></p>'
    if (properties?.verticalMerge === 'continue') return ''
    let rowSpan = 1
    if (properties?.verticalMerge === 'restart') {
      for (let next = rowIndex + 1; next < rows.length; next++) {
        let at = 0
        const below = (rows[next].content ?? []).find(candidate => {
          const found = at === start
          at += ((candidate.attrs as StoryCellProperties | undefined)?.colSpan ?? 1)
          return found
        })
        if ((below?.attrs as StoryCellProperties | undefined)?.verticalMerge !== 'continue') break
        rowSpan++
      }
    }
    const css: string[] = []
    if (presentation) {
      css.push('border:none')
      const edges: Partial<Record<'top' | 'bottom' | 'left' | 'right', { style: string; width: number; color: string }>> = {}
      for (const [edge, position] of [['top', rowIndex === 0 ? 'top' : 'insideH'], ['bottom', rowIndex === rows.length - 1 ? 'bottom' : 'insideH'],
        ['left', cellIndex === 0 ? 'left' : 'insideV'], ['right', cellIndex === (row.content?.length ?? 0) - 1 ? 'right' : 'insideV']] as const) {
        const border = presentation.borders[position]
        if (border) edges[edge] = border
      }
      for (const [edge, border] of Object.entries(overrides?.[rowIndex][cellIndex]?.borders ?? {})) {
        edges[edge as keyof typeof edges] = border
      }
      for (const [edge, border] of Object.entries(edges)) css.push(borderCss(edge, border))
      for (const [edge, value] of Object.entries(presentation.padding)) {
        if (!['top', 'bottom', 'left', 'right'].includes(edge) || !Number.isFinite(value) || value < 0 || value > 1000) throw new Error('Invalid source table padding')
        css.push(`padding-${edge}:${value}px`)
      }
      const background = overrides?.[rowIndex][cellIndex]?.background ?? presentation.background
      if (background) {
        if (!/^#[a-f0-9]{6}$/i.test(background)) throw new Error('Invalid source table background')
        css.push(`background-color:${background}`)
      }
    }
    if (properties?.shading) css.push(`background-color:${properties.shading.fill === 'auto' ? 'transparent' : properties.shading.fill}`)
    for (const [edge, border] of Object.entries(properties?.borders ?? {})) {
      const style = border!.style === 'single' ? 'solid' : ['none', 'nil'].includes(border!.style) ? 'none' : border!.style
      css.push(`border-${edge}:${border!.size / 6}px ${style} ${border!.color === 'auto' ? 'currentColor' : border!.color}`)
    }
    return `<td${properties?.colSpan ? ` colspan="${properties.colSpan}"` : ''}${rowSpan > 1 ? ` rowspan="${rowSpan}"` : ''}${css.length ? ` style="${css.join(';')}"` : ''}>${inner}</td>`
  }).join('') + '</tr>' }).join('')
  return `<table${dataset}${presentation ? ' style="border-collapse:collapse;border:none;width:auto"' : ''}><tbody>${body}</tbody></table>`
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
  const state: PreviewState = { options, counters: new Map(), paragraphIndex: 0, runIndex: 0, runOffset: 0, tableIndex: 0 }
  const blocks = ((model as Record<string, unknown>).content || []) as Array<Record<string, unknown>>
  const html = blocks.map(block => {
    if (block.type === 'paragraph') return renderParagraph(block, state)
    if (block.type === WORD_STORY_TABLE_NODE) return renderTable(block, state)
    throw new Error(`Unsupported story block: ${String(block.type)}`)
  }).join('')
  if (options.paragraphs && state.paragraphIndex !== options.paragraphs.length) throw new Error('Extra source paragraph presentations')
  if (options.tables && state.tableIndex !== options.tables.length) throw new Error('Extra source table presentations')
  return `<div class="word-story-rich-preview">${html || '<p></p>'}</div>`
}
