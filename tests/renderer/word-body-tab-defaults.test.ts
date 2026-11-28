// @vitest-environment jsdom
/**
 * Implicit default body-tab intervals (`w:defaultTabStop`).
 *
 * A paragraph whose derived `wordStyleDisplay.bodyTabDefaults` context binds
 * to the trustworthy root `wordBodyTabDefaults` summary may advance a tab with
 * NO strictly-forward custom stop to the next interval multiple past the ACTUAL
 * measured advance. The default grid is implicit LEFT leaderless arithmetic —
 * never materialized as virtual stops — applies ONLY after the last active
 * custom stop (never between custom stops), keeps the first eligible custom
 * no-fit refusal, refuses an ambiguous sub-half-pixel gap instead of skipping
 * to a later grid target, and never inherits the last custom stop's leader. A
 * present-but-invalid, stale or unbound default context refuses
 * (`unbound-context`) before any legacy fallback; without a bound context the
 * legacy explicit-only behavior is unchanged.
 */
import { afterEach, describe, expect, it, vi } from 'vitest'
import { Editor, Node as TiptapNode } from '@tiptap/core'
import StarterKit from '../../src/shared/editor-starter-kit'
import { DEFAULT_WORD_PAGE_LAYOUT } from '../../src/shared/word-formatting'
import { WordSourceReferences } from '../../src/shared/word-fidelity'
import type { WordBodyTabContext } from '../../src/shared/word-body-tab-context'
import type { WordBodyTabDefaultContext, WordBodyTabDefaults } from '../../src/shared/word-body-tab-defaults'
import {
  applyWordBodyTabsInHtml, bindWordBodyTabDefaults, effectiveWordBodyTabParagraphFormat,
  gateWordBodyTabParagraph, measureWordBodyTabParagraph, planWordBodyTabDefaultStop,
  planWordBodyTabWithDefaults, resolveWordBodyTabDefaults, wordBodyTabWarningCode,
  WORD_BODY_TAB_LEADER_ATTR, WORD_BODY_TAB_REFUSED_ATTR,
  type WordBodyTabParagraphFormat, type WordBodyTabStop
} from '../../src/renderer/utils/word-body-tab-layout'
import { measureWordBodyTabDecorations } from '../../src/renderer/extensions/word-body-tab'
import { canonicalLayoutSections } from '../../src/renderer/utils/ooxml-layout-canonical'
import { EditorPagination } from '../../src/renderer/extensions/editor-pagination'
import { resolveEditorPageSections } from '../../src/renderer/utils/editor-pagination-sections'

// jsdom ships no ResizeObserver; the extension only uses it as a re-measure trigger.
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
const STALE_SETTINGS = 'sha256:' + 'd'.repeat(64)
const STYLES = { version: 1, checksum: CHECKSUM, defaultParagraphStyleId: null, defaultCharacterStyleId: null, styles: [] }

const rootDefaults = (overrides: Partial<WordBodyTabDefaults> = {}): WordBodyTabDefaults => ({
  version: 1, intervalTwips: 720, settingsChecksum: SETTINGS_CHECKSUM, stylesChecksum: CHECKSUM, ...overrides
})
const defaultContext = (overrides: Partial<WordBodyTabDefaultContext> = {}): WordBodyTabDefaultContext => ({
  ...rootDefaults(), paragraphStyleId: 'Normal', ...overrides
})
const bodyTabs = (overrides: Partial<WordBodyTabContext> = {}): WordBodyTabContext => ({
  version: 1, stylesChecksum: CHECKSUM, paragraphStyleId: 'Normal', inheritedStops: [], ...overrides
})
const display = (value: Record<string, unknown>) => JSON.stringify({ version: 1, ...value })

const doc = (html: string) => new DOMParser().parseFromString(`<body>${html}</body>`, 'text/html')

