/**
 * Word field instruction/cache model for the OOXML backend.
 *
 * Fields are data, never code: instructions are stored verbatim, classified
 * into a small supported set (PAGE, NUMPAGES, REF/NOTEREF, TOC, CITATION/
 * BIBLIOGRAPHY) and never executed. DDE, macro, INCLUDE* and unknown
 * instructions are preserved read-only. Cache refresh is an explicit caller
 * operation with bounded display text that refuses to flatten structured
 * results (hyperlinks, nested fields); authoring is limited to typed native
 * fields (PAGE/NUMPAGES/REF/NOTEREF/TOC) whose instruction is derived from
 * parameters and can never be supplied verbatim.
 */
import { attribute, children, escapeXml, name, namespace, parseXml, text, raw, WORD_NAMESPACES, type XmlNode } from './xml'
import {
  isWordFields, isWordFieldCache, FIELD_CACHE_LIMIT,
  type WordField, type WordFieldKind, type WordFields
} from '../../shared/ooxml-annotations'
import {
  isWordStoryFieldCache, isWordStoryFieldParams, wordStoryFieldInstruction,
  type WordStoryFieldParams
} from '../../shared/word-story-fields'

// ─── Instruction classification ───

const FIELD_KINDS: Record<string, WordFieldKind> = {
  PAGE: 'page',
  NUMPAGES: 'numPages',
  REF: 'ref',
  NOTEREF: 'ref',
  TOC: 'toc',
  CITATION: 'citation',
  BIBLIOGRAPHY: 'citation'
}

/** First alphabetic token of a field instruction; never evaluated. */
export function fieldInstructionHead(instruction: string): string {
  return instruction.trim().match(/^([A-Za-z]+)/)?.[1]?.toUpperCase() ?? ''
}

/** Classify a verbatim instruction; unrecognized instructions stay `unknown`/read-only. */
export function classifyFieldInstruction(instruction: string): WordFieldKind {
  return FIELD_KINDS[fieldInstructionHead(instruction)] ?? 'unknown'
}

/** Exact allowlist for authored fields: bare page-number instructions only. */
export const AUTHORABLE_FIELD_INSTRUCTIONS: Readonly<Record<'page' | 'numPages', string>> = {
  page: ' PAGE ',
  numPages: ' NUMPAGES '
}

export const isAuthorableFieldInstruction = (instruction: string): boolean =>
  /^\s*(PAGE|NUMPAGES)\s*$/.test(instruction)

// ─── Document body access (mirrors annotations.ts block ordering) ───

interface DocumentBlocks {
  blocks: XmlNode[]
  prefix: string
}

/**
 * Block container of a main document (`w:document/w:body`) or a referenced
 * header/footer story (`w:hdr`/`w:ftr` root). Both Transitional and Strict
 * namespaces resolve by URI.
 */
function blockContainer(xml: string): DocumentBlocks {
  const parsed = parseXml(xml)
  const roots = parsed.children.filter(node => node.type === 'tag')
  if (roots.length !== 1) throw new Error('Word field import requires exactly one root element')
  const root = roots[0]
  const rootName = 'name' in root ? root.name : ''
  const prefix = rootName.includes(':') ? rootName.split(':')[0] : ''
  const wordNamespace = namespace(root, prefix)
  if (!wordNamespace || !WORD_NAMESPACES.has(wordNamespace)) throw new Error('Unsupported Word document namespace')
  let container: XmlNode
  if (name(root) === 'w:document') {
    const bodies = children(root).filter(node => name(node) === 'w:body')
    if (bodies.length !== 1) throw new Error('Word field import requires exactly one body')
    container = bodies[0]
  } else if (name(root) === 'w:hdr' || name(root) === 'w:ftr') {
    container = root
  } else if (name(root) === 'w:footnotes' || name(root) === 'w:endnotes') {
    const noteTag = name(root) === 'w:footnotes' ? 'w:footnote' : 'w:endnote'
    const notes = children(root).filter(node => name(node) === noteTag && Number(attribute(node, 'id')) >= 1)
    const blocks = notes.flatMap(note => children(note).filter(node => (name(node) || node.type === 'comment') && name(node) !== 'w:sectPr'))
    if (blocks.length > 10000) throw new Error('Word block limit exceeded')
    return { blocks, prefix }
  } else {
    throw new Error('Word field import requires a document or header/footer story root')
  }
  const blocks = children(container).filter(node => (name(node) || node.type === 'comment') && name(node) !== 'w:sectPr')
  if (blocks.length > 10000) throw new Error('Word block limit exceeded')
  return { blocks, prefix }
}

