/**
 * Citation field adapter for the OOXML backend.
 *
 * CITATION and BIBLIOGRAPHY fields are imported through the field model with
 * their verbatim instruction and cached display text. That display text is a
 * render cache only: it is never verification evidence, and this module never
 * merges it into the retrieval-evidence records produced by
 * `citation-verification.ts`. Native authoring (`authorWordCitation`) writes
 * the source into the package bibliography source list (customXml item with
 * relationship/content-type wiring) and appends a simple CITATION field whose
 * cached display text is caller-supplied, bounded and never fetched, resolved
 * or verified — no network or provider calls exist in this module.
 */
import { randomUUID } from 'crypto'
import type { OoxmlZipPart } from '../ooxml-zip'
import {
  isCitationSourceKey, isWordCitationFieldRef, isWordCitationSource, isWordFieldCache, isWordFields,
  type WordCitationFieldRef, type WordCitationSource, type WordFields
} from '../../shared/ooxml-annotations'
import { fieldInstructionHead } from './fields'
import { children, escapeXml, name, namespace, parseXml, raw, WORD_NAMESPACES, type XmlNode } from './xml'

/** Parse the source key out of a verbatim CITATION instruction without evaluating it. */
export function citationInstructionSourceKey(instruction: string): string {
  if (fieldInstructionHead(instruction) !== 'CITATION') throw new Error('Not a Word citation field instruction')
  // Shape: ` CITATION <key> [\l <locale>] [\m ...] [...] `. Keys may be quoted.
  const rest = instruction.trim().replace(/^CITATION\s*/i, '')
  const match = rest.match(/^"([^"]{1,256})"/) ?? rest.match(/^([^\s\\]{1,256})/)
  const key = match ? match[1] : ''
  if (!key || !isCitationSourceKey(key)) throw new Error('Invalid Word citation source key')
  return key
}

/** Extract citation/bibliography field references from an imported field catalog. */
export function citationFieldReferences(fields: WordFields): WordCitationFieldRef[] {
  if (!isWordFields(fields)) throw new Error('Invalid Word field catalog')
  const references: WordCitationFieldRef[] = []
  for (const field of fields.fields) {
    if (field.kind !== 'citation') continue
    const head = fieldInstructionHead(field.instruction)
    const reference: WordCitationFieldRef = head === 'BIBLIOGRAPHY'
      ? { fieldId: field.id, sourceKey: '', bibliography: true, displayText: field.cached }
      : { fieldId: field.id, sourceKey: citationInstructionSourceKey(field.instruction), bibliography: false, displayText: field.cached }
    if (!isWordCitationFieldRef(reference)) throw new Error('Invalid Word citation field reference')
    references.push(reference)
  }
  return references
}

/**
 * Display-only annotation of citation fields. `verification: 'none'` is a
 * deliberate marker that cached field text asserts nothing about the source;
 * retrieval/quotation evidence comes only from citation-verification and uses
 * a different record shape (status/finalUrl/decodedSourceHash/quotes).
 */
export interface CitationDisplayRecord {
  fieldId: string
  sourceKey: string
  bibliography: boolean
  displayText: string | null
  verification: 'none'
  note: string
}

const DISPLAY_NOTE =
  'Cached field result carried by the package; not retrieval evidence and not a truth claim.'

export function citationDisplayRecords(fields: WordFields): CitationDisplayRecord[] {
  return citationFieldReferences(fields).map(reference => ({
    fieldId: reference.fieldId,
    sourceKey: reference.sourceKey,
    bibliography: reference.bibliography,
    displayText: reference.displayText,
    verification: 'none',
    note: DISPLAY_NOTE
  }))
}

/**
 * Citation field authoring is refused through the legacy no-argument entry
 * point. Native authoring with an explicit source record is implemented by
 * `authorWordCitation` below; page-number fields remain the only other
 * authorable fields (see fields.ts).
 */
export function authorCitationField(): never {
  throw new Error('Word citation field authoring requires a bibliography adapter; preserved read-only')
}

// ─── Native citation field + bibliography source authoring ───

const BIBLIOGRAPHY_NS = 'http://schemas.openxmlformats.org/officeDocument/2006/bibliography'
const CUSTOMXML_DS_NS = 'http://schemas.openxmlformats.org/officeDocument/2006/customXml'
const REL_NS = 'http://schemas.openxmlformats.org/package/2006/relationships'
const CUSTOMXML_REL_TYPE = 'http://schemas.openxmlformats.org/officeDocument/2006/relationships/customXml'
const CITATION_DISPLAY_LIMIT = 256

/**
 * Locate the package's bibliography source-list part: a `customXml` item whose
 * root carries the bibliography schema. Conventional-name guesses are never
 * used; at most one bibliography source list is supported.
 */
