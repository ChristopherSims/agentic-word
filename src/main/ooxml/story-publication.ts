import type { OoxmlZipPart } from '../ooxml-zip'
import type { WordStory } from '../../shared/word-stories'
import { isWordSections, type WordSections } from '../../shared/ooxml-sections'
import { children, escapeXml, parseXml, raw, name, namespace, WORD_NAMESPACES } from './xml'
import { scalarProperty } from './paragraph-format'
import { posix } from 'path'
import { createHash } from 'crypto'
import { isWordStoryRichModel } from '../../shared/word-story-rich'
import { storyRelationshipIds, storyRelationshipNamespace } from './sections'
const relNs = 'http://schemas.openxmlformats.org/package/2006/relationships'
const contentNs = 'http://schemas.openxmlformats.org/package/2006/content-types'
export function appendXmlChildren(xml: string, added: string): string {
  const root = parseXml(xml).children.find(node => node.type === 'tag')
  if (!root || !('name' in root)) throw new Error('Missing package XML root')
  const original = raw(xml, root)
  const opening = original.match(/^<[^>]+>/)?.[0]
  if (!opening) throw new Error('Package XML root range unavailable')
  const replacement = opening.endsWith('/>')
    ? opening.slice(0, -2) + '>' + added + `</${root.name}>`
    : original.slice(0, original.lastIndexOf('</')) + added + original.slice(original.lastIndexOf('</'))
  return xml.slice(0, root.startIndex!) + replacement + xml.slice(root.endIndex! + 1)
}
/**
 * Enable one schema scalar flag on a Word root (`w:settings`, `w:sectPr`).
 * `insert` places a newly generated flag element; section publication passes
 * its ranked inserter so the flag lands at its schema position.
 */
export function enableWordFlag(xml: string, tag: string,
  insert: (xml: string, added: string, tag: string) => string = appendXmlChildren): string {
  const root = parseXml(xml).children.find(node => node.type === 'tag')
  if (!root) throw new Error('Missing Word flag root')
  const originals = children(root).filter(node => name(node) === tag)
  if (originals.length > 1) throw new Error('Duplicate Word activation flag')
  const original = originals[0]
  const prefix = 'name' in root && root.name.includes(':') ? root.name.split(':')[0] : ''
  const uri = namespace(root, prefix)
  if (!uri || !WORD_NAMESPACES.has(uri)) throw new Error('Unsupported Word flag root')
  let value = scalarProperty(tag, '1', root)
  // Bind the generated alias locally without changing any captured attribute's meaning.
  if (original && namespace(original, 'w') && namespace(original, 'w') !== uri) throw new Error('Conflicting Word flag namespace alias')
  if (!value.includes('xmlns:w=')) value = value.replace(/\/>$/, ` xmlns:w="${escapeXml(uri)}"/>`)
  return original ? xml.slice(0, original.startIndex!) + value + xml.slice(original.endIndex! + 1) : insert(xml, value, tag)
}
function packageRoot(xml: string, localName: string, uri: string) {
  const roots = parseXml(xml).children.filter(node => node.type === 'tag')
  const root = roots[0]
  if (roots.length !== 1 || !root || root.type !== 'tag') throw new Error('Invalid package XML root')
  const prefix = root.name.includes(':') ? root.name.split(':')[0] : ''
  if (root.name !== (prefix ? prefix + ':' : '') + localName || namespace(root, prefix) !== uri) {
    throw new Error('Unsupported package XML root namespace')
  }
  return root
}
function childName(root: ReturnType<typeof packageRoot>, localName: string): string {
  return root.name.includes(':') ? root.name.split(':')[0] + ':' + localName : localName
}
/** Add new parts only; never replace captured relationship entries or content-type declarations. */
export function publishStoryPart(parts: OoxmlZipPart[], story: WordStory, bytes: Buffer, relationshipNamespace: string): string {
  return publishStoryPartBound(parts, story, bytes, relationshipNamespace).reference
}

