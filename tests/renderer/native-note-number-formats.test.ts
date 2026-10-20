// @vitest-environment jsdom
import { describe, expect, it } from 'vitest'
import { collectCanvasNoteReferences, computeCanvasNoteLabels, projectNativeEndnotes, projectNativeNoteNumbers,
  type CanvasDocLike } from '../../src/renderer/utils/native-note-projection'

function fixture(count: number) {
  const root = document.createElement('div')
  root.innerHTML = Array.from({ length: count }, (_, i) =>
    `<footnote-reference id="fn-${i}" number="${i + 1}"></footnote-reference><div class="footnote-content" data-footnote-id="fn-${i}" number="${i + 1}">Body ${i}</div>`).join('')
  return root
}
const catalog = (numFmt: string, count: number, extra = {}) => ({
  version: 1, footnotes: { numFmt, notes: Array.from({ length: count }, (_, i) => ({ id: `fn-${i}` })), ...extra }
})
describe('native note number projection', () => {
  it('uses exact new formats for both reference and body and refuses circled overflow', () => {
    for (const [format, start, expected] of [
      ['hex', 15, ['F', '10']], ['decimalFullWidth', 9, ['９', '１０']],
      ['decimalEnclosedCircle', 19, ['⑲', '⑳']]
    ] as const) {
      const root = fixture(2)
      projectNativeNoteNumbers(root, catalog(format, 2, { numStart: start }))
      expect(Array.from(root.querySelectorAll('footnote-reference')).map(ref => ref.getAttribute('number'))).toEqual(expected)
      expect(Array.from(root.querySelectorAll('.footnote-content')).map(ref => ref.getAttribute('number'))).toEqual(expected)
    }
    expect(() => projectNativeNoteNumbers(fixture(2), catalog('decimalEnclosedCircle', 2, { numStart: 20 }))).toThrow(/1..20/)
  })
  it('projects Chicago symbols and bounded repeated symbols without changing identities', () => {
    const root = fixture(7)
    projectNativeNoteNumbers(root, catalog('chicago', 7))
    expect(Array.from(root.querySelectorAll('footnote-reference')).map(ref => ref.getAttribute('number')))
      .toEqual(['*', '†', '‡', '§', '‖', '¶', '**'])
    expect(root.querySelector('[data-footnote-id="fn-6"]')?.getAttribute('number')).toBe('**')
    expect(root.querySelector('footnote-reference')?.getAttribute('id')).toBe('fn-0')
  })
  it('projects zero padding and continues a single repeated reference number', () => {
    const root = fixture(2)
    root.insertAdjacentHTML('beforeend', '<footnote-reference id="fn-0" number="1"></footnote-reference>')
    projectNativeNoteNumbers(root, catalog('decimalZero', 2, { numStart: 0 }))
    expect(Array.from(root.querySelectorAll('footnote-reference')).map(ref => ref.getAttribute('number')))
      .toEqual(['00', '01', '00'])
  })
  it('projects endnote labels independently and refuses unsupported restarts/formats', () => {
    const root = fixture(2)
    const notes = { version: 1, endnotes: { numFmt: 'upperRoman', notes: [{ id: 'fn-0' }, { id: 'fn-1' }] } }
    projectNativeEndnotes(root, notes); projectNativeNoteNumbers(root, notes)
    expect(root.querySelector('endnote-reference')?.getAttribute('number')).toBe('I')
    expect(() => projectNativeNoteNumbers(fixture(1), catalog('chicago', 1, { numRestart: 'eachPage' }))).toThrow(/occurrence/)
    expect(() => projectNativeNoteNumbers(fixture(1), catalog('unmodeled', 1))).toThrow(/format/)
  })
  it('keeps literal custom marks out of the numbering stream', () => {
    const root = document.createElement('div')
    root.innerHTML = '<footnote-reference id="fn-0" number="1" data-ooxml-note-custom-mark="†"></footnote-reference>' +
      '<div class="footnote-content" data-footnote-id="fn-0" number="1">Marked</div>' +
      '<footnote-reference id="fn-1" number="2"></footnote-reference>' +
      '<div class="footnote-content" data-footnote-id="fn-1" number="2">Plain</div>'
    projectNativeNoteNumbers(root, catalog('decimal', 2))
    expect(Array.from(root.querySelectorAll('footnote-reference')).map(ref => ref.getAttribute('number')))
      .toEqual(['†', '1'])
    expect(root.querySelector('[data-footnote-id="fn-0"]')?.getAttribute('number')).toBe('†')
    expect(root.querySelector('[data-footnote-id="fn-1"]')?.getAttribute('number')).toBe('1')
    // Bounded and identity-bound: an unbounded or unidentified mark refuses.
    const unbounded = fixture(1)
    unbounded.insertAdjacentHTML('afterbegin', '<footnote-reference id="fn-0" data-ooxml-note-custom-mark="' + 'x'.repeat(33) + '"></footnote-reference>')
    expect(() => projectNativeNoteNumbers(unbounded, catalog('decimal', 1))).toThrow(/bounded literal mark/)
    const anonymous = fixture(1)
    anonymous.insertAdjacentHTML('afterbegin', '<footnote-reference data-ooxml-note-custom-mark="†"></footnote-reference>')
    expect(() => projectNativeNoteNumbers(anonymous, catalog('decimal', 1))).toThrow(/source note identity/)
  })
})

