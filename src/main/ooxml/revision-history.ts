/**
 * Nested run tracked-change histories: `w:ins` and `w:del` markers nested
 * inside each other, in either direction and to a bounded depth
 * (`MAX_WORD_NESTED_REVISION_DEPTH`).
 *
 * `CT_RunTrackChange` (the content model of both `w:ins` and `w:del`) nests
 * `w:ins`/`w:del` inside each other, so every alternating or same-kind stack
 * is schema-legal WordprocessingML: inserted text deleted again (`w:del` in
 * `w:ins`), deleted text re-inserted inside the deletion (`w:ins` in `w:del`),
 * or a reviewer changing an already changed range again (same-kind nesting).
 * The main annotation adapter cannot scan a nested marker (its content scan
 * rejects it and the whole catalog import fails), which loses every
 * annotation in the document — comments included. This module proves each
 * history exactly and resolves it byte-precisely, independently of
 * `annotations.ts`, so the catalog and resolution entry points can be wired
 * narrowly later (see "Integration hooks" below).
 *
 * Proven history (all conditions must hold for every marker of a tree,
 * otherwise nothing in that tree is proven and it keeps its current refusal):
 * - every marker is a Word-namespace `w:ins` or `w:del` carrying a decimal
 *   `w:id`, valid author/date metadata, and content limited to whitespace
 *   text, plain runs (`w:rPr`/`w:t`/`w:delText`, no other run content) and
 *   recursively proven nested markers, up to the depth bound;
 * - a run's text elements are `w:delText` exactly when the run sits inside
 *   any `w:del` of the tree (the deleted context), `w:t` otherwise — this is
 *   what makes visibility and its offsets exact under every ancestor;
 * - a marker may be empty (paired or self-closing) only as the nested child
 *   of a proven tree: an empty root with no nested marker is a plain revision
 *   owned by the adapter. Empty nested markers are schema-valid
 *   (`CT_RunTrackChange` allows zero runs), resolve byte-exactly (unwrap or
 *   removal of an empty range) and anchor at a zero-length offset, so a
 *   decision that empties a marker never strands its ancestors in an
 *   unprovable state;
 * - the tree root sits directly in a `w:p` hosted by `w:body` or `w:tc`, is
 *   not nested inside any other revision record, and carries at least one
 *   nested marker (a marker without one is a plain revision owned by the
 *   adapter);
 * - every identity in the tree occurs exactly once in the whole document
 *   among all revision-bearing elements, so one captured identity can never
 *   address two objects.
 *
 * Exact decision semantics (byte-preserving; only the exact range each marker
 * owns is rewritten, and a pending child decision is never consumed
 * implicitly by an ancestor's decision):
 * - accept an insertion: the `w:ins` tags are removed and the byte range
 *   between them is kept verbatim, so every pending nested marker survives
 *   unchanged (it is re-imported afterwards at its new level).
 * - reject an insertion: the whole `w:ins` element is removed. Refused while
 *   the insertion still owns pending nested markers, because that would drop
 *   their records without a decision of their own.
 * - accept a deletion: the whole `w:del` element is removed with the deleted
 *   content it owns. Refused while it owns pending nested markers, for the
 *   same reason.
 * - reject a deletion: the `w:del` tags are removed and the byte range
 *   between them is kept verbatim, except that every `w:delText` element
 *   whose deleted context was exactly this deletion (no other `w:del`
 *   ancestor inside the kept range) is renamed to the matching `w:t` name in
 *   the document's own prefix (attributes, `xml:space` included, preserved),
 *   so restored text becomes visible at exactly the right level. Pending
 *   nested markers survive unchanged.
 *
 * Refused (never proven, never resolved here): nesting deeper than
 * `MAX_WORD_NESTED_REVISION_DEPTH`, duplicated or missing
 * identities, invalid author/date metadata, foreign-namespace lookalike
 * elements or attributes, non-plain run content (hyperlinks, structured tags,
 * fields, drawings, tabs, breaks, bookmarks, proofing markers), property or
 * range revision constructs anywhere in the subtree, and roots outside a
 * body- or cell-hosted paragraph.
 *
 * Integration hooks (for the parent adapter owner; each is a few lines):
 * - `importWordRevisions`: call `wordNestedInsertionPlan(documentXml)` once.
 *   The current lazy detection (`w:ins` with a direct `w:del` child) only
 *   fires for the classic direction; broaden the guard to any block holding
 *   a `w:ins`/`w:del` with a descendant `w:ins`/`w:del` (or call the plan
 *   unconditionally — it is one parse either way). Inside the `w:ins`/`w:del`
 *   child scan, `continue` when a child's `w:id` is in `plan.nestedMarkerIds`
 *   (this already tolerates nested markers of either kind at any depth,
 *   because every non-root proven identity is in the set). Afterwards apply
 *   every `plan.insertionActions` entry to the matching non-readOnly record
 *   (the map now also covers deletion roots restricted to `['reject']`).
 *   `wordNestedInsertionHistoryRevisions` can replace that classification
 *   instead, when the scan is skipped for a proven history.
 * - `resolveWordRevision`: before the run-level step, when the captured
 *   identity is in the plan (`insertionActions` or `nestedMarkerIds`) return
 *   `resolveWordNestedInsertionRevision(documentXml, sourceId, action)`. The
 *   lazy detection guard there must broaden the same way, e.g. by checking
 *   `plan.rootMarkerIds`/`plan.nestedMarkerIds` for the identity instead of
 *   the direct-child shape test.
 *
 * The byte helpers here deliberately mirror the adapter's canonical block
 * scanning (`w:document` root, one `w:body`, block order, `w:t`-only text
 * offsets) without importing it, so there is no cycle and no shared mutable
 * state.
 */