function documentBlocks(documentXml: string): DocumentBlocks {
  return blockContainer(documentXml)
}

function checkBlockIds(blocks: XmlNode[], blockIds: string[]): void {
  if (!Array.isArray(blockIds) || blockIds.length !== blocks.length ||
      blockIds.some(id => typeof id !== 'string' || !/^[a-zA-Z0-9_-]{1,128}$/.test(id)) ||
      new Set(blockIds).size !== blockIds.length) {
    throw new Error('Word field block identities do not match the document blocks')
  }
}

function descendants(node: XmlNode): XmlNode[] {
  return children(node).flatMap(child => [child, ...descendants(child)])
}

/** Character offset of `target` within the block's concatenated `w:t` text. */
function offsetOf(block: XmlNode, target: XmlNode): number {
  let offset = 0
  let found = false
  const walk = (node: XmlNode): void => {
    if (found) return
    if (node === target) { found = true; return }
    if (name(node) === 'w:t') { offset += text(node).length; return }
    for (const child of children(node)) walk(child)
  }
  walk(block)
  if (!found) throw new Error('Word field target is outside its block')
  return offset
}

// ─── Import ───

interface FieldScanEntry {
  node: XmlNode
  form: 'simple' | 'complex'
  instruction: string
  cached: string | null
  locked: boolean
  /** Complex-form boundary runs; `separate` is null when the field has no cache. */
  boundary?: { separate: XmlNode | null; end: XmlNode }
}

interface ComplexFrame {
  instruction: string
  cached: string
  separate: boolean
  locked: boolean
  beginRun: XmlNode | null
  separateRun: XmlNode | null
  nested: number
}

const isOn = (value: string | undefined): boolean => ['1', 'true', 'on'].includes(value || '')

/**
 * Scan a block's descendants in document order for simple and complex fields.
 * Complex fields nest in real documents. A nested field inside an outer
 * field's instruction region folds into the outer verbatim instruction (so
 * nothing is interpreted); a nested field inside the outer cached result is
 * display text, so only its own cache reaches the outer cache.
 */
/**
 * Cached-result text of one node: `w:t` content in document order with
 * `w:tab` mirrored as a tab character and `w:br`/`w:cr` as a newline, so a
 * structured multi-entry cache (e.g. a default-tab TOC column) round-trips
 * through the catalog exactly instead of silently dropping its separators.
 */
const cachedTextOf = (node: XmlNode): string =>
  descendants(node).map(child => {
    const tag = name(child)
    if (tag === 'w:t') return text(child)
    if (tag === 'w:tab') return '\t'
    if (tag === 'w:br' || tag === 'w:cr') return '\n'
    return ''
  }).join('')

