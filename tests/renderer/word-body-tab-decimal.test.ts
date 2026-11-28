// @vitest-environment jsdom
/**
 * Decimal body-tab stops (`w:tab w:val="decimal"`).
 *
 * A decimal stop is honored ONLY through a paragraph context that binds to a
 * verified root `wordBodyTabDecimalProfile` (a host system-regional separator,
 * `system-regional:v1:win32:dot|comma`). The ACTUAL separator glyph's LEFT edge
 * must land on the stop, so the gap is `stop - advance - headWidth`, where the
 * head is the plain numeric field's text before the separator. The following
 * segment must be a plain signed numeric field with EXACTLY ONE verified
 * separator and digits on both sides; grouping, currency, integers, the wrong
 * separator, both separators, a missing separator, a wrapped segment or an
 * unmodeled inline object refuse (`decimal-field-unsupported` /
 * `measurement-unavailable`) instead of guessing the decimal point. A decimal
 * stop that cannot fit refuses rather than skipping to a later custom or
 * default target, and a consumed decimal stop is followed by a LEADERLESS LEFT
 * default-grid target. Without a bound profile every `decimal` stop refuses
 * exactly like `bar`; the legacy explicit-only behavior is unchanged.
 */
import { afterEach, describe, expect, it, vi } from 'vitest'
import { Editor, Node as TiptapNode } from '@tiptap/core'
import StarterKit from '../../src/shared/editor-starter-kit'
import { DEFAULT_WORD_PAGE_LAYOUT } from '../../src/shared/word-formatting'
import { WordSourceReferences } from '../../src/shared/word-fidelity'
import type { WordBodyTabContext } from '../../src/shared/word-body-tab-context'
import type { WordBodyTabDefaults } from '../../src/shared/word-body-tab-defaults'
import {
  isWordBodyTabDecimalProfile, wordBodyTabDecimalProfileId,
  type WordBodyTabDecimalContext, type WordBodyTabDecimalProfile
} from '../../src/shared/word-body-tab-decimal'
import {
  applyWordBodyTabsInHtml, bindWordBodyTabDecimal, effectiveWordBodyTabParagraphFormat, gateWordBodyTabParagraph,
  measureWordBodyTabParagraph, parseWordBodyTabDecimalField, planWordBodyDecimalTab, planWordBodyMixedTab,
  planWordBodyTabWithDefaults, resolveWordBodyTabDecimal, resolveWordBodyTabStopSequence, wordBodyTabWarningCode,
  WORD_BODY_TAB_LEADER_ATTR, WORD_BODY_TAB_REFUSED_ATTR,
  type WordBodyTabParagraphFormat, type WordBodyTabLeader, type WordBodyTabStop
} from '../../src/renderer/utils/word-body-tab-layout'
import { measureWordBodyTabDecorations } from '../../src/renderer/extensions/word-body-tab'
import { canonicalLayoutSections } from '../../src/renderer/utils/ooxml-layout-canonical'
import { EditorPagination } from '../../src/renderer/extensions/editor-pagination'
import { resolveEditorPageSections } from '../../src/renderer/utils/editor-pagination-sections'

if (!('ResizeObserver' in globalThis)) {
  (globalThis as unknown as { ResizeObserver: unknown }).ResizeObserver = class {
    observe() {}
    unobserve() {}
    disconnect() {}
  }
}

const CHECKSUM = 'sha256:' + 'a'.repeat(64)
const STALE_CHECKSUM = 'sha256:' + 'b'.repeat(64)
const SETTINGS_CHECKSUM = 'sha256:' + 'c'.repeat(64)
const STYLES = { version: 1, checksum: CHECKSUM, defaultParagraphStyleId: null, defaultCharacterStyleId: null, styles: [] }

const profile = (separator: '.' | ',' = '.'): WordBodyTabDecimalProfile => ({
  version: 1, authority: 'system-regional', platform: 'win32', separator,
  profileId: wordBodyTabDecimalProfileId('win32', separator)
})
const rootDefaults = (overrides: Partial<WordBodyTabDefaults> = {}): WordBodyTabDefaults => ({
  version: 1, intervalTwips: 720, settingsChecksum: SETTINGS_CHECKSUM, stylesChecksum: CHECKSUM, ...overrides
})
const defaultContext = (overrides: Partial<WordBodyTabDefaults> = {}) => ({
  ...rootDefaults(), paragraphStyleId: 'Normal', ...overrides
})
const bodyTabs = (overrides: Partial<WordBodyTabContext> = {}): WordBodyTabContext => ({
  version: 1, stylesChecksum: CHECKSUM, paragraphStyleId: 'Normal', inheritedStops: [], ...overrides
})
const decimalContext = (overrides: Partial<WordBodyTabDecimalContext> = {}): WordBodyTabDecimalContext => ({
  version: 1, profileId: profile().profileId, stylesChecksum: CHECKSUM, paragraphStyleId: 'Normal', ...overrides
})
const display = (value: Record<string, unknown>) => JSON.stringify({ version: 1, ...value })

const doc = (html: string) => new DOMParser().parseFromString(`<body>${html}</body>`, 'text/html')

/** A paragraph carrying a bound styles context plus a bound decimal context. */
const DECIMAL_STOP = { position: 1440, alignment: 'decimal' as const }
const boundDisplay = (separator: '.' | ',' = '.', overrides: Record<string, unknown> = {}) =>
  display({
    bodyTabs: bodyTabs(),
    bodyTabDecimal: decimalContext({ profileId: profile(separator).profileId }),
    ...overrides
  })
