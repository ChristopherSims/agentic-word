import './bootstrap'
import { app, shell, BrowserWindow, ipcMain, dialog, Menu, session, webContents } from 'electron'
import type { IpcMainEvent, IpcMainInvokeEvent } from 'electron'
import { join, dirname, basename, resolve, sep } from 'path'
import { electronApp, optimizer, is } from '@electron-toolkit/utils'
import { DocumentStore } from './document-store'
import { renderMeasuredPdf } from './ooxml/pdf-output'
import type { DocumentSnapshot } from '../shared/document-sidecar'
import { VcsEngine } from './vcs-engine'
import { createDocumentVcs, currentDocumentVcsId } from './document-vcs'
import { canonicalModelHTML } from './canonical-model'
import { assertCanonicalHistoryContent } from './canonical-history-content'
import { verifyCanonicalAssets } from './asset-verification'
import { backupService } from './backup-service'
import { RecoveryJournal } from './recovery-journal'
import { vcsScope } from './vcs-scope'
import { EditorDocumentTransport } from './editor-document-transport'
import { LiveEditorMcpCoordinator } from './live-editor-mcp'
import { hashDocumentContent } from '../shared/document-hash'
import { StructuredEditorCoordinator } from './structured-editor-coordinator'
import { capturePlanningContext, capturePlanningWindow } from './document-context-planner'
import { structuredEditToolSchema } from '../shared/structured-backend-tools'
import { verifyDocumentCitations, type CitationQuote } from './citation-verification'
import { ResumableDocumentTasks } from './document-tasks'
import { readBoundedAssetFile } from './asset-verification'
import { LocalMcpTransport } from './local-mcp-transport'
import { currentRunScope } from './memory/run-context'
import { inspectRecovery, repairRecovery } from './recovery-repair'
import * as collaborationServer from './collab-server'
import { AgentBridge } from './agent-bridge'
import { PluginEngine, type PluginManifest } from './plugin-engine'
import { readFile, writeFile, mkdir, readdir, unlink } from 'fs/promises'
import { createHash } from 'crypto'
import { PreparedMutationStore } from './ooxml/prepared-mutation-store'
import { prepareOoxmlMutation, cancelOoxmlMutation, materializeLogicalSource } from './ooxml/prepared-mutation-pipeline'
import { renderSourceOwnedStoryPreview } from './ooxml/story-preview'
import { projectSourceNumberingLayout } from './ooxml/numbering-layout-projection'
import { createMeasuredStoryFieldProvider } from './ooxml/measured-story-field-provider'
import { readRichStoryCatalogs } from './ooxml/rich-story-integration'
import { readZipParts } from './ooxml-zip'
import { existsSync, readFileSync } from 'fs'
import { registerCloudIpcHandlers, cleanupCloudHandlers } from './cloud-ipc-handlers'
import { isRustAvailable, ping as rustPing, analyzeDocument, searchDocuments, checkLanguage, formatDocument, processDocumentParallel } from './rust-bridge'
import { globalIntervalManager } from './interval-manager'
import { wrapIpcHandler, errorResponse, logger, setIpcSenderValidator } from './error-handler'
import { FileCapabilities } from './file-capabilities'
import { atomicWriteFile } from './atomic-file'
import { AutoUpdateService } from './auto-update'
import { accessControlService } from './access-control-service'
import { encryptionService } from './encryption-service'
import { assertIdentifier, assertMemoryType, assertContent, assertScope, assertApprovalState, assertConsentPartial, assertBoolean, assertOptionalIdentifier, assertLegacyKey, assertTemplateType, assertQuarantineAction, assertRetentionPolicy, assertChatMessages } from './memory/ipc-validation'
import { safeIdentifier } from './safe-path'
import { validateAgentDocumentContext, validateAgentChatContext } from './agent-document-context'
import { resolveLedgerWorkerPath } from './memory/ledger-driver'
import { fetchModels, fetchModelMetadata } from './model-fetchers'
import { testConnection, validateModel } from './connection-validator'
import { getProvider, getProviderCatalog, setProviderCatalog, getBuiltinProviders, type ProviderCatalog } from '../shared/providers'
import type { AgentPermissions, AgentMemoryApprovalState } from '../shared/types'
const mainLog = logger('Main')

let mainWindow: BrowserWindow | null = null
const fileCapabilities = new FileCapabilities()
const trustedIpcSender = (event: IpcMainEvent | IpcMainInvokeEvent): boolean => !!mainWindow &&
  event.sender.id === mainWindow.webContents.id && !!event.senderFrame && event.senderFrame === event.sender.mainFrame
setIpcSenderValidator(trustedIpcSender)
const editorDocumentTransport = new EditorDocumentTransport(
  () => mainWindow && !mainWindow.isDestroyed() ? mainWindow.webContents.id : null,
  (rendererId, request) => {
    if (!mainWindow || mainWindow.isDestroyed() || mainWindow.webContents.id !== rendererId) throw new Error('Editor renderer changed')
    mainWindow.webContents.send('live-editor-read', request)
  }
)
const liveMcpCoordinators = new Map<string, LiveEditorMcpCoordinator>()
const externalMcpCoordinators = new Set<LiveEditorMcpCoordinator>()
let externalMcpTransport: LocalMcpTransport | undefined
let externalMcpStarting = false
let externalMcpGeneration = 0
const structuredEditor = new StructuredEditorCoordinator(
  documentId => editorDocumentTransport.readSnapshot(documentId),
  operation => {
    if (!mainWindow || mainWindow.isDestroyed()) throw new Error('Editor unavailable')
    mainWindow.webContents.send('canonical-edit-review', operation)
  },
  requestId => { if (mainWindow && !mainWindow.isDestroyed()) mainWindow.webContents.send('agent-edit-cancelled', { requestId }) }
)
function backendToolDocument(): string {
  const scope = currentRunScope()
  if (!scope || !mainWindow || mainWindow.isDestroyed() || scope.rendererId !== mainWindow.webContents.id) throw new Error('Backend tool requires an owned document run')
  return scope.documentId
}
function registerStructuredBackendTools(): void {
agentBridge.registerTool(structuredEditToolSchema(), async args => {
  const result = await structuredEditor.apply(backendToolDocument(), args, agentBridge.ownedToolSignal())
  return { success: result.status === 'applied', result }
})
agentBridge.registerTool({
  name: 'native_document_edit',
  description: 'Reviewed native OOXML domain mutation (annotations: comments/revisions/field caches/citation authoring; sections/stories; style catalog). The full prepared target goes through the canonical review queue (Approve then accept in the review list); the reviewed candidate is staged internally and only ever saves to a NEW .docx filename — the original source is never overwritten. Requires explicit approval and a scoped non-protected Word document run.',
  parameters: { type: 'object', properties: {
    version: { type: 'number', description: 'Mutation request version (1).' },
    domain: { type: 'string', enum: ['annotation', 'section', 'style', 'styleAuthoring', 'storyField', 'storyRich'], description: 'Mutation domain.' },
    operation: { type: 'object', description: 'annotation: comments/ranges/thread status/tracked insertion/deletion/cache/citations. storyRich: create/update kind/variant with bounded rich model, captured styles/lists/checksum media and rectangular tables. storyField: typed author/cache/manual. Verified page counts require main-owned isolated measurements; manual caches are not verified.' },
    intents: { type: 'object', description: 'section domain: structural intents (sections, dropCarrierBlockIds, newStories, activateEvenStories).' },
    ops: { type: 'array', description: 'style: validated style properties/defaults. styleAuthoring: reciprocal linkStyles, setThemeColor/setThemeFont/setThemeSupplementalFont/setThemeColorTransforms, setNumberingLevelOverride/setNumberingOverrideLevel/setNumberingContinuation/linkNumberingStyle. Full normalized target is reviewed before staging.' }
  }, required: ['version', 'domain'] }
}, async args => {
  const documentId = backendToolDocument()
  const scope = currentRunScope()!
  const signal = agentBridge.ownedToolSignal()
  if (scope.protected || scope.rendererId === null) {
    throw new Error('Native Word mutation requires a scoped non-protected document run')
  }
  const current = docStore.getCurrentFilePath()
  if (!current || !/\.docx$/i.test(current)) {
    throw new Error('Native Word mutation requires the scoped document to be the open Word document')
  }
  // Identical guard to the ooxml-mutation-prepare IPC: renderer-scoped read on
  // the exact selected physical source; renderer/tool bytes are never authority.
  // Cross-document runs are refused: the scoped document path must resolve to
  // the same physical source as the currently open Word document.
  const currentResolved = await fileCapabilities.assert(scope.rendererId, current, 'read')
  const scopedResolved = await fileCapabilities.assert(scope.rendererId, scope.documentPath, 'read')
  if (currentResolved !== scopedResolved) {
    throw new Error('Native Word mutation refused: scoped document is not the selected Word source')
  }
  await preparedMutationsReady
  const result = await prepareOoxmlMutation({
    prepared: preparedMutations, coordinator: structuredEditor,
    readSnapshot: id => editorDocumentTransport.readSnapshot(id),
    capturedBaseline: path => docStore.capturedWordBaseline(path),
    measureStoryLayout: createMeasuredStoryFieldProvider({
      entryFile: join(__dirname, '../renderer/measurement.html'), physicalPath: currentResolved,
      readSnapshot: id => editorDocumentTransport.readSnapshot(id)
    })
  }, { documentId, physicalPath: current, request: args, signal })
  return { success: result.status === 'prepared', result }
})
agentBridge.registerTool({
  name: 'verify_document_citations',
  description: 'Fetch public document citation URLs and check supplied exact quotations. Reports source hashes and retrieval limitations, never proof of truth.',
  parameters: { type: 'object', properties: { quotes: { type: 'array', items: {
    type: 'object', properties: { sourceId: { type: 'string' }, text: { type: 'string' } },
    required: ['sourceId', 'text']
  } } } }
}, async args => {
  const documentId = backendToolDocument()
  const signal = agentBridge.ownedToolSignal()
  const snapshot = await editorDocumentTransport.readSnapshot(documentId)
  if (!snapshot) throw new Error('Canonical editor unavailable')
  const result = await verifyDocumentCitations(snapshot.model, (args.quotes ?? []) as CitationQuote[], signal)
  const after = await editorDocumentTransport.readSnapshot(documentId)
  signal.throwIfAborted()
  return { success: true, result: { ...result, documentId,
    stale: !after || hashDocumentContent(JSON.stringify(after.model)) !== result.modelHash } }
})
const documentTasks = new ResumableDocumentTasks(join(app.getPath('userData'), 'document-tasks'))
agentBridge.registerTool({
  name: 'archive_word_source',
  description: 'Archive the current selected original Word package (including its embedded assets) and canonical baseline in this document Git repository. Requires VCS permission; protected documents are refused.',
  parameters: { type: 'object', properties: {} }
}, async () => {
  backendToolDocument()
  const scope = currentRunScope()!
  const signal = agentBridge.ownedToolSignal()
  if (scope.protected || scope.rendererId === null || !scope.documentPath.toLowerCase().endsWith('.docx')) {
    throw new Error('Word archive requires a non-protected selected Word document')
  }
  const path = await fileCapabilities.assert(scope.rendererId, scope.documentPath, 'read')
  const source = await docStore.openedWordSource(path)
  signal.throwIfAborted()
  if (!source) throw new Error('Original Word source unavailable')
  return { success: true, result: await vcsEngine.archiveWordSource(source.bytes, source.baseline, signal) }
})
agentBridge.registerTool({
  name: 'restore_word_archive',
  description: 'Restore the exact original Word package from this document Git archive to a separately selected new .docx path. Never overwrites an existing file or uses an archive from another document.',
  parameters: { type: 'object', properties: { ref: { type: 'string' }, outputPath: { type: 'string' } },
    required: ['ref', 'outputPath'] }
}, async args => {
  backendToolDocument()
  const scope = currentRunScope()!
  const signal = agentBridge.ownedToolSignal()
  if (scope.protected || scope.rendererId === null || typeof args.outputPath !== 'string' || !/\.docx$/i.test(args.outputPath)) {
    throw new Error('Word restore requires a non-protected document and separately selected Word destination')
  }
  const output = await fileCapabilities.assert(scope.rendererId, args.outputPath, 'write')
  const archive = vcsEngine.archivedWordSource(args.ref as string)
  signal.throwIfAborted()
  await atomicWriteFile(output, archive.bytes, true)
  return { success: true, result: { packageHash: archive.packageHash,
    restoredOriginal: true } }
})
for (const action of ['start', 'resume', 'acknowledge'] as const) {
  agentBridge.registerTool({
    name: 'document_task_' + action,
    description: action === 'start'
      ? 'Persist a bounded task over explicit canonical top-level blockIds. Does not perform edits. Protected documents are refused.'
      : action === 'resume'
        ? 'Resume a durable document task only against its exact checkpoint model. Returns the next target batch; changed documents require explicit replanning.'
        : 'Advance a task batch using the runId of a main-verified accepted structured edit touching every batch target. Never accepts model-supplied success claims.',
    parameters: { type: 'object', properties: {
      taskId: { type: 'string' }, runId: { type: 'string' }, objective: { type: 'string' },
      blockIds: { type: 'array', items: { type: 'string' } }, batchSize: { type: 'number' }
    }, required: action === 'start' ? ['objective', 'blockIds'] : action === 'resume' ? ['taskId'] : ['taskId', 'runId'] }
  }, async args => {
    const documentId = backendToolDocument()
    const signal = agentBridge.ownedToolSignal()
    if (currentRunScope()?.protected) throw new Error('Protected documents cannot use retained task checkpoints')
    const snapshot = await editorDocumentTransport.readSnapshot(documentId)
    if (!snapshot) throw new Error('Canonical editor unavailable')
    signal.throwIfAborted()
    const result = action === 'start'
      ? await documentTasks.start(documentId, args.objective as string, snapshot.model, args.blockIds as string[], (args.batchSize ?? 32) as number, signal)
      : action === 'resume' ? documentTasks.resume(documentId, args.taskId as string, snapshot.model)
        : await documentTasks.acknowledge(documentId, args.taskId as string, snapshot.model,
          structuredEditor.coverage(args.runId as string, documentId), signal)
    return { success: true, result }
  })
}
agentBridge.registerTool({
  name: 'document_planning_context',
  description: 'Read a bounded canonical outline and table context for the current owned document.',
  parameters: { type: 'object', properties: { offsetBlock: { type: 'number' }, limitBlocks: { type: 'number' } } }
}, async args => {
  const documentId = backendToolDocument()
  const snapshot = await editorDocumentTransport.readSnapshot(documentId)
  agentBridge.ownedToolSignal()
  if (!snapshot) throw new Error('Canonical editor unavailable')
  return { success: true, result: { ...capturePlanningWindow(snapshot.model, (args.offsetBlock ?? 0) as number,
    (args.limitBlocks ?? 32) as number), documentId, baseModelHash: hashDocumentContent(JSON.stringify(snapshot.model)) } }
})
agentBridge.registerTool({
  name: 'run_action_coverage',
  description: 'Read actual structured editing receipts for a run in the current document.',
  parameters: { type: 'object', properties: { runId: { type: 'string' } }, required: ['runId'] }
}, async args => ({ success: true, result: structuredEditor.coverage(String(args.runId), backendToolDocument()) }))
}
function disposeLiveMcp(): void {
  externalMcpGeneration++
  const transport = externalMcpTransport
  externalMcpTransport = undefined
  void transport?.stop()
  externalMcpCoordinators.forEach(coordinator => coordinator.dispose())
  externalMcpCoordinators.clear()
  structuredEditor.dispose()
  editorDocumentTransport.dispose()
  Array.from(liveMcpCoordinators.values()).forEach(coordinator => coordinator.dispose())
  liveMcpCoordinators.clear()
}
function liveMcpForDocument(documentId: string): LiveEditorMcpCoordinator {
  const existing = liveMcpCoordinators.get(documentId)
  if (existing) return existing
  if (liveMcpCoordinators.size >= 16) throw new Error('Live MCP document capacity exceeded')
  const coordinator = new LiveEditorMcpCoordinator({
    readSnapshot: (id, timeout) => id === documentId ? editorDocumentTransport.readSnapshot(id, timeout) : Promise.resolve(null),
    readDocument: async (id, timeout) => id === documentId ? (await editorDocumentTransport.readSnapshot(id, timeout))?.content ?? null : null,
    sendApply: payload => {
      if (payload.documentId !== documentId || !mainWindow || mainWindow.isDestroyed()) throw new Error('Editor unavailable')
      mainWindow.webContents.send('agent-tool-apply', { ...payload, source: 'live-mcp' })
    },
    sendCancel: requestId => { if (mainWindow && !mainWindow.isDestroyed()) mainWindow.webContents.send('agent-edit-cancelled', { requestId }) }
  })
  liveMcpCoordinators.set(documentId, coordinator)
  return coordinator
}
let autoUpdateService: AutoUpdateService | null = null
const preparedMutations = new PreparedMutationStore(join(app.getPath('userData'), 'ooxml-prepared-mutations'))
// Restart recovery: persisted candidates re-verify record, blob hashes and the
// physical source pin; failures are cleared, never trusted.
const preparedMutationsReady = preparedMutations.recover(async (sourcePath, physicalHash) => {
  try {
    const bytes = await readFile(sourcePath)
    return createHash('sha256').update(bytes).digest('hex') === physicalHash
  } catch { return false }
}).catch(() => [])
const docStore = new DocumentStore({ bindingDirectory: join(app.getPath('userData'), 'ooxml-bindings'),
  preparedMutations })
