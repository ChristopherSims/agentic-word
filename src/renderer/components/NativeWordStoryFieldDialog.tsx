import React, { useEffect, useRef, useState } from 'react'
import { Alert, Button, Dialog, DialogActions, DialogContent, DialogTitle, MenuItem, TextField } from '@mui/material'
import { isWordStoryFields, type WordStoryFields } from '../../shared/ooxml-story-fields'
import { isWordStoryFieldOperation, type WordStoryFieldKind, type WordStoryFieldOperation } from '../../shared/word-story-fields'
import { useAppStore } from '../store/app-store'
import { nativeMutationToast, submitNativeMutation } from '../utils/native-word-mutation'

export function NativeWordStoryFieldDialog({ open, onClose, onRequestReview }: {
  open: boolean; onClose: () => void; onRequestReview?: () => void
}) {
  const base = useRef<{ documentId: string; json: string } | null>(null)
  const [catalog, setCatalog] = useState<WordStoryFields | null>(null)
  const [storyIndex, setStoryIndex] = useState(0)
  const [action, setAction] = useState('author')
  const [kind, setKind] = useState<WordStoryFieldKind>('page')
  const [block, setBlock] = useState(1)
  const [fieldId, setFieldId] = useState('')
  const [bookmark, setBookmark] = useState('')
  const [cached, setCached] = useState('1')
  const [reason, setReason] = useState('')
  const [error, setError] = useState('')
  useEffect(() => {
    if (!open) return
    const state = useAppStore.getState(), model = state.editor?.getJSON()
    base.current = model ? { documentId: state.getActiveDocumentId(), json: JSON.stringify(model) } : null
    setCatalog(isWordStoryFields(model?.attrs?.wordStoryFields) ? model.attrs.wordStoryFields : null)
    setStoryIndex(0); setFieldId(''); setError('')
  }, [open])
  const story = catalog?.stories[storyIndex]
  const submit = async () => {
    const state = useAppStore.getState(), capture = base.current
    if (!story || !capture || state.getActiveDocumentId() !== capture.documentId ||
      JSON.stringify(state.editor?.getJSON()) !== capture.json) {
      setError('The document changed. Reopen story fields.'); return
    }
    let operation: WordStoryFieldOperation
    if (action === 'author') {
      operation = { op: 'story-field-author', scope: story.scope,
        blockId: story.blockIds[block - 1],
        params: { kind, ...(kind === 'ref' ? { bookmark } : {}), ...(kind === 'toc' ? { levels: { from: 1, to: 3 } } : {}) },
        cached, form: 'complex' }
    } else if (action === 'manual') {
      operation = { op: 'story-field-cache-manual', scope: story.scope, id: fieldId, cached, reason }
    } else {
      const field = story.fields.fields.find(field => field.id === fieldId)
      if (!field || !['ref', 'toc', 'page', 'numPages'].includes(field.kind)) {
        setError('This field has no supported verified cache derivation.'); return
      }
      const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(capture.json))
      const revision = Array.from(new Uint8Array(digest), byte => byte.toString(16).padStart(2, '0')).join('')
      operation = { op: 'story-field-cache', scope: story.scope, id: fieldId, cached,
        binding: { revision, derivation: field.kind === 'ref' ? 'reference'
          : field.kind === 'toc' ? 'recalculation' : 'layout' } }
    }
    if (!isWordStoryFieldOperation(operation)) {
      setError('Invalid field parameters, paragraph, cache or manual reason.'); return
    }
    if (useAppStore.getState().getActiveDocumentId() !== capture.documentId ||
      JSON.stringify(useAppStore.getState().editor?.getJSON()) !== capture.json) {
      setError('The document changed. Reopen story fields.'); return
    }
    onRequestReview?.(); onClose()
    state.setPrintPreviewOpen(false); state.setChatSidebarOpen(true)
    try {
      const result = await submitNativeMutation({ version: 1, domain: 'storyField', operation },
        { documentId: capture.documentId }, { activeDocumentId: () => useAppStore.getState().getActiveDocumentId() })
      const toast = nativeMutationToast(result)
      if (toast) useAppStore.getState().addToast(toast.type, toast.message)
    } catch (error) {
      useAppStore.getState().addToast('error', `Story field change failed: ${(error as Error).message}`)
    }
  }
  return <Dialog open={open} onClose={onClose} maxWidth="sm" fullWidth>
    <DialogTitle>Native story fields</DialogTitle>
    <DialogContent>
      <Alert severity="info">Instructions are derived from typed choices, never executed. Manual caches are not verified.
        TOC page numbers and PAGE/NUMPAGES values are verified only against a trusted main-measured layout;
        ambiguous repeated PAGE values and unsupported layout refuse. Publish accepted changes with Save As.</Alert>
      {error && <Alert severity="error">{error}</Alert>}
      {!story ? <Alert severity="warning">No captured header/footer story is available. Create a document-owned story first.</Alert> : <>
        <TextField select fullWidth label="Captured story" value={storyIndex} onChange={event => { setStoryIndex(Number(event.target.value)); setFieldId('') }}>
          {catalog!.stories.map((item, index) => <MenuItem key={item.scope.partName} value={index}>{item.scope.kind} {item.scope.variant}</MenuItem>)}
        </TextField>
        <TextField select fullWidth label="Field action" value={action} onChange={event => setAction(event.target.value)}>
          <MenuItem value="author">Author typed field</MenuItem><MenuItem value="manual">Manual cache, with reason</MenuItem>
          <MenuItem value="verified">Verify source or measured cache</MenuItem>
        </TextField>
        {action === 'author' ? <>
          <TextField select fullWidth label="Field kind" value={kind} onChange={event => setKind(event.target.value as WordStoryFieldKind)}>
            <MenuItem value="page">PAGE</MenuItem><MenuItem value="numPages">NUMPAGES</MenuItem><MenuItem value="ref">REF</MenuItem><MenuItem value="toc">TOC, heading levels 1–3</MenuItem>
          </TextField>
          <TextField label="Story paragraph number" type="number" value={block} onChange={event => setBlock(Number(event.target.value))} />
          {kind === 'ref' && <TextField label="Existing bookmark" value={bookmark} onChange={event => setBookmark(event.target.value)} />}
        </> : <TextField select fullWidth label="Captured field" value={fieldId} onChange={event => setFieldId(event.target.value)}>
          {story.fields.fields.map(field => <MenuItem key={field.id} value={field.id} disabled={field.readOnly}>{field.id}: {field.kind}</MenuItem>)}
        </TextField>}
        <TextField fullWidth multiline label="Cached display" value={cached} onChange={event => setCached(event.target.value)} />
        {action === 'manual' && <TextField fullWidth label="Manual cache reason" value={reason} onChange={event => setReason(event.target.value)} />}
      </>}
    </DialogContent>
    <DialogActions><Button onClick={onClose}>Cancel</Button><Button disabled={!story} onClick={() => void submit()}>Review story field change</Button></DialogActions>
  </Dialog>
}