/** 10px per character; a tab resolves through the defaults-aware planner. */
const fakeDefaultsMeasure: typeof measureWordBodyTabParagraph = (paragraph, stopsPx, options) => {
  const contentWidth = options?.contentWidthPx ?? 624
  const interval = options?.defaultIntervalPx
  const sequence: WordBodyTabStop[] = options?.stops && options.stops.length
    ? [...options.stops]
    : stopsPx.map(stopPx => ({ stopPx, alignment: options?.alignment ?? 'left' }))
  const children = Array.from(paragraph.childNodes)
  const isTab = (node: Node) => node.nodeType === 1 && (node as HTMLElement).matches('span[data-word-tab="true"]')
  const segmentWidth = (from: number): number => {
    let width = 0
    for (let index = from; index < children.length; index++) {
      if (isTab(children[index])) break
      width += (children[index].textContent ?? '').length * 10
    }
    return width
  }
  const widthsPx: number[] = []
  const stopsUsed: number[] = []
  let advance = 0
  for (let index = 0; index < children.length; index++) {
    const child = children[index]
    if (isTab(child)) {
      const plan = planWordBodyTabWithDefaults(sequence, advance, segmentWidth(index + 1), contentWidth, interval)
      if (!plan) return { ok: false, reason: 'out-of-stops' }
      widthsPx.push(plan.widthPx)
      stopsUsed.push(plan.stopPx)
      advance = plan.stopPx
    } else {
      advance += (child.textContent ?? '').length * 10
    }
  }
  return { ok: true, widthsPx, stopsPx: stopsUsed }
}

const P = (attrs: string, before: string, after = 'tail') =>
  `<p${attrs}>${before}<span data-word-tab="true">\t</span>${after}</p>`

describe('planWordBodyTabDefaultStop (pure arithmetic, no virtual stops)', () => {
  it('chooses the next interval multiple strictly past the actual advance', () => {
    expect(planWordBodyTabDefaultStop(20, 48, 624)).toEqual({ stopPx: 48, widthPx: 28 })
    expect(planWordBodyTabDefaultStop(60, 48, 624)).toEqual({ stopPx: 96, widthPx: 36 })
    // A tab whose advance sits exactly on a multiple takes the NEXT multiple.
    expect(planWordBodyTabDefaultStop(48, 48, 624)).toEqual({ stopPx: 96, widthPx: 48 })
  })
  it('depends on the measured advance, never a tab ordinal or the last stop', () => {
    // 200 is in the fifth interval (48 * 4 = 192, 48 * 5 = 240).
    expect(planWordBodyTabDefaultStop(200, 48, 624)).toEqual({ stopPx: 240, widthPx: 40 })
  })
  it('refuses an ambiguous sub-half-pixel gap instead of skipping a grid target', () => {
    expect(planWordBodyTabDefaultStop(47.8, 48, 624)).toBeNull()
    expect(planWordBodyTabDefaultStop(95.9, 96, 624)).toBeNull()
  })
  it('supports the full bounded 1..31680 twip interval range without enumerating stops', () => {
    // A 1-twip interval (1/15 px) is a legal value, but its gap is sub-half-pixel
    // so it refuses as ambiguous instead of expanding into thousands of stops.
    expect(planWordBodyTabDefaultStop(0, 1 / 15, 624)).toBeNull()
    // The maximum modeled interval (2112 px = 31680 twips) advances normally.
    expect(planWordBodyTabDefaultStop(2000, 2112, 100000)).toEqual({ stopPx: 2112, widthPx: 112 })
  })
  it('refuses a target beyond the maximum stop position or the content box', () => {
    // 2112 px = 31680 twips is the maximum modeled stop; the next multiple is out.
    expect(planWordBodyTabDefaultStop(2112, 48, 100000)).toBeNull()
    expect(planWordBodyTabDefaultStop(100, 48, 120)).toBeNull()
  })
  it('refuses malformed inputs', () => {
    expect(planWordBodyTabDefaultStop(-1, 48, 624)).toBeNull()
    expect(planWordBodyTabDefaultStop(Number.NaN, 48, 624)).toBeNull()
    expect(planWordBodyTabDefaultStop(20, 0, 624)).toBeNull()
    expect(planWordBodyTabDefaultStop(20, 48, 0)).toBeNull()
  })
})

