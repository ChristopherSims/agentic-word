// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest'
import { gateWordBodyTabParagraph, measureWordBodyTabParagraph } from '../../src/renderer/utils/word-body-tab-layout'

afterEach(() => { document.body.replaceChildren(); vi.restoreAllMocks() })
function paragraph() {
  const p = document.createElement('p')
  p.innerHTML = 'Before<span data-word-tab="true">\t</span>After<span data-word-tab="true">\t</span>Tail'
  document.body.appendChild(p)
  return p
}
describe('real-browser body-tab integration regressions', () => {
  it('continues from a consumed right-aligned custom stop onto the default grid', () => {
    const p = document.createElement('p')
    p.innerHTML = 'A<span data-word-tab="true">\t</span>B<span data-word-tab="true">\t</span>C'
    document.body.appendChild(p)
    const box = (left: number, width: number) => ({ left, width, top: 0, bottom: 10, height: 10 } as DOMRect)
    vi.spyOn(p, 'getBoundingClientRect').mockReturnValue(box(200, 624))
    const spans = p.querySelectorAll<HTMLElement>('span')
    vi.spyOn(spans[0], 'getBoundingClientRect').mockImplementation(() =>
      box(210, Number.parseFloat(spans[0].style.width) || 0))
    vi.spyOn(spans[1], 'getBoundingClientRect').mockImplementation(() =>
      box(220 + (Number.parseFloat(spans[0].style.width) || 0), Number.parseFloat(spans[1].style.width) || 0))
    vi.spyOn(document, 'createRange').mockImplementation(() => ({
      selectNodeContents() {}, setStartAfter() {}, setEndBefore() {}, setEnd() {}, detach() {},
      getBoundingClientRect: () => box(0, 10),
      getClientRects: () => [box(0, 10)],
      toString: () => 'text'
    }) as unknown as Range)
    expect(measureWordBodyTabParagraph(p, [96], {
      contentWidthPx: 624, stops: [{ stopPx: 96, alignment: 'right' }], defaultIntervalPx: 64
    })).toMatchObject({ ok: true, widthsPx: [76, 32], stopsPx: [96, 128] })
  })

  it('uses the paragraph content box, not a zero collapsed Range origin', () => {
    const p = paragraph()
    vi.spyOn(p, 'getBoundingClientRect').mockReturnValue({ left: 200, width: 624 } as DOMRect)
    const spans = p.querySelectorAll<HTMLElement>('span')
    vi.spyOn(spans[0], 'getBoundingClientRect').mockImplementation(() => ({ left: 250 } as DOMRect))
    vi.spyOn(spans[1], 'getBoundingClientRect').mockImplementation(() =>
      ({ left: 290 + (Number.parseFloat(spans[0].style.width) || 0) } as DOMRect))
    const result = measureWordBodyTabParagraph(p, [96, 192], { contentWidthPx: 624 })
    expect(result).toEqual({ ok: true, widthsPx: [46, 56], stopsPx: [96, 192] })
  })

  it('does not refuse explicit zero indentation as a nonzero indent', () => {
    const p = paragraph()
    p.setAttribute('data-word-format', JSON.stringify({ version: 1, left: 0, right: 0, firstLine: 0, hanging: 0 }))
    expect(gateWordBodyTabParagraph(p)).toBeNull()
  })

  it('neutralizes stale gaps before deciding whether explicit stops remain', () => {
    const p = paragraph()
    vi.spyOn(p, 'getBoundingClientRect').mockReturnValue({ left: 200, width: 624 } as DOMRect)
    const spans = p.querySelectorAll<HTMLElement>('span')
    spans[0].style.width = '80px'
    vi.spyOn(spans[0], 'getBoundingClientRect').mockImplementation(() =>
      ({ left: Number.parseFloat(spans[0].style.width) > 0 ? 200 : 817 } as DOMRect))
    expect(measureWordBodyTabParagraph(p, [96, 192], { contentWidthPx: 624 }))
      .toEqual({ ok: false, reason: 'out-of-stops' })
  })

  it('keeps viewport coordinates separate from CSS stop units at page zoom', () => {
    const p = paragraph()
    p.style.width = '624px'
    vi.spyOn(p, 'getBoundingClientRect').mockReturnValue({ left: 200, width: 780 } as DOMRect)
    const spans = p.querySelectorAll<HTMLElement>('span')
    vi.spyOn(spans[0], 'getBoundingClientRect').mockReturnValue({ left: 262.5 } as DOMRect)
    vi.spyOn(spans[1], 'getBoundingClientRect').mockImplementation(() =>
      ({ left: 312.5 + (Number.parseFloat(spans[0].style.width) || 0) * 1.25 } as DOMRect))
    expect(measureWordBodyTabParagraph(p, [96, 192], { contentWidthPx: 624 }))
      .toEqual({ ok: true, widthsPx: [46, 56], stopsPx: [96, 192] })
  })

  it.each(['center', 'right', 'justify'])('refuses unproven paragraph alignment %s', textAlign => {
    const p = paragraph()
    p.style.textAlign = textAlign
    expect(gateWordBodyTabParagraph(p)).toBe('unsupported-context')
  })
})
