import { Image } from '@tiptap/extension-image'
import { Mark, Node, mergeAttributes } from '@tiptap/core'
import { wordDrawingEffectsPreview } from './word-drawing-effects-preview'
import { isWordImageSize, isWordImageRunBinding, isWordAnchoredRunImage, WORD_RUN_MARK } from './ooxml-complex-content'

/** The editor and canonical serializer use identical bounded pixel dimensions. */
export const CanonicalImage = Image.extend({
  addAttributes() {
    const dimension = (key: 'width' | 'height') => ({
      default: null,
      parseHTML: (element: HTMLElement) => {
        const raw = element.getAttribute(key)
        const value = raw !== null && /^\d+$/.test(raw) ? Number(raw) : null
        return isWordImageSize(value) ? value : null
      },
      renderHTML: (attrs: Record<string, unknown>) => isWordImageSize(attrs[key]) ? { [key]: attrs[key] } : {}
    })
    return { ...this.parent?.(), width: dimension('width'), height: dimension('height') }
  }
})

/**
 * Inline image node for mixed-content paragraphs: multiple drawings inside
 * one physical source paragraph, one model block. The `wordImageRun` /
 * `wordAnchorRun` attrs carry run-level binding provenance owned by the main
 * process; they never parse from or render to HTML (no renderer XML or
 * offset authority). Identity for the paragraph block lives on the paragraph
 * node's `blockId` attr plus the `wordImageRuns` binding.
 */
export const CanonicalInlineImage = CanonicalImage.extend({
  name: 'inlineImage',
  inline: true,
  group: 'inline',
  addAttributes() {
    return {
      ...this.parent?.(),
      /** Ordinal of the source `w:r` inside the paragraph; model-only. */
      runOrdinal: {
        default: null,
        parseHTML: (element: HTMLElement) => {
          const raw = element.getAttribute('data-run-ordinal')
          const value = raw !== null && /^\d+$/.test(raw) ? Number(raw) : null
          return Number.isInteger(value) && (value as number) >= 0 && (value as number) <= 255 ? value : null
        },
        renderHTML: () => ({})
      },
      wordImageRun: {
        default: null,
        parseHTML: () => null,
        renderHTML: () => ({})
      },
      wordAnchorRun: {
        default: null,
        parseHTML: () => null,
        renderHTML: () => ({})
      }
    }
  }
})

/**
 * Inline anchored image node. `anchoredImage` is INLINE-ONLY: a standalone
 * anchored picture is modeled as a source-bound `paragraph` block (1 physical
 * source block : 1 top-level model block) containing exactly one
 * `anchoredImage` inline node, with the durable `WordAnchoredImage` binding
 * on the paragraph's `wordAnchorStandalone` attr. This keeps the schema free
 * of an impossible dual-group node with one name.
 */
export const CanonicalAnchoredInlineImage = CanonicalInlineImage.extend({
  name: 'anchoredImage',
  renderHTML({ node, HTMLAttributes }) {
    const effects = wordDrawingEffectsPreview(node.attrs.wordEffects)
    return ['img', mergeAttributes(this.options.HTMLAttributes, HTMLAttributes,
      effects ? { style: [HTMLAttributes.style, effects].filter(Boolean).join(';') } : {})]
  },
  addAttributes() {
    // Placement attrs are authored/editable model data (validated by the
    // canonical schema and the compile adapters); they never parse from or
    // render to HTML so markup cannot forge anchor semantics.
    const modelOnly = { default: null as unknown, parseHTML: () => null, renderHTML: () => ({}) }
    return {
      ...this.parent?.(),
      wrap: { ...modelOnly },
      wrapText: { ...modelOnly },
      distance: { ...modelOnly },
      effectExtent: { ...modelOnly },
      wordAnchorGeometry: { ...modelOnly },
      /**
       * Authored polygon wrap (`WordAuthoredPolygonWrap` | null) and bounded
       * visual effects (`WordDrawingEffects` | null). Authored model data,
       * validated by the anchored structural edit contract; never captured
       * provenance (that stays on read-only `wordAnchorGeometry`).
       */
      wordWrapPolygon: { ...modelOnly },
      wordEffects: { ...modelOnly },
      behindDoc: { ...modelOnly },
      positionH: { ...modelOnly },
      positionV: { ...modelOnly }
    }
  }
})

/** Guards for programmatic binding updates on `inlineImage` nodes. */
export const isInlineImageBinding = isWordImageRunBinding
export const isInlineAnchorBinding = isWordAnchoredRunImage

/**
 * Source-bound inline OOXML objects and immutable typed source slots: equations
 * (Office Math), charts, SmartArt diagrams, embedded OLE payloads, and the
 * non-object source content that shares a paragraph with them — pictures,
 * native field frames, tracked-change wrappers and zero-output markers
 * (bookmarks, comment ranges, line breaks). One physical source child imports
 * as ONE inline `wordObject` node whose `wordObject` attr is the captured
 * provenance binding (exact `wp:docPr` id/name, relationship ids, resolved
 * INTERNAL part names with sizes and sha256 checksums, or the exact byte pin
 * for a slot with no side part).
 *
 * Provenance rules:
 * - Only internal package parts are captured. External/linked targets
 *   (`r:link`, `TargetMode="External"`, URL-shaped targets) are refused at
 *   import, so nothing here can ever load a remote resource.
 * - Embedded payloads are never opened, parsed or executed: only the part
 *   name, byte length and checksum are recorded.
 * - Field instructions are never captured, parsed or executed; only the frame
 *   shape and a structure pin are recorded.
 * - Equations expose a bounded editable value (`text` mapped onto the
 *   captured `m:t` runs, or a per-token `equationTokens` edit). Charts
 *   expose their captured title and series caches, SmartArt its node texts
 *   and pictures their alt text/extents — all bounded, schema-validated
 *   re-texting compiled against the pinned bytes. Embedded OLE payloads stay
 *   strictly read-only (never opened, parsed or executed), and
 *   fields/revisions/markers are read-only provenance: their bytes are
 *   preserved byte-for-byte, which is NOT an editing capability and is never
 *   reported as one.
 * - Objects with a verified deterministic visual rendering (equation trees,
 *   chart SVG previews, picture/OLE preview images) render that content and
 *   carry `data-word-object-rendered="true"`; the preview/print gate permits
 *   exactly those and keeps blocking every other object marker.
 */
export const WORD_INLINE_OBJECT_KINDS = ['equation', 'chart', 'diagram', 'embedded', 'drawing', 'field', 'revision', 'marker'] as const
export type WordInlineObjectKind = (typeof WORD_INLINE_OBJECT_KINDS)[number]

const MAX_OBJECT_PARTS = 4
const MAX_OBJECT_RELATIONSHIPS = 8
const MAX_OBJECT_PART_BYTES = 16 * 1024 * 1024
const MAX_EQUATION_RUNS = 512
const MAX_EQUATION_TEXT = 4096
const MAX_OBJECT_TEXT = 240

