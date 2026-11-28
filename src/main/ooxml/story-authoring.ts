/**
 * Source-bound rich story authoring: render a validated header/footer story
 * model into native OOXML bytes and publish it through the relationship graph.
 *
 * This is the rich successor of the plain-paragraph draft renderer: it
 * serializes paragraph alignment, direct paragraph formatting, the canonical
 * run-mark subset (bold/italic/underline/strike/textStyle/highlight/
 * wordLanguage) and typed native fields (PAGE/NUMPAGES/REF/NOTEREF/TOC). Field
 * instructions are *derived* from typed parameters, never supplied verbatim,
 * so DDE, macro, INCLUDE and arbitrary instructions are unrepresentable.
 *
 * Serialization is validated against the story model validator and re-imported
 * after publication: the returned proof carries the part root, block
 * identities, the field catalog and the authored-field correspondence, so the
 * caller can bind provenance to the resulting package hash. Unsupported
 * paragraph properties (named styles, numbering, unknown attributes) fail
 * closed rather than emitting a dangling reference, and every untouched
 * package part is preserved byte-for-byte.
 */
import { createHash } from 'crypto'
import type { OoxmlZipPart } from '../ooxml-zip'
import { assertXmlText, children, escapeXml, name, parseXml, type XmlNode } from './xml'
import { styleChanges, type RunMark } from './run-format'
import { highlightChanges } from './run-highlight'
import { languageChanges } from './run-language'
import { paragraphFormatChanges } from './paragraph-format'
import type { WordParagraphFormat } from '../../shared/word-formatting'
import { importWordStoryFields, wordFieldXml } from './fields'
import { publishStoryPartBound } from './story-publication'
import { storyRelationshipNamespace } from './sections'
import { isWordFields, type WordFields } from '../../shared/ooxml-annotations'
import {
  isWordStoryModel, storyModelBlockIds, storyModelFieldNodes, type WordStory
} from '../../shared/word-stories'
import {
  isWordStoryFieldNode, wordStoryFieldNodeForm, wordStoryFieldNodeInstruction,
  wordStoryFieldNodeParams, type WordStoryFieldNode
} from '../../shared/word-story-fields'

const sha256 = (bytes: Buffer | string): string => createHash('sha256').update(bytes).digest('hex')

/** Story paragraph properties this renderer emits, in CT_PPr schema order. */
const PARAGRAPH_PROPERTY_ORDER: Record<string, number> = {
  'w:pStyle': 1, 'w:keepNext': 2, 'w:keepLines': 3, 'w:pageBreakBefore': 4, 'w:widowControl': 6,
  'w:tabs': 11, 'w:spacing': 21, 'w:ind': 22, 'w:jc': 26
}
/** Run properties this renderer emits, in CT_RPr schema order. */
const RUN_PROPERTY_ORDER: Record<string, number> = {
  'w:rStyle': 1, 'w:rFonts': 2, 'w:b': 3, 'w:i': 5, 'w:strike': 8, 'w:color': 17, 'w:sz': 23,
  'w:highlight': 25, 'w:u': 26, 'w:shd': 28, 'w:lang': 35
}

/** Paragraph attributes the renderer understands; identity attributes are ignored in output. */
const PARAGRAPH_ATTRIBUTES = ['blockId', 'wordBlock', 'textAlign', 'wordParagraphFormat', 'pageBreakBefore', 'keepWithNext']
// Shared editor schema defaults do not author source-owned style/list/section
// bindings. Non-null values still refuse until those story contracts exist.
const NULL_PARAGRAPH_DEFAULTS = [
  'styleId', 'wordStyleId', 'wordNumbering', 'wordNumberingLabel', 'wordStyleDisplay', 'wordSectionId',
  'wordImageRuns', 'wordAnchorStandalone', 'wordObjectStructural'
]
const ALIGNMENTS: Record<string, string> = { left: 'left', right: 'right', center: 'center', justify: 'both' }

/** Split generated property XML into top-level fragments and verify schema order membership. */
function propertyFragments(xml: string, order: Record<string, number>, wordNamespace: string,
  limit: number): Array<{ tag: string; xml: string }> {
  if (!xml.trim()) return []
  const wrapper = `<w:wrap xmlns:w="${escapeXml(wordNamespace)}">${xml}</w:wrap>`
  const root = parseXml(wrapper).children.find(node => node.type === 'tag')
  if (!root) throw new Error('Invalid Word story property XML')
  const fragments: Array<{ tag: string; xml: string }> = []
  for (const node of children(root)) {
    if (node.type === 'text' && !node.data.trim()) continue
    const tag = name(node)
    if (order[tag] === undefined) throw new Error(`Unsupported Word story property: ${tag}`)
    fragments.push({ tag, xml: wrapper.slice(node.startIndex!, node.endIndex! + 1) })
  }
  if (fragments.length > limit) throw new Error('Word story property budget exceeded')
  return fragments
}

