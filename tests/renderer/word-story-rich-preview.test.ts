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
    expect(html).toContain(`<img alt="Logo &quot;x&quot;&gt;&lt;script&gt;" width="32" height="16" src="${PNG_URI}"/>`)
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
})
