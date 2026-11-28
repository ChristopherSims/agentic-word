import { describe, expect, it } from 'vitest'
import { getSchema } from '@tiptap/core'
import type { Node as PmNode } from '@tiptap/pm/model'
import StarterKit from '../../src/shared/editor-starter-kit'
import TextAlign from '@tiptap/extension-text-align'
import { TextSelection } from '@tiptap/pm/state'
import { WordSourceReferences } from '../../src/shared/word-fidelity'
import { Citation, InlinePageBreak, WordTab } from '../../src/shared/canonical-schema'
import { canAuthorNativeBodyTab } from '../../src/renderer/utils/native-body-tab-authoring'
import { planWordBodyTab, resolveWordBodyTabStops } from '../../src/renderer/utils/word-body-tab-layout'

// Policy tests only; source proof and measured geometry are covered by their
// own suites. Real canonical inline atoms (wordTab, inlinePageBreak, citation)
// are registered so count/replacement/refusal behavior matches production.
const schema = getSchema([
  StarterKit, TextAlign.configure({ types: ['paragraph', 'heading'] }), WordSourceReferences,
  WordTab, InlinePageBreak, Citation
])
type Stop = { position: number; alignment: string; leader?: string }
const leftStops: Stop[] = [{ position: 1440, alignment: 'left' }, { position: 2880, alignment: 'left' }]
const rightStops: Stop[] = [{ position: 1440, alignment: 'right' }, { position: 2880, alignment: 'right' }]
const centerStops: Stop[] = [{ position: 1440, alignment: 'center' }, { position: 2880, alignment: 'center' }]
// One paragraph carrying all three provable kinds at once.
const allKinds: Stop[] = [
  { position: 1440, alignment: 'left' },
  { position: 2160, alignment: 'center' },
  { position: 2880, alignment: 'right' }
]
const doc = (
  stopSet: Stop[],
  attrs: Record<string, unknown> = {},
  children?: PmNode[],
  root: Record<string, unknown> = {}
) => schema.nodes.doc.create(root, schema.nodes.paragraph.create(
  { wordParagraphFormat: { version: 1, tabs: stopSet }, ...attrs },
  children ?? [schema.text('Body')]
))
const allowed = (model = doc(allKinds), from = 2, to = from) =>
  canAuthorNativeBodyTab(TextSelection.create(model, from, to))

