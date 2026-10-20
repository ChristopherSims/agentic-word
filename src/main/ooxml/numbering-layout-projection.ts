import { posix } from 'path'
import { parseDocument } from 'htmlparser2'
import { canonicalModelHTML } from '../canonical-model'
import type { OoxmlZipPart } from '../ooxml-zip'
import { isWordSections, isWordPageNumberFormat } from '../../shared/ooxml-sections'
import { isWordNoteNumberFormat } from '../../shared/ooxml-page-number'
import type { WordNumberingLayoutProjection, WordNoteLayoutPolicy, WordNoteCustomMark } from '../../shared/word-numbering-layout'
import { readSourceBodyParagraphs, sourceTocHeadings } from './heading-correspondence'
import { resolveChapterLayoutEvents } from './chapter-numbering'
import { sectionContentRanges } from './sections'
import { createBodyScriptFontPreview, createNoteScriptFontPreview, createStoryScriptFontNeed,
  sourceParagraphStyleId } from './body-script-font-preview'
import { assertBodyDrawingEffectsPreview } from './advanced-images'
import { readTheme } from './theme'
import { attribute, children, escapeXml, find, name, namespace, parseXml, raw, text, type XmlNode } from './xml'

type Model = { type: string; text?: string; attrs?: Record<string, any>; content?: Model[] }
const modelText = (node: Model): string => node.type === 'hardBreak' ? '\n' : node.text ?? node.content?.map(modelText).join('') ?? ''
const modelParagraphs = (node: Model): Model[] => ['paragraph', 'heading'].includes(node.type) ? [node] : node.content?.flatMap(modelParagraphs) ?? []
const htmlParagraphs = (node: XmlNode): XmlNode[] => 'name' in node && /^(p|h[1-9])$/.test(node.name) ? [node] : children(node).flatMap(htmlParagraphs)
function notePolicy(base: WordNoteLayoutPolicy, properties?: XmlNode): WordNoteLayoutPolicy {
  const result = { ...base }
  for (const property of properties ? children(properties) : []) {
    const tag = name(property), value = attribute(property, 'val')
    if (tag === 'w:numFmt') {
      if (!isWordNoteNumberFormat(value)) throw new Error('Unmodeled source note number format')
      result.numFmt = value
    } else if (tag === 'w:numStart') {
      if (!value || !/^\d+$/.test(value) || Number(value) > 32767) throw new Error('Invalid source note number start')
      result.numStart = Number(value)
    } else if (tag === 'w:numRestart') {
      if (!['continuous', 'eachSect', 'eachPage'].includes(value ?? '')) throw new Error('Unmodeled source note restart')
      result.numRestart = value as WordNoteLayoutPolicy['numRestart']
    } else if (tag === 'w:pos' && value !== (name(properties!) === 'w:footnotePr' ? 'pageBottom' : 'docEnd')) {
      throw new Error('Unmodeled source note placement for measured numbering')
    }
  }
  return result
}

/** Verbatim bounded mark of a `w:customMarkFollows` reference. */
function customMarkText(reference: XmlNode): string {
  const parent = reference.parent as XmlNode | null
  const run = parent && name(parent) === 'w:r' ? parent : undefined
  if (!run || !run.parent) throw new Error('Custom note marks require a following plain mark run')
  const siblings = children(run.parent)
  const next = siblings[siblings.indexOf(run) + 1]
  if (!next || name(next) !== 'w:r') throw new Error('Custom note marks require a following plain mark run')
  const contents = children(next).filter(node => node.type !== 'text' || node.data.trim().length > 0)
  const values = contents.filter(node => name(node) === 'w:t')
  if (values.length !== 1 || contents.some(node => name(node) !== 'w:rPr' && name(node) !== 'w:t')) {
    throw new Error('Custom note marks require a following plain mark run')
  }
  const mark = text(values[0])
  if (!mark.length || mark.length > 32 || /[\u0000-\u001F\u007F]/.test(mark)) {
    throw new Error('Custom note marks require a bounded literal mark')
  }
  return mark
}

