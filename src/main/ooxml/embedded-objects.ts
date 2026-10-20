/**
 * Embedded OLE object provenance (read-only, payload never parsed).
 *
 * An embedded object is captured only as provenance: the relationship, the
 * resolved INTERNAL part name, its byte length and sha256 checksum, plus the
 * bounded OLE ProgID metadata. The payload bytes are hashed and otherwise
 * never opened, parsed, executed or handed to any loader, so nothing in this
 * adapter can run embedded content.
 *
 * Safety:
 * - External/linked payloads (`TargetMode="External"`, `r:link`, URL-shaped
 *   targets) are refused at capture; the caller preserves the block instead.
 * - Macro-bearing payload names are refused outright.
 * - Oversized payloads return null so the block stays opaque.
 */
import { createHash } from 'crypto'
import type { OoxmlZipPart } from '../ooxml-zip'

export const OLE_RELATIONSHIP_TYPES = new Set([
  'http://schemas.openxmlformats.org/officeDocument/2006/relationships/oleObject',
  'http://schemas.openxmlformats.org/officeDocument/2006/relationships/package',
  'http://purl.oclc.org/ooxml/officeDocument/relationships/oleObject',
  'http://purl.oclc.org/ooxml/officeDocument/relationships/package'
])
/** Payload budget; above it the containing block stays opaque. */
export const MAX_EMBEDDED_BYTES = 32 * 1024 * 1024
const MAX_PROG_ID = 240

/** `word/embeddings/oleObject1.bin`-style part names. */
export function isEmbeddedPartName(partName: string): boolean {
  return /^word\/embeddings\/[^/]+$/.test(partName)
}

/** Macro-bearing payloads are never captured, let alone executed. */
export function isMacroPayload(partName: string): boolean {
  return /vbaProject|vbaData|\/macros?\//i.test(partName)
}

/** Bounded, control-character-free ProgID metadata (`Excel.Sheet.12`). */
export function boundedProgId(value: string | undefined): string | undefined {
  if (value === undefined) return undefined
  return value.length > 0 && value.length <= MAX_PROG_ID && !/[\u0000-\u001F\u007F]/.test(value) ? value : undefined
}

/**
 * Bounded OLE `DrawAspect` metadata (`Content` or `Icon`). Anything else is
 * dropped: the value is provenance display metadata, never a loader hint.
 */
export function boundedDrawAspect(value: string | undefined): string | undefined {
  return value === 'Content' || value === 'Icon' ? value : undefined
}

export interface EmbeddedCapture {
  byteLength: number
  checksum: string
}

/**
 * Capture payload provenance without parsing it. Returns null for macro
 * payloads and oversized parts, leaving the block preservation-only.
 */
export function captureEmbeddedProvenance(part: OoxmlZipPart): EmbeddedCapture | null {
  if (isMacroPayload(part.name)) return null
  if (!part.data.length || part.data.length > MAX_EMBEDDED_BYTES) return null
  return { byteLength: part.data.length, checksum: 'sha256:' + createHash('sha256').update(part.data).digest('hex') }
}
