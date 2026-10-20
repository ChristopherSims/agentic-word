/**
 * Bounded chart provenance (read-only).
 *
 * A chart is captured as provenance only: the chart part's name, byte length
 * and sha256 checksum, its bounded series/point counts and whether it
 * references external data. The cached values are read for the bounded
 * counts (they are display data, never a formula source) and the chart part
 * is NEVER edited: preserving its bytes is not an editing capability.
 *
 * Safety:
 * - External data references (`c:externalData` and any chart relationship
 *   target) are detected but never resolved or fetched.
 * - Oversized or unsupported chart parts return null, so the caller
 *   preserves the containing block opaquely instead of claiming support.
 * - Namespaces are resolved by URI (alternate prefixes and Strict packages).
 */
import { assertXmlText, children, namespace, parseXml, text, type XmlNode } from './xml'

export const CHART_NAMESPACES = new Set([
  'http://schemas.openxmlformats.org/drawingml/2006/chart',
  'http://purl.oclc.org/ooxml/drawingml/chart'
])
/** DrawingML main namespace: chart title runs (`a:t`) live in it. */
const DRAWING_ML_NAMESPACES = new Set([
  'http://schemas.openxmlformats.org/drawingml/2006/main',
  'http://purl.oclc.org/ooxml/drawingml/main'
])
export const CHART_RELATIONSHIP_TYPES = new Set([
  'http://schemas.openxmlformats.org/officeDocument/2006/relationships/chart',
  'http://purl.oclc.org/ooxml/officeDocument/relationships/chart'
])
/** Chart part budgets; beyond them the chart stays opaque. */
export const MAX_CHART_BYTES = 2 * 1024 * 1024
export const MAX_CHART_SERIES = 128
export const MAX_CHART_POINTS = 4096

/** `word/charts/chart1.xml`-style part names belonging to the chart family. */
export function isChartPartName(partName: string): boolean {
  return /^word\/charts\/[^/]+\.xml$/.test(partName)
}

/** Chart local name of a node (`chartSpace`, `ser`, `externalData`, ...) or null. */
export function chartLocal(node: XmlNode): string | null {
  if (!('name' in node)) return null
  const pieces = node.name.split(':')
  const prefix = pieces.length === 2 ? pieces[0] : ''
  return CHART_NAMESPACES.has(namespace(node, prefix) || '') ? pieces[pieces.length - 1] : null
}

/** Chart text budgets; beyond them the field stays capture-only. */
export const MAX_CHART_TITLE = 240
export const MAX_CHART_LABEL = 240
export const MAX_CHART_VALUE = 64
export const MAX_CHART_SVG = 262144

/** Simple chart families with a verified deterministic SVG rendering. */
export const CHART_RENDER_TYPES = ['bar', 'line', 'pie'] as const
export type ChartRenderType = (typeof CHART_RENDER_TYPES)[number]

/** One captured series: its cached display name, category labels and values. */
export interface ChartSeriesCapture {
  name: string | null
  categories: string[]
  values: string[]
}

export interface ChartCapture {
  seriesCount: number
  pointCount: number
  /** The chart names external data; it is never resolved. */
  externalData: boolean
  /**
   * The simple chart family (`bar`/`line`/`pie`) when the plot area uses
   * exactly one of them; other families are capture-only.
   */
  chartType?: ChartRenderType
  /** Concatenated `c:title` text (`a:t` runs), when within budget. */
  title?: string
  /** Captured series caches (display data, never a formula source). */
  series?: ChartSeriesCapture[]
  /**
   * Deterministic SVG preview of the captured caches. Present exactly when
   * the chart family is supported, every cached value is numeric and the
   * chart does not reference external data; absence keeps the visual gate
   * closed.
   */
  svg?: string
}

const descendantsOf = (node: XmlNode): XmlNode[] =>
  children(node).flatMap(child => [child, ...descendantsOf(child)])

const isBoundedText = (value: string, limit: number): boolean =>
  value.length <= limit && !/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/.test(value)