describe('planWordBodyTabWithDefaults', () => {
  const custom: WordBodyTabStop[] = [{ stopPx: 96, alignment: 'left' }]
  it('advances to the default grid when no explicit stop is forward (default only)', () => {
    expect(planWordBodyTabWithDefaults([], 20, 40, 624, 48))
      .toEqual({ stopPx: 48, widthPx: 28, alignment: 'left', implicit: true })
  })
  it('applies the grid ONLY after the last custom stop (never between custom stops)', () => {
    const stops: WordBodyTabStop[] = [{ stopPx: 96, alignment: 'left' }, { stopPx: 288, alignment: 'left' }]
    // Before the last stop the explicit stop wins, not the grid.
    expect(planWordBodyTabWithDefaults(stops, 20, 40, 624, 48))
      .toEqual({ stopPx: 96, widthPx: 76, alignment: 'left' })
    // Past the last stop the grid takes over from the actual advance.
    expect(planWordBodyTabWithDefaults(stops, 300, 40, 624, 48))
      .toEqual({ stopPx: 336, widthPx: 36, alignment: 'left', implicit: true })
  })
  it('keeps the first eligible custom no-fit refusal instead of skipping to the grid', () => {
    const stops: WordBodyTabStop[] = [{ stopPx: 96, alignment: 'right' }, { stopPx: 480, alignment: 'left' }]
    // The forward RIGHT stop cannot fit the 300px tail; the grid must NOT rescue it.
    expect(planWordBodyTabWithDefaults(stops, 20, 300, 624, 48)).toBeNull()
  })
  it('never inherits the last custom stop leader on a default target', () => {
    const stops: WordBodyTabStop[] = [{ stopPx: 96, alignment: 'left', leader: 'dot' }]
    const plan = planWordBodyTabWithDefaults(stops, 200, 40, 624, 48)
    expect(plan).toEqual({ stopPx: 240, widthPx: 40, alignment: 'left', implicit: true })
    expect(plan?.leader).toBeUndefined()
  })
  it('refuses an ambiguous small gap rather than skipping to another grid target', () => {
    expect(planWordBodyTabWithDefaults([], 47.8, 10, 624, 48)).toBeNull()
  })
  it('refuses at the content edge and beyond the maximum stop', () => {
    expect(planWordBodyTabWithDefaults([], 100, 10, 120, 48)).toBeNull()
    expect(planWordBodyTabWithDefaults([], 2112, 10, 100000, 48)).toBeNull()
  })
  it('preserves legacy explicit-only behavior without an interval', () => {
    expect(planWordBodyTabWithDefaults([], 20, 40, 624)).toBeNull()
    expect(planWordBodyTabWithDefaults(custom, 200, 40, 624)).toBeNull()
  })
})

