import { formatWordNoteNumber } from '../../shared/ooxml-page-number'
import type { WordCanvasNoteReference, WordNumberingLayoutProjection } from '../../shared/word-numbering-layout'
import type { OoxmlPaginateOptions, OoxmlPaginationResult } from './ooxml-print'
import { measureNumberingPositions } from './measured-numbering-layout'
import type { MeasuredAnchorPosition } from './ooxml-anchor-measure'

export interface NoteOccurrence {
  id: string
  kind: 'footnotes' | 'endnotes'
  section: number
  anchorId: string
  /**
   * Literal `w:customMarkFollows` mark: displayed verbatim, excluded from every
   * restart pool and never measured as a counter occurrence.
   */
  customMark?: string
}
export function assignRestartedNoteLabels(references: readonly NoteOccurrence[], policies: WordNumberingLayoutProjection['notePolicies'],
  positions: readonly MeasuredAnchorPosition[]): Map<string, string> {
  const pages = new Map(positions.map(position => [position.anchorId, position.pageIndex]))
  const counters = new Map<string, number>(), seen = new Map<string, string>(), labels = new Map<string, string>()
  for (const reference of references) {
    const key = `${reference.kind}:${reference.id}`
    if (reference.customMark !== undefined) {
      if (!reference.customMark.length || reference.customMark.length > 32 ||
        /[\u0000-\u001F\u007F]/.test(reference.customMark)) {
        throw new Error('Custom note marks require a bounded literal mark')
      }
      if (labels.has(key) && labels.get(key) !== reference.customMark) {
        throw new Error('Custom note marks are ambiguous')
      }
      labels.set(key, reference.customMark)
      continue
    }
    const policy = policies[reference.section]?.[reference.kind]
    if (!policy) throw new Error('Note numbering has no source section policy')
    const page = pages.get(reference.anchorId)
    if (page === undefined || page === null || page < 0) throw new Error('Note numbering has no exact measured occurrence')
    const pool = `${reference.kind}:${policy.numRestart === 'eachPage' ? `page:${page}` : policy.numRestart === 'eachSect' ? `section:${reference.section}` : 'continuous'}`
    if (seen.has(key)) {
      if (seen.get(key) !== pool) throw new Error('Repeated note identity crosses a restart boundary')
      continue
    }
    seen.set(key, pool)
    const counter = counters.get(pool) ?? policy.numStart
    labels.set(key, formatWordNoteNumber(counter, policy.numFmt))
    counters.set(pool, counter + 1)
  }
  return labels
}

/**
 * Live-canvas note labels without physical page proofs. Exact for
 * `continuous` and `eachSect` restarts — both pools are known from source
 * section anchors alone — and fail-closed for `eachPage`, which requires
 * measured page occurrences the editing canvas never invents. Custom marks
 * display verbatim and consume no counter, exactly as in the measured flow.
 * Display-only: canonical identities and text are never touched.
 */
export function assignSectionRestartedNoteLabels(references: readonly WordCanvasNoteReference[],
  policies: WordNumberingLayoutProjection['notePolicies']): Map<string, string> {
  const counters = new Map<string, number>(), seen = new Map<string, string>(), labels = new Map<string, string>()
  for (const reference of references) {
    const key = `${reference.kind}:${reference.id}`
    if (reference.customMark !== undefined) {
      if (!reference.customMark.length || reference.customMark.length > 32 ||
        /[\u0000-\u001F\u007F]/.test(reference.customMark)) {
        throw new Error('Custom note marks require a bounded literal mark')
      }
      if (labels.has(key) && labels.get(key) !== reference.customMark) {
        throw new Error('Custom note marks are ambiguous')
      }
      labels.set(key, reference.customMark)
      continue
    }
    const policy = policies[reference.section]?.[reference.kind]
    if (!policy) throw new Error('Note numbering has no source section policy')
    if (policy.numRestart === 'eachPage') {
      throw new Error('Page-restarted note labels require measured page occurrences')
    }
    const pool = `${reference.kind}:${policy.numRestart === 'eachSect' ? `section:${reference.section}` : 'continuous'}`
    if (seen.has(key)) {
      if (seen.get(key) !== pool) throw new Error('Repeated note identity crosses a restart boundary')
      continue
    }
    seen.set(key, pool)
    const counter = counters.get(pool) ?? policy.numStart
    labels.set(key, formatWordNoteNumber(counter, policy.numFmt))
    counters.set(pool, counter + 1)
  }
  return labels
}