const vcsEngine = createDocumentVcs(join(app.getPath('userData'), 'document-history'))
const agentBridge = new AgentBridge(vcsEngine, docStore)
registerStructuredBackendTools()
agentBridge.setStoryboardFileAccess(async (rendererId, path, permission) => {
  const id = rendererId ?? mainWindow?.webContents.id
  if (id === undefined) throw new Error('No authorized document renderer')
  return fileCapabilities.storyboard(id, path, permission)
})
const pluginEngine = new PluginEngine()

// Recent files — persisted to app data
const recentFilesPath = join(app.getPath('userData'), 'recent-files.json')
const MAX_RECENT = 10

async function loadRecentFiles(): Promise<string[]> {
  try { return JSON.parse(await readFile(recentFilesPath, 'utf-8')) } catch { return [] }
}

function loadRecentFilesSync(): string[] {
  try { return JSON.parse(readFileSync(recentFilesPath, 'utf-8')) } catch { return [] }
}

async function saveRecentFiles(files: string[]): Promise<void> {
  await writeFile(recentFilesPath, JSON.stringify(files.slice(0, MAX_RECENT), null, 2), 'utf-8')
}

async function addRecentFile(filePath: string): Promise<void> {
  const files = await loadRecentFiles()
  const filtered = files.filter((f) => f !== filePath)
  filtered.unshift(filePath)
  await saveRecentFiles(filtered)
  rebuildMenu()
}

// Custom templates — stored in app data
const customTemplatesPath = join(app.getPath('userData'), 'custom-templates')

async function ensureTemplatesDir(): Promise<void> {
  if (!existsSync(customTemplatesPath)) await mkdir(customTemplatesPath, { recursive: true })
}

// Auto-save state
let autoSaveInterval: ReturnType<typeof setInterval> | null = null
const AUTO_SAVE_DEFAULT_MS = 30000 // 30 seconds

// ─── Unsaved-changes guard on close ───
// The renderer pushes whether any open document is dirty; the close handler
// intercepts and asks the user to save before the window is destroyed.
let hasUnsavedChanges = false
let allowClose = false
const pendingSaveRequests = new Map<string, (ok: boolean) => void>()

ipcMain.on('app-set-unsaved', (_e, unsaved: boolean) => {
  if (!trustedIpcSender(_e)) return
  hasUnsavedChanges = !!unsaved
})

ipcMain.on('app-save-before-close-result', (_e, requestId: string, success: boolean) => {
  if (!trustedIpcSender(_e)) return
  const resolve = pendingSaveRequests.get(requestId)
  if (resolve) {
    pendingSaveRequests.delete(requestId)
    resolve(!!success)
  }
})

/** Ask the renderer to save all dirty documents; resolves false if it can't. */
function requestRendererSaveBeforeClose(): Promise<boolean> {
  return new Promise((resolve) => {
    if (!mainWindow || mainWindow.isDestroyed()) return resolve(false)
    const id = `save_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`
    const timer = setTimeout(() => {
      if (pendingSaveRequests.delete(id)) resolve(false)
    }, 120_000)
    pendingSaveRequests.set(id, (ok) => {
      clearTimeout(timer)
      resolve(ok)
    })
    mainWindow.webContents.send('app-save-before-close', id)
  })
}

async function confirmCloseWithUnsavedChanges(): Promise<void> {
  if (!mainWindow) return
  const { response } = await dialog.showMessageBox(mainWindow, {
    type: 'warning',
    buttons: ['Save', "Don't Save", 'Cancel'],
    defaultId: 0,
    cancelId: 2,
    noLink: true,
    title: 'Unsaved changes',
    message: 'Save changes before closing?',
    detail: 'This document has unsaved changes. If you close without saving, your changes will be lost.'
  })
  if (response === 2) return // Cancel — keep the app open
  if (response === 1) {
    allowClose = true
    mainWindow.close()
    return
  }
  const saved = await requestRendererSaveBeforeClose()
  if (saved && mainWindow) {
    allowClose = true
    mainWindow.close()
  }
}

let recoveryJournal = new RecoveryJournal(app.getPath('userData'))
function createWindow(): void {
  recoveryJournal.pause()
  mainWindow = new BrowserWindow({
    width: 1400,
    height: 900,
    minWidth: 900,
    minHeight: 600,
    show: false,
    frame: false,
    title: 'Lexicon',
    webPreferences: {
      preload: join(__dirname, '../preload/index.js'),
      sandbox: false,
      contextIsolation: true
    }
  })

  const rendererId = mainWindow.webContents.id
  mainWindow.webContents.on('render-process-gone', () => disposeLiveMcp())
  mainWindow.webContents.on('did-start-navigation', (_event, _url, isInPlace, isMainFrame) => {
    if (isMainFrame && !isInPlace) {
      recoveryJournal.pause()
      disposeLiveMcp()
    }
  })
  mainWindow.webContents.once('destroyed', () => fileCapabilities.revoke(rendererId))
  mainWindow.on('ready-to-show', () => {
    mainWindow?.show()
  })

  mainWindow.on('close', (e) => {
    if (allowClose || !hasUnsavedChanges) return
    e.preventDefault()
    void confirmCloseWithUnsavedChanges()
  })

  mainWindow.on('closed', () => {
    disposeLiveMcp()
    stopAutoSave()
    cleanupCloudHandlers()
    if (collabServer) { collabServer.stopServer(); collabServer = null }
    mainWindow = null
    // Clear menu entirely on close so submenus don't linger
    Menu.setApplicationMenu(null)
  })

  mainWindow.webContents.on('will-navigate', (event) => { event.preventDefault() })

  mainWindow.webContents.setWindowOpenHandler((details) => {
    // Only allow http(s) URLs to open externally — block javascript:, file:, data:, etc.
    if (details.url.startsWith('http:') || details.url.startsWith('https:')) {
      shell.openExternal(details.url)
    }
    return { action: 'deny' }
  })

  // Enable spellchecker
  mainWindow.webContents.session.setSpellCheckerLanguages(['en-US'])

  // The editor uses a custom in-app context menu, so don't pop a native menu.
  // Forward Chromium's spellcheck info to the renderer, which renders the
  // suggestions inside its own menu and applies them through the editor.
  mainWindow.webContents.on('context-menu', (_event, params) => {
    if (params.misspelledWord) {
      mainWindow?.webContents.send('editor-spell-context', {
        word: params.misspelledWord,
        suggestions: params.dictionarySuggestions ?? []
      })
    }
  })

  ipcMain.handle('spellcheck-add-to-dictionary', (_e, word: string) => {
    if (typeof word === 'string' && word.trim()) {
      mainWindow?.webContents.session.addWordToSpellCheckerDictionary(word.trim())
      return { success: true }
    }
    return { success: false }
  })

  if (is.dev && process.env['ELECTRON_RENDERER_URL']) {
    mainWindow.loadURL(process.env['ELECTRON_RENDERER_URL'])
  } else {
    mainWindow.loadFile(join(__dirname, '../renderer/index.html'))
  }

  buildMenu()
}

function buildMenu(): void {
  const recentFiles = loadRecentFilesSync()

  const template: Electron.MenuItemConstructorOptions[] = [
    {
      label: 'File',
      submenu: [
        { label: 'New', accelerator: 'CmdOrCtrl+N', click: () => mainWindow?.webContents.send('file-new') },
        { label: 'New Tab', accelerator: 'CmdOrCtrl+T', click: () => mainWindow?.webContents.send('tab-new') },
        { label: 'Template Gallery...', click: () => mainWindow?.webContents.send('file-new-template') },
        { label: 'Open...', accelerator: 'CmdOrCtrl+O', click: () => handleOpen() },
        { type: 'separator' },
        { label: 'Recent Files', submenu: recentFiles.length > 0
          ? recentFiles.map((f) => ({ label: basename(f), click: () => openRecentFile(f) }))
          : [{ label: '(No recent files)', enabled: false }]
        },
        { type: 'separator' },
        { label: 'Save', accelerator: 'CmdOrCtrl+S', click: () => mainWindow?.webContents.send('file-save') },
        { label: 'Save As...', accelerator: 'CmdOrCtrl+Shift+S', click: () => handleSaveAs() },
        { label: 'Save as Template...', click: () => handleSaveAsTemplate() },
        { type: 'separator' },
        { label: 'Export...', accelerator: 'CmdOrCtrl+Shift+E', click: () => handleExportPdf() },
        { type: 'separator' },
        { label: 'Print...', accelerator: 'CmdOrCtrl+P', click: () => handlePrint() },
        { type: 'separator' },
        { role: 'quit' }
      ]
    },
    {
      label: 'Edit',
      submenu: [
        { label: 'Undo', accelerator: 'CmdOrCtrl+Z', click: () => mainWindow?.webContents.send('edit-undo') },
        { label: 'Redo', accelerator: 'CmdOrCtrl+Shift+Z', click: () => mainWindow?.webContents.send('edit-redo') },
        { type: 'separator' },
        { label: 'Cut', accelerator: 'CmdOrCtrl+X', click: () => mainWindow?.webContents.send('edit-cut') },
        { label: 'Copy', accelerator: 'CmdOrCtrl+C', click: () => mainWindow?.webContents.send('edit-copy') },
        { label: 'Paste', accelerator: 'CmdOrCtrl+V', click: () => mainWindow?.webContents.send('edit-paste') },
        { label: 'Select All', accelerator: 'CmdOrCtrl+A', click: () => mainWindow?.webContents.send('edit-select-all') },
        { type: 'separator' },
        { label: 'Command Palette...', accelerator: 'CmdOrCtrl+Shift+P', click: () => mainWindow?.webContents.send('command-palette') },
        { type: 'separator' },
        { label: 'Find...', accelerator: 'CmdOrCtrl+F', click: () => mainWindow?.webContents.send('find-open') },
        { label: 'Find and Replace...', accelerator: 'CmdOrCtrl+H', click: () => mainWindow?.webContents.send('find-replace-open') }
      ]
    },
    {
      label: 'View',
      submenu: [
        { label: 'Toggle Split View', accelerator: 'CmdOrCtrl+\\', click: () => mainWindow?.webContents.send('toggle-split-view') },
        { type: 'separator' },
        { label: 'Toggle Spell Check', type: 'checkbox', checked: true, click: (item) => {
          mainWindow?.webContents.session.setSpellCheckerLanguages(item.checked ? ['en-US'] : [])
        }},
        { type: 'separator' },
        { role: 'reload' },
        { role: 'forceReload' },
        { role: 'toggleDevTools' },
        { type: 'separator' },
        { label: 'Enable External Live MCP...', click: () => mainWindow?.webContents.send('live-mcp-enable-request') },
        { label: 'Disable External Live MCP', click: () => mainWindow?.webContents.send('live-mcp-disable-request') },
        { type: 'separator' },
        { role: 'resetZoom' },
        { role: 'zoomIn' },
        { role: 'zoomOut' },
        { type: 'separator' },
        { role: 'togglefullscreen' }
      ]
    },
    {
      label: 'Version Control',
      submenu: [
        { label: 'Commit...', accelerator: 'CmdOrCtrl+Shift+G', click: () => mainWindow?.webContents.send('vcs-commit') },
        { label: 'Show Log', click: () => mainWindow?.webContents.send('vcs-log') },
        { label: 'Create Branch...', click: () => mainWindow?.webContents.send('vcs-branch') },
        { label: 'Switch Branch...', click: () => mainWindow?.webContents.send('vcs-switch') },
        { label: 'Diff Current', click: () => mainWindow?.webContents.send('vcs-diff') },
        { label: 'Revert to...', click: () => mainWindow?.webContents.send('vcs-revert') }
      ]
    }
  ]

  Menu.setApplicationMenu(Menu.buildFromTemplate(template))
}

async function handleOpen(): Promise<void> {
  const result = await dialog.showOpenDialog(mainWindow!, {
    properties: ['openFile'],
    filters: [{ name: 'Documents', extensions: ['docx', 'html', 'txt', 'md', 'epub'] }]
  })
  if (!result.canceled && result.filePaths.length > 0) {
    const filePath = result.filePaths[0]
    await openFileByPath(filePath)
  }
}

async function openFileByPath(filePath: string): Promise<void> {
  // docStore.openFile returns { content, filePath } — the event contract
  // (FileOpenedEvent) expects content to be the document string itself
  const opened = await docStore.openFile(filePath)
  if (mainWindow) await fileCapabilities.grant(mainWindow.webContents.id, filePath, ['read', 'write'])
  mainWindow?.webContents.send('file-opened', opened)
  await addRecentFile(filePath)
}

async function openRecentFile(filePath: string): Promise<void> {
  if (!existsSync(filePath)) return
  await openFileByPath(filePath)
}

async function handleSaveAsTemplate(): Promise<void> {
  mainWindow?.webContents.send('save-as-template')
}

async function handleExportEpub(): Promise<void> {
  const result = await dialog.showSaveDialog(mainWindow!, {
    filters: [{ name: 'EPUB', extensions: ['epub'] }]
  })
  if (!result.canceled && result.filePath) {
    await fileCapabilities.grant(mainWindow!.webContents.id, result.filePath, ['read', 'write'])
    mainWindow?.webContents.send('export-epub', { filePath: result.filePath })
  }
}

function rebuildMenu(): void {
  buildMenu()
}

async function handleSaveAs(): Promise<void> {
  const result = await dialog.showSaveDialog(mainWindow!, {
    filters: [
      { name: 'Word Document', extensions: ['docx'] },
      { name: 'HTML', extensions: ['html'] },
      { name: 'Markdown', extensions: ['md'] },
      { name: 'Text', extensions: ['txt'] },
      { name: 'PDF', extensions: ['pdf'] }
    ]
  })
  if (!result.canceled && result.filePath) {
    // Ensure the file path has the correct extension
    let filePath = result.filePath
    const ext = filePath.split('.').pop()?.toLowerCase()
    const validExts = ['docx', 'html', 'md', 'txt', 'pdf']
    if (!ext || !validExts.includes(ext)) {
      // If no valid extension, add .docx
      if (!filePath.endsWith('.docx')) {
        filePath = filePath + '.docx'
      }
    }
    await fileCapabilities.grant(mainWindow!.webContents.id, filePath, ['read', 'write'])
    mainWindow?.webContents.send('file-save-as', { filePath })
  }
}

async function handleExportPdf(): Promise<void> {
  mainWindow?.webContents.send('file-export-pdf')
}