describe('bindWordBodyTabDefaults / resolveWordBodyTabDefaults', () => {
  it('is none without a bodyTabDefaults field (legacy explicit-only)', () => {
    expect(bindWordBodyTabDefaults({ version: 1 }, 'Normal', CHECKSUM, rootDefaults())).toEqual({ state: 'none' })
    expect(bindWordBodyTabDefaults(null, 'Normal', CHECKSUM, rootDefaults())).toEqual({ state: 'none' })
  })
  it('binds when every pin matches and a styles part exists with a bound bodyTabs context', () => {
    const state = bindWordBodyTabDefaults(
      { version: 1, bodyTabs: bodyTabs(), bodyTabDefaults: defaultContext() }, 'Normal', CHECKSUM, rootDefaults())
    expect(state.state).toBe('bound')
    if (state.state === 'bound') expect(state.defaults).toEqual(defaultContext())
  })
  it('binds a no-styles document when the styles checksum is null on both sides', () => {
    const noStylesRoot = rootDefaults({ stylesChecksum: null })
    const noStylesContext = { version: 1, intervalTwips: 720, settingsChecksum: SETTINGS_CHECKSUM, stylesChecksum: null, paragraphStyleId: null }
    expect(bindWordBodyTabDefaults(
      { version: 1, bodyTabDefaults: noStylesContext }, null, null, noStylesRoot).state).toBe('bound')
  })
  it('refuses a named style without a captured styles part, even when both claimed ids match', () => {
    expect(bindWordBodyTabDefaults(
      { version: 1, bodyTabDefaults: defaultContext({ stylesChecksum: null }) },
      'Normal', null, rootDefaults({ stylesChecksum: null })
    )).toEqual({ state: 'refused' })
  })
  it('refuses malformed contexts and a missing root summary', () => {
    expect(bindWordBodyTabDefaults({ version: 1, bodyTabDefaults: { version: 2 } }, 'Normal', CHECKSUM, rootDefaults()))
      .toEqual({ state: 'refused' })
    expect(bindWordBodyTabDefaults({ version: 1, bodyTabDefaults: defaultContext() }, 'Normal', CHECKSUM, null))
      .toEqual({ state: 'refused' })
    expect(bindWordBodyTabDefaults({ version: 1, bodyTabDefaults: defaultContext() }, 'Normal', CHECKSUM, { version: 1 }))
      .toEqual({ state: 'refused' })
  })
  it('refuses a stale interval, settings or styles pin and a style id mismatch', () => {
    const displayValue = { version: 1, bodyTabs: bodyTabs(), bodyTabDefaults: defaultContext() }
    expect(bindWordBodyTabDefaults(displayValue, 'Normal', CHECKSUM, rootDefaults({ intervalTwips: 1440 })))
      .toEqual({ state: 'refused' })
    expect(bindWordBodyTabDefaults(displayValue, 'Normal', CHECKSUM, rootDefaults({ settingsChecksum: STALE_SETTINGS })))
      .toEqual({ state: 'refused' })
    expect(bindWordBodyTabDefaults(displayValue, 'Normal', CHECKSUM, rootDefaults({ stylesChecksum: STALE_CHECKSUM })))
      .toEqual({ state: 'refused' })
    expect(bindWordBodyTabDefaults(displayValue, 'Other', CHECKSUM, rootDefaults())).toEqual({ state: 'refused' })
    // A context whose own settings pin is stale relative to the root.
    expect(bindWordBodyTabDefaults(
      { version: 1, bodyTabs: bodyTabs(), bodyTabDefaults: defaultContext({ settingsChecksum: STALE_SETTINGS }) },
      'Normal', CHECKSUM, rootDefaults())).toEqual({ state: 'refused' })
  })
  it('refuses a null styles checksum once a styles part exists (and vice versa)', () => {
    const noStylesContext = { version: 1, intervalTwips: 720, settingsChecksum: SETTINGS_CHECKSUM, stylesChecksum: null, paragraphStyleId: 'Normal' }
    expect(bindWordBodyTabDefaults(
      { version: 1, bodyTabs: bodyTabs(), bodyTabDefaults: noStylesContext }, 'Normal', CHECKSUM, rootDefaults({ stylesChecksum: null })))
      .toEqual({ state: 'refused' })
  })
  it('requires a bound styles-only bodyTabs context when a styles part exists (never infer the catalog)', () => {
    // Defaults present but no bodyTabs context at all.
    expect(bindWordBodyTabDefaults({ version: 1, bodyTabDefaults: defaultContext() }, 'Normal', CHECKSUM, rootDefaults()))
      .toEqual({ state: 'refused' })
    // bodyTabs present but stale.
    expect(bindWordBodyTabDefaults(
      { version: 1, bodyTabs: bodyTabs({ stylesChecksum: STALE_CHECKSUM }), bodyTabDefaults: defaultContext() },
      'Normal', CHECKSUM, rootDefaults())).toEqual({ state: 'refused' })
  })
  it('resolves from a rendered element', () => {
    const paragraph = doc(P(
      ` data-word-style="Normal" data-word-style-display='${display({ bodyTabs: bodyTabs(), bodyTabDefaults: defaultContext() })}'`,
      'ab')).querySelector('p')!
    expect(resolveWordBodyTabDefaults(paragraph, CHECKSUM, rootDefaults()).state).toBe('bound')
    expect(resolveWordBodyTabDefaults(paragraph, STALE_CHECKSUM, rootDefaults())).toEqual({ state: 'refused' })
    expect(resolveWordBodyTabDefaults(paragraph, CHECKSUM, rootDefaults({ intervalTwips: 1440 }))).toEqual({ state: 'refused' })
  })
})

