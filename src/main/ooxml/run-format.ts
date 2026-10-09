import { attribute, children, name, namespace, WORD_NAMESPACES, assertXmlText, escapeXml, type XmlNode } from './xml'

export interface RunMark { type: string; attrs?: Record<string, unknown> }
const styleProperties: Array<[string, string]> = [['color', 'w:color'], ['fontFamily', 'w:rFonts'], ['fontSize', 'w:sz']]
export function importRunStyle(run: XmlNode): RunMark[] {
  const properties = children(run).find(child => name(child) === 'w:rPr')
  const attrs: Record<string, unknown> = {}
  for (const [key, tag] of styleProperties) {
    const property = properties && children(properties).find(child => name(child) === tag)
    if (!property) continue
    const value = attribute(property, key === 'fontFamily' ? 'ascii' : 'val')
    if (key === 'color' && value && /^[a-f0-9]{6}$/i.test(value)) attrs.color = '#' + value.toUpperCase()
    if (key === 'fontFamily' && value) attrs.fontFamily = value
    if (key === 'fontSize' && value && /^\d+$/.test(value) && Number(value) > 0) attrs.fontSize = `${Number(value) / 2}pt`
  }
  return Object.keys(attrs).length ? [{ type: 'textStyle', attrs }] : []
}
export function normalizedStyle(marks: RunMark[]): Record<string, unknown> {
  const attrs = marks.find(mark => mark.type === 'textStyle')?.attrs || {}
  const result: Record<string, unknown> = {}
  for (const [key] of styleProperties) {
    const value = attrs[key]
    if (value == null) continue
    if (key === 'fontSize') {
      const match = String(value).match(/^(\d+(?:\.\d+)?)(pt|px)$/)
      const halfPoints = match && Number(match[1]) * (match[2] === 'px' ? 1.5 : 2)
      if (!halfPoints || !Number.isInteger(halfPoints) || halfPoints > 2000) throw new Error('Word font size must use positive half-point increments')
      result[key] = halfPoints
    } else if (key === 'color') {
      const hex = String(value).replace(/^#/, '')
      if (!/^(?:[a-f0-9]{3}|[a-f0-9]{6})$/i.test(hex)) throw new Error('Unsupported Word color')
      result[key] = (hex.length === 3 ? hex.split('').map(char => char + char).join('') : hex).toUpperCase()
    } else {
      if (typeof value !== 'string' || !value.trim() || value.length > 256) throw new Error('Unsupported Word font family')
      assertXmlText(value)
      result[key] = value
    }
  }
  return result
}
export function styleChanges(marks: RunMark[], sourceRun: XmlNode | undefined): {
  tags: string[]; added: string
} {
  const next = normalizedStyle(marks), before = normalizedStyle(sourceRun ? importRunStyle(sourceRun) : [])
  const changed = styleProperties.filter(([key]) => next[key] !== before[key])
  const properties = sourceRun && children(sourceRun).find(child => name(child) === 'w:rPr')
  const added = changed.map(([key, tag]) => {
    const originals = properties ? children(properties).filter(child => name(child) === tag) : []
    if (originals.length > 1) throw new Error('Duplicate Word run formatting property')
    const original = originals[0]
    if (original && children(original).some(child => !(child.type === 'text' && !child.data.trim()))) {
      throw new Error('Unsupported nonempty Word run formatting property')
    }
    if (original && namespace(original, 'w') && !WORD_NAMESPACES.has(namespace(original, 'w')!)) {
      throw new Error('Conflicting Word run formatting namespace alias')
    }
    const controlled = key === 'fontFamily' ? ['ascii', 'hAnsi', 'asciiTheme', 'hAnsiTheme'] :
      key === 'color' ? ['val', 'themeColor', 'themeTint', 'themeShade'] : ['val']
    const attrs = original && 'attribs' in original ? Object.entries(original.attribs).filter(([key]) => {
      const pieces = key.split(':')
      return pieces.length !== 2 || !WORD_NAMESPACES.has(namespace(original, pieces[0]) || '') || !controlled.includes(pieces[1])
    }) : []
    const retained = attrs.map(([key, value]) => ` ${key}="${escapeXml(value)}"`).join('')
    if (next[key] == null) {
      if (!attrs.some(([key]) => key !== 'xmlns' && !key.startsWith('xmlns:'))) return ''
      // rFonts permits independent script settings without an ASCII family.
      // Scalar properties require a value, so do not invent a default or lose extensions.
      if (key !== 'fontFamily') throw new Error('Removing extended Word run formatting requires an adapter')
      return `<${tag}${retained}/>`
    }
    return key === 'fontFamily'
      ? `<${tag}${retained} w:ascii="${escapeXml(String(next[key]))}" w:hAnsi="${escapeXml(String(next[key]))}"/>`
      : `<${tag}${retained} w:val="${escapeXml(String(next[key]))}"/>`
  }).join('')
  return { tags: changed.map(([, tag]) => tag), added }
}
