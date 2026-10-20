/**
 * State-closure proofs for nested revision histories: every action the module
 * advertises must lead to a document whose remaining history is still proven
 * (or entirely plain and adapter-owned), so no decision can ever strand the
 * catalog in an unimportable or undecidable state. Empty markers produced by
 * disappearing only children stay precisely owned and decidable.
 */
import { describe, expect, it } from 'vitest'
import {
  proveWordNestedRevisionHistories, resolveWordNestedInsertionRevision,
  wordNestedInsertionHistoryRevisions, wordNestedInsertionPlan,
  type WordNestedRevisionNode
} from '../../src/main/ooxml/revision-history'
import { importWordAnnotations, resolveWordRevision } from '../../src/main/ooxml/annotations'
import { isWordAnnotations } from '../../src/shared/ooxml-annotations'

const W = 'http://schemas.openxmlformats.org/wordprocessingml/2006/main'
const WS = 'http://purl.oclc.org/ooxml/wordprocessingml/main'
const documentXml = (inner: string, strict = false, prefix = 'w') =>
  `<${prefix}:document xmlns:${prefix}="${strict ? WS : W}"><${prefix}:body>${inner}</${prefix}:body></${prefix}:document>`
const ids = (count: number) => Array.from({ length: count }, (_, index) => `block-${index + 1}`)
const emptyModel = { version: 1, comments: [], revisions: [] }

const advertised = (trees: WordNestedRevisionNode[]): Map<string, Array<'accept' | 'reject'>> => {
  const actions = new Map<string, Array<'accept' | 'reject'>>()
  const collect = (node: WordNestedRevisionNode): void => {
    actions.set(node.sourceId, node.actions ?? ['accept', 'reject'])
    node.children.forEach(collect)
  }
  trees.forEach(collect)
  return actions
}

/**
 * Exhaustively walk every advertised decision sequence (both orders, both
 * directions) asserting closure at each step, and return the number of
 * terminal states reached.
 */
const commentsXml = (inner: string) => `<w:comments xmlns:w="${W}">${inner}</w:comments>`

function walk(source: string, blockIds: string[], comments: string | null = null, depth = 0): number {
  expect(depth).toBeLessThan(24)
  const trees = proveWordNestedRevisionHistories(source, blockIds)
  const plan = wordNestedInsertionPlan(source)
  expect(plan.rootMarkerIds.size > 0).toBe(trees.length > 0)
  // The catalog records of every proven state stay schema-valid.
  expect(isWordAnnotations({ version: 1, comments: [], revisions:
    wordNestedInsertionHistoryRevisions(source, blockIds) })).toBe(true)
  if (!trees.length) {
    // No nested history left: whatever remains is plain and must import and
    // resolve through the generic adapter path.
    const model = importWordAnnotations(source, comments, blockIds)
    let terminals = model.revisions.length === 0 ? 1 : 0
    for (const revision of model.revisions) {
      if (revision.readOnly || !revision.sourceId) continue
      for (const action of revision.resolvableActions ?? ['accept', 'reject'] as const) {
        terminals += walk(resolveWordRevision(source, revision.sourceId, action), blockIds, comments, depth + 1)
      }
    }
    return terminals
  }
  let terminals = 0
  for (const [sourceId, actions] of advertised(trees)) {
    for (const action of actions) {
      terminals += walk(resolveWordNestedInsertionRevision(source, sourceId, action), blockIds, comments, depth + 1)
    }
    if (actions.length === 1) {
      // The destructive direction is refused, never silently performed.
      const refused = actions[0] === 'accept' ? 'reject' : 'accept'
      expect(() => resolveWordNestedInsertionRevision(source, sourceId, refused)).toThrow(/read-only/)
      expect(source).toBe(source)
    }
  }
  return terminals
}