describe('effectiveWordBodyTabParagraphFormat / gateWordBodyTabParagraph with defaults', () => {
  const attrs = ` data-word-style="Normal" data-word-style-display='${display({ bodyTabs: bodyTabs(), bodyTabDefaults: defaultContext() })}'`
  it('exposes the bound default context and no custom stops when there are none', () => {
    const resolved = effectiveWordBodyTabParagraphFormat(doc(P(attrs, 'ab')).querySelector('p')!, CHECKSUM, rootDefaults())
    expect(resolved.ok).toBe(true)
    if (resolved.ok) {
      expect(resolved.format?.tabs).toBeUndefined()
      expect(resolved.defaults).toEqual(defaultContext())
    }
  })
  it('omits the defaults field entirely for a legacy paragraph (exact-equality callers unchanged)', () => {
    const resolved = effectiveWordBodyTabParagraphFormat(
      doc(P(` data-word-format='${JSON.stringify({ version: 1, tabs: [{ position: 1440, alignment: 'left' }] })}'`, 'ab')).querySelector('p')!, null)
    expect(resolved).toEqual({ ok: true, format: { version: 1, tabs: [{ position: 1440, alignment: 'left' }] } })
  })
  it('refuses a stale or unbound default context instead of ignoring it', () => {
    const paragraph = doc(P(attrs, 'ab')).querySelector('p')!
    expect(effectiveWordBodyTabParagraphFormat(paragraph, CHECKSUM, rootDefaults({ intervalTwips: 1440 })))
      .toEqual({ ok: false, reason: 'unbound-context' })
    expect(effectiveWordBodyTabParagraphFormat(paragraph, CHECKSUM, null))
      .toEqual({ ok: false, reason: 'unbound-context' })
  })
  it('gates a bound default context and refuses an invalid, stale or unbound one', () => {
    const paragraph = doc(P(attrs, 'ab')).querySelector('p')!
    expect(gateWordBodyTabParagraph(paragraph, { rootStylesChecksum: CHECKSUM, rootTabDefaults: rootDefaults() })).toBeNull()
    expect(gateWordBodyTabParagraph(paragraph, { rootStylesChecksum: CHECKSUM })).toBe('unbound-context')
    expect(gateWordBodyTabParagraph(paragraph, { rootStylesChecksum: CHECKSUM, rootTabDefaults: rootDefaults({ settingsChecksum: STALE_SETTINGS }) }))
      .toBe('unbound-context')
    expect(gateWordBodyTabParagraph(paragraph, { rootStylesChecksum: STALE_CHECKSUM, rootTabDefaults: rootDefaults() }))
      .toBe('unbound-context')
  })
})

