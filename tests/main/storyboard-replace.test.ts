/**
 * Bridge-level tests for the storyboard_replace tool: surgical find/replace on
 * the companion .storyboard.md file without rewriting the whole storyboard.
 * Follows the memory-bridge-flows harness (mocked electron, offline provider).
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import * as fs from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import { AgentBridge } from '../../src/main/agent-bridge'
import type { VcsEngine } from '../../src/main/vcs-engine'
import type { DocumentStore } from '../../src/main/document-store'
import { FileCapabilities } from '../../src/main/file-capabilities'

const harness = vi.hoisted(() => ({ userData: '' }))

vi.mock('electron', () => ({
  app: {
    getPath: () => harness.userData,
    getAppPath: () => harness.userData,
    isPackaged: false
  },
  safeStorage: {
    isEncryptionAvailable: () => true,
    encryptString: (value: string) => Buffer.from(value),
    decryptString: (value: Buffer) => value.toString()
  }
}))
vi.mock('../../src/main/rust-bridge', () => ({ isRustAvailable: () => false }))
vi.mock('../../src/main/memory/engine-availability', () => ({
  memoryEngineAvailability: () => ({ available: true, reason: null, detail: '' })
}))

let bridge: AgentBridge
let docFile: string
let sbFile: string

const STORYBOARD = [
  '# Chapter Outline',
  '',
  '## Chapter 1: The Spark of Ambition',
  '**Status:** Draft',
  'Rheine dreams of adventure.',
  '',
  '## Chapter 2: The Long Road',
  '**Status:** Outline',
  'The caravan leaves the mountains.'
].join('\n')

beforeEach(async () => {
  harness.userData = fs.mkdtempSync(join(tmpdir(), 'lexicon-sb-replace-'))
  vi.spyOn(console, 'log').mockImplementation(() => {})
  vi.spyOn(console, 'warn').mockImplementation(() => {})
  vi.spyOn(console, 'error').mockImplementation(() => {})
  bridge = new AgentBridge({} as VcsEngine, {} as DocumentStore)
  bridge.configure({ endpoint: 'https://provider.example.invalid/v1/chat/completions', model: 'gpt-4' })
  // The run scope supplies the document path the tool derives the companion
  // .storyboard.md path from.
  docFile = join(harness.userData, 'novel.docx')
  sbFile = join(harness.userData, 'novel.storyboard.md')
  fs.writeFileSync(docFile, 'placeholder', 'utf-8')
  fs.writeFileSync(sbFile, STORYBOARD, 'utf-8')
  const capabilities = new FileCapabilities()
  await capabilities.grant(1, docFile, ['read', 'write'])
  bridge.setStoryboardFileAccess((_rendererId, path, permission) => capabilities.storyboard(1, path, permission))
})

afterEach(() => {
  bridge.stopMnesis()
  vi.restoreAllMocks()
  fs.rmSync(harness.userData, { recursive: true, force: true })
})

async function runTool(args: Record<string, unknown>): Promise<Record<string, unknown>> {
  bridge.setPermissions({ storyboard: true })
  // Begin a run bound to the document so currentDocumentPath() resolves.
  const run = (bridge as unknown as { runs: { begin: (i: Record<string, unknown>) => { scope: import("../../src/main/memory/run-registry").RunScope; runId: string } } }).runs.begin({
    documentId: 'novel',
    documentPath: docFile
  })
  const { runWithScope } = await import('../../src/main/memory/run-context')
  const result = await runWithScope(run.scope, () => bridge.executeTool('storyboard_replace', args))
  return result as Record<string, unknown>
}

describe('storyboard_replace', () => {
  it('replaces the first occurrence only by default', async () => {
    const result = await runTool({ search: '**Status:** Draft', replace: '**Status:** Complete' })
    expect(result.success).toBe(true)
    expect(result.replaced).toBe(1)
    const updated = fs.readFileSync(sbFile, 'utf-8')
    expect(updated).toContain('**Status:** Complete')
    expect(updated).toContain('**Status:** Outline') // other statuses untouched
  })

  it('replaces every occurrence with all: true and reports the count', async () => {
    const result = await runTool({ search: 'Rheine', replace: 'Reine', all: true })
    expect(result.success).toBe(true)
    expect(result.replaced).toBe(1) // only one occurrence in this storyboard
    const updated = fs.readFileSync(sbFile, 'utf-8')
    expect(updated).not.toContain('Rheine')
    expect(updated).toContain('Reine')
  })

  it('fails with a case-mismatch hint instead of silently no-oping', async () => {
    const result = await runTool({ search: '**status:** draft', replace: '**Status:** Complete' })
    expect(result.success).toBe(false)
    expect(String(result.error)).toContain('not found')
    expect(String(result.error)).toContain('closest match') // near-miss context
    // File untouched on failure.
    expect(fs.readFileSync(sbFile, 'utf-8')).toBe(STORYBOARD)
  })

  it('leaves the file untouched when the search text is absent', async () => {
    const result = await runTool({ search: 'This text does not exist anywhere', replace: 'x' })
    expect(result.success).toBe(false)
    expect(String(result.error)).toContain('not found')
    expect(fs.readFileSync(sbFile, 'utf-8')).toBe(STORYBOARD)
  })

  it('reports a helpful error when no storyboard exists yet', async () => {
    fs.rmSync(sbFile)
    const result = await runTool({ search: 'anything', replace: 'x' })
    expect(result.success).toBe(false)
    expect(String(result.error)).toContain('No storyboard exists yet')
  })

  it('emits storyboard-updated so an open editor view refreshes', async () => {
    const emitted: Array<Record<string, unknown>> = []
    const send = (bridge as unknown as { send: (ch: string, data: Record<string, unknown>) => void }).send.bind(bridge)
    ;(bridge as unknown as { send: (ch: string, data: Record<string, unknown>) => void }).send = (ch, data) => {
      if (ch === 'storyboard-updated') emitted.push(data)
      else send(ch, data)
    }
    await runTool({ search: '**Status:** Draft', replace: '**Status:** Complete' })
    expect(emitted.length).toBe(1)
    expect(String(emitted[0]?.path)).toBe(sbFile)
  })

  it('requires the storyboard permission category', async () => {
    bridge.setPermissions({ storyboard: false })
    const run = (bridge as unknown as { runs: { begin: (i: Record<string, unknown>) => { scope: import("../../src/main/memory/run-registry").RunScope; runId: string } } }).runs.begin({
      documentId: 'novel',
      documentPath: docFile
    })
    const { runWithScope } = await import('../../src/main/memory/run-context')
    const result = await runWithScope(run.scope, () =>
      bridge.executeTool('storyboard_replace', { search: '**Status:** Draft', replace: '**Status:** Complete' })
    )
    // Without permission and without a window to approve, the tool refuses.
    expect(String((result as Record<string, unknown>).error)).toContain('requires approval')
    expect(fs.readFileSync(sbFile, 'utf-8')).toBe(STORYBOARD)
  })
})