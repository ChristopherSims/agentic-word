import { parseDocument, DomUtils } from 'htmlparser2'
import type { ChildNode, Element, ParentNode, Text } from 'domhandler'
import { SafeRegex } from './safe-regex'

const MAX_HTML = 2 * 1024 * 1024
const blocks = new Set(['p', 'li', 'td', 'th', 'pre', 'h1', 'h2', 'h3', 'h4', 'h5', 'h6'])
const ignored = new Set(['script', 'style', 'head'])
const forbidden = new Set(['script', 'style', 'iframe', 'object', 'embed', 'base', 'meta', 'link', 'form', 'input', 'button', 'textarea', 'select', 'svg', 'math'])
const isElement = (node: ChildNode): node is Element => 'name' in node && 'attribs' in node
const text = (value: unknown, name: string, nonempty = false): string => {
  if (typeof value !== 'string' || value.length > MAX_HTML || (nonempty && !value)) throw new Error(`Invalid ${name}`)
  return value
}
function parse(html: string, insertion = false): ReturnType<typeof parseDocument> {
  const root = parseDocument(text(html, 'HTML'))
  let count = 0
  const visit = (node: ChildNode, depth: number): void => {
    if (++count > 100000 || depth > 64) throw new Error('HTML structure exceeds limits')
    if (insertion && isElement(node)) {
      if (forbidden.has(node.name)) throw new Error('Unsafe insertion element')
      for (const [name, value] of Object.entries(node.attribs)) {
        if (/^on/i.test(name) || name === 'srcdoc' || (name === 'style' && /url\s*\(|expression\s*\(|@import/i.test(value)) ||
            (['href', 'src', 'action', 'xlink:href'].includes(name) && /^\s*(?:javascript|vbscript|data(?!:image\/(?:png|jpeg|gif|webp);base64,)):/i.test(value.replace(/[\u0000-\u0020]/g, '')))) {
          throw new Error('Unsafe insertion attribute')
        }
      }
    }
    if ('children' in node) for (const child of node.children) visit(child, depth + 1)
  }
  for (const child of root.children) visit(child, 0)
  return root
}
interface Run { block: ParentNode; text: string; segments: Array<{ node: Text; start: number; end: number }> }
function runs(root: ParentNode): Run[] {
  const result: Run[] = []
  const collect = (block: ParentNode): void => {
    let run: Run = { block, text: '', segments: [] }
    const flush = () => {
      if (run.text) result.push(run)
      run = { block, text: '', segments: [] }
    }
    const walk = (node: ChildNode): void => {
      if (isElement(node) && ignored.has(node.name)) return
      if (isElement(node) && blocks.has(node.name)) { flush(); collect(node); return }
      if (node.type === 'text') {
        const start = run.text.length
        run.text += node.data
        run.segments.push({ node, start, end: run.text.length })
      } else if (isElement(node) && ['br', 'img', 'hr'].includes(node.name)) {
        run.text += '\uFFFC'
      } else if ('children' in node) for (const child of node.children) walk(child)
    }
    for (const child of block.children) walk(child)
    flush()
  }
  collect(root)
  return result
}
function splice(parent: ParentNode, index: number, count: number, children: ChildNode[]): void {
  parent.children.splice(index, count, ...children)
  parent.children.forEach((child, i) => {
    child.parent = parent
    child.prev = parent.children[i - 1] ?? null
    child.next = parent.children[i + 1] ?? null
  })
}
function insert(root: ParentNode, args: Record<string, unknown>): void {
  const fragment = parse(text(args.content, 'insertion content', true), true).children
  if (args.afterElement !== undefined) {
    const target = text(args.afterElement, 'insertion target', true)
    const candidates: Element[] = []
    const collect = (parent: ParentNode): void => {
      for (const node of parent.children) {
        if (!isElement(node) || ignored.has(node.name)) continue
        if (blocks.has(node.name) && runs(node).map((run) => run.text).join('\n').includes(target)) candidates.push(node)
        collect(node)
      }
    }
    collect(root)
    const requested = args.elementType
    const match = candidates.find((element) => {
      const name = element.name
      return requested === undefined || (requested === 'heading' ? /^h[1-6]$/.test(name) :
        requested === 'bullet' ? name === 'li' : requested === 'paragraph' ? name === 'p' : false)
    })
    if (!match || !match.parent) throw new Error('Insertion target was not found')
    const parent = match.parent
    splice(parent, parent.children.indexOf(match) + 1, 0, fragment)
  } else {
    const position = args.position ?? 'end'
    if (!['start', 'end'].includes(position as string)) throw new Error('Standalone MCP has no cursor; use start or end')
    const html = root.children.find((node) => isElement(node) && node.name === 'html')
    const body = html && isElement(html) ? html.children.find((node) => isElement(node) && node.name === 'body') : undefined
    const container = body && isElement(body) ? body : root
    splice(container, position === 'start' ? 0 : container.children.length, 0, fragment)
  }
}
function replace(root: ParentNode, args: Record<string, unknown>, format?: Record<string, unknown>): number {
  const search = text(args.search, 'search', true)
  const replacement = format ? '' : text(args.replace, 'replacement')
  if (args.useRegex === true && /\$['`]/.test(replacement)) throw new Error('Context-prefix/suffix replacement tokens are not supported')
  const pattern = args.useRegex === true ? search : search.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
  const matches: Array<{ run: Run; from: number; to: number; replacement: string }> = []
  for (const run of runs(root)) {
    const regex = new SafeRegex(pattern, 'g')
    let attempts = 0
    let match: RegExpExecArray | null
    while ((match = regex.exec(run.text))) {
      if (++attempts > 10000) throw new Error('Too many document matches')
      if (match[0].length && !match[0].includes('\uFFFC')) {
        matches.push({ run, from: match.index, to: match.index + match[0].length,
          replacement: args.useRegex === true ? new SafeRegex(pattern).replace(match[0], replacement) : replacement })
        if (matches.length > 10000) throw new Error('Too many document matches')
      }
      if (!match[0].length) regex.lastIndex++
    }
  }
  const occurrence = args.occurrence
  if (occurrence !== undefined && (!Number.isInteger(occurrence) || (occurrence as number) < 0)) throw new Error('Invalid occurrence')
  const selected = occurrence ? matches.slice((occurrence as number) - 1, occurrence as number) :
    args.replaceAll === true || occurrence === 0 || format ? matches : matches.slice(0, 1)
  if (!selected.length) throw new Error('Search target or occurrence was not found')
  if (format?.heading !== undefined && ![1, 2, 3].includes(format.heading as number)) throw new Error('Invalid heading')
  if (format?.color !== undefined && (typeof format.color !== 'string' || !/^#[0-9a-f]{3}(?:[0-9a-f]{3})?$/i.test(format.color))) throw new Error('Invalid color')
  const formatting = new Map<Text, Array<{ from: number; to: number }>>()
  for (const match of selected.reverse()) {
    let inserted = false
    for (const segment of match.run.segments) {
      if (segment.end <= match.from || segment.start >= match.to) continue
      const from = Math.max(0, match.from - segment.start)
      const to = Math.min(segment.end - segment.start, match.to - segment.start)
      const original = segment.node.data
      if (!format) {
        segment.node.data = original.slice(0, from) + (inserted ? '' : match.replacement) + original.slice(to)
        inserted = true
      } else {
        const edits = formatting.get(segment.node) ?? []
        edits.push({ from, to })
        formatting.set(segment.node, edits)
      }
    }
    if (format?.heading) {
      if (!isElement(match.run.block as ChildNode) || !/^p$|^h[1-6]$/.test((match.run.block as Element).name)) throw new Error('Heading formatting requires a paragraph or heading')
      ;(match.run.block as Element).name = `h${format.heading}`
    }
  }
  for (const [node, edits] of Array.from(formatting)) {
    const escaped = (value: string) => value.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
    let html = ''
    let offset = 0
    for (const edit of edits.sort((a, b) => a.from - b.from)) {
      html += escaped(node.data.slice(offset, edit.from))
      let middle = escaped(node.data.slice(edit.from, edit.to))
      for (const [key, tag] of [['bold', 'strong'], ['italic', 'em'], ['underline', 'u']]) {
        if (format![key] === true) middle = `<${tag}>${middle}</${tag}>`
        else if (format![key] !== undefined) throw new Error('Removing or invalid formatting is not supported')
      }
      if (format!.color) middle = `<span style="color:${format!.color}">${middle}</span>`
      html += middle
      offset = edit.to
    }
    html += escaped(node.data.slice(offset))
    const parent = node.parent!
    splice(parent, parent.children.indexOf(node), 1, parse(html).children)
  }
  return selected.length
}

/** Parse into a private candidate tree; publish only after every operation succeeds. */
export function mutateMcpDocument(html: string, name: string, args: Record<string, unknown>): { html: string; affected: number } {
  const root = parse(html)
  let affected = 0
  if (name === 'document_replace' || name === 'document_delete') {
    affected = replace(root, name === 'document_delete' ? { ...args, replace: '', occurrence: args.occurrence ?? 0 } : args)
  } else if (name === 'document_batch_replace') {
    if (!Array.isArray(args.replacements) || !args.replacements.length || args.replacements.length > 100) throw new Error('Expected 1–100 replacements')
    for (const item of args.replacements) affected += replace(root, { ...item, useRegex: args.useRegex, replaceAll: true })
  } else if (name === 'document_insert_multiple_locations') {
    if (!Array.isArray(args.insertions) || !args.insertions.length || args.insertions.length > 100) throw new Error('Expected 1–100 insertions')
    for (const item of args.insertions) { insert(root, item); affected++ }
  } else if (name === 'document_insert' || name === 'document_insert_after_element') {
    insert(root, name === 'document_insert_after_element' ? { ...args, afterElement: args.searchText } : args); affected++
  } else if (name === 'document_create_list') {
    if (!Array.isArray(args.items) || !args.items.length || args.items.length > 1000 || !['bullet', 'ordered'].includes(args.type as string)) throw new Error('Invalid list')
    const tag = args.type === 'bullet' ? 'ul' : 'ol'
    const escaped = args.items.map((item) => text(item, 'list item').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;'))
    insert(root, { content: `<${tag}>${escaped.map((item) => `<li>${item}</li>`).join('')}</${tag}>`, position: args.position }); affected++
  } else if (name === 'document_find_and_format' || name === 'document_format') {
    const formats: Record<string, Record<string, unknown>> = { bold: { bold: true }, italic: { italic: true }, underline: { underline: true }, heading1: { heading: 1 }, heading2: { heading: 2 }, heading3: { heading: 3 } }
    const format = name === 'document_format' ? formats[args.type as string] : args.format as Record<string, unknown>
    if (!format || typeof format !== 'object' || !Object.keys(format).length || Object.keys(format).some((key) => !['bold', 'italic', 'underline', 'heading', 'color'].includes(key))) throw new Error('Unsupported formatting')
    affected = replace(root, { ...args, search: name === 'document_format' ? args.selection : args.search }, format)
  } else throw new Error('Unsupported document mutation')
  const result = DomUtils.getOuterHTML(root)
  if (result.length > MAX_HTML) throw new Error('Document exceeds the 2 MB standalone limit')
  return { html: result, affected }
}

export function mcpVisibleText(html: string): string {
  return runs(parse(html)).map((run) => run.text.replace(/\uFFFC/g, '\n')).join('\n')
}
