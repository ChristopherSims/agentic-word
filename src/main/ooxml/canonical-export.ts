import {
  AlignmentType, Document, ExternalHyperlink, FootnoteReferenceRun, HeadingLevel, HeightRule, ImageRun,
  LevelFormat, LineRuleType, OnOffElement, Packer, PageBreak, Paragraph, Tab, Table, TableCell, TableRow, TextRun, Header, Footer,
  TextWrappingType, TableLayoutType, VerticalAlignTable, VerticalMergeType, WidthType,
  HorizontalPositionRelativeFrom, VerticalPositionRelativeFrom,
  HorizontalPositionAlign, VerticalPositionAlign
} from 'docx'
import type { IHorizontalPositionOptions, IVerticalPositionOptions } from 'docx'
import type { IRunOptions, IParagraphOptions, TabStopDefinition } from 'docx'
import { canonicalModelJSON } from '../canonical-model'
import { assertXmlText } from './xml'
import { normalizedStyle } from './run-format'
import { normalizedHighlight } from './run-highlight'
import { normalizedLanguage } from './run-language'
import { isWordHighlightToken } from '../../shared/ooxml-run-highlight'
import { supportedNamedStyles } from '../../shared/canonical-schema'
import { isWordParagraphFormat, isWordPageLayout, DEFAULT_WORD_PAGE_LAYOUT } from '../../shared/word-formatting'
import { effectiveWordBodyTabFormat, isWordBodyTabDefinition } from '../../shared/word-body-tab-context'
import { isWordTableLayout, isWordRowProperties, isWordCellProperties } from '../../shared/ooxml-complex-content'
import type { WordStory } from '../../shared/word-stories'
import { applyCanonicalSections } from './section-authoring'
import { measureRows, placeRows } from './complex-tables'

interface ModelNode {
  type: string; text?: string; attrs?: Record<string, any>; content?: ModelNode[]
  marks?: Array<{ type: string; attrs?: Record<string, any> }>
}
type Inline = TextRun | ExternalHyperlink | FootnoteReferenceRun | ImageRun
type Block = Paragraph | Table
/**
 * Opt-in native authoring for complex content. Requires the canonical schema
 * attributes and editor controls to be wired first; the default (absent)
 * options keep every historical refusal exactly.
 */
export interface CanonicalExportOptions {
  /** Extended row/cell/table properties and tables inside new note bodies. */
  nativeComplexContent?: boolean
}
const TABLE_ALIGNMENTS: Record<string, (typeof AlignmentType)[keyof typeof AlignmentType]> = {
  left: AlignmentType.LEFT, center: AlignmentType.CENTER, right: AlignmentType.RIGHT
}
const CELL_VERTICAL_ALIGNMENTS: Record<string, (typeof VerticalAlignTable)[keyof typeof VerticalAlignTable]> = {
  top: VerticalAlignTable.TOP, center: VerticalAlignTable.CENTER, bottom: VerticalAlignTable.BOTTOM
}
const HEIGHT_RULES: Record<string, (typeof HeightRule)[keyof typeof HeightRule]> = {
  auto: HeightRule.AUTO, atLeast: HeightRule.ATLEAST, exact: HeightRule.EXACT
}
/**
 * docx has no styled page-break run: graft the PageBreak payload (its w:br
 * component) onto a TextRun carrying the model's marks, so run properties and
 * the page break share one w:r exactly as Word represents it. Marks that the
 * option mapping rejects still fail before this point.
 */