/** First descendant with the given chart local name, in document order. */
const firstChart = (node: XmlNode, local: string): XmlNode | undefined =>
  descendantsOf(node).find(child => chartLocal(child) === local)

/** `c:pt` point values of a cache element (`c:strCache`/`c:numCache`), in document order. */
const cachePoints = (cache: XmlNode | undefined): string[] =>
  !cache ? [] : descendantsOf(cache).filter(node => chartLocal(node) === 'pt')
    .map(point => descendantsOf(point).filter(node => chartLocal(node) === 'v')
      .map(value => text(value)).join(''))

/**
 * Capture the bounded chart model from a chart part. Returns null for parts
 * outside the supported subset (unparseable root, too many series or
 * points), which makes the containing block preservation-only.
 */
export function captureChartProvenance(bytes: Buffer): ChartCapture | null {
  if (!bytes.length || bytes.length > MAX_CHART_BYTES) return null
  let root: XmlNode
  try {
    const parsed = parseXml(bytes.toString('utf8'))
    const roots = parsed.children.filter(node => 'attribs' in node)
    if (roots.length !== 1 || chartLocal(roots[0]) !== 'chartSpace') return null
    root = roots[0]
  } catch {
    return null
  }
  let series = 0
  let points = 0
  let externalData = false
  let overflow = false
  const walk = (node: XmlNode) => {
    if (overflow) return
    const local = chartLocal(node)
    if (local === 'ser') series++
    if (local === 'externalData') externalData = true
    if (local === 'pt') points++
    if (series > MAX_CHART_SERIES || points > MAX_CHART_POINTS) {
      overflow = true
      return
    }
    children(node).forEach(walk)
  }
  walk(root)
  if (overflow || !series) return null
  const capture: ChartCapture = { seriesCount: series, pointCount: points, externalData }
  // Bounded display capture: title, family and per-series caches.
  const titleNode = firstChart(root, 'title')
  if (titleNode) {
    const runs = descendantsOf(titleNode).filter(node =>
      'name' in node && node.name.split(':').pop() === 't' &&
      DRAWING_ML_NAMESPACES.has(namespace(node, node.name.split(':').length === 2 ? node.name.split(':')[0] : '') || ''))
    const value = runs.map(node => text(node)).join('')
    if (isBoundedText(value, MAX_CHART_TITLE)) capture.title = value
  }
  const plotArea = firstChart(root, 'plotArea')
  const families = ['barChart', 'lineChart', 'pieChart'] as const
  const familyNode = plotArea && descendantsOf(plotArea).find(node =>
    families.includes(chartLocal(node) as typeof families[number]))
  if (plotArea && familyNode) {
    const chartType = families.indexOf(chartLocal(familyNode) as typeof families[number])
    const type = (['bar', 'line', 'pie'] as const)[chartType]
    const sers = children(familyNode).filter(node => chartLocal(node) === 'ser')
    const captured: ChartSeriesCapture[] = []
    let supported = sers.length > 0
    for (const ser of sers) {
      const tx = firstChart(ser, 'tx')
      const nameNode = tx && descendantsOf(tx).filter(node => chartLocal(node) === 'v')
      const name = nameNode?.length ? nameNode.map(node => text(node)).join('') : null
      const categories = cachePoints(descendantsOf(ser).find(node => chartLocal(node) === 'cat'))
      const values = cachePoints(descendantsOf(ser).find(node => chartLocal(node) === 'val'))
      if (name !== null && !isBoundedText(name, MAX_CHART_LABEL)) supported = false
      if (categories.some(value => !isBoundedText(value, MAX_CHART_LABEL)) ||
        values.some(value => !isBoundedText(value, MAX_CHART_VALUE))) supported = false
      captured.push({ name, categories, values })
    }
    if (supported) {
      capture.chartType = type
      capture.series = captured
      if (!externalData) {
        const svg = renderChartSvg(type, capture.title ?? null, captured)
        if (svg && svg.length <= MAX_CHART_SVG) capture.svg = svg
      }
    }
  }
  return capture
}