/** Like `publishStoryPart`, but also returns the assigned part identity for canonical metadata binding. */
export function publishStoryPartBound(parts: OoxmlZipPart[], story: WordStory, bytes: Buffer, relationshipNamespace: string):
  { reference: string; relationshipId: string; partName: string } {
  if (story.partName || story.relationshipId || story.checksum || !story.model) throw new Error('New story must be unbound and editable')
  const id = publishTypedPart(parts, `${story.kind}-${story.variant}`, bytes,
    `application/vnd.openxmlformats-officedocument.wordprocessingml.${story.kind}+xml`, `${relationshipNamespace}/${story.kind}`)
  return { relationshipId: id, partName: `word/${id}.xml`,
    reference: `<w:${story.kind}Reference xmlns:r="${escapeXml(relationshipNamespace)}" w:type="${story.variant}" r:id="${id}"/>` }
}
function publishTypedPart(parts: OoxmlZipPart[], baseName: string, bytes: Buffer, contentType: string, relationshipType: string): string {
  const types = parts.find(part => part.name === '[Content_Types].xml')
  if (!types) throw new Error('Story creation requires package content types')
  const typeXml = types.data.toString()
  const typeRoot = packageRoot(typeXml, 'Types', contentNs)
  let relations = parts.find(part => part.name === 'word/_rels/document.xml.rels')
  if (!relations) {
    relations = { name: 'word/_rels/document.xml.rels', data: Buffer.from(`<Relationships xmlns="${relNs}"/>`) }
    parts.push(relations)
  }
  const relXml = relations.data.toString(), relRoot = packageRoot(relXml, 'Relationships', relNs)
  const ids = new Set(children(relRoot).filter(node => 'attribs' in node).map(node => 'attribs' in node ? node.attribs.Id : ''))
  let number = 1
  let id: string, filename: string
  do {
    if (number > 10000) throw new Error('Word story identifier budget exceeded')
    id = `lexicon-${baseName}-${number}`
    filename = `word/${id}.xml`
    number++
  } while (ids.has(id) || parts.some(part => part.name === filename || part.name === `word/_rels/${id}.xml.rels`) ||
    children(typeRoot).some(node => 'attribs' in node &&
      ['/' + filename, `/word/_rels/${id}.xml.rels`].includes(node.attribs.PartName)))
  parts.push({ name: filename, data: bytes })
  relations.data = Buffer.from(appendXmlChildren(relXml, `<${childName(relRoot, 'Relationship')} Id="${id}" Type="${escapeXml(relationshipType)}" Target="${filename.slice(5)}"/>`))
  types.data = Buffer.from(appendXmlChildren(typeXml,
    `<${childName(typeRoot, 'Override')} PartName="/${filename}" ContentType="${escapeXml(contentType)}"/>`))
  return id
}

