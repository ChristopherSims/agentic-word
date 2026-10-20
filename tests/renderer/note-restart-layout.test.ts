// @vitest-environment jsdom
import { describe, expect, it } from 'vitest'
import { assignRestartedNoteLabels, assignSectionRestartedNoteLabels, type NoteOccurrence } from '../../src/renderer/utils/note-restart-layout'
import { extractNotes } from '../../src/renderer/utils/ooxml-layout-dom'
import { projectNativeNoteNumbers } from '../../src/renderer/utils/native-note-projection'
import type { WordNumberingLayoutProjection } from '../../src/shared/word-numbering-layout'

const policy = (restart: 'continuous' | 'eachPage' | 'eachSect', start = 3): WordNumberingLayoutProjection['notePolicies'][number] =>
  ({ footnotes: { numFmt: 'upperRoman', numStart: start, numRestart: restart },
    endnotes: { numFmt: 'decimalZero', numStart: 1, numRestart: restart } })
const refs: NoteOccurrence[] = [
  { id: 'a', kind: 'footnotes', section: 0, anchorId: 'ref-a' },
  { id: 'b', kind: 'footnotes', section: 0, anchorId: 'ref-b' },
  { id: 'c', kind: 'footnotes', section: 1, anchorId: 'ref-c' }
]
const positions = (pages = [0, 1, 1]) => refs.map((ref, index) => ({ anchorId: ref.anchorId, pageIndex: pages[index], xPx: 0, yPx: 0 }))
describe('measured note restarts', () => {
  it('restarts by actual physical page, including continuous sections sharing a page', () => {
    expect([...assignRestartedNoteLabels(refs, [policy('eachPage'), policy('eachPage')], positions()).values()]).toEqual(['III', 'III', 'IV'])
  })
  it('restarts by source section even when sections share a physical page', () => {
    expect([...assignRestartedNoteLabels(refs, [policy('eachSect'), policy('eachSect', 7)], positions([0, 0, 0])).values()]).toEqual(['III', 'IV', 'VII'])
  })
  it('keeps continuous numbering across source sections', () => {
    expect([...assignRestartedNoteLabels(refs, [policy('continuous'), policy('continuous')], positions()).values()]).toEqual(['III', 'IV', 'V'])
  })
  it('keeps footnote and endnote counter pools independent', () => {
    const mixed: NoteOccurrence[] = [...refs, { id: 'a', kind: 'endnotes', section: 0, anchorId: 'end-a' }]
    const measured = [...positions(), { anchorId: 'end-a', pageIndex: 0, xPx: 0, yPx: 0 }]
    expect(assignRestartedNoteLabels(mixed, [policy('eachPage'), policy('eachPage')], measured).get('endnotes:a')).toBe('01')
  })
  it('refuses missing measurements and identities crossing restart boundaries', () => {
    expect(() => assignRestartedNoteLabels(refs, [policy('eachPage')], [])).toThrow(/occurrence/)
    const duplicate = { ...refs[0], anchorId: 'duplicate' }
    expect(() => assignRestartedNoteLabels([...refs, duplicate], [policy('eachPage'), policy('eachPage')],
      [...positions(), { anchorId: 'duplicate', pageIndex: 2, xPx: 0, yPx: 0 }])).toThrow(/boundary/)
  })
  it('preserves formatted superscripts, body labels and main-owned measurement identities', () => {
    const root = new DOMParser().parseFromString('<p>Body<footnote-reference id="a" number="III" data-word-measured-id="ref-a" data-word-measured-note="true"></footnote-reference></p><div class="footnote-content" data-footnote-id="a" number="III"><p>Note</p></div>', 'text/html')
    const notes = extractNotes(root.body)
    expect(root.querySelector('sup')?.textContent).toBe('III')
    expect(root.querySelector('sup')?.getAttribute('data-word-measured-id')).toBe('ref-a')
    expect(notes.footnotes[0].html).toContain('III</sup>Note')
  })
  it('renders a projected custom mark exactly once in the measured print flow', () => {
    // Shape produced by the main-owned numbering projection: the literal source
    // run is consumed and the reference element owns the mark display.
    const html = '<p>Title<footnote-reference id="fn-word-footnote-2" number="2" data-word-measured-id="lexicon-note-reference-2"' +
      ' data-word-measured-note="true" data-ooxml-note-section="0" data-ooxml-note-custom-mark="†"></footnote-reference></p>' +
      '<p>Body<footnote-reference id="fn-word-footnote-1" number="1" data-word-measured-id="lexicon-note-reference-1"' +
      ' data-word-measured-note="true" data-ooxml-note-section="0"></footnote-reference></p>' +
      '<div class="footnote-content" data-footnote-id="fn-word-footnote-2" number="2">Marked note</div>' +
      '<div class="footnote-content" data-footnote-id="fn-word-footnote-1" number="1">Plain note</div>'
    const root = new DOMParser().parseFromString(html, 'text/html')
    projectNativeNoteNumbers(root.body, { version: 1, footnotes: {
      numFmt: 'upperRoman', numStart: 3,
      notes: [{ id: 'fn-word-footnote-2', noteId: 2 }, { id: 'fn-word-footnote-1', noteId: 1 }]
    } })
    const notes = extractNotes(root.body)
    // The mark appears exactly once in the measured flow, and the plain
    // reference keeps the source start because the mark consumed no counter.
    const markers = Array.from(root.querySelectorAll('sup')).map(marker => marker.textContent)
    expect(markers).toEqual(['†', 'III'])
    expect((root.body.textContent ?? '').split('†')).toHaveLength(2)
    // The note body carries the same mark, never a counter value.
    expect(notes.footnotes[0].html).toContain('†</sup>Marked note')
    expect(notes.footnotes[1].html).toContain('III</sup>Plain note')
  })

  it('keeps literal custom marks out of every restart pool and needs no measurement', () => {
    const mixed: NoteOccurrence[] = [
      { id: 'm', kind: 'footnotes', section: 0, anchorId: '', customMark: '†' },
      ...refs
    ]
    const labels = assignRestartedNoteLabels(mixed, [policy('eachPage'), policy('eachPage')], positions())
    expect(labels.get('footnotes:m')).toBe('†')
    // The mark neither consumes a counter nor shifts the stream after it.
    expect([labels.get('footnotes:a'), labels.get('footnotes:b'), labels.get('footnotes:c')]).toEqual(['III', 'III', 'IV'])
    expect(() => assignRestartedNoteLabels([{ ...mixed[0], customMark: 'x'.repeat(33) }], [policy('eachPage')], []))
      .toThrow(/bounded literal mark/)
    expect(() => assignRestartedNoteLabels([
      { id: 'm', kind: 'footnotes', section: 0, anchorId: '', customMark: '†' },
      { id: 'm', kind: 'footnotes', section: 0, anchorId: '', customMark: '‡' }
    ], [policy('eachPage')], [])).toThrow(/ambiguous/)
  })
})

