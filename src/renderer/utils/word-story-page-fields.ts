import { formatWordPageNumber } from '../../shared/ooxml-page-number'
import { isWordStoryFieldNumberFormat, WORD_STORY_FIELD_NUMBER_FORMAT_MAP } from '../../shared/word-story-fields'

/** Project only main-approved dynamic fields, for both preview and PDF.
 * A format switch changes the raw counter, never an already formatted label. */
export function projectStoryPageFields(html: string, page: {
  pageNumber: number; displayNumber?: string; chapterComposite: boolean
}, totalPages: number): string {
  const projected = new DOMParser().parseFromString(html, 'text/html')
  for (const field of Array.from(projected.querySelectorAll('[data-word-page-dynamic="true"]'))) {
    const kind = field.getAttribute('data-kind'), format = field.getAttribute('data-word-page-number-format')
    if (kind !== 'page' && kind !== 'numPages') throw new Error('Unsupported dynamic story field')
    let value = kind === 'page' ? page.displayNumber ?? String(page.pageNumber) : String(totalPages)
    if (format !== null) {
      if (!isWordStoryFieldNumberFormat(format)) throw new Error('Unsupported dynamic story field format')
      if (kind === 'page' && page.chapterComposite) throw new Error('Format-switched chapter PAGE fields are not modeled')
      value = formatWordPageNumber(kind === 'page' ? page.pageNumber : totalPages, WORD_STORY_FIELD_NUMBER_FORMAT_MAP[format])
    }
    const run = field.querySelector('span')
    if (run) {
      run.textContent = value
      while (run.nextSibling) run.nextSibling.remove()
    } else field.textContent = value
  }
  return projected.body.innerHTML
}
