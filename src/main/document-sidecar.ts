import { readFile, lstat } from 'fs/promises'
import { createHash, randomUUID } from 'crypto'
import type { DocumentSidecar, DocumentSnapshot } from '../shared/document-sidecar'
import { atomicWriteFile } from './atomic-file'
import { canonicalModelHTML } from './canonical-model'

const MAX_BYTES = 64 * 1024 * 1024
const hash = (value: string | Buffer): string => createHash('sha256').update(value).digest('hex')
export const sidecarPath = (filePath: string): string => `${filePath}.lexicon.json`

function validateJson(value: unknown, depth = 0, budget = { nodes: 0 }): void {
  if (++budget.nodes > 500000 || depth > 64) throw new Error('Structured document is too complex')
  if (value === null || ['string', 'boolean'].includes(typeof value)) return
  if (typeof value === 'number' && Number.isFinite(value)) return
  if (Array.isArray(value)) { for (const entry of value) validateJson(entry, depth + 1, budget); return }
  if (value && typeof value === 'object') {
    for (const [key, entry] of Object.entries(value)) {
      if (['__proto__', 'prototype', 'constructor'].includes(key)) throw new Error('Unsafe structured document key')
      validateJson(entry, depth + 1, budget)
    }
    return
  }
  throw new Error('Invalid structured document value')
}

function parse(raw: string): DocumentSidecar {
  const value = JSON.parse(raw) as DocumentSidecar
  validateJson(value)
  if (value.format !== 'lexicon-document-sidecar' || ![1, 2].includes(value.version) ||
      typeof value.documentId !== 'string' || !/^[a-zA-Z0-9_-]{1,200}$/.test(value.documentId) ||
      !/^[a-f0-9]{64}$/.test(value.fileHash) || !/^[a-f0-9]{64}$/.test(value.htmlHash) ||
      typeof value.html !== 'string' || hash(value.html) !== value.htmlHash ||
      (value.model !== undefined && (value.model.type !== 'doc' || !Array.isArray(value.model.content)))) {
    throw new Error('Unrecognized, unsupported or corrupt Lexicon sidecar')
  }
  if (value.version === 2 && (!value.model || hash(JSON.stringify(value.model)) !== value.modelHash ||
      canonicalModelHTML(value.model) !== value.html)) throw new Error('Canonical model/projection checksum mismatch')
  return value
}

async function read(path: string): Promise<DocumentSidecar | undefined> {
  try {
    const info = await lstat(path)
    if (info.isSymbolicLink()) throw new Error('Lexicon sidecar symlinks are not permitted')
    if (info.size > MAX_BYTES) throw new Error('Lexicon sidecar exceeds its size limit')
    return parse(await readFile(path, 'utf8'))
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined
    throw error
  }
}

export async function loadSidecar(filePath: string, bytes: Buffer): Promise<{ sidecar?: DocumentSidecar; warnings: string[] }> {
  const warnings: string[] = []
  for (const candidate of [sidecarPath(filePath), `${sidecarPath(filePath)}.pending`]) {
    try {
      const sidecar = await read(candidate)
      if (!sidecar) continue
      if (sidecar.fileHash !== hash(bytes)) { warnings.push('Ignored structured metadata that no longer matches the document file.'); continue }
      if (candidate.endsWith('.pending')) warnings.push('Recovered structured metadata from an interrupted save.')
      return { sidecar, warnings }
    } catch {
      warnings.push('Could not read structured metadata. The document itself remains available.')
    }
  }
  return { warnings }
}

/** Validate metadata ownership and serialize before any package publication. */
export async function prepareSidecarPublication(
  filePath: string, bytes: string | Buffer, html: string, snapshot: DocumentSnapshot | undefined,
) {
  snapshot = snapshot ? structuredClone(snapshot) : undefined
  const path = sidecarPath(filePath)
  const pendingPath = `${path}.pending`
  // Refuse to overwrite user files or metadata from a newer application version.
  const existing = await read(path)
  const pending = await read(pendingPath)
  if (!snapshot?.model && (existing?.version === 2 || pending?.version === 2)) throw new Error('Cannot save a canonical document without its model')
  const model = snapshot?.model
  if (model !== undefined) {
    validateJson(model)
    if (model.type !== 'doc' || !Array.isArray(model.content)) throw new Error('Expected a ProseMirror document')
    if (canonicalModelHTML(model) !== html) throw new Error('Canonical model does not match the supplied boundary projection')
  }
  const sidecar: DocumentSidecar = {
    format: 'lexicon-document-sidecar', version: model ? 2 : 1,
    documentId: snapshot?.documentId || existing?.documentId || randomUUID(),
    fileHash: hash(bytes), htmlHash: hash(html), html,
    ...(model ? { model, modelHash: hash(JSON.stringify(model)) } : {}), updatedAt: new Date().toISOString()
  }
  const serialized = JSON.stringify(sidecar)
  if (Buffer.byteLength(serialized) > MAX_BYTES) throw new Error('Structured document sidecar exceeds its size limit')
  parse(serialized)
  return { path, pendingPath, existing, pending, serialized }
}

/** Publish a hash-bound pair. A staged sidecar can recover an interrupted second rename. */
export async function saveWithSidecar(
  filePath: string, bytes: string | Buffer, html: string, snapshot: DocumentSnapshot | undefined,
  publish: () => Promise<void>
): Promise<void> {
  const { path, pendingPath, existing, pending, serialized } = await prepareSidecarPublication(filePath, bytes, html, snapshot)
  await atomicWriteFile(pendingPath, serialized, !pending)
  await publish()
  await atomicWriteFile(path, serialized, !existing)
  // Keep the last staged snapshot as a recovery record. No deletion of user paths.
}