import { attribute, children, name, namespace, parseXml, raw, text, WORD_NAMESPACES, type XmlNode } from './xml'
import {
  isAnnotationBlockId, isWordAnnotationAuthor, isWordAnnotationDate, isWordAnnotationSourceId,
  type WordAnnotationAnchor, type WordRevision
} from '../../shared/ooxml-annotations'

/** Every element name that carries a tracked-change identity in WordprocessingML. */
const REVISION_IDENTITY_TAGS = new Set([
  'w:ins', 'w:del', 'w:moveFrom', 'w:moveTo',
  'w:moveFromRangeStart', 'w:moveFromRangeEnd', 'w:moveToRangeStart', 'w:moveToRangeEnd',
  'w:rPrChange', 'w:pPrChange', 'w:tblPrChange', 'w:trPrChange', 'w:tcPrChange', 'w:sectPrChange',
  'w:numberingChange', 'w:cellIns', 'w:cellDel', 'w:cellMerge',
  'w:customXmlInsRangeStart', 'w:customXmlInsRangeEnd',
  'w:customXmlDelRangeStart', 'w:customXmlDelRangeEnd',
  'w:customXmlMoveFromRangeStart', 'w:customXmlMoveFromRangeEnd',
  'w:customXmlMoveToRangeStart', 'w:customXmlMoveToRangeEnd'
])
const CONTAINERS = ['w:body', 'w:tc']

/**
 * Deepest marker nesting this module proves: the tree root is depth 1, so the
 * classic insert-then-delete history is depth 2. Eight levels cover every
 * history Word produces in practice while keeping the proof bounded; anything
 * deeper keeps its current refusal.
 */
export const MAX_WORD_NESTED_REVISION_DEPTH = 8

/** Cheap lazy-dispatch guard; proof and authority still belong to the plan. */
export function hasNestedWordRunRevisions(blocks: readonly XmlNode[]): boolean {
  const visit = (node: XmlNode, insideRevision: boolean): boolean => {
    const tag = name(node)
    const revision = tag === 'w:ins' || tag === 'w:del'
    if (revision && insideRevision) return true
    return children(node).some(child => visit(child, insideRevision || revision))
  }
  return blocks.some(block => visit(block, false))
}

interface DocumentScan {
  blocks: XmlNode[]
  sectionRoots: XmlNode[]
}

