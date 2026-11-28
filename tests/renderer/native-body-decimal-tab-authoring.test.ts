/**
 * Authoring policy for a bound decimal body-tab profile: a paragraph whose
 * derived `bodyTabDecimal` context binds to the trustworthy root
 * `wordBodyTabDecimalProfile` (whose own `profileId` must match its
 * platform/separator, plus a bound styles-only `bodyTabs` context when a styles
 * part exists) may carry `decimal` stops. A present-but-invalid, stale or
 * unbound decimal context refuses before the legacy atom-bearing exception, and
 * without a bound decimal profile every `decimal` stop stays refused exactly
 * like `bar`. Eligibility is never layout authority.
 */
import { describe, expect, it } from 'vitest'
import { getSchema, Node } from '@tiptap/core'
import StarterKit from '../../src/shared/editor-starter-kit'
import TextAlign from '@tiptap/extension-text-align'
import { TextSelection } from '@tiptap/pm/state'
import { WordSourceReferences } from '../../src/shared/word-fidelity'
import { wordBodyTabDecimalProfileId, type WordBodyTabDecimalProfile } from '../../src/shared/word-body-tab-decimal'
import { canAuthorNativeBodyTab, hasBoundNativeBodyTabDecimal } from '../../src/renderer/utils/native-body-tab-authoring'

const tab = Node.create({ name: 'wordTab', group: 'inline', inline: true, atom: true })
const schema = getSchema([StarterKit, TextAlign.configure({ types: ['paragraph', 'heading'] }), WordSourceReferences, tab])
const CHECKSUM = 'sha256:' + 'a'.repeat(64)
const STALE_CHECKSUM = 'sha256:' + 'b'.repeat(64)
const STYLES = { version: 1, checksum: CHECKSUM, defaultParagraphStyleId: null, defaultCharacterStyleId: null, styles: [] }

const profile = (separator: '.' | ',' = '.'): WordBodyTabDecimalProfile => ({
  version: 1, authority: 'system-regional', platform: 'win32', separator,
  profileId: wordBodyTabDecimalProfileId('win32', separator)
})
const bodyTabs = (overrides: Record<string, unknown> = {}) => ({
  version: 1, stylesChecksum: CHECKSUM, paragraphStyleId: 'Normal', inheritedStops: [], ...overrides
})
const decimalContext = (overrides: Record<string, unknown> = {}) => ({
  version: 1, profileId: profile().profileId, stylesChecksum: CHECKSUM, paragraphStyleId: 'Normal', ...overrides
})

const ROOT = { wordStyles: STYLES, wordBodyTabDecimalProfile: profile() }
const decimalStop = { position: 1440, alignment: 'decimal' as const }

function doc(attrs: Record<string, unknown> = {}, children = [schema.text('Body')], root: Record<string, unknown> = ROOT) {
  return schema.nodes.doc.create(root, schema.nodes.paragraph.create({ wordParagraphFormat: null, ...attrs }, children))
}
const boundAttrs = (overrides: Record<string, unknown> = {}) => ({
  wordStyleId: 'Normal',
  wordStyleDisplay: { version: 1, bodyTabs: bodyTabs(), bodyTabDecimal: decimalContext() },
  wordParagraphFormat: { version: 1, tabs: [decimalStop] },
  ...overrides
})
const allowed = (model = doc(boundAttrs()), from = 2, to = from) => canAuthorNativeBodyTab(TextSelection.create(model, from, to))
const bound = (model = doc(boundAttrs()), from = 2, to = from) => hasBoundNativeBodyTabDecimal(TextSelection.create(model, from, to))

describe('native body-tab authoring with a bound decimal profile', () => {
  it('allows a decimal stop behind a bound profile and reports the binding', () => {
    expect(allowed()).toBe(true)
    expect(bound()).toBe(true)
  })

  it('still refuses a decimal stop without a bound decimal profile', () => {
    const noProfile = { wordStyleId: 'Normal', wordStyleDisplay: { version: 1, bodyTabs: bodyTabs() }, wordParagraphFormat: { version: 1, tabs: [decimalStop] } }
    expect(allowed(doc(noProfile, [schema.text('Body')], { wordStyles: STYLES }))).toBe(false)
    expect(allowed(doc(boundAttrs(), [schema.text('Body')], { wordStyles: STYLES }))).toBe(false)
    expect(bound(doc(boundAttrs(), [schema.text('Body')], { wordStyles: STYLES }))).toBe(false)
  })

  it('refuses a drifted profile id, stale styles pin or missing bodyTabs context before any exception', () => {
    const atom = [schema.text('A'), schema.nodes.wordTab.create()]
    const commaRoot = { wordStyles: STYLES, wordBodyTabDecimalProfile: profile(',') }
    expect(allowed(doc(boundAttrs(), atom, commaRoot))).toBe(false)
    expect(allowed(doc(boundAttrs({
      wordStyleDisplay: { version: 1, bodyTabs: bodyTabs(), bodyTabDecimal: decimalContext({ stylesChecksum: STALE_CHECKSUM }) }
    }), atom))).toBe(false)
    expect(allowed(doc(boundAttrs({
      wordStyleDisplay: { version: 1, bodyTabDecimal: decimalContext() }
    }), atom))).toBe(false)
  })

  it('refuses a foreign or self-inconsistent root profile', () => {
    expect(allowed(doc(boundAttrs(), [schema.text('Body')],
      { wordStyles: STYLES, wordBodyTabDecimalProfile: { ...profile(), platform: 'darwin' } }))).toBe(false)
    expect(allowed(doc(boundAttrs(), [schema.text('Body')],
      { wordStyles: STYLES, wordBodyTabDecimalProfile: { ...profile('.'), profileId: 'system-regional:v1:win32:comma' } }))).toBe(false)
  })

  it('keeps the legacy decimal refusal for an unstyled paragraph with a direct decimal stop', () => {
    const direct = { wordParagraphFormat: { version: 1, tabs: [decimalStop] } }
    expect(allowed(doc(direct))).toBe(false)
  })

  it('keeps the legacy LEFT/RIGHT/CENTER behavior untouched', () => {
    const left = { wordParagraphFormat: { version: 1, tabs: [{ position: 1440, alignment: 'left' }] } }
    expect(allowed(doc({ wordStyleId: 'Normal', wordStyleDisplay: { version: 1, bodyTabs: bodyTabs() }, ...left }))).toBe(true)
  })
})
