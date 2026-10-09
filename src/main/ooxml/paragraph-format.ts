import { type WordParagraphFormat, isWordParagraphFormat } from '../../shared/word-formatting'
import { attribute, children, name, namespace, WORD_NAMESPACES, escapeXml, type XmlNode } from './xml'

export function scalarProperty(tag: string, value: string | undefined, properties: XmlNode | undefined): string {
  const original = properties && children(properties).find(node => name(node) === tag)
  if (original && children(original).some(node => !(node.type === 'text' && !node.data.trim()))) throw new Error('Unsupported nonempty Word property element')
  if (value === undefined) return ''
  const attrs = original && 'attribs' in original ? { ...original.attribs } : {}
  for (const key of Object.keys(attrs)) {
    const [prefix, local] = key.split(':')
    if (local === 'val' && original && WORD_NAMESPACES.has(namespace(original, prefix) || '')) delete attrs[key]
  }
  attrs['w:val'] = value
  return `<${tag}${Object.entries(attrs).map(([key, entry]) => ` ${key}="${escapeXml(entry)}"`).join('')}/>`
}

export function importParagraphFormat(properties: XmlNode | undefined): WordParagraphFormat | null {
  if (!properties) return null
  const result: WordParagraphFormat = { version: 1 }
  const values = children(properties)
  for (const [tag, keys] of [['w:spacing', ['before', 'after', 'line', 'lineRule']], ['w:ind', ['left', 'right', 'firstLine', 'hanging']]] as const) {
    const property = values.find(node => name(node) === tag)
    if (!property) continue
    for (const key of keys) {
      const value = attribute(property, key)
      if (value !== undefined) (result as unknown as Record<string, unknown>)[key] = key === 'lineRule' ? value : /^\d+$/.test(value) ? Number(value) : value
    }
  }
  for (const key of ['keepLines', 'widowControl', 'bidi'] as const) {
    const property = values.find(node => name(node) === 'w:' + key)
    if (property) result[key] = !['0', 'false', 'off'].includes(attribute(property, 'val') || '')
  }
  const tabs = values.find(node => name(node) === 'w:tabs')
  if (tabs) result.tabs = children(tabs).filter(node => name(node) === 'w:tab').map(node => ({
    position: Number(attribute(node, 'pos')), alignment: attribute(node, 'val') as NonNullable<WordParagraphFormat['tabs']>[number]['alignment'],
    ...(attribute(node, 'leader') ? { leader: attribute(node, 'leader') as NonNullable<WordParagraphFormat['tabs']>[number]['leader'] } : {})
  }))
  return Object.keys(result).length > 1 && isWordParagraphFormat(result) ? result : null
}
/** Update modeled properties only; retain unrelated XML attributes/children. */
export function paragraphFormatChanges(previous: WordParagraphFormat | null, next: WordParagraphFormat | null,
  properties: XmlNode | undefined, xml: string): { tags: string[]; added: string } {
  if (next !== null && !isWordParagraphFormat(next)) throw new Error('Invalid Word paragraph formatting')
  const tags: string[] = [], added: string[] = []
  const before = previous || { version: 1 }, after = next || { version: 1 }
  for (const [tag, keys] of [['w:spacing', ['before', 'after', 'line', 'lineRule']], ['w:ind', ['left', 'right', 'firstLine', 'hanging']]] as const) {
    if (keys.every(key => before[key] === after[key])) continue
    tags.push(tag)
    const original = properties && children(properties).find(node => name(node) === tag)
    const attributes = original && 'attribs' in original ? { ...original.attribs } : {}
    if (original && children(original).length) throw new Error('Unsupported nonempty Word property element')
    for (const key of keys) {
      const oldValue = before[key], value = after[key]
      if (oldValue === value) continue
      for (const attributeName of Object.keys(attributes)) {
        const [prefix, local] = attributeName.split(':')
        if (local === key && original && WORD_NAMESPACES.has(namespace(original, prefix) || '')) delete attributes[attributeName]
      }
      if (value !== undefined) attributes[`w:${key}`] = String(value)
    }
    added.push(`<${tag}${Object.entries(attributes).map(([key, value]) => ` ${key}="${escapeXml(value)}"`).join('')}/>`)
  }
  for (const key of ['keepLines', 'widowControl', 'bidi'] as const) {
    if (before[key] === after[key]) continue
    tags.push('w:' + key)
    added.push(scalarProperty('w:' + key, after[key] === undefined ? undefined : after[key] ? '1' : '0', properties))
  }
  if (JSON.stringify(before.tabs) !== JSON.stringify(after.tabs)) {
    tags.push('w:tabs')
    const original = properties && children(properties).find(node => name(node) === 'w:tabs')
    if (original && children(original).some(node => name(node) !== 'w:tab' && !(node.type === 'text' && !node.data.trim()))) throw new Error('Unsupported Word tab content')
    if (original && 'attribs' in original && Object.keys(original.attribs).some(key => !key.startsWith('xmlns:'))) throw new Error('Unsupported Word tab attributes')
    for (const tab of original ? children(original).filter(node => name(node) === 'w:tab') : []) {
      if (children(tab).some(node => !(node.type === 'text' && !node.data.trim())) ||
        ('attribs' in tab && Object.keys(tab.attribs).some(key => {
          if (key.startsWith('xmlns:')) return false
          const [prefix, local] = key.split(':')
          return !['val', 'pos', 'leader'].includes(local) || !WORD_NAMESPACES.has(namespace(tab, prefix) || '')
        }))) throw new Error('Unsupported Word tab properties')
    }
    if (after.tabs !== undefined) added.push(`<w:tabs>${after.tabs.map(tab => `<w:tab w:pos="${tab.position}" w:val="${tab.alignment}"${tab.leader ? ` w:leader="${tab.leader}"` : ''}/>`).join('')}</w:tabs>`)
  }
  return { tags, added: added.join('') }
}
