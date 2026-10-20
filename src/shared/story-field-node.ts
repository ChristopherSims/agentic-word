/**
 * Editor inline atom for an authored story field (`wordField`).
 *
 * A field is data, never code. This node stores only the *typed* parameters of
 * the field plus its cached display projection; the instruction is derived from
 * the parameters (`wordStoryFieldInstruction`) and is never stored, parsed from
 * markup, or rendered. There is deliberately no `instruction` attribute, so a
 * DDE, macro, INCLUDE or arbitrary instruction cannot enter the model through
 * the editor, a paste, or a hand-edited HTML payload.
 *
 * Validation rules (all enforced in `wordFieldNodeAttrsFromHtml` and again by
 * `isWordStoryFieldNode` / `isWordStoryModel`):
 * - `kind` ∈ { page, numPages, ref, toc }.
 * - `ref` requires a Word bookmark name (`[A-Za-z_][A-Za-z0-9_]{0,39}`) and
 *   refuses `levels`, `pageNumbers`, `separator` and `numberFormat`.
 * - `toc` accepts an optional bounded heading window (`from`/`to`, 1–9,
 *   `from ≤ to`), an optional `pageNumbers` omission (`\n`), an optional
 *   bounded `omitLevels` window (`\n a-b`), an optional bounded literal
 *   `separator` (`\p "…"`, 1–8 printable characters with no
 *   quote/backslash/control), an optional bounded `styleMappings` list
 *   (`\t "Style,level,…"`), an optional `scopeBookmark` (`\b Name`) and
 *   refuses `bookmark`/`numberFormat`/`caseFormat`.
 * - `page`/`numPages` accept an optional `numberFormat` token
 *   (`Arabic|ALPHABETIC|alphabetic|ROMAN|roman|Hex`, the `\*` display switch) and
 *   refuse the `toc`/`ref` parameters.
 * - `ref` additionally accepts exactly one `\*` switch: a `caseFormat`
 *   (`Upper|Lower|FirstCap|Caps`) or a `numberFormat`, never both.
 * - `hyperlink` is an optional boolean for `ref`/`toc` only.
 * - `cached` is the display projection: bounded, control-free text.
 * - `form` is `simple` or `complex` (absent means `complex`).
 * - Any other attribute, any non-object attrs, and any missing/invalid `cached`
 *   drop the node (HTML parse returns `false`).
 *
 * No attribute is lossy: every parsed switch attribute is re-rendered, and
 * every switch attribute is validated against the bounded parameter contract,
 * so an authored or pasted parameter can never be silently dropped.
 *
 * The atom is inline and non-editable; its only visible content is the cached
 * string. Page-number/geometry truth stays in the main process — the renderer
 * can display and edit the cached projection but never assert a verified
 * derivation.
 */
import { Node, mergeAttributes } from '@tiptap/core'
import {
  isWordStoryBookmark, isWordStoryFieldCache, isWordStoryFieldCaseFormat, isWordStoryFieldNode,
  isWordStoryFieldNumberFormat, isWordStoryFieldSeparator, isWordStoryTocStyleMappings,
  wordStoryFieldNodeForm,
  type WordStoryFieldNode
} from './word-story-fields'

/** Canonical model node name for an authored story field. */
export const WORD_FIELD_NODE_NAME = 'wordField'

/** HTML hook attributes; every value is re-validated on parse. */
const KIND_ATTRIBUTE = 'data-word-field-kind'
const BOOKMARK_ATTRIBUTE = 'data-word-field-bookmark'
const LEVELS_ATTRIBUTE = 'data-word-field-levels'
const HYPERLINK_ATTRIBUTE = 'data-word-field-hyperlink'
const PAGE_NUMBERS_ATTRIBUTE = 'data-word-field-pagenumbers'
const OMIT_LEVELS_ATTRIBUTE = 'data-word-field-omit-levels'
const SEPARATOR_ATTRIBUTE = 'data-word-field-separator'
const STYLE_MAPPINGS_ATTRIBUTE = 'data-word-field-style-mappings'
const SCOPE_BOOKMARK_ATTRIBUTE = 'data-word-field-scope-bookmark'
const PRESERVE_TABS_ATTRIBUTE = 'data-word-field-preserve-tabs'
const PRESERVE_BREAKS_ATTRIBUTE = 'data-word-field-preserve-line-breaks'
const CASE_FORMAT_ATTRIBUTE = 'data-word-field-case-format'
const NUMBER_FORMAT_ATTRIBUTE = 'data-word-field-number-format'
const FORM_ATTRIBUTE = 'data-word-field-form'
const TEXT_ATTRIBUTE = 'data-word-field-text'