const P = (attrs: string, before: string, after = 'tail') =>
  `<p${attrs}>${before}<span data-word-tab="true">\t</span>${after}</p>`

describe('isWordBodyTabDecimalProfile (shared, strict)', () => {
  it('accepts exactly the verified win32 dot/comma profiles', () => {
    expect(isWordBodyTabDecimalProfile(profile('.'))).toBe(true)
    expect(isWordBodyTabDecimalProfile(profile(','))).toBe(true)
  })
  it('refuses a forged id, a foreign authority/platform/separator and unknown keys', () => {
    expect(isWordBodyTabDecimalProfile({ ...profile('.'), profileId: 'system-regional:v1:win32:comma' })).toBe(false)
    expect(isWordBodyTabDecimalProfile({ ...profile('.'), authority: 'intl' })).toBe(false)
    expect(isWordBodyTabDecimalProfile({ ...profile('.'), platform: 'darwin' })).toBe(false)
    expect(isWordBodyTabDecimalProfile({ ...profile('.'), separator: ' ' })).toBe(false)
    expect(isWordBodyTabDecimalProfile({ ...profile('.'), extra: 1 })).toBe(false)
    expect(isWordBodyTabDecimalProfile(null)).toBe(false)
  })
})

describe('parseWordBodyTabDecimalField (exactly one verified separator, digits both sides)', () => {
  it('accepts a signed plain numeric field for the verified separator', () => {
    expect(parseWordBodyTabDecimalField('1.25', '.')).toEqual({ ok: true, head: '1', tail: '25', separatorIndex: 1 })
    expect(parseWordBodyTabDecimalField('-1,5', ',')).toEqual({ ok: true, head: '-1', tail: '5', separatorIndex: 2 })
    expect(parseWordBodyTabDecimalField('+12,345', ',')).toEqual({ ok: true, head: '+12', tail: '345', separatorIndex: 3 })
    expect(parseWordBodyTabDecimalField('0.5', '.')).toEqual({ ok: true, head: '0', tail: '5', separatorIndex: 1 })
  })
  it('refuses grouping, currency, integers, the wrong separator, both separators and digitless fields', () => {
    expect(parseWordBodyTabDecimalField('1,234.56', '.')).toEqual({ ok: false })
    expect(parseWordBodyTabDecimalField('$1.25', '.')).toEqual({ ok: false })
    expect(parseWordBodyTabDecimalField('125', '.')).toEqual({ ok: false })
    expect(parseWordBodyTabDecimalField('1,25', '.')).toEqual({ ok: false })
    expect(parseWordBodyTabDecimalField('1,2.5', '.')).toEqual({ ok: false })
    expect(parseWordBodyTabDecimalField('.25', '.')).toEqual({ ok: false })
    expect(parseWordBodyTabDecimalField('1.', '.')).toEqual({ ok: false })
    expect(parseWordBodyTabDecimalField('abc', '.')).toEqual({ ok: false })
    expect(parseWordBodyTabDecimalField('', '.')).toEqual({ ok: false })
    expect(parseWordBodyTabDecimalField('1.25', ' ' as unknown as '.')).toEqual({ ok: false })
    expect(parseWordBodyTabDecimalField(1 as unknown as string, '.')).toEqual({ ok: false })
  })
})

describe('resolveWordBodyTabStopSequence admits decimal only behind a bound profile', () => {
  const format: WordBodyTabParagraphFormat = { version: 1, tabs: [DECIMAL_STOP] }
  it('refuses a decimal stop exactly like bar without the option', () => {
    expect(resolveWordBodyTabStopSequence(format)).toEqual({ ok: false, reason: 'unsupported-stop' })
    expect(resolveWordBodyTabStopSequence(format, { decimal: false })).toEqual({ ok: false, reason: 'unsupported-stop' })
    expect(resolveWordBodyTabStopSequence({ version: 1, tabs: [{ position: 1440, alignment: 'bar' }] } as unknown as WordBodyTabParagraphFormat))
      .toEqual({ ok: false, reason: 'unsupported-stop' })
  })
  it('admits a decimal stop when the profile is bound', () => {
    expect(resolveWordBodyTabStopSequence(format, { decimal: true })).toEqual({
      ok: true, stops: [{ stopPx: 96, alignment: 'decimal' }], stopsPx: [96], alignment: 'decimal'
    })
  })
  it('keeps a per-stop decimal/left/right mixture with each kind attached', () => {
    const mixed: WordBodyTabParagraphFormat = { version: 1, tabs: [
      { position: 1440, alignment: 'left' }, { position: 4320, alignment: 'decimal' }, { position: 7200, alignment: 'right' }] }
    const resolved = resolveWordBodyTabStopSequence(mixed, { decimal: true })
    expect(resolved.ok && resolved.alignment).toBe(null)
    expect(resolved.ok && resolved.stops.map(stop => stop.alignment)).toEqual(['left', 'decimal', 'right'])
  })
})