/** The adapter's canonical body view: one `w:document` root, one `w:body`, block order. */
function scanDocument(documentXml: string): DocumentScan {
  const parsed = parseXml(documentXml)
  const documents = parsed.children.filter(node => name(node) === 'w:document')
  if (documents.length !== 1) throw new Error('Word annotation import requires exactly one document root')
  const bodies = children(documents[0]).filter(node => name(node) === 'w:body')
  if (bodies.length !== 1) throw new Error('Word annotation import requires exactly one body')
  const blocks = children(bodies[0]).filter(node => (name(node) || node.type === 'comment') && name(node) !== 'w:sectPr')
  if (blocks.length > 10000) throw new Error('Word block limit exceeded')
  const rootName = 'name' in documents[0] ? documents[0].name : ''
  const prefix = rootName.includes(':') ? rootName.split(':')[0] : ''
  const wordNamespace = namespace(documents[0], prefix)
  if (!wordNamespace || !WORD_NAMESPACES.has(wordNamespace)) throw new Error('Unsupported Word document namespace')
  return { blocks, sectionRoots: children(bodies[0]).filter(node => name(node) === 'w:sectPr') }
}

function checkBlockIds(blocks: XmlNode[], blockIds: string[]): void {
  if (!Array.isArray(blockIds) || blockIds.length !== blocks.length ||
      blockIds.some(id => !isAnnotationBlockId(id)) || new Set(blockIds).size !== blockIds.length) {
    throw new Error('Word annotation block identities do not match the document blocks')
  }
}

function descendants(node: XmlNode): XmlNode[] {
  return children(node).flatMap(child => [child, ...descendants(child)])
}

/** Character offset of `target` within the block's concatenated `w:t` text. */
function textOffset(block: XmlNode, target: XmlNode): number {
  let offset = 0
  let found = false
  const walk = (node: XmlNode): void => {
    if (found) return
    if (node === target) { found = true; return }
    if (name(node) === 'w:t') { offset += text(node).length; return }
    for (const child of children(node)) walk(child)
  }
  walk(block)
  if (!found) throw new Error('Word annotation anchor target is outside its block')
  return offset
}

/** Concatenated text of every `tag` descendant of `node`. */
function textLength(node: XmlNode, tag: string): number {
  let length = 0
  const walk = (current: XmlNode): void => {
    if (name(current) === tag) { length += text(current).length; return }
    for (const child of children(current)) walk(child)
  }
  for (const child of children(node)) walk(child)
  return length
}

interface Metadata {
  author: string | null
  date: string | null
}

/** Validated author/date metadata, or `null` when the source metadata is unusable. */
function metadata(node: XmlNode): Metadata | null {
  const author = attribute(node, 'author') ?? null
  const date = attribute(node, 'date') ?? null
  if (author !== null && !isWordAnnotationAuthor(author)) return null
  if (date !== null && !isWordAnnotationDate(date)) return null
  return { author, date }
}

/** One proven marker of a nested revision history tree. */
interface ProvenMarker extends Metadata {
  node: XmlNode
  sourceId: string
  kind: 'insert' | 'delete'
  blockIndex: number
  start: number
  end: number
  children: ProvenMarker[]
}

/**
 * One plain run of a tracked change: `w:rPr` (with no revision record inside)
 * plus text elements of exactly `textTag`. A run carrying no text at all is
 * plain, mirroring the adapter's run-level scan.
 */
function plainRun(run: XmlNode, textTag: 'w:t' | 'w:delText'): boolean {
  for (const child of children(run)) {
    if (child.type === 'text') {
      if (child.data.trim()) return false
      continue
    }
    const tag = name(child)
    if (tag === 'w:rPr') {
      if (descendants(child).some(record => REVISION_IDENTITY_TAGS.has(name(record)))) return false
      continue
    }
    if (tag === textTag) {
      if (children(child).some(piece => piece.type !== 'text')) return false
      continue
    }
    return false
  }
  return true
}