function orderProperties(fragments: Array<{ tag: string; xml: string }>, order: Record<string, number>): string {
  return [...fragments].sort((a, b) => order[a.tag] - order[b.tag]).map(fragment => fragment.xml).join('')
}

/** Options the source-bound rich story renderer passes for run-level style binding. */
export interface WordStoryRunOptions {
  /** Source-bound character style (`w:rStyle`) resolved by the caller against the package catalog. */
  characterStyle?: string
  lineBreak?: boolean
}

function renderRun(marks: RunMark[], value: string, wordNamespace: string, options?: WordStoryRunOptions): string {
  const fragments: Array<{ tag: string; xml: string }> = []
  const declared = marks.find(mark => mark?.type === 'textStyle' &&
    (mark.attrs as Record<string, unknown> | undefined)?.characterStyleId !== undefined)
    ?.attrs?.characterStyleId
  if (declared !== undefined && typeof declared !== 'string') throw new Error('Invalid Word story character style reference')
  if (declared !== undefined && options?.characterStyle === undefined) {
    throw new Error('Word story character styles require the source-bound story renderer')
  }
  if (declared !== undefined && declared !== options?.characterStyle) {
    throw new Error('Word story character style does not match its authored mark')
  }
  if (options?.characterStyle !== undefined) {
    const styleId = options.characterStyle
    if (!styleId || styleId.length > 128 || /[<>&"'\u0000-\u001F\u007F]/.test(styleId)) {
      throw new Error('Invalid Word story character style reference')
    }
    fragments.push({ tag: 'w:rStyle', xml: `<w:rStyle w:val="${escapeXml(styleId)}"/>` })
  }
  const seen = new Set<string>()
  for (const mark of marks) {
    if (!mark || typeof mark !== 'object' || typeof mark.type !== 'string') {
      throw new Error('Unsupported Word story run mark')
    }
    if (seen.has(mark.type)) continue
    seen.add(mark.type)
    switch (mark.type) {
      case 'bold': fragments.push({ tag: 'w:b', xml: '<w:b/>' }); break
      case 'italic': fragments.push({ tag: 'w:i', xml: '<w:i/>' }); break
      case 'underline': fragments.push({ tag: 'w:u', xml: '<w:u w:val="single"/>' }); break
      case 'strike': fragments.push({ tag: 'w:strike', xml: '<w:strike/>' }); break
      case 'textStyle':
        fragments.push(...propertyFragments(styleChanges(marks, undefined).added, RUN_PROPERTY_ORDER, wordNamespace, 8))
        break
      case 'highlight':
        fragments.push(...propertyFragments(highlightChanges(marks, undefined).added, RUN_PROPERTY_ORDER, wordNamespace, 8))
        break
      case 'wordLanguage':
        fragments.push(...propertyFragments(languageChanges(marks, undefined).added, RUN_PROPERTY_ORDER, wordNamespace, 8))
        break
      default:
        throw new Error(`Unsupported Word story run mark: ${mark.type}`)
    }
  }
  assertXmlText(value)
  const properties = orderProperties(fragments, RUN_PROPERTY_ORDER)
  const rPr = properties ? `<w:rPr>${properties}</w:rPr>` : ''
  // A modeled tab character is serialized as Word's own `<w:tab/>` element (a
  // literal tab inside `w:t` is not what Word writes), so the source-bound
  // import can pin the tab position back to the model text.
  const parts = value.split('\t')
  const payload = parts.length === 1
    ? `<w:t${/^ | $/.test(value) || value === '' ? ' xml:space="preserve"' : ''}>${escapeXml(value)}</w:t>`
    : parts.map((part, index) => `${index ? '<w:tab/>' : ''}${part === ''
      ? '' : `<w:t${/^ | $/.test(part) ? ' xml:space="preserve"' : ''}>${escapeXml(part)}</w:t>`}`).join('')
  return `<w:r>${rPr}${options?.lineBreak ? '<w:br/>' : payload}</w:r>`
}

function renderField(node: WordStoryFieldNode): string {
  return wordFieldXml('w', wordStoryFieldNodeParams(node.attrs), wordStoryFieldNodeForm(node.attrs), node.attrs.cached)
}

function renderInline(inline: Array<Record<string, unknown>>, wordNamespace: string): string {
  const runs: string[] = []
  let current: { marks: RunMark[]; value: string } | null = null
  const flush = (): void => {
    if (!current) return
    runs.push(renderRun(current.marks, current.value, wordNamespace))
    current = null
  }
  for (const node of inline) {
    if (isWordStoryFieldNode(node)) {
      flush()
      runs.push(renderField(node))
      continue
    }
    if (node?.type === 'hardBreak') {
      flush()
      runs.push(renderRun((node.marks || []) as RunMark[], '', wordNamespace, { lineBreak: true }))
      continue
    }
    if (node?.type !== 'text') throw new Error('Unsupported Word story inline content')
    const value = typeof node.text === 'string' ? node.text : ''
    const marks = (node.marks || []) as RunMark[]
    if (current && JSON.stringify(current.marks) === JSON.stringify(marks)) {
      current.value += value
      continue
    }
    flush()
    current = { marks, value }
  }
  flush()
  return runs.join('')
}

function renderParagraph(node: Record<string, unknown>, wordNamespace: string): string {
  const attrs = (node.attrs || {}) as Record<string, unknown>
  for (const key of Object.keys(attrs)) {
    if (!PARAGRAPH_ATTRIBUTES.includes(key) && !(attrs[key] === null && NULL_PARAGRAPH_DEFAULTS.includes(key))) {
      throw new Error(`Unsupported Word story paragraph property: ${key}`)
    }
  }
  const fragments: Array<{ tag: string; xml: string }> = []
  if (attrs.textAlign !== undefined && attrs.textAlign !== null) {
    const value = ALIGNMENTS[String(attrs.textAlign)]
    if (!value) throw new Error('Unsupported Word story paragraph alignment')
    fragments.push({ tag: 'w:jc', xml: `<w:jc w:val="${value}"/>` })
  }
  if (attrs.wordParagraphFormat !== undefined && attrs.wordParagraphFormat !== null) {
    const changes = paragraphFormatChanges(null, attrs.wordParagraphFormat as WordParagraphFormat, undefined, '')
    fragments.push(...propertyFragments(changes.added, PARAGRAPH_PROPERTY_ORDER, wordNamespace, 32))
  }
  for (const [key, tag] of [['keepWithNext', 'w:keepNext'], ['pageBreakBefore', 'w:pageBreakBefore']] as const) {
    if (attrs[key] === undefined || attrs[key] === null) continue
    if (typeof attrs[key] !== 'boolean') throw new Error('Unsupported Word story paragraph flag')
    fragments.push({ tag, xml: `<${tag} w:val="${attrs[key] ? '1' : '0'}"/>` })
  }
  const properties = orderProperties(fragments, PARAGRAPH_PROPERTY_ORDER)
  const pPr = properties ? `<w:pPr>${properties}</w:pPr>` : ''
  const inline = Array.isArray(node.content) ? node.content as Array<Record<string, unknown>> : []
  const runs = renderInline(inline, wordNamespace)
  if (!pPr && !runs) return '<w:p/>'
  return `<w:p>${pPr}${runs}</w:p>`
}

/**
 * Render an unbound story model into a native `w:hdr`/`w:ftr` part. The model
 * must pass `isWordStoryModel`; a story with empty content renders a single
 * empty paragraph (the explicit blank-suppression shape).
 */
export function renderWordStoryPart(story: WordStory, wordNamespace: string): Buffer {
  if (!story || typeof story !== 'object' || (story.kind !== 'header' && story.kind !== 'footer')) {
    throw new Error('Invalid Word story kind')
  }
  if (!story.model || !isWordStoryModel(story.model)) throw new Error('Invalid Word story model')
  if (story.partName || story.relationshipId || story.checksum) throw new Error('Authored Word stories must be unbound')
  const content = (story.model.content || []) as Array<Record<string, unknown>>
  const paragraphs = content.length ? content : [null]
  const tag = story.kind === 'header' ? 'w:hdr' : 'w:ftr'
  const rendered = paragraphs.map(node => node === null ? '<w:p/>' : renderParagraph(node, wordNamespace)).join('')
  return Buffer.from(`<${tag} xmlns:w="${escapeXml(wordNamespace)}">${rendered}</${tag}>`)
}

export interface WordStoryPartProof {
  kind: 'header' | 'footer'
  root: 'w:hdr' | 'w:ftr'
  /** Stable block identities used for the field catalog anchors. */
  blockIds: string[]
  blocks: number
  /** Re-imported field catalog; unknown instructions stay read-only. */
  fields: WordFields
  /** Concatenated `w:t` text of the part (instructions excluded). */
  text: string
  blank: boolean
  checksum: string
}

const blockText = (node: XmlNode): string =>
  name(node) === 'w:t' ? children(node).map(child => child.type === 'text' ? child.data : '').join('')
    : children(node).map(blockText).join('')

/**
 * Re-import a rendered/published story part and prove its root, block
 * identities, field catalog and text projection. Throws when the bytes are
 * not a valid single-root story part or the catalog fails validation.
 */
export function proveWordStoryPart(bytes: Buffer, kind: 'header' | 'footer', blockIds: string[]): WordStoryPartProof {
  if (!Buffer.isBuffer(bytes)) throw new Error('Word story proof requires part bytes')
  const xml = bytes.toString('utf8')
  const expected = kind === 'header' ? 'w:hdr' : 'w:ftr'
  const roots = parseXml(xml).children.filter(node => node.type === 'tag')
  if (roots.length !== 1 || name(roots[0]) !== expected) throw new Error('Invalid Word story part root')
  const blocks = children(roots[0]).filter(node => (name(node) || node.type === 'comment') && name(node) !== 'w:sectPr')
  if (!Array.isArray(blockIds) || blockIds.length !== blocks.length) {
    throw new Error('Word story part block identities do not match the part')
  }
  const fields = importWordStoryFields(xml, blockIds)
  if (!isWordFields(fields)) throw new Error('Invalid Word story field catalog')
  const text = blocks.map(blockText).join('\n')
  return {
    kind, root: expected as 'w:hdr' | 'w:ftr', blockIds: [...blockIds], blocks: blocks.length,
    fields, text, blank: !text.replace(/\n/g, ''), checksum: 'sha256:' + sha256(bytes)
  }
}

export interface AuthoredWordStoryPart {
  relationshipId: string
  partName: string
  checksum: string
  /** `w:headerReference`/`w:footerReference` element for the new part. */
  reference: string
  bytes: Buffer
  proof: WordStoryPartProof
}

/**
 * Render, publish and prove a rich story part in one step: allocates the part,
 * relationship and content type through the owned publication flow, then
 * re-imports the published bytes and verifies that every authored field node
 * appears with its exact derived instruction and cached projection.
 */
export function authorWordStoryPart(
  parts: OoxmlZipPart[], story: WordStory, wordNamespace: string
): AuthoredWordStoryPart {
  const bytes = renderWordStoryPart(story, wordNamespace)
  const relationshipNamespace = storyRelationshipNamespace(wordNamespace)
  const assigned = publishStoryPartBound(parts, story, bytes, relationshipNamespace)
  const part = parts.find(item => item.name === assigned.partName)
  if (!part || !part.data.equals(bytes)) throw new Error('Word story publication changed the rendered bytes')
  const blockIds = storyModelBlockIds(story.model)
  const proof = proveWordStoryPart(part.data, story.kind, blockIds)
  const authored = storyModelFieldNodes(story.model)
  if (proof.fields.fields.length !== authored.length) {
    throw new Error('Word story field catalog does not match the authored field nodes')
  }
  authored.forEach((node, index) => {
    const field = proof.fields.fields[index]
    const expected = wordStoryFieldNodeInstruction({ type: 'wordField', attrs: node.attrs })
    if (!field || field.instruction.trim() !== expected.trim() || field.cached !== node.attrs.cached || field.readOnly) {
      throw new Error('Word story field serialization does not match the authored field node')
    }
    if (field.anchor.blockId !== node.blockId) throw new Error('Word story field anchor does not match its authored block')
  })
  return {
    relationshipId: assigned.relationshipId, partName: assigned.partName, checksum: proof.checksum,
    reference: assigned.reference, bytes, proof
  }
}

// Reused by the source-bound rich story authoring track
// (`story-rich-authoring.ts`): identical run/property serialization, so the
// rich renderer can never diverge from the proved baseline encoding.
export {
  renderRun as renderWordStoryRun,
  renderField as renderWordStoryField,
  propertyFragments as wordStoryPropertyFragments,
  orderProperties as orderWordStoryProperties
}
