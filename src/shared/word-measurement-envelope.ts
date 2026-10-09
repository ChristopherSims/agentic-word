import type { WordPageLayout } from './word-formatting'

export interface IsolatedMeasuredPage {
  index: number
  pageNumber: number
  displayNumber: string
  blank: boolean
  sectionIndex: number
  geometryTwips: WordPageLayout
  geometryPx: { width: number; height: number; top: number; right: number; bottom: number; left: number }
  columnIndex: number
  flowIndex: number
  footnoteIds: string[]
}

export interface IsolatedMeasuredAnchor {
  anchorId: string
  kind: 'heading' | 'bookmark' | 'named-anchor'
  level?: number
  textPreview: string
  pageIndex: number | null
  xPx?: number | null
  yPx?: number | null
  pageNumber: number
  displayNumber: string
  sectionIndex: number
  columnIndex: number
  fragmentHtml: string
}

/** Browser-independent transport type; main still validates owned execution. */
export interface IsolatedMeasurementEnvelope {
  kind: 'ooxml-measured-anchor-index'
  version: 1
  producer: 'isolated-renderer' | 'workspace-renderer'
  runId: string
  deterministic: boolean
  digest: string
  fatalWarnings: string[]
  index: {
    version: 1
    pageCount: number
    pages: IsolatedMeasuredPage[]
    anchors: IsolatedMeasuredAnchor[]
    duplicateAnchors: string[]
    unmeasuredAnchors: number
    warningCodes: string[]
  }
}