const markedPageBreakRun = (options: IRunOptions): TextRun => {
  const run = new TextRun(options)
  const payload = (new PageBreak() as unknown as { root: unknown[] }).root
  ;(run as unknown as { root: unknown[] }).root.push(payload[payload.length - 1])
  return run
}
const hexColor = (value: string): string => {
  if (/^#[a-f0-9]{6}$/i.test(value)) return value.slice(1)
  if (/^#[a-f0-9]{3}$/i.test(value)) return value.slice(1).split('').map(char => char + char).join('')
  const names: Record<string, string> = { black: '000000', white: 'FFFFFF', red: 'FF0000', blue: '0000FF', green: '008000', yellow: 'FFFF00' }
  if (names[value.toLowerCase()]) return names[value.toLowerCase()]
  throw new Error('Unsupported OOXML color')
}

/** Native canonical JSON export. Unsupported semantics never disappear through HTML. */
export async function exportCanonicalDocx(model: Record<string, unknown>,
  options?: CanonicalExportOptions): Promise<Buffer> {
  const nativeComplexContent = options?.nativeComplexContent === true
  const root = canonicalModelJSON(model) as unknown as ModelNode
  if (root.attrs?.wordStories?.stories.some((story: WordStory) => story.partName)) throw new Error('Captured Word stories require their original package')
  if (root.attrs?.wordStyles) throw new Error('Captured Word style metadata requires the original package')
  // Captured default-interval proofs are source-bound derived metadata: a
  // standalone authoring export never invents a settings interval, so a model
  // carrying one must go back through its original package.
  if (root.attrs?.wordBodyTabDefaults) throw new Error('Captured Word body tab defaults require the original package')
  // The verified host decimal profile is derived metadata too: a standalone
  // authoring export has no captured source proof for a decimal target, so a
  // model carrying one must go back through its original package.
  if (root.attrs?.wordBodyTabDecimalProfile) throw new Error('Captured Word body tab decimal profile requires the original package')
  if (root.attrs?.wordAnnotations || root.attrs?.wordFields || root.attrs?.wordNotes) {
    throw new Error('Word annotation, field and note catalogs require their original package and publication adapters')
  }
  const footnotes: Record<number, { children: Paragraph[] }> = {}
  const ids = new Map<string, number>()
  const noteBodies = new Map<string, ModelNode>()
  const scan = (node: ModelNode) => {
    if (node.type === 'footnoteContent' || node.type === 'wordNoteBody') noteBodies.set(String(node.attrs?.id), node)
    node.content?.forEach(scan)
  }
  scan(root)
  // A source-bound binding (captured package provenance) can never be
  // authored into a NEW document; authoring supports native rendering only.
  const refuseSourceBound = (attrs: Record<string, any> | undefined, keys: string[]) => {
    for (const key of keys) {
      if (attrs?.[key] != null) throw new Error('Source-bound Word bindings require the original package')
    }
  }
  /** Native image run for newly authored inline/anchored images. */
  const authoredImage = (node: ModelNode): ImageRun => {
    const attrs = node.attrs || {}
    refuseSourceBound(attrs, ['wordImageRun', 'wordAnchorRun', 'runOrdinal'])
    const image = String(attrs.src || '').match(/^data:image\/(png|jpe?g|gif);base64,([a-zA-Z0-9+/=]+)$/)
    if (!image) throw new Error('OOXML images must be verified embedded PNG/JPEG/GIF bytes')
    const data = Buffer.from(image[2], 'base64')
    const type = image[1].startsWith('jp') ? 'jpg' : image[1] as 'png' | 'gif'
    const transformation = { width: attrs.width || 400, height: attrs.height || 300 }
    if (node.type !== 'anchoredImage') return new ImageRun({ type, data, transformation })
    if (['wordAnchorGeometry', 'wordWrapPolygon', 'wordEffects', 'wrapText', 'distance', 'effectExtent']
      .some(key => attrs[key] != null)) {
      throw new Error('Advanced anchored drawing properties require a captured native Word package')
    }
    const wraps: Record<string, (typeof TextWrappingType)[keyof typeof TextWrappingType]> = {
      none: TextWrappingType.NONE, square: TextWrappingType.SQUARE, topAndBottom: TextWrappingType.TOP_AND_BOTTOM
    }
    const wrap = attrs.wrap == null ? undefined : wraps[String(attrs.wrap)]
    if (attrs.wrap != null && wrap === undefined) throw new Error('Unsupported OOXML anchor wrap for native rendering')
    const position = (value: any, horizontal: boolean): IHorizontalPositionOptions & IVerticalPositionOptions => {
      const relative = horizontal ? HorizontalPositionRelativeFrom.COLUMN : VerticalPositionRelativeFrom.PARAGRAPH
      if (value == null) {
        return { relative, align: horizontal ? HorizontalPositionAlign.LEFT : VerticalPositionAlign.TOP } as never
      }
      if (value.relativeFrom != null && value.relativeFrom !== (horizontal ? 'column' : 'paragraph')) {
        throw new Error('Nondefault OOXML anchor references require a captured native Word package')
      }
      if (value.align !== undefined) {
        const aligns: Record<string, unknown> = horizontal
          ? { left: HorizontalPositionAlign.LEFT, center: HorizontalPositionAlign.CENTER, right: HorizontalPositionAlign.RIGHT,
              inside: HorizontalPositionAlign.INSIDE, outside: HorizontalPositionAlign.OUTSIDE }
          : { top: VerticalPositionAlign.TOP, center: VerticalPositionAlign.CENTER, bottom: VerticalPositionAlign.BOTTOM,
              inside: VerticalPositionAlign.INSIDE, outside: VerticalPositionAlign.OUTSIDE }
        const align = aligns[String(value.align)]
        if (align === undefined) throw new Error('Unsupported OOXML anchor position for native rendering')
        return { relative, align } as never
      }
      if (Number.isInteger(value.offsetEmu)) return { relative, offset: value.offsetEmu } as never
      throw new Error('Unsupported OOXML anchor position for native rendering')
    }
    return new ImageRun({ type, data, transformation, floating: {
      horizontalPosition: position(attrs.positionH, true), verticalPosition: position(attrs.positionV, false),
      ...(wrap !== undefined ? { wrap: { type: wrap } } : {}),
      behindDocument: attrs.behindDoc === true
    } })
  }
  const inline = (nodes: ModelNode[]): Inline[] => nodes.flatMap((node): Inline[] => {
    if (node.type === 'footnoteReference') {
      const id = String(node.attrs?.id)
      let number = ids.get(id)
      if (number === undefined) {
        number = ids.size + 1; ids.set(id, number)
        const note = noteBodies.get(id)
        if (note?.type === 'wordNoteBody') {
          // Newly authored rich note bodies: paragraphs (and, with the
          // native complex-content adapter, tables). Nothing is flattened.
          refuseSourceBound(note.attrs, ['wordNoteBody'])
          const children: Paragraph[] = []
          for (const block of note.content || []) {
            if (block.type === 'table') {
              if (!nativeComplexContent) throw new Error('OOXML tables inside new note bodies require the original package')
              // The docx footnote wrapper accepts block children as-is; the
              // reference-mark run is added to the FIRST child (a paragraph).
              blocks([block]).forEach(child => children.push(child as unknown as Paragraph))
              continue
            }
            if (block.type !== 'paragraph') throw new Error('Unsupported OOXML block inside a new note body')
            refuseSourceBound(block.attrs, ['wordImageRuns', 'wordAnchorStandalone'])
            if ((block.content || []).some(child => child.type === 'wordTab')) {
              throw new Error('OOXML tabs inside new note bodies require the original package')
            }
            children.push(new Paragraph({ children: inline(block.content || []) }))
          }
          if (children.length && children[0] instanceof Table) {
            throw new Error('New OOXML notes must begin with a paragraph')
          }
          footnotes[number] = { children: children.length ? children : [new Paragraph('')] }
        } else {
          if (note && (note.content || []).some(child => child.type === 'wordTab')) {
            throw new Error('OOXML tabs inside new note bodies require the original package')
          }
          footnotes[number] = { children: [new Paragraph({ children: note ? inline(note.content || []) : [new TextRun(String(node.attrs?.content || ''))] })] }
        }
      }
      return [new FootnoteReferenceRun(number)]
    }
    if (node.type === 'inlineImage' || node.type === 'anchoredImage') return [authoredImage(node)]
    // Source-bound objects and immutable source slots (equations, charts,
    // SmartArt, embedded OLE, captured pictures, fields, tracked changes and
    // markers) can only be published back into their captured package:
    // authoring them into a NEW document has no verified bytes, part or
    // relationship to bind to.
    if (node.type === 'wordObject') {
      throw new Error('Source-bound Word objects require their original package')
    }
    if (!['text', 'hardBreak', 'inlinePageBreak', 'wordTab'].includes(node.type)) throw new Error(`Unsupported OOXML inline node: ${node.type}`)
    assertXmlText(node.text || '')
    const options: { -readonly [Key in keyof IRunOptions]: IRunOptions[Key] } = node.type === 'hardBreak'
      ? { break: 1 } : node.type === 'inlinePageBreak' ? {} : node.type === 'wordTab' ? { children: [new Tab()] } : { text: node.text || '' }
    let href: string | undefined
    for (const mark of node.marks || []) {
      const attrs = mark.attrs || {}
      switch (mark.type) {
        case 'bold': options.bold = true; break
        case 'italic': options.italics = true; break
        case 'underline': options.underline = {}; break
        case 'strike': options.strike = true; break
        case 'code': options.font = 'Courier New'; break
        case 'textStyle':
          if (attrs.color) options.color = hexColor(attrs.color)
          if (attrs.fontFamily != null) options.font = normalizedStyle([{ type: 'textStyle', attrs }]).fontFamily as string
          if (attrs.fontSize) {
            const size = String(attrs.fontSize).match(/^(\d+(?:\.\d+)?)(px|pt)$/)
            if (!size || Number(size[1]) <= 0 || Number(size[1]) > 1000) throw new Error('Unsupported OOXML font size')
            options.size = normalizedStyle([{ type: 'textStyle', attrs: { fontSize: attrs.fontSize } }]).fontSize as number
          }
          break
        case 'highlight': {
          const color = normalizedHighlight([{ type: 'highlight', attrs: { ...attrs, color: attrs.color || '#ffff00' } }]).color!
          if (isWordHighlightToken(color)) options.highlight = color
          else options.shading = { fill: color.slice(1) }
          break
        }
        case 'wordLanguage': {
          const language = normalizedLanguage([mark])
          options.language = { ...(language.latin ? { value: language.latin } : {}),
            ...(language.eastAsia ? { eastAsia: language.eastAsia } : {}), ...(language.bidi ? { bidirectional: language.bidi } : {}) }
          break
        }
        case 'link':
          if (!/^(https?:|mailto:)/i.test(attrs.href || '')) throw new Error('Unsupported OOXML hyperlink')
          href = attrs.href
          break
        default: throw new Error(`Unsupported OOXML mark: ${mark.type}`)
      }
    }
    const run = node.type === 'inlinePageBreak' ? markedPageBreakRun(options) : new TextRun(options)
    return href ? [new ExternalHyperlink({ link: href, children: [run] })] : [run]
  })
  const blocks = (nodes: ModelNode[], list?: { reference: string; level: number }, inTable = false): Block[] =>
    nodes.flatMap((node): Block[] => {
      const attrs = node.attrs || {}
      if (node.type === 'assetManifest' || node.type === 'footnoteContent' || node.type === 'wordNoteBody') return []
      if (node.type === 'pageBreak') return [new Paragraph({ children: [new PageBreak()] })]
      if (node.type === 'wordPreservedBlock' || attrs.wordBlock != null) throw new Error('Source-bound Word content requires its original package')
      refuseSourceBound(attrs, ['wordImageRuns', 'wordAnchorStandalone'])
      if (node.type === 'bulletList' || node.type === 'orderedList') {
        const level = list ? list.level + 1 : 0
        if (level > 8 || (node.type === 'orderedList' && attrs.start !== 1)) throw new Error('Unsupported OOXML list level or restart')
        return blocks(node.content || [], { reference: node.type === 'orderedList' ? 'ordered' : 'bullet', level })
      }
      if (node.type === 'listItem') return blocks(node.content || [], list)
      if (node.type === 'blockquote') throw new Error('OOXML blockquote styling requires a style adapter')
      if (node.type === 'table') {
        const rows = node.content || []
        if (!rows.length) throw new Error('OOXML tables require at least one row')
        if (rows.some(row => row.type !== 'tableRow')) throw new Error('Unsupported OOXML table content')
        const layout = node.attrs?.wordTableLayout
        if (layout != null && !isWordTableLayout(layout)) throw new Error('Invalid OOXML table layout metadata')
        if (layout?.styleId != null) throw new Error('OOXML table styles require a style adapter')
        // Native vertical merges: the model omits continuation cells, so the
        // grid is placed here and continuations are emitted explicitly. Tables
        // without merges keep the historical per-row mapping (irregular row
        // widths stay tolerated exactly as before).
        const merged = rows.some(row => (row.content || []).some(cell => Number(cell.attrs?.rowspan || 1) > 1))
        const gridRows = rows as unknown as Parameters<typeof placeRows>[0]
        const measured = merged || layout?.columns.length ? measureRows(gridRows) : 0
        if (layout?.columns.length && measured !== layout.columns.length) {
          throw new Error('OOXML table does not match the declared grid')
        }
        const placed = merged ? placeRows(gridRows, measured) : null
        if (layout && !nativeComplexContent && (layout.alignment != null || layout.width != null || layout.layout != null)) {
          throw new Error('OOXML table properties require the native complex-content adapter')
        }
        return [new Table({
          ...(layout?.alignment != null ? { alignment: TABLE_ALIGNMENTS[layout.alignment] } : {}),
          ...(layout?.width != null ? { width: { size: layout.width, type: WidthType.DXA } } : {}),
          ...(layout?.layout != null ? { layout: layout.layout === 'fixed' ? TableLayoutType.FIXED : TableLayoutType.AUTOFIT } : {}),
          ...(layout?.columns.length ? { columnWidths: layout.columns } : {}),
          rows: rows.map((row, rowIndex) => {
            const rowProperties = row.attrs?.wordRowProperties
            if (rowProperties != null && (!isWordRowProperties(rowProperties) || !nativeComplexContent)) {
              throw new Error('OOXML table row properties require the native complex-content adapter')
            }
            const height = rowProperties?.height
            return new TableRow({
              tableHeader: row.content?.every(cell => cell.type === 'tableHeader'),
              ...(rowProperties?.cantSplit === true ? { cantSplit: true } : {}),
              ...(height ? { height: { value: height.twips, rule: HEIGHT_RULES[height.rule] } } : {}),
              children: (placed ? placed[rowIndex] : (row.content || []).map((cell, column) =>
                ({ node: cell, column, span: Number(cell.attrs?.colspan || 1), continuation: false }))).map(slot => {
                if (slot.continuation) {
                  return new TableCell({ columnSpan: slot.span, verticalMerge: VerticalMergeType.CONTINUE, children: [new Paragraph('')] })
                }
                const cell = slot.node! as unknown as ModelNode
                const cellProperties = cell.attrs?.wordCellProperties
                if (cellProperties != null && (!isWordCellProperties(cellProperties) || !nativeComplexContent)) {
                  throw new Error('OOXML table cell properties require the native complex-content adapter')
                }
                const children = blocks(cell.content || [], undefined, true)
                const result = new TableCell({
                  columnSpan: slot.span,
                  ...(Number(cell.attrs?.rowspan || 1) > 1 ? { verticalMerge: VerticalMergeType.RESTART } : {}),
                  ...(cellProperties?.shading ? { shading: { fill: cellProperties.shading.slice(1) } } : {}),
                  ...(cellProperties?.verticalAlign ? { verticalAlign: CELL_VERTICAL_ALIGNMENTS[cellProperties.verticalAlign] } : {}),
                  children: children.length ? children : [new Paragraph('')]
                })
                if (cellProperties?.noWrap) {
                  // docx has no noWrap option; insert it in schema order before vAlign.
                  const properties = (result as unknown as { properties: { root: unknown[] } }).properties
                  properties.root.splice(properties.root.length - (cellProperties.verticalAlign ? 1 : 0), 0,
                    new OnOffElement('w:noWrap'))
                }
                return result
              })
            })
          })
        })]
      }
      if (node.type === 'image') {
        const image = String(attrs.src || '').match(/^data:image\/(png|jpe?g|gif);base64,([a-zA-Z0-9+/=]+)$/)
        if (!image) throw new Error('OOXML images must be verified embedded PNG/JPEG/GIF bytes')
        return [new Paragraph({ children: [new ImageRun({ type: image[1].startsWith('jp') ? 'jpg' : image[1] as 'png' | 'gif',
          data: Buffer.from(image[2], 'base64'), transformation: { width: attrs.width || 400, height: attrs.height || 300 } })] })]
      }
      if (!['paragraph', 'heading', 'codeBlock'].includes(node.type)) throw new Error(`Unsupported OOXML block: ${node.type}`)
      if (attrs.wordStyleId != null) throw new Error('Imported Word styles require their captured style definitions')
      if (attrs.wordNumbering != null || attrs.wordNumberingLabel != null || attrs.wordStyleDisplay != null) {
        throw new Error('Source-bound Word numbering and style metadata require the original package')
      }
      const alignments: Record<string, IParagraphOptions['alignment']> = {
        left: AlignmentType.LEFT, right: AlignmentType.RIGHT, center: AlignmentType.CENTER, justify: AlignmentType.JUSTIFIED
      }
      if (attrs.textAlign != null && !alignments[attrs.textAlign]) throw new Error('Unsupported OOXML paragraph alignment')
      const children = node.type === 'codeBlock' ? (node.content || []).map(child => ({ ...child,
        marks: [...(child.marks || []), { type: 'code' }] })) : node.content || []
      const format = isWordParagraphFormat(attrs.wordParagraphFormat) ? attrs.wordParagraphFormat : undefined
      // Modeled tab characters are authored only where a reopen proves the
      // same effective explicit stops, each LEFT, RIGHT or CENTER in any
      // mixture of kinds: an ordinary, unstyled paragraph
      // with direct stops, leaders limited to none/dot/hyphen/underscore/middleDot/heavy,
      // no bidi, no nonzero indents, no list or table context and no
      // inline-page-break mix.
      // Anything else would reopen as a preserved block, so it refuses here
      // instead.
      //
      // This standalone authoring path stays explicit-stop-only: it never
      // derives an interval from untrusted display metadata and never flattens
      // virtual stops. This standalone path has no captured package/settings
      // proof and retains its legacy explicit-stop-only guard. Captured
      // packages model the default grid (including the absent-setting 720
      // fallback) through the source compiler and bound `wordBodyTabDefaults`.
      if (format?.tabs?.some(tab => tab.alignment === 'bar')) {
        throw new Error('OOXML bar tab stops require their original package')
      }
      if (children.some(child => child.type === 'wordTab')) {
        if (node.type !== 'paragraph' || list || inTable) {
          throw new Error('OOXML word tabs are supported in ordinary body paragraphs only')
        }
        if (children.some(child => child.type === 'inlinePageBreak')) {
          throw new Error('OOXML word tabs cannot mix with inline page breaks')
        }
        if (attrs.styleId != null) throw new Error('OOXML word tabs with named styles require a style adapter')
        if (!format?.tabs?.length ||
          format.tabs.some(tab => !isWordBodyTabDefinition(tab)) ||
          // The shared definition validator admits `decimal` so the renderer can
          // read captured decimal targets, but this standalone writer has no
          // captured source proof (and no verified host profile) for one, so a
          // decimal alignment stays outside this path instead of being written
          // unproven.
          format.tabs.some(tab => tab.alignment === 'decimal') ||
          format.tabs.length > 64 || !effectiveWordBodyTabFormat(format, null)?.tabs?.length ||
          new Set(format.tabs.map(tab => tab.position)).size !== format.tabs.length) {
          throw new Error('OOXML word tabs require explicit unique left, right or center tab stops with at most dot, hyphen, underscore, middleDot or heavy leaders')
        }
        if (format.bidi === true || [format.left, format.right, format.firstLine, format.hanging]
          .some(value => value !== undefined && value !== 0)) {
          throw new Error('OOXML word tabs with bidi or nonzero indents are not supported')
        }
      }
      return [new Paragraph({ children: inline(children), numbering: list,
        style: attrs.styleId ? `lexicon-${attrs.styleId}` : undefined,
        alignment: attrs.textAlign ? alignments[attrs.textAlign] : undefined,
        pageBreakBefore: attrs.pageBreakBefore === true, keepNext: attrs.keepWithNext === true,
        spacing: format ? { before: format.before, after: format.after, line: format.line,
          lineRule: format.lineRule === 'exact' ? LineRuleType.EXACT : format.lineRule === 'atLeast' ? LineRuleType.AT_LEAST : LineRuleType.AUTO } : undefined,
        indent: format ? { left: format.left, right: format.right, firstLine: format.firstLine, hanging: format.hanging } : undefined,
        keepLines: format?.keepLines, widowControl: format?.widowControl, bidirectional: format?.bidi,
        // docx omits the valid OOXML `heavy` token from its TypeScript enum,
        // but createTabStopItem serializes leader verbatim. Preserve the token;
        // regression tests verify the emitted XML and native reopen.
        tabStops: format?.tabs?.map(tab => ({ position: tab.position, type: tab.alignment,
          leader: tab.leader as TabStopDefinition['leader'] })),
        heading: node.type === 'heading' ? [HeadingLevel.HEADING_1, HeadingLevel.HEADING_2, HeadingLevel.HEADING_3][attrs.level - 1] : undefined })]
    })
  const body = blocks(root.content || [])
  if (Array.from(noteBodies.keys()).some(id => !ids.has(id))) throw new Error('Unreferenced OOXML footnote body')
  const numbering = {
    config: ['ordered', 'bullet'].map(reference => ({ reference, levels: Array.from({ length: 9 }, (_, level) => ({
      level, format: reference === 'ordered' ? LevelFormat.DECIMAL : LevelFormat.BULLET,
      text: reference === 'ordered' ? `%${level + 1}.` : '•', alignment: AlignmentType.LEFT
    })) }))
  }
  const pageLayout = isWordPageLayout(root.attrs?.wordPageLayout) ? root.attrs.wordPageLayout : DEFAULT_WORD_PAGE_LAYOUT
  const headers: { default?: Header; first?: Header; even?: Header } = {}
  const footers: { default?: Footer; first?: Footer; even?: Footer } = {}
  const stories: WordStory[] = root.attrs?.wordStories?.stories || []
  for (const story of stories) {
    const children = blocks((story.model!.content || []) as ModelNode[])
    if (story.kind === 'header') headers[story.variant as keyof typeof headers] = new Header({ children })
    else footers[story.variant as keyof typeof footers] = new Footer({ children })
  }
  const bytes = await Packer.toBuffer(new Document({ numbering, footnotes, evenAndOddHeaderAndFooters: stories.some(story => story.variant === 'even'),
    styles: { paragraphStyles: supportedNamedStyles.map(style => ({
      id: `lexicon-${style.id}`, name: style.label, basedOn: 'Normal', next: 'Normal',
      run: style.id === 'title' ? { bold: true, size: 56 } : style.id === 'subtitle' ? { size: 32 } :
        ['quote', 'intense-quote'].includes(style.id) ? { italics: true } : {},
      paragraph: ['quote', 'intense-quote'].includes(style.id) ? { indent: { left: 720, right: 720 } } : {}
    })) },
    sections: [{ headers, footers, properties: { titlePage: stories.some(story => story.variant === 'first'), page: {
      size: { width: pageLayout.width, height: pageLayout.height }, margin: pageLayout
    } }, children: body.length ? body : [new Paragraph('')] }] }))
  return applyCanonicalSections(bytes, root as unknown as Record<string, unknown>)
}