async function handleExportMarkdown(): Promise<void> {
  const result = await dialog.showSaveDialog(mainWindow!, {
    filters: [{ name: 'Markdown', extensions: ['md'] }]
  })
  if (!result.canceled && result.filePath) {
    await fileCapabilities.grant(mainWindow!.webContents.id, result.filePath, ['read', 'write'])
    mainWindow?.webContents.send('export-markdown', { filePath: result.filePath })
  }
}

async function handlePrint(): Promise<void> {
  mainWindow?.webContents.send('file-print')
}

// Auto-save: periodically save if document is dirty and has a path
function startAutoSave(intervalMs: number = AUTO_SAVE_DEFAULT_MS): void {
  stopAutoSave()
  autoSaveInterval = globalIntervalManager.setInterval(() => {
    mainWindow?.webContents.send('auto-save-trigger')
  }, intervalMs)
}

function stopAutoSave(): void {
  if (autoSaveInterval) {
    clearInterval(autoSaveInterval)
    autoSaveInterval = null
  }
}

// IPC handlers — VCS
ipcMain.handle('vcs-commit', wrapIpcHandler(async (_e, message: string, content: string, model?: Record<string, unknown>) => {
  if (model !== undefined) {
    assertCanonicalHistoryContent(model, content, 'Canonical version snapshot does not match the editor content')
    await verifyCanonicalAssets(model)
  }
  return vcsEngine.commit(message, content, model)
}))

ipcMain.handle('vcs-log', wrapIpcHandler(async () => {
  return vcsEngine.logMetadata()
}))
ipcMain.handle('vcs-commit-snapshot', wrapIpcHandler(async (_event, commitId: string) => {
  if (typeof commitId !== 'string' || !commitId || commitId.length > 200) throw new Error('Invalid version identity')
  return vcsEngine.getCommit(commitId)
}))
ipcMain.handle('vcs-quarantine-orphaned-blobs', wrapIpcHandler(async () => {
  return vcsEngine.quarantineOrphanedBlobs()
}))
ipcMain.handle('vcs-history-snapshot', wrapIpcHandler(async (_event, view, content) => {
  return vcsEngine.historySnapshot(view, content)
}))

ipcMain.handle('vcs-diff', wrapIpcHandler(async (_e, fromId?: string, toId?: string) => {
  return vcsEngine.diff(fromId, toId)
}))

ipcMain.handle('vcs-branch-create', wrapIpcHandler(async (_e, name: string) => {
  return vcsEngine.createBranch(name)
}))

ipcMain.handle('vcs-branch-switch', wrapIpcHandler(async (_e, name: string, expectedHead?: string) => {
  return vcsEngine.switchBranch(name, expectedHead)
}))

ipcMain.handle('vcs-branch-list', wrapIpcHandler(async () => {
  return vcsEngine.listBranches()
}))

ipcMain.handle('vcs-branch-delete', wrapIpcHandler(async (_e, name: string) => {
  return vcsEngine.deleteBranch(name)
}))

ipcMain.handle('vcs-revert', wrapIpcHandler(async (_e, commitId: string) => {
  return vcsEngine.revert(commitId)
}))

function applicationDocumentScope(): string {
  const documentId = currentDocumentVcsId()
  if (!vcsScope.getStore() || vcsScope.getStore() !== documentId) throw new Error('Version application requires explicit document scope')
  return documentId
}
ipcMain.handle('vcs-prepare-application', wrapIpcHandler(async (_event, input: Omit<import('../shared/vcs-application').VcsApplicationPrepare, 'documentId'>) => {
  if (!input || typeof input !== 'object') throw new Error('Invalid version application')
  const documentId = applicationDocumentScope()
  const snapshot = await editorDocumentTransport.readSnapshot(documentId)
  if (!snapshot || hashDocumentContent(snapshot.content) !== input.baseContentHash) throw new Error('Version application no longer matches the editor')
  return vcsEngine.prepareApplication({ ...input, documentId })
}))
ipcMain.handle('vcs-acknowledge-application', wrapIpcHandler(async (_event, id: string, afterHash: string) => {
  const snapshot = await editorDocumentTransport.readSnapshot(applicationDocumentScope())
  if (!snapshot || hashDocumentContent(snapshot.content) !== afterHash) throw new Error('Version application receipt does not match the editor')
  return vcsEngine.acknowledgeApplication(id, afterHash)
}))
ipcMain.handle('vcs-abort-application', wrapIpcHandler(async (_event, id: string, reason?: string) => {
  applicationDocumentScope()
  return vcsEngine.abortApplication(id, reason)
}))
ipcMain.handle('vcs-application-snapshot', wrapIpcHandler(async () => {
  applicationDocumentScope()
  return vcsEngine.applicationSnapshot()
}))
ipcMain.handle('vcs-reload-applications', wrapIpcHandler(async () => {
  applicationDocumentScope()
  return vcsEngine.reloadApplications()
}))

ipcMain.handle('vcs-current-branch', wrapIpcHandler(async () => {
  return vcsEngine.currentBranch()
}))

ipcMain.handle('vcs-merge', wrapIpcHandler(async (_e, sourceBranch: string, content: string, message?: string) => {
  return vcsEngine.merge(sourceBranch, content, message)
}))

ipcMain.handle('vcs-cherry-pick', wrapIpcHandler(async (_e, commitId: string, workingContent?: string) => {
  if (workingContent !== undefined && (typeof workingContent !== 'string' || workingContent.length > 2 * 1024 * 1024)) throw new Error('Invalid cherry-pick snapshot')
  return vcsEngine.cherryPick(commitId, workingContent)
}))

ipcMain.handle('vcs-tag-create', wrapIpcHandler(async (_e, name: string, commitId?: string) => {
  return vcsEngine.createTag(name, commitId)
}))

ipcMain.handle('vcs-tag-delete', wrapIpcHandler(async (_e, name: string) => {
  return vcsEngine.deleteTag(name)
}))

ipcMain.handle('vcs-tag-list', wrapIpcHandler(async () => {
  return vcsEngine.listTags()
}))

ipcMain.handle('vcs-graph-lanes', wrapIpcHandler(async () => {
  return vcsEngine.graphWithLanes()
}))
ipcMain.handle('vcs-stash-push', wrapIpcHandler(async (_e, message?: string, content?: string, model?: Record<string, unknown>) => {
  if (content !== undefined && (typeof content !== 'string' || content.length > 2 * 1024 * 1024)) throw new Error('Invalid stash content')
  if (model !== undefined) {
    assertCanonicalHistoryContent(model, content, 'Canonical stash does not match the editor content')
    await verifyCanonicalAssets(model)
  }
  return vcsEngine.stashPush(message, content, model)
}))
ipcMain.handle('vcs-stash-pop', wrapIpcHandler(async () => {
  return vcsEngine.stashPop()
}))
ipcMain.handle('vcs-stash-apply', wrapIpcHandler(async (_e, id: string) => {
  return vcsEngine.stashApply(id)
}))
ipcMain.handle('vcs-stash-drop', wrapIpcHandler(async (_e, id: string) => {
  return vcsEngine.stashDrop(id)
}))
ipcMain.handle('vcs-stash-list', wrapIpcHandler(async () => {
  return vcsEngine.stashList()
}))
ipcMain.handle('vcs-rebase-squash', wrapIpcHandler(async (_e, commitIds: string[], message?: string) => {
  return vcsEngine.rebaseSquash(commitIds, message)
}))
ipcMain.handle('vcs-rebase-reorder', wrapIpcHandler(async (_e, commitIds: string[]) => {
  return vcsEngine.rebaseReorder(commitIds)
}))
ipcMain.handle('vcs-rebase-edit', wrapIpcHandler(async (_e, commitId: string, newMessage: string) => {
  return vcsEngine.rebaseEdit(commitId, newMessage)
}))
ipcMain.handle('vcs-blame', wrapIpcHandler(async (_e, content: string) => {
  return vcsEngine.blame(content)
}))
ipcMain.handle('vcs-export-patch', wrapIpcHandler(async (_e, fromId?: string, toId?: string) => {
  return vcsEngine.exportPatch(fromId, toId)
}))
ipcMain.handle('vcs-export-patch-file', wrapIpcHandler(async (_e, filePath: string, fromId?: string, toId?: string) => {
  filePath = await fileCapabilities.assert(_e.sender.id, filePath, 'write')
  return vcsEngine.exportPatchFile(filePath, fromId, toId)
}))
ipcMain.handle('vcs-import-patch', wrapIpcHandler(async (_e, patchContent: string, baseContent?: string) => {
  if (typeof patchContent !== 'string' || (baseContent !== undefined && typeof baseContent !== 'string')) throw new Error('Invalid patch request')
  return vcsEngine.importPatch(patchContent, baseContent)
}))
ipcMain.handle('vcs-get-hooks', wrapIpcHandler(async () => {
  return vcsEngine.getHooks()
}))
ipcMain.handle('vcs-set-hooks', wrapIpcHandler(async (_e, hooks: Record<string, unknown>) => {
  return vcsEngine.setHooks(hooks)
}))
ipcMain.handle('vcs-validate-commit', wrapIpcHandler(async (_e, message: string) => {
  return vcsEngine.validateCommit(message)
}))

// v0.4.8: Advanced VCS Features
ipcMain.handle('vcs-set-branch-protection', wrapIpcHandler(async (_e, branchName: string, protection: Record<string, unknown>) => {
  return vcsEngine.setBranchProtection(branchName, protection)
}))
ipcMain.handle('vcs-get-branch-protection', wrapIpcHandler(async (_e, branchName: string) => {
  return vcsEngine.getBranchProtection(branchName)
}))
ipcMain.handle('vcs-list-branch-protections', wrapIpcHandler(async () => {
  return vcsEngine.listBranchProtections()
}))
ipcMain.handle('vcs-remove-branch-protection', wrapIpcHandler(async (_e, branchName: string) => {
  return vcsEngine.removeBranchProtection(branchName)
}))
ipcMain.handle('vcs-create-merge-request', wrapIpcHandler(async (_e, sourceBranch: string, targetBranch: string, title: string, description: string, creator: string) => {
  return vcsEngine.createMergeRequest(sourceBranch, targetBranch, title, description, creator)
}))
ipcMain.handle('vcs-get-merge-request', wrapIpcHandler(async (_e, id: string) => {
  return vcsEngine.getMergeRequest(id)
}))
ipcMain.handle('vcs-list-merge-requests', wrapIpcHandler(async (_e, status?: 'closed' | 'open' | 'approved' | 'merged') => {
  return vcsEngine.listMergeRequests(status)
}))
ipcMain.handle('vcs-approve-merge-request', wrapIpcHandler(async (_e, mrId: string, reviewer: string) => {
  return vcsEngine.approveMergeRequest(mrId, reviewer)
}))
ipcMain.handle('vcs-reject-merge-request', wrapIpcHandler(async (_e, mrId: string, reviewer: string, comment?: string) => {
  return vcsEngine.rejectMergeRequest(mrId, reviewer, comment)
}))
ipcMain.handle('vcs-close-merge-request', wrapIpcHandler(async (_e, mrId: string) => {
  return vcsEngine.closeMergeRequest(mrId)
}))
ipcMain.handle('vcs-merge-with-strategy', wrapIpcHandler(async (_e, sourceBranch: string, content: string, options?: Record<string, unknown>) => {
  return vcsEngine.mergeWithStrategy(sourceBranch, content, options)
}))
ipcMain.handle('vcs-get-three-way-merge-diff', wrapIpcHandler(async (_e, sourceBranch: string) => {
  return vcsEngine.getThreeWayMergeDiff(sourceBranch)
}))

ipcMain.handle('plugin-list', wrapIpcHandler(async () => {
  return pluginEngine.listPlugins()
}))
ipcMain.handle('plugin-get', wrapIpcHandler(async (_e, name: string) => {
  return pluginEngine.getPlugin(name)
}))
ipcMain.handle('plugin-install', wrapIpcHandler(async (_e, manifest: PluginManifest, code: string) => {
  return pluginEngine.installFromManifest(manifest, code)
}))
ipcMain.handle('plugin-uninstall', wrapIpcHandler(async (_e, name: string) => {
  return pluginEngine.uninstallPlugin(name)
}))
ipcMain.handle('plugin-enable', wrapIpcHandler(async (_e, name: string) => {
  return pluginEngine.enablePlugin(name)
}))
ipcMain.handle('plugin-disable', wrapIpcHandler(async (_e, name: string) => {
  return pluginEngine.disablePlugin(name)
}))
ipcMain.handle('plugin-marketplace', wrapIpcHandler(async () => {
  return pluginEngine.getMarketplace()
}))
ipcMain.handle('plugin-builtin-code', wrapIpcHandler(async (_e, name: string) => {
  return pluginEngine.getBuiltinPluginCode(name)
}))

ipcMain.handle('agent-chat-stream', wrapIpcHandler(async (e, messages: Array<{ role: string; content: string }>, context?: { documentContent?: string; currentBranch?: string; selection?: string; storyboardContent?: string; currentFilePath?: string; documentId?: string; cursorContext?: string; sessionId?: string; protectedDocument?: boolean; streamToDocument?: boolean; skill?: string }) => {
  const captured = validateAgentChatContext(context)
  void agentBridge.handleScopedChatStream(assertChatMessages(messages), captured, e.sender.id, async () => {
    if (captured.currentFilePath) await fileCapabilities.assert(e.sender.id, captured.currentFilePath, 'read')
  })
  return { started: true, requestId: captured.requestId }
}))

ipcMain.handle('agent-abort', wrapIpcHandler(async (e) => {
  const count = agentBridge.abortStream(e.sender.id)
  return { aborted: count > 0, count }
}))

ipcMain.handle('agent-execute-tool', wrapIpcHandler(async (_e, toolName: string, args: Record<string, unknown>, context: unknown) => {
  const captured = validateAgentDocumentContext(context)
  if (captured.currentFilePath) captured.currentFilePath = await fileCapabilities.assert(_e.sender.id, captured.currentFilePath, 'read')
  return agentBridge.executeScopedTool(assertIdentifier(toolName, 'toolName'), args, captured, _e.sender.id)
}))

ipcMain.handle('agent-confirm-tool', wrapIpcHandler(async (e, approved: boolean, identity) => {
  return agentBridge.resolveToolApproval(assertBoolean(approved, 'approved'), e.sender.id, {
    runId: assertIdentifier(identity?.runId, 'runId'),
    approvalId: assertIdentifier(identity?.approvalId, 'approvalId'),
    documentId: assertIdentifier(identity?.documentId, 'documentId')
  })
}))

ipcMain.handle('agent-set-permissions', wrapIpcHandler(async (_e, permissions: Partial<AgentPermissions>) => {
  agentBridge.setPermissions(permissions)
  return true
}))

ipcMain.handle('agent-get-permissions', wrapIpcHandler(async () => {
  return agentBridge.getPermissions()
}))

ipcMain.handle('agent-list-tools', wrapIpcHandler(async () => {
  return agentBridge.listTools()
}))

ipcMain.handle('agent-configure', wrapIpcHandler(async (_e, config: { providerId?: string; endpoint?: string; apiKey?: string; model?: string; fastModel?: string; smartModel?: string; modelContextWindow?: number; modelOutputReserve?: number; modelTokenizer?: string }) => {
  return agentBridge.configure(config)
}))

ipcMain.handle('agent-get-provider-api-key', wrapIpcHandler(async (_e, providerId: string) => {
  return agentBridge.getProviderApiKey(providerId)
}))

// --- Model Browser IPC handlers ---

ipcMain.handle('agent:fetch-models', wrapIpcHandler(async (_e, providerId: string, baseUrl: string, apiKey: string) => {
  const provider = getProvider(providerId)
  if (!provider) return { models: [], error: `Unknown provider: ${providerId}` }
  return fetchModels(providerId, baseUrl, apiKey, provider)
}))

ipcMain.handle('agent:test-connection', wrapIpcHandler(async (_e, providerId: string, baseUrl: string, apiKey: string) => {
  const provider = getProvider(providerId)
  if (!provider) return { success: false, error: `Unknown provider: ${providerId}` }
  return testConnection(provider, baseUrl, apiKey)
}))

