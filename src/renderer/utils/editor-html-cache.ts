import type { Node as PMNode } from '@tiptap/pm/model'

/**
 * Caches the last full-document HTML serialization keyed by document identity.
 *
 * ProseMirror documents are immutable: for a fixed schema, the same `doc`
 * object always serializes to the same HTML, so an identity hit is
 * authoritative and never serves stale content.
 *
 * Why this exists (typing-latency hot path): each keystroke dispatches one
 * transaction that is observed by `onTransaction` (durable store projection),
 * `onUpdate` (derived stats/spellcheck batching), and the rAF-batched update
 * pass. Without a shared cache, each observer re-serialized the entire
 * document — up to three full `editor.getHTML()` walks per keystroke.
 */
export interface HtmlSerializationCache {
  /**
   * Returns the cached HTML for `doc`, or runs `serializeDoc` once and caches
   * the result. `serializeDoc` must serialize exactly the passed `doc`.
   */
  serialize: (doc: PMNode, serializeDoc: () => string) => string
  /** Drops the cached entry (e.g. when the owning editor is destroyed). */
  reset: () => void
}

export function createHtmlSerializationCache(): HtmlSerializationCache {
  let lastDoc: PMNode | null = null
  let lastHtml = ''
  return {
    serialize(doc, serializeDoc) {
      if (doc === lastDoc) return lastHtml
      const html = serializeDoc()
      lastDoc = doc
      lastHtml = html
      return html
    },
    reset() {
      lastDoc = null
      lastHtml = ''
    }
  }
}
