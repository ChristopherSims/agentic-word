import { useEffect, useRef, useState } from 'react'
import {
  Box, Button, Checkbox, Dialog, DialogActions, DialogContent, DialogTitle, FormControlLabel, MenuItem,
  Select, TextField, Typography
} from '@mui/material'
import { useAppStore } from '../store/app-store'
import type { WordStyleEditOp } from '../../shared/ooxml-style-edit'
import type { WordStyleSummary } from '../../shared/ooxml-style-metadata'
import { isOoxmlMutationDomainRequest } from '../../shared/ooxml-mutation'
import {
  buildDefineStyleOp, buildDocDefaultColorOp, buildDocDefaultSizeOp, buildSetDefaultOp, buildStyleMetadataOp,
  nativeMutationToast, readWordStyleSummary, submitNativeMutation, type NativeStyleDraft
} from '../utils/native-word-mutation'

/**
 * Native Word style authoring. Builds typed style edit operations from
 * conservative controls (never raw JSON), stages them as a reviewed native
 * mutation through `ooxmlMutation.prepare` and leaves publication to a later
 * Save As. The dialog closes (and the print preview closes, the review chat
 * opens) BEFORE the async prepare so the native review UI stays reachable.
 * Unknown style IDs/values are refused by the shared validators and by the
 * authoritative main-process pipeline.
 */
