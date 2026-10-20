import { describe, expect, it } from 'vitest'
import { canonicalModelHTML } from '../../src/main/canonical-model'
import {
  assertCanonicalHistoryContent, canonicalizeStyleAttribute, isCanonicalHistoryContent
} from '../../src/main/canonical-history-content'

const blockId = (name: string): string => `block-${name}`

/** Minimal canonical documents whose projection carries CSS declaration text. */
const pageBreakModel = () => ({
  type: 'doc',
  content: [
    { type: 'paragraph', attrs: { blockId: blockId('before') }, content: [{ type: 'text', text: 'Before' }] },
    { type: 'pageBreak', attrs: { blockId: blockId('break'), wordBlock: 1 } },
    { type: 'paragraph', attrs: { blockId: blockId('after') }, content: [{ type: 'text', text: 'After' }] }
  ]
})

const styleDisplayModel = () => ({
  type: 'doc',
  content: [{
    type: 'paragraph',
    attrs: { blockId: blockId('display'), wordStyleDisplay: { version: 1, color: '00AA00' } },
    content: [{ type: 'text', text: 'Inherited style' }]
  }]
})

const runStyleModel = () => ({
  type: 'doc',
  content: [{
    type: 'paragraph',
    attrs: { blockId: blockId('runs') },
    content: [{
      type: 'text', text: 'Calibri run',
      marks: [{ type: 'textStyle', attrs: { fontFamily: "'Calibri'", fontSize: '11pt' } }]
    }]
  }]
})

/** Paragraph format: a complete margin longhand set plus a non-terminating line height. */
const paragraphFormatModel = () => ({
  type: 'doc',
  content: [{
    type: 'paragraph',
    attrs: {
      blockId: blockId('format'),
      wordParagraphFormat: { version: 1, before: 250, after: 0, left: 220, right: 0, line: 280, lineRule: 'auto' }
    },
    content: [{ type: 'text', text: 'Formatted' }]
  }]
})

/** Paragraph format with an incomplete margin set, which the CSSOM keeps as longhands. */
const partialParagraphFormatModel = () => ({
  type: 'doc',
  content: [{
    type: 'paragraph',
    attrs: { blockId: blockId('partial'), wordParagraphFormat: { version: 1, before: 250, left: 220 } },
    content: [{ type: 'text', text: 'Partial' }]
  }]
})

/** Authored drawing effects, the only projection source of a `filter` declaration. */
const effectsModel = () => ({
  type: 'doc',
  content: [{
    type: 'paragraph',
    attrs: { blockId: blockId('image') },
    content: [{
      type: 'anchoredImage',
      attrs: {
        src: 'data:image/png;base64,AAAA', alt: null, title: null, width: 40, height: 30,
        wordEffects: { version: 1, glow: { radiusEmu: 63500, color: { hex: 'FFD700', alpha: 100000 } } }
      }
    }]
  }]
})