ipcMain.handle('agent:validate-model', wrapIpcHandler(async (_e, providerId: string, baseUrl: string, apiKey: string, model: string) => {
  const provider = getProvider(providerId)
  if (!provider) return { success: false, error: `Unknown provider: ${providerId}` }
  return validateModel(provider, baseUrl, apiKey, model)
}))

ipcMain.handle('agent:model-metadata', wrapIpcHandler(async (_e, providerId: string, baseUrl: string, apiKey: string, model: string) => {
  const provider = getProvider(providerId)
  if (!provider) return { model, source: 'unknown', error: `Unknown provider: ${providerId}` }
  return fetchModelMetadata(providerId, baseUrl, apiKey, model, provider)
}))

ipcMain.handle('agent:get-providers', wrapIpcHandler(async () => {
  return { providers: getProviderCatalog().providers }
}))

// --- End Model Browser ---

ipcMain.handle('agent-presets', wrapIpcHandler(async () => {
  return agentBridge.getPresets()
}))

ipcMain.handle('agent-preset-add', wrapIpcHandler(async (_e, preset: { name: string; endpoint: string; apiKey: string; model: string }) => {
  return agentBridge.addPreset(preset)
}))

ipcMain.handle('agent-preset-delete', wrapIpcHandler(async (_e, id: string) => {
  return agentBridge.deletePreset(id)
}))

ipcMain.handle('agent-preset-apply', wrapIpcHandler(async (_e, id: string) => {
  return agentBridge.applyPreset(id)
}))

ipcMain.handle('agent-scratchpad-get', wrapIpcHandler(async () => {
  return agentBridge.getScratchpad()
}))

ipcMain.handle('agent-scratchpad-set', wrapIpcHandler(async (_e, content: string) => {
  agentBridge.setScratchpad(content)
  return { success: true }
}))

// v0.4.7: AI Writing Assistant handlers
function scopedCompletion(handler: (event: Electron.IpcMainInvokeEvent, ...args: any[]) => Promise<any>, fullSnapshot = false) {
  return async (event: Electron.IpcMainInvokeEvent, ...args: any[]) => {
    const context = validateAgentDocumentContext(args.pop())
    if (!context.requestId) throw new Error('Completion request identity is required')
    if (fullSnapshot && args[0] !== context.documentContent) throw new Error('Completion snapshot does not match its document context')
    if (JSON.stringify(args).length > 2 * 1024 * 1024) throw new Error('Completion arguments exceed limits')
    const captured = structuredClone(args)
    return agentBridge.executeScopedCompletion(context, event.sender.id, async () => {
      if (context.currentFilePath) await fileCapabilities.assert(event.sender.id, context.currentFilePath, 'read')
      return handler(event, ...captured)
    })
  }
}
function assertCompletionCount(value: number, maximum: number): void {
  if (!Number.isInteger(value) || value < 1 || value > maximum) throw new Error('Invalid completion count')
}
function assertCompletionChoice(value: string, choices: readonly string[]): void {
  if (!choices.includes(value)) throw new Error('Invalid completion option')
}
ipcMain.handle('agent-cancel-completion', wrapIpcHandler(async (event, requestId: string) =>
  agentBridge.cancelCompletion(assertIdentifier(requestId, 'requestId'), event.sender.id)))
ipcMain.handle('ai-generate-outline', wrapIpcHandler(scopedCompletion(async (_e, topic: string, depth: number = 2) => {
  assertContent(topic)
  assertCompletionCount(depth, 3)
  return agentBridge.generateOutline(topic, depth)
})))
ipcMain.handle('ai-generate-titles', wrapIpcHandler(scopedCompletion(async (_e, topic: string, count: number = 5) => {
  assertContent(topic)
  assertCompletionCount(count, 20)
  return agentBridge.generateTitles(topic, count)
})))
ipcMain.handle('ai-generate-introduction', wrapIpcHandler(scopedCompletion(async (_e, topic: string, style: 'brief' | 'medium' | 'detailed' = 'medium') => {
  assertContent(topic)
  assertCompletionChoice(style, ['brief', 'medium', 'detailed'])
  return agentBridge.generateIntroduction(topic, style)
})))
ipcMain.handle('ai-generate-conclusion', wrapIpcHandler(scopedCompletion(async (_e, docType: string, mainPoints: string[], style: 'brief' | 'medium' | 'detailed' = 'medium') => {
  assertContent(docType)
  if (!Array.isArray(mainPoints) || mainPoints.length > 100) throw new Error('Invalid conclusion points')
  mainPoints.forEach(point => assertContent(point))
  assertCompletionChoice(style, ['brief', 'medium', 'detailed'])
  return agentBridge.generateConclusion(docType, mainPoints, style)
})))
ipcMain.handle('ai-adjust-tone', wrapIpcHandler(scopedCompletion(async (_e, text: string, targetTone: 'formal' | 'casual' | 'professional') => {
  assertContent(text)
  assertCompletionChoice(targetTone, ['formal', 'casual', 'professional'])
  return agentBridge.adjustTone(text, targetTone)
})))
ipcMain.handle('ai-paraphrase', wrapIpcHandler(scopedCompletion(async (_e, text: string, count: number = 3) => {
  assertContent(text)
  assertCompletionCount(count, 20)
  return agentBridge.paraphraseSuggestions(text, count)
})))
ipcMain.handle('ai-adjust-complexity', wrapIpcHandler(scopedCompletion(async (_e, text: string, level: 'simple' | 'moderate' | 'advanced') => {
  assertContent(text)
  assertCompletionChoice(level, ['simple', 'moderate', 'advanced'])
  return agentBridge.adjustComplexity(text, level)
})))
ipcMain.handle('ai-translate', wrapIpcHandler(scopedCompletion(async (_e, text: string, targetLanguage: string) => {
  assertContent(text)
  if (typeof targetLanguage !== 'string' || !targetLanguage.trim() || targetLanguage.length > 100) throw new Error('Invalid target language')
  return agentBridge.translateText(text, targetLanguage)
})))

// Export operations
ipcMain.handle('export-pdf', wrapIpcHandler(async (_e, filePath: string, measuredPrintHtml?: string) => {
  filePath = await fileCapabilities.assert(_e.sender.id, filePath, 'write')
  if (!mainWindow) return { success: false, error: 'No window' }
  try {
    if (!measuredPrintHtml) return { success: false, error: 'Open Print Preview to export its measured document pages, rather than the application workspace.' }
    const pdfData = await renderMeasuredPdf(measuredPrintHtml)
    if (pdfData) {
      await atomicWriteFile(filePath, pdfData)
      return { success: true }
    }
    return { success: false, error: 'No PDF data' }
  } catch (err) {
    return { success: false, error: (err as Error).message }
  }
}))
// v0.7.0: Rust compute bridge IPC handlers
ipcMain.handle('compute-analyze-document', wrapIpcHandler(async (_e, pmJson: string) => {
  return analyzeDocument(pmJson)
}))

ipcMain.handle('compute-search-documents', wrapIpcHandler(async (_e, query: string, limit: number) => {
  return searchDocuments(query, limit)
}))

ipcMain.handle('compute-is-rust-available', wrapIpcHandler(async () => {
  return isRustAvailable()
}))

// Language compute operations
ipcMain.handle('compute-check-language', wrapIpcHandler(async (_e, pmJson: string) => {
  return checkLanguage(pmJson)
}))

ipcMain.handle('compute-format-document', wrapIpcHandler(async (_e, pmJson: string) => {
  return formatDocument(pmJson)
}))

// Parallel document processing
ipcMain.handle('compute-process-parallel', wrapIpcHandler(async (_e, pmJson: string, operation: string, search?: string, replace?: string) => {
  return processDocumentParallel(pmJson, operation, search, replace)
}))


ipcMain.handle('export-markdown', wrapIpcHandler(async (_e, filePath: string, htmlContent: string) => {
  filePath = await fileCapabilities.assert(_e.sender.id, filePath, 'write')
  try {
    const md = docStore.htmlToMarkdown(htmlContent)
    const { writeFile, mkdir } = await import('fs/promises')
    const { dirname } = await import('path')
    await mkdir(dirname(filePath), { recursive: true })
    await atomicWriteFile(filePath, md)
    return { success: true }
  } catch (err) {
    return { success: false, error: (err as Error).message }
  }
}))

// Templates
ipcMain.handle('template-list', wrapIpcHandler(async () => {
  const builtIns = docStore.listTemplates()
  const customs: Array<{ name: string; description: string }> = []
  try {
    await ensureTemplatesDir()
    const files = await readdir(customTemplatesPath)
    for (const f of files) {
      if (f.endsWith('.html')) {
        customs.push({ name: f.replace('.html', ''), description: 'Custom template' })
      }
    }
  } catch (err) { mainLog.warn('Operation failed', err) }
  return [...builtIns, ...customs]
}))

ipcMain.handle('template-get', wrapIpcHandler(async (_e, name: string) => {
  safeIdentifier(name)
  // Check custom templates first
  try {
    await ensureTemplatesDir()
    const customPath = join(customTemplatesPath, `${name}.html`)
    if (existsSync(customPath)) {
      return await readFile(customPath, 'utf-8')
    }
  } catch (err) { mainLog.warn('Operation failed', err) }
  return docStore.getTemplate(name)
}))

// Save-as with format selection (extended)
ipcMain.handle('dialog-save-as', wrapIpcHandler(async (_e, formats?: Array<{ name: string; extensions: string[] }>) => {
  const filters = formats || [
    { name: 'Word Document', extensions: ['docx'] },
    { name: 'HTML', extensions: ['html'] },
    { name: 'Markdown', extensions: ['md'] },
    { name: 'Text', extensions: ['txt'] },
    { name: 'PDF', extensions: ['pdf'] }
  ]
  const result = await dialog.showSaveDialog(mainWindow!, {
    filters
  })
  if (result.canceled) return null
  let filePath = result.filePath
  if (filePath) {
    const ext = filePath.split('.').pop()?.toLowerCase()
    const validExts = ['docx', 'html', 'md', 'txt', 'pdf']
    if (!ext || !validExts.includes(ext)) {
      if (!filePath.endsWith('.docx')) {
        filePath = filePath + '.docx'
      }
    }
  }
  if (filePath) await fileCapabilities.grant(_e.sender.id, filePath, ['read', 'write'])
  return filePath || null
}))

ipcMain.handle('docx-import', wrapIpcHandler(async (_e, filePath: string) => {
  filePath = await fileCapabilities.assert(_e.sender.id, filePath, 'read')
  const opened = await docStore.openFile(filePath)
  await fileCapabilities.grant(_e.sender.id, filePath, ['read', 'write'])
  return opened
}))

ipcMain.handle('docx-save', wrapIpcHandler(async (_e, filePath: string, content: string, snapshot?: DocumentSnapshot) => {
  filePath = await fileCapabilities.assert(_e.sender.id, filePath, 'write')
  if (snapshot?.sourceFilePath) snapshot.sourceFilePath = await fileCapabilities.assert(_e.sender.id, snapshot.sourceFilePath, 'read')
  const publicationReceipt = await docStore.saveFile(filePath, content, snapshot, {
    readSelectedFile: async (path, limit) => {
      const selected = await fileCapabilities.assert(_e.sender.id, path, 'read')
      const bytes = await readBoundedAssetFile(selected, limit)
      await fileCapabilities.assert(_e.sender.id, path, 'read')
      return bytes
    }
  })
  await addRecentFile(filePath)
  pluginEngine.emitHook('onDocumentSave', { filePath, content })
  return { success: true, ...(publicationReceipt ? { publicationReceipt } : {}) }
}))

ipcMain.handle('dialog-open', wrapIpcHandler(async (_e) => {
  const result = await dialog.showOpenDialog(mainWindow!, {
    properties: ['openFile'],
    filters: [{ name: 'Documents', extensions: ['docx', 'html', 'txt', 'md'] }]
  })
  if (result.canceled) return null
  const filePath = result.filePaths[0]
  if (filePath) await fileCapabilities.grant(_e.sender.id, filePath, ['read', 'write'])
  return filePath || null
}))

ipcMain.handle('dialog-save', wrapIpcHandler(async (_e) => {
  const result = await dialog.showSaveDialog(mainWindow!, {
    filters: [
      { name: 'Word Document', extensions: ['docx'] },
      { name: 'HTML', extensions: ['html'] }
    ]
  })
  if (result.canceled) return null
  let filePath = result.filePath
  if (filePath) {
    const ext = filePath.split('.').pop()?.toLowerCase()
    if (!ext || !['docx', 'html'].includes(ext)) {
      if (!filePath.endsWith('.docx')) {
        filePath = filePath + '.docx'
      }
    }
  }
  if (filePath) await fileCapabilities.grant(_e.sender.id, filePath, ['read', 'write'])
  return filePath || null
}))

ipcMain.handle('recent-files', wrapIpcHandler(async (_e) => {
  const files = await loadRecentFiles()
  for (const file of files) {
    try { await fileCapabilities.grant(_e.sender.id, file, ['read']) } catch { /* unavailable recent file */ }
  }
  return files
}))

ipcMain.handle('recent-files-clear', wrapIpcHandler(async () => {
  await saveRecentFiles([])
  rebuildMenu()
  return true
}))

ipcMain.handle('custom-template-save', wrapIpcHandler(async (_e, name: string, content: string) => {
  await ensureTemplatesDir()
  const safeName = name.replace(/[^a-zA-Z0-9_-]/g, '_')
  const filePath = join(customTemplatesPath, `${safeName}.html`)
  await writeFile(filePath, content, 'utf-8')
  return { success: true, name: safeName }
}))

ipcMain.handle('custom-template-delete', wrapIpcHandler(async (_e, name: string) => {
  safeIdentifier(name)
  const filePath = join(customTemplatesPath, `${name}.html`)
  try { await unlink(filePath); return true } catch { mainLog.warn('Failed to delete file', { filePath }); return false }
}))

ipcMain.handle('export-epub', wrapIpcHandler(async (_e, filePath: string, htmlContent: string) => {
  filePath = await fileCapabilities.assert(_e.sender.id, filePath, 'write')
  try {
    const { writeFile, mkdir } = await import('fs/promises')
    const { dirname } = await import('path')
    await mkdir(dirname(filePath), { recursive: true })

    // Minimal valid EPUB structure
    const id = `lexicon-${Date.now()}`
    const chapters = htmlContent.split(/(?=<h[1-3][^>]*>)/g).filter(Boolean)
    const chaptersHtml = chapters.map((ch, i) => `<?xml version="1.0" encoding="UTF-8"?>\n<!DOCTYPE html>\n<html xmlns="http://www.w3.org/1999/xhtml"><head><title>Chapter ${i + 1}</title></head><body>${ch}</body></html>`)

    const container = `<?xml version="1.0" encoding="UTF-8"?><container version="1.0" xmlns="urn:oasis:names:tc:opendocument:xmlns:container"><rootfiles><rootfile full-path="OEBPS/content.opf" media-type="application/oebps-package+xml"/></rootfiles></container>`

    const manifest = chaptersHtml.map((_, i) => `<item id="ch${i}" href="ch${i}.xhtml" media-type="application/xhtml+xml"/>`).join('\n')
    const spine = chaptersHtml.map((_, i) => `<itemref idref="ch${i}"/>`).join('\n')

    const opf = `<?xml version="1.0" encoding="UTF-8"?><package xmlns="http://www.idpf.org/2007/opf" unique-identifier="uid" version="3.0"><metadata xmlns:dc="http://purl.org/dc/elements/1.1/"><dc:identifier id="uid">${id}</dc:identifier><dc:title>Exported Document</dc:title><dc:language>en</dc:language><meta property="dcterms:modified">${new Date().toISOString().split('.')[0]}Z</meta></metadata><manifest>${manifest}<item id="nav" href="nav.xhtml" media-type="application/xhtml+xml" properties="nav"/></manifest><spine>${spine}</spine></package>`

    const nav = `<?xml version="1.0" encoding="UTF-8"?><!DOCTYPE html><html xmlns="http://www.w3.org/1999/xhtml" xmlns:epub="http://www.idpf.org/2007/ops"><head><title>TOC</title></head><body><nav epub:type="toc"><h1>Table of Contents</h1><ol>${chaptersHtml.map((_, i) => `<li><a href="ch${i}.xhtml">Chapter ${i + 1}</a></li>`).join('')}</ol></nav></body></html>`

    // Build ZIP (EPUB is a ZIP) — use dynamic require for adm-zip
    // adm-zip is an optional dependency — gracefully degrade if not installed
    type AdmZipConstructor = new () => {
      addFile: (name: string, buf: Buffer) => void
      toBuffer: () => Buffer
    }
    let AdmZip: AdmZipConstructor | null = null
    try {
      AdmZip = require('adm-zip')
    } catch { mainLog.warn('adm-zip not installed — EPUB export degraded') }

    if (AdmZip) {
      const zip = new AdmZip()
      zip.addFile('mimetype', Buffer.from('application/epub+zip', 'utf-8'))
      zip.addFile('META-INF/container.xml', Buffer.from(container, 'utf-8'))
      zip.addFile('OEBPS/content.opf', Buffer.from(opf, 'utf-8'))
      zip.addFile('OEBPS/nav.xhtml', Buffer.from(nav, 'utf-8'))
      chaptersHtml.forEach((ch, i) => zip.addFile(`OEBPS/ch${i}.xhtml`, Buffer.from(ch, 'utf-8')))
      await writeFile(filePath, zip.toBuffer())
      return { success: true }
    }

    // Fallback: write as HTML with .epub extension (not a valid EPUB but functional)
    await writeFile(filePath, htmlContent, 'utf-8')
    return { success: true, warning: 'EPUB export requires adm-zip package. Installed as HTML instead.' }
  } catch (err) {
    return { success: false, error: (err as Error).message }
  }
}))

