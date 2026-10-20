/**
 * Standalone MCP `--doc` import boundary.
 *
 * Standalone mode keeps the document in memory only: it is an agent
 * compatibility surface, not the source-authoritative live-editor route (which
 * is `--mode live --connection ABSOLUTE_PATH`).
 *
 * `.docx` input is parsed by the same native WordprocessingML importer the
 * desktop application uses (`importWordFidelity`) and projected through the
 * canonical HTML boundary (`canonicalModelHTML`). There is no Mammoth/HTML
 * round-trip and no captured package to fall back to, so a package the native
 * importer cannot represent fails closed instead of being silently
 * down-converted.
 *
 * `.txt`/`.md` are escaped plain text (markdown is not rendered) and any other
 * extension is read as-is, preserving the long-standing CLI contract.
 */

import { readFileSync, statSync } from 'fs'
import { extname } from 'path'
import { importWordFidelity } from './word-fidelity'
import { canonicalModelHTML } from './canonical-model'

/** Raw input limit for standalone `--doc` loading. */
export const STANDALONE_IMPORT_LIMIT_BYTES = 32 * 1024 * 1024
/** In-memory document limit for standalone MCP tools. */
export const STANDALONE_DOCUMENT_LIMIT_BYTES = 2 * 1024 * 1024

export interface StandaloneDocumentImport {
  html: string
  /** Non-fatal import notes the CLI reports on stderr. */
  warnings: string[]
}

/**
 * Native DOCX → canonical HTML projection. This is the standalone-mode import
 * contract: unsupported packages throw (fail closed) rather than falling back
 * to a lossy HTML conversion.
 */
export function importStandaloneDocxHtml(bytes: Buffer): string {
  return canonicalModelHTML(importWordFidelity(bytes))
}

/**
 * Load a standalone MCP document. Returns the in-memory HTML projection plus
 * any import warnings; the caller owns stderr reporting and process exit.
 */
export function loadStandaloneDocument(filePath: string): StandaloneDocumentImport {
  if (!filePath) throw new Error('--doc requires a file path')
  if (statSync(filePath).size > STANDALONE_IMPORT_LIMIT_BYTES) throw new Error('Document input exceeds the 32 MB import limit')
  const extension = extname(filePath).toLowerCase()
  const warnings: string[] = []
  let html: string
  if (extension === '.docx') {
    html = importStandaloneDocxHtml(readFileSync(filePath))
  } else if (extension === '.txt' || extension === '.md') {
    const plain = readFileSync(filePath, 'utf8').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
    html = `<p>${plain.replace(/\r?\n/g, '<br>')}</p>`
    if (extension === '.md') warnings.push('Markdown is imported as plain text in standalone MCP mode.')
  } else {
    html = readFileSync(filePath, 'utf8')
  }
  if (html.length > STANDALONE_DOCUMENT_LIMIT_BYTES) throw new Error('Document exceeds the 2 MB standalone limit')
  return { html, warnings }
}
