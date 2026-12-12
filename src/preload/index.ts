import { contextBridge, ipcRenderer } from 'electron'
import type { AgentMemoryApprovalState } from '../shared/types'
import type { AgentDocumentContext } from '../shared/agent-document-context'

// Increase max listeners to handle many legitimate IPC event listeners
ipcRenderer.setMaxListeners(50)

interface PluginManifestInput {
  name: string
  version: string
  description: string
  author: string
  entry: string
  permissions: string[]
  hooks: string[]
  enabled: boolean
  installed: boolean
}

const invokeDocument = (channel: string, ...args: unknown[]) =>
  ipcRenderer.invoke(channel, ...args, { __documentScope: localStorage.getItem('lexicon-active-document-id') || 'default' })

const api = {
  liveMcp: {
    startTransport: (authorize: boolean) => invokeDocument('mcp-live-start', authorize),
    stopTransport: () => invokeDocument('mcp-live-stop'),
    message: (message: string) => invokeDocument('mcp-live-message', message),
    respondRead: (reply: { id: string; documentId: string; snapshot?: { content: string; model: Record<string, unknown> } }) =>
      ipcRenderer.send('live-editor-read-response', reply)
  },
  backendTools: {
    edit: (request: unknown) => invokeDocument('backend-structured-edit', request),
    context: () => invokeDocument('backend-plan-context'),
    coverage: (runId: string) => invokeDocument('backend-action-coverage', runId)
  },
  ooxmlMutation: {
    numberingLayout: (identity: string) => invokeDocument('ooxml-numbering-layout', identity) as Promise<import('../shared/word-numbering-layout').WordNumberingLayoutProjection>,
    storyPreview: (identity: string) => invokeDocument('ooxml-story-preview', identity) as Promise<import('../shared/word-story-rich-preview').WordStoryPreviewResult>,
    storyCatalogs: () => invokeDocument('ooxml-story-catalogs') as Promise<import('../shared/word-story-rich-request').WordRichStoryCatalogs>,
    prepare: (request: import('../shared/ooxml-mutation').OoxmlMutationDomainRequest) =>
      invokeDocument('ooxml-mutation-prepare', request) as Promise<import('../shared/ooxml-mutation').OoxmlMutationPrepareResult>,
    apply: (targetPath: string) =>
      invokeDocument('ooxml-mutation-apply', targetPath) as Promise<import('../shared/ooxml-mutation').OoxmlMutationApplyResult>,
    cancel: () => invokeDocument('ooxml-mutation-cancel') as Promise<import('../shared/ooxml-mutation').OoxmlMutationCancelResult>
  },
  recovery: {
    diagnose: () => ipcRenderer.invoke('recovery-diagnose'),
    repair: (action: import('../shared/document-recovery').RecoveryRepairAction) => ipcRenderer.invoke('recovery-repair', action),
    load: () => ipcRenderer.invoke('recovery-load'),
    acknowledge: (sequence: number) => ipcRenderer.invoke('recovery-acknowledge', sequence),
    recordEdit: (edit: import('../shared/document-recovery').RecoveryEdit) => {
      if (localStorage.getItem('aw-autoBackupEnabled') !== 'true') return Promise.resolve({ success: false, error: 'Recovery requires opt-in' })
      return invokeDocument('recovery-record-edit', edit)
    }
  },
  backupSnapshots: (documents: Array<{ documentId: string; title: string; content: string; isDirty?: boolean }>) =>
    ipcRenderer.send('backup-document-snapshots', documents),
  // VCS operations
  vcs: (() => {
    // Keep the existing public API while scoping every invocation, including reads.
    const ipcRenderer = { invoke: invokeDocument }
    return {
    commit: (message: string, content: string, model?: Record<string, unknown>) => ipcRenderer.invoke('vcs-commit', message, content, model),
    log: () => ipcRenderer.invoke('vcs-log'),
    diff: (fromId?: string, toId?: string) => ipcRenderer.invoke('vcs-diff', fromId, toId),
    createBranch: (name: string) => ipcRenderer.invoke('vcs-branch-create', name),
    switchBranch: (name: string, expectedHead?: string) => ipcRenderer.invoke('vcs-branch-switch', name, expectedHead),
    listBranches: () => ipcRenderer.invoke('vcs-branch-list'),
    deleteBranch: (name: string) => ipcRenderer.invoke('vcs-branch-delete', name),
    revert: (commitId: string) => ipcRenderer.invoke('vcs-revert', commitId),
    commitSnapshot: (commitId: string) => ipcRenderer.invoke('vcs-commit-snapshot', commitId),
    prepareApplication: (input: Omit<import('../shared/vcs-application').VcsApplicationPrepare, 'documentId'>) =>
      ipcRenderer.invoke('vcs-prepare-application', input),
    acknowledgeApplication: (id: string, afterHash: string) => ipcRenderer.invoke('vcs-acknowledge-application', id, afterHash),
    abortApplication: (id: string, reason?: string) => ipcRenderer.invoke('vcs-abort-application', id, reason),
    applicationSnapshot: () => ipcRenderer.invoke('vcs-application-snapshot'),
    reloadApplications: () => ipcRenderer.invoke('vcs-reload-applications'),
    currentBranch: () => ipcRenderer.invoke('vcs-current-branch'),
    merge: (sourceBranch: string, content: string, message?: string) => ipcRenderer.invoke('vcs-merge', sourceBranch, content, message),
    cherryPick: (commitId: string, workingContent?: string) => ipcRenderer.invoke('vcs-cherry-pick', commitId, workingContent),
    createTag: (name: string, commitId?: string) => ipcRenderer.invoke('vcs-tag-create', name, commitId),
    deleteTag: (name: string) => ipcRenderer.invoke('vcs-tag-delete', name),
    listTags: () => ipcRenderer.invoke('vcs-tag-list'),
    graphLanes: () => ipcRenderer.invoke('vcs-graph-lanes'),
    historySnapshot: (view?: import('../shared/vcs-snapshot').VcsSnapshotView, content?: string) =>
      ipcRenderer.invoke('vcs-history-snapshot', view, content),
    quarantineOrphanedBlobs: () => ipcRenderer.invoke('vcs-quarantine-orphaned-blobs'),
    stashPush: (message?: string, content?: string, model?: Record<string, unknown>) => ipcRenderer.invoke('vcs-stash-push', message, content, model),
    stashPop: () => ipcRenderer.invoke('vcs-stash-pop'),
    stashApply: (id: string) => ipcRenderer.invoke('vcs-stash-apply', id),
    stashDrop: (id: string) => ipcRenderer.invoke('vcs-stash-drop', id),
    stashList: () => ipcRenderer.invoke('vcs-stash-list'),
    rebaseSquash: (commitIds: string[], message?: string) => ipcRenderer.invoke('vcs-rebase-squash', commitIds, message),
    rebaseReorder: (commitIds: string[]) => ipcRenderer.invoke('vcs-rebase-reorder', commitIds),
    rebaseEdit: (commitId: string, newMessage: string) => ipcRenderer.invoke('vcs-rebase-edit', commitId, newMessage),
    blame: (content: string) => ipcRenderer.invoke('vcs-blame', content),
    exportPatch: (fromId?: string, toId?: string) => ipcRenderer.invoke('vcs-export-patch', fromId, toId),
    exportPatchFile: (filePath: string, fromId?: string, toId?: string) => ipcRenderer.invoke('vcs-export-patch-file', filePath, fromId, toId),
    importPatch: (patchContent: string, baseContent?: string) => ipcRenderer.invoke('vcs-import-patch', patchContent, baseContent),
    getHooks: () => ipcRenderer.invoke('vcs-get-hooks'),
    setHooks: (hooks: Record<string, unknown>) => ipcRenderer.invoke('vcs-set-hooks', hooks),
    validateCommit: (message: string) => ipcRenderer.invoke('vcs-validate-commit', message),
    // v0.4.8: Advanced VCS Features
    setBranchProtection: (branchName: string, protection: Record<string, unknown>) => ipcRenderer.invoke('vcs-set-branch-protection', branchName, protection),
    getBranchProtection: (branchName: string) => ipcRenderer.invoke('vcs-get-branch-protection', branchName),
    listBranchProtections: () => ipcRenderer.invoke('vcs-list-branch-protections'),
    removeBranchProtection: (branchName: string) => ipcRenderer.invoke('vcs-remove-branch-protection', branchName),
    createMergeRequest: (sourceBranch: string, targetBranch: string, title: string, description: string, creator: string) => ipcRenderer.invoke('vcs-create-merge-request', sourceBranch, targetBranch, title, description, creator),
    getMergeRequest: (id: string) => ipcRenderer.invoke('vcs-get-merge-request', id),
    listMergeRequests: (status?: string) => ipcRenderer.invoke('vcs-list-merge-requests', status),
    approveMergeRequest: (mrId: string, reviewer: string) => ipcRenderer.invoke('vcs-approve-merge-request', mrId, reviewer),
    rejectMergeRequest: (mrId: string, reviewer: string, comment?: string) => ipcRenderer.invoke('vcs-reject-merge-request', mrId, reviewer, comment),
    closeMergeRequest: (mrId: string) => ipcRenderer.invoke('vcs-close-merge-request', mrId),
    mergeWithStrategy: (sourceBranch: string, content: string, options?: Record<string, unknown>) => ipcRenderer.invoke('vcs-merge-with-strategy', sourceBranch, content, options),
    getThreeWayMergeDiff: (sourceBranch: string) => ipcRenderer.invoke('vcs-get-three-way-merge-diff', sourceBranch),
    mergeMergeRequest: (mrId: string, content: string) => ipcRenderer.invoke('vcs-merge-request', mrId, content),
    completeMergeRequest: (mrId: string, mergeCommitId?: string) => ipcRenderer.invoke('vcs-complete-merge-request', mrId, mergeCommitId)
    }
  })(),

  // Agent operations
  agent: {
    chatStream: (messages: Array<{ role: string; content: string }>, context: Record<string, unknown>) => ipcRenderer.invoke('agent-chat-stream', messages, context),
    abort: () => ipcRenderer.invoke('agent-abort'),
    executeTool: (name: string, args: Record<string, unknown>, context?: AgentDocumentContext) => ipcRenderer.invoke('agent-execute-tool', name, args, context),
    listTools: () => ipcRenderer.invoke('agent-list-tools'),
    configure: (config: { providerId?: string; endpoint?: string; apiKey?: string; model?: string; fastModel?: string; smartModel?: string; modelContextWindow?: number; modelOutputReserve?: number; modelTokenizer?: string }) => ipcRenderer.invoke('agent-configure', config),
    getConfig: () => ipcRenderer.invoke('agent-get-config'),
    getProviderApiKey: (providerId: string) => ipcRenderer.invoke('agent-get-provider-api-key', providerId),
    getPresets: () => ipcRenderer.invoke('agent-presets'),
    addPreset: (preset: { name: string; endpoint: string; apiKey: string; model: string }) => ipcRenderer.invoke('agent-preset-add', preset),
    deletePreset: (id: string) => ipcRenderer.invoke('agent-preset-delete', id),
    applyPreset: (id: string) => ipcRenderer.invoke('agent-preset-apply', id),
    getScratchpad: () => ipcRenderer.invoke('agent-scratchpad-get'),
    setScratchpad: (content: string) => ipcRenderer.invoke('agent-scratchpad-set', content),
    configureAdvanced: (opts: { maxToolTurns?: number; temperature?: number; ollamaFormat?: boolean }) => ipcRenderer.invoke('agent-configure-advanced', opts),
    getAdvanced: () => ipcRenderer.invoke('agent-get-advanced'),
    cancelCompletion: (requestId: string) => ipcRenderer.invoke('agent-cancel-completion', requestId),
    suggest: (docContent: string, context?: AgentDocumentContext) => ipcRenderer.invoke('agent-suggest', docContent, context),
    sessionGetOrCreate: (documentId: string, agentName: string, systemPrompt?: string) => invokeDocument('agent-session-get-or-create', documentId, agentName, systemPrompt),
    sessionAddMessage: (sessionId: string, role: string, content: string) => invokeDocument('agent-session-add-message', sessionId, role, content),
    sessionMessages: (sessionId: string) => invokeDocument('agent-session-messages', sessionId),
    sessionClear: (sessionId: string) => invokeDocument('agent-session-clear', sessionId),
    sessionDelete: (sessionId: string) => invokeDocument('agent-session-delete', sessionId),
    sessionList: (documentId?: string) => invokeDocument('agent-session-list', documentId),
    profiles: () => ipcRenderer.invoke('agent-profiles'),
    profileAdd: (profile: { name: string; role: string; systemPrompt: string; color: string }) => ipcRenderer.invoke('agent-profile-add', profile),
    profileDelete: (id: string) => ipcRenderer.invoke('agent-profile-delete', id),
    multiRun: (documentId: string, userMessage: string, agentNames: string[], context?: Omit<AgentDocumentContext, 'documentId'>) => ipcRenderer.invoke('agent-multi-run', documentId, userMessage, agentNames, context),
    memoryGet: (documentId: string) => ipcRenderer.invoke('agent-memory-get', documentId),
    memoryDelete: (id: string) => ipcRenderer.invoke('agent-memory-delete', id),
    memoryForget: (id: string) => ipcRenderer.invoke('agent-memory-forget', id) as Promise<{
      removedIds: string[]
      suppressedCount: number
      projectionDisposed: boolean
      projectionRebuilt: boolean
      state: 'complete' | 'pending' | 'failed'
      operationId: string
    }>,
    memoryRevokeAccess: (documentId: string) => ipcRenderer.invoke('agent-memory-revoke-access', documentId) as Promise<{
      removedIds: string[]
      suppressedCount: number
      projectionDisposed: boolean
      state: 'complete' | 'pending' | 'failed'
      operationId: string
    }>,
    memoryDeletionStatus: (operationId: string) => ipcRenderer.invoke('agent-memory-deletion-status', operationId),
    memoryPendingDeletions: () => ipcRenderer.invoke('agent-memory-pending-deletions'),
    memorySuppressionsClear: (documentId?: string) => ipcRenderer.invoke('agent-memory-suppressions-clear', documentId) as Promise<{ cleared: number }>,
    consentGet: () => ipcRenderer.invoke('agent-consent-get') as Promise<Record<string, boolean>>,
    consentSet: (partial: Record<string, boolean>) => ipcRenderer.invoke('agent-consent-set', partial) as Promise<Record<string, boolean>>,
    memoryMigrateSessions: () => ipcRenderer.invoke('agent-memory-migrate-sessions') as Promise<{ sessionsConsidered: number; eventsAdded: number }>,
    memoryRebuildProjections: () => ipcRenderer.invoke('agent-memory-rebuild-projections') as Promise<{
      documents: number
      turnsReplayed: number
      skipped: { orphan: number; projected: number; suppressed: number; unexpectedRole: number }
      sidecarUnavailable: boolean
    }>,
    memoryBackups: () => ipcRenderer.invoke('agent-memory-backups') as Promise<Array<{ name: string; createdAt: number }>>,
    memoryBackupRemove: (name: string) => ipcRenderer.invoke('agent-memory-backup-remove', name) as Promise<{ removed: boolean }>,
    memoryClear: (documentId: string) => ipcRenderer.invoke('agent-memory-clear', documentId),
    memorySave: (documentId: string, type: string, content: string, scope?: string) => ipcRenderer.invoke('agent-memory-save', documentId, type, content, scope),
    memoryUpdate: (id: string, content: string) => ipcRenderer.invoke('agent-memory-update', id, content),
    memoryCreate: (documentId: string, type: string, content: string) => ipcRenderer.invoke('agent-memory-create', documentId, type, content),
    memoryConsolidate: (documentId: string) => ipcRenderer.invoke('agent-memory-consolidate', documentId),
    memoryTemplate: (documentId: string, templateType: string) => ipcRenderer.invoke('agent-memory-template', documentId, templateType),
    memorySetApproval: (id: string, state: AgentMemoryApprovalState) => ipcRenderer.invoke('agent-memory-approve', id, state),
    memoryCandidates: (documentId: string) => ipcRenderer.invoke('agent-memory-candidates', documentId),
    memoryRekey: (oldKey: string, newKey: string) => ipcRenderer.invoke('agent-memory-rekey', oldKey, newKey),
    memoryQuarantine: () => ipcRenderer.invoke('agent-memory-quarantine'),
    memoryPolicyGet: () => ipcRenderer.invoke('agent-memory-policy-get'),
    memoryPolicySet: (policy: { rejectedDays: number | null; candidateDays: number | null }) =>
      ipcRenderer.invoke('agent-memory-policy-set', policy),
    memoryQuarantineResolve: (key: string, action: 'keep' | 'discard', documentId?: string) =>
      ipcRenderer.invoke('agent-memory-quarantine-resolve', key, action, documentId),
    mnesisStatus: () => ipcRenderer.invoke('agent-mnesis-status'),
    retireLegacyMnesisStore: (confirm: boolean) => ipcRenderer.invoke('agent-memory-retire-legacy-store', confirm),
    legacyMnesisPlan: () => ipcRenderer.invoke('agent-memory-legacy-plan'),
    migrateLegacyMnesisStore: (confirm: boolean) => ipcRenderer.invoke('agent-memory-migrate-legacy-store', confirm),
    purgeLegacyAnonymousSessions: (confirm: boolean) => ipcRenderer.invoke('agent-memory-purge-legacy-anonymous', confirm),
    memoryStatus: () => ipcRenderer.invoke('agent-memory-status'),
    contextReports: () => ipcRenderer.invoke('agent-context-reports'),
    mnesisSetEnabled: (enabled: boolean) => ipcRenderer.invoke('agent-mnesis-set-enabled', enabled),
    bundleExport: (options: { filePath: string; documentContent: string; documentTitle: string; storyboardContent: string; documentPath: string | null; memoryEntries: Array<Record<string, unknown>> }) => ipcRenderer.invoke('bundle-export', options),
    bundleImport: (zipFilePath: string) => ipcRenderer.invoke('bundle-import', zipFilePath),
    bundleSaveDialog: () => ipcRenderer.invoke('bundle-save-dialog'),
    bundleOpenDialog: () => ipcRenderer.invoke('bundle-open-dialog'),
    orchestrate: (documentId: string, userMessage: string, context?: { documentContent?: string; currentBranch?: string; selection?: string; currentFilePath?: string; protectedDocument?: boolean; sessionId?: string }) => ipcRenderer.invoke('agent-orchestrate', documentId, userMessage, context),
    cancelTaskGraph: (graphId: string) => invokeDocument('agent-task-graph-cancel', graphId),
    inlineSuggest: (documentContent: string, cursorPosition: number, contextBefore: string, context?: AgentDocumentContext) => ipcRenderer.invoke('agent-inline-suggest', documentContent, cursorPosition, contextBefore, context),
    rewriteSelection: (instruction: string, selection: string, context?: AgentDocumentContext) => ipcRenderer.invoke('agent-rewrite-selection', instruction, selection, context),
    summarize: (documentContent: string, style: string, maxLength: number, context?: AgentDocumentContext) => ipcRenderer.invoke('agent-summarize', documentContent, style, maxLength, context),
    // v0.5.3: Streaming insertion methods for real-time LLM text generation
    streamInsertStart: (position: 'end' | 'start' | 'cursor') => ipcRenderer.invoke('agent-stream-insert-start', position),
    streamInsertChunk: (sessionId: string, chunk: string) => ipcRenderer.invoke('agent-stream-insert-chunk', sessionId, chunk),
    streamInsertEnd: (sessionId: string) => ipcRenderer.invoke('agent-stream-insert-end', sessionId),
    streamInsertCancel: (sessionId: string) => ipcRenderer.invoke('agent-stream-insert-cancel', sessionId),
    // v0.5.3: Advanced streaming tools
    streamInsertWithFormat: (sessionId: string, chunk: string, format?: { bold?: boolean; italic?: boolean; heading?: 1 | 2 | 3 }) => ipcRenderer.invoke('agent-stream-insert-with-format', sessionId, chunk, format),
    insertAfterElement: (searchText: string, content: string, elementType?: string) => ipcRenderer.invoke('agent-insert-after-element', searchText, content, elementType),
    streamInsertStatus: (sessionId: string) => ipcRenderer.invoke('agent-stream-insert-status', sessionId),
    streamReplace: (search: string) => ipcRenderer.invoke('agent-stream-replace', search),
    streamInsertPreview: (sessionId: string) => ipcRenderer.invoke('agent-stream-insert-preview', sessionId),
    undoLastStream: () => ipcRenderer.invoke('agent-undo-last-stream'),
    insertMultipleLocations: (insertions: Array<{ position?: string; content: string; afterElement?: string }>) => ipcRenderer.invoke('agent-insert-multiple-locations', insertions),
    validateStream: (sessionId: string, checks?: string[]) => ipcRenderer.invoke('agent-validate-stream', sessionId, checks),
    // v0.5.3: Document intelligence methods
    docContentResponse: (id: string, content: string, stale = false) => ipcRenderer.send('agent-doc-content-response', { id, content, stale }),
    proactiveSuggest: (text: string, context?: AgentDocumentContext) => ipcRenderer.invoke('agent-proactive-suggest', text, context),
    editReceipt: (id: string, receipt: { status: 'applied' | 'rejected' | 'stale' | 'failed'; error?: string; affected?: number; snapshotHash?: string }) =>
      ipcRenderer.send('agent-edit-receipt', { id, receipt }),
    confirmToolApproval: (approved: boolean, identity: { runId: string; approvalId: string; documentId: string }) =>
      ipcRenderer.invoke('agent-confirm-tool', approved, identity),
    setAgentPermissions: (permissions: Record<string, boolean>) => ipcRenderer.invoke('agent-set-permissions', permissions),
    getAgentPermissions: () => ipcRenderer.invoke('agent-get-permissions'),
    fetchModels: (providerId: string, baseUrl: string, apiKey: string) => ipcRenderer.invoke('agent:fetch-models', providerId, baseUrl, apiKey),
    testConnection: (providerId: string, baseUrl: string, apiKey: string) => ipcRenderer.invoke('agent:test-connection', providerId, baseUrl, apiKey),
    validateModel: (providerId: string, baseUrl: string, apiKey: string, model: string) => ipcRenderer.invoke('agent:validate-model', providerId, baseUrl, apiKey, model),
    getModelMetadata: (providerId: string, baseUrl: string, apiKey: string, model: string) => ipcRenderer.invoke('agent:model-metadata', providerId, baseUrl, apiKey, model)
  },

  // Storyboard: companion .storyboard.md files
  storyboard: {
    read: (docFilePath: string) => ipcRenderer.invoke('storyboard-read', docFilePath),
    write: (docFilePath: string, content: string) => ipcRenderer.invoke('storyboard-write', docFilePath, content)
  },

  // File operations
  file: {
    openDialog: () => ipcRenderer.invoke('dialog-open'),
    saveDialog: () => ipcRenderer.invoke('dialog-save'),
    saveAsDialog: (formats?: Array<{ name: string; extensions: string[] }>) => ipcRenderer.invoke('dialog-save-as', formats),
    importDocx: (filePath: string) => ipcRenderer.invoke('docx-import', filePath),
    saveFile: (filePath: string, content: string, snapshot?: import('../shared/document-sidecar').DocumentSnapshot) => ipcRenderer.invoke('docx-save', filePath, content, snapshot),
    exportPdf: (filePath: string, measuredPrintHtml?: string) => ipcRenderer.invoke('export-pdf', filePath, measuredPrintHtml),
    exportMarkdown: (filePath: string, htmlContent: string) => ipcRenderer.invoke('export-markdown', filePath, htmlContent),
    exportEpub: (filePath: string, htmlContent: string) => ipcRenderer.invoke('export-epub', filePath, htmlContent),
    openImageDialog: () => ipcRenderer.invoke('open-image-dialog')
  },

  // v0.7.0: Rust compute bridge (falls back to TS when native addon unavailable)
  compute: {
    analyzeDocument: (pmJson: string) => ipcRenderer.invoke('compute-analyze-document', pmJson),
    searchDocuments: (query: string, limit?: number) => ipcRenderer.invoke('compute-search-documents', query, limit ?? 20),
    isRustAvailable: () => ipcRenderer.invoke('compute-is-rust-available'),
    // Language compute operations
    checkLanguage: (pmJson: string) => ipcRenderer.invoke('compute-check-language', pmJson),
    formatDocument: (pmJson: string) => ipcRenderer.invoke('compute-format-document', pmJson),
    getStats: (htmlContent: string) => ipcRenderer.invoke('doc-stats', htmlContent),
    // Parallel document processing
    processParallel: (pmJson: string, operation: string, search?: string, replace?: string) =>
      ipcRenderer.invoke('compute-process-parallel', pmJson, operation, search, replace)
  },

  editor: {
    insertContent: (content: string, position: 'end' | 'start' | 'cursor') => ipcRenderer.invoke('editor-insert-content', content, position),
    replaceText: (search: string, replace: string, replaceAll?: boolean) => ipcRenderer.invoke('editor-replace-text', search, replace, replaceAll)
  },

  // Collab
  collab: {
    start: (port: number) => ipcRenderer.invoke('collab-start', port),
    stop: () => ipcRenderer.invoke('collab-stop'),
    status: () => ipcRenderer.invoke('collab-status'),
    generateCode: () => ipcRenderer.invoke('collab-generate-code')
  },

  // Templates
  template: {
    list: () => ipcRenderer.invoke('template-list'),
    get: (name: string) => ipcRenderer.invoke('template-get', name),
    customSave: (name: string, content: string) => ipcRenderer.invoke('custom-template-save', name, content),
    customDelete: (name: string) => ipcRenderer.invoke('custom-template-delete', name)
  },

  // Recent files
  recent: {
    list: () => ipcRenderer.invoke('recent-files'),
    clear: () => ipcRenderer.invoke('recent-files-clear')
  },

  // Auto-update
  update: {
    check: () => ipcRenderer.invoke('check-for-updates'),
    download: () => ipcRenderer.invoke('download-update'),
    install: () => ipcRenderer.invoke('install-update'),
    cancel: () => ipcRenderer.invoke('cancel-update'),
    getProgress: () => ipcRenderer.invoke('get-update-progress')
  },

  // Markdown preview
  markdown: {
    toHtml: (md: string) => ipcRenderer.invoke('markdown-to-html', md)
  },

  // Spellcheck (Chromium dictionary lives in the main process)
  spellcheck: {
    addToDictionary: (word: string) => ipcRenderer.invoke('spellcheck-add-to-dictionary', word)
  },

  plugin: {
    list: () => ipcRenderer.invoke('plugin-list'),
    get: (name: string) => ipcRenderer.invoke('plugin-get', name),
    install: (manifest: PluginManifestInput, code: string) => ipcRenderer.invoke('plugin-install', manifest, code),
    uninstall: (name: string) => ipcRenderer.invoke('plugin-uninstall', name),
    enable: (name: string) => ipcRenderer.invoke('plugin-enable', name),
    disable: (name: string) => ipcRenderer.invoke('plugin-disable', name),
    marketplace: () => ipcRenderer.invoke('plugin-marketplace'),
    builtinCode: (name: string) => ipcRenderer.invoke('plugin-builtin-code', name)
  },

  // Cloud & Sync
  cloud: {
    authStart: (provider: string) => ipcRenderer.invoke('cloud:auth-start', provider),
    authStatus: (provider: string) => ipcRenderer.invoke('cloud:auth-status', provider),
    disconnect: (provider: string) => ipcRenderer.invoke('cloud:disconnect', provider),
    syncStart: (provider: string, interval: number) => ipcRenderer.invoke('cloud:sync-start', provider, interval),
    syncStop: (provider: string) => ipcRenderer.invoke('cloud:sync-stop', provider),
    syncStatus: () => ipcRenderer.invoke('cloud:sync-status'),
    syncNow: (provider: string) => ipcRenderer.invoke('cloud:sync-now', provider),
    checkConflicts: (provider: string) => ipcRenderer.invoke('cloud:check-conflicts', provider),
    resolveConflict: (conflictId: string, resolution: 'local' | 'remote' | 'merge') => ipcRenderer.invoke('cloud:resolve-conflict', conflictId, resolution),
    backupCreate: (title: string, content: string) => ipcRenderer.invoke('cloud:backup-create', title, content, localStorage.getItem('lexicon-active-document-id')),
    backupList: (documentTitle: string) => ipcRenderer.invoke('cloud:backup-list', localStorage.getItem('lexicon-active-document-id') || documentTitle),
    backupRestore: (documentTitle: string, backupId: string) => ipcRenderer.invoke('cloud:backup-restore', localStorage.getItem('lexicon-active-document-id') || documentTitle, backupId),
    backupDelete: (documentTitle: string, backupId: string) => ipcRenderer.invoke('cloud:backup-delete', localStorage.getItem('lexicon-active-document-id') || documentTitle, backupId),
    backupStats: () => ipcRenderer.invoke('cloud:backup-stats')
  },

  // Settings wiring
  settings: {
    setSpellCheckLang: (lang: string) => ipcRenderer.invoke('set-spellcheck-lang', lang),
    vcsAutoCommit: (message: string, content: string, documentId?: string) => ipcRenderer.invoke('vcs-auto-commit', message, content, { __documentScope: documentId || localStorage.getItem('lexicon-active-document-id') || 'default' }),
    vcsPruneCommits: (max: number) => invokeDocument('vcs-prune-commits', max)
  },

  // Doc stats
  docStats: {
    compute: (htmlContent: string) => ipcRenderer.invoke('doc-stats', htmlContent)
  },

  // v0.4.7: AI Writing Assistant
  ai: {
    generateOutline: (topic: string, depth?: number, context?: AgentDocumentContext) => ipcRenderer.invoke('ai-generate-outline', topic, depth, context),
    generateTitles: (topic: string, count?: number, context?: AgentDocumentContext) => ipcRenderer.invoke('ai-generate-titles', topic, count, context),
    generateIntroduction: (topic: string, style?: 'brief' | 'medium' | 'detailed', context?: AgentDocumentContext) => ipcRenderer.invoke('ai-generate-introduction', topic, style, context),
    generateConclusion: (docType: string, mainPoints: string[], style?: 'brief' | 'medium' | 'detailed', context?: AgentDocumentContext) => ipcRenderer.invoke('ai-generate-conclusion', docType, mainPoints, style, context),
    adjustTone: (text: string, targetTone: 'formal' | 'casual' | 'professional', context?: AgentDocumentContext) => ipcRenderer.invoke('ai-adjust-tone', text, targetTone, context),
    paraphrase: (text: string, count?: number, context?: AgentDocumentContext) => ipcRenderer.invoke('ai-paraphrase', text, count, context),
    adjustComplexity: (text: string, level: 'simple' | 'moderate' | 'advanced', context?: AgentDocumentContext) => ipcRenderer.invoke('ai-adjust-complexity', text, level, context),
    translate: (text: string, targetLanguage: string, context?: AgentDocumentContext) => ipcRenderer.invoke('ai-translate', text, targetLanguage, context)
  },

  // v0.5.3: Documentation
  docs: {
    list: () => ipcRenderer.invoke('docs-list'),
    read: (filename: string) => ipcRenderer.invoke('docs-read', filename)
  },

  // Access control & sharing
  accessControl: {
    getPermissions: (documentId: string) => ipcRenderer.invoke('access-control-get-permissions', documentId),
    grantPermission: (documentId: string, userId: string, email: string, permission: string, grantedBy: string) =>
      ipcRenderer.invoke('access-control-grant', documentId, userId, email, permission, grantedBy),
    revokePermission: (documentId: string, userId: string) => ipcRenderer.invoke('access-control-revoke', documentId, userId),
    getSharingLinks: (documentId: string) => ipcRenderer.invoke('access-control-links', documentId),
    createSharingLink: (documentId: string, permission: string, createdBy: string, options?: Record<string, unknown>) =>
      ipcRenderer.invoke('access-control-create-link', documentId, permission, createdBy, options),
    revokeSharingLink: (documentId: string, linkId: string) => ipcRenderer.invoke('access-control-revoke-link', documentId, linkId),
    exportAuditLog: (documentId: string) => ipcRenderer.invoke('access-control-export-audit', documentId)
  },

  // Document encryption
  encryption: {
    list: () => ipcRenderer.invoke('encryption-list'),
    validatePasswordStrength: (password: string) => ipcRenderer.invoke('encryption-validate-password', password),
    get: (id: string) => ipcRenderer.invoke('encryption-get', id),
    delete: (id: string) => ipcRenderer.invoke('encryption-delete', id)
  },

  // Window controls (for borderless title bar)
  window: {
    minimize: () => ipcRenderer.invoke('window-minimize'),
    maximize: () => ipcRenderer.invoke('window-maximize'),
    close: () => ipcRenderer.invoke('window-close'),
    getVersion: () => ipcRenderer.invoke('get-app-version'),
    zoomIn: () => ipcRenderer.invoke('window-zoom-in'),
    zoomOut: () => ipcRenderer.invoke('window-zoom-out'),
    resetZoom: () => ipcRenderer.invoke('window-reset-zoom'),
    toggleFullscreen: () => ipcRenderer.invoke('window-toggle-fullscreen'),
    setUnsaved: (unsaved: boolean) => ipcRenderer.send('app-set-unsaved', unsaved),
    reportSaveBeforeClose: (requestId: string, success: boolean) =>
      ipcRenderer.send('app-save-before-close-result', requestId, success)
  },

  // Developer tools toggle (View menu)
  dev: {
    toggleDevTools: () => ipcRenderer.invoke('app-toggle-devtools')
  },

  // Menu event listeners
  on: (channel: string, callback: (...args: unknown[]) => void) => {
    const validChannels = [
      'file-new', 'file-open', 'file-save', 'file-save-as', 'file-export-pdf',
      'app-save-before-close',
      'recovery-error',
      'file-opened', 'vcs-commit', 'vcs-log', 'vcs-branch',
      'vcs-switch', 'vcs-diff', 'vcs-revert',
      'find-open', 'find-replace-open',
      'agent-stream-token', 'agent-stream-done', 'agent-stream-error',
      'agent-tool-results', 'agent-chain-complete', 'agent-chain-turn',
      'agent:tool-approval-request', 'agent:tool-approval-closed', 'agent-task-graph-created', 'agent-task-updated',
      'storyboard-updated',
      'memory-updated',
      'file-new-template', 'export-markdown', 'command-palette',
      'tab-new', 'toggle-split-view', 'save-as-template', 'export-epub',
      'update-available', 'update-progress', 'update-downloaded', 'update-error',
      'agent-suggestion-update',
      'agent-tool-apply',
      'agent-edit-cancelled',
      'agent-edit-tiptap',
      'agent-doc-content-request',
      'live-editor-read',
      'live-mcp-enable-request',
      'live-mcp-disable-request',
      'canonical-edit-review',
      'agent-run-scope',
      'plugin:editor-insert', 'plugin:editor-replace-selection',
      'plugin:register-command', 'plugin:add-toolbar-button',
      'plugin:notification', 'plugin:clipboard-write', 'plugin:agent-chat',
      'cloud:status-changed',
      'editor-spell-context'
    ]
    if (validChannels.includes(channel)) {
      const handler = (_event: any, ...args: unknown[]) => callback(...args)
      ipcRenderer.on(channel, handler)
      // Return unsubscribe function
      return () => ipcRenderer.off(channel, handler)
    }
    // Return no-op unsubscribe if channel is invalid
    return () => {}
  }
}

contextBridge.exposeInMainWorld('wordapp', api)
