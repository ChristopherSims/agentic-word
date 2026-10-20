/**
 * Canonical history/version snapshot boundary.
 *
 * The version-control boundary (`vcs-commit`, `vcs-stash-push`) records the
 * editor's HTML only after proving it is the deterministic projection of the
 * validated canonical model (`canonicalModelHTML`). The renderer produces that
 * HTML with `editor.getHTML()`, and ProseMirror's `DOMSerializer` builds real
 * DOM elements (`dom.style.cssText = value` for a `style` attribute) whose
 * `innerHTML` the browser re-serializes through the CSSOM. The canonical
 * projection emits the authored declaration text verbatim, so byte equality
 * rejects an *equivalent* serialization of the same validated model. The native
 * combined note/field review workflow hit exactly this: the auto-recorded
 * `[Agent] Applied 1 document operation` commit failed with "Canonical version
 * snapshot does not match the editor content" for a document whose page break
 * carries `style="page-break-after: always"`.
 *
 * `isCanonicalHistoryContent` keeps the comparison exact for everything except
 * the two things the CSSOM rewrites, verified against a real Chromium probe:
 *
 * 1. Where the `style` attribute appears inside its tag. A CSSOM-authored style
 *    attribute is materialized after every attribute already on the element, so
 *    `<div data-page-break="true" style="…" contenteditable="false">` is
 *    serialized as `<div data-page-break="true" contenteditable="false"
 *    style="…">`. Attribute order inside a tag is not semantic in HTML, so style
 *    values are compared positionally per tag while every other attribute keeps
 *    its exact name, value and order.
 * 2. How CSS declaration text is serialized. The CSSOM normalizes whitespace and
 *    trailing `;`, renames legacy properties (`page-break-after` ->
 *    `break-after`) and their keywords (`always` -> `page`), rewrites hex colors
 *    as `rgb(r, g, b)`, re-quotes `font-family` names, collapses a complete box
 *    longhand set back into its shorthand (`margin: 12.5pt 0pt 0pt 11pt`),
 *    re-orders `drop-shadow()` arguments (color first, `rgba(…, 1)` ->
 *    `rgb(…)`), and re-serializes numbers to six significant digits
 *    (`14.666666666666666px` -> `14.6667px`, `1234567px` -> `1.23457e+06px`).
 *
 * Every rewrite above is *form* only: it cannot turn a substantively different
 * document into an accepted one. Document structure, element and attribute
 * names, every non-style attribute value, all text, declaration order and each
 * declaration's value semantics must still match, and values that cannot be
 * modeled (unknown properties, `url(...)`/quoted payloads, unbalanced syntax)
 * fall back to exact text comparison, so unmodeled mismatches are rejected
 * rather than discarded. Source model/candidate hashes and the asset/authority
 * checks (`verifyCanonicalAssets`) are untouched.
 */

import { canonicalModelHTML } from './canonical-model'

const NAMED_ENTITIES: Record<string, string> = {
  amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: '\u00a0'
}

/** Decode the entities both serializers can emit, including numeric references. */
function decodeEntities(value: string): string {
  return value.replace(/&(#[0-9]{1,7}|#[xX][0-9a-fA-F]{1,6}|[a-zA-Z][a-zA-Z0-9]{1,31});/g, (match, body: string) => {
    if (body.startsWith('#')) {
      const code = body[1] === 'x' || body[1] === 'X'
        ? Number.parseInt(body.slice(2), 16) : Number.parseInt(body.slice(1), 10)
      return Number.isInteger(code) && code > 0 && code <= 0x10ffff ? String.fromCodePoint(code) : match
    }
    return NAMED_ENTITIES[body] ?? match
  })
}

/** Split a declaration list on top-level `;` only (never inside quotes or functions). */
function splitDeclarations(value: string): string[] {
  const declarations: string[] = []
  let current = '', depth = 0, quote = ''
  for (let index = 0; index < value.length; index++) {
    const character = value[index]
    if (quote) {
      current += character
      if (character === quote && value[index - 1] !== '\\') quote = ''
      continue
    }
    if (character === '"' || character === "'") { quote = character; current += character; continue }
    if (character === '(') depth++
    else if (character === ')') depth = Math.max(0, depth - 1)
    if (character === ';' && depth === 0) { declarations.push(current); current = ''; continue }
    current += character
  }
  declarations.push(current)
  return declarations
}