export function NativeWordStyleDialog({ open, onClose, onRequestReview }: {
  open: boolean
  onClose: () => void
  /** Optional parent hook fired before the async prepare (parent closes PrintPreview etc.). */
  onRequestReview?: () => void
}) {
  const owner = useAppStore(state => state.getActiveDocumentId())
  const [summary, setSummary] = useState<WordStyleSummary | null>(null)
  const [ops, setOps] = useState<WordStyleEditOp[]>([])
  const [selected, setSelected] = useState('')
  const [draft, setDraft] = useState<NativeStyleDraft>({ styleId: '', type: 'paragraph', name: '' })
  const [renameTo, setRenameTo] = useState('')
  const [parentId, setParentId] = useState('')
  const [defaultSizePt, setDefaultSizePt] = useState('')
  const [defaultColor, setDefaultColor] = useState('')
  const [pendingReview, setPendingReview] = useState(false)
  const base = useRef<{ documentId: string; json: string } | null>(null)

  useEffect(() => {
    if (!open) return
    const state = useAppStore.getState()
    const catalog = readWordStyleSummary(state.editor?.state.doc.attrs)
    setSummary(catalog ? structuredClone(catalog) : null)
    setOps([])
    setSelected('')
    setDraft({ styleId: '', type: 'paragraph', name: '' })
    setPendingReview(false)
    base.current = { documentId: state.getActiveDocumentId(), json: JSON.stringify(catalog) }
  }, [open, owner])

  const styleIds = summary?.styles.map(style => style.styleId) ?? []
  const fail = (message: string) => useAppStore.getState().addToast('error', message)
  const push = (build: () => WordStyleEditOp) => {
    // Build outside the state updater: React may evaluate updaters eagerly and
    // a throw must surface as a refusal toast, not a crashed dispatch.
    let op: WordStyleEditOp
    try { op = build() } catch (error) { fail((error as Error).message); return }
    setOps(current => [...current.slice(-63), op])
  }

  const addDraft = () => push(() => buildDefineStyleOp({
    ...draft,
    basedOn: draft.basedOn || undefined, next: draft.next || undefined, link: draft.link || undefined
  }))

  const applyRename = () => {
    if (!selected || !renameTo.trim()) return
    push(() => buildStyleMetadataOp(selected, { name: renameTo.trim() }))
  }
  const applyParent = () => {
    if (!selected) return
    push(() => buildStyleMetadataOp(selected, { basedOn: parentId || null }))
  }
  const toggleDefault = (isDefault: boolean) => {
    if (!selected) return
    push(() => buildSetDefaultOp(selected, isDefault))
  }

  /** Ordinary editor change (canonical paragraph attribute), not a native reviewed operation. */
  const assignToParagraph = () => {
    const state = useAppStore.getState(), editor = state.editor
    if (!editor || !selected || !summary?.styles.some(style => style.styleId === selected)) return
    const nodeType = editor.state.selection.$from.parent.type.name
    if (!['paragraph', 'heading'].includes(nodeType)) { fail('The cursor is not in a paragraph'); return }
    try {
      editor.commands.updateAttributes(nodeType, { wordStyleId: selected })
      state.addToast('info', `Paragraph style "${selected}" applied as a regular document edit (not part of the native review).`)
    } catch { fail('Could not assign the paragraph style here') }
  }

  const review = async () => {
    const state = useAppStore.getState()
    if (!ops.length || !base.current || !summary) return
    const current = readWordStyleSummary(state.editor?.state.doc.attrs)
    if (state.getActiveDocumentId() !== base.current.documentId || JSON.stringify(current) !== base.current.json) {
      fail('The document or style catalog changed. Reopen native Word styles.')
      return
    }
    const request = { version: 1 as const, domain: 'style' as const, ops }
    // Structural validation refuses here, before any IPC.
    if (!isOoxmlMutationDomainRequest(request)) {
      fail('Native style edits are invalid or unsupported.')
      return
    }
    const guard = { documentId: base.current.documentId }
    // Close this dialog and the print preview, and surface the review chat,
    // BEFORE awaiting the prepare so the native review UI is never blocked.
    onRequestReview?.()
    onClose()
    state.setPrintPreviewOpen(false)
    state.setChatSidebarOpen(true)
    const outcome = await submitNativeMutation(request, guard, { activeDocumentId: () => useAppStore.getState().getActiveDocumentId() })
    if (outcome.status === 'discarded') return
    const toast = nativeMutationToast(outcome)
    if (toast) useAppStore.getState().addToast(toast.type, toast.message)
    setPendingReview(outcome.status === 'prepared')
  }

  const discardPending = async () => {
    try { await window.wordapp?.ooxmlMutation?.cancel() } catch { /* pending review may not exist */ }
    setPendingReview(false)
    useAppStore.getState().addToast('info', 'Pending native style review discarded; previously accepted changes are untouched.')
  }

  const selectedEntry = summary?.styles.find(style => style.styleId === selected)
  return <Dialog open={open && base.current?.documentId === owner} onClose={onClose} fullWidth maxWidth="sm">
    <DialogTitle>Native Word styles</DialogTitle>
    <DialogContent>
      <Typography variant="body2" sx={{ mb: 2 }}>
        Captured styles from the source package. Edits are prepared as reviewed native operations; the original file
        is never overwritten — publish with Save As after accepting the review. Unknown style properties stay preserved.
      </Typography>
      {!summary && <Typography>No captured Word style catalog in this document.</Typography>}
      {summary && <>
        <Typography variant="subtitle2">Captured styles ({summary.styles.length})</Typography>
        <Select fullWidth size="small" value={selected} displayEmpty sx={{ my: 1 }}
          onChange={event => setSelected(String(event.target.value))}>
          <MenuItem value=""><em>Select a style</em></MenuItem>
          {summary.styles.slice(0, 500).map(style =>
            <MenuItem key={style.styleId} value={style.styleId}>
              {style.name || style.styleId} ({style.type}{style.isDefault ? ', default' : ''})
            </MenuItem>)}
        </Select>
        {selectedEntry && <Box sx={{ mb: 2 }}>
          <Typography variant="caption">
            ID {selectedEntry.styleId} · based on {selectedEntry.basedOn || '—'} · next {selectedEntry.next || '—'}
          </Typography>
          <Box sx={{ display: 'flex', gap: 1, mt: 1, flexWrap: 'wrap' }}>
            <TextField size="small" label="Rename style" value={renameTo} onChange={event => setRenameTo(event.target.value)} />
            <Button size="small" onClick={applyRename} disabled={!renameTo.trim()}>Queue rename</Button>
            <Select size="small" value={parentId} displayEmpty onChange={event => setParentId(String(event.target.value))}>
              <MenuItem value=""><em>No parent (clear basedOn)</em></MenuItem>
              {styleIds.filter(id => id !== selected).map(id => <MenuItem key={id} value={id}>{id}</MenuItem>)}
            </Select>
            <Button size="small" onClick={applyParent}>Queue parent change</Button>
            {selectedEntry.type !== 'numbering' && <>
              <Button size="small" onClick={() => toggleDefault(true)}>Queue make default</Button>
              {selectedEntry.isDefault && <Button size="small" onClick={() => toggleDefault(false)}>Queue unset default</Button>}
            </>}
            <Button size="small" onClick={assignToParagraph}>Apply to current paragraph</Button>
          </Box>
        </Box>}
        <Typography variant="subtitle2" sx={{ mt: 2 }}>New style</Typography>
        <Box sx={{ display: 'flex', gap: 1, flexWrap: 'wrap', mt: 1 }}>
          <TextField size="small" label="Style name" value={draft.name}
            onChange={event => setDraft({ ...draft, name: event.target.value })} />
          <TextField size="small" label="Style ID" value={draft.styleId}
            onChange={event => setDraft({ ...draft, styleId: event.target.value })} />
          <Select size="small" value={draft.type} onChange={event => setDraft({ ...draft, type: event.target.value as NativeStyleDraft['type'] })}>
            {['paragraph', 'character', 'table', 'numbering'].map(type => <MenuItem key={type} value={type}>{type}</MenuItem>)}
          </Select>
          <Select size="small" value={draft.basedOn || ''} displayEmpty
            onChange={event => setDraft({ ...draft, basedOn: String(event.target.value) })}>
            <MenuItem value=""><em>No parent</em></MenuItem>
            {styleIds.map(id => <MenuItem key={id} value={id}>{id}</MenuItem>)}
          </Select>
          <FormControlLabel control={<Checkbox size="small" checked={!!draft.bold}
            onChange={event => setDraft({ ...draft, bold: event.target.checked })} />} label="Bold" />
          <FormControlLabel control={<Checkbox size="small" checked={!!draft.italic}
            onChange={event => setDraft({ ...draft, italic: event.target.checked })} />} label="Italic" />
          <TextField size="small" label="Color #RRGGBB" value={draft.colorHex || ''} sx={{ width: 130 }}
            onChange={event => setDraft({ ...draft, colorHex: event.target.value })} />
          <TextField size="small" label="Size (pt)" type="number" value={draft.fontSizePt ?? ''} sx={{ width: 100 }}
            onChange={event => setDraft({ ...draft, fontSizePt: event.target.value === '' ? undefined : Number(event.target.value) })} />
          <Select size="small" value={draft.alignment || ''} displayEmpty
            onChange={event => setDraft({ ...draft, alignment: (event.target.value || undefined) as NativeStyleDraft['alignment'] })}>
            <MenuItem value=""><em>No alignment</em></MenuItem>
            {['left', 'center', 'right', 'justify'].map(value => <MenuItem key={value} value={value}>{value}</MenuItem>)}
          </Select>
          <TextField size="small" label="Space before (pt)" type="number" value={draft.spacingBeforePt ?? ''} sx={{ width: 140 }}
            onChange={event => setDraft({ ...draft, spacingBeforePt: event.target.value === '' ? undefined : Number(event.target.value) })} />
          <TextField size="small" label="Space after (pt)" type="number" value={draft.spacingAfterPt ?? ''} sx={{ width: 140 }}
            onChange={event => setDraft({ ...draft, spacingAfterPt: event.target.value === '' ? undefined : Number(event.target.value) })} />
          <Button size="small" onClick={addDraft} disabled={!draft.name.trim() || !draft.styleId.trim()}>Queue new style</Button>
        </Box>
        <Typography variant="subtitle2" sx={{ mt: 2 }}>Document defaults</Typography>
        <Box sx={{ display: 'flex', gap: 1, mt: 1, flexWrap: 'wrap' }}>
          <TextField size="small" label="Default size (pt)" type="number" value={defaultSizePt} sx={{ width: 150 }}
            onChange={event => setDefaultSizePt(event.target.value)} />
          <Button size="small" disabled={defaultSizePt === ''}
            onClick={() => push(() => buildDocDefaultSizeOp(Number(defaultSizePt)))}>Queue default size</Button>
          <TextField size="small" label="Default color #RRGGBB" value={defaultColor} sx={{ width: 170 }}
            onChange={event => setDefaultColor(event.target.value)} />
          <Button size="small" disabled={!defaultColor}
            onClick={() => push(() => buildDocDefaultColorOp(defaultColor))}>Queue default color</Button>
        </Box>
        {!!ops.length && <Box sx={{ mt: 2 }}>
          <Typography variant="subtitle2">Queued native operations ({ops.length})</Typography>
          {ops.map((op, index) => <Typography key={index} variant="caption" component="div">
            {op.op}: {'styleId' in op ? op.styleId : op.tag}
          </Typography>)}
          <Button size="small" onClick={() => setOps([])}>Clear queue</Button>
        </Box>}
      </>}
    </DialogContent>
    <DialogActions>
      {pendingReview && <Button onClick={discardPending}>Discard pending review</Button>}
      <Button onClick={onClose}>Close</Button>
      <Button disabled={!ops.length} onClick={review} variant="contained">Review native style changes</Button>
    </DialogActions>
  </Dialog>
}
