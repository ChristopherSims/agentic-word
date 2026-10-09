import { isWordSections, type WordSections } from '../../shared/ooxml-sections'
import { isWordPageLayout, type WordPageLayout } from '../../shared/word-formatting'

/** Edit owned section properties without moving source carriers or story references. */
export function editSectionGeometry(catalog: WordSections, index: number, layout: WordPageLayout, titlePage: boolean): WordSections {
  if (!isWordSections(catalog) || !Number.isInteger(index) || !catalog.sections[index] ||
    !isWordPageLayout(layout) || typeof titlePage !== 'boolean') throw new Error('Invalid section geometry edit')
  const next = structuredClone(catalog)
  next.sections[index].layout = structuredClone(layout)
  next.sections[index].titlePage = titlePage
  if (!isWordSections(next)) throw new Error('Invalid resulting section catalog')
  return next
}