describe('planWordBodyDecimalTab / planWordBodyMixedTab decimal gaps', () => {
  it('places the ACTUAL separator left edge on the stop via the measured head width', () => {
    // advance 20, head "1" = 10px, stop 96 -> gap 66.
    expect(planWordBodyMixedTab([{ stopPx: 96, alignment: 'decimal' }], 20, 40, 624, 10))
      .toEqual({ stopPx: 96, widthPx: 66, alignment: 'decimal' })
    expect(planWordBodyDecimalTab([96], 20, 10, 40, 624)).toEqual({ stopPx: 96, widthPx: 66 })
  })
  it('refuses a decimal stop with no proven head width (never a right-tab fallback)', () => {
    expect(planWordBodyMixedTab([{ stopPx: 96, alignment: 'decimal' }], 20, 40, 624)).toBeNull()
    expect(planWordBodyMixedTab([{ stopPx: 96, alignment: 'decimal' }], 20, 40, 624, Number.NaN)).toBeNull()
    expect(planWordBodyDecimalTab([96], 20, undefined, 40, 624)).toBeNull()
  })
  it('refuses when the whole following segment would overrun the content box', () => {
    // 20 + 66 + 40 = 126 > 100.
    expect(planWordBodyMixedTab([{ stopPx: 96, alignment: 'decimal' }], 20, 40, 100, 10)).toBeNull()
    expect(planWordBodyDecimalTab([96], 20, 10, 40, 100)).toBeNull()
  })
  it('refuses a negative gap and a stop outside the content box instead of skipping forward', () => {
    expect(planWordBodyMixedTab([{ stopPx: 96, alignment: 'decimal' }], 90, 40, 624, 40)).toBeNull()
    expect(planWordBodyMixedTab([{ stopPx: 700, alignment: 'decimal' }], 20, 40, 624, 10)).toBeNull()
    // A forward decimal stop that cannot fit never falls through to a later one.
    expect(planWordBodyMixedTab([
      { stopPx: 96, alignment: 'decimal' }, { stopPx: 480, alignment: 'left' }], 20, 600, 624, 10)).toBeNull()
  })
  it('keeps the first forward decimal stop and its leader', () => {
    expect(planWordBodyMixedTab([{ stopPx: 96, alignment: 'decimal', leader: 'dot' }], 20, 40, 624, 10))
      .toEqual({ stopPx: 96, widthPx: 66, alignment: 'decimal', leader: 'dot' })
  })
  it('forwards the head width through planWordBodyTabWithDefaults and keeps default targets leaderless left', () => {
    expect(planWordBodyTabWithDefaults([{ stopPx: 96, alignment: 'decimal' }], 20, 40, 624, 48, 10))
      .toEqual({ stopPx: 96, widthPx: 66, alignment: 'decimal' })
    // Past the decimal stop the implicit grid takes over, LEFT and leaderless.
    const afterDecimal = planWordBodyTabWithDefaults(
      [{ stopPx: 96, alignment: 'decimal', leader: 'dot' }], 200, 40, 624, 48, 10)
    expect(afterDecimal).toEqual({ stopPx: 240, widthPx: 40, alignment: 'left', implicit: true })
    expect(afterDecimal?.leader).toBeUndefined()
  })
})

describe('bindWordBodyTabDecimal / resolveWordBodyTabDecimal', () => {
  const styles = { version: 1, bodyTabs: bodyTabs(), bodyTabDecimal: decimalContext() }
  it('is none without a bodyTabDecimal field (decimal stops stay refused)', () => {
    expect(bindWordBodyTabDecimal({ version: 1 }, 'Normal', CHECKSUM, profile())).toEqual({ state: 'none' })
    expect(bindWordBodyTabDecimal(null, 'Normal', CHECKSUM, profile())).toEqual({ state: 'none' })
  })
  it('binds when every pin matches the verified root profile', () => {
    const state = bindWordBodyTabDecimal(styles, 'Normal', CHECKSUM, profile())
    expect(state.state).toBe('bound')
    if (state.state === 'bound') expect(state.profile).toEqual(profile())
  })
  it('binds a no-styles document when the styles checksum is null on both sides', () => {
    const noStyles = { version: 1, bodyTabDecimal: decimalContext({ stylesChecksum: null, paragraphStyleId: null }) }
    expect(bindWordBodyTabDecimal(noStyles, null, null, profile()).state).toBe('bound')
  })
  it('refuses a named style without a captured styles part', () => {
    const noStyles = { version: 1, bodyTabDecimal: decimalContext({ stylesChecksum: null }) }
    expect(bindWordBodyTabDecimal(noStyles, 'Normal', null, profile())).toEqual({ state: 'refused' })
  })
  it('refuses a missing, foreign or self-inconsistent root profile', () => {
    expect(bindWordBodyTabDecimal(styles, 'Normal', CHECKSUM, null)).toEqual({ state: 'refused' })
    expect(bindWordBodyTabDecimal(styles, 'Normal', CHECKSUM, { version: 1 })).toEqual({ state: 'refused' })
    // A profile whose own id does not describe its platform/separator.
    expect(bindWordBodyTabDecimal(styles, 'Normal', CHECKSUM,
      { ...profile('.'), profileId: 'system-regional:v1:win32:comma' })).toEqual({ state: 'refused' })
  })
  it('refuses a drifted profile id, styles pin or style reference', () => {
    expect(bindWordBodyTabDecimal(styles, 'Normal', CHECKSUM, profile(','))).toEqual({ state: 'refused' })
    expect(bindWordBodyTabDecimal(
      { version: 1, bodyTabs: bodyTabs(), bodyTabDecimal: decimalContext({ stylesChecksum: STALE_CHECKSUM }) },
      'Normal', CHECKSUM, profile())).toEqual({ state: 'refused' })
    expect(bindWordBodyTabDecimal(styles, 'Other', CHECKSUM, profile())).toEqual({ state: 'refused' })
    expect(bindWordBodyTabDecimal(styles, 'Normal', STALE_CHECKSUM, profile())).toEqual({ state: 'refused' })
  })
  it('requires a bound styles-only bodyTabs context when a styles part exists', () => {
    expect(bindWordBodyTabDecimal({ version: 1, bodyTabDecimal: decimalContext() }, 'Normal', CHECKSUM, profile()))
      .toEqual({ state: 'refused' })
    expect(bindWordBodyTabDecimal(
      { version: 1, bodyTabs: bodyTabs({ stylesChecksum: STALE_CHECKSUM }), bodyTabDecimal: decimalContext() },
      'Normal', CHECKSUM, profile())).toEqual({ state: 'refused' })
  })
  it('resolves from a rendered element', () => {
    const paragraph = doc(P(` data-word-style="Normal" data-word-style-display='${display(styles)}'`, 'ab')).querySelector('p')!
    expect(resolveWordBodyTabDecimal(paragraph, CHECKSUM, profile()).state).toBe('bound')
    expect(resolveWordBodyTabDecimal(paragraph, CHECKSUM, profile(','))).toEqual({ state: 'refused' })
    expect(resolveWordBodyTabDecimal(paragraph, CHECKSUM, null)).toEqual({ state: 'refused' })
  })
})

