/// <reference path="../window.d.ts" />
import React, { useEffect, useState, useRef, type FC } from 'react'
import { Box, Paper, Typography, IconButton, TextField, Button, Chip, Tabs, Tab, List, ListItem, ListItemText, Divider, Tooltip, Select, MenuItem, Menu, FormControl, Switch, FormControlLabel, CircularProgress, Dialog, DialogTitle, DialogContent, DialogActions, Avatar, Fab, Card, CardContent, CardActions, Alert } from '@mui/material'
import CloseIcon from '@mui/icons-material/Close'
import { MarkdownRenderer } from './MarkdownRenderer'
import { normalizeAgentContent } from '../utils/agent-content'
import { getProvider } from '../../shared/providers'
import SendIcon from '@mui/icons-material/Send'
import DeleteIcon from '@mui/icons-material/Delete'
import AddIcon from '@mui/icons-material/Add'
import GroupWorkIcon from '@mui/icons-material/GroupWork'
import PersonIcon from '@mui/icons-material/Person'
import AutoAwesomeIcon from '@mui/icons-material/AutoAwesome'
import TranslateIcon from '@mui/icons-material/Translate'
import SummarizeIcon from '@mui/icons-material/Summarize'
import SpellcheckIcon from '@mui/icons-material/Spellcheck'
import StopIcon from '@mui/icons-material/Stop'
import ScheduleIcon from '@mui/icons-material/Schedule'
import MicIcon from '@mui/icons-material/Mic'
import MicOffIcon from '@mui/icons-material/MicOff'
import ContentCopyIcon from '@mui/icons-material/ContentCopy'
import KeyboardArrowDownIcon from '@mui/icons-material/KeyboardArrowDown'
import { useAppStore, type AgentEditorOperation } from '../store/app-store'
import { requestStandaloneCompletion } from '../utils/standalone-completion'
import { requestChatStream, acceptsChatEvent, finishChatRequest, currentChatRequestId } from '../utils/chat-request'
import { formatTime, validateInput, throwIfIpcError } from '../utils'
import { captureSessionScope, assertSessionScope, isSessionScopeCurrent, refreshDocumentSessions, loadDocumentSession } from '../utils/agent-session-scope'
import { createTokenBatcher, type TokenBatcher } from '../utils/token-batcher'
import type { AgentSession, AgentProfile, AgentMultiRunResult, AgentTask } from '../types'
import { TaskGraphPanel } from './TaskGraphPanel'
import { MemoryPanel } from './MemoryPanel'

type TabVal = 'chat' | 'sessions' | 'multi' | 'tools' | 'memory'

// ─── Typing indicator dots ───
const TypingDots: FC = () => (
  <Box sx={{ display: 'flex', gap: 0.5, py: 0.5 }}>
    {[0, 1, 2].map(i => (
      <Box key={i} sx={{
        width: 6, height: 6, borderRadius: '50%', bgcolor: 'primary.main',
        animation: 'typingBounce 1.4s ease-in-out infinite',
        animationDelay: `${i * 0.2}s`,
        '@keyframes typingBounce': { '0%, 80%, 100%': { opacity: 0.3, transform: 'scale(0.8)' }, '40%': { opacity: 1, transform: 'scale(1)' } }
      }} />
    ))}
  </Box>
)

// ─── Relative time formatter ───
function relativeTime(ts: number): string {
  const diff = Date.now() - ts
  const mins = Math.floor(diff / 60000)
  if (mins < 1) return 'just now'
  if (mins < 60) return `${mins}m ago`
  const hours = Math.floor(mins / 60)
  if (hours < 24) return `${hours}h ago`
  const days = Math.floor(hours / 24)
  return `${days}d ago`
}

// ─── Date separator ───
function dateLabel(ts: number): string {
  const d = new Date(ts)
  const now = new Date()
  if (d.toDateString() === now.toDateString()) return 'Today'
  const yesterday = new Date(now)
  yesterday.setDate(yesterday.getDate() - 1)
  if (d.toDateString() === yesterday.toDateString()) return 'Yesterday'
  return d.toLocaleDateString('en-US', { month: 'short', day: 'numeric' })
}

/** Short chat note shown when a streamed reply went into the document instead. */
function documentCompletionMessage(): string {
  const text = useAppStore.getState().documentStreamContent.trim()
  const words = text ? text.split(/\s+/).filter(Boolean).length : 0
  if (words === 0) return 'Done writing to the document.'
  return `Wrote ${words} word${words === 1 ? '' : 's'} to the document.`
}

