/**
 * Schema order of `w:sectPr` children (ECMA-376 CT_SectPr sequence) and the
 * ranked insertion shared by every section publication path. Regenerated
 * geometry, story references and activation flags must land in sequence order
 * while untouched raw XML and namespace bindings survive byte-exactly.
 */
import { children, escapeXml, name, namespace, parseXml, raw } from './xml'

export const SECTION_ORDER: Readonly<Record<string, number>> = {
  'w:headerReference': 0, 'w:footerReference': 1, 'w:footnotePr': 2, 'w:endnotePr': 3, 'w:type': 4,
  'w:pgSz': 5, 'w:pgMar': 6, 'w:paperSrc': 7, 'w:pgBorders': 8, 'w:lnNumType': 9, 'w:pgNumType': 10,
  'w:cols': 11, 'w:formProt': 12, 'w:vAlign': 13, 'w:noEndnote': 14, 'w:titlePg': 15, 'w:textDirection': 16,
  'w:bidi': 17, 'w:rtlGutter': 18, 'w:docGrid': 19, 'w:printerSettings': 20
}

/** Sequence rank of a section property; unmodeled content sorts last. */
export const sectionChildRank = (tag: string): number => SECTION_ORDER[tag] ?? 100

/** Stable sequence ordering of section property XML fragments. */
export function sortSectionChildren(items: Array<{ tag: string; xml: string }>): string[] {
  return items
    .map((item, order) => ({ ...item, order }))
    .sort((left, right) => sectionChildRank(left.tag) - sectionChildRank(right.tag) || left.order - right.order)
    .map(item => item.xml)
}

function sectionRoot(sectionXml: string) {
  const root = parseXml(sectionXml).children.find(node => node.type === 'tag')
  if (root?.type !== 'tag' || name(root) !== 'w:sectPr') throw new Error('Word section properties required')
  return root
}

function topLevelRanks(addedXml: string, wordNamespace: string): number[] {
  if (!addedXml.trim()) return []
  // The fragment inherits the section's namespace bindings on insertion, so
  // rank resolution has to bind the same prefix locally.
  const wrapped = parseXml(`<fragment xmlns:w="${escapeXml(wordNamespace)}">${addedXml}</fragment>`)
  const root = wrapped.children.find(node => node.type === 'tag')
  return root ? children(root).filter(node => name(node)).map(node => sectionChildRank(name(node))) : []
}

/** Word namespace URI bound to the section root's own prefix (`w`, `q`, none). */
function sectionNamespace(root: ReturnType<typeof sectionRoot>): string {
  const pieces = root.name.split(':')
  return namespace(root, pieces.length === 2 ? pieces[0] : '') || ''
}

/**
 * Insert generated section property XML at its schema position. Existing
 * children keep their raw bytes and relative order; the insertion point is the
 * first later-ranked sibling, so header/footer references always precede
 * geometry no matter what the captured section declared.
 */
export function insertSectionChildren(sectionXml: string, addedXml: string): string {
  const root = sectionRoot(sectionXml)
  const ranks = topLevelRanks(addedXml, sectionNamespace(root))
  if (!ranks.length) return sectionXml
  const original = raw(sectionXml, root)
  let replacement: string
  if (original.endsWith('/>')) {
    replacement = original.slice(0, -2) + '>' + addedXml + `</${root.name}>`
  } else {
    const later = children(root).filter(node => name(node))
      .find(node => sectionChildRank(name(node)) > Math.min(...ranks))
    let position = original.lastIndexOf('</')
    if (later) {
      if (later.startIndex == null) throw new Error('Word section property range unavailable')
      position = later.startIndex - root.startIndex!
    }
    if (position < 0) throw new Error('Word section property range unavailable')
    replacement = original.slice(0, position) + addedXml + original.slice(position)
  }
  return sectionXml.slice(0, root.startIndex!) + replacement + sectionXml.slice(root.endIndex! + 1)
}
