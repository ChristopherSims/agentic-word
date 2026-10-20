import type { OoxmlZipPart } from '../ooxml-zip'
import { attribute, children, find, name, parseXml, text, type XmlNode } from './xml'
import { readStyleCatalog } from './styles'
import { resolveEffectiveParagraphProperties, styleChain } from './style-resolution'
import type { WordSourceHeading } from '../../shared/word-numbering-layout'

export interface SourceParagraph {
  block: number
  paragraph: number
  node: XmlNode
  styleId: string | null
  headingStyle: number | null
  outlineLevel: number | null
  label: string
}
export function readSourceBodyParagraphs(parts: readonly OoxmlZipPart[]): SourceParagraph[] {
  const source = parts.find(part => part.name === 'word/document.xml')
  if (!source) throw new Error('Missing Word body for heading correspondence')
  const document = parseXml(source.data.toString()).children.find(node => node.type === 'tag')!
  const body = find(document, 'w:body')[0]
  if (!body) throw new Error('Missing Word body for heading correspondence')
  const catalog = readStyleCatalog(parts as OoxmlZipPart[])
  const blocks = children(body).filter(node => (name(node) || node.type === 'comment') && name(node) !== 'w:sectPr')
  const output: SourceParagraph[] = []
  blocks.forEach((block, blockIndex) => {
    const paragraphs = name(block) === 'w:p' ? [block] : find(block, 'w:p')
    paragraphs.forEach((node, paragraph) => {
      const properties = children(node).find(child => name(child) === 'w:pPr')
      const style = properties && children(properties).find(child => name(child) === 'w:pStyle')
      const styleId = style ? attribute(style, 'val') ?? null : null
      let headingStyle: number | null = null
      const ids = styleId && catalog ? styleChain(catalog, styleId).reverse().flatMap(item => [item.styleId, item.name ?? '']) : [styleId ?? '']
      for (const id of ids) {
        const match = /^heading\s?([1-9])$/i.exec(id)
        if (match) { headingStyle = Number(match[1]); break }
      }
      const outline = properties && children(properties).find(child => name(child) === 'w:outlineLvl')
      const value = outline && attribute(outline, 'val')
      if (value !== undefined && !/^[0-9]$/.test(value)) throw new Error('Unmodeled Word heading outline level')
      const inherited = resolveEffectiveParagraphProperties(parts as OoxmlZipPart[], { styleId, ...(catalog ? { catalog } : {}) }).outlineLevel
      const effective = value !== undefined ? Number(value) : inherited
      output.push({ block: blockIndex, paragraph, node, styleId, headingStyle,
        outlineLevel: effective !== undefined && effective < 9 ? effective + 1 : null,
        label: tocParagraphText(node, { preserveTabs: true, preserveLineBreaks: true }, false) })
    })
  })
  if (output.length > 10000) throw new Error('Word heading paragraph budget exceeded')
  return output
}
export function sourceTocHeadings(parts: readonly OoxmlZipPart[], levels: { from: number; to: number }, projectionOnly = false): WordSourceHeading[] {
  const headings: WordSourceHeading[] = []
  for (const paragraph of readSourceBodyParagraphs(parts)) {
    const level = paragraph.headingStyle ?? paragraph.outlineLevel
    if (level === null) continue
    const ordinal = headings.length + 1
    if (!projectionOnly && level >= levels.from && level <= levels.to) {
      if (['w:instrText', 'w:fldSimple', 'w:fldChar', 'w:drawing', 'w:object', 'w:pict'].some(tag => find(paragraph.node, tag).length)) {
        throw new Error('Word TOC heading carries unmodeled content')
      }
    }
    if (!paragraph.label) continue
    headings.push({ anchorId: `lexicon-source-heading-${ordinal}`, block: paragraph.block,
      paragraph: paragraph.paragraph, level,
      label: projectionOnly ? paragraph.label : tocParagraphText(paragraph.node, {}) })
    if (headings.length > 500) throw new Error('Word TOC heading budget exceeded')
  }
  return headings.filter(heading => heading.level >= levels.from && heading.level <= levels.to)
}

// ─── Structured TOC selection (`\t` style mappings, `\b` bookmark scope) ───

/**
 * Full entry-selection of a modeled TOC instruction: the `\o` heading-level
 * window (defaulting to 1-9) plus the optional `\t "Style,level,…"` custom
 * style mappings and the optional `\b Name` bookmark scope. A paragraph whose
 * style matches a mapping is collected at the mapped level independently of
 * the window (Word semantics); every other entry must fall inside the window.
 */
export interface WordTocHeadingSelection {
  from: number
  to: number
  styleMappings?: ReadonlyArray<{ style: string; level: number }>
  scopeBookmark?: string
  preserveTabs?: true
  preserveLineBreaks?: true
}

/** Word replaces entry tabs/line breaks with spaces unless \w/\x is present.
 * Only visible, modeled run content can participate in a derived cache. */
