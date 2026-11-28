import { attribute, children, escapeXml, name, namespace, type XmlNode } from './xml'
import { isStoryCellProperties, type StoryCellProperties } from '../../shared/word-story-cells'
const elements = (node: XmlNode) => children(node).filter(child => child.type !== 'text' || child.data.trim())
function attrs(node: XmlNode, allowed: string[], wordNamespace: string): void {
  const seen = new Set<string>()
  if ('attribs' in node && Object.keys(node.attribs).some(key => {
    if (key === 'xmlns' || key.startsWith('xmlns:')) return false
    const pieces = key.split(':')
    if (pieces.length !== 2 || !allowed.includes(pieces[1]) || namespace(node, pieces[0]) !== wordNamespace || seen.has(pieces[1])) return true
    seen.add(pieces[1]); return false
  })) throw new Error('Unsupported story cell property attributes')
}
const color = (value: string | undefined): string => value === undefined || value === 'auto' ? 'auto' : '#' + value.toUpperCase()
export function importStoryCellProperties(cellPr: XmlNode | undefined, wordNamespace: string): StoryCellProperties | undefined {
  if (!cellPr) return undefined
  const result: StoryCellProperties = {}, seen = new Set<string>()
  for (const property of elements(cellPr)) {
    const tag = name(property)
    if (seen.has(tag)) throw new Error('Duplicate story cell property')
    seen.add(tag)
    if (tag === 'w:tcW') continue
    if (tag === 'w:tcBorders') {
      attrs(property, [], wordNamespace); result.borders = {}
      for (const edge of elements(property)) {
        const key = name(edge).replace(/^w:/, '') as 'top' | 'left' | 'bottom' | 'right'
        if (!['top', 'left', 'bottom', 'right'].includes(key) || result.borders[key]) throw new Error('Unsupported or duplicate story cell border')
        attrs(edge, ['val', 'sz', 'color', 'space'], wordNamespace)
        if (elements(edge).length) throw new Error('Unsupported story cell border content')
        const size = attribute(edge, 'sz') ?? '4', space = attribute(edge, 'space')
        if (!/^\d+$/.test(size) || space !== undefined && !/^\d+$/.test(space)) throw new Error('Invalid story cell border size')
        result.borders[key] = { style: attribute(edge, 'val') as 'single', size: Number(size),
          color: color(attribute(edge, 'color')), ...(space === undefined ? {} : { space: Number(space) }) }
      }
    } else {
      if (elements(property).length) throw new Error('Unsupported story cell property content')
      if (tag === 'w:gridSpan') {
        attrs(property, ['val'], wordNamespace)
        const value = attribute(property, 'val')
        if (!value || !/^\d+$/.test(value) || Number(value) < 1 || Number(value) > 16) throw new Error('Invalid story cell span')
        if (Number(value) > 1) result.colSpan = Number(value)
      } else if (tag === 'w:vMerge') {
        attrs(property, ['val'], wordNamespace)
        const value = attribute(property, 'val') ?? 'continue'
        if (value !== 'restart' && value !== 'continue') throw new Error('Invalid story vertical merge')
        result.verticalMerge = value
      } else if (tag === 'w:shd') {
        attrs(property, ['fill', 'color', 'val'], wordNamespace)
        result.shading = { fill: color(attribute(property, 'fill')), color: color(attribute(property, 'color')),
          pattern: (attribute(property, 'val') ?? 'clear') as 'clear' }
      } else throw new Error(`Unsupported Word story cell property: ${tag}`)
    }
  }
  if (!isStoryCellProperties(result)) throw new Error('Invalid story cell properties')
  return Object.keys(result).length ? result : undefined
}
export function storyCellPropertiesXml(value: StoryCellProperties | undefined): string {
  if (!value) return ''
  if (!isStoryCellProperties(value)) throw new Error('Invalid story cell properties')
  let xml = value.colSpan ? `<w:gridSpan w:val="${value.colSpan}"/>` : ''
  if (value.verticalMerge) xml += `<w:vMerge w:val="${value.verticalMerge}"/>`
  if (value.borders) xml += '<w:tcBorders>' + Object.entries(value.borders).map(([edge, border]) =>
    `<w:${edge} w:val="${border!.style}" w:sz="${border!.size}" w:color="${escapeXml(border!.color.replace(/^#/, ''))}"${border!.space === undefined ? '' : ` w:space="${border!.space}"`}/>`).join('') + '</w:tcBorders>'
  if (value.shading) xml += `<w:shd w:val="${value.shading.pattern}" w:color="${value.shading.color.replace(/^#/, '')}" w:fill="${value.shading.fill.replace(/^#/, '')}"/>`
  return xml
}