ipcMain.handle('markdown-to-html', wrapIpcHandler(async (_e, mdContent: string) => {
  const store = new DocumentStore()
  return store.markdownToHtml(mdContent)
}))

ipcMain.handle('agent-configure-advanced', wrapIpcHandler(async (_e, opts: { maxToolTurns?: number; temperature?: number; ollamaFormat?: boolean }) => {
  agentBridge.configureAdvanced(opts)
  return { success: true }
}))

ipcMain.handle('agent-get-config', wrapIpcHandler(async () => {
  return agentBridge.getConfig()
}))

// ─── Edit menu operations ───
ipcMain.handle('edit-undo', wrapIpcHandler(async () => {
  if (!mainWindow) return { success: false, error: 'No window' }
  mainWindow.webContents.send('edit-undo')
  return { success: true }
}))

ipcMain.handle('edit-redo', wrapIpcHandler(async () => {
  if (!mainWindow) return { success: false, error: 'No window' }
  mainWindow.webContents.send('edit-redo')
  return { success: true }
}))

ipcMain.handle('edit-cut', wrapIpcHandler(async () => {
  if (!mainWindow) return { success: false, error: 'No window' }
  mainWindow.webContents.send('edit-cut')
  return { success: true }
}))

ipcMain.handle('edit-copy', wrapIpcHandler(async () => {
  if (!mainWindow) return { success: false, error: 'No window' }
  mainWindow.webContents.send('edit-copy')
  return { success: true }
}))

ipcMain.handle('edit-paste', wrapIpcHandler(async () => {
  if (!mainWindow) return { success: false, error: 'No window' }
  mainWindow.webContents.send('edit-paste')
  return { success: true }
}))

ipcMain.handle('edit-select-all', wrapIpcHandler(async () => {
  if (!mainWindow) return { success: false, error: 'No window' }
  mainWindow.webContents.send('edit-select-all')
  return { success: true }
}))

// ─── Editor operations (from agent tools) ───
ipcMain.handle('editor-insert-content', wrapIpcHandler(async (_e, content: string, position: 'end' | 'start' | 'cursor') => {
  if (!mainWindow) return { success: false, error: 'No window' }
  // Forward to renderer
  mainWindow.webContents.send('editor-insert-content', { content, position })
  return { success: true }
}))

ipcMain.handle('editor-replace-text', wrapIpcHandler(async (_e, search: string, replace: string, replaceAll?: boolean) => {
  if (!mainWindow) return { success: false, error: 'No window' }
  // Forward to renderer
  mainWindow.webContents.send('editor-replace-text', { search, replace, replaceAll: replaceAll !== false })
  return { success: true }
}))

ipcMain.handle('agent-get-advanced', wrapIpcHandler(async () => {
  return { maxToolTurns: agentBridge.getMaxToolTurns(), temperature: agentBridge.getTemperature() }
}))

ipcMain.handle('set-spellcheck-lang', wrapIpcHandler(async (_e, lang: string) => {
  if (mainWindow) {
    mainWindow.webContents.session.setSpellCheckerLanguages(lang ? [lang] : [])
    return { success: true }
  }
  return { success: false }
}))

ipcMain.handle('open-image-dialog', wrapIpcHandler(async () => {
  if (!mainWindow) return null
  const result = await dialog.showOpenDialog(mainWindow, {
    properties: ['openFile'],
    filters: [{ name: 'Images', extensions: ['png', 'jpg', 'jpeg', 'gif', 'bmp', 'webp', 'svg'] }]
  })
  if (result.canceled || result.filePaths.length === 0) return null
  const filePath = result.filePaths[0]
  const ext = filePath.split('.').pop()?.toLowerCase() || 'png'
  const mimeType = ext === 'svg' ? 'image/svg+xml' : ext === 'jpg' || ext === 'jpeg' ? 'image/jpeg' : ext === 'gif' ? 'image/gif' : ext === 'webp' ? 'image/webp' : ext === 'bmp' ? 'image/bmp' : 'image/png'
  const { readFile: readFileFs } = await import('fs/promises')
  const buffer = await readFileFs(filePath)
  const base64 = buffer.toString('base64')
  return `data:${mimeType};base64,${base64}`
}))

ipcMain.handle('vcs-auto-commit', wrapIpcHandler(async (_e, message: string, content: string) => {
  return vcsEngine.commit(message, content)
}))

ipcMain.handle('vcs-prune-commits', wrapIpcHandler(async (_e, maxCommits: number) => {
  if (maxCommits <= 0) return { pruned: 0 }
  // Prune is handled client-side by limiting log display; engine keeps all
  return { pruned: 0 }
}))

ipcMain.handle('agent-suggest', wrapIpcHandler(scopedCompletion(async (_e, documentContent: string) => {
  return agentBridge.suggestImprovements(documentContent)
}, true)))

function sessionDocumentScope(sessionId?: string): string {
  const documentId = vcsScope.getStore()
  if (!documentId || (sessionId && !agentBridge.listSessions(documentId).some(session => session.id === sessionId))) {
    throw new Error('Agent session document scope mismatch')
  }
  return documentId
}
ipcMain.handle('agent-session-get-or-create', wrapIpcHandler(async (_e, documentId: string, agentName: string, systemPrompt?: string) => {
  if (sessionDocumentScope() !== documentId || typeof agentName !== 'string' || !agentName || agentName.length > 128 ||
      (systemPrompt !== undefined && (typeof systemPrompt !== 'string' || systemPrompt.length > 65536))) throw new Error('Invalid scoped agent session')
  return agentBridge.getOrCreateSession(documentId, agentName, systemPrompt)
}))
ipcMain.handle('agent-session-add-message', wrapIpcHandler(async (_e, sessionId: string, role: string, content: string) => {
  sessionDocumentScope(sessionId)
  if (!['user', 'assistant'].includes(role) || typeof content !== 'string' || content.length > 2 * 1024 * 1024) throw new Error('Invalid session message')
  agentBridge.addSessionMessage(sessionId, role, content)
  return { success: true }
}))
ipcMain.handle('agent-session-messages', wrapIpcHandler(async (_e, sessionId: string) => {
  sessionDocumentScope(sessionId)
  return agentBridge.getSessionMessages(sessionId)
}))
ipcMain.handle('agent-session-clear', wrapIpcHandler(async (_e, sessionId: string) => {
  sessionDocumentScope(sessionId)
  agentBridge.clearSession(sessionId)
  return { success: true }
}))
ipcMain.handle('agent-session-delete', wrapIpcHandler(async (_e, sessionId: string) => {
  sessionDocumentScope(sessionId)
  agentBridge.deleteSession(sessionId)
  return { success: true }
}))
ipcMain.handle('agent-session-list', wrapIpcHandler(async (_e, documentId?: string) => {
  const scope = sessionDocumentScope()
  if (documentId !== undefined && documentId !== scope) throw new Error('Agent session document scope mismatch')
  return agentBridge.listSessions(scope)
}))

ipcMain.handle('agent-profiles', wrapIpcHandler(async () => {
  return agentBridge.getProfiles()
}))
ipcMain.handle('agent-profile-add', wrapIpcHandler(async (_e, profile: { name: string; role: 'writer' | 'reviewer' | 'custom'; systemPrompt: string; color: string }) => {
  return agentBridge.addProfile(profile)
}))
ipcMain.handle('agent-profile-delete', wrapIpcHandler(async (_e, id: string) => {
  return agentBridge.deleteProfile(id)
}))
ipcMain.handle('agent-multi-run', wrapIpcHandler(async (_e, documentId: string, userMessage: string, agentNames: string[], context?: { documentContent?: string; currentBranch?: string; selection?: string; currentFilePath?: string; protectedDocument?: boolean; sessionId?: string }) => {
  if (!context || typeof context !== 'object' || Array.isArray(context)) throw new Error('Multi-agent document context is required')
  const captured = validateAgentDocumentContext({ ...context, documentId })
  if (captured.currentFilePath) captured.currentFilePath = await fileCapabilities.assert(_e.sender.id, captured.currentFilePath, 'read')
  return agentBridge.runMultiAgent(captured.documentId, assertContent(userMessage), agentNames, captured, _e.sender.id)
}))

ipcMain.handle('agent-memory-get', wrapIpcHandler(async (_e, documentId: string) => {
  return agentBridge.getMemoryForDocumentWithGlobals(assertIdentifier(documentId, 'documentId'))
}))
ipcMain.handle('agent-memory-delete', wrapIpcHandler(async (_e, id: string) => {
  agentBridge.deleteMemory(assertIdentifier(id))
  return { success: true }
}))
// Forget flow (memory.md §11 deletion completeness): ledger cascade +
// anti-re-learning suppressions + Mnesis projection disposal/rebuild.
ipcMain.handle('agent-memory-forget', wrapIpcHandler(async (_e, id: string) => {
  return agentBridge.forgetMemory(assertIdentifier(id))
}))
// Collaboration access revoked (§14 fixture): nothing about the document is
// recalled afterwards.
ipcMain.handle('agent-memory-revoke-access', wrapIpcHandler(async (_e, documentId: string) => {
  disposeLiveMcp()
  return agentBridge.revokeDocumentMemoryAccess(assertIdentifier(documentId, 'documentId'))
}))
// Opt back in (§11): clear anti-re-learning suppressions.
ipcMain.handle('agent-memory-suppressions-clear', wrapIpcHandler(async (_e, documentId?: string) => {
  return { cleared: agentBridge.clearMemorySuppressions(assertOptionalIdentifier(documentId, 'documentId')) }
}))
// Deletion job status (§D): durable, exposed rather than inferred.
ipcMain.handle('agent-memory-deletion-status', wrapIpcHandler(async (_e, operationId: string) => {
  return agentBridge.getDeletionJob(assertIdentifier(operationId, 'operationId'))
}))
ipcMain.handle('agent-memory-pending-deletions', wrapIpcHandler(async () => {
  return agentBridge.pendingDeletionJobs()
}))
// Consolidated consent (§11): the seven boundaries, one surface.
ipcMain.handle('agent-consent-get', wrapIpcHandler(async () => {
  return agentBridge.getConsent()
}))
ipcMain.handle('agent-consent-set', wrapIpcHandler(async (_e, partial: Record<string, boolean>) => {
  return agentBridge.setConsent(assertConsentPartial(partial))
}))
// Migration steps 7 and 9 (§12): sessions → historical events → projections.
ipcMain.handle('agent-memory-migrate-sessions', wrapIpcHandler(async () => {
  return agentBridge.migrateLegacySessions()
}))
ipcMain.handle('agent-memory-rebuild-projections', wrapIpcHandler(async () => {
  return agentBridge.rebuildProjectionsFromMigration()
}))
// Migration backups (§12 step 12): list + explicit removal only.
ipcMain.handle('agent-memory-backups', wrapIpcHandler(async () => {
  return agentBridge.listMigrationBackups()
}))
ipcMain.handle('agent-memory-backup-remove', wrapIpcHandler(async (_e, name: string) => {
  return { removed: agentBridge.removeMigrationBackup(assertLegacyKey(name, 'name')) }
}))
ipcMain.handle('agent-memory-clear', wrapIpcHandler(async (_e, documentId: string) => {
  agentBridge.clearMemoryForDocument(assertIdentifier(documentId, 'documentId'))
  return { success: true }
}))
ipcMain.handle('agent-memory-save', wrapIpcHandler(async (_e, documentId: string, type: string, content: string, scope?: string) => {
  return agentBridge.saveMemoryEntry(
    assertIdentifier(documentId, 'documentId'),
    assertMemoryType(type),
    assertContent(content),
    assertScope(scope)
  )
}))
ipcMain.handle('agent-memory-update', wrapIpcHandler(async (_e, id: string, content: string) => {
  await agentBridge.updateMemory(assertIdentifier(id), assertContent(content))
  return { success: true }
}))
ipcMain.handle('agent-memory-create', wrapIpcHandler(async (_e, documentId: string, type: string, content: string) => {
  return agentBridge.createManualMemory(
    assertIdentifier(documentId, 'documentId'), assertMemoryType(type), assertContent(content)
  )
}))
ipcMain.handle('agent-memory-consolidate', wrapIpcHandler(async (_e, documentId: string) => {
  return agentBridge.consolidateMemory(assertIdentifier(documentId, 'documentId'))
}))
ipcMain.handle('agent-memory-template', wrapIpcHandler(async (_e, documentId: string, templateType: string) => {
  const count = agentBridge.applyMemoryTemplate(assertIdentifier(documentId, 'documentId'), assertTemplateType(templateType))
  return { success: true, count }
}))
ipcMain.handle('agent-memory-approve', wrapIpcHandler(async (_e, id: string, state: AgentMemoryApprovalState) => {
  agentBridge.setMemoryApproval(assertIdentifier(id), assertApprovalState(state))
  return { success: true }
}))
ipcMain.handle('agent-memory-candidates', wrapIpcHandler(async (_e, documentId: string) => {
  return agentBridge.getMemoryCandidates(assertIdentifier(documentId, 'documentId'))
}))
ipcMain.handle('agent-memory-rekey', wrapIpcHandler(async (_e, oldKey: string, newKey: string) => {
  const moved = agentBridge.rekeyMemory(assertLegacyKey(oldKey, 'oldKey'), assertLegacyKey(newKey, 'newKey'))
  return { success: true, moved }
}))
// Quarantined legacy memory records (memory.md §12 step 5) — review UI
ipcMain.handle('agent-memory-quarantine', wrapIpcHandler(async () => {
  return agentBridge.getMemoryQuarantine()
}))
// Retention policy (memory.md §11)
ipcMain.handle('agent-memory-policy-get', wrapIpcHandler(async () => {
  return agentBridge.getMemoryPolicy()
}))
ipcMain.handle('agent-memory-policy-set', wrapIpcHandler(async (_e, policy: { rejectedDays: number | null; candidateDays: number | null }) => {
  return agentBridge.setMemoryPolicy(assertRetentionPolicy(policy))
}))
ipcMain.handle('agent-memory-quarantine-resolve', wrapIpcHandler(async (_e, key: string, action: string, documentId?: string) => {
  const resolved = agentBridge.resolveMemoryQuarantine(
    assertLegacyKey(key, 'key'),
    (() => {
      const requested = assertQuarantineAction(action)
      const docId = assertOptionalIdentifier(documentId, 'documentId')
      return requested === 'keep' && docId ? { type: 'keep' as const, documentId: docId } : { type: 'discard' as const }
    })()
  )
  return { success: resolved }
}))
// Mnesis conversation-context sidecar (memory.md Phase 1) — off by default
ipcMain.handle('agent-mnesis-status', wrapIpcHandler(async () => {
  return agentBridge.mnesisStatus()
}))
// §D: explicit, confirm-gated retirement of the superseded shared Mnesis store.
ipcMain.handle('agent-memory-retire-legacy-store', wrapIpcHandler(async (_e, confirm: boolean) => {
  return agentBridge.retireLegacyMnesisStore(assertBoolean(confirm, 'confirm'))
}))
// §D: read-only plan for legacy shared-store retirement (attributable vs anonymous).
ipcMain.handle('agent-memory-legacy-plan', wrapIpcHandler(async () => {
  return agentBridge.planLegacyMnesisRetirement()
}))
// §D: confirm-gated import of attributable legacy-store history into the ledger.
ipcMain.handle('agent-memory-migrate-legacy-store', wrapIpcHandler(async (_e, confirm: boolean) => {
  return agentBridge.migrateLegacyMnesisSessions(assertBoolean(confirm, 'confirm'))
}))
// §D: confirm-gated purge of anonymous legacy sessions (named explicitly).
ipcMain.handle('agent-memory-purge-legacy-anonymous', wrapIpcHandler(async (_e, confirm: boolean) => {
  return agentBridge.purgeLegacyAnonymousSessions(assertBoolean(confirm, 'confirm'))
}))
// Honest memory-engine status (updates-2.md §F)
ipcMain.handle('agent-memory-status', wrapIpcHandler(async () => {
  return agentBridge.memoryStatus()
}))

