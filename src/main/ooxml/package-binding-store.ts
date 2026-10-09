/**
 * Restart-safe, verified model→package bindings.
 *
 * Bindings live in an app-owned, scoped directory (never a renderer-chosen
 * path). Every binding record is checksum-guarded and references immutable
 * content-addressed blobs: the captured package bytes AND the exact canonical
 * baseline model JSON that produced them. Historical model JSON is stored and
 * served byte-for-byte — never normalized or rewritten — so a restart can
 * rebuild trusted block identities from `resolve()` without a sidecar.
 * Resolution re-hashes both blobs from disk on every call, so a tampered,
 * stale, copied or foreign binding can never hand back bytes or a model that
 * do not match what was captured. Records carry hashes and sizes only — no
 * document content and no renderer-supplied paths.
 */
import { readFile, readdir, rename, lstat, mkdir } from 'fs/promises'
import { join } from 'path'
import { randomUUID } from 'crypto'
import { atomicWriteFile } from '../atomic-file'
import { containedPath, safeIdentifier } from '../safe-path'
import { canonicalModelHTML } from '../canonical-model'
import { OoxmlPackage } from './package-store'
import { hashBytes, hashJson } from './publication-receipt'

const BINDING_FORMAT = 'lexicon-package-binding'
const BINDING_VERSION = 1
const HASH = /^[a-f0-9]{64}$/
const MAX_BINDING_BYTES = 16 * 1024
const MAX_MODEL_BYTES = 32 * 1024 * 1024
const MAX_PACKAGE_BYTES = 64 * 1024 * 1024
const MAX_DERIVED_BYTES = 8 * 1024 * 1024
const DEFAULT_MAX_BINDINGS = 256
const MAX_SWEEP_ENTRIES = 4096

export interface PackageBinding {
  format: typeof BINDING_FORMAT
  version: typeof BINDING_VERSION
  documentId: string
  /** sha256 of the captured package blob referenced by `packageRef`. */
  packageHash: string
  /** sha256 of the exact baseline model JSON bytes referenced by `modelRef`. */
  modelHash: string
  /** sha256 of the original source package the model was compiled against. */
  sourcePackageHash: string
  /** Scoped blob entry name, `packages/<packageHash>.docx`. */
  packageRef: string
  /** Scoped model entry name, `models/<modelHash>.json`. */
  modelRef: string
  packageBytes: number
  modelBytes: number
  updatedAt: string
  /**
   * Optional derived publication blob (allocated note ids, image bindings),
   * content-addressed under `derived/`. Absent on historical v1 records;
   * records without these keys keep their original checksum semantics.
   */
  derivedHash?: string
  /** Scoped derived entry name, `derived/<derivedHash>.json`. */
  derivedRef?: string
  derivedBytes?: number
  checksum: string
}

type BindingCore = Omit<PackageBinding, 'checksum'>

export class StaleBindingError extends Error {
  constructor(message: string) { super(message); this.name = 'StaleBindingError' }
}
export class ForeignBindingError extends Error {
  constructor(message: string) { super(message); this.name = 'ForeignBindingError' }
}
export class CorruptBindingError extends Error {
  constructor(message: string) { super(message); this.name = 'CorruptBindingError' }
}

