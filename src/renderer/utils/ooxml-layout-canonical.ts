import { effectivePageNumbering, isWordSections, type WordSections } from '../../shared/ooxml-sections'
import type { WordPageLayout } from '../../shared/word-formatting'
import type { OoxmlLayoutColumns, OoxmlLayoutSection, OoxmlLayoutWarning } from './ooxml-layout'
import { deriveLayoutSections } from './ooxml-layout-dom'

/** Canonical section anchors select whole rendered blocks, never arbitrary text offsets. */
export function canonicalLayoutSections(html: string, geometry: WordPageLayout, candidate: unknown): {
  sections: OoxmlLayoutSection[]; catalog: WordSections | null; warnings: OoxmlLayoutWarning[]
} {
  if (candidate == null) return { sections: deriveLayoutSections(html, geometry), catalog: null, warnings: [] }
  if (!isWordSections(candidate)) throw new Error('Invalid canonical section catalog')
  const holder = document.createElement('div')
  holder.innerHTML = html
  const blocks = Array.from(holder.children)
  const authored = blocks.every(block => !block.hasAttribute('data-word-block'))
  let start = 0
  const warnings: OoxmlLayoutWarning[] = []
  const sections = candidate.sections.map((section, sectionIndex): OoxmlLayoutSection => {
    if (!section.layout) throw new Error(`Section ${sectionIndex + 1} has no verified page geometry`)
    let end: number
    if (section.anchor === -1) {
      if (sectionIndex !== candidate.sections.length - 1) throw new Error('Only the final section can end at the document body')
      end = blocks.length
    } else {
      const index = authored ? section.anchor ?? -1 : blocks.findIndex((block, index) => index >= start &&
        block.getAttribute('data-word-block') === String(section.anchor))
      if (!Number.isInteger(index) || index >= blocks.length) throw new Error(`Section ${sectionIndex + 1} has an invalid rendered carrier`)
      if (index < start) throw new Error(`Section ${sectionIndex + 1} has no rendered source-bound carrier`)
      end = index + 1
    }
    let columns: OoxmlLayoutColumns | undefined
    if (section.columns && section.columns.count > 1) {
      // Unequal sets project their actual per-column widths; the measured
      // column-slot packer lays out each width exactly (no equalization).
      columns = {
        count: section.columns.count, space: section.columns.space,
        separator: section.columns.separator,
        widths: section.columns.equalWidth === false
          ? section.columns.widths!.map(column => ({ width: column.width, space: column.space }))
          : undefined
      }
    }
    // Shared pageNumbering contract (`w:pgNumType`): an explicit `start`
    // resets the counter on the declaring section only; the FORMAT carries
    // forward from the nearest previous declaration (effectivePageNumbering).
    // The source-bound opaque marker fails closed: chapter composites,
    // unsupported formats, malformed starts or nonempty source content are
    // never approximated with an invented decimal label.
    if (section.pageNumberingOpaque === true) {
      throw new Error(`Section ${sectionIndex + 1} has source page numbering this editor cannot model`)
    }
    const numbering = effectivePageNumbering(candidate, sectionIndex)
    const contentHtml = blocks.slice(start, end).map(block => block.outerHTML).join('')
    start = end
    return { contentHtml, geometry: section.layout, startType: section.breakType ?? 'nextPage',
      titlePage: section.titlePage === true, columns,
      pageNumberStart: section.pageNumbering?.start,
      pageNumberFormat: numbering.format === 'decimal' ? undefined : numbering.format }
  })
  if (start !== blocks.length) throw new Error('Section layout did not cover the complete document')
  return { sections, catalog: candidate, warnings }
}