describe('applyWordBodyTabsInHtml with a bound default interval', () => {
  const boundAttrs = ` data-word-style="Normal" data-word-style-display='${display({ bodyTabs: bodyTabs(), bodyTabDefaults: defaultContext() })}'`
  const options = { contentWidthPx: 624, measure: fakeDefaultsMeasure, rootStylesChecksum: CHECKSUM, rootTabDefaults: rootDefaults() }
  it('stamps the implicit default grid target for a paragraph with no custom stops', () => {
    const result = applyWordBodyTabsInHtml(P(boundAttrs, 'ab'), options)
    expect(result.applied).toBe(1)
    expect(result.refused).toEqual([])
    expect(result.html).toContain('data-word-body-tab-width="28"')
    expect(result.html).toContain('data-word-body-tab-stop="48"')
    expect(result.html).not.toContain(WORD_BODY_TAB_REFUSED_ATTR)
    // The canonical direct format and the derived context are untouched.
    expect(result.html).toContain('data-word-style-display')
    expect(result.html).toContain('data-word-tab="true"')
  })
  it('uses the actual measured advance, not a tab ordinal or the last custom stop', () => {
    const direct = { version: 1, tabs: [{ position: 1440, alignment: 'left' }] }
    // Advance 200 (past the 96px stop) -> next multiple 240, width 40.
    const result = applyWordBodyTabsInHtml(P(`${boundAttrs} data-word-format='${JSON.stringify(direct)}'`, 'a'.repeat(20)), options)
    expect(result.applied).toBe(1)
    expect(result.html).toContain('data-word-body-tab-stop="240"')
    expect(result.html).toContain('data-word-body-tab-width="40"')
  })
  it('keeps the first custom stop while it is forward (grid only after the last custom stop)', () => {
    const direct = { version: 1, tabs: [{ position: 1440, alignment: 'left' }] }
    const result = applyWordBodyTabsInHtml(P(`${boundAttrs} data-word-format='${JSON.stringify(direct)}'`, 'ab'), options)
    expect(result.html).toContain('data-word-body-tab-stop="96"')
    expect(result.html).toContain('data-word-body-tab-width="76"')
  })
  it('restores the grid when every custom stop is cleared (clear-all can restore defaults)', () => {
    const displayValue = display({
      bodyTabs: bodyTabs({ inheritedStops: [{ position: 1440, alignment: 'left' }] }),
      bodyTabDefaults: defaultContext()
    })
    const direct = { version: 1, tabs: [{ position: 1440, alignment: 'clear' }] }
    const result = applyWordBodyTabsInHtml(
      P(` data-word-style="Normal" data-word-style-display='${displayValue}' data-word-format='${JSON.stringify(direct)}'`, 'ab'), options)
    expect(result.applied).toBe(1)
    expect(result.refused).toEqual([])
    expect(result.html).toContain('data-word-body-tab-stop="48"')
  })
  it('paints default targets leaderless (the last custom stop leader is never inherited)', () => {
    const direct = { version: 1, tabs: [{ position: 1440, alignment: 'left', leader: 'dot' }] }
    const result = applyWordBodyTabsInHtml(P(`${boundAttrs} data-word-format='${JSON.stringify(direct)}'`, 'a'.repeat(20)), options)
    expect(result.applied).toBe(1)
    expect(result.html).toContain('data-word-body-tab-stop="240"')
    expect(result.html).not.toContain(WORD_BODY_TAB_LEADER_ATTR)
  })
  it('refuses out-of-stops when the first custom stop cannot fit (no grid rescue)', () => {
    const direct = { version: 1, tabs: [{ position: 1440, alignment: 'right' }] }
    const result = applyWordBodyTabsInHtml(P(`${boundAttrs} data-word-format='${JSON.stringify(direct)}'`, 'ab', 'x'.repeat(30)), options)
    expect(result.applied).toBe(0)
    expect(result.refused).toEqual(['out-of-stops'])
    expect(result.html).toContain(`${WORD_BODY_TAB_REFUSED_ATTR}="out-of-stops"`)
  })
  it('refuses at the content edge', () => {
    const result = applyWordBodyTabsInHtml(P(boundAttrs, 'a'.repeat(10)), { ...options, contentWidthPx: 100 })
    expect(result.refused).toEqual(['out-of-stops'])
  })
  it('refuses a stale settings, styles or interval proof before any fallback', () => {
    const staleSettings = applyWordBodyTabsInHtml(P(boundAttrs, 'ab'),
      { ...options, rootTabDefaults: rootDefaults({ settingsChecksum: STALE_SETTINGS }) })
    expect(staleSettings.refused).toEqual(['unbound-context'])
    const staleStyles = applyWordBodyTabsInHtml(P(boundAttrs, 'ab'),
      { ...options, rootTabDefaults: rootDefaults({ stylesChecksum: STALE_CHECKSUM }) })
    expect(staleStyles.refused).toEqual(['unbound-context'])
    const staleInterval = applyWordBodyTabsInHtml(P(boundAttrs, 'ab'),
      { ...options, rootTabDefaults: rootDefaults({ intervalTwips: 1440 }) })
    expect(staleInterval.refused).toEqual(['unbound-context'])
    const missing = applyWordBodyTabsInHtml(P(boundAttrs, 'ab'), { ...options, rootTabDefaults: null })
    expect(missing.refused).toEqual(['unbound-context'])
  })
  it('keeps the legacy no-explicit-stops refusal when no default context is bound', () => {
    const result = applyWordBodyTabsInHtml(P(' data-word-style="Normal"', 'ab'), { contentWidthPx: 624, measure: fakeDefaultsMeasure })
    expect(result.refused).toEqual(['no-explicit-stops'])
  })
})

