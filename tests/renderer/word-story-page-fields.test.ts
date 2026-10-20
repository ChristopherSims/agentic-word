// @vitest-environment jsdom
import { describe, expect, it } from 'vitest'
import { projectStoryPageFields } from '../../src/renderer/utils/word-story-page-fields'

const field = (kind: string, format?: string) => `<span data-word-page-dynamic="true" data-kind="${kind}"` +
  `${format ? ` data-word-page-number-format="${format}"` : ''}><span style="font-weight:bold">STALE</span></span>`
const text = (html: string) => new DOMParser().parseFromString(html, 'text/html').body.textContent

describe('source-approved per-page field display', () => {
  it('formats raw PAGE/NUMPAGES counters consistently for preview and PDF', () => {
    const page = { pageNumber: 31, displayNumber: 'XXXI', chapterComposite: false }
    expect(text(projectStoryPageFields(field('page', 'Hex') + field('numPages', 'Hex'), page, 16))).toBe('1F10')
    expect(projectStoryPageFields(field('page', 'roman'), page, 16)).toContain('style="font-weight:bold">xxxi')
    expect(text(projectStoryPageFields(field('page') + field('numPages'), page, 16))).toBe('XXXI16')
  })
  it('keeps chapter labels intact, allows formatted total counts and refuses ambiguous PAGE formats', () => {
    const page = { pageNumber: 4, displayNumber: '2-IV', chapterComposite: true }
    expect(text(projectStoryPageFields(field('page') + field('numPages', 'Hex'), page, 31))).toBe('2-IV1F')
    expect(() => projectStoryPageFields(field('page', 'ROMAN'), page, 31)).toThrow(/chapter/)
    expect(() => projectStoryPageFields(field('page', 'CardText'), page, 31)).toThrow(/format/)
    expect(() => projectStoryPageFields(field('unknown'), page, 31)).toThrow(/field/)
  })
  it('never updates non-approved fields or interprets cached text as markup', () => {
    const html = '<span data-kind="page">KEEP</span>' + field('page')
    const output = projectStoryPageFields(html, { pageNumber: 1, displayNumber: '<bad>', chapterComposite: false }, 2)
    expect(text(output)).toBe('KEEP<bad>')
    expect(output).not.toContain('<bad>')
  })
})
