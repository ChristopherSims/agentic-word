import React, { useEffect, lazy, useState, Suspense } from 'react'
import { Box, Drawer, useMediaQuery } from '@mui/material'
import { Group, Panel, Separator } from 'react-resizable-panels'
import { EnhancedEditorPanel } from './components/EnhancedEditorPanel'
import { StoryboardEditor } from './components/StoryboardEditor'
import { MemoryEditor } from './components/MemoryEditor'
import { AgentCommandBar } from './components/AgentCommandBar'
import { MenuBar } from './components/MenuBar'
import { ToastContainer } from './components/ToastContainer'
import { MdPreview } from './components/MdPreview'
import { InlineEditModal } from './components/InlineEditModal'
import { TableOfContentsPanel } from './components/TableOfContentsPanel'
import { CommentPanel } from './components/CommentPanel'
import { PrintPreview } from './components/PrintPreview'
import { FloatingToolbar } from './components/FloatingToolbar'
import { AccessibilityPanel } from './components/AccessibilityPanel'
import { ThemeCustomizer } from './components/ThemeCustomizer'
import { GlobalSearchPanel } from './components/GlobalSearchPanel'
import { GoToLineDialog } from './components/GoToLineDialog'
import { SpellCheckPanel } from './components/SpellCheckPanel'
import { WritingSuggestionsPanel } from './components/WritingSuggestionsPanel'
import { KeyboardShortcutsPanel } from './components/KeyboardShortcutsPanel'
import { ShortcutCheatSheet } from './components/ShortcutCheatSheet'
import { CollaborationTimelinePanel } from './components/CollaborationTimelinePanel'
import { ConflictResolutionPanel } from './components/ConflictResolutionPanel'
import { EditHistoryPanel } from './components/EditHistoryPanel'
import { HelpPanel } from './components/HelpPanel'
import { AIAssistantPanel } from './components/AIAssistantPanel'
import { HelpMenu } from './components/HelpMenu'
import { TutorialMode } from './components/TutorialMode'
import { FeatureHighlights } from './components/FeatureHighlights'
import TemplateGalleryDialog from './components/TemplateGalleryDialog'
import { ThemeProvider } from './ThemeProvider'

// P1-P1: Lazy-loaded panels (conditionally rendered or rarely used) for code-splitting
const TaskListPopup = lazy(() => import('./components/TaskListPopup').then(m => ({ default: m.TaskListPopup })))
const Inspector = lazy(() => import('./components/Inspector').then(m => ({ default: m.Inspector })))
const VcsPanel = lazy(() => import('./components/VcsPanel').then(m => ({ default: m.VcsPanel })))
const OutlinePanel = lazy(() => import('./components/OutlinePanel').then(m => ({ default: m.OutlinePanel })))
const DocStatsPanel = lazy(() => import('./components/DocStatsPanel').then(m => ({ default: m.DocStatsPanel })))
const SettingsPanel = lazy(() => import('./components/SettingsPanel').then(m => ({ default: m.SettingsPanel })))
const CommandPalette = lazy(() => import('./components/CommandPalette').then(m => ({ default: m.CommandPalette })))
const CollabPanel = lazy(() => import('./components/CollabPanel').then(m => ({ default: m.CollabPanel })))
const EnhancedFindReplaceBar = lazy(() => import('./components/EnhancedFindReplaceBar').then(m => ({ default: m.EnhancedFindReplaceBar })))
const ExportDialog = lazy(() => import('./components/ExportDialog').then(m => ({ default: m.ExportDialog })))
const ImportDialog = lazy(() => import('./components/ImportDialog').then(m => ({ default: m.ImportDialog })))
const FontManager = lazy(() => import('./components/FontManager').then(m => ({ default: m.FontManager })))
const GrammarPanel = lazy(() => import('./components/GrammarPanel').then(m => ({ default: m.GrammarPanel })))
const PerformanceOptimization = lazy(() => import('./components/PerformanceOptimization').then(m => ({ default: m.PerformanceOptimization })))
const CloudSettingsPanel = lazy(() => import('./components/CloudSettingsPanel').then(m => ({ default: m.CloudSettingsPanel })))
const BackupManagementPanel = lazy(() => import('./components/BackupManagementPanel').then(m => ({ default: m.BackupManagementPanel })))
const DocumentEncryptionPanel = lazy(() => import('./components/DocumentEncryptionPanel').then(m => ({ default: m.DocumentEncryptionPanel })))
const AccessControlPanel = lazy(() => import('./components/AccessControlPanel').then(m => ({ default: m.AccessControlPanel })))
const AuditLogViewer = lazy(() => import('./components/AuditLogViewer').then(m => ({ default: m.AuditLogViewer })))
import { useAppStore, publishBackupSnapshots } from './store/app-store'
import { restoreRecoverySnapshot } from './utils/document-recovery'
import { subscribeDerivedTextStats } from './utils/derived-text-stats'
import { throwIfIpcError } from './utils'
import { captureVcsDocument, assertVcsDocument } from './utils/vcs-document-scope'
import { saveDocumentFile } from './utils/document-persistence'
import { applySmartFormatting } from './utils/smart-formatter'
import { convertToEpub, convertToLatex, convertToRtf, convertToCSV } from './utils/multi-format-export'

import type { ExportFormat } from './components/ExportDialog'
import type {
  VcsGraphLanesResult, VcsStashEntry, VcsBlameLine, VcsHooks,
  VcsMergeResult, VcsValidateCommitResult, VcsImportPatchResult,
  AgentSession, AgentProfile, AgentMultiRunResult,
  PluginManifest, PluginMarketplaceEntry,
  CollabStartResult, CollabStatusResult, CollabGenerateCodeResult,
  FileExportResult,
  FileSaveAsEvent,
  FileOpenedEvent,
  ExportMarkdownEvent,
  ExportEpubEvent,
  UpdateAvailableEvent,
  UpdateProgressEvent,
  UpdateDownloadedEvent,
  UpdateErrorEvent,
  PluginEditorInsertEvent,
  PluginEditorReplaceSelectionEvent,
  PluginRegisterCommandEvent,
  PluginAddToolbarButtonEvent,
  PluginNotificationEvent
} from './types'
import { useProactiveAgent } from './hooks/useProactiveAgent'

