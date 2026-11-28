// @vitest-environment jsdom
import { afterEach, describe, expect, it } from 'vitest'
import { Editor } from '@tiptap/core'
import StarterKit from '../../src/shared/editor-starter-kit'
import { CanonicalSchemaExtensions } from '../../src/shared/canonical-schema'
import { WordSourceReferences } from '../../src/shared/word-fidelity'
import { BlockIdentities } from '../../src/shared/block-identities'
import {
  editorGeometryFromWordPageLayout, resolveEditorPageSections, TWIPS_PER_PIXEL
} from '../../src/renderer/utils/editor-pagination-sections'
import { notePageReservations, sameNoteReservations } from '../../src/renderer/utils/editor-note-reservation'
import type { EditorPageGeometry } from '../../src/renderer/utils/editor-page-layout'
import type { WordPageLayout } from '../../src/shared/word-formatting'

const fallback: EditorPageGeometry = { width: 816, height: 1056, top: 40, bottom: 40, left: 40, right: 40, gap: 24 }
const portrait: WordPageLayout = { version: 1, width: 12240, height: 15840, top: 1440, right: 1440, bottom: 1440, left: 1440, header: 720, footer: 720 }
const sections = (...catalog: unknown[]) => ({ version: 1, sections: catalog })

const editors: Editor[] = []
afterEach(() => editors.splice(0).forEach(editor => editor.destroy()))

function document(attrs: Record<string, unknown>, blocks: Array<Record<string, unknown>>) {
  const editor = new Editor({
    extensions: [StarterKit, ...CanonicalSchemaExtensions, WordSourceReferences, BlockIdentities],
    content: { type: 'doc', attrs, content: blocks }
  })
  editors.push(editor)
  return editor.state.doc
}

const paragraph = (wordBlock: number | null, blockId: string) => ({
  type: 'paragraph', attrs: { blockId, wordBlock }, content: [{ type: 'text', text: blockId }]
})

describe('editable page section resolution', () => {
  it('converts verified source geometry from twips and keeps the display gap', () => {
    expect(editorGeometryFromWordPageLayout({ ...portrait, gutter: 300 }, 24)).toEqual({
      width: 12240 / TWIPS_PER_PIXEL, height: 15840 / TWIPS_PER_PIXEL,
      top: 96, bottom: 96, left: (1440 + 300) / TWIPS_PER_PIXEL, right: 96, gap: 24
    })
  })

  it('falls back to the single global geometry without a captured catalog', () => {
    const resolved = resolveEditorPageSections(document({}, [paragraph(null, 'a'), paragraph(null, 'b')]), fallback)
    expect(resolved.sections).toEqual([{ geometry: fallback }])
    expect(resolved.blockSections).toEqual([0, 0])
    expect(resolved.limitations).toEqual([])
  })

  it('maps captured section anchors through the same wordBlock indexing the print path uses', () => {
    const doc = document({
      wordSections: sections(
        { version: 1, anchor: 0, layout: portrait, breakType: 'nextPage' },
        { version: 1, anchor: -1, layout: { ...portrait, top: 2160 }, breakType: 'continuous' }
      )
    }, [paragraph(0, 'a'), paragraph(1, 'b'), paragraph(2, 'c')])
    const resolved = resolveEditorPageSections(doc, fallback)
    expect(resolved.limitations).toEqual([])
    expect(resolved.blockSections).toEqual([0, 1, 1])
    expect(resolved.sections[0].startType).toBe('nextPage')
    expect(resolved.sections[1].startType).toBe('continuous')
    expect(resolved.sections[1].geometry.top).toBe(2160 / TWIPS_PER_PIXEL)
  })

  it('maps authored section anchors by block index', () => {
    const doc = document({
      wordSections: sections(
        { version: 1, anchor: 0, layout: portrait },
        { version: 1, anchor: -1, layout: portrait }
      )
    }, [paragraph(null, 'a'), paragraph(null, 'b')])
    expect(resolveEditorPageSections(doc, fallback).blockSections).toEqual([0, 1])
  })

  it('refuses unproven geometry and unresolvable anchors', () => {
    const noGeometry = document({ wordSections: sections({ version: 1, anchor: -1, layout: null }) }, [paragraph(null, 'a')])
    expect(resolveEditorPageSections(noGeometry, fallback).limitations).toEqual(['sectionGeometryUnproven'])
    const missingAnchor = document({
      wordSections: sections(
        { version: 1, anchor: 9, layout: portrait },
        { version: 1, anchor: -1, layout: portrait }
      )
    }, [paragraph(0, 'a'), paragraph(1, 'b')])
    const missing = resolveEditorPageSections(missingAnchor, fallback)
    expect(missing.limitations).toEqual(['sectionAnchorUnresolved'])
    expect(missing.sections).toEqual([{ geometry: fallback }])
  })

  it('keeps mixed-width sections with an explicit reflow limitation', () => {
    const landscape = document({
      wordSections: sections(
        { version: 1, anchor: 0, layout: portrait },
        { version: 1, anchor: -1, layout: { ...portrait, width: 15840, height: 12240 } }
      )
    }, [paragraph(0, 'a'), paragraph(1, 'b')])
    const mixed = resolveEditorPageSections(landscape, fallback)
    expect(mixed.limitations).toEqual(['sectionWidthReflowUnsupported'])
    expect(mixed.sections).toHaveLength(2)
    expect(mixed.blockSections).toEqual([0, 1])
    expect(mixed.sections[1].geometry.width).toBe(15840 / TWIPS_PER_PIXEL)
    expect(mixed.sections[1].geometry.height).toBe(12240 / TWIPS_PER_PIXEL)
  })

  it('resolves equal-width and modeled unequal-width column sets and refuses overflowing ones', () => {
    const columned = document({
      wordSections: sections({
        version: 1, anchor: -1, layout: portrait,
        columns: { count: 3, space: 360, separator: true }
      })
    }, [paragraph(null, 'a')])
    const resolved = resolveEditorPageSections(columned, fallback)
    expect(resolved.limitations).toEqual([])
    expect(resolved.sections[0].columns).toEqual({ count: 3, gap: 360 / TWIPS_PER_PIXEL, separator: true })
    const defaulted = document({
      wordSections: sections({ version: 1, anchor: -1, layout: portrait, columns: { count: 2 } })
    }, [paragraph(null, 'a')])
    expect(resolveEditorPageSections(defaulted, fallback).sections[0].columns)
      .toEqual({ count: 2, gap: 720 / TWIPS_PER_PIXEL, separator: false })
    const validUnequal = document({
      wordSections: sections({
        version: 1, anchor: -1, layout: portrait,
        columns: {
          count: 2, equalWidth: false, separator: true,
          widths: [{ width: 3600, space: 720 }, { width: 5040 }]
        }
      })
    }, [paragraph(null, 'a')])
    const unequalResolved = resolveEditorPageSections(validUnequal, fallback)
    expect(unequalResolved.limitations).toEqual([])
    expect(unequalResolved.sections[0].columns).toEqual({
      count: 2,
      gap: 720 / TWIPS_PER_PIXEL,
      separator: true,
      widths: [3600 / TWIPS_PER_PIXEL, 5040 / TWIPS_PER_PIXEL],
      gaps: [720 / TWIPS_PER_PIXEL]
    })
    const overflowingUnequal = document({
      wordSections: sections({
        version: 1, anchor: -1, layout: portrait,
        columns: { count: 2, equalWidth: false, widths: [{ width: 4000 }, { width: 6000 }] }
      })
    }, [paragraph(null, 'a')])
    const refused = resolveEditorPageSections(overflowingUnequal, fallback)
    expect(refused.limitations).toEqual(['sectionUnequalColumnsUnsupported'])
    expect(refused.sections[0].columns).toBeUndefined()
  })
})

