import { attribute, children, name, namespace, WORD_NAMESPACES, escapeXml, type XmlNode } from './xml'
import { isWordLanguageTag } from '../../shared/ooxml-run-language'
import type { RunMark } from './run-format'

/**
 * Bounded Word run language adapter (`w:lang`).
 *
 * Models only the three script slots defined in
 * `src/shared/ooxml-run-language.ts`: Latin (`w:val`), East Asian
 * (`w:eastAsia`) and bidi/complex-script (`w:bidi`). Each script can be set or
 * cleared independently; unknown attributes (extension namespaces, future Word
 * attributes) are retained byte-for-byte on edit. Runs whose original `w:lang`
 * carries a malformed controlled value are preserved but fail closed on edit
 * rather than silently normalizing user data. Direction flags and paragraph
 * bidi are separate properties and out of scope.
 */

const scripts: Array<[key: string, wordAttribute: string]> = [
  ['latin', 'val'], ['eastAsia', 'eastAsia'], ['bidi', 'bidi']
]

function runProperties(run: XmlNode): XmlNode | undefined {
  return children(run).find(child => name(child) === 'w:rPr')
}

export function importRunLanguage(run: XmlNode): RunMark[] {
  const properties = runProperties(run)
  const language = properties && children(properties).find(child => name(child) === 'w:lang')
  if (!language) return []
  const attrs: Record<string, unknown> = {}
  for (const [key, wordAttribute] of scripts) {
    const value = attribute(language, wordAttribute)
    if (value && isWordLanguageTag(value)) attrs[key] = value
  }
  return Object.keys(attrs).length ? [{ type: 'wordLanguage', attrs }] : []
}

/** Normalize the canonical `wordLanguage` mark into the three script slots. */
export function normalizedLanguage(marks: RunMark[]): Record<string, string | null> {
  const attrs = marks.find(mark => mark.type === 'wordLanguage')?.attrs || {}
  const result: Record<string, string | null> = {}
  for (const [key] of scripts) {
    const value = attrs[key]
    if (value == null) {
      result[key] = null
    } else if (isWordLanguageTag(value)) {
      result[key] = value
    } else {
      throw new Error('Unsupported Word language tag')
    }
  }
  return result
}

/**
 * Compute the `w:lang` rewrite for a run whose language mark changed. Callers
 * merge `tags` into their retained-property filter exactly like
 * `styleChanges`. Unchanged marks produce no tags and no output, so historical
 * models that never represented language metadata keep exact bytes.
 */
export function languageChanges(marks: RunMark[], sourceRun: XmlNode | undefined): {
  tags: string[]; added: string
} {
  const next = normalizedLanguage(marks)
  const before = normalizedLanguage(sourceRun ? importRunLanguage(sourceRun) : [])
  if (JSON.stringify(next) === JSON.stringify(before)) return { tags: [], added: '' }
  const properties = sourceRun && runProperties(sourceRun)
  const languages = properties ? children(properties).filter(child => name(child) === 'w:lang') : []
  if (languages.length > 1) throw new Error('Duplicate Word run formatting property')
  const original = languages[0]
  if (original) {
    if (children(original).some(child => !(child.type === 'text' && !child.data.trim()))) {
      throw new Error('Unsupported nonempty Word run formatting property')
    }
    if (namespace(original, 'w') && !WORD_NAMESPACES.has(namespace(original, 'w')!)) {
      throw new Error('Conflicting Word run formatting namespace alias')
    }
    // Fail closed rather than normalizing a malformed captured value.
    for (const [, wordAttribute] of scripts) {
      const value = attribute(original, wordAttribute)
      if (value && !isWordLanguageTag(value)) throw new Error('Unsupported Word language tag')
    }
  }
  const controlled = scripts.map(([, wordAttribute]) => wordAttribute)
  const attrs = original && 'attribs' in original ? Object.entries(original.attribs).filter(([key]) => {
    const pieces = key.split(':')
    return pieces.length !== 2 || !WORD_NAMESPACES.has(namespace(original, pieces[0]) || '') || !controlled.includes(pieces[1])
  }) : []
  const retained = attrs.map(([key, value]) => ` ${key}="${escapeXml(value)}"`).join('')
  const values = scripts.filter(([key]) => next[key] !== null)
    .map(([key, wordAttribute]) => ` w:${wordAttribute}="${escapeXml(next[key]!)}"`).join('')
  if (!values) {
    // Clearing every script removes the element only when nothing unknown
    // would be discarded with it.
    if (attrs.some(([key]) => key !== 'xmlns' && !key.startsWith('xmlns:'))) {
      throw new Error('Removing extended Word run formatting requires an adapter')
    }
    return { tags: ['w:lang'], added: '' }
  }
  return { tags: ['w:lang'], added: `<w:lang${retained}${values}/>` }
}
