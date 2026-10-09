import { DOMSerializer, type Node as PMNode, type Schema } from '@tiptap/pm/model'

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

/**
 * Block-granular incremental serializer for the typing hot path.
 *
 * ProseMirror documents are persistent: a transaction only rebuilds the nodes
 * on the path it touched, so every untouched top-level block keeps its node
 * identity across transactions. `DOMSerializer.serializeNode` and
 * `Node#toJSON` are pure per node (they never look at siblings), which makes
 * a per-block identity cache authoritative — never stale by construction:
 *
 *   getHTML() === concat(serializeNode(child) for child in doc.children)
 *   getJSON() === { type, attrs?, content: children.map(toJSON) }
 *
 * Typing one keystroke into a 1200-paragraph document therefore re-serializes
 * exactly one block instead of walking the whole document; the per-keystroke
 * serialization cost becomes O(changed blocks) + O(block count) identity
 * checks instead of O(document).
 *
 * Cache storage: per-node `WeakMap`s keyed by node identity, so reuse survives
 * block insertions that shift sibling indexes (paragraph split/join), and
 * entries are released by the GC as soon as a node is no longer retained by
 * any document — bounded by live PM state, no manual eviction needed.
 *
 * Snapshot authority contract (JSON): unlike `Node#toJSON` — which aliases the
 * live `attrs` object of every node — the cached block JSON is a deep-owned,
 * deeply frozen copy, and the returned root snapshot (including its attrs
 * copy) is frozen as well. Returned snapshots are therefore strictly
 * read-only: mutating one throws in strict mode instead of silently poisoning
 * every future authoritative snapshot for unchanged PM nodes. Callers that
 * need to edit must `structuredClone` first (the established pattern in
 * `word-story-edit.ts` / `word-section-edit.ts` / `document-persistence.ts`).
 * Live ProseMirror state is never frozen: attrs are deep-cloned *before*
 * freezing, so `doc.attrs` and node attrs stay mutable for PM internals.
 */
export interface IncrementalDocSerializer {
  /**
   * HTML for `doc`. Identical output to `serializeDoc()` (which must be
   * `() => editor.getHTML()`); the fallback is used only when no DOM is
   * available (non-renderer environments).
   */
  serializeHtml: (doc: PMNode, serializeDoc: () => string) => string
  /**
   * JSON snapshot for `doc`. Structurally identical to `serializeJson()`
   * (which must be `() => editor.getJSON()`): same keys, same order, deep
   * equality. The returned object graph is deeply frozen and read-only; any
   * deviation from the plain-doc contract (e.g. unexpected root marks) fails
   * closed to the authoritative full `serializeJson()` walk.
   */
  serializeJson: (doc: PMNode, serializeJson: () => Record<string, unknown>) => Record<string, unknown>
  /** Test/diagnostic counters (not part of the hot-path contract). */
  stats: () => { blocks: number; htmlSerialized: number; jsonSerialized: number; cacheHits: number; docMisses: number }
  /** Drops cached root state. Per-node WeakMap entries are GC-released. */
  reset: () => void
}

/** Deep-clone a JSON-safe value and freeze the clone (never the source). */
function deepFreezeClone<T>(value: T): T {
  if (value === null || typeof value !== 'object') return value
  if (Array.isArray(value)) {
    const copy = value.map((entry) => deepFreezeClone(entry))
    return Object.freeze(copy) as T
  }
  const copy: Record<string, unknown> = {}
  for (const key of Object.keys(value as Record<string, unknown>)) {
    copy[key] = deepFreezeClone((value as Record<string, unknown>)[key])
  }
  return Object.freeze(copy) as T
}