// ─── Deterministic SVG preview ────────────────────────────────────────────

const SVG_PALETTE = ['#4472C4', '#ED7D31', '#A5A5A5', '#FFC000', '#5B9BD5', '#70AD47', '#264478', '#9E480E']
const svgEscape = (value: string): string =>
  value.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;')
const svgNumber = (value: string): number | null =>
  /^-?\d+(\.\d+)?([eE][+-]?\d+)?$/.test(value) && Number.isFinite(Number(value)) ? Number(value) : null

/**
 * Deterministic SVG rendering of captured bar/line/pie caches: fixed canvas,
 * fixed palette, values in captured order. Returns null when any value is
 * non-numeric (the chart then stays gated).
 */
export function renderChartSvg(type: ChartRenderType, title: string | null, series: ChartSeriesCapture[]): string | null {
  const width = 480, height = 300, top = title ? 40 : 16, bottom = 24, left = 40, right = 12
  const plotWidth = width - left - right, plotHeight = height - top - bottom
  const parts: string[] = [`<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}" viewBox="0 0 ${width} ${height}">`,
    `<rect width="${width}" height="${height}" fill="#ffffff"/>`]
  if (title) parts.push(`<text x="${width / 2}" y="24" font-family="Calibri" font-size="14" text-anchor="middle">${svgEscape(title)}</text>`)
  if (type === 'pie') {
    const first = series[0]
    const values = first.values.map(svgNumber)
    if (values.some(value => value === null || value < 0)) return null
    const total = (values as number[]).reduce((sum, value) => sum + value, 0)
    if (total <= 0) return null
    const cx = width / 2, cy = top + plotHeight / 2, radius = Math.min(plotWidth, plotHeight) / 2 - 8
    let angle = -Math.PI / 2
    ;(values as number[]).forEach((value, index) => {
      const sweep = (value / total) * Math.PI * 2
      const next = angle + sweep
      const x1 = cx + radius * Math.cos(angle), y1 = cy + radius * Math.sin(angle)
      const x2 = cx + radius * Math.cos(next), y2 = cy + radius * Math.sin(next)
      const large = sweep > Math.PI ? 1 : 0
      const slice = sweep >= Math.PI * 2 - 1e-9
        ? `<circle cx="${cx}" cy="${cy}" r="${radius}" fill="${SVG_PALETTE[index % SVG_PALETTE.length]}"/>`
        : `<path d="M ${cx} ${cy} L ${x1.toFixed(2)} ${y1.toFixed(2)} A ${radius} ${radius} 0 ${large} 1 ${x2.toFixed(2)} ${y2.toFixed(2)} Z" fill="${SVG_PALETTE[index % SVG_PALETTE.length]}"/>`
      parts.push(slice)
      const label = first.categories[index]
      if (label) {
        const mid = angle + sweep / 2, lx = cx + (radius + 14) * Math.cos(mid), ly = cy + (radius + 14) * Math.sin(mid)
        parts.push(`<text x="${lx.toFixed(1)}" y="${ly.toFixed(1)}" font-family="Calibri" font-size="10" text-anchor="middle">${svgEscape(label)}</text>`)
      }
      angle = next
    })
  } else {
    const all = series.flatMap(entry => entry.values.map(svgNumber))
    if (all.some(value => value === null)) return null
    const numbers = all as number[]
    const max = Math.max(0, ...numbers), min = Math.min(0, ...numbers)
    const span = max - min || 1
    const zeroY = top + plotHeight - ((0 - min) / span) * plotHeight
    parts.push(`<line x1="${left}" y1="${top}" x2="${left}" y2="${top + plotHeight}" stroke="#808080" stroke-width="1"/>`,
      `<line x1="${left}" y1="${zeroY.toFixed(1)}" x2="${left + plotWidth}" y2="${zeroY.toFixed(1)}" stroke="#808080" stroke-width="1"/>`)
    const categories = series[0]?.categories ?? []
    categories.forEach((label, index) => {
      const x = left + ((index + 0.5) / Math.max(1, categories.length)) * plotWidth
      parts.push(`<text x="${x.toFixed(1)}" y="${height - 8}" font-family="Calibri" font-size="10" text-anchor="middle">${svgEscape(label)}</text>`)
    })
    series.forEach((entry, seriesIndex) => {
      const color = SVG_PALETTE[seriesIndex % SVG_PALETTE.length]
      const values = entry.values.map(svgNumber) as number[]
      const count = Math.max(1, values.length)
      if (type === 'bar') {
        const slot = plotWidth / count
        const barWidth = (slot * 0.7) / series.length
        values.forEach((value, index) => {
          const x = left + index * slot + slot * 0.15 + seriesIndex * barWidth
          const y = top + plotHeight - ((value - min) / span) * plotHeight
          const heightPx = Math.abs(y - zeroY)
          parts.push(`<rect x="${x.toFixed(1)}" y="${Math.min(y, zeroY).toFixed(1)}" width="${barWidth.toFixed(1)}" height="${heightPx.toFixed(1)}" fill="${color}"/>`)
        })
      } else {
        const points = values.map((value, index) =>
          `${(left + ((index + 0.5) / count) * plotWidth).toFixed(1)},${(top + plotHeight - ((value - min) / span) * plotHeight).toFixed(1)}`).join(' ')
        parts.push(`<polyline points="${points}" fill="none" stroke="${color}" stroke-width="2"/>`)
      }
    })
  }
  parts.push('</svg>')
  return parts.join('')
}

