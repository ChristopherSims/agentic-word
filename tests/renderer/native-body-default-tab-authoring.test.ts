/**
 * Authoring policy for a bound default body-tab interval: a paragraph with NO
 * custom stops is eligible when its derived `bodyTabDefaults` context binds to
 * the trustworthy root summary. The insertion budget then uses the full bounded
 * tab count (32 remaining tabs) rather than the custom stop count, since the
 * implicit grid is unbounded in custom stops. Every other context guard still
 * applies and a stale/unbound default context refuses before the legacy
 * atom-bearing exception.
 */
import { describe, expect, it } from 'vitest'
import { getSchema, Node } from '@tiptap/core'
import StarterKit from '../../src/shared/editor-starter-kit'
import TextAlign from '@tiptap/extension-text-align'
import { TextSelection } from '@tiptap/pm/state'
import { WordSourceReferences } from '../../src/shared/word-fidelity'
import { canAuthorNativeBodyTab, hasBoundNativeBodyTabDefaults } from '../../src/renderer/utils/native-body-tab-authoring'

const tab = Node.create({ name: 'wordTab', group: 'inline', inline: true, atom: true })
const schema = getSchema([StarterKit, TextAlign.configure({ types: ['paragraph', 'heading'] }), WordSourceReferences, tab])
const CHECKSUM = 'sha256:' + 'a'.repeat(64)
const STALE_CHECKSUM = 'sha256:' + 'b'.repeat(64)
const SETTINGS_CHECKSUM = 'sha256:' + 'c'.repeat(64)
const STALE_SETTINGS = 'sha256:' + 'd'.repeat(64)
const STYLES = { version: 1, checksum: CHECKSUM, defaultParagraphStyleId: null, defaultCharacterStyleId: null, styles: [] }
const rootDefaults = (overrides: Record<string, unknown> = {}) => ({
  version: 1, intervalTwips: 720, settingsChecksum: SETTINGS_CHECKSUM, stylesChecksum: CHECKSUM, ...overrides
})
const defaultContext = (overrides: Record<string, unknown> = {}) => ({
  ...rootDefaults(), paragraphStyleId: 'Normal', ...overrides
})
const bodyTabs = (overrides: Record<string, unknown> = {}) => ({
  version: 1, stylesChecksum: CHECKSUM, paragraphStyleId: 'Normal', inheritedStops: [], ...overrides
})

const ROOT = { wordStyles: STYLES, wordBodyTabDefaults: rootDefaults() }

function doc(attrs: Record<string, unknown> = {}, children = [schema.text('Body')], root: Record<string, unknown> = ROOT) {
  return schema.nodes.doc.create(root, schema.nodes.paragraph.create({ wordParagraphFormat: null, ...attrs }, children))
}
const boundAttrs = (overrides: Record<string, unknown> = {}) => ({
  wordStyleId: 'Normal', wordStyleDisplay: { version: 1, bodyTabs: bodyTabs(), bodyTabDefaults: defaultContext() }, ...overrides
})
const allowed = (model = doc(boundAttrs()), from = 2, to = from) => canAuthorNativeBodyTab(TextSelection.create(model, from, to))
const bound = (model = doc(boundAttrs()), from = 2, to = from) => hasBoundNativeBodyTabDefaults(TextSelection.create(model, from, to))

describe('native body-tab authoring with a bound default interval', () => {
  it('allows a styled paragraph with a bound default context and no custom stops', () => {
    expect(allowed()).toBe(true)
    expect(bound()).toBe(true)
  })

  it('budgets the full bounded tab count (32 remaining) rather than the custom stop count', () => {
    const withTabs = (count: number) => doc(boundAttrs(), Array.from({ length: count }, () => schema.nodes.wordTab.create()))
    expect(allowed(withTabs(31), 1, 1)).toBe(true)
    expect(allowed(withTabs(32), 1, 1)).toBe(false)
  })

  it('refuses a stale settings, styles or interval proof before the legacy atom exception', () => {
    const atom = [schema.text('A'), schema.nodes.wordTab.create()]
    expect(allowed(doc(boundAttrs(), atom, { ...ROOT, wordBodyTabDefaults: rootDefaults({ settingsChecksum: STALE_SETTINGS }) }))).toBe(false)
    expect(allowed(doc(boundAttrs(), atom, { ...ROOT, wordBodyTabDefaults: rootDefaults({ stylesChecksum: STALE_CHECKSUM }) }))).toBe(false)
    expect(allowed(doc(boundAttrs(), atom, { ...ROOT, wordBodyTabDefaults: rootDefaults({ intervalTwips: 1440 }) }))).toBe(false)
    expect(allowed(doc(boundAttrs(), atom, { ...ROOT, wordBodyTabDefaults: null }))).toBe(false)
  })

  it('refuses defaults when a styles part exists without a bound bodyTabs context', () => {
    const noBodyTabs = { wordStyleId: 'Normal', wordStyleDisplay: { version: 1, bodyTabDefaults: defaultContext() } }
    expect(allowed(doc(noBodyTabs))).toBe(false)
    const staleBodyTabs = {
      wordStyleId: 'Normal',
      wordStyleDisplay: { version: 1, bodyTabs: bodyTabs({ stylesChecksum: STALE_CHECKSUM }), bodyTabDefaults: defaultContext() }
    }
    expect(allowed(doc(staleBodyTabs))).toBe(false)
  })

  it('binds a no-styles document whose checksums are null on both sides', () => {
    const root = { wordStyles: null, wordBodyTabDefaults: { version: 1, intervalTwips: 720, settingsChecksum: null, stylesChecksum: null } }
    const paragraph = { wordStyleId: null, wordStyleDisplay: { version: 1, bodyTabDefaults: {
      version: 1, intervalTwips: 720, settingsChecksum: null, stylesChecksum: null, paragraphStyleId: null
    } } }
    expect(allowed(doc(paragraph, [schema.text('Body')], root))).toBe(true)
    expect(bound(doc(paragraph, [schema.text('Body')], root))).toBe(true)
  })

  it('keeps the legacy refusal without a bound default context (no interval guessing)', () => {
    const plain = { wordStyleId: 'Normal', wordStyleDisplay: { version: 1, bodyTabs: bodyTabs() } }
    expect(allowed(doc(plain))).toBe(false)
    expect(bound(doc(plain))).toBe(false)
  })

  it('still refuses unsupported direct stops and placement with a bound default context', () => {
    expect(allowed(doc(boundAttrs({ wordParagraphFormat: { version: 1, tabs: [{ position: 1440, alignment: 'decimal' }] } }))))
      .toBe(false)
    expect(allowed(doc(boundAttrs({ wordParagraphFormat: { version: 1, tabs: [{ position: 1440, alignment: 'left' }], left: 720 } }))))
      .toBe(false)
  })

  it('reports the legacy label binding only when the default context is truly bound', () => {
    const plain = doc({ wordStyleId: 'Normal', wordStyleDisplay: { version: 1, bodyTabs: bodyTabs() } })
    expect(bound(plain)).toBe(false)
    // A stale root summary is not bound even though the display carries defaults.
    expect(bound(doc(boundAttrs(), [schema.text('Body')], { ...ROOT, wordBodyTabDefaults: null }))).toBe(false)
  })
})
