import { describe, expect, it } from 'vitest'
import { getSchema } from '@tiptap/core'
import type { Node as PmNode } from '@tiptap/pm/model'
import StarterKit from '../../src/shared/editor-starter-kit'
import TextAlign from '@tiptap/extension-text-align'
import { TextSelection } from '@tiptap/pm/state'
import { WordSourceReferences } from '../../src/shared/word-fidelity'
import { Citation, InlinePageBreak, WordTab } from '../../src/shared/canonical-schema'
import { canAuthorNativeBodyTab } from '../../src/renderer/utils/native-body-tab-authoring'

// Policy tests only; source proof and measured geometry are covered by their
// own suites. Real canonical inline atoms (wordTab, inlinePageBreak, citation)
// are registered so count/replacement/refusal behavior matches production.
const schema = getSchema([
  StarterKit, TextAlign.configure({ types: ['paragraph', 'heading'] }), WordSourceReferences,
  WordTab, InlinePageBreak, Citation
])
type Stop = { position: number; alignment: string; leader?: string }
const leftDot: Stop[] = [{ position: 1440, alignment: 'left', leader: 'dot' }, { position: 2880, alignment: 'left', leader: 'dot' }]
const rightDot: Stop[] = [{ position: 1440, alignment: 'right', leader: 'dot' }, { position: 2880, alignment: 'right', leader: 'dot' }]
const centerDot: Stop[] = [{ position: 1440, alignment: 'center', leader: 'dot' }, { position: 2880, alignment: 'center', leader: 'dot' }]
// Dot and no-leader stops on all three provable kinds at once.
const mixedDot: Stop[] = [
  { position: 1440, alignment: 'left', leader: 'dot' },
  { position: 2160, alignment: 'center' },
  { position: 2880, alignment: 'right', leader: 'none' }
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
const allowed = (model = doc(mixedDot), from = 2, to = from) =>
  canAuthorNativeBodyTab(TextSelection.create(model, from, to))

describe('bounded native body-tab authoring policy: dot leaders on explicit left/right/center stops', () => {
  it.each([
    { label: 'left', stops: leftDot },
    { label: 'right', stops: rightDot },
    { label: 'center', stops: centerDot }
  ])('allows a uniform $label stop set carrying dot leaders', ({ stops }) => {
    expect(allowed(doc(stops))).toBe(true)
    expect(allowed(doc([{ position: 1440, alignment: stops[0].alignment, leader: 'dot' }]))).toBe(true)
  })

  it.each([
    { label: 'explicit none', leader: 'none' },
    { label: 'absent leader', leader: undefined },
    { label: 'hyphen leader', leader: 'hyphen' },
    { label: 'middleDot leader', leader: 'middleDot' }
  ])('keeps a $label allowed on every provable kind', ({ leader }) => {
    for (const alignment of ['left', 'right', 'center']) {
      expect(allowed(doc([{ position: 1440, alignment, ...(leader === undefined ? {} : { leader }) }]))).toBe(true)
    }
  })

  it('allows dot and no-leader stops to mix across kinds and orders', () => {
    expect(allowed(doc(mixedDot))).toBe(true)
    expect(allowed(doc(mixedDot), 2, 3)).toBe(true)
    expect(allowed(doc([
      { position: 1440, alignment: 'right', leader: 'dot' },
      { position: 2160, alignment: 'left' },
      { position: 2880, alignment: 'center', leader: 'dot' }
    ]))).toBe(true)
    expect(allowed(doc([
      { position: 1440, alignment: 'left', leader: 'none' },
      { position: 2880, alignment: 'right', leader: 'dot' }
    ]))).toBe(true)
    // Only some stops carry a dot; the rest are absent/none.
    expect(allowed(doc([
      { position: 1440, alignment: 'left' },
      { position: 2160, alignment: 'center', leader: 'dot' },
      { position: 2880, alignment: 'right' }
    ]))).toBe(true)
  })

  it.each(['unproven', 'wave', ''])(
    'still refuses an unproven %s leader on an otherwise proven stop', leader => {
      expect(allowed(doc([{ position: 1440, alignment: 'left', leader }]))).toBe(false)
      expect(allowed(doc([{ position: 1440, alignment: 'right', leader }]))).toBe(false)
      expect(allowed(doc([{ position: 1440, alignment: 'center', leader }]))).toBe(false)
      // One unproven leader refuses the whole mixed set even when the other
      // stops are proven dot/no-leader stops.
      expect(allowed(doc([
        { position: 1440, alignment: 'left', leader: 'dot' },
        { position: 2880, alignment: 'right', leader }
      ]))).toBe(false)
    })

  it.each([
    { label: 'decimal with dot', tabs: [{ position: 1440, alignment: 'decimal', leader: 'dot' }] },
    { label: 'bar with dot', tabs: [{ position: 1440, alignment: 'bar', leader: 'dot' }] },
    { label: 'clear with dot', tabs: [{ position: 1440, alignment: 'clear', leader: 'dot' }] },
    { label: 'unknown kind with dot', tabs: [{ position: 1440, alignment: 'start', leader: 'dot' }] },
    { label: 'dot then decimal', tabs: [{ position: 1440, alignment: 'left', leader: 'dot' }, { position: 2880, alignment: 'decimal' }] },
    { label: 'dot then unknown kind', tabs: [{ position: 1440, alignment: 'left', leader: 'dot' }, { position: 2880, alignment: 'start' }] }
  ])('still refuses dot leaders on unproven stop kinds ($label)', ({ tabs }) => {
    expect(allowed(doc(tabs))).toBe(false)
  })

  it('bounds the resulting tab count for dot-leader stops and permits replacement of a selected atom', () => {
    const threeStops: Stop[] = [
      { position: 1440, alignment: 'left', leader: 'dot' },
      { position: 2160, alignment: 'center', leader: 'dot' },
      { position: 2880, alignment: 'right', leader: 'dot' }
    ]
    const saturated = doc(threeStops, {}, [
      schema.text('A'), schema.nodes.wordTab.create(), schema.text('B'),
      schema.nodes.wordTab.create(), schema.text('C'), schema.nodes.wordTab.create()
    ])
    expect(allowed(saturated)).toBe(false)
    expect(allowed(saturated, 2, 3)).toBe(true)
    const single = doc([{ position: 1440, alignment: 'left', leader: 'dot' }], {}, [
      schema.text('A'), schema.nodes.wordTab.create()
    ])
    expect(allowed(single)).toBe(false)
    expect(allowed(single, 2, 3)).toBe(true)
  })

  it('holds the max-32 resulting-tab ceiling for dot-leader stop sets', () => {
    const kinds = ['left', 'center', 'right']
    const manyStops: Stop[] = Array.from({ length: 33 }, (_, index) => ({
      position: (index + 1) * 100, alignment: kinds[index % 3], leader: 'dot'
    }))
    const under = doc(manyStops, {}, Array.from({ length: 31 }, () => schema.nodes.wordTab.create()))
    expect(allowed(under)).toBe(true)
    const atLimit = doc(manyStops, {}, Array.from({ length: 32 }, () => schema.nodes.wordTab.create()))
    expect(allowed(atLimit)).toBe(false)
  })

  it('still refuses missing, default, zero, duplicate and out-of-order dot-leader stops', () => {
    expect(allowed(doc([], { wordParagraphFormat: { version: 1 } }))).toBe(false)
    expect(allowed(doc([], { wordParagraphFormat: null }))).toBe(false)
    expect(allowed(doc([{ position: 0, alignment: 'left', leader: 'dot' }]))).toBe(false)
    expect(allowed(doc([
      { position: 2880, alignment: 'right', leader: 'dot' }, { position: 1440, alignment: 'left', leader: 'dot' }
    ]))).toBe(false)
    expect(allowed(doc([
      { position: 1440, alignment: 'left', leader: 'dot' }, { position: 1440, alignment: 'right', leader: 'dot' }
    ]))).toBe(false)
  })

  it.each(['center', 'right', 'justify'])('still refuses paragraph textAlign %s with dot leaders', textAlign => {
    expect(allowed(doc(leftDot, { textAlign }))).toBe(false)
  })

  it.each(['wordNumbering', 'wordNumberingLabel'])('still refuses %s with dot leaders', attr => {
    expect(allowed(doc(leftDot, { [attr]: attr === 'wordNumbering' ? { numId: 1 } : '1.' }))).toBe(false)
  })

  it.each([{ bidi: true }, { left: 720 }, { right: 720 }, { firstLine: 360 }, { hanging: 360 }])(
    'still refuses unmodeled paragraph placement with dot leaders %o', flags => {
      expect(allowed(doc(leftDot, { wordParagraphFormat: { version: 1, tabs: leftDot, ...flags } }))).toBe(false)
    })

  it('still refuses columned, nested and mixed-object contexts with dot leaders', () => {
    expect(allowed(doc(leftDot, {}, undefined, { wordSections: { sections: [{ columns: { count: 2 } }] } }))).toBe(false)
    const nested = schema.nodes.doc.create(null, schema.nodes.blockquote.create(null, doc(leftDot).firstChild))
    expect(allowed(nested, 3)).toBe(false)
    expect(allowed(doc(leftDot, {}, [schema.text('A'), schema.nodes.citation.create({ sourceId: 'src-1' })]))).toBe(false)
    expect(allowed(doc(leftDot, {}, [schema.text('A'), schema.nodes.inlinePageBreak.create()]))).toBe(false)
    expect(allowed(doc(leftDot, {}, [schema.text('A'), schema.nodes.hardBreak.create()]))).toBe(false)
  })

  it('still refuses unresolved styles without a source-proven atom and keeps the atom exception', () => {
    const atom = [schema.text('A'), schema.nodes.wordTab.create()]
    expect(allowed(doc(leftDot, {}, undefined, { wordStyles: {} }))).toBe(false)
    expect(allowed(doc(leftDot, { wordStyleId: 'Normal' }))).toBe(false)
    expect(allowed(doc(leftDot, {}, undefined, { wordStyleAssets: {} }))).toBe(false)
    expect(allowed(doc(leftDot, {}, atom, { wordStyles: {} }))).toBe(true)
    expect(allowed(doc(leftDot, { wordStyleId: 'Normal' }, atom))).toBe(true)
    expect(allowed(doc(leftDot, {}, atom, { wordStyleAssets: {} }))).toBe(true)
  })

  it('never materializes dot glyphs as canonical text or extra schema attrs', () => {
    const model = doc(mixedDot)
    const before = JSON.stringify(model.toJSON())
    expect(allowed(model)).toBe(true)
    // Eligibility is a pure predicate: the document, its text and its metadata
    // are untouched, and no dot glyph or geometry attribute is introduced.
    expect(JSON.stringify(model.toJSON())).toBe(before)
    const format = model.firstChild!.attrs.wordParagraphFormat
    expect(format.tabs.map((stop: Stop) => Object.keys(stop).sort())).toEqual([
      ['alignment', 'leader', 'position'], ['alignment', 'position'], ['alignment', 'leader', 'position']
    ])
    expect(format.tabs[0].leader).toBe('dot')
    expect(format.tabs[2].leader).toBe('none')
    expect(model.textBetween(0, model.content.size, '\n')).toBe('Body')
  })

  it('reports eligibility without claiming layout authority for dot leaders', () => {
    // Font advance, leader-glyph repetition budget, tail fit and wrapping are
    // the measured geometry pass's independent refusal, so eligibility stays
    // true and the toolbar stays reachable.
    const overflowing = doc(leftDot, {}, [schema.text('x'.repeat(400))])
    expect(allowed(overflowing)).toBe(true)
    expect(allowed(overflowing, 400, 400)).toBe(true)
  })
})
