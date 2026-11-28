import { createHash } from 'crypto'
import { storyRowColumns } from '../../shared/word-story-cells'
import type { OoxmlZipPart } from '../ooxml-zip'
import { isWordRichStories, richStoryModelBlockIds } from '../../shared/word-story-rich'
import { importWordStoryFields } from './fields'
import { splitWordScriptRuns } from './script-font-selection'
import { renderWordStoryRichPreview, wordStoryHighlightColor, type WordStoryRichPreviewOptions, type WordStoryPreviewResult, type WordStoryRichPreviewStylePresentation } from '../../shared/word-story-rich-preview'
import { resolveWordStoryTabStops } from '../../shared/word-story-tab-layout'
import { wordStoryRichContext } from './story-rich-authoring'
import { richStoryNamespace } from './rich-story-integration'
import { computeInheritedNumberingLabels } from './numbering'
import {
  directCharacterStyleId, effectivePropertyFragments, resolveEffectiveParagraphProperties,
  resolveEffectiveRunProperties, type ResolvedRunProperties
} from './style-resolution'
import { resolveStoryTablePreview } from './story-table-preview'
import { parseWordTableLook, WORD_STORY_AUTHORED_TABLE_LOOK, type WordTableLook } from './story-table-look'
import { readTheme } from './theme'
import { importParagraphFormat } from './paragraph-format'
import { attribute, children, name, namespace, parseXml, raw, text, type XmlNode } from './xml'
import type { OoxmlStyleCatalog } from './styles'
import type { WordParagraphFormat } from '../../shared/word-formatting'
import { assertBodyDrawingEffectsPreview } from './advanced-images'
import { parseFieldNumberFormat } from './story-field-preparation'
import { importSections } from './sections'
import { effectiveStorySlots } from '../../shared/ooxml-sections'
import { wordStoryFieldNodeInstruction, type WordStoryFieldNode } from '../../shared/word-story-fields'

type Node = { type: string; attrs?: Record<string, any>; content?: Node[] }

/** Source context a paragraph inherits during the source-owned traversal. */
interface StoryContext {
  /** Table style run properties, inserted between document defaults and paragraph styles. */
  inheritedRunProperties: string[]
  /** Conditional table region run properties, above the table style and below paragraph styles. */
  conditionalRunProperties: string[]
  /** Conditional table region paragraph properties, below paragraph styles. */
  conditionalParagraphProperties: string[]
}
const NO_CONTEXT: StoryContext = {
  inheritedRunProperties: [], conditionalRunProperties: [], conditionalParagraphProperties: []
}

function propertyRoot(fragment: string, catalog: OoxmlStyleCatalog, kind: 'rPr' | 'pPr', extra: string[] = []): XmlNode {
  const prefix = catalog.prefix || 'w'
  const wrapper = parseXml(`<${prefix}:fragment xmlns="${catalog.namespace}" xmlns:w="${catalog.namespace}"${prefix === 'w' ? '' : ` xmlns:${prefix}="${catalog.namespace}"`}>${fragment}</${prefix}:fragment>`)
  const root = wrapper.children.find(item => item.type === 'tag')!
  const properties = children(root).find(item => name(item) === 'w:' + kind)
  if (!properties) throw new Error('Invalid source style property fragment')
  const allowed = kind === 'rPr'
    ? ['b', 'i', 'strike', 'caps', 'smallCaps', 'vanish', 'u', 'color', 'rFonts', 'sz', 'highlight', 'vertAlign', 'lang', 'noProof', 'bCs', 'iCs', 'szCs', ...extra]
    : ['spacing', 'ind', 'jc', 'numPr', 'keepLines', 'keepNext', 'widowControl', 'bidi', 'tabs', 'outlineLvl', 'pageBreakBefore', ...extra]
  for (const child of children(properties)) {
    if (name(child) && !allowed.includes(name(child).replace(/^w:/, ''))) throw new Error(`Unsupported source story style property: ${name(child)}`)
    if (name(child) === 'w:shd') {
      const fill = attribute(child, 'fill'), foreground = attribute(child, 'color'), pattern = attribute(child, 'val')
      if (!fill || !/^[a-fA-F0-9]{6}$/.test(fill) ||
        pattern !== undefined && !['clear', 'nil'].includes(pattern) ||
        foreground !== undefined && foreground !== 'auto' && !/^[a-fA-F0-9]{6}$/.test(foreground) ||
        children(child).some(node => node.type !== 'text' || node.data.trim()) ||
        ('attribs' in child && Object.keys(child.attribs).some(key => {
          if (key === 'xmlns' || key.startsWith('xmlns:')) return false
          const parts = key.split(':')
          return parts.length !== 2 || !['fill', 'color', 'val'].includes(parts[1]) ||
            namespace(child, parts[0]) !== catalog.namespace
        }))) throw new Error('Unsupported source story flat run shading')
    }
    if (name(child) === 'w:jc' && !['left', 'right', 'center', 'both'].includes(attribute(child, 'val') ?? '')) throw new Error('Unsupported story style alignment')
    if (name(child) === 'w:pageBreakBefore' && !['0', 'false', 'off'].includes(attribute(child, 'val') ?? '')) throw new Error('Page breaks in story styles cannot fit a fixed page margin')
  }
  if (kind === 'pPr' && children(properties).some(child => ['w:spacing', 'w:ind'].includes(name(child))) &&
    !importParagraphFormat(properties)) throw new Error('Unsupported source story spacing or indentation')
  return properties
}