export const AgentWorkspacePanel: FC<{ embedded?: boolean }> = ({ embedded = false }) => {
  // P1-P3: Selective subscriptions via individual selectors (avoids full-store re-renders)
  const chatSidebarOpen = useAppStore(s => s.chatSidebarOpen)
  const chatMessages = useAppStore(s => s.chatMessages)
  const chatLoading = useAppStore(s => s.chatLoading)
  const chatStreamingId = useAppStore(s => s.chatStreamingId)
  const addChatMessage = useAppStore(s => s.addChatMessage)
  const setChatLoading = useAppStore(s => s.setChatLoading)
  const setChatStreamingId = useAppStore(s => s.setChatStreamingId)
  const appendChatStreamToken = useAppStore(s => s.appendChatStreamToken)
  const finalizeStreamingMessage = useAppStore(s => s.finalizeStreamingMessage)
  const addChatErrorMessage = useAppStore(s => s.addChatErrorMessage)
  const agentStreamToDocument = useAppStore(s => s.agentStreamToDocument)
  const startDocumentStream = useAppStore(s => s.startDocumentStream)
  const appendDocumentStreamToken = useAppStore(s => s.appendDocumentStreamToken)
  const finishDocumentStream = useAppStore(s => s.finishDocumentStream)
  const agentProviderId = useAppStore(s => s.agentConfig.providerId)
  const agentModel = useAppStore(s => s.agentConfig.smartModel || s.agentConfig.model)
  const providerName = agentProviderId ? (getProvider(agentProviderId)?.name || agentProviderId) : ''
  const providerModelLabel = [providerName, agentModel].filter(Boolean).join(' · ')
  const documentContent = useAppStore(s => s.documentContent)
  const currentBranch = useAppStore(s => s.currentBranch)
  const currentFilePath = useAppStore(s => s.currentFilePath)
  const agentStatus = useAppStore(s => s.agentStatus)
  const setAgentStatus = useAppStore(s => s.setAgentStatus)
  const pendingAgentReviews = useAppStore(s => s.pendingAgentReviews)
  const acceptAgentReview = useAppStore(s => s.acceptAgentReview)
  const rejectAgentReview = useAppStore(s => s.rejectAgentReview)
  const acceptAllAgentReviews = useAppStore(s => s.acceptAllAgentReviews)
  const backgroundTasks = useAppStore(s => s.backgroundTasks)
  const addBackgroundTask = useAppStore(s => s.addBackgroundTask)
  const updateBackgroundTask = useAppStore(s => s.updateBackgroundTask)
  const activeDocumentId = useAppStore(s => s.getActiveDocumentId())
  const agentSessions = useAppStore(s => s.agentSessions)
  const agentActiveSessionId = useAppStore(s => s.agentActiveSessionId)
  const agentProfiles = useAppStore(s => s.agentProfiles)
  const multiAgentMode = useAppStore(s => s.multiAgentMode)
  const multiAgentActiveNames = useAppStore(s => s.multiAgentActiveNames)
  const multiAgentResults = useAppStore(s => s.multiAgentResults)
  const setAgentActiveSessionId = useAppStore(s => s.setAgentActiveSessionId)
  const setAgentProfiles = useAppStore(s => s.setAgentProfiles)
  const setMultiAgentMode = useAppStore(s => s.setMultiAgentMode)
  const setMultiAgentActiveNames = useAppStore(s => s.setMultiAgentActiveNames)
  const setMultiAgentResults = useAppStore(s => s.setMultiAgentResults)
  const orchestrationMode = useAppStore(s => s.orchestrationMode)
  const activeTaskGraph = useAppStore(s => s.activeTaskGraph)
  const activeGraphId = useAppStore(s => s.activeGraphId)
  const setActiveTaskGraph = useAppStore(s => s.setActiveTaskGraph)
  const setActiveGraphId = useAppStore(s => s.setActiveGraphId)
  const setOrchestrationMode = useAppStore(s => s.setOrchestrationMode)
  const updateTaskInGraph = useAppStore(s => s.updateTaskInGraph)
  const setChatSidebarOpen = useAppStore(s => s.setChatSidebarOpen)
  const addToast = useAppStore(s => s.addToast)

  const [tab, setTab] = useState<TabVal>('chat')
  const [input, setInput] = useState('')
  const [selectedAgents, setSelectedAgents] = useState<string[]>(multiAgentActiveNames)
  const [summaryStyle, setSummaryStyle] = useState('executive')
  const [translateLang, setTranslateLang] = useState('Spanish')
  const messagesEndRef = useRef<HTMLDivElement>(null)
  const stickToBottomRef = useRef(true)
  const chatBatcherRef = useRef<TokenBatcher | null>(null)
  const messagesContainerRef = useRef<HTMLDivElement>(null)
  const [ctxMenu, setCtxMenu] = useState<{ x: number; y: number; msgId: string; content: string } | null>(null)
  const [listening, setListening] = useState(false)
  const recognitionRef = useRef<any>(null)
  const [pendingApproval, setPendingApproval] = useState<{ toolName: string; args: Record<string, unknown>; category: string; runId: string; approvalId: string; documentId: string } | null>(null)
  const pendingApprovalRef = useRef<typeof pendingApproval>(null)
  const approvalDocumentId = useAppStore(s => s.getActiveDocumentId())
  const confirmApproval = (approved: boolean) => {
    const pending = pendingApprovalRef.current
    pendingApprovalRef.current = null
    setPendingApproval(null)
    if (pending) void window.wordapp?.agent.confirmToolApproval(
      approved && pending.documentId === useAppStore.getState().getActiveDocumentId(), pending
    ).catch((error) => addToast('error', `Approval failed: ${(error as Error).message}`))
  }
  useEffect(() => {
    if (pendingApprovalRef.current && pendingApprovalRef.current.documentId !== approvalDocumentId) confirmApproval(false)
  }, [approvalDocumentId])
  const [hoveredMsgId, setHoveredMsgId] = useState<string | null>(null)
  const [showScrollBtn, setShowScrollBtn] = useState(false)

  // Init speech recognition
  const startListening = () => {
    const SpeechRecognition = (window as any).SpeechRecognition || (window as any).webkitSpeechRecognition
    if (!SpeechRecognition) { addToast('warning', 'Speech recognition not available'); return }
    const rec = new SpeechRecognition()
    rec.continuous = false; rec.interimResults = false; rec.lang = 'en-US'
    rec.onresult = (e: any) => { setInput((prev) => prev + e.results[0][0].transcript); setListening(false) }
    rec.onerror = () => { setListening(false); addToast('error', 'Speech recognition failed') }
    rec.onend = () => setListening(false)
    recognitionRef.current = rec
    rec.start(); setListening(true)
  }

  const stopListening = () => { recognitionRef.current?.stop(); setListening(false) }

  const handleMessageContext = (e: React.MouseEvent, msgId: string, content: string) => {
    e.preventDefault(); setCtxMenu({ x: e.clientX, y: e.clientY, msgId, content })
  }

  const handleCopyMessage = (content: string) => {
    navigator.clipboard.writeText(content).catch(() => {})
    addToast('success', 'Copied to clipboard'); setCtxMenu(null)
  }

  const handleInsertMessage = (content: string) => {
    useAppStore.getState().enqueueEditorOperations([{ type: 'insert', content, position: 'cursor' }])
    addToast('success', 'Inserted into document'); setCtxMenu(null)
  }

  const handleRetryMessage = (msgId: string) => {
    setCtxMenu(null)
    const msgIndex = chatMessages.findIndex(m => m.id === msgId)
    if (msgIndex > 0) {
      const prevMsg = chatMessages[msgIndex - 1]
      if (prevMsg.role === 'user') setInput(prevMsg.content)
    }
  }

  const handleDeleteMessage = (msgId: string) => {
    setCtxMenu(null)
    // Remove from local state via store
    const state = useAppStore.getState()
    const filtered = state.chatMessages.filter(m => m.id !== msgId)
    // Rebuild chat messages — use clear + re-add pattern
    state.clearChat()
    filtered.forEach(m => state.addChatMessage(m))
  }

  // Scroll detection: the pin is driven by the user's actual scroll position,
  // so content growth after the fact cannot un-follow a bottom-pinned reader.
  useEffect(() => {
    const container = messagesContainerRef.current
    if (!container) return
    const check = () => {
      const { scrollTop, scrollHeight, clientHeight } = container
      const atBottom = scrollHeight - scrollTop - clientHeight <= 80
      stickToBottomRef.current = atBottom
      setShowScrollBtn(scrollHeight - scrollTop - clientHeight > 100)
    }
    container.addEventListener('scroll', check, { passive: true })
    return () => container.removeEventListener('scroll', check)
  }, [])

  const scrollToBottom = () => {
    stickToBottomRef.current = true
    messagesEndRef.current?.scrollIntoView({ behavior: 'smooth' })
  }

  // Refresh on identity changes, not merely when the workspace first mounts.
  useEffect(() => {
    const scope = captureSessionScope()
    setInput('')
    refreshDocumentSessions().catch(err => {
      if (isSessionScopeCurrent(scope)) addToast('warning', `Failed to load sessions: ${(err as Error).message}`)
    })
  }, [activeDocumentId])

  // Global profiles/config are not document sessions.
  useEffect(() => {
    window.wordapp?.agent.profiles().then((profiles: AgentProfile[] | undefined) => {
      if (profiles) setAgentProfiles(profiles as AgentProfile[])
    }).catch((err: unknown) => addToast('warning', `Failed to load agent profiles: ${(err as Error).message}`))
    // Sync the configured provider/model from main so the composer can label it
    // (the settings panel normally does this, but it may never be opened).
    window.wordapp?.agent.getConfig?.().then((config) => {
      if (config) useAppStore.getState().setAgentConfig(config)
    }).catch(() => { /* label is best-effort */ })
  }, [])

  // ─── Stream event listeners ───
  useEffect(() => {
    // Per-token store appends re-render the whole panel and re-parse the
    // streaming markdown per chunk — quadratic on long replies (the freeze).
    // Tokens are batched into periodic appends and flushed on completion.
    // The batcher binds tokens to the streaming id at push time; the apply
    // guard drops any batch that outlives its message (finalize/stop/switch).
    const batcher = createTokenBatcher((key, batch) => {
      const [requestId, id] = key.split(':')
      if (requestId !== currentChatRequestId()) return
      const state = useAppStore.getState()
      if (state.chatStreamingId === id && !state.documentStreamActive) {
        state.appendChatStreamToken(id, batch)
      }
    })
    chatBatcherRef.current = batcher

    const unsubToken = window.wordapp?.on('agent-stream-token', (data: { token: string; isFollowUp?: boolean }) => {
      if (!acceptsChatEvent(data)) return
      const state = useAppStore.getState()
      if (state.documentStreamActive) {
        // Document mode: the reply belongs in the editor, not the chat bubble.
        state.appendDocumentStreamToken(data.token)
      } else if (state.chatStreamingId) {
        batcher.push(`${currentChatRequestId()}:${state.chatStreamingId}`, data.token)
      }
    })
    const unsubDone = window.wordapp?.on('agent-stream-done', (data: { fullContent: string; toolCalls: unknown[] }) => {
      if (!acceptsChatEvent(data)) return
      // Apply any tokens still queued behind the timer before finalizing.
      batcher.flush()
      finishChatRequest()
      const state = useAppStore.getState()
      if (state.documentStreamActive) {
        // Chat shows a short completion note; the content itself is in the document.
        if (state.chatStreamingId) state.finalizeStreamingMessage(state.chatStreamingId, documentCompletionMessage())
        state.finishDocumentStream()
      } else if (state.chatStreamingId) {
        // Empty fullContent must not wipe the streamed bubble text (finalize keeps existing content when undefined)
        state.finalizeStreamingMessage(state.chatStreamingId, data.fullContent || undefined)
      }
      state.setChatLoading(false); state.setAgentStatus('')
      // The main process may have auto-created/updated this document's session
      // while recording the turn — keep the Sessions tab in sync.
      refreshDocumentSessions().catch(() => {})
    })
    const unsubError = window.wordapp?.on('agent-stream-error', (data: { error: string }) => {
      if (!acceptsChatEvent(data)) return
      batcher.flush()
      finishChatRequest()
      const state = useAppStore.getState()
      state.addChatErrorMessage(data.error); state.setChatLoading(false); state.setAgentStatus('')
      if (state.documentStreamActive) state.finishDocumentStream()
    })
    const unsubToolResults = window.wordapp?.on('agent-tool-results', (data: unknown) => {
      if (!acceptsChatEvent(data)) return
      useAppStore.getState().setAgentStatus('Editing document...')
    })
    const unsubChainTurn = window.wordapp?.on('agent-chain-turn', (data: { turn: number; maxTurns: number }) => {
      if (!acceptsChatEvent(data)) return
      // maxTurns is a safety cap, not a planned total — showing "x/5" implies a
      // fixed-length plan, so only the current tool step is displayed
      useAppStore.getState().setAgentStatus(`Working... (tool step ${data.turn})`)
    })
    const cancelledRequests = new Set<string>()
    const unsubToolApply = window.wordapp?.on('agent-tool-apply', async (data: { tool: string; args: Record<string, unknown>; documentId?: string; baseContent?: string; requestId?: string; chatRequestId?: string; expiresAt?: number; source?: string }) => {
      if (data.chatRequestId && !acceptsChatEvent(data)) {
        if (data.requestId) void window.wordapp.agent.editReceipt(data.requestId, { status: 'stale' })
        return
      }
      const state = useAppStore.getState()
      const args = data.args || {}

      // §B/D8: never apply an edit proposed for a different document (stale run
      // or tab switch). The document is part of the agent's originating scope.
      if (data.documentId && useAppStore.getState().getActiveDocumentId() !== data.documentId) {
        if (data.requestId) window.wordapp?.agent.editReceipt(data.requestId, { status: 'stale' })
        useAppStore.getState().addToast('warning', 'Ignored a stale agent edit for a different document')
        return
      }
      // Models often emit Markdown despite the tools' format contract, and
      // TipTap renders raw markdown literally. Normalize to HTML before queueing.
      const normalizeContent = (content: string): Promise<string> =>
        normalizeAgentContent(
          content,
          (markdown) => window.wordapp?.markdown.toHtml(markdown) ?? Promise.resolve('')
        )

      // Auto-apply threshold: 0 = always review, 100 = never review.
      // In between, edits auto-apply when their size score clears the threshold
      // (~20 chars of change per threshold point, so 50 auto-applies edits up to ~1000 chars).
      const threshold = data.source === 'live-mcp' ? 0 : state.agentAutoApplyThreshold
      const changeMagnitude = (op: AgentEditorOperation): number => {
        const chars = (op.content?.length ?? 0) + (op.search?.length ?? 0) + (op.replace?.length ?? 0)
        return Math.min(100, Math.ceil(chars / 20))
      }
      const operations: AgentEditorOperation[] = []
      const queueChange = (op: AgentEditorOperation) => operations.push(op)

      try {
      switch (data.tool) {
        case 'document_replace':
          queueChange({ type: 'replace', search: args.search as string, replace: args.replace as string, replaceAll: args.replaceAll as boolean | undefined, useRegex: args.useRegex === true })
          break
        case 'document_insert':
          queueChange({ type: 'insert', content: await normalizeContent(args.content as string), position: (args.position as 'end' | 'start' | 'cursor') || 'cursor' })
          break
        case 'document_insert_after_element':
          queueChange({ type: 'insert', content: await normalizeContent(args.content as string), afterElement: args.searchText as string })
          break
        case 'document_insert_multiple_locations': {
          const insertions = (args.insertions as Array<{ position?: 'end' | 'start' | 'cursor'; content?: string; afterElement?: string }>) || []
          for (const ins of insertions) {
            if (!ins?.content) continue
            queueChange({ type: 'insert', content: await normalizeContent(ins.content), position: ins.position || 'end', afterElement: ins.afterElement })
          }
          break
        }
        case 'document_batch_replace': {
          const replacements = (args.replacements as Array<{ search?: string; replace?: string }>) || []
          replacements.forEach((r) => {
            if (!r?.search || r.replace === undefined) return
            queueChange({ type: 'replace', search: r.search, replace: r.replace, replaceAll: true, useRegex: args.useRegex === true })
          })
          break
        }
        case 'document_delete': {
          const occurrence = args.occurrence as number | undefined
          queueChange({ type: 'replace', search: args.search as string, replace: '', replaceAll: occurrence === 0, occurrence })
          break
        }
        case 'document_create_list': {
          const items = (args.items as string[]) || []
          const tag = args.type === 'ordered' ? 'ol' : 'ul'
          const escape = (s: string) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
          const html = `<${tag}>${items.map((i) => `<li>${escape(i)}</li>`).join('')}</${tag}>`
          queueChange({ type: 'insert', content: html, position: (args.position as 'end' | 'start') || 'end' })
          break
        }
        case 'document_format': {
          // Map the flat format-type string onto the structured format object
          const formatType = args.type as string
          const format: NonNullable<AgentEditorOperation['format']> = {}
          if (formatType === 'bold') format.bold = true
          else if (formatType === 'italic') format.italic = true
          else if (formatType === 'underline') format.underline = true
          else if (formatType?.startsWith('heading')) format.heading = Number(formatType.replace('heading', '')) || 1
          else if (formatType === 'bulletList') format.list = 'bullet'
          else if (formatType === 'orderedList') format.list = 'ordered'
          queueChange({ type: 'format', search: args.selection as string | undefined, format })
          break
        }
        case 'document_find_and_format':
          queueChange({
            type: 'format',
            search: args.search as string,
            occurrence: args.occurrence as number | undefined,
            format: args.format as AgentEditorOperation['format']
          })
          break
        case 'edit_tiptap_document':
          queueChange({ type: 'structured', tiptapOps: args.ops as import('../../shared/tiptap-tool-types').TiptapOp[], content: JSON.stringify(args.ops) })
          break
        default:
          throw new Error(`Unsupported document tool: ${data.tool}`)
      }
      const current = useAppStore.getState()
      if (data.requestId && cancelledRequests.has(data.requestId)) return
      if (!data.documentId || current.getActiveDocumentId() !== data.documentId ||
          (data.chatRequestId !== undefined && !acceptsChatEvent(data)) ||
          (data.baseContent !== undefined && (current.editor?.getHTML() ?? current.documentContent) !== data.baseContent)) {
        if (data.requestId) window.wordapp?.agent.editReceipt(data.requestId, { status: 'stale' })
        return
      }
      if (!operations.length) throw new Error('Tool produced no document operations')
      const operation: AgentEditorOperation = {
        ...(operations.length === 1 ? operations[0] : { type: 'batch' as const, operations, content: JSON.stringify(operations) }),
        documentId: data.documentId, baseContent: data.baseContent, requestId: data.requestId, expiresAt: data.expiresAt
      }
      // Structured and compound edits always use the existing review queue.
      if (operation.type !== 'structured' && operation.type !== 'batch' &&
          (threshold >= 100 || (threshold > 0 && changeMagnitude(operation) <= threshold))) {
        current.enqueueEditorOperations([operation])
      } else {
        current.addAgentReview(operation)
      }
      } catch (error) {
        if (data.requestId) window.wordapp?.agent.editReceipt(data.requestId, { status: 'failed', error: (error as Error).message })
        useAppStore.getState().addToast('error', `Document edit failed: ${(error as Error).message}`)
      }
    })
    const unsubCancelled = window.wordapp?.on('agent-edit-cancelled', (data: { requestId: string }) => {
      cancelledRequests.add(data.requestId)
      useAppStore.setState((state) => ({
        pendingAgentReviews: state.pendingAgentReviews.filter((review) => review.requestId !== data.requestId),
        pendingEditorOperations: state.pendingEditorOperations.filter((op) => op.requestId !== data.requestId)
      }))
    })
    return () => { chatBatcherRef.current = null; batcher.flush(); unsubToken?.(); unsubDone?.(); unsubError?.(); unsubToolApply?.(); unsubToolResults?.(); unsubChainTurn?.(); unsubCancelled?.() }
  }, [])

  useEffect(() => {
    const unsub = window.wordapp?.on('agent:tool-approval-request', (data: NonNullable<typeof pendingApproval>) => {
      if (!data.runId || !data.approvalId || !data.documentId) return
      confirmApproval(false)
      if (data.documentId !== useAppStore.getState().getActiveDocumentId()) {
        void window.wordapp?.agent.confirmToolApproval(false, data).catch((error) => addToast('error', `Approval denial failed: ${(error as Error).message}`))
        return
      }
      pendingApprovalRef.current = data
      setPendingApproval(data)
    })
    const closed = window.wordapp?.on('agent:tool-approval-closed', (data: { runId: string; approvalId: string }) => {
      const pending = pendingApprovalRef.current
      if (pending?.runId === data.runId && pending.approvalId === data.approvalId) {
        pendingApprovalRef.current = null
        setPendingApproval(null)
      }
    })
    return () => { unsub?.(); closed?.(); confirmApproval(false) }
  }, [])

  // Task graph live updates
  useEffect(() => {
    const unsubGraphCreated = window.wordapp?.on('agent-task-graph-created', (data: { graphId: string; tasks: AgentTask[]; documentId?: string }) => {
      if (data.documentId !== useAppStore.getState().getActiveDocumentId()) return
      setActiveGraphId(data.graphId)
      setActiveTaskGraph(data.tasks)
    })
    const unsubTaskUpdated = window.wordapp?.on('agent-task-updated', (data: { graphId: string; task: AgentTask; documentId?: string }) => {
      if (data.documentId !== useAppStore.getState().getActiveDocumentId() || data.graphId !== useAppStore.getState().activeGraphId) return
      updateTaskInGraph(data.task)
    })
    return () => { unsubGraphCreated?.(); unsubTaskUpdated?.() }
  }, [])

  // Switching tabs remounts the chat messages without changing their data.
  // Treat returning to chat as a fresh request to follow the latest reply.
  useEffect(() => {
    if (tab !== 'chat') return
    stickToBottomRef.current = true
    setShowScrollBtn(false)
    messagesEndRef.current?.scrollIntoView({ behavior: 'auto' })
  }, [tab])

  // Auto-scroll only while the user is pinned to the bottom (see the scroll
  // listener); scrolling up to read during a stream is never yanked back, and
  // the FAB offers a manual jump down.
  useEffect(() => {
    if (stickToBottomRef.current) {
      messagesEndRef.current?.scrollIntoView({ behavior: 'auto' })
    }
  }, [chatMessages, multiAgentResults])

  // ─── Handlers (same as before) ───
  const handleSend = async () => {
    if (!validateInput(input) || chatLoading) return
    const sessionScope = captureSessionScope()
    const { documentContent, currentBranch, currentFilePath, chatMessages } = useAppStore.getState()
    stickToBottomRef.current = true // sending implies the user wants to follow the reply
    const userMsg = input.trim(); setInput('')
    addChatMessage({ id: crypto.randomUUID(), role: 'user' as const, content: userMsg, timestamp: Date.now() })
    // Auto-create a session for this document on first chat so the turn is
    // retained (the main process also records completed turns to the session).
    let activeSessionId = useAppStore.getState().agentActiveSessionId
    try {
    if (!activeSessionId) {
      const docId = sessionScope.documentId
      const session = throwIfIpcError(await window.wordapp?.agent.sessionGetOrCreate(docId, 'Default'))
      if (!isSessionScopeCurrent(sessionScope)) return
      if (session) {
        if (session.documentId !== docId) throw new Error('Agent session belongs to another document')
        activeSessionId = (session as AgentSession).id
        setAgentActiveSessionId(activeSessionId)
        await refreshDocumentSessions()
        if (!isSessionScopeCurrent(sessionScope)) return
      }
    }
    assertSessionScope(sessionScope)
    } catch (error) {
      if (isSessionScopeCurrent(sessionScope)) addChatErrorMessage(`Session error: ${(error as Error).message}`)
      return
    }
    if (activeSessionId) window.wordapp?.agent.sessionAddMessage(activeSessionId, 'user', userMsg).catch(() => {})
    const assistantId = crypto.randomUUID()
    addChatMessage({ id: assistantId, role: 'assistant' as const, content: '', streaming: true, timestamp: Date.now() })
    setChatStreamingId(assistantId); setChatLoading(true)
    // When enabled, assistant text is written into the document as it streams.
    if (agentStreamToDocument) startDocumentStream('cursor')
    try {
      let storyboardContent = ''
      if (currentFilePath) {
        try { const result = await window.wordapp?.storyboard.read(currentFilePath); storyboardContent = result?.content || '' } catch {}
      }
      assertSessionScope(sessionScope)
      await requestChatStream(
        [...chatMessages.map((m) => ({ role: m.role, content: m.content })), { role: 'user', content: userMsg }],
        {
          // Full content — the main process plans truncation against the shared
          // context budget (memory.md §8)
          documentContent,
          currentBranch,
          storyboardContent,
          currentFilePath,
          documentId: useAppStore.getState().getActiveDocumentId(),
          // R12: bind the run to its explicit session so a concurrent session
          // switch cannot redirect retention/projection identity.
          sessionId: activeSessionId || undefined,
          // §11: protected documents run in ephemeral mode (no persistence)
          protectedDocument: useAppStore.getState().isDocumentProtected(),
          // Fresh from the store: text just before the cursor, so the agent
          // continues writing at the cursor instead of the document end
          cursorContext: useAppStore.getState().cursorContext,
          // Tells the model to answer with content instead of document_* tools
          streamToDocument: agentStreamToDocument
        }
      )
    } catch (err) {
      if (!isSessionScopeCurrent(sessionScope)) return
      addChatErrorMessage(`Agent error: ${(err as Error).message}`); setChatLoading(false); finishDocumentStream()
    }
  }

  const handleStop = () => {
    const state = useAppStore.getState()
    // Stop consuming queued tokens immediately: the main process aborts the
    // request, but IPC events already in flight would otherwise keep rendering.
    chatBatcherRef.current?.flush()
    if (state.documentStreamActive) {
      if (state.chatStreamingId) state.finalizeStreamingMessage(state.chatStreamingId, 'Stopped writing to the document.')
      state.finishDocumentStream()
    } else if (state.chatStreamingId) {
      state.finalizeStreamingMessage(state.chatStreamingId)
    }
    state.setChatLoading(false)
    state.setAgentStatus('')
    window.wordapp?.agent.abort()
  }

  const handleMultiRun = async () => {
    if (!validateInput(input)) return
    const userMsg = input.trim(); setInput(''); setMultiAgentResults([]); setChatLoading(true)
    try {
      const docId = useAppStore.getState().getActiveDocumentId()
      const state = useAppStore.getState()
      const results = await window.wordapp?.agent.multiRun(docId, userMsg, selectedAgents, {
        documentContent: state.documentContent, currentBranch: state.currentBranch,
        currentFilePath: state.currentFilePath || undefined, protectedDocument: state.isDocumentProtected(docId)
      })
      throwIfIpcError(results)
      if (results !== undefined && !Array.isArray(results)) throw new Error('Multi-agent request returned invalid results')
      if (results && useAppStore.getState().getActiveDocumentId() === docId) setMultiAgentResults(results as AgentMultiRunResult[])
    } catch (err) { addToast('error', `Multi-agent error: ${(err as Error).message}`) }
    setChatLoading(false)
  }

  const handleOrchestrate = async () => {
    if (!validateInput(input)) return
    const userMsg = input.trim(); setInput(''); setChatLoading(true); setActiveTaskGraph([] as AgentTask[])
    try {
      const docId = useAppStore.getState().getActiveDocumentId()
      const results = await window.wordapp?.agent.orchestrate(docId, userMsg, {
        documentContent: useAppStore.getState().documentContent, currentBranch: useAppStore.getState().currentBranch,
        protectedDocument: useAppStore.getState().isDocumentProtected(docId),
        currentFilePath: useAppStore.getState().currentFilePath || undefined
      })
      throwIfIpcError(results)
      if (results !== undefined && !Array.isArray(results)) throw new Error('Orchestration returned an invalid task graph')
      if (results && useAppStore.getState().getActiveDocumentId() === docId) {
        setActiveTaskGraph(results as AgentTask[])
        const done = (results as AgentTask[]).filter(t => t.status === 'done')
        if (done.length > 0) {
          const summary = done.map(t => `**${t.agentName}** — ${t.title}:\n${t.result || '(no output)'}`).join('\n\n')
          addChatMessage({ id: crypto.randomUUID(), role: 'assistant' as const, content: summary, timestamp: Date.now() })
        }
      }
    } catch (err) { addToast('error', `Orchestration error: ${(err as Error).message}`) }
    setChatLoading(false)
  }

  const handleSummarize = async () => {
    setChatLoading(true)
    addChatMessage({ id: crypto.randomUUID(), role: 'user' as const, content: `Summarize this document (${summaryStyle} style)`, timestamp: Date.now() })
    try {
      const result = await requestStandaloneCompletion(ctx => window.wordapp.agent.summarize(documentContent, summaryStyle, 200, ctx))
      if (result) addChatMessage({ id: crypto.randomUUID(), role: 'assistant' as const, content: result as string, timestamp: Date.now() })
    } catch (err) { addToast('error', `Summarize failed: ${(err as Error).message}`) }
    setChatLoading(false)
  }

  const handleTranslate = async () => {
    const selection = window.getSelection()?.toString() || ''
    if (!selection) { addToast('warning', 'Select text to translate'); return }
    setChatLoading(true)
    addChatMessage({ id: crypto.randomUUID(), role: 'user' as const, content: `Translate selection to ${translateLang}`, timestamp: Date.now() })
    const assistantId = crypto.randomUUID()
    addChatMessage({ id: assistantId, role: 'assistant' as const, content: '', streaming: true, timestamp: Date.now() })
    setChatStreamingId(assistantId)
    try {
      await requestChatStream(
        [{ role: 'user', content: `Translate the following text to ${translateLang}. Return ONLY the translation:\n\n${selection}` }],
        {
          documentContent,
          currentBranch,
          selection,
          documentId: useAppStore.getState().getActiveDocumentId(),
          protectedDocument: useAppStore.getState().isDocumentProtected()
        }
      )
    } catch (err) { addChatErrorMessage(`Translate failed: ${(err as Error).message}`); setChatLoading(false) }
  }

  const handleOutlineGenerate = async () => {
    if (!validateInput(input)) return
    const topic = input.trim(); setInput('')
    const assistantId = crypto.randomUUID()
    addChatMessage({ id: crypto.randomUUID(), role: 'user' as const, content: `Generate outline for: ${topic}`, timestamp: Date.now() })
    addChatMessage({ id: assistantId, role: 'assistant' as const, content: '', streaming: true, timestamp: Date.now() })
    setChatStreamingId(assistantId); setChatLoading(true)
    try {
      await requestChatStream(
        [{ role: 'user', content: `Use the outline_generate tool to generate a 2-level outline for the topic: ${topic}` }],
        {
          documentContent,
          currentBranch,
          documentId: useAppStore.getState().getActiveDocumentId(),
          protectedDocument: useAppStore.getState().isDocumentProtected()
        }
      )
    } catch (err) { addChatErrorMessage(`Outline generation failed: ${(err as Error).message}`); setChatLoading(false) }
  }

  const handleProofread = async () => {
    const selection = window.getSelection()?.toString().trim() || ''
    const scope = selection ? 'selection' : 'document'
    const assistantId = crypto.randomUUID()
    addChatMessage({ id: crypto.randomUUID(), role: 'user' as const, content: scope === 'selection' ? 'Proofread the selection' : 'Proofread this document', timestamp: Date.now() })
    addChatMessage({ id: assistantId, role: 'assistant' as const, content: '', streaming: true, timestamp: Date.now() })
    setChatStreamingId(assistantId); setChatLoading(true)
    try {
      await requestChatStream(
        [{
          role: 'user',
          content: scope === 'selection'
            ? 'Proofread the current selection. Apply only the minimal necessary grammar, spelling, and punctuation corrections.'
            : 'Proofread the current document. Apply only the minimal necessary grammar, spelling, and punctuation corrections.'
        }],
        {
          documentContent,
          currentBranch,
          selection: scope === 'selection' ? selection : undefined,
          documentId: useAppStore.getState().getActiveDocumentId(),
          protectedDocument: useAppStore.getState().isDocumentProtected(),
          skill: 'proofread'
        }
      )
    } catch (err) { addChatErrorMessage(`Proofread failed: ${(err as Error).message}`); setChatLoading(false) }
  }

  const handleNewSession = async (agentName: string) => {
    const scope = captureSessionScope()
    try {
    const docId = scope.documentId
    const session = throwIfIpcError(await window.wordapp?.agent.sessionGetOrCreate(docId, agentName))
    if (!isSessionScopeCurrent(scope)) return
    if (session) {
      if (session.documentId !== docId) throw new Error('Agent session belongs to another document')
      setAgentActiveSessionId((session as AgentSession).id)
      await refreshDocumentSessions()
    }
    } catch (error) { if (isSessionScopeCurrent(scope)) addToast('error', `Failed to create session: ${(error as Error).message}`) }
  }

  const handleDeleteSession = async (sessionId: string) => {
    const scope = captureSessionScope()
    try {
    throwIfIpcError(await window.wordapp?.agent.sessionDelete(sessionId))
    if (!isSessionScopeCurrent(scope)) return
    if (agentActiveSessionId === sessionId) setAgentActiveSessionId(null)
    await refreshDocumentSessions()
    } catch (error) { if (isSessionScopeCurrent(scope)) addToast('error', `Failed to delete session: ${(error as Error).message}`) }
  }

  const handleLoadSession = async (sessionId: string) => {
    const scope = captureSessionScope()
    try { await loadDocumentSession(sessionId) }
    catch (error) { if (isSessionScopeCurrent(scope)) addToast('error', `Failed to load session: ${(error as Error).message}`) }
  }

  if (!chatSidebarOpen && !embedded) return null

  // ─── Empty state ───
  const showEmptyState = tab === 'chat' && chatMessages.length === 0 && !chatLoading

  return (
    <>
      <Paper sx={{ width: embedded ? '100%' : 360, height: embedded ? '100%' : undefined, display: 'flex', flexDirection: 'column', borderLeft: embedded ? 0 : 1, borderColor: 'divider', borderRadius: embedded ? 0 : undefined, boxShadow: embedded ? 'none' : undefined, flexShrink: embedded ? 1 : 0, minWidth: 0, '& .MuiTab-root, & .MuiChip-root, & .MuiIconButton-root, & .MuiButton-root': { borderRadius: '2px !important' } }}>
        {/* Header with tabs */}
        <Box sx={{ borderBottom: 1, borderColor: 'divider' }}>
          <Box sx={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', px: 1.5, py: 0.75 }}>
            <Box sx={{ display: 'flex', alignItems: 'center', gap: 0.5 }}>
              <AutoAwesomeIcon sx={{ fontSize: 16, color: 'primary.main' }} />
              <Typography variant="subtitle2">Agent Workspace</Typography>
              {pendingAgentReviews.length > 0 && (
                <Chip label={pendingAgentReviews.length} size="small" color="warning" sx={{ height: 20, fontSize: 12, minWidth: 18 }} />
              )}
            </Box>
            <IconButton size="small" onClick={() => setChatSidebarOpen(false)}><CloseIcon sx={{ fontSize: 14 }} /></IconButton>
          </Box>
          <Tabs value={tab} onChange={(_, v) => setTab(v)} variant="scrollable" scrollButtons="auto" sx={{ minHeight: 28, '& .MuiTabs-indicator': { display: 'none' }, '& .MuiTab-root': { minHeight: 28, px: 1.25, minWidth: 0, fontSize: 12, borderRadius: '2px !important', color: 'text.secondary', '&.Mui-selected': { bgcolor: 'var(--ui-accent-soft)', color: 'var(--ui-accent)' } } }}>
            <Tab label="Chat" value="chat" />
            <Tab label="Sessions" value="sessions" />
            <Tab icon={<GroupWorkIcon sx={{ fontSize: 14 }} />} value="multi" />
            <Tab label="Tools" value="tools" />
            <Tab label="Memory" value="memory" />
          </Tabs>
        </Box>

        <Box ref={messagesContainerRef} sx={{ flex: 1, overflow: 'auto', p: 1.5, position: 'relative' }}>
          {tab === 'chat' && (
            <>
              {agentActiveSessionId && (
                <Chip label={`Session: ${agentActiveSessionId.split(':')[1]}`} size="small" variant="outlined" onDelete={() => setAgentActiveSessionId(null)} sx={{ mb: 1, fontSize: 12, height: 18 }} />
              )}

              {/* Empty state */}
              {showEmptyState && (
                <Box sx={{ display: 'flex', flexDirection: 'column', alignItems: 'center', justifyContent: 'center', height: '100%', gap: 2, pt: 4 }}>
                  <AutoAwesomeIcon sx={{ fontSize: 48, color: 'primary.main', opacity: 0.5 }} />
                  <Typography variant="body2" color="text.secondary" sx={{ maxWidth: 260, textAlign: "center" }}>
                    Ask the AI to write, edit, summarize, or translate your document
                  </Typography>
                  <Box sx={{ display: 'flex', flexWrap: 'wrap', gap: 0.5, justifyContent: 'center' }}>
                    <Chip label="Summarize this document" size="small" onClick={() => { setTab('tools'); handleSummarize() }} sx={{ fontSize: 12 }} />
                    <Chip label="Generate outline" size="small" onClick={() => { setTab('tools'); setInput(''); setTimeout(() => setTab('tools'), 0) }} sx={{ fontSize: 12 }} />
                    <Chip label="Translate selection" size="small" onClick={() => { setTab('tools') }} sx={{ fontSize: 12 }} />
                  </Box>
                </Box>
              )}

              {/* Messages */}
              {chatMessages.map((msg, idx) => {
                const isUser = msg.role === 'user'
                const isError = msg.role === 'error'
                const prevMsg = idx > 0 ? chatMessages[idx - 1] : null
                const sameSender = prevMsg && prevMsg.role === msg.role
                const showDateSep = !prevMsg || dateLabel(msg.timestamp || Date.now()) !== dateLabel(prevMsg.timestamp || Date.now())

                return (
                  <React.Fragment key={msg.id}>
                    {showDateSep && (
                      <Box sx={{ display: 'flex', alignItems: 'center', gap: 1, my: 1.5 }}>
                        <Divider sx={{ flex: 1 }} />
                        <Typography variant="caption" color="text.disabled" sx={{ fontSize: 12, fontWeight: 600, textTransform: 'uppercase' }}>
                          {dateLabel(msg.timestamp || Date.now())}
                        </Typography>
                        <Divider sx={{ flex: 1 }} />
                      </Box>
                    )}
                    <Box
                      sx={{ mb: sameSender ? 0.25 : 1, display: 'flex', justifyContent: isUser ? 'flex-end' : 'flex-start', alignItems: 'flex-end', gap: 1 }}
                      onMouseEnter={() => setHoveredMsgId(msg.id)}
                      onMouseLeave={() => setHoveredMsgId(null)}
                    >
                      {/* Agent avatar */}
                      {!isUser && !sameSender && (
                        <Avatar sx={{ width: 24, height: 24, bgcolor: 'primary.main', fontSize: 11, flexShrink: 0 }}>A</Avatar>
                      )}
                      {!isUser && sameSender && <Box sx={{ width: 24, flexShrink: 0 }} />}

                      <Box sx={{ maxWidth: '80%' }}>
                        {/* Sender label */}
                        {!sameSender && (
                          <Typography variant="caption" sx={{ fontWeight: 600, fontSize: 12, color: isUser ? 'primary.light' : 'primary.main', mb: 0.25, display: 'block', textAlign: isUser ? 'right' : 'left' }}>
                            {isUser ? 'You' : isError ? 'Error' : 'Agent'}
                          </Typography>
                        )}

                        {/* Message bubble */}
                        <Box
                          onContextMenu={(e) => handleMessageContext(e, msg.id, msg.content)}
                          aria-live={msg.streaming ? 'polite' : undefined}
                          sx={{
                            p: 1.25, borderRadius: 1.5,
                            bgcolor: isUser ? 'primary.dark' : isError ? 'error.dark' : 'background.paper',
                            color: isUser ? 'primary.contrastText' : 'text.primary',
                            border: isUser ? 'none' : '1px solid',
                            borderColor: 'divider',
                            fontSize: 13, lineHeight: 1.5, wordBreak: 'break-word',
                            cursor: 'context-menu',
                          }}
                        >
                          {msg.streaming && !msg.content && <TypingDots />}
                          {msg.content && (
                            isUser || isError
                              ? <Box component="span" sx={{ whiteSpace: 'pre-wrap' }}>{msg.content}</Box>
                              : <MarkdownRenderer content={msg.content} />
                          )}
                          {msg.streaming && msg.content && (
                            <Box component="span" sx={{ display: 'inline-block', width: 8, height: 14, bgcolor: 'primary.main', ml: 0.25, animation: 'cursorBlink 1s step-end infinite', '@keyframes cursorBlink': { '0%, 100%': { opacity: 1 }, '50%': { opacity: 0 } }, verticalAlign: 'text-bottom' }} />
                          )}
                        </Box>

                        {/* Timestamp */}
                        {!msg.streaming && (
                          <Typography variant="caption" color="text.disabled" sx={{ fontSize: 12, mt: 0.25, display: 'block', textAlign: isUser ? 'right' : 'left' }}>
                            {relativeTime(msg.timestamp || Date.now())}
                          </Typography>
                        )}
                      </Box>

                      {/* User avatar */}
                      {isUser && !sameSender && (
                        <Avatar sx={{ width: 24, height: 24, bgcolor: 'secondary.main', fontSize: 11, flexShrink: 0 }}>U</Avatar>
                      )}
                      {isUser && sameSender && <Box sx={{ width: 24, flexShrink: 0 }} />}

                      {/* Hover actions */}
                      {hoveredMsgId === msg.id && !msg.streaming && (
                        <Box sx={{ display: 'flex', flexDirection: 'column', gap: 0.25, flexShrink: 0 }}>
                          <Tooltip title="Copy" placement="top">
                            <IconButton size="small" onClick={() => handleCopyMessage(msg.content)} sx={{ p: 0.25 }}>
                              <ContentCopyIcon sx={{ fontSize: 12 }} />
                            </IconButton>
                          </Tooltip>
                          {msg.role === 'assistant' && (
                            <Tooltip title="Insert into document" placement="top">
                              <IconButton size="small" onClick={() => handleInsertMessage(msg.content)} sx={{ p: 0.25 }}>
                                <SendIcon sx={{ fontSize: 12, transform: 'rotate(-90deg)' }} />
                              </IconButton>
                            </Tooltip>
                          )}
                        </Box>
                      )}
                    </Box>
                  </React.Fragment>
                )
              })}
              <div ref={messagesEndRef} />

              {/* Scroll-to-bottom FAB */}
              {showScrollBtn && (
                <Fab
                  size="small"
                  onClick={scrollToBottom}
                  sx={{ position: 'sticky', bottom: 8, left: '50%', transform: 'translateX(-50%)', zIndex: 10, boxShadow: 3 }}
                >
                  <KeyboardArrowDownIcon />
                </Fab>
              )}
            </>
          )}

          {tab === 'sessions' && (
            <>
              <Typography variant="caption" color="text.secondary" sx={{ mb: 1, display: 'block' }}>Persistent agent sessions per document</Typography>
              <Button size="small" variant="outlined" startIcon={<AddIcon />} onClick={() => handleNewSession('Default')} sx={{ mb: 1 }}>New Session</Button>
              <Box sx={{ display: 'flex', flexDirection: 'column', gap: 1 }}>
                {agentSessions.length === 0 && (
                  <Typography variant="caption" color="text.secondary">No sessions yet</Typography>
                )}
                {agentSessions.map((s) => (
                  <Card key={s.id} variant="outlined" sx={{ bgcolor: agentActiveSessionId === s.id ? 'action.selected' : 'transparent' }}>
                    <CardContent sx={{ p: 1, '&:last-child': { pb: 1 } }}>
                      <Box sx={{ display: 'flex', alignItems: 'center', gap: 0.5, mb: 0.25 }}>
                        <PersonIcon sx={{ fontSize: 12 }} />
                        <Typography variant="caption" sx={{ fontWeight: 600 }}>{s.agentName}</Typography>
                        {agentActiveSessionId === s.id && <Chip label="Active" size="small" color="primary" sx={{ height: 20, fontSize: 12 }} />}
                      </Box>
                      <Typography variant="caption" color="text.secondary" sx={{ fontSize: 12 }}>
                        {s.messages.length} msgs · {formatTime(s.updatedAt)}
                      </Typography>
                    </CardContent>
                    <CardActions sx={{ p: 0.5, pt: 0 }}>
                      <Button size="small" onClick={() => handleLoadSession(s.id)} sx={{ fontSize: 12 }}>Load</Button>
                      <IconButton size="small" color="error" onClick={() => handleDeleteSession(s.id)}><DeleteIcon sx={{ fontSize: 12 }} /></IconButton>
                    </CardActions>
                  </Card>
                ))}
              </Box>
            </>
          )}

          {tab === 'multi' && (
            <>
              <Box sx={{ display: 'flex', alignItems: 'center', gap: 0.5, mb: 1 }}>
                <FormControlLabel control={<Switch checked={multiAgentMode} onChange={(e) => setMultiAgentMode(e.target.checked)} />} label={<Typography variant="caption">Multi-Agent Mode</Typography>} />
                <FormControlLabel control={<Switch checked={orchestrationMode} onChange={(e) => setOrchestrationMode(e.target.checked)} />} label={<Typography variant="caption">Orchestration</Typography>} />
              </Box>
              {orchestrationMode && <TaskGraphPanel />}
              {!orchestrationMode && <>
              <Typography variant="caption" color="text.secondary" sx={{ mb: 0.5, display: 'block' }}>Select agents to run in parallel:</Typography>
              <Box sx={{ display: 'flex', flexWrap: 'wrap', gap: 0.5, mb: 1.5 }}>
                {agentProfiles.map((p) => (
                  <Chip key={p.id} label={p.name} size="small"
                    variant={selectedAgents.includes(p.name) ? 'filled' : 'outlined'}
                    onClick={() => setSelectedAgents((prev) => prev.includes(p.name) ? prev.filter((n) => n !== p.name) : [...prev, p.name])}
                    sx={{ fontSize: 12, height: 22, borderColor: p.color, ...(selectedAgents.includes(p.name) ? { bgcolor: p.color, color: '#fff' } : {}) }}
                  />
                ))}
              </Box>
              {multiAgentResults.map((r, i) => (
                <Card key={i} variant="outlined" sx={{ mb: 1, borderLeft: 3, borderColor: agentProfiles.find((p) => p.name === r.agentName)?.color || 'primary.main' }}>
                  <CardContent sx={{ p: 1, '&:last-child': { pb: 1 } }}>
                    <Box sx={{ display: 'flex', alignItems: 'center', gap: 0.5, mb: 0.5 }}>
                      <Avatar sx={{ width: 18, height: 18, fontSize: 9, bgcolor: agentProfiles.find((p) => p.name === r.agentName)?.color || 'primary.main' }}>
                        {r.agentName[0]}
                      </Avatar>
                      <Typography variant="caption" sx={{ fontWeight: 600 }}>{r.agentName}</Typography>
                    </Box>
                    <Typography variant="caption" sx={{ fontSize: 12, whiteSpace: 'pre-wrap', lineHeight: 1.5 }}>{r.content}</Typography>
                  </CardContent>
                </Card>
              ))}
              {multiAgentResults.length === 0 && !chatLoading && (
                <Typography variant="caption" color="text.secondary" sx={{ textAlign: 'center', display: 'block', py: 2 }}>
                  Select agents and send a message to run them in parallel.
                </Typography>
              )}
              </>}
            </>
          )}

          {tab === 'memory' && <MemoryPanel />}

          {tab === 'tools' && (
            <>
              <Typography variant="caption" sx={{ fontWeight: 600, mb: 1, display: 'block' }}>Agent Tools</Typography>
              {/* Summarize */}
              <Card variant="outlined" sx={{ mb: 1.5 }}>
                <CardContent sx={{ p: 1.25, '&:last-child': { pb: 1.25 } }}>
                  <Box sx={{ display: 'flex', alignItems: 'center', gap: 0.5, mb: 0.5 }}>
                    <SummarizeIcon sx={{ fontSize: 14 }} />
                    <Typography variant="caption" sx={{ fontWeight: 600 }}>Summarize</Typography>
                  </Box>
                  <FormControl size="small" fullWidth sx={{ mb: 0.5 }}>
                    <Select value={summaryStyle} onChange={(e) => setSummaryStyle(e.target.value)} sx={{ fontSize: 12, height: 28 }}>
                      <MenuItem value="executive" sx={{ fontSize: 12 }}>Executive Summary</MenuItem>
                      <MenuItem value="abstract" sx={{ fontSize: 12 }}>Academic Abstract</MenuItem>
                      <MenuItem value="tldr" sx={{ fontSize: 12 }}>TL;DR</MenuItem>
                      <MenuItem value="bullets" sx={{ fontSize: 12 }}>Bullet Points</MenuItem>
                    </Select>
                  </FormControl>
                </CardContent>
                <CardActions sx={{ p: 1, pt: 0 }}>
                  <Button size="small" variant="outlined" fullWidth onClick={handleSummarize} disabled={chatLoading}>Generate Summary</Button>
                </CardActions>
              </Card>
              {/* Translate */}
              <Card variant="outlined" sx={{ mb: 1.5 }}>
                <CardContent sx={{ p: 1.25, '&:last-child': { pb: 1.25 } }}>
                  <Box sx={{ display: 'flex', alignItems: 'center', gap: 0.5, mb: 0.5 }}>
                    <TranslateIcon sx={{ fontSize: 14 }} />
                    <Typography variant="caption" sx={{ fontWeight: 600 }}>Translate</Typography>
                  </Box>
                  <Typography variant="caption" color="text.secondary" sx={{ mb: 0.5, display: 'block' }}>Select text in editor first</Typography>
                  <FormControl size="small" fullWidth sx={{ mb: 0.5 }}>
                    <Select value={translateLang} onChange={(e) => setTranslateLang(e.target.value)} sx={{ fontSize: 12, height: 28 }}>
                      {['Spanish', 'French', 'German', 'Italian', 'Portuguese', 'Dutch', 'Swedish', 'Norwegian', 'Danish', 'Finnish', 'Greek', 'Polish', 'Czech', 'Romanian', 'Hungarian', 'Turkish', 'Russian', 'Arabic', 'Chinese', 'Japanese', 'Korean', 'Scottish Gaelic'].map((l) => (
                        <MenuItem key={l} value={l} sx={{ fontSize: 12 }}>{l}</MenuItem>
                      ))}
                    </Select>
                  </FormControl>
                </CardContent>
                <CardActions sx={{ p: 1, pt: 0 }}>
                  <Button size="small" variant="outlined" fullWidth onClick={handleTranslate} disabled={chatLoading}>Translate Selection</Button>
                </CardActions>
              </Card>
              {/* Outline Generate */}
              <Card variant="outlined" sx={{ mb: 1.5 }}>
                <CardContent sx={{ p: 1.25, '&:last-child': { pb: 1.25 } }}>
                  <Box sx={{ display: 'flex', alignItems: 'center', gap: 0.5, mb: 0.5 }}>
                    <AutoAwesomeIcon sx={{ fontSize: 14 }} />
                    <Typography variant="caption" sx={{ fontWeight: 600 }}>Generate Outline</Typography>
                  </Box>
                  <Typography variant="caption" color="text.secondary" sx={{ mb: 0.5, display: 'block' }}>Enter a topic to generate a document outline</Typography>
                </CardContent>
                <CardActions sx={{ p: 1, pt: 0 }}>
                  <Box sx={{ display: 'flex', gap: 0.5, width: '100%' }}>
                    <TextField size="small" value={input} onChange={(e) => setInput(e.target.value)} placeholder="Topic..." sx={{ flex: 1, '& .MuiInputBase-input': { fontSize: 12 } }} onKeyDown={(e) => { if (e.key === 'Enter') handleOutlineGenerate() }} />
                    <Button size="small" variant="outlined" onClick={handleOutlineGenerate} disabled={chatLoading || !input.trim()}>Generate</Button>
                  </Box>
                </CardActions>
              </Card>
              {/* Proofread */}
              <Card variant="outlined" sx={{ mb: 1.5 }}>
                <CardContent sx={{ p: 1.25, '&:last-child': { pb: 1.25 } }}>
                  <Box sx={{ display: 'flex', alignItems: 'center', gap: 0.5, mb: 0.5 }}>
                    <SpellcheckIcon sx={{ fontSize: 14 }} />
                    <Typography variant="caption" sx={{ fontWeight: 600 }}>Proofread</Typography>
                  </Box>
                  <Typography variant="caption" color="text.secondary" sx={{ display: 'block' }}>
                    Expert proofreading: fixes grammar, spelling, and punctuation with minimal edits and no rewriting. Uses the selection if any, otherwise the whole document.
                  </Typography>
                </CardContent>
                <CardActions sx={{ p: 1, pt: 0 }}>
                  <Button size="small" variant="outlined" fullWidth onClick={handleProofread} disabled={chatLoading}>Proofread</Button>
                </CardActions>
              </Card>
            </>
          )}
        </Box>

        {/* Agent review queue */}
        {pendingAgentReviews.length > 0 && (
          <Alert
            severity="warning"
            action={
              <Box sx={{ display: 'flex', gap: 0.5 }}>
                <Button size="small" color="success" variant="contained" onClick={acceptAllAgentReviews} sx={{ fontSize: 12 }}>Accept All</Button>
                <Button size="small" color="error" variant="outlined" onClick={() => {
                  const ids = pendingAgentReviews.map(r => r.id)
                  ids.forEach(id => rejectAgentReview(id))
                }} sx={{ fontSize: 12 }}>Reject All</Button>
              </Box>
            }
            sx={{ borderRadius: 0, '& .MuiAlert-message': { fontSize: 12 } }}
          >
            {pendingAgentReviews.length} change{pendingAgentReviews.length > 1 ? 's' : ''} to review
            {pendingAgentReviews.map((r) => (
              <Box key={r.id} sx={{ display: 'flex', alignItems: 'center', gap: 0.5, mt: 0.5 }}>
                <Typography variant="caption" sx={{ flex: 1, fontSize: 12, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
                  {r.type === 'replace'
                    ? (r.replace
                        ? `Replace "${(r.search || '').slice(0, 30)}" → "${(r.replace || '').slice(0, 30)}"`
                        : `Delete "${(r.search || '').slice(0, 40)}"`)
                    : r.type === 'format'
                      ? `Format "${(r.search || 'whole document').slice(0, 40)}"`
                      : `Insert "${(r.content || '').slice(0, 40)}${(r.content || '').length > 40 ? '...' : ''}"${r.afterElement ? ` after "${r.afterElement.slice(0, 20)}"` : ''}`}
                </Typography>
                <IconButton size="small" color="success" onClick={() => acceptAgentReview(r.id)} sx={{ p: 0.25 }}>✓</IconButton>
                <IconButton size="small" color="error" onClick={() => rejectAgentReview(r.id)} sx={{ p: 0.25 }}>✕</IconButton>
              </Box>
            ))}
          </Alert>
        )}

        {/* Background tasks */}
        {backgroundTasks.filter(t => t.status === 'running').map(t => (
          <Box key={t.id} sx={{ px: 1.5, py: 0.5, borderTop: 1, borderColor: 'divider', display: 'flex', alignItems: 'center', gap: 1 }}>
            <CircularProgress size={12} />
            <Typography variant="caption" color="text.secondary" sx={{ flex: 1, fontSize: 12 }}>
              Background: {t.prompt.slice(0, 50)}{t.prompt.length > 50 ? '...' : ''}
            </Typography>
          </Box>
        ))}

        {/* Agent status indicator */}
        {chatLoading && agentStatus && (
          <Box sx={{ px: 1.5, py: 0.5, display: 'flex', alignItems: 'center', gap: 1 }}>
            <Typography variant="caption" color="text.secondary" sx={{ fontStyle: 'italic' }}>
              {agentStatus}
            </Typography>
            <TypingDots />
          </Box>
        )}

        {/* ─── Input bar ─── */}
        {tab === 'chat' && (
          <Box sx={{ px: 1.5, pt: 0.75, display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 0.5 }}>
            <Typography variant="caption" sx={{ fontSize: 12, color: 'text.secondary' }}>
              Context: Document
            </Typography>
            {providerModelLabel && (
              <Typography
                variant="caption"
                sx={{
                  fontSize: 11,
                  color: 'text.disabled',
                  whiteSpace: 'nowrap',
                  overflow: 'hidden',
                  textOverflow: 'ellipsis',
                  maxWidth: '60%',
                  textAlign: 'right'
                }}
              >
                {providerModelLabel}
              </Typography>
            )}
          </Box>
        )}
        <Box sx={{ p: 1, borderTop: tab === 'chat' ? 0 : 1, borderColor: 'divider', display: 'flex', gap: 0.5, alignItems: 'flex-end' }}>
          <TextField
            fullWidth size="small" value={input}
            onChange={(e) => setInput(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === 'Enter' && !e.shiftKey && !e.nativeEvent.isComposing) {
                e.preventDefault()
                if (orchestrationMode && tab === 'multi') handleOrchestrate()
                else if (multiAgentMode && tab !== 'tools') handleMultiRun()
                else handleSend()
              }
            }}
            placeholder={chatLoading ? 'Agent is responding...' : orchestrationMode && tab === 'multi' ? 'Orchestrate a task...' : multiAgentMode && tab !== 'tools' ? `Ask ${selectedAgents.join(' + ')}...` : 'Ask the AI...'}
            disabled={chatLoading}
            multiline maxRows={6}
            sx={{ '& .MuiInputBase-input': { fontSize: 12 } }}
          />
          <Tooltip title={listening ? 'Stop listening' : 'Voice input'}>
            <IconButton size="small" onClick={listening ? stopListening : startListening} color={listening ? 'error' : 'default'}>
              {listening ? <MicOffIcon sx={{ fontSize: 16 }} /> : <MicIcon sx={{ fontSize: 16 }} />}
            </IconButton>
          </Tooltip>
          {(orchestrationMode && tab === 'multi') ? (
            <IconButton size="small" color="primary" onClick={handleOrchestrate} disabled={chatLoading || !input.trim()}>
              <GroupWorkIcon sx={{ fontSize: 18 }} />
            </IconButton>
          ) : (multiAgentMode && tab !== 'tools') ? (
            <IconButton size="small" color="primary" onClick={handleMultiRun} disabled={chatLoading || !input.trim()}>
              <GroupWorkIcon sx={{ fontSize: 18 }} />
            </IconButton>
          ) : (
            <IconButton size="small" color="primary" onClick={handleSend} disabled={chatLoading || !input.trim()}>
              <SendIcon sx={{ fontSize: 18 }} />
            </IconButton>
          )}
          {!multiAgentMode && !orchestrationMode && tab === 'chat' && input.trim() && !chatLoading && (
            <Tooltip title="Run in background">
              <IconButton size="small" onClick={async () => {
                const prompt = input.trim(); setInput('')
                const taskId = addBackgroundTask(prompt)
                addChatMessage({ id: crypto.randomUUID(), role: 'user' as const, content: prompt, timestamp: Date.now() })
                try {
                  await requestChatStream(
                    [{ role: 'user', content: prompt }],
                    {
                      documentContent,
                      currentBranch,
                      documentId: useAppStore.getState().getActiveDocumentId(),
                      protectedDocument: useAppStore.getState().isDocumentProtected()
                    }
                  )
                  updateBackgroundTask(taskId, { status: 'done', result: 'Completed' })
                  addToast('success', `Background task completed: ${prompt.slice(0, 40)}`)
                } catch (err) {
                  updateBackgroundTask(taskId, { status: 'error', error: (err as Error).message })
                  addToast('error', `Background task failed: ${(err as Error).message}`)
                }
              }}>
                <ScheduleIcon sx={{ fontSize: 16 }} />
              </IconButton>
            </Tooltip>
          )}
          {chatLoading && (
            <IconButton size="small" aria-label="Stop generating" title="Stop generating" onClick={handleStop}>
              <StopIcon sx={{ fontSize: 16 }} />
            </IconButton>
          )}
        </Box>
        {/* Token count footer */}
        {chatMessages.length > 0 && (
          <Box sx={{ px: 1.5, py: 0.25, borderTop: 1, borderColor: 'divider', display: 'flex', justifyContent: 'flex-end' }}>
            <Typography variant="caption" color="text.disabled" sx={{ fontSize: 12 }}>
              ~{Math.round(chatMessages.reduce((sum, m) => sum + m.content.length, 0) / 4)} tokens
            </Typography>
          </Box>
        )}
      </Paper>

      {/* Context menu */}
      <Menu open={!!ctxMenu} onClose={() => setCtxMenu(null)} anchorReference="anchorPosition"
        anchorPosition={ctxMenu ? { top: ctxMenu.y, left: ctxMenu.x } : undefined}>
        <MenuItem onClick={() => handleInsertMessage(ctxMenu?.content || '')} sx={{ fontSize: 12 }}>📄 Insert into document</MenuItem>
        <MenuItem onClick={() => handleCopyMessage(ctxMenu?.content || '')} sx={{ fontSize: 12 }}>📋 Copy</MenuItem>
        <MenuItem onClick={() => handleRetryMessage(ctxMenu?.msgId || '')} sx={{ fontSize: 12 }}>🔄 Edit prompt & retry</MenuItem>
        <MenuItem onClick={() => handleDeleteMessage(ctxMenu?.msgId || '')} sx={{ fontSize: 12 }}>🗑 Delete</MenuItem>
      </Menu>

      {/* Tool approval dialog */}
      <Dialog open={!!pendingApproval} onClose={() => confirmApproval(false)}>
        <DialogTitle>Agent Approval Required</DialogTitle>
        <DialogContent>
          <Typography>The agent wants to execute: <strong>{pendingApproval?.toolName}</strong></Typography>
          <Typography variant="body2" sx={{ mt: 1, color: 'text.secondary' }}>Category: {pendingApproval?.category}</Typography>
          <Box sx={{ mt: 2, p: 1, bgcolor: 'var(--bg-secondary)', borderRadius: 0.75, maxHeight: 200, overflow: 'auto' }}>
            <Typography variant="caption" component="pre" sx={{ fontFamily: 'monospace' }}>{JSON.stringify(pendingApproval?.args, null, 2)}</Typography>
          </Box>
        </DialogContent>
        <DialogActions>
          <Button onClick={() => confirmApproval(false)}>Deny</Button>
          <Button variant="contained" onClick={() => confirmApproval(true)}>Approve</Button>
        </DialogActions>
      </Dialog>
    </>
  )
}
