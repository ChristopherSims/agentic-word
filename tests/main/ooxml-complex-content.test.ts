import { describe, expect, it } from 'vitest'
import {
  isWordTableLayout, isWordImageBinding, isWordAnchoredImage, isWordNotes,
  emuToPixels, pixelsToEmu
} from '../../src/shared/ooxml-complex-content'

const checksum = 'sha256:' + 'a'.repeat(64)
const binding = { version: 1, relationshipId: 'rId10', partName: 'word/media/image1.png',
  checksum, mediaType: 'image/png', widthEmu: 1905000, heightEmu: 952500 }

describe('ooxml-complex-content contracts', () => {
  it('converts EMU and pixels both ways', () => {
    expect(emuToPixels(952500)).toBe(100)
    expect(pixelsToEmu(100)).toBe(952500)
    expect(pixelsToEmu(emuToPixels(1905000))).toBe(1905000)
  })

  it('validates table layout metadata with bounds', () => {
    expect(isWordTableLayout({ version: 1, columns: [2160, 2160], layout: 'fixed', width: 4320, styleId: 'Grid' })).toBe(true)
    expect(isWordTableLayout({ version: 1, columns: [] })).toBe(true)
    expect(isWordTableLayout({ version: 2, columns: [1] })).toBe(false)
    expect(isWordTableLayout({ version: 1, columns: [0] })).toBe(false)
    expect(isWordTableLayout({ version: 1, columns: [31681] })).toBe(false)
    expect(isWordTableLayout({ version: 1, columns: Array(65).fill(15) })).toBe(false)
    expect(isWordTableLayout({ version: 1, columns: [15], layout: 'weird' })).toBe(false)
    expect(isWordTableLayout({ version: 1, columns: [15], extra: 1 })).toBe(false)
    expect(isWordTableLayout(null)).toBe(false)
  })

  it('validates image bindings against strict shapes', () => {
    expect(isWordImageBinding(binding)).toBe(true)
    expect(isWordImageBinding({ ...binding, alt: 'Caption' })).toBe(true)
    expect(isWordImageBinding({ ...binding, checksum: 'md5:abc' })).toBe(false)
    expect(isWordImageBinding({ ...binding, partName: '../escape.png' })).toBe(false)
    expect(isWordImageBinding({ ...binding, partName: 'word/media/x.svg' })).toBe(false)
    expect(isWordImageBinding({ ...binding, mediaType: 'image/svg+xml' })).toBe(false)
    expect(isWordImageBinding({ ...binding, widthEmu: 0 })).toBe(false)
    expect(isWordImageBinding({ ...binding, relationshipId: 'bad id!' })).toBe(false)
    expect(isWordImageBinding({ ...binding, alt: 'x'.repeat(501) })).toBe(false)
  })

  it('validates anchored image metadata', () => {
    const anchored = { ...binding, wrap: 'square', behindDoc: false }
    expect(isWordAnchoredImage(anchored)).toBe(true)
    expect(isWordAnchoredImage({ ...anchored, wrap: 'invalid' })).toBe(false)
    expect(isWordAnchoredImage({ ...anchored, behindDoc: 'yes' })).toBe(false)
  })

  it('validates note metadata including numbering and bindings', () => {
    const notes = { version: 1, footnotes: {
      partName: 'word/footnotes.xml', checksum,
      numFmt: 'lowerLetter', numStart: 2, numRestart: 'continuous',
      notes: [{ id: 'fn-word-footnote-1', noteId: 1 }, { id: 'fn-a', noteId: 9, readOnly: true }] } }
    expect(isWordNotes(notes)).toBe(true)
    expect(isWordNotes({ version: 1 })).toBe(false) // no stories
    expect(isWordNotes({ ...notes, footnotes: { ...notes.footnotes, numRestart: 'never' } })).toBe(false)
    expect(isWordNotes({ ...notes, footnotes: { ...notes.footnotes, notes: [{ id: 'fn-a', noteId: 1 }, { id: 'fn-b', noteId: 1 }] } })).toBe(false)
    expect(isWordNotes({ ...notes, footnotes: { ...notes.footnotes, notes: [{ id: 'bad', noteId: 1 }] } })).toBe(false)
    expect(isWordNotes({ ...notes, footnotes: { ...notes.footnotes, notes: [{ id: 'fn-a', noteId: 0 }] } })).toBe(false)
    expect(isWordNotes({ ...notes, footnotes: { partName: 'word/footnotes.xml' } })).toBe(false) // checksum required with part
    expect(isWordNotes({ version: 1, footnotes: { notes: [{ id: 'fn-new' }] } })).toBe(true) // unbound new note
  })
})
