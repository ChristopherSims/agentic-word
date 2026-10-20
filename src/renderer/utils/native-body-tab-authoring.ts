import type { Selection } from '@tiptap/pm/state'
import { isWordParagraphFormat, type WordParagraphFormat } from '../../shared/word-formatting'
import { effectiveWordBodyTabFormat, isWordBodyTabDefinition } from '../../shared/word-body-tab-context'
import {
  bindWordBodyTabContext, bindWordBodyTabDecimal, bindWordBodyTabDefaults, resolveWordBodyTabStopSequence,
  wordStylesChecksum, WORD_BODY_TAB_LIMITS
} from './word-body-tab-layout'

/**
 * Leader kinds the explicit body-tab control may author on a proven stop: no
 * leader at all (absent), an explicit `none`, `dot`, `hyphen`, `underscore` or
 * `middleDot`. `heavy` and any other (or unknown) kind stay refused. Admitting
 * `underscore` keeps parity with the shared WordParagraphFormat (which has
 * always parsed it) and with the measured geometry path's paintable leader set
 * (`.` / `-` / `_` / U+00B7), so an underscore stop stays eligible here.
 * Eligibility is never layout authority: the geometry pass can still refuse the
 * paragraph on its own terms (tail fit, wrapping, an unmeasurable glyph metric,
 * the leader glyph budget, or a first-forward stop that would overlap or
 * right/center overflow).
 */
const PROVABLE_LEADERS: ReadonlySet<string> = new Set(['none', 'dot', 'hyphen', 'underscore', 'middleDot'])

/**
 * Conservative UI scope for the explicit body-tab control. Every explicit stop
 * must be a kind the source compiler proved for the paragraph - LEFT, RIGHT or
 * CENTER - but those three may appear in any per-stop mixture, because each
 * stop is advanced to on its own terms: left advances to the next forward left
 * stop, right advances to the next forward right stop and center centers the
 * following segment on the next forward center stop. A set that also carries
 * decimal, bar or clear stops (or any unknown kind) stays refused, since no
 * advance rule is proven for those — EXCEPT that a `decimal` stop becomes
 * provable when the paragraph carries a BOUND decimal-alignment context (see
 * below). A stop may carry no leader, an explicit
 * `none`, or a `dot`, `hyphen`, `underscore` or `middleDot` leader in any
 * per-stop combination with the three provable kinds; other leaders (heavy or
 * anything unproven) stay refused. Each stop keeps its own leader; the leader
 * is never re-paired across stops. The leader is paragraph stop metadata
 * only: it is never copied into the `wordTab` atom or its text, so a literal
 * `-`, `_` or U+00B7 never appears as a structural tab or as canonical text
 * introduced by authoring, and the measured geometry path independently owns
 * the leader glyph run (font advance, repetition budget, tail fit and wrap may
 * still refuse). Paragraph text alignment is a separate axis: CENTER *tab
 * stops* are accepted, but a CENTER-aligned *paragraph* (`textAlign`) stays
 * refused below because the source compiler never proved that alignment for an
 * explicit tab advance. This is eligibility only, never layout authority: the
 * source compiler independently proves ownership, and the measured geometry
 * path may additionally refuse a paragraph (tail fit, wrapping, unmeasurable
 * fonts, an unmodeled leader kind, or a first-forward stop that would overlap
 * or right/center overflow) even when this returns true.
 *
 * Style-INHERITED explicit stops widen eligibility only through a context that
 * is BOTH structurally valid AND bound to this document (its `stylesChecksum`
 * equals the trustworthy root `wordStyles.checksum` and its `paragraphStyleId`
 * equals the paragraph's own direct style reference). A styled paragraph with a
 * bound context and no existing atom is eligible for the ordinary toolbar
 * insertion; a present-but-invalid, stale or unbound context refuses outright
 * and can NEVER use the legacy atom-bearing exception. The effective stop count
 * (direct stops merged with the inherited stops) drives the same bounded
 * insertion budget. UI eligibility is never source ownership: the native
 * compiler independently reproves the source.
 *
 * A derived DEFAULT-tab-interval context (`wordStyleDisplay.bodyTabDefaults`
 * bound to the root `wordBodyTabDefaults` summary) widens eligibility to a
 * paragraph with NO custom stops, because a tab may advance to Word's implicit
 * default grid after the last custom stop. The insertion budget then uses the
 * full bounded tab count (32 remaining tabs) rather than the custom stop count,
 * since the implicit grid is unbounded in custom stops. Every other context
 * guard still applies, and a present-but-invalid, stale or unbound default
 * context refuses before the legacy atom-bearing exception. Without a bound
 * default context the legacy direct/inherited budget is unchanged.
 *
 * A derived DECIMAL-alignment context (`wordStyleDisplay.bodyTabDecimal` bound
 * to the root `wordBodyTabDecimalProfile`, whose own `profileId` must match its
 * platform/separator, plus a bound styles-only `bodyTabs` context when a styles
 * part exists) widens the provable kinds to include `decimal`: the ACTUAL
 * separator glyph's left edge lands on the stop, so the geometry pass needs a
 * plain numeric field. A present-but-invalid, stale or unbound decimal context
 * refuses outright and can never use the legacy atom-bearing exception; without
 * a bound decimal context every `decimal` stop stays refused exactly like
 * `bar`. Decimal eligibility is never layout authority: the geometry pass may
 * still refuse (malformed field, unmeasurable head, wrapped segment, whole-line
 * overflow) and the source compiler independently reproves the captured source.
 */
