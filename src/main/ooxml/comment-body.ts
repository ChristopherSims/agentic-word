/**
 * Native rich comment-body capture, rendering and projection.
 *
 * The importer captures a `w:comment` body as a typed, bounded model only when
 * every byte of it is modeled exactly; anything else (unmodeled paragraph or
 * run properties, other elements, unknown mark values, undeclared attribute
 * prefixes) yields `null` and the comment body stays preserved verbatim —
 * never flattened, never guessed at. The modeled run properties are the four
 * marks plus `w:color` (hex) and `w:sz` (half-points); the modeled paragraph
 * property is a lone `w:jc` alignment.
 *
 * The renderer is the exact inverse of the capture for captured shapes, so a
 * captured body written back through the rich body edit reimports to the
 * identical model (bounded paragraphs, verbatim wrapper attributes, bounded
 * inline pieces).
 *
 * Namespace discipline: element names and `w:val` values resolve through the
 * Word namespace chain (`name`/`attribute`), and every captured paragraph
 * attribute prefix must be declared on the comments part root. Unknown
 * attributes, unknown mark values and non-`single` underline values refuse the
 * whole body rather than silently dropping information.
 */
import { attribute, children, escapeXml, name, namespace, raw, WORD_NAMESPACES, type XmlNode } from './xml'
import {
  COMMENT_BODY_INLINE_LIMIT, COMMENT_BODY_PARAGRAPH_LIMIT, COMMENT_BODY_TEXT_LIMIT, WORD_COMMENT_BODY_VERSION,
  flattenWordCommentBody, isWordCommentBody, isWordCommentBodyAlignment, isWordCommentBodyAttributes,
  isWordCommentBodyColor, isWordCommentBodyFontSize,
  type WordCommentBody, type WordCommentBodyAlignment, type WordCommentBodyInline, type WordCommentBodyMarks,
  type WordCommentBodyParagraph, type WordCommentBodyText
} from '../../shared/ooxml-comment-body'

const OK_VALUES = new Set(['1', 'true', 'on'])
const OFF_VALUES = new Set(['0', 'false', 'off'])
const MARK_TAGS: Record<string, 'bold' | 'italic' | 'underline' | 'strike'> = {
  'w:b': 'bold', 'w:i': 'italic', 'w:u': 'underline', 'w:strike': 'strike'
}
const NO_MARKS: WordCommentBodyMarks = { bold: false, italic: false, underline: false, strike: false }

const isWhitespaceText = (node: XmlNode): boolean => node.type === 'text' && !node.data.trim()

const canonical = (value: unknown): string => {
  if (value === null || typeof value !== 'object') return JSON.stringify(value)
  if (Array.isArray(value)) return `[${value.map(canonical).join(',')}]`
  // Absent optional properties and explicit nulls are semantically identical
  // ("not set"), so equality never depends on which shape a caller produced.
  const entries = Object.entries(value as Record<string, unknown>)
    .filter(([, entry]) => entry !== undefined && entry !== null)
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
    .map(([key, entry]) => `${JSON.stringify(key)}:${canonical(entry)}`)
  return `{${entries.join(',')}}`
}

/** Structural equality of two captured bodies, independent of key order. */
export function sameWordCommentBody(a: WordCommentBody | null, b: WordCommentBody | null): boolean {
  if (a === null || b === null) return a === b
  return canonical(a) === canonical(b)
}

/**
 * Read one `w:rPr` mark element. Returns `undefined` when the element carries
 * anything outside the modeled single `w:val` shape or an unmodeled value, so
 * the enclosing body refuses capture.
 */
function readMark(element: XmlNode, tag: string): boolean | undefined {
  if (children(element).some(child => !isWhitespaceText(child))) return undefined
  if ('attribs' in element) {
    for (const key of Object.keys(element.attribs)) {
      const pieces = key.split(':')
      if (pieces.length !== 2 || pieces[1] !== 'val' ||
          !WORD_NAMESPACES.has(namespace(element, pieces[0]) || '')) return undefined
    }
  }
  const value = attribute(element, 'val')
  if (value === undefined) return true
  if (tag === 'w:u') {
    if (value === 'single') return true
    if (value === 'none') return false
    return undefined
  }
  const lowered = value.toLowerCase()
  if (OK_VALUES.has(lowered)) return true
  if (OFF_VALUES.has(lowered)) return false
  return undefined
}