/**
 * Raw HTML length of the first `count` decoded characters of a text node, so a
 * mark that serializes through an entity (`&amp;`, `&lt;`, …) is removed by
 * exact source range instead of by character count. Returns -1 when the decoded
 * prefix is not representable, which refuses the projection.
 */
function rawPrefixLength(rawText: string, count: number): number {
  let index = 0, decoded = 0
  while (decoded < count && index < rawText.length) {
    if (rawText[index] === '&') {
      const end = rawText.indexOf(';', index)
      if (end < 0) return -1
      index = end + 1
    } else index++
    decoded++
  }
  return decoded === count ? index : -1
}

/**
 * The projected reference element owns a custom mark's display, so the literal
 * mark run that carried it is removed from the projected flow: the mark is then
 * rendered exactly once. The removal is exact — the following inline content of
 * the same paragraph must begin with the captured mark — so a changed, moved or
 * missing source mark refuses instead of duplicating or silently dropping it.
 * The canonical model and the captured source are never modified.
 */
function customMarkRemoval(html: string, reference: XmlNode, mark: string):
{ at: number; value: string; remove: number } {
  const parent = reference.parent as XmlNode | null
  if (!parent || !('name' in parent) || !/^(p|h[1-9]|li|td|th|blockquote|div)$/.test(parent.name)) {
    throw new Error('Custom note marks require a following plain mark run in the same paragraph')
  }
  const siblings = children(parent)
  const following = siblings[siblings.indexOf(reference) + 1]
  if (!following || !text(following).startsWith(mark)) {
    throw new Error('Custom note mark source text correspondence changed')
  }
  let target = following
  while (target.type !== 'text') {
    const inner = children(target)
    if (inner.length !== 1) throw new Error('Custom note mark source text correspondence changed')
    target = inner[0]
  }
  if (!text(target).startsWith(mark) || target.startIndex === null || target.endIndex === null) {
    throw new Error('Custom note mark source text correspondence changed')
  }
  const length = rawPrefixLength(html.slice(target.startIndex, target.endIndex + 1), mark.length)
  if (length <= 0) throw new Error('Custom note mark source text correspondence changed')
  return { at: target.startIndex, value: '', remove: length }
}

