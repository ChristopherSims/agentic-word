import { describe, expect, it } from 'vitest'
import { getSchema, Node } from '@tiptap/core'
import StarterKit from '../../src/shared/editor-starter-kit'
import TextAlign from '@tiptap/extension-text-align'
import { TextSelection } from '@tiptap/pm/state'
import { WordSourceReferences } from '../../src/shared/word-fidelity'
import { canAuthorNativeBodyTab } from '../../src/renderer/utils/native-body-tab-authoring'

// Policy tests only; canonical parsing/commands are covered by the schema worker.
const tab = Node.create({ name: 'wordTab', group: 'inline', inline: true, atom: true })
const object = Node.create({ name: 'otherInline', group: 'inline', inline: true, atom: true })
const schema = getSchema([StarterKit, TextAlign.configure({ types: ['paragraph', 'heading'] }), WordSourceReferences, tab, object])
const stops = [{ position: 1440, alignment: 'left' }, { position: 2880, alignment: 'left' }]
const CHECKSUM = 'sha256:' + 'a'.repeat(64)
const STALE_CHECKSUM = 'sha256:' + 'b'.repeat(64)
const STYLES = { version: 1, checksum: CHECKSUM, defaultParagraphStyleId: null, defaultCharacterStyleId: null, styles: [] }
const bodyTabs = (overrides: Record<string, unknown> = {}) => ({
  version: 1, stylesChecksum: CHECKSUM, paragraphStyleId: 'Normal',
  inheritedStops: [{ position: 1440, alignment: 'left' }, { position: 2880, alignment: 'left' }],
  ...overrides
})
const display = (bodyTabsValue: unknown) => ({ version: 1, bodyTabs: bodyTabsValue })
function doc(attrs: Record<string, unknown> = {}, children = [schema.text('Body')], root = {}) {
  return schema.nodes.doc.create(root, schema.nodes.paragraph.create({
    wordParagraphFormat: { version: 1, tabs: stops }, ...attrs
  }, children))
}
const allowed = (model = doc(), from = 2, to = from) => canAuthorNativeBodyTab(TextSelection.create(model, from, to))

describe('bounded native body-tab authoring policy', () => {
  it('budgets inherited insertion using remaining targets, not clear definitions', () => {
    const attrs = { wordStyleId: 'Normal', wordStyleDisplay: display(bodyTabs()),
      wordParagraphFormat: { version: 1, tabs: [{ position: 1440, alignment: 'clear' }] } }
    expect(allowed(doc(attrs, undefined, { wordStyles: STYLES }))).toBe(true)
    const used = doc(attrs, [schema.text('A'), schema.nodes.wordTab.create(), schema.text('B')], { wordStyles: STYLES })
    expect(allowed(used, used.content.size - 1)).toBe(false)
    expect(allowed(used, 2, 3)).toBe(true)
    expect(allowed(doc({ ...attrs, wordParagraphFormat: { version: 1, tabs: [
      { position: 1440, alignment: 'clear' }, { position: 2880, alignment: 'clear' }
    ] } }, undefined, { wordStyles: STYLES }))).toBe(false)
  })
  it('allows explicit left stops without guessing inherited or default stops', () => {
    expect(allowed()).toBe(true)
    expect(allowed(doc({ wordParagraphFormat: null }))).toBe(false)
    expect(allowed(doc({ wordParagraphFormat: { version: 1 } }))).toBe(false)
  })

  it.each([
    { alignment: 'decimal', position: 1440 },
    { alignment: 'bar', position: 1440 },
    { alignment: 'clear', position: 1440 },
    { alignment: 'left', position: 1440, leader: 'unproven' },
    { alignment: 'left', position: 1440, leader: 'wave' },
    { alignment: 'left', position: 0 }
  ])('refuses unsupported explicit stops %o', stop => {
    expect(allowed(doc({ wordParagraphFormat: { version: 1, tabs: [stop] } }))).toBe(false)
  })

  it.each(['dot', 'none', 'hyphen', 'middleDot'])('allows an explicit %s leader on left stops', leader => {
    expect(allowed(doc({ wordParagraphFormat: { version: 1, tabs: [{ position: 1440, alignment: 'left', leader }] } }))).toBe(true)
    expect(allowed(doc({ wordParagraphFormat: {
      version: 1, tabs: [stops[0], { position: 2880, alignment: 'left', leader }]
    } }))).toBe(true)
  })

  it('allows uniformly center-aligned explicit stops like left/right', () => {
    expect(allowed(doc({ wordParagraphFormat: { version: 1, tabs: [{ position: 1440, alignment: 'center' }] } }))).toBe(true)
  })

  it('refuses duplicate or out-of-order positions', () => {
    expect(allowed(doc({ wordParagraphFormat: { version: 1, tabs: [stops[1], stops[0]] } }))).toBe(false)
    expect(allowed(doc({ wordParagraphFormat: { version: 1, tabs: [stops[0], stops[0]] } }))).toBe(false)
  })

  it.each(['center', 'right', 'justify'])('does not offer unproven paragraph alignment: %s', textAlign => {
    expect(allowed(doc({ textAlign }))).toBe(false)
  })

  it('bounds resulting tabs while allowing replacement of an existing atom', () => {
    const model = doc({}, [schema.text('A'), schema.nodes.wordTab.create(), schema.text('B'), schema.nodes.wordTab.create()])
    expect(allowed(model)).toBe(false)
    expect(allowed(model, 2, 3)).toBe(true)
  })

  it('does not trust unresolved styles before the source has proven a tab paragraph', () => {
    expect(allowed(doc({}, undefined, { wordStyles: {} }))).toBe(false)
    expect(allowed(doc({ wordStyleId: 'Normal' }))).toBe(false)
    expect(allowed(doc({}, [schema.text('A'), schema.nodes.wordTab.create()], { wordStyles: {} }))).toBe(true)
  })

  it.each([{ bidi: true }, { left: 720 }, { firstLine: 360 }, { hanging: 360 }, { right: 720 }])(
    'refuses unmodeled paragraph placement %o', flags => {
      expect(allowed(doc({ wordParagraphFormat: { version: 1, tabs: stops, ...flags } }))).toBe(false)
    })

  it('refuses numbered, columned, nested and mixed-object paragraphs', () => {
    expect(allowed(doc({ wordNumberingLabel: '1.' }))).toBe(false)
    expect(allowed(doc({}, undefined, { wordSections: { sections: [{ columns: { count: 2 } }] } }))).toBe(false)
    expect(allowed(doc({}, [schema.text('A'), schema.nodes.otherInline.create()]))).toBe(false)
    const nested = schema.nodes.doc.create(null, schema.nodes.blockquote.create(null, doc().firstChild))
    expect(allowed(nested, 3)).toBe(false)
  })
})