export function citationSourcesPartName(parts: readonly OoxmlZipPart[]): string | null {
  const matches = parts.filter(part => /^customXml\/[^/]+\.xml$/.test(part.name) &&
    !/Props/i.test(part.name) && part.data.toString('utf8').includes(BIBLIOGRAPHY_NS) &&
    /<[a-zA-Z0-9]*:?Sources[\s>]/.test(part.data.toString('utf8')))
  if (matches.length > 1) throw new Error('Ambiguous Word bibliography source-list parts')
  return matches.length ? matches[0].name : null
}

/** One `<b:Source>` element; every value is validated/escaped, never fetched. */
function sourceElementXml(source: WordCitationSource): string {
  const author = source.author === null ? '' :
    `<b:Author><b:NameList><b:Person><b:Last>${escapeXml(source.author)}</b:Last></b:Person></b:NameList></b:Author>`
  const year = source.year === null ? '' : `<b:Year>${source.year}</b:Year>`
  return `<b:Source><b:Tag>${escapeXml(source.tag)}</b:Tag>` +
    `<b:SourceType>${source.sourceType}</b:SourceType>` +
    `<b:Title>${escapeXml(source.title)}</b:Title>${author}${year}</b:Source>`
}

/** Append a source to an existing bibliography part; duplicate tags refuse. */
export function addCitationSource(sourcesXml: string, source: WordCitationSource): string {
  if (!isWordCitationSource(source)) throw new Error('Invalid Word citation source')
  const parsed = parseXml(sourcesXml)
  const roots = parsed.children.filter(node => node.type === 'tag')
  if (roots.length !== 1) throw new Error('Invalid Word bibliography source-list part')
  const root = roots[0]
  const rootName = 'name' in root ? root.name : ''
  if (!rootName.endsWith('Sources')) throw new Error('Invalid Word bibliography source-list root')
  const prefix = rootName.includes(':') ? rootName.split(':')[0] : ''
  if (namespace(root, prefix) !== BIBLIOGRAPHY_NS) throw new Error('Invalid Word bibliography source-list namespace')
  for (const node of descendantsOf(root)) {
    if ((name(node) === 'b:Tag' || (name(node) || '').endsWith('Tag')) && textOf(node) === source.tag) {
      throw new Error('Word citation source tag already exists')
    }
  }
  const rootRaw = raw(sourcesXml, root)
  if (rootRaw.endsWith('/>')) {
    return sourcesXml.slice(0, root.startIndex!) + rootRaw.slice(0, -2) + '>' + sourceElementXml(source) +
      `</${rootName}>` + sourcesXml.slice(root.endIndex! + 1)
  }
  const close = rootRaw.lastIndexOf('</')
  if (close === -1) throw new Error('Invalid Word bibliography source-list part')
  return sourcesXml.slice(0, root.startIndex!) + rootRaw.slice(0, close) + sourceElementXml(source) +
    rootRaw.slice(close) + sourcesXml.slice(root.endIndex! + 1)
}

const descendantsOf = (node: XmlNode): XmlNode[] =>
  children(node).flatMap(child => [child, ...descendantsOf(child)])
const textOf = (node: XmlNode): string =>
  node.type === 'text' ? node.data : children(node).map(textOf).join('')

const emptySourcesXml = (): string =>
  `<b:Sources xmlns:b="${BIBLIOGRAPHY_NS}" SelectedStyle=""></b:Sources>`

/**
 * Publish a new bibliography customXml item (item + itemProps + package
 * relationship + content types). Collision-checked; existing parts are never
 * modified or removed. Returns the created item part name.
 */