describe('canonicalLayoutSections default interval plumbing', () => {
  const geometry = DEFAULT_WORD_PAGE_LAYOUT
  const boundAttrs = ` data-word-style="Normal" data-word-style-display='${display({ bodyTabs: bodyTabs(), bodyTabDefaults: defaultContext() })}'`
  it('stamps the implicit grid when the root defaults are threaded through', () => {
    const { sections, warnings } = canonicalLayoutSections(P(boundAttrs, 'ab'), geometry, null, undefined,
      { measureWordBodyTabParagraph: fakeDefaultsMeasure, rootStylesChecksum: CHECKSUM, rootTabDefaults: rootDefaults() })
    expect(warnings).toEqual([])
    expect(sections[0].contentHtml).toContain('data-word-body-tab-width="28"')
    expect(sections[0].contentHtml).toContain('data-word-body-tab-stop="48"')
  })
  it('raises a fatal unbound-context warning when the root defaults are missing', () => {
    const { sections, warnings } = canonicalLayoutSections(P(boundAttrs, 'ab'), geometry, null, undefined,
      { measureWordBodyTabParagraph: fakeDefaultsMeasure, rootStylesChecksum: CHECKSUM })
    expect(warnings.map(warning => warning.code)).toEqual([wordBodyTabWarningCode('unbound-context')])
    expect(sections[0].contentHtml).toContain(`${WORD_BODY_TAB_REFUSED_ATTR}="unbound-context"`)
  })
})

// --- Live editor decorations (display-only) --------------------------------

const rectAt = (top: number, bottom: number, left: number, width: number) => ({
  top, bottom, left, right: left + width, width, height: bottom - top, x: left, y: top, toJSON: () => ({})
}) as DOMRect

const TestWordTab = TiptapNode.create({
  name: 'wordTab',
  group: 'inline',
  inline: true,
  atom: true,
  parseHTML: () => [{ tag: 'span[data-word-tab="true"]' }],
  renderHTML: () => ['span', { 'data-word-tab': 'true' }, '\t']
})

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
    for (const child of Array.from(span.parentElement?.childNodes ?? [])) if (walk(child)) break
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
})
const settle = () => new Promise(resolve => setTimeout(resolve, 400))

function defaultEditor(options: { intervalTwips?: number; rootDefaults?: unknown; wordStyles?: unknown } = {}) {
  const limitations: string[][] = []
  const editor = new Editor({
    extensions: [StarterKit, TestWordTab, WordSourceReferences,
      EditorPagination.configure({ onLimitations: value => limitations.push(value) })],
    content: {
      type: 'doc',
      attrs: {
        wordStyles: options.wordStyles ?? STYLES,
        wordBodyTabDefaults: options.rootDefaults ?? rootDefaults(
          options.intervalTwips === undefined ? {} : { intervalTwips: options.intervalTwips })
      },
      content: [{
        type: 'paragraph',
        attrs: {
          wordStyleId: 'Normal',
          wordStyleDisplay: { version: 1, bodyTabs: bodyTabs(), bodyTabDefaults: defaultContext(
            options.intervalTwips === undefined ? {} : { intervalTwips: options.intervalTwips }) },
          wordParagraphFormat: null
        },
        content: [{ type: 'text', text: 'ab' }, { type: 'wordTab' }, { type: 'text', text: 'tail' }]
      }]
    }
  })
  editors.push(editor)
  document.body.appendChild(editor.view.dom)
  mockTabLayout()
  return { editor, limitations }
}

