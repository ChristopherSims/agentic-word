import type { WordStoryRichPreviewOptions } from '../../shared/word-story-rich-preview'
import type { OoxmlStyleCatalog } from './styles'
import { styleChain } from './style-resolution'
import { resolveThemeColor, type OoxmlTheme } from './theme'
import type { WordTableLook } from './story-table-look'
import { attribute, children, name, namespace, parseXml, type XmlNode } from './xml'

/**
 * Bounded table-style presentation for source-owned rich stories: the table
 * style's basedOn chain (root to leaf), its whole-table cell properties and
 * its conditional regions (`w:tblStylePr`).
 *
 * Conditional regions resolve deterministically from the table's own look
 * flags (`w:tblLook` — captured bytes for bound stories, the authored look for
 * tables this renderer creates) and Word's documented precedence
 * (MS-OI29500 §17.7.6.6(a), which reorders the ECMA-376 region list):
 *
 *   wholeTable < band1Horz < band2Horz < band1Vert < band2Vert
 *              < firstCol < lastCol < firstRow < lastRow
 *              < nwCell < neCell < swCell < seCell
 *
 * Inherited `tblStyleRowBandSize`/`tblStyleColBandSize` group the remaining
 * positions in bounded sizes 1..64 (default 1; derived styles override per
 * axis). A formatted first/last row (and first/last column) is excluded from
 * its band sequence; disabled banding
 * (`w:noHBand`/`w:noVBand`) never applies a band region.
 *
 * The four corner regions are admitted only for tables of at least two rows
 * and two columns. A physical corner takes its own format only when both its
 * row flag (`firstRow`/`lastRow`) and its column flag
 * (`firstColumn`/`lastColumn`) are enabled (MS-OI29500 §17.4.55(b)); because
 * corners are last in precedence they override both the bands and the matching
 * edge regions through the same shading/border/rPr/pPr layers. A degenerate
 * table (fewer than two rows or columns) that defines any corner refuses rather
 * than guessing an overlapping-corner precedence. Conditional row/table
 * properties and unmodeled cell properties still refuse rather than being
 * partially applied.
 */

export type StoryTableBorder = {
  style: 'solid' | 'double' | 'dotted' | 'dashed' | 'none'
  width: number
  color: string
}

export type StoryTableBorderSet = Partial<Record<'top' | 'bottom' | 'left' | 'right', StoryTableBorder>>

/** Cell-layer presentation contributed by the table style and its conditional regions. */
export interface StoryTableConditionalCell {
  borders: StoryTableBorderSet
  background?: string
  /** Conditional `w:rPr` fragments in ascending precedence (below paragraph styles). */
  runProperties: string[]
  /** Conditional `w:pPr` fragments in ascending precedence (below paragraph styles). */
  paragraphProperties: string[]
}

export interface ResolvedStoryTablePreview {
  table: NonNullable<WordStoryRichPreviewOptions['tables']>[number]
  /** Table style run properties, inserted between defaults and paragraph styles. */
  runProperties: string[]
  /** Row-major conditional fragments; always `rows` × `columns` entries. */
  cells: StoryTableConditionalCell[][]
  /** True when any cell carries table-style or conditional cell presentation. */
  cellPresentation: boolean
}

export interface StoryTablePreviewOptions {
  rows: number
  columns: number
  /**
   * The table's resolved look flags. `null` means the captured table has no
   * `w:tblLook`; a style that defines conditional regions then refuses rather
   * than guessing which regions Word would apply.
   */
  look: WordTableLook | null
  theme?: OoxmlTheme | null
}

/** Ascending conditional precedence (later regions override earlier ones). */
const REGION_ORDER = ['wholeTable', 'band1Horz', 'band2Horz', 'band1Vert', 'band2Vert',
  'firstCol', 'lastCol', 'firstRow', 'lastRow', 'nwCell', 'neCell', 'swCell', 'seCell'] as const