function publishCitationSourcesPart(parts: OoxmlZipPart[], sourcesXml: string): string {
  if (citationSourcesPartName(parts) !== null) throw new Error('Word bibliography source-list part already exists')
  const types = parts.find(part => part.name === '[Content_Types].xml')
  if (!types) throw new Error('Word citation publication requires package content types')
  let relations = parts.find(part => part.name === '_rels/.rels')
  if (!relations) {
    relations = { name: '_rels/.rels', data: Buffer.from(`<Relationships xmlns="${REL_NS}"/>`) }
    parts.push(relations)
  }
  let counter = 0
  let itemName = ''
  let propsName = ''
  while (!itemName || parts.some(part => part.name === itemName || part.name === propsName)) {
    if (++counter > 10000) throw new Error('Word citation identifier budget exceeded')
    itemName = `customXml/itemLexiconBib${counter}.xml`
    propsName = `customXml/itemLexiconBib${counter}Props.xml`
  }
  parts.push({ name: itemName, data: Buffer.from(sourcesXml) })
  parts.push({ name: propsName, data: Buffer.from(
    `<ds:datastoreItem ds:itemID="{${randomUUID().toUpperCase()}}" xmlns:ds="${CUSTOMXML_DS_NS}">` +
    `<ds:schemaRefs><ds:schemaRef ds:uri="${BIBLIOGRAPHY_NS}"/></ds:schemaRefs></ds:datastoreItem>`) })
  const relParsed = parseXml(relations.data.toString('utf8'))
  const relRoot = relParsed.children.find(node => node.type === 'tag')
  if (!relRoot) throw new Error('Invalid Word package relationships part')
  const relIds = new Set(children(relRoot).filter(node => 'attribs' in node)
    .map(node => (node as { attribs: Record<string, string> }).attribs.Id))
  let relId = 'lexicon-bibliography'
  let idCounter = 0
  while (relIds.has(relId)) {
    if (++idCounter > 10000) throw new Error('Word citation identifier budget exceeded')
    relId = `lexicon-bibliography-${idCounter}`
  }
  const relRaw = raw(relations.data.toString('utf8'), relRoot)
  const relClose = relRaw.endsWith('/>') ? -1 : relRaw.lastIndexOf('</')
  const relName = (relRoot as { name: string }).name
  const addedRel = `<Relationship Id="${relId}" Type="${CUSTOMXML_REL_TYPE}" Target="${escapeXml(itemName)}"/>`
  relations.data = Buffer.from(relRaw.endsWith('/>')
    ? relations.data.toString('utf8').slice(0, relRoot.startIndex!) + relRaw.slice(0, -2) + '>' + addedRel +
      `</${relName}>` + relations.data.toString('utf8').slice(relRoot.endIndex! + 1)
    : relations.data.toString('utf8').slice(0, relRoot.startIndex!) + relRaw.slice(0, relClose) + addedRel +
      relRaw.slice(relClose) + relations.data.toString('utf8').slice(relRoot.endIndex! + 1))
  const typesXml = types.data.toString('utf8')
  const typeParsed = parseXml(typesXml)
  const typeRoot = typeParsed.children.find(node => node.type === 'tag')
  if (!typeRoot) throw new Error('Invalid Word package content types')
  const hasXmlDefault = children(typeRoot).some(node =>
    'attribs' in node && (node as { attribs: Record<string, string> }).attribs.Extension === 'xml')
  if (!hasXmlDefault) {
    const typeRaw = raw(typesXml, typeRoot)
    const typeName = (typeRoot as { name: string }).name
    const addedType = `<Default Extension="xml" ContentType="application/xml"/>`
    types.data = Buffer.from(typeRaw.endsWith('/>')
      ? typesXml.slice(0, typeRoot.startIndex!) + typeRaw.slice(0, -2) + '>' + addedType + `</${typeName}>` +
        typesXml.slice(typeRoot.endIndex! + 1)
      : typesXml.slice(0, typeRoot.startIndex!) + typeRaw.slice(0, typeRaw.lastIndexOf('</')) + addedType +
        typeRaw.slice(typeRaw.lastIndexOf('</')) + typesXml.slice(typeRoot.endIndex! + 1))
  }
  return itemName
}

export interface WordCitationAuthoringResult {
  /** Full part list; unchanged entries are the original buffer objects. */
  parts: OoxmlZipPart[]
  /** Bibliography source-list part carrying the authored source. */
  sourcesPart: string
  createdPart: boolean
  sourceKey: string
  /** Package parts whose bytes changed or were added. */
  changedParts: string[]
}

/**
 * Author a native CITATION field (simple form) at the end of a plain body
 * paragraph and record its source in the package bibliography source list
 * (creating that customXml item, its relationship and content-type wiring
 * when absent). The cached display text is supplied verbatim by the caller,
 * is bounded and is never verification evidence. Duplicate source tags and
 * unmodeled paragraphs refuse; no network/provider call is ever made.
 */
