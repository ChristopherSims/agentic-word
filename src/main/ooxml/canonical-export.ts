import {
  AlignmentType, Document, ExternalHyperlink, FootnoteReferenceRun, HeadingLevel, ImageRun,
  LevelFormat, LineRuleType, Packer, PageBreak, Paragraph, Table, TableCell, TableRow, TextRun, Header, Footer,
  TextWrappingType, HorizontalPositionRelativeFrom, VerticalPositionRelativeFrom,
  HorizontalPositionAlign, VerticalPositionAlign
} from 'docx'
import type { IHorizontalPositionOptions, IVerticalPositionOptions } from 'docx'
import type { IRunOptions, IParagraphOptions } from 'docx'
import { canonicalModelJSON } from '../canonical-model'
import { assertXmlText } from './xml'
import { normalizedStyle } from './run-format'
import { normalizedHighlight } from './run-highlight'
import { normalizedLanguage } from './run-language'
import { isWordHighlightToken } from '../../shared/ooxml-run-highlight'
import { supportedNamedStyles } from '../../shared/canonical-schema'
import { isWordParagraphFormat, isWordPageLayout, DEFAULT_WORD_PAGE_LAYOUT } from '../../shared/word-formatting'
import type { WordStory } from '../../shared/word-stories'
import { applyCanonicalSections } from './section-authoring'

interface ModelNode {
  type: string; text?: string; attrs?: Record<string, any>; content?: ModelNode[]
  marks?: Array<{ type: string; attrs?: Record<string, any> }>
}
type Inline = TextRun | ExternalHyperlink | FootnoteReferenceRun | ImageRun
type Block = Paragraph | Table
const hexColor = (value: string): string => {
  if (/^#[a-f0-9]{6}$/i.test(value)) return value.slice(1)
  if (/^#[a-f0-9]{3}$/i.test(value)) return value.slice(1).split('').map(char => char + char).join('')
  const names: Record<string, string> = { black: '000000', white: 'FFFFFF', red: 'FF0000', blue: '0000FF', green: '008000', yellow: 'FFFF00' }
  if (names[value.toLowerCase()]) return names[value.toLowerCase()]
  throw new Error('Unsupported OOXML color')
}

/** Native canonical JSON export. Unsupported semantics never disappear through HTML. */
export async function exportCanonicalDocx(model: Record<string, unknown>): Promise<Buffer> {
  const root = canonicalModelJSON(model) as unknown as ModelNode
  if (root.attrs?.wordStories?.stories.some((story: WordStory) => story.partName)) throw new Error('Captured Word stories require their original package')
  if (root.attrs?.wordStyles) throw new Error('Captured Word style metadata requires the original package')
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
          // Newly authored rich note bodies: paragraphs only; tables in new
          // notes are not supported by the native renderer (never flattened).
          refuseSourceBound(note.attrs, ['wordNoteBody'])
          const children = (note.content || []).map(block => {
            if (block.type !== 'paragraph') throw new Error('OOXML tables inside new note bodies require the original package')
            refuseSourceBound(block.attrs, ['wordImageRuns', 'wordAnchorStandalone'])
            return new Paragraph({ children: inline(block.content || []) })
          })
          footnotes[number] = { children: children.length ? children : [new Paragraph('')] }
        } else {
          footnotes[number] = { children: [new Paragraph({ children: note ? inline(note.content || []) : [new TextRun(String(node.attrs?.content || ''))] })] }
        }
      }
      return [new FootnoteReferenceRun(number)]
    }
    if (node.type === 'inlineImage' || node.type === 'anchoredImage') return [authoredImage(node)]
    if (!['text', 'hardBreak'].includes(node.type)) throw new Error(`Unsupported OOXML inline node: ${node.type}`)
    assertXmlText(node.text || '')
    const options: { -readonly [Key in keyof IRunOptions]: IRunOptions[Key] } = node.type === 'hardBreak'
      ? { break: 1 } : { text: node.text || '' }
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
    const run = new TextRun(options)
    return href ? [new ExternalHyperlink({ link: href, children: [run] })] : [run]
  })
  const blocks = (nodes: ModelNode[], list?: { reference: string; level: number }): Block[] =>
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
      if (node.type === 'table') return [new Table({ rows: (node.content || []).map(row =>
        new TableRow({ tableHeader: row.content?.every(cell => cell.type === 'tableHeader'), children: (row.content || []).map(cell => {
          if (cell.attrs?.rowspan > 1) throw new Error('OOXML vertical table merge requires a grid adapter')
          const children = blocks(cell.content || [])
          return new TableCell({ columnSpan: cell.attrs?.colspan || 1, children: children.length ? children : [new Paragraph('')] })
        }) })) })]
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
      return [new Paragraph({ children: inline(children), numbering: list,
        style: attrs.styleId ? `lexicon-${attrs.styleId}` : undefined,
        alignment: attrs.textAlign ? alignments[attrs.textAlign] : undefined,
        pageBreakBefore: attrs.pageBreakBefore === true, keepNext: attrs.keepWithNext === true,
        spacing: format ? { before: format.before, after: format.after, line: format.line,
          lineRule: format.lineRule === 'exact' ? LineRuleType.EXACT : format.lineRule === 'atLeast' ? LineRuleType.AT_LEAST : LineRuleType.AUTO } : undefined,
        indent: format ? { left: format.left, right: format.right, firstLine: format.firstLine, hanging: format.hanging } : undefined,
        keepLines: format?.keepLines, widowControl: format?.widowControl, bidirectional: format?.bidi,
        tabStops: format?.tabs?.map(tab => ({ position: tab.position, type: tab.alignment, leader: tab.leader })),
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