/**
 * Split on a top-level separator. `separator` is either `,` (empty parts kept)
 * or a single space (whitespace runs collapsed). Returns null when quotes or
 * parentheses do not balance, so malformed text is never modeled.
 */
function splitTopLevel(value: string, separator: string): string[] | null {
  const parts: string[] = []
  let current = '', depth = 0, quote = ''
  for (let index = 0; index < value.length; index++) {
    const character = value[index]
    if (quote) {
      current += character
      if (character === quote && value[index - 1] !== '\\') quote = ''
      continue
    }
    if (character === '"' || character === "'") { quote = character; current += character; continue }
    if (character === '(') depth++
    else if (character === ')') { if (depth === 0) return null; depth-- }
    if (depth === 0 && character === separator) {
      if (separator === ',') parts.push(current)
      else if (current) parts.push(current)
      current = ''
      continue
    }
    current += character
  }
  if (quote || depth !== 0) return null
  if (current) parts.push(current)
  return parts
}

/** Legacy property spellings the CSSOM rewrites to their modern name. */
const PROPERTY_ALIASES: Record<string, string> = {
  'page-break-after': 'break-after', 'page-break-before': 'break-before', 'page-break-inside': 'break-inside'
}
/** Legacy keyword the CSSOM rewrites once the break properties are renamed. */
const BREAK_VALUE_ALIASES: Record<string, string> = { always: 'page' }
const BREAK_PROPERTIES = new Set(['break-after', 'break-before'])

/** Box shorthands the CSSOM collapses a complete longhand set back into. */
const BOX_SHORTHANDS: Array<{ shorthand: string; longhands: string[] }> = [
  { shorthand: 'margin', longhands: ['margin-top', 'margin-right', 'margin-bottom', 'margin-left'] },
  { shorthand: 'padding', longhands: ['padding-top', 'padding-right', 'padding-bottom', 'padding-left'] }
]

/** Properties whose numeric values the CSSOM re-serializes to six significant digits. */
const NUMERIC_PROPERTIES = new Set([
  'font-size', 'line-height', 'letter-spacing', 'word-spacing', 'text-indent',
  'margin-top', 'margin-right', 'margin-bottom', 'margin-left',
  'padding-top', 'padding-right', 'padding-bottom', 'padding-left',
  'height', 'width', 'min-height', 'max-height', 'min-width', 'max-width',
  'border-width', 'border-top-width', 'border-right-width', 'border-bottom-width', 'border-left-width'
])

interface Declaration { property: string; value: string | null }

/** Lowercased (or verbatim custom) property name with its CSSOM alias applied. */
function canonicalProperty(authored: string): string {
  if (authored.startsWith('--')) return authored
  const property = authored.toLowerCase()
  return PROPERTY_ALIASES[property] ?? property
}

/** Parse a declaration block, keeping declaration order. */
function parseDeclarations(value: string): Declaration[] {
  const declarations: Declaration[] = []
  for (const raw of splitDeclarations(decodeEntities(value))) {
    const declaration = raw.trim()
    if (!declaration) continue
    const separator = declaration.indexOf(':')
    if (separator < 0) { declarations.push({ property: declaration.replace(/\s+/g, ' '), value: null }); continue }
    declarations.push({ property: canonicalProperty(declaration.slice(0, separator).trim()),
      value: declaration.slice(separator + 1).trim() })
  }
  return declarations
}