/** Owned XML↔canonical↔HTML correspondence. Projection never changes accepted JSON. */
export function projectSourceNumberingLayout(parts: OoxmlZipPart[], model: Record<string, unknown>): WordNumberingLayoutProjection {
  const attrs = model.attrs as Record<string, any>
  const sections = attrs.wordSections
  if (!isWordSections(sections)) throw new Error('Source numbering layout requires captured sections')
  const document = parts.find(part => part.name === 'word/document.xml')!
  const root = parseXml(document.data.toString()).children.find(node => node.type === 'tag')!
  const body = find(root, 'w:body')[0]
  assertBodyDrawingEffectsPreview(body)
  // Canonical note identity per captured source note id: note stories keep
  // their own `w:id` while the canonical model uses renderer ids.
  const canonicalNoteId = new Map<string, string>()
  const readOnlyNotes = new Set<string>()
  for (const kind of ['footnotes', 'endnotes'] as const) {
    for (const note of attrs.wordNotes?.[kind]?.notes ?? []) {
      if (typeof note?.id === 'string' && typeof note?.noteId === 'number') {
        canonicalNoteId.set(`${kind}:${note.noteId}`, note.id)
        if (note.readOnly === true) readOnlyNotes.add(note.id)
      }
    }
  }
  /**
   * Source-owned note-body typography. A note whose non-Latin segments resolve
   * to a supplemental theme font needs the captured runs, not a theme guess.
   * Each such note is projected from its own captured paragraph, and refuses
   * (never approximates) when the canonical note body does not correspond
   * exactly — so the refusal stays fail-closed instead of widening.
   */
  interface NoteTypography {
    paragraphs: XmlNode[]
    preview: (source: XmlNode, rendered: XmlNode, styleId: string | null) => Array<{ at: number; remove: number; value: string }>
    required: boolean
    readOnly: boolean
    consumed: number
  }
  const noteTypography = new Map<string, NoteTypography>()
  const scriptTheme = readTheme(parts)
  if ([scriptTheme?.fonts.major, scriptTheme?.fonts.minor].some(font => font?.supplemental)) {
    for (const kind of ['footnotes', 'endnotes'] as const) {
      const story = attrs.wordNotes?.[kind]
      if (!story?.partName) continue
      const part = parts.find(item => item.name === story.partName)
      if (!part) throw new Error('Missing source note fonts')
      const partXml = part.data.toString()
      const noteRoot = parseXml(partXml).children.find(node => node.type === 'tag')!
      assertBodyDrawingEffectsPreview(noteRoot)
      const preview = createNoteScriptFontPreview(parts, partXml)
      const needsScriptFont = createStoryScriptFontNeed(parts)
      const container = find(noteRoot, kind === 'footnotes' ? 'w:footnotes' : 'w:endnotes')[0] ?? noteRoot
      for (const element of children(container)) {
        if (name(element) !== (kind === 'footnotes' ? 'w:footnote' : 'w:endnote')) continue
        // Separator/continuation notes carry no body and no canonical block.
        if (attribute(element, 'type') !== undefined) continue
        const id = attribute(element, 'id')
        if (id === undefined || !/^\d{1,9}$/.test(id)) throw new Error('Unmodeled source note identity')
        const canonical = canonicalNoteId.get(`${kind}:${id}`)
        if (!canonical) throw new Error('Source note bodies do not correspond to the captured notes')
        noteTypography.set(canonical, {
          paragraphs: children(element).filter(node => name(node) === 'w:p'),
          preview,
          required: needsScriptFont(element, partXml),
          readOnly: readOnlyNotes.has(canonical),
          consumed: 0
        })
      }
    }
  }
  // `w:customMarkFollows` references display a literal following mark instead
  // of the numbering stream. The mark is captured verbatim (bounded) and the
  // reference is excluded from every restart pool downstream; a malformed or
  // unbounded mark refuses rather than being normalized.
  const customMarksById = new Map<string, string>()
  for (const reference of [...find(body, 'w:footnoteReference'), ...find(body, 'w:endnoteReference')]) {
    const custom = attribute(reference, 'customMarkFollows')
    if (custom === undefined || ['0', 'false', 'off'].includes(custom)) continue
    const id = attribute(reference, 'id')
    if (id === undefined || !/^\d{1,9}$/.test(id)) throw new Error('Custom note marks require a source note identity')
    const kind = name(reference) === 'w:endnoteReference' ? 'endnotes' : 'footnotes'
    const canonical = canonicalNoteId.get(`${kind}:${id}`)
    if (!canonical) throw new Error('Custom note marks require a captured note identity')
    if (customMarksById.has(canonical)) throw new Error('Custom note marks are ambiguous in the captured source')
    customMarksById.set(canonical, customMarkText(reference))
  }
  const sourceSections = find(body, 'w:sectPr')
  if (sourceSections.length !== sections.sections.length) throw new Error('Source section numbering correspondence changed')
  const sourceParagraphs = readSourceBodyParagraphs(parts)
  const headings = sourceTocHeadings(parts, { from: 1, to: 9 }, true)
  const headingBySource = new Map(headings.map(heading => [`${heading.block}:${heading.paragraph}`, heading]))
  const chapterSections: number[] = []
  sourceSections.forEach((section, index) => {
    if (!sections.sections[index].pageNumberingChapter) return
    if (sections.sections[index].pageNumberingChapter!.separator === null) throw new Error('Unmodeled chapter separator')
    const numbering = children(section).find(node => name(node) === 'w:pgNumType')
    const format = numbering && attribute(numbering, 'fmt'), start = numbering && attribute(numbering, 'start')
    if ((format !== undefined && !isWordPageNumberFormat(format)) ||
      (start !== undefined && (!/^\d+$/.test(start) || Number(start) > 32767))) throw new Error('Unmodeled source chapter page format/start')
    if (!numbering || !('attribs' in numbering) || children(numbering).some(node => node.type !== 'text' || node.data.trim()) ||
      Object.keys(numbering.attribs).some(key => {
        if (key.startsWith('xmlns')) return false
        const [prefix, local] = key.split(':')
        return !['start', 'fmt', 'chapStyle', 'chapSep'].includes(local) || namespace(numbering, prefix) !== namespace(root, 'name' in root && root.name.includes(':') ? root.name.split(':')[0] : '')
      })) throw new Error('Unmodeled source chapter page numbering')
    chapterSections.push(index)
  })
  const defaultPolicy: WordNoteLayoutPolicy = { numFmt: 'decimal', numStart: 1, numRestart: 'continuous' }
  let settings: XmlNode | undefined
  const relationships = parts.find(part => part.name === 'word/_rels/document.xml.rels')
  if (relationships) {
    const relations = parseXml(relationships.data.toString()).children.find(node => node.type === 'tag')!
    const selected = children(relations).filter(node => 'attribs' in node &&
      /^(?:http:\/\/schemas\.openxmlformats\.org\/officeDocument\/2006\/relationships|http:\/\/purl\.oclc\.org\/ooxml\/officeDocument\/relationships)\/settings$/.test(node.attribs.Type ?? ''))
    if (selected.length > 1) throw new Error('Ambiguous note settings relationship')
    const relation = selected[0]
    if (relation && 'attribs' in relation) {
      if (relation.attribs.TargetMode === 'External') throw new Error('External note settings refused')
      const path = posix.normalize(relation.attribs.Target.startsWith('/') ? relation.attribs.Target.slice(1) : posix.join('word', relation.attribs.Target))
      const part = parts.find(item => item.name === path)
      if (!part) throw new Error('Missing source note settings')
      settings = parseXml(part.data.toString()).children.find(node => node.type === 'tag')
    }
  }
  const global = (kind: 'footnotes' | 'endnotes'): WordNoteLayoutPolicy => {
    const legacy = attrs.wordNotes?.[kind]
    if (legacy?.numFmt && !isWordNoteNumberFormat(legacy.numFmt)) throw new Error('Unmodeled source note number format')
    const fallback: WordNoteLayoutPolicy = { numFmt: legacy?.numFmt ?? (kind === 'endnotes' ? 'lowerRoman' : 'decimal'), numStart: legacy?.numStart ?? 1, numRestart: legacy?.numRestart ?? 'continuous' }
    return notePolicy({ ...defaultPolicy, ...fallback }, settings && children(settings).find(node => name(node) === (kind === 'footnotes' ? 'w:footnotePr' : 'w:endnotePr')))
  }
  const footnotes = global('footnotes'), endnotes = global('endnotes')
  const notePolicies = sourceSections.map(section => ({
    footnotes: notePolicy(footnotes, children(section).find(node => name(node) === 'w:footnotePr')),
    endnotes: notePolicy(endnotes, children(section).find(node => name(node) === 'w:endnotePr'))
  }))
  const html = canonicalModelHTML(model)
  const parsed = parseDocument(html, { withStartIndices: true, withEndIndices: true })
  const top = parsed.children.filter(node => node.type === 'tag')
  const content = (model.content ?? []) as Model[]
  if (top.length !== content.length) throw new Error('Canonical numbering HTML block correspondence changed')
  const ranges = sectionContentRanges(sections, children(body).filter(node => node.type === 'tag' && name(node) !== 'w:sectPr').length)
  const edits: Array<{ at: number; value: string; remove?: number }> = []
  const inject = (node: XmlNode, value: string) => {
    if (node.startIndex === null) throw new Error('Missing numbering HTML source range')
    const at = html.indexOf('>', node.startIndex)
    if (at < 0) throw new Error('Missing numbering HTML opening tag')
    edits.push({ at, value })
  }
  const bound = new Set<string>()
  const noteCustomMarks: WordNoteCustomMark[] = []
  let noteOrdinal = 0
  const bodyScriptFontPreview = createBodyScriptFontPreview(parts)
  content.forEach((node, index) => {
    if (node.type === 'assetManifest') return
    if (node.type === 'footnoteContent' || node.type === 'wordNoteBody') {
      const typography = noteTypography.get(String(node.attrs?.id ?? ''))
      // A note body whose scripts stay on the base typeface measures exactly
      // like the body and is left untouched.
      if (!typography || !typography.required) return
      if (node.type === 'wordNoteBody' || typography.readOnly) {
        throw new Error('Supplemental note-script fonts require source-owned note rendering; preview refuses')
      }
      const paragraph = typography.paragraphs[typography.consumed]
      if (!paragraph) throw new Error('Source note body paragraphs do not correspond to the captured note bodies')
      edits.push(...typography.preview(paragraph, top[index] as XmlNode, sourceParagraphStyleId(paragraph)))
      typography.consumed++
      return
    }
    const block = node.attrs?.wordBlock
    if (!Number.isInteger(block)) throw new Error('Numbering projection requires a source-bound logical body')
    const source = sourceParagraphs.filter(item => item.block === block)
    const canonical = modelParagraphs(node), rendered = htmlParagraphs(top[index] as XmlNode)
    if (canonical.length !== rendered.length) throw new Error('Canonical heading HTML correspondence changed')
    if (source.length !== canonical.length) {
      if (source.some(item => headingBySource.has(`${item.block}:${item.paragraph}`))) throw new Error('Source heading is not represented in canonical layout')
    } else source.forEach((paragraph, ordinal) => {
      edits.push(...bodyScriptFontPreview(paragraph.node, rendered[ordinal], paragraph.styleId))
      const heading = headingBySource.get(`${block}:${paragraph.paragraph}`)
      if (!heading) return
      if (modelText(canonical[ordinal]) !== heading.label) throw new Error('Source heading text correspondence changed')
      bound.add(heading.anchorId)
      inject(rendered[ordinal], ` data-word-measured-id="${heading.anchorId}" data-word-measured-heading="${heading.level}"`)
    })
    const section = ranges.findIndex(range => block >= range.start && block <= range.end)
    if (section < 0) throw new Error('Note reference source section is unresolved')
    const stampNotes = (element: XmlNode) => {
      if ('name' in element && ['footnote-reference', 'endnote-reference'].includes(element.name)) {
        const anchorId = `lexicon-note-reference-${++noteOrdinal}`
        const noteId = 'attribs' in element ? element.attribs.id : undefined
        const mark = noteId === undefined ? undefined : customMarksById.get(noteId)
        if (mark === undefined) {
          inject(element, ` data-word-measured-id="${anchorId}" data-word-measured-note="true" data-ooxml-note-section="${section}"`)
        } else {
          noteCustomMarks.push({ anchorId, mark })
          // The reference element owns the mark display; the literal source run
          // that carried the mark is consumed from the projected flow so the
          // mark is never rendered twice. The removal is exact — a changed or
          // missing source mark refuses instead of duplicating or dropping.
          edits.push(customMarkRemoval(html, element, mark))
          inject(element, ` data-word-measured-id="${anchorId}" data-word-measured-note="true" data-ooxml-note-section="${section}" data-ooxml-note-custom-mark="${escapeXml(mark)}"`)
        }
      } else children(element).forEach(stampNotes)
    }
    stampNotes(top[index] as XmlNode)
  })
  if (bound.size !== headings.length) throw new Error('Source headings do not correspond exactly to canonical layout')
  if (noteCustomMarks.length !== customMarksById.size) {
    throw new Error('Custom note marks do not correspond exactly to the canonical layout')
  }
  for (const typography of Array.from(noteTypography.values())) {
    if (typography.required && typography.consumed !== typography.paragraphs.length) {
      throw new Error('Source note body paragraphs do not correspond to the captured note bodies')
    }
  }
  let projected = html
  for (const edit of edits.sort((a, b) => b.at - a.at)) projected = projected.slice(0, edit.at) + edit.value + projected.slice(edit.at + (edit.remove ?? 0))
  return { version: 1, modelIdentity: JSON.stringify(model), sectionsIdentity: JSON.stringify(sections), html: projected,
    headings, chapters: resolveChapterLayoutEvents(parts, sections), chapterSections, notePolicies, noteCustomMarks }
}