export function canAuthorNativeBodyTab(selection: Selection): boolean {
  const { $from, $to } = selection
  if ($from.depth !== 1 || $to.depth !== 1 || !$from.sameParent($to) ||
    $from.parent.type.name !== 'paragraph') return false
  const attrs = $from.parent.attrs
  if (attrs.wordNumbering != null || attrs.wordNumberingLabel != null ||
    (attrs.textAlign != null && attrs.textAlign !== 'left')) return false
  const sections = $from.doc.attrs.wordSections?.sections
  if (Array.isArray(sections) && sections.some(section => section?.columns?.count > 1)) return false
  const directFormat = attrs.wordParagraphFormat
  if (directFormat != null && !isWordParagraphFormat(directFormat)) return false
  if (directFormat && (directFormat.bidi === true ||
    [directFormat.left, directFormat.right, directFormat.firstLine, directFormat.hanging]
      .some(value => value != null && value !== 0))) return false
  // Style-inherited explicit stops are honored ONLY through a bound context; a
  // present-but-invalid, stale or unbound context refuses before any exception.
  const rootStylesChecksum = wordStylesChecksum($from.doc.attrs.wordStyles)
  const styleId = typeof attrs.wordStyleId === 'string' ? attrs.wordStyleId : null
  const contextState = bindWordBodyTabContext(attrs.wordStyleDisplay, styleId, rootStylesChecksum)
  if (contextState.state === 'refused') return false
  // A derived default-tab context is honored ONLY when every pin matches the
  // trustworthy root `wordBodyTabDefaults` summary and (with a styles part) a
  // bound styles-only `bodyTabs` context. A present-but-invalid, stale or
  // unbound default context refuses BEFORE the legacy atom-bearing exception:
  // an existing atom can never rescue a stale interval proof.
  const defaultsState = bindWordBodyTabDefaults(attrs.wordStyleDisplay, styleId, rootStylesChecksum,
    $from.doc.attrs.wordBodyTabDefaults, contextState)
  if (defaultsState.state === 'refused') return false
  const defaultsBound = defaultsState.state === 'bound'
  // A derived DECIMAL-alignment context is honored ONLY when every pin matches
  // the trustworthy root `wordBodyTabDecimalProfile` (its own `profileId` must
  // match its platform/separator) and, with a styles part, a bound styles-only
  // `bodyTabs` context. A present-but-invalid, stale or unbound decimal context
  // refuses before the legacy atom-bearing exception, so a stale separator proof
  // can never be rescued by an existing atom. Without a bound decimal context
  // every `decimal` stop stays refused exactly like `bar`.
  const decimalState = bindWordBodyTabDecimal(attrs.wordStyleDisplay, styleId, rootStylesChecksum,
    $from.doc.attrs.wordBodyTabDecimalProfile, contextState)
  if (decimalState.state === 'refused') return false
  const decimalBound = decimalState.state === 'bound'
  // Direct unsupported kinds/leaders/duplicates refuse outright: they never
  // enter the merge silently (the effective merge would otherwise drop them).
  const directTabs = (directFormat as WordParagraphFormat | null | undefined)?.tabs
  if (Array.isArray(directTabs) && directTabs.length) {
    if (directTabs.length > 64 || directTabs.some(stop => !isWordBodyTabDefinition(stop)) ||
      new Set(directTabs.map(stop => stop.position)).size !== directTabs.length) return false
    const targets = directTabs.filter(stop => stop.alignment !== 'clear')
    if (targets.length && !resolveWordBodyTabStopSequence({ ...directFormat, tabs: targets } as WordParagraphFormat,
      { decimal: decimalBound, bars: defaultsBound }).ok) return false
  }
  // Effective stops = direct stops merged with the bound context's inherited
  // stops (direct wins a position collision). The merge is computed locally
  // for eligibility only and is never flattened into `wordParagraphFormat`.
  const effective = effectiveWordBodyTabFormat(
    (directFormat ?? null) as WordParagraphFormat | null,
    contextState.state === 'bound' ? contextState.context : null)
  const stops = effective?.tabs
  // A bound default context makes an empty custom stop set eligible: the tab
  // may advance to the implicit default grid. Without it the legacy rule holds.
  if (!stops?.length && !defaultsBound) return false
  // Each stop is advanced to individually, so each one must itself be a proven
  // LEFT/RIGHT/CENTER kind (plus DECIMAL when a bound decimal context proves the
  // host separator); a per-stop mixture is fine, while a set containing
  // bars require bound defaults and never consume a target; unresolved clears
  // or unknown kinds stay refused. A
  // proven stop may carry no leader, an explicit `none`, or a `dot`, `hyphen`,
  // `underscore` or `middleDot` leader, in any per-stop combination (leaderless
  // stops may be mixed with any of them). Every other leader stays refused. Each
  // stop keeps its own leader; it is never re-paired across stops. The remaining
  // invariants are unchanged: strictly positive and strictly ordered positions.
  const provableKind = (alignment: string) =>
    alignment === 'left' || alignment === 'right' || alignment === 'center' ||
    (decimalBound && alignment === 'decimal') || (defaultsBound && alignment === 'bar')
  const provableLeader = (leader: string | undefined) =>
    leader == null || PROVABLE_LEADERS.has(leader)
  if (stops?.length && stops.some((stop, index) => !provableKind(stop.alignment) ||
    !provableLeader(stop.leader) || stop.position <= 0 ||
    (index > 0 && stop.position <= stops[index - 1].position))) return false
  let existing = 0
  let remaining = 0
  let offset = 0
  for (let index = 0; index < $from.parent.childCount; index++) {
    const child = $from.parent.child(index)
    if (child.type.name !== 'text' && child.type.name !== 'wordTab') return false
    const end = offset + child.nodeSize
    if (child.type.name === 'wordTab') {
      existing++
      if (end <= $from.parentOffset || offset >= $to.parentOffset) remaining++
    }
    offset = end
  }
  // A bound default context budgets the full insertion bound (32 remaining
  // tabs) because the implicit grid is unbounded in the custom stop count; the
  // legacy path budgets by the proven effective stop count.
  const budget = defaultsBound ? WORD_BODY_TAB_LIMITS.tabs : Math.min(32, stops?.length ?? 0)
  if (remaining + 1 > budget) return false
  // An imported atom comes from the source adapter's effective-stop proof, and
  // a BOUND inherited context (or a bound default-tab context) is that same
  // proof for a styled paragraph; both relax the style guards. Without either,
  // do not infer inheritance from a style catalog in the UI.
  return existing > 0 || contextState.state === 'bound' || defaultsBound ||
    (attrs.wordStyleId == null && attrs.styleId == null &&
      $from.doc.attrs.wordStyles == null && $from.doc.attrs.wordStyleAssets == null)
}

