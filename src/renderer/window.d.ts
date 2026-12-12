/**
 * Global Window interface for Electron IPC APIs.
 * Provides access to window.wordapp and all exposed APIs from the main process.
 */

import type {
  VcsGraphLanesResult,
  VcsValidateCommitResult,
  VcsImportPatchResult,
  AgentMultiRunResult,
  PluginMarketplaceEntry,
  VcsMergeResult,
  VcsStashEntry,
  VcsBlameLine,
  VcsHooks,
  AgentSession,
  AgentProfile,
  AgentMemoryEntry,
  AgentMemoryApprovalState,
  MemoryStatus,
  DeletionJobStatus,
  ContextRunReport,
  PluginManifest,
  ChatMessage,
  CollabStartResult,
  CollabStatusResult,
  CollabGenerateCodeResult,
  FileExportResult,
  FileSaveAsEvent,
  FileOpenedEvent,
  ExportMarkdownEvent,
  ExportEpubEvent,
  UpdateAvailableEvent,
  PluginEditorInsertEvent,
  PluginEditorReplaceSelectionEvent,
  PluginRegisterCommandEvent,
  PluginAddToolbarButtonEvent,
  PluginNotificationEvent,
  AgentPermissions,
  AgentTask
} from './types'
import type { AgentDocumentContext } from '../shared/agent-document-context'
import type { RecoverySnapshot } from '../shared/document-recovery'