/** `w:tabs` must survive the modeled paragraph format or the preview would drop tab stops silently. */
function assertTabsModeled(properties: XmlNode, format: WordParagraphFormat | null): void {
  if (children(properties).some(child => name(child) === 'w:tabs') && !format?.tabs) {
    throw new Error('Unsupported source story tab stops')
  }
}

/** Conditional table paragraph properties this preview applies (alignment, spacing, indents, flags). */
function conditionalParagraph(fragment: string, catalog: OoxmlStyleCatalog): {
  format: WordParagraphFormat | null
  alignment?: string
} {
  const properties = propertyRoot(fragment, catalog, 'pPr')
  const applied = ['w:jc', 'w:spacing', 'w:ind', 'w:keepLines', 'w:widowControl', 'w:bidi', 'w:tabs']
  for (const child of children(properties)) {
    if (name(child) && !applied.includes(name(child))) {
      throw new Error(`Unsupported conditional table paragraph property: ${name(child)}`)
    }
  }
  const format = importParagraphFormat(properties)
  assertTabsModeled(properties, format)
  const alignment = children(properties).find(child => name(child) === 'w:jc')
  return { format, ...(alignment ? { alignment: attribute(alignment, 'val') } : {}) }
}

function presentation(run: ResolvedRunProperties): WordStoryRichPreviewStylePresentation {
  if ((run.underline && run.underline !== 'single') || run.vanish ||
    (run.vertAlign && !['superscript', 'subscript'].includes(run.vertAlign))) {
    throw new Error('Unsupported inherited story run presentation')
  }
  return {
    bold: run.bold, italic: run.italic, strike: run.strike, underline: !!run.underline,
    caps: run.caps, smallCaps: run.smallCaps,
    color: '#' + (run.color ?? '000000'), fontFamily: run.fontFamily ?? 'Calibri',
    fontSizePx: (run.fontSize ?? 22) * 2 / 3,
    ...(run.highlight ? { backgroundColor: wordStoryHighlightColor(run.highlight) } : {}),
    ...(run.vertAlign ? { verticalAlign: run.vertAlign as 'superscript' | 'subscript' } : {})
  }
}

/**
 * Resolve only verified package assets. No paths, relationships or renderer
 * media are admitted.
 *
 * Source-owned resolution covers the style hierarchy this preview prints:
 * document defaults → table style → table conditional region → paragraph
 * style chain → character style chain (source `w:rStyle`) → direct formatting.
 * Table conditional regions resolve from the captured `w:tblLook` of the bound
 * source table (or the authored look for unbound story models) and refuse when
 * that authority is absent. Modeled custom tab stops are carried into the
 * measured tab layout (`word-story-tab-layout.ts`), which the isolated print
 * surface verifies before anything is printed; the source `w:tab` characters
 * stay pinned to the captured run text.
 */
/** Word's package default tab interval (`w:defaultTabStop` in `word/settings.xml`). */
function readDefaultTabStopTwips(parts: OoxmlZipPart[]): number | undefined {
  const part = parts.find(item => item.name === 'word/settings.xml')
  if (!part) return undefined
  const root = parseXml(part.data.toString()).children.find(node => node.type === 'tag')
  if (!root || name(root) !== 'w:settings') return undefined
  const element = children(root).find(node => name(node) === 'w:defaultTabStop')
  if (!element) return undefined
  const value = Number(attribute(element, 'val'))
  if (!Number.isInteger(value) || value < 1 || value > 31680) throw new Error('Unsupported Word default tab stop')
  return value
}