type RegionType = (typeof REGION_ORDER)[number]
const BAND_REGIONS: readonly string[] = ['band1Horz', 'band2Horz', 'band1Vert', 'band2Vert']
/** The four corner regions, which need a table of at least two rows and columns. */
const CORNER_REGIONS: readonly RegionType[] = ['nwCell', 'neCell', 'swCell', 'seCell']
const BORDER_EDGES = ['top', 'bottom', 'left', 'right'] as const
const BORDER_STYLES: Record<string, StoryTableBorder['style']> = {
  single: 'solid', double: 'double', dotted: 'dotted', dashed: 'dashed', nil: 'none', none: 'none'
}

interface ConditionalRegion {
  type: RegionType
  borders: StoryTableBorderSet
  background?: string
  runProperties: string[]
  paragraphProperties: string[]
}

/** Bounded positive group size for table-style row/column banding. */
function bandSize(element: XmlNode): number {
  const value = attribute(element, 'val')
  if (!value || !/^\d+$/.test(value) || Number(value) < 1 || Number(value) > 64 ||
    children(element).some(child => !(child.type === 'text' && !child.data.trim()))) {
    throw new Error('Unsupported source table band size')
  }
  if ('attribs' in element) {
    const keys = Object.keys(element.attribs).filter(key => key !== 'xmlns' && !key.startsWith('xmlns:'))
    const pieces = keys[0]?.split(':') ?? []
    if (keys.length !== 1 || pieces.length !== 2 || pieces[1] !== 'val' ||
      !['http://schemas.openxmlformats.org/wordprocessingml/2006/main',
        'http://purl.oclc.org/ooxml/wordprocessingml/main'].includes(namespace(element, pieces[0]) ?? '')) {
      throw new Error('Unsupported source table band size attributes')
    }
  }
  return Number(value)
}

function fragmentRoot(fragment: string, catalog: OoxmlStyleCatalog): { xml: string; root: XmlNode } {
  const prefix = catalog.prefix || 'w'
  const open = `<${prefix}:fragment xmlns="${catalog.namespace}" xmlns:w="${catalog.namespace}"` +
    (prefix === 'w' ? '' : ` xmlns:${prefix}="${catalog.namespace}"`) + '>'
  const xml = `${open}${fragment}</${prefix}:fragment>`
  const root = parseXml(xml).children.find(node => node.type === 'tag')
  if (!root) throw new Error('Invalid source table style fragment')
  return { xml, root }
}

/** Raw text of one captured element inside the synthetic wrapper it was parsed from. */
function rawFragment(view: { xml: string }, element: XmlNode): string {
  const indices = element as unknown as { startIndex?: number | null; endIndex?: number | null }
  if (indices.startIndex == null || indices.endIndex == null) throw new Error('Source table style range unavailable')
  return view.xml.slice(indices.startIndex, indices.endIndex + 1)
}

function noElementContent(element: XmlNode): void {
  if (children(element).some(child => !(child.type === 'text' && !child.data.trim()))) {
    throw new Error('Unsupported source table border content')
  }
}

/** Bounded table/cell border value: style, width (1/8 pt) and a concrete color. */
function tableBorder(element: XmlNode, theme: OoxmlTheme | null): StoryTableBorder {
  const style = BORDER_STYLES[attribute(element, 'val') ?? '']
  if (!style) throw new Error('Unsupported source table border')
  noElementContent(element)
  const size = attribute(element, 'sz') ?? '0'
  if (!/^\d+$/.test(size) || Number(size) > 192) throw new Error('Unsupported source table border')
  if (Number(attribute(element, 'space') ?? 0) !== 0) throw new Error('Unsupported source table border spacing')
  const color = tableColor(element, theme, 'color', 'themeColor')
  return { style, width: Number(size) / 6, color: color ?? '#000000' }
}