const LEVELS_PATTERN = /^([1-9])-([1-9])$/

/**
 * Rebuild the typed attributes of a field node from its HTML representation.
 * Returns `false` (dropping the node) whenever any rule above is violated, so
 * markup can never widen the field contract.
 */
export function wordFieldNodeAttrsFromHtml(element: {
  getAttribute: (name: string) => string | null
  textContent: string | null
}): WordStoryFieldNode['attrs'] | false {
  const kind = element.getAttribute(KIND_ATTRIBUTE)
  const attrs: Record<string, unknown> = { kind }
  for (const [key, attribute] of [['preserveTabs', PRESERVE_TABS_ATTRIBUTE], ['preserveLineBreaks', PRESERVE_BREAKS_ATTRIBUTE]]) {
    const value = element.getAttribute(attribute)
    if (value !== null) {
      if (value !== '1') return false
      attrs[key] = true
    }
  }
  const bookmark = element.getAttribute(BOOKMARK_ATTRIBUTE)
  if (bookmark !== null) attrs.bookmark = bookmark
  const levels = element.getAttribute(LEVELS_ATTRIBUTE)
  if (levels !== null) {
    const match = LEVELS_PATTERN.exec(levels)
    if (!match) return false
    attrs.levels = { from: Number(match[1]), to: Number(match[2]) }
  }
  const hyperlink = element.getAttribute(HYPERLINK_ATTRIBUTE)
  if (hyperlink !== null) {
    if (hyperlink !== '1' && hyperlink !== '0') return false
    attrs.hyperlink = hyperlink === '1'
  }
  const pageNumbers = element.getAttribute(PAGE_NUMBERS_ATTRIBUTE)
  if (pageNumbers !== null) {
    if (pageNumbers !== '1' && pageNumbers !== '0') return false
    attrs.pageNumbers = pageNumbers === '1'
  }
  const omitLevels = element.getAttribute(OMIT_LEVELS_ATTRIBUTE)
  if (omitLevels !== null) {
    const match = LEVELS_PATTERN.exec(omitLevels)
    if (!match) return false
    attrs.omitLevels = { from: Number(match[1]), to: Number(match[2]) }
  }
  // `Style,level;Style,level` — style names exclude `,`/`;` by contract, so
  // this encoding is injective for the bounded mapping domain.
  const styleMappings = element.getAttribute(STYLE_MAPPINGS_ATTRIBUTE)
  if (styleMappings !== null) {
    const pairs = styleMappings.split(';').map(entry => {
      const comma = entry.lastIndexOf(',')
      return comma === -1 ? null : { style: entry.slice(0, comma), level: Number(entry.slice(comma + 1)) }
    })
    if (pairs.some(pair => pair === null || !Number.isInteger(pair.level)) ||
      !isWordStoryTocStyleMappings(pairs)) return false
    attrs.styleMappings = pairs
  }
  const scopeBookmark = element.getAttribute(SCOPE_BOOKMARK_ATTRIBUTE)
  if (scopeBookmark !== null) {
    if (!isWordStoryBookmark(scopeBookmark)) return false
    attrs.scopeBookmark = scopeBookmark
  }
  const caseFormat = element.getAttribute(CASE_FORMAT_ATTRIBUTE)
  if (caseFormat !== null) {
    if (!isWordStoryFieldCaseFormat(caseFormat)) return false
    attrs.caseFormat = caseFormat
  }
  const separator = element.getAttribute(SEPARATOR_ATTRIBUTE)
  if (separator !== null) {
    if (!isWordStoryFieldSeparator(separator)) return false
    attrs.separator = separator
  }
  const numberFormat = element.getAttribute(NUMBER_FORMAT_ATTRIBUTE)
  if (numberFormat !== null) {
    if (!isWordStoryFieldNumberFormat(numberFormat)) return false
    attrs.numberFormat = numberFormat
  }
  const form = element.getAttribute(FORM_ATTRIBUTE)
  if (form !== null) {
    if (form !== 'simple' && form !== 'complex') return false
    attrs.form = form
  }
  // The cached projection is carried as an attribute so the atom's DOM text
  // stays a pure display of the same value.
  const cached = element.getAttribute(TEXT_ATTRIBUTE)
  attrs.cached = cached !== null ? cached : (element.textContent ?? '')
  if (!isWordStoryFieldCache(attrs.cached)) return false
  const node = { type: WORD_FIELD_NODE_NAME, attrs }
  return isWordStoryFieldNode(node) ? node.attrs : false
}

