import DOMPurify from 'dompurify'
import { isWordPageLayout } from '../shared/word-formatting'
import { canonicalLayoutSections } from './utils/ooxml-layout-canonical'
import { wordStylesChecksum } from './utils/word-body-tab-layout'
import { isWordBodyTabDefaults } from '../shared/word-body-tab-defaults'
import { isWordBodyTabDecimalProfile } from '../shared/word-body-tab-decimal'
import { DOCUMENT_PRINT_CSS } from './utils/document-pagination'
import { buildOoxmlPrintDocument, paginateOoxmlSections } from './utils/ooxml-print'
import { projectNativeEndnotes, projectNativeNoteNumbers } from './utils/native-note-projection'
import { measureAnchorPositionsInPrintDocument } from './utils/ooxml-anchor-measure'
import {
  buildMeasuredAnchorIndex, createMeasurementEnvelope, digestAnchorIndex, findUnplacedAnchors,
  isTrustedMeasurement, type TrustedMeasurementEnvelope
} from './utils/ooxml-measured-anchor-index'
import type { WordNumberingLayoutProjection } from '../shared/word-numbering-layout'
import { applyMeasuredChapterLabels } from './utils/measured-numbering-layout'

interface MeasurementRequest {
  html: string
  attrs: Record<string, unknown>
  runId: string
}

async function measure(request: MeasurementRequest): Promise<TrustedMeasurementEnvelope> {
  if (!request || typeof request.html !== 'string' || request.html.length > 16 * 1024 * 1024 ||
      !request.attrs || !isWordPageLayout(request.attrs.wordPageLayout) ||
      typeof request.runId !== 'string' || request.runId.length > 128) {
    throw new Error('Invalid isolated measurement request/geometry')
  }
  const safe = DOMPurify.sanitize(request.html, { ADD_TAGS: ['footnote-reference', 'endnote-reference'] })
  const parsed = new DOMParser().parseFromString(`<body>${safe}</body>`, 'text/html')
  // Stable document-wide identities survive per-page fragment scans; a
  // fragment-local heading ordinal would otherwise duplicate on every page.
  let headingOrdinal = 0
  Array.from(parsed.querySelectorAll('h1,h2,h3,h4,h5,h6,[data-word-style]')).forEach(heading => {
    const style = /^(?:Heading|heading)\s?([1-9])$/.exec(heading.getAttribute('data-word-style') ?? '')
    const tag = /^h([1-6])$/i.exec(heading.tagName)
    const level = style ? Number(style[1]) : tag ? Number(tag[1]) : null
    if (heading.hasAttribute('data-word-measured-id')) return
    if (level === null) return
    heading.setAttribute('data-word-measured-heading', String(level))
    headingOrdinal++
    if (!heading.hasAttribute('id') && !heading.hasAttribute('data-bookmark')) {
      heading.id = `lexicon-measured-heading-${headingOrdinal}`
    }
  })
  if (parsed.querySelector('[data-word-preserved]')) throw new Error('Opaque Word content cannot provide trusted page measurements')
  for (const image of Array.from(parsed.querySelectorAll('img'))) {
    if (!/^data:image\/(?:png|jpeg|gif|webp);base64,[a-z0-9+/=\s]+$/i.test(image.getAttribute('src') ?? '')) {
      throw new Error('Unverified measurement image refused')
    }
  }
  for (const element of Array.from(parsed.querySelectorAll('[style]'))) {
    if (/url\s*\(|@import|expression\s*\(/i.test(element.getAttribute('style') ?? '')) {
      throw new Error('External measurement style refused')
    }
  }
  const numbering = request.attrs.wordNumberingLayout as WordNumberingLayoutProjection | undefined
  projectNativeEndnotes(parsed.body, request.attrs.wordNotes)
  projectNativeNoteNumbers(parsed.body, request.attrs.wordNotes, !!numbering)
  const adapted = canonicalLayoutSections(parsed.body.innerHTML, request.attrs.wordPageLayout, request.attrs.wordSections, numbering,
    { rootStylesChecksum: wordStylesChecksum(request.attrs.wordStyles),
      rootTabDefaults: isWordBodyTabDefaults(request.attrs.wordBodyTabDefaults) ? request.attrs.wordBodyTabDefaults : null,
      rootDecimalProfile: isWordBodyTabDecimalProfile(request.attrs.wordBodyTabDecimalProfile)
        ? request.attrs.wordBodyTabDecimalProfile : null })
  const run = async () => {
    const result = await paginateOoxmlSections({
      sections: adapted.sections, css: DOCUMENT_PRINT_CSS,
      noteNumbering: numbering?.notePolicies,
      evenAndOddHeaders: (request.attrs.wordStories as { evenAndOddHeaders?: boolean } | null)?.evenAndOddHeaders === true
    })
    result.warnings.push(...adapted.warnings)
    const html = buildOoxmlPrintDocument(result, { title: 'Trusted measurement' })
    const print = new DOMParser().parseFromString(html, 'text/html')
    const mount = document.createElement('div')
    mount.append(...Array.from(print.querySelectorAll('style')).map(style => style.cloneNode(true)))
    mount.insertAdjacentHTML('beforeend', print.body.innerHTML)
    document.body.appendChild(mount)
    try {
      await document.fonts.ready
      await Promise.all(Array.from(mount.querySelectorAll('img')).map(image => image.complete
        ? Promise.resolve() : new Promise<void>((resolve, reject) => {
          image.onload = () => resolve()
          image.onerror = () => reject(new Error('Measurement image decode failed'))
        })))
      if (Array.from(mount.querySelectorAll('img')).some(image => image.naturalWidth === 0)) {
        throw new Error('Measurement image decode failed')
      }
      const positions = measureAnchorPositionsInPrintDocument(mount, result)
      if (numbering) applyMeasuredChapterLabels(result, numbering, positions)
      const index = buildMeasuredAnchorIndex(result, { sections: adapted.sections, positions })
      if (findUnplacedAnchors(index, { sections: adapted.sections }).length) {
        throw new Error('Trusted layout left declared anchors unplaced')
      }
      return index
    } finally { mount.remove() }
  }
  const first = await run(), second = await run()
  const envelope = createMeasurementEnvelope(second, {
    producer: 'isolated-renderer', runId: request.runId,
    deterministic: digestAnchorIndex(first) === digestAnchorIndex(second)
  })
  if (!isTrustedMeasurement(envelope)) throw new Error('Isolated document layout is not trustworthy/deterministic')
  return envelope
}

;(globalThis as unknown as { __lexiconMeasuredLayoutMeasure: typeof measure }).__lexiconMeasuredLayoutMeasure = measure