/** Resolve a `val`/`themeColor` pair through the captured theme; `null` means `auto`. */
function tableColor(element: XmlNode, theme: OoxmlTheme | null,
  valueAttribute: string, themeAttribute: string): string | null {
  const value = attribute(element, valueAttribute)
  const reference = attribute(element, themeAttribute)
  if (reference) {
    if (value !== undefined && value !== 'auto' && !/^[a-f0-9]{6}$/i.test(value)) {
      throw new Error('Unsupported source table color')
    }
    if (!theme) throw new Error('Word theme color reference without a captured theme')
    return '#' + resolveThemeColor(theme, reference, attribute(element, 'themeTint'), attribute(element, 'themeShade'))
  }
  if (value === undefined || value === 'auto') return null
  if (!/^[a-f0-9]{6}$/i.test(value)) throw new Error('Unsupported source table color')
  return '#' + value
}

/** Bounded shading fill: `clear`/`nil` with a hex or theme fill. */
function tableShading(element: XmlNode, theme: OoxmlTheme | null): string | undefined {
  if (!['clear', 'nil'].includes(attribute(element, 'val') ?? 'clear')) {
    throw new Error('Unsupported source table shading')
  }
  const fill = attribute(element, 'fill')
  const themeFill = attribute(element, 'themeFill')
  if (themeFill) {
    if (fill !== undefined && fill !== 'auto' && !/^[a-f0-9]{6}$/i.test(fill)) {
      throw new Error('Unsupported source table shading')
    }
    if (!theme) throw new Error('Word theme color reference without a captured theme')
    return '#' + resolveThemeColor(theme, themeFill,
      attribute(element, 'themeFillTint'), attribute(element, 'themeFillShade'))
  }
  if (fill === undefined || fill === 'auto') return undefined
  if (!/^[a-f0-9]{6}$/i.test(fill)) throw new Error('Unsupported source table shading')
  return '#' + fill
}

/** Cell borders/shading shared by whole-table cell properties and conditional regions. */
function parseCellProperties(properties: XmlNode, theme: OoxmlTheme | null,
  target: { borders: StoryTableBorderSet; background?: string }): void {
  for (const property of children(properties)) {
    if (!name(property)) continue
    if (name(property) === 'w:tcBorders') {
      for (const border of children(property)) {
        const edge = name(border).slice(2)
        if (!(BORDER_EDGES as readonly string[]).includes(edge)) {
          throw new Error('Unsupported source table cell border edge')
        }
        target.borders[edge as (typeof BORDER_EDGES)[number]] = tableBorder(border, theme)
      }
    } else if (name(property) === 'w:shd') {
      const background = tableShading(property, theme)
      if (background) target.background = background
    } else {
      throw new Error(`Unsupported source table cell property: ${name(property)}`)
    }
  }
}

function parseConditionalRegion(region: XmlNode, theme: OoxmlTheme | null,
  view: { xml: string }): ConditionalRegion {
  const rawType = attribute(region, 'type')
  if (!(REGION_ORDER as readonly string[]).includes(rawType ?? '')) {
    throw new Error(`Unsupported source table conditional region: ${rawType ?? ''}`)
  }
  const parsed: ConditionalRegion = { type: rawType as RegionType, borders: {}, runProperties: [], paragraphProperties: [] }
  for (const child of children(region)) {
    if (!name(child)) continue
    if (name(child) === 'w:tcPr') {
      parseCellProperties(child, theme, parsed)
    } else if (name(child) === 'w:rPr') {
      parsed.runProperties.push(rawFragment(view, child))
    } else if (name(child) === 'w:pPr') {
      parsed.paragraphProperties.push(rawFragment(view, child))
    } else if (name(child) === 'w:trPr') {
      throw new Error('Unsupported source table conditional row properties')
    } else if (name(child) === 'w:tblPr') {
      throw new Error('Unsupported source table conditional table properties')
    } else {
      throw new Error(`Unsupported source table conditional property: ${name(child)}`)
    }
  }
  return parsed
}