/** Every identity-carrying element in the scanned scopes, in document order. */
function identityCounts(scan: DocumentScan): Map<string, number> {
  const counts = new Map<string, number>()
  for (const scope of [...scan.blocks, ...scan.sectionRoots]) {
    for (const node of descendants(scope)) {
      if (!REVISION_IDENTITY_TAGS.has(name(node))) continue
      const id = attribute(node, 'id')
      if (id === undefined) continue
      counts.set(id, (counts.get(id) ?? 0) + 1)
    }
  }
  return counts
}

/**
 * Prove one marker and, recursively, its nested markers. `inDeleted` is the
 * deleted context: true when any ancestor marker (or this marker) is a
 * `w:del`, which fixes the text tag (`w:delText`) and the anchor length of
 * everything underneath. Returns `null` when anything is unproven.
 */
function provenMarker(
  node: XmlNode, block: XmlNode, blockIndex: number, counts: Map<string, number>,
  depth: number, inDeleted: boolean
): ProvenMarker | null {
  const tag = name(node)
  const kind = tag === 'w:ins' ? 'insert' : tag === 'w:del' ? 'delete' : null
  if (!kind || depth > MAX_WORD_NESTED_REVISION_DEPTH) return null
  const sourceId = attribute(node, 'id')
  if (!sourceId || !isWordAnnotationSourceId(sourceId) || counts.get(sourceId) !== 1) return null
  const meta = metadata(node)
  if (!meta) return null
  const deleted = inDeleted || kind === 'delete'
  const textTag = deleted ? 'w:delText' : 'w:t'
  const nested: ProvenMarker[] = []
  for (const child of children(node)) {
    if (child.type === 'text') {
      if (child.data.trim()) return null
      continue
    }
    if (name(child) === 'w:r') {
      if (!plainRun(child, textTag)) return null
      continue
    }
    if (['w:ins', 'w:del'].includes(name(child))) {
      const marker = provenMarker(child, block, blockIndex, counts, depth + 1, deleted)
      if (!marker) return null
      nested.push(marker)
      continue
    }
    return null
  }
  // Empty markers are proven (see the module header): a decision that
  // empties a nested marker must leave the rest of its tree provable, so
  // emptiness can never be the reason a marker stops being decidable.
  if (new Set(nested.map(child => child.sourceId)).size !== nested.length) return null
  const start = textOffset(block, node)
  return { node, sourceId, kind, author: meta.author, date: meta.date, blockIndex,
    start, end: start + textLength(node, textTag), children: nested }
}

interface Proof extends DocumentScan {
  /** Proven history trees (roots in document order), each at least two markers deep. */
  trees: ProvenMarker[]
}

/** Prove every nested revision history tree in the scanned body. */
function proof(documentXml: string): Proof {
  const scan = scanDocument(documentXml)
  const counts = identityCounts(scan)
  const trees: ProvenMarker[] = []
  scan.blocks.forEach((block, blockIndex) => {
    for (const node of descendants(block)) {
      if (!['w:ins', 'w:del'].includes(name(node))) continue
      // A tree root is never nested inside another revision record (nested
      // markers are proven from their root) and sits in a body or cell
      // paragraph, never in a property container.
      let nestedInRevision = false
      for (let ancestor = node.parent as XmlNode | null; ancestor; ancestor = ancestor.parent as XmlNode | null) {
        if (REVISION_IDENTITY_TAGS.has(name(ancestor))) { nestedInRevision = true; break }
      }
      if (nestedInRevision) continue
      const paragraph = node.parent as XmlNode | undefined
      if (!paragraph || name(paragraph) !== 'w:p') continue
      const container = paragraph.parent as XmlNode | undefined
      if (!container || !CONTAINERS.includes(name(container))) continue
      const marker = provenMarker(node, block, blockIndex, counts, 1, false)
      if (!marker || !marker.children.length) continue
      trees.push(marker)
    }
  })
  return { ...scan, trees }
}

