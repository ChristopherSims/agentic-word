import { describe, expect, it } from 'vitest'
import { getSchema } from '@tiptap/core'
import type { Node as PmNode } from '@tiptap/pm/model'
import StarterKit from '../../src/shared/editor-starter-kit'
import TextAlign from '@tiptap/extension-text-align'
import { TextSelection } from '@tiptap/pm/state'
import { WordSourceReferences } from '../../src/shared/word-fidelity'
import { Citation, InlinePageBreak, WordTab } from '../../src/shared/canonical-schema'
import { canAuthorNativeBodyTab } from '../../src/renderer/utils/native-body-tab-authoring'

// Policy tests only; source proof and measured geometry are covered by their own
// suites. Real canonical inline atoms (wordTab, inlinePageBreak, citation) are
// registered so count/replacement/refusal behavior matches production.
const schema = getSchema([
  StarterKit, TextAlign.configure({ types: ['paragraph', 'heading'] }), WordSourceReferences,
  WordTab, InlinePageBreak, Citation
])
type Stop = { position: number; alignment: string; leader?: string }
const ALIGNMENTS = ['left', 'right', 'center'] as const
/** Absent leader, the long-admitted none/dot, and the patterned hyphen/middleDot. */
const LEADERS = [undefined, 'none', 'dot', 'hyphen', 'middleDot'] as const
const LEADER_CASES = [
  { label: 'absent (no leader)', leader: undefined },
  { label: 'explicit none', leader: 'none' },
  { label: 'dot', leader: 'dot' },
  { label: 'hyphen', leader: 'hyphen' },
  { label: 'middleDot', leader: 'middleDot' }
] as const
const stop = (position: number, alignment: string, leader: string | undefined): Stop =>
  ({ position, alignment, ...(leader === undefined ? {} : { leader }) })
const uniform = (alignment: string, leader: string | undefined): Stop[] =>
  [stop(1440, alignment, leader), stop(2880, alignment, leader)]
const doc = (
  stopSet: Stop[],
  attrs: Record<string, unknown> = {},
  children?: PmNode[],
  root: Record<string, unknown> = {}
) => schema.nodes.doc.create(root, schema.nodes.paragraph.create(
  { wordParagraphFormat: { version: 1, tabs: stopSet }, ...attrs },
  children ?? [schema.text('Body')]
))
const allowed = (model = doc(uniform('left', 'hyphen')), from = 2, to = from) =>
  canAuthorNativeBodyTab(TextSelection.create(model, from, to))

