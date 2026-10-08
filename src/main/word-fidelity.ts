import { createHash, randomUUID } from 'crypto'
import { parseDocument } from 'htmlparser2'
import { canonicalModelJSON } from './canonical-model'
import { readZipParts, writeZipParts } from './ooxml-zip'

type XmlNode = ReturnType<typeof parseDocument>['children'][number]
interface ModelNode {
  type: string; attrs?: Record<string, unknown>; text?: string
  marks?: unknown[]; content?: ModelNode[]
}
const runMarks: Record<string, string> = { bold: 'w:b', italic: 'w:i', underline: 'w:u', strike: 'w:strike' }
function directMarks(run: XmlNode): Array<{ type: string }> {
  const properties = children(run).find(node => name(node) === 'w:rPr')
  return Object.entries(runMarks).filter(([, tag]) => {
    const property = properties && children(properties).find(node => name(node) === tag)
    const value = property && 'attribs' in property ? property.attribs['w:val'] : undefined
    return !!property && !['0', 'false', 'off', 'none'].includes(value || '')
  }).map(([type]) => ({ type }))
}
function inlineModel(block: XmlNode): ModelNode[] {
  return children(block).filter(node => name(node) === 'w:r').flatMap(run => {
    const marks = directMarks(run)
    return children(run).filter(node => name(node) === 'w:t').map(node => ({
      type: 'text', text: text(node), ...(marks.length ? { marks } : {})
    })).filter(node => !!node.text)
  })
}
const digest = (bytes: Buffer | string) => createHash('sha256').update(bytes).digest('hex')
const children = (node: XmlNode): XmlNode[] => 'children' in node ? node.children : []
const name = (node: XmlNode) => 'name' in node ? node.name : ''
const find = (node: XmlNode, tag: string): XmlNode[] =>
  children(node).flatMap(child => [ ...(name(child) === tag ? [child] : []), ...find(child, tag) ])
const text = (node: XmlNode): string => node.type === 'text' ? node.data : children(node).map(text).join('')
const raw = (xml: string, node: XmlNode): string => {
  if (node.startIndex === null || node.endIndex === null) throw new Error('Word XML range unavailable')
  return xml.slice(node.startIndex, node.endIndex + 1)
}
const escapeXml = (value: string) => value.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;')
const partsFor = (bytes: Buffer) => {
  const parts = readZipParts(bytes)
  const part = parts.find(item => item.name === 'word/document.xml')
  if (!part || part.data.length > 16 * 1024 * 1024) throw new Error('Word document body unavailable or oversized')
  const xml = part.data.toString('utf8')
  if (/<!DOCTYPE|<!ENTITY/i.test(xml)) throw new Error('Word XML entities are not supported')
  const parsed = parseDocument(xml, { xmlMode: true, withStartIndices: true, withEndIndices: true })
  const pending = parsed.children.map(node => ({ node, depth: 0 }))
  let count = 0
  while (pending.length) {
    const current = pending.pop()!
    if (++count > 200000 || current.depth > 64) throw new Error('Word XML complexity limit exceeded')
    children(current.node).forEach(node => pending.push({ node, depth: current.depth + 1 }))
  }
  const documents = parsed.children.filter(node => name(node) === 'w:document')
  const bodies = documents.length === 1 ? children(documents[0]).filter(node => name(node) === 'w:body') : []
  if (bodies.length !== 1) throw new Error('Word document must have exactly one body')
  const blocks = children(bodies[0]).filter(node => name(node) && name(node) !== 'w:sectPr')
  if (blocks.length > 10000) throw new Error('Word block limit exceeded')
  return { parts, part, xml, blocks }
}

/** Only plain-text runs are editable; all XML properties remain in the package. */
function editable(block: XmlNode): boolean {
  if (name(block) !== 'w:p') return false
  const p = children(block).filter(node => name(node))
  if (!p.every(node => ['w:pPr', 'w:r'].includes(name(node)))) return false
  if (find(block, 'w:sectPr').length || find(block, 'w:numPr').length) return false
  return p.filter(node => name(node) === 'w:r').every(run =>
    children(run).filter(node => name(node)).every(node =>
      name(node) === 'w:rPr' || (name(node) === 'w:t' && children(node).every(child => child.type === 'text')))
  )
}