export function authorWordCitation(
  parts: readonly OoxmlZipPart[],
  target: { blockIndex: number },
  source: WordCitationSource,
  displayText: string
): WordCitationAuthoringResult {
  if (!Array.isArray(parts) || !parts.length ||
      parts.some(part => !part || typeof part.name !== 'string' || !Buffer.isBuffer(part.data))) {
    throw new Error('Invalid Word citation package parts')
  }
  if (!isWordCitationSource(source)) throw new Error('Invalid Word citation source')
  if (!isWordFieldCache(displayText) || !displayText.length || displayText.length > CITATION_DISPLAY_LIMIT) {
    throw new Error('Invalid Word citation display text')
  }
  const documentPart = parts.find(part => part.name === 'word/document.xml')
  if (!documentPart) throw new Error('Word package part missing: word/document.xml')
  const documentXml = documentPart.data.toString('utf8')

  // Duplicate source tags refuse before any document validation or edit.
  const existingSourcesName = citationSourcesPartName(parts)
  if (existingSourcesName) {
    const current = parts.find(part => part.name === existingSourcesName)!.data.toString('utf8')
    const parsed = parseXml(current)
    for (const root of parsed.children.filter(node => node.type === 'tag')) {
      for (const node of descendantsOf(root)) {
        if ((name(node) || '').endsWith('Tag') && textOf(node) === source.tag) {
          throw new Error('Word citation source tag already exists')
        }
      }
    }
  }

  const parsed = parseXml(documentXml)
  const documents = parsed.children.filter(node => name(node) === 'w:document')
  if (documents.length !== 1) throw new Error('Word citation authoring requires exactly one document root')
  const bodies = children(documents[0]).filter(node => name(node) === 'w:body')
  if (bodies.length !== 1) throw new Error('Word citation authoring requires exactly one body')
  const blocks = children(bodies[0]).filter(node => (name(node) || node.type === 'comment') && name(node) !== 'w:sectPr')
  const rootName = 'name' in documents[0] ? documents[0].name : ''
  const prefix = rootName.includes(':') ? rootName.split(':')[0] : ''
  const wordNamespace = namespace(documents[0], prefix)
  if (!wordNamespace || !WORD_NAMESPACES.has(wordNamespace)) throw new Error('Unsupported Word document namespace')
  if (!Number.isInteger(target.blockIndex) || target.blockIndex < 0 || target.blockIndex >= blocks.length) {
    throw new Error('Word citation target block unavailable')
  }
  const block = blocks[target.blockIndex]
  if (name(block) !== 'w:p') throw new Error('Word citation authoring requires a paragraph block')
  // Comment range markers are zero-width and appended fields never disturb
  // them; they (and their reference runs) are preserved verbatim.
  for (const node of children(block)) {
    if (['w:pPr', 'w:r', 'w:commentRangeStart', 'w:commentRangeEnd'].includes(name(node))) continue
    if (node.type === 'text' && !node.data.trim()) continue
    throw new Error('Word citation authoring requires a plain paragraph')
  }
  for (const run of children(block).filter(node => name(node) === 'w:r')) {
    for (const child of children(run)) {
      if (['w:rPr', 'w:t', 'w:br', 'w:commentReference'].includes(name(child))) continue
      if (child.type === 'text' && !child.data.trim()) continue
      throw new Error('Word citation authoring requires plain runs')
    }
  }
  const p = prefix ? prefix + ':' : ''
  const instruction = ` CITATION ${source.tag} \\l 1033 `
  const fieldXml =
    `<${p}fldSimple ${p}instr="${escapeXml(instruction)}">` +
    `<${p}r><${p}t xml:space="preserve">${escapeXml(displayText)}</${p}t></${p}r></${p}fldSimple>`
  const blockRaw = raw(documentXml, block)
  const blockName = (block as { name?: string }).name
  if (!blockName) throw new Error('Word citation target block unavailable')
  let nextDocument: string
  if (blockRaw.endsWith('/>')) {
    nextDocument = documentXml.slice(0, block.startIndex!) + blockRaw.slice(0, -2) + '>' + fieldXml +
      `</${blockName}>` + documentXml.slice(block.endIndex! + 1)
  } else {
    const close = blockRaw.lastIndexOf('</')
    if (close === -1) throw new Error('Word citation target block unavailable')
    nextDocument = documentXml.slice(0, block.startIndex!) + blockRaw.slice(0, close) + fieldXml +
      blockRaw.slice(close) + documentXml.slice(block.endIndex! + 1)
  }

  const nextParts: OoxmlZipPart[] = parts.map(part => ({ name: part.name, data: part.data }))
  nextParts[nextParts.findIndex(part => part.name === 'word/document.xml')] =
    { name: 'word/document.xml', data: Buffer.from(nextDocument) }

  let sourcesPart: string
  let createdPart: boolean
  if (existingSourcesName) {
    const current = nextParts.find(part => part.name === existingSourcesName)!
    const nextSources = addCitationSource(current.data.toString('utf8'), source)
    nextParts[nextParts.indexOf(current)] = { name: existingSourcesName, data: Buffer.from(nextSources) }
    sourcesPart = existingSourcesName
    createdPart = false
  } else {
    const mutable = nextParts.map(part => ({ name: part.name, data: Buffer.from(part.data) }))
    sourcesPart = publishCitationSourcesPart(mutable, addCitationSource(emptySourcesXml(), source))
    createdPart = true
    nextParts.length = 0
    nextParts.push(...mutable)
  }
  const changedParts = nextParts
    .filter(part => {
      const original = parts.find(entry => entry.name === part.name)
      return !original || !original.data.equals(part.data)
    })
    .map(part => part.name)
  return { parts: nextParts, sourcesPart, createdPart, sourceKey: source.tag, changedParts }
}
