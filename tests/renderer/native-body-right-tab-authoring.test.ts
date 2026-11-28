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
const allowed = (model = doc(rightStops), from = 2, to = from) =>
  canAuthorNativeBodyTab(TextSelection.create(model, from, to))

describe('bounded native body-tab authoring policy: uniform explicit right stops', () => {
  it('allows uniformly right-aligned explicit stops', () => {
    expect(allowed(doc(rightStops))).toBe(true)
    expect(allowed(doc([{ position: 1440, alignment: 'right' }]))).toBe(true)
  })

  it('allows the same uniformly right stops once a source-proven atom is present', () => {
    expect(allowed(doc(rightStops, {}, [
      schema.text('A'), schema.nodes.wordTab.create(), schema.text('B')
    ]))).toBe(true)
  })

  it('keeps uniformly left-aligned stops allowed (unchanged behavior)', () => {
    expect(allowed(doc(leftStops))).toBe(true)
    expect(allowed(doc([{ position: 1440, alignment: 'left' }]))).toBe(true)
  })

  it.each([
    { label: 'decimal', tabs: [{ position: 1440, alignment: 'decimal' }] },
    { label: 'bar', tabs: [{ position: 1440, alignment: 'bar' }] },
    { label: 'clear', tabs: [{ position: 1440, alignment: 'clear' }] },
    { label: 'right then decimal', tabs: [rightStops[0], { position: 2880, alignment: 'decimal' }] },
    { label: 'bar then left', tabs: [{ position: 1440, alignment: 'bar' }, leftStops[1]] },
    { label: 'center then unproven clear leader', tabs: [{ position: 1440, alignment: 'center' }, { position: 2880, alignment: 'clear', leader: 'dot' }] },
    { label: 'start (unknown kind)', tabs: [{ position: 1440, alignment: 'start' }] }
  ])('still refuses unsupported and unknown stop kinds ($label)', ({ tabs }) => {
    expect(allowed(doc(tabs))).toBe(false)
  })

  it.each([
    { label: 'left then right', tabs: [leftStops[0], rightStops[1]] },
    { label: 'right then left', tabs: [rightStops[0], leftStops[1]] },
    { label: 'center then right', tabs: [{ position: 1440, alignment: 'center' }, rightStops[1]] }
  ])('now allows mixed provable left/right/center stop kinds ($label)', ({ tabs }) => {
    expect(allowed(doc(tabs))).toBe(true)
    expect(allowed(doc(tabs), 2, 3)).toBe(true)
  })

  it.each(['unproven', 'wave'])('refuses a right stop with a %s leader', leader => {
    expect(allowed(doc([{ position: 1440, alignment: 'right', leader }]))).toBe(false)
    expect(allowed(doc([{ position: 1440, alignment: 'right' }, { position: 2880, alignment: 'right', leader }]))).toBe(false)
  })

  it.each(['hyphen', 'middleDot'])('now allows a patterned %s leader on right stops', leader => {
    expect(allowed(doc([{ position: 1440, alignment: 'right', leader }]))).toBe(true)
    expect(allowed(doc([rightStops[0], { position: 2880, alignment: 'right', leader }]))).toBe(true)
  })

  it.each(['dot', 'none'])('allows an explicit %s leader on right stops', leader => {
    expect(allowed(doc([{ position: 1440, alignment: 'right', leader }]))).toBe(true)
    expect(allowed(doc([rightStops[0], { position: 2880, alignment: 'right', leader }]))).toBe(true)
  })

  it('refuses missing, default and zero explicit stops', () => {
    expect(allowed(doc([], { wordParagraphFormat: { version: 1 } }))).toBe(false)
    expect(allowed(doc([], { wordParagraphFormat: null }))).toBe(false)
    expect(allowed(doc([{ position: 0, alignment: 'right' }]))).toBe(false)
  })

  it('refuses duplicate or out-of-order right positions', () => {
    expect(allowed(doc([rightStops[1], rightStops[0]]))).toBe(false)
    expect(allowed(doc([rightStops[0], rightStops[0]]))).toBe(false)
  })

  it('bounds resulting right tabs while permitting replacement of a selected tab', () => {
    const saturated = doc(rightStops, {}, [
      schema.text('A'), schema.nodes.wordTab.create(), schema.text('B'), schema.nodes.wordTab.create()
    ])
    expect(allowed(saturated)).toBe(false)
    expect(allowed(saturated, 2, 3)).toBe(true)
    const single = doc([{ position: 1440, alignment: 'right' }], {}, [
      schema.text('A'), schema.nodes.wordTab.create()
    ])
    expect(allowed(single)).toBe(false)
    expect(allowed(single, 2, 3)).toBe(true)
  })

  it('holds the max-32 resulting-tab ceiling for large right stop sets', () => {
    const manyStops = Array.from({ length: 33 }, (_, index) => ({ position: (index + 1) * 100, alignment: 'right' }))
    const under = doc(manyStops, {}, Array.from({ length: 31 }, () => schema.nodes.wordTab.create()))
    expect(allowed(under)).toBe(true)
    const atLimit = doc(manyStops, {}, Array.from({ length: 32 }, () => schema.nodes.wordTab.create()))
    expect(allowed(atLimit)).toBe(false)
  })

  it.each(['center', 'right', 'justify'])('still refuses unproven paragraph alignment for right stops: %s', textAlign => {
    expect(allowed(doc(rightStops, { textAlign }))).toBe(false)
  })

  it.each(['wordNumbering', 'wordNumberingLabel'])('still refuses %s with right stops', attr => {
    expect(allowed(doc(rightStops, { [attr]: attr === 'wordNumbering' ? { numId: 1 } : '1.' }))).toBe(false)
  })

  it.each([{ bidi: true }, { left: 720 }, { right: 720 }, { firstLine: 360 }, { hanging: 360 }])(
    'still refuses unmodeled paragraph placement with right stops %o', flags => {
      expect(allowed(doc(rightStops, { wordParagraphFormat: { version: 1, tabs: rightStops, ...flags } }))).toBe(false)
    })

  it('still refuses columned, nested and mixed-object paragraphs with right stops', () => {
    expect(allowed(doc(rightStops, {}, undefined, { wordSections: { sections: [{ columns: { count: 2 } }] } }))).toBe(false)
    const nested = schema.nodes.doc.create(null, schema.nodes.blockquote.create(null, doc(rightStops).firstChild))
    expect(allowed(nested, 3)).toBe(false)
    expect(allowed(doc(rightStops, {}, [schema.text('A'), schema.nodes.citation.create({ sourceId: 'src-1' })]))).toBe(false)
    expect(allowed(doc(rightStops, {}, [schema.text('A'), schema.nodes.inlinePageBreak.create()]))).toBe(false)
    expect(allowed(doc(rightStops, {}, [schema.text('A'), schema.nodes.hardBreak.create()]))).toBe(false)
  })

  it('still refuses unresolved styles without a source-proven atom and keeps the atom exception', () => {
    const atom = [schema.text('A'), schema.nodes.wordTab.create()]
    expect(allowed(doc(rightStops, {}, undefined, { wordStyles: {} }))).toBe(false)
    expect(allowed(doc(rightStops, { wordStyleId: 'Normal' }))).toBe(false)
    expect(allowed(doc(rightStops, {}, atom, { wordStyles: {} }))).toBe(true)
    expect(allowed(doc(rightStops, { wordStyleId: 'Normal' }, atom))).toBe(true)
    expect(allowed(doc(leftStops, {}, atom, { wordStyleAssets: {} }))).toBe(true)
    expect(allowed(doc(leftStops, {}, undefined, { wordStyleAssets: {} }))).toBe(false)
  })

  it('reports eligibility without claiming layout (geometry may still refuse)', () => {
    // Text length/position is not part of this policy: tail fit, wrapping and
    // unmeasurable fonts are the measured geometry pass's independent refusal,
    // so eligibility stays true and the toolbar remains reachable.
    const overflowing = doc(rightStops, {}, [schema.text('x'.repeat(400))])
    expect(allowed(overflowing)).toBe(true)
    expect(allowed(overflowing, 400, 400)).toBe(true)
  })
})
