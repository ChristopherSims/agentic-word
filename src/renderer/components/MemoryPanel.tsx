import React, { useState, useEffect, useCallback, useRef } from 'react'
import { Accordion, AccordionSummary, AccordionDetails, Alert, Box, Typography, Chip, IconButton, Card, CardContent, Button, TextField, Select, MenuItem, FormControl, Switch, Tooltip, Stack, Tabs, Tab, LinearProgress, FormControlLabel } from '@mui/material'
import AddIcon from '@mui/icons-material/Add'
import RefreshIcon from '@mui/icons-material/Refresh'
import ExpandMoreIcon from '@mui/icons-material/ExpandMore'
import DeleteIcon from '@mui/icons-material/Delete'
import EditIcon from '@mui/icons-material/Edit'
import CheckIcon from '@mui/icons-material/Check'
import { useAppStore } from '../store/app-store'
import { ContextInspector } from './ContextInspector'
import { MemoryEntryForm, memoryResult } from './MemoryEntryForm'
import type { AgentMemoryEntry, MemoryStatus } from '../../shared/types'

const TYPE_COLORS: Record<string, 'primary' | 'warning' | 'success' | 'error' | 'secondary'> = {
  fact: 'primary', preference: 'warning', decision: 'success', correction: 'error', summary: 'secondary'
}

// §F: honest status labels so an enabled toggle is never presented as a
// running worker, and a consent block is never presented as a failure.
const STATUS_LABEL: Record<MemoryStatus['state'], string> = {
  'disabled-by-user': 'off',
  'blocked-by-consent': 'blocked by consent',
  'unavailable-runtime': 'runtime unavailable',
  'pending-maintenance': 'cleanup pending',
  rebuilding: 'rebuilding',
  ready: 'ready',
  failed: 'failed'
}

const STATUS_COLOR: Record<MemoryStatus['state'], string> = {
  'disabled-by-user': 'text.secondary',
  'blocked-by-consent': 'warning.main',
  'unavailable-runtime': 'warning.main',
  'pending-maintenance': 'warning.main',
  rebuilding: 'primary.main',
  ready: 'success.main',
  failed: 'error.main'
}

type MemoryView = 'all' | 'review' | 'approved' | 'archived'

export function MemoryPanel({ documentId }: { documentId?: string }) {
  // Pinned identity (popup) or live active document (workspace tab) — §10.2
  const liveDocId = useAppStore(s => s.getActiveDocumentId())
  const docId = documentId ?? liveDocId
  if (!docId) return <Alert severity="info">Open a document to manage its memory.</Alert>
  // Remount drafts and in-flight view state when the document changes.
  return <DocumentMemoryPanel key={docId} documentId={docId} />
}