function validateCore(value: unknown): BindingCore {
  const binding = value as Partial<PackageBinding> | undefined
  if (!binding || typeof binding !== 'object') throw new CorruptBindingError('Invalid package binding record')
  if (binding.format !== BINDING_FORMAT || binding.version !== BINDING_VERSION) {
    throw new CorruptBindingError('Unrecognized or unsupported package binding')
  }
  try { safeIdentifier(binding.documentId as string) } catch {
    throw new CorruptBindingError('Package binding has an invalid document identity')
  }
  for (const field of ['packageHash', 'modelHash', 'sourcePackageHash'] as const) {
    if (typeof binding[field] !== 'string' || !HASH.test(binding[field] as string)) {
      throw new CorruptBindingError(`Package binding has an invalid ${field}`)
    }
  }
  if (binding.packageRef !== `packages/${binding.packageHash}.docx`) {
    throw new CorruptBindingError('Package binding package reference does not match its package hash')
  }
  if (binding.modelRef !== `models/${binding.modelHash}.json`) {
    throw new CorruptBindingError('Package binding model reference does not match its model hash')
  }
  for (const [field, max] of [['packageBytes', MAX_PACKAGE_BYTES], ['modelBytes', MAX_MODEL_BYTES]] as const) {
    if (!Number.isSafeInteger(binding[field]) || (binding[field] as number) < 1 || (binding[field] as number) > max) {
      throw new CorruptBindingError(`Package binding has an invalid ${field}`)
    }
  }
  if (typeof binding.updatedAt !== 'string' || Number.isNaN(Date.parse(binding.updatedAt))) {
    throw new CorruptBindingError('Package binding has an invalid timestamp')
  }
  const core: BindingCore = {
    format: BINDING_FORMAT, version: BINDING_VERSION,
    documentId: binding.documentId as string,
    packageHash: binding.packageHash as string,
    modelHash: binding.modelHash as string,
    sourcePackageHash: binding.sourcePackageHash as string,
    packageRef: binding.packageRef as string,
    modelRef: binding.modelRef as string,
    packageBytes: binding.packageBytes as number,
    modelBytes: binding.modelBytes as number,
    updatedAt: binding.updatedAt as string
  }
  // Optional derived blob fields are all-or-nothing; historical records
  // without them keep their exact original core (and checksum) semantics.
  const hasDerivedField = binding.derivedHash !== undefined || binding.derivedRef !== undefined || binding.derivedBytes !== undefined
  if (hasDerivedField) {
    if (typeof binding.derivedHash !== 'string' || !HASH.test(binding.derivedHash)) {
      throw new CorruptBindingError('Package binding has an invalid derivedHash')
    }
    if (binding.derivedRef !== `derived/${binding.derivedHash}.json`) {
      throw new CorruptBindingError('Package binding derived reference does not match its derived hash')
    }
    if (!Number.isSafeInteger(binding.derivedBytes) || (binding.derivedBytes as number) < 1 ||
      (binding.derivedBytes as number) > MAX_DERIVED_BYTES) {
      throw new CorruptBindingError('Package binding has an invalid derivedBytes')
    }
    core.derivedHash = binding.derivedHash
    core.derivedRef = binding.derivedRef
    core.derivedBytes = binding.derivedBytes
  }
  return core
}

export function parseBinding(raw: string | Buffer): PackageBinding {
  if (Buffer.byteLength(raw) > MAX_BINDING_BYTES) throw new CorruptBindingError('Package binding exceeds its size limit')
  let value: unknown
  try { value = JSON.parse(raw.toString()) } catch { throw new CorruptBindingError('Package binding is not valid JSON') }
  const core = validateCore(value)
  const checksum = (value as PackageBinding).checksum
  if (typeof checksum !== 'string' || !HASH.test(checksum) || checksum !== hashJson(core)) {
    throw new CorruptBindingError('Package binding checksum mismatch')
  }
  return { ...core, checksum }
}

/** Bounded structured-value validation mirroring the sidecar safety rules. */
function validateStructuredValue(value: unknown, depth = 0, budget = { nodes: 0 }): void {
  if (++budget.nodes > 500000 || depth > 64) throw new Error('Structured model is too complex')
  if (value === null || ['string', 'boolean'].includes(typeof value)) return
  if (typeof value === 'number' && Number.isFinite(value)) return
  if (Array.isArray(value)) { for (const entry of value) validateStructuredValue(entry, depth + 1, budget); return }
  if (value && typeof value === 'object') {
    for (const [key, entry] of Object.entries(value)) {
      if (['__proto__', 'prototype', 'constructor'].includes(key)) throw new Error('Unsafe structured model key')
      validateStructuredValue(entry, depth + 1, budget)
    }
    return
  }
  throw new Error('Invalid structured model value')
}

/**
 * Validate a canonical baseline model without touching its serialization:
 * bounded structure, ProseMirror document shape and a computable canonical
 * HTML projection. The exact JSON bytes are what get stored and hashed.
 */
