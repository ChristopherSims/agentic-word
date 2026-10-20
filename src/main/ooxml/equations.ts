/**
 * Bounded Office Math (OMML) adapter: structure pinning and text edits.
 *
 * Supported subset:
 * - A captured `m:oMath` / `m:oMathPara` element inside a paragraph (as a
 *   run payload or as a direct paragraph child) imports as ONE inline
 *   object slot. Only the `m:t` text is modeled; every other byte of the
 *   math XML (element order, `m:rPr`, attributes, nested structures,
 *   `m:oMathParaPr`) stays in the package.
 * - `shapeChecksum` hashes the captured math XML with every `m:t` text
 *   blanked, so it is invariant under text edits while still pinning all
 *   structure. Text edits are bounded to re-rendering captured `m:t`
 *   elements: no math element may be added, removed or reordered, and an
 *   edit spanning several `m:t` elements requires those elements (and their
 *   ancestor property chains) to be byte-identical, exactly like the
 *   paragraph-level `w:t` rule. Anything else refuses.
 *
 * Namespaces are resolved by URI, so alternate Word prefixes and Strict
 * (purl.oclc.org) packages behave the same.
 */
import { createHash } from 'crypto'
import { children, namespace, raw, text, type XmlNode } from './xml'

export const MATH_NAMESPACES = new Set([
  'http://schemas.openxmlformats.org/officeDocument/2006/math',
  'http://purl.oclc.org/ooxml/officeDocument/math'
])

/** Text/budget ceilings; beyond them the equation stays read-only. */
export const MAX_EQUATION_TEXT = 4096
export const MAX_EQUATION_RUNS = 512

/** The math local name of a node (`oMath`, `oMathPara`, `t`, ...) or null. */
export function mathLocal(node: XmlNode): string | null {
  if (!('name' in node)) return null
  const pieces = node.name.split(':')
  const prefix = pieces.length === 2 ? pieces[0] : ''
  return MATH_NAMESPACES.has(namespace(node, prefix) || '') ? pieces[pieces.length - 1] : null
}

/** Every `m:t` descendant of a math element, in document order. */
export function equationTextRuns(element: XmlNode): XmlNode[] {
  const runs: XmlNode[] = []
  const walk = (node: XmlNode) => {
    if (mathLocal(node) === 't') {
      runs.push(node)
      return
    }
    children(node).forEach(walk)
  }
  walk(element)
  return runs
}

/** Concatenated captured `m:t` text. */
export function equationText(element: XmlNode): string {
  return equationTextRuns(element).map(node => text(node)).join('')
}

const openingTag = (node: XmlNode, xml: string): string => {
  const match = raw(xml, node).match(/^<[^>]+>/)
  if (!match) throw new Error('Word equation XML range unavailable')
  return match[0].replace(/\/>$/, '>')
}

/** Written tag name of a parsed node (`m:t`), or empty for non-element nodes. */
const tagNameOf = (node: XmlNode): string => 'name' in node ? node.name : ''

