import { isWordNotes, type WordNotes } from '../../shared/ooxml-complex-content'
import { formatWordNoteNumber, isWordNoteNumberFormat } from '../../shared/ooxml-page-number'
import { isWordSections, type WordSections } from '../../shared/ooxml-sections'
import type { WordCanvasNoteReference, WordNoteLayoutPolicy } from '../../shared/word-numbering-layout'
import { assignSectionRestartedNoteLabels } from './note-restart-layout'

/**
 * Literal source custom marks stamped by the main-owned numbering projection.
 * A `w:customMarkFollows` reference displays the following mark instead of the
 * numbering stream, so it never consumes a counter and is never renumbered.
 */
function customNoteMarks(root: ParentNode): Map<string, string> {
  const marks = new Map<string, string>()
  for (const element of Array.from(root.querySelectorAll('footnote-reference,endnote-reference'))) {
    const mark = element.getAttribute('data-ooxml-note-custom-mark')
    if (mark === null) continue
    const id = element.getAttribute('id') ?? ''
    if (!id) throw new Error('Custom note marks require a source note identity')
    if (!mark.length || mark.length > 32 || /[\u0000-\u001F\u007F]/.test(mark)) {
      throw new Error('Custom note marks require a bounded literal mark')
    }
    const kind = element.tagName.toLowerCase() === 'endnote-reference' ? 'endnotes' : 'footnotes'
    if (marks.has(`${kind}:${id}`)) throw new Error('Custom note marks are ambiguous in the rendered story')
    marks.set(`${kind}:${id}`, mark)
  }
  return marks
}

/** Re-label continuous note streams without changing canonical identities. */
export function projectNativeNoteNumbers(root: ParentNode, catalog: unknown, deferRestarts = false): void {
  if (!isWordNotes(catalog)) return
  const marks = customNoteMarks(root)
  for (const kind of ['footnotes', 'endnotes'] as const) {
    const story = catalog[kind]
    if (!story) continue
    const format = story.numFmt ?? 'decimal'
    if (!isWordNoteNumberFormat(format)) throw new Error('Source note number format cannot be previewed')
    if (story.numRestart !== undefined && story.numRestart !== 'continuous') {
      if (!deferRestarts) throw new Error('Restarted note number labels require section/page occurrence proofs')
    }
    const ids = new Set(story.notes.map(note => note.id))
    const labels = new Map<string, string>()
    // Custom marks seed the label map so they neither consume a counter nor
    // shift the numbering stream of the references around them.
    for (const [key, mark] of marks) {
      if (key.startsWith(`${kind}:`)) labels.set(key.slice(kind.length + 1), mark)
    }
    let next = story.numStart ?? 1
    for (const reference of Array.from(root.querySelectorAll('footnote-reference,endnote-reference'))) {
      const id = reference.getAttribute('id') ?? ''
      if (!ids.has(id)) continue
      if (!labels.has(id)) labels.set(id, formatWordNoteNumber(next++, format))
      reference.setAttribute('number', labels.get(id)!)
    }
    for (const body of Array.from(root.querySelectorAll('.footnote-content,.endnote-content'))) {
      const id = body.getAttribute('data-footnote-id') ?? body.getAttribute('data-endnote-id') ?? ''
      if (labels.has(id)) body.setAttribute('number', labels.get(id)!)
    }
  }
}

/** Display-only projection. Canonical note identities and source bindings stay unchanged. */
export function projectNativeEndnotes(root: ParentNode, catalog: unknown): void {
  if (!isWordNotes(catalog)) return
  const ids = new Set(catalog.endnotes?.notes.map(note => note.id) ?? [])
  for (const reference of Array.from(root.querySelectorAll('footnote-reference'))) {
    if (!ids.has(reference.getAttribute('id') ?? '')) continue
    const projected = reference.ownerDocument.createElement('endnote-reference')
    for (const attribute of Array.from(reference.attributes)) projected.setAttribute(attribute.name, attribute.value)
    projected.innerHTML = reference.innerHTML
    reference.replaceWith(projected)
  }
  for (const body of Array.from(root.querySelectorAll('.footnote-content[data-footnote-id]'))) {
    const id = body.getAttribute('data-footnote-id')!
    if (!ids.has(id)) continue
    body.classList.remove('footnote-content')
    body.classList.add('endnote-content')
    body.setAttribute('data-endnote-id', id)
    body.removeAttribute('data-footnote-id')
  }
}

// ─── Live editing-canvas note labels (display-only) ──────────────────────────

/**
 * Minimal structural view of the canonical editor document, so the canvas
 * projection stays free of editor-library types and exactly testable. A
 * block's `attrs.wordBlock` is the source body-block binding used for
 * `eachSect` restarts; `inlines` is the block's flattened inline sequence.
 */
export interface CanvasInlineLike {
  type: string
  attrs?: Record<string, unknown> | null
  text?: string
}
export interface CanvasBlockLike {
  attrs?: Record<string, unknown> | null
  inlines: CanvasInlineLike[]
}
export interface CanvasDocLike {
  attrs?: Record<string, unknown> | null
  blocks: CanvasBlockLike[]
}

/**
 * Bounded literal-mark shape of a `w:customMarkFollows` run as Word writes
 * it: the mark is its own run of pure symbol/punctuation characters (no
 * letters, numbers or whitespace), so on the canvas it is exactly the text
 * node immediately following the reference. A prose run never satisfies this.
 */
export const CANVAS_CUSTOM_MARK_RUN = /^[^\p{L}\p{N}\s]{1,32}$/u