describe('live-canvas note labels (unmeasured)', () => {
  const canvasRefs = [
    { id: 'a', kind: 'footnotes' as const, section: 0 },
    { id: 'b', kind: 'footnotes' as const, section: 0 },
    { id: 'c', kind: 'footnotes' as const, section: 1 }
  ]
  it('formats continuous labels from numFmt and numStart without measurements', () => {
    const labels = assignSectionRestartedNoteLabels(canvasRefs, [policy('continuous'), policy('continuous')])
    expect([...labels.values()]).toEqual(['III', 'IV', 'V'])
  })
  it('restarts per source section without physical page proofs', () => {
    const labels = assignSectionRestartedNoteLabels(canvasRefs, [policy('eachSect'), policy('eachSect', 7)])
    expect([...labels.values()]).toEqual(['III', 'IV', 'VII'])
  })
  it('keeps custom marks verbatim without consuming a canvas counter', () => {
    const mixed = [{ id: 'm', kind: 'footnotes' as const, section: 0, customMark: '†' }, ...canvasRefs]
    const labels = assignSectionRestartedNoteLabels(mixed, [policy('eachSect'), policy('eachSect', 7)])
    expect(labels.get('footnotes:m')).toBe('†')
    expect([labels.get('footnotes:a'), labels.get('footnotes:b'), labels.get('footnotes:c')]).toEqual(['III', 'IV', 'VII'])
    expect(() => assignSectionRestartedNoteLabels(
      [{ id: 'm', kind: 'footnotes', section: 0, customMark: 'x'.repeat(33) }], [policy('continuous')])).toThrow(/bounded literal mark/)
    expect(() => assignSectionRestartedNoteLabels([
      { id: 'm', kind: 'footnotes', section: 0, customMark: '†' },
      { id: 'm', kind: 'footnotes', section: 1, customMark: '‡' }
    ], [policy('continuous'), policy('continuous')])).toThrow(/ambiguous/)
  })
  it('fails closed for page restarts, missing policies and boundary crossings', () => {
    expect(() => assignSectionRestartedNoteLabels(canvasRefs, [policy('eachPage'), policy('eachPage')]))
      .toThrow(/measured page occurrences/)
    expect(() => assignSectionRestartedNoteLabels(canvasRefs, [policy('continuous')])).toThrow(/policy/)
    expect(() => assignSectionRestartedNoteLabels([
      { id: 'a', kind: 'footnotes', section: 0 }, { id: 'a', kind: 'footnotes', section: 1 }
    ], [policy('eachSect'), policy('eachSect')])).toThrow(/boundary/)
    // A repeated reference in the same section keeps its first label.
    const repeated = assignSectionRestartedNoteLabels([
      { id: 'a', kind: 'footnotes', section: 0 }, { id: 'a', kind: 'footnotes', section: 0 },
      { id: 'b', kind: 'footnotes', section: 0 }
    ], [policy('continuous')])
    expect([repeated.get('footnotes:a'), repeated.get('footnotes:b')]).toEqual(['III', 'IV'])
  })
})