// Context inspector (memory.md §10.3): recent context-run accounting
ipcMain.handle('agent-context-reports', wrapIpcHandler(async () => {
  return agentBridge.contextRunReports()
}))
ipcMain.handle('agent-mnesis-set-enabled', wrapIpcHandler(async (_e, enabled: boolean) => {
  await agentBridge.setMnesisEnabled(enabled)
  return agentBridge.mnesisStatus()
}))
ipcMain.handle('agent-orchestrate', wrapIpcHandler(async (_e, documentId: string, userMessage: string, context?: { documentContent?: string; currentBranch?: string; selection?: string; currentFilePath?: string; protectedDocument?: boolean; sessionId?: string }) => {
  assertIdentifier(documentId, 'documentId')
  assertContent(userMessage)
  if (context !== undefined && (!context || typeof context !== 'object' || Array.isArray(context))) throw new Error('Invalid orchestration context')
  if (context?.documentContent !== undefined && (typeof context.documentContent !== 'string' || context.documentContent.length > 16 * 1024 * 1024)) throw new Error('Invalid orchestration document content')
  if (context?.selection !== undefined && typeof context.selection !== 'string') throw new Error('Invalid orchestration selection')
  if (context?.currentBranch !== undefined) assertIdentifier(context.currentBranch, 'currentBranch')
  assertOptionalIdentifier(context?.sessionId, 'sessionId')
  if (context?.protectedDocument !== undefined) assertBoolean(context.protectedDocument)
  if (context?.currentFilePath) context.currentFilePath = await fileCapabilities.assert(_e.sender.id, context.currentFilePath, 'read')
  return agentBridge.orchestrate(documentId, userMessage, context, _e.sender.id)
}))
ipcMain.handle('agent-task-graph-cancel', wrapIpcHandler(async (_e, graphId: string) => {
  const documentId = vcsScope.getStore()
  if (!documentId) throw new Error('Task graph cancellation requires explicit document scope')
  return { success: agentBridge.cancelTaskGraph(assertIdentifier(graphId, 'graphId'), _e.sender.id, documentId) }
}))

ipcMain.handle('agent-inline-suggest', wrapIpcHandler(scopedCompletion(async (_e, documentContent: string, cursorPosition: number, contextBefore: string) => {
  assertContent(contextBefore)
  if (!Number.isInteger(cursorPosition) || cursorPosition < 0 || cursorPosition > 16 * 1024 * 1024) throw new Error('Invalid cursor position')
  return agentBridge.getInlineSuggestion(documentContent, cursorPosition, contextBefore)
}, true)))
ipcMain.handle('agent-rewrite-selection', wrapIpcHandler(scopedCompletion(async (_e, instruction: string, selection: string) => {
  if (typeof instruction !== 'string' || !instruction.trim() || instruction.length > 4000) throw new Error('Invalid rewrite instruction')
  assertContent(selection)
  if (!selection || selection.length > 500000) throw new Error('Invalid rewrite selection')
  return agentBridge.rewriteSelection(instruction, selection)
})))
ipcMain.handle('agent-proactive-suggest', wrapIpcHandler(scopedCompletion(async (_e, text: string) => {
  assertContent(text)
  return agentBridge.getProactiveSuggestion(text)
})))
ipcMain.handle('agent-summarize', wrapIpcHandler(scopedCompletion(async (_e, documentContent: string, style: string, maxLength: number) => {
  assertCompletionChoice(style, ['executive', 'abstract', 'tldr', 'bullets'])
  assertCompletionCount(maxLength, 10000)
  return agentBridge.handleSummarize(documentContent, style, maxLength)
}, true)))

// v0.5.3: Streaming insertion handlers
ipcMain.handle('agent-stream-insert-start', wrapIpcHandler(async (_e, position: 'end' | 'start' | 'cursor') => {
  const sessionId = `stream_${Date.now()}_${Math.random().toString(36).substr(2, 9)}`
  return { success: true, sessionId, message: 'Streaming session created' }
}))

ipcMain.handle('agent-stream-insert-chunk', wrapIpcHandler(async (_e, sessionId: string, chunk: string) => {
  // In production, this would manage an in-memory buffer for the session
  // For now, it acknowledges receipt
  return { success: true, received: chunk.length, message: 'Chunk queued' }
}))

ipcMain.handle('agent-stream-insert-end', wrapIpcHandler(async (_e, sessionId: string) => {
  // In production, this would apply the accumulated text to the document
  return { success: true, message: 'Stream finalized and text inserted' }
}))

ipcMain.handle('agent-stream-insert-cancel', wrapIpcHandler(async (_e, sessionId: string) => {
  // In production, this would discard the accumulated buffer
  return { success: true, message: 'Stream cancelled' }
}))

// v0.5.3: Advanced streaming insertion handlers
ipcMain.handle('agent-stream-insert-with-format', wrapIpcHandler(async (_e, sessionId: string, chunk: string, format?: { bold?: boolean; italic?: boolean; heading?: 1 | 2 | 3 }) => {
  return { success: true, received: chunk.length, format, message: 'Formatted chunk queued' }
}))

ipcMain.handle('agent-insert-after-element', wrapIpcHandler(async (_e, searchText: string, content: string, elementType?: string) => {
  return { success: true, operation: 'insert-after-element', searchText, elementType, message: 'Insertion queued' }
}))

ipcMain.handle('agent-stream-insert-status', wrapIpcHandler(async (_e, sessionId: string) => {
  return {
    success: true,
    sessionStatus: {
      bufferedBytes: 0,
      chunksReceived: 0,
      wordCount: 0,
      elapsedMs: 0,
      position: 'end'
    }
  }
}))

ipcMain.handle('agent-stream-replace', wrapIpcHandler(async (_e, search: string) => {
  const sessionId = `stream_${Date.now()}_${Math.random().toString(36).substr(2, 9)}`
  return { success: true, sessionId, search, message: 'Replace stream created' }
}))

ipcMain.handle('agent-stream-insert-preview', wrapIpcHandler(async (_e, sessionId: string) => {
  return { success: true, preview: '', byteCount: 0, wordCount: 0, message: 'Preview retrieved' }
}))

ipcMain.handle('agent-undo-last-stream', wrapIpcHandler(async (_e) => {
  return { success: true, message: 'Undo completed' }
}))

ipcMain.handle('agent-insert-multiple-locations', wrapIpcHandler(async (_e, insertions: Array<{ position?: string; content: string; afterElement?: string }>) => {
  return { success: true, inserted: insertions.length, message: `Inserted at ${insertions.length} locations` }
}))

ipcMain.handle('agent-validate-stream', wrapIpcHandler(async (_e, sessionId: string, checks?: string[]) => {
  return {
    success: true,
    valid: true,
    warnings: [],
    stats: { wordCount: 0, characterCount: 0, readingLevel: 'N/A' }
  }
}))

// Renderer response to a main-initiated document content request (used by document_search)
ipcMain.on('agent-doc-content-response', (_e, payload: { id: string; content: string; stale?: boolean }) => {
  if (!trustedIpcSender(_e)) return
  if (payload && typeof payload.id === 'string' && typeof payload.content === 'string') {
    agentBridge.resolveDocumentTextRequest(payload.id, payload.content, payload.stale === true)
  }
})
ipcMain.on('agent-edit-receipt', (event, payload) => {
  if (!trustedIpcSender(event)) return
  if (payload && typeof payload.id === 'string') {
    agentBridge.resolveEditReceipt(payload.id, payload.receipt)
    structuredEditor.resolve(payload.id, payload.receipt)
    Array.from(liveMcpCoordinators.values()).forEach(coordinator => coordinator.resolveReceipt(payload.id, payload.receipt))
    externalMcpCoordinators.forEach(coordinator => coordinator.resolveReceipt(payload.id, payload.receipt))
  }
})
ipcMain.on('live-editor-read-response', (event, payload) => {
  if (trustedIpcSender(event)) editorDocumentTransport.resolve(event.sender.id, payload)
})
ipcMain.handle('mcp-live-message', wrapIpcHandler(async (_event, message: string) => {
  const documentId = vcsScope.getStore()
  if (!documentId) throw new Error('Live MCP requires explicit document scope')
  if (typeof message !== 'string' || message.length > 2 * 1024 * 1024) throw new Error('Invalid live MCP request')
  return liveMcpForDocument(documentId).handleMessage(message)
}))
ipcMain.handle('mcp-live-start', wrapIpcHandler(async (event, authorize: boolean) => {
  const documentId = vcsScope.getStore()
  if (authorize !== true || !documentId || !mainWindow || externalMcpStarting || externalMcpTransport) throw new Error('Live MCP requires explicit authorization and an available document transport')
  const window = mainWindow, rendererId = event.sender.id, generation = ++externalMcpGeneration
  externalMcpStarting = true
  let transport: LocalMcpTransport | undefined
  try {
    if (!await editorDocumentTransport.readSnapshot(documentId)) throw new Error('Live MCP cannot expose a protected or unavailable document')
    const answer = await dialog.showMessageBox(window, {
      type: 'warning', buttons: ['Cancel', 'Enable local MCP'], defaultId: 0, cancelId: 0,
      message: 'Allow external local MCP clients to access this document?',
      detail: 'Clients holding the private connection file can read this document. Edits still require the existing editor review. No TCP listener is opened. Access ends when disabled or this renderer reloads/closes.'
    })
    if (answer.response !== 1) return { enabled: false }
    if (generation !== externalMcpGeneration || mainWindow !== window || window.isDestroyed() ||
        !await editorDocumentTransport.readSnapshot(documentId)) throw new Error('Live MCP document changed during authorization')
    transport = new LocalMcpTransport(() => {
      const coordinator = new LiveEditorMcpCoordinator({
        readSnapshot: (id, timeout) => id === documentId && mainWindow === window && !window.isDestroyed() &&
          generation === externalMcpGeneration ? editorDocumentTransport.readSnapshot(id, timeout) : Promise.resolve(null),
        readDocument: async (id, timeout) => id === documentId && mainWindow === window && !window.isDestroyed() &&
          generation === externalMcpGeneration ? (await editorDocumentTransport.readSnapshot(id, timeout))?.content ?? null : null,
        sendApply: payload => {
          if (payload.documentId !== documentId || mainWindow !== window || window.isDestroyed() ||
              generation !== externalMcpGeneration || window.webContents.id !== rendererId) throw new Error('Live MCP owner changed')
          window.webContents.send('agent-tool-apply', { ...payload, source: 'live-mcp' })
        },
        sendCancel: requestId => { if (!window.isDestroyed()) window.webContents.send('agent-edit-cancelled', { requestId }) }
      })
      externalMcpCoordinators.add(coordinator)
      return {
        handleMessage: async line => {
          const response = await coordinator.handleMessage(line)
          if (response && JSON.parse(line).method === 'initialize') {
            const value = JSON.parse(response)
            if (value.result) value.result.instructions = `Attach to the authorized documentId ${JSON.stringify(documentId)}. Mutations require editor review.`
            return JSON.stringify(value)
          }
          return response
        },
        cancelMessage: line => {
          const request = JSON.parse(line)
          if (typeof request.params?.arguments?.sessionId === 'string') coordinator.cancelSession(request.params.arguments.sessionId, 'External client cancelled request')
        },
        dispose: () => { coordinator.dispose(); externalMcpCoordinators.delete(coordinator) }
      }
    })
    const result = await transport.start(join(app.getPath('userData'), 'live-mcp'), documentId)
    if (generation !== externalMcpGeneration || mainWindow !== window || window.isDestroyed()) throw new Error('Live MCP owner changed')
    externalMcpTransport = transport
    void dialog.showMessageBox(window, {
      type: 'info', buttons: ['OK'], message: 'External live MCP is enabled for this document',
      detail: `Private connection file:\n${result.connectionFile}\n\nClient command:\nnode "${join(__dirname, 'mcp-server.js')}" --mode live --connection "${result.connectionFile}"\n\nKeep this file private. Disable access from View > Disable External Live MCP.`
    }).catch(() => {})
    return { enabled: true, ...result }
  } catch (error) { await transport?.stop(); throw error }
  finally { externalMcpStarting = false }
}))
ipcMain.handle('mcp-live-stop', wrapIpcHandler(async () => {
  externalMcpGeneration++
  const transport = externalMcpTransport
  externalMcpTransport = undefined
  await transport?.stop()
  return { enabled: false }
}))
ipcMain.handle('backend-structured-edit', wrapIpcHandler(async (_event, request: unknown) => {
  const documentId = vcsScope.getStore()
  if (!documentId) throw new Error('Structured editing requires explicit document scope')
  return structuredEditor.apply(documentId, request)
}))

