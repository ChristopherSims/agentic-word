import { Image } from '@tiptap/extension-image'
import { Mark } from '@tiptap/core'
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
 * Source-run provenance mark for text inside mixed-image paragraphs. Model
 * only: never parses from or renders to HTML, so the renderer can edit text
 * freely while the main process retains the source-run binding identity.
 */
export const WordRunMark = Mark.create({
  name: WORD_RUN_MARK,
  inclusive: false,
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
