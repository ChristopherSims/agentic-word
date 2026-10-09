import { parseDocument } from 'htmlparser2'

export type XmlNode = ReturnType<typeof parseDocument>['children'][number]
export const WORD_NAMESPACES = new Set([
  'http://schemas.openxmlformats.org/wordprocessingml/2006/main',
  'http://purl.oclc.org/ooxml/wordprocessingml/main'
])
export const children = (node: XmlNode): XmlNode[] => 'children' in node ? node.children : []
export const text = (node: XmlNode): string => node.type === 'text' ? node.data : children(node).map(text).join('')
export function namespace(node: XmlNode, prefix: string): string | undefined {
  let current: XmlNode | null = node
  while (current) {
    const key = prefix ? `xmlns:${prefix}` : 'xmlns'
    if ('attribs' in current && Object.prototype.hasOwnProperty.call(current.attribs, key)) return current.attribs[key]
    current = current.parent as XmlNode | null
  }
  return undefined
}
export function name(node: XmlNode): string {
  if (!('name' in node)) return ''
  const pieces = node.name.split(':')
  const prefix = pieces.length === 2 ? pieces[0] : ''
  return WORD_NAMESPACES.has(namespace(node, prefix) || '') ? `w:${pieces[pieces.length - 1]}` : `other:${node.name}`
}
export function attribute(node: XmlNode, localName: string): string | undefined {
  if (!('attribs' in node)) return undefined
  for (const [key, value] of Object.entries(node.attribs)) {
    const pieces = key.split(':')
    if (pieces.length === 2 && pieces[1] === localName && WORD_NAMESPACES.has(namespace(node, pieces[0]) || '')) return value
  }
  return undefined
}
export const find = (node: XmlNode, tag: string): XmlNode[] =>
  children(node).flatMap(child => [...(name(child) === tag ? [child] : []), ...find(child, tag)])
export function raw(xml: string, node: XmlNode): string {
  if (node.startIndex === null || node.endIndex === null) throw new Error('Word XML range unavailable')
  return xml.slice(node.startIndex, node.endIndex + 1)
}
export const escapeXml = (value: string): string =>
  value.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;')
export function parseXml(xml: string) {
  if (Buffer.byteLength(xml) > 16 * 1024 * 1024 || /<!DOCTYPE|<!ENTITY/i.test(xml)) throw new Error('Word XML entities or size are not supported')
  const parsed = parseDocument(xml, { xmlMode: true, withStartIndices: true, withEndIndices: true })
  const pending = parsed.children.map(node => ({ node, depth: 0 }))
  let count = 0
  while (pending.length) {
    const current = pending.pop()!
    if (++count > 200000 || current.depth > 64) throw new Error('Word XML complexity limit exceeded')
    // htmlparser2 can include the preceding processing-instruction terminator
    // in an immediately adjacent element's start range.
    const node = current.node
    if (node.type === 'tag' && node.startIndex !== null && xml[node.startIndex] === '>' &&
      xml.slice(node.startIndex + 1, node.startIndex + 2 + node.name.length) === '<' + node.name) node.startIndex++
    children(current.node).forEach(node => pending.push({ node, depth: current.depth + 1 }))
  }
  return parsed
}
export function assertXmlText(value: string): void {
  if (/[\u0000-\u0008\u000B\u000C\u000E-\u001F\uFFFE\uFFFF]|[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/.test(value)) {
    throw new Error('Word run text contains unsupported controls')
  }
}