export function importWordFidelity(bytes: Buffer): Record<string, unknown> {
  const { xml, blocks } = partsFor(bytes)
  const content: ModelNode[] = blocks.map((block, index) => {
    const visible = find(block, 'w:t').map(text).join('')
    if (editable(block)) return {
      type: 'paragraph', attrs: { wordBlock: index, blockId: randomUUID() },
      ...(visible ? { content: inlineModel(block) } : {})
    }
    return { type: 'wordPreservedBlock', attrs: {
      wordBlock: index, blockId: randomUUID(), checksum: `sha256:${digest(raw(xml, block))}`,
      label: visible ? visible.slice(0, 500) : 'Preserved Word object'
    } }
  })
  if (!content.length) content.push({ type: 'paragraph', attrs: { blockId: randomUUID() } })
  return canonicalModelJSON({ type: 'doc', content })
}

const withoutIdentity = (value: ModelNode): ModelNode => {
  const cloned = structuredClone(value)
  const walk = (node: ModelNode) => {
    if (node.attrs) delete node.attrs.blockId
    node.content?.forEach(walk)
  }
  walk(cloned)
  return cloned
}
const plainModelText = (node: ModelNode): string =>
  (node.content ?? []).map(child => {
    if (child.type !== 'text' || child.marks?.some(mark => !runMarks[(mark as { type: string }).type])) {
      throw new Error('Unsupported Word inline content or marks')
    }
    return child.text || ''
  }).join('')
function markSegments(node: ModelNode): Array<{ start: number; end: number; types: string[] }> {
  let offset = 0
  return (node.content ?? []).map(child => {
    const start = offset
    offset += (child.text || '').length
    return { start, end: offset, types: (child.marks ?? []).map(mark => (mark as { type: string }).type).sort() }
  })
}