/** Whitespace, quote and comma form the CSSOM would produce for a declaration value. */
function normalizeCssValue(value: string): string {
  let normalized = '', quote = '', pendingSpace = false, suppressSpace = false
  for (let index = 0; index < value.length; index++) {
    const character = value[index]
    if (quote) {
      if (character === quote && value[index - 1] !== '\\') { quote = ''; normalized += '"'; continue }
      normalized += character === '"' && quote === "'" ? '\\"' : character
      continue
    }
    if (character === '"' || character === "'") {
      if (pendingSpace && normalized.length) normalized += ' '
      quote = character; normalized += '"'; pendingSpace = false; continue
    }
    if (character === ',' || character === '(' || character === ')') {
      if (pendingSpace && normalized.endsWith(' ')) normalized = normalized.slice(0, -1)
      pendingSpace = false
      suppressSpace = true
      normalized += character
      continue
    }
    if (/\s/.test(character)) { if (!suppressSpace) pendingSpace = true; continue }
    suppressSpace = false
    if (pendingSpace && normalized.length) normalized += ' '
    pendingSpace = false
    normalized += character
  }
  return normalized
}

/** Six significant digits, the CSSOM's numeric serialization for lengths and numbers. */
function serializeCssNumber(value: number): string {
  const [mantissa, exponent] = value.toPrecision(6).split('e')
  const trimmed = mantissa.includes('.') ? mantissa.replace(/0+$/, '').replace(/\.$/, '') : mantissa
  if (exponent === undefined) return trimmed
  return `${trimmed}e${exponent.startsWith('-') ? '-' : '+'}${exponent.replace(/^[+-]/, '').padStart(2, '0')}`
}

const CSS_NUMBER = /-?(?:\d+\.?\d*|\.\d+)(?:[eE][+-]?\d+)?/g

/** Re-serialize every numeric token the way the CSSOM does (e.g. `6.666666666666667px`). */
function serializeNumbers(value: string): string {
  return value.replace(CSS_NUMBER, (token) => {
    const number = Number(token)
    return Number.isFinite(number) ? serializeCssNumber(number) : token
  })
}

/** A CSS color token in the exact form the CSSOM serializes it, or null when not a plain color. */
function canonicalColorToken(token: string): string | null {
  const text = token.trim()
  const hex = /^#([0-9a-f]{3}|[0-9a-f]{6})$/i.exec(text)
  if (hex) {
    const digits = hex[1].length === 3 ? Array.from(hex[1]).map(digit => digit + digit).join('') : hex[1]
    return `rgb(${Number.parseInt(digits.slice(0, 2), 16)}, ${Number.parseInt(digits.slice(2, 4), 16)}, ${Number.parseInt(digits.slice(4, 6), 16)})`
  }
  const functional = /^rgba?\(([^()]*)\)$/i.exec(text)
  if (!functional) return null
  const channels = functional[1].split(',').map(channel => channel.trim())
  if (channels.length !== 3 && channels.length !== 4) return null
  if (!channels.every(channel => /^\d+(?:\.\d+)?$/.test(channel))) return null
  const [red, green, blue] = channels
  // An opaque alpha is dropped entirely (`rgba(255,215,0,1)` -> `rgb(255, 215, 0)`).
  if (channels.length === 4 && Number(channels[3]) !== 1) return `rgba(${red}, ${green}, ${blue}, ${channels[3]})`
  return `rgb(${red}, ${green}, ${blue})`
}

/** Content of a CSS string literal, with the escaped quote unescaped, or null when unquoted. */
function unquoteCssString(text: string): string | null {
  const quote = text[0]
  if ((quote !== '"' && quote !== "'") || text.length < 2 || text[text.length - 1] !== quote) return null
  return text.slice(1, -1).split(`\\${quote}`).join(quote)
}

/** A family name the CSSOM leaves unquoted; anything else is serialized double-quoted. */
const FONT_FAMILY_IDENTIFIER = /^-?[A-Za-z_\u00A0-\uFFFF][A-Za-z0-9_\u00A0-\uFFFF-]*$/

/** Family list in CSSOM form: bare identifiers stay bare, everything else is quoted. */
function canonicalFontFamily(value: string): string {
  const families = splitTopLevel(value, ',')
  if (!families) return normalizeCssValue(value)
  const canonical = families.map(family => {
    const text = family.trim()
    if (!text) return ''
    // Unquoted families are an identifier sequence; quoted families keep their
    // exact contents, so `'A  B'` and `'A B'` stay distinct.
    const content = unquoteCssString(text) ?? text.replace(/\s+/g, ' ')
    return FONT_FAMILY_IDENTIFIER.test(content) ? content : `"${content}"`
  }).filter(family => family.length > 0)
  return canonical.length ? canonical.join(',') : normalizeCssValue(value)
}

