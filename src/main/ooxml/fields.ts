/**
 * Word field instruction/cache model for the OOXML backend.
 *
 * Fields are data, never code: instructions are stored verbatim, classified
 * into a small supported set (PAGE, NUMPAGES, REF/NOTEREF, TOC, CITATION/
 * BIBLIOGRAPHY) and never executed. DDE, macro, INCLUDE* and unknown
 * instructions are preserved read-only. Cache refresh is an explicit caller
 * operation with bounded display text; authoring is limited to safe native
 * page-number fields in both simple and complex form.
 */
import { attribute, children, escapeXml, name, namespace, parseXml, text, raw, WORD_NAMESPACES, type XmlNode } from './xml'
import {
  isWordFields, isWordFieldCache,
  type WordField, type WordFieldKind, type WordFields
} from '../../shared/ooxml-annotations'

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
 * Complex fields nest in real documents; nested instructions fold into the
 * outer field's verbatim instruction so nothing is interpreted.
 */
function scanBlockFields(block: XmlNode): FieldScanEntry[] {
  const entries: FieldScanEntry[] = []
  const stack: ComplexFrame[] = []
  const walk = (node: XmlNode): void => {
    const tag = name(node)
    if (tag === 'w:fldSimple') {
      entries.push({
        node, form: 'simple',
        instruction: attribute(node, 'instr') ?? '',
        cached: descendants(node).filter(child => name(child) === 'w:t').map(text).join('') || null,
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
        if (frame.nested === 0) {
          entries.push({
            node: frame.beginRun!, form: 'complex',
            instruction: frame.instruction.trim(),
            cached: frame.separate ? frame.cached || null : null,
            locked: frame.locked,
            boundary: { separate: frame.separateRun, end: parent }
          })
        } else {
          const outer = stack[stack.length - 1]
          if (outer) outer.instruction += `{ ${frame.instruction} }`
        }
        return
      }
    }
    if (tag === 'w:instrText' && stack.length) {
      stack[stack.length - 1].instruction += text(node)
      return
    }
    if (tag === 'w:t' && stack.length && stack[stack.length - 1].separate) {
      stack[stack.length - 1].cached += text(node)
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

/**
 * Replace a field's cached display text. Simple fields rebuild their child
 * runs (first run's `w:rPr` retained); complex fields rewrite the runs between
 * their separate/end markers when both boundaries share one parent. Unknown or
 * locked fields refuse. The instruction itself is never changed or executed.
 */
export function updateFieldCache(documentXml: string, fieldId: string, cached: string): string {
  if (!isWordFieldCache(cached) || cached.length > 1000) throw new Error('Invalid Word field cache text')
  const { blocks, prefix, entries } = scanDocumentFields(documentXml)
  const blockIds = blocks.map((_, index) => `scan-${index}`)
  const model = importWordFields(documentXml, blockIds)
  const index = model.fields.findIndex(field => field.id === fieldId)
  if (index === -1) throw new Error('Word field not found')
  const field = model.fields[index]
  if (field.readOnly || field.kind === 'unknown') throw new Error('Word field is preserved read-only')
  const entry = entries[index]
  if (!entry) throw new Error('Word field relocation failed')
  const p = prefix ? prefix + ':' : ''
  const cacheRun = (rPr: string) => `<${p}r>${rPr}<${p}t xml:space="preserve">${escapeXml(cached)}</${p}t></${p}r>`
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
      if (name(child) === 'w:r') continue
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
  if (!entry.boundary || !entry.boundary.separate) throw new Error('Word complex field has no cached result region')
  const separate = entry.boundary.separate
  const end = entry.boundary.end
  const parent = (separate as { parent?: XmlNode }).parent as XmlNode | undefined
  if (!parent || (end as { parent?: XmlNode }).parent !== parent) {
    throw new Error('Word complex field boundaries are not siblings')
  }
  const siblings = children(parent)
  const separateIndex = siblings.indexOf(separate)
  const endIndex = siblings.indexOf(end)
  if (separateIndex === -1 || endIndex === -1 || endIndex <= separateIndex) {
    throw new Error('Word complex field boundaries are not siblings')
  }
  const firstCachedRun = siblings.slice(separateIndex + 1, endIndex).find(node => name(node) === 'w:r')
  const rPr = firstCachedRun && children(firstCachedRun).find(node => name(node) === 'w:rPr')
  return documentXml.slice(0, separate.endIndex! + 1) +
    cacheRun(rPr ? raw(documentXml, rPr) : '') +
    documentXml.slice(end.startIndex!)
}

// ─── Safe native page-number authoring ───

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
 * Append a native PAGE/NUMPAGES field to a plain paragraph. The instruction
 * comes from the exact allowlist; `form` selects the simple or complex
 * representation. The cached display starts as `1` and is refreshed only
 * through `updateFieldCache`.
 */
export function authorPageNumberField(
  documentXml: string, blockIndex: number, kind: 'page' | 'numPages', form: 'simple' | 'complex' = 'simple'
): string {
  if (kind !== 'page' && kind !== 'numPages') throw new Error('Only page-number fields are authorable')
  const { blocks, prefix } = blockContainer(documentXml)
  if (!Number.isInteger(blockIndex) || blockIndex < 0 || blockIndex >= blocks.length) {
    throw new Error('Word field target block unavailable')
  }
  const block = blocks[blockIndex]
  assertPlainParagraph(block)
  const p = prefix ? prefix + ':' : ''
  const instruction = AUTHORABLE_FIELD_INSTRUCTIONS[kind]
  const fieldXml = form === 'simple'
    ? `<${p}fldSimple ${p}instr="${escapeXml(instruction)}"><${p}r><${p}t>1</${p}t></${p}r></${p}fldSimple>`
    : `<${p}r><${p}fldChar ${p}fldCharType="begin"/></${p}r>` +
      `<${p}r><${p}instrText xml:space="preserve">${escapeXml(instruction)}</${p}instrText></${p}r>` +
      `<${p}r><${p}fldChar ${p}fldCharType="separate"/></${p}r>` +
      `<${p}r><${p}t>1</${p}t></${p}r>` +
      `<${p}r><${p}fldChar ${p}fldCharType="end"/></${p}r>`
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
 * Append a native PAGE/NUMPAGES field inside a referenced header/footer story
 * part (`w:hdr`/`w:ftr` root). Source-bound: the caller supplies the verified
 * current part bytes and republishes the part through the owned package flow.
 */
export function authorStoryPageNumberField(
  storyXml: string, blockIndex: number, kind: 'page' | 'numPages', form: 'simple' | 'complex' = 'simple'
): string {
  return authorPageNumberField(storyXml, blockIndex, kind, form)
}
