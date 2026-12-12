// @vitest-environment jsdom
import { describe, expect, it } from 'vitest'
import { renderWordStoryRichPreview } from '../../src/renderer/utils/word-story-rich-preview'
import {
  WORD_STORY_IMAGE_NODE, WORD_STORY_TABLE_CELL_NODE, WORD_STORY_TABLE_NODE, WORD_STORY_TABLE_ROW_NODE
} from '../../src/shared/word-story-rich'

const PNG_SHA = 'sha256:' + 'cd'.repeat(32)
const PNG_URI = 'data:image/png;base64,iVBORw0KGgo='
const GIF_SHA = 'sha256:' + 'ef'.repeat(32)

const media = { [PNG_SHA]: PNG_URI }

const paragraph = (attrs: Record<string, unknown>, content: Array<Record<string, unknown>>) =>
  ({ type: 'paragraph', attrs, content })

describe('rich story HTML preview', () => {
  it('renders paragraphs, marks, fields, images and tables with full escaping', () => {
    const model = { type: 'doc', content: [
      paragraph({ styleId: 'Heading1', textAlign: 'center' }, [
        { type: 'text', text: '<img src=x onerror=alert(1)> & "quoted"', marks: [{ type: 'bold' }] },
        { type: 'text', text: ' styled', marks: [
          { type: 'textStyle', attrs: { color: '#FF0000', fontSize: '12pt' } },
          { type: 'highlight', attrs: { color: 'yellow' } },
          { type: 'wordLanguage', attrs: { latin: 'en-US' } }
        ] },
        { type: 'wordField', attrs: { kind: 'page', cached: '7' } },
        { type: WORD_STORY_IMAGE_NODE, attrs: { checksum: PNG_SHA, mediaType: 'image/png', width: 32, height: 16,
          alt: 'Logo "x"><script>' } },
        { type: 'hardBreak' }
      ]),
      { type: WORD_STORY_TABLE_NODE, attrs: { styleId: 'TableGrid' }, content: [
        { type: WORD_STORY_TABLE_ROW_NODE, content: [
          { type: WORD_STORY_TABLE_CELL_NODE, content: [
            { type: 'paragraph', content: [{ type: 'text', text: '<b>not bold</b>' }] }] },
          { type: WORD_STORY_TABLE_CELL_NODE, content: [{ type: 'paragraph' }] }
        ] }
      ] }
    ] }
    const html = renderWordStoryRichPreview(model, {
      media, styles: { Heading1: { bold: true, color: '#112233', fontSizePx: 20 }, TableGrid: {} }
    })
    expect(html).toContain('<p style="font-weight:bold;color:#112233;font-size:20px;text-align:center" data-style="Heading1">')
    expect(html).toContain('&lt;img src=x onerror=alert(1)&gt; &amp; &quot;quoted&quot;')
    expect(html).not.toContain('<img src=x onerror')
    expect(html).toContain('color:#ff0000;font-size:16px')
    expect(html).toContain('background-color:yellow')
    expect(html).toContain('lang="en-US"')
    expect(html).toContain('<span class="word-story-field" data-kind="page">7</span>')
    expect(html).toContain(`<img alt="Logo &quot;x&quot;&gt;&lt;script&gt;" width="32" height="16" style="width:32px;height:16px;max-width:none" src="${PNG_URI}"/>`)
    expect(html).toContain('<br/>')
    expect(html).toContain('<table data-style="TableGrid"><tbody><tr>')
    expect(html).toContain('<td><p>&lt;b&gt;not bold&lt;/b&gt;</p></td>')
    expect(html).toContain('<td><p></p></td>')
  })

  it('renders list markers from resolved numbering with per-level counters', () => {
    const model = { type: 'doc', content: [
      paragraph({ wordNumbering: { numId: 1, ilvl: 0 } }, [{ type: 'text', text: 'First' }]),
      paragraph({ wordNumbering: { numId: 1, ilvl: 0 } }, [{ type: 'text', text: 'Second' }]),
      paragraph({ wordNumbering: { numId: 1, ilvl: 1 } }, [{ type: 'text', text: 'Nested' }])
    ] }
    const html = renderWordStoryRichPreview(model, {
      media, lists: { '1': { levels: [
        { numFmt: 'decimal', lvlText: '%1.' },
        { numFmt: 'lowerLetter', lvlText: '%2)' }
      ] } }
    })
    expect(html).toContain('<span class="word-story-list-marker">1.</span> First')
    expect(html).toContain('<span class="word-story-list-marker">2.</span> Second')
    expect(html).toContain('<span class="word-story-list-marker">a)</span> Nested')
    expect(html).toContain('margin-left:48px')
  })

  it('refuses missing resolutions and unsafe payloads instead of omitting them', () => {
    const imageModel = { type: 'doc', content: [
      paragraph({}, [{ type: WORD_STORY_IMAGE_NODE, attrs: { checksum: PNG_SHA, mediaType: 'image/png', width: 4, height: 4 } }])
    ] }
    // Missing media entry, wrong MIME, and non-data URIs all refuse.
    expect(() => renderWordStoryRichPreview(imageModel, { media: {} })).toThrow(/Missing media resolution/)
    expect(() => renderWordStoryRichPreview(imageModel, { media: { [PNG_SHA]: 'data:image/gif;base64,R0lG' } }))
      .toThrow(/not a matching raster data URI/)
    expect(() => renderWordStoryRichPreview(imageModel, { media: { [PNG_SHA]: 'https://evil/x.png' } }))
      .toThrow(/Invalid media resolution entry/)
    expect(() => renderWordStoryRichPreview(imageModel, { media: { 'raw-hex-no-prefix': PNG_URI } }))
      .toThrow(/Invalid media resolution entry/)
    // Missing style and list resolutions refuse.
    const styled = { type: 'doc', content: [paragraph({ styleId: 'Heading1' }, [{ type: 'text', text: 'x' }])] }
    expect(() => renderWordStoryRichPreview(styled, { media, styles: {} })).toThrow(/Missing style resolution/)
    const listed = { type: 'doc', content: [paragraph({ wordNumbering: { numId: 9, ilvl: 0 } }, [{ type: 'text', text: 'x' }])] }
    expect(() => renderWordStoryRichPreview(listed, { media })).toThrow(/Missing list resolution/)
    expect(() => renderWordStoryRichPreview(listed, { media, lists: { '9': { levels: [] } } }))
      .toThrow(/Missing list level/)
    // Unsupported style presentations and marks fail closed.
    expect(() => renderWordStoryRichPreview(styled, { media, styles: { Heading1: { color: 'red;behavior:url(x)' } } }))
      .toThrow(/Unsupported style color/)
    expect(() => renderWordStoryRichPreview({ type: 'doc', content: [
      paragraph({}, [{ type: 'text', text: 'x', marks: [{ type: 'highlight', attrs: { color: 'expression(alert(1))' } }] }])
    ] }, { media })).toThrow(/Unsupported highlight color/)
    // Invalid models refuse.
    expect(() => renderWordStoryRichPreview({ type: 'doc', content: [{ type: 'sdt' }] }, { media }))
      .toThrow(/Invalid rich Word story model/)
    expect(() => renderWordStoryRichPreview({ type: 'doc', content: [] }, null as never))
      .toThrow(/media resolution map is required/)
  })

  it('keeps style identity as data attributes when no presentation map is supplied', () => {
    const styled = { type: 'doc', content: [paragraph({ styleId: 'Heading1' }, [{ type: 'text', text: 'x' }])] }
    const html = renderWordStoryRichPreview(styled, { media })
    expect(html).toContain('data-style="Heading1"')
    expect(html).not.toContain('font-weight')
  })

  it('renders an empty story as an explicit blank paragraph', () => {
    expect(renderWordStoryRichPreview({ type: 'doc', content: [] }, { media }))
      .toBe('<div class="word-story-rich-preview"><p></p></div>')
  })

  it('rejects a mismatched image mediaType against the data URI', () => {
    const model = { type: 'doc', content: [
      paragraph({}, [{ type: WORD_STORY_IMAGE_NODE, attrs: { checksum: GIF_SHA, mediaType: 'image/gif', width: 1, height: 1 } }])
    ] }
    expect(() => renderWordStoryRichPreview(model, { media: { [GIF_SHA]: PNG_URI } }))
      .toThrow(/not a matching raster data URI/)
  })

  it('renders modeled tab characters as measured intervals anchored at their stops', () => {
    const tabs = { version: 1 as const, tabs: [
      { position: 720, alignment: 'left' as const },
      { position: 2160, alignment: 'center' as const },
      { position: 4320, alignment: 'right' as const }
    ] }
    const model = { type: 'doc', content: [paragraph({ wordParagraphFormat: tabs },
      [{ type: 'text', text: 'A\tB\tC\tD' }])] }
    const html = renderWordStoryRichPreview(model, { media })
    // Consumed stops: 720→48px left, 2160→144px center, 4320→288px right.
    expect(html).toContain('display:grid;grid-template-columns:48px 96px 144px auto;align-items:baseline;white-space:nowrap')
    expect(html).toContain('data-word-tab-stops="48:left,144:center,288:right"')
    // The declared placement count makes the measured gate refuse instead of
    // verifying nothing when the markup contract drifts.
    expect(html).toContain('data-word-tab-spans="4"')
    expect(html).toContain('data-word-tab-cell="0" data-word-tab-start="0" data-word-tab-end="48"')
    expect(html).toContain('data-word-tab-cell="1" data-word-tab-start="48" data-word-tab-end="144"')
    expect(html).toContain('data-word-tab-cell="2" data-word-tab-start="144" data-word-tab-end="288"')
    expect(html).toContain('data-word-tab-cell="3" data-word-tab-start="288"')
    expect(html).toContain('data-word-tab-anchor="start" data-word-tab-stop="0" style="flex:0 0 auto">')
    expect(html).toContain('data-word-tab-anchor="start" data-word-tab-stop="48" style="flex:0 0 auto">')
    expect(html).toContain('data-word-tab-anchor="center" data-word-tab-stop="144"' +
      ' style="flex:0 0 auto;margin-inline-start:auto;transform:translateX(50%)"')
    expect(html).toContain('data-word-tab-anchor="end" data-word-tab-stop="288" style="flex:0 0 auto;margin-inline-start:auto"')
    // No tab character means no measured layout at all.
    expect(renderWordStoryRichPreview({ type: 'doc', content: [paragraph({ wordParagraphFormat: tabs },
      [{ type: 'text', text: 'Plain' }])] }, { media })).not.toContain('data-word-tab-stops')
  })

  it('clips a modeled leader into the exact gap before a right-aligned stop', () => {
    const model = { type: 'doc', content: [paragraph({ wordParagraphFormat: { version: 1, tabs: [
      { position: 1440, alignment: 'right', leader: 'dot' }
    ] } }, [{ type: 'text', text: 'Total\t1.25' }])] }
    const html = renderWordStoryRichPreview(model, { media })
    expect(html).toContain('data-word-tab-stops="96:right:dot"')
    expect(html).toContain('data-word-tab-spans="2"')
    expect(html).toContain('data-word-tab-cell="0" data-word-tab-start="0" data-word-tab-end="96"')
    // The leader run covers the widest bounded gap and is clipped by overflow.
    expect(html).toMatch(/data-word-tab-leader="dot" style="flex:1 1 auto;min-width:0;overflow:hidden;white-space:nowrap">\.{50,}<\/span><span class="word-story-tab-text" data-word-tab-segment="1" data-word-tab-anchor="end"/)
    expect(html).toContain('data-word-tab-anchor="start" data-word-tab-stop="0" style="flex:0 0 auto">')
  })

  it('splits a decimal-aligned segment at its separator and refuses ambiguous tabs', () => {
    const decimal = { version: 1 as const, tabs: [{ position: 1440, alignment: 'decimal' as const }] }
    const model = { type: 'doc', content: [paragraph({ wordParagraphFormat: decimal },
      [{ type: 'text', text: 'Total\t1.25' }])] }
    const html = renderWordStoryRichPreview(model, { media })
    expect(html).toContain('data-word-tab-anchor="decimal-head" data-word-tab-stop="96"')
    expect(html).toContain('data-word-tab-anchor="decimal-tail" data-word-tab-stop="96" style="flex:0 0 auto">')
    expect(html).toContain('>1</span>')
    expect(html).toContain('>.25</span>')
    const at = (format: Record<string, unknown>, text: string) =>
      ({ type: 'doc', content: [paragraph({ wordParagraphFormat: { version: 1, ...format } }, [{ type: 'text', text }])] })
    // A bar stop renders as a deterministic 1px rule at its modeled position
    // without consuming a tab character.
    const barred = renderWordStoryRichPreview(at({ tabs: [{ position: 720, alignment: 'bar' },
      { position: 2880, alignment: 'right' }] }, 'A\tB'), { media })
    expect(barred).toContain('data-word-tab-bars="48"')
    expect(barred).toContain('data-word-tab-bar="48" style="position:absolute;left:48px;top:0;bottom:0;width:1px')
    expect(barred).toContain('data-word-tab-stops="192:right"')
    // A clear stop needs the inherited stop set the bare model does not carry.
    expect(() => renderWordStoryRichPreview(at({ tabs: [{ position: 720, alignment: 'clear' }] }, 'A\tB'), { media }))
      .toThrow(/inherited stop set/)
    // Tabs past the modeled stops advance by the default tab interval.
    const overflow = renderWordStoryRichPreview(at({ tabs: [{ position: 720, alignment: 'left' }] }, 'A\tB\tC'), { media })
    expect(overflow).toContain('data-word-tab-stops="48:left,96:left"')
    expect(overflow).toContain('data-word-tab-default-interval="48"')
    const customInterval = renderWordStoryRichPreview(at({ tabs: [{ position: 720, alignment: 'left' }] }, 'A\tB\tC'),
      { media, defaultTabStopTwips: 1440 })
    expect(customInterval).toContain('data-word-tab-stops="48:left,96:left"')
    expect(customInterval).toContain('data-word-tab-default-interval="96"')
    expect(() => renderWordStoryRichPreview(at({ tabs: [{ position: 720, alignment: 'left', leader: 'dot' }] }, 'A\tB'), { media }))
      .toThrow(/without a bounded tab interval/)
    expect(() => renderWordStoryRichPreview(at({ tabs: [{ position: 720, alignment: 'decimal' }] }, 'A\t1.2.3'), { media }))
      .toThrow(/exactly one decimal separator/)
    expect(() => renderWordStoryRichPreview(at({ tabs: [{ position: 720, alignment: 'decimal' }] }, 'A\tB'), { media }))
      .toThrow(/exactly one decimal separator/)
    // Indents, right-to-left direction and non-left alignment compose with the
    // measured geometry: the stops stay absolute from the leading content
    // edge, the indents move the block and the first line only.
    const rtl = renderWordStoryRichPreview(at({ tabs: [{ position: 720, alignment: 'left' },
      { position: 2880, alignment: 'center' }], bidi: true, left: 360, firstLine: 240 }, 'A\tB\tC'), { media })
    expect(rtl).toContain('direction:rtl')
    expect(rtl).toContain('data-word-tab-rtl="true"')
    expect(rtl).toContain('margin-left:24px')
    expect(rtl).toContain('margin-inline-start:16px')
    expect(rtl).toContain('transform:translateX(-50%)')
    const centered = renderWordStoryRichPreview({ type: 'doc', content: [paragraph({ textAlign: 'center',
      wordParagraphFormat: { version: 1, tabs: [{ position: 720, alignment: 'left' }] } }, [{ type: 'text', text: 'A\tB' }])] }, { media })
    expect(centered).toContain('align-items:center')
    const righted = renderWordStoryRichPreview({ type: 'doc', content: [paragraph({ textAlign: 'right',
      wordParagraphFormat: { version: 1, tabs: [{ position: 720, alignment: 'left' }] } }, [{ type: 'text', text: 'A\tB' }])] }, { media })
    expect(righted).toContain('align-items:flex-end')
    // Justified tabbed paragraphs change inter-word spacing this renderer does
    // not measure, so they still refuse.
    const justified = { type: 'doc', content: [paragraph({ textAlign: 'justify',
      wordParagraphFormat: { version: 1, tabs: [{ position: 720, alignment: 'left' }] } }, [{ type: 'text', text: 'A\tB' }])] }
    expect(() => renderWordStoryRichPreview(justified, { media })).toThrow(/measured justification/)
    const listed = { type: 'doc', content: [paragraph({ wordNumbering: { numId: 1, ilvl: 0 },
      wordParagraphFormat: { version: 1, tabs: [{ position: 720, alignment: 'left' }] } }, [{ type: 'text', text: 'A\tB' }])] }
    expect(() => renderWordStoryRichPreview(listed, { media, lists: { '1': { levels: [{ numFmt: 'decimal', lvlText: '%1.' }] } } }))
      .toThrow(/require measured marker geometry/)
    // Hard line breaks split the paragraph into measured lines, each restarting
    // the tab stop sequence at its own leading edge.
    const broken = renderWordStoryRichPreview({ type: 'doc', content: [paragraph({
      wordParagraphFormat: { version: 1, tabs: [{ position: 720, alignment: 'left' }] } },
      [{ type: 'text', text: 'A' }, { type: 'hardBreak' }, { type: 'text', text: 'B\tC' }])] }, { media })
    expect(broken.match(/data-word-tab-stops="48:left"/g)).toHaveLength(1)
    const rendered = new DOMParser().parseFromString(broken, 'text/html')
    const lines = rendered.querySelector('p')!.children
    expect(lines).toHaveLength(2)
    expect(lines[0].textContent).toBe('A')
    expect(lines[1].classList.contains('word-story-tab-line')).toBe(true)
    expect(broken).toContain('data-word-tab-anchor="start" data-word-tab-stop="48"')
    const hanging = renderWordStoryRichPreview({ type: 'doc', content: [paragraph({
      wordParagraphFormat: { version: 1, hanging: 360, tabs: [{ position: 720, alignment: 'left' }] } },
      [{ type: 'text', text: 'A\tB' }, { type: 'hardBreak' }, { type: 'text', text: 'C\tD' }])] }, { media })
    // A hanging indent is a NEGATIVE first-line offset from the block indent:
    // the first line's origin sits 24px before it and the following line stays
    // at the block indent, so the first line's consumed stop re-expresses as
    // 720-(-360)=72px while the second line keeps 48px. Both land on the same
    // absolute stop (72px from a line shifted -24px, 48px from an unshifted
    // one).
    expect(hanging).toContain('margin-left:-24px')
    expect(hanging).toContain('data-word-tab-stops="72:left"')
    expect(hanging).toContain('data-word-tab-stops="48:left"')
    expect(hanging).toContain('margin-inline-start:24px')
    expect(hanging.match(/word-story-tab-line/g)).toHaveLength(2)
    const cached = { type: 'doc', content: [paragraph({ wordParagraphFormat: { version: 1, tabs: [{ position: 720, alignment: 'left' }] } },
      [{ type: 'wordField', attrs: { kind: 'toc', cached: 'Entry\t7' } }])] }
    // A cached field result may carry tab characters (Word writes them for TOC
    // entries): they split the paragraph at the modeled stops like run tabs.
    const cachedHtml = renderWordStoryRichPreview(cached, { media })
    expect(cachedHtml).toContain('data-word-tab-stops="48:left"')
    // A default-tab TOC cache (no modeled stops) renders through the default
    // tab interval, and honors the package interval when the caller knows it.
    const defaultTabbed = { type: 'doc', content: [paragraph({}, [
      { type: 'wordField', attrs: { kind: 'toc', cached: 'Entry\t7' } }])] }
    expect(renderWordStoryRichPreview(defaultTabbed, { media }))
      .toContain('data-word-tab-stops="48:left" data-word-tab-spans="2" data-word-tab-default-interval="48"')
    expect(renderWordStoryRichPreview(defaultTabbed, { media, defaultTabStopTwips: 1440 }))
      .toContain('data-word-tab-stops="96:left"')
    expect(cachedHtml).toContain('<span class="word-story-field" data-kind="toc">Entry</span>')
    expect(cachedHtml).toContain('<span class="word-story-field" data-kind="toc">7</span>')
    expect(cachedHtml).toContain('data-word-tab-anchor="start" data-word-tab-stop="48"')
    // The field's display text is not plain text, so decimal alignment refuses.
    const cachedDecimal = { type: 'doc', content: [paragraph({ wordParagraphFormat: { version: 1, tabs: [{ position: 720, alignment: 'decimal' }] } },
      [{ type: 'wordField', attrs: { kind: 'toc', cached: 'Entry\t7' } }])] }
    expect(() => renderWordStoryRichPreview(cachedDecimal, { media }))
      .toThrow(/decimal tab alignment requires plain text/)
    const imaged = { type: 'doc', content: [paragraph({ wordParagraphFormat: { version: 1, tabs: [{ position: 720, alignment: 'decimal' }] } },
      [{ type: 'text', text: 'A\t' }, { type: WORD_STORY_IMAGE_NODE, attrs: { checksum: PNG_SHA, mediaType: 'image/png', width: 4, height: 4 } },
        { type: 'text', text: 'B' }])] }
    expect(() => renderWordStoryRichPreview(imaged, { media })).toThrow(/decimal tab alignment requires plain text/)
    // A leader needs a resolved font size whose glyph advance proves coverage.
    const small = { type: 'doc', content: [paragraph({ wordParagraphFormat: { version: 1, tabs: [
      { position: 1440, alignment: 'right', leader: 'dot' }
    ] } }, [{ type: 'text', text: 'A\t1' }])] }
    const runs = (size: number) => ['A', '\t', '1'].map(text => ({ text, style: { fontSizePx: size } }))
    expect(() => renderWordStoryRichPreview(small, { media, paragraphs: [{ style: { fontSizePx: 4 }, runs: runs(4) }] }))
      .toThrow(/require a resolved font size/)
    expect(renderWordStoryRichPreview(small, { media, paragraphs: [{ style: { fontSizePx: 14 }, runs: runs(14) }] }))
      .toContain('data-word-tab-leader="dot"')
    // Multi-word tab segments emit soft-wrapping styles and data-word-tab-wrappable
    // while keeping short single-token segments non-wrapping.
    const wrappable = renderWordStoryRichPreview({ type: 'doc', content: [paragraph({
      wordParagraphFormat: { version: 1, tabs: [{ position: 1440, alignment: 'left' }] } },
      [{ type: 'text', text: 'Key\tWrapped multi word description that soft wraps in its tab column' }])] }, { media })
    expect(wrappable).toContain('grid-template-columns:96px minmax(0,auto)')
    expect(wrappable).toContain('data-word-tab-wrappable="true"')
    expect(wrappable).toContain('white-space:pre-wrap;overflow-wrap:break-word')
    expect(wrappable).toContain('max-width:100%')
  })

  it('places hanging-indented tab origins at the outdented first line (LTR and RTL)', () => {
    const model = (format: Record<string, unknown>) => ({ type: 'doc', content: [paragraph({
      wordParagraphFormat: { version: 1, tabs: [{ position: 1080, alignment: 'left' }], ...format } },
      [{ type: 'text', text: 'A\tB' }, { type: 'hardBreak' }, { type: 'text', text: 'C\tD' }])] })
    // Word: left 720 with hanging 360 puts the first line at 360 twips and the
    // second at 720 - never the other way round (720 then 1080).
    const ltr = renderWordStoryRichPreview(model({ left: 720, hanging: 360 }), { media })
    // The paragraph box starts at the outdented first line (24px), so the fit
    // gate measures every line inside the box the page actually prints.
    expect(ltr).toContain('margin-left:24px')
    // First line origin 360: stop 1080 re-expresses as 720tw = 48px.
    expect(ltr).toContain('data-word-tab-stops="48:left"')
    // Second line origin 720: stop 1080 re-expresses as 360tw = 24px and the
    // line starts 24px into the paragraph box.
    expect(ltr).toContain('data-word-tab-stops="24:left"')
    expect(ltr).toContain('margin-inline-start:24px')
    expect(ltr.match(/word-story-tab-line/g)).toHaveLength(2)
    // Right-to-left stories mirror the block indent: `right` is the start-side
    // indent and the same signed first-line offset applies.
    const rtl = renderWordStoryRichPreview(model({ right: 720, hanging: 360, bidi: true }), { media })
    expect(rtl).toContain('data-word-tab-rtl="true"')
    expect(rtl).toContain('margin-right:24px')
    expect(rtl).not.toContain('margin-left:24px')
    expect(rtl).toContain('data-word-tab-stops="48:left"')
    expect(rtl).toContain('data-word-tab-stops="24:left"')
    expect(rtl.match(/margin-inline-start:24px/g)).toHaveLength(1)
    // A positive first-line offset is unchanged and needs no outdent.
    const first = renderWordStoryRichPreview(model({ left: 720, firstLine: 360 }), { media })
    expect(first).not.toContain('margin-left:24px')
    expect(first).toContain('margin-left:48px')
    expect(first).toContain('margin-inline-start:24px')
    expect(first).not.toContain('margin-inline-start:-')
  })
})
