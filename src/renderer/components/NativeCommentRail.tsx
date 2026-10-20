/**
 * Native Word comment rail: the dedicated right column listing source-bound
 * `wordAnnotations` comment threads as cards.
 *
 * Boundaries:
 * - Read-only projection: cards render the document's captured catalog. No
 *   model attribute is ever mutated for display, and no privileged IPC read
 *   happens on hover (comments arrive from the editor's own doc attrs).
 * - Create/edit/resolve/reply route through the existing native review
 *   pipeline (`submitNativeMutation` -> main-process prepare -> review chat).
 *   Rich/plain body editing stays in the Native Word annotations dialog; a
 *   card with a preserved (non-editable) body is shown read-only.
 * - The rail lives outside the editable/paginated surface: it never changes
 *   page width, page metrics or printed/PDF output.
 */
import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import type { Editor } from '@tiptap/react'
import { COMMENT_TEXT_LIMIT, type WordComment } from '../../shared/ooxml-annotations'
import { isOoxmlMutationDomainRequest } from '../../shared/ooxml-mutation'
import { useAppStore } from '../store/app-store'
import { buildCommentReplyOp, nativeMutationToast, submitNativeMutation } from '../utils/native-word-mutation'
import { groupNativeCommentThreads, type NativeCommentThread } from '../utils/native-comment-projection'
import { getNativeCommentHighlightState, selectNativeCommentRange, setNativeCommentUi } from '../extensions/native-comment-highlights'
import { WordCommentBodyDisplay } from './WordCommentBodyDisplay'

/** Subscribe to the highlight plugin's projection; identity-stable while the catalog is unchanged. */
function useNativeCommentProjection(editor: Editor | null) {
  const [snapshot, setSnapshot] = useState(() => (editor ? getNativeCommentHighlightState(editor.state) : null))
  useEffect(() => {
    if (!editor) { setSnapshot(null); return }
    const update = () => {
      const next = getNativeCommentHighlightState(editor.state)
      setSnapshot((previous) => (previous === next ? previous : next))
    }
    update()
    editor.on('transaction', update)
    return () => { editor.off('transaction', update) }
  }, [editor])
  return snapshot
}