describe('native body-tab authoring with style-inherited contexts', () => {
  const styled = (overrides: Record<string, unknown> = {}, children?: Parameters<typeof doc>[1], root: Record<string, unknown> = { wordStyles: STYLES }) =>
    doc({ wordStyleId: 'Normal', wordStyleDisplay: display(bodyTabs()), wordParagraphFormat: null, ...overrides }, children, root)

  it('allows a styled paragraph with a bound context and no existing atom', () => {
    expect(allowed(styled())).toBe(true)
  })

  it('allows a bound context alongside direct stops', () => {
    expect(allowed(styled({ wordParagraphFormat: { version: 1, tabs: stops } }))).toBe(true)
  })

  it('still refuses a styled paragraph without any context', () => {
    expect(allowed(doc({ wordStyleId: 'Normal' }, undefined, { wordStyles: STYLES }))).toBe(false)
    expect(allowed(doc({ wordStyleDisplay: { version: 1 } }, undefined, { wordStyles: STYLES }))).toBe(false)
  })

  it('refuses an invalid, stale or unbound context even for an atom-bearing paragraph', () => {
    // The legacy atom-bearing exception cannot rescue an unusable context.
    const atom = [schema.text('A'), schema.nodes.wordTab.create()]
    expect(allowed(styled({ wordStyleDisplay: display({ version: 3 }) }, atom))).toBe(false)
    expect(allowed(styled({ wordStyleDisplay: display(bodyTabs({ stylesChecksum: STALE_CHECKSUM })) }, atom))).toBe(false)
    expect(allowed(styled({}, atom, { wordStyles: null }))).toBe(false)
    expect(allowed(styled({ wordStyleId: 'Other' }, atom))).toBe(false)
  })

  it('keeps the legacy atom-bearing exception for a direct-only styled paragraph', () => {
    expect(allowed(doc({ wordStyleId: 'Normal' }, [schema.text('A'), schema.nodes.wordTab.create()], { wordStyles: STYLES })))
      .toBe(true)
  })

  it('drives the insertion budget from the effective (merged) stop count', () => {
    // Two inherited stops: two existing atoms leave no room for a third.
    expect(allowed(styled({}, [schema.text('A'), schema.nodes.wordTab.create(), schema.text('B'), schema.nodes.wordTab.create()])))
      .toBe(false)
    expect(allowed(styled({}, [schema.text('A'), schema.nodes.wordTab.create(), schema.text('B')]))).toBe(true)
  })

  it('caps the insertion budget at 32 effective stops', () => {
    const many = { position: 720, alignment: 'left' }
    const inherited = Array.from({ length: 40 }, (_, index) => ({ ...many, position: (index + 1) * 720 }))
    const withTabs = (count: number) => doc(
      { wordStyleId: 'Normal', wordStyleDisplay: display(bodyTabs({ inheritedStops: inherited })), wordParagraphFormat: null },
      Array.from({ length: count }, () => schema.nodes.wordTab.create()), { wordStyles: STYLES })
    expect(allowed(withTabs(32), 1, 1)).toBe(false)
    expect(allowed(withTabs(31), 1, 1)).toBe(true)
  })

  it('refuses an unsupported direct stop even with a bound context', () => {
    expect(allowed(styled({ wordParagraphFormat: { version: 1, tabs: [{ position: 1440, alignment: 'decimal' }] } })))
      .toBe(false)
  })

  it.each([{ bidi: true }, { left: 720 }, { hanging: 360 }])(
    'still refuses unmodeled placement %o with a bound context', flags => {
      expect(allowed(styled({ wordParagraphFormat: { version: 1, tabs: stops, ...flags } }))).toBe(false)
    })
})
