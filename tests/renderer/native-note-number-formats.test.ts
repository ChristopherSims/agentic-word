// @vitest-environment jsdom
import { describe, expect, it } from 'vitest'
import { projectNativeEndnotes, projectNativeNoteNumbers } from '../../src/renderer/utils/native-note-projection'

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
})