// ─── Bounded editing ──────────────────────────────────────────────────────

/** Bounded chart cache edit. `null` title clears the title text. */
export interface ChartEdit {
  title?: string | null
  series?: Array<{ name?: string | null; values?: string[] }>
}

/** Replace the text content of one element range, preserving its tags. */
function retextElement(xml: string, node: XmlNode, value: string): { start: number; end: number; value: string } {
  const fragment = xml.slice(node.startIndex!, node.endIndex! + 1)
  const opening = fragment.match(/^<[^>]+>/)?.[0]
  if (!opening) throw new Error('Word chart XML range unavailable')
  const tag = 'name' in node ? node.name : ''
  return { start: node.startIndex!, end: node.endIndex! + 1,
    value: `${opening.replace(/\/>$/, '>')}${svgEscape(value).replace(/&quot;/g, '"')}</${tag}>` }
}

/**
 * Apply a bounded, schema-validated chart edit to a captured chart part:
 * the `c:title` text and per-series cached names/values (`c:tx`/`c:pt`/`c:v`)
 * are re-texted in place; every other byte (styling, relationships, caches'
 * structure, unmodeled XML) is preserved exactly. Refuses when the target
 * structure is ambiguous (a title or series name with zero or several text
 * runs, a value count mismatch) or the part is outside the capture subset.
 */