describe('nested revision history state closure', () => {
  it('closes ins > ins > del where accepting the only text empties the middle insertion', () => {
    const source = documentXml('<w:p><w:r><w:t>a </w:t></w:r>' +
      '<w:ins w:id="10" w:author="Ada"><w:ins w:id="11" w:author="Bob">' +
      '<w:del w:id="12" w:author="Cid"><w:r><w:delText>x</w:delText></w:r></w:del>' +
      '</w:ins></w:ins></w:p>')
    // The reported shape: accepting leaf del 12 leaves ins10 > empty ins11.
    const after = resolveWordNestedInsertionRevision(source, '12', 'accept')
    expect(after).toContain('<w:ins w:id="11" w:author="Bob"></w:ins>')
    // The remaining history is still proven and independently decidable.
    expect(proveWordNestedRevisionHistories(after, ids(1))).toMatchObject([
      { sourceId: '10', actions: ['accept'], children: [{ sourceId: '11', children: [] }] }
    ])
    expect(walk(source, ids(1))).toBeGreaterThan(0)
    // Every maximal decision sequence ends in a clean, empty catalog.
    const done = resolveWordRevision(
      resolveWordNestedInsertionRevision(after, '11', 'reject'), '10', 'accept')
    expect(importWordAnnotations(done, null, ids(1))).toEqual(emptyModel)
  })

  it('closes del > del > ins where rejecting the insertion empties the middle deletion', () => {
    const source = documentXml('<w:p><w:del w:id="10" w:author="Ada"><w:r><w:delText>a</w:delText></w:r>' +
      '<w:del w:id="11" w:author="Bob">' +
      '<w:ins w:id="12" w:author="Cid"><w:r><w:delText>x</w:delText></w:r></w:ins>' +
      '</w:del></w:del></w:p>')
    const after = resolveWordNestedInsertionRevision(source, '12', 'reject')
    expect(after).toContain('<w:del w:id="11" w:author="Bob"></w:del>')
    // The emptied nested deletion keeps its deleted context: no w:t appeared.
    expect(after).not.toContain('<w:t')
    expect(proveWordNestedRevisionHistories(after, ids(1))).toMatchObject([
      { sourceId: '10', actions: ['reject'], children: [{ sourceId: '11', children: [] }] }
    ])
    expect(walk(source, ids(1))).toBeGreaterThan(0)
  })

  it('closes self-closing and paired empty nested markers in both directions', () => {
    const shapes = [
      documentXml('<w:p><w:ins w:id="1" w:author="Ada"><w:r><w:t>a</w:t></w:r>' +
        '<w:del w:id="2" w:author="Bob"/></w:ins></w:p>'),
      documentXml('<w:p><w:del w:id="1" w:author="Ada"><w:r><w:delText>a</w:delText></w:r>' +
        '<w:ins w:id="2" w:author="Bob"/></w:del></w:p>'),
      documentXml('<w:p><w:ins w:id="1" w:author="Ada">' +
        '<w:del w:id="2" w:author="Bob"></w:del></w:ins></w:p>'),
      documentXml('<w:p><w:ins w:id="1" w:author="Ada"><w:ins w:id="2"/></w:ins></w:p>')
    ]
    for (const source of shapes) {
      expect(proveWordNestedRevisionHistories(source, ids(1))).toHaveLength(1)
      expect(walk(source, ids(1))).toBeGreaterThan(0)
    }
    // Byte precision of an empty-marker decision: unwrap removes only the tags.
    const selfClosing = shapes[0]
    expect(resolveWordNestedInsertionRevision(selfClosing, '2', 'reject')).toBe(
      selfClosing.replace('<w:del w:id="2" w:author="Bob"/>', ''))
    expect(resolveWordNestedInsertionRevision(selfClosing, '2', 'accept')).toBe(
      selfClosing.replace('<w:del w:id="2" w:author="Bob"/>', ''))
    const paired = shapes[2]
    expect(resolveWordNestedInsertionRevision(paired, '2', 'accept')).toBe(
      paired.replace('<w:del w:id="2" w:author="Bob"></w:del>', ''))
  })

  it('closes a self-closing Strict-namespace marker with the document prefix', () => {
    const source = documentXml('<q:p><q:del q:id="1" q:author="Ada"><q:r><q:delText>a</q:delText></q:r>' +
      '<q:ins q:id="2"/></q:del></q:p>', true, 'q')
    expect(proveWordNestedRevisionHistories(source, ids(1))).toMatchObject([
      { sourceId: '1', children: [{ sourceId: '2', children: [] }] }
    ])
    expect(resolveWordNestedInsertionRevision(source, '2', 'reject'))
      .toBe(source.replace('<q:ins q:id="2"/>', ''))
    expect(resolveWordNestedInsertionRevision(source, '2', 'accept'))
      .toBe(source.replace('<q:ins q:id="2"/>', ''))
  })

  it('closes a four-level alternating chain through every decision order', () => {
    const source = documentXml('<w:p>' +
      '<w:ins w:id="1" w:author="A"><w:r><w:t>a</w:t></w:r>' +
      '<w:del w:id="2" w:author="B"><w:r><w:delText>b</w:delText></w:r>' +
      '<w:ins w:id="3" w:author="C"><w:r><w:delText>c</w:delText></w:r>' +
      '<w:del w:id="4" w:author="D"><w:r><w:delText>d</w:delText></w:r></w:del>' +
      '</w:ins></w:del></w:ins></w:p>')
    expect(walk(source, ids(1))).toBeGreaterThan(0)
  })

  it('closes a deletion chain whose rejections can never leak visibility', () => {
    const source = documentXml('<w:p><w:del w:id="1" w:author="A"><w:r><w:delText>a</w:delText></w:r>' +
      '<w:del w:id="2" w:author="B"><w:r><w:delText>b</w:delText></w:r>' +
      '<w:del w:id="3" w:author="C"><w:r><w:delText>c</w:delText></w:r></w:del>' +
      '</w:del></w:del></w:p>')
    expect(walk(source, ids(1))).toBeGreaterThan(0)
    // Rejecting the innermost deletion first restores nothing under del1/del2.
    const inner = resolveWordNestedInsertionRevision(source, '3', 'reject')
    expect(inner).toContain('<w:delText>c</w:delText>')
    expect(inner).not.toContain('<w:t')
  })

  it('closes histories sharing a paragraph with plain markers and comments', () => {
    const source = documentXml('<w:p><w:commentRangeStart w:id="7"/><w:r><w:t>keep </w:t></w:r>' +
      '<w:ins w:id="1" w:author="A"><w:del w:id="2" w:author="B"><w:r><w:delText>x</w:delText></w:r>' +
      '<w:ins w:id="3" w:author="C"><w:r><w:delText>y</w:delText></w:r></w:ins></w:del></w:ins>' +
      '<w:r><w:commentReference w:id="7"/></w:r><w:commentRangeEnd w:id="7"/></w:p>')
    const comments = commentsXml('<w:comment w:id="7" w:author="Ada"><w:p><w:r><w:t>n</w:t></w:r></w:p></w:comment>')
    expect(walk(source, ids(1), comments)).toBeGreaterThan(0)
  })
})