/** Exact captured-story copy, not a rich-model reserialization. Same folder keeps relative targets valid. */
export function publishCapturedStoryClone(parts: OoxmlZipPart[], story: WordStory, relationshipNamespace: string):
  { relationshipId: string; partName: string; checksum: string } {
  if (!isWordStoryRichModel(story.model)) throw new Error('Unsupported story content is preserved read-only; cannot unlink it')
  if (!story.partName || !/^word\/[^/]+\.xml$/.test(story.partName) || !story.checksum) {
    throw new Error('Story unlink requires a captured top-level Word story part')
  }
  const binding = storyRelationshipIds(parts).get(story.partName)
  if (!binding || binding.kind !== story.kind || binding.id !== story.relationshipId) {
    throw new Error('Story clone does not match its captured relationship')
  }
  const source = parts.find(part => part.name === story.partName)
  const checksum = source && 'sha256:' + createHash('sha256').update(source.data).digest('hex')
  if (!source || checksum !== story.checksum) throw new Error('Story clone source checksum changed')
  const root = parseXml(source.data.toString()).children.filter(node => node.type === 'tag')
  if (root.length !== 1 || name(root[0]) !== (story.kind === 'header' ? 'w:hdr' : 'w:ftr') ||
    !('name' in root[0])) throw new Error('Invalid captured story root')
  const prefix = root[0].name.includes(':') ? root[0].name.split(':')[0] : ''
  if (storyRelationshipNamespace(namespace(root[0], prefix) || '') !== relationshipNamespace) {
    throw new Error('Captured story namespace does not match its document')
  }
  const sourceRels = `word/_rels/${story.partName.slice(5)}.rels`
  const rels = parts.find(part => part.name === sourceRels)
  if (rels) packageRoot(rels.data.toString(), 'Relationships', relNs)
  const id = publishTypedPart(parts, `${story.kind}-${story.variant}`, Buffer.from(source.data),
    `application/vnd.openxmlformats-officedocument.wordprocessingml.${story.kind}+xml`, `${relationshipNamespace}/${story.kind}`)
  if (rels) {
    const partName = `word/_rels/${id}.xml.rels`
    parts.push({ name: partName, data: Buffer.from(rels.data) })
    const types = parts.find(part => part.name === '[Content_Types].xml')!
    const typeXml = types.data.toString(), root = packageRoot(typeXml, 'Types', contentNs)
    types.data = Buffer.from(appendXmlChildren(typeXml, `<${childName(root, 'Override')} PartName="/${partName}" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>`))
  }
  return { relationshipId: id, partName: `word/${id}.xml`, checksum: checksum! }
}
/** A relationship allocated inside a newly published story part's own `.rels`. */
export interface StoryPartRelationship {
  /** Caller-allocated, deterministic id (e.g. `lexicon-story-image-1`). */
  id: string
  type: string
  /** Package-relative target resolved against `word/` (e.g. `media/image1.png`). */
  target: string
}

/**
 * Create the relationships part of a *newly published* story part with the
 * exact pre-allocated relationship entries (source-bound images resolve
 * through the story part's own graph, never through document.xml.rels).
 *
 * Fail-closed guarantees: the story part must already exist in the package,
 * the relationships part must not exist yet (captured graphs are never
 * modified), ids must be unique and safe, targets must be safe relative
 * paths that resolve to existing package parts, and external targets are
 * unrepresentable. Returns the created relationships part name.
 */