/** The actions left resolvable while a marker's nested markers are pending. */
function restrictedActions(marker: ProvenMarker): Array<'accept' | 'reject'> | null {
  if (!marker.children.length) return null
  // Accepting an insertion or rejecting a deletion keeps the marker's content
  // (and every pending child decision) verbatim; the other direction would
  // destroy the children's records, so it is refused until they resolve.
  return marker.kind === 'insert' ? ['accept'] : ['reject']
}

function flattenTree(marker: ProvenMarker): ProvenMarker[] {
  return [marker, ...marker.children.flatMap(flattenTree)]
}

/** One proven marker of a nested history, as a catalog-facing tree node. */
export interface WordNestedRevisionNode {
  sourceId: string
  kind: 'insert' | 'delete'
  author: string | null
  date: string | null
  anchor: WordAnnotationAnchor
  /** Resolvable actions while nested markers are pending; absent means both. */
  actions?: Array<'accept' | 'reject'>
  children: WordNestedRevisionNode[]
}

/** The proven nested revision history trees of one document, in document order. */
export function proveWordNestedRevisionHistories(documentXml: string, blockIds: string[]): WordNestedRevisionNode[] {
  const { blocks, trees } = proof(documentXml)
  checkBlockIds(blocks, blockIds)
  const expose = (marker: ProvenMarker): WordNestedRevisionNode => ({
    sourceId: marker.sourceId, kind: marker.kind, author: marker.author, date: marker.date,
    anchor: { blockId: blockIds[marker.blockIndex], start: marker.start, end: marker.end },
    ...(restrictedActions(marker) ? { actions: restrictedActions(marker)! } : {}),
    children: marker.children.map(expose)
  })
  return trees.map(expose)
}

/** One proven classic insert-then-delete history with its captured source identities. */
export interface WordNestedInsertionHistory {
  insertion: { sourceId: string; author: string | null; date: string | null; anchor: WordAnnotationAnchor }
  /** Actions the insertion resolves while its nested deletions are pending. */
  actions: Array<'accept' | 'reject'>
  deletions: Array<{ sourceId: string; author: string | null; date: string | null; anchor: WordAnnotationAnchor }>
}

/**
 * The proven classic histories of one document (an insertion whose nested
 * markers are all direct leaf deletions), anchored to its canonical block
 * identities. Deeper or reversed trees are reported by
 * `proveWordNestedRevisionHistories` instead.
 */
export function proveWordNestedInsertionHistories(documentXml: string, blockIds: string[]): WordNestedInsertionHistory[] {
  const { blocks, trees } = proof(documentXml)
  checkBlockIds(blocks, blockIds)
  return trees
    .filter(tree => tree.kind === 'insert' &&
      tree.children.every(child => child.kind === 'delete' && !child.children.length))
    .map(tree => ({
      insertion: { sourceId: tree.sourceId, author: tree.author, date: tree.date,
        anchor: { blockId: blockIds[tree.blockIndex], start: tree.start, end: tree.end } },
      // Rejecting the insertion would drop the pending deletions' records with
      // it, so only acceptance is proven while they stand.
      actions: ['accept'] as Array<'accept' | 'reject'>,
      deletions: tree.children.map(deletion => ({ sourceId: deletion.sourceId, author: deletion.author,
        date: deletion.date, anchor: { blockId: blockIds[tree.blockIndex], start: deletion.start, end: deletion.end } }))
    }))
}

export interface WordNestedInsertionPlan {
  /**
   * Proven identities (of either kind) whose resolvable actions are
   * restricted while their nested markers are pending: insertions resolve
   * `['accept']`, deletions resolve `['reject']`. The name is historical.
   */
  insertionActions: Map<string, Array<'accept' | 'reject'>>
  /** Every non-root proven identity a catalog scan must tolerate inside its ancestors. */
  nestedMarkerIds: Set<string>
  /** Proven tree roots: the markers a catalog scan classifies itself. */
  rootMarkerIds: Set<string>
}

/**
 * The narrow wiring plan for the catalog scan and the resolution entry point:
 * tolerate exactly the proven nested markers, and restrict exactly the proven
 * markers that still own pending children. Everything else keeps its current
 * refusal.
 */
