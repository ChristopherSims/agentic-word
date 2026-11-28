import { describe, expect, it } from 'vitest'
import { getSchema } from '@tiptap/core'
import type { Node as PmNode } from '@tiptap/pm/model'
import StarterKit from '../../src/shared/editor-starter-kit'
import TextAlign from '@tiptap/extension-text-align'
import { TextSelection } from '@tiptap/pm/state'
import { WordSourceReferences } from '../../src/shared/word-fidelity'
import { Citation, InlinePageBreak, WordTab } from '../../src/shared/canonical-schema'
import { canAuthorNativeBodyTab } from '../../src/renderer/utils/native-body-tab-authoring'

// Policy tests only; source proof and measured geometry (which independently
// paints the underscore glyph run) are covered by their own suites. Real
// canonical inline atoms (wordTab, inlinePageBreak, citation) are registered so
// count/replacement/refusal behavior matches production.
const schema = getSchema([
  StarterKit, TextAlign.configure({ types: ['paragraph', 'heading'] }), WordSourceReferences,
  WordTab, InlinePageBreak, Citation
])
type Stop = { position: number; alignment: string; leader?: string }
const ALIGNMENTS = ['left', 'right', 'center'] as const
/** Absent leader, the long-admitted none/dot/hyphen/middleDot, and underscore. */
const LEADERS = [undefined, 'none', 'dot', 'hyphen', 'underscore', 'middleDot', 'heavy'] as const
const LEADER_CASES = [
  { label: 'absent (no leader)', leader: undefined },
  { label: 'explicit none', leader: 'none' },
  { label: 'dot', leader: 'dot' },
  { label: 'hyphen', leader: 'hyphen' },
  { label: 'underscore', leader: 'underscore' },
  { label: 'middleDot', leader: 'middleDot' },
  { label: 'heavy solid rule', leader: 'heavy' }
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
const allowed = (model = doc(uniform('left', 'underscore')), from = 2, to = from) =>
  canAuthorNativeBodyTab(TextSelection.create(model, from, to))

describe('bounded native body-tab authoring policy: underscore leaders', () => {
  it.each(ALIGNMENTS)('allows a uniform underscore leader on %s stops, alone and in a pair', alignment => {
    expect(allowed(doc([stop(1440, alignment, 'underscore')]))).toBe(true)
    expect(allowed(doc(uniform(alignment, 'underscore')))).toBe(true)
  })

  it.each(LEADER_CASES)('still allows the $label leader beside an underscore stop (uniform and mixed)', ({ leader }) => {
    expect(allowed(doc(uniform('right', leader)))).toBe(true)
    expect(allowed(doc([stop(1440, 'left', 'underscore'), stop(2880, 'center', leader)]))).toBe(true)
  })

  it('allows every admitted leader pair across mixed kinds with underscore in either slot', () => {
    for (const other of LEADERS) {
      expect(allowed(doc([stop(1440, 'left', 'underscore'), stop(2880, 'center', other)]))).toBe(true)
      expect(allowed(doc([stop(1440, 'right', other), stop(2880, 'center', 'underscore')]))).toBe(true)
    }
  })

  it('allows underscore to mix with none/dot/hyphen/middleDot on all three kinds at once', () => {
    expect(allowed(doc([
      { position: 1440, alignment: 'left', leader: 'underscore' },
      { position: 2160, alignment: 'center', leader: 'middleDot' },
      { position: 2880, alignment: 'right', leader: 'hyphen' }
    ]))).toBe(true)
    expect(allowed(doc([
      { position: 1440, alignment: 'right', leader: 'none' },
      { position: 2160, alignment: 'left', leader: 'underscore' },
      { position: 2880, alignment: 'center' }
    ]))).toBe(true)
    // Only some stops carry the underscore leader; the rest stay absent/none/dot.
    expect(allowed(doc([
      { position: 1440, alignment: 'left', leader: 'dot' },
      { position: 2160, alignment: 'center', leader: 'underscore' },
      { position: 2880, alignment: 'right', leader: 'underscore' },
      { position: 3600, alignment: 'left', leader: 'none' },
      { position: 4320, alignment: 'center' }
    ]))).toBe(true)
  })

  it('retains per-stop leader pairing: underscore is never re-paired across stops', () => {
    expect(allowed(doc([
      { position: 1440, alignment: 'left', leader: 'underscore' },
      { position: 2160, alignment: 'center', leader: 'hyphen' },
      { position: 2880, alignment: 'right', leader: 'underscore' }
    ]))).toBe(true)
    // One unproven stop still refuses the whole set even when the underscore
    // stops themselves are proven, and the underscore stop is not re-paired.
    expect(allowed(doc([
      { position: 1440, alignment: 'left', leader: 'underscore' },
      { position: 2160, alignment: 'center', leader: 'underscore' },
      { position: 2880, alignment: 'right', leader: 'unproven' }
    ]))).toBe(false)
  })

  it('admits underscore on a selection inside the paragraph and on a collapsed one', () => {
    const model = doc([
      { position: 1440, alignment: 'left', leader: 'underscore' },
      { position: 2880, alignment: 'right', leader: 'middleDot' }
    ])
    expect(allowed(model, 2, 2)).toBe(true)
    expect(allowed(model, 2, 3)).toBe(true)
    expect(allowed(model, 3, 5)).toBe(true)
  })

  it.each(['unproven', 'wave', 'midlineDot', 'middle-dot', '', 'dots'])(
    'still refuses an unproven %s leader on an otherwise proven stop', leader => {
      for (const alignment of ALIGNMENTS) {
        expect(allowed(doc([stop(1440, alignment, leader)]))).toBe(false)
      }
      // One unproven leader refuses the whole set even when every other stop is
      // an admitted underscore/none/dot stop.
      expect(allowed(doc([
        { position: 1440, alignment: 'left', leader: 'underscore' },
        { position: 2160, alignment: 'center', leader: 'underscore' },
        { position: 2880, alignment: 'right', leader }
      ]))).toBe(false)
    })

  it.each([
    { label: 'decimal with underscore', tabs: [{ position: 1440, alignment: 'decimal', leader: 'underscore' }] },
    { label: 'bar with underscore', tabs: [{ position: 1440, alignment: 'bar', leader: 'underscore' }] },
    { label: 'clear with underscore', tabs: [{ position: 1440, alignment: 'clear', leader: 'underscore' }] },
    { label: 'unknown kind with underscore', tabs: [{ position: 1440, alignment: 'start', leader: 'underscore' }] },
    {
      label: 'underscore then decimal',
      tabs: [{ position: 1440, alignment: 'left', leader: 'underscore' }, { position: 2880, alignment: 'decimal' }]
    },
    {
      label: 'underscore then unknown kind',
      tabs: [{ position: 1440, alignment: 'right', leader: 'underscore' }, { position: 2880, alignment: 'start' }]
    }
  ])('still refuses underscore leaders on unproven stop kinds ($label)', ({ tabs }) => {
    expect(allowed(doc(tabs))).toBe(false)
  })

  it('bounds the resulting tab count for underscore stops and permits replacement of a selected atom', () => {
    const threeStops: Stop[] = [
      { position: 1440, alignment: 'left', leader: 'underscore' },
      { position: 2160, alignment: 'center', leader: 'underscore' },
      { position: 2880, alignment: 'right', leader: 'underscore' }
    ]
    const saturated = doc(threeStops, {}, [
      schema.text('A'), schema.nodes.wordTab.create(), schema.text('B'),
      schema.nodes.wordTab.create(), schema.text('C'), schema.nodes.wordTab.create()
    ])
    expect(allowed(saturated)).toBe(false)
    expect(allowed(saturated, 2, 3)).toBe(true)
    const single = doc([{ position: 1440, alignment: 'center', leader: 'underscore' }], {}, [
      schema.text('A'), schema.nodes.wordTab.create()
    ])
    expect(allowed(single)).toBe(false)
    expect(allowed(single, 2, 3)).toBe(true)
  })

  it('holds the max-32 resulting-tab ceiling for underscore stop sets', () => {
    const manyStops: Stop[] = Array.from({ length: 33 }, (_, index) => ({
      position: (index + 1) * 100, alignment: ALIGNMENTS[index % 3], leader: index % 2 === 0 ? 'underscore' : 'hyphen'
    }))
    const under = doc(manyStops, {}, Array.from({ length: 31 }, () => schema.nodes.wordTab.create()))
    expect(allowed(under)).toBe(true)
    const atLimit = doc(manyStops, {}, Array.from({ length: 32 }, () => schema.nodes.wordTab.create()))
    expect(allowed(atLimit)).toBe(false)
  })

  it('still refuses missing, default, zero, duplicate and out-of-order underscore stops', () => {
    expect(allowed(doc([], { wordParagraphFormat: { version: 1 } }))).toBe(false)
    expect(allowed(doc([], { wordParagraphFormat: null }))).toBe(false)
    expect(allowed(doc([{ position: 0, alignment: 'left', leader: 'underscore' }]))).toBe(false)
    expect(allowed(doc([
      { position: 2880, alignment: 'right', leader: 'underscore' }, { position: 1440, alignment: 'left', leader: 'underscore' }
    ]))).toBe(false)
    expect(allowed(doc([
      { position: 1440, alignment: 'left', leader: 'underscore' }, { position: 1440, alignment: 'center', leader: 'underscore' }
    ]))).toBe(false)
  })

  it.each(['center', 'right', 'justify'])('still refuses paragraph textAlign %s with underscore leaders', textAlign => {
    expect(allowed(doc(uniform('left', 'underscore'), { textAlign }))).toBe(false)
  })

  it.each(['wordNumbering', 'wordNumberingLabel'])('still refuses %s with underscore leaders', attr => {
    expect(allowed(doc(uniform('left', 'underscore'), { [attr]: attr === 'wordNumbering' ? { numId: 1 } : '1.' }))).toBe(false)
  })

  it.each([{ bidi: true }, { left: 720 }, { right: 720 }, { firstLine: 360 }, { hanging: 360 }])(
    'still refuses unmodeled paragraph placement with underscore leaders %o', flags => {
      expect(allowed(doc(uniform('left', 'underscore'), {
        wordParagraphFormat: { version: 1, tabs: uniform('center', 'underscore'), ...flags }
      }))).toBe(false)
    })

  it('still refuses columned, nested and mixed-object contexts with underscore leaders', () => {
    expect(allowed(doc(uniform('left', 'underscore'), {}, undefined,
      { wordSections: { sections: [{ columns: { count: 2 } }] } }))).toBe(false)
    const nested = schema.nodes.doc.create(null, schema.nodes.blockquote.create(null, doc(uniform('right', 'underscore')).firstChild))
    expect(allowed(nested, 3)).toBe(false)
    expect(allowed(doc(uniform('left', 'underscore'), {},
      [schema.text('A'), schema.nodes.citation.create({ sourceId: 'src-1' })]))).toBe(false)
    expect(allowed(doc(uniform('left', 'underscore'), {},
      [schema.text('A'), schema.nodes.inlinePageBreak.create()]))).toBe(false)
    expect(allowed(doc(uniform('left', 'underscore'), {},
      [schema.text('A'), schema.nodes.hardBreak.create()]))).toBe(false)
  })

  it('still refuses unresolved styles without a source-proven atom and keeps the atom exception', () => {
    const atom = [schema.text('A'), schema.nodes.wordTab.create()]
    expect(allowed(doc(uniform('left', 'underscore'), {}, undefined, { wordStyles: {} }))).toBe(false)
    expect(allowed(doc(uniform('left', 'underscore'), { wordStyleId: 'Normal' }))).toBe(false)
    expect(allowed(doc(uniform('center', 'underscore'), {}, undefined, { wordStyleAssets: {} }))).toBe(false)
    expect(allowed(doc(uniform('left', 'underscore'), {}, atom, { wordStyles: {} }))).toBe(true)
    expect(allowed(doc(uniform('left', 'underscore'), { wordStyleId: 'Normal' }, atom))).toBe(true)
    expect(allowed(doc(uniform('center', 'underscore'), {}, atom, { wordStyleAssets: {} }))).toBe(true)
  })

  it('never materializes underscore glyphs as canonical text or extra schema attrs', () => {
    // The paragraph text itself may carry literal underscores; they stay plain
    // text. Eligibility is a pure predicate: text, structure and stop metadata
    // are untouched, and no leader glyph run or geometry attribute is created.
    const model = doc([
      { position: 1440, alignment: 'left', leader: 'underscore' },
      { position: 2160, alignment: 'center', leader: 'underscore' },
      { position: 2880, alignment: 'right', leader: 'none' }
    ], {}, [schema.text('A_B_C')])
    const before = JSON.stringify(model.toJSON())
    expect(allowed(model, 2, 6)).toBe(true)
    expect(JSON.stringify(model.toJSON())).toBe(before)
    expect(model.textBetween(0, model.content.size, '\n')).toBe('A_B_C')
    const format = model.firstChild!.attrs.wordParagraphFormat
    expect(format.tabs.map((entry: Stop) => Object.keys(entry).sort())).toEqual([
      ['alignment', 'leader', 'position'], ['alignment', 'leader', 'position'], ['alignment', 'leader', 'position']
    ])
    expect(format.tabs.map((entry: Stop) => entry.leader)).toEqual(['underscore', 'underscore', 'none'])
    expect(format.tabs.map((entry: Stop) => entry.position)).toEqual([1440, 2160, 2880])
  })

  it('reports eligibility without claiming source or measured-layout authority', () => {
    // Font advance, glyph repetition budget, tail fit, wrapping and the
    // first-forward stop overlap/overflow guards are the geometry pass's
    // independent refusal, so eligibility stays true and the toolbar stays
    // reachable.
    const overflowing = doc(uniform('left', 'underscore'), {}, [schema.text('x'.repeat(400))])
    expect(allowed(overflowing)).toBe(true)
    expect(allowed(overflowing, 400, 400)).toBe(true)
  })
})