export function publishStoryRelationshipsPart(parts: OoxmlZipPart[], partName: string,
  relationships: StoryPartRelationship[]): string {
  if (!/^word\/[a-zA-Z0-9_-]+\.xml$/.test(partName)) throw new Error('Invalid Word story part name')
  const part = parts.find(item => item.name === partName)
  if (!part) throw new Error('Word story part is missing from the package')
  const relsName = `word/_rels/${partName.slice('word/'.length)}.rels`
  if (parts.some(item => item.name === relsName)) {
    throw new Error('Word story relationships already exist; captured graphs are never modified')
  }
  if (!relationships.length) throw new Error('Word story relationships part requires at least one entry')
  const ids = new Set<string>()
  const entries = relationships.map(relationship => {
    if (!relationship || typeof relationship !== 'object') throw new Error('Invalid Word story relationship')
    const { id, type, target } = relationship
    if (typeof id !== 'string' || !/^lexicon-story-[a-z0-9-]{1,64}$/.test(id) || ids.has(id)) {
      throw new Error('Invalid or duplicate Word story relationship id')
    }
    ids.add(id)
    if (typeof type !== 'string' || !/^[a-zA-Z][a-zA-Z0-9+.-]*:\/\/[^\s"]{1,256}$/.test(type)) {
      throw new Error('Invalid Word story relationship type')
    }
    if (typeof target !== 'string' || !target || target.startsWith('/') ||
      /\\|[?#%]|^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(target) || /[\u0000-\u0020]/.test(target) ||
      target.split('/').some(piece => !piece || piece === '.' || piece === '..')) {
      throw new Error('Unsafe Word story relationship target')
    }
    const resolved = posix.normalize(posix.join('word', target))
    if (resolved === '..' || resolved.startsWith('../') || !parts.some(item => item.name === resolved)) {
      throw new Error('Word story relationship target is missing from the package')
    }
    return `<Relationship Id="${id}" Type="${escapeXml(type)}" Target="${escapeXml(target)}"/>`
  })
  parts.push({ name: relsName, data: Buffer.from(`<Relationships xmlns="${relNs}">${entries.join('')}</Relationships>`) })
  return relsName
}

/**
 * Canonical section metadata describing the body-level section after new
 * stories were published on it: every published story becomes an explicit
 * slot on the final section and a published first variant activates
 * `titlePage`, so the saved `wordSections` alias always matches the resulting
 * native flags instead of going stale. Returns null when no alias exists.
 */
export function storyPublicationSectionMetadata(sections: WordSections | null | undefined,
  published: Array<{ kind: 'header' | 'footer'; variant: 'default' | 'first' | 'even'; partName: string }>): WordSections | null {
  if (sections === null || sections === undefined) return null
  if (!isWordSections(sections)) throw new Error('Invalid canonical Word sections')
  if (!published.length) return sections
  const last = sections.sections.length - 1
  const final = sections.sections[last]
  const retained = (final.stories || []).filter(slot =>
    !published.some(story => story.kind === slot.kind && story.variant === slot.variant))
  const updated = {
    ...final,
    stories: [...retained, ...published.map(story => ({ kind: story.kind, variant: story.variant, target: story.partName }))],
    ...(published.some(story => story.variant === 'first') ? { titlePage: true as const } : {})
  }
  const result: WordSections = { version: 1, sections: [...sections.sections.slice(0, last), updated] }
  if (!isWordSections(result)) throw new Error('Invalid Word section metadata after story publication')
  return result
}

/** Resolve settings by its relationship, never by a conventional filename. */
export function enableEvenStories(parts: OoxmlZipPart[], wordNamespace: string, relationshipNamespace: string): void {
  const relations = parts.find(part => part.name === 'word/_rels/document.xml.rels')
  const root = relations && packageRoot(relations.data.toString(), 'Relationships', relNs)
  const settingsRelations = root ? children(root).filter(node => 'attribs' in node &&
    ['http://schemas.openxmlformats.org/officeDocument/2006/relationships/settings',
      'http://purl.oclc.org/ooxml/officeDocument/relationships/settings'].includes(node.attribs.Type)) : []
  if (settingsRelations.length > 1) throw new Error('Ambiguous Word settings relationships')
  if (!settingsRelations.length) {
    publishTypedPart(parts, 'settings', Buffer.from(`<w:settings xmlns:w="${escapeXml(wordNamespace)}"><w:evenAndOddHeaders w:val="1"/></w:settings>`),
      'application/vnd.openxmlformats-officedocument.wordprocessingml.settings+xml', `${relationshipNamespace}/settings`)
    return
  }
  const relationship = settingsRelations[0]
  if (!('attribs' in relationship) || relationship.attribs.TargetMode === 'External') throw new Error('External Word settings are not editable')
  const target = relationship.attribs.Target
  if (!target || /\\|[\u0000-\u0020]|[?#%]|^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(target)) throw new Error('Unsafe Word settings target')
  const filename = posix.normalize(target.startsWith('/') ? target.slice(1) : posix.join('word', target))
  if (filename === '..' || filename.startsWith('../')) throw new Error('Unsafe Word settings target')
  const settings = parts.find(part => part.name === filename)
  if (!settings) throw new Error('Word settings relationship target missing')
  const xml = settings.data.toString(), settingsRoot = parseXml(xml).children.find(node => node.type === 'tag')
  if (!settingsRoot || name(settingsRoot) !== 'w:settings') throw new Error('Unsupported Word settings root')
  settings.data = Buffer.from(enableWordFlag(xml, 'w:evenAndOddHeaders'))
}