/** Resolved inline properties of one run: marks plus the bounded color/size pair. */
interface WordCommentBodyRunStyle extends WordCommentBodyMarks {
  color?: string
  fontSize?: number
}

/** Word-namespace `w:val` is the only attribute any modeled property carries. */
function soleWordVal(element: XmlNode): string | undefined {
  if ('attribs' in element) {
    for (const key of Object.keys(element.attribs)) {
      const pieces = key.split(':')
      if (pieces.length !== 2 || pieces[1] !== 'val' ||
          !WORD_NAMESPACES.has(namespace(element, pieces[0]) || '')) return undefined
    }
  }
  return attribute(element, 'val')
}

/**
 * Read one `w:color` element: exactly a six-hex-digit `w:val`. `auto`, theme
 * colors and missing values are unmodeled and refuse the enclosing body.
 */
function readColor(element: XmlNode): string | undefined {
  if (children(element).some(child => !isWhitespaceText(child))) return undefined
  const value = soleWordVal(element)
  return value !== undefined && isWordCommentBodyColor(value) ? value : undefined
}

/** Read one `w:sz` element: a half-point size within the modeled bounds. */
function readFontSize(element: XmlNode): number | undefined {
  if (children(element).some(child => !isWhitespaceText(child))) return undefined
  const value = soleWordVal(element)
  if (value === undefined || !/^\d{1,4}$/.test(value)) return undefined
  const size = Number(value)
  return isWordCommentBodyFontSize(size) ? size : undefined
}

/** Resolve the inline properties of one `w:rPr` element; `undefined` refuses the body. */
function readMarks(rPr: XmlNode): WordCommentBodyRunStyle | undefined {
  if ('attribs' in rPr && Object.keys(rPr.attribs).length) return undefined
  const style: WordCommentBodyRunStyle = { ...NO_MARKS }
  const seen = new Set<string>()
  for (const child of children(rPr)) {
    if (isWhitespaceText(child)) continue
    const tag = name(child)
    if (seen.has(tag)) return undefined
    seen.add(tag)
    const mark = MARK_TAGS[tag]
    if (mark) {
      const value = readMark(child, tag)
      if (value === undefined) return undefined
      if (value) style[mark] = true
      continue
    }
    if (tag === 'w:color') {
      const color = readColor(child)
      if (color === undefined) return undefined
      style.color = color
      continue
    }
    if (tag === 'w:sz') {
      const fontSize = readFontSize(child)
      if (fontSize === undefined) return undefined
      style.fontSize = fontSize
      continue
    }
    return undefined
  }
  return style
}

/**
 * Read a paragraph's `w:pPr`: exactly one `w:jc` carrying a modeled alignment
 * value, no attributes and no other children. `undefined` refuses the body.
 */
function readAlignment(pPr: XmlNode): WordCommentBodyAlignment | undefined {
  if ('attribs' in pPr && Object.keys(pPr.attribs).length) return undefined
  const content = children(pPr).filter(child => !isWhitespaceText(child))
  if (content.length !== 1 || name(content[0]) !== 'w:jc') return undefined
  const value = soleWordVal(content[0])
  if (children(content[0]).some(child => !isWhitespaceText(child))) return undefined
  return value !== undefined && isWordCommentBodyAlignment(value) ? value : undefined
}

/** One `w:t` piece: text children only, optional `xml:space="preserve"`. */
function readText(element: XmlNode): string | undefined {
  if ('attribs' in element) {
    for (const [key, value] of Object.entries(element.attribs)) {
      if (key === 'xml:space' && value === 'preserve') continue
      return undefined
    }
  }
  for (const child of children(element)) if (child.type !== 'text') return undefined
  return children(element).map(child => (child.type === 'text' ? child.data : '')).join('')
}

