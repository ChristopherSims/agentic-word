/**
 * Legacy bounded HTML → DOCX export.
 *
 * This converter exists only for the HTML-only compatibility path: a brand-new
 * `.docx` destination authored from an HTML snapshot that has no canonical
 * model and no captured Word package (see `DocumentStore.exportLegacyHtmlOnlyDocx`).
 *
 * It is NOT part of the native Word pipeline. Captured DOCX content is compiled
 * by `src/main/ooxml/canonical-export.ts` and never round-trips through HTML,
 * and this exporter never merges into — or replaces — a captured package. It
 * supports only the documented HTML subset and refuses unsupported data rather
 * than silently discarding it.
 */

import { parseDocument } from 'htmlparser2'
import {
  AlignmentType, Document, ExternalHyperlink, FootnoteReferenceRun, HeadingLevel,
  ImageRun, LevelFormat, Packer, PageBreak, Paragraph, Table, TableCell, TableRow, TextRun
} from 'docx'
import type { IRunOptions, IParagraphOptions } from 'docx'
type MutableRunOptions = { -readonly [Key in keyof IRunOptions]: IRunOptions[Key] }

type HtmlNode = ReturnType<typeof parseDocument>['children'][number]
type Block = Paragraph | Table
type Inline = TextRun | ExternalHyperlink | ImageRun | FootnoteReferenceRun