function scanBlockFields(block: XmlNode): FieldScanEntry[] {
  const entries: FieldScanEntry[] = []
  const stack: ComplexFrame[] = []
  /** Display text of the innermost field that is past its separator, plus every
   *  enclosing field already past its own separator. */
  const appendCached = (value: string): void => {
    const top = stack[stack.length - 1]
    if (!top || !top.separate) return
    for (let index = stack.length - 1; index >= 0; index--) {
      if (stack[index].separate) stack[index].cached += value
    }
  }
  const walk = (node: XmlNode): void => {
    const tag = name(node)
    if (tag === 'w:fldSimple') {
      const cached = cachedTextOf(node)
      appendCached(cached)
      entries.push({
        node, form: 'simple',
        instruction: attribute(node, 'instr') ?? '',
        cached: cached || null,
        locked: isOn(attribute(node, 'fldLock'))
      })
      return
    }
    const parent = (node as { parent?: XmlNode }).parent
    if (tag === 'w:fldChar' && parent && name(parent) === 'w:r') {
      const type = attribute(node, 'fldCharType')
      if (type === 'begin') {
        const frame: ComplexFrame = {
          instruction: '', cached: '', separate: false, locked: isOn(attribute(node, 'fldLock')),
          beginRun: stack.length ? null : parent, separateRun: null, nested: stack.length
        }
        stack.push(frame)
        return
      }
      if (type === 'separate' && stack.length) {
        const top = stack[stack.length - 1]
        top.separate = true
        if (!top.nested) top.separateRun = parent
        return
      }
      if (type === 'end' && stack.length) {
        const frame = stack.pop()!
        const outer = stack[stack.length - 1]
        if (frame.nested === 0) {
          entries.push({
            node: frame.beginRun!, form: 'complex',
            instruction: frame.instruction.trim(),
            // An over-long nested result stays unknown rather than truncating
            // display text or dropping the whole field catalog.
            cached: frame.separate && frame.cached.length <= FIELD_CACHE_LIMIT ? frame.cached || null : null,
            locked: frame.locked,
            boundary: { separate: frame.separateRun, end: parent }
          })
        } else if (outer && !outer.separate) {
          // Only an instruction-region nested field is part of the outer instruction.
          outer.instruction += `{ ${frame.instruction} }`
        }
        return
      }
    }
    if (tag === 'w:instrText' && stack.length) {
      stack[stack.length - 1].instruction += text(node)
      return
    }
    if (tag === 'w:t' && stack.length && stack[stack.length - 1].separate) {
      appendCached(text(node))
      return
    }
    // Structured cache mirrors: tabs and line breaks inside a cached result
    // (e.g. a multi-entry default-tab TOC) are display text, not markup.
    if (tag === 'w:tab' && stack.length && stack[stack.length - 1].separate) {
      appendCached('\t')
      return
    }
    if ((tag === 'w:br' || tag === 'w:cr') && stack.length && stack[stack.length - 1].separate) {
      appendCached('\n')
      return
    }
    for (const child of children(node)) walk(child)
  }
  for (const child of children(block)) walk(child)
  return entries
}

function scanDocumentFields(xml: string): { blocks: XmlNode[]; prefix: string; entries: FieldScanEntry[] } {
  const { blocks, prefix } = blockContainer(xml)
  const entries: FieldScanEntry[] = []
  for (const block of blocks) entries.push(...scanBlockFields(block))
  return { blocks, prefix, entries }
}

/** Import fields from a referenced header/footer story part. Identities are deterministic per part. */
export function importWordStoryFields(storyXml: string, blockIds: string[]): WordFields {
  return importWordFields(storyXml, blockIds)
}

/** Import every field in the main document body; the result passes `isWordFields`. */
export function importWordFields(documentXml: string, blockIds: string[]): WordFields {
  const { blocks, entries } = scanDocumentFields(documentXml)
  checkBlockIds(blocks, blockIds)
  const fields: WordField[] = entries.map((entry, index) => {
    const kind = classifyFieldInstruction(entry.instruction)
    return {
      id: `field-${index + 1}`,
      kind,
      form: entry.form,
      instruction: entry.instruction || ' ',
      cached: entry.cached,
      readOnly: kind === 'unknown' || entry.locked,
      anchor: { blockId: blockIds[entryBlockIndex(blocks, entry)], start: 0, end: 0 }
    }
  })
  if (fields.length > 2000) throw new Error('Word field budget exceeded')
  // Anchors carry the field's zero-length position within its top-level block.
  entries.forEach((entry, index) => {
    const blockIndex = entryBlockIndex(blocks, entry)
    const offset = offsetOf(blocks[blockIndex], entry.node)
    fields[index].anchor = { blockId: blockIds[blockIndex], start: offset, end: offset }
  })
  const model: WordFields = { version: 1, fields }
  if (!isWordFields(model)) throw new Error('Imported Word fields failed validation')
  return model
}

function entryBlockIndex(blocks: XmlNode[], entry: FieldScanEntry): number {
  let current: XmlNode | null = entry.node
  while (current) {
    const index = blocks.indexOf(current)
    if (index !== -1) return index
    current = (current as { parent?: XmlNode }).parent ?? null
  }
  throw new Error('Word field block unavailable')
}

// ─── Explicit cache refresh (never instruction execution) ───

/** Resolve one catalog field plus its scan entry by deterministic identity. */
function locateField(documentXml: string, fieldId: string):
  { entry: FieldScanEntry; field: WordField; prefix: string } {
  const { blocks, prefix, entries } = scanDocumentFields(documentXml)
  const model = importWordFields(documentXml, blocks.map((_, index) => `scan-${index}`))
  const index = model.fields.findIndex(field => field.id === fieldId)
  if (index === -1) throw new Error('Word field not found')
  const entry = entries[index]
  if (!entry) throw new Error('Word field relocation failed')
  return { entry, field: model.fields[index], prefix }
}