function tocParagraphText(node: XmlNode, selection: Pick<WordTocHeadingSelection, 'preserveTabs' | 'preserveLineBreaks'>,
  strict = true): string {
  const tag = name(node)
  if (tag === 'w:pPr' || tag === 'w:rPr') return ''
  if (tag === 'w:t') return text(node)
  if (tag === 'w:tab') return selection.preserveTabs ? '\t' : ' '
  if (tag === 'w:br' || tag === 'w:cr') {
    const kind = attribute(node, 'type')
    if (strict && kind !== undefined && kind !== 'textWrapping') throw new Error('Word TOC heading carries an unmodeled break')
    return selection.preserveLineBreaks ? '\n' : ' '
  }
  if (['w:bookmarkStart', 'w:bookmarkEnd', 'w:commentRangeStart', 'w:commentRangeEnd',
    'w:commentReference', 'w:proofErr', 'w:permStart', 'w:permEnd'].includes(tag)) return ''
  if (strict && node.type === 'tag' && !['w:p', 'w:r', 'w:hyperlink'].includes(tag)) {
    throw new Error('Word TOC heading carries unmodeled content')
  }
  return children(node).map(child => tocParagraphText(child, selection, strict)).join('')
}

/** Resolve the style names a paragraph's style chain carries (catalog names plus style ids). */
function paragraphStyleNames(parts: readonly OoxmlZipPart[], styleId: string | null): string[] {
  if (!styleId) return []
  const catalog = readStyleCatalog(parts as OoxmlZipPart[])
  if (!catalog) return [styleId]
  return styleChain(catalog, styleId).flatMap(item => item.name ? [item.styleId, item.name] : [item.styleId])
}

/**
 * Body paragraphs overlapping the exact bookmark span `target` in document order. A
 * paragraph is in scope when the bookmark is open anywhere within it (Word
 * `\b` semantics: the marked portion of the document). Missing, ambiguous or
 * unterminated bookmarks refuse — never a silently widened scope.
 */
export function readBookmarkScopedBodyParagraphs(parts: readonly OoxmlZipPart[], target: string): SourceParagraph[] {
  if (!/^[A-Za-z_][A-Za-z0-9_]{0,39}$/.test(target)) throw new Error('Invalid Word TOC scope bookmark')
  const source = parts.find(part => part.name === 'word/document.xml')
  if (!source) throw new Error('Missing Word body for heading correspondence')
  const body = find(parseXml(source.data.toString()).children.find(node => node.type === 'tag')!, 'w:body')[0]
  if (!body) throw new Error('Missing Word body for heading correspondence')
  const starts = find(body, 'w:bookmarkStart').filter(node => attribute(node, 'name') === target)
  if (starts.length !== 1) {
    throw new Error(starts.length ? 'Word TOC scope bookmark is ambiguous in the captured package'
      : 'Word TOC scope bookmark is not present in the captured package')
  }
  const id = attribute(starts[0], 'id')
  if (id === undefined) throw new Error('Word TOC scope bookmark has no identity')
  const ends = find(body, 'w:bookmarkEnd').filter(node => attribute(node, 'id') === id)
  if (!ends.length) throw new Error('Word TOC scope bookmark region is unterminated')
  if (ends.length !== 1 || find(body, 'w:bookmarkStart').filter(node => attribute(node, 'id') === id).length !== 1 ||
    starts[0].endIndex === null || ends[0].startIndex === null || starts[0].endIndex! >= ends[0].startIndex!) {
    throw new Error('Word TOC scope bookmark region is malformed')
  }
  // Paragraph ranges, not whole body-block indexes: a bookmark in one table
  // cell must never select neighboring cells just because they share a table.
  return readSourceBodyParagraphs(parts).filter(paragraph =>
    paragraph.node.endIndex! > starts[0].endIndex! && paragraph.node.startIndex! < ends[0].startIndex!)
}

/**
 * Entries of a structured TOC: heading-window paragraphs plus paragraphs
 * whose style matches a `\t` mapping (at the mapped level), optionally
 * restricted to a `\b` bookmark span. Unmodeled entry content refuses;
 * everything is derived from the captured package, never invented.
 */
export function sourceTocEntries(parts: readonly OoxmlZipPart[], selection: WordTocHeadingSelection): WordSourceHeading[] {
  const mappings = selection.styleMappings ?? []
  if (mappings.length > 32 || new Set(mappings.map(mapping => mapping.style)).size !== mappings.length ||
      mappings.some(mapping => !Number.isInteger(mapping.level) || mapping.level < 1 || mapping.level > 9)) {
    throw new Error('Unmodeled Word TOC style mappings')
  }
  const paragraphs = selection.scopeBookmark
    ? readBookmarkScopedBodyParagraphs(parts, selection.scopeBookmark)
    : readSourceBodyParagraphs(parts)
  const headings: WordSourceHeading[] = []
  for (const paragraph of paragraphs) {
    const names = mappings.length ? paragraphStyleNames(parts, paragraph.styleId) : []
    const mapped = mappings.find(mapping => names.includes(mapping.style))
    const level = mapped ? mapped.level : paragraph.headingStyle ?? paragraph.outlineLevel
    if (level === null) continue
    if (!mapped && (level < selection.from || level > selection.to)) continue
    if (!paragraph.label) continue
    if (['w:instrText', 'w:fldSimple', 'w:fldChar', 'w:drawing', 'w:object', 'w:pict'].some(tag => find(paragraph.node, tag).length)) {
      throw new Error('Word TOC heading carries unmodeled content')
    }
    const ordinal = headings.length + 1
    headings.push({ anchorId: `lexicon-source-heading-${ordinal}`, block: paragraph.block,
      paragraph: paragraph.paragraph, level, label: tocParagraphText(paragraph.node, selection) })
    if (headings.length > 500) throw new Error('Word TOC heading budget exceeded')
  }
  return headings
}
