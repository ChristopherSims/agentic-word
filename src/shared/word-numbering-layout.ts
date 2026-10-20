import type { WordSections } from './ooxml-sections'
import type { WordNoteNumberFormat } from './ooxml-page-number'

export interface WordSourceHeading {
  anchorId: string
  block: number
  paragraph: number
  level: number
  label: string
}
export interface WordChapterEvent {
  anchorId: string
  style: number
  counter: number
  label: string
}
export interface WordNoteLayoutPolicy {
  numFmt: WordNoteNumberFormat
  numStart: number
  numRestart: 'continuous' | 'eachSect' | 'eachPage'
}
/**
 * A source note reference with `w:customMarkFollows`: Word displays the literal
 * following mark instead of the numbering stream, so the reference neither
 * consumes a counter nor participates in restart pools. `anchorId` is the
 * main-owned measurement identity stamped on the reference; `mark` is the
 * verbatim bounded source mark (never re-derived or renumbered).
 */
export interface WordNoteCustomMark {
  anchorId: string
  mark: string
}
/**
 * Display-only note reference occurrence on the live editing canvas
 * (unmeasured — no physical page proofs). `section` is the source section
 * index resolved from `wordSections` anchors and the block's `wordBlock`
 * binding; `customMark` is the verbatim bounded mark of a
 * `w:customMarkFollows` reference detected in the inline flow, which never
 * consumes a counter.
 */
export interface WordCanvasNoteReference {
  id: string
  kind: 'footnotes' | 'endnotes'
  section: number
  customMark?: string
}
/** Main-owned source projection, never canonical state or publication authority. */
export interface WordNumberingLayoutProjection {
  version: 1
  modelIdentity: string
  sectionsIdentity: string
  html: string
  headings: WordSourceHeading[]
  chapters: WordChapterEvent[]
  chapterSections: number[]
  notePolicies: Array<{ footnotes: WordNoteLayoutPolicy; endnotes: WordNoteLayoutPolicy }>
  /** Literal custom-mark references; excluded from every restart counter pool. */
  noteCustomMarks: WordNoteCustomMark[]
}
export const numberingSectionsIdentity = (sections: WordSections): string => JSON.stringify(sections)