export function wordNestedInsertionPlan(documentXml: string): WordNestedInsertionPlan {
  const insertionActions = new Map<string, Array<'accept' | 'reject'>>()
  const nestedMarkerIds = new Set<string>()
  const rootMarkerIds = new Set<string>()
  for (const tree of proof(documentXml).trees) {
    rootMarkerIds.add(tree.sourceId)
    for (const marker of flattenTree(tree)) {
      if (marker !== tree) nestedMarkerIds.add(marker.sourceId)
      const actions = restrictedActions(marker)
      if (actions) insertionActions.set(marker.sourceId, actions)
    }
  }
  return { insertionActions, nestedMarkerIds, rootMarkerIds }
}

/**
 * The proven histories as catalog records: every marker of every tree, roots
 * in document order and each tree in pre-order (a marker before its nested
 * markers). `resolvableActions` is present only on markers still restricted
 * by pending children.
 */
export function wordNestedInsertionHistoryRevisions(documentXml: string, blockIds: string[]): WordRevision[] {
  const { blocks, trees } = proof(documentXml)
  checkBlockIds(blocks, blockIds)
  const revisions: WordRevision[] = []
  for (const tree of trees) {
    for (const marker of flattenTree(tree)) {
      const blockId = blockIds[marker.blockIndex]
      const actions = restrictedActions(marker)
      revisions.push({
        id: `revision-${marker.sourceId}`, sourceId: marker.sourceId, kind: marker.kind,
        author: marker.author, date: marker.date, state: 'pending',
        anchors: [{ blockId, start: marker.start, end: marker.end }],
        ...(actions ? { resolvableActions: actions } : {})
      })
    }
  }
  return revisions
}

/** A source range to replace; `end` is the last replaced index (inclusive). */
interface Edit { start: number; end: number; value: string }

function applyEdits(xml: string, edits: Edit[]): string {
  let result = xml
  for (const edit of edits.sort((a, b) => b.start - a.start)) {
    result = result.slice(0, edit.start) + edit.value + result.slice(edit.end + 1)
  }
  return result
}

/** End of the start tag: the first `>` outside quoted attribute values. */
function startTagEnd(rawXml: string): number {
  let quote: string | null = null
  for (let index = 0; index < rawXml.length; index++) {
    const ch = rawXml[index]
    if (quote) { if (ch === quote) quote = null; continue }
    if (ch === '"' || ch === "'") { quote = ch; continue }
    if (ch === '>') return index
  }
  return -1
}

/** Raw source name (`q:ins` in a Strict document), used for exact byte work. */
function sourceName(node: XmlNode): string {
  return 'name' in node ? node.name : ''
}

/** The byte range a marker owns and the verbatim bytes between its tags. */
function markerRange(xml: string, node: XmlNode): { start: number; end: number; innerStart: number; innerEnd: number } {
  const nodeRaw = raw(xml, node)
  const openEnd = startTagEnd(nodeRaw)
  if (openEnd === -1) throw new Error('Word revision range unavailable')
  // A self-closing marker (`<w:del/>`, optionally spaced) owns no inner bytes:
  // unwrapping it yields the empty string, removing it drops its whole range.
  if (/\/\s*>$/.test(nodeRaw)) {
    const inner = node.startIndex! + openEnd + 1
    return { start: node.startIndex!, end: node.endIndex!, innerStart: inner, innerEnd: inner }
  }
  const closeTag = `</${sourceName(node)}>`
  if (!nodeRaw.endsWith(closeTag)) throw new Error('Word revision range unavailable')
  const innerStart = node.startIndex! + openEnd + 1
  const innerEnd = node.endIndex! + 1 - closeTag.length
  if (innerEnd < innerStart) throw new Error('Word revision range unavailable')
  return { start: node.startIndex!, end: node.endIndex!, innerStart, innerEnd }
}