/** Positions of a band sequence, excluding formatted first/last rows (or columns). */
function bandSequence(length: number, excludeFirst: boolean, excludeLast: boolean): number[] {
  const positions: number[] = []
  for (let index = 0; index < length; index++) {
    if (excludeFirst && index === 0) continue
    if (excludeLast && index === length - 1) continue
    positions.push(index)
  }
  return positions
}

function regionApplies(type: RegionType, row: number, column: number, rows: number, columns: number,
  look: WordTableLook, bandedRows: number[], bandedColumns: number[], rowBandSize: number, columnBandSize: number): boolean {
  const band = (position: number, banded: number[], size: number): number => Math.floor(banded.indexOf(position) / size)
  switch (type) {
    case 'wholeTable': return true
    case 'firstRow': return look.firstRow && row === 0
    case 'lastRow': return look.lastRow && row === rows - 1
    case 'firstCol': return look.firstColumn && column === 0
    case 'lastCol': return look.lastColumn && column === columns - 1
    case 'band1Horz': return band(row, bandedRows, rowBandSize) >= 0 && band(row, bandedRows, rowBandSize) % 2 === 0
    case 'band2Horz': return band(row, bandedRows, rowBandSize) % 2 === 1
    case 'band1Vert': return band(column, bandedColumns, columnBandSize) >= 0 && band(column, bandedColumns, columnBandSize) % 2 === 0
    case 'band2Vert': return band(column, bandedColumns, columnBandSize) % 2 === 1
    // A corner needs both of its edge flags enabled and its own physical cell.
    case 'nwCell': return look.firstRow && look.firstColumn && row === 0 && column === 0
    case 'neCell': return look.firstRow && look.lastColumn && row === 0 && column === columns - 1
    case 'swCell': return look.lastRow && look.firstColumn && row === rows - 1 && column === 0
    case 'seCell': return look.lastRow && look.lastColumn && row === rows - 1 && column === columns - 1
    default: return false
  }
}