/** Legacy compatibility export of the supported HTML subset. Unsupported data is refused, never silently discarded. */
export async function exportDocx(html: string): Promise<Buffer> {
  const footnotes: Record<number, { children: Paragraph[] }> = {}
  const noteIds = new Map<string, number>()
  const css = (style = '') => Object.fromEntries(style.split(';').filter(Boolean).map((entry) => {
    const colon = entry.indexOf(':')
    return [entry.slice(0, colon).trim().toLowerCase(), entry.slice(colon + 1).trim()]
  }))
  const color = (value: string) => {
    if (/^#[0-9a-f]{6}$/i.test(value)) return value.slice(1)
    if (/^#[0-9a-f]{3}$/i.test(value)) return value.slice(1).split('').map((c) => c + c).join('')
    const rgb = value.match(/^rgb\(\s*(\d+),\s*(\d+),\s*(\d+)\s*\)$/)
    if (rgb) return rgb.slice(1).map((v) => Math.min(255, Number(v)).toString(16).padStart(2, '0')).join('')
    const names: Record<string, string> = { black: '000000', white: 'FFFFFF', red: 'FF0000', blue: '0000FF', green: '008000', yellow: 'FFFF00' }
    if (names[value.toLowerCase()]) return names[value.toLowerCase()]
    throw new Error(`Unsupported DOCX color: ${value}`)
  }
  const inline = (nodes: HtmlNode[], inherited: IRunOptions = {}): Inline[] => nodes.flatMap((node): Inline[] => {
    if (node.type === 'text') return node.data ? [new TextRun({ ...inherited, text: node.data })] : []
    if (!('attribs' in node)) return []
    const attrs = node.attribs
    if (attrs['data-word-block'] !== undefined || attrs['data-word-preserved'] !== undefined) throw new Error('Source-bound Word content requires its original package')
    const name = node.name.toLowerCase()
    if (node.attribs['data-revision-history']) throw new Error('Durable revision history requires HTML; DOCX revision export is not supported')
    if (['script', 'style', 'iframe', 'object', 'embed'].includes(name)) throw new Error('Unsafe content cannot be exported')
    if (attrs['data-comment-id']) throw new Error('DOCX comment export is not supported; save as HTML')
    const options: MutableRunOptions = { ...inherited }
    if (['strong', 'b'].includes(name)) options.bold = true
    if (['em', 'i'].includes(name)) options.italics = true
    if (name === 'u') options.underline = {}
    if (['s', 'strike', 'del'].includes(name)) options.strike = true
    if (name === 'code') options.font = 'Courier New'
    const style = css(attrs.style)
    if (style.color) options.color = color(style.color)
    if (style['font-family']) options.font = style['font-family'].split(',')[0].replace(/['"]/g, '')
    if (style['font-size']) {
      const size = style['font-size'].match(/^([\d.]+)(px|pt)$/)
      if (!size) throw new Error('Unsupported font size')
      options.size = Math.round(Number(size[1]) * (size[2] === 'px' ? 1.5 : 2))
    }
    const fill = attrs['data-color'] || style['background-color'] || (name === 'mark' ? '#ffff00' : '')
    if (fill) options.shading = { fill: color(fill) }
    if (name === 'br') return [new TextRun({ ...options, break: 1 })]
    if (name === 'img') {
      const match = attrs.src?.match(/^data:image\/(png|jpe?g|gif|bmp);base64,([a-zA-Z0-9+/=\s]+)$/)
      if (!match) throw new Error('Only embedded PNG, JPEG, GIF, and BMP images can be exported to DOCX')
      const data = Buffer.from(match[2], 'base64')
      if (!data.length || data.length > 10 * 1024 * 1024) throw new Error('Invalid or oversized image')
      const width = Number(attrs.width) || (match[1] === 'png' && data.length >= 24 ? data.readUInt32BE(16) : 400)
      const height = Number(attrs.height) || (match[1] === 'png' && data.length >= 24 ? data.readUInt32BE(20) : 300)
      if (width <= 0 || height <= 0 || width > 10000 || height > 10000) throw new Error('Invalid image dimensions')
      return [new ImageRun({ type: match[1].startsWith('jp') ? 'jpg' : match[1] as 'png' | 'gif' | 'bmp', data, transformation: { width, height } })]
    }
    if (name === 'footnote-reference') {
      const id = attrs.id || `note-${Object.keys(footnotes).length}`
      let number = noteIds.get(id)
      if (number === undefined) {
        number = noteIds.size + 1
        noteIds.set(id, number)
        footnotes[number] = { children: [new Paragraph({ children: [new TextRun(attrs.content || '')] })] }
      }
      return [new FootnoteReferenceRun(number)]
    }
    const children = inline(node.children, options)
    if (name === 'a') {
      if (!/^(https?:|mailto:)/i.test(attrs.href || '')) throw new Error('Unsupported hyperlink destination')
      return [new ExternalHyperlink({ link: attrs.href, children })]
    }
    return children
  })
  const paragraphs = (nodes: HtmlNode[], list?: { reference: string; level: number }): Block[] => nodes.flatMap((node): Block[] => {
    if (node.type === 'text') return node.data.trim() ? [new Paragraph({ children: inline([node]) })] : []
    if (!('attribs' in node)) return []
    if (node.attribs['data-word-block'] !== undefined || node.attribs['data-word-preserved'] !== undefined) throw new Error('Source-bound Word content requires its original package')
    const name = node.name.toLowerCase()
    if (node.attribs['data-revision-history']) throw new Error('Durable revision history requires HTML; DOCX revision export is not supported')
    if (['script', 'style', 'iframe', 'object', 'embed'].includes(name)) throw new Error('Unsafe content cannot be exported')
    if (node.attribs['data-footnote-id']) throw new Error('Standalone footnote blocks are not supported by DOCX export')
    if (node.attribs['data-page-break']) return [new Paragraph({ children: [new PageBreak()] })]
    if (name === 'table') {
      const rows: TableRow[] = []
      const collectRows = (children: HtmlNode[]) => {
        for (const child of children) if ('attribs' in child) {
          if (child.name === 'tr') {
            const cells = child.children.filter((cell) => 'attribs' in cell && ['td', 'th'].includes(cell.name))
              .map((cell) => {
                if (!('attribs' in cell)) throw new Error('Invalid table cell')
                const children = paragraphs(cell.children)
                return new TableCell({
                  children: children.length ? children : [new Paragraph('')],
                  columnSpan: Number(cell.attribs.colspan) || 1,
                  rowSpan: Number(cell.attribs.rowspan) || 1
                })
              })
            if (!cells.length) throw new Error('Empty table row')
            rows.push(new TableRow({ children: cells }))
          } else if (['thead', 'tbody', 'tfoot'].includes(child.name)) collectRows(child.children)
        }
      }
      collectRows(node.children)
      if (!rows.length) throw new Error('Empty table')
      return [new Table({ rows })]
    }
    if (name === 'ul' || name === 'ol') {
      const level = list ? list.level + 1 : 0
      if (level > 8) throw new Error('Lists deeper than nine levels cannot be exported')
      return paragraphs(node.children, { reference: name === 'ol' ? 'ordered' : 'bullet', level })
    }
    if (name === 'li') {
      const children = node.children.filter((child) => !('attribs' in child) || !['ul', 'ol'].includes(child.name))
      const nested = node.children.filter((child) => 'attribs' in child && ['ul', 'ol'].includes(child.name))
      return [new Paragraph({ children: inline(children), numbering: list }), ...paragraphs(nested, list)]
    }
    if (['p', 'h1', 'h2', 'h3', 'h4', 'h5', 'h6', 'blockquote', 'pre'].includes(name)) {
      const style = css(node.attribs.style)
      const alignments: Record<string, IParagraphOptions['alignment']> = {
        left: AlignmentType.LEFT, right: AlignmentType.RIGHT,
        center: AlignmentType.CENTER, justify: AlignmentType.JUSTIFIED
      }
      return [new Paragraph({
        children: inline(node.children),
        heading: /^h[1-6]$/.test(name) ? HeadingLevel[`HEADING_${name[1]}` as keyof typeof HeadingLevel] : undefined,
        alignment: alignments[style['text-align']]
      })]
    }
    if (name === 'hr') return [new Paragraph({ border: { bottom: { color: '999999', size: 6, style: 'single' } } })]
    if (name === 'div' || name === 'section') return paragraphs(node.children, list)
    return [new Paragraph({ children: inline([node]) })]
  })
  const children = paragraphs(parseDocument(html).children)
  const document = new Document({
    sections: [{ children: children.length ? children : [new Paragraph('')] }],
    footnotes,
    numbering: { config: ['ordered', 'bullet'].map((reference) => ({
      reference,
      levels: Array.from({ length: 9 }, (_, level) => ({
        level, format: reference === 'ordered' ? LevelFormat.DECIMAL : LevelFormat.BULLET,
        text: reference === 'ordered' ? `%${level + 1}.` : '•',
        alignment: AlignmentType.LEFT,
        style: { paragraph: { indent: { left: (level + 1) * 720, hanging: 260 } } }
      }))
    })) }
  })
  return Buffer.from(await Packer.toBuffer(document))
}