export function applyChartEdits(xml: string, edit: ChartEdit): string {
  if (!edit || (edit.title === undefined && !edit.series)) return xml
  const parsed = parseXml(xml)
  const roots = parsed.children.filter(node => 'attribs' in node)
  if (roots.length !== 1 || chartLocal(roots[0]) !== 'chartSpace') throw new Error('Word chart part is unsupported')
  const root = roots[0]
  const edits: Array<{ start: number; end: number; value: string }> = []
  if (edit.title !== undefined) {
    if (edit.title !== null && !isBoundedText(edit.title, MAX_CHART_TITLE)) {
      throw new Error('Word chart title is invalid or exceeds its limit')
    }
    const titleNode = firstChart(root, 'title')
    if (!titleNode) throw new Error('Word chart has no captured title to edit')
    const runs = descendantsOf(titleNode).filter(node =>
      'name' in node && node.name.split(':').pop() === 't' &&
      DRAWING_ML_NAMESPACES.has(namespace(node, node.name.split(':').length === 2 ? node.name.split(':')[0] : '') || ''))
    if (runs.length !== 1) throw new Error('Word chart title edits require exactly one captured title run')
    edits.push(retextElement(xml, runs[0], edit.title ?? ''))
  }
  if (edit.series) {
    const sers = descendantsOf(root).filter(node => chartLocal(node) === 'ser')
    if (edit.series.length > sers.length) throw new Error('Word chart series edit exceeds the captured series')
    edit.series.forEach((seriesEdit, index) => {
      const ser = sers[index]
      if (seriesEdit.name !== undefined) {
        if (seriesEdit.name !== null && !isBoundedText(seriesEdit.name, MAX_CHART_LABEL)) {
          throw new Error('Word chart series name is invalid or exceeds its limit')
        }
        const tx = firstChart(ser, 'tx')
        const values = tx ? descendantsOf(tx).filter(node => chartLocal(node) === 'v') : []
        if (values.length !== 1) throw new Error('Word chart series name edits require exactly one captured name value')
        edits.push(retextElement(xml, values[0], seriesEdit.name ?? ''))
      }
      if (seriesEdit.values) {
        const cache = descendantsOf(ser).filter(node => chartLocal(node) === 'val')
          .flatMap(val => descendantsOf(val).filter(node => ['numCache', 'numLit'].includes(chartLocal(node) || '')))[0]
        const points = cache ? descendantsOf(cache).filter(node => chartLocal(node) === 'pt') : []
        if (seriesEdit.values.length !== points.length) {
          throw new Error('Word chart value edits must address every captured point')
        }
        points.forEach((point, pointIndex) => {
          const value = seriesEdit.values![pointIndex]
          if (!isBoundedText(value, MAX_CHART_VALUE) || svgNumber(value) === null) {
            throw new Error('Word chart cached values must be bounded numeric text')
          }
          const target = descendantsOf(point).filter(node => chartLocal(node) === 'v')
          if (target.length !== 1) throw new Error('Word chart point has no captured value to edit')
          edits.push(retextElement(xml, target[0], value))
        })
      }
    })
  }
  edits.sort((left, right) => right.start - left.start)
  let output = xml
  for (const change of edits) output = output.slice(0, change.start) + change.value + output.slice(change.end)
  return output
}

const CANONICAL_CHART_NS = 'http://schemas.openxmlformats.org/drawingml/2006/chart'
const CANONICAL_DRAWING_A_NS = 'http://schemas.openxmlformats.org/drawingml/2006/main'
const CANONICAL_DRAWING_WP_NS = 'http://schemas.openxmlformats.org/drawingml/2006/wordprocessingDrawing'
const CANONICAL_REL_NS = 'http://schemas.openxmlformats.org/officeDocument/2006/relationships'

/**
 * Render a deterministic DrawingML `<c:chartSpace>` XML buffer for a newly authored chart.
 */
