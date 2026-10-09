import { isWordStoryFieldNode, type WordStoryFieldNode } from './word-story-fields'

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

/** Marks a story model paragraph may carry (mirrors the canonical run mark subset). */
const WORD_STORY_MARK_TYPES = ['bold', 'italic', 'underline', 'strike', 'textStyle', 'highlight', 'wordLanguage'] as const

/**
 * Validated story model: `doc` with paragraph blocks whose inline content is
 * text, hard breaks and authored story field nodes. Paragraph attributes stay
 * unconstrained here (the source-bound editors fail closed on unsupported
 * properties); inline content and marks are bounded so a story model can never
 * smuggle arbitrary XML, an unknown inline node or an executable field.
 */
export function isWordStoryModel(model: unknown): model is Record<string, unknown> {
  if (!model || typeof model !== 'object' || Array.isArray(model)) return false
  const doc = model as { type?: unknown; attrs?: unknown; content?: unknown }
  if (doc.type !== 'doc' || !Array.isArray(doc.content) || doc.content.length > 1000) return false
  const attrs = doc.attrs as Record<string, unknown> | undefined
  if (attrs && attrs.wordStories != null) return false
  return (doc.content as unknown[]).every(paragraph => {
    if (!paragraph || typeof paragraph !== 'object' || Array.isArray(paragraph)) return false
    const block = paragraph as { type?: unknown; content?: unknown }
    if (block.type !== 'paragraph') return false
    if (block.content === undefined) return true
    if (!Array.isArray(block.content)) return false
    return (block.content as unknown[]).every(node => {
      if (!node || typeof node !== 'object' || Array.isArray(node)) return false
      const inline = node as { type?: unknown; text?: unknown; marks?: unknown; content?: unknown }
      if (inline.type === 'wordField') {
        return inline.content === undefined && inline.marks === undefined && isWordStoryFieldNode(node)
      }
      if (inline.type !== 'text' && inline.type !== 'hardBreak') return false
      if (inline.text !== undefined && typeof inline.text !== 'string') return false
      if (inline.marks === undefined) return true
      return Array.isArray(inline.marks) && inline.marks.every(mark =>
        !!mark && typeof mark === 'object' && !Array.isArray(mark) &&
        (WORD_STORY_MARK_TYPES as readonly string[]).includes((mark as { type?: string }).type as string))
    })
  })
}

/**
 * Stable block identities of a story model, in document order: the paragraph's
 * `blockId` when present, otherwise the deterministic `story-block-<n>` label
 * used by the source-bound story field editor.
 */
export function storyModelBlockIds(model: Record<string, unknown> | null | undefined): string[] {
  if (!isWordStoryModel(model)) return []
  return ((model.content || []) as Array<{ attrs?: { blockId?: unknown } }>).map((paragraph, index) =>
    typeof paragraph.attrs?.blockId === 'string' ? paragraph.attrs.blockId : `story-block-${index + 1}`)
}

/**
 * Authored story field nodes of a story model, in document order, each bound
 * to its paragraph's stable `blockId`. Used to render, enumerate and verify
 * fields without re-parsing the model.
 */
export function storyModelFieldNodes(model: Record<string, unknown> | null | undefined):
  Array<{ blockId: string; index: number; attrs: WordStoryFieldNode['attrs'] }> {
  if (!isWordStoryModel(model)) return []
  const fields: Array<{ blockId: string; index: number; attrs: WordStoryFieldNode['attrs'] }> = []
  const content = (model.content || []) as Array<{ attrs?: { blockId?: unknown }; content?: unknown }>
  const blockIds = storyModelBlockIds(model)
  content.forEach((paragraph, blockIndex) => {
    const inline = Array.isArray(paragraph.content) ? paragraph.content as unknown[] : []
    inline.forEach((node, index) => {
      if (isWordStoryFieldNode(node)) fields.push({ blockId: blockIds[blockIndex], index, attrs: node.attrs })
    })
  })
  return fields
}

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
    return isWordStoryModel(story.model)
  })
}
