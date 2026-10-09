import { useEffect, useRef, useState } from 'react'
import { Dialog, DialogTitle, DialogContent, DialogActions, Button, Typography, TextField, Box, MenuItem, Select } from '@mui/material'
import { useAppStore } from '../store/app-store'
import { isWordAnnotations, isWordFields, type WordAnnotations, type WordFields } from '../../shared/ooxml-annotations'
import { isOoxmlMutationDomainRequest } from '../../shared/ooxml-mutation'
import { editWordCommentText } from '../utils/word-comment-edit'
import {
  buildCitationAuthorOp, buildCommentCreateOp, buildCommentDeleteOp, buildCommentMoveOp, buildFieldCacheOp,
  buildRevisionResolveOp, nativeMutationToast, submitNativeMutation
} from '../utils/native-word-mutation'
import type { WordCatalogOperation } from '../../shared/ooxml-annotations'

export function NativeWordCatalogDialog({ open, onClose, onRequestReview }: {
  open: boolean
  onClose: () => void
  /** Optional parent hook fired before the async prepare (parent closes PrintPreview etc.). */
  onRequestReview?: () => void
}) {
  const owner = useAppStore(state => state.getActiveDocumentId())
  const [annotations, setAnnotations] = useState<WordAnnotations | null>(null)
  const [fields, setFields] = useState<WordFields | null>(null)
  const [pendingReview, setPendingReview] = useState(false)
  // Native operation form state (typed controls; no raw JSON anywhere).
  const [opKind, setOpKind] = useState<'comment-create' | 'comment-delete' | 'comment-move' | 'revision-resolve' | 'field-cache' | 'citation-author'>('comment-create')
  const [opTarget, setOpTarget] = useState('')
  const [opBlockId, setOpBlockId] = useState('')
  const [opStart, setOpStart] = useState('')
  const [opEnd, setOpEnd] = useState('')
  const [opText, setOpText] = useState('')
  const [opAuthor, setOpAuthor] = useState('')
  const [opAction, setOpAction] = useState<'accept' | 'reject'>('accept')
  const [citeTag, setCiteTag] = useState('')
  const [citeType, setCiteType] = useState('Book')
  const [citeTitle, setCiteTitle] = useState('')
  const [citeYear, setCiteYear] = useState('')
  const base = useRef<{ documentId: string; json: string } | null>(null)
  useEffect(() => {
    if (!open) return
    const state = useAppStore.getState(), attrs = state.editor?.state.doc.attrs
    const catalog = isWordAnnotations(attrs?.wordAnnotations) ? attrs.wordAnnotations : null
    setAnnotations(catalog ? structuredClone(catalog) : null)
    setFields(isWordFields(attrs?.wordFields) ? structuredClone(attrs.wordFields) : null)
    setPendingReview(false)
    base.current = { documentId: state.getActiveDocumentId(), json: JSON.stringify(catalog) }
  }, [open, owner])
  const save = () => {
    const state = useAppStore.getState(), editor = state.editor
    if (!editor || !annotations || !base.current) return
    const current = isWordAnnotations(editor.state.doc.attrs.wordAnnotations) ? editor.state.doc.attrs.wordAnnotations : null
    if (state.getActiveDocumentId() !== base.current.documentId || JSON.stringify(current) !== base.current.json) {
      state.addToast('error', 'The document or annotation catalog changed. Reopen native Word annotations.')
      return
    }
    if (!isWordAnnotations(annotations)) { state.addToast('error', 'Invalid native Word comment text'); return }
    editor.commands.command(({ tr }) => { tr.setDocAttribute('wordAnnotations', annotations); return true })
    onClose()
  }

  const buildOperation = (): WordCatalogOperation => {
    const start = Number(opStart), end = Number(opEnd)
    switch (opKind) {
      case 'comment-create':
        return buildCommentCreateOp({
          id: `comment-${Date.now().toString(36)}`, blockId: opBlockId, start, end, author: opAuthor, text: opText
        })
      case 'comment-delete': return buildCommentDeleteOp(opTarget)
      case 'comment-move': return buildCommentMoveOp(opTarget, opBlockId, start, end)
      case 'revision-resolve': return buildRevisionResolveOp(opTarget, opAction)
      case 'field-cache': {
        const field = fields?.fields.find(candidate => candidate.id === opTarget)
        if (!field) throw new Error('Select a field')
        return buildFieldCacheOp(field, opText)
      }
      case 'citation-author':
        return buildCitationAuthorOp({
          blockId: opBlockId, tag: citeTag, sourceType: citeType, title: citeTitle,
          author: opAuthor, year: citeYear, displayText: opText
        })
    }
  }

  const reviewOperation = async () => {
    const state = useAppStore.getState()
    if (!base.current) return
    let operation: WordCatalogOperation
    try { operation = buildOperation() } catch (error) {
      state.addToast('error', (error as Error).message)
      return
    }
    const request = { version: 1 as const, domain: 'annotation' as const, operation }
    if (!isOoxmlMutationDomainRequest(request)) {
      state.addToast('error', 'Native operation is invalid or unsupported.')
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
    useAppStore.getState().addToast('info', 'Pending native review discarded; previously accepted changes are untouched.')
  }

  const commentTargets = annotations?.comments ?? []
  const revisionTargets = annotations?.revisions ?? []
  const editableFields = fields?.fields.filter(field => !field.readOnly) ?? []
  return <Dialog open={open && base.current?.documentId === owner} onClose={onClose} fullWidth maxWidth="sm">
    <DialogTitle>Native Word annotations</DialogTitle>
    <DialogContent>
      <Typography variant="body2" sx={{ mb: 2 }}>Plain comment bodies are editable. Native ranges, revision resolution and field instructions remain read-only here.</Typography>
      {!annotations?.comments.length && <Typography>No imported native comments.</Typography>}
      {annotations?.comments.slice(0, 100).map((comment, index) => <TextField key={comment.id} fullWidth multiline sx={{ my: 1 }}
        label={`Native comment ${index + 1}`} helperText={comment.author || 'Unknown author'}
        value={comment.text} disabled={!comment.editableBody} onChange={event => {
          try { setAnnotations(editWordCommentText(annotations, index, event.target.value)) }
          catch { useAppStore.getState().addToast('error', 'Comment text is invalid or exceeds its limit') }
        }} />)}
      {!!annotations?.revisions.length && <Typography>{annotations.revisions.length} native tracked revisions, preserved read-only.</Typography>}
      {!!fields?.fields.length && <Box sx={{ mt: 2 }}><Typography variant="subtitle2">Native fields</Typography>
        <Typography variant="caption">Cached display only. Instructions are never executed or treated as verified citation evidence.</Typography>
        {fields.fields.slice(0, 100).map(field => <Box key={field.id} sx={{ my: 1 }}>
          <Typography variant="body2">{field.kind}: {field.cached ?? '(no cached result)'}</Typography>
          <Typography variant="caption" component="pre" sx={{ whiteSpace: 'pre-wrap' }}>{field.instruction}</Typography>
        </Box>)}
      </Box>}

      <Box sx={{ mt: 3, borderTop: 1, borderColor: 'divider', pt: 2 }}>
        <Typography variant="subtitle2">Review native operations</Typography>
        <Typography variant="caption" sx={{ display: 'block', mb: 1 }}>
          Single-operation requests prepared through the native review. Unsupported scopes (story fields, raw
          instructions, complex ranges) refuse. Nothing is written to disk; publish with Save As after accepting.
        </Typography>
        <Select size="small" fullWidth value={opKind} onChange={event => setOpKind(event.target.value as typeof opKind)} sx={{ mb: 1 }}>
          <MenuItem value="comment-create">Create comment (single anchor)</MenuItem>
          <MenuItem value="comment-delete">Delete comment</MenuItem>
          <MenuItem value="comment-move">Move comment anchor</MenuItem>
          <MenuItem value="revision-resolve">Accept/reject tracked revision</MenuItem>
          <MenuItem value="field-cache">Refresh PAGE/NUMPAGES field cache</MenuItem>
          <MenuItem value="citation-author">Author citation source</MenuItem>
        </Select>
        {['comment-delete', 'comment-move'].includes(opKind) && (commentTargets.length ?
          <Select size="small" fullWidth value={opTarget} displayEmpty onChange={event => setOpTarget(String(event.target.value))} sx={{ mb: 1 }}>
            <MenuItem value=""><em>Select comment</em></MenuItem>
            {commentTargets.map(comment => <MenuItem key={comment.id} value={comment.id}>{comment.id}</MenuItem>)}
          </Select> :
          <Typography variant="caption" sx={{ display: 'block', mb: 1 }}>No imported comments to target.</Typography>)}
        {opKind === 'revision-resolve' && (revisionTargets.length ?
          <Box sx={{ display: 'flex', gap: 1, mb: 1 }}>
            <Select size="small" fullWidth value={opTarget} displayEmpty onChange={event => setOpTarget(String(event.target.value))}>
              <MenuItem value=""><em>Select revision</em></MenuItem>
              {revisionTargets.map(revision => <MenuItem key={revision.id} value={revision.id}>{revision.id} ({revision.kind})</MenuItem>)}
            </Select>
            <Select size="small" value={opAction} onChange={event => setOpAction(event.target.value as 'accept' | 'reject')}>
              <MenuItem value="accept">Accept</MenuItem><MenuItem value="reject">Reject</MenuItem>
            </Select>
          </Box> :
          <Typography variant="caption" sx={{ display: 'block', mb: 1 }}>No imported revisions to resolve.</Typography>)}
        {opKind === 'field-cache' && (editableFields.length ?
          <Select size="small" fullWidth value={opTarget} displayEmpty onChange={event => setOpTarget(String(event.target.value))} sx={{ mb: 1 }}>
            <MenuItem value=""><em>Select field (PAGE/NUMPAGES only)</em></MenuItem>
            {editableFields.map(field => <MenuItem key={field.id} value={field.id} disabled={!['page', 'numPages'].includes(field.kind)}>
              {field.id} ({field.kind}{['page', 'numPages'].includes(field.kind) ? '' : ' — read-only'})
            </MenuItem>)}
          </Select> :
          <Typography variant="caption" sx={{ display: 'block', mb: 1 }}>No editable native fields captured.</Typography>)}
        {['comment-create', 'comment-move', 'citation-author'].includes(opKind) &&
          <Box sx={{ display: 'flex', gap: 1, mb: 1, flexWrap: 'wrap' }}>
            <TextField size="small" label="Paragraph block ID" value={opBlockId} onChange={event => setOpBlockId(event.target.value)} />
            {opKind !== 'citation-author' && <>
              <TextField size="small" label="Start offset" type="number" value={opStart} sx={{ width: 110 }}
                onChange={event => setOpStart(event.target.value)} />
              <TextField size="small" label="End offset" type="number" value={opEnd} sx={{ width: 110 }}
                onChange={event => setOpEnd(event.target.value)} />
            </>}
          </Box>}
        {['comment-create', 'citation-author'].includes(opKind) &&
          <TextField size="small" fullWidth label={opKind === 'comment-create' ? 'Author (optional)' : 'Source author (optional)'}
            value={opAuthor} onChange={event => setOpAuthor(event.target.value)} sx={{ mb: 1 }} />}
        {opKind === 'citation-author' && <Box sx={{ display: 'flex', gap: 1, mb: 1, flexWrap: 'wrap' }}>
          <TextField size="small" label="Citation tag" value={citeTag} onChange={event => setCiteTag(event.target.value)} />
          <Select size="small" value={citeType} onChange={event => setCiteType(String(event.target.value))}>
            {['Book', 'BookSection', 'JournalArticle', 'ArticleInPeriodical', 'ConferenceProceedings', 'Report', 'WebSite', 'DocumentFromInternetSite', 'Misc']
              .map(type => <MenuItem key={type} value={type}>{type}</MenuItem>)}
          </Select>
          <TextField size="small" label="Title" value={citeTitle} onChange={event => setCiteTitle(event.target.value)} />
          <TextField size="small" label="Year" value={citeYear} sx={{ width: 100 }} onChange={event => setCiteYear(event.target.value)} />
        </Box>}
        {['comment-create', 'field-cache', 'citation-author'].includes(opKind) &&
          <TextField size="small" fullWidth multiline sx={{ mb: 1 }}
            label={opKind === 'comment-create' ? 'Comment text' : opKind === 'field-cache' ? 'Cached display value' : 'Cached citation display text'}
            value={opText} onChange={event => setOpText(event.target.value)} />}
      </Box>
    </DialogContent>
    <DialogActions>
      {pendingReview && <Button onClick={discardPending}>Discard pending review</Button>}
      <Button onClick={onClose}>Cancel</Button>
      <Button onClick={reviewOperation}>Review native operation</Button>
      <Button disabled={!annotations} onClick={save}>Apply comment text</Button>
    </DialogActions>
  </Dialog>
}
