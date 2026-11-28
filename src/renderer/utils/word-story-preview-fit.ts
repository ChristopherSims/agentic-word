import {
  MIN_LEADER_GLYPH_ADVANCE_PX, WORD_STORY_TAB_LIMITS, parseWordStoryTabBarsAttribute, parseWordStoryTabStopsAttribute,
  verifyWordStoryTabGeometry, WORD_STORY_TAB_LEADER_GLYPHS,
  type MeasuredWordStoryTabCell, type MeasuredWordStoryTabLayout, type MeasuredWordStoryTabSpan
} from '../../shared/word-story-tab-layout'

/**
 * Measured story tab geometry: the isolated print surface is the only place
 * where the exact rendered boxes of a tabbed story paragraph exist, so the
 * gate reads them after fonts and raster images are ready and verifies them
 * against the stops the paragraph declares. Both the on-screen preview and the
 * PDF consume the same generated markup, so a layout that fails here is
 * refused for printing instead of being approximated.
 */

/** Bounded verification budget for one print document. */
const TAB_PARAGRAPH_BUDGET = 512
const TAB_SPAN_BUDGET = 8192

const numeric = (value: string | null, name: string): number => {
  const parsed = value === null || value === '' ? Number.NaN : Number(value)
  if (!Number.isFinite(parsed)) throw new Error(`Malformed Word story tab layout attribute: ${name}`)
  return parsed
}

const anchorOf = (value: string | null): MeasuredWordStoryTabSpan['anchor'] => {
  if (value === 'start' || value === 'end' || value === 'center' || value === 'decimal-head' || value === 'decimal-tail') {
    return value
  }
  throw new Error('Malformed Word story tab layout attribute: anchor')
}

/** Read and verify every measured tabbed line inside one printed sheet. */
function verifySheetStoryTabs(sheet: Element, budget: { paragraphs: number; spans: number }): void {
  for (const paragraph of Array.from(sheet.querySelectorAll('[data-word-tab-stops]'))) {
    budget.paragraphs++
    if (budget.paragraphs > TAB_PARAGRAPH_BUDGET) throw new Error('Word story tab layout budget exceeded')
    const declared = parseWordStoryTabStopsAttribute(paragraph.getAttribute('data-word-tab-stops'))
    const declaredBars = parseWordStoryTabBarsAttribute(paragraph.getAttribute('data-word-tab-bars'))
    // A right-to-left line tiles its grid from the right content edge, so all
    // measured boxes are converted to leading-edge coordinates before the
    // shared geometry verification runs unchanged.
    const rtl = paragraph.getAttribute('data-word-tab-rtl') === 'true'
    const box = paragraph.getBoundingClientRect()
    const width = box.width
    if (!Number.isFinite(width) || width <= 0) throw new Error('Word story tab layout has no measured paragraph width')
    const relative = (rect: DOMRect): { left: number; right: number } => rtl
      ? { left: box.right - rect.right, right: box.right - rect.left }
      : { left: rect.left - box.left, right: rect.right - box.left }
    const cells: MeasuredWordStoryTabCell[] = Array.from(paragraph.querySelectorAll('[data-word-tab-cell]')).map(element => {
      const start = numeric(element.getAttribute('data-word-tab-start'), 'cell start')
      const end = element.getAttribute('data-word-tab-end')
      const rect = relative(element.getBoundingClientRect())
      return { start, end: end === null ? null : numeric(end, 'cell end'), left: rect.left, right: rect.right }
    })
    const spans: MeasuredWordStoryTabSpan[] = Array.from(paragraph.querySelectorAll('[data-word-tab-anchor]')).map(element => {
      budget.spans++
      if (budget.spans > TAB_SPAN_BUDGET) throw new Error('Word story tab layout budget exceeded')
      const rect = relative(element.getBoundingClientRect())
      const range = element.ownerDocument.createRange()
      range.selectNodeContents(element)
      const rawRects = Array.from(range.getClientRects())
      const lineRects = (rawRects.length > 1 ? rawRects : Array.from(element.getClientRects()))
        .filter(item => item.width > 0 || item.height > 0)
        .map(relative)
      return {
        anchor: anchorOf(element.getAttribute('data-word-tab-anchor')),
        position: numeric(element.getAttribute('data-word-tab-stop'), 'span stop'),
        left: rect.left,
        right: rect.right,
        ...(lineRects.length > 1 ? { lines: lineRects } : {})
      }
    })
    const leaders = Array.from(paragraph.querySelectorAll('[data-word-tab-leader]'))
      .map(element => relative(element.getBoundingClientRect()))
    // A middle-dot leader repeats the Unicode glyph U+00B7, whose advance the
    // conservative planning bound does not prove for every font. Measure the
    // real advance with the loaded fonts (the surface only reaches this point
    // after `fonts.ready`) and refuse when it cannot cover the gap the plan
    // filled, instead of trusting a fallback-ambiguous metric.
    const middleDotLeaders = Array.from(paragraph.querySelectorAll('[data-word-tab-leader="middleDot"]'))
    if (middleDotLeaders.length) {
      const view = paragraph.ownerDocument.defaultView
      const context = paragraph.ownerDocument.createElement('canvas').getContext('2d')
      if (!view || !context) throw new Error('Word story tab leader glyph is not verified for printing')
      for (const element of middleDotLeaders) {
        const text = element.textContent ?? ''
        if (!text.length || text.length > WORD_STORY_TAB_LIMITS.leaderGlyphs || !/^\u00b7+$/.test(text)) {
          throw new Error('Word story tab leader glyph is not verified for printing')
        }
        const style = view.getComputedStyle(element)
        context.font = `${style.fontStyle} ${style.fontWeight} ${style.fontSize} ${style.fontFamily}`
        const advance = context.measureText(WORD_STORY_TAB_LEADER_GLYPHS.middleDot).width
        if (!Number.isFinite(advance) || advance < MIN_LEADER_GLYPH_ADVANCE_PX) {
          throw new Error('Word story tab leader glyph is not verified for printing')
        }
        const range = element.ownerDocument.createRange()
        range.selectNodeContents(element)
        const painted = range.getBoundingClientRect().width
        const gap = element.getBoundingClientRect().width
        if (!Number.isFinite(painted) || !Number.isFinite(gap) || painted + 0.5 < gap) {
          throw new Error('Word story tab leader glyph coverage is not verified for printing')
        }
      }
    }
    const bars = Array.from(paragraph.querySelectorAll('[data-word-tab-bar]')).map(element => {
      const rect = relative(element.getBoundingClientRect())
      return { position: numeric(element.getAttribute('data-word-tab-bar'), 'bar stop'), left: rect.left, right: rect.right }
    })
    // The declared bars must be exactly the measured rules: a dropped or
    // duplicated rule makes the contract refuse instead of verifying less.
    if (bars.length !== declaredBars.length ||
      bars.some((bar, index) => Math.abs(bar.position - declaredBars[index]) > 1)) {
      throw new Error('Word story bar tab rule is not verified for printing')
    }
    // The declared stops are the consumed ones (one per tab character), so the
    // intervals they bound are exactly one more than the stops; the declared
    // span count makes a broken measurement contract refuse instead of
    // verifying nothing.
    if (declared.length + 1 !== cells.length) throw new Error('Word story tab layout is not verified for printing')
    if (spans.length !== numeric(paragraph.getAttribute('data-word-tab-spans'), 'span count')) {
      throw new Error('Word story tab layout is not verified for printing')
    }
    const measured: MeasuredWordStoryTabLayout = { width, cells, spans, leaders, bars }
    verifyWordStoryTabGeometry(measured)
  }
}