describe('effectiveWordBodyTabParagraphFormat / gateWordBodyTabParagraph with a bound decimal profile', () => {
  const attrs = ` data-word-style="Normal" data-word-style-display='${boundDisplay()}' data-word-format='${JSON.stringify({ version: 1, tabs: [DECIMAL_STOP] })}'`
  it('exposes the bound decimal profile for a decimal stop', () => {
    const resolved = effectiveWordBodyTabParagraphFormat(doc(P(attrs, 'ab')).querySelector('p')!, CHECKSUM, undefined, profile())
    expect(resolved.ok).toBe(true)
    if (resolved.ok) expect(resolved.decimalProfile).toEqual(profile())
  })
  it('omits the decimal profile for a legacy paragraph without the root profile', () => {
    const resolved = effectiveWordBodyTabParagraphFormat(
      doc(P(` data-word-format='${JSON.stringify({ version: 1, tabs: [{ position: 1440, alignment: 'left' }] })}'`, 'ab')).querySelector('p')!, null)
    expect(resolved).toEqual({ ok: true, format: { version: 1, tabs: [{ position: 1440, alignment: 'left' }] } })
  })
  it('refuses a decimal stop without a bound profile (never a bar fallback)', () => {
    // A direct decimal stop with NO decimal context at all: the kind itself is
    // unproven, so it refuses as unsupported-stop (not a bar/right fallback).
    const plain = doc(P(
      ` data-word-style="Normal" data-word-style-display='${display({ bodyTabs: bodyTabs() })}'` +
      ` data-word-format='${JSON.stringify({ version: 1, tabs: [DECIMAL_STOP] })}'`, 'ab')).querySelector('p')!
    expect(effectiveWordBodyTabParagraphFormat(plain, CHECKSUM, undefined, profile()))
      .toEqual({ ok: false, reason: 'unsupported-stop' })
    // A present-but-unbound decimal context refuses before any stop-kind check.
    const bound = doc(P(attrs, 'ab')).querySelector('p')!
    expect(effectiveWordBodyTabParagraphFormat(bound, CHECKSUM, undefined, null))
      .toEqual({ ok: false, reason: 'unbound-context' })
  })
  it('refuses a stale, foreign or unbound decimal context before any fallback', () => {
    const stale = doc(P(
      ` data-word-style="Normal" data-word-style-display='${boundDisplay('.', { bodyTabDecimal: decimalContext({ stylesChecksum: STALE_CHECKSUM }) })}'` +
      ` data-word-format='${JSON.stringify({ version: 1, tabs: [DECIMAL_STOP] })}'`, 'ab')).querySelector('p')!
    expect(effectiveWordBodyTabParagraphFormat(stale, CHECKSUM, undefined, profile()))
      .toEqual({ ok: false, reason: 'unbound-context' })
    expect(gateWordBodyTabParagraph(stale, { rootStylesChecksum: CHECKSUM, rootDecimalProfile: profile() }))
      .toBe('unbound-context')
  })
  it('gates a bound decimal context and refuses an unbound one', () => {
    const paragraph = doc(P(attrs, 'ab')).querySelector('p')!
    expect(gateWordBodyTabParagraph(paragraph, { rootStylesChecksum: CHECKSUM, rootDecimalProfile: profile() })).toBeNull()
    expect(gateWordBodyTabParagraph(paragraph, { rootStylesChecksum: CHECKSUM })).toBe('unbound-context')
    expect(gateWordBodyTabParagraph(paragraph, { rootStylesChecksum: CHECKSUM, rootDecimalProfile: profile(',') }))
      .toBe('unbound-context')
  })
})

// --- Print/derived-HTML path (injected deterministic measure) ---------------

