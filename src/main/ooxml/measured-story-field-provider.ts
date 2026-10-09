import { randomUUID, createHash } from 'crypto'
import { readFile } from 'fs/promises'
import { canonicalModelHTML } from '../canonical-model'
import type { EditorDocumentSnapshot } from '../editor-document-transport'
import type { OoxmlMutationPipelineDeps } from './prepared-mutation-pipeline'
import { parseTocLevels, wordStoryFieldGeometryDigest } from './story-field-preparation'
import { runIsolatedMeasurementRenderer } from './isolated-measurement-renderer'
import { TrustedMeasurementAuthority } from './trusted-measurement-authority'
import { isWordMeasuredLayout, type WordMeasuredLayout } from '../../shared/word-measured-layout'
import type { IsolatedMeasurementEnvelope } from '../../shared/word-measurement-envelope'
import { isWordPageLayout } from '../../shared/word-formatting'
import { effectiveStorySlots, isWordSections } from '../../shared/ooxml-sections'
import { isWordRichStories } from '../../shared/word-story-rich'
import type { IsolatedMeasuredPage } from '../../shared/word-measurement-envelope'
import { isWordStoryFieldOperation } from '../../shared/word-story-fields'

const hash = (bytes: string | Buffer): string => createHash('sha256').update(bytes).digest('hex')

/** PAGE cache proofs cover only actual occurrences of the captured story. */
export function measuredStoryOccurrencePages(pages: IsolatedMeasuredPage[], attrs: Record<string, unknown>,
  scope: { kind: 'header' | 'footer'; variant: 'default' | 'first' | 'even'; partName: string }): IsolatedMeasuredPage[] {
  const sections = attrs.wordSections, stories = attrs.wordStories
  if (!isWordSections(sections) || !isWordRichStories(stories)) throw new Error('PAGE occurrences require captured story and section slots')
  if (sections.sections.some(section => section.breakType === 'continuous')) {
    throw new Error('PAGE occurrence proofs across continuous sections are not modeled')
  }
  const seen = new Set<number>()
  return pages.filter(page => {
    if (page.blank) return false
    const section = sections.sections[page.sectionIndex]
    if (!section) throw new Error('Measured PAGE section is outside the captured catalog')
    const first = !seen.has(page.sectionIndex)
    seen.add(page.sectionIndex)
    const variant = section.titlePage && first ? 'first'
      : stories.evenAndOddHeaders && page.pageNumber % 2 === 0 ? 'even' : 'default'
    const slot = effectiveStorySlots(sections, page.sectionIndex).find(slot => slot.kind === scope.kind && slot.variant === variant)
    return variant === scope.variant && slot?.target === scope.partName
  })
}

/** Renderer-envelope checks supplement, never replace, main-owned execution. */
export function validateIsolatedPageIndex(candidate: unknown, expectedRunId?: string): asserts candidate is IsolatedMeasurementEnvelope {
  if (!candidate || typeof candidate !== 'object') throw new Error('Invalid isolated page index')
  const value = candidate as IsolatedMeasurementEnvelope
  const index = value.index
  if (value.kind !== 'ooxml-measured-anchor-index' || value.version !== 1 ||
      value.producer !== 'isolated-renderer' || value.deterministic !== true ||
      typeof value.runId !== 'string' || !value.runId || value.runId.length > 128 ||
      (expectedRunId !== undefined && value.runId !== expectedRunId) ||
      !Array.isArray(value.fatalWarnings) || value.fatalWarnings.length ||
      !index || index.version !== 1 || !Number.isInteger(index.pageCount) || index.pageCount < 1 || index.pageCount > 500 ||
      !Array.isArray(index.pages) || index.pages.length !== index.pageCount ||
      !Array.isArray(index.anchors) || index.anchors.length > 1000 ||
      !Array.isArray(index.duplicateAnchors) || index.duplicateAnchors.length || index.unmeasuredAnchors !== 0) {
    throw new Error('Untrusted/ambiguous isolated page measurement')
  }
  for (let ordinal = 0; ordinal < index.pages.length; ordinal++) {
    const page = index.pages[ordinal]
    if (!page || page.index !== ordinal || !Number.isInteger(page.pageNumber) || page.pageNumber < 0 || page.pageNumber > 32767 ||
        typeof page.displayNumber !== 'string' || page.displayNumber.length > 72 ||
        typeof page.blank !== 'boolean' || !Number.isInteger(page.sectionIndex) || page.sectionIndex < 0 || page.sectionIndex > 1023 ||
        !Number.isInteger(page.columnIndex) || page.columnIndex < (page.blank ? -1 : 0) || page.columnIndex > 63 ||
        !Number.isInteger(page.flowIndex) || page.flowIndex < 0 ||
        !isWordPageLayout(page.geometryTwips) || !page.geometryPx ||
        !['width', 'height', 'top', 'right', 'bottom', 'left'].every(key => {
          const value = page.geometryPx[key as keyof typeof page.geometryPx]
          return typeof value === 'number' && Number.isFinite(value) && value >= 0 && value <= 100_000
        }) || page.geometryPx.width <= 0 || page.geometryPx.height <= 0 ||
        !Array.isArray(page.footnoteIds) || page.footnoteIds.length > 1000 ||
        page.footnoteIds.some(id => typeof id !== 'string' || id.length > 128)) {
      throw new Error('Invalid isolated measured page')
    }
  }
  const ids = new Set<string>()
  for (const anchor of index.anchors) {
    if (!anchor || typeof anchor.anchorId !== 'string' || !anchor.anchorId || anchor.anchorId.length > 256 || ids.has(anchor.anchorId) ||
        !Number.isInteger(anchor.pageIndex) || anchor.pageIndex! < 0 || anchor.pageIndex! >= index.pageCount ||
        !['heading', 'bookmark', 'named-anchor'].includes(anchor.kind) ||
        anchor.pageNumber !== index.pages[anchor.pageIndex!].pageNumber ||
        anchor.displayNumber !== index.pages[anchor.pageIndex!].displayNumber ||
        anchor.sectionIndex !== index.pages[anchor.pageIndex!].sectionIndex ||
        typeof anchor.fragmentHtml !== 'string' || anchor.fragmentHtml.length > 2 * 1024 * 1024 ||
        typeof anchor.textPreview !== 'string' || anchor.textPreview.length > 1024) throw new Error('Invalid isolated measured anchor')
    ids.add(anchor.anchorId)
  }
  const digest = JSON.stringify({
    pageCount: index.pageCount,
    pages: index.pages.map(page => [page.index, page.pageNumber, page.displayNumber, page.blank, page.sectionIndex, page.columnIndex]),
    anchors: index.anchors.map(anchor => [anchor.anchorId, anchor.pageIndex, anchor.pageNumber, anchor.displayNumber])
  })
  if (value.digest !== digest) throw new Error('Isolated measurement digest mismatch')
}