export function NativeCommentRail({ editor, activeId, hoveredId, onSelect }: {
  editor: Editor | null
  activeId: string | null
  hoveredId: string | null
  onSelect: (commentId: string) => void
}) {
  const projection = useNativeCommentProjection(editor)
  const collabDisplayName = useAppStore((s) => s.collabDisplayName)
  const documentId = useAppStore((s) => s.getActiveDocumentId())
  const documentPath = useAppStore((s) => s.currentFilePath)
  // Opening another file can reuse the active tab/document ID.
  const documentScope = JSON.stringify([documentId, documentPath])
  // Narrow screens default to the collapsed strip: an expanded rail there is
  // an explicit drawer the user opens, never an overlay that hides text while
  // editing. Desktop keeps the dedicated column (expanded by default).
  const [collapsed, setCollapsed] = useState(() =>
    typeof window !== 'undefined' && typeof window.matchMedia === 'function'
      ? window.matchMedia('(max-width: 900px)').matches
      : false)
  useEffect(() => {
    if (typeof window.matchMedia !== 'function') return
    const media = window.matchMedia('(max-width: 900px)')
    const collapseWhenNarrow = (event: MediaQueryListEvent) => { if (event.matches) setCollapsed(true) }
    media.addEventListener?.('change', collapseWhenNarrow)
    return () => media.removeEventListener?.('change', collapseWhenNarrow)
  }, [])
  const [drafts, setDrafts] = useState<Record<string, { target: string | null; texts: Record<string, string> }>>({})
  const replyTarget = drafts[documentScope]?.target ?? null
  const replyText = replyTarget ? drafts[documentScope]?.texts[replyTarget] ?? '' : ''
  const setReplyTarget = (target: string | null) => setDrafts(previous => ({
    ...previous, [documentScope]: { target, texts: previous[documentScope]?.texts ?? {} }
  }))
  const setReplyText = (text: string) => {
    if (!replyTarget) return
    setDrafts(previous => ({
      ...previous, [documentScope]: {
        target: previous[documentScope]?.target ?? null,
        texts: { ...previous[documentScope]?.texts, [replyTarget]: text }
      }
    }))
  }
  const [pendingDocuments, setPendingDocuments] = useState<Record<string, boolean>>({})
  const pendingRef = useRef(new Set<string>())
  const busy = pendingDocuments[documentScope] ?? false
  const cardRefs = useRef(new Map<string, HTMLDivElement>())

  const comments = useMemo(() => projection?.comments ?? [], [projection])
  const showResolved = projection?.ui.showResolved ?? true
  const threads = useMemo(() => groupNativeCommentThreads(comments), [comments])
  const visibleThreads = useMemo(
    () => (showResolved ? threads : threads.filter((thread) => thread.root.status !== 'resolved')),
    [threads, showResolved]
  )
  const hasComments = comments.length > 0

  // Scroll the active card into view (selection came from a highlight click).
  useEffect(() => {
    if (!activeId) return
    cardRefs.current.get(activeId)?.scrollIntoView?.({ block: 'nearest' })
  }, [activeId])

  const focusComment = useCallback((commentId: string) => {
    if (!editor) return
    onSelect(commentId)
    // Preserved-atom comments get a NodeSelection (their interior has no PM
    // text positions); editable ranges get an exact TextSelection. Either way
    // the actual highlighted span is scrolled into view.
    selectNativeCommentRange(editor, commentId)
  }, [editor, onSelect])

  const submitOperation = useCallback(async (operation: ReturnType<typeof buildCommentReplyOp>) => {
    const state = useAppStore.getState()
    if (state.getActiveDocumentId() !== documentId || state.currentFilePath !== documentPath ||
        pendingRef.current.has(documentScope)) return false
    const guard = { documentId }
    const request = { version: 1 as const, domain: 'annotation' as const, operation }
    if (!isOoxmlMutationDomainRequest(request)) {
      state.addToast('error', 'Native operation is invalid or unsupported.')
      return false
    }
    pendingRef.current.add(documentScope)
    setPendingDocuments(previous => ({ ...previous, [documentScope]: true }))
    try {
      state.setChatSidebarOpen(true)
      const outcome = await submitNativeMutation(request, guard, {
        activeDocumentId: () => useAppStore.getState().getActiveDocumentId()
      })
      if (useAppStore.getState().currentFilePath !== documentPath) return false
      if (outcome.status === 'discarded') return false
      const toast = nativeMutationToast(outcome)
      if (toast) useAppStore.getState().addToast(toast.type, toast.message)
      return outcome.status === 'prepared'
    } catch {
      if (useAppStore.getState().getActiveDocumentId() === guard.documentId) {
        useAppStore.getState().addToast('error', 'Native review failed. Your draft has been kept.')
      }
      return false
    } finally {
      pendingRef.current.delete(documentScope)
      setPendingDocuments(previous => ({ ...previous, [documentScope]: false }))
    }
  }, [documentId, documentPath, documentScope])

  const handleStatus = useCallback((comment: WordComment) => {
    void submitOperation({
      op: 'comment-status',
      id: comment.id,
      status: comment.status === 'resolved' ? 'open' : 'resolved'
    })
  }, [submitOperation])

  const handleReply = useCallback((comment: WordComment) => {
    const text = replyText
    if (!text.trim()) return
    void submitOperation(buildCommentReplyOp({
      id: `comment-${Date.now().toString(36)}`,
      parentId: comment.id,
      author: collabDisplayName || '',
      text
    })).then((prepared) => {
      if (!prepared) return
      setReplyText('')
      setReplyTarget(null)
    })
  }, [replyText, replyTarget, collabDisplayName, submitOperation])

  const renderComment = (comment: WordComment, isReply: boolean) => {
    const isActive = activeId === comment.id
    const isHovered = hoveredId === comment.id
    const resolvable = comment.thread ? comment.thread.paraIdParent === null : comment.editableBody
    return (
      <div
        key={comment.id}
        ref={(el) => { if (el) cardRefs.current.set(comment.id, el); else cardRefs.current.delete(comment.id) }}
        className={`native-comment-card${isActive ? ' is-active' : ''}${isHovered ? ' is-hovered' : ''}${comment.status === 'resolved' ? ' is-resolved' : ''}${isReply ? ' is-reply' : ''}`}
        data-testid="native-comment-card"
        data-comment-id={comment.id}
        data-active={isActive || undefined}
        data-status={comment.status}
        role="group"
        tabIndex={0}
        aria-label={`Native comment by ${comment.author ?? 'unknown author'}${comment.status === 'resolved' ? ', resolved' : ''}`}
        onClick={() => focusComment(comment.id)}
        onKeyDown={(event) => {
          if (event.target !== event.currentTarget) return
          if (event.key === 'Enter' || event.key === ' ') {
            event.preventDefault()
            focusComment(comment.id)
          }
        }}
      >
        <div className="native-comment-card-header">
          <span className="native-comment-card-author">{comment.author ?? 'Unknown author'}</span>
          {comment.date && <span className="native-comment-card-date">{comment.date}</span>}
          {comment.status === 'resolved' && <span className="native-comment-card-status">Resolved</span>}
        </div>
        {/* Safe rendering: the optional rich body renders only when its plain
            projection matches `text` exactly; otherwise plain text. React
            escapes everything — no raw XML/HTML is ever rendered. */}
        <div className="native-comment-card-text">
          <WordCommentBodyDisplay body={comment.body} text={comment.text} />
        </div>
        {!comment.editableBody && (
          <div className="native-comment-card-note">Preserved source body — read-only here.</div>
        )}
        <div className="native-comment-card-actions">
          {!isReply && (
            <button
              type="button"
              data-testid="native-comment-reply"
              disabled={busy || !resolvable}
              title={resolvable ? undefined : 'This source body cannot bootstrap a verified reply thread.'}
              onClick={(event) => { event.stopPropagation(); setReplyTarget(replyTarget === comment.id ? null : comment.id) }}
            >
              Reply
            </button>
          )}
          <button
            type="button"
            data-testid="native-comment-resolve"
            disabled={busy || !resolvable}
            title={resolvable ? undefined : 'Replies and preserved bodies stay read-only; resolve the thread root.'}
            onClick={(event) => { event.stopPropagation(); handleStatus(comment) }}
          >
            {comment.status === 'resolved' ? 'Reopen' : 'Resolve'}
          </button>
        </div>
        {replyTarget === comment.id && (
          <div className="native-comment-reply-box" onClick={(event) => event.stopPropagation()}>
            <textarea
              data-testid="native-comment-reply-input"
              disabled={busy}
              maxLength={COMMENT_TEXT_LIMIT}
              value={replyText}
              rows={2}
              placeholder="Reply through native review..."
              onChange={(event) => setReplyText(event.target.value)}
              onKeyDown={(event) => {
                if (event.key === 'Enter' && (event.ctrlKey || event.metaKey)) handleReply(comment)
              }}
            />
            <div className="native-comment-reply-actions">
              <button type="button" disabled={busy || !replyText.trim()} onClick={() => handleReply(comment)}>
                Send for review
              </button>
              <button type="button" disabled={busy} onClick={() => { setReplyTarget(null); setReplyText('') }}>Cancel</button>
            </div>
          </div>
        )}
      </div>
    )
  }

  if (!hasComments) return null

  return (
    <aside
      className={`native-comment-rail${collapsed ? ' is-collapsed' : ''}`}
      data-testid="native-comment-rail"
      aria-label="Native Word comments"
    >
      <div className="native-comment-rail-header">
        {!collapsed && <span className="native-comment-rail-title">Comments ({comments.length})</span>}
        <button
          type="button"
          data-testid="native-comment-rail-toggle"
          className="native-comment-rail-toggle"
          aria-label={collapsed ? 'Expand comment column' : 'Collapse comment column'}
          onClick={() => setCollapsed(!collapsed)}
        >
          {collapsed ? '‹' : '›'}
        </button>
      </div>
      {!collapsed && (
        <>
          <label className="native-comment-rail-filter">
            <input
              type="checkbox"
              data-testid="native-comment-show-resolved"
              checked={showResolved}
              onChange={(event) => {
                if (editor) setNativeCommentUi(editor.view, { showResolved: event.target.checked })
              }}
            />
            Show resolved
          </label>
          <div className="native-comment-rail-list" role="list">
            {visibleThreads.map((thread: NativeCommentThread) => (
              <div key={thread.root.id} role="listitem" className="native-comment-thread">
                {renderComment(thread.root, false)}
                {thread.replies.map((reply) => renderComment(reply, true))}
              </div>
            ))}
            {visibleThreads.length === 0 && (
              <div className="native-comment-rail-empty">All comments are resolved.</div>
            )}
          </div>
        </>
      )}
    </aside>
  )
}