/** 10px per character; a decimal tab lands its separator on the stop. */
const fakeDecimalMeasure: typeof measureWordBodyTabParagraph = (paragraph, stopsPx, options) => {
  const contentWidth = options?.contentWidthPx ?? 624
  const interval = options?.defaultIntervalPx
  const separator = options?.decimalSeparator
  const sequence: WordBodyTabStop[] = options?.stops && options.stops.length
    ? [...options.stops]
    : stopsPx.map(stopPx => ({ stopPx, alignment: options?.alignment ?? 'left' }))
  const children = Array.from(paragraph.childNodes)
  const isTab = (node: Node) => node.nodeType === 1 && (node as HTMLElement).matches('span[data-word-tab="true"]')
  const segmentText = (from: number): string => {
    let text = ''
    for (let index = from; index < children.length; index++) {
      if (isTab(children[index])) break
      text += children[index].textContent ?? ''
    }
    return text
  }
  const widthsPx: number[] = []
  const stopsUsed: number[] = []
  const leaders: Array<{ kind: WordBodyTabLeader; glyphs: number; baselineOffsetPx: number; inkDescentPx: number } | null> = []
  let advance = 0
  for (let index = 0; index < children.length; index++) {
    const child = children[index]
    if (isTab(child)) {
      const text = segmentText(index + 1)
      const forward = sequence.find(stop => stop.stopPx > advance + 0.5)
      let headWidth: number | undefined
      if (separator && forward?.alignment === 'decimal') {
        const field = parseWordBodyTabDecimalField(text, separator)
        if (!field.ok) return { ok: false, reason: 'decimal-field-unsupported' }
        headWidth = field.head.length * 10
      }
      const plan = planWordBodyTabWithDefaults(sequence, advance, text.length * 10, contentWidth, interval, headWidth)
      if (!plan) return { ok: false, reason: 'out-of-stops' }
      widthsPx.push(plan.widthPx)
      stopsUsed.push(plan.stopPx)
      leaders.push(plan.leader ? { kind: plan.leader, glyphs: 1, baselineOffsetPx: 0, inkDescentPx: 0 } : null)
      advance = plan.stopPx
    } else {
      advance += (child.textContent ?? '').length * 10
    }
  }
  return leaders.some(entry => entry !== null)
    ? { ok: true, widthsPx, stopsPx: stopsUsed, leaders }
    : { ok: true, widthsPx, stopsPx: stopsUsed }
}

describe('applyWordBodyTabsInHtml with a bound decimal profile', () => {
  const attrs = ` data-word-style="Normal" data-word-style-display='${boundDisplay()}' data-word-format='${JSON.stringify({ version: 1, tabs: [DECIMAL_STOP] })}'`
  const options = {
    contentWidthPx: 624, measure: fakeDecimalMeasure, rootStylesChecksum: CHECKSUM, rootDecimalProfile: profile()
  }
  it('measures unstyled fields under print typography, not inherited app typography', () => {
    const previous = document.body.style.cssText
    document.body.style.cssText = 'font-family:Arial;font-size:28px;letter-spacing:3px;word-spacing:4px'
    let measured = false
    try {
      const result = applyWordBodyTabsInHtml(P(attrs, 'ab', '1.25'), {
        ...options,
        measure: (paragraph, stops, settings) => {
          const style = paragraph.parentElement!.style
          expect(style.fontFamily).toContain('Georgia')
          expect(style.fontSize).toBe('12pt')
          expect(style.lineHeight).toBe('1.5')
          expect(style.letterSpacing).toBe('normal')
          expect(style.wordSpacing).toBe('normal')
          measured = true
          return fakeDecimalMeasure(paragraph, stops, settings)
        }
      })
      expect(result.applied).toBe(1)
      expect(measured).toBe(true)
    } finally { document.body.style.cssText = previous }
  })
  it('stamps the separator-on-stop gap and threads the verified separator', () => {
    const result = applyWordBodyTabsInHtml(P(attrs, 'ab', '1.25'), options)
    expect(result.applied).toBe(1)
    expect(result.refused).toEqual([])
    // advance 20, head "1" = 10px, stop 96 -> gap 66.
    expect(result.html).toContain('data-word-body-tab-width="66"')
    expect(result.html).toContain('data-word-body-tab-stop="96"')
    expect(result.html).not.toContain(WORD_BODY_TAB_REFUSED_ATTR)
    // Display-only: the canonical metadata and atom are untouched.
    expect(result.html).toContain('data-word-tab="true"')
    expect(result.html).toContain('data-word-style-display')
  })
  it('refuses every non-plain numeric field with decimal-field-unsupported', () => {
    for (const field of ['1,25', '1.2.5', '1,2.5', '1,234.56', '$1.25', '125', 'abc', '', '1.', '.5']) {
      const result = applyWordBodyTabsInHtml(P(attrs, 'ab', field), options)
      expect(result.applied, field).toBe(0)
      expect(result.refused, field).toEqual(['decimal-field-unsupported'])
      expect(result.html, field).toContain(`${WORD_BODY_TAB_REFUSED_ATTR}="decimal-field-unsupported"`)
    }
  })
  it('accepts the verified separator only (a comma profile refuses a dot field)', () => {
    const commaAttrs = ` data-word-style="Normal" data-word-style-display='${boundDisplay(',')}'` +
      ` data-word-format='${JSON.stringify({ version: 1, tabs: [DECIMAL_STOP] })}'`
    const ok = applyWordBodyTabsInHtml(P(commaAttrs, 'ab', '1,25'),
      { ...options, rootDecimalProfile: profile(',') })
    expect(ok.applied).toBe(1)
    const drift = applyWordBodyTabsInHtml(P(commaAttrs, 'ab', '1.25'),
      { ...options, rootDecimalProfile: profile(',') })
    expect(drift.refused).toEqual(['decimal-field-unsupported'])
  })
  it('refuses without a bound root profile or with a stale context', () => {
    const missing = applyWordBodyTabsInHtml(P(attrs, 'ab', '1.25'), { ...options, rootDecimalProfile: null })
    expect(missing.applied).toBe(0)
    expect(missing.refused).toEqual(['unbound-context'])
    const foreign = applyWordBodyTabsInHtml(P(attrs, 'ab', '1.25'), { ...options, rootDecimalProfile: profile(',') })
    expect(foreign.refused).toEqual(['unbound-context'])
  })
  it('refuses a non-fitting first decimal stop instead of skipping to a later custom or default target', () => {
    const wide = ` data-word-style="Normal" data-word-style-display='${boundDisplay()}'` +
      ` data-word-format='${JSON.stringify({ version: 1, tabs: [DECIMAL_STOP, { position: 7200, alignment: 'left' }] })}'`
    const result = applyWordBodyTabsInHtml(P(wide, 'ab', '1.25'), { ...options, contentWidthPx: 100 })
    expect(result.applied).toBe(0)
    expect(result.refused).toEqual(['out-of-stops'])
  })
  it('falls back to a LEADERLESS LEFT default target after the decimal stop', () => {
    const withDefaults = display({
      bodyTabs: bodyTabs(),
      bodyTabDecimal: decimalContext(),
      bodyTabDefaults: defaultContext()
    })
    const attrs2 = ` data-word-style="Normal" data-word-style-display='${withDefaults}'` +
      ` data-word-format='${JSON.stringify({ version: 1, tabs: [{ position: 1440, alignment: 'decimal', leader: 'dot' }] })}'`
    // advance 20 -> decimal stop 96 (gap 66) -> next tab at advance 96 -> grid 144 (gap 48).
    const result = applyWordBodyTabsInHtml(`<p${attrs2}>ab<span data-word-tab="true">\t</span>1.25<span data-word-tab="true">\t</span>tail</p>`,
      { ...options, rootTabDefaults: rootDefaults() })
    expect(result.applied).toBe(1)
    expect(result.refused).toEqual([])
    expect(result.html).toContain('data-word-body-tab-stop="96"')
    expect(result.html).toContain('data-word-body-tab-stop="144"')
    // The decimal stop's dot leader paints; the implicit grid target never does.
    expect(result.html).toContain(`${WORD_BODY_TAB_LEADER_ATTR}="dot"`)
    expect((result.html.match(new RegExp(`${WORD_BODY_TAB_LEADER_ATTR}="`, 'g')) ?? []).length).toBe(1)
  })
  it('keeps the legacy no-explicit-stops refusal without any bound profile', () => {
    const result = applyWordBodyTabsInHtml(P(' data-word-style="Normal"', 'ab'), { contentWidthPx: 624, measure: fakeDecimalMeasure })
    expect(result.refused).toEqual(['no-explicit-stops'])
  })
})

