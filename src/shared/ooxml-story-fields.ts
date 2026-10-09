import { isWordFields, type WordFields } from './ooxml-annotations'
import { isWordStoryFieldScope, type WordStoryFieldScope } from './word-story-fields'

export interface WordStoryFields {
  version: 1
  stories: Array<{ scope: WordStoryFieldScope; blockIds: string[]; fields: WordFields }>
}

export function isWordStoryFields(value: unknown): value is WordStoryFields {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false
  const attrs = value as Record<string, unknown>
  if (attrs.version !== 1 || Object.keys(attrs).some(key => !['version', 'stories'].includes(key)) ||
    !Array.isArray(attrs.stories) || attrs.stories.length > 256) return false
  const parts = new Set<string>()
  return attrs.stories.every(value => {
    if (!value || typeof value !== 'object' || Array.isArray(value)) return false
    const entry = value as Record<string, unknown>
    if (Object.keys(entry).some(key => !['scope', 'blockIds', 'fields'].includes(key)) ||
      !isWordStoryFieldScope(entry.scope) || !isWordFields(entry.fields)) return false
    if (parts.has(entry.scope.partName)) return false
    parts.add(entry.scope.partName)
    return Array.isArray(entry.blockIds) && entry.blockIds.length <= 10000 &&
      new Set(entry.blockIds).size === entry.blockIds.length &&
      entry.blockIds.every(id => typeof id === 'string' && /^[a-zA-Z0-9_-]{1,128}$/.test(id)) &&
      entry.fields.fields.every(field => entry.blockIds instanceof Array &&
        entry.blockIds.includes(field.anchor.blockId))
  })
}