/** Measure the exact print document, including loaded raster images and fonts. */
export async function verifyWordStoryPreviewFit(html: string, signal: AbortSignal): Promise<void> {
  const frame = document.createElement('iframe')
  frame.setAttribute('sandbox', 'allow-same-origin')
  frame.style.cssText = 'position:fixed;left:-100000px;top:0;width:1200px;height:1200px;border:0;visibility:hidden'
  let timer: ReturnType<typeof setTimeout> | undefined
  let abort: (() => void) | undefined
  const deadline = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(() => reject(new Error('Rich story layout timed out')), 15000)
    abort = () => reject(new Error('Rich story layout cancelled'))
    signal.addEventListener('abort', abort, { once: true })
    if (signal.aborted) abort()
  })
  try {
    const loaded = new Promise<void>((resolve, reject) => {
      frame.onload = () => resolve()
      frame.onerror = () => reject(new Error('Rich story print surface failed to load'))
    })
    frame.srcdoc = html
    document.body.appendChild(frame)
    await Promise.race([loaded, deadline])
    const doc = frame.contentDocument
    if (!doc) throw new Error('Rich story print surface unavailable')
    await Promise.race([doc.fonts.ready, deadline])
    await Promise.race([Promise.all(Array.from(doc.images).map(image => new Promise<void>((resolve, reject) => {
      const ready = () => image.naturalWidth > 0 ? resolve() : reject(new Error('Rich story image failed to decode'))
      if (image.complete) ready()
      else { image.onload = ready; image.onerror = () => reject(new Error('Rich story image failed to load')) }
    }))), deadline])
    const budget = { paragraphs: 0, spans: 0 }
    // A tabbed paragraph outside a measured page has no verified geometry.
    for (const paragraph of Array.from(doc.querySelectorAll('[data-word-tab-stops]'))) {
      if (!paragraph.closest('.sheet')) throw new Error('Word story tab layout is outside a measured page')
    }
    for (const sheet of Array.from(doc.querySelectorAll('.sheet:not(.sheet-blank)'))) {
      const page = sheet.getBoundingClientRect()
      const body = sheet.querySelector('.lexicon-page-content')?.getBoundingClientRect()
      if (!body) throw new Error('Rich story content box unavailable')
      for (const kind of ['header', 'footer']) {
        const story = sheet.querySelector(kind)
        if (!story?.textContent && !story?.querySelector('img,table')) continue
        const rect = story!.getBoundingClientRect()
        if (story!.scrollWidth > story!.clientWidth + 1 || story!.scrollHeight > story!.clientHeight + 1 ||
          rect.left < page.left - 1 || rect.right > page.right + 1 ||
          rect.top < page.top - 1 || rect.bottom > page.bottom + 1 ||
          (kind === 'header' ? rect.bottom > body.top + 1 : rect.top < body.bottom - 1)) {
          throw new Error(`Rich ${kind} exceeds its captured page margin`)
        }
      }
      verifySheetStoryTabs(sheet, budget)
    }
  } finally {
    if (timer) clearTimeout(timer)
    if (abort) signal.removeEventListener('abort', abort)
    frame.remove()
  }
}