/**
 * Constructed only after main verifies read capability for physicalPath.
 * Neither entryFile nor this provider is selectable through workspace IPC.
 */
export function createMeasuredStoryFieldProvider(options: {
  entryFile: string
  physicalPath: string
  readSnapshot: (documentId: string) => Promise<EditorDocumentSnapshot | null>
}): NonNullable<OoxmlMutationPipelineDeps['measureStoryLayout']> {
  return async (input, signal) => {
    const physicalHash = hash(await readFile(options.physicalPath))
    const sourceHash = hash(input.sourceBytes)
    const geometryDigest = wordStoryFieldGeometryDigest(input.sourceBytes)
    const geometryHash = geometryDigest.replace(/^sha256:/, '')
    const authority = new TrustedMeasurementAuthority<WordMeasuredLayout>({
      readIdentity: async documentId => {
        const live = await options.readSnapshot(documentId)
        if (!live?.model || hash(await readFile(options.physicalPath)) !== physicalHash) return null
        return { documentId, revision: hash(JSON.stringify(live.model)), sourceHash, geometryHash }
      },
      produce: async (owned, producerSignal) => {
        const operation = owned.query.operation
        if (!isWordStoryFieldOperation(operation) || operation.op !== 'story-field-cache') {
          throw new Error('Only verified field caches require measured layout')
        }
        const runId = randomUUID()
        const result = await runIsolatedMeasurementRenderer(options.entryFile, {
          html: canonicalModelHTML(owned.model),
          attrs: owned.model.attrs ?? {}, runId
        }, producerSignal)
        validateIsolatedPageIndex(result, runId)
        const measured: WordMeasuredLayout = {
          version: 1, revision: owned.revision, sourceGeometryDigest: geometryDigest,
          fields: [], tocPages: [], chapters: []
        }
        const root = owned.model.attrs as Record<string, unknown> | undefined
        const stories = (root?.wordStoryFields as { stories?: Array<{
          scope: unknown; fields: { fields: Array<{ id: string; kind: string; instruction: string }> }
        }> } | null)?.stories ?? []
        const story = stories.find(item => {
          const scope = item.scope as Record<string, unknown>
          return ['scope', 'kind', 'variant', 'partName'].every(key => scope[key] === operation.scope[key as keyof typeof operation.scope])
        })
        const field = story?.fields.fields.find(item => item.id === operation.id)
        if (!field) throw new Error('Measured field is outside its trusted captured story scope')
        if (field.kind === 'numPages') measured.fields.push({ fieldId: field.id, cached: String(result.index.pageCount) })
        else if (field.kind === 'page') {
          const pages = measuredStoryOccurrencePages(result.index.pages, root ?? {}, operation.scope)
          if (!pages.length) throw new Error('PAGE story has no measured occurrence')
          // One persisted cache cannot truthfully claim several different
          // repeated story PAGE values; ambiguous occurrences still refuse.
          const labels = new Set(pages.map(page => page.displayNumber))
          if (labels.size !== 1) throw new Error('Repeated story PAGE values require per-page occurrence selection')
          measured.fields.push({ fieldId: field.id, cached: pages[0].displayNumber })
        } else if (field.kind === 'toc') {
          const levels = parseTocLevels(field.instruction)
          const headings = result.index.anchors.filter(anchor => anchor.kind === 'heading' &&
            anchor.level !== undefined && anchor.level >= levels.from && anchor.level <= levels.to)
          if (headings.some(anchor => anchor.displayNumber !== String(anchor.pageNumber))) {
            throw new Error('Formatted/chapter TOC page columns are not yet modeled by the verified cache contract')
          }
          measured.tocPages = headings.map((anchor, index) => ({ heading: index + 1, page: anchor.pageNumber }))
        } else throw new Error('Reference fields use captured bookmark proofs, not page measurements')
        if (!isWordMeasuredLayout(measured)) throw new Error('Invalid main-assembled field measurement')
        return measured
      }
    })
    const receipt = await authority.measure({
      documentId: input.documentId, revision: input.revision, sourceHash, geometryHash,
      model: input.model, sourceBytes: input.sourceBytes,
      query: { operation: input.operation }
    }, signal)
    return receipt.payload
  }
}