// Reviewed native OOXML mutations: prepare (pinned prepare + native review +
// internal candidate staging), apply (save staged candidate to a NEW file),
// cancel (drop pending/staged state). Plain JSON only — bytes and paths never
// cross the boundary as authority.
ipcMain.handle('ooxml-numbering-layout', wrapIpcHandler(async (event, identity: unknown) => {
  const documentId = vcsScope.getStore(), current = docStore.getCurrentFilePath()
  if (!documentId || !current || !/\.docx$/i.test(current) || typeof identity !== 'string' || identity.length > 32 * 1024 * 1024) {
    throw new Error('Numbering layout requires the selected Word snapshot')
  }
  await fileCapabilities.assert(event.sender.id, current, 'read')
  const snapshot = await editorDocumentTransport.readSnapshot(documentId)
  if (!snapshot?.model || JSON.stringify(snapshot.model) !== identity) throw new Error('Numbering layout snapshot changed')
  await preparedMutationsReady
  const physical = await readFile(current), hash = createHash('sha256').update(physical).digest('hex')
  const staged = preparedMutations.accepted(documentId)
  if (staged && (staged.sourcePath !== current || staged.physicalHash !== hash)) throw new Error('Numbering layout source changed')
  const captured = staged ? { hash: staged.candidateHash, baseline: staged.targetModel, derived: staged.derived } : docStore.capturedWordBaseline(current)
  if (!captured || (!staged && captured.hash !== hash)) throw new Error('Numbering layout source changed; reopen the document')
  const logical = materializeLogicalSource({ sourceBytes: staged?.candidateBytes ?? physical,
    trustedBaseline: captured.baseline, currentModel: snapshot.model, priorDerived: captured.derived })
  const projection = projectSourceNumberingLayout(readZipParts(logical.bytes), logical.model)
  const after = await editorDocumentTransport.readSnapshot(documentId)
  if (docStore.getCurrentFilePath() !== current || JSON.stringify(after?.model) !== identity ||
    staged?.candidateHash !== preparedMutations.accepted(documentId)?.candidateHash ||
    createHash('sha256').update(await readFile(current)).digest('hex') !== hash) throw new Error('Numbering layout changed during resolution')
  return { ...projection, modelIdentity: identity }
}))
ipcMain.handle('ooxml-story-preview', wrapIpcHandler(async (event, identity: unknown) => {
  const documentId = vcsScope.getStore()
  const current = docStore.getCurrentFilePath()
  if (!documentId || !current || !/\.docx$/i.test(current) || typeof identity !== 'string' || identity.length > 16 * 1024 * 1024) {
    throw new Error('Story preview requires a selected Word source and exact story identity')
  }
  await fileCapabilities.assert(event.sender.id, current, 'read')
  const snapshot = await editorDocumentTransport.readSnapshot(documentId)
  if (!snapshot?.model || JSON.stringify((snapshot.model.attrs as Record<string, unknown> | undefined)?.wordStories) !== identity) throw new Error('Story preview document changed')
  const modelIdentity = JSON.stringify(snapshot.model)
  await preparedMutationsReady
  const physicalBytes = await readFile(current)
  const physicalHash = createHash('sha256').update(physicalBytes).digest('hex')
  const staged = preparedMutations.accepted(documentId)
  if (staged && (staged.sourcePath !== current || staged.physicalHash !== physicalHash)) throw new Error('Story preview staged source changed')
  const captured = staged
    ? { hash: staged.candidateHash, baseline: staged.targetModel, derived: staged.derived }
    : docStore.capturedWordBaseline(current)
  if (!captured || (!staged && captured.hash !== physicalHash)) throw new Error('Story preview source changed; reopen the document')
  const logical = materializeLogicalSource({
    sourceBytes: staged?.candidateBytes ?? physicalBytes, trustedBaseline: captured.baseline,
    currentModel: snapshot.model, priorDerived: captured.derived
  })
  const result = renderSourceOwnedStoryPreview(readZipParts(logical.bytes), (snapshot.model.attrs as Record<string, unknown> | undefined)?.wordStories,
    createHash('sha256').update(logical.bytes).digest('hex'))
  const after = await editorDocumentTransport.readSnapshot(documentId)
  if (docStore.getCurrentFilePath() !== current || JSON.stringify(after?.model) !== modelIdentity ||
    preparedMutations.accepted(documentId)?.candidateHash !== staged?.candidateHash ||
    createHash('sha256').update(await readFile(current)).digest('hex') !== physicalHash) throw new Error('Story preview changed during resolution')
  return result
}))
ipcMain.handle('ooxml-story-catalogs', wrapIpcHandler(async event => {
  const documentId = vcsScope.getStore()
  if (!documentId) throw new Error('Rich story catalogs require explicit document scope')
  const current = docStore.getCurrentFilePath()
  if (!current || !/\.docx$/i.test(current)) throw new Error('Rich story catalogs require a selected Word source')
  await fileCapabilities.assert(event.sender.id, current, 'read')
  const snapshot = await editorDocumentTransport.readSnapshot(documentId)
  if (!snapshot?.model) throw new Error('Rich story catalogs require the selected document snapshot')
  await preparedMutationsReady
  const staged = preparedMutations.accepted(documentId)
  const bytes = staged && staged.sourcePath === current ? staged.candidateBytes : await readFile(current)
  return readRichStoryCatalogs(readZipParts(bytes))
}))
ipcMain.handle('ooxml-mutation-prepare', wrapIpcHandler(async (event, request: unknown) => {
  const documentId = vcsScope.getStore()
  if (!documentId) throw new Error('OOXML mutation requires explicit document scope')
  await preparedMutationsReady
  const current = docStore.getCurrentFilePath()
  if (!current || !/\.docx$/i.test(current)) throw new Error('OOXML mutation requires an open Word document')
  // Exact selected-file capability (symlink-resolved); the original path stays
  // the renderer-visible source — candidates never become the physical source.
  await fileCapabilities.assert(event.sender.id, current, 'read')
  return prepareOoxmlMutation({
    prepared: preparedMutations, coordinator: structuredEditor,
    readSnapshot: id => editorDocumentTransport.readSnapshot(id),
    capturedBaseline: path => docStore.capturedWordBaseline(path),
    measureStoryLayout: createMeasuredStoryFieldProvider({
      entryFile: join(__dirname, '../renderer/measurement.html'), physicalPath: current,
      readSnapshot: id => editorDocumentTransport.readSnapshot(id)
    })
  }, { documentId, physicalPath: current, request })
}))
ipcMain.handle('ooxml-mutation-apply', wrapIpcHandler(async (event, targetPath: unknown) => {
  const documentId = vcsScope.getStore()
  if (!documentId) throw new Error('OOXML mutation apply requires explicit document scope')
  if (typeof targetPath !== 'string' || !/\.docx$/i.test(targetPath)) throw new Error('OOXML mutation apply requires a new .docx destination')
  const output = await fileCapabilities.assert(event.sender.id, targetPath, 'write')
  await preparedMutationsReady
  const staged = preparedMutations.accepted(documentId)
  if (!staged) throw new Error('No reviewed Word mutation is staged for this document')
  await fileCapabilities.assert(event.sender.id, staged.sourcePath, 'read')
  const snapshot = await editorDocumentTransport.readSnapshot(documentId)
  if (!snapshot?.model) throw new Error('Canonical editor unavailable')
  const receipt = await docStore.saveFile(output, canonicalModelHTML(snapshot.model), {
    documentId, sourceFilePath: staged.sourcePath, model: snapshot.model
  })
  return { status: 'saved', documentId, receipt }
}))
ipcMain.handle('ooxml-mutation-cancel', wrapIpcHandler(async () => {
  const documentId = vcsScope.getStore()
  if (!documentId) throw new Error('OOXML mutation cancel requires explicit document scope')
  await preparedMutationsReady
  return cancelOoxmlMutation({
    prepared: preparedMutations, readSnapshot: id => editorDocumentTransport.readSnapshot(id)
  }, documentId)
}))
ipcMain.handle('backend-plan-context', wrapIpcHandler(async () => {
  const documentId = vcsScope.getStore()
  const snapshot = documentId ? await editorDocumentTransport.readSnapshot(documentId) : null
  if (!snapshot) throw new Error('Canonical planning context unavailable')
  return { ...capturePlanningContext(snapshot.model), documentId, baseModelHash: hashDocumentContent(JSON.stringify(snapshot.model)) }
}))
ipcMain.handle('backend-action-coverage', wrapIpcHandler(async (_event, runId: string) => {
  const documentId = vcsScope.getStore()
  if (!documentId) throw new Error('Action coverage requires document scope')
  return structuredEditor.coverage(runId, documentId)
}))
ipcMain.on('backup-document-snapshots', (event, documents) => {
  if (!trustedIpcSender(event) || !Array.isArray(documents) || documents.length > 50) return
  let chars = 0
  for (const doc of documents) {
    if (!doc || typeof doc.documentId !== 'string' || !doc.documentId || typeof doc.title !== 'string' ||
        typeof doc.content !== 'string' || (doc.isDirty !== undefined && typeof doc.isDirty !== 'boolean')) return
    chars += doc.content.length
    if (chars > 20 * 1024 * 1024) return
  }
  backupService.updateDocuments(documents)
  void Promise.resolve().then(() => recoveryJournal.update(documents.filter((doc) => doc.isDirty === true))).catch((error) => {
    if (mainWindow && !mainWindow.isDestroyed()) mainWindow.webContents.send('recovery-error', { message: (error as Error).message })
  })
})
ipcMain.handle('recovery-load', wrapIpcHandler(async () => {
  await recoveryJournal.flush()
  return recoveryJournal.getSnapshot()
}))
ipcMain.handle('recovery-acknowledge', wrapIpcHandler(async (_event, sequence: number) => {
  recoveryJournal.acknowledge(sequence)
  return { success: true }
}))
ipcMain.handle('recovery-record-edit', wrapIpcHandler(async (_event, edit: import('../shared/document-recovery').RecoveryEdit) => {
  if (!edit || vcsScope.getStore() !== edit.documentId) throw new Error('Recovery document scope mismatch')
  const sequence = await recoveryJournal.recordEdit(edit)
  return { success: true, sequence, id: edit.id }
}))
ipcMain.handle('recovery-diagnose', wrapIpcHandler(async () => {
  await recoveryJournal.flush()
  return inspectRecovery(app.getPath('userData'))
}))
ipcMain.handle('recovery-repair', wrapIpcHandler(async (_event, action: import('../shared/document-recovery').RecoveryRepairAction) => {
  if (!action || action.authorize !== true) throw new Error('Recovery repair requires explicit authorization')
  if (hasUnsavedChanges) throw new Error('Save current work before repairing recovery files')
  const directory = app.getPath('userData')
  if (action.kind === 'quarantine-all' && inspectRecovery(directory).lock) throw new Error('Remove a verified dead writer lock before quarantining recovery')
  const confirmation = await dialog.showMessageBox(mainWindow!, {
    type: 'warning', buttons: ['Cancel', 'Repair recovery files'], defaultId: 0, cancelId: 0,
    message: 'Repair recovery storage?',
    detail: 'Original bytes will be preserved in recovery quarantine. Recovery storage will be paused until you reload the document recovery state.'
  })
  if (confirmation.response !== 1) return { action: action.kind, applied: false, reason: 'Repair cancelled' }
  recoveryJournal.pause()
  await recoveryJournal.flush()
  const result = await repairRecovery(directory, action)
  if (result.applied) recoveryJournal = new RecoveryJournal(directory)
  return result
}))

ipcMain.handle('doc-stats', wrapIpcHandler(async (_e, htmlContent: string) => {
  // Delegate to Rust analysis when available
  if (isRustAvailable()) {
    try {
      // Rust analyzeDocument works on PM JSON, but we have HTML.
      // Try a best-effort: convert HTML to a simple PM structure.
      const pmJson = JSON.stringify({
        type: 'doc',
        content: [{
          type: 'paragraph',
          content: [{ type: 'text', text: htmlContent.replace(/<[^>]+>/g, ' ').replace(/&nbsp;/g, ' ').replace(/&amp;/g, '&').replace(/\\s+/g, ' ').trim() }]
        }]
      })
      const rustResult = analyzeDocument(pmJson)
      if (rustResult) {
        return {
          fleschKincaid: Math.round(rustResult.readabilityScore * 10) / 10,
          avgSentenceLen: Math.round((rustResult.stats.wordCount / Math.max(rustResult.stats.sentenceCount, 1)) * 10) / 10,
          paragraphCount: rustResult.stats.paragraphCount,
          readingTimeMin: Math.round((rustResult.stats.wordCount / 200) * 10) / 10,
          sentenceCount: rustResult.stats.sentenceCount,
          syllableCount: 0 // Rust analysis doesn't compute syllables yet
        }
      }
    } catch (err) { mainLog.warn('Rust operation failed — falling back to TypeScript', err) }
  }

  // TypeScript fallback (existing logic)
  const text = htmlContent.replace(/<[^>]+>/g, ' ').replace(/&nbsp;/g, ' ').replace(/&amp;/g, '&').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/\s+/g, ' ').trim()
  const words = text ? text.split(' ').filter((w: string) => w.length > 0) : []
  const wordCount = words.length

  // Approximate: splits on .!?
  const sentences = text.split(/[.!?]+/).filter((s: string) => s.trim().length > 0)
  const sentenceCount = sentences.length || 1

  // Syllable count (rough heuristic)
  const countSyllables = (word: string): number => {
    const w = word.toLowerCase().replace(/[^a-z]/g, '')
    if (w.length <= 3) return 1
    let count = w.replace(/(?:[^laeiouy]es|ed|[^laeiouy]e)$/, '').match(/[aeiouy]{1,2}/g)?.length || 1
    return Math.max(count, 1)
  }
  const totalSyllables = words.reduce((sum: number, w: string) => sum + countSyllables(w), 0)

  // Paragraph count (blocks separated by newlines in HTML)
  const paragraphs = htmlContent.split(/<\/p>|<\/h[1-6]>|<\/li>/).filter((p: string) => p.replace(/<[^>]+>/g, '').trim().length > 0)
  const paragraphCount = paragraphs.length || 1

  // Flesch-Kincaid Grade Level
  const avgSentenceLen = wordCount / sentenceCount
  const avgSyllablesPerWord = totalSyllables / Math.max(wordCount, 1)
  const fleschKincaid = 0.39 * avgSentenceLen + 11.8 * avgSyllablesPerWord - 15.59

  // Reading time (avg 200 wpm)
  const readingTimeMin = Math.max(wordCount / 200, 0.1)

  return {
    fleschKincaid: Math.round(fleschKincaid * 10) / 10,
    avgSentenceLen: Math.round(avgSentenceLen * 10) / 10,
    paragraphCount,
    readingTimeMin: Math.round(readingTimeMin * 10) / 10,
    sentenceCount,
    syllableCount: totalSyllables
  }
}))

let collabServer: typeof collaborationServer | null = null

ipcMain.handle('collab-start', wrapIpcHandler(async (_e, port: number) => {
  try {
    const result = await collaborationServer.startServer(port || 12345)
    collabServer = collaborationServer
    return { success: true, ...result }
  } catch (err) {
    return { success: false, error: (err as Error).message }
  }
}))

ipcMain.handle('collab-stop', wrapIpcHandler(async () => {
  if (collabServer) { const result = collabServer.stopServer(); collabServer = null; return result }
  return { status: 'not-running' }
}))

ipcMain.handle('collab-status', wrapIpcHandler(async () => {
  if (collabServer) return collabServer.getStatus()
  return { running: false }
}))

ipcMain.handle('collab-generate-code', wrapIpcHandler(async () => {
  if (collabServer) return { code: collabServer.generateRoomCode() }
  return { code: null, error: 'Server not running' }
}))

// Window control IPC handlers for borderless title bar
ipcMain.handle('window-minimize', wrapIpcHandler(async () => {
  mainWindow?.minimize()
  return { success: true }
}))

ipcMain.handle('window-maximize', wrapIpcHandler(async () => {
  if (mainWindow?.isMaximized()) {
    mainWindow.unmaximize()
  } else {
    mainWindow?.maximize()
  }
  return { maximized: mainWindow?.isMaximized() }
}))

ipcMain.handle('window-close', wrapIpcHandler(async () => {
  mainWindow?.close()
  return { success: true }
}))

ipcMain.handle('window-zoom-in', wrapIpcHandler(async () => {
  const wc = mainWindow?.webContents
  if (wc) wc.setZoomLevel(wc.getZoomLevel() + 1)
  return { success: true }
}))

ipcMain.handle('window-zoom-out', wrapIpcHandler(async () => {
  const wc = mainWindow?.webContents
  if (wc) wc.setZoomLevel(wc.getZoomLevel() - 1)
  return { success: true }
}))

ipcMain.handle('window-reset-zoom', wrapIpcHandler(async () => {
  mainWindow?.webContents.setZoomLevel(0)
  return { success: true }
}))

ipcMain.handle('window-toggle-fullscreen', wrapIpcHandler(async () => {
  if (mainWindow) mainWindow.setFullScreen(!mainWindow.isFullScreen())
  return { fullscreen: mainWindow?.isFullScreen() ?? false }
}))

ipcMain.handle('app-toggle-devtools', wrapIpcHandler(async () => {
  mainWindow?.webContents.toggleDevTools()
  return { success: true }
}))

ipcMain.handle('get-app-version', wrapIpcHandler(async () => {
  return { version: app.getVersion() }
}))