const PARAGRAPH_OPENING = /^<(?:[^"'<>]|"[^"]*"|'[^']*')*>/

/**
 * Capture one paragraph's wrapper attribute text verbatim. Returns
 * `{ ok: false }` when the wrapper cannot be reproduced exactly (unavailable
 * range, malformed attributes, or an attribute prefix that is not declared on
 * the comments part root), which refuses capture of the whole body.
 */
function paragraphAttributes(
  xml: string, paragraph: XmlNode, declared: ReadonlySet<string>
): { ok: true; attributes: string | null } | { ok: false } {
  const opening = raw(xml, paragraph).match(PARAGRAPH_OPENING)?.[0]
  const tagName = 'name' in paragraph ? paragraph.name : ''
  if (!opening || !tagName) return { ok: false }
  let inner = opening.slice(1 + tagName.length)
  if (inner.endsWith('/>')) inner = inner.slice(0, -2)
  else if (inner.endsWith('>')) inner = inner.slice(0, -1)
  else return { ok: false }
  inner = inner.trim()
  if (!inner) return { ok: true, attributes: null }
  if (!isWordCommentBodyAttributes(inner)) return { ok: false }
  const prefixed = /([A-Za-z_][\w.-]*):[A-Za-z_][\w.-]*\s*=/g
  let match: RegExpExecArray | null
  while ((match = prefixed.exec(inner)) !== null) {
    if (!declared.has(match[1])) return { ok: false }
  }
  return { ok: true, attributes: inner }
}

/**
 * Every prefix declared on the element or any of its ancestors
 * (`xmlns:p="..."`), so a paragraph wrapper may rely on a declaration made on
 * the comment element or the comments part root.
 */
function declaredPrefixes(node: XmlNode): Set<string> {
  const prefixes = new Set<string>()
  let current: XmlNode | null = node
  while (current) {
    if ('attribs' in current) {
      for (const key of Object.keys(current.attribs)) {
        if (key.startsWith('xmlns:') && key.length > 'xmlns:'.length) prefixes.add(key.slice('xmlns:'.length))
      }
    }
    current = (current as { parent?: XmlNode | null }).parent ?? null
  }
  return prefixes
}

/**
 * Capture a comment body exactly, or `null` when any byte of it is not
 * modeled. `commentsXml` and `root` are the owning part payload and its root
 * element (used for byte-exact attribute capture and declaration checks).
 */
export function importWordCommentBody(comment: XmlNode, commentsXml: string, _root: XmlNode): WordCommentBody | null {
  const paragraphs: WordCommentBodyParagraph[] = []
  let inlineCount = 0
  for (const node of children(comment)) {
    if (isWhitespaceText(node)) continue
    if (name(node) !== 'w:p') return null
    if (paragraphs.length >= COMMENT_BODY_PARAGRAPH_LIMIT) return null
    const wrapper = paragraphAttributes(commentsXml, node, declaredPrefixes(node))
    if (!wrapper.ok) return null
    const inlines: WordCommentBodyInline[] = []
    let alignment: WordCommentBodyAlignment | null = null
    let propertiesSeen = false
    for (const child of children(node)) {
      if (isWhitespaceText(child)) continue
      if (name(child) === 'w:pPr') {
        // Paragraph properties: exactly one modeled `w:jc` alignment, first
        // child only; anything richer stays preserved read-only.
        if (propertiesSeen || inlines.length) return null
        propertiesSeen = true
        const resolvedAlignment = readAlignment(child)
        if (resolvedAlignment === undefined) return null
        alignment = resolvedAlignment
        continue
      }
      if (name(child) !== 'w:r') return null
      if ('attribs' in child && Object.keys(child.attribs).length) return null
      let style: WordCommentBodyRunStyle = { ...NO_MARKS }
      let propertiesRead = false
      let contentPieces = 0
      for (const piece of children(child)) {
        if (isWhitespaceText(piece)) continue
        const tag = name(piece)
        if (tag === 'w:rPr') {
          if (propertiesRead || contentPieces) return null
          const resolved = readMarks(piece)
          if (resolved === undefined) return null
          style = resolved
          propertiesRead = true
          continue
        }
        contentPieces++
        if (tag === 'w:t') {
          const value = readText(piece)
          if (value === undefined) return null
          const inline: WordCommentBodyText = { kind: 'text', text: value,
            bold: style.bold, italic: style.italic, underline: style.underline, strike: style.strike }
          if (style.color !== undefined) inline.color = style.color
          if (style.fontSize !== undefined) inline.fontSize = style.fontSize
          inlines.push(inline)
        } else if (tag === 'w:tab' || tag === 'w:br') {
          if (style.bold || style.italic || style.underline || style.strike ||
              style.color !== undefined || style.fontSize !== undefined) return null
          if ('attribs' in piece && Object.keys(piece.attribs).length) return null
          if (children(piece).length) return null
          inlines.push({ kind: tag === 'w:tab' ? 'tab' : 'break' })
        } else return null
        inlineCount++
        if (inlineCount > COMMENT_BODY_INLINE_LIMIT) return null
      }
      if (!contentPieces) return null
    }
    const paragraph: WordCommentBodyParagraph = { kind: 'paragraph', attributes: wrapper.attributes, inlines }
    if (alignment !== null) paragraph.alignment = alignment
    paragraphs.push(paragraph)
  }
  if (!paragraphs.length) return null
  const body: WordCommentBody = { version: WORD_COMMENT_BODY_VERSION, paragraphs }
  return flattenWordCommentBody(body).length <= COMMENT_BODY_TEXT_LIMIT && isWordCommentBody(body) ? body : null
}

/** Null draft attributes inherit the exact source wrappers; identities are never authored by an edit. */
export function preserveWordCommentBodyAttributes(current: WordCommentBody, requested: WordCommentBody): WordCommentBody {
  if (!isWordCommentBody(current) || !isWordCommentBody(requested)) throw new Error('Invalid Word comment body')
  if (current.paragraphs.some(paragraph => paragraph.attributes !== null) &&
      current.paragraphs.length !== requested.paragraphs.length) {
    throw new Error('Word comment paragraph metadata requires unchanged paragraph count')
  }
  return { ...requested, paragraphs: requested.paragraphs.map((paragraph, index) => {
    const attributes = current.paragraphs[index]?.attributes ?? null
    if (paragraph.attributes !== null && paragraph.attributes !== attributes) {
      throw new Error('Word comment paragraph metadata is source-owned')
    }
    return { ...paragraph, attributes }
  }) }
}

const marksXml = (p: string, inline: WordCommentBodyText): string => {
  const pieces: string[] = []
  if (inline.bold) pieces.push(`<${p}b/>`)
  if (inline.italic) pieces.push(`<${p}i/>`)
  if (inline.strike) pieces.push(`<${p}strike/>`)
  if (inline.underline) pieces.push(`<${p}u ${p}val="single"/>`)
  if (inline.color != null) pieces.push(`<${p}color ${p}val="${inline.color}"/>`)
  if (inline.fontSize != null) pieces.push(`<${p}sz ${p}val="${inline.fontSize}"/>`)
  return pieces.length ? `<${p}rPr>${pieces.join('')}</${p}rPr>` : ''
}

const inlineXml = (p: string, inline: WordCommentBodyInline): string =>
  inline.kind === 'text' ? `<${p}t xml:space="preserve">${escapeXml(inline.text)}</${p}t>`
    : inline.kind === 'tab' ? `<${p}tab/>` : `<${p}br/>`

/** Render captured inlines as runs, grouping consecutive pieces by their marks. */
function renderRuns(p: string, inlines: readonly WordCommentBodyInline[]): string {
  let output = ''
  let properties: string | null = null
  let payload: string[] = []
  const flush = (): void => {
    if (properties === null) return
    output += `<${p}r>${properties}${payload.join('')}</${p}r>`
    properties = null
    payload = []
  }
  for (const inline of inlines) {
    const marks = inline.kind === 'text' ? marksXml(p, inline) : ''
    if (properties === null) properties = marks
    else if (properties !== marks) { flush(); properties = marks }
    payload.push(inlineXml(p, inline))
  }
  flush()
  return output
}

/**
 * Render a captured body to XML paragraphs. `firstParagraphAttributes` is
 * emitted before the first paragraph's own captured attributes (used to thread
 * a freshly allocated `w14:paraId` into a reply's first paragraph); captured
 * attributes themselves are re-emitted verbatim.
 */
export function renderWordCommentBody(
  prefix: string, body: WordCommentBody, firstParagraphAttributes: string | null = null
): string {
  if (!isWordCommentBody(body)) throw new Error('Invalid Word comment body')
  const p = prefix ? prefix + ':' : ''
  return body.paragraphs.map((paragraph, index) => {
    const extra = index === 0 && firstParagraphAttributes ? firstParagraphAttributes : null
    const attributes = [extra, paragraph.attributes].filter((value): value is string => value !== null).join(' ')
    const properties = paragraph.alignment != null
      ? `<${p}pPr><${p}jc ${p}val="${paragraph.alignment}"/></${p}pPr>` : ''
    return `<${p}p${attributes ? ' ' + attributes : ''}>${properties}${renderRuns(p, paragraph.inlines)}</${p}p>`
  }).join('')
}