export function renderAuthoredChartPartXml(
  chartType: ChartRenderType,
  title: string | null | undefined,
  series: ChartSeriesCapture[]
): Buffer {
  if (title != null) assertXmlText(title)
  if (!['bar', 'line', 'pie'].includes(chartType)) throw new Error('Unsupported Word authored chart type')
  if (!Array.isArray(series) || series.length < 1 || series.length > 32) {
    throw new Error('Word authored chart requires at least one series')
  }
  const tag = chartType === 'line' ? 'c:lineChart' : chartType === 'pie' ? 'c:pieChart' : 'c:barChart'
  const titleXml = typeof title === 'string' && title.length > 0
    ? `<c:title><c:tx><c:rich><a:bodyPr/><a:lstStyle/><a:p><a:r><a:t>${svgEscape(title)}</a:t></a:r></a:p></c:rich></c:tx></c:title>`
    : ''
  const seriesXml = series.map((entry, idx) => {
    if (entry.name !== null) assertXmlText(entry.name)
    entry.categories.forEach(assertXmlText)
    if (!Array.isArray(entry.values) || entry.values.length < 1 || entry.values.length > 512 ||
      entry.values.some(val => !isBoundedText(val, MAX_CHART_VALUE) || svgNumber(val) === null)) {
      throw new Error('Word authored chart series values must be finite numbers')
    }
    const txXml = typeof entry.name === 'string' && entry.name.length > 0
      ? `<c:tx><c:v>${svgEscape(entry.name)}</c:v></c:tx>`
      : ''
    const cats = Array.isArray(entry.categories) ? entry.categories : []
    const catXml = cats.length > 0
      ? `<c:cat><c:strLit><c:ptCount val="${cats.length}"/>` +
        cats.map((cat, i) => `<c:pt idx="${i}"><c:v>${svgEscape(String(cat))}</c:v></c:pt>`).join('') +
        `</c:strLit></c:cat>`
      : ''
    const valXml = `<c:val><c:numLit><c:formatCode>General</c:formatCode><c:ptCount val="${entry.values.length}"/>` +
      entry.values.map((val, i) => `<c:pt idx="${i}"><c:v>${svgEscape(val)}</c:v></c:pt>`).join('') +
      `</c:numLit></c:val>`
    return `<c:ser><c:idx val="${idx}"/><c:order val="${idx}"/>${txXml}${catXml}${valXml}</c:ser>`
  }).join('')
  const axes = chartType === 'pie' ? '' :
    `<c:catAx><c:axId val="1"/><c:scaling><c:orientation val="minMax"/></c:scaling><c:axPos val="b"/>` +
    `<c:crossAx val="2"/><c:crosses val="autoZero"/><c:auto val="1"/><c:lblAlgn val="ctr"/><c:lblOffset val="100"/></c:catAx>` +
    `<c:valAx><c:axId val="2"/><c:scaling><c:orientation val="minMax"/></c:scaling><c:axPos val="l"/>` +
    `<c:numFmt formatCode="General" sourceLinked="0"/><c:crossAx val="1"/><c:crosses val="autoZero"/><c:crossBetween val="between"/></c:valAx>`
  const options = chartType === 'bar' ? '<c:barDir val="col"/><c:grouping val="clustered"/>' :
    chartType === 'line' ? '<c:grouping val="standard"/>' : '<c:varyColors val="1"/>'
  const axisIds = chartType === 'pie' ? '' : '<c:axId val="1"/><c:axId val="2"/>'
  const xml = `<c:chartSpace xmlns:c="${CANONICAL_CHART_NS}" xmlns:a="${CANONICAL_DRAWING_A_NS}" xmlns:r="${CANONICAL_REL_NS}">` +
    `<c:chart>${titleXml}<c:plotArea><c:layout/><${tag}>${options}${seriesXml}${axisIds}</${tag}>${axes}</c:plotArea>` +
    `<c:plotVisOnly val="1"/></c:chart></c:chartSpace>`
  return Buffer.from(xml, 'utf8')
}

/**
 * Render an inline `<w:r><w:drawing>...</w:drawing></w:r>` run referencing a chart part relationship.
 */
export function renderAuthoredChartDrawingRunXml(
  relationshipId: string,
  docPrId: number,
  docPrName: string
): string {
  assertXmlText(docPrName)
  return `<w:r><w:drawing><wp:inline xmlns:wp="${CANONICAL_DRAWING_WP_NS}" xmlns:a="${CANONICAL_DRAWING_A_NS}" xmlns:r="${CANONICAL_REL_NS}">` +
    `<wp:extent cx="3429000" cy="2095500"/>` +
    `<wp:docPr id="${docPrId}" name="${svgEscape(docPrName)}"/>` +
    `<a:graphic><a:graphicData uri="${CANONICAL_CHART_NS}">` +
    `<c:chart xmlns:c="${CANONICAL_CHART_NS}" r:id="${svgEscape(relationshipId)}"/>` +
    `</a:graphicData></a:graphic></wp:inline></w:drawing></w:r>`
}