/**
 * Whether the selection's paragraph carries a BOUND default-tab context (every
 * `wordBodyTabDefaults` pin exact, plus a bound styles-only `bodyTabs` context
 * when a styles part exists). This is BINDING only, never insertion
 * eligibility: the toolbar uses it to label the control "Insert tab at next
 * Word stop" even when insertion is currently disabled (no remaining budget,
 * a normal selection, etc.). A present-but-invalid, stale or unbound context is
 * NOT bound, so the legacy label stays.
 */
export function hasBoundNativeBodyTabDefaults(selection: Selection): boolean {
  const { $from, $to } = selection
  if ($from.depth !== 1 || $to.depth !== 1 || !$from.sameParent($to) ||
    $from.parent.type.name !== 'paragraph') return false
  const attrs = $from.parent.attrs as Record<string, unknown>
  const rootStylesChecksum = wordStylesChecksum($from.doc.attrs.wordStyles)
  const styleId = typeof attrs.wordStyleId === 'string' ? attrs.wordStyleId : null
  const contextState = bindWordBodyTabContext(attrs.wordStyleDisplay, styleId, rootStylesChecksum)
  return bindWordBodyTabDefaults(attrs.wordStyleDisplay, styleId, rootStylesChecksum,
    $from.doc.attrs.wordBodyTabDefaults, contextState).state === 'bound'
}

/**
 * Whether the selection's paragraph carries a BOUND decimal-alignment context
 * (every `wordBodyTabDecimal` pin exact, the root profile's own `profileId`
 * matching its platform/separator, and a bound styles-only `bodyTabs` context
 * when a styles part exists). This is BINDING only, never insertion
 * eligibility: the toolbar uses it to label the control "Insert tab at next
 * Word decimal stop" even when insertion is currently disabled. A
 * present-but-invalid, stale or unbound context is NOT bound, so the legacy
 * label stays.
 */
export function hasBoundNativeBodyTabDecimal(selection: Selection): boolean {
  const { $from, $to } = selection
  if ($from.depth !== 1 || $to.depth !== 1 || !$from.sameParent($to) ||
    $from.parent.type.name !== 'paragraph') return false
  const attrs = $from.parent.attrs as Record<string, unknown>
  const rootStylesChecksum = wordStylesChecksum($from.doc.attrs.wordStyles)
  const styleId = typeof attrs.wordStyleId === 'string' ? attrs.wordStyleId : null
  const contextState = bindWordBodyTabContext(attrs.wordStyleDisplay, styleId, rootStylesChecksum)
  return bindWordBodyTabDecimal(attrs.wordStyleDisplay, styleId, rootStylesChecksum,
    $from.doc.attrs.wordBodyTabDecimalProfile, contextState).state === 'bound'
}