describe('bounded native body-tab authoring policy: hyphen and middleDot patterned leaders', () => {
  it.each(LEADER_CASES)(
    'allows a $label leader on every provable kind, alone and in a uniform pair', ({ leader }) => {
      for (const alignment of ALIGNMENTS) {
        expect(allowed(doc([stop(1440, alignment, leader)]))).toBe(true)
        expect(allowed(doc(uniform(alignment, leader)))).toBe(true)
      }
    })

  it('allows every admitted leader pair across mixed provable kinds', () => {
    for (const first of LEADERS) {
      for (const second of LEADERS) {
        expect(allowed(doc([stop(1440, 'left', first), stop(2880, 'center', second)]))).toBe(true)
        expect(allowed(doc([stop(1440, 'right', first), stop(2880, 'left', second)]))).toBe(true)
        expect(allowed(doc([stop(1440, 'center', first), stop(2880, 'right', second)]))).toBe(true)
      }
    }
  })

  it('allows patterned, none, dot and absent leaders to mix on the three kinds at once', () => {
    expect(allowed(doc([
      { position: 1440, alignment: 'left', leader: 'hyphen' },
      { position: 2160, alignment: 'center', leader: 'middleDot' },
      { position: 2880, alignment: 'right', leader: 'dot' }
    ]))).toBe(true)
    expect(allowed(doc([
      { position: 1440, alignment: 'right', leader: 'middleDot' },
      { position: 2160, alignment: 'left' },
      { position: 2880, alignment: 'center', leader: 'none' }
    ]))).toBe(true)
    expect(allowed(doc([
      { position: 1440, alignment: 'center', leader: 'hyphen' },
      { position: 2880, alignment: 'left' }
    ]))).toBe(true)
    // Only some stops carry a patterned leader; the rest stay absent/none/dot.
    expect(allowed(doc([
      { position: 1440, alignment: 'left', leader: 'dot' },
      { position: 2160, alignment: 'center', leader: 'hyphen' },
      { position: 2880, alignment: 'right', leader: 'middleDot' },
      { position: 3600, alignment: 'left', leader: 'none' },
      { position: 4320, alignment: 'center' }
    ]))).toBe(true)
  })

  it('admits patterned leaders on a selection inside the paragraph and on a collapsed one', () => {
    const model = doc([
      { position: 1440, alignment: 'left', leader: 'hyphen' },
      { position: 2880, alignment: 'right', leader: 'middleDot' }
    ])
    expect(allowed(model, 2, 2)).toBe(true)
    expect(allowed(model, 2, 3)).toBe(true)
    expect(allowed(model, 3, 5)).toBe(true)
  })

  it.each(['unproven', 'wave', 'midlineDot', 'middle-dot', ''])(
    'still refuses an unproven %s leader on an otherwise proven stop', leader => {
      for (const alignment of ALIGNMENTS) {
        expect(allowed(doc([stop(1440, alignment, leader)]))).toBe(false)
      }
      // One unproven leader refuses the whole set even when every other stop is
      // an admitted patterned/none/dot/absent stop.
      expect(allowed(doc([
        { position: 1440, alignment: 'left', leader: 'hyphen' },
        { position: 2160, alignment: 'center', leader: 'middleDot' },
        { position: 2880, alignment: 'right', leader }
      ]))).toBe(false)
    })

  it.each([
    { label: 'decimal with hyphen', tabs: [{ position: 1440, alignment: 'decimal', leader: 'hyphen' }] },
    { label: 'bar with middleDot', tabs: [{ position: 1440, alignment: 'bar', leader: 'middleDot' }] },
    { label: 'clear with hyphen', tabs: [{ position: 1440, alignment: 'clear', leader: 'hyphen' }] },
    { label: 'unknown kind with middleDot', tabs: [{ position: 1440, alignment: 'start', leader: 'middleDot' }] },
    {
      label: 'hyphen then decimal',
      tabs: [{ position: 1440, alignment: 'left', leader: 'hyphen' }, { position: 2880, alignment: 'decimal' }]
    },
    {
      label: 'middleDot then unknown kind',
      tabs: [{ position: 1440, alignment: 'right', leader: 'middleDot' }, { position: 2880, alignment: 'start' }]
    }
  ])('still refuses patterned leaders on unproven stop kinds ($label)', ({ tabs }) => {
    expect(allowed(doc(tabs))).toBe(false)
  })

  it('bounds the resulting tab count for patterned stops and permits replacement of a selected atom', () => {
    const threeStops: Stop[] = [
      { position: 1440, alignment: 'left', leader: 'hyphen' },
      { position: 2160, alignment: 'center', leader: 'middleDot' },
      { position: 2880, alignment: 'right', leader: 'hyphen' }
    ]
    const saturated = doc(threeStops, {}, [
      schema.text('A'), schema.nodes.wordTab.create(), schema.text('B'),
      schema.nodes.wordTab.create(), schema.text('C'), schema.nodes.wordTab.create()
    ])
    expect(allowed(saturated)).toBe(false)
    expect(allowed(saturated, 2, 3)).toBe(true)
    const single = doc([{ position: 1440, alignment: 'center', leader: 'middleDot' }], {}, [
      schema.text('A'), schema.nodes.wordTab.create()
    ])
    expect(allowed(single)).toBe(false)
    expect(allowed(single, 2, 3)).toBe(true)
  })

  it('holds the max-32 resulting-tab ceiling for patterned stop sets', () => {
    const manyStops: Stop[] = Array.from({ length: 33 }, (_, index) => ({
      position: (index + 1) * 100, alignment: ALIGNMENTS[index % 3], leader: index % 2 === 0 ? 'hyphen' : 'middleDot'
    }))
    const under = doc(manyStops, {}, Array.from({ length: 31 }, () => schema.nodes.wordTab.create()))
    expect(allowed(under)).toBe(true)
    const atLimit = doc(manyStops, {}, Array.from({ length: 32 }, () => schema.nodes.wordTab.create()))
    expect(allowed(atLimit)).toBe(false)
  })

  it('still refuses missing, default, zero, duplicate and out-of-order patterned stops', () => {
    expect(allowed(doc([], { wordParagraphFormat: { version: 1 } }))).toBe(false)
    expect(allowed(doc([], { wordParagraphFormat: null }))).toBe(false)
    expect(allowed(doc([{ position: 0, alignment: 'left', leader: 'hyphen' }]))).toBe(false)
    expect(allowed(doc([
      { position: 2880, alignment: 'right', leader: 'middleDot' }, { position: 1440, alignment: 'left', leader: 'hyphen' }
    ]))).toBe(false)
    expect(allowed(doc([
      { position: 1440, alignment: 'left', leader: 'hyphen' }, { position: 1440, alignment: 'center', leader: 'middleDot' }
    ]))).toBe(false)
  })

  it.each(['center', 'right', 'justify'])('still refuses paragraph textAlign %s with patterned leaders', textAlign => {
    expect(allowed(doc([
      { position: 1440, alignment: 'left', leader: 'hyphen' }, { position: 2880, alignment: 'center', leader: 'middleDot' }
    ], { textAlign }))).toBe(false)
  })

  it.each(['wordNumbering', 'wordNumberingLabel'])('still refuses %s with patterned leaders', attr => {
    expect(allowed(doc(uniform('left', 'middleDot'), { [attr]: attr === 'wordNumbering' ? { numId: 1 } : '1.' }))).toBe(false)
  })

  it.each([{ bidi: true }, { left: 720 }, { right: 720 }, { firstLine: 360 }, { hanging: 360 }])(
    'still refuses unmodeled paragraph placement with patterned leaders %o', flags => {
      expect(allowed(doc(uniform('left', 'hyphen'), {
        wordParagraphFormat: { version: 1, tabs: uniform('center', 'middleDot'), ...flags }
      }))).toBe(false)
    })

  it('still refuses columned, nested and mixed-object contexts with patterned leaders', () => {
    expect(allowed(doc(uniform('left', 'hyphen'), {}, undefined,
      { wordSections: { sections: [{ columns: { count: 2 } }] } }))).toBe(false)
    const nested = schema.nodes.doc.create(null, schema.nodes.blockquote.create(null, doc(uniform('right', 'middleDot')).firstChild))
    expect(allowed(nested, 3)).toBe(false)
    expect(allowed(doc(uniform('left', 'hyphen'), {},
      [schema.text('A'), schema.nodes.citation.create({ sourceId: 'src-1' })]))).toBe(false)
    expect(allowed(doc(uniform('left', 'hyphen'), {},
      [schema.text('A'), schema.nodes.inlinePageBreak.create()]))).toBe(false)
    expect(allowed(doc(uniform('left', 'hyphen'), {},
      [schema.text('A'), schema.nodes.hardBreak.create()]))).toBe(false)
  })

  it('still refuses unresolved styles without a source-proven atom and keeps the atom exception', () => {
    const atom = [schema.text('A'), schema.nodes.wordTab.create()]
    expect(allowed(doc(uniform('left', 'hyphen'), {}, undefined, { wordStyles: {} }))).toBe(false)
    expect(allowed(doc(uniform('left', 'middleDot'), { wordStyleId: 'Normal' }))).toBe(false)
    expect(allowed(doc(uniform('center', 'hyphen'), {}, undefined, { wordStyleAssets: {} }))).toBe(false)
    expect(allowed(doc(uniform('left', 'hyphen'), {}, atom, { wordStyles: {} }))).toBe(true)
    expect(allowed(doc(uniform('left', 'middleDot'), { wordStyleId: 'Normal' }, atom))).toBe(true)
    expect(allowed(doc(uniform('center', 'middleDot'), {}, atom, { wordStyleAssets: {} }))).toBe(true)
  })

  it('never materializes hyphen or middleDot glyphs as canonical text or extra schema attrs', () => {
    // The paragraph text itself may carry literal glyphs; they stay plain text.
    const model = doc([
      { position: 1440, alignment: 'left', leader: 'hyphen' },
      { position: 2160, alignment: 'center', leader: 'middleDot' },
      { position: 2880, alignment: 'right', leader: 'none' }
    ], {}, [schema.text('A-B\u00b7C')])
    const before = JSON.stringify(model.toJSON())
    expect(allowed(model, 2, 6)).toBe(true)
    // Eligibility is a pure predicate: text, structure and stop metadata are
    // untouched, and no glyph run or geometry attribute is introduced.
    expect(JSON.stringify(model.toJSON())).toBe(before)
    expect(model.textBetween(0, model.content.size, '\n')).toBe('A-B\u00b7C')
    const format = model.firstChild!.attrs.wordParagraphFormat
    expect(format.tabs.map((entry: Stop) => Object.keys(entry).sort())).toEqual([
      ['alignment', 'leader', 'position'], ['alignment', 'leader', 'position'], ['alignment', 'leader', 'position']
    ])
    expect(format.tabs.map((entry: Stop) => entry.leader)).toEqual(['hyphen', 'middleDot', 'none'])
    expect(format.tabs.map((entry: Stop) => entry.position)).toEqual([1440, 2160, 2880])
  })

  it('reports eligibility without claiming source or measured-layout authority', () => {
    // Font advance, glyph repetition budget, tail fit, leader-kind support and
    // wrapping are the geometry pass's independent refusal (and the source
    // compiler still refuses to publish patterned stops), so eligibility stays
    // true and the toolbar stays reachable.
    const overflowing = doc(uniform('left', 'middleDot'), {}, [schema.text('x'.repeat(400))])
    expect(allowed(overflowing)).toBe(true)
    expect(allowed(overflowing, 400, 400)).toBe(true)
  })
})