const escapeText = (value: string): string => value.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
const escapeAttribute = (value: string): string => escapeText(value).replace(/"/g, '&quot;')

/**
 * Deterministic canonical serialization of a captured math subtree with the
 * text of every `m:t` removed. Using our own serializer (not the source
 * bytes) keeps the pin computable from a parsed node alone, so import and
 * compile agree byte-for-byte without re-reading the owner part.
 */
function serializeShape(node: XmlNode): string {
  if (node.type === 'text') return escapeText(node.data)
  if (!('name' in node)) return children(node).map(serializeShape).join('')
  const attributes = 'attribs' in node
    ? Object.entries(node.attribs).map(([key, value]) => ` ${key}="${escapeAttribute(value)}"`).join('') : ''
  const inner = mathLocal(node) === 't' ? '' : children(node).map(serializeShape).join('')
  return `<${node.name}${attributes}>${inner}</${node.name}>`
}

/**
 * Deterministic structure pin: the math subtree with the text of every `m:t`
 * removed. Text edits leave it unchanged; every other byte changes it.
 */
export function equationShapeChecksum(element: XmlNode): string {
  return 'sha256:' + createHash('sha256').update(serializeShape(element)).digest('hex')
}

export interface EquationCapture {
  text: string
  runCount: number
  shapeChecksum: string
  /** No bounded editable text (no `m:t`, or text beyond the budget). */
  readOnly: boolean
  /**
   * Per-token view of the captured `m:t` runs with their structured slots
   * (fraction numerator, radical radicand, ...). Present whenever the
   * equation has text runs; enables per-token editing and slot display.
   */
  tokens?: EquationToken[]
  /**
   * Deterministic structured tree for visual rendering. Present exactly when
   * the whole structure is renderable within budget and its run text matches
   * the captured text; absence keeps the visual gate closed (text editing
   * stays available).
   */
  tree?: EquationTreeNode
}

/** Capture the bounded equation model, or null when it exceeds the budgets. */
export function captureEquation(element: XmlNode): EquationCapture | null {
  const runs = equationTextRuns(element)
  if (runs.length > MAX_EQUATION_RUNS) return null
  const value = equationText(element)
  if (value.length > MAX_EQUATION_TEXT) return null
  const readOnly = runs.length === 0
  const capture: EquationCapture = { text: value, runCount: runs.length,
    shapeChecksum: equationShapeChecksum(element), readOnly }
  if (!readOnly) {
    capture.tokens = equationTokens(element)
    const tree = buildEquationTree(element)
    if (tree && equationTreeText(tree) === value) capture.tree = tree
  }
  return capture
}

interface TextTarget { node: XmlNode; start: number; end: number; value: string; signature: string }

/**
 * Rendering-relevant byte prefix of one `m:t` target: every byte from the
 * start of its top-most ancestor inside the math element up to (excluding)
 * the target's text. Two targets are merge-compatible only when their
 * prefixes are byte-identical, so an edit spanning several `m:t` elements
 * can never move text between runs that render differently (`m:rPr` chains,
 * nested structures, attributes).
 */
function targetSignature(xml: string, math: XmlNode, node: XmlNode): string {
  let top: XmlNode = node
  let current: XmlNode | null = node.parent as XmlNode | null
  while (current && current !== math) {
    top = current
    current = current.parent as XmlNode | null
  }
  if (current !== math) throw new Error('Word equation target is outside its math element')
  return xml.slice(top.startIndex!, node.startIndex!)
}

/**
 * Bounded re-render of the captured `m:t` runs for one text edit. `m:t`
 * elements are only ever re-texted; none is added, removed or reordered.
 */
function equationTargets(xml: string, element: XmlNode, previous: string, next: string): Array<{ node: XmlNode; value: string }> {
  const runs = equationTextRuns(element)
  let offset = 0
  const targets: TextTarget[] = runs.map(node => {
    const value = text(node)
    const start = offset
    offset += value.length
    return { node, start, end: offset, value, signature: targetSignature(xml, element, node) }
  })
  const oldText = targets.map(target => target.value).join('')
  if (oldText !== previous) throw new Error('Word equation text does not match the captured math element')
  let prefix = 0
  while (prefix < previous.length && prefix < next.length && previous[prefix] === next[prefix]) prefix++
  let suffix = 0
  while (suffix < previous.length - prefix && suffix < next.length - prefix &&
    previous[previous.length - suffix - 1] === next[next.length - suffix - 1]) suffix++
  const oldEnd = previous.length - suffix
  const newEnd = next.length - suffix
  const touched = prefix === oldEnd
    ? targets.filter(target => target.start <= prefix && target.end >= prefix).slice(0, 1)
    : targets.filter(target => target.start < oldEnd && target.end > prefix)
  if (!touched.length) throw new Error('Word equation text edit has no captured target run')
  if (new Set(touched.map(target => target.signature)).size > 1) {
    throw new Error('Word equation text edit crosses incompatible math runs')
  }
  const inserted = next.slice(prefix, newEnd)
  return touched.map((target, index) => {
    const before = target.value.slice(0, Math.max(0, prefix - target.start))
    const after = target.value.slice(Math.max(0, oldEnd - target.start))
    return { node: target.node, value: `${before}${index === 0 ? inserted : ''}${after}` }
  })
}

// ─── Structured slots and deterministic rendering ─────────────────────────

/**
 * Structured OMML containers this adapter models for slot classification and
 * deterministic rendering: fractions, radicals, super/subscripts, n-ary
 * operators, delimiters and matrices. Any other container is a transparent
 * `group` (its children are still modeled, so the rendering never invents
 * structure).
 */
const STRUCTURE_ROLES: Record<string, string> = {
  f: 'fraction', rad: 'radical', sSup: 'superscript', sSub: 'subscript',
  sSubSup: 'subSup', nary: 'nary', d: 'delimiter', m: 'matrix'
}

export interface EquationToken {
  /** 0-based index among the element's `m:t` runs, in document order. */
  index: number
  text: string
  /** Structural slot, e.g. `run`, `fraction/numerator`, `radical/radicand`. */
  structure: string
}

/**
 * Per-token view of the captured math text: every `m:t` with the structured
 * slot it occupies. Token edits are bounded to re-texting exactly one slot
 * (`applyEquationTokens`), so a fraction numerator can never bleed into its
 * denominator regardless of diff shape.
 */
export function equationTokens(element: XmlNode): EquationToken[] {
  const tokens: EquationToken[] = []
  const slotOf = (role: string, arg: string | null): string => {
    if (role === 'fraction') return arg === 'num' ? 'fraction/numerator' : arg === 'den' ? 'fraction/denominator' : 'fraction'
    if (role === 'radical') return arg === 'deg' ? 'radical/degree' : arg === 'e' ? 'radical/radicand' : 'radical'
    if (role === 'superscript') return arg === 'sup' ? 'superscript/exponent' : 'superscript/base'
    if (role === 'subscript') return arg === 'sub' ? 'subscript/index' : 'subscript/base'
    if (role === 'subSup') return arg === 'sub' ? 'subSup/index' : arg === 'sup' ? 'subSup/exponent' : 'subSup/base'
    if (role === 'nary') return arg === 'sub' ? 'nary/sub' : arg === 'sup' ? 'nary/sup' : arg === 'e' ? 'nary/body' : 'nary'
    if (role === 'delimiter') return arg === 'e' ? 'delimiter/body' : 'delimiter'
    return role === 'matrix' ? 'matrix/cell' : role
  }
  const walk = (node: XmlNode, structure: string) => {
    const local = mathLocal(node)
    if (local === 't') {
      tokens.push({ index: tokens.length, text: text(node), structure })
      return
    }
    const role = local !== null ? STRUCTURE_ROLES[local] : undefined
    for (const child of children(node)) {
      const arg = mathLocal(child)
      if (arg !== null && /Pr$/.test(arg)) continue // property chains are not content
      walk(child, role ? slotOf(role, arg) : structure)
    }
  }
  walk(element, 'run')
  return tokens
}

/** Deterministic structured tree of a captured math element. */
export interface EquationTreeNode {
  type: 'group' | 'run' | 'fraction' | 'radical' | 'superscript' | 'subscript' | 'subSup' |
    'nary' | 'delimiter' | 'matrix' | 'matrixRow'
  /** `run` nodes: the captured `m:t` text. */
  text?: string
  /** `nary` operator / `delimiter` opening character (defaults applied). */
  char?: string
  /** `delimiter` closing character. */
  charEnd?: string
  children?: EquationTreeNode[]
}

const MAX_TREE_NODES = 2048
const emptyGroup = (): EquationTreeNode => ({ type: 'group', children: [] })
const MAX_TREE_DEPTH = 24

/**
 * Build the deterministic structured tree. Unknown containers become
 * transparent groups; property chains (`*Pr`) are structure, not content.
 * Returns null when the subtree exceeds the node/depth budget.
 */
export function buildEquationTree(element: XmlNode): EquationTreeNode | null {
  let count = 0
  const argOf = (node: XmlNode, local: string): XmlNode | undefined =>
    children(node).find(child => mathLocal(child) === local)
  const contentOf = (node: XmlNode): XmlNode[] =>
    children(node).filter(child => {
      const local = mathLocal(child)
      return local === null || !/Pr$/.test(local)
    })
  const build = (node: XmlNode, depth: number): EquationTreeNode | null => {
    if (++count > MAX_TREE_NODES || depth > MAX_TREE_DEPTH) return null
    const local = mathLocal(node)
    if (local === 't') return { type: 'run', text: text(node) }
    if (local === 'r') {
      const runs = contentOf(node)
      if (runs.length === 1 && mathLocal(runs[0]) === 't') return build(runs[0], depth)
      const parts = runs.map(child => build(child, depth + 1))
      return parts.some(part => !part) ? null : { type: 'group', children: parts as EquationTreeNode[] }
    }
    if (local === 'f') {
      const num = argOf(node, 'num'), den = argOf(node, 'den')
      const numerator = num ? build(num, depth + 1) : emptyGroup()
      const denominator = den ? build(den, depth + 1) : emptyGroup()
      return numerator && denominator ? { type: 'fraction', children: [numerator, denominator] } : null
    }
    if (local === 'rad') {
      const deg = argOf(node, 'deg'), base = argOf(node, 'e')
      const degree = deg ? build(deg, depth + 1) : null
      if (deg && !degree) return null
      const radicand = base ? build(base, depth + 1) : emptyGroup()
      if (!radicand) return null
      return { type: 'radical', children: [...(degree ? [degree] : []), radicand] }
    }
    if (local === 'sSup' || local === 'sSub' || local === 'sSubSup') {
      const type = local === 'sSup' ? 'superscript' : local === 'sSub' ? 'subscript' : 'subSup'
      const base = argOf(node, 'e'), sub = argOf(node, 'sub'), sup = argOf(node, 'sup')
      const baseTree = base ? build(base, depth + 1) : emptyGroup()
      if (!baseTree) return null
      const subTree = sub ? build(sub, depth + 1) : null
      const supTree = sup ? build(sup, depth + 1) : null
      if (sub && !subTree || sup && !supTree) return null
      if (type === 'superscript') return { type, children: [baseTree, supTree ?? emptyGroup()] }
      if (type === 'subscript') return { type, children: [baseTree, subTree ?? emptyGroup()] }
      return { type, children: [baseTree, subTree ?? emptyGroup(), supTree ?? emptyGroup()] }
    }
    if (local === 'nary') {
      const chr = descendantsLocal(argOf(node, 'naryPr'), 'chr')
      const sub = argOf(node, 'sub'), sup = argOf(node, 'sup'), base = argOf(node, 'e')
      const subTree = sub ? build(sub, depth + 1) : null
      const supTree = sup ? build(sup, depth + 1) : null
      const baseTree = base ? build(base, depth + 1) : emptyGroup()
      if (sub && !subTree || sup && !supTree || !baseTree) return null
      return { type: 'nary', ...(chr ? { char: chr } : {}), children: [subTree ?? emptyGroup(),
        supTree ?? emptyGroup(), baseTree] }
    }
    if (local === 'd') {
      const pr = argOf(node, 'dPr')
      const begChr = descendantsLocal(pr, 'begChr'), endChr = descendantsLocal(pr, 'endChr')
      const parts = contentOf(node).filter(child => mathLocal(child) !== 'dPr')
        .map(child => build(child, depth + 1))
      if (parts.some(part => !part)) return null
      return { type: 'delimiter', ...(begChr ? { char: begChr } : {}), ...(endChr ? { charEnd: endChr } : {}),
        children: parts as EquationTreeNode[] }
    }
    if (local === 'm') {
      const rows = contentOf(node).filter(child => mathLocal(child) === 'mr')
        .map(row => {
          const cells = contentOf(row).map(cell => build(cell, depth + 2))
          return cells.some(cell => !cell) ? null : { type: 'matrixRow', children: cells } as EquationTreeNode
        })
      return rows.length && !rows.some(row => !row) ? { type: 'matrix', children: rows as EquationTreeNode[] } : null
    }
    // Transparent container (oMath, oMathPara, num/den/e wrappers, unknowns).
    const parts = children(node).filter(child => {
      const childLocal = mathLocal(child)
      return childLocal === null || !/Pr$/.test(childLocal)
    }).map(child => build(child, depth + 1))
    return parts.some(part => !part) ? null : { type: 'group', children: parts as EquationTreeNode[] }
  }
  return build(element, 0)
}

/** One bounded attribute character (`m:chr`, `m:begChr`, `m:endChr`). */
function descendantsLocal(node: XmlNode | undefined, local: string): string | undefined {
  if (!node) return undefined
  const found = children(node).find(child => mathLocal(child) === local)
  const value = found && 'attribs' in found
    ? Object.entries(found.attribs).find(([key]) => key.endsWith(':val') || key === 'val')?.[1] : undefined
  return value !== undefined && value.length > 0 && value.length <= 8 && !/[\u0000-\u001F\u007F]/.test(value) ? value : undefined
}

/** Concatenated run text of a tree (must equal `equationText`). */
export function equationTreeText(tree: EquationTreeNode): string {
  if (tree.type === 'run') return tree.text ?? ''
  return (tree.children ?? []).map(equationTreeText).join('')
}

const escapeMathText = (value: string): string =>
  value.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')

const mathmlChildren = (tree: EquationTreeNode): string =>
  (tree.children ?? []).map(equationTreeMathML).join('')

/**
 * Deterministic MathML rendering of a captured equation tree. Every run is
 * an `<mi>`; the supported structures map onto `mfrac`, `msqrt`/`mroot`,
 * `msup`/`msub`/`msubsup`, `munderover`, fenced `mrow` and `mtable`. Groups
 * are `mrow`. Nothing is invented: operators default to the OMML defaults
 * (∫, parentheses) only when the source omitted them.
 */
export function equationTreeMathML(tree: EquationTreeNode): string {
  switch (tree.type) {
    case 'run': {
      const value = tree.text ?? ''
      return /^-?\d+(\.\d+)?$/.test(value) ? `<mn>${escapeMathText(value)}</mn>` : `<mi>${escapeMathText(value)}</mi>`
    }
    case 'fraction': return `<mfrac>${mathmlChildren(tree)}</mfrac>`
    case 'radical': {
      const children = tree.children ?? []
      return children.length === 2 ? `<mroot>${equationTreeMathML(children[1])}${equationTreeMathML(children[0])}</mroot>`
        : `<msqrt>${mathmlChildren(tree)}</msqrt>`
    }
    case 'superscript': return `<msup>${mathmlChildren(tree)}</msup>`
    case 'subscript': return `<msub>${mathmlChildren(tree)}</msub>`
    case 'subSup': return `<msubsup>${mathmlChildren(tree)}</msubsup>`
    case 'nary': {
      const children = tree.children ?? []
      const op = `<mo>${escapeMathText(tree.char ?? '∫')}</mo>`
      return `<munderover>${op}${equationTreeMathML(children[0] ?? emptyGroup())}` +
        `${equationTreeMathML(children[1] ?? emptyGroup())}</munderover>` +
        equationTreeMathML(children[2] ?? emptyGroup())
    }
    case 'delimiter':
      return `<mo>${escapeMathText(tree.char ?? '(')}</mo>${mathmlChildren(tree)}` +
        `<mo>${escapeMathText(tree.charEnd ?? ')')}</mo>`
    case 'matrix':
      return `<mo>[</mo><mtable>${(tree.children ?? []).map(row =>
        `<mtr>${(row.children ?? []).map(cell => `<mtd>${equationTreeMathML(cell)}</mtd>`).join('')}</mtr>`).join('')}</mtable><mo>]</mo>`
    default: return `<mrow>${mathmlChildren(tree)}</mrow>`
  }
}

/** MathML document of a captured math element, or null when not renderable. */
export function equationMathML(element: XmlNode): string | null {
  const tree = buildEquationTree(element)
  if (!tree || equationTreeText(tree) !== equationText(element)) return null
  return `<math xmlns="http://www.w3.org/1998/Math/MathML">${equationTreeMathML(tree)}</math>`
}

const isTokenText = (value: string): boolean => value.length <= MAX_EQUATION_TEXT &&
  !/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/.test(value)
/**
 * Per-token text edit: replace the text of each captured `m:t` run by index.
 * The token count must equal the captured run count exactly (structure is
 * never added, removed or reordered); every other byte is preserved.
 */
export function applyEquationTokens(xml: string, element: XmlNode, tokens: string[]): string {
  const runs = equationTextRuns(element)
  if (tokens.length !== runs.length || tokens.length > MAX_EQUATION_RUNS) {
    throw new Error('Word equation token edit must address every captured math run')
  }
  if (tokens.some(token => !isTokenText(token)) || tokens.join('').length > MAX_EQUATION_TEXT) {
    throw new Error('Word equation token text is invalid or exceeds its limit')
  }
  const base = element.startIndex!
  const edits = runs.map((node, index) => ({ node, value: tokens[index] }))
    .filter(entry => entry.value !== text(entry.node))
  if (!edits.length) return raw(xml, element)
  let fragment = raw(xml, element)
  for (const entry of edits.sort((left, right) => right.node.startIndex! - left.node.startIndex!)) {
    fragment = fragment.slice(0, entry.node.startIndex! - base) +
      `${openingTag(entry.node, xml)}${escapeText(entry.value)}</${tagNameOf(entry.node)}>` +
      fragment.slice(entry.node.endIndex! + 1 - base)
  }
  return fragment
}

/**
 * Apply a bounded text edit to one captured math element. Returns the
 * replacement XML for the element's exact byte range; every other byte of
 * the element is preserved. Throws when the edit is outside the supported
 * subset (structure change, incompatible target runs, unknown baseline text).
 */
export function applyEquationText(xml: string, element: XmlNode, previous: string, next: string): string {
  if (previous === next) return raw(xml, element)
  const base = element.startIndex!
  const edits = equationTargets(xml, element, previous, next)
    .map(target => ({ start: target.node.startIndex! - base, end: target.node.endIndex! + 1 - base,
      value: `${openingTag(target.node, xml)}${escapeText(target.value)}</${tagNameOf(target.node)}>` }))
    .sort((left, right) => right.start - left.start)
  let fragment = raw(xml, element)
  for (const edit of edits) fragment = fragment.slice(0, edit.start) + edit.value + fragment.slice(edit.end)
  return fragment
}

const CANONICAL_MATH_NS = 'http://schemas.openxmlformats.org/officeDocument/2006/math'

/**
 * Render an authored inline `<m:oMath>` fragment with its own `xmlns:m` binding so it is valid
 * regardless of whether the enclosing document/story root declared `xmlns:m`.
 */
export function renderAuthoredEquationXml(textValue: string): string {
  if (!isTokenText(textValue) || textValue.length === 0) {
    throw new Error('Word authored equation text is invalid')
  }
  const space = /^\s|\s$/.test(textValue) ? ' xml:space="preserve"' : ''
  return `<m:oMath xmlns:m="${CANONICAL_MATH_NS}"><m:r><m:t${space}>${escapeText(textValue)}</m:t></m:r></m:oMath>`
}

