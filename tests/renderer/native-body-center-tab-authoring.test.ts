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
const leftStops = [{ position: 1440, alignment: 'left' }, { position: 2880, alignment: 'left' }]
const rightStops = [{ position: 1440, alignment: 'right' }, { position: 2880, alignment: 'right' }]
const centerStops = [{ position: 1440, alignment: 'center' }, { position: 2880, alignment: 'center' }]
type Stop = { position: number; alignment: string; leader?: string }
const doc = (
  stopSet: Stop[],
  attrs: Record<string, unknown> = {},
  children?: PmNode[],
  root: Record<string, unknown> = {}
) => schema.nodes.doc.create(root, schema.nodes.paragraph.create(
  { wordParagraphFormat: { version: 1, tabs: stopSet }, ...attrs },
  children ?? [schema.text('Body')]
))
const allowed = (model = doc(centerStops), from = 2, to = from) =>
  canAuthorNativeBodyTab(TextSelection.create(model, from, to))

describe('bounded native body-tab authoring policy: uniform explicit center stops', () => {
  it('allows uniformly center-aligned explicit stops', () => {
    expect(allowed(doc(centerStops))).toBe(true)
    expect(allowed(doc([{ position: 1440, alignment: 'center' }]))).toBe(true)
    expect(allowed(doc([{ position: 1440, alignment: 'center', leader: 'none' }]))).toBe(true)
  })

  it('allows center stops once a source-proven atom is present', () => {
    expect(allowed(doc(centerStops, {}, [
      schema.text('A'), schema.nodes.wordTab.create(), schema.text('B')
    ]))).toBe(true)
  })

  it('keeps uniformly left and uniformly right stops allowed (unchanged behavior)', () => {
    expect(allowed(doc(leftStops))).toBe(true)
    expect(allowed(doc(rightStops))).toBe(true)
  })

  it.each([
    { label: 'decimal', tabs: [{ position: 1440, alignment: 'decimal' }] },
    { label: 'bar', tabs: [{ position: 1440, alignment: 'bar' }] },
    { label: 'clear', tabs: [{ position: 1440, alignment: 'clear' }] }
  ])('refuses unsupported explicit alignment ($label)', ({ tabs }) => {
    expect(allowed(doc(tabs))).toBe(false)
  })

  it.each([
    { label: 'center then decimal', tabs: [centerStops[0], { position: 2880, alignment: 'decimal' }] },
    { label: 'decimal then center', tabs: [{ position: 1440, alignment: 'decimal' }, centerStops[1]] },
    { label: 'left then unproven clear leader', tabs: [leftStops[0], { position: 2880, alignment: 'clear', leader: 'dot' }] },
    { label: 'bar then right', tabs: [{ position: 1440, alignment: 'bar' }, rightStops[1]] },
    { label: 'center then unknown kind', tabs: [centerStops[0], { position: 2880, alignment: 'start' }] }
  ])('still refuses mixtures carrying unsupported or unknown stop kinds ($label)', ({ tabs }) => {
    expect(allowed(doc(tabs))).toBe(false)
  })

  it.each([
    { label: 'center then left', tabs: [centerStops[0], { position: 2880, alignment: 'left' }] },
    { label: 'left then center', tabs: [leftStops[0], { position: 2880, alignment: 'center' }] },
    { label: 'center then right', tabs: [centerStops[0], { position: 2880, alignment: 'right' }] },
    { label: 'right then center', tabs: [rightStops[0], { position: 2880, alignment: 'center' }] },
    { label: 'left then right', tabs: [leftStops[0], rightStops[1]] }
  ])('now allows mixed provable center/left/right stop kinds ($label)', ({ tabs }) => {
    expect(allowed(doc(tabs))).toBe(true)
    expect(allowed(doc(tabs), 2, 3)).toBe(true)
  })

  it.each(['unproven', 'wave'])('refuses a center stop with a %s leader', leader => {
    expect(allowed(doc([{ position: 1440, alignment: 'center', leader }]))).toBe(false)
    expect(allowed(doc([{ position: 1440, alignment: 'center' }, { position: 2880, alignment: 'center', leader }]))).toBe(false)
  })

  it.each(['hyphen', 'middleDot'])('now allows a patterned %s leader on center stops', leader => {
    expect(allowed(doc([{ position: 1440, alignment: 'center', leader }]))).toBe(true)
    expect(allowed(doc([centerStops[0], { position: 2880, alignment: 'center', leader }]))).toBe(true)
  })

  it.each(['dot', 'none'])('allows an explicit %s leader on center stops', leader => {
    expect(allowed(doc([{ position: 1440, alignment: 'center', leader }]))).toBe(true)
    expect(allowed(doc([centerStops[0], { position: 2880, alignment: 'center', leader }]))).toBe(true)
  })

  it('refuses missing, default and zero explicit stops', () => {
    expect(allowed(doc([], { wordParagraphFormat: { version: 1 } }))).toBe(false)
    expect(allowed(doc([], { wordParagraphFormat: null }))).toBe(false)
    expect(allowed(doc([{ position: 0, alignment: 'center' }]))).toBe(false)
  })

  it('refuses duplicate or out-of-order center positions', () => {
    expect(allowed(doc([centerStops[1], centerStops[0]]))).toBe(false)
    expect(allowed(doc([centerStops[0], centerStops[0]]))).toBe(false)
  })

  it('bounds resulting center tabs while permitting replacement of a selected tab', () => {
    const saturated = doc(centerStops, {}, [
      schema.text('A'), schema.nodes.wordTab.create(), schema.text('B'), schema.nodes.wordTab.create()
    ])
    expect(allowed(saturated)).toBe(false)
    expect(allowed(saturated, 2, 3)).toBe(true)
    const single = doc([{ position: 1440, alignment: 'center' }], {}, [
      schema.text('A'), schema.nodes.wordTab.create()
    ])
    expect(allowed(single)).toBe(false)
    expect(allowed(single, 2, 3)).toBe(true)
  })

  it('holds the max-32 resulting-tab ceiling for large center stop sets', () => {
    const manyStops = Array.from({ length: 33 }, (_, index) => ({ position: (index + 1) * 100, alignment: 'center' }))
    const under = doc(manyStops, {}, Array.from({ length: 31 }, () => schema.nodes.wordTab.create()))
    expect(allowed(under)).toBe(true)
    const atLimit = doc(manyStops, {}, Array.from({ length: 32 }, () => schema.nodes.wordTab.create()))
    expect(allowed(atLimit)).toBe(false)
  })

  it.each(['center', 'right', 'justify'])(
    'still refuses paragraph-level unproven alignment with center stops: %s', textAlign => {
      // Center TAB stops are allowed; a center-aligned PARAGRAPH is a different
      // axis the source compiler never proved, so it stays refused.
      expect(allowed(doc(centerStops, { textAlign }))).toBe(false)
    })

  it.each(['wordNumbering', 'wordNumberingLabel'])('still refuses %s with center stops', attr => {
    expect(allowed(doc(centerStops, { [attr]: attr === 'wordNumbering' ? { numId: 1 } : '1.' }))).toBe(false)
  })

  it.each([{ bidi: true }, { left: 720 }, { right: 720 }, { firstLine: 360 }, { hanging: 360 }])(
    'still refuses unmodeled paragraph placement with center stops %o', flags => {
      expect(allowed(doc(centerStops, { wordParagraphFormat: { version: 1, tabs: centerStops, ...flags } }))).toBe(false)
    })

  it('still refuses columned, nested and mixed-object paragraphs with center stops', () => {
    expect(allowed(doc(centerStops, {}, undefined, { wordSections: { sections: [{ columns: { count: 2 } }] } }))).toBe(false)
    const nested = schema.nodes.doc.create(null, schema.nodes.blockquote.create(null, doc(centerStops).firstChild))
    expect(allowed(nested, 3)).toBe(false)
    expect(allowed(doc(centerStops, {}, [schema.text('A'), schema.nodes.citation.create({ sourceId: 'src-1' })]))).toBe(false)
    expect(allowed(doc(centerStops, {}, [schema.text('A'), schema.nodes.inlinePageBreak.create()]))).toBe(false)
    expect(allowed(doc(centerStops, {}, [schema.text('A'), schema.nodes.hardBreak.create()]))).toBe(false)
  })

  it('still refuses unresolved styles without a source-proven atom and keeps the atom exception', () => {
    const atom = [schema.text('A'), schema.nodes.wordTab.create()]
    expect(allowed(doc(centerStops, {}, undefined, { wordStyles: {} }))).toBe(false)
    expect(allowed(doc(centerStops, { wordStyleId: 'Normal' }))).toBe(false)
    expect(allowed(doc(centerStops, {}, undefined, { wordStyleAssets: {} }))).toBe(false)
    expect(allowed(doc(centerStops, {}, atom, { wordStyles: {} }))).toBe(true)
    expect(allowed(doc(centerStops, { wordStyleId: 'Normal' }, atom))).toBe(true)
    expect(allowed(doc(centerStops, {}, atom, { wordStyleAssets: {} }))).toBe(true)
  })

  it('reports eligibility without claiming layout (geometry may still refuse)', () => {
    // Text length/position is not part of this policy: tail fit, wrapping,
    // unmeasurable fonts and right/center stop overflow are the measured
    // geometry pass's independent refusal, so eligibility stays true and the
    // toolbar remains reachable.
    const overflowing = doc(centerStops, {}, [schema.text('x'.repeat(400))])
    expect(allowed(overflowing)).toBe(true)
    expect(allowed(overflowing, 400, 400)).toBe(true)
  })
})