/** Inline, non-editable atom for an authored story field. */
export const WordFieldNode = Node.create({
  name: WORD_FIELD_NODE_NAME,
  inline: true,
  group: 'inline',
  atom: true,
  selectable: true,
  draggable: false,
  addAttributes: () => ({
    kind: { default: null, parseHTML: () => null, renderHTML: () => ({}) },
    bookmark: { default: null, parseHTML: () => null, renderHTML: () => ({}) },
    levels: { default: null, parseHTML: () => null, renderHTML: () => ({}) },
    hyperlink: { default: null, parseHTML: () => null, renderHTML: () => ({}) },
    pageNumbers: { default: null, parseHTML: () => null, renderHTML: () => ({}) },
    omitLevels: { default: null, parseHTML: () => null, renderHTML: () => ({}) },
    separator: { default: null, parseHTML: () => null, renderHTML: () => ({}) },
    styleMappings: { default: null, parseHTML: () => null, renderHTML: () => ({}) },
    scopeBookmark: { default: null, parseHTML: () => null, renderHTML: () => ({}) },
    preserveTabs: { default: null, parseHTML: () => null, renderHTML: () => ({}) },
    preserveLineBreaks: { default: null, parseHTML: () => null, renderHTML: () => ({}) },
    numberFormat: { default: null, parseHTML: () => null, renderHTML: () => ({}) },
    caseFormat: { default: null, parseHTML: () => null, renderHTML: () => ({}) },
    form: { default: null, parseHTML: () => null, renderHTML: () => ({}) },
    cached: { default: '', parseHTML: () => null, renderHTML: () => ({}) }
  }),
  parseHTML: () => [{
    tag: `span[${KIND_ATTRIBUTE}]`,
    getAttrs: element => wordFieldNodeAttrsFromHtml(element as unknown as {
      getAttribute: (name: string) => string | null
      textContent: string | null
    })
  }],
  renderHTML: ({ node, HTMLAttributes }) => {
    // ProseMirror's `node.type` is a NodeType, not the model node name, so the
    // model value is rebuilt from the attributes before it is validated.
    const value: WordStoryFieldNode = {
      type: WORD_FIELD_NODE_NAME,
      attrs: (node as unknown as { attrs: WordStoryFieldNode['attrs'] }).attrs
    }
    if (!isWordStoryFieldNode(value)) return ['span', { 'data-word-field': 'invalid' }, 'Invalid Word field']
    const attrs: Record<string, string> = {
      [KIND_ATTRIBUTE]: value.attrs.kind,
      [TEXT_ATTRIBUTE]: value.attrs.cached,
      [FORM_ATTRIBUTE]: wordStoryFieldNodeForm(value.attrs)
    }
    if (value.attrs.preserveTabs) attrs[PRESERVE_TABS_ATTRIBUTE] = '1'
    if (value.attrs.preserveLineBreaks) attrs[PRESERVE_BREAKS_ATTRIBUTE] = '1'
    if (value.attrs.bookmark !== undefined && value.attrs.bookmark !== null) {
      attrs[BOOKMARK_ATTRIBUTE] = value.attrs.bookmark
    }
    if (value.attrs.levels !== undefined && value.attrs.levels !== null) {
      attrs[LEVELS_ATTRIBUTE] = `${value.attrs.levels.from}-${value.attrs.levels.to}`
    }
    if (value.attrs.hyperlink !== undefined && value.attrs.hyperlink !== null) {
      attrs[HYPERLINK_ATTRIBUTE] = value.attrs.hyperlink ? '1' : '0'
    }
    if (value.attrs.pageNumbers !== undefined && value.attrs.pageNumbers !== null) {
      attrs[PAGE_NUMBERS_ATTRIBUTE] = value.attrs.pageNumbers ? '1' : '0'
    }
    if (value.attrs.omitLevels !== undefined && value.attrs.omitLevels !== null) {
      attrs[OMIT_LEVELS_ATTRIBUTE] = `${value.attrs.omitLevels.from}-${value.attrs.omitLevels.to}`
    }
    if (value.attrs.styleMappings !== undefined && value.attrs.styleMappings !== null) {
      attrs[STYLE_MAPPINGS_ATTRIBUTE] =
        value.attrs.styleMappings.map(mapping => `${mapping.style},${mapping.level}`).join(';')
    }
    if (value.attrs.scopeBookmark !== undefined && value.attrs.scopeBookmark !== null) {
      attrs[SCOPE_BOOKMARK_ATTRIBUTE] = value.attrs.scopeBookmark
    }
    if (value.attrs.caseFormat !== undefined && value.attrs.caseFormat !== null) {
      attrs[CASE_FORMAT_ATTRIBUTE] = value.attrs.caseFormat
    }
    if (value.attrs.separator !== undefined && value.attrs.separator !== null) {
      attrs[SEPARATOR_ATTRIBUTE] = value.attrs.separator
    }
    if (value.attrs.numberFormat !== undefined && value.attrs.numberFormat !== null) {
      attrs[NUMBER_FORMAT_ATTRIBUTE] = value.attrs.numberFormat
    }
    return ['span', mergeAttributes(HTMLAttributes, {
      'data-word-field': 'true', contenteditable: 'false', class: `word-field word-field-${value.attrs.kind}`
    }, attrs), value.attrs.cached]
  },
  addKeyboardShortcuts: () => ({})
})