function validateCanonicalModel(model: unknown): void {
  validateStructuredValue(model)
  const doc = model as { type?: unknown; content?: unknown }
  if (!doc || typeof doc !== 'object' || doc.type !== 'doc' || !Array.isArray(doc.content)) {
    throw new Error('Package binding model is not a canonical document')
  }
  if (typeof canonicalModelHTML(model as Parameters<typeof canonicalModelHTML>[0]) !== 'string') {
    throw new Error('Package binding model has no canonical projection')
  }
}

export interface BindingExpectation {
  packageHash?: string
  modelHash?: string
  sourcePackageHash?: string
}

export interface ResolvedBinding {
  binding: PackageBinding
  /** Verified captured package bytes (re-hashed from disk this call). */
  bytes: Buffer
  /** Verified baseline model parsed from the exact stored JSON bytes. */
  model: Record<string, unknown>
  /** Verified derived publication parsed from the exact stored JSON bytes, when recorded. */
  derived?: unknown
}

/**
 * A content-addressed binding store. Construct with an app-owned directory;
 * every entry name is validated against it. No deletion: corrupt or impostor
 * state is moved to `quarantine/` so it stays diagnosable.
 */
export class PackageBindingStore {
  private readonly maxBindings: number

  constructor(private readonly directory: string, options?: { maxBindings?: number }) {
    if (typeof directory !== 'string' || !directory) throw new Error('Package bindings require a scoped directory')
    this.maxBindings = options?.maxBindings ?? DEFAULT_MAX_BINDINGS
  }

  private bindingPath(documentId: string): string {
    return containedPath(this.directory, join('bindings', `${safeIdentifier(documentId)}.json`))
  }
  private blobPath(packageHash: string): string {
    if (!HASH.test(packageHash)) throw new CorruptBindingError('Invalid package hash for blob lookup')
    return containedPath(this.directory, join('packages', `${packageHash}.docx`))
  }
  private modelPath(modelHash: string): string {
    if (!HASH.test(modelHash)) throw new CorruptBindingError('Invalid model hash for model lookup')
    return containedPath(this.directory, join('models', `${modelHash}.json`))
  }
  private derivedPath(derivedHash: string): string {
    if (!HASH.test(derivedHash)) throw new CorruptBindingError('Invalid derived hash for derived lookup')
    return containedPath(this.directory, join('derived', `${derivedHash}.json`))
  }
  private quarantinePath(name: string): string {
    return containedPath(this.directory, join('quarantine', `${name}-${randomUUID()}`))
  }