/** A run whose payload is only text (the only cache content a bounded rewrite may replace). */
function isPlainCacheRun(node: XmlNode): boolean {
  if (name(node) !== 'w:r') return false
  return children(node).every(child =>
    ['w:rPr', 'w:t', 'w:tab', 'w:br', 'w:cr'].includes(name(child)) || (child.type === 'text' && !child.data.trim()))
}

/** Siblings strictly between a complex field's separate and end markers. */
function complexCacheRegion(entry: FieldScanEntry):
  { separate: XmlNode; end: XmlNode; siblings: XmlNode[] } | null {
  const boundary = entry.boundary
  if (!boundary || !boundary.separate) return null
  const separate = boundary.separate
  const end = boundary.end
  const parent = (separate as { parent?: XmlNode }).parent as XmlNode | undefined
  if (!parent || (end as { parent?: XmlNode }).parent !== parent) return null
  const siblings = children(parent)
  const separateIndex = siblings.indexOf(separate)
  const endIndex = siblings.indexOf(end)
  if (separateIndex === -1 || endIndex === -1 || endIndex <= separateIndex) return null
  return { separate, end, siblings: siblings.slice(separateIndex + 1, endIndex) }
}

/** Bounded cache-refresh shape of a field's result region. */
export type WordFieldCacheRegion = 'simple' | 'plain-runs' | 'unsupported'

/**
 * Classify a field's cached result region without changing anything. `simple`
 * and `plain-runs` are the only shapes a bounded cache rewrite may replace;
 * structured results (hyperlinks, nested fields, unknown run payloads) are
 * `unsupported` and preserved byte-exactly.
 */
export function fieldCacheRegion(documentXml: string, fieldId: string): WordFieldCacheRegion {
  const { entry, field } = locateField(documentXml, fieldId)
  if (field.readOnly || field.kind === 'unknown') return 'unsupported'
  if (entry.form === 'simple') {
    const usable = children(entry.node).every(child =>
      (child.type === 'text' && !child.data.trim()) || isPlainCacheRun(child))
    return usable ? 'simple' : 'unsupported'
  }
  const region = complexCacheRegion(entry)
  if (!region) return 'unsupported'
  return region.siblings.every(node => (node.type === 'text' && !node.data.trim()) || isPlainCacheRun(node))
    ? 'plain-runs' : 'unsupported'
}

/**
 * Replace a field's cached display text. Simple fields rebuild their child
 * runs (first run's `w:rPr` retained); complex fields rewrite the runs between
 * their separate/end markers when both boundaries share one parent and the
 * whole result region is plain runs. Unknown, locked or structured fields
 * refuse rather than flatten a hyperlinked/nested result. The instruction
 * itself is never changed or executed.
 */
export function updateFieldCache(documentXml: string, fieldId: string, cached: string): string {
  if (!isWordFieldCache(cached) || cached.length > 1000) throw new Error('Invalid Word field cache text')
  const { entry, field, prefix } = locateField(documentXml, fieldId)
  if (field.readOnly || field.kind === 'unknown') throw new Error('Word field is preserved read-only')
  const p = prefix ? prefix + ':' : ''
  const cacheRun = (rPr: string) => `<${p}r>${rPr}${cacheRunPayload(p, cached)}</${p}r>`
  if (entry.form === 'simple') {
    const node = entry.node
    const nodeRaw = raw(documentXml, node)
    const nodeName = (node as { name?: string }).name
    if (!nodeName) throw new Error('Word field range unavailable')
    if (nodeRaw.endsWith('/>')) {
      return documentXml.slice(0, node.startIndex!) + nodeRaw.slice(0, -2) + '>' + cacheRun('') +
        `</${nodeName}>` + documentXml.slice(node.endIndex! + 1)
    }
    for (const child of children(node)) {
      if (name(child) === 'w:r') {
        if (!isPlainCacheRun(child)) throw new Error('Word simple field result is structured and preserved')
        continue
      }
      if (child.type === 'text' && !child.data.trim()) continue
      throw new Error('Word simple field holds unsupported content')
    }
    const firstRun = children(node).find(child => name(child) === 'w:r')
    const rPr = firstRun && children(firstRun).find(child => name(child) === 'w:rPr')
    const openEnd = nodeRaw.indexOf('>')
    if (openEnd === -1 || !nodeRaw.endsWith(`</${nodeName}>`)) throw new Error('Word field range unavailable')
    return documentXml.slice(0, node.startIndex!) +
      nodeRaw.slice(0, openEnd + 1) + cacheRun(rPr ? raw(documentXml, rPr) : '') + `</${nodeName}>` +
      documentXml.slice(node.endIndex! + 1)
  }
  const region = complexCacheRegion(entry)
  if (!region) throw new Error('Word complex field has no cached result region')
  if (!region.siblings.every(node => (node.type === 'text' && !node.data.trim()) || isPlainCacheRun(node))) {
    throw new Error('Word complex field result is structured and preserved')
  }
  const firstCachedRun = region.siblings.find(node => name(node) === 'w:r')
  const rPr = firstCachedRun && children(firstCachedRun).find(node => name(node) === 'w:rPr')
  return documentXml.slice(0, region.separate.endIndex! + 1) +
    cacheRun(rPr ? raw(documentXml, rPr) : '') +
    documentXml.slice(region.end.startIndex!)
}

