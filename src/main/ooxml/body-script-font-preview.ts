import type { OoxmlZipPart } from '../ooxml-zip'
import { readStyleCatalog } from './styles'
import { readTheme } from './theme'
import { resolveEffectiveRunProperties } from './style-resolution'
import { splitWordScriptRuns, isComplexScript, isRtlScript } from './script-font-selection'
import { children, escapeXml, find, name, parseXml, raw, text, attribute, type XmlNode } from './xml'

/** Main-owned, display-only fonts. Exact text correspondence, never HTML authority. */
export interface ScriptFontPreviewOptions {
  /**
   * Story part XML that the run-property ranges refer to. Defaults to
   * `word/document.xml`; note bodies pass their own `word/footnotes.xml` /
   * `word/endnotes.xml` so the ranges stay in the part they were read from.
   */
  sourceXml?: string
  /** Extra run payload elements this story models (note body marks). */
  runPayload?: readonly string[]
  /** Extra paragraph-level children this story models. */
  blockPayload?: readonly string[]
}

export function createBodyScriptFontPreview(parts: OoxmlZipPart[], options?: ScriptFontPreviewOptions):
  (source: XmlNode, rendered: XmlNode, styleId: string | null) => Array<{ at: number; remove: number; value: string }> {
  const theme = readTheme(parts)
  if (!theme || ![theme.fonts.major, theme.fonts.minor].some(font => font?.supplemental)) return () => []
  const catalog = readStyleCatalog(parts)
  if (!catalog) throw new Error('Script font preview requires captured style defaults')
  const sourceXml = options?.sourceXml ?? parts.find(part => part.name === 'word/document.xml')!.data.toString()
  const runPayload = ['w:rPr', 'w:t', 'w:br', 'w:tab', 'w:footnoteReference', 'w:endnoteReference', 'w:commentReference',
    ...(options?.runPayload ?? [])]
  const blockPayload = ['w:pPr', 'w:r', 'w:bookmarkStart', 'w:bookmarkEnd', 'w:commentRangeStart', 'w:commentRangeEnd',
    ...(options?.blockPayload ?? [])]
  return (source, rendered, styleId) => {
  if (!find(source, 'w:t').length) return []
  if (children(source).some(node => node.type !== 'text' && !blockPayload.includes(name(node)))) {
    throw new Error('Unmodeled body run structure for script-font preview')
  }
  const spans: Array<{ text: string; css: string }> = []
  for (const run of children(source).filter(node => name(node) === 'w:r')) {
    if (children(run).some(node => node.type !== 'text' && !runPayload.includes(name(node)))) {
      throw new Error('Unmodeled body inline content for script-font preview')
    }
    // A run with no text payload (note body mark, tab, break) contributes no
    // segment, so its character style has nothing to resolve positionally.
    if (!children(run).some(node => name(node) === 'w:t')) continue
    const properties = children(run).find(node => name(node) === 'w:rPr')
    if (properties && children(properties).some(node => name(node) === 'w:rStyle')) throw new Error('Character-style script fonts require positional resolution')
    const directRunProperties = properties ? raw(sourceXml, properties) : undefined
    const base = resolveEffectiveRunProperties(parts, { catalog, theme, styleId, directRunProperties })
    for (const segment of splitWordScriptRuns(children(run).filter(node => name(node) === 'w:t').map(text).join(''), base.eastAsianLanguage)) {
      const effective = resolveEffectiveRunProperties(parts, { catalog, theme, styleId, directRunProperties,
        script: segment.script, ascii: segment.ascii })
      const css = [
        effective.fontFamily ? `font-family:${JSON.stringify(effective.fontFamily)}` : '',
        effective.fontSize ? `font-size:${effective.fontSize / 2}pt` : '',
        effective.bold !== undefined ? `font-weight:${effective.bold ? 'bold' : 'normal'}` : '',
        effective.italic !== undefined ? `font-style:${effective.italic ? 'italic' : 'normal'}` : '',
        // RTL segments get explicit bidi isolation so the source cluster order
        // survives neighbouring runs of the opposite direction; complex-script
        // segments pin the deterministic shaping features Word always applies
        // (ligatures, contextual alternates, kerning).
        isRtlScript(segment.script) ? 'direction:rtl;unicode-bidi:isolate' : '',
        isComplexScript(segment.script) ? 'font-kerning:normal;font-feature-settings:"liga" 1,"clig" 1,"calt" 1' : ''
      ].filter(Boolean).join(';')
      spans.push({ text: segment.text, css })
    }
  }
  const nodes: XmlNode[] = []
  const collect = (node: XmlNode) => {
    if (node.type === 'text') nodes.push(node)
    else if (!['footnote-reference', 'endnote-reference'].includes('name' in node ? node.name : '')) children(node).forEach(collect)
  }
  collect(rendered)
  if (nodes.map(text).join('') !== spans.map(span => span.text).join('')) throw new Error('Body script-font text correspondence changed')
  const edits: Array<{ at: number; remove: number; value: string }> = []
  let index = 0, offset = 0
  for (const node of nodes) {
    let remaining = text(node), value = ''
    while (remaining.length) {
      const span = spans[index]
      if (!span) throw new Error('Missing source script-font segment')
      const count = Math.min(remaining.length, span.text.length - offset)
      if (!count) throw new Error('Empty source script-font segment')
      const piece = escapeXml(remaining.slice(0, count))
      value += span.css ? `<span style="${escapeXml(span.css)}">${piece}</span>` : piece
      remaining = remaining.slice(count); offset += count
      if (offset === span.text.length) { index++; offset = 0 }
    }
    if (node.startIndex == null || node.endIndex == null) throw new Error('Missing source script-font HTML range')
    edits.push({ at: node.startIndex, remove: node.endIndex - node.startIndex + 1, value })
  }
  return edits
  }
}