/** Parse `name(args)` with balanced parentheses, or null when the part is not one function. */
function parseCssFunction(part: string): { name: string; args: string } | null {
  const open = part.indexOf('(')
  if (open <= 0 || !part.endsWith(')')) return null
  const args = part.slice(open + 1, -1)
  let depth = 0
  for (const character of args) {
    if (character === '(') depth++
    else if (character === ')') { if (depth === 0) return null; depth-- }
  }
  return depth === 0 ? { name: part.slice(0, open).toLowerCase(), args } : null
}

const FILTER_LENGTH = /^-?(?:\d+\.?\d*|\.\d+)(?:[a-z%]+)?$/i

/**
 * CSSOM form of the `drop-shadow()` filters the projection emits: the color is
 * serialized first and every length keeps its value, so argument order and color
 * spelling differences disappear. Returns null for anything not exactly that
 * shape so unmodeled filters fall back to exact comparison.
 */
function canonicalFilter(value: string): string | null {
  const parts = splitTopLevel(value, ' ')
  if (!parts || parts.length === 0) return null
  const canonical: string[] = []
  for (const part of parts) {
    const fn = parseCssFunction(part)
    if (!fn || fn.name !== 'drop-shadow') return null
    const args = splitTopLevel(fn.args, ' ')
    if (!args || args.length !== 4) return null
    let color: string | null = null
    const lengths: string[] = []
    for (const argument of args) {
      const candidate = canonicalColorToken(argument)
      if (candidate !== null && color === null) { color = candidate; continue }
      lengths.push(argument)
    }
    if (color === null || lengths.length !== 3 || !lengths.every(length => FILTER_LENGTH.test(length))) return null
    canonical.push(`drop-shadow(${color} ${lengths.map(length => serializeNumbers(length)).join(' ')})`)
  }
  return canonical.join(' ')
}

/** CSSOM form of one declaration value. */
function canonicalValue(property: string, value: string): string {
  if (/(?:^|-)color$/.test(property)) {
    const color = canonicalColorToken(value)
    if (color !== null) return color
  }
  if (property === 'font-family') return canonicalFontFamily(value)
  if (BREAK_PROPERTIES.has(property)) {
    const keyword = normalizeCssValue(value)
    return BREAK_VALUE_ALIASES[keyword] ?? keyword
  }
  if (property === 'filter' || property === '-webkit-filter') {
    const filter = canonicalFilter(value)
    if (filter !== null) return filter
  }
  const normalized = normalizeCssValue(value)
  return NUMERIC_PROPERTIES.has(property) ? serializeNumbers(normalized) : normalized
}

/** Positions of top/right/bottom/left for a shorthand's 1-4 values (CSS box rules). */
const BOX_VALUE_POSITIONS: number[][] = [[0, 0, 0, 0], [0, 1, 0, 1], [0, 1, 2, 1], [0, 1, 2, 3]]

/**
 * Re-order a complete box longhand set into the shorthand's longhand order at the
 * position of its first declaration, which is what the CSSOM emits when it
 * collapses `margin-top/right/bottom/left` into `margin`, and expand a shorthand
 * back into the same longhands. Incomplete sets, mixed shorthand/longhand blocks
 * and duplicate declarations are left untouched so they are compared exactly.
 */
