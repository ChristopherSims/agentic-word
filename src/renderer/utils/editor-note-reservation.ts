/**
 * Measured page-bottom note areas for the editable display.
 *
 * A reservation is only applied when the source-owned note binding proves the
 * note belongs at the end of the page that carries its reference
 * (`w:pos` pageEnd/beneathText). Endnotes and section/document-end notes are
 * never reserved. The display keeps the measured note body in the flow; the
 * reservation only stops body text from flowing into the area Word prints the
 * note in. Nothing here is a document node or a print authority.
 */
export interface EditorPageNote {
  id: string
  height: number
  /** Source-owned placement proves a page-bottom area. */
  reserve: boolean
}

/**
 * Where a note reference sits in the measured editing flow: the fragment whose
 * measured line owns it, and the measured table row inside that fragment when
 * the reference is inside a table (Word prints the note on the page that
 * carries the reference, not on the page the table started on).
 */
export interface EditorPageNoteReference {
  fragment: number
  row?: number
}

/**
 * Sum the reservable note heights on the page each reference landed on.
 * Placement is a fixed point: reservations move content, which moves the page
 * a reference lands on, so the caller re-plans until the result stabilizes.
 * Every page keeps `minBodyHeight` of usable body area. A reference inside a
 * table row is resolved through `tableRowPage` (the page that measured row
 * landed on); without a resolver the fragment's first page is used.
 */
export function notePageReservations(
  notes: readonly EditorPageNote[],
  referenceFragments: ReadonlyMap<string, EditorPageNoteReference>,
  fragmentPages: readonly number[],
  pageBodyHeights: readonly number[],
  minBodyHeight: number,
  tableRowPage?: (fragment: number, row: number) => number | undefined
): number[] {
  const reservations = new Array<number>(pageBodyHeights.length).fill(0)
  for (const note of notes) {
    if (!note.reserve || !(note.height > 0)) continue
    const reference = referenceFragments.get(note.id)
    if (!reference) continue
    const page = reference.row === undefined
      ? fragmentPages[reference.fragment]
      : tableRowPage?.(reference.fragment, reference.row) ?? fragmentPages[reference.fragment]
    if (!Number.isInteger(page) || page < 0 || page >= reservations.length) continue
    reservations[page] += note.height
  }
  for (let page = 0; page < reservations.length; page++) {
    const limit = Math.max(0, (pageBodyHeights[page] ?? 0) - minBodyHeight)
    if (reservations[page] > limit) reservations[page] = limit
  }
  return reservations
}

export function sameNoteReservations(a: readonly number[], b: readonly number[]): boolean {
  if (a.length !== b.length) return false
  return a.every((value, index) => Math.abs(value - (b[index] ?? 0)) < 0.5)
}