function DocumentMemoryPanel({ documentId: docId }: { documentId: string }) {
  const addToast = useAppStore(s => s.addToast)
  const toggleDocumentProtection = useAppStore(s => s.toggleDocumentProtection)
  // The revision bump in the selector makes the localStorage-backed flag
  // re-evaluate whenever protection changes anywhere (§11).
  const isProtected = useAppStore(s => s.protectedRevision >= 0 && s.isDocumentProtected(docId))
  const [entries, setEntries] = useState<AgentMemoryEntry[]>([])
  const [editingEntry, setEditingEntry] = useState<AgentMemoryEntry | null>(null)
  const [adding, setAdding] = useState(false)
  const [busy, setBusy] = useState(false)
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState('')
  const [query, setQuery] = useState('')
  const requestId = useRef(0)
  const [template, setTemplate] = useState('')
  const [mnesisEnabled, setMnesisEnabled] = useState(false)
  const [mnesisRunning, setMnesisRunning] = useState(false)
  const [mnesisError, setMnesisError] = useState<string | null>(null)
  // §F honest status: distinguishes disabled-by-user, blocked-by-consent,
  // pending-maintenance, rebuilding, ready, unavailable and failed.
  const [memoryStatus, setMemoryStatus] = useState<MemoryStatus | null>(null)
  const [view, setView] = useState<MemoryView>('all')
  // §11 honest limits: shown after a full forget so the user knows what a
  // forget does NOT erase.
  const [forgetNotice, setForgetNotice] = useState(false)

  useEffect(() => {
    // Experimental conversation-context sidecar (memory.md Phase 1) — off by default
    window.wordapp?.agent.mnesisStatus().then((s) => {
      if (s) {
        setMnesisEnabled(s.enabled)
        setMnesisRunning(s.running)
        setMnesisError(s.error)
      }
    }).catch(() => {})
    // Optional so older preload builds / test doubles without the API still work.
    const statusPromise = window.wordapp?.agent?.memoryStatus?.()
    if (statusPromise) {
      statusPromise.then((s) => { if (s) setMemoryStatus(s) }).catch(() => {})
    }
  }, [])

  const handleToggleMnesis = async (enabled: boolean) => {
    await runAction(async () => {
      const result = memoryResult(await window.wordapp?.agent.mnesisSetEnabled(enabled))
      setMnesisEnabled(result.enabled)
      setMnesisRunning(result.running)
      setMnesisError(result.error)
      const status = await window.wordapp?.agent?.memoryStatus?.()
      if (status) setMemoryStatus(memoryResult(status))
      addToast('info', enabled ? 'Context engine requested. Availability depends on privacy settings and the runtime.' : 'Context engine disabled')
    })
  }
  const pendingCount = entries.filter(e => e.approvalState === 'candidate').length
  const approvedCount = entries.filter(e => !e.approvalState || e.approvalState === 'approved').length
  const rejectedCount = entries.filter(e => e.approvalState === 'rejected' || e.approvalState === 'superseded').length

  // §10.2 views: All / Suggestions (candidates) / Approved / Archived
  const visibleEntries = entries.filter((e) => {
    if (!`${e.content} ${e.type} ${e.agentName}`.toLowerCase().includes(query.trim().toLowerCase())) return false
    if (view === 'all') return true
    if (view === 'review') return e.approvalState === 'candidate'
    if (view === 'approved') return !e.approvalState || e.approvalState === 'approved'
    return e.approvalState === 'rejected' || e.approvalState === 'superseded'
  })

  /**
   * §11 "Stop using this memory": revoke an active entry so it leaves prompts
   * and retrieval, but keep the record visible in Archived for review —
   * distinct from forgetting the entry and its derived history.
   */
  const handleForget = async (id: string) => {
    await handleSetApproval(id, 'rejected')
  }

  const loadMemory = useCallback(async () => {
    const current = ++requestId.current
    setLoading(true)
    try {
      const result = memoryResult(await window.wordapp?.agent.memoryGet(docId))
      if (!Array.isArray(result)) throw new Error('Could not load memory. Please try again.')
      if (current === requestId.current) { setEntries(result); setError('') }
    } catch (err) {
      if (current === requestId.current) setError(err instanceof Error ? err.message : 'Could not load memory.')
    } finally {
      if (current === requestId.current) setLoading(false)
    }
  }, [docId])

  const runAction = async (action: () => Promise<void>) => {
    if (busy) return
    setBusy(true)
    setError('')
    try { await action() }
    catch (err) { setError(err instanceof Error ? err.message : 'The memory action failed. Please try again.') }
    finally { setBusy(false) }
  }

  const handleSetApproval = async (id: string, state: 'approved' | 'rejected') => {
    await runAction(async () => {
      memoryResult(await window.wordapp?.agent.memorySetApproval(id, state))
      await loadMemory()
      addToast('success', state === 'approved' ? 'Memory approved — now included in prompts' : 'Memory archived — no longer used')
    })
  }

  useEffect(() => { void loadMemory(); return () => { requestId.current++ } }, [loadMemory])

  // The agent can save memory mid-session (memory_save tool); refresh so a
  // candidate appears for approval while the panel is already open.
  useEffect(() => {
    const unsub = window.wordapp?.on('memory-updated', () => { loadMemory() })
    return () => unsub?.()
  }, [loadMemory])

  // Legacy records quarantined during migration (memory.md §12 step 5)
  const [quarantine, setQuarantine] = useState<Array<{ key: string; reason: string; originKey: string | null; record: Record<string, unknown> }>>([])
  const loadQuarantine = async () => {
    try {
      const result = memoryResult(await window.wordapp?.agent.memoryQuarantine())
      if (Array.isArray(result)) setQuarantine(result)
    } catch { /* Main memory load exposes service errors; migration is secondary. */ }
  }
  useEffect(() => { loadQuarantine() }, [])

  const handleResolveQuarantine = async (key: string, action: 'keep' | 'discard') => {
    await runAction(async () => {
      memoryResult(await window.wordapp?.agent.memoryQuarantineResolve(key, action, docId))
      await loadQuarantine()
      await loadMemory()
      addToast(
      'info',
      action === 'keep'
        ? 'Quarantined memory imported as a suggestion for review'
        : 'Quarantined memory discarded'
      )
    })
  }

  /**
   * Full §11 forget flow: ledger cascade + derived summaries, anti-re-learning
   * block, and Mnesis projection disposal/rebuild. Distinct from the archived
   * revoke above and from a bare ledger delete — the honest-limits notice is
   * shown afterwards so the user knows exactly what was and was not erased.
   */
  const handleForgetFully = async (id: string) => {
    if (!window.confirm('Forget this memory and its derived history? This cannot be undone. Document text, version history, backups and remote-provider copies are not erased.')) return
    await runAction(async () => {
    const result = memoryResult(await window.wordapp?.agent.memoryForget(id))
    await loadMemory()
    if (!result || result.state === 'failed') {
      addToast('error', 'Forget failed — the durable commit did not complete')
      return
    }
    const parts = [`Forgotten: ${result.removedIds.length} entr${result.removedIds.length === 1 ? 'y' : 'ies'} (incl. derived summaries)`]
    if (result.state === 'pending') {
      parts.push('cleanup still pending — affected history stays unavailable until it completes')
      addToast('warning', parts.join(' — '))
    } else {
      parts.push('automatic re-learning blocked')
      addToast('success', parts.join(' — '))
    }
    setForgetNotice(true)
    })
  }

  const handleClearAll = async () => {
    if (!window.confirm('Clear this document’s retained memory and related conversation history? Global preferences, document text and backups are not removed.')) return
    await runAction(async () => {
      memoryResult(await window.wordapp?.agent.memoryClear(docId))
      await loadMemory()
      addToast('info', 'Document memory clear requested. Check privacy settings for pending cleanup.')
    })
  }

  const handleStartEdit = (entry: AgentMemoryEntry) => {
    setAdding(false)
    setEditingEntry(entry)
  }

  const handleCancelEdit = () => {
    setEditingEntry(null)
    setAdding(false)
  }

  const handleSaved = () => {
    handleCancelEdit()
    void loadMemory()
    addToast('success', editingEntry ? 'Memory updated' : 'Memory added for this document')
  }

  const handleConsolidate = async () => {
    if (isProtected) return // §11: no persistence for protected documents
    await runAction(async () => {
    const result = memoryResult(await window.wordapp?.agent.memoryConsolidate(docId))
    if (result) {
      const r = result as { consolidated: number; summary: string }
      if (r.consolidated > 0) {
        addToast('success', `Consolidated ${r.consolidated} entries`)
        loadMemory()
      } else {
        addToast('info', r.summary || 'Nothing to consolidate')
      }
    }
    })
  }

  const handleApplyTemplate = async () => {
    if (!template) return
    if (isProtected) return // §11: no persistence for protected documents
    await runAction(async () => {
    const result = memoryResult(await window.wordapp?.agent.memoryTemplate(docId, template))
    if (result) {
      const r = result as { success: boolean; count: number }
      if (r.count > 0) {
        addToast('success', `Applied ${r.count} memory entries from template`)
        setTemplate('')
        loadMemory()
      }
    }
    })
  }

  return (
    <Stack spacing={2} sx={{ minWidth: 0, color: 'text.primary' }}>
      <Stack direction="row" spacing={1} useFlexGap sx={{ alignItems: 'center', flexWrap: 'wrap' }}>
        <Box sx={{ flex: 1, minWidth: 140 }}>
          <Typography variant="subtitle1" sx={{ fontWeight: 600 }}>Agent memory</Typography>
          <Typography variant="body2" color="text.secondary">Manage what the agent remembers.</Typography>
        </Box>
        <Tooltip title="Refresh memory">
          <span><IconButton aria-label="Refresh memory" disabled={loading || busy} onClick={loadMemory}><RefreshIcon fontSize="small" /></IconButton></span>
        </Tooltip>
        <Button variant="contained" size="small" startIcon={<AddIcon />} disabled={isProtected || busy || adding || !!editingEntry}
          onClick={() => { setAdding(true); setEditingEntry(null) }}>Add memory</Button>
      </Stack>
      {isProtected && <Alert severity="info">This document is protected. Memory is read-only; no new memories will be saved.</Alert>}
      {error && <Alert severity="error" action={<Button color="inherit" size="small" onClick={loadMemory}>Retry</Button>}>{error}</Alert>}
      {(adding || editingEntry) && (
        <Card variant="outlined" sx={{ borderColor: 'primary.main' }}>
          <CardContent>
            <MemoryEntryForm key={editingEntry?.id ?? 'new'} documentId={docId} entry={editingEntry ?? undefined}
              readOnly={isProtected} onSaved={handleSaved} onCancel={handleCancelEdit} onBusyChange={setBusy} />
          </CardContent>
        </Card>
      )}
      <Box>
        <TextField label="Search memories" size="small" fullWidth value={query} onChange={(event) => setQuery(event.target.value)} />
        <Tabs value={view} onChange={(_event, value: MemoryView) => setView(value)} variant="scrollable" scrollButtons="auto" aria-label="Memory status" sx={{ mt: 1 }}>
          {([
            ['all', `All (${entries.length})`],
            ['review', `Suggestions (${pendingCount})`],
            ['approved', `Approved (${approvedCount})`],
            ['archived', `Archived (${rejectedCount})`]
          ] as Array<[MemoryView, string]>).map(([key, label]) => (
            <Tab key={key} value={key} label={label} />
          ))}
        </Tabs>
      </Box>
      {loading && <LinearProgress aria-label="Loading memory" />}

      {forgetNotice && (
        <Card variant="outlined" sx={{ borderColor: 'warning.main' }}>
          <CardContent sx={{ py: 1, px: 1.5, '&:last-child': { pb: 1 } }}>
            <Typography variant="subtitle2" color="warning.main">
              What forgetting does and does not erase
            </Typography>
            <Typography variant="caption" sx={{ fontSize: 12, display: 'block', whiteSpace: 'pre-wrap', mt: 0.25 }}>
              Affected memory is no longer used. Any pending history cleanup is reported above.
              Not erased: the document text itself, version-control history, backups or exported
              bundles you created, and anything a remote AI provider may have retained from
              earlier requests. Automatic re-learning remains blocked unless you explicitly opt back in.
            </Typography>
            <Button size="small" sx={{ fontSize: 12, mt: 0.5, p: '2px 8px' }} onClick={() => setForgetNotice(false)}>Dismiss</Button>
          </CardContent>
        </Card>
      )}

      {!loading && entries.length === 0 ? (
        <Box sx={{ py: 3, px: 2, textAlign: 'center', border: 1, borderColor: 'divider', borderRadius: 1.5 }}>
          <Typography variant="subtitle2">No memories yet</Typography>
          <Typography variant="body2" color="text.secondary" sx={{ mt: 0.5 }}>
            Add a fact, preference, or decision yourself. Agent suggestions appear here for your review.
          </Typography>
        </Box>
      ) : visibleEntries.length === 0 ? (
        <Typography variant="body2" color="text.secondary" sx={{ textAlign: 'center', py: 2 }}>
          {loading ? 'Loading your memories…' : 'No memories match this view. Try another filter or search.'}
        </Typography>
      ) : (
        visibleEntries.map(entry => (
          <Card key={entry.id} variant="outlined" component="article" aria-label={`${entry.type} memory`} sx={{ bgcolor: 'background.paper' }}>
            <CardContent sx={{ p: 1.5, '&:last-child': { pb: 1.5 } }}>
              <Stack direction="row" spacing={0.75} useFlexGap sx={{ mb: 1, alignItems: 'center', flexWrap: 'wrap' }}>
                <Chip label={entry.type} size="small" variant="outlined" color={TYPE_COLORS[entry.type] ?? 'primary'} />
                {entry.scope === 'global' && (
                  <Chip label="All documents" size="small" variant="outlined" />
                )}
                {entry.approvalState === 'candidate' && (
                  <Chip label="Needs review" size="small" color="warning" variant="outlined" />
                )}
                {(entry.approvalState === 'rejected' || entry.approvalState === 'superseded') && (
                  <Chip label={entry.approvalState === 'rejected' ? 'Archived' : 'Superseded'} size="small" variant="outlined" />
                )}
                <Typography variant="caption" color="text.secondary" sx={{ ml: 'auto' }}>{entry.sourceType === 'user' ? 'Added by you' : entry.agentName}</Typography>
              </Stack>
              <Typography variant="body2" sx={{ whiteSpace: 'pre-wrap', overflowWrap: 'anywhere', lineHeight: 1.6, color: entry.approvalState === 'rejected' || entry.approvalState === 'superseded' ? 'text.secondary' : 'text.primary' }}>{entry.content}</Typography>
              <Stack direction="row" spacing={0.5} useFlexGap sx={{ mt: 1, alignItems: 'center', flexWrap: 'wrap' }}>
                {entry.approvalState === 'candidate' && (
                  <>
                    <Button size="small" color="success" disabled={busy || isProtected} onClick={() => handleSetApproval(entry.id, 'approved')}>Approve</Button>
                    <Button size="small" disabled={busy} onClick={() => handleSetApproval(entry.id, 'rejected')}>Reject</Button>
                  </>
                )}
                {editingEntry?.id !== entry.id && (
                  <>
                    {(!entry.approvalState || entry.approvalState === 'approved') && (
                      <Tooltip title="Stop using this memory, but keep it in Archived">
                        <Button size="small" disabled={busy} onClick={() => handleForget(entry.id)}>Archive</Button>
                      </Tooltip>
                    )}
                    <Button size="small" startIcon={<EditIcon />} disabled={busy || isProtected || adding || !!editingEntry} onClick={() => handleStartEdit(entry)}>Edit</Button>
                    <Tooltip title="Forget this memory and its derived history">
                      <IconButton size="small" aria-label="Forget memory" color="error" disabled={busy} sx={{ ml: 'auto' }} onClick={() => handleForgetFully(entry.id)}>
                        <DeleteIcon fontSize="small" />
                      </IconButton>
                    </Tooltip>
                  </>
                )}
              </Stack>
            </CardContent>
          </Card>
        ))
      )}

      <Accordion disableGutters elevation={0} sx={{ border: 1, borderColor: 'divider', '&:before': { display: 'none' } }}>
        <AccordionSummary expandIcon={<ExpandMoreIcon />}><Typography variant="subtitle2">Memory settings</Typography></AccordionSummary>
        <AccordionDetails>
          <Stack spacing={2}>
            <Box>
              <FormControlLabel control={<Switch size="small" checked={isProtected} disabled={busy} onChange={() => toggleDocumentProtection(docId)} />}
                label={<Typography variant="body2">Protected document</Typography>} />
              <Typography variant="caption" color="text.secondary" sx={{ display: 'block' }}>Use ephemeral context without saving document memory.</Typography>
            </Box>
      <Box sx={{ display: 'flex', alignItems: 'center', gap: 1, flexWrap: 'wrap' }}>
        <FormControlLabel control={<Switch size="small" checked={mnesisEnabled} disabled={busy} onChange={(e) => handleToggleMnesis(e.target.checked)} />}
          label={<Typography variant="body2">Conversation context engine</Typography>} />
        {memoryStatus ? (
          <Tooltip title={memoryStatus.detail}>
            <Typography variant="caption" sx={{ ml: 'auto', fontSize: 12, color: STATUS_COLOR[memoryStatus.state] }}>
              {STATUS_LABEL[memoryStatus.state]}
            </Typography>
          </Tooltip>
        ) : mnesisEnabled ? (
          <Typography
            variant="caption"
            sx={{ ml: 'auto', fontSize: 12, color: mnesisRunning ? 'text.secondary' : mnesisError ? 'error.main' : 'warning.main' }}
          >
            {mnesisRunning ? 'worker active' : mnesisError || 'worker not detected'}
          </Typography>
        ) : null}
      </Box>
          <Stack direction="row" spacing={1}>
            <FormControl size="small" fullWidth>
              <Select value={template} displayEmpty disabled={busy || isProtected}
                inputProps={{ 'aria-label': 'Memory template' }} onChange={(event) => setTemplate(event.target.value)}>
                <MenuItem value="">Choose a template</MenuItem>
                <MenuItem value="novel">Novel</MenuItem>
                <MenuItem value="research">Research paper</MenuItem>
                <MenuItem value="blog">Blog post</MenuItem>
              </Select>
            </FormControl>
            <Button variant="outlined" disabled={!template || busy || isProtected} onClick={handleApplyTemplate}>Apply</Button>
          </Stack>
          <Stack direction="row" spacing={1} useFlexGap sx={{ flexWrap: 'wrap' }}>
            {entries.length >= 30 && <Button variant="outlined" size="small" disabled={busy || isProtected} onClick={handleConsolidate}>Consolidate memories</Button>}
            {entries.length > 0 && <Button color="error" size="small" disabled={busy} onClick={handleClearAll}>Clear document memory</Button>}
          </Stack>
          </Stack>
        </AccordionDetails>
      </Accordion>

      {quarantine.length > 0 && (
        <Box sx={{ p: 1.5, border: 1, borderColor: 'warning.main', borderRadius: 1.5 }}>
          <Typography variant="caption" sx={{ fontSize: 12, display: 'block', fontWeight: 600 }}>
            Quarantined legacy memory ({quarantine.length}) — review required
          </Typography>
          <Typography variant="caption" color="text.secondary" sx={{ fontSize: 12, display: 'block', mb: 0.5 }}>
            These records came from an older memory format and couldn't be matched to a document. Keep imports one as a suggestion for the current document; discard removes it permanently.
          </Typography>
          {quarantine.map((q) => (
            <Box key={q.key} sx={{ display: 'flex', alignItems: 'center', gap: 0.5, mb: 0.25 }}>
              <Chip
                label={q.reason === 'default-key' ? 'default' : q.reason === 'missing-key' ? 'no link' : 'unknown key'}
                size="small"
                color="warning" variant="outlined"
              />
              <Typography variant="caption" sx={{ fontSize: 12, flex: 1, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
                {String(q.record.content ?? q.record.id ?? q.key)}
              </Typography>
              <Tooltip title={`Import as a suggestion for ${docId ?? 'this document'} (still requires review before use)`}>
                <IconButton aria-label="Keep legacy memory" disabled={busy || isProtected} size="small" color="success" onClick={() => handleResolveQuarantine(q.key, 'keep')}>
                  <CheckIcon fontSize="small" />
                </IconButton>
              </Tooltip>
              <Tooltip title="Remove this quarantined record permanently">
                <IconButton aria-label="Discard legacy memory" disabled={busy} size="small" color="error" onClick={() => handleResolveQuarantine(q.key, 'discard')}>
                  <DeleteIcon fontSize="small" />
                </IconButton>
              </Tooltip>
            </Box>
          ))}
        </Box>
      )}

      {/* §12 steps 7/9/12: legacy-session migration tools */}
      <Accordion disableGutters elevation={0} sx={{ border: 1, borderColor: 'divider', '&:before': { display: 'none' } }}>
        <AccordionSummary expandIcon={<ExpandMoreIcon />}><Typography variant="subtitle2">Advanced &amp; migration</Typography></AccordionSummary>
        <AccordionDetails><MigrationTools /></AccordionDetails>
      </Accordion>

      {/* §10.3: per-run "Context used" accounting (collapsible) */}
      <ContextInspector documentId={docId} />
    </Stack>
  )
}

// ─── Migration tools (§12 steps 7, 9, 12) ───

const MigrationTools: React.FC = () => {
  const addToast = useAppStore(s => s.addToast)
  const [backups, setBackups] = useState<Array<{ name: string; createdAt: number }>>([])
  const [busy, setBusy] = useState(false)
  const [legacyPlan, setLegacyPlan] = useState<{
    available: boolean
    present: boolean
    attributable: Array<{ sessionId: string; agent: string | null }>
    anonymous: Array<{ sessionId: string; agent: string | null }>
  } | null>(null)

  const loadBackups = () => {
    window.wordapp?.agent.memoryBackups().then(setBackups)
  }
  useEffect(loadBackups, [])

  const migrateSessions = async () => {
    setBusy(true)
    const result = await window.wordapp?.agent.memoryMigrateSessions()
    setBusy(false)
    if (result) {
      addToast(
        'success',
        result.eventsAdded > 0
          ? `Imported ${result.eventsAdded} historical events from ${result.sessionsConsidered} sessions`
          : `Nothing new to import (${result.sessionsConsidered} sessions already covered)`
      )
    }
  }

  const rebuildProjections = async () => {
    setBusy(true)
    const result = await window.wordapp?.agent.memoryRebuildProjections()
    setBusy(false)
    if (result) {
      if (result.sidecarUnavailable) {
        addToast('warning', 'Context engine unavailable — enable it above (and consent for history retention) first')
      } else {
        addToast(
          'success',
          `Rebuilt ${result.documents} document projection(s), ${result.turnsReplayed} turns replayed` +
            (result.skipped.suppressed > 0 ? ` (${result.skipped.suppressed} suppressed events skipped — forgotten content stays forgotten)` : '')
        )
      }
    }
  }

  const removeBackup = async (name: string) => {
    if (!window.confirm(`Remove the migration backup "${name}" permanently? This cannot be undone. The backup stays until you remove it explicitly (§12 step 12).`)) return
    const result = await window.wordapp?.agent.memoryBackupRemove(name)
    if (result?.removed) {
      addToast('success', 'Migration backup removed')
      loadBackups()
    } else {
      addToast('error', 'Backup not found or not removable')
    }
  }

  // §D: the superseded shared context store. Detection/import/removal are all
  // explicit; nothing is imported or deleted automatically.
  const scanLegacy = async () => {
    setBusy(true)
    const plan = await window.wordapp?.agent.legacyMnesisPlan()
    setBusy(false)
    setLegacyPlan(plan ?? null)
  }

  const importLegacy = async () => {
    if (!legacyPlan) return
    if (!window.confirm(`Import history from ${legacyPlan.attributable.length} attributable legacy session(s) into the memory ledger? Existing items are not duplicated.`)) return
    setBusy(true)
    const result = await window.wordapp?.agent.migrateLegacyMnesisStore(true)
    setBusy(false)
    if (!result) return
    if (!result.available) addToast('warning', 'Context engine unavailable — enable it (and history consent) first')
    else addToast('success', result.importedEvents > 0
      ? `Imported ${result.importedEvents} events from ${result.migratedSessions} legacy session(s)`
      : 'Nothing new to import')
    scanLegacy()
  }

  const removeLegacy = async () => {
    if (!window.confirm('Permanently remove the legacy shared context store and its SQLite sidecar files? This cannot be undone. Existing migrated memory stays in the ledger.')) return
    setBusy(true)
    const result = await window.wordapp?.agent.retireLegacyMnesisStore(true)
    setBusy(false)
    if (result) {
      addToast('success', `Removed ${result.removed.length} legacy store file(s)`)
      scanLegacy()
    }
  }

  const purgeAnonymous = async () => {
    if (!legacyPlan || legacyPlan.anonymous.length === 0) return
    if (!window.confirm(`Permanently purge ${legacyPlan.anonymous.length} anonymous legacy session(s) whose owner cannot be determined? This cannot be undone.`)) return
    setBusy(true)
    const result = await window.wordapp?.agent.purgeLegacyAnonymousSessions(true)
    setBusy(false)
    if (!result) return
    if (!result.available) addToast('warning', 'Context engine unavailable — enable it (and history consent) first')
    else {
      addToast('success', `Purged ${result.purgedSessions} anonymous session(s)`)
      scanLegacy()
    }
  }

  return (
    <Box sx={{ mt: 1, p: 0.5, border: '1px solid var(--border)', borderRadius: 0.75 }}>
      <Typography variant="caption" sx={{ fontSize: 12, display: 'block', fontWeight: 600 }}>
        Legacy migration (§12)
      </Typography>
      <Box sx={{ display: 'flex', gap: 0.5, mt: 0.5 }}>
        <Button size="small" variant="outlined" disabled={busy} onClick={migrateSessions} sx={{ fontSize: 12 }}>
          Import old chats as history
        </Button>
        <Button size="small" variant="outlined" disabled={busy} onClick={rebuildProjections} sx={{ fontSize: 12 }}>
          Rebuild context projections
        </Button>
      </Box>
      {backups.length > 0 && (
        <Box sx={{ mt: 0.5 }}>
          <Typography variant="caption" color="text.secondary" sx={{ fontSize: 12, display: 'block' }}>
            Migration backups ({backups.length}) — kept until you remove them explicitly:
          </Typography>
          {backups.map((b) => (
            <Box key={b.name} sx={{ display: 'flex', alignItems: 'center', gap: 0.5 }}>
              <Typography variant="caption" sx={{ fontSize: 12, flex: 1, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
                {b.name}
              </Typography>
              <Tooltip title="Remove this backup permanently (explicit action, §12 step 12)">
                <IconButton size="small" color="error" sx={{ p: 0.25 }} onClick={() => removeBackup(b.name)}>
                  <DeleteIcon sx={{ fontSize: 12 }} />
                </IconButton>
              </Tooltip>
            </Box>
          ))}
        </Box>
      )}
      <Box sx={{ mt: 1, pt: 0.75, borderTop: '1px solid var(--border)' }}>
        <Typography variant="caption" sx={{ fontSize: 12, display: 'block', fontWeight: 600 }}>
          Legacy context store (§D)
        </Typography>
        <Typography variant="caption" color="text.secondary" sx={{ fontSize: 12, display: 'block', mt: 0.25 }}>
          The old shared context store. Detected items are never imported or removed automatically — no owner is guessed.
        </Typography>
        <Box sx={{ display: 'flex', gap: 0.5, mt: 0.5, flexWrap: 'wrap' }}>
          <Button size="small" variant="outlined" disabled={busy} onClick={scanLegacy} sx={{ fontSize: 12 }}>
            Scan legacy store
          </Button>
          {legacyPlan?.present && legacyPlan.available && (
            <Button
              size="small" variant="outlined" disabled={busy || legacyPlan.attributable.length === 0}
              onClick={importLegacy} sx={{ fontSize: 12 }}
            >
              Import attributable ({legacyPlan.attributable.length})
            </Button>
          )}
          {legacyPlan?.present && legacyPlan.available && (
            <Button
              size="small" color="warning" variant="outlined"
              disabled={busy || legacyPlan.anonymous.length === 0}
              onClick={purgeAnonymous} sx={{ fontSize: 12 }}
            >
              Purge anonymous ({legacyPlan.anonymous.length})
            </Button>
          )}
          {legacyPlan?.present && (
            <Button size="small" color="error" variant="outlined" disabled={busy} onClick={removeLegacy} sx={{ fontSize: 12 }}>
              Remove legacy store
            </Button>
          )}
        </Box>
        {legacyPlan && (
          legacyPlan.present
            ? legacyPlan.available
              ? (
                <Typography variant="caption" color="text.secondary" sx={{ fontSize: 12, display: 'block', mt: 0.25 }}>
                  {legacyPlan.attributable.length} attributable, {legacyPlan.anonymous.length} anonymous (review required)
                </Typography>
              )
              : (
                <Typography variant="caption" color="warning.main" sx={{ fontSize: 12, display: 'block', mt: 0.25 }}>
                  Context engine unavailable — enable it (and history consent) to migrate.
                </Typography>
              )
            : (
              <Typography variant="caption" color="text.secondary" sx={{ fontSize: 12, display: 'block', mt: 0.25 }}>
                No legacy store found.
              </Typography>
            )
        )}
      </Box>
    </Box>
  )
}