import { buildOoxmlPrintDocument, type OoxmlPaginationResult } from './ooxml-print'
import { measureAnchorPositionsInPrintDocument, type MeasuredAnchorPosition } from './ooxml-anchor-measure'
import type { WordNumberingLayoutProjection } from '../../shared/word-numbering-layout'
import { formatWordChapterComposite } from '../../shared/word-measured-layout'
import { isWordSections } from '../../shared/ooxml-sections'

/** Same captured print sheets/fonts/images as publication, no canonical mutation. */
export async function measureNumberingPositions(result: OoxmlPaginationResult, signal?: AbortSignal): Promise<MeasuredAnchorPosition[]> {
  const frame = document.createElement('iframe')
  frame.setAttribute('sandbox', 'allow-same-origin')
  frame.style.cssText = 'position:fixed;left:-100000px;top:0;width:1200px;height:1200px;visibility:hidden;border:0'
  let timer: ReturnType<typeof setTimeout> | undefined, abort: (() => void) | undefined
  const deadline = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(() => reject(new Error('Numbering measurement timed out')), 20000)
    abort = () => reject(new Error('Numbering measurement cancelled'))
    signal?.addEventListener('abort', abort, { once: true })
    if (signal?.aborted) abort()
  })
  try {
    const loaded = new Promise<void>((resolve, reject) => {
      frame.onload = () => resolve()
      frame.onerror = () => reject(new Error('Numbering measurement surface failed'))
    })
    frame.srcdoc = buildOoxmlPrintDocument(result, { title: 'Numbering geometry' })
    document.body.appendChild(frame)
    await Promise.race([loaded, deadline])
    const doc = frame.contentDocument
    if (!doc) throw new Error('Numbering measurement surface unavailable')
    await Promise.race([doc.fonts.ready, deadline])
    await Promise.race([Promise.all(Array.from(doc.images).map(image => new Promise<void>((resolve, reject) => {
      const ready = () => image.naturalWidth ? resolve() : reject(new Error('Numbering image decode failed'))
      if (image.complete) ready()
      else { image.onload = ready; image.onerror = () => reject(new Error('Numbering image load failed')) }
    }))), deadline])
    return measureAnchorPositionsInPrintDocument(doc, result)
  } finally {
    if (timer) clearTimeout(timer)
    if (abort) signal?.removeEventListener('abort', abort)
    frame.remove()
  }
}

/** One physical page carrying several distinct counters of the same chapter style. */
export interface ChapterPageConflict {
  page: number
  style: number
  counters: number[]
}

/**
 * Provable chapter-page ambiguity: a page is ambiguous only when it carries
 * two or more DISTINCT counters (or labels) of one chapter style. Identical
 * repeated counters are provably unambiguous and resolve normally.
 */
export function chapterPageConflicts(
  events: ReadonlyArray<{ style: number; counter: number; label: string; page: number }>
): ChapterPageConflict[] {
  const conflicts: ChapterPageConflict[] = []
  for (const page of new Set(events.map(event => event.page))) {
    for (const style of new Set(events.filter(event => event.page === page).map(event => event.style))) {
      const onPage = events.filter(event => event.page === page && event.style === style)
      const counters = [...new Set(onPage.map(event => event.counter))]
      const labels = [...new Set(onPage.map(event => event.label))]
      if (counters.length > 1 || labels.length > 1) conflicts.push({ page, style, counters })
    }
  }
  return conflicts
}

/** Source counters advance on their measured physical page, not section end. */
export function applyMeasuredChapterLabels(result: OoxmlPaginationResult, authority: WordNumberingLayoutProjection, positions: readonly MeasuredAnchorPosition[]): void {
  const sections: unknown = JSON.parse(authority.sectionsIdentity)
  if (!isWordSections(sections)) throw new Error('Invalid chapter section authority')
  const byId = new Map(positions.map(position => [position.anchorId, position]))
  const events = authority.chapters.map(event => {
    const position = byId.get(event.anchorId)
    if (!position || position.pageIndex === null || position.pageIndex < 0 || position.pageIndex >= result.pages.length) throw new Error('Chapter heading has no exact measured occurrence')
    return { ...event, page: position.pageIndex }
  })
  if (events.some((event, index) => index > 0 && event.page < events[index - 1].page)) throw new Error('Measured chapter heading order diverged')
  const conflicts = chapterPageConflicts(events)
  if (conflicts.length) {
    const conflict = conflicts[0]
    throw new Error(`Several distinct chapter counters occur on one physical page (page ${conflict.page}, style ${conflict.style}: ${conflict.counters.join(', ')})`)
  }
  const active = new Map<number, typeof events[number]>()
  for (const page of result.pages) {
    const onPage = events.filter(event => event.page === page.index)
    for (const event of onPage) active.set(event.style, event)
    const section = sections.sections[page.sectionIndex]
    const chapter = section?.pageNumberingChapter
    if (!chapter) continue
    if (!authority.chapterSections.includes(page.sectionIndex) || chapter.separator === null) throw new Error('Chapter page declaration has no source authority')
    const event = active.get(chapter.style)
    if (!event && page.blank) continue
    if (!event) throw new Error('Chapter page precedes its numbered heading')
    page.displayNumber = formatWordChapterComposite(event.counter, page.displayNumber ?? String(page.pageNumber), chapter.separator, event.label)
  }
}