function normalizeBoxShorthands(declarations: Declaration[]): Declaration[] {
  let result = declarations
  for (const { shorthand, longhands } of BOX_SHORTHANDS) {
    const members = result.map((declaration, index) => longhands.includes(declaration.property) || declaration.property === shorthand ? index : -1)
      .filter(index => index >= 0)
    if (members.length === 0) continue
    const group = members.map(index => result[index])
    let expanded: Declaration[] | null = null
    if (group.length === 1 && group[0].property === shorthand && group[0].value !== null) {
      const values = splitTopLevel(group[0].value, ' ')
      if (values && values.length >= 1 && values.length <= 4) {
        const positions = BOX_VALUE_POSITIONS[values.length - 1]
        expanded = longhands.map((property, position) => ({ property, value: values[positions[position]] }))
      }
    } else if (group.length === longhands.length && group.every(declaration => declaration.value !== null) &&
      longhands.every(property => group.filter(declaration => declaration.property === property).length === 1)) {
      expanded = longhands.map(property => ({ property, value: group.find(declaration => declaration.property === property)!.value }))
    }
    if (!expanded) continue
    const first = members[0]
    result = result.filter((_, index) => !members.includes(index))
    result.splice(first, 0, ...expanded)
  }
  return result
}

/**
 * Canonical form of one `style` attribute value: `prop:value` pairs joined by
 * `;`, with declaration order preserved, property names alias-normalized and
 * values in CSSOM serialization form. Both the authored projection and the
 * browser's CSSOM serialization normalize to the same text when they describe
 * the same declarations.
 */
export function canonicalizeStyleAttribute(value: string): string {
  return normalizeBoxShorthands(parseDeclarations(value))
    .map(declaration => declaration.value === null ? declaration.property : `${declaration.property}:${canonicalValue(declaration.property, declaration.value)}`)
    .join(';')
}

interface StyleSkeleton { skeleton: string; styles: string[] }

const OPENING_TAG = /<[a-zA-Z][\w:-]*(?:[^>"']|"[^"]*"|'[^']*')*>/g
const ATTRIBUTE = /(\s+)([^\s"'<>/=]+)(\s*=\s*)("[^"]*"|'[^']*'|[^\s"'=<>`]+)/g

/**
 * Replace every `style="..."` value with a positional placeholder and move those
 * placeholders to the end of their own tag. Attribute values never contain a raw
 * `"` in either serialization, a real attribute boundary always precedes the
 * name (so `data-word-style="x"` is not a style attribute), and a CSSOM-authored
 * style attribute is materialized last on its element — so only the position of
 * `style` inside its tag is ignored; every other attribute keeps its exact name,
 * value and order, and text outside tags stays byte-exact.
 */
function styleSkeleton(html: string): StyleSkeleton {
  const styles: string[] = []
  const skeleton = html.replace(OPENING_TAG, tag => {
    const placeholders: string[] = []
    const withoutStyles = tag.replace(ATTRIBUTE, (attribute, space: string, name: string, equal: string, value: string) => {
      if (name !== 'style' || value[0] !== '"') return attribute
      placeholders.push(`${space}style${equal}"\u0000${styles.length}\u0000"`)
      styles.push(value.slice(1, -1))
      return ''
    })
    if (placeholders.length === 0) return tag
    const close = withoutStyles.endsWith('/>') ? '/>' : '>'
    return `${withoutStyles.slice(0, withoutStyles.length - close.length)}${placeholders.join('')}${close}`
  })
  return { skeleton, styles }
}

/**
 * True when `content` is the canonical projection of `model` or a CSSOM-equivalent
 * serialization of it (style attribute placement and CSS declaration text only).
 *
 * Invalid models still fail closed: `canonicalModelHTML` throws its own
 * validation error, exactly as the raw comparison did before.
 */
export function isCanonicalHistoryContent(model: Record<string, unknown>, content: unknown): boolean {
  if (typeof content !== 'string') return false
  const projection = canonicalModelHTML(model)
  if (projection === content) return true
  const expected = styleSkeleton(projection), actual = styleSkeleton(content)
  if (expected.skeleton !== actual.skeleton || expected.styles.length !== actual.styles.length) return false
  return expected.styles.every((value, index) => canonicalizeStyleAttribute(value) === canonicalizeStyleAttribute(actual.styles[index]))
}

/** Throws when the supplied HTML is not an equivalent projection of the model. */
export function assertCanonicalHistoryContent(model: Record<string, unknown>, content: unknown,
  message = 'Canonical version snapshot does not match the editor content'): void {
  if (!isCanonicalHistoryContent(model, content)) throw new Error(message)
}