describe('canonicalLayoutSections decimal plumbing', () => {
  const geometry = DEFAULT_WORD_PAGE_LAYOUT
  const attrs = ` data-word-style="Normal" data-word-style-display='${boundDisplay()}' data-word-format='${JSON.stringify({ version: 1, tabs: [DECIMAL_STOP] })}'`
  it('stamps the decimal gap when the root profile is threaded through', () => {
    const { sections, warnings } = canonicalLayoutSections(P(attrs, 'ab', '1.25'), geometry, null, undefined,
      { measureWordBodyTabParagraph: fakeDecimalMeasure, rootStylesChecksum: CHECKSUM, rootDecimalProfile: profile() })
    expect(warnings).toEqual([])
    expect(sections[0].contentHtml).toContain('data-word-body-tab-width="66"')
  })
  it('raises a fatal unbound-context warning when the root profile is missing', () => {
    const { sections, warnings } = canonicalLayoutSections(P(attrs, 'ab', '1.25'), geometry, null, undefined,
      { measureWordBodyTabParagraph: fakeDecimalMeasure, rootStylesChecksum: CHECKSUM })
    expect(warnings.map(warning => warning.code)).toEqual([wordBodyTabWarningCode('unbound-context')])
    expect(sections[0].contentHtml).toContain(`${WORD_BODY_TAB_REFUSED_ATTR}="unbound-context"`)
  })
})

// --- Live geometry (real measurement against a mocked layout) ---------------

const rectAt = (top: number, bottom: number, left: number, width: number) => ({
  top, bottom, left, right: left + width, width, height: bottom - top, x: left, y: top, toJSON: () => ({})
}) as DOMRect

/** Fake deterministic layout: 10px per character, one line at top 0..16. */
function mockTabLayout(options: { wrapSegment?: boolean } = {}) {
  const advanceBefore = (span: HTMLElement): number => {
    let advance = 0
    const walk = (node: ChildNode): boolean => {
      if (node === span) return true
      if (node.nodeType === 3) advance += (node.nodeValue ?? '').length * 10
      else if (node.nodeType === 1) {
        const element = node as HTMLElement
        if (element.matches('span[data-word-tab="true"]')) {
          advance += Number.parseFloat(element.style.width || '0') || 0
        } else {
          for (const child of Array.from(element.childNodes)) if (walk(child)) return true
        }
      }
      return false
    }
    for (const child of Array.from(span.closest('p')?.childNodes ?? [])) if (walk(child)) break
    return advance
  }
  vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(function (this: HTMLElement) {
    if (this.matches('span[data-word-tab="true"]')) {
      const left = advanceBefore(this)
      const width = Number.parseFloat(this.style.width || '0') || 0
      return rectAt(0, 16, left, width)
    }
    return rectAt(0, 16, 0, this.tagName === 'P' ? 500 : 100)
  })
  const rangeProto = Range.prototype as unknown as Record<string, unknown>
  if (typeof rangeProto.getBoundingClientRect !== 'function') rangeProto.getBoundingClientRect = () => rectAt(0, 0, 0, 0)
  if (typeof rangeProto.getClientRects !== 'function') rangeProto.getClientRects = () => [] as unknown as DOMRectList
  vi.spyOn(Range.prototype, 'getBoundingClientRect').mockImplementation(function (this: Range) {
    return rectAt(0, 16, 0, this.toString().length * 10)
  })
  vi.spyOn(Range.prototype, 'getClientRects').mockImplementation(function (this: Range) {
    const width = this.toString().length * 10
    if (options.wrapSegment && width > 0) {
      return [rectAt(0, 16, 0, width / 2), rectAt(16, 32, 0, width / 2)] as unknown as DOMRectList
    }
    return (width > 0 ? [rectAt(0, 16, 0, width)] : []) as unknown as DOMRectList
  })
}