/** Guard used by commands/UI to decide whether a node value is a valid field. */
export const isWordFieldNodeValue = isWordStoryFieldNode

/**
 * Exact registration points the parent must add for this node to round-trip
 * through the canonical model, the editor schema and HTML import. Exported as
 * data so a test can pin the checklist instead of relying on prose.
 */
export const WORD_FIELD_EXTENSION_REGISTRATION = {
  /** Canonical model schema (main process) — add `WordFieldNode` to `getSchema([...])`. */
  schema: 'src/main/canonical-model.ts',
  /** Renderer editor extensions — add `WordFieldNode` to the shared extension list. */
  extensions: 'src/renderer/extensions.ts',
  /** HTML parser allow-list for the field span (sanitizer) if one is configured. */
  htmlAllowList: ['span[data-word-field]'],
  /** Node name registered in the TipTap schema. */
  nodeName: WORD_FIELD_NODE_NAME,
  /** Attributes the schema must expose, in canonical order. */
  attributes: [
    'kind', 'bookmark', 'levels', 'hyperlink', 'pageNumbers', 'omitLevels', 'separator', 'styleMappings',
    'scopeBookmark', 'preserveTabs', 'preserveLineBreaks', 'numberFormat', 'caseFormat', 'form', 'cached'
  ] as const,
  /** HTML hook attributes, in canonical order (all re-validated on parse). */
  htmlAttributes: [
    KIND_ATTRIBUTE, BOOKMARK_ATTRIBUTE, LEVELS_ATTRIBUTE, HYPERLINK_ATTRIBUTE, PAGE_NUMBERS_ATTRIBUTE,
    OMIT_LEVELS_ATTRIBUTE, SEPARATOR_ATTRIBUTE, STYLE_MAPPINGS_ATTRIBUTE, SCOPE_BOOKMARK_ATTRIBUTE,
    PRESERVE_TABS_ATTRIBUTE, PRESERVE_BREAKS_ATTRIBUTE,
    NUMBER_FORMAT_ATTRIBUTE, CASE_FORMAT_ATTRIBUTE, FORM_ATTRIBUTE, TEXT_ATTRIBUTE
  ] as const
} as const