const isChecksum = (value: unknown): value is string =>
  typeof value === 'string' && /^sha256:[a-f0-9]{64}$/.test(value)
const isRelationshipId = (value: unknown): value is string =>
  typeof value === 'string' && /^[a-zA-Z0-9_.-]{1,128}$/.test(value)
/** Bounded control-character-free text without markup authority. */
const isBoundedText = (value: unknown, limit: number): value is string =>
  typeof value === 'string' && value.length > 0 && value.length <= limit &&
  !/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/.test(value)
const isPartName = (value: unknown): value is string =>
  typeof value === 'string' && value.length > 0 && value.length <= 300 && !value.startsWith('/') &&
  !/\\|[\u0000-\u0020]|[?#%]/.test(value) && !value.split('/').includes('..')
const isCount = (value: unknown, limit: number): value is number =>
  Number.isInteger(value) && (value as number) >= 0 && (value as number) <= limit
const hasOnlyKeys = (value: Record<string, unknown>, keys: string[]): boolean =>
  Object.keys(value).every(key => keys.includes(key))

/** One resolved INTERNAL package part referenced by a captured inline object. */
export interface WordInlineObjectPart {
  relationshipId: string
  partName: string
  /** Relationship type URI asserted by the verified package relationships. */
  relationshipType: string
  byteLength: number
  checksum: string
}
export function isWordInlineObjectPart(value: unknown): value is WordInlineObjectPart {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false
  const part = value as Record<string, unknown>
  if (!hasOnlyKeys(part, ['relationshipId', 'partName', 'relationshipType', 'byteLength', 'checksum'])) return false
  return isRelationshipId(part.relationshipId) && isPartName(part.partName) &&
    isBoundedText(part.relationshipType, 300) && isCount(part.byteLength, MAX_OBJECT_PART_BYTES) &&
    (part.byteLength as number) > 0 && isChecksum(part.checksum)
}

/** Structured OMML slot of one captured `m:t` token. */
export interface WordEquationToken {
  index: number
  text: string
  /** Slot path, e.g. `run`, `fraction/numerator`, `radical/radicand`. */
  structure: string
}
const isWordEquationToken = (value: unknown): value is WordEquationToken => {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false
  const token = value as Record<string, unknown>
  return hasOnlyKeys(token, ['index', 'text', 'structure']) && isCount(token.index, MAX_EQUATION_RUNS) &&
    typeof token.text === 'string' && token.text.length <= MAX_EQUATION_TEXT &&
    !/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/.test(token.text) &&
    typeof token.structure === 'string' && token.structure.length > 0 && token.structure.length <= 240 &&
    /^[a-zA-Z/]+$/.test(token.structure)
}

/** Deterministic structured rendering tree of a captured equation. */
export interface WordEquationTreeNode {
  type: 'group' | 'run' | 'fraction' | 'radical' | 'superscript' | 'subscript' | 'subSup' |
    'nary' | 'delimiter' | 'matrix' | 'matrixRow'
  text?: string
  char?: string
  charEnd?: string
  children?: WordEquationTreeNode[]
}
const WORD_EQUATION_TREE_TYPES = ['group', 'run', 'fraction', 'radical', 'superscript', 'subscript',
  'subSup', 'nary', 'delimiter', 'matrix', 'matrixRow'] as const
export function isWordEquationTreeNode(value: unknown, depth = 0): value is WordEquationTreeNode {
  if (!value || typeof value !== 'object' || Array.isArray(value) || depth > 24) return false
  const node = value as Record<string, unknown>
  if (!hasOnlyKeys(node, ['type', 'text', 'char', 'charEnd', 'children'])) return false
  if (!(WORD_EQUATION_TREE_TYPES as readonly unknown[]).includes(node.type)) return false
  if (node.text !== undefined && (typeof node.text !== 'string' || node.text.length > MAX_EQUATION_TEXT ||
    /[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/.test(node.text))) return false
  if (node.char !== undefined && (typeof node.char !== 'string' || !node.char.length || node.char.length > 8)) return false
  if (node.charEnd !== undefined && (typeof node.charEnd !== 'string' || !node.charEnd.length || node.charEnd.length > 8)) return false
  if (node.children !== undefined && (!Array.isArray(node.children) || node.children.length > 512 ||
    !(node.children as unknown[]).every(child => isWordEquationTreeNode(child, depth + 1)))) return false
  return true
}

/**
 * Bounded equation structure pin. `shapeChecksum` is the sha256 of the
 * captured math XML with every `m:t` text blanked, so it is invariant under
 * the supported text edits while still pinning every other byte (element
 * order, `m:rPr`, attributes, nested structures). `tokens` is the per-`m:t`
 * slot view enabling structured edits; `tree` is the deterministic rendering
 * tree: present exactly when the equation has a verified visual rendering.
 */
export interface WordEquationObject {
  version: 1
  /** Captured `m:t` element count; text edits never change it. */
  runCount: number
  shapeChecksum: string
  /** Math outside the bounded editable subset (no text runs or oversized). */
  readOnly?: true
  tokens?: WordEquationToken[]
  tree?: WordEquationTreeNode
}
export function isWordEquationObject(value: unknown): value is WordEquationObject {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false
  const equation = value as Record<string, unknown>
  if (!hasOnlyKeys(equation, ['version', 'runCount', 'shapeChecksum', 'readOnly', 'tokens', 'tree'])) return false
  if (equation.version !== 1 || (equation.readOnly !== undefined && equation.readOnly !== true)) return false
  if (!isCount(equation.runCount, MAX_EQUATION_RUNS) || !isChecksum(equation.shapeChecksum)) return false
  if (equation.tokens !== undefined && (!Array.isArray(equation.tokens) ||
    equation.tokens.length > MAX_EQUATION_RUNS ||
    !(equation.tokens as unknown[]).every(isWordEquationToken) ||
    (equation.tokens as WordEquationToken[]).some((token, index) => token.index !== index))) return false
  if (equation.tree !== undefined && !isWordEquationTreeNode(equation.tree)) return false
  return true
}

/** Bounded chart series cache: display name, category labels, cached values. */
export interface WordChartSeries {
  name: string | null
  categories: string[]
  values: string[]
}
const isChartValue = (value: unknown): value is string =>
  typeof value === 'string' && value.length <= 64 &&
  (value === '' || /^-?\d+(\.\d+)?([eE][+-]?\d+)?$/.test(value))
const isChartLabel = (value: unknown): value is string =>
  typeof value === 'string' && value.length <= 240 &&
  !/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/.test(value)
export function isWordChartSeries(value: unknown): value is WordChartSeries {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false
  const series = value as Record<string, unknown>
  if (!hasOnlyKeys(series, ['name', 'categories', 'values'])) return false
  if (series.name !== null && !isChartLabel(series.name)) return false
  return Array.isArray(series.categories) && series.categories.length <= 4096 &&
    (series.categories as unknown[]).every(isChartLabel) &&
    Array.isArray(series.values) && series.values.length <= 4096 &&
    (series.values as unknown[]).every(isChartValue)
}

/**
 * Chart provenance with a bounded editing surface: the captured title and
 * per-series caches (display data, never a formula source) may be re-authored
 * through a `chart` object edit; everything else in the part (styling,
 * relationships, structure, unmodeled XML) is preserved byte-for-byte. `svg`
 * is the deterministic verified preview: present exactly when the chart
 * family is simple (bar/line/pie), every cached value is numeric and no
 * external data is referenced.
 */
export interface WordChartObject {
  version: 1
  relationshipId: string
  partName: string
  byteLength: number
  checksum: string
  seriesCount: number
  pointCount: number
  /** The chart references external data; it is never resolved or read. */
  externalData: boolean
  chartType?: 'bar' | 'line' | 'pie'
  title?: string
  series?: WordChartSeries[]
  svg?: string
}
export function isWordChartObject(value: unknown): value is WordChartObject {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false
  const chart = value as Record<string, unknown>
  if (!hasOnlyKeys(chart, ['version', 'relationshipId', 'partName', 'byteLength', 'checksum',
    'seriesCount', 'pointCount', 'externalData', 'chartType', 'title', 'series', 'svg'])) return false
  if (!(chart.version === 1 && isRelationshipId(chart.relationshipId) && isPartName(chart.partName) &&
    isCount(chart.byteLength, MAX_OBJECT_PART_BYTES) && (chart.byteLength as number) > 0 && isChecksum(chart.checksum) &&
    isCount(chart.seriesCount, 128) && isCount(chart.pointCount, 4096) && typeof chart.externalData === 'boolean')) return false
  if (chart.chartType !== undefined && !['bar', 'line', 'pie'].includes(chart.chartType as string)) return false
  if (chart.title !== undefined && !isChartLabel(chart.title)) return false
  if (chart.series !== undefined && (!Array.isArray(chart.series) || chart.series.length > 128 ||
    !(chart.series as unknown[]).every(isWordChartSeries))) return false
  if (chart.svg !== undefined && (typeof chart.svg !== 'string' || chart.svg.length > 262144 ||
    !chart.svg.startsWith('<svg'))) return false
  return true
}

/** Checksummed internal SmartArt drawing part paired with a data part. */
export interface WordDiagramDrawingPart {
  partName: string
  byteLength: number
  checksum: string
}
export function isWordDiagramDrawingPart(value: unknown): value is WordDiagramDrawingPart {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false
  const part = value as Record<string, unknown>
  return hasOnlyKeys(part, ['partName', 'byteLength', 'checksum']) && isPartName(part.partName) &&
    isCount(part.byteLength, MAX_OBJECT_PART_BYTES) && (part.byteLength as number) > 0 && isChecksum(part.checksum)
}

/**
 * Bounded SmartArt (`dgm:dataModel`) capture: the diagram node texts
 * (`a:t` inside `dgm:ptLst`) may be re-authored through a `diagram` object
 * edit; the data part is re-texted in place and every paired cached drawing
 * part (`word/diagrams/drawingN.xml` sharing the data part's numeric suffix)
 * is updated only when `drawingSynced` proved each node text occurs exactly
 * once in its `a:t` runs — otherwise the drawing cache is flagged stale and
 * left byte-for-byte intact. Layout, quickStyle and colors parts are never
 * edited. Diagrams have no verified visual rendering (their layout engine is
 * not modeled), so the visual gate stays closed regardless of edits.
 */
export interface WordDiagramObject {
  version: 1
  nodeTexts: string[]
  drawingParts: WordDiagramDrawingPart[]
  /** Every node text occurs exactly once in each paired drawing part. */
  drawingSynced: boolean
}
export function isWordDiagramObject(value: unknown): value is WordDiagramObject {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false
  const diagram = value as Record<string, unknown>
  if (!hasOnlyKeys(diagram, ['version', 'nodeTexts', 'drawingParts', 'drawingSynced'])) return false
  if (diagram.version !== 1 || typeof diagram.drawingSynced !== 'boolean') return false
  if (!Array.isArray(diagram.nodeTexts) || diagram.nodeTexts.length > 128 ||
    !(diagram.nodeTexts as unknown[]).every(isChartLabel)) return false
  return Array.isArray(diagram.drawingParts) && diagram.drawingParts.length <= 4 &&
    (diagram.drawingParts as unknown[]).every(isWordDiagramDrawingPart)
}

/** Checksummed internal image part used as a verified OLE preview. */
const isPreviewDataUrl = (value: unknown): value is string =>
  typeof value === 'string' && value.length <= 700000 &&
  /^data:image\/(png|jpeg|gif|webp);base64,[a-zA-Z0-9+/=]+$/.test(value)

/** Read-only embedded payload provenance; the payload is never parsed. */
export interface WordEmbeddedObject {
  version: 1
  relationshipId: string
  partName: string
  byteLength: number
  checksum: string
  /** Bounded OLE ProgID metadata only. */
  progId?: string
  /** Bounded `DrawAspect` metadata (`Content`/`Icon`); never a loader hint. */
  drawAspect?: string
  /**
   * Data URI of the checksummed internal preview image (`v:imagedata` /
   * blip fill), when the package carries one in a supported raster format.
   * Its presence is the verified visual rendering of the object.
   */
  preview?: string
}
export function isWordEmbeddedObject(value: unknown): value is WordEmbeddedObject {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false
  const embedded = value as Record<string, unknown>
  if (!hasOnlyKeys(embedded, ['version', 'relationshipId', 'partName', 'byteLength', 'checksum', 'progId',
    'drawAspect', 'preview'])) return false
  return embedded.version === 1 && isRelationshipId(embedded.relationshipId) && isPartName(embedded.partName) &&
    isCount(embedded.byteLength, MAX_OBJECT_PART_BYTES) && (embedded.byteLength as number) > 0 &&
    isChecksum(embedded.checksum) && (embedded.progId === undefined || isBoundedText(embedded.progId, MAX_OBJECT_TEXT)) &&
    (embedded.drawAspect === undefined || isBoundedText(embedded.drawAspect, 60)) &&
    (embedded.preview === undefined || isPreviewDataUrl(embedded.preview))
}

/** Captured provenance for one source-bound inline object. */
export interface WordInlineObject {
  version: 1
  kind: WordInlineObjectKind
  /** True when the object node was newly authored in the editor before its first publication. */
  authored?: true
  /**
   * Monotonic 0-based ordinal of this slot in source order. Object slots can
   * never be inserted, removed or reordered without structural object support,
   * so it is a stable identity (and the anchor for text typed between slots).
   */
  childOrdinal: number
  /** `wp:docPr@id` (or the legacy VML shape id) when present. */
  docPrId: number | null
  /** `wp:docPr@name` when present. */
  docPrName: string | null
  /** Every relationship id asserted by the object element, in source order. */
  relationshipIds: string[]
  /** Resolved internal parts; external targets are never captured. */
  parts: WordInlineObjectPart[]
  equation?: WordEquationObject
  chart?: WordChartObject
  embedded?: WordEmbeddedObject
  drawing?: WordDrawingSlot
  field?: WordFieldSlot
  revision?: WordRevisionSlot
  marker?: WordMarkerSlot
  diagram?: WordDiagramObject
}
export const WORDS_INLINE_OBJECT_KEYS = ['version', 'kind', 'authored', 'childOrdinal', 'docPrId', 'docPrName',
  'relationshipIds', 'parts', 'equation', 'chart', 'embedded', 'drawing', 'field', 'revision', 'marker', 'diagram']
export function isWordInlineObject(value: unknown): value is WordInlineObject {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false
  const binding = value as Record<string, unknown>
  if (!hasOnlyKeys(binding, WORDS_INLINE_OBJECT_KEYS)) return false
  if (binding.version !== 1 || !(WORD_INLINE_OBJECT_KINDS as readonly unknown[]).includes(binding.kind)) return false
  if (binding.authored !== undefined && (binding.authored !== true ||
    !['equation', 'chart', 'diagram'].includes(binding.kind as string))) return false
  if (!isCount(binding.childOrdinal, 10000)) return false
  if (binding.docPrId !== null && !isCount(binding.docPrId, 1000000)) return false
  if (binding.docPrName !== null && !isBoundedText(binding.docPrName, MAX_OBJECT_TEXT)) return false
  if (!Array.isArray(binding.relationshipIds) || binding.relationshipIds.length > MAX_OBJECT_RELATIONSHIPS ||
    !(binding.relationshipIds as unknown[]).every(isRelationshipId)) return false
  if (!Array.isArray(binding.parts) || binding.parts.length > MAX_OBJECT_PARTS ||
    !(binding.parts as unknown[]).every(isWordInlineObjectPart)) return false
  const kind = binding.kind as WordInlineObjectKind
  // Exactly one kind-specific sub-binding, and it must match `kind`. SmartArt
  // carries at most its bounded `diagram` capture (node texts + drawing
  // pins); its provenance stays the four diagram relationships.
  const declared = (['equation', 'chart', 'embedded', 'drawing', 'field', 'revision', 'marker', 'diagram'] as WordInlineObjectKind[])
    .filter(key => binding[key] !== undefined)
  if (kind === 'diagram') {
    if (declared.some(key => key !== 'diagram')) return false
  } else if (declared.length !== 1 || declared[0] !== kind) return false
  if (kind === 'equation' && !isWordEquationObject(binding.equation)) return false
  if (kind === 'chart' && !isWordChartObject(binding.chart)) return false
  if (binding.diagram !== undefined && !isWordDiagramObject(binding.diagram)) return false
  if (kind === 'embedded' && !isWordEmbeddedObject(binding.embedded)) return false
  if (kind === 'drawing' && !isWordDrawingSlot(binding.drawing)) return false
  if (kind === 'field' && !isWordFieldSlot(binding.field)) return false
  if (kind === 'revision' && !isWordRevisionSlot(binding.revision)) return false
  if (kind === 'marker' && !isWordMarkerSlot(binding.marker)) return false
  // A SmartArt frame asserts exactly the four diagram relationships.
  if (kind === 'diagram' && binding.relationshipIds.length !== 4) return false
  // Part-backed kinds: chart / diagram / embedded / drawing. Kinds that live
  // inside the compiled part itself (equation / field / revision / marker)
  // never assert a side part or relationship.
  const partBacked = kind === 'chart' || kind === 'diagram' || kind === 'embedded' || kind === 'drawing'
  if (partBacked) {
    if (!binding.parts.length || !binding.relationshipIds.length) return false
  } else if (binding.parts.length || binding.relationshipIds.length) return false
  return true
}

export type WordAuthoredObjectSpec =
  | { kind: 'equation'; text: string }
  | { kind: 'chart'; chartType?: 'bar' | 'line' | 'pie'; title?: string | null; series: WordChartSeries[] }
  | { kind: 'diagram'; nodeTexts: string[] }

const AUTHORED_PLACEHOLDER_CHECKSUM = `sha256:${'0'.repeat(64)}`
/** sha256(`<m:oMath xmlns:m="http://schemas.openxmlformats.org/officeDocument/2006/math"><m:r><m:t/></m:r></m:oMath>`) */
const AUTHORED_EQUATION_SHAPE_CHECKSUM = 'sha256:967a048238fc089f0c41e188504271828e60917228fc05d2f24f275c34ca1650'

export function isWordAuthoredObjectSpec(value: unknown): value is WordAuthoredObjectSpec {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false
  const spec = value as Record<string, unknown>
  const xmlText = (text: string): boolean =>
    !/[\u0000-\u0008\u000B\u000C\u000E-\u001F\uFFFE\uFFFF]|[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/.test(text)
  if (spec.kind === 'equation') {
    return hasOnlyKeys(spec, ['kind', 'text']) && isWordInlineObjectText(spec.text) && spec.text.length > 0 && xmlText(spec.text)
  }
  if (spec.kind === 'chart') {
    if (!hasOnlyKeys(spec, ['kind', 'chartType', 'title', 'series'])) return false
    if (spec.chartType !== undefined && !['bar', 'line', 'pie'].includes(spec.chartType as string)) return false
    if (spec.title !== undefined && spec.title !== null && (!isChartLabel(spec.title) || !xmlText(spec.title as string))) return false
    return Array.isArray(spec.series) && spec.series.length > 0 && spec.series.length <= 32 &&
      (spec.chartType !== 'pie' || spec.series.length === 1) &&
      spec.series.reduce((sum: number, entry: unknown) => sum + (isWordChartSeries(entry)
        ? entry.categories.length + entry.values.length : 4097), 0) <= 4096 &&
      (spec.series as unknown[]).every(entry => isWordChartSeries(entry) &&
        (entry.name === null || xmlText(entry.name)) && entry.categories.every(xmlText) &&
        entry.values.length > 0 && entry.values.length <= 512 &&
        (entry.categories.length === 0 || entry.categories.length === entry.values.length) &&
        entry.values.every(val => val.length > 0 && /^-?\d+(\.\d+)?([eE][+-]?\d+)?$/.test(val) && Number.isFinite(Number(val))) &&
        (spec.chartType !== 'pie' || entry.values.every(val => Number(val) >= 0) && entry.values.some(val => Number(val) > 0)))
  }
  if (spec.kind === 'diagram') {
    return hasOnlyKeys(spec, ['kind', 'nodeTexts']) && Array.isArray(spec.nodeTexts) &&
      spec.nodeTexts.length > 0 && spec.nodeTexts.length <= 128 &&
      (spec.nodeTexts as unknown[]).every(text => isChartLabel(text) && (text as string).length > 0 && xmlText(text as string))
  }
  return false
}

/**
 * Create a validated `WordInlineObject` binding for a newly authored inline object
 * (`equation`, `chart`, or `diagram`) before its first publication.
 */
export function createAuthoredWordObjectBinding(spec: WordAuthoredObjectSpec, childOrdinal = 0): WordInlineObject {
  if (!isWordAuthoredObjectSpec(spec)) throw new Error('Invalid Word authored object specification')
  const safeOrdinal = Number.isInteger(childOrdinal) && childOrdinal >= 0 && childOrdinal <= 10000 ? childOrdinal : 0
  if (spec.kind === 'equation') {
    return {
      version: 1,
      kind: 'equation',
      authored: true,
      childOrdinal: safeOrdinal,
      docPrId: null,
      docPrName: null,
      relationshipIds: [],
      parts: [],
      equation: {
        version: 1,
        runCount: 1,
        shapeChecksum: AUTHORED_EQUATION_SHAPE_CHECKSUM,
        tokens: [{ index: 0, text: spec.text, structure: 'run' }],
        tree: { type: 'run', text: spec.text }
      }
    }
  }
  if (spec.kind === 'chart') {
    const chartType = spec.chartType ?? 'bar'
    const pointCount = spec.series.reduce((sum, entry) => sum + entry.values.length, 0)
    const relType = 'http://schemas.openxmlformats.org/officeDocument/2006/relationships/chart'
    return {
      version: 1,
      kind: 'chart',
      authored: true,
      childOrdinal: safeOrdinal,
      docPrId: 1,
      docPrName: spec.title || 'Chart 1',
      relationshipIds: ['rIdAuthoredChart'],
      parts: [{
        relationshipId: 'rIdAuthoredChart',
        partName: 'word/charts/chart1.xml',
        relationshipType: relType,
        byteLength: 1,
        checksum: AUTHORED_PLACEHOLDER_CHECKSUM
      }],
      chart: {
        version: 1,
        relationshipId: 'rIdAuthoredChart',
        partName: 'word/charts/chart1.xml',
        byteLength: 1,
        checksum: AUTHORED_PLACEHOLDER_CHECKSUM,
        seriesCount: spec.series.length,
        pointCount,
        externalData: false,
        chartType,
        ...(spec.title ? { title: spec.title } : {}),
        series: structuredClone(spec.series)
      }
    }
  }
  const relBase = 'http://schemas.openxmlformats.org/officeDocument/2006/relationships'
  return {
    version: 1,
    kind: 'diagram',
    authored: true,
    childOrdinal: safeOrdinal,
    docPrId: 1,
    docPrName: 'Diagram 1',
    relationshipIds: ['rIdAuthoredDm', 'rIdAuthoredLo', 'rIdAuthoredQs', 'rIdAuthoredCs'],
    parts: [
      { relationshipId: 'rIdAuthoredDm', partName: 'word/diagrams/data1.xml', relationshipType: `${relBase}/diagramData`, byteLength: 1, checksum: AUTHORED_PLACEHOLDER_CHECKSUM },
      { relationshipId: 'rIdAuthoredLo', partName: 'word/diagrams/layout1.xml', relationshipType: `${relBase}/diagramLayout`, byteLength: 1, checksum: AUTHORED_PLACEHOLDER_CHECKSUM },
      { relationshipId: 'rIdAuthoredQs', partName: 'word/diagrams/quickStyle1.xml', relationshipType: `${relBase}/diagramQuickStyle`, byteLength: 1, checksum: AUTHORED_PLACEHOLDER_CHECKSUM },
      { relationshipId: 'rIdAuthoredCs', partName: 'word/diagrams/colors1.xml', relationshipType: `${relBase}/diagramColors`, byteLength: 1, checksum: AUTHORED_PLACEHOLDER_CHECKSUM }
    ],
    diagram: {
      version: 1,
      nodeTexts: [...spec.nodeTexts],
      drawingParts: [],
      drawingSynced: true
    }
  }
}

/**
 * Read-only picture provenance for a `w:drawing` whose graphic payload is a
 * picture inside an object paragraph. The image part is resolved and pinned
 * exactly like a chart part; the drawing itself is never edited here (the
 * standalone/mixed image adapters own picture editing).
 */
export interface WordDrawingSlot {
  version: 1
  frame: 'inline' | 'anchor'
  /**
   * sha256 of the exact captured `w:drawing` bytes. A bounded `drawing`
   * object edit (alt text / extent) rewrites only the `wp:docPr` and
   * `wp:extent`/`a:ext` attributes and re-pins this checksum.
   */
  checksum: string
  /** Captured `wp:docPr@descr` / `@title` (null = attribute absent). */
  descr?: string | null
  title?: string | null
  /** Captured `wp:extent` extents in EMU (null = no extent element). */
  cx?: number | null
  cy?: number | null
  /**
   * Data URI of the checksummed internal image part in a supported raster
   * format: the verified visual rendering of the picture.
   */
  preview?: string
}
export function isWordDrawingSlot(value: unknown): value is WordDrawingSlot {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false
  const drawing = value as Record<string, unknown>
  if (!hasOnlyKeys(drawing, ['version', 'frame', 'checksum', 'descr', 'title', 'cx', 'cy', 'preview'])) return false
  if (!(drawing.version === 1 && (drawing.frame === 'inline' || drawing.frame === 'anchor') &&
    isChecksum(drawing.checksum))) return false
  const alt = (key: 'descr' | 'title') => drawing[key] === undefined || drawing[key] === null ||
    (typeof drawing[key] === 'string' && (drawing[key] as string).length <= 500 &&
    !/[\u0000-\u001F\u007F]/.test(drawing[key] as string))
  const emu = (key: 'cx' | 'cy') => drawing[key] === undefined || drawing[key] === null ||
    isCount(drawing[key], 99999999)
  return alt('descr') && alt('title') && emu('cx') && emu('cy') &&
    (drawing.preview === undefined || isPreviewDataUrl(drawing.preview))
}

/**
 * Read-only native field frame (`w:fldSimple`, or a complex `w:fldChar`
 * delimited frame) captured inside an object paragraph. The instruction is
 * never captured, parsed or executed. `shapeChecksum` hashes the captured
 * frame bytes with the cached result text (`w:t`) blanked, so the instruction
 * and structure stay pinned here while the cached display text remains owned
 * by the existing field-catalog operation.
 */
export interface WordFieldSlot {
  version: 1
  form: 'simple' | 'complex'
  /** `w:fldLock` was present on the frame. */
  locked: boolean
  shapeChecksum: string
  /**
   * Inspection-only copy of the cached result text (`w:t` runs) at capture
   * time. The instruction is never captured or executed, and the cached text
   * stays owned by the field-catalog operation — this adapter never writes it.
   */
  cachedText?: string
}
export function isWordFieldSlot(value: unknown): value is WordFieldSlot {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false
  const field = value as Record<string, unknown>
  if (!hasOnlyKeys(field, ['version', 'form', 'locked', 'shapeChecksum', 'cachedText'])) return false
  return field.version === 1 && (field.form === 'simple' || field.form === 'complex') &&
    typeof field.locked === 'boolean' && isChecksum(field.shapeChecksum) &&
    (field.cachedText === undefined || (typeof field.cachedText === 'string' && field.cachedText.length <= 1024 &&
    !/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/.test(field.cachedText)))
}

/** Tracked-change wrappers modeled as immutable slots. */
export const WORD_REVISION_CHANGES = ['insert', 'delete', 'moveFrom', 'moveTo'] as const
export type WordRevisionChange = (typeof WORD_REVISION_CHANGES)[number]

/**
 * Read-only tracked-change wrapper (`w:ins` / `w:del` / `w:moveFrom` /
 * `w:moveTo`) captured inside an object paragraph. Accepting or rejecting a
 * revision is owned by the annotation catalog and changes these bytes; the
 * adapter never repairs after accept, so a resolved revision requires
 * reopening the document.
 */
export interface WordRevisionSlot {
  version: 1
  change: WordRevisionChange
  /** sha256 of the exact captured wrapper bytes (never edited here). */
  checksum: string
  /**
   * Inspection-only copy of the wrapped text at capture time. Accept/reject
   * stays owned by the annotation catalog; this adapter never writes it.
   */
  text?: string
}
export function isWordRevisionSlot(value: unknown): value is WordRevisionSlot {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false
  const revision = value as Record<string, unknown>
  if (!hasOnlyKeys(revision, ['version', 'change', 'checksum', 'text'])) return false
  return revision.version === 1 && (WORD_REVISION_CHANGES as readonly unknown[]).includes(revision.change) &&
    isChecksum(revision.checksum) &&
    (revision.text === undefined || (typeof revision.text === 'string' && revision.text.length <= 1024 &&
    !/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/.test(revision.text)))
}

/** Zero-or-minimal-output inline source markers. */
export const WORD_MARKER_ROLES = ['bookmarkStart', 'bookmarkEnd', 'commentRangeStart', 'commentRangeEnd',
  'commentReference', 'lineBreak'] as const
export type WordMarkerRole = (typeof WORD_MARKER_ROLES)[number]

/**
 * Read-only inline source marker: content that must be preserved byte-exactly
 * and that no side part backs (bookmarks, comment range/reference markers,
 * line breaks). Nothing here is interpreted or executed.
 */
export interface WordMarkerSlot {
  version: 1
  role: WordMarkerRole
  /** sha256 of the exact captured bytes (never edited). */
  checksum: string
}
export function isWordMarkerSlot(value: unknown): value is WordMarkerSlot {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false
  const marker = value as Record<string, unknown>
  if (!hasOnlyKeys(marker, ['version', 'role', 'checksum'])) return false
  return marker.version === 1 && (WORD_MARKER_ROLES as readonly unknown[]).includes(marker.role) &&
    isChecksum(marker.checksum)
}

/** Bounded model text for the editable equation value (`null` = not editable). */
export function isWordInlineObjectText(value: unknown): value is string {
  return typeof value === 'string' && value.length <= MAX_EQUATION_TEXT &&
    !/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/.test(value)
}

/**
 * True only for a slot exposing the bounded editable equation text. Every
 * other kind (chart, diagram, embedded, picture, field, revision, marker) is
 * read-only provenance and refuses an edit.
 */
export function isWordEditableInlineObject(value: unknown): value is WordInlineObject {
  return isWordInlineObject(value) && value.kind === 'equation' && value.equation?.readOnly !== true
}

// ─── Bounded object edits (model-only `edit` attr payloads) ──────────────

/**
 * Bounded per-kind edit payload carried by the model-only `edit` attr of a
 * `wordObject` node. Compiled by the main-process adapter against the
 * captured bytes; anything outside these shapes refuses.
 */
export type WordObjectEdit =
  /** Re-text every captured `m:t` run by index (structure untouched). */
  | { kind: 'equationTokens'; tokens: string[] }
  /** Re-text the captured chart title and/or series names/cached values. */
  | { kind: 'chart'; title?: string | null; series?: Array<{ name?: string | null; values?: string[] }> }
  /** Re-author the captured SmartArt node texts (`dgm:ptLst` `a:t` runs). */
  | { kind: 'diagram'; nodeTexts: string[] }
  /** Re-author picture alt text and/or extents (EMU). */
  | { kind: 'drawing'; descr?: string | null; title?: string | null; cx?: number | null; cy?: number | null }

export function isWordObjectEdit(value: unknown): value is WordObjectEdit {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false
  const edit = value as Record<string, unknown>
  const tokenText = (entry: unknown): entry is string => typeof entry === 'string' && isWordInlineObjectText(entry)
  if (edit.kind === 'equationTokens') {
    return hasOnlyKeys(edit, ['kind', 'tokens']) && Array.isArray(edit.tokens) &&
      edit.tokens.length > 0 && edit.tokens.length <= 512 && (edit.tokens as unknown[]).every(tokenText) &&
      (edit.tokens as string[]).join('').length <= 4096
  }
  if (edit.kind === 'chart') {
    if (!hasOnlyKeys(edit, ['kind', 'title', 'series'])) return false
    if (edit.title !== undefined && edit.title !== null && !isChartLabel(edit.title)) return false
    if (edit.series === undefined) return edit.title !== undefined
    if (!Array.isArray(edit.series) || edit.series.length > 128) return false
    return (edit.series as unknown[]).every(series => {
      if (!series || typeof series !== 'object' || Array.isArray(series)) return false
      const entry = series as Record<string, unknown>
      if (!hasOnlyKeys(entry, ['name', 'values'])) return false
      if (entry.name !== undefined && entry.name !== null && !isChartLabel(entry.name)) return false
      if (entry.values === undefined) return entry.name !== undefined
      return Array.isArray(entry.values) && entry.values.length > 0 && entry.values.length <= 4096 &&
        (entry.values as unknown[]).every(value => typeof value === 'string' && (value as string).length > 0 &&
          (value as string).length <= 64 && /^-?\d+(\.\d+)?([eE][+-]?\d+)?$/.test(value as string))
    })
  }
  if (edit.kind === 'diagram') {
    return hasOnlyKeys(edit, ['kind', 'nodeTexts']) && Array.isArray(edit.nodeTexts) &&
      edit.nodeTexts.length <= 128 && (edit.nodeTexts as unknown[]).every(isChartLabel)
  }
  if (edit.kind === 'drawing') {
    if (!hasOnlyKeys(edit, ['kind', 'descr', 'title', 'cx', 'cy'])) return false
    const alt = (key: 'descr' | 'title') => edit[key] === undefined || edit[key] === null ||
      (typeof edit[key] === 'string' && (edit[key] as string).length <= 500 &&
      !/[\u0000-\u001F\u007F]/.test(edit[key] as string))
    const emu = (key: 'cx' | 'cy') => edit[key] === undefined || edit[key] === null ||
      (Number.isInteger(edit[key]) && (edit[key] as number) > 0 && (edit[key] as number) <= 99999999)
    return alt('descr') && alt('title') && emu('cx') && emu('cy') &&
      (edit.descr !== undefined || edit.title !== undefined || edit.cx !== undefined || edit.cy !== undefined)
  }
  return false
}

/**
 * True when the edit targets the binding's kind and the binding captured the
 * structure the edit rewrites (tokens for an equation, title/series caches
 * for a chart, node texts for a diagram, alt/extent identity for a picture).
 */
export function isWordObjectEditForBinding(binding: unknown, edit: unknown): boolean {
  if (!isWordInlineObject(binding) || !isWordObjectEdit(edit)) return false
  switch (edit.kind) {
    case 'equationTokens':
      return binding.kind === 'equation' && binding.equation?.readOnly !== true &&
        !!binding.equation?.tokens && binding.equation.tokens.length === edit.tokens.length
    case 'chart': {
      if (binding.kind !== 'chart' || !binding.chart?.series) return false
      if (edit.title !== undefined && binding.chart.title === undefined) return false
      return !edit.series || edit.series.length <= binding.chart.series.length &&
        edit.series.every((entry, index) =>
          entry.values === undefined || entry.values.length === binding.chart!.series![index].values.length)
    }
    case 'diagram':
      return binding.kind === 'diagram' && !!binding.diagram &&
        binding.diagram.nodeTexts.length === edit.nodeTexts.length && edit.nodeTexts.length > 0
    case 'drawing': {
      if (binding.kind !== 'drawing' || !binding.drawing) return false
      if (edit.descr !== undefined && binding.drawing.descr === undefined) return false
      if (edit.title !== undefined && binding.drawing.title === undefined) return false
      if ((edit.cx !== undefined || edit.cy !== undefined) &&
        (binding.drawing.cx == null || binding.drawing.cy == null)) return false
      return true
    }
    default: return false
  }
}

/** Which bounded edit surface (if any) a binding exposes. */
export function wordObjectEditKind(value: unknown): WordObjectEdit['kind'] | 'equationText' | null {
  if (!isWordInlineObject(value)) return null
  if (value.kind === 'equation') {
    if (value.equation?.readOnly === true) return null
    return value.equation?.tokens ? 'equationTokens' : 'equationText'
  }
  if (value.kind === 'chart' && value.chart?.series) return 'chart'
  if (value.kind === 'diagram' && value.diagram && value.diagram.nodeTexts.length > 0) return 'diagram'
  if (value.kind === 'drawing' && value.drawing &&
    (value.drawing.descr !== undefined || value.drawing.title !== undefined || value.drawing.cx != null)) return 'drawing'
  return null
}

/**
 * True when the binding has a verified deterministic visual rendering:
 * equations with a rendering tree, charts with a verified SVG preview,
 * pictures and embedded objects with a checksummed internal preview image.
 * Only such objects carry `data-word-object-rendered="true"`.
 */
export function wordObjectRendered(value: unknown): boolean {
  if (!isWordInlineObject(value)) return false
  switch (value.kind) {
    case 'equation': return value.equation?.readOnly !== true && !!value.equation?.tree
    case 'chart': return !!value.chart?.svg
    case 'drawing': return !!value.drawing?.preview
    case 'embedded': return !!value.embedded?.preview
    default: return false
  }
}

/** Deterministic display label; never derived from editable text. */
export function wordInlineObjectLabel(value: unknown): string {
  if (!isWordInlineObject(value)) return 'Preserved Word object'
  switch (value.kind) {
    case 'equation': return 'Equation'
    case 'chart': return 'Chart'
    case 'diagram': return 'SmartArt diagram'
    case 'drawing': return 'Picture'
    case 'field': return value.field?.form === 'complex' ? 'Complex field' : 'Field'
    case 'revision': return 'Tracked change'
    case 'marker': return value.marker?.role === 'lineBreak' ? 'Line break'
      : value.marker?.role.startsWith('bookmark') ? 'Bookmark' : 'Comment range'
    default: return 'Embedded object'
  }
}

/** True when a marker slot renders as zero-width content (no visual output). */
export function isWordZeroWidthMarker(value: unknown): boolean {
  if (!isWordInlineObject(value) || value.kind !== 'marker') return false
  return value.marker!.role !== 'lineBreak'
}

/** True when a canonical paragraph carries at least one source-bound object. */
export function isWordObjectParagraph(node: { type?: string; content?: Array<{ type?: string }> } | null | undefined): boolean {
  return !!node && node.type === 'paragraph' && !!node.content?.some(child => child.type === 'wordObject')
}

/**
 * Inline node for one source-bound object/slot inside a captured paragraph.
 * `wordObject` (provenance) and `text` (the bounded editable equation value)
 * are model-only: they never parse from or render to HTML, so paste/DOM
 * markup can never forge a binding or its identity.
 *
 * Every kind renders a `data-word-object` marker. Preview and print refuse any
 * block carrying that marker (no verified visual rendering exists yet), so a
 * placeholder label is never presented as faithful output.
 */
const EMU_PER_PIXEL = 9525
/** Bounded EMU extent to CSS pixels for preview rendering. */
const emuToPx = (value: number | null | undefined): number | null =>
  typeof value === 'number' && Number.isInteger(value) && value > 0 && value <= 99999999
    ? Math.max(1, Math.round(value / EMU_PER_PIXEL)) : null

/**
 * Deterministic DOM spec of a captured equation tree: nested inline spans
 * with fixed structural styles (fraction numerator over denominator, radical
 * overline, sup/sub scripts, n-ary operator, delimiters, matrix grid). This
 * is the verified visual rendering the print gate accepts.
 */
function equationTreeDomSpec(tree: WordEquationTreeNode): Array<string | Record<string, string> | unknown[]> {
  const childrenOf = (node: WordEquationTreeNode) => (node.children ?? []).flatMap(equationTreeDomSpec)
  switch (tree.type) {
    case 'run': return [['span', { class: 'word-eq-run' }, tree.text ?? '']]
    case 'fraction': {
      const [num, den] = tree.children ?? []
      return [['span', { class: 'word-eq-frac', style: 'display:inline-block;vertical-align:middle;text-align:center' },
        ['span', { class: 'word-eq-num', style: 'display:block;border-bottom:1px solid currentColor;padding:0 2px' },
          ...equationTreeDomSpec(num ?? { type: 'group', children: [] })],
        ['span', { class: 'word-eq-den', style: 'display:block;padding:0 2px' },
          ...equationTreeDomSpec(den ?? { type: 'group', children: [] })]]]
    }
    case 'radical': {
      const nodes = tree.children ?? []
      const hasDegree = nodes.length === 2
      const radicand = hasDegree ? nodes[1] : nodes[0]
      return [['span', { class: 'word-eq-rad' },
        ...(hasDegree ? [['span', { class: 'word-eq-deg',
          style: 'font-size:0.7em;vertical-align:top' }, ...equationTreeDomSpec(nodes[0])]] : []),
        ['span', { class: 'word-eq-sign' }, '√'],
        ['span', { class: 'word-eq-radicand', style: 'border-top:1px solid currentColor;padding:0 2px' },
          ...equationTreeDomSpec(radicand ?? { type: 'group', children: [] })]]]
    }
    case 'superscript': case 'subscript': case 'subSup': {
      const [base, sub, sup] = tree.children ?? []
      return [['span', { class: `word-eq-${tree.type}` }, ...equationTreeDomSpec(base ?? { type: 'group', children: [] }),
        ...(tree.type !== 'superscript'
          ? [['sub', { class: 'word-eq-sub' }, ...equationTreeDomSpec(sub ?? { type: 'group', children: [] })]] : []),
        ...(tree.type !== 'subscript'
          ? [['sup', { class: 'word-eq-sup' }, ...equationTreeDomSpec(sup ?? { type: 'group', children: [] })]] : [])]]
    }
    case 'nary': {
      const [sub, sup, body] = tree.children ?? []
      return [['span', { class: 'word-eq-nary' },
        ['span', { class: 'word-eq-op', style: 'font-size:1.4em' }, tree.char ?? '∫'],
        ['sub', {}, ...equationTreeDomSpec(sub ?? { type: 'group', children: [] })],
        ['sup', {}, ...equationTreeDomSpec(sup ?? { type: 'group', children: [] })],
        ...equationTreeDomSpec(body ?? { type: 'group', children: [] })]]
    }
    case 'delimiter':
      return [['span', { class: 'word-eq-delim' }, tree.char ?? '(',
        ['span', { class: 'word-eq-delim-body' }, ...childrenOf(tree)], tree.charEnd ?? ')']]
    case 'matrix':
      return [['span', { class: 'word-eq-delim' }, '['],
        ['span', { class: 'word-eq-matrix', style: 'display:inline-block;vertical-align:middle' },
          ...(tree.children ?? []).map(row => ['span', { class: 'word-eq-row', style: 'display:block;text-align:center' },
            ...(row.children ?? []).map(cell => ['span', { class: 'word-eq-cell',
              style: 'display:inline-block;padding:0 6px' }, ...equationTreeDomSpec(cell)])])],
        ['span', { class: 'word-eq-delim' }, ']']]
    default: return [['span', { class: 'word-eq-group' }, ...childrenOf(tree)]]
  }
}

export const CanonicalInlineObject = Node.create({
  name: 'wordObject',
  group: 'inline',
  inline: true,
  atom: true,
  selectable: true,
  addAttributes: () => ({
    wordObject: { default: null as unknown, parseHTML: () => null, renderHTML: () => ({}) },
    text: { default: null as unknown, parseHTML: () => null, renderHTML: () => ({}) },
    /** Bounded pending object edit (`WordObjectEdit`); model-only. */
    edit: { default: null as unknown, parseHTML: () => null, renderHTML: () => ({}) }
  }),
  renderHTML: ({ node }) => {
    const binding = node.attrs.wordObject
    const label = wordInlineObjectLabel(binding)
    const role = isWordInlineObject(binding) && binding.kind === 'marker' ? binding.marker!.role : null
    // A captured line break keeps its visual meaning in the editing view.
    if (role === 'lineBreak') {
      return ['br', { class: 'word-inline-object', 'data-word-object': 'marker', 'data-word-marker': role, title: label }]
    }
    const rendered = wordObjectRendered(binding)
    const attributes: Record<string, string> = {
      class: 'word-inline-object',
      'data-word-object': isWordInlineObject(binding) ? binding.kind : 'unknown',
      ...(role ? { 'data-word-marker': role } : {}),
      // Verified deterministic visual rendering: the preview/print gate
      // permits exactly these objects; everything else stays blocked.
      ...(rendered ? { 'data-word-object-rendered': 'true' } : {}),
      contenteditable: 'false',
      title: label
    }
    // Bookmarks and comment ranges produce no output in Word: keep them
    // zero-width here too rather than inventing visible content.
    if (isWordZeroWidthMarker(binding)) return ['span', attributes]
    // Verified visual content for rendered kinds.
    if (rendered && isWordInlineObject(binding)) {
      if (binding.kind === 'equation' && binding.equation?.tree) {
        return ['span', { ...attributes, class: 'word-inline-object word-equation' },
          ...equationTreeDomSpec(binding.equation.tree)]
      }
      if (binding.kind === 'chart' && binding.chart?.svg) {
        return ['img', { ...attributes, src: `data:image/svg+xml,${encodeURIComponent(binding.chart.svg)}`,
          alt: binding.chart.title ?? label }]
      }
      if (binding.kind === 'drawing' && binding.drawing?.preview) {
        const width = emuToPx(binding.drawing.cx), height = emuToPx(binding.drawing.cy)
        return ['img', { ...attributes, src: binding.drawing.preview,
          alt: binding.drawing.descr ?? binding.drawing.title ?? '',
          ...(width ? { width: String(width) } : {}), ...(height ? { height: String(height) } : {}) }]
      }
      if (binding.kind === 'embedded' && binding.embedded?.preview) {
        return ['img', { ...attributes, src: binding.embedded.preview,
          alt: binding.embedded.progId ?? label }]
      }
    }
    const text = isWordEditableInlineObject(binding) && isWordInlineObjectText(node.attrs.text) ? node.attrs.text : null
    return ['span', attributes, text !== null && text.length ? `${label}: ${text}` : label]
  },
  // No HTML source of truth: slots are only ever created by the main-process importer.
  parseHTML: () => []
})


/**
 * Source-run provenance mark for text inside mixed-image paragraphs. Model
 * only: never parses from or renders to HTML, so the renderer can edit text
 * freely while the main process retains the source-run binding identity.
 */
export const WordRunMark = Mark.create({
  name: WORD_RUN_MARK,
  inclusive: false,
  /**
   * Composition point for the inline-object node. `WordRunMark` is the one
   * extension from this module that the main canonical schema and the
   * renderer editor each register exactly once (see `canonical-model.ts` and
   * `EditorPanel.tsx`), so composing `CanonicalInlineObject` here keeps both
   * schemas identical without a second registration (a duplicate name would
   * be flattened twice).
   */
  addExtensions() {
    return [CanonicalInlineObject]
  },
  addAttributes() {
    return {
      runOrdinal: {
        default: null,
        parseHTML: () => null,
        renderHTML: () => ({})
      }
    }
  },
  renderHTML() {
    // Marks must render a tag; provenance is invisible and attribute-free.
    return ['span', { 'data-word-run': '' }, 0]
  },
  parseHTML: () => []
})
