import { isWordPageLayout, type WordPageLayout } from '../../shared/word-formatting'
import { attribute, children, name, namespace, WORD_NAMESPACES, escapeXml, raw, type XmlNode } from './xml'
import { sortSectionChildren } from './section-order'
export function importPageLayout(section: XmlNode | undefined): WordPageLayout | null {
  if (!section) return null
  const size = children(section).find(node => name(node) === 'w:pgSz')
  const margins = children(section).find(node => name(node) === 'w:pgMar')
  if (!size || !margins) return null
  const value: Record<string, unknown> = { version: 1, width: Number(attribute(size, 'w')), height: Number(attribute(size, 'h')) }
  for (const key of ['top', 'right', 'bottom', 'left', 'header', 'footer', 'gutter']) {
    const entry = attribute(margins, key)
    if (entry !== undefined) value[key] = Number(entry)
  }
  return isWordPageLayout(value) ? value : null
}
export function renderPageLayout(layout: WordPageLayout, section: XmlNode | undefined, xml: string, uri: string): string {
  if (!isWordPageLayout(layout)) throw new Error('Invalid Word page layout')
  const property = (tag: string, entries: Record<string, number | string | undefined>) => {
    const original = section && children(section).find(node => name(node) === tag)
    if (original && children(original).length) throw new Error('Unsupported Word page property content')
    const attrs = original && 'attribs' in original ? { ...original.attribs } : {}
    for (const key of Object.keys(attrs)) {
      const [prefix, local] = key.split(':')
      if (Object.prototype.hasOwnProperty.call(entries, local) && original && WORD_NAMESPACES.has(namespace(original, prefix) || '')) delete attrs[key]
    }
    for (const [key, value] of Object.entries(entries)) if (value !== undefined) attrs[`w:${key}`] = String(value)
    return `<${tag}${Object.entries(attrs).map(([key, value]) => ` ${key}="${escapeXml(value)}"`).join('')}/>`
  }
  const retained = section ? children(section).filter(node => !['w:pgSz', 'w:pgMar'].includes(name(node)))
    .map(node => ({ tag: name(node), xml: raw(xml, node) })) : []
  let opening = section ? raw(xml, section).match(/^<[^>]+>/)![0].replace(/\/>$/, '>') : '<w:sectPr>'
  if (!opening.includes('xmlns:w=')) opening = opening.replace(/>$/, ` xmlns:w="${uri}">`)
  const close = section && 'name' in section ? section.name : 'w:sectPr'
  const properties = sortSectionChildren([
    ...retained,
    { tag: 'w:pgSz', xml: property('w:pgSz', { w: layout.width, h: layout.height, orient: layout.width > layout.height ? 'landscape' : 'portrait' }) },
    { tag: 'w:pgMar', xml: property('w:pgMar', { top: layout.top, right: layout.right, bottom: layout.bottom, left: layout.left, header: layout.header, footer: layout.footer, gutter: layout.gutter }) }
  ])
  return `${opening}${properties.join('')}</${close}>`
}
