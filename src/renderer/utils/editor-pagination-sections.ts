import type { Node as ProseMirrorNode } from '@tiptap/pm/model'
import { isWordSections, type WordColumns } from '../../shared/ooxml-sections'
import { isWordPageLayout, type WordPageLayout } from '../../shared/word-formatting'
import type { EditorPageGeometry, EditorPageSection, EditorPageSectionColumns } from './editor-page-layout'

/**
 * Source-bound section resolution for the editable display.
 *
 * The only geometry authority is the captured `wordSections` catalog: each
 * section carries its verified `layout` (twips) and, for captured documents,
 * the body-block index of the paragraph that carries its `w:sectPr` (the same
 * `wordBlock` indexing the print path uses in `canonicalLayoutSections`).
 * Nothing is inferred: a catalog with an unproven geometry or an unresolvable
 * anchor is refused as a whole and the display falls back to the single
 * global layout, with an explicit limitation. Sections whose page widths
 * differ (including orientation flips) keep their own sheets, but one
 * editable flow cannot re-wrap text at two proven widths, so the resolution
 * reports `sectionWidthReflowUnsupported` and the block layout keeps the
 * container width. Equal-width `w:cols` column sets resolve to display-only
 * CSS column hints; unequal sets cannot be expressed in CSS columns and are
 * reported as `sectionUnequalColumnsUnsupported`.
 */
export interface EditorPageSectionResolution {
  sections: EditorPageSection[]
  /** Section index for each top-level document child. */
  blockSections: number[]
  limitations: string[]
}

export const TWIPS_PER_PIXEL = 15

export function editorGeometryFromWordPageLayout(layout: WordPageLayout, gap: number): EditorPageGeometry {
  return {
    width: layout.width / TWIPS_PER_PIXEL,
    height: layout.height / TWIPS_PER_PIXEL,
    top: layout.top / TWIPS_PER_PIXEL,
    bottom: layout.bottom / TWIPS_PER_PIXEL,
    left: (layout.left + (layout.gutter ?? 0)) / TWIPS_PER_PIXEL,
    right: layout.right / TWIPS_PER_PIXEL,
    gap
  }
}

export function resolveEditorPageSections(
  doc: ProseMirrorNode,
  fallback: EditorPageGeometry
): EditorPageSectionResolution {
  const count = doc.childCount
  const single = (limitations: string[] = []): EditorPageSectionResolution => ({
    sections: [{ geometry: fallback }],
    blockSections: new Array<number>(count).fill(0),
    limitations
  })
  const catalog = (doc.attrs as Record<string, unknown> | undefined)?.wordSections
  if (!isWordSections(catalog) || !catalog.sections.length) return single()
  const layouts = catalog.sections.map(section => section.layout)
  if (layouts.some(layout => !isWordPageLayout(layout))) return single(['sectionGeometryUnproven'])
  const geometries = (layouts as WordPageLayout[]).map(layout => editorGeometryFromWordPageLayout(layout, fallback.gap))
  const limitations = new Set<string>()
  // Vertical pagination stays exact with per-section sheets, but one editable
  // flow cannot re-wrap text at two proven widths (this also covers
  // orientation flips, whose width/height swap): report it, never guess it.
  if (new Set(geometries.map(geometry => geometry.width)).size > 1) {
    limitations.add('sectionWidthReflowUnsupported')
  }

  const blocks: Array<number | null> = []
  doc.forEach(node => {
    const block = (node.attrs as Record<string, unknown> | undefined)?.wordBlock
    blocks.push(Number.isInteger(block) && (block as number) >= 0 ? block as number : null)
  })
  const captured = blocks.some(block => block !== null)
  const blockSections = new Array<number>(count).fill(0)
  let cursor = 0
  for (let index = 0; index < catalog.sections.length - 1; index++) {
    const anchor = catalog.sections[index].anchor
    if (!Number.isInteger(anchor) || (anchor as number) < 0) return single(['sectionAnchorUnresolved'])
    let position = -1
    if (captured) {
      for (let block = cursor; block < blocks.length; block++) {
        if (blocks[block] === anchor) { position = block; break }
      }
    } else if ((anchor as number) >= cursor && (anchor as number) < count) {
      position = anchor as number
    }
    if (position < cursor || position >= count) return single(['sectionAnchorUnresolved'])
    // The anchor paragraph carries the section's `w:sectPr`: it closes this
    // section, so it belongs to it (identical to the print path).
    for (let block = cursor; block <= position; block++) blockSections[block] = index
    cursor = position + 1
  }
  for (let block = cursor; block < count; block++) blockSections[block] = catalog.sections.length - 1

  return {
    sections: catalog.sections.map((section, index) => ({
      geometry: geometries[index],
      startType: section.breakType ?? 'nextPage',
      ...editorSectionColumns(section.columns, layouts[index] as WordPageLayout, limitations)
    })),
    blockSections,
    limitations: Array.from(limitations)
  }
}

/** Word's default column gap (`w:space` absent) is 0.5in = 720 twips. */
const DEFAULT_COLUMN_SPACE_TWIPS = 720

function editorSectionColumns(
  columns: WordColumns | undefined,
  layout: WordPageLayout,
  limitations: Set<string>
): { columns?: EditorPageSectionColumns } {
  if (!columns || columns.count < 2) return {}
  if (columns.equalWidth === false) {
    const entries = columns.widths
    if (!Array.isArray(entries) || entries.length !== columns.count ||
      entries.some(entry => !entry || !Number.isFinite(entry.width) || entry.width <= 0 ||
        (entry.space !== undefined && (!Number.isFinite(entry.space) || entry.space < 0)))) {
      limitations.add('sectionUnequalColumnsUnsupported')
      return {}
    }
    const contentWidthTwips = layout.width - layout.left - layout.right - (layout.gutter ?? 0)
    const widthsTwips = entries.reduce((sum, entry) => sum + entry.width, 0)
    const gapsTwips = entries.slice(0, -1).reduce((sum, entry) => sum + (entry.space ?? DEFAULT_COLUMN_SPACE_TWIPS), 0)
    if (widthsTwips + gapsTwips > contentWidthTwips) {
      limitations.add('sectionUnequalColumnsUnsupported')
      return {}
    }
    const widths = entries.map(entry => entry.width / TWIPS_PER_PIXEL)
    const gaps = entries.slice(0, -1).map(entry => (entry.space ?? DEFAULT_COLUMN_SPACE_TWIPS) / TWIPS_PER_PIXEL)
    return {
      columns: {
        count: columns.count,
        gap: gaps[0] ?? (columns.space ?? DEFAULT_COLUMN_SPACE_TWIPS) / TWIPS_PER_PIXEL,
        separator: columns.separator === true,
        widths,
        gaps
      }
    }
  }
  return {
    columns: {
      count: columns.count,
      gap: (columns.space ?? DEFAULT_COLUMN_SPACE_TWIPS) / TWIPS_PER_PIXEL,
      separator: columns.separator === true
    }
  }
}