/** Labels participate in body/note measurement until occurrence assignments converge. */
export async function paginateRestartedNotes(options: OoxmlPaginateOptions,
  once: (options: OoxmlPaginateOptions) => Promise<OoxmlPaginationResult>): Promise<OoxmlPaginationResult> {
  const policies = options.noteNumbering!
  const roots = options.sections.map(section => new DOMParser().parseFromString(section.contentHtml, 'text/html'))
  const references: NoteOccurrence[] = []
  roots.forEach((root, section) => Array.from(root.querySelectorAll('footnote-reference,endnote-reference')).forEach(element => {
    const id = element.getAttribute('id')
    const kind = element.tagName.toLowerCase() === 'endnote-reference' ? 'endnotes' : 'footnotes'
    const customMark = element.getAttribute('data-ooxml-note-custom-mark')
    if (customMark !== null) {
      // Custom-mark references are display-only: they need no policy, no
      // restart pool and no measured page occurrence.
      if (!id) throw new Error('Note restart layout requires main-owned occurrence identities')
      references.push({ id, kind, section, anchorId: '', customMark })
      return
    }
    const anchorId = element.getAttribute('data-word-measured-id')
    const origin = element.getAttribute('data-ooxml-note-section')
    if (!id || !anchorId || origin === null || !/^\d+$/.test(origin)) throw new Error('Note restart layout requires main-owned occurrence identities')
    references.push({ id, kind, section: Number(origin), anchorId })
  }))
  if (!references.length) return once({ ...options, noteNumbering: undefined })
  const provisional = references.map((reference, index) => ({ anchorId: reference.anchorId, pageIndex: index, xPx: 0, yPx: 0 }))
  let labels = assignRestartedNoteLabels(references, policies, provisional), previous = ''
  const deadline = Date.now() + (options.timeoutMs ?? 20000)
  for (let iteration = 0; iteration < 8; iteration++) {
    if (options.signal?.aborted) throw new Error('Note restart layout cancelled')
    const remaining = deadline - Date.now()
    if (remaining <= 0) throw new Error('Note restart layout timed out')
    roots.forEach(root => {
      for (const reference of Array.from(root.querySelectorAll('footnote-reference,endnote-reference'))) {
        const kind = reference.tagName.toLowerCase() === 'endnote-reference' ? 'endnotes' : 'footnotes'
        const label = labels.get(`${kind}:${reference.getAttribute('id')}`)
        if (label !== undefined) reference.setAttribute('number', label)
      }
      for (const body of Array.from(root.querySelectorAll('.footnote-content,.endnote-content'))) {
        const kind = body.classList.contains('endnote-content') ? 'endnotes' : 'footnotes'
        const id = body.getAttribute(kind === 'endnotes' ? 'data-endnote-id' : 'data-footnote-id')
        const label = labels.get(`${kind}:${id}`)
        if (label !== undefined) body.setAttribute('number', label)
      }
    })
    const result = await once({ ...options, noteNumbering: undefined, timeoutMs: remaining,
      sections: options.sections.map((section, index) => ({ ...section, contentHtml: roots[index].body.innerHTML })) })
    const positions = await measureNumberingPositions(result, options.signal)
    const resolved = assignRestartedNoteLabels(references, policies, positions)
    const labelSignature = JSON.stringify([...resolved]), applied = JSON.stringify([...labels])
    const occurrence = JSON.stringify(references.map(reference => positions.find(position => position.anchorId === reference.anchorId)?.pageIndex))
    const signature = JSON.stringify([labelSignature, occurrence, result.pages.map(page => [page.sectionIndex, page.footnoteIds])])
    if (labelSignature === applied && signature === previous) return result
    previous = signature; labels = resolved
  }
  throw new Error('Restarted note labels and physical-page occurrences did not converge')
}