const liveParagraph = (format: WordBodyTabParagraphFormat | null, before: string, after = 'tail'): HTMLElement => {
  document.body.innerHTML = P(format ? ` data-word-format='${JSON.stringify(format)}'` : '', before, after)
  return document.body.querySelector('p') as HTMLElement
}

const editors: Editor[] = []
afterEach(() => {
  while (editors.length) editors.pop()!.destroy()
  vi.restoreAllMocks()
  document.body.innerHTML = ''
})

describe('measureWordBodyTabParagraph decimal path (live geometry)', () => {
  it('leaves a canonical run wrapper and measures a numeric head across known marks', () => {
    mockTabLayout()
    document.body.innerHTML = '<p>ab<span style="font-family:Arial"><span data-word-tab="true">\t</span></span>' +
      '<strong>-12</strong><em>.34</em></p>'
    const paragraph = document.body.querySelector('p')!
    const text = paragraph.textContent
    expect(measureWordBodyTabParagraph(paragraph, [96], {
      stops: [{ stopPx: 96, alignment: 'decimal' }], decimalSeparator: '.'
    })).toEqual({ ok: true, widthsPx: [46], stopsPx: [96] })
    expect(paragraph.textContent).toBe(text)
  })
  it('stops at the next tab inside a different canonical wrapper, then uses its left target', () => {
    mockTabLayout()
    document.body.innerHTML = '<p>ab<span><span data-word-tab="true">\t</span></span>' +
      '<strong>-12</strong><em>.34</em><span><span data-word-tab="true">\t</span></span><span>tail</span></p>'
    const paragraph = document.body.querySelector('p')!
    expect(measureWordBodyTabParagraph(paragraph, [96, 144], {
      stops: [{ stopPx: 96, alignment: 'decimal' }, { stopPx: 144, alignment: 'left' }], decimalSeparator: '.'
    })).toEqual({ ok: true, widthsPx: [46, 18], stopsPx: [96, 144] })
  })
  it('still refuses a blocked inline element after leaving a nested tab wrapper', () => {
    mockTabLayout()
    document.body.innerHTML = '<p>ab<span><span data-word-tab="true">\t</span></span><span>12<img src="x">.34</span></p>'
    expect(measureWordBodyTabParagraph(document.body.querySelector('p')!, [96], {
      stops: [{ stopPx: 96, alignment: 'decimal' }], decimalSeparator: '.'
    })).toEqual({ ok: false, reason: 'decimal-field-unsupported' })
  })
  it('lands the separator left edge on the stop using the measured head width', () => {
    mockTabLayout()
    const paragraph = liveParagraph({ version: 1, tabs: [DECIMAL_STOP] }, 'ab', '1.25')
    const stops: WordBodyTabStop[] = [{ stopPx: 96, alignment: 'decimal' }]
    // advance 20, head "1" = 10px, stop 96 -> gap 66.
    expect(measureWordBodyTabParagraph(paragraph, [96], { stops, decimalSeparator: '.' }))
      .toEqual({ ok: true, widthsPx: [66], stopsPx: [96] })
  })
  it('keeps the sign inside the head (a negative field shifts the gap by its sign)', () => {
    mockTabLayout()
    const paragraph = liveParagraph({ version: 1, tabs: [DECIMAL_STOP] }, 'ab', '-1.25')
    const stops: WordBodyTabStop[] = [{ stopPx: 96, alignment: 'decimal' }]
    // head "-1" = 20px -> gap 56.
    expect(measureWordBodyTabParagraph(paragraph, [96], { stops, decimalSeparator: '.' }))
      .toEqual({ ok: true, widthsPx: [56], stopsPx: [96] })
  })
  it('refuses a malformed field with decimal-field-unsupported', () => {
    mockTabLayout()
    const paragraph = liveParagraph({ version: 1, tabs: [DECIMAL_STOP] }, 'ab', '1,234.56')
    const stops: WordBodyTabStop[] = [{ stopPx: 96, alignment: 'decimal' }]
    expect(measureWordBodyTabParagraph(paragraph, [96], { stops, decimalSeparator: '.' }))
      .toEqual({ ok: false, reason: 'decimal-field-unsupported' })
  })
  it('refuses a wrong-separator field', () => {
    mockTabLayout()
    const paragraph = liveParagraph({ version: 1, tabs: [DECIMAL_STOP] }, 'ab', '1.25')
    const stops: WordBodyTabStop[] = [{ stopPx: 96, alignment: 'decimal' }]
    expect(measureWordBodyTabParagraph(paragraph, [96], { stops, decimalSeparator: ',' }))
      .toEqual({ ok: false, reason: 'decimal-field-unsupported' })
  })
  it('refuses a wrapped following segment instead of advancing a decimal stop across lines', () => {
    mockTabLayout({ wrapSegment: true })
    const paragraph = liveParagraph({ version: 1, tabs: [DECIMAL_STOP] }, 'ab', '1.25')
    const stops: WordBodyTabStop[] = [{ stopPx: 96, alignment: 'decimal' }]
    expect(measureWordBodyTabParagraph(paragraph, [96], { stops, decimalSeparator: '.' }))
      .toEqual({ ok: false, reason: 'measurement-unavailable' })
  })
  it('refuses out-of-stops when the whole line cannot fit', () => {
    mockTabLayout()
    const paragraph = liveParagraph({ version: 1, tabs: [DECIMAL_STOP] }, 'ab', '1.25')
    const stops: WordBodyTabStop[] = [{ stopPx: 96, alignment: 'decimal' }]
    expect(measureWordBodyTabParagraph(paragraph, [96], { stops, decimalSeparator: '.', contentWidthPx: 100 }))
      .toEqual({ ok: false, reason: 'out-of-stops' })
  })
  it('still refuses a decimal stop without a bound separator (legacy behavior)', () => {
    mockTabLayout()
    const paragraph = liveParagraph({ version: 1, tabs: [DECIMAL_STOP] }, 'ab', '1.25')
    const stops: WordBodyTabStop[] = [{ stopPx: 96, alignment: 'decimal' }]
    // No decimalSeparator: the decimal stop is not strictly-forward-admitted by
    // the planner, so nothing fits.
    expect(measureWordBodyTabParagraph(paragraph, [96], { stops }))
      .toEqual({ ok: false, reason: 'out-of-stops' })
  })
})

