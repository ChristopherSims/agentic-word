import React, { useCallback, useEffect, useState, useRef } from 'react'
import DOMPurify from 'dompurify'
import { replaceEditorContent } from '../utils/canonical-editor-content'
import { throwIfIpcError } from '../utils'
import { useEditor, EditorContent } from '@tiptap/react'
import type { Node as PMNode } from '@tiptap/pm/model'
import StarterKit from '../../shared/editor-starter-kit'
import Underline from '@tiptap/extension-underline'
import Placeholder from '@tiptap/extension-placeholder'
import Link from '@tiptap/extension-link'
import { CanonicalImage as Image, CanonicalInlineImage, CanonicalAnchoredInlineImage, WordRunMark } from '../../shared/ooxml-image'
import { PortableTable as Table } from '../../shared/portable-table'
import TableRow from '@tiptap/extension-table-row'
import TableCell from '@tiptap/extension-table-cell'
import TableHeader from '@tiptap/extension-table-header'
import { TextStyle } from '@tiptap/extension-text-style'
import Color from '@tiptap/extension-color'
import FontFamily from '@tiptap/extension-font-family'
import { WordHighlight as Highlight } from '../../shared/ooxml-run-highlight'
import { WordRunLanguageMark } from '../../shared/ooxml-run-language'
import { WordFieldNode } from '../../shared/story-field-node'
import TextAlign from '@tiptap/extension-text-align'
import Collaboration from '@tiptap/extension-collaboration'
import { Toolbar } from './Toolbar'
import { DiffOverlay } from './DiffOverlay'
import { FindReplaceBar } from './FindReplaceBar'
import { TabBar } from './TabBar'
import { FootnoteReference, FootnoteContent, FootnotesSection } from './Footnotes'
import { InlineDiffOverlay } from './InlineDiffOverlay'
import { TrackChangesPanel } from './TrackChangesPanel'
import { useAppStore } from '../store/app-store'
import { requestStandaloneCompletion } from '../utils/standalone-completion'
import { type Editor } from '@tiptap/react'
import { type DocTab } from '../../shared/types'
import { getYDoc } from '../collab-client'
import { PageBreak, Autocorrect, CommentMark, InlineSuggestionGhost, inlineSuggestionKey, FontSize } from '../extensions'
import { EditorContextMenu, type ContextMenuPos } from './EditorContextMenu'
import { CollabCursorOverlay } from './CollabCursorOverlay'
import { useDebounceManager } from '../hooks/useDebounceManager'
import { useCachedValue } from '../hooks/useCachedValue'
import { useDocumentStream } from '../hooks/useDocumentStream'
import { applyAgentOperation } from '../utils/agent-operations'
import { RevisionHistory, readRevisions, type RevisionRecord } from '../extensions/revision-history'
import { BlockIdentities, ensureBlockIdentities } from '../../shared/block-identities'
import { CanonicalSchemaExtensions } from '../../shared/canonical-schema'
import { WordSourceReferences, WordNoteBody } from '../../shared/word-fidelity'
import { publishEditorTransaction } from '../utils/transaction-recovery'
import { selectionProposalHTML } from '../utils/selection-proposal'
import { hashDocumentContent } from '../../shared/document-hash'
import { createIncrementalDocSerializer, type IncrementalDocSerializer } from '../utils/editor-html-cache'
import { createDeltaNodeTracker, type DeltaNodeTracker } from '../utils/incremental-node-tracker'
import { saveDocumentFile, openDocumentFile, captureDocumentSnapshot } from '../utils/document-persistence'
import { EditorPagination, editorPaginationKey } from '../extensions/editor-pagination'
import { NativeCommentHighlights, nativeCommentHighlightKey, setNativeCommentUi, getNativeCommentHighlightState, selectNativeCommentRange, WordPreservedBlockWithComments } from '../extensions/native-comment-highlights'
import { NativeCommentRail } from './NativeCommentRail'
import { NativeCommentBubble } from './NativeCommentBubble'
import { isWordPageLayout } from '../../shared/word-formatting'
import { isPlainInlineSuggestion } from '../utils/inline-suggestion-text'

// ─── Timing Constants (ms) ───
const DEBOUNCE_SELECTION = 150
const DEBOUNCE_SPELLCHECK = 800
const DEBOUNCE_SPELLCHECK_REENABLE = 2000
const DEBOUNCE_PAGE_BREAK = 1500
const DEBOUNCE_STATS = 1500
// How much plain text before the cursor is kept for the agent's context
const CURSOR_CONTEXT_CHARS = 1500

/**
 * Clears the ghost inline suggestion when one is actually displayed.
 *
 * The ghost plugin already auto-dismisses its suggestion on the doc-changing
 * transaction that produced the update, and an empty suggestion is equivalent
 * to an absent one for every reader of `inlineSuggestionKey`. Dispatching the
 * clear unconditionally therefore added a second, no-op transaction to every
 * keystroke; `@tiptap/react` re-renders the panel on every transaction, so
 * typing paid for two panel renders per key instead of one. Guarding keeps the
 * clear for any state where a suggestion is still displayed.
 *
 * Returns true when a clear transaction was dispatched.
 */
export function clearInlineSuggestionIfVisible(editor: Editor): boolean {
  if (!inlineSuggestionKey.getState(editor.state)?.suggestion) return false
  editor.commands.clearInlineSuggestion()
  return true
}

/**
 * Shared, immutable empty revision list. `readRevisions` allocates a fresh `[]`
 * for every document that carries no revision history (the common case while
 * typing), which would hand the store a new identity — and every subscriber a
 * notification — on every keystroke. Frozen so an accidental in-place mutation
 * fails loudly instead of corrupting the projection for every later document.
 */
const NO_TRACKED_CHANGES: RevisionRecord[] = []
Object.freeze(NO_TRACKED_CHANGES)

/**
 * Revision records for `doc`, identity-stable while they are unchanged.
 *
 * Records that exist are ProseMirror-owned arrays: an unchanged document keeps
 * the same `attrs.records` reference, so reference equality is an exact change
 * signal. The empty case is normalized to a shared constant, so callers can
 * skip a store write (and the subscriber notification it triggers) whenever the
 * document still has no revision records. Contents are always exactly what
 * `readRevisions(doc)` returns.
 */
export function readTrackedChanges(doc: PMNode): RevisionRecord[] {
  const records = readRevisions(doc)
  return records.length === 0 ? NO_TRACKED_CHANGES : records
}