/**
 * Rejected deletion restores original text: the range between the `w:del`
 * tags is kept verbatim, except that each `w:delText` element whose deleted
 * context was exactly this deletion (no other `w:del` between it and the
 * removed marker) is renamed to the matching `w:t` name in the document's own
 * prefix, preserving attributes (`xml:space` included). Text still deleted by
 * a surviving nested `w:del` keeps its `w:delText` name.
 */
function restoredDeletionBytes(
  xml: string, node: XmlNode, innerStart: number, innerEnd: number, underSurvivingDeletion: boolean
): string {
  interface Rename { start: number; end: number; value: string }
  const renames: Rename[] = []
  const walk = (current: XmlNode, underSurviving: boolean): void => {
    for (const child of children(current)) {
      const tag = name(child)
      if (tag === 'w:delText' && !underSurviving) {
        const entryName = sourceName(child)
        const entryRaw = raw(xml, child)
        const textName = entryName.replace(/delText$/, 't')
        if (textName === entryName || !entryRaw.startsWith(`<${entryName}`) || !entryRaw.endsWith(`</${entryName}>`)) {
          throw new Error('Word revision range unavailable')
        }
        const renamed = `<${textName}` +
          entryRaw.slice(1 + entryName.length, entryRaw.length - (entryName.length + 3)) + `</${textName}>`
        renames.push({ start: child.startIndex!, end: child.endIndex! + 1, value: renamed })
      }
      walk(child, underSurviving || tag === 'w:del')
    }
  }
  walk(node, underSurvivingDeletion)
  let inner = xml.slice(innerStart, innerEnd)
  for (const rename of renames.sort((a, b) => b.start - a.start)) {
    inner = inner.slice(0, rename.start - innerStart) + rename.value + inner.slice(rename.end - innerStart)
  }
  return inner
}

/**
 * Apply OOXML accept/reject semantics to one identity of a proven nested
 * revision history, rewriting only the byte range that identity owns.
 * Unknown identities, unproven histories, invalid actions and the destructive
 * directions that would discard still-pending nested markers (rejecting an
 * insertion or accepting a deletion that owns children) refuse with an error
 * and leave the caller's source string untouched.
 */
export function resolveWordNestedInsertionRevision(
  documentXml: string, sourceId: string, action: 'accept' | 'reject'
): string {
  if (action !== 'accept' && action !== 'reject') throw new Error('Invalid Word revision action')
  if (!isWordAnnotationSourceId(sourceId)) throw new Error('Invalid Word revision identity')
  const marker = proof(documentXml).trees.flatMap(flattenTree)
    .find(entry => entry.sourceId === sourceId)
  if (!marker) throw new Error('Nested Word insertion history is not proven for this identity')
  const range = markerRange(documentXml, marker.node)
  if (marker.kind === 'insert' ? action === 'accept' : action === 'reject') {
    // Keep the content, drop only the marker's own tags; a rejected deletion
    // additionally restores visibility of the text it alone had deleted.
    // A deletion rejected inside a surviving deletion restores no
    // visibility: its text stays w:delText under the surviving ancestor.
    let underSurvivingDeletion = false
    for (let ancestor = marker.node.parent as XmlNode | null; ancestor; ancestor = ancestor.parent as XmlNode | null) {
      if (name(ancestor) === 'w:del') { underSurvivingDeletion = true; break }
    }
    const inner = marker.kind === 'delete'
      ? restoredDeletionBytes(documentXml, marker.node, range.innerStart, range.innerEnd, underSurvivingDeletion)
      : documentXml.slice(range.innerStart, range.innerEnd)
    return applyEdits(documentXml, [{ start: range.start, end: range.end, value: inner }])
  }
  // The destructive direction removes the marker's whole range; with pending
  // children that would silently consume their undecided records.
  if (marker.children.length) {
    throw new Error(marker.kind === 'insert'
      ? 'Word insertion rejection would discard its pending nested revisions and is preserved read-only'
      : 'Word deletion acceptance would discard its pending nested revisions and is preserved read-only')
  }
  return applyEdits(documentXml, [{ start: range.start, end: range.end, value: '' }])
}
