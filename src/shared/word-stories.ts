export interface WordStory {
  kind: 'header' | 'footer'
  variant: 'default' | 'first' | 'even'
  relationshipId?: string
  partName?: string
  /** Original captured-part fingerprint. Current bytes are bound by the owned package hash. */
  checksum?: string
  model: Record<string, unknown> | null
}
export interface WordStories { version: 1; stories: WordStory[]; evenAndOddHeaders?: boolean }

/**
 * Section story-slot target token for a story: the package part name for
 * captured stories, or `model:<kind>:<variant>` for authored model-owned
 * stories (mirrors the `WordSectionStorySlot.target` contract).
 */
export function wordStoryTarget(story: WordStory): string {
  return story.partName || `model:${story.kind}:${story.variant}`
}

/**
 * True when a story model is an explicit blank: an empty document or a single
 * empty paragraph. Sections referencing a blank story suppress the inherited
 * story for that slot (Word renders an empty header/footer), which is the only
 * supported suppression mechanism — slots are never silently dropped.
 */
export function isBlankWordStoryModel(model: WordStory['model']): boolean {
  if (!model || typeof model !== 'object' || (model as { type?: unknown }).type !== 'doc') return false
  const content = ((model as { content?: unknown }).content || []) as Array<Record<string, unknown>>
  if (!content.length) return true
  if (content.length !== 1) return false
  const only = content[0]
  if (!only || only.type !== 'paragraph') return false
  const attrs = (only.attrs || {}) as Record<string, unknown>
  if (Object.keys(attrs).some(key => key !== 'blockId' && attrs[key] != null)) return false
  return (((only.content || []) as Array<Record<string, unknown>>)
    .every(node => node && node.type === 'text' && !node.text))
}
export function isWordStories(value: unknown): value is WordStories {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false
  const root = value as WordStories
  if (root.version !== 1 || Object.keys(root).some(key => !['version', 'stories', 'evenAndOddHeaders'].includes(key)) ||
    (root.evenAndOddHeaders !== undefined && typeof root.evenAndOddHeaders !== 'boolean') ||
    !Array.isArray(root.stories) || root.stories.length > 32 || JSON.stringify(root).length > 2 * 1024 * 1024) return false
  const parts = new Set<string>()
  const authored = new Set<string>()
  return root.stories.every(story => {
    if (!story || typeof story !== 'object' || Object.keys(story).some(key =>
      !['kind', 'variant', 'relationshipId', 'partName', 'checksum', 'model'].includes(key)) ||
      !['header', 'footer'].includes(story.kind) || !['default', 'first', 'even'].includes(story.variant)) return false
    const bound = story.relationshipId !== undefined || story.partName !== undefined || story.checksum !== undefined
    if (bound && (typeof story.relationshipId !== 'string' || !/^[a-zA-Z0-9_.-]{1,128}$/.test(story.relationshipId) ||
      typeof story.partName !== 'string' || !/^word\/[a-zA-Z0-9_./-]+\.xml$/.test(story.partName) ||
      story.partName.split('/').some(piece => !piece || piece === '.' || piece === '..') ||
      typeof story.checksum !== 'string' || !/^sha256:[a-f0-9]{64}$/.test(story.checksum) || parts.has(story.partName))) return false
    if (bound) parts.add(story.partName!)
    else {
      const key = `${story.kind}:${story.variant}`
      if (!story.model || authored.has(key)) return false
      authored.add(key)
    }
    if (story.model === null) return true
    if (!story.model || story.model.type !== 'doc' || !Array.isArray(story.model.content) ||
      story.model.content.length > 1000 || !story.model.content.every((paragraph: any) =>
        paragraph?.type === 'paragraph' && (paragraph.content === undefined || (Array.isArray(paragraph.content) &&
          paragraph.content.every((node: any) => ['text', 'hardBreak'].includes(node?.type) &&
            (node.marks === undefined || (Array.isArray(node.marks) && node.marks.every((mark: any) =>
              ['bold', 'italic', 'underline', 'strike', 'textStyle', 'highlight', 'wordLanguage'].includes(mark?.type))))))))) return false
    const attrs = story.model.attrs as Record<string, unknown> | undefined
    return !attrs || attrs.wordStories == null
  })
}