/**
 * Note-body preview factory. Identical machinery to the body preview, but the
 * run-property ranges resolve inside the note part itself and the note body
 * mark (`w:footnoteRef`/`w:endnoteRef`, never modeled as text) is an accepted
 * run payload, so a captured footnote/endnote paragraph measures with the
 * source-owned typography instead of refusing the whole preview.
 */
export function createNoteScriptFontPreview(parts: OoxmlZipPart[], notePartXml: string):
  (source: XmlNode, rendered: XmlNode, styleId: string | null) => Array<{ at: number; remove: number; value: string }> {
  if (typeof notePartXml !== 'string' || notePartXml.length > 8 * 1024 * 1024) {
    throw new Error('Invalid Word note part XML for script-font preview')
  }
  return createBodyScriptFontPreview(parts, { sourceXml: notePartXml, runPayload: ['w:footnoteRef', 'w:endnoteRef'] })
}

/** Captured paragraph style id (`w:pPr/w:pStyle/@w:val`), null when unstyled. */
export function sourceParagraphStyleId(paragraph: XmlNode): string | null {
  const properties = children(paragraph).find(node => name(node) === 'w:pPr')
  const style = properties && children(properties).find(node => name(node) === 'w:pStyle')
  const value = style ? attribute(style, 'val') : undefined
  return value === undefined ? null : value
}

/** One exact source text segment with its resolved script and typeface. */
export interface WordScriptFontSpan {
  text: string
  script: string
  ascii?: boolean
  /** Concrete typeface after theme/supplemental resolution (undefined = inherit). */
  fontFamily?: string
}

/**
 * Source-owned script-font reader for an already-parsed story root, where
 * `sourceXml` is the part text that owns the node ranges (a `raw()` slice of a
 * part has no namespace declaration of its own, so callers must keep passing
 * the part text they parsed it from).
 */
function storyScriptFontReader(parts: OoxmlZipPart[]): (root: XmlNode, sourceXml: string) =>
  { base: string | undefined; spans: WordScriptFontSpan[] } {
  const theme = readTheme(parts)
  const catalog = readStyleCatalog(parts)
  if (!catalog) throw new Error('Script font probe requires captured style defaults')
  return (root, sourceXml) => {
    const base = resolveEffectiveRunProperties(parts, { catalog, theme }).fontFamily
    const spans: WordScriptFontSpan[] = []
    for (const run of find(root, 'w:r')) {
      const runText = children(run).filter(node => name(node) === 'w:t').map(text).join('')
      // A run with no text payload (note body mark, tab, break) contributes no
      // span, so its character style has nothing to resolve positionally.
      if (!runText) continue
      const properties = children(run).find(node => name(node) === 'w:rPr')
      if (properties && children(properties).some(node => name(node) === 'w:rStyle')) {
        throw new Error('Character-style script fonts require positional resolution')
      }
      const directRunProperties = properties ? raw(sourceXml, properties) : undefined
      for (const segment of splitWordScriptRuns(runText)) {
        const effective = resolveEffectiveRunProperties(parts, { catalog, theme, directRunProperties,
          script: segment.script, ascii: segment.ascii })
        spans.push({ text: segment.text, script: segment.script,
          ...(segment.ascii === undefined ? {} : { ascii: segment.ascii }),
          ...(effective.fontFamily === undefined ? {} : { fontFamily: effective.fontFamily }) })
      }
    }
    return { base, spans }
  }
}

/**
 * Source-owned script-font probe for ANY captured story part (body, header,
 * footer, footnote/endnote story). It is the hook rich source typography
 * consumes: exact per-segment scripts plus the resolved typeface, never a
 * guess from rendered HTML. A character-style run refuses (positional
 * resolution is required), matching the body preview.
 */
export function createStoryScriptFontProbe(parts: OoxmlZipPart[]): (storyXml: string) =>
  { base: string | undefined; spans: WordScriptFontSpan[] } {
  const read = storyScriptFontReader(parts)
  return (storyXml: string) => {
    if (typeof storyXml !== 'string' || storyXml.length > 8 * 1024 * 1024) {
      throw new Error('Invalid Word story XML for the script-font probe')
    }
    const root = parseXml(storyXml).children.find(node => node.type === 'tag')
    if (!root) throw new Error('Invalid Word story XML for the script-font probe')
    return read(root, storyXml)
  }
}

/**
 * True when a story part needs a supplemental (script-specific) theme font to
 * render: a non-Latin segment resolves to a typeface different from the
 * story's base typeface. Consumers that cannot reproduce the source-owned
 * typography (measured layout preview) must refuse exactly these stories and
 * accept the rest, instead of refusing every non-Latin note.
 */
export function requiresSupplementalScriptFont(parts: OoxmlZipPart[], storyXml: string): boolean {
  const { base, spans } = createStoryScriptFontProbe(parts)(storyXml)
  return spans.some(span => span.script !== 'Latn' && span.fontFamily !== undefined && span.fontFamily !== base)
}

/**
 * Per-node variant of {@link requiresSupplementalScriptFont} for callers that
 * already parsed the story part (a single captured note body, for example) and
 * therefore cannot re-parse a `raw()` slice without its namespace declaration.
 */
export function createStoryScriptFontNeed(parts: OoxmlZipPart[]): (root: XmlNode, sourceXml: string) => boolean {
  const read = storyScriptFontReader(parts)
  return (root, sourceXml) => {
    const { base, spans } = read(root, sourceXml)
    return spans.some(span => span.script !== 'Latn' && span.fontFamily !== undefined && span.fontFamily !== base)
  }
}