/**
 * Run payload of a cached display string: text goes to `w:t` (space
 * preserved), a tab becomes Word's own `<w:tab/>` and a newline a `<w:br/>`,
 * so a structured multi-entry cache (Heading\tPage lines) round-trips through
 * the import mirror exactly instead of being flattened into raw text.
 */
function cacheRunPayload(p: string, cached: string): string {
  const parts = cached.split(/([\t\n])/).filter(part => part.length)
  if (!parts.length) return `<${p}t/>`
  return parts.map(part => part === '\t' ? `<${p}tab/>` : part === '\n' ? `<${p}br/>`
    : `<${p}t xml:space="preserve">${escapeXml(part)}</${p}t>`).join('')
}

// ─── Safe native field authoring ───

function assertPlainParagraph(block: XmlNode): void {
  if (name(block) !== 'w:p') throw new Error('Word field authoring requires a paragraph block')
  for (const node of children(block)) {
    if (['w:pPr', 'w:r'].includes(name(node))) continue
    if (node.type === 'text' && !node.data.trim()) continue
    throw new Error('Word field authoring requires a plain paragraph')
  }
  for (const run of children(block).filter(node => name(node) === 'w:r')) {
    for (const child of children(run)) {
      if (['w:rPr', 'w:t', 'w:br'].includes(name(child))) continue
      if (child.type === 'text' && !child.data.trim()) continue
      throw new Error('Word field authoring requires plain runs')
    }
  }
}

/**
 * A paragraph a new field may be appended to: it must be a `w:p`, and every
 * complex field inside it must be closed, so the appended field can never land
 * inside another field's instruction or cached result. Formatting, existing
 * runs and simple fields are preserved byte-exactly.
 */
function assertAppendableParagraph(block: XmlNode): void {
  if (name(block) !== 'w:p') throw new Error('Word field authoring requires a paragraph block')
  let depth = 0
  const walk = (node: XmlNode): void => {
    const tag = name(node)
    if (tag === 'w:fldSimple') return
    if (tag === 'w:fldChar') {
      const parent = (node as { parent?: XmlNode }).parent
      if (parent && name(parent) === 'w:r') {
        const type = attribute(node, 'fldCharType')
        if (type === 'begin') depth++
        else if (type === 'end') depth--
      }
      return
    }
    for (const child of children(node)) walk(child)
  }
  for (const child of children(block)) walk(child)
  if (depth !== 0) throw new Error('Word field authoring requires closed field regions')
}

function buildFieldXml(prefix: string, instruction: string, form: 'simple' | 'complex', cached: string): string {
  const p = prefix ? prefix + ':' : ''
  const result = cached ? `<${p}r>${cacheRunPayload(p, cached)}</${p}r>` : `<${p}r><${p}t/></${p}r>`
  if (form === 'simple') {
    return `<${p}fldSimple ${p}instr="${escapeXml(instruction)}">${result}</${p}fldSimple>`
  }
  return `<${p}r><${p}fldChar ${p}fldCharType="begin"/></${p}r>` +
    `<${p}r><${p}instrText xml:space="preserve">${escapeXml(instruction)}</${p}instrText></${p}r>` +
    `<${p}r><${p}fldChar ${p}fldCharType="separate"/></${p}r>` +
    result +
    `<${p}r><${p}fldChar ${p}fldCharType="end"/></${p}r>`
}