// Memo boundary: App subscribes to `documentContent`, so without this the
// whole editor subtree (MUI toolbar, tab bar, overlays) re-rendered on every
// keystroke. EditorPanel takes no props; all of its inputs arrive through its
// own selective zustand subscriptions, which fire independently of memo.
const EditorPanelImpl: React.FC = () => {
  // Selective subscriptions: only fields that directly affect rendered JSX
  const documentTitle = useAppStore((s) => s.documentTitle)
  const currentFilePath = useAppStore((s) => s.currentFilePath)
  const isDirty = useAppStore((s) => s.isDirty)
  const saveStatus = useAppStore((s) => s.saveStatus)
  const saveError = useAppStore((s) => s.saveError)
  const findBarOpen = useAppStore((s) => s.findBarOpen)
  const inlineDiffOpen = useAppStore((s) => s.inlineDiffOpen)
  const trackChangesOn = useAppStore((s) => s.trackChangesOn)
  const openStoryboardPopup = useAppStore((s) => s.openStoryboardPopup)
  const openMemoryPopup = useAppStore((s) => s.openMemoryPopup)
  const activeTabId = useAppStore((s) => s.activeTabId)
  const collabRoomCode = useAppStore((s) => s.collabRoomCode)
  const documentMarginTop = useAppStore((s) => s.documentMarginTop)
  const documentMarginBottom = useAppStore((s) => s.documentMarginBottom)
  const documentMarginLeft = useAppStore((s) => s.documentMarginLeft)
  const documentMarginRight = useAppStore((s) => s.documentMarginRight)
  const wordCount = useAppStore((s) => s.wordCount)
  const charCount = useAppStore((s) => s.charCount)
  const [measuredPageCount, setMeasuredPageCount] = useState(1)
  const [pageLayoutLimitations, setPageLayoutLimitations] = useState<string[]>([])
  const pendingChanges = useAppStore((s) => s.pendingChanges)
  const activePendingChangeId = useAppStore((s) => s.activePendingChangeId)
  const pendingEditorOperations = useAppStore((s) => s.pendingEditorOperations)

  // documentContent is intentionally NOT a reactive subscription: it changes
  // on every keystroke and re-rendering the whole panel per keystroke caused
  // the typing-latency regression. External content changes (file open, tab
  // switch, AI edits) are picked up via an imperative store subscription
  // below, gated by the sentContent cache.
  // currentBranch shown in footer
  const currentBranch = useAppStore((s) => s.currentBranch)
  // Autocorrect settings need to be reactive for extension reconfiguration
  const autocorrectEnabled = useAppStore((s) => s.autocorrectEnabled)
  const smartQuotesEnabled = useAppStore((s) => s.smartQuotesEnabled)
  const emDashEnabled = useAppStore((s) => s.emDashEnabled)
  const inlineSuggestionsEnabled = useAppStore((s) => s.inlineSuggestionsEnabled)

  const settingContentRef = useRef(false)
  // True while a spellcheck suggestion is being applied — tells the update
  // handler to run a fast spellcheck re-scan instead of the slow typing cycle
  const spellCorrectionRef = useRef(false)
  const editorElRef = useRef<HTMLElement | null>(null)
  const updateRafRef = useRef<number | null>(null)
  // Block-granular incremental serializers keyed by editor instance. Because
  // ProseMirror documents are persistent, a keystroke only rebuilds the blocks
  // on its path; every untouched top-level block keeps its node identity, so
  // HTML/JSON projections stay authoritative while re-serializing only the
  // changed block instead of the whole document. One serializer per editor
  // serves onTransaction (durable projection), onUpdate and the rAF pass.
  const docSerializersRef = useRef(new WeakMap<Editor, IncrementalDocSerializer>())
  const getDocSerializer = (ed: Editor): IncrementalDocSerializer => {
    let serializer = docSerializersRef.current.get(ed)
    if (!serializer) {
      serializer = createIncrementalDocSerializer(ed.schema)
      docSerializersRef.current.set(ed, serializer)
    }
    return serializer
  }
  // Transaction-delta tracker for outline headings: full `doc.descendants`
  // rescans only happen when a step could actually touch a heading; otherwise
  // positions are mapped through the transaction (O(headings) per keystroke
  // instead of O(document)).
  const headingTrackerRef = useRef<DeltaNodeTracker<{ level: number; text: string }> | null>(null)
  const getHeadingTracker = () => {
    if (!headingTrackerRef.current) {
      headingTrackerRef.current = createDeltaNodeTracker<{ level: number; text: string }>({
        isTarget: (node) => node.type.name === 'heading',
        project: (node) => ({ level: node.attrs.level as number, text: node.textContent })
      })
    }
    return headingTrackerRef.current
  }
  // Last heading list handed to the store; reference-stable while unchanged.
  const lastOutlineRef = useRef<Array<{ id: string; level: number; text: string; position: number }> | null>(null)

  const timers = useDebounceManager()
  const sentContent = useCachedValue<string>()
  const htmlForStats = useCachedValue<string>()

  // Keep the store's cursorContext fresh: plain text just before the cursor,
  // so the agent can continue writing from the cursor position
  const updateCursorContext = (ed: Editor) => {
    const { from } = ed.state.selection
    const start = Math.max(0, from - CURSOR_CONTEXT_CHARS)
    useAppStore.getState().setCursorContext(ed.state.doc.textBetween(start, from, '\n', ' '))
  }

  // Publish the document's revision records only when they actually changed.
  // `readTrackedChanges` is identity-stable while the records are unchanged
  // (shared empty constant, or the document's own records array), so the store
  // write, the full subscriber notification pass and any mounted revision panel
  // re-render are all skipped on the typing hot path when nothing changed.
  const publishTrackedChanges = (ed: Editor) => {
    const records = readTrackedChanges(ed.state.doc)
    if (records === useAppStore.getState().trackedChanges) return
    useAppStore.setState({ trackedChanges: records })
  }

  // Throttled update handler — runs at most once per animation frame (~16ms).
  // When holding a key, the OS fires 30-50+ repeat events/sec; this batches
  // them so timer creation/cancellation and pattern matching only runs once per frame.
  const handleEditorUpdate = (editor: Editor, html: string) => {
    // Clear all pending timers and reschedule
    timers.cancel('contentSync')
    timers.cancel('stats')

    // Get current editor state once for all debounced updates
    const { from, to } = editor.state.selection

    // Debounce selection updates (low priority)
    timers.schedule('selection', () => {
      useAppStore.getState().setEditorSelection({ from, to })
      updateCursorContext(editor)
    }, DEBOUNCE_SELECTION)

    htmlForStats.update(html)

      // Update outline headings only when the heading projection changed.
      // The delta tracker is fed every doc-changing transaction in
      // onTransaction; a keystroke in body text maps cached positions
      // (O(headings)) instead of rescanning the whole document.
      const headingRecords = getHeadingTracker().records(editor.state.doc)
      const previousOutline = lastOutlineRef.current
      const outlineChanged = !previousOutline || previousOutline.length !== headingRecords.length ||
        headingRecords.some((record, index) => {
          const previous = previousOutline[index]
          return !previous || previous.position !== record.pos ||
            previous.level !== record.data.level || previous.text !== record.data.text
        })
      if (outlineChanged) {
        const headings = headingRecords.map((record) => ({
          id: `${record.data.level}-${record.pos}`,
          level: record.data.level,
          text: record.data.text,
          position: record.pos
        }))
        lastOutlineRef.current = headings
        useAppStore.getState().setOutlineHeadings(headings)
      }


    // Debounce spellcheck: disable immediately via DOM (no state update = no re-render).
    // Spellcheck corrections take a fast cycle (~100ms instead of ~2.8s): Chromium
    // doesn't re-check after programmatic DOM changes, so the attribute must be
    // toggled to force a re-scan — quickly, so other underlines barely flicker.
    const quickRecheck = spellCorrectionRef.current
    const editorEl = editorElRef.current || (document.querySelector('.tiptap') as HTMLElement | null)
    if (editorEl) editorElRef.current = editorEl
    if (editorEl && editorEl.getAttribute('spellcheck') !== 'false') {
      editorEl.setAttribute('spellcheck', 'false')
    }

    timers.schedule('spellcheck', () => {
      setTimeout(() => {
        const el = editorElRef.current || (document.querySelector('.tiptap') as HTMLElement | null)
        if (el) el.setAttribute('spellcheck', 'true')
      }, quickRecheck ? 50 : DEBOUNCE_SPELLCHECK_REENABLE)
    }, quickRecheck ? 50 : DEBOUNCE_SPELLCHECK)

    // Debounce page break count updates (low priority, expensive regex)
    timers.schedule('pageBreak', () => {
      const pbCount = ((htmlForStats.get() || '').match(/data-(?:inline-)?page-break/g) || []).length
      useAppStore.getState().setPageBreakCount(pbCount)
    }, DEBOUNCE_PAGE_BREAK)

    // Debounce word count updates with longer delay (lowest priority)
    timers.schedule('stats', () => {
      useAppStore.getState().updateDocumentStats(htmlForStats.get() || '')
    }, DEBOUNCE_STATS)
  }

  // Cleanup rAF on unmount
  useEffect(() => {
    return () => {
      if (updateRafRef.current !== null) {
        cancelAnimationFrame(updateRafRef.current)
      }
    }
  }, [])
  const [contextMenuPos, setContextMenuPos] = React.useState<ContextMenuPos | null>(null)
  const [contextMenuText, setContextMenuText] = React.useState('')
  // Misspelled word under the last right-click + suggestions from Chromium (via main)
  const [spellContext, setSpellContext] = React.useState<{ word: string; from: number; to: number; suggestions: string[] } | null>(null)
  const spellTargetRef = useRef<{ word: string; from: number; to: number } | null>(null)
  // Native Word comment UI: active (selected) comment + hover/focus bubble.
  // Local state only — the catalog itself is read from the editor's doc attrs.
  const [nativeActiveCommentId, setNativeActiveCommentId] = useState<string | null>(null)
  const [nativeBubble, setNativeBubble] = useState<{ commentId: string; rect: { top: number; left: number; bottom: number; right: number } | null; pinned: boolean } | null>(null)
  const nativeBubbleTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null)
  // Stable callback bag so the highlight extension never needs reconfiguration.
  const nativeCommentCallbacksRef = useRef({
    onHover: (_id: string | null, _el: HTMLElement | null) => {},
    onFocus: (_id: string | null, _el: HTMLElement | null) => {},
    onActivate: (_id: string) => {}
  })
  const [currentVersion, setCurrentVersion] = useState('')

  // Fetch app version for display
  useEffect(() => {
    window.wordapp?.window?.getVersion?.().then((v: { version: string }) => {
      if (v?.version) setCurrentVersion(v.version)
    }).catch(() => {})
  }, [])

  // Register inline edit callback
  useEffect(() => {
    useAppStore.getState().setInlineEditCallback(async (instruction: string, selection: string) => {
      const origin = useAppStore.getState()
      const sourceEditor = origin.editor
      if (!sourceEditor || sourceEditor.state.selection.empty) return
      const { from, to } = sourceEditor.state.selection
      if (sourceEditor.state.doc.textBetween(from, to, '\n') !== selection) {
        origin.addToast('warning', 'The selection changed. Select the text again.')
        return
      }
      const documentId = origin.getActiveDocumentId()
      const contentBefore = sourceEditor.getHTML()
      try {
        const editedText = await requestStandaloneCompletion(ctx => window.wordapp.agent.rewriteSelection(instruction, selection, ctx))
        if (typeof editedText !== 'string' || !editedText.trim()) throw new Error('No selection rewrite was returned')
        const state = useAppStore.getState()
        if (state.getActiveDocumentId() !== documentId || state.editor !== sourceEditor ||
            sourceEditor.getHTML() !== contentBefore) {
          state.addToast('warning', 'The document changed while rewriting. No change was proposed.')
          return
        }
        state.addPendingChange({
          toolName: 'inline_edit',
          args: { instruction, selection, from, to, documentId },
          contentBefore, contentAfter: selectionProposalHTML(sourceEditor, from, to, selection, editedText.trim()),
          description: `Inline edit: "${instruction}" on "${selection.slice(0, 40)}..."`
        })
      } catch (err) {
        useAppStore.getState().addToast('error', `Inline edit failed: ${(err as Error).message}`)
      }
    })
  }, [])

  const editor = useEditor({
    extensions: [
      StarterKit.configure({ heading: { levels: [1, 2, 3] }, undoRedo: getYDoc() ? false : {}, link: false, underline: false }),
      Underline,
      Placeholder.configure({ placeholder: 'Start writing your document...' }),
      Link.configure({ openOnClick: false }),
      Image.configure({ allowBase64: true }),
      Table.configure({ resizable: true }),
      TableRow,
      TableCell,
      TableHeader,
      TextStyle,
      Color,
      FontFamily,
      FontSize,
      Highlight.configure({ multicolor: true }),
      WordRunLanguageMark,
      TextAlign.configure({ types: ['heading', 'paragraph'] }),
      FootnoteReference,
      FootnoteContent,
      WordNoteBody,
      CanonicalInlineImage,
      CanonicalAnchoredInlineImage,
      WordRunMark,
      WordFieldNode,
      PageBreak,
      EditorPagination.configure({
        onPageCount: setMeasuredPageCount,
        onLimitations: setPageLayoutLimitations,
        geometry: doc => {
          const layout = doc.attrs.wordPageLayout
          if (isWordPageLayout(layout)) return {
            width: layout.width / 15, height: layout.height / 15,
            top: layout.top / 15, bottom: layout.bottom / 15,
            left: (layout.left + (layout.gutter ?? 0)) / 15, right: layout.right / 15, gap: 24
          }
          const state = useAppStore.getState()
          return { width: 816, height: 1056, top: state.documentMarginTop, bottom: state.documentMarginBottom,
            left: state.documentMarginLeft, right: state.documentMarginRight, gap: 24 }
        }
      }),
      CommentMark,
      NativeCommentHighlights.configure({
        onHover: (id, el) => nativeCommentCallbacksRef.current.onHover(id, el),
        onFocus: (id, el) => nativeCommentCallbacksRef.current.onFocus(id, el),
        onActivate: (id) => nativeCommentCallbacksRef.current.onActivate(id)
      }),
      BlockIdentities,
      ...CanonicalSchemaExtensions,
      // Same schema name/attrs as the shared WordPreservedBlock; only the
      // editor node view differs (derived native-comment label highlights).
      WordSourceReferences, WordPreservedBlockWithComments,
      RevisionHistory.configure({
        enabled: () => !settingContentRef.current && useAppStore.getState().trackChangesOn,
        author: () => useAppStore.getState().collabDisplayName
      }),
      Autocorrect.configure({ enabled: autocorrectEnabled, smartQuotes: smartQuotesEnabled, emDash: emDashEnabled }),
      InlineSuggestionGhost,
      // Add Collaboration extension when Y.Doc exists (collab connected)
      ...(getYDoc() ? [Collaboration.configure({ document: getYDoc()! })] : [])
    ],
    content: useAppStore.getState().docTabs.find(tab => tab.id === useAppStore.getState().activeTabId)?.model ?? (useAppStore.getState().documentContent || '<p></p>'),
    onCreate: ({ editor }) => {
      const state = useAppStore.getState()
      if (state.activeTabId !== activeTabId) return
      ensureBlockIdentities(editor)
      const serializer = getDocSerializer(editor)
      const html = serializer.serializeHtml(editor.state.doc, () => editor.getHTML())
      sentContent.update(html)
      state.syncDocumentProjection(html, serializer.serializeJson(editor.state.doc, () => editor.getJSON()))
    },
    onTransaction: ({ editor, transaction }) => {
      // Feed the outline delta tracker for every document-changing
      // transaction (including programmatic ones) so its position mapping
      // never drifts from the editor's actual document history.
      if (transaction.docChanged) getHeadingTracker().applyTransaction(transaction)
      if (transaction.docChanged && !settingContentRef.current && !transaction.getMeta('block-identities-normalize')) {
        const state = useAppStore.getState()
        if (state.activeTabId !== activeTabId) return
        // Durable path — runs for every document-changing transaction so
        // save, structured tool reads and crash recovery always see the
        // latest authoritative model. Never debounce or coalesce this.
        // The serializer is block-granular but the output is bit-identical
        // to a full getHTML()/getJSON() walk for the current document.
        const serializer = getDocSerializer(editor)
        const html = serializer.serializeHtml(editor.state.doc, () => editor.getHTML())
        sentContent.update(html)
        const model = serializer.serializeJson(editor.state.doc, () => editor.getJSON())
        state.setDocumentContent(html, model)
        // The recovery journal publishes the same authoritative projection the
        // store just received, so hand it the snapshot instead of letting it
        // re-walk the whole document (getHTML + getJSON + a deep clone) on
        // every keystroke. Ordering, ordinal and payload are unchanged.
        publishEditorTransaction(editor, activeTabId, { content: html, model })
      }
    },
    onUpdate: ({ editor }) => {
      // Skip if content is being set from outside (file open, save, etc.)
      if (settingContentRef.current) return
      // Persistence must observe every transaction before save or tab navigation.
      // Only derived statistics and spellcheck work may be delayed.
      // Reuse the serialization onTransaction just produced for this same
      // document instead of walking the whole doc a second time.
      const html = getDocSerializer(editor).serializeHtml(editor.state.doc, () => editor.getHTML())
      sentContent.update(html)
      htmlForStats.update(html)
      publishTrackedChanges(editor)

      // Throttle: skip processing if we already have a pending frame.
      // When holding a key, the OS fires 30-50+ repeat events/sec — each one
      // would create/cancel timers and run pattern matching. Instead, batch
      // them into a single rAF (~16ms) so we only process once per frame.
      if (updateRafRef.current !== null) return
      updateRafRef.current = requestAnimationFrame(() => {
        updateRafRef.current = null
        // Read the serialization at frame time so a burst of keystrokes only
        // pays for the latest document state, not every intermediate one.
        const frameHtml = getDocSerializer(editor).serializeHtml(editor.state.doc, () => editor.getHTML())
        handleEditorUpdate(editor, frameHtml)
      })
    },  // end onUpdate

    onSelectionUpdate: ({ editor }) => {
      // Track cursor moves that don't change the doc (plain clicks), so the
      // agent's cursor context is fresh even if the user just clicked somewhere
      const { from, to } = editor.state.selection
      timers.schedule('selection', () => {
        useAppStore.getState().setEditorSelection({ from, to })
        updateCursorContext(editor)
      }, DEBOUNCE_SELECTION)
    },
    editorProps: {
      attributes: {
        class: 'tiptap',
        spellcheck: 'true'
      }
    }
  }, [activeTabId, collabRoomCode])

  useEffect(() => {
    if (editor && !editor.isDestroyed) {
      editor.view.dispatch(editor.state.tr.setMeta(editorPaginationKey, 'invalidate').setMeta('addToHistory', false))
    }
  }, [editor, documentMarginTop, documentMarginBottom, documentMarginLeft, documentMarginRight])

  // Sync autocorrect config when settings change
  useEffect(() => {
    if (editor) {
      const acExt = editor.extensionManager.extensions.find((e) => e.name === 'autocorrect')
      if (acExt) {
        acExt.options.enabled = autocorrectEnabled
        acExt.options.smartQuotes = smartQuotesEnabled
        acExt.options.emDash = emDashEnabled
      }
    }
  }, [autocorrectEnabled, smartQuotesEnabled, emDashEnabled, editor])

  // Publish the active editor instance for FloatingToolbar and menu commands.
  useEffect(() => {
    const enable = window.wordapp?.on('live-mcp-enable-request', async () => {
      try {
        const result = await window.wordapp.liveMcp.startTransport(true)
        throwIfIpcError(result)
        if (result.enabled) useAppStore.getState().addToast('success', 'External live MCP enabled for this document')
      } catch (error) { useAppStore.getState().addToast('error', `Live MCP: ${(error as Error).message}`) }
    })
    const disable = window.wordapp?.on('live-mcp-disable-request', async () => {
      try {
        throwIfIpcError(await window.wordapp.liveMcp.stopTransport())
        useAppStore.getState().addToast('success', 'External live MCP disabled')
      } catch (error) { useAppStore.getState().addToast('error', `Live MCP: ${(error as Error).message}`) }
    })
    return () => { enable?.(); disable?.() }
  }, [])
  useEffect(() => {
    if (!editor) return
    return window.wordapp?.on('live-editor-read', (request: { id: string; documentId: string; expiresAt: number }) => {
      const state = useAppStore.getState()
      const available = state.activeTabId === activeTabId && state.getActiveDocumentId() === request.documentId &&
        !state.isDocumentProtected(request.documentId) && Number.isFinite(request.expiresAt) && request.expiresAt >= Date.now()
      window.wordapp.liveMcp.respondRead({
        id: request.id, documentId: request.documentId,
        ...(available ? { snapshot: { content: editor.getHTML(), model: editor.getJSON() } } : {})
      })
    })
  }, [editor, activeTabId])
  useEffect(() => {
    if (!editor) return
    return window.wordapp?.on('canonical-edit-review', (operation: import('../store/app-store').AgentEditorOperation) => {
      const state = useAppStore.getState()
      if (state.activeTabId !== activeTabId || operation.documentId !== state.getActiveDocumentId() ||
          operation.baseContent !== editor.getHTML() || !operation.expiresAt || operation.expiresAt < Date.now()) {
        if (operation.requestId) window.wordapp.agent.editReceipt(operation.requestId, { status: 'stale' })
        return
      }
      state.addAgentReview(operation)
    })
  }, [editor, activeTabId])
  useEffect(() => window.wordapp?.on('agent-edit-cancelled', (data: { requestId: string }) => {
    useAppStore.setState(state => ({
      pendingAgentReviews: state.pendingAgentReviews.filter(review => review.requestId !== data.requestId),
      pendingEditorOperations: state.pendingEditorOperations.filter(operation => operation.requestId !== data.requestId)
    }))
  }), [])
  useEffect(() => {
    useAppStore.getState().setEditor(editor ?? null)
    if (editor) publishTrackedChanges(editor)
    return () => { useAppStore.getState().setEditor(null) }
  }, [editor])

  // Handle pending editor operations from agent tools (queue: applied in order)
  useEffect(() => {
    if (!editor || pendingEditorOperations.length === 0) return

    const summaries: string[] = []

    for (const op of pendingEditorOperations) {
      try {
        const state = useAppStore.getState()
        if ((op.documentId && op.documentId !== state.getActiveDocumentId()) ||
            (op.baseContent !== undefined && op.baseContent !== editor.getHTML()) ||
            (op.expiresAt && Date.now() >= op.expiresAt)) {
          if (op.requestId) window.wordapp?.agent.editReceipt(op.requestId, { status: 'stale', error: 'Document changed or proposal expired' })
          state.addToast('warning', 'Ignored a stale document operation')
          continue
        }
        const affected = applyAgentOperation(editor, op)
        if (op.requestId) window.wordapp?.agent.editReceipt(op.requestId, {
          status: 'applied', affected, snapshotHash: hashDocumentContent(editor.getHTML())
        })
        summaries.push(`Applied ${affected} document operation${affected === 1 ? '' : 's'}`)
      } catch (err) {
        if (op.requestId) window.wordapp?.agent.editReceipt(op.requestId, { status: 'failed', error: (err as Error).message })
        console.error('[EditorPanel] Failed to apply editor operation:', err)
        useAppStore.getState().addToast('error', `Failed to apply change: ${(err as Error).message}`)
      }
    }

    if (summaries.length > 0) {
      useAppStore.getState().addToast('success', summaries.length === 1 ? summaries[0] : `Applied ${summaries.length} changes`)
      // Auto-commit agent actions to VCS for rollback
      try {
        const content = editor.getHTML() || ''
        window.wordapp?.vcs.commit(`[Agent] ${summaries.join('; ').slice(0, 80)}`, content, editor.getJSON()).then(throwIfIpcError).catch(error => {
          useAppStore.getState().addToast('error', `Edit applied, but version recording failed: ${(error as Error).message}`)
        })
      } catch { /* best-effort */ }
    }

    // Clear the queue after processing
    useAppStore.getState().clearPendingEditorOperations()
  }, [editor, pendingEditorOperations])

  // Handle structured TipTap operations from agent
  useEffect(() => {
    if (!editor) return

    const handleEditTiptap = () => {
      // Legacy direct-dispatch events have no approval/application receipt.
      // Structured editing now uses the same reviewed queue as every other tool.
      useAppStore.getState().addToast('warning', 'Ignored an unreviewed legacy document edit')
    }

    const unsub = window.wordapp?.on('agent-edit-tiptap', handleEditTiptap as any) as (() => void) | undefined
    return () => {
      unsub?.()
    }
  }, [editor])

  // Answer main-process requests for the current document text (used by document_search)
  useEffect(() => {
    if (!editor) return

    const handleDocContentRequest = (data: unknown) => {
      const { id, format, documentId } = (data as { id?: string; format?: 'text' | 'html'; documentId?: string }) || {}
      if (!id) return
      // §B: never answer a request for a different document than the one this
      // editor holds — report it stale so main refuses the wrong content.
      const activeId = useAppStore.getState().getActiveDocumentId()
      if (documentId && activeId !== documentId) {
        window.wordapp?.agent.docContentResponse(id, '', true)
        return
      }
      const content = format === 'html'
        ? editor.getHTML()
        // One block per line so search results map to visible lines
        : editor.getText({ blockSeparator: '\n' })
      window.wordapp?.agent.docContentResponse(id, content)
    }

    const unsub = window.wordapp?.on('agent-doc-content-request', handleDocContentRequest as any) as (() => void) | undefined
    return () => {
      unsub?.()
    }
  }, [editor])

  // After 1.5s of inactivity, ask the agent for a continuation suggestion
  useEffect(() => {
    if (!editor) return
    // Toggling the setting off unsubscribes and clears any visible ghost.
    if (!inlineSuggestionsEnabled) {
      editor.commands.clearInlineSuggestion()
      const st = useAppStore.getState()
      if (st.inlineSuggestion || st.inlineSuggestionVisible) {
        st.setInlineSuggestion(null)
        st.setInlineSuggestionVisible(false)
      }
      return
    }
    let timer: ReturnType<typeof setTimeout> | null = null

    const handleUpdate = () => {
      // Clear any existing suggestion (batch: clear decoration + store in one pass).
      // Only dispatched when a suggestion is still displayed — see
      // clearInlineSuggestionIfVisible for why the unconditional dispatch was a
      // per-keystroke no-op transaction (and a second panel render).
      clearInlineSuggestionIfVisible(editor)
      // Only update store if there's actually a suggestion visible (avoids unnecessary re-renders)
      const currentState = useAppStore.getState()
      if (currentState.inlineSuggestion || currentState.inlineSuggestionVisible) {
        useAppStore.getState().setInlineSuggestion(null)
        useAppStore.getState().setInlineSuggestionVisible(false)
      }

      // Debounce: fetch suggestion after 1.5s of inactivity
      if (timer) clearTimeout(timer)
      timer = setTimeout(async () => {
        const state = useAppStore.getState()
        if (!state.documentContent) return

        const { from } = editor.state.selection
        const textBefore = editor.state.doc.textBetween(
          Math.max(0, from - 300),
          from,
          '\n'
        )

        // Inline suggestions are best-effort — don't interrupt user if AI endpoint is unavailable
        try {
          const suggestion = await requestStandaloneCompletion(ctx => window.wordapp.agent.inlineSuggest(
            state.documentContent,
            from,
            textBefore, ctx
          ))
          if (suggestion && typeof suggestion === 'string' && isPlainInlineSuggestion(suggestion)) {
            // Only show if cursor hasn't moved
            const currentFrom = editor.state.selection.from
            if (currentFrom === from) {
              editor.commands.setInlineSuggestion(suggestion.trim(), from)
              useAppStore.getState().setInlineSuggestion(suggestion.trim())
              useAppStore.getState().setInlineSuggestionVisible(true)
            }
          }
        } catch { /* ignore */ }
      }, 1500)
    }

    editor.on('update', handleUpdate)
    return () => {
      editor.off('update', handleUpdate)
      if (timer) clearTimeout(timer)
    }
  }, [editor, inlineSuggestionsEnabled])

  // Sync documentContent to the editor only for external changes (file open, tab switch, AI edits)
  // Skip when content came from the editor itself (tracked via sentContent).
  // This is an imperative store subscription rather than a reactive selector
  // so the panel does not re-render on every keystroke; the sentContent gate
  // makes the keystroke case a cheap no-op.
  useEffect(() => {
    if (!editor) return
    return useAppStore.subscribe(
      (state) => state.documentContent,
      (documentContent) => {
        if (!sentContent.hasChanged(documentContent)) return
        // Clear any pending debounced save from a previous tab
        timers.cancel('contentSync')
        settingContentRef.current = true
        try {
          sentContent.update(documentContent)
          const pos = editor.state.selection.from
          const model = useAppStore.getState().docTabs.find(tab => tab.id === useAppStore.getState().activeTabId)?.model
          replaceEditorContent(editor, model ?? (documentContent || '<p></p>'))
          const serializer = getDocSerializer(editor)
          const html = serializer.serializeHtml(editor.state.doc, () => editor.getHTML())
          sentContent.update(html)
          const replacedModel = serializer.serializeJson(editor.state.doc, () => editor.getJSON())
          useAppStore.getState().syncDocumentProjection(html, replacedModel)
          if (useAppStore.getState().isDirty) publishEditorTransaction(editor, activeTabId, { content: html, model: replacedModel })
          publishTrackedChanges(editor)
          // Content came from outside the editor (file open, tab switch, template,
          // import) — count words now instead of showing 0 until the first keystroke
          useAppStore.getState().updateDocumentStats(documentContent)
          try { editor.commands.setTextSelection(Math.min(pos, editor.state.doc.content.size)) } catch { /* position may be out of range after content update */ }
        } finally {
          settingContentRef.current = false
        }
      }
    )
  }, [editor])

  // Keyboard shortcuts
  useEffect(() => {
    const handleKeyDown = (e: KeyboardEvent) => {
      const state = useAppStore.getState()

      if (state.activePendingChangeId) {
        if (e.key === 'Enter' && !e.shiftKey) {
          if ((e.target as HTMLElement).tagName === 'INPUT' || (e.target as HTMLElement).tagName === 'TEXTAREA') return
          e.preventDefault()
          state.acceptPendingChange(state.activePendingChangeId)
          return
        } else if (e.key === 'Escape') {
          e.preventDefault()
          state.rejectPendingChange(state.activePendingChangeId)
          return
        }
      }

      if ((e.ctrlKey || e.metaKey) && e.key === 'f') { e.preventDefault(); state.setFindBarOpen(true) }
      if ((e.ctrlKey || e.metaKey) && e.key === 'h') { e.preventDefault(); state.setFindBarOpen(true) }
      if ((e.ctrlKey || e.metaKey) && e.key === ',') { e.preventDefault(); state.setSettingsPanelOpen(!state.settingsPanelOpen) }
      if ((e.ctrlKey || e.metaKey) && e.key === 't') { e.preventDefault(); state.addDocTab({ title: 'Untitled', filePath: null, content: '', isDirty: false }) }
      if ((e.ctrlKey || e.metaKey) && e.key === '\\') { e.preventDefault(); state.setSplitViewOpen(!state.splitViewOpen) }
      if ((e.ctrlKey || e.metaKey) && e.shiftKey && e.key === 'E') {
        e.preventDefault()
        const selection = window.getSelection()?.toString() || ''
        if (selection) { state.setInlineEditSelection(selection); state.setInlineEditOpen(true) }
      }
      // Ctrl+Shift+M — add comment on selection
      if ((e.ctrlKey || e.metaKey) && e.shiftKey && e.key === 'M') {
        e.preventDefault()
        const sel = window.getSelection()?.toString() || ''
        if (sel && editor) {
          const { from, to } = editor.state.selection
          state.setCommentSelection(from, to, sel)
          state.setCommentInputOpen(true)
          state.setCommentPanelOpen(true)
        }
      }
      // Ctrl+Enter — insert page break
      if ((e.ctrlKey || e.metaKey) && e.key === 'Enter') {
        e.preventDefault()
        editor?.commands.insertPageBreak()
      }
      if (e.key === 'Escape' && state.findBarOpen) { state.setFindBarOpen(false) }
    }

    window.addEventListener('keydown', handleKeyDown)
    return () => window.removeEventListener('keydown', handleKeyDown)
  }, [editor])

  // Handle pending suggestion insertion
  useEffect(() => {
    const unsubscribe = useAppStore.subscribe(
      (state) => state.pendingSuggestionInsert,
      (pendingText) => {
        if (pendingText && editor) {
          // Insert the text at the current cursor position using TipTap's chain API
          editor.chain().focus().insertContent(pendingText).run()
          
          // Clear the pending suggestion
          useAppStore.getState().setPendingSuggestionInsert(null)
        }
      }
    )
    return unsubscribe
  }, [editor])

  // Bridge store's inlineSuggestion text into the InlineSuggestionGhost TipTap extension
  // so the grey ghost text appears and Tab/Escape handlers work.
  useEffect(() => {
    if (!editor) return
    return useAppStore.subscribe(
      (state) => state.inlineSuggestion,
      (text) => {
        if (!editor) return
        if (text) {
          const selection = useAppStore.getState().editorSelection
          const from = selection?.from ?? editor.state.selection.from
          editor.commands.setInlineSuggestion(text, from)
        } else {
          editor.commands.clearInlineSuggestion()
        }
      }
    )
  }, [editor])

  // Capture-phase DOM listener for Tab/Shift+Tab/Escape to handle inline suggestions.
  // Must use native DOM capture (not ProseMirror handleKeyDown) because Electron
  // intercepts Tab at the browser level before TipTap's pipeline sees it.
  useEffect(() => {
    if (!editor) return
    const dom = editor.view.dom

    const handleCapture = (e: KeyboardEvent) => {
      const state = inlineSuggestionKey.getState(editor.state)

      if (e.key === 'Tab') {
        if (editor.isActive('table')) return // Let the table extension navigate cells.
        // Shift+Tab: accept inline suggestion
        if (e.shiftKey && state?.suggestion) {
          e.preventDefault()
          e.stopImmediatePropagation()
          editor.commands.insertContent(state.suggestion)
          editor.commands.clearInlineSuggestion()
          return
        }
        // Plain Tab: insert a tab character in the document
        e.preventDefault()
        e.stopImmediatePropagation()
        editor.commands.insertContent('\t')
        return
      }

      if (e.key === 'Escape') {
        if (state?.suggestion) {
          e.preventDefault()
          e.stopImmediatePropagation()
          editor.commands.clearInlineSuggestion()
        }
      }
    }

    dom.addEventListener('keydown', handleCapture, true) // capture phase
    return () => dom.removeEventListener('keydown', handleCapture, true)
  }, [editor])

  // Right-click context menu
  useEffect(() => {
    if (!editor) return
    const dom = editor.view.dom

    const handleContextMenu = (e: MouseEvent) => {
      // No preventDefault: Chromium must still issue its context-menu request so
      // the main process receives the 'context-menu' event carrying spellcheck
      // suggestions for the clicked word. Electron shows no default menu, so
      // the custom menu below remains the only one.
      e.stopPropagation()
      const text = window.getSelection()?.toString() || editor.state.doc.textBetween(
        editor.state.selection.from,
        editor.state.selection.to,
        ' '
      )
      setContextMenuText(text || '')

      // Remember the word + doc range under the cursor so spellcheck
      // suggestions arriving from the main process can be applied to it
      spellTargetRef.current = null
      setSpellContext(null)
      const pos = editor.view.posAtCoords({ left: e.clientX, top: e.clientY })
      if (pos) {
        try {
          const $pos = editor.state.doc.resolve(pos.pos)
          const blockStart = $pos.start()
          const blockText = $pos.parent.textContent
          const offset = pos.pos - blockStart
          const isWordChar = (ch: string) => /[\w'’-]/.test(ch)
          let start = offset
          let end = offset
          while (start > 0 && isWordChar(blockText[start - 1])) start--
          while (end < blockText.length && isWordChar(blockText[end])) end++
          if (start < end) {
            spellTargetRef.current = { word: blockText.slice(start, end), from: blockStart + start, to: blockStart + end }
          }
        } catch { /* unresolvable position — no spell target */ }
      }

      setContextMenuPos({ x: e.clientX, y: e.clientY })
    }

    // Spellcheck suggestions arrive from the main process right after the click
    const unsubSpell = window.wordapp?.on('editor-spell-context', (data: { word: string; suggestions: string[] }) => {
      const target = spellTargetRef.current
      if (!target || !data?.word) return
      if (target.word.toLowerCase() === data.word.toLowerCase()) {
        setSpellContext({ ...target, suggestions: data.suggestions || [] })
        return
      }
      // Chromium's flagged range can differ from posAtCoords word expansion
      // (e.g. click landed on a word boundary) — locate the word in the block
      try {
        const $from = editor.state.doc.resolve(target.from)
        const blockStart = $from.start()
        const blockText = $from.parent.textContent
        const idx = blockText.toLowerCase().indexOf(data.word.toLowerCase())
        if (idx !== -1) {
          setSpellContext({
            word: blockText.slice(idx, idx + data.word.length),
            from: blockStart + idx,
            to: blockStart + idx + data.word.length,
            suggestions: data.suggestions || []
          })
        }
      } catch { /* stale position — ignore */ }
    })

    dom.addEventListener('contextmenu', handleContextMenu, true)
    return () => {
      dom.removeEventListener('contextmenu', handleContextMenu, true)
      unsubSpell?.()
    }
  }, [editor])

  // ─── Native Word comment highlight interaction ───
  useEffect(() => {
    setNativeActiveCommentId(null)
    setNativeBubble(null)
    if (nativeBubbleTimerRef.current) {
      clearTimeout(nativeBubbleTimerRef.current)
      nativeBubbleTimerRef.current = null
    }
  }, [activeTabId, currentFilePath, editor])

  useEffect(() => {
    const dismiss = (event: Event) => {
      if (event.target instanceof Element && event.target.closest('.native-comment-rail, .native-comment-bubble')) return
      setNativeBubble(null)
    }
    const escape = (event: KeyboardEvent) => { if (event.key === 'Escape') setNativeBubble(null) }
    window.addEventListener('scroll', dismiss, true)
    window.addEventListener('resize', dismiss)
    window.addEventListener('keydown', escape)
    return () => {
      window.removeEventListener('scroll', dismiss, true)
      window.removeEventListener('resize', dismiss)
      window.removeEventListener('keydown', escape)
    }
  }, [])

  // Hover/focus signals arrive from the highlight plugin's delegated DOM
  // handlers (no transactions, no IPC). Only React-local bubble state moves.
  const handleNativeCommentSelect = useCallback((commentId: string) => {
    setNativeActiveCommentId(commentId)
    setNativeBubble(null)
    // NodeSelection on preserved atoms, TextSelection on editable ranges;
    // scrolls the real highlighted span into view. See selectNativeCommentRange.
    const ed = useAppStore.getState().editor
    if (ed) selectNativeCommentRange(ed, commentId)
  }, [])

  useEffect(() => {
    nativeCommentCallbacksRef.current = {
      onHover: (id, el) => {
        if (nativeBubbleTimerRef.current) { clearTimeout(nativeBubbleTimerRef.current); nativeBubbleTimerRef.current = null }
        if (id && el) {
          const rect = el.getBoundingClientRect()
          setNativeBubble({ commentId: id, rect: { top: rect.top, left: rect.left, bottom: rect.bottom, right: rect.right }, pinned: false })
        } else {
          // Small grace so the pointer can travel from highlight to bubble.
          nativeBubbleTimerRef.current = setTimeout(() => {
            setNativeBubble((current) => (current && !current.pinned ? null : current))
          }, 160)
        }
      },
      onFocus: (id, el) => {
        if (nativeBubbleTimerRef.current) { clearTimeout(nativeBubbleTimerRef.current); nativeBubbleTimerRef.current = null }
        if (id && el) {
          const rect = el.getBoundingClientRect()
          setNativeBubble({ commentId: id, rect: { top: rect.top, left: rect.left, bottom: rect.bottom, right: rect.right }, pinned: false })
        } else {
          setNativeBubble((current) => (current && !current.pinned ? null : current))
        }
      },
      onActivate: (id) => handleNativeCommentSelect(id)
    }
    return () => { if (nativeBubbleTimerRef.current) clearTimeout(nativeBubbleTimerRef.current) }
  }, [handleNativeCommentSelect])

  // Restyle decorations for the active comment: metadata-only transaction
  // (cached projection, no document walk, no history entry, no model change).
  useEffect(() => {
    if (!editor || editor.isDestroyed) return
    const state = nativeCommentHighlightKey.getState(editor.state)
    if ((state?.ui.activeId ?? null) === nativeActiveCommentId) return
    setNativeCommentUi(editor.view, { activeId: nativeActiveCommentId })
  }, [editor, nativeActiveCommentId])

  const nativeBubbleComment = (() => {
    if (!nativeBubble || !editor || editor.isDestroyed) return null
    const state = getNativeCommentHighlightState(editor.state)
    return state?.comments.find((comment) => comment.id === nativeBubble.commentId) ?? null
  })()

  // Apply a spellcheck suggestion: replace the flagged word in the document,
  // preserving its capitalization
  const handleApplySuggestion = useCallback((suggestion: string) => {
    const ctx = spellContext
    if (!ctx || !editor) return
    let replacement = suggestion
    if (ctx.word.length > 1 && ctx.word === ctx.word.toUpperCase()) {
      replacement = suggestion.toUpperCase()
    } else if (ctx.word[0] === ctx.word[0]?.toUpperCase()) {
      replacement = suggestion.charAt(0).toUpperCase() + suggestion.slice(1)
    }
    try {
      if (editor.state.doc.textBetween(ctx.from, ctx.to) === ctx.word) {
        // Mark as a spell correction so the update handler runs the fast
        // re-scan cycle. onUpdate reaches handleEditorUpdate via rAF, so the
        // flag must outlive one frame.
        spellCorrectionRef.current = true
        editor.chain().focus().insertContentAt({ from: ctx.from, to: ctx.to }, replacement).run()
        setTimeout(() => { spellCorrectionRef.current = false }, 50)
      }
    } catch { /* range went stale — skip replacement */ }
    setSpellContext(null)
    setContextMenuPos(null)
  }, [spellContext, editor])

  const handleAddMisspellingToDictionary = useCallback((word: string) => {
    window.wordapp?.spellcheck.addToDictionary(word).catch(() => {})
    setSpellContext(null)
    setContextMenuPos(null)
  }, [])

  // Auto-save: listen for trigger from main process
  useEffect(() => {
    const unsubscribe = window.wordapp?.on('auto-save-trigger', () => {
      const state = useAppStore.getState()
      if (state.autoSaveEnabled && state.isDirty && state.currentFilePath) {
        state.markSaving()
        saveDocumentFile(state.currentFilePath, state.documentContent)?.then((result) => {
          throwIfIpcError(result)
          if (!result) throw new Error('File was not written')
          useAppStore.getState().markSaved(state.activeTabId, state.documentContent)
          useAppStore.getState().setLastAutoSave(Date.now())
        }).catch((err) => {
          useAppStore.getState().markSaveFailed((err as Error).message || 'Auto-save failed', state.activeTabId)
        })
      }
    })
    return () => unsubscribe?.()
  }, [])

  // Menu event listeners for find
  useEffect(() => {
    const unsub1 = window.wordapp?.on('find-open', () => useAppStore.getState().setFindBarOpen(true))
    const unsub2 = window.wordapp?.on('find-replace-open', () => useAppStore.getState().setFindBarOpen(true))
    return () => {
      unsub1?.()
      unsub2?.()
    }
  }, [])

  const hasPending = pendingChanges.some((c) => c.status === 'pending')

  const handleOpen = useCallback(async () => {
    const filePath = await window.wordapp?.file.openDialog()
    if (filePath) {
      const result = await openDocumentFile(filePath)
      if (result) {
        const name = result.filePath.split(/[\\/]/).pop()
        if (!name) throw new Error(`Invalid file path: ${result.filePath}`)
        if (editor) replaceEditorContent(editor, result.model ?? result.content)
        useAppStore.getState().setDocumentContent(result.content, result.model)
        useAppStore.getState().setDocumentTitle(name)
        useAppStore.getState().setCurrentFilePath(result.filePath)
        useAppStore.getState().resetSaveStatus()
        useAppStore.getState().updateDocTab(useAppStore.getState().activeTabId, {
          title: name, filePath: result.filePath, documentId: result.documentId, isDirty: false
        })
      }
    }
  }, [editor])

  const handleNew = useCallback(() => {
    const state = useAppStore.getState()
    const defaultFont = state.defaultFontFamily
    const defaultSize = state.defaultFontSize
    const newContent = (defaultFont || defaultSize)
      ? `<p><span${defaultFont ? ` style="font-family: ${defaultFont}"` : ''}${defaultSize ? ` style="font-size: ${defaultSize}"` : ''}></span></p>`
      : '<p></p>'
    if (editor) replaceEditorContent(editor, newContent)
    useAppStore.getState().setDocumentContent(newContent)
    useAppStore.getState().setDocumentTitle('Untitled')
    useAppStore.getState().setCurrentFilePath(null)
    useAppStore.getState().resetSaveStatus()
    // Update the current tab to reflect the new document
    useAppStore.getState().updateDocTab(state.activeTabId, {
      title: 'Untitled',
      filePath: null,
      content: newContent,
      isDirty: false
    })
  }, [editor])

  const handleSave = useCallback(async (): Promise<boolean> => {
    const state = useAppStore.getState()
    const snapshot = captureDocumentSnapshot(state.documentContent)
    const wasClean = !state.isDirty
    const documentId = state.getActiveDocumentId()
    const commitSavedSnapshot = async () => {
      if (!state.vcsAutoCommitOnSave || !state.documentContent) return
      try {
        const result = await window.wordapp?.settings.vcsAutoCommit(`Save: ${new Date().toISOString()}`, state.documentContent, documentId)
        throwIfIpcError(result)
      } catch (error) {
        useAppStore.getState().addToast('warning', `File saved, but version history failed: ${(error as Error).message}`)
      }
    }
    state.markSaving()
    try {
      if (state.currentFilePath) {
        const result = await saveDocumentFile(state.currentFilePath, state.documentContent, snapshot)
        throwIfIpcError(result)
        if (!result) throw new Error('File was not written')
        useAppStore.getState().markSaved(state.activeTabId, state.documentContent, state.currentFilePath)
        await commitSavedSnapshot()
        return true
      } else {
        const filePath = await window.wordapp?.file.saveDialog()
        if (filePath) {
          const result = await saveDocumentFile(filePath, state.documentContent, snapshot)
          throwIfIpcError(result)
          if (!result) throw new Error('File was not written')
          const name = filePath.split(/[\\/]/).pop()
          if (!name) throw new Error(`Invalid file path: ${filePath}`)
          useAppStore.getState().updateDocTab(state.activeTabId, { title: name, filePath })
          useAppStore.getState().markSaved(state.activeTabId, state.documentContent, filePath)
          await commitSavedSnapshot()
          return true
        } else {
          // Save dialog was cancelled — return to the prior truthful state.
          if (useAppStore.getState().activeTabId !== state.activeTabId) return false
          if (wasClean && useAppStore.getState().documentContent === state.documentContent) {
            useAppStore.getState().resetSaveStatus()
          } else {
            useAppStore.getState().markDirty()
          }
          return false
        }
      }
    } catch (err) {
      const message = (err as Error).message || 'Unknown error'
      useAppStore.getState().markSaveFailed(message, state.activeTabId)
      useAppStore.getState().addToast('error', `Save failed: ${message}`)
      return false
    }
  }, [])

  // Ctrl+S (main-menu accelerator) → the real save path
  useEffect(() => {
    const unsubscribe = window.wordapp?.on('file-save', () => { void handleSave() })
    const onWindowSave = () => { void handleSave() }
    window.addEventListener('lexicon:save-document', onWindowSave)
    return () => {
      unsubscribe?.()
      window.removeEventListener('lexicon:save-document', onWindowSave)
    }
  }, [handleSave])

  // Main process asks us to save all dirty documents before the app closes.
  // Saving a background tab requires activating it first so the store's active
  // document (and its save path) match the tab being saved.
  useEffect(() => {
    const unsubscribe = window.wordapp?.on('app-save-before-close', async (requestId: unknown) => {
      let allSaved = true
      for (let i = 0; i < 25; i++) {
        const dirty = useAppStore.getState().docTabs.filter((t) => t.isDirty)
        if (dirty.length === 0) break
        const target = dirty[0]
        if (useAppStore.getState().activeTabId !== target.id) {
          useAppStore.getState().switchDocTab(target.id)
          await new Promise((r) => setTimeout(r, 60))
        }
        const ok = await handleSave()
        if (!ok) { allSaved = false; break }
      }
      const stillDirty = useAppStore.getState().docTabs.some((t) => t.isDirty)
      window.wordapp?.window?.reportSaveBeforeClose?.(String(requestId), allSaved && !stillDirty)
    })
    return () => unsubscribe?.()
  }, [handleSave])

  // Command palette: insert footnote at the current selection
  useEffect(() => {
    const onInsertFootnote = () => { editor?.commands.insertFootnote() }
    window.addEventListener('lexicon:insert-footnote', onInsertFootnote)
    return () => window.removeEventListener('lexicon:insert-footnote', onInsertFootnote)
  }, [editor])

  const collabCursors = useAppStore((s) => s.collabCursors)
  const splitViewOpen = useAppStore((s) => s.splitViewOpen)
  const splitViewRightTabId = useAppStore((s) => s.splitViewRightTabId)
  // Subscribe to structural tab metadata only. docTabs content/model entries
  // change on every keystroke; subscribing to the array re-rendered the whole
  // panel per keystroke. Full records are read imperatively at render time and
  // stay correct because any structural change flips this key.
  useAppStore((s) => s.docTabs.map((t) => `${t.id}${t.title}${t.isDirty}${t.type ?? ''}${t.parentFilePath ?? ''}`).join(''))
  // The split-view right pane shows another tab's content — subscribe to just
  // that string so its updates re-render without pulling in the active tab's
  // per-keystroke content churn.
  const rightTabContent = useAppStore((s) => s.docTabs.find((t) => t.id === s.splitViewRightTabId)?.content ?? null)
  const setSplitViewRightTab = useAppStore((s) => s.setSplitViewRightTab)
  const focusMode = useAppStore((s) => s.focusMode)

  const pageCount = measuredPageCount

  const docTabs = useAppStore.getState().docTabs
  // Get the right pane tab content
  const rightTab = docTabs.find((t) => t.id === splitViewRightTabId)

  // Live assistant streaming into the document
  useDocumentStream(editor)

  return (
    <div className="editor-panel">
      {!focusMode && <Toolbar editor={editor} onOpen={handleOpen} onNew={handleNew} onSave={handleSave} />}
      {!focusMode && <TabBar />}
      {hasPending && <DiffOverlay />}
      <FindReplaceBar editor={editor} />
      <div className={`editor-content${hasPending ? ' editor-content-dimmed' : ''}`} style={{ position: 'relative' }}>
        {/* Inline diff overlay (covers editor when active) */}
        {inlineDiffOpen && <InlineDiffOverlay />}

        <div className="editor-body">
        <div className="editor-scroll">
        {splitViewOpen ? (
          <div className="split-view-container">
            {/* Left editor pane */}
            <div className="split-pane">
              <div style={{ margin: `${documentMarginTop}px ${documentMarginRight}px ${documentMarginBottom}px ${documentMarginLeft}px`, flex: 1, overflow: 'auto' }}>
                <EditorContent editor={editor} />
              </div>
            </div>
            {/* Divider */}
            <div className="split-divider" />
            {/* Right preview pane */}
            <div className="split-pane">
              <div style={{ padding: '8px 12px', backgroundColor: 'var(--bg-secondary)', borderBottom: '1px solid var(--border)', display: 'flex', alignItems: 'center', gap: '8px', fontSize: '12px' }}>
                <label style={{ color: 'var(--text-secondary)' }}>View:</label>
                <select 
                  value={splitViewRightTabId || ''} 
                  onChange={(e) => setSplitViewRightTab(e.target.value || null)}
                  style={{
                    padding: '4px 8px',
                    fontSize: '12px',
                    borderRadius: 0.5,
                    border: '1px solid var(--border)',
                    backgroundColor: 'var(--bg-surface)',
                    color: 'var(--text-primary)',
                    cursor: 'pointer',
                    flex: 1
                  }}
                >
                  <option value="">-- Select a document --</option>
                  {docTabs.map((tab) => (
                    <option key={tab.id} value={tab.id}>
                      {tab.title} {tab.isDirty ? '●' : ''}
                    </option>
                  ))}
                </select>
              </div>
              {rightTab && (
                <div style={{ margin: `${documentMarginTop}px ${documentMarginRight}px ${documentMarginBottom}px ${documentMarginLeft}px`, flex: 1, overflow: 'auto' }}>
                  <div className="tiptap" dangerouslySetInnerHTML={{ __html: DOMPurify.sanitize(rightTabContent || '<p></p>') }} style={{ pointerEvents: 'none' }} />
                </div>
              )}
            </div>
          </div>
        ) : (
          <>
            <div className="editor-document-wrapper">
              <EditorContent editor={editor} />
            </div>
            {collabCursors.length > 0 && editor && (
              <CollabCursorOverlay editor={editor} cursors={collabCursors} />
            )}
          </>
        )}
        <FootnotesSection editor={editor} />
        </div>
        <NativeCommentRail
          editor={editor ?? null}
          activeId={nativeActiveCommentId}
          hoveredId={nativeBubble && !nativeBubble.pinned ? nativeBubble.commentId : null}
          onSelect={handleNativeCommentSelect}
        />
        </div>
        {nativeBubbleComment && nativeBubble && (
          <div
            onMouseEnter={() => { if (nativeBubbleTimerRef.current) { clearTimeout(nativeBubbleTimerRef.current); nativeBubbleTimerRef.current = null } }}
            onMouseLeave={() => setNativeBubble((current) => (current && !current.pinned ? null : current))}
          >
            <NativeCommentBubble
              comment={nativeBubbleComment}
              anchorRect={nativeBubble.rect}
              active={nativeBubble.pinned}
              onOpen={(commentId) => {
                setNativeBubble({ commentId, rect: nativeBubble.rect, pinned: true })
                handleNativeCommentSelect(commentId)
              }}
              onClose={() => setNativeBubble(null)}
            />
          </div>
        )}

        {/* Track changes panel (bottom of editor) */}
        {trackChangesOn && <TrackChangesPanel />}
      <EditorContextMenu
        editor={editor!}
        position={contextMenuPos}
        selectedText={contextMenuText}
        spellContext={spellContext}
        onApplySuggestion={handleApplySuggestion}
        onAddToDictionary={handleAddMisspellingToDictionary}
        onClose={() => setContextMenuPos(null)}
      />
      </div>
      {!focusMode && <div className="editor-footer">
        <span className="editor-footer-left">
          {isDirty ? <span style={{ color: 'var(--ui-warning)', flexShrink: 0 }}>●</span> : null}
          <span className="editor-footer-title" title={documentTitle}>{documentTitle}</span>
          {currentVersion && <span className="editor-footer-version">v{currentVersion}</span>}
        </span>
        <span className="editor-footer-center">
          {(() => {
            const hasStoryboard = docTabs.some(t => t.type === 'storyboard' && t.parentFilePath === (currentFilePath || 'Untitled'))
            return (
              <button
                className="footer-chip"
                data-active={hasStoryboard}
                onClick={() => openStoryboardPopup(currentFilePath)}
                title={currentFilePath ? (hasStoryboard ? 'Open storyboard' : 'Create storyboard') : 'Create storyboard for this document'}
              >
                Storyboard
              </button>
            )
          })()}
          {(() => {
            return (
              <button
                className="footer-chip"
                onClick={() => openMemoryPopup(currentFilePath)}
                title="View agent memory for this document"
              >
                Memory
              </button>
            )
          })()}
          <span className="editor-footer-counts">
            {wordCount} words · {charCount} chars · {pageCount} page{pageCount !== 1 ? 's' : ''}
          </span>
          {pageLayoutLimitations.length > 0 && (
            <span
              role="status"
              className="editor-footer-limit"
              title={`Editing layout limits: ${pageLayoutLimitations.join(', ')}. Print Preview uses the source-owned print layout.`}
            >
              Editing layout limited; check Print Preview
            </span>
          )}
        </span>
        <span className="editor-footer-right">
          {saveStatus !== 'idle' && (
            <span
              role="status"
              aria-live="polite"
              className="editor-footer-status"
              title={saveError ?? undefined}
              style={{
                color: saveStatus === 'error'
                  ? 'var(--ui-danger)'
                  : saveStatus === 'saving' || saveStatus === 'dirty'
                    ? 'var(--ui-text-secondary)'
                    : 'var(--ui-text-muted)'
              }}
            >
              {saveStatus === 'dirty' && 'Unsaved changes'}
              {saveStatus === 'saving' && 'Saving…'}
              {saveStatus === 'saved' && 'Saved locally'}
              {saveStatus === 'error' && 'Save failed'}
              {saveStatus === 'error' && (
                <button
                  onClick={handleSave}
                  style={{
                    background: 'none',
                    border: 'none',
                    padding: 0,
                    marginLeft: 6,
                    color: 'var(--ui-danger)',
                    fontFamily: 'inherit',
                    fontSize: 'inherit',
                    cursor: 'pointer',
                    textDecoration: 'underline'
                  }}
                >
                  Retry
                </button>
              )}
            </span>
          )}
          {saveStatus !== 'idle' && (currentFilePath || currentBranch) && (
            <span className="editor-footer-sep">·</span>
          )}
          {currentFilePath && (
            <>
              <span className="editor-footer-path" title={currentFilePath}>{currentFilePath}</span>
              <span className="editor-footer-sep">·</span>
            </>
          )}
          <span className="editor-footer-branch">⎇ {currentBranch}</span>
        </span>
      </div>}
      </div>
    )
  }

export const EditorPanel = React.memo(EditorPanelImpl)
EditorPanel.displayName = 'EditorPanel'