/** Source-bound text replacements preserve every unedited part and XML range. */
export function exportWordFidelity(bytes: Buffer, baseline: Record<string, unknown>, model: Record<string, unknown>): Buffer {
  const before = canonicalModelJSON(baseline) as unknown as ModelNode
  const next = canonicalModelJSON(model) as unknown as ModelNode
  const oldBlocks = (before.content || []).filter(node => node.type !== 'assetManifest')
  const newBlocks = (next.content || []).filter(node => node.type !== 'assetManifest')
  if (JSON.stringify(before.attrs) !== JSON.stringify(next.attrs) || oldBlocks.length !== newBlocks.length) throw new Error('Word structure changes require a fidelity-aware editor')
  const source = partsFor(bytes)
  if (oldBlocks.some(node => node.attrs?.wordBlock != null)) {
    if (oldBlocks.length !== source.blocks.length) throw new Error('Word baseline does not match source block count')
    oldBlocks.forEach((node, index) => {
      const block = source.blocks[index]
      if (node.attrs?.wordBlock !== index) throw new Error('Word baseline source reference mismatch')
      if (node.type === 'wordPreservedBlock') {
        if (node.attrs.checksum !== `sha256:${digest(raw(source.xml, block))}`) throw new Error('Preserved Word checksum does not match source bytes')
      } else if (node.type !== 'paragraph' || !editable(block) || plainModelText(node) !== find(block, 'w:t').map(text).join('')) {
        throw new Error('Word baseline text does not match source bytes')
      }
    })
  }
  const replacements: Array<{ start: number; end: number; value: string }> = []
  newBlocks.forEach((node, index) => {
    const previous = oldBlocks[index]
    if (node.type !== previous.type || JSON.stringify(withoutIdentity({ ...node, content: [] })) !==
      JSON.stringify(withoutIdentity({ ...previous, content: [] }))) throw new Error('Word block properties or order changed')
    if (JSON.stringify(withoutIdentity(node)) === JSON.stringify(withoutIdentity(previous))) return
    const block = source.blocks[index]
    if (!block || previous.attrs?.wordBlock !== index || !editable(block) || node.type !== 'paragraph') throw new Error('Preserved Word objects cannot be changed')
    const oldText = plainModelText(previous)
    const newText = plainModelText(node)
    if (oldText === newText) {
      const ranges = markSegments(node)
      let offset = 0
      for (const run of children(block).filter(item => name(item) === 'w:r')) {
        const length = children(run).filter(item => name(item) === 'w:t').map(text).join('').length
        const start = offset; offset += length
        const applicable = ranges.filter(range => range.start < offset && range.end > start)
        if (!length) continue
        const choices = new Set(applicable.map(range => JSON.stringify(range.types)))
        if (choices.size !== 1) throw new Error('Partial Word run formatting requires run splitting')
        const types = applicable[0].types
        const original = directMarks(run).map(mark => mark.type)
        const changed = Object.entries(runMarks).filter(([type]) => types.includes(type) !== original.includes(type))
        if (!changed.length) continue
        const properties = children(run).find(item => name(item) === 'w:rPr')
        const retained = properties ? children(properties).filter(item => !changed.some(([, tag]) => tag === name(item)))
          .map(item => raw(source.xml, item)).join('') : ''
        const controls = changed.map(([type, tag]) =>
          `<${tag} w:val="${types.includes(type) ? (type === 'underline' ? 'single' : '1') : (type === 'underline' ? 'none' : '0')}"/>`).join('')
        const propertyOpening = properties
          ? raw(source.xml, properties).match(/^<w:rPr\b[^>]*>/)?.[0].replace(/\/>$/, '>') : '<w:rPr>'
        if (!propertyOpening) throw new Error('Word run properties range unavailable')
        const value = `${propertyOpening}${retained}${controls}</w:rPr>`
        if (properties) replacements.push({ start: properties.startIndex!, end: properties.endIndex! + 1, value })
        else {
          const opening = raw(source.xml, run).match(/^<w:r\b[^>]*>/)?.[0]
          if (!opening) throw new Error('Word run range unavailable')
          replacements.push({ start: run.startIndex! + opening.length, end: run.startIndex! + opening.length, value })
        }
      }
      return
    }
    if (/[\u0000-\u0008\u000B\u000C\u000E-\u001F\n\r\t\uFFFE\uFFFF]|[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/.test(newText)) throw new Error('Word run text contains unsupported controls')
    if (JSON.stringify(markSegments(previous).map(range => range.types)) !==
        JSON.stringify(markSegments(node).map(range => range.types))) throw new Error('Word text edit crosses incompatible run formatting or combines text and format edits')
    const runs = find(block, 'w:t')
    if (runs.map(text).join('') !== oldText || !runs.length) throw new Error('Word source text does not match the baseline')
    // Preserve formatting boundaries outside the edited range. Refuse edits
    // spanning runs with different properties rather than guessing formatting.
    let prefix = 0
    while (prefix < oldText.length && prefix < newText.length && oldText[prefix] === newText[prefix]) prefix++
    let suffix = 0
    while (suffix < oldText.length - prefix && suffix < newText.length - prefix &&
      oldText[oldText.length - 1 - suffix] === newText[newText.length - 1 - suffix]) suffix++
    const end = oldText.length - suffix
    let offset = 0
    const targets = runs.map(run => {
      const start = offset; offset += text(run).length
      return { run, start, end: offset }
    }).filter(range => prefix === end ? range.start <= prefix && range.end >= prefix : range.start < end && range.end > prefix)
    if (prefix === end && targets.length > 1) targets.splice(1)
    const properties = targets.map(range => {
      const parent = range.run.parent!
      return children(parent).filter(item => name(item) === 'w:rPr').map(item => raw(source.xml, item)).join('')
    })
    if (new Set(properties).size > 1) throw new Error('Word text edit crosses incompatible run formatting')
    const inserted = newText.slice(prefix, newText.length - suffix)
    targets.forEach((range, targetIndex) => {
      const value = text(range.run).slice(0, Math.max(0, prefix - range.start)) +
        (targetIndex === 0 ? inserted : '') + text(range.run).slice(Math.max(0, end - range.start))
      replacements.push({ start: range.run.startIndex!, end: range.run.endIndex! + 1,
        value: `<w:t xml:space="preserve">${escapeXml(value)}</w:t>` })
    })
  })
  if (!replacements.length) return Buffer.from(bytes)
  if (source.parts.some(part => part.name.startsWith('_xmlsignatures/'))) throw new Error('Signed Word packages cannot be edited without invalidating signatures')
  let xml = source.xml
  replacements.sort((a, b) => b.start - a.start).forEach(change => { xml = xml.slice(0, change.start) + change.value + xml.slice(change.end) })
  source.part.data = Buffer.from(xml, 'utf8')
  const output = writeZipParts(source.parts)
  const projected = importWordFidelity(output) as unknown as ModelNode
  newBlocks.forEach((node, index) => {
    if (node.type === 'paragraph' && JSON.stringify(markSegments(node)) !== JSON.stringify(markSegments(projected.content![index]))) {
      throw new Error('Word output formatting does not match the canonical editor model')
    }
  })
  return output
}
