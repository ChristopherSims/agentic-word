import { createHash } from 'crypto'
import { posix } from 'path'
import { attribute, children, name, namespace, parseXml, WORD_NAMESPACES, type XmlNode } from './xml'
import type { OoxmlZipPart } from '../ooxml-zip'
import {
  WORD_BODY_TAB_DEFAULT_INTERVAL, WORD_BODY_TAB_MAX_INTERVAL, WORD_BODY_TAB_MIN_INTERVAL
} from '../../shared/word-body-tab-defaults'

/**
 * Resolve Word's package default tab interval (`w:defaultTabStop`) from the
 * settings part reached through an actual internal `word/document.xml`
 * relationship.
 *
 * Settings are only effective Word source when the main document part
 * references them: an orphan conventional `word/settings.xml` is deliberately
 * NOT selected. A missing relationship means the spec default (720 twips)
 * applies with no settings checksum; a bound settings part that cannot prove
 * its interval refuses instead of falling back to 720.
 */

const RELATIONSHIP_NAMESPACE = 'http://schemas.openxmlformats.org/package/2006/relationships'
const SETTINGS_RELATIONSHIP_TYPES = new Set([
  'http://schemas.openxmlformats.org/officeDocument/2006/relationships/settings',
  'http://purl.oclc.org/ooxml/officeDocument/relationships/settings'
])

const packageElement = (node: XmlNode, local: string): boolean => {
  if (!('name' in node)) return false
  const pieces = node.name.split(':')
  return pieces[pieces.length - 1] === local &&
    namespace(node, pieces.length === 2 ? pieces[0] : '') === RELATIONSHIP_NAMESPACE
}

/**
 * The settings part reached through an actual internal `word/document.xml`
 * relationship, or `null` when no settings relationship is declared. External,
 * duplicate, mistyped, unsafe or missing targets refuse. An orphan
 * conventional `word/settings.xml` is deliberately NOT returned.
 */
export function resolveLinkedSettingsPartName(parts: OoxmlZipPart[]): string | null {
  const relations = parts.find(part => part.name === 'word/_rels/document.xml.rels')
  if (!relations) return null
  const parsed = parseXml(relations.data.toString('utf8'))
  const roots = parsed.children.filter(node => node.type === 'tag')
  if (roots.length !== 1 || !packageElement(roots[0], 'Relationships')) throw new Error('Invalid Word relationship root')
  const matches = children(roots[0]).filter(node => packageElement(node, 'Relationship') &&
    'attribs' in node && SETTINGS_RELATIONSHIP_TYPES.has(node.attribs.Type))
  if (matches.length > 1) throw new Error('Ambiguous Word settings relationships')
  if (!matches.length) return null
  const relationship = matches[0]
  if (!('attribs' in relationship)) throw new Error('Invalid Word settings relationship')
  if (relationship.attribs.TargetMode === 'External') throw new Error('External Word settings are never resolved')
  if (relationship.attribs.TargetMode !== undefined && relationship.attribs.TargetMode !== 'Internal') {
    throw new Error('Non-internal Word settings are never resolved')
  }
  const target = relationship.attribs.Target
  if (!target || /\\|[?#%]|^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(target) || /[\u0000-\u0020]/.test(target)) {
    throw new Error('Unsafe Word settings target')
  }
  const filename = posix.normalize(target.startsWith('/') ? target.slice(1) : posix.join('word', target))
  if (filename === '..' || filename.startsWith('../')) throw new Error('Unsafe Word settings target')
  if (!parts.some(part => part.name === filename)) throw new Error('Word settings relationship target missing')
  return filename
}

export interface WordBodyTabDefaultsSource {
  /** `'sha256:' + 64 hex` of the bound settings part, or `null` when none is bound. */
  settingsChecksum: string | null
  /** Effective default tab interval in twips, or `null` when the bound part is unprovable. */
  intervalTwips: number | null
}

/**
 * Read the package default tab interval. No settings relationship yields the
 * spec default with a `null` checksum. A bound settings part must carry a
 * Word `w:settings` root and at most one exact-empty `w:defaultTabStop` with an
 * allowed Word `w:val` in `1..31680`; anything else (a malformed/foreign root,
 * duplicate or nonempty payload, missing/foreign attribute, `0` or an
 * out-of-range value) throws so the caller can treat defaults as unprovable.
 */
export function readBodyTabDefaultsSource(parts: OoxmlZipPart[]): WordBodyTabDefaultsSource {
  const partName = resolveLinkedSettingsPartName(parts)
  if (partName === null) return { settingsChecksum: null, intervalTwips: WORD_BODY_TAB_DEFAULT_INTERVAL }
  const part = parts.find(item => item.name === partName)!
  const parsed = parseXml(part.data.toString('utf8'))
  const roots = parsed.children.filter(node => node.type === 'tag')
  if (roots.length !== 1 || name(roots[0]) !== 'w:settings') throw new Error('Unsupported Word settings root')
  const checksum = 'sha256:' + createHash('sha256').update(part.data).digest('hex')
  const elements = children(roots[0]).filter(node => name(node) === 'w:defaultTabStop')
  if (elements.length > 1) throw new Error('Duplicate Word default tab stop')
  if (!elements.length) return { settingsChecksum: checksum, intervalTwips: WORD_BODY_TAB_DEFAULT_INTERVAL }
  const element = elements[0]
  if (children(element).some(node => !(node.type === 'text' && !node.data.trim()))) {
    throw new Error('Unsupported Word default tab stop payload')
  }
  if ('attribs' in element) {
    for (const key of Object.keys(element.attribs)) {
      if (key === 'xmlns' || key.startsWith('xmlns:')) continue
      const pieces = key.split(':')
      if (pieces.length !== 2 || pieces[1] !== 'val' || !WORD_NAMESPACES.has(namespace(element, pieces[0]) || '')) {
        throw new Error('Unsupported Word default tab stop attribute')
      }
    }
  }
  const value = attribute(element, 'val')
  if (!value || !/^\d+$/.test(value)) throw new Error('Unsupported Word default tab stop')
  const interval = Number(value)
  if (interval < WORD_BODY_TAB_MIN_INTERVAL || interval > WORD_BODY_TAB_MAX_INTERVAL) {
    throw new Error('Unsupported Word default tab stop')
  }
  return { settingsChecksum: checksum, intervalTwips: interval }
}