describe('editable note reservations', () => {
  const reference = new Map([['fn-a', { fragment: 0 }], ['fn-b', { fragment: 1 }], ['fn-c', { fragment: 2 }]])
  const pages = [0, 0, 1]

  it('reserves only source-proven page-bottom notes with a measured reference', () => {
    const reservations = notePageReservations([
      { id: 'fn-a', height: 40, reserve: true },
      { id: 'fn-b', height: 30, reserve: false },
      { id: 'fn-missing', height: 500, reserve: true }
    ], reference, pages, [976, 976], 96)
    expect(reservations).toEqual([40, 0])
  })

  it('attributes a reference inside a table row to the page that row lands on', () => {
    const tableReference = new Map([['fn-table', { fragment: 0, row: 30 }]])
    const tableRowPage = (fragment: number, row: number) => fragment === 0 && row >= 24 ? 1 : 0
    expect(notePageReservations([{ id: 'fn-table', height: 60, reserve: true }],
      tableReference, [0, 0], [976, 976], 96, tableRowPage)).toEqual([0, 60])
    // Two notes on the same measured row share that row's page.
    expect(notePageReservations([
      { id: 'fn-table', height: 60, reserve: true },
      { id: 'fn-table-2', height: 20, reserve: true }
    ], new Map([['fn-table', { fragment: 0, row: 30 }], ['fn-table-2', { fragment: 0, row: 31 }]]),
    [0, 0], [976, 976], 96, tableRowPage)).toEqual([0, 80])
  })

  it('falls back to the fragment page without a row resolver or row index', () => {
    expect(notePageReservations([{ id: 'fn-a', height: 40, reserve: true }],
      new Map([['fn-a', { fragment: 2 }]]), pages, [976, 976], 96)).toEqual([0, 40])
    expect(notePageReservations([{ id: 'fn-a', height: 40, reserve: true }],
      new Map([['fn-a', { fragment: 2, row: 5 }]]), pages, [976, 976], 96)).toEqual([0, 40])
    // A resolver that cannot prove a page keeps the fragment's page.
    expect(notePageReservations([{ id: 'fn-a', height: 40, reserve: true }],
      new Map([['fn-a', { fragment: 2, row: 5 }]]), pages, [976, 976], 96, () => undefined)).toEqual([0, 40])
  })

  it('caps a page reservation so the page keeps a usable body', () => {
    const reservations = notePageReservations([{ id: 'fn-a', height: 2000, reserve: true }], reference, pages, [976, 976], 96)
    expect(reservations).toEqual([880, 0])
  })

  it('compares reservation vectors with a sub-pixel tolerance', () => {
    expect(sameNoteReservations([10, 0], [10.2, 0])).toBe(true)
    expect(sameNoteReservations([10, 0], [10, 2])).toBe(false)
    expect(sameNoteReservations([10], [10, 0])).toBe(false)
  })
})