describe('live-canvas source-formatted note labels', () => {
  /** Minimal canonical-document shape: two body paragraphs plus note blocks. */
  const canvasDoc = (inlines: Array<Array<Record<string, unknown>>>, attrs: Record<string, unknown>): CanvasDocLike => ({
    attrs,
    blocks: inlines.map((list, index) => ({ attrs: { wordBlock: index }, inlines: list as never }))
  })
  const wordNotes = (numFmt: string, extra: Record<string, unknown> = {}) => ({
    version: 1,
    footnotes: { numFmt, notes: [
      { id: 'fn-word-footnote-1', noteId: 1 }, { id: 'fn-word-footnote-2', noteId: 2 },
      { id: 'fn-word-footnote-3', noteId: 3 }, { id: 'fn-word-footnote-4', noteId: 4 }
    ], ...extra }
  })
  const ref = (noteId: number) => ({ type: 'footnoteReference', attrs: { id: `fn-word-footnote-${noteId}`, number: noteId } })
  const text = (value: string) => ({ type: 'text', text: value })

  it('computes exact upperRoman labels and owns custom marks without consuming a counter', () => {
    const doc = canvasDoc([
      [text('Plain one'), ref(1)],
      [text('Marked'), ref(2), text('†')],
      [text('Plain two'), ref(3)],
      [text('Double marked'), ref(4), text('‡')]
    ], { wordNotes: wordNotes('upperRoman', { numStart: 3 }) })
    const references = collectCanvasNoteReferences(doc)!
    expect(references.map(reference => reference.customMark ?? null)).toEqual([null, '†', null, '‡'])
    const labels = computeCanvasNoteLabels(references, doc.attrs!.wordNotes)
    expect([...labels.values()]).toEqual(['III', '†', 'IV', '‡'])
  })
  it('never treats prose or mixed text next to a reference as a custom mark', () => {
    const doc = canvasDoc([
      [ref(1), text('Note text')],
      [ref(2), text('† then prose')],
      [ref(3), text('2')]
    ], { wordNotes: wordNotes('decimal') })
    const references = collectCanvasNoteReferences(doc)!
    expect(references.every(reference => reference.customMark === undefined)).toBe(true)
    expect([...computeCanvasNoteLabels(references, doc.attrs!.wordNotes).values()]).toEqual(['1', '2', '3'])
  })
  it('restarts per source section from captured section anchors', () => {
    const doc = canvasDoc(
      [[ref(1)], [ref(2)], [ref(3)]],
      {
        wordNotes: wordNotes('upperRoman', { numRestart: 'eachSect', numStart: 3 }),
        wordSections: { version: 1, sections: [{ version: 1, layout: null, anchor: 1 }, { version: 1, layout: null, anchor: -1 }] }
      })
    const references = collectCanvasNoteReferences(doc)!
    expect(references.map(reference => reference.section)).toEqual([0, 0, 1])
    expect([...computeCanvasNoteLabels(references, doc.attrs!.wordNotes).values()]).toEqual(['III', 'IV', 'III'])
  })
  it('falls back for documents without captured notes and fails closed otherwise', () => {
    expect(collectCanvasNoteReferences(canvasDoc([[ref(1)]], {}))).toBeNull()
    const paged = canvasDoc([[ref(1)]], { wordNotes: wordNotes('decimal', { numRestart: 'eachPage' }) })
    const references = collectCanvasNoteReferences(paged)!
    expect(() => computeCanvasNoteLabels(references, paged.attrs!.wordNotes)).toThrow(/measured page occurrences/)
    const unbound = canvasDoc([[{ ...ref(1), attrs: { id: 'fn-local', number: 9 } }]],
      { wordNotes: wordNotes('decimal', { numRestart: 'eachSect' }), wordSections: { version: 1, sections: [{ version: 1, layout: null, anchor: -1 }] } })
    // Locally inserted references stay outside the source stream; section
    // restart still needs every block bound.
    expect(collectCanvasNoteReferences(unbound)).toEqual([])
    const noSections = canvasDoc([[ref(1)]], { wordNotes: wordNotes('decimal', { numRestart: 'eachSect' }) })
    expect(() => collectCanvasNoteReferences(noSections)).toThrow(/sections/)
    const unboundBlock = canvasDoc([[ref(1)]], {
      wordNotes: wordNotes('decimal', { numRestart: 'eachSect' }),
      wordSections: { version: 1, sections: [{ version: 1, layout: null, anchor: -1 }] }
    })
    unboundBlock.blocks[0].attrs = {}
    expect(() => collectCanvasNoteReferences(unboundBlock)).toThrow(/section/)
    const badFormat = canvasDoc([[ref(1)]], { wordNotes: wordNotes('unmodeled') })
    expect(() => computeCanvasNoteLabels(collectCanvasNoteReferences(badFormat)!, badFormat.attrs!.wordNotes)).toThrow(/format/)
  })
  it('projects endnote kinds independently with their lowerRoman default', () => {
    const doc = canvasDoc([[ref(1), { type: 'footnoteReference', attrs: { id: 'fn-word-endnote-1', number: 1 } }]], {
      wordNotes: {
        version: 1,
        footnotes: { numFmt: 'decimal', notes: [{ id: 'fn-word-footnote-1', noteId: 1 }] },
        endnotes: { notes: [{ id: 'fn-word-endnote-1', noteId: 1 }] }
      }
    })
    const references = collectCanvasNoteReferences(doc)!
    expect(references.map(reference => reference.kind)).toEqual(['footnotes', 'endnotes'])
    expect([...computeCanvasNoteLabels(references, doc.attrs!.wordNotes).values()]).toEqual(['1', 'i'])
  })
  it('ignores trailing note-body blocks without wordBlock when wordSections is present', () => {
    const doc = canvasDoc([[ref(1)], [ref(2), text('†')]], {
      wordNotes: wordNotes('upperRoman', { numStart: 3 }),
      wordSections: { version: 1, sections: [{ version: 1, layout: null, anchor: -1 }] }
    })
    doc.blocks.push({ attrs: {}, inlines: [text('Footnote body text')] })
    const references = collectCanvasNoteReferences(doc)!
    expect([...computeCanvasNoteLabels(references, doc.attrs!.wordNotes).values()]).toEqual(['III', '†'])
  })
})