declare global {
  interface Window {
    wordapp: {
      backendTools: {
        edit: (request: unknown) => Promise<{ status: string; runId?: string; modelHash?: string; error?: string }>
        context: () => Promise<unknown>
        coverage: (runId: string) => Promise<unknown>
      }
      ooxmlMutation: {
        numberingLayout: (identity: string) => Promise<import('../shared/word-numbering-layout').WordNumberingLayoutProjection>
        storyPreview: (identity: string) => Promise<import('../shared/word-story-rich-preview').WordStoryPreviewResult>
        storyCatalogs: () => Promise<import('../shared/word-story-rich-request').WordRichStoryCatalogs>
        prepare: (request: import('../shared/ooxml-mutation').OoxmlMutationDomainRequest) =>
          Promise<import('../shared/ooxml-mutation').OoxmlMutationPrepareResult>
        apply: (targetPath: string) => Promise<import('../shared/ooxml-mutation').OoxmlMutationApplyResult>
        cancel: () => Promise<import('../shared/ooxml-mutation').OoxmlMutationCancelResult>
      }
      liveMcp: {
        startTransport: (authorize: boolean) => Promise<{ enabled: boolean; connectionFile?: string; documentId?: string }>
        stopTransport: () => Promise<{ enabled: boolean }>
        message: (message: string) => Promise<string | null>
        respondRead: (reply: { id: string; documentId: string; snapshot?: { content: string; model: Record<string, unknown> } }) => void
      }
      window: {
        minimize: () => Promise<{ success: boolean }>
        maximize: () => Promise<{ maximized: boolean }>
        close: () => Promise<{ success: boolean }>
        getVersion: () => Promise<{ version: string }>
        zoomIn: () => Promise<{ success: boolean }>
        zoomOut: () => Promise<{ success: boolean }>
        resetZoom: () => Promise<{ success: boolean }>
        toggleFullscreen: () => Promise<{ fullscreen: boolean }>
        setUnsaved: (unsaved: boolean) => void
        reportSaveBeforeClose: (requestId: string, success: boolean) => void
      }
      dev: {
        toggleDevTools: () => Promise<{ success: boolean }>
      }
      docs: {
        list: () => Promise<{ success: boolean; docs: Array<{ id: string; title: string; filename: string }>; error?: string }>
        read: (filename: string) => Promise<{ success: boolean; content?: string; error?: string }>
      }
      accessControl: {
        getPermissions: (documentId: string) => Promise<Array<{ userId: string; email: string; permission: 'view' | 'edit' | 'admin'; grantedAt: number }>>
        grantPermission: (documentId: string, userId: string, email: string, permission: string, grantedBy: string) => Promise<{ userId: string; email: string; permission: 'view' | 'edit' | 'admin'; grantedAt: number }>
        revokePermission: (documentId: string, userId: string) => Promise<{ success: boolean }>
        getSharingLinks: (documentId: string) => Promise<Array<{ id: string; token: string; permission: 'view' | 'edit'; expiresAt?: number; accessCount?: number }>>
        createSharingLink: (documentId: string, permission: string, createdBy: string, options?: Record<string, unknown>) => Promise<{ id: string; token: string; permission: 'view' | 'edit'; expiresAt?: number; accessCount?: number }>
        revokeSharingLink: (documentId: string, linkId: string) => Promise<{ success: boolean }>
        exportAuditLog: (documentId: string) => Promise<string>
      }
      encryption: {
        list: () => Promise<Array<{ id: string; title?: string; encryptedAt?: number }>>
        validatePasswordStrength: (password: string) => Promise<{ isStrong: boolean; score: number; feedback: string[] }>
        get: (id: string) => Promise<{ id: string; [key: string]: unknown } | null>
        delete: (id: string) => Promise<{ success: boolean }>
      }
      plugin: {
        list: () => Promise<PluginManifest[]>
        get: (name: string) => Promise<PluginManifest | null>
        install: (manifest: PluginManifest, code: string) => Promise<PluginManifest | null>
        uninstall: (name: string) => Promise<boolean>
        enable: (name: string) => Promise<boolean>
        disable: (name: string) => Promise<boolean>
        marketplace: () => Promise<PluginMarketplaceEntry[]>
        builtinCode: (name: string) => Promise<string | null>
      }
      ai: {
        generateOutline: (topic: string, depth?: number, context?: AgentDocumentContext) => Promise<unknown>
        generateTitles: (topic: string, count?: number, context?: AgentDocumentContext) => Promise<unknown>
        generateIntroduction: (topic: string, style?: 'brief' | 'medium' | 'detailed', context?: AgentDocumentContext) => Promise<string>
        generateConclusion: (docType: string, mainPoints: string[], style?: 'brief' | 'medium' | 'detailed', context?: AgentDocumentContext) => Promise<string>
        adjustTone: (text: string, targetTone: 'formal' | 'casual' | 'professional', context?: AgentDocumentContext) => Promise<string>
        paraphrase: (text: string, count?: number, context?: AgentDocumentContext) => Promise<string[]>
        adjustComplexity: (text: string, level: 'simple' | 'moderate' | 'advanced', context?: AgentDocumentContext) => Promise<string>
        translate: (text: string, targetLanguage: string, context?: AgentDocumentContext) => Promise<string>
      }
      recovery: {
        diagnose: () => Promise<import('../shared/document-recovery').RecoveryDiagnosis>
        repair: (action: import('../shared/document-recovery').RecoveryRepairAction) => Promise<import('../shared/document-recovery').RecoveryRepairResult>
        load: () => Promise<RecoverySnapshot>
        acknowledge: (sequence: number) => Promise<{ success: boolean }>
        recordEdit: (edit: import('../shared/document-recovery').RecoveryEdit) => Promise<{ success: boolean; sequence?: number; id?: string; error?: string }>
      }
      backupSnapshots: (documents: Array<{ documentId: string; title: string; content: string; isDirty?: boolean }>) => void
      vcs: {
        prepareApplication: (input: Omit<import('../shared/vcs-application').VcsApplicationPrepare, 'documentId'>) => Promise<import('../shared/vcs-application').VcsApplicationRecord>
        acknowledgeApplication: (id: string, afterHash: string) => Promise<import('../shared/vcs-application').VcsApplicationRecord>
        abortApplication: (id: string, reason?: string) => Promise<import('../shared/vcs-application').VcsApplicationRecord>
        applicationSnapshot: () => Promise<import('../shared/vcs-application').VcsApplicationSnapshot>
        reloadApplications: () => Promise<import('../shared/vcs-application').VcsApplicationSnapshot>
        historySnapshot: (view?: import('../shared/vcs-snapshot').VcsSnapshotView, content?: string) => Promise<import('../shared/vcs-snapshot').VcsHistorySnapshot>
        quarantineOrphanedBlobs: () => Promise<{ quarantined: string[]; skipped: number }>
        commit: (message: string, content: string, model?: Record<string, unknown>) => Promise<{ id: string; message: string; timestamp: number }>
        commitSnapshot: (commitId: string) => Promise<import('../shared/types').VcsCommit | null>
        log: () => Promise<Array<{ id: string; message: string; timestamp: number; parents: string[]; branch: string; tags: string[]; author?: string }>>
        diff: (fromId?: string, toId?: string) => Promise<{ from: string; to: string; fromContent: string; toContent: string; changes: Array<{ type: string; line: number; content: string }> }>
        createBranch: (name: string) => Promise<{ name: string; head: string }>
        switchBranch: (name: string, expectedHead?: string) => Promise<boolean>
        listBranches: () => Promise<Array<{ name: string; head: string; current: boolean }>>
        deleteBranch: (name: string) => Promise<boolean>
        revert: (commitId: string) => Promise<string | null>
        currentBranch: () => Promise<string>
        merge: (sourceBranch: string, content: string, message?: string) => Promise<VcsMergeResult>
        cherryPick: (commitId: string, workingContent?: string) => Promise<VcsMergeResult>
        createTag: (name: string, commitId?: string) => Promise<{ name: string; commitId: string }>
        deleteTag: (name: string) => Promise<boolean>
        listTags: () => Promise<Array<{ name: string; commitId: string; timestamp: number }>>
        graphLanes: () => Promise<VcsGraphLanesResult>
        stashPush: (message?: string, content?: string, model?: Record<string, unknown>) => Promise<VcsStashEntry>
        stashPop: () => Promise<VcsStashEntry | null>
        stashApply: (id: string) => Promise<VcsStashEntry | null>
        stashDrop: (id: string) => Promise<boolean>
        stashList: () => Promise<VcsStashEntry[]>
        rebaseSquash: (commitIds: string[], message?: string) => Promise<{ success: boolean }>
        rebaseReorder: (commitIds: string[]) => Promise<boolean>
        rebaseEdit: (commitId: string, newMessage: string) => Promise<boolean>
        blame: (content: string) => Promise<VcsBlameLine[]>
        exportPatch: (fromId?: string, toId?: string) => Promise<string>
        exportPatchFile: (filePath: string, fromId?: string, toId?: string) => Promise<{ success: boolean }>
        importPatch: (patchContent: string, baseContent?: string) => Promise<VcsImportPatchResult>
        getHooks: () => Promise<VcsHooks>
        setHooks: (hooks: VcsHooks) => Promise<VcsHooks>
        validateCommit: (message: string) => Promise<VcsValidateCommitResult>
        // v0.4.8: Advanced VCS features
        setBranchProtection: (branchName: string, protection: Record<string, unknown>) => Promise<any>
        getBranchProtection: (branchName: string) => Promise<any>
        listBranchProtections: () => Promise<any[]>
        removeBranchProtection: (branchName: string) => Promise<boolean>
        createMergeRequest: (sourceBranch: string, targetBranch: string, title: string, description: string, creator: string) => Promise<any>
        getMergeRequest: (id: string) => Promise<any>
        listMergeRequests: (status?: string) => Promise<any[]>
        approveMergeRequest: (mrId: string, reviewer: string) => Promise<any>
        rejectMergeRequest: (mrId: string, reviewer: string, comment?: string) => Promise<any>
        closeMergeRequest: (mrId: string) => Promise<any>
        mergeWithStrategy: (sourceBranch: string, content: string, options?: Record<string, unknown>) => Promise<any>
        getThreeWayMergeDiff: (sourceBranch: string) => Promise<any>
        mergeMergeRequest: (mrId: string, content: string) => Promise<VcsMergeResult>
        completeMergeRequest: (mrId: string, mergeCommitId?: string) => Promise<import('../shared/types').VcsMergeRequest>
      }
      agent: {
        executeTool: (name: string, args: Record<string, unknown>, context?: AgentDocumentContext) => Promise<unknown>
        listTools: () => Promise<Array<{ name: string; description: string }>>
        configure: (config: { providerId?: string; endpoint?: string; apiKey?: string; model?: string; fastModel?: string; smartModel?: string; modelContextWindow?: number; modelOutputReserve?: number; modelTokenizer?: string }) => Promise<{ providerId?: string; endpoint: string; apiKey: string; model: string; fastModel?: string; smartModel?: string; modelContextWindow?: number; modelOutputReserve?: number; modelTokenizer?: string }>
        getConfig: () => Promise<{ providerId?: string; endpoint: string; apiKey: string; model: string; fastModel?: string; smartModel?: string; modelContextWindow?: number; modelOutputReserve?: number; modelTokenizer?: string }>
        getProviderApiKey: (providerId: string) => Promise<string>
        configureAdvanced: (opts: { maxToolTurns?: number; temperature?: number; ollamaFormat?: boolean }) => Promise<{ success: boolean }>
        getAdvanced: () => Promise<{ maxToolTurns: number; temperature: number }>
        cancelCompletion: (requestId: string) => Promise<boolean>
        suggest: (docContent: string, context?: AgentDocumentContext) => Promise<Array<{ type: string; message: string; context: string }>>
        chatStream: (messages: Array<{ role: string; content: string }>, context: Record<string, unknown>) => Promise<void>
        abort: () => Promise<{ aborted: boolean; count: number }>
        getPresets: () => Promise<Array<{ id: string; name: string; endpoint: string; apiKey: string; model: string }>>
        addPreset: (preset: { name: string; endpoint: string; apiKey: string; model: string }) => Promise<{ id: string; name: string; endpoint: string; apiKey: string; model: string }>
        applyPreset: (id: string) => Promise<{ endpoint: string; apiKey: string; model: string } | null>
        deletePreset: (id: string) => Promise<boolean>
        getScratchpad: () => Promise<string>
        setScratchpad: (content: string) => Promise<{ success: boolean }>
        sessionGetOrCreate: (documentId: string, agentName: string, systemPrompt?: string) => Promise<AgentSession>
        sessionAddMessage: (sessionId: string, role: string, content: string) => Promise<{ success: boolean }>
        sessionMessages: (sessionId: string) => Promise<Array<{ role: string; content: string }>>
        sessionClear: (sessionId: string) => Promise<{ success: boolean }>
        sessionDelete: (sessionId: string) => Promise<{ success: boolean }>
        sessionList: (documentId?: string) => Promise<AgentSession[]>
        profiles: () => Promise<AgentProfile[]>
        profileAdd: (profile: { name: string; role: string; systemPrompt: string; color: string }) => Promise<AgentProfile>
        profileDelete: (id: string) => Promise<boolean>
        multiRun: (documentId: string, userMessage: string, agentNames: string[], context?: Omit<AgentDocumentContext, 'documentId'>) => Promise<AgentMultiRunResult[]>
        orchestrate: (documentId: string, userMessage: string, context?: { documentContent?: string; currentBranch?: string; selection?: string; currentFilePath?: string; protectedDocument?: boolean; sessionId?: string }) => Promise<AgentTask[]>
        cancelTaskGraph: (graphId: string) => Promise<void>
        inlineSuggest: (documentContent: string, cursorPosition: number, contextBefore: string, context?: AgentDocumentContext) => Promise<string | null>
        rewriteSelection: (instruction: string, selection: string, context?: AgentDocumentContext) => Promise<string>
        summarize: (documentContent: string, style: string, maxLength: number, context?: AgentDocumentContext) => Promise<string>
        streamInsertStart: (position: 'end' | 'start' | 'cursor') => Promise<{ success: boolean; sessionId: string; message: string }>
        streamInsertChunk: (sessionId: string, chunk: string) => Promise<{ success: boolean; received: number; message: string }>
        streamInsertEnd: (sessionId: string) => Promise<{ success: boolean; message: string }>
        streamInsertCancel: (sessionId: string) => Promise<{ success: boolean; message: string }>
        streamInsertWithFormat: (sessionId: string, chunk: string, format?: { bold?: boolean; italic?: boolean; heading?: 1 | 2 | 3 }) => Promise<{ success: boolean; received: number; format?: unknown; message: string }>
        insertAfterElement: (searchText: string, content: string, elementType?: string) => Promise<{ success: boolean; operation: string; message: string }>
        streamInsertStatus: (sessionId: string) => Promise<{ success: boolean; sessionStatus: { bufferedBytes: number; chunksReceived: number; wordCount: number; elapsedMs: number; position: string } }>
        streamReplace: (search: string) => Promise<{ success: boolean; sessionId: string; search: string; message: string }>
        streamInsertPreview: (sessionId: string) => Promise<{ success: boolean; preview: string; byteCount: number; wordCount: number; message: string }>
        undoLastStream: () => Promise<{ success: boolean; message: string }>
        insertMultipleLocations: (insertions: Array<{ position?: string; content: string; afterElement?: string }>) => Promise<{ success: boolean; inserted: number; message: string }>
        validateStream: (sessionId: string, checks?: string[]) => Promise<{ success: boolean; valid: boolean; warnings: Array<{ type: string; message: string }>; stats: { wordCount: number; characterCount: number; readingLevel: string } }>
        docContentResponse: (id: string, content: string, stale?: boolean) => void
        proactiveSuggest: (text: string, context?: AgentDocumentContext) => Promise<{ suggestion: string; action?: string }>
        editReceipt: (id: string, receipt: { status: 'applied' | 'rejected' | 'stale' | 'failed'; error?: string; affected?: number; snapshotHash?: string }) => void
        confirmToolApproval: (approved: boolean, identity: { runId: string; approvalId: string; documentId: string }) => Promise<boolean>
        setAgentPermissions: (permissions: Partial<AgentPermissions>) => Promise<boolean>
        getAgentPermissions: () => Promise<AgentPermissions>
        memoryGet: (documentId: string) => Promise<AgentMemoryEntry[]>
        memoryDelete: (id: string) => Promise<void>
        memoryForget: (id: string) => Promise<{
          removedIds: string[]
          suppressedCount: number
          projectionDisposed: boolean
          projectionRebuilt: boolean
          state: 'complete' | 'pending' | 'failed'
          operationId: string
        }>
        memoryRevokeAccess: (documentId: string) => Promise<{
          removedIds: string[]
          suppressedCount: number
          projectionDisposed: boolean
          state: 'complete' | 'pending' | 'failed'
          operationId: string
        }>
        memoryDeletionStatus: (operationId: string) => Promise<DeletionJobStatus | null>
        memoryPendingDeletions: () => Promise<DeletionJobStatus[]>
        memorySuppressionsClear: (documentId?: string) => Promise<{ cleared: number }>
        consentGet: () => Promise<Record<string, boolean>>
        consentSet: (partial: Record<string, boolean>) => Promise<Record<string, boolean>>
        memoryMigrateSessions: () => Promise<{ sessionsConsidered: number; eventsAdded: number }>
        memoryRebuildProjections: () => Promise<{
          documents: number
          turnsReplayed: number
          skipped: { orphan: number; projected: number; suppressed: number; unexpectedRole: number }
          sidecarUnavailable: boolean
        }>
        memoryBackups: () => Promise<Array<{ name: string; createdAt: number }>>
        memoryBackupRemove: (name: string) => Promise<{ removed: boolean }>
        memoryClear: (documentId: string) => Promise<void>
        memorySave: (documentId: string, type: string, content: string, scope?: string) => Promise<AgentMemoryEntry>
        memoryUpdate: (id: string, content: string) => Promise<{ success: boolean; error?: string }>
        memoryCreate: (documentId: string, type: AgentMemoryEntry['type'], content: string) => Promise<AgentMemoryEntry | { success: false; error: string }>
        memoryConsolidate: (documentId: string) => Promise<{ consolidated: number; summary: string }>
        memoryTemplate: (documentId: string, templateType: string) => Promise<{ success: boolean; count: number }>
        memorySetApproval: (id: string, state: AgentMemoryApprovalState) => Promise<{ success: boolean }>
        memoryCandidates: (documentId: string) => Promise<AgentMemoryEntry[]>
        memoryRekey: (oldKey: string, newKey: string) => Promise<{ success: boolean; moved: number }>
        /** Quarantined legacy records awaiting review (memory.md §12 step 5) */
        memoryQuarantine: () => Promise<Array<{ key: string; reason: string; originKey: string | null; record: Record<string, unknown> }>>
        memoryPolicyGet: () => Promise<{ rejectedDays: number | null; candidateDays: number | null }>
        memoryPolicySet: (policy: { rejectedDays: number | null; candidateDays: number | null }) => Promise<{ removedRejected: number; removedCandidates: number }>
        memoryQuarantineResolve: (key: string, action: 'keep' | 'discard', documentId?: string) => Promise<{ success: boolean }>
        mnesisStatus: () => Promise<{ enabled: boolean; running: boolean; error: string | null; compaction?: 'available' | 'unavailable'; legacyStorePresent?: boolean }>
        retireLegacyMnesisStore: (confirm: boolean) => Promise<{ removed: string[] }>
        legacyMnesisPlan: () => Promise<{ available: boolean; present: boolean; attributable: Array<{ sessionId: string; agent: string | null }>; anonymous: Array<{ sessionId: string; agent: string | null }> }>
        migrateLegacyMnesisStore: (confirm: boolean) => Promise<{ available: boolean; migratedSessions: number; importedEvents: number }>
        purgeLegacyAnonymousSessions: (confirm: boolean) => Promise<{ available: boolean; purgedSessions: number; purgedMessages: number }>
        memoryStatus: () => Promise<MemoryStatus>
        contextReports: () => Promise<ContextRunReport[]>
        mnesisSetEnabled: (enabled: boolean) => Promise<{ enabled: boolean; running: boolean; error: string | null }>
        bundleExport: (options: { filePath: string; documentContent: string; documentTitle: string; storyboardContent: string; documentPath: string | null; memoryEntries: Array<Record<string, unknown>>; sessions?: Array<Record<string, unknown>> }) => Promise<{ success: boolean; files?: string[]; error?: string }>
        bundleImport: (zipFilePath: string) => Promise<{ success: boolean; documentContent?: string; documentTitle?: string; storyboardContent?: string; memoryEntries?: Array<Record<string, unknown>>; sessions?: Array<Record<string, unknown>>; manifest?: Record<string, unknown>; error?: string }>
        bundleSaveDialog: () => Promise<string | null>
        bundleOpenDialog: () => Promise<string | null>
        fetchModels: (providerId: string, baseUrl: string, apiKey: string) => Promise<{ models: Array<{ id: string; name: string }>; error?: string }>
        testConnection: (providerId: string, baseUrl: string, apiKey: string) => Promise<{ success: boolean; message?: string; error?: string }>
        validateModel: (providerId: string, baseUrl: string, apiKey: string, model: string) => Promise<{ valid: boolean; message?: string; error?: string }>
        getModelMetadata: (providerId: string, baseUrl: string, apiKey: string, model: string) => Promise<{ model: string; contextWindow?: number; outputReserve?: number; tokenizer?: string; source: 'provider' | 'live' | 'known' | 'unknown'; error?: string }>
        plugin: {
          list: () => Promise<PluginManifest[]>
          get: (name: string) => Promise<PluginManifest | null>
          install: (manifest: PluginManifest, code: string) => Promise<PluginManifest | null>
          uninstall: (name: string) => Promise<boolean>
          enable: (name: string) => Promise<boolean>
          disable: (name: string) => Promise<boolean>
          marketplace: () => Promise<PluginMarketplaceEntry[]>
          builtinCode: (name: string) => Promise<string | null>
        }
      }
      editor: {
        insertContent: (content: string, position: 'end' | 'start' | 'cursor') => Promise<{ success: boolean }>
        replaceText: (search: string, replace: string, replaceAll?: boolean) => Promise<{ success: boolean }>
      }
      file: {
        openDialog: () => Promise<string | null>
        saveDialog: () => Promise<string | null>
        saveAsDialog: (formats?: Array<{ name: string; extensions: string[] }>) => Promise<string | null>
        importDocx: (filePath: string) => Promise<import('../shared/document-sidecar').OpenedDocument | null>
        saveFile: (filePath: string, content: string, snapshot?: import('../shared/document-sidecar').DocumentSnapshot) => Promise<{ success: boolean; error?: string }>
        exportPdf: (filePath: string, measuredPrintHtml?: string) => Promise<FileExportResult>
        exportMarkdown: (filePath: string, content: string) => Promise<FileExportResult>
        exportEpub: (filePath: string, content: string) => Promise<FileExportResult>
        openImageDialog: () => Promise<string | null>
        /** Optional — not available on every platform/preload build */
        revealInExplorer?: (filePath: string) => Promise<{ success: boolean }>
      }
      // v0.7.0: Rust compute bridge
      compute: {
        analyzeDocument: (pmJson: string) => Promise<any>
        searchDocuments: (query: string, limit?: number) => Promise<Array<{ documentId: string; title: string; snippet: string; score: number }>>
        isRustAvailable: () => Promise<boolean>
        // Language operations
        checkLanguage: (pmJson: string) => Promise<{
          spell_issues: Array<{ word: string; position: number; suggestions: string[] }>
          grammar_issues: Array<{ id: string; position: number; original: string; suggestion: string; explanation: string; confidence: number }>
        } | null>
        formatDocument: (pmJson: string) => Promise<string | null>
        getStats: (htmlContent: string) => Promise<{
          fleschKincaid: number; avgSentenceLen: number; paragraphCount: number;
          readingTimeMin: number; sentenceCount: number; syllableCount: number
        }>
        // Parallel document processing
        processParallel: (pmJson: string, operation: string, search?: string, replace?: string) => Promise<{
          operation: string; chunks_processed: number; spell_issues?: Array<{ word: string; position: number; suggestions: string[] }>;
          grammar_issues?: Array<{ id: string; position: number; original: string; suggestion: string; explanation: string; confidence: number }>;
          find_results?: Array<{ chunk_index: number; node_type: string; positions: number[]; context: string }>;
          replaced_document?: string; stats?: { word_count: number; char_count: number; sentence_count: number; paragraph_count: number }
        } | null>
      }
      template: {
        list: () => Promise<Array<{ id?: string; name: string; description?: string }>>
        get: (name: string) => Promise<{ content: string; success?: boolean }>
        customSave: (name: string, content: string) => Promise<{ success: boolean }>
        customDelete: (name: string) => Promise<{ success: boolean }>
      }
      recent: {
        list: () => Promise<string[]>
        clear: () => Promise<void>
      }
      update: {
        check: () => Promise<{
          available: boolean
          outcome: 'update-available' | 'up-to-date' | 'failed'
          currentVersion: string
          latestVersion: string
          releaseNotes: string
          downloadUrl?: string
          canInstall?: boolean
          error?: string
        }>
        download: () => Promise<{ success: boolean; error?: string }>
        install: () => Promise<{ success: boolean; error?: string }>
        cancel: () => Promise<{ cancelled: boolean }>
        getProgress: () => Promise<{ phase: string; percent: number; bytesPerSecond: number; transferred: number; total: number; message: string; error?: string }>
      }
      markdown: {
        toHtml: (md: string) => Promise<string>
      }
      spellcheck: {
        addToDictionary: (word: string) => Promise<{ success: boolean }>
      }
      settings: {
        setSpellCheckLang: (lang: string) => Promise<{ success: boolean }>
        vcsAutoCommit: (message: string, content: string, documentId?: string) => Promise<{ id: string; message: string; timestamp: number }>
        vcsPruneCommits: (max: number) => Promise<{ pruned: number }>
      }
      docStats: {
        compute: (htmlContent: string) => Promise<{
          fleschKincaid: number
          avgSentenceLen: number
          paragraphCount: number
          readingTimeMin: number
          sentenceCount: number
          syllableCount: number
        }>
      }
      collab: {
        start: (port: number) => Promise<CollabStartResult>
        stop: () => Promise<{ status: string }>
        status: () => Promise<CollabStatusResult>
        generateCode: () => Promise<CollabGenerateCodeResult>
      }
      cloud: {
        authStart: (provider: string) => Promise<{ success: boolean; error?: string }>
        authStatus: (provider: string) => Promise<{ isAuthenticated: boolean; displayName?: string }>
        disconnect: (provider: string) => Promise<{ success: boolean; error?: string }>
        syncStart: (provider: string, interval: number) => Promise<{ success: boolean }>
        syncStop: (provider: string) => Promise<{ success: boolean }>
        syncStatus: () => Promise<Array<{ provider: string; isAuthenticated: boolean; displayName: string; syncStatus?: string; lastSyncTime?: number }>>
        syncNow: (provider: string) => Promise<{ success: boolean; error?: string }>
        checkConflicts: (provider: string) => Promise<{ conflicts: unknown[] }>
        resolveConflict: (conflictId: string, resolution: 'local' | 'remote' | 'merge') => Promise<{ success: boolean }>
        backupCreate: (title: string, content: string) => Promise<{ success: boolean; backup?: import('../shared/schemas').BackupVersion; error?: string }>
        backupList: (documentId: string) => Promise<{ success: boolean; backups: import('../shared/schemas').BackupVersion[]; error?: string }>
        backupRestore: (documentId: string, backupId: string) => Promise<{ success: boolean; backup?: import('../shared/schemas').BackupVersion; error?: string }>
        backupDelete: (documentId: string, backupId: string) => Promise<{ success: boolean; error?: string }>
        backupStats: () => Promise<{ success: boolean; stats?: { totalBackups: number; totalSize: number }; error?: string }>
      }
      storyboard: {
        /** Resolves to { success: boolean; content: string } — empty content if no storyboard exists. */
        read: (documentPath: string) => Promise<{ success: boolean; content: string }>
        write: (documentPath: string, content: string) => Promise<void>
        apply: (documentPath: string) => Promise<{ success: boolean }>
      }
      on: <T = unknown>(channel: string, callback: (payload: T, ...rest: unknown[]) => void) => () => void
    }
  }
}