describe('canonical history content boundary', () => {
  it('keeps style-like prose and quoted font contents exact', () => {
    const model = { type: 'doc', content: [{ type: 'paragraph', content: [
      { type: 'text', text: 'Example style="color:#fff"' }
    ] }] }
    const projection = canonicalModelHTML(model)
    expect(isCanonicalHistoryContent(model, projection.replace('#fff', 'rgb(255,255,255)'))).toBe(false)
    expect(canonicalizeStyleAttribute("font-family:'A  B'"))
      .not.toBe(canonicalizeStyleAttribute("font-family:'A B'"))
    expect(canonicalizeStyleAttribute("font-family:'#fff'"))
      .not.toBe(canonicalizeStyleAttribute("font-family:'rgb(255,255,255)'"))
    expect(canonicalizeStyleAttribute('background:url(#fff)'))
      .not.toBe(canonicalizeStyleAttribute('background:url(rgb(255,255,255))'))
    expect(canonicalizeStyleAttribute('--Color:red')).not.toBe(canonicalizeStyleAttribute('--color:red'))
  })
  it('accepts the exact canonical projection', () => {
    for (const model of [pageBreakModel(), styleDisplayModel(), runStyleModel()]) {
      const projection = canonicalModelHTML(model)
      expect(isCanonicalHistoryContent(model, projection)).toBe(true)
      expect(() => assertCanonicalHistoryContent(model, projection)).not.toThrow()
    }
  })

  it('accepts the DOM serialization the renderer produces for the same model', () => {
    // Observed browser CSSOM normalization for the combined note/field workflow:
    // a trailing `;` and `prop: value` spacing for page breaks, hex colors as
    // `rgb(r, g, b)`, and single-quoted CSS strings as escaped double quotes.
    const pageBreak = canonicalModelHTML(pageBreakModel())
    expect(pageBreak).toContain('style="page-break-after: always"')
    const pageBreakDom = pageBreak.replace('style="page-break-after: always"', 'style="page-break-after: always;"')
    expect(pageBreakDom).not.toBe(pageBreak)
    expect(isCanonicalHistoryContent(pageBreakModel(), pageBreakDom)).toBe(true)

    const display = canonicalModelHTML(styleDisplayModel())
    expect(display).toContain('style="color:#00aa00"')
    const displayDom = display.replace('style="color:#00aa00"', 'style="color: rgb(0, 170, 0);"')
    expect(displayDom).not.toBe(display)
    expect(isCanonicalHistoryContent(styleDisplayModel(), displayDom)).toBe(true)

    const runs = canonicalModelHTML(runStyleModel())
    expect(runs).toContain('style="font-family: \'Calibri\'; font-size: 11pt"')
    const runsDom = runs.replace('style="font-family: \'Calibri\'; font-size: 11pt"',
      'style="font-family: &quot;Calibri&quot;; font-size: 11pt;"')
    expect(runsDom).not.toBe(runs)
    expect(isCanonicalHistoryContent(runStyleModel(), runsDom)).toBe(true)
  })

  it('normalizes CSS declaration text the way the CSSOM does', () => {
    const pairs: Array<[string, string]> = [
      ['page-break-after: always', 'page-break-after: always;'],
      ['color:#00aa00', 'color: rgb(0, 170, 0);'],
      ["font-family:'Calibri';font-size:11pt", 'font-family: &quot;Calibri&quot;; font-size: 11pt;'],
      ['filter:drop-shadow(0px 0px 2.5px rgba(255,215,0,1))', 'filter: drop-shadow(0px 0px 2.5px rgba(255, 215, 0, 1));'],
      ['font-weight:bold; color: #0a0', 'font-weight: bold; color: rgb(0, 170, 0);'],
      // A `;` inside a function and a `,` inside a quoted string are not separators.
      ['background:url(data:image/png;base64,AAA)', 'background: url(data:image/png;base64,AAA);'],
      ["font-family:'Times, New Roman'", 'font-family: &quot;Times, New Roman&quot;;']
    ]
    for (const [authored, browser] of pairs) {
      expect(canonicalizeStyleAttribute(authored)).toBe(canonicalizeStyleAttribute(browser))
    }
  })

  it('rejects text, attribute, structure and declaration drift', () => {
    const model = pageBreakModel()
    const projection = canonicalModelHTML(model)
    const cases: Array<[string, string]> = [
      ['changed text', projection.replace('Before', 'After')],
      ['changed attribute', projection.replace('block-break', 'block-other')],
      ['removed node', projection.replace(/<div[^>]*>--- Page Break ---<\/div>/, '')],
      ['added node', `${projection}<p>Extra</p>`],
      ['added declaration', projection.replace('style="page-break-after: always"', 'style="page-break-after: always; font-weight: bold"')],
      ['removed declaration', projection.replace('style="page-break-after: always"', 'style=""')],
      ['changed declaration value', projection.replace('page-break-after: always', 'page-break-after: auto')],
      ['moved style to another element', projection.replace('<div data-block-id="block-break"',
        '<div data-block-id="block-break" data-extra="1"').replace('style="page-break-after: always"', '')]
    ]
    for (const [name, content] of cases) {
      expect(content, name).not.toBe(projection)
      expect(isCanonicalHistoryContent(model, content), name).toBe(false)
    }
    expect(() => assertCanonicalHistoryContent(model, 'not the projection'))
      .toThrow('Canonical version snapshot does not match the editor content')
  })

  it('rejects reordered CSS declarations', () => {
    const model = runStyleModel()
    const projection = canonicalModelHTML(model)
    const reordered = projection.replace('style="font-family: \'Calibri\'; font-size: 11pt"',
      'style="font-size: 11pt; font-family: \'Calibri\'"')
    expect(reordered).not.toBe(projection)
    expect(isCanonicalHistoryContent(model, reordered)).toBe(false)
  })

  it('rejects a semantically different color that normalizes differently', () => {
    const model = styleDisplayModel()
    const projection = canonicalModelHTML(model)
    const drifted = projection.replace('style="color:#00aa00"', 'style="color: rgb(0, 170, 1);"')
    expect(drifted).not.toBe(projection)
    expect(isCanonicalHistoryContent(model, drifted)).toBe(false)
  })

  it('rejects non-string content and keeps canonical model validation fail-closed', () => {
    const model = pageBreakModel()
    for (const content of [undefined, null, 42, { content: 'x' }, ['<p>x</p>']]) {
      expect(isCanonicalHistoryContent(model, content)).toBe(false)
    }
    expect(() => isCanonicalHistoryContent({ type: 'doc', content: [{ type: 'futureNode' }] }, '<p>x</p>'))
      .toThrow('Unsupported canonical node type')
    expect(() => assertCanonicalHistoryContent({ type: 'doc', content: [{ type: 'futureNode' }] }, '<p>x</p>'))
      .toThrow('Unsupported canonical node type')
  })

  it('supports the version and stash boundary messages', () => {
    const model = pageBreakModel()
    const projection = canonicalModelHTML(model)
    expect(() => assertCanonicalHistoryContent(model, projection)).not.toThrow()
    expect(() => assertCanonicalHistoryContent(model, `${projection} `))
      .toThrow('Canonical version snapshot does not match the editor content')
    expect(() => assertCanonicalHistoryContent(model, `${projection} `, 'Canonical stash does not match the editor content'))
      .toThrow('Canonical stash does not match the editor content')
  })

  it('ignores attribute names that merely end in "style"', () => {
    const model = {
      type: 'doc',
      content: [{
        type: 'paragraph',
        attrs: { blockId: blockId('styled'), wordStyleDisplay: { version: 1, color: '00AA00' } },
        content: [{ type: 'text', text: 'Styled' }]
      }]
    }
    const projection = canonicalModelHTML(model)
    expect(projection).toContain('data-word-style-display')
    expect(isCanonicalHistoryContent(model, projection)).toBe(true)
    // A different style display is still a different document.
    const drifted = projection.replace('style="color:#00aa00"', 'style="color: rgb(1, 2, 3);"')
    expect(isCanonicalHistoryContent(model, drifted)).toBe(false)
  })

  it('accepts the CSSOM placement of the style attribute inside its tag', () => {
    const model = pageBreakModel()
    const projection = canonicalModelHTML(model)
    const authored = '<div data-block-id="block-break" data-word-block="1" data-page-break="true" style="page-break-after: always" contenteditable="false">'
    expect(projection).toContain(authored)
    // Chromium materializes a CSSOM-authored style attribute after every
    // attribute already on the element (verified against a real Chromium probe).
    const dom = projection.replace(authored,
      '<div data-block-id="block-break" data-word-block="1" data-page-break="true" contenteditable="false" style="break-after: page;">')
    expect(dom).not.toBe(projection)
    expect(isCanonicalHistoryContent(model, dom)).toBe(true)
    // Attribute order outside the style attribute stays exact.
    const reordered = projection.replace(authored,
      '<div data-word-block="1" data-block-id="block-break" data-page-break="true" style="page-break-after: always" contenteditable="false">')
    expect(reordered).not.toBe(projection)
    expect(isCanonicalHistoryContent(model, reordered)).toBe(false)
    // A style attribute that moves to another element is still a different document.
    const misplaced = projection
      .replace(authored, '<div data-block-id="block-break" data-word-block="1" data-page-break="true" contenteditable="false">')
      .replace('<p data-block-id="block-before">', '<p data-block-id="block-before" style="page-break-after: always">')
    expect(misplaced).not.toBe(projection)
    expect(isCanonicalHistoryContent(model, misplaced)).toBe(false)
  })

  it('matches the CSSOM box shorthand collapse', () => {
    const model = paragraphFormatModel()
    const projection = canonicalModelHTML(model)
    const authored = 'style="margin-top:12.5pt;margin-bottom:0pt;margin-left:11pt;margin-right:0pt;line-height:1.1666666666666667"'
    expect(projection).toContain(authored)
    const dom = projection.replace(authored, 'style="margin: 12.5pt 0pt 0pt 11pt; line-height: 1.16667;"')
    expect(dom).not.toBe(projection)
    expect(isCanonicalHistoryContent(model, dom)).toBe(true)
    // A shorthand describing different margins is still a different document.
    expect(isCanonicalHistoryContent(model, dom.replace('margin: 12.5pt 0pt 0pt 11pt', 'margin: 12.5pt 0pt 0pt 12pt'))).toBe(false)
    expect(isCanonicalHistoryContent(model, dom.replace('line-height: 1.16667', 'line-height: 1.16668'))).toBe(false)

    // An incomplete longhand set is not collapsed, so it stays in authored order.
    const partial = partialParagraphFormatModel()
    const partialProjection = canonicalModelHTML(partial)
    expect(partialProjection).toContain('style="margin-top:12.5pt;margin-left:11pt"')
    const partialDom = partialProjection.replace('style="margin-top:12.5pt;margin-left:11pt"', 'style="margin-top: 12.5pt; margin-left: 11pt;"')
    expect(isCanonicalHistoryContent(partial, partialDom)).toBe(true)
    // Collapsing an incomplete set into a shorthand is not what the CSSOM does.
    expect(isCanonicalHistoryContent(partial, partialProjection.replace('style="margin-top:12.5pt;margin-left:11pt"', 'style="margin: 12.5pt 0pt 0pt 11pt"'))).toBe(false)
  })

  it('serializes font family lists the way the CSSOM does', () => {
    const pairs: Array<[string, string]> = [
      ["font-family:'Calibri'", 'font-family: Calibri;'],
      ["font-family:'Times New Roman'", 'font-family: &quot;Times New Roman&quot;;'],
      ['font-family:Times New Roman', 'font-family: &quot;Times New Roman&quot;;'],
      ["font-family:'宋体'", 'font-family: 宋体;'],
      ["font-family:'Calibri',sans-serif", 'font-family: Calibri, sans-serif;'],
      ["font-family:Calibri,'Times New Roman'", 'font-family: Calibri, &quot;Times New Roman&quot;;'],
      ["font-family:'123Font'", 'font-family: &quot;123Font&quot;;']
    ]
    for (const [authored, browser] of pairs) {
      expect(canonicalizeStyleAttribute(authored), authored).toBe(canonicalizeStyleAttribute(browser))
    }
    // Quoted whitespace is family content, not formatting.
    expect(canonicalizeStyleAttribute("font-family:'A  B'")).not.toBe(canonicalizeStyleAttribute("font-family:'A B'"))
    // A family containing a comma is one family, not two.
    expect(canonicalizeStyleAttribute("font-family:'Times, New Roman'")).not.toBe(canonicalizeStyleAttribute('font-family: Times, New Roman'))
  })

  it('matches the CSSOM drop-shadow argument order and color form', () => {
    const pairs: Array<[string, string]> = [
      ['filter:drop-shadow(0px 0px 3.333px rgba(255,215,0,1))', 'filter: drop-shadow(rgb(255, 215, 0) 0px 0px 3.333px);'],
      ['filter:drop-shadow(1.5px -2px 3px rgba(0,0,0,0.25))', 'filter: drop-shadow(rgba(0, 0, 0, 0.25) 1.5px -2px 3px);'],
      ['filter:drop-shadow(0px 0px 2.5px #ffd700)', 'filter: drop-shadow(rgb(255, 215, 0) 0px 0px 2.5px);'],
      ['filter:drop-shadow(0px 0px 2.5px rgba(255,215,0,1)) drop-shadow(1px 1px 1px rgba(0,0,0,0.25))',
        'filter: drop-shadow(rgb(255, 215, 0) 0px 0px 2.5px) drop-shadow(rgba(0, 0, 0, 0.25) 1px 1px 1px);']
    ]
    for (const [authored, browser] of pairs) {
      expect(canonicalizeStyleAttribute(authored), authored).toBe(canonicalizeStyleAttribute(browser))
    }
    // A different shadow is still a different document.
    expect(canonicalizeStyleAttribute('filter:drop-shadow(0px 0px 2.5px rgba(255,215,0,1))'))
      .not.toBe(canonicalizeStyleAttribute('filter: drop-shadow(rgb(255, 215, 0) 0px 0px 2.6px);'))
    // Unmodeled filters fall back to exact text comparison.
    expect(canonicalizeStyleAttribute('filter:blur(2px)')).toBe(canonicalizeStyleAttribute('filter: blur(2px);'))
    expect(canonicalizeStyleAttribute('filter:blur(2px)')).not.toBe(canonicalizeStyleAttribute('filter: blur(3px);'))
  })

  it('re-serializes numbers to six significant digits like the CSSOM', () => {
    const pairs: Array<[string, string]> = [
      ['font-size:14.666666666666666px', 'font-size: 14.6667px;'],
      ['height:26.466666666666665px', 'height: 26.4667px;'],
      ['line-height:1.1666666666666667', 'line-height: 1.16667;'],
      ['margin-top:1.6666666666666667pt', 'margin-top: 1.66667pt;'],
      ['height:99.99999999px', 'height: 100px;'],
      ['height:1234567px', 'height: 1.23457e+06px;'],
      ['height:0.0001234567px', 'height: 0.000123457px;']
    ]
    for (const [authored, browser] of pairs) {
      expect(canonicalizeStyleAttribute(authored), authored).toBe(canonicalizeStyleAttribute(browser))
    }
    expect(canonicalizeStyleAttribute('height:20px')).not.toBe(canonicalizeStyleAttribute('height: 21px;'))
    // Numbers in properties the projection cannot emit stay exact (fail closed).
    expect(canonicalizeStyleAttribute('perspective:14.666666666666666px')).not.toBe(canonicalizeStyleAttribute('perspective: 14.6667px;'))
  })

  it('expands a shorthand with the CSS box value rules', () => {
    const longhand = (top: string, right: string, bottom: string, left: string): string =>
      `margin-top:${top};margin-right:${right};margin-bottom:${bottom};margin-left:${left}`
    expect(canonicalizeStyleAttribute('margin: 12.5pt')).toBe(canonicalizeStyleAttribute(longhand('12.5pt', '12.5pt', '12.5pt', '12.5pt')))
    expect(canonicalizeStyleAttribute('margin: 12.5pt 0pt')).toBe(canonicalizeStyleAttribute(longhand('12.5pt', '0pt', '12.5pt', '0pt')))
    expect(canonicalizeStyleAttribute('margin: 12.5pt 0pt 11pt')).toBe(canonicalizeStyleAttribute(longhand('12.5pt', '0pt', '11pt', '0pt')))
    expect(canonicalizeStyleAttribute('margin: 1pt 2pt 3pt 4pt')).toBe(canonicalizeStyleAttribute(longhand('1pt', '2pt', '3pt', '4pt')))
    // A two-value shorthand is not the same document as four distinct margins.
    expect(canonicalizeStyleAttribute('margin: 12.5pt 0pt')).not.toBe(canonicalizeStyleAttribute(longhand('12.5pt', '0pt', '0pt', '0pt')))
  })

  it('accepts the CSSOM serialization of image drop-shadow effects', () => {
    const model = effectsModel()
    const projection = canonicalModelHTML(model)
    expect(projection).toContain('style="filter:drop-shadow(0px 0px 3.333px rgba(255,215,0,1))"')
    const dom = projection.replace('style="filter:drop-shadow(0px 0px 3.333px rgba(255,215,0,1))"',
      'style="filter: drop-shadow(rgb(255, 215, 0) 0px 0px 3.333px);"')
    expect(dom).not.toBe(projection)
    expect(isCanonicalHistoryContent(model, dom)).toBe(true)
    expect(isCanonicalHistoryContent(model, dom.replace('3.333px', '3.334px'))).toBe(false)
  })
})