  /** A scoped subdirectory must be a real directory, never a symlink impostor. */
  private async assertSubdir(name: 'bindings' | 'packages' | 'models' | 'derived'): Promise<void> {
    const path = containedPath(this.directory, name)
    let info
    try { info = await lstat(path) } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return
      throw error
    }
    if (info.isSymbolicLink() || !info.isDirectory()) throw new CorruptBindingError(`Unsafe package binding ${name} directory`)
  }

  /** Read an entry only after proving it is a real, bounded, non-symlink file. */
  private async readBounded(path: string, maxBytes: number, unsafe: string): Promise<Buffer | undefined> {
    let info
    try { info = await lstat(path) } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined
      throw error
    }
    if (info.isSymbolicLink() || !info.isFile()) throw new CorruptBindingError(unsafe)
    if (info.size < 1 || info.size > maxBytes) throw new CorruptBindingError(`${unsafe}: entry exceeds its size limit`)
    const bytes = await readFile(path)
    if (bytes.length > maxBytes) throw new CorruptBindingError(`${unsafe}: entry exceeds its size limit`)
    return bytes
  }

  /**
   * Write a content-addressed entry exclusively. An existing entry is reused
   * only after its actual bytes re-hash to the expected value; an impostor
   * entry is quarantined, never silently trusted or overwritten in place.
   */
  private async ensureContentAddressed(path: string, bytes: Buffer, expectedHash: string, maxBytes: number, unsafe: string): Promise<void> {
    const existing = await this.readBounded(path, maxBytes, unsafe)
    if (existing !== undefined) {
      if (hashBytes(existing) === expectedHash) return
      await mkdir(join(this.directory, 'quarantine'), { recursive: true })
      await rename(path, this.quarantinePath(`impostor-${expectedHash.slice(0, 16)}`))
    }
    try {
      await atomicWriteFile(path, bytes, true)
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error
      // Lost a concurrent-create race: the winner must hold identical bytes.
      const winner = await this.readBounded(path, maxBytes, unsafe)
      if (!winner || hashBytes(winner) !== expectedHash) throw new CorruptBindingError(unsafe)
    }
  }

  /**
   * Capture a verified binding between a canonical baseline model and an
   * immutable package. The package authority is an in-memory `OoxmlPackage`
   * (already relationship-validated); callers never supply paths or offsets.
   * The exact model JSON bytes are stored content-addressed so a restart can
   * rebuild trusted block identities without any sidecar.
   */
  async capture(documentId: string, pkg: OoxmlPackage, model: unknown, sourcePackageHash: string,
      options?: { derived?: unknown }): Promise<PackageBinding> {
    safeIdentifier(documentId)
    if (!HASH.test(sourcePackageHash)) throw new Error('Package binding requires the expected source package hash')
    validateCanonicalModel(model)
    let serializedDerived: string | undefined
    if (options?.derived !== undefined) {
      validateStructuredValue(options.derived)
      serializedDerived = JSON.stringify(options.derived)
      if (Buffer.byteLength(serializedDerived) > MAX_DERIVED_BYTES) throw new Error('Package binding derived publication exceeds its budget')
    }
    const serializedModel = JSON.stringify(model)
    if (Buffer.byteLength(serializedModel) > MAX_MODEL_BYTES) throw new Error('Package binding model exceeds its budget')
    const modelHash = hashBytes(serializedModel)
    const packageBytes = pkg.original()
    if (pkg.hash !== hashBytes(packageBytes)) throw new Error('Captured package hash does not match its bytes')
    await this.assertSubdir('bindings')
    await this.assertSubdir('packages')
    await this.assertSubdir('models')
    const previousRecord = await this.readBounded(this.bindingPath(documentId), MAX_BINDING_BYTES, 'Unsafe package binding entry')
    if (previousRecord) {
      const previousBinding = parseBinding(previousRecord)
      if (previousBinding.documentId !== documentId) throw new ForeignBindingError('Package binding belongs to another document')
    }
    const existing = await this.listIds()
    if (!existing.includes(documentId) && existing.length >= this.maxBindings) {
      throw new Error('Package binding capacity exceeded')
    }
    await this.ensureContentAddressed(this.blobPath(pkg.hash), packageBytes, pkg.hash, MAX_PACKAGE_BYTES, 'Unsafe package binding blob')
    await this.ensureContentAddressed(this.modelPath(modelHash), Buffer.from(serializedModel, 'utf8'), modelHash, MAX_MODEL_BYTES, 'Unsafe package binding model')
    const core: BindingCore = {
      format: BINDING_FORMAT, version: BINDING_VERSION, documentId,
      packageHash: pkg.hash, modelHash, sourcePackageHash,
      packageRef: `packages/${pkg.hash}.docx`, modelRef: `models/${modelHash}.json`,
      packageBytes: packageBytes.length, modelBytes: Buffer.byteLength(serializedModel),
      updatedAt: new Date().toISOString()
    }
    if (serializedDerived !== undefined) {
      const derivedBytes = Buffer.from(serializedDerived, 'utf8')
      const derivedHash = hashBytes(derivedBytes)
      await this.assertSubdir('derived')
      await this.ensureContentAddressed(this.derivedPath(derivedHash), derivedBytes, derivedHash, MAX_DERIVED_BYTES, 'Unsafe package binding derived blob')
      core.derivedHash = derivedHash
      core.derivedRef = `derived/${derivedHash}.json`
      core.derivedBytes = derivedBytes.length
    }
    const binding: PackageBinding = { ...core, checksum: hashJson(core) }
    await atomicWriteFile(this.bindingPath(documentId), JSON.stringify(binding))
    return binding
  }

  /**
   * Load and fully validate a binding record for exactly this document. A
   * well-formed record copied from another document identity is foreign
   * scope: it is quarantined and rejected, never honored.
   */
  async load(documentId: string): Promise<PackageBinding | undefined> {
    safeIdentifier(documentId)
    const path = this.bindingPath(documentId)
    let raw: Buffer | undefined
    try {
      raw = await this.readBounded(path, MAX_BINDING_BYTES, 'Unsafe package binding entry')
    } catch (error) {
      if (error instanceof CorruptBindingError) { await this.quarantine(documentId, 'unsafe-entry'); throw error }
      throw error
    }
    if (raw === undefined) return undefined
    let binding: PackageBinding
    try {
      binding = parseBinding(raw)
    } catch (error) {
      await this.quarantine(documentId, 'corrupt-record')
      throw error
    }
    if (binding.documentId !== documentId) {
      await this.quarantine(documentId, 'foreign-record')
      throw new ForeignBindingError('Package binding record belongs to a different document identity; it was quarantined')
    }
    return binding
  }

  /**
   * Resolve a binding back to verified package bytes AND the verified baseline
   * model. Both blobs are re-read and re-hashed from disk on every call, and
   * caller expectations stay strict, so stale candidates, tampered stores and
   * foreign-document bindings are refused after a restart.
   */
  async resolve(documentId: string, expected?: BindingExpectation): Promise<ResolvedBinding> {
    const binding = await this.load(documentId)
    if (!binding) throw new StaleBindingError('No package binding exists for this document')
    if (expected?.packageHash && expected.packageHash !== binding.packageHash) {
      throw new StaleBindingError('Package binding is stale: a newer package was expected')
    }
    if (expected?.modelHash && expected.modelHash !== binding.modelHash) {
      throw new StaleBindingError('Package binding is stale: a newer model revision was expected')
    }
    if (expected?.sourcePackageHash && expected.sourcePackageHash !== binding.sourcePackageHash) {
      throw new ForeignBindingError('Package binding belongs to a different source package')
    }
    const bytes = await this.resolveEntry(this.blobPath(binding.packageHash), MAX_PACKAGE_BYTES,
      binding.packageBytes, binding.packageHash, 'package blob', documentId)
    const modelBytes = await this.resolveEntry(this.modelPath(binding.modelHash), MAX_MODEL_BYTES,
      binding.modelBytes, binding.modelHash, 'model blob', documentId)
    let model: Record<string, unknown>
    try {
      model = JSON.parse(modelBytes.toString('utf8'))
    } catch {
      await this.quarantine(documentId, 'unparseable-model')
      throw new CorruptBindingError('Package binding model blob is not valid JSON; the binding was quarantined')
    }
    let derived: unknown
    if (binding.derivedHash) {
      const derivedBytes = await this.resolveEntry(this.derivedPath(binding.derivedHash), MAX_DERIVED_BYTES,
        binding.derivedBytes!, binding.derivedHash, 'derived blob', documentId)
      try {
        derived = JSON.parse(derivedBytes.toString('utf8'))
        validateStructuredValue(derived)
      } catch (error) {
        if (error instanceof CorruptBindingError) throw error
        await this.quarantine(documentId, 'unparseable-derived')
        throw new CorruptBindingError('Package binding derived blob is not valid bounded JSON; the binding was quarantined')
      }
    }
    return derived === undefined ? { binding, bytes, model } : { binding, bytes, model, derived }
  }

  /** Re-read and re-hash one referenced blob; any drift quarantines the binding. */
  private async resolveEntry(path: string, maxBytes: number,
      expectedBytes: number, expectedHash: string, label: string, documentId: string): Promise<Buffer> {
    let bytes: Buffer | undefined
    try {
      bytes = await this.readBounded(path, maxBytes, `Unsafe package binding ${label}`)
    } catch (error) {
      if (error instanceof CorruptBindingError) {
        await this.quarantine(documentId, `unsafe-${label.replace(' ', '-')}`)
        throw new CorruptBindingError(`Package binding ${label} is unsafe; the binding was quarantined`)
      }
      throw error
    }
    if (bytes === undefined) {
      await this.quarantine(documentId, `missing-${label.replace(' ', '-')}`)
      throw new CorruptBindingError(`Package binding ${label} is missing; the binding was quarantined`)
    }
    if (bytes.length !== expectedBytes || hashBytes(bytes) !== expectedHash) {
      await this.quarantine(documentId, `tampered-${label.replace(' ', '-')}`)
      throw new CorruptBindingError(`Package binding ${label} no longer matches its recorded hash; the binding was quarantined`)
    }
    return bytes
  }

  /** True when the binding still matches the package hash observed for the on-disk destination. */
  async matchesDisk(documentId: string, destinationPackageHash: string): Promise<boolean> {
    if (!HASH.test(destinationPackageHash)) return false
    const binding = await this.load(documentId)
    return !!binding && binding.packageHash === destinationPackageHash
  }

  /** Move a binding record aside without deleting anything. Returns the quarantine path. */
  async quarantine(documentId: string, _reason: string): Promise<string> {
    const path = this.bindingPath(documentId)
    const target = this.quarantinePath(`binding-${safeIdentifier(documentId)}`)
    try {
      await mkdir(join(this.directory, 'quarantine'), { recursive: true })
      await rename(path, target)
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
    }
    return target
  }

  /**
   * Bounded orphan sweep: quarantine bindings whose package or model blobs are
   * missing and report content hashes not referenced by any binding. Never
   * deletes bytes.
   */
  async sweepOrphans(knownDocumentIds?: readonly string[]): Promise<{
    quarantined: string[]; unreferencedBlobs: string[]; unreferencedModels: string[]; unreferencedDerived: string[]
  }> {
    const quarantined: string[] = []
    const referencedPackages = new Set<string>()
    const referencedModels = new Set<string>()
    const referencedDerived = new Set<string>()
    const ids = await this.listIds()
    const known = knownDocumentIds && new Set(knownDocumentIds)
    for (const id of ids.slice(0, MAX_SWEEP_ENTRIES)) {
      let binding: PackageBinding | undefined
      try { binding = await this.load(id) } catch { quarantined.push(id); continue }
      if (!binding) continue
      if (known && !known.has(id)) {
        await this.quarantine(id, 'unknown-document')
        quarantined.push(id)
        continue
      }
      const hasBlob = await this.entryExists(this.blobPath(binding.packageHash))
      const hasModel = await this.entryExists(this.modelPath(binding.modelHash))
      const hasDerived = !binding.derivedHash || await this.entryExists(this.derivedPath(binding.derivedHash))
      if (!hasBlob || !hasModel || !hasDerived) {
        await this.quarantine(id, 'missing-referenced-content')
        quarantined.push(id)
        continue
      }
      referencedPackages.add(binding.packageHash)
      referencedModels.add(binding.modelHash)
      if (binding.derivedHash) referencedDerived.add(binding.derivedHash)
    }
    const unreferencedBlobs = await this.unreferenced('packages', /^([a-f0-9]{64})\.docx$/, referencedPackages)
    const unreferencedModels = await this.unreferenced('models', /^([a-f0-9]{64})\.json$/, referencedModels)
    const unreferencedDerived = await this.unreferenced('derived', /^([a-f0-9]{64})\.json$/, referencedDerived)
    return { quarantined, unreferencedBlobs, unreferencedModels, unreferencedDerived }
  }

  private async entryExists(path: string): Promise<boolean> {
    try {
      const info = await lstat(path)
      return info.isFile() && !info.isSymbolicLink()
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return false
      throw error
    }
  }

  private async unreferenced(subdir: 'packages' | 'models' | 'derived', pattern: RegExp, referenced: Set<string>): Promise<string[]> {
    const path = join(this.directory, subdir)
    let entries: string[]
    try { entries = (await readdir(path)).slice(0, MAX_SWEEP_ENTRIES) } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return []
      throw error
    }
    const orphans: string[] = []
    for (const entry of entries) {
      const match = pattern.exec(entry)
      if (match && !referenced.has(match[1])) orphans.push(match[1])
    }
    return orphans
  }

  private async listIds(): Promise<string[]> {
    const bindingsDir = join(this.directory, 'bindings')
    let entries: string[]
    try { entries = (await readdir(bindingsDir)).slice(0, MAX_SWEEP_ENTRIES) } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return []
      throw error
    }
    const ids: string[] = []
    for (const entry of entries) {
      const match = /^([a-zA-Z0-9_-]{1,200})\.json$/.exec(entry)
      if (match) ids.push(match[1])
    }
    return ids
  }
}