export const App: React.FC = () => {
  useProactiveAgent()
  const {
    settingsPanelOpen,
    commandPaletteOpen,
    updateAvailable,
    updateVersion,
    updateUrl,
    keyboardNavigationEnabled,
    collabPanelOpen,
    collabMcpPort,
    setCollabMcpPort,
    docTabs,
    activeTabId
  } = useAppStore()
  const focusMode = useAppStore((s) => s.focusMode)
  const setFocusMode = useAppStore((s) => s.setFocusMode)
  const inspectorOpen = useAppStore((s) => s.inspectorOpen)
  const setInspectorOpen = useAppStore((s) => s.setInspectorOpen)
  const vcsPanelOpen = useAppStore((s) => s.vcsPanelOpen)
  const outlineOpen = useAppStore((s) => s.outlineOpen)
  const docStatsPanelOpen = useAppStore((s) => s.docStatsPanelOpen)
  const isNarrow = useMediaQuery('(max-width: 1099px)')
  // Workspace width persists in PIXELS: resizing the window keeps the
  // workspace's absolute width and the editor pane picks up the difference.
  // The initial value is frozen (react-resizable-panels re-applies a changed
  // defaultSize during drag, which fights the user's resize); remount picks
  // up the persisted px value.
  const [inspectorWidthPx] = useState(useAppStore.getState().inspectorSizePx)
  const setInspectorSizePx = useAppStore((s) => s.setInspectorSizePx)
  // Cap the workspace expansion at "document sheet (816px) + a 24px desk gap
  // on each side", so expanding it removes the gray desk around the document
  // but stops before clipping or crowding the sheet.
  const [windowWidth, setWindowWidth] = useState(window.innerWidth)
  // Whether the workspace was sized flush against that cap: if so, window
  // resizes keep it flush (the document stays gap-tight) instead of leaving
  // a growing desk gap.
  const [inspectorPinnedToCap, setInspectorPinned] = useState(false)
  useEffect(() => {
    const onResize = () => setWindowWidth(window.innerWidth)
    window.addEventListener('resize', onResize)
    return () => window.removeEventListener('resize', onResize)
  }, [])
  const inspectorMaxPx = Math.max(300, windowWidth - (816 + 48))

  // Publish unsaved state to the main process so closing the app can warn
  // (and offer to save) only when an open document has unsaved changes.
  useEffect(() => {
    const anyDirty = (tabs: Array<{ isDirty: boolean }>): boolean => tabs.some((t) => t.isDirty)
    window.wordapp?.window?.setUnsaved?.(anyDirty(useAppStore.getState().docTabs))
    return useAppStore.subscribe(
      (s) => anyDirty(s.docTabs),
      (dirty) => window.wordapp?.window?.setUnsaved?.(dirty)
    )
  }, [])
  // P1-P2: Reactive selectors for panel-open flags (replaces useAppStore.getState().xxxOpen in render body)
  const findReplaceOpen = useAppStore(s => s.findReplaceOpen)
  const exportDialogOpen = useAppStore(s => s.exportDialogOpen)
  const exportContentLength = useAppStore(s => exportDialogOpen ? s.documentContent.length : 0)
  const importDialogOpen = useAppStore(s => s.importDialogOpen)
  const accessibilityPanelOpen = useAppStore(s => s.accessibilityPanelOpen)
  const setAccessibilityPanelOpen = useAppStore(s => s.setAccessibilityPanelOpen)
  const themeCustomizerOpen = useAppStore(s => s.themeCustomizerOpen)
  const setThemeCustomizerOpen = useAppStore(s => s.setThemeCustomizerOpen)
  const fontManagerOpen = useAppStore(s => s.fontManagerOpen)
  const setFontManagerOpen = useAppStore(s => s.setFontManagerOpen)
  const globalSearchOpen = useAppStore(s => s.globalSearchOpen)
  const setGlobalSearchOpen = useAppStore(s => s.setGlobalSearchOpen)
  const goToLineDialogOpen = useAppStore(s => s.goToLineDialogOpen)
  const setGoToLineDialogOpen = useAppStore(s => s.setGoToLineDialogOpen)
  const performanceDashboardOpen = useAppStore(s => s.performanceDashboardOpen)
  const cloudSettingsPanelOpen = useAppStore(s => s.cloudSettingsPanelOpen)
  const backupManagementPanelOpen = useAppStore(s => s.backupManagementPanelOpen)
  const documentEncryptionPanelOpen = useAppStore(s => s.documentEncryptionPanelOpen)
  const accessControlPanelOpen = useAppStore(s => s.accessControlPanelOpen)
  const auditLogViewerOpen = useAppStore(s => s.auditLogViewerOpen)
  const documentTitle = useAppStore(s => s.documentTitle)
  const setExportDialogOpen = useAppStore(s => s.setExportDialogOpen)
  const setImportDialogOpen = useAppStore(s => s.setImportDialogOpen)
  // v0.4.7: AI state
  const [collabServerDialogOpen, setCollabServerDialogOpen] = React.useState(false)
  const [tempPort, setTempPort] = React.useState(collabMcpPort || 12345)

  useEffect(() => {
    // Load all saved settings from localStorage on app startup
    useAppStore.getState().loadAllSettings()

    // Restore agent presets to the agent system if they were loaded from localStorage
    const { agentPresets } = useAppStore.getState()
    if (agentPresets.length > 0) {
      agentPresets.forEach((preset) => {
        window.wordapp?.agent.addPreset({
          name: preset.name,
          endpoint: preset.endpoint,
          apiKey: preset.apiKey,
          model: preset.model
        }).catch((err) => {
          console.warn(`Failed to restore preset "${preset.name}":`, err)
        })
      })
    }

    window.wordapp?.agent.listTools().then((tools) => {
      useAppStore.getState().setAvailableTools(tools)
    }).catch((err) => useAppStore.getState().addToast('error', `Failed to load agent tools: ${(err as Error).message}`))

    window.wordapp?.vcs.currentBranch().then((branch) => {
      useAppStore.getState().setCurrentBranch(branch)
    }).catch((err) => useAppStore.getState().addToast('warning', `Failed to get current branch: ${(err as Error).message}`))
  }, [])

  // Restore checkpoints before enabling new recovery writes.
  useEffect(() => {
    let mounted = true
    const unsubscribe = window.wordapp?.on('recovery-error', (data: { message: string }) => {
      useAppStore.getState().addToast('warning', `Recovery checkpoint failed: ${data.message}`)
    })
    void window.wordapp?.recovery?.load().then(async (snapshot) => {
      if (!mounted) return
      throwIfIpcError(snapshot)
      if (snapshot.warning) useAppStore.getState().addToast('warning', snapshot.warning)
      if (!restoreRecoverySnapshot(snapshot)) {
        if (snapshot.documents.length) useAppStore.getState().addToast('warning', 'Recovery was postponed because a document is already open. Previous checkpoints were preserved; save current work normally because new recovery checkpoints remain paused.')
        return
      }
      const acknowledged = await window.wordapp.recovery.acknowledge(snapshot.sequence)
      throwIfIpcError(acknowledged)
      if (acknowledged.success) publishBackupSnapshots()
    }).catch((error) => {
      if (mounted) useAppStore.getState().addToast('warning', `Document recovery failed: ${(error as Error).message}`)
    })
    return () => { mounted = false; unsubscribe?.() }
  }, [])

  // Keep the overlay panels aligned with the docked rail by publishing the
  // menu-bar height as a CSS variable they can pin to.
  useEffect(() => {
    const el = document.querySelector<HTMLElement>('[data-menu-bar]')
    if (!el) return
    const update = () =>
      document.documentElement.style.setProperty('--chrome-top', `${Math.round(el.getBoundingClientRect().height)}px`)
    update()
    const observer = new ResizeObserver(update)
    observer.observe(el)
    return () => observer.disconnect()
  }, [])

  useEffect(() => subscribeDerivedTextStats(useAppStore, {
    onError: error => console.error('Error calculating text stats:', error)
  }), [])

  // v0.4.0: Setup keyboard navigation if enabled
  useEffect(() => {
    if (!keyboardNavigationEnabled) return

    const handleKeydown = (e: KeyboardEvent) => {
      // Manage keyboard focus in dialogs with Escape key
      if (e.key === 'Escape') {
        const focusedElement = document.activeElement as HTMLElement
        if (focusedElement?.closest('[role="dialog"]')) {
          focusedElement.blur()
        }
      }
    }

    window.addEventListener('keydown', handleKeydown)
    return () => window.removeEventListener('keydown', handleKeydown)
  }, [keyboardNavigationEnabled])

  useEffect(() => {
    // Retry until window.wordapp is available — preload may not have
    // finished by the time React mounts on slower systems.
    if (!window.wordapp) {
      const retry = setTimeout(() => {
        // Force re-render by toggling a dummy state — but since we
        // can't useState here, just try again via a microtask chain
        console.warn('[App] window.wordapp not ready, retrying listener setup...')
        // Rely on HMR/dev reload or just return — in practice the preload
        // is ready synchronously after contextBridge.exposeInMainWorld
      }, 100)
      return () => clearTimeout(retry)
    }

    console.log('[App] Registering IPC listeners...')

    const unsubs: Array<() => void> = []

    const on = (channel: string, handler: (...args: any[]) => void) => {
      const unsub = window.wordapp!.on(channel, (...args: unknown[]) => {
        try {
          handler(...args)
        } catch (err) {
          console.error(`[App] Error in handler for '${channel}':`, err)
        }
      })
      unsubs.push(unsub)
    }

    on('file-new', () => {
      const state = useAppStore.getState()
      state.setDocumentContent('')
      state.setDocumentTitle('Untitled')
      state.setCurrentFilePath(null)
      state.resetSaveStatus()
      state.updateDocTab(state.activeTabId, { title: 'Untitled', filePath: null, isDirty: false })
    })

    on('file-save', () => {
      // Triggered by Ctrl+S menu shortcut — EditorPanel handles the actual save
    })

    on('file-save-as', async (args: FileSaveAsEvent) => {
      const { filePath } = args
      if (filePath) {
        const state = useAppStore.getState()
        state.markSaving()
        try {
          const result = await saveDocumentFile(filePath, state.documentContent)
          if (result) {
            throwIfIpcError(result)
            const fileName = filePath.split(/[\\/]/).pop() || filePath
            useAppStore.getState().updateDocTab(state.activeTabId, { title: fileName, filePath })
            useAppStore.getState().markSaved(state.activeTabId, state.documentContent, filePath)
          } else {
            useAppStore.getState().markSaveFailed('file was not written')
            useAppStore.getState().addToast('error', 'Failed to save file')
          }
        } catch (error) {
          console.error('[App] Save-as error:', error)
          const message = error instanceof Error ? error.message : 'Unknown error'
          useAppStore.getState().markSaveFailed(message, state.activeTabId)
          useAppStore.getState().addToast('error', 'Failed to save file: ' + message)
        }
      }
    })

    // Track opening state for progress indicator
    let isOpeningFile = false

    on('file-opened', (args: FileOpenedEvent) => {
      const { content, filePath } = args
      const fileName = filePath.split(/[\\/]/).pop()
      if (!fileName) throw new Error(`Invalid file path: ${filePath}`)
      useAppStore.getState().setDocumentContent(content, args.model)
      // setDocumentContent skips word counting (it's debounced during typing),
      // so count explicitly or the status bar shows 0 until the first edit
      useAppStore.getState().updateDocumentStats(content)
      useAppStore.getState().setCurrentFilePath(filePath)
      useAppStore.getState().setDocumentTitle(fileName)
      useAppStore.getState().resetSaveStatus()
      useAppStore.getState().updateDocTab(useAppStore.getState().activeTabId, {
        title: fileName, filePath, documentId: args.documentId, isDirty: false
      })
      for (const warning of args.warnings || []) useAppStore.getState().addToast('warning', warning)
      
      // Show success toast if file was being opened
      if (isOpeningFile) {
        useAppStore.getState().addToast('success', `Opened ${fileName}`)
        isOpeningFile = false
      }
    })

    // Show loading toast when dialog-open is triggered
    on('dialog-open', () => {
      isOpeningFile = true
      useAppStore.getState().addToast('info', 'Opening file...')
    })

    on('file-print', () => {
      useAppStore.getState().setPrintPreviewOpen(true)
    })

    // Edit menu operations
    on('edit-undo', () => {
      // TipTap editor handles undo through its built-in command
      // Dispatch keyboard event to trigger native editor undo
      const editor = document.querySelector('.tiptap') as any
      if (editor?.focus) {
        editor.focus()
        document.execCommand('undo', false)
      }
    })

    on('edit-redo', () => {
      // TipTap editor handles redo through its built-in command
      // Dispatch keyboard event to trigger native editor redo
      const editor = document.querySelector('.tiptap') as any
      if (editor?.focus) {
        editor.focus()
        document.execCommand('redo', false)
      }
    })

    on('edit-cut', () => {
      // Focus the editor and execute cut command
      const editor = document.querySelector('.tiptap') as any
      if (editor?.focus) {
        editor.focus()
        document.execCommand('cut', false)
      }
    })

    on('edit-copy', () => {
      // Focus the editor and execute copy command
      const editor = document.querySelector('.tiptap') as any
      if (editor?.focus) {
        editor.focus()
        document.execCommand('copy', false)
      }
    })

    on('edit-paste', () => {
      // Focus the editor and execute paste command
      const editor = document.querySelector('.tiptap') as any
      if (editor?.focus) {
        editor.focus()
        document.execCommand('paste', false)
      }
    })

    on('edit-select-all', () => {
      // Trigger select-all in the editor
      const editor = document.querySelector('.tiptap') as any
      if (editor?.focus) {
        editor.focus()
        document.execCommand('selectAll', false)
      }
    })

    on('vcs-commit', () => {
      useAppStore.getState().setVcsPanelOpen(true)
      useAppStore.getState().setVcsPanelView('commit')
    })

    on('vcs-log', () => {
      useAppStore.getState().setVcsPanelOpen(true)
      useAppStore.getState().setVcsPanelView('log')
      loadVcsLog()
    })

    on('vcs-diff', () => {
      useAppStore.getState().setVcsPanelOpen(true)
      useAppStore.getState().setVcsPanelView('diff')
    })

    on('vcs-branch', () => {
      useAppStore.getState().setVcsPanelOpen(true)
      useAppStore.getState().setVcsPanelView('branches')
    })

    on('vcs-switch', () => {
      useAppStore.getState().setVcsPanelOpen(true)
      useAppStore.getState().setVcsPanelView('branches')
      loadBranches()
    })

    on('vcs-revert', () => {
      useAppStore.getState().setVcsPanelOpen(true)
      useAppStore.getState().setVcsPanelView('log')
      loadVcsLog()
    })

    on('command-palette', () => {
      useAppStore.getState().setCommandPaletteOpen(true)
    })

    on('file-new-template', () => {
      useAppStore.getState().setTemplateGalleryOpen(true)
    })

    on('file-export-pdf', () => {
      useAppStore.getState().setPrintPreviewOpen(true)
    })

    on('export-markdown', async (args: ExportMarkdownEvent) => {
      const { filePath } = args
      if (filePath) {
        const content = useAppStore.getState().documentContent
        const result = await window.wordapp?.file.exportMarkdown(filePath, content)
        if (result?.success) {
          useAppStore.getState().addToast('success', 'Markdown exported successfully')
        }
      }
    })

    on('tab-new', () => {
      useAppStore.getState().addDocTab({ title: 'Untitled', filePath: null, content: '', isDirty: false })
    })

    on('toggle-split-view', () => {
      useAppStore.getState().setSplitViewOpen(!useAppStore.getState().splitViewOpen)
    })

    on('save-as-template', async () => {
      const name = prompt('Template name:')
      if (!name) return
      const content = useAppStore.getState().documentContent
      const result = await window.wordapp?.template.customSave(name, content)
      if (result?.success) {
        useAppStore.getState().addToast('success', `Template "${name}" saved`)
      }
    })

    on('export-epub', async (args: ExportEpubEvent) => {
      const { filePath } = args
      if (filePath) {
        const content = useAppStore.getState().documentContent
        const result = await window.wordapp?.file.exportEpub(filePath, content)
        if (result?.success) {
          const warning = result.warning
          useAppStore.getState().addToast(warning ? 'warning' : 'success', warning || 'EPUB exported successfully')
        } else {
          useAppStore.getState().addToast('error', `Export failed: ${result?.error || 'unknown error'}`)
        }
      }
    })

    on('update-available', (args: UpdateAvailableEvent) => {
      const { version, url, canInstall } = args
      useAppStore.getState().setUpdateAvailable(true, version, url, canInstall)
      useAppStore.getState().setUpdatePhase(canInstall ? 'downloading' : 'available')
    })

    on('update-progress', (args: UpdateProgressEvent) => {
      const store = useAppStore.getState()
      store.setUpdateProgress(args.percent)
      store.setUpdatePhase(args.phase)
      if (args.phase === 'error' && args.error) store.setUpdateError(args.error)
    })

    on('update-downloaded', (args: UpdateDownloadedEvent) => {
      const store = useAppStore.getState()
      store.setUpdatePhase('downloaded')
      store.setUpdateProgress(100)
      store.setUpdateAvailable(true, args.version, store.updateUrl, true)
      store.addToast('success', `Update v${args.version} is ready — restart to install`)
    })

    on('update-error', (args: UpdateErrorEvent) => {
      const store = useAppStore.getState()
      store.setUpdatePhase('error')
      store.setUpdateError(args.message)
    })

    // Load recent files
    window.wordapp?.recent.list().then((files) => {
      if (files) useAppStore.getState().setRecentFiles(files)
    }).catch((err) => useAppStore.getState().addToast('warning', `Failed to load recent files: ${(err as Error).message}`))

    // Check for updates on startup (best-effort — don't bother user if this fails)
    window.wordapp?.update.check().catch(() => {})

    on('plugin:editor-insert', (data: PluginEditorInsertEvent) => {
      const { content } = data
      const state = useAppStore.getState()
      useAppStore.getState().setDocumentContent(state.documentContent + content)
    })

    on('plugin:editor-replace-selection', (data: PluginEditorReplaceSelectionEvent) => {
      const { content } = data
      useAppStore.getState().addToast('info', `Plugin wants to replace selection with: ${content.slice(0, 30)}`)
    })

    on('plugin:register-command', (data: PluginRegisterCommandEvent) => {
      const { command, pluginName } = data
      useAppStore.getState().addPluginCommand({ ...command, pluginName })
    })

    on('plugin:add-toolbar-button', (data: PluginAddToolbarButtonEvent) => {
      const { button, pluginName } = data
      useAppStore.getState().addPluginToolbarButton({ ...button, pluginName })
    })

    on('plugin:notification', (data: PluginNotificationEvent) => {
      const { message, type } = data
      useAppStore.getState().addToast((type as 'success' | 'error' | 'warning' | 'info') || 'info', message)
    })

    // Keyboard shortcuts for v0.3.8 features
    const handleKeyDown = (event: KeyboardEvent) => {
      // Ctrl+H (or Cmd+H): Open Find & Replace
      if ((event.ctrlKey || event.metaKey) && event.key === 'h') {
        event.preventDefault()
        useAppStore.getState().setFindReplaceOpen(!useAppStore.getState().findReplaceOpen)
      }
      // Ctrl+Shift+E (or Cmd+Shift+E): Open Export Dialog
      if ((event.ctrlKey || event.metaKey) && event.shiftKey && event.key === 'e') {
        event.preventDefault()
        useAppStore.getState().setExportDialogOpen(true)
      }
      // Ctrl+Shift+I (or Cmd+Shift+I): Open Import Dialog
      if ((event.ctrlKey || event.metaKey) && event.shiftKey && event.key === 'i') {
        event.preventDefault()
        useAppStore.getState().setImportDialogOpen(true)
      }
      // Ctrl+Shift+B (or Cmd+Shift+B): Bundle Export (document + storyboard + memory)
      if ((event.ctrlKey || event.metaKey) && event.shiftKey && event.key === 'b') {
        event.preventDefault()
        handleBundleExport()
      }
      // Ctrl+Shift+L (or Cmd+Shift+L): Bundle Import
      if ((event.ctrlKey || event.metaKey) && event.shiftKey && event.key === 'l') {
        event.preventDefault()
        handleBundleImport()
      }
      // v0.4.0: Ctrl+Shift+A (or Cmd+Shift+A): Open Accessibility Settings
      if ((event.ctrlKey || event.metaKey) && event.shiftKey && event.key === 'a') {
        event.preventDefault()
        useAppStore.getState().setAccessibilityPanelOpen(true)
      }
      // v0.4.0: Ctrl+Shift+T (or Cmd+Shift+T): Open Theme Customizer
      if ((event.ctrlKey || event.metaKey) && event.shiftKey && event.key === 't') {
        event.preventDefault()
        useAppStore.getState().setThemeCustomizerOpen(true)
      }
      // v0.4.0: Ctrl+Shift+F (or Cmd+Shift+F): Open Font Manager
      if ((event.ctrlKey || event.metaKey) && event.shiftKey && event.key === 'f') {
        event.preventDefault()
        useAppStore.getState().setFontManagerOpen(true)
      }
      // v0.4.1: Ctrl+Shift+S (or Cmd+Shift+S): Open Global Search
      if ((event.ctrlKey || event.metaKey) && event.shiftKey && event.key === 's') {
        event.preventDefault()
        useAppStore.getState().setGlobalSearchOpen(true)
      }
      // v0.4.1: Ctrl+G (or Cmd+G): Open Go to Line Dialog
      if ((event.ctrlKey || event.metaKey) && event.key === 'g') {
        event.preventDefault()
        useAppStore.getState().setGoToLineDialogOpen(true)
      }
      // v0.4.2: Ctrl+Shift+C (or Cmd+Shift+C): Open Spell Check Panel
      if ((event.ctrlKey || event.metaKey) && event.shiftKey && event.key === 'c') {
        event.preventDefault()
        useAppStore.getState().setSpellCheckPanelOpen(!useAppStore.getState().spellCheckPanelOpen)
      }
      // v0.4.2: Ctrl+Shift+G (or Cmd+Shift+G): Open Grammar Panel
      if ((event.ctrlKey || event.metaKey) && event.shiftKey && event.key === 'g') {
        event.preventDefault()
        useAppStore.getState().setGrammarPanelOpen(!useAppStore.getState().grammarPanelOpen)
      }
      // v0.4.2: Ctrl+Shift+W (or Cmd+Shift+W): Open Writing Suggestions Panel
      if ((event.ctrlKey || event.metaKey) && event.shiftKey && event.key === 'w') {
        event.preventDefault()
        useAppStore.getState().setWritingPanelOpen(!useAppStore.getState().writingPanelOpen)
      }
      // v0.4.3: Ctrl+Shift+K (or Cmd+Shift+K): Open Keyboard Shortcuts Cheat Sheet
      if ((event.ctrlKey || event.metaKey) && event.shiftKey && event.key === 'k') {
        event.preventDefault()
        useAppStore.getState().setShortcutCheatSheetOpen(!useAppStore.getState().shortcutCheatSheetOpen)
      }
      // v0.4.5: Ctrl+Alt+L (or Cmd+Alt+L): Open Collaboration Timeline
      if ((event.ctrlKey || event.metaKey) && event.altKey && event.key === 'l') {
        event.preventDefault()
        useAppStore.getState().setCollaborationTimelineOpen(!useAppStore.getState().collaborationTimelineOpen)
      }
      // v0.4.5: Ctrl+Alt+H (or Cmd+Alt+H): Open Edit History
      if ((event.ctrlKey || event.metaKey) && event.altKey && event.key === 'h') {
        event.preventDefault()
        useAppStore.getState().setEditHistoryOpen(!useAppStore.getState().editHistoryOpen)
      }
      // v0.4.5: Ctrl+Alt+X (or Cmd+Alt+X): Open Conflict Resolution
      if ((event.ctrlKey || event.metaKey) && event.altKey && event.key === 'x') {
        event.preventDefault()
        useAppStore.getState().setConflictResolutionOpen(!useAppStore.getState().conflictResolutionOpen)
      }
      // v0.4.6: Ctrl+? (or Cmd+?) or F1: Open Help
      if ((event.ctrlKey || event.metaKey) && event.shiftKey && event.key === '?') {
        event.preventDefault()
        useAppStore.getState().setHelpPanelOpen(!useAppStore.getState().helpPanelOpen)
      }
      if (event.key === 'F1') {
        event.preventDefault()
        useAppStore.getState().setHelpPanelOpen(!useAppStore.getState().helpPanelOpen)
      }
    }

    window.addEventListener('keydown', handleKeyDown)
    return () => {
      unsubs.forEach((u) => u())
      window.removeEventListener('keydown', handleKeyDown)
    }
  }, [])

  const loadVcsLog = async () => {
    const scope = captureVcsDocument()
    try {
      const commits = await window.wordapp.vcs.log()
      throwIfIpcError(commits)
      assertVcsDocument(scope, false)
      useAppStore.getState().setCommits(commits)
    } catch (error) { useAppStore.getState().addToast('error', (error as Error).message) }
  }

  const loadBranches = async () => {
    const scope = captureVcsDocument()
    try {
      const branches = await window.wordapp.vcs.listBranches()
      throwIfIpcError(branches)
      assertVcsDocument(scope, false)
      useAppStore.getState().setBranches(branches)
    } catch (error) { useAppStore.getState().addToast('error', (error as Error).message) }
  }

  const handleExportPdf = async () => {
    useAppStore.getState().setPrintPreviewOpen(true)
  }

  const handleExport = async (format: ExportFormat, options: Record<string, unknown>) => {
    const state = useAppStore.getState()
    useAppStore.getState().setIsExporting(true)

    try {
      let content = ''
      let fileName = `${state.documentTitle || 'Document'}`
      let extension = 'txt'

      switch (format) {
        case 'pdf': {
          state.setExportDialogOpen(false)
          state.setPrintPreviewOpen(true)
          state.addToast('info', 'Export PDF from measured Print Preview. Export-dialog options, including security options, are not applied.')
          return
        }

        case 'epub':
          content = convertToEpub(state.documentContent, state.documentTitle)
          extension = 'epub'
          break

        case 'latex':
          content = convertToLatex(state.documentContent, state.documentTitle)
          extension = 'tex'
          break

        case 'rtf':
          content = convertToRtf(state.documentContent, state.documentTitle)
          extension = 'rtf'
          break

        case 'csv':
          content = convertToCSV(state.documentContent)
          extension = 'csv'
          break
      }

      const filePath = await window.wordapp?.file.saveAsDialog([
        { name: format.toUpperCase(), extensions: [extension] }
      ])

      if (filePath) {
        const success = await window.wordapp?.file.saveFile(filePath, content)
        if (success) {
          useAppStore.getState().addToast('success', `Exported as ${format.toUpperCase()} successfully`)
        } else {
          useAppStore.getState().addToast('error', 'Export failed')
        }
      }
    } catch (err) {
      useAppStore.getState().addToast('error', `Export error: ${(err as Error).message}`)
    } finally {
      useAppStore.getState().setIsExporting(false)
    }
  }

  const handleImport = async (content: string, title?: string) => {
    try {
      useAppStore.getState().setDocumentContent(content)
      if (title) {
        useAppStore.getState().setDocumentTitle(title)
      }
      useAppStore.getState().markDirty()
      useAppStore.getState().addToast('success', 'Document imported successfully')
    } catch (err) {
      useAppStore.getState().addToast('error', `Import error: ${(err as Error).message}`)
    } finally {
      useAppStore.getState().setIsImporting(false)
    }
  }

  const handleBundleExport = async () => {
    try {
      const state = useAppStore.getState()
      const filePath = await window.wordapp?.agent.bundleSaveDialog()
      if (!filePath) return

      // Gather storyboard content
      let storyboardContent = ''
      if (state.currentFilePath) {
        try {
          const sbResult = await window.wordapp?.storyboard.read(state.currentFilePath)
          storyboardContent = sbResult?.content || ''
        } catch {}
      }

      // Gather memory entries for this document
      const docId = state.getActiveDocumentId()
      const memoryEntries = await window.wordapp?.agent.memoryGet(docId) || []

      // Gather agent sessions (conversation transcripts) for transfer
      const sessions = await window.wordapp?.agent.sessionList() || []

      const result = await window.wordapp?.agent.bundleExport({
        filePath,
        documentContent: state.documentContent,
        documentTitle: state.documentTitle || 'Document',
        storyboardContent,
        documentPath: state.currentFilePath,
        memoryEntries: memoryEntries as unknown as Array<Record<string, unknown>>,
        sessions: sessions as unknown as Array<Record<string, unknown>>
      })

      if (result?.success) {
        useAppStore.getState().addToast('success', `Bundle exported: ${result.files?.join(', ') || 'document'}`)
      } else {
        useAppStore.getState().addToast('error', `Bundle export failed: ${result?.error}`)
      }
    } catch (err) {
      useAppStore.getState().addToast('error', `Bundle export error: ${(err as Error).message}`)
    }
  }

  // Menu → File → Export (document + memory + sessions bundle).
  const bundleExportRef = React.useRef(handleBundleExport)
  bundleExportRef.current = handleBundleExport
  useEffect(() => {
    const onExport = () => { void bundleExportRef.current() }
    window.addEventListener('lexicon:export-bundle', onExport)
    return () => window.removeEventListener('lexicon:export-bundle', onExport)
  }, [])

  const handleBundleImport = async () => {
    try {
      const zipPath = await window.wordapp?.agent.bundleOpenDialog()
      if (!zipPath) return

      const bundle = await window.wordapp?.agent.bundleImport(zipPath)
      if (!bundle?.success) {
        useAppStore.getState().addToast('error', `Bundle import failed: ${bundle?.error}`)
        return
      }

      // Load document content
      if (bundle.documentContent) {
        useAppStore.getState().setDocumentContent(bundle.documentContent)
        useAppStore.getState().setDocumentTitle(bundle.documentTitle || 'Imported Document')
        useAppStore.getState().markDirty()
      }

      // Load storyboard content
      if (bundle.storyboardContent && useAppStore.getState().currentFilePath) {
        try {
          await window.wordapp?.storyboard.write(useAppStore.getState().currentFilePath!, bundle.storyboardContent)
        } catch {}
      }

      // Restore agent sessions (transcripts) into the active document
      if (bundle.sessions && bundle.sessions.length > 0) {
        const docId = useAppStore.getState().getActiveDocumentId()
        for (const raw of bundle.sessions) {
          const s = raw as any
          const session = await window.wordapp?.agent.sessionGetOrCreate(docId, s.agentName || 'Assistant', s.systemPrompt)
          if (session?.id) {
            for (const m of (s.messages || [])) {
              await window.wordapp?.agent.sessionAddMessage(session.id, m.role || 'assistant', m.content || '')
            }
          }
        }
      }

      // Load memory entries — save each one to the memory store
      if (bundle.memoryEntries && bundle.memoryEntries.length > 0) {
        const docId = useAppStore.getState().getActiveDocumentId()
        for (const entry of bundle.memoryEntries) {
          const e = entry as any
          await window.wordapp?.agent.memorySave(
            docId,
            e.type || 'fact',
            e.content || '',
            e.scope || 'document'
          )
        }
        useAppStore.getState().addToast('success', `Bundle imported: ${bundle.documentTitle}, ${bundle.memoryEntries.length} memory entries`)
      } else {
        useAppStore.getState().addToast('success', `Bundle imported: ${bundle.documentTitle}`)
      }
    } catch (err) {
      useAppStore.getState().addToast('error', `Bundle import error: ${(err as Error).message}`)
    }
  }

  // Focus Mode: Esc exits unless a dialog is handling the key
  useEffect(() => {
    if (!focusMode) return
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== 'Escape') return
      if (document.querySelector('[role="dialog"]')) return
      useAppStore.getState().setFocusMode(false)
    }
    window.addEventListener('keydown', onKeyDown)
    return () => window.removeEventListener('keydown', onKeyDown)
  }, [focusMode])

  return (
    <ThemeProvider>
      <div style={{ display: 'flex', flexDirection: 'column', height: '100vh', width: '100vw' }}>
        {!focusMode && <MenuBar />}
        {isNarrow ? (
          <div className="app-layout" style={{ flex: 1, overflow: 'hidden', display: 'flex', flexDirection: 'row' }}>
            <div style={{ flex: 1, display: 'flex', flexDirection: 'column', overflow: 'hidden' }}>
              <EnhancedEditorPanel />
              {!focusMode && <MdPreview />}
            </div>
            <Drawer anchor="right" open={!focusMode && inspectorOpen} onClose={() => setInspectorOpen(false)}>
              <div style={{ width: 'min(88vw, 420px)', height: '100%', display: 'flex' }}>
                <Suspense fallback={<div />}><Inspector /></Suspense>
              </div>
            </Drawer>
          </div>
        ) : (
          <Group
            orientation="horizontal"
            style={{ flex: 1, minHeight: 0, overflow: 'hidden' }}
            onLayoutChanged={(layout, meta) => {
              // Only user drags change the pin; resizes keep it.
              if (meta.isUserInteraction) {
                setInspectorSizePx(Math.round((layout['agent-dock'] ?? 0) / 100 * windowWidth))
                setInspectorPinned(layout['agent-dock'] !== undefined &&
                  inspectorMaxPx - (layout['agent-dock'] / 100) * windowWidth <= 2)
              }
            }}
          >
            <Panel id="editor-main" minSize={480}>
              <div style={{ height: '100%', display: 'flex', flexDirection: 'column', overflow: 'hidden' }}>
                <EnhancedEditorPanel />
                {!focusMode && <MdPreview />}
              </div>
            </Panel>
            {!focusMode && inspectorOpen && (
              <>
                <Separator className="inspector-resize-handle" />
                <Panel
                  id="agent-dock"
                  defaultSize={inspectorWidthPx}
                  // Pin desk-flush: when the user dragged to the cap, min=max
                  // locks the dock to the (window-following) cap so the sheet
                  // keeps its small desk gap across window resizes.
                  minSize={inspectorPinnedToCap ? inspectorMaxPx : 300}
                  maxSize={inspectorMaxPx}
                  onResize={(size) => setInspectorSizePx(size.inPixels)}
                >
                  <div style={{ height: '100%', minWidth: 0 }}>
                    <Suspense fallback={<div />}><Inspector /></Suspense>
                  </div>
                </Panel>
              </>
            )}
          </Group>
        )}
        {!focusMode && <Suspense fallback={null}><TaskListPopup /></Suspense>}
      </div>
      {!focusMode && vcsPanelOpen && <Suspense fallback={<div />}><VcsPanel /></Suspense>}
      {!focusMode && <CommentPanel />}
      {!focusMode && outlineOpen && (
        <Box sx={{ position: 'fixed', top: 0, right: 0, bottom: 0, width: 224, zIndex: 100, display: 'flex' }}>
          <Suspense fallback={<div />}><OutlinePanel /></Suspense>
        </Box>
      )}
      {!focusMode && docStatsPanelOpen && (
        <Box sx={{ position: 'fixed', top: 0, right: 0, bottom: 0, width: 254, zIndex: 100, display: 'flex' }}>
          <Suspense fallback={<div />}><DocStatsPanel /></Suspense>
        </Box>
      )}
      {settingsPanelOpen && <Suspense fallback={<div />}><SettingsPanel /></Suspense>}
      {commandPaletteOpen && <Suspense fallback={<div />}><CommandPalette /></Suspense>}
      {!focusMode && collabPanelOpen && <Suspense fallback={<div />}><CollabPanel /></Suspense>}
      {findReplaceOpen && <Suspense fallback={<div />}><EnhancedFindReplaceBar /></Suspense>}
      {exportDialogOpen && (
        <Suspense fallback={<div />}>
          <ExportDialog
            open={exportDialogOpen}
            onClose={() => setExportDialogOpen(false)}
            onExport={handleExport}
            documentTitle={documentTitle}
            contentLength={exportContentLength}
          />
        </Suspense>
      )}
      {importDialogOpen && (
        <Suspense fallback={<div />}>
          <ImportDialog
            open={importDialogOpen}
            onClose={() => setImportDialogOpen(false)}
            onImport={handleImport}
          />
        </Suspense>
      )}
      {/* v0.4.0: Accessibility and Theme Customization Dialogs */}
      <AccessibilityPanel
        open={accessibilityPanelOpen}
        onClose={() => setAccessibilityPanelOpen(false)}
      />
      <ThemeCustomizer
        open={themeCustomizerOpen}
        onClose={() => setThemeCustomizerOpen(false)}
      />
      <Suspense fallback={<div />}>
        <FontManager
          open={fontManagerOpen}
          onClose={() => setFontManagerOpen(false)}
        />
      </Suspense>
      {/* v0.4.1: Search & Navigation Dialogs */}
      <GlobalSearchPanel
        open={globalSearchOpen}
        onClose={() => setGlobalSearchOpen(false)}
      />
      <GoToLineDialog
        open={goToLineDialogOpen}
        onClose={() => setGoToLineDialogOpen(false)}
      />
      {/* v0.4.2: Spell Check & Grammar */}
      {!focusMode && <SpellCheckPanel />}
      {!focusMode && <Suspense fallback={<div />}><GrammarPanel /></Suspense>}
      {!focusMode && <WritingSuggestionsPanel />}
      {/* v0.4.3: Keyboard & Shortcuts */}
      <KeyboardShortcutsPanel />
      <AgentCommandBar />
      <StoryboardEditor />
      <MemoryEditor />
      <ShortcutCheatSheet />
      <FloatingToolbar />
      <InlineEditModal />
      {/* Focus Mode: minimal chrome with an explicit exit affordance */}
      {focusMode && (
        <>
          <div
            aria-hidden="true"
            style={{ position: 'fixed', top: 0, left: 0, right: 0, height: 8, WebkitAppRegion: 'drag' } as React.CSSProperties}
          />
          <button
            onClick={() => setFocusMode(false)}
            title="Exit focus mode (Esc)"
            style={{
              position: 'fixed',
              top: 12,
              right: 16,
              zIndex: 1400,
              display: 'flex',
              alignItems: 'center',
              gap: 8,
              padding: '6px 12px',
              borderRadius: 8,
              border: '1px solid var(--ui-border-subtle)',
              background: 'var(--ui-elevated)',
              color: 'var(--ui-text-secondary)',
              fontFamily: 'inherit',
              fontSize: 12,
              fontWeight: 600,
              cursor: 'pointer',
              boxShadow: 'var(--ui-shadow-raised)',
              WebkitAppRegion: 'no-drag'
            } as React.CSSProperties}
          >
            Exit focus mode
            <kbd style={{ padding: '1px 5px', borderRadius: 4, border: '1px solid var(--ui-border-subtle)', background: 'var(--ui-surface)', fontSize: 12 }}>Esc</kbd>
          </button>
        </>
      )}
            <ToastContainer />
      {/* v0.4.5: Collaboration 2.0 Components */}
      {!focusMode && <CollaborationTimelinePanel />}
      {!focusMode && <ConflictResolutionPanel />}
      {!focusMode && <EditHistoryPanel />}
      {/* v0.4.6: Documentation & Help Components */}
      <HelpPanel />
      <TutorialMode />
      <FeatureHighlights />
      <TemplateGalleryDialog />
      {/* v0.4.7: AI Writing Assistant */}
      {!focusMode && <AIAssistantPanel />}
      {/* v0.4.9: Performance Optimization */}
      {performanceDashboardOpen && <Suspense fallback={<div />}><PerformanceOptimization /></Suspense>}
      {/* v0.5.0: Cloud & Sync */}
      {cloudSettingsPanelOpen && <Suspense fallback={<div />}><CloudSettingsPanel /></Suspense>}
      {backupManagementPanelOpen && <Suspense fallback={<div />}><BackupManagementPanel /></Suspense>}
      {/* v0.5.1: Security & Privacy */}
      {documentEncryptionPanelOpen && <Suspense fallback={<div />}><DocumentEncryptionPanel /></Suspense>}
      {accessControlPanelOpen && <Suspense fallback={<div />}><AccessControlPanel /></Suspense>}
      {auditLogViewerOpen && <Suspense fallback={<div />}><AuditLogViewer /></Suspense>}
      {/* v0.4.7: Inline Smart Suggestions (now rendered as ghost text in editor) */}
      <TableOfContentsPanel />
      <PrintPreview />
    </ThemeProvider>
  )
}