export function resolveStoryTablePreview(catalog: OoxmlStyleCatalog | null, styleId: string | undefined,
  options: StoryTablePreviewOptions): ResolvedStoryTablePreview {
  const table: ResolvedStoryTablePreview['table'] = {
    borders: {}, padding: { top: 0, bottom: 0, left: 7.2, right: 7.2 }
  }
  const cells: StoryTableConditionalCell[][] = Array.from({ length: options.rows }, () =>
    Array.from({ length: options.columns }, () => ({ borders: {}, runProperties: [], paragraphProperties: [] })))
  const selected = styleId ?? catalog?.styles.find(style => style.type === 'table' && style.isDefault)?.styleId
  if (!selected) return { table, runProperties: [], cells, cellPresentation: false }
  if (!catalog || catalog.styles.find(style => style.styleId === selected)?.type !== 'table') {
    throw new Error('Missing source-owned table style')
  }
  const theme = options.theme ?? null
  const runProperties: string[] = []
  const regions = new Map<RegionType, ConditionalRegion>()
  const base: { borders: StoryTableBorderSet; background?: string } = { borders: {} }
  let rowBandSize = 1, columnBandSize = 1
  for (const style of styleChain(catalog, selected)) {
    const seenBandSizes = new Set<string>()
    if (style.runProperties) runProperties.push(style.runProperties)
    if (style.paragraphProperties) throw new Error('Table paragraph styles require positional paragraph resolution')
    for (const fragment of style.preservedChildren) {
      const view = fragmentRoot(fragment, catalog)
      for (const root of children(view.root)) {
        if (name(root) === 'w:tblStylePr') {
          const region = parseConditionalRegion(root, theme, view)
          if (regions.has(region.type)) throw new Error('Duplicate source table conditional region')
          regions.set(region.type, region)
          continue
        }
        if (name(root) === 'w:tcPr') {
          parseCellProperties(root, theme, base)
          continue
        }
        if (name(root) === 'w:trPr') throw new Error('Unsupported source table row properties')
        if (name(root) !== 'w:tblPr') continue
        for (const property of children(root)) {
          if (!name(property)) continue
          if (name(property) === 'w:tblStyleRowBandSize' || name(property) === 'w:tblStyleColBandSize') {
            if (seenBandSizes.has(name(property))) throw new Error('Duplicate source table band size')
            seenBandSizes.add(name(property))
            const size = bandSize(property)
            if (name(property) === 'w:tblStyleRowBandSize') rowBandSize = size
            else columnBandSize = size
          } else if (name(property) === 'w:tblBorders') {
            for (const border of children(property)) {
              const edge = name(border).slice(2)
              if (!['top', 'bottom', 'left', 'right', 'insideH', 'insideV'].includes(edge)) {
                throw new Error('Unsupported source table border edge')
              }
              table.borders[edge as keyof typeof table.borders] = tableBorder(border, theme)
            }
          } else if (name(property) === 'w:tblCellMar') {
            for (const margin of children(property)) {
              const edge = name(margin).slice(2), width = attribute(margin, 'w')
              if (!['top', 'bottom', 'left', 'right'].includes(edge) || attribute(margin, 'type') !== 'dxa' ||
                !width || !/^\d+$/.test(width) || Number(width) > 15000) {
                throw new Error('Unsupported source table margin')
              }
              table.padding[edge as keyof typeof table.padding] = Number(width) / 15
            }
          } else if (name(property) === 'w:shd') {
            const background = tableShading(property, theme)
            if (background) table.background = background
          } else if (!((['w:tblInd', 'w:tblW'].includes(name(property)) && attribute(property, 'w') === '0') ||
            (name(property) === 'w:jc' && attribute(property, 'val') === 'left'))) {
            throw new Error(`Unsupported table style property: ${name(property)}`)
          }
        }
      }
    }
  }
  let cellPresentation = false
  const hasBase = Object.keys(base.borders).length > 0 || base.background !== undefined
  if (hasBase) {
    for (const row of cells) {
      for (const cell of row) {
        cell.borders = { ...base.borders }
        if (base.background) cell.background = base.background
      }
    }
    cellPresentation = true
  }
  if (regions.size) {
    if (!options.look) throw new Error('Conditional table style requires captured table-look authority')
    if ((options.rows < 2 || options.columns < 2) &&
      CORNER_REGIONS.some(corner => regions.has(corner))) {
      throw new Error('Degenerate source table dimensions for conditional corner regions')
    }
    const look = options.look
    const bandedRows = bandSequence(options.rows, look.firstRow, look.lastRow)
    const bandedColumns = bandSequence(options.columns, look.firstColumn, look.lastColumn)
    for (const type of REGION_ORDER) {
      const region = regions.get(type)
      if (!region) continue
      if (BAND_REGIONS.includes(type) && (type.includes('Horz') ? look.noHBand : look.noVBand)) continue
      for (let row = 0; row < options.rows; row++) {
        for (let column = 0; column < options.columns; column++) {
          if (!regionApplies(type, row, column, options.rows, options.columns, look, bandedRows, bandedColumns,
            rowBandSize, columnBandSize)) continue
          const cell = cells[row][column]
          cell.borders = { ...cell.borders, ...region.borders }
          if (region.background) cell.background = region.background
          cell.runProperties.push(...region.runProperties)
          cell.paragraphProperties.push(...region.paragraphProperties)
          // Only cell-layer presentation needs the shared preview's per-cell
          // overrides; run/paragraph fragments travel through the resolved
          // paragraph presentations.
          if (Object.keys(region.borders).length || region.background) cellPresentation = true
        }
      }
    }
  }
  if (cellPresentation) {
    table.cells = cells.map(row => row.map(cell => ({
      ...(Object.keys(cell.borders).length ? { borders: cell.borders } : {}),
      ...(cell.background ? { background: cell.background } : {})
    })))
  }
  return { table, runProperties, cells, cellPresentation }
}