describe('bounded native body-tab authoring policy: mixed explicit left/right/center stops', () => {
  it('allows one paragraph mixing left, center and right stops in any order', () => {
    expect(allowed(doc(allKinds))).toBe(true)
    expect(allowed(doc([
      { position: 1440, alignment: 'right' },
      { position: 2160, alignment: 'left' },
      { position: 2880, alignment: 'center' }
    ]))).toBe(true)
    expect(allowed(doc(allKinds), 2, 3)).toBe(true)
  })

  it.each([
    { label: 'left then right', tabs: [leftStops[0], rightStops[1]] },
    { label: 'right then left', tabs: [rightStops[0], leftStops[1]] },
    { label: 'left then center', tabs: [leftStops[0], centerStops[1]] },
    { label: 'center then left', tabs: [centerStops[0], leftStops[1]] },
    { label: 'right then center', tabs: [rightStops[0], centerStops[1]] },
    { label: 'center then right', tabs: [centerStops[0], rightStops[1]] }
  ])('allows every two-kind mixture ($label)', ({ tabs }) => {
    expect(allowed(doc(tabs))).toBe(true)
  })

  it('keeps every uniform stop set allowed (old uniforms unchanged)', () => {
    for (const uniform of [
      [{ position: 1440, alignment: 'left' }],
      leftStops,
      [{ position: 1440, alignment: 'right' }],
      rightStops,
      [{ position: 1440, alignment: 'center' }],
      centerStops
    ] as Stop[][]) expect(allowed(doc(uniform))).toBe(true)
  })

  it.each([
    { label: 'left then decimal', tabs: [leftStops[0], { position: 2880, alignment: 'decimal' }] },
    { label: 'decimal then center', tabs: [{ position: 1440, alignment: 'decimal' }, centerStops[1]] },
    { label: 'right then bar', tabs: [rightStops[0], { position: 2880, alignment: 'bar' }] },
    { label: 'bar then left', tabs: [{ position: 1440, alignment: 'bar' }, leftStops[1]] },
    { label: 'center then unproven clear leader', tabs: [centerStops[0], { position: 2880, alignment: 'clear', leader: 'dot' }] },
    { label: 'unproven clear leader then right', tabs: [{ position: 1440, alignment: 'clear', leader: 'dot' }, rightStops[1]] },
    { label: 'left, center then unproven clear leader', tabs: [allKinds[0], allKinds[1], { position: 2880, alignment: 'clear', leader: 'dot' }] },
    { label: 'left, decimal then center', tabs: [allKinds[0], { position: 2160, alignment: 'decimal' }, allKinds[2]] },
    { label: 'unknown kind', tabs: [{ position: 1440, alignment: 'start' }] },
    { label: 'left then unknown kind', tabs: [allKinds[0], { position: 2880, alignment: 'start' }] }
  ])('still refuses known/unknown mixtures ($label)', ({ tabs }) => {
    expect(allowed(doc(tabs))).toBe(false)
  })

  it.each(['unproven', 'wave'])('still refuses a leader on any kind in a mixed set: %s', leader => {
    expect(allowed(doc([{ position: 1440, alignment: 'left', leader }, { position: 2880, alignment: 'center' }]))).toBe(false)
    expect(allowed(doc([{ position: 1440, alignment: 'left' }, { position: 2880, alignment: 'right', leader }]))).toBe(false)
    expect(allowed(doc([centerStops[0], { position: 2880, alignment: 'left', leader }]))).toBe(false)
  })

  it.each(['hyphen', 'middleDot'])('now allows a patterned %s leader on any kind in a mixed set', leader => {
    expect(allowed(doc([{ position: 1440, alignment: 'left', leader }, { position: 2880, alignment: 'center' }]))).toBe(true)
    expect(allowed(doc([{ position: 1440, alignment: 'right' }, { position: 2880, alignment: 'center', leader }]))).toBe(true)
    expect(allowed(doc([
      { position: 1440, alignment: 'center', leader },
      { position: 2160, alignment: 'left', leader: 'dot' },
      { position: 2880, alignment: 'right', leader: 'none' }
    ]))).toBe(true)
  })

  it('allows dot and no-leader stops to mix on any provable kind', () => {
    expect(allowed(doc([
      { position: 1440, alignment: 'left', leader: 'dot' },
      { position: 2160, alignment: 'center', leader: 'none' },
      { position: 2880, alignment: 'right' }
    ]))).toBe(true)
    expect(allowed(doc([
      { position: 1440, alignment: 'left' },
      { position: 2160, alignment: 'center', leader: 'dot' },
      { position: 2880, alignment: 'right', leader: 'dot' }
    ]))).toBe(true)
    expect(allowed(doc([
      { position: 1440, alignment: 'right', leader: 'dot' },
      { position: 2880, alignment: 'left', leader: 'none' }
    ]))).toBe(true)
    // A proven kind carrying an unproven leader still refuses the whole set.
    expect(allowed(doc([
      { position: 1440, alignment: 'left', leader: 'dot' },
      { position: 2880, alignment: 'center', leader: 'unproven' }
    ]))).toBe(false)
    expect(allowed(doc([
      { position: 1440, alignment: 'left', leader: 'dot' },
      { position: 2880, alignment: 'decimal' }
    ]))).toBe(false)
  })

  it('refuses missing, default and zero explicit stops in mixed sets', () => {
    expect(allowed(doc([], { wordParagraphFormat: { version: 1 } }))).toBe(false)
    expect(allowed(doc([], { wordParagraphFormat: null }))).toBe(false)
    expect(allowed(doc([{ position: 0, alignment: 'left' }, { position: 1440, alignment: 'center' }]))).toBe(false)
  })

  it('refuses duplicate or out-of-order mixed positions', () => {
    expect(allowed(doc([
      { position: 2880, alignment: 'center' }, { position: 1440, alignment: 'left' }
    ]))).toBe(false)
    expect(allowed(doc([
      { position: 1440, alignment: 'left' }, { position: 1440, alignment: 'right' }
    ]))).toBe(false)
    expect(allowed(doc([allKinds[2], allKinds[1], allKinds[0]]))).toBe(false)
  })

  it('bounds the resulting tab count for mixed sets and permits replacement of a selected atom', () => {
    const saturated = doc(allKinds, {}, [
      schema.text('A'), schema.nodes.wordTab.create(), schema.text('B'),
      schema.nodes.wordTab.create(), schema.text('C'), schema.nodes.wordTab.create()
    ])
    expect(allowed(saturated)).toBe(false)
    expect(allowed(saturated, 2, 3)).toBe(true)
    const single = doc([leftStops[0]], {}, [schema.text('A'), schema.nodes.wordTab.create()])
    expect(allowed(single)).toBe(false)
    expect(allowed(single, 2, 3)).toBe(true)
  })

  it('holds the max-32 resulting-tab ceiling for mixed stop sets', () => {
    const kinds = ['left', 'center', 'right']
    const manyStops: Stop[] = Array.from({ length: 33 }, (_, index) => ({
      position: (index + 1) * 100, alignment: kinds[index % 3]
    }))
    const under = doc(manyStops, {}, Array.from({ length: 31 }, () => schema.nodes.wordTab.create()))
    expect(allowed(under)).toBe(true)
    const atLimit = doc(manyStops, {}, Array.from({ length: 32 }, () => schema.nodes.wordTab.create()))
    expect(allowed(atLimit)).toBe(false)
  })

  it.each(['center', 'right', 'justify'])('still refuses paragraph textAlign %s with mixed stops', textAlign => {
    expect(allowed(doc(allKinds, { textAlign }))).toBe(false)
  })

  it.each(['wordNumbering', 'wordNumberingLabel'])('still refuses %s with mixed stops', attr => {
    expect(allowed(doc(allKinds, { [attr]: attr === 'wordNumbering' ? { numId: 1 } : '1.' }))).toBe(false)
  })

  it.each([{ bidi: true }, { left: 720 }, { right: 720 }, { firstLine: 360 }, { hanging: 360 }])(
    'still refuses unmodeled paragraph placement with mixed stops %o', flags => {
      expect(allowed(doc(allKinds, { wordParagraphFormat: { version: 1, tabs: allKinds, ...flags } }))).toBe(false)
    })

  it('still refuses columned, nested and mixed-object paragraphs with mixed stops', () => {
    expect(allowed(doc(allKinds, {}, undefined, { wordSections: { sections: [{ columns: { count: 2 } }] } }))).toBe(false)
    const nested = schema.nodes.doc.create(null, schema.nodes.blockquote.create(null, doc(allKinds).firstChild))
    expect(allowed(nested, 3)).toBe(false)
    expect(allowed(doc(allKinds, {}, [schema.text('A'), schema.nodes.citation.create({ sourceId: 'src-1' })]))).toBe(false)
    expect(allowed(doc(allKinds, {}, [schema.text('A'), schema.nodes.inlinePageBreak.create()]))).toBe(false)
    expect(allowed(doc(allKinds, {}, [schema.text('A'), schema.nodes.hardBreak.create()]))).toBe(false)
  })

  it('still refuses unresolved styles without a source-proven atom and keeps the atom exception', () => {
    const atom = [schema.text('A'), schema.nodes.wordTab.create()]
    expect(allowed(doc(allKinds, {}, undefined, { wordStyles: {} }))).toBe(false)
    expect(allowed(doc(allKinds, { wordStyleId: 'Normal' }))).toBe(false)
    expect(allowed(doc(allKinds, {}, undefined, { wordStyleAssets: {} }))).toBe(false)
    expect(allowed(doc(allKinds, {}, atom, { wordStyles: {} }))).toBe(true)
    expect(allowed(doc(allKinds, { wordStyleId: 'Normal' }, atom))).toBe(true)
    expect(allowed(doc(allKinds, {}, atom, { wordStyleAssets: {} }))).toBe(true)
  })

  it('reports eligibility without claiming layout or source authority for mixed stops', () => {
    // Text length/position is not part of this policy: the first forward stop
    // can force an overlap, a right-stop overflow or a wrap, and the
    // measured/source guards refuse that independently, so eligibility stays
    // true and the toolbar stays reachable.
    const overflowing = doc(allKinds, {}, [schema.text('x'.repeat(400))])
    expect(allowed(overflowing)).toBe(true)
    expect(allowed(overflowing, 400, 400)).toBe(true)
    // The measured stop resolver reports one proven alignment per paragraph, so
    // a mixture it has not proven refuses to lay out rather than guessing a
    // stop kind per stop.
    expect(resolveWordBodyTabStops({ version: 1, tabs: allKinds }).ok).toBe(false)
    // An advance already past the last explicit stop has no forward stop left;
    // the planner refuses rather than overlapping or wrapping the segment.
    expect(planWordBodyTab([96, 144, 192], 200, 624)).toBeNull()
    expect(planWordBodyTab([96, 144, 192], 190, 150)).toBeNull()
  })
})