/**
 * Serialize one typed field (PAGE/NUMPAGES/REF/NOTEREF/TOC) as native field
 * XML. `prefix` is the Word namespace prefix without its colon (`w`, `q`, or
 * empty). The instruction is derived from the parameters, never supplied
 * verbatim; used by both in-place authoring and full story-part rendering.
 */
export function wordFieldXml(
  prefix: string, params: WordStoryFieldParams, form: 'simple' | 'complex', cached: string
): string {
  if (!isWordStoryFieldParams(params)) throw new Error('Only typed PAGE/NUMPAGES/REF/TOC fields are authorable')
  if (!isWordStoryFieldCache(cached) || cached.length > 1000) throw new Error('Invalid Word field cache text')
  return buildFieldXml(prefix, wordStoryFieldInstruction(params), form, cached)
}

function appendFieldToBlock(documentXml: string, block: XmlNode, fieldXml: string): string {
  const blockRaw = raw(documentXml, block)
  const blockName = (block as { name?: string }).name
  if (!blockName) throw new Error('Word field target block unavailable')
  if (blockRaw.endsWith('/>')) {
    return documentXml.slice(0, block.startIndex!) + blockRaw.slice(0, -2) + '>' + fieldXml + `</${blockName}>` +
      documentXml.slice(block.endIndex! + 1)
  }
  const close = blockRaw.lastIndexOf('</')
  if (close === -1) throw new Error('Word field target block unavailable')
  return documentXml.slice(0, block.startIndex!) + blockRaw.slice(0, close) + fieldXml + blockRaw.slice(close) +
    documentXml.slice(block.endIndex! + 1)
}

/**
 * Append a typed native field (PAGE, NUMPAGES, REF/NOTEREF, TOC) to a
 * document/story paragraph. The instruction is *derived* from the typed
 * parameters (`wordStoryFieldInstruction`) and can never be supplied
 * verbatim, so DDE, macro, INCLUDE or arbitrary instructions are
 * unrepresentable. Paragraph formatting and existing runs/fields are
 * preserved; the appended field is always placed outside every closed field
 * region. `form` selects the simple or complex representation and `cached` is
 * the initial display projection (refresh it explicitly through
 * `updateFieldCache`).
 */
export function authorWordField(
  containerXml: string, blockIndex: number, params: WordStoryFieldParams,
  form: 'simple' | 'complex' = 'complex', cached = '1'
): string {
  if (!isWordStoryFieldParams(params)) throw new Error('Only typed PAGE/NUMPAGES/REF/TOC fields are authorable')
  if (!isWordStoryFieldCache(cached) || cached.length > 1000) throw new Error('Invalid Word field cache text')
  const { blocks, prefix } = blockContainer(containerXml)
  if (!Number.isInteger(blockIndex) || blockIndex < 0 || blockIndex >= blocks.length) {
    throw new Error('Word field target block unavailable')
  }
  const block = blocks[blockIndex]
  assertAppendableParagraph(block)
  return appendFieldToBlock(containerXml, block, wordFieldXml(prefix, params, form, cached))
}

/**
 * Append a native PAGE/NUMPAGES field to a plain paragraph. The instruction
 * comes from the exact allowlist; `form` selects the simple or complex
 * representation. The cached display starts as `1` and is refreshed only
 * through `updateFieldCache`. Plain-paragraph-only: use `authorWordField` to
 * append into a formatted paragraph.
 */
export function authorPageNumberField(
  documentXml: string, blockIndex: number, kind: 'page' | 'numPages', form: 'simple' | 'complex' = 'simple'
): string {
  if (kind !== 'page' && kind !== 'numPages') throw new Error('Only page-number fields are authorable')
  const { blocks } = blockContainer(documentXml)
  if (!Number.isInteger(blockIndex) || blockIndex < 0 || blockIndex >= blocks.length) {
    throw new Error('Word field target block unavailable')
  }
  assertPlainParagraph(blocks[blockIndex])
  return authorWordField(documentXml, blockIndex, { kind }, form, '1')
}

/**
 * Append a native PAGE/NUMPAGES field inside a referenced header/footer story
 * part (`w:hdr`/`w:ftr` root). Source-bound: the caller supplies the verified
 * current part bytes and republishes the part through the owned package flow.
 */
export function authorStoryPageNumberField(
  storyXml: string, blockIndex: number, kind: 'page' | 'numPages', form: 'simple' | 'complex' = 'simple'
): string {
  return authorPageNumberField(storyXml, blockIndex, kind, form)
}