// --- Live editor decorations (display-only) --------------------------------

const TestWordTab = TiptapNode.create({
  name: 'wordTab',
  group: 'inline',
  inline: true,
  atom: true,
  parseHTML: () => [{ tag: 'span[data-word-tab="true"]' }],
  renderHTML: () => ['span', { 'data-word-tab': 'true' }, '\t']
})

function decimalEditor(options: {
  separator?: '.' | ','; field?: string; rootProfile?: unknown; staleContext?: boolean
} = {}) {
  const separator = options.separator ?? '.'
  const limitations: string[][] = []
  const editor = new Editor({
    extensions: [StarterKit, TestWordTab, WordSourceReferences,
      EditorPagination.configure({ onLimitations: value => limitations.push(value) })],
    content: {
      type: 'doc',
      attrs: { wordStyles: STYLES, wordBodyTabDecimalProfile: options.rootProfile ?? profile() },
      content: [{
        type: 'paragraph',
        attrs: {
          wordStyleId: 'Normal',
          wordStyleDisplay: {
            version: 1,
            bodyTabs: bodyTabs(),
            bodyTabDecimal: decimalContext({
              profileId: profile(separator).profileId,
              ...(options.staleContext ? { stylesChecksum: STALE_CHECKSUM } : {})
            })
          },
          wordParagraphFormat: { version: 1, tabs: [DECIMAL_STOP] }
        },
        content: [
          { type: 'text', text: 'ab' },
          { type: 'wordTab' },
          { type: 'text', text: options.field ?? `1${separator}25` }
        ]
      }]
    }
  })
  editors.push(editor)
  document.body.appendChild(editor.view.dom)
  mockTabLayout()
  return { editor, limitations }
}

function pageResolution(editor: Editor) {
  return resolveEditorPageSections(editor.state.doc, {
    width: 500, height: 700, top: 0, bottom: 0, left: 0, right: 0, gap: 0
  })
}

const attrsOf = (decoration: unknown): Record<string, string> =>
  (decoration as { type: { attrs: Record<string, string> } }).type.attrs

describe('editor body tab decorations from a bound decimal profile', () => {
  it('sizes the tab to land the separator on the stop, display-only', () => {
    const { editor, limitations } = decimalEditor()
    const canonical = JSON.stringify(editor.getJSON())
    const result = measureWordBodyTabDecorations(editor.view, pageResolution(editor))
    expect(result.limitations).toEqual([])
    expect(result.decorations).toHaveLength(1)
    expect(attrsOf(result.decorations[0])['data-word-body-tab-width']).toBe('66')
    expect(attrsOf(result.decorations[0])['data-word-body-tab-stop']).toBe('96')
    // Display-only: nothing leaks into canonical JSON, HTML or history.
    expect(JSON.stringify(editor.getJSON())).toBe(canonical)
    expect(editor.getHTML()).not.toContain('data-word-body-tab-width')
    expect(editor.getHTML()).toContain('data-word-tab="true"')
    expect(limitations.flat()).toEqual([])
  })
  it('binds the verified separator into the cache key (a locale change never reuses geometry)', () => {
    const dot = decimalEditor({ separator: '.', rootProfile: profile('.') })
    const comma = decimalEditor({ separator: ',', rootProfile: profile(',') })
    const cache = new Map<string, Array<{ widthPx: number; stopPx: number }>>()
    const a = measureWordBodyTabDecorations(dot.editor.view, pageResolution(dot.editor), cache)
    expect(attrsOf(a.decorations[0])['data-word-body-tab-width']).toBe('66')
    const b = measureWordBodyTabDecorations(comma.editor.view, pageResolution(comma.editor), cache)
    expect(attrsOf(b.decorations[0])['data-word-body-tab-width']).toBe('66')
    expect(cache.size).toBe(2)
  })
  it('refuses a drifted field or locale with decimal-field-unsupported', () => {
    const drifted = decimalEditor({ separator: '.', field: '1,25' })
    const result = measureWordBodyTabDecorations(drifted.editor.view, pageResolution(drifted.editor))
    expect(result.decorations).toHaveLength(0)
    expect(result.limitations).toContain('wordBodyTabDecimalFieldUnsupported')
    const stale = decimalEditor({ staleContext: true })
    const staleResult = measureWordBodyTabDecorations(stale.editor.view, pageResolution(stale.editor))
    expect(staleResult.decorations).toHaveLength(0)
    expect(staleResult.limitations).toContain('wordBodyTabContextUnbound')
  })
})