/** Section ranges from captured section anchors (same anchoring as the main projection). */
function canvasSectionRanges(sections: WordSections): Array<{ start: number; end: number }> {
  const ranges: Array<{ start: number; end: number }> = []
  let start = 0
  sections.sections.forEach((section, index) => {
    const last = sections.sections.length - 1
    if (section.anchor === undefined) throw new Error('Unbound Word section anchor')
    if (index !== last && (section.anchor === -1 || (section.anchor as number) < start)) {
      throw new Error('Unbound Word section anchor')
    }
    const end = index === last ? Number.MAX_SAFE_INTEGER : (section.anchor as number)
    ranges.push({ start, end: Math.max(start - 1, end) })
    start = end + 1
  })
  return ranges
}

/**
 * Collect the canvas note references in document order: source-bound kind
 * (footnote vs endnote, resolved against the captured bindings), the source
 * section for `eachSect` restarts, and the verbatim mark of a
 * `w:customMarkFollows` reference (the bounded symbol-only text run Word
 * writes immediately after the reference). Returns null when the document
 * carries no captured notes; invalid captures throw (fail-closed — callers
 * fall back to the legacy numeric display, never a guessed label).
 */
export function collectCanvasNoteReferences(doc: CanvasDocLike): WordCanvasNoteReference[] | null {
  const catalog = doc.attrs?.wordNotes
  if (!isWordNotes(catalog)) return null
  const kinds = new Map<string, 'footnotes' | 'endnotes'>()
  for (const kind of ['footnotes', 'endnotes'] as const) {
    for (const note of catalog[kind]?.notes ?? []) {
      if (kinds.has(note.id)) throw new Error('Canvas note identities are ambiguous')
      kinds.set(note.id, kind)
    }
  }
  const needsSections = (['footnotes', 'endnotes'] as const)
    .some(kind => catalog[kind]?.numRestart === 'eachSect')
  const sectionsValue = doc.attrs?.wordSections
  const ranges = isWordSections(sectionsValue) ? canvasSectionRanges(sectionsValue) : null
  if (needsSections && !ranges) {
    throw new Error('Section-restarted note labels require captured sections')
  }
  const references: WordCanvasNoteReference[] = []
  for (const block of doc.blocks) {
    const inlines = block.inlines
    if (!inlines.some(node => node.type === 'footnoteReference')) continue
    let section = 0
    if (ranges) {
      const source = block.attrs?.wordBlock
      if (!Number.isInteger(source)) throw new Error('Canvas note section is unresolved')
      section = ranges.findIndex(range => (source as number) >= range.start && (source as number) <= range.end)
      if (section < 0) throw new Error('Canvas note section is unresolved')
    }
    for (let index = 0; index < inlines.length; index++) {
      const node = inlines[index]
      if (node.type !== 'footnoteReference') continue
      const id = typeof node.attrs?.id === 'string' ? node.attrs.id : ''
      const kind = kinds.get(id)
      // References without a captured binding (locally inserted notes) keep
      // their legacy display and stay outside the source numbering stream.
      if (!kind) continue
      const next = inlines[index + 1]
      const customMark = next?.type === 'text' && CANVAS_CUSTOM_MARK_RUN.test(next.text ?? '')
        ? next.text : undefined
      references.push({ id, kind, section, ...(customMark !== undefined ? { customMark } : {}) })
    }
  }
  return references
}

/** Story-level numbering policy for one note kind (same defaults as the source projection). */
function canvasNotePolicy(catalog: WordNotes, kind: 'footnotes' | 'endnotes'): WordNoteLayoutPolicy {
  const story = catalog[kind]
  const policy: WordNoteLayoutPolicy = {
    numFmt: (story?.numFmt ?? (kind === 'endnotes' ? 'lowerRoman' : 'decimal')) as WordNoteLayoutPolicy['numFmt'],
    numStart: story?.numStart ?? 1,
    numRestart: story?.numRestart ?? 'continuous'
  }
  if (!isWordNoteNumberFormat(policy.numFmt)) throw new Error('Source note number format cannot be previewed')
  if (policy.numRestart === 'eachPage') {
    throw new Error('Page-restarted note labels require measured page occurrences')
  }
  return policy
}

/**
 * Exact source-formatted canvas labels keyed by canonical note id: `numFmt`
 * (decimal, decimalZero, upper/lowerRoman, upper/lowerLetter, chicago),
 * `numStart`, `continuous`/`eachSect` restarts, and custom marks that never
 * consume a counter. Throws (fail-closed) on `eachPage` restarts, unmodeled
 * formats, or unresolved sections — the canvas must never guess a label.
 */
export function computeCanvasNoteLabels(references: readonly WordCanvasNoteReference[], catalog: unknown): Map<string, string> {
  if (!isWordNotes(catalog)) throw new Error('Canvas note labels require captured notes')
  const footnotes = canvasNotePolicy(catalog, 'footnotes')
  const endnotes = canvasNotePolicy(catalog, 'endnotes')
  const sectionCount = references.reduce((count, reference) => Math.max(count, reference.section + 1), 0)
  const policies = Array.from({ length: Math.max(1, sectionCount) }, () => ({ footnotes, endnotes }))
  const assigned = assignSectionRestartedNoteLabels(references, policies)
  const labels = new Map<string, string>()
  for (const [key, label] of assigned) {
    const id = key.slice(key.indexOf(':') + 1)
    if (labels.has(id) && labels.get(id) !== label) throw new Error('Canvas note labels are ambiguous')
    labels.set(id, label)
  }
  return labels
}
