import { useEffect, useRef, useState } from 'react'
import { Dialog, DialogTitle, DialogContent, DialogActions, Button, Checkbox, FormControlLabel, Typography, TextField, Box, MenuItem, Select } from '@mui/material'
import { useAppStore } from '../store/app-store'
import { isWordAnnotations, isWordCatalogOperation, isWordFields, type WordAnnotations, type WordFields } from '../../shared/ooxml-annotations'
import { isOoxmlMutationDomainRequest } from '../../shared/ooxml-mutation'
import { editWordCommentText } from '../utils/word-comment-edit'
import {
  buildCitationAuthorOp, buildCommentCreateOp, buildCommentDeleteOp, buildCommentMoveOp, buildCommentReanchorOp,
  buildCommentReplyOp,
  buildFieldCacheOp, buildRevisionResolveOp, nativeMutationToast, submitNativeMutation
} from '../utils/native-word-mutation'
import type { WordCatalogOperation } from '../../shared/ooxml-annotations'
import { flattenWordCommentBody, plainTextWordCommentBody, type WordCommentBody } from '../../shared/ooxml-comment-body'
import { NativeCommentBodyEditor } from './NativeCommentBodyEditor'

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
  const [opKind, setOpKind] = useState<'comment-create' | 'comment-create-range' | 'comment-reply' | 'comment-reanchor' | 'comment-delete' | 'comment-body' | 'comment-move' | 'comment-move-range' | 'comment-status' | 'revision-resolve' | 'revision-insert' | 'revision-delete-range' | 'field-cache' | 'citation-author'>('comment-create')
  const [opCommentStatus, setOpCommentStatus] = useState<'open' | 'resolved'>('resolved')
  const [opTarget, setOpTarget] = useState('')
  const [opParentTarget, setOpParentTarget] = useState('')
  const [opBlockId, setOpBlockId] = useState('')
  const [opEndBlockId, setOpEndBlockId] = useState('')
  const [opStart, setOpStart] = useState('')
  const [opEnd, setOpEnd] = useState('')
  const [opText, setOpText] = useState('')
  const [useRichBody, setUseRichBody] = useState(false)
  const [opRichBody, setOpRichBody] = useState<WordCommentBody>(() => plainTextWordCommentBody(''))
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
    const richBody = useRichBody ? opRichBody : undefined
    const commentText = richBody ? flattenWordCommentBody(richBody) : opText
    switch (opKind) {
      case 'comment-create':
        return { ...buildCommentCreateOp({
          id: `comment-${Date.now().toString(36)}`, blockId: opBlockId, start, end, author: opAuthor, text: commentText
        }), ...(richBody ? { body: richBody } : {}) }
      case 'comment-create-range': {
        const op: WordCatalogOperation = {
          op: 'comment-create-range', id: `comment-${Date.now().toString(36)}`,
          startBlockId: opBlockId, startOffset: start, endBlockId: opEndBlockId, endOffset: end,
          author: opAuthor.trim() || null, initials: null, date: null, text: commentText,
          ...(richBody ? { body: richBody } : {})
        }
        if (!isWordCatalogOperation(op)) throw new Error('Enter two paragraph block IDs and integer offsets (0 ≤ start ≤ end)')
        return op
      }
      case 'comment-reply': {
        const parent = annotations?.comments.find(comment => comment.id === opTarget)
        // A classic parent (no captured thread) gains its thread identity
        // through the deterministic bootstrap in the main process.
        if (!parent) throw new Error('Select a comment to answer')
        return { ...buildCommentReplyOp({
          id: `comment-${Date.now().toString(36)}`, parentId: parent.id, author: opAuthor, text: commentText
        }), ...(richBody ? { body: richBody } : {}) }
      }
      case 'comment-body': {
        const op: WordCatalogOperation = { op: 'comment-body', id: opTarget, body: opRichBody }
        if (!isWordCatalogOperation(op)) throw new Error('Select a comment and enter a bounded rich body')
        return op
      }
      case 'comment-reanchor': return buildCommentReanchorOp(opTarget, opParentTarget)
      case 'comment-delete': return buildCommentDeleteOp(opTarget)
      case 'comment-move': return buildCommentMoveOp(opTarget, opBlockId, start, end)
      case 'comment-move-range': {
        const op: WordCatalogOperation = {
          op: 'comment-move-range', id: opTarget,
          startBlockId: opBlockId, startOffset: start, endBlockId: opEndBlockId, endOffset: end
        }
        if (!isWordCatalogOperation(op)) throw new Error('Select a comment and enter two paragraph block IDs and integer offsets')
        return op
      }
      case 'comment-status': {
        const op: WordCatalogOperation = { op: 'comment-status', id: opTarget, status: opCommentStatus }
        if (!isWordCatalogOperation(op)) throw new Error('Select a comment and a status')
        return op
      }
      case 'revision-resolve': {
        if (selectedRevision?.resolvableActions && !selectedRevision.resolvableActions.includes(opAction)) {
          throw new Error(selectedRevision.kind === 'numbering'
            ? 'This numbering revision records only the previous display label; the original numbering cannot be reconstructed on reject'
            : `This revision only proves the ${selectedRevision.resolvableActions[0]} direction; the other is preserved read-only`)
        }
        return buildRevisionResolveOp(opTarget, opAction)
      }
      case 'revision-insert': {
        const op: WordCatalogOperation = {
          op: 'revision-insert', id: `revision-${Date.now().toString(36)}`,
          blockId: opBlockId, offset: start, text: opText,
          author: opAuthor.trim() || null, date: null
        }
        if (!isWordCatalogOperation(op)) throw new Error('Enter a paragraph block ID, an integer offset and the inserted text')
        return op
      }
      case 'revision-delete-range': {
        const op: WordCatalogOperation = {
          op: 'revision-delete-range', id: `revision-${Date.now().toString(36)}`,
          startBlockId: opBlockId, startOffset: start, endBlockId: opEndBlockId, endOffset: end,
          author: opAuthor.trim() || null, date: null
        }
        if (!isWordCatalogOperation(op)) throw new Error('Enter two block IDs and integer offsets (0 ≤ start ≤ end)')
        return op
      }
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

  // The rich-body editor edits the comment's canonical captured body (never a
  // fresh guess); a comment without one starts from its plain projection.
  useEffect(() => {
    if (opKind !== 'comment-body') return
    const comment = annotations?.comments.find(entry => entry.id === opTarget)
    setOpRichBody(comment?.body ? structuredClone(comment.body) : plainTextWordCommentBody(comment?.text ?? ''))
  }, [opKind, opTarget]) // eslint-disable-line react-hooks/exhaustive-deps
  const commentTargets = annotations?.comments ?? []
  const revisionTargets = annotations?.revisions.filter(revision => !revision.readOnly) ?? []
  const selectedRevision = revisionTargets.find(revision => revision.id === opTarget)
  const editableFields = fields?.fields.filter(field => !field.readOnly) ?? []
  // Any captured reply is reanchorable; a non-leaf reply carries its whole
  // captured subtree along, so the new parent must not hang inside it.
  const replyTargets = commentTargets.filter(comment => comment.thread?.paraIdParent != null)
  // Paragraph identities inside the selected reply's subtree (the reply's own
  // identity included): none of them may become the new parent.
  const replySubtreeParaIds = (() => {
    const selected = replyTargets.find(reply => reply.id === opTarget)?.thread?.paraId
    if (!selected) return new Set<string>()
    const subtree = new Set<string>([selected])
    const frontier = [selected]
    while (frontier.length) {
      for (const comment of commentTargets) {
        const thread = comment.thread
        if (thread && thread.paraIdParent === frontier[0] && !subtree.has(thread.paraId)) {
          subtree.add(thread.paraId)
          frontier.push(thread.paraId)
        }
      }
      frontier.shift()
    }
    return subtree
  })()
  return <Dialog open={open && base.current?.documentId === owner} onClose={onClose} fullWidth maxWidth="sm">
    <DialogTitle>Native Word annotations</DialogTitle>
    <DialogContent>
      <Typography variant="body2" sx={{ mb: 2 }}>Plain comment text is editable below. Rich bodies, native ranges and revision decisions use the source-bound review controls.</Typography>
      {!annotations?.comments.length && <Typography>No imported native comments.</Typography>}
      {annotations?.comments.slice(0, 100).map((comment, index) => <TextField key={comment.id} fullWidth multiline sx={{ my: 1 }}
        label={`Native ${comment.thread?.paraIdParent ? 'reply' : 'comment'} ${index + 1}`}
        helperText={[comment.author || 'Unknown author', comment.thread?.paraIdParent ? `Reply to paragraph ${comment.thread.paraIdParent}` : ''].filter(Boolean).join(', ')}
        value={comment.text} disabled={!comment.editableBody} onChange={event => {
          try {
            const edited = editWordCommentText(annotations, index, event.target.value)
            // The flat rewrite re-renders the definition from text alone, so
            // the stale canonical body claim is dropped; publication
            // recaptures the exact body from the reimported definition.
            delete edited.comments[index].body
            setAnnotations(edited)
          }
          catch { useAppStore.getState().addToast('error', 'Comment text is invalid or exceeds its limit') }
        }} />)}
      {!!annotations?.revisions.length && <Typography>{annotations.revisions.length} native tracked revisions
        {revisionTargets.length ? `, ${revisionTargets.length} resolvable against the exact source object` : ', preserved read-only'}.</Typography>}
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
          Single-operation requests prepared through the native review. Multi-block comment ranges are source-bound
          across paragraphs (and table-spanning where provable). Resolve/reopen rewrites the captured
          `w15:done` flag; a plain classic comment first gains a verified single-paragraph thread identity.
          Replies target comments whose captured modern-comment thread proves the exact
          parent paragraph; a classic comment gains its thread identity through a deterministic bootstrap, and a
          captured reply can relocate its captured parent linkage (definition-only; its subtree moves with it).
          Tracked revisions resolve when the source proves the exact object (run text, property snapshot, table
          row/cell, paragraph mark, proven move pair, snapshot-backed numbering history); a proven paragraph-mark
          resolution merges the two adjacent paragraphs, and a bare numbering marker (display label only) accepts
          but never restores the previous numbering. Unsupported scopes (story fields, raw instructions,
          non-canonical ranges, ambiguous thread linkages) refuse. Nothing is written to disk; publish with
          Save As after accepting.
        </Typography>
        <Select size="small" fullWidth value={opKind} onChange={event => setOpKind(event.target.value as typeof opKind)} sx={{ mb: 1 }}>
          <MenuItem value="comment-create">Create comment (single anchor)</MenuItem>
          <MenuItem value="comment-create-range">Create comment (multi-block range)</MenuItem>
          <MenuItem value="comment-reply">Reply to comment (thread)</MenuItem>
          <MenuItem value="comment-reanchor">Reanchor reply (thread linkage)</MenuItem>
          <MenuItem value="comment-delete">Delete comment</MenuItem>
          <MenuItem value="comment-body">Replace rich comment body</MenuItem>
          <MenuItem value="comment-move">Move comment anchor</MenuItem>
          <MenuItem value="comment-move-range">Move comment (multi-block range)</MenuItem>
          <MenuItem value="comment-status">Resolve/reopen comment</MenuItem>
          <MenuItem value="revision-resolve">Accept/reject tracked revision</MenuItem>
          <MenuItem value="revision-insert">Insert tracked text (at offset)</MenuItem>
          <MenuItem value="revision-delete-range">Mark tracked deletion (multi-block range)</MenuItem>
          <MenuItem value="field-cache">Refresh PAGE/NUMPAGES field cache</MenuItem>
          <MenuItem value="citation-author">Author citation source</MenuItem>
        </Select>
        {['comment-delete', 'comment-body', 'comment-move', 'comment-move-range'].includes(opKind) && (commentTargets.length ?
          <Select size="small" fullWidth value={opTarget} displayEmpty onChange={event => setOpTarget(String(event.target.value))} sx={{ mb: 1 }}>
            <MenuItem value=""><em>Select comment</em></MenuItem>
            {commentTargets.map(comment => <MenuItem key={comment.id} value={comment.id}>{comment.id}</MenuItem>)}
          </Select> :
          <Typography variant="caption" sx={{ display: 'block', mb: 1 }}>No imported comments to target.</Typography>)}
        {opKind === 'comment-reply' && (commentTargets.length ?
          <Select size="small" fullWidth value={opTarget} displayEmpty onChange={event => setOpTarget(String(event.target.value))} sx={{ mb: 1 }}>
            <MenuItem value=""><em>Select comment to answer</em></MenuItem>
            {commentTargets.map(comment => <MenuItem key={comment.id} value={comment.id}>
              {comment.id}{comment.thread?.paraIdParent ? ' (reply)' : comment.thread ? '' : ' (classic)'}{` (${comment.status})`}
            </MenuItem>)}
          </Select> :
          <Typography variant="caption" sx={{ display: 'block', mb: 1 }}>
            No imported comments. Replies target a captured modern-comment thread or a classic comment whose
            single-paragraph thread identity the main process can bootstrap exactly.
          </Typography>)}
        {opKind === 'comment-reanchor' && (replyTargets.length ? <>
          <Box sx={{ display: 'flex', gap: 1, mb: 1 }}>
            <Select size="small" fullWidth value={opTarget} displayEmpty onChange={event => setOpTarget(String(event.target.value))}>
              <MenuItem value=""><em>Select reply to reanchor</em></MenuItem>
              {replyTargets.map(comment => <MenuItem key={comment.id} value={comment.id}>
                {comment.id} (parent {comment.thread!.paraIdParent})
              </MenuItem>)}
            </Select>
            <Select size="small" fullWidth value={opParentTarget} displayEmpty onChange={event => setOpParentTarget(String(event.target.value))}>
              <MenuItem value=""><em>New parent comment</em></MenuItem>
              {commentTargets.filter(comment => comment.thread && comment.id !== opTarget &&
                !replySubtreeParaIds.has(comment.thread.paraId) &&
                comment.thread.paraId !== replyTargets.find(reply => reply.id === opTarget)?.thread?.paraIdParent)
                .map(comment => <MenuItem key={comment.id} value={comment.id}>
                  {comment.id}{comment.thread?.paraIdParent ? ' (reply)' : ''}
                </MenuItem>)}
            </Select>
          </Box>
          <Typography variant="caption" sx={{ display: 'block', mb: 1 }}>
            Only the reply's captured parent linkage moves; a non-leaf reply carries its whole captured subtree
            along (its replies keep pointing at it). A parent chain that is not captured, or a relocation onto the
            reply's own subtree, refuses in the main process as a thread cycle.
          </Typography>
        </> :
          <Typography variant="caption" sx={{ display: 'block', mb: 1 }}>
            No reanchorable reply. Reanchoring requires a captured modern-comment reply with a captured parent
            linkage.
          </Typography>)}
        {opKind === 'comment-status' && (commentTargets.some(comment =>
          comment.thread ? comment.thread.paraIdParent === null : comment.editableBody) ?
          <Box sx={{ display: 'flex', gap: 1, mb: 1 }}>
            <Select size="small" fullWidth value={opTarget} displayEmpty onChange={event => setOpTarget(String(event.target.value))}>
              <MenuItem value=""><em>Select comment</em></MenuItem>
              {commentTargets.filter(comment => comment.thread ? comment.thread.paraIdParent === null : comment.editableBody)
                .map(comment => <MenuItem key={comment.id} value={comment.id}>
                  {comment.id} ({comment.status})
                </MenuItem>)}
            </Select>
            <Select size="small" value={opCommentStatus} onChange={event => setOpCommentStatus(event.target.value as 'open' | 'resolved')}>
              <MenuItem value="resolved">Resolve</MenuItem><MenuItem value="open">Reopen</MenuItem>
            </Select>
          </Box> :
          <Typography variant="caption" sx={{ display: 'block', mb: 1 }}>
            No resolvable comments. Replies and unsupported comment bodies stay preserved read-only.
          </Typography>)}
        {opKind === 'revision-resolve' && (revisionTargets.length ?
          <Box sx={{ display: 'flex', gap: 1, mb: 1 }}>
            <Select size="small" fullWidth value={opTarget} displayEmpty onChange={event => setOpTarget(String(event.target.value))}>
              <MenuItem value=""><em>Select revision</em></MenuItem>
              {revisionTargets.map(revision => <MenuItem key={revision.id} value={revision.id}>{revision.id} ({revision.kind})</MenuItem>)}
            </Select>
            <Select size="small" value={opAction} onChange={event => setOpAction(event.target.value as 'accept' | 'reject')}>
              <MenuItem value="accept" disabled={selectedRevision?.resolvableActions !== undefined &&
                !selectedRevision.resolvableActions.includes('accept')}>Accept</MenuItem>
              {/* A bare numbering revision records the previous numbering as a display
                  label only, and a keep-only structural record proves just the marker,
                  so the other direction stays preserved read-only. */}
              <MenuItem value="reject" disabled={selectedRevision?.resolvableActions !== undefined &&
                !selectedRevision.resolvableActions.includes('reject')}>Reject</MenuItem>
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
        {['comment-create', 'comment-create-range', 'comment-move', 'comment-move-range',
          'revision-insert', 'revision-delete-range', 'citation-author'].includes(opKind) &&
          <Box sx={{ display: 'flex', gap: 1, mb: 1, flexWrap: 'wrap' }}>
            <TextField size="small" label={['comment-create-range', 'comment-move-range', 'revision-delete-range'].includes(opKind) ? 'Start block ID' : 'Paragraph block ID'}
              value={opBlockId} onChange={event => setOpBlockId(event.target.value)} />
            {opKind !== 'citation-author' && <>
              <TextField size="small" label="Start offset" type="number" value={opStart} sx={{ width: 110 }}
                onChange={event => setOpStart(event.target.value)} />
              {opKind !== 'revision-insert' &&
                <TextField size="small" label="End offset" type="number" value={opEnd} sx={{ width: 110 }}
                  onChange={event => setOpEnd(event.target.value)} />}
            </>}
            {['comment-create-range', 'comment-move-range', 'revision-delete-range'].includes(opKind) &&
              <TextField size="small" label="End block ID" value={opEndBlockId}
                onChange={event => setOpEndBlockId(event.target.value)} />}
          </Box>}
        {['comment-create', 'comment-create-range', 'comment-reply', 'revision-insert', 'revision-delete-range', 'citation-author'].includes(opKind) &&
          <TextField size="small" fullWidth label={opKind === 'citation-author' ? 'Source author (optional)' : 'Author (optional)'}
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
        {['comment-create', 'comment-create-range', 'comment-reply'].includes(opKind) &&
          <FormControlLabel label="Use rich comment body" control={<Checkbox checked={useRichBody} onChange={event => {
            setUseRichBody(event.target.checked)
            if (event.target.checked) setOpRichBody(plainTextWordCommentBody(opText))
          }} />} />}
        {(opKind === 'comment-body' || (useRichBody && ['comment-create', 'comment-create-range', 'comment-reply'].includes(opKind))) &&
          <Box>
            {opKind === 'comment-body' && <Typography variant="caption">
              This replaces the bounded body through native review. Source paragraph metadata stays intact and
              requires the same paragraph count. Unsupported source content refuses without publication.
              Formatting-only replacements with unchanged plain text currently refuse; include a text change.
            </Typography>}
            <NativeCommentBodyEditor value={opRichBody} onChange={setOpRichBody} />
          </Box>}
        {['comment-create', 'comment-create-range', 'comment-reply', 'revision-insert', 'field-cache', 'citation-author'].includes(opKind) &&
          (!useRichBody || !['comment-create', 'comment-create-range', 'comment-reply'].includes(opKind)) &&
          <TextField size="small" fullWidth multiline sx={{ mb: 1 }}
            label={opKind === 'field-cache' ? 'Cached display value' : opKind === 'citation-author' ? 'Cached citation display text' : opKind === 'revision-insert' ? 'Inserted tracked text' : opKind === 'comment-reply' ? 'Reply text' : 'Comment text'}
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
