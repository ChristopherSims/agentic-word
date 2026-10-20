// @vitest-environment jsdom
import { describe, expect, it } from 'vitest'
import { renderWordStoryRichPreview } from '../../src/renderer/utils/word-story-rich-preview'

const paragraph = (attrs: Record<string, unknown>, content: Array<Record<string, unknown>>) =>
  ({ type: 'paragraph', attrs, content })
/** One text node carrying literal tab characters, exactly as the source runs do. */
const text = (value: string) => ({ type: 'text', text: value })
const tabs = (stops: Array<Record<string, unknown>>, extra: Record<string, unknown> = {}) =>
  ({ wordParagraphFormat: { version: 1, tabs: stops, ...extra } })
const render = (model: unknown) => renderWordStoryRichPreview(model, { media: {} })

describe('rich story preview: middle-dot tab leaders', () => {
  it.each(['left', 'right', 'center', 'decimal'] as const)('renders a middleDot leader on a %s stop', alignment => {
    const stops = alignment === 'left'
      ? [{ position: 1440, alignment, leader: 'middleDot' }, { position: 4320, alignment: 'left' }]
      : [{ position: 1440, alignment, leader: 'middleDot' }]
    const body = alignment === 'decimal' ? 'Price\t1.5' : alignment === 'left' ? 'A\tB\tC' : 'A\tB'
    const html = render({ type: 'doc', content: [paragraph(tabs(stops), [text(body)])] })
    expect(html).toContain('data-word-tab-leader="middleDot"')
    expect(html).toMatch(/data-word-tab-leader="middleDot"[^>]*>·{10,}<\/span>/)
    expect(html).toContain('data-word-tab-stops="96:' + alignment + ':middleDot')
  })

  it('mixes middleDot with dot, hyphen, underscore and leaderless stops in one line', () => {
    const html = render({ type: 'doc', content: [paragraph(tabs([
      { position: 1440, alignment: 'right', leader: 'middleDot' },
      { position: 2880, alignment: 'right', leader: 'dot' },
      { position: 4320, alignment: 'right', leader: 'hyphen' },
      { position: 5760, alignment: 'right', leader: 'underscore' },
      { position: 7200, alignment: 'right' }
    ]), [text('A\tB\tC\tD\tE\tF')])] })
    const leaders = Array.from(html.matchAll(/data-word-tab-leader="(\w+)"[^>]*>(.+?)<\/span>/g))
    expect(leaders.map(match => match[1])).toEqual(['middleDot', 'dot', 'hyphen', 'underscore'])
    expect(leaders[0][2]).toMatch(/^·+$/)
    expect(leaders[1][2]).toMatch(/^\.+$/)
    expect(leaders[2][2]).toMatch(/^-+$/)
    expect(leaders[3][2]).toMatch(/^_+$/)
    expect(html).toContain('data-word-tab-stops="96:right:middleDot,192:right:dot,288:right:hyphen,384:right:underscore,480:right"')
  })

  it('renders a middleDot leader beside a bar rule on the same line', () => {
    const html = render({ type: 'doc', content: [paragraph(tabs([
      { position: 720, alignment: 'bar' },
      { position: 2880, alignment: 'right', leader: 'middleDot' }
    ]), [text('A\tB')])] })
    expect(html).toContain('data-word-tab-bar="48"')
    expect(html).toContain('data-word-tab-leader="middleDot"')
  })

  it('renders a middleDot leader on a right-to-left indented line', () => {
    const html = render({ type: 'doc', content: [paragraph(
      tabs([{ position: 2880, alignment: 'right', leader: 'middleDot' }], { bidi: true, right: 480 }),
      [text('א\tב')])] })
    expect(html).toContain('data-word-tab-rtl="true"')
    expect(html).toContain('data-word-tab-leader="middleDot"')
    // The 480-twip (32px) block indent shifts the origin: the stop is consumed
    // at 192 - 32 = 160px relative to the indented line.
    expect(html).toContain('data-word-tab-stops="160:right:middleDot"')
  })

  it('renders middleDot leaders on every hard-broken line of one paragraph', () => {
    const html = render({ type: 'doc', content: [paragraph(
      tabs([{ position: 1440, alignment: 'right', leader: 'middleDot' }]),
      [text('A\tB'), { type: 'hardBreak' }, text('C\tD')])] })
    const lines = Array.from(html.matchAll(/class="word-story-tab-line"/g))
    const leaders = Array.from(html.matchAll(/data-word-tab-leader="middleDot"/g))
    expect(lines.length).toBe(2)
    expect(leaders.length).toBe(2)
  })

  it('renders a middleDot leader on a wrappable right-stop line', () => {
    const html = render({ type: 'doc', content: [paragraph(
      tabs([{ position: 4320, alignment: 'right', leader: 'middleDot' }]),
      [text('A\ta wrapped trailing segment with spaces')])] })
    expect(html).toContain('data-word-tab-leader="middleDot"')
    expect(html).toContain('data-word-tab-wrappable="true"')
  })

  it('never mutates the source model or inserts leader glyphs into the source text', () => {
    const model = { type: 'doc', content: [paragraph(
      tabs([{ position: 1440, alignment: 'right', leader: 'middleDot' }]), [text('Alpha\tBeta')])] }
    const before = JSON.stringify(model)
    const html = render(model)
    expect(JSON.stringify(model)).toBe(before)
    // Every U+00B7 in the output lives inside the single leader span; the tab
    // text spans keep exactly the source characters.
    const leader = html.match(/data-word-tab-leader="middleDot"[^>]*>(·+)<\/span>/)!
    expect(html.match(/·/g)!.length).toBe(leader[1].length)
    expect(html).toContain('data-word-tab-segment="0" data-word-tab-anchor="start" data-word-tab-stop="0" style="flex:0 0 auto">Alpha</span>')
    expect(html).toContain('>Beta</span>')
  })

  it('keeps the dot, hyphen and underscore leaders rendering as before', () => {
    for (const [leader, glyph] of [['dot', '\\.'], ['hyphen', '-'], ['underscore', '_']] as const) {
      const html = render({ type: 'doc', content: [paragraph(
        tabs([{ position: 1440, alignment: 'right', leader }]), [text('A\tB')])] })
      expect(html).toContain(`data-word-tab-leader="${leader}"`)
      expect(html).toMatch(new RegExp(`data-word-tab-leader="${leader}"[^>]*>${glyph}{10,}</span>`))
    }
  })

  it('still refuses unknown and heavy leaders', () => {
    for (const leader of ['wave', 'heavy', 'thick']) {
      expect(() => render({ type: 'doc', content: [paragraph(
        tabs([{ position: 1440, alignment: 'right', leader }]), [text('A\tB')])] }))
        .toThrow(/Invalid story paragraph formatting/)
    }
  })

  it('still refuses a clear stop without the inherited stop set', () => {
    expect(() => render({ type: 'doc', content: [paragraph(
      tabs([{ position: 1440, alignment: 'clear' }, { position: 2880, alignment: 'right', leader: 'middleDot' }]),
      [text('A\tB')])] })).toThrow(/Cleared Word story tab stop requires the inherited stop set/)
  })

  it('still refuses a middleDot leader without a bounded interval', () => {
    expect(() => render({ type: 'doc', content: [paragraph(
      tabs([{ position: 1440, alignment: 'left', leader: 'middleDot' }]), [text('A\tB')])] }))
      .toThrow(/without a bounded tab interval/)
  })

  it('plans against the resolved font size gate when a paragraph presentation is supplied', () => {
    const model = { type: 'doc', content: [paragraph(
      tabs([{ position: 1440, alignment: 'right', leader: 'middleDot' }]), [text('A\tB')])] }
    expect(() => renderWordStoryRichPreview(model, {
      media: {}, paragraphs: [{ style: { fontSizePx: 4 } }]
    })).toThrow(/require a resolved font size/)
    const html = renderWordStoryRichPreview(model, { media: {}, paragraphs: [{ style: { fontSizePx: 12 } }] })
    expect(html).toContain('data-word-tab-leader="middleDot"')
  })
})