export function renderSourceOwnedStoryPreview(parts: OoxmlZipPart[], stories: unknown, packageHash: string): WordStoryPreviewResult {
  if (!isWordRichStories(stories)) throw new Error('Invalid source-owned rich stories')
  if (!/^[a-f0-9]{64}$/.test(packageHash)) throw new Error('Invalid story preview package pin')
  const context = wordStoryRichContext(parts, richStoryNamespace(parts))
  const defaultTabStopTwips = readDefaultTabStopTwips(parts)
  const theme = readTheme(parts)
  const documentPart = parts.find(part => part.name === 'word/document.xml')
  const documentXml = documentPart?.data.toString()
  const documentRoot = documentXml ? parseXml(documentXml).children.find(node => node.type === 'tag') : undefined
  const body = documentRoot && children(documentRoot).find(node => name(node) === 'w:body')
  const sections = body && documentXml ? importSections({ body, xml: documentXml, parts }).sections : undefined
  const media: Record<string, string> = Object.create(null)
  const html = stories.stories.map(story => {
    if (!story.model) throw new Error('Unsupported captured story cannot be printed')
    const paragraphs: Node[] = []
    const modelFields: WordStoryFieldNode[] = []
    const contexts = new Map<Node, StoryContext>()
    const tables: NonNullable<WordStoryRichPreviewOptions['tables']> = []
    const sourcePart = story.partName ? parts.find(part => part.name === story.partName) : undefined
    if (story.partName && !sourcePart) throw new Error('Missing captured story part')
    const sourceParagraphs: XmlNode[] = []
    const sourceTables: XmlNode[] = []
    if (sourcePart) {
      const walk = (node: XmlNode) => {
        if (name(node) === 'w:p') sourceParagraphs.push(node)
        else children(node).forEach(walk)
      }
      const roots = parseXml(sourcePart.data.toString()).children.filter(node => node.type === 'tag')
      if (roots.length !== 1) throw new Error('Invalid captured story part')
      for (const node of children(roots[0])) {
        assertBodyDrawingEffectsPreview(node as XmlNode)
        if (name(node) === 'w:tbl') sourceTables.push(node)
        walk(node as XmlNode)
      }
    }
    /** Captured table look for bound stories; authored look for unbound story models. */
    const tableLook = (index: number): WordTableLook | null => {
      if (!sourcePart) return WORD_STORY_AUTHORED_TABLE_LOOK
      const source = sourceTables[index]
      if (!source) throw new Error('Source story table correspondence changed')
      return parseWordTableLook(children(source).find(node => name(node) === 'w:tblPr'))
    }
    const visit = (node: Node, current: StoryContext): void => {
      if (node.type === 'wordField') modelFields.push(node as unknown as WordStoryFieldNode)
      if (node.type === 'paragraph') {
        paragraphs.push(node)
        contexts.set(node, current)
      }
      if (node.type === 'wordStoryImage') {
        const spec = node.attrs!
        const asset = context.media.find(item => item.checksum === spec.checksum && item.mediaType === spec.mediaType)
        const bytes = asset && parts.find(part => part.name === asset.partName)?.data
        if (!asset || !bytes || 'sha256:' + createHash('sha256').update(bytes).digest('hex') !== spec.checksum) {
          throw new Error('Rich story image is not verified package media')
        }
        if (bytes.length > 5 * 1024 * 1024) throw new Error('Rich story image preview budget exceeded')
        media[spec.checksum] = `data:${asset.mediaType};base64,${bytes.toString('base64')}`
      }
      if (node.type === 'wordStoryTable') {
        const rows = (node.content ?? []) as Node[]
        const columns = storyRowColumns((rows[0]?.content ?? []) as Node[])
        const styleId = node.attrs?.styleId as string | undefined
        if (sourcePart) {
          const source = sourceTables[tables.length]
          if (!source) throw new Error('Source story table correspondence changed')
          const sourceRows = children(source).filter(child => name(child) === 'w:tr')
          const sourceColumns = sourceRows.length ? children(sourceRows[0]).filter(child => name(child) === 'w:tc').reduce((sum, cell) => {
            const pr = children(cell).find(child => name(child) === 'w:tcPr')
            const span = pr && children(pr).find(child => name(child) === 'w:gridSpan')
            return sum + Number(span ? attribute(span, 'val') : 1)
          }, 0) : 0
          if (sourceRows.length !== rows.length || sourceColumns !== columns) {
            throw new Error('Source story table correspondence changed')
          }
          const sourceProperties = children(source).find(child => name(child) === 'w:tblPr')
          const sourceStyle = sourceProperties && children(sourceProperties).find(child => name(child) === 'w:tblStyle')
          if ((sourceStyle ? attribute(sourceStyle, 'val') : undefined) !== styleId) {
            throw new Error('Source story table style correspondence changed')
          }
        }
        const resolution = resolveStoryTablePreview(context.styles, styleId, {
          rows: rows.length, columns, look: tableLook(tables.length), theme
        })
        const merged = rows.some(row => row.content?.some(cell => cell.attrs?.colSpan || cell.attrs?.verticalMerge))
        if (merged && resolution.cells.some(row => row.some(cell => JSON.stringify(cell) !== JSON.stringify(resolution.cells[0][0])))) {
          throw new Error('Conditional style regions across merged story cells are not supported')
        }
        tables.push({ ...resolution.table, ...(resolution.table.cells ? { cells: rows.map((row, rowIndex) => {
          let column = 0
          return (row.content ?? []).map(cell => {
            const result = resolution.table.cells?.[rowIndex]?.[column]
            column += cell.attrs?.colSpan ?? 1
            return result!
          })
        }) } : {}) })
        rows.forEach((row, rowIndex) => {
          let columnIndex = 0
          ;((row.content ?? []) as Node[]).forEach(cell => {
          const conditional = resolution.cells[rowIndex][columnIndex]
          columnIndex += cell.attrs?.colSpan ?? 1
          const cellContext: StoryContext = {
            inheritedRunProperties: resolution.runProperties,
            conditionalRunProperties: conditional.runProperties,
            conditionalParagraphProperties: conditional.paragraphProperties
          }
          ;((cell.content ?? []) as Node[]).forEach(paragraph => visit(paragraph, cellContext))
        }) })
        return
      }
      node.content?.forEach(child => visit(child, current))
    }
    visit(story.model as unknown as Node, NO_CONTEXT)
    if (sourcePart && (sourceParagraphs.length !== paragraphs.length || sourceTables.length !== tables.length)) {
      throw new Error('Source story paragraph correspondence changed')
    }
    const labels = computeInheritedNumberingLabels(parts, paragraphs.map(node => ({
      styleId: node.attrs?.styleId, direct: node.attrs?.wordNumbering
    })), context.numbering ? { catalog: context.numbering } : {})
    const dynamicFields: Array<'page' | 'numPages'> = []
    if (sourcePart) {
      const fields = importWordStoryFields(sourcePart.data.toString(), richStoryModelBlockIds(story.model)).fields
      if (fields.length !== modelFields.length || fields.some((field, index) =>
        wordStoryFieldNodeInstruction(modelFields[index]).trim() !== field.instruction.trim())) {
        throw new Error('Source story field instruction correspondence changed')
      }
      for (const kind of ['page', 'numPages'] as const) {
        const matches = fields.filter(field => field.kind === kind)
        if (!matches.length) continue
        for (const field of matches) {
          const format = parseFieldNumberFormat(field.instruction)
          if (kind === 'page' && format !== null && sections?.sections.some((section, index) =>
            section.pageNumberingChapter && effectiveStorySlots(sections, index).some(slot =>
              slot.kind === story.kind && slot.variant === story.variant && slot.target === story.partName))) {
            throw new Error('Format-switched chapter PAGE fields are not modeled')
          }
        }
        dynamicFields.push(kind)
      }
    }
    const options: WordStoryRichPreviewOptions = { media, tables, dynamicFields,
      ...(defaultTabStopTwips === undefined ? {} : { defaultTabStopTwips }),
      paragraphs: paragraphs.map((node, index) => {
      const styleId = node.attrs?.styleId
      if (styleId && (!context.styles || context.styles.styles.find(style => style.styleId === styleId)?.type !== 'paragraph')) {
        throw new Error('Missing source-owned paragraph style')
      }
      const catalog = context.styles ?? { checksum: '', namespace: context.wordNamespace, prefix: 'w', docDefaults: { preservedChildren: [] }, styles: [] }
      const current = contexts.get(node) ?? NO_CONTEXT
      const runOptions = {
        styleId, catalog,
        inheritedRunProperties: current.inheritedRunProperties,
        conditionalRunProperties: current.conditionalRunProperties
      }
      for (const fragment of [...effectivePropertyFragments(catalog, styleId, 'rPr'),
        ...current.inheritedRunProperties, ...current.conditionalRunProperties]) {
        propertyRoot(fragment, catalog, 'rPr')
      }
      const sourceParagraph = sourceParagraphs[index]
      const sourceRuns: XmlNode[] = []
      const collectRuns = (item: XmlNode) => {
        if (name(item) === 'w:r') sourceRuns.push(item)
        else children(item).forEach(collectRuns)
      }
      if (sourceParagraph) children(sourceParagraph).forEach(collectRuns)
      const runs = sourceParagraph && sourceRuns
        .flatMap(item => {
          // `w:tab` is a modeled tab character: it must appear in the source run
          // text so the model's own text is pinned to the captured part (a
          // dropped tab would silently move the following text).
          const values = children(item).filter(child => ['w:t', 'w:tab', 'w:br', 'w:cr'].includes(name(child)))
            .map(child => name(child) === 'w:tab' ? '\t' : ['w:br', 'w:cr'].includes(name(child)) ? '\n' : text(child)).join('')
          if (!values) return []
          const properties = children(item).find(child => name(child) === 'w:rPr')
          const directRunProperties = properties ? raw(sourcePart!.data.toString(), properties) : undefined
          const characterStyleId = directRunProperties ? directCharacterStyleId(directRunProperties, catalog) : undefined
          if (directRunProperties) propertyRoot(directRunProperties, catalog, 'rPr', ['rStyle', 'shd'])
          const bound = { ...runOptions,
            ...(characterStyleId ? { characterStyleId } : {}),
            ...(directRunProperties ? { directRunProperties } : {}) }
          const effective = resolveEffectiveRunProperties(parts, bound)
          return splitWordScriptRuns(values, effective.eastAsianLanguage).map(segment => ({
            text: segment.text,
            style: presentation(resolveEffectiveRunProperties(parts, { ...bound, script: segment.script, ascii: segment.ascii }))
          }))
        })
      const run = resolveEffectiveRunProperties(parts, runOptions)
      const paragraph = resolveEffectiveParagraphProperties(parts, { styleId, catalog })
      let format: WordParagraphFormat = { version: 1 }
      let conditionalAlignment: string | undefined
      // Tab stops resolve across layers with Word's `clear` semantics instead
      // of the wholesale property overwrite: each layer's `w:tabs` adds,
      // replaces or clears inherited stops at exact twip positions.
      const tabLayers: Array<WordParagraphFormat['tabs'] | undefined> = []
      for (const fragment of current.conditionalParagraphProperties) {
        const applied = conditionalParagraph(fragment, catalog)
        if (applied.alignment) conditionalAlignment = applied.alignment
        tabLayers.push(applied.format?.tabs)
        format = { ...format, ...applied.format }
      }
      if (catalog) {
        for (const fragment of effectivePropertyFragments(catalog, styleId, 'pPr')) {
          const properties = propertyRoot(fragment, catalog, 'pPr')
          const imported = importParagraphFormat(properties)
          assertTabsModeled(properties, imported)
          tabLayers.push(imported?.tabs)
          format = { ...format, ...imported }
        }
      }
      tabLayers.push((node.attrs?.wordParagraphFormat as WordParagraphFormat | undefined)?.tabs)
      format = { before: 0, after: 0, ...format, ...node.attrs?.wordParagraphFormat }
      // Every leader the shared paragraph format models (none/dot/hyphen/
      // underscore/middleDot) flows to the shared story tab resolver, which
      // stays the single authority on what a story layout can paint; leaders
      // beyond that set keep refusing there instead of being silently dropped.
      const resolvedTabs = resolveWordStoryTabStops(tabLayers.map(layer => layer?.map(stop => {
        // Body-only expansion: a shared paragraph token is not story support.
        if (stop.leader === 'heavy') throw new Error('Unsupported Word story tab leader')
        return { ...stop, leader: stop.leader }
      })))
      if (resolvedTabs) format.tabs = resolvedTabs
      else delete format.tabs
      const label = labels[index]
      const markerProperties = label.level?.preservedChildren.find(fragment => /<(?:\w+:)?rPr\b/.test(fragment))
      if (markerProperties) propertyRoot(markerProperties, catalog, 'rPr')
      const markerStyle = label.label === null ? undefined : presentation(resolveEffectiveRunProperties(parts, {
        ...runOptions, ...(markerProperties ? { directRunProperties: markerProperties } : {})
      }))
      const alignment = paragraph.alignment ?? conditionalAlignment
      return {
        style: { ...presentation(run), ...(runs ? { underline: undefined, strike: undefined, caps: undefined, smallCaps: undefined, backgroundColor: undefined, verticalAlign: undefined } : {}) },
        alignment: alignment === 'both' ? 'justify' : alignment,
        format, marker: label.label, listIndent: label.level?.indent, suffix: label.level?.suffix,
        markerStyle,
        ...(runs ? { runs } : {})
      }
    }) }
    return renderWordStoryRichPreview(story.model, options)
  })
  if (html.reduce((size, item) => size + item.length, 0) > 16 * 1024 * 1024) throw new Error('Rich story preview budget exceeded')
  return { version: 1, storiesIdentity: JSON.stringify(stories), packageHash, html }
}