export function createIncrementalDocSerializer(schema: Schema): IncrementalDocSerializer {
  const domSerializer = DOMSerializer.fromSchema(schema)
  // Per-node caches survive block index shifts and are released with the nodes.
  const htmlByNode = new WeakMap<PMNode, string>()
  const jsonByNode = new WeakMap<PMNode, unknown>()
  let lastDoc: PMNode | null = null
  let blockCount = 0
  let lastHtml: string | null = null
  // Root attrs are deep-cloned and frozen once per attrs object identity
  // (doc attrs only change via setDocAttribute, never during typing), so the
  // OOXML wordSections/wordStories/styles payloads cost O(1) per keystroke.
  let lastAttrs: Record<string, unknown> | null = null
  let lastFrozenAttrs: Record<string, unknown> | null = null
  let htmlSerialized = 0
  let jsonSerialized = 0
  let cacheHits = 0
  let docMisses = 0

  const nodeHtml = (node: PMNode): string => {
    const wrapper = document.createElement('div')
    // serializeNode returns a real DOM node (top-level children are always
    // elements for a block-only doc); innerHTML of the wrapper equals the
    // markup the fragment serializer would emit for this child in place.
    wrapper.appendChild(domSerializer.serializeNode(node) as globalThis.Node)
    return wrapper.innerHTML
  }

  /** Per-child cached value, recomputed only for nodes the transaction rebuilt. */
  const mapChildren = <T>(doc: PMNode, cache: WeakMap<PMNode, T>, compute: (node: PMNode) => T,
    onCompute: () => void): T[] => {
    const values: T[] = []
    doc.forEach((child) => {
      let value = cache.get(child)
      if (value === undefined) {
        onCompute()
        value = compute(child)
        cache.set(child, value)
      } else {
        cacheHits += 1
      }
      values.push(value)
    })
    return values
  }

  const frozenRootAttrs = (doc: PMNode): Record<string, unknown> | null => {
    const attrs = doc.attrs as Record<string, unknown>
    if (Object.keys(attrs).length === 0) return null
    if (attrs !== lastAttrs) {
      lastAttrs = attrs
      lastFrozenAttrs = deepFreezeClone(attrs)
    }
    return lastFrozenAttrs
  }

  return {
    serializeHtml(doc, serializeDoc) {
      if (typeof document === 'undefined') return serializeDoc()
      if (doc === lastDoc && lastHtml !== null) return lastHtml
      docMisses += 1
      lastHtml = mapChildren(doc, htmlByNode, nodeHtml, () => { htmlSerialized += 1 }).join('')
      blockCount = doc.childCount
      lastDoc = doc
      return lastHtml
    },
    serializeJson(doc, serializeJson) {
      // Fail closed: a doc node never carries marks in ProseMirror (and
      // Node#toJSON would not emit them at the root), so anything else means
      // the plain-doc assumptions do not hold — defer to the authoritative
      // full serialization instead of guessing.
      if (doc.marks.length !== 0) return serializeJson()
      if (doc !== lastDoc) {
        docMisses += 1
        blockCount = doc.childCount
        lastDoc = doc
        lastHtml = null
      }
      const json: Record<string, unknown> = { type: doc.type.name }
      // Mirror Node#toJSON: attrs only when non-empty, content only when the
      // fragment is non-empty (a canonical doc always has at least one block).
      const attrs = frozenRootAttrs(doc)
      if (attrs) json.attrs = attrs
      if (doc.content.size > 0) {
        // Deep-owned + deeply frozen at cache time: later callers cannot
        // poison authoritative snapshots by mutating a previously returned
        // text/content/marks object (the alias hazard in raw Node#toJSON).
        json.content = Object.freeze(mapChildren(doc, jsonByNode,
          (node) => deepFreezeClone(node.toJSON()), () => { jsonSerialized += 1 }))
      }
      // Freeze the root snapshot shallowly; children and attrs are already
      // deeply frozen, so the whole returned graph is read-only.
      return Object.freeze(json)
    },
    stats: () => ({ blocks: blockCount, htmlSerialized, jsonSerialized, cacheHits, docMisses }),
    reset() {
      lastDoc = null
      blockCount = 0
      lastHtml = null
      lastAttrs = null
      lastFrozenAttrs = null
    }
  }
}