describe('measureWordBodyTabParagraph default path (live geometry)', () => {
  afterEach(() => { document.body.innerHTML = '' })
  it('uses the implicit grid only when no explicit stop is forward, tolerating wrapping for explicit stops', () => {
    mockTabLayout({ wrapSegment: true })
    const paragraph = liveParagraph({ version: 1, tabs: [{ position: 1440, alignment: 'left' }] }, 'ab')
    const stops: WordBodyTabStop[] = [{ stopPx: 96, alignment: 'left' }]
    // The tab still lands on the explicit stop, so the legacy left path (which
    // tolerates wrapping) applies even though a default interval is bound.
    expect(measureWordBodyTabParagraph(paragraph, [96], { stops, defaultIntervalPx: 48 }))
      .toEqual({ ok: true, widthsPx: [76], stopsPx: [96] })
  })
  it('refuses measurement-unavailable when the default path would need a wrapped following segment', () => {
    mockTabLayout({ wrapSegment: true })
    const paragraph = liveParagraph(null, 'ab')
    expect(measureWordBodyTabParagraph(paragraph, [], { stops: [], defaultIntervalPx: 48 }))
      .toEqual({ ok: false, reason: 'measurement-unavailable' })
  })
  it('plans the implicit grid from the measured advance (single-line geometry)', () => {
    mockTabLayout()
    const paragraph = liveParagraph(null, 'a'.repeat(20))
    expect(measureWordBodyTabParagraph(paragraph, [], { stops: [], defaultIntervalPx: 48 }))
      .toEqual({ ok: true, widthsPx: [40], stopsPx: [240] })
  })
})

describe('editor body tab decorations from a bound default interval', () => {
  it('sizes the tab span to the implicit grid target, display-only', async () => {
    const { editor, limitations } = defaultEditor()
    const canonical = JSON.stringify(editor.getJSON())
    await settle()
    const styled = editor.view.dom.querySelector('[data-word-body-tab-width]') as HTMLElement
    expect(styled).not.toBeNull()
    expect(styled.getAttribute('data-word-body-tab-width')).toBe('28')
    expect(styled.style.width).toBe('28px')
    expect(limitations.flat()).not.toContain('wordBodyTabMeasurementUnavailable')
    // Display-only: no virtual stop leaks into canonical JSON, HTML or history.
    expect(JSON.stringify(editor.getJSON())).toBe(canonical)
    expect(editor.getHTML()).not.toContain('data-word-body-tab-width')
    expect(editor.getHTML()).not.toContain('data-word-body-tab-stop')
    expect(editor.getHTML()).toContain('data-word-tab="true"')
    expect(editor.can().undo()).toBe(false)
  })
  it('binds the default interval into the cache key (an interval change never reuses geometry)', () => {
    const first = defaultEditor()
    const second = defaultEditor({ intervalTwips: 1440 })
    const cache = new Map<string, Array<{ widthPx: number; stopPx: number }>>()
    const a = measureWordBodyTabDecorations(first.editor.view, pageResolution(first.editor), cache)
    expect(attrsOf(a.decorations[0])['data-word-body-tab-width']).toBe('28')
    const b = measureWordBodyTabDecorations(second.editor.view, pageResolution(second.editor), cache)
    // Same paragraph and font, wider interval: a fresh measurement (96 -> 76).
    expect(attrsOf(b.decorations[0])['data-word-body-tab-width']).toBe('76')
    expect(cache.size).toBe(2)
  })
  it('refuses a stale default proof without reusing cached geometry', () => {
    const valid = defaultEditor()
    const stale = defaultEditor({ rootDefaults: rootDefaults({ settingsChecksum: STALE_SETTINGS }) })
    const cache = new Map<string, Array<{ widthPx: number; stopPx: number }>>()
    expect(measureWordBodyTabDecorations(valid.editor.view, pageResolution(valid.editor), cache).decorations.length).toBe(1)
    const refused = measureWordBodyTabDecorations(stale.editor.view, pageResolution(stale.editor), cache)
    expect(refused.decorations.length).toBe(0)
    expect(refused.limitations).toContain('wordBodyTabContextUnbound')
  })
})

/** Minimal page resolution for the decoration pass (jsdom has no layout). */
function pageResolution(editor: Editor) {
  return resolveEditorPageSections(editor.state.doc, {
    width: 500, height: 700, top: 0, bottom: 0, left: 0, right: 0, gap: 0
  })
}

const attrsOf = (decoration: unknown): Record<string, string> =>
  (decoration as { type: { attrs: Record<string, string> } }).type.attrs