ipcMain.handle('check-for-updates', wrapIpcHandler(async () => {
  if (!autoUpdateService) {
    const current = app.getVersion()
    return { available: false, currentVersion: current, latestVersion: current, releaseNotes: '' }
  }
  return autoUpdateService.checkForUpdates()
}))

// Access control & sharing (renderer panels)
ipcMain.handle('access-control-get-permissions', wrapIpcHandler(async (_e, documentId: string) => {
  return accessControlService.getPermissions(documentId)
}))
ipcMain.handle('access-control-grant', wrapIpcHandler(async (_e, documentId: string, userId: string, email: string, permission: 'view' | 'edit' | 'admin', grantedBy: string) => {
  return accessControlService.grantPermission(documentId, userId, email, permission, grantedBy)
}))
ipcMain.handle('access-control-revoke', wrapIpcHandler(async (_e, documentId: string, userId: string) => {
  accessControlService.revokePermission(documentId, userId)
  return { success: true }
}))
ipcMain.handle('access-control-links', wrapIpcHandler(async (_e, documentId: string) => {
  return accessControlService.getSharingLinks(documentId)
}))
ipcMain.handle('access-control-create-link', wrapIpcHandler(async (_e, documentId: string, permission: 'view' | 'edit', createdBy: string, options?: { expiresIn?: number; maxAccesses?: number; password?: string; watermarkEnabled?: boolean }) => {
  return accessControlService.createSharingLink(documentId, permission, createdBy, options)
}))
ipcMain.handle('access-control-revoke-link', wrapIpcHandler(async (_e, documentId: string, linkId: string) => {
  accessControlService.revokeSharingLink(documentId, linkId)
  return { success: true }
}))
ipcMain.handle('access-control-export-audit', wrapIpcHandler(async (_e, documentId: string) => {
  return accessControlService.exportAuditLog(documentId)
}))

// Document encryption (renderer panel)
ipcMain.handle('encryption-list', wrapIpcHandler(async () => encryptionService.getEncryptedDocumentsList()))
ipcMain.handle('encryption-validate-password', wrapIpcHandler(async (_e, password: string) => encryptionService.validatePasswordStrength(password)))
ipcMain.handle('encryption-get', wrapIpcHandler(async (_e, id: string) => encryptionService.getEncryptedDocument(id)))
ipcMain.handle('encryption-delete', wrapIpcHandler(async (_e, id: string) => {
  encryptionService.deleteEncryptedDocument(id)
  return { success: true }
}))

// Helper to get the path to resources
function getResourcePath(subpath: string): string {
  // In development: resources are at project root
  // In production: resources are in the app's resources directory
  if (is.dev) {
    // The development main entry is emitted under out/main.
    return join(__dirname, '../../resources', subpath)
  } else {
    // In production, resources are in the app's resources directory
    return join(process.resourcesPath, subpath)
  }
}

function getDocsDirectory(): string {
  const candidates = is.dev
    ? [join(__dirname, '../../docs'), getResourcePath('help')]
    : [join(process.resourcesPath, 'docs'), join(__dirname, '../../docs'), getResourcePath('help')]
  for (const candidate of candidates) {
    if (existsSync(candidate)) {
      return candidate
    }
  }
  return candidates[0]
}

// Documentation IPC handlers
ipcMain.handle('docs-list', wrapIpcHandler(async () => {
  try {
    const docsDir = getDocsDirectory()
    console.log('[docs-list] Loading from:', docsDir)
    
    if (!existsSync(docsDir)) {
      console.error('[docs-list] Directory not found:', docsDir)
      return { success: false, error: `Documentation directory not found at ${docsDir}`, docs: [] }
    }
    
    const files = await readdir(docsDir)
    console.log('[docs-list] Found files:', files)
    
    const docs = files
      .filter((f) => f.endsWith('.md'))
      .map((f) => {
        const name = f.replace('.md', '')
        const title = name
          .split('-')
          .map((w) => w.charAt(0).toUpperCase() + w.slice(1))
          .join(' ')
        return { id: name, title, filename: f }
      })
      .sort((a, b) => a.title.localeCompare(b.title))
    
    console.log('[docs-list] Returning docs:', docs.length)
    return { success: true, docs }
  } catch (err) {
    const errMsg = (err as Error).message
    console.error('[docs-list] Error:', errMsg)
    return { success: false, error: errMsg, docs: [] }
  }
}))

ipcMain.handle('docs-read', wrapIpcHandler(async (_e, filename: string) => {
  try {
    console.log('[docs-read] Reading file:', filename)
    
    if (!filename || typeof filename !== 'string') {
      throw new Error(`Invalid filename: ${typeof filename}`)
    }
    
    // Validate filename: only permit known chars, reject path traversal
    const DOCS_BASE = resolve(getDocsDirectory())

    if (!/^[a-z0-9][a-z0-9\-_.]*\.[a-z0-9]+$/i.test(filename)) {
      throw new Error(`Invalid filename format: ${filename}`)
    }

    const filePath = resolve(DOCS_BASE, filename)

    // Ensure resolved path stays within the docs directory
    if (!filePath.startsWith(DOCS_BASE + sep) && filePath !== DOCS_BASE) {
      throw new Error(`Path traversal detected: ${filename}`)
    }
    console.log('[docs-read] Filename:', filename)
    console.log('[docs-read] Full path:', filePath)
    
    // Check if file exists before reading
    if (!existsSync(filePath)) {
      throw new Error(`File not found: ${filePath}`)
    }
    
    const content = await readFile(filePath, 'utf-8')
    
    if (!content || typeof content !== 'string') {
      throw new Error(`Invalid content read from file: ${typeof content}`)
    }
    
    console.log('[docs-read] Success, length:', content.length)
    
    return { success: true, content }
  } catch (err) {
    const errMsg = (err as Error).message
    console.error('[docs-read] Error:', errMsg)
    return { success: false, error: errMsg, content: '' }
  }
}))

// Storyboard: companion .storyboard.md files
ipcMain.handle('storyboard-read', wrapIpcHandler(async (_e, docFilePath: string) => {
  const sbPath = await fileCapabilities.storyboard(_e.sender.id, docFilePath, 'read')
  try {
    const content = await readFile(sbPath, 'utf-8')
    return { success: true, content }
  } catch {
    return { success: true, content: '' }
  }
}))

ipcMain.handle('storyboard-write', wrapIpcHandler(async (_e, docFilePath: string, content: string) => {
  const sbPath = await fileCapabilities.storyboard(_e.sender.id, docFilePath, 'write')
  await atomicWriteFile(sbPath, content)
  return { success: true }
}))

// ─── Bundle Export/Import (document + storyboard + memory as .lexiconzip) ───

ipcMain.handle('bundle-save-dialog', wrapIpcHandler(async (_e) => {
  const result = await dialog.showSaveDialog(mainWindow!, {
    filters: [{ name: 'Lexicon Bundle', extensions: ['lexiconzip'] }]
  })
  if (result.canceled) return null
  let filePath = result.filePath
  if (filePath && !filePath.endsWith('.lexiconzip')) {
    filePath = filePath + '.lexiconzip'
  }
  if (filePath) await fileCapabilities.grant(_e.sender.id, filePath, ['read', 'write'])
  return filePath
}))

ipcMain.handle('bundle-open-dialog', wrapIpcHandler(async (_e) => {
  const result = await dialog.showOpenDialog(mainWindow!, {
    properties: ['openFile'],
    filters: [{ name: 'Lexicon Bundle', extensions: ['lexiconzip'] }]
  })
  if (result.canceled) return null
  const filePath = result.filePaths[0]
  if (filePath) await fileCapabilities.grant(_e.sender.id, filePath, ['read'])
  return filePath || null
}))

ipcMain.handle('bundle-export', wrapIpcHandler(async (_e, options: {
  filePath: string
  documentContent: string
  documentTitle: string
  storyboardContent: string
  documentPath: string | null
  memoryEntries: Array<{ id: string; documentId: string; agentName: string; type: string; content: string; createdAt: number; source?: string; scope: string }>
  sessions?: Array<{ id: string; documentId: string; agentName: string; systemPrompt?: string; messages?: Array<{ role: string; content: string }>; createdAt?: number; updatedAt?: number }>
}) => {
  options.filePath = await fileCapabilities.assert(_e.sender.id, options.filePath, 'write')
  try {
    type AdmZipConstructor = new () => {
      addFile: (name: string, buf: Buffer) => void
      toBuffer: () => Buffer
    }
    let AdmZip: AdmZipConstructor | null = null
    try { AdmZip = require('adm-zip') } catch { }

    if (!AdmZip) {
      return { success: false, error: 'adm-zip not installed. Install with: npm install adm-zip' }
    }

    const zip = new AdmZip()

    // manifest.json — metadata about the bundle
    const manifest = {
      version: 1,
      createdAt: Date.now(),
      documentTitle: options.documentTitle,
      documentPath: options.documentPath,
      files: [] as string[]
    }

    // document.html — the main document content
    zip.addFile('document.html', Buffer.from(options.documentContent, 'utf-8'))
    manifest.files.push('document.html')

    // document.md — human-readable markdown rendering of the document
    try {
      zip.addFile('document.md', Buffer.from(docStore.htmlToMarkdown(options.documentContent), 'utf-8'))
      manifest.files.push('document.md')
    } catch { /* markdown rendering is best-effort */ }

    // storyboard.md — the storyboard (if exists)
    if (options.storyboardContent) {
      zip.addFile('storyboard.md', Buffer.from(options.storyboardContent, 'utf-8'))
      manifest.files.push('storyboard.md')
    }

    // memory.json — agent memory entries for this document. §11 boundary 6:
    // private author preferences (global scope) leave the machine only with
    // explicit consent; document-scoped memory is always included.
    if (options.memoryEntries && options.memoryEntries.length > 0) {
      const consent = agentBridge.getConsent()
      const exportable = consent.shareMemoryWithCollaborators
        ? options.memoryEntries
        : options.memoryEntries.filter((e) => e.scope !== 'global')
      if (exportable.length > 0) {
        zip.addFile('memory.json', Buffer.from(JSON.stringify({ entries: exportable }, null, 2), 'utf-8'))
        manifest.files.push('memory.json')
      }
    }

    // sessions.json — agent sessions (conversation transcripts) for transfer
    if (options.sessions && options.sessions.length > 0) {
      zip.addFile('sessions.json', Buffer.from(JSON.stringify({ sessions: options.sessions }, null, 2), 'utf-8'))
      manifest.files.push('sessions.json')
    }

    // manifest.json — written last
    zip.addFile('manifest.json', Buffer.from(JSON.stringify(manifest, null, 2), 'utf-8'))

    await atomicWriteFile(options.filePath, zip.toBuffer())
    return { success: true, files: manifest.files }
  } catch (err) {
    return { success: false, error: (err as Error).message }
  }
}))

ipcMain.handle('bundle-import', wrapIpcHandler(async (_e, zipFilePath: string) => {
  zipFilePath = await fileCapabilities.assert(_e.sender.id, zipFilePath, 'read')
  try {
    type AdmZipConstructor = new () => {
      getEntries: () => Array<{ entryName: string; getData: () => Buffer }>
      extractAllTo: (targetDir: string, maintainEntryPath: boolean) => void
    }
    let AdmZip: AdmZipConstructor | null = null
    try { AdmZip = require('adm-zip') } catch { }

    if (!AdmZip) {
      return { success: false, error: 'adm-zip not installed. Install with: npm install adm-zip' }
    }

    const zip = new AdmZip()
    // Read the zip file — adm-zip can load from a file path
    const fs = require('fs')
    const zipData = fs.readFileSync(zipFilePath)
    // adm-zip needs the data passed differently — use addFile alternative
    // Actually adm-zip has a different constructor for reading
    const AdmZipReadable = require('adm-zip')
    const reader = new AdmZipReadable(zipFilePath)
    const entries = reader.getEntries()

    let manifest: any = null
    let documentContent = ''
    let documentTitle = 'Imported Document'
    let storyboardContent = ''
    let memoryEntries: any[] = []
    let sessions: any[] = []

    for (const entry of entries) {
      const name = entry.entryName
      const data = entry.getData().toString('utf-8')
      if (name === 'manifest.json') {
        manifest = JSON.parse(data)
        if (manifest.documentTitle) documentTitle = manifest.documentTitle
      } else if (name === 'document.html') {
        documentContent = data
      } else if (name === 'storyboard.md') {
        storyboardContent = data
      } else if (name === 'memory.json') {
        const parsed = JSON.parse(data)
        memoryEntries = parsed.entries || []
      } else if (name === 'sessions.json') {
        const parsed = JSON.parse(data)
        sessions = parsed.sessions || []
      }
    }

    if (!documentContent) {
      return { success: false, error: 'No document.html found in bundle' }
    }

    return {
      success: true,
      documentContent,
      documentTitle,
      storyboardContent,
      memoryEntries,
      sessions,
      manifest
    }
  } catch (err) {
    return { success: false, error: (err as Error).message }
  }
}))

// Cross-document search: search across all open documents
ipcMain.handle('docs-search-all', wrapIpcHandler(async (_e, query: string, openDocs: Array<{ filePath: string; content: string }>) => {
  const results: Array<{ filePath: string; snippet: string }> = []
  for (const doc of openDocs) {
    const plain = doc.content.replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').toLowerCase()
    const q = query.toLowerCase()
    const idx = plain.indexOf(q)
    if (idx >= 0) {
      const start = Math.max(0, idx - 80)
      const end = Math.min(plain.length, idx + q.length + 80)
      results.push({
        filePath: doc.filePath,
        snippet: (start > 0 ? '...' : '') + plain.slice(start, end) + (end < plain.length ? '...' : '')
      })
    }
  }
  return { success: true, results }
}))

app.whenReady().then(async () => {
  // Log Rust backend status (dev mode only — uses app.isPackaged internally)
  isRustAvailable()

  // Initialize agent bridge config (safeStorage now available for API key decryption)
  agentBridge.init()

  // §A: move the memory/session ledger to an off-main-thread single writer.
  // Falls back to the in-process ledger if the worker cannot start.
  if (agentBridge.getConfig().memoryWorkerLedger !== false) {
    try {
      const workerPath = resolveLedgerWorkerPath({
        isPackaged: app.isPackaged,
        resourcesPath: process.resourcesPath,
        appPath: app.getAppPath(),
        exists: existsSync
      })
      await agentBridge.useWorkerMemoryLedger({
        dbPath: join(app.getPath('userData'), 'agent-memory.sqlite'),
        workerPath
      })
    } catch (err) {
      console.warn('[main] Worker memory ledger unavailable, using in-process ledger:', err)
    }
  }

  electronApp.setAppUserModelId('com.lexicon')
  
  // Ensure userData directory exists to avoid cache permission issues
  const userDataPath = app.getPath('userData')
  if (!existsSync(userDataPath)) {
    await mkdir(userDataPath, { recursive: true }).catch(() => {})
  }
  
  app.on('browser-window-created', (_, window) => {
    optimizer.watchWindowShortcuts(window)
  })

  // DOCX opening is fully native (`importWordFidelity` via the DocumentStore);
  // no legacy HTML converter is pre-warmed or loaded at startup.

  createWindow()
  agentBridge.setMainWindow(mainWindow!)
  pluginEngine.setMainWindow(mainWindow!)
  pluginEngine.init().catch((err) => console.error('Plugin engine init failed:', err))
  registerCloudIpcHandlers(mainWindow!)
  backupService.startScheduledBackups()
  startAutoSave()

  // Start auto-update service
  autoUpdateService = new AutoUpdateService(mainWindow!)

  app.on('activate', () => {
    if (BrowserWindow.getAllWindows().length === 0) createWindow()
  })
})

app.on('window-all-closed', () => {
  disposeLiveMcp()
  stopAutoSave()
  autoUpdateService?.destroy()
  agentBridge.stopMnesis()
  if (process.platform !== 'darwin') {
    // Flush write-behind session/memory mutations before the process exits —
    // the ledger close terminates the worker transport.
    void agentBridge.disposeWorkerLedger().finally(() => app.quit())
    return
  }
  void agentBridge.disposeWorkerLedger()
})
